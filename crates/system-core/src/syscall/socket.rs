//! Socket lifecycle: `socket`, `socketpair`, `bind`, `listen`, `connect`, `accept4`, `shutdown`,
//! `getsockname`, and `getpeername`.

use std::cell::RefCell;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, SocketAddrV6};
use std::rc::Rc;

use super::{CallResult, Cx, Stop, SysResult, count};
use crate::abi::{Cloexec, DirFd, Errno, Fd, OpenFlags, SizedOut, Timespec, open, socket as so};
use crate::bpf::{hook, sock, sock_addr};
use crate::file::{FileKind, OpenFile};
use crate::host::PortEvent;
use crate::inet::packet::TCP;
use crate::inet::{Sent, Stack, portless};
use crate::socket::addr::{
    SockAddr, UnixAddr, UnixTarget, canonical, family_of, parse_unix, parse_v4, parse_v6,
};
use crate::socket::conn::{self, proto, v6};
use crate::socket::link::{self, LinkAddr};
use crate::socket::net::{BindRequest, ConnId, Proto};
use crate::socket::netif::{self, NetNs, RELAY_V4, RELAY_V6, Route, Wish};
use crate::socket::{
    Domain, Kind, Link, Listener, Pending, Phase, SEND_SHUTDOWN, SHUTDOWN_MASK, Socket, SocketRef,
    Ucred,
};
use crate::task::caps::cap;
use crate::task::settings::Setting;
use crate::vfs::{FileType, Follow, Kind as NodeKind, MAY_WRITE, Vfs, Vnode};
use crate::wait::{Resume, WaitKey};

/// Linux `SOCK_TYPE_MASK`.
const TYPE_MASK: i32 = 0xf;
/// Bytes of `struct sockaddr_nl`.
const SOCKADDR_NL: usize = 12;

const IPPROTO_ICMP: i32 = 1;
const IPPROTO_ICMPV6: i32 = 58;
const IPPROTO_RAW: u32 = 255;
/// The protocols of netlink there are.
pub(super) const NETLINK_ROUTE: u32 = 0;
pub(super) const NETLINK_NETFILTER: u32 = 12;
pub(super) const NETLINK_KOBJECT_UEVENT: u32 = 15;

