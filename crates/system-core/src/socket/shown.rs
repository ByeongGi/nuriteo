//! The sockets as `/proc/net` lists them: what `ss`, `netstat` and `lsof` read.

use std::fmt::Write;
use std::net::IpAddr;
use std::rc::Rc;

use super::addr::{SockAddr, UnixAddr, canonical};
use super::{Domain, Kind, Link, Phase, Socket, SocketRef};
use crate::inet::portless;

/// The files of `/proc/net` that list sockets.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Listed {
    Tcp,
    Tcp6,
    Udp,
    Udp6,
    Raw,
    Raw6,
    Unix,
}

impl Listed {
    fn has(self, sock: &Socket) -> bool {
        let of = |domain, kind| sock.domain == domain && sock.kind == kind;
        match self {
            Self::Tcp => of(Domain::Inet, Kind::Stream),
            Self::Tcp6 => of(Domain::Inet6, Kind::Stream),
            Self::Udp => of(Domain::Inet, Kind::Dgram) && !portless(sock),
            Self::Udp6 => of(Domain::Inet6, Kind::Dgram) && !portless(sock),
            Self::Raw => of(Domain::Inet, Kind::Raw),
            Self::Raw6 => of(Domain::Inet6, Kind::Raw),
            Self::Unix => sock.domain == Domain::Unix,
        }
    }

    fn header(self) -> &'static str {
        match self {
            Self::Tcp => {
                "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   \
                 uid  timeout inode"
            }
            Self::Udp | Self::Raw => {
                "   sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   \
                 uid  timeout inode ref pointer drops"
            }
            Self::Tcp6 => {
                "  sl  local_address                         remote_address                        \
                 st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode"
            }
            Self::Udp6 | Self::Raw6 => {
                "  sl  local_address                         remote_address                        \
                 st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops"
            }
            Self::Unix => "Num       RefCount Protocol Flags    Type St Inode Path",
        }
    }

    /// How wide Linux makes every line of the file, filling it with spaces.
    fn width(self) -> usize {
        match self {
            Self::Tcp => 149,
            Self::Udp | Self::Raw => 127,
            _ => 0,
        }
    }

    /// The text of the file with those of `sockets` that it lists.
    pub(crate) fn text(self, sockets: &[SocketRef]) -> Vec<u8> {
        let width = self.width();
        let mut out = format!("{:<width$}\n", self.header()).into_bytes();
        let mut row = 0;
        for sock in sockets {
            let s = sock.borrow();
            if !self.has(&s) {
                continue;
            }
            if self == Self::Unix {
                out.extend(unix(&s, Rc::strong_count(sock)));
                continue;
            }
            // Linux keeps no socket of IP in its tables that has no port.
            let idle = matches!(s.link, Link::Closed) && !s.bound && s.kind != Kind::Raw;
            if idle {
                continue;
            }
            let line = inet(&s, row, matches!(self, Self::Tcp | Self::Tcp6));
            writeln!(Out(&mut out), "{line:<width$}").expect("write to bytes");
            row += 1;
        }
        out
    }
}

/// Text written at the end of bytes.
struct Out<'a>(&'a mut Vec<u8>);

impl Write for Out<'_> {
    fn write_str(&mut self, text: &str) -> std::fmt::Result {
        self.0.extend_from_slice(text.as_bytes());
        Ok(())
    }
}

/// An address and a port, as the machine has the words of the address in memory.
fn place(name: Option<&SockAddr>, v6: bool) -> String {
    let Some(at) = name.and_then(SockAddr::inet) else {
        let zeros = if v6 { 32 } else { 8 };
        return format!("{:0zeros$}:0000", 0);
    };
    let words = |octets: &[u8]| {
        octets.chunks(4).fold(String::new(), |mut all, word| {
            let word = u32::from_le_bytes(word.try_into().expect("four"));
            write!(all, "{word:08X}").expect("write to string");
            all
        })
    };
    let ip = match (at.ip(), v6) {
        (IpAddr::V4(ip), true) => words(&ip.to_ipv6_mapped().octets()),
        (IpAddr::V6(ip), true) => words(&ip.octets()),
        (_, false) => match canonical(at).ip() {
            IpAddr::V4(ip) => words(&ip.octets()),
            IpAddr::V6(_) => words(&[0; 4]),
        },
    };
    format!("{ip}:{:04X}", at.port())
}

fn inet(s: &Socket, row: usize, tcp: bool) -> String {
    const ESTABLISHED: u8 = 1;
    const CLOSE: u8 = 7;
    let v6 = s.domain == Domain::Inet6;
    let connected = |name: &&SockAddr| name.inet().as_ref().is_some_and(|at| at.port() != 0);
    let remote = s
        .remote
        .as_ref()
        .filter(|name| !tcp || !s.listening() && connected(name));
    let state = match (tcp, remote) {
        (true, _) => s.tcp_state(),
        (false, Some(_)) => ESTABLISHED,
        (false, None) => CLOSE,
    };
    let (sent, unread) = match &s.link {
        // Of a listener the connections nobody took, and how many there may be.
        Link::Listen(listener) => (0, listener.ready.len()),
        _ => (0, s.rx.bytes()),
    };
    let mut line = format!(
        "{row:>width$}: {} {} {state:02X} {sent:08X}:{unread:08X} 00:00000000 00000000 {:5} {:8} {} ",
        place(s.local.as_ref(), v6),
        place(remote, v6),
        s.cred.uid,
        0,
        s.ino,
        width = if tcp { 4 } else { 5 },
    );
    line += if tcp {
        "1 0000000000000000 20 0 0 10 -1"
    } else {
        "2 0000000000000000 0"
    };
    line
}

fn unix(s: &Socket, references: usize) -> Vec<u8> {
    const ACCEPTS: u32 = 0x10000;
    // `SS_UNCONNECTED`, `SS_CONNECTING` and `SS_CONNECTED`.
    let state = match (&s.link, s.phase) {
        (Link::Peer(_), _) => 3,
        (_, Phase::Connecting) => 2,
        _ => 1,
    };
    let mut line = format!(
        "0000000000000000: {references:08X} {:08X} {:08X} {:04X} {state:02X} {:5}",
        0,
        if s.listening() { ACCEPTS } else { 0 },
        s.kind.raw(),
        s.ino
    )
    .into_bytes();
    match &s.local {
        Some(SockAddr::Unix(UnixAddr::Path(path))) => {
            line.push(b' ');
            line.extend(path.iter().take_while(|byte| **byte != 0));
        }
        Some(SockAddr::Unix(UnixAddr::Abstract(name))) => {
            line.extend(b" @");
            // What would end the name as a string is shown as it is at its beginning.
            line.extend(
                name.iter()
                    .map(|byte| if *byte == 0 { b'@' } else { *byte }),
            );
        }
        _ => {}
    }
    line.push(b'\n');
    line
}

/// `socket` and, of a listener, the connections nobody took yet.
pub(crate) fn with_waiting(socket: &SocketRef) -> Vec<SocketRef> {
    let mut all = vec![Rc::clone(socket)];
    if let Link::Listen(listener) = &socket.borrow().link {
        all.extend(listener.ready.iter().cloned());
    }
    all
}

/// The inode number of a socket, by which they are in the order they were made.
pub(crate) fn ino(socket: &SocketRef) -> u64 {
    socket.borrow().ino
}
