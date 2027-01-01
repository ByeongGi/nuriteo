//! `sigqueue`: signals that carry a value, and who may send a `siginfo` of its own making.

#![cfg(feature = "kernel")]

mod common;

use common::{call, errno};
use system_core::abi::{Errno, FrameBuilder, Rlimit, Siginfo, Timespec, nr, signal};
use system_core::{Kernel, Pid, ProcessImage, TaskId};

const SI_QUEUE: i32 = -1;
const SI_TKILL: i32 = -6;
const SIGRTMIN: u32 = 34;
const RLIMIT_SIGPENDING: i64 = 11;

fn bit(signal: u32) -> u64 {
    1 << (signal - 1)
}

fn block(kernel: &mut Kernel, task: TaskId, mask: u64) {
    let mut frame = FrameBuilder::new(nr::RT_SIGPROCMASK, 1);
    frame
        .arg(0, i64::from(signal::SIG_BLOCK))
        .input(1, &mask.to_le_bytes())
        .arg(3, 8);
    assert_eq!(call(kernel, task, &frame).0, 0);
}

fn pid_of(task: TaskId) -> i64 {
    i64::from(task.as_u32())
}

/// What `sigqueue` sends: the sender, and `value` where `si_value` lies.
fn queued(sender: TaskId, code: i32, value: u64) -> Vec<u8> {
    let mut bytes = vec![0; Siginfo::SIZE];
    Siginfo {
        si_code: code,
        si_pid: i32::try_from(sender.as_u32()).expect("a pid"),
        si_uid: 1000,
        si_status: (value & 0xffff_ffff) as u32 as i32,
        si_value_high: (value >> 32) as u32 as i32,
        ..Siginfo::default()
    }
    .encode(&mut bytes);
    bytes
}

fn queue(kernel: &mut Kernel, from: TaskId, to: TaskId, sig: u32, code: i32, value: u64) -> i64 {
    let mut frame = FrameBuilder::new(nr::RT_SIGQUEUEINFO, 1);
    frame
        .arg(0, pid_of(to))
        .arg(1, i64::from(sig))
        .input(2, &queued(from, code, value));
    call(kernel, from, &frame).0
}

/// Takes a pending `signal` of `task` without waiting: the code and the value it carries.
fn take(kernel: &mut Kernel, task: TaskId, signal: u32) -> Option<(i32, i32, u64)> {
    let mut zero = vec![0; Timespec::SIZE];
    Timespec::default().encode(&mut zero);
    let mut frame = FrameBuilder::new(nr::RT_SIGTIMEDWAIT, 1);
    frame
        .input(0, &bit(signal).to_le_bytes())
        .output(1, Siginfo::SIZE)
        .input(2, &zero)
        .arg(3, 8);
    let (ret, out) = call(kernel, task, &frame);
    if ret == errno(Errno::EAGAIN) {
        return None;
    }
    assert_eq!(ret, i64::from(signal));
    let info = Siginfo::decode(&out);
    assert_eq!(info.si_signo.cast_unsigned(), signal);
    let value = u64::from(info.si_status.cast_unsigned())
        | (u64::from(info.si_value_high.cast_unsigned()) << 32);
    Some((info.si_code, info.si_pid, value))
}

fn boot() -> (Kernel, TaskId, TaskId) {
    let (mut kernel, one) = common::boot_first();
    let two = common::first(&mut kernel);
    (kernel, one, two)
}

#[test]
fn queued_real_time_signals_arrive_each_with_its_value_in_order() {
    let (mut kernel, sender, receiver) = boot();
    block(&mut kernel, receiver, bit(SIGRTMIN) | bit(signal::SIGUSR1));
    let big = 0x1234_5678_9abc_def0;
    for value in [1, 2, big] {
        assert_eq!(
            queue(&mut kernel, sender, receiver, SIGRTMIN, SI_QUEUE, value),
            0
        );
    }
    let from = i32::try_from(sender.as_u32()).expect("a pid");
    for value in [1, 2, big] {
        assert_eq!(
            take(&mut kernel, receiver, SIGRTMIN),
            Some((SI_QUEUE, from, value))
        );
    }
    assert_eq!(take(&mut kernel, receiver, SIGRTMIN), None);

    // A standard signal is pending once, with the value of the first.
    for value in [7, 8] {
        assert_eq!(
            queue(
                &mut kernel,
                sender,
                receiver,
                signal::SIGUSR1,
                SI_QUEUE,
                value
            ),
            0
        );
    }
    assert_eq!(
        take(&mut kernel, receiver, signal::SIGUSR1),
        Some((SI_QUEUE, from, 7))
    );
    assert_eq!(take(&mut kernel, receiver, signal::SIGUSR1), None);
    // Signal 0 asks only whether it could be sent.
    assert_eq!(queue(&mut kernel, sender, receiver, 0, SI_QUEUE, 0), 0);
    assert_eq!(
        queue(&mut kernel, sender, receiver, 65, SI_QUEUE, 0),
        errno(Errno::EINVAL)
    );
}

