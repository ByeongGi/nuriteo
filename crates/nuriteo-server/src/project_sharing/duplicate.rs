use std::{fmt, time::Duration};

use serde_json::json;
use sqlx::{Acquire, Postgres, Transaction};
use tokio::time;
use uuid::Uuid;

use crate::{
    audit::{
        ActorType, AuditActor, AuditEvent, AuditEventFields, AuditMetadata, AuditResult,
        AuditScope, AuditTarget, AuditWriter, ScopeType,
    },
    database::DatabasePool,
    identity::{Timestamp, UserId},
    object_storage::S3ObjectStore,
    project::{
        EffectiveProjectRole, NewProject, Project, ProjectAccessError, ProjectAccessRepository,
        ProjectAuditContext, ProjectId, ProjectName, ProjectOwner, ProjectRepository, ProjectSlug,
        ProjectTemplate,
    },
    save::{CanonicalBundleMaterializer, CanonicalBundleRecord},
    workspace::StorageScopeId,
};

use super::{
    ShareLinkError, ShareLinkToken,
    copy::{
        self, CopyError, CopyIdempotencyKey, authorize_destination, configure_transaction,
        enforce_quota, lock_storage_scope, set_initial_working_head, transaction_now,
    },
    share_link::lock_shared_project,
};

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum ProjectDuplicateError {
    InvalidInput,
    AuthenticationRequired,
    ActorUnavailable,
    Forbidden,
    SourceUnavailable,
    NamespaceUnavailable,
    QuotaExceeded,
    IdempotencyConflict,
    ResultUnavailable,
    AuditUnavailable,
    DatabaseUnavailable,
    OperationTimeout,
    CommitOutcomeUnknown,
    InvariantViolation,
}

impl fmt::Display for ProjectDuplicateError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidInput => "Project duplicate input is invalid",
            Self::AuthenticationRequired => "Project duplicate source requires a signed-in member",
            Self::ActorUnavailable => "Project duplicate actor is unavailable",
            Self::Forbidden => "Project duplicate destination is forbidden",
            Self::SourceUnavailable => "Project duplicate source is unavailable",
            Self::NamespaceUnavailable => "Project duplicate namespace is unavailable",
            Self::QuotaExceeded => "Project duplicate exceeds Workspace storage quota",
            Self::IdempotencyConflict => "Project duplicate idempotency key conflicts",
            Self::ResultUnavailable => "Project duplicate result is no longer available",
            Self::AuditUnavailable => "Project duplicate audit persistence is unavailable",
            Self::DatabaseUnavailable => "Project duplicate persistence is unavailable",
            Self::OperationTimeout => "Project duplicate operation timed out",
            Self::CommitOutcomeUnknown => "Project duplicate commit outcome is unknown",
            Self::InvariantViolation => "Project duplicate persistence state is invalid",
        })
    }
}

impl std::error::Error for ProjectDuplicateError {}

impl From<CopyError> for ProjectDuplicateError {
    fn from(error: CopyError) -> Self {
        match error {
            CopyError::ActorUnavailable => Self::ActorUnavailable,
            CopyError::Forbidden => Self::Forbidden,
            CopyError::SourceUnavailable => Self::SourceUnavailable,
            CopyError::NamespaceUnavailable => Self::NamespaceUnavailable,
            CopyError::QuotaExceeded => Self::QuotaExceeded,
            CopyError::DatabaseUnavailable => Self::DatabaseUnavailable,
            CopyError::OperationTimeout => Self::OperationTimeout,
            CopyError::InvariantViolation => Self::InvariantViolation,
        }
    }
}

impl From<ShareLinkError> for ProjectDuplicateError {
    fn from(error: ShareLinkError) -> Self {
        match error {
            ShareLinkError::NotFound | ShareLinkError::InvalidInput => Self::SourceUnavailable,
            ShareLinkError::AuthenticationRequired => Self::AuthenticationRequired,
            ShareLinkError::OperationTimeout => Self::OperationTimeout,
            ShareLinkError::DatabaseUnavailable => Self::DatabaseUnavailable,
            _ => Self::InvariantViolation,
        }
    }
}

