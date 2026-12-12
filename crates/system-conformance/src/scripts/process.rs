//! Child processes: exit statuses, waiting, reparenting, groups, sessions, `kill`, and what a
//! spawned child inherits.
//!
//! Label 0 is the first process; every other label here is a child a spawn step creates.

use system_core::abi::{fcntl, open, seek, signal as sig, wait};

use crate::script::{
    Action, Arg, Expect, FileAction, Normalizer, Script, Spawn, TaskLabel, cwd, p, pipe_fds,
    sigset, sys,
};

pub(super) const L0: TaskLabel = TaskLabel(0);
pub(super) const L1: TaskLabel = TaskLabel(1);
pub(super) const L2: TaskLabel = TaskLabel(2);
pub(super) const L3: TaskLabel = TaskLabel(3);
pub(super) const L4: TaskLabel = TaskLabel(4);
pub(super) const L5: TaskLabel = TaskLabel(5);
pub(super) const L6: TaskLabel = TaskLabel(6);
pub(super) const L7: TaskLabel = TaskLabel(7);

/// A pid no process has.
pub(super) const NO_PID: i64 = 4_000_000;

/// Spawns `spawn.child` from `parent`.
pub(super) fn spawn(s: &mut Script, parent: TaskLabel, spawn: Spawn) -> Arg {
    s.step_with(parent, sys::spawn(spawn), Expect::Same)
}

/// Runs `call` in `label`, compared exactly.
pub(super) fn on(s: &mut Script, label: TaskLabel, call: crate::script::Call) -> Arg {
    s.step_with(label, call, Expect::Same)
}

/// Runs `call` in `label`, which the step `later` steps after the next releases.
pub(super) fn blocked(
    s: &mut Script,
    label: TaskLabel,
    call: crate::script::Call,
    later: usize,
) -> Arg {
    let until = s.steps.len() + 1 + later;
    s.step_with(
        label,
        call,
        Expect::BlocksUntil {
            until,
            then: Normalizer::DEFAULT,
        },
    )
}

pub(super) fn exit_statuses(s: &mut Script) {
    spawn(s, L0, Spawn::new(L1));
    on(s, L1, sys::getpid());
    on(s, L1, sys::getppid());
    on(s, L1, sys::gettid());
    on(s, L0, sys::wait4(Arg::Pid(L1), wait::WNOHANG));
    on(s, L1, sys::exit_group(3));
    on(s, L1, sys::getpid());
    on(s, L0, sys::wait4(Arg::Pid(L1), 0));
    on(s, L0, sys::wait4(Arg::Int(-1), wait::WNOHANG));
    spawn(s, L0, Spawn::new(L2));
    on(s, L2, sys::exit(7));
    on(s, L0, sys::wait4(Arg::Int(-1), 0));
    spawn(s, L0, Spawn::new(L3));
    on(s, L3, sys::exit_group(0x1ff));
    on(s, L0, sys::wait4(Arg::Int(-1), wait::__WALL));
    on(s, L0, sys::wait4(Arg::Pid(L3), 0));
    on(s, L0, sys::wait4(Arg::Int(-1), 0));
    on(s, L0, sys::wait4(Arg::Int(NO_PID), 0));
    on(s, L0, sys::wait4(Arg::Int(-1), 0x0080_0000));
    on(s, L0, sys::wait4(Arg::Int(i64::from(i32::MIN)), 0));
    spawn(s, L0, Spawn::new(L4));
    blocked(s, L0, sys::wait4(Arg::Int(-1), 0), 0);
    on(s, L4, sys::exit_group(9));
}

