//! The connections a network namespace keeps track of, as Linux's conntrack, and the change of
//! their addresses, its NAT.
//!
//! An entry has two tuples: how the packets of the one who began look where they come in, and
//! how the answers look where those come in. What the two differ in is what is translated: an
//! answer comes to the address the packets were given on their way out, and from the one they
//! were sent on to. An entry is made where a packet comes in and is found by both its tuples
//! once the packet has left, or is taken by a socket.

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::net::{IpAddr, SocketAddr};
use std::rc::Rc;

use super::packet::{self, ICMP, ICMPV6, Ip, RST, TCP, UDP, echo};
use crate::abi::Timespec;
use crate::socket::room::{Room, Share};
use crate::time::add;

/// The entries a namespace may have, `net.netfilter.nf_conntrack_max`.
pub(super) const ENTRIES_MAX: usize = 65_536;

/// `IPS_*`: what is known of a connection.
pub(crate) const SEEN_REPLY: u32 = 1 << 1;
pub(crate) const ASSURED: u32 = 1 << 2;
pub(crate) const CONFIRMED: u32 = 1 << 3;
pub(crate) const SRC_NAT: u32 = 1 << 4;
pub(crate) const DST_NAT: u32 = 1 << 5;
const SRC_NAT_DONE: u32 = 1 << 7;
const DST_NAT_DONE: u32 = 1 << 8;

/// One way the packets of a connection look: for an echo both ports are its number.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct Tuple {
    pub(crate) proto: u8,
    pub(crate) src: SocketAddr,
    pub(crate) dst: SocketAddr,
}

impl Tuple {
    pub(crate) fn of(bytes: &[u8], ip: &Ip) -> Self {
        let (from, to) = ip.ports(bytes).unwrap_or((0, 0));
        Self {
            proto: ip.proto,
            src: SocketAddr::new(ip.src, from),
            dst: SocketAddr::new(ip.dst, to),
        }
    }

    fn reversed(self) -> Self {
        Self {
            src: self.dst,
            dst: self.src,
            ..self
        }
    }
}

#[derive(Debug)]
pub(crate) struct Entry {
    pub(crate) id: u32,
    pub(crate) original: Tuple,
    pub(crate) reply: Cell<Tuple>,
    pub(crate) status: Cell<u32>,
    pub(crate) mark: Cell<u32>,
    pub(crate) until: Cell<Timespec>,
    /// Both ends of a TCP connection have ended, or one broke it off.
    pub(super) over: Cell<bool>,
}

/// `IP_CT_*` of a packet: which way it goes, and whether the connection is new.
#[derive(Debug, Clone)]
pub(crate) struct Tracked {
    pub(crate) entry: Rc<Entry>,
    /// It goes the way of the answers.
    pub(crate) reply: bool,
    /// It is an error about a packet of the connection, and not of it.
    pub(crate) related: bool,
}

impl Tracked {
    /// `NF_CT_STATE_BIT`: established 2, related 4, new 8.
    pub(crate) fn state(&self) -> u32 {
        if self.related {
            4
        } else if self.reply || self.entry.status.get() & SEEN_REPLY != 0 {
            2
        } else {
            8
        }
    }
}

/// Which of the addresses is changed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Side {
    Source,
    Destination,
}

/// What a rule has an address changed to: an address, or the one it has, and a port of a
/// range, or the one it has if that is free.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Range {
    pub(crate) ip: Option<(IpAddr, IpAddr)>,
    pub(crate) ports: Option<(u16, u16)>,
}

#[derive(Debug, Default)]
pub(crate) struct Table {
    known: RefCell<BTreeMap<Tuple, (Rc<Entry>, bool)>>,
    /// What they take of what all namespaces have for such things.
    share: RefCell<Option<Share>>,
    last: Cell<u32>,
    swept: Cell<Option<Timespec>>,
}

impl Table {
    pub(crate) fn within(room: &Rc<Room>) -> Self {
        Self {
            share: RefCell::new(Some(room.share())),
            ..Self::default()
        }
    }

    fn sweep(&self, now: Timespec) {
        (self.known.borrow_mut()).retain(|_, (entry, _)| entry.until.get() > now);
        self.swept.set(Some(now));
    }

