//! One project's room: who is connected, and a shared Yjs document for each
//! file someone has open. The room lives in this process's memory while at
//! least one connection is open; the last one to leave drops it.

use std::collections::{BTreeMap, BTreeSet};

use axum::extract::ws::{Message, Utf8Bytes};
use serde_json::{Value, json};
use tokio::sync::{mpsc, watch};
use yrs::updates::decoder::Decode;
use yrs::{Doc, ReadTxn, StateVector, Transact, Update};

use super::RealtimeLimits;
use super::frame::{
    self, AwarenessEntry, ClientControl, DocFrame, FrameError, SYNC_STEP_1, SYNC_STEP_2,
    SYNC_UPDATE, YMessage,
};

pub(crate) type ConnectionId = u64;

/// Why the server ends a connection, as a WebSocket close code and reason.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct CloseReason {
    pub(crate) code: u16,
    pub(crate) reason: &'static str,
}

impl CloseReason {
    pub(crate) const PROTOCOL: Self = Self {
        code: 1008,
        reason: "protocol violation",
    };
    pub(crate) const RATE_LIMITED: Self = Self {
        code: 1008,
        reason: "rate limited",
    };
    pub(crate) const TOO_LARGE: Self = Self {
        code: 1009,
        reason: "document too large",
    };
    pub(crate) const SLOW_CONSUMER: Self = Self {
        code: 1013,
        reason: "connection too slow",
    };
    pub(crate) const IDLE: Self = Self {
        code: 1001,
        reason: "idle",
    };
    pub(crate) const UNAUTHENTICATED: Self = Self {
        code: 4401,
        reason: "session ended",
    };
    pub(crate) const FORBIDDEN: Self = Self {
        code: 4403,
        reason: "access revoked",
    };
    pub(crate) const UNAVAILABLE: Self = Self {
        code: 1011,
        reason: "access check unavailable",
    };
}

/// The identity a connection shows to the room. It comes from the Session,
/// never from the client.
#[derive(Debug, Clone)]
pub(crate) struct MemberIdentity {
    pub(crate) user_id: String,
    pub(crate) name: String,
    pub(crate) color: &'static str,
}

pub(crate) struct MemberHandle {
    pub(crate) outbox: mpsc::Sender<Message>,
    pub(crate) kick: watch::Sender<Option<CloseReason>>,
}

struct Member {
    identity: MemberIdentity,
    can_edit: bool,
    focus: Option<String>,
    docs: BTreeSet<String>,
    /// Awareness client ids this connection published, per document.
    handle: MemberHandle,
    read_only_noticed: bool,
}

struct SharedDoc {
    doc: Doc,
    /// Names this document's lifetime. A client that reconnects to a
    /// document with another epoch starts a fresh replica instead of merging
    /// a replica of a document that no longer exists (which would duplicate
    /// its text).
    epoch: String,
    seeded: bool,
    seeder: Option<ConnectionId>,
    subscribers: BTreeSet<ConnectionId>,
    awareness: BTreeMap<u64, AwarenessState>,
    /// An upper bound of the encoded document, recomputed when it nears the limit.
    approximate_bytes: usize,
}

struct AwarenessState {
    clock: u64,
    json: String,
    owner: ConnectionId,
}

/// The largest awareness state one client may publish.
const MAX_AWARENESS_STATE_BYTES: usize = 4096;
/// Awareness client ids one connection may own per document.
const MAX_AWARENESS_CLIENTS_PER_MEMBER: usize = 4;

pub(crate) struct Room {
    limits: RealtimeLimits,
    members: BTreeMap<ConnectionId, Member>,
    docs: BTreeMap<String, SharedDoc>,
}

impl Room {
    pub(crate) const fn new(limits: RealtimeLimits) -> Self {
        Self {
            limits,
            members: BTreeMap::new(),
            docs: BTreeMap::new(),
        }
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.members.is_empty()
    }

