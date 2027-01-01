//! The program's side of a `tun` or `tap` interface: what is sent to the interface is read from
//! the file, and what is written to the file comes in by the interface.

use std::cell::RefCell;
use std::collections::VecDeque;
use std::rc::{Rc, Weak};

use super::packet::{ETH, ethernet};
use crate::socket::netif::NetNs;
use crate::wait::{FileId, Queues, WaitKey};

pub(crate) type TunRef = Rc<RefCell<Tun>>;

/// What may wait to be read: what comes then is lost, as with a full queue of Linux's.
const QUEUE_MAX: usize = 500;
/// Bytes of `struct tun_pi`, before each packet unless `IFF_NO_PI` is set.
pub(crate) const INFO: usize = 4;

#[derive(Debug)]
pub(crate) struct Tun {
    pub(crate) queues: Queues,
    /// The namespace its interface is made in: the one of who opened it.
    pub(crate) ns: Rc<NetNs>,
    /// The interface it is attached to: where that is, and its index there.
    pub(crate) at: Option<(Weak<NetNs>, u32)>,
    /// Whether each packet has its type before it.
    pub(crate) info: bool,
    pub(crate) ethernet: bool,
    pub(crate) packets: VecDeque<Vec<u8>>,
}

impl Tun {
    pub(crate) fn new(id: FileId, ns: Rc<NetNs>) -> Self {
        Self {
            queues: Queues::new(id),
            ns,
            at: None,
            info: true,
            ethernet: false,
            packets: VecDeque::new(),
        }
    }

    /// The namespace and the index of its interface, while that is there.
    pub(crate) fn device(&self) -> Option<(Rc<NetNs>, u32)> {
        let (ns, index) = self.at.as_ref()?;
        let ns = ns.upgrade()?;
        ns.device(*index).is_some().then_some((ns, *index))
    }

    /// Puts a packet or a frame where the program reads it. Says whether there was room.
    pub(crate) fn put(&mut self, bytes: &[u8], woken: &mut Vec<WaitKey>) -> bool {
        if self.packets.len() >= QUEUE_MAX {
            return false;
        }
        let mut whole = Vec::with_capacity(INFO + bytes.len());
        if self.info {
            let kind = if self.ethernet {
                ethernet(bytes).map_or(0, |(_, _, kind)| kind)
            } else if bytes.first().is_some_and(|byte| byte >> 4 == 6) {
                super::packet::ETH_IPV6
            } else {
                super::packet::ETH_IPV4
            };
            whole.extend_from_slice(&[0, 0]);
            whole.extend_from_slice(&kind.to_be_bytes());
        }
        whole.extend_from_slice(bytes);
        self.packets.push_back(whole);
        self.queues.wake_readers(woken);
        true
    }

    /// What a write carries: the packet or frame without what is before it. `None` for what is
    /// too short to be one.
    pub(crate) fn carried(&self, written: &[u8]) -> Option<Vec<u8>> {
        let bytes = if self.info { written.get(INFO..)? } else { written };
        let least = if self.ethernet { ETH } else { 1 };
        (bytes.len() >= least).then(|| bytes.to_vec())
    }
}
