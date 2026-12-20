//! HTTP boundary for site deployments, deploy credentials and site files.

use std::{fmt, str::FromStr, sync::Arc};

use axum::{
    Json,
    body::{Body, to_bytes},
    extract::{DefaultBodyLimit, Extension, Path, Query, Request, State},
    http::{
        HeaderMap, HeaderName, HeaderValue, StatusCode,
        header::{CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE, COOKIE, ETAG, IF_NONE_MATCH},
    },
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use url::Url;
use utoipa::ToSchema;
use utoipa_axum::{router::OpenApiRouter, routes};
use uuid::Uuid;

use crate::{
    audit::AuditEventId,
    database::DatabasePool,
    http::{FieldViolation, HttpError, RequestId},
    identity::{
        BrowserCookieBoundary, BrowserCookieError, BrowserMethod, BrowserRequestHeaders,
        SessionPolicy, SessionService, SessionServiceError, UserId,
    },
    integration::SecretValue,
    organization::OrganizationId,
    project::{ProjectAuditContext, ProjectId, ProjectOwner},
};

use super::{
    CreateDeployment, DeployCredential, DeployProvider, DeploymentFileInput, DeploymentTarget,
    ProjectRef, ProjectSite, SiteDeployment, SiteDeploymentError, SiteDeploymentService,
    SiteSettings, providers::hex,
};

pub(crate) const SITE: &str =
    "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/site";
pub(crate) const DEPLOYMENTS: &str =
    "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/deployments";
pub(crate) const DEPLOYMENT: &str =
    "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/deployments/{deployment_id}";
pub(crate) const DEPLOYMENT_FILE: &str = "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/deployments/{deployment_id}/files/{sha256}";
pub(crate) const DEPLOYMENT_FINALIZE: &str = "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/deployments/{deployment_id}/finalize";
pub(crate) const DEPLOYMENT_PROMOTE: &str = "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/deployments/{deployment_id}/promote";
pub(crate) const CREDENTIALS: &str = "/api/v1/me/deploy-credentials";
pub(crate) const CREDENTIAL: &str = "/api/v1/me/deploy-credentials/{provider}";
pub(crate) const SITE_FILE: &str = "/api/v1/site-files/{label}";

const MAX_JSON_BODY: usize = 1024 * 1024;
const MAX_TOKEN_BYTES: usize = 4096;
const ROUTER_BODY_LIMIT: usize = 11 * 1024 * 1024;
const ORIGIN: HeaderName = HeaderName::from_static("origin");
const CSRF: HeaderName = HeaderName::from_static("x-csrf-token");

/// Headers every site response carries, whatever its status. Sites run on
/// their own registrable domain; these keep a hostile build from being
/// sniffed, framed by other origins or leaking referrers.
pub const SITE_RESPONSE_HEADERS: [(&str, &str); 5] = [
    ("x-content-type-options", "nosniff"),
    ("referrer-policy", "strict-origin-when-cross-origin"),
    ("cross-origin-opener-policy", "same-origin"),
    ("content-security-policy", "frame-ancestors 'self'"),
    ("x-frame-options", "SAMEORIGIN"),
];

#[derive(Clone)]
pub struct SiteDeploymentHttpService {
    runtime: Option<Arc<Runtime>>,
}

struct Runtime {
    pool: DatabasePool,
    cookies: BrowserCookieBoundary,
    sessions: SessionService,
    service: SiteDeploymentService,
}

impl fmt::Debug for SiteDeploymentHttpService {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SiteDeploymentHttpService")
            .field("configured", &self.runtime.is_some())
            .finish()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SiteDeploymentHttpError {
    AuthenticationFailed,
    Forbidden,
    Unavailable,
    Domain(SiteDeploymentError),
}

impl SiteDeploymentHttpService {
    #[must_use]
    pub const fn unconfigured() -> Self {
        Self { runtime: None }
    }

    pub fn production(
        pool: DatabasePool,
        external_url: &Url,
        session_policy: SessionPolicy,
        service: SiteDeploymentService,
    ) -> Result<Self, SiteDeploymentHttpError> {
        let cookies = BrowserCookieBoundary::new(external_url)
            .map_err(|_| SiteDeploymentHttpError::Unavailable)?;
        Ok(Self {
            runtime: Some(Arc::new(Runtime {
                sessions: SessionService::new(pool.clone(), session_policy),
                pool,
                cookies,
                service,
            })),
        })
    }

    fn runtime(&self) -> Result<&Runtime, SiteDeploymentHttpError> {
        self.runtime
            .as_deref()
            .ok_or(SiteDeploymentHttpError::Unavailable)
    }
}

struct Identity {
    user_id: UserId,
    display_name: String,
}

impl Identity {
    fn audit(&self, correlation_id: &str) -> ProjectAuditContext {
        ProjectAuditContext::new(
            AuditEventId::new(),
            self.user_id,
            Some(self.display_name.clone()),
            correlation_id.to_owned(),
            None,
        )
    }
}

impl Runtime {
    async fn authenticate(
        &self,
        request: BrowserRequestHeaders<'_>,
    ) -> Result<Identity, SiteDeploymentHttpError> {
        let token = self
            .cookies
            .validate(request)
            .map_err(|error| match error {
                BrowserCookieError::MissingSessionCookie
                | BrowserCookieError::InvalidSessionCookie => {
                    SiteDeploymentHttpError::AuthenticationFailed
                }
                _ => SiteDeploymentHttpError::Forbidden,
            })?
            .into_session_token();
        let fields = self
            .sessions
            .authenticate(&token)
            .await
            .map_err(|error| match error {
                SessionServiceError::InvalidToken | SessionServiceError::UserUnavailable => {
                    SiteDeploymentHttpError::AuthenticationFailed
                }
                _ => SiteDeploymentHttpError::Unavailable,
            })?
            .into_fields();
        let actor: Option<(bool, String)> =
            sqlx::query_as("SELECT status='active',display_name FROM users WHERE id=$1::uuid")
                .bind(fields.user_id.to_string())
                .fetch_optional(
                    &mut *self
                        .pool
                        .acquire()
                        .await
                        .map_err(|_| SiteDeploymentHttpError::Unavailable)?,
                )
                .await
                .map_err(|_| SiteDeploymentHttpError::Unavailable)?;
        let Some((true, display_name)) = actor else {
            return Err(SiteDeploymentHttpError::AuthenticationFailed);
        };
        Ok(Identity {
            user_id: fields.user_id,
            display_name,
        })
    }
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SiteLimitsView {
    pub max_files: u32,
    pub max_file_bytes: u64,
    pub max_total_bytes: u64,
    pub max_deployments: i64,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSiteView {
    /// Whether this instance hosts sites (`NURITEO_SITES_BASE_URL`).
    pub hosting_available: bool,
    /// The site origin; `null` when hosting is unavailable.
    pub url: Option<String>,
    pub output_directory: String,
    pub build_command: Option<String>,
    pub spa_fallback: bool,
    pub current_deployment_id: Option<String>,
    pub limits: SiteLimitsView,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SiteDeploymentView {
    pub id: String,
    /// `nuriteo`, `netlify` or `vercel`.
    pub target: &'static str,
    /// `uploading`, `publishing`, `ready` or `failed`.
    pub state: &'static str,
    pub spa_fallback: bool,
    pub file_count: u32,
    pub total_bytes: u64,
    pub created_at: String,
    pub ready_at: Option<String>,
    pub created_by_display_name: Option<String>,
    pub url: Option<String>,
    pub is_current: bool,
    pub failure_code: Option<String>,
}

#[derive(Serialize, ToSchema)]
pub struct SiteDeploymentListView {
    pub items: Vec<SiteDeploymentView>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SiteDeploymentCreateView {
    pub deployment: SiteDeploymentView,
    /// Hex SHA-256 of every distinct content to upload.
    pub upload_sha256: Vec<String>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeployCredentialView {
    /// `netlify` or `vercel`.
    pub provider: &'static str,
    pub account_name: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Serialize, ToSchema)]
pub struct DeployCredentialListView {
    pub items: Vec<DeployCredentialView>,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct UpdateSiteRequest {
    output_directory: String,
    build_command: Option<String>,
    spa_fallback: bool,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DeploymentFileRequest {
    path: String,
    size: u64,
    /// Lowercase hex SHA-256.
    sha256: String,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateDeploymentRequest {
    /// `nuriteo`, `netlify` or `vercel`.
    target: String,
    spa_fallback: bool,
    files: Vec<DeploymentFileRequest>,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FinalizeDeploymentRequest {
    /// Make a Nuriteo deployment current once ready.
    promote: bool,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct PutCredentialRequest {
    token: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SiteFileQuery {
    path: String,
}

struct BinaryBody;

impl utoipa::PartialSchema for BinaryBody {
    fn schema() -> utoipa::openapi::RefOr<utoipa::openapi::schema::Schema> {
        use utoipa::openapi::schema::{KnownFormat, ObjectBuilder, Schema, SchemaFormat, Type};
        utoipa::openapi::RefOr::T(Schema::Object(
            ObjectBuilder::new()
                .schema_type(Type::String)
                .format(Some(SchemaFormat::KnownFormat(KnownFormat::Binary)))
                .build(),
        ))
    }
}

impl ToSchema for BinaryBody {}

pub fn openapi_router(
    document: utoipa::openapi::OpenApi,
) -> OpenApiRouter<SiteDeploymentHttpService> {
    OpenApiRouter::with_openapi(document)
        .routes(routes!(get_site, update_site))
        .routes(routes!(list_deployments, create_deployment))
        .routes(routes!(delete_deployment))
        .routes(routes!(upload_deployment_file))
        .routes(routes!(finalize_deployment))
        .routes(routes!(promote_deployment))
        .routes(routes!(list_credentials))
        .routes(routes!(put_credential, delete_credential))
        .routes(routes!(get_site_file))
        .layer(DefaultBodyLimit::max(ROUTER_BODY_LIMIT))
}

type ProjectPath = (String, String, String);
type DeploymentPath = (String, String, String, String);

#[utoipa::path(
    get, path = SITE, tag = "site-deployments",
    security(("projectSessionCookie" = [])),
    params(("owner_type" = String, Path), ("owner_id" = String, Path), ("project_id" = String, Path)),
    responses(
        (status = 200, body = ProjectSiteView, headers(("Cache-Control" = String))),
        (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 404, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 422, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")
    )
)]
pub(crate) async fn get_site(
    State(http): State<SiteDeploymentHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path(path): Path<ProjectPath>,
    headers: HeaderMap,
) -> Result<Response, HttpError> {
    let project = parse_project(path, &request_id, SITE)?;
    let browser = BrowserHeaders::read(&headers, &request_id, SITE)?;
    let fail = |error| map_error(error, request_id.clone(), SITE);
    let runtime = http.runtime().map_err(fail)?;
    let identity = runtime
        .authenticate(browser.request(BrowserMethod::Get))
        .await
        .map_err(fail)?;
    let site = runtime
        .service
        .site(identity.user_id, &project)
        .await
        .map_err(|error| fail(SiteDeploymentHttpError::Domain(error)))?;
    Ok(no_store(
        Json(site_view(&runtime.service, site)).into_response(),
    ))
}

#[utoipa::path(
    put, path = SITE, tag = "site-deployments",
    security(("projectSessionCookie" = [])),
    params(
        ("owner_type" = String, Path), ("owner_id" = String, Path), ("project_id" = String, Path),
        ("Origin" = String, Header), ("X-CSRF-Token" = String, Header)
    ),
    request_body(content = UpdateSiteRequest, content_type = "application/json"),
    responses(
        (status = 200, body = ProjectSiteView, headers(("Cache-Control" = String))),
        (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 403, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 404, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 409, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 413, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 415, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 422, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")
    )
)]
pub(crate) async fn update_site(
    State(http): State<SiteDeploymentHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path(path): Path<ProjectPath>,
    request: Request,
) -> Result<Response, HttpError> {
    let project = parse_project(path, &request_id, SITE)?;
    let (parts, body) = request.into_parts();
    let browser = BrowserHeaders::read(&parts.headers, &request_id, SITE)?;
    let input: UpdateSiteRequest = json_body(&parts.headers, body, &request_id, SITE).await?;
    let fail = |error| map_error(error, request_id.clone(), SITE);
    let runtime = http.runtime().map_err(fail)?;
    let identity = runtime
        .authenticate(browser.request(BrowserMethod::Put))
        .await
        .map_err(fail)?;
    let site = runtime
        .service
        .update_site(
            &identity.audit(request_id.as_str()),
            &project,
            SiteSettings {
                output_directory: input.output_directory,
                build_command: input.build_command,
                spa_fallback: input.spa_fallback,
            },
        )
        .await
        .map_err(|error| fail(SiteDeploymentHttpError::Domain(error)))?;
    Ok(no_store(
        Json(site_view(&runtime.service, site)).into_response(),
    ))
}

#[utoipa::path(
    get, path = DEPLOYMENTS, tag = "site-deployments",
    security(("projectSessionCookie" = [])),
    params(("owner_type" = String, Path), ("owner_id" = String, Path), ("project_id" = String, Path)),
    responses(
        (status = 200, body = SiteDeploymentListView, headers(("Cache-Control" = String))),
        (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 404, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 422, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")
    )
)]
pub(crate) async fn list_deployments(
    State(http): State<SiteDeploymentHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path(path): Path<ProjectPath>,
    headers: HeaderMap,
) -> Result<Response, HttpError> {
    let project = parse_project(path, &request_id, DEPLOYMENTS)?;
    let browser = BrowserHeaders::read(&headers, &request_id, DEPLOYMENTS)?;
    let fail = |error| map_error(error, request_id.clone(), DEPLOYMENTS);
    let runtime = http.runtime().map_err(fail)?;
    let identity = runtime
        .authenticate(browser.request(BrowserMethod::Get))
        .await
        .map_err(fail)?;
    let items = runtime
        .service
        .list(identity.user_id, &project)
        .await
        .map_err(|error| fail(SiteDeploymentHttpError::Domain(error)))?;
    Ok(no_store(
        Json(SiteDeploymentListView {
            items: items.into_iter().map(deployment_view).collect(),
        })
        .into_response(),
    ))
}

#[utoipa::path(
    post, path = DEPLOYMENTS, tag = "site-deployments",
    security(("projectSessionCookie" = [])),
    params(
        ("owner_type" = String, Path), ("owner_id" = String, Path), ("project_id" = String, Path),
        ("Origin" = String, Header), ("X-CSRF-Token" = String, Header)
    ),
    request_body(content = CreateDeploymentRequest, content_type = "application/json"),
    responses(
        (status = 201, body = SiteDeploymentCreateView, headers(("Cache-Control" = String))),
        (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 403, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 404, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 409, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 413, description = "File count, file size, total size or retained deployments exceed the limits", body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 415, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 422, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 507, description = "Workspace storage quota exceeded", body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")
    )
)]
pub(crate) async fn create_deployment(
    State(http): State<SiteDeploymentHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path(path): Path<ProjectPath>,
    request: Request,
) -> Result<Response, HttpError> {
    let project = parse_project(path, &request_id, DEPLOYMENTS)?;
    let (parts, body) = request.into_parts();
    let browser = BrowserHeaders::read(&parts.headers, &request_id, DEPLOYMENTS)?;
    let input: CreateDeploymentRequest =
        json_body(&parts.headers, body, &request_id, DEPLOYMENTS).await?;
    let target = DeploymentTarget::parse(&input.target)
        .ok_or_else(|| validation(&request_id, DEPLOYMENTS, "target", "INVALID"))?;
    let files = input
        .files
        .into_iter()
        .map(|file| {
            Ok(DeploymentFileInput {
                sha256: parse_sha256(&file.sha256)
                    .ok_or_else(|| validation(&request_id, DEPLOYMENTS, "files", "INVALID"))?,
                path: file.path,
                size: file.size,
            })
        })
        .collect::<Result<Vec<_>, HttpError>>()?;
    let fail = |error| map_error(error, request_id.clone(), DEPLOYMENTS);
    let runtime = http.runtime().map_err(fail)?;
    let identity = runtime
        .authenticate(browser.request(BrowserMethod::Post))
        .await
        .map_err(fail)?;
    let created = runtime
        .service
        .create(
            &identity.audit(request_id.as_str()),
            &project,
            CreateDeployment {
                target,
                files,
                spa_fallback: input.spa_fallback,
            },
        )
        .await
        .map_err(|error| fail(SiteDeploymentHttpError::Domain(error)))?;
    Ok(no_store(
        (
            StatusCode::CREATED,
            Json(SiteDeploymentCreateView {
                deployment: deployment_view(created.deployment),
                upload_sha256: created.missing.iter().map(|sha| hex(sha)).collect(),
            }),
        )
            .into_response(),
    ))
}

#[utoipa::path(
    put, path = DEPLOYMENT_FILE, tag = "site-deployments",
    security(("projectSessionCookie" = [])),
    params(
        ("owner_type" = String, Path), ("owner_id" = String, Path), ("project_id" = String, Path),
        ("deployment_id" = String, Path), ("sha256" = String, Path, description = "Lowercase hex SHA-256 of the body"),
        ("Origin" = String, Header), ("X-CSRF-Token" = String, Header)
    ),
    request_body(content = inline(BinaryBody), content_type = "application/octet-stream"),
    responses(
        (status = 204, description = "Stored, or already stored"),
        (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 403, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 404, description = "Unknown deployment, or no file in it has this content", body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 409, description = "The deployment is no longer accepting uploads", body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 413, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 415, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 422, description = "The body does not match its digest or declared size", body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")
    )
)]
pub(crate) async fn upload_deployment_file(
    State(http): State<SiteDeploymentHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path((owner_type, owner_id, project_id, deployment_id, sha256)): Path<(
        String,
        String,
        String,
        String,
        String,
    )>,
    request: Request,
) -> Result<Response, HttpError> {
    let path = DEPLOYMENT_FILE;
    let project = parse_project((owner_type, owner_id, project_id), &request_id, path)?;
    let deployment_id = parse_uuid(&deployment_id, &request_id, path, "deploymentId")?;
    let sha256 =
        parse_sha256(&sha256).ok_or_else(|| validation(&request_id, path, "sha256", "INVALID"))?;
    let (parts, body) = request.into_parts();
    let browser = BrowserHeaders::read(&parts.headers, &request_id, path)?;
    let content_types: Vec<_> = parts.headers.get_all(CONTENT_TYPE).iter().collect();
    if content_types.len() != 1 || content_types[0] != "application/octet-stream" {
        return Err(HttpError::unsupported_media_type(request_id, path));
    }
    let fail = |error| map_error(error, request_id.clone(), path);
    let runtime = http.runtime().map_err(fail)?;
    let identity = runtime
        .authenticate(browser.request(BrowserMethod::Put))
        .await
        .map_err(fail)?;
    let limit = usize::try_from(runtime.service.policy().max_file_bytes).unwrap_or(usize::MAX);
    if parts
        .headers
        .get(CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .is_some_and(|length| length > limit as u64)
    {
        return Err(HttpError::payload_too_large(request_id, path));
    }
    let bytes = to_bytes(body, limit)
        .await
        .map_err(|_| HttpError::payload_too_large(request_id.clone(), path))?;
    runtime
        .service
        .upload_file(identity.user_id, &project, deployment_id, sha256, bytes)
        .await
        .map_err(|error| fail(SiteDeploymentHttpError::Domain(error)))?;
    Ok(no_store(StatusCode::NO_CONTENT.into_response()))
}

#[utoipa::path(
    post, path = DEPLOYMENT_FINALIZE, tag = "site-deployments",
    security(("projectSessionCookie" = [])),
    params(
        ("owner_type" = String, Path), ("owner_id" = String, Path), ("project_id" = String, Path),
        ("deployment_id" = String, Path), ("Origin" = String, Header), ("X-CSRF-Token" = String, Header)
    ),
    request_body(content = FinalizeDeploymentRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Ready (Nuriteo) or publishing (Netlify, Vercel)", body = SiteDeploymentView, headers(("Cache-Control" = String))),
        (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 403, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 404, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 409, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 413, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 415, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 422, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")
    )
)]
pub(crate) async fn finalize_deployment(
    State(http): State<SiteDeploymentHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path(path): Path<DeploymentPath>,
    request: Request,
) -> Result<Response, HttpError> {
    let route = DEPLOYMENT_FINALIZE;
    let (project, deployment_id) = parse_deployment(path, &request_id, route)?;
    let (parts, body) = request.into_parts();
    let browser = BrowserHeaders::read(&parts.headers, &request_id, route)?;
    let input: FinalizeDeploymentRequest =
        json_body(&parts.headers, body, &request_id, route).await?;
    let fail = |error| map_error(error, request_id.clone(), route);
    let runtime = http.runtime().map_err(fail)?;
    let identity = runtime
        .authenticate(browser.request(BrowserMethod::Post))
        .await
        .map_err(fail)?;
    let deployment = runtime
        .service
        .finalize(
            &identity.audit(request_id.as_str()),
            &project,
            deployment_id,
            input.promote,
        )
        .await
        .map_err(|error| fail(SiteDeploymentHttpError::Domain(error)))?;
    Ok(no_store(Json(deployment_view(deployment)).into_response()))
}

#[utoipa::path(
    post, path = DEPLOYMENT_PROMOTE, tag = "site-deployments",
    security(("projectSessionCookie" = [])),
    params(
        ("owner_type" = String, Path), ("owner_id" = String, Path), ("project_id" = String, Path),
        ("deployment_id" = String, Path), ("Origin" = String, Header), ("X-CSRF-Token" = String, Header)
    ),
    responses(
        (status = 200, description = "Now the current deployment of the site", body = SiteDeploymentView, headers(("Cache-Control" = String))),
        (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 403, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 404, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 409, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 422, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")
    )
)]
pub(crate) async fn promote_deployment(
    State(http): State<SiteDeploymentHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path(path): Path<DeploymentPath>,
    headers: HeaderMap,
) -> Result<Response, HttpError> {
    let route = DEPLOYMENT_PROMOTE;
    let (project, deployment_id) = parse_deployment(path, &request_id, route)?;
    let browser = BrowserHeaders::read(&headers, &request_id, route)?;
    let fail = |error| map_error(error, request_id.clone(), route);
    let runtime = http.runtime().map_err(fail)?;
    let identity = runtime
        .authenticate(browser.request(BrowserMethod::Post))
        .await
        .map_err(fail)?;
    let deployment = runtime
        .service
        .promote(
            &identity.audit(request_id.as_str()),
            &project,
            deployment_id,
        )
        .await
        .map_err(|error| fail(SiteDeploymentHttpError::Domain(error)))?;
    Ok(no_store(Json(deployment_view(deployment)).into_response()))
}

#[utoipa::path(
    delete, path = DEPLOYMENT, tag = "site-deployments",
    security(("projectSessionCookie" = [])),
    params(
        ("owner_type" = String, Path), ("owner_id" = String, Path), ("project_id" = String, Path),
        ("deployment_id" = String, Path), ("Origin" = String, Header), ("X-CSRF-Token" = String, Header)
    ),
    responses(
        (status = 204, description = "Deleted with its stored files"),
        (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 403, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 404, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 409, description = "The current deployment, or one still publishing", body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 422, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")
    )
)]
pub(crate) async fn delete_deployment(
    State(http): State<SiteDeploymentHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path(path): Path<DeploymentPath>,
    headers: HeaderMap,
) -> Result<Response, HttpError> {
    let route = DEPLOYMENT;
    let (project, deployment_id) = parse_deployment(path, &request_id, route)?;
    let browser = BrowserHeaders::read(&headers, &request_id, route)?;
    let fail = |error| map_error(error, request_id.clone(), route);
    let runtime = http.runtime().map_err(fail)?;
    let identity = runtime
        .authenticate(browser.request(BrowserMethod::Delete))
        .await
        .map_err(fail)?;
    runtime
        .service
        .delete(
            &identity.audit(request_id.as_str()),
            &project,
            deployment_id,
        )
        .await
        .map_err(|error| fail(SiteDeploymentHttpError::Domain(error)))?;
    Ok(no_store(StatusCode::NO_CONTENT.into_response()))
}

#[utoipa::path(
    get, path = CREDENTIALS, tag = "site-deployments",
    security(("projectSessionCookie" = [])),
    responses(
        (status = 200, body = DeployCredentialListView, headers(("Cache-Control" = String))),
        (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")
    )
)]
pub(crate) async fn list_credentials(
    State(http): State<SiteDeploymentHttpService>,
    Extension(request_id): Extension<RequestId>,
    headers: HeaderMap,
) -> Result<Response, HttpError> {
    let browser = BrowserHeaders::read(&headers, &request_id, CREDENTIALS)?;
    let fail = |error| map_error(error, request_id.clone(), CREDENTIALS);
    let runtime = http.runtime().map_err(fail)?;
    let identity = runtime
        .authenticate(browser.request(BrowserMethod::Get))
        .await
        .map_err(fail)?;
    let items = runtime
        .service
        .list_credentials(identity.user_id)
        .await
        .map_err(|error| fail(SiteDeploymentHttpError::Domain(error)))?;
    Ok(no_store(
        Json(DeployCredentialListView {
            items: items.into_iter().map(credential_view).collect(),
        })
        .into_response(),
    ))
}

#[utoipa::path(
    put, path = CREDENTIAL, tag = "site-deployments",
    security(("projectSessionCookie" = [])),
    params(("provider" = String, Path, description = "`netlify` or `vercel`"), ("Origin" = String, Header), ("X-CSRF-Token" = String, Header)),
    request_body(content = PutCredentialRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Verified with the provider and stored encrypted; the token is never returned", body = DeployCredentialView, headers(("Cache-Control" = String))),
        (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 403, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 413, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 415, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 422, description = "Invalid provider, or the provider rejected the token", body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")
    )
)]
pub(crate) async fn put_credential(
    State(http): State<SiteDeploymentHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path(provider): Path<String>,
    request: Request,
) -> Result<Response, HttpError> {
    let provider = DeployProvider::parse(&provider)
        .ok_or_else(|| validation(&request_id, CREDENTIAL, "provider", "INVALID"))?;
    let (parts, body) = request.into_parts();
    let browser = BrowserHeaders::read(&parts.headers, &request_id, CREDENTIAL)?;
    let input: PutCredentialRequest =
        json_body(&parts.headers, body, &request_id, CREDENTIAL).await?;
    let token = input.token.trim();
    if token.is_empty()
        || token.len() > MAX_TOKEN_BYTES
        || token
            .chars()
            .any(|character| character.is_control() || character == ' ')
    {
        return Err(validation(&request_id, CREDENTIAL, "token", "INVALID"));
    }
    let token = SecretValue::new(token.as_bytes().to_vec())
        .map_err(|_| validation(&request_id, CREDENTIAL, "token", "INVALID"))?;
    let fail = |error| map_error(error, request_id.clone(), CREDENTIAL);
    let runtime = http.runtime().map_err(fail)?;
    let identity = runtime
        .authenticate(browser.request(BrowserMethod::Put))
        .await
        .map_err(fail)?;
    let credential = runtime
        .service
        .put_credential(
            identity.user_id,
            Some(identity.display_name),
            request_id.as_str(),
            provider,
            token,
        )
        .await
        .map_err(|error| fail(SiteDeploymentHttpError::Domain(error)))?;
    Ok(no_store(Json(credential_view(credential)).into_response()))
}

#[utoipa::path(
    delete, path = CREDENTIAL, tag = "site-deployments",
    security(("projectSessionCookie" = [])),
    params(("provider" = String, Path), ("Origin" = String, Header), ("X-CSRF-Token" = String, Header)),
    responses(
        (status = 204, description = "Disconnected and the encrypted token deleted"),
        (status = 401, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 403, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 404, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 422, body = crate::openapi::ProblemDetails, content_type = "application/problem+json"),
        (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")
    )
)]
pub(crate) async fn delete_credential(
    State(http): State<SiteDeploymentHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path(provider): Path<String>,
    headers: HeaderMap,
) -> Result<Response, HttpError> {
    let provider = DeployProvider::parse(&provider)
        .ok_or_else(|| validation(&request_id, CREDENTIAL, "provider", "INVALID"))?;
    let browser = BrowserHeaders::read(&headers, &request_id, CREDENTIAL)?;
    let fail = |error| map_error(error, request_id.clone(), CREDENTIAL);
    let runtime = http.runtime().map_err(fail)?;
    let identity = runtime
        .authenticate(browser.request(BrowserMethod::Delete))
        .await
        .map_err(fail)?;
    runtime
        .service
        .delete_credential(
            identity.user_id,
            Some(identity.display_name),
            request_id.as_str(),
            provider,
        )
        .await
        .map_err(|error| fail(SiteDeploymentHttpError::Domain(error)))?;
    Ok(no_store(StatusCode::NO_CONTENT.into_response()))
}

#[utoipa::path(
    get, path = SITE_FILE, tag = "site-deployments",
    params(
        ("label" = String, Path, description = "Site label (current deployment) or deployment label (immutable)"),
        ("path" = String, Query, description = "Raw, percent-encoded request path starting with `/`"),
        ("If-None-Match" = Option<String>, Header)
    ),
    responses(
        (status = 200, body = inline(BinaryBody), content_type = "application/octet-stream", headers(("ETag" = String), ("Cache-Control" = String), ("X-Content-Type-Options" = String))),
        (status = 304, description = "Not modified"),
        (status = 404, description = "No such site or file; the body is the deployment's 404.html when it has one", body = inline(BinaryBody), content_type = "text/html"),
        (status = 503, body = crate::openapi::ProblemDetails, content_type = "application/problem+json")
    )
)]
pub(crate) async fn get_site_file(
    State(http): State<SiteDeploymentHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path(label): Path<String>,
    Query(query): Query<SiteFileQuery>,
    headers: HeaderMap,
) -> Result<Response, HttpError> {
    let runtime = http
        .runtime()
        .map_err(|error| map_error(error, request_id.clone(), SITE_FILE))?;
    let served = match runtime.service.serve(&label, &query.path).await {
        Ok(served) => served,
        Err(SiteDeploymentError::NotFound) => {
            return Ok(site_headers(
                (
                    StatusCode::NOT_FOUND,
                    [(CONTENT_TYPE, "text/plain; charset=utf-8")],
                    "Not Found",
                )
                    .into_response(),
                "no-store",
            ));
        }
        Err(_) => return Err(HttpError::service_unavailable(request_id, SITE_FILE)),
    };
    let cache = if served.status != 200 {
        "no-store"
    } else if served.immutable {
        "public, max-age=31536000, immutable"
    } else {
        "public, max-age=0, must-revalidate"
    };
    let matches = headers
        .get_all(IF_NONE_MATCH)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .any(|value| value.trim() == served.etag || value.trim() == "*");
    let etag = HeaderValue::from_str(&served.etag)
        .map_err(|_| HttpError::internal(request_id.clone(), SITE_FILE))?;
    let mut response = if matches && served.status == 200 {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        let mut response = Response::new(Body::from(served.bytes));
        *response.status_mut() =
            StatusCode::from_u16(served.status).unwrap_or(StatusCode::NOT_FOUND);
        response.headers_mut().insert(
            CONTENT_TYPE,
            HeaderValue::from_str(&served.content_type)
                .map_err(|_| HttpError::internal(request_id.clone(), SITE_FILE))?,
        );
        response
    };
    response.headers_mut().insert(ETAG, etag);
    Ok(site_headers(response, cache))
}

