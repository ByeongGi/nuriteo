//! The connections whose segments are packets: what joins a [`Tcb`] with a socket, or with a
//! connection of the host's relay for what another namespace sends out of the machine.

use std::cell::RefCell;
use std::net::SocketAddr;
use std::rc::{Rc, Weak};

use super::packet::{ACK, RST, SYN, Segment, TCP};
use super::tcp::{Event, State, Tcb, refuse};
use super::{Parcel, Sent, Stack, icmp, packet};
use crate::abi::{Errno, Timespec};
use crate::host::Host;
use crate::inet::icmp::Trouble;
use crate::socket::addr::{SockAddr, canonical};
use crate::socket::net::{ConnId, Net, Proto, RELAY_BUFFER, Relay};
use crate::socket::netif::{NetNs, RELAY_INDEX};
use crate::socket::queue::Record;
use crate::socket::{Link, Pending, Phase, SHUTDOWN_MASK, Socket, SocketRef, conn};
use crate::task::Cred;
use crate::wait::FileId;

/// The bit by which the number of a connection here is told from one of the host's relay.
const HERE: u32 = 1 << 31;
/// The connections there may be that no socket has yet, or has no more.
const LOOSE_MAX: usize = 1024;
/// Bytes of the headers of IPv4 and IPv6 with that of TCP.
const HEADERS_V4: u32 = 40;
const HEADERS_V6: u32 = 60;

/// Who the bytes are of.
#[derive(Debug)]
enum End {
    Socket(Weak<RefCell<Socket>>),
    /// One who listens: the connection is not made yet.
    Listener(Weak<RefCell<Socket>>),
    /// A connection of the host's relay, which stands for who is outside.
    Outside(ConnId),
}

#[derive(Debug)]
pub(crate) struct Conn {
    ns: Weak<NetNs>,
    tcb: Tcb,
    end: End,
    /// What was given to send and not acknowledged, and whether it is the last.
    out: Vec<u8>,
    fin: bool,
    /// Nothing is said before the host has its connection.
    held: bool,
    /// It is to be broken off.
    broken: bool,
    /// The host offered more than there was room for.
    full: bool,
    sent: Sent,
}

impl Conn {
    pub(super) fn timer(&self) -> Option<Timespec> {
        self.tcb.timer.filter(|_| !self.held)
    }
}

impl ConnId {
    /// Whether its bytes go in packets, and not by the host's relay.
    pub(crate) fn here(self) -> bool {
        self.0 & HERE != 0
    }
}

impl super::Wire {
    /// Whether a connection of the host's relay is for what another namespace sent out.
    pub(crate) fn carries(&self, host: ConnId) -> bool {
        self.outside.contains_key(&host)
    }
}

/// What is done to a connection by the socket that has it, wherever it leads.
impl Net {
    /// The bytes a connection still has to send, and whether they are the last.
    pub(crate) fn outgoing(&mut self, conn: ConnId) -> Option<(&mut Vec<u8>, &mut bool)> {
        if conn.here() {
            let conn = self.wire.conns.get_mut(&conn)?;
            return Some((&mut conn.out, &mut conn.fin));
        }
        let relay = self.relays.get_mut(&conn)?;
        Some((&mut relay.out, &mut relay.fin))
    }

    /// There are bytes to send, or their end.
    pub(crate) fn send_ready(&mut self, host: &mut dyn Host, conn: ConnId) {
        if conn.here() {
            self.wire.dirty.insert(conn);
        } else {
            host.net_send_ready(conn);
        }
    }

    /// The socket was read from, so there is room for more.
    pub(crate) fn recv_ready(&mut self, host: &mut dyn Host, conn: ConnId) {
        if conn.here() {
            self.wire.dirty.insert(conn);
        } else {
            host.net_recv_ready(conn);
        }
    }

    /// Breaks a connection off.
    pub(crate) fn reset(&mut self, host: &mut dyn Host, id: ConnId) {
        if id.here() {
            if let Some(conn) = self.wire.conns.get_mut(&id) {
                conn.broken = true;
                self.wire.dirty.insert(id);
            }
        } else {
            self.relays.remove(&id);
            host.net_reset(id);
        }
    }

