//! One end of a TCP connection whose segments are packets: what goes to another network
//! namespace or through a tunnel. Within a namespace two sockets hand each other their bytes,
//! and no segment is made.
//!
//! The state machine is that of RFC 9293 with a window scale, slow start and congestion
//! avoidance, a retransmission timer that backs off and a fast retransmission. A segment that
//! comes out of order is dropped and sent again by its sender: nothing here reorders, and what
//! is lost is lost to a full queue or a rule.
//!
//! The bytes to send are the connection's [`Conn`]'s: from the first that is not
//! acknowledged on.

use std::net::SocketAddr;

use super::packet::{ACK, FIN, PSH, RST, SYN, Segment};
use crate::abi::Timespec;
use crate::time::add;

/// The first wait for an acknowledgement, of a connection and of the request for one.
const WAIT: Timespec = Timespec {
    tv_sec: 0,
    tv_nsec: 300_000_000,
};
const SYN_WAIT: Timespec = Timespec {
    tv_sec: 1,
    tv_nsec: 0,
};
/// `TCP_RTO_MAX`: no wait is longer.
const LONGEST: i64 = 120;
/// `net.ipv4.tcp_syn_retries`, `tcp_synack_retries` and `tcp_retries2`.
const SYN_TRIES: u32 = 6;
const SYNACK_TRIES: u32 = 5;
const TRIES: u32 = 15;
/// `TCP_TIMEWAIT_LEN` and `tcp_fin_timeout`.
const LINGER: Timespec = Timespec {
    tv_sec: 60,
    tv_nsec: 0,
};
/// By how much the window this end offers is scaled.
const SCALE: u8 = 3;
/// Segments of the first window, and the acknowledgements repeated that mean one was lost.
const FIRST_WINDOW: usize = 10;
const DUPLICATES: u32 = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum State {
    SynSent,
    SynReceived,
    /// Established, and until both ends have sent and acknowledged their last byte.
    Open,
    TimeWait,
    Closed,
}

/// What became of a connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Event {
    Established,
    Data(Vec<u8>),
    /// The other end sent its last byte.
    Fin,
    Reset,
    TimedOut,
    /// The other end took bytes, so there is room for more.
    Room,
}

#[derive(Debug)]
pub(crate) struct Tcb {
    pub(crate) local: SocketAddr,
    pub(crate) remote: SocketAddr,
    pub(crate) state: State,
    /// The first byte not acknowledged, the next to send, and the last ever sent.
    una: u32,
    next: u32,
    most: u32,
    /// The next byte to come, and the edge of the window last offered.
    expected: u32,
    offered: u32,
    window: u32,
    scale: Option<u8>,
    mss: usize,
    congestion: usize,
    threshold: usize,
    duplicates: u32,
    tries: u32,
    pub(crate) timer: Option<Timespec>,
    /// The last byte was sent and is counted in `next`; the other end's has come.
    fin_sent: bool,
    fin_received: bool,
    /// An acknowledgement is owed.
    owed: bool,
    /// Nobody reads any more: the socket is closed.
    pub(crate) orphan: bool,
}

fn after(a: u32, b: u32) -> bool {
    a.wrapping_sub(b).cast_signed() > 0
}

fn bytes(count: usize) -> u32 {
    u32::try_from(count).unwrap_or(u32::MAX)
}

impl Tcb {
    fn new(local: SocketAddr, remote: SocketAddr, state: State, first: u32, mss: usize) -> Self {
        Self {
            local,
            remote,
            state,
            una: first,
            next: first,
            most: first,
            expected: 0,
            offered: 0,
            window: 0,
            scale: None,
            mss,
            congestion: FIRST_WINDOW * mss,
            threshold: usize::MAX,
            duplicates: 0,
            tries: 0,
            timer: None,
            fin_sent: false,
            fin_received: false,
            owed: false,
            orphan: false,
        }
    }

    /// The end that asks for a connection. `first` is its first sequence number and `mss` the
    /// largest segment it can take.
    pub(crate) fn connect(local: SocketAddr, remote: SocketAddr, first: u32, mss: usize) -> Self {
        Self::new(local, remote, State::SynSent, first, mss)
    }

