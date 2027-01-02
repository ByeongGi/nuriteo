//! Sockets: `AF_UNIX`, and `AF_INET` and `AF_INET6` on loopback, entirely inside the kernel, with
//! outbound TCP through the host relay.
//!
//! A socket is shared by the files that refer to it. A connected socket holds its peer weakly
//! and delivers into the peer's receive queue; closing either side updates the other
//! explicitly, so no reference cycle keeps a pair alive. Readiness follows Linux `tcp_poll`,
//! `datagram_poll`, `unix_poll`, and `unix_dgram_poll` over the same state: the TCP-like
//! connection state, `sk_shutdown`, `sk_err`, and the queues.

pub(crate) mod addr;
pub(crate) mod conn;
pub(crate) mod filter;
pub(crate) mod link;
pub(crate) mod net;
pub(crate) mod netif;
pub(crate) mod netlink;
pub(crate) mod queue;
pub(crate) mod room;
pub(crate) mod rtnl;

use std::cell::RefCell;
use std::collections::VecDeque;
use std::rc::{Rc, Weak};

use crate::abi::{Errno, Timespec, epoll, socket};
use crate::wait::{FileId, Queues};
use addr::SockAddr;
use net::ConnId;
use queue::RecvQueue;

/// `sk_shutdown` bits.
pub(crate) const RCV_SHUTDOWN: u8 = 1;
pub(crate) const SEND_SHUTDOWN: u8 = 2;
pub(crate) const SHUTDOWN_MASK: u8 = 3;

/// `net.core.wmem_default` and `rmem_default`: buffer sizes of new Unix and UDP sockets.
pub(crate) const DEFAULT_BUF: u32 = 212_992;
/// `net.core.rmem_max` and `wmem_max`: the largest buffer `SO_RCVBUF` and `SO_SNDBUF` set.
pub(crate) const MAX_BUF: u32 = 212_992;
/// The middle of `net.ipv4.tcp_rmem`: the receive buffer of a new TCP socket.
pub(crate) const TCP_RCVBUF: u32 = 131_072;
/// The middle of `net.ipv4.tcp_wmem`: the send buffer of a new TCP socket.
pub(crate) const TCP_SNDBUF: u32 = 16_384;
/// `net.unix.max_dgram_qlen`: datagrams a Unix socket queues before senders wait.
pub(crate) const MAX_DGRAM_QLEN: usize = 10;

/// What waits for a socket of messages at most, however much it asked for with
/// `SO_RCVBUFFORCE`.
const ROOM_MAX: usize = 64 << 20;

pub(crate) type SocketRef = Rc<RefCell<Socket>>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Domain {
    Unix,
    Inet,
    Inet6,
    /// A routing socket: `AF_NETLINK` with `NETLINK_ROUTE`.
    Netlink,
    /// What goes over the links: `AF_PACKET`.
    Packet,
}

