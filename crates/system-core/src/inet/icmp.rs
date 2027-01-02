//! ICMP and ICMPv6: echoes, what went wrong with a packet, and finding the neighbours of IPv6;
//! and the sockets that see packets without ports.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::rc::Rc;

use super::packet::{self, ICMP, ICMPV6, Ip, Mac, TCP, UDP, echo, icmp};
use super::{Parcel, Sent, Stack, fib, portless, scoped};
use crate::abi::Errno;
use crate::socket::addr::{SockAddr, canonical};
use crate::socket::net::Proto;
use crate::socket::netif::{Interface, NetNs};
use crate::socket::queue::Record;
use crate::socket::{IP_RECVERR, IPV6_RECVERR, Kind, Socket, Told};

const UNREACHABLE: u8 = 3;
const EXPIRED: u8 = 11;
const UNREACHABLE_V6: u8 = 1;
const TOO_BIG_V6: u8 = 2;
const EXPIRED_V6: u8 = 3;
const PARAMETER_V6: u8 = 4;
const SOLICIT: u8 = 135;
const ADVERTISE: u8 = 136;
/// The bytes of a packet that what went wrong with it carries.
const ABOUT_V4: usize = 548;
const ABOUT_V6: usize = 1232;
/// What a socket keeps of what went wrong until it is read.
const FAILURES_MAX: usize = 64;

/// What went wrong with a packet.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Trouble {
    Net,
    Host,
    Port,
    Protocol,
    Prohibited,
    Expired,
    /// It is larger than what it was to go over takes, which is this.
    TooBig(u32),
    /// What a rule says: the code of ICMP or ICMPv6, or with the highest bit set one that
    /// means the same in both: no route, no port, no host, prohibited.
    Rule(u8),
}

impl Trouble {
    /// The type, the code and the word after the checksum.
    fn message(self, v4: bool) -> (u8, u8, u32) {
        let (kind, code) = match (self, v4) {
            (Self::Net | Self::Rule(0x80), true) => (UNREACHABLE, 0),
            (Self::Host | Self::Rule(0x82), true) => (UNREACHABLE, 1),
            (Self::Protocol, true) => (UNREACHABLE, 2),
            (Self::Port | Self::Rule(0x81), true) => (UNREACHABLE, 3),
            (Self::TooBig(mtu), true) => return (UNREACHABLE, 4, mtu),
            (Self::Prohibited | Self::Rule(0x83), true) => (UNREACHABLE, 13),
            (Self::Expired, true) => (EXPIRED, 0),
            (Self::Rule(code), true) => (UNREACHABLE, code),
            (Self::Net | Self::Rule(0x80), false) => (UNREACHABLE_V6, 0),
            (Self::Prohibited | Self::Rule(0x83), false) => (UNREACHABLE_V6, 1),
            (Self::Host | Self::Rule(0x82), false) => (UNREACHABLE_V6, 3),
            (Self::Port | Self::Rule(0x81), false) => (UNREACHABLE_V6, 4),
            (Self::Protocol, false) => (PARAMETER_V6, 1),
            (Self::TooBig(mtu), false) => return (TOO_BIG_V6, 0, mtu),
            (Self::Expired, false) => (EXPIRED_V6, 0),
            (Self::Rule(code), false) => (UNREACHABLE_V6, code),
        };
        (kind, code, 0)
    }
}

/// What a socket is told when a message comes about what it sent, and whether that is final:
/// what may pass is told only to who asks for all. `None` for what is no error.
fn errno(proto: u8, kind: u8, code: u8) -> Option<(Errno, bool)> {
    Some(match (proto, kind, code) {
        (ICMP, UNREACHABLE, 0 | 11) => (Errno::ENETUNREACH, false),
        (ICMP, UNREACHABLE, 6 | 9) => (Errno::ENETUNREACH, true),
        (ICMP, UNREACHABLE, 2) => (Errno::ENOPROTOOPT, true),
        (ICMP, UNREACHABLE, 3) => (Errno::ECONNREFUSED, true),
        (ICMP, UNREACHABLE, 4) => (Errno::EMSGSIZE, false),
        (ICMP, UNREACHABLE, 10 | 13..=15) => (Errno::EHOSTUNREACH, true),
        (ICMP, UNREACHABLE | EXPIRED, _) => (Errno::EHOSTUNREACH, false),
        (ICMPV6, UNREACHABLE_V6, 0) => (Errno::ENETUNREACH, false),
        (ICMPV6, UNREACHABLE_V6, 1 | 5 | 6) => (Errno::EACCES, true),
        (ICMPV6, UNREACHABLE_V6, 4) => (Errno::ECONNREFUSED, true),
        (ICMPV6, UNREACHABLE_V6 | EXPIRED_V6, _) => (Errno::EHOSTUNREACH, false),
        (ICMPV6, TOO_BIG_V6, _) => (Errno::EMSGSIZE, false),
        (ICMPV6, PARAMETER_V6, _) => (Errno::EPROTO, true),
        _ => return None,
    })
}

