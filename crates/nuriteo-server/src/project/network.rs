//! The network gateway's WebSocket: who may open it, and its frames to and from a
//! [`Session`](crate::network_gateway::Session). See `docs/design/network.md`.

use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::extract::ws::rejection::WebSocketUpgradeRejection;
use axum::extract::ws::{CloseFrame, Message, Utf8Bytes, WebSocket, WebSocketUpgrade};
use axum::extract::{Extension, Path, State};
use axum::http::HeaderMap;
use axum::response::Response;
use axum::routing::get;
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use tokio::sync::mpsc;
use tokio::time::{Instant, MissedTickBehavior, interval_at, timeout};

use crate::http::{HttpError, RequestId};
use crate::identity::BrowserMethod;
use crate::network_gateway::{Admission, MAX_FRAME, NetworkGateway, Session};

use super::http_routes::{BrowserHeaders, map_error, parse_owner, parse_project_id, validation};
use super::http_service::{NetworkSession, ProjectHttpError, ProjectHttpService};
use super::realtime::Credentials;
use super::{ProjectId, ProjectOwner};

pub(crate) const NETWORK: &str =
    "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/network";

/// Replies waiting for the socket. Each may be as long as [`MAX_FRAME`], so this also bounds what a
/// relay that does not read holds in memory.
const REPLIES: usize = 32;
const PING_INTERVAL: Duration = Duration::from_secs(20);
/// A page that sends nothing, not even a pong, for this long is gone.
const SILENCE: Duration = Duration::from_secs(60);
/// A page that takes no reply for this long is gone too.
const WRITE_TIMEOUT: Duration = Duration::from_secs(30);
const CLOSE_GRACE: Duration = Duration::from_secs(2);
/// Access checks may fail this many times in a row (database restart) before the session ends.
const MAX_TRANSIENT_CHECK_FAILURES: u32 = 3;

pub(crate) fn router(service: ProjectHttpService) -> Router {
    Router::new()
        .route(NETWORK, get(connect))
        .with_state(service)
}

