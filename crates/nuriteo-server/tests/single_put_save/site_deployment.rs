#![allow(unused_imports)]
use super::fake_store::*;
use super::postgres_bucket::*;
use super::relay_client::*;
use super::*;

use std::sync::{Arc, Mutex};

use axum::routing::{get, post, put};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use nuriteo_server::app::build_router_with_site_deployments;
use nuriteo_server::integration::{IntegrationRepository, MasterKeyring, SecretValue};
use nuriteo_server::site_deployment::{
    CreateDeployment, DeployProvider, DeploymentFileInput, DeploymentState, DeploymentTarget,
    HttpDeployProvider, ProjectRef, SiteDeploymentError, SiteDeploymentHttpService,
    SiteDeploymentPolicy, SiteDeploymentService, SiteHosting, SiteSettings,
};

const GOOD_TOKEN: &str = "mock-provider-token";

fn audit(actor: &str) -> ProjectAuditContext {
    ProjectAuditContext::new(
        AuditEventId::new(),
        UserId::from_str(actor).unwrap(),
        Some("Deploy Test".into()),
        "site-deployment-integration".into(),
        None,
    )
}

fn personal_project(id: &str) -> ProjectRef {
    ProjectRef {
        owner: ProjectOwner::User(UserId::from_str(USER).unwrap()),
        project_id: ProjectId::from_str(id).unwrap(),
    }
}

fn org_project(id: &str) -> ProjectRef {
    ProjectRef {
        owner: ProjectOwner::Organization(OrganizationId::from_str(ORG).unwrap()),
        project_id: ProjectId::from_str(id).unwrap(),
    }
}

