//! What the kernel says of a thread that sleeps in its runner, and of a process whose id
//! another process has now.

#![cfg(feature = "kernel")]

mod common;

use common::{Session, call, errno, openat};
use system_core::abi::{Errno, FrameBuilder, Stat, nr, open, rlimit, wait};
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
    let child = raw(&mut session, task, nr::NURITEO_FORK, &[0, 0, 17]);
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
    let child = raw(&mut session, task, nr::NURITEO_FORK, &[0, 0, 17]);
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
    let child = raw(&mut session, root, nr::NURITEO_FORK, &[0, 0, 17]);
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
    assert_eq!(
        raw(&mut session, root, nr::NURITEO_FORK, &[0, 0, 17]),
        child
    );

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

#[test]
fn locked_memory_is_counted_and_limited_for_one_who_may_not_lock_all() {
    let mut session = Session::new();
    let task = session.task;
    let locked = |session: &mut Session| {
        let status = session.read_file("/proc/self/status").expect("status");
        let status = String::from_utf8(status).expect("utf8");
        let line = status.lines().find(|line| line.starts_with("VmLck:"));
        line.expect("VmLck")
            .split_whitespace()
            .nth(1)
            .map(str::to_owned)
    };
    let lock = |session: &mut Session, args: &[i64]| raw(session, task, nr::NURITEO_LOCKED, args);
    assert_eq!(lock(&mut session, &[8 << 20, 1]), 0);
    assert_eq!(locked(&mut session).as_deref(), Some("8192"));
    let over = lock(&mut session, &[(8 << 20) + 4096, 1]);
    assert_eq!(over, errno(Errno::ENOMEM));
    assert_eq!(lock(&mut session, &[4096, 0]), 0);
    assert_eq!(locked(&mut session).as_deref(), Some("4"));

    let mut limit = FrameBuilder::new(nr::SETRLIMIT, 1);
    limit
        .arg(0, i64::from(rlimit::RLIMIT_MEMLOCK))
        .input(1, &[0; 16]);
    assert_eq!(session.ret(&limit), 0);
    assert_eq!(lock(&mut session, &[4096, 1]), errno(Errno::EPERM));
    let root = session
        .kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true)
        .expect("init exists");
    let all = raw(&mut session, root, nr::NURITEO_LOCKED, &[1 << 30, 1]);
    assert_eq!(all, 0);
}

#[test]
fn the_most_a_process_had_mapped_is_kept_and_passed_to_who_waits_for_it() {
    const RUSAGE_CHILDREN: i64 = -1;
    let mut session = Session::new();
    let parent = session.task;
    let maxrss = |session: &mut Session, who: i64| {
        let mut frame = FrameBuilder::new(nr::GETRUSAGE, 1);
        frame.arg(0, who).output(1, 144);
        let (ret, out) = session.run(&frame);
        assert_eq!(ret, 0);
        i64::from_le_bytes(out[32..40].try_into().expect("eight"))
    };
    let child = raw(&mut session, parent, nr::NURITEO_FORK, &[0, 0, 17]);
    let child = TaskId::main(Pid::from_raw(u32::try_from(child).expect("a pid")));
    for resident in [300 << 20, 1 << 20] {
        let told = raw(
            &mut session,
            child,
            nr::NURITEO_MEMORY,
            &[400 << 20, resident],
        );
        assert_eq!(told, 0);
    }
    session.task = child;
    assert_eq!(maxrss(&mut session, 0), 300 << 10);
    session.task = parent;
    exit(&mut session, child);
    assert_eq!(maxrss(&mut session, RUSAGE_CHILDREN), 0, "not waited for");
    let mut reap = FrameBuilder::new(nr::WAIT4, 1);
    reap.arg(0, -1).arg(2, 0);
    assert_eq!(session.ret(&reap), i64::from(child.as_u32()));
    assert_eq!(maxrss(&mut session, RUSAGE_CHILDREN), 300 << 10);
}

#[test]
fn the_robust_list_of_another_is_for_who_may_look_into_it() {
    let mut session = Session::new();
    let user = session.task;
    let mut list = |task: TaskId, pid: i64| {
        let mut frame = FrameBuilder::new(nr::GET_ROBUST_LIST, 1);
        frame.arg(0, pid).output(1, 8).output(2, 8);
        let (ret, out) = call(&mut session.kernel, task, &frame);
        if ret == 0 {
            assert_eq!(out[8..16], 24i64.to_le_bytes());
            i64::from_le_bytes(out[..8].try_into().expect("eight"))
        } else {
            ret
        }
    };
    assert_eq!(list(user, 0), 0);
    assert_eq!(list(user, 1), errno(Errno::EPERM));
    assert_eq!(list(user, 9999), errno(Errno::ESRCH));
    assert_eq!(
        raw(&mut session, user, nr::SET_ROBUST_LIST, &[0x1000, 8]),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        raw(&mut session, user, nr::SET_ROBUST_LIST, &[0x1000, 24]),
        0
    );
    let root = session
        .kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true)
        .expect("init exists");
    let mut frame = FrameBuilder::new(nr::GET_ROBUST_LIST, 1);
    frame
        .arg(0, i64::from(user.as_u32()))
        .output(1, 8)
        .output(2, 8);
    let (ret, out) = call(&mut session.kernel, root, &frame);
    assert_eq!((ret, &out[..8]), (0, &0x1000i64.to_le_bytes()[..]));
}
