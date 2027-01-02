//! The modules of iptables, which its commands of today (`iptables-nft`) put into the rules of
//! nftables whole, as the expressions `match` and `target`: a name, a revision, and the
//! structure the module reads its options from.
//!
//! A module or a revision there is not is `ENOENT`, as from a Linux whose modules were not
//! built, and the command says which it was.

use std::cell::Cell;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::rc::Rc;

use super::nft::{Fate, IPV4, IPV6, Refusal, Seen};
use super::packet::{ICMP, ICMPV6, TCP, UDP};
use super::track::{DST_NAT, Range, SRC_NAT, Side, Tuple};
use crate::abi::{Errno, Timespec};

/// The size a structure is padded to, `XT_ALIGN`.
const ALIGN: usize = 8;

/// A module: its name, the families it is for, the revision and the bytes of its structure.
type Module = (&'static str, Families, u32, usize);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Families {
    Both,
    V4,
    V6,
}

impl Families {
    fn has(self, family: u8) -> bool {
        match self {
            Self::Both => true,
            Self::V4 => family == IPV4,
            Self::V6 => family == IPV6,
        }
    }
}

const MATCHES: [Module; 21] = [
    ("addrtype", Families::V4, 0, 12),
    ("addrtype", Families::Both, 1, 8),
    ("comment", Families::Both, 0, 256),
    ("connmark", Families::Both, 1, 12),
    ("conntrack", Families::Both, 1, 152),
    ("conntrack", Families::Both, 2, 156),
    ("conntrack", Families::Both, 3, 164),
    ("icmp", Families::V4, 0, 4),
    ("icmp6", Families::V6, 0, 4),
    ("iprange", Families::Both, 1, 68),
    ("length", Families::Both, 0, 6),
    ("limit", Families::Both, 0, 40),
    ("mark", Families::Both, 1, 12),
    ("multiport", Families::Both, 1, 48),
    ("owner", Families::Both, 1, 20),
    ("physdev", Families::Both, 0, 66),
    ("pkttype", Families::Both, 0, 8),
    ("state", Families::Both, 0, 4),
    ("statistic", Families::Both, 0, 24),
    ("tcp", Families::Both, 0, 12),
    ("udp", Families::Both, 0, 10),
];

const TARGETS: [Module; 19] = [
    ("CHECKSUM", Families::Both, 0, 1),
    ("CONNMARK", Families::Both, 1, 16),
    ("CONNMARK", Families::Both, 2, 16),
    ("DNAT", Families::V4, 0, 20),
    ("DNAT", Families::Both, 1, 40),
    ("DNAT", Families::Both, 2, 44),
    ("LOG", Families::Both, 0, 32),
    ("MARK", Families::Both, 2, 8),
    ("MASQUERADE", Families::V4, 0, 20),
    ("MASQUERADE", Families::V6, 0, 40),
    ("NFLOG", Families::Both, 0, 80),
    ("REDIRECT", Families::V4, 0, 20),
    ("REDIRECT", Families::V6, 0, 40),
    ("REJECT", Families::V4, 0, 4),
    ("REJECT", Families::V6, 0, 4),
    ("SNAT", Families::V4, 0, 20),
    ("SNAT", Families::Both, 1, 40),
    ("SNAT", Families::Both, 2, 44),
    ("TRACE", Families::Both, 0, 0),
];

/// Whether there is revision `revision` of a module, as `NFNL_MSG_COMPAT_GET` asks: the newest
/// there is.
///
/// # Errors
/// `ENOENT` for a module there is not, and `EPROTONOSUPPORT` for a revision.
pub(crate) fn newest(family: u8, name: &str, revision: u32, target: bool) -> Result<u32, Errno> {
    let all = if target { &TARGETS[..] } else { &MATCHES[..] };
    let known = |one: &&Module| one.0 == name && one.1.has(family);
    let found = || all.iter().filter(known).map(|one| one.2);
    let newest = found().max().ok_or(Errno::ENOENT)?;
    if found().any(|one| one == revision) {
        Ok(newest)
    } else {
        Err(Errno::EPROTONOSUPPORT)
    }
}

