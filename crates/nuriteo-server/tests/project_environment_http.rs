//! Project environment variables and secrets over HTTP against PostgreSQL:
//! who sees what, write-only secrets sealed at rest, the runtime endpoint
//! for Studio injection, limits, and the audit trail.

use std::ffi::OsString;
use std::path::Path;
use std::{env, fs, io, time::Duration};

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE, COOKIE, ETAG, IF_MATCH, ORIGIN, SET_COOKIE};
use axum::http::{Method, Request, Response, StatusCode};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use nuriteo_server::admin::AdminHttpService;
use nuriteo_server::app::{MfaHttpService, build_router_with_mfa_service};
use nuriteo_server::auth::{AuthPolicy, AuthService};
use nuriteo_server::config::{Environment, FileReader};
use nuriteo_server::database::{
    DatabasePool, DatabasePoolConfig, DatabaseTlsConfig, MigrationOptions, run_embedded_migrations,
};
use nuriteo_server::health::HealthService;
use nuriteo_server::identity::{SessionPolicy, UserId};
use nuriteo_server::integration::MasterKeyring;
use nuriteo_server::invitations::InvitationHttpService;
use nuriteo_server::organization::{OrganizationHttpService, OrganizationId};
use nuriteo_server::project::{ProjectHttpPolicy, ProjectHttpService};
use nuriteo_server::save::SaveHttpService;
use nuriteo_server::setup::SetupStatusService;
use nuriteo_server::team::TeamHttpService;
use nuriteo_server::workspace::StorageScopeId;
use serde_json::{Value, json};
use tower::ServiceExt;
use url::Url;

const DATABASE_URL_ENV: &str = "NURITEO_TEST_DATABASE_URL";
const DATABASE_CA_ENV: &str = "NURITEO_TEST_DATABASE_CA";
const ORIGIN_VALUE: &str = "http://localhost:3000";
const REQUEST_ID: &str = "request:project-environment-fixture";
const PASSWORD: &str = "correct horse battery staple";
const PASSWORD_HASH: &str = "$argon2id$v=19$m=19456,t=2,p=1$a25vd24tc2FsdC12YWx1ZQ$yERZcGD1B/gLkNTYDHwutSjFbbs93oG/oqH/OErHrm0";
const SECRET: &str = "s3cr3t-token-value-7f3a";
const PLAIN: &str = "https://api.example.test";