#[derive(Clone, PartialEq, Eq, Hash)]
pub struct ProjectDuplicateKey(CopyIdempotencyKey);

impl ProjectDuplicateKey {
    pub fn new(value: String) -> Result<Self, ProjectDuplicateError> {
        CopyIdempotencyKey::parse(value)
            .map(Self)
            .ok_or(ProjectDuplicateError::InvalidInput)
    }

    #[must_use]
    pub fn as_str(&self) -> &str {
        self.0.as_str()
    }
}

impl fmt::Debug for ProjectDuplicateKey {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("ProjectDuplicateKey([redacted])")
    }
}

/// Where the copy comes from: a Project the actor can read, or a share link.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DuplicateSource {
    Project {
        owner: ProjectOwner,
        project_id: ProjectId,
    },
    ShareLink(ShareLinkToken),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DuplicateProject {
    pub actor_user_id: UserId,
    pub source: DuplicateSource,
    pub destination_owner: ProjectOwner,
    pub destination_slug: ProjectSlug,
    pub destination_name: ProjectName,
    pub idempotency_key: ProjectDuplicateKey,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProjectDuplicateResult {
    project: Project,
    idempotent_retry: bool,
}

impl ProjectDuplicateResult {
    #[must_use]
    pub const fn project(&self) -> &Project {
        &self.project
    }

    #[must_use]
    pub const fn is_idempotent_retry(&self) -> bool {
        self.idempotent_retry
    }
}

/// The source state captured before materialization and re-checked before
/// the copy becomes visible.
#[derive(Debug, PartialEq, Eq)]
struct SourceSnapshot {
    project_id: ProjectId,
    owner: ProjectOwner,
    name: String,
    template: ProjectTemplate,
    share_link_id: Option<String>,
    bundle: Option<SourceBundle>,
}

#[derive(Debug, PartialEq, Eq)]
struct SourceBundle {
    id: String,
    storage_scope_id: StorageScopeId,
    sha256: [u8; 32],
    object_key: String,
    physical_bytes: u64,
}

#[derive(Clone)]
pub struct ProjectDuplicateService {
    pool: DatabasePool,
    materializer: CanonicalBundleMaterializer,
    operation_timeout: Duration,
}

impl fmt::Debug for ProjectDuplicateService {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ProjectDuplicateService")
            .field("operation_timeout", &self.operation_timeout)
            .finish_non_exhaustive()
    }
}

impl ProjectDuplicateService {
    #[must_use]
    pub fn new(pool: DatabasePool, store: S3ObjectStore) -> Self {
        Self {
            materializer: CanonicalBundleMaterializer::new(pool.clone(), store),
            pool,
            operation_timeout: DEFAULT_TIMEOUT,
        }
    }

    pub async fn duplicate(
        &self,
        request: DuplicateProject,
        audit: &ProjectAuditContext,
    ) -> Result<ProjectDuplicateResult, ProjectDuplicateError> {
        if request.actor_user_id != audit.actor_user_id() {
            return Err(ProjectDuplicateError::InvalidInput);
        }
        time::timeout(self.operation_timeout, self.duplicate_inner(request, audit))
            .await
            .map_err(|_| ProjectDuplicateError::OperationTimeout)?
    }

