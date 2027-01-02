//! `setsockopt` and `getsockopt`: the options libuv and Node set, stored and read back with
//! Linux's sizes and limits.

use std::net::{IpAddr, Ipv4Addr};
use std::rc::Rc;

use super::{Cx, SysResult};
use crate::abi::{Errno, Fd, Linger, SizedOut, Timespec, Ucred, socket as so};
use crate::bpf::classic::Classic;
use crate::socket::addr::{SockAddr, canonical, parse_v4, parse_v6};
use crate::socket::filter::Reader;
use crate::socket::link;
use crate::socket::netif::{NetNs, RELAY_INDEX};
use crate::socket::{
    Domain, IP_PKTINFO, IP_RECVERR, IPV6_RECVERR, IPV6_TCLASS, Kind, Link, MAX_BUF, Phase,
    SO_TIMESTAMP, Socket, SocketRef,
};
use crate::task::caps::cap;

/// Linux `SOCK_MIN_RCVBUF` and `SOCK_MIN_SNDBUF` on arm64.
const MIN_RCVBUF: u32 = 2304;
const MIN_SNDBUF: u32 = 4608;
/// The maximum segment size a TCP socket reports before and after connecting on loopback.
const MSS_UNCONNECTED: i32 = 536;
const MSS_LOOPBACK: i32 = 65_483;
/// The uid and gid `SO_PEERCRED` reports for a socket without a peer.
const NO_ID: u32 = u32::MAX;

const SO_BINDTODEVICE: u32 = 25;
const SO_ATTACH_FILTER: u32 = 26;
const SO_PASSSEC: u32 = 34;
const SO_PASSPIDFD: u32 = 76;
const SO_MARK: u32 = 36;
const IP_HDRINCL: u32 = 3;
const IP_RETOPTS: u32 = 7;
const IP_RECVTTL: u32 = 12;
const IP_RECVTOS: u32 = 13;
const IPV6_UNICAST_HOPS: u32 = 16;
const IPV6_RECVPKTINFO: u32 = 49;
const IPV6_RECVHOPLIMIT: u32 = 51;
const IPV6_RECVTCLASS: u32 = 66;
/// The levels of a raw socket of ICMP and of ICMPv6, and the option both have.
const SOL_RAW: i32 = 255;
const SOL_ICMPV6: i32 = 58;
const ICMP_FILTER: u32 = 1;
const IPV6_CHECKSUM: u32 = 7;
const SOL_NETLINK: i32 = 270;
const NETLINK_ADD_MEMBERSHIP: u32 = 1;
const NETLINK_DROP_MEMBERSHIP: u32 = 2;
const TCP_INFO: u32 = 11;
const NETLINK_EXT_ACK: u32 = 11;
const NETLINK_GET_STRICT_CHK: u32 = 12;

/// Option levels as `setsockopt` and `getsockopt` route them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Level {
    Socket,
    Tcp,
    Ip,
    Ipv6,
    Other,
}

fn level(raw: i32) -> Level {
    match raw.cast_unsigned() {
        so::SOL_SOCKET => Level::Socket,
        so::IPPROTO_TCP => Level::Tcp,
        so::IPPROTO_IP => Level::Ip,
        so::IPPROTO_IPV6 => Level::Ipv6,
        _ => Level::Other,
    }
}

/// Whether a protocol-level option applies: Unix sockets have no protocol options, and each
/// level belongs to its family and type. A level that does not fit falls through to the IP
/// layer, whose `setsockopt` says `ENOPROTOOPT` and whose IPv4 `getsockopt` says
/// `EOPNOTSUPP`.
fn protocol_level(sock: &Socket, level: Level, get: bool) -> Result<(), Errno> {
    if matches!(sock.domain, Domain::Unix | Domain::Netlink | Domain::Packet) {
        return Err(Errno::EOPNOTSUPP);
    }
    let fits = match level {
        Level::Tcp => sock.kind == Kind::Stream,
        Level::Ip => true,
        Level::Ipv6 => sock.domain == Domain::Inet6,
        Level::Socket | Level::Other => false,
    };
    match (fits, get && sock.domain == Domain::Inet) {
        (true, _) => Ok(()),
        (false, true) => Err(Errno::EOPNOTSUPP),
        (false, false) => Err(Errno::ENOPROTOOPT),
    }
}

