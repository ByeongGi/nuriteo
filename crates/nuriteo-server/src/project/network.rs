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
use futures_util::stream::SplitStream;
use futures_util::{SinkExt, StreamExt};
use tokio::sync::mpsc;
use tokio::time::{Instant, MissedTickBehavior, interval_at, sleep, sleep_until, timeout};

use crate::http::{HttpError, RequestId};
use crate::identity::BrowserMethod;
use crate::network_gateway::{
    Admission, GatewayLimits, LiveReport, MAX_FRAME, NetworkGateway, Report, Session,
};

use super::http_routes::{BrowserHeaders, map_error, parse_owner, parse_project_id, validation};
use super::http_service::{
    NetworkEvent, NetworkSession, ProjectHttpError, ProjectHttpService, SessionUse,
};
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
/// Between tries of an access check that could not be made.
const CHECK_RETRY: Duration = Duration::from_secs(2);
/// How often the record of a session's end is tried, and how long after one that failed.
const AUDIT_TRIES: u32 = 4;
const AUDIT_RETRY: Duration = Duration::from_secs(2);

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
        .realtime_grant(
            browser.request(BrowserMethod::Get),
            SessionUse::Renew,
            owner,
            project_id,
        )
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
        .audit_network(&session, NetworkEvent::Opened)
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

/// Why the gateway closes a session: the WebSocket's close code and its text.
type CloseReason = (u16, &'static str);

struct Connection {
    service: ProjectHttpService,
    owner: ProjectOwner,
    credentials: Credentials,
    session: NetworkSession,
}

impl Connection {
    /// Whether the user may still use the gateway, or the close code that says why not; `None` for
    /// a check that could not be made.
    async fn check(&self) -> Option<Result<(), CloseReason>> {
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

    /// Ends when the user may no longer use the gateway, or when nobody has been able to tell for
    /// the limits' `recheck_grace`.
    async fn revoked(&self, limits: &GatewayLimits) -> CloseReason {
        loop {
            sleep(limits.recheck_interval).await;
            let unknown = async {
                loop {
                    if let Some(answer) = self.check().await {
                        return answer;
                    }
                    sleep(CHECK_RETRY.min(limits.recheck_grace)).await;
                }
            };
            match timeout(limits.recheck_grace, unknown).await {
                Ok(Ok(())) => {}
                Ok(Err(reason)) => return reason,
                Err(_) => return (1011, "access check unavailable"),
            }
        }
    }

    /// Records what the session did so far, for as long as it lasts.
    async fn record(&self, limits: &GatewayLimits, report: &LiveReport) {
        let mut recorded = Report::default();
        loop {
            sleep(limits.audit_interval).await;
            let report = report.read();
            if report == recorded {
                continue;
            }
            match self
                .service
                .audit_network(&self.session, NetworkEvent::Active(&report))
                .await
            {
                Ok(()) => recorded = report,
                Err(error) => self.unrecorded(&report, &error),
            }
        }
    }

    async fn record_end(&self, report: &Report) {
        for tried in 1.. {
            let Err(error) = self
                .service
                .audit_network(&self.session, NetworkEvent::Closed(report))
                .await
            else {
                return;
            };
            if tried == AUDIT_TRIES {
                return self.unrecorded(report, &error);
            }
            sleep(AUDIT_RETRY).await;
        }
    }

    /// The server's log has what the audit log could not take.
    fn unrecorded(&self, report: &Report, error: &ProjectHttpError) {
        tracing::error!(
            event_name = "network_gateway.audit_failed",
            session = self.session.id,
            user = %self.session.user_id,
            ?report,
            %error,
            "could not record a network gateway session"
        );
    }
}

async fn serve(
    websocket: WebSocket,
    connection: Connection,
    gateway: Arc<NetworkGateway>,
    admission: Admission,
) {
    let limits = *gateway.limits();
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
    let report = session.report();
    // Side by side with the frames and not between them: a page that takes no replies holds up its
    // frames, and must not hold up losing its access.
    let reason = tokio::select! {
        reason = connection.revoked(&limits) => Some(reason),
        reason = relay(&mut stream, &mut session) => reason,
        () = connection.record(&limits, &report) => None,
        _ = &mut writer => None,
    };
    // Ends every connection before the page hears that the session is over.
    drop(session);
    let report = report.read();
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
    connection.record_end(&report).await;
}

/// Passes the page's frames to the session until either is done; `None` when the page left.
async fn relay(stream: &mut SplitStream<WebSocket>, session: &mut Session) -> Option<CloseReason> {
    let mut last_seen = Instant::now();
    loop {
        tokio::select! {
            incoming = stream.next() => {
                let Some(Ok(message)) = incoming else { return None };
                last_seen = Instant::now();
                match message {
                    Message::Binary(frame) => {
                        if session.receive(&frame).await.is_err() {
                            return Some((1008, "protocol violation"));
                        }
                    }
                    Message::Text(_) => return Some((1008, "protocol violation")),
                    Message::Ping(_) | Message::Pong(_) => {}
                    Message::Close(_) => return None,
                }
            }
            () = session.settle() => {}
            () = sleep_until(last_seen + SILENCE) => return Some((1001, "idle")),
        }
    }
}
