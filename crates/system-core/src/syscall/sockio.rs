//! Moving bytes through sockets: `sendto`, `sendmsg`, `recvfrom`, `recvmsg`, and `read` and
//! `write` on a socket, with `SCM_RIGHTS` descriptor passing on Unix sockets.

use std::collections::BTreeMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::rc::Rc;

use super::socket::{NETLINK_KOBJECT_UEVENT, NETLINK_NETFILTER, NETLINK_ROUTE, relay_ip, wish};
use super::{CallResult, Cx, Stop, count};
use crate::abi::{
    Cloexec, Cmsghdr, Errno, Fd, MsgIn, MsgOut, SizedOut, Timespec, open, socket as so,
};
use crate::bpf::hook;
use crate::file::{FdEntry, FileKind, OpenFile};
use crate::inet::packet::{self, UDP};
use crate::inet::{Sent, portless};
use crate::socket::addr::{SockAddr, canonical, family_of, parse_v4, parse_v6};
use crate::socket::conn::{self, v6};
use crate::socket::net::{Proto, RELAY_BUFFER};
use crate::socket::netif::{NetNs, Route};
use crate::socket::queue::{RECORD, Record};
use crate::socket::room::Share;
use crate::socket::rtnl::{self, Named, Picture};
use crate::socket::{
    Domain, Kind, Link, MAX_DGRAM_QLEN, RCV_SHUTDOWN, SEND_SHUTDOWN, Socket, SocketRef, Told, Ucred,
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
/// The descriptor of who sent a message, for `SO_PASSPIDFD`.
const SCM_PIDFD: u32 = 4;
/// The user and the group a message is of when it is not known who sent it.
const NOBODY: u32 = 65_534;

/// The interfaces of a namespace by number.
type Names = BTreeMap<u32, String>;

/// What could be told of a network namespace at some time.
pub(super) struct Seen {
    ns: Rc<NetNs>,
    picture: Picture,
    names: Names,
}

impl Seen {
    fn of(ns: Rc<NetNs>) -> Self {
        let devices = ns.interfaces().into_iter();
        Self {
            picture: rtnl::picture(&ns),
            names: devices.map(|device| (device.index, device.name)).collect(),
            ns,
        }
    }
}

/// What goes with what is sent through a Unix socket.
#[derive(Debug, Default)]
struct Passed {
    files: Vec<Rc<OpenFile>>,
    /// Who sent it, by the numbers of the kernel.
    by: Option<Ucred>,
    /// The sender said who it is, and is not only known.
    said: bool,
}

impl Passed {
    /// Who a message from `from` to `to` is kept to be of: nobody unless one of them asks, or
    /// could not yet.
    fn kept_by(&self, from: &Socket, to: &Socket) -> Option<Ucred> {
        let asked = from.opts.asks_who() || to.opts.asks_who() || to.unaccepted;
        self.by.filter(|_| self.said || asked)
    }
}

/// What a receive produced besides the bytes it copied.
#[derive(Debug, Default)]
pub(super) struct Received {
    pub(super) ret: i64,
    pub(super) from: Option<SockAddr>,
    pub(super) flags: u32,
    pub(super) fds: Vec<Rc<OpenFile>>,
    pub(super) by: Option<Ucred>,
    /// The control messages besides the descriptors.
    pub(super) told: Vec<Told>,
}

/// `skb->protocol` of what a socket is sent.
pub(crate) fn packet_protocol(to: &Socket) -> u16 {
    const ETH_P_IP: u16 = 0x0800;
    const ETH_P_IPV6: u16 = 0x86dd;
    match to.domain {
        Domain::Unix | Domain::Netlink | Domain::Packet => 0,
        Domain::Inet => ETH_P_IP,
        Domain::Inet6 => ETH_P_IPV6,
    }
}

/// What the filter of the socket `to` lets through of `data`, on processor `cpu`; `header` is
/// what the filter sees before it, all of which stays, and `interface` the index and the type of
/// the one it came by.
pub(crate) fn filtered(
    host: &mut dyn crate::host::Host,
    to: &Socket,
    (header, data): (&[u8], &[u8]),
    interface: Option<(u32, u32)>,
    cpu: u32,
) -> Option<usize> {
    let Some(filter) = &to.filter else {
        return Some(data.len());
    };
    let packet = [header, data].concat();
    let kept = super::bpf::filtered(host, filter, &packet, packet_protocol(to), interface, cpu);
    Some(kept?.saturating_sub(header.len()))
}

/// As [`filtered`], of a frame of `protocol` for a socket that sees what goes over the links.
pub(crate) fn filtered_frame(
    host: &mut dyn crate::host::Host,
    to: &Socket,
    frame: &[u8],
    protocol: u16,
    interface: (u32, u32),
) -> Option<usize> {
    match &to.filter {
        None => Some(frame.len()),
        Some(filter) => super::bpf::filtered(host, filter, frame, protocol, Some(interface), 0),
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

/// Writes control messages after the `used` bytes of those that are there, as many as fit.
fn put_told(msg: &mut MsgOut<'_>, told: &[Told], used: &mut usize, truncated: &mut bool) {
    for (level, kind, value) in told {
        let rest = msg.control.as_deref_mut();
        let rest = rest.and_then(|control| control.get_mut(*used..));
        let length = Cmsghdr::SIZE + value.len();
        let Some(rest) = rest.filter(|rest| rest.len() >= length) else {
            *truncated = true;
            break;
        };
        Cmsghdr {
            cmsg_len: length as u64,
            cmsg_level: level.cast_signed(),
            cmsg_type: kind.cast_signed(),
        }
        .encode(rest);
        rest[Cmsghdr::SIZE..length].copy_from_slice(value);
        *used += length.next_multiple_of(8).min(rest.len());
    }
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
            Passed::default()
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
            Kind::Dgram | Kind::Raw => self.dgram_send(&sock, &data, fds, dest, nonblock, flags),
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

    pub(super) fn written(&self) -> usize {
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
        mut fds: Passed,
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
            fds.files.clear();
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
                    let files = std::mem::take(&mut fds.files);
                    let mut record = Record::new(data[done..done + n].to_vec(), from, files);
                    record.by = fds.kept_by(&sock.borrow(), &p);
                    p.rx.push(record);
                    p.queues.wake_readers(self.woken);
                    done += n;
                }
            }
            Err(Some(conn)) => {
                let Some((out, _)) = self.net.outgoing(conn) else {
                    return Err(self.epipe(flags));
                };
                let was_empty = out.is_empty();
                let n = RELAY_BUFFER
                    .saturating_sub(out.len())
                    .min(data.len() - done);
                out.extend_from_slice(&data[done..done + n]);
                done += n;
                if (was_empty || conn.here()) && n > 0 {
                    self.net.send_ready(self.host, conn);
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
        // `ARPHRD_LOOPBACK`: what comes this way goes by no other.
        const LOOPBACK: (u32, u32) = (1, 772);
        let cpu = self.me().sched.cpu();
        let to = to.borrow();
        let inet = matches!(to.domain, Domain::Inet | Domain::Inet6);
        let interface = inet.then_some(LOOPBACK);
        filtered(self.host, &to, (header, data), interface, cpu)
    }

    /// A seqpacket send: one record that must fit whole; Linux ignores a destination.
    fn seqpacket_send(
        &mut self,
        sock: &SocketRef,
        data: &[u8],
        fds: Passed,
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
        let from = sock.borrow().local.clone();
        let by = fds.kept_by(&sock.borrow(), &p);
        let mut record = Record::new(data[..kept].to_vec(), from, fds.files);
        record.by = by;
        p.rx.push(record);
        p.queues.wake_readers(self.woken);
        Ok(count(data.len()))
    }

    fn dgram_send(
        &mut self,
        sock: &SocketRef,
        data: &[u8],
        fds: Passed,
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
        if sock.borrow().domain == Domain::Packet {
            return Ok(self.link_send(sock, data, dest)?);
        }
        if portless(&sock.borrow()) {
            return Ok(self.portless_send(sock, data, dest)?);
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
        let to = canonical(dest);
        let ns = Rc::clone(&sock.borrow().ns);
        let all = ns.address_type(to.ip(), None) == crate::inet::fib::BROADCAST;
        if all && !sock.borrow().opts.broadcast {
            return Err(Errno::EACCES.into());
        }
        let route = ns.route(to.ip(), wish(&sock.borrow(), dest))?;
        let route_source = match route {
            Route::Outside => {
                self.outside(sock, dest)?;
                relay_ip(dest)
            }
            Route::Here(source) | Route::There(source) => source,
        };
        if flags & so::MSG_MORE != 0 {
            sock.borrow_mut().begun = Some((dest, data.to_vec()));
            return Ok(count(sent));
        }
        if !sock.borrow().bound {
            let any = match domain {
                Domain::Inet6 => IpAddr::V6(Ipv6Addr::UNSPECIFIED),
                Domain::Inet | Domain::Unix | Domain::Netlink | Domain::Packet => {
                    IpAddr::V4(Ipv4Addr::UNSPECIFIED)
                }
            };
            let request = crate::socket::net::BindRequest {
                ns: ns.ino,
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
        let here = matches!(route, Route::Here(_));
        let mut of = Sent::of(&sock.borrow(), Some(canonical(from).ip()), to.ip(), UDP);
        of.device = wish(&sock.borrow(), dest).device;
        // What the rules let go as it is needs no packets.
        let plain = !matches!(route, Route::There(_))
            && self.stack().plain(&ns, &of, (canonical(from), to), here);
        if !plain {
            let body = packet::udp(from.port(), to.port(), data);
            self.stack().send(&ns, &of, &body)?;
            return Ok(count(sent));
        }
        if !here {
            self.host.net_datagram(from.port(), to, data);
            return Ok(count(sent));
        }
        let receiver = self.net.find(ns.ino, Proto::Udp, dest, |other| {
            other
                .remote
                .as_ref()
                .and_then(SockAddr::inet)
                .is_none_or(|peer| canonical(peer) == canonical(from))
        });
        let (ttl, tos) = (of.ttl, of.tos);
        let now = self.host.now();
        match receiver {
            Some(receiver) => {
                let same = Rc::ptr_eq(&receiver, sock);
                let header = udp_header(from.port(), dest.port(), data.len());
                let Some(kept) = self.filtered(&receiver, &header, data) else {
                    return Ok(count(sent));
                };
                let data = &data[..kept];
                let push = |r: &mut Socket, woken: &mut Vec<WaitKey>| {
                    let from = Some(SockAddr::Inet(from));
                    let mut record = Record::new(data.to_vec(), from, Vec::new());
                    record.told = r.told_of(to.ip(), 1, ttl, tos, now);
                    r.take_record(record, woken);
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

    /// Sends a message of ICMP, which can only ask for an echo, or a packet of a raw socket.
    fn portless_send(
        &mut self,
        sock: &SocketRef,
        data: &[u8],
        dest: Option<&[u8]>,
    ) -> super::SysResult {
        let (domain, kind, protocol) = {
            let s = sock.borrow();
            (s.domain, s.kind, s.protocol)
        };
        let dest = match dest {
            Some(bytes) if domain == Domain::Inet6 => {
                if family_of(bytes) != Some(so::AF_INET6) {
                    return Err(Errno::EAFNOSUPPORT);
                }
                SocketAddr::V6(parse_v6(bytes)?)
            }
            Some(bytes) => {
                if family_of(bytes) != Some(so::AF_INET) {
                    return Err(Errno::EAFNOSUPPORT);
                }
                SocketAddr::V4(parse_v4(bytes)?)
            }
            None => (sock.borrow().remote.as_ref().and_then(SockAddr::inet))
                .ok_or(Errno::EDESTADDRREQ)?,
        };
        let proto = u8::try_from(protocol).map_err(|_| Errno::EINVAL)?;
        let ns = Rc::clone(&sock.borrow().ns);
        let to = match dest.ip() {
            IpAddr::V4(ip) if ip.is_unspecified() => IpAddr::V4(Ipv4Addr::LOCALHOST),
            IpAddr::V6(ip) if ip.is_unspecified() => IpAddr::V6(Ipv6Addr::LOCALHOST),
            ip => ip,
        };
        let all = ns.address_type(to, None) == crate::inet::fib::BROADCAST;
        if all && !sock.borrow().opts.broadcast {
            return Err(Errno::EACCES);
        }
        if data.len() > UDP_MAX_V4 {
            return Err(Errno::EMSGSIZE);
        }
        let mut body = data.to_vec();
        if kind == Kind::Dgram {
            if data.len() < 8 {
                return Err(Errno::EINVAL);
            }
            if packet::echo(proto, data[0]) != Some(true) || data[1] != 0 {
                return Err(Errno::EINVAL);
            }
            let number = self.message_number(sock)?;
            body[4..6].copy_from_slice(&number.to_be_bytes());
        }
        let asked = wish(&sock.borrow(), dest);
        let local = sock.borrow().local.as_ref().and_then(SockAddr::inet);
        let from = local
            .map(|local| local.ip())
            .filter(|ip| !ip.is_unspecified());
        let mut sent = Sent::of(&sock.borrow(), from, to, proto);
        sent.device = asked.device;
        if kind == Kind::Raw && sock.borrow().opts.whole && domain == Domain::Inet {
            let length = u16::try_from(body.len()).map_err(|_| Errno::EMSGSIZE)?;
            if body.len() < packet::V4 || body[0] >> 4 != 4 {
                return Err(Errno::EINVAL);
            }
            // The kernel fills in what it knows better.
            body[2..4].copy_from_slice(&length.to_be_bytes());
            if body[12..16] == [0; 4] {
                let source = match ns.route(to, asked)? {
                    Route::Here(source) | Route::There(source) => source,
                    Route::Outside => relay_ip(dest),
                };
                if let IpAddr::V4(source) = source {
                    body[12..16].copy_from_slice(&source.octets());
                }
            }
            packet::seal_header(&mut body);
            self.stack().send_raw(&ns, &sent, body)?;
        } else {
            self.stack().send(&ns, &sent, &body)?;
        }
        Ok(count(data.len()))
    }

    /// What the kernel itself says on a netlink socket, if there is room for it.
    pub(super) fn netlink_tell(&mut self, sock: &SocketRef, data: Vec<u8>) {
        if sock.borrow().roomy() {
            self.netlink_answer(sock, data, None);
        } else {
            self.netlink_lost(sock);
        }
    }

    fn netlink_answer(&mut self, sock: &SocketRef, mut data: Vec<u8>, share: Option<Share>) {
        let Some(kept) = self.filtered(sock, &[], &data) else {
            return;
        };
        data.truncate(kept);
        let mut s = sock.borrow_mut();
        // To a group of devices' events a message comes from the group, and is looked at only if
        // it is the kernel's.
        let groups = u32::from(s.protocol == NETLINK_KOBJECT_UEVENT);
        let kernel = SockAddr::Netlink { port: 0, groups };
        let mut record = Record::new(data, Some(kernel), Vec::new());
        record.by = Some(Ucred {
            pid: 0,
            uid: 0,
            gid: 0,
        });
        record.share = share;
        s.rx.push(record);
        s.queues.wake_readers(self.woken);
    }

    /// Something said to a netlink socket found no room: its reader is told that it missed some.
    fn netlink_lost(&mut self, sock: &SocketRef) {
        let mut s = sock.borrow_mut();
        s.error = Some(Errno::ENOBUFS);
        s.queues.wake_readers(self.woken);
    }

    /// What could be told of every namespace somebody hears the news of.
    pub(super) fn picture(&self) -> Vec<Seen> {
        let mut all: Vec<Seen> = Vec::new();
        for protocol in [NETLINK_ROUTE, NETLINK_KOBJECT_UEVENT] {
            for sock in self.net.listening_netlinks(protocol) {
                let ns = Rc::clone(&sock.borrow().ns);
                if all.iter().all(|seen| seen.ns.ino != ns.ino) {
                    all.push(Seen::of(ns));
                }
            }
        }
        all
    }

    /// Tells the sockets that listen what changed since `before`.
    pub(super) fn tell_news(&mut self, before: Vec<Seen>) {
        for before in before {
            let after = Seen::of(Rc::clone(&before.ns));
            for (group, message) in rtnl::news(&before.picture, &after.picture) {
                self.netlink_group(NETLINK_ROUTE, &after.ns, 1 << (group - 1), &message);
            }
            for event in self.device_events(&before.names, &after.names) {
                self.netlink_group(NETLINK_KOBJECT_UEVENT, &after.ns, 1, &event);
            }
        }
    }

    /// What the kernel says to the sockets of a namespace that are in the group with the bit
    /// `group`.
    fn netlink_group(&mut self, protocol: u32, ns: &NetNs, group: u32, message: &[u8]) {
        for sock in self.net.listening_netlinks(protocol) {
            let hears = {
                let s = sock.borrow();
                s.ns.ino == ns.ino
                    && matches!(s.local, Some(SockAddr::Netlink { groups, .. }) if groups & group != 0)
            };
            if hears {
                self.netlink_tell(&sock, message.to_vec());
            }
        }
    }

    /// The events of devices by which programs hear of interfaces that came, went, or have
    /// another name.
    fn device_events(&mut self, before: &Names, after: &Names) -> Vec<Vec<u8>> {
        let at = |name: &str| format!("/devices/virtual/net/{name}");
        let mut all = Vec::new();
        let mut event = |action: &str, index: u32, name: &str, old: Option<&str>| {
            self.net.events += 1;
            let place = at(name);
            let mut lines = vec![
                format!("{action}@{place}"),
                format!("ACTION={action}"),
                format!("DEVPATH={place}"),
                "SUBSYSTEM=net".to_owned(),
            ];
            lines.extend(old.map(|old| format!("DEVPATH_OLD={}", at(old))));
            lines.push(format!("INTERFACE={name}"));
            lines.push(format!("IFINDEX={index}"));
            lines.push(format!("SEQNUM={}", self.net.events));
            all.push(lines.join("\0").into_bytes());
            all.last_mut().expect("just put there").push(0);
        };
        for (index, name) in before {
            if !after.contains_key(index) {
                event("remove", *index, name, None);
            }
        }
        for (index, name) in after {
            match before.get(index) {
                None => event("add", *index, name, None),
                Some(was) if was != name => event("move", *index, name, Some(was)),
                Some(_) => {}
            }
        }
        all
    }

    /// What a program says to the others that listen for the events of devices, as udev does
    /// when it has dealt with one.
    fn device_event_send(
        &mut self,
        sock: &SocketRef,
        data: &[u8],
        dest: Option<SockAddr>,
    ) -> super::SysResult {
        let ns = Rc::clone(&sock.borrow().ns);
        if !self.cred().can_in(&ns.owner, cap::NET_ADMIN) {
            return Err(Errno::EPERM);
        }
        let Some(SockAddr::Netlink { port: to, groups }) = dest else {
            return Ok(count(data.len()));
        };
        let port = match sock.borrow().local {
            Some(SockAddr::Netlink { port, .. }) => port,
            _ => 0,
        };
        let mut heard = false;
        for other in self.net.listening_netlinks(NETLINK_KOBJECT_UEVENT) {
            let (own, theirs) = match other.borrow().local {
                Some(SockAddr::Netlink { port, groups }) => (port, groups),
                _ => continue,
            };
            let wanted = own == to && to != 0 || theirs & groups != 0;
            if Rc::ptr_eq(&other, sock) || other.borrow().ns.ino != ns.ino || !wanted {
                continue;
            }
            heard = true;
            let Some(kept) = self.filtered(&other, &[], data) else {
                continue;
            };
            let from = Some(SockAddr::Netlink { port, groups });
            let mut record = Record::new(data[..kept].to_vec(), from, Vec::new());
            record.by = Some(self.sender());
            other.borrow_mut().take_record(record, self.woken);
        }
        if to != 0 && !heard {
            return Err(Errno::ECONNREFUSED);
        }
        Ok(count(data.len()))
    }

    /// A datagram of a netlink socket: the kernel reads the requests in it, and what it
    /// answers is there for the socket to read. Only the kernel, port 0, is there to hear.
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
        if sock.borrow().protocol == NETLINK_KOBJECT_UEVENT {
            return self.device_event_send(sock, data, dest);
        }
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
        let protocol = sock.borrow().protocol;
        let answers = if protocol == NETLINK_NETFILTER {
            let now = self.host.monotonic();
            crate::inet::nfnl::answer(&ns, data, port, able, now)
        } else {
            let before = self.picture();
            let up = |ns: &NetNs| -> Vec<u32> {
                let up = ns.interfaces().into_iter().filter(|device| device.up);
                up.map(|device| device.index).collect()
            };
            let were = up(&ns);
            let find = |named| self.net_ns(named);
            let tuns = Self::tuns_of(&ns);
            let strict = sock.borrow().strict;
            let by = rtnl::Sender { able, strict };
            let answers = rtnl::answer(&ns, data, port, by, &find);
            for index in up(&ns).into_iter().filter(|index| !were.contains(index)) {
                self.stack().announce(&ns, index);
            }
            self.tuns_gone(tuns);
            self.tell_news(before);
            answers
        };
        if !sock.borrow().roomy() {
            self.netlink_lost(sock);
            return Ok(count(data.len()));
        }
        // Linux makes the rest of a long answer as what there is of it is read. Here one that
        // began is there whole, and what the socket has no room for is of what all have.
        for answer in answers.all {
            let share = if sock.borrow().roomy() {
                None
            } else {
                let share = ns.rooms.answers.take(answer.len() + RECORD);
                if share.is_none() {
                    self.netlink_lost(sock);
                    return Ok(count(data.len()));
                }
                share
            };
            self.netlink_answer(sock, answer, share);
        }
        if answers.lost {
            self.netlink_lost(sock);
        }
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
        fds: Passed,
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
        let by = if same {
            fds.kept_by(&t, &t)
        } else {
            fds.kept_by(&sock.borrow(), &t)
        };
        let mut record = Record::new(data[..kept].to_vec(), from, fds.files);
        record.by = by;
        t.rx.push(record);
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

    /// What a send's control messages pass, as Linux `__scm_send` and
    /// `__sock_cmsg_send` check them.
    fn rights(&self, sock: &Socket, mut control: &[u8]) -> Result<Passed, Errno> {
        let mut fds = Vec::new();
        let mut by = (sock.domain == Domain::Unix).then(|| self.sender());
        let mut said = false;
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
                    so::SCM_CREDENTIALS => {
                        by = Some(self.claimed(body)?);
                        said = true;
                    }
                    _ => return Err(Errno::EINVAL),
                }
            }
            control = &control[len.next_multiple_of(8).min(control.len())..];
        }
        Ok(Passed {
            files: fds,
            by,
            said,
        })
    }

    /// Who a sender says it is by `SCM_CREDENTIALS`: itself, with any of the ids it has, or
    /// with the capability for it somebody else.
    fn claimed(&self, body: &[u8]) -> Result<Ucred, Errno> {
        if body.len() != crate::abi::Ucred::SIZE {
            return Err(Errno::EINVAL);
        }
        let claimed = crate::abi::Ucred::decode(body);
        let cred = self.cred();
        // Its pid as the sender knows it, and so it goes to the receiver as that knows it.
        let pid = self.pid_in(claimed.pid.cast_unsigned());
        let (uid, gid) = (Some(claimed.uid), Some(claimed.gid));
        let (Ok(Some(uid)), Ok(Some(gid))) = (self.uid_in(uid), self.gid_in(gid)) else {
            return Err(Errno::EINVAL);
        };
        let own = pid == self.pid.as_u32();
        if !own && !cred.can_in(&self.proc().pid_ns.owner, cap::SYS_ADMIN) {
            return Err(Errno::EPERM);
        }
        if !([cred.uid, cred.ruid, cred.suid].contains(&uid) || cred.can(cap::SETUID))
            || !([cred.gid, cred.rgid, cred.sgid].contains(&gid) || cred.can(cap::SETGID))
        {
            return Err(Errno::EPERM);
        }
        if !own && self.tasks.get(Pid::new(pid)).is_none() {
            return Err(Errno::ESRCH);
        }
        Ok(Ucred { pid, uid, gid })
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
        if flags & MSG_ERRQUEUE != 0 && sock.borrow().domain != Domain::Unix {
            let mut s = sock.borrow_mut();
            let taken = s.failures.read_message(bufs, false).ok_or(Errno::EAGAIN)?;
            if s.failures.is_empty() {
                s.error = None;
            }
            let cut = if taken.message > taken.bytes {
                so::MSG_TRUNC
            } else {
                0
            };
            return Ok(Received {
                ret: count(taken.bytes),
                from: taken.from,
                flags: MSG_ERRQUEUE | cut,
                fds: Vec::new(),
                by: None,
                told: taken.told,
            });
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
            Kind::Dgram | Kind::Seqpacket | Kind::Raw => {
                self.message_recv(&sock, bufs, flags, nonblock)
            }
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
            let taken = {
                let apart = s.opts.asks_who();
                s.rx.read_stream(bufs, done, peek, discard, apart)
            };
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
                by: taken.by,
                told: Vec::new(),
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
            Link::Remote(conn) if s.relay_blocked || conn.here() => {
                s.relay_blocked = false;
                self.net.recv_ready(self.host, *conn);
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
                by: taken.by,
                told: taken.told,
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
        let unix = self.socket_of(fd)?.1.borrow().domain == Domain::Unix;
        let taken = received.by.is_some() || unix && received.ret > 0;
        let opts = self.socket_of(fd)?.1.borrow().opts;
        let (mut controllen, mut truncated) = (0, false);
        let mut first = Vec::new();
        if opts.passcred && taken {
            first.push((
                so::SOL_SOCKET,
                so::SCM_CREDENTIALS,
                self.introduced(received.by),
            ));
        }
        put_told(&mut msg, &first, &mut controllen, &mut truncated);
        let rest = msg.control.as_deref_mut();
        let rest = rest.and_then(|control| control.get_mut(controllen..));
        let (used, cut) = self.put_rights(rest, received.fds, cloexec);
        controllen += used;
        truncated |= cut;
        // A descriptor nobody would be told of is not made.
        let room = msg.control.as_deref().map_or(0, <[u8]>::len) - controllen;
        if opts.passpidfd
            && let Some(by) = received.by
        {
            if room < Cmsghdr::SIZE + 4 {
                truncated = true;
            } else {
                let made = self.pidfd_open(by.pid.cast_signed(), 0);
                let made = made.map_or_else(|errno| -i64::from(errno.as_raw()), i64::from);
                let made = i32::try_from(made).expect("a descriptor");
                let told = (so::SOL_SOCKET, SCM_PIDFD, made.to_le_bytes().to_vec());
                put_told(&mut msg, &[told], &mut controllen, &mut truncated);
            }
        }
        put_told(&mut msg, &received.told, &mut controllen, &mut truncated);
        let mut out_flags = received.flags | (flags & so::MSG_CMSG_CLOEXEC);
        if truncated {
            out_flags |= so::MSG_CTRUNC;
        }
        msg.finish(namelen, controllen, out_flags);
        Ok(received.ret)
    }

    /// Who sent a message, as the receiver knows them.
    fn introduced(&self, by: Option<Ucred>) -> Vec<u8> {
        let by = by.unwrap_or(Ucred {
            pid: 0,
            uid: NOBODY,
            gid: NOBODY,
        });
        let mut bytes = vec![0; crate::abi::Ucred::SIZE];
        crate::abi::Ucred {
            pid: self.pid_out(by.pid).cast_signed(),
            uid: self.uid_out(by.uid),
            gid: self.gid_out(by.gid),
        }
        .encode(&mut bytes);
        bytes
    }

    /// Who a message is from when its sender does not say: itself, by its real ids.
    fn sender(&self) -> Ucred {
        let cred = self.cred();
        Ucred {
            uid: cred.ruid,
            gid: cred.rgid,
            ..self.ucred()
        }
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
        Domain::Unix | Domain::Netlink | Domain::Packet => {
            unreachable!("these sockets send by name")
        }
    };
    if addr.port() == 0 {
        return Err(Errno::EINVAL);
    }
    Ok(addr)
}
