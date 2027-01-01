//! Timers of a process: the POSIX timers of `timer_create` and the three interval timers of
//! `setitimer`.
//!
//! A timer counts monotonic time or CPU time. One set on the wall clock keeps a monotonic
//! deadline fixed when it is set, as `clock_nanosleep` does, so a later change of the wall
//! clock does not move it.

use std::collections::BTreeMap;

use super::control::Target;
use super::signal::{Signal, info, is_of_timer};
use super::{Pid, TaskId, Tasks};
use crate::abi::{RLIM_INFINITY, Siginfo, Timespec, rlimit, signal as sig};
use crate::time::{add, remaining};

const NANOS: i128 = 1_000_000_000;

/// The soft and the hard `RLIMIT_CPU` of a live process in nanoseconds of CPU time; `None`
/// without a soft limit. A soft limit of no seconds is one second, as on Linux.
pub(super) fn cpu_limit(process: &super::Process) -> Option<(i128, Option<i128>)> {
    let limit = process.limits.get(rlimit::RLIMIT_CPU)?;
    if limit.rlim_cur == RLIM_INFINITY || process.is_zombie() {
        return None;
    }
    let hard = (limit.rlim_max != RLIM_INFINITY).then(|| i128::from(limit.rlim_max) * NANOS);
    Some((i128::from(limit.rlim_cur.max(1)) * NANOS, hard))
}

/// The shortest wait before a timer on CPU time is looked at again.
const CPU_GRAIN: i128 = 1_000_000;

/// The most POSIX timers one process has.
pub(crate) const MAX_TIMERS: usize = 1024;

fn nanos(time: Timespec) -> i128 {
    i128::from(time.tv_sec) * NANOS + i128::from(time.tv_nsec)
}

fn from_nanos(nanos: i128) -> Timespec {
    match i64::try_from(nanos / NANOS) {
        Ok(tv_sec) => Timespec {
            tv_sec,
            tv_nsec: i64::try_from(nanos % NANOS).expect("less than a second"),
        },
        Err(_) => Timespec {
            tv_sec: i64::MAX,
            tv_nsec: 0,
        },
    }
}

/// The time a timer counts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Clock {
    Monotonic,
    /// CPU time of every thread of the process.
    Process,
    /// The part of it that was not in the kernel.
    User,
    /// CPU time of one thread.
    Thread(TaskId),
}

/// A timer of a process: one of the interval timers, or a POSIX timer by its id.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum TimerId {
    Real,
    Virtual,
    Prof,
    Posix(i32),
}

/// What a timer does when it expires.
#[derive(Debug, Clone, Copy)]
pub(crate) enum Notify {
    /// `SIGEV_NONE`: the timer only counts.
    None,
    /// `SIGEV_SIGNAL`, or `SIGEV_THREAD_ID` with a task: a signal that carries `value`.
    Signal {
        signal: Signal,
        value: u64,
        task: Option<TaskId>,
    },
    /// An interval timer's signal, which comes from the kernel.
    Interval(Signal),
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct Timer {
    pub(crate) clock: Clock,
    /// Made on a wall clock: an absolute time it is set to is a wall time.
    pub(crate) wall: bool,
    /// How far its clock was ahead of the machine's where it was made: a time namespace says.
    pub(crate) ahead: Timespec,
    pub(crate) notify: Notify,
    /// The time between expirations; zero for a timer that expires once.
    pub(crate) interval: Timespec,
    /// When it next expires, on its clock; `None` while disarmed.
    pub(crate) expiry: Option<Timespec>,
    /// Set to an absolute wall time: it moves when the wall clock is set.
    pub(crate) absolute: bool,
    /// Expirations the last signal delivered stood for besides the first: `timer_getoverrun`.
    pub(crate) overrun: i32,
}

impl Timer {
    pub(crate) fn new(clock: Clock, notify: Notify) -> Self {
        Self {
            clock,
            wall: false,
            ahead: Timespec::default(),
            notify,
            interval: Timespec::default(),
            expiry: None,
            absolute: false,
            overrun: 0,
        }
    }

