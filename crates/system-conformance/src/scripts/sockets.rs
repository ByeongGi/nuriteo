//! Sockets: TCP and UDP on loopback, Unix stream, datagram, and seqpacket sockets, descriptor
//! passing, readiness, and options. Every script uses its own ports because Linux keeps closed
//! TCP ports in `TIME_WAIT`.

use std::net::Ipv6Addr;

use system_core::abi::{epoll, fcntl, ioctl, open, signal, socket as so};

use crate::script::{
    Arg, Expect, Normalizer, Script, Spawn, TaskLabel, cwd, inet, inet6, p, pipe_fds, rights, sys,
    unix_abstract, unix_path,
};

const LO: [u8; 4] = [127, 0, 0, 1];
const INET: u32 = so::AF_INET;
const INET6: u32 = so::AF_INET6;
const UNIX: u32 = so::AF_UNIX;
const STREAM: u32 = so::SOCK_STREAM;
const DGRAM: u32 = so::SOCK_DGRAM;
const SEQPACKET: u32 = so::SOCK_SEQPACKET;
const NONBLOCK: u32 = so::SOCK_NONBLOCK;
const SOL: u32 = so::SOL_SOCKET;

fn other() -> TaskLabel {
    TaskLabel(1)
}

/// Expects the step appended after this one plus `later` to release this one.
fn blocks(s: &Script, later: usize) -> Expect {
    Expect::BlocksUntil {
        until: s.steps.len() + 1 + later,
        then: Normalizer::DEFAULT,
    }
}

fn opt(s: &mut Script, fd: &Arg, level: u32, name: u32) {
    s.step(sys::getsockopt(fd.clone(), level, name, 4));
}

fn tcp_server(s: &mut Script, port: u16) -> Arg {
    let srv = s.step(sys::socket(INET, STREAM, 0));
    s.step(sys::setsockopt_int(srv.clone(), SOL, so::SO_REUSEADDR, 1));
    s.step(sys::bind(srv.clone(), inet(LO, port)));
    s.step(sys::listen(srv.clone(), 8));
    srv
}

/// A connected TCP pair: the client and the accepted socket.
fn tcp_pair(s: &mut Script, srv: &Arg, port: u16) -> (Arg, Arg) {
    let cli = s.step(sys::socket(INET, STREAM, 0));
    s.step(sys::connect(cli.clone(), inet(LO, port)));
    let acc = s.step(sys::accept4(srv.clone(), 0));
    (cli, acc)
}

fn epoll_on(s: &mut Script, fd: &Arg, events: u32) -> Arg {
    let ep = s.step(sys::epoll_create1(0));
    s.step(sys::epoll_ctl(
        ep.clone(),
        epoll::EPOLL_CTL_ADD,
        fd.clone(),
        Some((events, 1)),
    ));
    ep
}

fn pattern(len: usize) -> Vec<u8> {
    (0..len)
        .map(|index| u8::try_from(index % 251).expect("below 251"))
        .collect()
}

pub(super) fn socket_basics(s: &mut Script) {
    let tcp = s.step(sys::socket(INET, STREAM, 0));
    let udp6 = s.step(sys::socket(INET6, DGRAM | NONBLOCK | so::SOCK_CLOEXEC, 0));
    let unix = s.step(sys::socket(UNIX, STREAM, 0));
    let raw = s.step(sys::socket(UNIX, so::SOCK_RAW, 0));
    let seq = s.step(sys::socket(UNIX, SEQPACKET, 0));
    s.step(sys::socket(INET, STREAM, so::IPPROTO_UDP));
    s.step(sys::socket(INET, SEQPACKET, 0));
    s.step(sys::socket(INET, STREAM | 0x10, 0));
    s.step(sys::socket(INET, 11, 0));
    s.step(sys::socket(999, STREAM, 0));
    s.step(sys::socket(UNIX, STREAM, 7));
    s.step(sys::socket(INET, so::SOCK_RAW, 0));
    s.step(sys::socketpair(INET, STREAM, 0));
    s.step(sys::fstat(tcp.clone()));
    s.step(sys::fcntl(tcp.clone(), fcntl::F_GETFL, 0));
    s.step(sys::fcntl(udp6.clone(), fcntl::F_GETFL, 0));
    s.step(sys::fcntl(udp6.clone(), fcntl::F_GETFD, 0));
    s.step(sys::readlinkat(cwd(), p("/proc/self/fd/0"), 64));
    s.step(sys::openat(cwd(), p("/proc/self/fd/0"), open::O_RDWR, 0));
    for fd in [&tcp, &udp6, &unix, &raw, &seq] {
        for name in [
            so::SO_TYPE,
            so::SO_DOMAIN,
            so::SO_PROTOCOL,
            so::SO_ACCEPTCONN,
            so::SO_ERROR,
            so::SO_RCVBUF,
            so::SO_SNDBUF,
            so::SO_KEEPALIVE,
            so::SO_REUSEADDR,
        ] {
            opt(s, fd, SOL, name);
        }
        s.step(sys::getsockname(fd.clone()));
        s.step(sys::getpeername(fd.clone()));
    }
    s.step(sys::read(tcp.clone(), 8));
    s.step(sys::write(tcp.clone(), b"x"));
    s.step(sys::sendto(udp6.clone(), b"x", 0, None));
    s.step(sys::accept4(tcp.clone(), 0));
    s.step(sys::accept4(tcp.clone(), 0x1));
    s.step(sys::shutdown(tcp.clone(), 7));
    s.step(sys::shutdown(tcp.clone(), so::SHUT_RDWR));
    s.step(sys::read(unix.clone(), 8));
    s.step(sys::write(unix.clone(), b"x"));
    s.step(sys::read(seq.clone(), 8));
    s.step(sys::listen(unix.clone(), 1));
    s.step(sys::shutdown(unix.clone(), so::SHUT_RD));
    let pipe = s.step(sys::pipe2(0));
    let (r, w) = pipe_fds(&pipe);
    s.step(sys::bind(r.clone(), inet(LO, 20_000)));
    s.step(sys::getsockname(w.clone()));
    s.step(sys::listen(Arg::Int(99), 1));
    for fd in [tcp, udp6, unix, raw, seq, r, w] {
        s.step(sys::close(fd));
    }
}

