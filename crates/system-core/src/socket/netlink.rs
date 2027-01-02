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
/// Of an answer: it has only what was asked for, and there may be more.
pub(crate) const NLM_F_DUMP_FILTERED: u16 = 0x20;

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

/// The most bytes of a value: the length of an attribute is of sixteen bits.
pub(crate) const VALUE_MAX: usize = u16::MAX as usize - 4;

/// Appends one attribute: its length, its type and its value, padded to four bytes. What is
/// made of what a program gave is kept under [`VALUE_MAX`] where it is taken; were one missed,
/// the value is cut, which a reader can live with and the kernel too.
pub(crate) fn attribute(out: &mut Vec<u8>, kind: u16, value: &[u8]) {
    debug_assert!(value.len() <= VALUE_MAX, "a value that was not bounded");
    let value = &value[..value.len().min(VALUE_MAX)];
    let length = u16::try_from(4 + value.len()).expect("no more than that");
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

/// What the kernel answers to the requests of one datagram, as the datagrams that are read.
#[derive(Debug, Default)]
pub(crate) struct Answers {
    pub(crate) all: Vec<Vec<u8>>,
    bytes: usize,
    /// There was more than is kept, as where Linux has no room left with the socket.
    pub(crate) lost: bool,
}

/// What is answered to one datagram at most before the rest of its requests are left: each may
/// ask for all there is, and it has room for thousands.
const ANSWERS_MAX: usize = 4 << 20;

impl Answers {
    pub(crate) fn push(&mut self, one: Vec<u8>) {
        self.bytes += one.len();
        self.all.push(one);
    }

    pub(crate) fn extend(&mut self, more: impl IntoIterator<Item = Vec<u8>>) {
        more.into_iter().for_each(|one| self.push(one));
    }

    /// What is told to one request; `all_of` has a mark after the last that there is no more.
    pub(crate) fn tell(&mut self, told: Vec<Vec<u8>>, all_of: Option<Asked>) {
        self.extend(told);
        if let Some(asked) = all_of {
            let none = 0_i32.to_le_bytes();
            self.push(message(NLMSG_DONE, NLM_F_MULTI, asked, &none));
        }
    }

    /// Whether another request may be answered; if not it is noted that one was lost.
    pub(crate) fn room(&mut self) -> bool {
        self.lost = self.bytes >= ANSWERS_MAX;
        !self.lost
    }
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
