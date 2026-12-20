use std::{fmt, str::FromStr, time::Duration};

use ::time::OffsetDateTime;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::json;
use sha2::{Digest as _, Sha256};
use sqlx::{Acquire, Postgres, Transaction};
use tokio::time;
use uuid::{Uuid, Variant, Version};

use crate::{
    audit::{
        ActorType, AuditActor, AuditEvent, AuditEventFields, AuditMetadata, AuditResult,
        AuditScope, AuditTarget, AuditWriter, ScopeType,
    },
    database::DatabasePool,
    identity::{Timestamp, UserId},
    project::{
        EffectiveProjectRole, ProjectAccessError, ProjectAccessRepository, ProjectAuditContext,
        ProjectId, ProjectOwner, ProjectRepository, ProjectState, ProjectTemplate,
    },
    workspace::StorageScopeId,
};

/// Bearer prefix that makes leaked share tokens recognizable to scanners.
pub const SHARE_LINK_TOKEN_PREFIX: &str = "nrt_share_";
const TOKEN_ENTROPY_BYTES: usize = 32;
const ENCODED_ENTROPY_CHARS: usize = 43;
/// Active links per Project. Revoked and expired links do not count.
pub const MAX_ACTIVE_SHARE_LINKS: i64 = 20;
const MAX_LISTED_SHARE_LINKS: i64 = 50;
const MIN_LIFETIME: ::time::Duration = ::time::Duration::minutes(1);
const MAX_LIFETIME: ::time::Duration = ::time::Duration::days(365);
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(5);

/// One static statement per caller: the projection is shared, the filter is a
/// literal suffix, so no runtime string is ever sent as SQL.
macro_rules! link_select {
    ($filter:literal) => {
        concat!(
            "SELECT link.id::text,link.scope,link.created_at,link.expires_at,",
            "link.revoked_at,link.last_accessed_at,creator.display_name,",
            "(link.expires_at IS NOT NULL AND link.expires_at<=transaction_timestamp()) ",
            "FROM project_share_links link ",
            "LEFT JOIN users creator ON creator.id=link.created_by_user_id ",
            $filter
        )
    };
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum ShareLinkError {
    InvalidInput,
    NotFound,
    Forbidden,
    AuthenticationRequired,
    LimitExceeded,
    EntropyUnavailable,
    AuditUnavailable,
    DatabaseUnavailable,
    OperationTimeout,
    CommitOutcomeUnknown,
    InvariantViolation,
}

impl fmt::Display for ShareLinkError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidInput => "share link input is invalid",
            Self::NotFound => "share link was not found",
            Self::Forbidden => "share link operation is forbidden",
            Self::AuthenticationRequired => "share link requires a signed-in member",
            Self::LimitExceeded => "too many active share links",
            Self::EntropyUnavailable => "share link entropy is unavailable",
            Self::AuditUnavailable => "share link audit persistence is unavailable",
            Self::DatabaseUnavailable => "share link persistence is unavailable",
            Self::OperationTimeout => "share link operation timed out",
            Self::CommitOutcomeUnknown => "share link commit outcome is unknown",
            Self::InvariantViolation => "share link persistence state is invalid",
        })
    }
}

impl std::error::Error for ShareLinkError {}

/// A 256-bit bearer secret. Only [`ShareLinkToken::digest`] is persisted.
#[derive(Clone, PartialEq, Eq)]
pub struct ShareLinkToken(String);

impl ShareLinkToken {
    fn generate() -> Result<Self, ShareLinkError> {
        let mut entropy = [0_u8; TOKEN_ENTROPY_BYTES];
        getrandom::fill(&mut entropy).map_err(|_| ShareLinkError::EntropyUnavailable)?;
        Ok(Self(format!(
            "{SHARE_LINK_TOKEN_PREFIX}{}",
            URL_SAFE_NO_PAD.encode(entropy)
        )))
    }

