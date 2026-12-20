//! Routes for Project duplication (#5) and read-only share links (#6).

use std::str::FromStr;

use axum::{
    Json,
    body::Body,
    extract::{Extension, Path, Request, State},
    http::{
        HeaderName, HeaderValue, StatusCode,
        header::{CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE, ETAG, LOCATION, RANGE},
    },
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use tokio_util::io::ReaderStream;
use utoipa::ToSchema;

use crate::{
    http::{HttpError, RequestId},
    identity::{BrowserMethod, Timestamp},
    project::{ProjectName, ProjectSlug},
    project_sharing::{
        DuplicateSource, ProjectDuplicateKey, ShareLinkId, ShareLinkScope, ShareLinkToken,
    },
};

use super::super::{
    ProjectDuplicateView, ProjectOriginView, PublishedExampleHttpService, ShareLinkCreateView,
    ShareLinkListView, SharedProjectView,
};
use super::publication_requests::{map_error, parse_id, private_no_store, validation};
use super::{
    BrowserHeaders, DestinationOwnerRequest, IDEMPOTENCY_KEY, PublishedExampleBundleBinary,
    header_values, json_body, parse_destination_owner, parse_owner,
};

pub(crate) const DUPLICATES: &str =
    "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/duplicates";
pub(crate) const ORIGIN: &str =
    "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/origin";
pub(crate) const SHARE_LINKS: &str =
    "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/share-links";
pub(crate) const SHARE_LINK: &str =
    "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/share-links/{link_id}";
pub(crate) const SHARED: &str = "/api/v1/project-share-links/{token}";
pub(crate) const SHARED_CONTENT: &str = "/api/v1/project-share-links/{token}/content";
pub(crate) const SHARED_DUPLICATES: &str = "/api/v1/project-share-links/{token}/duplicates";

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DuplicateRequest {
    destination_owner: DestinationOwnerRequest,
    slug: String,
    name: String,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateShareLinkRequest {
    /// `anyone` or `organization` (Organization Projects only).
    scope: String,
    /// RFC 3339; at least one minute and at most 365 days ahead. `null` never expires.
    expires_at: Option<String>,
}

type ProjectPath = (String, String, String);

#[utoipa::path(
    post, path = DUPLICATES, tag = "project-sharing",
    security(("projectSessionCookie" = [])),
    params(
        ("owner_type" = String, Path), ("owner_id" = String, Path), ("project_id" = String, Path),
        ("Idempotency-Key" = String, Header), ("Origin" = String, Header), ("X-CSRF-Token" = String, Header)
    ),
    request_body(content = DuplicateRequest, content_type = "application/json"),
    responses(
        (status = 201, body = ProjectDuplicateView, headers(("Location" = String), ("Cache-Control" = String))),
        (status = 200, description = "Idempotent replay", body = ProjectDuplicateView, headers(("Location" = String), ("Cache-Control" = String))),
        (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 403, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 404, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 409, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 413, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 415, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 422, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 504, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")
    )
)]
pub(crate) async fn duplicate_project(
    State(service): State<PublishedExampleHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path((owner_type, owner_id, project_id)): Path<ProjectPath>,
    request: Request,
) -> Result<Response, HttpError> {
    let source = DuplicateSource::Project {
        owner: parse_owner(&owner_type, &owner_id, &request_id, DUPLICATES)?,
        project_id: parse_id(&project_id, "projectId", &request_id, DUPLICATES)?,
    };
    duplicate_response(service, source, request_id, request, DUPLICATES).await
}

#[utoipa::path(
    post, path = SHARED_DUPLICATES, tag = "project-sharing",
    security(("projectSessionCookie" = [])),
    params(
        ("token" = String, Path),
        ("Idempotency-Key" = String, Header), ("Origin" = String, Header), ("X-CSRF-Token" = String, Header)
    ),
    request_body(content = DuplicateRequest, content_type = "application/json"),
    responses(
        (status = 201, body = ProjectDuplicateView, headers(("Location" = String), ("Cache-Control" = String))),
        (status = 200, description = "Idempotent replay", body = ProjectDuplicateView, headers(("Location" = String), ("Cache-Control" = String))),
        (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 403, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 404, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 409, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 413, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 415, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 422, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 504, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")
    )
)]
pub(crate) async fn duplicate_shared_project(
    State(service): State<PublishedExampleHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path(raw_token): Path<String>,
    request: Request,
) -> Result<Response, HttpError> {
    let token = parse_token(&raw_token, &request_id, SHARED_DUPLICATES)?;
    duplicate_response(
        service,
        DuplicateSource::ShareLink(token),
        request_id,
        request,
        SHARED_DUPLICATES,
    )
    .await
}

