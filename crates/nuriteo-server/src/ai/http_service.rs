//! HTTP application layer: authentication, Project permission, quotas and
//! the provider relay.

use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use serde::Serialize;
use serde_json::json;
use time::format_description::well_known::Rfc3339;
use tokio::sync::mpsc;
use url::Url;
use utoipa::ToSchema;

use super::AiError;
use super::prompt::{AiChatRequest, AiCompletionRequest, Prompt};
use super::provider::{
    AiProviderClient, ProviderError, ProviderEvent, ProviderOutcome, ProviderRequest,
};
use super::settings::{AiSettings, AiSettingsRepository, AiSettingsUpdate};
use super::sse::{ChannelBody, encode_event};
use super::usage::{UsageCompletion, UsageKind, UsageLog};
use crate::database::DatabasePool;
use crate::identity::{
    BrowserCookieBoundary, BrowserRequestHeaders, SessionPolicy, SessionService, UserId,
};
use crate::integration::{IntegrationAdminActor, IntegrationRepository, MasterKeyring};
use crate::project::{
    EffectiveProjectRole, ProjectAccessError, ProjectAccessRepository, ProjectId, ProjectOwner,
    ProjectRepository, ProjectState,
};

/// Upper bound for one chat turn, including tool input streaming.
const CHAT_DEADLINE: Duration = Duration::from_secs(300);
const COMPLETION_DEADLINE: Duration = Duration::from_secs(20);
const COMPLETION_MAX_TOKENS: u32 = 256;
const STREAM_BUFFER: usize = 64;

#[derive(Debug, Clone, Default, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AiUsageSummaryView {
    pub requests: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
}

/// Administrator view. The API key is never included, only whether one is
/// stored and when it last changed.
#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AiSettingsView {
    pub enabled: bool,
    /// `anthropic` or `openai_compatible`.
    pub provider: &'static str,
    pub base_url: Option<String>,
    pub model: String,
    pub max_output_tokens: u32,
    pub requests_per_hour: u32,
    pub tokens_per_day: u64,
    pub inline_completion_enabled: bool,
    pub has_api_key: bool,
    pub api_key_updated_at: Option<String>,
    pub config_version: u64,
    #[serde(rename = "usageLast24h")]
    pub usage_last_24h: AiUsageSummaryView,
}

#[derive(Debug, Clone, Default, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AiUserUsageView {
    pub requests_last_hour: u64,
    pub tokens_today: u64,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AiStatusView {
    pub enabled: bool,
    pub inline_completion_enabled: bool,
    pub model: Option<String>,
    pub requests_per_hour: u32,
    pub tokens_per_day: u64,
    pub usage: AiUserUsageView,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct AiCompletionView {
    pub completion: String,
}

impl AiSettingsView {
    pub(crate) fn new(settings: &AiSettings, usage: AiUsageSummaryView) -> Self {
        Self {
            enabled: settings.enabled,
            provider: settings.provider.as_str(),
            base_url: settings.base_url.as_ref().map(Url::to_string),
            model: settings.model.clone(),
            max_output_tokens: settings.max_output_tokens,
            requests_per_hour: settings.requests_per_hour,
            tokens_per_day: settings.tokens_per_day,
            inline_completion_enabled: settings.inline_completion_enabled,
            has_api_key: settings.has_api_key,
            api_key_updated_at: settings
                .api_key_updated_at
                .and_then(|value| value.format(&Rfc3339).ok()),
            config_version: settings.config_version,
            usage_last_24h: usage,
        }
    }
}

impl AiStatusView {
    pub(crate) fn new(settings: &AiSettings, usage: AiUserUsageView) -> Self {
        let enabled = settings.is_usable();
        Self {
            enabled,
            inline_completion_enabled: enabled && settings.inline_completion_enabled,
            model: enabled.then(|| settings.model.clone()),
            requests_per_hour: settings.requests_per_hour,
            tokens_per_day: settings.tokens_per_day,
            usage,
        }
    }
}

#[derive(Clone)]
pub struct AiHttpService {
    runtime: Option<Arc<Runtime>>,
}

struct Runtime {
    pool: DatabasePool,
    cookies: BrowserCookieBoundary,
    sessions: SessionService,
    settings: AiSettingsRepository,
    usage: UsageLog,
    client: AiProviderClient,
}

impl fmt::Debug for AiHttpService {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AiHttpService")
            .field("configured", &self.runtime.is_some())
            .finish()
    }
}