    async fn duplicate_inner(
        &self,
        request: DuplicateProject,
        audit: &ProjectAuditContext,
    ) -> Result<ProjectDuplicateResult, ProjectDuplicateError> {
        // Phase one captures an authorized source descriptor. Object storage
        // work never runs while database locks are held.
        let mut connection = self
            .pool
            .acquire()
            .await
            .map_err(copy::map_database_error)?;
        let mut transaction = connection.begin().await.map_err(copy::map_sql_error)?;
        configure_transaction(&mut transaction, self.operation_timeout).await?;
        if let Some(result) = replay_existing(&mut transaction, &request).await? {
            return Ok(result);
        }
        let storage_scope_id = authorize_destination(
            &mut transaction,
            request.actor_user_id,
            request.destination_owner,
        )
        .await?;
        let source = resolve_source(&mut transaction, &request).await?;
        transaction.rollback().await.map_err(copy::map_sql_error)?;

        let project_id = ProjectId::new();
        let persisted = match &source.bundle {
            Some(bundle) => {
                let snapshot = self
                    .materializer
                    .load_verified_snapshot(
                        source.project_id,
                        bundle.storage_scope_id,
                        &bundle.object_key,
                        bundle.physical_bytes,
                        &bundle.sha256,
                    )
                    .await
                    .map_err(copy::map_materialization_error)?;
                let prepared = self
                    .materializer
                    .prepare(project_id, storage_scope_id, &snapshot)
                    .await
                    .map_err(copy::map_materialization_error)?;
                Some(
                    self.materializer
                        .persist(prepared)
                        .await
                        .map_err(copy::map_materialization_error)?,
                )
            }
            None => None,
        };

        // Phase two re-checks every fence before exposing the copy.
        let mut connection = self
            .pool
            .acquire()
            .await
            .map_err(copy::map_database_error)?;
        let mut transaction = connection.begin().await.map_err(copy::map_sql_error)?;
        configure_transaction(&mut transaction, self.operation_timeout).await?;
        if let Some(result) = replay_existing(&mut transaction, &request).await? {
            // A losing upload stays in the durable ledger for orphan cleanup.
            return Ok(result);
        }
        let final_scope = authorize_destination(
            &mut transaction,
            request.actor_user_id,
            request.destination_owner,
        )
        .await?;
        if final_scope != storage_scope_id {
            return Err(ProjectDuplicateError::InvariantViolation);
        }
        lock_storage_scope(&mut transaction, storage_scope_id).await?;
        if resolve_source(&mut transaction, &request).await? != source {
            return Err(ProjectDuplicateError::SourceUnavailable);
        }
        let destination = match &persisted {
            Some(persisted) => Some((
                self.materializer
                    .ensure_verified_bundle(&mut transaction, persisted)
                    .await
                    .map_err(copy::map_materialization_error)?,
                persisted.ledger_id(),
            )),
            None => None,
        };
        let result = complete_new_duplicate(
            &mut transaction,
            &request,
            audit,
            project_id,
            storage_scope_id,
            &source,
            destination.as_ref(),
        )
        .await?;
        if let Some(persisted) = &persisted {
            self.materializer
                .finalize_ledger(&mut transaction, persisted)
                .await
                .map_err(copy::map_materialization_error)?;
        }
        transaction.commit().await.map_err(map_commit_error)?;
        Ok(result)
    }
}

