//! Process lifecycle and signals as the driver sees them: zombies, init, stops, handlers.

#![cfg(feature = "kernel")]

mod common;

use common::{call, errno};
use system_core::abi::{Errno, FrameBuilder, NuriteoSignal, Siginfo, nr, signal, wait};
use system_core::host::{TestHost, TestRunners};
use system_core::wait::{Slot, SysOutcome};
use system_core::{Kernel, ProcessImage, TaskId};

struct Rig {
    kernel: Kernel,
    runners: TestRunners,
    shell: TaskId,
}

impl Rig {
    fn new() -> Self {
        let host = TestHost::default();
        let runners = host.runners();
        let mut kernel = Kernel::new(host);
        let shell = common::first(&mut kernel);
        Self {
            kernel,
            runners,
            shell,
        }
    }

    fn child(&mut self, parent: TaskId) -> TaskId {
        let pid = self.kernel.pid_of(parent).expect("live parent");
        self.kernel
            .create_process(pid, ProcessImage::default())
            .expect("live parent")
    }

    fn raw(&mut self, task: TaskId, number: u32, args: &[i64]) -> i64 {
        let mut frame = FrameBuilder::new(number, 1);
        for (index, arg) in args.iter().enumerate() {
            frame.arg(index, *arg);
        }
        call(&mut self.kernel, task, &frame).0
    }

    fn submit(&mut self, task: TaskId, number: u32, args: &[i64]) -> SysOutcome {
        let mut frame = FrameBuilder::new(number, 1);
        for (index, arg) in args.iter().enumerate() {
            frame.arg(index, *arg);
        }
        self.kernel.submit(task, Slot::Sync, frame.build())
    }

    /// `wait4` with room for the status; returns the pid and the status word.
    fn wait4(&mut self, task: TaskId, pid: i64, options: u32) -> (i64, i32) {
        let mut frame = FrameBuilder::new(nr::WAIT4, 1);
        frame.arg(0, pid).output(1, 4).arg(2, i64::from(options));
        let (ret, out) = call(&mut self.kernel, task, &frame);
        (
            ret,
            i32::from_le_bytes(out[..4].try_into().expect("4 bytes")),
        )
    }

    fn pending(&mut self, task: TaskId) -> u64 {
        let mut frame = FrameBuilder::new(nr::RT_SIGPENDING, 1);
        frame.output(0, 8).arg(1, 8);
        let (ret, out) = call(&mut self.kernel, task, &frame);
        assert_eq!(ret, 0);
        u64::from_le_bytes(out.try_into().expect("8 bytes"))
    }

    fn block(&mut self, task: TaskId, signal: u32) {
        let mut frame = FrameBuilder::new(nr::RT_SIGPROCMASK, 1);
        frame
            .arg(0, i64::from(signal::SIG_BLOCK))
            .input(1, &bit(signal).to_le_bytes())
            .arg(3, 8);
        assert_eq!(call(&mut self.kernel, task, &frame).0, 0);
    }

    fn take(&mut self, task: TaskId) -> (i64, NuriteoSignal, Siginfo) {
        let mut frame = FrameBuilder::new(nr::NURITEO_SIGTAKE, 1);
        frame.output(0, NuriteoSignal::SIZE);
        let (ret, out) = call(&mut self.kernel, task, &frame);
        let header = NuriteoSignal::decode(&out);
        let info = Siginfo::decode(&out[NuriteoSignal::SIZE - Siginfo::SIZE..]);
        (ret, header, info)
    }

    fn pid(&self, task: TaskId) -> i64 {
        i64::from(task.as_u32())
    }
}

fn bit(signal: u32) -> u64 {
    1 << (signal - 1)
}

#[test]
fn an_exited_child_stays_a_zombie_until_its_parent_waits() {
    let mut rig = Rig::new();
    let shell = rig.shell;
    rig.block(shell, signal::SIGCHLD);
    let child = rig.child(shell);
    assert_eq!(
        rig.submit(child, nr::EXIT_GROUP, &[3]),
        SysOutcome::Exited,
        "exit_group writes no reply"
    );
    assert_eq!(
        rig.pending(shell),
        bit(signal::SIGCHLD),
        "SIGCHLD is pending"
    );
    let pid = rig.pid(child);
    assert!(rig.kernel.pid_of(child).is_none(), "the task is gone");
    assert_eq!(rig.wait4(shell, pid, 0), (pid, 3 << 8));
    assert_eq!(
        rig.wait4(shell, -1, wait::WNOHANG),
        (errno(Errno::ECHILD), 0)
    );
}

