//! Opening a hosted repository URL (`/github/<owner>/<repo>/tree/<ref>/<path>`)
//! as a new Project.
//!
//! The flow reuses the import machinery: the same transport guard, embedded
//! fetch and canonical Working Head store. What differs is that the Project is
//! created in the same transaction that publishes its first Working Head, that
//! public repositories are read anonymously when the user has no linked
//! credential, and that a `/tree/` path is resolved against advertised refs.

use std::collections::BTreeSet;

use ::time::OffsetDateTime;
use sqlx::{Acquire, Postgres, Transaction};
use uuid::Uuid;

use crate::git_provider::{GitProviderKind, GitProviderMetadata, GitProviderState};
use crate::identity::UserId;
use crate::project::{
    NewProjectRequest, Project, ProjectAuditContext, ProjectId, ProjectName, ProjectOwner,
    ProjectServiceError, ProjectSlug, ProjectTemplate, authorize_create,
    create_project_in_transaction,
};

use super::connection_rows::{
    append_audit, decode_provider, load_user_credential, lock_provider_generation,
    map_database_error, validate_correlation,
};
use super::embedded::GitTreeSnapshot;
use super::remotes::ensure_active_user;
use super::{
    GitCredential, GitExecutorError, GitOperationError, GitOperationService, GitRepositorySnapshot,
    GitSnapshotRequest, GitWorkingHeadPrepare, ensure_openable, map_executor_error,
};

const MAX_SEGMENT_BYTES: usize = 100;
const MAX_GITLAB_SEGMENTS: usize = 20;
const MAX_TREE_PATH_BYTES: usize = 1_024;
const GITHUB_HOST: &str = "github.com";
const GITLAB_HOST: &str = "gitlab.com";
const HTTPS_PORT: u16 = 443;

/// The hosted service named by the URL prefix (`/github/...` or `/gitlab/...`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GitRepositoryHost {
    GitHub,
    /// The configured GitLab provider, or gitlab.com when none is configured.
    GitLab,
}

impl GitRepositoryHost {
    pub fn parse(value: &str) -> Result<Self, GitOperationError> {
        match value {
            "github" => Ok(Self::GitHub),
            "gitlab" => Ok(Self::GitLab),
            _ => Err(GitOperationError::InvalidInput),
        }
    }
}

/// A validated repository path plus the raw `/tree/` remainder, if any.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitRepositoryLocator {
    host: GitRepositoryHost,
    repository: String,
    tree_path: Option<String>,
}

impl GitRepositoryLocator {
    /// `repository` is `owner/repo` for GitHub and `group[/subgroup...]/repo`
    /// for GitLab. A trailing `.git` is accepted and dropped. `tree_path` is
    /// `<ref>[/<path>]`; slashes inside branch names are resolved later.
    pub fn new(
        host: GitRepositoryHost,
        repository: &str,
        tree_path: Option<&str>,
    ) -> Result<Self, GitOperationError> {
        let trimmed = repository.trim_matches('/');
        let trimmed = trimmed.strip_suffix(".git").unwrap_or(trimmed);
        let segments: Vec<&str> = trimmed.split('/').collect();
        let count_ok = match host {
            GitRepositoryHost::GitHub => segments.len() == 2,
            GitRepositoryHost::GitLab => (2..=MAX_GITLAB_SEGMENTS).contains(&segments.len()),
        };
        if !count_ok
            || !segments
                .iter()
                .all(|segment| valid_repository_segment(segment))
        {
            return Err(GitOperationError::InvalidInput);
        }
        let tree_path = match tree_path.map(|value| value.trim_matches('/')) {
            None | Some("") => None,
            Some(value) if valid_tree_path(value) => Some(value.to_owned()),
            Some(_) => return Err(GitOperationError::InvalidInput),
        };
        Ok(Self {
            host,
            repository: trimmed.to_owned(),
            tree_path,
        })
    }

    #[must_use]
    pub const fn host(&self) -> GitRepositoryHost {
        self.host
    }

