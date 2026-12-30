//! What the kernel says of a thread that sleeps in its runner, and of a process whose id
//! another process has now.

#![cfg(feature = "kernel")]

mod common;

use common::{Session, call, errno, openat};
use system_core::abi::{Errno, FrameBuilder, Stat, nr, open, wait};
use system_core::wait::{Slot, SysOutcome};
use system_core::{Pid, ProcessImage, TaskId};

const MILLI: i64 = 1_000_000;

fn raw(session: &mut Session, task: TaskId, number: u32, args: &[i64]) -> i64 {
    let mut frame = FrameBuilder::new(number, 1);
    for (index, arg) in args.iter().enumerate() {
        frame.arg(index, *arg);
    }
    call(&mut session.kernel, task, &frame).0
}

/// Ends the process of `task`.
fn exit(session: &mut Session, task: TaskId) {
    let mut frame = FrameBuilder::new(nr::EXIT_GROUP, 1);
    frame.arg(0, 0);
    let ended = session.kernel.submit(task, Slot::Sync, frame.build());
    assert!(matches!(ended, SysOutcome::Exited));
}

/// The CPU time of the calling process in milliseconds.
fn cpu(session: &mut Session) -> i64 {
    const CLOCK_PROCESS_CPUTIME_ID: i64 = 2;
    let mut frame = FrameBuilder::new(nr::CLOCK_GETTIME, 1);
    frame.arg(0, CLOCK_PROCESS_CPUTIME_ID).output(1, 16);
    let (ret, out) = session.run(&frame);
    assert_eq!(ret, 0);
    let word = |at: usize| i64::from_le_bytes(out[at..at + 8].try_into().expect("eight"));
    word(0) * 1000 + word(8) / MILLI
}

fn state(session: &mut Session, task: TaskId) -> char {
    let path = format!("/proc/{}/stat", task.as_u32());
    let stat = String::from_utf8(session.read_file(&path).expect("stat")).expect("utf8");
    let (_, rest) = stat.rsplit_once(") ").expect("a name");
    rest.chars().next().expect("a state")
}

#[test]
fn a_thread_that_sleeps_in_its_runner_is_asleep_and_uses_no_cpu() {
    let mut session = Session::new();
    let sleeper = session.task;
    let watcher = session
        .kernel
        .create_process(Pid::INIT, ProcessImage::default())
        .expect("init exists");
    session.advance(20 * MILLI);
    let before = cpu(&mut session);
    assert_eq!(raw(&mut session, sleeper, nr::NURITEO_ASLEEP, &[1]), 0);
    session.advance(500 * MILLI);
    session.task = watcher;
    assert_eq!(state(&mut session, sleeper), 'S');
    session.task = sleeper;
    assert_eq!(raw(&mut session, sleeper, nr::NURITEO_ASLEEP, &[0]), 0);
    assert_eq!(cpu(&mut session), before);
    session.advance(30 * MILLI);
    assert_eq!(cpu(&mut session), before + 30);
    session.task = watcher;
    assert_eq!(state(&mut session, sleeper), 'R');
}

#[test]
fn a_thread_is_known_by_its_id_while_it_is_there() {
    let mut session = Session::new();
    let task = session.task;
    let id = raw(&mut session, task, nr::NURITEO_TASK, &[0]);
    assert_eq!(id, i64::from(task.as_u32()));
    let child = raw(&mut session, task, nr::NURITEO_FORK, &[0]);
    assert_eq!(raw(&mut session, task, nr::NURITEO_TASK, &[child]), 1);
    let gone = TaskId::main(Pid::from_raw(u32::try_from(child).expect("a pid")));
    exit(&mut session, gone);
    assert_eq!(raw(&mut session, task, nr::NURITEO_TASK, &[child]), 0);
    let bad = errno(Errno::EINVAL);
    assert_eq!(raw(&mut session, task, nr::NURITEO_TASK, &[-1]), bad);
}