    /// Whether one more connection of this user fits.
    pub(crate) fn admits(&self, user_id: &str) -> bool {
        self.members.len() < self.limits.max_members_per_room
            && self
                .members
                .values()
                .filter(|member| member.identity.user_id == user_id)
                .count()
                < self.limits.max_connections_per_user
    }

    pub(crate) fn join(
        &mut self,
        id: ConnectionId,
        identity: MemberIdentity,
        can_edit: bool,
        handle: MemberHandle,
    ) {
        let welcome = json!({
            "type": "welcome",
            "connectionId": id.to_string(),
            "self": identity_json(&identity),
            "canEdit": can_edit,
            "limits": {
                "maxDocs": self.limits.max_docs_per_member,
                "maxMessageBytes": self.limits.max_message_bytes,
                "maxDocBytes": self.limits.max_doc_bytes,
            },
        });
        self.members.insert(
            id,
            Member {
                identity,
                can_edit,
                focus: None,
                docs: BTreeSet::new(),
                handle,
                read_only_noticed: false,
            },
        );
        self.send_text(id, &welcome);
        self.broadcast_presence();
    }

    pub(crate) fn leave(&mut self, id: ConnectionId) {
        let Some(member) = self.members.remove(&id) else {
            return;
        };
        for path in member.docs {
            self.unsubscribe(id, &path);
        }
        self.broadcast_presence();
    }

    pub(crate) fn set_can_edit(&mut self, id: ConnectionId, can_edit: bool) {
        let Some(member) = self.members.get_mut(&id) else {
            return;
        };
        if member.can_edit == can_edit {
            return;
        }
        member.can_edit = can_edit;
        member.read_only_noticed = false;
        self.send_text(id, &json!({"type": "access", "canEdit": can_edit}));
        // A reader cannot finish seeding; hand it to a writer.
        let seeding: Vec<String> = self
            .docs
            .iter()
            .filter(|(_, doc)| doc.seeder == Some(id))
            .map(|(path, _)| path.clone())
            .collect();
        if !can_edit {
            for path in seeding {
                self.reassign_seeder(&path);
            }
        }
        self.broadcast_presence();
    }

    pub(crate) fn control(
        &mut self,
        id: ConnectionId,
        control: ClientControl,
    ) -> Result<(), CloseReason> {
        match control {
            ClientControl::Open { path } => self.open(id, path),
            ClientControl::Close { path } => {
                frame::validate_path(&path).map_err(|_| CloseReason::PROTOCOL)?;
                if self.member_mut(id)?.docs.remove(&path) {
                    self.unsubscribe(id, &path);
                    self.broadcast_presence();
                }
                Ok(())
            }
            ClientControl::Seeded { path } => {
                let member = self.member(id)?;
                if !member.can_edit {
                    return Ok(());
                }
                let doc = self.docs.get_mut(&path).ok_or(CloseReason::PROTOCOL)?;
                if doc.seeder == Some(id) && !doc.seeded {
                    self.mark_seeded(&path);
                }
                Ok(())
            }
            ClientControl::Focus { path } => {
                if let Some(path) = &path {
                    frame::validate_path(path).map_err(|_| CloseReason::PROTOCOL)?;
                }
                let member = self.member_mut(id)?;
                if member.focus != path {
                    member.focus = path;
                    self.broadcast_presence();
                }
                Ok(())
            }
            ClientControl::Saved { project_version } => {
                let member = self.member(id)?;
                if !member.can_edit {
                    return Ok(());
                }
                let notice = json!({
                    "type": "saved",
                    "by": identity_json(&member.identity),
                    "projectVersion": project_version,
                });
                let others: Vec<ConnectionId> = self
                    .members
                    .keys()
                    .copied()
                    .filter(|other| *other != id)
                    .collect();
                for other in others {
                    self.send_text(other, &notice);
                }
                Ok(())
            }
        }
    }

