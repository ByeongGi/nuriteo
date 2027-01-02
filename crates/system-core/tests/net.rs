//! The host side of networking: the outbound relay protocol and listener notifications.

#![cfg(feature = "kernel")]

mod common;

use std::net::SocketAddr;

use common::{call, errno};
use system_core::abi::{Errno, FrameBuilder, Pollfd, SockaddrIn, Timespec, nr, poll, socket as so};
use system_core::host::{PortEvent, Remote, TestHost, TestNotices};
use system_core::wait::{Slot, SysOutcome};
use system_core::{Kernel, Pid, TaskId};

struct Rig {
    kernel: Kernel,
    main: TaskId,
    notices: TestNotices,
}

impl Rig {
    fn new() -> Self {
        let host = TestHost::default();
        let notices = host.notices();
        let mut kernel = Kernel::new(host);
        let main = common::first(&mut kernel);
        Self {
            kernel,
            main,
            notices,
        }
    }

    fn ret(&mut self, frame: &FrameBuilder) -> i64 {
        call(&mut self.kernel, self.main, frame).0
    }

    fn socket(&mut self, domain: u32, ty: u32) -> i64 {
        let mut frame = FrameBuilder::new(nr::SOCKET, 1);
        frame.arg(0, i64::from(domain)).arg(1, i64::from(ty));
        self.ret(&frame)
    }

    fn addr_call(&mut self, number: u32, fd: i64, addr: SocketAddr) -> i64 {
        let bytes = inet(addr);
        let mut frame = FrameBuilder::new(number, 1);
        frame.arg(0, fd).input(1, &bytes).arg(2, 16);
        self.ret(&frame)
    }

    fn listen(&mut self, fd: i64) -> i64 {
        let mut frame = FrameBuilder::new(nr::LISTEN, 1);
        frame.arg(0, fd).arg(1, 4);
        self.ret(&frame)
    }

    fn close(&mut self, fd: i64) -> i64 {
        let mut frame = FrameBuilder::new(nr::CLOSE, 1);
        frame.arg(0, fd);
        self.ret(&frame)
    }

    fn write(&mut self, fd: i64, data: &[u8]) -> i64 {
        let mut frame = FrameBuilder::new(nr::WRITE, 1);
        frame
            .arg(0, fd)
            .input(1, data)
            .arg(2, i64::try_from(data.len()).expect("small"));
        self.ret(&frame)
    }

    fn read(&mut self, fd: i64) -> (i64, Vec<u8>) {
        let mut frame = FrameBuilder::new(nr::READ, 1);
        frame.arg(0, fd).output(1, 64).arg(2, 64);
        let (ret, out) = call(&mut self.kernel, self.main, &frame);
        let len = usize::try_from(ret).unwrap_or(0);
        (ret, out[..len].to_vec())
    }

    /// `ppoll` with no wait: the `revents` of `fd`.
    fn poll(&mut self, fd: i64) -> i64 {
        let mut entry = vec![0; Pollfd::SIZE];
        Pollfd {
            fd: i32::try_from(fd).expect("small"),
            events: poll::POLLIN | poll::POLLOUT,
            revents: 0,
        }
        .encode(&mut entry);
        let mut timeout = vec![0; Timespec::SIZE];
        Timespec::default().encode(&mut timeout);
        let mut frame = FrameBuilder::new(nr::PPOLL, 1);
        frame
            .inout(0, &entry)
            .arg(1, 1)
            .input(2, &timeout)
            .arg(4, 8);
        let (_, out) = call(&mut self.kernel, self.main, &frame);
        i64::from(Pollfd::decode(&out).revents)
    }

    fn shutdown(&mut self, fd: i64, how: u32) -> i64 {
        let mut frame = FrameBuilder::new(nr::SHUTDOWN, 1);
        frame.arg(0, fd).arg(1, i64::from(how));
        self.ret(&frame)
    }
}

fn inet(addr: SocketAddr) -> Vec<u8> {
    let SocketAddr::V4(v4) = addr else {
        panic!("IPv4 only");
    };
    let mut bytes = vec![0; SockaddrIn::SIZE];
    SockaddrIn {
        sin_family: 2,
        sin_port: v4.port().to_be_bytes(),
        sin_addr: v4.ip().octets(),
        sin_zero: [0; 8],
    }
    .encode(&mut bytes);
    bytes
}

fn addr(text: &str) -> SocketAddr {
    text.parse().expect("an address")
}