fn site_headers(mut response: Response, cache: &'static str) -> Response {
    let headers = response.headers_mut();
    for (name, value) in SITE_RESPONSE_HEADERS {
        headers.insert(
            HeaderName::from_static(name),
            HeaderValue::from_static(value),
        );
    }
    headers.insert(CACHE_CONTROL, HeaderValue::from_static(cache));
    response
}

fn no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

fn site_view(service: &SiteDeploymentService, site: ProjectSite) -> ProjectSiteView {
    let policy = service.policy();
    ProjectSiteView {
        hosting_available: service.hosting_available(),
        url: site.url,
        output_directory: site.output_directory,
        build_command: site.build_command,
        spa_fallback: site.spa_fallback,
        current_deployment_id: site.current_deployment_id.map(|id| id.to_string()),
        limits: SiteLimitsView {
            max_files: policy.max_files,
            max_file_bytes: policy.max_file_bytes,
            max_total_bytes: policy.max_total_bytes,
            max_deployments: policy.max_deployments,
        },
    }
}

fn deployment_view(deployment: SiteDeployment) -> SiteDeploymentView {
    SiteDeploymentView {
        id: deployment.id.to_string(),
        target: deployment.target.as_str(),
        state: deployment.state.as_str(),
        spa_fallback: deployment.spa_fallback,
        file_count: deployment.file_count,
        total_bytes: deployment.total_bytes,
        created_at: deployment.created_at.to_string(),
        ready_at: deployment.ready_at.map(|value| value.to_string()),
        created_by_display_name: deployment.created_by_display_name,
        url: deployment.url,
        is_current: deployment.is_current,
        failure_code: deployment.failure_code,
    }
}

