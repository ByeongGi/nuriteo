//! Sleeping: `nanosleep` and `clock_nanosleep`.

use super::{CallResult, Cx, Stop};
use crate::abi::{ClockId, Errno, Timespec, timer};
use crate::time;

impl Cx<'_> {
    pub(super) fn nanosleep(&mut self, req: Timespec, rem: Option<&mut [u8]>) -> CallResult {
        let req = time::valid(req)?;
        self.deadline(Some(req));
        self.sleep(rem)
    }

    /// `clock_nanosleep`; an absolute wall-clock time becomes a monotonic deadline once, so
    /// later changes of the wall clock do not move it.
    pub(super) fn clock_nanosleep(
        &mut self,
        clock: ClockId,
        flags: i32,
        req: Timespec,
        rem: Option<&mut [u8]>,
    ) -> CallResult {
        let wall = match clock {
            ClockId::Realtime | ClockId::Tai => true,
            ClockId::Monotonic | ClockId::Boottime => false,
            ClockId::ProcessCputime | ClockId::ThreadCputime => return Err(Errno::EINVAL.into()),
            ClockId::MonotonicRaw | ClockId::RealtimeCoarse | ClockId::MonotonicCoarse => {
                return Err(Errno::EOPNOTSUPP.into());
            }
        };
        let req = time::valid(req)?;
        if flags.cast_unsigned() & timer::TIMER_ABSTIME == 0 {
            self.deadline(Some(req));
            return self.sleep(rem);
        }
        if self.state.deadline.is_none() {
            let now = self.host.monotonic();
            let target = if wall {
                time::add(now, time::remaining(req, self.host.now()))
            } else {
                req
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
