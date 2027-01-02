//! What one process does to others: signal delivery, stops, exits, and reaping.

use std::cell::RefCell;
use std::rc::Rc;

use crate::abi::{Siginfo, open, signal as sig};
use crate::file::pty::Pty;
use crate::file::{self, OpenFile};
use crate::host::Host;
use crate::socket::{self, net::Net};
use crate::syscall::ipc::Ipc;
use crate::time::ticks;
use crate::vfs::{Owner, Vfs, Vnode};
use crate::wait::{FileId, WaitKey, WaitQueues};

use super::cpu::CpuTime;
use super::signal::{Action, DefaultAction, Handler, SigSet, Signal, info};
use super::{ExitStatus, ImageKind, JobReport, Life, Pid, TaskId, Tasks};

/// What the owner of an open file is told of.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum News {
    Input,
    Output,
    /// Its lease is to be given up.
    Message,
    /// It took the samples it was to take.
    End,
}

/// Where a signal is sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Target {
    /// The process as a whole; one of its tasks that does not block the signal takes it.
    Process(Pid),
    /// One task.
    Task(TaskId),
}

/// The parts of the kernel that process control touches.
pub(crate) struct Sys<'k> {
    pub(crate) tasks: &'k mut Tasks,
    pub(crate) vfs: &'k mut Vfs,
    pub(crate) host: &'k mut dyn Host,
    pub(crate) waits: &'k mut WaitQueues,
    pub(crate) net: &'k mut Net,
    pub(crate) ipc: &'k mut Ipc,
}

/// Whether `si_pid` of `info` is a process: the sender of a signal that a process sent, or
/// the child `SIGCHLD` is about. In the others the same bytes are a timer or an address.
fn names_sender(signal: Signal, info: &Siginfo) -> bool {
    const SI_MESGQ: i32 = -3;
    let sent = [
        sig::SI_USER.cast_signed(),
        sig::SI_QUEUE,
        sig::SI_TKILL,
        SI_MESGQ,
    ];
    sent.contains(&info.si_code) || (signal == Signal::CHLD && info.si_code > 0)
}

/// Whether the signal is the fault of the thread it is sent to: an instruction of its own
/// that could not go on.
fn is_fault(signal: Signal, info: &Siginfo) -> bool {
    info.si_code > 0
        && FAULTS
            .iter()
            .any(|fault| fault.cast_signed() == signal.raw())
}

/// The signals a thread's own instruction can bring on it.
const FAULTS: [u32; 6] = [
    sig::SIGSEGV,
    sig::SIGBUS,
    sig::SIGILL,
    sig::SIGFPE,
    sig::SIGTRAP,
    sig::SIGSYS,
];

/// A signal the runner must deliver: its `siginfo`, the action it runs under, and the mask to
/// restore when the handler returns.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Delivery {
    pub(crate) info: Siginfo,
    pub(crate) action: Action,
    pub(crate) restore: SigSet,
}

