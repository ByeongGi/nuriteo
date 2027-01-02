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

const LOCK_SH: i64 = 1;
const LOCK_EX: i64 = 2;
const LOCK_NB: i64 = 4;
const LOCK_UN: i64 = 8;

fn flock(fd: i64, operation: i64) -> Vec<u8> {
    let mut frame = FrameBuilder::new(nr::FLOCK, 1);
    frame.arg(0, fd).arg(1, operation);
    frame.build()
}

fn flock_now(kernel: &mut Kernel, task: TaskId, fd: i64, operation: i64) -> i64 {
    match kernel.submit(task, Slot::Sync, flock(fd, operation)) {
        SysOutcome::Done(reply) => reply.ret,
        other => panic!("flock did not finish: {other:?}"),
    }
}

fn simple(kernel: &mut Kernel, task: TaskId, number: u32, args: &[i64]) -> i64 {
    let mut frame = FrameBuilder::new(number, 1);
    for (index, arg) in args.iter().enumerate() {
        frame.arg(index, *arg);
    }
    call(kernel, task, &frame).0
}

#[test]
fn flock_belongs_to_the_open_file_description_and_not_to_the_process() {
    let (mut kernel, a, b) = boot();
    let first = open_rw(&mut kernel, a);
    let same = simple(&mut kernel, a, nr::DUP, &[first]);
    let second = open_rw(&mut kernel, a);
    let theirs = open_rw(&mut kernel, b);
    assert_eq!(flock_now(&mut kernel, a, first, LOCK_EX), 0);
    assert_eq!(
        flock_now(&mut kernel, a, same, LOCK_EX | LOCK_NB),
        0,
        "one description"
    );
    // Another open of the same process is another description.
    assert_eq!(
        flock_now(&mut kernel, a, second, LOCK_SH | LOCK_NB),
        errno(Errno::EAGAIN)
    );
    assert_eq!(
        flock_now(&mut kernel, b, theirs, LOCK_EX | LOCK_NB),
        errno(Errno::EAGAIN)
    );
    // A record lock does not see it.
    assert_eq!(set(&mut kernel, b, theirs, fcntl::F_WRLCK, 0, 0), 0);
    assert_eq!(flock_now(&mut kernel, a, same, LOCK_SH), 0);
    assert_eq!(flock_now(&mut kernel, b, theirs, LOCK_SH | LOCK_NB), 0);
    assert_eq!(
        flock_now(&mut kernel, a, first, LOCK_EX | LOCK_NB),
        errno(Errno::EAGAIN)
    );
    assert_eq!(flock_now(&mut kernel, a, first, 3), errno(Errno::EINVAL));
    assert_eq!(flock_now(&mut kernel, a, 99, LOCK_SH), errno(Errno::EBADF));
}

#[test]
fn a_waiting_flock_gets_the_lock_when_the_last_descriptor_closes() {
    let (mut kernel, a, b) = boot();
    let first = open_rw(&mut kernel, a);
    let same = simple(&mut kernel, a, nr::DUP, &[first]);
    let theirs = open_rw(&mut kernel, b);
    assert_eq!(flock_now(&mut kernel, a, first, LOCK_EX), 0);
    assert_eq!(
        kernel.submit(b, Slot::Sync, flock(theirs, LOCK_EX)),
        SysOutcome::Blocked
    );
    assert_eq!(simple(&mut kernel, a, nr::CLOSE, &[first]), 0);
    assert_eq!(finished(&mut kernel), [], "the duplicate still holds it");
    assert_eq!(simple(&mut kernel, a, nr::CLOSE, &[same]), 0);
    assert_eq!(finished(&mut kernel), [(b, 0)]);
    // An unlock does the same for the next one.
    let again = open_rw(&mut kernel, a);
    assert_eq!(
        kernel.submit(a, Slot::Sync, flock(again, LOCK_SH)),
        SysOutcome::Blocked
    );
    assert_eq!(flock_now(&mut kernel, b, theirs, LOCK_UN), 0);
    assert_eq!(finished(&mut kernel), [(a, 0)]);
}

fn size(kernel: &mut Kernel, task: TaskId, fd: i64) -> i64 {
    simple(kernel, task, nr::LSEEK, &[fd, 0, i64::from(seek::SEEK_END)])
}

