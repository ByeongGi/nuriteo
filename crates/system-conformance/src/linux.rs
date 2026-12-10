//! Runs a script with real Linux syscalls in a scratch directory, in a separate process.
//!
//! The runner process closes every descriptor below [`RESULT_FD`] so descriptor numbers start
//! at 0, as they do in a fresh virtual process.
//!
//! Each task label runs on its own thread of the runner process, so tasks share the descriptor
//! table as the virtual runner's threads do. A step expected to block is sent to its thread and
//! left running; the runner sleeps [`GRACE`] before the releasing step so an early return shows,
//! then waits for the released step. A step that does not return in time is interrupted with
//! `SIGUSR1` and marked stuck.

use std::collections::{BTreeMap, BTreeSet};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::thread::JoinHandleExt;
use std::path::Path;
use std::process::Command;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crate::outcome::{Outcome, Run, Timing};
use crate::script::{Arg, Expect, Script, Source, Step, TaskLabel};
use crate::virt::{nul_terminated, rooted};

/// Descriptor the runner writes its encoded [`Run`] to; it starts as a copy of stdout.
const RESULT_FD: i32 = 1000;

/// Soft and hard `RLIMIT_NOFILE` of a new virtual process, applied to the runner.
const NOFILE: (libc::rlim_t, libc::rlim_t) = (1024, 4096);

/// Runs `source` through the runner binary at `binary` and returns its results.
///
/// # Panics
///
/// Panics when the runner cannot start, fails, or prints an undecodable result.
#[must_use]
pub fn run_in_child(binary: &Path, source: Source) -> Run {
    let output = Command::new(binary)
        .args(source_args(source))
        .output()
        .expect("spawn linux-runner");
    assert!(
        output.status.success(),
        "linux-runner {source:?} failed: {}\n{}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
    Run::decode(&output.stdout)
        .unwrap_or_else(|| panic!("linux-runner {source:?} printed an undecodable run"))
}

fn source_args(source: Source) -> Vec<String> {
    match source {
        Source::Named(name) => vec!["named".into(), name.into()],
        Source::Random { seed, len } => vec!["random".into(), seed.to_string(), len.to_string()],
    }
}

/// Parses the runner's command line back into a [`Source`].
#[must_use]
pub fn parse_source(args: &[String]) -> Option<Source> {
    match args {
        [kind, name] if kind == "named" => crate::scripts::names()
            .into_iter()
            .find(|known| known == name)
            .map(Source::Named),
        [kind, seed, len] if kind == "random" => Some(Source::Random {
            seed: seed.parse().ok()?,
            len: len.parse().ok()?,
        }),
        _ => None,
    }
}

/// Entry point of the runner binary: runs one script and writes the encoded run to stdout.
///
/// # Panics
///
/// Panics when run as root, when the scratch directory cannot be created, or on bad arguments.
pub fn runner_main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let source = parse_source(&args).unwrap_or_else(|| {
        panic!("usage: linux-runner named <script> | random <seed> <len>; got {args:?}")
    });
    let script = crate::scripts::build(source);
    // SAFETY: geteuid has no preconditions.
    let (uid, gid) = unsafe { (libc::geteuid(), libc::getegid()) };
    assert_ne!(
        uid, 0,
        "run as a non-root user: root skips the permission checks under test"
    );
    let dir = std::env::temp_dir().join(format!("vk-conformance-{}", std::process::id()));
    std::fs::create_dir(&dir).expect("create scratch dir");
    std::env::set_current_dir(&dir).expect("enter scratch dir");
    let root = std::env::current_dir()
        .expect("scratch dir path")
        .as_os_str()
        .as_bytes()
        .to_vec();
    // SAFETY: plain syscalls on descriptors this process owns; nothing else runs in this process.
    unsafe {
        libc::umask(0o022);
        let limit = libc::rlimit {
            rlim_cur: NOFILE.0,
            rlim_max: NOFILE.1,
        };
        assert_eq!(
            libc::setrlimit(libc::RLIMIT_NOFILE, &limit),
            0,
            "lower RLIMIT_NOFILE"
        );
        assert_eq!(libc::dup2(1, RESULT_FD), RESULT_FD, "dup2 result fd");
        for fd in 0..RESULT_FD {
            libc::close(fd);
        }
    }
    let run = execute(&script, root, uid, gid);
    write_all(&run.encode());
    // SAFETY: RESULT_FD is open and owned by this process.
    unsafe { libc::close(RESULT_FD) };
    remove_tree(&dir);
}