impl Domain {
    pub(crate) fn raw(self) -> u32 {
        match self {
            Self::Unix => socket::AF_UNIX,
            Self::Inet => socket::AF_INET,
            Self::Inet6 => socket::AF_INET6,
            Self::Netlink => socket::AF_NETLINK,
            Self::Packet => link::AF_PACKET,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Kind {
    Stream,
    Dgram,
    Seqpacket,
    /// Packets of one protocol of IP.
    Raw,
}

impl Kind {
    pub(crate) fn raw(self) -> u32 {
        match self {
            Self::Stream => socket::SOCK_STREAM,
            Self::Dgram => socket::SOCK_DGRAM,
            Self::Seqpacket => socket::SOCK_SEQPACKET,
            Self::Raw => socket::SOCK_RAW,
        }
    }

    /// Connection-oriented: stream and seqpacket.
    pub(crate) fn connected(self) -> bool {
        matches!(self, Self::Stream | Self::Seqpacket)
    }
}

/// Linux `socket->state`, which `connect` consults apart from the connection itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Phase {
    Unconnected,
    Connecting,
    Connected,
}

/// The connection underneath, as Linux `sk_state` tracks it.
#[derive(Debug)]
pub(crate) enum Link {
    /// `TCP_CLOSE`: never connected, or the connection ended.
    Closed,
    Listen(Listener),
    /// `TCP_SYN_SENT`: waiting for room in a listener's backlog or for the host relay.
    Pending(Pending),
    /// Established with a kernel socket, or for a datagram socket its default peer.
    Peer(Weak<RefCell<Socket>>),
    /// Established through the host relay.
    Remote(ConnId),
}

#[derive(Debug)]
pub(crate) enum Pending {
    Listener(Weak<RefCell<Socket>>),
    Relay(ConnId),
}

/// A listening socket's queues.
#[derive(Debug, Default)]
pub(crate) struct Listener {
    pub(crate) backlog: usize,
    /// Established connections `accept` takes, oldest first.
    pub(crate) ready: VecDeque<SocketRef>,
    /// TCP clients that found the backlog full, completed as `accept` makes room.
    pub(crate) waiting: VecDeque<Weak<RefCell<Socket>>>,
}

impl Listener {
    /// Linux `sk_acceptq_is_full`: the queue holds one more than the backlog.
    pub(crate) fn full(&self) -> bool {
        self.ready.len() > self.backlog
    }
}

/// The identity a Unix socket reports to its peer with `SO_PEERCRED`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Ucred {
    pub(crate) pid: u32,
    pub(crate) uid: u32,
    pub(crate) gid: u32,
}

/// Option values `setsockopt` stores and `getsockopt` reads back.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Options {
    pub(crate) reuseaddr: bool,
    pub(crate) reuseport: bool,
    pub(crate) keepalive: bool,
    pub(crate) broadcast: bool,
    pub(crate) no_check: bool,
    pub(crate) oobinline: bool,
    pub(crate) passcred: bool,
    /// `SO_PASSPIDFD`: each message comes with a descriptor of the process that sent it.
    pub(crate) passpidfd: bool,
    /// `SO_PASSSEC`. Nothing here labels anybody, so that nothing is passed.
    pub(crate) passsec: bool,
    pub(crate) rcvbuf: u32,
    pub(crate) sndbuf: u32,
    pub(crate) rcvlowat: u32,
    /// `SO_LINGER`: on, and seconds.
    pub(crate) linger: (bool, u32),
    /// `SO_RCVTIMEO`: how long `recv` and `accept` wait; `None` is for ever.
    pub(crate) rcvtimeo: Option<Timespec>,
    /// `SO_SNDTIMEO`, for `send` and `connect`.
    pub(crate) sndtimeo: Option<Timespec>,
    pub(crate) priority: u32,
    pub(crate) nodelay: bool,
    pub(crate) cork: bool,
    pub(crate) keepidle: u32,
    pub(crate) keepintvl: u32,
    pub(crate) keepcnt: u32,
    /// `TCP_USER_TIMEOUT` in milliseconds.
    pub(crate) user_timeout: u32,
    /// `TCP_MAXSEG`, 0 when none was asked for.
    pub(crate) maxseg: u32,
    pub(crate) v6only: bool,
    pub(crate) tos: u32,
    pub(crate) ttl: u32,
    /// `SO_MARK` and `SO_BINDTODEVICE`.
    pub(crate) mark: u32,
    pub(crate) device: Option<u32>,
    /// What a message is to say of where it came from and how: `IP_PKTINFO`, `IP_RECVTTL`,
    /// `IP_RECVTOS` and the same of IPv6, and `SO_TIMESTAMP`.
    pub(crate) tell_place: bool,
    pub(crate) tell_ttl: bool,
    pub(crate) tell_tos: bool,
    pub(crate) tell_time: bool,
    /// `IP_RECVERR`: everything that goes wrong is told, and kept to be read.
    pub(crate) tell_errors: bool,
    /// `IP_HDRINCL`: a raw socket is given the header too.
    pub(crate) whole: bool,
}

impl Options {
    /// Whether it is to hear who sent each message.
    pub(crate) fn asks_who(&self) -> bool {
        self.passcred || self.passpidfd
    }

    fn new(domain: Domain, kind: Kind) -> Self {
        let tcp = domain != Domain::Unix && kind == Kind::Stream;
        Self {
            reuseaddr: false,
            reuseport: false,
            keepalive: false,
            broadcast: false,
            no_check: false,
            oobinline: false,
            passcred: false,
            passpidfd: false,
            passsec: false,
            rcvbuf: if tcp { TCP_RCVBUF } else { DEFAULT_BUF },
            sndbuf: if tcp { TCP_SNDBUF } else { DEFAULT_BUF },
            rcvlowat: 1,
            linger: (false, 0),
            rcvtimeo: None,
            sndtimeo: None,
            priority: 0,
            nodelay: false,
            cork: false,
            keepidle: 7200,
            keepintvl: 75,
            keepcnt: 9,
            user_timeout: 0,
            maxseg: 0,
            v6only: false,
            tos: 0,
            ttl: 64,
            mark: 0,
            device: None,
            tell_place: false,
            tell_ttl: false,
            tell_tos: false,
            tell_time: false,
            tell_errors: false,
            whole: false,
        }
    }
}