    fn open(&mut self, id: ConnectionId, path: String) -> Result<(), CloseReason> {
        frame::validate_path(&path).map_err(|_| CloseReason::PROTOCOL)?;
        let max_docs = self.limits.max_docs_per_member;
        let member = self.member(id)?;
        if member.docs.contains(&path) {
            return Ok(());
        }
        let can_edit = member.can_edit;
        if member.docs.len() >= max_docs
            || (!self.docs.contains_key(&path) && self.docs.len() >= self.limits.max_docs_per_room)
        {
            self.send_text(
                id,
                &json!({"type": "error", "code": "TOO_MANY_DOCUMENTS", "path": path}),
            );
            return Ok(());
        }
        self.member_mut(id)?.docs.insert(path.clone());
        let doc = self.docs.entry(path.clone()).or_insert_with(|| SharedDoc {
            doc: Doc::new(),
            epoch: uuid::Uuid::new_v4().simple().to_string(),
            seeded: false,
            seeder: None,
            subscribers: BTreeSet::new(),
            awareness: BTreeMap::new(),
            approximate_bytes: 0,
        });
        doc.subscribers.insert(id);
        let seeder_present = doc
            .seeder
            .is_some_and(|seeder| doc.subscribers.contains(&seeder));
        let state = if doc.seeded {
            "ready"
        } else if can_edit && !seeder_present {
            doc.seeder = Some(id);
            "seed"
        } else {
            "pending"
        };
        let epoch = doc.epoch.clone();
        let full_state = doc.seeded.then(|| {
            doc.doc
                .transact()
                .encode_state_as_update_v1(&StateVector::default())
        });
        let state_vector = doc.doc.transact().state_vector();
        let awareness: Vec<AwarenessEntry> = doc
            .awareness
            .iter()
            .map(|(client_id, state)| AwarenessEntry {
                client_id: *client_id,
                clock: state.clock,
                json: state.json.clone(),
            })
            .collect();
        self.send_text(
            id,
            &json!({"type": "opened", "path": path, "state": state, "epoch": epoch}),
        );
        if let Some(update) = full_state {
            self.send_binary(id, frame::encode_sync(&path, SYNC_STEP_2, &update));
        }
        if can_edit && state != "seed" {
            // Asks a reconnecting writer for edits the room has not seen.
            use yrs::updates::encoder::Encode;
            self.send_binary(
                id,
                frame::encode_sync(&path, SYNC_STEP_1, &state_vector.encode_v1()),
            );
        }
        if !awareness.is_empty() {
            self.send_binary(id, frame::encode_awareness(&path, &awareness));
        }
        self.broadcast_presence();
        Ok(())
    }

    /// Handles one binary frame from a connection.
    pub(crate) fn binary(&mut self, id: ConnectionId, bytes: &[u8]) -> Result<(), CloseReason> {
        let DocFrame { path, message } =
            frame::decode_frame(bytes).map_err(|error| match error {
                FrameError::Malformed | FrameError::InvalidPath | FrameError::Unsupported => {
                    CloseReason::PROTOCOL
                }
            })?;
        let member = self.member(id)?;
        if !member.docs.contains(path) {
            // A message can race a close; the client is told nothing and
            // simply reopens if it still wants the file.
            return Ok(());
        }
        match message {
            YMessage::SyncStep1(state_vector) => {
                let state_vector =
                    StateVector::decode_v1(state_vector).map_err(|_| CloseReason::PROTOCOL)?;
                let doc = self.docs.get(path).ok_or(CloseReason::PROTOCOL)?;
                let update = doc.doc.transact().encode_state_as_update_v1(&state_vector);
                self.send_binary(id, frame::encode_sync(path, SYNC_STEP_2, &update));
                Ok(())
            }
            YMessage::SyncStep2(update) | YMessage::Update(update) => {
                self.apply_update(id, path, update)
            }
            YMessage::Awareness(entries) => {
                self.apply_awareness(id, path, entries);
                Ok(())
            }
            YMessage::QueryAwareness => {
                let doc = self.docs.get(path).ok_or(CloseReason::PROTOCOL)?;
                let entries: Vec<AwarenessEntry> = doc
                    .awareness
                    .iter()
                    .map(|(client_id, state)| AwarenessEntry {
                        client_id: *client_id,
                        clock: state.clock,
                        json: state.json.clone(),
                    })
                    .collect();
                self.send_binary(id, frame::encode_awareness(path, &entries));
                Ok(())
            }
        }
    }