    /// Every connection there is now, by what the packets of who began look like.
    pub(super) fn entries(&self, now: Timespec) -> Vec<Rc<Entry>> {
        let known = self.known.borrow();
        let first = known.values().filter(|(_, reply)| !reply);
        let first = first.map(|(entry, _)| entry);
        (first.filter(|entry| entry.until.get() > now).cloned()).collect()
    }

    /// How many there are, with those whose time is up and that nobody looked for since.
    pub(super) fn count(&self) -> usize {
        self.known.borrow().len() / 2
    }

    /// The connection one of whose tuples this is.
    pub(super) fn known_as(&self, tuple: &Tuple, now: Timespec) -> Option<Rc<Entry>> {
        self.find(tuple, now).map(|found| found.entry)
    }

    /// Has the next packet of these connections begin a new one.
    pub(super) fn forget(&self, which: impl Fn(&Entry) -> bool) {
        (self.known.borrow_mut()).retain(|_, (entry, _)| !which(entry));
    }

    /// Whether there is room for one more connection, found by two tuples.
    fn has_room(&self) -> bool {
        let wanted = self.known.borrow().len() + 2;
        let mut share = self.share.borrow_mut();
        wanted <= 2 * ENTRIES_MAX && share.as_mut().is_none_or(|share| share.fit(wanted * EACH))
    }

    fn find(&self, tuple: &Tuple, now: Timespec) -> Option<Tracked> {
        let known = self.known.borrow();
        let (entry, reply) = known.get(tuple)?;
        (entry.until.get() > now).then(|| Tracked {
            entry: Rc::clone(entry),
            reply: *reply,
            related: false,
        })
    }

    /// The connection a packet that comes in is of, or a new one. `None` for what is of none,
    /// which is invalid: a fragment, an echo's answer nobody asked for, a broken message.
    pub(crate) fn track(&self, bytes: &[u8], ip: &Ip, now: Timespec) -> Option<Tracked> {
        if matches!(ip.proto, ICMP | ICMPV6) {
            let message = bytes.get(ip.body..ip.end).filter(|body| body.len() >= 8)?;
            match echo(ip.proto, message[0]) {
                Some(true) => {}
                Some(false) => return self.find(&Tuple::of(bytes, ip), now),
                None => {
                    // An error carries the packet it is about, which went the other way.
                    let about = Ip::read_part(&message[8..])?;
                    let tuple = Tuple::of(&message[8..], &about).reversed();
                    let found = self.find(&tuple, now)?;
                    return Some(Tracked {
                        related: true,
                        ..found
                    });
                }
            }
        }
        let tuple = Tuple::of(bytes, ip);
        if let Some(found) = self.find(&tuple, now) {
            self.follow(&found, bytes, ip, now);
            return Some(found);
        }
        let after = |wait| {
            let swept = self.swept.get();
            swept.is_none_or(|swept| add(swept, wait) <= now)
        };
        if after(SWEEP) {
            self.sweep(now);
        }
        // A full table is not gone through again for every packet there is no room for.
        if !self.has_room() {
            if !after(SWEEP_FULL) {
                return None;
            }
            self.sweep(now);
            if !self.has_room() {
                return None;
            }
        }
        self.last.set(self.last.get().wrapping_add(1));
        let entry = Entry {
            id: self.last.get(),
            original: tuple,
            reply: Cell::new(tuple.reversed()),
            status: Cell::new(0),
            mark: Cell::new(0),
            until: Cell::new(add(now, life(ip.proto, false))),
            over: Cell::new(false),
        };
        Some(Tracked {
            entry: Rc::new(entry),
            reply: false,
            related: false,
        })
    }

    /// Notes what one more packet says of its connection, and that it lives on.
    fn follow(&self, found: &Tracked, bytes: &[u8], ip: &Ip, now: Timespec) {
        let entry = &found.entry;
        if found.reply {
            entry.status.set(entry.status.get() | SEEN_REPLY);
        } else if entry.status.get() & SEEN_REPLY != 0 {
            entry.status.set(entry.status.get() | ASSURED);
        }
        if ip.proto == TCP {
            let flags = bytes.get(ip.body + 13).copied().unwrap_or(0);
            if flags & (packet::FIN | RST) != 0 {
                entry.over.set(true);
            } else if flags & packet::SYN != 0 {
                entry.over.set(false);
            }
        }
        let lives = entry.status.get() & SEEN_REPLY != 0 && !entry.over.get();
        entry.until.set(add(now, life(ip.proto, lives)));
    }