async fn duplicate_response(
    service: PublishedExampleHttpService,
    source: DuplicateSource,
    request_id: RequestId,
    request: Request,
    path: &'static str,
) -> Result<Response, HttpError> {
    let (parts, body) = request.into_parts();
    let browser = BrowserHeaders::read(&parts.headers, &request_id, path)?;
    let idempotency_key = parse_duplicate_key(&parts.headers, &request_id, path)?;
    let input: DuplicateRequest = json_body(&parts.headers, body, &request_id, path).await?;
    let destination_owner = parse_destination_owner(
        &input.destination_owner.owner_type,
        &input.destination_owner.owner_id,
        &request_id,
        path,
    )?;
    let view = service
        .duplicate_project(
            browser.request(BrowserMethod::Post),
            source,
            destination_owner,
            ProjectSlug::new(input.slug).map_err(|_| validation(&request_id, path, "slug"))?,
            ProjectName::new(input.name).map_err(|_| validation(&request_id, path, "name"))?,
            idempotency_key,
            request_id.as_str(),
        )
        .await
        .map_err(|error| map_error(error, request_id.clone(), path))?;
    let status = if view.idempotent_retry {
        StatusCode::OK
    } else {
        StatusCode::CREATED
    };
    let owner_segment = match view.project.owner_type {
        "user" => "users",
        "organization" => "organizations",
        _ => return Err(HttpError::internal(request_id, path)),
    };
    let location = format!(
        "/api/v1/workspaces/{owner_segment}/{}/projects/{}",
        view.project.owner_id, view.project.id
    );
    let mut response = (status, Json(view)).into_response();
    response.headers_mut().insert(
        LOCATION,
        HeaderValue::from_str(&location)
            .map_err(|_| HttpError::internal(request_id.clone(), path))?,
    );
    Ok(private_no_store(response))
}

#[utoipa::path(
    get, path = ORIGIN, tag = "project-sharing",
    security(("projectSessionCookie" = [])),
    params(("owner_type" = String, Path), ("owner_id" = String, Path), ("project_id" = String, Path)),
    responses(
        (status = 200, body = ProjectOriginView, headers(("Cache-Control" = String))),
        (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 404, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 422, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")
    )
)]
pub(crate) async fn get_project_origin(
    State(service): State<PublishedExampleHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path((owner_type, owner_id, project_id)): Path<ProjectPath>,
    request: Request,
) -> Result<Response, HttpError> {
    let browser = BrowserHeaders::read(request.headers(), &request_id, ORIGIN)?;
    let view = service
        .project_origin(
            browser.request(BrowserMethod::Get),
            parse_owner(&owner_type, &owner_id, &request_id, ORIGIN)?,
            parse_id(&project_id, "projectId", &request_id, ORIGIN)?,
        )
        .await
        .map_err(|error| map_error(error, request_id, ORIGIN))?;
    Ok(private_no_store(Json(view).into_response()))
}

#[utoipa::path(
    get, path = SHARE_LINKS, tag = "project-sharing",
    security(("projectSessionCookie" = [])),
    params(("owner_type" = String, Path), ("owner_id" = String, Path), ("project_id" = String, Path)),
    responses(
        (status = 200, body = ShareLinkListView, headers(("Cache-Control" = String))),
        (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 403, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 404, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 422, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")
    )
)]
pub(crate) async fn list_share_links(
    State(service): State<PublishedExampleHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path((owner_type, owner_id, project_id)): Path<ProjectPath>,
    request: Request,
) -> Result<Response, HttpError> {
    let browser = BrowserHeaders::read(request.headers(), &request_id, SHARE_LINKS)?;
    let view = service
        .list_share_links(
            browser.request(BrowserMethod::Get),
            parse_owner(&owner_type, &owner_id, &request_id, SHARE_LINKS)?,
            parse_id(&project_id, "projectId", &request_id, SHARE_LINKS)?,
        )
        .await
        .map_err(|error| map_error(error, request_id, SHARE_LINKS))?;
    Ok(private_no_store(Json(view).into_response()))
}

