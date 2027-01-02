//! Threads that others trace, and memory others read: what the kernel keeps of each.
//!
//! The registers of a program are in its runner, and so is its memory. A thread that is traced
//! calls the kernel at each point where Linux could stop it (`nuriteo_trace`) with its registers,
//! and the call does not return while the thread is stopped. The kernel answers the tracer's
//! questions about registers from that copy, and gives it back when the tracer changed it. A
//! request for memory is put on the thread's desk: its call returns to have the runner read or
//! write, and the runner calls again with the result.

use std::cell::RefCell;
use std::collections::{BTreeMap, VecDeque};
use std::rc::Rc;

use crate::abi::{Siginfo, signal as sig};
use crate::file::userfault::UserFault;
use crate::wait::{CallState, WaitKey};

use super::caps::cap;
use super::control::{Sys, Target};
use super::signal::{DefaultAction, Handler, SigSet, Signal, info};
use super::{ExitStatus, JobReport, Life, Pid, TaskId, Tasks};

/// `PTRACE_O_*`.
pub(crate) mod option {
    pub(crate) const SYSGOOD: u32 = 1;
    pub(crate) const FORK: u32 = 1 << 1;
    pub(crate) const VFORK: u32 = 1 << 2;
    pub(crate) const CLONE: u32 = 1 << 3;
    pub(crate) const EXEC: u32 = 1 << 4;
    pub(crate) const VFORK_DONE: u32 = 1 << 5;
    pub(crate) const EXIT: u32 = 1 << 6;
    pub(crate) const EXITKILL: u32 = 1 << 20;
    /// Those the kernel has: all but the two about seccomp.
    pub(crate) const KNOWN: u32 = 0x7f | EXITKILL;
}

/// `PTRACE_EVENT_*`.
pub(crate) mod event {
    pub(crate) const FORK: u32 = 1;
    pub(crate) const VFORK: u32 = 2;
    pub(crate) const CLONE: u32 = 3;
    pub(crate) const EXEC: u32 = 4;
    pub(crate) const VFORK_DONE: u32 = 5;
    pub(crate) const EXIT: u32 = 6;
    pub(crate) const STOP: u32 = 128;
}

/// Bytes of the registers a runner gives: 32 general ones, 32 floating-point ones, the program
/// counter, `fcsr` with padding, whether there are vector registers, and these: `vstart`, `vl`,
/// `vtype`, `vcsr` and 32 of 16 bytes.
pub(crate) const REGS: usize = 528 + 8 + 4 * 8 + 512;
/// The most bytes one request reads.
pub(crate) const READ_MAX: usize = 1 << 16;
/// The most bytes a runner is given to write at once: what the reply of `nuriteo_trace` has room
/// for. A longer request goes to it in pieces.
pub(crate) const WRITE_MAX: usize = 4096;
/// The most bytes a runner answers with: the lines of `/proc/<pid>/maps` can be many.
pub(crate) const ANSWER_MAX: usize = 1 << 19;

/// What an interrupted call returns for its runner to start it again: with a handler that has
/// `SA_RESTART` or none, only without a handler, and the same for a sleep, which goes on with
/// the time it has left.
const ERESTARTSYS: i64 = 512;
const ERESTARTNOHAND: i64 = 514;
const ERESTART_RESTARTBLOCK: i64 = 516;

/// No thread has this number.
const NOBODY: TaskId = TaskId(0);

/// How a tracer let a thread go on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Run {
    Cont,
    /// Until the next system call begins or ends.
    Syscall,
}

/// What brought a thread to a stop.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Cause {
    /// A signal, which the tracer lets through, changes or drops.
    Signal,
    /// `PTRACE_EVENT_STOP`, or the stop of the whole process.
    Group,
    /// Another event.
    Event,
    SyscallEntry,
    SyscallExit,
}

/// A stop of a traced thread.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Halt {
    pub(crate) cause: Cause,
    /// The signal, with the event above it: the status over 256.
    pub(crate) code: u32,
    /// `None` in the stop of the process under `PTRACE_ATTACH`, which has none.
    pub(crate) info: Option<Siginfo>,
    /// The tracer has been told of it by a wait.
    pub(crate) reported: bool,
    /// `PTRACE_LISTEN`: stopped, and not the tracer's to look into until it stops anew.
    pub(crate) listening: bool,
}

#[derive(Debug)]
pub(crate) struct Tracee {
    /// The process that traces it. On Linux it is one thread; here any thread of the tracer may
    /// make the requests.
    pub(crate) tracer: Pid,
    pub(crate) seized: bool,
    pub(crate) options: u32,
    pub(crate) run: Run,
    pub(crate) halt: Option<Halt>,
    /// `PTRACE_GETEVENTMSG`, and whether it is a pid.
    pub(crate) message: (u64, bool),
    /// It is to stop where it can: `PTRACE_INTERRUPT`, or its process stopped.
    trap: bool,
    /// The signal its process stopped for.
    group: Option<Signal>,
}

/// What a thread has yet to go through before it runs on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Step {
    Event { event: u32, message: (u64, bool) },
    Entry,
    Exit,
    Signals,
    Die(Signal),
}

/// A request for the memory of a thread's process.
#[derive(Debug)]
pub(crate) struct Mail {
    /// Who waits for it.
    from: TaskId,
    pub(crate) addr: u64,
    pub(crate) work: MailWork,
    /// Its runner has it.
    sent: bool,
    /// Bytes of a write that are written.
    done: usize,
}