#[test]
fn only_a_process_signalling_itself_may_pose_as_kill_or_the_kernel() {
    let (mut kernel, sender, receiver) = boot();
    block(&mut kernel, receiver, bit(SIGRTMIN));
    block(&mut kernel, sender, bit(SIGRTMIN));
    for code in [0, 0x80, SI_TKILL] {
        assert_eq!(
            queue(&mut kernel, sender, receiver, SIGRTMIN, code, 0),
            errno(Errno::EPERM),
            "si_code {code}"
        );
        assert_eq!(queue(&mut kernel, sender, sender, SIGRTMIN, code, 0), 0);
    }
    assert_eq!(take(&mut kernel, receiver, SIGRTMIN), None);
    let me = i32::try_from(sender.as_u32()).expect("a pid");
    assert_eq!(take(&mut kernel, sender, SIGRTMIN), Some((0, me, 0)));

    // Another user's process is not this user's to signal.
    let root = kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true)
        .expect("init exists");
    assert_eq!(
        queue(&mut kernel, sender, root, SIGRTMIN, SI_QUEUE, 0),
        errno(Errno::EPERM)
    );
    let mut missing = FrameBuilder::new(nr::RT_SIGQUEUEINFO, 1);
    missing
        .arg(0, 9999)
        .arg(1, i64::from(SIGRTMIN))
        .input(2, &queued(sender, SI_QUEUE, 0));
    assert_eq!(call(&mut kernel, sender, &missing).0, errno(Errno::ESRCH));
}

#[test]
fn a_thread_is_queued_to_by_its_id_and_a_pidfd_by_its_process() {
    let (mut kernel, sender, receiver) = boot();
    block(&mut kernel, receiver, bit(SIGRTMIN));
    let to_thread = |tgid: TaskId, sig: u32| {
        let mut frame = FrameBuilder::new(nr::RT_TGSIGQUEUEINFO, 1);
        frame
            .arg(0, pid_of(tgid))
            .arg(1, pid_of(receiver))
            .arg(2, i64::from(sig))
            .input(3, &queued(sender, SI_QUEUE, 41));
        frame
    };
    assert_eq!(
        call(&mut kernel, sender, &to_thread(receiver, SIGRTMIN)).0,
        0
    );
    assert_eq!(
        call(&mut kernel, sender, &to_thread(sender, SIGRTMIN)).0,
        errno(Errno::ESRCH),
        "the thread is not of that process"
    );
    let from = i32::try_from(sender.as_u32()).expect("a pid");
    assert_eq!(
        take(&mut kernel, receiver, SIGRTMIN),
        Some((SI_QUEUE, from, 41))
    );

    let mut open = FrameBuilder::new(nr::PIDFD_OPEN, 1);
    open.arg(0, pid_of(receiver)).arg(1, 0);
    let pidfd = call(&mut kernel, sender, &open).0;
    assert!(pidfd >= 0);
    let through = |sig: u32, named: u32| {
        let mut info = queued(sender, SI_QUEUE, 42);
        info[..4].copy_from_slice(&named.to_le_bytes());
        let mut frame = FrameBuilder::new(nr::PIDFD_SEND_SIGNAL, 1);
        frame
            .arg(0, pidfd)
            .arg(1, i64::from(sig))
            .input(2, &info)
            .arg(3, 0);
        frame
    };
    assert_eq!(
        call(&mut kernel, sender, &through(SIGRTMIN, signal::SIGUSR1)).0,
        errno(Errno::EINVAL),
        "the siginfo names another signal"
    );
    assert_eq!(call(&mut kernel, sender, &through(SIGRTMIN, SIGRTMIN)).0, 0);
    assert_eq!(
        take(&mut kernel, receiver, SIGRTMIN),
        Some((SI_QUEUE, from, 42))
    );
}

