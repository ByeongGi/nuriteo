//! Sleeping: `nanosleep` and `clock_nanosleep`.

use super::{CallResult, Cx, Stop};
use crate::abi::{Errno, Timespec, clock, timer};
use crate::task::caps::cap;
use crate::time;

impl Cx<'_> {
    pub(super) fn nanosleep(&mut self, req: Timespec, rem: Option<&mut [u8]>) -> CallResult {
        let req = time::valid(req)?;
        self.deadline(Some(req));
        self.sleep(rem)
    }

    /// `clock_nanosleep`; an absolute wall-clock time becomes a monotonic deadline once, so
    /// later changes of the wall clock do not move it. The process CPU clock sleeps like the
    /// monotonic clock.
    pub(super) fn clock_nanosleep(
        &mut self,
        clock: i32,
        flags: i32,
        req: Timespec,
        rem: Option<&mut [u8]>,
    ) -> CallResult {
        let able = self.cred().can(cap::WAKE_ALARM);
        let wall = match u32::try_from(clock).map_err(|_| Errno::EINVAL)? {
            clock::CLOCK_REALTIME | clock::CLOCK_TAI => true,
            clock::CLOCK_MONOTONIC | clock::CLOCK_BOOTTIME | clock::CLOCK_PROCESS_CPUTIME_ID => {
                false
            }
            clock::CLOCK_THREAD_CPUTIME_ID
            | clock::CLOCK_MONOTONIC_RAW
            | clock::CLOCK_REALTIME_COARSE
            | clock::CLOCK_MONOTONIC_COARSE => return Err(Errno::EOPNOTSUPP.into()),
            clock::CLOCK_REALTIME_ALARM if able => true,
            clock::CLOCK_BOOTTIME_ALARM if able => false,
            clock::CLOCK_REALTIME_ALARM | clock::CLOCK_BOOTTIME_ALARM => {
                return Err(Errno::EPERM.into());
            }
            _ => return Err(Errno::EINVAL.into()),
        };
        let req = time::valid(req)?;
        if flags.cast_unsigned() & timer::TIMER_ABSTIME == 0 {
            self.deadline(Some(req));
            return self.sleep(rem);
        }
        if self.state.deadline.is_none() {
            let now = self.host.monotonic();
            let target = if wall {
                time::add(now, time::remaining(req, self.now()))
            } else {
                time::before(req, self.ahead_of(clock))
            };
            self.state.deadline = Some(target);
        }
        self.sleep(None)
    }

    /// Waits for the call's deadline; an interrupted sleep reports the time left in `rem`.
    fn sleep(&mut self, rem: Option<&mut [u8]>) -> CallResult {
        if self.expired() {
            return Ok(0);
        }
        if self.state.interrupted {
            if let Some(rem) = rem {
                let deadline = self.state.deadline.expect("sleeps have a deadline");
                time::remaining(deadline, self.host.monotonic()).encode(rem);
            }
            return Err(Errno::EINTR.into());
        }
        Err(Stop::Block(Vec::new()))
    }
}