pub(super) fn tcp_loopback(s: &mut Script) {
    const PORT: u16 = 20_101;
    let srv = tcp_server(s, PORT);
    s.step(sys::getsockname(srv.clone()));
    opt(s, &srv, SOL, so::SO_ACCEPTCONN);
    s.step(sys::getpeername(srv.clone()));
    let cli = s.step(sys::socket(INET, STREAM, 0));
    s.step(sys::connect(cli.clone(), inet(LO, PORT)));
    s.step(sys::connect(cli.clone(), inet(LO, PORT)));
    let acc = s.step(sys::accept4(srv.clone(), so::SOCK_CLOEXEC | NONBLOCK));
    s.step(sys::fcntl(acc.clone(), fcntl::F_GETFD, 0));
    s.step(sys::fcntl(acc.clone(), fcntl::F_GETFL, 0));
    s.step(sys::getsockname(cli.clone()));
    s.step(sys::getpeername(cli.clone()));
    s.step(sys::getsockname(acc.clone()));
    s.step(sys::getpeername(acc.clone()));
    opt(s, &acc, SOL, so::SO_ACCEPTCONN);
    s.step(sys::write(cli.clone(), b"hello"));
    s.step(sys::ioctl(acc.clone(), ioctl::FIONREAD, Arg::Out(4)));
    s.step(sys::read(acc.clone(), 64));
    s.step(sys::read(acc.clone(), 64));
    s.step(sys::writev(acc.clone(), &[b"ab", b"cd"]));
    s.step(sys::recvfrom(cli.clone(), 64, so::MSG_PEEK, true));
    s.step(sys::read(cli.clone(), 2));
    s.step(sys::recvfrom(cli.clone(), 64, so::MSG_DONTWAIT, false));
    s.step(sys::recvfrom(cli.clone(), 64, so::MSG_DONTWAIT, false));
    s.step(sys::sendto(cli.clone(), b"to", 0, Some(inet(LO, 9))));
    s.step(sys::read(acc.clone(), 64));
    s.step(sys::shutdown(cli.clone(), so::SHUT_WR));
    s.step(sys::write(cli.clone(), b"no"));
    s.step(sys::read(acc.clone(), 64));
    s.step(sys::write(acc.clone(), b"late"));
    s.step(sys::read(cli.clone(), 64));
    s.step(sys::close(acc));
    s.step(sys::read(cli.clone(), 64));
    s.step(sys::fcntl(
        srv.clone(),
        fcntl::F_SETFL,
        i64::from(open::O_NONBLOCK),
    ));
    s.step(sys::accept4(srv.clone(), 0));
    s.step(sys::close(cli));
    s.step(sys::close(srv));
}

pub(super) fn tcp_errors(s: &mut Script) {
    const PORT: u16 = 20_201;
    let cli = s.step(sys::socket(INET, STREAM, 0));
    s.step(sys::connect(cli.clone(), inet(LO, PORT)));
    s.step(sys::getsockname(cli.clone()));
    s.step(sys::connect(cli.clone(), inet(LO, PORT)));
    let a = s.step(sys::socket(INET, STREAM, 0));
    let b = s.step(sys::socket(INET, STREAM, 0));
    s.step(sys::bind(a.clone(), inet(LO, PORT)));
    s.step(sys::bind(a.clone(), inet(LO, PORT + 1)));
    s.step(sys::bind(b.clone(), inet(LO, PORT)));
    s.step(sys::bind(b.clone(), inet([0, 0, 0, 0], PORT)));
    s.step(sys::bind(b.clone(), inet([127, 0, 0, 2], PORT)));
    s.step(sys::bind(b.clone(), inet([10, 1, 2, 3], PORT)));
    s.step(sys::bind(b.clone(), inet6(Ipv6Addr::LOCALHOST, PORT)));
    s.step(sys::bind(b.clone(), inet(LO, PORT)[..8].to_vec()));
    let mut unspec = inet([0, 0, 0, 0], PORT + 2);
    unspec[0] = 0;
    s.step(sys::bind(b.clone(), unspec));
    s.step(sys::getsockname(b.clone()));
    let c = s.step(sys::socket(INET, STREAM, 0));
    let d = s.step(sys::socket(INET, STREAM, 0));
    s.step(sys::setsockopt_int(c.clone(), SOL, so::SO_REUSEADDR, 1));
    s.step(sys::setsockopt_int(d.clone(), SOL, so::SO_REUSEADDR, 1));
    s.step(sys::bind(c.clone(), inet(LO, PORT + 3)));
    s.step(sys::bind(d.clone(), inet(LO, PORT + 3)));
    s.step(sys::listen(c.clone(), 1));
    s.step(sys::listen(d.clone(), 1));
    let e = s.step(sys::socket(INET, STREAM, 0));
    s.step(sys::setsockopt_int(e.clone(), SOL, so::SO_REUSEADDR, 1));
    s.step(sys::bind(e.clone(), inet(LO, PORT + 3)));
    s.step(sys::listen(a.clone(), 1));
    s.step(sys::connect(a.clone(), inet(LO, PORT + 3)));
    let (cli2, acc) = tcp_pair(s, &c, PORT + 3);
    s.step(sys::connect(cli2.clone(), inet(LO, PORT + 3)));
    s.step(sys::listen(cli2.clone(), 1));
    s.step(sys::bind(cli2.clone(), inet(LO, 0)));
    s.step(sys::connect(cli2.clone(), inet6(Ipv6Addr::LOCALHOST, PORT)));
    for fd in [cli, a, b, c, d, e, cli2, acc] {
        s.step(sys::close(fd));
    }
}

pub(super) fn tcp_nonblocking_connect(s: &mut Script) {
    const PORT: u16 = 20_301;
    let srv = tcp_server(s, PORT);
    let cli = s.step(sys::socket(INET, STREAM | NONBLOCK, 0));
    let ep = s.step(sys::epoll_create1(0));
    s.step(sys::epoll_ctl(
        ep.clone(),
        epoll::EPOLL_CTL_ADD,
        cli.clone(),
        Some((
            epoll::EPOLLIN | epoll::EPOLLOUT | epoll::EPOLLRDHUP | epoll::EPOLLET,
            1,
        )),
    ));
    s.step(sys::epoll_wait(ep.clone(), 4, 0));
    s.step(sys::connect(cli.clone(), inet(LO, PORT)));
    s.step(sys::epoll_wait(ep.clone(), 4, 100));
    s.step(sys::epoll_wait(ep.clone(), 4, 0));
    opt(s, &cli, SOL, so::SO_ERROR);
    s.step(sys::connect(cli.clone(), inet(LO, PORT)));
    s.step(sys::connect(cli.clone(), inet(LO, PORT)));
    let acc = s.step(sys::accept4(srv.clone(), 0));
    s.step(sys::write(acc.clone(), b"hi"));
    s.step(sys::epoll_wait(ep.clone(), 4, 0));
    s.step(sys::read(cli.clone(), 8));
    s.step(sys::read(cli.clone(), 8));
    s.step(sys::close(acc));
    s.step(sys::epoll_wait(ep.clone(), 4, 100));
    s.step(sys::close(ep));
    let refused = s.step(sys::socket(INET, STREAM | NONBLOCK, 0));
    s.step(sys::connect(refused.clone(), inet(LO, PORT + 1)));
    s.step(sys::ppoll(&[(refused.clone(), 0x7)], Some(100_000_000)));
    opt(s, &refused, SOL, so::SO_ERROR);
    opt(s, &refused, SOL, so::SO_ERROR);
    s.step(sys::ppoll(&[(refused.clone(), 0x7)], Some(0)));
    s.step(sys::connect(refused.clone(), inet(LO, PORT + 1)));
    s.step(sys::connect(refused.clone(), inet(LO, PORT + 1)));
    opt(s, &refused, SOL, so::SO_ERROR);
    s.step(sys::read(refused.clone(), 8));
    let again = s.step(sys::socket(INET, STREAM | NONBLOCK, 0));
    s.step(sys::connect(again.clone(), inet(LO, PORT + 1)));
    s.step(sys::ppoll(&[(again.clone(), 0x7)], Some(100_000_000)));
    s.step(sys::connect(again.clone(), inet(LO, PORT + 1)));
    for fd in [srv, cli, refused, again] {
        s.step(sys::close(fd));
    }
}

