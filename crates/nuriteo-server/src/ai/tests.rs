//! Provider adapters, relay, edit validation and settings, against a local
//! mock provider. No database is needed.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::Request;
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use bytes::Bytes;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tower::ServiceExt;
use url::Url;

use super::edits::{normalize_path, parse_tool_input};
use super::http_service::{
    AiSettingsView, AiStatusView, AiUserUsageView, authorize_edit, collect_text, relay,
    strip_fences,
};
use super::prompt::{AiChatRequest, AiChatRole, AiCompletionRequest};
use super::provider::{ProviderTimeouts, anthropic_body_for_test, map_status};
use super::settings::{AiProviderKind, AiSettings, AiSettingsUpdate, parse_base_url};
use super::sse::SseDecoder;
use super::usage::{UserUsage, within_limits};
use super::*;
use crate::integration::SecretValue;
use crate::project::{EffectiveProjectRole, ProjectState};

#[derive(Clone, Default)]
pub(super) struct Captured {
    pub(super) headers: Arc<Mutex<Option<HeaderMap>>>,
    pub(super) body: Arc<Mutex<Option<Value>>>,
}

/// Serves `chunks` as an event stream (or `status` with an error body) and
/// records the request it received.
pub(super) async fn mock_provider(
    path: &'static str,
    status: StatusCode,
    chunks: Vec<&'static str>,
    delay: Duration,
) -> (Url, Captured) {
    let captured = Captured::default();
    let state = captured.clone();
    let app = Router::new().route(
        path,
        post(move |headers: HeaderMap, body: String| {
            let state = state.clone();
            let chunks = chunks.clone();
            async move {
                *state.headers.lock().unwrap() = Some(headers);
                *state.body.lock().unwrap() = serde_json::from_str(&body).ok();
                if status != StatusCode::OK {
                    return (
                        status,
                        "{\"error\":{\"type\":\"x\",\"message\":\"secret detail\"}}",
                    )
                        .into_response();
                }
                let (sender, receiver) = mpsc::channel::<Bytes>(16);
                tokio::spawn(async move {
                    for chunk in chunks {
                        tokio::time::sleep(delay).await;
                        if sender
                            .send(Bytes::from_static(chunk.as_bytes()))
                            .await
                            .is_err()
                        {
                            return;
                        }
                    }
                });
                Response::builder()
                    .header("content-type", "text/event-stream")
                    .body(Body::new(super::sse::ChannelBody::new(receiver)))
                    .unwrap()
            }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (Url::parse(&format!("http://{address}")).unwrap(), captured)
}

fn chat_prompt() -> super::prompt::Prompt {
    serde_json::from_value::<AiChatRequest>(json!({
        "messages": [{"role": "user", "content": "Add a title"}],
        "context": {"openFile": {"path": "src/App.tsx", "content": "export default 1;"}}
    }))
    .unwrap()
    .into_prompt()
}

fn request(kind: AiProviderKind, base_url: Url, key: Option<&str>) -> ProviderRequest {
    ProviderRequest {
        kind,
        base_url,
        is_default_endpoint: false,
        model: "claude-opus-5-5".to_owned(),
        api_key: key.map(|key| SecretValue::new(key.as_bytes().to_vec()).unwrap()),
        max_output_tokens: 1024,
        prompt: chat_prompt(),
    }
}

fn client() -> AiProviderClient {
    AiProviderClient::with_timeouts(ProviderTimeouts {
        first_byte: Duration::from_secs(5),
        idle: Duration::from_millis(300),
    })
    .unwrap()
}

/// Runs the relay and returns the browser-facing SSE text.
async fn relay_text(
    request: &ProviderRequest,
) -> (
    Result<super::provider::ProviderOutcome, ProviderError>,
    String,
) {
    let (sender, mut receiver) = mpsc::channel(256);
    let client = client();
    let result = relay(&client, request, Duration::from_secs(5), sender).await;
    let mut out = String::new();
    while let Ok(chunk) = receiver.try_recv() {
        out.push_str(std::str::from_utf8(&chunk).unwrap());
    }
    (result, out)
}

pub(super) const ANTHROPIC_STREAM: &[&str] = &[
    "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":120,\"output_tokens\":1}}}\n\n",
    "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
    "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"제목을 \"}}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"추가합니다.\"}}\n\n",
    "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
    "event: ping\ndata: {\"type\":\"ping\"}\n\n",
    "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_1\",\"name\":\"propose_file_edits\",\"input\":{}}}\n\n",
    "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"edits\\\":[{\\\"op\\\":\\\"patch\\\",\\\"path\\\":\\\"src/App.tsx\\\",\"}}\n\nevent: content_block_del",
    "ta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"\\\"blocks\\\":[{\\\"search\\\":\\\"1\\\",\\\"replace\\\":\\\"2\\\"}]},{\\\"op\\\":\\\"delete\\\",\\\"path\\\":\\\"../etc/passwd\\\"}]}\"}}\n\n",
    "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":1}\n\n",
    "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":42}}\n\n",
    "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
];