#[test]
fn fallocate_grows_a_file_and_makes_holes_and_zeros() {
    const KEEP_SIZE: i64 = 1;
    const PUNCH_HOLE: i64 = 2;
    const ZERO_RANGE: i64 = 0x10;
    let (mut kernel, a, _) = boot();
    let fd = open_rw(&mut kernel, a);
    assert_eq!(simple(&mut kernel, a, nr::FALLOCATE, &[fd, 0, 0, 5000]), 0);
    assert_eq!(size(&mut kernel, a, fd), 5000);
    assert_eq!(simple(&mut kernel, a, nr::FALLOCATE, &[fd, 0, 0, 100]), 0);
    assert_eq!(size(&mut kernel, a, fd), 5000, "never shorter");
    assert_eq!(
        simple(&mut kernel, a, nr::FALLOCATE, &[fd, KEEP_SIZE, 0, 9000]),
        0
    );
    assert_eq!(size(&mut kernel, a, fd), 5000);

    let mut write = FrameBuilder::new(nr::PWRITE64, 1);
    write
        .arg(0, fd)
        .input(1, b"abcdefgh")
        .arg(2, 8)
        .arg(3, 4996);
    assert_eq!(call(&mut kernel, a, &write).0, 8);
    let read = |kernel: &mut Kernel| {
        let mut read = FrameBuilder::new(nr::PREAD64, 1);
        read.arg(0, fd).output(1, 12).arg(2, 12).arg(3, 4996);
        let (count, bytes) = call(kernel, a, &read);
        (
            count,
            bytes[..usize::try_from(count).expect("a count")].to_vec(),
        )
    };
    // A hole in the last bytes and past the end: the size stays.
    let punch = [fd, PUNCH_HOLE | KEEP_SIZE, 4998, 100];
    assert_eq!(simple(&mut kernel, a, nr::FALLOCATE, &punch), 0);
    assert_eq!(read(&mut kernel), (8, b"ab\0\0\0\0\0\0".to_vec()));
    // Zeroing past the end grows the file.
    assert_eq!(
        simple(&mut kernel, a, nr::FALLOCATE, &[fd, ZERO_RANGE, 4996, 12]),
        0
    );
    assert_eq!(read(&mut kernel), (12, vec![0; 12]));

    assert_eq!(
        simple(&mut kernel, a, nr::FALLOCATE, &[fd, 0, 0, 0]),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        simple(&mut kernel, a, nr::FALLOCATE, &[fd, PUNCH_HOLE, 0, 10]),
        errno(Errno::EOPNOTSUPP),
        "a hole keeps the size"
    );
    for mode in [8, 0x20] {
        assert_eq!(
            simple(&mut kernel, a, nr::FALLOCATE, &[fd, mode, 0, 4096]),
            errno(Errno::EOPNOTSUPP),
            "what follows is not moved, as on a tmpfs"
        );
    }
    assert_eq!(
        simple(&mut kernel, a, nr::FALLOCATE, &[fd, 0, 0, 1 << 40]),
        errno(Errno::ENOSPC)
    );
    assert_eq!(
        simple(&mut kernel, a, nr::FALLOCATE, &[fd, 0, 1, i64::MAX]),
        errno(Errno::EFBIG)
    );
    let (reader, _) = call(&mut kernel, a, &openat(PATH, open::O_RDONLY, 0));
    assert_eq!(
        simple(&mut kernel, a, nr::FALLOCATE, &[reader, 0, 0, 10]),
        errno(Errno::EBADF)
    );
}

fn close(kernel: &mut Kernel, task: TaskId, fd: i64) {
    let mut frame = FrameBuilder::new(nr::CLOSE, 1);
    frame.arg(0, fd);
    assert_eq!(call(kernel, task, &frame).0, 0);
}

fn ofd(kernel: &mut Kernel, task: TaskId, fd: i64, kind: u32, start: i64, len: i64) -> i64 {
    lock(kernel, task, fd, fcntl::F_OFD_SETLK, kind, start, len).0
}

