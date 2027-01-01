//! Leases: who has one is told of an open that conflicts, which waits until it is given up.

#![cfg(feature = "kernel")]

mod common;

use common::{call, errno, openat};
use system_core::TaskId;
use system_core::abi::{Errno, FrameBuilder, Timespec, nr, open, signal};
use system_core::wait::{Slot, SysOutcome};

use common::Session;

const F_SETLEASE: i64 = 1024;
const F_GETLEASE: i64 = 1025;
const READ: i64 = 0;
const WRITE: i64 = 1;
const NONE: i64 = 2;
const SECOND: i64 = 1_000_000_000;
const FILE: &str = "/home/user/leased";

fn lease(session: &mut Session, fd: i64, kind: i64) -> i64 {
    let mut frame = FrameBuilder::new(nr::FCNTL, 1);
    frame.arg(0, fd).arg(1, F_SETLEASE).arg(2, kind);
    session.ret(&frame)
}

fn leased(session: &mut Session, fd: i64) -> i64 {
    let mut frame = FrameBuilder::new(nr::FCNTL, 1);
    frame.arg(0, fd).arg(1, F_GETLEASE);
    session.ret(&frame)
}

/// Whether the holder was sent `SIGIO`; takes it.
fn told(session: &mut Session) -> bool {
    let set = (1u64 << (signal::SIGIO - 1)).to_le_bytes();
    let mut zero = vec![0; Timespec::SIZE];
    Timespec::default().encode(&mut zero);
    let mut frame = FrameBuilder::new(nr::RT_SIGTIMEDWAIT, 1);
    frame.input(0, &set).input(2, &zero).arg(3, 8);
    session.ret(&frame) == i64::from(signal::SIGIO)
}

/// A file with nothing open, a task that holds leases, and another that opens.
fn setup() -> (Session, TaskId) {
    let mut session = Session::new();
    session.write_file(FILE, b"text");
    let mut block = FrameBuilder::new(nr::RT_SIGPROCMASK, 1);
    block
        .arg(0, i64::from(signal::SIG_BLOCK))
        .input(1, &(1u64 << (signal::SIGIO - 1)).to_le_bytes())
        .arg(3, 8);
    assert_eq!(session.ret(&block), 0);
    let other = common::first(&mut session.kernel);
    (session, other)
}

fn opens(session: &mut Session, task: TaskId, flags: u32) -> SysOutcome {
    let frame = openat(FILE, flags, 0);
    session.kernel.submit(task, Slot::Sync, frame.build())
}

fn finished(session: &mut Session) -> Option<i64> {
    session.kernel.completions().next().map(|reply| reply.ret)
}

#[test]
fn a_lease_is_had_only_where_no_open_file_conflicts() {
    let (mut session, _) = setup();
    let fd = session.open(FILE, open::O_RDONLY);
    assert_eq!(leased(&mut session, fd), NONE);
    assert_eq!(lease(&mut session, fd, NONE), errno(Errno::EAGAIN));
    assert_eq!(lease(&mut session, fd, 7), errno(Errno::EINVAL));
    for kind in [READ, WRITE] {
        assert_eq!(lease(&mut session, fd, kind), 0);
        assert_eq!(leased(&mut session, fd), kind);
    }
    assert_eq!(lease(&mut session, fd, NONE), 0);
    assert_eq!(leased(&mut session, fd), NONE);

    // A second reader leaves room for a read lease, and a writer for none.
    let reader = session.open(FILE, open::O_RDONLY);
    assert_eq!(lease(&mut session, fd, WRITE), errno(Errno::EAGAIN));
    assert_eq!(lease(&mut session, fd, READ), 0);
    assert_eq!(lease(&mut session, fd, NONE), 0);
    session.close(reader);
    let writer = session.open(FILE, open::O_RDWR);
    assert_eq!(lease(&mut session, fd, READ), errno(Errno::EAGAIN));
    assert_eq!(lease(&mut session, writer, READ), errno(Errno::EAGAIN));
    let dir = session.open("/home/user", open::O_RDONLY);
    assert_eq!(lease(&mut session, dir, READ), errno(Errno::EINVAL));
}

#[test]
fn an_open_waits_for_the_lease_to_be_given_up() {
    let (mut session, other) = setup();
    let fd = session.open(FILE, open::O_RDONLY);
    assert_eq!(lease(&mut session, fd, WRITE), 0);
    let nonblock = openat(FILE, open::O_RDONLY | open::O_NONBLOCK, 0);
    let (ret, _) = call(&mut session.kernel, other, &nonblock);
    assert_eq!(ret, errno(Errno::EAGAIN));
    assert!(told(&mut session));
    // Reading asks for no more than that it be a read lease.
    assert_eq!(leased(&mut session, fd), READ);
    let waits = opens(&mut session, other, open::O_RDONLY);
    assert!(matches!(waits, SysOutcome::Blocked));
    // It was told once.
    assert!(!told(&mut session));
    assert_eq!(finished(&mut session), None);
    assert_eq!(lease(&mut session, fd, READ), 0);
    assert!(finished(&mut session).is_some_and(|fd| fd >= 0));

    // Another reader does not break it, and a writer does until the file is closed.
    assert!(matches!(
        opens(&mut session, other, open::O_RDONLY),
        SysOutcome::Done(_)
    ));
    assert!(!told(&mut session));
    let waits = opens(&mut session, other, open::O_WRONLY);
    assert!(matches!(waits, SysOutcome::Blocked));
    assert!(told(&mut session));
    assert_eq!(leased(&mut session, fd), NONE);
    // To be a read lease again is no answer to a writer.
    assert_eq!(lease(&mut session, fd, READ), errno(Errno::EAGAIN));
    session.close(fd);
    assert!(finished(&mut session).is_some_and(|fd| fd >= 0));
}

#[test]
fn a_lease_nobody_gives_up_is_taken_when_its_time_is_over() {
    let (mut session, other) = setup();
    let fd = session.open(FILE, open::O_RDONLY);
    assert_eq!(lease(&mut session, fd, READ), 0);
    let waits = opens(&mut session, other, open::O_RDWR);
    assert!(matches!(waits, SysOutcome::Blocked));
    session.advance(44 * SECOND);
    session.kernel.tick();
    assert_eq!(finished(&mut session), None);
    session.advance(2 * SECOND);
    session.kernel.tick();
    assert!(finished(&mut session).is_some_and(|fd| fd >= 0));
    assert_eq!(leased(&mut session, fd), NONE);
    assert_eq!(lease(&mut session, fd, NONE), errno(Errno::EAGAIN));
}