#[test]
fn without_a_relay_outbound_connects_are_unreachable() {
    let mut rig = Rig::new();
    let fd = rig.socket(so::AF_INET, so::SOCK_STREAM);
    assert_eq!(
        rig.addr_call(nr::CONNECT, fd, addr("93.184.216.34:443")),
        errno(Errno::ENETUNREACH)
    );
    let udp = rig.socket(so::AF_INET, so::SOCK_DGRAM);
    assert_eq!(
        rig.addr_call(nr::CONNECT, udp, addr("8.8.8.8:53")),
        errno(Errno::ENETUNREACH)
    );
}

#[test]
fn a_blocking_connect_waits_for_the_relay_and_bytes_echo_back() {
    let mut rig = Rig::new();
    let remote = addr("93.184.216.34:443");
    rig.notices.serve(remote, Remote::Echo);
    let fd = rig.socket(so::AF_INET, so::SOCK_STREAM);
    let mut connect = FrameBuilder::new(nr::CONNECT, 1);
    connect.arg(0, fd).input(1, &inet(remote)).arg(2, 16);
    let outcome = rig.kernel.submit(rig.main, Slot::Sync, connect.build());
    assert_eq!(outcome, SysOutcome::Blocked, "waits for the host's answer");
    rig.notices.pump(&mut rig.kernel);
    let replies: Vec<i64> = rig.kernel.completions().map(|reply| reply.ret).collect();
    assert_eq!(replies, [0]);
    assert_eq!(rig.write(fd, b"GET / HTTP/1.1\r\n"), 16);
    rig.notices.pump(&mut rig.kernel);
    assert_eq!(rig.read(fd), (16, b"GET / HTTP/1.1\r\n".to_vec()));
    assert_eq!(rig.shutdown(fd, so::SHUT_WR), 0);
    rig.notices.pump(&mut rig.kernel);
    assert_eq!(rig.read(fd), (0, Vec::new()), "the remote ended its stream");
    assert_eq!(rig.close(fd), 0);
}

#[test]
fn refused_greeting_and_reset_remotes_reach_the_guest() {
    let mut rig = Rig::new();
    rig.notices.serve(addr("10.0.0.1:1"), Remote::Refuse);
    rig.notices
        .serve(addr("10.0.0.2:2"), Remote::Greet(b"220 ready\r\n".to_vec()));
    rig.notices.serve(addr("10.0.0.3:3"), Remote::Reset);

    let refused = rig.socket(so::AF_INET, so::SOCK_STREAM | so::SOCK_NONBLOCK);
    assert_eq!(
        rig.addr_call(nr::CONNECT, refused, addr("10.0.0.1:1")),
        errno(Errno::EINPROGRESS)
    );
    assert_eq!(
        rig.poll(refused),
        0,
        "nothing to report while the host answers"
    );
    rig.notices.pump(&mut rig.kernel);
    assert_eq!(
        rig.poll(refused),
        i64::from(poll::POLLIN | poll::POLLOUT | poll::POLLERR | poll::POLLHUP),
        "a refused connect is writable with an error"
    );
    let mut so_error = FrameBuilder::new(nr::GETSOCKOPT, 1);
    so_error
        .arg(0, refused)
        .arg(1, i64::from(so::SOL_SOCKET))
        .arg(2, i64::from(so::SO_ERROR))
        .output(3, 4)
        .inout(4, &4_u32.to_le_bytes());
    let (ret, out) = call(&mut rig.kernel, rig.main, &so_error);
    assert_eq!((ret, &out[..4]), (0, &111_i32.to_le_bytes()[..]));

    let greeted = rig.socket(so::AF_INET, so::SOCK_STREAM | so::SOCK_NONBLOCK);
    rig.addr_call(nr::CONNECT, greeted, addr("10.0.0.2:2"));
    assert_eq!(
        rig.poll(greeted),
        0,
        "not writable before the relay connects"
    );
    rig.notices.pump(&mut rig.kernel);
    assert_eq!(rig.read(greeted), (11, b"220 ready\r\n".to_vec()));
    assert_eq!(rig.read(greeted), (0, Vec::new()));

    let reset = rig.socket(so::AF_INET, so::SOCK_STREAM | so::SOCK_NONBLOCK);
    rig.addr_call(nr::CONNECT, reset, addr("10.0.0.3:3"));
    rig.notices.pump(&mut rig.kernel);
    assert_eq!(rig.read(reset).0, errno(Errno::ECONNRESET));
}

