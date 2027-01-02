//! The address tables: bound IP ports with Linux's conflict rules, Unix names, ephemeral ports,
//! and the connections the host relays.

use std::collections::BTreeMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::rc::{Rc, Weak};

use super::addr::{SockAddr, UnixAddr, canonical};
use super::{Kind, Link, Socket, SocketRef};
use crate::abi::{Errno, Timespec};
use crate::vfs::InodeId;
use crate::wait::WaitKey;

/// Identifies one connection the host relays to a remote address.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ConnId(pub u32);

/// Which port table a binding lives in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Proto {
    Tcp,
    Udp,
}

/// The addresses a bound IP socket answers for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Cover {
    /// One IPv4 address, or every IPv4 address for `0.0.0.0`.
    V4(Ipv4Addr),
    /// One IPv6 address, or every IPv6 address for `::`.
    V6(Ipv6Addr),
    /// `::` without `IPV6_V6ONLY`: every address of both families.
    Dual,
}

impl Cover {
    fn new(addr: SocketAddr, v6only: bool) -> Self {
        match canonical(addr).ip() {
            IpAddr::V4(ip) => Self::V4(ip),
            IpAddr::V6(ip) if ip.is_unspecified() && !v6only => Self::Dual,
            IpAddr::V6(ip) => Self::V6(ip),
        }
    }

    fn overlaps(self, other: Self) -> bool {
        match (self, other) {
            (Self::Dual, _) | (_, Self::Dual) => true,
            (Self::V4(a), Self::V4(b)) => a.is_unspecified() || b.is_unspecified() || a == b,
            (Self::V6(a), Self::V6(b)) => a.is_unspecified() || b.is_unspecified() || a == b,
            (Self::V4(_), Self::V6(_)) | (Self::V6(_), Self::V4(_)) => false,
        }
    }

    /// How well a binding matches a destination: `None` when it does not, higher when it names
    /// the address rather than a wildcard.
    fn matches(self, dest: IpAddr) -> Option<u8> {
        match (self, dest) {
            (Self::Dual, _) => Some(0),
            (Self::V4(ip), IpAddr::V4(dest)) if ip == dest => Some(1),
            (Self::V4(ip), IpAddr::V4(_)) if ip.is_unspecified() => Some(0),
            (Self::V6(ip), IpAddr::V6(dest)) if ip == dest => Some(1),
            (Self::V6(ip), IpAddr::V6(_)) if ip.is_unspecified() => Some(0),
            _ => None,
        }
    }
}

#[derive(Debug)]
struct Binding {
    /// The network namespace the port is of.
    ns: u64,
    sock: Weak<std::cell::RefCell<Socket>>,
    proto: Proto,
    port: u16,
    cover: Cover,
    reuseaddr: bool,
    reuseport: bool,
    uid: u32,
}

/// Bytes the guest sent on a relayed connection that the host has not taken yet.
#[derive(Debug)]
pub(crate) struct Relay {
    pub(crate) sock: Weak<std::cell::RefCell<Socket>>,
    pub(crate) out: Vec<u8>,
    /// The guest shut down writing; the host sees end of file after the bytes.
    pub(crate) fin: bool,
}

/// Outbound bytes a relayed connection may hold before its writer waits.
pub(crate) const RELAY_BUFFER: usize = 262_144;

