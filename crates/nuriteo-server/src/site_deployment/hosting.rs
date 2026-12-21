//! The wildcard origin that serves Nuriteo-hosted sites.

use url::{Host, Url};

/// Environment variable naming the sites base URL, for example
/// `https://sites.example-run.net`. Each site is served on
/// `<label>.<host>`; unset disables Nuriteo hosting (Netlify and Vercel
/// deployments still work).
pub const SITES_BASE_URL: &str = "NURITEO_SITES_BASE_URL";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SiteHosting {
    scheme: String,
    host: String,
    port: Option<u16>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SiteHostingError {
    /// Not an absolute `https` URL (or `http` on a loopback or `.localhost`
    /// host) with only a host and optional port.
    InvalidUrl,
    /// The sites domain equals, contains or sits under the application host,
    /// so site pages would be same-site with the application.
    SameSiteAsApplication,
}

impl SiteHostingError {
    /// Configuration message for this rejection.
    #[must_use]
    pub const fn requirement(self) -> &'static str {
        match self {
            Self::InvalidUrl => {
                "must be an https origin with a DNS host (http only for .localhost) and no path"
            }
            Self::SameSiteAsApplication => {
                "must not equal, contain or sit under the application host"
            }
        }
    }
}

impl SiteHosting {
    /// Parses the base URL and refuses one that shares the application's
    /// host. Separation by registrable domain is the operator's job and is
    /// documented; this check catches the plain misconfigurations.
    pub fn parse(value: &str, application: &Url) -> Result<Self, SiteHostingError> {
        let url = Url::parse(value).map_err(|_| SiteHostingError::InvalidUrl)?;
        let Some(Host::Domain(host)) = url.host() else {
            return Err(SiteHostingError::InvalidUrl);
        };
        let host = host.trim_end_matches('.').to_ascii_lowercase();
        let local = host == "localhost" || host.ends_with(".localhost");
        let scheme_ok = url.scheme() == "https" || (url.scheme() == "http" && local);
        if !scheme_ok
            || !url.username().is_empty()
            || url.password().is_some()
            || !(url.path().is_empty() || url.path() == "/")
            || url.query().is_some()
            || url.fragment().is_some()
            || !host.contains('.')
            || host.len() > 190
        {
            return Err(SiteHostingError::InvalidUrl);
        }
        if let Some(Host::Domain(application_host)) = application.host() {
            let application_host = application_host.to_ascii_lowercase();
            // `localhost` itself is only for development, where a
            // `sites.localhost` origin under it is the documented setup.
            let nested =
                host.ends_with(&format!(".{application_host}")) && application_host != "localhost";
            if application_host == host || application_host.ends_with(&format!(".{host}")) || nested
            {
                return Err(SiteHostingError::SameSiteAsApplication);
            }
        }
        Ok(Self {
            scheme: url.scheme().to_owned(),
            host,
            port: url.port(),
        })
    }

    /// The origin that serves `label`.
    #[must_use]
    pub fn origin_for(&self, label: &str) -> String {
        match self.port {
            Some(port) => format!("{}://{label}.{}:{port}", self.scheme, self.host),
            None => format!("{}://{label}.{}", self.scheme, self.host),
        }
    }

    #[must_use]
    pub fn host(&self) -> &str {
        &self.host
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app() -> Url {
        Url::parse("https://studio.example.com").unwrap()
    }

    #[test]
    fn accepts_separate_https_domains_and_local_http() {
        let hosting = SiteHosting::parse("https://sites.example-run.net/", &app()).unwrap();
        assert_eq!(
            hosting.origin_for("app-abcdefgh"),
            "https://app-abcdefgh.sites.example-run.net"
        );
        let local = SiteHosting::parse(
            "http://sites.localhost:3100",
            &Url::parse("http://localhost:3100").unwrap(),
        )
        .unwrap();
        assert_eq!(
            local.origin_for("x-abcdefgh"),
            "http://x-abcdefgh.sites.localhost:3100"
        );
    }

    #[test]
    fn rejects_unsafe_urls() {
        for value in [
            "http://sites.example-run.net",
            "https://sites.example-run.net/path",
            "https://user@sites.example-run.net",
            "https://127.0.0.1",
            "https://localhost",
            "ftp://sites.example-run.net",
            "not a url",
        ] {
            assert_eq!(
                SiteHosting::parse(value, &app()),
                Err(SiteHostingError::InvalidUrl),
                "{value}"
            );
        }
        for value in [
            "https://studio.example.com",
            "https://sites.studio.example.com",
        ] {
            assert_eq!(
                SiteHosting::parse(value, &app()),
                Err(SiteHostingError::SameSiteAsApplication),
                "{value}"
            );
        }
    }
}
