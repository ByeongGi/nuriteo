//! Routes for a project's environment variables and secrets.

use axum::Json;
use axum::body::{Body, to_bytes};
use axum::extract::{Extension, Path, Request, State};
use axum::http::header::CONTENT_TYPE;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use utoipa::ToSchema;

use crate::http::{FieldViolation, HttpError, RequestId};
use crate::identity::BrowserMethod;
use crate::project::environment::{
    EnvironmentNameError, EnvironmentValueError, EnvironmentVariableKind, EnvironmentVariableName,
    EnvironmentVariableValue, MAX_ENVIRONMENT_VARIABLES,
};

use super::super::http_service::{
    EnvironmentVariableKindView, EnvironmentWrite, ProjectEnvironmentView, ProjectHttpService,
    RuntimeEnvironmentView,
};
use super::{BrowserHeaders, map_error, parse_owner, parse_project_id, private_no_store};

pub(crate) const ENVIRONMENT: &str =
    "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/environment";

pub(crate) const ENVIRONMENT_VARIABLES: &str =
    "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/environment/variables";

pub(crate) const ENVIRONMENT_VARIABLE: &str =
    "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/environment/variables/{name}";

pub(crate) const ENVIRONMENT_IMPORT: &str =
    "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/environment/import";

pub(crate) const RUNTIME_ENVIRONMENT: &str =
    "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/runtime-environment";

/// One variable's JSON, with room for a 32 KiB value escaped.
const MAX_VARIABLE_BODY: usize = 200 * 1024;