#[tokio::test]
async fn anthropic_stream_relays_text_edits_usage_and_done() {
    let (base, captured) = mock_provider(
        "/v1/messages",
        StatusCode::OK,
        ANTHROPIC_STREAM.to_vec(),
        Duration::from_millis(1),
    )
    .await;
    let provider_request = request(AiProviderKind::Anthropic, base, Some("sk-ant-test"));
    let (result, out) = relay_text(&provider_request).await;
    let outcome = result.unwrap();
    assert_eq!(outcome.stop_reason, "tool_use");
    assert_eq!((outcome.input_tokens, outcome.output_tokens), (120, 42));
    assert_eq!(outcome.edit_count, 1);
    assert!(out.contains("event: delta\ndata: {\"text\":\"제목을 \"}"));
    assert!(out.contains(
        "event: edit\ndata: {\"edit\":{\"blocks\":[{\"replace\":\"2\",\"search\":\"1\"}],\"op\":\"patch\",\"path\":\"src/App.tsx\"}}"
    ), "{out}");
    assert!(out.contains("건너뛰었습니다: ../etc/passwd"));
    assert!(out.contains("event: usage\ndata: {\"inputTokens\":120,\"outputTokens\":42}"));
    assert!(out.ends_with("event: done\ndata: {\"stopReason\":\"tool_use\"}\n\n"));

    let headers = captured.headers.lock().unwrap().clone().unwrap();
    assert_eq!(headers["x-api-key"], "sk-ant-test");
    assert_eq!(headers["anthropic-version"], "2023-06-01");
    assert!(
        headers.get("anthropic-beta").is_none(),
        "custom endpoint: no betas"
    );
    let body = captured.body.lock().unwrap().clone().unwrap();
    assert_eq!(body["model"], "claude-opus-5-5");
    assert_eq!(body["stream"], true);
    assert_eq!(body["tools"][0]["name"], "propose_file_edits");
    assert!(body["tools"][0].get("eager_input_streaming").is_none());
    let user = body["messages"][0]["content"].as_str().unwrap();
    assert!(user.contains("<open_file path=\"src/App.tsx\">") && user.ends_with("Add a title"));
}

#[test]
fn default_anthropic_endpoint_enables_eager_tool_streaming_and_fallbacks() {
    let mut provider_request = request(
        AiProviderKind::Anthropic,
        Url::parse(DEFAULT_ANTHROPIC_BASE_URL).unwrap(),
        Some("k"),
    );
    provider_request.is_default_endpoint = true;
    let body = anthropic_body_for_test(&provider_request);
    assert_eq!(body["tools"][0]["eager_input_streaming"], true);
    assert_eq!(body["fallbacks"], "default");
    provider_request.model = "some-other-model".to_owned();
    assert!(
        anthropic_body_for_test(&provider_request)
            .get("fallbacks")
            .is_none()
    );
}

#[tokio::test]
async fn openai_compatible_stream_accumulates_tool_call_arguments() {
    let chunks = vec![
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"Sure.\"}}]}\n\n",
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"propose_file_edits\",\"arguments\":\"{\\\"edits\\\":[{\\\"op\\\":\"}}]}}]}\n\n",
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"\\\"create\\\",\\\"path\\\":\\\"./README.md\\\",\\\"content\\\":\\\"# Hi\\\\n\\\"}]}\"}}]}}]}\n\n",
        "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"tool_calls\"}]}\n\n",
        "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":7}}\n\n",
        "data: [DONE]\n\n",
    ];
    let (base, captured) = mock_provider(
        "/v1/chat/completions",
        StatusCode::OK,
        chunks,
        Duration::from_millis(1),
    )
    .await;
    let base = base.join("v1").unwrap();
    let (result, out) = relay_text(&request(AiProviderKind::OpenAiCompatible, base, None)).await;
    let outcome = result.unwrap();
    assert_eq!(outcome.stop_reason, "tool_use");
    assert_eq!((outcome.input_tokens, outcome.output_tokens), (10, 7));
    assert!(
        out.contains(
            "{\"edit\":{\"content\":\"# Hi\\n\",\"op\":\"create\",\"path\":\"README.md\"}}"
        ),
        "{out}"
    );
    let headers = captured.headers.lock().unwrap().clone().unwrap();
    assert!(headers.get("authorization").is_none(), "no key configured");
    let body = captured.body.lock().unwrap().clone().unwrap();
    assert_eq!(body["messages"][0]["role"], "system");
    assert_eq!(body["tools"][0]["function"]["name"], "propose_file_edits");
}

