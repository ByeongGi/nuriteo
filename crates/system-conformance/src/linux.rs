//! Runs a script with real Linux syscalls in a scratch directory, in separate processes.
//!
//! The runner binary has three roles. The reaper is a child subreaper, so orphans of the script
//! are reparented to it and reaped at once, as the virtual init does; it starts the
//! coordinator. The coordinator is the script's first process: label 0 and every label that
//! first appears in an ordinary step run on threads of it, sharing its descriptor table as the
//! virtual runner's threads do. A spawn step starts a child process in the third role, which
//! runs the steps of its label.
//!
//! A spawn step is `posix_spawn` of the runner binary in child mode, run as a job on the
//! spawning label's thread or process so the child inherits that thread's signal mask.
//! `posix_spawn` has exactly `nuriteo_spawn`'s semantics: glibc applies signal defaults,
//! `setsid`, `setpgid`, the file actions, and the mask in the same order, and the exec closes
//! `O_CLOEXEC` descriptors and resets caught handlers as the virtual kernel does. `fork` inside
//! the multithreaded coordinator would be unsafe.
//!
//! A child talks to the coordinator over two FIFOs in a private control directory outside the
//! scratch directory. The child opens them and moves them to descriptors from [`CONTROL_FD`]
//! up with `O_CLOEXEC`, so they neither shift the script's descriptor numbers nor leak into
//! grandchildren. One reader thread per child forwards its replies; end of file means the
//! child died, and its steps are recorded as exited.
//!
//! Signals: the coordinator blocks every signal in its own and its reader threads, so
//! process-directed signals go to label threads. A step that does not return in time is
//! interrupted with `SIGRTMAX`, which scripts do not use, and marked stuck. After each step the
//! coordinator pings every idle label and waits for dead children to become zombies, so
//! handlers and exits caused by the step have happened before the next step, as they have in
//! the virtual kernel.

mod job;

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::CString;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::thread::JoinHandleExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use system_core::abi::nr;

use crate::outcome::{Ids, Outcome, Run, Timing};
use crate::script::{
    Arg, DELIVERIES, Expect, FileAction, Resolver, Script, Source, Spawn, Step, TaskLabel,
};
use crate::virt::{USER, nul_terminated, rooted};
use job::{Job, SpawnAction, SpawnJob, Value, execute, wire};

/// Descriptor the coordinator writes its encoded [`Run`] to; it starts as a copy of stdout.
const RESULT_FD: i32 = 1000;

/// Lowest descriptor of a control FIFO in the coordinator or a child.
const CONTROL_FD: i32 = 1001;

/// Soft and hard `RLIMIT_NOFILE` of a new virtual process, applied to the runner.
const NOFILE: (libc::rlim_t, libc::rlim_t) = (1024, 4096);

/// `TMPFS_MAGIC`: the scratch directory must be on tmpfs, as the virtual kernel's is.
const TMPFS_MAGIC: i64 = 0x0102_1994;

/// Sysctls the virtual kernel's sockets follow, with the values it models (Linux defaults).
/// `net.core` ones are global: a container's network namespace sees the host's values.
const SYSCTLS: [(&str, u64); 5] = [
    ("net/core/rmem_default", 212_992),
    ("net/core/wmem_default", 212_992),
    ("net/core/rmem_max", 212_992),
    ("net/core/wmem_max", 212_992),
    ("net/unix/max_dgram_qlen", 10),
];

