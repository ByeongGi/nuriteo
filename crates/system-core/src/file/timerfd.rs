//! timerfd: a timer whose expirations a read counts.
//!
//! The timer does not run by itself: the kernel's tick expires every timerfd that is due and
//! wakes its readers, and a read or `timerfd_gettime` first counts what is due at that moment.

use std::cell::RefCell;
use std::rc::{Rc, Weak};

use crate::abi::{Timespec, epoll};
use crate::time;
use crate::wait::{FileId, Queues, WaitKey};

const SECOND: i128 = 1_000_000_000;

fn nanos(time: Timespec) -> i128 {
    i128::from(time.tv_sec) * SECOND + i128::from(time.tv_nsec)
}

fn from_nanos(nanos: i128) -> Timespec {
    Timespec {
        tv_sec: i64::try_from(nanos / SECOND).unwrap_or(i64::MAX),
        tv_nsec: i64::try_from(nanos % SECOND).expect("less than a second"),
    }
}

#[derive(Debug)]
pub(crate) struct TimerFd {
    pub(crate) queues: Queues,
    /// Made on a wall clock: an absolute time it is set to is a wall time.
    pub(crate) wall: bool,
    /// How far its clock was ahead of the machine's where it was made: a time namespace says.
    pub(crate) ahead: Timespec,
    /// The time between expirations; zero for a timer that expires once.
    pub(crate) interval: Timespec,
    /// When it next expires, in monotonic time; `None` while disarmed.
    pub(crate) expiry: Option<Timespec>,
    /// Expirations no read has taken.
    pub(crate) count: u64,
    /// Set to an absolute wall time: it moves when the wall clock is set.
    pub(crate) absolute: bool,
    /// `TFD_TIMER_CANCEL_ON_SET` on such a timer.
    pub(crate) cancel: bool,
    /// The wall clock was set since: the next read fails with `ECANCELED`.
    pub(crate) cancelled: bool,
}

impl TimerFd {
    pub(crate) fn new(id: FileId, wall: bool) -> Self {
        Self {
            queues: Queues::new(id),
            wall,
            ahead: Timespec::default(),
            interval: Timespec::default(),
            expiry: None,
            count: 0,
            absolute: false,
            cancel: false,
            cancelled: false,
        }
    }

    /// Readiness as epoll bits: readable once it has expired.
    pub(crate) fn poll(&self) -> u32 {
        if self.count > 0 || self.cancelled {
            epoll::EPOLLIN | epoll::EPOLLRDNORM
        } else {
            0
        }
    }

    /// Counts the expirations up to monotonic `now` and arms it for the next one, or disarms
    /// it. Returns whether there was one.
    pub(crate) fn expire(&mut self, now: Timespec) -> bool {
        let Some(at) = self.expiry.filter(|at| *at <= now) else {
            return false;
        };
        let step = nanos(self.interval);
        if step == 0 {
            self.expiry = None;
            self.count = self.count.saturating_add(1);
            return true;
        }
        let count = (nanos(now) - nanos(at)) / step + 1;
        self.expiry = Some(from_nanos(nanos(at) + count * step));
        self.count = self
            .count
            .saturating_add(u64::try_from(count).unwrap_or(u64::MAX));
        true
    }

    /// Time until it next expires at monotonic `now`; zero while disarmed.
    pub(crate) fn left(&self, now: Timespec) -> Timespec {
        match self.expiry {
            Some(at) if at > now => time::remaining(at, now),
            _ => Timespec::default(),
        }
    }
}

/// Every timerfd that is open, for the tick to expire.
#[derive(Debug, Default)]
pub(crate) struct TimerFds {
    open: Vec<Weak<RefCell<TimerFd>>>,
}

impl TimerFds {
    pub(crate) fn add(&mut self, timer: &Rc<RefCell<TimerFd>>) {
        self.open.retain(|timer| timer.strong_count() > 0);
        self.open.push(Rc::downgrade(timer));
    }

    /// Expires what is due at monotonic `now`; the readers to wake go to `woken`.
    pub(crate) fn expire(&mut self, now: Timespec, woken: &mut Vec<WaitKey>) {
        self.open.retain(|timer| {
            let Some(timer) = timer.upgrade() else {
                return false;
            };
            let mut timer = timer.borrow_mut();
            if timer.expire(now) {
                timer.queues.wake_readers(woken);
            }
            true
        });
    }

    /// The wall clock went `delta` nanoseconds ahead: timers set to an absolute wall time are
    /// due that much sooner, and those that asked hear of it.
    pub(crate) fn clock_set(&mut self, delta: i128, woken: &mut Vec<WaitKey>) {
        for timer in self.open.iter().filter_map(Weak::upgrade) {
            let mut timer = timer.borrow_mut();
            if !timer.absolute {
                continue;
            }
            timer.expiry = timer.expiry.map(|at| time::shift(at, -delta));
            if timer.cancel {
                timer.cancelled = true;
                timer.queues.wake_readers(woken);
            }
        }
    }

    /// The monotonic time at which one is next due.
    pub(crate) fn next(&self) -> Option<Timespec> {
        self.open
            .iter()
            .filter_map(|timer| timer.upgrade()?.borrow().expiry)
            .min()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(tv_sec: i64, tv_nsec: i64) -> Timespec {
        Timespec { tv_sec, tv_nsec }
    }

    #[test]
    fn an_interval_counts_what_passed_and_keeps_its_phase() {
        let mut timer = TimerFd::new(FileId(1), false);
        timer.expiry = Some(at(10, 0));
        timer.interval = at(2, 0);
        assert!(!timer.expire(at(9, 999_999_999)));
        assert!(timer.expire(at(15, 0)));
        assert_eq!((timer.count, timer.expiry), (3, Some(at(16, 0))));
        assert_eq!(timer.left(at(15, 500_000_000)), at(0, 500_000_000));
    }

    #[test]
    fn a_timer_without_an_interval_expires_once() {
        let mut timer = TimerFd::new(FileId(1), false);
        timer.expiry = Some(at(1, 0));
        assert!(timer.expire(at(1, 0)));
        assert!(!timer.expire(at(5, 0)));
        assert_eq!((timer.count, timer.expiry), (1, None));
        assert_eq!(timer.left(at(5, 0)), at(0, 0));
    }
}