#[tokio::test]
async fn provider_errors_are_mapped_without_leaking_provider_bodies() {
    for (status, expected) in [
        (StatusCode::UNAUTHORIZED, ProviderError::Authentication),
        (StatusCode::TOO_MANY_REQUESTS, ProviderError::RateLimited),
        (StatusCode::BAD_REQUEST, ProviderError::Rejected),
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            ProviderError::Unavailable,
        ),
        (
            StatusCode::from_u16(529).unwrap(),
            ProviderError::Unavailable,
        ),
    ] {
        let (base, _) = mock_provider("/v1/messages", status, Vec::new(), Duration::ZERO).await;
        let (result, out) = relay_text(&request(AiProviderKind::Anthropic, base, Some("k"))).await;
        assert_eq!(result.unwrap_err(), expected);
        assert!(out.starts_with("event: error\n"), "{out}");
        assert!(out.contains(expected.code()));
        assert!(!out.contains("secret detail"));
    }
    assert_eq!(
        map_status(StatusCode::GATEWAY_TIMEOUT),
        ProviderError::Timeout
    );
}

#[tokio::test]
async fn mid_stream_error_refusal_and_truncation_are_terminal_errors() {
    let overloaded = vec![
        "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":1}}}\n\n",
        "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}\n\n",
    ];
    let (base, _) = mock_provider("/v1/messages", StatusCode::OK, overloaded, Duration::ZERO).await;
    let (result, out) = relay_text(&request(AiProviderKind::Anthropic, base, Some("k"))).await;
    assert_eq!(result.unwrap_err(), ProviderError::Unavailable);
    assert!(out.contains("AI_PROVIDER_UNAVAILABLE"));

    let refusal = vec![
        "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":1}}}\n\n",
        "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"refusal\"},\"usage\":{\"output_tokens\":1}}\n\n",
        "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
    ];
    let (base, _) = mock_provider("/v1/messages", StatusCode::OK, refusal, Duration::ZERO).await;
    let (result, out) = relay_text(&request(AiProviderKind::Anthropic, base, Some("k"))).await;
    assert_eq!(result.unwrap_err(), ProviderError::Refused);
    assert!(out.contains("AI_REFUSED"));

    let truncated = vec![
        "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":1}}}\n\n",
    ];
    let (base, _) = mock_provider("/v1/messages", StatusCode::OK, truncated, Duration::ZERO).await;
    let (result, _) = relay_text(&request(AiProviderKind::Anthropic, base, Some("k"))).await;
    assert_eq!(result.unwrap_err(), ProviderError::InvalidResponse);
}

#[tokio::test]
async fn stalled_provider_times_out() {
    let stalled = vec![
        "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":1}}}\n\n",
        "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
    ];
    let (base, _) = mock_provider(
        "/v1/messages",
        StatusCode::OK,
        stalled,
        Duration::from_secs(2),
    )
    .await;
    let (result, out) = relay_text(&request(AiProviderKind::Anthropic, base, Some("k"))).await;
    assert_eq!(result.unwrap_err(), ProviderError::Timeout);
    assert!(out.contains("AI_PROVIDER_TIMEOUT"));
}

#[tokio::test]
async fn closed_browser_stream_cancels_the_provider_turn() {
    let (base, _) = mock_provider(
        "/v1/messages",
        StatusCode::OK,
        ANTHROPIC_STREAM.to_vec(),
        Duration::from_millis(20),
    )
    .await;
    let (sender, receiver) = mpsc::channel(1);
    drop(receiver);
    let result = relay(
        &client(),
        &request(AiProviderKind::Anthropic, base, Some("k")),
        Duration::from_secs(5),
        sender,
    )
    .await;
    assert_eq!(result.unwrap_err(), ProviderError::Cancelled);
}

