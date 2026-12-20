//! Netlify and Vercel deploy APIs, driven with a user-owned access token.
//!
//! Both providers use a digest-first protocol: the client announces every
//! file with its SHA-1 and uploads only the content the provider lacks. The
//! bytes come from the deployment Nuriteo already stored, so a deployment to
//! a provider is the same immutable build output as a Nuriteo-hosted one.

use std::{collections::BTreeMap, fmt, future::Future, time::Duration};

use bytes::Bytes;
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use reqwest::{Client, Method, StatusCode, header};
use serde::Deserialize;
use serde_json::{Value, json};
use url::Url;

use crate::integration::SecretValue;

const NETLIFY_API: &str = "https://api.netlify.com";
const VERCEL_API: &str = "https://api.vercel.com";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_RESPONSE_BYTES: usize = 1024 * 1024;
/// Path characters kept literal in a Netlify file URL; everything else is
/// percent-encoded segment by segment.
const PATH_SEGMENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'~');

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum DeployProvider {
    Netlify,
    Vercel,
}

impl DeployProvider {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Netlify => "netlify",
            Self::Vercel => "vercel",
        }
    }

    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "netlify" => Some(Self::Netlify),
            "vercel" => Some(Self::Vercel),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProviderError {
    /// The provider refused the token.
    Unauthorized,
    /// The remembered provider site or project no longer exists.
    SiteMissing,
    /// The provider rejected the request (quota, validation, rate limit).
    Rejected,
    /// The provider could not be reached or timed out.
    Unavailable,
    /// The provider answered with something this client cannot trust.
    InvalidResponse,
    /// Reading the stored deployment files failed.
    StorageUnavailable,
}

impl ProviderError {
    /// Stable code recorded on a failed deployment and shown to the user.
    #[must_use]
    pub const fn code(self) -> &'static str {
        match self {
            Self::Unauthorized => "provider_unauthorized",
            Self::SiteMissing => "provider_site_missing",
            Self::Rejected => "provider_rejected",
            Self::Unavailable => "provider_unavailable",
            Self::InvalidResponse => "provider_invalid_response",
            Self::StorageUnavailable => "storage_unavailable",
        }
    }
}

impl fmt::Display for ProviderError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.code())
    }
}

impl std::error::Error for ProviderError {}

/// One file announced to a provider.
#[derive(Clone, Debug)]
pub struct ProviderFile {
    /// Relative path without a leading slash.
    pub path: String,
    pub sha1: [u8; 20],
    pub size: u64,
    pub source: ProviderFileSource,
}

#[derive(Clone, Debug)]
pub enum ProviderFileSource {
    /// Stored deployment object, addressed by its SHA-256.
    Stored([u8; 32]),
    /// Generated configuration such as Netlify `_redirects`.
    Inline(Bytes),
}

impl ProviderFile {
    #[must_use]
    pub fn inline(path: &str, bytes: Bytes) -> Self {
        use sha1::{Digest as _, Sha1};
        Self {
            path: path.to_owned(),
            sha1: Sha1::digest(&bytes).into(),
            size: bytes.len() as u64,
            source: ProviderFileSource::Inline(bytes),
        }
    }
}

/// Reads stored deployment objects on demand, one at a time.
pub trait StoredFileReader: Sync {
    fn read(&self, sha256: [u8; 32]) -> impl Future<Output = Result<Bytes, ProviderError>> + Send;
}

/// What a provider deployment produced.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExternalDeployment {
    /// Netlify site id or Vercel project name, remembered for the next deploy.
    pub site_ref: String,
    pub deployment_id: String,
    pub url: String,
}

#[derive(Clone)]
pub struct HttpDeployProvider {
    client: Client,
    netlify: Url,
    vercel: Url,
}

impl fmt::Debug for HttpDeployProvider {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("HttpDeployProvider")
            .field("netlify", &self.netlify.as_str())
            .field("vercel", &self.vercel.as_str())
            .finish_non_exhaustive()
    }
}

impl HttpDeployProvider {
    /// The public Netlify and Vercel APIs over HTTPS only.
    pub fn production() -> Result<Self, ProviderError> {
        Self::build(
            Url::parse(NETLIFY_API).map_err(|_| ProviderError::Unavailable)?,
            Url::parse(VERCEL_API).map_err(|_| ProviderError::Unavailable)?,
            true,
        )
    }