    /// Time until it expires when its clock reads `now`: zero while disarmed, and never zero
    /// while armed, as Linux reports a timer that is due.
    pub(crate) fn left(&self, now: Timespec) -> Timespec {
        match self.expiry {
            None => Timespec::default(),
            Some(at) if at <= now => Timespec {
                tv_sec: 0,
                tv_nsec: 1,
            },
            Some(at) => remaining(at, now),
        }
    }

    /// The expirations up to `now` on its clock, after which it is armed for the next one or
    /// disarmed.
    fn expire(&mut self, now: Timespec) -> Option<i128> {
        let at = self.expiry.filter(|at| *at <= now)?;
        let step = nanos(self.interval);
        if step == 0 {
            self.expiry = None;
            return Some(1);
        }
        let count = nanos(remaining(now, at)) / step + 1;
        self.expiry = Some(add(at, from_nanos(count * step)));
        Some(count)
    }
}

/// The timers of one process. A child of `fork` starts with none.
#[derive(Debug, Default)]
pub(crate) struct Timers {
    timers: BTreeMap<TimerId, Timer>,
}

impl Timers {
    pub(crate) fn get(&self, id: TimerId) -> Option<&Timer> {
        self.timers.get(&id)
    }

    pub(crate) fn get_mut(&mut self, id: TimerId) -> Option<&mut Timer> {
        self.timers.get_mut(&id)
    }

    /// A signal was taken: of a timer, it says what `timer_getoverrun` returns from now on.
    pub(crate) fn delivered(&mut self, info: &Siginfo) {
        if info.si_code == sig::SI_TIMER
            && let Some(timer) = self.get_mut(TimerId::Posix(info.si_pid))
        {
            timer.overrun = info.si_uid.cast_signed();
        }
    }

    pub(crate) fn insert(&mut self, id: TimerId, timer: Timer) {
        self.timers.insert(id, timer);
    }

    pub(crate) fn remove(&mut self, id: TimerId) -> Option<Timer> {
        self.timers.remove(&id)
    }

    /// The lowest id no POSIX timer has, or `None` when the process has as many as it may.
    pub(crate) fn free_id(&self) -> Option<i32> {
        let used = self
            .timers
            .keys()
            .filter(|id| matches!(id, TimerId::Posix(_)))
            .count();
        if used >= MAX_TIMERS {
            return None;
        }
        (0..).find(|id| !self.timers.contains_key(&TimerId::Posix(*id)))
    }

    /// The wall clock went `delta` nanoseconds ahead: timers set to an absolute wall time are
    /// due that much sooner.
    pub(crate) fn clock_set(&mut self, delta: i128) {
        for timer in self.timers.values_mut().filter(|timer| timer.absolute) {
            timer.expiry = timer.expiry.map(|at| crate::time::shift(at, -delta));
        }
    }

    /// What `execve` keeps: the interval timers. POSIX timers are deleted.
    pub(crate) fn exec(&mut self) {
        self.timers.retain(|id, _| !matches!(id, TimerId::Posix(_)));
    }

    pub(crate) fn clear(&mut self) {
        self.timers.clear();
    }
}

impl Tasks {
    /// Process `pid` was given a timer, or a limit on its CPU time.
    pub(crate) fn note_timed(&mut self, pid: Pid) {
        self.timed.insert(pid);
    }

    /// POSIX timer `timer` of process `pid` was deleted or set anew: a signal it sent before and
    /// that was not delivered is dropped, as Linux does since 6.13. It would pass for one of
    /// what the timer is set to now, or of the next timer with its id.
    pub(crate) fn forget_timer_signal(&mut self, pid: Pid, timer: i32) {
        let Some(process) = self.get_mut(pid) else {
            return;
        };
        process.shared.forget_timer(timer);
        for task in process.tasks.clone() {
            let task = self.task_mut(task).expect("live tasks exist");
            task.pending.forget_timer(timer);
            if task.committed.is_some_and(|info| is_of_timer(&info, timer)) {
                task.committed = None;
            }
        }
    }

    fn timed(&self) -> impl Iterator<Item = &super::Process> {
        self.timed.iter().filter_map(|pid| self.get(*pid))
    }

