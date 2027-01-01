//! The project realtime WebSocket against PostgreSQL: who may open it, what
//! readers may do, how access changes reach open connections, and its limits.
//! `realtime_browser_fixture_server` also serves the two-browser Playwright
//! test (`apps/web/test/studio/realtime-collaboration-browser.test.ts`).

use std::path::PathBuf;
use std::time::Duration;
use std::{env, fs};

use axum::Router;
use axum::body::Body;
use axum::http::header::{CONTENT_TYPE, COOKIE, ORIGIN, SET_COOKIE};
use axum::http::{Method, Request, StatusCode};
use futures_util::{SinkExt, StreamExt};
use nuriteo_server::admin::AdminHttpService;
use nuriteo_server::app::{MfaHttpService, build_router_with_mfa_service};
use nuriteo_server::auth::{AuthPolicy, AuthService};
use nuriteo_server::database::{
    DatabasePool, DatabasePoolConfig, DatabaseTlsConfig, MigrationOptions, run_embedded_migrations,
};
use nuriteo_server::health::HealthService;
use nuriteo_server::identity::{SessionPolicy, UserId};
use nuriteo_server::integration::MasterKeyring;
use nuriteo_server::invitations::InvitationHttpService;
use nuriteo_server::organization::{OrganizationHttpService, OrganizationId};
use nuriteo_server::project::realtime::RealtimeLimits;
use nuriteo_server::project::{ProjectHttpPolicy, ProjectHttpService};
use nuriteo_server::save::SaveHttpService;
use nuriteo_server::setup::SetupStatusService;
use nuriteo_server::team::TeamHttpService;
use nuriteo_server::workspace::StorageScopeId;
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};
use tower::ServiceExt;
use url::Url;

const DATABASE_URL_ENV: &str = "NURITEO_TEST_DATABASE_URL";
const DATABASE_CA_ENV: &str = "NURITEO_TEST_DATABASE_CA";
const DEFAULT_ORIGIN: &str = "http://localhost:3000";
const PASSWORD: &str = "correct horse battery staple";
const PASSWORD_HASH: &str = "$argon2id$v=19$m=19456,t=2,p=1$a25vd24tc2FsdC12YWx1ZQ$yERZcGD1B/gLkNTYDHwutSjFbbs93oG/oqH/OErHrm0";

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

