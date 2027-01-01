//! Messages of netlink: their headers and attributes, which every protocol of it has alike.

use crate::abi::Errno;

/// Bytes of `struct nlmsghdr`.
pub(crate) const HEADER: usize = 16;

pub(crate) const NLMSG_ERROR: u16 = 2;
pub(crate) const NLMSG_DONE: u16 = 3;
/// Message types below this one are for the socket itself and ask nothing.
pub(crate) const NLMSG_MIN_TYPE: u16 = 16;
pub(crate) const NLM_F_REQUEST: u16 = 0x1;
pub(crate) const NLM_F_MULTI: u16 = 0x2;
/// Asks for an answer when nothing went wrong too.
pub(crate) const NLM_F_ACK: u16 = 0x4;
/// With a request that makes something: fail if it is there, and make it if it is not.
pub(crate) const NLM_F_REPLACE: u16 = 0x100;
pub(crate) const NLM_F_EXCL: u16 = 0x200;
pub(crate) const NLM_F_CREATE: u16 = 0x400;
pub(crate) const NLM_F_APPEND: u16 = 0x800;
/// `NLM_F_ROOT | NLM_F_MATCH`: either asks for all there is.
pub(crate) const NLM_F_DUMP: u16 = 0x300;

/// The bits of an attribute's type that say how its value is laid out.
pub(crate) const NLA_TYPE: u16 = 0x3fff;

/// The header of the request a message answers.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Asked {
    pub(crate) seq: u32,
    pub(crate) port: u32,
}

pub(crate) fn pad(out: &mut Vec<u8>) {
    out.resize(out.len().next_multiple_of(4), 0);
}

/// One message: a header and a body, padded to four bytes.
pub(crate) fn message(kind: u16, flags: u16, asked: Asked, body: &[u8]) -> Vec<u8> {
    let length = u32::try_from(HEADER + body.len()).expect("a short message");
    let mut out = Vec::with_capacity(HEADER + body.len());
    out.extend_from_slice(&length.to_le_bytes());
    out.extend_from_slice(&kind.to_le_bytes());
    out.extend_from_slice(&flags.to_le_bytes());
    out.extend_from_slice(&asked.seq.to_le_bytes());
    out.extend_from_slice(&asked.port.to_le_bytes());
    out.extend_from_slice(body);
    pad(&mut out);
    out
}

/// Appends one attribute: its length, its type and its value, padded to four bytes.
pub(crate) fn attribute(out: &mut Vec<u8>, kind: u16, value: &[u8]) {
    let length = u16::try_from(4 + value.len()).expect("a short attribute");
    out.extend_from_slice(&length.to_le_bytes());
    out.extend_from_slice(&kind.to_le_bytes());
    out.extend_from_slice(value);
    pad(out);
}

/// The attributes in `bytes`, by type and value; what is cut short ends them.
pub(crate) fn attributes(mut bytes: &[u8]) -> Vec<(u16, &[u8])> {
    let mut found = Vec::new();
    while bytes.len() >= 4 {
        let length = usize::from(u16::from_le_bytes([bytes[0], bytes[1]]));
        if length < 4 || length > bytes.len() {
            break;
        }
        let kind = u16::from_le_bytes([bytes[2], bytes[3]]) & NLA_TYPE;
        found.push((kind, &bytes[4..length]));
        bytes = &bytes[length.next_multiple_of(4).min(bytes.len())..];
    }
    found
}

pub(crate) fn value_of<'a>(found: &[(u16, &'a [u8])], kind: u16) -> Option<&'a [u8]> {
    found
        .iter()
        .find(|(known, _)| *known == kind)
        .map(|(_, value)| *value)
}

pub(crate) fn word(value: &[u8], at: usize) -> Result<u32, Errno> {
    let bytes = value.get(at..at + 4).ok_or(Errno::EINVAL)?;
    Ok(u32::from_le_bytes(bytes.try_into().expect("four")))
}

/// `NLMSG_ERROR`: the error and the request it is about.
pub(crate) fn refusal(errno: Errno, request: &[u8], asked: Asked) -> Vec<u8> {
    let code = -errno.as_raw();
    message(
        NLMSG_ERROR,
        0,
        asked,
        &[&code.to_le_bytes()[..], request].concat(),
    )
}