/// What the structure of a module says, once it is known to be as long as it must.
struct Info<'a>(&'a [u8]);

impl Info<'_> {
    fn byte(&self, at: usize) -> u8 {
        self.0[at]
    }

    fn half(&self, at: usize) -> u16 {
        u16::from_le_bytes([self.0[at], self.0[at + 1]])
    }

    /// A port as it is in a packet.
    fn port(&self, at: usize) -> u16 {
        u16::from_be_bytes([self.0[at], self.0[at + 1]])
    }

    fn word(&self, at: usize) -> u32 {
        u32::from_le_bytes(self.0[at..at + 4].try_into().expect("four"))
    }

    /// An address of a `union nf_inet_addr`.
    fn ip(&self, at: usize, v4: bool) -> IpAddr {
        if v4 {
            let octets: [u8; 4] = self.0[at..at + 4].try_into().expect("four");
            IpAddr::V4(Ipv4Addr::from(octets))
        } else {
            let octets: [u8; 16] = self.0[at..at + 16].try_into().expect("sixteen");
            IpAddr::V6(Ipv6Addr::from(octets))
        }
    }

    fn ports(&self, at: usize) -> (u16, u16) {
        (self.half(at), self.half(at + 2))
    }
}

/// Finds the module a rule names and its structure, whose length has to be the one it has.
fn module<'a>(
    all: &[Module],
    family: u8,
    name: &str,
    revision: u32,
    info: &'a [u8],
) -> Result<Info<'a>, Errno> {
    let same = |one: &&Module| one.0 == name && one.2 == revision && one.1.has(family);
    let (_, _, _, size) = all.iter().find(same).ok_or(Errno::ENOENT)?;
    if info.len() != size.next_multiple_of(ALIGN) && info.len() != *size {
        return Err(Errno::EINVAL);
    }
    Ok(Info(info))
}

/// An address, a mask of it, and whether it is to be another.
type Net = (IpAddr, IpAddr, bool);

fn in_net(ip: IpAddr, (net, mask, invert): Net) -> bool {
    let same = match (ip, net, mask) {
        (IpAddr::V4(ip), IpAddr::V4(net), IpAddr::V4(mask)) => {
            (u32::from(ip) ^ u32::from(net)) & u32::from(mask) == 0
        }
        (IpAddr::V6(ip), IpAddr::V6(net), IpAddr::V6(mask)) => {
            (u128::from(ip) ^ u128::from(net)) & u128::from(mask) == 0
        }
        _ => false,
    };
    same != invert
}

/// The first and the last port, and whether it is to be another.
type Ports = ((u16, u16), bool);

fn in_ports(port: u16, ((first, last), invert): Ports) -> bool {
    (first..=last).contains(&port) != invert
}

/// What `conntrack` asks of a connection: only what the rule says.
#[derive(Debug, Clone, Default)]
pub(crate) struct Connection {
    /// The states it may be in, and whether it is to be in another.
    state: Option<(u32, bool)>,
    status: Option<(u32, bool)>,
    proto: Option<(u8, bool)>,
    /// Seconds it may live on.
    expires: Option<(u32, u32, bool)>,
    /// It goes the way of who began; or, inverted, the other.
    begins: Option<bool>,
    /// Source and destination, first as it began and then of the answers.
    nets: [Option<Net>; 4],
    ports: [Option<Ports>; 4],
}

/// `XT_CONNTRACK_*`.
mod asks {
    pub(super) const STATE: u16 = 1;
    pub(super) const PROTO: u16 = 1 << 1;
    /// The four addresses from here on, and the four ports.
    pub(super) const NETS: u16 = 1 << 2;
    pub(super) const STATUS: u16 = 1 << 6;
    pub(super) const EXPIRES: u16 = 1 << 7;
    pub(super) const PORTS: u16 = 1 << 8;
    pub(super) const DIRECTION: u16 = 1 << 12;
    /// The rule was written as one of `state`, which is for who reads it.
    pub(super) const ALIAS: u16 = 1 << 13;
    pub(super) const ALL: u16 = ALIAS * 2 - 1;
}

