//! Instance-administered AI assistant.
//!
//! The administrator chooses a model provider (Anthropic or any
//! OpenAI-compatible endpoint), a model and an API key. The key is sealed with
//! the integration keyring and never leaves the server: browsers talk to the
//! chat endpoint, which proxies to the provider and streams the answer back as
//! server-sent events. File changes are proposed through a tool call and only
//! reach the Project when the user applies them in Studio.

mod edits;
mod http_routes;
mod http_service;
mod prompt;
mod provider;
mod settings;
mod sse;
mod usage;

#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_postgres;

use std::fmt;

pub use edits::{AiEditBlock, AiFileEdit};
pub(crate) use http_routes::openapi_router;
pub use http_service::{AiHttpService, AiSettingsView, AiStatusView, AiUsageSummaryView};
pub use prompt::{AiChatContext, AiChatMessage, AiChatRequest, AiChatRole};
pub use provider::{AiProviderClient, ProviderError, ProviderEvent, ProviderRequest};
pub use settings::{
    AiProviderKind, AiSettings, AiSettingsRepository, AiSettingsUpdate, DEFAULT_ANTHROPIC_BASE_URL,
    DEFAULT_MODEL,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AiError {
    InvalidInput,
    AuthenticationFailed,
    Forbidden,
    ReauthenticationRequired,
    NotFound,
    Disabled,
    StaleVersion,
    RateLimited,
    Provider(ProviderError),
    Unavailable,
}

impl fmt::Display for AiError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidInput => "AI request is invalid",
            Self::AuthenticationFailed => "authentication failed",
            Self::Forbidden => "AI request is forbidden",
            Self::ReauthenticationRequired => "recent reauthentication is required",
            Self::NotFound => "Project was not found",
            Self::Disabled => "AI assistant is disabled",
            Self::StaleVersion => "AI settings version is stale",
            Self::RateLimited => "AI usage limit reached",
            Self::Provider(_) => "AI provider request failed",
            Self::Unavailable => "AI assistant is unavailable",
        })
    }
}

impl std::error::Error for AiError {}