impl AiHttpService {
    #[must_use]
    pub const fn unconfigured() -> Self {
        Self { runtime: None }
    }

    pub fn production(
        pool: DatabasePool,
        external_url: &Url,
        keyring: MasterKeyring,
        policy: SessionPolicy,
    ) -> Result<Self, AiError> {
        let cookies =
            BrowserCookieBoundary::new(external_url).map_err(|_| AiError::InvalidInput)?;
        let sessions = SessionService::new(pool.clone(), policy);
        let settings = AiSettingsRepository::new(
            pool.clone(),
            IntegrationRepository::new(pool.clone(), keyring),
        );
        let client = AiProviderClient::new().map_err(|_| AiError::Unavailable)?;
        Ok(Self {
            runtime: Some(Arc::new(Runtime {
                usage: UsageLog::new(pool.clone()),
                pool,
                cookies,
                sessions,
                settings,
                client,
            })),
        })
    }

    pub(crate) async fn admin_settings(
        &self,
        request: BrowserRequestHeaders<'_>,
    ) -> Result<AiSettingsView, AiError> {
        let runtime = self.runtime()?;
        runtime.admin(request).await?;
        runtime.settings_view(runtime.settings.load().await?).await
    }

    pub(crate) async fn update_settings(
        &self,
        request: BrowserRequestHeaders<'_>,
        expected_version: u64,
        update: AiSettingsUpdate,
        correlation_id: &str,
    ) -> Result<AiSettingsView, AiError> {
        let runtime = self.runtime()?;
        let actor = runtime.admin(request).await?;
        let stored = runtime
            .settings
            .update(actor, expected_version, update, correlation_id)
            .await?;
        runtime.settings_view(stored).await
    }

    pub(crate) async fn status(
        &self,
        request: BrowserRequestHeaders<'_>,
    ) -> Result<AiStatusView, AiError> {
        let runtime = self.runtime()?;
        let user = runtime.user(request).await?;
        let settings = runtime.settings.load().await?;
        let usage = runtime.usage.user_usage(user).await?;
        Ok(AiStatusView::new(
            &settings,
            AiUserUsageView {
                requests_last_hour: usage.requests_last_hour,
                tokens_today: usage.tokens_today,
            },
        ))
    }

    /// Admits a chat turn and returns the event-stream body. Everything that
    /// can be rejected is checked before the stream starts.
    pub(crate) async fn chat(
        &self,
        request: BrowserRequestHeaders<'_>,
        owner: ProjectOwner,
        project_id: ProjectId,
        chat: AiChatRequest,
        request_bytes: usize,
    ) -> Result<ChannelBody, AiError> {
        chat.validate()?;
        let runtime = Arc::clone(self.runtime()?);
        let user = runtime.user(request).await?;
        let (settings, key) = runtime.settings.load_with_key().await?;
        if !settings.is_usable() {
            return Err(AiError::Disabled);
        }
        runtime.ensure_can_edit(user, owner, project_id).await?;
        let provider_request = provider_request(
            &settings,
            key,
            settings.max_output_tokens,
            chat.into_prompt(),
        )?;
        let ticket = runtime
            .usage
            .admit(&settings, user, project_id, UsageKind::Chat, request_bytes)
            .await?;
        let (bytes, body) = mpsc::channel(STREAM_BUFFER);
        tokio::spawn(async move {
            let result = relay(&runtime.client, &provider_request, CHAT_DEADLINE, bytes).await;
            runtime
                .usage
                .complete(ticket, completion_record(&result))
                .await;
        });
        Ok(ChannelBody::new(body))
    }

    pub(crate) async fn complete(
        &self,
        request: BrowserRequestHeaders<'_>,
        owner: ProjectOwner,
        project_id: ProjectId,
        completion: AiCompletionRequest,
        request_bytes: usize,
    ) -> Result<AiCompletionView, AiError> {
        completion.validate()?;
        let runtime = self.runtime()?;
        let user = runtime.user(request).await?;
        let (settings, key) = runtime.settings.load_with_key().await?;
        if !settings.is_usable() || !settings.inline_completion_enabled {
            return Err(AiError::Disabled);
        }
        runtime.ensure_can_edit(user, owner, project_id).await?;
        let max_tokens = settings.max_output_tokens.min(COMPLETION_MAX_TOKENS);
        let provider_request =
            provider_request(&settings, key, max_tokens, completion.into_prompt())?;
        let ticket = runtime
            .usage
            .admit(
                &settings,
                user,
                project_id,
                UsageKind::Completion,
                request_bytes,
            )
            .await?;
        let result = collect_text(&runtime.client, &provider_request, COMPLETION_DEADLINE).await;
        runtime
            .usage
            .complete(
                ticket,
                completion_record(
                    &result
                        .as_ref()
                        .map(|(_, outcome)| outcome.clone())
                        .map_err(|e| *e),
                ),
            )
            .await;
        let (text, _) = result.map_err(AiError::Provider)?;
        Ok(AiCompletionView {
            completion: strip_fences(&text),
        })
    }