/// What makes this host differ from the machine the virtual kernel models, each of which
/// changes real syscall results: the user and its groups (`fchown`, `getgroups`), the file
/// system under the scratch directory (`statx`, `statfs`, `O_TMPFILE`, mount boundaries), and
/// socket sysctls (`SO_RCVBUF`, Unix datagram queues).
fn environment_differences(uid: u32, gid: u32) -> Vec<String> {
    let mut found = Vec::new();
    if (uid, gid) != (USER, USER) {
        found.push(format!("runs as {uid}:{gid}, not {USER}:{USER}"));
    }
    let mut groups = [0; 64];
    // SAFETY: getgroups writes at most `groups.len()` ids into the array.
    let count = unsafe { libc::getgroups(64, groups.as_mut_ptr()) };
    let extra: Vec<u32> = groups[..usize::try_from(count).unwrap_or(0)]
        .iter()
        .copied()
        .filter(|&group| group != gid)
        .collect();
    if !extra.is_empty() {
        found.push(format!("has supplementary groups {extra:?}"));
    }
    // SAFETY: statfs fills the zeroed struct; the path is a NUL-terminated literal.
    let fs_type = unsafe {
        let mut fs: libc::statfs = std::mem::zeroed();
        libc::statfs(c".".as_ptr(), &mut fs);
        fs.f_type
    };
    if fs_type != TMPFS_MAGIC {
        found.push(format!(
            "scratch directory is on file system {fs_type:#x}, not tmpfs"
        ));
    }
    // Rootless containers leave the owner of /dev nodes and inherited pipes unmapped, and the
    // kernel then reports the overflow id instead of root.
    let dev_owner = {
        use std::os::unix::fs::MetadataExt;
        std::fs::metadata("/dev/null")
            .map(|meta| (meta.uid(), meta.gid()))
            .ok()
    };
    if dev_owner != Some((0, 0)) {
        found.push(format!(
            "/dev/null is owned by {dev_owner:?}, not root: the container's root is not mapped"
        ));
    }
    for (name, want) in SYSCTLS {
        let path = format!("/proc/sys/{name}");
        let got = std::fs::read_to_string(&path).ok();
        if got.as_deref().map(str::trim) != Some(want.to_string().as_str()) {
            found.push(format!("{path} is {got:?}, not {want}"));
        }
    }
    found
}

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

/// Entry point of the runner binary: the reaper, the coordinator, or a child.
///
/// # Panics
///
/// Panics when run as root, when the scratch directory cannot be created, or on bad arguments.
pub fn runner_main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.split_first() {
        Some((role, rest)) if role == "coordinate" => coordinate(rest),
        Some((role, rest)) if role == "child" => child_main(rest),
        _ => reap(&args),
    }
}

/// Becomes a child subreaper, runs the coordinator, and reaps everything until no child is
/// left; exits with the coordinator's status.
fn reap(args: &[String]) {
    assert!(
        parse_source(args).is_some(),
        "usage: linux-runner named <script> | random <seed> <len>; got {args:?}"
    );
    // SAFETY: prctl with integer arguments only.
    let set = unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) };
    assert_eq!(set, 0, "become a child subreaper");
    let coordinator = Command::new("/proc/self/exe")
        .arg("coordinate")
        .args(args)
        .spawn()
        .expect("start the coordinator");
    let coordinator = i32::try_from(coordinator.id()).expect("pids fit in i32");
    let mut code = 1;
    loop {
        let mut status = 0;
        // SAFETY: waitpid writes only the status word.
        let reaped = unsafe { libc::waitpid(-1, &mut status, 0) };
        if reaped == coordinator {
            code = if libc::WIFEXITED(status) {
                libc::WEXITSTATUS(status)
            } else {
                128 + libc::WTERMSIG(status)
            };
        } else if reaped < 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ECHILD)
        {
            break;
        }
    }
    std::process::exit(code);
}

