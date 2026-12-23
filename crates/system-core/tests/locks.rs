//! POSIX record locks through `nuriteo_fcntl_lock`: conflicts between processes, `F_GETLK`,
//! waiting in `F_SETLKW`, and the three ways a lock ends without an unlock.

#![cfg(feature = "kernel")]

mod common;

use common::{call, errno, openat};
use system_core::abi::{Errno, Flock, FrameBuilder, fcntl, nr, open, seek};
use system_core::wait::{Slot, SysOutcome};
use system_core::{Kernel, TaskId};

const PATH: &str = "/tmp/locked";

fn boot() -> (Kernel, TaskId, TaskId) {
    let (mut kernel, a) = common::boot_first();
    let b = common::first(&mut kernel);
    let (fd, _) = call(
        &mut kernel,
        a,
        &openat(PATH, open::O_CREAT | open::O_RDWR, 0o644),
    );
    assert!(fd >= 0, "create {PATH}: {fd}");
    (kernel, a, b)
}

fn open_rw(kernel: &mut Kernel, task: TaskId) -> i64 {
    let (fd, _) = call(kernel, task, &openat(PATH, open::O_RDWR, 0));
    assert!(fd >= 0, "open {PATH}: {fd}");
    fd
}

fn frame(fd: i64, cmd: u32, kind: u32, start: i64, len: i64) -> Vec<u8> {
    let mut lock = vec![0; Flock::SIZE];
    Flock {
        l_type: i16::try_from(kind).expect("a lock type"),
        l_whence: i16::try_from(seek::SEEK_SET).expect("a whence"),
        l_start: start,
        l_len: len,
        l_pid: 0,
    }
    .encode(&mut lock);
    let mut frame = FrameBuilder::new(nr::NURITEO_FCNTL_LOCK, 1);
    frame
        .arg(0, fd)
        .arg(1, i64::from(cmd))
        .input(2, &lock)
        .output(3, Flock::SIZE);
    frame.build()
}

/// Runs a lock call that finishes at once.
fn lock(
    kernel: &mut Kernel,
    task: TaskId,
    fd: i64,
    cmd: u32,
    kind: u32,
    start: i64,
    len: i64,
) -> (i64, Flock) {
    match kernel.submit(task, Slot::Sync, frame(fd, cmd, kind, start, len)) {
        SysOutcome::Done(reply) => (reply.ret, Flock::decode(reply.output())),
        other => panic!("expected a finished call, got {other:?}"),
    }
}

fn set(kernel: &mut Kernel, task: TaskId, fd: i64, kind: u32, start: i64, len: i64) -> i64 {
    lock(kernel, task, fd, fcntl::F_SETLK, kind, start, len).0
}

/// The return values of the calls that finished since the last look.
fn finished(kernel: &mut Kernel) -> Vec<(TaskId, i64)> {
    kernel.tick();
    kernel
        .completions()
        .map(|reply| (reply.task, reply.ret))
        .collect()
}

#[test]
fn a_write_lock_excludes_other_processes_and_read_locks_share() {
    let (mut kernel, a, b) = boot();
    let (fa, fb) = (open_rw(&mut kernel, a), open_rw(&mut kernel, b));
    assert_eq!(set(&mut kernel, a, fa, fcntl::F_WRLCK, 0, 10), 0);
    assert_eq!(
        set(&mut kernel, b, fb, fcntl::F_RDLCK, 5, 1),
        errno(Errno::EAGAIN)
    );
    assert_eq!(
        set(&mut kernel, b, fb, fcntl::F_WRLCK, 10, 0),
        0,
        "bytes past the lock"
    );
    // The owner replaces its own lock; a shared one lets the other read-lock.
    assert_eq!(set(&mut kernel, a, fa, fcntl::F_RDLCK, 0, 10), 0);
    assert_eq!(set(&mut kernel, b, fb, fcntl::F_RDLCK, 5, 1), 0);
    assert_eq!(
        set(&mut kernel, a, fa, fcntl::F_WRLCK, 0, 10),
        errno(Errno::EAGAIN)
    );
}

#[test]
fn getlk_reports_the_lock_in_the_way_or_none() {
    let (mut kernel, a, b) = boot();
    let (fa, fb) = (open_rw(&mut kernel, a), open_rw(&mut kernel, b));
    assert_eq!(set(&mut kernel, a, fa, fcntl::F_WRLCK, 100, 0), 0);
    let (ret, found) = lock(&mut kernel, b, fb, fcntl::F_GETLK, fcntl::F_RDLCK, 0, 0);
    assert_eq!(ret, 0);
    let owner = kernel.pid_of(a).expect("a is alive").as_u32();
    assert_eq!(
        (
            found.l_type,
            found.l_whence,
            found.l_start,
            found.l_len,
            found.l_pid.cast_unsigned()
        ),
        (1, 0, 100, 0, owner),
        "the write lock from byte 100 to the end, held by a"
    );
    let (ret, found) = lock(&mut kernel, b, fb, fcntl::F_GETLK, fcntl::F_WRLCK, 0, 100);
    assert_eq!((ret, u32::try_from(found.l_type)), (0, Ok(fcntl::F_UNLCK)));
    let (ret, found) = lock(&mut kernel, a, fa, fcntl::F_GETLK, fcntl::F_WRLCK, 0, 0);
    assert_eq!(
        (ret, u32::try_from(found.l_type)),
        (0, Ok(fcntl::F_UNLCK)),
        "a process's own lock is not in its way"
    );
}