pub(super) fn zombies_and_waitid(s: &mut Script) {
    spawn(s, L0, Spawn::new(L1));
    on(s, L1, sys::exit_group(1));
    on(s, L0, sys::kill(Arg::Pid(L1), 0));
    on(s, L0, sys::getpgid(Arg::Pid(L1)));
    on(s, L0, sys::getsid(Arg::Pid(L1)));
    on(
        s,
        L0,
        sys::waitid(wait::P_PID, Arg::Pid(L1), wait::WEXITED | wait::WNOWAIT),
    );
    on(
        s,
        L0,
        sys::waitid(wait::P_ALL, Arg::Int(0), wait::WEXITED | wait::WNOHANG),
    );
    on(
        s,
        L0,
        sys::waitid(wait::P_ALL, Arg::Int(0), wait::WEXITED | wait::WNOHANG),
    );
    on(s, L0, sys::kill(Arg::Pid(L1), 0));
    spawn(s, L0, Spawn::new(L2));
    on(
        s,
        L0,
        sys::waitid(wait::P_ALL, Arg::Int(0), wait::WEXITED | wait::WNOHANG),
    );
    on(s, L0, sys::waitid(wait::P_PID, Arg::Int(0), wait::WEXITED));
    on(s, L0, sys::waitid(wait::P_ALL, Arg::Int(0), wait::WNOHANG));
    on(
        s,
        L0,
        sys::waitid(wait::P_PGID, Arg::Int(0), wait::WEXITED | wait::WNOHANG),
    );
    on(s, L0, sys::waitid(7, Arg::Int(0), wait::WEXITED));
    on(
        s,
        L0,
        sys::waitid(wait::P_PID, Arg::Int(NO_PID), wait::WEXITED),
    );
    on(s, L2, sys::exit_group(2));
    on(s, L0, sys::waitid(wait::P_PGID, Arg::Int(0), wait::WEXITED));
    spawn(s, L0, Spawn::new(L3));
    blocked(
        s,
        L0,
        sys::waitid(wait::P_PID, Arg::Pid(L3), wait::WEXITED),
        0,
    );
    on(s, L3, sys::exit_group(4));
}

pub(super) fn wait_selectors(s: &mut Script) {
    spawn(s, L0, Spawn::new(L1).pgroup(Arg::Int(0)));
    spawn(s, L0, Spawn::new(L2).pgroup(Arg::Pid(L1)));
    spawn(s, L0, Spawn::new(L3));
    on(s, L2, sys::getpgid(Arg::Int(0)));
    on(s, L3, sys::getpgid(Arg::Int(0)));
    on(s, L0, sys::wait4(Arg::Group(L1), wait::WNOHANG));
    on(s, L3, sys::exit_group(3));
    on(s, L2, sys::exit_group(2));
    on(s, L1, sys::exit_group(1));
    on(s, L0, sys::wait4(Arg::Group(L1), 0));
    on(s, L0, sys::wait4(Arg::Int(0), 0));
    on(s, L0, sys::wait4(Arg::Group(L1), 0));
    on(s, L0, sys::wait4(Arg::Group(L1), 0));
    on(s, L0, sys::wait4(Arg::Int(0), wait::WNOHANG));
    spawn(s, L0, Spawn::new(L4));
    spawn(s, L4, Spawn::new(L5));
    on(s, L0, sys::wait4(Arg::Pid(L5), wait::WNOHANG));
    on(s, L5, sys::exit_group(5));
    on(s, L4, sys::wait4(Arg::Int(-1), 0));
    on(s, L4, sys::exit_group(4));
    on(s, L0, sys::wait4(Arg::Int(-1), 0));
}

