//! `setsockopt` and `getsockopt`: the options libuv and Node set, stored and read back with
//! Linux's sizes and limits.

use std::net::{IpAddr, Ipv4Addr};
use std::rc::Rc;

use super::bpf::Filter;
use super::{Cx, SysResult};
use crate::abi::{Errno, Fd, Linger, SizedOut, Timespec, Ucred, socket as so};
use crate::bpf::classic::Classic;
use crate::socket::addr::{SockAddr, canonical, parse_v4, parse_v6};
use crate::socket::netif::{NetNs, RELAY_INDEX};
use crate::socket::{Domain, Kind, Link, MAX_BUF, Phase, Socket, SocketRef};
use crate::task::caps::cap;

/// Linux `SOCK_MIN_RCVBUF` and `SOCK_MIN_SNDBUF` on arm64.
const MIN_RCVBUF: u32 = 2304;
const MIN_SNDBUF: u32 = 4608;
/// The maximum segment size a TCP socket reports before and after connecting on loopback.
const MSS_UNCONNECTED: i32 = 536;
const MSS_LOOPBACK: i32 = 65_483;
/// The uid and gid `SO_PEERCRED` reports for a socket without a peer.
const NO_ID: u32 = u32::MAX;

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
    if matches!(sock.domain, Domain::Unix | Domain::Netlink) {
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

impl Cx<'_> {
    /// `SO_ATTACH_BPF`, `SO_DETACH_BPF`, which is `SO_DETACH_FILTER`, and `SO_LOCK_FILTER`.
    /// The value of `SO_ATTACH_FILTER` is the instructions, which its `struct sock_fprog`
    /// points to.
    fn change_filter(&self, sock: &SocketRef, name: u32, value: &[u8]) -> SysResult {
        if name == so::SO_ATTACH_FILTER {
            let mut s = sock.borrow_mut();
            if s.filter_locked {
                return Err(Errno::EPERM);
            }
            let program = Classic::new(value)?;
            // See below.
            if s.tcp() {
                return Err(Errno::EOPNOTSUPP);
            }
            s.filter = Some(Filter::Classic(Rc::new(program)));
            return Ok(0);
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
                if locked {
                    return Err(Errno::EPERM);
                }
                // A connection is bytes here and no packets: what a filter would say of them
                // could not be done.
                if s.tcp() {
                    return Err(Errno::EOPNOTSUPP);
                }
                s.filter = Some(Filter::Program(program));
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
            name @ (so::SO_ATTACH_BPF
            | so::SO_ATTACH_FILTER
            | so::SO_DETACH_FILTER
            | so::SO_LOCK_FILTER),
        ) = (level(level_raw), name.cast_unsigned())
        {
            return self.change_filter(&sock, name, value);
        }
        let able = self.cred().can_in(&sock.borrow().ns.owner, cap::NET_ADMIN);
        let mut s = sock.borrow_mut();
        let name = name.cast_unsigned();
        match level(level_raw) {
            Level::Socket => {
                let unix = s.domain == Domain::Unix;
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
                    so::SO_RCVBUFFORCE if able => {
                        let value = value.clamp(0, i32::MAX / 2).cast_unsigned();
                        opts.rcvbuf = (value * 2).max(MIN_RCVBUF);
                    }
                    so::SO_SNDBUFFORCE if able => {
                        let value = value.clamp(0, i32::MAX / 2).cast_unsigned();
                        opts.sndbuf = (value * 2).max(MIN_SNDBUF);
                    }
                    so::SO_RCVBUFFORCE | so::SO_SNDBUFFORCE => return Err(Errno::EPERM),
                    so::SO_RCVLOWAT => {
                        opts.rcvlowat = u32::try_from(value)
                            .unwrap_or(i32::MAX.cast_unsigned())
                            .max(1);
                    }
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
                let bound = s.bound;
                let opts = &mut s.opts;
                match (protocol, name) {
                    (Level::Tcp, so::TCP_NODELAY) => opts.nodelay = value != 0,
                    (Level::Tcp, so::TCP_CORK) => opts.cork = value != 0,
                    (Level::Tcp, so::TCP_KEEPIDLE) => opts.keepidle = ranged(value, 32_767)?,
                    (Level::Tcp, so::TCP_KEEPINTVL) => opts.keepintvl = ranged(value, 32_767)?,
                    (Level::Tcp, so::TCP_KEEPCNT) => opts.keepcnt = ranged(value, 127)?,
                    (Level::Tcp, so::TCP_USER_TIMEOUT) => {
                        opts.user_timeout = u32::try_from(value).map_err(|_| Errno::EINVAL)?;
                    }
                    (Level::Ip, so::IP_TOS) => opts.tos = value.cast_unsigned() & 0xff,
                    (Level::Ip, so::IP_TTL) if value == -1 => opts.ttl = 64,
                    (Level::Ip, so::IP_TTL) => opts.ttl = ranged(value, 255)?,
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
                _ => {
                    let value: u32 = match name {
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
                    (Level::Tcp, so::TCP_MAXSEG) => MSS_UNCONNECTED,
                    (Level::Ip, so::IP_TOS) => s.opts.tos.cast_signed(),
                    (Level::Ip, so::IP_TTL) => s.opts.ttl.cast_signed(),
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
