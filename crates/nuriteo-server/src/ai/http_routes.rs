use std::str::FromStr;

use axum::{
    Json,
    body::{Body, to_bytes},
    extract::{DefaultBodyLimit, Extension, Path, Request, State},
    http::{
        HeaderMap, HeaderName, HeaderValue,
        header::{CACHE_CONTROL, CONTENT_TYPE, COOKIE, ETAG, IF_MATCH},
    },
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use utoipa::ToSchema;
use utoipa_axum::{router::OpenApiRouter, routes};

use super::http_service::{AiCompletionView, AiSettingsView, AiStatusView};
use super::prompt::{AiChatRequest, AiCompletionRequest, MAX_CHAT_BODY_BYTES};
use super::settings::AiSettingsUpdate;
use super::{AiError, AiHttpService};
use crate::http::{FieldViolation, HttpError, RequestId};
use crate::identity::{BrowserMethod, BrowserRequestHeaders, UserId};
use crate::organization::OrganizationId;
use crate::project::{ProjectId, ProjectOwner};

const SETTINGS: &str = "/api/v1/admin/ai-settings";
const STATUS: &str = "/api/v1/ai/status";
const CHAT: &str = "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/ai/chat";
const COMPLETIONS: &str =
    "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/ai/completions";
const SETTINGS_BODY_BYTES: usize = 8 * 1024;
const COMPLETION_BODY_BYTES: usize = 32 * 1024;
const ORIGIN: HeaderName = HeaderName::from_static("origin");
const CSRF: HeaderName = HeaderName::from_static("x-csrf-token");

pub(crate) fn openapi_router(document: utoipa::openapi::OpenApi) -> OpenApiRouter<AiHttpService> {
    OpenApiRouter::with_openapi(document)
        .routes(routes!(get_settings, put_settings))
        .routes(routes!(status))
        .routes(routes!(chat))
        .routes(routes!(complete))
        .layer(DefaultBodyLimit::max(MAX_CHAT_BODY_BYTES + 1024))
}

/// Administrator update. `apiKey` replaces the stored key, `clearApiKey`
/// deletes it; omit both to keep the current key. Either requires a recent
/// reauthentication.
#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct AiSettingsUpdateRequest {
    enabled: bool,
    /// `anthropic` or `openai_compatible`.
    provider: String,
    base_url: Option<String>,
    model: String,
    max_output_tokens: u32,
    requests_per_hour: u32,
    tokens_per_day: u64,
    inline_completion_enabled: bool,
    #[serde(default)]
    api_key: Option<String>,
    #[serde(default)]
    clear_api_key: bool,
}

type ProjectPath = (String, String, String);

#[utoipa::path(
    get, path = SETTINGS, tag = "ai-assistant",
    security(("projectSessionCookie" = [])),
    responses(
        (status = 200, body = AiSettingsView, headers(("ETag" = String))),
        (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 403, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")
    )
)]
async fn get_settings(
    State(service): State<AiHttpService>,
    Extension(request_id): Extension<RequestId>,
    headers: HeaderMap,
) -> Result<Response, HttpError> {
    let browser = Headers::read(&headers, &request_id, SETTINGS)?;
    let view = service
        .admin_settings(browser.request(BrowserMethod::Get))
        .await
        .map_err(|error| map_error(error, request_id.clone(), SETTINGS))?;
    settings_response(view, request_id)
}

#[utoipa::path(
    put, path = SETTINGS, tag = "ai-assistant",
    security(("projectSessionCookie" = [])),
    params(("If-Match" = String, Header), ("Origin" = String, Header), ("X-CSRF-Token" = String, Header)),
    request_body(content = AiSettingsUpdateRequest, content_type = "application/json"),
    responses(
        (status = 200, body = AiSettingsView, headers(("ETag" = String))),
        (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 403, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 412, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 415, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 422, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 428, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")
    )
)]
async fn put_settings(
    State(service): State<AiHttpService>,
    Extension(request_id): Extension<RequestId>,
    request: Request,
) -> Result<Response, HttpError> {
    let (parts, body) = request.into_parts();
    let version = settings_version(&parts.headers, &request_id)?;
    let browser = Headers::read(&parts.headers, &request_id, SETTINGS)?;
    let (input, _): (AiSettingsUpdateRequest, usize) = json(
        &parts.headers,
        body,
        SETTINGS_BODY_BYTES,
        &request_id,
        SETTINGS,
    )
    .await?;
    let update = AiSettingsUpdate::new(
        input.enabled,
        &input.provider,
        input.base_url.as_deref(),
        &input.model,
        input.max_output_tokens,
        input.requests_per_hour,
        input.tokens_per_day,
        input.inline_completion_enabled,
        input.api_key,
        input.clear_api_key,
    )
    .map_err(|error| map_error(error, request_id.clone(), SETTINGS))?;
    let view = service
        .update_settings(
            browser.request(BrowserMethod::Put),
            version,
            update,
            request_id.as_str(),
        )
        .await
        .map_err(|error| map_error(error, request_id.clone(), SETTINGS))?;
    settings_response(view, request_id)
}

