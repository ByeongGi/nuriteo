//! Signal actions, masks, waiting for signals, handler runs and their order, and how handlers
//! interrupt blocked calls.

use system_core::abi::{StackT, nr, open, signal as sig, wait};

use super::process::{L0, L1, L2, blocked, on, spawn};
use crate::script::{Action, Arg, Call, Script, Spawn, cwd, p, pipe_fds, sigset, sys};

const MILLI: i64 = 1_000_000;
const PIPE_CAPACITY: usize = 65_536;

fn raw(nr: u32, args: Vec<Arg>) -> Call {
    Call { nr, args }
}

pub(super) fn sigaction_rules(s: &mut Script) {
    spawn(s, L0, Spawn::new(L1));
    on(s, L1, sys::sigaction(sig::SIGUSR1, None, true));
    let flags = sig::SA_RESTART | sig::SA_NODEFER | sig::SA_ONSTACK | sig::SA_NOCLDSTOP;
    let action = Action::record(flags).masking(sigset(&[sig::SIGUSR2, sig::SIGKILL, sig::SIGSTOP]));
    on(s, L1, sys::sigaction(sig::SIGUSR1, Some(action), true));
    on(s, L1, sys::sigaction(sig::SIGUSR1, None, true));
    let unknown = Action {
        flags: 0x0080_0000 | u64::from(sig::SA_RESETHAND.cast_unsigned()),
        ..Action::record(0)
    };
    on(s, L1, sys::sigaction(sig::SIGUSR1, Some(unknown), true));
    on(s, L1, sys::sigaction(sig::SIGUSR1, None, true));
    on(
        s,
        L1,
        sys::sigaction(sig::SIGKILL, Some(Action::IGNORE), true),
    );
    on(
        s,
        L1,
        sys::sigaction(sig::SIGSTOP, Some(Action::DEFAULT), false),
    );
    on(s, L1, sys::sigaction(sig::SIGKILL, None, true));
    on(s, L1, sys::sigaction(0, None, true));
    on(s, L1, sys::sigaction(65, None, true));
    on(
        s,
        L1,
        raw(
            nr::RT_SIGACTION,
            vec![Arg::Int(10), Arg::Null, Arg::Out(32), Arg::Int(4)],
        ),
    );
    on(
        s,
        L1,
        sys::sigaction(sig::SIGUSR2, Some(Action::IGNORE), true),
    );
    on(s, L1, sys::sigaction(sig::SIGUSR2, None, true));
    on(
        s,
        L1,
        sys::sigaction(sig::SIGCHLD, Some(Action::record(sig::SA_NOCLDWAIT)), true),
    );
    on(s, L1, sys::sigaction(sig::SIGCHLD, None, true));
    on(s, L1, sys::sigaction(sig::SIGPIPE, None, true));
    on(s, L1, sys::exit_group(0));
    on(s, L0, sys::wait4(Arg::Pid(L1), 0));
}

pub(super) fn signal_masks(s: &mut Script) {
    spawn(s, L0, Spawn::new(L1));
    let usr = sigset(&[sig::SIGUSR1, sig::SIGUSR2, sig::SIGTERM]);
    on(
        s,
        L1,
        sys::sigprocmask(
            sig::SIG_BLOCK,
            Some(usr | sigset(&[sig::SIGKILL, sig::SIGSTOP])),
        ),
    );
    on(s, L1, sys::sigprocmask(sig::SIG_BLOCK, None));
    on(s, L1, sys::sigprocmask(99, Some(0)));
    on(s, L1, sys::sigprocmask(99, None));
    on(
        s,
        L1,
        sys::sigprocmask(sig::SIG_UNBLOCK, Some(sigset(&[sig::SIGTERM]))),
    );
    on(
        s,
        L1,
        sys::sigprocmask(sig::SIG_BLOCK, Some(sigset(&[sig::SIGTERM]))),
    );
    on(
        s,
        L1,
        raw(
            nr::RT_SIGPROCMASK,
            vec![Arg::Int(0), Arg::Null, Arg::Out(8), Arg::Int(16)],
        ),
    );
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGUSR1));
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGUSR1));
    on(s, L1, sys::sigpending());
    on(
        s,
        L1,
        sys::sigaction(sig::SIGUSR1, Some(Action::IGNORE), false),
    );
    on(s, L1, sys::sigpending());
    on(
        s,
        L1,
        sys::sigaction(sig::SIGUSR1, Some(Action::DEFAULT), false),
    );
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGCHLD));
    on(
        s,
        L1,
        sys::sigprocmask(sig::SIG_BLOCK, Some(sigset(&[sig::SIGCHLD]))),
    );
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGCHLD));
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGTERM));
    on(s, L1, sys::sigpending());
    on(
        s,
        L1,
        sys::sigtimedwait(sigset(&[sig::SIGTERM, sig::SIGCHLD]), Some(0)),
    );
    on(
        s,
        L1,
        sys::sigtimedwait(sigset(&[sig::SIGTERM, sig::SIGCHLD]), Some(0)),
    );
    on(
        s,
        L1,
        sys::sigtimedwait(sigset(&[sig::SIGTERM]), Some(MILLI)),
    );
    on(s, L1, sys::sigtimedwait(sigset(&[sig::SIGTERM]), Some(-1)));
    on(
        s,
        L1,
        raw(nr::RT_SIGPENDING, vec![Arg::Out(8), Arg::Int(16)]),
    );
    blocked(s, L1, sys::sigtimedwait(sigset(&[sig::SIGUSR2]), None), 0);
    on(s, L0, sys::tkill(Arg::Tid(L1), sig::SIGUSR2));
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGTERM));
    on(s, L1, sys::sigprocmask(sig::SIG_SETMASK, Some(0)));
    on(s, L0, sys::wait4(Arg::Pid(L1), 0));
}