fn credential_view(credential: DeployCredential) -> DeployCredentialView {
    DeployCredentialView {
        provider: credential.provider.as_str(),
        account_name: credential.account_name,
        created_at: credential.created_at.to_string(),
        updated_at: credential.updated_at.to_string(),
    }
}

/// Parses lowercase hex SHA-256 only, so one digest has one spelling.
fn parse_sha256(value: &str) -> Option<[u8; 32]> {
    if value.len() != 64
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return None;
    }
    let mut output = [0_u8; 32];
    for (index, chunk) in value.as_bytes().chunks(2).enumerate() {
        output[index] = u8::from_str_radix(std::str::from_utf8(chunk).ok()?, 16).ok()?;
    }
    Some(output)
}

fn parse_uuid(
    value: &str,
    request_id: &RequestId,
    path: &str,
    field: &str,
) -> Result<Uuid, HttpError> {
    Uuid::parse_str(value)
        .ok()
        .filter(|id| id.get_version_num() == 7)
        .ok_or_else(|| validation(request_id, path, field, "INVALID"))
}

fn parse_project(
    (owner_type, owner_id, project_id): ProjectPath,
    request_id: &RequestId,
    path: &str,
) -> Result<ProjectRef, HttpError> {
    let owner = match owner_type.as_str() {
        "users" => UserId::from_str(&owner_id)
            .map(ProjectOwner::User)
            .map_err(|_| validation(request_id, path, "ownerId", "INVALID"))?,
        "organizations" => OrganizationId::from_str(&owner_id)
            .map(ProjectOwner::Organization)
            .map_err(|_| validation(request_id, path, "ownerId", "INVALID"))?,
        _ => return Err(validation(request_id, path, "ownerType", "INVALID")),
    };
    Ok(ProjectRef {
        owner,
        project_id: ProjectId::from_str(&project_id)
            .map_err(|_| validation(request_id, path, "projectId", "INVALID"))?,
    })
}

