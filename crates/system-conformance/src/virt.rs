//! Runs a script on the virtual kernel, passing every call through the frame decoder.
//!
//! Label 0 is the first process. A label that first appears in an ordinary step is a thread of
//! it, sharing its descriptors; a label created by a spawn step is the main task of a child
//! process. A call that parks stays parked until another step wakes it; when nothing can, the
//! virtual clock jumps to the deadline the kernel asked the host for.
//!
//! After every step the session plays the runner of each idle task: it takes the signals the
//! task must run handlers for with `nuriteo_sigtake`, records each run, and restores the mask.
//! Linux stacks one frame per signal taken back to back, so handlers run in the reverse order
//! of taking; a signal the restored mask unblocks gets a frame of its own before the next
//! older frame runs. A call that returns the restart marker is resubmitted after its handlers.

use std::collections::{BTreeMap, BTreeSet};

use system_core::abi::{
    FrameBuilder, NuriteoSignal, Sigaction, Siginfo, SpawnBlock, at, nr, open, signal,
};
use system_core::host::{TestClock, TestHost, TestRunners};
use system_core::storage::{MemDevice, Policy, Store};
use system_core::wait::{Reply, Slot, SysOutcome};
use system_core::{Kernel, Pid, ProcessImage, TaskId};

use crate::outcome::{Ids, Outcome, Run, Timing};
use crate::script::{
    Arg, Call, DELIVERIES, Expect, FileAction, HANDLER_TOKEN, READ_DRAINED, Resolver, Script,
    Spawn, Step, TaskLabel,
};

/// Scratch directory every virtual run works in.
pub const ROOT: &str = "/tmp/conformance";

/// The store `/tmp`, where a virtual run's scratch directory lives, is mounted from; both must
/// behave alike.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Backend {
    /// Kernel memory, as every boot mounts `/tmp`.
    Memory,
    /// A persistent store on a memory device, as every boot mounts `/`.
    Persistent,
}

impl Backend {
    /// Both backends.
    pub const ALL: [Self; 2] = [Self::Memory, Self::Persistent];

    fn kernel(self, host: TestHost) -> Kernel {
        match self {
            Self::Memory => Kernel::new(host),
            Self::Persistent => {
                Kernel::with_stores(host, persistent(), persistent()).expect("the seeds fit")
            }
        }
    }
}

/// The executable spawn steps start: a WebAssembly header outside the scratch directory.
const CHILD: &str = "/tmp/conformance-child";

/// User and group the virtual kernel runs processes as.
pub(crate) const USER: u32 = 1000;

/// Clock jumps one step may take before it counts as never returning, as the Linux runner's
/// time limit does.
const MAX_JUMPS: usize = 1000;

/// The return value asking the runner to run handlers and resubmit the call.
const RESTART: i64 = -(signal::ERESTARTSYS as i64);

/// A parked step and the frame to resubmit when it restarts.
#[derive(Debug)]
struct Parked {
    step: usize,
    frame: Vec<u8>,
}

/// A signal taken for a handler: what the handler records and the mask its return restores.
#[derive(Debug, Clone, Copy)]
struct Taken {
    signo: i32,
    code: i32,
    restore: u64,
}

/// A kernel with the scratch directory set up, driven one step at a time.
#[derive(Debug)]
pub struct Session {
    kernel: Kernel,
    clock: TestClock,
    runners: TestRunners,
    /// The first process's task, which the runner's own process stands for.
    main: TaskId,
    tasks: BTreeMap<TaskLabel, TaskId>,
    ids: Ids,
    /// Labels whose process has exited.
    dead: BTreeSet<TaskLabel>,
    /// Processes already reported stopped by the host.
    stopped: usize,
    outcomes: Vec<Option<Outcome>>,
    /// Steps whose call is parked, by the task that made it.
    pending: BTreeMap<TaskId, Parked>,
    /// For each step expected to block, the step that releases it.
    releases: BTreeMap<usize, usize>,
    /// Handler runs recorded per process, in the order the handlers ran.
    deliveries: BTreeMap<Pid, Vec<(i32, i32)>>,
}

