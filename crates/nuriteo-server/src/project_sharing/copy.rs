//! Copy machinery shared by Published Example forks and Project duplicates.
//!
//! Both operations re-materialize one verified source Bundle with a new
//! destination identity, then expose it atomically as the first Working Head
//! of a new Project. The destination fences here (actor, Workspace, quota and
//! the initial Working Head transition) must stay identical for both.

use std::{fmt, time::Duration};

use ::time::OffsetDateTime;
use sha2::{Digest as _, Sha256};
use sqlx::{Postgres, Transaction};

use crate::{
    database::DatabaseError,
    identity::{Timestamp, UserId},
    policy::EffectivePolicyEngine,
    project::{ProjectConflict, ProjectId, ProjectOwner, ProjectRepositoryError},
    save::MaterializationError,
    workspace::StorageScopeId,
};

const MIN_IDEMPOTENCY_KEY_BYTES: usize = 8;
const MAX_IDEMPOTENCY_KEY_BYTES: usize = 128;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CopyError {
    ActorUnavailable,
    Forbidden,
    SourceUnavailable,
    NamespaceUnavailable,
    QuotaExceeded,
    DatabaseUnavailable,
    OperationTimeout,
    InvariantViolation,
}

impl fmt::Display for CopyError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::ActorUnavailable => "copy actor is unavailable",
            Self::Forbidden => "copy destination is forbidden",
            Self::SourceUnavailable => "copy source is unavailable",
            Self::NamespaceUnavailable => "copy destination namespace is unavailable",
            Self::QuotaExceeded => "copy exceeds Workspace storage quota",
            Self::DatabaseUnavailable => "copy persistence is unavailable",
            Self::OperationTimeout => "copy operation timed out",
            Self::InvariantViolation => "copy persistence state is invalid",
        })
    }
}

impl std::error::Error for CopyError {}

/// Client-chosen idempotency key for a copy request. Only its SHA-256 digest is
/// persisted, scoped to the actor.
#[derive(Clone, PartialEq, Eq, Hash)]
pub(crate) struct CopyIdempotencyKey(String);

impl CopyIdempotencyKey {
    pub(crate) fn parse(value: String) -> Option<Self> {
        let valid_length =
            (MIN_IDEMPOTENCY_KEY_BYTES..=MAX_IDEMPOTENCY_KEY_BYTES).contains(&value.len());
        let valid_bytes = value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b':' | b'-'));
        (valid_length && valid_bytes).then_some(Self(value))
    }

    pub(crate) fn as_str(&self) -> &str {
        &self.0
    }

    pub(crate) fn digest(&self) -> [u8; 32] {
        Sha256::digest(self.0.as_bytes()).into()
    }
}

impl fmt::Debug for CopyIdempotencyKey {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("CopyIdempotencyKey([redacted])")
    }
}

/// Verifies that the actor may create a Project in `owner` and returns the
/// destination Storage Scope. Personal Workspaces accept only their owner;
/// Organization Workspaces accept only active Organization owners, matching
/// the ordinary Project create rule.
pub(crate) async fn authorize_destination(
    transaction: &mut Transaction<'_, Postgres>,
    actor_user_id: UserId,
    owner: ProjectOwner,
) -> Result<StorageScopeId, CopyError> {
    let actor_status: Option<String> =
        sqlx::query_scalar("SELECT status FROM users WHERE id=$1::uuid FOR SHARE")
            .bind(actor_user_id.to_string())
            .fetch_optional(&mut **transaction)
            .await
            .map_err(map_sql_error)?;
    if actor_status.as_deref() != Some("active") {
        return Err(CopyError::ActorUnavailable);
    }
    let scope: Option<String> = match owner {
        ProjectOwner::User(owner_user_id) => {
            if owner_user_id != actor_user_id {
                return Err(CopyError::Forbidden);
            }
            sqlx::query_scalar(
                "SELECT id::text FROM storage_scopes \
                 WHERE owner_user_id=$1::uuid AND owner_organization_id IS NULL FOR SHARE",
            )
            .bind(owner_user_id.to_string())
            .fetch_optional(&mut **transaction)
            .await
        }
        ProjectOwner::Organization(organization_id) => {
            let organization_status: Option<String> =
                sqlx::query_scalar("SELECT status FROM organizations WHERE id=$1::uuid FOR SHARE")
                    .bind(organization_id.to_string())
                    .fetch_optional(&mut **transaction)
                    .await
                    .map_err(map_sql_error)?;
            if organization_status.as_deref() != Some("active") {
                return Err(CopyError::Forbidden);
            }
            let role: Option<String> = sqlx::query_scalar(
                "SELECT role FROM organization_memberships \
                 WHERE organization_id=$1::uuid AND user_id=$2::uuid FOR SHARE",
            )
            .bind(organization_id.to_string())
            .bind(actor_user_id.to_string())
            .fetch_optional(&mut **transaction)
            .await
            .map_err(map_sql_error)?;
            if role.as_deref() != Some("owner") {
                return Err(CopyError::Forbidden);
            }
            sqlx::query_scalar(
                "SELECT id::text FROM storage_scopes \
                 WHERE owner_organization_id=$1::uuid AND owner_user_id IS NULL FOR SHARE",
            )
            .bind(organization_id.to_string())
            .fetch_optional(&mut **transaction)
            .await
        }
    }
    .map_err(map_sql_error)?;
    scope
        .ok_or(CopyError::InvariantViolation)?
        .parse()
        .map_err(|_| CopyError::InvariantViolation)
}