fn int(value: &[u8]) -> Result<i32, Errno> {
    value
        .get(..4)
        .map(|bytes| i32::from_le_bytes(bytes.try_into().expect("4 bytes")))
        .ok_or(Errno::EINVAL)
}

/// Gives a socket the filter that is asked of each message that comes for it.
fn attach(sock: &mut Socket, filter: Reader) -> SysResult {
    if sock.filter_locked {
        return Err(Errno::EPERM);
    }
    // A connection is bytes here and no packets: what a filter would say of them could not be
    // done.
    if sock.tcp() {
        return Err(Errno::EOPNOTSUPP);
    }
    sock.filter = Some(filter);
    Ok(0)
}

impl Cx<'_> {
    /// `SO_ATTACH_FILTER`, of which `value` is the program itself, `SO_ATTACH_BPF`,
    /// `SO_DETACH_BPF`, which is `SO_DETACH_FILTER`, and `SO_LOCK_FILTER`.
    fn change_filter(&self, sock: &SocketRef, name: u32, value: &[u8]) -> SysResult {
        if name == SO_ATTACH_FILTER {
            let filter = Reader::Classic(Rc::new(Classic::new(value)?));
            return attach(&mut sock.borrow_mut(), filter);
        }
        let value = int(value)?;
        let mut s = sock.borrow_mut();
        let locked = s.filter_locked;
        match name {
            so::SO_LOCK_FILTER if locked && value == 0 => return Err(Errno::EPERM),
            so::SO_LOCK_FILTER => s.filter_locked = value != 0,
            so::SO_DETACH_FILTER if locked => return Err(Errno::EPERM),
            so::SO_DETACH_FILTER => {
                s.filter.take().ok_or(Errno::ENOENT)?;
            }
            _ => {
                let program = self.program_of(value.cast_unsigned())?;
                if program.about.kind != crate::bpf::Kind::SocketFilter {
                    return Err(Errno::EINVAL);
                }
                return attach(&mut s, Reader::Extended(program));
            }
        }
        Ok(0)
    }

    pub(super) fn setsockopt(
        &mut self,
        fd: Fd,
        level_raw: i32,
        name: i32,
        value: &[u8],
    ) -> SysResult {
        let (_, sock) = self.socket_of(fd)?;
        if let (
            Level::Socket,
            name @ (SO_ATTACH_FILTER
            | so::SO_ATTACH_BPF
            | so::SO_DETACH_FILTER
            | so::SO_LOCK_FILTER),
        ) = (level(level_raw), name.cast_unsigned())
        {
            return self.change_filter(&sock, name, value);
        }
        let able = self.cred().can_in(&sock.borrow().ns.owner, cap::NET_ADMIN);
        let raw = self.cred().can_in(&sock.borrow().ns.owner, cap::NET_RAW);
        // Past the limit for all only the administrator of the machine goes, and not one of a
        // namespace: the memory is everyone's.
        let forced = self.cred().can(cap::NET_ADMIN);
        let mut s = sock.borrow_mut();
        let name = name.cast_unsigned();
        if let Some(mut tap) = s.tap.take_if(|_| level_raw == link::SOL_PACKET) {
            let done = tap.set(name, value, |index| s.ns.device(index).is_some());
            s.tap = Some(tap);
            return done.map(|()| 0);
        }
        if let Some(done) = of_messages(&mut s, level_raw, name, value) {
            return done.map(|()| 0);
        }
        if s.domain == Domain::Netlink && level_raw == SOL_NETLINK {
            return netlink_option(&mut s, name, value, able).map(|()| 0);
        }
        match level(level_raw) {
            Level::Socket => {
                let unix = s.domain == Domain::Unix;
                let ns = Rc::clone(&s.ns);
                let opts = &mut s.opts;
                match name {
                    so::SO_LINGER => {
                        if value.len() < Linger::SIZE {
                            return Err(Errno::EINVAL);
                        }
                        let linger = Linger::decode(value);
                        opts.linger = (linger.l_onoff != 0, linger.l_linger.max(0).cast_unsigned());
                        return Ok(0);
                    }
                    so::SO_RCVTIMEO | so::SO_SNDTIMEO => {
                        if value.len() < 16 {
                            return Err(Errno::EINVAL);
                        }
                        let sec = i64::from_le_bytes(value[..8].try_into().expect("8 bytes"));
                        let usec = i64::from_le_bytes(value[8..16].try_into().expect("8 bytes"));
                        if !(0..1_000_000).contains(&usec) {
                            return Err(Errno::EDOM);
                        }
                        let slot = if name == so::SO_RCVTIMEO {
                            &mut opts.rcvtimeo
                        } else {
                            &mut opts.sndtimeo
                        };
                        // No time is for ever, and a negative one is not to wait at all, which
                        // reads back as no time too.
                        *slot = match (sec, usec) {
                            (0, 0) => None,
                            (..0, _) => Some(Timespec::default()),
                            _ => Some(Timespec {
                                tv_sec: sec,
                                tv_nsec: usec * 1000,
                            }),
                        };
                        return Ok(0);
                    }
                    SO_BINDTODEVICE => {
                        // Who is bound to one may not leave it without the right to.
                        if opts.device.is_some() && !raw {
                            return Err(Errno::EPERM);
                        }
                        let end = value.iter().position(|byte| *byte == 0);
                        let name = &value[..end.unwrap_or(value.len()).min(15)];
                        opts.device = if name.is_empty() {
                            None
                        } else {
                            let name = std::str::from_utf8(name).map_err(|_| Errno::ENODEV)?;
                            let found = ns.device_named(name).ok_or(Errno::ENODEV)?;
                            Some(found.index)
                        };
                        return Ok(0);
                    }
                    _ => {}
                }
                let value = int(value)?;
                let on = value != 0;
                match name {
                    so::SO_REUSEADDR => opts.reuseaddr = on,
                    so::SO_REUSEPORT if on && unix => return Err(Errno::EOPNOTSUPP),
                    so::SO_REUSEPORT => opts.reuseport = on,
                    so::SO_KEEPALIVE => opts.keepalive = on,
                    so::SO_BROADCAST => opts.broadcast = on,
                    so::SO_OOBINLINE => opts.oobinline = on,
                    so::SO_PASSCRED => opts.passcred = on,
                    SO_PASSPIDFD if !unix => return Err(Errno::EOPNOTSUPP),
                    SO_PASSPIDFD => opts.passpidfd = on,
                    SO_PASSSEC => opts.passsec = on,
                    so::SO_DEBUG | so::SO_DONTROUTE => {}
                    so::SO_RCVBUF => {
                        let value = value.cast_unsigned().min(MAX_BUF);
                        opts.rcvbuf = value.saturating_mul(2).max(MIN_RCVBUF);
                    }
                    so::SO_SNDBUF => {
                        let value = value.cast_unsigned().min(MAX_BUF);
                        opts.sndbuf = value.saturating_mul(2).max(MIN_SNDBUF);
                    }
                    // As the plain ones past the limit for all, but still a size: a negative
                    // one is none.
                    so::SO_RCVBUFFORCE if forced => {
                        let value = value.clamp(0, i32::MAX / 2).cast_unsigned();
                        opts.rcvbuf = (value * 2).max(MIN_RCVBUF);
                    }
                    so::SO_SNDBUFFORCE if forced => {
                        let value = value.clamp(0, i32::MAX / 2).cast_unsigned();
                        opts.sndbuf = (value * 2).max(MIN_SNDBUF);
                    }
                    so::SO_RCVBUFFORCE | so::SO_SNDBUFFORCE => return Err(Errno::EPERM),
                    so::SO_RCVLOWAT => {
                        opts.rcvlowat = u32::try_from(value)
                            .unwrap_or(i32::MAX.cast_unsigned())
                            .max(1);
                    }
                    SO_MARK if !able && !raw => return Err(Errno::EPERM),
                    SO_MARK => opts.mark = value.cast_unsigned(),
                    SO_TIMESTAMP => opts.tell_time = on,
                    so::SO_PRIORITY if !(0..=6).contains(&value) => return Err(Errno::EPERM),
                    so::SO_PRIORITY => opts.priority = value.cast_unsigned(),
                    // Nothing here has a checksum to leave out.
                    so::SO_NO_CHECK => opts.no_check = on,
                    _ => return Err(Errno::ENOPROTOOPT),
                }
                Ok(0)
            }
            protocol => {
                protocol_level(&s, protocol, false)?;
                if let Some(result) = membership(&mut s, protocol, name, value) {
                    return result.map(|()| 0);
                }
                match (protocol, name) {
                    // No kind of routing header is known here, as in a kernel without them.
                    (Level::Ipv6, so::IPV6_RTHDR) => {
                        let none = value.is_empty();
                        return none.then_some(0).ok_or(Errno::EINVAL);
                    }
                    (Level::Ipv6, so::IPV6_ADDRFORM) => {
                        return to_ipv4(&mut s, int(value)?).map(|()| 0);
                    }
                    _ => {}
                }
                let value = int(value)?;
                let (bound, kind) = (s.bound, s.kind);
                let opts = &mut s.opts;
                match (protocol, name) {
                    (Level::Tcp, so::TCP_NODELAY) => opts.nodelay = value != 0,
                    (Level::Tcp, so::TCP_CORK) => opts.cork = value != 0,
                    (Level::Tcp, so::TCP_KEEPIDLE) => opts.keepidle = ranged(value, 32_767)?,
                    (Level::Tcp, so::TCP_KEEPINTVL) => opts.keepintvl = ranged(value, 32_767)?,
                    (Level::Tcp, so::TCP_KEEPCNT) => opts.keepcnt = ranged(value, 127)?,
                    (Level::Tcp, so::TCP_MAXSEG) => {
                        // Kept and told: segments are cut by the link and by what the other asks.
                        let value = u32::try_from(value).map_err(|_| Errno::EINVAL)?;
                        if value != 0 && !(88..=32_767).contains(&value) {
                            return Err(Errno::EINVAL);
                        }
                        opts.maxseg = value;
                    }
                    (Level::Tcp, so::TCP_USER_TIMEOUT) => {
                        opts.user_timeout = u32::try_from(value).map_err(|_| Errno::EINVAL)?;
                    }
                    (Level::Ip, so::IP_TOS) => opts.tos = value.cast_unsigned() & 0xff,
                    (Level::Ip, so::IP_TTL) if value == -1 => opts.ttl = 64,
                    (Level::Ip, so::IP_TTL) => opts.ttl = ranged(value, 255)?,
                    (Level::Ip, IP_HDRINCL) if kind == Kind::Raw => opts.whole = value != 0,
                    (Level::Ip, IP_PKTINFO) => opts.tell_place = value != 0,
                    (Level::Ip, IP_RECVERR) | (Level::Ipv6, IPV6_RECVERR) => {
                        opts.tell_errors = value != 0;
                    }
                    // No packet here has options that could be told.
                    (Level::Ip, IP_RETOPTS) => {}
                    (Level::Ip, IP_RECVTTL) => opts.tell_ttl = value != 0,
                    (Level::Ip, IP_RECVTOS) => opts.tell_tos = value != 0,
                    (Level::Ipv6, IPV6_RECVPKTINFO) => opts.tell_place = value != 0,
                    (Level::Ipv6, IPV6_RECVHOPLIMIT) => opts.tell_ttl = value != 0,
                    (Level::Ipv6, IPV6_RECVTCLASS) => opts.tell_tos = value != 0,
                    (Level::Ipv6, IPV6_UNICAST_HOPS) if value == -1 => opts.ttl = 64,
                    (Level::Ipv6, IPV6_UNICAST_HOPS) => opts.ttl = ranged(value, 255)?,
                    (Level::Ipv6, IPV6_TCLASS) => opts.tos = value.cast_unsigned() & 0xff,
                    (Level::Ipv6, so::IPV6_V6ONLY) if bound => return Err(Errno::EINVAL),
                    (Level::Ipv6, so::IPV6_V6ONLY) => opts.v6only = value != 0,
                    _ => return Err(Errno::ENOPROTOOPT),
                }
                // What was held back goes when it is no longer to be.
                let push = match (protocol, name) {
                    (Level::Tcp, so::TCP_CORK) => value == 0,
                    (Level::Tcp, so::TCP_NODELAY) => value != 0,
                    _ => false,
                };
                let peer = s.peer().filter(|_| push);
                drop(s);
                if let Some(peer) = peer {
                    let mut p = peer.borrow_mut();
                    if p.rx.release() {
                        p.queues.wake_readers(self.woken);
                    }
                }
                Ok(0)
            }
        }
    }

    pub(super) fn getsockopt(
        &mut self,
        fd: Fd,
        level_raw: i32,
        name: i32,
        out: Option<SizedOut<'_>>,
    ) -> SysResult {
        let (_, sock) = self.socket_of(fd)?;
        let mut s = sock.borrow_mut();
        let name = name.cast_unsigned();
        let bytes: Vec<u8> = match level(level_raw) {
            _ if level_raw == link::SOL_PACKET && s.tap.is_some() => {
                s.tap.as_deref_mut().ok_or(Errno::EINVAL)?.get(name)?
            }
            Level::Socket => match name {
                so::SO_LINGER => {
                    let mut bytes = vec![0; Linger::SIZE];
                    Linger {
                        l_onoff: i32::from(s.opts.linger.0),
                        l_linger: s.opts.linger.1.cast_signed(),
                    }
                    .encode(&mut bytes);
                    bytes
                }
                so::SO_RCVTIMEO | so::SO_SNDTIMEO => {
                    let time = if name == so::SO_RCVTIMEO {
                        s.opts.rcvtimeo
                    } else {
                        s.opts.sndtimeo
                    }
                    .unwrap_or_default();
                    let usec = time.tv_nsec / 1000;
                    [time.tv_sec.to_le_bytes(), usec.to_le_bytes()].concat()
                }
                so::SO_PEERNAME => {
                    drop(s);
                    return self.getpeername(fd, out);
                }
                so::SO_PEERCRED => {
                    let cred = s.peer_cred;
                    let mut bytes = vec![0; Ucred::SIZE];
                    Ucred {
                        pid: cred.map_or(0, |cred| self.pid_out(cred.pid).cast_signed()),
                        uid: cred.map_or(NO_ID, |cred| self.uid_out(cred.uid)),
                        gid: cred.map_or(NO_ID, |cred| self.gid_out(cred.gid)),
                    }
                    .encode(&mut bytes);
                    bytes
                }
                SO_BINDTODEVICE => {
                    let device = s.opts.device.and_then(|index| s.ns.device(index));
                    device.map_or_else(Vec::new, |device| [device.name.as_bytes(), &[0]].concat())
                }
                _ => {
                    let value: u32 = match name {
                        SO_MARK => s.opts.mark,
                        SO_TIMESTAMP => u32::from(s.opts.tell_time),
                        so::SO_TYPE => s.kind.raw(),
                        so::SO_ERROR => s
                            .take_error()
                            .map_or(0, |errno| errno.as_raw().cast_unsigned()),
                        so::SO_ACCEPTCONN => u32::from(s.listening()),
                        so::SO_DOMAIN => s.domain.raw(),
                        so::SO_PROTOCOL => s.protocol,
                        so::SO_REUSEADDR => u32::from(s.opts.reuseaddr),
                        so::SO_REUSEPORT => u32::from(s.opts.reuseport),
                        so::SO_KEEPALIVE => u32::from(s.opts.keepalive),
                        so::SO_BROADCAST => u32::from(s.opts.broadcast),
                        so::SO_OOBINLINE => u32::from(s.opts.oobinline),
                        so::SO_PASSCRED => u32::from(s.opts.passcred),
                        SO_PASSPIDFD => u32::from(s.opts.passpidfd),
                        SO_PASSSEC => u32::from(s.opts.passsec),
                        so::SO_DEBUG | so::SO_DONTROUTE => 0,
                        so::SO_RCVBUF => s.opts.rcvbuf,
                        so::SO_SNDBUF => s.opts.sndbuf,
                        so::SO_RCVLOWAT => s.opts.rcvlowat,
                        so::SO_SNDLOWAT => 1,
                        so::SO_PRIORITY => s.opts.priority,
                        so::SO_NO_CHECK => u32::from(s.opts.no_check),
                        so::SO_LOCK_FILTER => u32::from(s.filter_locked),
                        _ => return Err(Errno::ENOPROTOOPT),
                    };
                    value.to_le_bytes().to_vec()
                }
            },
            Level::Tcp if name == TCP_INFO => {
                protocol_level(&s, Level::Tcp, true)?;
                tcp_info(&s)
            }
            protocol => {
                protocol_level(&s, protocol, true)?;
                let connected = matches!(s.link, Link::Peer(_) | Link::Remote(_));
                let value: i32 = match (protocol, name) {
                    (Level::Tcp, so::TCP_NODELAY) => i32::from(s.opts.nodelay),
                    (Level::Tcp, so::TCP_CORK) => i32::from(s.opts.cork),
                    (Level::Tcp, so::TCP_KEEPIDLE) => s.opts.keepidle.cast_signed(),
                    (Level::Tcp, so::TCP_KEEPINTVL) => s.opts.keepintvl.cast_signed(),
                    (Level::Tcp, so::TCP_KEEPCNT) => s.opts.keepcnt.cast_signed(),
                    (Level::Tcp, so::TCP_USER_TIMEOUT) => s.opts.user_timeout.cast_signed(),
                    (Level::Tcp, so::TCP_MAXSEG) if connected => MSS_LOOPBACK,
                    (Level::Tcp, so::TCP_MAXSEG) if s.opts.maxseg != 0 => {
                        s.opts.maxseg.cast_signed()
                    }
                    (Level::Tcp, so::TCP_MAXSEG) => MSS_UNCONNECTED,
                    (Level::Ip, so::IP_TOS) => s.opts.tos.cast_signed(),
                    (Level::Ip, so::IP_TTL) => s.opts.ttl.cast_signed(),
                    (Level::Ip, IP_HDRINCL) if s.kind == Kind::Raw => i32::from(s.opts.whole),
                    (Level::Ip, IP_PKTINFO) | (Level::Ipv6, IPV6_RECVPKTINFO) => {
                        i32::from(s.opts.tell_place)
                    }
                    (Level::Ip, IP_RECVERR) | (Level::Ipv6, IPV6_RECVERR) => {
                        i32::from(s.opts.tell_errors)
                    }
                    (Level::Ip, IP_RECVTTL) | (Level::Ipv6, IPV6_RECVHOPLIMIT) => {
                        i32::from(s.opts.tell_ttl)
                    }
                    (Level::Ip, IP_RECVTOS) | (Level::Ipv6, IPV6_RECVTCLASS) => {
                        i32::from(s.opts.tell_tos)
                    }
                    (Level::Ipv6, IPV6_UNICAST_HOPS) => s.opts.ttl.cast_signed(),
                    (Level::Ipv6, IPV6_TCLASS) => s.opts.tos.cast_signed(),
                    (Level::Ipv6, so::IPV6_V6ONLY) => i32::from(s.opts.v6only),
                    _ => return Err(Errno::ENOPROTOOPT),
                };
                value.to_le_bytes().to_vec()
            }
        };
        drop(s);
        let mut out = out.ok_or(Errno::EFAULT)?;
        out.put_min(&bytes);
        Ok(0)
    }
}