#[test]
fn waiting_on_a_pidfd_that_does_not_block_is_an_error() {
    let mut session = Session::new();
    let task = session.task;
    let child = raw(&mut session, task, nr::NURITEO_FORK, &[0]);
    let nonblock = i64::from(open::O_NONBLOCK);
    let fd = raw(&mut session, task, nr::PIDFD_OPEN, &[child, nonblock]);
    assert!(fd >= 0, "{fd}");
    let (by, exited) = (i64::from(wait::P_PIDFD), i64::from(wait::WEXITED));
    let again = errno(Errno::EAGAIN);
    assert_eq!(
        raw(&mut session, task, nr::WAITID, &[by, fd, 0, exited, 0]),
        again
    );
}

#[test]
fn a_directory_of_proc_is_not_the_next_process_with_the_id() {
    let mut session = Session::new();
    let root = session
        .kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true)
        .expect("init exists");
    session.task = root;
    let inode = |session: &mut Session, fd: i64| {
        let mut frame = FrameBuilder::new(nr::FSTAT, 1);
        frame.arg(0, fd).output(1, Stat::SIZE);
        let (ret, out) = session.run(&frame);
        assert_eq!(ret, 0);
        u64::from_le_bytes(out[8..16].try_into().expect("eight"))
    };
    let child = raw(&mut session, root, nr::NURITEO_FORK, &[0]);
    let path = format!("/proc/{child}");
    let old = session.open(&path, open::O_DIRECTORY);
    let first = inode(&mut session, old);

    let gone = TaskId::main(Pid::from_raw(u32::try_from(child).expect("a pid")));
    exit(&mut session, gone);
    let mut wait4 = FrameBuilder::new(nr::WAIT4, 1);
    wait4.arg(0, child).arg(2, 0);
    assert_eq!(session.ret(&wait4), child);
    session.write_file(
        "/proc/sys/kernel/ns_last_pid",
        (child - 1).to_string().as_bytes(),
    );
    assert_eq!(raw(&mut session, root, nr::NURITEO_FORK, &[0]), child);

    let new = session.open(&path, open::O_DIRECTORY);
    let second = inode(&mut session, new);
    assert_ne!(first, second);
    // Programs keep it in an `int`.
    assert_ne!(first.to_le_bytes()[..4], second.to_le_bytes()[..4]);
    let gone = errno(Errno::ESRCH);
    assert_eq!(
        raw(&mut session, root, nr::PIDFD_SEND_SIGNAL, &[old, 0, 0, 0]),
        gone
    );
    assert_eq!(
        raw(&mut session, root, nr::PIDFD_SEND_SIGNAL, &[new, 0, 0, 0]),
        0
    );
    let mut stat = openat("stat", open::O_RDONLY, 0);
    stat.arg(0, old);
    assert_eq!(session.ret(&stat), errno(Errno::ENOENT));
}

#[test]
fn kcmp_tells_whether_two_descriptors_are_one_open_file() {
    const KCMP_FILE: i64 = 0;
    const KCMP_VM: i64 = 1;
    let mut session = Session::new();
    let task = session.task;
    let me = i64::from(task.as_u32());
    let other = session
        .kernel
        .create_process(Pid::INIT, ProcessImage::default())
        .expect("init exists");
    let them = i64::from(other.as_u32());
    let one = session.open("/dev/null", open::O_RDONLY);
    let two = session.open("/dev/null", open::O_RDONLY);
    let copy = raw(&mut session, task, nr::DUP, &[one]);

    let mut kcmp = |args: [i64; 5]| raw(&mut session, task, nr::KCMP, &args);
    assert_eq!(kcmp([me, me, KCMP_FILE, one, copy]), 0);
    let order = kcmp([me, me, KCMP_FILE, one, two]);
    assert!(order == 1 || order == 2, "{order}");
    assert_eq!(kcmp([me, me, KCMP_FILE, two, one]), 3 - order);
    assert_eq!(kcmp([me, me, KCMP_VM, 0, 0]), 0);
    assert_ne!(kcmp([me, them, KCMP_VM, 0, 0]), 0);
    assert_eq!(kcmp([me, me, KCMP_FILE, one, 99]), errno(Errno::EBADF));
    assert_eq!(kcmp([me, me, 99, 0, 0]), errno(Errno::EINVAL));
    assert_eq!(kcmp([me, 9999, KCMP_VM, 0, 0]), errno(Errno::ESRCH));
}
