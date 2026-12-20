//! Model provider adapters. Each provider turns a provider-neutral [`Prompt`]
//! into its streaming HTTP API and normalizes the stream into
//! [`ProviderEvent`]s. Adding a provider means adding an [`AiProviderKind`]
//! variant and one adapter module.

mod anthropic;
mod openai;

use std::fmt;
use std::time::Duration;

use reqwest::{Client, StatusCode};
use tokio::sync::mpsc;
use tokio::time;
use url::Url;

use super::edits::{AiFileEdit, ParsedEdits, parse_tool_input};
use super::prompt::Prompt;
use super::settings::AiProviderKind;
use super::sse::SseDecoder;
use crate::integration::SecretValue;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const FIRST_BYTE_TIMEOUT: Duration = Duration::from_secs(60);
const IDLE_TIMEOUT: Duration = Duration::from_secs(90);

/// Normalized provider stream event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProviderEvent {
    Text(String),
    Edit(AiFileEdit),
    /// Edits the model proposed that failed validation, by path or position.
    /// Empty when the whole tool call was malformed.
    RejectedEdits(Vec<String>),
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProviderOutcome {
    pub stop_reason: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub edit_count: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProviderError {
    Authentication,
    RateLimited,
    Rejected,
    Unavailable,
    Timeout,
    InvalidResponse,
    Refused,
    /// The browser went away; not reported to anyone.
    Cancelled,
}

impl ProviderError {
    #[must_use]
    pub const fn code(self) -> &'static str {
        match self {
            Self::Authentication => "AI_PROVIDER_AUTH",
            Self::RateLimited => "AI_PROVIDER_RATE_LIMITED",
            Self::Rejected => "AI_PROVIDER_REJECTED",
            Self::Unavailable => "AI_PROVIDER_UNAVAILABLE",
            Self::Timeout => "AI_PROVIDER_TIMEOUT",
            Self::InvalidResponse => "AI_RESPONSE_INVALID",
            Self::Refused => "AI_REFUSED",
            Self::Cancelled => "AI_CANCELLED",
        }
    }

    /// User-facing (Korean) explanation; never includes provider payloads.
    #[must_use]
    pub const fn message(self) -> &'static str {
        match self {
            Self::Authentication => {
                "AI 제공자가 API 키를 거부했습니다. 관리자에게 AI 설정을 확인해 달라고 요청하세요."
            }
            Self::RateLimited => "AI 제공자의 사용량 한도에 걸렸습니다. 잠시 후 다시 시도하세요.",
            Self::Rejected => "AI 제공자가 요청을 거부했습니다. 대화나 첨부 파일을 줄여 보세요.",
            Self::Unavailable => "AI 제공자에 연결하지 못했습니다. 잠시 후 다시 시도하세요.",
            Self::Timeout => "AI 응답이 제한 시간 안에 끝나지 않았습니다.",
            Self::InvalidResponse => "AI 제공자의 응답을 해석하지 못했습니다.",
            Self::Refused => "AI가 이 요청에 답하지 않았습니다.",
            Self::Cancelled => "요청을 취소했습니다.",
        }
    }
}

impl fmt::Display for ProviderError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.code())
    }
}

impl std::error::Error for ProviderError {}

/// Everything one provider call needs. The key is redacted in `Debug`.
#[derive(Debug, Clone)]
pub struct ProviderRequest {
    pub(crate) kind: AiProviderKind,
    /// Provider base URL without trailing slash.
    pub(crate) base_url: Url,
    /// True when `base_url` is the provider's public default endpoint, which
    /// enables features a proxy might reject (fine-grained tool streaming,
    /// server-side refusal fallbacks).
    pub(crate) is_default_endpoint: bool,
    pub(crate) model: String,
    pub(crate) api_key: Option<SecretValue>,
    pub(crate) max_output_tokens: u32,
    pub(crate) prompt: Prompt,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct ProviderTimeouts {
    pub(crate) first_byte: Duration,
    pub(crate) idle: Duration,
}

impl Default for ProviderTimeouts {
    fn default() -> Self {
        Self {
            first_byte: FIRST_BYTE_TIMEOUT,
            idle: IDLE_TIMEOUT,
        }
    }
}

#[derive(Clone)]
pub struct AiProviderClient {
    http: Client,
    timeouts: ProviderTimeouts,
}

impl fmt::Debug for AiProviderClient {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AiProviderClient")
            .field("timeouts", &self.timeouts)
            .finish_non_exhaustive()
    }
}

/// Sends normalized events to the HTTP layer. A closed channel means the
/// browser disconnected, which aborts the provider stream.
pub(crate) struct EventSink<'a>(pub(crate) &'a mpsc::Sender<ProviderEvent>);

