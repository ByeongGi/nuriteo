//! Moving bytes through sockets: `sendto`, `sendmsg`, `recvfrom`, `recvmsg`, and `read` and
//! `write` on a socket, with `SCM_RIGHTS` descriptor passing on Unix sockets.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::rc::Rc;

use super::socket::relay_ip;
use super::{CallResult, Cx, Stop, count};
use crate::abi::{
    Cloexec, Cmsghdr, Errno, Fd, MsgIn, MsgOut, SizedOut, Timespec, open, socket as so,
};
use crate::bpf::hook;
use crate::file::{FdEntry, FileKind, OpenFile};
use crate::socket::addr::{SockAddr, canonical, family_of, parse_v4, parse_v6};
use crate::socket::conn::{self, v6};
use crate::socket::net::{Proto, RELAY_BUFFER};
use crate::socket::netif::{Named, NetNs, Route};
use crate::socket::queue::Record;
use crate::socket::{
    Domain, Kind, Link, MAX_DGRAM_QLEN, RCV_SHUTDOWN, SEND_SHUTDOWN, Socket, SocketRef,
};
use crate::task::Pid;
use crate::task::caps::cap;
use crate::task::ns::NsFile;
use crate::wait::{Resume, WaitKey};

/// `SCM_MAX_FD`: descriptors one message may carry.
const SCM_MAX_FD: usize = 253;
/// The largest UDP payload over IPv4 and over IPv6.
const UDP_MAX_V4: usize = 65_507;
const UDP_MAX_V6: usize = 65_527;

/// Bytes a TCP sender holds back at most: a segment of the loopback's.
const HELD_MAX: usize = 65_483;
/// How long Linux holds them (`TCP_RTO_MIN`, the time of its probe).
const HELD_FOR: Timespec = Timespec {
    tv_sec: 0,
    tv_nsec: 200_000_000,
};

/// `MSG_ERRQUEUE`, which the C library's headers give and the protocol table does not.
const MSG_ERRQUEUE: u32 = 0x2000;

/// What a receive produced besides the bytes it copied.
#[derive(Debug, Default)]
pub(super) struct Received {
    pub(super) ret: i64,
    pub(super) from: Option<SockAddr>,
    pub(super) flags: u32,
    pub(super) fds: Vec<Rc<OpenFile>>,
}

/// `skb->protocol` of what a socket is sent.
pub(crate) fn packet_protocol(to: &Socket) -> u16 {
    const ETH_P_IP: u16 = 0x0800;
    const ETH_P_IPV6: u16 = 0x86dd;
    match to.domain {
        Domain::Unix | Domain::Netlink => 0,
        Domain::Inet => ETH_P_IP,
        Domain::Inet6 => ETH_P_IPV6,
    }
}

/// The header of a UDP datagram of `length` bytes, which a filter sees before them. The sum is
/// of none, which 0 is for.
pub(crate) fn udp_header(from: u16, to: u16, length: usize) -> [u8; 8] {
    let length = u16::try_from(length + 8).unwrap_or(u16::MAX);
    let mut header = [0; 8];
    for (field, value) in header.chunks_exact_mut(2).zip([from, to, length]) {
        field.copy_from_slice(&value.to_be_bytes());
    }
    header
}