/// Runs one script as its first process and writes the encoded run to stdout.
fn coordinate(args: &[String]) {
    let source = parse_source(args).unwrap_or_else(|| panic!("bad script {args:?}"));
    let script = crate::scripts::build(source);
    // SAFETY: geteuid has no preconditions.
    let (uid, gid) = unsafe { (libc::geteuid(), libc::getegid()) };
    assert_ne!(
        uid, 0,
        "run as a non-root user: root skips the permission checks under test"
    );
    let pid = std::process::id();
    let dir = std::env::temp_dir().join(format!("vk-conformance-{pid}"));
    let control = std::env::temp_dir().join(format!("vk-control-{pid}"));
    std::fs::create_dir(&dir).expect("create scratch dir");
    std::fs::create_dir(&control).expect("create control dir");
    std::env::set_current_dir(&dir).expect("enter scratch dir");
    let differences = environment_differences(uid, gid);
    assert!(
        differences.is_empty(),
        "this host is not the reference Linux the virtual kernel is compared with: {}. \
         Run crates/system-conformance/reference.sh",
        differences.join("; ")
    );
    let root = std::env::current_dir()
        .expect("scratch dir path")
        .as_os_str()
        .as_bytes()
        .to_vec();
    // SAFETY: plain syscalls on descriptors and state this process owns; no other thread runs.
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
        let mut core: libc::rlimit = std::mem::zeroed();
        libc::getrlimit(libc::RLIMIT_CORE, &mut core);
        core.rlim_cur = 0;
        assert_eq!(
            libc::setrlimit(libc::RLIMIT_CORE, &core),
            0,
            "no core dumps"
        );
        assert_eq!(
            libc::fcntl(1, libc::F_DUPFD_CLOEXEC, RESULT_FD),
            RESULT_FD,
            "move the result fd"
        );
        for fd in 0..RESULT_FD {
            libc::close(fd);
        }
        install_interrupt();
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
        let all = job::sigset(u64::MAX);
        libc::pthread_sigmask(libc::SIG_SETMASK, &all, std::ptr::null_mut());
    }
    let mut coordinator = Coordinator::new(&script, root.clone(), control.clone());
    for (index, step) in script.steps.iter().enumerate() {
        coordinator.step(index, step);
    }
    let (outcomes, ids) = coordinator.finish();
    let run = Run {
        root,
        uid,
        gid,
        ids,
        outcomes,
    };
    write_all(RESULT_FD, &run.encode());
    // SAFETY: RESULT_FD is open and owned by this process.
    unsafe { libc::close(RESULT_FD) };
    let _ = std::fs::remove_dir_all(&control);
    remove_tree(&dir);
}

/// Installs the handler `SIGRTMAX` interrupts stuck calls with, without `SA_RESTART`.
fn install_interrupt() {
    // SAFETY: installs a handler that does nothing.
    unsafe {
        let mut action: libc::sigaction = std::mem::zeroed();
        action.sa_sigaction = on_interrupt as *const () as libc::sighandler_t;
        assert_eq!(
            libc::sigaction(libc::SIGRTMAX(), &action, std::ptr::null_mut()),
            0,
            "install the interrupt handler"
        );
    }
}

extern "C" fn on_interrupt(_: libc::c_int) {}

/// How long a step expected to return may run before the runner interrupts it.
const STEP_LIMIT: Duration = Duration::from_secs(2);
/// How long the runner waits after sending a step expected to block, and again before the step
/// that releases it, so the call is really waiting and an early return shows; also how long an
/// idle label may take to answer a ping before it counts as stopped.
const GRACE: Duration = Duration::from_millis(50);
/// How long a released step may take to return.
const RELEASE_LIMIT: Duration = Duration::from_secs(5);
/// How long a child may take to connect or to become a zombie after closing its FIFOs.
const CHILD_LIMIT: Duration = Duration::from_secs(5);
/// Interrupt attempts on a stuck child before it is killed.
const INTERRUPTS: usize = 50;

/// A message from a label's thread or a child's reader thread.
enum Message {
    /// A job returned; `step` is `None` for a ping.
    Reply {
        label: TaskLabel,
        step: Option<usize>,
        ret: i64,
        out: Vec<u8>,
    },
    /// The child process of `label` closed its FIFOs: it exited.
    Exited(TaskLabel),
}

/// Where a label's jobs run.
enum Executor {
    Thread {
        jobs: Sender<(Option<usize>, Job)>,
        thread: JoinHandle<()>,
    },
    Process {
        pid: libc::pid_t,
        jobs: OwnedFd,
    },
}

/// Whether a label can take a job.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Life {
    Idle,
    /// A ping is unanswered: the process is stopped or busy.
    Pinged,
    Exited,
}

struct Label {
    executor: Executor,
    life: Life,
}

/// Runs a script's steps on label threads and child processes, one step at a time.
struct Coordinator<'s> {
    script: &'s Script,
    root: Vec<u8>,
    control: PathBuf,
    labels: BTreeMap<TaskLabel, Label>,
    ids: Ids,
    inbox: Receiver<Message>,
    outbox: Sender<Message>,
    outcomes: Vec<Option<Outcome>>,
    /// Steps sent but not returned.
    pending: BTreeSet<usize>,
    /// Child processes that exited and are not yet known to be zombies.
    exits: Vec<libc::pid_t>,
}

