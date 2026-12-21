//! Anthropic Messages API (`POST /v1/messages`, `stream: true`).

use std::collections::BTreeMap;

use reqwest::{Client, RequestBuilder};
use serde_json::{Value, json};

use super::{
    ChunkStream, EventSink, ProviderError, ProviderEvent, ProviderOutcome, ProviderRequest,
    endpoint,
};
use crate::ai::edits::{EDIT_TOOL_NAME, TOOL_DESCRIPTION, tool_input_schema};
use crate::ai::prompt::AiChatRole;

const API_VERSION: &str = "2023-06-01";
const FALLBACK_BETA: &str = "server-side-fallback-2026-07-01";
/// Models that accept server-side refusal fallbacks with `fallbacks: "default"`.
const FALLBACK_MODELS: &[&str] = &[
    "claude-fable-5-2",
    "claude-fable-5-1",
    "claude-opus-5-5",
    "claude-opus-5",
    "claude-sonnet-5-5",
];

pub(super) fn build(client: &Client, request: &ProviderRequest) -> RequestBuilder {
    let mut builder = client
        .post(endpoint(&request.base_url, "v1/messages"))
        .header("anthropic-version", API_VERSION)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .header(reqwest::header::ACCEPT, "text/event-stream");
    if let Some(key) = &request.api_key {
        builder = builder.header(
            "x-api-key",
            String::from_utf8_lossy(key.expose()).into_owned(),
        );
    }
    let use_fallbacks = uses_fallbacks(request);
    if use_fallbacks {
        builder = builder.header("anthropic-beta", FALLBACK_BETA);
    }
    builder.body(body(request, use_fallbacks).to_string())
}

/// Server-side refusal fallbacks only on Anthropic's own endpoint and for
/// models that accept `fallbacks: "default"`.
pub(crate) fn uses_fallbacks(request: &ProviderRequest) -> bool {
    request.is_default_endpoint && FALLBACK_MODELS.contains(&request.model.as_str())
}

pub(crate) fn body(request: &ProviderRequest, use_fallbacks: bool) -> Value {
    let messages: Vec<Value> = request
        .prompt
        .turns
        .iter()
        .map(|(role, text)| {
            json!({
                "role": match role {
                    AiChatRole::User => "user",
                    AiChatRole::Assistant => "assistant",
                },
                "content": text,
            })
        })
        .collect();
    let mut body = json!({
        "model": request.model,
        "max_tokens": request.max_output_tokens,
        "system": request.prompt.system,
        "messages": messages,
        "stream": true,
    });
    if request.prompt.with_edit_tool {
        let mut tool = json!({
            "name": EDIT_TOOL_NAME,
            "description": TOOL_DESCRIPTION,
            "input_schema": tool_input_schema(),
        });
        // Fine-grained tool streaming; proxies may reject the field.
        if request.is_default_endpoint {
            tool["eager_input_streaming"] = Value::Bool(true);
        }
        body["tools"] = json!([tool]);
    }
    if use_fallbacks {
        body["fallbacks"] = Value::String("default".to_owned());
    }
    body
}

enum Block {
    EditTool(String),
    Other,
}

pub(super) async fn consume(
    stream: &mut ChunkStream,
    sink: &EventSink<'_>,
) -> Result<ProviderOutcome, ProviderError> {
    let mut outcome = ProviderOutcome::default();
    let mut blocks: BTreeMap<u64, Block> = BTreeMap::new();
    let mut stopped = false;
    while let Some(frames) = stream.next_frames().await? {
        for frame in frames {
            let Ok(data) = serde_json::from_str::<Value>(&frame.data) else {
                return Err(ProviderError::InvalidResponse);
            };
            let kind = frame
                .event
                .as_deref()
                .or_else(|| data.get("type").and_then(Value::as_str))
                .unwrap_or_default();
            match kind {
                "message_start" => {
                    let usage = &data["message"]["usage"];
                    outcome.input_tokens = input_tokens(usage);
                    outcome.output_tokens = usage["output_tokens"].as_u64().unwrap_or(0);
                }
                "content_block_start" => {
                    let index = data["index"].as_u64().unwrap_or(0);
                    let block = &data["content_block"];
                    let is_edit_tool = block["type"] == "tool_use"
                        && block["name"].as_str() == Some(EDIT_TOOL_NAME);
                    blocks.insert(
                        index,
                        if is_edit_tool {
                            Block::EditTool(String::new())
                        } else {
                            Block::Other
                        },
                    );
                }
                "content_block_delta" => {
                    let index = data["index"].as_u64().unwrap_or(0);
                    let delta = &data["delta"];
                    match delta["type"].as_str() {
                        Some("text_delta") => {
                            if let Some(text) = delta["text"].as_str()
                                && !text.is_empty()
                            {
                                sink.send(ProviderEvent::Text(text.to_owned())).await?;
                            }
                        }
                        Some("input_json_delta") => {
                            if let Some(Block::EditTool(input)) = blocks.get_mut(&index) {
                                input.push_str(delta["partial_json"].as_str().unwrap_or(""));
                            }
                        }
                        _ => {}
                    }
                }
                "content_block_stop" => {
                    let index = data["index"].as_u64().unwrap_or(0);
                    if let Some(Block::EditTool(input)) = blocks.remove(&index) {
                        sink.send_edits(&input, &mut outcome).await?;
                    }
                }
                "message_delta" => {
                    if let Some(reason) = data["delta"]["stop_reason"].as_str() {
                        reason.clone_into(&mut outcome.stop_reason);
                    }
                    let usage = &data["usage"];
                    if let Some(output) = usage["output_tokens"].as_u64() {
                        outcome.output_tokens = output;
                    }
                    let input = input_tokens(usage);
                    if input > 0 {
                        outcome.input_tokens = input;
                    }
                }
                "message_stop" => stopped = true,
                "error" => return Err(map_stream_error(&data["error"])),
                _ => {}
            }
        }
        if stopped {
            break;
        }
    }
    if !stopped {
        return Err(ProviderError::InvalidResponse);
    }
    if outcome.stop_reason == "refusal" {
        return Err(ProviderError::Refused);
    }
    Ok(outcome)
}

fn input_tokens(usage: &Value) -> u64 {
    [
        "input_tokens",
        "cache_creation_input_tokens",
        "cache_read_input_tokens",
    ]
    .iter()
    .filter_map(|field| usage[field].as_u64())
    .sum()
}

fn map_stream_error(error: &Value) -> ProviderError {
    match error["type"].as_str() {
        Some("authentication_error" | "permission_error") => ProviderError::Authentication,
        Some("rate_limit_error") => ProviderError::RateLimited,
        Some("invalid_request_error" | "request_too_large" | "not_found_error") => {
            ProviderError::Rejected
        }
        Some("timeout_error") => ProviderError::Timeout,
        _ => ProviderError::Unavailable,
    }
}