impl Sys<'_> {
    /// Sends `signal` as Linux `send_signal` does: `SIGKILL` kills at once, `SIGCONT` resumes,
    /// ignored signals are dropped unless blocked, and the rest wait in a pending set.
    pub(crate) fn send(&mut self, target: Target, signal: Signal, info: Siginfo) {
        let (pid, task) = match target {
            Target::Process(pid) => (pid, None),
            Target::Task(task) => match self.tasks.pid_of(task) {
                Some(pid) => (pid, Some(task)),
                None => return,
            },
        };
        let Some(process) = self.tasks.live(pid) else {
            return;
        };
        if pid == Pid::INIT {
            return;
        }
        // The init of a PID namespace gets only the signals it has a handler for. Nothing in
        // its namespace ends or stops it; from outside `SIGKILL` and `SIGSTOP` do, and a fault
        // of its own ends it as any process.
        // One it blocks is kept: it may take it with `sigtimedwait`, or have a handler by the
        // time it lets it in.
        let waits = task
            .or_else(|| process.tasks.first().copied())
            .and_then(|task| self.tasks.task(task))
            .is_some_and(|task| task.mask.has(signal));
        let forced = signal == Signal::KILL || signal == Signal::STOP;
        if process.pid_ns.init() == Some(pid.as_u32())
            && process.actions.get(signal).handler == Handler::Default
            && !is_fault(signal, &info)
            && (forced || !waits)
        {
            let inside = names_sender(signal, &info)
                && self
                    .tasks
                    .get(Pid::new(info.si_pid.cast_unsigned()))
                    .is_some_and(|sender| process.pid_ns.holds(&sender.pid_ns));
            if inside || (signal != Signal::KILL && signal != Signal::STOP) {
                return;
            }
        }
        // The sender, as the one that gets the signal knows it: its number in that one's PID
        // namespace, and 0 for a sender that is not seen from there.
        let mut info = info;
        if !process.pid_ns.is_boot() && names_sender(signal, &info) {
            let sender = process.pid_ns.number(info.si_pid.cast_unsigned());
            info.si_pid = sender.cast_signed();
        }
        // And its user, by the name it has in the user namespace of that one.
        if names_sender(signal, &info) {
            info.si_uid = process.cred.user_ns.uid(info.si_uid);
        }
        if signal == Signal::KILL {
            self.exit(pid, ExitStatus::Signaled(signal));
            return;
        }
        let checked = task.or_else(|| process.tasks.first().copied());
        let blocked = checked
            .and_then(|task| self.tasks.task(task))
            .is_some_and(|task| task.mask.has(signal));
        let ignored = process.actions.get(signal).ignores(signal);
        if signal == Signal::CONT {
            self.discard(
                pid,
                SigSet::of(&[Signal::STOP, Signal::TSTP, Signal::TTIN, Signal::TTOU]),
            );
            self.resume(pid);
        } else if signal.stops() {
            self.discard(pid, SigSet::of(&[Signal::CONT]));
        }
        // A tracer sees even what would be dropped.
        let traced = checked.is_some_and(|task| self.tasks.trace.is_traced(task));
        if ignored && !blocked && !traced {
            return;
        }
        let woken = match task {
            Some(task) => {
                self.tasks
                    .task_mut(task)
                    .expect("checked above")
                    .pending
                    .push(signal, info);
                vec![task]
            }
            None => {
                let process = self.tasks.get_mut(pid).expect("checked above");
                process.shared.push(signal, info);
                process.tasks.clone()
            }
        };
        for task in woken {
            self.waits.fire(WaitKey::Signal(task));
        }
        self.settle(pid);
    }

    /// Sends `signal` from the kernel to every live process in group `pgid`.
    pub(crate) fn send_group(&mut self, pgid: Pid, signal: Signal) {
        self.send_group_info(
            pgid,
            signal,
            info(signal, sig::SI_KERNEL.cast_signed(), 0, 0),
        );
    }

    /// Sends `signal` with `sent` as its `siginfo` to every live process in group `pgid`.
    fn send_group_info(&mut self, pgid: Pid, signal: Signal, sent: Siginfo) {
        for pid in self.tasks.group(pgid) {
            self.send(Target::Process(pid), signal, sent);
        }
    }

    /// Drops pending instances of `set` from the process and all its tasks.
    pub(crate) fn discard(&mut self, pid: Pid, set: SigSet) {
        let Some(process) = self.tasks.get_mut(pid) else {
            return;
        };
        process.shared.discard(set);
        let tasks = process.tasks.clone();
        for task in tasks {
            let task = self.tasks.task_mut(task).expect("live tasks exist");
            task.pending.discard(set);
            if task
                .committed
                .is_some_and(|info| Signal::new(info.si_signo).is_some_and(|s| set.has(s)))
            {
                task.committed = None;
            }
        }
    }

    /// Acts on every signal of `pid` that a task no longer blocks: default actions run here,
    /// and tasks with a signal for their handler are flagged to the host and interrupted.
    pub(crate) fn settle(&mut self, pid: Pid) {
        loop {
            let Some(process) = self.tasks.live(pid) else {
                return;
            };
            // Its threads come in for its core, and no other signal but `SIGKILL` matters.
            if process.is_held() || process.dump.is_some() {
                // A signal that ends a process without a core ends a frozen one at once.
                if process.life == Life::Running
                    && process.dump.is_none()
                    && let Some((task, signal)) = self.next_end(pid)
                {
                    let sent = self.dequeue(task, signal);
                    let sent = sent.unwrap_or_else(|| info(signal, 0, 0, 0));
                    self.die(pid, task, signal, sent);
                    return;
                }
                self.flag_stopped(pid);
                return;
            }
            let Some((task, signal)) = self.next_default(pid) else {
                break;
            };
            let shielded = self.shielded(pid, signal);
            let sent = self.dequeue(task, signal);
            match signal.default_action() {
                DefaultAction::Ignore | DefaultAction::Continue => {}
                _ if shielded => {}
                DefaultAction::Terminate | DefaultAction::Core => {
                    let sent = sent.unwrap_or_else(|| info(signal, 0, 0, 0));
                    self.die(pid, task, signal, sent);
                    return;
                }
                DefaultAction::Stop if signal != Signal::STOP && self.orphaned(pid, None) => {}
                DefaultAction::Stop => {
                    self.stop(pid, signal);
                    return;
                }
            }
        }
        let tasks = self.tasks.get(pid).expect("checked live").tasks.clone();
        for task in tasks {
            let counts = self.tasks.task(task).is_some_and(|entry| entry.counts);
            let want = counts || self.catchable(task).is_some() || self.owes(task);
            // A file that is mapped was cut: the program must not run on without its runner
            // knowing, but a call that waits need not end for it.
            let perf = self.owes_perf(pid, task);
            let cut = self
                .tasks
                .get(pid)
                .is_some_and(|process| process.maps.is_cut() || process.maps.is_stale());
            let entry = self.tasks.task_mut(task).expect("live tasks exist");
            let raise = want || cut || perf || entry.fence.is_some();
            if entry.raised != raise {
                entry.raised = raise;
                self.host.signal_pending(task, raise);
            }
            if entry.flagged == want {
                continue;
            }
            entry.flagged = want;
            if want {
                self.waits.fire(WaitKey::Signal(task));
            }
        }
    }

    /// Holds `pid` or lets it go on, as its control group and those above it say by now.
    pub(crate) fn follow_group(&mut self, pid: Pid) {
        let Some(process) = self.tasks.live(pid) else {
            return;
        };
        let groups = &self.tasks.cgroups;
        let frozen = groups.holds(process.cgroup) || groups.penalties.contains_key(&pid);
        if process.frozen == frozen {
            return;
        }
        let tasks = process.tasks.clone();
        self.tasks.get_mut(pid).expect("checked live").frozen = frozen;
        if !frozen {
            for task in tasks {
                self.waits.fire(WaitKey::Signal(task));
            }
        }
        self.settle(pid);
    }

    /// Has the threads of a stopped process look at their signals, where each waits until the
    /// process goes on: between two instructions of the program, and not in the first system
    /// call it comes to, so that whoever begins to trace it sees that call from its start.
    /// Only a runner of riscv64 code looks between instructions; others wait in their next call.
    fn flag_stopped(&mut self, pid: Pid) {
        let process = self.tasks.get(pid).expect("a stopped process");
        if process.image.kind != ImageKind::Elf {
            return;
        }
        for task in process.tasks.clone() {
            let owed = self.owes(task);
            let entry = self.tasks.task_mut(task).expect("live tasks exist");
            entry.flagged = true;
            if !std::mem::replace(&mut entry.raised, true) {
                self.host.signal_pending(task, true);
            }
            if owed {
                self.waits.fire(WaitKey::Signal(task));
            }
        }
    }

    /// Whether `pid` is the init of a PID namespace, which is not ended or stopped by a signal
    /// it has no handler for, but by its own fault and by a `SIGSTOP` that got to it.
    pub(super) fn shielded(&self, pid: Pid, signal: Signal) -> bool {
        self.tasks
            .get(pid)
            .is_some_and(|process| process.pid_ns.init() == Some(pid.as_u32()))
            && signal != Signal::STOP
            && !FAULTS
                .iter()
                .any(|fault| fault.cast_signed() == signal.raw())
    }

    /// The first deliverable signal of `pid` whose action is not a handler, with the task
    /// that takes it. A traced task stops for its tracer first.
    fn next_default(&self, pid: Pid) -> Option<(TaskId, Signal)> {
        self.next_uncaught(pid, |_| true)
    }

    /// The next signal that ends the process, and leaves no core.
    fn next_end(&self, pid: Pid) -> Option<(TaskId, Signal)> {
        self.next_uncaught(pid, |signal| {
            signal.default_action() == DefaultAction::Terminate && !self.shielded(pid, signal)
        })
    }

    fn next_uncaught(&self, pid: Pid, wanted: impl Fn(Signal) -> bool) -> Option<(TaskId, Signal)> {
        let process = self.tasks.get(pid)?;
        let own = |task: &&TaskId| !self.tasks.trace.is_traced(**task);
        process.tasks.iter().filter(own).find_map(|task| {
            self.deliverable(*task)
                .filter(|signal| !matches!(process.actions.get(*signal).handler, Handler::Catch(_)))
                .find(|signal| wanted(*signal))
                .map(|signal| (*task, signal))
        })
    }

    /// Signals `task` may take now in delivery order: its own first, then the process's when
    /// the task is the one Linux would pick for them.
    pub(super) fn deliverable(&self, task: TaskId) -> impl Iterator<Item = Signal> {
        let entry = self.tasks.task(task).expect("live tasks exist");
        let own = entry.pending.set().minus(entry.mask);
        let process = self
            .tasks
            .get(entry.pid)
            .expect("tasks belong to processes");
        let shared: SigSet = process
            .shared
            .set()
            .delivery_order()
            .filter(|signal| self.picks(entry.pid, *signal) == Some(task))
            .fold(SigSet::EMPTY, SigSet::with);
        own.delivery_order()
            .chain(shared.minus(own).delivery_order())
    }

    /// The task that takes a process-wide `signal`: the main task unless it blocks the
    /// signal, else the first task that does not, as Linux `complete_signal` picks.
    fn picks(&self, pid: Pid, signal: Signal) -> Option<TaskId> {
        let process = self.tasks.get(pid)?;
        process.tasks.iter().copied().find(|task| {
            self.tasks
                .task(*task)
                .is_some_and(|entry| !entry.mask.has(signal))
        })
    }

    /// The next signal `task` must run a handler for, if any.
    pub(crate) fn catchable(&self, task: TaskId) -> Option<Signal> {
        let entry = self.tasks.task(task)?;
        if let Some(committed) = entry.committed {
            return Signal::new(committed.si_signo);
        }
        // What its tracer lets through is committed.
        if self.tasks.trace.is_traced(task) {
            return None;
        }
        let process = self.tasks.live(entry.pid)?;
        if process.life == Life::Stopped {
            return None;
        }
        self.deliverable(task)
            .find(|signal| matches!(process.actions.get(*signal).handler, Handler::Catch(_)))
    }

    /// Removes the first pending instance of `signal` for `task`, its own before the
    /// process's.
    pub(crate) fn dequeue(&mut self, task: TaskId, signal: Signal) -> Option<Siginfo> {
        let entry = self.tasks.task_mut(task)?;
        let pid = entry.pid;
        let own = entry.pending.take(signal);
        let process = self.tasks.get_mut(pid)?;
        let info = own.or_else(|| process.shared.take(signal))?;
        process.timers.delivered(&info);
        Some(info)
    }

    /// Dequeues the signal `task` will run a handler for and keeps it for the next take, so
    /// an interrupted call can decide whether `SA_RESTART` applies.
    pub(crate) fn commit(&mut self, task: TaskId) -> Option<Action> {
        let signal = self.catchable(task)?;
        let entry = self.tasks.task(task)?;
        let pid = entry.pid;
        if entry.committed.is_none() {
            let info = self.dequeue(task, signal)?;
            self.tasks.task_mut(task)?.committed = Some(info);
        }
        Some(self.tasks.get(pid)?.actions.get(signal))
    }

    /// Dequeues the next signal for `task`'s handler and blocks what the handler runs under.
    pub(crate) fn take(&mut self, task: TaskId) -> Option<Delivery> {
        let signal = self.catchable(task)?;
        let entry = self.tasks.task_mut(task)?;
        let pid = entry.pid;
        let info = match entry.committed.take() {
            Some(info) => info,
            None => self.dequeue(task, signal)?,
        };
        let process = self.tasks.get_mut(pid)?;
        let action = process.actions.get(signal);
        if action.resets() {
            let reset = Action {
                handler: Handler::Default,
                ..action
            };
            process.actions.set(signal, reset);
        }
        let entry = self.tasks.task_mut(task)?;
        let restore = entry.saved_mask.take().unwrap_or(entry.mask);
        let mut mask = entry.mask.union(action.mask);
        if !action.has(sig::SA_NODEFER) {
            mask = mask.with(signal);
        }
        entry.mask = SigSet::blockable(mask.raw());
        self.settle(pid);
        Some(Delivery {
            info,
            action,
            restore,
        })
    }

    /// Stops `pid` for `signal` and reports it to the parent.
    pub(super) fn stop(&mut self, pid: Pid, signal: Signal) {
        let told = self.traced_by_parent(pid);
        let process = self.tasks.get_mut(pid).expect("stopping a live process");
        process.life = Life::Stopped;
        process.report = (!told).then_some(JobReport::Stopped(signal));
        if !told {
            self.notify_job(pid, JobReport::Stopped(signal));
        }
        self.trap_all(pid, Some(signal));
        self.flag_stopped(pid);
    }

    /// Resumes a stopped `pid` and reports it to the parent.
    fn resume(&mut self, pid: Pid) {
        let Some(process) = self.tasks.get_mut(pid) else {
            return;
        };
        if process.life != Life::Stopped {
            return;
        }
        process.life = Life::Running;
        process.report = Some(JobReport::Continued);
        let tasks = process.tasks.clone();
        self.notify_job(pid, JobReport::Continued);
        for task in tasks {
            self.waits.fire(WaitKey::Signal(task));
        }
        self.trap_all(pid, None);
        self.settle(pid);
    }

    /// `info` with the ticks the child `pid` used: a signal says them, `waitid` does not.
    fn with_times(&self, pid: Pid, info: Siginfo) -> Siginfo {
        let used = self.tasks.get(pid).map_or_else(CpuTime::default, |child| {
            self.tasks.cpu_time(child, self.host.monotonic())
        });
        Siginfo {
            si_utime: ticks(used.user()),
            si_stime: ticks(used.system),
            ..info
        }
    }

    /// Sends the parent `SIGCHLD` for a stop or continue unless it asked not to.
    fn notify_job(&mut self, pid: Pid, report: JobReport) {
        let process = self.tasks.get(pid).expect("reporting a known process");
        let (parent, uid) = (process.parent, process.cred.ruid);
        let Some(parent_process) = self.tasks.live(parent) else {
            return;
        };
        let action = parent_process.actions.get(Signal::CHLD);
        if action.handler != Handler::Ignore && !action.has(sig::SA_NOCLDSTOP) {
            let (code, status) = report.child_code();
            let sent = self.with_times(pid, child_info(pid, uid, code, status));
            self.send(Target::Process(parent), Signal::CHLD, sent);
        }
        self.waits.fire(WaitKey::ChildOf(parent));
    }

    /// Drops one reference to an open file; closing the last master of a pty hangs it up, and
    /// closing the last file of a socket ends its connection and releases what its queue held.
    pub(crate) fn release(&mut self, file: Rc<OpenFile>) {
        let mut woken = Vec::new();
        let closed = file::release(file, self.vfs, &mut woken);
        // A lease goes with the open file.
        self.vfs.leases.retain(|lease| {
            let kept = lease.is_of_open_file();
            if !kept {
                woken.push(WaitKey::Lock(Vnode::Inode(lease.inode)));
            }
            kept
        });
        let orphans = match closed {
            file::Closed::Nothing => Vec::new(),
            // Who waited for a page finds that nothing watches it.
            file::Closed::UserFault(file) => {
                let tasks = file.borrow_mut().close();
                woken.extend(tasks.into_iter().map(WaitKey::Fault));
                Vec::new()
            }
            file::Closed::Perf(event) => {
                event.borrow_mut().open = false;
                self.perf_closed(&event);
                Vec::new()
            }
            file::Closed::Pty(pty) => {
                self.fire(woken);
                self.hangup(&pty);
                return;
            }
            file::Closed::Socket(sock) => {
                socket::conn::close(&sock, self.net, self.host, &mut woken)
            }
        };
        self.fire(woken);
        for file in orphans {
            self.release(file);
        }
    }

    fn fire(&mut self, woken: Vec<WaitKey>) {
        for key in woken {
            self.wake(key);
        }
    }

    /// Wakes the calls waiting on `key`, and sends `SIGIO` to the owner of every open file with
    /// `O_ASYNC` that the news is for (signal-driven I/O).
    pub(crate) fn wake(&mut self, key: WaitKey) {
        self.waits.fire(key);
        let (id, reading) = match key {
            WaitKey::Readable(id) => (id, true),
            WaitKey::Writable(id) => (id, false),
            _ => return,
        };
        self.tell_owners(id, if reading { News::Input } else { News::Output });
    }

    /// Sends `SIGIO` for the file `id` as [`Self::wake`] does.
    pub(crate) fn tell_owners(&mut self, id: FileId, news: News) {
        let reading = news != News::Output;
        if self.vfs.owners.is_empty() {
            return;
        }
        self.vfs
            .owners
            .retain(|owner| owner.file.strong_count() > 0);
        let owners: Vec<Owner> = self
            .vfs
            .owners
            .iter()
            .filter(|owner| {
                owner.to != 0
                    && owner.file.upgrade().is_some_and(|file| {
                        file.flags.get().has(open::O_ASYNC) && file.kind.hears(id, reading)
                    })
            })
            .cloned()
            .collect();
        for owner in owners {
            self.tell(&owner, news);
        }
    }

    /// Sends the owner of an open file the signal that something happened to it.
    pub(crate) fn tell(&mut self, owner: &Owner, news: News) {
        let io = Signal::new(sig::SIGIO.cast_signed()).expect("SIGIO is a signal");
        let id = owner.to.unsigned_abs();
        let targets: Vec<(Pid, Target)> = if owner.thread {
            let task = TaskId::from_raw(id);
            let pid = self.tasks.pid_of(task);
            pid.map(|pid| (pid, Target::Task(task)))
                .into_iter()
                .collect()
        } else {
            let members = if owner.to > 0 {
                vec![Pid::new(id)]
            } else {
                self.tasks.group(Pid::new(id))
            };
            members
                .into_iter()
                .map(|pid| (pid, Target::Process(pid)))
                .collect()
        };
        for (pid, target) in targets {
            // As Linux's `sigio_perm`: root's files signal anyone, others their own user's.
            let permitted = self.tasks.get(pid).is_some_and(|process| {
                let cred = &process.cred;
                owner.euid == 0
                    || [owner.uid, owner.euid]
                        .iter()
                        .any(|id| *id == cred.ruid || *id == cred.suid)
            });
            if !permitted {
                continue;
            }
            let (signal, sent) = match Signal::new(owner.signal) {
                // A signal of the program's choice says what happened to which descriptor:
                // `POLL_IN`, `POLL_OUT` or `POLL_MSG`, with the events of `poll` in `si_band`.
                Some(signal) => {
                    let (code, band) = match news {
                        News::Input => (1, 0x41),
                        News::Output => (2, 0x304),
                        News::Message => (3, 0x441),
                        News::End => (6, 0x18),
                    };
                    let mut sent = info(signal, code, 0, 0);
                    sent.si_pid = band;
                    sent.si_status = owner.fd;
                    (signal, sent)
                }
                None => (io, info(io, sig::SI_KERNEL.cast_signed(), 0, 0)),
            };
            self.send(target, signal, sent);
        }
    }

    /// Linux `tty_vhangup` of a slave whose master closed, or by `vhangup`: the session loses its terminal and
    /// its leader gets `SIGHUP` and `SIGCONT`, and remembers the foreground group for its exit.
    pub(crate) fn hangup(&mut self, pty: &Rc<RefCell<Pty>>) {
        let (Some(sid), foreground) = ({
            let inner = pty.borrow();
            (inner.session, inner.pgrp)
        }) else {
            return;
        };
        self.forget_tty(pty, sid);
        if self.tasks.live(sid).is_some_and(|leader| leader.sid == sid) {
            if let Some(leader) = self.tasks.get_mut(sid) {
                leader.tty_old_pgrp = foreground;
            }
            for signal in [Signal::HUP, Signal::CONT] {
                let sent = info(signal, sig::SI_KERNEL.cast_signed(), 0, 0);
                self.send(Target::Process(sid), signal, sent);
            }
        }
    }

    /// Linux `disassociate_ctty` for a session leader: the foreground group gets `SIGHUP`, and
    /// `SIGCONT` too unless the leader is exiting; the session loses its terminal. An exiting
    /// leader signals as the kernel; `TIOCNOTTY` signals as the leader, as `kill_pgrp` with
    /// `priv` 0 does.
    ///
    /// A leader whose terminal hung up has none left; when it exits, the group that was in the
    /// foreground at the hangup gets `SIGHUP` and `SIGCONT` from the kernel.
    pub(crate) fn disassociate(&mut self, leader: Pid, exiting: bool) {
        let Some(process) = self.tasks.get_mut(leader) else {
            return;
        };
        let Some(pty) = process.ctty.clone() else {
            if let Some(pgrp) = process.tty_old_pgrp.take_if(|_| exiting) {
                for signal in [Signal::HUP, Signal::CONT] {
                    let sent = info(signal, sig::SI_KERNEL.cast_signed(), 0, 0);
                    self.send_group_info(pgrp, signal, sent);
                }
            }
            return;
        };
        process.tty_old_pgrp = None;
        let uid = process.cred.ruid;
        let sent = |signal: Signal| {
            if exiting {
                info(signal, sig::SI_KERNEL.cast_signed(), 0, 0)
            } else {
                info(signal, sig::SI_USER.cast_signed(), leader.as_u32(), uid)
            }
        };
        let pgrp = pty.borrow().pgrp;
        if let Some(pgrp) = pgrp {
            self.send_group_info(pgrp, Signal::HUP, sent(Signal::HUP));
            if !exiting {
                self.send_group_info(pgrp, Signal::CONT, sent(Signal::CONT));
            }
        }
        self.forget_tty(&pty, leader);
    }

    /// Clears `pty` as the terminal of session `sid` and of every process in it.
    fn forget_tty(&mut self, pty: &Rc<RefCell<Pty>>, sid: Pid) {
        let mut inner = pty.borrow_mut();
        inner.session = None;
        inner.pgrp = None;
        drop(inner);
        for process in self.tasks.processes_mut() {
            if process.sid == sid
                && process
                    .ctty
                    .as_ref()
                    .is_some_and(|ctty| Rc::ptr_eq(ctty, pty))
            {
                process.ctty = None;
            }
        }
    }

    /// Gives up what `task` waits in, and what rings do for it: others may hold those rings, and
    /// find there that it was cancelled.
    pub(crate) fn drop_calls(&mut self, task: TaskId) {
        for parked in self.waits.cancel_task(task) {
            for (_, pinned) in parked.state.pins {
                self.release(pinned);
            }
            if let Some(op) = parked.state.op {
                self.vfs.uring.cancelled.push((task, op));
            }
        }
    }

    /// The io_urings `task` registered are its own no more.
    pub(crate) fn forget_rings(&mut self, task: TaskId) {
        let rings = self
            .tasks
            .task_mut(task)
            .map(|task| std::mem::take(&mut task.rings));
        for ring in rings.into_iter().flatten().flatten() {
            self.release(ring);
        }
    }

    /// `task` does not wait for a page any more.
    fn forget_fault(&self, task: TaskId) {
        let process = self.tasks.pid_of(task).and_then(|pid| self.tasks.get(pid));
        for file in process.iter().flat_map(|process| process.watched.files()) {
            file.borrow_mut().drop_fault(task);
        }
    }

    /// Ends one task; the process exits with `code` when it was the last.
    pub(crate) fn exit_task(&mut self, task: TaskId, code: u8) {
        self.end_task(task, ExitStatus::Exited(code));
    }

    /// Lets go of a place, and of its directories when nothing else is there.
    pub(crate) fn leave(&mut self, place: Rc<super::Place>) {
        for dir in super::Place::leave(place).into_iter().flatten() {
            self.vfs.release(dir);
        }
    }

    /// The same for the place a thread has for itself, if it has one.
    pub(crate) fn leave_apart(&mut self, task: TaskId) {
        let apart = self.tasks.task_mut(task).and_then(|it| it.apart.take());
        if let Some(apart) = apart {
            self.leave(apart.place);
        }
    }

    /// Ends one task; the process ends with `status` when it was the last.
    pub(crate) fn end_task(&mut self, task: TaskId, status: ExitStatus) {
        let Some(pid) = self.tasks.pid_of(task) else {
            return;
        };
        // What rings do for a thread goes on without it, as long as its process does.
        let others = self.tasks.get(pid).map(|process| &process.tasks);
        let heir = others.and_then(|tasks| tasks.iter().copied().find(|other| *other != task));
        if let Some(heir) = heir {
            self.waits.bequeath(task, heir);
        }
        self.drop_calls(task);
        if self.tasks.get(pid).is_some_and(|it| it.tasks.len() > 1) {
            self.trace_ended(task, pid, status);
        }
        let now = self.host.monotonic();
        self.leave_apart(task);
        self.waits.fire(WaitKey::Fence);
        self.forget_rings(task);
        self.forget_fault(task);
        self.perf_ended(task);
        if self.tasks.remove_task(task, now) {
            self.exit(pid, status);
            return;
        }
        if let Some(heir) = heir {
            self.orphan_by_thread(pid, task, heir);
        }
        if let Some(dump) = self.tasks.get(pid).and_then(|it| it.dump.as_deref()) {
            // One thread less to wait for.
            self.waits.fire(WaitKey::Signal(dump.task));
        }
    }

    /// Ends `pid`: its calls stop, its descriptors close, its children go to init, and its
    /// parent learns of it.
    pub(crate) fn exit(&mut self, pid: Pid, status: ExitStatus) {
        self.exit_with(pid, status, Started::Yes);
    }

    /// Ends `pid`; a process whose runner never started is not stopped on the host. Commits `/`
    /// before the parent learns of the exit.
    pub(crate) fn exit_with(&mut self, pid: Pid, status: ExitStatus, started: Started) {
        let Some(process) = self.tasks.get_mut(pid) else {
            return;
        };
        if process.is_zombie() || pid == Pid::INIT {
            return;
        }
        // The init of a PID namespace takes the namespace with it: nothing starts there any
        // more, and what is in it, and in the namespaces under it, is killed.
        if process.pid_ns.init() == Some(pid.as_u32()) {
            let ns = Rc::clone(&process.pid_ns);
            ns.end();
            for other in self.tasks.in_pid_ns(&ns, pid) {
                self.exit(other, ExitStatus::Signaled(Signal::KILL));
            }
        }
        let process = self.tasks.get_mut(pid).expect("it has not ended");
        // A thread that calls `exit_group` while the core is made does not change what of.
        let status = match (process.dump.take(), status) {
            (Some(dump), ExitStatus::Exited(_)) => ExitStatus::Signaled(dump.signal),
            _ => status,
        };
        let tasks = std::mem::take(&mut process.tasks);
        // A table it was to share may be left to it alone.
        let joined = process.joins.take();
        let fds = std::mem::take(&mut process.fds);
        process.life = Life::Zombie(status);
        process.report = None;
        process.shared = super::signal::Pending::default();
        process.timers.clear();
        let left = process.leave_place();
        let exe = process.exe.take();
        let maps = std::mem::take(&mut process.maps);
        std::mem::take(&mut process.watched).end();
        self.waits.fire(WaitKey::Fence);
        let now = self.host.monotonic();
        self.vfs.forget_process(pid);
        for task in tasks {
            self.drop_calls(task);
            self.trace_ended(task, pid, status);
            self.forget_rings(task);
            self.leave_apart(task);
            self.perf_ended(task);
            self.tasks.remove_task(task, now);
        }
        self.vfork_over(pid);
        self.vfork_left(pid);
        self.perf_unmapped(pid, 0, u64::MAX);
        self.net.unmapped(pid, 0, u64::MAX);
        self.tasks.leave_cpu(pid, now);
        if let Some(group) = self.tasks.get(pid).map(|process| process.cgroup) {
            self.group_changed(group);
        }
        for inode in self.vfs.locks.release_owner(pid) {
            self.waits.fire(WaitKey::Lock(inode));
        }
        for key in self.ipc.exit(pid) {
            self.waits.fire(key);
        }
        let mut woken = Vec::new();
        self.vfs.pidfds.ended(pid, &mut woken);
        for key in woken {
            self.wake(key);
        }
        let seconds = self.vfs.clock.at(self.host.now()).tv_sec;
        for file in self.ipc.detach_all(pid, seconds) {
            self.vfs.release(Vnode::Inode(file));
        }
        for file in maps.into_files() {
            self.release(file);
        }
        let (held, files, woken) = self.ipc.arena.settle();
        for file in held {
            self.vfs.acquire(Vnode::Inode(file));
        }
        for file in files {
            self.vfs.release(Vnode::Inode(file));
        }
        for key in woken {
            self.wake(key);
        }
        let joined = joined.map_or_else(Vec::new, crate::file::FdTable::into_entries);
        for (_, entry) in fds.into_entries().into_iter().chain(joined) {
            if let Some(handle) = &entry.file.fuse {
                self.vfs.fuse.flush_later(handle, pid.as_u32());
            }
            self.release(entry.file);
        }
        if let Some(exe) = exe {
            self.vfs.release(exe);
        }
        for dir in left.into_iter().flatten() {
            self.vfs.release(dir);
        }
        if self
            .tasks
            .get(pid)
            .is_some_and(|process| process.sid == pid)
        {
            self.disassociate(pid, true);
        }
        self.tasks.get_mut(pid).expect("zombies stay").ctty = None;
        if started == Started::Yes {
            self.host.stop_process(pid);
        }
        self.tracer_ended(pid);
        self.orphan_children(pid);
        let parent = self.tasks.get(pid).expect("zombies stay").parent;
        if self
            .tasks
            .get(parent)
            .is_some_and(|parent| parent.pgid != self.pgid(pid))
            && self.same_session(parent, pid)
            && self.orphaned(pid, Some(pid))
        {
            self.hangup_if_stopped(self.pgid(pid));
        }
        // The parent's wait returns only once the child's writes survive a reload; a device
        // failure leaves them pending for the commit timer.
        self.vfs.commit().ok();
        let helps = self
            .tasks
            .get_mut(pid)
            .and_then(|process| process.helps.take());
        if let Some(helps) = helps {
            self.key_helped(&helps);
        }
        self.notify_exit(pid, status);
    }

    /// Who the children of `pid` go to when it ends: its nearest ancestor that asked for them
    /// with `PR_SET_CHILD_SUBREAPER` and is alive, or init.
    fn reaper_of(&self, pid: Pid) -> Pid {
        // In a PID namespace the init of the namespace is what the kernel's init is outside,
        // and a subreaper gets only what is in its own namespace.
        let ns = self
            .tasks
            .get(pid)
            .map(|process| Rc::clone(&process.pid_ns));
        let ns_init = ns
            .as_ref()
            .and_then(|ns| ns.init())
            .map(Pid::new)
            .filter(|init| *init != pid && self.tasks.live(*init).is_some());
        let mut at = pid;
        while let Some(process) = self.tasks.get(at) {
            let up = process.parent;
            if up == Pid::INIT || up == at || Some(up) == ns_init {
                break;
            }
            let reaps = self.tasks.live(up).is_some_and(|parent| {
                parent.subreaper && ns.as_ref().is_some_and(|ns| ns.ino == parent.pid_ns.ino)
            });
            if reaps {
                return up;
            }
            at = up;
        }
        ns_init.unwrap_or(Pid::INIT)
    }

    /// The children that the thread `task` of `pid` made are another thread's from now on: for
    /// them, as on Linux, their parent died.
    fn orphan_by_thread(&mut self, pid: Pid, task: TaskId, heir: TaskId) {
        let Some(process) = self.tasks.get(pid) else {
            return;
        };
        let (children, uid) = (process.children.clone(), process.cred.uid);
        for child in children {
            let Some(entry) = self.tasks.get_mut(child) else {
                continue;
            };
            if entry.maker != Some(task) {
                continue;
            }
            entry.maker = Some(heir);
            if let Some(signal) = entry.parent_death.filter(|_| !entry.is_zombie()) {
                let sent = info(signal, sig::SI_USER.cast_signed(), pid.as_u32(), uid);
                self.send(Target::Process(child), signal, sent);
            }
        }
    }

    /// Hands the children of an exiting `pid` to its subreaper, which waits for them as for
    /// its own, or to init, which reaps zombies at once, and hangs up process groups this
    /// orphans.
    fn orphan_children(&mut self, pid: Pid) {
        let children =
            std::mem::take(&mut self.tasks.get_mut(pid).expect("exiting process").children);
        let father_pgid = self.pgid(pid);
        let father_uid = self.tasks.get(pid).expect("exiting process").cred.uid;
        let reaper = self.reaper_of(pid);
        let father_ns = Rc::clone(&self.tasks.get(pid).expect("exiting process").pid_ns);
        for child in children {
            let entry = self.tasks.get_mut(child).expect("children exist");
            entry.parent = reaper;
            entry.maker = Some(TaskId::main(reaper));
            // Whatever it was to send, its new parent waits for it as for any child.
            entry.exit_signal = Some(Signal::CHLD);
            let zombie = entry.is_zombie();
            let told = entry.parent_death.filter(|_| !zombie);
            let child_pgid = entry.pgid;
            // `PR_SET_PDEATHSIG`: the child asked to be told.
            if let Some(signal) = told {
                let sent = info(signal, sig::SI_USER.cast_signed(), pid.as_u32(), father_uid);
                self.send(Target::Process(child), signal, sent);
            }
            self.tasks
                .get_mut(reaper)
                .expect("the reaper lives")
                .children
                .push(child);
            // What ended with the namespace of its init has no one to be waited for by.
            if zombie && father_ns.init() == Some(pid.as_u32()) {
                self.bury(child);
                continue;
            }
            if zombie {
                // Told of it as of a child that ended just now; init keeps none.
                let life = &self.tasks.get(child).expect("children exist").life;
                let Life::Zombie(status) = *life else {
                    unreachable!("checked above");
                };
                self.notify_exit(child, status);
                continue;
            }
            if child_pgid != father_pgid
                && self.same_session(pid, child)
                && self.orphaned(child, None)
            {
                self.hangup_if_stopped(child_pgid);
            }
        }
    }

    /// Forgets a process that ended and was waited for: who polls a pidfd of it is told that.
    pub(crate) fn bury(&mut self, pid: Pid) -> Option<super::Process> {
        let process = self.tasks.remove(pid)?;
        let mut woken = Vec::new();
        self.vfs.pidfds.gone(pid, &mut woken);
        for key in woken {
            self.wake(key);
        }
        Some(process)
    }

    /// Reports an exit to the parent with the signal the child was made to send, reaping at
    /// once when the parent is init, or for `SIGCHLD` ignores it or set `SA_NOCLDWAIT`.
    pub(super) fn notify_exit(&mut self, pid: Pid, status: ExitStatus) {
        if self.hold_exit(pid) {
            return;
        }
        let process = self.tasks.get(pid).expect("exiting process");
        let (parent, uid) = (process.parent, process.cred.ruid);
        let signal = process.exit_signal;
        if parent == Pid::INIT {
            self.bury(pid);
            return;
        }
        let Some(parent_process) = self.tasks.live(parent) else {
            return;
        };
        let action = parent_process.actions.get(Signal::CHLD);
        let autoreap = signal == Some(Signal::CHLD)
            && (action.handler == Handler::Ignore || action.has(sig::SA_NOCLDWAIT));
        if let Some(signal) = signal
            && (signal != Signal::CHLD || action.handler != Handler::Ignore)
        {
            let (code, status) = status.child_code();
            let mut sent = self.with_times(pid, child_info(pid, uid, code, status));
            sent.si_signo = signal.number().cast_signed();
            self.send(Target::Process(parent), signal, sent);
        }
        if autoreap {
            self.bury(pid);
        }
        self.waits.fire(WaitKey::ChildOf(parent));
    }

    fn pgid(&self, pid: Pid) -> Pid {
        self.tasks
            .get(pid)
            .map_or(Pid::NONE, |process| process.pgid)
    }

    fn same_session(&self, a: Pid, b: Pid) -> bool {
        match (self.tasks.get(a), self.tasks.get(b)) {
            (Some(a), Some(b)) => a.sid == b.sid,
            _ => false,
        }
    }

    /// Whether the process group of `pid` has no member, other than `ignoring`, whose parent
    /// is outside the group but in the same session, as Linux `will_become_orphaned_pgrp`.
    pub(crate) fn orphaned(&self, pid: Pid, ignoring: Option<Pid>) -> bool {
        let pgid = self.pgid(pid);
        !self.tasks.processes().any(|member| {
            member.pgid == pgid
                && Some(member.pid) != ignoring
                && !member.is_zombie()
                && member.parent != Pid::INIT
                && self
                    .tasks
                    .get(member.parent)
                    .is_some_and(|parent| parent.pgid != pgid && parent.sid == member.sid)
        })
    }

    /// Sends `SIGHUP` then `SIGCONT` to an orphaned group that has a stopped member.
    fn hangup_if_stopped(&mut self, pgid: Pid) {
        let stopped = self
            .tasks
            .processes()
            .any(|process| process.pgid == pgid && process.life == Life::Stopped);
        if stopped {
            self.send_group(pgid, Signal::HUP);
            self.send_group(pgid, Signal::CONT);
        }
    }
}

/// Whether the host started the runner of a process.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Started {
    Yes,
    No,
}

/// The `siginfo` of a `SIGCHLD`.
pub(crate) fn child_info(pid: Pid, uid: u32, code: i32, status: i32) -> Siginfo {
    Siginfo {
        si_status: status,
        ..info(Signal::CHLD, code, pid.as_u32(), uid)
    }
}