    /// What `clock` of process `pid` reads at monotonic `now`; `None` for a thread that ended.
    pub(crate) fn timer_clock(&self, pid: Pid, clock: Clock, now: Timespec) -> Option<Timespec> {
        match clock {
            Clock::Monotonic => Some(now),
            Clock::Process => self
                .get(pid)
                .map(|process| self.cpu_time(process, now).total),
            Clock::User => self
                .get(pid)
                .map(|process| self.cpu_time(process, now).user()),
            Clock::Thread(task) => self.task(task).map(|task| task.cpu.used(now).total),
        }
    }

    /// The monotonic time at which a timer may next be due. A timer on CPU time is looked at
    /// again when the threads it counts could have run for what it has left, and not at all
    /// while none of them runs.
    pub(crate) fn timer_wake(&self, now: Timespec) -> Option<Timespec> {
        self.timed()
            .flat_map(|process| {
                process.timers.timers.values().filter_map(|timer| {
                    let at = timer.expiry?;
                    let running =
                        |task: &TaskId| self.task(*task).is_some_and(|task| !task.cpu.is_parked());
                    let threads = match timer.clock {
                        Clock::Monotonic => return Some(at),
                        Clock::Process | Clock::User => {
                            process.tasks.iter().filter(|task| running(task)).count()
                        }
                        Clock::Thread(task) => usize::from(running(&task)),
                    };
                    if threads == 0 {
                        return None;
                    }
                    let read = self.timer_clock(process.pid, timer.clock, now)?;
                    let left = nanos(remaining(at, read)) / i128::try_from(threads).unwrap_or(1);
                    Some(add(now, from_nanos(left.max(CPU_GRAIN))))
                })
            })
            .min()
    }

    /// The monotonic time at which a process may next reach its `RLIMIT_CPU`.
    pub(crate) fn cpu_limit_wake(&self, now: Timespec) -> Option<Timespec> {
        self.timed()
            .filter_map(|process| {
                let (soft, _) = cpu_limit(process)?;
                let left = soft - nanos(self.cpu_time(process, now).total);
                if left <= 0 {
                    return Some(now);
                }
                let running =
                    |task: &&TaskId| self.task(**task).is_some_and(|task| !task.cpu.is_parked());
                let threads = process.tasks.iter().filter(running).count();
                let threads = i128::try_from(threads)
                    .ok()
                    .filter(|threads| *threads > 0)?;
                Some(add(now, from_nanos((left / threads).max(CPU_GRAIN))))
            })
            .min()
    }

    /// `RLIMIT_CPU` at monotonic `now`, as Linux `check_process_timers`: a process that has
    /// used its soft limit gets `SIGXCPU` and a limit one second later, so it is told again
    /// every second; one that has used its hard limit is killed.
    pub(crate) fn expire_cpu_limits(&mut self, now: Timespec) -> Vec<(Target, Signal, Siginfo)> {
        let due: Vec<(Pid, bool)> = self
            .timed()
            .filter_map(|process| {
                let (soft, hard) = cpu_limit(process)?;
                let used = nanos(self.cpu_time(process, now).total);
                (used >= soft).then_some((process.pid, hard.is_some_and(|hard| used >= hard)))
            })
            .collect();
        let mut signals = Vec::new();
        for (pid, kill) in due {
            let signal = if kill { Signal::KILL } else { Signal::XCPU };
            if !kill && let Some(process) = self.get_mut(pid) {
                let mut limit = process
                    .limits
                    .get(rlimit::RLIMIT_CPU)
                    .expect("a known limit");
                limit.rlim_cur = limit.rlim_cur.max(1) + 1;
                process.limits.set(rlimit::RLIMIT_CPU, limit);
            }
            signals.push((
                Target::Process(pid),
                signal,
                info(signal, sig::SI_KERNEL.cast_signed(), 0, 0),
            ));
        }
        signals
    }