#[test]
fn a_blocked_wait_wakes_when_the_child_dies_by_a_signal() {
    let mut rig = Rig::new();
    let shell = rig.shell;
    let child = rig.child(shell);
    let mut frame = FrameBuilder::new(nr::WAIT4, 1);
    frame.arg(0, -1).output(1, 4).arg(2, 0);
    assert_eq!(
        rig.kernel.submit(shell, Slot::Sync, frame.build()),
        SysOutcome::Blocked
    );
    let pid = rig.pid(child);
    let child_pid = rig.kernel.pid_of(child).expect("live child");
    let sender = rig.kernel.create_thread(child).expect("live child");
    assert_eq!(
        rig.submit(sender, nr::KILL, &[pid, i64::from(signal::SIGTERM)]),
        SysOutcome::Exited,
        "a thread that kills its own process gets no reply"
    );
    let replies: Vec<_> = rig.kernel.completions().collect();
    assert_eq!(replies.len(), 1);
    assert_eq!(replies[0].ret, pid);
    assert_eq!(
        i32::from_le_bytes(replies[0].output()[..4].try_into().expect("4 bytes")),
        i32::try_from(signal::SIGTERM).expect("small")
    );
    assert_eq!(
        rig.runners.stopped(),
        vec![child_pid],
        "the host stops the runner once"
    );
}

#[test]
fn init_adopts_and_reaps_orphans() {
    let mut rig = Rig::new();
    let shell = rig.shell;
    let parent = rig.child(shell);
    let orphan = rig.child(parent);
    assert_eq!(rig.submit(parent, nr::EXIT_GROUP, &[0]), SysOutcome::Exited);
    assert_eq!(
        rig.raw(orphan, nr::GETPPID, &[]),
        1,
        "init adopted the orphan"
    );
    let orphan_pid = rig.pid(orphan);
    assert_eq!(rig.submit(orphan, nr::EXIT_GROUP, &[0]), SysOutcome::Exited);
    assert_eq!(
        rig.raw(shell, nr::GETPGID, &[orphan_pid]),
        errno(Errno::ESRCH),
        "init reaped the orphan at once"
    );
    let parent_pid = rig.pid(parent);
    assert_eq!(rig.wait4(shell, parent_pid, 0), (parent_pid, 0));
}

#[test]
fn a_caught_signal_interrupts_a_wait_and_restarts_only_with_sa_restart() {
    let mut rig = Rig::new();
    let shell = rig.shell;
    let _child = rig.child(shell);
    let sender = rig.kernel.create_thread(shell).expect("live shell");
    for (flags, expected) in [
        (0, errno(Errno::EINTR)),
        (
            u64::from(signal::SA_RESTART),
            -i64::from(signal::ERESTARTSYS),
        ),
    ] {
        common::catch(&mut rig.kernel, shell, signal::SIGUSR1, flags);
        assert_eq!(
            rig.submit(shell, nr::WAIT4, &[-1, 0, 0, 0]),
            SysOutcome::Blocked
        );
        common::tgkill(
            &mut rig.kernel,
            sender,
            shell.as_u32(),
            shell,
            signal::SIGUSR1,
        );
        let replies: Vec<i64> = rig.kernel.completions().map(|reply| reply.ret).collect();
        assert_eq!(replies, [expected], "flags {flags:#x}");
        let (signo, header, info) = rig.take(shell);
        assert_eq!(signo, i64::from(signal::SIGUSR1));
        assert_eq!(header.handler, 0x1000);
        assert_eq!(header.mask, 0, "the mask to restore after the handler");
        assert_eq!(info.si_code, signal::SI_TKILL);
        assert_eq!(rig.take(shell).0, 0, "nothing else is pending");
        let mut restore = FrameBuilder::new(nr::RT_SIGPROCMASK, 1);
        restore
            .arg(0, i64::from(signal::SIG_SETMASK))
            .input(1, &header.mask.to_le_bytes())
            .arg(3, 8);
        assert_eq!(call(&mut rig.kernel, shell, &restore).0, 0);
    }
    assert!(
        rig.runners.flagged().is_empty(),
        "the signal word is lowered"
    );
}

