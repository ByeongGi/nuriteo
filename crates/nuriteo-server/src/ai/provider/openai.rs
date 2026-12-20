//! OpenAI-compatible Chat Completions (`POST {base}/chat/completions`), the
//! common denominator of self-hosted model servers (vLLM, Ollama, LiteLLM...).

use std::collections::BTreeMap;

use reqwest::{Client, RequestBuilder};
use serde_json::{Value, json};

use super::{
    ChunkStream, EventSink, ProviderError, ProviderEvent, ProviderOutcome, ProviderRequest,
    endpoint,
};
use crate::ai::edits::{EDIT_TOOL_NAME, TOOL_DESCRIPTION, tool_input_schema};
use crate::ai::prompt::AiChatRole;

pub(super) fn build(client: &Client, request: &ProviderRequest) -> RequestBuilder {
    let mut builder = client
        .post(endpoint(&request.base_url, "chat/completions"))
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .header(reqwest::header::ACCEPT, "text/event-stream");
    if let Some(key) = &request.api_key {
        builder = builder.bearer_auth(String::from_utf8_lossy(key.expose()));
    }
    builder.body(body(request).to_string())
}

pub(crate) fn body(request: &ProviderRequest) -> Value {
    let mut messages = vec![json!({"role": "system", "content": request.prompt.system})];
    messages.extend(request.prompt.turns.iter().map(|(role, text)| {
        json!({
            "role": match role {
                AiChatRole::User => "user",
                AiChatRole::Assistant => "assistant",
            },
            "content": text,
        })
    }));
    let mut body = json!({
        "model": request.model,
        "max_tokens": request.max_output_tokens,
        "messages": messages,
        "stream": true,
        "stream_options": {"include_usage": true},
    });
    if request.prompt.with_edit_tool {
        body["tools"] = json!([{
            "type": "function",
            "function": {
                "name": EDIT_TOOL_NAME,
                "description": TOOL_DESCRIPTION,
                "parameters": tool_input_schema(),
            }
        }]);
    }
    body
}

#[derive(Default)]
struct ToolCall {
    name: String,
    arguments: String,
}

pub(super) async fn consume(
    stream: &mut ChunkStream,
    sink: &EventSink<'_>,
) -> Result<ProviderOutcome, ProviderError> {
    let mut outcome = ProviderOutcome::default();
    let mut calls: BTreeMap<u64, ToolCall> = BTreeMap::new();
    let mut finished = false;
    'read: while let Some(frames) = stream.next_frames().await? {
        for frame in frames {
            if frame.data.trim() == "[DONE]" {
                finished = true;
                break 'read;
            }
            let Ok(data) = serde_json::from_str::<Value>(&frame.data) else {
                return Err(ProviderError::InvalidResponse);
            };
            if let Some(error) = data.get("error") {
                return Err(map_stream_error(error));
            }
            if let Some(usage) = data.get("usage").filter(|usage| usage.is_object()) {
                outcome.input_tokens = usage["prompt_tokens"].as_u64().unwrap_or(0);
                outcome.output_tokens = usage["completion_tokens"].as_u64().unwrap_or(0);
            }
            let Some(choice) = data["choices"].get(0) else {
                continue;
            };
            let delta = &choice["delta"];
            if let Some(text) = delta["content"].as_str()
                && !text.is_empty()
            {
                sink.send(ProviderEvent::Text(text.to_owned())).await?;
            }
            for call in delta["tool_calls"].as_array().into_iter().flatten() {
                let index = call["index"].as_u64().unwrap_or(0);
                let entry = calls.entry(index).or_default();
                if let Some(name) = call["function"]["name"].as_str() {
                    entry.name.push_str(name);
                }
                if let Some(arguments) = call["function"]["arguments"].as_str() {
                    entry.arguments.push_str(arguments);
                }
            }
            if let Some(reason) = choice["finish_reason"].as_str() {
                outcome.stop_reason = normalize_finish_reason(reason).to_owned();
                finished = true;
            }
        }
    }
    if !finished {
        return Err(ProviderError::InvalidResponse);
    }
    for call in calls.into_values() {
        if call.name == EDIT_TOOL_NAME {
            sink.send_edits(&call.arguments, &mut outcome).await?;
        }
    }
    if outcome.stop_reason == "refusal" {
        return Err(ProviderError::Refused);
    }
    if outcome.stop_reason.is_empty() {
        "end_turn".clone_into(&mut outcome.stop_reason);
    }
    Ok(outcome)
}

fn normalize_finish_reason(reason: &str) -> &str {
    match reason {
        "stop" => "end_turn",
        "length" => "max_tokens",
        "tool_calls" | "function_call" => "tool_use",
        "content_filter" => "refusal",
        other => other,
    }
}

fn map_stream_error(error: &Value) -> ProviderError {
    let code = error["code"]
        .as_str()
        .or_else(|| error["type"].as_str())
        .unwrap_or_default();
    match code {
        "invalid_api_key" | "authentication_error" | "permission_denied" => {
            ProviderError::Authentication
        }
        "rate_limit_exceeded" | "insufficient_quota" => ProviderError::RateLimited,
        "invalid_request_error" | "context_length_exceeded" => ProviderError::Rejected,
        _ => ProviderError::Unavailable,
    }
}