/// A blocking writer moves more than the buffers hold while the reader takes it with
/// `MSG_WAITALL`; then a non-blocking writer fills the connection.
pub(super) fn tcp_transfer(s: &mut Script) {
    const PORT: u16 = 20_401;
    const BIG: usize = 512 * 1024;
    let srv = s.step(sys::socket(INET, STREAM, 0));
    s.step(sys::setsockopt_int(srv.clone(), SOL, so::SO_REUSEADDR, 1));
    s.step(sys::setsockopt_int(srv.clone(), SOL, so::SO_RCVBUF, 16_384));
    s.step(sys::setsockopt_int(srv.clone(), SOL, so::SO_SNDBUF, 16_384));
    s.step(sys::bind(srv.clone(), inet(LO, PORT)));
    s.step(sys::listen(srv.clone(), 8));
    let cli = s.step(sys::socket(INET, STREAM, 0));
    s.step(sys::setsockopt_int(cli.clone(), SOL, so::SO_RCVBUF, 16_384));
    s.step(sys::setsockopt_int(cli.clone(), SOL, so::SO_SNDBUF, 16_384));
    s.step(sys::connect(cli.clone(), inet(LO, PORT)));
    let acc = s.step(sys::accept4(srv.clone(), 0));
    let data = pattern(BIG);
    let writer = blocks(s, 0);
    s.step_with(other(), sys::write(cli.clone(), &data), writer);
    s.step(sys::recvfrom(acc.clone(), BIG, so::MSG_WAITALL, false));
    let back = blocks(s, 0);
    s.step_with(other(), sys::write(acc.clone(), &data), back);
    s.step(sys::recvfrom(cli.clone(), BIG, so::MSG_WAITALL, false));
    s.step(sys::fcntl(
        cli.clone(),
        fcntl::F_SETFL,
        i64::from(open::O_NONBLOCK),
    ));
    s.expect(
        sys::write(cli.clone(), &data),
        Expect::Normalize(Normalizer::SUCCESS_ONLY),
    );
    s.expect(sys::write(cli.clone(), &data[..4096]), Expect::Ignore);
    s.expect(sys::write(cli.clone(), &data[..4096]), Expect::Ignore);
    s.expect(sys::write(cli.clone(), &data[..4096]), Expect::Ignore);
    s.step(sys::ppoll(&[(cli.clone(), 0x4)], Some(0)));
    s.expect(
        sys::recvfrom(acc.clone(), BIG, so::MSG_DONTWAIT, false),
        Expect::Normalize(Normalizer::SUCCESS_ONLY),
    );
    s.expect(
        sys::recvfrom(acc.clone(), BIG, so::MSG_DONTWAIT, false),
        Expect::Ignore,
    );
    s.step(sys::ppoll(&[(cli.clone(), 0x4)], Some(100_000_000)));
    for fd in [cli, acc, srv] {
        s.step(sys::close(fd));
    }
}

pub(super) fn tcp_half_close_and_reset(s: &mut Script) {
    const PORT: u16 = 20_501;
    let srv = tcp_server(s, PORT);
    let (cli, acc) = tcp_pair(s, &srv, PORT);
    let ep = epoll_on(
        s,
        &cli,
        epoll::EPOLLIN | epoll::EPOLLOUT | epoll::EPOLLRDHUP,
    );
    s.step(sys::epoll_wait(ep.clone(), 4, 0));
    s.step(sys::write(acc.clone(), b"data"));
    s.step(sys::shutdown(acc.clone(), so::SHUT_WR));
    s.step(sys::epoll_wait(ep.clone(), 4, 100));
    s.step(sys::read(cli.clone(), 64));
    s.step(sys::read(cli.clone(), 64));
    s.step(sys::write(cli.clone(), b"reply"));
    s.step(sys::read(acc.clone(), 64));
    s.step(sys::shutdown(cli.clone(), so::SHUT_WR));
    s.step(sys::epoll_wait(ep.clone(), 4, 100));
    s.step(sys::read(acc.clone(), 64));
    s.step(sys::close(ep));
    s.step(sys::close(acc));
    s.step(sys::close(cli));

    let (cli, acc) = tcp_pair(s, &srv, PORT);
    s.step(sys::write(cli.clone(), b"unread"));
    s.step(sys::close(acc));
    s.step(sys::ppoll(&[(cli.clone(), 0x2007)], Some(100_000_000)));
    opt(s, &cli, SOL, so::SO_ERROR);
    s.step(sys::read(cli.clone(), 64));
    s.step(sys::write(cli.clone(), b"x"));
    s.step(sys::close(cli));

    let (cli, acc) = tcp_pair(s, &srv, PORT);
    s.step(sys::write(acc.clone(), b"pending"));
    s.step(sys::close(acc));
    s.step(sys::read(cli.clone(), 3));
    s.step(sys::read(cli.clone(), 64));
    s.step(sys::read(cli.clone(), 64));
    s.step(sys::write(cli.clone(), b"first"));
    s.step(sys::ppoll(&[(cli.clone(), 0x2007)], Some(100_000_000)));
    s.step(sys::write(cli.clone(), b"second"));
    s.step(sys::sendto(cli.clone(), b"third", so::MSG_NOSIGNAL, None));
    s.step(sys::close(cli));

    // A FIN, then an RST before anything reads: reads see end of file; the RST's EPIPE is left for SO_ERROR.
    let (cli, acc) = tcp_pair(s, &srv, PORT);
    s.step(sys::shutdown(acc.clone(), so::SHUT_WR));
    s.step(sys::write(cli.clone(), b"unread"));
    s.step(sys::close(acc));
    s.step(sys::ppoll(&[(cli.clone(), 0x2007)], Some(100_000_000)));
    s.step(sys::read(cli.clone(), 64));
    s.step(sys::read(cli.clone(), 64));
    opt(s, &cli, SOL, so::SO_ERROR);
    s.step(sys::read(cli.clone(), 64));
    s.step(sys::close(cli));

    let (cli, acc) = tcp_pair(s, &srv, PORT);
    s.step(sys::setsockopt(
        cli.clone(),
        SOL,
        so::SO_LINGER,
        [1_i32.to_le_bytes(), 0_i32.to_le_bytes()].concat(),
    ));
    s.step(sys::close(cli));
    s.step(sys::ppoll(&[(acc.clone(), 0x2007)], Some(100_000_000)));
    s.step(sys::read(acc.clone(), 64));
    s.step(sys::read(acc.clone(), 64));
    s.step(sys::close(acc));

    let (cli, acc) = tcp_pair(s, &srv, PORT);
    let read = blocks(s, 0);
    s.step_with(other(), sys::read(cli.clone(), 64), read);
    s.step(sys::shutdown(acc.clone(), so::SHUT_RDWR));
    s.step(sys::close(acc));
    s.step(sys::close(cli));
    s.step(sys::close(srv));
}