/// `struct tcp_info` as it was at first, which is what every kernel has of it: the state, and for
/// the rest what Linux says of a connection over the loopback on which nothing is lost. Nobody
/// here counts the segments of a connection between two sockets, as there are none. The fields
/// that came later are left out, by which a program knows that it is not told them.
fn tcp_info(s: &Socket) -> Vec<u8> {
    const SIZE: usize = 104;
    const TIMEOUT: u32 = 200_000;
    const ROUND_TRIP: u32 = 50;
    let (fin_sent, fin_came) = (
        s.shutdown & crate::socket::SEND_SHUTDOWN != 0,
        s.shutdown & crate::socket::RCV_SHUTDOWN != 0,
    );
    let state = match &s.link {
        Link::Listen(_) => 10,
        Link::Pending(_) => 2,
        Link::Closed => 7,
        _ if fin_sent && fin_came => 7,
        _ if fin_sent => 5,
        _ if fin_came => 8,
        _ => 1,
    };
    let connected = matches!(s.link, Link::Peer(_) | Link::Remote(_));
    let mss = if connected {
        MSS_LOOPBACK
    } else {
        MSS_UNCONNECTED
    };
    let mut bytes = vec![0; SIZE];
    bytes[0] = state;
    let mut put = |at: usize, value: u32| bytes[at..at + 4].copy_from_slice(&value.to_le_bytes());
    put(8, TIMEOUT);
    put(16, mss.cast_unsigned());
    put(20, mss.cast_unsigned());
    put(60, if connected { 65_535 } else { 0 });
    if connected {
        put(68, ROUND_TRIP);
        put(72, ROUND_TRIP / 2);
    }
    // The threshold, the window, the segment offered, and how far out of order one may come.
    put(76, 0x7fff_ffff);
    put(80, 10);
    put(84, mss.cast_unsigned());
    put(88, 3);
    put(96, s.opts.rcvbuf);
    bytes
}