impl<'s> Coordinator<'s> {
    fn new(script: &'s Script, root: Vec<u8>, control: PathBuf) -> Self {
        let (outbox, inbox) = mpsc::channel();
        Self {
            script,
            root,
            control,
            labels: BTreeMap::new(),
            ids: Ids::default(),
            inbox,
            outbox,
            outcomes: vec![None; script.steps.len()],
            pending: BTreeSet::new(),
            exits: Vec::new(),
        }
    }

    fn step(&mut self, index: usize, step: &Step) {
        let releases = self
            .pending
            .iter()
            .any(|blocked| self.until(*blocked) == Some(index));
        if releases {
            std::thread::sleep(GRACE);
            self.drain(index);
        }
        if !self.labels.contains_key(&step.task) {
            self.add_thread(step.task);
        }
        if self.labels[&step.task].life == Life::Exited {
            self.outcomes[index] = Some(exited());
        } else {
            assert!(
                self.pending
                    .iter()
                    .all(|blocked| self.script.steps[*blocked].task != step.task),
                "step {index}: {:?} is still blocked",
                step.task
            );
            let job = self.job(step);
            self.send(step.task, Some(index), job);
            self.pending.insert(index);
            if self.until(index).is_none() {
                self.wait_for(index, index, STEP_LIMIT);
            } else {
                std::thread::sleep(GRACE);
            }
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
        self.settle(index);
    }

    fn until(&self, index: usize) -> Option<usize> {
        match self.script.steps[index].expect {
            Expect::BlocksUntil { until, .. } => Some(until),
            Expect::Same | Expect::Ignore | Expect::Normalize(_) => None,
        }
    }

    /// Starts the thread of a label of the first process with label 0's signal mask.
    fn add_thread(&mut self, label: TaskLabel) {
        let mask = match self.ids.get(TaskLabel(0)) {
            Some(first) => blocked_mask(first.tid),
            None => 0,
        };
        let (jobs, inbox) = mpsc::channel::<(Option<usize>, Job)>();
        let (tid_to, tid) = mpsc::channel();
        let outbox = self.outbox.clone();
        let thread = std::thread::spawn(move || {
            // SAFETY: sets this thread's own mask from a local word.
            unsafe {
                libc::syscall(
                    libc::SYS_rt_sigprocmask,
                    libc::SIG_SETMASK,
                    &raw const mask,
                    std::ptr::null_mut::<u64>(),
                    8,
                );
            }
            // SAFETY: gettid has no preconditions.
            let _ = tid_to.send(unsafe { libc::gettid() });
            for (step, job) in inbox {
                let (ret, out) = execute(&job);
                let reply = Message::Reply {
                    label,
                    step,
                    ret,
                    out,
                };
                if outbox.send(reply).is_err() {
                    break;
                }
            }
        });
        let tid = tid.recv().expect("the label thread starts");
        // SAFETY: getpid has no preconditions.
        let pid = unsafe { libc::getpid() };
        self.ids.insert(label, i64::from(pid), i64::from(tid));
        self.labels.insert(
            label,
            Label {
                executor: Executor::Thread { jobs, thread },
                life: Life::Idle,
            },
        );
    }

    /// Resolves a step into the job its label runs.
    fn job(&self, step: &Step) -> Job {
        let resolver = Resolver {
            earlier: &self.outcomes,
            ids: &self.ids,
        };
        if step.call.nr == DELIVERIES {
            return Job::Deliveries;
        }
        if let [Arg::Spawn(spawn)] = step.call.args.as_slice() {
            return Job::Spawn(self.spawn_job(spawn, &resolver));
        }
        let args = step
            .call
            .args
            .iter()
            .map(|arg| match arg {
                Arg::Int(_)
                | Arg::Ret(_)
                | Arg::OutInt { .. }
                | Arg::Pid(_)
                | Arg::Group(_)
                | Arg::Tid(_) => Value::Int(arg.scalar(&resolver)),
                Arg::Null => Value::Null,
                Arg::In(bytes) => Value::In(bytes.clone()),
                Arg::Str(bytes) => Value::In(nul_terminated(bytes)),
                Arg::RootPath(bytes) => Value::In(nul_terminated(&rooted(&self.root, bytes))),
                Arg::Template { inout: false, .. } => Value::In(arg.fill(&resolver)),
                Arg::Template { inout: true, .. } => Value::InOut(arg.fill(&resolver)),
                Arg::Out(len) => Value::Out(*len),
                Arg::IovIn(chunks) => Value::IovIn(chunks.clone()),
                Arg::IovOut(lens) => Value::IovOut(lens.clone()),
                Arg::Action(action) => Value::Action(*action),
                Arg::MsgIn { name, iov, control } => {
                    Value::MsgIn(name.clone(), iov.clone(), control.bytes(&resolver))
                }
                Arg::MsgOut { name, iov, control } => Value::MsgOut(*name, iov.clone(), *control),
                Arg::Spawn(_) => panic!("a spawn block is the only argument of a spawn step"),
            })
            .collect();
        Job::Call {
            nr: step.call.nr,
            args,
        }
    }

    /// The `posix_spawn` job for a spawn step; creates the child's FIFOs first.
    fn spawn_job(&self, spawn: &Spawn, resolver: &Resolver<'_>) -> SpawnJob {
        for end in ["in", "out"] {
            let path = self.fifo(spawn.child, end);
            let path = CString::new(path.as_os_str().as_bytes()).expect("no NUL");
            // SAFETY: mkfifo reads a NUL-terminated path.
            let made = unsafe { libc::mkfifo(path.as_ptr(), 0o600) };
            assert_eq!(made, 0, "mkfifo {path:?}");
        }
        let int = |arg: &Arg| i32::try_from(arg.scalar(resolver)).expect("fits in i32");
        SpawnJob {
            argv: vec![
                b"linux-runner".to_vec(),
                b"child".to_vec(),
                self.control.as_os_str().as_bytes().to_vec(),
                spawn.child.0.to_string().into_bytes(),
            ],
            pgroup: spawn.pgroup.as_ref().map(int),
            setsid: spawn.setsid,
            sigmask: spawn.sigmask,
            sigdefault: spawn.sigdefault,
            actions: spawn
                .actions
                .iter()
                .map(|action| match action {
                    FileAction::Close(fd) => SpawnAction::Close(int(fd)),
                    FileAction::Dup2 { from, to } => SpawnAction::Dup2(int(from), int(to)),
                    FileAction::Open {
                        fd,
                        path,
                        flags,
                        mode,
                    } => SpawnAction::Open(int(fd), path.clone(), *flags, *mode),
                    FileAction::Chdir(path) => SpawnAction::Chdir(path.clone()),
                    FileAction::Fchdir(fd) => SpawnAction::Fchdir(int(fd)),
                })
                .collect(),
        }
    }

    fn fifo(&self, label: TaskLabel, end: &str) -> PathBuf {
        self.control.join(format!("{}.{end}", label.0))
    }

    fn send(&mut self, label: TaskLabel, step: Option<usize>, job: Job) {
        match &self.labels[&label].executor {
            Executor::Thread { jobs, .. } => jobs.send((step, job)).expect("label thread runs"),
            Executor::Process { jobs, .. } => {
                write_frame(jobs.as_raw_fd(), &wire::job(step, &job));
            }
        }
    }

    /// Records a returned step; one that returns before its releasing step ran is early.
    fn record(&mut self, index: usize, ret: i64, out: Vec<u8>, now: usize, timing: Option<Timing>) {
        self.pending.remove(&index);
        let timing = timing.unwrap_or(match self.until(index) {
            Some(until) if now < until => Timing::Early,
            _ => Timing::AsExpected,
        });
        let step = &self.script.steps[index];
        let spawned = match step.call.args.as_slice() {
            [Arg::Spawn(spawn)] if step.call.nr == nr::NURITEO_SPAWN => Some(spawn.child),
            _ => None,
        };
        if let Some(child) = spawned {
            if ret > 0 {
                self.connect(child, ret);
            } else {
                for end in ["in", "out"] {
                    let _ = std::fs::remove_file(self.fifo(child, end));
                }
            }
        }
        self.outcomes[index] = Some(Outcome { ret, out, timing });
    }

    /// Opens the FIFOs of a spawned child and starts the thread that reads its replies.
    fn connect(&mut self, label: TaskLabel, pid: i64) {
        let jobs = open_control(&self.fifo(label, "in"), libc::O_RDWR);
        let replies = open_control(&self.fifo(label, "out"), libc::O_RDONLY | libc::O_NONBLOCK);
        let mut poll = libc::pollfd {
            fd: replies.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        let limit = i32::try_from(CHILD_LIMIT.as_millis()).expect("small limit");
        // SAFETY: polls one descriptor this process owns.
        let ready = unsafe { libc::poll(&mut poll, 1, limit) };
        assert!(
            ready == 1,
            "child {label:?} did not connect: {}",
            self.child_error(label)
        );
        let mut hello = [0_u8; 1];
        // SAFETY: reads one byte into a local buffer, then clears O_NONBLOCK.
        unsafe {
            assert_eq!(
                libc::read(replies.as_raw_fd(), hello.as_mut_ptr().cast(), 1),
                1
            );
            libc::fcntl(replies.as_raw_fd(), libc::F_SETFL, 0);
        }
        for end in ["in", "out"] {
            let _ = std::fs::remove_file(self.fifo(label, end));
        }
        let outbox = self.outbox.clone();
        std::thread::spawn(move || {
            while let Some(frame) = read_frame(replies.as_raw_fd()) {
                let (step, ret, out) = wire::read_reply(&frame);
                let reply = Message::Reply {
                    label,
                    step,
                    ret,
                    out,
                };
                if outbox.send(reply).is_err() {
                    return;
                }
            }
            let _ = outbox.send(Message::Exited(label));
        });
        let pid = libc::pid_t::try_from(pid).expect("pids fit in pid_t");
        self.ids.insert(label, i64::from(pid), i64::from(pid));
        self.labels.insert(
            label,
            Label {
                executor: Executor::Process { pid, jobs },
                life: Life::Idle,
            },
        );
    }

    fn child_error(&self, label: TaskLabel) -> String {
        std::fs::read_to_string(self.control.join(format!("{}.err", label.0)))
            .unwrap_or_else(|_| "no error report".into())
    }

    fn handle(&mut self, message: Message, now: usize) {
        match message {
            Message::Reply {
                label, step: None, ..
            } => {
                let entry = self.labels.get_mut(&label).expect("known label");
                if entry.life == Life::Pinged {
                    entry.life = Life::Idle;
                }
            }
            Message::Reply {
                step: Some(index),
                ret,
                out,
                ..
            } => self.record(index, ret, out, now, None),
            Message::Exited(label) => {
                let entry = self.labels.get_mut(&label).expect("known label");
                entry.life = Life::Exited;
                if let Executor::Process { pid, .. } = entry.executor {
                    self.exits.push(pid);
                }
                let lost: Vec<usize> = self
                    .pending
                    .iter()
                    .copied()
                    .filter(|step| self.script.steps[*step].task == label)
                    .collect();
                for step in lost {
                    self.pending.remove(&step);
                    self.outcomes[step] = Some(exited());
                }
            }
        }
    }

    fn drain(&mut self, now: usize) {
        while let Ok(message) = self.inbox.try_recv() {
            self.handle(message, now);
        }
    }

    /// Waits for step `index`; past `limit` it interrupts the call and marks it stuck.
    fn wait_for(&mut self, index: usize, now: usize, limit: Duration) {
        let deadline = Instant::now() + limit;
        while self.pending.contains(&index) {
            let left = deadline.saturating_duration_since(Instant::now());
            match self.inbox.recv_timeout(left) {
                Ok(message) => self.handle(message, now),
                Err(RecvTimeoutError::Timeout) => self.interrupt(index, now),
                Err(RecvTimeoutError::Disconnected) => panic!("label threads hung up"),
            }
        }
    }

    /// Signals the label of a stuck step until its call returns, then marks it stuck.
    fn interrupt(&mut self, index: usize, now: usize) {
        let label = self.script.steps[index].task;
        for attempt in 0.. {
            match &self.labels[&label].executor {
                // SAFETY: the thread is alive: it only exits when its job sender is dropped.
                Executor::Thread { thread, .. } => unsafe {
                    libc::pthread_kill(thread.as_pthread_t(), libc::SIGRTMAX());
                },
                // SAFETY: kill with integer arguments only.
                Executor::Process { pid, .. } => unsafe {
                    let signal = if attempt < INTERRUPTS {
                        libc::SIGRTMAX()
                    } else {
                        libc::SIGKILL
                    };
                    libc::kill(*pid, signal);
                },
            }
            match self.inbox.recv_timeout(Duration::from_millis(100)) {
                Ok(Message::Reply {
                    step: Some(step),
                    out,
                    ..
                }) if step == index => {
                    self.record(index, 0, out, now, Some(Timing::Stuck));
                    return;
                }
                Ok(message) => self.handle(message, now),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => panic!("label threads hung up"),
            }
            if !self.pending.contains(&index) {
                return;
            }
        }
    }

    /// Pings every idle label so signals the step sent are handled, and waits for exited
    /// children to become zombies, until no child exits any more.
    fn settle(&mut self, now: usize) {
        loop {
            let busy: BTreeSet<TaskLabel> = self
                .pending
                .iter()
                .map(|step| self.script.steps[*step].task)
                .collect();
            let idle: Vec<TaskLabel> = self
                .labels
                .iter()
                .filter(|(label, entry)| entry.life == Life::Idle && !busy.contains(label))
                .map(|(label, _)| *label)
                .collect();
            for label in &idle {
                self.labels.get_mut(label).expect("known label").life = Life::Pinged;
                self.send(*label, None, Job::Ping);
            }
            let deadline = Instant::now() + GRACE;
            while idle
                .iter()
                .any(|label| self.labels[label].life == Life::Pinged)
            {
                let left = deadline.saturating_duration_since(Instant::now());
                match self.inbox.recv_timeout(left) {
                    Ok(message) => self.handle(message, now),
                    Err(RecvTimeoutError::Timeout) => break,
                    Err(RecvTimeoutError::Disconnected) => panic!("label threads hung up"),
                }
            }
            if self.exits.is_empty() {
                return;
            }
            let parents: BTreeSet<i64> = self
                .labels
                .keys()
                .filter_map(|label| self.ids.get(*label))
                .map(|id| id.pid)
                .collect();
            for pid in std::mem::take(&mut self.exits) {
                wait_gone(pid, &parents);
            }
            // A child that exited before its parent stays a zombie of that script process; when
            // the parent exits, it passes to the reaper, which collects it some time later.
            for pid in &parents {
                let pid = libc::pid_t::try_from(*pid).expect("pid fits pid_t");
                if is_zombie(pid) {
                    wait_gone(pid, &parents);
                }
            }
        }
    }

    fn finish(mut self) -> (Vec<Outcome>, Ids) {
        let left: Vec<usize> = self.pending.iter().copied().collect();
        for index in left {
            self.wait_for(index, usize::MAX, RELEASE_LIMIT);
        }
        for (_, label) in std::mem::take(&mut self.labels) {
            match label.executor {
                Executor::Thread { jobs, thread } => {
                    drop(jobs);
                    thread.join().expect("label thread exits cleanly");
                }
                Executor::Process { pid, jobs } => {
                    if label.life != Life::Exited {
                        // SAFETY: kill with integer arguments only.
                        unsafe { libc::kill(pid, libc::SIGKILL) };
                    }
                    drop(jobs);
                }
            }
        }
        let outcomes = self
            .outcomes
            .into_iter()
            .map(|outcome| outcome.expect("every step returned"))
            .collect();
        (outcomes, self.ids)
    }
}

fn exited() -> Outcome {
    Outcome {
        ret: 0,
        out: Vec::new(),
        timing: Timing::Exited,
    }
}

/// The blocked mask of thread `tid` of this process, from its `/proc` status.
fn blocked_mask(tid: i64) -> u64 {
    let status = std::fs::read_to_string(format!("/proc/self/task/{tid}/status"))
        .expect("read thread status");
    status
        .lines()
        .find_map(|line| line.strip_prefix("SigBlk:"))
        .and_then(|hex| u64::from_str_radix(hex.trim(), 16).ok())
        .expect("status has SigBlk")
}

/// Whether `pid` is a zombie now.
fn is_zombie(pid: libc::pid_t) -> bool {
    std::fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|stat| {
        stat.rsplit_once(") ")
            .is_some_and(|(_, rest)| rest.starts_with('Z'))
    })
}

/// Waits until `pid` is a zombie of a script process or gone, so its parent has been notified
/// and the reaper has collected it when it was orphaned.
fn wait_gone(pid: libc::pid_t, parents: &BTreeSet<i64>) {
    let deadline = Instant::now() + CHILD_LIMIT;
    while Instant::now() < deadline {
        let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
            return;
        };
        let mut fields = stat
            .rsplit_once(") ")
            .map_or("", |(_, rest)| rest)
            .split(' ');
        let state = fields.next();
        let parent: i64 = fields
            .next()
            .and_then(|ppid| ppid.parse().ok())
            .unwrap_or(0);
        if matches!(state, Some("Z" | "X")) && parents.contains(&parent) {
            return;
        }
        std::thread::sleep(Duration::from_millis(1));
    }
    panic!("child {pid} closed its FIFOs but did not exit");
}

