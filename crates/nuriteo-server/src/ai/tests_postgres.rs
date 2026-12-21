//! End-to-end check of the AI assistant through the real router, against a
//! TLS PostgreSQL fixture and a mock Anthropic-style provider.
//! Run with `tests/fixtures/postgres-ai-assistant/run.sh`.

use std::fs;
use std::time::Duration;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::header::{CONTENT_TYPE, COOKIE, ETAG, IF_MATCH, ORIGIN, SET_COOKIE};
use axum::http::{Method, Request, Response, StatusCode};
use serde_json::{Value, json};
use tower::ServiceExt;
use url::Url;

use super::tests::{ANTHROPIC_STREAM, mock_provider};
use super::*;
use crate::app::build_router_with_site_deployment_service;
use crate::auth::{AuthPolicy, AuthService};
use crate::config::InstanceSettingBootstrap;
use crate::database::{
    DatabasePool, DatabasePoolConfig, DatabaseTlsConfig, MigrationOptions, run_embedded_migrations,
};
use crate::health::HealthService;
use crate::identity::SessionPolicy;
use crate::instance_settings::InstanceSettingsRepository;
use crate::integration::MasterKeyring;

const ORIGIN_VALUE: &str = "http://localhost:3000";
const PASSWORD: &str = "correct horse battery staple";
const PASSWORD_HASH: &str = "$argon2id$v=19$m=19456,t=2,p=1$a25vd24tc2FsdC12YWx1ZQ$yERZcGD1B/gLkNTYDHwutSjFbbs93oG/oqH/OErHrm0";
const ADMIN: &str = "0199ee6c-c777-7000-8000-00000000a001";
const WRITER: &str = "0199ee6c-c777-7000-8000-00000000a002";
const OUTSIDER: &str = "0199ee6c-c777-7000-8000-00000000a003";
const SCOPE: &str = "0199ee6c-c777-7000-8000-00000000a010";
const PROJECT: &str = "0199ee6c-c777-7000-8000-00000000a020";
const ARCHIVED: &str = "0199ee6c-c777-7000-8000-00000000a021";
const API_KEY: &str = "sk-ant-e2e-secret-0123456789";

struct Browser {
    cookie: String,
    csrf: String,
}

async fn pool() -> DatabasePool {
    let url = std::env::var("NURITEO_TEST_DATABASE_URL").unwrap();
    let ca = fs::read(std::env::var("NURITEO_TEST_DATABASE_CA").unwrap()).unwrap();
    DatabasePool::connect(
        DatabasePoolConfig::new(
            url,
            0,
            8,
            Duration::from_secs(5),
            Duration::from_secs(2),
            DatabaseTlsConfig::verify_full(None, Some(ca), None).unwrap(),
        )
        .unwrap(),
    )
    .await
    .unwrap()
}

async fn execute(pool: &DatabasePool, sql: &str) {
    sqlx::raw_sql(sqlx::AssertSqlSafe(sql.to_owned()))
        .execute(&mut *pool.acquire().await.unwrap())
        .await
        .unwrap();
}

async fn scalar_i64(pool: &DatabasePool, sql: &str) -> i64 {
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.to_owned()))
        .fetch_one(&mut *pool.acquire().await.unwrap())
        .await
        .unwrap()
}

