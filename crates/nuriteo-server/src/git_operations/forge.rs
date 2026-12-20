//! Provider REST API calls for pull requests (GitHub, GitHub Enterprise) and
//! merge requests (GitLab, self-managed GitLab).
//!
//! Request construction and response parsing are pure functions; the network
//! goes through [`ForgeHttp`] so tests can substitute a recorded provider.
//! The user's credential is attached only by the transport and never appears
//! in a request value, log or error.

use std::fmt;
use std::time::Duration;

use serde_json::{Value, json};
use url::Url;

use super::transport_security::GitHttpsTransportGuard;
use super::{GitCredential, GitExecutorError, GitExecutorFuture, GitOperationError};
use crate::git_provider::{GitProviderKind, GitProviderMetadata};

const RESPONSE_LIMIT: usize = 256 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
pub const MAX_TITLE_CHARACTERS: usize = 256;
pub const MAX_BODY_BYTES: usize = 60 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ForgeMethod {
    Get,
    Post,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ForgeHttpRequest {
    pub method: ForgeMethod,
    pub url: Url,
    pub body: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForgeHttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
}

/// Network boundary for provider API calls. Implementations must send the
/// credential only as an `Authorization` header to the request URL.
pub trait ForgeHttp: Send + Sync {
    fn send<'a>(
        &'a self,
        provider: &'a GitProviderMetadata,
        credential: &'a GitCredential,
        request: ForgeHttpRequest,
    ) -> GitExecutorFuture<'a, ForgeHttpResponse>;
}

#[derive(Debug, Default, Clone, Copy)]
pub struct UnavailableForgeHttp;

impl ForgeHttp for UnavailableForgeHttp {
    fn send<'a>(
        &'a self,
        _provider: &'a GitProviderMetadata,
        _credential: &'a GitCredential,
        _request: ForgeHttpRequest,
    ) -> GitExecutorFuture<'a, ForgeHttpResponse> {
        Box::pin(async { Err(GitExecutorError::Unavailable) })
    }
}

/// Production transport: DNS-pinned, public-address-only, no proxy, no
/// redirects, bounded response.
#[derive(Clone)]
pub struct PinnedForgeHttp {
    guard: GitHttpsTransportGuard,
}

impl fmt::Debug for PinnedForgeHttp {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PinnedForgeHttp")
            .finish_non_exhaustive()
    }
}

impl PinnedForgeHttp {
    #[must_use]
    pub const fn new(guard: GitHttpsTransportGuard) -> Self {
        Self { guard }
    }
}