/// Opens a control FIFO with `O_CLOEXEC` and moves it to a descriptor from [`CONTROL_FD`] up.
fn open_control(path: &Path, flags: i32) -> OwnedFd {
    let path = CString::new(path.as_os_str().as_bytes()).expect("no NUL");
    // SAFETY: open reads a NUL-terminated path; fcntl and close act on the new descriptor.
    unsafe {
        let opened = libc::open(path.as_ptr(), flags | libc::O_CLOEXEC);
        assert!(
            opened >= 0,
            "open {path:?}: {}",
            std::io::Error::last_os_error()
        );
        let moved = libc::fcntl(opened, libc::F_DUPFD_CLOEXEC, CONTROL_FD);
        assert!(moved >= CONTROL_FD, "move {path:?} up");
        libc::close(opened);
        OwnedFd::from_raw_fd(moved)
    }
}

/// Entry point of a child process: runs jobs from the coordinator until its FIFO closes.
///
/// The child is not dumpable: a piped `core_pattern` dumps cores even with `RLIMIT_CORE` 0,
/// which would set the core bit in wait statuses where the virtual kernel never dumps.
fn child_main(args: &[String]) {
    let [control, label] = args else {
        panic!("usage: linux-runner child <control-dir> <label>; got {args:?}");
    };
    let control = PathBuf::from(control);
    let report = control.join(format!("{label}.err"));
    std::panic::set_hook(Box::new(move |info| {
        let _ = std::fs::write(&report, info.to_string());
    }));
    install_interrupt();
    // SAFETY: prctl with integer arguments only.
    let undumpable = unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) };
    assert_eq!(undumpable, 0, "make the child undumpable");
    let jobs = open_control(&control.join(format!("{label}.in")), libc::O_RDONLY);
    let replies = open_control(&control.join(format!("{label}.out")), libc::O_WRONLY);
    write_all(replies.as_raw_fd(), b"!");
    while let Some(frame) = read_frame(jobs.as_raw_fd()) {
        let (step, job) = wire::read_job(&frame);
        let (ret, out) = execute(&job);
        write_frame(replies.as_raw_fd(), &wire::reply(step, ret, &out));
    }
}

