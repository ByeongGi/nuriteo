//! How long a call on a socket waits: `SO_RCVTIMEO`, `SO_SNDTIMEO`, and a `connect` that a
//! signal or the timeout ends while the connection is still being made.

#![cfg(feature = "kernel")]

mod common;

use common::{Session, call, catch, errno, len, tgkill};
use system_core::TaskId;
use system_core::abi::{Errno, FrameBuilder, SockaddrIn, nr, signal, socket as so};
use system_core::wait::{Slot, SysOutcome};

const MS: i64 = 1_000_000;

fn raw(session: &mut Session, number: u32, args: &[i64]) -> i64 {
    session.ret(&frame(number, args))
}

fn frame(number: u32, args: &[i64]) -> FrameBuilder {
    let mut frame = FrameBuilder::new(number, 1);
    for (index, arg) in args.iter().enumerate() {
        frame.arg(index, *arg);
    }
    frame
}

fn timeval(ms: i64) -> [u8; 16] {
    let mut bytes = [0; 16];
    bytes[..8].copy_from_slice(&ms.div_euclid(1000).to_le_bytes());
    bytes[8..].copy_from_slice(&(ms.rem_euclid(1000) * 1000).to_le_bytes());
    bytes
}

fn set_timeout(session: &mut Session, fd: i64, option: u32, ms: i64) {
    let mut set = frame(
        nr::SETSOCKOPT,
        &[fd, i64::from(so::SOL_SOCKET), i64::from(option)],
    );
    set.input(3, &timeval(ms)).arg(4, 16);
    assert_eq!(session.ret(&set), 0);
}

fn pair(session: &mut Session) -> (i64, i64) {
    let mut frame = frame(
        nr::SOCKETPAIR,
        &[i64::from(so::AF_UNIX), i64::from(so::SOCK_STREAM), 0],
    );
    frame.output(3, 8);
    let (ret, out) = session.run(&frame);
    assert_eq!(ret, 0);
    let fd = |at: usize| {
        i64::from(i32::from_le_bytes(
            out[at..at + 4].try_into().expect("four"),
        ))
    };
    (fd(0), fd(4))
}

fn recv(fd: i64, room: usize, flags: u32) -> FrameBuilder {
    let mut frame = frame(nr::RECVFROM, &[fd]);
    frame
        .output(1, room)
        .arg(2, len(room))
        .arg(3, i64::from(flags));
    frame
}

fn write(fd: i64, data: &[u8]) -> FrameBuilder {
    let mut frame = frame(nr::WRITE, &[fd]);
    frame.input(1, data).arg(2, len(data.len()));
    frame
}

/// `connect` or `bind` of `fd` with `port` of the loopback address.
fn with_port(number: u32, fd: i64, port: u16) -> FrameBuilder {
    let mut bytes = vec![0; SockaddrIn::SIZE];
    SockaddrIn {
        sin_family: 2,
        sin_port: port.to_be_bytes(),
        sin_addr: [127, 0, 0, 1],
        sin_zero: [0; 8],
    }
    .encode(&mut bytes);
    let mut frame = frame(number, &[fd]);
    frame.input(1, &bytes).arg(2, 16);
    frame
}

fn connect(fd: i64, port: u16) -> FrameBuilder {
    with_port(nr::CONNECT, fd, port)
}

fn tcp(session: &mut Session) -> i64 {
    raw(
        session,
        nr::SOCKET,
        &[i64::from(so::AF_INET), i64::from(so::SOCK_STREAM), 0],
    )
}

/// A listener on `port` that has room for one connection, which it has.
fn full_listener(session: &mut Session, port: u16) -> i64 {
    let listener = tcp(session);
    assert_eq!(session.ret(&with_port(nr::BIND, listener, port)), 0);
    assert_eq!(raw(session, nr::LISTEN, &[listener, 0]), 0);
    let first = tcp(session);
    assert_eq!(session.ret(&connect(first, port)), 0);
    listener
}

fn blocks(session: &mut Session, frame: &FrameBuilder) {
    let outcome = session
        .kernel
        .submit(session.task, Slot::Sync, frame.build());
    assert_eq!(outcome, SysOutcome::Blocked);
}