    /// The end that was asked with `syn`.
    pub(crate) fn accept(
        local: SocketAddr,
        remote: SocketAddr,
        first: u32,
        mss: usize,
        syn: &Segment,
    ) -> Self {
        let mut made = Self::new(local, remote, State::SynReceived, first, mss);
        made.meet(syn);
        made
    }

    /// Takes what a SYN says of the other end.
    fn meet(&mut self, syn: &Segment) {
        self.expected = syn.seq.wrapping_add(1);
        self.offered = self.expected;
        self.window = u32::from(syn.window);
        self.scale = syn.scale;
        self.mss = self.mss.min(usize::from(syn.mss.unwrap_or(536)).max(64));
        self.congestion = FIRST_WINDOW * self.mss;
    }

    /// Starts the timer over, `tries` waits into it.
    fn arm(&mut self, now: Timespec) {
        let first = match self.state {
            State::SynSent | State::SynReceived => SYN_WAIT,
            _ => WAIT,
        };
        let mut wait = first;
        for _ in 0..self.tries {
            wait = add(wait, wait);
            if wait.tv_sec >= LONGEST {
                break;
            }
        }
        self.timer = Some(add(now, wait));
    }

    fn close(&mut self) {
        self.state = State::Closed;
        self.timer = None;
    }

    /// Whether the socket of this end may still be told of bytes that come.
    fn finished(&self) -> bool {
        self.fin_sent && self.una == self.next && self.fin_received
    }

    /// Whether a segment has bytes that did not come before.
    pub(crate) fn expects(&self, segment: &Segment, length: usize) -> bool {
        after(segment.seq.wrapping_add(bytes(length)), self.expected)
    }

    /// Takes a segment. `out` is what is to be sent, from the first byte not acknowledged, and
    /// `room` the bytes the socket can take. What it answers is in [`Self::output`].
    pub(crate) fn input(
        &mut self,
        segment: &Segment,
        data: &[u8],
        out: &mut Vec<u8>,
        room: usize,
        now: Timespec,
    ) -> Vec<Event> {
        let mut events = Vec::new();
        let flag = |bit| segment.flags & bit != 0;
        match self.state {
            State::Closed => return events,
            State::SynSent => {
                let answers = flag(ACK) && segment.ack == self.una.wrapping_add(1);
                if flag(ACK) && !answers {
                    return events;
                }
                if flag(RST) {
                    if answers {
                        self.close();
                        events.push(Event::Reset);
                    }
                    return events;
                }
                if flag(SYN) && answers {
                    self.meet(segment);
                    self.una = segment.ack;
                    self.next = self.una;
                    self.most = self.una;
                    self.state = State::Open;
                    self.tries = 0;
                    self.timer = None;
                    self.owed = true;
                    events.push(Event::Established);
                }
                return events;
            }
            State::SynReceived | State::Open | State::TimeWait => {}
        }

        // In the window, or of no use but to have the other end told where it is.
        let length = bytes(data.len()) + u32::from(flag(FIN)) + u32::from(flag(SYN));
        let end = segment.seq.wrapping_add(length);
        let acceptable = !after(segment.seq, self.expected) && !after(self.expected, end);
        if !acceptable {
            // Older, or after one that was lost.
            self.owed |= !flag(RST);
            if after(segment.seq, self.expected) || flag(RST) {
                return events;
            }
        }
        if flag(RST) {
            if segment.seq == self.expected {
                self.close();
                events.push(Event::Reset);
            }
            return events;
        }
        if flag(SYN) {
            // The answer to a request that was sent again was lost.
            self.owed = true;
            return events;
        }
        if !flag(ACK) {
            return events;
        }
        if self.state == State::SynReceived {
            if segment.ack != self.una.wrapping_add(1) {
                return events;
            }
            self.una = segment.ack;
            self.next = self.una;
            self.most = self.una;
            self.state = State::Open;
            self.tries = 0;
            self.timer = None;
            events.push(Event::Established);
        }
        self.acknowledged(
            segment,
            data.is_empty() && !flag(FIN),
            out,
            now,
            &mut events,
        );
        if self.state == State::TimeWait {
            self.owed |= length > 0;
            return events;
        }

        let known = self.expected.wrapping_sub(segment.seq) as usize;
        if !self.fin_received && length > 0 {
            let fresh = data.get(known..).unwrap_or(&[]);
            let taken = if self.orphan {
                fresh.len()
            } else {
                fresh.len().min(room)
            };
            if taken > 0 {
                self.expected = self.expected.wrapping_add(bytes(taken));
                if !self.orphan {
                    events.push(Event::Data(fresh[..taken].to_vec()));
                }
            }
            self.owed = true;
            if flag(FIN) && taken == fresh.len() && known <= data.len() {
                self.expected = self.expected.wrapping_add(1);
                self.fin_received = true;
                events.push(Event::Fin);
            }
        }
        if self.finished() {
            self.state = State::TimeWait;
            self.timer = Some(add(now, LINGER));
        }
        events
    }

