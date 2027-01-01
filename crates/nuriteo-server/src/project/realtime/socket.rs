//! One member's WebSocket: reads frames into the room, writes the room's
//! messages out, and keeps checking that the member may stay.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message, Utf8Bytes, WebSocket};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use tokio::sync::{mpsc, watch};
use tokio::time::{Instant, MissedTickBehavior, interval_at, timeout};

use crate::identity::{BrowserMethod, BrowserRequestHeaders};
use crate::project::{ProjectHttpError, ProjectHttpService, ProjectId, ProjectOwner};

use super::frame::ClientControl;
use super::room::{CloseReason, MemberHandle, MemberIdentity, Room};
use super::{RealtimeHub, RealtimeLimits, lock};
use crate::project::http_routes::BrowserHeaders;
use crate::project::http_service::{RealtimeGrant, SessionUse};

/// Messages waiting for a slow socket before the room gives up on it.
const OUTBOX_CAPACITY: usize = 512;
/// Access checks may fail this many times in a row (database restart)
/// before the connection is closed.
const MAX_TRANSIENT_CHECK_FAILURES: u32 = 3;
const CLOSE_GRACE: Duration = Duration::from_secs(2);

/// The cookie and Origin headers of the upgrade request, kept to check the
/// Session again while the connection is open.
pub(crate) struct Credentials {
    cookies: Vec<String>,
    origins: Vec<String>,
}

impl Credentials {
    pub(crate) fn copy(browser: &BrowserHeaders<'_>) -> Self {
        let request = browser.request(BrowserMethod::Get);
        Self {
            cookies: request
                .cookie_headers
                .iter()
                .map(|value| (*value).to_owned())
                .collect(),
            origins: request
                .origins
                .iter()
                .map(|value| (*value).to_owned())
                .collect(),
        }
    }
}

impl Credentials {
    /// What the Session may do in the project now. Asking does not keep the Session from going idle.
    pub(crate) async fn grant(
        &self,
        service: &ProjectHttpService,
        owner: ProjectOwner,
        project_id: ProjectId,
    ) -> Result<RealtimeGrant, ProjectHttpError> {
        let cookies: Vec<&str> = self.cookies.iter().map(String::as_str).collect();
        let origins: Vec<&str> = self.origins.iter().map(String::as_str).collect();
        let request = BrowserRequestHeaders {
            method: BrowserMethod::Get,
            origins: &origins,
            cookie_headers: &cookies,
            csrf_headers: &[],
        };
        service
            .realtime_grant(request, SessionUse::Check, owner, project_id)
            .await
    }
}

pub(super) struct Connection {
    pub(super) service: ProjectHttpService,
    pub(super) hub: Arc<RealtimeHub>,
    pub(super) owner: ProjectOwner,
    pub(super) project_id: ProjectId,
    pub(super) credentials: Credentials,
    pub(super) identity: MemberIdentity,
    pub(super) can_edit: bool,
}

pub(super) async fn serve(websocket: WebSocket, connection: Connection) {
    let limits = connection.hub.limits;
    let (outbox, mut outbox_rx) = mpsc::channel(OUTBOX_CAPACITY);
    let (kick, mut kick_rx) = watch::channel(None);
    let (mut sink, mut stream) = websocket.split();
    let joined = connection.hub.join(
        connection.project_id,
        connection.identity.clone(),
        connection.can_edit,
        MemberHandle {
            outbox: outbox.clone(),
            kick,
        },
    );
    let Some((id, room)) = joined else {
        let _ = sink.send(close_message(CloseReason::SLOW_CONSUMER)).await;
        return;
    };
    let writer = tokio::spawn(async move {
        while let Some(message) = outbox_rx.recv().await {
            let closing = matches!(message, Message::Close(_));
            if sink.send(message).await.is_err() || closing {
                break;
            }
        }
        let _ = sink.close().await;
    });

    let mut limiter = RateLimiter::new(&limits);
    let mut ping = interval_at(Instant::now() + limits.ping_interval, limits.ping_interval);
    ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut recheck = interval_at(
        Instant::now() + limits.recheck_interval,
        limits.recheck_interval,
    );
    recheck.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut last_seen = Instant::now();
    let mut failed_checks = 0;
    let reason = loop {
        tokio::select! {
            incoming = stream.next() => {
                let Some(Ok(message)) = incoming else { break None };
                last_seen = Instant::now();
                if let Err(reason) = receive(&room, id, &mut limiter, message) {
                    break reason;
                }
            }
            _ = ping.tick() => {
                if last_seen.elapsed() > limits.idle_timeout {
                    break Some(CloseReason::IDLE);
                }
                let _ = outbox.try_send(Message::Ping(Bytes::new()));
            }
            _ = recheck.tick() => {
                match check_access(&connection).await {
                    Ok(can_edit) => {
                        failed_checks = 0;
                        lock(&room).set_can_edit(id, can_edit);
                    }
                    Err(Some(reason)) => break Some(reason),
                    Err(None) => {
                        failed_checks += 1;
                        if failed_checks >= MAX_TRANSIENT_CHECK_FAILURES {
                            break Some(CloseReason::UNAVAILABLE);
                        }
                    }
                }
            }
            changed = kick_rx.changed() => {
                let kicked = *kick_rx.borrow();
                if changed.is_err() || kicked.is_some() {
                    break kicked;
                }
            }
        }
    };
    connection.hub.leave(connection.project_id, id, &room);
    if let Some(reason) = reason {
        let _ = timeout(CLOSE_GRACE, outbox.send(close_message(reason))).await;
    }
    drop(outbox);
    let _ = timeout(CLOSE_GRACE, writer).await;
}