/// Writes a length-prefixed frame.
fn write_frame(fd: i32, payload: &[u8]) {
    let len = u32::try_from(payload.len()).expect("frames fit in u32");
    write_all(fd, &[&len.to_le_bytes()[..], payload].concat());
}

/// Reads a length-prefixed frame; `None` at end of file.
fn read_frame(fd: i32) -> Option<Vec<u8>> {
    let mut len = [0_u8; 4];
    read_exact(fd, &mut len)?;
    let mut payload = vec![0; usize::try_from(u32::from_le_bytes(len)).expect("u32 fits")];
    read_exact(fd, &mut payload)?;
    Some(payload)
}

fn read_exact(fd: i32, mut buf: &mut [u8]) -> Option<()> {
    while !buf.is_empty() {
        // SAFETY: reads into a live slice.
        let read = unsafe { libc::read(fd, buf.as_mut_ptr().cast(), buf.len()) };
        match read {
            0 => return None,
            -1 if std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) => {}
            -1 => return None,
            read => buf = &mut buf[usize::try_from(read).expect("positive")..],
        }
    }
    Some(())
}

fn write_all(fd: i32, mut bytes: &[u8]) {
    while !bytes.is_empty() {
        // SAFETY: `bytes` is a live slice and `fd` is open.
        let written = unsafe { libc::write(fd, bytes.as_ptr().cast(), bytes.len()) };
        if written == -1 && std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
            continue;
        }
        let written = usize::try_from(written).expect("write to a control or result fd");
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
