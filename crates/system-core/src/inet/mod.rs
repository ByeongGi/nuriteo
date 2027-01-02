//! The packets that go between network namespaces, and through bridges, tunnels and the rules of
//! nftables.
//!
//! Two sockets of one namespace hand each other their bytes directly, and the relay of the host
//! carries what goes out of the machine from the namespace there is from boot. Everything else
//! is packets, which this carries: from a socket by the routes of its namespace to an interface,
//! over it to another, and there to a socket or on by the routes. So is what a rule changes the
//! address of, or does not let through: whether one does is found out with the first packet of
//! a connection before it is made.
//!
//! Nothing here calls itself: what leaves one interface waits in [`Wire`] to come in by another,
//! and [`Stack::run`] takes one after the other until there are none, or too many, as in a loop
//! of bridges, whose rest waits for a tick.

pub(crate) mod conns;
pub(crate) mod fib;
pub(crate) mod icmp;
pub(crate) mod nfnl;
pub(crate) mod nft;
pub(crate) mod packet;
mod tap;
pub(crate) mod tcp;
pub(crate) mod track;
pub(crate) mod tun;
pub(crate) mod upper;
pub(crate) mod xt;

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::rc::{Rc, Weak};

use crate::abi::{Errno, Timespec};
use crate::host::Host;
use crate::socket::addr::{SockAddr, canonical};
use crate::socket::net::{ConnId, Net, Proto};
use crate::socket::netif::{
    ENTRY_BYTES, Interface, Link, NetNs, RELAY_INDEX, Way, count, link_local,
};
use crate::socket::queue::Record;
use crate::socket::room::{Room, Share};
use crate::socket::{Kind, Socket};
use crate::syscall::udp_header;
use crate::time::add;
use crate::vfs::Vfs;
use crate::wait::WaitKey;
use conns::Conn;
use fib::Flow;
use icmp::Trouble;
use nft::{Asked, Fate, Hook, Refusal, Seen};
use packet::{BROADCAST, ETH, ETH_ARP, ETH_IPV4, ETH_IPV6, ICMP, ICMPV6, Ip, Mac, TCP, UDP};
use track::{Range, Side, Tracked};

/// The steps that are taken at once to carry frames; the rest wait for a tick. To look at one
/// expression of a rule is one, and to carry a frame as many as [`FRAME_STEPS`].
const BUDGET: usize = 320_000;
const FRAME_STEPS: usize = 16;
/// The frames that may wait, past which the next are lost, and the bytes of all of them.
const FRAMES_MAX: usize = 16_384;
const FRAMES_BYTES_MAX: usize = 32 << 20;
/// The links one frame may go over without being looked at as a packet, past which it is
/// taken to go around: bridges that are joined twice have more of it with each round, and
/// there is no spanning tree that would keep them from it.
const HOPS_MAX: u8 = 32;
/// The bytes the tag of a VLAN adds to a frame.
const TAG: usize = 4;
/// The index of the loopback in every namespace.
pub(crate) const LOOPBACK: u32 = 1;
/// How long a bridge remembers behind which port an address is.
const LEARNED: i64 = 300;
/// How long a neighbour is known to be there, how often it is asked for, and how many times.
const REACHABLE: i64 = 30;
const ASK_AGAIN: i64 = 1;
/// How long after it is used one that may be gone is asked for.
const ASK_LATER: i64 = 5;
const ASKS: u32 = 3;
/// The packets that wait for the address of a neighbour, and the neighbours there may be.
const WAITING_MAX: usize = 64;
const WAITING_BYTES_MAX: usize = 65_536;
pub(crate) const NEIGHBOURS_MAX: usize = 1024;
/// How long the fragments of a packet wait for the rest, and how many packets may.
const REASSEMBLY: i64 = 30;
const PARTS_MAX: usize = 64;
/// The bytes of all of them, `net.ipv4.ipfrag_high_thresh`.
const PARTS_BYTES_MAX: usize = 4 << 20;

fn seconds(tv_sec: i64) -> Timespec {
    Timespec { tv_sec, tv_nsec: 0 }
}

/// What is known of a neighbour, `NUD_*`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Nud {
    Incomplete,
    Reachable,
    Stale,
    /// It was sent to again, and is asked about if nothing is heard of it soon.
    Delay,
    /// It is asked whether it is still there, and is thought to be.
    Probe,
    Failed,
    NoArp,
    Permanent,
}

impl Nud {
    const ALL: [(Self, u16); 8] = [
        (Self::Incomplete, 0x01),
        (Self::Reachable, 0x02),
        (Self::Stale, 0x04),
        (Self::Delay, 0x08),
        (Self::Probe, 0x10),
        (Self::Failed, 0x20),
        (Self::NoArp, 0x40),
        (Self::Permanent, 0x80),
    ];

    pub(crate) fn raw(self) -> u16 {
        let found = Self::ALL.iter().find(|(known, _)| *known == self);
        found.expect("every state is listed").1
    }

    pub(crate) fn of(raw: u16) -> Option<Self> {
        let found = Self::ALL.iter().find(|(_, known)| *known == raw);
        found.map(|(state, _)| *state)
    }
}

/// Who has an address on the link of an interface.
#[derive(Debug)]
pub(crate) struct Neighbour {
    pub(crate) mac: Option<Mac>,
    pub(crate) state: Nud,
    /// When it is asked again, or is no more known to be there.
    until: Option<Timespec>,
    tries: u32,
    /// What is to be sent to it once it is found.
    waiting: VecDeque<(Vec<u8>, Share)>,
}

impl Neighbour {
    pub(crate) fn known(mac: Mac) -> Self {
        Self {
            mac: Some(mac),
            state: Nud::Permanent,
            until: None,
            tries: 0,
            waiting: VecDeque::new(),
        }
    }
}

/// The fragments there are of a packet.
#[derive(Debug)]
struct Parts {
    until: Timespec,
    /// The first bytes, to the end of the header.
    header: Vec<u8>,
    /// What each carries, by where in the whole it begins; no two have a byte in common.
    pieces: BTreeMap<usize, Vec<u8>>,
    /// How long the whole is, once its last part is here.
    length: Option<usize>,
    /// What they take.
    share: Share,
    bytes: usize,
}

/// The packets of which not all fragments are here: by their ends, protocol and number.
#[derive(Debug, Default)]
pub(crate) struct Reassembly(BTreeMap<(IpAddr, IpAddr, u8, u32), Parts>);