#[test]
fn the_guest_aborting_with_unread_bytes_resets_the_relay() {
    let mut rig = Rig::new();
    rig.notices
        .serve(addr("10.0.0.2:2"), Remote::Greet(b"unread".to_vec()));
    let fd = rig.socket(so::AF_INET, so::SOCK_STREAM | so::SOCK_NONBLOCK);
    rig.addr_call(nr::CONNECT, fd, addr("10.0.0.2:2"));
    rig.notices.pump(&mut rig.kernel);
    assert_eq!(rig.close(fd), 0);
    assert_eq!(rig.notices.resets().len(), 1);
}

#[test]
fn inbound_backpressure_holds_bytes_until_the_guest_reads() {
    let mut rig = Rig::new();
    let remote = addr("10.9.9.9:80");
    rig.notices.serve(remote, Remote::Echo);
    let fd = rig.socket(so::AF_INET, so::SOCK_STREAM);
    let mut rcvbuf = FrameBuilder::new(nr::SETSOCKOPT, 1);
    rcvbuf
        .arg(0, fd)
        .arg(1, i64::from(so::SOL_SOCKET))
        .arg(2, i64::from(so::SO_RCVBUF))
        .input(3, &2048_i32.to_le_bytes())
        .arg(4, 4);
    assert_eq!(rig.ret(&rcvbuf), 0);
    let mut connect = FrameBuilder::new(nr::CONNECT, 1);
    connect.arg(0, fd).input(1, &inet(remote)).arg(2, 16);
    rig.kernel.submit(rig.main, Slot::Sync, connect.build());
    rig.notices.pump(&mut rig.kernel);
    assert_eq!(rig.kernel.completions().count(), 1);
    let data = vec![7; 10_000];
    assert_eq!(rig.write(fd, &data), 10_000);
    rig.notices.pump(&mut rig.kernel);
    let mut total = 0;
    let mut reads = 0;
    while total < data.len() {
        let mut frame = FrameBuilder::new(nr::READ, 1);
        frame.arg(0, fd).output(1, 4096).arg(2, 4096);
        let (ret, _) = call(&mut rig.kernel, rig.main, &frame);
        assert!(
            ret > 0 && ret <= 4608,
            "never more than the buffer holds, got {ret}"
        );
        total += usize::try_from(ret).expect("positive");
        reads += 1;
        rig.notices.pump(&mut rig.kernel);
    }
    assert!(reads > 2, "the host offered the rest as room appeared");
}

#[test]
fn an_accepted_socket_keeps_the_send_buffer_its_listener_chose() {
    for chosen in [true, false] {
        let mut rig = Rig::new();
        let listener = rig.socket(so::AF_INET, so::SOCK_STREAM);
        if chosen {
            let mut sndbuf = FrameBuilder::new(nr::SETSOCKOPT, 1);
            sndbuf
                .arg(0, listener)
                .arg(1, i64::from(so::SOL_SOCKET))
                .arg(2, i64::from(so::SO_SNDBUF))
                .input(3, &8192_i32.to_le_bytes())
                .arg(4, 4);
            assert_eq!(rig.ret(&sndbuf), 0);
        }
        assert_eq!(rig.addr_call(nr::BIND, listener, addr("127.0.0.1:81")), 0);
        assert_eq!(rig.listen(listener), 0);
        let client = rig.socket(so::AF_INET, so::SOCK_STREAM);
        assert_eq!(rig.addr_call(nr::CONNECT, client, addr("127.0.0.1:81")), 0);
        let mut accept = FrameBuilder::new(nr::ACCEPT4, 1);
        accept.arg(0, listener).arg(3, i64::from(so::SOCK_NONBLOCK));
        let accepted = rig.ret(&accept);
        assert!(accepted >= 0, "{accepted}");
        let wrote = rig.write(accepted, &vec![1; 1 << 20]);
        assert_eq!(wrote < 1 << 19, chosen, "wrote {wrote}");
    }
}

