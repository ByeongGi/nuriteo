//! Timers: `timer_create` and its calls, `setitimer` and `getitimer`.

use std::cell::RefCell;
use std::rc::Rc;

use super::{CallResult, Cx, Stop, SysResult};
use crate::abi::{
    Cloexec, Errno, Fd, Itimerspec, Itimerval, OpenFlags, Sigevent, Timespec, clock, open,
    signal as sig, timer as flags,
};
use crate::file::timerfd::TimerFd;
use crate::file::{FileKind, OpenFile};
use crate::task::TaskId;
use crate::task::caps::cap;
use crate::task::signal::Signal;
use crate::task::timer::{Clock, Notify, Timer, TimerId};
use crate::time;
use crate::wait::WaitKey;

const MICROS: i64 = 1_000_000;

fn spec(sec: i64, nsec: i64) -> Result<Timespec, Errno> {
    time::valid(Timespec {
        tv_sec: sec,
        tv_nsec: nsec,
    })
}

fn micros(sec: i64, usec: i64) -> Result<Timespec, Errno> {
    if !(0..MICROS).contains(&usec) {
        return Err(Errno::EINVAL);
    }
    spec(sec, usec * 1000)
}

fn interval_timer(which: i32) -> Result<(TimerId, Timer), Errno> {
    let signal = |raw: u32| Signal::new(raw.cast_signed()).expect("a standard signal");
    let (id, clock, signal) = match u32::try_from(which).map_err(|_| Errno::EINVAL)? {
        flags::ITIMER_REAL => (TimerId::Real, Clock::Monotonic, signal(sig::SIGALRM)),
        // The kernel does not tell user time from system time: both count the CPU time.
        flags::ITIMER_VIRTUAL => (TimerId::Virtual, Clock::Process, signal(sig::SIGVTALRM)),
        flags::ITIMER_PROF => (TimerId::Prof, Clock::Process, signal(sig::SIGPROF)),
        _ => return Err(Errno::EINVAL),
    };
    Ok((id, Timer::new(clock, Notify::Interval(signal))))
}