#[derive(Debug, Default)]
pub(crate) struct Net {
    bindings: Vec<Binding>,
    unix_paths: BTreeMap<InodeId, Weak<std::cell::RefCell<Socket>>>,
    /// By the network namespace each is of, the type, as Linux keeps those of each apart, and
    /// the name.
    unix_abstract: BTreeMap<(u64, u32, Vec<u8>), Weak<std::cell::RefCell<Socket>>>,
    last_ephemeral: u16,
    last_autobind: u32,
    last_number: u16,
    pub(crate) relays: BTreeMap<ConnId, Relay>,
    last_conn: u32,
    /// The sockets for which a peer holds bytes back, and when they get them all the same.
    held: Vec<(Weak<std::cell::RefCell<Socket>>, Timespec)>,
    /// The sockets without ports: of ICMP messages, and raw ones.
    portless: Vec<Weak<std::cell::RefCell<Socket>>>,
    /// The sockets that joined a multicast group at any time.
    members: Vec<Weak<std::cell::RefCell<Socket>>>,
    /// The netlink sockets, each of which has a port of its own in its namespace.
    netlinks: Vec<Weak<std::cell::RefCell<Socket>>>,
    /// The sockets that see what goes over the links.
    taps: Vec<Weak<std::cell::RefCell<Socket>>>,
    /// The events of devices told so far.
    pub(crate) events: u64,
    /// The packets on their way, and the connections they are of.
    pub(crate) wire: crate::inet::Wire,
}

/// Whether two bindings on one port answer for a common address.
pub(crate) fn overlap(a: SocketAddr, a_v6only: bool, b: SocketAddr, b_v6only: bool) -> bool {
    Cover::new(a, a_v6only).overlaps(Cover::new(b, b_v6only))
}

/// The binding rules of one socket.
#[derive(Debug, Clone, Copy)]
pub(crate) struct BindRequest {
    pub(crate) ns: u64,
    pub(crate) proto: Proto,
    pub(crate) addr: SocketAddr,
    pub(crate) v6only: bool,
    pub(crate) reuseaddr: bool,
    pub(crate) reuseport: bool,
    pub(crate) uid: u32,
    /// The interface it is bound to (`SO_BINDTODEVICE`).
    pub(crate) device: Option<u32>,
    /// The first and the last port to pick one from, `net.ipv4.ip_local_port_range`.
    pub(crate) ports: (u16, u16),
}

/// A number that is the same for what comes from one place, and spreads over places that are
/// close to each other.
fn spread(from: SocketAddr) -> u32 {
    let ip = match from.ip() {
        IpAddr::V4(ip) => u32::from(ip),
        IpAddr::V6(ip) => ip.octets().chunks(4).fold(0, |sum, four| {
            sum ^ u32::from_be_bytes(four.try_into().expect("four"))
        }),
    };
    let mut hash = ip ^ u32::from(from.port());
    for (shift, factor) in [(16, 0x85eb_ca6b), (13, 0xc2b2_ae35)] {
        hash = (hash ^ hash >> shift).wrapping_mul(factor);
    }
    hash ^ hash >> 16
}

impl Net {
    fn live(&mut self) {
        self.bindings
            .retain(|binding| binding.sock.strong_count() > 0);
    }

    /// Binds `sock` to `request.addr`, picking an ephemeral port for port 0. Returns the port.
    ///
    /// # Errors
    ///
    /// `EADDRINUSE` when the address conflicts with a binding and the reuse options do not allow
    /// sharing it, or when no ephemeral port is free.
    pub(crate) fn bind(&mut self, sock: &SocketRef, request: BindRequest) -> Result<u16, Errno> {
        self.live();
        let cover = Cover::new(request.addr, request.v6only);
        let port = match request.addr.port() {
            0 => self.ephemeral(request, cover)?,
            port => {
                if self.conflicts(request, cover, port) {
                    return Err(Errno::EADDRINUSE);
                }
                port
            }
        };
        self.bindings.push(Binding {
            ns: request.ns,
            sock: Rc::downgrade(sock),
            proto: request.proto,
            port,
            cover,
            reuseaddr: request.reuseaddr,
            reuseport: request.reuseport,
            uid: request.uid,
        });
        Ok(port)
    }