    fn apply_update(
        &mut self,
        id: ConnectionId,
        path: &str,
        update: &[u8],
    ) -> Result<(), CloseReason> {
        let member = self.members.get_mut(&id).ok_or(CloseReason::PROTOCOL)?;
        if !member.can_edit {
            // Readers' edits never reach the shared document. Say so once.
            if !member.read_only_noticed {
                member.read_only_noticed = true;
                self.send_text(
                    id,
                    &json!({"type": "error", "code": "READ_ONLY", "path": path}),
                );
            }
            return Ok(());
        }
        let max_doc_bytes = self.limits.max_doc_bytes;
        let doc = self.docs.get_mut(path).ok_or(CloseReason::PROTOCOL)?;
        if doc.approximate_bytes + update.len() > max_doc_bytes {
            doc.approximate_bytes = doc
                .doc
                .transact()
                .encode_state_as_update_v1(&StateVector::default())
                .len();
            if doc.approximate_bytes + update.len() > max_doc_bytes {
                return Err(CloseReason::TOO_LARGE);
            }
        }
        let decoded = Update::decode_v1(update).map_err(|_| CloseReason::PROTOCOL)?;
        doc.doc
            .transact_mut()
            .apply_update(decoded)
            .map_err(|_| CloseReason::PROTOCOL)?;
        doc.approximate_bytes += update.len();
        let relay = frame::encode_sync(path, SYNC_UPDATE, update);
        let others: Vec<ConnectionId> = doc
            .subscribers
            .iter()
            .copied()
            .filter(|other| *other != id)
            .collect();
        let finishes_seeding = !doc.seeded;
        for other in others {
            self.send_binary(other, relay.clone());
        }
        if finishes_seeding {
            self.mark_seeded(path);
        }
        Ok(())
    }

    /// Stores the states a connection publishes, with the user its Session
    /// names in place of whatever the client wrote, and relays them.
    fn apply_awareness(&mut self, id: ConnectionId, path: &str, entries: Vec<AwarenessEntry>) {
        let Some(identity) = self.members.get(&id).map(|member| member.identity.clone()) else {
            return;
        };
        let Some(doc) = self.docs.get_mut(path) else {
            return;
        };
        let mut owned = doc
            .awareness
            .values()
            .filter(|state| state.owner == id)
            .count();
        let mut accepted = Vec::with_capacity(entries.len());
        for entry in entries {
            if entry.json.len() > MAX_AWARENESS_STATE_BYTES {
                continue;
            }
            let existing = doc.awareness.get(&entry.client_id);
            if existing.is_some_and(|state| state.owner != id || entry.clock < state.clock) {
                continue;
            }
            if entry.json == "null" {
                if doc.awareness.remove(&entry.client_id).is_some() {
                    owned -= 1;
                    accepted.push(entry);
                }
                continue;
            }
            let Ok(Value::Object(mut state)) = serde_json::from_str::<Value>(&entry.json) else {
                continue;
            };
            if existing.is_none() {
                if owned >= MAX_AWARENESS_CLIENTS_PER_MEMBER {
                    continue;
                }
                owned += 1;
            }
            state.insert("user".to_owned(), identity_json(&identity));
            let json = Value::Object(state).to_string();
            doc.awareness.insert(
                entry.client_id,
                AwarenessState {
                    clock: entry.clock,
                    json: json.clone(),
                    owner: id,
                },
            );
            accepted.push(AwarenessEntry {
                client_id: entry.client_id,
                clock: entry.clock,
                json,
            });
        }
        if accepted.is_empty() {
            return;
        }
        let relay = frame::encode_awareness(path, &accepted);
        let others: Vec<ConnectionId> = doc
            .subscribers
            .iter()
            .copied()
            .filter(|other| *other != id)
            .collect();
        for other in others {
            self.send_binary(other, relay.clone());
        }
    }

