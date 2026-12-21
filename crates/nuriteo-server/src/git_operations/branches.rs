//! Branches, uncommitted changes and pull/merge requests for a linked Project.
//!
//! Every operation acts on the server-saved Working Head. Browser drafts that
//! were never saved to the server are outside this boundary.
//!
//! Branch switch rule: switching replaces the server-saved files with the
//! target branch. When the Working Head differs from the last synchronized
//! commit the switch is refused with `Conflict` unless the caller explicitly
//! discards those changes; even then the replaced Working Head is kept as a
//! recovery checkpoint by the Working Head store.

use std::str::FromStr;
use std::sync::Arc;

use ::time::OffsetDateTime;
use sqlx::{Acquire, Row};
use uuid::Uuid;

use super::changes::{self, FileChange, FileDiff, RevertError};
use super::connection_rows::*;
use super::embedded::GitTreeSnapshot;
use super::forge::{self, PullRequestDraft, PullRequestState};
use super::remotes::{require_project_read, require_project_write};
use super::{
    GitBranchRef, GitCreateBranchExecution, GitCredential, GitExecution, GitOperationError,
    GitOperationOutcome, GitOperationService, GitRemoteBinding, GitSnapshotExecution,
    GitTreeReference, GitWorkingHeadPrepare, map_executor_error,
};
use crate::git_provider::GitProviderMetadata;
use crate::identity::UserId;
use crate::project::ProjectId;
use crate::workspace::StorageScopeId;

const BASE_CACHE_ENTRIES: usize = 4;
/// Trees larger than this are not kept in memory between requests.
const BASE_CACHE_MAX_BYTES: u64 = 32 * 1024 * 1024;
const MAX_LISTED_PULL_REQUESTS: i64 = 20;

/// Recently fetched base trees keyed by Project and commit, so opening each
/// changed file does not fetch the remote again.
#[derive(Default)]
pub struct BaseTreeCache {
    entries: Vec<(ProjectId, String, Arc<GitTreeSnapshot>)>,
}

impl BaseTreeCache {
    fn get(&self, project_id: ProjectId, sha: &str) -> Option<Arc<GitTreeSnapshot>> {
        self.entries
            .iter()
            .find(|(project, commit, _)| *project == project_id && commit == sha)
            .map(|(_, _, tree)| tree.clone())
    }

    fn insert(&mut self, project_id: ProjectId, sha: &str, tree: Arc<GitTreeSnapshot>) {
        if tree.logical_bytes() > BASE_CACHE_MAX_BYTES {
            return;
        }
        self.entries
            .retain(|(project, _, _)| *project != project_id);
        if self.entries.len() >= BASE_CACHE_ENTRIES {
            self.entries.remove(0);
        }
        self.entries.push((project_id, sha.to_owned(), tree));
    }
}

/// What the Working Head is compared against.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChangeBase {
    /// Last synchronized commit of the linked branch.
    Git(GitRemoteBinding),
    /// Latest explicit version, when the Project has no Git link.
    Version {
        id: Uuid,
        name: String,
        created_at: OffsetDateTime,
    },
    /// Neither a Git link nor a saved version exists.
    None,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitPullRequestRecord {
    pub id: Uuid,
    pub number: u64,
    pub web_url: String,
    pub title: String,
    pub source_branch: String,
    pub target_branch: String,
    pub state: PullRequestState,
    pub created_at: OffsetDateTime,
    pub updated_at: OffsetDateTime,
}

struct RemoteContext {
    remote: GitRemoteBinding,
    provider: GitProviderMetadata,
    credential: GitCredential,
    storage_scope_id: StorageScopeId,
    lock_version: i64,
}

impl RemoteContext {
    fn execution(&self) -> GitExecution<'_> {
        GitExecution {
            provider: &self.provider,
            repository_url: &self.remote.repository_url,
            branch: &self.remote.branch,
            credential: &self.credential,
        }
    }
}

const fn map_revert_error(error: RevertError) -> GitOperationError {
    match error {
        RevertError::UnchangedPath | RevertError::InvalidRequest => GitOperationError::InvalidInput,
        RevertError::TreeLimit => GitOperationError::TransferLimitExceeded,
    }
}