pub(super) fn handler_order(s: &mut Script) {
    spawn(s, L0, Spawn::new(L1));
    let both = sigset(&[sig::SIGUSR1, sig::SIGUSR2]);
    on(
        s,
        L1,
        sys::sigaction(sig::SIGUSR1, Some(Action::record(0)), false),
    );
    on(
        s,
        L1,
        sys::sigaction(sig::SIGUSR2, Some(Action::record(0)), false),
    );
    on(s, L1, sys::sigprocmask(sig::SIG_BLOCK, Some(both)));
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGUSR2));
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGUSR1));
    on(s, L1, sys::deliveries());
    on(s, L1, sys::sigprocmask(sig::SIG_UNBLOCK, Some(both)));
    on(s, L1, sys::deliveries());
    let masked = Action::record(0).masking(sigset(&[sig::SIGUSR2]));
    on(s, L1, sys::sigaction(sig::SIGUSR1, Some(masked), false));
    on(s, L1, sys::sigprocmask(sig::SIG_BLOCK, Some(both)));
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGUSR2));
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGUSR1));
    on(s, L1, sys::sigprocmask(sig::SIG_UNBLOCK, Some(both)));
    on(s, L1, sys::deliveries());
    on(s, L1, sys::sigprocmask(sig::SIG_BLOCK, None));
    on(
        s,
        L1,
        sys::sigaction(
            sig::SIGUSR1,
            Some(Action::record(sig::SA_RESETHAND.cast_unsigned())),
            false,
        ),
    );
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGUSR1));
    on(s, L1, sys::deliveries());
    on(s, L1, sys::sigaction(sig::SIGUSR1, None, true));
    on(
        s,
        L1,
        sys::sigaction(sig::SIGTERM, Some(Action::record(0)), false),
    );
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGTERM));
    on(s, L0, sys::tkill(Arg::Tid(L1), sig::SIGTERM));
    on(s, L1, sys::deliveries());
    on(
        s,
        L1,
        sys::sigprocmask(sig::SIG_BLOCK, Some(sigset(&[sig::SIGTERM]))),
    );
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGTERM));
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGTERM));
    on(s, L1, sys::sigprocmask(sig::SIG_SETMASK, Some(0)));
    on(s, L1, sys::deliveries());
    on(
        s,
        L1,
        sys::sigaction(sig::SIGTERM, Some(Action::DEFAULT), false),
    );
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGTERM));
    on(s, L1, sys::deliveries());
    on(s, L0, sys::wait4(Arg::Pid(L1), 0));
}