/// `Err(None)` ends the connection quietly (the client closed it).
fn receive(
    room: &Mutex<Room>,
    id: u64,
    limiter: &mut RateLimiter,
    message: Message,
) -> Result<(), Option<CloseReason>> {
    match message {
        Message::Text(text) => {
            if !limiter.allow(text.len()) {
                return Err(Some(CloseReason::RATE_LIMITED));
            }
            let control: ClientControl =
                serde_json::from_str(text.as_str()).map_err(|_| Some(CloseReason::PROTOCOL))?;
            lock(room).control(id, control).map_err(Some)
        }
        Message::Binary(bytes) => {
            if !limiter.allow(bytes.len()) {
                return Err(Some(CloseReason::RATE_LIMITED));
            }
            lock(room).binary(id, &bytes).map_err(Some)
        }
        Message::Ping(_) | Message::Pong(_) => Ok(()),
        Message::Close(_) => Err(None),
    }
}

/// Whether the member may still edit, or why it must leave (`None` for a
/// transient failure).
async fn check_access(connection: &Connection) -> Result<bool, Option<CloseReason>> {
    match connection
        .credentials
        .grant(&connection.service, connection.owner, connection.project_id)
        .await
    {
        Ok(grant) if grant.user_id.to_string() == connection.identity.user_id => Ok(grant.can_edit),
        Ok(_) | Err(ProjectHttpError::AuthenticationFailed) => {
            Err(Some(CloseReason::UNAUTHENTICATED))
        }
        Err(ProjectHttpError::Forbidden | ProjectHttpError::NotFound) => {
            Err(Some(CloseReason::FORBIDDEN))
        }
        Err(_) => Err(None),
    }
}

fn close_message(reason: CloseReason) -> Message {
    Message::Close(Some(CloseFrame {
        code: reason.code,
        reason: Utf8Bytes::from_static(reason.reason),
    }))
}

/// Token buckets for message count and bytes.
struct RateLimiter {
    messages: f64,
    bytes: f64,
    message_rate: f64,
    message_burst: f64,
    byte_rate: f64,
    byte_burst: f64,
    last: Instant,
}

impl RateLimiter {
    fn new(limits: &RealtimeLimits) -> Self {
        let message_burst = f64::from(limits.message_burst);
        let byte_burst = limits.byte_burst.max(limits.max_message_bytes) as f64;
        Self {
            messages: message_burst,
            bytes: byte_burst,
            message_rate: f64::from(limits.messages_per_second),
            message_burst,
            byte_rate: limits.bytes_per_second as f64,
            byte_burst,
            last: Instant::now(),
        }
    }

    fn allow(&mut self, size: usize) -> bool {
        let now = Instant::now();
        let elapsed = now.duration_since(self.last).as_secs_f64();
        self.last = now;
        self.messages = (self.messages + elapsed * self.message_rate).min(self.message_burst);
        self.bytes = (self.bytes + elapsed * self.byte_rate).min(self.byte_burst);
        let size = size as f64;
        if self.messages < 1.0 || self.bytes < size {
            return false;
        }
        self.messages -= 1.0;
        self.bytes -= size;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rate_limiter_allows_a_burst_then_refuses() {
        let limits = RealtimeLimits {
            message_burst: 3,
            messages_per_second: 1,
            ..RealtimeLimits::default()
        };
        let mut limiter = RateLimiter::new(&limits);
        assert!((0..3).all(|_| limiter.allow(10)));
        assert!(!limiter.allow(10));
    }

    #[test]
    fn rate_limiter_bounds_bytes() {
        let limits = RealtimeLimits {
            max_message_bytes: 100,
            byte_burst: 100,
            bytes_per_second: 1,
            ..RealtimeLimits::default()
        };
        let mut limiter = RateLimiter::new(&limits);
        assert!(limiter.allow(80));
        assert!(!limiter.allow(80));
    }
}
