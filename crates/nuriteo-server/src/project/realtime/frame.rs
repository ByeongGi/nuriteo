//! The room's wire format.
//!
//! Binary frames carry y-protocols messages for one file:
//! `[u16 big-endian path length][UTF-8 path][y-protocols message]`.
//! Text frames carry JSON control messages ([`ClientControl`]).
//!
//! The y-protocols envelope (lib0 variable-length integers) is read and
//! written here rather than through yrs, so a hostile frame is rejected
//! before it reaches a shared document.

use serde::Deserialize;

pub(crate) const MSG_SYNC: u64 = 0;
pub(crate) const MSG_AWARENESS: u64 = 1;
pub(crate) const MSG_QUERY_AWARENESS: u64 = 3;
pub(crate) const SYNC_STEP_1: u64 = 0;
pub(crate) const SYNC_STEP_2: u64 = 1;
pub(crate) const SYNC_UPDATE: u64 = 2;

/// Paths are project-relative file paths, as the Studio names them.
pub(crate) const MAX_PATH_BYTES: usize = 1024;
/// Yjs client ids are 53-bit integers (JavaScript's safe integer range).
const MAX_CLIENT_ID: u64 = (1 << 53) - 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FrameError {
    Malformed,
    InvalidPath,
    Unsupported,
}