    /// Takes the acknowledgement and the window of a segment.
    fn acknowledged(
        &mut self,
        segment: &Segment,
        bare: bool,
        out: &mut Vec<u8>,
        now: Timespec,
        events: &mut Vec<Event>,
    ) {
        let window = u32::from(segment.window) << self.scale.unwrap_or(0);
        if after(segment.ack, self.most) {
            self.owed = true;
            return;
        }
        if after(segment.ack, self.una) {
            let mut count = segment.ack.wrapping_sub(self.una) as usize;
            self.una = segment.ack;
            if after(self.una, self.next) {
                self.next = self.una;
            }
            // The last of them may be the end, which is no byte of `out`.
            if count > out.len() {
                count = out.len();
                self.fin_sent = true;
            }
            out.drain(..count);
            self.congestion += if self.congestion < self.threshold {
                count.min(self.mss)
            } else {
                (self.mss * self.mss / self.congestion).max(1)
            };
            self.duplicates = 0;
            self.tries = 0;
            self.timer = None;
            if self.una != self.next {
                self.arm(now);
            }
            if count > 0 {
                events.push(Event::Room);
            }
        } else if bare && segment.ack == self.una && self.una != self.next && window == self.window
        {
            self.duplicates += 1;
            if self.duplicates == DUPLICATES {
                self.lost();
            }
        }
        self.window = window;
    }

    /// Goes back to the first byte that is not acknowledged.
    fn lost(&mut self) {
        let flying = self.next.wrapping_sub(self.una) as usize;
        self.threshold = (flying / 2).max(2 * self.mss);
        self.congestion = self.threshold;
        self.next = self.una;
        self.fin_sent = false;
    }

    /// The timer went off.
    pub(crate) fn expire(&mut self, now: Timespec) -> Vec<Event> {
        self.timer = None;
        let most = match self.state {
            State::TimeWait | State::Closed => {
                self.close();
                return Vec::new();
            }
            State::SynSent => SYN_TRIES,
            State::SynReceived => SYNACK_TRIES,
            State::Open => TRIES,
        };
        // An end nobody waits for does not wait for ever for the other's.
        let waits = self.una == self.next && self.fin_sent && self.orphan;
        if self.tries >= most || waits {
            self.close();
            return vec![Event::TimedOut];
        }
        self.tries += 1;
        if self.state == State::Open {
            self.lost();
            self.congestion = self.mss;
        } else {
            self.next = self.una;
        }
        self.arm(now);
        Vec::new()
    }

    fn segment(&self, seq: u32, flags: u8, room: usize) -> Segment {
        let syn = flags & SYN != 0;
        let scale = if syn || self.scale.is_none() {
            0
        } else {
            SCALE
        };
        Segment {
            from: self.local.port(),
            to: self.remote.port(),
            seq,
            ack: if flags & ACK != 0 { self.expected } else { 0 },
            flags,
            window: u16::try_from(room >> scale).unwrap_or(u16::MAX),
            mss: syn.then(|| u16::try_from(self.mss).unwrap_or(u16::MAX)),
            // An answer names a scale only if the request did.
            scale: (syn && (self.state == State::SynSent || self.scale.is_some())).then_some(SCALE),
            data: 0,
        }
    }