/// A control message: its level, its type and its value.
pub(crate) type Told = (u32, u32, Vec<u8>);

/// The types of control messages, and the options that ask for them where one is both.
pub(crate) const SO_TIMESTAMP: u32 = 29;
pub(crate) const IP_TOS: u32 = 1;
pub(crate) const IP_TTL: u32 = 2;
pub(crate) const IP_PKTINFO: u32 = 8;
pub(crate) const IP_RECVERR: u32 = 11;
pub(crate) const IPV6_RECVERR: u32 = 25;
pub(crate) const IPV6_PKTINFO: u32 = 50;
pub(crate) const IPV6_HOPLIMIT: u32 = 52;
pub(crate) const IPV6_TCLASS: u32 = 67;

#[derive(Debug)]
pub(crate) struct Socket {
    pub(crate) queues: Queues,
    /// Inode number on sockfs.
    pub(crate) ino: u64,
    pub(crate) domain: Domain,
    pub(crate) kind: Kind,
    pub(crate) protocol: u32,
    pub(crate) phase: Phase,
    pub(crate) link: Link,
    /// The bound address; an unbound socket reports the wildcard.
    pub(crate) local: Option<SockAddr>,
    /// The peer, or a datagram socket's default destination.
    pub(crate) remote: Option<SockAddr>,
    pub(crate) rx: RecvQueue,
    pub(crate) shutdown: u8,
    /// `sk_err`: reported once by the next call or `SO_ERROR`.
    pub(crate) error: Option<Errno>,
    pub(crate) opts: Options,
    pub(crate) cred: Ucred,
    /// The network namespace it was made in, where it stays.
    pub(crate) ns: Rc<netif::NetNs>,
    pub(crate) peer_cred: Option<Ucred>,
    /// A path-bound Unix socket's inode, which keeps the binding findable.
    pub(crate) path_inode: Option<crate::vfs::InodeId>,
    /// The host relay refused inbound bytes since the guest last made room.
    pub(crate) relay_blocked: bool,
    /// The peer's FIN arrived (Linux `SOCK_DONE`): from then on a read with nothing queued returns
    /// end of file, even after an RST leaves an error, which only writes and `SO_ERROR` report.
    pub(crate) fin_received: bool,
    /// Holds a port in the port tables.
    pub(crate) bound: bool,
    /// The port came from `bind`, so a failed connect keeps it (`SOCK_BINDPORT_LOCK`).
    pub(crate) port_locked: bool,
    /// The multicast groups it joined, by interface. A connection a listener accepts starts
    /// with none.
    pub(crate) groups: Vec<(u32, std::net::IpAddr)>,
    /// A datagram begun with `MSG_MORE`: where it goes, and what is in it so far.
    pub(crate) begun: Option<(std::net::SocketAddr, Vec<u8>)>,
    /// What went wrong with what was sent, for who asked to be told all of it: `IP_RECVERR`.
    pub(crate) failures: queue::RecvQueue,
    /// The types of ICMP messages a raw socket does not want, a bit for each.
    pub(crate) unwanted: [u32; 8],
    /// What says which messages it gets, and how much of them.
    pub(crate) filter: Option<filter::Reader>,
    /// `SO_LOCK_FILTER`: the filter stays as it is.
    pub(crate) filter_locked: bool,
    /// It waits in the queue of a listener: nobody had it yet to ask who sends to it.
    pub(crate) unaccepted: bool,
    /// Of `AF_PACKET`, what it hears.
    pub(crate) tap: Option<Box<link::Tap>>,
    /// Of `AF_NETLINK`, whether what asks for all there is says which of it
    /// (`NETLINK_GET_STRICT_CHK`).
    pub(crate) strict: bool,
}

impl Socket {
    pub(crate) fn new(
        id: FileId,
        ino: u64,
        domain: Domain,
        kind: Kind,
        protocol: u32,
        cred: Ucred,
        ns: Rc<netif::NetNs>,
    ) -> Self {
        Self {
            queues: Queues::new(id),
            ino,
            domain,
            kind,
            protocol,
            phase: Phase::Unconnected,
            link: Link::Closed,
            local: None,
            remote: None,
            rx: RecvQueue::default(),
            shutdown: 0,
            error: None,
            opts: Options::new(domain, kind),
            cred,
            ns,
            peer_cred: None,
            path_inode: None,
            relay_blocked: false,
            fin_received: false,
            bound: false,
            port_locked: false,
            groups: Vec::new(),
            begun: None,
            failures: queue::RecvQueue::default(),
            unwanted: [0; 8],
            filter: None,
            filter_locked: false,
            unaccepted: false,
            tap: None,
            strict: false,
        }
    }