pub(super) fn sigsuspend_and_altstack(s: &mut Script) {
    spawn(s, L0, Spawn::new(L1));
    on(
        s,
        L1,
        sys::sigaction(sig::SIGUSR1, Some(Action::record(0)), false),
    );
    on(
        s,
        L1,
        sys::sigprocmask(sig::SIG_SETMASK, Some(sigset(&[sig::SIGUSR1]))),
    );
    blocked(s, L1, sys::sigsuspend(0), 0);
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGUSR1));
    on(s, L1, sys::deliveries());
    on(s, L1, sys::sigprocmask(sig::SIG_BLOCK, None));
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGUSR1));
    on(s, L1, sys::deliveries());
    on(s, L1, sys::sigsuspend(0));
    on(s, L1, sys::deliveries());
    on(s, L1, sys::sigprocmask(sig::SIG_BLOCK, None));
    blocked(s, L1, sys::sigsuspend(sigset(&[sig::SIGUSR1])), 1);
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGUSR1));
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGTERM));
    on(s, L0, sys::wait4(Arg::Pid(L1), 0));
    spawn(s, L0, Spawn::new(L2));
    on(s, L2, sys::sigaltstack(None));
    let stack = |flags: u32, size: u64| StackT {
        ss_sp: 0x10_0000,
        ss_flags: flags.cast_signed(),
        ss_size: size,
    };
    on(s, L2, sys::sigaltstack(Some(stack(0, 1000))));
    on(s, L2, sys::sigaltstack(Some(stack(0, 0x10000))));
    on(s, L2, sys::sigaltstack(None));
    on(s, L2, sys::sigaltstack(Some(stack(5, 0x10000))));
    on(
        s,
        L2,
        sys::sigaltstack(Some(stack(sig::SS_ONSTACK, 0x10000))),
    );
    on(s, L2, sys::sigaltstack(Some(stack(sig::SS_DISABLE, 0))));
    on(s, L2, sys::sigaltstack(None));
    on(s, L2, sys::exit_group(0));
    on(s, L0, sys::wait4(Arg::Pid(L2), 0));
}

pub(super) fn interrupted_calls(s: &mut Script) {
    let pipe = on(s, L0, sys::pipe2(0));
    let (r, w) = pipe_fds(&pipe);
    spawn(s, L0, Spawn::new(L1));
    on(
        s,
        L1,
        sys::sigaction(sig::SIGUSR1, Some(Action::record(0)), false),
    );
    blocked(s, L1, sys::read(r.clone(), 16), 0);
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGUSR1));
    on(s, L1, sys::deliveries());
    on(
        s,
        L1,
        sys::sigaction(sig::SIGUSR1, Some(Action::record(sig::SA_RESTART)), false),
    );
    blocked(s, L1, sys::read(r.clone(), 16), 1);
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGUSR1));
    on(s, L0, sys::write(w.clone(), b"ab"));
    on(s, L1, sys::deliveries());
    blocked(s, L1, sys::readv(r.clone(), &[4, 4]), 1);
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGUSR1));
    on(s, L0, sys::write(w.clone(), b"cd"));
    on(s, L1, sys::deliveries());
    on(
        s,
        L0,
        sys::write(w.clone(), &vec![b'a'; PIPE_CAPACITY - 10]),
    );
    blocked(s, L1, sys::write(w.clone(), &vec![b'b'; 8192 + 5]), 0);
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGUSR1));
    on(
        s,
        L1,
        sys::sigaction(sig::SIGUSR1, Some(Action::record(0)), false),
    );
    blocked(s, L1, sys::write(w.clone(), &vec![b'c'; 8192]), 0);
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGUSR1));
    on(s, L1, sys::deliveries());
    for _ in 0..16 {
        on(s, L0, sys::read(r.clone(), 4096));
    }
    on(
        s,
        L1,
        sys::sigaction(sig::SIGUSR1, Some(Action::record(sig::SA_RESTART)), false),
    );
    spawn(s, L1, Spawn::new(L2));
    blocked(s, L1, sys::wait4(Arg::Int(-1), 0), 1);
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGUSR1));
    on(s, L2, sys::exit_group(3));
    on(s, L1, sys::deliveries());
    blocked(s, L1, sys::nanosleep(10_000 * MILLI), 0);
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGUSR1));
    blocked(s, L1, sys::ppoll(&[(r.clone(), 1)], None), 0);
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGUSR1));
    blocked(s, L1, sys::sigtimedwait(sigset(&[sig::SIGUSR2]), None), 0);
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGUSR1));
    on(s, L1, sys::deliveries());
    on(
        s,
        L1,
        sys::sigaction(sig::SIGUSR1, Some(Action::IGNORE), false),
    );
    blocked(s, L1, sys::read(r.clone(), 16), 1);
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGUSR1));
    on(s, L0, sys::write(w.clone(), b"e"));
    on(
        s,
        L1,
        sys::sigaction(sig::SIGUSR1, Some(Action::DEFAULT), false),
    );
    blocked(s, L1, sys::read(r.clone(), 16), 0);
    on(s, L0, sys::kill(Arg::Pid(L1), sig::SIGUSR1));
    on(s, L0, sys::wait4(Arg::Pid(L1), wait::WNOHANG));
    on(s, L0, sys::wait4(Arg::Int(-1), 0));
    on(s, L0, sys::close(r));
    on(s, L0, sys::close(w));
    on(
        s,
        L0,
        sys::openat(cwd(), p("x"), open::O_CREAT | open::O_RDWR, 0o600),
    );
}