/// The reply that is there after `ms` more.
fn after(session: &mut Session, ms: i64) -> Option<i64> {
    session.advance(ms * MS);
    session.kernel.tick();
    session.kernel.completions().next().map(|reply| reply.ret)
}

#[test]
fn a_receive_ends_when_its_time_is_up() {
    let mut session = Session::new();
    let (a, b) = pair(&mut session);
    set_timeout(&mut session, a, so::SO_RCVTIMEO, 50);
    for frame in [recv(a, 8, 0), {
        let mut read = frame(nr::READ, &[a]);
        read.output(1, 8).arg(2, 8);
        read
    }] {
        blocks(&mut session, &frame);
        assert_eq!(after(&mut session, 49), None);
        assert_eq!(after(&mut session, 1), Some(errno(Errno::EAGAIN)));
    }
    // What came before the time was up is what the call returns.
    assert_eq!(session.ret(&write(b, b"abc")), 3);
    blocks(&mut session, &recv(a, 8, so::MSG_WAITALL));
    assert_eq!(after(&mut session, 50), Some(3));
    // No time is for ever.
    set_timeout(&mut session, a, so::SO_RCVTIMEO, 0);
    blocks(&mut session, &recv(a, 8, 0));
    assert_eq!(after(&mut session, 3_600_000), None);
}

#[test]
fn a_negative_time_is_no_wait_and_reads_back_as_none() {
    let mut session = Session::new();
    let (a, _) = pair(&mut session);
    set_timeout(&mut session, a, so::SO_RCVTIMEO, -1000);
    assert_eq!(session.ret(&recv(a, 8, 0)), errno(Errno::EAGAIN));
    let mut get = frame(
        nr::GETSOCKOPT,
        &[a, i64::from(so::SOL_SOCKET), i64::from(so::SO_RCVTIMEO)],
    );
    get.output(3, 16).inout(4, &16_u32.to_le_bytes());
    let (ret, out) = session.run(&get);
    assert_eq!((ret, &out[..16]), (0, &[0; 16][..]));
}

#[test]
fn a_send_ends_when_its_time_is_up_with_what_it_sent() {
    let mut session = Session::new();
    let (a, _b) = pair(&mut session);
    set_timeout(&mut session, a, so::SO_SNDTIMEO, 50);
    let big = vec![7; 300_000];
    blocks(&mut session, &write(a, &big));
    let sent = after(&mut session, 50).expect("the time is up");
    assert!(sent > 0 && sent < 300_000, "{sent}");
    blocks(&mut session, &write(a, &big));
    assert_eq!(after(&mut session, 50), Some(errno(Errno::EAGAIN)));
}

#[test]
fn an_accept_ends_when_its_time_is_up() {
    let mut session = Session::new();
    let listener = full_listener(&mut session, 7001);
    let accept = frame(nr::ACCEPT4, &[listener, 0, 0, 0]);
    assert!(session.ret(&accept) >= 0);
    set_timeout(&mut session, listener, so::SO_RCVTIMEO, 20);
    blocks(&mut session, &accept);
    assert_eq!(after(&mut session, 20), Some(errno(Errno::EAGAIN)));
}

#[test]
fn a_connect_past_its_time_leaves_the_connection_in_progress() {
    let mut session = Session::new();
    let listener = full_listener(&mut session, 7002);
    let fd = tcp(&mut session);
    set_timeout(&mut session, fd, so::SO_SNDTIMEO, 20);
    blocks(&mut session, &connect(fd, 7002));
    assert_eq!(after(&mut session, 20), Some(errno(Errno::EINPROGRESS)));
    // The connection was begun before this call.
    blocks(&mut session, &connect(fd, 7002));
    assert_eq!(after(&mut session, 20), Some(errno(Errno::EALREADY)));
    assert!(raw(&mut session, nr::ACCEPT4, &[listener, 0, 0, 0]) >= 0);
    assert_eq!(session.ret(&connect(fd, 7002)), 0);
    assert_eq!(session.ret(&connect(fd, 7002)), errno(Errno::EISCONN));
}