/// Which pages a request for memory gets at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Reach {
    /// All that are mapped, as a tracer that plants a breakpoint must.
    Mapped,
    /// Those the process itself may read, or write.
    Allowed,
}

#[derive(Debug, Clone)]
pub(crate) enum MailWork {
    Read(usize, Reach),
    Write(Vec<u8>, Reach),
    /// The lines of its `/proc/<pid>/maps`, or of `smaps` at address 1.
    Maps,
    /// An `ioctl` of a userfaultfd that is for its memory, with what the request is given.
    Userfault {
        file: Rc<RefCell<UserFault>>,
        request: u32,
        data: Vec<u8>,
    },
}

impl Mail {
    /// The piece of a write its runner is at.
    fn piece(&self) -> &[u8] {
        match &self.work {
            MailWork::Write(data, _) => &data[self.done..data.len().min(self.done + WRITE_MAX)],
            MailWork::Read(..) | MailWork::Maps | MailWork::Userfault { .. } => &[],
        }
    }
}

/// A call that was interrupted for the thread to stop, and goes on where it was when its runner
/// makes it again.
#[derive(Debug)]
struct Suspended {
    frame: Vec<u8>,
    state: CallState,
}

/// What the kernel keeps of a thread that is traced or asked for memory.
#[derive(Debug, Default)]
pub(crate) struct Desk {
    pub(crate) tracee: Option<Tracee>,
    /// The registers as of the last `nuriteo_trace`.
    pub(crate) regs: Vec<u8>,
    /// The tracer changed them.
    pub(crate) dirty: bool,
    mail: VecDeque<Mail>,
    steps: VecDeque<Step>,
    /// The stop it was let go from, and the signal it was given.
    resumed: Option<(Halt, u32, Pid)>,
    suspended: Option<Suspended>,
    /// The flags of the `clone` it is about to make.
    cloning: Option<u32>,
    /// Its process ends when its core is written.
    called: bool,
    /// Its runner is in `nuriteo_trace`: the thread does nothing.
    here: bool,
    /// The signal its tracer let through that ends its process.
    fatal: Option<Siginfo>,
}

/// A thread that ended before its process did and whose tracer has not waited for it.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Ended {
    pub(crate) tracer: Pid,
    pub(crate) task: TaskId,
    pub(crate) pid: Pid,
    pub(crate) uid: u32,
    pub(crate) status: ExitStatus,
}

/// Every traced thread. Empty while nobody traces, which is all a call looks at then.
#[derive(Debug, Default)]
pub(crate) struct Trace {
    desks: BTreeMap<TaskId, Desk>,
    /// What came of a request for memory, by who asked.
    answers: BTreeMap<TaskId, Vec<u8>>,
    pub(crate) ended: Vec<Ended>,
    /// Processes that ended and whose parent does not know yet: their tracer waits for them
    /// first.
    held: BTreeMap<Pid, (Pid, ExitStatus)>,
}

/// What the runner of a thread does next.
#[derive(Debug)]
pub(crate) enum Next {
    /// The thread is stopped.
    Wait,
    Go {
        regs: Option<Vec<u8>>,
        traced: bool,
    },
    Read {
        addr: u64,
        len: usize,
        reach: Reach,
    },
    Write {
        addr: u64,
        data: Vec<u8>,
        reach: Reach,
    },
    /// Write the core of the process.
    Dump,
    /// Say what is mapped, with what `smaps` tells of it when `kind` is 1.
    Maps {
        kind: u64,
    },
    /// Do a request of a userfaultfd.
    Userfault {
        request: u32,
        data: Vec<u8>,
    },
    /// The process ended.
    Gone,
}

impl Desk {
    /// What its runner does next for who asked for the memory.
    fn next_mail(&mut self) -> Option<Next> {
        let mail = self.mail.front_mut()?;
        mail.sent = true;
        let addr = mail.addr;
        Some(match &mail.work {
            MailWork::Read(len, reach) => Next::Read {
                addr,
                len: *len,
                reach: *reach,
            },
            MailWork::Write(_, reach) => Next::Write {
                addr: addr.wrapping_add(mail.done as u64),
                data: mail.piece().to_vec(),
                reach: *reach,
            },
            MailWork::Maps => Next::Maps { kind: addr },
            MailWork::Userfault { request, data, .. } => Next::Userfault {
                request: *request,
                data: data.clone(),
            },
        })
    }

    /// The userfaultfd whose request its runner does.
    pub(crate) fn serves(&self) -> Option<Rc<RefCell<UserFault>>> {
        match &self.mail.front().filter(|mail| mail.sent)?.work {
            MailWork::Userfault { file, .. } => Some(Rc::clone(file)),
            _ => None,
        }
    }

    pub(crate) fn has_mail(&self) -> bool {
        !self.mail.is_empty()
    }

    /// Whether its registers are known and stay as they are.
    pub(crate) fn is_here(&self) -> bool {
        self.here && !self.regs.is_empty()
    }
}

impl Trace {
    /// Has `task` come with its registers.
    pub(crate) fn call_in(&mut self, task: TaskId) {
        self.desks.entry(task).or_default().called = true;
    }