/// The states only `conntrack` has: that the source or the destination was changed.
const STATE_SNAT: u32 = 1 << 6;
const STATE_DNAT: u32 = 1 << 7;
/// `XT_CONNTRACK_STATE_INVALID`.
const STATE_INVALID: u32 = 1;

impl Connection {
    fn read(info: &Info<'_>, revision: u32, v4: bool) -> Result<Self, Errno> {
        let (wanted, inverted) = (info.half(146), info.half(148));
        if wanted & !asks::ALL != 0 {
            return Err(Errno::EINVAL);
        }
        let asked = |flag: u16| (wanted & flag != 0).then_some(inverted & flag != 0);
        let (state, status) = if revision == 1 {
            (u32::from(info.byte(150)), u32::from(info.byte(151)))
        } else {
            (u32::from(info.half(150)), u32::from(info.half(152)))
        };
        let net = |at: usize| {
            let invert = asked(asks::NETS << at)?;
            Some((info.ip(at * 32, v4), info.ip(at * 32 + 16, v4), invert))
        };
        let ports = |at: usize| {
            let invert = asked(asks::PORTS << at)?;
            let first = 138 + at * 2;
            // The last revision has ranges, and its numbers as the machine has them.
            let range = if revision == 3 {
                (info.half(first), info.half(154 + at * 2))
            } else {
                (info.port(first), info.port(first))
            };
            Some((range, invert))
        };
        Ok(Self {
            state: asked(asks::STATE).map(|invert| (state, invert)),
            status: asked(asks::STATUS).map(|invert| (status, invert)),
            proto: asked(asks::PROTO).map(|invert| (info.half(136).to_le_bytes()[0], invert)),
            expires: asked(asks::EXPIRES).map(|invert| (info.word(128), info.word(132), invert)),
            begins: asked(asks::DIRECTION).map(|invert| !invert),
            nets: [net(0), net(1), net(2), net(3)],
            ports: [ports(0), ports(1), ports(2), ports(3)],
        })
    }

    fn is(&self, seen: &Seen<'_>) -> bool {
        if let Some((states, invert)) = self.state {
            let state = seen.tracked.map_or(STATE_INVALID, |tracked| {
                let status = tracked.entry.status.get();
                let changed = |bit, state| if status & bit != 0 { state } else { 0 };
                tracked.state() | changed(SRC_NAT, STATE_SNAT) | changed(DST_NAT, STATE_DNAT)
            });
            if (states & state != 0) == invert {
                return false;
            }
        }
        let Some(tracked) = seen.tracked else {
            return self.state.is_some();
        };
        let entry = &tracked.entry;
        let (original, reply): (Tuple, Tuple) = (entry.original, entry.reply.get());
        let ends = [original.src, original.dst, reply.src, reply.dst];
        let left = entry.until.get().tv_sec.saturating_sub(seen.now.tv_sec);
        let left = u32::try_from(left.max(0)).unwrap_or(u32::MAX);
        self.begins.is_none_or(|begins| begins != tracked.reply)
            && (self.status)
                .is_none_or(|(wanted, invert)| (wanted & entry.status.get() != 0) != invert)
            && (self.proto).is_none_or(|(proto, invert)| (proto == original.proto) != invert)
            && (self.expires)
                .is_none_or(|(least, most, invert)| (least..=most).contains(&left) != invert)
            && (self.nets.iter().zip(&ends))
                .all(|(net, end)| net.is_none_or(|net| in_net(end.ip(), net)))
            && (self.ports.iter().zip(&ends))
                .all(|(ports, end)| ports.is_none_or(|ports| in_ports(end.port(), ports)))
    }
}

/// Which ports `multiport` looks at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum End {
    Source,
    Destination,
    Either,
}