    #[must_use]
    pub fn repository(&self) -> &str {
        &self.repository
    }

    #[must_use]
    pub fn tree_path(&self) -> Option<&str> {
        self.tree_path.as_deref()
    }

    /// The exact HTTPS clone URL on the provider's canonical origin.
    #[must_use]
    pub fn repository_url(&self, provider: &GitProviderMetadata) -> String {
        let port = if provider.canonical_port == HTTPS_PORT {
            String::new()
        } else {
            format!(":{}", provider.canonical_port)
        };
        format!(
            "https://{}{port}/{}.git",
            provider.canonical_host, self.repository
        )
    }

    /// The repository's last path segment, used as a default Project name.
    #[must_use]
    pub fn repository_name(&self) -> &str {
        self.repository
            .rsplit('/')
            .next()
            .unwrap_or(&self.repository)
    }
}

fn valid_repository_segment(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_SEGMENT_BYTES
        && !value.starts_with('.')
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

fn valid_tree_path(value: &str) -> bool {
    value.len() <= MAX_TREE_PATH_BYTES
        && !value.contains('\\')
        && !value.chars().any(char::is_control)
        && value
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != "..")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GitReferenceKind {
    Branch,
    Tag,
}

impl GitReferenceKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Branch => "branch",
            Self::Tag => "tag",
        }
    }
}

/// The ref a `/tree/` path names, and the directory left over after it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedReference {
    pub kind: GitReferenceKind,
    pub name: String,
    pub subpath: Option<String>,
}

impl ResolvedReference {
    #[must_use]
    pub fn remote_ref(&self) -> String {
        match self.kind {
            GitReferenceKind::Branch => format!("refs/heads/{}", self.name),
            GitReferenceKind::Tag => format!("refs/tags/{}", self.name),
        }
    }
}

/// Branches and tags a remote advertised, plus the branch its HEAD names.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AdvertisedRefs {
    pub default_branch: Option<String>,
    pub branches: BTreeSet<String>,
    pub tags: BTreeSet<String>,
}

impl AdvertisedRefs {
    /// Builds the set from `(ref name, HEAD symref target)` pairs as listed by
    /// the smart protocol. Peeled tag entries (`^{}`) are ignored.
    pub fn from_heads<'a>(heads: impl IntoIterator<Item = (&'a str, Option<&'a str>)>) -> Self {
        let mut refs = Self::default();
        for (name, symref_target) in heads {
            if name == "HEAD" {
                refs.default_branch = symref_target
                    .and_then(|target| target.strip_prefix("refs/heads/"))
                    .map(str::to_owned);
            } else if let Some(branch) = name.strip_prefix("refs/heads/") {
                refs.branches.insert(branch.to_owned());
            } else if let Some(tag) = name.strip_prefix("refs/tags/")
                && !tag.ends_with("^{}")
            {
                refs.tags.insert(tag.to_owned());
            }
        }
        refs
    }

    /// Resolves a `/tree/<ref>/<path>` remainder the way the hosted web UI
    /// does: the longest leading run of segments that names a branch (then a
    /// tag) wins, and the rest is a directory. No path opens HEAD's branch.
    pub fn resolve(&self, tree_path: Option<&str>) -> Result<ResolvedReference, GitExecutorError> {
        let Some(tree_path) = tree_path else {
            let name = self
                .default_branch
                .clone()
                .filter(|branch| self.branches.contains(branch))
                .ok_or(GitExecutorError::NotFound)?;
            return Ok(ResolvedReference {
                kind: GitReferenceKind::Branch,
                name,
                subpath: None,
            });
        };
        let segments: Vec<&str> = tree_path.split('/').collect();
        for split in (1..=segments.len()).rev() {
            let candidate = segments[..split].join("/");
            let kind = if self.branches.contains(&candidate) {
                GitReferenceKind::Branch
            } else if self.tags.contains(&candidate) {
                GitReferenceKind::Tag
            } else {
                continue;
            };
            let rest = segments[split..].join("/");
            return Ok(ResolvedReference {
                kind,
                name: candidate,
                subpath: (!rest.is_empty()).then_some(rest),
            });
        }
        Err(GitExecutorError::NotFound)
    }
}