#[tokio::test]
#[ignore = "requires tests/fixtures/postgres-project-environment/run.sh"]
async fn project_environment_is_role_bound_write_only_and_audited() {
    let pool = fixture_pool().await;
    reset_fixture(&pool).await;
    run_embedded_migrations(
        &pool,
        MigrationOptions::new(Duration::from_secs(5), Duration::from_secs(30)).unwrap(),
    )
    .await
    .unwrap();
    let fixture = seed_fixture(&pool).await;
    let router = router(pool.clone());
    let owner = login(&router, "owner@example.test").await;
    let writer = login(&router, "writer@example.test").await;
    let reader = login(&router, "reader@example.test").await;
    let outsider = login(&router, "outsider@example.test").await;

    let collection = format!(
        "/api/v1/workspaces/organizations/{}/projects",
        fixture.organization
    );
    // Project creation and role grants have their own HTTP fixtures; here
    // the rows are seeded directly.
    let project_id = seed_project(&pool, &fixture).await;
    let base = format!("{collection}/{project_id}");
    let environment = format!("{base}/environment");
    let variables = format!("{environment}/variables");

    // Writes: a plain variable and a secret. The secret's value never comes back.
    let plain = request(
        &router,
        &owner,
        Method::POST,
        &variables,
        Some(json!({"name":"API_URL","kind":"plain","value":PLAIN})),
        None,
    )
    .await;
    assert_eq!(plain.status(), StatusCode::OK);
    assert_eq!(plain.headers()[CACHE_CONTROL], "private, no-store");
    assert!(plain.headers().get(ETAG).is_none());
    let secret = request(
        &router,
        &writer,
        Method::POST,
        &variables,
        Some(json!({"name":"API_TOKEN","kind":"secret","value":SECRET})),
        None,
    )
    .await;
    assert_eq!(secret.status(), StatusCode::OK);
    let secret = response_text(secret).await;
    assert!(!secret.contains(SECRET));
    let secret: Value = serde_json::from_str(&secret).unwrap();
    let token = item(&secret, "API_TOKEN");
    assert_eq!(token["kind"], "secret");
    assert!(token["value"].is_null());
    assert_eq!(token["valueBytes"], SECRET.len());
    assert_eq!(item(&secret, "API_URL")["value"], PLAIN);

    // At rest the secret is ciphertext only.
    let (plain_value, ciphertext): (Option<String>, Vec<u8>) = sqlx::query_as(
        "SELECT plain_value,ciphertext FROM project_environment_variables WHERE name='API_TOKEN'",
    )
    .fetch_one(&mut *pool.acquire().await.unwrap())
    .await
    .unwrap();
    assert!(plain_value.is_none());
    assert!(
        !ciphertext
            .windows(SECRET.len())
            .any(|window| window == SECRET.as_bytes())
    );

    // Validation: reserved and malformed names, an empty secret.
    for (body, field, code) in [
        (
            json!({"name":"PATH","kind":"plain","value":"/x"}),
            "name",
            "RESERVED",
        ),
        (
            json!({"name":"NODE_OPTIONS","kind":"plain","value":"--inspect"}),
            "name",
            "RESERVED",
        ),
        (
            json!({"name":"1BAD","kind":"plain","value":"x"}),
            "name",
            "INVALID",
        ),
        (
            json!({"name":"EMPTY","kind":"secret","value":""}),
            "value",
            "REQUIRED",
        ),
    ] {
        let response = request(&router, &owner, Method::POST, &variables, Some(body), None).await;
        assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let body = response_json(response).await;
        assert_eq!(body["errors"][0]["path"], field, "{body}");
        assert_eq!(body["errors"][0]["code"], code, "{body}");
    }

    // Writers see plain values; readers see names only; outsiders see nothing.
    let listed =
        response_json(request(&router, &writer, Method::GET, &environment, None, None).await).await;
    assert_eq!(listed["canEdit"], true);
    assert_eq!(item(&listed, "API_URL")["value"], PLAIN);
    assert!(item(&listed, "API_TOKEN")["value"].is_null());
    let read_only = request(&router, &reader, Method::GET, &environment, None, None).await;
    assert_eq!(read_only.status(), StatusCode::OK);
    let read_only = response_text(read_only).await;
    assert!(!read_only.contains(PLAIN) && !read_only.contains(SECRET));
    let read_only: Value = serde_json::from_str(&read_only).unwrap();
    assert_eq!(read_only["canEdit"], false);
    assert_eq!(read_only["items"].as_array().unwrap().len(), 2);
    assert_problem(
        request(
            &router,
            &reader,
            Method::POST,
            &variables,
            Some(json!({"name":"X","kind":"plain","value":"1"})),
            None,
        )
        .await,
        StatusCode::FORBIDDEN,
    )
    .await;
    assert_problem(
        request(&router, &outsider, Method::GET, &environment, None, None).await,
        StatusCode::NOT_FOUND,
    )
    .await;

    // The runtime environment: writers receive every value, secrets opened;
    // readers and outsiders receive nothing.
    let runtime_path = format!("{base}/runtime-environment");
    let runtime = request(&router, &writer, Method::GET, &runtime_path, None, None).await;
    assert_eq!(runtime.status(), StatusCode::OK);
    assert_eq!(runtime.headers()[CACHE_CONTROL], "private, no-store");
    let runtime = response_json(runtime).await;
    let token = item(&runtime, "API_TOKEN");
    assert_eq!(token["value"], SECRET);
    assert_eq!(token["secret"], true);
    assert_eq!(item(&runtime, "API_URL")["secret"], false);
    assert_problem(
        request(&router, &reader, Method::GET, &runtime_path, None, None).await,
        StatusCode::FORBIDDEN,
    )
    .await;
    assert_problem(
        request(&router, &outsider, Method::GET, &runtime_path, None, None).await,
        StatusCode::NOT_FOUND,
    )
    .await;

    // Import keeps existing names unless asked to overwrite, and is all or nothing.
    let import = format!("{environment}/import");
    let imported = response_json(
        request(
            &router,
            &writer,
            Method::POST,
            &import,
            Some(json!({"kind":"plain","overwrite":false,"items":[
                {"name":"API_URL","value":"changed"},
                {"name":"FEATURE_FLAG","value":"on"}
            ]})),
            None,
        )
        .await,
    )
    .await;
    assert_eq!(item(&imported, "API_URL")["value"], PLAIN);
    assert_eq!(item(&imported, "FEATURE_FLAG")["value"], "on");
    let rejected = request(
        &router,
        &writer,
        Method::POST,
        &import,
        Some(json!({"kind":"plain","overwrite":true,"items":[
            {"name":"OK_ONE","value":"1"},
            {"name":"HOME","value":"/tmp"},
            {"name":"OK_ONE","value":"2"}
        ]})),
        None,
    )
    .await;
    assert_eq!(rejected.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let rejected = response_json(rejected).await;
    assert_eq!(rejected["errors"][0]["path"], "items[1].name");
    assert_eq!(rejected["errors"][1]["code"], "DUPLICATE");
    let big = "x".repeat(32 * 1024);
    let over_total = request(
        &router,
        &writer,
        Method::POST,
        &import,
        Some(json!({"kind":"secret","overwrite":true,"items":
            (0..5).map(|index| json!({"name":format!("BIG_{index}"),"value":big})).collect::<Vec<_>>()
        })),
        None,
    )
    .await;
    assert_eq!(over_total.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(
        response_json(over_total).await["errors"][0]["code"],
        "LIMIT_EXCEEDED"
    );
    assert_eq!(variable_count(&pool).await, 3);

    // Delete, then the name is gone.
    let item_path = format!("{variables}/FEATURE_FLAG");
    let deleted = request(&router, &writer, Method::DELETE, &item_path, None, None).await;
    assert_eq!(deleted.status(), StatusCode::NO_CONTENT);
    assert_problem(
        request(&router, &writer, Method::DELETE, &item_path, None, None).await,
        StatusCode::NOT_FOUND,
    )
    .await;
    assert_problem(
        request(
            &router,
            &reader,
            Method::DELETE,
            &format!("{variables}/API_URL"),
            None,
            None,
        )
        .await,
        StatusCode::FORBIDDEN,
    )
    .await;

    // Every change is audited by name and kind; no value enters the log.
    let audits: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT action_code,target_id,metadata::text FROM audit_events \
         WHERE target_type='project_environment_variable' ORDER BY occurred_at,id",
    )
    .fetch_all(&mut *pool.acquire().await.unwrap())
    .await
    .unwrap();
    let actions = audits
        .iter()
        .map(|(action, target, _)| format!("{action}:{target}"))
        .collect::<Vec<_>>();
    for expected in [
        "project.environment_variable_created:API_URL",
        "project.environment_variable_created:API_TOKEN",
        "project.environment_variable_created:FEATURE_FLAG",
        "project.environment_variable_deleted:FEATURE_FLAG",
    ] {
        assert!(actions.contains(&expected.to_owned()), "{actions:?}");
    }
    assert!(
        !actions
            .iter()
            .any(|action| action.ends_with(":API_URL") && action.contains("updated"))
    );
    let rendered = format!("{audits:?}");
    assert!(!rendered.contains(SECRET) && !rendered.contains(PLAIN));
    assert!(audits.iter().any(|(_, target, metadata)| {
        target == "API_TOKEN" && metadata.replace(' ', "").contains("\"sealed\":true")
    }));

    // An archived project's environment is read-only.
    sqlx::query(
        "UPDATE projects SET state='archived',archived_at=updated_at,lock_version=lock_version+1 \
         WHERE id=$1::uuid",
    )
    .bind(&project_id)
    .execute(&mut *pool.acquire().await.unwrap())
    .await
    .unwrap();
    assert_problem(
        request(
            &router,
            &owner,
            Method::POST,
            &variables,
            Some(json!({"name":"LATE","kind":"plain","value":"1"})),
            None,
        )
        .await,
        StatusCode::CONFLICT,
    )
    .await;

    // Deleting the project deletes its environment.
    sqlx::query("DELETE FROM projects WHERE id=$1::uuid")
        .bind(&project_id)
        .execute(&mut *pool.acquire().await.unwrap())
        .await
        .unwrap();
    assert_eq!(variable_count(&pool).await, 0);

    reset_fixture(&pool).await;
    pool.close(Duration::from_secs(2)).await.unwrap();
}

fn item<'a>(view: &'a Value, name: &str) -> &'a Value {
    view["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["name"] == name)
        .unwrap_or_else(|| panic!("{name} missing from {view}"))
}