#[tokio::test]
async fn inline_completion_collects_text_and_strips_fences() {
    let chunks = vec![
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"```ts\\nreturn a + b;\"}}]}\n\n",
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"\\n```\"},\"finish_reason\":\"stop\"}]}\n\n",
        "data: [DONE]\n\n",
    ];
    let (base, captured) =
        mock_provider("/chat/completions", StatusCode::OK, chunks, Duration::ZERO).await;
    let prompt = serde_json::from_value::<AiCompletionRequest>(json!({
        "path": "src/sum.ts", "language": "typescript",
        "prefix": "function sum(a: number, b: number) {\n  ", "suffix": "\n}"
    }))
    .unwrap()
    .into_prompt();
    let mut provider_request = request(AiProviderKind::OpenAiCompatible, base, Some("local"));
    provider_request.prompt = prompt;
    let (text, outcome) = collect_text(&client(), &provider_request, Duration::from_secs(5))
        .await
        .unwrap();
    assert_eq!(outcome.stop_reason, "end_turn");
    assert_eq!(strip_fences(&text), "return a + b;");
    let headers = captured.headers.lock().unwrap().clone().unwrap();
    assert_eq!(headers["authorization"], "Bearer local");
    let body = captured.body.lock().unwrap().clone().unwrap();
    assert!(body.get("tools").is_none(), "completion offers no tools");
}

#[test]
fn edit_tool_input_is_validated_per_edit() {
    let parsed = parse_tool_input(
        &json!({"edits": [
            {"op": "create", "path": "src/new.ts", "content": "x", "description": " 새 파일 "},
            {"op": "replace", "path": "/etc/hosts", "content": "x"},
            {"op": "patch", "path": "a.ts", "blocks": [{"search": "", "replace": "x"}]},
            {"op": "patch", "path": "a.ts", "blocks": [{"search": "a", "replace": "b"}]},
            {"op": "delete", "path": "old.ts"},
            {"op": "rename", "path": "x.ts"},
            {"op": "create", "path": "y.ts"}
        ]})
        .to_string(),
    )
    .unwrap();
    assert_eq!(parsed.edits.len(), 3);
    assert_eq!(
        parsed.edits[0],
        AiFileEdit::Create {
            path: "src/new.ts".into(),
            content: "x".into(),
            description: Some("새 파일".into())
        }
    );
    assert_eq!(parsed.rejected, vec!["/etc/hosts", "a.ts", "x.ts", "y.ts"]);
    assert!(parse_tool_input("{\"edits\": 3}").is_none());
    assert!(parse_tool_input("{\"edits\": [").is_none());
}

#[test]
fn edit_paths_stay_inside_the_project() {
    assert_eq!(normalize_path("./src/a.ts").as_deref(), Some("src/a.ts"));
    for bad in [
        "", "/a", "a/../b", "..", "a//b", "a\\b", "a/", "a\u{0}b", "./",
    ] {
        assert_eq!(normalize_path(bad), None, "{bad:?}");
    }
}

#[test]
fn chat_request_limits_and_prompt_shape() {
    let parse = |value: Value| serde_json::from_value::<AiChatRequest>(value).unwrap();
    assert!(parse(json!({"messages": []})).validate().is_err());
    assert!(
        parse(json!({"messages": [{"role": "assistant", "content": "hi"}]}))
            .validate()
            .is_err()
    );
    let big = "x".repeat(70 * 1024);
    assert!(
        parse(json!({"messages": [{"role": "user", "content": big}]}))
            .validate()
            .is_err()
    );
    assert!(
        parse(json!({"messages": [{"role": "user", "content": "q"}],
            "context": {"attachments": [{"path": "../x", "content": ""}]}}))
        .validate()
        .is_err()
    );
    assert!(serde_json::from_value::<AiChatRequest>(json!({"messages": [], "extra": 1})).is_err());

    let prompt = parse(json!({"messages": [
        {"role": "assistant", "content": "greeting"},
        {"role": "user", "content": "a"},
        {"role": "user", "content": "b"}
    ], "context": {"fileTree": ["src/a.ts"], "selection": {"path": "src/a.ts", "text": "let", "startLine": 2, "endLine": 3}}}))
    .into_prompt();
    assert_eq!(
        prompt.turns.len(),
        1,
        "leading assistant dropped, users merged"
    );
    assert_eq!(prompt.turns[0].0, AiChatRole::User);
    assert!(
        prompt.turns[0]
            .1
            .starts_with("<project_context>\n<file_tree>\nsrc/a.ts\n")
    );
    assert!(prompt.turns[0].1.contains("lines=\"2-3\""));
    assert!(prompt.turns[0].1.ends_with("a\n\nb"));
}