#[derive(Debug, Clone)]
pub(crate) enum Match {
    /// The kinds of address the source and the destination may have, whether they are to be of
    /// another, and whether only those of the interface it came in by, or leaves by, count.
    AddressType {
        source: (u16, bool),
        destination: (u16, bool),
        input: bool,
        output: bool,
    },
    Always,
    Never,
    TrackMark(u32, u32, bool),
    Connection(Box<Connection>),
    /// The type and the codes.
    Icmp(u8, (u8, u8), bool),
    Between(
        Option<(IpAddr, IpAddr, bool)>,
        Option<(IpAddr, IpAddr, bool)>,
    ),
    Length(u16, u16, bool),
    /// What is left of it, and when that was so; what one packet takes and how much there can be.
    Limit {
        left: Rc<Cell<(Timespec, u64)>>,
        cost: u64,
        most: u64,
    },
    Mark(u32, u32, bool),
    Multiport(End, Vec<(u16, u16)>, bool),
    Owner {
        user: Option<(u32, u32, bool)>,
        group: Option<(u32, u32, bool)>,
        /// Whether there is to be a socket at all.
        socket: Option<bool>,
    },
    /// `PACKET_HOST` and the like.
    Kind(u32, bool),
    /// One of every so many, and how many there were.
    Nth(u32, u32, Rc<Cell<u32>>, bool),
    /// By chance: so many of 2^31.
    Chance(u32, Rc<Cell<u32>>, bool),
    Tcp {
        source: Ports,
        destination: Ports,
        option: Option<(u8, bool)>,
        /// The flags that count, and those that are to be there.
        flags: (u8, u8, bool),
    },
    Udp {
        source: Ports,
        destination: Ports,
    },
}

/// Microseconds one unit of `xt_rateinfo.avg` stands for: it counts ten-thousandths of a second.
const RATE_UNIT: u64 = 100;