struct Fixture {
    writer: UserId,
    reader: UserId,
    organization: OrganizationId,
}

#[derive(Clone)]
struct Browser {
    cookie: String,
    csrf: String,
}

fn router(pool: DatabasePool) -> Router {
    let external_url = Url::parse(ORIGIN_VALUE).unwrap();
    let auth = AuthService::production(
        pool.clone(),
        &external_url,
        AuthPolicy::default(),
        SessionPolicy::default(),
    )
    .unwrap();
    let projects = ProjectHttpService::production(
        pool.clone(),
        &external_url,
        ProjectHttpPolicy::default(),
        SessionPolicy::default(),
    )
    .unwrap()
    .with_environment(keyring())
    .unwrap();
    // The MFA deadline layer answers 503 without a configured MFA service.
    let mfa = MfaHttpService::production(pool, &external_url, keyring(), SessionPolicy::default())
        .unwrap();
    build_router_with_mfa_service(
        HealthService::unconfigured(),
        auth,
        InvitationHttpService::unconfigured(),
        OrganizationHttpService::unconfigured(),
        projects,
        SaveHttpService::unconfigured(),
        SetupStatusService::unconfigured(),
        AdminHttpService::unconfigured(),
        TeamHttpService::unconfigured(),
        mfa,
    )
}