pub(crate) async fn lock_storage_scope(
    transaction: &mut Transaction<'_, Postgres>,
    storage_scope_id: StorageScopeId,
) -> Result<(), CopyError> {
    let found: Option<String> =
        sqlx::query_scalar("SELECT id::text FROM storage_scopes WHERE id=$1::uuid FOR UPDATE")
            .bind(storage_scope_id.to_string())
            .fetch_optional(&mut **transaction)
            .await
            .map_err(map_sql_error)?;
    found.map(|_| ()).ok_or(CopyError::InvariantViolation)
}

/// Rejects the copy when the destination Workspace would exceed its quota.
/// The caller must hold the Storage Scope update lock.
pub(crate) async fn enforce_quota(
    transaction: &mut Transaction<'_, Postgres>,
    storage_scope_id: StorageScopeId,
    organization: bool,
    destination_physical_bytes: u64,
) -> Result<(), CopyError> {
    let quota = EffectivePolicyEngine::load_in_transaction(transaction)
        .await
        .map_err(|_| CopyError::InvariantViolation)?
        .workspace_quota(organization)
        .map_err(|_| CopyError::InvariantViolation)?;
    let row: (String, String) = sqlx::query_as(
        "WITH live_bundles AS ( \
             SELECT working_head_bundle_id AS bundle_id FROM projects \
             WHERE storage_scope_id=$1::uuid AND working_head_bundle_id IS NOT NULL \
             UNION SELECT bundle_id FROM project_bundle_refs WHERE storage_scope_id=$1::uuid \
         ), usage AS ( \
             SELECT COALESCE(SUM(bundle.physical_bytes),0)::text AS bytes \
             FROM live_bundles live JOIN bundles bundle ON bundle.id=live.bundle_id \
         ), reserved AS ( \
             SELECT COALESCE(SUM(reservation.reserved_bytes),0)::text AS bytes \
             FROM storage_reservations reservation \
             JOIN save_sessions session ON session.id=reservation.save_session_id \
             WHERE reservation.storage_scope_id=$1::uuid \
               AND reservation.expires_at>transaction_timestamp() \
               AND session.state IN ('created','uploading','verifying') \
         ) SELECT usage.bytes,reserved.bytes \
         FROM usage CROSS JOIN reserved",
    )
    .bind(storage_scope_id.to_string())
    .fetch_one(&mut **transaction)
    .await
    .map_err(map_sql_error)?;
    let used = parse_bytes(&row.0)?;
    let reserved = parse_bytes(&row.1)?;
    let projected = used
        .checked_add(reserved)
        .and_then(|value| value.checked_add(destination_physical_bytes))
        .ok_or(CopyError::InvariantViolation)?;
    if quota.limit_bytes().is_some_and(|limit| projected > limit) {
        return Err(CopyError::QuotaExceeded);
    }
    Ok(())
}

fn parse_bytes(value: &str) -> Result<u64, CopyError> {
    value.parse().map_err(|_| CopyError::InvariantViolation)
}