    fn conflicts(&self, request: BindRequest, cover: Cover, port: u16) -> bool {
        self.bindings
            .iter()
            .filter(|binding| binding.ns == request.ns)
            .filter(|binding| binding.proto == request.proto && binding.port == port)
            .filter(|binding| binding.cover.overlaps(cover))
            .any(|binding| {
                let other = binding.sock.upgrade();
                let device = other.as_ref().and_then(|sock| sock.borrow().opts.device);
                // What comes by one interface does not come by another.
                if device.is_some() && request.device.is_some() && device != request.device {
                    return false;
                }
                let listening = other.is_some_and(|sock| sock.borrow().listening());
                let reuse = request.reuseaddr
                    && binding.reuseaddr
                    && (request.proto == Proto::Udp || !listening);
                let reuseport =
                    request.reuseport && binding.reuseport && binding.uid == request.uid;
                !reuse && !reuseport
            })
    }

    fn ephemeral(&mut self, request: BindRequest, cover: Cover) -> Result<u16, Errno> {
        let (first, last) = request.ports;
        let span = u32::from(last - first) + 1;
        for _ in 0..span {
            self.last_ephemeral = match self.last_ephemeral {
                port if (first..last).contains(&port) => port + 1,
                _ => first,
            };
            let port = self.last_ephemeral;
            let taken = self.bindings.iter().any(|binding| {
                binding.ns == request.ns
                    && binding.proto == request.proto
                    && binding.port == port
                    && binding.cover.overlaps(cover)
            });
            if !taken {
                return Ok(port);
            }
        }
        Err(Errno::EADDRINUSE)
    }

    /// Drops every binding of `sock`.
    pub(crate) fn unbind(&mut self, sock: &SocketRef) {
        let target = Rc::downgrade(sock);
        self.bindings.retain(|binding| {
            !Weak::ptr_eq(&binding.sock, &target) && binding.sock.strong_count() > 0
        });
    }

    /// Notes that bytes are held back from `sock` until `at`.
    pub(crate) fn hold(&mut self, sock: &SocketRef, at: Timespec) {
        let of = Rc::as_ptr(sock);
        self.held.retain(|(held, _)| held.as_ptr() != of);
        self.held.push((Rc::downgrade(sock), at));
    }

    /// When the first bytes held back are due.
    pub(crate) fn held_until(&self) -> Option<Timespec> {
        self.held.iter().map(|(_, at)| *at).min()
    }

    /// Lets through what was held back for as long as Linux holds it.
    pub(crate) fn release_held(&mut self, now: Timespec, woken: &mut Vec<WaitKey>) {
        self.held.retain(|(sock, at)| {
            if *at > now {
                return true;
            }
            if let Some(sock) = sock.upgrade() {
                let mut s = sock.borrow_mut();
                if s.rx.release() {
                    s.queues.wake_readers(woken);
                }
            }
            false
        });
    }

    /// The best socket of the network namespace `ns` bound for `dest` on `proto` that `accept`
    /// passes, preferring a named address over a wildcard. Those that share it by
    /// `SO_REUSEPORT` share what comes, each what comes from some of the senders; `from` says
    /// which. Of others the last one bound has it.
    pub(crate) fn find(
        &self,
        ns: u64,
        proto: Proto,
        dest: SocketAddr,
        from: SocketAddr,
        accept: impl Fn(&Socket) -> bool,
    ) -> Option<SocketRef> {
        let dest = canonical(dest);
        let mut best: Option<(u8, Vec<(bool, SocketRef)>)> = None;
        for binding in &self.bindings {
            if binding.ns != ns || binding.proto != proto || binding.port != dest.port() {
                continue;
            }
            let Some(score) = binding.cover.matches(dest.ip()) else {
                continue;
            };
            let Some(sock) = binding.sock.upgrade() else {
                continue;
            };
            if !accept(&sock.borrow()) {
                continue;
            }
            // One that is bound to the interface, which `accept` saw to, comes before all others.
            let score = score + 2 * u8::from(sock.borrow().opts.device.is_some());
            let found = (binding.reuseport, sock);
            match &mut best {
                Some((top, _)) if score < *top => {}
                Some((top, all)) if score == *top => all.push(found),
                _ => best = Some((score, vec![found])),
            }
        }
        let (_, mut all) = best?;
        let (shared, last) = all.last().cloned()?;
        if !shared || all.len() == 1 {
            return Some(last);
        }
        all.retain(|(shared, _)| *shared);
        let at = usize::try_from(spread(canonical(from))).expect("32 bits") % all.len();
        Some(all.swap_remove(at).1)
    }

