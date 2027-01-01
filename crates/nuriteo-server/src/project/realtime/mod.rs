//! Realtime collaboration: one WebSocket room per project.
//!
//! Collaborators who have the same file open edit one shared Yjs document
//! (y-protocols sync and awareness, see [`frame`]). The server holds that
//! document in memory while anyone has the file open, answers sync requests
//! from it, and relays updates and cursors. It never writes files: each
//! Studio applies the shared text to its own local draft, and "save to
//! server" stays the ordinary versioned save.
//!
//! Rooms live in this process. With more than one Core replica every member
//! of a project's room must reach the same replica (sticky routing by
//! project path); see `docs/design/realtime-collaboration.md` for the
//! multi-instance options.

mod frame;
mod room;
mod socket;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use axum::Router;
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::ws::rejection::WebSocketUpgradeRejection;
use axum::extract::{Extension, Path, State};
use axum::http::HeaderMap;
use axum::response::Response;
use axum::routing::get;
use sha2::{Digest, Sha256};

use crate::http::{HttpError, RequestId};
use crate::identity::BrowserMethod;

use super::ProjectId;
use super::http_routes::{BrowserHeaders, map_error, parse_owner, parse_project_id, validation};
use super::http_service::{ProjectHttpService, SessionUse};
use room::{ConnectionId, MemberHandle, MemberIdentity, Room};
pub(crate) use socket::Credentials;

pub(crate) const REALTIME: &str =
    "/api/v1/workspaces/{owner_type}/{owner_id}/projects/{project_id}/realtime";

/// Bounds on one Core process's realtime traffic.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RealtimeLimits {
    /// The largest WebSocket message, which bounds one Yjs update. A file
    /// opened in the Studio is at most 1 MiB.
    pub max_message_bytes: usize,
    /// The largest shared document, history included.
    pub max_doc_bytes: usize,
    pub max_members_per_room: usize,
    /// Tabs one user may have connected to the same project.
    pub max_connections_per_user: usize,
    pub max_docs_per_room: usize,
    pub max_docs_per_member: usize,
    /// Sustained messages per second per connection, after the burst.
    pub messages_per_second: u32,
    pub message_burst: u32,
    /// Sustained bytes per second per connection, after the burst.
    pub bytes_per_second: usize,
    pub byte_burst: usize,
    /// How often an open connection's Session and role are checked again.
    pub recheck_interval: Duration,
    pub ping_interval: Duration,
    /// A connection that sends nothing, not even a pong, for this long is closed.
    pub idle_timeout: Duration,
}

impl Default for RealtimeLimits {
    fn default() -> Self {
        Self {
            max_message_bytes: 2 * 1024 * 1024,
            max_doc_bytes: 8 * 1024 * 1024,
            max_members_per_room: 32,
            max_connections_per_user: 8,
            max_docs_per_room: 64,
            max_docs_per_member: 32,
            messages_per_second: 60,
            message_burst: 300,
            bytes_per_second: 512 * 1024,
            byte_burst: 4 * 1024 * 1024,
            recheck_interval: Duration::from_secs(30),
            ping_interval: Duration::from_secs(20),
            idle_timeout: Duration::from_secs(60),
        }
    }
}

/// Every project room in this process.
pub struct RealtimeHub {
    limits: RealtimeLimits,
    rooms: Mutex<HashMap<ProjectId, Arc<Mutex<Room>>>>,
    next_connection: AtomicU64,
}

impl std::fmt::Debug for RealtimeHub {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("RealtimeHub")
            .field("limits", &self.limits)
            .finish_non_exhaustive()
    }
}

impl RealtimeHub {
    #[must_use]
    pub fn new(limits: RealtimeLimits) -> Self {
        Self {
            limits,
            rooms: Mutex::new(HashMap::new()),
            next_connection: AtomicU64::new(1),
        }
    }