async fn project_lock_version(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    project_id: ProjectId,
) -> Result<i64, GitOperationError> {
    sqlx::query_scalar("SELECT lock_version FROM projects WHERE id=$1::uuid AND state='active'")
        .bind(project_id.to_string())
        .fetch_optional(&mut **tx)
        .await
        .map_err(|_| GitOperationError::Unavailable)?
        .ok_or(GitOperationError::NotFound)
}

fn pull_request_from_row(
    row: &sqlx::postgres::PgRow,
) -> Result<GitPullRequestRecord, GitOperationError> {
    Ok(GitPullRequestRecord {
        id: parse_uuid(row.get::<&str, _>("id"))?,
        number: u64::try_from(row.get::<i64, _>("number"))
            .map_err(|_| GitOperationError::Unavailable)?,
        web_url: row.get("web_url"),
        title: row.get("title"),
        source_branch: row.get("source_branch"),
        target_branch: row.get("target_branch"),
        state: PullRequestState::parse(row.get::<&str, _>("state"))?,
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
    })
}

macro_rules! pull_request_columns {
    () => {
        "id::text,number,web_url,title,source_branch,target_branch,state,created_at,updated_at"
    };
}

impl GitOperationService {
    /// Loads the binding, provider and the caller's credential, then releases
    /// every lock before network I/O.
    async fn remote_context(
        &self,
        connection: &mut sqlx::PgConnection,
        user_id: UserId,
        project_id: ProjectId,
        write: bool,
        provider_write: bool,
        expected_head: Option<&str>,
    ) -> Result<RemoteContext, GitOperationError> {
        let mut tx = connection
            .begin()
            .await
            .map_err(|_| GitOperationError::Unavailable)?;
        if write {
            require_project_write(&mut tx, project_id, user_id).await?;
        } else {
            require_project_read(&mut tx, project_id, user_id).await?;
        }
        let storage_scope_id = project_storage_scope(&mut tx, project_id).await?;
        let lock_version = project_lock_version(&mut tx, project_id).await?;
        let remote = load_remote(&mut tx, project_id).await?;
        if expected_head.is_some_and(|expected| expected != remote.remote_head_sha) {
            return Err(GitOperationError::NonFastForward);
        }
        let provider = lock_provider_by_id(&mut tx, remote.provider_id).await?;
        lock_provider_generation(&mut tx, &provider, provider_write).await?;
        let credential =
            load_user_credential(&self.integrations, &mut tx, user_id, provider.id).await?;
        tx.commit()
            .await
            .map_err(|_| GitOperationError::Unavailable)?;
        Ok(RemoteContext {
            remote,
            provider,
            credential,
            storage_scope_id,
            lock_version,
        })
    }

    /// Re-locks the binding for a finalize step and fails if anything moved
    /// since `remote_context` captured it.
    async fn lock_unchanged_remote(
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        user_id: UserId,
        context: &RemoteContext,
        provider_write: bool,
    ) -> Result<(), GitOperationError> {
        require_project_write(tx, context.remote.project_id, user_id).await?;
        let current = lock_remote(tx, context.remote.project_id).await?;
        if current != context.remote {
            return Err(GitOperationError::Conflict);
        }
        let provider = lock_provider_by_id(tx, context.provider.id).await?;
        if provider.config_version != context.provider.config_version {
            return Err(GitOperationError::ProviderUnavailable);
        }
        lock_provider_generation(tx, &provider, provider_write).await
    }

    async fn base_tree(
        &self,
        context: &RemoteContext,
    ) -> Result<Arc<GitTreeSnapshot>, GitOperationError> {
        let project_id = context.remote.project_id;
        let sha = &context.remote.remote_head_sha;
        if let Some(tree) = self
            .base_cache
            .lock()
            .map_err(|_| GitOperationError::Unavailable)?
            .get(project_id, sha)
        {
            return Ok(tree);
        }
        let tree = Arc::new(
            self.executor
                .snapshot(GitSnapshotExecution {
                    remote: context.execution(),
                    commit_sha: sha,
                })
                .await
                .map_err(map_executor_error)?,
        );
        self.base_cache
            .lock()
            .map_err(|_| GitOperationError::Unavailable)?
            .insert(project_id, sha, tree.clone());
        Ok(tree)
    }