    /// Points both providers at other base URLs, such as a local mock in
    /// tests. Plain HTTP is accepted only for loopback hosts.
    pub fn with_endpoints(netlify: Url, vercel: Url) -> Result<Self, ProviderError> {
        for url in [&netlify, &vercel] {
            let loopback = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
            if url.scheme() != "https" && !(url.scheme() == "http" && loopback) {
                return Err(ProviderError::Unavailable);
            }
        }
        Self::build(netlify, vercel, false)
    }

    fn build(netlify: Url, vercel: Url, https_only: bool) -> Result<Self, ProviderError> {
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .https_only(https_only)
            .build()
            .map_err(|_| ProviderError::Unavailable)?;
        Ok(Self {
            client,
            netlify,
            vercel,
        })
    }

    /// Checks the token and returns the account name to show beside it.
    pub async fn verify(
        &self,
        provider: DeployProvider,
        token: &SecretValue,
    ) -> Result<String, ProviderError> {
        match provider {
            DeployProvider::Netlify => {
                let user: NetlifyUser = self
                    .json(Method::GET, self.netlify_url("api/v1/user")?, token, None)
                    .await?;
                account_name([user.full_name, user.email, user.slug])
            }
            DeployProvider::Vercel => {
                let body: VercelUserResponse = self
                    .json(Method::GET, self.vercel_url("v2/user")?, token, None)
                    .await?;
                account_name([body.user.username, body.user.name, body.user.email])
            }
        }
    }

    /// Deploys `files` and returns the resulting URL. `site_ref` is the
    /// Netlify site or Vercel project remembered from an earlier deploy.
    pub async fn deploy<R: StoredFileReader>(
        &self,
        provider: DeployProvider,
        token: &SecretValue,
        site_ref: Option<&str>,
        name: &str,
        files: &[ProviderFile],
        reader: &R,
    ) -> Result<ExternalDeployment, ProviderError> {
        match provider {
            DeployProvider::Netlify => self.deploy_netlify(token, site_ref, files, reader).await,
            DeployProvider::Vercel => self.deploy_vercel(token, name, files, reader).await,
        }
    }

    async fn deploy_netlify<R: StoredFileReader>(
        &self,
        token: &SecretValue,
        site_ref: Option<&str>,
        files: &[ProviderFile],
        reader: &R,
    ) -> Result<ExternalDeployment, ProviderError> {
        let digests: BTreeMap<String, String> = files
            .iter()
            .map(|file| (format!("/{}", file.path), hex(&file.sha1)))
            .collect();
        let body = json!({ "files": digests });
        let (site_id, deploy) = match site_ref {
            Some(site_id) => match self.create_netlify_deploy(token, site_id, &body).await {
                Err(ProviderError::SiteMissing) => {
                    let site_id = self.create_netlify_site(token).await?;
                    let deploy = self.create_netlify_deploy(token, &site_id, &body).await?;
                    (site_id, deploy)
                }
                result => (site_id.to_owned(), result?),
            },
            None => {
                let site_id = self.create_netlify_site(token).await?;
                let deploy = self.create_netlify_deploy(token, &site_id, &body).await?;
                (site_id, deploy)
            }
        };
        let deploy_id = provider_id(deploy.id)?;
        let mut uploaded = std::collections::BTreeSet::new();
        for file in files {
            let digest = hex(&file.sha1);
            if !deploy.required.contains(&digest) || !uploaded.insert(digest) {
                continue;
            }
            let bytes = read_file(file, reader).await?;
            let encoded: Vec<String> = file
                .path
                .split('/')
                .map(|segment| utf8_percent_encode(segment, PATH_SEGMENT).to_string())
                .collect();
            let url = self.netlify_url(&format!(
                "api/v1/deploys/{deploy_id}/files/{}",
                encoded.join("/")
            ))?;
            self.send(
                self.client
                    .put(url)
                    .bearer_auth(expose(token)?)
                    .header(header::CONTENT_TYPE, "application/octet-stream")
                    .body(bytes),
            )
            .await?;
        }
        let url = deploy
            .ssl_url
            .or(deploy.deploy_ssl_url)
            .ok_or(ProviderError::InvalidResponse)?;
        Ok(ExternalDeployment {
            site_ref: provider_id(site_id)?,
            deployment_id: deploy_id,
            url: https_url(&url)?,
        })
    }