#[derive(Clone)]
struct TestEnvironment(Vec<(OsString, OsString)>);

impl Environment for TestEnvironment {
    fn entries(&self) -> Vec<(OsString, OsString)> {
        self.0.clone()
    }
}

struct NoFiles;

impl FileReader for NoFiles {
    fn read(&self, _: &Path, _: usize) -> io::Result<Vec<u8>> {
        Err(io::ErrorKind::NotFound.into())
    }
}

fn keyring() -> MasterKeyring {
    MasterKeyring::load(
        &TestEnvironment(vec![
            (
                "NURITEO_MASTER_KEY".into(),
                URL_SAFE_NO_PAD.encode([17_u8; 32]).into(),
            ),
            ("NURITEO_MASTER_KEY_VERSION".into(), "1".into()),
        ]),
        &NoFiles,
    )
    .unwrap()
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
                    serde_json::to_vec(&json!({"email":email,"password":PASSWORD})).unwrap(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    let pairs = response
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
        .collect::<Vec<_>>();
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

async fn request(
    router: &Router,
    browser: &Browser,
    method: Method,
    uri: &str,
    body: Option<Value>,
    etag: Option<&str>,
) -> Response<Body> {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header("x-request-id", REQUEST_ID)
        .header(ORIGIN, ORIGIN_VALUE)
        .header(COOKIE, &browser.cookie)
        .header("x-csrf-token", &browser.csrf);
    if let Some(etag) = etag {
        builder = builder.header(IF_MATCH, etag);
    }
    let body = match body {
        Some(body) => {
            builder = builder.header(CONTENT_TYPE, "application/json");
            Body::from(serde_json::to_vec(&body).unwrap())
        }
        None => Body::empty(),
    };
    router
        .clone()
        .oneshot(builder.body(body).unwrap())
        .await
        .unwrap()
}

async fn response_text(response: Response<Body>) -> String {
    String::from_utf8(
        to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap()
            .to_vec(),
    )
    .unwrap()
}

async fn response_json(response: Response<Body>) -> Value {
    serde_json::from_str(&response_text(response).await).unwrap()
}

async fn assert_problem(response: Response<Body>, status: StatusCode) {
    assert_eq!(response.status(), status);
    assert_eq!(response.headers()[CONTENT_TYPE], "application/problem+json");
    let rendered = response_text(response).await;
    assert!(!rendered.contains(SECRET) && !rendered.contains(PLAIN));
}

async fn variable_count(pool: &DatabasePool) -> i64 {
    sqlx::query_scalar("SELECT COUNT(*) FROM project_environment_variables")
        .fetch_one(&mut *pool.acquire().await.unwrap())
        .await
        .unwrap()
}

async fn seed_fixture(pool: &DatabasePool) -> Fixture {
    let owner = UserId::new();
    let fixture = Fixture {
        writer: UserId::new(),
        reader: UserId::new(),
        organization: OrganizationId::new(),
    };
    let outsider = UserId::new();
    for (id, email, display) in [
        (owner, "owner@example.test", "Owner"),
        (fixture.writer, "writer@example.test", "Writer"),
        (fixture.reader, "reader@example.test", "Reader"),
        (outsider, "outsider@example.test", "Outsider"),
    ] {
        sqlx::query(
            "INSERT INTO users (id,email,normalized_email,display_name) VALUES ($1::uuid,$2,$2,$3)",
        )
        .bind(id.to_string())
        .bind(email)
        .bind(display)
        .execute(&mut *pool.acquire().await.unwrap())
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO local_password_credentials (user_id,password_verifier) VALUES ($1::uuid,$2)",
        )
        .bind(id.to_string())
        .bind(PASSWORD_HASH)
        .execute(&mut *pool.acquire().await.unwrap())
        .await
        .unwrap();
    }
    sqlx::query(
        "INSERT INTO organizations (id,slug,display_name) VALUES ($1::uuid,'environment','Environment')",
    )
    .bind(fixture.organization.to_string())
    .execute(&mut *pool.acquire().await.unwrap())
    .await
    .unwrap();
    for (user, role) in [
        (owner, "owner"),
        (fixture.writer, "member"),
        (fixture.reader, "member"),
    ] {
        sqlx::query(
            "INSERT INTO organization_memberships (organization_id,user_id,role) VALUES ($1::uuid,$2::uuid,$3)",
        )
        .bind(fixture.organization.to_string())
        .bind(user.to_string())
        .bind(role)
        .execute(&mut *pool.acquire().await.unwrap())
        .await
        .unwrap();
    }
    sqlx::query("INSERT INTO storage_scopes (id,owner_organization_id) VALUES ($1::uuid,$2::uuid)")
        .bind(StorageScopeId::new().to_string())
        .bind(fixture.organization.to_string())
        .execute(&mut *pool.acquire().await.unwrap())
        .await
        .unwrap();
    fixture
}

async fn seed_project(pool: &DatabasePool, fixture: &Fixture) -> String {
    let project_id = uuid::Uuid::now_v7().to_string();
    sqlx::query(
        "INSERT INTO projects (id,owner_organization_id,storage_scope_id,slug,name) \
         SELECT $1::uuid,$2::uuid,id,'env','Env' FROM storage_scopes WHERE owner_organization_id=$2::uuid",
    )
    .bind(&project_id)
    .bind(fixture.organization.to_string())
    .execute(&mut *pool.acquire().await.unwrap())
    .await
    .unwrap();
    for (user, role) in [(fixture.writer, "write"), (fixture.reader, "read")] {
        sqlx::query(
            "INSERT INTO project_user_roles (project_id,organization_id,user_id,role) \
             VALUES ($1::uuid,$2::uuid,$3::uuid,$4)",
        )
        .bind(&project_id)
        .bind(fixture.organization.to_string())
        .bind(user.to_string())
        .bind(role)
        .execute(&mut *pool.acquire().await.unwrap())
        .await
        .unwrap();
    }
    project_id
}

async fn reset_fixture(pool: &DatabasePool) {
    for statement in ["DROP SCHEMA public CASCADE", "CREATE SCHEMA public"] {
        sqlx::query(statement)
            .execute(&mut *pool.acquire().await.unwrap())
            .await
            .unwrap();
    }
}

async fn fixture_pool() -> DatabasePool {
    let tls = DatabaseTlsConfig::verify_full(
        None,
        Some(fs::read(env::var(DATABASE_CA_ENV).unwrap()).unwrap()),
        None,
    )
    .unwrap();
    DatabasePool::connect(
        DatabasePoolConfig::new(
            env::var(DATABASE_URL_ENV).unwrap(),
            0,
            12,
            Duration::from_secs(5),
            Duration::from_secs(2),
            tls,
        )
        .unwrap(),
    )
    .await
    .unwrap()
}
