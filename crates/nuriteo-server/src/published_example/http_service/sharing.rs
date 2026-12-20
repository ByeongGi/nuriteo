//! HTTP application layer for Project duplication and read-only share links.
//!
//! These endpoints live beside Published Examples because both expose Project
//! content outside its member ACL: they share the cookie boundary, the
//! sanitized public bundle format and the server-side copy machinery.

use serde::Serialize;
use utoipa::ToSchema;

use crate::{
    identity::{BrowserRequestHeaders, Timestamp, UserId},
    project::{ProjectId, ProjectName, ProjectOwner, ProjectSlug},
    project_sharing::{
        DuplicateProject, DuplicateSource, ProjectDuplicateError, ProjectDuplicateKey,
        ProjectDuplicateResult, ProjectOrigin, ProjectOriginError, ProjectOriginKind, ShareLink,
        ShareLinkError, ShareLinkId, ShareLinkScope, ShareLinkToken, SharedProject,
    },
};

use super::super::{PublishedContentDownload, PublishedContentError};
use super::{ForkedProjectView, PublishedExampleHttpError, PublishedExampleHttpService, Runtime};

#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDuplicateView {
    pub project: ForkedProjectView,
    pub idempotent_retry: bool,
}

impl From<ProjectDuplicateResult> for ProjectDuplicateView {
    fn from(result: ProjectDuplicateResult) -> Self {
        Self {
            project: result.project().clone().into(),
            idempotent_retry: result.is_idempotent_retry(),
        }
    }
}

#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SourceProjectView {
    pub id: String,
    pub owner_type: &'static str,
    pub owner_id: String,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectOriginSourceView {
    /// `project` or `published-example`.
    pub kind: &'static str,
    pub duplicated_at: String,
    pub source_name: Option<String>,
    /// Present only while the viewer can still read the source Project.
    pub source_project: Option<SourceProjectView>,
    pub source_public_id: Option<String>,
    pub source_version_number: Option<i64>,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct ProjectOriginView {
    pub origin: Option<ProjectOriginSourceView>,
}

impl From<Option<ProjectOrigin>> for ProjectOriginView {
    fn from(origin: Option<ProjectOrigin>) -> Self {
        Self {
            origin: origin.map(|origin| ProjectOriginSourceView {
                kind: match origin.kind {
                    ProjectOriginKind::Project => "project",
                    ProjectOriginKind::PublishedExample => "published-example",
                },
                duplicated_at: origin.duplicated_at.to_string(),
                source_name: origin.source_name,
                source_project: origin.source_project.map(|source| {
                    let (owner_type, owner_id) = owner_parts(source.owner);
                    SourceProjectView {
                        id: source.project_id.to_string(),
                        owner_type,
                        owner_id,
                    }
                }),
                source_public_id: origin.source_public_id,
                source_version_number: origin.source_version_number,
            }),
        }
    }
}

#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ShareLinkView {
    pub id: String,
    /// `anyone` or `organization`.
    pub scope: &'static str,
    /// `active`, `expired` or `revoked`.
    pub state: &'static str,
    pub created_at: String,
    pub expires_at: Option<String>,
    pub revoked_at: Option<String>,
    pub last_accessed_at: Option<String>,
    pub created_by_display_name: Option<String>,
}

impl From<ShareLink> for ShareLinkView {
    fn from(link: ShareLink) -> Self {
        Self {
            id: link.id.to_string(),
            scope: link.scope.as_str(),
            state: link.state.as_str(),
            created_at: link.created_at.to_string(),
            expires_at: link.expires_at.map(|value| value.to_string()),
            revoked_at: link.revoked_at.map(|value| value.to_string()),
            last_accessed_at: link.last_accessed_at.map(|value| value.to_string()),
            created_by_display_name: link.created_by_display_name,
        }
    }
}

#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct ShareLinkListView {
    pub items: Vec<ShareLinkView>,
}

/// Creation result. `token` is returned exactly once and never stored.
#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct ShareLinkCreateView {
    pub link: ShareLinkView,
    pub token: String,
}

/// What a link holder sees. Internal identifiers are deliberately absent.
#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SharedProjectView {
    pub name: String,
    pub template: &'static str,
    pub scope: &'static str,
    pub expires_at: Option<String>,
    pub version: i64,
    pub has_content: bool,
}

impl From<SharedProject> for SharedProjectView {
    fn from(shared: SharedProject) -> Self {
        Self {
            name: shared.name,
            template: shared.template.as_str(),
            scope: shared.scope.as_str(),
            expires_at: shared.expires_at.map(|value| value.to_string()),
            version: shared.version,
            has_content: shared.has_content,
        }
    }
}