pub(super) fn tcp_listener_queue(s: &mut Script) {
    const PORT: u16 = 20_601;
    let srv = tcp_server(s, PORT);
    let ep = epoll_on(s, &srv, epoll::EPOLLIN);
    s.step(sys::epoll_wait(ep.clone(), 4, 0));
    let a = s.step(sys::socket(INET, STREAM, 0));
    s.step(sys::connect(a.clone(), inet(LO, PORT)));
    let b = s.step(sys::socket(INET, STREAM, 0));
    s.step(sys::connect(b.clone(), inet(LO, PORT)));
    s.step(sys::epoll_wait(ep.clone(), 4, 100));
    s.step(sys::write(b.clone(), b"from b"));
    let first = s.step(sys::accept4(srv.clone(), 0));
    let second = s.step(sys::accept4(srv.clone(), 0));
    s.step(sys::read(second.clone(), 64));
    s.step(sys::epoll_wait(ep.clone(), 4, 0));
    let c = s.step(sys::socket(INET, STREAM, 0));
    let accept = blocks(s, 0);
    s.step_with(other(), sys::accept4(srv.clone(), 0), accept);
    s.step(sys::connect(c.clone(), inet(LO, PORT)));
    let d = s.step(sys::socket(INET, STREAM, 0));
    s.step(sys::connect(d.clone(), inet(LO, PORT)));
    s.step(sys::close(srv));
    s.step(sys::ppoll(&[(d.clone(), 0x2007)], Some(100_000_000)));
    s.step(sys::read(d.clone(), 8));
    s.step(sys::connect(a.clone(), inet(LO, PORT)));
    let late = s.step(sys::socket(INET, STREAM, 0));
    s.step(sys::connect(late.clone(), inet(LO, PORT)));
    for fd in [ep, a, b, first, second, c, d, late] {
        s.step(sys::close(fd));
    }
}

pub(super) fn tcp_dual_stack(s: &mut Script) {
    const PORT: u16 = 20_701;
    let srv = s.step(sys::socket(INET6, STREAM, 0));
    opt(s, &srv, so::IPPROTO_IPV6, so::IPV6_V6ONLY);
    s.step(sys::setsockopt_int(srv.clone(), SOL, so::SO_REUSEADDR, 1));
    s.step(sys::bind(srv.clone(), inet6(Ipv6Addr::UNSPECIFIED, PORT)));
    s.step(sys::setsockopt_int(
        srv.clone(),
        so::IPPROTO_IPV6,
        so::IPV6_V6ONLY,
        1,
    ));
    s.step(sys::listen(srv.clone(), 4));
    let v4 = s.step(sys::socket(INET, STREAM, 0));
    s.step(sys::bind(v4.clone(), inet([0, 0, 0, 0], PORT)));
    s.step(sys::connect(v4.clone(), inet(LO, PORT)));
    let acc4 = s.step(sys::accept4(srv.clone(), 0));
    s.step(sys::getsockname(acc4.clone()));
    s.step(sys::getpeername(acc4.clone()));
    let v6 = s.step(sys::socket(INET6, STREAM, 0));
    s.step(sys::connect(v6.clone(), inet6(Ipv6Addr::LOCALHOST, PORT)));
    s.step(sys::getsockname(v6.clone()));
    let acc6 = s.step(sys::accept4(srv.clone(), 0));
    s.step(sys::getpeername(acc6.clone()));
    let mapped = s.step(sys::socket(INET6, STREAM, 0));
    s.step(sys::connect(
        mapped.clone(),
        inet6(std::net::Ipv4Addr::LOCALHOST.to_ipv6_mapped(), PORT),
    ));
    s.step(sys::getsockname(mapped.clone()));
    let acc_mapped = s.step(sys::accept4(srv.clone(), 0));
    s.step(sys::getsockname(acc_mapped.clone()));
    s.step(sys::write(v4.clone(), b"four"));
    s.step(sys::read(acc4.clone(), 8));

    let only = s.step(sys::socket(INET6, STREAM, 0));
    s.step(sys::setsockopt_int(
        only.clone(),
        so::IPPROTO_IPV6,
        so::IPV6_V6ONLY,
        1,
    ));
    opt(s, &only, so::IPPROTO_IPV6, so::IPV6_V6ONLY);
    s.step(sys::bind(
        only.clone(),
        inet6(Ipv6Addr::UNSPECIFIED, PORT + 1),
    ));
    s.step(sys::listen(only.clone(), 4));
    let v4only = s.step(sys::socket(INET, STREAM, 0));
    s.step(sys::connect(v4only.clone(), inet(LO, PORT + 1)));
    let mapped_only = s.step(sys::socket(INET6, STREAM, 0));
    s.step(sys::setsockopt_int(
        mapped_only.clone(),
        so::IPPROTO_IPV6,
        so::IPV6_V6ONLY,
        1,
    ));
    s.step(sys::bind(
        mapped_only.clone(),
        inet6(std::net::Ipv4Addr::LOCALHOST.to_ipv6_mapped(), 0),
    ));
    s.step(sys::connect(
        mapped_only.clone(),
        inet6(std::net::Ipv4Addr::LOCALHOST.to_ipv6_mapped(), PORT),
    ));
    s.step(sys::bind(
        mapped_only.clone(),
        inet6(Ipv6Addr::LOCALHOST, 0),
    ));
    s.step(sys::getsockname(mapped_only.clone()));
    s.step(sys::bind(v4.clone(), inet(LO, 0)));
    let v6addr = s.step(sys::socket(INET6, STREAM, 0));
    s.step(sys::connect(v6addr.clone(), inet(LO, PORT)));
    s.step(sys::bind(
        v6addr.clone(),
        inet6("2001:db8::1".parse().expect("ip"), 0),
    ));
    for fd in [
        srv,
        v4,
        acc4,
        v6,
        acc6,
        mapped,
        acc_mapped,
        only,
        v4only,
        mapped_only,
        v6addr,
    ] {
        s.step(sys::close(fd));
    }
}

/// A listener in one process and a client in a child process it spawns.
pub(super) fn tcp_across_processes(s: &mut Script) {
    const PORT: u16 = 20_801;
    let child = TaskLabel(2);
    let srv = tcp_server(s, PORT);
    s.step(sys::spawn(
        Spawn::new(child).action(crate::script::FileAction::Close(srv.clone())),
    ));
    let cli = s.step_with(child, sys::socket(INET, STREAM, 0), Expect::Same);
    s.step_with(
        child,
        sys::connect(cli.clone(), inet(LO, PORT)),
        Expect::Same,
    );
    s.step_with(child, sys::write(cli.clone(), b"from child"), Expect::Same);
    let acc = s.step(sys::accept4(srv.clone(), 0));
    s.step(sys::read(acc.clone(), 64));
    s.step(sys::getpeername(acc.clone()));
    s.step_with(child, sys::exit_group(0), Expect::Same);
    s.step(sys::wait4(Arg::Int(-1), 0));
    s.step(sys::read(acc.clone(), 64));
    s.step(sys::close(acc));
    s.step(sys::close(srv));
}