impl Session {
    /// Boots a kernel, enters the scratch directory, and writes the child executable.
    ///
    /// # Panics
    ///
    /// Panics when the scratch directory cannot be set up.
    #[must_use]
    pub fn new() -> Self {
        Self::on(Backend::Memory)
    }

    /// A session whose scratch directory lives on `backend`.
    ///
    /// # Panics
    ///
    /// Panics when the scratch directory cannot be set up.
    #[must_use]
    pub fn on(backend: Backend) -> Self {
        let host = TestHost::new(0);
        let clock = host.clock();
        let runners = host.runners();
        let mut kernel = backend.kernel(host);
        let main = kernel
            .create_process(Pid::INIT, ProcessImage::default())
            .expect("init exists");
        let pid = kernel.pid_of(main).expect("the first process runs");
        let mut ids = Ids::default();
        ids.insert(
            TaskLabel(0),
            i64::from(pid.as_u32()),
            i64::from(main.as_u32()),
        );
        let mut session = Self {
            kernel,
            clock,
            runners,
            main,
            tasks: BTreeMap::from([(TaskLabel(0), main)]),
            ids,
            dead: BTreeSet::new(),
            stopped: 0,
            outcomes: Vec::new(),
            pending: BTreeMap::new(),
            releases: BTreeMap::new(),
            deliveries: BTreeMap::new(),
        };
        let cwd = Arg::Int(i64::from(at::AT_FDCWD));
        for call in [
            Call {
                nr: nr::MKDIRAT,
                args: vec![cwd.clone(), path(ROOT), Arg::Int(0o755)],
            },
            Call {
                nr: nr::OPENAT,
                args: vec![
                    cwd.clone(),
                    path(CHILD),
                    Arg::Int(i64::from(open::O_CREAT | open::O_WRONLY)),
                    Arg::Int(0o755),
                ],
            },
            Call {
                nr: nr::WRITE,
                args: vec![
                    Arg::Int(0),
                    Arg::In(b"\0asm\x01\0\0\0".to_vec()),
                    Arg::Int(8),
                ],
            },
            Call {
                nr: nr::CLOSE,
                args: vec![Arg::Int(0)],
            },
            Call {
                nr: nr::CHDIR,
                args: vec![path(ROOT)],
            },
            Call {
                nr: nr::RT_SIGACTION,
                args: vec![
                    Arg::Int(i64::from(signal::SIGPIPE)),
                    Arg::In(ignore_action()),
                    Arg::Null,
                    Arg::Int(8),
                ],
            },
        ] {
            assert!(session.call(&call).ret >= 0, "scratch setup {call:?}");
        }
        session
    }

    /// Runs step `index` of a script, then collects the calls it woke and runs handlers.
    ///
    /// # Panics
    ///
    /// Panics when the step's task is still waiting on an earlier step.
    pub fn step(&mut self, index: usize, step: &Step) {
        if self.outcomes.len() <= index {
            self.outcomes.resize(index + 1, None);
        }
        let task = self.task(step.task);
        if let Some(task) = task.filter(|_| !self.dead.contains(&step.task)) {
            assert!(
                !self.pending.contains_key(&task),
                "step {index}: {:?} is still blocked",
                step.task
            );
            if step.call.nr == DELIVERIES {
                let pid = self
                    .kernel
                    .pid_of(task)
                    .expect("live labels have a process");
                let runs = self.deliveries.remove(&pid).unwrap_or_default();
                self.outcomes[index] = Some(outcome(
                    count(runs.len()),
                    &encode(&runs),
                    Timing::AsExpected,
                ));
            } else {
                let frame = self.build(task, &step.call);
                self.submit(index, step, task, frame);
            }
        } else {
            self.outcomes[index] = Some(outcome(0, &[], Timing::Exited));
        }
        self.settle(index);
        let released: Vec<usize> = self
            .releases
            .iter()
            .filter(|(blocked, until)| **until == index && self.outcomes[**blocked].is_none())
            .map(|(blocked, _)| *blocked)
            .collect();
        for blocked in released {
            self.finish(blocked, index);
        }
    }