    /// The packet has left or was taken, so its connection is known from now on.
    pub(crate) fn confirm(&self, tracked: &Tracked) {
        let entry = &tracked.entry;
        if entry.status.get() & CONFIRMED != 0 {
            return;
        }
        entry.status.set(entry.status.get() | CONFIRMED);
        let mut known = self.known.borrow_mut();
        known.insert(entry.original, (Rc::clone(entry), false));
        known.insert(entry.reply.get(), (Rc::clone(entry), true));
    }

    /// Whether `side` of the connection was decided, by a rule or by there being none.
    pub(crate) fn decided(&self, entry: &Entry, side: Side) -> bool {
        entry.status.get() & done(side) != 0
    }

    /// Has one address of a new connection changed to one of `range`, or with none leaves it
    /// but for a port that another connection has. Says whether a free one was found.
    pub(crate) fn translate(&self, entry: &Entry, side: Side, range: Option<Range>) -> bool {
        if self.decided(entry, side) {
            return true;
        }
        // As the packets look once they were changed.
        let now = entry.reply.get().reversed();
        let at = match side {
            Side::Source => now.src,
            Side::Destination => now.dst,
        };
        let ip = range
            .and_then(|range| range.ip)
            .map_or(at.ip(), |(first, last)| {
                pick(first, last, entry.original.src.ip())
            });
        let changed = |port| {
            let to = SocketAddr::new(ip, port);
            let mut made = match side {
                Side::Source => Tuple { src: to, ..now },
                Side::Destination => Tuple { dst: to, ..now },
            };
            // An echo has one number, which both ports are.
            if matches!(now.proto, ICMP | ICMPV6) {
                made.src.set_port(port);
                made.dst.set_port(port);
            }
            made
        };
        let free = |port| {
            let reply = changed(port).reversed();
            !self.known.borrow().contains_key(&reply) && reply != entry.original
        };
        let ported = matches!(now.proto, TCP | UDP | ICMP | ICMPV6);
        let ports = range.and_then(|range| range.ports).filter(|_| ported);
        let kept = ports.is_none_or(|(first, last)| (first..=last).contains(&at.port()));
        // Where a connection is sent on to, others may be sent too: who began them differs.
        let port = if kept && (side == Side::Destination || free(at.port())) {
            Some(at.port())
        } else {
            let (first, last) = ports.unwrap_or(if at.port() < 1024 && side == Side::Source {
                (600, 1023)
            } else {
                (1024, u16::MAX)
            });
            let span = u32::from(last.saturating_sub(first)) + 1;
            let start = if kept { u32::from(at.port()) % span } else { 0 };
            let rounds = std::iter::successors(Some(TRIES), |tries| Some(tries / 2));
            let rounds = rounds.take_while(|tries| *tries >= TRIES_LEAST).enumerate();
            // Where the next round begins differs from one connection to another.
            let places = rounds.flat_map(|(round, tries)| {
                let skip = entry.id.wrapping_mul(0x9e37_79b1).rotate_left(8) % span;
                let from = u64::from(start) + round as u64 * u64::from(skip);
                (0..tries.min(span)).map(move |step| (from + u64::from(step)) % u64::from(span))
            });
            places
                .filter_map(|place| first.checked_add(u16::try_from(place).ok()?))
                .find(|port| side == Side::Destination || !ported || free(*port))
        };
        let Some(port) = port else { return false };
        let changed = changed(port);
        entry.reply.set(changed.reversed());
        let differs = if changed == now {
            0
        } else if side == Side::Source {
            SRC_NAT
        } else {
            DST_NAT
        };
        entry.status.set(entry.status.get() | done(side) | differs);
        true
    }
}

/// The bytes one tuple of a connection is counted as.
const EACH: usize = 192;
/// The ports that are tried for one that is free, `NF_NAT_MAX_ATTEMPTS`: some in a row, and
/// then half as many from another place, down to [`TRIES_LEAST`].
const TRIES: u32 = 128;
const TRIES_LEAST: u32 = 16;

/// How often the entries whose time is up are looked for when there is no room, and otherwise.
const SWEEP_FULL: Timespec = Timespec {
    tv_sec: 1,
    tv_nsec: 0,
};
const SWEEP: Timespec = Timespec {
    tv_sec: 30,
    tv_nsec: 0,
};