#[test]
fn stops_and_continues_are_reported_once_each() {
    let mut rig = Rig::new();
    let shell = rig.shell;
    let child = rig.child(shell);
    let pid = rig.pid(child);
    assert_eq!(
        rig.raw(shell, nr::KILL, &[pid, i64::from(signal::SIGSTOP)]),
        0
    );
    assert_eq!(
        rig.submit(child, nr::GETPID, &[]),
        SysOutcome::Blocked,
        "a stopped process's calls wait"
    );
    assert_eq!(rig.wait4(shell, pid, wait::WNOHANG), (0, 0));
    let stopped = (i32::try_from(signal::SIGSTOP).expect("small") << 8) | 0x7f;
    assert_eq!(rig.wait4(shell, pid, wait::WUNTRACED), (pid, stopped));
    assert_eq!(
        rig.wait4(shell, pid, wait::WUNTRACED | wait::WNOHANG),
        (0, 0)
    );
    assert_eq!(
        rig.raw(shell, nr::KILL, &[pid, i64::from(signal::SIGCONT)]),
        0
    );
    let replies: Vec<i64> = rig.kernel.completions().map(|reply| reply.ret).collect();
    assert_eq!(replies, [pid], "the parked getpid ran after SIGCONT");
    assert_eq!(rig.wait4(shell, pid, wait::WCONTINUED), (pid, 0xffff));
}

#[test]
fn ignoring_sigchld_reaps_children_and_wait_reports_echild() {
    let mut rig = Rig::new();
    let shell = rig.shell;
    common::ignore(&mut rig.kernel, shell, signal::SIGCHLD);
    let child = rig.child(shell);
    assert_eq!(
        rig.submit(shell, nr::WAIT4, &[-1, 0, 0, 0]),
        SysOutcome::Blocked
    );
    assert_eq!(rig.submit(child, nr::EXIT_GROUP, &[1]), SysOutcome::Exited);
    let replies: Vec<i64> = rig.kernel.completions().map(|reply| reply.ret).collect();
    assert_eq!(replies, [errno(Errno::ECHILD)]);
}

#[test]
fn ppoll_unblocks_its_mask_atomically_and_restores_it() {
    let mut rig = Rig::new();
    let shell = rig.shell;
    common::catch(&mut rig.kernel, shell, signal::SIGUSR1, 0);
    rig.block(shell, signal::SIGUSR1);
    let sender = rig.kernel.create_thread(shell).expect("live shell");
    common::tgkill(
        &mut rig.kernel,
        sender,
        shell.as_u32(),
        shell,
        signal::SIGUSR1,
    );
    assert!(rig.runners.flagged().is_empty(), "blocked signals wait");
    let mut ppoll = FrameBuilder::new(nr::PPOLL, 1);
    ppoll.arg(1, 0).input(3, &0_u64.to_le_bytes()).arg(4, 8);
    assert_eq!(
        call(&mut rig.kernel, shell, &ppoll).0,
        errno(Errno::EINTR),
        "the pending signal interrupts the wait under the empty mask"
    );
    let (signo, header, _) = rig.take(shell);
    assert_eq!(signo, i64::from(signal::SIGUSR1));
    assert_eq!(
        header.mask,
        bit(signal::SIGUSR1),
        "the handler restores the old mask"
    );
}

#[test]
fn sigpending_rejects_a_large_set_size_before_touching_the_buffer() {
    let mut rig = Rig::new();
    let mut frame = FrameBuilder::new(nr::RT_SIGPENDING, 1);
    frame.output(0, 8).arg(1, 16);
    assert_eq!(
        call(&mut rig.kernel, rig.shell, &frame).0,
        errno(Errno::EINVAL)
    );
    let mut frame = FrameBuilder::new(nr::RT_SIGPENDING, 1);
    frame.output(0, 4).arg(1, 4);
    assert_eq!(call(&mut rig.kernel, rig.shell, &frame), (0, vec![0; 4]));
}

#[test]
fn sigtimedwait_wakes_when_a_blocked_signal_arrives() {
    let mut rig = Rig::new();
    let child = rig.child(rig.shell);
    rig.block(child, signal::SIGUSR2);
    let mut frame = FrameBuilder::new(nr::RT_SIGTIMEDWAIT, 1);
    frame
        .input(0, &bit(signal::SIGUSR2).to_le_bytes())
        .output(1, Siginfo::SIZE)
        .arg(3, 8);
    let parked = rig.kernel.submit(child, Slot::Sync, frame.build());
    assert!(matches!(parked, SysOutcome::Blocked), "{parked:?}");
    let pid = rig.pid(child);
    assert_eq!(
        rig.raw(rig.shell, nr::TKILL, &[pid, i64::from(signal::SIGUSR2)]),
        0
    );
    let replies: Vec<_> = rig.kernel.completions().collect();
    assert_eq!(replies.len(), 1, "the wait returned");
    assert_eq!(replies[0].ret, i64::from(signal::SIGUSR2));
}