    /// The task of `label`, adding a thread to the first process for a new label; `None`
    /// when the label is new and the first process has exited.
    fn task(&mut self, label: TaskLabel) -> Option<TaskId> {
        if let Some(task) = self.tasks.get(&label) {
            return Some(*task);
        }
        let task = self.kernel.create_thread(self.main)?;
        let pid = self.ids.get(TaskLabel(0)).expect("label 0 exists").pid;
        self.ids.insert(label, pid, i64::from(task.as_u32()));
        self.tasks.insert(label, task);
        Some(task)
    }

    /// Submits a step's first attempt and records what it came to.
    fn submit(&mut self, index: usize, step: &Step, task: TaskId, frame: Vec<u8>) {
        match self.drive(task, frame.clone()) {
            SysOutcome::Done(reply) => {
                let timing = if matches!(step.expect, Expect::BlocksUntil { .. }) {
                    Timing::Early
                } else {
                    Timing::AsExpected
                };
                if let [Arg::Spawn(spawn)] = step.call.args.as_slice()
                    && reply.ret > 0
                {
                    self.adopt(spawn, reply.ret);
                }
                self.outcomes[index] = Some(outcome(reply.ret, reply.output(), timing));
            }
            SysOutcome::Blocked => {
                self.pending.insert(task, Parked { step: index, frame });
                if let Expect::BlocksUntil { until, .. } = step.expect {
                    self.releases.insert(index, until);
                } else {
                    self.finish(index, index);
                }
            }
            SysOutcome::Exited => self.outcomes[index] = Some(outcome(0, &[], Timing::Exited)),
        }
    }

    /// Maps the label of a spawned child to the main task of process `pid`.
    fn adopt(&mut self, spawn: &Spawn, pid: i64) {
        let raw = u32::try_from(pid).expect("pids are positive u32");
        self.tasks
            .insert(spawn.child, TaskId::main(Pid::from_raw(raw)));
        self.ids.insert(spawn.child, pid, pid);
        self.dead.remove(&spawn.child);
    }

    /// Submits `frame`, running handlers and resubmitting while the call asks to restart.
    fn drive(&mut self, task: TaskId, frame: Vec<u8>) -> SysOutcome {
        loop {
            match self.kernel.submit(task, Slot::Sync, frame.clone()) {
                SysOutcome::Done(reply) if reply.ret == RESTART => {
                    self.run_handlers(task);
                }
                other => return other,
            }
        }
    }

    /// Collects woken calls, runs handlers of idle tasks, and notes exited processes until
    /// nothing changes.
    fn settle(&mut self, now: usize) {
        loop {
            let mut changed = self.collect(now);
            let idle: BTreeSet<TaskId> = self
                .tasks
                .iter()
                .filter(|(label, task)| {
                    !self.dead.contains(label) && !self.pending.contains_key(task)
                })
                .map(|(_, task)| *task)
                .collect();
            for task in idle {
                changed |= self.run_handlers(task);
            }
            changed |= self.note_exits();
            if !changed {
                return;
            }
        }
    }

    /// Marks labels of processes the host stopped as exited, with their parked steps.
    fn note_exits(&mut self) -> bool {
        let stopped = self.runners.stopped();
        if stopped.len() == self.stopped {
            return false;
        }
        for pid in &stopped[self.stopped..] {
            let raw = i64::from(pid.as_u32());
            let labels: Vec<TaskLabel> = self
                .tasks
                .keys()
                .copied()
                .filter(|label| self.ids.get(*label).is_some_and(|id| id.pid == raw))
                .collect();
            for label in labels {
                self.dead.insert(label);
                if let Some(parked) = self.pending.remove(&self.tasks[&label]) {
                    self.outcomes[parked.step] = Some(outcome(0, &[], Timing::Exited));
                }
            }
        }
        self.stopped = stopped.len();
        true
    }