#[test]
fn sse_decoder_handles_split_frames_crlf_and_comments() {
    let mut decoder = SseDecoder::default();
    assert!(decoder.push(b"event: a\r\nda").unwrap().is_empty());
    let frames = decoder
        .push(b"ta: 1\r\n\r\n: keepalive\n\ndata: x\ndata: y\n\n")
        .unwrap();
    assert_eq!(frames.len(), 2);
    assert_eq!(frames[0].event.as_deref(), Some("a"));
    assert_eq!(frames[0].data, "1");
    assert_eq!(frames[1].data, "x\ny");
    assert!(decoder.push(b"data: tail").unwrap().is_empty());
    assert_eq!(decoder.finish().unwrap().data, "tail");
}

fn usable_settings() -> AiSettings {
    let update = AiSettingsUpdate::new(
        true,
        "openai_compatible",
        Some("http://ollama:11434/v1/"),
        "qwen2.5-coder:7b",
        4096,
        2,
        5_000,
        true,
        None,
        false,
    )
    .unwrap();
    let mut settings = AiSettings::disabled_default();
    settings.enabled = update.enabled;
    settings.provider = update.provider;
    settings.base_url = update.base_url;
    settings.model = update.model;
    settings.requests_per_hour = update.requests_per_hour;
    settings.tokens_per_day = update.tokens_per_day;
    settings.inline_completion_enabled = update.inline_completion_enabled;
    settings
}

#[test]
fn settings_are_off_by_default_and_validated() {
    let default = AiSettings::disabled_default();
    assert!(!default.enabled && !default.is_usable());
    assert_eq!(default.model, "claude-opus-5-5");
    assert_eq!(
        default
            .endpoint()
            .map(|(url, is_default)| (url.to_string(), is_default)),
        Some(("https://api.anthropic.com/".to_owned(), true))
    );
    let status = AiStatusView::new(&default, AiUserUsageView::default());
    assert!(!status.enabled && !status.inline_completion_enabled && status.model.is_none());

    let mut anthropic = AiSettings::disabled_default();
    anthropic.enabled = true;
    assert!(!anthropic.is_usable(), "Anthropic needs a key");

    let settings = usable_settings();
    assert!(settings.is_usable());
    assert_eq!(
        settings.base_url.as_ref().unwrap().as_str(),
        "http://ollama:11434/v1"
    );
    assert!(!settings.endpoint().unwrap().1);

    let update =
        |provider: &str, url: Option<&str>, model: &str, key: Option<&str>, clear: bool| {
            AiSettingsUpdate::new(
                true,
                provider,
                url,
                model,
                4096,
                10,
                10_000,
                false,
                key.map(str::to_owned),
                clear,
            )
        };
    assert!(update("gemini", None, "m", None, false).is_err());
    assert!(update("openai_compatible", None, "m", None, false).is_err());
    assert!(update("anthropic", None, "bad model!", None, false).is_err());
    assert!(update("anthropic", None, "m", Some("k"), true).is_err());
    assert!(update("anthropic", None, "m", Some("has space"), false).is_err());
    assert!(update("anthropic", None, "m", Some("sk-ant-1"), false).is_ok());
    for bad in [
        "ftp://x",
        "https://user:pw@x",
        "https://x/?q=1",
        "not a url",
    ] {
        assert!(parse_base_url(bad).is_err(), "{bad}");
    }
    let debug = format!(
        "{:?}",
        update("anthropic", None, "m", Some("sk-ant-secret"), false).unwrap()
    );
    assert!(!debug.contains("sk-ant-secret"));
}

#[test]
fn admin_view_never_contains_the_api_key() {
    let mut settings = AiSettings::disabled_default();
    settings.has_api_key = true;
    let view = AiSettingsView::new(&settings, AiUsageSummaryView::default());
    let json = serde_json::to_value(&view).unwrap();
    assert_eq!(json["hasApiKey"], true);
    let keys: Vec<_> = json.as_object().unwrap().keys().cloned().collect();
    assert!(
        keys.iter()
            .all(|key| key != "apiKey" && !key.contains("credential")),
        "{keys:?}"
    );
    assert!(json.get("usageLast24h").is_some());
}

