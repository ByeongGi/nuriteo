use serde::Serialize;
use utoipa::ToSchema;

use crate::{
    audit::AuditEventId,
    identity::BrowserRequestHeaders,
    project::{ProjectAuditContext, ProjectName, ProjectOwner, ProjectSlug},
};

use super::super::{GitRepositoryLocator, GitRepositoryOpenRequest, GitRepositoryOpened};
use super::{GitHttpError, GitHttpService, map_operation_error};

/// The Project created from a repository URL and the exact ref it holds.
#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GitRepositoryOpenView {
    pub project_id: String,
    pub storage_scope_id: String,
    pub slug: String,
    pub name: String,
    /// `branch` or `tag`.
    pub reference_kind: String,
    pub reference_name: String,
    /// The repository directory used as the Project root, if any.
    pub subpath: Option<String>,
    pub head_sha: String,
    pub file_count: u64,
    /// Symlinks and submodules that were left out.
    pub skipped_entries: u64,
    /// Whether pull and push are available from the Project's Git panel.
    pub linked: bool,
}

impl From<GitRepositoryOpened> for GitRepositoryOpenView {
    fn from(value: GitRepositoryOpened) -> Self {
        Self {
            project_id: value.project.id().to_string(),
            storage_scope_id: value.project.storage_scope_id().to_string(),
            slug: value.project.slug().to_string(),
            name: value.project.name().as_str().to_owned(),
            reference_kind: value.reference.kind.as_str().to_owned(),
            reference_name: value.reference.name,
            subpath: value.reference.subpath,
            head_sha: value.head_sha,
            file_count: value.file_count,
            skipped_entries: value.skipped_entries,
            linked: value.linked,
        }
    }
}

impl GitHttpService {
    pub(crate) async fn open_repository(
        &self,
        request: BrowserRequestHeaders<'_>,
        locator: &GitRepositoryLocator,
        owner: ProjectOwner,
        slug: ProjectSlug,
        name: ProjectName,
        correlation_id: &str,
    ) -> Result<GitRepositoryOpenView, GitHttpError> {
        let runtime = self.runtime()?;
        let identity = runtime.authenticate(request).await?;
        let mut connection = runtime
            .pool
            .acquire()
            .await
            .map_err(|_| GitHttpError::Unavailable)?;
        let display_name: Option<String> =
            sqlx::query_scalar("SELECT display_name FROM users WHERE id=$1::uuid")
                .bind(identity.user_id.to_string())
                .fetch_optional(&mut *connection)
                .await
                .map_err(|_| GitHttpError::Unavailable)?;
        drop(connection);
        let audit = ProjectAuditContext::new(
            AuditEventId::new(),
            identity.user_id,
            display_name,
            correlation_id.to_owned(),
            None,
        );
        runtime
            .operations
            .open_repository(GitRepositoryOpenRequest {
                actor_user_id: identity.user_id,
                locator,
                owner,
                slug,
                name,
                audit: &audit,
                correlation_id,
            })
            .await
            .map(GitRepositoryOpenView::from)
            .map_err(map_operation_error)
    }
}