pub(super) fn stop_and_continue(s: &mut Script) {
    spawn(s, L0, Spawn::new(L1));
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGSTOP));
    on(s, L0, sys::wait4(Arg::Pid(L1), wait::WNOHANG));
    on(
        s,
        L0,
        sys::wait4(Arg::Pid(L1), wait::WUNTRACED | wait::WNOHANG),
    );
    on(
        s,
        L0,
        sys::wait4(Arg::Pid(L1), wait::WUNTRACED | wait::WNOHANG),
    );
    blocked(s, L1, sys::getpid(), 1);
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGSTOP));
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGCONT));
    on(
        s,
        L0,
        sys::wait4(Arg::Pid(L1), wait::WUNTRACED | wait::WNOHANG),
    );
    on(
        s,
        L0,
        sys::wait4(Arg::Pid(L1), wait::WCONTINUED | wait::WNOHANG),
    );
    on(
        s,
        L0,
        sys::wait4(Arg::Pid(L1), wait::WCONTINUED | wait::WNOHANG),
    );
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGTSTP));
    on(
        s,
        L0,
        sys::waitid(wait::P_PID, Arg::Pid(L1), wait::WSTOPPED | wait::WNOHANG),
    );
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGCONT));
    on(
        s,
        L0,
        sys::waitid(wait::P_PID, Arg::Pid(L1), wait::WCONTINUED | wait::WNOHANG),
    );
    on(s, L1, sys::getppid());
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGTTIN));
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGKILL));
    on(s, L0, sys::wait4(Arg::Pid(L1), wait::WUNTRACED));
    on(
        s,
        L0,
        sys::wait4(Arg::Pid(L1), wait::WUNTRACED | wait::WNOHANG),
    );
    spawn(s, L0, Spawn::new(L2));
    on(s, L0, sys::kill(Arg::Pid(L2), sig::SIGTERM));
    on(s, L0, sys::wait4(Arg::Pid(L2), 0));
}

pub(super) fn reparenting(s: &mut Script) {
    on(s, L0, sys::setsid());
    spawn(s, L0, Spawn::new(L1));
    spawn(s, L1, Spawn::new(L2));
    spawn(s, L1, Spawn::new(L3));
    on(s, L2, sys::getppid());
    on(s, L3, sys::exit_group(3));
    on(s, L1, sys::exit_group(1));
    on(s, L2, sys::getppid());
    on(s, L0, sys::wait4(Arg::Pid(L1), 0));
    on(s, L0, sys::wait4(Arg::Pid(L2), wait::WNOHANG));
    on(s, L0, sys::kill(Arg::Pid(L3), 0));
    on(s, L2, sys::exit_group(2));
    on(s, L0, sys::kill(Arg::Pid(L2), 0));
    on(s, L0, sys::wait4(Arg::Int(-1), wait::WNOHANG));
}

pub(super) fn orphaned_stopped_group(s: &mut Script) {
    on(s, L0, sys::setsid());
    spawn(s, L0, Spawn::new(L1));
    spawn(s, L1, Spawn::new(L2).pgroup(Arg::Int(0)));
    spawn(s, L2, Spawn::new(L3));
    on(
        s,
        L3,
        sys::sigaction(sig::SIGHUP, Some(Action::record(0)), false),
    );
    on(s, L1, sys::kill(Arg::Pid(L3), sig::SIGSTOP));
    on(s, L1, sys::kill(Arg::Pid(L2), sig::SIGSTOP));
    on(s, L1, sys::exit_group(0));
    on(s, L0, sys::wait4(Arg::Pid(L1), 0));
    on(s, L3, sys::deliveries());
    on(s, L2, sys::getpid());
    on(s, L3, sys::getppid());
    on(s, L3, sys::exit_group(0));
}