impl Cx<'_> {
    /// What carries packets, for this call.
    pub(super) fn stack(&mut self) -> Stack<'_> {
        Stack {
            now: self.host.monotonic(),
            net: self.net,
            vfs: self.vfs,
            host: self.host,
            next_id: self.next_id,
            woken: self.woken,
        }
    }

    /// The socket behind `fd`; other files fail with `ENOTSOCK`.
    pub(super) fn socket_of(&self, fd: Fd) -> Result<(Rc<OpenFile>, SocketRef), Errno> {
        let file = self.file(fd)?;
        let FileKind::Socket(sock) = &file.kind else {
            return Err(Errno::ENOTSOCK);
        };
        let sock = Rc::clone(sock);
        Ok((file, sock))
    }

    pub(super) fn ucred(&self) -> Ucred {
        let cred = self.cred();
        Ucred {
            pid: self.pid.as_u32(),
            uid: cred.uid,
            gid: cred.gid,
        }
    }

    fn new_socket(&mut self, domain: Domain, kind: Kind, protocol: u32) -> SocketRef {
        let id = self.new_file_id();
        let now = self.now();
        let ino = self.vfs.new_socket_inode(&self.fs_cred(), now);
        let ucred = self.ucred();
        Rc::new(RefCell::new(Socket::new(
            id,
            ino,
            domain,
            kind,
            protocol,
            ucred,
            Rc::clone(&self.me().ns.net),
        )))
    }

    /// A server-side socket for a connection `listener` accepts, with its options.
    pub(super) fn spawn_child(&mut self, listener: &Socket) -> SocketRef {
        let child = self.new_socket(listener.domain, listener.kind, listener.protocol);
        {
            let mut c = child.borrow_mut();
            c.opts = listener.opts;
            c.cred = listener.cred;
            c.ns = Rc::clone(&listener.ns);
            c.local.clone_from(&listener.local);
        }
        child
    }

    fn install_socket(&mut self, sock: SocketRef, flags: i32) -> SysResult {
        let nonblock = if flags & so::SOCK_NONBLOCK.cast_signed() != 0 {
            open::O_NONBLOCK
        } else {
            0
        };
        let cloexec = if flags & so::SOCK_CLOEXEC.cast_signed() != 0 {
            Cloexec::Close
        } else {
            Cloexec::Keep
        };
        self.install(
            FileKind::Socket(sock),
            OpenFlags::from_bits(open::O_RDWR | nonblock),
            cloexec,
        )
    }

    /// The domain, kind, protocol, and flags `socket` and `socketpair` take, checked in Linux's
    /// order.
    fn socket_args(domain: i32, ty: i32, protocol: i32) -> Result<(Domain, Kind, u32, i32), Errno> {
        let flags = ty & !TYPE_MASK;
        if flags & !(so::SOCK_NONBLOCK | so::SOCK_CLOEXEC).cast_signed() != 0 {
            return Err(Errno::EINVAL);
        }
        let base = ty & TYPE_MASK;
        let domain = match domain.cast_unsigned() {
            so::AF_UNIX => Domain::Unix,
            so::AF_INET => Domain::Inet,
            so::AF_INET6 => Domain::Inet6,
            so::AF_NETLINK => Domain::Netlink,
            link::AF_PACKET => Domain::Packet,
            _ => return Err(Errno::EAFNOSUPPORT),
        };
        if base > 10 {
            return Err(Errno::EINVAL);
        }
        let base = base.cast_unsigned();
        let protocol = protocol.cast_unsigned();
        if domain == Domain::Netlink {
            return match base {
                so::SOCK_RAW | so::SOCK_DGRAM
                    if [NETLINK_ROUTE, NETLINK_NETFILTER, NETLINK_KOBJECT_UEVENT]
                        .contains(&protocol) =>
                {
                    Ok((domain, Kind::Dgram, protocol, flags))
                }
                so::SOCK_RAW | so::SOCK_DGRAM => Err(Errno::EPROTONOSUPPORT),
                _ => Err(Errno::ESOCKTNOSUPPORT),
            };
        }
        if domain == Domain::Packet {
            // The protocol is in the order of the network, and of 16 bits.
            let [a, b, ..] = protocol.to_le_bytes();
            let protocol = u16::from_be_bytes([a, b]).into();
            return Ok((domain, link::kind(base)?, protocol, flags));
        }
        if domain == Domain::Unix {
            if protocol != 0 && protocol != so::AF_UNIX {
                return Err(Errno::EPROTONOSUPPORT);
            }
            let kind = match base {
                so::SOCK_STREAM => Kind::Stream,
                so::SOCK_DGRAM | so::SOCK_RAW => Kind::Dgram,
                so::SOCK_SEQPACKET => Kind::Seqpacket,
                _ => return Err(Errno::ESOCKTNOSUPPORT),
            };
            return Ok((domain, kind, 0, flags));
        }
        let icmp = match domain {
            Domain::Inet => IPPROTO_ICMP,
            _ => IPPROTO_ICMPV6,
        };
        let (kind, own) = match base {
            so::SOCK_STREAM => (Kind::Stream, so::IPPROTO_TCP),
            so::SOCK_DGRAM if protocol == icmp.cast_unsigned() => (Kind::Dgram, protocol),
            so::SOCK_DGRAM => (Kind::Dgram, so::IPPROTO_UDP),
            so::SOCK_RAW if protocol == 0 || protocol > 255 => {
                return Err(Errno::EPROTONOSUPPORT);
            }
            so::SOCK_RAW => (Kind::Raw, protocol),
            _ => return Err(Errno::ESOCKTNOSUPPORT),
        };
        if protocol != 0 && protocol != own {
            return Err(Errno::EPROTONOSUPPORT);
        }
        Ok((domain, kind, own, flags))
    }

    pub(super) fn socket(&mut self, domain: i32, ty: i32, protocol: i32) -> SysResult {
        let icmp = match domain.cast_unsigned() {
            so::AF_INET => IPPROTO_ICMP,
            so::AF_INET6 => IPPROTO_ICMPV6,
            _ => -1,
        };
        if protocol == icmp && (ty & TYPE_MASK).cast_unsigned() == so::SOCK_DGRAM {
            let (first, last) = self.me().ns.net.ping_groups.get();
            let cred = self.cred();
            let range = first..=last;
            if !range.contains(&cred.gid)
                && !cred.groups.as_slice().iter().any(|gid| range.contains(gid))
            {
                return Err(Errno::EACCES);
            }
        }
        let (domain, kind, protocol, flags) = Self::socket_args(domain, ty, protocol)?;
        if kind == Kind::Raw || domain == Domain::Packet {
            let ns = Rc::clone(&self.me().ns.net);
            if !self.cred().can_in(&ns.owner, cap::NET_RAW) {
                return Err(Errno::EPERM);
            }
        }
        if matches!(domain, Domain::Inet | Domain::Inet6) {
            let mut context = [0; sock::SIZE];
            let fields = [
                (sock::FAMILY, domain.raw()),
                (sock::TYPE, kind.raw()),
                (sock::PROTOCOL, protocol),
            ];
            for (at, value) in fields {
                context[at..][..4].copy_from_slice(&value.to_le_bytes());
            }
            self.ask_group(hook::SOCK_CREATE, &mut context)?;
        }
        let sock = self.new_socket(domain, kind, protocol);
        if domain == Domain::Netlink {
            // Its port is the process, as Linux names the first such socket of one.
            let port = self.net.add_netlink(&sock, self.pid.as_u32());
            sock.borrow_mut().local = Some(SockAddr::Netlink { port, groups: 0 });
        } else if domain == Domain::Packet {
            sock.borrow_mut().tap = Some(Box::new(link::Tap::of(protocol)));
            self.net.add_tap(&sock);
        } else if domain != Domain::Unix && portless(&sock.borrow()) {
            // A raw one with the last protocol is for sending whole packets.
            sock.borrow_mut().opts.whole = kind == Kind::Raw && protocol == IPPROTO_RAW;
            self.net.add_portless(&sock);
        }
        self.install_socket(sock, flags)
    }

    pub(super) fn socketpair(
        &mut self,
        domain: i32,
        ty: i32,
        protocol: i32,
        sv: &mut [u8],
    ) -> SysResult {
        let (domain, kind, protocol, flags) = Self::socket_args(domain, ty, protocol)?;
        if domain != Domain::Unix {
            return Err(Errno::EOPNOTSUPP);
        }
        let a = self.new_socket(domain, kind, protocol);
        let b = self.new_socket(domain, kind, protocol);
        conn::join(&a, &b);
        a.borrow_mut().phase = Phase::Connected;
        a.borrow_mut().remote = Some(SockAddr::Unix(UnixAddr::Unnamed));
        b.borrow_mut().remote = Some(SockAddr::Unix(UnixAddr::Unnamed));
        let first = self.install_socket(a, flags)?;
        let second = match self.install_socket(b, flags) {
            Ok(fd) => fd,
            Err(errno) => {
                self.close(Fd::new(u32::try_from(first).expect("small descriptors")))?;
                return Err(errno);
            }
        };
        for (slot, fd) in sv.chunks_exact_mut(4).zip([first, second]) {
            let fd = i32::try_from(fd).expect("descriptors fit in i32");
            slot.copy_from_slice(&fd.to_le_bytes());
        }
        Ok(0)
    }

    pub(super) fn bind(&mut self, fd: Fd, addr: &[u8]) -> SysResult {
        let (_, sock) = self.socket_of(fd)?;
        let domain = sock.borrow().domain;
        match domain {
            Domain::Unix => self.bind_unix(&sock, addr),
            Domain::Packet => self.bind_link(&sock, addr),
            Domain::Netlink => {
                // A port of its own choosing, or the one it has.
                let SockAddr::Netlink { port, groups } = netlink_addr(addr)? else {
                    unreachable!("netlink_addr returns a netlink address");
                };
                let mut s = sock.borrow_mut();
                let own = match s.local {
                    Some(SockAddr::Netlink { port, .. }) => port,
                    _ => self.pid.as_u32(),
                };
                let port = if port == 0 { own } else { port };
                s.local = Some(SockAddr::Netlink { port, groups });
                Ok(0)
            }
            Domain::Inet | Domain::Inet6 => {
                let addr = bind_addr(domain, addr, sock.borrow().opts.v6only)?;
                let hook = if domain == Domain::Inet {
                    hook::BIND4
                } else {
                    hook::BIND6
                };
                let (addr, _) = self.ask_address(&sock, hook, addr)?;
                let any = addr.ip().is_unspecified() || mapped_any(addr.ip());
                let to_many = self.to_many(&sock, canonical(addr).ip());
                if !any && !to_many && !sock.borrow().ns.has(canonical(addr).ip()) {
                    return Err(Errno::EADDRNOTAVAIL);
                }
                if portless(&sock.borrow()) {
                    return self.bind_portless(&sock, addr).map(|()| 0);
                }
                let asked_port = addr.port() != 0;
                self.bind_inet(&sock, addr)?;
                let mut s = sock.borrow_mut();
                s.port_locked = true;
                s.addr_locked = !any;
                // A port it picked itself is not `bind`'s to a datagram socket.
                s.port_asked = asked_port;
                Ok(0)
            }
        }
    }

    /// Whether `ip` stands for many: a multicast group, or all of a network.
    fn to_many(&self, sock: &SocketRef, ip: IpAddr) -> bool {
        use crate::inet::fib::{BROADCAST, MULTICAST};
        let s = sock.borrow();
        let kind = s.ns.address_type(ip, None);
        kind == MULTICAST && !(ip.is_ipv6() && s.kind == Kind::Stream) || kind == BROADCAST
    }

    /// Asks the programs of the caller's control group where `connect` goes.
    fn ask_connect(&mut self, sock: &SocketRef, dest: SocketAddr) -> Result<SocketAddr, Errno> {
        let hook = if sock.borrow().domain == Domain::Inet {
            hook::CONNECT4
        } else {
            hook::CONNECT6
        };
        Ok(self.ask_address(sock, hook, dest)?.0)
    }

    /// Asks the programs of the caller's control group about an address it binds, connects or
    /// sends to: the address they make of it, and what they said together.
    ///
    /// # Errors
    /// `EPERM` when one says no.
    pub(super) fn ask_address(
        &mut self,
        sock: &SocketRef,
        hook: u32,
        addr: SocketAddr,
    ) -> Result<(SocketAddr, u32), Errno> {
        let mut context = [0; sock_addr::SIZE];
        let four = matches!(hook, hook::BIND4 | hook::CONNECT4 | hook::SENDMSG4);
        let asked = if four { canonical(addr) } else { addr };
        {
            let s = sock.borrow();
            let family = if four { Domain::Inet } else { Domain::Inet6 };
            let fields = [
                (sock_addr::USER_FAMILY, family.raw()),
                (sock_addr::PORT, u32::from(asked.port().to_be())),
                (sock_addr::FAMILY, s.domain.raw()),
                (sock_addr::TYPE, s.kind.raw()),
                (sock_addr::PROTOCOL, s.protocol),
            ];
            for (at, value) in fields {
                context[at..][..4].copy_from_slice(&value.to_le_bytes());
            }
        }
        // Addresses are in the order of the network, as in a packet.
        match asked.ip() {
            IpAddr::V4(ip) => context[sock_addr::IP4..][..4].copy_from_slice(&ip.octets()),
            IpAddr::V6(ip) => context[sock_addr::IP6..][..16].copy_from_slice(&ip.octets()),
        }
        let Some(said) = self.ask_group(hook, &mut context)? else {
            return Ok((addr, 0));
        };
        let port = &context[sock_addr::PORT..][..2];
        let port = u16::from_be_bytes(port.try_into().expect("2 bytes"));
        if four {
            let ip: [u8; 4] = context[sock_addr::IP4..][..4].try_into().expect("4 bytes");
            let ip = Ipv4Addr::from(ip);
            let ip = match addr.ip() {
                IpAddr::V4(_) => IpAddr::V4(ip),
                IpAddr::V6(_) => IpAddr::V6(ip.to_ipv6_mapped()),
            };
            return Ok((SocketAddr::new(ip, port), said));
        }
        let ip: [u8; 16] = context[sock_addr::IP6..][..16]
            .try_into()
            .expect("16 bytes");
        Ok((SocketAddr::new(IpAddr::from(ip), port), said))
    }

    /// Binds an IP socket; an unbound or listening socket fails with `EINVAL`.
    fn bind_inet(&mut self, sock: &SocketRef, addr: SocketAddr) -> SysResult {
        {
            let s = sock.borrow();
            if s.bound || !matches!(s.link, Link::Closed) {
                return Err(Errno::EINVAL);
            }
        }
        let request = self.bind_request(&sock.borrow(), addr);
        let port = self.net.bind(sock, request)?;
        let mut s = sock.borrow_mut();
        s.local = Some(SockAddr::Inet(SocketAddr::new(addr.ip(), port)));
        s.bound = true;
        Ok(0)
    }

    fn bind_request(&self, sock: &Socket, addr: SocketAddr) -> BindRequest {
        BindRequest {
            ns: sock.ns.ino,
            proto: proto(sock),
            addr,
            v6only: sock.opts.v6only,
            reuseaddr: sock.opts.reuseaddr,
            reuseport: sock.opts.reuseport,
            uid: sock.cred.uid,
            device: sock.opts.device,
            ports: self.ephemeral_ports(),
        }
    }

    /// `net.ipv4.ip_local_port_range`.
    pub(super) fn ephemeral_ports(&self) -> (u16, u16) {
        let port = |setting| u16::try_from(self.setting(setting)).expect("the setting is a port");
        (port(Setting::PortFirst), port(Setting::PortLast))
    }

    fn bind_unix(&mut self, sock: &SocketRef, addr: &[u8]) -> SysResult {
        let bound = sock.borrow().local.is_some();
        match parse_unix(addr)? {
            UnixTarget::Autobind => {
                if bound {
                    return Ok(0);
                }
                let name = self.net.autobind(sock);
                sock.borrow_mut().local = Some(SockAddr::Unix(name));
            }
            UnixTarget::Named(UnixAddr::Abstract(name)) => {
                if bound {
                    return Err(Errno::EINVAL);
                }
                self.net.bind_abstract(name.clone(), sock)?;
                sock.borrow_mut().local = Some(SockAddr::Unix(UnixAddr::Abstract(name)));
            }
            UnixTarget::Named(UnixAddr::Path(path)) => {
                let mut hops = 0;
                let parent = self.walk_at(DirFd::Cwd, &path, &mut hops)?;
                let walker = self.walker();
                let Some(name) = parent.name() else {
                    return Err(Errno::EEXIST);
                };
                if walker.entry(parent.dir, name).is_some() {
                    return Err(Errno::EADDRINUSE);
                }
                parent.dir.require_creatable()?;
                self.landlock(parent.dir, None, crate::task::landlock::access::MAKE_SOCK)?;
                walker.require_dir_writable(parent.dir)?;
                if bound {
                    return Err(Errno::EINVAL);
                }
                let dir = Vfs::stored(parent.dir)?;
                let perm = self.masked(0o777);
                let now = self.now();
                let cred = self.fs_cred();
                let inode =
                    self.vfs
                        .create(dir, name.to_vec(), NodeKind::Socket, perm, &cred, now)?;
                // One name, by whichever mount of its filesystem it is reached.
                self.net.bind_unix_path(self.vfs.canon(inode), sock);
                let mut s = sock.borrow_mut();
                s.path_inode = Some(inode);
                s.local = Some(SockAddr::Unix(UnixAddr::Path(path)));
            }
            UnixTarget::Named(UnixAddr::Unnamed) => unreachable!("parse_unix names or autobinds"),
        }
        Ok(0)
    }

    pub(super) fn listen(&mut self, fd: Fd, backlog: i32) -> SysResult {
        let (_, sock) = self.socket_of(fd)?;
        let most = self.size_of(Setting::Somaxconn);
        let backlog = usize::try_from(backlog).unwrap_or(usize::MAX).min(most);
        let (domain, kind, phase, bound) = {
            let s = sock.borrow();
            (
                s.domain,
                s.kind,
                s.phase,
                s.bound || s.local.is_some() && s.domain == Domain::Unix,
            )
        };
        if matches!(kind, Kind::Dgram | Kind::Raw) {
            return Err(Errno::EOPNOTSUPP);
        }
        if domain == Domain::Unix && !bound {
            return Err(Errno::EINVAL);
        }
        if domain != Domain::Unix && (phase != Phase::Unconnected || kind != Kind::Stream) {
            return Err(Errno::EINVAL);
        }
        let mut s = sock.borrow_mut();
        match &mut s.link {
            Link::Listen(listener) => {
                listener.backlog = backlog;
                return Ok(0);
            }
            Link::Closed => {}
            Link::Pending(_) | Link::Peer(_) | Link::Remote(_) => return Err(Errno::EINVAL),
        }
        drop(s);
        if domain != Domain::Unix {
            if bound {
                if self.listen_conflict(&sock) {
                    return Err(Errno::EADDRINUSE);
                }
            } else {
                let any = match domain {
                    Domain::Inet6 => IpAddr::V6(Ipv6Addr::UNSPECIFIED),
                    Domain::Inet | Domain::Unix | Domain::Netlink | Domain::Packet => {
                        IpAddr::V4(Ipv4Addr::UNSPECIFIED)
                    }
                };
                self.bind_inet(&sock, SocketAddr::new(any, 0))?;
            }
        }
        let own = self.ucred();
        let mut s = sock.borrow_mut();
        if domain == Domain::Unix {
            // Who connects is told of who listened.
            (s.cred, s.peer_cred) = (own, Some(own));
        }
        s.link = Link::Listen(Listener {
            backlog,
            ..Listener::default()
        });
        // What listens in another namespace is not reached from the host.
        if let Some(addr) = s.local.as_ref().and_then(SockAddr::inet)
            && s.ns.is_boot()
        {
            self.host.port_event(PortEvent {
                addr,
                pid: self.pid,
                listening: true,
            });
        }
        Ok(0)
    }

    /// Whether another socket already listens on an address `sock` overlaps without both
    /// sharing it through `SO_REUSEPORT`.
    fn listen_conflict(&self, sock: &SocketRef) -> bool {
        let s = sock.borrow();
        let Some(addr) = s.local.as_ref().and_then(SockAddr::inet) else {
            return false;
        };
        self.net
            .listeners(s.ns.ino)
            .into_iter()
            .filter(|(_, other)| !Rc::ptr_eq(other, sock))
            .any(|(bound, other)| {
                let o = other.borrow();
                let overlap = bound.port() == addr.port()
                    && crate::socket::net::overlap(bound, o.opts.v6only, addr, s.opts.v6only);
                overlap && !(s.opts.reuseport && o.opts.reuseport && s.cred.uid == o.cred.uid)
            })
    }

    pub(super) fn connect(&mut self, fd: Fd, addr: &[u8]) -> CallResult {
        let (file, sock) = self.socket_of(fd)?;
        let nonblock = file.flags.get().has(open::O_NONBLOCK);
        let (domain, kind) = {
            let s = sock.borrow();
            (s.domain, s.kind)
        };
        if domain == Domain::Packet {
            return Err(Stop::Fail(Errno::EOPNOTSUPP));
        }
        if domain == Domain::Netlink {
            sock.borrow_mut().remote = Some(netlink_addr(addr)?);
            return Ok(0);
        }
        if family_of(addr) == Some(so::AF_UNSPEC) && domain != Domain::Unix {
            return Ok(self.disconnect(&sock)?);
        }
        let result = match (domain, kind) {
            (Domain::Unix, Kind::Dgram) => self.connect_unix_dgram(&sock, addr).map_err(Stop::Fail),
            (Domain::Unix, _) => self.connect_unix_stream(&sock, addr, nonblock),
            _ if portless(&sock.borrow()) => self.connect_portless(&sock, addr).map_err(Stop::Fail),
            (_, Kind::Dgram) => self.connect_udp(&sock, addr).map_err(Stop::Fail),
            (_, _) => self.connect_tcp(&sock, addr, nonblock),
        };
        if matches!(result, Err(Stop::Block(_))) {
            self.pin(fd, &file);
        }
        // The connection goes on being made when the time is up, and the errno says whether
        // this call began it or one before. A Unix socket that found no room began none.
        let late = match domain {
            Domain::Unix | Domain::Netlink | Domain::Packet => Errno::EAGAIN,
            Domain::Inet | Domain::Inet6 if self.state.resume == Resume::Connecting => {
                Errno::EINPROGRESS
            }
            Domain::Inet | Domain::Inet6 => Errno::EALREADY,
        };
        let limit = sock.borrow().opts.sndtimeo;
        self.socket_wait(result, limit, late)
    }

    /// The wait of a call on a socket with the timeout `limit`: it goes on until the time is
    /// up, and fails with `late` then. What a ring does for a task has no such timeout, as on
    /// Linux, where it does not wait in the call.
    pub(super) fn socket_wait<T>(
        &mut self,
        result: Result<T, Stop>,
        limit: Option<Timespec>,
        late: Errno,
    ) -> Result<T, Stop> {
        if !matches!(result, Err(Stop::Block(_))) || limit.is_none() || self.state.op.is_some() {
            return result;
        }
        self.deadline(limit);
        self.state.socket_timeout = true;
        if self.expired() {
            return Err(late.into());
        }
        result
    }

    /// `connect` with `AF_UNSPEC`: the socket has no peer any more.
    fn disconnect(&mut self, sock: &SocketRef) -> SysResult {
        if sock.borrow().kind == Kind::Stream {
            self.disconnect_tcp(sock);
        } else if sock.borrow().domain == Domain::Unix {
            let mut s = sock.borrow_mut();
            s.remote = None;
            s.link = Link::Closed;
        } else {
            // Linux `__udp_disconnect`: what `bind` did not choose is no more.
            sock.borrow_mut().remote = None;
            self.reset_source(sock);
            let picked = {
                let s = sock.borrow();
                s.bound && !s.port_asked && !portless(&s)
            };
            if picked {
                self.net.unbind(sock);
                let mut s = sock.borrow_mut();
                s.bound = false;
                s.port_locked = false;
                if let Some(SockAddr::Inet(local)) = &mut s.local {
                    local.set_port(0);
                }
            }
        }
        Ok(0)
    }

    /// Linux `tcp_disconnect`: a listener stops listening and a connection is reset, and the
    /// socket is as new but for the port that `bind` gave it.
    fn disconnect_tcp(&mut self, sock: &SocketRef) {
        if sock.borrow().listening() {
            for file in self.stop_listener(sock) {
                self.sys().release(file);
            }
        }
        let link = std::mem::replace(&mut sock.borrow_mut().link, Link::Closed);
        match link {
            Link::Peer(peer) => {
                if let Some(peer) = peer.upgrade().filter(|peer| !Rc::ptr_eq(peer, sock)) {
                    conn::reset(&mut peer.borrow_mut(), self.woken);
                }
            }
            Link::Remote(id) | Link::Pending(Pending::Relay(id)) => {
                self.net.reset(self.host, id);
            }
            Link::Pending(Pending::Listener(_)) | Link::Closed | Link::Listen(_) => {}
        }
        self.release_port(sock);
        self.reset_source(sock);
        let mut s = sock.borrow_mut();
        s.phase = Phase::Unconnected;
        s.remote = None;
        s.shutdown = 0;
        s.fin_received = false;
        s.relay_blocked = false;
        s.rx.drain();
        s.queues.wake_all(self.woken);
    }

    fn connect_tcp(&mut self, sock: &SocketRef, addr: &[u8], nonblock: bool) -> CallResult {
        if self.state.parked {
            return self.connect_settled(sock);
        }
        let phase = sock.borrow().phase;
        match phase {
            Phase::Connected => return Err(Errno::EISCONN.into()),
            Phase::Connecting => {
                if !matches!(sock.borrow().link, Link::Pending(_)) {
                    return self.connect_settled(sock);
                }
                if nonblock {
                    return Err(Errno::EALREADY.into());
                }
                return Err(Stop::Block(vec![WaitKey::Writable(
                    sock.borrow().queues.id,
                )]));
            }
            Phase::Unconnected => {}
        }
        if !matches!(sock.borrow().link, Link::Closed) {
            return Err(Errno::EISCONN.into());
        }
        let domain = sock.borrow().domain;
        let dest = connect_addr(domain, addr, sock.borrow().opts.v6only)?;
        let dest = self.ask_connect(sock, dest)?;
        let dest = loopback_default(dest);
        same_family(&sock.borrow(), dest)?;
        let from = Rc::clone(&sock.borrow().ns);
        let to = canonical(dest);
        let route = from.route(to.ip(), wish(&sock.borrow(), dest))?;
        let (source, here) = match route {
            Route::Outside => (relay_ip(dest), false),
            Route::Here(source) => (source, true),
            Route::There(source) => (source, false),
        };
        // What the rules let go as it is needs no packets.
        let plain = !matches!(route, Route::There(_)) && {
            let local = sock.borrow().local.as_ref().and_then(SockAddr::inet);
            let local = local.map(canonical);
            let port = local.map_or(0, |local| local.port());
            let ip = local
                .map(|local| local.ip())
                .filter(|ip| !ip.is_unspecified());
            let name = SocketAddr::new(ip.unwrap_or(source), port);
            let sent = Sent::of(&sock.borrow(), Some(name.ip()), to.ip(), TCP);
            self.stack().plain(&from, &sent, (name, to), here)
        };
        if !plain {
            return self.connect_wire(sock, &from, dest, source, nonblock);
        }
        if !here {
            return self.connect_relay(sock, dest, nonblock);
        }
        self.source_bind(sock, source)?;
        let local = sock.borrow().local.as_ref().and_then(SockAddr::inet);
        let local = local.expect("it was bound");
        let listener = self.net.find(from.ino, Proto::Tcp, dest, local, |other| {
            other.listening()
                && other
                    .opts
                    .device
                    .is_none_or(|index| index == crate::inet::LOOPBACK)
        });
        {
            let mut s = sock.borrow_mut();
            s.remote = Some(SockAddr::Inet(dest));
            s.error = None;
            s.shutdown = 0;
        }
        let Some(listener) = listener else {
            self.release_port(sock);
            if nonblock {
                let mut s = sock.borrow_mut();
                s.phase = Phase::Connecting;
                s.error = Some(Errno::ECONNREFUSED);
                s.shutdown = SHUTDOWN_MASK;
                s.queues.wake_all(self.woken);
                return Err(Errno::EINPROGRESS.into());
            }
            self.reset_source(sock);
            sock.borrow_mut().remote = None;
            return Err(Errno::ECONNREFUSED.into());
        };
        let full = matches!(&listener.borrow().link, Link::Listen(queue) if queue.full());
        if full {
            if let Link::Listen(queue) = &mut listener.borrow_mut().link {
                queue.waiting.push_back(Rc::downgrade(sock));
            }
            let mut s = sock.borrow_mut();
            s.link = Link::Pending(Pending::Listener(Rc::downgrade(&listener)));
            s.phase = Phase::Connecting;
            if nonblock {
                return Err(Errno::EINPROGRESS.into());
            }
            self.state.resume = Resume::Connecting;
            return Err(Stop::Block(vec![WaitKey::Writable(s.queues.id)]));
        }
        let server = self.spawn_child(&listener.borrow());
        server.borrow_mut().local = Some(SockAddr::Inet(dest));
        conn::establish(sock, &server, &listener, self.woken);
        if nonblock {
            sock.borrow_mut().phase = Phase::Connecting;
            return Err(Errno::EINPROGRESS.into());
        }
        sock.borrow_mut().phase = Phase::Connected;
        Ok(0)
    }

    /// The end of a connect that already started: established, failed, or still pending.
    fn connect_settled(&mut self, sock: &SocketRef) -> CallResult {
        let mut s = sock.borrow_mut();
        match &s.link {
            Link::Peer(_) | Link::Remote(_) => {
                s.phase = Phase::Connected;
                Ok(0)
            }
            Link::Pending(_) => Err(Stop::Block(vec![WaitKey::Writable(s.queues.id)])),
            Link::Closed | Link::Listen(_) => {
                s.phase = Phase::Unconnected;
                let errno = s.take_error().unwrap_or(Errno::ECONNABORTED);
                drop(s);
                self.release_port(sock);
                self.reset_source(sock);
                let mut s = sock.borrow_mut();
                s.remote = None;
                s.shutdown = 0;
                Err(errno.into())
            }
        }
    }

    /// A connection that ended in `TCP_CLOSE` gives back a port the kernel picked, as Linux
    /// `inet_put_port` does; the name keeps showing the port.
    fn release_port(&mut self, sock: &SocketRef) {
        let release = {
            let s = sock.borrow();
            // A port that `bind` was left to pick stays only to a datagram socket.
            s.bound && !(if s.tcp() { s.port_asked } else { s.port_locked })
        };
        if release {
            self.net.unbind(sock);
            sock.borrow_mut().bound = false;
        }
    }

    /// Linux `inet_reset_saddr` after a failed connect: an address `bind` did not choose
    /// becomes the wildcard again.
    fn reset_source(&mut self, sock: &SocketRef) {
        let mut s = sock.borrow_mut();
        if s.addr_locked {
            return;
        }
        let domain = s.domain;
        if let Some(SockAddr::Inet(local)) = &mut s.local {
            let SockAddr::Inet(any) = unbound(domain) else {
                unreachable!("IP sockets have IP names")
            };
            local.set_ip(any.ip());
        }
    }

    /// Binds the source of a connection if the socket has no port yet, and names the address
    /// it will use: `source`, unless it is bound to another.
    fn source_bind(&mut self, sock: &SocketRef, source: IpAddr) -> Result<(), Errno> {
        let local = sock.borrow().local.as_ref().and_then(SockAddr::inet);
        let source_ip = as_named(source, sock.borrow().domain);
        match local.filter(|_| sock.borrow().bound) {
            Some(local) => {
                let ip = if local.ip().is_unspecified() {
                    source_ip
                } else {
                    local.ip()
                };
                sock.borrow_mut().local = Some(SockAddr::Inet(SocketAddr::new(ip, local.port())));
                Ok(())
            }
            None => self
                .bind_inet(sock, SocketAddr::new(source_ip, 0))
                .map(drop),
        }
    }

    /// Asks the host relay for a connection to a non-loopback address.
    fn connect_relay(&mut self, sock: &SocketRef, dest: SocketAddr, nonblock: bool) -> CallResult {
        let conn = self.net.new_relay(sock);
        if let Err(errno) = self.host.net_connect(conn, dest) {
            self.net.relays.remove(&conn);
            return Err(errno.into());
        }
        let source = as_named(relay_ip(dest), sock.borrow().domain);
        if !sock.borrow().bound {
            self.bind_inet(sock, SocketAddr::new(source, 0))?;
        }
        self.connecting(sock, conn, dest, nonblock)
    }

    /// Asks for a connection with packets, to another namespace or past the rules.
    fn connect_wire(
        &mut self,
        sock: &SocketRef,
        ns: &Rc<NetNs>,
        dest: SocketAddr,
        source: IpAddr,
        nonblock: bool,
    ) -> CallResult {
        self.source_bind(sock, source)?;
        let local = sock.borrow().local.as_ref().and_then(SockAddr::inet);
        let local = canonical(local.expect("it was bound"));
        let conn = match self.stack().connect(ns, sock, local, canonical(dest)) {
            Ok(conn) => conn,
            Err(errno) => {
                self.release_port(sock);
                self.reset_source(sock);
                return Err(errno.into());
            }
        };
        self.connecting(sock, conn, dest, nonblock)
    }

    /// The connection is asked for, and this waits for it unless it is not to.
    fn connecting(
        &mut self,
        sock: &SocketRef,
        conn: ConnId,
        dest: SocketAddr,
        nonblock: bool,
    ) -> CallResult {
        let mut s = sock.borrow_mut();
        s.link = Link::Pending(Pending::Relay(conn));
        s.error = None;
        s.shutdown = 0;
        s.remote = Some(SockAddr::Inet(dest));
        s.phase = Phase::Connecting;
        if nonblock {
            return Err(Errno::EINPROGRESS.into());
        }
        self.state.resume = Resume::Connecting;
        Err(Stop::Block(vec![WaitKey::Writable(s.queues.id)]))
    }

    fn connect_udp(&mut self, sock: &SocketRef, addr: &[u8]) -> SysResult {
        let (domain, v6only) = {
            let s = sock.borrow();
            (s.domain, s.opts.v6only)
        };
        // A datagram socket of IPv6 takes an address of IPv4 as it is.
        let dest = if domain == Domain::Inet6 && family_of(addr) == Some(so::AF_INET) {
            if v6only {
                return Err(Errno::EAFNOSUPPORT);
            }
            let addr = parse_v4(addr)?;
            SocketAddr::new(IpAddr::V6(addr.ip().to_ipv6_mapped()), addr.port())
        } else {
            connect_addr(domain, addr, v6only)?
        };
        let dest = loopback_default(self.ask_connect(sock, dest)?);
        same_family(&sock.borrow(), dest)?;
        let ns = Rc::clone(&sock.borrow().ns);
        let to = canonical(dest).ip();
        let all = ns.address_type(to, None) == crate::inet::fib::BROADCAST;
        if all && !sock.borrow().opts.broadcast {
            return Err(Errno::EACCES);
        }
        let route = if all || to.is_multicast() {
            Route::There(super::sockio::way_to_many(&ns, &sock.borrow(), dest)?.0)
        } else {
            ns.route(to, wish(&sock.borrow(), dest))?
        };
        let source = match route {
            Route::Here(source) | Route::There(source) => source,
            Route::Outside => {
                self.outside(sock, dest)?;
                relay_ip(dest)
            }
        };
        // A socket that turns from one interface to another, as from loopback to the outside,
        // gets the other's address, so its binding is made again; `bind`'s own choice stays.
        let local = sock.borrow().local.as_ref().and_then(SockAddr::inet);
        if local.is_some_and(|local| {
            let ip = canonical(local).ip();
            !ip.is_unspecified() && ip != source
        }) {
            self.release_port(sock);
        }
        self.source_bind(sock, source)?;
        let mut s = sock.borrow_mut();
        s.remote = Some(SockAddr::Inet(dest));
        s.error = None;
        Ok(0)
    }

    /// Binds a socket without ports: one of ICMP messages has a number in place of one.
    fn bind_portless(&mut self, sock: &SocketRef, addr: SocketAddr) -> Result<(), Errno> {
        let (ns, protocol, kind) = {
            let s = sock.borrow();
            (s.ns.ino, s.protocol, s.kind)
        };
        let number = if kind == Kind::Raw {
            0
        } else {
            if sock.borrow().bound {
                return Err(Errno::EINVAL);
            }
            self.net.number(ns, protocol, addr.port())?
        };
        let mut s = sock.borrow_mut();
        s.local = Some(SockAddr::Inet(SocketAddr::new(addr.ip(), number)));
        s.bound = true;
        Ok(())
    }

    fn connect_portless(&mut self, sock: &SocketRef, addr: &[u8]) -> SysResult {
        let domain = sock.borrow().domain;
        let dest = loopback_default(connect_addr(domain, addr, true)?);
        let ns = Rc::clone(&sock.borrow().ns);
        let route = ns.route(dest.ip(), wish(&sock.borrow(), dest))?;
        let source = match route {
            Route::Here(source) | Route::There(source) => source,
            Route::Outside => relay_ip(dest),
        };
        if !sock.borrow().bound {
            self.bind_portless(sock, SocketAddr::new(source, 0))?;
        }
        let mut s = sock.borrow_mut();
        s.remote = Some(SockAddr::Inet(dest));
        s.error = None;
        Ok(0)
    }

    /// The number of a socket of ICMP messages, which has one from when it first sends.
    pub(super) fn message_number(&mut self, sock: &SocketRef) -> Result<u16, Errno> {
        if !sock.borrow().bound {
            let SockAddr::Inet(any) = unbound(sock.borrow().domain) else {
                unreachable!("it is of IP")
            };
            self.bind_portless(sock, any)?;
        }
        let local = sock.borrow().local.as_ref().and_then(SockAddr::inet);
        Ok(local.map_or(0, |local| local.port()))
    }

    /// Whether a UDP socket can send to `dest`, outside the kernel: the host has a way there, and
    /// the socket is not bound to loopback, from where Linux routes nothing out (`EINVAL`).
    pub(super) fn outside(&self, sock: &SocketRef, dest: SocketAddr) -> Result<(), Errno> {
        if !self.host.net_routes(canonical(dest).ip()) {
            return Err(Errno::ENETUNREACH);
        }
        let s = sock.borrow();
        let local = s.local.as_ref().and_then(SockAddr::inet);
        // Before it is connected elsewhere, a source that `bind` did not choose is no source.
        if s.addr_locked && local.is_some_and(|local| canonical(local).ip().is_loopback()) {
            return Err(Errno::EINVAL);
        }
        Ok(())
    }

    /// Resolves a Unix address to the socket bound there.
    pub(super) fn unix_target(
        &self,
        kind: Kind,
        addr: &[u8],
    ) -> Result<(SocketRef, UnixAddr), Errno> {
        let UnixTarget::Named(name) = parse_unix(addr)? else {
            return Err(Errno::EINVAL);
        };
        let inode = match &name {
            UnixAddr::Path(path) => {
                let node = self.resolve_at(DirFd::Cwd, path, Follow::Yes)?;
                let walker = self.walker();
                if !walker.permits(node, MAY_WRITE) {
                    return Err(Errno::EACCES);
                }
                if walker.attr(node).kind != FileType::Socket {
                    return Err(Errno::ECONNREFUSED);
                }
                let Vnode::Inode(id) = node else {
                    return Err(Errno::ECONNREFUSED);
                };
                Some(self.vfs.canon(id))
            }
            UnixAddr::Abstract(_) | UnixAddr::Unnamed => None,
        };
        let ns = self.me().ns.net.ino;
        let target = (self.net)
            .unix(ns, kind, inode, &name)
            .ok_or(Errno::ECONNREFUSED)?;
        Ok((target, name))
    }

    fn connect_unix_dgram(&mut self, sock: &SocketRef, addr: &[u8]) -> SysResult {
        if family_of(addr) == Some(so::AF_UNSPEC) {
            return self.disconnect(sock);
        }
        self.name_to_tell(sock);
        let (target, name) = self.unix_target(Kind::Dgram, addr)?;
        if !Rc::ptr_eq(&target, sock) && target.borrow().kind != Kind::Dgram {
            return Err(Errno::EPROTOTYPE);
        }
        let mut s = sock.borrow_mut();
        s.link = Link::Peer(Rc::downgrade(&target));
        s.remote = Some(SockAddr::Unix(name));
        Ok(0)
    }

    fn connect_unix_stream(&mut self, sock: &SocketRef, addr: &[u8], nonblock: bool) -> CallResult {
        let kind = sock.borrow().kind;
        let (target, name) = self.unix_target(kind, addr)?;
        match &sock.borrow().link {
            Link::Peer(_) => return Err(Errno::EISCONN.into()),
            Link::Listen(_) => return Err(Errno::EINVAL.into()),
            Link::Closed | Link::Pending(_) | Link::Remote(_) => {}
        }
        if Rc::ptr_eq(&target, sock) {
            return Err(Errno::ECONNREFUSED.into());
        }
        let t = target.borrow();
        if t.kind != kind {
            return Err(Errno::EPROTOTYPE.into());
        }
        let Link::Listen(queue) = &t.link else {
            return Err(Errno::ECONNREFUSED.into());
        };
        if t.shutdown & crate::socket::RCV_SHUTDOWN != 0 {
            return Err(Errno::ECONNREFUSED.into());
        }
        if queue.full() {
            if nonblock {
                return Err(Errno::EAGAIN.into());
            }
            return Err(Stop::Block(vec![WaitKey::Writable(t.queues.id)]));
        }
        drop(t);
        self.name_to_tell(sock);
        let server = self.spawn_child(&target.borrow());
        conn::establish(sock, &server, &target, self.woken);
        server.borrow_mut().peer_cred = Some(self.ucred());
        let mut s = sock.borrow_mut();
        s.remote = Some(SockAddr::Unix(name));
        s.phase = Phase::Connected;
        Ok(0)
    }

    pub(super) fn accept4(&mut self, fd: Fd, addr: Option<SizedOut<'_>>, flags: i32) -> CallResult {
        if flags & !(so::SOCK_NONBLOCK | so::SOCK_CLOEXEC).cast_signed() != 0 {
            return Err(Errno::EINVAL.into());
        }
        let (file, sock) = self.socket_of(fd)?;
        if matches!(sock.borrow().kind, Kind::Dgram | Kind::Raw) {
            return Err(Errno::EOPNOTSUPP.into());
        }
        let child = {
            let mut s = sock.borrow_mut();
            let Link::Listen(queue) = &mut s.link else {
                return Err(Errno::EINVAL.into());
            };
            queue.ready.pop_front()
        };
        if let Some(child) = &child {
            child.borrow_mut().unaccepted = false;
        }
        let Some(child) = child else {
            if file.flags.get().has(open::O_NONBLOCK) {
                return Err(Errno::EAGAIN.into());
            }
            self.pin(fd, &file);
            let (key, limit) = {
                let s = sock.borrow();
                (WaitKey::Readable(s.queues.id), s.opts.rcvtimeo)
            };
            return self.socket_wait(Err(Stop::Block(vec![key])), limit, Errno::EAGAIN);
        };
        sock.borrow_mut().queues.wake_writers(self.woken);
        self.admit(&sock);
        if let Some(mut out) = addr {
            let c = child.borrow();
            let v6 = v6(&c);
            let name = c
                .remote
                .clone()
                .unwrap_or(SockAddr::Unix(UnixAddr::Unnamed));
            out.put(&name.encode(v6));
        }
        Ok(self.install_socket(child, flags)?)
    }

    /// Completes TCP connections that waited for room in `listener`'s backlog.
    fn admit(&mut self, listener: &SocketRef) {
        loop {
            let next = {
                let mut l = listener.borrow_mut();
                let Link::Listen(queue) = &mut l.link else {
                    return;
                };
                if queue.full() {
                    return;
                }
                let Some(waiter) = queue.waiting.pop_front() else {
                    return;
                };
                waiter
            };
            if !conn::still_waiting(&next, listener) {
                continue;
            }
            let client = next.upgrade().expect("checked by still_waiting");
            let server = self.spawn_child(&listener.borrow());
            let dest = client.borrow().remote.clone();
            server.borrow_mut().local = dest;
            conn::establish(&client, &server, listener, self.woken);
        }
    }

    pub(super) fn shutdown(&mut self, fd: Fd, how: i32) -> SysResult {
        let (_, sock) = self.socket_of(fd)?;
        let how = match how.cast_unsigned() {
            so::SHUT_RD => crate::socket::RCV_SHUTDOWN,
            so::SHUT_WR => SEND_SHUTDOWN,
            so::SHUT_RDWR => SHUTDOWN_MASK,
            _ => return Err(Errno::EINVAL),
        };
        let domain = sock.borrow().domain;
        if matches!(domain, Domain::Netlink | Domain::Packet) {
            return Err(Errno::EOPNOTSUPP);
        }
        if domain == Domain::Unix {
            return Ok(self.shutdown_unix(&sock, how));
        }
        let link = std::mem::replace(&mut sock.borrow_mut().link, Link::Closed);
        match link {
            Link::Closed => {
                let mut s = sock.borrow_mut();
                s.shutdown |= how;
                s.queues.wake_all(self.woken);
                // One of datagrams that has who it sends to is connected.
                if s.remote.is_some() && s.kind != Kind::Stream {
                    return Ok(0);
                }
                Err(Errno::ENOTCONN)
            }
            Link::Listen(listener) => {
                if how & crate::socket::RCV_SHUTDOWN == 0 {
                    sock.borrow_mut().link = Link::Listen(listener);
                    return Ok(0);
                }
                sock.borrow_mut().link = Link::Listen(listener);
                let orphans = self.stop_listener(&sock);
                for file in orphans {
                    self.sys().release(file);
                }
                Ok(0)
            }
            Link::Pending(pending) => {
                if let Pending::Relay(conn) = pending {
                    self.net.reset(self.host, conn);
                }
                let mut s = sock.borrow_mut();
                s.phase = Phase::Unconnected;
                s.error = Some(Errno::ECONNRESET);
                s.queues.wake_all(self.woken);
                Ok(0)
            }
            Link::Peer(peer) => {
                let kind = sock.borrow().kind;
                let mut s = sock.borrow_mut();
                s.shutdown |= how;
                s.link = Link::Peer(peer.clone());
                s.queues.wake_all(self.woken);
                drop(s);
                if kind == Kind::Stream
                    && how & SEND_SHUTDOWN != 0
                    && let Some(peer) = peer.upgrade()
                {
                    let mut p = if Rc::ptr_eq(&peer, &sock) {
                        sock.borrow_mut()
                    } else {
                        peer.borrow_mut()
                    };
                    conn::end_of_file(&mut p, self.woken);
                    // Both sides are done: nothing of the connection is left.
                    if p.shutdown & SEND_SHUTDOWN != 0 {
                        p.link = Link::Closed;
                        drop(p);
                        sock.borrow_mut().link = Link::Closed;
                    }
                }
                Ok(0)
            }
            Link::Remote(conn) => {
                let mut s = sock.borrow_mut();
                s.shutdown |= how;
                s.link = Link::Remote(conn);
                s.queues.wake_all(self.woken);
                if how & SEND_SHUTDOWN != 0
                    && let Some((_, fin)) = self.net.outgoing(conn)
                {
                    *fin = true;
                    self.net.send_ready(self.host, conn);
                }
                Ok(0)
            }
        }
    }

    /// `shutdown(SHUT_RD)` of a listener: it stops listening and resets what it queued.
    fn stop_listener(&mut self, sock: &SocketRef) -> Vec<Rc<OpenFile>> {
        let link = std::mem::replace(&mut sock.borrow_mut().link, Link::Closed);
        let Link::Listen(listener) = link else {
            return Vec::new();
        };
        conn::stop_listening(sock, self.host);
        let tcp = sock.borrow().tcp();
        for waiter in &listener.waiting {
            if let Some(client) = waiter.upgrade()
                && conn::still_waiting(waiter, sock)
            {
                conn::reset(&mut client.borrow_mut(), self.woken);
            }
        }
        let mut orphans = Vec::new();
        for child in listener.ready {
            let client = child.borrow().peer();
            if let Some(client) = client {
                let mut c = client.borrow_mut();
                if tcp {
                    conn::reset(&mut c, self.woken);
                } else {
                    c.shutdown = SHUTDOWN_MASK;
                    c.error = Some(Errno::ECONNRESET);
                    c.queues.wake_all(self.woken);
                }
            }
            child.borrow_mut().link = Link::Closed;
            orphans.extend(conn::close(&child, self.net, self.host, self.woken));
        }
        let mut s = sock.borrow_mut();
        s.phase = Phase::Unconnected;
        s.queues.wake_all(self.woken);
        orphans
    }

    /// Unix `shutdown`: the peer of a stream or seqpacket socket sees the mirror image.
    fn shutdown_unix(&mut self, sock: &SocketRef, how: u8) -> i64 {
        let mut s = sock.borrow_mut();
        s.shutdown |= how;
        s.queues.wake_all(self.woken);
        let connected = s.kind.connected();
        let peer = s.peer();
        drop(s);
        if connected && let Some(peer) = peer.filter(|peer| !Rc::ptr_eq(peer, sock)) {
            let mut mirror = 0;
            if how & crate::socket::RCV_SHUTDOWN != 0 {
                mirror |= SEND_SHUTDOWN;
            }
            if how & SEND_SHUTDOWN != 0 {
                mirror |= crate::socket::RCV_SHUTDOWN;
            }
            let mut p = peer.borrow_mut();
            p.shutdown |= mirror;
            p.queues.wake_all(self.woken);
        }
        0
    }

    /// `nuriteo_netdevice`: a `SIOCGIF` or `SIOCSIF` request of `ioctl`, which any socket takes.
    pub(super) fn netdevice(
        &mut self,
        fd: Fd,
        request: u32,
        name: &[u8],
        index: u32,
        out: &mut [u8],
    ) -> SysResult {
        let (_, sock) = self.socket_of(fd).map_err(|errno| match errno {
            Errno::ENOTSOCK => Errno::ENOTTY,
            other => other,
        })?;
        let ns = Rc::clone(&sock.borrow().ns);
        let able = self.cred().can_in(&ns.owner, cap::NET_ADMIN);
        let before = self.picture();
        let answer = netif::request(&ns, request, name, index, able)?;
        self.tell_news(before);
        let whole = out.len().min(answer.len()) / netif::IFREQ * netif::IFREQ;
        out[..whole].copy_from_slice(&answer[..whole]);
        Ok(count(whole))
    }

    pub(super) fn getsockname(&mut self, fd: Fd, addr: Option<SizedOut<'_>>) -> SysResult {
        let (_, sock) = self.socket_of(fd)?;
        let mut out = addr.ok_or(Errno::EFAULT)?;
        let s = sock.borrow();
        let mut name = s.local.clone().unwrap_or_else(|| unbound(s.domain));
        if let (Kind::Raw, SockAddr::Inet(name)) = (s.kind, &mut name) {
            // It has no port: Linux shows the protocol there.
            name.set_port(u16::try_from(s.protocol).unwrap_or(0));
        }
        out.put(&name.encode(v6(&s)));
        Ok(0)
    }

    pub(super) fn getpeername(&mut self, fd: Fd, addr: Option<SizedOut<'_>>) -> SysResult {
        let (_, sock) = self.socket_of(fd)?;
        let mut out = addr.ok_or(Errno::EFAULT)?;
        let s = sock.borrow();
        // No port is none, which a socket that was connected to one may have.
        let nowhere = !portless(&s)
            && matches!(&s.remote, Some(SockAddr::Inet(remote)) if remote.port() == 0);
        let connected = match (&s.link, s.kind) {
            _ if nowhere => false,
            (Link::Peer(_) | Link::Remote(_), _) => true,
            (Link::Closed, Kind::Dgram) => s.remote.is_some(),
            (Link::Closed | Link::Listen(_) | Link::Pending(_), _) => false,
        };
        let name = s
            .remote
            .clone()
            .filter(|_| connected)
            .ok_or(Errno::ENOTCONN)?;
        out.put(&name.encode(v6(&s)));
        Ok(0)
    }
}