    pub(crate) fn tcp(&self) -> bool {
        self.domain != Domain::Unix && self.kind == Kind::Stream
    }

    pub(crate) fn listening(&self) -> bool {
        matches!(self.link, Link::Listen(_))
    }

    pub(crate) fn peer(&self) -> Option<SocketRef> {
        match &self.link {
            Link::Peer(peer) => peer.upgrade(),
            Link::Closed | Link::Listen(_) | Link::Pending(_) | Link::Remote(_) => None,
        }
    }

    /// The time of a message, if this socket asked for that.
    pub(crate) fn time_told(&self, now: Timespec) -> Vec<Told> {
        if !self.opts.tell_time {
            return Vec::new();
        }
        let micros = now.tv_nsec / 1000;
        let time = [now.tv_sec.to_le_bytes(), micros.to_le_bytes()].concat();
        vec![(socket::SOL_SOCKET, SO_TIMESTAMP, time)]
    }

    /// The control messages this socket asked for with what came to `to` by the interface
    /// `index`.
    pub(crate) fn told_of(
        &self,
        to: std::net::IpAddr,
        index: u32,
        ttl: u8,
        tos: u8,
        now: Timespec,
    ) -> Vec<Told> {
        let opts = &self.opts;
        let (ip, ipv6) = (socket::IPPROTO_IP, socket::IPPROTO_IPV6);
        let v4 = to.is_ipv4();
        let word = |value: u8| i32::from(value).to_le_bytes().to_vec();
        let mut all = Vec::new();
        all.extend(self.time_told(now));
        if opts.tell_place {
            all.push(match to {
                std::net::IpAddr::V4(to) => {
                    let to = to.octets();
                    let place = [&index.to_le_bytes()[..], &to, &to].concat();
                    (ip, IP_PKTINFO, place)
                }
                std::net::IpAddr::V6(to) => {
                    let place = [&to.octets()[..], &index.to_le_bytes()].concat();
                    (ipv6, IPV6_PKTINFO, place)
                }
            });
        }
        if opts.tell_ttl {
            let (level, kind) = if v4 {
                (ip, IP_TTL)
            } else {
                (ipv6, IPV6_HOPLIMIT)
            };
            all.push((level, kind, word(ttl)));
        }
        if opts.tell_tos {
            all.push(if v4 {
                (ip, IP_TOS, vec![tos])
            } else {
                (ipv6, IPV6_TCLASS, word(tos))
            });
        }
        all
    }

    /// Whether there is room for another message, of any size.
    pub(crate) fn roomy(&self) -> bool {
        self.rx.room() < (self.opts.rcvbuf as usize).min(ROOM_MAX)
    }

    /// Whether there is room for a message of `length` bytes.
    pub(crate) fn takes(&self, length: usize) -> bool {
        self.rx.room() + length <= (self.opts.rcvbuf as usize).min(ROOM_MAX)
    }

    /// Takes a message if there is room for it; with none it is lost.
    pub(crate) fn take_record(
        &mut self,
        record: queue::Record,
        woken: &mut Vec<crate::wait::WaitKey>,
    ) {
        if self.takes(record.data.len()) {
            self.rx.push(record);
            self.queues.wake_readers(woken);
        }
    }

    /// Takes `sk_err`, as `sock_error` and `SO_ERROR` do.
    pub(crate) fn take_error(&mut self) -> Option<Errno> {
        self.error.take()
    }

    /// Bytes a stream sender may still put in `peer`'s queue: a TCP peer's receive buffer, or
    /// for Unix the sender's own send buffer, which Linux charges for bytes in flight.
    pub(crate) fn room(&self, peer: &Self) -> usize {
        let limit = if self.domain == Domain::Unix {
            self.opts.sndbuf
        } else {
            peer.opts.rcvbuf
        } as usize;
        limit.saturating_sub(peer.rx.taken())
    }

    /// Readiness as epoll bits.
    pub(crate) fn poll(&self) -> u32 {
        match (self.domain, self.kind) {
            (Domain::Unix, Kind::Dgram) => self.unix_dgram_poll(),
            (Domain::Unix, _) => self.unix_poll(),
            (_, Kind::Stream) => self.tcp_poll(),
            (_, Kind::Dgram | Kind::Seqpacket | Kind::Raw) => self.datagram_poll(),
        }
    }