#[utoipa::path(
    get, path = STATUS, tag = "ai-assistant",
    security(("projectSessionCookie" = [])),
    responses(
        (status = 200, body = AiStatusView),
        (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")
    )
)]
async fn status(
    State(service): State<AiHttpService>,
    Extension(request_id): Extension<RequestId>,
    headers: HeaderMap,
) -> Result<Response, HttpError> {
    let browser = Headers::read(&headers, &request_id, STATUS)?;
    let view = service
        .status(browser.request(BrowserMethod::Get))
        .await
        .map_err(|error| map_error(error, request_id, STATUS))?;
    Ok(no_store(Json(view).into_response()))
}

/// Streams one assistant turn as server-sent events: `delta` (text),
/// `edit` (a proposed file edit), `usage`, then `done` or `error`.
#[utoipa::path(
    post, path = CHAT, tag = "ai-assistant",
    security(("projectSessionCookie" = [])),
    params(
        ("owner_type" = String, Path), ("owner_id" = String, Path), ("project_id" = String, Path),
        ("Origin" = String, Header), ("X-CSRF-Token" = String, Header)
    ),
    request_body(content = AiChatRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Event stream", body = String, content_type = "text/event-stream"),
        (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 403, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 404, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 409, description = "AI assistant is disabled", body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 413, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 415, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 422, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 429, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")
    )
)]
async fn chat(
    State(service): State<AiHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path((owner_type, owner_id, project_id)): Path<ProjectPath>,
    request: Request,
) -> Result<Response, HttpError> {
    let (owner, project_id) =
        parse_project(&owner_type, &owner_id, &project_id, &request_id, CHAT)?;
    let (parts, body) = request.into_parts();
    let browser = Headers::read(&parts.headers, &request_id, CHAT)?;
    let (input, size): (AiChatRequest, usize) =
        json(&parts.headers, body, MAX_CHAT_BODY_BYTES, &request_id, CHAT).await?;
    let stream = service
        .chat(
            browser.request(BrowserMethod::Post),
            owner,
            project_id,
            input,
            size,
        )
        .await
        .map_err(|error| map_error(error, request_id, CHAT))?;
    let mut response = Body::new(stream).into_response();
    let headers = response.headers_mut();
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("text/event-stream; charset=utf-8"),
    );
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        HeaderName::from_static("x-accel-buffering"),
        HeaderValue::from_static("no"),
    );
    Ok(response)
}

/// Inline completion at the cursor. Available only when the administrator
/// enabled inline completion.
#[utoipa::path(
    post, path = COMPLETIONS, tag = "ai-assistant",
    security(("projectSessionCookie" = [])),
    params(
        ("owner_type" = String, Path), ("owner_id" = String, Path), ("project_id" = String, Path),
        ("Origin" = String, Header), ("X-CSRF-Token" = String, Header)
    ),
    request_body(content = AiCompletionRequest, content_type = "application/json"),
    responses(
        (status = 200, body = AiCompletionView),
        (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 403, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 404, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 409, description = "Inline completion is disabled", body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 413, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 415, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 422, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 429, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 504, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")
    )
)]
async fn complete(
    State(service): State<AiHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path((owner_type, owner_id, project_id)): Path<ProjectPath>,
    request: Request,
) -> Result<Response, HttpError> {
    let (owner, project_id) = parse_project(
        &owner_type,
        &owner_id,
        &project_id,
        &request_id,
        COMPLETIONS,
    )?;
    let (parts, body) = request.into_parts();
    let browser = Headers::read(&parts.headers, &request_id, COMPLETIONS)?;
    let (input, size): (AiCompletionRequest, usize) = json(
        &parts.headers,
        body,
        COMPLETION_BODY_BYTES,
        &request_id,
        COMPLETIONS,
    )
    .await?;
    let view = service
        .complete(
            browser.request(BrowserMethod::Post),
            owner,
            project_id,
            input,
            size,
        )
        .await
        .map_err(|error| map_error(error, request_id, COMPLETIONS))?;
    Ok(no_store(Json(view).into_response()))
}

fn parse_project(
    owner_type: &str,
    owner_id: &str,
    project_id: &str,
    request_id: &RequestId,
    path: &str,
) -> Result<(ProjectOwner, ProjectId), HttpError> {
    let owner = match owner_type {
        "users" => UserId::from_str(owner_id)
            .map(ProjectOwner::User)
            .map_err(|_| field_error(request_id, path, "ownerId"))?,
        "organizations" => OrganizationId::from_str(owner_id)
            .map(ProjectOwner::Organization)
            .map_err(|_| field_error(request_id, path, "ownerId"))?,
        _ => return Err(field_error(request_id, path, "ownerType")),
    };
    let project_id =
        ProjectId::from_str(project_id).map_err(|_| field_error(request_id, path, "projectId"))?;
    Ok((owner, project_id))
}