fn parse_deployment(
    (owner_type, owner_id, project_id, deployment_id): DeploymentPath,
    request_id: &RequestId,
    path: &str,
) -> Result<(ProjectRef, Uuid), HttpError> {
    Ok((
        parse_project((owner_type, owner_id, project_id), request_id, path)?,
        parse_uuid(&deployment_id, request_id, path, "deploymentId")?,
    ))
}

fn validation(request_id: &RequestId, path: &str, field: &str, code: &str) -> HttpError {
    HttpError::validation(
        request_id.clone(),
        path,
        [FieldViolation::new(field, code, "The value is invalid.")],
    )
}

fn map_error(error: SiteDeploymentHttpError, request_id: RequestId, path: &str) -> HttpError {
    use SiteDeploymentError as E;
    match error {
        SiteDeploymentHttpError::AuthenticationFailed => {
            HttpError::authentication(request_id, path)
        }
        SiteDeploymentHttpError::Forbidden => HttpError::forbidden(request_id, path),
        SiteDeploymentHttpError::Unavailable => HttpError::service_unavailable(request_id, path),
        SiteDeploymentHttpError::Domain(error) => match error {
            E::InvalidInput => validation(&request_id, path, "request", "INVALID"),
            E::NotFound => HttpError::not_found(request_id, path),
            E::Forbidden => HttpError::forbidden(request_id, path),
            E::Conflict => HttpError::conflict(request_id, path),
            E::UploadIncomplete => validation(&request_id, path, "files", "UPLOAD_INCOMPLETE"),
            E::HostingUnavailable => validation(&request_id, path, "target", "HOSTING_UNAVAILABLE"),
            E::CredentialMissing => validation(&request_id, path, "target", "CREDENTIAL_MISSING"),
            E::CredentialRejected => validation(&request_id, path, "token", "CREDENTIAL_REJECTED"),
            E::LimitExceeded => HttpError::payload_too_large(request_id, path),
            E::QuotaExceeded => HttpError::quota_exceeded(request_id, path),
            E::OperationTimeout => HttpError::operation_timeout(request_id, path),
            E::CommitOutcomeUnknown => HttpError::commit_outcome_unknown(request_id, path),
            E::ProviderUnavailable
            | E::StorageUnavailable
            | E::CredentialStorageUnavailable
            | E::AuditUnavailable
            | E::DatabaseUnavailable => HttpError::service_unavailable(request_id, path),
            E::EntropyUnavailable | E::InvariantViolation => HttpError::internal(request_id, path),
        },
    }
}