    #[must_use]
    pub fn expose(&self) -> &str {
        &self.0
    }

    #[must_use]
    pub fn digest(&self) -> [u8; 32] {
        Sha256::digest(self.0.as_bytes()).into()
    }
}

impl FromStr for ShareLinkToken {
    type Err = ShareLinkError;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        let encoded = value
            .strip_prefix(SHARE_LINK_TOKEN_PREFIX)
            .ok_or(ShareLinkError::InvalidInput)?;
        let decoded = URL_SAFE_NO_PAD
            .decode(encoded)
            .map_err(|_| ShareLinkError::InvalidInput)?;
        // Re-encoding rejects non-canonical trailing bits so one secret has
        // exactly one spelling and therefore exactly one digest.
        if encoded.len() != ENCODED_ENTROPY_CHARS
            || decoded.len() != TOKEN_ENTROPY_BYTES
            || URL_SAFE_NO_PAD.encode(&decoded) != encoded
        {
            return Err(ShareLinkError::InvalidInput);
        }
        Ok(Self(value.to_owned()))
    }
}

impl fmt::Debug for ShareLinkToken {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("ShareLinkToken([redacted])")
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ShareLinkId(Uuid);

impl ShareLinkId {
    #[allow(
        clippy::new_without_default,
        reason = "identifier generation is side-effectful and must remain explicit"
    )]
    #[must_use]
    pub fn new() -> Self {
        Self(Uuid::now_v7())
    }
}

impl FromStr for ShareLinkId {
    type Err = ShareLinkError;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        let uuid = Uuid::parse_str(value).map_err(|_| ShareLinkError::InvalidInput)?;
        if uuid.get_version() != Some(Version::SortRand) || uuid.get_variant() != Variant::RFC4122 {
            return Err(ShareLinkError::InvalidInput);
        }
        Ok(Self(uuid))
    }
}