impl Reassembly {
    /// Takes a fragment, and gives the whole packet if it was the last that was missing. One
    /// that is there already is of no use; one that says something else of the same place, or
    /// of the end, has the whole given up, as on Linux.
    fn take(&mut self, room: &Rc<Room>, bytes: &[u8], ip: &Ip, now: Timespec) -> Option<Vec<u8>> {
        /// What a piece is counted as besides its bytes.
        const PIECE: usize = 64;
        let (id, at, more) = ip.fragment?;
        self.0.retain(|_, parts| parts.until > now);
        let key = (ip.src, ip.dst, ip.proto, id);
        let piece = bytes.get(ip.body..ip.end)?;
        let end = at + piece.len();
        // An IPv6 one without the header that says it is a fragment.
        let header = if ip.src.is_ipv4() {
            ip.body
        } else {
            packet::V6
        };
        if piece.is_empty()
            || end > packet::PACKET_MAX - header
            || more && !piece.len().is_multiple_of(8)
        {
            self.0.remove(&key);
            return None;
        }
        let more_bytes = piece.len() + PIECE;
        while !self.0.contains_key(&key) && self.0.len() >= PARTS_MAX
            || self.0.values().map(|parts| parts.bytes).sum::<usize>() + more_bytes
                > PARTS_BYTES_MAX
        {
            self.forget_oldest();
        }
        let parts = self.0.entry(key).or_insert_with(|| Parts {
            until: add(now, seconds(REASSEMBLY)),
            header: Vec::new(),
            pieces: BTreeMap::new(),
            length: None,
            share: room.share(),
            bytes: 0,
        });
        if parts.pieces.get(&at).is_some_and(|known| known == piece) {
            return None;
        }
        let before = parts.pieces.range(..end).next_back();
        let overlaps = before.is_some_and(|(from, known)| from + known.len() > at);
        let past = match parts.length {
            Some(length) => end > length || !more,
            None => !more && parts.pieces.range(end..).next().is_some(),
        };
        if overlaps || past || !parts.share.fit(parts.bytes + more_bytes) {
            self.0.remove(&key);
            return None;
        }
        parts.bytes += more_bytes;
        if at == 0 {
            parts.header = bytes[..header].to_vec();
        }
        if !more {
            parts.length = Some(end);
        }
        parts.pieces.insert(at, piece.to_vec());
        let there: usize = parts.pieces.values().map(Vec::len).sum();
        // None overlap, so as many bytes as the whole has are all of them.
        if parts.header.is_empty() || parts.length != Some(there) {
            return None;
        }
        let parts = self.0.remove(&key)?;
        let mut whole = parts.header;
        for piece in parts.pieces.values() {
            whole.extend_from_slice(piece);
        }
        if ip.src.is_ipv4() {
            let total = u16::try_from(whole.len()).ok()?;
            whole[2..4].copy_from_slice(&total.to_be_bytes());
            whole[4..8].fill(0);
        } else {
            let total = u16::try_from(there).ok()?;
            whole[4..6].copy_from_slice(&total.to_be_bytes());
            whole[6] = ip.proto;
        }
        packet::seal_header(&mut whole);
        Some(whole)
    }

    fn forget_oldest(&mut self) {
        let oldest = self.0.iter().min_by_key(|(_, parts)| parts.until);
        if let Some(key) = oldest.map(|(key, _)| *key) {
            self.0.remove(&key);
        }
    }
}

/// Something that comes in by an interface.
#[derive(Debug)]
struct Frame {
    ns: Weak<NetNs>,
    device: u32,
    /// Whether it begins with an Ethernet header.
    link: bool,
    bytes: Vec<u8>,
    /// Of what comes from the namespace itself: its connection and its mark.
    tracked: Option<Tracked>,
    mark: u32,
    /// Whether the way it was sent by ends here: it is not looked for again by the address in
    /// the header, which is another where a program wrote the header itself.
    here: bool,
    /// The links it went over since it was sent.
    hops: u8,
    /// Nobody is shown that it comes in: it is a copy of what left.
    quiet: bool,
}

/// What is on its way, in every namespace.
#[derive(Debug, Default)]
pub(crate) struct Wire {
    frames: VecDeque<Frame>,
    /// The bytes of them all.
    bytes: usize,
    /// The links the frame went over that is carried now.
    hops: u8,
    /// What was done for it, in steps.
    steps: usize,
    conns: BTreeMap<ConnId, Conn>,
    /// The connections by the namespace they are of, 0 for those outside the machine, and
    /// their two ends, the one that is here first.
    flows: BTreeMap<(u64, SocketAddr, SocketAddr), ConnId>,
    /// The connections that may have something to send.
    dirty: BTreeSet<ConnId>,
    /// The connections of the host's relay, by the one here whose bytes each carries.
    outside: BTreeMap<ConnId, ConnId>,
    /// When something is to be done next in a namespace, by its number.
    alarms: BTreeMap<u64, (Timespec, Weak<NetNs>)>,
    /// There was more to carry than could be at once.
    late: Option<Timespec>,
    last_conn: u32,
    last_id: u32,
}

impl Wire {
    /// Whether nothing is to be done before the next timer.
    pub(crate) fn idle(&self) -> bool {
        self.late.is_some() || self.frames.is_empty() && self.dirty.is_empty()
    }

    /// When something is to be done next.
    pub(crate) fn next(&self) -> Option<Timespec> {
        let conns = self.conns.values().filter_map(Conn::timer);
        let alarms = self.alarms.values().map(|(at, _)| *at);
        conns.chain(alarms).chain(self.late).min()
    }

    fn push(&mut self, mut frame: Frame) {
        let bytes = self.bytes + frame.bytes.len();
        frame.hops = if frame.link { self.hops + 1 } else { 0 };
        let goes = frame.hops <= HOPS_MAX;
        if goes && self.frames.len() < FRAMES_MAX && bytes <= FRAMES_BYTES_MAX {
            self.bytes = bytes;
            self.frames.push_back(frame);
        }
    }

    fn pop(&mut self) -> Option<Frame> {
        let frame = self.frames.pop_front()?;
        self.bytes -= frame.bytes.len();
        Some(frame)
    }

    /// Has what a program wrote to a tunnel come in by its interface.
    pub(crate) fn written(&mut self, ns: &Rc<NetNs>, device: u32, link: bool, bytes: Vec<u8>) {
        self.push(Frame {
            ns: Rc::downgrade(ns),
            device,
            link,
            bytes,
            tracked: None,
            mark: 0,
            here: false,
            hops: 0,
            quiet: false,
        });
    }
}

/// What a sender says of a packet, besides what is in it.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Sent {
    pub(crate) from: Option<IpAddr>,
    pub(crate) to: IpAddr,
    pub(crate) proto: u8,
    pub(crate) ttl: u8,
    pub(crate) tos: u8,
    pub(crate) mark: u32,
    pub(crate) device: Option<u32>,
    /// The user and the group of the socket.
    pub(crate) owner: Option<(u32, u32)>,
    /// Who is here in the multicast group gets it too: `IP_MULTICAST_LOOP`.
    pub(crate) looped: bool,
    /// What is sent is as a program wrote it: its checksum too.
    pub(crate) written: bool,
}

impl Sent {
    /// What the kernel itself sends.
    pub(crate) fn own(from: Option<IpAddr>, to: IpAddr, proto: u8) -> Self {
        Self {
            from,
            to,
            proto,
            ttl: 64,
            tos: 0,
            mark: 0,
            device: None,
            owner: None,
            looped: true,
            written: false,
        }
    }