    /// The socket is closed: what it sent still goes, and then the end.
    pub(crate) fn finish(&mut self, host: &mut dyn Host, id: ConnId) {
        if let Some(conn) = self.wire.conns.get_mut(&id) {
            conn.tcb.orphan = true;
        }
        if let Some((_, fin)) = self.outgoing(id) {
            *fin = true;
            self.send_ready(host, id);
        }
    }
}

impl Stack<'_> {
    /// Starts a connection of `sock` from `from` to `to`, both as they are on the wire.
    pub(crate) fn connect(
        &mut self,
        ns: &Rc<NetNs>,
        sock: &SocketRef,
        from: SocketAddr,
        to: SocketAddr,
    ) -> Result<ConnId, Errno> {
        let sent = Sent::of(&sock.borrow(), Some(from.ip()), to.ip(), TCP);
        let way = self.way(ns, &sent)?;
        let key = (ns.ino, from, to);
        if let Some(there) = self.net.wire.flows.get(&key) {
            // One that only waits for what was lost on its way gives its place up.
            let old = self.net.wire.conns.get(there);
            if old.is_some_and(|old| old.tcb.state != State::TimeWait) {
                return Err(Errno::EADDRNOTAVAIL);
            }
            self.forget(*there);
        }
        let tcb = Tcb::connect(
            from,
            to,
            self.first_number(),
            Self::segment_size(ns, way.device, to),
        );
        Ok(self.keep(
            key,
            Conn {
                ns: Rc::downgrade(ns),
                tcb,
                end: End::Socket(Rc::downgrade(sock)),
                out: Vec::new(),
                fin: false,
                held: false,
                broken: false,
                full: false,
                sent,
            },
        ))
    }

    fn first_number(&mut self) -> u32 {
        let mut bytes = [0; 4];
        self.host.random(&mut bytes);
        u32::from_ne_bytes(bytes)
    }

    /// The largest segment the interface `index` takes.
    fn segment_size(ns: &NetNs, index: u32, to: SocketAddr) -> usize {
        let mtu = ns
            .device(index)
            .map_or(1500, |device| device.mtu)
            .min(65_535);
        let headers = if to.is_ipv4() { HEADERS_V4 } else { HEADERS_V6 };
        mtu.saturating_sub(headers).max(64) as usize
    }

    fn keep(&mut self, key: (u64, SocketAddr, SocketAddr), conn: Conn) -> ConnId {
        let wire = &mut self.net.wire;
        wire.last_conn = wire.last_conn.wrapping_add(1) & !HERE;
        let id = ConnId(wire.last_conn | HERE);
        wire.conns.insert(id, conn);
        wire.flows.insert(key, id);
        wire.dirty.insert(id);
        id
    }

    fn forget(&mut self, id: ConnId) {
        let wire = &mut self.net.wire;
        if let Some(conn) = wire.conns.remove(&id) {
            wire.flows.retain(|_, known| *known != id);
            if let End::Outside(host) = conn.end {
                wire.outside.remove(&host);
            }
        }
    }

    /// The bytes the one who has a connection can take.
    fn room(net: &Net, conn: &Conn) -> usize {
        match &conn.end {
            End::Socket(sock) => sock.upgrade().map_or(RELAY_BUFFER, |sock| {
                let s = sock.borrow();
                (s.opts.rcvbuf as usize).saturating_sub(s.rx.taken())
            }),
            End::Listener(listener) => {
                (listener.upgrade()).map_or(0, |listener| listener.borrow().opts.rcvbuf as usize)
            }
            End::Outside(host) => {
                let waiting = net.relays.get(host).map_or(0, |relay| relay.out.len());
                RELAY_BUFFER.saturating_sub(waiting)
            }
        }
    }

    /// Sends what a connection has to send.
    pub(super) fn pump(&mut self, id: ConnId) {
        let Some(mut conn) = self.net.wire.conns.remove(&id) else {
            return;
        };
        let mut segments = Vec::new();
        if conn.broken {
            segments.extend(conn.tcb.abort());
        } else if !conn.held {
            let room = Self::room(self.net, &conn);
            segments = conn.tcb.output(&conn.out, conn.fin, room, self.now);
        }
        let (ns, sent) = (conn.ns.clone(), conn.sent);
        let outside = matches!(conn.end, End::Outside(_));
        let over = conn.tcb.state == State::Closed || ns.strong_count() == 0;
        self.net.wire.conns.insert(id, conn);
        if over {
            self.forget(id);
        }
        let Some(ns) = ns.upgrade() else { return };
        for segment in segments {
            if outside {
                let from = sent.from.expect("it stands for one outside");
                let bytes = packet::packet(from, sent.to, TCP, 64, 0, &segment);
                self.arrives_outside(&ns, bytes);
            } else {
                // What does not get out is lost, and sent again.
                let _ = self.send(&ns, &sent, &segment);
            }
        }
    }

    /// Answers a segment with the one that says there is nobody.
    pub(super) fn refuse_segment(&mut self, ns: &Rc<NetNs>, parcel: &Parcel) {
        let ip = &parcel.ip;
        let body = &parcel.bytes[ip.body..ip.end];
        let Some(segment) = Segment::read(body).filter(|_| ip.proto == TCP) else {
            return;
        };
        if let Some(answer) = refuse(&segment, body.len() - segment.data) {
            let _ = self.send(ns, &Sent::own(Some(ip.dst), ip.src, TCP), &answer);
        }
    }

    /// A segment for a socket of `ns`.
    pub(super) fn segment(&mut self, ns: &Rc<NetNs>, parcel: &Parcel) {
        let ip = &parcel.ip;
        let body = &parcel.bytes[ip.body..ip.end];
        let Some(segment) = Segment::read(body) else {
            return;
        };
        let (from, to) = (
            SocketAddr::new(ip.src, segment.from),
            SocketAddr::new(ip.dst, segment.to),
        );
        let begins = segment.flags & (SYN | ACK | RST) == SYN;
        if let Some(id) = self.net.wire.flows.get(&(ns.ino, to, from)).copied() {
            let state = self.net.wire.conns.get(&id).map(|conn| conn.tcb.state);
            if !(begins && state == Some(State::TimeWait)) {
                return self.take(id, &segment, &body[segment.data..], parcel, ns);
            }
            self.forget(id);
        }
        let listener = (self.net).find(ns.ino, Proto::Tcp, to, from, Socket::listening);
        let Some(listener) = listener.filter(|_| begins) else {
            return self.refuse_segment(ns, parcel);
        };
        let full = matches!(&listener.borrow().link, Link::Listen(queue) if queue.full());
        // It is asked again later.
        if full || self.loose() >= LOOSE_MAX {
            return;
        }
        let mut sent = Sent::of(&listener.borrow(), Some(to.ip()), from.ip(), TCP);
        sent.mark = 0;
        let Ok(way) = self.way(ns, &sent) else { return };
        let size = Self::segment_size(ns, way.device, from);
        let tcb = Tcb::accept(to, from, self.first_number(), size, &segment);
        self.keep(
            (ns.ino, to, from),
            Conn {
                ns: Rc::downgrade(ns),
                tcb,
                end: End::Listener(Rc::downgrade(&listener)),
                out: Vec::new(),
                fin: false,
                held: false,
                broken: false,
                full: false,
                sent,
            },
        );
    }

    fn loose(&self) -> usize {
        let conns = self.net.wire.conns.values();
        conns
            .filter(|conn| match &conn.end {
                End::Socket(sock) => sock.strong_count() == 0,
                End::Listener(_) | End::Outside(_) => true,
            })
            .count()
    }

    /// A segment of a connection there is.
    fn take(
        &mut self,
        id: ConnId,
        segment: &Segment,
        data: &[u8],
        parcel: &Parcel,
        ns: &Rc<NetNs>,
    ) {
        let Some(conn) = self.net.wire.conns.get(&id) else {
            return;
        };
        if conn.held {
            return;
        }
        // What comes for one who is gone is of no use, and who sends it is told so.
        let unwanted = conn.tcb.orphan && !data.is_empty() && conn.tcb.state == State::Open;
        if unwanted && conn.tcb.expects(segment, data.len()) {
            self.forget(id);
            if matches!(parcel.ip.proto, TCP) {
                self.refuse_segment(ns, parcel);
            }
            return;
        }
        let room = Self::room(self.net, conn);
        let now = self.now;
        let conn = self.net.wire.conns.get_mut(&id).expect("it was there");
        let events = (conn.tcb).input(segment, data, &mut conn.out, room, now);
        self.net.wire.dirty.insert(id);
        self.happen(id, events);
    }

    /// Tells who has a connection what became of it.
    fn happen(&mut self, id: ConnId, events: Vec<Event>) {
        for event in events {
            let Some(conn) = self.net.wire.conns.get(&id) else {
                return;
            };
            match &conn.end {
                End::Outside(host) => {
                    let host = *host;
                    self.happen_outside(id, host, event);
                }
                End::Listener(listener) => {
                    let (listener, remote) = (listener.upgrade(), conn.tcb.remote);
                    let local = conn.tcb.local;
                    if event != Event::Established {
                        continue;
                    }
                    let listener = listener.filter(|listener| listener.borrow().listening());
                    let Some(listener) = listener else {
                        self.net.reset(self.host, id);
                        continue;
                    };
                    let child = self.child(&listener, local, remote);
                    child.borrow_mut().link = Link::Remote(id);
                    let conn = self.net.wire.conns.get_mut(&id).expect("it was there");
                    conn.end = End::Socket(Rc::downgrade(&child));
                    self.queue(&listener, child);
                }
                End::Socket(sock) => {
                    if let Some(sock) = sock.upgrade() {
                        self.happen_to(id, &sock, event);
                    }
                }
            }
        }
    }

    fn happen_to(&mut self, id: ConnId, sock: &SocketRef, event: Event) {
        let mut s = sock.borrow_mut();
        let waits = matches!(s.link, Link::Pending(Pending::Relay(known)) if known == id);
        let has = matches!(s.link, Link::Remote(known) if known == id);
        match event {
            Event::Established if waits => {
                s.link = Link::Remote(id);
                s.queues.wake_all(self.woken);
            }
            Event::Data(data) => {
                s.rx.push(Record::new(data, None, Vec::new()));
                s.queues.wake_readers(self.woken);
            }
            Event::Fin if has => conn::end_of_file(&mut s, self.woken),
            Event::Room => s.queues.wake_writers(self.woken),
            Event::Reset if waits || has => {
                conn::reset(&mut s, self.woken);
                drop(s);
                self.forget(id);
            }
            Event::TimedOut if waits || has => {
                drop(s);
                self.fail(sock, Errno::ETIMEDOUT);
                self.forget(id);
            }
            _ => {}
        }
    }

    /// A connection is over, and the next call says why.
    fn fail(&mut self, sock: &SocketRef, errno: Errno) {
        let mut s = sock.borrow_mut();
        s.link = Link::Closed;
        s.error = Some(errno);
        s.shutdown = SHUTDOWN_MASK;
        s.queues.wake_all(self.woken);
    }

    /// A message says that a segment did not get there: one that asks for a connection is
    /// not sent again, and any other is.
    pub(super) fn failed_segment(
        &mut self,
        ns: &Rc<NetNs>,
        from: SocketAddr,
        to: SocketAddr,
        errno: Errno,
    ) {
        let Some(id) = self.net.wire.flows.get(&(ns.ino, from, to)).copied() else {
            return;
        };
        let Some(conn) = self.net.wire.conns.get(&id) else {
            return;
        };
        if conn.tcb.state != State::SynSent || errno == Errno::EMSGSIZE {
            return;
        }
        if let End::Socket(sock) = &conn.end
            && let Some(sock) = sock.upgrade()
        {
            self.fail(&sock, errno);
        }
        self.forget(id);
    }

    pub(super) fn expire_conns(&mut self) {
        let now = self.now;
        let conns = self.net.wire.conns.iter();
        let due: Vec<ConnId> = conns
            .filter(|(_, conn)| conn.timer().is_some_and(|at| at <= now))
            .map(|(id, _)| *id)
            .collect();
        for id in due {
            let Some(conn) = self.net.wire.conns.get_mut(&id) else {
                continue;
            };
            let events = conn.tcb.expire(now);
            let over = conn.tcb.state == State::Closed;
            self.net.wire.dirty.insert(id);
            self.happen(id, events);
            if over {
                self.forget(id);
            }
        }
    }

    /// The socket `accept` gives for a connection to `listener`.
    pub(crate) fn child(
        &mut self,
        listener: &SocketRef,
        local: SocketAddr,
        remote: SocketAddr,
    ) -> SocketRef {
        let id = FileId(*self.next_id);
        *self.next_id += 1;
        let l = listener.borrow();
        let cred = Cred::of(l.cred.uid, l.cred.gid);
        let now = self.vfs.clock.at(self.host.now());
        let ino = self.vfs.new_socket_inode(&cred, now);
        let ns = Rc::clone(&l.ns);
        let mut made = Socket::new(id, ino, l.domain, l.kind, l.protocol, l.cred, ns);
        made.opts = l.opts;
        made.local = Some(SockAddr::Inet(local));
        made.remote = Some(SockAddr::Inet(remote));
        made.phase = Phase::Connected;
        Rc::new(RefCell::new(made))
    }

    /// Puts a connection where `accept` finds it.
    pub(crate) fn queue(&mut self, listener: &SocketRef, child: SocketRef) {
        let mut l = listener.borrow_mut();
        if let Link::Listen(queue) = &mut l.link {
            queue.ready.push_back(child);
        }
        l.queues.wake_readers(self.woken);
    }

    // ---- Out of the machine ----------------------------------------------------------------

    /// A segment that leaves the machine. Who it is for is stood for here: a connection that
    /// is asked for is asked of the host's relay, and made once the host has one.
    pub(super) fn segment_outside(&mut self, ns: &Rc<NetNs>, parcel: &Parcel) {
        let ip = &parcel.ip;
        let body = &parcel.bytes[ip.body..ip.end];
        let Some(segment) = Segment::read(body) else {
            return;
        };
        let (from, to) = (
            SocketAddr::new(ip.src, segment.from),
            SocketAddr::new(ip.dst, segment.to),
        );
        let begins = segment.flags & (SYN | ACK | RST) == SYN;
        if let Some(id) = self.net.wire.flows.get(&(0, to, from)).copied() {
            let state = self.net.wire.conns.get(&id).map(|conn| conn.tcb.state);
            if !(begins && state == Some(State::TimeWait)) {
                return self.take(id, &segment, &body[segment.data..], parcel, ns);
            }
            self.forget(id);
        }
        if !begins {
            if let Some(answer) = refuse(&segment, body.len() - segment.data) {
                let bytes = packet::packet(ip.dst, ip.src, TCP, 64, 0, &answer);
                self.arrives_outside(ns, bytes);
            }
            return;
        }
        if self.loose() >= LOOSE_MAX {
            return;
        }
        let host = self.net.relay_of(Weak::new());
        if let Err(errno) = self.host.net_connect(host, canonical(to)) {
            self.net.relays.remove(&host);
            return self.refuse_outside(ns, &parcel.bytes, errno);
        }
        let size = Self::segment_size(ns, RELAY_INDEX, to);
        let tcb = Tcb::accept(to, from, self.first_number(), size, &segment);
        let id = self.keep(
            (0, to, from),
            Conn {
                ns: Rc::downgrade(ns),
                tcb,
                end: End::Outside(host),
                // What asked, until it is answered.
                out: parcel.bytes.clone(),
                fin: false,
                held: true,
                broken: false,
                full: false,
                sent: Sent::own(Some(to.ip()), from.ip(), TCP),
            },
        );
        self.net.wire.outside.insert(host, id);
    }

    /// Says that a connection out of the machine is not to be had: `EACCES`, by which the host
    /// says that its policy has none there, as a router that does not let it through does.
    fn refuse_outside(&mut self, ns: &Rc<NetNs>, asked: &[u8], errno: Errno) {
        let Some(ip) = packet::Ip::read(asked) else {
            return;
        };
        let trouble = match errno {
            Errno::ECONNREFUSED => {
                let body = &asked[ip.body..ip.end];
                let answer = Segment::read(body).and_then(|segment| refuse(&segment, 0));
                let bytes =
                    answer.map(|answer| packet::packet(ip.dst, ip.src, TCP, 64, 0, &answer));
                return bytes.map_or((), |bytes| self.arrives_outside(ns, bytes));
            }
            Errno::EACCES | Errno::EPERM => Trouble::Prohibited,
            Errno::ENETUNREACH => Trouble::Net,
            _ => Trouble::Host,
        };
        self.arrives_outside(ns, icmp::about(ip.dst, asked, trouble));
    }

    fn happen_outside(&mut self, id: ConnId, host: ConnId, event: Event) {
        match event {
            Event::Data(data) => {
                if let Some(Relay { out, .. }) = self.net.relays.get_mut(&host) {
                    let first = out.is_empty();
                    out.extend_from_slice(&data);
                    if first {
                        self.host.net_send_ready(host);
                    }
                }
            }
            Event::Fin => {
                if let Some(relay) = self.net.relays.get_mut(&host) {
                    relay.fin = true;
                    self.host.net_send_ready(host);
                }
            }
            Event::Reset | Event::TimedOut => {
                self.net.relays.remove(&host);
                self.host.net_reset(host);
                self.forget(id);
            }
            Event::Room => {
                let conn = self.net.wire.conns.get_mut(&id);
                if conn.is_some_and(|conn| std::mem::take(&mut conn.full)) {
                    self.host.net_recv_ready(host);
                }
            }
            Event::Established => {}
        }
    }

    /// The host has the connection, or with `Err` has none.
    pub(crate) fn host_connected(&mut self, host: ConnId, result: Result<(), Errno>) {
        let Some(id) = self.net.wire.outside.get(&host).copied() else {
            return;
        };
        let Some(conn) = self.net.wire.conns.get_mut(&id) else {
            return;
        };
        let asked = std::mem::take(&mut conn.out);
        conn.held = false;
        self.net.wire.dirty.insert(id);
        if let Err(errno) = result {
            let ns = conn.ns.upgrade();
            self.forget(id);
            self.net.relays.remove(&host);
            if let Some(ns) = ns {
                self.refuse_outside(&ns, &asked, errno);
            }
        }
    }

    /// The other end of a connection of the host sent its last byte, or with `broken` broke
    /// it off.
    pub(crate) fn host_ended(&mut self, host: ConnId, broken: bool) {
        let Some(id) = self.net.wire.outside.get(&host).copied() else {
            return;
        };
        if let Some(conn) = self.net.wire.conns.get_mut(&id) {
            conn.fin = true;
            conn.broken |= broken;
            self.net.wire.dirty.insert(id);
        }
        if broken {
            self.net.relays.remove(&host);
        }
    }

    /// The host offers bytes: how many were taken.
    pub(crate) fn host_gave(&mut self, host: ConnId, data: &[u8]) -> usize {
        let id = self.net.wire.outside.get(&host).copied();
        let Some(conn) = id.and_then(|id| self.net.wire.conns.get_mut(&id)) else {
            return data.len();
        };
        let taken = RELAY_BUFFER.saturating_sub(conn.out.len()).min(data.len());
        conn.out.extend_from_slice(&data[..taken]);
        conn.full = taken < data.len();
        self.net.wire.dirty.extend(id);
        taken
    }

    /// The host took bytes, so there is room for more.
    pub(crate) fn host_took(&mut self, host: ConnId) {
        if let Some(id) = self.net.wire.outside.get(&host).copied() {
            self.net.wire.dirty.insert(id);
        }
    }
}