#[test]
fn a_lock_of_an_open_file_description_is_its_own_and_ends_with_it() {
    let (mut kernel, a, b) = boot();
    // Two descriptions in one process, and a second descriptor of the first.
    let (one, two) = (open_rw(&mut kernel, a), open_rw(&mut kernel, a));
    let mut dup = FrameBuilder::new(nr::DUP, 1);
    dup.arg(0, one);
    let copy = call(&mut kernel, a, &dup).0;
    assert!(copy >= 0);
    assert_eq!(ofd(&mut kernel, a, one, fcntl::F_WRLCK, 0, 10), 0);
    // The other description of the same process is another owner; a descriptor of the same
    // description is the owner, and so replaces the lock.
    assert_eq!(
        ofd(&mut kernel, a, two, fcntl::F_RDLCK, 5, 1),
        errno(Errno::EAGAIN)
    );
    assert_eq!(ofd(&mut kernel, a, copy, fcntl::F_RDLCK, 0, 10), 0);
    assert_eq!(ofd(&mut kernel, a, two, fcntl::F_RDLCK, 5, 1), 0);
    assert_eq!(
        ofd(&mut kernel, a, copy, fcntl::F_WRLCK, 0, 10),
        errno(Errno::EAGAIN)
    );
    assert_eq!(ofd(&mut kernel, a, two, fcntl::F_UNLCK, 0, 0), 0);
    assert_eq!(ofd(&mut kernel, a, copy, fcntl::F_WRLCK, 0, 10), 0);
    // The process's own record lock is another owner too, and another process's.
    assert_eq!(
        set(&mut kernel, a, two, fcntl::F_WRLCK, 0, 1),
        errno(Errno::EAGAIN),
        "the process that took it, through another description"
    );
    let fb = open_rw(&mut kernel, b);
    assert_eq!(
        set(&mut kernel, b, fb, fcntl::F_RDLCK, 9, 1),
        errno(Errno::EAGAIN)
    );
    // Asked what is in the way, a process is told a lock with no process: -1.
    let (ret, found) = lock(&mut kernel, b, fb, fcntl::F_GETLK, fcntl::F_WRLCK, 0, 0);
    assert_eq!(
        (ret, found.l_type, found.l_start, found.l_len, found.l_pid),
        (0, 1, 0, 10, -1)
    );
    let (ret, found) = lock(
        &mut kernel,
        a,
        copy,
        fcntl::F_OFD_GETLK,
        fcntl::F_WRLCK,
        0,
        0,
    );
    assert_eq!(
        (ret, u32::try_from(found.l_type)),
        (0, Ok(fcntl::F_UNLCK)),
        "its own"
    );
    // A field Linux wants clear.
    let mut bad = vec![0; Flock::SIZE];
    Flock {
        l_type: i16::try_from(fcntl::F_RDLCK).expect("a lock type"),
        l_whence: 0,
        l_start: 0,
        l_len: 1,
        l_pid: 7,
    }
    .encode(&mut bad);
    let mut wrong = FrameBuilder::new(nr::NURITEO_FCNTL_LOCK, 1);
    wrong
        .arg(0, one)
        .arg(1, i64::from(fcntl::F_OFD_SETLK))
        .input(2, &bad)
        .output(3, Flock::SIZE);
    assert_eq!(call(&mut kernel, a, &wrong).0, errno(Errno::EINVAL));

    // Closing another descriptor of the file drops the process's locks, and not this one;
    // closing one of the description's two leaves it; closing the last ends it.
    close(&mut kernel, a, two);
    assert_eq!(
        set(&mut kernel, b, fb, fcntl::F_RDLCK, 9, 1),
        errno(Errno::EAGAIN)
    );
    close(&mut kernel, a, one);
    assert_eq!(
        set(&mut kernel, b, fb, fcntl::F_RDLCK, 9, 1),
        errno(Errno::EAGAIN)
    );
    // A process waits for it, and is let in when the description closes.
    let waiting = frame(fb, fcntl::F_SETLKW, fcntl::F_WRLCK, 0, 10);
    assert!(matches!(
        kernel.submit(b, Slot::Sync, waiting),
        SysOutcome::Blocked
    ));
    close(&mut kernel, a, copy);
    assert_eq!(finished(&mut kernel), vec![(b, 0)]);
}

#[test]
fn a_pipe_and_a_socket_are_locked_as_a_file_is() {
    let (mut kernel, a, _) = boot();
    let mut pipe = FrameBuilder::new(nr::PIPE2, 1);
    pipe.output(0, 8).arg(1, 0);
    let (ret, out) = call(&mut kernel, a, &pipe);
    assert_eq!(ret, 0);
    let end = |at: usize| {
        i64::from(i32::from_le_bytes(
            out[at..at + 4].try_into().expect("four"),
        ))
    };
    let (reads, writes) = (end(0), end(4));
    // The two ends are two descriptions of one file.
    assert_eq!(flock_now(&mut kernel, a, reads, LOCK_EX), 0);
    assert_eq!(
        flock_now(&mut kernel, a, writes, LOCK_EX | LOCK_NB),
        errno(Errno::EAGAIN)
    );
    assert_eq!(simple(&mut kernel, a, nr::CLOSE, &[reads]), 0);
    assert_eq!(flock_now(&mut kernel, a, writes, LOCK_EX | LOCK_NB), 0);

    let one = simple(&mut kernel, a, nr::SOCKET, &[1, 1, 0]);
    let other = simple(&mut kernel, a, nr::SOCKET, &[1, 1, 0]);
    for fd in [one, other] {
        assert_eq!(flock_now(&mut kernel, a, fd, LOCK_EX | LOCK_NB), 0);
        assert_eq!(set(&mut kernel, a, fd, fcntl::F_WRLCK, 0, 0), 0);
    }
}
