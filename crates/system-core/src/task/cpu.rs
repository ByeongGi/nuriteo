//! CPU time as the kernel sees it: a thread runs except while a call of its is parked in the
//! sync slot, where its runner waits for the reply. Of that time the part in which the kernel
//! worked on a call of the thread is its system time, and the rest its user time.
//!
//! The time starts with the first call of the thread's runner, and again with that of a runner
//! an `execve` put in its place. Until then the host sets up a
//! worker for it, which takes as long as the machine is busy and is nothing the program does.

use crate::abi::Timespec;
use crate::time::{add, remaining};

/// CPU time, and how much of it was in the kernel.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct CpuTime {
    pub(crate) total: Timespec,
    pub(crate) system: Timespec,
}

impl CpuTime {
    pub(crate) fn user(self) -> Timespec {
        remaining(self.total, self.system)
    }

    /// What was used after `earlier`, a time of the same threads.
    pub(crate) fn since(self, earlier: Self) -> Self {
        Self {
            total: remaining(self.total, earlier.total),
            system: remaining(self.system, earlier.system),
        }
    }

    pub(crate) fn plus(self, other: Self) -> Self {
        Self {
            total: add(self.total, other.total),
            system: add(self.system, other.system),
        }
    }
}

/// What a thread is at, as its CPU time goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stretch {
    /// Its runner has not called yet.
    Starting,
    /// It runs, since then.
    Running(Timespec),
    Parked,
}

/// The CPU time of one thread.
#[derive(Debug, Clone, Copy)]
pub(crate) struct CpuClock {
    /// Time run before the current stretch, and time in the kernel before the current call.
    banked: CpuTime,
    stretch: Stretch,
    /// When the kernel took up the call it is at; `None` outside a call and while parked, so a
    /// stretch in the kernel is always within one of running.
    called_at: Option<Timespec>,
    /// Times the thread parked, which Linux counts as voluntary context switches.
    pub(crate) parks: u64,
    /// Instructions the runners counted that an `execve` replaced since.
    pub(crate) instructions: u64,
}

impl CpuClock {
    pub(crate) fn new() -> Self {
        Self {
            banked: CpuTime::default(),
            stretch: Stretch::Starting,
            called_at: None,
            parks: 0,
            instructions: 0,
        }
    }

    /// The kernel takes up a call of the thread.
    pub(crate) fn enter(&mut self, now: Timespec) {
        if self.stretch == Stretch::Starting {
            self.stretch = Stretch::Running(now);
        }
        if !self.is_parked() {
            self.called_at = Some(now);
        }
    }

    /// The kernel is done with the call, unless the thread parked in it.
    pub(crate) fn leave(&mut self, now: Timespec) {
        if let Some(at) = self.called_at.take() {
            self.banked.system = add(self.banked.system, remaining(now, at));
        }
    }

    pub(crate) fn park(&mut self, now: Timespec) {
        self.leave(now);
        if let Stretch::Running(since) = self.stretch {
            self.banked.total = add(self.banked.total, remaining(now, since));
            self.parks += 1;
        }
        self.stretch = Stretch::Parked;
    }

    /// The thread's runner was replaced (`execve`): the next has to start.
    pub(crate) fn replaced(&mut self, now: Timespec) {
        self.banked = self.used(now);
        self.called_at = None;
        self.stretch = Stretch::Starting;
    }

    pub(crate) fn resume(&mut self, now: Timespec) {
        if self.is_parked() {
            self.stretch = Stretch::Running(now);
        }
    }

    pub(crate) fn is_parked(&self) -> bool {
        self.stretch == Stretch::Parked
    }

    /// Time run up to `now`.
    pub(crate) fn used(&self, now: Timespec) -> CpuTime {
        let stretch = match self.stretch {
            Stretch::Running(since) => remaining(now, since),
            Stretch::Starting | Stretch::Parked => Timespec::default(),
        };
        self.banked.plus(CpuTime {
            total: stretch,
            system: self
                .called_at
                .map_or_else(Timespec::default, |at| remaining(now, at)),
        })
    }
}

/// The load averages: how many threads ran, damped over one, five and fifteen minutes.
///
/// Linux counts the runnable threads every five seconds and folds the count into each average
/// (`calc_load`). The kernel has no clock that calls it, so it folds when a thread's state
/// changes and when the averages are read, for every five seconds gone by since it last did:
/// between two changes the count is the same, so nothing is lost by folding late.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Load {
    averages: [f64; 3],
    /// The end of the last five seconds folded in.
    at: Timespec,
}