/// Submits `frame`, lets a signal with a handler come, and gives the reply.
fn interrupted(session: &mut Session, call_frame: &FrameBuilder) -> i64 {
    blocks(session, call_frame);
    let task: TaskId = session.task;
    let sender = session.kernel.create_thread(task).expect("a thread");
    tgkill(
        &mut session.kernel,
        sender,
        task.as_u32(),
        task,
        signal::SIGUSR1,
    );
    let ret = session
        .kernel
        .completions()
        .find(|reply| reply.task == task)
        .expect("interrupted")
        .ret;
    let mut take = FrameBuilder::new(nr::NURITEO_SIGTAKE, 1);
    take.output(0, 160);
    assert!(call(&mut session.kernel, task, &take).0 > 0);
    // The handler returns: the mask is the one there was.
    let mut unmask = frame(nr::RT_SIGPROCMASK, &[2]);
    unmask.input(1, &[0; 8]).arg(3, 8);
    assert_eq!(session.ret(&unmask), 0);
    ret
}

#[test]
fn an_interrupted_connect_goes_on_without_the_call() {
    let mut session = Session::new();
    let listener = full_listener(&mut session, 7003);
    let task = session.task;
    catch(&mut session.kernel, task, signal::SIGUSR1, 0);
    let fd = tcp(&mut session);
    assert_eq!(
        interrupted(&mut session, &connect(fd, 7003)),
        errno(Errno::EINTR)
    );
    // Asked without a wait, it is still being made.
    let nonblock = i64::from(system_core::abi::open::O_NONBLOCK);
    assert_eq!(raw(&mut session, nr::FCNTL, &[fd, 4, nonblock]), 0);
    assert_eq!(session.ret(&connect(fd, 7003)), errno(Errno::EALREADY));
    assert!(raw(&mut session, nr::ACCEPT4, &[listener, 0, 0, 0]) >= 0);
    assert_eq!(session.ret(&connect(fd, 7003)), 0);
    assert_eq!(session.ret(&connect(fd, 7003)), errno(Errno::EISCONN));
}

#[test]
fn a_connect_is_restarted_and_a_wait_with_a_time_is_not() {
    let mut session = Session::new();
    full_listener(&mut session, 7004);
    let task = session.task;
    let flags = u64::from(signal::SA_RESTART);
    catch(&mut session.kernel, task, signal::SIGUSR1, flags);
    let restart = -i64::from(signal::ERESTARTSYS);
    let fd = tcp(&mut session);
    assert_eq!(interrupted(&mut session, &connect(fd, 7004)), restart);
    let (a, _b) = pair(&mut session);
    assert_eq!(interrupted(&mut session, &recv(a, 8, 0)), restart);
    set_timeout(&mut session, a, so::SO_RCVTIMEO, 1000);
    assert_eq!(
        interrupted(&mut session, &recv(a, 8, 0)),
        errno(Errno::EINTR)
    );
}

fn send(fd: i64, data: &[u8], flags: u32) -> FrameBuilder {
    let mut frame = frame(nr::SENDTO, &[fd]);
    frame
        .input(1, data)
        .arg(2, len(data.len()))
        .arg(3, i64::from(flags))
        .arg(5, 0);
    frame
}

/// What is there to read now.
fn there(session: &mut Session, fd: i64) -> Vec<u8> {
    let (n, out) = session.run(&recv(fd, 64, so::MSG_DONTWAIT));
    match usize::try_from(n) {
        Ok(n) => out[..n].to_vec(),
        Err(_) => {
            assert_eq!(n, errno(Errno::EAGAIN));
            Vec::new()
        }
    }
}

fn set_int(session: &mut Session, fd: i64, level: u32, option: u32, value: i32) -> i64 {
    let mut set = frame(nr::SETSOCKOPT, &[fd, i64::from(level), i64::from(option)]);
    set.input(3, &value.to_le_bytes()).arg(4, 4);
    session.ret(&set)
}