fn execute(script: &Script, root: Vec<u8>, uid: u32, gid: u32) -> Run {
    // SAFETY: installs a handler that does nothing and ignores SIGPIPE; no other thread runs yet.
    unsafe {
        let mut action: libc::sigaction = std::mem::zeroed();
        action.sa_sigaction = on_interrupt as *const () as libc::sighandler_t;
        assert_eq!(
            libc::sigaction(libc::SIGUSR1, &action, std::ptr::null_mut()),
            0,
            "install SIGUSR1 without SA_RESTART"
        );
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }
    let mut runner = Runner::new(script);
    for (index, step) in script.steps.iter().enumerate() {
        runner.step(index, step, &root);
    }
    let outcomes = runner.finish();
    Run {
        root,
        uid,
        gid,
        outcomes,
    }
}

extern "C" fn on_interrupt(_: libc::c_int) {}

/// How long a step expected to return may run before the runner interrupts it.
const STEP_LIMIT: Duration = Duration::from_secs(2);
/// How long the runner waits after sending a step expected to block, and again before the step
/// that releases it, so the call is really waiting and an early return shows.
const GRACE: Duration = Duration::from_millis(50);
/// How long a released step may take to return.
const RELEASE_LIMIT: Duration = Duration::from_secs(5);

/// A syscall for a task thread: the step it belongs to and its registers.
struct Job {
    step: usize,
    nr: u32,
    regs: [i64; 6],
}

/// A thread running the calls of one task label.
struct Worker {
    jobs: Sender<Job>,
    thread: JoinHandle<()>,
}

/// Buffers a step's pointers point into; they live until the run ends.
#[derive(Default)]
struct Buffers {
    inputs: Vec<Vec<u8>>,
    outputs: Vec<Vec<u8>>,
}

/// Runs a script's steps on task threads, one step at a time.
struct Runner<'s> {
    script: &'s Script,
    workers: BTreeMap<TaskLabel, Worker>,
    replies: Receiver<(usize, i64)>,
    reply_to: Sender<(usize, i64)>,
    buffers: Vec<Buffers>,
    outcomes: Vec<Option<Outcome>>,
    /// Steps sent but not returned.
    pending: BTreeSet<usize>,
}

impl<'s> Runner<'s> {
    fn new(script: &'s Script) -> Self {
        let (reply_to, replies) = mpsc::channel();
        Self {
            script,
            workers: BTreeMap::new(),
            replies,
            reply_to,
            buffers: Vec::new(),
            outcomes: vec![None; script.steps.len()],
            pending: BTreeSet::new(),
        }
    }

    fn step(&mut self, index: usize, step: &Step, root: &[u8]) {
        let releases = self
            .pending
            .iter()
            .any(|blocked| self.until(*blocked) == Some(index));
        if releases {
            std::thread::sleep(GRACE);
            self.drain(index);
        }
        assert!(
            self.pending
                .iter()
                .all(|blocked| self.script.steps[*blocked].task != step.task),
            "step {index}: {:?} is still blocked",
            step.task
        );
        let (regs, buffers) = prepare(step, root, &self.outcomes);
        self.buffers.push(buffers);
        let reply_to = self.reply_to.clone();
        let worker = self
            .workers
            .entry(step.task)
            .or_insert_with(|| Worker::spawn(reply_to));
        worker
            .jobs
            .send(Job {
                step: index,
                nr: step.call.nr,
                regs,
            })
            .expect("task thread is running");
        self.pending.insert(index);
        if self.until(index).is_none() {
            self.wait_for(index, index, STEP_LIMIT);
        } else {
            std::thread::sleep(GRACE);
        }
        self.drain(index);
        let released: Vec<usize> = self
            .pending
            .iter()
            .copied()
            .filter(|blocked| self.until(*blocked) == Some(index))
            .collect();
        for blocked in released {
            self.wait_for(blocked, index, RELEASE_LIMIT);
        }
    }