async fn complete_new_duplicate(
    transaction: &mut Transaction<'_, Postgres>,
    request: &DuplicateProject,
    audit: &ProjectAuditContext,
    project_id: ProjectId,
    storage_scope_id: StorageScopeId,
    source: &SourceSnapshot,
    destination: Option<&(CanonicalBundleRecord, Uuid)>,
) -> Result<ProjectDuplicateResult, ProjectDuplicateError> {
    if let Some((bundle, _)) = destination {
        enforce_quota(
            transaction,
            storage_scope_id,
            matches!(request.destination_owner, ProjectOwner::Organization(_)),
            u64::try_from(bundle.physical_bytes)
                .map_err(|_| ProjectDuplicateError::InvariantViolation)?,
        )
        .await?;
    }
    let now = transaction_now(transaction).await?;
    ProjectRepository::create(
        transaction,
        &NewProject::new(
            project_id,
            request.destination_owner,
            storage_scope_id,
            request.destination_slug.clone(),
            request.destination_name.clone(),
            source.template,
            now,
        ),
    )
    .await
    .map_err(copy::map_project_repository_error)?;
    let duplicate_id = Uuid::now_v7();
    insert_duplicate(
        transaction,
        duplicate_id,
        request,
        project_id,
        storage_scope_id,
        source,
        destination,
    )
    .await?;
    if let Some((bundle, _)) = destination {
        sqlx::query(
            "INSERT INTO project_bundle_admissions \
             (project_id,storage_scope_id,bundle_id,source_save_session_id,save_session_id,\
              source_project_duplicate_id) \
             VALUES($1::uuid,$2::uuid,$3::uuid,NULL,NULL,$4::uuid)",
        )
        .bind(project_id.to_string())
        .bind(storage_scope_id.to_string())
        .bind(&bundle.id)
        .bind(duplicate_id.to_string())
        .execute(&mut **transaction)
        .await
        .map_err(copy::map_sql_error)?;
        set_initial_working_head(transaction, project_id, &bundle.id).await?;
    }
    let project = ProjectRepository::get_by_id(transaction, request.destination_owner, project_id)
        .await
        .map_err(copy::map_project_repository_error)?
        .ok_or(ProjectDuplicateError::InvariantViolation)?;
    append_duplicate_audit(transaction, audit, now, project_id, source).await?;
    Ok(ProjectDuplicateResult {
        project,
        idempotent_retry: false,
    })
}

/// Serializes one actor/key pair and replays its committed result. A replay
/// with different input is a conflict; the destination must still be usable.
async fn replay_existing(
    transaction: &mut Transaction<'_, Postgres>,
    request: &DuplicateProject,
) -> Result<Option<ProjectDuplicateResult>, ProjectDuplicateError> {
    type Row = (
        String,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        String,
        String,
        String,
    );
    let digest = request.idempotency_key.0.digest().to_vec();
    sqlx::query(
        "SELECT pg_advisory_xact_lock(1886741359,hashtext($1 || ':' || encode($2::bytea,'hex')))",
    )
    .bind(request.actor_user_id.to_string())
    .bind(&digest)
    .execute(&mut **transaction)
    .await
    .map_err(copy::map_sql_error)?;
    let Some(row) = sqlx::query_as::<_, Row>(
        "SELECT duplicate.source_project_id::text,duplicate.source_kind,\
                link.token_digest_hex,duplicate.destination_owner_user_id::text,\
                duplicate.destination_owner_organization_id::text,duplicate.destination_slug,\
                duplicate.destination_name,duplicate.destination_project_id::text \
         FROM project_duplicates duplicate \
         LEFT JOIN LATERAL (SELECT encode(token_digest,'hex') AS token_digest_hex \
              FROM project_share_links WHERE id=duplicate.source_share_link_id) link ON TRUE \
         WHERE duplicate.actor_user_id=$1::uuid AND duplicate.idempotency_digest=$2::bytea",
    )
    .bind(request.actor_user_id.to_string())
    .bind(&digest)
    .fetch_optional(&mut **transaction)
    .await
    .map_err(copy::map_sql_error)?
    else {
        return Ok(None);
    };
    let source_matches = match &request.source {
        DuplicateSource::Project { project_id, .. } => {
            row.1 == "project" && row.0 == project_id.to_string()
        }
        DuplicateSource::ShareLink(token) => {
            row.1 == "share-link" && row.2.as_deref() == Some(hex(&token.digest()).as_str())
        }
    };
    let owner_matches = match request.destination_owner {
        ProjectOwner::User(id) => row.3.as_deref() == Some(&*id.to_string()) && row.4.is_none(),
        ProjectOwner::Organization(id) => {
            row.3.is_none() && row.4.as_deref() == Some(&*id.to_string())
        }
    };
    if !source_matches
        || !owner_matches
        || row.5 != request.destination_slug.as_str()
        || row.6 != request.destination_name.as_str()
    {
        return Err(ProjectDuplicateError::IdempotencyConflict);
    }
    // A retry is not an authorization bypass for the destination Workspace.
    authorize_destination(
        transaction,
        request.actor_user_id,
        request.destination_owner,
    )
    .await?;
    let project_id = row
        .7
        .parse()
        .map_err(|_| ProjectDuplicateError::InvariantViolation)?;
    let project = ProjectRepository::get_by_id(transaction, request.destination_owner, project_id)
        .await
        .map_err(copy::map_project_repository_error)?
        .ok_or(ProjectDuplicateError::ResultUnavailable)?;
    Ok(Some(ProjectDuplicateResult {
        project,
        idempotent_retry: true,
    }))
}