#[test]
fn a_receiver_holding_as_many_as_the_sender_may_queue_takes_no_more() {
    let (mut kernel, sender, receiver) = boot();
    block(&mut kernel, receiver, bit(SIGRTMIN));
    let mut limit = vec![0; Rlimit::SIZE];
    Rlimit {
        rlim_cur: 2,
        rlim_max: 2,
    }
    .encode(&mut limit);
    let mut frame = FrameBuilder::new(nr::PRLIMIT64, 1);
    frame.arg(0, 0).arg(1, RLIMIT_SIGPENDING).input(2, &limit);
    assert_eq!(call(&mut kernel, sender, &frame).0, 0);
    assert_eq!(
        queue(&mut kernel, sender, receiver, SIGRTMIN, SI_QUEUE, 1),
        0
    );
    assert_eq!(
        queue(&mut kernel, sender, receiver, SIGRTMIN, SI_QUEUE, 2),
        0
    );
    assert_eq!(
        queue(&mut kernel, sender, receiver, SIGRTMIN, SI_QUEUE, 3),
        errno(Errno::EAGAIN)
    );
    assert!(take(&mut kernel, receiver, SIGRTMIN).is_some());
    assert_eq!(
        queue(&mut kernel, sender, receiver, SIGRTMIN, SI_QUEUE, 3),
        0
    );
}

#[test]
fn a_signalfd_reports_the_value_of_a_queued_signal() {
    let (mut kernel, sender, receiver) = boot();
    block(&mut kernel, receiver, bit(SIGRTMIN));
    let mut create = FrameBuilder::new(nr::SIGNALFD4, 1);
    create
        .arg(0, -1)
        .input(1, &bit(SIGRTMIN).to_le_bytes())
        .arg(2, 8)
        .arg(3, 0);
    let fd = call(&mut kernel, receiver, &create).0;
    assert!(fd >= 0);
    let value = 0x0000_0001_0000_002a;
    assert_eq!(
        queue(&mut kernel, sender, receiver, SIGRTMIN, SI_QUEUE, value),
        0
    );
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, fd).output(1, 128).arg(2, 128);
    let (ret, record) = call(&mut kernel, receiver, &read);
    assert_eq!(ret, 128);
    let word = |at: usize| u32::from_le_bytes(record[at..at + 4].try_into().expect("four bytes"));
    assert_eq!(word(0), SIGRTMIN, "ssi_signo");
    assert_eq!(word(8).cast_signed(), SI_QUEUE, "ssi_code");
    assert_eq!(word(12), sender.as_u32(), "ssi_pid");
    assert_eq!(word(16), 1000, "ssi_uid");
    assert_eq!(word(44), 0x2a, "ssi_int");
    assert_eq!(
        u64::from_le_bytes(record[48..56].try_into().expect("eight bytes")),
        value,
        "ssi_ptr"
    );
}

fn raw(kernel: &mut Kernel, task: TaskId, number: u32, args: &[i64]) -> i64 {
    let mut frame = FrameBuilder::new(number, 1);
    for (index, arg) in args.iter().enumerate() {
        frame.arg(index, *arg);
    }
    call(kernel, task, &frame).0
}

fn pending(kernel: &mut Kernel, task: TaskId) -> u64 {
    let mut frame = FrameBuilder::new(nr::RT_SIGPENDING, 1);
    frame.output(0, 8).arg(1, 8);
    let (ret, out) = call(kernel, task, &frame);
    assert_eq!(ret, 0);
    u64::from_le_bytes(out.try_into().expect("a signal set"))
}

/// `PR_SET_PDEATHSIG` and `PR_GET_PDEATHSIG`.
const PR_SET_PDEATHSIG: i64 = 1;
const PR_GET_PDEATHSIG: i64 = 2;

#[test]
fn a_process_is_told_of_its_parents_end_when_it_asked() {
    let mut kernel = Kernel::new(system_core::host::TestHost::default());
    let parent = common::first(&mut kernel);
    let fork = |kernel: &mut Kernel| {
        let pid = raw(kernel, parent, nr::NURITEO_FORK, &[0, 0, 17]);
        TaskId::main(Pid::from_raw(u32::try_from(pid).expect("a pid")))
    };
    let (asked, silent) = (fork(&mut kernel), fork(&mut kernel));
    let usr1 = i64::from(signal::SIGUSR1);
    assert_eq!(raw(&mut kernel, asked, nr::PRCTL, &[PR_GET_PDEATHSIG]), 0);
    assert_eq!(
        raw(&mut kernel, asked, nr::PRCTL, &[PR_SET_PDEATHSIG, 9999]),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        raw(&mut kernel, asked, nr::PRCTL, &[PR_SET_PDEATHSIG, usr1]),
        0
    );
    assert_eq!(
        raw(&mut kernel, asked, nr::PRCTL, &[PR_GET_PDEATHSIG]),
        usr1
    );
    // A child of the one that asked did not ask.
    let pid = raw(&mut kernel, asked, nr::NURITEO_FORK, &[0, 0, 17]);
    let grandchild = TaskId::main(Pid::from_raw(u32::try_from(pid).expect("a pid")));
    assert_eq!(
        raw(&mut kernel, grandchild, nr::PRCTL, &[PR_GET_PDEATHSIG]),
        0
    );
    for task in [asked, silent] {
        block(&mut kernel, task, bit(signal::SIGUSR1));
    }
    let mut exit = FrameBuilder::new(nr::EXIT_GROUP, 1);
    exit.arg(0, 0);
    let _ = kernel.submit(parent, system_core::wait::Slot::Sync, exit.build());
    assert_eq!(pending(&mut kernel, asked), bit(signal::SIGUSR1));
    assert_eq!(pending(&mut kernel, silent), 0);
    // Asking for no signal takes the request back.
    assert_eq!(
        raw(&mut kernel, silent, nr::PRCTL, &[PR_SET_PDEATHSIG, 0]),
        0
    );
}