/// What an IPv6 socket bound to an address of one family cannot reach is the other.
pub(super) fn same_family(s: &Socket, dest: SocketAddr) -> Result<(), Errno> {
    let local = s.local.as_ref().and_then(SockAddr::inet).map(canonical);
    let Some(local) = local.filter(|local| s.addr_locked && !local.ip().is_unspecified()) else {
        return Ok(());
    };
    match (local.is_ipv4(), canonical(dest).is_ipv4()) {
        (false, true) => Err(Errno::ENETUNREACH),
        (true, false) => Err(Errno::EAFNOSUPPORT),
        _ => Ok(()),
    }
}

/// Whether nobody has the address `ip`, which a socket may be bound to all the same.
pub(super) fn for_many(ip: IpAddr) -> bool {
    ip.is_multicast() || ip == IpAddr::V4(Ipv4Addr::BROADCAST)
}

/// What a socket asks of the way to `dest`: an address on a link says which.
pub(super) fn wish(sock: &Socket, dest: SocketAddr) -> Wish {
    let local = sock.local.as_ref().and_then(SockAddr::inet).map(canonical);
    let from = local.map(|local| local.ip());
    let scope = match dest {
        SocketAddr::V6(dest) if dest.scope_id() != 0 => Some(dest.scope_id()),
        _ => None,
    };
    Wish {
        from: from.filter(|ip| !ip.is_unspecified() && !for_many(*ip) && sock.addr_locked),
        mark: sock.opts.mark,
        device: sock.opts.device.or(scope),
    }
}