/// Which ICMP messages a raw socket does not want; `None` for another option.
fn of_messages(s: &mut Socket, level: i32, name: u32, value: &[u8]) -> Option<Result<(), Errno>> {
    // Where the sum of a message is: the kernel puts it there without being told.
    if (level, s.domain, s.kind, s.protocol) == (SOL_RAW, Domain::Inet6, Kind::Raw, 58)
        && name == IPV6_CHECKSUM
    {
        return Some(int(value).map(|_| ()));
    }
    let words = match (level, s.domain, s.protocol) {
        (SOL_RAW, Domain::Inet, 1) => 1,
        (SOL_ICMPV6, Domain::Inet6, 58) => 8,
        _ => return None,
    };
    if s.kind != Kind::Raw || name != ICMP_FILTER {
        return Some(Err(Errno::ENOPROTOOPT));
    }
    for (slot, word) in (s.unwanted[..words].iter_mut()).zip(value.chunks_exact(4)) {
        *slot = u32::from_le_bytes(word.try_into().expect("four"));
    }
    Some(Ok(()))
}

/// `SOL_NETLINK`: to hear the news of a group, or no more.
fn netlink_option(s: &mut Socket, name: u32, value: &[u8], able: bool) -> Result<(), Errno> {
    let value = int(value)?;
    match name {
        NETLINK_ADD_MEMBERSHIP | NETLINK_DROP_MEMBERSHIP => {
            // No news has a group past these.
            let bit = match value {
                1..=32 => 1_u32 << (value - 1),
                _ => return Err(Errno::EINVAL),
            };
            if s.protocol != 0 && !able {
                return Err(Errno::EPERM);
            }
            if let Some(SockAddr::Netlink { groups, .. }) = &mut s.local {
                *groups = if name == NETLINK_ADD_MEMBERSHIP {
                    *groups | bit
                } else {
                    *groups & !bit
                };
            }
            Ok(())
        }
        // That more may be said of an error than its number: nothing more is.
        NETLINK_EXT_ACK => Ok(()),
        NETLINK_GET_STRICT_CHK => {
            s.strict = value != 0;
            Ok(())
        }
        _ => Err(Errno::ENOPROTOOPT),
    }
}

