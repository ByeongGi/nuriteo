//! Setting the wall clock: `clock_settime`, `settimeofday`, `adjtimex`, `clock_adjtime`.
//!
//! The clock that is set is this kernel's: how far ahead of the host's clock it runs. Timers
//! set to an absolute wall time move with it; a sleep already under way does not.

use super::{Cx, SysResult};
use crate::abi::{Errno, Timespec, clock};
use crate::task::caps::cap;
use crate::time::{self, STA_UNSYNC};

/// `sizeof(struct timex)`.
const TIMEX: usize = 208;
/// Linux `TIME_SETTOD_SEC_MAX`: thirty years short of what a `ktime_t` holds.
const LATEST: i64 = 9_223_372_036 - 30 * 365 * 86_400;
const NANOS: i64 = 1_000_000_000;

const ADJ_OFFSET: u32 = 0x0001;
const ADJ_FREQUENCY: u32 = 0x0002;
const ADJ_MAXERROR: u32 = 0x0004;
const ADJ_ESTERROR: u32 = 0x0008;
const ADJ_STATUS: u32 = 0x0010;
const ADJ_TIMECONST: u32 = 0x0020;
const ADJ_TAI: u32 = 0x0080;
const ADJ_SETOFFSET: u32 = 0x0100;
const ADJ_MICRO: u32 = 0x1000;
const ADJ_NANO: u32 = 0x2000;
const ADJ_TICK: u32 = 0x4000;
/// `ADJ_ADJTIME`: the call is the old `adjtime`.
const ADJ_ADJTIME: u32 = 0x8000;
/// With `ADJ_ADJTIME`: only read what is left of the adjustment.
const ADJ_OFFSET_READONLY: u32 = 0x2000;
const KNOWN: u32 = ADJ_OFFSET
    | ADJ_FREQUENCY
    | ADJ_MAXERROR
    | ADJ_ESTERROR
    | ADJ_STATUS
    | ADJ_TIMECONST
    | ADJ_TAI
    | ADJ_SETOFFSET
    | ADJ_MICRO
    | ADJ_NANO
    | ADJ_TICK
    | ADJ_ADJTIME;
/// Status bits a caller may not set.
const STA_RONLY: i32 = 0xff00;
const STA_NANO: i32 = 0x2000;
const TIME_OK: i64 = 0;
const TIME_ERROR: i64 = 5;
/// Microseconds a tick may be: a tenth either side of `1_000_000 / USER_HZ`.
const TICKS: std::ops::RangeInclusive<i64> = 9_000..=11_000;
/// 500 parts in a million, scaled as `freq` is.
const TOLERANCE: i64 = 500 << 16;

fn long(bytes: &[u8], at: usize) -> i64 {
    i64::from_le_bytes(bytes[at..at + 8].try_into().expect("eight bytes"))
}

fn int(bytes: &[u8], at: usize) -> i32 {
    i32::from_le_bytes(bytes[at..at + 4].try_into().expect("four bytes"))
}