pub(super) fn udp_exchange(s: &mut Script) {
    const PORT: u16 = 20_901;
    let a = s.step(sys::socket(INET, DGRAM, 0));
    let b = s.step(sys::socket(INET, DGRAM | NONBLOCK, 0));
    s.step(sys::bind(a.clone(), inet(LO, PORT)));
    s.step(sys::bind(b.clone(), inet(LO, PORT + 1)));
    s.step(sys::bind(b.clone(), inet(LO, PORT + 2)));
    let c = s.step(sys::socket(INET, DGRAM, 0));
    s.step(sys::bind(c.clone(), inet(LO, PORT)));
    s.step(sys::sendto(a.clone(), b"one", 0, Some(inet(LO, PORT + 1))));
    s.step(sys::sendto(a.clone(), b"", 0, Some(inet(LO, PORT + 1))));
    s.step(sys::sendto(
        a.clone(),
        b"three",
        0,
        Some(inet(LO, PORT + 1)),
    ));
    s.step(sys::ioctl(b.clone(), ioctl::FIONREAD, Arg::Out(4)));
    s.step(sys::recvfrom(b.clone(), 64, so::MSG_PEEK, true));
    s.step(sys::recvfrom(b.clone(), 64, 0, true));
    s.step(sys::recvfrom(b.clone(), 64, 0, true));
    s.step(sys::recvfrom(b.clone(), 2, 0, true));
    s.step(sys::recvfrom(b.clone(), 64, 0, true));
    s.step(sys::sendto(
        a.clone(),
        b"truncated",
        0,
        Some(inet(LO, PORT + 1)),
    ));
    s.step(sys::recvfrom(b.clone(), 4, so::MSG_TRUNC, false));
    s.step(sys::sendto(
        a.clone(),
        b"message",
        0,
        Some(inet(LO, PORT + 1)),
    ));
    s.step(sys::recvmsg(b.clone(), 128, &[3], 0, 0));
    s.step(sys::sendto(a.clone(), b"x", 0, None));
    s.step(sys::sendto(a.clone(), b"x", 0, Some(inet(LO, 0))));
    s.step(sys::sendto(
        a.clone(),
        b"x",
        0,
        Some(inet(LO, PORT + 1)[..10].to_vec()),
    ));
    s.step(sys::sendto(
        a.clone(),
        b"x",
        0,
        Some(inet6(Ipv6Addr::LOCALHOST, PORT)),
    ));
    s.step(sys::sendto(
        a.clone(),
        &vec![0; 65_508],
        0,
        Some(inet(LO, PORT + 1)),
    ));
    s.step(sys::connect(b.clone(), inet(LO, PORT)));
    s.step(sys::getpeername(b.clone()));
    s.step(sys::write(b.clone(), b"connected"));
    s.step(sys::recvfrom(a.clone(), 64, 0, true));
    s.step(sys::sendto(
        c.clone(),
        b"stranger",
        0,
        Some(inet(LO, PORT + 1)),
    ));
    s.step(sys::sendto(
        a.clone(),
        b"friend",
        0,
        Some(inet(LO, PORT + 1)),
    ));
    s.step(sys::recvfrom(b.clone(), 64, 0, true));
    s.step(sys::recvfrom(b.clone(), 64, 0, true));
    s.step(sys::connect(b.clone(), inet(LO, PORT + 7)));
    s.step(sys::write(b.clone(), b"nobody"));
    s.step(sys::ppoll(&[(b.clone(), 0x7)], Some(100_000_000)));
    s.step(sys::recvfrom(b.clone(), 64, 0, false));
    s.step(sys::recvfrom(b.clone(), 64, 0, false));
    let mut unspec = vec![0; 16];
    unspec[0] = 0;
    s.step(sys::connect(b.clone(), unspec));
    s.step(sys::getpeername(b.clone()));
    let unbound = s.step(sys::socket(INET, DGRAM, 0));
    s.step(sys::sendto(
        unbound.clone(),
        b"auto",
        0,
        Some(inet(LO, PORT)),
    ));
    s.step(sys::getsockname(unbound.clone()));
    s.step(sys::recvfrom(a.clone(), 64, 0, true));
    let six = s.step(sys::socket(INET6, DGRAM, 0));
    s.step(sys::bind(six.clone(), inet6(Ipv6Addr::LOCALHOST, PORT + 3)));
    s.step(sys::sendto(
        six.clone(),
        b"v6",
        0,
        Some(inet6(Ipv6Addr::LOCALHOST, PORT + 3)),
    ));
    s.step(sys::recvfrom(six.clone(), 64, 0, true));
    s.step(sys::shutdown(six.clone(), so::SHUT_RD));
    s.step(sys::recvfrom(six.clone(), 64, 0, true));
    for fd in [a, b, c, unbound, six] {
        s.step(sys::close(fd));
    }
}

pub(super) fn unix_stream_pairs(s: &mut Script) {
    let pair = s.step(sys::socketpair(UNIX, STREAM, 0));
    let (a, b) = pipe_fds(&pair);
    s.step(sys::getsockname(a.clone()));
    s.step(sys::getpeername(a.clone()));
    s.step(sys::getsockopt(a.clone(), SOL, so::SO_PEERCRED, 12));
    s.step(sys::write(a.clone(), b"ping"));
    s.step(sys::writev(a.clone(), &[b"po", b"ng"]));
    s.step(sys::ioctl(b.clone(), ioctl::FIONREAD, Arg::Out(4)));
    s.step(sys::recvfrom(b.clone(), 64, 0, true));
    s.step(sys::recvfrom(b.clone(), 64, so::MSG_DONTWAIT, false));
    s.step(sys::sendto(a.clone(), b"x", 0, Some(unix_path("nowhere"))));
    let ep = epoll_on(s, &b, epoll::EPOLLIN | epoll::EPOLLOUT | epoll::EPOLLRDHUP);
    s.step(sys::epoll_wait(ep.clone(), 4, 0));
    s.step(sys::shutdown(a.clone(), so::SHUT_WR));
    s.step(sys::epoll_wait(ep.clone(), 4, 0));
    s.step(sys::read(b.clone(), 8));
    s.step(sys::write(b.clone(), b"back"));
    s.step(sys::read(a.clone(), 8));
    s.step(sys::write(a.clone(), b"x"));
    s.step(sys::shutdown(b.clone(), so::SHUT_RD));
    s.step(sys::write(b.clone(), b"y"));
    s.step(sys::epoll_wait(ep.clone(), 4, 0));
    s.step(sys::close(a));
    s.step(sys::epoll_wait(ep.clone(), 4, 0));
    s.step(sys::close(ep));
    s.step(sys::close(b));

    let pair = s.step(sys::socketpair(UNIX, STREAM | NONBLOCK, 0));
    let (a, b) = pipe_fds(&pair);
    s.step(sys::write(b.clone(), b"unread"));
    s.step(sys::close(a));
    s.step(sys::ppoll(&[(b.clone(), 0x2007)], Some(0)));
    s.step(sys::read(b.clone(), 8));
    s.step(sys::write(b.clone(), b"z"));
    s.step(sys::getsockopt(b.clone(), SOL, so::SO_ERROR, 4));
    s.step(sys::read(b.clone(), 8));
    s.step(sys::close(b));

    let pair = s.step(sys::socketpair(UNIX, STREAM, 0));
    let (a, b) = pipe_fds(&pair);
    s.step(sys::write(a.clone(), b"unread"));
    s.step(sys::close(a));
    s.step(sys::read(b.clone(), 3));
    s.step(sys::getsockopt(b.clone(), SOL, so::SO_ERROR, 4));
    s.step(sys::read(b.clone(), 8));
    s.step(sys::read(b.clone(), 8));
    s.step(sys::close(b));

    let pair = s.step(sys::socketpair(UNIX, STREAM, 0));
    let (a, b) = pipe_fds(&pair);
    let big = pattern(300 * 1024);
    let writer = blocks(s, 0);
    s.step_with(other(), sys::write(a.clone(), &big), writer);
    s.step(sys::recvfrom(b.clone(), big.len(), so::MSG_WAITALL, false));
    s.step(sys::close(a));
    s.step(sys::close(b));
}

