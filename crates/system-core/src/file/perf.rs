//! A counter `perf_event_open` made: a software count of one thread, read as a number.

use crate::task::TaskId;

/// What a counter counts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Source {
    /// Nanoseconds the thread ran: `PERF_COUNT_SW_TASK_CLOCK`, and `CPU_CLOCK` of a thread.
    Clock,
    /// Times the thread gave up its processor: `PERF_COUNT_SW_CONTEXT_SWITCHES`.
    Switches,
    /// An event that never happens here: page faults, migrations and the like.
    Nothing,
}

/// The count of the source and the nanoseconds the thread has run, at one moment.
pub(crate) type Reading = (u64, u64);

#[derive(Debug)]
pub(crate) struct Counter {
    pub(crate) task: TaskId,
    pub(crate) source: Source,
    /// `PERF_FORMAT_*`: what `read` gives after the count.
    pub(crate) read_format: u64,
    pub(crate) id: u64,
    enabled: bool,
    /// Counted, and run, in the stretches that ended.
    banked: Reading,
    /// The reading when the current stretch began.
    since: Reading,
    /// The last reading taken: what a counter of a thread that ended stays at.
    seen: Reading,
}

impl Counter {
    pub(crate) fn new(
        task: TaskId,
        source: Source,
        read_format: u64,
        id: u64,
        enabled: bool,
        now: Reading,
    ) -> Self {
        Self {
            task,
            source,
            read_format,
            id,
            enabled,
            banked: (0, 0),
            since: now,
            seen: now,
        }
    }

    /// Takes the thread's reading; a thread that ended has none, and the last one stays.
    pub(crate) fn see(&mut self, now: Option<Reading>) {
        if let Some(now) = now {
            self.seen = now;
        }
    }

    /// The count, and the nanoseconds the counter was counting.
    pub(crate) fn value(&self) -> Reading {
        if self.enabled {
            (
                self.banked.0 + self.seen.0.saturating_sub(self.since.0),
                self.banked.1 + self.seen.1.saturating_sub(self.since.1),
            )
        } else {
            self.banked
        }
    }

    pub(crate) fn enable(&mut self) {
        if !self.enabled {
            self.since = self.seen;
            self.enabled = true;
        }
    }

    pub(crate) fn disable(&mut self) {
        self.banked = self.value();
        self.enabled = false;
    }

    /// `PERF_EVENT_IOC_RESET`: the count starts over; the time counted does not.
    pub(crate) fn reset(&mut self) {
        self.banked.1 = self.value().1;
        self.banked.0 = 0;
        self.since = self.seen;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_counter_counts_while_enabled_and_keeps_its_last_reading() {
        let task = TaskId::from_raw(2);
        let mut counter = Counter::new(task, Source::Clock, 0, 1, false, (100, 100));
        counter.see(Some((150, 150)));
        assert_eq!(counter.value(), (0, 0));
        counter.enable();
        counter.see(Some((180, 180)));
        assert_eq!(counter.value(), (30, 30));
        counter.disable();
        counter.see(Some((500, 500)));
        assert_eq!(counter.value(), (30, 30));
        counter.enable();
        counter.see(Some((510, 510)));
        assert_eq!(counter.value(), (40, 40));
        counter.reset();
        counter.see(Some((515, 515)));
        assert_eq!(counter.value(), (5, 45));
        // The thread ended: the count stays.
        counter.see(None);
        assert_eq!(counter.value(), (5, 45));
    }
}