pub(super) fn groups_and_sessions(s: &mut Script) {
    spawn(s, L0, Spawn::new(L1));
    on(s, L1, sys::getpgid(Arg::Int(0)));
    on(s, L1, sys::getsid(Arg::Int(0)));
    on(s, L1, sys::setpgid(Arg::Int(0), Arg::Int(0)));
    on(s, L1, sys::getpgid(Arg::Int(0)));
    on(s, L1, sys::setsid());
    on(s, L1, sys::setpgid(Arg::Int(0), Arg::Int(0)));
    spawn(s, L0, Spawn::new(L2));
    on(s, L2, sys::setsid());
    on(s, L2, sys::getsid(Arg::Int(0)));
    on(s, L2, sys::getpgid(Arg::Int(0)));
    on(s, L2, sys::setsid());
    on(s, L2, sys::setpgid(Arg::Int(0), Arg::Pid(L1)));
    on(s, L2, sys::setpgid(Arg::Int(0), Arg::Int(0)));
    on(s, L0, sys::setpgid(Arg::Pid(L2), Arg::Pid(L2)));
    on(s, L0, sys::setpgid(Arg::Pid(L1), Arg::Int(0)));
    on(s, L0, sys::setpgid(Arg::Int(NO_PID), Arg::Int(0)));
    on(s, L0, sys::setpgid(Arg::Int(0), Arg::Int(-1)));
    on(s, L1, sys::setpgid(Arg::Int(0), Arg::Pid(L0)));
    on(s, L1, sys::setpgid(Arg::Pid(L2), Arg::Int(0)));
    on(s, L1, sys::getpgid(Arg::Pid(L2)));
    on(s, L1, sys::getsid(Arg::Pid(L2)));
    on(s, L0, sys::getpgid(Arg::Int(NO_PID)));
    on(s, L0, sys::getsid(Arg::Int(-1)));
    spawn(s, L0, Spawn::new(L3).setsid());
    on(s, L3, sys::getsid(Arg::Int(0)));
    on(s, L3, sys::getpgid(Arg::Int(0)));
    spawn(s, L0, Spawn::new(L4).pgroup(Arg::Pid(L1)));
    on(s, L4, sys::getpgid(Arg::Int(0)));
    spawn(s, L0, Spawn::new(L5).pgroup(Arg::Int(NO_PID)));
    spawn(s, L0, Spawn::new(L5).pgroup(Arg::Pid(L2)));
    spawn(s, L0, Spawn::new(L5).setsid().pgroup(Arg::Int(0)));
    spawn(s, L0, Spawn::new(L5).setsid());
    on(s, L5, sys::getsid(Arg::Int(0)));
    on(s, L1, sys::exit_group(1));
    on(s, L4, sys::setpgid(Arg::Int(0), Arg::Pid(L1)));
    on(s, L4, sys::getpgid(Arg::Int(0)));
    for label in [L2, L3, L4, L5] {
        on(s, label, sys::exit_group(0));
    }
    for _ in 0..6 {
        on(s, L0, sys::wait4(Arg::Int(-1), wait::WNOHANG));
    }
}