impl Match {
    pub(crate) fn read(family: u8, name: &str, revision: u32, info: &[u8]) -> Result<Self, Errno> {
        let info = &module(&MATCHES, family, name, revision, info)?;
        let v4 = family == IPV4;
        Ok(match (name, revision) {
            ("addrtype", 0) => Self::AddressType {
                source: (info.half(0), info.word(4) != 0),
                destination: (info.half(2), info.word(8) != 0),
                input: false,
                output: false,
            },
            ("addrtype", _) => {
                let flags = info.word(4);
                // Of one interface or of the other, not of both.
                if flags & 0xc == 0xc {
                    return Err(Errno::EINVAL);
                }
                Self::AddressType {
                    source: (info.half(0), flags & 1 != 0),
                    destination: (info.half(2), flags & 2 != 0),
                    input: flags & 4 != 0,
                    output: flags & 8 != 0,
                }
            }
            ("connmark", _) => Self::TrackMark(info.word(0), info.word(4), info.byte(8) != 0),
            ("conntrack", _) => Self::Connection(Box::new(Connection::read(info, revision, v4)?)),
            ("state", _) => Self::Connection(Box::new(Connection {
                state: Some((info.word(0), false)),
                ..Connection::default()
            })),
            ("icmp" | "icmp6", _) => {
                if info.byte(3) & !1 != 0 {
                    return Err(Errno::EINVAL);
                }
                let codes = (info.byte(1), info.byte(2));
                Self::Icmp(info.byte(0), codes, info.byte(3) & 1 != 0)
            }
            ("iprange", _) => {
                let flags = info.byte(64);
                let range = |at: usize, asked: u8, invert: u8| {
                    (flags & asked != 0)
                        .then(|| (info.ip(at, v4), info.ip(at + 16, v4), flags & invert != 0))
                };
                Self::Between(range(0, 1, 0x10), range(32, 2, 0x20))
            }
            ("length", _) => Self::Length(info.half(0), info.half(2), info.byte(4) != 0),
            ("limit", _) => {
                let (average, burst) = (u64::from(info.word(0)), u64::from(info.word(4)));
                if average == 0 || burst == 0 {
                    return Err(Errno::ERANGE);
                }
                let cost = average * RATE_UNIT;
                let most = cost.saturating_mul(burst);
                Self::Limit {
                    left: Rc::new(Cell::new((Timespec::default(), most))),
                    cost,
                    most,
                }
            }
            ("mark", _) => Self::Mark(info.word(0), info.word(4), info.byte(8) != 0),
            ("multiport", _) => {
                let end = match info.byte(0) {
                    0 => End::Source,
                    1 => End::Destination,
                    2 => End::Either,
                    _ => return Err(Errno::EINVAL),
                };
                let count = usize::from(info.byte(1));
                if count > 15 {
                    return Err(Errno::EINVAL);
                }
                let port = |at: usize| info.half(2 + at * 2);
                let mut ports = Vec::new();
                let mut at = 0;
                while at < count {
                    // A port with this mark begins a range, which the next ends.
                    let ranged = info.byte(32 + at) != 0 && at + 1 < count;
                    ports.push((port(at), port(at + usize::from(ranged))));
                    at += 1 + usize::from(ranged);
                }
                Self::Multiport(end, ports, info.byte(47) != 0)
            }
            ("owner", _) => {
                let (asked, inverted) = (info.byte(16), info.byte(17));
                let range = |at: usize, flag: u8| {
                    (asked & flag != 0)
                        .then(|| (info.word(at), info.word(at + 4), inverted & flag != 0))
                };
                Self::Owner {
                    user: range(0, 1),
                    group: range(8, 2),
                    socket: (asked & 4 != 0).then_some(inverted & 4 == 0),
                }
            }
            // A packet that only crosses a bridge is not shown to these rules, so that none came
            // in or leaves by a port of one.
            ("physdev", _) if info.byte(65) & !info.byte(64) != 0 => Self::Never,
            ("pkttype", _) => Self::Kind(info.word(0), info.word(4) != 0),
            ("statistic", _) => {
                let invert = match info.half(2) {
                    0 => false,
                    1 => true,
                    _ => return Err(Errno::EINVAL),
                };
                match info.half(0) {
                    0 => Self::Chance(info.word(4), Rc::new(Cell::new(0x9e37_79b9)), invert),
                    1 => {
                        let seen = Rc::new(Cell::new(info.word(12)));
                        Self::Nth(info.word(4), info.word(8), seen, invert)
                    }
                    _ => return Err(Errno::EINVAL),
                }
            }
            ("tcp", _) => {
                let invert = info.byte(11);
                if invert & !0xf != 0 {
                    return Err(Errno::EINVAL);
                }
                let option = info.byte(8);
                Self::Tcp {
                    source: (info.ports(0), invert & 1 != 0),
                    destination: (info.ports(4), invert & 2 != 0),
                    option: (option != 0).then_some((option, invert & 8 != 0)),
                    flags: (info.byte(9), info.byte(10), invert & 4 != 0),
                }
            }
            ("udp", _) => {
                let invert = info.byte(8);
                if invert & !3 != 0 {
                    return Err(Errno::EINVAL);
                }
                Self::Udp {
                    source: (info.ports(0), invert & 1 != 0),
                    destination: (info.ports(4), invert & 2 != 0),
                }
            }
            // A comment, or what is so of every packet.
            _ => Self::Always,
        })
    }