    async fn create_netlify_site(&self, token: &SecretValue) -> Result<String, ProviderError> {
        let site: NetlifySite = self
            .json(
                Method::POST,
                self.netlify_url("api/v1/sites")?,
                token,
                Some(&json!({})),
            )
            .await?;
        provider_id(site.id)
    }

    async fn create_netlify_deploy(
        &self,
        token: &SecretValue,
        site_id: &str,
        body: &Value,
    ) -> Result<NetlifyDeploy, ProviderError> {
        let site_id = provider_id(site_id.to_owned())?;
        self.json(
            Method::POST,
            self.netlify_url(&format!("api/v1/sites/{site_id}/deploys"))?,
            token,
            Some(body),
        )
        .await
    }

    async fn deploy_vercel<R: StoredFileReader>(
        &self,
        token: &SecretValue,
        name: &str,
        files: &[ProviderFile],
        reader: &R,
    ) -> Result<ExternalDeployment, ProviderError> {
        let mut uploaded = std::collections::BTreeSet::new();
        for file in files {
            let digest = hex(&file.sha1);
            if !uploaded.insert(digest.clone()) {
                continue;
            }
            let bytes = read_file(file, reader).await?;
            self.send(
                self.client
                    .post(self.vercel_url("v2/files")?)
                    .bearer_auth(expose(token)?)
                    .header(header::CONTENT_TYPE, "application/octet-stream")
                    .header("x-vercel-digest", digest)
                    .body(bytes),
            )
            .await?;
        }
        let manifest: Vec<Value> = files
            .iter()
            .map(|file| json!({ "file": file.path, "sha": hex(&file.sha1), "size": file.size }))
            .collect();
        let body = json!({
            "name": name,
            "files": manifest,
            "target": "production",
            "projectSettings": {
                "framework": null,
                "buildCommand": null,
                "installCommand": null,
                "outputDirectory": null,
            },
        });
        let mut url = self.vercel_url("v13/deployments")?;
        url.query_pairs_mut()
            .append_pair("skipAutoDetectionConfirmation", "1");
        let deployment: VercelDeployment = self.json(Method::POST, url, token, Some(&body)).await?;
        let host = deployment.url.trim_start_matches("https://");
        Ok(ExternalDeployment {
            site_ref: name.to_owned(),
            deployment_id: provider_id(deployment.id)?,
            url: https_url(&format!("https://{host}"))?,
        })
    }

    async fn json<T: for<'de> Deserialize<'de>>(
        &self,
        method: Method,
        url: Url,
        token: &SecretValue,
        body: Option<&Value>,
    ) -> Result<T, ProviderError> {
        let mut request = self
            .client
            .request(method, url)
            .bearer_auth(expose(token)?)
            .header(header::ACCEPT, "application/json");
        if let Some(body) = body {
            request = request
                .header(header::CONTENT_TYPE, "application/json")
                .body(serde_json::to_vec(body).map_err(|_| ProviderError::InvalidResponse)?);
        }
        let bytes = self.send(request).await?;
        serde_json::from_slice(&bytes).map_err(|_| ProviderError::InvalidResponse)
    }

    async fn send(&self, request: reqwest::RequestBuilder) -> Result<Bytes, ProviderError> {
        let response = request
            .send()
            .await
            .map_err(|_| ProviderError::Unavailable)?;
        let status = response.status();
        if let Some(length) = response.content_length()
            && length > MAX_RESPONSE_BYTES as u64
        {
            return Err(ProviderError::InvalidResponse);
        }
        let bytes = response
            .bytes()
            .await
            .map_err(|_| ProviderError::Unavailable)?;
        if bytes.len() > MAX_RESPONSE_BYTES {
            return Err(ProviderError::InvalidResponse);
        }
        match status {
            status if status.is_success() => Ok(bytes),
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Err(ProviderError::Unauthorized),
            StatusCode::NOT_FOUND => Err(ProviderError::SiteMissing),
            status if status.is_server_error() => Err(ProviderError::Unavailable),
            _ => Err(ProviderError::Rejected),
        }
    }

    fn netlify_url(&self, path: &str) -> Result<Url, ProviderError> {
        self.netlify
            .join(path)
            .map_err(|_| ProviderError::InvalidResponse)
    }