/// Authorizes read access to the source and captures its latest saved state.
async fn resolve_source(
    transaction: &mut Transaction<'_, Postgres>,
    request: &DuplicateProject,
) -> Result<SourceSnapshot, ProjectDuplicateError> {
    let (project_id, owner, share_link_id) = match &request.source {
        DuplicateSource::Project { owner, project_id } => {
            let role = ProjectAccessRepository::resolve_effective_role(
                transaction,
                *project_id,
                request.actor_user_id,
            )
            .await
            .map_err(map_access_error)?;
            if role < EffectiveProjectRole::Read {
                return Err(ProjectDuplicateError::SourceUnavailable);
            }
            (*project_id, *owner, None)
        }
        DuplicateSource::ShareLink(token) => {
            let shared =
                lock_shared_project(transaction, &token.digest(), Some(request.actor_user_id))
                    .await?;
            (
                shared.project_id,
                shared.owner,
                Some(shared.link_id.to_string()),
            )
        }
    };
    let project = ProjectRepository::get_by_id(transaction, owner, project_id)
        .await
        .map_err(copy::map_project_repository_error)?
        .ok_or(ProjectDuplicateError::SourceUnavailable)?;
    type BundleRow = (String, String, Vec<u8>, String, i64);
    let bundle = sqlx::query_as::<_, BundleRow>(
        "SELECT bundle.id::text,project.storage_scope_id::text,bundle.sha256,bundle.object_key,\
                bundle.physical_bytes \
         FROM projects project \
         JOIN bundles bundle ON bundle.id=project.working_head_bundle_id \
              AND bundle.verification_state='verified' AND bundle.format='project-bundle-v1' \
         WHERE project.id=$1::uuid \
         FOR SHARE OF project,bundle",
    )
    .bind(project_id.to_string())
    .fetch_optional(&mut **transaction)
    .await
    .map_err(copy::map_sql_error)?
    .map(|row| -> Result<SourceBundle, ProjectDuplicateError> {
        Ok(SourceBundle {
            id: row.0,
            storage_scope_id: row
                .1
                .parse()
                .map_err(|_| ProjectDuplicateError::InvariantViolation)?,
            sha256: row
                .2
                .try_into()
                .map_err(|_| ProjectDuplicateError::InvariantViolation)?,
            object_key: row.3,
            physical_bytes: u64::try_from(row.4)
                .map_err(|_| ProjectDuplicateError::InvariantViolation)?,
        })
    })
    .transpose()?;
    Ok(SourceSnapshot {
        project_id,
        owner,
        name: project.name().as_str().to_owned(),
        template: project.template(),
        share_link_id,
        bundle,
    })
}

