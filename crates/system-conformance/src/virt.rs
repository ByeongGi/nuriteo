//! Runs a script on the virtual kernel, passing every call through the frame decoder.

use std::collections::BTreeMap;

use system_core::abi::{
    FrameBuilder, at, decode_request, frame_output, frame_ret, nr, set_frame_ret,
};
use system_core::host::TestHost;
use system_core::wait::SysOutcome;
use system_core::{Kernel, ProcessImage, TaskId};

use crate::outcome::{Outcome, Run};
use crate::script::{Arg, Call, Expect, Script, Step, TaskLabel};

/// Scratch directory every virtual run works in.
pub const ROOT: &str = "/tmp/conformance";

/// User and group the virtual kernel runs processes as.
const USER: u32 = 1000;

/// A kernel with the scratch directory set up, driven one step at a time.
#[derive(Debug)]
pub struct Session {
    kernel: Kernel,
    tasks: BTreeMap<TaskLabel, TaskId>,
    outcomes: Vec<Outcome>,
}

impl Session {
    /// Boots a kernel and enters the scratch directory.
    ///
    /// # Panics
    ///
    /// Panics when the scratch directory cannot be set up.
    #[must_use]
    pub fn new() -> Self {
        let mut session = Self {
            kernel: Kernel::new(TestHost::new(0)),
            tasks: BTreeMap::from([(TaskLabel(0), TaskId::INIT)]),
            outcomes: Vec::new(),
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
        ] {
            let setup = execute(&mut session.kernel, TaskId::INIT, &call, &[]);
            assert_eq!(setup.ret, 0, "scratch setup {call:?}");
        }
        session
    }

    /// Runs one step and records its outcome.
    ///
    /// # Panics
    ///
    /// Panics when the step expects to block.
    pub fn step(&mut self, step: &Step) -> &Outcome {
        assert!(
            !matches!(step.expect, Expect::BlocksUntil { .. }),
            "blocking steps need the phase 2 runner"
        );
        let kernel = &mut self.kernel;
        let task = *self.tasks.entry(step.task).or_insert_with(|| {
            kernel
                .create_process(TaskId::INIT, ProcessImage::default())
                .expect("init task exists")
        });
        let outcome = execute(&mut self.kernel, task, &step.call, &self.outcomes);
        self.outcomes.push(outcome);
        self.outcomes.last().expect("just pushed")
    }

    /// Runs one call in the first process without recording it.
    pub fn call(&mut self, call: &Call) -> Outcome {
        execute(&mut self.kernel, TaskId::INIT, call, &self.outcomes)
    }

    /// The kernel under test.
    pub fn kernel(&mut self) -> &mut Kernel {
        &mut self.kernel
    }

    /// Ends the session with the outcomes of every recorded step.
    #[must_use]
    pub fn finish(self) -> Run {
        Run {
            root: ROOT.as_bytes().to_vec(),
            uid: USER,
            gid: USER,
            outcomes: self.outcomes,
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
/// Panics when the scratch directory cannot be set up or a step expects to block.
#[must_use]
pub fn run(script: &Script) -> Run {
    let mut session = Session::new();
    for step in &script.steps {
        session.step(step);
    }
    session.finish()
}

fn path(path: &str) -> Arg {
    Arg::Str(path.as_bytes().to_vec())
}

fn execute(kernel: &mut Kernel, task: TaskId, call: &Call, earlier: &[Outcome]) -> Outcome {
    let mut builder = FrameBuilder::new(call.nr, task.as_u32());
    for (index, arg) in call.args.iter().enumerate() {
        match arg {
            Arg::Int(value) => builder.arg(index, *value),
            Arg::Ret(step) => builder.arg(index, earlier[*step].ret),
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
            Arg::Null => builder.arg(index, 0),
        };
    }
    let mut frame = builder.build();
    let ret = match decode_request(&mut frame) {
        Ok(request) => match kernel.syscall(task, request.call) {
            SysOutcome::Done(ret) => ret,
            other => panic!("scripted calls finish immediately, got {other:?}"),
        },
        Err(errno) => -i64::from(errno.as_raw()),
    };
    set_frame_ret(&mut frame, ret);
    Outcome {
        ret: frame_ret(&frame),
        out: frame_output(&frame).to_vec(),
    }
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
