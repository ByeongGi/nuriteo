mod access;
pub mod environment;
mod http_routes;
mod http_service;
mod model;
mod network;
pub mod realtime;
mod repository;
mod service;
mod types;

use std::fmt;

pub use access::{
    DirectProjectRoleGrant, EffectiveProjectRole, ProjectAccessError, ProjectAccessRepository,
    ProjectRole, ProjectRoleVersion,
};
pub(crate) use http_routes::openapi_router;
pub(crate) use http_service::SaveProjectContext;
pub use http_service::{ProjectHttpError, ProjectHttpPolicy, ProjectHttpService};
pub use model::Project;
#[cfg(test)]
pub(crate) use model::ProjectFields;
pub(crate) use network::router as network_router;
pub(crate) use realtime::router as realtime_router;
pub use repository::{
    DEFAULT_PROJECT_PAGE_SIZE, MAX_PROJECT_PAGE_SIZE, NewProject, ProjectConflict, ProjectPage,
    ProjectPageKey, ProjectPageLimit, ProjectRepository, ProjectRepositoryError,
};
pub use service::{
    DEFAULT_PROJECT_ROLE_PAGE_SIZE, DirectProjectRolePage, MAX_PROJECT_ROLE_PAGE_SIZE,
    ProjectAuditContext, ProjectDeleteConfirmation, ProjectListPage, ProjectRoleMutationResult,
    ProjectRolePageKey, ProjectRolePageLimit, ProjectService, ProjectServiceError,
    ProjectServicePolicy,
};
pub(crate) use service::{NewProjectRequest, authorize_create, create_project_in_transaction};
pub use types::{
    ProjectId, ProjectName, ProjectOwner, ProjectSlug, ProjectState, ProjectTemplate,
    ProjectVersion,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum ProjectError {
    InvalidIdentifier,
    NilIdentifier,
    IdentifierMustBeVersion7,
    InvalidOwner,
    InvalidSlug,
    InvalidName,
    InvalidTemplate,
    InvalidLifecycle,
    InvalidTimestampOrder,
    InvalidLockVersion,
    LockVersionExhausted,
}

impl fmt::Display for ProjectError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidIdentifier => "project identifier is invalid",
            Self::NilIdentifier => "project identifier must not be nil",
            Self::IdentifierMustBeVersion7 => "project identifier must be UUID version 7",
            Self::InvalidOwner => "project must have exactly one owner",
            Self::InvalidSlug => "project slug is not canonical",
            Self::InvalidName => "project name is invalid",
            Self::InvalidTemplate => "project template is invalid",
            Self::InvalidLifecycle => "project lifecycle state is invalid",
            Self::InvalidTimestampOrder => "project timestamps are out of order",
            Self::InvalidLockVersion => "project lock version is invalid",
            Self::LockVersionExhausted => "project lock version is exhausted",
        })
    }
}

impl std::error::Error for ProjectError {}

#[cfg(test)]
mod tests;