impl Cx<'_> {
    /// `clock_settime`. Only `CLOCK_REALTIME` can be set: Linux answers `EINVAL` for every
    /// other clock it has.
    pub(super) fn clock_settime(&mut self, id: i32, time: Timespec) -> SysResult {
        match id.cast_unsigned() {
            clock::CLOCK_REALTIME => self.set_wall(Some(time), None),
            _ => Err(Errno::EINVAL),
        }
    }

    /// `settimeofday`: `tv` is a `struct timeval` or empty for none.
    pub(super) fn settimeofday(&mut self, tv: &[u8], zone: Option<(i32, i32)>) -> SysResult {
        let time = match tv.len() {
            0 => None,
            16 => {
                let (tv_sec, usec) = (long(tv, 0), long(tv, 8));
                if !(0..=1_000_000).contains(&usec) {
                    return Err(Errno::EINVAL);
                }
                Some(Timespec {
                    tv_sec,
                    tv_nsec: usec * 1000,
                })
            }
            _ => return Err(Errno::EINVAL),
        };
        self.set_wall(time, zone)
    }

    /// Linux `do_sys_settimeofday64`: whether the time can be one, then who asks, then the
    /// timezone, then the time.
    fn set_wall(&mut self, time: Option<Timespec>, zone: Option<(i32, i32)>) -> SysResult {
        if let Some(time) = time
            && (time::valid(time).is_err() || time.tv_sec >= LATEST)
        {
            return Err(Errno::EINVAL);
        }
        if !self.cred().can(cap::SYS_TIME) {
            return Err(Errno::EPERM);
        }
        if let Some((west, dst)) = zone {
            if !(-15 * 60..=15 * 60).contains(&west) {
                return Err(Errno::EINVAL);
            }
            self.vfs.clock.zone = (west, dst);
        }
        if let Some(time) = time {
            // The machine cannot have started before the epoch.
            if time < self.host.monotonic() {
                return Err(Errno::EINVAL);
            }
            let delta = time::nanos(time) - time::nanos(self.now());
            self.step_wall(delta);
        }
        Ok(0)
    }

    /// Moves the wall clock `delta` nanoseconds ahead, and with it what was set to an
    /// absolute wall time.
    fn step_wall(&mut self, delta: i128) {
        self.vfs.clock.ahead += delta;
        self.vfs.timerfds.clock_set(delta, self.woken);
        for process in self.tasks.processes_mut() {
            process.timers.clock_set(delta);
        }
    }

    /// `clock_adjtime`: `adjtimex` for the one clock that can be adjusted.
    pub(super) fn clock_adjtime(&mut self, id: i32, request: &[u8], out: &mut [u8]) -> SysResult {
        match id.cast_unsigned() {
            clock::CLOCK_REALTIME => self.adjtimex(request, out),
            clock::CLOCK_MONOTONIC..=clock::CLOCK_TAI => Err(Errno::EOPNOTSUPP),
            _ => Err(Errno::EINVAL),
        }
    }

    /// `adjtimex`: `request` and `out` are `struct timex`. What a caller sets is kept and
    /// reported back, and `ADJ_SETOFFSET` steps the clock. No offset is slewed in: the clock
    /// runs as the host's does.
    pub(super) fn adjtimex(&mut self, request: &[u8], out: &mut [u8]) -> SysResult {
        if request.len() != TIMEX {
            return Err(Errno::EINVAL);
        }
        let modes = int(request, 0).cast_unsigned();
        let able = self.cred().can(cap::SYS_TIME);
        if modes & ADJ_ADJTIME != 0 {
            if modes & ADJ_OFFSET == 0 {
                return Err(Errno::EINVAL);
            }
            if modes & ADJ_OFFSET_READONLY == 0 && !able {
                return Err(Errno::EPERM);
            }
        } else {
            if modes != 0 && !able {
                return Err(Errno::EPERM);
            }
            if modes & !KNOWN != 0 {
                return Err(Errno::EINVAL);
            }
            if modes & ADJ_TICK != 0 && !TICKS.contains(&long(request, 88)) {
                return Err(Errno::EINVAL);
            }
            let mut step = None;
            if modes & ADJ_SETOFFSET != 0 {
                let (sec, part) = (long(request, 72), long(request, 80));
                let nsec = if modes & ADJ_NANO != 0 {
                    part
                } else {
                    part.saturating_mul(1000)
                };
                if !(0..NANOS).contains(&nsec) {
                    return Err(Errno::EINVAL);
                }
                let delta = i128::from(sec) * i128::from(NANOS) + i128::from(nsec);
                let after = time::shift(self.now(), delta);
                if after < self.host.monotonic() || after.tv_sec >= LATEST {
                    return Err(Errno::EINVAL);
                }
                step = Some(delta);
            }
            let kept = &mut self.vfs.clock;
            if modes & ADJ_FREQUENCY != 0 {
                kept.freq = long(request, 16).clamp(-TOLERANCE, TOLERANCE);
            }
            if modes & ADJ_MAXERROR != 0 {
                kept.maxerror = long(request, 24);
            }
            if modes & ADJ_ESTERROR != 0 {
                kept.esterror = long(request, 32);
            }
            if modes & ADJ_STATUS != 0 {
                kept.status = (kept.status & STA_RONLY) | (int(request, 40) & !STA_RONLY);
            }
            if modes & ADJ_NANO != 0 {
                kept.status |= STA_NANO;
            }
            if modes & ADJ_MICRO != 0 {
                kept.status &= !STA_NANO;
            }
            if modes & ADJ_TIMECONST != 0 {
                kept.constant = long(request, 48).clamp(0, 10);
            }
            if modes & ADJ_TAI != 0 && long(request, 48) >= 0 {
                kept.tai = i32::try_from(long(request, 48)).unwrap_or(i32::MAX);
            }
            if modes & ADJ_TICK != 0 {
                kept.tick = long(request, 88);
            }
            if let Some(delta) = step {
                self.step_wall(delta);
            }
        }
        let now = self.now();
        let kept = &self.vfs.clock;
        out.fill(0);
        let mut put = |at: usize, value: i64| out[at..at + 8].copy_from_slice(&value.to_le_bytes());
        put(0, i64::from(modes));
        put(16, kept.freq);
        put(24, kept.maxerror);
        put(32, kept.esterror);
        put(40, i64::from(kept.status.cast_unsigned()));
        put(48, kept.constant);
        put(56, 1);
        put(64, TOLERANCE);
        put(72, now.tv_sec);
        put(
            80,
            if kept.status & STA_NANO != 0 {
                now.tv_nsec
            } else {
                now.tv_nsec / 1000
            },
        );
        put(88, kept.tick);
        put(160, i64::from(kept.tai));
        Ok(if kept.status & STA_UNSYNC != 0 {
            TIME_ERROR
        } else {
            TIME_OK
        })
    }
}