impl fmt::Display for ShareLinkId {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(formatter)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ShareLinkScope {
    /// Anyone holding the link, signed in or not.
    Anyone,
    /// Signed-in active members of the Project's Organization.
    Organization,
}

impl ShareLinkScope {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Anyone => "anyone",
            Self::Organization => "organization",
        }
    }

    pub fn parse(value: &str) -> Result<Self, ShareLinkError> {
        match value {
            "anyone" => Ok(Self::Anyone),
            "organization" => Ok(Self::Organization),
            _ => Err(ShareLinkError::InvalidInput),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ShareLinkState {
    Active,
    Expired,
    Revoked,
}

impl ShareLinkState {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Expired => "expired",
            Self::Revoked => "revoked",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ShareLink {
    pub id: ShareLinkId,
    pub scope: ShareLinkScope,
    pub state: ShareLinkState,
    pub created_at: Timestamp,
    pub expires_at: Option<Timestamp>,
    pub revoked_at: Option<Timestamp>,
    pub last_accessed_at: Option<Timestamp>,
    pub created_by_display_name: Option<String>,
}

/// The read-only view a valid link grants. Internal identifiers stay on the
/// server; HTTP projections expose only the display fields.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SharedProject {
    pub link_id: ShareLinkId,
    pub project_id: ProjectId,
    pub owner: ProjectOwner,
    pub storage_scope_id: StorageScopeId,
    pub name: String,
    pub template: ProjectTemplate,
    pub scope: ShareLinkScope,
    pub expires_at: Option<Timestamp>,
    pub version: i64,
    pub has_content: bool,
}

#[derive(Clone, Debug)]
pub struct ProjectShareLinkService {
    pool: DatabasePool,
    operation_timeout: Duration,
}

impl ProjectShareLinkService {
    #[must_use]
    pub fn new(pool: DatabasePool) -> Self {
        Self {
            pool,
            operation_timeout: DEFAULT_TIMEOUT,
        }
    }

    /// Creates a link and returns its secret once. Requires the admin role.
    pub async fn create(
        &self,
        audit: &ProjectAuditContext,
        owner: ProjectOwner,
        project_id: ProjectId,
        scope: ShareLinkScope,
        expires_at: Option<Timestamp>,
    ) -> Result<(ShareLink, ShareLinkToken), ShareLinkError> {
        if scope == ShareLinkScope::Organization && !matches!(owner, ProjectOwner::Organization(_))
        {
            return Err(ShareLinkError::InvalidInput);
        }
        let token = ShareLinkToken::generate()?;
        let id = ShareLinkId::new();
        self.within_deadline(async {
            let mut connection = self.connection().await?;
            let mut transaction = connection.begin().await.map_err(map_sql_error)?;
            let actor = audit.actor_user_id();
            let state = authorize_admin(&mut transaction, actor, owner, project_id, true).await?;
            if state != ProjectState::Active {
                return Err(ShareLinkError::NotFound);
            }
            let now = transaction_now(&mut transaction).await?;
            if let Some(expires_at) = expires_at {
                let lifetime = expires_at.into_datetime() - now.into_datetime();
                if !(MIN_LIFETIME..=MAX_LIFETIME).contains(&lifetime) {
                    return Err(ShareLinkError::InvalidInput);
                }
            }
            let active: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM project_share_links WHERE project_id=$1::uuid \
                 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>transaction_timestamp())",
            )
            .bind(project_id.to_string())
            .fetch_one(&mut *transaction)
            .await
            .map_err(map_sql_error)?;
            if active >= MAX_ACTIVE_SHARE_LINKS {
                return Err(ShareLinkError::LimitExceeded);
            }
            sqlx::query(
                "INSERT INTO project_share_links \
                 (id,project_id,token_digest,scope,created_by_user_id,created_at,expires_at) \
                 VALUES($1::uuid,$2::uuid,$3,$4,$5::uuid,transaction_timestamp(),$6)",
            )
            .bind(id.to_string())
            .bind(project_id.to_string())
            .bind(token.digest().to_vec())
            .bind(scope.as_str())
            .bind(actor.to_string())
            .bind(expires_at.map(Timestamp::into_datetime))
            .execute(&mut *transaction)
            .await
            .map_err(map_sql_error)?;
            append_audit(
                &mut transaction,
                audit,
                now,
                project_id,
                "project.share_link_created",
                json!({
                    "shareLinkId": id.to_string(),
                    "scope": scope.as_str(),
                    "expiresAt": expires_at.map(|value| value.to_string()),
                }),
            )
            .await?;
            let link = load_link(&mut transaction, project_id, id)
                .await?
                .ok_or(ShareLinkError::InvariantViolation)?;
            transaction.commit().await.map_err(map_commit_error)?;
            Ok((link, token))
        })
        .await
    }

    /// Lists the newest links, including revoked and expired ones, for admins.
    pub async fn list(
        &self,
        actor: UserId,
        owner: ProjectOwner,
        project_id: ProjectId,
    ) -> Result<Vec<ShareLink>, ShareLinkError> {
        self.within_deadline(async {
            let mut connection = self.connection().await?;
            let mut transaction = connection.begin().await.map_err(map_sql_error)?;
            authorize_admin(&mut transaction, actor, owner, project_id, false).await?;
            let rows = sqlx::query_as::<_, LinkRow>(link_select!(
                "WHERE link.project_id=$1::uuid \
                 ORDER BY link.created_at DESC, link.id DESC LIMIT $2"
            ))
            .bind(project_id.to_string())
            .bind(MAX_LISTED_SHARE_LINKS)
            .fetch_all(&mut *transaction)
            .await
            .map_err(map_sql_error)?;
            transaction.rollback().await.map_err(map_sql_error)?;
            rows.into_iter().map(decode_link).collect()
        })
        .await
    }

    /// Revokes one link. Revoking an already revoked link succeeds without a
    /// second audit event. The next request through the link fails.
    pub async fn revoke(
        &self,
        audit: &ProjectAuditContext,
        owner: ProjectOwner,
        project_id: ProjectId,
        link_id: ShareLinkId,
    ) -> Result<(), ShareLinkError> {
        self.within_deadline(async {
            let mut connection = self.connection().await?;
            let mut transaction = connection.begin().await.map_err(map_sql_error)?;
            let actor = audit.actor_user_id();
            authorize_admin(&mut transaction, actor, owner, project_id, true).await?;
            let revoked_at: Option<Option<OffsetDateTime>> = sqlx::query_scalar(
                "SELECT revoked_at FROM project_share_links \
                 WHERE id=$1::uuid AND project_id=$2::uuid FOR UPDATE",
            )
            .bind(link_id.to_string())
            .bind(project_id.to_string())
            .fetch_optional(&mut *transaction)
            .await
            .map_err(map_sql_error)?;
            match revoked_at {
                None => return Err(ShareLinkError::NotFound),
                Some(Some(_)) => {
                    transaction.rollback().await.map_err(map_sql_error)?;
                    return Ok(());
                }
                Some(None) => {}
            }
            sqlx::query(
                "UPDATE project_share_links \
                 SET revoked_at=transaction_timestamp(),revoked_by_user_id=$2::uuid \
                 WHERE id=$1::uuid",
            )
            .bind(link_id.to_string())
            .bind(actor.to_string())
            .execute(&mut *transaction)
            .await
            .map_err(map_sql_error)?;
            let now = transaction_now(&mut transaction).await?;
            append_audit(
                &mut transaction,
                audit,
                now,
                project_id,
                "project.share_link_revoked",
                json!({ "shareLinkId": link_id.to_string() }),
            )
            .await?;
            transaction.commit().await.map_err(map_commit_error)
        })
        .await
    }

    /// Resolves a link for one request. `viewer` is the signed-in User, if
    /// any. Revocation and expiry are evaluated against the current row.
    pub async fn resolve(
        &self,
        token: &ShareLinkToken,
        viewer: Option<UserId>,
    ) -> Result<SharedProject, ShareLinkError> {
        self.within_deadline(async {
            let mut connection = self.connection().await?;
            let mut transaction = connection.begin().await.map_err(map_sql_error)?;
            let shared = lock_shared_project(&mut transaction, &token.digest(), viewer).await?;
            // Coarse bookkeeping for the owner's link list; bounded to one
            // write per link per minute so public traffic cannot amplify it.
            sqlx::query(
                "UPDATE project_share_links SET last_accessed_at=transaction_timestamp() \
                 WHERE id=$1::uuid AND (last_accessed_at IS NULL \
                   OR last_accessed_at<transaction_timestamp()-interval '1 minute')",
            )
            .bind(shared.link_id.to_string())
            .execute(&mut *transaction)
            .await
            .map_err(map_sql_error)?;
            transaction.commit().await.map_err(map_commit_error)?;
            Ok(shared)
        })
        .await
    }

    async fn connection(&self) -> Result<sqlx::pool::PoolConnection<Postgres>, ShareLinkError> {
        self.pool
            .acquire()
            .await
            .map_err(|_| ShareLinkError::DatabaseUnavailable)
    }

    async fn within_deadline<T>(
        &self,
        operation: impl Future<Output = Result<T, ShareLinkError>>,
    ) -> Result<T, ShareLinkError> {
        time::timeout(self.operation_timeout, operation)
            .await
            .map_err(|_| ShareLinkError::OperationTimeout)?
    }
}