fn router(pool: &DatabasePool) -> Router {
    let url = Url::parse(ORIGIN_VALUE).unwrap();
    let keyring = MasterKeyring::test(1, &[(1, [42; 32])]);
    let auth = AuthService::production(
        pool.clone(),
        &url,
        AuthPolicy::default(),
        SessionPolicy::default(),
    )
    .unwrap();
    let mfa = crate::mfa::MfaHttpService::production(
        pool.clone(),
        &url,
        keyring.clone(),
        SessionPolicy::default(),
    )
    .unwrap();
    let ai =
        AiHttpService::production(pool.clone(), &url, keyring, SessionPolicy::default()).unwrap();
    build_router_with_site_deployment_service(
        HealthService::unconfigured(),
        auth,
        crate::invitations::InvitationHttpService::unconfigured(),
        crate::organization::OrganizationHttpService::unconfigured(),
        crate::project::ProjectHttpService::unconfigured(),
        crate::save::SaveHttpService::unconfigured(),
        crate::setup::SetupStatusService::unconfigured(),
        crate::admin::AdminHttpService::unconfigured(),
        crate::team::TeamHttpService::unconfigured(),
        mfa,
        crate::notification::NotificationHttpService::unconfigured(),
        crate::access_token::AccessTokenManagementService::unconfigured(),
        crate::oidc::OidcHttpService::unconfigured(),
        crate::registry_gateway::RegistryHttpService::unconfigured(),
        crate::published_example::PublishedExampleHttpService::unconfigured(),
        crate::git_operations::GitHttpService::unconfigured(),
        crate::integration_ca::IntegrationCaHttpService::unconfigured(),
        ai,
        crate::site_deployment::SiteDeploymentHttpService::unconfigured(),
    )
}

