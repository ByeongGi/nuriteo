//! The program's side of a `tun` or `tap` interface: what is sent to the interface is read from
//! the file, and what is written to the file comes in by the interface.

use std::cell::RefCell;
use std::collections::VecDeque;
use std::rc::{Rc, Weak};

use super::packet::{ETH, ETH_IPV4, ETH_IPV6, ethernet};
use crate::abi::{Errno, epoll};
use crate::socket::netif::{Link, NetNs};
use crate::socket::room::Share;
use crate::wait::{FileId, Queues, WaitKey};

/// Set in what is before a packet that was cut short.
const TUN_PKT_STRIP: u8 = 1;

pub(crate) type TunRef = Rc<RefCell<Tun>>;

/// The number of `/dev/net/tun`.
pub(crate) const DEVICE: (u32, u32) = (10, 200);

/// What may wait to be read: what comes then is lost, as with a full queue of Linux's.
const QUEUE_MAX: usize = 500;
const QUEUE_BYTES_MAX: usize = 8 << 20;
/// Bytes of `struct tun_pi`, before each packet unless `IFF_NO_PI` is set.
const INFO: usize = 4;

/// What a write puts on the link: a packet, or where `link` is set a frame.
#[derive(Debug)]
pub(crate) struct Put {
    pub(crate) bytes: Vec<u8>,
    pub(crate) link: bool,
}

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
    packets: VecDeque<(Vec<u8>, Share)>,
    /// The bytes of them all.
    bytes: usize,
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
            bytes: 0,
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
        if self.packets.len() >= QUEUE_MAX || self.bytes + bytes.len() > QUEUE_BYTES_MAX {
            return false;
        }
        let Some(share) = self.ns.rooms.packets.take(INFO + bytes.len()) else {
            return false;
        };
        let mut whole = Vec::with_capacity(INFO + bytes.len());
        if self.info {
            let kind = if self.ethernet {
                ethernet(bytes).map_or(0, |(_, _, kind)| kind)
            } else if bytes.first().is_some_and(|byte| byte >> 4 == 6) {
                ETH_IPV6
            } else {
                ETH_IPV4
            };
            whole.extend_from_slice(&[0, 0]);
            whole.extend_from_slice(&kind.to_be_bytes());
        }
        whole.extend_from_slice(bytes);
        self.bytes += whole.len();
        self.packets.push_back((whole, share));
        self.queues.wake_readers(woken);
        true
    }

    /// Takes the first packet, as much of it as there is room for.
    ///
    /// # Errors
    /// `EINVAL` without room for what is before the packet, which is lost.
    pub(crate) fn take(&mut self, room: usize) -> Result<Option<Vec<u8>>, Errno> {
        let Some((mut packet, _)) = self.packets.pop_front() else {
            return Ok(None);
        };
        self.bytes -= packet.len();
        if self.info && room < INFO {
            return Err(Errno::EINVAL);
        }
        if packet.len() > room {
            packet.truncate(room);
            if self.info {
                packet[0] |= TUN_PKT_STRIP;
            }
        }
        Ok(Some(packet))
    }

    /// What a write carries: the packet or frame without what is before it.
    ///
    /// # Errors
    /// `EINVAL` for what is too short, or no IP packet.
    pub(crate) fn carried(&self, written: &[u8]) -> Result<Put, Errno> {
        let bytes = if self.info {
            written.get(INFO..).ok_or(Errno::EINVAL)?
        } else {
            written
        };
        let fits = if self.ethernet {
            bytes.len() >= ETH
        } else {
            matches!(bytes.first().map(|byte| byte >> 4), Some(4 | 6))
        };
        if !fits {
            return Err(Errno::EINVAL);
        }
        Ok(Put {
            bytes: bytes.to_vec(),
            link: self.ethernet,
        })
    }

    pub(crate) fn poll(&self) -> u32 {
        if self.device().is_none() {
            return epoll::EPOLLERR;
        }
        let written = epoll::EPOLLOUT | epoll::EPOLLWRNORM;
        if self.packets.is_empty() {
            written
        } else {
            written | epoll::EPOLLIN | epoll::EPOLLRDNORM
        }
    }

    /// The file is closed: its interface goes with it, unless it is to stay.
    pub(crate) fn close(&mut self) {
        let Some((ns, index)) = self.device() else {
            return;
        };
        self.at = None;
        if let Some(Link::Tun(tap)) = ns.device(index).map(|device| device.link) {
            *tap.file.borrow_mut() = Weak::new();
            if !tap.persist.get() {
                // It was there a moment ago.
                let _ = ns.remove(index);
            }
        }
    }
}