    /// Records replies of parked calls; one that returns before its releasing step is early.
    fn collect(&mut self, now: usize) -> bool {
        let mut any = false;
        loop {
            let replies: Vec<Reply> = self.kernel.completions().collect();
            if replies.is_empty() {
                return any;
            }
            any = true;
            for reply in replies {
                let task = reply.task;
                let parked = self
                    .pending
                    .remove(&reply.task)
                    .expect("replies come from pending steps");
                let result = if reply.ret == RESTART {
                    self.run_handlers(reply.task);
                    self.drive(reply.task, parked.frame.clone())
                } else {
                    SysOutcome::Done(reply)
                };
                match result {
                    SysOutcome::Done(reply) => {
                        let timing = match self.releases.get(&parked.step) {
                            Some(until) if now < *until => Timing::Early,
                            _ => Timing::AsExpected,
                        };
                        self.outcomes[parked.step] =
                            Some(outcome(reply.ret, reply.output(), timing));
                    }
                    SysOutcome::Blocked => {
                        self.pending.insert(task, parked);
                    }
                    SysOutcome::Exited => {
                        self.outcomes[parked.step] = Some(outcome(0, &[], Timing::Exited));
                    }
                }
            }
        }
    }

    /// Runs the handlers `task` must run now, as Linux would on its return to user space.
    fn run_handlers(&mut self, task: TaskId) -> bool {
        let Some(pid) = self.kernel.pid_of(task) else {
            return false;
        };
        let mut frames: Vec<Taken> = Vec::new();
        let mut ran = false;
        loop {
            while let Some(taken) = self.take(task) {
                frames.push(taken);
            }
            let Some(top) = frames.pop() else {
                return ran;
            };
            ran = true;
            self.deliveries
                .entry(pid)
                .or_default()
                .push((top.signo, top.code));
            let mut frame = FrameBuilder::new(nr::RT_SIGPROCMASK, task.as_u32());
            frame
                .arg(0, i64::from(signal::SIG_SETMASK))
                .input(1, &top.restore.to_le_bytes())
                .arg(2, 0)
                .arg(3, 8);
            if !matches!(
                self.kernel.submit(task, Slot::Sync, frame.build()),
                SysOutcome::Done(_)
            ) {
                return true;
            }
        }
    }

    /// Takes the next signal `task` must run a handler for.
    fn take(&mut self, task: TaskId) -> Option<Taken> {
        let mut frame = FrameBuilder::new(nr::NURITEO_SIGTAKE, task.as_u32());
        frame.output(0, NuriteoSignal::SIZE);
        let reply = match self.kernel.submit(task, Slot::Sync, frame.build()) {
            SysOutcome::Done(reply) => reply,
            SysOutcome::Blocked => {
                self.kernel.cancel(task, Slot::Sync);
                return None;
            }
            SysOutcome::Exited => return None,
        };
        if reply.ret <= 0 {
            return None;
        }
        let out = reply.output();
        let header = NuriteoSignal::decode(out);
        let info = Siginfo::decode(&out[NuriteoSignal::SIZE - Siginfo::SIZE..]);
        Some(Taken {
            signo: info.si_signo,
            code: info.si_code,
            restore: header.mask,
        })
    }

    /// Lets time pass until step `index` returns, or gives up when no deadline is pending.
    fn finish(&mut self, index: usize, now: usize) {
        let mut jumps = 0;
        self.settle(now);
        while self.outcomes[index].is_none() {
            jumps += 1;
            match self.clock.wake_request() {
                Some(wake) if wake > self.clock.monotonic() && jumps <= MAX_JUMPS => {
                    self.clock.advance_to(wake);
                    self.kernel.tick();
                    self.settle(now);
                }
                _ => {
                    let task = *self
                        .pending
                        .iter()
                        .find(|(_, parked)| parked.step == index)
                        .expect("an unfinished step is pending")
                        .0;
                    self.pending.remove(&task);
                    assert!(
                        self.kernel.cancel(task, Slot::Sync),
                        "step {index} was parked"
                    );
                    self.outcomes[index] = Some(outcome(0, &[], Timing::Stuck));
                }
            }
        }
    }