    /// The runner of `task` came to `nuriteo_trace`, or leaves it.
    pub(crate) fn set_here(&mut self, task: TaskId, here: bool) {
        if let Some(desk) = self.desks.get_mut(&task) {
            desk.here = here;
        }
    }

    pub(crate) fn is_idle(&self) -> bool {
        self.desks.is_empty()
    }

    pub(crate) fn tracee(&self, task: TaskId) -> Option<&Tracee> {
        self.desks.get(&task)?.tracee.as_ref()
    }

    pub(crate) fn tracee_mut(&mut self, task: TaskId) -> Option<&mut Tracee> {
        self.desks.get_mut(&task)?.tracee.as_mut()
    }

    pub(crate) fn desk_mut(&mut self, task: TaskId) -> Option<&mut Desk> {
        self.desks.get_mut(&task)
    }

    pub(crate) fn desk(&self, task: TaskId) -> Option<&Desk> {
        self.desks.get(&task)
    }

    /// Whether something is asked for the memory of `task`.
    pub(crate) fn has_mail(&self, task: TaskId) -> bool {
        self.desk(task).is_some_and(|desk| !desk.mail.is_empty())
    }

    pub(crate) fn is_traced(&self, task: TaskId) -> bool {
        !self.is_idle() && self.tracee(task).is_some()
    }

    pub(crate) fn tracees_of(&self, tracer: Pid) -> Vec<TaskId> {
        self.desks
            .iter()
            .filter(|(_, desk)| desk.tracee.as_ref().is_some_and(|t| t.tracer == tracer))
            .map(|(task, _)| *task)
            .collect()
    }

    /// Whether the end of `pid` is its tracer's to learn first.
    pub(crate) fn holds(&self, pid: Pid) -> bool {
        self.held.contains_key(&pid)
    }

    pub(crate) fn held_for(&self, tracer: Pid) -> Vec<Pid> {
        self.held
            .iter()
            .filter(|(_, (owner, _))| *owner == tracer)
            .map(|(pid, _)| *pid)
            .collect()
    }

    /// Begins to trace `task`.
    pub(crate) fn attach(&mut self, task: TaskId, tracer: Pid, seized: bool, options: u32) {
        let desk = self.desks.entry(task).or_default();
        desk.steps.retain(|step| matches!(step, Step::Die(_)));
        desk.tracee = Some(Tracee {
            tracer,
            seized,
            options,
            run: Run::Cont,
            halt: None,
            message: (0, false),
            trap: false,
            group: None,
        });
    }

    /// Drops the desk of a thread nobody traces or asks any more.
    fn tidy(&mut self, task: TaskId) {
        if self.desks.get(&task).is_some_and(|desk| {
            desk.tracee.is_none()
                && !desk.called
                && desk.mail.is_empty()
                && desk.steps.is_empty()
                && desk.resumed.is_none()
                && desk.suspended.is_none()
        }) {
            self.desks.remove(&task);
        }
    }

    /// Takes the answer to what `task` asked for.
    pub(crate) fn answer(&mut self, task: TaskId) -> Option<Vec<u8>> {
        self.answers.remove(&task)
    }

    /// Takes back what `task` asked for: it no longer waits.
    pub(crate) fn withdraw(&mut self, task: TaskId) {
        self.answers.remove(&task);
        for desk in self.desks.values_mut() {
            // The runner that has one still answers it, to nobody.
            desk.mail.retain(|mail| mail.from != task || mail.sent);
            for mail in desk.mail.iter_mut().filter(|mail| mail.from == task) {
                mail.from = NOBODY;
            }
        }
    }

    /// The call `task` was interrupted in, when `frame` is that call made again.
    pub(crate) fn again(&mut self, task: TaskId, frame: &[u8]) -> Option<CallState> {
        let desk = self.desks.get_mut(&task)?;
        let same = desk
            .suspended
            .as_ref()
            .is_some_and(|held| crate::abi::same_call(&held.frame, frame));
        let state = desk
            .suspended
            .take_if(|_| same)
            .map(|suspended| suspended.state);
        self.tidy(task);
        state
    }

    /// The state of the call `task` was interrupted in and will not make again.
    pub(crate) fn forsake(&mut self, task: TaskId) -> Option<CallState> {
        let state = self.desks.get_mut(&task)?.suspended.take()?.state;
        self.tidy(task);
        Some(state)
    }

    /// Keeps an interrupted call; returns what its runner is told.
    pub(crate) fn suspend(
        &mut self,
        task: TaskId,
        number: u32,
        frame: Vec<u8>,
        state: CallState,
    ) -> i64 {
        use crate::abi::nr;
        self.desks.entry(task).or_default().suspended = Some(Suspended { frame, state });
        -match number {
            nr::NANOSLEEP | nr::CLOCK_NANOSLEEP => ERESTART_RESTARTBLOCK,
            number if crate::syscall::restartable(number) => ERESTARTSYS,
            _ => ERESTARTNOHAND,
        }
    }
}

impl Tasks {
    /// Whether `task` belongs to a process whose tracer is `pid`'s parent, or the like: the
    /// tracer of the main thread of `pid`.
    pub(crate) fn tracer_of(&self, pid: Pid) -> Option<Pid> {
        Some(self.trace.tracee(TaskId::main(pid))?.tracer)
    }
}