/// The control message about what went wrong: `struct sock_extended_err`, and who says it.
fn told(errno: Errno, from: IpAddr, body: &[u8]) -> Told {
    let v4 = from.is_ipv4();
    let mut out = errno.as_raw().to_le_bytes().to_vec();
    // `SO_EE_ORIGIN_ICMP` and the one of ICMPv6.
    out.extend_from_slice(&[if v4 { 2 } else { 3 }, body[0], body[1], 0]);
    let word = u32::from_be_bytes(body[4..8].try_into().expect("four"));
    let too_big = if v4 {
        [UNREACHABLE, 4]
    } else {
        [TOO_BIG_V6, 0]
    };
    let info = if body[..2] == too_big { word } else { 0 };
    out.extend_from_slice(&info.to_le_bytes());
    out.extend_from_slice(&[0; 4]);
    out.extend_from_slice(&SockAddr::Inet(SocketAddr::new(from, 0)).encode(!v4));
    if v4 {
        (crate::abi::socket::IPPROTO_IP, IP_RECVERR, out)
    } else {
        (crate::abi::socket::IPPROTO_IPV6, IPV6_RECVERR, out)
    }
}

/// The question who has an IPv6 address: to whom it goes, and the message.
pub(super) fn solicit(ip: Ipv6Addr, mac: Mac) -> (IpAddr, Vec<u8>) {
    let [.., a, b, c] = ip.octets();
    let low = u128::from(u32::from_be_bytes([0xff, a, b, c]));
    let to = u128::from(Ipv6Addr::new(0xff02, 0, 0, 0, 0, 1, 0, 0)) | low;
    let data = [&ip.octets()[..], &[1, 1], &mac].concat();
    (IpAddr::V6(to.into()), icmp(SOLICIT, 0, [0; 4], &data))
}

/// The packet in which `from` says what went wrong with `packet`, to who sent it.
pub(super) fn about(from: IpAddr, packet: &[u8], trouble: Trouble) -> Vec<u8> {
    let Some(ip) = Ip::read(packet) else {
        return Vec::new();
    };
    let (proto, body) = message(packet, trouble, from.is_ipv4());
    packet::packet(from, ip.src, proto, 64, 0, &body)
}

fn message(packet: &[u8], trouble: Trouble, v4: bool) -> (u8, Vec<u8>) {
    let (kind, code, word) = trouble.message(v4);
    let (proto, most) = if v4 {
        (ICMP, ABOUT_V4)
    } else {
        (ICMPV6, ABOUT_V6)
    };
    let part = &packet[..packet.len().min(most)];
    (proto, icmp(kind, code, word.to_be_bytes(), part))
}

/// Whether a packet is itself about one that went wrong, which is not answered with another.
fn is_trouble(bytes: &[u8], ip: &Ip) -> bool {
    let kind = bytes.get(ip.body).copied().unwrap_or(0);
    match ip.proto {
        ICMP => echo(ICMP, kind).is_none(),
        ICMPV6 => kind < 128,
        _ => false,
    }
}