fn done(side: Side) -> u32 {
    match side {
        Side::Source => SRC_NAT_DONE,
        Side::Destination => DST_NAT_DONE,
    }
}

/// How long a connection is remembered without a packet, as `nf_conntrack_*_timeout_*`.
fn life(proto: u8, lives: bool) -> Timespec {
    let seconds = match (proto, lives) {
        (TCP, true) => 432_000,
        (TCP, false) | (UDP, true) => 120,
        (UDP | ICMP | ICMPV6, _) => 30,
        _ => 600,
    };
    Timespec {
        tv_sec: seconds,
        tv_nsec: 0,
    }
}

/// An address of a range, always the same for one who begins.
fn pick(first: IpAddr, last: IpAddr, of: IpAddr) -> IpAddr {
    match (first, last, of) {
        (IpAddr::V4(first), IpAddr::V4(last), IpAddr::V4(of)) => {
            let (first, last) = (u32::from(first), u32::from(last));
            let span = last.saturating_sub(first).wrapping_add(1).max(1);
            IpAddr::V4((first + u32::from(of) % span).into())
        }
        _ => first,
    }
}

/// Writes the addresses and ports of `to` into a packet, and the checksums that go with them.
pub(crate) fn rewrite(bytes: &mut [u8], ip: &Ip, to: Tuple) {
    readdress(bytes, ip, to);
    packet::seal(bytes);
}

fn readdress(bytes: &mut [u8], ip: &Ip, to: Tuple) {
    match (to.src.ip(), to.dst.ip()) {
        (IpAddr::V4(src), IpAddr::V4(dst)) => {
            bytes[12..16].copy_from_slice(&src.octets());
            bytes[16..20].copy_from_slice(&dst.octets());
        }
        (IpAddr::V6(src), IpAddr::V6(dst)) => {
            bytes[8..24].copy_from_slice(&src.octets());
            bytes[24..40].copy_from_slice(&dst.octets());
        }
        _ => return,
    }
    if ip.ports(bytes).is_none() {
        return;
    }
    let at = ip.body;
    if matches!(ip.proto, ICMP | ICMPV6) {
        bytes[at + 4..at + 6].copy_from_slice(&to.src.port().to_be_bytes());
    } else {
        bytes[at..at + 2].copy_from_slice(&to.src.port().to_be_bytes());
        bytes[at + 2..at + 4].copy_from_slice(&to.dst.port().to_be_bytes());
    }
}

/// Changes one address of a packet to what its connection says it is on its way: of the one
/// who began, `side` itself, and of an answer, back, the other.
pub(crate) fn mangle(bytes: &mut [u8], tracked: &Tracked, side: Side) {
    let entry = &tracked.entry;
    let wanted = match (side, tracked.reply) {
        (Side::Source, false) | (Side::Destination, true) => SRC_NAT,
        (Side::Destination, false) | (Side::Source, true) => DST_NAT,
    };
    if entry.status.get() & wanted == 0 {
        return;
    }
    let Some(ip) = Ip::read(bytes) else { return };
    // How it is to look at the end of the way.
    let end = if tracked.reply {
        entry.original.reversed()
    } else {
        entry.reply.get().reversed()
    };
    let turn = |now: Tuple, end: Tuple, side: Side| match side {
        Side::Source => Tuple {
            src: end.src,
            ..now
        },
        Side::Destination => Tuple {
            dst: end.dst,
            ..now
        },
    };
    if tracked.related {
        // The error goes to who is told as the packets of its direction do, and what it is
        // about went the other way.
        let inner = ip.body + 8;
        if let Some(about) = Ip::read_part(&bytes[inner..]) {
            let now = Tuple::of(&bytes[inner..], &about);
            let other = if side == Side::Source {
                Side::Destination
            } else {
                Side::Source
            };
            let to = turn(now, end.reversed(), other);
            readdress(&mut bytes[inner..], &about, to);
            packet::seal_header(&mut bytes[inner..]);
        }
        let mut to = Tuple::of(bytes, &ip);
        match side {
            Side::Source if to.src.ip() == entry_side(tracked, side) => to.src.set_ip(end.src.ip()),
            Side::Source => {}
            Side::Destination => to.dst.set_ip(end.dst.ip()),
        }
        rewrite(bytes, &ip, to);
        return;
    }
    let mut to = turn(Tuple::of(bytes, &ip), end, side);
    if matches!(ip.proto, ICMP | ICMPV6) {
        // The number changes with the source of who began, and back with the destination.
        let port = match side {
            Side::Source => end.src.port(),
            Side::Destination => end.dst.port(),
        };
        to.src.set_port(port);
        to.dst.set_port(port);
    }
    rewrite(bytes, &ip, to);
}