/// Everything needed to open one repository as a new Project.
pub struct GitRepositoryOpenRequest<'a> {
    pub actor_user_id: UserId,
    pub locator: &'a GitRepositoryLocator,
    pub owner: ProjectOwner,
    pub slug: ProjectSlug,
    pub name: ProjectName,
    pub audit: &'a ProjectAuditContext,
    pub correlation_id: &'a str,
}

#[derive(Debug, Clone)]
pub struct GitRepositoryOpened {
    pub project: Project,
    pub reference: ResolvedReference,
    pub head_sha: String,
    pub file_count: u64,
    pub skipped_entries: u64,
    /// Whether the Project was bound to the remote for later pull and push.
    pub linked: bool,
}

/// The provider an open request reads through. `registered` is false for the
/// built-in public github.com/gitlab.com origin used when no administrator
/// registered that host; it is never bound to a Project.
struct OpenProvider {
    metadata: GitProviderMetadata,
    registered: bool,
}

impl GitOperationService {
    /// Fetches one ref of a hosted repository and creates a new Project whose
    /// first Working Head is that tree. The Project only becomes visible
    /// together with its content: a failed fetch or quota check creates
    /// nothing.
    pub async fn open_repository(
        &self,
        request: GitRepositoryOpenRequest<'_>,
    ) -> Result<GitRepositoryOpened, GitOperationError> {
        validate_correlation(request.correlation_id)?;
        self.bounded(self.open_repository_inner(request)).await
    }

    async fn open_repository_inner(
        &self,
        request: GitRepositoryOpenRequest<'_>,
    ) -> Result<GitRepositoryOpened, GitOperationError> {
        let user_id = request.actor_user_id;
        // Phase one: authorize the destination and capture the provider and
        // credential, then release every lock before network I/O.
        let mut connection = self.acquire().await?;
        let mut tx = connection
            .begin()
            .await
            .map_err(|_| GitOperationError::Unavailable)?;
        ensure_active_user(&mut tx, user_id).await?;
        let storage_scope_id = authorize_create(&mut tx, user_id, request.owner)
            .await
            .map_err(map_project_error)?;
        let provider = resolve_open_provider(&mut tx, request.locator.host()).await?;
        let credential = if provider.registered {
            optional_credential(
                load_user_credential(&self.integrations, &mut tx, user_id, provider.metadata.id)
                    .await,
            )?
        } else {
            None
        };
        tx.commit()
            .await
            .map_err(|_| GitOperationError::Unavailable)?;

        let repository_url = request.locator.repository_url(&provider.metadata);
        let snapshot = self
            .executor
            .fetch_snapshot(GitSnapshotRequest {
                provider: &provider.metadata,
                repository_url: &repository_url,
                tree_path: request.locator.tree_path(),
                credential: credential.as_ref(),
            })
            .await
            .map_err(map_open_executor_error)?;
        ensure_openable(&snapshot.tree)?;
        let project_id = ProjectId::new();
        let prepared_head = self
            .working_heads
            .prepare(GitWorkingHeadPrepare {
                project_id,
                storage_scope_id,
                actor_user_id: user_id,
                remote_head_sha: &snapshot.head_sha,
                tree: &snapshot.tree,
            })
            .await
            .map_err(map_executor_error)?;

        // Phase two: create the Project and publish its Working Head atomically.
        let mut tx = connection
            .begin()
            .await
            .map_err(|_| GitOperationError::Unavailable)?;
        let project = create_project_in_transaction(
            &mut tx,
            NewProjectRequest {
                actor_user_id: user_id,
                owner: request.owner,
                project_id,
                slug: request.slug,
                name: request.name,
                template: template_for(&snapshot.tree),
            },
            request.audit,
        )
        .await
        .map_err(map_project_error)?;
        if project.storage_scope_id() != storage_scope_id {
            return Err(GitOperationError::Conflict);
        }
        self.working_heads
            .finalize(&mut tx, prepared_head)
            .await
            .map_err(map_executor_error)?;
        let linked = can_link(&provider, &snapshot);
        if linked {
            lock_provider_generation(&mut tx, &provider.metadata, false).await?;
            insert_remote(
                &mut tx,
                project_id,
                &provider.metadata,
                &repository_url,
                &snapshot,
                user_id,
            )
            .await?;
        }
        append_audit(
            &mut tx,
            user_id,
            "git.project_opened",
            "project",
            &project_id.to_string(),
            request.correlation_id,
        )
        .await?;
        tx.commit()
            .await
            .map_err(|_| GitOperationError::Unavailable)?;
        Ok(GitRepositoryOpened {
            project,
            file_count: snapshot.tree.files().len() as u64,
            skipped_entries: snapshot.skipped_entries,
            reference: snapshot.reference,
            head_sha: snapshot.head_sha,
            linked,
        })
    }
}