impl Stack<'_> {
    /// Tells who sent a packet what went wrong with it.
    pub(super) fn trouble(&mut self, ns: &Rc<NetNs>, parcel: &Parcel, trouble: Trouble) {
        let ip = &parcel.ip;
        let many = |ip: IpAddr| {
            ip.is_multicast() || ip.is_unspecified() || ip == IpAddr::V4(Ipv4Addr::BROADCAST)
        };
        let later = ip.fragment.is_some_and(|(_, at, _)| at > 0);
        if many(ip.src) || many(ip.dst) || later || is_trouble(&parcel.bytes, ip) {
            return;
        }
        if ns.address_type(ip.dst, None) == fib::BROADCAST {
            return;
        }
        let here = ns.address_type(ip.dst, None) == fib::LOCAL;
        let (proto, body) = message(&parcel.bytes, trouble, ip.src.is_ipv4());
        let sent = Sent::own(here.then_some(ip.dst), ip.src, proto);
        let _ = self.send(ns, &sent, &body);
    }

    /// A message of ICMP for this namespace.
    pub(super) fn icmp(&mut self, ns: &Rc<NetNs>, device: &Interface, parcel: &Parcel) {
        let ip = parcel.ip;
        let body = &parcel.bytes[ip.body..ip.end];
        if body.len() < 8 {
            return;
        }
        match (ip.proto, body[0]) {
            (proto, kind) if echo(proto, kind) == Some(true) => {
                let all = ns.address_type(ip.dst, None) != fib::LOCAL;
                // An echo to everyone is not answered, as on Linux, but for IPv6.
                if all && ip.src.is_ipv4() {
                    return;
                }
                let rest = body[4..8].try_into().expect("four");
                let answer = icmp(if proto == ICMP { 0 } else { 129 }, 0, rest, &body[8..]);
                let mut sent = Sent::own((!all).then_some(ip.dst), ip.src, proto);
                sent.tos = ip.tos;
                sent.device = crate::socket::netif::link_local(ip.src).then_some(device.index);
                let _ = self.send(ns, &sent, &answer);
            }
            (proto, kind) if echo(proto, kind) == Some(false) => {
                self.echoed(ns, device, parcel);
            }
            (ICMPV6, SOLICIT) if ip.ttl == 255 => self.solicited(ns, device, &ip, body),
            (ICMPV6, ADVERTISE) if ip.ttl == 255 && body.len() >= 24 => {
                let who: [u8; 16] = body[8..24].try_into().expect("sixteen");
                if let Some(mac) = option(body, 2) {
                    self.found(ns, device, who.into(), mac, body[4] & 0x40 != 0, false);
                }
            }
            (proto, kind) => {
                if let Some(why) = errno(proto, kind, body[1]) {
                    self.failed(ns, why, ip.src, body);
                }
            }
        }
    }

    /// Somebody asks who has an address.
    fn solicited(&mut self, ns: &Rc<NetNs>, device: &Interface, ip: &Ip, body: &[u8]) {
        let Some(who) = body.get(8..24) else { return };
        let who = IpAddr::from(<[u8; 16]>::try_from(who).expect("sixteen"));
        if ns.address_type(who, None) != fib::LOCAL {
            return;
        }
        if let Some(mac) = option(body, 1).filter(|_| !ip.src.is_unspecified()) {
            self.found(ns, device, ip.src, mac, false, true);
        }
        let IpAddr::V6(own) = who else { return };
        let (to, flags) = if ip.src.is_unspecified() {
            // It only wants to know whether it may have it itself.
            (IpAddr::V6(Ipv6Addr::new(0xff02, 0, 0, 0, 0, 0, 0, 1)), 0x20)
        } else {
            (ip.src, 0x60)
        };
        let data = [&own.octets()[..], &[2, 1], &device.mac].concat();
        let answer = icmp(ADVERTISE, 0, [flags, 0, 0, 0], &data);
        let sent = Sent {
            ttl: 255,
            device: Some(device.index),
            ..Sent::own(Some(who), to, ICMPV6)
        };
        let _ = self.send(ns, &sent, &answer);
    }

    /// The answer to an echo, for the socket whose number it has.
    fn echoed(&mut self, ns: &Rc<NetNs>, device: &Interface, parcel: &Parcel) {
        let ip = &parcel.ip;
        let body = &parcel.bytes[ip.body..ip.end];
        let number = u16::from_be_bytes([body[4], body[5]]);
        let from = scoped(SocketAddr::new(ip.src, 0), device);
        for sock in self.net.messages(ns.ino) {
            let mut s = sock.borrow_mut();
            let local = s.local.as_ref().and_then(SockAddr::inet);
            let own = s.kind == Kind::Dgram
                && s.protocol == u32::from(ip.proto)
                && local.is_some_and(|local| local.port() == number)
                && hears(&s, ip, device);
            if !own {
                continue;
            }
            let mut record = Record::new(body.to_vec(), Some(SockAddr::Inet(from)), Vec::new());
            record.at = Some(self.host.now());
            record.told = s.told_of(
                SocketAddr::new(ip.dst, 0),
                device.index,
                ip.ttl,
                ip.tos,
                self.host.now(),
            );
            self.give(&mut s, device, &[], record);
        }
    }

    /// Gives a packet to the raw sockets of its protocol. Says whether there was one.
    pub(super) fn give_raw(&mut self, ns: &Rc<NetNs>, device: &Interface, parcel: &Parcel) -> bool {
        let ip = &parcel.ip;
        let mut any = false;
        let from = scoped(SocketAddr::new(ip.src, 0), device);
        for sock in self.net.messages(ns.ino) {
            let mut s = sock.borrow_mut();
            let v4 = s.domain == crate::socket::Domain::Inet;
            if s.kind != Kind::Raw
                || s.protocol != u32::from(ip.proto)
                || v4 != ip.src.is_ipv4()
                || !hears(&s, ip, device)
            {
                continue;
            }
            any = true;
            let kind = parcel.bytes.get(ip.body).copied().unwrap_or(0);
            let unwanted = match ip.proto {
                // Of ICMP only the types below 32 can be refused.
                ICMP => kind < 32 && s.unwanted[0] >> kind & 1 != 0,
                ICMPV6 => s.unwanted[usize::from(kind >> 5)] >> (kind & 31) & 1 != 0,
                _ => false,
            };
            if unwanted {
                continue;
            }
            // An IPv4 one sees the header too.
            let data = if v4 {
                parcel.bytes.clone()
            } else {
                parcel.bytes[ip.body..ip.end].to_vec()
            };
            let mut record = Record::new(data, Some(SockAddr::Inet(from)), Vec::new());
            record.at = Some(self.host.now());
            record.told = s.told_of(
                SocketAddr::new(ip.dst, 0),
                device.index,
                ip.ttl,
                ip.tos,
                self.host.now(),
            );
            self.give(&mut s, device, &[], record);
        }
        any
    }

    /// Something a socket sent did not get there, as `by` says in the message `body`, which
    /// has the beginning of it.
    fn failed(&mut self, ns: &Rc<NetNs>, (errno, last): (Errno, bool), by: IpAddr, body: &[u8]) {
        let part = &body[8..];
        let Some(ip) = Ip::read_part(part) else {
            return;
        };
        let ends = ip.ports(part);
        let (from, to) = ends.unwrap_or((0, 0));
        let (from, to) = (SocketAddr::new(ip.src, from), SocketAddr::new(ip.dst, to));
        if ip.proto == TCP {
            return self.failed_segment(ns, from, to, errno);
        }
        let connected = |sock: &Socket| {
            let peer = sock.remote.as_ref().and_then(SockAddr::inet);
            if peer.is_none() {
                return sock.opts.tell_errors;
            }
            peer.map(canonical).is_some_and(|peer| {
                peer.ip() == to.ip() && (peer.port() == to.port() || portless(sock))
            })
        };
        let found = if ip.proto == UDP {
            self.net.find(ns.ino, Proto::Udp, from, to, connected)
        } else {
            let mut all = self.net.messages(ns.ino).into_iter();
            all.find(|sock| {
                let s = sock.borrow();
                let local = s.local.as_ref().and_then(SockAddr::inet);
                s.protocol == u32::from(ip.proto)
                    && connected(&s)
                    && (s.kind == Kind::Raw
                        || local.is_some_and(|local| local.port() == from.port()))
            })
        };
        if let Some(sock) = found {
            let mut s = sock.borrow_mut();
            if s.opts.tell_errors {
                // The datagram itself, or the whole of a message of ICMP.
                let skip = if ip.proto == UDP { 8 } else { 0 };
                let data = part.get(ip.body + skip..).unwrap_or(&[]).to_vec();
                let mut record = Record::new(data, Some(SockAddr::Inet(to)), Vec::new());
                record.told = vec![told(errno, by, body)];
                if s.failures.messages() < FAILURES_MAX {
                    s.failures.push(record);
                }
            } else if !last {
                return;
            }
            s.error = Some(errno);
            s.queues.wake_all(self.woken);
        }
    }
}

/// Whether the addresses a socket without ports is bound and connected to let it hear a packet.
fn hears(sock: &Socket, ip: &Ip, device: &Interface) -> bool {
    let fits = |name: &Option<SockAddr>, ip: IpAddr| {
        let name = name.as_ref().and_then(SockAddr::inet).map(canonical);
        name.is_none_or(|name| name.ip().is_unspecified() || name.ip() == ip)
    };
    fits(&sock.local, ip.dst)
        && fits(&sock.remote, ip.src)
        && sock.opts.device.is_none_or(|index| index == device.index)
}

/// The hardware address in an option of a message about neighbours.
fn option(body: &[u8], wanted: u8) -> Option<Mac> {
    let mut options = body.get(24..)?;
    while options.len() >= 8 {
        let length = usize::from(options[1]) * 8;
        if length == 0 || length > options.len() {
            return None;
        }
        if options[0] == wanted {
            return options[2..8].try_into().ok();
        }
        options = &options[length..];
    }
    None
}