#[test]
fn listeners_announce_their_address_and_process() {
    let mut rig = Rig::new();
    let pid = rig.kernel.pid_of(rig.main).expect("alive");
    let fd = rig.socket(so::AF_INET, so::SOCK_STREAM);
    assert_eq!(rig.addr_call(nr::BIND, fd, addr("127.0.0.1:5173")), 0);
    assert_eq!(rig.listen(fd), 0);
    assert_eq!(rig.listen(fd), 0, "listening again announces nothing");
    let up = PortEvent {
        addr: addr("127.0.0.1:5173"),
        pid,
        listening: true,
    };
    assert_eq!(rig.notices.ports(), [up]);
    assert_eq!(rig.kernel.listeners(), [up]);
    let any = rig.socket(so::AF_INET6, so::SOCK_STREAM);
    assert_eq!(
        rig.listen(any),
        0,
        "an unbound listener takes an ephemeral port"
    );
    let ports = rig.notices.ports();
    assert!(ports[1].addr.is_ipv6() && ports[1].addr.port() >= 32_768);
    assert_eq!(rig.shutdown(fd, so::SHUT_RD), 0);
    assert_eq!(rig.close(any), 0);
    let downs: Vec<(u16, bool)> = rig.notices.ports()[2..]
        .iter()
        .map(|event| (event.addr.port(), event.listening))
        .collect();
    assert_eq!(downs, [(5173, false), (ports[1].addr.port(), false)]);
    assert_eq!(rig.kernel.listeners(), []);
    assert_ne!(pid, Pid::INIT);
}

#[test]
fn datagram_sockets_do_not_listen() {
    let mut rig = Rig::new();
    let udp = rig.socket(so::AF_INET, so::SOCK_DGRAM);
    assert_eq!(rig.listen(udp), errno(Errno::EOPNOTSUPP));
    let unix = rig.socket(so::AF_UNIX, so::SOCK_DGRAM);
    assert_eq!(rig.listen(unix), errno(Errno::EOPNOTSUPP));
}

/// `recvfrom` with no wait: what it returned, the bytes, and the sender.
fn receive(rig: &mut Rig, fd: i64) -> (i64, Vec<u8>, Vec<u8>) {
    let mut frame = FrameBuilder::new(nr::RECVFROM, 1);
    frame
        .arg(0, fd)
        .output(1, 64)
        .arg(2, 64)
        .arg(3, i64::from(so::MSG_DONTWAIT))
        .output(4, 16)
        .inout(5, &16_u32.to_le_bytes());
    let (ret, out) = call(&mut rig.kernel, rig.main, &frame);
    let len = usize::try_from(ret).unwrap_or(0);
    (ret, out[..len].to_vec(), out[64..80].to_vec())
}

fn send_to(rig: &mut Rig, fd: i64, data: &[u8], to: SocketAddr) -> i64 {
    let mut frame = FrameBuilder::new(nr::SENDTO, 1);
    frame
        .arg(0, fd)
        .input(1, data)
        .arg(2, i64::try_from(data.len()).expect("small"))
        .arg(3, 0)
        .input(4, &inet(to))
        .arg(5, 16);
    rig.ret(&frame)
}

#[test]
fn datagrams_leave_through_the_host_and_answers_find_their_socket() {
    let mut rig = Rig::new();
    let server = addr("10.0.2.3:53");
    let udp = rig.socket(so::AF_INET, so::SOCK_DGRAM);
    assert_eq!(
        send_to(&mut rig, udp, b"early", server),
        errno(Errno::ENETUNREACH),
        "no way out without a network"
    );
    rig.notices.route();
    assert_eq!(send_to(&mut rig, udp, b"query", server), 5);
    let sent = rig.notices.datagrams();
    assert_eq!(sent.len(), 1);
    let (port, to, data) = sent[0].clone();
    assert_eq!((to, data.as_slice()), (server, &b"query"[..]));

    rig.kernel.net_datagram(port, server, b"answer");
    assert_eq!(
        receive(&mut rig, udp),
        (6, b"answer".to_vec(), inet(server))
    );
    rig.kernel.net_datagram(port + 1, server, b"stray");
    assert_eq!(receive(&mut rig, udp).0, errno(Errno::EAGAIN));
}

#[test]
fn a_connected_datagram_socket_hears_only_its_peer() {
    let mut rig = Rig::new();
    rig.notices.route();
    let peer = addr("93.184.216.34:443");
    let udp = rig.socket(so::AF_INET, so::SOCK_DGRAM);
    // First loopback and then outside: the socket takes the address of the interface it uses.
    assert_eq!(rig.addr_call(nr::CONNECT, udp, addr("127.0.0.1:9")), 0);
    assert_eq!(rig.addr_call(nr::CONNECT, udp, peer), 0);
    assert_eq!(rig.write(udp, b"hello"), 5);
    let (port, to, _) = rig.notices.datagrams()[0].clone();
    assert_eq!(to, peer);
    rig.kernel
        .net_datagram(port, addr("93.184.216.35:443"), b"other");
    rig.kernel.net_datagram(port, peer, b"hi");
    assert_eq!(rig.read(udp), (2, b"hi".to_vec()));
}