    fn runtime(&self) -> Result<&Arc<Runtime>, AiError> {
        self.runtime.as_ref().ok_or(AiError::Unavailable)
    }
}

impl Runtime {
    async fn user(&self, request: BrowserRequestHeaders<'_>) -> Result<UserId, AiError> {
        Ok(self.session(request).await?.0)
    }

    async fn session(
        &self,
        request: BrowserRequestHeaders<'_>,
    ) -> Result<(UserId, crate::identity::SessionId), AiError> {
        let token = self
            .cookies
            .validate(request)
            .map_err(|_| AiError::AuthenticationFailed)?
            .into_session_token();
        let session = self
            .sessions
            .authenticate(&token)
            .await
            .map_err(|_| AiError::AuthenticationFailed)?;
        Ok((session.user_id(), session.id()))
    }

    async fn admin(
        &self,
        request: BrowserRequestHeaders<'_>,
    ) -> Result<IntegrationAdminActor, AiError> {
        let (user_id, session_id) = self.session(request).await?;
        let admin: Option<bool> = sqlx::query_scalar(
            "SELECT status='active' AND is_instance_admin FROM users WHERE id=$1::uuid",
        )
        .bind(user_id.to_string())
        .fetch_optional(
            &mut *self
                .pool
                .acquire()
                .await
                .map_err(|_| AiError::Unavailable)?,
        )
        .await
        .map_err(|_| AiError::Unavailable)?;
        if admin != Some(true) {
            return Err(AiError::Forbidden);
        }
        Ok(IntegrationAdminActor {
            user_id,
            session_id,
        })
    }

    async fn settings_view(&self, settings: AiSettings) -> Result<AiSettingsView, AiError> {
        let totals = self.usage.totals_last_day().await?;
        Ok(AiSettingsView::new(
            &settings,
            AiUsageSummaryView {
                requests: totals.requests,
                input_tokens: totals.input_tokens,
                output_tokens: totals.output_tokens,
            },
        ))
    }

    async fn ensure_can_edit(
        &self,
        user: UserId,
        owner: ProjectOwner,
        project_id: ProjectId,
    ) -> Result<(), AiError> {
        use sqlx::Acquire;
        let mut connection = self
            .pool
            .acquire()
            .await
            .map_err(|_| AiError::Unavailable)?;
        let mut transaction = connection.begin().await.map_err(|_| AiError::Unavailable)?;
        let role = match ProjectAccessRepository::resolve_effective_role(
            &mut transaction,
            project_id,
            user,
        )
        .await
        {
            Ok(role) => role,
            Err(ProjectAccessError::ProjectUnavailable) => EffectiveProjectRole::None,
            Err(_) => return Err(AiError::Unavailable),
        };
        let project = ProjectRepository::get_by_id(&mut transaction, owner, project_id)
            .await
            .map_err(|_| AiError::Unavailable)?;
        transaction
            .rollback()
            .await
            .map_err(|_| AiError::Unavailable)?;
        authorize_edit(role, project.map(|project| project.state()))
    }
}

/// Write access is required: the assistant proposes edits to the Project.
/// Users who cannot read the Project learn nothing about its existence.
pub(crate) fn authorize_edit(
    role: EffectiveProjectRole,
    state: Option<ProjectState>,
) -> Result<(), AiError> {
    match (role, state) {
        (EffectiveProjectRole::None, _) | (_, None) => Err(AiError::NotFound),
        (EffectiveProjectRole::Read, _) | (_, Some(ProjectState::Archived)) => {
            Err(AiError::Forbidden)
        }
        (EffectiveProjectRole::Write | EffectiveProjectRole::Admin, Some(ProjectState::Active)) => {
            Ok(())
        }
    }
}