    fn vercel_url(&self, path: &str) -> Result<Url, ProviderError> {
        self.vercel
            .join(path)
            .map_err(|_| ProviderError::InvalidResponse)
    }
}

async fn read_file<R: StoredFileReader>(
    file: &ProviderFile,
    reader: &R,
) -> Result<Bytes, ProviderError> {
    match &file.source {
        ProviderFileSource::Inline(bytes) => Ok(bytes.clone()),
        ProviderFileSource::Stored(sha256) => reader.read(*sha256).await,
    }
}

fn expose(token: &SecretValue) -> Result<&str, ProviderError> {
    std::str::from_utf8(token.expose()).map_err(|_| ProviderError::Unauthorized)
}

fn account_name(candidates: [Option<String>; 3]) -> Result<String, ProviderError> {
    candidates
        .into_iter()
        .flatten()
        .map(|value| value.trim().chars().take(200).collect::<String>())
        .find(|value| !value.is_empty() && !value.chars().any(char::is_control))
        .ok_or(ProviderError::InvalidResponse)
}

fn provider_id(value: String) -> Result<String, ProviderError> {
    if (1..=128).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.' | b':'))
    {
        Ok(value)
    } else {
        Err(ProviderError::InvalidResponse)
    }
}

/// Accepts only an `https` URL with a DNS host, as stored and shown.
fn https_url(value: &str) -> Result<String, ProviderError> {
    let url = Url::parse(value).map_err(|_| ProviderError::InvalidResponse)?;
    let host_ok = url.host_str().is_some_and(|host| {
        !host.is_empty()
            && host
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-'))
    });
    if url.scheme() != "https"
        || !host_ok
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || value.len() > 2048
    {
        return Err(ProviderError::InvalidResponse);
    }
    Ok(url.as_str().trim_end_matches('/').to_owned())
}

#[must_use]
pub(crate) fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    bytes.iter().fold(String::new(), |mut output, byte| {
        let _ = write!(output, "{byte:02x}");
        output
    })
}

#[derive(Deserialize)]
struct NetlifyUser {
    full_name: Option<String>,
    email: Option<String>,
    slug: Option<String>,
}

#[derive(Deserialize)]
struct NetlifySite {
    id: String,
}

#[derive(Deserialize)]
struct NetlifyDeploy {
    id: String,
    #[serde(default)]
    required: Vec<String>,
    ssl_url: Option<String>,
    deploy_ssl_url: Option<String>,
}

#[derive(Deserialize)]
struct VercelUserResponse {
    user: VercelUser,
}

#[derive(Deserialize)]
struct VercelUser {
    username: Option<String>,
    name: Option<String>,
    email: Option<String>,
}

#[derive(Deserialize)]
struct VercelDeployment {
    id: String,
    url: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_values_are_validated() {
        assert_eq!(
            DeployProvider::parse("netlify"),
            Some(DeployProvider::Netlify)
        );
        assert_eq!(DeployProvider::parse("Vercel"), None);
        assert!(provider_id("dpl_abc-1.2:3".into()).is_ok());
        assert!(provider_id("../etc".into()).is_err());
        assert!(provider_id(String::new()).is_err());
        assert_eq!(
            https_url("https://my-site.netlify.app/").unwrap(),
            "https://my-site.netlify.app"
        );
        for invalid in [
            "http://my-site.netlify.app",
            "javascript:alert(1)",
            "https://user:pw@x.app",
            "https://x.app:8443",
        ] {
            assert!(https_url(invalid).is_err(), "{invalid}");
        }
        assert_eq!(
            account_name([None, Some("  ".into()), Some("dev@example.com".into())]).unwrap(),
            "dev@example.com"
        );
        assert!(account_name([None, None, None]).is_err());
    }

    #[test]
    fn endpoints_must_be_https_or_loopback() {
        assert!(
            HttpDeployProvider::with_endpoints(
                Url::parse("http://127.0.0.1:9/").unwrap(),
                Url::parse("https://api.vercel.com").unwrap()
            )
            .is_ok()
        );
        assert!(
            HttpDeployProvider::with_endpoints(
                Url::parse("http://api.netlify.com").unwrap(),
                Url::parse("https://api.vercel.com").unwrap()
            )
            .is_err()
        );
    }
}