#[test]
fn a_socket_bound_to_loopback_sends_nothing_outside() {
    let mut rig = Rig::new();
    rig.notices.route();
    let udp = rig.socket(so::AF_INET, so::SOCK_DGRAM);
    assert_eq!(rig.addr_call(nr::BIND, udp, addr("127.0.0.1:0")), 0);
    assert_eq!(
        send_to(&mut rig, udp, b"x", addr("8.8.8.8:53")),
        errno(Errno::EINVAL)
    );
    assert!(rig.notices.datagrams().is_empty());
}

#[test]
fn datagrams_beyond_the_receive_buffer_are_lost() {
    let mut rig = Rig::new();
    rig.notices.route();
    let peer = addr("93.184.216.34:443");
    let udp = rig.socket(so::AF_INET, so::SOCK_DGRAM);
    assert_eq!(rig.addr_call(nr::CONNECT, udp, peer), 0);
    assert_eq!(rig.write(udp, b"x"), 1);
    let port = rig.notices.datagrams()[0].0;
    for _ in 0..10 {
        rig.kernel.net_datagram(port, peer, &[0; 60_000]);
    }
    let mut kept = 0;
    while receive(&mut rig, udp).0 > 0 {
        kept += 1;
    }
    assert_eq!(kept, 3, "212992 bytes hold three of them");
}

#[test]
fn what_is_outside_is_reached_from_the_first_network_namespace_alone() {
    const CLONE_NEWUSER: i64 = 0x1000_0000;
    const CLONE_NEWNET: i64 = 0x4000_0000;
    let mut rig = Rig::new();
    rig.notices.route();
    let server = addr("10.0.2.3:53");
    let before = rig.socket(so::AF_INET, so::SOCK_DGRAM);
    let mut unshare = FrameBuilder::new(nr::UNSHARE, 1);
    unshare.arg(0, CLONE_NEWUSER | CLONE_NEWNET);
    assert_eq!(rig.ret(&unshare), 0);
    let inside = rig.socket(so::AF_INET, so::SOCK_DGRAM);
    assert_eq!(rig.addr_call(nr::BIND, inside, addr("0.0.0.0:5353")), 0);
    assert_eq!(
        send_to(&mut rig, inside, b"query", server),
        errno(Errno::ENETUNREACH)
    );
    rig.kernel.net_datagram(5353, server, b"stray");
    assert_eq!(receive(&mut rig, inside).0, errno(Errno::EAGAIN));
    // The socket made before is where it was.
    assert_eq!(send_to(&mut rig, before, b"query", server), 5);
    let port = rig.notices.datagrams()[0].0;
    rig.kernel.net_datagram(port, server, b"answer");
    assert_eq!(receive(&mut rig, before).1, b"answer");
}

fn accept_from(rig: &mut Rig, listener: i64) -> (i64, Vec<u8>) {
    let mut accept = FrameBuilder::new(nr::ACCEPT4, 1);
    accept
        .arg(0, listener)
        .output(1, 16)
        .inout(2, &16_u32.to_le_bytes())
        .arg(3, 0);
    let (fd, out) = call(&mut rig.kernel, rig.main, &accept);
    (fd, out[..16].to_vec())
}

#[test]
fn the_host_connects_to_a_guest_listener_and_moves_bytes_both_ways() {
    let mut rig = Rig::new();
    let listener = rig.socket(so::AF_INET, so::SOCK_STREAM);
    assert_eq!(rig.addr_call(nr::BIND, listener, addr("0.0.0.0:3000")), 0);
    assert_eq!(rig.listen(listener), 0);
    let conn = rig
        .kernel
        .net_accept(addr("127.0.0.1:3000"), addr("10.0.2.2:50000"))
        .expect("a listener takes the host's connection");
    let (fd, peer) = accept_from(&mut rig, listener);
    assert!(fd > 0, "accept returns the host's connection, got {fd}");
    assert_eq!(
        peer,
        inet(addr("10.0.2.2:50000")),
        "the guest sees the host's peer address"
    );

    assert_eq!(rig.kernel.net_give(conn, b"ping"), 4);
    assert_eq!(rig.read(fd), (4, b"ping".to_vec()));
    assert_eq!(rig.write(fd, b"pong"), 4);
    let out = rig.kernel.net_take(conn, 64).expect("a live connection");
    assert_eq!((out.data.as_slice(), out.fin), (&b"pong"[..], false));

    rig.kernel
        .host_event(system_core::host::HostEvent::NetClosed(conn));
    assert_eq!(rig.read(fd), (0, Vec::new()), "the host ended its stream");
    assert_eq!(rig.close(fd), 0);
    let out = rig
        .kernel
        .net_take(conn, 64)
        .expect("kept until the host sees the end");
    assert!(
        out.data.is_empty() && out.fin,
        "the guest's close reaches the host as end of stream"
    );
    assert_eq!(
        rig.kernel.net_take(conn, 64),
        None,
        "and the connection is gone after"
    );
}

