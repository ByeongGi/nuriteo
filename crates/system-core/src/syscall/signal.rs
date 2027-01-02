//! Signals: sending, dispositions, masks, waiting, and handing signals to the runner.

use std::cell::RefCell;
use std::rc::Rc;

use super::{CallResult, Cx, Stop, SysResult};
use crate::abi::{
    Cloexec, Errno, Fd, NuriteoSignal, OpenFlags, Sigaction, Siginfo, StackT, Timespec, open,
    rlimit, signal as sig,
};
use crate::file::signalfd::{PidFd, SIGINFO_SIZE, SignalFd};
use crate::file::{FdEntry, FileKind, OpenFile};
use crate::task::caps::cap;
use crate::task::control::Target;
use crate::task::signal::{Action, SigSet, Signal, info};
use crate::task::{Cred, Pid, TaskId};
use crate::time;
use crate::vfs::Vnode;
use crate::wait::{Queues, WaitKey};

/// Byte offset of the `siginfo` in a `nuriteo_sigtake` output.
const TAKE_INFO: usize = NuriteoSignal::SIZE - Siginfo::SIZE;

impl Cx<'_> {
    /// `kill`: one process, the caller's group (`0`), every process the caller may signal
    /// (`-1`), or a group (`-pgid`).
    pub(super) fn kill(&mut self, pid: i32, signal: i32) -> SysResult {
        let mut targets: Vec<Pid> = match pid {
            i32::MIN => return Err(Errno::ESRCH),
            -1 => self
                .tasks
                .processes()
                .filter(|process| process.pid != Pid::INIT && process.pid != self.pid)
                // In a PID namespace: what is seen from it, but for its init.
                .filter(|process| {
                    let ns = &self.proc().pid_ns;
                    let pid = process.pid.as_u32();
                    ns.number(pid) != 0 && ns.init() != Some(pid)
                })
                .map(|process| process.pid)
                .collect(),
            // As Linux: the id of any thread names its process.
            pid if pid > 0 => {
                let pid = Pid::new(pid.cast_unsigned());
                match self.tasks.get(pid) {
                    Some(_) => vec![pid],
                    None => self
                        .tasks
                        .pid_of(TaskId::from_raw(pid.as_u32()))
                        .into_iter()
                        .collect(),
                }
            }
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
        // The caller last: a signal that ends it does so at once, and who sends the others is asked
        // of it. Linux has it see its own on its way out of the call.
        targets.sort_by_key(|target| *target == self.pid);
        let mut result = Err(Errno::EPERM);
        for target in targets {
            let outcome = self.signal_process(Target::Process(target), target, signal, None);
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
        self.signal_process(Target::Task(task), pid, signal, None)
    }

    /// `rt_sigqueueinfo`: `signal` to a process with the `siginfo` the caller made.
    pub(super) fn sigqueueinfo(&mut self, pid: i32, signal: i32, sent: Siginfo) -> SysResult {
        let raw = u32::try_from(pid)
            .ok()
            .filter(|pid| *pid != 0)
            .ok_or(Errno::ESRCH)?;
        // As Linux: the id of any thread names its process.
        let pid = match self.tasks.get(Pid::new(raw)) {
            Some(process) => process.pid,
            None => self
                .tasks
                .pid_of(TaskId::from_raw(raw))
                .ok_or(Errno::ESRCH)?,
        };
        self.signal_process(Target::Process(pid), pid, signal, Some(sent))
    }

    /// `rt_tgsigqueueinfo`: the same to one thread.
    pub(super) fn tgsigqueueinfo(
        &mut self,
        tgid: i32,
        tid: i32,
        signal: i32,
        sent: Siginfo,
    ) -> SysResult {
        if tid <= 0 || tgid <= 0 {
            return Err(Errno::EINVAL);
        }
        let task = TaskId::from_raw(tid.cast_unsigned());
        let pid = self.tasks.pid_of(task).ok_or(Errno::ESRCH)?;
        if tgid.cast_unsigned() != pid.as_u32() {
            return Err(Errno::ESRCH);
        }
        self.signal_process(Target::Task(task), pid, signal, Some(sent))
    }

    /// Checks permission as Linux `check_kill_permission` does and sends `signal` unless it
    /// is 0. `queued` is the `siginfo` of a caller that made its own (`sigqueue`): only a
    /// process signalling itself may make one that looks as if the kernel or `kill` sent it.
    fn signal_process(
        &mut self,
        target: Target,
        pid: Pid,
        raw: i32,
        queued: Option<Siginfo>,
    ) -> SysResult {
        if queued.is_some_and(|sent| {
            pid != self.pid && (sent.si_code >= 0 || sent.si_code == sig::SI_TKILL)
        }) {
            return Err(Errno::EPERM);
        }
        let signal = match raw {
            0 => None,
            raw => Some(Signal::new(raw).ok_or(Errno::EINVAL)?),
        };
        let process = self.tasks.get(pid).ok_or(Errno::ESRCH)?;
        let me = self.proc();
        // Linux `kill_ok_by_cred`: the sender's real or effective user is the target's real or
        // saved one, or the sender is root.
        let (from, to) = (self.my_cred(), &process.cred);
        let same_user = [from.uid, from.ruid]
            .iter()
            .any(|uid| *uid == to.ruid || *uid == to.suid);
        let allowed = pid == self.pid
            || from.can_in(&to.user_ns, cap::KILL)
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
        // A signal that queues is refused when the receiver holds as many as the sender may
        // queue, as Linux refuses what it cannot allocate. One of `kill` is sent all the same.
        if signal.queues() && (queued.is_some() || matches!(target, Target::Task(_))) {
            let limit = self.proc().limits.get(rlimit::RLIMIT_SIGPENDING);
            let held = self.tasks.get(pid).map_or(0, |process| {
                let tasks = process
                    .tasks
                    .iter()
                    .filter_map(|task| self.tasks.task(*task));
                process.shared.len() + tasks.map(|task| task.pending.len()).sum::<usize>()
            });
            if limit.is_some_and(|limit| held as u64 >= limit.rlim_cur) {
                return Err(Errno::EAGAIN);
            }
        }
        let sent = match queued {
            Some(sent) => Siginfo {
                si_signo: signal.raw(),
                ..sent
            },
            None => info(signal, code, self.pid.as_u32(), self.cred().ruid),
        };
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
            self.resumed();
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

    /// `nuriteo_next_mask`: keeps `mask` for the wait the caller makes next.
    pub(super) fn next_mask(&mut self, mask: u64) {
        self.me_mut().next_mask = Some(mask);
    }

    /// Replaces the caller's mask until the call returns by what it kept for this.
    pub(super) fn swap_kept_mask(&mut self) {
        if let Some(mask) = self.me_mut().next_mask.take() {
            self.swap_mask(mask);
        }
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
            .or_else(|| shared.intersect(set).delivery_order().next());
        if let Some(signal) = found {
            let task = self.task;
            let taken = self
                .sys()
                .dequeue(task, signal)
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
        let dumping = self.tasks.dump_of(task).is_some();
        let taken = if dumping { None } else { self.sys().take(task) };
        let Some(delivery) = taken else {
            // No signal, and a handler that no signal has: the runner is to call
            // `nuriteo_trace`, `nuriteo_map_cuts` or `nuriteo_perf_work`, or to count its memory.
            let counts = self.tasks.task_mut(task).map(|entry| &mut entry.counts);
            let counts = counts.is_some_and(std::mem::take);
            if counts {
                // It was told: unless something else is there for it, it need not ask again.
                let pid = self.pid;
                self.sys().settle(pid);
            }
            let owes = u64::from(self.sys().owes(task));
            let pid = self.pid;
            let perf = u64::from(self.sys().owes_perf(pid, task));
            let cut = u64::from(self.proc().maps.is_cut());
            // Nothing too is said: the frame may hold what the last call put there.
            let stale = u64::from(self.proc().maps.is_stale());
            let owed = owes + 2 * cut + 4 * u64::from(counts) + 8 * perf + 16 * stale;
            out[..8].copy_from_slice(&owed.to_le_bytes());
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

    /// A trap of the calling thread: the signal a kernel sends for an instruction that faults,
    /// with the address in `si_addr`. As Linux's `force_sig`, a thread that blocks or ignores
    /// the signal does not get past it: the action goes back to the default, which ends the
    /// process.
    pub(super) fn fault(&mut self, signal: i32, code: i32, addr: i64) -> SysResult {
        let signal = Signal::new(signal)
            .filter(|signal| {
                [
                    sig::SIGILL,
                    sig::SIGTRAP,
                    sig::SIGBUS,
                    sig::SIGFPE,
                    sig::SIGSEGV,
                ]
                .iter()
                .any(|raw| raw.cast_signed() == signal.raw())
            })
            .ok_or(Errno::EINVAL)?;
        // `si_addr` is where a signal from a process has its pid and uid: its two halves.
        let [low, high] = [addr, addr >> 32].map(|half| (half & 0xffff_ffff) as u32);
        let sent = Siginfo {
            si_signo: signal.raw(),
            si_code: code,
            si_pid: low.cast_signed(),
            si_uid: high,
            ..Siginfo::default()
        };
        self.force(signal, sent);
        Ok(0)
    }

    /// Linux's `force_sig`: the calling thread gets `signal` whether it wants it or not. One it
    /// blocks or ignores goes back to the default action, which ends the process.
    pub(super) fn force(&mut self, signal: Signal, sent: Siginfo) {
        let task = self.task;
        if self.me().mask.has(signal) || self.proc().actions.get(signal).ignores(signal) {
            self.proc_mut().actions.set(signal, Action::DEFAULT);
            let me = self.me_mut();
            me.mask = me.mask.without(signal);
        }
        self.sys().send(Target::Task(task), signal, sent);
    }

    pub(super) fn raise_sigpipe(&mut self) {
        self.raise(Signal::PIPE);
    }

    /// `RLIMIT_FSIZE`: the most bytes a file this process writes or lengthens may hold.
    pub(super) fn file_size_limit(&self) -> u64 {
        let limit = self.proc().limits.get(rlimit::RLIMIT_FSIZE);
        limit.map_or(crate::abi::RLIM_INFINITY, |limit| limit.rlim_cur)
    }

    /// A file would grow past `RLIMIT_FSIZE`: the thread gets `SIGXFSZ`, and the call `EFBIG`
    /// when the signal does not end the process.
    pub(super) fn past_file_size_limit(&mut self) -> Errno {
        self.raise(Signal::XFSZ);
        Errno::EFBIG
    }

    /// Sends the calling thread a signal the kernel makes for what the thread did.
    fn raise(&mut self, signal: Signal) {
        let sent = info(
            signal,
            sig::SI_USER.cast_signed(),
            self.pid.as_u32(),
            self.cred().ruid,
        );
        let task = self.task;
        self.sys().send(Target::Task(task), signal, sent);
    }

    /// Puts the pending signals of the calling task where the signalfds read them. Nothing
    /// looks while no signalfd is open.
    pub(super) fn note_pending(&mut self) {
        if Rc::strong_count(&self.vfs.pending_now) > 1 {
            let pending = self.me().pending.set().union(self.proc().shared.set());
            self.vfs.pending_now.set(pending.raw());
        }
    }

    /// `signalfd4`: a new signalfd, or a new mask for one.
    pub(super) fn signalfd4(
        &mut self,
        fd: i32,
        mask: Option<u64>,
        size: u32,
        flags: i32,
    ) -> SysResult {
        const SFD_NONBLOCK: u32 = open::O_NONBLOCK;
        const SFD_CLOEXEC: u32 = open::O_CLOEXEC;
        let flags = flags.cast_unsigned();
        if size != 8 || flags & !(SFD_NONBLOCK | SFD_CLOEXEC) != 0 {
            return Err(Errno::EINVAL);
        }
        let mask = SigSet::blockable(mask.ok_or(Errno::EFAULT)?);
        if fd != -1 {
            let file = self.file(Fd::new(u32::try_from(fd).map_err(|_| Errno::EBADF)?))?;
            let FileKind::SignalFd(signals) = &file.kind else {
                return Err(Errno::EINVAL);
            };
            signals.borrow_mut().mask = mask;
            return Ok(i64::from(fd));
        }
        let pending = Rc::clone(&self.vfs.pending_now);
        let signals = SignalFd::new(self.new_file_id(), mask, pending);
        self.note_pending();
        let cloexec = if flags & SFD_CLOEXEC != 0 {
            Cloexec::Close
        } else {
            Cloexec::Keep
        };
        self.install(
            FileKind::SignalFd(Rc::new(RefCell::new(signals))),
            OpenFlags::from_bits(open::O_RDWR | (flags & SFD_NONBLOCK)),
            cloexec,
        )
    }

    /// The next pending signal of `mask`, taken as `rt_sigtimedwait` takes it: the task's own
    /// before the process's.
    fn take_pending(&mut self, mask: SigSet) -> Option<Siginfo> {
        let own = self.me().pending.set().intersect(mask);
        let shared = self.proc().shared.set().intersect(mask);
        let mut own = own.delivery_order();
        let signal = own.next().or_else(|| shared.delivery_order().next())?;
        let task = self.task;
        self.sys().dequeue(task, signal)
    }

    /// `read` of a signalfd: as many pending signals of its mask as the buffer holds.
    pub(super) fn signalfd_read(
        &mut self,
        fd: Fd,
        file: &Rc<OpenFile>,
        signals: &RefCell<SignalFd>,
        bufs: &mut [&mut [u8]],
    ) -> CallResult {
        let room = bufs.iter().map(|buf| buf.len()).sum::<usize>() / SIGINFO_SIZE;
        if room == 0 {
            return Err(Errno::EINVAL.into());
        }
        let mask = signals.borrow().mask;
        let mut records = Vec::new();
        while records.len() < room * SIGINFO_SIZE {
            let Some(taken) = self.take_pending(mask) else {
                break;
            };
            let mut record = [0u8; SIGINFO_SIZE];
            let mut put = |at: usize, value: u32| {
                record[at..at + 4].copy_from_slice(&value.to_le_bytes());
            };
            put(0, taken.si_signo.cast_unsigned());
            put(4, taken.si_errno.cast_unsigned());
            put(8, taken.si_code.cast_unsigned());
            if taken.si_code == sig::SI_TIMER {
                // A timer's signal carries its id, its overrun and its value.
                put(24, taken.si_pid.cast_unsigned());
                put(32, taken.si_uid);
                put(44, taken.si_status.cast_unsigned());
                put(48, taken.si_status.cast_unsigned());
                put(52, taken.si_value_high.cast_unsigned());
            } else if taken.si_code < 0 && taken.si_code != sig::SI_TKILL {
                // A queued signal carries its sender and a value (`ssi_int`, `ssi_ptr`).
                put(12, taken.si_pid.cast_unsigned());
                put(16, taken.si_uid);
                put(44, taken.si_status.cast_unsigned());
                put(48, taken.si_status.cast_unsigned());
                put(52, taken.si_value_high.cast_unsigned());
            } else {
                put(12, taken.si_pid.cast_unsigned());
                put(16, taken.si_uid);
                put(40, taken.si_status.cast_unsigned());
            }
            records.extend_from_slice(&record);
        }
        self.note_pending();
        if records.is_empty() {
            if file.flags.get().has(open::O_NONBLOCK) {
                return Err(Errno::EAGAIN.into());
            }
            let key = WaitKey::Readable(signals.borrow().queues.id);
            self.pin(fd, file);
            // Every parked call runs again when a signal is sent to its task.
            return Err(Stop::Block(vec![key]));
        }
        super::pipe::scatter(&records, bufs);
        Ok(i64::try_from(records.len()).expect("a buffer's length"))
    }

    /// `pidfd_open`: a descriptor of a process, which may have ended and not been waited for.
    pub(super) fn pidfd_open(&mut self, pid: i32, flags: u32) -> SysResult {
        const PIDFD_NONBLOCK: u32 = open::O_NONBLOCK;
        if flags & !PIDFD_NONBLOCK != 0 || pid <= 0 {
            return Err(Errno::EINVAL);
        }
        let pid = Pid::new(pid.cast_unsigned());
        if self.tasks.get(pid).is_none() {
            return Err(Errno::ESRCH);
        }
        let ended = self.tasks.live(pid).is_none();
        let process = Rc::new(RefCell::new(PidFd {
            queues: Queues::new(self.new_file_id()),
            pid,
            ended,
            gone: false,
        }));
        self.vfs.pidfds.add(&process);
        self.install(
            FileKind::PidFd(process),
            OpenFlags::from_bits(open::O_RDWR | flags),
            Cloexec::Close,
        )
    }

    /// `pidfd_getfd`: a descriptor of the caller for an open file of the pidfd's process.
    /// Linux asks for the right to trace the process; here that is root, or being the user
    /// the process runs as and was started as.
    pub(super) fn pidfd_getfd(&mut self, fd: Fd, target: Fd, flags: u32) -> SysResult {
        if flags != 0 {
            return Err(Errno::EINVAL);
        }
        let file = self.file_raw(fd)?;
        let FileKind::PidFd(process) = &file.kind else {
            return Err(Errno::EBADF);
        };
        let (pid, ended) = (process.borrow().pid, process.borrow().ended);
        let theirs = match self.tasks.live(pid) {
            Some(theirs) if !ended => theirs,
            _ => return Err(Errno::ESRCH),
        };
        self.may_access(pid, &theirs.cred)?;
        let file = theirs.fds.get(target)?.file;
        let limit = self.fd_limit();
        let entry = FdEntry {
            file,
            cloexec: Cloexec::Close,
        };
        let new = self.proc_mut().fds.insert_lowest(entry, 0, limit)?;
        Ok(i64::from(new.as_u32()))
    }

    /// Linux's `ptrace_may_access` of a process that runs as `them`: root, or the user it runs
    /// as and was started as.
    pub(super) fn may_access(&self, pid: Pid, them: &Cred) -> Result<(), Errno> {
        let me = self.cred();
        let same = me.uid == them.uid && me.uid == them.ruid && me.uid == them.suid;
        // As Linux `cap_ptrace_access_check` has it, one's own user is not enough for a process
        // in another user namespace or with capabilities the caller lacks.
        let no_more = me.user_ns == them.user_ns && them.caps.permitted & !me.caps.permitted == 0;
        if same && no_more || me.can_in(&them.user_ns, cap::SYS_PTRACE) {
            self.landlock_reach(pid)
        } else {
            Err(Errno::EPERM)
        }
    }

    /// `pidfd_send_signal`: `kill` of the process the descriptor names, and not of whichever
    /// process has its number later.
    pub(super) fn pidfd_send_signal(
        &mut self,
        fd: Fd,
        signal: i32,
        sent: Option<Siginfo>,
        flags: u32,
    ) -> SysResult {
        if flags != 0 || sent.is_some_and(|sent| sent.si_signo != signal) {
            return Err(Errno::EINVAL);
        }
        let file = self.file_raw(fd)?;
        let (pid, ended) = match &file.kind {
            FileKind::PidFd(process) => (process.borrow().pid, process.borrow().ended),
            // The directory of a process in `/proc` names it too.
            FileKind::Directory(Vnode::Proc(_, node)) => {
                (node.process_dir().ok_or(Errno::EBADF)?, false)
            }
            _ => return Err(Errno::EBADF),
        };
        if self.tasks.get(pid).is_none() || self.outlived(&file) {
            return Err(Errno::ESRCH);
        }
        // Once it ended, its number names it only until it is waited for.
        if ended && (self.tasks.get(pid).is_none() || self.tasks.live(pid).is_some()) {
            return Err(Errno::ESRCH);
        }
        self.signal_process(Target::Process(pid), pid, signal, sent)
    }
}

/// `SS_AUTODISARM`, which Linux accepts with either mode.
const SS_AUTODISARM: i32 = i32::MIN;
