//! User-scoped Git credentials and bounded server-side remote operations.
//!
//! The browser receives connection metadata and operation summaries only. The
//! decrypted HTTPS credential is handed directly to the in-process executor and
//! is never represented by an API DTO.

use std::any::Any;

use std::fmt;

use std::future::Future;

use std::pin::Pin;

use std::str::FromStr;

use std::sync::Arc;

use std::time::Duration;

use ::time::OffsetDateTime;

use sqlx::{Acquire, PgConnection, Postgres, Row, Transaction};

use tokio::time;

use uuid::Uuid;

use crate::database::DatabasePool;

use crate::git_provider::{
    GitProviderError, GitProviderMetadata, GitProviderService, GitProviderState,
};

use crate::identity::{SessionId, UserId};

use crate::integration::{
    CredentialIdentity, IntegrationError, IntegrationRepository, MasterKeyring, SecretValue,
};

use crate::object_storage::S3ObjectStore;

use crate::project::{EffectiveProjectRole, ProjectAccessRepository, ProjectId};

use crate::quota::EffectiveQuota;

use crate::workspace::StorageScopeId;

pub mod changes;

pub mod embedded;

pub mod forge;

mod branches;

mod http_routes;

mod repository_open;

mod http_service;

pub mod transport_security;

pub mod working_head;

pub(crate) use http_routes::openapi_router;

pub use http_service::{GitHttpError, GitHttpService};

pub use repository_open::{
    AdvertisedRefs, GitReferenceKind, GitRepositoryHost, GitRepositoryLocator,
    GitRepositoryOpenRequest, GitRepositoryOpened, ResolvedReference,
};

const INSTANCE_ID: &str = "instance";

const INTEGRATION_TYPE: &str = "git_user";

const CREDENTIAL_KIND: &str = "https_token";

const DEFAULT_OPERATION_TIMEOUT: Duration = Duration::from_secs(30);

const MIN_OPERATION_TIMEOUT: Duration = Duration::from_secs(1);

const MAX_OPERATION_TIMEOUT: Duration = Duration::from_secs(60);

const MAX_BRANCH_BYTES: usize = 255;

const MAX_COMMIT_MESSAGE_BYTES: usize = 10 * 1024;

const MAX_CHANGED_OBJECTS: u64 = 100_000;

const MAX_TRANSFER_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitCredentialConnection {
    pub id: Uuid,
    pub user_id: UserId,
    pub provider_id: Uuid,
    pub credential_version: u64,
    pub connection_version: u64,
    pub created_at: OffsetDateTime,
    pub updated_at: OffsetDateTime,
}

/// Decrypted credential available only to the in-process transport adapter.
/// Its `Debug` implementation is inherited from `SecretValue` and redacted.
pub struct GitCredential(SecretValue);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitRemoteBinding {
    pub project_id: ProjectId,
    pub provider_id: Uuid,
    pub repository_url: String,
    pub branch: String,
    pub remote_head_sha: String,
    pub remote_version: u64,
    pub created_at: OffsetDateTime,
    pub updated_at: OffsetDateTime,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitOperationOutcome {
    previous_head_sha: Option<String>,
    head_sha: String,
    changed_objects: u64,
    transferred_bytes: u64,
    materialized_tree: Option<embedded::GitTreeSnapshot>,
}

#[derive(Debug)]
pub struct GitExecution<'a> {
    pub provider: &'a GitProviderMetadata,
    pub repository_url: &'a str,
    pub branch: &'a str,
    pub credential: &'a GitCredential,
}

#[derive(Debug)]
pub struct GitUpdateExecution<'a> {
    pub remote: GitExecution<'a>,
    pub expected_remote_head_sha: &'a str,
}

#[derive(Debug)]
pub struct GitPushExecution<'a> {
    pub update: GitUpdateExecution<'a>,
    /// Branch that receives the commit. Equal to `update.remote.branch` for a
    /// normal push; a different name pushes the commit to that branch instead
    /// (creating it, or fast-forwarding it when it already points at the
    /// expected parent).
    pub target_branch: &'a str,
    pub commit_message: &'a str,
    pub working_tree: &'a embedded::GitTreeSnapshot,
}

/// Reads the exact tree of one already-synchronized commit on a branch.
#[derive(Debug)]
pub struct GitSnapshotExecution<'a> {
    pub remote: GitExecution<'a>,
    pub commit_sha: &'a str,
}

/// Creates `new_branch` on the remote pointing at `commit_sha`, which must be
/// reachable from `remote.branch`. Never moves an existing branch.
#[derive(Debug)]
pub struct GitCreateBranchExecution<'a> {
    pub remote: GitExecution<'a>,
    pub commit_sha: &'a str,
    pub new_branch: &'a str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitBranchRef {
    pub name: String,
    pub head_sha: String,
}

pub type GitExecutionFuture<'a> =
    Pin<Box<dyn Future<Output = Result<GitOperationOutcome, GitExecutorError>> + Send + 'a>>;

