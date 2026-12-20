//! Static site deployments (#24): Nuriteo-hosted sites on a separate
//! wildcard origin, plus Netlify and Vercel through their deploy APIs.

mod hosting;
mod http;
pub mod paths;
pub mod providers;
mod service;

use std::{fmt, time::Duration};

pub use hosting::{SITES_BASE_URL, SiteHosting, SiteHostingError};
pub use http::{SiteDeploymentHttpService, openapi_router};
pub use providers::{DeployProvider, HttpDeployProvider, ProviderError};
pub use service::{
    CreateDeployment, CreatedDeployment, DeployCredential, DeploymentFileInput, ProjectRef,
    ProjectSite, ServedFile, SiteDeployment, SiteDeploymentService, SiteSettings,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeploymentTarget {
    Nuriteo,
    Netlify,
    Vercel,
}

impl DeploymentTarget {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Nuriteo => "nuriteo",
            Self::Netlify => "netlify",
            Self::Vercel => "vercel",
        }
    }

    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "nuriteo" => Some(Self::Nuriteo),
            "netlify" => Some(Self::Netlify),
            "vercel" => Some(Self::Vercel),
            _ => None,
        }
    }

    #[must_use]
    pub const fn provider(self) -> Option<DeployProvider> {
        match self {
            Self::Nuriteo => None,
            Self::Netlify => Some(DeployProvider::Netlify),
            Self::Vercel => Some(DeployProvider::Vercel),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeploymentState {
    Uploading,
    Publishing,
    Ready,
    Failed,
}

impl DeploymentState {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Uploading => "uploading",
            Self::Publishing => "publishing",
            Self::Ready => "ready",
            Self::Failed => "failed",
        }
    }

    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "uploading" => Some(Self::Uploading),
            "publishing" => Some(Self::Publishing),
            "ready" => Some(Self::Ready),
            "failed" => Some(Self::Failed),
            _ => None,
        }
    }
}

/// Limits for one deployment and one Project. The database enforces the
/// same upper bounds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SiteDeploymentPolicy {
    pub max_files: u32,
    pub max_file_bytes: u64,
    pub max_total_bytes: u64,
    /// Deployments kept per Project, failed ones included.
    pub max_deployments: i64,
    /// How long an upload may stay unfinished.
    pub upload_ttl: Duration,
    pub operation_timeout: Duration,
}

impl Default for SiteDeploymentPolicy {
    fn default() -> Self {
        Self {
            max_files: 2_000,
            max_file_bytes: 10 * 1024 * 1024,
            max_total_bytes: 100 * 1024 * 1024,
            max_deployments: 30,
            upload_ttl: Duration::from_secs(60 * 60),
            operation_timeout: Duration::from_secs(10),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum SiteDeploymentError {
    InvalidInput,
    NotFound,
    Forbidden,
    Conflict,
    UploadIncomplete,
    LimitExceeded,
    QuotaExceeded,
    HostingUnavailable,
    CredentialMissing,
    CredentialRejected,
    CredentialStorageUnavailable,
    ProviderUnavailable,
    StorageUnavailable,
    EntropyUnavailable,
    AuditUnavailable,
    DatabaseUnavailable,
    OperationTimeout,
    CommitOutcomeUnknown,
    InvariantViolation,
}

impl SiteDeploymentError {
    /// Stable snake-case code, also recorded as a failure code.
    #[must_use]
    pub const fn code(self) -> &'static str {
        match self {
            Self::InvalidInput => "invalid_input",
            Self::NotFound => "not_found",
            Self::Forbidden => "forbidden",
            Self::Conflict => "conflict",
            Self::UploadIncomplete => "upload_incomplete",
            Self::LimitExceeded => "limit_exceeded",
            Self::QuotaExceeded => "quota_exceeded",
            Self::HostingUnavailable => "hosting_unavailable",
            Self::CredentialMissing => "credential_missing",
            Self::CredentialRejected => "credential_rejected",
            Self::CredentialStorageUnavailable => "credential_storage_unavailable",
            Self::ProviderUnavailable => "provider_unavailable",
            Self::StorageUnavailable => "storage_unavailable",
            Self::EntropyUnavailable => "entropy_unavailable",
            Self::AuditUnavailable => "audit_unavailable",
            Self::DatabaseUnavailable => "database_unavailable",
            Self::OperationTimeout => "operation_timeout",
            Self::CommitOutcomeUnknown => "commit_outcome_unknown",
            Self::InvariantViolation => "invariant_violation",
        }
    }
}

impl fmt::Display for SiteDeploymentError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.code())
    }
}

impl std::error::Error for SiteDeploymentError {}
