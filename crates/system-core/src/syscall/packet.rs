//! Sockets of `AF_PACKET` ([`crate::socket::link`]): what is theirs alone of `bind`, of a send
//! and of the options, and the calls by which a runner fills the memory of `PACKET_RX_RING`.

use std::rc::Rc;

use super::{Cx, SysResult, count};
use crate::abi::{Errno, Fd};
use crate::socket::addr::SockAddr;
use crate::socket::link::{LinkAddr, SOCKADDR_LL};
use crate::socket::{Domain, Kind, SocketRef};

/// What a frame waits with for the memory: its address, its length and the time.
const BEFORE: usize = SOCKADDR_LL + 12;

impl Cx<'_> {
    pub(super) fn bind_link(&mut self, sock: &SocketRef, addr: &[u8]) -> SysResult {
        if addr.len() < SOCKADDR_LL {
            return Err(Errno::EINVAL);
        }
        let asked = LinkAddr::read(addr)?;
        let ns = Rc::clone(&sock.borrow().ns);
        let device = match asked.index {
            0 => None,
            index => Some(ns.device(index).ok_or(Errno::ENODEV)?),
        };
        let mut s = sock.borrow_mut();
        if device.as_ref().is_some_and(|device| !device.up) {
            // It is bound, and told why nothing comes.
            s.error = Some(Errno::ENETDOWN);
            s.queues.wake_all(self.woken);
        }
        let tap = s.tap.as_deref_mut().ok_or(Errno::EINVAL)?;
        if asked.protocol != 0 {
            tap.protocol = asked.protocol;
        }
        tap.index = asked.index;
        let protocol = tap.protocol;
        let mut mac = [0; 8];
        let framed = device.as_ref().filter(|one| one.framed());
        if let Some(device) = framed {
            mac[..6].copy_from_slice(&device.mac);
        }
        s.local = Some(SockAddr::Link(LinkAddr {
            protocol,
            index: asked.index,
            hardware: device.as_ref().map_or(0, |device| device.hardware()),
            heard: 0,
            length: if framed.is_some() { 6 } else { 0 },
            mac,
        }));
        Ok(0)
    }

    pub(super) fn link_send(
        &mut self,
        sock: &SocketRef,
        data: &[u8],
        dest: Option<&[u8]>,
    ) -> SysResult {
        let (kind, ns) = (sock.borrow().kind, Rc::clone(&sock.borrow().ns));
        let bound = {
            let s = sock.borrow();
            s.tap.as_deref().map(|tap| (tap.index, tap.protocol))
        };
        let (own, protocol) = bound.ok_or(Errno::EINVAL)?;
        let asked = dest.map(LinkAddr::read).transpose()?;
        let (index, protocol, to) = match asked {
            Some(asked) => (asked.index, asked.protocol, asked),
            None => (own, protocol, LinkAddr::default()),
        };
        let device = ns.device(index).ok_or(Errno::ENXIO)?;
        let cooked = match kind {
            Kind::Dgram => {
                // Without an address it goes to all zeros, as the header is made with none.
                let mac = to.mac[..6].try_into().expect("six");
                Some((mac, protocol))
            }
            _ => None,
        };
        self.stack().put_raw(&ns, sock, &device, data, cooked)?;
        Ok(count(data.len()))
    }

    fn tap_of(&self, fd: Fd) -> Result<SocketRef, Errno> {
        let (_, sock) = self.socket_of(fd).map_err(|errno| match errno {
            Errno::ENOTSOCK => Errno::ENODEV,
            other => other,
        })?;
        let link = sock.borrow().domain == Domain::Packet;
        if link { Ok(sock) } else { Err(Errno::ENODEV) }
    }

    /// `nuriteo_packet_map`: the caller's runner made memory at `addr` for the frames of `fd`,
    /// all of it.
    pub(super) fn packet_map(&mut self, fd: Fd, addr: i64, length: i64) -> SysResult {
        let sock = self.tap_of(fd)?;
        let addr = u64::try_from(addr).map_err(|_| Errno::EINVAL)?;
        let pid = self.pid;
        {
            let mut s = sock.borrow_mut();
            let tap = s.tap.as_deref_mut().ok_or(Errno::EINVAL)?;
            let ring = tap.ring.ok_or(Errno::EINVAL)?;
            if u64::try_from(length) != Ok(ring.bytes()) {
                return Err(Errno::EINVAL);
            }
            if tap.mapped.is_some() {
                return Err(Errno::EBUSY);
            }
            tap.mapped = Some((pid, addr));
        }
        Ok(0)
    }

    /// `nuriteo_packet_work`: the first memory for frames above `after`, as seven numbers.
    pub(super) fn packet_work(&mut self, after: i64, out: &mut [u8]) -> SysResult {
        let after = after.cast_unsigned();
        let mut first: Option<(u64, [u32; 6])> = None;
        for sock in self.net.all_taps() {
            let s = sock.borrow();
            let Some(tap) = s.tap.as_deref() else {
                continue;
            };
            let (Some((pid, addr)), Some(ring)) = (tap.mapped, tap.ring) else {
                continue;
            };
            if pid != self.pid
                || addr <= after
                || first.as_ref().is_some_and(|(known, _)| *known <= addr)
            {
                continue;
            }
            let cooked = u32::from(s.kind != Kind::Raw);
            let about = [
                ring.block,
                ring.frame,
                ring.frames,
                tap.next,
                tap.version,
                tap.reserve << 1 | cooked,
            ];
            first = Some((addr, about));
        }
        let (addr, about) = first.unwrap_or_default();
        let words = std::iter::once(addr).chain(about.into_iter().map(u64::from));
        for (out, word) in out.chunks_exact_mut(8).zip(words) {
            out.copy_from_slice(&word.to_le_bytes());
        }
        Ok(0)
    }

    /// `nuriteo_packet_take`: the next frame for the memory at `addr`, which goes where the
    /// `slot`, unless another thread was first; none with no room for one. `unread` is whether the program has still
    /// to read the last that went there.
    pub(super) fn packet_take(
        &mut self,
        addr: i64,
        slot: u32,
        unread: bool,
        out: &mut [u8],
    ) -> SysResult {
        let addr = addr.cast_unsigned();
        let pid = self.pid;
        let mut all = self.net.all_taps().into_iter();
        let sock = all.find(|sock| {
            let s = sock.borrow();
            s.tap
                .as_deref()
                .is_some_and(|tap| tap.mapped == Some((pid, addr)))
        });
        let sock = sock.ok_or(Errno::EINVAL)?;
        let mut s = sock.borrow_mut();
        if s.tap.as_deref().is_some_and(|tap| tap.next != slot) {
            return Ok(0);
        }
        let taken = if out.len() > BEFORE {
            s.rx.read_message(&mut [out], false)
        } else {
            None
        };
        let tap = s.tap.as_deref_mut().ok_or(Errno::EINVAL)?;
        tap.unread = unread || taken.is_some();
        let Some(taken) = taken else { return Ok(0) };
        let frames = tap.ring.map_or(1, |ring| ring.frames.max(1));
        tap.next = (tap.next + 1) % frames;
        Ok(count(taken.bytes))
    }
}