    pub async fn list_branches(
        &self,
        user_id: UserId,
        project_id: ProjectId,
    ) -> Result<(GitRemoteBinding, Vec<GitBranchRef>), GitOperationError> {
        self.bounded(async {
            let mut connection = self.acquire().await?;
            let context = self
                .remote_context(&mut connection, user_id, project_id, false, false, None)
                .await?;
            drop(connection);
            let branches = self
                .executor
                .list_branches(context.execution())
                .await
                .map_err(map_executor_error)?;
            Ok((context.remote, branches))
        })
        .await
    }

    /// Creates `name` on the remote at the linked commit. With `checkout` the
    /// Project is relinked to the new branch; its files are unchanged because
    /// the new branch points at the commit they were compared against.
    pub async fn create_branch(
        &self,
        user_id: UserId,
        project_id: ProjectId,
        expected_head: &str,
        name: &str,
        checkout: bool,
        correlation_id: &str,
    ) -> Result<GitRemoteBinding, GitOperationError> {
        validate_expected_sha(expected_head)?;
        validate_branch(name)?;
        validate_correlation(correlation_id)?;
        self.bounded(async {
            let mut connection = self.acquire().await?;
            let context = self
                .remote_context(
                    &mut connection,
                    user_id,
                    project_id,
                    true,
                    true,
                    Some(expected_head),
                )
                .await?;
            if context.remote.branch == name {
                return Err(GitOperationError::Conflict);
            }
            self.executor
                .create_branch(GitCreateBranchExecution {
                    remote: context.execution(),
                    commit_sha: &context.remote.remote_head_sha,
                    new_branch: name,
                })
                .await
                .map_err(map_executor_error)?;
            let mut tx = connection
                .begin()
                .await
                .map_err(|_| GitOperationError::Unavailable)?;
            Self::lock_unchanged_remote(&mut tx, user_id, &context, true).await?;
            append_audit(
                &mut tx,
                user_id,
                "git.branch_created",
                "project",
                &project_id.to_string(),
                correlation_id,
            )
            .await?;
            let binding = if checkout {
                let row = sqlx::query(
                    "UPDATE project_git_remotes SET branch=$2,remote_version=remote_version+1,\
                     updated_at=CURRENT_TIMESTAMP WHERE project_id=$1::uuid \
                     RETURNING project_id::text,provider_id::text,repository_url,branch,\
                     remote_head_sha,remote_version,created_at,updated_at",
                )
                .bind(project_id.to_string())
                .bind(name)
                .fetch_one(&mut *tx)
                .await
                .map_err(map_database_error)?;
                append_audit(
                    &mut tx,
                    user_id,
                    "git.branch_switched",
                    "project",
                    &project_id.to_string(),
                    correlation_id,
                )
                .await?;
                remote_from_row(&row)?
            } else {
                context.remote.clone()
            };
            tx.commit()
                .await
                .map_err(|_| GitOperationError::Unavailable)?;
            Ok(binding)
        })
        .await
    }