    /// The segments to send now: of `out`, and its end if `fin`, what the windows let through.
    pub(crate) fn output(
        &mut self,
        out: &[u8],
        fin: bool,
        room: usize,
        now: Timespec,
    ) -> Vec<Vec<u8>> {
        let mut segments = Vec::new();
        match self.state {
            State::Closed => return segments,
            State::SynSent | State::SynReceived => {
                let again = std::mem::take(&mut self.owed);
                if self.next == self.una || again {
                    let flags = if self.state == State::SynSent {
                        SYN
                    } else {
                        SYN | ACK
                    };
                    segments.push(self.segment(self.una, flags, room).write(&[]));
                    self.next = self.una.wrapping_add(1);
                    self.most = self.next;
                    if self.timer.is_none() {
                        self.arm(now);
                    }
                }
                return segments;
            }
            State::Open | State::TimeWait => {}
        }
        // Once the window was all but shut, that it is open again has to be said.
        let edge = self.offered.wrapping_sub(self.expected) as usize;
        if !self.orphan && edge < self.mss && room >= self.mss && !self.fin_received {
            self.owed = true;
        }
        if self.state == State::Open {
            let probes = self.window == 0 && self.tries > 0;
            let window = if probes {
                1
            } else {
                (self.window as usize).min(self.congestion)
            };
            loop {
                let sent = self.next.wrapping_sub(self.una) as usize;
                if self.fin_sent || sent > out.len() {
                    break;
                }
                let length = (out.len() - sent)
                    .min(self.mss)
                    .min(window.saturating_sub(sent));
                let last = fin && sent + length == out.len();
                if length == 0 && !last {
                    break;
                }
                let mut flags = ACK;
                if sent + length == out.len() {
                    flags |= PSH;
                }
                if last {
                    flags |= FIN;
                    self.fin_sent = true;
                }
                let segment = self.segment(self.next, flags, room);
                segments.push(segment.write(&out[sent..sent + length]));
                self.next = self.next.wrapping_add(bytes(length) + u32::from(last));
                if after(self.next, self.most) {
                    self.most = self.next;
                }
            }
            if self.timer.is_none() {
                if self.una != self.next || !out.is_empty() {
                    self.arm(now);
                } else if self.orphan && self.fin_sent {
                    self.timer = Some(add(now, LINGER));
                }
            }
        }
        if self.owed && segments.is_empty() {
            segments.push(self.segment(self.next, ACK, room).write(&[]));
        }
        if !segments.is_empty() {
            self.owed = false;
            self.offered = self.expected.wrapping_add(bytes(room));
        }
        segments
    }

    /// The segment that ends the connection at once.
    pub(crate) fn abort(&mut self) -> Option<Vec<u8>> {
        let told = match self.state {
            State::Open | State::SynReceived => {
                Some(self.segment(self.next, RST | ACK, 0).write(&[]))
            }
            State::SynSent | State::TimeWait | State::Closed => None,
        };
        self.close();
        told
    }
}

/// The segment that asks for a connection, as the rules are shown one.
pub(crate) fn request(from: u16, to: u16) -> Vec<u8> {
    let asks = Segment {
        from,
        to,
        seq: 0,
        ack: 0,
        flags: SYN,
        window: u16::MAX,
        mss: None,
        scale: None,
        data: 0,
    };
    asks.write(&[])
}