#[test]
fn host_connections_find_only_tcp_listeners_with_room() {
    let mut rig = Rig::new();
    let peer = addr("10.0.2.2:1");
    assert_eq!(
        rig.kernel.net_accept(addr("127.0.0.1:4000"), peer),
        Err(Errno::ECONNREFUSED),
        "nothing listens"
    );
    let udp = rig.socket(so::AF_INET, so::SOCK_DGRAM);
    assert_eq!(rig.addr_call(nr::BIND, udp, addr("127.0.0.1:4000")), 0);
    assert_eq!(
        rig.kernel.net_accept(addr("127.0.0.1:4000"), peer),
        Err(Errno::ECONNREFUSED),
        "a datagram socket does not accept connections"
    );
    let bound = rig.socket(so::AF_INET, so::SOCK_STREAM);
    assert_eq!(rig.addr_call(nr::BIND, bound, addr("127.0.0.1:4001")), 0);
    assert_eq!(
        rig.kernel.net_accept(addr("127.0.0.1:4001"), peer),
        Err(Errno::ECONNREFUSED),
        "a bound socket that does not listen refuses"
    );
    let mut listen = FrameBuilder::new(nr::LISTEN, 1);
    listen.arg(0, bound).arg(1, 0);
    assert_eq!(rig.ret(&listen), 0);
    assert!(rig.kernel.net_accept(addr("127.0.0.1:4001"), peer).is_ok());
    assert_eq!(
        rig.kernel.net_accept(addr("127.0.0.1:4001"), peer),
        Err(Errno::EAGAIN),
        "a full backlog asks the host to retry"
    );
    assert_eq!(
        rig.kernel.net_accept(addr("127.0.0.2:4001"), peer),
        Err(Errno::ECONNREFUSED),
        "a listener on one address does not answer another"
    );
    let (fd, _) = accept_from(&mut rig, bound);
    assert!(fd > 0);
    assert!(
        rig.kernel.net_accept(addr("127.0.0.1:4001"), peer).is_ok(),
        "accept made room"
    );
}

#[test]
fn a_guest_closing_a_host_connection_with_unread_bytes_resets_it() {
    let mut rig = Rig::new();
    let listener = rig.socket(so::AF_INET, so::SOCK_STREAM);
    assert_eq!(rig.addr_call(nr::BIND, listener, addr("127.0.0.1:3001")), 0);
    assert_eq!(rig.listen(listener), 0);
    let conn = rig
        .kernel
        .net_accept(addr("127.0.0.1:3001"), addr("10.0.2.2:2"))
        .expect("accepted");
    let (fd, _) = accept_from(&mut rig, listener);
    assert_eq!(rig.kernel.net_give(conn, b"unread"), 6);
    assert_eq!(rig.close(fd), 0);
    assert_eq!(rig.notices.resets(), [conn]);
    assert_eq!(rig.kernel.net_take(conn, 64), None);
}

#[test]
fn closing_a_listener_resets_host_connections_it_never_accepted() {
    let mut rig = Rig::new();
    let listener = rig.socket(so::AF_INET6, so::SOCK_STREAM);
    assert_eq!(rig.listen(listener), 0);
    let port = rig.kernel.listeners()[0].addr.port();
    let conn = rig
        .kernel
        .net_accept(SocketAddr::from(([127, 0, 0, 1], port)), addr("10.0.2.2:3"))
        .expect("a dual-stack listener takes IPv4");
    assert_eq!(rig.close(listener), 0);
    assert_eq!(rig.notices.resets(), [conn]);
}

/// A netlink message with no attributes: a header and a body.
fn netlink_request(kind: u16, flags: u16, seq: u32, body: &[u8]) -> Vec<u8> {
    let length = u32::try_from(16 + body.len()).expect("a short message");
    let mut message = length.to_le_bytes().to_vec();
    message.extend_from_slice(&kind.to_le_bytes());
    message.extend_from_slice(&flags.to_le_bytes());
    message.extend_from_slice(&seq.to_le_bytes());
    message.extend_from_slice(&[0; 4]);
    message.extend_from_slice(body);
    message
}

