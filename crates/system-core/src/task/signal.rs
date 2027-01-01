//! Signal numbers, sets, dispositions, and pending queues.

use crate::abi::{Siginfo, signal as sig};

/// Highest Linux signal number.
pub(crate) const NSIG: u32 = 64;
/// First real-time signal; signals below it coalesce while pending.
const SIGRTMIN: u32 = 32;

/// A valid signal number, 1 to 64.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) struct Signal(u32);

impl Signal {
    pub(crate) const HUP: Self = Self(sig::SIGHUP);
    pub(crate) const INT: Self = Self(sig::SIGINT);
    pub(crate) const QUIT: Self = Self(sig::SIGQUIT);
    pub(crate) const KILL: Self = Self(sig::SIGKILL);
    pub(crate) const PIPE: Self = Self(sig::SIGPIPE);
    pub(crate) const CHLD: Self = Self(sig::SIGCHLD);
    pub(crate) const CONT: Self = Self(sig::SIGCONT);
    pub(crate) const STOP: Self = Self(sig::SIGSTOP);
    pub(crate) const TSTP: Self = Self(sig::SIGTSTP);
    pub(crate) const TTIN: Self = Self(sig::SIGTTIN);
    pub(crate) const TTOU: Self = Self(sig::SIGTTOU);
    pub(crate) const WINCH: Self = Self(sig::SIGWINCH);
    pub(crate) const XCPU: Self = Self(sig::SIGXCPU);
    pub(crate) const XFSZ: Self = Self(sig::SIGXFSZ);
    pub(crate) const TRAP: Self = Self(sig::SIGTRAP);
    pub(crate) const SYS: Self = Self(sig::SIGSYS);

    /// The signal numbered `raw`, or `None` outside 1 to 64.
    pub(crate) fn new(raw: i32) -> Option<Self> {
        u32::try_from(raw)
            .ok()
            .filter(|raw| (1..=NSIG).contains(raw))
            .map(Self)
    }

    pub(crate) fn number(self) -> u32 {
        self.0
    }

    pub(crate) fn raw(self) -> i32 {
        i32::try_from(self.0).expect("signals are at most 64")
    }

    /// Whether the signal is one of the two no process can catch, block, or ignore.
    pub(crate) fn unblockable(self) -> bool {
        self == Self::KILL || self == Self::STOP
    }

    /// Whether another instance queues behind a pending one, as real-time signals do.
    pub(crate) fn queues(self) -> bool {
        self.0 >= SIGRTMIN
    }

    /// Whether the signal stops the process by default.
    pub(crate) fn stops(self) -> bool {
        matches!(self.default_action(), DefaultAction::Stop)
    }

    /// What `SIG_DFL` does, as Linux `sig_kernel_*` classifies the signal.
    pub(crate) fn default_action(self) -> DefaultAction {
        match self.0 {
            sig::SIGCHLD | sig::SIGURG | sig::SIGWINCH => DefaultAction::Ignore,
            sig::SIGCONT => DefaultAction::Continue,
            sig::SIGSTOP | sig::SIGTSTP | sig::SIGTTIN | sig::SIGTTOU => DefaultAction::Stop,
            sig::SIGQUIT
            | sig::SIGILL
            | sig::SIGTRAP
            | sig::SIGABRT
            | sig::SIGBUS
            | sig::SIGFPE
            | sig::SIGSEGV
            | sig::SIGXCPU
            | sig::SIGXFSZ
            | sig::SIGSYS => DefaultAction::Core,
            _ => DefaultAction::Terminate,
        }
    }

    /// Signals the kernel raises for faults; Linux dequeues them before the others.
    fn synchronous(self) -> bool {
        matches!(
            self.0,
            sig::SIGSEGV | sig::SIGBUS | sig::SIGILL | sig::SIGTRAP | sig::SIGFPE | sig::SIGSYS
        )
    }
}

/// What a signal does under `SIG_DFL`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DefaultAction {
    Terminate,
    /// Terminates; no core is written because `RLIMIT_CORE` stays 0.
    Core,
    Ignore,
    Stop,
    Continue,
}

/// A set of signals: bit `n - 1` is signal `n`, as in the Linux `sigset_t` word.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Hash)]
pub(crate) struct SigSet(u64);

impl SigSet {
    pub(crate) const EMPTY: Self = Self(0);

