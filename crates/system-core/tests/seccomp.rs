//! seccomp: the modes a thread puts its own calls under, and what the kernel answers the runner
//! that brings it each call.

#![cfg(feature = "kernel")]

mod common;

use common::{boot_first, call, catch, errno};
use system_core::abi::{Errno, FrameBuilder, Siginfo, nr, signal};
use system_core::wait::Slot;
use system_core::{Kernel, Pid, ProcessImage, TaskId};

const SET_MODE_STRICT: i64 = 0;
const SET_MODE_FILTER: i64 = 1;
const GET_ACTION_AVAIL: i64 = 2;
const FLAG_TSYNC: i64 = 1;
const PR_GET_SECCOMP: i64 = 21;
const PR_SET_SECCOMP: i64 = 22;
const PR_SET_NO_NEW_PRIVS: i64 = 38;

const KILL_PROCESS: u32 = 0x8000_0000;
const KILL_THREAD: u32 = 0;
const TRAP: u32 = 0x0003_0000;
const ERRNO: u32 = 0x0005_0000;
const USER_NOTIF: u32 = 0x7fc0_0000;
const TRACE: u32 = 0x7ff0_0000;
const LOG: u32 = 0x7ffc_0000;
const ALLOW: u32 = 0x7fff_0000;

const LD_ABS: u16 = 0x20;
const JEQ: u16 = 0x15;
const RET_K: u16 = 0x06;
const ARCH: u32 = 0xc000_00f3;
const WNOHANG: i64 = 1;

fn program(insns: &[(u16, u8, u8, u32)]) -> Vec<u8> {
    let mut bytes = Vec::new();
    for (code, jt, jf, k) in insns {
        bytes.extend_from_slice(&code.to_le_bytes());
        bytes.extend_from_slice(&[*jt, *jf]);
        bytes.extend_from_slice(&k.to_le_bytes());
    }
    bytes
}

/// A filter that answers `verdict` for call `number` and lets every other call through.
fn on_call(number: u32, verdict: u32) -> Vec<u8> {
    program(&[
        (LD_ABS, 0, 0, 0),
        (JEQ, 0, 1, number),
        (RET_K, 0, 0, verdict),
        (RET_K, 0, 0, ALLOW),
    ])
}

fn seccomp(kernel: &mut Kernel, task: TaskId, operation: i64, flags: i64, args: &[u8]) -> i64 {
    let mut frame = FrameBuilder::new(nr::SECCOMP, 1);
    frame
        .arg(0, operation)
        .arg(1, flags)
        .input(2, args)
        .arg(3, common::len(args.len()));
    call(kernel, task, &frame).0
}

fn prctl(kernel: &mut Kernel, task: TaskId, option: i64, arg: i64) -> i64 {
    let mut frame = FrameBuilder::new(nr::PRCTL, 1);
    frame.arg(0, option).arg(1, arg);
    call(kernel, task, &frame).0
}

fn install(kernel: &mut Kernel, task: TaskId, filter: &[u8]) {
    assert_eq!(seccomp(kernel, task, SET_MODE_FILTER, 0, filter), 0);
}

/// The `struct seccomp_data` of call `number` made at `ip`.
fn data(number: u32, ip: u64) -> Vec<u8> {
    let mut data = vec![0; 64];
    data[..4].copy_from_slice(&number.to_le_bytes());
    data[4..8].copy_from_slice(&ARCH.to_le_bytes());
    data[8..16].copy_from_slice(&ip.to_le_bytes());
    data
}

/// What the kernel answers the runner that is about to make call `number`.
fn asks(kernel: &mut Kernel, task: TaskId, number: u32) -> i64 {
    let data = data(number, 0x1_0000_2000);
    let mut frame = FrameBuilder::new(nr::NURITEO_SECCOMP, 1);
    frame.input(0, &data).arg(1, 64);
    call(kernel, task, &frame).0
}

/// Asks about a call whose answer ends the caller: no answer comes back.
fn asks_and_ends(kernel: &mut Kernel, task: TaskId, number: u32) {
    let data = data(number, 0);
    let mut frame = FrameBuilder::new(nr::NURITEO_SECCOMP, 1);
    frame.input(0, &data).arg(1, 64);
    let _ = kernel.submit(task, Slot::Sync, frame.build());
}

