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
pub(crate) mod shown;

use std::cell::RefCell;
use std::collections::VecDeque;
use std::rc::{Rc, Weak};

use crate::abi::{Errno, Timespec, epoll, socket};
use crate::wait::{FileId, Queues};
use addr::SockAddr;
use net::ConnId;
use queue::{Came, RecvQueue, Taken};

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
/// What Linux makes of it once there is a connection over loopback, whose segments are large
/// (`tcp_sndbuf_expand`).
pub(crate) const TCP_SNDBUF_CONNECTED: u32 = 2_626_560;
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
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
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
    /// `SO_PEEK_OFF`: where the next `MSG_PEEK` begins; `None` is at what is next to be read.
    pub(crate) peek_off: Option<usize>,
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
    /// `TCP_QUICKACK`, `TCP_CONGESTION` by its place among those there are, `TCP_LINGER2` in
    /// seconds, `TCP_DEFER_ACCEPT` in tries, and the rest of TCP's, none of which changes how
    /// bytes go here.
    pub(crate) quickack: bool,
    pub(crate) congestion: u8,
    pub(crate) linger2: i32,
    pub(crate) defer_accept: u32,
    pub(crate) window_clamp: u32,
    /// The program chose the size of the send buffer (`SOCK_SNDBUF_LOCK`), which the sockets
    /// a listener gives are to know as well.
    pub(crate) sndbuf_locked: bool,
    pub(crate) maxseg: u32,
    pub(crate) syncnt: u32,
    /// `TCP_INQ`: a read says what is left.
    pub(crate) tell_left: bool,
    pub(crate) v6only: bool,
    pub(crate) tos: u32,
    pub(crate) ttl: u32,
    /// `IPV6_TCLASS` and `IPV6_UNICAST_HOPS`, -1 for what the route says.
    pub(crate) tclass: u32,
    pub(crate) hops: i32,
    /// How what goes to a group of IPv4 is sent, and of IPv6.
    pub(crate) multicast: [Multicast; 2],
    /// `IP_MTU_DISCOVER` and `IPV6_MTU_DISCOVER`.
    pub(crate) discover: [u8; 2],
    /// `SO_MARK` and `SO_BINDTODEVICE`.
    pub(crate) mark: u32,
    pub(crate) device: Option<u32>,
    /// What a message is to say of where it came from and how: of IPv4, of IPv6, and
    /// `SO_TIMESTAMP`.
    pub(crate) tell: [Tell; 2],
    pub(crate) tell_time: bool,
    /// `SO_TIMESTAMPNS`, which is one or the other.
    pub(crate) tell_nanos: bool,
    /// `IP_RECVERR`: everything that goes wrong is told, and kept to be read.
    pub(crate) tell_errors: bool,
    /// `IP_HDRINCL`: a raw socket is given the header too.
    pub(crate) whole: bool,
}

/// What a message of one version of IP is to say: `IP_PKTINFO`, `IP_RECVTTL`, `IP_RECVTOS`,
/// `IP_RECVORIGDSTADDR`, and the same of IPv6.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct Tell {
    pub(crate) place: bool,
    pub(crate) ttl: bool,
    pub(crate) tos: bool,
    pub(crate) dest: bool,
}

/// `IP_MULTICAST_TTL`, `IP_MULTICAST_LOOP` and `IP_MULTICAST_IF`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Multicast {
    pub(crate) ttl: u8,
    /// Who is in the group here gets it too.
    pub(crate) here: bool,
    /// The interface, 0 for what the route says, and an address of it that was given.
    pub(crate) index: u32,
    pub(crate) address: std::net::Ipv4Addr,
}