    /// Expires every timer that is due at monotonic `now` and returns the signals to send.
    pub(crate) fn expire_timers(&mut self, now: Timespec) -> Vec<(Target, Signal, Siginfo)> {
        let due: Vec<(Pid, TimerId, Timespec)> = self
            .timed()
            .flat_map(|process| {
                process.timers.timers.iter().filter_map(|(id, timer)| {
                    let read = self.timer_clock(process.pid, timer.clock, now)?;
                    timer
                        .expiry
                        .is_some_and(|at| at <= read)
                        .then_some((process.pid, *id, read))
                })
            })
            .collect();
        let mut signals = Vec::new();
        for (pid, id, read) in due {
            let Some(timer) = self
                .get_mut(pid)
                .and_then(|process| process.timers.get_mut(id))
            else {
                continue;
            };
            let Some(count) = timer.expire(read) else {
                continue;
            };
            let expired = i32::try_from(count).unwrap_or(i32::MAX);
            match timer.notify {
                Notify::None => {}
                Notify::Interval(signal) => signals.push((
                    Target::Process(pid),
                    signal,
                    info(signal, sig::SI_KERNEL.cast_signed(), 0, 0),
                )),
                Notify::Signal {
                    signal,
                    value,
                    task,
                } => {
                    let TimerId::Posix(number) = id else {
                        continue;
                    };
                    // While its last signal is pending the timer sends no other: that one
                    // stands for these expirations too.
                    let pending = match task {
                        Some(task) => self.task_mut(task).map(|task| &mut task.pending),
                        None => self.get_mut(pid).map(|process| &mut process.shared),
                    };
                    if pending.is_some_and(|pending| pending.overran(number, expired)) {
                        continue;
                    }
                    // `si_tid`, `si_overrun` and `si_value` lie where `kill`'s pid, uid and
                    // status do.
                    let sent = Siginfo {
                        si_signo: signal.raw(),
                        si_code: sig::SI_TIMER,
                        si_pid: number,
                        si_uid: i32::try_from(count - 1).unwrap_or(i32::MAX).cast_unsigned(),
                        si_status: (value & 0xffff_ffff) as u32 as i32,
                        si_value_high: (value >> 32) as u32 as i32,
                        ..Siginfo::default()
                    };
                    let target = task.map_or(Target::Process(pid), Target::Task);
                    signals.push((target, signal, sent));
                }
            }
        }
        signals
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(tv_sec: i64, tv_nsec: i64) -> Timespec {
        Timespec { tv_sec, tv_nsec }
    }

    #[test]
    fn a_timer_without_an_interval_expires_once() {
        let mut timer = Timer::new(Clock::Monotonic, Notify::None);
        timer.expiry = Some(at(5, 0));
        assert_eq!(timer.expire(at(4, 999_999_999)), None);
        assert_eq!(timer.expire(at(5, 0)), Some(1));
        assert_eq!(timer.expiry, None);
        assert_eq!(timer.expire(at(9, 0)), None);
    }

    #[test]
    fn an_interval_timer_counts_what_it_missed_and_keeps_its_phase() {
        let mut timer = Timer::new(Clock::Monotonic, Notify::None);
        timer.expiry = Some(at(1, 0));
        timer.interval = at(0, 300_000_000);
        // Due at 1.0, 1.3, 1.6, 1.9: four by 2.0, and the next is 2.2.
        assert_eq!(timer.expire(at(2, 0)), Some(4));
        assert_eq!(timer.expiry, Some(at(2, 200_000_000)));
        assert_eq!(timer.expire(at(2, 200_000_000)), Some(1));
        assert_eq!(timer.expiry, Some(at(2, 500_000_000)));
    }

    #[test]
    fn time_left_is_zero_only_while_disarmed() {
        let mut timer = Timer::new(Clock::Monotonic, Notify::None);
        assert_eq!(timer.left(at(3, 0)), at(0, 0));
        timer.expiry = Some(at(5, 500));
        assert_eq!(timer.left(at(3, 0)), at(2, 500));
        assert_eq!(timer.left(at(7, 0)), at(0, 1));
    }

    #[test]
    fn ids_are_the_lowest_free_ones_and_exec_keeps_the_interval_timers() {
        let mut timers = Timers::default();
        let timer = Timer::new(Clock::Monotonic, Notify::None);
        for _ in 0..3 {
            let id = timers.free_id().unwrap();
            timers.insert(TimerId::Posix(id), timer);
        }
        timers.remove(TimerId::Posix(1));
        assert_eq!(timers.free_id(), Some(1));
        timers.insert(TimerId::Real, timer);
        timers.exec();
        assert!(timers.get(TimerId::Real).is_some());
        assert!(timers.get(TimerId::Posix(0)).is_none());
        assert_eq!(timers.free_id(), Some(0));
    }
}