    /// Every socket of the network namespace `ns` bound for `dest` that `accept` passes, as what
    /// is sent to everyone reaches.
    pub(crate) fn all(
        &self,
        ns: u64,
        proto: Proto,
        dest: SocketAddr,
        accept: impl Fn(&Socket) -> bool,
    ) -> Vec<SocketRef> {
        let dest = canonical(dest);
        self.bindings
            .iter()
            .filter(|one| one.ns == ns && one.proto == proto && one.port == dest.port())
            .filter(|one| one.cover.matches(dest.ip()).is_some())
            .filter_map(|one| one.sock.upgrade())
            .filter(|sock| accept(&sock.borrow()))
            .collect()
    }

    /// Notes that a socket joined a multicast group.
    pub(crate) fn add_member(&mut self, sock: &SocketRef) {
        self.members.retain(|known| known.strong_count() > 0);
        if !self
            .members
            .iter()
            .any(|known| known.as_ptr() == Rc::as_ptr(sock))
        {
            self.members.push(Rc::downgrade(sock));
        }
    }

    /// Who gets what `from` sent to a multicast group on the interface `index`: every socket
    /// that could, once any here joined the group there, but one that joined it elsewhere only
    /// (`IP_MULTICAST_ALL`).
    pub(crate) fn hearers(
        &self,
        ns: u64,
        index: u32,
        dest: SocketAddr,
        accept: impl Fn(&Socket) -> bool,
    ) -> Vec<SocketRef> {
        let ip = canonical(dest).ip();
        // The group of all hosts is one that every interface is in.
        let everyone = [
            IpAddr::V4(Ipv4Addr::new(224, 0, 0, 1)),
            IpAddr::V6(Ipv6Addr::new(0xff02, 0, 0, 0, 0, 0, 0, 1)),
        ];
        let there = |s: &Socket| s.groups.contains(&(index, ip)) || s.groups.contains(&(0, ip));
        let mut members = self.members.iter().filter_map(Weak::upgrade);
        if !everyone.contains(&ip)
            && !members.any(|s| s.borrow().ns.ino == ns && there(&s.borrow()))
        {
            return Vec::new();
        }
        self.all(ns, Proto::Udp, dest, |s| {
            accept(s) && (there(s) || s.groups.iter().all(|(_, group)| *group != ip))
        })
    }

    /// Notes a socket of ICMP messages or a raw one.
    pub(crate) fn add_portless(&mut self, sock: &SocketRef) {
        self.portless.retain(|known| known.strong_count() > 0);
        self.portless.push(Rc::downgrade(sock));
    }

    /// The sockets without ports of the network namespace `ns`.
    pub(crate) fn messages(&self, ns: u64) -> Vec<SocketRef> {
        let live = self.portless.iter().filter_map(Weak::upgrade);
        live.filter(|sock| sock.borrow().ns.ino == ns).collect()
    }

    /// The number of a socket of ICMP messages: `wanted`, or with 0 one that is free.
    pub(crate) fn number(&mut self, ns: u64, protocol: u32, wanted: u16) -> Result<u16, Errno> {
        let taken: Vec<u16> = (self.messages(ns).iter())
            .filter(|sock| sock.borrow().protocol == protocol)
            .filter_map(|sock| sock.borrow().local.as_ref().and_then(SockAddr::inet))
            .map(|local| local.port())
            .collect();
        if wanted != 0 {
            let free = !taken.contains(&wanted);
            return if free {
                Ok(wanted)
            } else {
                Err(Errno::EADDRINUSE)
            };
        }
        for _ in 0..u16::MAX {
            self.last_number = self.last_number.wrapping_add(1).max(1);
            if !taken.contains(&self.last_number) {
                return Ok(self.last_number);
            }
        }
        Err(Errno::EADDRINUSE)
    }