fn digest(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn manifest(files: &[(&str, &[u8])]) -> Vec<DeploymentFileInput> {
    files
        .iter()
        .map(|(path, bytes)| DeploymentFileInput {
            path: (*path).to_owned(),
            size: bytes.len() as u64,
            sha256: digest(bytes),
        })
        .collect()
}

struct FixtureEnv(Vec<(OsString, OsString)>);

impl Environment for FixtureEnv {
    fn entries(&self) -> Vec<(OsString, OsString)> {
        self.0.clone()
    }
}

fn keyring() -> MasterKeyring {
    MasterKeyring::load(
        &FixtureEnv(vec![
            (
                "NURITEO_MASTER_KEY".into(),
                URL_SAFE_NO_PAD.encode([42_u8; 32]).into(),
            ),
            ("NURITEO_MASTER_KEY_VERSION".into(), "1".into()),
        ]),
        &SystemFileReader,
    )
    .unwrap()
}

/// Records provider calls; answers like Netlify and Vercel do.
async fn mock_providers() -> (Url, Arc<Mutex<Vec<String>>>) {
    let calls = Arc::new(Mutex::new(Vec::<String>::new()));
    let authorized = |headers: &axum::http::HeaderMap| {
        headers
            .get("authorization")
            .is_some_and(|value| value == format!("Bearer {GOOD_TOKEN}").as_str())
    };
    let record = {
        let calls = calls.clone();
        move |entry: String| calls.lock().unwrap().push(entry)
    };
    let netlify_user = move |headers: axum::http::HeaderMap| async move {
        if authorized(&headers) {
            (
                StatusCode::OK,
                axum::Json(json!({"full_name": "Mock Netlify"})),
            )
        } else {
            (StatusCode::UNAUTHORIZED, axum::Json(json!({})))
        }
    };
    let create_site = {
        let record = record.clone();
        move || async move {
            record("netlify:create-site".into());
            axum::Json(json!({"id": "site-1"}))
        }
    };
    let create_deploy = {
        let record = record.clone();
        move |axum::extract::Path(site): axum::extract::Path<String>,
              axum::Json(body): axum::Json<Value>| async move {
            let files = body["files"].as_object().unwrap().clone();
            record(format!(
                "netlify:deploy:{site}:{}",
                files.keys().cloned().collect::<Vec<_>>().join(",")
            ));
            let required: Vec<Value> = files.values().cloned().collect();
            axum::Json(json!({
                "id": "deploy-1",
                "required": required,
                "ssl_url": "https://mock-site.netlify.app",
            }))
        }
    };
    let upload_netlify = {
        let record = record.clone();
        move |axum::extract::Path((deploy, path)): axum::extract::Path<(String, String)>,
              body: Bytes| async move {
            record(format!("netlify:file:{deploy}:{path}:{}", body.len()));
            axum::Json(json!({}))
        }
    };
    let vercel_user = move |headers: axum::http::HeaderMap| async move {
        if authorized(&headers) {
            (
                StatusCode::OK,
                axum::Json(json!({"user": {"username": "mock-vercel"}})),
            )
        } else {
            (StatusCode::FORBIDDEN, axum::Json(json!({})))
        }
    };
    let vercel_file = {
        let record = record.clone();
        move |headers: axum::http::HeaderMap, body: Bytes| async move {
            let sha = headers["x-vercel-digest"].to_str().unwrap().to_owned();
            let actual = hex(&<sha1::Sha1 as sha1::Digest>::digest(&body));
            assert_eq!(sha, actual);
            record(format!("vercel:file:{sha}"));
            axum::Json(json!({}))
        }
    };
    let vercel_deploy = {
        let record = record.clone();
        move |axum::Json(body): axum::Json<Value>| async move {
            let files: Vec<String> = body["files"]
                .as_array()
                .unwrap()
                .iter()
                .map(|file| file["file"].as_str().unwrap().to_owned())
                .collect();
            record(format!(
                "vercel:deploy:{}:{}",
                body["name"].as_str().unwrap(),
                files.join(",")
            ));
            axum::Json(json!({"id": "dpl_mock1", "url": "mock-site.vercel.app"}))
        }
    };
    let app = Router::new()
        .route("/api/v1/user", get(netlify_user))
        .route("/api/v1/sites", post(create_site))
        .route("/api/v1/sites/{site}/deploys", post(create_deploy))
        .route(
            "/api/v1/deploys/{deploy}/files/{*path}",
            put(upload_netlify),
        )
        .route("/v2/user", get(vercel_user))
        .route("/v2/files", post(vercel_file))
        .route("/v13/deployments", post(vercel_deploy));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (Url::parse(&format!("http://{address}/")).unwrap(), calls)
}

async fn wait_ready(
    service: &SiteDeploymentService,
    project: &ProjectRef,
    id: Uuid,
) -> nuriteo_server::site_deployment::SiteDeployment {
    for _ in 0..100 {
        let item = service
            .list(UserId::from_str(USER).unwrap(), project)
            .await
            .unwrap()
            .into_iter()
            .find(|item| item.id == id)
            .unwrap();
        if item.state != DeploymentState::Publishing {
            return item;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("deployment {id} did not finish publishing");
}

#[tokio::test]
#[ignore = "requires tests/fixtures/site-deployments/run.sh"]
pub(crate) async fn site_deployments_upload_serve_rollback_and_isolate() {
    let pool = fixture_pool().await;
    reset_and_seed(&pool).await;
    let endpoint = env::var(S3_ENDPOINT_ENV).unwrap();
    let ca_file = env::var(S3_CA_ENV).unwrap();
    create_bucket(&endpoint, &ca_file).await;
    let config = ObjectStorageConfig::load(
        &FixtureEnvironment {
            endpoint,
            ca_file: ca_file.clone(),
        },
        &SystemFileReader,
    )
    .unwrap();
    let store = S3ObjectStore::new(&config, OperationLimits::default())
        .await
        .unwrap();
    let (mock, calls) = mock_providers().await;
    let application = Url::parse(WEB_ORIGIN).unwrap();
    let hosting = SiteHosting::parse("http://sites.localhost:3000", &application).unwrap();
    let policy = SiteDeploymentPolicy {
        max_files: 20,
        max_file_bytes: 32 * 1024,
        max_total_bytes: 48 * 1024,
        max_deployments: 4,
        ..SiteDeploymentPolicy::default()
    };
    let service = SiteDeploymentService::new(
        pool.clone(),
        store.clone(),
        IntegrationRepository::new(pool.clone(), keyring()),
        HttpDeployProvider::with_endpoints(mock.clone(), mock.clone()).unwrap(),
        EffectiveQuota::limited(40_000).unwrap(),
        Some(hosting),
        policy,
    );
    let owner = UserId::from_str(USER).unwrap();
    let project = personal_project(PROJECT_A);

    // The site exists before any deployment, with a stable label.
    let site = service.site(owner, &project).await.unwrap();
    assert!(site.label.starts_with("save-a-"), "{}", site.label);
    assert_eq!(
        site.url.as_deref(),
        Some(format!("http://{}.sites.localhost:3000", site.label).as_str())
    );
    assert!(site.current_deployment_id.is_none());
    assert_eq!(
        service.serve(&site.label, "/").await,
        Err(SiteDeploymentError::NotFound)
    );

    // Upload: the manifest returns every content; bad bytes are refused.
    let index_v1: &[u8] = b"<!doctype html><title>v1</title>";
    let app_js: &[u8] = b"console.log('hi')";
    let not_found: &[u8] = b"<h1>missing</h1>";
    let first = service
        .create(
            &audit(USER),
            &project,
            CreateDeployment {
                target: DeploymentTarget::Nuriteo,
                files: manifest(&[
                    ("index.html", index_v1),
                    ("assets/app.js", app_js),
                    ("404.html", not_found),
                ]),
                spa_fallback: false,
            },
        )
        .await
        .unwrap();
    assert_eq!(first.missing.len(), 3);
    assert_eq!(first.deployment.state, DeploymentState::Uploading);
    let first_id = first.deployment.id;
    assert_eq!(
        service
            .finalize(&audit(USER), &project, first_id, true)
            .await,
        Err(SiteDeploymentError::UploadIncomplete)
    );
    assert_eq!(
        service
            .upload_file(
                owner,
                &project,
                first_id,
                digest(index_v1),
                Bytes::from_static(b"tampered")
            )
            .await,
        Err(SiteDeploymentError::InvalidInput)
    );
    for bytes in [index_v1, app_js, not_found] {
        service
            .upload_file(
                owner,
                &project,
                first_id,
                digest(bytes),
                Bytes::copy_from_slice(bytes),
            )
            .await
            .unwrap();
    }
    // Idempotent re-upload.
    service
        .upload_file(
            owner,
            &project,
            first_id,
            digest(app_js),
            Bytes::copy_from_slice(app_js),
        )
        .await
        .unwrap();
    let ready = service
        .finalize(&audit(USER), &project, first_id, true)
        .await
        .unwrap();
    assert_eq!(ready.state, DeploymentState::Ready);
    assert!(ready.is_current);
    let first_label = ready
        .url
        .as_deref()
        .unwrap()
        .trim_start_matches("http://")
        .split('.')
        .next()
        .unwrap()
        .to_owned();

    // Serve: index, nested files, 404.html and no SPA fallback.
    let served = service.serve(&site.label, "/").await.unwrap();
    assert_eq!((served.status, served.bytes.as_ref()), (200, index_v1));
    assert_eq!(served.content_type, "text/html; charset=utf-8");
    assert!(!served.immutable);
    let served = service.serve(&site.label, "/assets/app.js").await.unwrap();
    assert_eq!(served.bytes.as_ref(), app_js);
    assert!(served.content_type.starts_with("text/javascript"));
    let served = service.serve(&site.label, "/dashboard").await.unwrap();
    assert_eq!((served.status, served.bytes.as_ref()), (404, not_found));
    let served = service.serve(&first_label, "/index.html").await.unwrap();
    assert!(served.immutable);
    assert_eq!(
        service.serve(&site.label, "/../../etc/passwd").await,
        Err(SiteDeploymentError::NotFound)
    );

    // A second deployment with SPA fallback replaces the current one.
    let index_v2: &[u8] = b"<!doctype html><title>v2</title>";
    let second = service
        .create(
            &audit(USER),
            &project,
            CreateDeployment {
                target: DeploymentTarget::Nuriteo,
                files: manifest(&[("index.html", index_v2)]),
                spa_fallback: true,
            },
        )
        .await
        .unwrap();
    service
        .upload_file(
            owner,
            &project,
            second.deployment.id,
            digest(index_v2),
            Bytes::copy_from_slice(index_v2),
        )
        .await
        .unwrap();
    service
        .finalize(&audit(USER), &project, second.deployment.id, true)
        .await
        .unwrap();
    let served = service
        .serve(&site.label, "/dashboard/settings")
        .await
        .unwrap();
    assert_eq!((served.status, served.bytes.as_ref()), (200, index_v2));
    // The immutable URL of the first deployment still serves v1.
    assert_eq!(
        service
            .serve(&first_label, "/")
            .await
            .unwrap()
            .bytes
            .as_ref(),
        index_v1
    );

    // Rollback: promote the first deployment again.
    assert_eq!(
        service
            .delete(&audit(USER), &project, second.deployment.id)
            .await,
        Err(SiteDeploymentError::Conflict)
    );
    let rolled = service
        .promote(&audit(USER), &project, first_id)
        .await
        .unwrap();
    assert!(rolled.is_current);
    assert_eq!(
        service
            .serve(&site.label, "/")
            .await
            .unwrap()
            .bytes
            .as_ref(),
        index_v1
    );
    service
        .delete(&audit(USER), &project, second.deployment.id)
        .await
        .unwrap();
    let audits: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM audit_events WHERE action_code IN \
         ('project.site_deployment_created','project.site_deployment_promoted',\
          'project.site_deployment_deleted')",
    )
    .fetch_one(&mut *pool.acquire().await.unwrap())
    .await
    .unwrap();
    assert_eq!(audits, 4);

    // Limits and quota.
    let big = vec![b'x'; 33 * 1024];
    let limited = |files| CreateDeployment {
        target: DeploymentTarget::Nuriteo,
        files,
        spa_fallback: false,
    };
    assert_eq!(
        service
            .create(
                &audit(USER),
                &project,
                limited(manifest(&[("big.bin", &big)]))
            )
            .await
            .unwrap_err(),
        SiteDeploymentError::LimitExceeded
    );
    let half = vec![b'y'; 22 * 1024];
    let half_b = vec![b'z'; 22 * 1024];
    assert_eq!(
        service
            .create(
                &audit(USER),
                &project,
                limited(manifest(&[("a.bin", &half), ("b.bin", &half_b)]))
            )
            .await
            .unwrap_err(),
        SiteDeploymentError::QuotaExceeded
    );
    assert_eq!(
        service
            .create(
                &audit(USER),
                &project,
                limited(manifest(&[("../evil.html", b"x")]))
            )
            .await
            .unwrap_err(),
        SiteDeploymentError::InvalidInput
    );

    // Permissions: outsiders see nothing, readers cannot deploy.
    assert_eq!(
        service
            .list(UserId::from_str(OUTSIDER).unwrap(), &project)
            .await
            .unwrap_err(),
        SiteDeploymentError::NotFound
    );
    let read_project = org_project(ORG_PROJECT_READ);
    assert!(
        service
            .list(UserId::from_str(ORG_READ).unwrap(), &read_project)
            .await
            .is_ok()
    );
    assert_eq!(
        service
            .create(
                &audit(ORG_READ),
                &read_project,
                limited(manifest(&[("index.html", b"x")]))
            )
            .await
            .unwrap_err(),
        SiteDeploymentError::Forbidden
    );
    assert_eq!(
        service
            .update_site(
                &audit(ORG_READ),
                &read_project,
                SiteSettings {
                    output_directory: "build".into(),
                    build_command: None,
                    spa_fallback: true,
                }
            )
            .await
            .unwrap_err(),
        SiteDeploymentError::Forbidden
    );

    // Netlify and Vercel: tokens are verified, stored encrypted and used.
    assert_eq!(
        service
            .put_credential(
                owner,
                None,
                "deploy-test",
                DeployProvider::Netlify,
                SecretValue::new(b"wrong".to_vec()).unwrap()
            )
            .await
            .unwrap_err(),
        SiteDeploymentError::CredentialRejected
    );
    let other = personal_project(PROJECT_B);
    assert_eq!(
        service
            .create(
                &audit(USER),
                &other,
                CreateDeployment {
                    target: DeploymentTarget::Netlify,
                    files: manifest(&[("index.html", index_v2)]),
                    spa_fallback: true,
                }
            )
            .await
            .unwrap_err(),
        SiteDeploymentError::CredentialMissing
    );
    for provider in [DeployProvider::Netlify, DeployProvider::Vercel] {
        let credential = service
            .put_credential(
                owner,
                None,
                "deploy-test",
                provider,
                SecretValue::new(GOOD_TOKEN.as_bytes().to_vec()).unwrap(),
            )
            .await
            .unwrap();
        assert!(
            credential.account_name.starts_with("Mock")
                || credential.account_name.starts_with("mock")
        );
    }
    let stored: Vec<u8> = sqlx::query_scalar(
        "SELECT c.ciphertext FROM integration_credentials c \
         JOIN user_deploy_credentials u ON u.credential_id=c.id WHERE u.provider='netlify'",
    )
    .fetch_one(&mut *pool.acquire().await.unwrap())
    .await
    .unwrap();
    assert!(
        !stored
            .windows(GOOD_TOKEN.len())
            .any(|window| window == GOOD_TOKEN.as_bytes())
    );
    for (target, expected) in [
        (DeploymentTarget::Netlify, "https://mock-site.netlify.app"),
        (DeploymentTarget::Vercel, "https://mock-site.vercel.app"),
    ] {
        let created = service
            .create(
                &audit(USER),
                &other,
                CreateDeployment {
                    target,
                    files: manifest(&[("index.html", index_v2)]),
                    spa_fallback: true,
                },
            )
            .await
            .unwrap();
        service
            .upload_file(
                owner,
                &other,
                created.deployment.id,
                digest(index_v2),
                Bytes::copy_from_slice(index_v2),
            )
            .await
            .unwrap();
        let publishing = service
            .finalize(&audit(USER), &other, created.deployment.id, true)
            .await
            .unwrap();
        assert_eq!(publishing.state, DeploymentState::Publishing);
        let done = wait_ready(&service, &other, created.deployment.id).await;
        assert_eq!(
            done.state,
            DeploymentState::Ready,
            "{:?}",
            done.failure_code
        );
        assert_eq!(done.url.as_deref(), Some(expected));
        assert!(!done.is_current);
    }
    let calls = calls.lock().unwrap().clone();
    assert!(
        calls.contains(&"netlify:create-site".to_owned()),
        "{calls:?}"
    );
    assert!(
        calls
            .iter()
            .any(|call| call == "netlify:deploy:site-1:/_redirects,/index.html"),
        "{calls:?}"
    );
    assert!(
        calls
            .iter()
            .any(|call| call.starts_with("vercel:deploy:nuriteo-save-b")
                && call.ends_with("index.html,vercel.json")),
        "{calls:?}"
    );
    let remembered: (Option<String>, Option<String>) = sqlx::query_as(
        "SELECT netlify_site_id,vercel_project_name FROM project_sites WHERE project_id=$1::uuid",
    )
    .bind(PROJECT_B)
    .fetch_one(&mut *pool.acquire().await.unwrap())
    .await
    .unwrap();
    assert_eq!(remembered.0.as_deref(), Some("site-1"));
    assert!(remembered.1.is_some());
    service
        .delete_credential(owner, None, "deploy-test", DeployProvider::Netlify)
        .await
        .unwrap();
    assert_eq!(service.list_credentials(owner).await.unwrap().len(), 1);

    // HTTP: session auth, CSRF, binary upload and isolation headers.
    InstanceSettingsRepository::new(pool.clone(), Duration::from_secs(5))
        .unwrap()
        .materialize(&InstanceSettingBootstrap::empty())
        .await
        .unwrap();
    for user in [USER, OUTSIDER, ORG_READ] {
        sqlx::query(
            "INSERT INTO local_password_credentials (user_id,password_verifier) VALUES ($1::uuid,$2)",
        )
        .bind(user)
        .bind(TEST_PASSWORD_HASH)
        .execute(&mut *pool.acquire().await.unwrap())
        .await
        .unwrap();
    }
    let router = build_router_with_site_deployments(
        HealthService::unconfigured(),
        AuthService::production(
            pool.clone(),
            &application,
            AuthPolicy::default(),
            SessionPolicy::default(),
        )
        .unwrap(),
        nuriteo_server::app::MfaHttpService::production(
            pool.clone(),
            &application,
            keyring(),
            SessionPolicy::default(),
        )
        .unwrap(),
        ProjectHttpService::unconfigured(),
        SiteDeploymentHttpService::production(
            pool.clone(),
            &application,
            SessionPolicy::default(),
            service.clone(),
        )
        .unwrap(),
    );
    let owner_browser = version_login(&router, "save@example.test").await;
    let outsider = version_login(&router, "outside@example.test").await;
    let reader = version_login(&router, "org-read@example.test").await;
    let base = format!("/api/v1/workspaces/users/{USER}/projects/{PROJECT_A}");
    let response = version_json_request(
        &router,
        &owner_browser,
        Method::GET,
        &format!("{base}/site"),
        None,
        None,
        Value::Null,
    )
    .await;
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    assert_eq!(
        status,
        StatusCode::OK,
        "{}",
        String::from_utf8_lossy(&bytes)
    );
    let response = version_json_request(
        &router,
        &owner_browser,
        Method::GET,
        &format!("{base}/site"),
        None,
        None,
        Value::Null,
    )
    .await;
    assert_eq!(response.headers()["cache-control"], "private, no-store");
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 1 << 20).await.unwrap()).unwrap();
    assert_eq!(body["hostingAvailable"], true);
    assert_eq!(body["currentDeploymentId"], first_id.to_string());
    let response = version_json_request(
        &router,
        &outsider,
        Method::GET,
        &format!("{base}/deployments"),
        None,
        None,
        Value::Null,
    )
    .await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    let response = version_json_request(
        &router,
        &reader,
        Method::POST,
        &format!("/api/v1/workspaces/organizations/{ORG}/projects/{ORG_PROJECT_READ}/deployments"),
        None,
        None,
        json!({
            "target": "nuriteo",
            "spaFallback": false,
            "files": [{"path": "index.html", "size": 1, "sha256": hex(&digest(b"x"))}],
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);

    let index_v3: &[u8] = b"<!doctype html><title>v3</title>";
    let response = version_json_request(
        &router,
        &owner_browser,
        Method::POST,
        &format!("{base}/deployments"),
        None,
        None,
        json!({
            "target": "nuriteo",
            "spaFallback": false,
            "files": [{"path": "index.html", "size": index_v3.len(), "sha256": hex(&digest(index_v3))}],
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 1 << 20).await.unwrap()).unwrap();
    let id = body["deployment"]["id"].as_str().unwrap().to_owned();
    assert_eq!(body["uploadSha256"], json!([hex(&digest(index_v3))]));
    let upload = |browser: &VersionBrowser, content_type: &'static str, csrf: bool| {
        let mut builder = Request::builder()
            .method(Method::PUT)
            .uri(format!(
                "{base}/deployments/{id}/files/{}",
                hex(&digest(index_v3))
            ))
            .header(CONTENT_TYPE, content_type)
            .header(ORIGIN, WEB_ORIGIN)
            .header(COOKIE, &browser.cookie);
        if csrf {
            builder = builder.header("x-csrf-token", &browser.csrf);
        }
        builder.body(Body::from(index_v3)).unwrap()
    };
    let response = router
        .clone()
        .oneshot(upload(&owner_browser, "application/octet-stream", false))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let response = router
        .clone()
        .oneshot(upload(&owner_browser, "text/plain", true))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
    let response = router
        .clone()
        .oneshot(upload(&owner_browser, "application/octet-stream", true))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    let response = version_json_request(
        &router,
        &owner_browser,
        Method::POST,
        &format!("{base}/deployments/{id}/finalize"),
        None,
        None,
        json!({"promote": true}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);

    let site_file = |path: &str, etag: Option<&str>| {
        let mut builder = Request::builder().uri(format!(
            "/api/v1/site-files/{}?path={}",
            site.label,
            path.replace('/', "%2F")
        ));
        if let Some(etag) = etag {
            builder = builder.header("if-none-match", etag);
        }
        builder.body(Body::empty()).unwrap()
    };
    let response = router.clone().oneshot(site_file("/", None)).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let headers = response.headers().clone();
    assert_eq!(headers["x-content-type-options"], "nosniff");
    assert_eq!(headers["cross-origin-opener-policy"], "same-origin");
    assert_eq!(headers["content-security-policy"], "frame-ancestors 'self'");
    assert_eq!(
        headers["cache-control"],
        "public, max-age=0, must-revalidate"
    );
    assert_eq!(headers["content-type"], "text/html; charset=utf-8");
    assert!(headers.get(SET_COOKIE).is_none());
    assert_eq!(
        to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap()
            .as_ref(),
        index_v3
    );
    let etag = headers[ETAG].to_str().unwrap();
    let response = router
        .clone()
        .oneshot(site_file("/", Some(etag)))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_MODIFIED);
    let response = router
        .clone()
        .oneshot(site_file("/nothing", None))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    assert_eq!(response.headers()["x-content-type-options"], "nosniff");
    let response = router
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/v1/site-files/unknown-abcdefgh?path=%2F")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);

    // Archived Projects stop serving.
    sqlx::query(
        "UPDATE projects SET state='archived', archived_at=CURRENT_TIMESTAMP, \
         updated_at=CURRENT_TIMESTAMP, lock_version=lock_version+1 WHERE id=$1::uuid",
    )
    .bind(PROJECT_A)
    .execute(&mut *pool.acquire().await.unwrap())
    .await
    .unwrap();
    assert_eq!(
        service.serve(&site.label, "/").await,
        Err(SiteDeploymentError::NotFound)
    );
}