    fn until(&self, index: usize) -> Option<usize> {
        match self.script.steps[index].expect {
            Expect::BlocksUntil { until, .. } => Some(until),
            Expect::Same | Expect::Ignore | Expect::Normalize(_) => None,
        }
    }

    /// Records a returned step; one that returns before its releasing step ran is early.
    fn record(&mut self, index: usize, ret: i64, now: usize, timing: Option<Timing>) {
        self.pending.remove(&index);
        let timing = timing.unwrap_or(match self.until(index) {
            Some(until) if now < until => Timing::Early,
            _ => Timing::AsExpected,
        });
        self.outcomes[index] = Some(Outcome {
            ret,
            out: self.buffers[index].outputs.concat(),
            timing,
        });
    }

    fn drain(&mut self, now: usize) {
        while let Ok((index, ret)) = self.replies.try_recv() {
            self.record(index, ret, now, None);
        }
    }

    /// Waits for step `index`; past `limit` it interrupts the call and marks it stuck.
    fn wait_for(&mut self, index: usize, now: usize, limit: Duration) {
        let deadline = Instant::now() + limit;
        while self.pending.contains(&index) {
            let left = deadline.saturating_duration_since(Instant::now());
            match self.replies.recv_timeout(left) {
                Ok((step, ret)) => self.record(step, ret, now, None),
                Err(RecvTimeoutError::Timeout) => {
                    self.interrupt(index, now);
                }
                Err(RecvTimeoutError::Disconnected) => panic!("task threads hung up"),
            }
        }
    }

    /// Signals the thread of a stuck step until its call returns, then marks it stuck.
    fn interrupt(&mut self, index: usize, now: usize) {
        let thread = self.workers[&self.script.steps[index].task]
            .thread
            .as_pthread_t();
        loop {
            // SAFETY: the thread is alive: it only exits when its job sender is dropped.
            unsafe { libc::pthread_kill(thread, libc::SIGUSR1) };
            match self.replies.recv_timeout(Duration::from_millis(100)) {
                Ok((step, _)) if step == index => {
                    self.record(index, 0, now, Some(Timing::Stuck));
                    return;
                }
                Ok((step, ret)) => self.record(step, ret, now, None),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => panic!("task threads hung up"),
            }
        }
    }

    fn finish(mut self) -> Vec<Outcome> {
        let left: Vec<usize> = self.pending.iter().copied().collect();
        for index in left {
            self.wait_for(index, usize::MAX, RELEASE_LIMIT);
        }
        for (_, worker) in std::mem::take(&mut self.workers) {
            drop(worker.jobs);
            worker.thread.join().expect("task thread exits cleanly");
        }
        self.outcomes
            .into_iter()
            .map(|outcome| outcome.expect("every step returned"))
            .collect()
    }
}

impl Worker {
    fn spawn(reply_to: Sender<(usize, i64)>) -> Self {
        let (jobs, inbox) = mpsc::channel::<Job>();
        let thread = std::thread::spawn(move || {
            for job in inbox {
                let r = job.regs;
                // SAFETY: every pointer register points into a buffer the runner keeps alive
                // until the run ends and does not touch until this call's reply arrives.
                let ret =
                    unsafe { libc::syscall(i64::from(job.nr), r[0], r[1], r[2], r[3], r[4], r[5]) };
                let ret = if ret == -1 {
                    -i64::from(
                        std::io::Error::last_os_error()
                            .raw_os_error()
                            .expect("errno set"),
                    )
                } else {
                    ret
                };
                if reply_to.send((job.step, ret)).is_err() {
                    break;
                }
            }
        });
        Self { jobs, thread }
    }
}