/// `IPV6_ADDRFORM`: a connected IPv6 socket whose peer is an IPv4 one becomes an IPv4 socket.
fn to_ipv4(s: &mut Socket, family: i32) -> Result<(), Errno> {
    if family.cast_unsigned() != so::AF_INET {
        return Err(Errno::EINVAL);
    }
    let remote = s.remote.as_ref().and_then(SockAddr::inet);
    let remote = remote.ok_or(Errno::ENOTCONN)?;
    if s.kind == Kind::Stream && s.phase != Phase::Connected {
        return Err(Errno::ENOTCONN);
    }
    if s.opts.v6only || !canonical(remote).is_ipv4() {
        return Err(Errno::EADDRNOTAVAIL);
    }
    s.domain = Domain::Inet;
    s.remote = Some(SockAddr::Inet(canonical(remote)));
    if let Some(local) = s.local.as_ref().and_then(SockAddr::inet) {
        s.local = Some(SockAddr::Inet(canonical(local)));
    }
    Ok(())
}

/// Joining and leaving multicast groups; `None` for another option. No datagram for a group
/// comes from outside, and one sent to a group here is refused as unreachable, so that a
/// socket is in a group is all there is to it.
fn membership(s: &mut Socket, level: Level, name: u32, value: &[u8]) -> Option<Result<(), Errno>> {
    /// `igmp_max_memberships`.
    const MOST: usize = 20;
    let v6 = level == Level::Ipv6;
    let join = match (level, name) {
        (Level::Ip | Level::Ipv6, so::MCAST_JOIN_GROUP)
        | (Level::Ip, so::IP_ADD_MEMBERSHIP)
        | (Level::Ipv6, so::IPV6_ADD_MEMBERSHIP) => true,
        (Level::Ip | Level::Ipv6, so::MCAST_LEAVE_GROUP)
        | (Level::Ip, so::IP_DROP_MEMBERSHIP)
        | (Level::Ipv6, so::IPV6_DROP_MEMBERSHIP) => false,
        _ => return None,
    };
    let (index, group) = match group_asked(&s.ns, name, v6, value) {
        Ok(asked) => asked,
        Err(errno) => return Some(Err(errno)),
    };
    let at = s.groups.iter().position(|held| *held == (index, group));
    Some(match (join, at) {
        (true, Some(_)) => Err(Errno::EADDRINUSE),
        (true, None) if s.groups.len() >= MOST => Err(Errno::ENOBUFS),
        (true, None) => {
            s.groups.push((index, group));
            Ok(())
        }
        (false, Some(at)) => {
            s.groups.remove(at);
            Ok(())
        }
        (false, None) => Err(Errno::EADDRNOTAVAIL),
    })
}