    /// Whether a packet is one the rule is for.
    pub(crate) fn is(&self, seen: &Seen<'_>, mark: u32) -> bool {
        let body = seen.packet.get(seen.ip.body..).unwrap_or(&[]);
        // Only the first fragment has the header of what is in the packet.
        let first = seen.ip.fragment.is_none_or(|(_, at, _)| at == 0);
        let ports = || {
            let both = body.get(..4).filter(|_| first)?;
            let port = |at: usize| u16::from_be_bytes([both[at], both[at + 1]]);
            Some((port(0), port(2)))
        };
        match self {
            Self::Always => true,
            Self::Never => false,
            Self::AddressType {
                source,
                destination,
                input,
                output,
            } => {
                let device = match (input, output) {
                    (true, _) => seen.input,
                    (_, true) => seen.output,
                    _ => None,
                };
                let device = device.map(|(index, _)| index);
                let is = |ip, (kinds, invert): (u16, bool)| {
                    let kind = (seen.address_type)(ip, device);
                    let of = u32::from(kinds) & 1_u32.checked_shl(kind.into()).unwrap_or(0) != 0;
                    kinds == 0 || of != invert
                };
                is(seen.ip.src, *source) && is(seen.ip.dst, *destination)
            }
            Self::TrackMark(wanted, mask, invert) => seen
                .tracked
                .is_some_and(|tracked| (tracked.entry.mark.get() & mask == *wanted) != *invert),
            Self::Connection(asked) => asked.is(seen),
            Self::Icmp(kind, (least, most), invert) => {
                let Some(&[is, code]) = body.get(..2).filter(|_| first) else {
                    return false;
                };
                let any = *kind == 0xff && seen.ip.proto == ICMP;
                (any || is == *kind && (*least..=*most).contains(&code)) != *invert
                    && matches!(seen.ip.proto, ICMP | ICMPV6)
            }
            Self::Between(source, destination) => {
                let is = |ip: IpAddr, range: &Option<(IpAddr, IpAddr, bool)>| {
                    range.is_none_or(|(first, last, invert)| (first <= ip && ip <= last) != invert)
                };
                is(seen.ip.src, source) && is(seen.ip.dst, destination)
            }
            Self::Length(least, most, invert) => {
                let length = u16::try_from(seen.packet.len()).unwrap_or(u16::MAX);
                (*least..=*most).contains(&length) != *invert
            }
            Self::Limit { left, cost, most } => {
                let (last, had) = left.get();
                let now = seen.now;
                let gone =
                    (now.tv_sec - last.tv_sec) * 1_000_000 + (now.tv_nsec - last.tv_nsec) / 1000;
                let has = had
                    .saturating_add(u64::try_from(gone).unwrap_or(0))
                    .min(*most);
                let enough = has >= *cost;
                left.set((now, if enough { has - cost } else { has }));
                enough
            }
            Self::Mark(wanted, mask, invert) => (mark & mask == *wanted) != *invert,
            Self::Multiport(end, wanted, invert) => {
                let Some((from, to)) = ports() else {
                    return false;
                };
                let has = |port| wanted.iter().any(|(a, b)| (*a..=*b).contains(&port));
                let is = match end {
                    End::Source => has(from),
                    End::Destination => has(to),
                    End::Either => has(from) || has(to),
                };
                is != *invert
            }
            Self::Owner {
                user,
                group,
                socket,
            } => {
                let Some((uid, gid)) = seen.owner else {
                    // Without a socket only a rule that asks for none is for it.
                    return *socket == Some(false)
                        || socket.is_none()
                            && user.is_none_or(|(_, _, invert)| invert)
                            && group.is_none_or(|(_, _, invert)| invert);
                };
                let is = |id: u32, range: &Option<(u32, u32, bool)>| {
                    range.is_none_or(|(first, last, invert)| (first..=last).contains(&id) != invert)
                };
                *socket != Some(false) && is(uid, user) && is(gid, group)
            }
            Self::Kind(wanted, invert) => {
                // To this machine, to all on the link, or to a group.
                let kind = match (seen.address_type)(seen.ip.dst, None) {
                    super::fib::BROADCAST => 1,
                    super::fib::MULTICAST => 2,
                    _ => 0,
                };
                (kind == *wanted) != *invert
            }
            Self::Nth(every, packet, count, invert) => {
                let next = if count.get() >= *every {
                    0
                } else {
                    count.get() + 1
                };
                count.set(next);
                (next == *packet) != *invert
            }
            Self::Chance(wanted, state, invert) => {
                // The state of a generator by Marsaglia: nothing is to be kept from anybody.
                let mut x = state.get();
                x ^= x << 13;
                x ^= x >> 17;
                x ^= x << 5;
                state.set(x);
                (x & 0x7fff_ffff < *wanted) != *invert
            }
            Self::Tcp {
                source,
                destination,
                option,
                flags: (mask, wanted, invert),
            } => {
                let (Some((from, to)), TCP) = (ports(), seen.ip.proto) else {
                    return false;
                };
                let Some(&[offset, flags]) = body.get(12..14) else {
                    return false;
                };
                let options = body.get(20..usize::from(offset >> 4) * 4).unwrap_or(&[]);
                in_ports(from, *source)
                    && in_ports(to, *destination)
                    && (flags & mask == *wanted) != *invert
                    && option.is_none_or(|(kind, invert)| has_option(options, kind) != invert)
            }
            Self::Udp {
                source,
                destination,
            } => {
                let (Some((from, to)), UDP) = (ports(), seen.ip.proto) else {
                    return false;
                };
                in_ports(from, *source) && in_ports(to, *destination)
            }
        }
    }
}

