//! Signals: sending, dispositions, masks, waiting, and handing signals to the runner.

use super::{CallResult, Cx, Stop, SysResult};
use crate::abi::Errno;
use crate::abi::{NuriteoSignal, Sigaction, Siginfo, StackT, Timespec, signal as sig};
use crate::task::control::Target;
use crate::task::signal::{Action, SigSet, Signal, info};
use crate::task::{Pid, TaskId};
use crate::time;
use crate::wait::WaitKey;

/// Byte offset of the `siginfo` in a `nuriteo_sigtake` output.
const TAKE_INFO: usize = NuriteoSignal::SIZE - Siginfo::SIZE;

impl Cx<'_> {
    /// `kill`: one process, the caller's group (`0`), every process the caller may signal
    /// (`-1`), or a group (`-pgid`).
    pub(super) fn kill(&mut self, pid: i32, signal: i32) -> SysResult {
        let targets: Vec<Pid> = match pid {
            i32::MIN => return Err(Errno::ESRCH),
            -1 => self
                .tasks
                .processes()
                .filter(|process| process.pid != Pid::INIT && process.pid != self.pid)
                .map(|process| process.pid)
                .collect(),
            pid if pid > 0 => vec![Pid::new(pid.cast_unsigned())]
                .into_iter()
                .filter(|pid| self.tasks.get(*pid).is_some())
                .collect(),
            pid => {
                let pgid = if pid == 0 {
                    self.proc().pgid
                } else {
                    Pid::new(pid.unsigned_abs())
                };
                self.tasks
                    .processes()
                    .filter(|process| process.pgid == pgid)
                    .map(|process| process.pid)
                    .collect()
            }
        };
        if targets.is_empty() {
            return Err(Errno::ESRCH);
        }
        let mut result = Err(Errno::EPERM);
        for target in targets {
            let outcome = self.signal_process(Target::Process(target), target, signal);
            if outcome.is_ok() || result.is_err() {
                result = outcome;
            }
        }
        result
    }

    /// `tkill` and `tgkill`: one task, checked against its process when `tgid` is given.
    pub(super) fn tgkill(&mut self, tgid: Option<i32>, tid: i32, signal: i32) -> SysResult {
        if tid <= 0 || tgid.is_some_and(|tgid| tgid <= 0) {
            return Err(Errno::EINVAL);
        }
        let task = TaskId::from_raw(tid.cast_unsigned());
        let pid = self.tasks.pid_of(task).ok_or(Errno::ESRCH)?;
        if tgid.is_some_and(|tgid| tgid.cast_unsigned() != pid.as_u32()) {
            return Err(Errno::ESRCH);
        }
        self.signal_process(Target::Task(task), pid, signal)
    }

    /// Checks permission as Linux `check_kill_permission` does and sends `signal` unless it
    /// is 0.
    fn signal_process(&mut self, target: Target, pid: Pid, raw: i32) -> SysResult {
        let signal = match raw {
            0 => None,
            raw => Some(Signal::new(raw).ok_or(Errno::EINVAL)?),
        };
        let process = self.tasks.get(pid).ok_or(Errno::ESRCH)?;
        let me = self.proc();
        // Linux `kill_ok_by_cred`: the sender's real or effective user is the target's real or
        // saved one, or the sender is root.
        let (from, to) = (me.cred, process.cred);
        let same_user = [from.uid, from.ruid]
            .iter()
            .any(|uid| *uid == to.ruid || *uid == to.suid);
        let allowed = pid == self.pid
            || from.is_root()
            || same_user
            || (signal == Some(Signal::CONT) && process.sid == me.sid);
        if !allowed {
            return Err(Errno::EPERM);
        }
        let Some(signal) = signal else {
            return Ok(0);
        };
        let code = match target {
            Target::Process(_) => sig::SI_USER.cast_signed(),
            Target::Task(_) => sig::SI_TKILL,
        };
        let sent = info(signal, code, self.pid.as_u32(), self.cred().ruid);
        self.sys().send(target, signal, sent);
        Ok(0)
    }

    pub(super) fn sigaction(
        &mut self,
        raw: i32,
        act: Option<Sigaction>,
        oact: Option<&mut [u8]>,
        sigsetsize: u32,
    ) -> SysResult {
        if sigsetsize != 8 {
            return Err(Errno::EINVAL);
        }
        let signal = Signal::new(raw).ok_or(Errno::EINVAL)?;
        if act.is_some() && signal.unblockable() {
            return Err(Errno::EINVAL);
        }
        let old = self.proc().actions.get(signal);
        if let Some(out) = oact {
            Sigaction {
                sa_handler: old.handler.raw(),
                sa_flags: old.flags,
                sa_restorer: old.restorer,
                sa_mask: old.mask.raw(),
            }
            .encode(out);
        }
        if let Some(act) = act {
            let action = Action::new(act.sa_handler, act.sa_flags, act.sa_mask, act.sa_restorer);
            self.proc_mut().actions.set(signal, action);
            let pid = self.pid;
            if action.ignores(signal) {
                self.sys().discard(pid, SigSet::of(&[signal]));
            }
            self.sys().settle(pid);
        }
        Ok(0)
    }

    pub(super) fn sigprocmask(
        &mut self,
        how: i32,
        set: Option<u64>,
        oset: Option<&mut [u8]>,
        sigsetsize: u32,
    ) -> SysResult {
        if sigsetsize != 8 {
            return Err(Errno::EINVAL);
        }
        let old = self.me().mask;
        let new = match set {
            None => None,
            Some(raw) => {
                let set = SigSet::blockable(raw);
                Some(match u32::try_from(how) {
                    Ok(sig::SIG_BLOCK) => old.union(set),
                    Ok(sig::SIG_UNBLOCK) => old.minus(set),
                    Ok(sig::SIG_SETMASK) => set,
                    _ => return Err(Errno::EINVAL),
                })
            }
        };
        if let Some(out) = oset {
            out.copy_from_slice(&old.raw().to_le_bytes());
        }
        if let Some(new) = new {
            self.me_mut().mask = new;
            let pid = self.pid;
            self.sys().settle(pid);
        }
        Ok(0)
    }

    /// `rt_sigpending`: the blocked signals pending for the caller or its process.
    pub(super) fn sigpending(&mut self, out: &mut [u8], sigsetsize: u32) -> SysResult {
        if sigsetsize > 8 {
            return Err(Errno::EINVAL);
        }
        let pending = self
            .me()
            .pending
            .set()
            .union(self.proc().shared.set())
            .intersect(self.me().mask);
        let bytes = pending.raw().to_le_bytes();
        out.copy_from_slice(&bytes[..out.len()]);
        Ok(0)
    }

    /// `rt_sigsuspend`: waits under `mask` until a handler runs; the old mask comes back when
    /// the handler returns.
    pub(super) fn sigsuspend(&mut self, mask: Option<u64>, sigsetsize: u32) -> CallResult {
        if sigsetsize != 8 {
            return Err(Errno::EINVAL.into());
        }
        let mask = mask.ok_or(Errno::EFAULT)?;
        self.swap_mask(mask);
        Err(Stop::Block(Vec::new()))
    }

    /// Replaces the caller's mask until the call returns, on its first attempt only.
    pub(super) fn swap_mask(&mut self, mask: u64) {
        if self.state.temp_mask {
            return;
        }
        self.state.temp_mask = true;
        let task = self.me_mut();
        task.saved_mask = Some(task.mask);
        task.mask = SigSet::blockable(mask);
        let pid = self.pid;
        self.sys().settle(pid);
    }

    /// `rt_sigtimedwait`: takes a pending signal of `set` without running its handler.
    pub(super) fn sigtimedwait(
        &mut self,
        set: Option<u64>,
        out: Option<&mut [u8]>,
        timeout: Option<Timespec>,
        sigsetsize: u32,
    ) -> CallResult {
        if sigsetsize != 8 {
            return Err(Errno::EINVAL.into());
        }
        let set = SigSet::blockable(set.ok_or(Errno::EFAULT)?);
        let timeout = timeout.map(time::valid).transpose()?;
        let own = self.me().pending.set();
        let shared = self.proc().shared.set();
        let found = own
            .intersect(set)
            .delivery_order()
            .next()
            .map(|signal| (signal, true))
            .or_else(|| {
                shared
                    .intersect(set)
                    .delivery_order()
                    .next()
                    .map(|signal| (signal, false))
            });
        if let Some((signal, mine)) = found {
            let taken = if mine {
                self.me_mut().pending.take(signal)
            } else {
                self.proc_mut().shared.take(signal)
            }
            .expect("the signal is pending");
            if let Some(out) = out {
                taken.encode(out);
            }
            return Ok(i64::from(signal.number()));
        }
        if self.state.interrupted {
            return Err(Errno::EINTR.into());
        }
        self.deadline(timeout);
        if self.expired() {
            return Err(Errno::EAGAIN.into());
        }
        Err(Stop::Block(vec![WaitKey::Signal(self.task)]))
    }

    /// `sigaltstack`: the stack is stored as given; the reported flags are `SS_DISABLE` for
    /// an empty stack and the stored `SS_AUTODISARM`, as Linux `do_sigaltstack` reports them.
    pub(super) fn sigaltstack(&mut self, ss: Option<StackT>, old: Option<&mut [u8]>) -> SysResult {
        if let Some(out) = old {
            let current = self.me().altstack;
            let mode = if current.ss_size == 0 {
                sig::SS_DISABLE.cast_signed()
            } else {
                0
            };
            StackT {
                ss_flags: mode | (current.ss_flags & SS_AUTODISARM),
                ..current
            }
            .encode(out);
        }
        let Some(ss) = ss else {
            return Ok(0);
        };
        let mode = ss.ss_flags & !SS_AUTODISARM;
        let disable = sig::SS_DISABLE.cast_signed();
        if mode != 0 && mode != disable && mode != sig::SS_ONSTACK.cast_signed() {
            return Err(Errno::EINVAL);
        }
        self.me_mut().altstack = if mode == disable {
            StackT {
                ss_flags: ss.ss_flags,
                ..StackT::default()
            }
        } else if ss.ss_size < u64::from(sig::MINSIGSTKSZ) {
            return Err(Errno::ENOMEM);
        } else {
            ss
        };
        Ok(0)
    }

    /// `nuriteo_sigtake`: the next signal the runner must run a handler for.
    pub(super) fn sigtake(&mut self, out: &mut [u8]) -> SysResult {
        let task = self.task;
        let Some(delivery) = self.sys().take(task) else {
            return Ok(0);
        };
        NuriteoSignal {
            handler: delivery.action.handler.raw(),
            flags: delivery.action.flags,
            mask: delivery.restore.raw(),
            restorer: delivery.action.restorer,
        }
        .encode(out);
        delivery.info.encode(&mut out[TAKE_INFO..]);
        Ok(i64::from(delivery.info.si_signo))
    }

    pub(super) fn raise_sigpipe(&mut self) {
        let sent = info(
            Signal::PIPE,
            sig::SI_USER.cast_signed(),
            self.pid.as_u32(),
            self.cred().ruid,
        );
        let task = self.task;
        self.sys().send(Target::Task(task), Signal::PIPE, sent);
    }
}

/// `SS_AUTODISARM`, which Linux accepts with either mode.
const SS_AUTODISARM: i32 = i32::MIN;