impl Sys<'_> {
    /// Whether `task` has a reason to call `nuriteo_trace`: memory to read or write, a stop to
    /// make, or a signal its tracer is to see.
    pub(crate) fn owes(&self, task: TaskId) -> bool {
        if self.tasks.trace.is_idle() {
            return false;
        }
        let Some(desk) = self.tasks.trace.desk(task) else {
            return false;
        };
        !desk.mail.is_empty()
            || self.tasks.dump_of(task).is_some()
            || desk.tracee.as_ref().is_some_and(|tracee| tracee.trap)
            || desk.tracee.is_some()
                && (!desk.steps.is_empty() || self.deliverable(task).next().is_some())
    }

    /// Whether what `task` waits in may be cut short for it to stop. A runner blocks every
    /// signal while it does what must not be cut short, such as copying itself for a fork.
    pub(crate) fn may_suspend(&self, task: TaskId) -> bool {
        self.tasks
            .task(task)
            .is_some_and(|entry| entry.mask != SigSet::blockable(u64::MAX))
    }

    /// Asks the runner of `task` for memory; `from` learns of the answer.
    pub(crate) fn ask(&mut self, task: TaskId, from: TaskId, addr: u64, work: MailWork) {
        self.tasks
            .trace
            .desks
            .entry(task)
            .or_default()
            .mail
            .push_back(Mail {
                from,
                addr,
                work,
                sent: false,
                done: 0,
            });
        self.nudge(task);
    }

    /// Has `task` look at its desk.
    fn nudge(&mut self, task: TaskId) {
        self.waits.fire(WaitKey::Signal(task));
        if let Some(pid) = self.tasks.pid_of(task) {
            self.settle(pid);
        }
    }

    /// The runner of `task` did what its mail asked: `data` is what it read, or as many bytes
    /// as it wrote.
    pub(crate) fn served(&mut self, task: TaskId, data: Vec<u8>) {
        let Some(desk) = self.tasks.trace.desk_mut(task) else {
            return;
        };
        let Some(mail) = desk.mail.front_mut().filter(|mail| mail.sent) else {
            return;
        };
        let mut data = data;
        if let MailWork::Write(all, _) = &mail.work {
            let whole = data.len() == mail.piece().len();
            mail.done += data.len();
            if whole && mail.done < all.len() {
                return;
            }
            data = vec![0; mail.done];
        }
        let mail = desk.mail.pop_front().expect("checked above");
        self.reply_to(mail.from, data);
    }

    fn reply_to(&mut self, from: TaskId, data: Vec<u8>) {
        if self.tasks.task(from).is_some() {
            self.tasks.trace.answers.insert(from, data);
            self.waits.fire(WaitKey::Signal(from));
        }
    }

    /// The runner of `task` is at a point where the thread can stop, with these registers.
    pub(crate) fn arrive(&mut self, task: TaskId, op: u32, value: i64, regs: &[u8]) {
        let Some(desk) = self.tasks.trace.desk_mut(task) else {
            return;
        };
        desk.regs = regs.to_vec();
        desk.dirty = false;
        // One held back from before the thread replaced its image has no runner to serve it.
        for mail in &mut desk.mail {
            (mail.sent, mail.done) = (false, 0);
        }
        match op {
            1 => desk.steps.push_back(Step::Entry),
            2 => {
                desk.cloning = None;
                desk.steps.push_back(Step::Exit);
            }
            3 => {
                let message = (value.cast_unsigned(), false);
                if desk
                    .tracee
                    .as_ref()
                    .is_some_and(|t| t.options & option::EXIT != 0)
                {
                    desk.steps.push_back(Step::Event {
                        event: event::EXIT,
                        message,
                    });
                }
            }
            4 => desk.cloning = u32::try_from(value & 0xffff_ffff).ok(),
            // It made a child it waits for: what there is to say of that is said before.
            9 => {}
            _ => desk.steps.push_back(Step::Signals),
        }
    }

    /// Takes `task` through what lies before it, until it stops, has memory to serve, or may
    /// run on.
    /// What the runner of `task` does next in the middle of a call: what it is asked for the
    /// memory, and no stop.
    pub(crate) fn advance_mail(&mut self, task: TaskId) -> Next {
        let desk = self.tasks.trace.desk_mut(task);
        let traced = desk.as_ref().is_some_and(|desk| desk.tracee.is_some());
        desk.and_then(Desk::next_mail)
            .unwrap_or(Next::Go { regs: None, traced })
    }

    pub(crate) fn advance(&mut self, task: TaskId) -> Next {
        loop {
            if self.tasks.task(task).is_none() {
                return Next::Gone;
            }
            let Some(desk) = self.tasks.trace.desk_mut(task) else {
                return Next::Go {
                    regs: None,
                    traced: false,
                };
            };
            if let Some(next) = desk.next_mail() {
                return next;
            }
            if self.tasks.dump_of(task).is_some() {
                return if self.all_in(task) {
                    Next::Dump
                } else {
                    Next::Wait
                };
            }
            let desk = self.tasks.trace.desk_mut(task).expect("found above");
            if desk.tracee.as_ref().is_some_and(|t| t.halt.is_some()) {
                return Next::Wait;
            }
            if let Some((halt, given, by)) = desk.resumed.take() {
                self.go_on(task, halt, given, by);
                continue;
            }
            let Some(step) = desk.steps.pop_front() else {
                let regs = std::mem::take(&mut desk.dirty).then(|| desk.regs.clone());
                let traced = desk.tracee.is_some();
                self.tasks.trace.tidy(task);
                if let Some(pid) = self.tasks.pid_of(task) {
                    self.settle(pid);
                }
                return Next::Go { regs, traced };
            };
            self.step(task, step);
        }
    }

    fn step(&mut self, task: TaskId, step: Step) {
        if let Step::Die(signal) = step {
            let fatal = self
                .tasks
                .trace
                .desk_mut(task)
                .and_then(|desk| desk.fatal.take());
            let sent = fatal.unwrap_or_else(|| info(signal, 0, 0, 0));
            if let Some(pid) = self.tasks.pid_of(task) {
                self.die(pid, task, signal, sent);
            }
            return;
        }
        let Some(tracee) = self.tasks.trace.tracee_mut(task) else {
            return;
        };
        let (run, options) = (tracee.run, tracee.options);
        match step {
            Step::Event { event, message } => {
                tracee.message = message;
                self.halt(task, Cause::Event, sig::SIGTRAP | event << 8);
            }
            Step::Entry | Step::Exit if run == Run::Syscall => {
                let entry = step == Step::Entry;
                tracee.message = (if entry { 1 } else { 2 }, false);
                let good = if options & option::SYSGOOD != 0 {
                    0x80
                } else {
                    0
                };
                let cause = if entry {
                    Cause::SyscallEntry
                } else {
                    Cause::SyscallExit
                };
                self.halt(task, cause, sig::SIGTRAP | good);
            }
            Step::Signals => self.next_signal(task),
            Step::Entry | Step::Exit | Step::Die(_) => {}
        }
    }

    /// The stop of the process, or the next signal, that `task` is to stop for.
    fn next_signal(&mut self, task: TaskId) {
        let pid = self.tasks.pid_of(task).expect("the calling task exists");
        let stopped = self
            .tasks
            .get(pid)
            .is_some_and(|process| process.life == Life::Stopped);
        let tracee = self.tasks.trace.tracee_mut(task).expect("a traced task");
        if std::mem::take(&mut tracee.trap) {
            self.push_front(task, Step::Signals);
            self.halt_for_group(task, stopped);
            return;
        }
        let entry = self.tasks.task(task).expect("the calling task exists");
        if entry.committed.is_some() {
            return;
        }
        let Some(signal) = self.deliverable(task).next() else {
            return;
        };
        let Some(sent) = self.dequeue(task, signal) else {
            return;
        };
        self.push_front(task, Step::Signals);
        self.halt_with(task, Cause::Signal, signal.number(), Some(sent));
    }

    fn halt_for_group(&mut self, task: TaskId, stopped: bool) {
        let tracee = self.tasks.trace.tracee_mut(task).expect("a traced task");
        let signal = match tracee.group {
            Some(signal) if stopped => signal.number(),
            _ if stopped => sig::SIGSTOP,
            _ => sig::SIGTRAP,
        };
        if tracee.seized {
            self.halt(task, Cause::Group, signal | event::STOP << 8);
        } else if stopped {
            self.halt_with(task, Cause::Group, signal, None);
        }
    }

    fn push_front(&mut self, task: TaskId, step: Step) {
        if let Some(desk) = self.tasks.trace.desk_mut(task) {
            desk.steps.push_front(step);
        }
    }

    /// Stops `task` with the `siginfo` Linux makes for a stop that is no signal.
    fn halt(&mut self, task: TaskId, cause: Cause, code: u32) {
        let pid = self.tasks.pid_of(task).expect("the calling task exists");
        let uid = self.tasks.get(pid).map_or(0, |process| process.cred.ruid);
        let signal = Signal::new((code & 0x7f).cast_signed()).expect("a stop has a signal");
        let sent = info(signal, code.cast_signed(), task.as_u32(), uid);
        self.halt_with(task, cause, code, Some(sent));
    }

    fn halt_with(&mut self, task: TaskId, cause: Cause, code: u32, sent: Option<Siginfo>) {
        let Some(tracee) = self.tasks.trace.tracee_mut(task) else {
            return;
        };
        tracee.halt = Some(Halt {
            cause,
            code,
            info: sent,
            reported: false,
            listening: false,
        });
        let tracer = tracee.tracer;
        self.tell_tracer(tracer, task, sig::CLD_TRAPPED.cast_signed(), code & 0x7f);
    }

    /// Tells a tracer with `SIGCHLD` that something came of a thread it traces.
    fn tell_tracer(&mut self, tracer: Pid, task: TaskId, code: i32, status: u32) {
        self.waits.fire(WaitKey::ChildOf(tracer));
        let Some(process) = self.tasks.live(tracer) else {
            return;
        };
        let action = process.actions.get(Signal::CHLD);
        let of_stop = code == sig::CLD_TRAPPED.cast_signed();
        if action.handler == Handler::Ignore || of_stop && action.has(sig::SA_NOCLDSTOP) {
            return;
        }
        let uid = self
            .tasks
            .pid_of(task)
            .and_then(|pid| self.tasks.get(pid))
            .map_or(0, |process| process.cred.ruid);
        let sent = Siginfo {
            si_status: status.cast_signed(),
            ..info(Signal::CHLD, code, task.as_u32(), uid)
        };
        self.send(Target::Process(tracer), Signal::CHLD, sent);
    }

    /// Lets a stopped thread go on as its tracer asked, with signal `given` or none.
    pub(crate) fn release_halt(&mut self, task: TaskId, run: Run, given: u32) {
        let Some(desk) = self.tasks.trace.desk_mut(task) else {
            return;
        };
        let Some(tracee) = desk.tracee.as_mut() else {
            return;
        };
        let Some(halt) = tracee.halt.take() else {
            return;
        };
        tracee.run = run;
        let tracer = tracee.tracer;
        desk.resumed = Some((halt, given, tracer));
        self.nudge(task);
    }

    /// What becomes of the signal a thread is let go with.
    fn go_on(&mut self, task: TaskId, halt: Halt, given: u32, by: Pid) {
        let Some(signal) = Signal::new(given.cast_signed()) else {
            return;
        };
        let pid = self.tasks.pid_of(task).expect("the calling task exists");
        match halt.cause {
            Cause::Signal => {
                let uid = self.tasks.get(by).map_or(0, |tracer| tracer.cred.ruid);
                let sent = halt
                    .info
                    .filter(|sent| sent.si_signo == signal.raw())
                    .unwrap_or_else(|| info(signal, sig::SI_USER.cast_signed(), by.as_u32(), uid));
                self.let_in(task, pid, signal, sent);
            }
            Cause::SyscallEntry | Cause::SyscallExit => {
                let sent = info(signal, sig::SI_KERNEL.cast_signed(), 0, 0);
                self.send(Target::Task(task), signal, sent);
            }
            Cause::Group | Cause::Event => {}
        }
    }

    /// Delivers a signal its tracer let through.
    fn let_in(&mut self, task: TaskId, pid: Pid, signal: Signal, sent: Siginfo) {
        if signal == Signal::KILL {
            self.exit(pid, ExitStatus::Signaled(signal));
            return;
        }
        let action = self
            .tasks
            .get(pid)
            .expect("a live process")
            .actions
            .get(signal);
        let entry = self.tasks.task_mut(task).expect("the calling task exists");
        // The tracer may have put another in its place.
        if entry.mask.has(signal) {
            entry.pending.push(signal, sent);
            return;
        }
        match action.handler {
            Handler::Catch(_) => entry.committed = Some(sent),
            Handler::Ignore => {}
            Handler::Default => match signal.default_action() {
                DefaultAction::Ignore | DefaultAction::Continue => {}
                _ if self.shielded(pid, signal) => {}
                DefaultAction::Stop if signal != Signal::STOP && self.orphaned(pid, None) => {}
                DefaultAction::Stop => self.stop(pid, signal),
                DefaultAction::Terminate | DefaultAction::Core => {
                    self.push_front(task, Step::Die(signal));
                    if let Some(desk) = self.tasks.trace.desk_mut(task) {
                        desk.fatal = Some(sent);
                    }
                    let asked = self
                        .tasks
                        .trace
                        .tracee(task)
                        .is_some_and(|t| t.options & option::EXIT != 0);
                    if asked {
                        let message = (u64::from(signal.number()), false);
                        self.push_front(
                            task,
                            Step::Event {
                                event: event::EXIT,
                                message,
                            },
                        );
                    }
                }
            },
        }
    }

    /// Stops `task` where it can: `PTRACE_INTERRUPT`, and what a seized thread does when its
    /// process stops or goes on.
    pub(crate) fn trap(&mut self, task: TaskId) {
        let Some(tracee) = self.tasks.trace.tracee_mut(task) else {
            return;
        };
        if tracee.halt.is_some_and(|halt| halt.listening) {
            // It listens for just this.
            let stopped = self
                .tasks
                .pid_of(task)
                .and_then(|pid| self.tasks.get(pid))
                .is_some_and(|process| process.life == Life::Stopped);
            self.halt_for_group(task, stopped);
            return;
        }
        tracee.trap = true;
        self.nudge(task);
    }

    /// `task` listens now: what it would have heard since it stopped is told at once.
    pub(crate) fn trap_again(&mut self, task: TaskId) {
        let tracee = self.tasks.trace.tracee_mut(task);
        if tracee.is_some_and(|tracee| std::mem::take(&mut tracee.trap)) {
            self.trap(task);
        }
    }

    /// The process `pid` stopped for `signal`: so do its traced threads, each for its tracer.
    pub(super) fn trap_all(&mut self, pid: Pid, signal: Option<Signal>) {
        if self.tasks.trace.is_idle() {
            return;
        }
        let tasks = self
            .tasks
            .get(pid)
            .map_or_else(Vec::new, |process| process.tasks.clone());
        for task in tasks {
            let Some(tracee) = self.tasks.trace.tracee_mut(task) else {
                continue;
            };
            // One that was attached to and not seized is not told that its process goes on.
            if signal.is_none() && !tracee.seized {
                tracee.trap = false;
                continue;
            }
            tracee.group = signal;
            self.trap(task);
        }
    }

    /// Whether the parent of `pid` learns of its stops as its tracer, and not again as its
    /// parent.
    pub(super) fn traced_by_parent(&self, pid: Pid) -> bool {
        !self.tasks.trace.is_idle()
            && self.tasks.tracer_of(pid) == self.tasks.get(pid).map(|process| process.parent)
    }

    /// Begins to trace `task` for `tracer`, as `PTRACE_SEIZE` and `PTRACE_ATTACH` do.
    pub(crate) fn attach(&mut self, task: TaskId, tracer: Pid, seized: bool, options: u32) {
        self.tasks.trace.attach(task, tracer, seized, options);
        let pid = self.tasks.pid_of(task).expect("the caller checked it");
        let process = self.tasks.get(pid).expect("a live process");
        if process.life == Life::Stopped {
            let group = match process.report {
                Some(JobReport::Stopped(signal)) => signal,
                _ => Signal::STOP,
            };
            let tracee = self.tasks.trace.tracee_mut(task).expect("just attached");
            tracee.group = Some(group);
            tracee.trap = true;
        }
        if !seized {
            let sent = info(Signal::STOP, sig::SI_USER.cast_signed(), 0, 0);
            self.send(Target::Task(task), Signal::STOP, sent);
        }
        self.nudge(task);
    }

    /// Ends the tracing of `task`; one that was stopped goes on with signal `given`.
    pub(crate) fn detach(&mut self, task: TaskId, given: u32) {
        let Some(desk) = self.tasks.trace.desk_mut(task) else {
            return;
        };
        let Some(tracee) = desk.tracee.take() else {
            return;
        };
        desk.steps.retain(|step| matches!(step, Step::Die(_)));
        if let Some(halt) = tracee.halt {
            desk.resumed = Some((halt, given, tracee.tracer));
        }
        if desk.resumed.is_none() {
            self.tasks.trace.tidy(task);
        }
        self.nudge(task);
    }

    /// The thread or process `made` was started by `parent`: with the option for it, it is
    /// traced by whoever traces the parent, which stops to say so.
    pub(crate) fn cloned(&mut self, parent: TaskId, made: TaskId) {
        const VFORK: u32 = 0x4000;
        if self.tasks.trace.is_idle() {
            return;
        }
        let Some(desk) = self.tasks.trace.desk_mut(parent) else {
            return;
        };
        let flags = desk.cloning.take().unwrap_or(sig::SIGCHLD);
        let Some(tracee) = desk.tracee.as_ref() else {
            return;
        };
        let (event, asked) = if flags & VFORK != 0 {
            (event::VFORK, option::VFORK)
        } else if flags & 0xff == sig::SIGCHLD {
            (event::FORK, option::FORK)
        } else {
            (event::CLONE, option::CLONE)
        };
        let (tracer, seized, options) = (tracee.tracer, tracee.seized, tracee.options);
        let message = (u64::from(made.as_u32()), true);
        if options & asked != 0 {
            desk.steps.push_back(Step::Event { event, message });
        }
        if options & asked == 0 {
            return;
        }
        self.tasks.trace.attach(made, tracer, seized, options);
        if seized {
            self.tasks
                .trace
                .tracee_mut(made)
                .expect("just attached")
                .trap = true;
        } else {
            let sent = info(Signal::STOP, sig::SI_USER.cast_signed(), 0, 0);
            let entry = self.tasks.task_mut(made).expect("just made");
            entry.pending.push(Signal::STOP, sent);
        }
    }

    /// The parent `task` no longer waits for `child`, which it made with `CLONE_VFORK`.
    pub(crate) fn vfork_done(&mut self, task: TaskId, child: Pid) {
        let Some(desk) = self.tasks.trace.desk_mut(task) else {
            return;
        };
        let asked = |tracee: &Tracee| tracee.options & option::VFORK_DONE != 0;
        if desk.tracee.as_ref().is_some_and(asked) {
            let message = (u64::from(child.as_u32()), true);
            let event = event::VFORK_DONE;
            desk.steps.push_back(Step::Event { event, message });
        }
    }

    /// The child `pid` of a `vfork` has run another program, or ended: its parent goes on.
    pub(crate) fn vfork_over(&mut self, pid: Pid) {
        let lent = self.tasks.get_mut(pid).and_then(|it| it.lent.take());
        if lent.is_some() {
            self.waits.fire(WaitKey::Lent(pid));
        }
    }

    /// `pid` ended, which its children need not wait for.
    pub(crate) fn vfork_left(&mut self, pid: Pid) {
        let of = |process: &crate::task::Process| {
            let lent = process.lent.as_ref();
            lent.is_some_and(|lent| lent.by == pid)
                .then_some(process.pid)
        };
        let children: Vec<Pid> = self.tasks.processes().filter_map(of).collect();
        for child in children {
            self.vfork_over(child);
        }
    }

    /// The thread of `pid` that is in a `clone` for a thread.
    pub(crate) fn cloner(&self, pid: Pid) -> Option<TaskId> {
        if self.tasks.trace.is_idle() {
            return None;
        }
        let process = self.tasks.get(pid)?;
        process.tasks.iter().copied().find(|task| {
            self.tasks
                .trace
                .desk(*task)
                .is_some_and(|desk| desk.cloning.is_some())
        })
    }

    /// `caller` replaced its image: the main thread goes on in its place, and stops as Linux
    /// has a thread stop at an `execve`. A program that no runner of riscv64 code runs cannot
    /// be traced: its tracer sees it no more until it ends.
    pub(crate) fn execed(&mut self, caller: TaskId, main: TaskId, tracing: bool) {
        if self.tasks.trace.is_idle() {
            return;
        }
        // The caller takes the place of the main thread, of which nobody hears again.
        if main != caller {
            self.clear(main);
        }
        let Some(tracee) = self.clear(caller).filter(|_| tracing) else {
            return;
        };
        let (options, seized) = (tracee.options, tracee.seized);
        self.tasks
            .trace
            .attach(main, tracee.tracer, seized, options);
        let desk = self.tasks.trace.desk_mut(main).expect("just attached");
        desk.tracee.as_mut().expect("just attached").run = tracee.run;
        if options & option::EXEC != 0 {
            desk.steps.push_back(Step::Event {
                event: event::EXEC,
                message: (u64::from(caller.as_u32()), true),
            });
        }
        desk.steps.push_back(Step::Exit);
        if options & option::EXEC == 0 && !seized {
            let pid = main.as_u32();
            let sent = info(Signal::TRAP, sig::SI_USER.cast_signed(), pid, 0);
            let entry = self.tasks.task_mut(main).expect("the main task stays");
            entry.pending.push(Signal::TRAP, sent);
        }
    }

    /// Clears the desk of a thread that has no runner any more: who asked for its memory gets
    /// nothing. Returns by whom it was traced.
    fn clear(&mut self, task: TaskId) -> Option<Tracee> {
        self.tasks.trace.withdraw(task);
        let desk = self.tasks.trace.desks.remove(&task)?;
        for mail in desk.mail {
            self.reply_to(mail.from, Vec::new());
        }
        if let Some(suspended) = desk.suspended {
            for (_, pinned) in suspended.state.pins {
                self.release(pinned);
            }
        }
        desk.tracee
    }

    /// A thread ended: who asked for its memory gets nothing, and the tracer of a thread whose
    /// process goes on or that is not the main one learns of it.
    pub(crate) fn trace_ended(&mut self, task: TaskId, pid: Pid, status: ExitStatus) {
        if self.tasks.trace.is_idle() {
            return;
        }
        let Some(tracee) = self.clear(task) else {
            return;
        };
        if self.tasks.live(tracee.tracer).is_none() {
            return;
        }
        if task == TaskId::main(pid) {
            let parent = self.tasks.get(pid).map(|process| process.parent);
            if parent != Some(tracee.tracer) {
                self.tasks.trace.held.insert(pid, (tracee.tracer, status));
            }
            return;
        }
        let uid = self.tasks.get(pid).map_or(0, |process| process.cred.uid);
        self.tasks.trace.ended.push(Ended {
            tracer: tracee.tracer,
            task,
            pid,
            uid,
            status,
        });
        let (code, value) = status.child_code();
        self.tell_tracer(tracee.tracer, task, code, value.cast_unsigned());
    }

    /// Whether the end of `pid` waits for its tracer, which is told of it.
    pub(super) fn hold_exit(&mut self, pid: Pid) -> bool {
        let Some((tracer, status)) = self.tasks.trace.held.get(&pid).copied() else {
            return false;
        };
        let Some(process) = self.tasks.live(tracer) else {
            self.tasks.trace.held.remove(&pid);
            return false;
        };
        let action = process.actions.get(Signal::CHLD);
        let (code, value) = status.child_code();
        self.tell_tracer(tracer, TaskId::main(pid), code, value.cast_unsigned());
        // One that ignores its children does not wait for them.
        if action.handler == Handler::Ignore || action.has(sig::SA_NOCLDWAIT) {
            self.tasks.trace.held.remove(&pid);
            return false;
        }
        true
    }

    /// The tracer of `pid` has waited for its end, which is now its parent's to learn.
    pub(crate) fn unhold(&mut self, pid: Pid) {
        if let Some((_, status)) = self.tasks.trace.held.remove(&pid)
            && self.tasks.get(pid).is_some()
        {
            self.notify_exit(pid, status);
        }
    }

    /// `pid` ended, and traces no more: the threads it traced go on, or end when it asked for
    /// that.
    pub(super) fn tracer_ended(&mut self, pid: Pid) {
        self.tasks.trace.ended.retain(|ended| ended.tracer != pid);
        for task in self.tasks.trace.tracees_of(pid) {
            let Some(tracee) = self.tasks.trace.tracee(task) else {
                continue;
            };
            let owner = self.tasks.pid_of(task);
            if let Some(owner) = owner.filter(|_| tracee.options & option::EXITKILL != 0) {
                self.exit(owner, ExitStatus::Signaled(Signal::KILL));
                continue;
            }
            // A signal it was stopped for and nobody saw is still for it.
            let given = match tracee.halt {
                Some(halt) if halt.cause == Cause::Signal && !halt.reported => halt.code & 0x7f,
                _ => 0,
            };
            self.detach(task, given);
        }
        for held in self.tasks.trace.held_for(pid) {
            self.unhold(held);
        }
    }

    /// Whether whoever traces `pid` keeps it from gaining the rights of a set-user-ID program.
    pub(crate) fn traced_by_a_user(&self, pid: Pid) -> bool {
        if self.tasks.trace.is_idle() {
            return false;
        }
        let Some(process) = self.tasks.get(pid) else {
            return false;
        };
        process.tasks.iter().any(|task| {
            self.tasks.trace.tracee(*task).is_some_and(|tracee| {
                self.tasks.get(tracee.tracer).is_none_or(|tracer| {
                    !tracer.cred.can_in(&process.cred.user_ns, cap::SYS_PTRACE)
                })
            })
        })
    }
}