/// The interface and the group an option names.
fn group_asked(ns: &NetNs, name: u32, v6: bool, value: &[u8]) -> Result<(u32, IpAddr), Errno> {
    let interfaces = ns.interfaces();
    let word = |at: usize| {
        let bytes = value.get(at..at + 4).ok_or(Errno::EINVAL)?;
        Ok(u32::from_le_bytes(bytes.try_into().expect("4 bytes")))
    };
    let v4_at = |at: usize| {
        let bytes: [u8; 4] = value
            .get(at..at + 4)
            .ok_or(Errno::EINVAL)?
            .try_into()
            .expect("4 bytes");
        Ok::<_, Errno>(Ipv4Addr::from(bytes))
    };
    let (index, group) = match name {
        // `struct group_req`: the index, padding, and a `sockaddr_storage`.
        so::MCAST_JOIN_GROUP | so::MCAST_LEAVE_GROUP => {
            if value.len() < 136 {
                return Err(Errno::EINVAL);
            }
            let group = if v6 {
                IpAddr::V6(*parse_v6(&value[8..])?.ip())
            } else {
                IpAddr::V4(*parse_v4(&value[8..])?.ip())
            };
            (word(0)?, group)
        }
        // `struct ipv6_mreq`.
        so::IPV6_ADD_MEMBERSHIP | so::IPV6_DROP_MEMBERSHIP if v6 => {
            let bytes: [u8; 16] = value
                .get(..16)
                .ok_or(Errno::EINVAL)?
                .try_into()
                .expect("16 bytes");
            (word(16)?, IpAddr::V6(bytes.into()))
        }
        // `struct ip_mreqn`, or the shorter `struct ip_mreq`, which has the address of an
        // interface in place of its index.
        _ => {
            let index = if value.len() >= 12 { word(8)? } else { 0 };
            let address = v4_at(4)?;
            let by_address = interfaces.iter().find(|known| {
                let own = |own: &crate::socket::netif::Address| own.ip == IpAddr::V4(address);
                known.addresses.iter().any(own)
            });
            let index = match (index, by_address) {
                (0, Some(known)) => known.index,
                (0, None) if !address.is_unspecified() => return Err(Errno::ENODEV),
                (index, _) => index,
            };
            (index, IpAddr::V4(v4_at(0)?))
        }
    };
    if !group.is_multicast() {
        return Err(Errno::EINVAL);
    }
    // No interface named is the one that leads outside, or what a namespace has last.
    let index = match index {
        0 if ns.is_boot() => RELAY_INDEX,
        0 => interfaces.last().map_or(0, |last| last.index),
        index => index,
    };
    if !interfaces.iter().any(|known| known.index == index) {
        return Err(Errno::ENODEV);
    }
    Ok((index, group))
}

/// An option value Linux accepts from 1 to `max`.
fn ranged(value: i32, max: u32) -> Result<u32, Errno> {
    u32::try_from(value)
        .ok()
        .filter(|value| (1..=max).contains(value))
        .ok_or(Errno::EINVAL)
}