/// The address `ip` as a socket of `domain` names it: an IPv6 one maps what is IPv4.
pub(super) fn as_named(ip: IpAddr, domain: Domain) -> IpAddr {
    match ip {
        IpAddr::V4(ip) if domain == Domain::Inet6 => IpAddr::V6(ip.to_ipv6_mapped()),
        ip => ip,
    }
}

/// A `sockaddr_nl`, as `netlink_bind` and `netlink_connect` check one.
pub(super) fn netlink_addr(bytes: &[u8]) -> Result<SockAddr, Errno> {
    if bytes.len() < SOCKADDR_NL || family_of(bytes) != Some(so::AF_NETLINK) {
        return Err(Errno::EINVAL);
    }
    let word = |at: usize| u32::from_le_bytes(bytes[at..at + 4].try_into().expect("four bytes"));
    Ok(SockAddr::Netlink {
        port: word(4),
        groups: word(8),
    })
}

/// The name `getsockname` reports before `bind`.
fn unbound(domain: Domain) -> SockAddr {
    match domain {
        Domain::Unix => SockAddr::Unix(UnixAddr::Unnamed),
        Domain::Netlink => SockAddr::Netlink { port: 0, groups: 0 },
        Domain::Packet => SockAddr::Link(LinkAddr::default()),
        Domain::Inet => SockAddr::Inet(SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0)),
        Domain::Inet6 => SockAddr::Inet(SocketAddr::V6(SocketAddrV6::new(
            Ipv6Addr::UNSPECIFIED,
            0,
            0,
            0,
        ))),
    }
}