    fn readable(&self) -> u32 {
        if self.rx.is_empty() {
            0
        } else {
            epoll::EPOLLIN | epoll::EPOLLRDNORM
        }
    }

    fn error_bits(&self) -> u32 {
        if self.error.is_some() || !self.failures.is_empty() {
            epoll::EPOLLERR
        } else {
            0
        }
    }

    /// Linux `tcp_poll`.
    fn tcp_poll(&self) -> u32 {
        if let Link::Listen(listener) = &self.link {
            return if listener.ready.is_empty() {
                0
            } else {
                epoll::EPOLLIN | epoll::EPOLLRDNORM
            };
        }
        let closed = matches!(self.link, Link::Closed);
        let mut mask = 0;
        if self.shutdown == SHUTDOWN_MASK || closed {
            mask |= epoll::EPOLLHUP;
        }
        if self.shutdown & RCV_SHUTDOWN != 0 {
            mask |= epoll::EPOLLIN | epoll::EPOLLRDNORM | epoll::EPOLLRDHUP;
        }
        if !matches!(self.link, Link::Pending(_)) {
            mask |= self.readable();
            if self.shutdown & SEND_SHUTDOWN != 0 || self.stream_writable() {
                mask |= epoll::EPOLLOUT | epoll::EPOLLWRNORM;
            }
        }
        mask | self.error_bits()
    }

    /// Whether a stream send to a kernel peer would find room now; other states never wait
    /// for the peer's queue.
    fn stream_writable(&self) -> bool {
        self.peer().is_none_or(|peer| self.room(&peer.borrow()) > 0)
    }

    /// Linux `datagram_poll`, for UDP.
    fn datagram_poll(&self) -> u32 {
        let mut mask = self.error_bits();
        if self.shutdown & RCV_SHUTDOWN != 0 {
            mask |= epoll::EPOLLRDHUP | epoll::EPOLLIN | epoll::EPOLLRDNORM;
        }
        if self.shutdown == SHUTDOWN_MASK {
            mask |= epoll::EPOLLHUP;
        }
        // A frame in the memory of a program is there to be read as one in the queue is.
        if self.tap.as_deref().is_some_and(|tap| tap.unread) {
            mask |= epoll::EPOLLIN | epoll::EPOLLRDNORM;
        }
        mask | self.readable() | epoll::EPOLLOUT | epoll::EPOLLWRNORM | epoll::EPOLLWRBAND
    }

    /// Linux `unix_poll`, for Unix stream and seqpacket sockets.
    fn unix_poll(&self) -> u32 {
        let mut mask = self.error_bits();
        if self.shutdown == SHUTDOWN_MASK {
            mask |= epoll::EPOLLHUP;
        }
        if self.shutdown & RCV_SHUTDOWN != 0 {
            mask |= epoll::EPOLLRDHUP | epoll::EPOLLIN | epoll::EPOLLRDNORM;
        }
        if let Link::Listen(listener) = &self.link {
            if !listener.ready.is_empty() {
                mask |= epoll::EPOLLIN | epoll::EPOLLRDNORM;
            }
            return mask;
        }
        mask |= self.readable();
        if matches!(self.link, Link::Closed) {
            mask |= epoll::EPOLLHUP;
        }
        if self.unix_writable() {
            mask |= epoll::EPOLLOUT | epoll::EPOLLWRNORM | epoll::EPOLLWRBAND;
        }
        mask
    }

    /// Linux `unix_writable`: bytes in flight stay within a quarter of the send buffer.
    fn unix_writable(&self) -> bool {
        let inflight = self.peer().map_or(0, |peer| peer.borrow().rx.bytes());
        inflight * 4 <= self.opts.sndbuf as usize
    }

    /// Linux `unix_dgram_poll`: writable unless the connected peer's queue is full.
    fn unix_dgram_poll(&self) -> u32 {
        let mut mask = self.error_bits();
        if self.shutdown & RCV_SHUTDOWN != 0 {
            mask |= epoll::EPOLLRDHUP | epoll::EPOLLIN | epoll::EPOLLRDNORM;
        }
        if self.shutdown == SHUTDOWN_MASK {
            mask |= epoll::EPOLLHUP;
        }
        mask |= self.readable();
        let peer_full = self
            .peer()
            .is_some_and(|peer| peer.borrow().rx.messages() > MAX_DGRAM_QLEN);
        if !peer_full {
            mask |= epoll::EPOLLOUT | epoll::EPOLLWRNORM | epoll::EPOLLWRBAND;
        }
        mask
    }
}