#[test]
fn sa_resethand_resets_only_the_handler() {
    let mut rig = Rig::new();
    let flags = u64::from(signal::SA_SIGINFO) | u64::from(signal::SA_RESETHAND.cast_unsigned());
    common::catch(&mut rig.kernel, rig.shell, signal::SIGUSR1, flags);
    let pid = rig.pid(rig.shell);
    assert_eq!(
        rig.raw(rig.shell, nr::KILL, &[pid, i64::from(signal::SIGUSR1)]),
        0
    );
    assert_eq!(rig.take(rig.shell).0, i64::from(signal::SIGUSR1));
    let mut frame = FrameBuilder::new(nr::RT_SIGACTION, 1);
    frame
        .arg(0, i64::from(signal::SIGUSR1))
        .output(2, system_core::abi::Sigaction::SIZE)
        .arg(3, 8);
    let (ret, out) = call(&mut rig.kernel, rig.shell, &frame);
    assert_eq!(ret, 0);
    let old = system_core::abi::Sigaction::decode(&out);
    assert_eq!((old.sa_handler, old.sa_flags), (0, flags));
}

#[test]
fn sigaltstack_accepts_ss_onstack_and_reports_the_mode_from_the_size() {
    use system_core::abi::StackT;
    let mut rig = Rig::new();
    let set = |rig: &mut Rig, flags: u32, size: u64| {
        let mut bytes = vec![0; StackT::SIZE];
        StackT {
            ss_sp: 0x10_0000,
            ss_flags: flags.cast_signed(),
            ss_size: size,
        }
        .encode(&mut bytes);
        let mut frame = FrameBuilder::new(nr::SIGALTSTACK, 1);
        frame.input(0, &bytes).output(1, StackT::SIZE);
        let (ret, out) = call(&mut rig.kernel, rig.shell, &frame);
        (ret, StackT::decode(&out))
    };
    let (ret, _) = set(&mut rig, signal::SS_ONSTACK, 0x10000);
    assert_eq!(ret, 0);
    let (ret, old) = set(&mut rig, signal::SS_DISABLE, 0);
    assert_eq!(ret, 0);
    assert_eq!(
        (old.ss_sp, old.ss_flags, old.ss_size),
        (0x10_0000, 0, 0x10000)
    );
    let (_, old) = set(&mut rig, 5, 0x10000);
    assert_eq!(old.ss_flags, signal::SS_DISABLE.cast_signed());
}

#[test]
fn tiocnotty_signals_the_foreground_group_as_the_leader() {
    use system_core::abi::{ioctl, open};
    let mut rig = Rig::new();
    let shell = rig.shell;
    assert!(rig.raw(shell, nr::SETSID, &[]) > 0);
    let master = call(
        &mut rig.kernel,
        shell,
        &common::openat("/dev/ptmx", open::O_RDWR | open::O_NOCTTY, 0),
    )
    .0;
    let mut unlock = FrameBuilder::new(nr::IOCTL, 1);
    unlock
        .arg(0, master)
        .arg(1, i64::from(ioctl::TIOCSPTLCK))
        .input(2, &0_i32.to_le_bytes());
    assert_eq!(call(&mut rig.kernel, shell, &unlock).0, 0);
    let slave = call(
        &mut rig.kernel,
        shell,
        &common::openat("/dev/pts/0", open::O_RDWR, 0),
    )
    .0;
    common::catch(&mut rig.kernel, shell, signal::SIGHUP, 0);
    assert_eq!(
        rig.raw(shell, nr::IOCTL, &[slave, i64::from(ioctl::TIOCNOTTY)]),
        0
    );
    let (signo, _, info) = rig.take(shell);
    assert_eq!(signo, i64::from(signal::SIGHUP));
    assert_eq!(info.si_code, signal::SI_USER.cast_signed());
    assert_eq!(i64::from(info.si_pid), rig.pid(shell));
}