/// A remote binding lets the existing panel pull and push. It is only sound
/// when the Project holds the whole branch tree: a tag cannot be pushed to,
/// a subdirectory push would delete the rest of the repository, and skipped
/// symlinks or submodules would be deleted by the next push.
fn can_link(provider: &OpenProvider, snapshot: &GitRepositorySnapshot) -> bool {
    provider.registered
        && snapshot.reference.kind == GitReferenceKind::Branch
        && snapshot.reference.subpath.is_none()
        && snapshot.skipped_entries == 0
}

async fn insert_remote(
    tx: &mut Transaction<'_, Postgres>,
    project_id: ProjectId,
    provider: &GitProviderMetadata,
    repository_url: &str,
    snapshot: &GitRepositorySnapshot,
    user_id: UserId,
) -> Result<(), GitOperationError> {
    sqlx::query(
        "INSERT INTO project_git_remotes(project_id,provider_id,repository_url,branch,
         remote_head_sha,imported_by_user_id) VALUES($1::uuid,$2::uuid,$3,$4,$5,$6::uuid)",
    )
    .bind(project_id.to_string())
    .bind(provider.id.to_string())
    .bind(repository_url)
    .bind(&snapshot.reference.name)
    .bind(&snapshot.head_sha)
    .bind(user_id.to_string())
    .execute(&mut **tx)
    .await
    .map_err(map_database_error)?;
    Ok(())
}

/// Picks the registered provider for the host, or the built-in public origin
/// when the administrator registered none. A registered but disabled or
/// read-denied host stays closed rather than falling back.
async fn resolve_open_provider(
    tx: &mut Transaction<'_, Postgres>,
    host: GitRepositoryHost,
) -> Result<OpenProvider, GitOperationError> {
    if host == GitRepositoryHost::GitLab
        && let Some(row) = sqlx::query(PROVIDER_COLUMNS_GITLAB)
            .fetch_optional(&mut **tx)
            .await
            .map_err(|_| GitOperationError::Unavailable)?
    {
        return Ok(OpenProvider {
            metadata: decode_provider(&row)?,
            registered: true,
        });
    }
    let canonical_host = match host {
        GitRepositoryHost::GitHub => GITHUB_HOST,
        GitRepositoryHost::GitLab => GITLAB_HOST,
    };
    let row = sqlx::query(PROVIDER_COLUMNS_BY_HOST)
        .bind(canonical_host)
        .bind(i32::from(HTTPS_PORT))
        .fetch_optional(&mut **tx)
        .await
        .map_err(|_| GitOperationError::Unavailable)?;
    match row {
        Some(row) => {
            let metadata = decode_provider(&row)?;
            if metadata.state != GitProviderState::Active || !metadata.allows_read {
                return Err(GitOperationError::ProviderUnavailable);
            }
            Ok(OpenProvider {
                metadata,
                registered: true,
            })
        }
        None => Ok(OpenProvider {
            metadata: builtin_provider(host),
            registered: false,
        }),
    }
}