/// Whether the option `kind` is among those of a TCP header.
fn has_option(mut options: &[u8], kind: u8) -> bool {
    while let Some(&one) = options.first() {
        if one == kind {
            return true;
        }
        // Padding has no length.
        let length = match options.get(1) {
            _ if one < 2 => 1,
            Some(&length) => usize::from(length).max(1),
            None => return false,
        };
        options = options.get(length..).unwrap_or(&[]);
    }
    false
}

#[derive(Debug, Clone, Copy)]
pub(crate) enum Target {
    /// What is only for who watches: a log, or the checksums of hardware.
    Nothing,
    /// The mark becomes what these bits leave of it, with those turned around.
    Mark {
        clear: u32,
        turn: u32,
    },
    /// The same of the connection's.
    TrackMark {
        clear: u32,
        turn: u32,
    },
    /// The mark of the packet is kept with the connection, or taken from there: which bits of
    /// the connection's and of the packet's count, and how far they are moved.
    Save(u32, u32, Shift),
    Restore(u32, u32, Shift),
    Translate(Side, Range),
    Masquerade(Option<(u16, u16)>),
    Redirect(Option<(u16, u16)>),
    Refuse(Refusal),
}

/// Bits to the left, or with the mark to the right.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Shift(bool, u8);

impl Shift {
    fn of(self, value: u32) -> u32 {
        let Self(right, by) = self;
        let moved = if right {
            value.checked_shr(by.into())
        } else {
            value.checked_shl(by.into())
        };
        moved.unwrap_or(0)
    }
}

/// `NF_NAT_RANGE_*`.
const RANGE_IPS: u32 = 1;
const RANGE_PORTS: u32 = 2;

impl Target {
    pub(crate) fn read(family: u8, name: &str, revision: u32, info: &[u8]) -> Result<Self, Errno> {
        let info = &module(&TARGETS, family, name, revision, info)?;
        let v4 = family == IPV4;
        let range = || -> Result<Range, Errno> {
            // Of the first structures there could once be more than one.
            let old = v4 && revision == 0;
            if old && info.word(0) != 1 {
                return Err(Errno::EINVAL);
            }
            let (flags, ips, ports) = if old {
                (info.word(4), (8, 12), 16)
            } else {
                (info.word(0), (4, 20), 36)
            };
            let ports = (info.port(ports), info.port(ports + 2));
            Ok(Range {
                ip: (flags & RANGE_IPS != 0).then(|| (info.ip(ips.0, v4), info.ip(ips.1, v4))),
                ports: (flags & RANGE_PORTS != 0).then_some(ports),
            })
        };
        Ok(match (name, revision) {
            ("SNAT", _) => Self::Translate(Side::Source, range()?),
            ("DNAT", _) => Self::Translate(Side::Destination, range()?),
            ("MASQUERADE", _) => Self::Masquerade(range()?.ports),
            ("REDIRECT", _) => Self::Redirect(range()?.ports),
            ("MARK", _) => Self::Mark {
                clear: info.word(4),
                turn: info.word(0),
            },
            ("CONNMARK", _) => {
                let (mark, of_track, of_packet) = (info.word(0), info.word(4), info.word(8));
                let (shift, mode) = if revision == 2 {
                    (Shift(info.byte(12) != 0, info.byte(13)), info.byte(14))
                } else {
                    (Shift(false, 0), info.byte(12))
                };
                match mode {
                    0 => Self::TrackMark {
                        clear: of_track,
                        turn: mark,
                    },
                    1 => Self::Save(of_track, of_packet, shift),
                    2 => Self::Restore(of_track, of_packet, shift),
                    _ => return Err(Errno::EINVAL),
                }
            }
            ("REJECT", _) if v4 => match info.word(0) {
                kind @ 0..=3 => Self::Refuse(Refusal::Unreachable(kind.to_le_bytes()[0])),
                5 => Self::Refuse(Refusal::Unreachable(9)),
                6 => Self::Refuse(Refusal::Unreachable(10)),
                7 => Self::Refuse(Refusal::Reset),
                8 => Self::Refuse(Refusal::Unreachable(13)),
                // An answer to an echo was once a way to refuse it.
                _ => return Err(Errno::EINVAL),
            },
            ("REJECT", _) => match info.word(0) {
                kind @ 0..=4 => Self::Refuse(Refusal::Unreachable(kind.to_le_bytes()[0])),
                6 => Self::Refuse(Refusal::Reset),
                7 => Self::Refuse(Refusal::Unreachable(5)),
                8 => Self::Refuse(Refusal::Unreachable(6)),
                _ => return Err(Errno::EINVAL),
            },
            _ => Self::Nothing,
        })
    }