#[utoipa::path(
    post, path = SHARE_LINKS, tag = "project-sharing",
    security(("projectSessionCookie" = [])),
    params(
        ("owner_type" = String, Path), ("owner_id" = String, Path), ("project_id" = String, Path),
        ("Origin" = String, Header), ("X-CSRF-Token" = String, Header)
    ),
    request_body(content = CreateShareLinkRequest, content_type = "application/json"),
    responses(
        (status = 201, description = "The token is returned only once", body = ShareLinkCreateView, headers(("Cache-Control" = String))),
        (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 403, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 404, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 409, description = "Too many active links", body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 413, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 415, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 422, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")
    )
)]
pub(crate) async fn create_share_link(
    State(service): State<PublishedExampleHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path((owner_type, owner_id, project_id)): Path<ProjectPath>,
    request: Request,
) -> Result<Response, HttpError> {
    let (parts, body) = request.into_parts();
    let browser = BrowserHeaders::read(&parts.headers, &request_id, SHARE_LINKS)?;
    let input: CreateShareLinkRequest =
        json_body(&parts.headers, body, &request_id, SHARE_LINKS).await?;
    let scope = ShareLinkScope::parse(&input.scope)
        .map_err(|_| validation(&request_id, SHARE_LINKS, "scope"))?;
    let expires_at = input
        .expires_at
        .map(|value| Timestamp::from_str(&value))
        .transpose()
        .map_err(|_| validation(&request_id, SHARE_LINKS, "expiresAt"))?;
    let view = service
        .create_share_link(
            browser.request(BrowserMethod::Post),
            parse_owner(&owner_type, &owner_id, &request_id, SHARE_LINKS)?,
            parse_id(&project_id, "projectId", &request_id, SHARE_LINKS)?,
            scope,
            expires_at,
            request_id.as_str(),
        )
        .await
        .map_err(|error| map_error(error, request_id, SHARE_LINKS))?;
    Ok(private_no_store(
        (StatusCode::CREATED, Json(view)).into_response(),
    ))
}

#[utoipa::path(
    delete, path = SHARE_LINK, tag = "project-sharing",
    security(("projectSessionCookie" = [])),
    params(
        ("owner_type" = String, Path), ("owner_id" = String, Path), ("project_id" = String, Path),
        ("link_id" = String, Path), ("Origin" = String, Header), ("X-CSRF-Token" = String, Header)
    ),
    responses(
        (status = 204, description = "Revoked, effective for the next request through the link"),
        (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 403, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 404, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 422, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")
    )
)]
pub(crate) async fn revoke_share_link(
    State(service): State<PublishedExampleHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path((owner_type, owner_id, project_id, link_id)): Path<(String, String, String, String)>,
    request: Request,
) -> Result<Response, HttpError> {
    let browser = BrowserHeaders::read(request.headers(), &request_id, SHARE_LINK)?;
    let link_id = ShareLinkId::from_str(&link_id)
        .map_err(|_| validation(&request_id, SHARE_LINK, "linkId"))?;
    service
        .revoke_share_link(
            browser.request(BrowserMethod::Delete),
            parse_owner(&owner_type, &owner_id, &request_id, SHARE_LINK)?,
            parse_id(&project_id, "projectId", &request_id, SHARE_LINK)?,
            link_id,
            request_id.as_str(),
        )
        .await
        .map_err(|error| map_error(error, request_id, SHARE_LINK))?;
    Ok(private_no_store(StatusCode::NO_CONTENT.into_response()))
}

#[utoipa::path(
    get, path = SHARED, tag = "project-sharing",
    security((), ("projectSessionCookie" = [])),
    params(("token" = String, Path)),
    responses(
        (status = 200, body = SharedProjectView, headers(("Cache-Control" = String))),
        (status = 401, description = "Organization-only link opened without a session", body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 404, description = "Unknown, revoked or expired link, or not a member", body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")
    )
)]
pub(crate) async fn get_shared_project(
    State(service): State<PublishedExampleHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path(raw_token): Path<String>,
    request: Request,
) -> Result<Response, HttpError> {
    let token = parse_token(&raw_token, &request_id, SHARED)?;
    let browser = BrowserHeaders::read(request.headers(), &request_id, SHARED)?;
    let view = service
        .resolve_share_link(browser.request(BrowserMethod::Get), &token)
        .await
        .map_err(|error| map_error(error, request_id, SHARED))?;
    Ok(private_no_store(Json(view).into_response()))
}

