//! What sockets share out, hold back and remember: groups, ports, buffers and errors.

#![cfg(feature = "kernel")]

mod common;

use common::{Session, errno, len};
use system_core::abi::{Errno, FrameBuilder, SockaddrIn, nr, socket as so};
use system_core::wait::{Slot, SysOutcome};

const LOOPBACK: [u8; 4] = [127, 0, 0, 1];

fn frame(number: u32, args: &[i64]) -> FrameBuilder {
    let mut frame = FrameBuilder::new(number, 1);
    for (index, arg) in args.iter().enumerate() {
        frame.arg(index, *arg);
    }
    frame
}

fn socket(session: &mut Session, domain: u32, kind: u32) -> i64 {
    let fd = session.ret(&frame(nr::SOCKET, &[i64::from(domain), i64::from(kind), 0]));
    assert!(fd >= 0, "{fd}");
    fd
}

fn inet(ip: [u8; 4], port: u16) -> Vec<u8> {
    let mut bytes = vec![0; SockaddrIn::SIZE];
    SockaddrIn {
        sin_family: 2,
        sin_port: port.to_be_bytes(),
        sin_addr: ip,
        sin_zero: [0; 8],
    }
    .encode(&mut bytes);
    bytes
}

/// The abstract name `name` of a Unix socket.
fn named(name: &[u8]) -> Vec<u8> {
    [&1u16.to_le_bytes()[..], &[0], name].concat()
}

/// `bind` or `connect`.
fn with_name(session: &mut Session, number: u32, fd: i64, name: &[u8]) -> i64 {
    let mut frame = frame(number, &[fd]);
    frame.input(1, name).arg(2, len(name.len()));
    session.ret(&frame)
}

fn send(fd: i64, data: &[u8], to: Option<&[u8]>, flags: u32) -> FrameBuilder {
    let mut frame = frame(nr::SENDTO, &[fd]);
    (frame.input(1, data).arg(2, len(data.len()))).arg(3, i64::from(flags));
    match to {
        Some(to) => frame.input(4, to).arg(5, len(to.len())),
        None => frame.arg(5, 0),
    };
    frame
}

/// What is there to read now, and how many bytes it says it took.
fn receive(session: &mut Session, fd: i64, flags: u32) -> Result<Vec<u8>, i64> {
    let mut recv = frame(nr::RECVFROM, &[fd]);
    (recv.output(1, 64).arg(2, 64)).arg(3, i64::from(flags | so::MSG_DONTWAIT));
    let (n, out) = session.run(&recv);
    usize::try_from(n).map(|n| out[..n].to_vec()).map_err(|_| n)
}

fn set(session: &mut Session, fd: i64, level: u32, option: u32, value: &[u8]) {
    let mut set = frame(nr::SETSOCKOPT, &[fd, i64::from(level), i64::from(option)]);
    set.input(3, value).arg(4, len(value.len()));
    assert_eq!(session.ret(&set), 0, "option {option} of {level}");
}

/// The port and address `getsockname` tells.
fn local(session: &mut Session, fd: i64) -> ([u8; 4], u16) {
    let mut name = frame(nr::GETSOCKNAME, &[fd]);
    name.output(1, 16).inout(2, &16u32.to_le_bytes());
    let (ret, out) = session.run(&name);
    assert_eq!(ret, 0);
    (
        out[4..8].try_into().expect("four"),
        u16::from_be_bytes([out[2], out[3]]),
    )
}

#[test]
fn what_goes_to_a_group_is_for_each_that_joined_it() {
    const IP_MULTICAST_IF: u32 = 32;
    const IP_MULTICAST_LOOP: u32 = 34;
    const IP_ADD_MEMBERSHIP: u32 = 35;
    let group = [224, 0, 2, 1];
    let mut session = Session::new();
    let sender = socket(&mut session, so::AF_INET, so::SOCK_DGRAM);
    set(
        &mut session,
        sender,
        so::IPPROTO_IP,
        IP_MULTICAST_IF,
        &LOOPBACK,
    );
    let mut hears = Vec::new();
    for _ in 0..3 {
        let fd = socket(&mut session, so::AF_INET, so::SOCK_DGRAM);
        set(
            &mut session,
            fd,
            so::SOL_SOCKET,
            so::SO_REUSEADDR,
            &[1, 0, 0, 0],
        );
        assert_eq!(with_name(&mut session, nr::BIND, fd, &inet(group, 4200)), 0);
        hears.push(fd);
    }
    // Nobody is in the group: what is sent to it is gone, and that is no error.
    let to = inet(group, 4200);
    assert_eq!(session.ret(&send(sender, b"none", Some(&to), 0)), 4);
    let join = [group, LOOPBACK].concat();
    set(
        &mut session,
        hears[0],
        so::IPPROTO_IP,
        IP_ADD_MEMBERSHIP,
        &join,
    );
    set(
        &mut session,
        hears[1],
        so::IPPROTO_IP,
        IP_ADD_MEMBERSHIP,
        &join,
    );
    assert_eq!(session.ret(&send(sender, b"all", Some(&to), 0)), 3);
    for fd in &hears {
        assert_eq!(receive(&mut session, *fd, 0), Ok(b"all".to_vec()));
        assert_eq!(receive(&mut session, *fd, 0), Err(errno(Errno::EAGAIN)));
    }
    // What goes over the loopback is for here whatever `IP_MULTICAST_LOOP` says of other links.
    set(
        &mut session,
        sender,
        so::IPPROTO_IP,
        IP_MULTICAST_LOOP,
        &[0, 0, 0, 0],
    );
    assert_eq!(session.ret(&send(sender, b"lo", Some(&to), 0)), 2);
}