/// A user's process with `no_new_privs` set, and its parent.
fn boot() -> (Kernel, TaskId, TaskId) {
    let (mut kernel, parent) = boot_first();
    let pid = kernel.pid_of(parent).expect("alive");
    let child = kernel
        .create_process(pid, ProcessImage::default())
        .expect("a child");
    assert_eq!(prctl(&mut kernel, child, PR_SET_NO_NEW_PRIVS, 1), 0);
    (kernel, parent, child)
}

/// How `child` ended, as its parent's `wait4` reports it; `None` while it lives.
fn ended(kernel: &mut Kernel, parent: TaskId, child: TaskId) -> Option<u32> {
    let mut frame = FrameBuilder::new(nr::WAIT4, 1);
    frame
        .arg(0, i64::from(child.as_u32()))
        .output(1, 4)
        .arg(2, WNOHANG);
    let (ret, out) = call(kernel, parent, &frame);
    (ret > 0).then(|| u32::from_le_bytes(out[..4].try_into().expect("four bytes")))
}

fn status_line(kernel: &mut Kernel, task: TaskId, key: &str) -> String {
    let path = format!("/proc/{}/status", task.as_u32());
    let open = common::openat(&path, 0, 0);
    let fd = call(kernel, task, &open).0;
    assert!(fd >= 0, "open {path}");
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, fd).output(1, 4096).arg(2, 4096);
    let (count, out) = call(kernel, task, &read);
    let mut close = FrameBuilder::new(nr::CLOSE, 1);
    close.arg(0, fd);
    call(kernel, task, &close);
    let text =
        String::from_utf8(out[..usize::try_from(count).expect("read")].to_vec()).expect("utf8");
    let line = text
        .lines()
        .find(|line| line.starts_with(&format!("{key}:")))
        .expect("the key");
    line.split_once(':').expect("a colon").1.trim().to_owned()
}

#[test]
fn a_filter_needs_no_new_privs_and_a_program_linux_would_take() {
    let (mut kernel, parent) = boot_first();
    let pid = kernel.pid_of(parent).expect("alive");
    let user = kernel
        .create_process(pid, ProcessImage::default())
        .expect("a child");
    let allow = program(&[(RET_K, 0, 0, ALLOW)]);
    assert_eq!(
        seccomp(&mut kernel, user, SET_MODE_FILTER, 0, &allow),
        errno(Errno::EACCES),
        "a filter could change what a set-user-ID program does"
    );
    let root = kernel
        .create_process_as(pid, ProcessImage::default(), true)
        .expect("a child");
    assert_eq!(seccomp(&mut kernel, root, SET_MODE_FILTER, 0, &allow), 0);

    assert_eq!(prctl(&mut kernel, user, PR_SET_NO_NEW_PRIVS, 1), 0);
    let refused = [
        (SET_MODE_FILTER, 0, &[][..]),
        (SET_MODE_FILTER, 0, &allow[..7]),
        // A listener, and a flag no kernel has.
        (SET_MODE_FILTER, 8, &allow[..]),
        (SET_MODE_FILTER, 1 << 20, &allow[..]),
        (SET_MODE_STRICT, 1, &[][..]),
        (SET_MODE_STRICT, 0, &allow[..]),
        (GET_ACTION_AVAIL, 1, &ALLOW.to_le_bytes()[..]),
        (9, 0, &[][..]),
    ];
    for (operation, flags, args) in refused {
        assert_eq!(
            seccomp(&mut kernel, user, operation, flags, args),
            errno(Errno::EINVAL),
            "{operation} {flags} {args:?}"
        );
    }
    // No return at the end, and an instruction of packet filters.
    for bad in [
        program(&[(LD_ABS, 0, 0, 0)]),
        program(&[(0x28, 0, 0, 0), (RET_K, 0, 0, ALLOW)]),
    ] {
        assert_eq!(
            seccomp(&mut kernel, user, SET_MODE_FILTER, 0, &bad),
            errno(Errno::EINVAL)
        );
    }
    assert_eq!(prctl(&mut kernel, user, PR_GET_SECCOMP, 0), 0);
    assert_eq!(status_line(&mut kernel, user, "Seccomp"), "0");

    for known in [KILL_PROCESS, KILL_THREAD, TRAP, ERRNO, TRACE, LOG, ALLOW] {
        let action = known.to_le_bytes();
        assert_eq!(seccomp(&mut kernel, user, GET_ACTION_AVAIL, 0, &action), 0);
    }
    for unknown in [USER_NOTIF, 0x1234_0000] {
        let action = unknown.to_le_bytes();
        assert_eq!(
            seccomp(&mut kernel, user, GET_ACTION_AVAIL, 0, &action),
            errno(Errno::EOPNOTSUPP)
        );
    }
}