#[utoipa::path(
    get, path = SHARED_CONTENT, tag = "project-sharing",
    security((), ("projectSessionCookie" = [])),
    params(("token" = String, Path)),
    responses(
        (status = 200, body = inline(PublishedExampleBundleBinary), content_type = "application/vnd.nuriteo.published-project-bundle", headers(("ETag" = String), ("Content-Length" = u64), ("Cache-Control" = String))),
        (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 404, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 416, description = "Byte ranges are deliberately unsupported for Project Bundles", body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 500, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 504, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")
    )
)]
pub(crate) async fn download_shared_content(
    State(service): State<PublishedExampleHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path(raw_token): Path<String>,
    request: Request,
) -> Result<Response, HttpError> {
    let token = parse_token(&raw_token, &request_id, SHARED_CONTENT)?;
    if request.headers().contains_key(RANGE) {
        return Err(HttpError::range_not_satisfiable(request_id, SHARED_CONTENT));
    }
    let browser = BrowserHeaders::read(request.headers(), &request_id, SHARED_CONTENT)?;
    let download = service
        .download_shared_content(browser.request(BrowserMethod::Get), &token)
        .await
        .map_err(|error| map_error(error, request_id.clone(), SHARED_CONTENT))?;
    let (descriptor, reader) = download.into_parts();
    let mut response = Response::new(Body::from_stream(ReaderStream::new(reader)));
    let headers = response.headers_mut();
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/vnd.nuriteo.published-project-bundle"),
    );
    headers.insert(
        CONTENT_LENGTH,
        HeaderValue::from_str(&descriptor.physical_bytes().to_string())
            .map_err(|_| HttpError::internal(request_id.clone(), SHARED_CONTENT))?,
    );
    headers.insert(
        ETAG,
        HeaderValue::from_str(&descriptor.etag())
            .map_err(|_| HttpError::internal(request_id.clone(), SHARED_CONTENT))?,
    );
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        axum::http::header::CONTENT_DISPOSITION,
        HeaderValue::from_static("attachment; filename=\"nuriteo-shared-project.tar\""),
    );
    headers.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        HeaderName::from_static("cross-origin-resource-policy"),
        HeaderValue::from_static("same-origin"),
    );
    Ok(response)
}

/// Malformed tokens are indistinguishable from unknown ones.
fn parse_token(raw: &str, request_id: &RequestId, path: &str) -> Result<ShareLinkToken, HttpError> {
    ShareLinkToken::from_str(raw).map_err(|_| HttpError::not_found(request_id.clone(), path))
}

fn parse_duplicate_key(
    headers: &axum::http::HeaderMap,
    request_id: &RequestId,
    path: &str,
) -> Result<ProjectDuplicateKey, HttpError> {
    let values = header_values(headers, &IDEMPOTENCY_KEY, request_id, path)?;
    let [value] = values.as_slice() else {
        return Err(validation(request_id, path, "Idempotency-Key"));
    };
    ProjectDuplicateKey::new((*value).to_owned())
        .map_err(|_| validation(request_id, path, "Idempotency-Key"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn malformed_tokens_are_not_found_and_duplicates_need_one_key() {
        let request_id = RequestId::generate();
        assert!(parse_token("nrt_share_short", &request_id, SHARED).is_err());
        assert!(
            parse_token(
                "nrt_share_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
                &request_id,
                SHARED
            )
            .is_ok()
        );
        let mut headers = axum::http::HeaderMap::new();
        assert!(parse_duplicate_key(&headers, &request_id, DUPLICATES).is_err());
        headers.insert(&IDEMPOTENCY_KEY, HeaderValue::from_static("duplicate-01"));
        assert_eq!(
            parse_duplicate_key(&headers, &request_id, DUPLICATES)
                .unwrap()
                .as_str(),
            "duplicate-01"
        );
        headers.append(&IDEMPOTENCY_KEY, HeaderValue::from_static("duplicate-02"));
        assert!(parse_duplicate_key(&headers, &request_id, DUPLICATES).is_err());
    }

    #[test]
    fn shared_projection_exposes_no_internal_identifiers() {
        let schema = serde_json::to_value(utoipa::openapi::schema::Schema::from(
            <SharedProjectView as utoipa::PartialSchema>::schema(),
        ))
        .unwrap();
        let serialized = schema.to_string();
        for forbidden in ["projectId", "ownerId", "storageScopeId", "linkId", "token"] {
            assert!(!serialized.contains(forbidden), "{forbidden}");
        }
    }
}