#[test]
fn listeners_that_share_a_port_share_what_connects() {
    let mut session = Session::new();
    let listeners: Vec<i64> = (0..3)
        .map(|_| {
            let fd = socket(
                &mut session,
                so::AF_INET,
                so::SOCK_STREAM | so::SOCK_NONBLOCK,
            );
            set(
                &mut session,
                fd,
                so::SOL_SOCKET,
                so::SO_REUSEPORT,
                &[1, 0, 0, 0],
            );
            assert_eq!(
                with_name(&mut session, nr::BIND, fd, &inet(LOOPBACK, 4201)),
                0
            );
            assert_eq!(session.ret(&frame(nr::LISTEN, &[fd, 128])), 0);
            fd
        })
        .collect();
    for _ in 0..120 {
        let fd = socket(&mut session, so::AF_INET, so::SOCK_STREAM);
        assert_eq!(
            with_name(&mut session, nr::CONNECT, fd, &inet(LOOPBACK, 4201)),
            0
        );
    }
    let counts: Vec<usize> = listeners
        .iter()
        .map(|fd| {
            let accept = frame(nr::ACCEPT4, &[*fd]);
            std::iter::from_fn(|| (session.ret(&accept) >= 0).then_some(())).count()
        })
        .collect();
    assert_eq!(counts.iter().sum::<usize>(), 120);
    assert!(counts.iter().all(|count| *count > 15), "{counts:?}");
}

#[test]
fn an_abstract_name_is_one_for_each_type_of_socket() {
    let mut session = Session::new();
    let name = named(b"both");
    let stream = socket(&mut session, so::AF_UNIX, so::SOCK_STREAM);
    let datagram = socket(&mut session, so::AF_UNIX, so::SOCK_DGRAM);
    let other = socket(&mut session, so::AF_UNIX, so::SOCK_DGRAM);
    assert_eq!(with_name(&mut session, nr::BIND, stream, &name), 0);
    let refused = with_name(&mut session, nr::CONNECT, other, &name);
    assert_eq!(refused, errno(Errno::ECONNREFUSED));
    assert_eq!(with_name(&mut session, nr::BIND, datagram, &name), 0);
    assert_eq!(with_name(&mut session, nr::CONNECT, other, &name), 0);
}

#[test]
fn a_datagram_sender_waits_for_what_nobody_read() {
    let mut session = Session::new();
    let mut pair = frame(nr::SOCKETPAIR, &[1, i64::from(so::SOCK_DGRAM), 0]);
    pair.output(3, 8);
    let (ret, out) = session.run(&pair);
    assert_eq!(ret, 0);
    let [a, b] = [0, 4].map(|at| i64::from(out[at]));
    // Two that are connected to each other have no limit on how many wait, but on how much.
    let mut sent = 0;
    while session.ret(&send(a, b"x", None, so::MSG_DONTWAIT)) == 1 {
        sent += 1;
    }
    assert!(sent > 100, "{sent}");
    let waits = session.kernel.create_thread(session.task).expect("alive");
    let frame = send(a, b"y", None, 0).build();
    let outcome = session.kernel.submit(waits, Slot::Sync, frame);
    assert_eq!(outcome, SysOutcome::Blocked);
    assert_eq!(receive(&mut session, b, 0), Ok(b"x".to_vec()));
    let replies: Vec<i64> = session
        .kernel
        .completions()
        .map(|reply| reply.ret)
        .collect();
    assert_eq!(replies, [1]);
}