    /// Links the Project to another existing branch and replaces the
    /// server-saved files with that branch's tree. See the module rule for
    /// uncommitted changes.
    pub async fn switch_branch(
        &self,
        user_id: UserId,
        project_id: ProjectId,
        expected_head: &str,
        branch: &str,
        discard_changes: bool,
        correlation_id: &str,
    ) -> Result<(GitRemoteBinding, GitOperationOutcome), GitOperationError> {
        validate_expected_sha(expected_head)?;
        validate_branch(branch)?;
        validate_correlation(correlation_id)?;
        self.bounded(async {
            let mut connection = self.acquire().await?;
            let context = self
                .remote_context(
                    &mut connection,
                    user_id,
                    project_id,
                    true,
                    false,
                    Some(expected_head),
                )
                .await?;
            if context.remote.branch == branch {
                return Err(GitOperationError::Conflict);
            }
            if !discard_changes {
                let base = self.base_tree(&context).await?;
                let current = self
                    .working_heads
                    .load(&mut connection, project_id, user_id)
                    .await
                    .map_err(map_executor_error)?;
                if !changes::diff_trees(&base, &current).is_empty() {
                    return Err(GitOperationError::Conflict);
                }
            }
            let outcome = self
                .executor
                .import(GitExecution {
                    branch,
                    ..context.execution()
                })
                .await
                .map_err(map_executor_error)?;
            validate_import_outcome(&outcome)?;
            let tree = outcome
                .materialized_tree()
                .ok_or(GitOperationError::Unavailable)?;
            let prepared = self
                .working_heads
                .prepare(GitWorkingHeadPrepare {
                    project_id,
                    storage_scope_id: context.storage_scope_id,
                    actor_user_id: user_id,
                    remote_head_sha: outcome.head_sha(),
                    tree,
                })
                .await
                .map_err(map_executor_error)?;
            let mut tx = connection
                .begin()
                .await
                .map_err(|_| GitOperationError::Unavailable)?;
            Self::lock_unchanged_remote(&mut tx, user_id, &context, false).await?;
            // A save after the uncommitted-changes check must not be dropped.
            if !discard_changes
                && project_lock_version(&mut tx, project_id).await? != context.lock_version
            {
                return Err(GitOperationError::Conflict);
            }
            self.working_heads
                .finalize(&mut tx, prepared)
                .await
                .map_err(map_executor_error)?;
            let row = sqlx::query(
                "UPDATE project_git_remotes SET branch=$2,remote_head_sha=$3,\
                 remote_version=remote_version+1,updated_at=CURRENT_TIMESTAMP \
                 WHERE project_id=$1::uuid RETURNING project_id::text,provider_id::text,\
                 repository_url,branch,remote_head_sha,remote_version,created_at,updated_at",
            )
            .bind(project_id.to_string())
            .bind(branch)
            .bind(outcome.head_sha())
            .fetch_one(&mut *tx)
            .await
            .map_err(map_database_error)?;
            append_audit(
                &mut tx,
                user_id,
                "git.branch_switched",
                "project",
                &project_id.to_string(),
                correlation_id,
            )
            .await?;
            let binding = remote_from_row(&row)?;
            tx.commit()
                .await
                .map_err(|_| GitOperationError::Unavailable)?;
            Ok((binding, outcome))
        })
        .await
    }