    /// Runs one call in the first process without recording it.
    ///
    /// # Panics
    ///
    /// Panics when the call blocks.
    pub fn call(&mut self, call: &Call) -> Outcome {
        let frame = self.build(self.main, call);
        match self.kernel.submit(self.main, Slot::Sync, frame) {
            SysOutcome::Done(reply) => outcome(reply.ret, reply.output(), Timing::AsExpected),
            other => panic!("unrecorded calls finish immediately, got {other:?}"),
        }
    }

    /// The kernel under test.
    pub fn kernel(&mut self) -> &mut Kernel {
        &mut self.kernel
    }

    /// Ends the session with the outcomes of every recorded step.
    ///
    /// # Panics
    ///
    /// Panics when a step expected to block never got its releasing step.
    #[must_use]
    pub fn finish_run(mut self) -> Run {
        let unreleased: Vec<usize> = self
            .outcomes
            .iter()
            .enumerate()
            .filter(|(_, outcome)| outcome.is_none())
            .map(|(index, _)| index)
            .collect();
        for index in unreleased {
            self.finish(index, usize::MAX);
        }
        Run {
            root: ROOT.as_bytes().to_vec(),
            uid: USER,
            gid: USER,
            ids: self.ids,
            outcomes: self
                .outcomes
                .into_iter()
                .map(|outcome| outcome.expect("every step finished"))
                .collect(),
        }
    }

    fn build(&self, task: TaskId, call: &Call) -> Vec<u8> {
        let resolver = Resolver {
            earlier: &self.outcomes,
            ids: &self.ids,
        };
        if let [Arg::Spawn(spawn)] = call.args.as_slice() {
            let block = spawn_block(spawn, &resolver).encode();
            let mut builder = FrameBuilder::new(call.nr, task.as_u32());
            builder
                .arg(0, i64::from(at::AT_FDCWD))
                .input(1, &nul_terminated(CHILD.as_bytes()))
                .input(2, &block)
                .arg(3, i64::try_from(block.len()).expect("blocks are small"));
            return builder.build();
        }
        build(task, call, &resolver)
    }
}

impl Default for Session {
    fn default() -> Self {
        Self::new()
    }
}

fn persistent() -> Box<Store<MemDevice>> {
    Box::new(Store::open(MemDevice::new(), Policy::default()).expect("an empty device formats"))
}

/// Runs `script` on a fresh kernel with its scratch directory in memory.
///
/// # Panics
///
/// Panics when the scratch directory cannot be set up or a step reuses a blocked task.
#[must_use]
pub fn run(script: &Script) -> Run {
    run_on(script, Backend::Memory)
}

/// Runs `script` on a fresh kernel with its scratch directory on `backend`.
///
/// # Panics
///
/// Panics when the scratch directory cannot be set up or a step reuses a blocked task.
#[must_use]
pub fn run_on(script: &Script, backend: Backend) -> Run {
    let mut session = Session::on(backend);
    for (index, step) in script.steps.iter().enumerate() {
        session.step(index, step);
    }
    session.finish_run()
}

fn outcome(ret: i64, out: &[u8], timing: Timing) -> Outcome {
    Outcome {
        ret,
        out: out.to_vec(),
        timing,
    }
}

fn count(len: usize) -> i64 {
    i64::try_from(len).expect("counts fit in i64")
}

/// Encodes handler runs as a deliveries step reports them: `(signo, si_code)` pairs of `i32`.
pub(crate) fn encode(runs: &[(i32, i32)]) -> Vec<u8> {
    runs.iter()
        .flat_map(|(signo, code)| [signo.to_le_bytes(), code.to_le_bytes()].concat())
        .collect()
}

/// A `sigaction` that ignores the signal, as the Linux runner sets `SIGPIPE`.
fn ignore_action() -> Vec<u8> {
    let mut bytes = vec![0; Sigaction::SIZE];
    Sigaction {
        sa_handler: 1,
        ..Sigaction::default()
    }
    .encode(&mut bytes);
    bytes
}