    /// A mask as `sigprocmask` and `sigaction` keep it: `SIGKILL` and `SIGSTOP` removed.
    pub(crate) fn blockable(raw: u64) -> Self {
        Self(raw).without(Signal::KILL).without(Signal::STOP)
    }

    pub(crate) fn of(signals: &[Signal]) -> Self {
        signals
            .iter()
            .fold(Self::EMPTY, |set, signal| set.with(*signal))
    }

    pub(crate) fn raw(self) -> u64 {
        self.0
    }

    pub(crate) fn has(self, signal: Signal) -> bool {
        self.0 & bit(signal) != 0
    }

    #[must_use]
    pub(crate) fn with(self, signal: Signal) -> Self {
        Self(self.0 | bit(signal))
    }

    #[must_use]
    pub(crate) fn without(self, signal: Signal) -> Self {
        Self(self.0 & !bit(signal))
    }

    #[must_use]
    pub(crate) fn union(self, other: Self) -> Self {
        Self(self.0 | other.0)
    }

    #[must_use]
    pub(crate) fn minus(self, other: Self) -> Self {
        Self(self.0 & !other.0)
    }

    #[must_use]
    pub(crate) fn intersect(self, other: Self) -> Self {
        Self(self.0 & other.0)
    }

    /// Signals in the set in the order Linux `next_signal` takes them: fault signals first,
    /// then ascending numbers.
    pub(crate) fn delivery_order(self) -> impl Iterator<Item = Signal> {
        let all = (1..=NSIG)
            .map(Signal)
            .filter(move |signal| self.has(*signal));
        let faults: Vec<Signal> = all.clone().filter(|signal| signal.synchronous()).collect();
        faults
            .into_iter()
            .chain(all.filter(|signal| !signal.synchronous()))
    }
}

fn bit(signal: Signal) -> u64 {
    1 << (signal.0 - 1)
}

/// Where a signal goes when it is delivered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Handler {
    /// `SIG_DFL`.
    Default,
    /// `SIG_IGN`.
    Ignore,
    /// A handler the runner calls, by the opaque address the process registered.
    Catch(u64),
}

impl Handler {
    pub(crate) fn from_raw(raw: u64) -> Self {
        match raw {
            0 => Self::Default,
            1 => Self::Ignore,
            token => Self::Catch(token),
        }
    }

    pub(crate) fn raw(self) -> u64 {
        match self {
            Self::Default => 0,
            Self::Ignore => 1,
            Self::Catch(token) => token,
        }
    }
}

/// `sa_flags` bits Linux keeps; the rest are cleared when an action is set.
const KEPT_FLAGS: u64 = (sig::SA_NOCLDSTOP
    | sig::SA_NOCLDWAIT
    | sig::SA_SIGINFO
    | sig::SA_ONSTACK
    | sig::SA_RESTART
    | sig::SA_NODEFER
    | sig::SA_RESTORER) as u64
    | sig::SA_RESETHAND.cast_unsigned() as u64;

/// One entry of a process's signal table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Action {
    pub(crate) handler: Handler,
    pub(crate) flags: u64,
    pub(crate) mask: SigSet,
    pub(crate) restorer: u64,
}

impl Action {
    pub(crate) const DEFAULT: Self = Self {
        handler: Handler::Default,
        flags: 0,
        mask: SigSet::EMPTY,
        restorer: 0,
    };

    /// An action as `rt_sigaction` stores it: unknown flags and unblockable signals dropped.
    pub(crate) fn new(handler: u64, flags: u64, mask: u64, restorer: u64) -> Self {
        Self {
            handler: Handler::from_raw(handler),
            flags: flags & KEPT_FLAGS,
            mask: SigSet::blockable(mask),
            restorer,
        }
    }

    pub(crate) fn has(&self, flag: u32) -> bool {
        self.flags & u64::from(flag) != 0
    }

    pub(crate) fn resets(&self) -> bool {
        self.flags & u64::from(sig::SA_RESETHAND.cast_unsigned()) != 0
    }

    /// Whether a signal under this action is dropped when sent, as Linux `sig_handler_ignored`.
    pub(crate) fn ignores(&self, signal: Signal) -> bool {
        match self.handler {
            Handler::Ignore => true,
            Handler::Default => matches!(
                signal.default_action(),
                DefaultAction::Ignore | DefaultAction::Continue
            ),
            Handler::Catch(_) => false,
        }
    }
}

/// The signal table of a process.
#[derive(Debug, Clone)]
pub(crate) struct Actions([Action; NSIG as usize]);