#[test]
fn kill_minus_one_signals_everyone_but_init_and_the_caller() {
    let mut rig = Rig::new();
    let shell = rig.shell;
    assert_eq!(rig.raw(shell, nr::KILL, &[-1, 0]), errno(Errno::ESRCH));
    let first = rig.child(shell);
    let second = rig.child(first);
    assert_eq!(
        rig.raw(shell, nr::KILL, &[-1, i64::from(signal::SIGTERM)]),
        0
    );
    assert!(rig.kernel.pid_of(first).is_none(), "the child died");
    assert!(rig.kernel.pid_of(second).is_none(), "the grandchild died");
    assert!(rig.kernel.pid_of(shell).is_some(), "the caller lives");
    let (pid, status) = rig.wait4(shell, -1, 0);
    assert_eq!((pid, status), (rig.pid(first), 15));
}

#[test]
fn only_a_background_reader_of_the_terminal_gets_sigttin() {
    use system_core::abi::{ioctl, open};
    let mut rig = Rig::new();
    let shell = rig.shell;
    assert!(rig.raw(shell, nr::SETSID, &[]) > 0);
    let master = call(
        &mut rig.kernel,
        shell,
        &common::openat("/dev/ptmx", open::O_RDWR | open::O_NOCTTY, 0),
    )
    .0;
    let mut unlock = FrameBuilder::new(nr::IOCTL, 1);
    unlock
        .arg(0, master)
        .arg(1, i64::from(ioctl::TIOCSPTLCK))
        .input(2, &0_i32.to_le_bytes());
    assert_eq!(call(&mut rig.kernel, shell, &unlock).0, 0);
    let slave = call(
        &mut rig.kernel,
        shell,
        &common::openat("/dev/pts/0", open::O_RDWR | open::O_NONBLOCK, 0),
    )
    .0;
    let read = |fd: i64| {
        let mut frame = FrameBuilder::new(nr::READ, 1);
        frame.arg(0, fd).output(1, 8).arg(2, 8);
        frame.build()
    };
    let foreground = rig.kernel.submit(shell, Slot::Sync, read(slave));
    assert!(
        matches!(&foreground, SysOutcome::Done(reply) if reply.ret == errno(Errno::EAGAIN)),
        "{foreground:?}"
    );
    let child = rig.child(shell);
    assert_eq!(rig.raw(child, nr::SETPGID, &[0, 0]), 0);
    let tty = call(
        &mut rig.kernel,
        child,
        &common::openat("/dev/tty", open::O_RDWR, 0),
    )
    .0;
    let background = rig.kernel.submit(child, Slot::Sync, read(tty));
    assert!(matches!(background, SysOutcome::Blocked), "{background:?}");
    let options = wait::WUNTRACED | wait::WNOHANG;
    assert_eq!(
        rig.wait4(shell, rig.pid(child), options),
        (rig.pid(child), 0x157f)
    );
}

#[test]
fn a_signal_to_the_process_goes_to_a_thread_that_does_not_block_it() {
    let mut rig = Rig::new();
    let main = rig.child(rig.shell);
    let second = rig.kernel.create_thread(main).expect("a thread");
    let third = rig.kernel.create_thread(main).expect("a thread");
    common::catch(&mut rig.kernel, main, signal::SIGUSR1, 0);
    common::catch(&mut rig.kernel, main, signal::SIGUSR2, 0);
    let pid = rig.pid(main);
    let kill = |rig: &mut Rig, signal: u32| {
        assert_eq!(rig.raw(rig.shell, nr::KILL, &[pid, i64::from(signal)]), 0);
    };

    // Each thread has a mask of its own: the main thread and the second block SIGUSR1.
    rig.block(main, signal::SIGUSR1);
    rig.block(second, signal::SIGUSR1);
    kill(&mut rig, signal::SIGUSR1);
    assert_eq!(rig.runners.flagged(), [third], "the one that lets it in");
    // The main thread takes what it does not block, before any other.
    kill(&mut rig, signal::SIGUSR2);
    assert_eq!(rig.runners.flagged(), [main, third]);

    // Blocked by all, it waits for the process, and the thread that asks for it takes it.
    let mut rig = Rig::new();
    let main = rig.child(rig.shell);
    let second = rig.kernel.create_thread(main).expect("a thread");
    common::catch(&mut rig.kernel, main, signal::SIGUSR1, 0);
    rig.block(main, signal::SIGUSR1);
    rig.block(second, signal::SIGUSR1);
    let mut wait = FrameBuilder::new(nr::RT_SIGTIMEDWAIT, 1);
    wait.input(0, &bit(signal::SIGUSR1).to_le_bytes())
        .output(1, Siginfo::SIZE)
        .arg(3, 8);
    let parked = rig.kernel.submit(second, Slot::Sync, wait.build());
    assert!(matches!(parked, SysOutcome::Blocked), "{parked:?}");
    let pid = rig.pid(main);
    assert_eq!(
        rig.raw(rig.shell, nr::KILL, &[pid, i64::from(signal::SIGUSR1)]),
        0
    );
    let replies: Vec<_> = rig.kernel.completions().collect();
    assert_eq!(replies.len(), 1, "the wait returned");
    assert_eq!(replies[0].ret, i64::from(signal::SIGUSR1));
    assert!(rig.runners.flagged().is_empty(), "no handler runs for it");
    // Gone from the process: the main thread that now lets it in finds nothing.
    let mut unblock = FrameBuilder::new(nr::RT_SIGPROCMASK, 1);
    unblock
        .arg(0, i64::from(signal::SIG_UNBLOCK))
        .input(1, &bit(signal::SIGUSR1).to_le_bytes())
        .arg(3, 8);
    assert_eq!(common::call(&mut rig.kernel, main, &unblock).0, 0);
    assert!(rig.runners.flagged().is_empty());
}