/// Exposes the destination Bundle as the first Working Head of a Project that
/// was created in the same transaction.
pub(crate) async fn set_initial_working_head(
    transaction: &mut Transaction<'_, Postgres>,
    project_id: ProjectId,
    bundle_id: &str,
) -> Result<(), CopyError> {
    let result = sqlx::query(
        "UPDATE projects SET working_head_bundle_id=$2::uuid,lock_version=lock_version+1,\
                updated_at=transaction_timestamp() \
         WHERE id=$1::uuid AND working_head_bundle_id IS NULL AND lock_version=1 AND state='active'",
    )
    .bind(project_id.to_string())
    .bind(bundle_id)
    .execute(&mut **transaction)
    .await
    .map_err(map_sql_error)?;
    if result.rows_affected() != 1 {
        return Err(CopyError::InvariantViolation);
    }
    Ok(())
}

pub(crate) async fn transaction_now(
    transaction: &mut Transaction<'_, Postgres>,
) -> Result<Timestamp, CopyError> {
    let value: OffsetDateTime = sqlx::query_scalar("SELECT transaction_timestamp()")
        .fetch_one(&mut **transaction)
        .await
        .map_err(map_sql_error)?;
    Timestamp::from_datetime(value).map_err(|_| CopyError::InvariantViolation)
}

pub(crate) async fn configure_transaction(
    transaction: &mut Transaction<'_, Postgres>,
    timeout: Duration,
) -> Result<(), CopyError> {
    let millis = timeout.as_millis().max(1);
    sqlx::query(
        "SELECT set_config('statement_timeout',$1,true),set_config('lock_timeout',$1,true)",
    )
    .bind(format!("{millis}ms"))
    .execute(&mut **transaction)
    .await
    .map_err(map_sql_error)?;
    Ok(())
}

pub(crate) fn map_database_error(error: DatabaseError) -> CopyError {
    match error {
        DatabaseError::AcquireTimeout => CopyError::OperationTimeout,
        _ => CopyError::DatabaseUnavailable,
    }
}

pub(crate) fn map_project_repository_error(error: ProjectRepositoryError) -> CopyError {
    match error {
        ProjectRepositoryError::Conflict(
            ProjectConflict::IdentifierExists | ProjectConflict::NamespaceUnavailable,
        ) => CopyError::NamespaceUnavailable,
        ProjectRepositoryError::Conflict(ProjectConflict::OwnerScopeMismatch)
        | ProjectRepositoryError::InvalidPersistedState => CopyError::InvariantViolation,
        ProjectRepositoryError::OperationTimeout => CopyError::OperationTimeout,
        ProjectRepositoryError::PersistenceUnavailable
        | ProjectRepositoryError::InvalidPageLimit => CopyError::DatabaseUnavailable,
    }
}

pub(crate) fn map_sql_error(error: sqlx::Error) -> CopyError {
    match error
        .as_database_error()
        .and_then(|database| database.code())
        .as_deref()
    {
        Some("57014" | "55P03") => CopyError::OperationTimeout,
        Some("23505") => CopyError::NamespaceUnavailable,
        Some("23503" | "23514") => CopyError::InvariantViolation,
        _ => CopyError::DatabaseUnavailable,
    }
}

pub(crate) fn map_materialization_error(error: MaterializationError) -> CopyError {
    match error {
        MaterializationError::InvalidBundle => CopyError::SourceUnavailable,
        MaterializationError::Storage | MaterializationError::Database => {
            CopyError::DatabaseUnavailable
        }
        MaterializationError::GcFenced => CopyError::InvariantViolation,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idempotency_keys_are_bounded_ascii_tokens() {
        assert!(CopyIdempotencyKey::parse("short".into()).is_none());
        assert!(CopyIdempotencyKey::parse("x".repeat(129)).is_none());
        assert!(CopyIdempotencyKey::parse("has space-01".into()).is_none());
        let key = CopyIdempotencyKey::parse("dup:request.01_a-b".into()).unwrap();
        assert_eq!(key.as_str(), "dup:request.01_a-b");
        assert_eq!(format!("{key:?}"), "CopyIdempotencyKey([redacted])");
        assert_ne!(
            key.digest(),
            CopyIdempotencyKey::parse("dup:request.02_a-b".into())
                .unwrap()
                .digest()
        );
    }
}