/// Opens the gateway for a user who may change the project: reading it gives no reason to run
/// programs that talk to the network. Answers 404 when the operator has not turned it on.
async fn connect(
    State(service): State<ProjectHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path((owner_type, owner_id, project_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Result<Response, HttpError> {
    let refuse = |error| map_error(error, request_id.clone(), NETWORK);
    let gateway = service.network_gateway().map_err(refuse)?;
    let owner = parse_owner(&owner_type, &owner_id, &request_id, NETWORK)?;
    let project_id = parse_project_id(&project_id, &request_id, NETWORK)?;
    let browser = BrowserHeaders::read(&headers, &request_id, NETWORK)?;
    let grant = service
        .realtime_grant(browser.request(BrowserMethod::Get), owner, project_id)
        .await
        .map_err(refuse)?;
    if !grant.can_edit {
        return Err(refuse(ProjectHttpError::Forbidden));
    }
    let upgrade = upgrade.map_err(|_| validation(&request_id, NETWORK, "upgrade"))?;
    let Some(admission) = gateway.admit(&grant.user_id.to_string()) else {
        return Err(HttpError::rate_limited(request_id, NETWORK));
    };
    let session = NetworkSession {
        id: uuid::Uuid::now_v7().to_string(),
        user_id: grant.user_id,
        project_id,
        correlation_id: request_id.as_str().to_owned(),
    };
    // A session that cannot be recorded does not begin.
    service
        .audit_network(&session, None)
        .await
        .map_err(refuse)?;
    let connection = Connection {
        credentials: Credentials::copy(&browser),
        service,
        owner,
        session,
    };
    Ok(upgrade
        .max_message_size(MAX_FRAME)
        .max_frame_size(MAX_FRAME)
        .on_upgrade(move |websocket| serve(websocket, connection, gateway, admission)))
}

struct Connection {
    service: ProjectHttpService,
    owner: ProjectOwner,
    credentials: Credentials,
    session: NetworkSession,
}

impl Connection {
    /// Whether the user may still use the gateway, or the close code that says why not; `None` for
    /// a check that could not be made.
    async fn check(&self) -> Option<Result<(), (u16, &'static str)>> {
        let project_id: ProjectId = self.session.project_id;
        match self
            .credentials
            .grant(&self.service, self.owner, project_id)
            .await
        {
            Ok(grant) if grant.user_id != self.session.user_id => {
                Some(Err((4401, "session ended")))
            }
            Ok(grant) if grant.can_edit => Some(Ok(())),
            Ok(_) | Err(ProjectHttpError::Forbidden | ProjectHttpError::NotFound) => {
                Some(Err((4403, "access revoked")))
            }
            Err(ProjectHttpError::AuthenticationFailed) => Some(Err((4401, "session ended"))),
            Err(_) => None,
        }
    }
}

async fn serve(
    websocket: WebSocket,
    connection: Connection,
    gateway: Arc<NetworkGateway>,
    admission: Admission,
) {
    let recheck = gateway.limits().recheck_interval;
    let (replies, mut to_write) = mpsc::channel::<Bytes>(REPLIES);
    let (mut sink, mut stream) = websocket.split();
    let (close, mut closing) = mpsc::channel::<Message>(1);
    let mut writer = tokio::spawn(async move {
        let mut ping = interval_at(Instant::now() + PING_INTERVAL, PING_INTERVAL);
        ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
        loop {
            let message = tokio::select! {
                biased;
                Some(message) = closing.recv() => {
                    let _ = timeout(CLOSE_GRACE, sink.send(message)).await;
                    break;
                }
                _ = ping.tick() => Message::Ping(Bytes::new()),
                reply = to_write.recv() => match reply {
                    Some(reply) => Message::Binary(reply),
                    None => break,
                },
            };
            if !matches!(timeout(WRITE_TIMEOUT, sink.send(message)).await, Ok(Ok(()))) {
                break;
            }
        }
        let _ = timeout(CLOSE_GRACE, sink.close()).await;
    });
    let mut session = Session::open(gateway, admission, replies, &connection.session.id).await;
    let mut recheck = interval_at(Instant::now() + recheck, recheck);
    recheck.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut last_seen = Instant::now();
    let mut failed_checks = 0;
    let reason = loop {
        tokio::select! {
            incoming = stream.next() => {
                let Some(Ok(message)) = incoming else { break None };
                last_seen = Instant::now();
                match message {
                    Message::Binary(frame) => {
                        if session.receive(&frame).await.is_err() {
                            break Some((1008, "protocol violation"));
                        }
                    }
                    Message::Text(_) => break Some((1008, "protocol violation")),
                    Message::Ping(_) | Message::Pong(_) => {}
                    Message::Close(_) => break None,
                }
            }
            () = session.settle() => {}
            _ = recheck.tick() => {
                if last_seen.elapsed() > SILENCE {
                    break Some((1001, "idle"));
                }
                match connection.check().await {
                    Some(Ok(())) => failed_checks = 0,
                    Some(Err(reason)) => break Some(reason),
                    None => {
                        failed_checks += 1;
                        if failed_checks >= MAX_TRANSIENT_CHECK_FAILURES {
                            break Some((1011, "access check unavailable"));
                        }
                    }
                }
            }
            _ = &mut writer => break None,
        }
    };
    let report = session.report();
    // Ends every connection before the page hears that the session is over.
    drop(session);
    if let Some((code, reason)) = reason {
        let message = Message::Close(Some(CloseFrame {
            code,
            reason: Utf8Bytes::from_static(reason),
        }));
        let _ = close.send(message).await;
    }
    drop(close);
    if !writer.is_finished() && timeout(CLOSE_GRACE * 2, &mut writer).await.is_err() {
        writer.abort();
    }
    if let Err(error) = connection
        .service
        .audit_network(&connection.session, Some(&report))
        .await
    {
        tracing::error!(
            event_name = "network_gateway.audit_failed",
            session = connection.session.id,
            connections = report.connections,
            refusals = report.refusals,
            sent = report.sent,
            received = report.received,
            %error,
            "could not record the end of a network gateway session"
        );
    }
}