impl Cx<'_> {
    /// `write`, `writev`, `sendto`, and `sendmsg` on a socket.
    pub(super) fn sock_send(
        &mut self,
        fd: Fd,
        bufs: &[&[u8]],
        flags: u32,
        dest: Option<&[u8]>,
        control: &[u8],
    ) -> CallResult {
        let (file, sock) = self.socket_of(fd)?;
        let nonblock = file.flags.get().has(open::O_NONBLOCK) || flags & so::MSG_DONTWAIT != 0;
        let tcp = sock.borrow().tcp();
        let fds = if tcp {
            Vec::new()
        } else {
            self.rights(&sock.borrow(), control)?
        };
        let data = bufs.concat();
        let kind = sock.borrow().kind;
        // Urgent data is a stream's.
        if flags & so::MSG_OOB != 0 && kind != Kind::Stream {
            return Err(Errno::EOPNOTSUPP.into());
        }
        let result = match kind {
            Kind::Stream => {
                let late = tcp.then_some(control);
                self.stream_send(&sock, &data, fds, flags, dest, nonblock, late)
            }
            Kind::Seqpacket => self.seqpacket_send(&sock, &data, fds, flags, nonblock),
            Kind::Dgram => self.dgram_send(&sock, &data, fds, dest, nonblock, flags),
        };
        if matches!(result, Err(Stop::Block(_))) {
            self.pin(fd, &file);
        }
        let limit = sock.borrow().opts.sndtimeo;
        match self.socket_wait(result, limit, Errno::EAGAIN) {
            Err(Stop::Fail(Errno::EAGAIN)) if self.written() > 0 => Ok(count(self.written())),
            other => other,
        }
    }

    fn epipe(&mut self, flags: u32) -> Stop {
        if flags & so::MSG_NOSIGNAL == 0 {
            self.raise_sigpipe();
        }
        Errno::EPIPE.into()
    }

    fn written(&self) -> usize {
        match self.state.resume {
            Resume::Written { done } => done,
            Resume::Fresh
            | Resume::Connecting
            | Resume::Asked
            | Resume::Fenced { .. }
            | Resume::Faulted
            | Resume::Submitted { .. } => 0,
        }
    }

    /// A stream send; a TCP socket checks its control messages, `control`, only once the
    /// connection is up, as Linux `tcp_sendmsg_locked` does.
    #[allow(clippy::too_many_arguments)]
    fn stream_send(
        &mut self,
        sock: &SocketRef,
        data: &[u8],
        mut fds: Vec<Rc<OpenFile>>,
        flags: u32,
        dest: Option<&[u8]>,
        nonblock: bool,
        control: Option<&[u8]>,
    ) -> CallResult {
        let tcp = sock.borrow().tcp();
        let mut done = self.written();
        if done == 0 {
            if !tcp && dest.is_some() {
                let connected = matches!(sock.borrow().link, Link::Peer(_));
                return Err(if connected {
                    Errno::EISCONN
                } else {
                    Errno::EOPNOTSUPP
                }
                .into());
            }
            if tcp && let Some(errno) = sock.borrow_mut().take_error() {
                return Err(errno.into());
            }
            if sock.borrow().shutdown & SEND_SHUTDOWN != 0 {
                return Err(self.epipe(flags));
            }
        } else {
            fds.clear();
        }
        let link = match &sock.borrow().link {
            Link::Closed | Link::Listen(_) => None,
            Link::Pending(_) => Some(Err(())),
            Link::Peer(peer) => Some(Ok(peer.upgrade().map(Ok).unwrap_or(Err(None)))),
            Link::Remote(conn) => Some(Ok(Err(Some(*conn)))),
        };
        let target = match link {
            None if tcp => return Err(self.epipe(flags)),
            None => return Err(Errno::ENOTCONN.into()),
            Some(Err(())) if nonblock => return Err(Errno::EAGAIN.into()),
            Some(Err(())) => {
                return Err(Stop::Block(vec![WaitKey::Writable(
                    sock.borrow().queues.id,
                )]));
            }
            Some(Ok(target)) => target,
        };
        if let Some(control) = control {
            self.rights(&sock.borrow(), control)?;
        }
        if data.is_empty() {
            return Ok(0);
        }
        match target {
            Ok(peer) => {
                let mut p = peer.borrow_mut();
                let room = sock.borrow().room(&p);
                let n = room.min(data.len() - done);
                let more = tcp && (flags & so::MSG_MORE != 0 || sock.borrow().opts.cork);
                if more && done + n == data.len() && p.rx.held() + n < HELD_MAX {
                    // More is to come, which goes with this.
                    if p.rx.held() == 0 {
                        let until = crate::time::add(self.host.monotonic(), HELD_FOR);
                        self.net.hold(&peer, until);
                    }
                    p.rx.hold(&data[done..]);
                    return Ok(count(data.len()));
                }
                p.rx.release();
                if n > 0 {
                    let from = if tcp {
                        None
                    } else {
                        sock.borrow().local.clone()
                    };
                    p.rx.push(Record::new(
                        data[done..done + n].to_vec(),
                        from,
                        std::mem::take(&mut fds),
                    ));
                    p.queues.wake_readers(self.woken);
                    done += n;
                }
            }
            Err(Some(conn)) => {
                let Some(relay) = self.net.relays.get_mut(&conn) else {
                    return Err(self.epipe(flags));
                };
                let was_empty = relay.out.is_empty();
                let n = RELAY_BUFFER
                    .saturating_sub(relay.out.len())
                    .min(data.len() - done);
                relay.out.extend_from_slice(&data[done..done + n]);
                done += n;
                if was_empty && n > 0 {
                    self.host.net_send_ready(conn);
                }
            }
            Err(None) => {
                conn::reset(&mut sock.borrow_mut(), self.woken);
                return Ok(count(data.len()));
            }
        }
        if done < data.len() {
            if nonblock {
                return if done > 0 {
                    Ok(count(done))
                } else {
                    Err(Errno::EAGAIN.into())
                };
            }
            self.state.resume = Resume::Written { done };
            return Err(Stop::Block(vec![WaitKey::Writable(
                sock.borrow().queues.id,
            )]));
        }
        Ok(count(done))
    }

    /// What the filter of a socket that is sent `data` lets through of it; `header` is what the
    /// filter sees before it, all of which stays.
    fn filtered(&mut self, to: &SocketRef, header: &[u8], data: &[u8]) -> Option<usize> {
        // `ARPHRD_LOOPBACK`, which every packet here comes by.
        const LOOPBACK: (u32, u32) = (1, 772);
        let (filter, protocol, interface) = {
            let to = to.borrow();
            let inet = matches!(to.domain, Domain::Inet | Domain::Inet6);
            (
                to.filter.clone(),
                packet_protocol(&to),
                inet.then_some(LOOPBACK),
            )
        };
        let Some(filter) = filter else {
            return Some(data.len());
        };
        let packet = [header, data].concat();
        let cpu = self.me().sched.cpu();
        let kept = super::bpf::filtered(self.host, &filter, &packet, protocol, interface, cpu)?;
        Some(kept.saturating_sub(header.len()))
    }

    /// A seqpacket send: one record that must fit whole; Linux ignores a destination.
    fn seqpacket_send(
        &mut self,
        sock: &SocketRef,
        data: &[u8],
        fds: Vec<Rc<OpenFile>>,
        flags: u32,
        nonblock: bool,
    ) -> CallResult {
        if sock.borrow().shutdown & SEND_SHUTDOWN != 0 {
            return Err(self.epipe(flags));
        }
        let peer = match &sock.borrow().link {
            Link::Peer(peer) => peer.upgrade(),
            _ => return Err(Errno::ENOTCONN.into()),
        };
        let Some(peer) = peer else {
            return Err(self.epipe(flags));
        };
        if data.len() + 32 > sock.borrow().opts.sndbuf as usize {
            return Err(Errno::EMSGSIZE.into());
        }
        // What the other side's filter drops was sent all the same.
        let Some(kept) = self.filtered(&peer, &[], data) else {
            return Ok(count(data.len()));
        };
        let mut p = peer.borrow_mut();
        if sock.borrow().room(&p) < data.len() {
            if nonblock {
                return Err(Errno::EAGAIN.into());
            }
            drop(p);
            return Err(Stop::Block(vec![WaitKey::Writable(
                sock.borrow().queues.id,
            )]));
        }
        p.rx.push(Record::new(
            data[..kept].to_vec(),
            sock.borrow().local.clone(),
            fds,
        ));
        p.queues.wake_readers(self.woken);
        Ok(count(data.len()))
    }

    fn dgram_send(
        &mut self,
        sock: &SocketRef,
        data: &[u8],
        fds: Vec<Rc<OpenFile>>,
        dest: Option<&[u8]>,
        nonblock: bool,
        flags: u32,
    ) -> CallResult {
        if sock.borrow().domain == Domain::Unix {
            return self.unix_dgram_send(sock, data, fds, dest, nonblock);
        }
        if sock.borrow().domain == Domain::Netlink {
            return Ok(self.netlink_send(sock, data, dest)?);
        }
        let (domain, v6only) = {
            let s = sock.borrow();
            (s.domain, s.opts.v6only)
        };
        // A datagram that was begun goes where its beginning was to go.
        let (begun_for, begun) = sock.borrow_mut().begun.take().unzip();
        let whole: Vec<u8>;
        let sent = data.len();
        let data = match begun {
            None => data,
            Some(mut begun) => {
                begun.extend_from_slice(data);
                whole = begun;
                &whole
            }
        };
        let dest = match dest {
            _ if let Some(dest) = begun_for => dest,
            Some(bytes) => {
                let dest = udp_dest(domain, bytes, v6only)?;
                let hook = match canonical(dest) {
                    SocketAddr::V4(_) => hook::SENDMSG4,
                    SocketAddr::V6(_) => hook::SENDMSG6,
                };
                self.ask_address(sock, hook, dest)?.0
            }
            None => sock
                .borrow()
                .remote
                .as_ref()
                .and_then(SockAddr::inet)
                .ok_or(Errno::EDESTADDRREQ)?,
        };
        let limit = if domain == Domain::Inet6 {
            UDP_MAX_V6
        } else {
            UDP_MAX_V4
        };
        if data.len() > limit {
            return Err(Errno::EMSGSIZE.into());
        }
        let from = Rc::clone(&sock.borrow().ns);
        // `None` is the namespace of what is outside the kernel.
        let (ns, route_source) = match from.route(canonical(dest).ip())? {
            Route::Outside => {
                self.outside(sock, dest)?;
                (None, relay_ip(dest))
            }
            Route::Here(source) => (Some(from.ino), source),
            Route::There(ns, source) => (Some(ns.ino), source),
        };
        if flags & so::MSG_MORE != 0 {
            sock.borrow_mut().begun = Some((dest, data.to_vec()));
            return Ok(count(sent));
        }
        if !sock.borrow().bound {
            let any = match domain {
                Domain::Inet6 => IpAddr::V6(Ipv6Addr::UNSPECIFIED),
                Domain::Inet | Domain::Unix | Domain::Netlink => IpAddr::V4(Ipv4Addr::UNSPECIFIED),
            };
            let request = crate::socket::net::BindRequest {
                ns: from.ino,
                proto: Proto::Udp,
                addr: SocketAddr::new(any, 0),
                v6only,
                reuseaddr: false,
                reuseport: false,
                uid: sock.borrow().cred.uid,
                ports: self.ephemeral_ports(),
            };
            let port = self.net.bind(sock, request)?;
            let mut s = sock.borrow_mut();
            s.local = Some(SockAddr::Inet(SocketAddr::new(any, port)));
            s.bound = true;
        }
        let from = {
            let s = sock.borrow();
            let local = s
                .local
                .as_ref()
                .and_then(SockAddr::inet)
                .expect("bound above");
            let ip = if local.ip().is_unspecified() {
                route_source
            } else {
                local.ip()
            };
            SocketAddr::new(ip, local.port())
        };
        let Some(ns) = ns else {
            self.host.net_datagram(from.port(), canonical(dest), data);
            return Ok(count(sent));
        };
        let receiver = self.net.find(ns, Proto::Udp, dest, |other| {
            other
                .remote
                .as_ref()
                .and_then(SockAddr::inet)
                .is_none_or(|peer| canonical(peer) == canonical(from))
        });
        match receiver {
            Some(receiver) => {
                let same = Rc::ptr_eq(&receiver, sock);
                let header = udp_header(from.port(), dest.port(), data.len());
                let Some(kept) = self.filtered(&receiver, &header, data) else {
                    return Ok(count(sent));
                };
                let data = &data[..kept];
                let push = |r: &mut Socket, woken: &mut Vec<WaitKey>| {
                    if r.rx.bytes() + data.len() <= r.opts.rcvbuf as usize {
                        r.rx.push(Record::new(
                            data.to_vec(),
                            Some(SockAddr::Inet(from)),
                            Vec::new(),
                        ));
                        r.queues.wake_readers(woken);
                    }
                };
                if same {
                    push(&mut sock.borrow_mut(), self.woken);
                } else {
                    push(&mut receiver.borrow_mut(), self.woken);
                }
            }
            None => {
                let mut s = sock.borrow_mut();
                if s.remote.is_some() {
                    s.error = Some(Errno::ECONNREFUSED);
                    s.queues.wake_all(self.woken);
                }
            }
        }
        Ok(count(sent))
    }

    /// A datagram of a routing socket: the kernel reads the requests in it, and what it
    /// answers is there for the socket to read. Only the kernel, port 0, is there to hear.
    /// What the kernel itself says on a netlink socket.
    pub(super) fn netlink_tell(&mut self, sock: &SocketRef, data: Vec<u8>) {
        let mut s = sock.borrow_mut();
        let kernel = SockAddr::Netlink { port: 0, groups: 0 };
        s.rx.push(Record::new(data, Some(kernel), Vec::new()));
        s.queues.wake_readers(self.woken);
    }

    fn netlink_send(
        &mut self,
        sock: &SocketRef,
        data: &[u8],
        dest: Option<&[u8]>,
    ) -> super::SysResult {
        let dest = match dest {
            Some(bytes) => Some(super::socket::netlink_addr(bytes)?),
            None => sock.borrow().remote.clone(),
        };
        if let Some(SockAddr::Netlink { port, .. }) = dest
            && port != 0
        {
            return Err(Errno::ECONNREFUSED);
        }
        let (ns, port) = {
            let s = sock.borrow();
            let port = match s.local {
                Some(SockAddr::Netlink { port, .. }) => port,
                _ => self.pid.as_u32(),
            };
            (Rc::clone(&s.ns), port)
        };
        let able = self.cred().can_in(&ns.owner, cap::NET_ADMIN);
        let find = |named| self.net_ns(named);
        let answers = crate::socket::netif::answer(&ns, data, port, able, &find);
        let kernel = SockAddr::Netlink { port: 0, groups: 0 };
        for mut answer in answers {
            let Some(kept) = self.filtered(sock, &[], &answer) else {
                continue;
            };
            answer.truncate(kept);
            let record = Record::new(answer, Some(kernel.clone()), Vec::new());
            sock.borrow_mut().rx.push(record);
        }
        let mut s = sock.borrow_mut();
        s.queues.wake_readers(self.woken);
        Ok(count(data.len()))
    }

    /// The network namespace a request of a routing socket names, where the caller may put an
    /// interface.
    fn net_ns(&self, named: Named) -> Result<Rc<NetNs>, Errno> {
        let ns = match named {
            Named::Pid(pid) => {
                let pid = Pid::new(self.pid_in(pid));
                self.tasks.live(pid).ok_or(Errno::ESRCH)?;
                Rc::clone(&self.tasks.spaces_of(pid).net)
            }
            Named::Fd(fd) => match &self.file(Fd::new(fd))?.kind {
                FileKind::Ns(NsFile::Net(ns)) => Rc::clone(ns),
                _ => return Err(Errno::EINVAL),
            },
        };
        if self.cred().can_in(&ns.owner, cap::NET_ADMIN) {
            Ok(ns)
        } else {
            Err(Errno::EPERM)
        }
    }

    fn unix_dgram_send(
        &mut self,
        sock: &SocketRef,
        data: &[u8],
        fds: Vec<Rc<OpenFile>>,
        dest: Option<&[u8]>,
        nonblock: bool,
    ) -> CallResult {
        let target = match dest {
            Some(bytes) => self.unix_dgram_target(bytes)?,
            None => match &sock.borrow().link {
                Link::Peer(peer) => peer.upgrade().ok_or(Errno::ECONNREFUSED)?,
                _ => return Err(Errno::ENOTCONN.into()),
            },
        };
        if data.len() + 32 > sock.borrow().opts.sndbuf as usize {
            return Err(Errno::EMSGSIZE.into());
        }
        let same = Rc::ptr_eq(&target, sock);
        let from = sock.borrow().local.clone();
        let kept = self.filtered(&target, &[], data);
        let mut t = if same {
            sock.borrow_mut()
        } else {
            target.borrow_mut()
        };
        if t.kind != Kind::Dgram {
            return Err(Errno::EPROTOTYPE.into());
        }
        if let Link::Peer(peer) = &t.link
            && !std::ptr::eq(peer.as_ptr(), Rc::as_ptr(sock))
            && peer.strong_count() > 0
        {
            return Err(Errno::EPERM.into());
        }
        if t.shutdown & RCV_SHUTDOWN != 0 {
            return Err(Errno::EPIPE.into());
        }
        if t.rx.messages() > MAX_DGRAM_QLEN {
            if nonblock {
                return Err(Errno::EAGAIN.into());
            }
            return Err(Stop::Block(vec![WaitKey::Writable(t.queues.id)]));
        }
        // What the other side's filter drops was sent all the same.
        let Some(kept) = kept else {
            return Ok(count(data.len()));
        };
        t.rx.push(Record::new(data[..kept].to_vec(), from, fds));
        t.queues.wake_readers(self.woken);
        Ok(count(data.len()))
    }

    fn unix_dgram_target(&self, bytes: &[u8]) -> Result<SocketRef, Errno> {
        if family_of(bytes) != Some(so::AF_UNIX) {
            return Err(Errno::EINVAL);
        }
        let (target, _) = self.unix_target(bytes)?;
        Ok(target)
    }

    /// The descriptors a send's control messages pass, as Linux `__scm_send` and
    /// `__sock_cmsg_send` check them.
    fn rights(&self, sock: &Socket, mut control: &[u8]) -> Result<Vec<Rc<OpenFile>>, Errno> {
        let mut fds = Vec::new();
        while control.len() >= Cmsghdr::SIZE {
            let header = Cmsghdr::decode(control);
            let len = usize::try_from(header.cmsg_len).map_err(|_| Errno::EINVAL)?;
            if len < Cmsghdr::SIZE || len > control.len() {
                return Err(Errno::EINVAL);
            }
            if header.cmsg_level == so::SOL_SOCKET.cast_signed() {
                if sock.domain != Domain::Unix {
                    return Err(Errno::EINVAL);
                }
                let body = &control[Cmsghdr::SIZE..len];
                match header.cmsg_type.cast_unsigned() {
                    so::SCM_RIGHTS => {
                        let words = body.chunks_exact(4);
                        if fds.len() + words.len() > SCM_MAX_FD {
                            return Err(Errno::EINVAL);
                        }
                        for word in words {
                            let raw = i32::from_le_bytes(word.try_into().expect("4 bytes"));
                            let fd = u32::try_from(raw).map_err(|_| Errno::EBADF)?;
                            let file = self.file_raw(Fd::new(fd))?;
                            // It could hold the socket it is sent through.
                            if matches!(file.kind, FileKind::Ring(_)) {
                                return Err(Errno::EINVAL);
                            }
                            fds.push(file);
                        }
                    }
                    so::SCM_CREDENTIALS => self.check_credentials(body)?,
                    _ => return Err(Errno::EINVAL),
                }
            }
            control = &control[len.next_multiple_of(8).min(control.len())..];
        }
        Ok(fds)
    }

    /// `SCM_CREDENTIALS` may only claim the sender's own pid, user, and group.
    fn check_credentials(&self, body: &[u8]) -> Result<(), Errno> {
        if body.len() != crate::abi::Ucred::SIZE {
            return Err(Errno::EINVAL);
        }
        let claimed = crate::abi::Ucred::decode(body);
        let own = self.ucred();
        // Its pid as the sender knows it, which is how it goes to the receiver: one in
        // another PID namespace is not given the number it knows the sender by.
        if claimed.pid.cast_unsigned() != self.pid_out(own.pid)
            || claimed.uid != self.uid_out(own.uid)
            || claimed.gid != self.gid_out(own.gid)
        {
            return Err(Errno::EPERM);
        }
        Ok(())
    }

    /// `read`, `readv`, `recvfrom`, and `recvmsg` on a socket.
    pub(super) fn sock_recv(
        &mut self,
        fd: Fd,
        bufs: &mut [&mut [u8]],
        flags: u32,
    ) -> Result<Received, Stop> {
        let (file, sock) = self.socket_of(fd)?;
        let nonblock = file.flags.get().has(open::O_NONBLOCK) || flags & so::MSG_DONTWAIT != 0;
        // There is no error queue and no urgent data to take.
        if flags & MSG_ERRQUEUE != 0 && sock.borrow().domain != Domain::Unix {
            return Err(Errno::EAGAIN.into());
        }
        let kind = sock.borrow().kind;
        if flags & so::MSG_OOB != 0 {
            if kind == Kind::Stream {
                return Err(Errno::EINVAL.into());
            }
            // A UDP socket pays the flag no attention.
            if sock.borrow().domain == Domain::Unix {
                return Err(Errno::EOPNOTSUPP.into());
            }
        }
        let result = match kind {
            Kind::Stream => self.stream_recv(&sock, bufs, flags, nonblock),
            Kind::Dgram | Kind::Seqpacket => self.message_recv(&sock, bufs, flags, nonblock),
        };
        if matches!(result, Err(Stop::Block(_))) {
            self.pin(fd, &file);
        }
        let limit = sock.borrow().opts.rcvtimeo;
        match self.socket_wait(result, limit, Errno::EAGAIN) {
            Err(Stop::Fail(Errno::EAGAIN)) if self.written() > 0 => Ok(Received {
                ret: count(self.written()),
                ..Received::default()
            }),
            other => other,
        }
    }

    fn stream_recv(
        &mut self,
        sock: &SocketRef,
        bufs: &mut [&mut [u8]],
        flags: u32,
        nonblock: bool,
    ) -> Result<Received, Stop> {
        let (tcp, listening, connected) = {
            let s = sock.borrow();
            (
                s.tcp(),
                s.listening(),
                !matches!(s.link, Link::Closed | Link::Listen(_)),
            )
        };
        if tcp && listening {
            return Err(Errno::ENOTCONN.into());
        }
        if !tcp && !connected && sock.borrow().shutdown == 0 {
            return Err(Errno::EINVAL.into());
        }
        let want: usize = bufs.iter().map(|buf| buf.len()).sum();
        let mut done = self.written();
        if want == 0 {
            return Ok(Received::default());
        }
        let peek = flags & so::MSG_PEEK != 0;
        let mut s = sock.borrow_mut();
        if !s.rx.is_empty() {
            let discard = tcp && flags & so::MSG_TRUNC != 0;
            let taken = s.rx.read_stream(bufs, done, peek, discard);
            done += taken.bytes;
            let carried = !taken.fds.is_empty();
            if !peek {
                self.made_room(&mut s);
            }
            let from = taken.from;
            let waitall = flags & so::MSG_WAITALL != 0 && !nonblock && !peek;
            if waitall
                && done < want
                && !carried
                && s.shutdown & RCV_SHUTDOWN == 0
                && s.error.is_none()
            {
                self.state.resume = Resume::Written { done };
                return Err(Stop::Block(vec![WaitKey::Readable(s.queues.id)]));
            }
            return Ok(Received {
                ret: count(done),
                from,
                flags: 0,
                fds: taken.fds,
            });
        }
        if done > 0 {
            return Ok(Received {
                ret: count(done),
                ..Received::default()
            });
        }
        // tcp_recvmsg checks SOCK_DONE before sk_err.
        if s.fin_received {
            return Ok(Received::default());
        }
        if let Some(errno) = s.take_error() {
            return Err(errno.into());
        }
        if s.shutdown & RCV_SHUTDOWN != 0 {
            return Ok(Received::default());
        }
        if tcp && matches!(s.link, Link::Closed) {
            return Err(Errno::ENOTCONN.into());
        }
        if nonblock {
            return Err(Errno::EAGAIN.into());
        }
        Err(Stop::Block(vec![WaitKey::Readable(s.queues.id)]))
    }

    /// After a read took bytes: the stream writer may send more and a relay may offer more.
    fn made_room(&mut self, s: &mut Socket) {
        match &s.link {
            Link::Peer(peer) => {
                if let Some(peer) = peer.upgrade()
                    && let Ok(mut p) = peer.try_borrow_mut()
                {
                    p.queues.wake_writers(self.woken);
                }
            }
            Link::Remote(conn) if s.relay_blocked => {
                s.relay_blocked = false;
                self.host.net_recv_ready(*conn);
            }
            Link::Remote(_) | Link::Closed | Link::Listen(_) | Link::Pending(_) => {}
        }
        s.queues.wake_writers(self.woken);
    }

    fn message_recv(
        &mut self,
        sock: &SocketRef,
        bufs: &mut [&mut [u8]],
        flags: u32,
        nonblock: bool,
    ) -> Result<Received, Stop> {
        let peek = flags & so::MSG_PEEK != 0;
        let mut s = sock.borrow_mut();
        if s.kind == Kind::Seqpacket && !matches!(s.link, Link::Peer(_)) && s.shutdown == 0 {
            return Err(Errno::ENOTCONN.into());
        }
        if let Some(taken) = s.rx.read_message(bufs, peek) {
            if !peek {
                self.made_room(&mut s);
            }
            let truncated = taken.message > taken.bytes;
            let ret = if flags & so::MSG_TRUNC != 0 {
                taken.message
            } else {
                taken.bytes
            };
            let from = taken.from;
            return Ok(Received {
                ret: count(ret),
                from,
                flags: if truncated { so::MSG_TRUNC } else { 0 },
                fds: taken.fds,
            });
        }
        if let Some(errno) = s.take_error() {
            return Err(errno.into());
        }
        if s.shutdown & RCV_SHUTDOWN != 0 {
            return Ok(Received::default());
        }
        if nonblock {
            return Err(Errno::EAGAIN.into());
        }
        Err(Stop::Block(vec![WaitKey::Readable(s.queues.id)]))
    }

    pub(super) fn recvfrom(
        &mut self,
        fd: Fd,
        buf: &mut [u8],
        flags: u32,
        addr: Option<SizedOut<'_>>,
    ) -> CallResult {
        let received = self.sock_recv(fd, &mut [buf], flags)?;
        let v6 = self.socket_of(fd).map(|(_, sock)| v6(&sock.borrow()))?;
        if let Some(mut out) = addr {
            match &received.from {
                Some(from) => out.put(&from.encode(v6)),
                None => out.set_len(0),
            }
        }
        self.drop_files(received.fds);
        Ok(received.ret)
    }

    pub(super) fn recvmsg(&mut self, fd: Fd, mut msg: MsgOut<'_>, flags: u32) -> CallResult {
        let received = self.sock_recv(fd, &mut msg.iov, flags)?;
        let v6 = self.socket_of(fd).map(|(_, sock)| v6(&sock.borrow()))?;
        let namelen = match (&received.from, msg.name.as_deref_mut()) {
            (Some(from), Some(name)) => {
                let bytes = from.encode(v6);
                let n = bytes.len().min(name.len());
                name[..n].copy_from_slice(&bytes[..n]);
                bytes.len()
            }
            (Some(_) | None, _) => 0,
        };
        let cloexec = flags & so::MSG_CMSG_CLOEXEC != 0;
        let (controllen, truncated) =
            self.put_rights(msg.control.as_deref_mut(), received.fds, cloexec);
        let mut out_flags = received.flags | (flags & so::MSG_CMSG_CLOEXEC);
        if truncated {
            out_flags |= so::MSG_CTRUNC;
        }
        msg.finish(namelen, controllen, out_flags);
        Ok(received.ret)
    }

    /// Installs received descriptors and writes their `SCM_RIGHTS` message into `control`.
    /// Returns the control bytes used and whether descriptors were dropped for lack of room.
    fn put_rights(
        &mut self,
        control: Option<&mut [u8]>,
        fds: Vec<Rc<OpenFile>>,
        cloexec: bool,
    ) -> (usize, bool) {
        if fds.is_empty() {
            return (0, false);
        }
        let Some(control) = control.filter(|control| control.len() >= Cmsghdr::SIZE) else {
            self.drop_files(fds);
            return (0, true);
        };
        let fit = (control.len() - Cmsghdr::SIZE) / 4;
        let mut fds = fds.into_iter();
        let mut installed = Vec::new();
        let limit = self.fd_limit();
        let cloexec = if cloexec {
            Cloexec::Close
        } else {
            Cloexec::Keep
        };
        for file in fds.by_ref().take(fit) {
            let entry = FdEntry { file, cloexec };
            match self.proc_mut().fds.insert_lowest(entry.clone(), 0, limit) {
                Ok(fd) => installed.push(fd.as_u32()),
                Err(_) => {
                    self.sys().release(entry.file);
                    break;
                }
            }
        }
        let rest: Vec<Rc<OpenFile>> = fds.collect();
        let truncated = !rest.is_empty();
        self.drop_files(rest);
        if installed.is_empty() {
            return (0, true);
        }
        let data = installed.len() * 4;
        Cmsghdr {
            cmsg_len: (Cmsghdr::SIZE + data) as u64,
            cmsg_level: so::SOL_SOCKET.cast_signed(),
            cmsg_type: so::SCM_RIGHTS.cast_signed(),
        }
        .encode(control);
        for (slot, fd) in control[Cmsghdr::SIZE..].chunks_exact_mut(4).zip(&installed) {
            slot.copy_from_slice(&fd.to_le_bytes());
        }
        let space = (Cmsghdr::SIZE + data.next_multiple_of(8)).min(control.len());
        (space, truncated)
    }

    /// Releases files a receive could not hand to the caller.
    fn drop_files(&mut self, files: Vec<Rc<OpenFile>>) {
        for file in files {
            self.sys().release(file);
        }
    }

    pub(super) fn sendmsg(&mut self, fd: Fd, msg: &MsgIn<'_>, flags: u32) -> CallResult {
        self.sock_send(fd, &msg.iov, flags, msg.name, msg.control)
    }
}

/// The destination of a UDP `sendto`; IPv4-mapped destinations reach IPv4 from dual-stack
/// sockets.
fn udp_dest(domain: Domain, bytes: &[u8], v6only: bool) -> Result<SocketAddr, Errno> {
    let addr = match domain {
        Domain::Inet => {
            let addr = parse_v4(bytes)?;
            match family_of(bytes) {
                Some(so::AF_INET | so::AF_UNSPEC) => {}
                _ => return Err(Errno::EAFNOSUPPORT),
            }
            SocketAddr::V4(addr)
        }
        Domain::Inet6 => {
            if family_of(bytes) == Some(so::AF_INET) {
                return Err(Errno::EAFNOSUPPORT);
            }
            let addr = parse_v6(bytes)?;
            if addr.ip().to_ipv4_mapped().is_some() && v6only {
                return Err(Errno::ENETUNREACH);
            }
            SocketAddr::V6(addr)
        }
        Domain::Unix | Domain::Netlink => unreachable!("these sockets send by name"),
    };
    if addr.port() == 0 {
        return Err(Errno::EINVAL);
    }
    Ok(addr)
}