/// A TCP connection of the loopback: its two ends.
fn connection(session: &mut Session, port: u16) -> (i64, i64) {
    let tcp = [i64::from(so::AF_INET), i64::from(so::SOCK_STREAM), 0];
    let listener = raw(session, nr::SOCKET, &tcp);
    assert_eq!(session.ret(&with_port(nr::BIND, listener, port)), 0);
    assert_eq!(raw(session, nr::LISTEN, &[listener, 4]), 0);
    let client = raw(session, nr::SOCKET, &tcp);
    assert_eq!(session.ret(&with_port(nr::CONNECT, client, port)), 0);
    let mut accept = frame(nr::ACCEPT4, &[listener]);
    accept.arg(3, 0);
    let server = session.ret(&accept);
    assert!(server >= 0, "{server}");
    session.close(listener);
    (client, server)
}

#[test]
fn what_is_sent_with_more_to_come_goes_with_the_rest_or_after_a_while() {
    let mut session = Session::new();
    let (client, server) = connection(&mut session, 4100);
    assert_eq!(session.ret(&send(client, b"one ", so::MSG_MORE)), 4);
    assert_eq!(there(&mut session, server), b"");
    assert_eq!(session.ret(&send(client, b"two", 0)), 3);
    assert_eq!(there(&mut session, server), b"one two");

    assert_eq!(session.ret(&send(client, b"late", so::MSG_MORE)), 4);
    session.advance(150 * MS);
    session.kernel.tick();
    assert_eq!(there(&mut session, server), b"");
    session.advance(60 * MS);
    session.kernel.tick();
    assert_eq!(there(&mut session, server), b"late");

    // `TCP_CORK` is the same for every send, until it is taken off.
    let cork = |session: &mut Session, on| {
        assert_eq!(
            set_int(session, client, so::IPPROTO_TCP, so::TCP_CORK, on),
            0
        );
    };
    cork(&mut session, 1);
    assert_eq!(session.ret(&write(client, b"corked")), 6);
    assert_eq!(there(&mut session, server), b"");
    cork(&mut session, 0);
    assert_eq!(there(&mut session, server), b"corked");

    // The end of the stream comes after all that was sent.
    assert_eq!(session.ret(&send(client, b"last", so::MSG_MORE)), 4);
    session.close(client);
    assert_eq!(there(&mut session, server), b"last");
    assert_eq!(session.ret(&recv(server, 8, 0)), 0);
}

#[test]
fn a_datagram_is_all_that_was_sent_with_more_to_come() {
    let mut session = Session::new();
    let udp = [i64::from(so::AF_INET), i64::from(so::SOCK_DGRAM), 0];
    let receiver = raw(&mut session, nr::SOCKET, &udp);
    assert_eq!(session.ret(&with_port(nr::BIND, receiver, 4101)), 0);
    let sender = raw(&mut session, nr::SOCKET, &udp);
    assert_eq!(session.ret(&with_port(nr::CONNECT, sender, 4101)), 0);
    assert_eq!(session.ret(&send(sender, b"one ", so::MSG_MORE)), 4);
    assert_eq!(session.ret(&send(sender, b"two ", so::MSG_MORE)), 4);
    session.advance(1000 * MS);
    session.kernel.tick();
    assert_eq!(there(&mut session, receiver), b"");
    assert_eq!(session.ret(&send(sender, b"three", 0)), 5);
    assert_eq!(there(&mut session, receiver), b"one two three");
}

#[test]
fn a_connection_is_undone_and_the_socket_used_again() {
    let mut session = Session::new();
    let (client, server) = connection(&mut session, 4102);
    let mut undo = frame(nr::CONNECT, &[server]);
    undo.input(1, &[0; 16]).arg(2, 16);
    assert_eq!(session.ret(&undo), 0);
    assert_eq!(session.ret(&recv(client, 8, 0)), errno(Errno::ECONNRESET));
    let nothing = session.ret(&send(server, b"x", so::MSG_NOSIGNAL));
    assert_eq!(nothing, errno(Errno::EPIPE));
    assert_eq!(session.ret(&with_port(nr::BIND, server, 4103)), 0);
    assert_eq!(raw(&mut session, nr::LISTEN, &[server, 1]), 0);
}