impl ForgeHttp for PinnedForgeHttp {
    fn send<'a>(
        &'a self,
        provider: &'a GitProviderMetadata,
        credential: &'a GitCredential,
        request: ForgeHttpRequest,
    ) -> GitExecutorFuture<'a, ForgeHttpResponse> {
        Box::pin(async move {
            let client = self.guard.prepare_api(provider, &request.url).await?;
            let token = std::str::from_utf8(credential.expose())
                .map_err(|_| GitExecutorError::AuthenticationFailed)?;
            let method = match request.method {
                ForgeMethod::Get => reqwest::Method::GET,
                ForgeMethod::Post => reqwest::Method::POST,
            };
            let mut builder = client
                .request(method, request.url)
                .timeout(REQUEST_TIMEOUT)
                .header(reqwest::header::ACCEPT, "application/json")
                .header(reqwest::header::USER_AGENT, "nuriteo-git/1")
                .bearer_auth(token);
            if let Some(body) = request.body {
                let bytes =
                    serde_json::to_vec(&body).map_err(|_| GitExecutorError::InvalidRemote)?;
                builder = builder
                    .header(reqwest::header::CONTENT_TYPE, "application/json")
                    .body(bytes);
            }
            let mut response = builder
                .send()
                .await
                .map_err(|_| GitExecutorError::RepositoryUnavailable)?;
            let status = response.status().as_u16();
            if response
                .content_length()
                .is_some_and(|length| length > RESPONSE_LIMIT as u64)
            {
                return Err(GitExecutorError::TransferLimitExceeded);
            }
            let mut body = Vec::new();
            while let Some(chunk) = response
                .chunk()
                .await
                .map_err(|_| GitExecutorError::RepositoryUnavailable)?
            {
                if body.len() + chunk.len() > RESPONSE_LIMIT {
                    return Err(GitExecutorError::TransferLimitExceeded);
                }
                body.extend_from_slice(&chunk);
            }
            Ok(ForgeHttpResponse { status, body })
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ForgeKind {
    GitHub,
    GitLab,
}

impl ForgeKind {
    /// Generic Git servers have no pull-request API.
    pub const fn for_provider(kind: GitProviderKind) -> Result<Self, GitOperationError> {
        match kind {
            GitProviderKind::GitHub | GitProviderKind::GitHubEnterprise => Ok(Self::GitHub),
            GitProviderKind::GitLab | GitProviderKind::GitLabSelfManaged => Ok(Self::GitLab),
            GitProviderKind::Generic => Err(GitOperationError::Forbidden),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PullRequestState {
    Open,
    Merged,
    Closed,
}

impl PullRequestState {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Merged => "merged",
            Self::Closed => "closed",
        }
    }

    pub fn parse(value: &str) -> Result<Self, GitOperationError> {
        match value {
            "open" => Ok(Self::Open),
            "merged" => Ok(Self::Merged),
            "closed" => Ok(Self::Closed),
            _ => Err(GitOperationError::Unavailable),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PullRequestDraft<'a> {
    pub title: &'a str,
    pub body: &'a str,
    pub source_branch: &'a str,
    pub target_branch: &'a str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PullRequestInfo {
    pub number: u64,
    pub web_url: String,
    pub state: PullRequestState,
}

pub fn validate_draft(draft: &PullRequestDraft<'_>) -> Result<(), GitOperationError> {
    let title = draft.title.trim();
    if title.is_empty()
        || title.chars().count() > MAX_TITLE_CHARACTERS
        || title.chars().any(char::is_control)
        || draft.body.len() > MAX_BODY_BYTES
        || draft.body.contains('\0')
        || draft.source_branch == draft.target_branch
    {
        return Err(GitOperationError::InvalidInput);
    }
    super::validate_branch(draft.source_branch)?;
    super::validate_branch(draft.target_branch)
}

/// REST root: `https://api.github.com`, `https://ghe.example/api/v3`,
/// `https://gitlab.example/api/v4`.
pub fn api_root(provider: &GitProviderMetadata) -> Result<Url, GitOperationError> {
    let mut url = Url::parse(&provider.api_base_url).map_err(|_| GitOperationError::Unavailable)?;
    let suffix = match provider.kind {
        GitProviderKind::GitHub => None,
        GitProviderKind::GitHubEnterprise => Some("/api/v3"),
        GitProviderKind::GitLab | GitProviderKind::GitLabSelfManaged => Some("/api/v4"),
        GitProviderKind::Generic => return Err(GitOperationError::Forbidden),
    };
    let path = url.path().trim_end_matches('/').to_owned();
    match suffix {
        Some(suffix) if !path.ends_with(suffix) => url.set_path(&format!("{path}{suffix}")),
        _ => url.set_path(&path),
    }
    Ok(url)
}

/// `owner/repo` (GitHub) or `group/subgroup/project` (GitLab) from the
/// linked HTTPS repository URL.
pub fn repository_path(repository_url: &str) -> Result<String, GitOperationError> {
    let url = Url::parse(repository_url).map_err(|_| GitOperationError::InvalidInput)?;
    let path = url.path().trim_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    let segments: Vec<&str> = path.split('/').collect();
    if segments.len() < 2
        || segments
            .iter()
            .any(|segment| segment.is_empty() || *segment == "." || *segment == "..")
    {
        return Err(GitOperationError::InvalidInput);
    }
    Ok(segments.join("/"))
}

fn endpoint(
    kind: ForgeKind,
    root: &Url,
    repository: &str,
    number: Option<u64>,
) -> Result<Url, GitOperationError> {
    let mut url = root.clone();
    {
        let mut segments = url
            .path_segments_mut()
            .map_err(|_| GitOperationError::Unavailable)?;
        segments.pop_if_empty();
        match kind {
            ForgeKind::GitHub => {
                segments.push("repos");
                for part in repository.split('/') {
                    segments.push(part);
                }
                segments.push("pulls");
            }
            // GitLab addresses a project by its URL-encoded full path.
            ForgeKind::GitLab => {
                segments.push("projects");
                segments.push(repository);
                segments.push("merge_requests");
            }
        }
        if let Some(number) = number {
            segments.push(&number.to_string());
        }
    }
    Ok(url)
}

pub fn create_request(
    kind: ForgeKind,
    root: &Url,
    repository: &str,
    draft: &PullRequestDraft<'_>,
) -> Result<ForgeHttpRequest, GitOperationError> {
    let body = match kind {
        ForgeKind::GitHub => json!({
            "title": draft.title.trim(),
            "body": draft.body,
            "head": draft.source_branch,
            "base": draft.target_branch,
        }),
        ForgeKind::GitLab => json!({
            "title": draft.title.trim(),
            "description": draft.body,
            "source_branch": draft.source_branch,
            "target_branch": draft.target_branch,
        }),
    };
    Ok(ForgeHttpRequest {
        method: ForgeMethod::Post,
        url: endpoint(kind, root, repository, None)?,
        body: Some(body),
    })
}

pub fn get_request(
    kind: ForgeKind,
    root: &Url,
    repository: &str,
    number: u64,
) -> Result<ForgeHttpRequest, GitOperationError> {
    Ok(ForgeHttpRequest {
        method: ForgeMethod::Get,
        url: endpoint(kind, root, repository, Some(number))?,
        body: None,
    })
}

const fn map_status(status: u16) -> Result<(), GitOperationError> {
    match status {
        200 | 201 => Ok(()),
        401 => Err(GitOperationError::AuthenticationFailed),
        403 => Err(GitOperationError::Forbidden),
        404 => Err(GitOperationError::NotFound),
        // GitHub answers 422 and GitLab 409 when a request for the same
        // branches is already open, or there is nothing to merge.
        409 | 422 => Err(GitOperationError::Conflict),
        _ => Err(GitOperationError::Unavailable),
    }
}

/// Parses a provider response and checks that the returned link points at
/// the provider's own host.
pub fn parse_pull_request(
    kind: ForgeKind,
    provider: &GitProviderMetadata,
    response: &ForgeHttpResponse,
) -> Result<PullRequestInfo, GitOperationError> {
    map_status(response.status)?;
    let value: Value =
        serde_json::from_slice(&response.body).map_err(|_| GitOperationError::Unavailable)?;
    let (number, web_url, state) = match kind {
        ForgeKind::GitHub => {
            let merged = value
                .get("merged")
                .and_then(Value::as_bool)
                .unwrap_or(false)
                || value
                    .get("merged_at")
                    .is_some_and(|merged_at| !merged_at.is_null());
            let state = match value.get("state").and_then(Value::as_str) {
                Some("open") => PullRequestState::Open,
                Some("closed") if merged => PullRequestState::Merged,
                Some("closed") => PullRequestState::Closed,
                _ => return Err(GitOperationError::Unavailable),
            };
            (value.get("number"), value.get("html_url"), state)
        }
        ForgeKind::GitLab => {
            let state = match value.get("state").and_then(Value::as_str) {
                Some("opened" | "locked") => PullRequestState::Open,
                Some("merged") => PullRequestState::Merged,
                Some("closed") => PullRequestState::Closed,
                _ => return Err(GitOperationError::Unavailable),
            };
            (value.get("iid"), value.get("web_url"), state)
        }
    };
    let number = number
        .and_then(Value::as_u64)
        .filter(|number| *number >= 1 && i64::try_from(*number).is_ok())
        .ok_or(GitOperationError::Unavailable)?;
    let web_url = web_url
        .and_then(Value::as_str)
        .ok_or(GitOperationError::Unavailable)?;
    let parsed = Url::parse(web_url).map_err(|_| GitOperationError::Unavailable)?;
    if parsed.scheme() != "https"
        || !parsed
            .host_str()
            .is_some_and(|host| host.eq_ignore_ascii_case(&provider.canonical_host))
        || web_url.len() > 2_048
        || web_url
            .chars()
            .any(|character| character.is_control() || character.is_whitespace())
    {
        return Err(GitOperationError::Unavailable);
    }
    Ok(PullRequestInfo {
        number,
        web_url: web_url.to_owned(),
        state,
    })
}

const fn map_transport_error(error: GitExecutorError) -> GitOperationError {
    match error {
        GitExecutorError::AuthenticationFailed => GitOperationError::AuthenticationFailed,
        GitExecutorError::TransferLimitExceeded => GitOperationError::TransferLimitExceeded,
        GitExecutorError::InvalidRemote => GitOperationError::ProviderUnavailable,
        _ => GitOperationError::Unavailable,
    }
}

pub async fn create_pull_request(
    http: &dyn ForgeHttp,
    provider: &GitProviderMetadata,
    credential: &GitCredential,
    repository_url: &str,
    draft: &PullRequestDraft<'_>,
) -> Result<PullRequestInfo, GitOperationError> {
    let kind = ForgeKind::for_provider(provider.kind)?;
    validate_draft(draft)?;
    let request = create_request(
        kind,
        &api_root(provider)?,
        &repository_path(repository_url)?,
        draft,
    )?;
    let response = http
        .send(provider, credential, request)
        .await
        .map_err(map_transport_error)?;
    parse_pull_request(kind, provider, &response)
}

pub async fn fetch_pull_request(
    http: &dyn ForgeHttp,
    provider: &GitProviderMetadata,
    credential: &GitCredential,
    repository_url: &str,
    number: u64,
) -> Result<PullRequestInfo, GitOperationError> {
    let kind = ForgeKind::for_provider(provider.kind)?;
    let request = get_request(
        kind,
        &api_root(provider)?,
        &repository_path(repository_url)?,
        number,
    )?;
    let response = http
        .send(provider, credential, request)
        .await
        .map_err(map_transport_error)?;
    parse_pull_request(kind, provider, &response)
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use ::time::OffsetDateTime;
    use uuid::Uuid;

    use super::*;
    use crate::git_provider::GitProviderState;
    use crate::integration::SecretValue;

    /// Records each request and answers with a canned provider response.
    struct RecordedProvider {
        requests: Mutex<Vec<ForgeHttpRequest>>,
        response: ForgeHttpResponse,
    }

    impl RecordedProvider {
        fn new(status: u16, body: &Value) -> Self {
            Self {
                requests: Mutex::new(Vec::new()),
                response: ForgeHttpResponse {
                    status,
                    body: serde_json::to_vec(body).unwrap(),
                },
            }
        }

        fn only_request(&self) -> ForgeHttpRequest {
            let requests = self.requests.lock().unwrap();
            assert_eq!(requests.len(), 1);
            requests[0].clone()
        }
    }

    impl ForgeHttp for RecordedProvider {
        fn send<'a>(
            &'a self,
            _provider: &'a GitProviderMetadata,
            credential: &'a GitCredential,
            request: ForgeHttpRequest,
        ) -> GitExecutorFuture<'a, ForgeHttpResponse> {
            assert_eq!(credential.expose(), b"user-token");
            assert!(!request.url.as_str().contains("user-token"));
            self.requests.lock().unwrap().push(request);
            let response = self.response.clone();
            Box::pin(async move { Ok(response) })
        }
    }

    fn provider(kind: GitProviderKind, host: &str, api: &str) -> GitProviderMetadata {
        GitProviderMetadata {
            id: Uuid::now_v7(),
            display_name: "Forge".to_owned(),
            kind,
            canonical_host: host.to_owned(),
            canonical_port: 443,
            api_base_url: api.to_owned(),
            oauth_authorization_url: None,
            oauth_token_url: None,
            oauth_client_id: None,
            state: GitProviderState::Active,
            allows_read: true,
            allows_write: true,
            config_version: 2,
            validated_at: Some(OffsetDateTime::UNIX_EPOCH),
            created_at: OffsetDateTime::UNIX_EPOCH,
            updated_at: OffsetDateTime::UNIX_EPOCH,
        }
    }

    fn credential() -> GitCredential {
        GitCredential(SecretValue::new(b"user-token".to_vec()).unwrap())
    }

    fn draft() -> PullRequestDraft<'static> {
        PullRequestDraft {
            title: " Add login ",
            body: "Implements login.",
            source_branch: "feature/login",
            target_branch: "main",
        }
    }

    #[tokio::test]
    async fn github_pull_request_is_created_against_the_repos_api() {
        let github = provider(
            GitProviderKind::GitHub,
            "github.com",
            "https://api.github.com",
        );
        let http = RecordedProvider::new(
            201,
            &json!({"number": 42, "html_url": "https://github.com/acme/app/pull/42", "state": "open", "merged": false}),
        );
        let created = create_pull_request(
            &http,
            &github,
            &credential(),
            "https://github.com/acme/app.git",
            &draft(),
        )
        .await
        .unwrap();
        assert_eq!(
            created,
            PullRequestInfo {
                number: 42,
                web_url: "https://github.com/acme/app/pull/42".to_owned(),
                state: PullRequestState::Open
            }
        );
        let request = http.only_request();
        assert_eq!(request.method, ForgeMethod::Post);
        assert_eq!(
            request.url.as_str(),
            "https://api.github.com/repos/acme/app/pulls"
        );
        assert_eq!(
            request.body.unwrap(),
            json!({"title": "Add login", "body": "Implements login.", "head": "feature/login", "base": "main"})
        );
    }

    #[tokio::test]
    async fn gitlab_merge_request_uses_encoded_project_path_and_maps_state() {
        let gitlab = provider(
            GitProviderKind::GitLabSelfManaged,
            "git.example.com",
            "https://git.example.com",
        );
        let http = RecordedProvider::new(
            200,
            &json!({"iid": 7, "web_url": "https://git.example.com/group/sub/app/-/merge_requests/7", "state": "merged"}),
        );
        let fetched = fetch_pull_request(
            &http,
            &gitlab,
            &credential(),
            "https://git.example.com/group/sub/app.git",
            7,
        )
        .await
        .unwrap();
        assert_eq!(fetched.state, PullRequestState::Merged);
        let request = http.only_request();
        assert_eq!(request.method, ForgeMethod::Get);
        assert_eq!(
            request.url.as_str(),
            "https://git.example.com/api/v4/projects/group%2Fsub%2Fapp/merge_requests/7"
        );
        assert!(request.body.is_none());

        let http = RecordedProvider::new(
            201,
            &json!({"iid": 8, "web_url": "https://git.example.com/group/sub/app/-/merge_requests/8", "state": "opened"}),
        );
        create_pull_request(
            &http,
            &gitlab,
            &credential(),
            "https://git.example.com/group/sub/app.git",
            &draft(),
        )
        .await
        .unwrap();
        assert_eq!(
            http.only_request().body.unwrap(),
            json!({"title": "Add login", "description": "Implements login.", "source_branch": "feature/login", "target_branch": "main"})
        );
    }

    #[test]
    fn github_closed_state_distinguishes_merged() {
        let github = provider(
            GitProviderKind::GitHubEnterprise,
            "ghe.example.com",
            "https://ghe.example.com/api/v3/",
        );
        let response = |body: Value| ForgeHttpResponse {
            status: 200,
            body: serde_json::to_vec(&body).unwrap(),
        };
        let merged = parse_pull_request(
            ForgeKind::GitHub,
            &github,
            &response(json!({"number": 1, "html_url": "https://ghe.example.com/a/b/pull/1", "state": "closed", "merged_at": "2026-01-01T00:00:00Z"})),
        )
        .unwrap();
        assert_eq!(merged.state, PullRequestState::Merged);
        let closed = parse_pull_request(
            ForgeKind::GitHub,
            &github,
            &response(json!({"number": 1, "html_url": "https://ghe.example.com/a/b/pull/1", "state": "closed", "merged_at": null})),
        )
        .unwrap();
        assert_eq!(closed.state, PullRequestState::Closed);
        assert_eq!(
            api_root(&github).unwrap().as_str(),
            "https://ghe.example.com/api/v3"
        );
    }

    #[test]
    fn foreign_links_and_provider_errors_fail_closed() {
        let github = provider(
            GitProviderKind::GitHub,
            "github.com",
            "https://api.github.com",
        );
        let foreign = ForgeHttpResponse {
            status: 201,
            body: serde_json::to_vec(
                &json!({"number": 1, "html_url": "https://evil.example/pull/1", "state": "open"}),
            )
            .unwrap(),
        };
        assert_eq!(
            parse_pull_request(ForgeKind::GitHub, &github, &foreign).unwrap_err(),
            GitOperationError::Unavailable
        );
        for (status, error) in [
            (401, GitOperationError::AuthenticationFailed),
            (403, GitOperationError::Forbidden),
            (404, GitOperationError::NotFound),
            (422, GitOperationError::Conflict),
            (500, GitOperationError::Unavailable),
        ] {
            let response = ForgeHttpResponse {
                status,
                body: b"{}".to_vec(),
            };
            assert_eq!(
                parse_pull_request(ForgeKind::GitHub, &github, &response).unwrap_err(),
                error
            );
        }
    }

    #[test]
    fn drafts_and_repository_paths_are_validated() {
        assert_eq!(
            repository_path("https://github.com/acme/app.git").unwrap(),
            "acme/app"
        );
        assert_eq!(
            repository_path("https://gitlab.com/a/b/c").unwrap(),
            "a/b/c"
        );
        assert!(repository_path("https://github.com/acme").is_err());
        let mut invalid = draft();
        invalid.target_branch = "feature/login";
        assert_eq!(
            validate_draft(&invalid),
            Err(GitOperationError::InvalidInput)
        );
        invalid = draft();
        invalid.title = "   ";
        assert_eq!(
            validate_draft(&invalid),
            Err(GitOperationError::InvalidInput)
        );
        assert_eq!(
            ForgeKind::for_provider(GitProviderKind::Generic),
            Err(GitOperationError::Forbidden)
        );
    }
}
