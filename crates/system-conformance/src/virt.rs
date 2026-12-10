//! Runs a script on the virtual kernel, passing every call through the frame decoder.
//!
//! Each task label is a thread of one process, so descriptors are shared between tasks. A call
//! that parks stays parked until another step wakes it; when nothing can, the virtual clock
//! jumps to the deadline the kernel asked the host for.

use std::collections::BTreeMap;

use system_core::abi::{FrameBuilder, Sigaction, at, nr, signal};
use system_core::host::{TestClock, TestHost};
use system_core::wait::{Slot, SysOutcome};
use system_core::{Kernel, Pid, ProcessImage, TaskId};

use crate::outcome::{Outcome, Run, Timing};
use crate::script::{Arg, Call, Expect, Script, Step, TaskLabel};

/// Scratch directory every virtual run works in.
pub const ROOT: &str = "/tmp/conformance";

/// User and group the virtual kernel runs processes as.
const USER: u32 = 1000;

/// Clock jumps one step may take before it counts as never returning, as the Linux runner's
/// time limit does.
const MAX_JUMPS: usize = 1000;

/// A kernel with the scratch directory set up, driven one step at a time.
#[derive(Debug)]
pub struct Session {
    kernel: Kernel,
    clock: TestClock,
    /// The first process's task, which the runner's own process stands for.
    main: TaskId,
    tasks: BTreeMap<TaskLabel, TaskId>,
    outcomes: Vec<Option<Outcome>>,
    /// Steps whose call is parked, by the task that made it.
    pending: BTreeMap<TaskId, usize>,
    /// For each step expected to block, the step that releases it.
    releases: BTreeMap<usize, usize>,
}

impl Session {
    /// Boots a kernel and enters the scratch directory.
    ///
    /// # Panics
    ///
    /// Panics when the scratch directory cannot be set up.
    #[must_use]
    pub fn new() -> Self {
        let host = TestHost::new(0);
        let clock = host.clock();
        let mut kernel = Kernel::new(host);
        let main = kernel
            .create_process(Pid::INIT, ProcessImage::default())
            .expect("init exists");
        let mut session = Self {
            kernel,
            clock,
            main,
            tasks: BTreeMap::from([(TaskLabel(0), main)]),
            outcomes: Vec::new(),
            pending: BTreeMap::new(),
            releases: BTreeMap::new(),
        };
        for call in [
            Call {
                nr: nr::MKDIRAT,
                args: vec![
                    Arg::Int(i64::from(at::AT_FDCWD)),
                    path(ROOT),
                    Arg::Int(0o755),
                ],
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
            assert_eq!(session.call(&call).ret, 0, "scratch setup {call:?}");
        }
        session
    }

    /// Runs step `index` of a script, then collects the calls it woke.
    ///
    /// # Panics
    ///
    /// Panics when the step's task is still waiting on an earlier step.
    pub fn step(&mut self, index: usize, step: &Step) {
        if self.outcomes.len() <= index {
            self.outcomes.resize(index + 1, None);
        }
        let kernel = &mut self.kernel;
        let main = self.main;
        let task = *self.tasks.entry(step.task).or_insert_with(|| {
            kernel
                .create_thread(main)
                .expect("the first process exists")
        });
        assert!(
            !self.pending.contains_key(&task),
            "step {index}: {:?} is still blocked",
            step.task
        );
        let frame = build(task, &step.call, &self.outcomes);
        match self.kernel.submit(task, Slot::Sync, frame) {
            SysOutcome::Done(reply) => {
                let timing = if matches!(step.expect, Expect::BlocksUntil { .. }) {
                    Timing::Early
                } else {
                    Timing::AsExpected
                };
                self.outcomes[index] = Some(outcome(reply.ret, reply.output(), timing));
            }
            SysOutcome::Blocked => {
                self.pending.insert(task, index);
                if let Expect::BlocksUntil { until, .. } = step.expect {
                    self.releases.insert(index, until);
                } else {
                    self.finish(index, index);
                }
            }
            SysOutcome::Exited => panic!("step {index} exited its task"),
        }
        self.collect(index);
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

    /// Records replies of parked calls; one that returns before its releasing step is early.
    fn collect(&mut self, now: usize) {
        let replies: Vec<_> = self.kernel.completions().collect();
        for reply in replies {
            let index = self
                .pending
                .remove(&reply.task)
                .expect("replies come from pending steps");
            let timing = match self.releases.get(&index) {
                Some(until) if now < *until => Timing::Early,
                _ => Timing::AsExpected,
            };
            self.outcomes[index] = Some(outcome(reply.ret, reply.output(), timing));
        }
    }

    /// Lets time pass until step `index` returns, or gives up when no deadline is pending.
    fn finish(&mut self, index: usize, now: usize) {
        let mut jumps = 0;
        while self.outcomes[index].is_none() {
            jumps += 1;
            match self.clock.wake_request() {
                Some(wake) if wake > self.clock.monotonic() && jumps <= MAX_JUMPS => {
                    self.clock.advance_to(wake);
                    self.kernel.tick();
                    self.collect(now);
                }
                _ => {
                    let task = *self
                        .pending
                        .iter()
                        .find(|(_, pending)| **pending == index)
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
        let frame = build(self.main, call, &self.outcomes);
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
            outcomes: self
                .outcomes
                .into_iter()
                .map(|outcome| outcome.expect("every step finished"))
                .collect(),
        }
    }
}

impl Default for Session {
    fn default() -> Self {
        Self::new()
    }
}

/// Runs `script` on a fresh kernel.
///
/// # Panics
///
/// Panics when the scratch directory cannot be set up or a step reuses a blocked task.
#[must_use]
pub fn run(script: &Script) -> Run {
    let mut session = Session::new();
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

fn build(task: TaskId, call: &Call, earlier: &[Option<Outcome>]) -> Vec<u8> {
    let mut builder = FrameBuilder::new(call.nr, task.as_u32());
    for (index, arg) in call.args.iter().enumerate() {
        match arg {
            Arg::Int(_) | Arg::Ret(_) | Arg::OutInt { .. } => {
                builder.arg(index, arg.scalar(earlier))
            }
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
            Arg::Template { inout: true, .. } => builder.inout(index, &arg.fill(earlier)),
            Arg::Template { inout: false, .. } => builder.input(index, &arg.fill(earlier)),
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