/// The type, sequence number and port of every message in a datagram.
fn netlink_messages(mut datagram: &[u8]) -> Vec<(u16, u32, u32)> {
    let mut found = Vec::new();
    while datagram.len() >= 16 {
        let word = |at: usize| u32::from_le_bytes(datagram[at..at + 4].try_into().expect("four"));
        let length = word(0) as usize;
        found.push((
            u16::try_from(word(4) & 0xffff).expect("masked"),
            word(8),
            word(12),
        ));
        datagram = &datagram[length.next_multiple_of(4).min(datagram.len())..];
    }
    found
}

#[test]
fn a_routing_socket_answers_the_dumps_getifaddrs_makes() {
    const NETLINK: [u8; 12] = [16, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    const RTM_NEWLINK: u16 = 16;
    const RTM_GETLINK: u16 = 18;
    const RTM_NEWADDR: u16 = 20;
    const RTM_GETADDR: u16 = 22;
    const NLMSG_ERROR: u16 = 2;
    const NLMSG_DONE: u16 = 3;
    const DUMP: u16 = 0x301;
    let mut rig = Rig::new();
    let own = rig.kernel.pid_of(rig.main).expect("alive").as_u32();
    assert_eq!(
        rig.socket(so::AF_NETLINK, so::SOCK_STREAM),
        errno(Errno::ESOCKTNOSUPPORT)
    );
    let mut other = FrameBuilder::new(nr::SOCKET, 1);
    other
        .arg(0, i64::from(so::AF_NETLINK))
        .arg(1, i64::from(so::SOCK_RAW))
        .arg(2, 9);
    assert_eq!(
        rig.ret(&other),
        errno(Errno::EPROTONOSUPPORT),
        "NETLINK_AUDIT"
    );
    let fd = rig.socket(so::AF_NETLINK, so::SOCK_RAW | so::SOCK_CLOEXEC);
    assert!(fd >= 0, "{fd}");

    // Bound to no port of its own choosing, its port is the process.
    let mut bind = FrameBuilder::new(nr::BIND, 1);
    bind.arg(0, fd).input(1, &NETLINK).arg(2, 12);
    assert_eq!(rig.ret(&bind), 0);
    let mut name = FrameBuilder::new(nr::GETSOCKNAME, 1);
    name.arg(0, fd)
        .output(1, 12)
        .inout(2, &12_u32.to_le_bytes());
    let (ret, out) = call(&mut rig.kernel, rig.main, &name);
    assert_eq!(ret, 0);
    assert_eq!(out[..2], [16, 0]);
    assert_eq!(out[4..8], own.to_le_bytes());

    let send = |rig: &mut Rig, message: &[u8]| {
        let mut frame = FrameBuilder::new(nr::SENDTO, 1);
        frame
            .arg(0, fd)
            .input(1, message)
            .arg(2, i64::try_from(message.len()).expect("small"))
            .arg(3, 0)
            .input(4, &NETLINK)
            .arg(5, 12);
        rig.ret(&frame)
    };
    let recv = |rig: &mut Rig| {
        let mut frame = FrameBuilder::new(nr::RECVFROM, 1);
        frame
            .arg(0, fd)
            .output(1, 4096)
            .arg(2, 4096)
            .arg(3, i64::from(so::MSG_DONTWAIT))
            .output(4, 12)
            .inout(5, &12_u32.to_le_bytes());
        call(&mut rig.kernel, rig.main, &frame)
    };

    assert_eq!(recv(&mut rig).0, errno(Errno::EAGAIN), "nothing was asked");
    let links = netlink_request(RTM_GETLINK, DUMP, 1, &[0; 16]);
    assert_eq!(send(&mut rig, &links), 32);
    let (length, datagram) = recv(&mut rig);
    assert!(length > 0, "{length}");
    let length = usize::try_from(length).expect("a length");
    assert_eq!(
        netlink_messages(&datagram[..length]),
        [(RTM_NEWLINK, 1, own), (RTM_NEWLINK, 1, own)],
        "lo and eth0"
    );
    // The sender is the kernel: a netlink address with port 0.
    assert_eq!(datagram[4096..4096 + 8], [16, 0, 0, 0, 0, 0, 0, 0]);
    let (length, datagram) = recv(&mut rig);
    let length = usize::try_from(length).expect("a length");
    assert_eq!(
        netlink_messages(&datagram[..length]),
        [(NLMSG_DONE, 1, own)]
    );

    let addresses = netlink_request(RTM_GETADDR, DUMP, 2, &[0; 8]);
    assert_eq!(send(&mut rig, &addresses), 24);
    let (length, datagram) = recv(&mut rig);
    let length = usize::try_from(length).expect("a length");
    assert_eq!(
        netlink_messages(&datagram[..length]),
        [(RTM_NEWADDR, 2, own); 4],
        "each interface's IPv4 and IPv6 address"
    );
    let (length, datagram) = recv(&mut rig);
    let length = usize::try_from(length).expect("a length");
    assert_eq!(
        netlink_messages(&datagram[..length]),
        [(NLMSG_DONE, 2, own)]
    );

    // What the kernel does not answer is an error message, not a failed call.
    const RTM_GETQDISC: u16 = 38;
    let routes = netlink_request(RTM_GETQDISC, DUMP, 3, &[0; 12]);
    assert_eq!(send(&mut rig, &routes), 28);
    let (length, datagram) = recv(&mut rig);
    let length = usize::try_from(length).expect("a length");
    assert_eq!(
        netlink_messages(&datagram[..length])[0],
        (NLMSG_ERROR, 3, own)
    );
    assert_eq!(datagram[16..20], (-95_i32).to_le_bytes(), "EOPNOTSUPP");
    assert_eq!(recv(&mut rig).0, errno(Errno::EAGAIN));

    // No other port is there to hear.
    let mut elsewhere = NETLINK;
    elsewhere[4] = 77;
    let mut frame = FrameBuilder::new(nr::SENDTO, 1);
    frame
        .arg(0, fd)
        .input(1, &links)
        .arg(2, 32)
        .arg(3, 0)
        .input(4, &elsewhere)
        .arg(5, 12);
    assert_eq!(rig.ret(&frame), errno(Errno::ECONNREFUSED));
}

#[test]
fn a_socket_tells_the_interfaces_by_ioctl() {
    const SIOCGIFCONF: i64 = 0x8912;
    const SIOCGIFFLAGS: i64 = 0x8913;
    const SIOCGIFADDR: i64 = 0x8915;
    let mut rig = Rig::new();
    let fd = rig.socket(so::AF_INET, so::SOCK_DGRAM);
    let ask = |rig: &mut Rig, fd: i64, request: i64, name: &str, room: usize| {
        let mut frame = FrameBuilder::new(nr::NURITEO_NETDEVICE, 1);
        frame
            .arg(0, fd)
            .arg(1, request)
            .input(2, &common::cstr(name))
            .arg(3, 0)
            .output(4, room)
            .arg(5, i64::try_from(room).expect("small"));
        call(&mut rig.kernel, rig.main, &frame)
    };
    let (ret, all) = ask(&mut rig, fd, SIOCGIFCONF, "", 400);
    assert_eq!(ret, 80, "two interfaces");
    assert_eq!(all[..3], *b"lo\0");
    assert_eq!(all[20..24], [127, 0, 0, 1]);
    assert_eq!(all[40..45], *b"eth0\0");
    assert_eq!(
        ask(&mut rig, fd, SIOCGIFCONF, "", 60).0,
        40,
        "whole ones only"
    );
    let (ret, flags) = ask(&mut rig, fd, SIOCGIFFLAGS, "eth0", 40);
    assert_eq!(
        (ret, u16::from_le_bytes([flags[16], flags[17]])),
        (40, 0x1043)
    );
    let (_, address) = ask(&mut rig, fd, SIOCGIFADDR, "eth0", 40);
    assert_eq!(address[20..24], [10, 0, 2, 15]);
    assert_eq!(
        ask(&mut rig, fd, SIOCGIFADDR, "wlan0", 40).0,
        errno(Errno::ENODEV)
    );
    // To change one is for the administrator of the network.
    assert_eq!(ask(&mut rig, fd, 0x8914, "lo", 40).0, errno(Errno::EPERM));
    assert_eq!(
        ask(&mut rig, 99, SIOCGIFADDR, "lo", 40).0,
        errno(Errno::EBADF)
    );
    // Only a socket takes these requests.
    let (file, _) = call(
        &mut rig.kernel,
        rig.main,
        &common::openat("/tmp/plain", 0o102, 0o644),
    );
    assert!(file >= 0);
    assert_eq!(
        ask(&mut rig, file, SIOCGIFADDR, "lo", 40).0,
        errno(Errno::ENOTTY)
    );
}