#[tokio::test]
#[ignore = "requires tests/fixtures/postgres-project-realtime/run.sh"]
async fn realtime_room_is_session_bound_role_checked_and_limited() {
    let pool = prepared_pool().await;
    let fixture = seed_fixture(&pool).await;
    let limits = RealtimeLimits {
        max_message_bytes: 64 * 1024,
        byte_burst: 64 * 1024,
        max_connections_per_user: 2,
        message_burst: 40,
        messages_per_second: 1,
        recheck_interval: Duration::from_millis(300),
        ..RealtimeLimits::default()
    };
    let router = router(pool.clone(), DEFAULT_ORIGIN, limits);
    let address = serve(router.clone()).await;
    let owner = login(&router, DEFAULT_ORIGIN, "owner@example.test").await;
    let writer = login(&router, DEFAULT_ORIGIN, "writer@example.test").await;
    let reader = login(&router, DEFAULT_ORIGIN, "reader@example.test").await;
    let outsider = login(&router, DEFAULT_ORIGIN, "outsider@example.test").await;
    let path = fixture.realtime_path();
    let url = format!("ws://{address}{path}");

    // Refused before the upgrade, with the project's usual statuses.
    assert_eq!(
        refused(&url, None, Some(DEFAULT_ORIGIN)).await,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        refused(&url, Some(&writer), Some("https://attacker.example")).await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        refused(&url, Some(&writer), None).await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        refused(&url, Some(&outsider), Some(DEFAULT_ORIGIN)).await,
        StatusCode::NOT_FOUND
    );
    let plain = router
        .clone()
        .oneshot(
            Request::builder()
                .uri(&path)
                .header(ORIGIN, DEFAULT_ORIGIN)
                .header(COOKIE, &writer.cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(plain.status(), StatusCode::UNPROCESSABLE_ENTITY);

    // Writers edit; readers watch. Names come from the Session.
    let mut alice = connect(&url, &writer).await;
    let welcome = next_text(&mut alice).await;
    assert_eq!(welcome["type"], "welcome");
    assert_eq!(welcome["canEdit"], true);
    assert_eq!(welcome["self"]["name"], "Writer");
    let mut bob = connect(&url, &reader).await;
    let welcome = next_text(&mut bob).await;
    assert_eq!(welcome["canEdit"], false);
    let presence = text_of_type(&mut bob, "presence").await;
    let names: Vec<&str> = presence["members"]
        .as_array()
        .unwrap()
        .iter()
        .map(|member| member["user"]["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["Writer", "Reader"]);

    send_text(&mut alice, json!({"type": "open", "path": "src/main.ts"})).await;
    assert_eq!(text_of_type(&mut alice, "opened").await["state"], "seed");
    send_text(&mut bob, json!({"type": "open", "path": "src/main.ts"})).await;
    assert_eq!(text_of_type(&mut bob, "opened").await["state"], "pending");
    // A minimal Yjs update: one client inserting "hi" into the root text "content".
    let update = yjs_insert_update();
    alice
        .send(Message::Binary(
            sync_frame("src/main.ts", 2, &update).into(),
        ))
        .await
        .unwrap();
    let relayed = next_binary(&mut bob).await;
    assert_eq!(&relayed[..13], b"\0\x0bsrc/main.ts");
    assert_eq!(text_of_type(&mut bob, "ready").await["path"], "src/main.ts");
    // The reader's edit is refused and never relayed.
    bob.send(Message::Binary(
        sync_frame("src/main.ts", 2, &update).into(),
    ))
    .await
    .unwrap();
    let refusal = text_of_type(&mut bob, "error").await;
    assert_eq!(refusal["code"], "READ_ONLY");

    // A third tab of one user is over the per-user limit.
    let _second = connect(&url, &writer).await;
    assert_eq!(
        refused(&url, Some(&writer), Some(DEFAULT_ORIGIN)).await,
        StatusCode::TOO_MANY_REQUESTS
    );

    // Access changes reach open connections at the next check.
    set_role(&pool, &fixture, fixture.writer, Some("read")).await;
    let access = text_of_type(&mut alice, "access").await;
    assert_eq!(access["canEdit"], false);
    set_role(&pool, &fixture, fixture.reader, None).await;
    assert_eq!(close_code(&mut bob).await, Some(4403));
    logout(&router, DEFAULT_ORIGIN, &writer).await;
    assert_eq!(close_code(&mut alice).await, Some(4401));

    // Limits: oversized messages and floods close the connection.
    let mut carol = connect(&url, &owner).await;
    let _ = next_text(&mut carol).await;
    carol
        .send(Message::Binary(vec![0; 128 * 1024].into()))
        .await
        .unwrap();
    assert!(closed(&mut carol).await);
    let mut dave = connect(&url, &owner).await;
    for _ in 0..60 {
        if dave
            .send(Message::Text(r#"{"type":"focus","path":null}"#.into()))
            .await
            .is_err()
        {
            break;
        }
    }
    assert_eq!(close_code(&mut dave).await, Some(1008));
    // Malformed control messages are protocol violations.
    let mut erin = connect(&url, &owner).await;
    erin.send(Message::Text(
        r#"{"type":"open","path":"../etc/passwd"}"#.into(),
    ))
    .await
    .unwrap();
    assert_eq!(close_code(&mut erin).await, Some(1008));
}

#[tokio::test]
#[ignore = "requires tests/fixtures/postgres-project-realtime/run.sh"]
async fn network_gateway_needs_a_writer_and_keeps_to_its_policy() {
    use nuriteo_server::network_gateway::{GatewayConfig, GatewayLimits, NetworkGateway, Policy};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let pool = prepared_pool().await;
    let fixture = seed_fixture(&pool).await;
    let path = fixture.realtime_path().replace("/realtime", "/network");

    // Off unless the operator turned it on, for whoever asks.
    let off = router(pool.clone(), DEFAULT_ORIGIN, RealtimeLimits::default());
    let writer = login(&off, DEFAULT_ORIGIN, "writer@example.test").await;
    let url = format!("ws://{}{path}", serve(off).await);
    assert_eq!(
        refused(&url, Some(&writer), Some(DEFAULT_ORIGIN)).await,
        StatusCode::NOT_FOUND
    );

    let outside = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let open = outside.local_addr().unwrap();
    let gateway = NetworkGateway::new(
        GatewayConfig {
            policy: Policy::parse([open.to_string().as_str(), "public:443"], []).unwrap(),
            limits: GatewayLimits {
                sessions_per_user: 1,
                recheck_interval: Duration::from_millis(300),
                ..GatewayLimits::default()
            },
        },
        Some("localhost".into()),
    );
    let router = router_with(
        pool.clone(),
        DEFAULT_ORIGIN,
        RealtimeLimits::default(),
        Some(gateway),
    );
    let url = format!("ws://{}{path}", serve(router.clone()).await);
    let reader = login(&router, DEFAULT_ORIGIN, "reader@example.test").await;
    let outsider = login(&router, DEFAULT_ORIGIN, "outsider@example.test").await;
    for (browser, origin, status) in [
        (None, Some(DEFAULT_ORIGIN), StatusCode::UNAUTHORIZED),
        (
            Some(&writer),
            Some("https://attacker.example"),
            StatusCode::FORBIDDEN,
        ),
        (Some(&writer), None, StatusCode::FORBIDDEN),
        (Some(&writer), Some("null"), StatusCode::FORBIDDEN),
        (
            Some(&writer),
            Some("http://localhost:3000.attacker.example"),
            StatusCode::FORBIDDEN,
        ),
        (
            Some(&writer),
            Some("http://app.localhost:3000"),
            StatusCode::FORBIDDEN,
        ),
        (
            Some(&writer),
            Some("http://localhost:3001"),
            StatusCode::FORBIDDEN,
        ),
        (Some(&reader), Some(DEFAULT_ORIGIN), StatusCode::FORBIDDEN),
        (Some(&outsider), Some(DEFAULT_ORIGIN), StatusCode::NOT_FOUND),
    ] {
        assert_eq!(refused(&url, browser, origin).await, status, "{origin:?}");
    }
    for origins in [
        [DEFAULT_ORIGIN, DEFAULT_ORIGIN],
        [DEFAULT_ORIGIN, "https://attacker.example"],
    ] {
        assert_eq!(
            refused_with(&url, Some(&writer), &origins).await,
            StatusCode::FORBIDDEN,
            "{origins:?}"
        );
    }

    let mut socket = connect(&url, &writer).await;
    assert_eq!(next_binary(&mut socket).await[0], 16, "the gateway's hello");
    assert_eq!(
        refused(&url, Some(&writer), Some(DEFAULT_ORIGIN)).await,
        StatusCode::TOO_MANY_REQUESTS
    );
    let open_frame = |id: u8, ip: [u8; 4], port: u16| {
        let mut frame = vec![1, id, 0, 0, 0, 4];
        frame.extend_from_slice(&port.to_be_bytes());
        frame.extend_from_slice(&ip);
        Message::Binary(frame.into())
    };
    for (id, ip, port) in [
        (1, [127, 0, 0, 1], 22),
        (2, [169, 254, 169, 254], 80),
        (3, [10, 0, 0, 1], 443),
    ] {
        socket.send(open_frame(id, ip, port)).await.unwrap();
        assert_eq!(
            next_binary(&mut socket).await,
            [18, id, 0, 0, 0, 4],
            "refused by policy"
        );
    }
    socket
        .send(open_frame(4, [127, 0, 0, 1], open.port()))
        .await
        .unwrap();
    let (mut accepted, _) = outside.accept().await.unwrap();
    assert_eq!(next_binary(&mut socket).await, [17, 4, 0, 0, 0]);
    let hello = [&[2, 4, 0, 0, 0][..], b"hello"].concat();
    socket.send(Message::Binary(hello.into())).await.unwrap();
    let mut heard = [0; 5];
    accepted.read_exact(&mut heard).await.unwrap();
    assert_eq!(&heard, b"hello");
    assert_eq!(next_binary(&mut socket).await, [5, 4, 0, 0, 0, 5, 0, 0, 0]);
    accepted.write_all(b"back").await.unwrap();
    assert_eq!(
        next_binary(&mut socket).await,
        [&[2, 4, 0, 0, 0][..], b"back"].concat()
    );

    // Losing the write role ends the session and every connection in it.
    set_role(&pool, &fixture, fixture.writer, Some("read")).await;
    assert_eq!(close_code(&mut socket).await, Some(4403));
    let ended = tokio::time::timeout(Duration::from_secs(5), accepted.read(&mut heard)).await;
    assert!(matches!(ended, Ok(Ok(0) | Err(_))));

    let mut events = Vec::new();
    for _ in 0..50 {
        events = sqlx::query_as::<_, (String, String)>(
            "SELECT action_code, metadata::text FROM audit_events \
             WHERE action_code LIKE 'network_gateway.%' ORDER BY occurred_at",
        )
        .fetch_all(&mut *pool.acquire().await.unwrap())
        .await
        .unwrap();
        if events.len() == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(events[0].0, "network_gateway.session_opened");
    assert_eq!(events[1].0, "network_gateway.session_closed");
    let report: Value = serde_json::from_str(&events[1].1).unwrap();
    assert_eq!(
        report,
        json!({
            "connections": 1,
            "failed_connections": 0,
            "refusals": 3,
            "sent_bytes": 5,
            "received_bytes": 4,
            "destinations": [format!("{open} x1")],
            "unlisted_connections": 0,
        })
    );

    // Not a frame at all.
    set_role(&pool, &fixture, fixture.writer, Some("write")).await;
    let mut socket = connect(&url, &writer).await;
    socket.send(Message::Binary(vec![99].into())).await.unwrap();
    assert_eq!(close_code(&mut socket).await, Some(1008));
}

fn open_frame(id: u8, to: std::net::SocketAddr) -> Message {
    let std::net::IpAddr::V4(ip) = to.ip() else {
        panic!("the tests use IPv4")
    };
    let mut frame = vec![1, id, 0, 0, 0, 4];
    frame.extend_from_slice(&to.port().to_be_bytes());
    frame.extend_from_slice(&ip.octets());
    Message::Binary(frame.into())
}

/// Everything in the audit log about the gateway, oldest first.
async fn gateway_events(pool: &DatabasePool) -> Vec<(String, Value)> {
    sqlx::query_as::<_, (String, String)>(
        "SELECT action_code, metadata::text FROM audit_events \
         WHERE action_code LIKE 'network_gateway.%' ORDER BY occurred_at, id",
    )
    .fetch_all(&mut *pool.acquire().await.unwrap())
    .await
    .unwrap()
    .into_iter()
    .map(|(action, metadata)| (action, serde_json::from_str(&metadata).unwrap()))
    .collect()
}

/// Waits for an event of this kind, and gives the last one.
async fn gateway_event(pool: &DatabasePool, action: &str) -> Value {
    for _ in 0..100 {
        let events = gateway_events(pool).await;
        if let Some((_, metadata)) = events.into_iter().rev().find(|(found, _)| found == action) {
            return metadata;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("no {action} in the audit log");
}

async fn idle_expiry(pool: &DatabasePool, user: UserId) -> String {
    sqlx::query_scalar("SELECT max(idle_expires_at)::text FROM sessions WHERE user_id=$1::uuid")
        .bind(user.to_string())
        .fetch_one(&mut *pool.acquire().await.unwrap())
        .await
        .unwrap()
}

/// What ends a gateway session from outside, and what the audit log has of it all.
#[tokio::test]
#[ignore = "requires tests/fixtures/postgres-project-realtime/run.sh"]
async fn network_gateway_sessions_end_with_access_and_are_recorded() {
    use nuriteo_server::network_gateway::{GatewayConfig, GatewayLimits, NetworkGateway, Policy};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let pool = prepared_pool().await;
    let fixture = seed_fixture(&pool).await;
    let path = fixture.realtime_path().replace("/realtime", "/network");
    let outside = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let open = outside.local_addr().unwrap();
    let recheck = Duration::from_millis(300);
    let gateway = NetworkGateway::new(
        GatewayConfig {
            policy: Policy::parse([open.to_string().as_str()], []).unwrap(),
            limits: GatewayLimits {
                recheck_interval: recheck,
                recheck_grace: Duration::from_secs(1),
                audit_interval: Duration::from_millis(200),
                ..GatewayLimits::default()
            },
        },
        None,
    );
    let realtime = RealtimeLimits {
        recheck_interval: recheck,
        ..RealtimeLimits::default()
    };
    let router = router_with(pool.clone(), DEFAULT_ORIGIN, realtime, Some(gateway));
    let address = serve(router.clone()).await;
    let url = format!("ws://{address}{path}");
    let writer = login(&router, DEFAULT_ORIGIN, "writer@example.test").await;

    // Checks of open sockets do not keep the login session from going idle.
    let mut socket = connect(&url, &writer).await;
    let mut room = connect(
        &format!("ws://{address}{}", fixture.realtime_path()),
        &writer,
    )
    .await;
    assert_eq!(next_binary(&mut socket).await[0], 16);
    let before = idle_expiry(&pool, fixture.writer).await;
    tokio::time::sleep(recheck * 4).await;
    assert_eq!(idle_expiry(&pool, fixture.writer).await, before);

    // A session that is open is recorded as it goes, and again only when something happened.
    socket.send(open_frame(1, open)).await.unwrap();
    let (mut accepted, _) = outside.accept().await.unwrap();
    assert_eq!(next_binary(&mut socket).await, [17, 1, 0, 0, 0]);
    let active = gateway_event(&pool, "network_gateway.session_active").await;
    assert_eq!(active["connections"], 1);
    tokio::time::sleep(Duration::from_secs(1)).await;
    let actives = gateway_events(&pool)
        .await
        .iter()
        .filter(|(action, _)| action == "network_gateway.session_active")
        .count();
    assert_eq!(actives, 1);

    // A page that asks and never reads cannot hold up losing its session. The echoes fill every
    // buffer between here and the gateway, whose loop then waits for room to answer in.
    let flood = vec![7_u8; 1 << 20];
    let filling = tokio::spawn(async move {
        loop {
            if accepted.write_all(&flood).await.is_err() {
                return accepted;
            }
        }
    });
    let (mut sink, unread) = socket.split();
    let asking = tokio::spawn(async move {
        // Credit for the flood, and names that are refused, each with an answer to wait for.
        let credit = [&[5, 1, 0, 0, 0][..], &u32::MAX.to_le_bytes()].concat();
        let _ = sink.send(Message::Binary(credit.into())).await;
        let name = [&[6, 9, 0, 0, 0][..], b"closed.example"].concat();
        while sink
            .send(Message::Binary(name.clone().into()))
            .await
            .is_ok()
        {}
    });
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert!(!filling.is_finished(), "the page holds the connection up");
    logout(&router, DEFAULT_ORIGIN, &writer).await;
    let mut accepted = tokio::time::timeout(Duration::from_secs(3), filling)
        .await
        .expect("the connection outlived the login")
        .unwrap();
    let ended = tokio::time::timeout(Duration::from_secs(1), accepted.read(&mut [0; 1])).await;
    assert!(matches!(ended, Ok(Ok(0) | Err(_))));
    assert_eq!(close_code(&mut room).await, Some(4401));
    let closed = gateway_event(&pool, "network_gateway.session_closed").await;
    assert_eq!(closed["connections"], 1);
    asking.abort();
    drop(unread);

    // Logging out ends a session that does read with its reason.
    let writer = login(&router, DEFAULT_ORIGIN, "writer@example.test").await;
    let mut socket = connect(&url, &writer).await;
    logout(&router, DEFAULT_ORIGIN, &writer).await;
    assert_eq!(close_code(&mut socket).await, Some(4401));

    // A session whose end cannot be recorded tries again; one whose begin cannot does not begin.
    let writer = login(&router, DEFAULT_ORIGIN, "writer@example.test").await;
    let mut socket = connect(&url, &writer).await;
    assert_eq!(next_binary(&mut socket).await[0], 16);
    let closed_before = closed_count(&pool).await;
    let sql = async |statement: &'static str| {
        sqlx::query(statement)
            .execute(&mut *pool.acquire().await.unwrap())
            .await
            .unwrap();
    };
    sql("ALTER TABLE audit_events RENAME TO audit_events_away").await;
    socket.close(None).await.unwrap();
    assert_eq!(
        refused(&url, Some(&writer), Some(DEFAULT_ORIGIN)).await,
        StatusCode::SERVICE_UNAVAILABLE
    );
    tokio::time::sleep(Duration::from_millis(500)).await;
    sql("ALTER TABLE audit_events_away RENAME TO audit_events").await;
    for _ in 0..100 {
        if closed_count(&pool).await > closed_before {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(closed_count(&pool).await, closed_before + 1);

    // When nobody can tell whether the access is still there, it ends soon.
    let mut socket = connect(&url, &writer).await;
    assert_eq!(next_binary(&mut socket).await[0], 16);
    sql("ALTER TABLE sessions RENAME TO sessions_away").await;
    assert_eq!(close_code(&mut socket).await, Some(1011));
    sql("ALTER TABLE sessions_away RENAME TO sessions").await;
}

async fn closed_count(pool: &DatabasePool) -> usize {
    gateway_events(pool)
        .await
        .iter()
        .filter(|(action, _)| action == "network_gateway.session_closed")
        .count()
}

/// Serves a real Core router for the browser test and waits until it ends.
/// `NURITEO_REALTIME_PAGE_ORIGIN` is the origin the test page is served from;
/// the fixture writes the port, room path and Session cookies to
/// `NURITEO_REALTIME_FIXTURE_OUT` and exits when `<out>.done` appears.
#[tokio::test]
#[ignore = "run by apps/web/test/studio/realtime-collaboration-browser.sh"]
async fn realtime_browser_fixture_server() {
    let origin = env::var("NURITEO_REALTIME_PAGE_ORIGIN").unwrap();
    let out = PathBuf::from(env::var("NURITEO_REALTIME_FIXTURE_OUT").unwrap());
    let pool = prepared_pool().await;
    let fixture = seed_fixture(&pool).await;
    let router = router(pool, &origin, RealtimeLimits::default());
    let address = serve(router.clone()).await;
    let writer = login(&router, &origin, "writer@example.test").await;
    let owner = login(&router, &origin, "owner@example.test").await;
    let reader = login(&router, &origin, "reader@example.test").await;
    let session = |browser: &Browser| {
        browser
            .cookie
            .split("; ")
            .find_map(|pair| pair.strip_prefix("nuriteo_dev_session="))
            .unwrap()
            .to_owned()
    };
    let description = json!({
        "port": address.port(),
        "path": fixture.realtime_path(),
        "sessions": {
            "owner": session(&owner),
            "writer": session(&writer),
            "reader": session(&reader),
        },
    });
    let partial = out.with_extension("partial");
    fs::write(&partial, description.to_string()).unwrap();
    fs::rename(&partial, &out).unwrap();
    let done = out.with_extension("done");
    for _ in 0..1200 {
        if done.exists() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    panic!("the browser test did not finish within five minutes");
}

struct Fixture {
    owner_type: &'static str,
    organization: OrganizationId,
    project: String,
    writer: UserId,
    reader: UserId,
}

impl Fixture {
    fn realtime_path(&self) -> String {
        format!(
            "/api/v1/workspaces/{}/{}/projects/{}/realtime",
            self.owner_type, self.organization, self.project
        )
    }
}

#[derive(Clone)]
struct Browser {
    cookie: String,
    csrf: String,
}

fn router(pool: DatabasePool, origin: &str, limits: RealtimeLimits) -> Router {
    router_with(pool, origin, limits, None)
}

fn router_with(
    pool: DatabasePool,
    origin: &str,
    limits: RealtimeLimits,
    gateway: Option<nuriteo_server::network_gateway::NetworkGateway>,
) -> Router {
    let external_url = Url::parse(origin).unwrap();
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
    .with_realtime_limits(limits)
    .unwrap();
    let projects = match gateway {
        Some(gateway) => projects.with_network_gateway(gateway).unwrap(),
        None => projects,
    };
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

fn keyring() -> MasterKeyring {
    use base64::Engine as _;
    use nuriteo_server::config::{Environment, FileReader};
    use std::ffi::OsString;
    use std::io;
    use std::path::Path;

    struct Values(Vec<(OsString, OsString)>);
    impl Environment for Values {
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
    MasterKeyring::load(
        &Values(vec![
            (
                "NURITEO_MASTER_KEY".into(),
                base64::engine::general_purpose::URL_SAFE_NO_PAD
                    .encode([17_u8; 32])
                    .into(),
            ),
            ("NURITEO_MASTER_KEY_VERSION".into(), "1".into()),
        ]),
        &NoFiles,
    )
    .unwrap()
}

async fn serve(router: Router) -> std::net::SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    address
}

async fn connect(url: &str, browser: &Browser) -> Socket {
    let mut request = url.into_client_request().unwrap();
    request
        .headers_mut()
        .insert(COOKIE, browser.cookie.parse().unwrap());
    request
        .headers_mut()
        .insert(ORIGIN, DEFAULT_ORIGIN.parse().unwrap());
    connect_async(request).await.unwrap().0
}

async fn refused(url: &str, browser: Option<&Browser>, origin: Option<&str>) -> StatusCode {
    refused_with(url, browser, origin.as_slice()).await
}

async fn refused_with(url: &str, browser: Option<&Browser>, origins: &[&str]) -> StatusCode {
    let mut request = url.into_client_request().unwrap();
    if let Some(browser) = browser {
        request
            .headers_mut()
            .insert(COOKIE, browser.cookie.parse().unwrap());
    }
    for origin in origins {
        request
            .headers_mut()
            .append(ORIGIN, origin.parse().unwrap());
    }
    match connect_async(request).await {
        Err(WsError::Http(response)) => StatusCode::from_u16(response.status().as_u16()).unwrap(),
        Err(error) => panic!("unexpected handshake error: {error}"),
        Ok(_) => panic!("the handshake was accepted"),
    }
}

async fn next_message(socket: &mut Socket) -> Option<Message> {
    tokio::time::timeout(Duration::from_secs(5), socket.next())
        .await
        .expect("no message within five seconds")
        .and_then(Result::ok)
}

async fn next_text(socket: &mut Socket) -> Value {
    loop {
        match next_message(socket).await {
            Some(Message::Text(text)) => return serde_json::from_str(text.as_str()).unwrap(),
            Some(Message::Binary(_) | Message::Ping(_) | Message::Pong(_) | Message::Frame(_)) => {}
            other => panic!("expected a text message, got {other:?}"),
        }
    }
}

async fn text_of_type(socket: &mut Socket, kind: &str) -> Value {
    loop {
        let text = next_text(socket).await;
        if text["type"] == kind {
            return text;
        }
    }
}

async fn next_binary(socket: &mut Socket) -> Vec<u8> {
    loop {
        match next_message(socket).await {
            Some(Message::Binary(bytes)) => return bytes.to_vec(),
            Some(_) => {}
            None => panic!("closed while waiting for a binary message"),
        }
    }
}

/// The close code the server sent, skipping everything before it.
async fn close_code(socket: &mut Socket) -> Option<u16> {
    loop {
        match next_message(socket).await {
            Some(Message::Close(frame)) => return frame.map(|frame| u16::from(frame.code)),
            Some(_) => {}
            None => return None,
        }
    }
}

async fn closed(socket: &mut Socket) -> bool {
    loop {
        match tokio::time::timeout(Duration::from_secs(5), socket.next()).await {
            Ok(Some(Ok(Message::Close(frame)))) => {
                return frame.is_none_or(|frame| frame.code != CloseCode::Normal);
            }
            Ok(Some(Ok(_))) => {}
            Ok(Some(Err(_)) | None) => return true,
            Err(_) => return false,
        }
    }
}

async fn send_text(socket: &mut Socket, value: Value) {
    socket
        .send(Message::Text(value.to_string().into()))
        .await
        .unwrap();
}

fn sync_frame(path: &str, kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut frame = (path.len() as u16).to_be_bytes().to_vec();
    frame.extend_from_slice(path.as_bytes());
    frame.push(0);
    frame.push(kind);
    write_var_uint(&mut frame, payload.len());
    frame.extend_from_slice(payload);
    frame
}

fn write_var_uint(buffer: &mut Vec<u8>, mut value: usize) {
    while value > 0x7f {
        buffer.push((value as u8 & 0x7f) | 0x80);
        value >>= 7;
    }
    buffer.push(value as u8);
}

/// `Y.encodeStateAsUpdate` of a document where client 1 inserted "hi" into
/// the root text type "content".
fn yjs_insert_update() -> Vec<u8> {
    vec![
        1, 1, 1, 0, 4, 1, 7, b'c', b'o', b'n', b't', b'e', b'n', b't', 2, b'h', b'i', 0,
    ]
}

async fn login(router: &Router, origin: &str, email: &str) -> Browser {
    let response = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/v1/auth/sessions")
                .header(CONTENT_TYPE, "application/json")
                .header(ORIGIN, origin)
                .body(Body::from(
                    serde_json::to_vec(&json!({"email": email, "password": PASSWORD})).unwrap(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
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

async fn logout(router: &Router, origin: &str, browser: &Browser) {
    let response = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::DELETE)
                .uri("/api/v1/auth/session")
                .header(ORIGIN, origin)
                .header(COOKIE, &browser.cookie)
                .header("x-csrf-token", &browser.csrf)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert!(response.status().is_success(), "{}", response.status());
}

async fn set_role(pool: &DatabasePool, fixture: &Fixture, user: UserId, role: Option<&str>) {
    let mut connection = pool.acquire().await.unwrap();
    sqlx::query("DELETE FROM project_user_roles WHERE project_id=$1::uuid AND user_id=$2::uuid")
        .bind(&fixture.project)
        .bind(user.to_string())
        .execute(&mut *connection)
        .await
        .unwrap();
    if let Some(role) = role {
        sqlx::query(
            "INSERT INTO project_user_roles (project_id,organization_id,user_id,role) \
             VALUES ($1::uuid,$2::uuid,$3::uuid,$4)",
        )
        .bind(&fixture.project)
        .bind(fixture.organization.to_string())
        .bind(user.to_string())
        .bind(role)
        .execute(&mut *connection)
        .await
        .unwrap();
    }
}

async fn prepared_pool() -> DatabasePool {
    let tls = DatabaseTlsConfig::verify_full(
        None,
        Some(fs::read(env::var(DATABASE_CA_ENV).unwrap()).unwrap()),
        None,
    )
    .unwrap();
    let pool = DatabasePool::connect(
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
    .unwrap();
    for statement in ["DROP SCHEMA public CASCADE", "CREATE SCHEMA public"] {
        sqlx::query(statement)
            .execute(&mut *pool.acquire().await.unwrap())
            .await
            .unwrap();
    }
    run_embedded_migrations(
        &pool,
        MigrationOptions::new(Duration::from_secs(5), Duration::from_secs(30)).unwrap(),
    )
    .await
    .unwrap();
    pool
}

async fn seed_fixture(pool: &DatabasePool) -> Fixture {
    let owner = UserId::new();
    let writer = UserId::new();
    let reader = UserId::new();
    let outsider = UserId::new();
    let organization = OrganizationId::new();
    let mut connection = pool.acquire().await.unwrap();
    for (id, email, display) in [
        (owner, "owner@example.test", "Owner"),
        (writer, "writer@example.test", "Writer"),
        (reader, "reader@example.test", "Reader"),
        (outsider, "outsider@example.test", "Outsider"),
    ] {
        sqlx::query(
            "INSERT INTO users (id,email,normalized_email,display_name) VALUES ($1::uuid,$2,$2,$3)",
        )
        .bind(id.to_string())
        .bind(email)
        .bind(display)
        .execute(&mut *connection)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO local_password_credentials (user_id,password_verifier) VALUES ($1::uuid,$2)",
        )
        .bind(id.to_string())
        .bind(PASSWORD_HASH)
        .execute(&mut *connection)
        .await
        .unwrap();
    }
    sqlx::query(
        "INSERT INTO organizations (id,slug,display_name) VALUES ($1::uuid,'realtime','Realtime')",
    )
    .bind(organization.to_string())
    .execute(&mut *connection)
    .await
    .unwrap();
    for (user, role) in [(owner, "owner"), (writer, "member"), (reader, "member")] {
        sqlx::query(
            "INSERT INTO organization_memberships (organization_id,user_id,role) VALUES ($1::uuid,$2::uuid,$3)",
        )
        .bind(organization.to_string())
        .bind(user.to_string())
        .bind(role)
        .execute(&mut *connection)
        .await
        .unwrap();
    }
    sqlx::query("INSERT INTO storage_scopes (id,owner_organization_id) VALUES ($1::uuid,$2::uuid)")
        .bind(StorageScopeId::new().to_string())
        .bind(organization.to_string())
        .execute(&mut *connection)
        .await
        .unwrap();
    let project = uuid::Uuid::now_v7().to_string();
    sqlx::query(
        "INSERT INTO projects (id,owner_organization_id,storage_scope_id,slug,name) \
         SELECT $1::uuid,$2::uuid,id,'live','Live' FROM storage_scopes WHERE owner_organization_id=$2::uuid",
    )
    .bind(&project)
    .bind(organization.to_string())
    .execute(&mut *connection)
    .await
    .unwrap();
    drop(connection);
    let fixture = Fixture {
        owner_type: "organizations",
        organization,
        project,
        writer,
        reader,
    };
    set_role(pool, &fixture, writer, Some("write")).await;
    set_role(pool, &fixture, reader, Some("read")).await;
    fixture
}