    /// Notes a netlink socket, and gives the port it has: the process's number for its first,
    /// and for others one that no process has.
    pub(crate) fn add_netlink(&mut self, sock: &SocketRef, pid: u32) -> u32 {
        self.netlinks.retain(|known| known.strong_count() > 0);
        let (ns, protocol) = (sock.borrow().ns.ino, sock.borrow().protocol);
        let taken: Vec<u32> = (self.netlinks.iter().filter_map(Weak::upgrade))
            .filter(|known| known.borrow().ns.ino == ns && known.borrow().protocol == protocol)
            .filter_map(|known| match known.borrow().local {
                Some(SockAddr::Netlink { port, .. }) => Some(port),
                _ => None,
            })
            .collect();
        self.netlinks.push(Rc::downgrade(sock));
        let others = (0..).map(|step: u32| (-4097_i32).cast_unsigned() - step);
        let mut all = std::iter::once(pid).chain(others);
        all.find(|port| !taken.contains(port)).expect("one is free")
    }

    pub(crate) fn add_tap(&mut self, sock: &SocketRef) {
        self.taps.retain(|known| known.strong_count() > 0);
        self.taps.push(Rc::downgrade(sock));
    }

    /// Whether nobody looks at the links: then there is nothing to do for every frame.
    pub(crate) fn taps_idle(&self) -> bool {
        self.taps.is_empty()
    }

    pub(crate) fn all_taps(&self) -> Vec<SocketRef> {
        self.taps.iter().filter_map(Weak::upgrade).collect()
    }

    /// Those of the network namespace `ns`.
    pub(crate) fn taps(&mut self, ns: u64) -> Vec<SocketRef> {
        self.taps.retain(|known| known.strong_count() > 0);
        let all = self.taps.iter().filter_map(Weak::upgrade);
        all.filter(|sock| sock.borrow().ns.ino == ns).collect()
    }

    /// The process `pid` has nothing more at `start` up to `end`: nor the frames of a socket.
    pub(crate) fn unmapped(&mut self, pid: crate::task::Pid, start: u64, end: u64) {
        for sock in self.all_taps() {
            if let Some(tap) = sock.borrow_mut().tap.as_deref_mut()
                && let Some((owner, at)) = tap.mapped
                && owner == pid
                && (start..end).contains(&at)
            {
                tap.mapped = None;
            }
        }
    }

    /// The netlink sockets of `protocol` that listen to any group.
    pub(crate) fn listening_netlinks(&self, protocol: u32) -> Vec<SocketRef> {
        let live = self.netlinks.iter().filter_map(Weak::upgrade);
        let listens = |sock: &SocketRef| {
            let s = sock.borrow();
            let groups = matches!(s.local, Some(SockAddr::Netlink { groups, .. }) if groups != 0);
            s.protocol == protocol && groups
        };
        live.filter(listens).collect()
    }

    /// Every listening IP socket of the network namespace `ns` with its bound address.
    pub(crate) fn listeners(&self, ns: u64) -> Vec<(SocketAddr, SocketRef)> {
        self.bindings
            .iter()
            .filter(|binding| binding.ns == ns && binding.proto == Proto::Tcp)
            .filter_map(|binding| binding.sock.upgrade())
            .filter(|sock| matches!(sock.borrow().link, Link::Listen(_)))
            .filter_map(|sock| {
                let addr = sock.borrow().local.as_ref().and_then(SockAddr::inet)?;
                Some((addr, sock))
            })
            .collect()
    }