#[test]
fn a_socket_joins_a_group_once_and_leaves_what_it_joined() {
    let mut session = Session::new();
    let (tcp, _) = connection(&mut session, 4104);
    let mut group = |name: u32, index: u32, address: [u8; 4]| {
        let mut request = [0; 136];
        request[..4].copy_from_slice(&index.to_le_bytes());
        request[8..10].copy_from_slice(&2u16.to_le_bytes());
        request[12..16].copy_from_slice(&address);
        let mut set = frame(
            nr::SETSOCKOPT,
            &[tcp, i64::from(so::IPPROTO_IP), i64::from(name)],
        );
        set.input(3, &request).arg(4, 136);
        session.ret(&set)
    };
    let (join, leave) = (so::MCAST_JOIN_GROUP, so::MCAST_LEAVE_GROUP);
    let all = [224, 0, 0, 100];
    assert_eq!(group(leave, 1, all), errno(Errno::EADDRNOTAVAIL));
    assert_eq!(group(join, 1, all), 0);
    assert_eq!(group(join, 1, all), errno(Errno::EADDRINUSE));
    assert_eq!(group(join, 9, all), errno(Errno::ENODEV));
    assert_eq!(group(join, 1, [10, 0, 0, 1]), errno(Errno::EINVAL));
    assert_eq!(group(leave, 1, all), 0);
}

#[test]
fn an_ipv6_socket_with_an_ipv4_peer_becomes_an_ipv4_one() {
    let mut session = Session::new();
    let v6 = [i64::from(so::AF_INET6), i64::from(so::SOCK_STREAM), 0];
    let listener = raw(&mut session, nr::SOCKET, &v6);
    let form =
        |session: &mut Session, fd| set_int(session, fd, so::IPPROTO_IPV6, so::IPV6_ADDRFORM, 2);
    assert_eq!(form(&mut session, listener), errno(Errno::ENOTCONN));
    let mut any = vec![0; 28];
    any[..2].copy_from_slice(&10u16.to_le_bytes());
    any[2..4].copy_from_slice(&4105u16.to_be_bytes());
    let mut bind = frame(nr::BIND, &[listener]);
    bind.input(1, &any).arg(2, 28);
    assert_eq!(session.ret(&bind), 0);
    assert_eq!(raw(&mut session, nr::LISTEN, &[listener, 4]), 0);
    let v4 = [i64::from(so::AF_INET), i64::from(so::SOCK_STREAM), 0];
    let client = raw(&mut session, nr::SOCKET, &v4);
    assert_eq!(session.ret(&with_port(nr::CONNECT, client, 4105)), 0);
    let server = raw(&mut session, nr::ACCEPT4, &[listener]);
    assert_eq!(form(&mut session, server), 0);
    let mut name = frame(nr::GETPEERNAME, &[server]);
    name.output(1, 28).inout(2, &28u32.to_le_bytes());
    let (ret, out) = session.run(&name);
    assert_eq!(ret, 0);
    assert_eq!(out[..2], 2u16.to_le_bytes());
    assert_eq!(out[4..8], [127, 0, 0, 1]);
    assert_eq!(out[28..32], 16u32.to_le_bytes());
    assert_eq!(form(&mut session, server), errno(Errno::ENOPROTOOPT));
}

#[test]
fn a_datagram_that_waits_for_room_fails_when_the_receiver_is_gone() {
    let mut session = Session::new();
    let unix = [i64::from(so::AF_UNIX), i64::from(so::SOCK_DGRAM), 0];
    let receiver = raw(&mut session, nr::SOCKET, &unix);
    let mut name = 1u16.to_le_bytes().to_vec();
    name.extend_from_slice(b"/tmp/s\0");
    let mut bind = frame(nr::BIND, &[receiver]);
    bind.input(1, &name).arg(2, len(name.len()));
    assert_eq!(session.ret(&bind), 0);

    let sender = session.kernel.create_thread(session.task).expect("alive");
    let fd = raw(&mut session, nr::SOCKET, &unix);
    let mut send = send(fd, b"x", 0);
    send.input(4, &name).arg(5, len(name.len()));
    let parked = loop {
        match session.kernel.submit(sender, Slot::Sync, send.build()) {
            SysOutcome::Done(_) => {}
            other => break other,
        }
    };
    assert!(matches!(parked, SysOutcome::Blocked));
    session.close(receiver);
    let replies: Vec<_> = session.kernel.completions().collect();
    assert_eq!(replies.len(), 1);
    assert_eq!(replies[0].ret, errno(Errno::ECONNREFUSED));
}