/// Builds a step's registers and the buffers they point into.
fn prepare(step: &Step, root: &[u8], earlier: &[Option<Outcome>]) -> ([i64; 6], Buffers) {
    let mut buffers = Buffers::default();
    let mut regs = [0_i64; 6];
    for (index, arg) in step.call.args.iter().enumerate() {
        let owned = match arg {
            Arg::Int(_) | Arg::Ret(_) | Arg::OutInt { .. } => {
                regs[index] = arg.scalar(earlier);
                continue;
            }
            Arg::Null => continue,
            Arg::In(bytes) => bytes.clone(),
            Arg::Str(bytes) => nul_terminated(bytes),
            Arg::RootPath(bytes) => nul_terminated(&rooted(root, bytes)),
            Arg::Template { inout: false, .. } => arg.fill(earlier),
            Arg::Template { inout: true, .. } => {
                buffers.outputs.push(arg.fill(earlier));
                regs[index] = address(buffers.outputs.last().expect("just pushed"));
                continue;
            }
            Arg::Out(len) => {
                buffers.outputs.push(vec![0; *len]);
                regs[index] = address(buffers.outputs.last().expect("just pushed"));
                continue;
            }
            Arg::IovIn(chunks) => {
                buffers.inputs.extend(chunks.iter().cloned());
                let chunks = &buffers.inputs[buffers.inputs.len() - chunks.len()..];
                iovec_array(chunks.iter().map(|chunk| (address(chunk), chunk.len())))
            }
            Arg::IovOut(lens) => {
                let first = buffers.outputs.len();
                buffers.outputs.extend(lens.iter().map(|len| vec![0; *len]));
                iovec_array(
                    buffers.outputs[first..]
                        .iter()
                        .map(|out| (address(out), out.len())),
                )
            }
        };
        buffers.inputs.push(owned);
        regs[index] = address(buffers.inputs.last().expect("just pushed"));
    }
    (regs, buffers)
}

/// The user-space address of a buffer, as a register value.
fn address(buffer: &[u8]) -> i64 {
    i64::try_from(buffer.as_ptr().addr()).expect("user addresses fit in i64")
}

/// Encodes `struct iovec` entries for `(address, length)` pairs.
fn iovec_array(entries: impl Iterator<Item = (i64, usize)>) -> Vec<u8> {
    entries
        .flat_map(|(base, len)| {
            let mut entry = [0_u8; 16];
            entry[..8].copy_from_slice(&base.to_le_bytes());
            entry[8..].copy_from_slice(&(len as u64).to_le_bytes());
            entry
        })
        .collect()
}

fn write_all(mut bytes: &[u8]) {
    while !bytes.is_empty() {
        // SAFETY: `bytes` is a live slice and RESULT_FD is open.
        let written = unsafe { libc::write(RESULT_FD, bytes.as_ptr().cast(), bytes.len()) };
        let written = usize::try_from(written).expect("write to result fd");
        bytes = &bytes[written..];
    }
}

/// Restores owner permissions on everything a script may have locked, then deletes it.
fn remove_tree(dir: &Path) {
    use std::os::unix::fs::PermissionsExt;
    fn unlock(path: &Path) {
        let Ok(meta) = std::fs::symlink_metadata(path) else {
            return;
        };
        if meta.is_dir() {
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700));
            if let Ok(entries) = std::fs::read_dir(path) {
                for entry in entries.flatten() {
                    unlock(&entry.path());
                }
            }
        }
    }
    unlock(dir);
    let _ = std::fs::remove_dir_all(dir);
}