fn path(path: &str) -> Arg {
    Arg::Str(path.as_bytes().to_vec())
}

fn int32(arg: &Arg, resolver: &Resolver<'_>) -> i32 {
    i32::try_from(arg.scalar(resolver)).expect("descriptor and group arguments fit in i32")
}

/// The `nuriteo_spawn` block for a spawn step.
fn spawn_block(spawn: &Spawn, resolver: &Resolver<'_>) -> SpawnBlock {
    let mut block = SpawnBlock::new(&[b"conformance-child"]);
    if let Some(pgroup) = &spawn.pgroup {
        block.pgroup(int32(pgroup, resolver));
    }
    if spawn.setsid {
        block.setsid();
    }
    if let Some(mask) = spawn.sigmask {
        block.sigmask(mask);
    }
    if let Some(set) = spawn.sigdefault {
        block.sigdefault(set);
    }
    for action in &spawn.actions {
        match action {
            FileAction::Close(fd) => block.close(int32(fd, resolver)),
            FileAction::Dup2 { from, to } => block.dup2(int32(from, resolver), int32(to, resolver)),
            FileAction::Open {
                fd,
                path,
                flags,
                mode,
            } => block.open(int32(fd, resolver), path, *flags, *mode),
            FileAction::Chdir(path) => block.chdir(path),
            FileAction::Fchdir(fd) => block.fchdir(int32(fd, resolver)),
        };
    }
    block
}

fn build(task: TaskId, call: &Call, resolver: &Resolver<'_>) -> Vec<u8> {
    let nr = if call.nr == READ_DRAINED {
        nr::READ
    } else {
        call.nr
    };
    let mut builder = FrameBuilder::new(nr, task.as_u32());
    for (index, arg) in call.args.iter().enumerate() {
        match arg {
            Arg::Int(_)
            | Arg::Ret(_)
            | Arg::OutInt { .. }
            | Arg::Pid(_)
            | Arg::Group(_)
            | Arg::Tid(_) => builder.arg(index, arg.scalar(resolver)),
            Arg::In(bytes) => builder.input(index, bytes),
            Arg::Str(bytes) => builder.input(index, &nul_terminated(bytes)),
            Arg::RootPath(bytes) => {
                builder.input(index, &nul_terminated(&rooted(ROOT.as_bytes(), bytes)))
            }
            Arg::Out(len) => builder.output(index, *len),
            Arg::IovIn(buffers) => {
                let buffers: Vec<&[u8]> = buffers.iter().map(Vec::as_slice).collect();
                builder.input_iovec(index, &buffers)
            }
            Arg::IovOut(lens) => builder.output_iovec(index, lens),
            Arg::Template { inout: true, .. } => builder.inout(index, &arg.fill(resolver)),
            Arg::Template { inout: false, .. } => builder.input(index, &arg.fill(resolver)),
            Arg::Action(action) => builder.input(index, &action.encode(HANDLER_TOKEN)),
            Arg::MsgIn { name, iov, control } => {
                let iov: Vec<&[u8]> = iov.iter().map(Vec::as_slice).collect();
                builder.msghdr_in(index, name.as_deref(), &iov, &control.bytes(resolver))
            }
            Arg::MsgOut { name, iov, control } => builder.msghdr_out(index, *name, iov, *control),
            Arg::Spawn(_) => panic!("a spawn block is the only argument of a spawn step"),
            Arg::Null => builder.arg(index, 0),
        };
    }
    builder.build()
}

/// Appends a NUL terminator.
pub(crate) fn nul_terminated(bytes: &[u8]) -> Vec<u8> {
    let mut out = bytes.to_vec();
    out.push(0);
    out
}

/// Joins the scratch root and a relative suffix.
pub(crate) fn rooted(root: &[u8], suffix: &[u8]) -> Vec<u8> {
    let mut out = root.to_vec();
    if !suffix.is_empty() {
        out.push(b'/');
        out.extend_from_slice(suffix);
    }
    out
}