/// One read-only snapshot request for opening a repository as a new Project.
/// `tree_path` is the raw `<ref>/<path>` remainder of a `/tree/` URL; the
/// executor resolves it against the refs the remote advertises.
#[derive(Debug)]
pub struct GitSnapshotRequest<'a> {
    pub provider: &'a GitProviderMetadata,
    pub repository_url: &'a str,
    pub tree_path: Option<&'a str>,
    /// `None` fetches anonymously; only public repositories are readable then.
    pub credential: Option<&'a GitCredential>,
}

/// A bounded, symlink-free tree at one resolved ref, limited to the requested
/// subdirectory when the ref path carried one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitRepositorySnapshot {
    pub reference: ResolvedReference,
    pub head_sha: String,
    pub tree: embedded::GitTreeSnapshot,
    /// Symlinks and submodules that project-bundle-v1 cannot represent.
    pub skipped_entries: u64,
    pub transferred_bytes: u64,
}

pub type GitSnapshotFuture<'a> =
    Pin<Box<dyn Future<Output = Result<GitRepositorySnapshot, GitExecutorError>> + Send + 'a>>;
pub type GitExecutorFuture<'a, T> =
    Pin<Box<dyn Future<Output = Result<T, GitExecutorError>> + Send + 'a>>;

/// Narrow adapter boundary for a bounded HTTPS Git implementation.
/// Implementations must not log, persist, or return `GitCredential` contents.
pub trait GitRemoteExecutor: Send + Sync {
    fn import<'a>(&'a self, input: GitExecution<'a>) -> GitExecutionFuture<'a>;
    fn pull<'a>(&'a self, input: GitUpdateExecution<'a>) -> GitExecutionFuture<'a>;
    fn commit_and_push<'a>(&'a self, input: GitPushExecution<'a>) -> GitExecutionFuture<'a>;

    /// Lists remote branches (`refs/heads/*`). `input.branch` is ignored.
    fn list_branches<'a>(
        &'a self,
        _input: GitExecution<'a>,
    ) -> GitExecutorFuture<'a, Vec<GitBranchRef>> {
        Box::pin(async { Err(GitExecutorError::Unavailable) })
    }

    fn snapshot<'a>(
        &'a self,
        _input: GitSnapshotExecution<'a>,
    ) -> GitExecutorFuture<'a, embedded::GitTreeSnapshot> {
        Box::pin(async { Err(GitExecutorError::Unavailable) })
    }

    fn create_branch<'a>(
        &'a self,
        _input: GitCreateBranchExecution<'a>,
    ) -> GitExecutorFuture<'a, ()> {
        Box::pin(async { Err(GitExecutorError::Unavailable) })
    }

    /// Reads one ref of a repository without binding it to a Project.
    fn fetch_snapshot<'a>(&'a self, input: GitSnapshotRequest<'a>) -> GitSnapshotFuture<'a> {
        let _ = input;
        Box::pin(async { Err(GitExecutorError::Unavailable) })
    }
}

pub type GitWorkingHeadFuture<'a, T> =
    Pin<Box<dyn Future<Output = Result<T, GitExecutorError>> + Send + 'a>>;

pub struct GitWorkingHeadPrepare<'a> {
    pub project_id: ProjectId,
    pub storage_scope_id: StorageScopeId,
    pub actor_user_id: UserId,
    pub remote_head_sha: &'a str,
    pub tree: &'a embedded::GitTreeSnapshot,
}

pub struct GitWorkingHeadPreparation(Box<dyn Any + Send>);

pub trait GitWorkingHeadStore: Send + Sync {
    fn prepare<'a>(
        &'a self,
        input: GitWorkingHeadPrepare<'a>,
    ) -> GitWorkingHeadFuture<'a, GitWorkingHeadPreparation>;

    /// Finalizes a previously persisted Bundle. Implementations must not
    /// perform object-storage or other network I/O through this boundary.
    fn finalize<'a>(
        &'a self,
        connection: &'a mut PgConnection,
        prepared: GitWorkingHeadPreparation,
    ) -> GitWorkingHeadFuture<'a, ()>;

    fn load<'a>(
        &'a self,
        connection: &'a mut PgConnection,
        project_id: ProjectId,
        actor_user_id: UserId,
    ) -> GitWorkingHeadFuture<'a, embedded::GitTreeSnapshot>;

    /// Loads a saved tree of the Project: its Working Head or one of its
    /// explicit versions / recovery checkpoints. Callers authorize first.
    fn load_reference<'a>(
        &'a self,
        _connection: &'a mut PgConnection,
        _project_id: ProjectId,
        _reference: GitTreeReference,
    ) -> GitWorkingHeadFuture<'a, embedded::GitTreeSnapshot> {
        Box::pin(async { Err(GitExecutorError::Unavailable) })
    }
}

/// A saved Project tree that can be compared with another.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GitTreeReference {
    WorkingHead,
    Version(Uuid),
    Recovery(Uuid),
}