    pub(crate) fn bind_unix_path(&mut self, inode: InodeId, sock: &SocketRef) {
        self.unix_paths.insert(inode, Rc::downgrade(sock));
    }

    /// Takes an abstract name; `EADDRINUSE` when a live socket holds it.
    pub(crate) fn bind_abstract(&mut self, name: Vec<u8>, sock: &SocketRef) -> Result<(), Errno> {
        let key = (sock.borrow().ns.ino, sock.borrow().kind.raw(), name);
        if self
            .unix_abstract
            .get(&key)
            .is_some_and(|held| held.strong_count() > 0)
        {
            return Err(Errno::EADDRINUSE);
        }
        self.unix_abstract.insert(key, Rc::downgrade(sock));
        Ok(())
    }

    /// A free autobind name: five hex digits, as Linux `unix_autobind` picks.
    pub(crate) fn autobind(&mut self, sock: &SocketRef) -> UnixAddr {
        loop {
            self.last_autobind = (self.last_autobind + 1) & 0xF_FFFF;
            let name = format!("{:05x}", self.last_autobind).into_bytes();
            if self.bind_abstract(name.clone(), sock).is_ok() {
                return UnixAddr::Abstract(name);
            }
        }
    }

    /// The socket bound to a Unix name, if it is still open. An abstract name is one of the
    /// network namespace `ns` and of sockets of one type; a file is the same one in each.
    pub(crate) fn unix(
        &self,
        ns: u64,
        kind: Kind,
        inode: Option<InodeId>,
        name: &UnixAddr,
    ) -> Option<SocketRef> {
        match (name, inode) {
            (UnixAddr::Abstract(name), _) => {
                let key = (ns, kind.raw(), name.clone());
                self.unix_abstract.get(&key)?.upgrade()
            }
            (UnixAddr::Path(_), Some(inode)) => self.unix_paths.get(&inode)?.upgrade(),
            (UnixAddr::Path(_) | UnixAddr::Unnamed, _) => None,
        }
    }

    /// Releases the Unix names `sock` holds.
    pub(crate) fn unbind_unix(&mut self, sock: &SocketRef) {
        let target = Rc::downgrade(sock);
        self.unix_paths
            .retain(|_, held| !Weak::ptr_eq(held, &target) && held.strong_count() > 0);
        self.unix_abstract
            .retain(|_, held| !Weak::ptr_eq(held, &target) && held.strong_count() > 0);
    }

    pub(crate) fn new_relay(&mut self, sock: &SocketRef) -> ConnId {
        self.relay_of(Rc::downgrade(sock))
    }

    pub(crate) fn relay_of(&mut self, sock: Weak<std::cell::RefCell<Socket>>) -> ConnId {
        self.last_conn += 1;
        let conn = ConnId(self.last_conn);
        self.relays.insert(
            conn,
            Relay {
                sock,
                out: Vec::new(),
                fin: false,
            },
        );
        conn
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cover(addr: &str, v6only: bool) -> Cover {
        Cover::new(addr.parse().expect("valid"), v6only)
    }

    #[test]
    fn wildcards_and_dual_stack_overlap_as_linux_binds_do() {
        assert!(cover("0.0.0.0:1", false).overlaps(cover("127.0.0.1:1", false)));
        assert!(!cover("127.0.0.1:1", false).overlaps(cover("127.0.0.2:1", false)));
        assert!(cover("[::]:1", false).overlaps(cover("127.0.0.1:1", false)));
        assert!(!cover("[::]:1", true).overlaps(cover("127.0.0.1:1", false)));
        assert!(cover("[::ffff:127.0.0.1]:1", false).overlaps(cover("0.0.0.0:1", false)));
        assert_eq!(
            cover("[::]:1", false).matches("127.0.0.1".parse().expect("ip")),
            Some(0)
        );
        assert_eq!(
            cover("[::]:1", true).matches("127.0.0.1".parse().expect("ip")),
            None
        );
    }
}