/// A decoded binary frame.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct DocFrame<'a> {
    pub(crate) path: &'a str,
    pub(crate) message: YMessage<'a>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum YMessage<'a> {
    SyncStep1(&'a [u8]),
    SyncStep2(&'a [u8]),
    Update(&'a [u8]),
    Awareness(Vec<AwarenessEntry>),
    QueryAwareness,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AwarenessEntry {
    pub(crate) client_id: u64,
    pub(crate) clock: u64,
    /// The client's state as JSON; `"null"` removes it.
    pub(crate) json: String,
}

/// Control messages a client sends as text frames.
#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum ClientControl {
    /// Subscribe to a file's shared document.
    Open { path: String },
    /// Unsubscribe from it.
    Close { path: String },
    /// The seeder has written the file's starting text (possibly empty).
    Seeded { path: String },
    /// The file the user is looking at, for the presence list.
    Focus { path: Option<String> },
    /// The sender saved the shared state to the server as this project version.
    #[serde(rename_all = "camelCase")]
    Saved { project_version: u64 },
}

pub(crate) fn decode_frame(frame: &[u8]) -> Result<DocFrame<'_>, FrameError> {
    let (length, rest) = frame
        .split_first_chunk::<2>()
        .ok_or(FrameError::Malformed)?;
    let length = usize::from(u16::from_be_bytes(*length));
    if rest.len() < length {
        return Err(FrameError::Malformed);
    }
    let (path, body) = rest.split_at(length);
    let path = std::str::from_utf8(path).map_err(|_| FrameError::InvalidPath)?;
    validate_path(path)?;
    let mut reader = Reader::new(body);
    let message = match reader.var_uint()? {
        MSG_SYNC => {
            let kind = reader.var_uint()?;
            let payload = reader.var_bytes()?;
            match kind {
                SYNC_STEP_1 => YMessage::SyncStep1(payload),
                SYNC_STEP_2 => YMessage::SyncStep2(payload),
                SYNC_UPDATE => YMessage::Update(payload),
                _ => return Err(FrameError::Unsupported),
            }
        }
        MSG_AWARENESS => YMessage::Awareness(decode_awareness(reader.var_bytes()?)?),
        MSG_QUERY_AWARENESS => YMessage::QueryAwareness,
        _ => return Err(FrameError::Unsupported),
    };
    if !reader.is_empty() {
        return Err(FrameError::Malformed);
    }
    Ok(DocFrame { path, message })
}

/// A project-relative path: no leading slash, no `.`/`..` segments, no
/// control characters.
pub(crate) fn validate_path(path: &str) -> Result<(), FrameError> {
    let valid = !path.is_empty()
        && path.len() <= MAX_PATH_BYTES
        && !path.starts_with('/')
        && !path.chars().any(char::is_control)
        && path
            .split('/')
            .all(|segment| !segment.is_empty() && segment != "." && segment != "..");
    if valid {
        Ok(())
    } else {
        Err(FrameError::InvalidPath)
    }
}

fn decode_awareness(bytes: &[u8]) -> Result<Vec<AwarenessEntry>, FrameError> {
    let mut reader = Reader::new(bytes);
    let count = reader.var_uint()?;
    // Each entry needs at least three bytes, which bounds the allocation.
    if count > (bytes.len() / 3) as u64 {
        return Err(FrameError::Malformed);
    }
    let mut entries = Vec::with_capacity(count as usize);
    for _ in 0..count {
        let client_id = reader.var_uint()?;
        if client_id > MAX_CLIENT_ID {
            return Err(FrameError::Malformed);
        }
        let clock = reader.var_uint()?;
        let json = std::str::from_utf8(reader.var_bytes()?)
            .map_err(|_| FrameError::Malformed)?
            .to_owned();
        entries.push(AwarenessEntry {
            client_id,
            clock,
            json,
        });
    }
    if !reader.is_empty() {
        return Err(FrameError::Malformed);
    }
    Ok(entries)
}

pub(crate) fn encode_sync(path: &str, kind: u64, payload: &[u8]) -> Vec<u8> {
    let mut body = Vec::with_capacity(payload.len() + 8);
    write_var_uint(&mut body, MSG_SYNC);
    write_var_uint(&mut body, kind);
    write_var_bytes(&mut body, payload);
    with_path(path, &body)
}

pub(crate) fn encode_awareness(path: &str, entries: &[AwarenessEntry]) -> Vec<u8> {
    let mut update = Vec::new();
    write_var_uint(&mut update, entries.len() as u64);
    for entry in entries {
        write_var_uint(&mut update, entry.client_id);
        write_var_uint(&mut update, entry.clock);
        write_var_bytes(&mut update, entry.json.as_bytes());
    }
    let mut body = Vec::with_capacity(update.len() + 4);
    write_var_uint(&mut body, MSG_AWARENESS);
    write_var_bytes(&mut body, &update);
    with_path(path, &body)
}

fn with_path(path: &str, body: &[u8]) -> Vec<u8> {
    // Paths were validated to MAX_PATH_BYTES, well inside u16.
    let length = u16::try_from(path.len()).unwrap_or(u16::MAX);
    let mut frame = Vec::with_capacity(2 + path.len() + body.len());
    frame.extend_from_slice(&length.to_be_bytes());
    frame.extend_from_slice(&path.as_bytes()[..usize::from(length)]);
    frame.extend_from_slice(body);
    frame
}

fn write_var_uint(buffer: &mut Vec<u8>, mut value: u64) {
    while value > 0x7f {
        buffer.push((value as u8 & 0x7f) | 0x80);
        value >>= 7;
    }
    buffer.push(value as u8);
}

fn write_var_bytes(buffer: &mut Vec<u8>, bytes: &[u8]) {
    write_var_uint(buffer, bytes.len() as u64);
    buffer.extend_from_slice(bytes);
}

struct Reader<'a> {
    bytes: &'a [u8],
}

impl<'a> Reader<'a> {
    const fn new(bytes: &'a [u8]) -> Self {
        Self { bytes }
    }

    const fn is_empty(&self) -> bool {
        self.bytes.is_empty()
    }

    fn var_uint(&mut self) -> Result<u64, FrameError> {
        let mut value: u64 = 0;
        for shift in (0..64).step_by(7) {
            let (&byte, rest) = self.bytes.split_first().ok_or(FrameError::Malformed)?;
            self.bytes = rest;
            value |= u64::from(byte & 0x7f) << shift;
            if byte & 0x80 == 0 {
                return Ok(value);
            }
        }
        Err(FrameError::Malformed)
    }

    fn var_bytes(&mut self) -> Result<&'a [u8], FrameError> {
        let length = usize::try_from(self.var_uint()?).map_err(|_| FrameError::Malformed)?;
        if length > self.bytes.len() {
            return Err(FrameError::Malformed);
        }
        let (bytes, rest) = self.bytes.split_at(length);
        self.bytes = rest;
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sync_and_awareness_frames_round_trip() {
        let frame = encode_sync("src/main.ts", SYNC_UPDATE, &[1, 2, 3]);
        assert_eq!(
            decode_frame(&frame).unwrap(),
            DocFrame {
                path: "src/main.ts",
                message: YMessage::Update(&[1, 2, 3]),
            }
        );
        let entry = AwarenessEntry {
            client_id: 300,
            clock: 7,
            json: "{\"selection\":null}".to_owned(),
        };
        let frame = encode_awareness("a.ts", std::slice::from_ref(&entry));
        assert_eq!(
            decode_frame(&frame).unwrap().message,
            YMessage::Awareness(vec![entry])
        );
    }

    #[test]
    fn hostile_frames_are_rejected() {
        assert_eq!(decode_frame(&[]), Err(FrameError::Malformed));
        assert_eq!(decode_frame(&[0, 9, b'a']), Err(FrameError::Malformed));
        for path in ["", "/etc/passwd", "../x", "a//b", "a/./b", "a\u{0}b"] {
            let mut frame = encode_sync("x", SYNC_STEP_1, &[0]);
            frame.splice(0..3, {
                let mut header = (path.len() as u16).to_be_bytes().to_vec();
                header.extend_from_slice(path.as_bytes());
                header
            });
            assert_eq!(
                decode_frame(&frame),
                Err(FrameError::InvalidPath),
                "{path:?}"
            );
        }
        // A length prefix longer than the frame.
        let mut frame = with_path("a", &[0, 2]);
        frame.extend_from_slice(&[0xff, 0xff, 0x03]);
        assert_eq!(decode_frame(&frame), Err(FrameError::Malformed));
        // Auth and unknown message types are not accepted.
        assert_eq!(
            decode_frame(&with_path("a", &[2, 0])),
            Err(FrameError::Unsupported)
        );
        // An awareness entry count far beyond the bytes present.
        assert_eq!(
            decode_frame(&with_path("a", &[1, 3, 0xff, 0xff, 0x7f])),
            Err(FrameError::Malformed)
        );
        // A client id beyond 53 bits.
        let mut update = Vec::new();
        write_var_uint(&mut update, 1);
        write_var_uint(&mut update, 1 << 60);
        write_var_uint(&mut update, 0);
        write_var_bytes(&mut update, b"null");
        let mut body = vec![1];
        write_var_bytes(&mut body, &update);
        assert_eq!(
            decode_frame(&with_path("a", &body)),
            Err(FrameError::Malformed)
        );
    }

    #[test]
    fn control_messages_are_strict() {
        let open: ClientControl = serde_json::from_str(r#"{"type":"open","path":"a.ts"}"#).unwrap();
        assert_eq!(
            open,
            ClientControl::Open {
                path: "a.ts".into()
            }
        );
        let saved: ClientControl =
            serde_json::from_str(r#"{"type":"saved","projectVersion":4}"#).unwrap();
        assert_eq!(saved, ClientControl::Saved { project_version: 4 });
        assert!(
            serde_json::from_str::<ClientControl>(r#"{"type":"open","path":"a","x":1}"#).is_err()
        );
        assert!(serde_json::from_str::<ClientControl>(r#"{"type":"shutdown"}"#).is_err());
    }
}
