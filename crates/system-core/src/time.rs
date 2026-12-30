//! `timespec` arithmetic for deadlines, timeouts, and remaining time.

use crate::abi::{Errno, Timespec};

const NANOS: i64 = 1_000_000_000;

/// Linux `USER_HZ`: the tick rate `times` and `/proc` report times in.
pub(crate) const USER_HZ: i64 = 100;

/// A span in `USER_HZ` ticks, rounded down.
pub(crate) fn ticks(span: Timespec) -> i64 {
    span.tv_sec * USER_HZ + span.tv_nsec / (NANOS / USER_HZ)
}

/// A `timespec` a caller passed as a duration or an absolute time, as Linux `timespec64_valid`
/// accepts it.
///
/// # Errors
///
/// `EINVAL` for a negative second count or nanoseconds outside `0..1_000_000_000`.
pub(crate) fn valid(time: Timespec) -> Result<Timespec, Errno> {
    if time.tv_sec < 0 || !(0..NANOS).contains(&time.tv_nsec) {
        return Err(Errno::EINVAL);
    }
    Ok(time)
}

/// `start + span`, saturating at the largest representable time.
pub(crate) fn add(start: Timespec, span: Timespec) -> Timespec {
    let nanos = start.tv_nsec + span.tv_nsec;
    let carry = nanos / NANOS;
    match start
        .tv_sec
        .checked_add(span.tv_sec)
        .and_then(|sec| sec.checked_add(carry))
    {
        Some(tv_sec) => Timespec {
            tv_sec,
            tv_nsec: nanos % NANOS,
        },
        None => Timespec {
            tv_sec: i64::MAX,
            tv_nsec: NANOS - 1,
        },
    }
}

/// `end - start`, or zero when `end` is not after `start`.
pub(crate) fn remaining(end: Timespec, start: Timespec) -> Timespec {
    if end <= start {
        return Timespec::default();
    }
    let mut tv_sec = end.tv_sec - start.tv_sec;
    let mut tv_nsec = end.tv_nsec - start.tv_nsec;
    if tv_nsec < 0 {
        tv_sec -= 1;
        tv_nsec += NANOS;
    }
    Timespec { tv_sec, tv_nsec }
}

/// `time - span`, which may be before zero.
pub(crate) fn before(time: Timespec, span: Timespec) -> Timespec {
    let mut tv_sec = time.tv_sec.saturating_sub(span.tv_sec);
    let mut tv_nsec = time.tv_nsec - span.tv_nsec;
    if tv_nsec < 0 {
        tv_sec = tv_sec.saturating_sub(1);
        tv_nsec += NANOS;
    }
    Timespec { tv_sec, tv_nsec }
}

/// Nanoseconds in `time`.
pub(crate) fn nanos(time: Timespec) -> i128 {
    i128::from(time.tv_sec) * i128::from(NANOS) + i128::from(time.tv_nsec)
}

/// `time` moved `by` nanoseconds, no earlier than zero and no later than the largest time.
pub(crate) fn shift(time: Timespec, by: i128) -> Timespec {
    let moved = (nanos(time) + by).max(0);
    let second = i128::from(NANOS);
    match i64::try_from(moved / second) {
        Ok(tv_sec) => Timespec {
            tv_sec,
            tv_nsec: i64::try_from(moved % second).expect("less than a second"),
        },
        Err(_) => Timespec {
            tv_sec: i64::MAX,
            tv_nsec: NANOS - 1,
        },
    }
}

/// `STA_UNSYNC`: nothing disciplines the clock.
pub(crate) const STA_UNSYNC: i32 = 0x40;

/// The wall clock as programs set it, and what `adjtimex` keeps for them.
#[derive(Debug)]
pub(crate) struct WallClock {
    /// Nanoseconds the clock runs ahead of the host's.
    pub(crate) ahead: i128,
    /// `tz_minuteswest` and `tz_dsttime`, as `settimeofday` left them.
    pub(crate) zone: (i32, i32),
    pub(crate) freq: i64,
    pub(crate) maxerror: i64,
    pub(crate) esterror: i64,
    pub(crate) status: i32,
    pub(crate) constant: i64,
    pub(crate) tick: i64,
    pub(crate) tai: i32,
}

impl Default for WallClock {
    /// As Linux boots: unsynchronized, sixteen seconds of possible error.
    fn default() -> Self {
        Self {
            ahead: 0,
            zone: (0, 0),
            freq: 0,
            maxerror: 16_000_000,
            esterror: 16_000_000,
            status: STA_UNSYNC,
            constant: 2,
            tick: 1_000_000 / USER_HZ,
            tai: 0,
        }
    }
}

impl WallClock {
    /// The wall time when the host's clock reads `host`.
    pub(crate) fn at(&self, host: Timespec) -> Timespec {
        shift(host, self.ahead)
    }
}

/// A millisecond timeout as a `timespec`.
pub(crate) fn from_millis(millis: i32) -> Timespec {
    let millis = i64::from(millis);
    Timespec {
        tv_sec: millis / 1000,
        tv_nsec: (millis % 1000) * 1_000_000,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ts(tv_sec: i64, tv_nsec: i64) -> Timespec {
        Timespec { tv_sec, tv_nsec }
    }

    #[test]
    fn add_carries_and_saturates() {
        assert_eq!(
            add(ts(1, 600_000_000), ts(0, 700_000_000)),
            ts(2, 300_000_000)
        );
        assert_eq!(add(ts(i64::MAX, 0), ts(1, 0)), ts(i64::MAX, NANOS - 1));
    }

    #[test]
    fn remaining_borrows_and_clamps() {
        assert_eq!(remaining(ts(2, 100), ts(1, 200)), ts(0, NANOS - 100));
        assert_eq!(remaining(ts(1, 0), ts(2, 0)), ts(0, 0));
    }

    #[test]
    fn ticks_round_down_at_user_hz() {
        assert_eq!(ticks(ts(2, 999_999_999)), 299);
        assert_eq!(ticks(ts(0, 10_000_000)), 1);
    }

    #[test]
    fn validation_follows_timespec64_valid() {
        assert_eq!(valid(ts(-1, 0)), Err(Errno::EINVAL));
        assert_eq!(valid(ts(0, NANOS)), Err(Errno::EINVAL));
        assert_eq!(valid(ts(0, -1)), Err(Errno::EINVAL));
        assert_eq!(valid(ts(5, 0)), Ok(ts(5, 0)));
    }
}