fn blocked(kernel: &mut Kernel, task: TaskId) -> u64 {
    let mut frame = FrameBuilder::new(nr::RT_SIGPROCMASK, 1);
    frame
        .arg(0, i64::from(signal::SIG_BLOCK))
        .output(2, 8)
        .arg(3, 8);
    let (ret, out) = call(kernel, task, &frame);
    assert_eq!(ret, 0);
    u64::from_le_bytes(out.try_into().expect("a signal set"))
}

#[test]
fn a_fault_of_the_program_is_a_signal_to_the_thread_that_made_it() {
    const SEGV_MAPERR: i64 = 1;
    let (mut kernel, task, other) = boot();
    let segv = i64::from(signal::SIGSEGV);
    // Only what a fault is: no other signal can be made this way.
    for not_a_fault in [
        i64::from(signal::SIGUSR1),
        i64::from(signal::SIGKILL),
        0,
        999,
    ] {
        assert_eq!(
            raw(
                &mut kernel,
                task,
                nr::NURITEO_FAULT,
                &[not_a_fault, SEGV_MAPERR, 16]
            ),
            errno(Errno::EINVAL)
        );
    }
    // With a handler the signal is the thread's to take, with the address.
    common::catch(&mut kernel, task, signal::SIGSEGV, 0);
    block(&mut kernel, task, bit(signal::SIGUSR2));
    let addr = 0x0012_3456_789a_bcde_i64;
    assert_eq!(
        raw(
            &mut kernel,
            task,
            nr::NURITEO_FAULT,
            &[segv, SEGV_MAPERR, addr]
        ),
        0
    );
    assert_eq!(blocked(&mut kernel, task), bit(signal::SIGUSR2));
    // `si_addr` is where the pid and the uid of a sent signal are.
    let mut zero = vec![0; Timespec::SIZE];
    Timespec::default().encode(&mut zero);
    let mut frame = FrameBuilder::new(nr::RT_SIGTIMEDWAIT, 1);
    frame
        .input(0, &bit(signal::SIGSEGV).to_le_bytes())
        .output(1, Siginfo::SIZE)
        .input(2, &zero)
        .arg(3, 8);
    let (ret, out) = call(&mut kernel, task, &frame);
    assert_eq!(ret, segv);
    let info = Siginfo::decode(&out);
    assert_eq!(i64::from(info.si_code), SEGV_MAPERR);
    let told = u64::from(info.si_pid.cast_unsigned()) | (u64::from(info.si_uid) << 32);
    assert_eq!(told, addr.cast_unsigned());
    // A thread that blocks the signal is not spared the fault: its handler is set aside and the
    // process ends by the signal before the call returns, as after Linux's `force_sig`.
    common::catch(&mut kernel, other, signal::SIGSEGV, 0);
    block(&mut kernel, other, bit(signal::SIGSEGV));
    let mut fault = FrameBuilder::new(nr::NURITEO_FAULT, 1);
    fault.arg(0, segv).arg(1, SEGV_MAPERR).arg(2, 16);
    let outcome = kernel.submit(other, system_core::wait::Slot::Sync, fault.build());
    assert!(
        matches!(outcome, system_core::wait::SysOutcome::Exited),
        "{outcome:?}"
    );
}

/// `PR_SET_CHILD_SUBREAPER` and `PR_GET_CHILD_SUBREAPER`.
const PR_SET_CHILD_SUBREAPER: i64 = 36;
const PR_GET_CHILD_SUBREAPER: i64 = 37;