impl Default for Actions {
    fn default() -> Self {
        Self([Action::DEFAULT; NSIG as usize])
    }
}

impl Actions {
    pub(crate) fn get(&self, signal: Signal) -> Action {
        self.0[index(signal)]
    }

    pub(crate) fn set(&mut self, signal: Signal, action: Action) {
        self.0[index(signal)] = action;
    }

    /// The table after exec: caught signals return to `SIG_DFL`, ignored ones stay ignored.
    pub(crate) fn exec(&self) -> Self {
        let mut actions = Self::default();
        for (slot, old) in actions.0.iter_mut().zip(&self.0) {
            if old.handler == Handler::Ignore {
                slot.handler = Handler::Ignore;
            }
        }
        actions
    }
}

fn index(signal: Signal) -> usize {
    usize::try_from(signal.0 - 1).expect("signals are at most 64")
}

/// Whether POSIX timer `timer` sent it: its id lies where `kill`'s pid does.
pub(super) fn is_of_timer(info: &Siginfo, timer: i32) -> bool {
    info.si_code == sig::SI_TIMER && info.si_pid == timer
}

/// Signals sent but not delivered, with the `siginfo` of each instance.
#[derive(Debug, Clone, Default)]
pub(crate) struct Pending {
    queue: Vec<Siginfo>,
}

impl Pending {
    /// Instances queued, as `RLIMIT_SIGPENDING` counts them.
    pub(crate) fn len(&self) -> usize {
        self.queue.len()
    }

    pub(crate) fn set(&self) -> SigSet {
        self.queue
            .iter()
            .filter_map(|info| Signal::new(info.si_signo))
            .fold(SigSet::EMPTY, SigSet::with)
    }

    /// Queues `info`; a standard signal already pending is dropped, as Linux `legacy_queue`.
    pub(crate) fn push(&mut self, signal: Signal, info: Siginfo) {
        if signal.queues() || !self.set().has(signal) {
            self.queue.push(info);
        }
    }

    /// Counts `more` expirations of a POSIX timer to its signal, if that is pending.
    pub(crate) fn overran(&mut self, timer: i32, more: i32) -> bool {
        let Some(info) = self.queue.iter_mut().find(|info| is_of_timer(info, timer)) else {
            return false;
        };
        let overrun = info.si_uid.cast_signed().saturating_add(more);
        info.si_uid = overrun.cast_unsigned();
        true
    }

    /// Drops the signal of POSIX timer `timer`.
    pub(super) fn forget_timer(&mut self, timer: i32) {
        self.queue.retain(|info| !is_of_timer(info, timer));
    }

    /// Removes the first pending instance of `signal`.
    pub(crate) fn take(&mut self, signal: Signal) -> Option<Siginfo> {
        let at = self
            .queue
            .iter()
            .position(|info| info.si_signo == signal.raw())?;
        Some(self.queue.remove(at))
    }

    /// Drops every pending instance of the signals in `set`.
    pub(crate) fn discard(&mut self, set: SigSet) {
        self.queue
            .retain(|info| Signal::new(info.si_signo).is_none_or(|signal| !set.has(signal)));
    }
}

/// A `siginfo` for a signal sent by a process or by the kernel.
pub(crate) fn info(signal: Signal, code: i32, pid: u32, uid: u32) -> Siginfo {
    Siginfo {
        si_signo: signal.raw(),
        si_code: code,
        si_pid: i32::try_from(pid).expect("pids fit in i32"),
        si_uid: uid,
        ..Siginfo::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn signal(raw: i32) -> Signal {
        Signal::new(raw).expect("valid signal")
    }

    #[test]
    fn faults_are_taken_before_lower_numbered_signals() {
        let set = SigSet::of(&[signal(2), signal(11), signal(40)]);
        let order: Vec<u32> = set.delivery_order().map(Signal::number).collect();
        assert_eq!(order, vec![11, 2, 40]);
    }

    #[test]
    fn standard_signals_coalesce_and_real_time_signals_queue() {
        let mut pending = Pending::default();
        for raw in [10, 10, 34, 34] {
            pending.push(signal(raw), info(signal(raw), 0, 1, 1000));
        }
        assert!(pending.take(signal(10)).is_some());
        assert!(pending.take(signal(10)).is_none());
        assert!(pending.take(signal(34)).is_some());
        assert!(pending.take(signal(34)).is_some());
    }
}