pub(super) fn kill_targets(s: &mut Script) {
    spawn(s, L0, Spawn::new(L1).pgroup(Arg::Int(0)));
    spawn(s, L0, Spawn::new(L2).pgroup(Arg::Pid(L1)));
    spawn(s, L0, Spawn::new(L3));
    on(s, L0, sys::kill(Arg::Pid(L3), 0));
    on(s, L0, sys::kill(Arg::Pid(L3), 65));
    on(s, L0, sys::kill(Arg::Pid(L3), u32::MAX));
    on(s, L0, sys::kill(Arg::Int(NO_PID), 0));
    on(s, L0, sys::kill(Arg::Int(-NO_PID), 0));
    on(s, L0, sys::kill(Arg::Int(i64::from(i32::MIN)), 0));
    on(s, L0, sys::kill(Arg::Group(L1), sig::SIGTERM));
    on(s, L0, sys::wait4(Arg::Pid(L1), 0));
    on(s, L0, sys::wait4(Arg::Pid(L2), 0));
    on(s, L0, sys::kill(Arg::Group(L1), 0));
    on(s, L0, sys::kill(Arg::Pid(L1), 0));
    spawn(s, L0, Spawn::new(L4).pgroup(Arg::Int(0)));
    on(s, L4, sys::kill(Arg::Int(0), sig::SIGUSR1));
    on(s, L0, sys::wait4(Arg::Pid(L4), 0));
    on(s, L0, sys::tgkill(Arg::Pid(L0), Arg::Tid(L3), 0));
    on(s, L0, sys::tgkill(Arg::Pid(L3), Arg::Tid(L3), 0));
    on(s, L0, sys::tgkill(Arg::Int(0), Arg::Tid(L3), 0));
    on(s, L0, sys::tgkill(Arg::Pid(L3), Arg::Int(0), 0));
    on(s, L0, sys::tgkill(Arg::Pid(L3), Arg::Tid(L3), 99));
    on(s, L0, sys::tkill(Arg::Int(0), 0));
    on(s, L0, sys::tkill(Arg::Int(-1), 0));
    on(s, L0, sys::tkill(Arg::Int(NO_PID), 0));
    on(
        s,
        L3,
        sys::sigaction(sig::SIGUSR2, Some(Action::record(0)), false),
    );
    on(s, L0, sys::tkill(Arg::Tid(L3), sig::SIGUSR2));
    on(s, L0, sys::tgkill(Arg::Pid(L3), Arg::Tid(L3), sig::SIGUSR2));
    on(s, L0, sys::kill(Arg::Pid(L3), sig::SIGUSR2));
    on(s, L3, sys::deliveries());
    on(s, L3, sys::kill(Arg::Int(0), 0));
    on(s, L0, sys::tkill(Arg::Tid(L3), sig::SIGTERM));
    on(s, L0, sys::wait4(Arg::Pid(L3), 0));
    on(s, L0, sys::tkill(Arg::Tid(L3), 0));
    spawn(s, L0, Spawn::new(L5));
    on(s, L0, sys::kill(Arg::Pid(L5), sig::SIGQUIT));
    on(s, L0, sys::wait4(Arg::Pid(L5), 0));
}

/// Blocks L0 until child L2 reports the `state` change, leaving it to be collected later.
fn wait_unreaped(s: &mut Script, state: u32) {
    on(
        s,
        L0,
        sys::waitid(wait::P_PID, Arg::Pid(L2), state | wait::WNOWAIT),
    );
}

pub(super) fn sigchld_reports(s: &mut Script) {
    on(
        s,
        L0,
        sys::sigaction(sig::SIGCHLD, Some(Action::record(0)), true),
    );
    spawn(s, L0, Spawn::new(L1));
    on(s, L0, sys::deliveries());
    on(s, L1, sys::exit_group(2));
    on(s, L0, sys::deliveries());
    on(s, L0, sys::wait4(Arg::Pid(L1), 0));
    spawn(s, L0, Spawn::new(L2));
    // Linux stops and continues the child some time after `kill` returns, and sends SIGCHLD only
    // then. Waiting for each change without collecting it (WNOWAIT) lets the report be complete;
    // waitid sees the continue as soon as SIGCONT is queued, before the child has run to send it.
    on(s, L0, sys::kill(Arg::Pid(L2), sig::SIGSTOP));
    wait_unreaped(s, wait::WSTOPPED);
    on(s, L0, sys::deliveries());
    on(s, L0, sys::kill(Arg::Pid(L2), sig::SIGCONT));
    wait_unreaped(s, wait::WCONTINUED);
    // A continued child sends its SIGCHLD itself, on its next way back to user space.
    on(s, L2, sys::getpid());
    on(s, L0, sys::deliveries());
    on(
        s,
        L0,
        sys::wait4(Arg::Pid(L2), wait::WCONTINUED | wait::WUNTRACED),
    );
    on(
        s,
        L0,
        sys::sigaction(sig::SIGCHLD, Some(Action::record(sig::SA_NOCLDSTOP)), true),
    );
    on(s, L0, sys::kill(Arg::Pid(L2), sig::SIGSTOP));
    wait_unreaped(s, wait::WSTOPPED);
    on(s, L0, sys::deliveries());
    on(s, L0, sys::kill(Arg::Pid(L2), sig::SIGCONT));
    wait_unreaped(s, wait::WCONTINUED);
    // A continued child sends its SIGCHLD itself, on its next way back to user space.
    on(s, L2, sys::getpid());
    on(s, L0, sys::deliveries());
    on(s, L0, sys::kill(Arg::Pid(L2), sig::SIGKILL));
    // Linux kills the child some time after `kill` returns, so wait for its death before asking
    // which handlers ran: the SIGCHLD is sent before the waiter wakes.
    on(s, L0, sys::wait4(Arg::Pid(L2), 0));
    on(s, L0, sys::deliveries());
    on(
        s,
        L0,
        sys::sigaction(sig::SIGCHLD, Some(Action::record(sig::SA_NOCLDWAIT)), true),
    );
    spawn(s, L0, Spawn::new(L3));
    on(s, L3, sys::exit_group(3));
    on(s, L0, sys::deliveries());
    on(s, L0, sys::wait4(Arg::Int(-1), wait::WNOHANG));
    on(
        s,
        L0,
        sys::sigaction(sig::SIGCHLD, Some(Action::IGNORE), true),
    );
    spawn(s, L0, Spawn::new(L4));
    on(s, L4, sys::exit_group(4));
    on(s, L0, sys::deliveries());
    on(s, L0, sys::wait4(Arg::Int(-1), wait::WNOHANG));
    spawn(s, L0, Spawn::new(L5));
    blocked(s, L0, sys::wait4(Arg::Int(-1), 0), 0);
    on(s, L5, sys::exit_group(5));
    on(
        s,
        L0,
        sys::sigaction(sig::SIGCHLD, Some(Action::DEFAULT), true),
    );
    spawn(s, L0, Spawn::new(L6));
    on(s, L6, sys::exit_group(6));
    on(s, L0, sys::deliveries());
    on(s, L0, sys::wait4(Arg::Int(-1), 0));
}