    fn admits(&self, project_id: ProjectId, user_id: &str) -> bool {
        lock(&self.rooms)
            .get(&project_id)
            .is_none_or(|room| lock(room).admits(user_id))
    }

    fn join(
        &self,
        project_id: ProjectId,
        identity: MemberIdentity,
        can_edit: bool,
        handle: MemberHandle,
    ) -> Option<(ConnectionId, Arc<Mutex<Room>>)> {
        let mut rooms = lock(&self.rooms);
        let room = Arc::clone(
            rooms
                .entry(project_id)
                .or_insert_with(|| Arc::new(Mutex::new(Room::new(self.limits)))),
        );
        let mut guard = lock(&room);
        if !guard.admits(&identity.user_id) {
            return None;
        }
        let id = self.next_connection.fetch_add(1, Ordering::Relaxed);
        guard.join(id, identity, can_edit, handle);
        drop(guard);
        Some((id, room))
    }

    fn leave(&self, project_id: ProjectId, id: ConnectionId, room: &Arc<Mutex<Room>>) {
        let mut rooms = lock(&self.rooms);
        let mut guard = lock(room);
        guard.leave(id);
        if guard.is_empty() {
            drop(guard);
            if rooms
                .get(&project_id)
                .is_some_and(|current| Arc::ptr_eq(current, room))
            {
                rooms.remove(&project_id);
            }
        }
    }
}

/// A panic while a room was locked leaves its state as consistent as the
/// last completed message; the room keeps serving rather than failing every
/// later lock.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// One of eight cursor colors, stable per user.
fn color_for(user_id: &str) -> &'static str {
    const PALETTE: [&str; 8] = [
        "#2563eb", "#db2777", "#059669", "#d97706", "#7c3aed", "#0891b2", "#dc2626", "#65a30d",
    ];
    let digest = Sha256::digest(user_id.as_bytes());
    PALETTE[usize::from(digest[0]) % PALETTE.len()]
}

pub(crate) fn router(service: ProjectHttpService) -> Router {
    Router::new()
        .route(REALTIME, get(connect))
        .with_state(service)
}

/// Opens the project's room. Answers 401, 403 or 404 like the project's
/// other routes before upgrading, and 429 when the room is full.
async fn connect(
    State(service): State<ProjectHttpService>,
    Extension(request_id): Extension<RequestId>,
    Path((owner_type, owner_id, project_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Result<Response, HttpError> {
    let owner = parse_owner(&owner_type, &owner_id, &request_id, REALTIME)?;
    let project_id = parse_project_id(&project_id, &request_id, REALTIME)?;
    let browser = BrowserHeaders::read(&headers, &request_id, REALTIME)?;
    let grant = service
        .realtime_grant(
            browser.request(BrowserMethod::Get),
            SessionUse::Renew,
            owner,
            project_id,
        )
        .await
        .map_err(|error| map_error(error, request_id.clone(), REALTIME))?;
    let upgrade = upgrade.map_err(|_| validation(&request_id, REALTIME, "upgrade"))?;
    let hub = service
        .realtime_hub()
        .map_err(|error| map_error(error, request_id.clone(), REALTIME))?;
    let user_id = grant.user_id.to_string();
    if !hub.admits(project_id, &user_id) {
        return Err(HttpError::rate_limited(request_id, REALTIME));
    }
    let credentials = socket::Credentials::copy(&browser);
    let limits = hub.limits;
    Ok(upgrade
        .max_message_size(limits.max_message_bytes)
        .max_frame_size(limits.max_message_bytes)
        .on_upgrade(move |websocket| {
            socket::serve(
                websocket,
                socket::Connection {
                    service,
                    hub,
                    owner,
                    project_id,
                    credentials,
                    identity: MemberIdentity {
                        color: color_for(&user_id),
                        user_id,
                        name: grant.display_name,
                    },
                    can_edit: grant.can_edit,
                },
            )
        }))
}