    /// What a socket sends from `from` to `to`.
    pub(crate) fn of(sock: &Socket, from: Option<IpAddr>, to: IpAddr, proto: u8) -> Self {
        let opts = &sock.opts;
        let (ttl, tos) = match to {
            _ if to.is_multicast() => (
                u32::from(opts.multicast[usize::from(to.is_ipv6())].ttl),
                if to.is_ipv4() { opts.tos } else { opts.tclass },
            ),
            IpAddr::V4(_) => (opts.ttl, opts.tos),
            IpAddr::V6(_) => (u32::try_from(opts.hops).unwrap_or(64), opts.tclass),
        };
        Self {
            ttl: u8::try_from(ttl).unwrap_or(64),
            tos: u8::try_from(tos & 0xff).unwrap_or(0),
            mark: sock.opts.mark,
            device: sock.opts.device,
            owner: Some((sock.cred.uid, sock.cred.gid)),
            looped: opts.multicast[usize::from(to.is_ipv6())].here,
            // Only of ICMPv6, whose checksum depends on the addresses, the kernel does it.
            written: sock.kind == Kind::Raw && proto != ICMPV6,
            ..Self::own(from, to, proto)
        }
    }
}

/// A packet on its way through a namespace.
#[derive(Debug, Clone)]
struct Parcel {
    bytes: Vec<u8>,
    ip: Ip,
    tracked: Option<Tracked>,
    mark: u32,
    owner: Option<(u32, u32)>,
}

impl Parcel {
    fn of(bytes: Vec<u8>) -> Option<Self> {
        let ip = Ip::read(&bytes)?;
        Some(Self {
            bytes,
            ip,
            tracked: None,
            mark: 0,
            owner: None,
        })
    }
}

enum Judged {
    Goes,
    Dropped,
    Refused(Refusal),
}

/// What carries the packets: the network and what of the kernel it needs.
pub(crate) struct Stack<'a> {
    pub(crate) net: &'a mut Net,
    pub(crate) vfs: &'a mut Vfs,
    pub(crate) host: &'a mut dyn Host,
    pub(crate) next_id: &'a mut u64,
    pub(crate) woken: &'a mut Vec<WaitKey>,
    pub(crate) now: Timespec,
}