#[derive(Debug, Default, Clone, Copy)]
pub struct UnavailableGitWorkingHeadStore;

/// Explicit fail-closed adapter used until a production HTTPS Git transport is
/// configured. It prevents route composition from silently pretending that
/// remote operations are available.
#[derive(Debug, Default, Clone, Copy)]
pub struct UnavailableGitExecutor;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GitExecutorError {
    AuthenticationFailed,
    NonFastForward,
    RepositoryUnavailable,
    /// The repository, ref or subdirectory does not exist (or is hidden).
    NotFound,
    /// The remote answered HTTP 429 or reported a rate limit.
    RateLimited,
    TransferLimitExceeded,
    /// A file path is longer or deeper than a Project may hold.
    UnsupportedPath,
    InvalidRemote,
    /// The commit expected by the caller is not reachable on the remote.
    CommitNotFound,
    /// A branch that must be created already exists on the remote.
    BranchExists,
    Unavailable,
}

#[derive(Clone)]
pub struct GitOperationService {
    integrations: IntegrationRepository,
    providers: GitProviderService,
    executor: Arc<dyn GitRemoteExecutor>,
    working_heads: Arc<dyn GitWorkingHeadStore>,
    forge: Arc<dyn forge::ForgeHttp>,
    base_cache: Arc<std::sync::Mutex<branches::BaseTreeCache>>,
    operation_timeout: Duration,
}

#[cfg(test)]
const fn map_finalize_error(
    error: GitOperationError,
    remote_push_completed: bool,
) -> GitOperationError {
    if remote_push_completed {
        GitOperationError::CommitOutcomeUnknown
    } else {
        error
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum GitOperationError {
    InvalidInput,
    AuthenticationFailed,
    ReauthenticationRequired,
    Forbidden,
    NotFound,
    AlreadyConnected,
    Conflict,
    NonFastForward,
    ProviderUnavailable,
    CredentialUnavailable,
    TransferLimitExceeded,
    /// The repository holds a path the Studio cannot open: too long, too deep
    /// or not NFC.
    UnsupportedPath,
    RateLimited,
    OperationTimeout,
    /// The remote accepted a push, but Nuriteo could not durably finalize its
    /// local head record. Callers must reconcile the remote before retrying;
    /// blindly retrying can create a second commit.
    CommitOutcomeUnknown,
    Unavailable,
}

const fn map_integration_error(error: IntegrationError) -> GitOperationError {
    match error {
        IntegrationError::InvalidInput => GitOperationError::InvalidInput,
        IntegrationError::CredentialUnavailable | IntegrationError::KeyConfiguration => {
            GitOperationError::CredentialUnavailable
        }
        IntegrationError::Conflict => GitOperationError::Conflict,
        _ => GitOperationError::Unavailable,
    }
}

const fn map_provider_error(error: GitProviderError) -> GitOperationError {
    match error {
        GitProviderError::InvalidInput => GitOperationError::InvalidInput,
        GitProviderError::NotFound => GitOperationError::ProviderUnavailable,
        GitProviderError::Conflict => GitOperationError::Conflict,
        _ => GitOperationError::Unavailable,
    }
}

const fn map_executor_error(error: GitExecutorError) -> GitOperationError {
    match error {
        GitExecutorError::AuthenticationFailed => GitOperationError::AuthenticationFailed,
        GitExecutorError::NonFastForward => GitOperationError::NonFastForward,
        GitExecutorError::TransferLimitExceeded => GitOperationError::TransferLimitExceeded,
        GitExecutorError::UnsupportedPath => GitOperationError::UnsupportedPath,
        GitExecutorError::InvalidRemote => GitOperationError::InvalidInput,
        GitExecutorError::NotFound => GitOperationError::NotFound,
        GitExecutorError::RateLimited => GitOperationError::RateLimited,
        GitExecutorError::CommitNotFound => GitOperationError::NonFastForward,
        GitExecutorError::BranchExists => GitOperationError::Conflict,
        GitExecutorError::RepositoryUnavailable | GitExecutorError::Unavailable => {
            GitOperationError::Unavailable
        }
    }
}

/// Refuses a fetched tree that would not make a Project the Studio opens,
/// before its bundle is encoded or stored. Every Git path that writes a
/// Working Head (open, import, pull) calls this first.
fn ensure_openable(tree: &embedded::GitTreeSnapshot) -> Result<(), GitOperationError> {
    crate::save::check_git_snapshot(tree).map_err(|rejection| match rejection {
        crate::save::GitSnapshotRejection::TooLarge => GitOperationError::TransferLimitExceeded,
        crate::save::GitSnapshotRejection::UnsupportedPath => GitOperationError::UnsupportedPath,
        crate::save::GitSnapshotRejection::Invalid => GitOperationError::InvalidInput,
    })
}

#[cfg(test)]
mod tests;

mod materialization;
pub(crate) use materialization::*;
mod remotes;
pub(crate) use remotes::*;
mod connection_rows;
pub(crate) use connection_rows::*;