#[test]
fn quotas_cover_requests_and_tokens() {
    let settings = usable_settings();
    assert!(within_limits(
        &settings,
        UserUsage {
            requests_last_hour: 1,
            tokens_today: 4_999
        }
    ));
    assert!(!within_limits(
        &settings,
        UserUsage {
            requests_last_hour: 2,
            tokens_today: 0
        }
    ));
    assert!(!within_limits(
        &settings,
        UserUsage {
            requests_last_hour: 0,
            tokens_today: 5_000
        }
    ));
}

#[test]
fn chat_requires_write_access_to_an_active_project() {
    use EffectiveProjectRole::{Admin, None, Read, Write};
    assert_eq!(
        authorize_edit(None, Some(ProjectState::Active)),
        Err(AiError::NotFound)
    );
    assert_eq!(authorize_edit(Admin, Option::None), Err(AiError::NotFound));
    assert_eq!(
        authorize_edit(Read, Some(ProjectState::Active)),
        Err(AiError::Forbidden)
    );
    assert_eq!(
        authorize_edit(Write, Some(ProjectState::Archived)),
        Err(AiError::Forbidden)
    );
    assert_eq!(authorize_edit(Write, Some(ProjectState::Active)), Ok(()));
    assert_eq!(authorize_edit(Admin, Some(ProjectState::Active)), Ok(()));
}

#[tokio::test]
async fn unconfigured_service_routes_fail_closed() {
    let app = crate::openapi::router_with_site_deployments(
        crate::auth::AuthService::unconfigured(),
        crate::invitations::InvitationHttpService::unconfigured(),
        crate::organization::OrganizationHttpService::unconfigured(),
        crate::project::ProjectHttpService::unconfigured(),
        crate::save::SaveHttpService::unconfigured(),
        crate::setup::SetupStatusService::unconfigured(),
        crate::admin::AdminHttpService::unconfigured(),
        crate::team::TeamHttpService::unconfigured(),
        crate::mfa::MfaHttpService::unconfigured(),
        crate::notification::NotificationHttpService::unconfigured(),
        crate::access_token::AccessTokenManagementService::unconfigured(),
        crate::oidc::OidcHttpService::unconfigured(),
        crate::registry_gateway::RegistryHttpService::unconfigured(),
        crate::published_example::PublishedExampleHttpService::unconfigured(),
        crate::git_operations::GitHttpService::unconfigured(),
        crate::integration_ca::IntegrationCaHttpService::unconfigured(),
        AiHttpService::unconfigured(),
        crate::site_deployment::SiteDeploymentHttpService::unconfigured(),
    )
    .layer(axum::Extension(crate::http::RequestId::generate()));
    let project = "/api/v1/workspaces/users/0190e7a0-0000-7000-8000-000000000001/projects/0190e7a0-0000-7000-8000-000000000002/ai/chat";
    let cases = [
        (
            Method::GET,
            "/api/v1/admin/ai-settings",
            None,
            StatusCode::SERVICE_UNAVAILABLE,
        ),
        (
            Method::GET,
            "/api/v1/ai/status",
            None,
            StatusCode::SERVICE_UNAVAILABLE,
        ),
        (
            Method::PUT,
            "/api/v1/admin/ai-settings",
            None,
            StatusCode::PRECONDITION_REQUIRED,
        ),
        (
            Method::POST,
            project,
            Some("text/plain"),
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
        ),
        (
            Method::POST,
            "/api/v1/workspaces/teams/x/projects/y/ai/chat",
            Some("application/json"),
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        (
            Method::POST,
            project,
            Some("application/json"),
            StatusCode::SERVICE_UNAVAILABLE,
        ),
    ];
    for (method, uri, content_type, expected) in cases {
        let mut builder = Request::builder().method(method.clone()).uri(uri);
        if let Some(content_type) = content_type {
            builder = builder.header("content-type", content_type);
        }
        let body = json!({"messages": [{"role": "user", "content": "hi"}]}).to_string();
        let response = app
            .clone()
            .oneshot(builder.body(Body::from(body)).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), expected, "{method} {uri}");
        let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains("sk-"));
    }
}