#[test]
fn a_subreaper_gets_the_descendants_whose_parent_ends_and_waits_for_them() {
    const WNOHANG: i64 = 1;
    let mut kernel = Kernel::new(system_core::host::TestHost::default());
    let first = common::first(&mut kernel);
    let fork = |kernel: &mut Kernel, of: TaskId| {
        let pid = raw(kernel, of, nr::NURITEO_FORK, &[0, 0, 17]);
        TaskId::main(Pid::from_raw(u32::try_from(pid).expect("a pid")))
    };
    let number =
        |kernel: &Kernel, task: TaskId| i64::from(kernel.pid_of(task).expect("alive").as_u32());
    let exit = |kernel: &mut Kernel, task: TaskId, code: i64| {
        let mut exit = FrameBuilder::new(nr::EXIT_GROUP, 1);
        exit.arg(0, code);
        let _ = kernel.submit(task, system_core::wait::Slot::Sync, exit.build());
    };
    let wait = |kernel: &mut Kernel, task: TaskId| {
        let mut frame = FrameBuilder::new(nr::WAIT4, 1);
        frame.arg(0, -1).output(1, 4).arg(2, WNOHANG).arg(3, 0);
        let (pid, status) = call(kernel, task, &frame);
        (
            pid,
            i32::from_le_bytes(status[..4].try_into().expect("a status")),
        )
    };

    // The reaper, its child, and two children of that: one alive, one that has ended.
    let reaper = fork(&mut kernel, first);
    assert_eq!(
        raw(&mut kernel, reaper, nr::PRCTL, &[PR_GET_CHILD_SUBREAPER]),
        0
    );
    assert_eq!(
        raw(&mut kernel, reaper, nr::PRCTL, &[PR_SET_CHILD_SUBREAPER, 1]),
        0
    );
    assert_eq!(
        raw(&mut kernel, reaper, nr::PRCTL, &[PR_GET_CHILD_SUBREAPER]),
        1
    );
    let middle = fork(&mut kernel, reaper);
    assert_eq!(
        raw(&mut kernel, middle, nr::PRCTL, &[PR_GET_CHILD_SUBREAPER]),
        0,
        "a child of a subreaper is not one"
    );
    let (alive, ended) = (fork(&mut kernel, middle), fork(&mut kernel, middle));
    let (alive_pid, ended_pid, middle_pid) = (
        number(&kernel, alive),
        number(&kernel, ended),
        number(&kernel, middle),
    );
    exit(&mut kernel, ended, 3);
    block(&mut kernel, reaper, bit(signal::SIGCHLD));
    assert_eq!(pending(&mut kernel, reaper), 0);

    // The middle ends: its children are the reaper's, which is told of each that has ended.
    exit(&mut kernel, middle, 0);
    assert_eq!(
        raw(&mut kernel, alive, nr::GETPPID, &[]),
        number(&kernel, reaper)
    );
    assert_eq!(pending(&mut kernel, reaper), bit(signal::SIGCHLD));
    let mut waited = [wait(&mut kernel, reaper), wait(&mut kernel, reaper)];
    waited.sort_unstable();
    let mut expected = [(ended_pid, 3 << 8), (middle_pid, 0)];
    expected.sort_unstable();
    assert_eq!(waited, expected);
    assert_eq!(wait(&mut kernel, reaper).0, 0, "one child is left, alive");
    exit(&mut kernel, alive, 5);
    assert_eq!(wait(&mut kernel, reaper), (alive_pid, 5 << 8));

    // Without one, and after it took the request back, they are init's.
    assert_eq!(
        raw(&mut kernel, reaper, nr::PRCTL, &[PR_SET_CHILD_SUBREAPER, 0]),
        0
    );
    let middle = fork(&mut kernel, reaper);
    let orphan = fork(&mut kernel, middle);
    exit(&mut kernel, middle, 0);
    assert_eq!(raw(&mut kernel, orphan, nr::GETPPID, &[]), 1);
    // A reaper that has ended is passed over for the one above it.
    let upper = fork(&mut kernel, first);
    assert_eq!(
        raw(&mut kernel, upper, nr::PRCTL, &[PR_SET_CHILD_SUBREAPER, 1]),
        0
    );
    let lower = fork(&mut kernel, upper);
    assert_eq!(
        raw(&mut kernel, lower, nr::PRCTL, &[PR_SET_CHILD_SUBREAPER, 1]),
        0
    );
    let parent = fork(&mut kernel, lower);
    let child = fork(&mut kernel, parent);
    exit(&mut kernel, lower, 0);
    assert_eq!(
        raw(&mut kernel, parent, nr::GETPPID, &[]),
        number(&kernel, upper)
    );
    exit(&mut kernel, parent, 0);
    assert_eq!(
        raw(&mut kernel, child, nr::GETPPID, &[]),
        number(&kernel, upper)
    );
}