const fn owner_parts_type(owner: ProjectOwner) -> &'static str {
    match owner {
        ProjectOwner::User(_) => "user",
        ProjectOwner::Organization(_) => "organization",
    }
}

fn owner_parts(owner: ProjectOwner) -> (&'static str, String) {
    let id = match owner {
        ProjectOwner::User(id) => id.to_string(),
        ProjectOwner::Organization(id) => id.to_string(),
    };
    (owner_parts_type(owner), id)
}

impl Runtime {
    /// Signed-in viewer for public share-link reads. A missing or stale
    /// session is anonymous rather than an error: `anyone` links must keep
    /// working for signed-out visitors.
    async fn optional_viewer(
        &self,
        request: BrowserRequestHeaders<'_>,
    ) -> Result<Option<UserId>, PublishedExampleHttpError> {
        match self.authenticate(request).await {
            Ok(identity) => Ok(Some(identity.user_id)),
            Err(PublishedExampleHttpError::AuthenticationFailed) => Ok(None),
            Err(error) => Err(error),
        }
    }
}

impl PublishedExampleHttpService {
    #[allow(
        clippy::too_many_arguments,
        reason = "duplicate keeps source, destination namespace, idempotency and audit explicit"
    )]
    pub(crate) async fn duplicate_project(
        &self,
        request: BrowserRequestHeaders<'_>,
        source: DuplicateSource,
        destination_owner: ProjectOwner,
        destination_slug: ProjectSlug,
        destination_name: ProjectName,
        idempotency_key: ProjectDuplicateKey,
        correlation_id: &str,
    ) -> Result<ProjectDuplicateView, PublishedExampleHttpError> {
        let runtime = self.runtime()?;
        let identity = runtime.authenticate(request).await?;
        runtime
            .duplicates
            .duplicate(
                DuplicateProject {
                    actor_user_id: identity.user_id,
                    source,
                    destination_owner,
                    destination_slug,
                    destination_name,
                    idempotency_key,
                },
                &identity.audit(correlation_id),
            )
            .await
            .map(ProjectDuplicateView::from)
            .map_err(map_duplicate_error)
    }

    pub(crate) async fn project_origin(
        &self,
        request: BrowserRequestHeaders<'_>,
        owner: ProjectOwner,
        project_id: ProjectId,
    ) -> Result<ProjectOriginView, PublishedExampleHttpError> {
        let runtime = self.runtime()?;
        let identity = runtime.authenticate(request).await?;
        runtime
            .origins
            .origin(identity.user_id, owner, project_id)
            .await
            .map(ProjectOriginView::from)
            .map_err(map_origin_error)
    }

    pub(crate) async fn list_share_links(
        &self,
        request: BrowserRequestHeaders<'_>,
        owner: ProjectOwner,
        project_id: ProjectId,
    ) -> Result<ShareLinkListView, PublishedExampleHttpError> {
        let runtime = self.runtime()?;
        let identity = runtime.authenticate(request).await?;
        let items = runtime
            .share_links
            .list(identity.user_id, owner, project_id)
            .await
            .map_err(map_share_link_error)?
            .into_iter()
            .map(ShareLinkView::from)
            .collect();
        Ok(ShareLinkListView { items })
    }

    #[allow(
        clippy::too_many_arguments,
        reason = "creation keeps scope, expiry and audit correlation explicit"
    )]
    pub(crate) async fn create_share_link(
        &self,
        request: BrowserRequestHeaders<'_>,
        owner: ProjectOwner,
        project_id: ProjectId,
        scope: ShareLinkScope,
        expires_at: Option<Timestamp>,
        correlation_id: &str,
    ) -> Result<ShareLinkCreateView, PublishedExampleHttpError> {
        let runtime = self.runtime()?;
        let identity = runtime.authenticate(request).await?;
        let (link, token) = runtime
            .share_links
            .create(
                &identity.audit(correlation_id),
                owner,
                project_id,
                scope,
                expires_at,
            )
            .await
            .map_err(map_share_link_error)?;
        Ok(ShareLinkCreateView {
            link: link.into(),
            token: token.expose().to_owned(),
        })
    }

    pub(crate) async fn revoke_share_link(
        &self,
        request: BrowserRequestHeaders<'_>,
        owner: ProjectOwner,
        project_id: ProjectId,
        link_id: ShareLinkId,
        correlation_id: &str,
    ) -> Result<(), PublishedExampleHttpError> {
        let runtime = self.runtime()?;
        let identity = runtime.authenticate(request).await?;
        runtime
            .share_links
            .revoke(&identity.audit(correlation_id), owner, project_id, link_id)
            .await
            .map_err(map_share_link_error)
    }

    pub(crate) async fn resolve_share_link(
        &self,
        request: BrowserRequestHeaders<'_>,
        token: &ShareLinkToken,
    ) -> Result<SharedProjectView, PublishedExampleHttpError> {
        let runtime = self.runtime()?;
        let viewer = runtime.optional_viewer(request).await?;
        runtime
            .share_links
            .resolve(token, viewer)
            .await
            .map(SharedProjectView::from)
            .map_err(map_share_link_error)
    }

    pub(crate) async fn download_shared_content(
        &self,
        request: BrowserRequestHeaders<'_>,
        token: &ShareLinkToken,
    ) -> Result<PublishedContentDownload, PublishedExampleHttpError> {
        let runtime = self.runtime()?;
        let viewer = runtime.optional_viewer(request).await?;
        let shared = runtime
            .share_links
            .resolve(token, viewer)
            .await
            .map_err(map_share_link_error)?;
        if !shared.has_content {
            return Err(PublishedExampleHttpError::NotFound);
        }
        let download = runtime
            .content
            .download_working_head(shared.project_id)
            .await
            .map_err(map_content_error)?;
        // Re-check after the (possibly slow) sanitization so a link revoked
        // mid-download does not deliver content.
        runtime
            .share_links
            .resolve(token, viewer)
            .await
            .map_err(map_share_link_error)?;
        Ok(download)
    }
}

