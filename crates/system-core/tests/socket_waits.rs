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