    /// Finds the base the Working Head is compared against.
    pub(crate) async fn change_base(
        &self,
        connection: &mut sqlx::PgConnection,
        user_id: UserId,
        project_id: ProjectId,
    ) -> Result<ChangeBase, GitOperationError> {
        let mut tx = connection
            .begin()
            .await
            .map_err(|_| GitOperationError::Unavailable)?;
        require_project_read(&mut tx, project_id, user_id).await?;
        if remote_exists(&mut tx, project_id).await? {
            let remote = load_remote(&mut tx, project_id).await?;
            return Ok(ChangeBase::Git(remote));
        }
        let row = sqlx::query(
            "SELECT id::text,version_name,created_at FROM project_bundle_refs \
             WHERE project_id=$1::uuid AND kind='version' \
             ORDER BY created_at DESC,id DESC LIMIT 1",
        )
        .bind(project_id.to_string())
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| GitOperationError::Unavailable)?;
        tx.commit()
            .await
            .map_err(|_| GitOperationError::Unavailable)?;
        Ok(match row {
            Some(row) => ChangeBase::Version {
                id: parse_uuid(row.get::<&str, _>("id"))?,
                name: row
                    .get::<Option<String>, _>("version_name")
                    .unwrap_or_default(),
                created_at: row.get("created_at"),
            },
            None => ChangeBase::None,
        })
    }

    async fn base_and_current(
        &self,
        user_id: UserId,
        project_id: ProjectId,
    ) -> Result<(ChangeBase, Arc<GitTreeSnapshot>, GitTreeSnapshot), GitOperationError> {
        let mut connection = self.acquire().await?;
        let base = self
            .change_base(&mut connection, user_id, project_id)
            .await?;
        let base_tree = match &base {
            ChangeBase::Git(_) => {
                let context = self
                    .remote_context(&mut connection, user_id, project_id, false, false, None)
                    .await?;
                self.base_tree(&context).await?
            }
            ChangeBase::Version { id, .. } => Arc::new(
                self.working_heads
                    .load_reference(&mut connection, project_id, GitTreeReference::Version(*id))
                    .await
                    .map_err(map_executor_error)?,
            ),
            ChangeBase::None => {
                Arc::new(GitTreeSnapshot::new(Vec::new()).map_err(map_executor_error)?)
            }
        };
        let current = self
            .working_heads
            .load(&mut connection, project_id, user_id)
            .await
            .map_err(map_executor_error)?;
        Ok((base, base_tree, current))
    }

    /// Lists files of the server-saved Working Head that differ from the base.
    pub async fn list_changes(
        &self,
        user_id: UserId,
        project_id: ProjectId,
    ) -> Result<(ChangeBase, Vec<FileChange>), GitOperationError> {
        self.bounded(async {
            let (base, base_tree, current) = self.base_and_current(user_id, project_id).await?;
            Ok((base, changes::diff_trees(&base_tree, &current)))
        })
        .await
    }

    pub async fn change_file(
        &self,
        user_id: UserId,
        project_id: ProjectId,
        path: &str,
    ) -> Result<FileDiff, GitOperationError> {
        self.bounded(async {
            let (_, base_tree, current) = self.base_and_current(user_id, project_id).await?;
            changes::file_diff(&base_tree, &current, path).ok_or(GitOperationError::NotFound)
        })
        .await
    }

    /// Restores the given paths of the server-saved Working Head to the last
    /// synchronized commit. Returns the new Project lock version.
    pub async fn revert_changes(
        &self,
        user_id: UserId,
        project_id: ProjectId,
        expected_head: &str,
        paths: &[String],
        correlation_id: &str,
    ) -> Result<i64, GitOperationError> {
        validate_expected_sha(expected_head)?;
        validate_correlation(correlation_id)?;
        self.bounded(async {
            let mut connection = self.acquire().await?;
            let context = self
                .remote_context(
                    &mut connection,
                    user_id,
                    project_id,
                    true,
                    false,
                    Some(expected_head),
                )
                .await?;
            let base = self.base_tree(&context).await?;
            let current = self
                .working_heads
                .load(&mut connection, project_id, user_id)
                .await
                .map_err(map_executor_error)?;
            let reverted =
                changes::revert_paths(&base, &current, paths).map_err(map_revert_error)?;
            let prepared = self
                .working_heads
                .prepare(GitWorkingHeadPrepare {
                    project_id,
                    storage_scope_id: context.storage_scope_id,
                    actor_user_id: user_id,
                    remote_head_sha: &context.remote.remote_head_sha,
                    tree: &reverted,
                })
                .await
                .map_err(map_executor_error)?;
            let mut tx = connection
                .begin()
                .await
                .map_err(|_| GitOperationError::Unavailable)?;
            Self::lock_unchanged_remote(&mut tx, user_id, &context, false).await?;
            if project_lock_version(&mut tx, project_id).await? != context.lock_version {
                return Err(GitOperationError::Conflict);
            }
            self.working_heads
                .finalize(&mut tx, prepared)
                .await
                .map_err(map_executor_error)?;
            append_audit(
                &mut tx,
                user_id,
                "git.changes_reverted",
                "project",
                &project_id.to_string(),
                correlation_id,
            )
            .await?;
            let version = project_lock_version(&mut tx, project_id).await?;
            tx.commit()
                .await
                .map_err(|_| GitOperationError::Unavailable)?;
            Ok(version)
        })
        .await
    }

    /// Opens a pull request (GitHub) or merge request (GitLab) from the linked
    /// branch into `target_branch` with the caller's own credential.
    pub async fn create_pull_request(
        &self,
        user_id: UserId,
        project_id: ProjectId,
        title: &str,
        body: &str,
        target_branch: &str,
        correlation_id: &str,
    ) -> Result<GitPullRequestRecord, GitOperationError> {
        validate_correlation(correlation_id)?;
        self.bounded(async {
            let mut connection = self.acquire().await?;
            let context = self
                .remote_context(&mut connection, user_id, project_id, true, true, None)
                .await?;
            let draft = PullRequestDraft {
                title,
                body,
                source_branch: &context.remote.branch,
                target_branch,
            };
            forge::validate_draft(&draft)?;
            let created = forge::create_pull_request(
                self.forge.as_ref(),
                &context.provider,
                &context.credential,
                &context.remote.repository_url,
                &draft,
            )
            .await?;
            let mut tx = connection
                .begin()
                .await
                .map_err(|_| GitOperationError::Unavailable)?;
            require_project_write(&mut tx, project_id, user_id).await?;
            let row = sqlx::query(concat!(
                "INSERT INTO project_git_pull_requests(id,project_id,provider_id,repository_url,\
                 number,web_url,title,source_branch,target_branch,state,created_by_user_id) \
                 VALUES($1::uuid,$2::uuid,$3::uuid,$4,$5,$6,$7,$8,$9,$10,$11::uuid) \
                 ON CONFLICT (project_id,provider_id,repository_url,number) DO UPDATE \
                 SET state=EXCLUDED.state,updated_at=CURRENT_TIMESTAMP RETURNING ",
                pull_request_columns!()
            ))
            .bind(Uuid::now_v7().to_string())
            .bind(project_id.to_string())
            .bind(context.provider.id.to_string())
            .bind(&context.remote.repository_url)
            .bind(i64::try_from(created.number).map_err(|_| GitOperationError::Unavailable)?)
            .bind(&created.web_url)
            .bind(title.trim())
            .bind(&context.remote.branch)
            .bind(target_branch)
            .bind(created.state.as_str())
            .bind(user_id.to_string())
            .fetch_one(&mut *tx)
            .await
            .map_err(map_database_error)?;
            append_audit(
                &mut tx,
                user_id,
                "git.pull_request_created",
                "project",
                &project_id.to_string(),
                correlation_id,
            )
            .await?;
            let record = pull_request_from_row(&row)?;
            tx.commit()
                .await
                .map_err(|_| GitOperationError::Unavailable)?;
            Ok(record)
        })
        .await
    }

    /// Lists pull requests opened from Nuriteo for the linked repository and
    /// refreshes the state of open ones with the caller's credential. A
    /// provider failure keeps the last observed state.
    pub async fn list_pull_requests(
        &self,
        user_id: UserId,
        project_id: ProjectId,
    ) -> Result<Vec<GitPullRequestRecord>, GitOperationError> {
        self.bounded(async {
            let mut connection = self.acquire().await?;
            let mut tx = connection
                .begin()
                .await
                .map_err(|_| GitOperationError::Unavailable)?;
            require_project_read(&mut tx, project_id, user_id).await?;
            let remote = load_remote(&mut tx, project_id).await?;
            let rows = sqlx::query(concat!(
                "SELECT ",
                pull_request_columns!(),
                " FROM project_git_pull_requests \
                 WHERE project_id=$1::uuid AND provider_id=$2::uuid AND repository_url=$3 \
                 ORDER BY created_at DESC,id DESC LIMIT $4"
            ))
            .bind(project_id.to_string())
            .bind(remote.provider_id.to_string())
            .bind(&remote.repository_url)
            .bind(MAX_LISTED_PULL_REQUESTS)
            .fetch_all(&mut *tx)
            .await
            .map_err(|_| GitOperationError::Unavailable)?;
            tx.commit()
                .await
                .map_err(|_| GitOperationError::Unavailable)?;
            let mut records = rows
                .iter()
                .map(pull_request_from_row)
                .collect::<Result<Vec<_>, _>>()?;
            if !records
                .iter()
                .any(|record| record.state == PullRequestState::Open)
            {
                return Ok(records);
            }
            let Ok(context) = self
                .remote_context(&mut connection, user_id, project_id, false, false, None)
                .await
            else {
                return Ok(records);
            };
            for record in records
                .iter_mut()
                .filter(|record| record.state == PullRequestState::Open)
            {
                let Ok(observed) = forge::fetch_pull_request(
                    self.forge.as_ref(),
                    &context.provider,
                    &context.credential,
                    &context.remote.repository_url,
                    record.number,
                )
                .await
                else {
                    continue;
                };
                if observed.state == record.state {
                    continue;
                }
                let updated: Option<OffsetDateTime> = sqlx::query_scalar(
                    "UPDATE project_git_pull_requests SET state=$2,updated_at=CURRENT_TIMESTAMP \
                     WHERE id=$1::uuid AND project_id=$3::uuid RETURNING updated_at",
                )
                .bind(record.id.to_string())
                .bind(observed.state.as_str())
                .bind(project_id.to_string())
                .fetch_optional(&mut *connection)
                .await
                .map_err(|_| GitOperationError::Unavailable)?;
                record.state = observed.state;
                if let Some(updated_at) = updated {
                    record.updated_at = updated_at;
                }
            }
            Ok(records)
        })
        .await
    }

    /// Compares two saved trees of the Project (versions, recovery
    /// checkpoints or the Working Head).
    pub async fn compare_saved_trees(
        &self,
        user_id: UserId,
        project_id: ProjectId,
        from: GitTreeReference,
        to: GitTreeReference,
    ) -> Result<(GitTreeSnapshot, GitTreeSnapshot), GitOperationError> {
        self.bounded(self.compare_saved_trees_unbounded(user_id, project_id, from, to))
            .await
    }

    async fn compare_saved_trees_unbounded(
        &self,
        user_id: UserId,
        project_id: ProjectId,
        from: GitTreeReference,
        to: GitTreeReference,
    ) -> Result<(GitTreeSnapshot, GitTreeSnapshot), GitOperationError> {
        let mut connection = self.acquire().await?;
        let mut tx = connection
            .begin()
            .await
            .map_err(|_| GitOperationError::Unavailable)?;
        require_project_read(&mut tx, project_id, user_id).await?;
        tx.commit()
            .await
            .map_err(|_| GitOperationError::Unavailable)?;
        let map = |error| match error {
            super::GitExecutorError::CommitNotFound => GitOperationError::NotFound,
            other => map_executor_error(other),
        };
        let left = self
            .working_heads
            .load_reference(&mut connection, project_id, from)
            .await
            .map_err(map)?;
        let right = self
            .working_heads
            .load_reference(&mut connection, project_id, to)
            .await
            .map_err(map)?;
        Ok((left, right))
    }
}