async fn insert_duplicate(
    transaction: &mut Transaction<'_, Postgres>,
    duplicate_id: Uuid,
    request: &DuplicateProject,
    project_id: ProjectId,
    storage_scope_id: StorageScopeId,
    source: &SourceSnapshot,
    destination: Option<&(CanonicalBundleRecord, Uuid)>,
) -> Result<(), ProjectDuplicateError> {
    let (source_user, source_organization) = owner_columns(source.owner);
    let (destination_user, destination_organization) = owner_columns(request.destination_owner);
    sqlx::query(
        "INSERT INTO project_duplicates \
         (id,actor_user_id,idempotency_digest,source_kind,source_project_id,source_share_link_id,\
          source_owner_user_id,source_owner_organization_id,source_name,source_bundle_id,\
          destination_bundle_id,canonical_materialization_id,destination_project_id,\
          destination_owner_user_id,destination_owner_organization_id,\
          destination_storage_scope_id,destination_slug,destination_name) \
         VALUES($1::uuid,$2::uuid,$3,$4,$5::uuid,$6::uuid,$7::uuid,$8::uuid,$9,$10::uuid,\
                $11::uuid,$12::uuid,$13::uuid,$14::uuid,$15::uuid,$16::uuid,$17,$18)",
    )
    .bind(duplicate_id.to_string())
    .bind(request.actor_user_id.to_string())
    .bind(request.idempotency_key.0.digest().to_vec())
    .bind(source_kind(source))
    .bind(source.project_id.to_string())
    .bind(source.share_link_id.as_deref())
    .bind(source_user)
    .bind(source_organization)
    .bind(&source.name)
    .bind(source.bundle.as_ref().map(|bundle| bundle.id.as_str()))
    .bind(destination.map(|(bundle, _)| bundle.id.as_str()))
    .bind(destination.map(|(_, ledger)| ledger.to_string()))
    .bind(project_id.to_string())
    .bind(destination_user)
    .bind(destination_organization)
    .bind(storage_scope_id.to_string())
    .bind(request.destination_slug.as_str())
    .bind(request.destination_name.as_str())
    .execute(&mut **transaction)
    .await
    .map_err(copy::map_sql_error)?;
    Ok(())
}

async fn append_duplicate_audit(
    transaction: &mut Transaction<'_, Postgres>,
    audit: &ProjectAuditContext,
    occurred_at: Timestamp,
    project_id: ProjectId,
    source: &SourceSnapshot,
) -> Result<(), ProjectDuplicateError> {
    let event = AuditEvent::new(AuditEventFields {
        id: audit.event_id(),
        occurred_at,
        actor: AuditActor {
            kind: ActorType::User,
            id: audit.actor_user_id().to_string(),
            user_id: Some(audit.actor_user_id()),
            display_name: audit.actor_display_name(),
        },
        action_code: "project.duplicated".into(),
        target: AuditTarget {
            kind: "project".into(),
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
        changed_fields: vec![
            "project".into(),
            "working_head_bundle_id".into(),
            "lock_version".into(),
        ],
        metadata: AuditMetadata::new(json!({
            "source": source_kind(source),
            "sourceProjectId": source.project_id.to_string(),
            "shareLinkId": source.share_link_id,
            "copiedContent": source.bundle.is_some(),
        }))
        .map_err(|_| ProjectDuplicateError::InvariantViolation)?,
    })
    .map_err(|_| ProjectDuplicateError::InvalidInput)?;
    AuditWriter::append(transaction, &event)
        .await
        .map_err(|_| ProjectDuplicateError::AuditUnavailable)
}

fn source_kind(source: &SourceSnapshot) -> &'static str {
    if source.share_link_id.is_some() {
        "share-link"
    } else {
        "project"
    }
}

fn owner_columns(owner: ProjectOwner) -> (Option<String>, Option<String>) {
    match owner {
        ProjectOwner::User(id) => (Some(id.to_string()), None),
        ProjectOwner::Organization(id) => (None, Some(id.to_string())),
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn map_access_error(error: ProjectAccessError) -> ProjectDuplicateError {
    match error {
        ProjectAccessError::ProjectUnavailable => ProjectDuplicateError::SourceUnavailable,
        ProjectAccessError::OperationTimeout => ProjectDuplicateError::OperationTimeout,
        ProjectAccessError::InvalidPersistedState => ProjectDuplicateError::InvariantViolation,
        _ => ProjectDuplicateError::DatabaseUnavailable,
    }
}

fn map_commit_error(error: sqlx::Error) -> ProjectDuplicateError {
    if error.as_database_error().is_some() {
        copy::map_sql_error(error).into()
    } else {
        ProjectDuplicateError::CommitOutcomeUnknown
    }
}