pub(super) fn spawn_descriptors(s: &mut Script) {
    let file = on(
        s,
        L0,
        sys::openat(cwd(), p("f"), open::O_CREAT | open::O_RDWR, 0o644),
    );
    on(s, L0, sys::write(file.clone(), b"hello"));
    let cloexec = on(
        s,
        L0,
        sys::openat(
            cwd(),
            p("g"),
            open::O_CREAT | open::O_WRONLY | open::O_CLOEXEC,
            0o644,
        ),
    );
    let pipe = on(s, L0, sys::pipe2(open::O_CLOEXEC));
    let (r, w) = pipe_fds(&pipe);
    on(s, L0, sys::mkdirat(cwd(), p("sub"), 0o755));
    spawn(s, L0, Spawn::new(L1));
    on(s, L1, sys::fcntl(file.clone(), fcntl::F_GETFD, 0));
    on(s, L1, sys::fcntl(cloexec.clone(), fcntl::F_GETFD, 0));
    on(s, L1, sys::fcntl(r.clone(), fcntl::F_GETFD, 0));
    on(s, L1, sys::lseek(file.clone(), 0, seek::SEEK_CUR));
    on(s, L1, sys::write(file.clone(), b"!"));
    on(s, L0, sys::lseek(file.clone(), 0, seek::SEEK_CUR));
    on(s, L1, sys::openat(cwd(), p("f"), open::O_RDONLY, 0));
    on(s, L1, sys::exit_group(0));
    spawn(
        s,
        L0,
        Spawn::new(L2)
            .action(FileAction::Close(file.clone()))
            .action(FileAction::Dup2 {
                from: r.clone(),
                to: Arg::Int(5),
            })
            .action(FileAction::Dup2 {
                from: w.clone(),
                to: w.clone(),
            })
            .action(FileAction::Open {
                fd: Arg::Int(7),
                path: b"f".to_vec(),
                flags: open::O_RDONLY,
                mode: 0,
            })
            .action(FileAction::Chdir(b"sub".to_vec())),
    );
    on(s, L2, sys::fcntl(file.clone(), fcntl::F_GETFD, 0));
    on(s, L2, sys::fcntl(Arg::Int(5), fcntl::F_GETFD, 0));
    on(s, L2, sys::fcntl(w.clone(), fcntl::F_GETFD, 0));
    on(s, L2, sys::fcntl(r.clone(), fcntl::F_GETFD, 0));
    on(s, L2, sys::read(Arg::Int(7), 3));
    on(s, L2, sys::getcwd(256));
    on(s, L2, sys::write(w.clone(), b"z"));
    on(s, L0, sys::read(r.clone(), 4));
    on(s, L2, sys::exit_group(0));
    let dir = on(s, L0, sys::openat(cwd(), p("sub"), open::O_RDONLY, 0));
    spawn(
        s,
        L0,
        Spawn::new(L3)
            .action(FileAction::Fchdir(dir.clone()))
            .action(FileAction::Open {
                fd: Arg::Int(9),
                path: b"made".to_vec(),
                flags: open::O_CREAT | open::O_WRONLY,
                mode: 0o600,
            }),
    );
    on(s, L0, sys::fstatat(cwd(), p("sub/made"), 0));
    on(s, L3, sys::getcwd(256));
    on(s, L3, sys::exit_group(0));
    spawn(
        s,
        L0,
        Spawn::new(L4).action(FileAction::Close(Arg::Int(5000))),
    );
    spawn(
        s,
        L0,
        Spawn::new(L4).action(FileAction::Close(Arg::Int(-1))),
    );
    spawn(
        s,
        L0,
        Spawn::new(L4).action(FileAction::Open {
            fd: Arg::Int(3),
            path: b"missing".to_vec(),
            flags: open::O_RDONLY,
            mode: 0,
        }),
    );
    spawn(
        s,
        L0,
        Spawn::new(L4).action(FileAction::Chdir(b"nope".to_vec())),
    );
    spawn(
        s,
        L0,
        Spawn::new(L4).action(FileAction::Dup2 {
            from: Arg::Int(900),
            to: Arg::Int(3),
        }),
    );
    spawn(
        s,
        L0,
        Spawn::new(L4).action(FileAction::Fchdir(file.clone())),
    );
    spawn(
        s,
        L0,
        Spawn::new(L4).action(FileAction::Close(Arg::Int(900))),
    );
    on(s, L4, sys::exit_group(0));
    for _ in 0..4 {
        on(s, L0, sys::wait4(Arg::Int(-1), 0));
    }
}