/// Locks the link and its Project for one read through the link. Unknown,
/// revoked and expired links, inactive Projects or Organizations, and
/// Organization-scope links opened by non-members are all `NotFound` so a
/// probe cannot tell them apart. A signed-out visitor of an Organization-scope
/// link gets `AuthenticationRequired` so the client can offer sign-in.
pub(crate) async fn lock_shared_project(
    transaction: &mut Transaction<'_, Postgres>,
    token_digest: &[u8; 32],
    viewer: Option<UserId>,
) -> Result<SharedProject, ShareLinkError> {
    type Row = (
        String,
        String,
        Option<OffsetDateTime>,
        String,
        Option<String>,
        Option<String>,
        String,
        String,
        String,
        i64,
        bool,
        String,
    );
    let row = sqlx::query_as::<_, Row>(
        "SELECT link.id::text,link.scope,link.expires_at,project.id::text,\
                project.owner_user_id::text,project.owner_organization_id::text,\
                project.storage_scope_id::text,project.name,project.template_id,\
                project.lock_version,project.working_head_bundle_id IS NOT NULL,project.state \
         FROM project_share_links link JOIN projects project ON project.id=link.project_id \
         WHERE link.token_digest=$1 AND link.revoked_at IS NULL \
           AND (link.expires_at IS NULL OR link.expires_at>transaction_timestamp()) \
         FOR SHARE OF link,project",
    )
    .bind(token_digest.to_vec())
    .fetch_optional(&mut **transaction)
    .await
    .map_err(map_sql_error)?
    .ok_or(ShareLinkError::NotFound)?;
    if row.11 != "active" {
        return Err(ShareLinkError::NotFound);
    }
    let owner = ProjectOwner::from_nullable_ids(
        row.4
            .map(|value| value.parse())
            .transpose()
            .map_err(|_| ShareLinkError::InvariantViolation)?,
        row.5
            .map(|value| value.parse())
            .transpose()
            .map_err(|_| ShareLinkError::InvariantViolation)?,
    )
    .map_err(|_| ShareLinkError::InvariantViolation)?;
    let scope = ShareLinkScope::parse(&row.1).map_err(|_| ShareLinkError::InvariantViolation)?;
    if let ProjectOwner::Organization(organization_id) = owner {
        let status: Option<String> =
            sqlx::query_scalar("SELECT status FROM organizations WHERE id=$1::uuid FOR SHARE")
                .bind(organization_id.to_string())
                .fetch_optional(&mut **transaction)
                .await
                .map_err(map_sql_error)?;
        if status.as_deref() != Some("active") {
            return Err(ShareLinkError::NotFound);
        }
        if scope == ShareLinkScope::Organization {
            let viewer = viewer.ok_or(ShareLinkError::AuthenticationRequired)?;
            let member: Option<bool> = sqlx::query_scalar(
                "SELECT membership.role IN ('owner','member') AND member.status='active' \
                 FROM organization_memberships membership \
                 JOIN users member ON member.id=membership.user_id \
                 WHERE membership.organization_id=$1::uuid AND membership.user_id=$2::uuid \
                 FOR SHARE OF membership",
            )
            .bind(organization_id.to_string())
            .bind(viewer.to_string())
            .fetch_optional(&mut **transaction)
            .await
            .map_err(map_sql_error)?;
            if member != Some(true) {
                return Err(ShareLinkError::NotFound);
            }
        }
    } else if scope == ShareLinkScope::Organization {
        return Err(ShareLinkError::InvariantViolation);
    }
    Ok(SharedProject {
        link_id: row.0.parse()?,
        project_id: row
            .3
            .parse()
            .map_err(|_| ShareLinkError::InvariantViolation)?,
        owner,
        storage_scope_id: row
            .6
            .parse()
            .map_err(|_| ShareLinkError::InvariantViolation)?,
        name: row.7,
        template: ProjectTemplate::parse(&row.8).map_err(|_| ShareLinkError::InvariantViolation)?,
        scope,
        expires_at: row
            .2
            .map(Timestamp::from_datetime)
            .transpose()
            .map_err(|_| ShareLinkError::InvariantViolation)?,
        version: row.9,
        has_content: row.10,
    })
}