impl Multicast {
    const NEW: Self = Self {
        ttl: 1,
        here: true,
        index: 0,
        address: std::net::Ipv4Addr::UNSPECIFIED,
    };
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
            peek_off: None,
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
            quickack: true,
            congestion: 0,
            linger2: 60,
            defer_accept: 0,
            window_clamp: 0,
            sndbuf_locked: false,
            maxseg: 0,
            syncnt: 6,
            tell_left: false,
            v6only: false,
            tos: 0,
            ttl: 64,
            tclass: 0,
            hops: -1,
            multicast: [Multicast::NEW; 2],
            discover: [1; 2],
            mark: 0,
            device: None,
            tell: [Tell::default(); 2],
            tell_time: false,
            tell_nanos: false,
            tell_errors: false,
            whole: false,
        }
    }
}

/// A control message: its level, its type and its value.
pub(crate) type Told = (u32, u32, Vec<u8>);

/// The types of control messages, and the options that ask for them where one is both.
pub(crate) const SO_TIMESTAMP: u32 = 29;
pub(crate) const SO_TIMESTAMPNS: u32 = 35;
pub(crate) const IP_TOS: u32 = 1;
pub(crate) const IP_TTL: u32 = 2;
pub(crate) const IP_PKTINFO: u32 = 8;
pub(crate) const IP_RECVERR: u32 = 11;
pub(crate) const IP_ORIGDSTADDR: u32 = 20;
pub(crate) const IPV6_ORIGDSTADDR: u32 = 74;
pub(crate) const TCP_INQ: u32 = 36;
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
    /// `bind` named the address (`SOCK_BINDADDR_LOCK`), and the port.
    pub(crate) addr_locked: bool,
    pub(crate) port_asked: bool,
    /// What it sent as datagrams and nobody read, in the bytes that takes (`sk_wmem_alloc`).
    pub(crate) unread: Rc<std::cell::Cell<usize>>,
    /// When the last message that was read had come (`sk_stamp`).
    pub(crate) stamp: Option<Timespec>,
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
            addr_locked: false,
            stamp: None,
            port_asked: false,
            unread: Rc::default(),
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

    /// `sk_state`, the state of a connection of TCP as `tcp_info` and `/proc/net/tcp` give it.
    pub(crate) fn tcp_state(&self) -> u8 {
        const ESTABLISHED: u8 = 1;
        const SYN_SENT: u8 = 2;
        const FIN_WAIT2: u8 = 5;
        const CLOSE: u8 = 7;
        const CLOSE_WAIT: u8 = 8;
        const LISTEN: u8 = 10;
        match self.link {
            Link::Closed => CLOSE,
            Link::Listen(_) => LISTEN,
            Link::Pending(_) => SYN_SENT,
            Link::Peer(_) | Link::Remote(_) if self.shutdown & SEND_SHUTDOWN != 0 => FIN_WAIT2,
            Link::Peer(_) | Link::Remote(_) if self.fin_received => CLOSE_WAIT,
            Link::Peer(_) | Link::Remote(_) => ESTABLISHED,
        }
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

    /// The control messages this socket asked for with what came so.
    fn told_of(&self, came: Came) -> Vec<Told> {
        let Came {
            to,
            index,
            ttl,
            tos,
        } = came;
        let opts = &self.opts;
        let (ip, ipv6) = (socket::IPPROTO_IP, socket::IPPROTO_IPV6);
        let (v4, name) = (to.is_ipv4(), SockAddr::Inet(to).encode(to.is_ipv6()));
        let (port, to) = (to.port(), to.ip());
        let tell = opts.tell[usize::from(!v4)];
        let word = |value: u8| i32::from(value).to_le_bytes().to_vec();
        let mut all = Vec::new();
        if let (std::net::IpAddr::V4(to), true) = (to, opts.tell[1].place) {
            // An IPv6 socket is told of IPv4 in its own terms, and in the other's if it asks.
            let to = to.to_ipv6_mapped().octets();
            let place = [&to[..], &index.to_le_bytes()].concat();
            all.push((ipv6, IPV6_PKTINFO, place));
        }
        if tell.place {
            all.push(match to {
                std::net::IpAddr::V4(to) => {
                    // The address of its own that it came to, which for a group is not that.
                    let own = self.ns.device(index);
                    let own = own.and_then(|own| {
                        own.addresses.iter().find_map(|own| match own.ip {
                            std::net::IpAddr::V4(ip) => Some(ip),
                            std::net::IpAddr::V6(_) => None,
                        })
                    });
                    let own = own.filter(|_| to.is_multicast()).unwrap_or(to).octets();
                    let to = to.octets();
                    let place = [&index.to_le_bytes()[..], &own, &to].concat();
                    (ip, IP_PKTINFO, place)
                }
                std::net::IpAddr::V6(to) => {
                    let place = [&to.octets()[..], &index.to_le_bytes()].concat();
                    (ipv6, IPV6_PKTINFO, place)
                }
            });
        }
        if tell.ttl {
            let (level, kind) = if v4 {
                (ip, IP_TTL)
            } else {
                (ipv6, IPV6_HOPLIMIT)
            };
            all.push((level, kind, word(ttl)));
        }
        if tell.tos {
            all.push(if v4 {
                (ip, IP_TOS, vec![tos])
            } else {
                (ipv6, IPV6_TCLASS, word(tos))
            });
        }
        if tell.dest && port != 0 {
            all.push(if v4 {
                (ip, IP_ORIGDSTADDR, name)
            } else {
                (ipv6, IPV6_ORIGDSTADDR, name)
            });
        }
        all
    }

    /// The control messages for what was `taken` from the queue.
    pub(crate) fn told_with(&self, taken: &mut Taken) -> Vec<Told> {
        let mut all = std::mem::take(&mut taken.told);
        all.extend(taken.at.and_then(|at| self.time_told(at)));
        all.extend(taken.came.into_iter().flat_map(|came| self.told_of(came)));
        all
    }

    /// When something came, for who asked by `SO_TIMESTAMP` or `SO_TIMESTAMPNS`.
    pub(crate) fn time_told(&self, at: Timespec) -> Option<Told> {
        let (kind, part) = if self.opts.tell_nanos {
            (SO_TIMESTAMPNS, at.tv_nsec)
        } else if self.opts.tell_time {
            (SO_TIMESTAMP, at.tv_nsec / 1000)
        } else {
            return None;
        };
        let time = [at.tv_sec.to_le_bytes(), part.to_le_bytes()].concat();
        Some((socket::SOL_SOCKET, kind, time))
    }

    /// Whether there is room for another message, of any size.
    pub(crate) fn roomy(&self) -> bool {
        self.rx.room() < (self.opts.rcvbuf as usize).min(ROOM_MAX)
    }

    /// Whether there is room for a message of `length` bytes.
    pub(crate) fn takes(&self, length: usize) -> bool {
        // As on Linux, one that is larger than all the room is taken where nothing else waits.
        let held = self.rx.room();
        held == 0 || held + length <= (self.opts.rcvbuf as usize).min(ROOM_MAX)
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

    /// Bytes a stream sender may still put in `peer`'s queue: what a TCP peer's receive buffer
    /// and its own send buffer hold, or for Unix the sender's own send buffer, which Linux
    /// charges for bytes in flight.
    pub(crate) fn room(&self, peer: &Self) -> usize {
        let limit = if self.domain == Domain::Unix {
            self.opts.sndbuf
        } else {
            peer.opts.rcvbuf.saturating_add(self.opts.sndbuf)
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
        let inflight = match self.kind {
            Kind::Stream => self.peer().map_or(0, |peer| peer.borrow().rx.bytes()),
            _ => self.unread.get(),
        };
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
        // A peer that is connected back takes what the send buffer holds.
        let peer_full = self.peer().is_some_and(|peer| {
            let p = peer.borrow();
            let back = matches!(&p.link, Link::Peer(back)
                if back.upgrade().is_some_and(|back| std::ptr::eq(back.as_ptr(), self)));
            !back && p.rx.messages() > MAX_DGRAM_QLEN
        });
        if !peer_full && self.unix_writable() {
            mask |= epoll::EPOLLOUT | epoll::EPOLLWRNORM | epoll::EPOLLWRBAND;
        }
        mask
    }
}