struct BrowserHeaders<'a> {
    origins: Vec<&'a str>,
    cookies: Vec<&'a str>,
    csrf: Vec<&'a str>,
}

impl<'a> BrowserHeaders<'a> {
    fn read(headers: &'a HeaderMap, request_id: &RequestId, path: &str) -> Result<Self, HttpError> {
        let values = |name: &HeaderName| {
            headers
                .get_all(name)
                .iter()
                .map(|value| {
                    value
                        .to_str()
                        .map_err(|_| validation(request_id, path, "headers", "INVALID"))
                })
                .collect::<Result<Vec<_>, _>>()
        };
        Ok(Self {
            origins: values(&ORIGIN)?,
            cookies: values(&COOKIE)?,
            csrf: values(&CSRF)?,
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

async fn json_body<T: serde::de::DeserializeOwned>(
    headers: &HeaderMap,
    body: Body,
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
    let bytes = to_bytes(body, MAX_JSON_BODY)
        .await
        .map_err(|_| HttpError::payload_too_large(request_id.clone(), path))?;
    serde_json::from_slice(&bytes).map_err(|_| validation(request_id, path, "body", "INVALID"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_paths_are_canonical_lowercase_hex() {
        let value = "ab".repeat(32);
        assert_eq!(parse_sha256(&value), Some([0xab; 32]));
        assert!(parse_sha256(&"AB".repeat(32)).is_none());
        assert!(parse_sha256("abc").is_none());
        assert!(parse_sha256(&"zz".repeat(32)).is_none());
    }

    #[test]
    fn site_responses_carry_isolation_headers() {
        let response = site_headers(StatusCode::OK.into_response(), "no-store");
        let headers = response.headers();
        assert_eq!(headers["x-content-type-options"], "nosniff");
        assert_eq!(headers["cross-origin-opener-policy"], "same-origin");
        assert_eq!(headers["content-security-policy"], "frame-ancestors 'self'");
        assert_eq!(headers["cache-control"], "no-store");
    }

    #[tokio::test]
    async fn unconfigured_site_files_are_unavailable_not_served() {
        use tower::ServiceExt as _;
        let (router, _) = openapi_router(utoipa::openapi::OpenApi::default())
            .with_state(SiteDeploymentHttpService::unconfigured())
            .split_for_parts();
        let response = router
            .layer(axum::Extension(RequestId::generate()))
            .oneshot(
                axum::http::Request::builder()
                    .uri("/api/v1/site-files/app-abcdefgh?path=%2F")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    }
}