    fn unsubscribe(&mut self, id: ConnectionId, path: &str) {
        let Some(doc) = self.docs.get_mut(path) else {
            return;
        };
        doc.subscribers.remove(&id);
        let removed: Vec<AwarenessEntry> = doc
            .awareness
            .iter()
            .filter(|(_, state)| state.owner == id)
            .map(|(client_id, state)| AwarenessEntry {
                client_id: *client_id,
                clock: state.clock + 1,
                json: "null".to_owned(),
            })
            .collect();
        for entry in &removed {
            doc.awareness.remove(&entry.client_id);
        }
        if doc.subscribers.is_empty() {
            self.docs.remove(path);
            return;
        }
        let reassigns = doc.seeder == Some(id) && !doc.seeded;
        let subscribers: Vec<ConnectionId> = doc.subscribers.iter().copied().collect();
        if !removed.is_empty() {
            let relay = frame::encode_awareness(path, &removed);
            for other in subscribers {
                self.send_binary(other, relay.clone());
            }
        }
        if reassigns {
            self.reassign_seeder(path);
        }
    }

    /// Hands an unseeded document to another writer who has it open.
    fn reassign_seeder(&mut self, path: &str) {
        let Some(doc) = self.docs.get(path) else {
            return;
        };
        let next = doc.subscribers.iter().copied().find(|candidate| {
            self.members
                .get(candidate)
                .is_some_and(|member| member.can_edit)
        });
        let epoch = doc.epoch.clone();
        if let Some(doc) = self.docs.get_mut(path) {
            doc.seeder = next;
        }
        if let Some(next) = next {
            self.send_text(
                next,
                &json!({"type": "opened", "path": path, "state": "seed", "epoch": epoch}),
            );
        }
    }

    fn mark_seeded(&mut self, path: &str) {
        let Some(doc) = self.docs.get_mut(path) else {
            return;
        };
        doc.seeded = true;
        let waiting: Vec<ConnectionId> = doc
            .subscribers
            .iter()
            .copied()
            .filter(|subscriber| Some(*subscriber) != doc.seeder)
            .collect();
        doc.seeder = None;
        for subscriber in waiting {
            self.send_text(subscriber, &json!({"type": "ready", "path": path}));
        }
    }

    fn broadcast_presence(&mut self) {
        let members: Vec<Value> = self
            .members
            .iter()
            .map(|(id, member)| {
                json!({
                    "connectionId": id.to_string(),
                    "user": identity_json(&member.identity),
                    "canEdit": member.can_edit,
                    "path": member.focus,
                })
            })
            .collect();
        let docs: Vec<&String> = self.docs.keys().collect();
        let presence = json!({"type": "presence", "members": members, "docs": docs});
        let ids: Vec<ConnectionId> = self.members.keys().copied().collect();
        for id in ids {
            self.send_text(id, &presence);
        }
    }

    fn member(&self, id: ConnectionId) -> Result<&Member, CloseReason> {
        self.members.get(&id).ok_or(CloseReason::PROTOCOL)
    }

    fn member_mut(&mut self, id: ConnectionId) -> Result<&mut Member, CloseReason> {
        self.members.get_mut(&id).ok_or(CloseReason::PROTOCOL)
    }

    fn send_text(&self, id: ConnectionId, value: &Value) {
        self.send(id, Message::Text(Utf8Bytes::from(value.to_string())));
    }

    fn send_binary(&self, id: ConnectionId, bytes: Vec<u8>) {
        self.send(id, Message::Binary(bytes.into()));
    }

    /// Never waits: a connection whose outbox is full is closed rather than
    /// holding the room up.
    fn send(&self, id: ConnectionId, message: Message) {
        let Some(member) = self.members.get(&id) else {
            return;
        };
        if member.handle.outbox.try_send(message).is_err() {
            member
                .handle
                .kick
                .send_if_modified(|reason| reason.replace(CloseReason::SLOW_CONSUMER).is_none());
        }
    }
}