#[test]
fn a_lock_needs_the_matching_access_and_a_valid_range() {
    let (mut kernel, a, _) = boot();
    let (read_only, _) = call(&mut kernel, a, &openat(PATH, open::O_RDONLY, 0));
    assert_eq!(
        set(&mut kernel, a, read_only, fcntl::F_WRLCK, 0, 0),
        errno(Errno::EBADF)
    );
    assert_eq!(set(&mut kernel, a, read_only, fcntl::F_RDLCK, 0, 0), 0);
    assert_eq!(
        set(&mut kernel, a, read_only, fcntl::F_RDLCK, -1, 0),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        set(&mut kernel, a, read_only, 9, 0, 0),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        set(&mut kernel, a, 99, fcntl::F_RDLCK, 0, 0),
        errno(Errno::EBADF)
    );
    // A negative length locks the bytes before the start.
    let fd = open_rw(&mut kernel, a);
    assert_eq!(set(&mut kernel, a, fd, fcntl::F_WRLCK, 10, -10), 0);
}

#[test]
fn setlkw_waits_for_an_unlock() {
    let (mut kernel, a, b) = boot();
    let (fa, fb) = (open_rw(&mut kernel, a), open_rw(&mut kernel, b));
    assert_eq!(set(&mut kernel, a, fa, fcntl::F_WRLCK, 0, 0), 0);
    let wait = frame(fb, fcntl::F_SETLKW, fcntl::F_WRLCK, 0, 1);
    assert_eq!(kernel.submit(b, Slot::Sync, wait), SysOutcome::Blocked);
    assert_eq!(finished(&mut kernel), []);
    // Unlocking other bytes wakes the waiter, which finds its byte still locked and waits on.
    assert_eq!(set(&mut kernel, a, fa, fcntl::F_UNLCK, 10, 0), 0);
    assert_eq!(finished(&mut kernel), []);
    assert_eq!(set(&mut kernel, a, fa, fcntl::F_UNLCK, 0, 0), 0);
    assert_eq!(finished(&mut kernel), [(b, 0)]);
    assert_eq!(
        set(&mut kernel, a, fa, fcntl::F_RDLCK, 0, 1),
        errno(Errno::EAGAIN),
        "b holds it now"
    );
}

#[test]
fn closing_any_descriptor_of_the_file_drops_the_processs_locks() {
    let (mut kernel, a, b) = boot();
    let (fa, fb) = (open_rw(&mut kernel, a), open_rw(&mut kernel, b));
    let other = open_rw(&mut kernel, a);
    assert_eq!(set(&mut kernel, a, fa, fcntl::F_WRLCK, 0, 0), 0);
    let wait = frame(fb, fcntl::F_SETLKW, fcntl::F_RDLCK, 0, 0);
    assert_eq!(kernel.submit(b, Slot::Sync, wait), SysOutcome::Blocked);
    let mut close = FrameBuilder::new(nr::CLOSE, 1);
    close.arg(0, other);
    assert_eq!(call(&mut kernel, a, &close).0, 0);
    assert_eq!(finished(&mut kernel), [(b, 0)]);
}

#[test]
fn a_processs_exit_drops_its_locks() {
    let (mut kernel, a, b) = boot();
    let (fa, fb) = (open_rw(&mut kernel, a), open_rw(&mut kernel, b));
    assert_eq!(set(&mut kernel, a, fa, fcntl::F_WRLCK, 0, 0), 0);
    let wait = frame(fb, fcntl::F_SETLKW, fcntl::F_WRLCK, 0, 0);
    assert_eq!(kernel.submit(b, Slot::Sync, wait), SysOutcome::Blocked);
    let mut exit = FrameBuilder::new(nr::EXIT_GROUP, 1);
    exit.arg(0, 0);
    let _ = kernel.submit(a, Slot::Sync, exit.build());
    assert_eq!(finished(&mut kernel), [(b, 0)]);
}

#[test]
fn a_cycle_of_waiters_is_refused_as_a_deadlock() {
    let (mut kernel, a, b) = boot();
    let (fa, fb) = (open_rw(&mut kernel, a), open_rw(&mut kernel, b));
    assert_eq!(set(&mut kernel, a, fa, fcntl::F_WRLCK, 0, 1), 0);
    assert_eq!(set(&mut kernel, b, fb, fcntl::F_WRLCK, 1, 1), 0);
    let wait = frame(fa, fcntl::F_SETLKW, fcntl::F_WRLCK, 1, 1);
    assert_eq!(kernel.submit(a, Slot::Sync, wait), SysOutcome::Blocked);
    let (ret, _) = lock(&mut kernel, b, fb, fcntl::F_SETLKW, fcntl::F_WRLCK, 0, 1);
    assert_eq!(ret, errno(Errno::EDEADLK));
    // b backs off; a gets the byte.
    assert_eq!(set(&mut kernel, b, fb, fcntl::F_UNLCK, 0, 0), 0);
    assert_eq!(finished(&mut kernel), [(a, 0)]);
}