#[test]
fn a_wait_for_stops_only_does_not_see_a_child_that_ended() {
    let mut rig = Rig::new();
    let child = rig.child(rig.shell);
    rig.submit(child, nr::EXIT_GROUP, &[3]);
    let (any, stopped) = (i64::from(wait::P_ALL), i64::from(wait::WSTOPPED));
    // There is nobody left who could stop.
    assert_eq!(
        rig.raw(rig.shell, nr::WAITID, &[any, 0, 0, stopped, 0]),
        errno(Errno::ECHILD)
    );
    let (pid, status) = rig.wait4(rig.shell, -1, 0);
    assert_eq!((pid, status), (rig.pid(child), 3 << 8));
}

#[test]
fn the_signal_for_a_parents_death_comes_with_the_thread_that_made_the_child() {
    const PR_SET_PDEATHSIG: i64 = 1;
    let mut rig = Rig::new();
    let parent = rig.child(rig.shell);
    let child = rig.child(parent);
    let other = rig.kernel.create_thread(parent).expect("a thread");
    rig.block(child, signal::SIGUSR1);
    let wanted = [PR_SET_PDEATHSIG, i64::from(signal::SIGUSR1)];
    assert_eq!(rig.raw(child, nr::PRCTL, &wanted), 0);
    rig.submit(other, nr::EXIT, &[0]);
    assert_eq!(rig.pending(child), 0, "another thread");
    rig.submit(parent, nr::EXIT_GROUP, &[0]);
    assert_eq!(rig.pending(child), bit(signal::SIGUSR1));
}

#[test]
fn a_waiting_parent_is_told_what_memory_the_child_had() {
    let mut rig = Rig::new();
    let shell = rig.shell;
    let child = rig.child(shell);
    rig.raw(child, nr::NURITEO_MEMORY, &[8 << 20, 3 << 20, 3 << 20]);
    let pid = rig.pid(child);
    assert_eq!(rig.submit(child, nr::EXIT_GROUP, &[0]), SysOutcome::Exited);
    let mut frame = FrameBuilder::new(nr::WAIT4, 1);
    frame.arg(0, pid).arg(2, 0).output(3, 144);
    let (ret, out) = call(&mut rig.kernel, shell, &frame);
    assert_eq!(ret, pid);
    let most = i64::from_le_bytes(out[32..40].try_into().expect("8 bytes"));
    assert_eq!(most, 3 << 10, "ru_maxrss is in KiB");
}

#[test]
fn who_kills_its_own_group_sees_to_the_others_as_well() {
    let mut rig = Rig::new();
    let leader = rig.child(rig.shell);
    let pid = i64::from(rig.kernel.pid_of(leader).expect("it lives").as_u32());
    assert_eq!(rig.raw(leader, nr::SETPGID, &[0, 0]), 0);
    let others: Vec<TaskId> = (0..3).map(|_| rig.child(leader)).collect();
    let killed = rig.submit(leader, nr::KILL, &[-pid, i64::from(signal::SIGKILL)]);
    assert!(!matches!(killed, SysOutcome::Blocked), "{killed:?}");
    for task in others {
        assert_eq!(rig.kernel.pid_of(task), None, "one of the group is left");
    }
    assert_eq!(rig.wait4(rig.shell, pid, 0).0, pid);
}