/// The address `bind` takes, as `inet_bind_sk` and `inet6_bind_sk` check its form: an
/// IPv4-mapped one only on a dual-stack socket.
fn bind_addr(domain: Domain, bytes: &[u8], v6only: bool) -> Result<SocketAddr, Errno> {
    let addr = match domain {
        Domain::Inet => {
            let addr = parse_v4(bytes)?;
            match family_of(bytes) {
                Some(so::AF_INET) => {}
                Some(so::AF_UNSPEC) if addr.ip().is_unspecified() => {}
                _ => return Err(Errno::EAFNOSUPPORT),
            }
            SocketAddr::V4(addr)
        }
        Domain::Inet6 => {
            let addr = parse_v6(bytes)?;
            if family_of(bytes) != Some(so::AF_INET6) {
                return Err(Errno::EAFNOSUPPORT);
            }
            if addr.ip().to_ipv4_mapped().is_some() && v6only {
                return Err(Errno::EINVAL);
            }
            SocketAddr::V6(addr)
        }
        Domain::Unix | Domain::Netlink | Domain::Packet => {
            unreachable!("these sockets bind by name")
        }
    };
    Ok(addr)
}

fn mapped_any(ip: IpAddr) -> bool {
    matches!(ip, IpAddr::V6(v6) if v6.to_ipv4_mapped().is_some_and(|v4| v4.is_unspecified()))
}