    /// What becomes of a packet where that is decided here; else the next expression is asked.
    pub(crate) fn run(&self, seen: &Seen<'_>, mark: &mut u32) -> Option<Fate> {
        let of_track = || seen.tracked.map(|tracked| &tracked.entry.mark);
        match *self {
            Self::Nothing => {}
            Self::Mark { clear, turn } => *mark = *mark & !clear ^ turn,
            Self::TrackMark { clear, turn } => {
                if let Some(kept) = of_track() {
                    kept.set(kept.get() & !clear ^ turn);
                }
            }
            Self::Save(of_connection, of_packet, shift) => {
                if let Some(kept) = of_track() {
                    kept.set(kept.get() & !of_connection ^ shift.of(*mark & of_packet));
                }
            }
            Self::Restore(of_connection, of_packet, shift) => {
                if let Some(kept) = of_track() {
                    *mark = *mark & !of_packet ^ shift.of(kept.get() & of_connection);
                }
            }
            Self::Translate(side, range) => return Some(Fate::Translate(side, range)),
            Self::Masquerade(ports) => return Some(Fate::Masquerade(ports)),
            Self::Redirect(ports) => return Some(Fate::Redirect(ports)),
            Self::Refuse(how) => return Some(Fate::Refuse(how)),
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_newest_revision_is_told_and_others_are_refused() {
        assert_eq!(newest(IPV4, "conntrack", 1, false), Ok(3));
        assert_eq!(newest(IPV6, "addrtype", 1, false), Ok(1));
        let refused = [
            (IPV4, "conntrack", 0, false, Errno::EPROTONOSUPPORT),
            (IPV6, "addrtype", 0, false, Errno::EPROTONOSUPPORT),
            (IPV4, "MASQUERADE", 0, false, Errno::ENOENT),
            (IPV4, "set", 0, false, Errno::ENOENT),
            (IPV4, "", 0, true, Errno::ENOENT),
        ];
        for (family, name, revision, target, errno) in refused {
            assert_eq!(newest(family, name, revision, target), Err(errno), "{name}");
        }
    }

    #[test]
    fn no_structure_of_any_length_or_content_is_more_than_refused() {
        for family in [IPV4, IPV6] {
            for (name, _, revision, size) in MATCHES.iter().chain(&TARGETS) {
                for fill in [0, 1, 7, 0xff] {
                    for length in [0, size - size.min(&1), *size, size.next_multiple_of(ALIGN)] {
                        let info = vec![fill; length];
                        let _ = Match::read(family, name, *revision, &info);
                        let _ = Target::read(family, name, *revision, &info);
                    }
                }
            }
        }
    }

    #[test]
    fn an_option_is_found_past_others_and_a_broken_one_ends_the_search() {
        assert!(has_option(&[1, 1, 3, 3, 7, 2, 4, 5, 180], 2));
        assert!(!has_option(&[3, 3, 7], 2));
        assert!(!has_option(&[3, 0, 3], 2));
        assert!(!has_option(&[3], 2));
    }
}