/// The address `side` has before it is changed: of an error that one of the ends sent itself.
fn entry_side(tracked: &Tracked, side: Side) -> IpAddr {
    let now = if tracked.reply {
        tracked.entry.reply.get()
    } else {
        tracked.entry.original
    };
    match side {
        Side::Source => now.src.ip(),
        Side::Destination => now.dst.ip(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inet::packet::udp;

    const NOW: Timespec = Timespec {
        tv_sec: 10,
        tv_nsec: 0,
    };

    fn sock(text: &str) -> SocketAddr {
        text.parse().expect("an address")
    }

    fn datagram(from: &str, to: &str) -> Vec<u8> {
        let (from, to) = (sock(from), sock(to));
        let body = udp(from.port(), to.port(), b"data");
        packet::packet(from.ip(), to.ip(), UDP, 64, 0, &body)
    }

    fn ends(bytes: &[u8]) -> (String, String) {
        let ip = Ip::read(bytes).expect("a packet");
        assert!(packet::intact(bytes, &ip));
        let tuple = Tuple::of(bytes, &ip);
        (tuple.src.to_string(), tuple.dst.to_string())
    }

    fn range(ip: &str, ports: Option<(u16, u16)>) -> Option<Range> {
        let ip = ip.parse().expect("an address");
        Some(Range {
            ip: Some((ip, ip)),
            ports,
        })
    }

    fn track(table: &Table, bytes: &[u8]) -> Tracked {
        let ip = Ip::read(bytes).expect("a packet");
        table.track(bytes, &ip, NOW).expect("it is of one")
    }

    #[test]
    fn a_masqueraded_connection_gets_its_answers_and_another_a_port_of_its_own() {
        let table = Table::default();
        for (from, out) in [("10.0.0.2:5000", 5000), ("10.0.0.3:5000", 5001)] {
            let mut sent = datagram(from, "1.1.1.1:53");
            let tracked = track(&table, &sent);
            assert_eq!(tracked.state(), 8);
            assert!(table.translate(&tracked.entry, Side::Source, range("192.0.2.1", None)));
            mangle(&mut sent, &tracked, Side::Source);
            table.confirm(&tracked);
            let (source, _) = ends(&sent);
            assert!(source.starts_with("192.0.2.1:"));
            assert_eq!(source == "192.0.2.1:5000", out == 5000, "{source}");

            let mut answer = datagram("1.1.1.1:53", &source);
            let tracked = track(&table, &answer);
            assert!(tracked.reply && tracked.state() == 2);
            mangle(&mut answer, &tracked, Side::Destination);
            assert_eq!(ends(&answer), ("1.1.1.1:53".to_owned(), from.to_owned()));
        }
        assert_eq!(
            table
                .known
                .borrow()
                .values()
                .filter(|(_, reply)| !reply)
                .count(),
            2
        );
    }

    #[test]
    fn what_is_sent_on_is_answered_from_where_it_was_sent_to() {
        let table = Table::default();
        let mut sent = datagram("192.0.2.7:4000", "192.0.2.1:8080");
        let tracked = track(&table, &sent);
        let to = range("10.0.0.2", Some((80, 80)));
        assert!(table.translate(&tracked.entry, Side::Destination, to));
        mangle(&mut sent, &tracked, Side::Destination);
        assert_eq!(ends(&sent).1, "10.0.0.2:80");
        assert!(table.translate(&tracked.entry, Side::Source, None));
        table.confirm(&tracked);
        let mut answer = datagram("10.0.0.2:80", "192.0.2.7:4000");
        let tracked = track(&table, &answer);
        mangle(&mut answer, &tracked, Side::Source);
        assert_eq!(ends(&answer).0, "192.0.2.1:8080");
    }
}