fn identity_json(identity: &MemberIdentity) -> Value {
    json!({"id": identity.user_id, "name": identity.name, "color": identity.color})
}

#[cfg(test)]
mod tests {
    use super::*;
    use yrs::{GetString, Text};

    struct Probe {
        outbox: mpsc::Receiver<Message>,
        kick: watch::Receiver<Option<CloseReason>>,
    }

    impl Probe {
        fn drain(&mut self) -> Vec<Message> {
            let mut messages = Vec::new();
            while let Ok(message) = self.outbox.try_recv() {
                messages.push(message);
            }
            messages
        }

        fn texts(&mut self) -> Vec<Value> {
            self.drain()
                .into_iter()
                .filter_map(|message| match message {
                    Message::Text(text) => serde_json::from_str(text.as_str()).ok(),
                    _ => None,
                })
                .collect()
        }
    }

    fn join(room: &mut Room, id: ConnectionId, name: &str, can_edit: bool) -> Probe {
        let (outbox, outbox_rx) = mpsc::channel(64);
        let (kick, kick_rx) = watch::channel(None);
        room.join(
            id,
            MemberIdentity {
                user_id: format!("user-{name}"),
                name: name.to_owned(),
                color: "#000000",
            },
            can_edit,
            MemberHandle { outbox, kick },
        );
        Probe {
            outbox: outbox_rx,
            kick: kick_rx,
        }
    }

    fn open(room: &mut Room, id: ConnectionId, path: &str) {
        room.control(id, ClientControl::Open { path: path.into() })
            .unwrap();
    }

    fn insert_update(text: &str) -> Vec<u8> {
        let doc = Doc::new();
        let content = doc.get_or_insert_text("content");
        let mut transaction = doc.transact_mut();
        content.insert(&mut transaction, 0, text);
        transaction.encode_update_v1()
    }

    #[test]
    fn first_writer_seeds_and_others_wait_until_ready() {
        let mut room = Room::new(RealtimeLimits::default());
        let mut alice = join(&mut room, 1, "alice", true);
        let mut bob = join(&mut room, 2, "bob", true);
        open(&mut room, 1, "a.ts");
        open(&mut room, 2, "a.ts");
        let opened = |texts: Vec<Value>| {
            texts
                .into_iter()
                .find(|text| text["type"] == "opened")
                .unwrap()["state"]
                .clone()
        };
        assert_eq!(opened(alice.texts()), "seed");
        assert_eq!(opened(bob.texts()), "pending");

        let update = insert_update("hello");
        room.binary(1, &frame::encode_sync("a.ts", SYNC_UPDATE, &update))
            .unwrap();
        let received = bob.drain();
        assert!(
            received
                .iter()
                .any(|message| matches!(message, Message::Binary(_)))
        );
        assert!(received.iter().any(|message| matches!(
            message,
            Message::Text(text) if text.as_str().contains("\"ready\"")
        )));
        let content = room.docs["a.ts"].doc.get_or_insert_text("content");
        assert_eq!(
            content.get_string(&room.docs["a.ts"].doc.transact()),
            "hello"
        );

        // A later opener gets the whole state at once.
        let mut carol = join(&mut room, 3, "carol", false);
        open(&mut room, 3, "a.ts");
        assert!(
            carol
                .drain()
                .iter()
                .any(|message| matches!(message, Message::Binary(_)))
        );
    }

    #[test]
    fn readers_cannot_change_the_document_or_seed_it() {
        let mut room = Room::new(RealtimeLimits::default());
        let mut reader = join(&mut room, 1, "reader", false);
        open(&mut room, 1, "a.ts");
        assert!(reader.texts().iter().any(|text| text["state"] == "pending"));
        room.binary(
            1,
            &frame::encode_sync("a.ts", SYNC_UPDATE, &insert_update("x")),
        )
        .unwrap();
        assert!(
            reader
                .texts()
                .iter()
                .any(|text| text["code"] == "READ_ONLY")
        );
        assert!(!room.docs["a.ts"].seeded);

        // A writer who joins becomes the seeder.
        let mut writer = join(&mut room, 2, "writer", true);
        open(&mut room, 2, "a.ts");
        assert!(writer.texts().iter().any(|text| text["state"] == "seed"));
    }