impl Cx<'_> {
    /// What `clock` reads now for the calling process.
    fn timer_now(&self, clock: Clock) -> Timespec {
        self.tasks
            .timer_clock(self.pid, clock, self.host.monotonic())
            .unwrap_or_default()
    }

    /// The time left and the interval of timer `id`, zero for one that was never set.
    fn timer_state(&self, id: TimerId) -> Option<(Timespec, Timespec)> {
        let timer = *self.proc().timers.get(id)?;
        Some((timer.left(self.timer_now(timer.clock)), timer.interval))
    }

    pub(super) fn timer_create(
        &mut self,
        clockid: i32,
        sevp: Option<Sigevent>,
        out: &mut [u8],
    ) -> SysResult {
        // The machine never sleeps, so a clock that would wake it is the clock it is named for.
        let able = self.cred().can(cap::WAKE_ALARM);
        let (clock, wall) = match u32::try_from(clockid).map_err(|_| Errno::EINVAL)? {
            clock::CLOCK_REALTIME | clock::CLOCK_TAI => (Clock::Monotonic, true),
            clock::CLOCK_MONOTONIC | clock::CLOCK_BOOTTIME => (Clock::Monotonic, false),
            clock::CLOCK_PROCESS_CPUTIME_ID => (Clock::Process, false),
            clock::CLOCK_THREAD_CPUTIME_ID => (Clock::Thread(self.task), false),
            clock::CLOCK_REALTIME_ALARM if able => (Clock::Monotonic, true),
            clock::CLOCK_BOOTTIME_ALARM if able => (Clock::Monotonic, false),
            clock::CLOCK_REALTIME_ALARM | clock::CLOCK_BOOTTIME_ALARM => {
                return Err(Errno::EPERM);
            }
            _ => return Err(Errno::EINVAL),
        };
        let id = self.proc().timers.free_id().ok_or(Errno::EAGAIN)?;
        let notify = match sevp {
            None => Notify::Signal {
                signal: Signal::new(sig::SIGALRM.cast_signed()).expect("a standard signal"),
                value: u64::from(id.cast_unsigned()),
                task: None,
            },
            Some(event) => {
                let signal = || Signal::new(event.sigev_signo).ok_or(Errno::EINVAL);
                match event.sigev_notify.cast_unsigned() {
                    sig::SIGEV_NONE => Notify::None,
                    sig::SIGEV_SIGNAL => Notify::Signal {
                        signal: signal()?,
                        value: event.sigev_value,
                        task: None,
                    },
                    sig::SIGEV_THREAD_ID => {
                        let task = u32::try_from(event.sigev_notify_thread_id)
                            .ok()
                            .map(|tid| TaskId::from_raw(self.pid_in(tid)))
                            .filter(|task| self.tasks.pid_of(*task) == Some(self.pid))
                            .ok_or(Errno::EINVAL)?;
                        Notify::Signal {
                            signal: signal()?,
                            value: event.sigev_value,
                            task: Some(task),
                        }
                    }
                    _ => return Err(Errno::EINVAL),
                }
            }
        };
        let timer = Timer {
            wall,
            ahead: self.ahead_of(clockid),
            ..Timer::new(clock, notify)
        };
        self.proc_mut().timers.insert(TimerId::Posix(id), timer);
        self.tasks.note_timed(self.pid);
        out.copy_from_slice(&id.to_le_bytes());
        Ok(0)
    }

    pub(super) fn timer_settime(
        &mut self,
        id: i32,
        how: i32,
        new: Itimerspec,
        old: Option<&mut [u8]>,
    ) -> SysResult {
        let (number, id) = (id, TimerId::Posix(id));
        let (left, interval) = self.timer_state(id).ok_or(Errno::EINVAL)?;
        let next = spec(new.it_interval_sec, new.it_interval_nsec)?;
        let value = spec(new.it_value_sec, new.it_value_nsec)?;
        if how.cast_unsigned() & !flags::TIMER_ABSTIME != 0 {
            return Err(Errno::EINVAL);
        }
        let absolute = how.cast_unsigned() & flags::TIMER_ABSTIME != 0;
        let Timer {
            clock, wall, ahead, ..
        } = *self.proc().timers.get(id).expect("found above");
        let expiry = if value == Timespec::default() {
            None
        } else if !absolute {
            Some(time::add(self.timer_now(clock), value))
        } else if wall {
            // A time that is past is so by as much here: an interval counts from there. The wall
            // clock is read first, as in `wall_deadline`.
            let (wall, now) = (self.now(), self.host.monotonic());
            let late = time::remaining(wall, value);
            Some(time::before(
                time::add(now, time::remaining(value, wall)),
                late,
            ))
        } else {
            Some(time::before(value, ahead))
        };
        let timer = self.proc_mut().timers.get_mut(id).expect("found above");
        timer.expiry = expiry;
        timer.absolute = wall && absolute && expiry.is_some();
        timer.interval = next;
        timer.overrun = 0;
        self.tasks.forget_timer_signal(self.pid, number);
        if let Some(old) = old {
            encode_spec(left, interval, old);
        }
        Ok(0)
    }

    pub(super) fn timer_gettime(&mut self, id: i32, out: &mut [u8]) -> SysResult {
        let (left, interval) = self.timer_state(TimerId::Posix(id)).ok_or(Errno::EINVAL)?;
        encode_spec(left, interval, out);
        Ok(0)
    }

    pub(super) fn timer_getoverrun(&mut self, id: i32) -> SysResult {
        let timer = self
            .proc()
            .timers
            .get(TimerId::Posix(id))
            .ok_or(Errno::EINVAL)?;
        Ok(i64::from(timer.overrun))
    }

    pub(super) fn timer_delete(&mut self, id: i32) -> SysResult {
        self.proc_mut()
            .timers
            .remove(TimerId::Posix(id))
            .ok_or(Errno::EINVAL)?;
        self.tasks.forget_timer_signal(self.pid, id);
        Ok(0)
    }

    pub(super) fn getitimer(&mut self, which: i32, out: &mut [u8]) -> SysResult {
        let (id, _) = interval_timer(which)?;
        let (left, interval) = self.timer_state(id).unwrap_or_default();
        encode_val(left, interval, out);
        Ok(0)
    }

    /// `setitimer`; without a new value it stops the timer, as Linux does.
    pub(super) fn setitimer(
        &mut self,
        which: i32,
        new: Option<Itimerval>,
        old: Option<&mut [u8]>,
    ) -> SysResult {
        let (id, mut timer) = interval_timer(which)?;
        let new = new.unwrap_or_default();
        let interval = micros(new.it_interval_sec, new.it_interval_usec)?;
        let value = micros(new.it_value_sec, new.it_value_usec)?;
        let before = self.timer_state(id).unwrap_or_default();
        if value == Timespec::default() {
            self.proc_mut().timers.remove(id);
        } else {
            timer.expiry = Some(time::add(self.timer_now(timer.clock), value));
            timer.interval = interval;
            self.proc_mut().timers.insert(id, timer);
            self.tasks.note_timed(self.pid);
        }
        if let Some(old) = old {
            encode_val(before.0, before.1, old);
        }
        Ok(0)
    }

    pub(super) fn timerfd_create(&mut self, clock: i32, flags: i32) -> SysResult {
        const TFD_NONBLOCK: u32 = open::O_NONBLOCK;
        const TFD_CLOEXEC: u32 = open::O_CLOEXEC;
        let flags = flags.cast_unsigned();
        if flags & !(TFD_NONBLOCK | TFD_CLOEXEC) != 0 {
            return Err(Errno::EINVAL);
        }
        let wall = match clock.cast_unsigned() {
            clock::CLOCK_REALTIME => true,
            clock::CLOCK_MONOTONIC | clock::CLOCK_BOOTTIME => false,
            _ => return Err(Errno::EINVAL),
        };
        let mut timer = TimerFd::new(self.new_file_id(), wall);
        timer.ahead = self.ahead_of(clock);
        let timer = Rc::new(RefCell::new(timer));
        self.vfs.timerfds.add(&timer);
        let cloexec = if flags & TFD_CLOEXEC != 0 {
            Cloexec::Close
        } else {
            Cloexec::Keep
        };
        let status = open::O_RDWR | (flags & TFD_NONBLOCK);
        self.install(
            FileKind::TimerFd(timer),
            OpenFlags::from_bits(status),
            cloexec,
        )
    }

    fn timerfd(&self, fd: Fd) -> Result<Rc<RefCell<TimerFd>>, Errno> {
        match &self.file(fd)?.kind {
            FileKind::TimerFd(timer) => Ok(Rc::clone(timer)),
            _ => Err(Errno::EINVAL),
        }
    }

    pub(super) fn timerfd_settime(
        &mut self,
        fd: Fd,
        how: i32,
        new: Itimerspec,
        old: Option<&mut [u8]>,
    ) -> SysResult {
        const TFD_TIMER_ABSTIME: u32 = 1;
        const TFD_TIMER_CANCEL_ON_SET: u32 = 2;
        let timer = self.timerfd(fd)?;
        let how = how.cast_unsigned();
        if how & !(TFD_TIMER_ABSTIME | TFD_TIMER_CANCEL_ON_SET) != 0 {
            return Err(Errno::EINVAL);
        }
        let interval = spec(new.it_interval_sec, new.it_interval_nsec)?;
        let value = spec(new.it_value_sec, new.it_value_nsec)?;
        let now = self.host.monotonic();
        let mut timer = timer.borrow_mut();
        timer.expire(now);
        if let Some(old) = old {
            encode_spec(timer.left(now), timer.interval, old);
        }
        timer.expiry = if value == Timespec::default() {
            None
        } else if how & TFD_TIMER_ABSTIME == 0 {
            Some(time::add(now, value))
        } else if timer.wall {
            Some(self.wall_deadline(value))
        } else {
            Some(time::before(value, timer.ahead))
        };
        timer.interval = interval;
        timer.count = 0;
        timer.absolute = timer.wall && how & TFD_TIMER_ABSTIME != 0 && timer.expiry.is_some();
        timer.cancel = timer.absolute && how & TFD_TIMER_CANCEL_ON_SET != 0;
        timer.cancelled = false;
        Ok(0)
    }

    pub(super) fn timerfd_gettime(&mut self, fd: Fd, out: &mut [u8]) -> SysResult {
        let timer = self.timerfd(fd)?;
        let now = self.host.monotonic();
        let mut timer = timer.borrow_mut();
        if timer.expire(now) {
            timer.queues.wake_readers(self.woken);
        }
        encode_spec(timer.left(now), timer.interval, out);
        Ok(0)
    }

    /// `read` of a timerfd: the expirations since the last read, once there is one.
    pub(super) fn timerfd_read(
        &mut self,
        fd: Fd,
        file: &Rc<OpenFile>,
        timer: &RefCell<TimerFd>,
        bufs: &mut [&mut [u8]],
    ) -> CallResult {
        if bufs.iter().map(|buf| buf.len()).sum::<usize>() < 8 {
            return Err(Errno::EINVAL.into());
        }
        let now = self.host.monotonic();
        let mut timer = timer.borrow_mut();
        timer.expire(now);
        if std::mem::take(&mut timer.cancelled) {
            timer.count = 0;
            return Err(Errno::ECANCELED.into());
        }
        if timer.count == 0 {
            if file.flags.get().has(open::O_NONBLOCK) {
                return Err(Errno::EAGAIN.into());
            }
            let key = WaitKey::Readable(timer.queues.id);
            drop(timer);
            self.pin(fd, file);
            return Err(Stop::Block(vec![key]));
        }
        let count = std::mem::take(&mut timer.count);
        super::pipe::scatter(&count.to_le_bytes(), bufs);
        Ok(8)
    }
}

fn encode_spec(left: Timespec, interval: Timespec, out: &mut [u8]) {
    Itimerspec {
        it_interval_sec: interval.tv_sec,
        it_interval_nsec: interval.tv_nsec,
        it_value_sec: left.tv_sec,
        it_value_nsec: left.tv_nsec,
    }
    .encode(out);
}

/// An interval timer's time in microseconds, rounded up so that a running timer is not zero.
fn encode_val(left: Timespec, interval: Timespec, out: &mut [u8]) {
    let up = |time: Timespec| {
        let usec = (time.tv_nsec + 999) / 1000;
        (time.tv_sec + usec / MICROS, usec % MICROS)
    };
    let (it_interval_sec, it_interval_usec) = up(interval);
    let (it_value_sec, it_value_usec) = up(left);
    Itimerval {
        it_interval_sec,
        it_interval_usec,
        it_value_sec,
        it_value_usec,
    }
    .encode(out);
}