/// A whole `.env` import.
const MAX_IMPORT_BODY: usize = 512 * 1024;

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WriteEnvironmentVariableRequest {
    name: String,
    kind: EnvironmentVariableKindView,
    /// Write-only: a secret's value is never returned once stored.
    value: String,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ImportEnvironmentEntry {
    name: String,
    value: String,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ImportEnvironmentRequest {
    /// How every imported entry is stored.
    kind: EnvironmentVariableKindView,
    /// Replace variables the project already has; otherwise they are kept.
    overwrite: bool,
    items: Vec<ImportEnvironmentEntry>,
}

#[utoipa::path(get, path = ENVIRONMENT, tag = "project-environment",
    security(("projectSessionCookie" = [])),
    params(("owner_type" = String, Path), ("owner_id" = String, Path), ("project_id" = String, Path)),
    responses((status = 200, description = "Variables by name. Plain values only for writers and admins; secret values never.", body = ProjectEnvironmentView, headers(("Cache-Control" = String))),
      (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 404, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 504, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")))]
pub(crate) async fn get_environment(
    State(service): State<ProjectHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path((owner_type, owner_id, project_id)): Path<(String, String, String)>,
    request: Request,
) -> Result<Response, HttpError> {
    let browser = BrowserHeaders::read(request.headers(), &request_id, ENVIRONMENT)?;
    let view = service
        .environment(
            browser.request(BrowserMethod::Get),
            parse_owner(&owner_type, &owner_id, &request_id, ENVIRONMENT)?,
            parse_project_id(&project_id, &request_id, ENVIRONMENT)?,
        )
        .await
        .map_err(|error| map_error(error, request_id, ENVIRONMENT))?;
    Ok(private_no_store(Json(view).into_response()))
}

#[utoipa::path(post, path = ENVIRONMENT_VARIABLES, tag = "project-environment",
    security(("projectSessionCookie" = [])),
    params(("owner_type" = String, Path), ("owner_id" = String, Path), ("project_id" = String, Path),
      ("Origin" = String, Header), ("X-CSRF-Token" = String, Header)),
    request_body(content = WriteEnvironmentVariableRequest, content_type = "application/json"),
    responses((status = 200, description = "The variable was created or replaced; the list after the write.", body = ProjectEnvironmentView, headers(("Cache-Control" = String))),
      (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 403, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 404, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 409, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 413, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 415, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 422, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 504, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")))]
pub(crate) async fn write_environment_variable(
    State(service): State<ProjectHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path((owner_type, owner_id, project_id)): Path<(String, String, String)>,
    request: Request,
) -> Result<Response, HttpError> {
    let path = ENVIRONMENT_VARIABLES;
    let (parts, body) = request.into_parts();
    let browser = BrowserHeaders::read(&parts.headers, &request_id, path)?;
    let input: WriteEnvironmentVariableRequest =
        bounded_json(&parts.headers, body, MAX_VARIABLE_BODY, &request_id, path).await?;
    let entry = validated(input.name, input.kind.into(), input.value, "")
        .map_err(|violations| HttpError::validation(request_id.clone(), path, violations))?;
    let view = service
        .write_environment(
            browser.request(BrowserMethod::Post),
            parse_owner(&owner_type, &owner_id, &request_id, path)?,
            parse_project_id(&project_id, &request_id, path)?,
            vec![entry],
            true,
            request_id.as_str(),
        )
        .await
        .map_err(|error| map_error(error, request_id, path))?;
    Ok(private_no_store(Json(view).into_response()))
}

#[utoipa::path(post, path = ENVIRONMENT_IMPORT, tag = "project-environment",
    security(("projectSessionCookie" = [])),
    params(("owner_type" = String, Path), ("owner_id" = String, Path), ("project_id" = String, Path),
      ("Origin" = String, Header), ("X-CSRF-Token" = String, Header)),
    request_body(content = ImportEnvironmentRequest, content_type = "application/json"),
    responses((status = 200, description = "Every entry was written, or none was; the list after the import.", body = ProjectEnvironmentView, headers(("Cache-Control" = String))),
      (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 403, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 404, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 409, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 413, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 415, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 422, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 504, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")))]
pub(crate) async fn import_environment(
    State(service): State<ProjectHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path((owner_type, owner_id, project_id)): Path<(String, String, String)>,
    request: Request,
) -> Result<Response, HttpError> {
    let path = ENVIRONMENT_IMPORT;
    let (parts, body) = request.into_parts();
    let browser = BrowserHeaders::read(&parts.headers, &request_id, path)?;
    let input: ImportEnvironmentRequest =
        bounded_json(&parts.headers, body, MAX_IMPORT_BODY, &request_id, path).await?;
    if input.items.is_empty() || input.items.len() > MAX_ENVIRONMENT_VARIABLES {
        return Err(HttpError::validation(
            request_id,
            path,
            [FieldViolation::new(
                "items",
                "INVALID",
                "Import between one and the project's variable limit at once.",
            )],
        ));
    }
    let kind: EnvironmentVariableKind = input.kind.into();
    let mut entries = Vec::with_capacity(input.items.len());
    let mut violations = Vec::new();
    for (index, item) in input.items.into_iter().enumerate() {
        let prefix = format!("items[{index}].");
        if entries
            .iter()
            .any(|entry: &EnvironmentWrite| entry.name.as_str() == item.name)
        {
            violations.push(FieldViolation::new(
                format!("{prefix}name"),
                "DUPLICATE",
                "The name appears more than once.",
            ));
            continue;
        }
        match validated(item.name, kind, item.value, &prefix) {
            Ok(entry) => entries.push(entry),
            Err(found) => violations.extend(found),
        }
    }
    if !violations.is_empty() {
        return Err(HttpError::validation(request_id, path, violations));
    }
    let view = service
        .write_environment(
            browser.request(BrowserMethod::Post),
            parse_owner(&owner_type, &owner_id, &request_id, path)?,
            parse_project_id(&project_id, &request_id, path)?,
            entries,
            input.overwrite,
            request_id.as_str(),
        )
        .await
        .map_err(|error| map_error(error, request_id, path))?;
    Ok(private_no_store(Json(view).into_response()))
}

#[utoipa::path(delete, path = ENVIRONMENT_VARIABLE, tag = "project-environment",
    security(("projectSessionCookie" = [])),
    params(("owner_type" = String, Path), ("owner_id" = String, Path), ("project_id" = String, Path),
      ("name" = String, Path), ("Origin" = String, Header), ("X-CSRF-Token" = String, Header)),
    responses((status = 204, description = "The variable was deleted."),
      (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 403, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 404, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 409, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 422, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 504, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")))]
pub(crate) async fn delete_environment_variable(
    State(service): State<ProjectHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path((owner_type, owner_id, project_id, name)): Path<(String, String, String, String)>,
    request: Request,
) -> Result<Response, HttpError> {
    let path = ENVIRONMENT_VARIABLE;
    let browser = BrowserHeaders::read(request.headers(), &request_id, path)?;
    // A reserved name is never stored, so it is simply not found; only a
    // malformed name is a validation error.
    let name = match EnvironmentVariableName::new(name) {
        Ok(name) => name,
        Err(EnvironmentNameError::Reserved) => {
            return Err(HttpError::not_found(request_id, path));
        }
        Err(EnvironmentNameError::Invalid) => {
            return Err(HttpError::validation(
                request_id,
                path,
                [FieldViolation::new(
                    "name",
                    "INVALID",
                    "The name is invalid.",
                )],
            ));
        }
    };
    service
        .delete_environment_variable(
            browser.request(BrowserMethod::Delete),
            parse_owner(&owner_type, &owner_id, &request_id, path)?,
            parse_project_id(&project_id, &request_id, path)?,
            name,
            request_id.as_str(),
        )
        .await
        .map_err(|error| map_error(error, request_id, path))?;
    Ok(private_no_store(StatusCode::NO_CONTENT.into_response()))
}

#[utoipa::path(get, path = RUNTIME_ENVIRONMENT, tag = "project-environment",
    security(("projectSessionCookie" = [])),
    params(("owner_type" = String, Path), ("owner_id" = String, Path), ("project_id" = String, Path)),
    responses((status = 200, description = "Every variable with its value, secrets included, for the processes the caller's Studio starts. Writers and admins only.", body = RuntimeEnvironmentView, headers(("Cache-Control" = String))),
      (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 403, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 404, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
      (status = 504, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")))]
pub(crate) async fn get_runtime_environment(
    State(service): State<ProjectHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path((owner_type, owner_id, project_id)): Path<(String, String, String)>,
    request: Request,
) -> Result<Response, HttpError> {
    let path = RUNTIME_ENVIRONMENT;
    let browser = BrowserHeaders::read(request.headers(), &request_id, path)?;
    let view: RuntimeEnvironmentView = service
        .runtime_environment(
            browser.request(BrowserMethod::Get),
            parse_owner(&owner_type, &owner_id, &request_id, path)?,
            parse_project_id(&project_id, &request_id, path)?,
        )
        .await
        .map_err(|error| map_error(error, request_id, path))?;
    Ok(private_no_store(Json(view).into_response()))
}

fn validated(
    name: String,
    kind: EnvironmentVariableKind,
    value: String,
    prefix: &str,
) -> Result<EnvironmentWrite, Vec<FieldViolation>> {
    let mut violations = Vec::new();
    let name = EnvironmentVariableName::new(name)
        .map_err(|error| {
            violations.push(match error {
                EnvironmentNameError::Invalid => FieldViolation::new(
                    format!("{prefix}name"),
                    "INVALID",
                    "Use letters, digits and _, not starting with a digit.",
                ),
                EnvironmentNameError::Reserved => FieldViolation::new(
                    format!("{prefix}name"),
                    "RESERVED",
                    "The Studio runtime sets this name itself.",
                ),
            });
        })
        .ok();
    let value = EnvironmentVariableValue::new(value, kind)
        .map_err(|error| {
            violations.push(match error {
                EnvironmentValueError::TooLarge => FieldViolation::new(
                    format!("{prefix}value"),
                    "TOO_LARGE",
                    "The value is too large.",
                ),
                EnvironmentValueError::Invalid => FieldViolation::new(
                    format!("{prefix}value"),
                    "INVALID",
                    "The value cannot hold a NUL character.",
                ),
                EnvironmentValueError::Empty => FieldViolation::new(
                    format!("{prefix}value"),
                    "REQUIRED",
                    "A secret needs a value.",
                ),
            });
        })
        .ok();
    match (name, value) {
        (Some(name), Some(value)) => Ok(EnvironmentWrite { name, kind, value }),
        _ => Err(violations),
    }
}

async fn bounded_json<T: DeserializeOwned>(
    headers: &HeaderMap,
    body: Body,
    limit: usize,
    request_id: &RequestId,
    path: &str,
) -> Result<T, HttpError> {
    let content_types: Vec<_> = headers.get_all(CONTENT_TYPE).iter().collect();
    if content_types.len() != 1
        || content_types[0]
            .to_str()
            .ok()
            .and_then(|value| value.split(';').next())
            .map(str::trim)
            != Some("application/json")
    {
        return Err(HttpError::unsupported_media_type(request_id.clone(), path));
    }
    let bytes = to_bytes(body, limit)
        .await
        .map_err(|_| HttpError::payload_too_large(request_id.clone(), path))?;
    serde_json::from_slice(&bytes).map_err(|_| {
        HttpError::validation(
            request_id.clone(),
            path,
            [FieldViolation::new(
                "body",
                "INVALID",
                "The value is invalid.",
            )],
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validation_names_every_bad_field_without_echoing_values() {
        let violations = validated(
            "PATH".into(),
            EnvironmentVariableKind::Secret,
            String::new(),
            "items[2].",
        )
        .unwrap_err();
        let rendered = format!("{violations:?}");
        assert!(rendered.contains("items[2].name"));
        assert!(rendered.contains("RESERVED"));
        assert!(rendered.contains("items[2].value"));
        assert!(rendered.contains("REQUIRED"));
        let ok = validated(
            "API_TOKEN".into(),
            EnvironmentVariableKind::Secret,
            "hunter2".into(),
            "",
        )
        .unwrap();
        assert!(!format!("{ok:?}").contains("hunter2"));
    }
}