    #[test]
    fn awareness_names_the_session_user_and_clients_cannot_take_others_ids() {
        let mut room = Room::new(RealtimeLimits::default());
        let _alice = join(&mut room, 1, "alice", true);
        let mut bob = join(&mut room, 2, "bob", true);
        open(&mut room, 1, "a.ts");
        open(&mut room, 2, "a.ts");
        bob.drain();
        let forged = AwarenessEntry {
            client_id: 10,
            clock: 1,
            json: r#"{"user":{"name":"admin"},"selection":null}"#.into(),
        };
        room.binary(1, &frame::encode_awareness("a.ts", &[forged]))
            .unwrap();
        let relayed = bob
            .drain()
            .into_iter()
            .find_map(|message| match message {
                Message::Binary(bytes) => Some(bytes),
                _ => None,
            })
            .unwrap();
        let YMessage::Awareness(entries) = frame::decode_frame(&relayed).unwrap().message else {
            panic!("expected awareness");
        };
        let state: Value = serde_json::from_str(&entries[0].json).unwrap();
        assert_eq!(state["user"]["name"], "alice");

        // Bob cannot overwrite or remove Alice's client id.
        let hijack = AwarenessEntry {
            client_id: 10,
            clock: 5,
            json: "null".into(),
        };
        room.binary(2, &frame::encode_awareness("a.ts", &[hijack]))
            .unwrap();
        assert_eq!(room.docs["a.ts"].awareness[&10].owner, 1);

        // Leaving removes Alice's state for everyone else.
        room.leave(1);
        assert!(room.docs["a.ts"].awareness.is_empty());
    }

    #[test]
    fn limits_close_oversized_documents_and_bound_open_files() {
        let limits = RealtimeLimits {
            max_doc_bytes: 64,
            max_docs_per_member: 1,
            ..RealtimeLimits::default()
        };
        let mut room = Room::new(limits);
        let mut alice = join(&mut room, 1, "alice", true);
        open(&mut room, 1, "a.ts");
        let large = insert_update(&"x".repeat(200));
        assert_eq!(
            room.binary(1, &frame::encode_sync("a.ts", SYNC_UPDATE, &large)),
            Err(CloseReason::TOO_LARGE)
        );
        open(&mut room, 1, "b.ts");
        assert!(
            alice
                .texts()
                .iter()
                .any(|text| text["code"] == "TOO_MANY_DOCUMENTS")
        );
        assert!(!room.docs.contains_key("b.ts"));
    }

    #[test]
    fn a_full_outbox_kicks_the_slow_connection() {
        let mut room = Room::new(RealtimeLimits::default());
        let (outbox, _outbox_rx) = mpsc::channel(1);
        let (kick, kick_rx) = watch::channel(None);
        room.join(
            1,
            MemberIdentity {
                user_id: "u".into(),
                name: "slow".into(),
                color: "#000000",
            },
            true,
            MemberHandle { outbox, kick },
        );
        // welcome filled the outbox; presence overflowed it.
        assert_eq!(*kick_rx.borrow(), Some(CloseReason::SLOW_CONSUMER));
        let mut probe = join(&mut room, 2, "fine", true);
        assert!(probe.kick.borrow().is_none());
        assert!(!probe.texts().is_empty());
    }

    #[test]
    fn the_last_subscriber_closing_drops_the_document() {
        let mut room = Room::new(RealtimeLimits::default());
        let _alice = join(&mut room, 1, "alice", true);
        open(&mut room, 1, "a.ts");
        room.control(
            1,
            ClientControl::Close {
                path: "a.ts".into(),
            },
        )
        .unwrap();
        assert!(room.docs.is_empty());
        room.leave(1);
        assert!(room.is_empty());
    }
}