#[test]
fn a_filter_answers_for_each_call_and_the_most_severe_answer_holds() {
    let (mut kernel, _, task) = boot();
    assert_eq!(i64::from(ALLOW), asks(&mut kernel, task, nr::GETPID));

    install(&mut kernel, task, &on_call(nr::GETPID, ERRNO | 13));
    install(&mut kernel, task, &on_call(nr::GETUID, ERRNO | 0xffff));
    install(&mut kernel, task, &on_call(nr::GETGID, LOG));
    install(&mut kernel, task, &on_call(nr::GETPPID, TRACE));
    install(&mut kernel, task, &on_call(nr::GETTID, USER_NOTIF));
    assert_eq!(prctl(&mut kernel, task, PR_GET_SECCOMP, 0), 2);
    assert_eq!(status_line(&mut kernel, task, "Seccomp"), "2");
    assert_eq!(status_line(&mut kernel, task, "Seccomp_filters"), "5");

    assert_eq!(asks(&mut kernel, task, nr::GETPID), i64::from(ERRNO | 13));
    assert_eq!(
        asks(&mut kernel, task, nr::GETUID),
        i64::from(ERRNO | 4095),
        "no errno is larger"
    );
    assert_eq!(asks(&mut kernel, task, nr::GETGID), i64::from(ALLOW));
    let no_tracer = i64::from(ERRNO | 38);
    assert_eq!(asks(&mut kernel, task, nr::GETPPID), no_tracer);
    assert_eq!(asks(&mut kernel, task, nr::GETTID), no_tracer);
    assert_eq!(asks(&mut kernel, task, nr::READ), i64::from(ALLOW));

    // A later filter cannot give back what an earlier one took.
    install(&mut kernel, task, &program(&[(RET_K, 0, 0, ALLOW)]));
    assert_eq!(asks(&mut kernel, task, nr::GETPID), i64::from(ERRNO | 13));
    // And it can take more.
    install(&mut kernel, task, &on_call(nr::GETPID, ERRNO | 1));
    assert_eq!(asks(&mut kernel, task, nr::GETPID), i64::from(ERRNO | 1));

    // The filter is asked with the wrong size of data by nothing but a broken runner.
    let mut short = FrameBuilder::new(nr::NURITEO_SECCOMP, 1);
    short.input(0, &[0; 32]).arg(1, 32);
    assert_eq!(call(&mut kernel, task, &short).0, errno(Errno::EINVAL));
}

#[test]
fn a_trap_is_sigsys_that_tells_of_the_call() {
    let (mut kernel, _, task) = boot();
    catch(
        &mut kernel,
        task,
        signal::SIGSYS,
        u64::from(signal::SA_SIGINFO),
    );
    install(&mut kernel, task, &on_call(nr::GETPID, TRAP | 7));
    assert_eq!(asks(&mut kernel, task, nr::GETPID), i64::from(TRAP));
    let mut take = FrameBuilder::new(nr::NURITEO_SIGTAKE, 1);
    take.output(0, 160);
    let (taken, out) = call(&mut kernel, task, &take);
    assert_eq!(taken, i64::from(signal::SIGSYS));
    let info = Siginfo::decode(&out[160 - Siginfo::SIZE..]);
    assert_eq!((info.si_signo, info.si_code, info.si_errno), (31, 1, 7));
    // si_call_addr, si_syscall and si_arch.
    assert_eq!(
        (info.si_pid.cast_unsigned(), info.si_uid),
        (0x0000_2000, 1),
        "the two halves of the address"
    );
    assert_eq!(info.si_status.cast_unsigned(), nr::GETPID);
    assert_eq!(info.si_value_high.cast_unsigned(), ARCH);
}