const PROVIDER_COLUMNS_BY_HOST: &str = "SELECT id::text,display_name,provider_kind,canonical_host,
     canonical_port,api_base_url,oauth_authorization_url,oauth_token_url,oauth_client_id,status,
     allows_read,allows_write,config_version,validated_at,created_at,updated_at
     FROM git_providers WHERE canonical_host=$1 AND canonical_port=$2 FOR SHARE";

const PROVIDER_COLUMNS_GITLAB: &str = "SELECT id::text,display_name,provider_kind,canonical_host,
     canonical_port,api_base_url,oauth_authorization_url,oauth_token_url,oauth_client_id,status,
     allows_read,allows_write,config_version,validated_at,created_at,updated_at
     FROM git_providers WHERE provider_kind IN ('gitlab','gitlab_self_managed')
       AND status='active' AND allows_read AND validated_at IS NOT NULL
     ORDER BY created_at,id LIMIT 1 FOR SHARE";

/// Read-only metadata for the public origin. It has no database row, so it
/// cannot carry a credential, a custom CA, or a Project remote binding.
fn builtin_provider(host: GitRepositoryHost) -> GitProviderMetadata {
    let (kind, display_name, canonical_host) = match host {
        GitRepositoryHost::GitHub => (GitProviderKind::GitHub, "GitHub", GITHUB_HOST),
        GitRepositoryHost::GitLab => (GitProviderKind::GitLab, "GitLab", GITLAB_HOST),
    };
    GitProviderMetadata {
        id: Uuid::nil(),
        display_name: display_name.to_owned(),
        kind,
        canonical_host: canonical_host.to_owned(),
        canonical_port: HTTPS_PORT,
        api_base_url: format!("https://{canonical_host}/"),
        oauth_authorization_url: None,
        oauth_token_url: None,
        oauth_client_id: None,
        state: GitProviderState::Active,
        allows_read: true,
        allows_write: false,
        config_version: 1,
        validated_at: Some(OffsetDateTime::UNIX_EPOCH),
        created_at: OffsetDateTime::UNIX_EPOCH,
        updated_at: OffsetDateTime::UNIX_EPOCH,
    }
}

/// No linked credential means an anonymous read, which public repositories
/// allow. Any other credential failure stays an error.
fn optional_credential(
    result: Result<GitCredential, GitOperationError>,
) -> Result<Option<GitCredential>, GitOperationError> {
    match result {
        Ok(credential) => Ok(Some(credential)),
        Err(GitOperationError::CredentialUnavailable) => Ok(None),
        Err(error) => Err(error),
    }
}

/// Hosts answer an unreadable private repository like a missing one, so a
/// rejected or missing credential is reported as not found.
const fn map_open_executor_error(error: GitExecutorError) -> GitOperationError {
    match error {
        GitExecutorError::AuthenticationFailed => GitOperationError::NotFound,
        other => map_executor_error(other),
    }
}

const fn map_project_error(error: ProjectServiceError) -> GitOperationError {
    match error {
        ProjectServiceError::InvalidInput => GitOperationError::InvalidInput,
        ProjectServiceError::NotFound => GitOperationError::NotFound,
        ProjectServiceError::Unauthorized => GitOperationError::Forbidden,
        ProjectServiceError::UserUnavailable => GitOperationError::AuthenticationFailed,
        ProjectServiceError::NamespaceUnavailable => GitOperationError::Conflict,
        ProjectServiceError::OperationTimeout => GitOperationError::OperationTimeout,
        _ => GitOperationError::Unavailable,
    }
}

/// Next.js projects need the Next runtime profile; everything else starts
/// with the Vite one, which serves plain Node and static projects too.
fn template_for(tree: &GitTreeSnapshot) -> ProjectTemplate {
    let is_next = tree.files().iter().any(|file| {
        matches!(
            file.path(),
            "next.config.js" | "next.config.mjs" | "next.config.cjs" | "next.config.ts"
        )
    });
    if is_next {
        ProjectTemplate::NextApp
    } else {
        ProjectTemplate::ViteReact
    }
}

#[cfg(test)]
mod tests;