impl Stack<'_> {
    /// Carries what there is to carry.
    pub(crate) fn run(&mut self) {
        let mut left = BUDGET;
        while self.net.wire.late.is_none() {
            if let Some(conn) = self.net.wire.dirty.pop_first() {
                self.pump(conn);
            } else if let Some(frame) = self.net.wire.pop() {
                self.net.wire.hops = frame.hops;
                self.receive(frame);
                self.net.wire.hops = 0;
            } else {
                break;
            }
            left = left.saturating_sub(FRAME_STEPS + std::mem::take(&mut self.net.wire.steps));
            if left == 0 {
                let soon = Timespec {
                    tv_sec: 0,
                    tv_nsec: 1_000_000,
                };
                self.net.wire.late = Some(add(self.now, soon));
            }
        }
    }

    /// Does what is due.
    pub(crate) fn tick(&mut self) {
        let now = self.now;
        let wire = &mut self.net.wire;
        wire.late.take_if(|at| *at <= now);
        let due: Vec<Weak<NetNs>> = wire
            .alarms
            .extract_if(.., |_, (at, _)| *at <= now)
            .map(|(_, (_, ns))| ns)
            .collect();
        for ns in due.iter().filter_map(Weak::upgrade) {
            self.follow_neighbours(&ns);
        }
        self.expire_conns();
    }

    /// Has the neighbours of a namespace looked after at `at`, if not before.
    fn alarm(&mut self, ns: &Rc<NetNs>, at: Timespec) {
        let alarms = &mut self.net.wire.alarms;
        let known = alarms
            .entry(ns.ino)
            .or_insert_with(|| (at, Rc::downgrade(ns)));
        known.0 = known.0.min(at);
    }

    // ---- What is sent ----------------------------------------------------------------------

    /// Sends `body` as a packet.
    ///
    /// # Errors
    /// What says that there is no way, `EINVAL` from the loopback to elsewhere, and `EPERM`
    /// for what a rule does not let out.
    pub(crate) fn send(&mut self, ns: &Rc<NetNs>, sent: &Sent, body: &[u8]) -> Result<(), Errno> {
        let way = self.way(ns, sent)?;
        let from = sent.from.unwrap_or(way.source);
        if body.len() > 65_535 - packet::V4 {
            return Err(Errno::EMSGSIZE);
        }
        let whole = if sent.written {
            packet::around
        } else {
            packet::packet
        };
        let bytes = whole(from, sent.to, sent.proto, sent.ttl, sent.tos, body);
        self.send_whole(ns, bytes, sent, way)
    }

    /// The way of what is to be sent.
    fn way(&self, ns: &Rc<NetNs>, sent: &Sent) -> Result<Way, Errno> {
        let output = sent.device.and_then(|index| ns.device(index));
        let way = ns.way(&Flow {
            to: sent.to,
            from: sent.from,
            mark: sent.mark,
            input: None,
            output: output
                .as_ref()
                .map(|device| (device.index, device.name.as_str())),
        })?;
        Self::leaves(ns, sent.from.unwrap_or(way.source), &way)?;
        Ok(way)
    }

    /// Whether what comes from `from` may go that way: what is the loopback's stays there.
    fn leaves(ns: &NetNs, from: IpAddr, way: &Way) -> Result<(), Errno> {
        if way.here() || !from.is_loopback() {
            return Ok(());
        }
        let device = ns.device(way.device).ok_or(Errno::ENODEV)?;
        if device.loopback() {
            return Ok(());
        }
        if from.is_ipv4() && (device.conf.route_localnet || ns.conf_all.get().route_localnet) {
            return Ok(());
        }
        Err(Errno::EINVAL)
    }

    /// Sends a packet whose header is there.
    pub(crate) fn send_raw(
        &mut self,
        ns: &Rc<NetNs>,
        sent: &Sent,
        bytes: Vec<u8>,
    ) -> Result<(), Errno> {
        let way = self.way(ns, sent)?;
        self.send_whole(ns, bytes, sent, way)
    }

    fn send_whole(
        &mut self,
        ns: &Rc<NetNs>,
        bytes: Vec<u8>,
        sent: &Sent,
        mut way: Way,
    ) -> Result<(), Errno> {
        let mut parcel = Parcel::of(bytes).ok_or(Errno::EINVAL)?;
        (parcel.mark, parcel.owner) = (sent.mark, sent.owner);
        let out = self.leaving(ns, &way)?;
        let before = (parcel.ip, parcel.mark);
        match self.judge(ns, Hook::Output, &mut parcel, None, Some(&out)) {
            Judged::Goes => {}
            Judged::Dropped => return Err(Errno::EPERM),
            Judged::Refused(how) => {
                self.refuse(ns, &parcel, how);
                return Err(Errno::EPERM);
            }
        }
        if (parcel.ip, parcel.mark) != before {
            // A rule sent it elsewhere.
            way = ns.way(&Flow {
                to: parcel.ip.dst,
                from: Some(parcel.ip.src),
                mark: parcel.mark,
                input: None,
                output: None,
            })?;
            Self::leaves(ns, parcel.ip.src, &way)?;
        }
        self.leave(ns, parcel, &way, None, sent.looped)
    }

    /// The interface of a way: what is for this namespace goes over the loopback.
    fn leaving(&self, ns: &NetNs, way: &Way) -> Result<Interface, Errno> {
        let index = if way.here() { LOOPBACK } else { way.device };
        ns.device(index).ok_or(Errno::ENODEV)
    }

    /// The last part of the way out of a namespace, of what it sends and what it sends on.
    fn leave(
        &mut self,
        ns: &Rc<NetNs>,
        mut parcel: Parcel,
        way: &Way,
        input: Option<&Interface>,
        looped: bool,
    ) -> Result<(), Errno> {
        let out = self.leaving(ns, way)?;
        match self.judge(ns, Hook::PostRouting, &mut parcel, input, Some(&out)) {
            Judged::Goes => {}
            Judged::Dropped | Judged::Refused(_) => return Err(Errno::EPERM),
        }
        if let Some(tracked) = &parcel.tracked {
            ns.tracks.confirm(tracked);
        }
        let broadcast = way.kind == fib::BROADCAST || way.next == IpAddr::V4(Ipv4Addr::BROADCAST);
        let group = way.next.is_multicast() && (looped || out.loopback());
        let all = broadcast || way.next.is_multicast();
        if way.here() || (broadcast || group) && input.is_none() {
            count(&out.stats.tx, parcel.bytes.len());
            self.net.wire.push(Frame {
                ns: Rc::downgrade(ns),
                device: if way.here() { LOOPBACK } else { way.device },
                link: false,
                bytes: parcel.bytes.clone(),
                tracked: parcel.tracked,
                mark: parcel.mark,
                here: way.here(),
                hops: 0,
                quiet: !way.here(),
            });
            if way.here() {
                if let Some(device) = ns.device(LOOPBACK) {
                    self.show(ns, &device, &tap::Seen::Packet(&parcel.bytes), true, None);
                }
                return Ok(());
            }
        }
        let mtu = way.route.mtu.unwrap_or(out.mtu).min(out.mtu) as usize;
        if parcel.bytes.len() <= mtu {
            self.transmit(ns, &out, way.next, all, parcel.bytes);
            return Ok(());
        }
        self.net.wire.last_id = self.net.wire.last_id.wrapping_add(1);
        for part in packet::fragments(&parcel.bytes, mtu, self.net.wire.last_id) {
            self.transmit(ns, &out, way.next, all, part);
        }
        Ok(())
    }

    /// Sends a packet out of an interface to who is next, or to `all` there.
    fn transmit(
        &mut self,
        ns: &Rc<NetNs>,
        out: &Interface,
        next: IpAddr,
        all: bool,
        bytes: Vec<u8>,
    ) {
        if !out.up {
            out.stats.sent(false, 0);
            return;
        }
        if !out.ethernet() {
            self.show(ns, out, &tap::Seen::Packet(&bytes), true, None);
        }
        match &out.link {
            Link::Loopback => {}
            Link::Dummy => count(&out.stats.tx, bytes.len()),
            Link::Relay => {
                count(&out.stats.tx, bytes.len());
                // There is nobody else on this link.
                if !all {
                    self.outwards(ns, bytes);
                }
            }
            Link::Tun(tap) if !tap.ethernet => {
                let file = tap.file();
                let sent = file.is_some_and(|file| file.borrow_mut().put(&bytes, self.woken));
                out.stats.sent(sent, bytes.len());
            }
            Link::Tun(_) | Link::Veth(..) | Link::Bridge(_) | Link::Upper(_) => {
                let kind = if next.is_ipv4() { ETH_IPV4 } else { ETH_IPV6 };
                let mac = match next {
                    _ if next.is_multicast() => tap::of_group(next),
                    _ if all || next == IpAddr::V4(Ipv4Addr::BROADCAST) => Some(BROADCAST),
                    _ => self.resolve(ns, out, next, &bytes),
                };
                if let Some(mac) = mac {
                    let frame = packet::frame(mac, out.mac, kind, &bytes);
                    self.put(ns, out, frame);
                }
            }
        }
    }

    /// Puts a frame on the link of an interface. One that is too long for it, or for the other
    /// end of a pair, is lost: who sends packets cuts them before.
    fn put(&mut self, ns: &Rc<NetNs>, out: &Interface, frame: Vec<u8>) {
        self.put_by(ns, out, frame, None);
    }

    /// As [`Stack::put`], of a frame the socket `by` made, which is not shown its own.
    fn put_by(&mut self, ns: &Rc<NetNs>, out: &Interface, frame: Vec<u8>, by: Option<u64>) {
        self.show(ns, out, &tap::Seen::Frame(&frame), true, by);
        let fits = |mtu: u32| frame.len() <= ETH + mtu as usize + TAG;
        if !fits(out.mtu) {
            out.stats.sent(false, 0);
            return;
        }
        let sent = match &out.link {
            Link::Veth(..) => match out.peer().filter(|_| out.carrier()) {
                Some((peer, index)) if !peer.device(index).is_some_and(|end| fits(end.mtu)) => {
                    false
                }
                Some((peer, index)) => {
                    self.net.wire.push(Frame {
                        ns: Rc::downgrade(&peer),
                        device: index,
                        link: true,
                        bytes: frame.clone(),
                        tracked: None,
                        mark: 0,
                        here: false,
                        hops: 0,
                        quiet: false,
                    });
                    true
                }
                None => false,
            },
            Link::Bridge(_) => {
                self.switch(ns, out, None, &frame);
                true
            }
            Link::Tun(tap) => {
                let file = tap.file();
                file.is_some_and(|file| file.borrow_mut().put(&frame, self.woken))
            }
            Link::Upper(upper) => self.put_lower(out, upper, frame.clone()),
            Link::Loopback | Link::Relay | Link::Dummy => false,
        };
        out.stats.sent(sent, frame.len());
    }

    /// Carries a frame through a bridge: to the port its address is behind, or to all but the
    /// one it came by, and to the bridge itself.
    fn switch(&mut self, ns: &Rc<NetNs>, bridge: &Interface, from: Option<u32>, frame: &[u8]) {
        let Link::Bridge(learned) = &bridge.link else {
            return;
        };
        let Some((to, source, _)) = packet::ethernet(frame) else {
            return;
        };
        // What is between two bridges stays there.
        if !bridge.up || to[..5] == [0x01, 0x80, 0xc2, 0, 0] && to[5] < 16 {
            return;
        }
        let many = to[0] & 1 != 0;
        let now = self.now;
        if let Some(from) = from
            && source[0] & 1 == 0
        {
            let until = add(now, seconds(LEARNED));
            let mut known = learned.known.borrow_mut();
            if known.len() >= NEIGHBOURS_MAX {
                known.retain(|_, (_, until)| *until > now);
            }
            let there = known.contains_key(&source);
            let full = known.len() >= NEIGHBOURS_MAX;
            drop(known);
            if there || !full && ns.room_for(ENTRY_BYTES) {
                learned.known.borrow_mut().insert(source, (from, until));
            }
        }
        let ports = ns.ports(bridge.index);
        self.net.wire.steps += ports.len();
        let own = to == bridge.mac || ports.iter().any(|port| port.mac == to);
        if from.is_some() && (own || many) {
            self.net.wire.push(Frame {
                ns: Rc::downgrade(ns),
                device: bridge.index,
                link: true,
                bytes: frame.to_vec(),
                tracked: None,
                mark: 0,
                here: false,
                hops: 0,
                quiet: false,
            });
        }
        if own {
            return;
        }
        let behind = learned.known.borrow().get(&to).copied();
        let behind = behind.filter(|(_, until)| *until > now && !many);
        for port in (ports.iter()).filter(|port| port.up && Some(port.index) != from) {
            if behind.is_none_or(|(index, _)| index == port.index) {
                self.put(ns, port, frame.to_vec());
            }
        }
    }

    // ---- Neighbours ------------------------------------------------------------------------

    /// The hardware address of `next`, or with none yet has the packet wait for it.
    fn resolve(
        &mut self,
        ns: &Rc<NetNs>,
        out: &Interface,
        next: IpAddr,
        bytes: &[u8],
    ) -> Option<Mac> {
        let key = (out.index, next);
        let until = add(self.now, seconds(ASK_AGAIN));
        let waits = |bytes: &[u8]| {
            let share = ns.rooms.packets.take(bytes.len())?;
            Some((bytes.to_vec(), share))
        };
        let mut all = ns.neighbours.borrow_mut();
        if let Some(known) = all.get_mut(&key) {
            match (known.state, known.mac) {
                (Nud::Incomplete, _) => {
                    let held = |known: &Neighbour| {
                        let all = known.waiting.iter().map(|(bytes, _)| bytes.len());
                        all.sum::<usize>()
                    };
                    while known.waiting.len() >= WAITING_MAX
                        || !known.waiting.is_empty()
                            && held(known) + bytes.len() > WAITING_BYTES_MAX
                    {
                        known.waiting.pop_front();
                        out.stats.sent(false, 0);
                    }
                    match waits(bytes) {
                        Some(one) => known.waiting.push_back(one),
                        None => out.stats.sent(false, 0),
                    }
                    return None;
                }
                (Nud::Stale, Some(mac)) => {
                    let until = add(self.now, seconds(ASK_LATER));
                    (known.state, known.until) = (Nud::Delay, Some(until));
                    drop(all);
                    self.alarm(ns, until);
                    return Some(mac);
                }
                (Nud::Failed, _) | (_, None) => {}
                (_, Some(mac)) => return Some(mac),
            }
        }
        if all.len() >= NEIGHBOURS_MAX {
            all.retain(|_, known| !matches!(known.state, Nud::Stale | Nud::Failed));
        }
        let full = all.len() >= NEIGHBOURS_MAX;
        drop(all);
        if full || !ns.room_for(ENTRY_BYTES) {
            out.stats.sent(false, 0);
            return None;
        }
        let asked = Neighbour {
            mac: None,
            state: Nud::Incomplete,
            until: Some(until),
            tries: 0,
            waiting: waits(bytes).into_iter().collect(),
        };
        ns.neighbours.borrow_mut().insert(key, asked);
        self.alarm(ns, until);
        self.ask(ns, out, next);
        None
    }

    /// Asks everyone on a link who has an address.
    fn ask(&mut self, ns: &Rc<NetNs>, out: &Interface, ip: IpAddr) {
        let Some(own) = ns.source_for(out.index, ip) else {
            return;
        };
        match (own, ip) {
            (IpAddr::V4(own), IpAddr::V4(ip)) => {
                let asked = packet::Arp {
                    asks: true,
                    from: (out.mac, own),
                    to: ([0; 6], ip),
                };
                let frame = packet::frame(BROADCAST, out.mac, ETH_ARP, &asked.write());
                self.put(ns, out, frame);
            }
            (own, IpAddr::V6(ip)) => {
                let (to, body) = icmp::solicit(ip, out.mac);
                let bytes = packet::packet(own, to, ICMPV6, 255, 0, &body);
                self.transmit(ns, out, to, false, bytes);
            }
            _ => {}
        }
    }

    /// Notes who has an address, and sends what waited for it. With `make` also one nobody
    /// asked for.
    fn found(
        &mut self,
        ns: &Rc<NetNs>,
        device: &Interface,
        ip: IpAddr,
        mac: Mac,
        sure: bool,
        make: bool,
    ) {
        let key = (device.index, ip);
        let until = add(self.now, seconds(REACHABLE));
        let has_room = ns.room_for(ENTRY_BYTES);
        let mut all = ns.neighbours.borrow_mut();
        let there = all.contains_key(&key);
        if !there && (!make || !has_room || all.len() >= NEIGHBOURS_MAX) {
            return;
        }
        let known = all.entry(key).or_insert_with(|| Neighbour::known(mac));
        if there && matches!(known.state, Nud::Permanent | Nud::NoArp) {
            return;
        }
        let waiting = std::mem::take(&mut known.waiting);
        if there && !sure && known.mac == Some(mac) && known.state != Nud::Failed {
            // That it asks itself says nothing new.
            return;
        }
        known.mac = Some(mac);
        (known.state, known.until) = if sure {
            (Nud::Reachable, Some(until))
        } else {
            (Nud::Stale, None)
        };
        drop(all);
        if sure {
            self.alarm(ns, until);
        }
        for (bytes, _) in waiting {
            self.transmit(ns, device, ip, false, bytes);
        }
    }

    /// Asks again for the neighbours that did not answer, and gives them up.
    fn follow_neighbours(&mut self, ns: &Rc<NetNs>) {
        let now = self.now;
        let (mut again, mut lost) = (Vec::new(), Vec::new());
        for ((index, ip), known) in ns.neighbours.borrow_mut().iter_mut() {
            if known.until.is_none_or(|until| until > now) {
                continue;
            }
            match known.state {
                Nud::Reachable => (known.state, known.until) = (Nud::Stale, None),
                Nud::Delay => {
                    (known.state, known.tries) = (Nud::Probe, 0);
                    known.until = Some(add(now, seconds(ASK_AGAIN)));
                    again.push((*index, *ip));
                }
                Nud::Incomplete | Nud::Probe if known.tries + 1 < ASKS => {
                    known.tries += 1;
                    known.until = Some(add(now, seconds(ASK_AGAIN)));
                    again.push((*index, *ip));
                }
                Nud::Incomplete | Nud::Probe => {
                    (known.state, known.mac, known.until) = (Nud::Failed, None, None);
                    lost.extend(std::mem::take(&mut known.waiting));
                }
                Nud::Stale | Nud::Failed | Nud::NoArp | Nud::Permanent => known.until = None,
            }
        }
        let next = ns
            .neighbours
            .borrow()
            .values()
            .filter_map(|one| one.until)
            .min();
        if let Some(next) = next {
            self.alarm(ns, next);
        }
        for (index, ip) in again {
            if let Some(out) = ns.device(index) {
                self.ask(ns, &out, ip);
            }
        }
        for (bytes, _) in lost {
            if let Some(parcel) = Parcel::of(bytes) {
                self.trouble(ns, &parcel, Trouble::Host);
            }
        }
    }

    /// Tells everyone on the link of an interface of its addresses, where that was asked for.
    pub(crate) fn announce(&mut self, ns: &Rc<NetNs>, index: u32) {
        let Some(device) = ns
            .device(index)
            .filter(|device| device.up && device.ethernet())
        else {
            return;
        };
        if !(device.conf.arp_notify || ns.conf_all.get().arp_notify) {
            return;
        }
        for own in device.addresses.iter() {
            if let IpAddr::V4(ip) = own.ip {
                let told = packet::Arp {
                    asks: true,
                    from: (device.mac, ip),
                    to: ([0; 6], ip),
                };
                let frame = packet::frame(BROADCAST, device.mac, ETH_ARP, &told.write());
                self.put(ns, &device, frame);
            }
        }
    }

    fn arp(&mut self, ns: &Rc<NetNs>, device: &Interface, body: &[u8]) {
        let Some(asked) = packet::Arp::read(body) else {
            return;
        };
        let (mac, ip) = asked.from;
        let for_us = ns.address_type(IpAddr::V4(asked.to.1), None) == fib::LOCAL
            && !asked.to.1.is_loopback();
        if !ip.is_unspecified() && ns.address_type(IpAddr::V4(ip), None) != fib::LOCAL {
            self.found(ns, device, IpAddr::V4(ip), mac, !asked.asks, for_us);
        }
        if asked.asks && for_us {
            let answer = packet::Arp {
                asks: false,
                from: (device.mac, asked.to.1),
                to: (mac, ip),
            };
            let frame = packet::frame(mac, device.mac, ETH_ARP, &answer.write());
            self.put(ns, device, frame);
        }
    }

    // ---- What comes in ---------------------------------------------------------------------

    fn receive(&mut self, frame: Frame) {
        let Some(ns) = frame.ns.upgrade() else { return };
        let Some(device) = ns.device(frame.device).filter(|device| device.up) else {
            return;
        };
        count(&device.stats.rx, frame.bytes.len());
        self.net.wire.steps += ns.steps();
        if !frame.quiet {
            let seen = if frame.link {
                tap::Seen::Frame(&frame.bytes)
            } else {
                tap::Seen::Packet(&frame.bytes)
            };
            self.show(&ns, &device, &seen, false, None);
        }
        if !frame.link {
            let Some(mut parcel) = Parcel::of(frame.bytes) else {
                return;
            };
            (parcel.tracked, parcel.mark) = (frame.tracked, frame.mark);
            return self.enter(&ns, &device, parcel, frame.here);
        }
        if self.lift(&ns, &device, &frame.bytes) {
            return;
        }
        if let Some(bridge) = device.master.and_then(|master| ns.device(master)) {
            return self.switch(&ns, &bridge, Some(device.index), &frame.bytes);
        }
        let Some((to, _, kind)) = packet::ethernet(&frame.bytes) else {
            return;
        };
        if to != device.mac && to[0] & 1 == 0 {
            // For a port of the bridge, or for nobody here.
            if !ns.ports(device.index).iter().any(|port| port.mac == to) {
                return;
            }
        }
        // What is answered or sent on from here on is another frame.
        self.net.wire.hops = 0;
        let body = &frame.bytes[ETH..];
        match kind {
            ETH_ARP => self.arp(&ns, &device, body),
            ETH_IPV4 | ETH_IPV6 => {
                let Some(ip) = Ip::read(body) else { return };
                if ip.src.is_ipv4() != (kind == ETH_IPV4) {
                    return;
                }
                // A short frame is filled up.
                if let Some(parcel) = Parcel::of(body[..ip.end].to_vec()) {
                    self.enter(&ns, &device, parcel, false);
                }
            }
            _ => {}
        }
    }

    /// Whether what comes in by `device` from `from` would be answered that way, where that
    /// is asked for.
    fn plausible(ns: &NetNs, device: &Interface, from: IpAddr) -> bool {
        let strict = device.conf.rp_filter.max(ns.conf_all.get().rp_filter);
        if strict == 0 || from.is_ipv6() || device.loopback() || from.is_unspecified() {
            return true;
        }
        let back = ns.way(&Flow {
            to: from,
            from: None,
            mark: 0,
            input: None,
            output: None,
        });
        back.is_ok_and(|way| {
            way.kind == fib::UNICAST && (strict == 2 || way.device == device.index)
        })
    }

    /// A packet has come in by an interface; `sent_here` is whether one sent to this namespace.
    fn enter(&mut self, ns: &Rc<NetNs>, device: &Interface, mut parcel: Parcel, sent_here: bool) {
        let ip = &parcel.ip;
        let localnet = device.loopback()
            || ip.src.is_ipv4() && (device.conf.route_localnet || ns.conf_all.get().route_localnet);
        // An address that means this machine, or many, is nobody's to send from.
        if ip.src.is_loopback() && !localnet
            || ip.src.is_multicast()
            || ip.src == IpAddr::V4(Ipv4Addr::BROADCAST)
            || ip.src.is_ipv6() && device.conf.disable_v6
            || !Self::plausible(ns, device, ip.src)
        {
            device.stats.refused();
            return;
        }
        if ip.fragment.is_some() && !ns.rules.borrow().idle() {
            // A connection is known by what only the first has.
            let whole =
                (ns.parts.borrow_mut()).take(&ns.rooms.packets, &parcel.bytes, ip, self.now);
            let Some(whole) = whole.and_then(Parcel::of) else {
                return;
            };
            parcel = Parcel {
                mark: parcel.mark,
                ..whole
            };
        }
        let before = parcel.ip.dst;
        match self.judge(ns, Hook::PreRouting, &mut parcel, Some(device), None) {
            Judged::Goes => {}
            Judged::Dropped => return,
            Judged::Refused(how) => return self.refuse(ns, &parcel, how),
        }
        let to = parcel.ip.dst;
        if to.is_loopback() && !localnet {
            device.stats.refused();
            return;
        }
        let here = to.is_multicast() || to == IpAddr::V4(Ipv4Addr::BROADCAST);
        if here || sent_here && to == before {
            return self.arrive(ns, device, parcel);
        }
        let way = ns.way(&Flow {
            to,
            from: Some(parcel.ip.src),
            mark: parcel.mark,
            input: Some(&device.name),
            output: None,
        });
        match way {
            Ok(way) if way.kind != fib::UNICAST => self.arrive(ns, device, parcel),
            way => self.forward(ns, device, parcel, way),
        }
    }

    /// Sends on what came in and is for another.
    fn forward(
        &mut self,
        ns: &Rc<NetNs>,
        device: &Interface,
        mut parcel: Parcel,
        way: Result<Way, Errno>,
    ) {
        let v4 = parcel.ip.dst.is_ipv4();
        let forwards = if v4 {
            device.conf.forwards_v4
        } else {
            ns.conf_all.get().forwards_v6
        };
        if !forwards || link_local(parcel.ip.src) || link_local(parcel.ip.dst) {
            device.stats.refused();
            return;
        }
        let way = match way {
            Ok(way) => way,
            Err(Errno::EINVAL) => return,
            Err(Errno::EACCES) => return self.trouble(ns, &parcel, Trouble::Prohibited),
            Err(Errno::EHOSTUNREACH) => return self.trouble(ns, &parcel, Trouble::Host),
            Err(_) => return self.trouble(ns, &parcel, Trouble::Net),
        };
        if parcel.ip.ttl <= 1 {
            return self.trouble(ns, &parcel, Trouble::Expired);
        }
        let Some(out) = ns.device(way.device) else {
            return;
        };
        let mtu = way.route.mtu.unwrap_or(out.mtu).min(out.mtu);
        let whole = !v4 || parcel.bytes[6] & 0x40 != 0;
        if whole && parcel.bytes.len() > mtu as usize {
            return self.trouble(ns, &parcel, Trouble::TooBig(mtu));
        }
        parcel.bytes[if v4 { 8 } else { 7 }] -= 1;
        parcel.ip.ttl -= 1;
        packet::seal_header(&mut parcel.bytes);
        match self.judge(ns, Hook::Forward, &mut parcel, Some(device), Some(&out)) {
            Judged::Goes => {}
            Judged::Dropped => return,
            Judged::Refused(how) => return self.refuse(ns, &parcel, how),
        }
        let _ = self.leave(ns, parcel, &way, Some(device), false);
    }

    /// A packet is for this namespace.
    fn arrive(&mut self, ns: &Rc<NetNs>, device: &Interface, mut parcel: Parcel) {
        if parcel.ip.fragment.is_some() {
            let whole = (ns.parts.borrow_mut()).take(
                &ns.rooms.packets,
                &parcel.bytes,
                &parcel.ip,
                self.now,
            );
            let Some(whole) = whole.and_then(Parcel::of) else {
                return;
            };
            parcel = Parcel {
                mark: parcel.mark,
                tracked: parcel.tracked,
                ..whole
            };
        }
        match self.judge(ns, Hook::Input, &mut parcel, Some(device), None) {
            Judged::Goes => {}
            Judged::Dropped => return,
            Judged::Refused(how) => return self.refuse(ns, &parcel, how),
        }
        if let Some(tracked) = &parcel.tracked {
            ns.tracks.confirm(tracked);
        }
        // A raw socket checks what it gets by itself.
        let raw = self.give_raw(ns, device, &parcel);
        if !packet::intact(&parcel.bytes, &parcel.ip) {
            device.stats.refused();
            return;
        }
        match parcel.ip.proto {
            ICMP if parcel.ip.src.is_ipv4() => self.icmp(ns, device, &parcel),
            ICMPV6 if parcel.ip.src.is_ipv6() => self.icmp(ns, device, &parcel),
            UDP => self.datagram(ns, device, &parcel),
            TCP => self.segment(ns, &parcel),
            _ if !raw => self.trouble(ns, &parcel, Trouble::Protocol),
            _ => {}
        }
    }

    /// Hands a datagram to the socket it is for, or if it is for all to all of them.
    fn datagram(&mut self, ns: &Rc<NetNs>, device: &Interface, parcel: &Parcel) {
        let ip = &parcel.ip;
        let body = &parcel.bytes[ip.body..ip.end];
        let Some((from, to)) = ip.ports(&parcel.bytes).filter(|_| body.len() >= 8) else {
            return;
        };
        let length = usize::from(u16::from_be_bytes([body[4], body[5]]));
        let data = body.get(8..length.max(8).min(body.len())).unwrap_or(&[]);
        let (from, to) = (SocketAddr::new(ip.src, from), SocketAddr::new(ip.dst, to));
        let heard = |other: &Socket| {
            let peer = other.remote.as_ref().and_then(SockAddr::inet);
            peer.is_none_or(|peer| canonical(peer).ip() == from.ip() && peer.port() == from.port())
                && other.opts.device.is_none_or(|index| index == device.index)
        };
        let all = ip.dst.is_multicast() || ns.address_type(ip.dst, None) == fib::BROADCAST;
        let sockets = if ip.dst.is_multicast() {
            self.net.hearers(ns.ino, device.index, to, heard)
        } else if all {
            self.net.all(ns.ino, Proto::Udp, to, heard)
        } else {
            self.net
                .find(ns.ino, Proto::Udp, to, from, heard)
                .into_iter()
                .collect()
        };
        if sockets.is_empty() && !all {
            return self.trouble(ns, parcel, Trouble::Port);
        }
        let scoped = scoped(from, device);
        for sock in sockets {
            let mut s = sock.borrow_mut();
            let mut record = Record::new(data.to_vec(), Some(SockAddr::Inet(scoped)), Vec::new());
            record.came = Some(ip.came(to, device));
            record.at = Some(self.host.now());
            let header = udp_header(from.port(), to.port(), data.len());
            self.give(&mut s, device, &header, record);
        }
    }

    /// Gives a socket what came for it, as its filter lets it through; `header` is what the
    /// filter sees before it.
    fn give(&mut self, sock: &mut Socket, by: &Interface, header: &[u8], mut record: Record) {
        let interface = Some((by.index, u32::from(by.hardware())));
        let packet = (header, &record.data[..]);
        let kept = crate::syscall::filtered(self.host, sock, packet, interface, 0);
        if let Some(kept) = kept {
            record.data.truncate(kept);
            sock.take_record(record, self.woken);
        }
    }

    // ---- Rules -----------------------------------------------------------------------------

    /// Asks the rules of a namespace about a packet, and changes its addresses as they say.
    fn judge(
        &mut self,
        ns: &Rc<NetNs>,
        hook: Hook,
        parcel: &mut Parcel,
        input: Option<&Interface>,
        output: Option<&Interface>,
    ) -> Judged {
        let rules = Rc::clone(&ns.rules.borrow());
        let mut steps = 0;
        if rules.idle() {
            return Judged::Goes;
        }
        let now = self.now;
        if parcel.tracked.is_none() && matches!(hook, Hook::PreRouting | Hook::Output) {
            parcel.tracked = ns.tracks.track(&parcel.bytes, &parcel.ip, now);
        }
        let named = |device: &Interface| (device.index, device.name.clone());
        let (input, output_name) = (input.map(named), output.map(named));
        let borrowed = |device: &Option<(u32, String)>| -> Option<(u32, String)> { device.clone() };
        let (input, output_name) = (borrowed(&input), borrowed(&output_name));
        let address_type = |ip, device| ns.address_type(ip, device);
        let to_way = |ip| {
            let way = ns.way(&Flow {
                to: ip,
                from: None,
                mark: 0,
                input: None,
                output: None,
            });
            let way = way.ok()?;
            let index = if way.here() { LOOPBACK } else { way.device };
            Some((index, ns.device(index)?.name))
        };
        let v4 = parcel.ip.src.is_ipv4();
        let mut judged = Judged::Goes;
        rules.walk(hook, v4, &mut |asked| {
            let mut run = |parcel: &mut Parcel, table, chain, base| {
                let mut mark = parcel.mark;
                let fate = nft::run(
                    table,
                    chain,
                    base,
                    &Seen {
                        packet: &parcel.bytes,
                        ip: &parcel.ip,
                        input: input.as_ref().map(|(index, name)| (*index, name.as_str())),
                        output: (output_name.as_ref()).map(|(index, name)| (*index, name.as_str())),
                        tracked: parcel.tracked.as_ref(),
                        owner: parcel.owner,
                        now,
                        address_type: &address_type,
                        way: &to_way,
                    },
                    &mut mark,
                    &mut steps,
                );
                parcel.mark = mark;
                fate
            };
            match asked {
                Asked::Filter(table, chain, base) => match run(parcel, table, chain, base) {
                    Fate::Drop => judged = Judged::Dropped,
                    Fate::Refuse(how) => judged = Judged::Refused(how),
                    _ => return true,
                },
                Asked::Nat(chains) => {
                    let (Some(side), Some(tracked)) = (hook.side(), parcel.tracked.clone()) else {
                        return true;
                    };
                    if !tracked.related
                        && !tracked.reply
                        && !ns.tracks.decided(&tracked.entry, side)
                    {
                        let mut range = None;
                        for (table, chain, base) in chains {
                            let (ip, ports) = match run(parcel, table, chain, base) {
                                Fate::Drop => {
                                    judged = Judged::Dropped;
                                    return false;
                                }
                                Fate::Refuse(how) => {
                                    judged = Judged::Refused(how);
                                    return false;
                                }
                                Fate::Translate(of, to) if of == side => {
                                    range = Some(to);
                                    break;
                                }
                                Fate::Masquerade(ports) if side == Side::Source => {
                                    let device = output.map_or(0, |device| device.index);
                                    (ns.source_for(device, parcel.ip.dst), ports)
                                }
                                Fate::Redirect(ports) if side == Side::Destination => {
                                    let to = match &input {
                                        Some((index, _)) => ns.source_for(*index, parcel.ip.src),
                                        None if v4 => Some(Ipv4Addr::LOCALHOST.into()),
                                        None => Some(std::net::Ipv6Addr::LOCALHOST.into()),
                                    };
                                    (to, ports)
                                }
                                _ => continue,
                            };
                            let Some(ip) = ip else {
                                judged = Judged::Dropped;
                                return false;
                            };
                            range = Some(Range {
                                ip: Some((ip, ip)),
                                ports,
                            });
                            break;
                        }
                        if !ns.tracks.translate(&tracked.entry, side, range) {
                            judged = Judged::Dropped;
                            return false;
                        }
                    }
                    track::mangle(&mut parcel.bytes, &tracked, side);
                    match Ip::read(&parcel.bytes) {
                        Some(ip) => parcel.ip = ip,
                        None => {
                            judged = Judged::Dropped;
                            return false;
                        }
                    }
                    return true;
                }
            }
            false
        });
        self.net.wire.steps += steps;
        judged
    }

    /// Whether the rules let what a socket of `ns` sends go as it is, so that no packet needs
    /// to be made: to another of its sockets with `here`, and else by the host's relay.
    pub(crate) fn plain(
        &mut self,
        ns: &Rc<NetNs>,
        sent: &Sent,
        (from, to): (SocketAddr, SocketAddr),
        here: bool,
    ) -> bool {
        if ns.rules.borrow().idle() {
            return true;
        }
        let Ok(way) = self.way(ns, sent) else {
            return true;
        };
        let body = if sent.proto == TCP {
            tcp::request(from.port(), to.port())
        } else {
            packet::udp(from.port(), to.port(), &[])
        };
        let bytes = packet::packet(from.ip(), to.ip(), sent.proto, sent.ttl, sent.tos, &body);
        let Some(mut parcel) = Parcel::of(bytes.clone()) else {
            return true;
        };
        (parcel.mark, parcel.owner) = (sent.mark, sent.owner);
        let Ok(out) = self.leaving(ns, &way) else {
            return true;
        };
        let mut hooks = vec![
            (Hook::Output, None, Some(&out)),
            (Hook::PostRouting, None, Some(&out)),
        ];
        if here {
            hooks.push((Hook::PreRouting, Some(&out), None));
            hooks.push((Hook::Input, Some(&out), None));
        }
        for (hook, input, output) in hooks {
            let judged = self.judge(ns, hook, &mut parcel, input, output);
            if !matches!(judged, Judged::Goes) || parcel.bytes != bytes {
                return false;
            }
        }
        parcel.mark == sent.mark
    }

    /// Tells who sent a packet that a rule refused it.
    fn refuse(&mut self, ns: &Rc<NetNs>, parcel: &Parcel, how: Refusal) {
        match how {
            Refusal::Reset => self.refuse_segment(ns, parcel),
            Refusal::Unreachable(code) => self.trouble(ns, parcel, Trouble::Rule(code)),
        }
    }

    // ---- Out of the machine ----------------------------------------------------------------

    /// Hands what leaves by the interface of the host's relay to the relay, which carries
    /// connections and datagrams, and nothing else: as the sockets of the namespace there is
    /// from boot do, by the same calls, so the host says of each destination whether it is
    /// reached. What is from any other address than the relay's would not find back.
    fn outwards(&mut self, ns: &Rc<NetNs>, bytes: Vec<u8>) {
        let Some(mut parcel) = Parcel::of(bytes) else {
            return;
        };
        let own = ns.device(RELAY_INDEX).map(|relay| relay.addresses);
        let own = own.unwrap_or_default();
        if !own.iter().any(|own| own.ip == parcel.ip.src) {
            return;
        }
        if parcel.ip.fragment.is_some() {
            let whole = (ns.parts.borrow_mut()).take(
                &ns.rooms.packets,
                &parcel.bytes,
                &parcel.ip,
                self.now,
            );
            let Some(whole) = whole.and_then(Parcel::of) else {
                return;
            };
            parcel = whole;
        }
        let ip = parcel.ip;
        let Some((from, to)) = ip.ports(&parcel.bytes) else {
            return;
        };
        match ip.proto {
            TCP => self.segment_outside(ns, &parcel),
            UDP if self.host.net_routes(ip.dst) => {
                let data = &parcel.bytes[(ip.body + 8).min(ip.end)..ip.end];
                (self.host).net_datagram(from, SocketAddr::new(ip.dst, to), data);
            }
            UDP => self.arrives_outside(ns, icmp::about(ip.dst, &parcel.bytes, Trouble::Net)),
            _ => {}
        }
    }

    /// Something comes in from outside the machine.
    pub(crate) fn arrives_outside(&mut self, ns: &Rc<NetNs>, bytes: Vec<u8>) {
        self.net.wire.written(ns, RELAY_INDEX, false, bytes);
    }
}

/// An address on the link of an interface, with the interface.
pub(crate) fn scoped(addr: SocketAddr, device: &Interface) -> SocketAddr {
    match addr {
        SocketAddr::V6(mut addr) if link_local(IpAddr::V6(*addr.ip())) => {
            addr.set_scope_id(device.index);
            SocketAddr::V6(addr)
        }
        addr => addr,
    }
}

/// Whether a socket is one of messages without ports: of ICMP, or raw.
pub(crate) fn portless(sock: &Socket) -> bool {
    sock.kind == Kind::Raw || sock.kind == Kind::Dgram && sock.protocol != u32::from(UDP)
}