async fn login(router: &Router, email: &str) -> Browser {
    let response = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/v1/auth/sessions")
                .header(CONTENT_TYPE, "application/json")
                .header(ORIGIN, ORIGIN_VALUE)
                .body(Body::from(
                    json!({"email": email, "password": PASSWORD}).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT, "login {email}");
    let pairs: Vec<String> = response
        .headers()
        .get_all(SET_COOKIE)
        .iter()
        .map(|value| {
            value
                .to_str()
                .unwrap()
                .split(';')
                .next()
                .unwrap()
                .to_owned()
        })
        .collect();
    let csrf = pairs
        .iter()
        .find_map(|pair| pair.strip_prefix("nuriteo_dev_csrf="))
        .unwrap()
        .to_owned();
    Browser {
        cookie: pairs.join("; "),
        csrf,
    }
}

async fn send(
    router: &Router,
    browser: &Browser,
    method: Method,
    uri: &str,
    body: Option<Value>,
    if_match: Option<&str>,
) -> Response<Body> {
    let mut builder = Request::builder()
        .method(method.clone())
        .uri(uri)
        .header(COOKIE, &browser.cookie);
    if method != Method::GET {
        builder = builder
            .header(ORIGIN, ORIGIN_VALUE)
            .header("x-csrf-token", &browser.csrf);
    }
    if let Some(value) = if_match {
        builder = builder.header(IF_MATCH, value);
    }
    let body = match body {
        Some(value) => {
            builder = builder.header(CONTENT_TYPE, "application/json");
            Body::from(value.to_string())
        }
        None => Body::empty(),
    };
    router
        .clone()
        .oneshot(builder.body(body).unwrap())
        .await
        .unwrap()
}

async fn text(response: Response<Body>) -> String {
    String::from_utf8(
        to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap()
            .to_vec(),
    )
    .unwrap()
}

fn chat_uri(project: &str) -> String {
    format!("/api/v1/workspaces/users/{WRITER}/projects/{project}/ai/chat")
}

fn chat_body() -> Value {
    json!({
        "messages": [{"role": "user", "content": "제목을 바꿔 줘"}],
        "context": {"openFile": {"path": "src/App.tsx", "content": "export default 1;"}}
    })
}

fn settings_body(base_url: &str, extra: Value) -> Value {
    let mut body = json!({
        "enabled": true,
        "provider": "anthropic",
        "baseUrl": base_url,
        "model": "claude-opus-5-5",
        "maxOutputTokens": 4096,
        "requestsPerHour": 2,
        "tokensPerDay": 100000,
        "inlineCompletionEnabled": false
    });
    for (key, value) in extra.as_object().unwrap() {
        body[key] = value.clone();
    }
    body
}

#[tokio::test]
#[ignore = "requires tests/fixtures/postgres-ai-assistant/run.sh"]
async fn ai_assistant_end_to_end_with_mock_provider() {
    let pool = pool().await;
    execute(&pool, "DROP SCHEMA public CASCADE; CREATE SCHEMA public;").await;
    let report = run_embedded_migrations(
        &pool,
        MigrationOptions::new(Duration::from_secs(5), Duration::from_secs(30)).unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(report.latest_version, Some(56));
    InstanceSettingsRepository::new(pool.clone(), Duration::from_secs(5))
        .unwrap()
        .materialize(&InstanceSettingBootstrap::empty())
        .await
        .unwrap();
    execute(
        &pool,
        &format!(
            "INSERT INTO users (id,email,normalized_email,display_name,is_instance_admin) VALUES
               ('{ADMIN}','admin@example.test','admin@example.test','Admin',true),
               ('{WRITER}','writer@example.test','writer@example.test','Writer',false),
               ('{OUTSIDER}','out@example.test','out@example.test','Outsider',false);
             INSERT INTO local_password_credentials (user_id,password_verifier) VALUES
               ('{ADMIN}','{PASSWORD_HASH}'),('{WRITER}','{PASSWORD_HASH}'),('{OUTSIDER}','{PASSWORD_HASH}');
             INSERT INTO storage_scopes (id,owner_user_id) VALUES ('{SCOPE}','{WRITER}');
             INSERT INTO projects (id,owner_user_id,storage_scope_id,slug,name) VALUES
               ('{PROJECT}','{WRITER}','{SCOPE}','app','App'),
               ('{ARCHIVED}','{WRITER}','{SCOPE}','old','Old');
             UPDATE projects SET state='archived',archived_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP,lock_version=lock_version+1 WHERE id='{ARCHIVED}';"
        ),
    )
    .await;
    let (provider_url, captured) = mock_provider(
        "/v1/messages",
        StatusCode::OK,
        ANTHROPIC_STREAM.to_vec(),
        Duration::from_millis(1),
    )
    .await;
    let provider_url = provider_url.to_string();
    let router = router(&pool);
    let admin = login(&router, "admin@example.test").await;
    let writer = login(&router, "writer@example.test").await;
    let outsider = login(&router, "out@example.test").await;

    // Off by default; only administrators read the settings.
    let response = send(
        &router,
        &writer,
        Method::GET,
        "/api/v1/admin/ai-settings",
        None,
        None,
    )
    .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let response = send(
        &router,
        &admin,
        Method::GET,
        "/api/v1/admin/ai-settings",
        None,
        None,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[ETAG], "\"ai-settings-v1\"");
    let view: Value = serde_json::from_str(&text(response).await).unwrap();
    assert_eq!(
        (view["enabled"].clone(), view["hasApiKey"].clone()),
        (json!(false), json!(false))
    );
    let status = send(
        &router,
        &writer,
        Method::GET,
        "/api/v1/ai/status",
        None,
        None,
    )
    .await;
    assert!(text(status).await.contains("\"enabled\":false"));
    let response = send(
        &router,
        &writer,
        Method::POST,
        &chat_uri(PROJECT),
        Some(chat_body()),
        None,
    )
    .await;
    assert_eq!(response.status(), StatusCode::CONFLICT, "disabled");

    // Enabling Anthropic needs a key; the stored key is sealed and never echoed.
    let response = send(
        &router,
        &admin,
        Method::PUT,
        "/api/v1/admin/ai-settings",
        Some(settings_body(&provider_url, json!({}))),
        Some("\"ai-settings-v1\""),
    )
    .await;
    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let response = send(
        &router,
        &admin,
        Method::PUT,
        "/api/v1/admin/ai-settings",
        Some(settings_body(&provider_url, json!({"apiKey": API_KEY}))),
        Some("\"ai-settings-v1\""),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[ETAG], "\"ai-settings-v2\"");
    let body = text(response).await;
    assert!(
        body.contains("\"hasApiKey\":true") && !body.contains(API_KEY),
        "{body}"
    );
    let response = send(
        &router,
        &admin,
        Method::PUT,
        "/api/v1/admin/ai-settings",
        Some(settings_body(&provider_url, json!({}))),
        Some("\"ai-settings-v1\""),
    )
    .await;
    assert_eq!(response.status(), StatusCode::PRECONDITION_FAILED);
    let leaked = scalar_i64(&pool, &format!(
        "SELECT count(*) FROM integration_credentials WHERE position('{API_KEY}'::bytea IN ciphertext) > 0"
    )).await;
    assert_eq!(leaked, 0);
    assert_eq!(
        scalar_i64(
            &pool,
            "SELECT count(*) FROM audit_events WHERE action_code='ai.settings_updated'"
        )
        .await,
        1
    );

    // Permission: owner can chat, outsiders see 404, archived Projects 403.
    let response = send(
        &router,
        &outsider,
        Method::POST,
        &chat_uri(PROJECT),
        Some(chat_body()),
        None,
    )
    .await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    let response = send(
        &router,
        &writer,
        Method::POST,
        &chat_uri(ARCHIVED),
        Some(chat_body()),
        None,
    )
    .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);

    let response = send(
        &router,
        &writer,
        Method::POST,
        &chat_uri(PROJECT),
        Some(chat_body()),
        None,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(
        response.headers()[CONTENT_TYPE]
            .to_str()
            .unwrap()
            .starts_with("text/event-stream")
    );
    let stream = text(response).await;
    assert!(
        stream.contains("event: edit\ndata: {\"edit\":{\"blocks\""),
        "{stream}"
    );
    assert!(stream.ends_with("event: done\ndata: {\"stopReason\":\"tool_use\"}\n\n"));
    assert!(!stream.contains(API_KEY));
    let headers = captured.headers.lock().unwrap().clone().unwrap();
    assert_eq!(headers["x-api-key"], API_KEY);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(
        scalar_i64(
            &pool,
            &format!(
        "SELECT count(*) FROM ai_usage_events WHERE user_id='{WRITER}' AND status='succeeded'
           AND input_tokens=120 AND output_tokens=42 AND edit_count=1 AND project_id='{PROJECT}'"
    )
        )
        .await,
        1
    );

    // Per-user quota: two requests per hour.
    let response = send(
        &router,
        &writer,
        Method::POST,
        &chat_uri(PROJECT),
        Some(chat_body()),
        None,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let _ = text(response).await;
    let response = send(
        &router,
        &writer,
        Method::POST,
        &chat_uri(PROJECT),
        Some(chat_body()),
        None,
    )
    .await;
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    let status = text(
        send(
            &router,
            &writer,
            Method::GET,
            "/api/v1/ai/status",
            None,
            None,
        )
        .await,
    )
    .await;
    assert!(
        status.contains("\"requestsLastHour\":2") && status.contains("\"enabled\":true"),
        "{status}"
    );
    let admin_view = text(
        send(
            &router,
            &admin,
            Method::GET,
            "/api/v1/admin/ai-settings",
            None,
            None,
        )
        .await,
    )
    .await;
    assert!(admin_view.contains("\"requests\":2"), "{admin_view}");

    // Clearing the key while enabled is rejected; disabling and clearing works.
    let response = send(
        &router,
        &admin,
        Method::PUT,
        "/api/v1/admin/ai-settings",
        Some(settings_body(&provider_url, json!({"clearApiKey": true}))),
        Some("\"ai-settings-v2\""),
    )
    .await;
    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let response = send(
        &router,
        &admin,
        Method::PUT,
        "/api/v1/admin/ai-settings",
        Some(settings_body(
            &provider_url,
            json!({"clearApiKey": true, "enabled": false}),
        )),
        Some("\"ai-settings-v2\""),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(text(response).await.contains("\"hasApiKey\":false"));
    assert_eq!(
        scalar_i64(
            &pool,
            "SELECT count(*) FROM integration_credentials WHERE integration_type='ai'"
        )
        .await,
        0
    );
}