/// Only Project admins (Organization owners, admin grants, or the personal
/// owner) manage links. Members without admin see `Forbidden`; Users who
/// cannot read the Project see `NotFound`.
async fn authorize_admin(
    transaction: &mut Transaction<'_, Postgres>,
    actor: UserId,
    owner: ProjectOwner,
    project_id: ProjectId,
    for_update: bool,
) -> Result<ProjectState, ShareLinkError> {
    let role = if for_update {
        ProjectAccessRepository::resolve_effective_role_for_update(transaction, project_id, actor)
            .await
    } else {
        ProjectAccessRepository::resolve_effective_role(transaction, project_id, actor).await
    }
    .map_err(map_access_error)?;
    let project = ProjectRepository::get_by_id(transaction, owner, project_id)
        .await
        .map_err(|_| ShareLinkError::DatabaseUnavailable)?
        .ok_or(ShareLinkError::NotFound)?;
    match role {
        EffectiveProjectRole::None => Err(ShareLinkError::NotFound),
        EffectiveProjectRole::Admin => Ok(project.state()),
        EffectiveProjectRole::Read | EffectiveProjectRole::Write => Err(ShareLinkError::Forbidden),
    }
}

type LinkRow = (
    String,
    String,
    OffsetDateTime,
    Option<OffsetDateTime>,
    Option<OffsetDateTime>,
    Option<OffsetDateTime>,
    Option<String>,
    bool,
);