fn map_duplicate_error(error: ProjectDuplicateError) -> PublishedExampleHttpError {
    match error {
        ProjectDuplicateError::InvalidInput => PublishedExampleHttpError::InvalidInput,
        ProjectDuplicateError::AuthenticationRequired | ProjectDuplicateError::ActorUnavailable => {
            PublishedExampleHttpError::AuthenticationFailed
        }
        ProjectDuplicateError::Forbidden => PublishedExampleHttpError::Forbidden,
        ProjectDuplicateError::SourceUnavailable => PublishedExampleHttpError::NotFound,
        ProjectDuplicateError::NamespaceUnavailable
        | ProjectDuplicateError::IdempotencyConflict
        | ProjectDuplicateError::ResultUnavailable => PublishedExampleHttpError::Conflict,
        ProjectDuplicateError::QuotaExceeded => PublishedExampleHttpError::QuotaExceeded,
        ProjectDuplicateError::AuditUnavailable | ProjectDuplicateError::DatabaseUnavailable => {
            PublishedExampleHttpError::Unavailable
        }
        ProjectDuplicateError::OperationTimeout => PublishedExampleHttpError::OperationTimeout,
        ProjectDuplicateError::CommitOutcomeUnknown => {
            PublishedExampleHttpError::CommitOutcomeUnknown
        }
        _ => PublishedExampleHttpError::Internal,
    }
}

fn map_origin_error(error: ProjectOriginError) -> PublishedExampleHttpError {
    match error {
        ProjectOriginError::NotFound => PublishedExampleHttpError::NotFound,
        ProjectOriginError::OperationTimeout => PublishedExampleHttpError::OperationTimeout,
        ProjectOriginError::DatabaseUnavailable => PublishedExampleHttpError::Unavailable,
        _ => PublishedExampleHttpError::Internal,
    }
}

fn map_share_link_error(error: ShareLinkError) -> PublishedExampleHttpError {
    match error {
        ShareLinkError::InvalidInput => PublishedExampleHttpError::InvalidInput,
        ShareLinkError::NotFound => PublishedExampleHttpError::NotFound,
        ShareLinkError::Forbidden => PublishedExampleHttpError::Forbidden,
        ShareLinkError::AuthenticationRequired => PublishedExampleHttpError::AuthenticationFailed,
        ShareLinkError::LimitExceeded => PublishedExampleHttpError::Conflict,
        ShareLinkError::AuditUnavailable | ShareLinkError::DatabaseUnavailable => {
            PublishedExampleHttpError::Unavailable
        }
        ShareLinkError::OperationTimeout => PublishedExampleHttpError::OperationTimeout,
        ShareLinkError::CommitOutcomeUnknown => PublishedExampleHttpError::CommitOutcomeUnknown,
        _ => PublishedExampleHttpError::Internal,
    }
}

fn map_content_error(error: PublishedContentError) -> PublishedExampleHttpError {
    match error {
        PublishedContentError::InvalidInput => PublishedExampleHttpError::InvalidInput,
        PublishedContentError::NotFound => PublishedExampleHttpError::NotFound,
        PublishedContentError::OperationTimeout => PublishedExampleHttpError::OperationTimeout,
        // A concurrent Save replaced the Working Head mid-download; the client
        // retries and gets the new state.
        PublishedContentError::ObjectMismatch
        | PublishedContentError::ObjectUnavailable
        | PublishedContentError::PersistenceUnavailable
        | PublishedContentError::TooLarge => PublishedExampleHttpError::Unavailable,
        PublishedContentError::InvariantViolation => PublishedExampleHttpError::Internal,
    }
}