pub(super) fn sigpipe_kills_child(s: &mut Script) {
    let pipe = on(s, L0, sys::pipe2(0));
    let (r, w) = pipe_fds(&pipe);
    spawn(
        s,
        L0,
        Spawn::new(L1)
            .sigdefault(sigset(&[sig::SIGPIPE]))
            .action(FileAction::Close(r.clone())),
    );
    spawn(s, L0, Spawn::new(L2).action(FileAction::Close(r.clone())));
    on(s, L1, sys::sigaction(sig::SIGPIPE, None, true));
    on(s, L2, sys::sigaction(sig::SIGPIPE, None, true));
    on(s, L0, sys::close(r));
    on(s, L1, sys::write(w.clone(), b"x"));
    on(s, L0, sys::wait4(Arg::Pid(L1), 0));
    on(s, L2, sys::write(w.clone(), b"x"));
    on(
        s,
        L2,
        sys::sigaction(sig::SIGPIPE, Some(Action::DEFAULT), false),
    );
    on(
        s,
        L2,
        sys::sigprocmask(sig::SIG_BLOCK, Some(sigset(&[sig::SIGPIPE]))),
    );
    on(s, L2, sys::write(w.clone(), b"x"));
    on(s, L2, sys::sigpending());
    on(s, L2, sys::sigprocmask(sig::SIG_SETMASK, Some(0)));
    on(s, L0, sys::wait4(Arg::Pid(L2), 0));
}