async fn load_link(
    transaction: &mut Transaction<'_, Postgres>,
    project_id: ProjectId,
    link_id: ShareLinkId,
) -> Result<Option<ShareLink>, ShareLinkError> {
    sqlx::query_as::<_, LinkRow>(link_select!(
        "WHERE link.project_id=$1::uuid AND link.id=$2::uuid"
    ))
    .bind(project_id.to_string())
    .bind(link_id.to_string())
    .fetch_optional(&mut **transaction)
    .await
    .map_err(map_sql_error)?
    .map(decode_link)
    .transpose()
}

fn decode_link(row: LinkRow) -> Result<ShareLink, ShareLinkError> {
    let timestamp = |value: OffsetDateTime| {
        Timestamp::from_datetime(value).map_err(|_| ShareLinkError::InvariantViolation)
    };
    let state = match (row.4.is_some(), row.7) {
        (true, _) => ShareLinkState::Revoked,
        (false, true) => ShareLinkState::Expired,
        (false, false) => ShareLinkState::Active,
    };
    Ok(ShareLink {
        id: row
            .0
            .parse()
            .map_err(|_| ShareLinkError::InvariantViolation)?,
        scope: ShareLinkScope::parse(&row.1).map_err(|_| ShareLinkError::InvariantViolation)?,
        state,
        created_at: timestamp(row.2)?,
        expires_at: row.3.map(timestamp).transpose()?,
        revoked_at: row.4.map(timestamp).transpose()?,
        last_accessed_at: row.5.map(timestamp).transpose()?,
        created_by_display_name: row.6,
    })
}

async fn append_audit(
    transaction: &mut Transaction<'_, Postgres>,
    audit: &ProjectAuditContext,
    occurred_at: Timestamp,
    project_id: ProjectId,
    action_code: &str,
    metadata: serde_json::Value,
) -> Result<(), ShareLinkError> {
    let event = AuditEvent::new(AuditEventFields {
        id: audit.event_id(),
        occurred_at,
        actor: AuditActor {
            kind: ActorType::User,
            id: audit.actor_user_id().to_string(),
            user_id: Some(audit.actor_user_id()),
            display_name: audit.actor_display_name(),
        },
        action_code: action_code.into(),
        target: AuditTarget {
            kind: "project_share_link".into(),
            id: project_id.to_string(),
        },
        scope: AuditScope {
            kind: ScopeType::Project,
            id: project_id.to_string(),
        },
        result: AuditResult::Succeeded,
        reason_code: None,
        correlation_id: audit.correlation_id(),
        source_ip: audit.source_ip(),
        schema_version: 1,
        changed_fields: vec!["share_link".into()],
        metadata: AuditMetadata::new(metadata).map_err(|_| ShareLinkError::InvariantViolation)?,
    })
    .map_err(|_| ShareLinkError::InvalidInput)?;
    AuditWriter::append(transaction, &event)
        .await
        .map_err(|_| ShareLinkError::AuditUnavailable)
}