fn field_error(request_id: &RequestId, path: &str, field: &str) -> HttpError {
    HttpError::validation(
        request_id.clone(),
        path,
        vec![FieldViolation::new(
            field,
            "INVALID",
            "The value is invalid.",
        )],
    )
}

struct Headers<'a> {
    origins: Vec<&'a str>,
    cookies: Vec<&'a str>,
    csrf: Vec<&'a str>,
}

impl<'a> Headers<'a> {
    fn read(headers: &'a HeaderMap, request_id: &RequestId, path: &str) -> Result<Self, HttpError> {
        Ok(Self {
            origins: values(headers, &ORIGIN, request_id, path)?,
            cookies: values(headers, &COOKIE, request_id, path)?,
            csrf: values(headers, &CSRF, request_id, path)?,
        })
    }

    fn request(&self, method: BrowserMethod) -> BrowserRequestHeaders<'_> {
        BrowserRequestHeaders {
            method,
            origins: &self.origins,
            cookie_headers: &self.cookies,
            csrf_headers: &self.csrf,
        }
    }
}

fn values<'a>(
    headers: &'a HeaderMap,
    name: &HeaderName,
    request_id: &RequestId,
    path: &str,
) -> Result<Vec<&'a str>, HttpError> {
    headers
        .get_all(name)
        .iter()
        .map(|value| {
            value
                .to_str()
                .map_err(|_| HttpError::validation(request_id.clone(), path, vec![]))
        })
        .collect()
}

async fn json<T: DeserializeOwned>(
    headers: &HeaderMap,
    body: Body,
    limit: usize,
    request_id: &RequestId,
    path: &str,
) -> Result<(T, usize), HttpError> {
    let is_json = headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("application/json"));
    if !is_json {
        return Err(HttpError::unsupported_media_type(request_id.clone(), path));
    }
    let bytes = to_bytes(body, limit)
        .await
        .map_err(|_| HttpError::payload_too_large(request_id.clone(), path))?;
    let value = serde_json::from_slice(&bytes).map_err(|_| {
        HttpError::validation(
            request_id.clone(),
            path,
            vec![FieldViolation::new(
                "body",
                "INVALID",
                "The JSON body is invalid.",
            )],
        )
    })?;
    Ok((value, bytes.len()))
}

fn settings_version(headers: &HeaderMap, request_id: &RequestId) -> Result<u64, HttpError> {
    let values = headers.get_all(IF_MATCH).iter().collect::<Vec<_>>();
    let [value] = values.as_slice() else {
        return Err(HttpError::precondition_required(
            request_id.clone(),
            SETTINGS,
        ));
    };
    let value = value
        .to_str()
        .map_err(|_| HttpError::precondition_required(request_id.clone(), SETTINGS))?;
    let parsed = value
        .strip_prefix("\"ai-settings-v")
        .and_then(|value| value.strip_suffix('"'))
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|value| *value > 0 && *value < i64::MAX as u64)
        .ok_or_else(|| HttpError::precondition_required(request_id.clone(), SETTINGS))?;
    if value == settings_etag(parsed) {
        Ok(parsed)
    } else {
        Err(HttpError::precondition_required(
            request_id.clone(),
            SETTINGS,
        ))
    }
}

pub(crate) fn settings_etag(version: u64) -> String {
    format!("\"ai-settings-v{version}\"")
}

fn settings_response(view: AiSettingsView, request_id: RequestId) -> Result<Response, HttpError> {
    let etag = HeaderValue::from_str(&settings_etag(view.config_version))
        .map_err(|_| HttpError::internal(request_id, SETTINGS))?;
    let mut response = no_store(Json(view).into_response());
    response.headers_mut().insert(ETAG, etag);
    Ok(response)
}

fn no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

pub(crate) fn map_error(error: AiError, request_id: RequestId, path: &str) -> HttpError {
    match error {
        AiError::InvalidInput => HttpError::validation(request_id, path, vec![]),
        AiError::AuthenticationFailed => HttpError::authentication(request_id, path),
        AiError::Forbidden => HttpError::forbidden(request_id, path),
        AiError::ReauthenticationRequired => HttpError::reauthentication_required(request_id, path),
        AiError::NotFound => HttpError::not_found(request_id, path),
        AiError::Disabled => HttpError::conflict(request_id, path),
        AiError::StaleVersion => HttpError::precondition_failed(request_id, path),
        AiError::RateLimited => HttpError::rate_limited(request_id, path),
        AiError::Provider(super::ProviderError::Timeout) => {
            HttpError::operation_timeout(request_id, path)
        }
        AiError::Provider(_) | AiError::Unavailable => {
            HttpError::service_unavailable(request_id, path)
        }
    }
}
