//! What goes over the links as sockets of `AF_PACKET` see it, and what they put there.
//!
//! They see what is carried as packets. Two sockets of one namespace, and one of the first and
//! the relay of the host, hand each other their bytes with no packet in between, of which there
//! is then nothing to see. What is put on the link of the relay goes nowhere: behind it is no
//! Ethernet but the relay, which is asked for connections and datagrams and not for frames.

use std::net::IpAddr;
use std::rc::Rc;

use super::packet::{self, ETH, ETH_IPV4, ETH_IPV6, Mac};
use super::{Frame, Stack};
use crate::abi::Errno;
use crate::socket::addr::SockAddr;
use crate::socket::link::{Heard, LinkAddr, auxiliary};
use crate::socket::netif::{Interface, Link, NetNs, count};
use crate::socket::queue::Record;
use crate::socket::{Kind, SocketRef};

/// What is on a link: a frame with the header of Ethernet, or a packet and no more.
pub(super) enum Seen<'a> {
    Frame(&'a [u8]),
    Packet(&'a [u8]),
}

fn of_packet(bytes: &[u8]) -> u16 {
    match bytes.first().map(|first| first >> 4) {
        Some(4) => ETH_IPV4,
        Some(6) => ETH_IPV6,
        _ => 0,
    }
}

impl Stack<'_> {
    /// Shows what comes in by an interface, or leaves by it, to the sockets that want to see
    /// it. `by` is the one that sent it.
    pub(super) fn show(
        &mut self,
        ns: &NetNs,
        device: &Interface,
        seen: &Seen<'_>,
        outgoing: bool,
        by: Option<u64>,
    ) {
        if self.net.taps_idle() {
            return;
        }
        let whole;
        // An interface that is one of Ethernet, and the loopback, have a header to show even of
        // what was carried without.
        let (frame, network) = match seen {
            Seen::Frame(frame) => (*frame, ETH),
            Seen::Packet(bytes) if device.framed() => {
                whole = packet::frame(device.mac, device.mac, of_packet(bytes), bytes);
                (whole.as_slice(), ETH)
            }
            Seen::Packet(bytes) => (*bytes, 0),
        };
        let (to, from, protocol) = match packet::ethernet(frame).filter(|_| network > 0) {
            Some((to, from, protocol)) => (to, from, protocol),
            None if network > 0 => return,
            None => ([0; 6], [0; 6], of_packet(frame)),
        };
        let heard = match to {
            _ if outgoing => Heard::Outgoing,
            packet::BROADCAST if network > 0 => Heard::Broadcast,
            to if to[0] & 1 != 0 => Heard::Multicast,
            to if network > 0 && to != device.mac => Heard::OtherHost,
            _ => Heard::Host,
        };
        let mut mac = [0; 8];
        mac[..6].copy_from_slice(&from);
        let from = LinkAddr {
            protocol,
            index: device.index,
            hardware: device.hardware(),
            heard: heard as u8,
            length: if network > 0 { 6 } else { 0 },
            mac,
        };
        for sock in self.net.taps(ns.ino) {
            let mut s = sock.borrow_mut();
            let wants =
                |tap: &crate::socket::link::Tap| tap.hears(device.index, protocol, outgoing);
            if Some(s.ino) == by || !s.tap.as_deref().is_some_and(wants) {
                continue;
            }
            // One without headers begins after that of the link.
            let data = if s.kind == Kind::Raw {
                frame
            } else {
                &frame[network..]
            };
            let by = (device.index, u32::from(device.hardware()));
            let kept = crate::syscall::filtered_frame(self.host, &s, data, protocol, by);
            let Some(kept) = kept else { continue };
            let room = s.takes(kept);
            let now = self.host.now();
            let mut told: Vec<_> = s.time_told(now).into_iter().collect();
            let Some(tap) = s.tap.as_deref_mut() else {
                continue;
            };
            if !room {
                tap.lost = tap.lost.wrapping_add(1);
                continue;
            }
            tap.taken = tap.taken.wrapping_add(1);
            if tap.tells {
                let network = frame.len() - data.len();
                told.push(auxiliary(data.len(), kept, network));
            }
            let ring = tap.ring.is_some();
            let mut bytes = Vec::with_capacity(kept + 24);
            if ring {
                // For the memory of the program: what its header says comes along.
                let length = u32::try_from(data.len()).unwrap_or(u32::MAX);
                let nanos = u32::try_from(now.tv_nsec).unwrap_or(0);
                let seconds = u32::try_from(now.tv_sec & i64::from(u32::MAX)).unwrap_or(0);
                bytes.extend(from.write());
                for word in [length, seconds, nanos] {
                    bytes.extend_from_slice(&word.to_le_bytes());
                }
            }
            bytes.extend_from_slice(&data[..kept]);
            let mut record = Record::new(bytes, Some(SockAddr::Link(from)), Vec::new());
            record.cut = data.len() - kept;
            record.told = told;
            s.rx.push(record);
            s.queues.wake_readers(self.woken);
        }
    }

    /// Puts what a socket of `AF_PACKET` gives on the link of an interface: a whole frame, or
    /// with `to` and a protocol what goes into one.
    ///
    /// # Errors
    /// `ENETDOWN` for an interface that is down, `EINVAL` for a frame without its header, and
    /// `EMSGSIZE` for more than the link carries.
    pub(crate) fn put_raw(
        &mut self,
        ns: &Rc<NetNs>,
        sock: &SocketRef,
        device: &Interface,
        data: &[u8],
        cooked: Option<(Mac, u16)>,
    ) -> Result<(), Errno> {
        if !device.up {
            return Err(Errno::ENETDOWN);
        }
        let framed = device.framed();
        let frame = match cooked {
            Some((to, protocol)) if framed => packet::frame(to, device.mac, protocol, data),
            _ => data.to_vec(),
        };
        let header = if framed { ETH } else { 0 };
        if frame.len() < header || frame.is_empty() {
            return Err(Errno::EINVAL);
        }
        // With the tag of a VLAN a frame is four bytes longer.
        if frame.len() > header + device.mtu as usize + 4 {
            return Err(Errno::EMSGSIZE);
        }
        let by = Some(sock.borrow().ino);
        match &device.link {
            Link::Loopback => {
                self.show(ns, device, &Seen::Frame(&frame), true, by);
                count(&device.stats.tx, frame.len());
                self.net.wire.push(Frame {
                    ns: Rc::downgrade(ns),
                    device: device.index,
                    link: true,
                    bytes: frame,
                    tracked: None,
                    mark: 0,
                    hops: 0,
                    here: false,
                    quiet: false,
                });
            }
            Link::Tun(tap) if !tap.ethernet => {
                self.show(ns, device, &Seen::Packet(&frame), true, by);
                let file = tap.file();
                let sent = file.is_some_and(|file| file.borrow_mut().put(&frame, self.woken));
                device.stats.sent(sent, frame.len());
            }
            _ => self.put_by(ns, device, frame, by),
        }
        Ok(())
    }
}

/// The hardware address of a multicast group.
pub(super) fn of_group(ip: IpAddr) -> Option<Mac> {
    match ip {
        IpAddr::V4(ip) if ip.is_multicast() => {
            let [_, b, c, d] = ip.octets();
            Some([0x01, 0x00, 0x5e, b & 0x7f, c, d])
        }
        IpAddr::V6(ip) if ip.is_multicast() => {
            let [.., a, b, c, d] = ip.octets();
            Some([0x33, 0x33, a, b, c, d])
        }
        _ => None,
    }
}