/// `LOAD_FREQ`: the seconds between two counts.
const LOAD_GAP: i64 = 5;
/// The seconds each average is damped over.
const LOAD_SPANS: [f64; 3] = [60.0, 300.0, 900.0];

impl Load {
    pub(crate) fn started(now: Timespec) -> Self {
        Self {
            averages: [0.0; 3],
            at: now,
        }
    }

    /// Whether five seconds have gone by since the last count.
    pub(crate) fn is_due(&self, now: Timespec) -> bool {
        now.tv_sec - self.at.tv_sec >= LOAD_GAP && remaining(now, self.at).tv_sec >= LOAD_GAP
    }

    /// Folds in `running` threads for every five seconds between the last count and `now`.
    pub(crate) fn fold(&mut self, now: Timespec, running: usize) {
        let counts = remaining(now, self.at).tv_sec / LOAD_GAP;
        if counts <= 0 {
            return;
        }
        self.at.tv_sec += counts * LOAD_GAP;
        // Both are far below 2^52, where a float holds every whole number.
        #[expect(clippy::cast_precision_loss, reason = "small counts")]
        let (seconds, running) = ((counts * LOAD_GAP) as f64, running as f64);
        for (average, span) in self.averages.iter_mut().zip(LOAD_SPANS) {
            let kept = (-seconds / span).exp();
            *average = *average * kept + running * (1.0 - kept);
        }
    }

    /// The averages at `now`, with `running` threads since the last count.
    pub(crate) fn averages(&self, now: Timespec, running: usize) -> [f64; 3] {
        let mut load = *self;
        load.fold(now, running);
        load.averages
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(seconds: i64) -> Timespec {
        Timespec {
            tv_sec: seconds,
            tv_nsec: 0,
        }
    }

    #[test]
    fn time_in_a_call_is_system_time_until_the_thread_parks() {
        let mut clock = CpuClock::new();
        let split = |clock: &CpuClock, now| {
            let used = clock.used(at(now));
            (used.user().tv_sec, used.system.tv_sec)
        };
        assert_eq!(split(&clock, 5), (0, 0), "its runner has not called yet");
        clock.enter(at(8));
        clock.leave(at(8));
        clock.enter(at(11));
        assert_eq!(split(&clock, 13), (3, 2), "a call sees itself");
        clock.leave(at(14));
        assert_eq!(split(&clock, 18), (7, 3));
        // One that waits is charged up to where it does, and for nothing until it goes on.
        clock.enter(at(18));
        clock.park(at(19));
        clock.leave(at(23));
        clock.enter(at(24));
        clock.leave(at(25));
        assert_eq!(split(&clock, 28), (7, 4));
        clock.resume(at(28));
        assert_eq!(split(&clock, 29), (8, 4));
        // A new runner takes its time to start, and that is not the thread's.
        clock.enter(at(30));
        clock.replaced(at(31));
        assert_eq!(split(&clock, 40), (9, 5));
        clock.enter(at(50));
        clock.leave(at(51));
        assert_eq!(split(&clock, 52), (10, 6));
    }

    #[test]
    fn a_thread_that_runs_brings_the_averages_toward_one() {
        let mut load = Load::started(at(0));
        assert!(!load.is_due(at(4)));
        assert!(load.is_due(at(5)));
        load.fold(at(60), 1);
        let [one, five, fifteen] = load.averages(at(60), 1);
        // After a minute the one-minute average is 1 - 1/e.
        assert!((one - 0.632).abs() < 0.001, "{one}");
        assert!(five < one && fifteen < five);
        // Folding once for a long while is folding every five seconds of it.
        let mut stepped = Load::started(at(0));
        for second in (5..=60).step_by(5) {
            stepped.fold(at(second), 1);
        }
        assert!((stepped.averages(at(60), 1)[0] - one).abs() < 1e-9);
        // Idle, it falls again; less than five seconds more change nothing.
        let later = load.averages(at(600), 0);
        assert!(later[0] < 0.001 && later[2] > 0.03, "{later:?}");
        assert_eq!(load.averages(at(64), 9), load.averages(at(60), 1));
    }
}