async fn transaction_now(
    transaction: &mut Transaction<'_, Postgres>,
) -> Result<Timestamp, ShareLinkError> {
    let value: OffsetDateTime = sqlx::query_scalar("SELECT transaction_timestamp()")
        .fetch_one(&mut **transaction)
        .await
        .map_err(map_sql_error)?;
    Timestamp::from_datetime(value).map_err(|_| ShareLinkError::InvariantViolation)
}

fn map_access_error(error: ProjectAccessError) -> ShareLinkError {
    match error {
        ProjectAccessError::ProjectUnavailable => ShareLinkError::NotFound,
        ProjectAccessError::OperationTimeout => ShareLinkError::OperationTimeout,
        ProjectAccessError::InvalidPersistedState => ShareLinkError::InvariantViolation,
        _ => ShareLinkError::DatabaseUnavailable,
    }
}

pub(crate) fn map_sql_error(error: sqlx::Error) -> ShareLinkError {
    match error
        .as_database_error()
        .and_then(|database| database.code())
        .as_deref()
    {
        Some("57014" | "55P03") => ShareLinkError::OperationTimeout,
        Some("23505" | "23503" | "23514") => ShareLinkError::InvariantViolation,
        _ => ShareLinkError::DatabaseUnavailable,
    }
}

fn map_commit_error(error: sqlx::Error) -> ShareLinkError {
    if error.as_database_error().is_some() {
        map_sql_error(error)
    } else {
        ShareLinkError::CommitOutcomeUnknown
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_are_prefixed_256_bit_and_canonical() {
        let token = ShareLinkToken::generate().unwrap();
        assert!(token.expose().starts_with(SHARE_LINK_TOKEN_PREFIX));
        assert_eq!(
            token.expose().len(),
            SHARE_LINK_TOKEN_PREFIX.len() + ENCODED_ENTROPY_CHARS
        );
        assert_eq!(token.expose().parse::<ShareLinkToken>().unwrap(), token);
        assert_ne!(token, ShareLinkToken::generate().unwrap());
        assert_eq!(format!("{token:?}"), "ShareLinkToken([redacted])");

        for invalid in [
            "",
            "nrt_share_",
            "nrt_csrf_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            "nrt_share_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            "nrt_share_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB",
            "nrt_share_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA+",
        ] {
            assert!(invalid.parse::<ShareLinkToken>().is_err(), "{invalid}");
        }
        assert!(
            "nrt_share_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
                .parse::<ShareLinkToken>()
                .is_ok()
        );
    }

    #[test]
    fn digest_is_sha256_of_the_full_token() {
        let token: ShareLinkToken = "nrt_share_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
            .parse()
            .unwrap();
        let expected: [u8; 32] =
            Sha256::digest(b"nrt_share_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").into();
        assert_eq!(token.digest(), expected);
    }

    #[test]
    fn scope_and_link_identifiers_are_closed() {
        assert_eq!(ShareLinkScope::parse("anyone"), Ok(ShareLinkScope::Anyone));
        assert_eq!(
            ShareLinkScope::parse("organization"),
            Ok(ShareLinkScope::Organization)
        );
        assert!(ShareLinkScope::parse("public").is_err());
        assert!("not-a-uuid".parse::<ShareLinkId>().is_err());
        assert!(
            "550e8400-e29b-41d4-a716-446655440000"
                .parse::<ShareLinkId>()
                .is_err()
        );
        let id = ShareLinkId::new();
        assert_eq!(id.to_string().parse::<ShareLinkId>().unwrap(), id);
    }
}