pub(super) fn unix_path_sockets(s: &mut Script) {
    let srv = s.step(sys::socket(UNIX, STREAM, 0));
    s.step(sys::bind(srv.clone(), unix_path("srv.sock")));
    s.step(sys::bind(srv.clone(), unix_path("other.sock")));
    s.step(sys::fstatat(cwd(), p("other.sock"), 0));
    s.step(sys::fstatat(cwd(), p("srv.sock"), 0));
    s.step(sys::openat(cwd(), p("srv.sock"), open::O_RDONLY, 0));
    s.step(sys::getsockname(srv.clone()));
    let early = s.step(sys::socket(UNIX, STREAM, 0));
    s.step(sys::connect(early.clone(), unix_path("srv.sock")));
    s.step(sys::listen(srv.clone(), 4));
    let dup = s.step(sys::socket(UNIX, STREAM, 0));
    s.step(sys::bind(dup.clone(), unix_path("srv.sock")));
    s.step(sys::connect(early.clone(), unix_path("missing.sock")));
    s.step(sys::mkdirat(cwd(), p("dir"), 0o755));
    s.step(sys::bind(dup.clone(), unix_path("dir/missing/x.sock")));
    let file = s.step(sys::openat(
        cwd(),
        p("plain"),
        open::O_CREAT | open::O_WRONLY,
        0o644,
    ));
    s.step(sys::connect(early.clone(), unix_path("plain")));
    let cli = s.step(sys::socket(UNIX, STREAM, 0));
    s.step(sys::bind(cli.clone(), unix_path("cli.sock")));
    s.step(sys::connect(cli.clone(), unix_path("srv.sock")));
    s.step(sys::connect(cli.clone(), unix_path("srv.sock")));
    s.step(sys::getpeername(cli.clone()));
    let acc = s.step(sys::accept4(srv.clone(), 0));
    s.step(sys::getsockname(acc.clone()));
    s.step(sys::getpeername(acc.clone()));
    s.step(sys::getsockopt(acc.clone(), SOL, so::SO_PEERCRED, 12));
    s.step(sys::write(cli.clone(), b"over a path"));
    s.step(sys::recvfrom(acc.clone(), 64, 0, true));
    s.step(sys::connect(early.clone(), unix_path("srv.sock")));
    let unnamed = s.step(sys::accept4(srv.clone(), 0));
    s.step(sys::getpeername(unnamed.clone()));
    let dgram = s.step(sys::socket(UNIX, DGRAM, 0));
    s.step(sys::connect(dgram.clone(), unix_path("srv.sock")));
    s.step(sys::fchmodat(cwd(), p("srv.sock"), 0o500));
    let denied = s.step(sys::socket(UNIX, STREAM, 0));
    s.step(sys::connect(denied.clone(), unix_path("srv.sock")));
    s.step(sys::fchmodat(cwd(), p("srv.sock"), 0o755));
    s.step(sys::unlinkat(cwd(), p("srv.sock"), 0));
    s.step(sys::connect(denied.clone(), unix_path("srv.sock")));
    s.step(sys::close(srv));
    s.step(sys::read(acc.clone(), 8));

    let abs = s.step(sys::socket(UNIX, STREAM, 0));
    s.step(sys::bind(abs.clone(), unix_abstract(b"vk-abstract")));
    s.step(sys::getsockname(abs.clone()));
    s.step(sys::listen(abs.clone(), 1));
    let taken = s.step(sys::socket(UNIX, STREAM, 0));
    s.step(sys::bind(taken.clone(), unix_abstract(b"vk-abstract")));
    s.step(sys::connect(taken.clone(), unix_abstract(b"vk-abstract")));
    s.step(sys::getpeername(taken.clone()));
    s.step(sys::connect(denied.clone(), unix_abstract(b"vk-missing")));
    let auto = s.step(sys::socket(UNIX, DGRAM, 0));
    s.step(sys::bind(auto.clone(), vec![1, 0]));
    s.step(sys::getsockname(auto.clone()));
    s.step(sys::bind(auto.clone(), vec![1, 0]));
    s.step(sys::bind(auto.clone(), vec![2, 0, 0]));
    s.step(sys::bind(auto.clone(), unix_path(&"x".repeat(120))));
    for fd in [
        early, dup, file, cli, acc, unnamed, dgram, denied, abs, taken, auto,
    ] {
        s.step(sys::close(fd));
    }
}

pub(super) fn unix_datagrams(s: &mut Script) {
    let a = s.step(sys::socket(UNIX, DGRAM, 0));
    let b = s.step(sys::socket(UNIX, DGRAM | NONBLOCK, 0));
    s.step(sys::bind(a.clone(), unix_path("a.sock")));
    s.step(sys::bind(b.clone(), unix_path("b.sock")));
    let anon = s.step(sys::socket(UNIX, DGRAM, 0));
    s.step(sys::sendto(
        a.clone(),
        b"hello",
        0,
        Some(unix_path("b.sock")),
    ));
    s.step(sys::sendto(
        anon.clone(),
        b"anon",
        0,
        Some(unix_path("b.sock")),
    ));
    s.step(sys::sendto(anon.clone(), b"", 0, Some(unix_path("b.sock"))));
    s.step(sys::ioctl(b.clone(), ioctl::FIONREAD, Arg::Out(4)));
    s.step(sys::recvfrom(b.clone(), 64, 0, true));
    s.step(sys::recvfrom(b.clone(), 2, 0, true));
    s.step(sys::recvfrom(b.clone(), 64, 0, true));
    s.step(sys::recvfrom(b.clone(), 64, 0, true));
    s.step(sys::sendto(
        a.clone(),
        b"long message",
        0,
        Some(unix_path("b.sock")),
    ));
    s.step(sys::recvmsg(b.clone(), 128, &[4], 0, so::MSG_TRUNC));
    s.step(sys::write(anon.clone(), b"x"));
    s.step(sys::sendto(
        anon.clone(),
        b"x",
        0,
        Some(unix_path("missing.sock")),
    ));
    s.step(sys::connect(a.clone(), unix_path("b.sock")));
    s.step(sys::getpeername(a.clone()));
    s.step(sys::write(a.clone(), b"connected"));
    s.step(sys::sendto(
        anon.clone(),
        b"x",
        0,
        Some(unix_path("a.sock")),
    ));
    s.step(sys::recvfrom(b.clone(), 64, 0, true));
    for _ in 0..11 {
        s.step(sys::write(a.clone(), b"fill"));
    }
    s.step(sys::sendto(a.clone(), b"full", so::MSG_DONTWAIT, None));
    s.step(sys::ppoll(&[(a.clone(), 0x4)], Some(0)));
    let writer = blocks(s, 0);
    s.step_with(other(), sys::write(a.clone(), b"waits"), writer);
    s.step(sys::read(b.clone(), 64));
    s.step(sys::ppoll(&[(a.clone(), 0x4)], Some(0)));
    let stream = s.step(sys::socket(UNIX, STREAM, 0));
    s.step(sys::bind(stream.clone(), unix_path("s.sock")));
    s.step(sys::sendto(
        anon.clone(),
        b"x",
        0,
        Some(unix_path("s.sock")),
    ));
    s.step(sys::close(b));
    s.step(sys::write(a.clone(), b"gone"));

    let pair = s.step(sys::socketpair(UNIX, DGRAM, 0));
    let (x, y) = pipe_fds(&pair);
    s.step(sys::write(x.clone(), b"pair"));
    s.step(sys::recvfrom(y.clone(), 64, 0, true));
    s.step(sys::shutdown(y.clone(), so::SHUT_RD));
    s.step(sys::write(x.clone(), b"shut"));
    s.step(sys::recvfrom(y.clone(), 64, 0, false));
    for fd in [a, anon, stream, x, y] {
        s.step(sys::close(fd));
    }
}