/// The destination `connect` takes; an IPv6 socket reaches IPv4 through mapped addresses
/// unless it is `IPV6_V6ONLY`.
fn connect_addr(domain: Domain, bytes: &[u8], v6only: bool) -> Result<SocketAddr, Errno> {
    match domain {
        Domain::Inet => {
            let addr = parse_v4(bytes)?;
            if family_of(bytes) != Some(so::AF_INET) {
                return Err(Errno::EAFNOSUPPORT);
            }
            Ok(SocketAddr::V4(addr))
        }
        Domain::Inet6 => {
            let addr = parse_v6(bytes)?;
            if family_of(bytes) != Some(so::AF_INET6) {
                return Err(Errno::EAFNOSUPPORT);
            }
            if addr.ip().to_ipv4_mapped().is_some() && v6only {
                return Err(Errno::ENETUNREACH);
            }
            Ok(SocketAddr::V6(addr))
        }
        Domain::Unix | Domain::Netlink | Domain::Packet => {
            unreachable!("these sockets connect by name")
        }
    }
}

/// The address a socket sends to `dest`, outside the kernel, from: `eth0`'s.
pub(super) fn relay_ip(dest: SocketAddr) -> IpAddr {
    match canonical(dest).ip() {
        IpAddr::V4(_) => IpAddr::V4(RELAY_V4),
        IpAddr::V6(_) => IpAddr::V6(RELAY_V6),
    }
}

/// Linux connects to the unspecified address as to loopback.
pub(super) fn loopback_default(dest: SocketAddr) -> SocketAddr {
    let ip = match canonical(dest).ip() {
        IpAddr::V4(ip) if ip.is_unspecified() => match dest {
            SocketAddr::V6(_) => IpAddr::V6(Ipv4Addr::LOCALHOST.to_ipv6_mapped()),
            SocketAddr::V4(_) => IpAddr::V4(Ipv4Addr::LOCALHOST),
        },
        IpAddr::V6(ip) if ip.is_unspecified() => IpAddr::V6(Ipv6Addr::LOCALHOST),
        _ => dest.ip(),
    };
    SocketAddr::new(ip, dest.port())
}
