//! Project duplication and read-only share links.

pub(crate) mod copy;
mod duplicate;
mod origin;
mod share_link;

pub use duplicate::{
    DuplicateProject, DuplicateSource, ProjectDuplicateError, ProjectDuplicateKey,
    ProjectDuplicateResult, ProjectDuplicateService,
};
pub use origin::{
    ProjectOrigin, ProjectOriginError, ProjectOriginKind, ProjectOriginService, SourceProjectLink,
};
pub use share_link::{
    MAX_ACTIVE_SHARE_LINKS, ProjectShareLinkService, SHARE_LINK_TOKEN_PREFIX, ShareLink,
    ShareLinkError, ShareLinkId, ShareLinkScope, ShareLinkState, ShareLinkToken, SharedProject,
};