pub(super) fn unix_seqpacket(s: &mut Script) {
    let pair = s.step(sys::socketpair(UNIX, SEQPACKET, 0));
    let (a, b) = pipe_fds(&pair);
    s.step(sys::write(a.clone(), b"first"));
    s.step(sys::write(a.clone(), b"second"));
    s.step(sys::write(a.clone(), b""));
    s.step(sys::ioctl(b.clone(), ioctl::FIONREAD, Arg::Out(4)));
    s.step(sys::read(b.clone(), 3));
    s.step(sys::recvmsg(b.clone(), 0, &[3], 0, 0));
    s.step(sys::read(b.clone(), 8));
    s.step(sys::sendto(a.clone(), b"x", 0, Some(unix_path("p"))));
    let srv = s.step(sys::socket(UNIX, SEQPACKET, 0));
    s.step(sys::bind(srv.clone(), unix_abstract(b"vk-seq")));
    s.step(sys::listen(srv.clone(), 1));
    let cli = s.step(sys::socket(UNIX, SEQPACKET, 0));
    s.step(sys::read(cli.clone(), 8));
    s.step(sys::connect(cli.clone(), unix_abstract(b"vk-seq")));
    let acc = s.step(sys::accept4(srv.clone(), 0));
    s.step(sys::write(cli.clone(), b"framed"));
    s.step(sys::recvfrom(acc.clone(), 64, 0, true));
    s.step(sys::close(cli));
    s.step(sys::read(acc.clone(), 8));
    s.step(sys::write(acc.clone(), b"x"));
    for fd in [a, b, srv, acc] {
        s.step(sys::close(fd));
    }
}

/// Passing a pipe end and an open file over a Unix socket with `SCM_RIGHTS`.
pub(super) fn scm_rights(s: &mut Script) {
    let pair = s.step(sys::socketpair(UNIX, STREAM, 0));
    let (a, b) = pipe_fds(&pair);
    let pipe = s.step(sys::pipe2(0));
    let (r, w) = pipe_fds(&pipe);
    let file = s.step(sys::openat(
        cwd(),
        p("shared"),
        open::O_CREAT | open::O_RDWR,
        0o644,
    ));
    s.step(sys::write(file.clone(), b"0123456789"));
    s.step(sys::lseek(file.clone(), 2, 0));
    s.step(sys::sendmsg(
        a.clone(),
        None,
        &[b"fds"],
        rights(&[w.clone(), file.clone()]),
        0,
    ));
    s.step(sys::sendmsg(a.clone(), None, &[b"tail"], Arg::Null, 0));
    s.step(sys::close(w));
    let got = s.step(sys::recvmsg(b.clone(), 0, &[64], 64, so::MSG_CMSG_CLOEXEC));
    let passed_w = Arg::OutInt {
        step: step_of(&got),
        index: (56 + 64 + 16) / 4,
    };
    let passed_file = Arg::OutInt {
        step: step_of(&got),
        index: (56 + 64 + 20) / 4,
    };
    s.step(sys::fcntl(passed_w.clone(), fcntl::F_GETFD, 0));
    s.step(sys::write(passed_w.clone(), b"through"));
    s.step(sys::read(r.clone(), 64));
    s.step(sys::read(passed_file.clone(), 3));
    s.step(sys::read(file.clone(), 3));
    s.step(sys::read(b.clone(), 64));
    s.step(sys::close(passed_w));
    s.step(sys::close(passed_file));
    s.step(sys::read(r.clone(), 64));

    s.step(sys::sendmsg(
        a.clone(),
        None,
        &[b"t"],
        rights(&[file.clone(), file.clone()]),
        0,
    ));
    s.step(sys::recvmsg(b.clone(), 0, &[8], 20, 0));
    s.step(sys::sendmsg(
        a.clone(),
        None,
        &[b"u"],
        rights(std::slice::from_ref(&file)),
        0,
    ));
    s.step(sys::recvmsg(b.clone(), 0, &[8], 8, 0));
    s.step(sys::sendmsg(
        a.clone(),
        None,
        &[b"v"],
        rights(std::slice::from_ref(&file)),
        0,
    ));
    s.step(sys::read(b.clone(), 8));
    s.step(sys::sendmsg(
        a.clone(),
        None,
        &[b"w"],
        rights(&[Arg::Int(77)]),
        0,
    ));
    s.step(sys::sendmsg(
        a.clone(),
        None,
        &[b"peek"],
        rights(std::slice::from_ref(&file)),
        0,
    ));
    s.step(sys::recvmsg(b.clone(), 0, &[8], 24, so::MSG_PEEK));
    s.step(sys::recvmsg(b.clone(), 0, &[8], 24, 0));
    let mut bad = vec![0; 16];
    bad[..8].copy_from_slice(&8_u64.to_le_bytes());
    s.step(sys::sendmsg(a.clone(), None, &[b"bad"], Arg::In(bad), 0));
    let tcp = s.step(sys::socket(INET, STREAM, 0));
    s.step(sys::sendmsg(
        tcp.clone(),
        None,
        &[b"x"],
        rights(std::slice::from_ref(&file)),
        0,
    ));

    let dpair = s.step(sys::socketpair(UNIX, DGRAM, 0));
    let (x, y) = pipe_fds(&dpair);
    s.step(sys::sendmsg(
        x.clone(),
        None,
        &[b"dgram"],
        rights(std::slice::from_ref(&r)),
        0,
    ));
    s.step(sys::close(r));
    let dgot = s.step(sys::recvmsg(y.clone(), 0, &[16], 24, 0));
    let passed_r = Arg::OutInt {
        step: step_of(&dgot),
        index: (56 + 16 + 16) / 4,
    };
    s.step(sys::fstat(passed_r.clone()));
    s.step(sys::close(passed_r));
    for fd in [a, b, file, tcp, x, y] {
        s.step(sys::close(fd));
    }
}

fn step_of(arg: &Arg) -> usize {
    let Arg::Ret(step) = arg else {
        panic!("a step reference");
    };
    *step
}

/// One end of a socket pair crosses a spawn; the child talks through it and exits.
pub(super) fn socketpair_across_spawn(s: &mut Script) {
    let child = TaskLabel(2);
    let pair = s.step(sys::socketpair(UNIX, STREAM | so::SOCK_CLOEXEC, 0));
    let (a, b) = pipe_fds(&pair);
    s.step(sys::spawn(
        Spawn::new(child)
            .action(crate::script::FileAction::Dup2 {
                from: b.clone(),
                to: Arg::Int(3),
            })
            .action(crate::script::FileAction::Close(a.clone())),
    ));
    s.step(sys::close(b));
    s.step_with(child, sys::write(Arg::Int(3), b"from child"), Expect::Same);
    s.step(sys::read(a.clone(), 64));
    s.step(sys::write(a.clone(), b"to child"));
    s.step_with(child, sys::read(Arg::Int(3), 64), Expect::Same);
    s.step_with(
        child,
        sys::getsockopt(Arg::Int(3), SOL, so::SO_PEERCRED, 12),
        Expect::Same,
    );
    s.step_with(child, sys::exit_group(0), Expect::Same);
    s.step(sys::wait4(Arg::Int(-1), 0));
    s.step(sys::read(a.clone(), 64));
    s.step(sys::write(a.clone(), b"x"));
    s.step(sys::close(a));
}