impl EventSink<'_> {
    async fn send(&self, event: ProviderEvent) -> Result<(), ProviderError> {
        self.0
            .send(event)
            .await
            .map_err(|_| ProviderError::Cancelled)
    }

    async fn send_edits(
        &self,
        input: &str,
        outcome: &mut ProviderOutcome,
    ) -> Result<(), ProviderError> {
        let Some(ParsedEdits { edits, rejected }) = parse_tool_input(input) else {
            return self.send(ProviderEvent::RejectedEdits(Vec::new())).await;
        };
        for edit in edits {
            outcome.edit_count = outcome.edit_count.saturating_add(1);
            self.send(ProviderEvent::Edit(edit)).await?;
        }
        if !rejected.is_empty() {
            self.send(ProviderEvent::RejectedEdits(rejected)).await?;
        }
        Ok(())
    }
}

impl AiProviderClient {
    pub fn new() -> Result<Self, ProviderError> {
        Self::with_timeouts(ProviderTimeouts::default())
    }

    pub(crate) fn with_timeouts(timeouts: ProviderTimeouts) -> Result<Self, ProviderError> {
        let http = Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .user_agent(concat!("nuriteo-server/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|_| ProviderError::Unavailable)?;
        Ok(Self { http, timeouts })
    }

    /// Streams one model turn, forwarding events to `sink` as they arrive.
    /// The caller enforces the overall deadline.
    pub async fn stream(
        &self,
        request: &ProviderRequest,
        sink: &mpsc::Sender<ProviderEvent>,
    ) -> Result<ProviderOutcome, ProviderError> {
        let sink = EventSink(sink);
        let builder = match request.kind {
            AiProviderKind::Anthropic => anthropic::build(&self.http, request),
            AiProviderKind::OpenAiCompatible => openai::build(&self.http, request),
        };
        let response = time::timeout(self.timeouts.first_byte, builder.send())
            .await
            .map_err(|_| ProviderError::Timeout)?
            .map_err(map_transport_error)?;
        let status = response.status();
        if !status.is_success() {
            return Err(map_status(status));
        }
        let mut stream = ChunkStream {
            response,
            idle: self.timeouts.idle,
            decoder: SseDecoder::default(),
        };
        match request.kind {
            AiProviderKind::Anthropic => anthropic::consume(&mut stream, &sink).await,
            AiProviderKind::OpenAiCompatible => openai::consume(&mut stream, &sink).await,
        }
    }
}

/// Reads SSE frames from a provider response with an idle timeout per chunk.
pub(crate) struct ChunkStream {
    response: reqwest::Response,
    idle: Duration,
    decoder: SseDecoder,
}

impl ChunkStream {
    /// Returns the next batch of frames, or `None` at end of stream.
    async fn next_frames(&mut self) -> Result<Option<Vec<super::sse::SseFrame>>, ProviderError> {
        loop {
            let chunk = time::timeout(self.idle, self.response.chunk())
                .await
                .map_err(|_| ProviderError::Timeout)?
                .map_err(map_transport_error)?;
            let Some(chunk) = chunk else {
                return Ok(self.decoder.finish().map(|frame| vec![frame]));
            };
            let frames = self
                .decoder
                .push(&chunk)
                .map_err(|_| ProviderError::InvalidResponse)?;
            if !frames.is_empty() {
                return Ok(Some(frames));
            }
        }
    }
}

fn map_transport_error(error: reqwest::Error) -> ProviderError {
    if error.is_timeout() {
        ProviderError::Timeout
    } else {
        ProviderError::Unavailable
    }
}

/// Maps a non-success provider status. Provider bodies are never forwarded.
pub(crate) fn map_status(status: StatusCode) -> ProviderError {
    match status.as_u16() {
        401 | 403 => ProviderError::Authentication,
        429 => ProviderError::RateLimited,
        400 | 404 | 413 | 422 => ProviderError::Rejected,
        408 | 504 => ProviderError::Timeout,
        _ => ProviderError::Unavailable,
    }
}

/// Joins a path onto the configured base URL, keeping any base path
/// (`http://host/v1` + `chat/completions`).
pub(crate) fn endpoint(base: &Url, path: &str) -> Url {
    let mut url = base.clone();
    let joined = format!("{}/{}", base.path().trim_end_matches('/'), path);
    url.set_path(&joined);
    url
}

#[cfg(test)]
pub(crate) fn anthropic_body_for_test(request: &ProviderRequest) -> serde_json::Value {
    anthropic::body(request, anthropic::uses_fallbacks(request))
}