/// The answer to a segment for which there is nobody, as RFC 9293 has it; none to a reset.
pub(crate) fn refuse(segment: &Segment, data: usize) -> Option<Vec<u8>> {
    if segment.flags & RST != 0 {
        return None;
    }
    let ends = u32::from(segment.flags & SYN != 0) + u32::from(segment.flags & FIN != 0);
    let (seq, ack, flags) = if segment.flags & ACK != 0 {
        (segment.ack, 0, RST)
    } else {
        let ack = segment.seq.wrapping_add(bytes(data) + ends);
        (0, ack, RST | ACK)
    };
    let answer = Segment {
        from: segment.to,
        to: segment.from,
        seq,
        ack,
        flags,
        window: 0,
        mss: None,
        scale: None,
        data: 0,
    };
    Some(answer.write(&[]))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROOM: usize = 65_536;

    fn at(ms: i64) -> Timespec {
        Timespec {
            tv_sec: ms / 1000,
            tv_nsec: ms % 1000 * 1_000_000,
        }
    }

    struct End {
        tcb: Tcb,
        out: Vec<u8>,
        fin: bool,
        got: Vec<u8>,
        events: Vec<Event>,
    }

    impl End {
        fn new(tcb: Tcb) -> Self {
            Self {
                tcb,
                out: Vec::new(),
                fin: false,
                got: Vec::new(),
                events: Vec::new(),
            }
        }

        fn take(&mut self, raw: &[u8], now: Timespec) {
            let segment = Segment::read(raw).expect("a segment");
            let data = &raw[segment.data..];
            for event in self.tcb.input(&segment, data, &mut self.out, ROOM, now) {
                match event {
                    Event::Data(data) => self.got.extend_from_slice(&data),
                    other => self.events.push(other),
                }
            }
        }

        fn give(&mut self, now: Timespec) -> Vec<Vec<u8>> {
            self.tcb.output(&self.out, self.fin, ROOM, now)
        }
    }

    /// Carries segments both ways until there are none, but for those `lose` picks by number.
    fn carry(a: &mut End, b: &mut End, now: Timespec, lose: &mut dyn FnMut() -> bool) {
        loop {
            let (there, back) = (a.give(now), b.give(now));
            if there.is_empty() && back.is_empty() {
                break;
            }
            for raw in there {
                if !lose() {
                    b.take(&raw, now);
                }
            }
            for raw in back {
                if !lose() {
                    a.take(&raw, now);
                }
            }
        }
    }

    fn pair() -> (End, End) {
        let (one, two) = (
            "10.0.0.1:1000".parse().expect("an address"),
            "10.0.0.2:80".parse().expect("an address"),
        );
        let mut client = End::new(Tcb::connect(one, two, u32::MAX - 5, 1460));
        let syn = client.give(at(0)).remove(0);
        let read = Segment::read(&syn).expect("a segment");
        let server = End::new(Tcb::accept(two, one, 77, 1460, &read));
        (client, server)
    }

    #[test]
    fn a_connection_is_made_carries_bytes_both_ways_and_ends() {
        let (mut client, mut server) = pair();
        let data: Vec<u8> = (0..200_000_u32)
            .map(|byte| (byte * 7).to_le_bytes()[0])
            .collect();
        client.out.clone_from(&data);
        server.out = b"hello".to_vec();
        carry(&mut client, &mut server, at(0), &mut || false);
        assert_eq!(client.events[0], Event::Established);
        assert_eq!(server.events[0], Event::Established);
        assert!(server.got == data && client.got == b"hello");
        client.fin = true;
        carry(&mut client, &mut server, at(1), &mut || false);
        assert_eq!(server.events.last(), Some(&Event::Fin));
        server.out = b"bye".to_vec();
        server.fin = true;
        carry(&mut client, &mut server, at(2), &mut || false);
        assert_eq!(client.got, b"hellobye");
        assert_eq!(client.tcb.state, State::TimeWait);
        assert_eq!(server.tcb.state, State::TimeWait);
        client.tcb.expire(at(70_000));
        assert_eq!(client.tcb.state, State::Closed);
    }

    #[test]
    fn what_is_lost_is_sent_again() {
        let (mut client, mut server) = pair();
        let data: Vec<u8> = (0..300_000_u32)
            .map(|byte| (byte * 13).to_le_bytes()[0])
            .collect();
        client.out.clone_from(&data);
        client.fin = true;
        server.fin = true;
        let mut count = 0_u32;
        let mut now = 0;
        while server.got.len() < data.len() || !server.events.contains(&Event::Fin) {
            carry(&mut client, &mut server, at(now), &mut || {
                count += 1;
                count % 7 == 3
            });
            now += 50;
            for end in [&mut client, &mut server] {
                if end.tcb.timer.is_some_and(|timer| timer <= at(now)) {
                    assert_eq!(end.tcb.expire(at(now)), []);
                }
            }
            assert!(now < 600_000, "it gets through: {}", server.got.len());
        }
        assert!(server.got == data);
    }

    #[test]
    fn a_request_nobody_answers_is_given_up_and_one_refused_is_reset() {
        let (mut client, _) = pair();
        let mut sent = 1;
        loop {
            let at = client.tcb.timer.expect("it waits");
            let events = client.tcb.expire(at);
            if events == [Event::TimedOut] {
                break;
            }
            sent += client.give(at).len();
        }
        assert_eq!(sent, 7);

        let (mut client, _) = pair();
        client.tcb.next = client.tcb.una;
        let syn = client.give(at(0)).remove(0);
        let segment = Segment::read(&syn).expect("a segment");
        let no = refuse(&segment, 0).expect("an answer");
        client.take(&no, at(0));
        assert_eq!(client.events, [Event::Reset]);
    }
}