pub(super) fn socket_options(s: &mut Script) {
    let tcp = s.step(sys::socket(INET, STREAM, 0));
    let udp = s.step(sys::socket(INET, DGRAM, 0));
    let unix = s.step(sys::socket(UNIX, STREAM, 0));
    let tcp6 = s.step(sys::socket(INET6, STREAM, 0));
    let flags: &[(u32, u32, i32)] = &[
        (SOL, so::SO_REUSEADDR, 1),
        (SOL, so::SO_REUSEPORT, 1),
        (SOL, so::SO_KEEPALIVE, 1),
        (SOL, so::SO_BROADCAST, 1),
        (SOL, so::SO_OOBINLINE, 1),
        (SOL, so::SO_RCVBUF, 65_536),
        (SOL, so::SO_SNDBUF, 65_536),
        (SOL, so::SO_RCVBUF, 1),
        (SOL, so::SO_SNDBUF, 1),
        (SOL, so::SO_RCVBUF, 1 << 30),
        (SOL, so::SO_PRIORITY, 3),
        (SOL, so::SO_PRIORITY, 9),
        (SOL, so::SO_RCVLOWAT, 5),
        (so::IPPROTO_TCP, so::TCP_NODELAY, 1),
        (so::IPPROTO_TCP, so::TCP_KEEPIDLE, 60),
        (so::IPPROTO_TCP, so::TCP_KEEPINTVL, 10),
        (so::IPPROTO_TCP, so::TCP_KEEPCNT, 5),
        (so::IPPROTO_TCP, so::TCP_KEEPIDLE, 0),
        (so::IPPROTO_TCP, so::TCP_KEEPCNT, 200),
        (so::IPPROTO_IP, so::IP_TOS, 0x10),
        (so::IPPROTO_IP, so::IP_TTL, 32),
        (so::IPPROTO_IPV6, so::IPV6_V6ONLY, 1),
        (SOL, so::SO_TYPE, 1),
        (SOL, 9999, 1),
        (so::IPPROTO_TCP, 9999, 1),
        (77, 1, 1),
    ];
    for fd in [&tcp, &udp, &unix, &tcp6] {
        for (level, name, value) in flags {
            s.step(sys::setsockopt_int(fd.clone(), *level, *name, *value));
            s.step(sys::getsockopt(fd.clone(), *level, *name, 4));
        }
    }
    s.step(sys::setsockopt(
        tcp.clone(),
        SOL,
        so::SO_KEEPALIVE,
        vec![1, 0],
    ));
    s.step(sys::getsockopt(tcp.clone(), SOL, so::SO_KEEPALIVE, 2));
    s.step(sys::getsockopt(tcp.clone(), SOL, so::SO_RCVBUF, 8));
    s.step(sys::setsockopt(
        tcp.clone(),
        SOL,
        so::SO_LINGER,
        [1_i32.to_le_bytes(), 5_i32.to_le_bytes()].concat(),
    ));
    s.step(sys::getsockopt(tcp.clone(), SOL, so::SO_LINGER, 8));
    s.step(sys::setsockopt(
        tcp.clone(),
        SOL,
        so::SO_LINGER,
        vec![1, 0, 0, 0],
    ));
    s.step(sys::getsockopt(unix.clone(), SOL, so::SO_PEERCRED, 12));
    let srv = tcp_server(s, 21_001);
    s.step(sys::setsockopt_int(
        srv.clone(),
        so::IPPROTO_TCP,
        so::TCP_NODELAY,
        1,
    ));
    s.step(sys::setsockopt_int(srv.clone(), SOL, so::SO_KEEPALIVE, 1));
    let (cli, acc) = tcp_pair(s, &srv, 21_001);
    s.step(sys::getsockopt(
        acc.clone(),
        so::IPPROTO_TCP,
        so::TCP_NODELAY,
        4,
    ));
    s.step(sys::getsockopt(acc.clone(), SOL, so::SO_KEEPALIVE, 4));
    s.step(sys::setsockopt_int(cli.clone(), SOL, so::SO_SNDBUF, 4096));
    s.step(sys::getsockopt(cli.clone(), SOL, so::SO_SNDBUF, 4));
    for fd in [tcp, udp, unix, tcp6, srv, cli, acc] {
        s.step(sys::close(fd));
    }
}

/// Edge- and level-triggered epoll on sockets: connect completion, hangup flags, and a
/// read blocked in another thread that a peer close releases.
pub(super) fn socket_epoll(s: &mut Script) {
    const PORT: u16 = 21_101;
    let fresh = s.step(sys::socket(INET, STREAM, 0));
    s.step(sys::ppoll(&[(fresh.clone(), 0x2007)], Some(0)));
    let udp = s.step(sys::socket(INET, DGRAM, 0));
    s.step(sys::ppoll(&[(udp.clone(), 0x2007)], Some(0)));
    let unix = s.step(sys::socket(UNIX, STREAM, 0));
    s.step(sys::ppoll(&[(unix.clone(), 0x2007)], Some(0)));
    let srv = tcp_server(s, PORT);
    s.step(sys::ppoll(&[(srv.clone(), 0x2007)], Some(0)));
    let (cli, acc) = tcp_pair(s, &srv, PORT);
    let ep = s.step(sys::epoll_create1(0));
    s.step(sys::epoll_ctl(
        ep.clone(),
        epoll::EPOLL_CTL_ADD,
        acc.clone(),
        Some((epoll::EPOLLIN | epoll::EPOLLET | epoll::EPOLLRDHUP, 2)),
    ));
    s.step(sys::epoll_wait(ep.clone(), 4, 0));
    s.step(sys::write(cli.clone(), b"a"));
    s.step(sys::epoll_wait(ep.clone(), 4, 100));
    s.step(sys::epoll_wait(ep.clone(), 4, 0));
    s.step(sys::write(cli.clone(), b"b"));
    s.step(sys::epoll_wait(ep.clone(), 4, 100));
    s.step(sys::read(acc.clone(), 8));
    let wait = blocks(s, 0);
    s.step_with(other(), sys::epoll_wait(ep.clone(), 4, -1), wait);
    s.step(sys::shutdown(cli.clone(), so::SHUT_WR));
    s.step(sys::ppoll(&[(acc.clone(), 0x2007)], Some(0)));
    let read = blocks(s, 0);
    s.step_with(other(), sys::read(cli.clone(), 8), read);
    s.step(sys::close(acc));
    s.step(sys::ppoll(&[(cli.clone(), 0x2007)], Some(0)));
    for fd in [fresh, udp, unix, srv, cli, ep] {
        s.step(sys::close(fd));
    }
}

/// Writing to a socket whose peer is gone raises `SIGPIPE`, which kills a child with the default
/// action; `MSG_NOSIGNAL` gets `EPIPE` instead.
pub(super) fn socket_sigpipe(s: &mut Script) {
    let child = TaskLabel(2);
    let pair = s.step(sys::socketpair(UNIX, STREAM, 0));
    let (a, b) = pipe_fds(&pair);
    s.step(sys::spawn(
        Spawn::new(child)
            .sigdefault(crate::script::sigset(&[signal::SIGPIPE]))
            .action(crate::script::FileAction::Close(b.clone())),
    ));
    s.step(sys::close(b));
    s.step_with(
        child,
        sys::sendto(a.clone(), b"quiet", so::MSG_NOSIGNAL, None),
        Expect::Same,
    );
    s.step(sys::close(a.clone()));
    s.step_with(
        child,
        sys::sendto(a.clone(), b"quiet", so::MSG_NOSIGNAL, None),
        Expect::Same,
    );
    s.step_with(child, sys::write(a, b"loud"), Expect::Same);
    s.step(sys::wait4(Arg::Int(-1), 0));
}