#[test]
fn a_trap_nobody_handles_and_the_verdicts_that_kill_end_the_process_by_sigsys() {
    for verdict in [TRAP, KILL_PROCESS, KILL_THREAD, 0x1234_0000] {
        let (mut kernel, parent, task) = boot();
        // A thread that blocks SIGSYS does not get past a trap either.
        let mut block = FrameBuilder::new(nr::RT_SIGPROCMASK, 1);
        block
            .arg(0, i64::from(signal::SIG_BLOCK))
            .input(1, &(1u64 << (signal::SIGSYS - 1)).to_le_bytes())
            .arg(3, 8);
        assert_eq!(call(&mut kernel, task, &block).0, 0);
        install(&mut kernel, task, &on_call(nr::GETPID, verdict));
        assert_eq!(ended(&mut kernel, parent, task), None);
        asks_and_ends(&mut kernel, task, nr::GETPID);
        let status = ended(&mut kernel, parent, task).expect("it ended");
        assert_eq!(status & 0x7f, signal::SIGSYS, "{verdict:#x}: {status:#x}");
    }
}

#[test]
fn killing_a_thread_leaves_the_others() {
    let (mut kernel, parent, main) = boot();
    install(&mut kernel, main, &on_call(nr::GETPID, KILL_THREAD));
    let second = kernel.create_thread(main).expect("a thread");
    asks_and_ends(&mut kernel, second, nr::GETPID);
    assert_eq!(kernel.pid_of(second), None);
    assert!(kernel.pid_of(main).is_some());
    assert_eq!(ended(&mut kernel, parent, main), None);
    assert_eq!(asks(&mut kernel, main, nr::READ), i64::from(ALLOW));

    // Killing the process takes them all.
    let (mut kernel, parent, main) = boot();
    install(&mut kernel, main, &on_call(nr::GETPID, KILL_PROCESS));
    let second = kernel.create_thread(main).expect("a thread");
    asks_and_ends(&mut kernel, second, nr::GETPID);
    let status = ended(&mut kernel, parent, main).expect("it ended");
    assert_eq!(status & 0x7f, signal::SIGSYS);
}

#[test]
fn what_a_thread_starts_inherits_its_filters() {
    let (mut kernel, _, task) = boot();
    install(&mut kernel, task, &on_call(nr::GETPID, ERRNO | 13));
    let thread = kernel.create_thread(task).expect("a thread");
    assert_eq!(asks(&mut kernel, thread, nr::GETPID), i64::from(ERRNO | 13));

    let mut fork = FrameBuilder::new(nr::NURITEO_FORK, 1);
    fork.arg(0, 0).arg(2, 17);
    let child = call(&mut kernel, task, &fork).0;
    assert!(child > 0, "fork: {child}");
    let child = TaskId::from_raw(u32::try_from(child).expect("a pid"));
    assert_eq!(asks(&mut kernel, child, nr::GETPID), i64::from(ERRNO | 13));
    assert_eq!(prctl(&mut kernel, child, PR_GET_SECCOMP, 0), 2);

    // What the thread adds after is its own.
    install(&mut kernel, thread, &on_call(nr::GETUID, ERRNO | 1));
    assert_eq!(asks(&mut kernel, task, nr::GETUID), i64::from(ALLOW));
    assert_eq!(asks(&mut kernel, child, nr::GETUID), i64::from(ALLOW));
}