impl FromStr for GitTreeReference {
    type Err = GitOperationError;

    /// `current`, `version:<uuid>` or `recovery:<uuid>`.
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        if value == "current" {
            return Ok(Self::WorkingHead);
        }
        let (kind, id) = value
            .split_once(':')
            .ok_or(GitOperationError::InvalidInput)?;
        let id = Uuid::parse_str(id).map_err(|_| GitOperationError::InvalidInput)?;
        match kind {
            "version" => Ok(Self::Version(id)),
            "recovery" => Ok(Self::Recovery(id)),
            _ => Err(GitOperationError::InvalidInput),
        }
    }
}

#[cfg(test)]
mod tests {
    use bytes::Bytes;

    use super::*;
    use crate::git_operations::embedded::GitTreeFile;

    fn tree(bytes: usize) -> Arc<GitTreeSnapshot> {
        Arc::new(
            GitTreeSnapshot::new(vec![
                GitTreeFile::new("a", false, Bytes::from(vec![b'a'; bytes])).unwrap(),
            ])
            .unwrap(),
        )
    }

    #[test]
    fn base_cache_is_keyed_by_project_and_commit_and_bounded() {
        let mut cache = BaseTreeCache::default();
        let project = ProjectId::new();
        cache.insert(project, "a", tree(1));
        assert!(cache.get(project, "a").is_some());
        assert!(cache.get(project, "b").is_none());
        assert!(cache.get(ProjectId::new(), "a").is_none());
        cache.insert(project, "b", tree(1));
        assert!(cache.get(project, "a").is_none(), "one entry per project");
        for _ in 0..BASE_CACHE_ENTRIES + 2 {
            cache.insert(ProjectId::new(), "c", tree(1));
        }
        assert_eq!(cache.entries.len(), BASE_CACHE_ENTRIES);
    }

    #[test]
    fn tree_references_parse_strictly() {
        let id = Uuid::now_v7();
        assert_eq!("current".parse(), Ok(GitTreeReference::WorkingHead));
        assert_eq!(
            format!("version:{id}").parse(),
            Ok(GitTreeReference::Version(id))
        );
        assert_eq!(
            format!("recovery:{id}").parse(),
            Ok(GitTreeReference::Recovery(id))
        );
        for invalid in ["", "version", "version:nope", "branch:main", "Current"] {
            assert_eq!(
                invalid.parse::<GitTreeReference>(),
                Err(GitOperationError::InvalidInput)
            );
        }
    }
}