fn provider_request(
    settings: &AiSettings,
    api_key: Option<crate::integration::SecretValue>,
    max_output_tokens: u32,
    prompt: Prompt,
) -> Result<ProviderRequest, AiError> {
    let (base_url, is_default_endpoint) = settings.endpoint().ok_or(AiError::Disabled)?;
    Ok(ProviderRequest {
        kind: settings.provider,
        base_url,
        is_default_endpoint,
        model: settings.model.clone(),
        api_key,
        max_output_tokens,
        prompt,
    })
}

fn completion_record(result: &Result<ProviderOutcome, ProviderError>) -> UsageCompletion<'static> {
    match result {
        Ok(outcome) => UsageCompletion {
            input_tokens: outcome.input_tokens,
            output_tokens: outcome.output_tokens,
            edit_count: outcome.edit_count,
            error_code: None,
        },
        Err(error) => UsageCompletion {
            error_code: Some(error.code()),
            ..UsageCompletion::default()
        },
    }
}

/// Runs one provider turn and writes browser-facing SSE frames to `bytes`.
/// Returns the provider outcome so the caller can record usage.
pub(crate) async fn relay(
    client: &AiProviderClient,
    request: &ProviderRequest,
    deadline: Duration,
    bytes: mpsc::Sender<Bytes>,
) -> Result<ProviderOutcome, ProviderError> {
    let (events, mut received) = mpsc::channel::<ProviderEvent>(STREAM_BUFFER);
    let provider = async move {
        let events = events;
        tokio::time::timeout(deadline, client.stream(request, &events))
            .await
            .unwrap_or(Err(ProviderError::Timeout))
    };
    let forward = async {
        while let Some(event) = received.recv().await {
            if bytes.send(encode_provider_event(&event)).await.is_err() {
                // Closing the channel makes the provider adapter stop reading.
                received.close();
                return false;
            }
        }
        true
    };
    let (result, delivered) = tokio::join!(provider, forward);
    if !delivered {
        // The browser left. A provider turn that still finished keeps its
        // outcome so its tokens are counted.
        return result;
    }
    let terminal = match &result {
        Ok(outcome) => vec![
            encode_event(
                "usage",
                &json!({"inputTokens": outcome.input_tokens, "outputTokens": outcome.output_tokens}),
            ),
            encode_event("done", &json!({"stopReason": outcome.stop_reason})),
        ],
        Err(ProviderError::Cancelled) => Vec::new(),
        Err(error) => vec![encode_event(
            "error",
            &json!({"code": error.code(), "message": error.message()}),
        )],
    };
    for frame in terminal {
        if bytes.send(frame).await.is_err() {
            break;
        }
    }
    result
}

fn encode_provider_event(event: &ProviderEvent) -> Bytes {
    match event {
        ProviderEvent::Text(text) => encode_event("delta", &json!({"text": text})),
        ProviderEvent::Edit(edit) => encode_event("edit", &json!({"edit": edit})),
        ProviderEvent::RejectedEdits(paths) => {
            let text = if paths.is_empty() {
                "\n\n> 형식이 올바르지 않은 편집 제안을 건너뛰었습니다.\n".to_owned()
            } else {
                format!(
                    "\n\n> 형식이 올바르지 않은 편집 제안을 건너뛰었습니다: {}\n",
                    paths.join(", ")
                )
            };
            encode_event("delta", &json!({"text": text}))
        }
    }
}

/// Runs a provider turn without tools and concatenates its text.
pub(crate) async fn collect_text(
    client: &AiProviderClient,
    request: &ProviderRequest,
    deadline: Duration,
) -> Result<(String, ProviderOutcome), ProviderError> {
    let (events, mut received) = mpsc::channel::<ProviderEvent>(STREAM_BUFFER);
    let provider = async move {
        let events = events;
        tokio::time::timeout(deadline, client.stream(request, &events))
            .await
            .unwrap_or(Err(ProviderError::Timeout))
    };
    let collect = async {
        let mut text = String::new();
        while let Some(event) = received.recv().await {
            if let ProviderEvent::Text(chunk) = event {
                text.push_str(&chunk);
            }
        }
        text
    };
    let (result, text) = tokio::join!(provider, collect);
    result.map(|outcome| (text, outcome))
}

/// Models sometimes wrap a completion in a Markdown fence despite the prompt.
pub(crate) fn strip_fences(text: &str) -> String {
    let trimmed = text.trim_matches('\n');
    if let Some(rest) = trimmed.strip_prefix("```") {
        let body = rest.split_once('\n').map_or("", |(_, body)| body);
        return body
            .strip_suffix("```")
            .unwrap_or(body)
            .trim_end_matches('\n')
            .to_owned();
    }
    text.to_owned()
}