#[test]
fn tsync_gives_every_thread_the_callers_filters_or_names_the_one_apart() {
    let (mut kernel, _, main) = boot();
    let second = kernel.create_thread(main).expect("a thread");
    let third = kernel.create_thread(main).expect("a thread");
    let deny = on_call(nr::GETPID, ERRNO | 13);
    assert_eq!(
        seccomp(&mut kernel, main, SET_MODE_FILTER, FLAG_TSYNC, &deny),
        0
    );
    for thread in [main, second, third] {
        assert_eq!(asks(&mut kernel, thread, nr::GETPID), i64::from(ERRNO | 13));
    }
    // A thread with a filter the caller lacks is apart: nothing changes, and it is named.
    install(&mut kernel, third, &on_call(nr::GETUID, ERRNO | 1));
    let more = on_call(nr::GETGID, ERRNO | 2);
    assert_eq!(
        seccomp(&mut kernel, main, SET_MODE_FILTER, FLAG_TSYNC, &more),
        i64::from(third.as_u32())
    );
    assert_eq!(asks(&mut kernel, main, nr::GETGID), i64::from(ALLOW));
    assert_eq!(asks(&mut kernel, second, nr::GETGID), i64::from(ALLOW));
    // From the thread that has them all, it reaches the others.
    assert_eq!(
        seccomp(&mut kernel, third, SET_MODE_FILTER, FLAG_TSYNC, &more),
        0
    );
    for thread in [main, second, third] {
        assert_eq!(asks(&mut kernel, thread, nr::GETGID), i64::from(ERRNO | 2));
        assert_eq!(asks(&mut kernel, thread, nr::GETUID), i64::from(ERRNO | 1));
    }
}

#[test]
fn tsync_has_every_thread_gain_no_privilege_when_the_caller_does_not() {
    const SET_NO_NEW_PRIVS: i64 = 38;
    const GET_NO_NEW_PRIVS: i64 = 39;
    let (mut kernel, _) = boot_first();
    let main = kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), false)
        .expect("init exists");
    let other = kernel.create_thread(main).expect("a thread");
    assert_eq!(prctl(&mut kernel, other, SET_NO_NEW_PRIVS, 1), 0);
    assert_eq!(prctl(&mut kernel, main, GET_NO_NEW_PRIVS, 0), 0);
    let filter = on_call(nr::GETGID, ERRNO | 2);
    install(&mut kernel, other, &filter);
    assert_eq!(prctl(&mut kernel, main, GET_NO_NEW_PRIVS, 0), 0);
    assert_eq!(
        seccomp(&mut kernel, other, SET_MODE_FILTER, FLAG_TSYNC, &filter),
        0
    );
    assert_eq!(prctl(&mut kernel, main, GET_NO_NEW_PRIVS, 0), 1);
}

#[test]
fn strict_mode_lets_four_calls_through_and_kills_for_the_rest() {
    let (mut kernel, parent, task) = boot();
    assert_eq!(
        prctl(&mut kernel, task, PR_SET_SECCOMP, 3),
        errno(Errno::EINVAL)
    );
    assert_eq!(prctl(&mut kernel, task, PR_SET_SECCOMP, 1), 0);
    assert_eq!(prctl(&mut kernel, task, PR_GET_SECCOMP, 0), 1);
    assert_eq!(status_line(&mut kernel, task, "Seccomp"), "1");
    assert_eq!(seccomp(&mut kernel, task, SET_MODE_STRICT, 0, &[]), 0);
    let allow = program(&[(RET_K, 0, 0, ALLOW)]);
    assert_eq!(
        seccomp(&mut kernel, task, SET_MODE_FILTER, 0, &allow),
        errno(Errno::EINVAL),
        "strict mode is not left"
    );
    for allowed in [nr::READ, nr::WRITE, nr::EXIT, nr::RT_SIGRETURN] {
        assert_eq!(asks(&mut kernel, task, allowed), i64::from(ALLOW));
    }
    asks_and_ends(&mut kernel, task, nr::GETPID);
    let status = ended(&mut kernel, parent, task).expect("it ended");
    assert_eq!(status & 0x7f, signal::SIGKILL);

    // A thread with filters cannot go to strict mode.
    let (mut kernel, _, task) = boot();
    install(&mut kernel, task, &allow);
    assert_eq!(
        seccomp(&mut kernel, task, SET_MODE_STRICT, 0, &[]),
        errno(Errno::EINVAL)
    );
}