#[test]
fn a_datagram_socket_forgets_its_peer_and_what_it_picked_for_it() {
    let mut session = Session::new();
    let picked = socket(&mut session, so::AF_INET, so::SOCK_DGRAM);
    let bound = socket(&mut session, so::AF_INET, so::SOCK_DGRAM);
    assert_eq!(
        with_name(&mut session, nr::BIND, bound, &inet([0; 4], 4202)),
        0
    );
    for fd in [picked, bound] {
        assert_eq!(
            with_name(&mut session, nr::CONNECT, fd, &inet(LOOPBACK, 4203)),
            0
        );
        assert_eq!(local(&mut session, fd).0, LOOPBACK);
        assert_eq!(with_name(&mut session, nr::CONNECT, fd, &[0; 16]), 0);
    }
    assert_eq!(local(&mut session, picked), ([0; 4], 0));
    assert_eq!(local(&mut session, bound), ([0; 4], 4202));
}

#[test]
fn a_send_tells_that_nobody_had_the_one_before() {
    let mut session = Session::new();
    let fd = socket(&mut session, so::AF_INET, so::SOCK_DGRAM);
    assert_eq!(
        with_name(&mut session, nr::CONNECT, fd, &inet(LOOPBACK, 4204)),
        0
    );
    let one = send(fd, b"x", None, 0);
    assert_eq!(session.ret(&one), 1);
    assert_eq!(session.ret(&one), errno(Errno::ECONNREFUSED));
    assert_eq!(session.ret(&one), 1);
}

#[test]
fn a_peek_goes_on_where_the_last_one_ended() {
    const SO_PEEK_OFF: u32 = 42;
    let mut session = Session::new();
    let mut pair = frame(nr::SOCKETPAIR, &[1, i64::from(so::SOCK_STREAM), 0]);
    pair.output(3, 8);
    let (_, out) = session.run(&pair);
    let [a, b] = [0, 4].map(|at| i64::from(out[at]));
    set(
        &mut session,
        b,
        so::SOL_SOCKET,
        SO_PEEK_OFF,
        &2i32.to_le_bytes(),
    );
    assert_eq!(session.ret(&send(a, b"abcdef", None, 0)), 6);
    assert_eq!(receive(&mut session, b, so::MSG_PEEK), Ok(b"cdef".to_vec()));
    assert_eq!(
        receive(&mut session, b, so::MSG_PEEK),
        Err(errno(Errno::EAGAIN))
    );
    assert_eq!(receive(&mut session, b, 0), Ok(b"abcdef".to_vec()));
    assert_eq!(session.ret(&send(a, b"gh", None, 0)), 2);
    assert_eq!(receive(&mut session, b, so::MSG_PEEK), Ok(b"gh".to_vec()));
}

#[test]
fn a_datagram_larger_than_the_room_is_taken_where_nothing_waits() {
    let mut session = Session::new();
    let receiver = socket(&mut session, so::AF_INET, so::SOCK_DGRAM);
    set(
        &mut session,
        receiver,
        so::SOL_SOCKET,
        so::SO_RCVBUF,
        &[0; 4],
    );
    assert_eq!(
        with_name(&mut session, nr::BIND, receiver, &inet(LOOPBACK, 0)),
        0
    );
    let (_, port) = local(&mut session, receiver);
    let sender = socket(&mut session, so::AF_INET, so::SOCK_DGRAM);
    let data = [7; 5000];
    let to = inet(LOOPBACK, port);
    for _ in 0..2 {
        assert_eq!(session.ret(&send(sender, &data, Some(&to), 0)), 5000);
    }
    assert_eq!(receive(&mut session, receiver, 0), Ok(vec![7; 64]));
    assert_eq!(
        receive(&mut session, receiver, 0),
        Err(errno(Errno::EAGAIN)),
        "the second found the first there"
    );
}

#[test]
fn proc_net_lists_the_sockets() {
    let mut session = Session::new();
    let listener = socket(&mut session, so::AF_INET, so::SOCK_STREAM);
    let here = inet(LOOPBACK, 8080);
    assert_eq!(with_name(&mut session, nr::BIND, listener, &here), 0);
    assert_eq!(session.ret(&frame(nr::LISTEN, &[listener, 4])), 0);
    let name = named(b"listed");
    let unix = socket(&mut session, so::AF_UNIX, so::SOCK_DGRAM);
    assert_eq!(with_name(&mut session, nr::BIND, unix, &name), 0);
    let mut read = |path: &str| {
        String::from_utf8(session.read_file(path).expect("it is there")).expect("text")
    };
    let tcp = read("/proc/net/tcp");
    let line = tcp.lines().nth(1).expect("the listener");
    assert!(line.contains("0100007F:1F90 00000000:0000 0A "), "{tcp}");
    assert_eq!(read("/proc/net/udp").lines().count(), 1);
    assert!(read("/proc/net/unix").contains(" @listed\n"));
}
