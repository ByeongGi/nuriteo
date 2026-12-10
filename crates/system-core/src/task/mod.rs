//! Processes, tasks, process groups, sessions, and signal state.

pub(crate) mod control;
pub(crate) mod cpu;
pub(crate) mod signal;

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::Rc;

use crate::abi::{Mode, RLIM_INFINITY, Rlimit, StackT, Timespec, rlimit, signal as sig};
use crate::file::FdTable;
use crate::file::pty::Pty;
use crate::vfs::Vnode;
use cpu::CpuClock;
use signal::{Actions, Pending, SigSet, Signal};

/// A process id.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Pid(u32);

impl Pid {
    /// The kernel's initial process.
    pub const INIT: Self = Self(1);

    /// The parent pid Linux reports for the initial process.
    pub(crate) const NONE: Self = Self(0);

    pub(crate) fn new(raw: u32) -> Self {
        Self(raw)
    }

    /// The pid numbered `raw`, as a syscall returned it.
    #[must_use]
    pub fn from_raw(raw: u32) -> Self {
        Self(raw)
    }

    /// Returns the numeric id.
    #[must_use]
    pub fn as_u32(self) -> u32 {
        self.0
    }
}

/// A task (thread) id; a single-threaded process's task id equals its pid.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct TaskId(u32);

impl TaskId {
    /// The main task of process `pid`: its task id equals the pid.
    #[must_use]
    pub fn main(pid: Pid) -> Self {
        Self(pid.0)
    }

    /// The task numbered `raw`, as a host's channel names it.
    #[must_use]
    pub fn from_raw(raw: u32) -> Self {
        Self(raw)
    }

    /// Returns the numeric id.
    #[must_use]
    pub fn as_u32(self) -> u32 {
        self.0
    }
}

/// How the runner executes an image, from the head of the executable.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum ImageKind {
    /// The interpreter at `path` is not a format the kernel knows; the host runs it as a
    /// built-in program such as `node`, `sh`, or `env`.
    #[default]
    Script,
    /// A WebAssembly module (`\0asm`).
    Wasm,
    /// An ELF executable, for a translator.
    Elf,
}

/// What a new process runs: the program the runner loads and its argument and environment
/// vectors, after `#!` lines are applied.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProcessImage {
    /// Absolute path of the program the runner loads; empty when the process has none, which
    /// makes `/proc/<pid>/exe` fail with `ENOENT`.
    pub path: Vec<u8>,
    /// Argument vector; for a `#!` script the interpreter and its argument come first.
    pub argv: Vec<Vec<u8>>,
    /// Environment strings, `NAME=value`.
    pub envp: Vec<Vec<u8>>,
    /// How to run `path`.
    pub kind: ImageKind,
}

/// The single non-root user every process runs as.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Cred {
    pub(crate) uid: u32,
    pub(crate) gid: u32,
    /// Supplementary groups: the primary group alone, as a login session has it.
    pub(crate) groups: &'static [u32],
}

impl Cred {
    /// uid and gid 1000: the first regular user on common Linux distributions.
    pub(crate) const USER: Self = Self {
        uid: 1000,
        gid: 1000,
        groups: &[1000],
    };

    /// Owner of the boot-time directories.
    pub(crate) const ROOT: Self = Self {
        uid: 0,
        gid: 0,
        groups: &[0],
    };
}

/// Default file mode creation mask, as set by common Linux login shells.
pub(crate) const DEFAULT_UMASK: u32 = 0o022;

/// Linux `fs.nr_open` default: the highest `RLIMIT_NOFILE` any process may set.
pub(crate) const NR_OPEN: u64 = 1_048_576;

/// Resource limits of one process, indexed by `RLIMIT_*`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Limits([Rlimit; rlimit::RLIM_NLIMITS as usize]);

impl Limits {
    /// Linux boot defaults; `RLIMIT_NOFILE` is 1024 soft and 4096 hard (`INR_OPEN_MAX`).
    fn boot() -> Self {
        let limit = |rlim_cur, rlim_max| Rlimit { rlim_cur, rlim_max };
        let mut limits = [limit(RLIM_INFINITY, RLIM_INFINITY); rlimit::RLIM_NLIMITS as usize];
        let set = |limits: &mut [Rlimit], resource: u32, value| {
            limits[usize::try_from(resource).expect("u32 fits in usize")] = value;
        };
        set(
            &mut limits,
            rlimit::RLIMIT_STACK,
            limit(8 << 20, RLIM_INFINITY),
        );
        set(&mut limits, rlimit::RLIMIT_CORE, limit(0, RLIM_INFINITY));
        set(&mut limits, rlimit::RLIMIT_NOFILE, limit(1024, 4096));
        set(&mut limits, rlimit::RLIMIT_MEMLOCK, limit(8 << 20, 8 << 20));
        set(
            &mut limits,
            rlimit::RLIMIT_MSGQUEUE,
            limit(819_200, 819_200),
        );
        set(&mut limits, rlimit::RLIMIT_NICE, limit(0, 0));
        set(&mut limits, rlimit::RLIMIT_RTPRIO, limit(0, 0));
        Self(limits)
    }

    /// The limit for `resource`, or `None` when the resource number is unknown.
    pub(crate) fn get(&self, resource: u32) -> Option<Rlimit> {
        self.0.get(usize::try_from(resource).ok()?).copied()
    }

    pub(crate) fn set(&mut self, resource: u32, value: Rlimit) {
        self.0[usize::try_from(resource).expect("u32 fits in usize")] = value;
    }

    /// The soft `RLIMIT_NOFILE`: descriptors must stay below it.
    pub(crate) fn nofile(&self) -> u64 {
        self.0[rlimit::RLIMIT_NOFILE as usize].rlim_cur
    }
}

/// How a process ended, as `wait4` encodes it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ExitStatus {
    /// `exit` or `exit_group` with this low byte.
    Exited(u8),
    /// Killed by a signal.
    Signaled(Signal),
}

impl ExitStatus {
    /// The `wstatus` word: the code in bits 8 to 15, or the signal in the low bits.
    pub(crate) fn wstatus(self) -> i32 {
        match self {
            Self::Exited(code) => i32::from(code) << 8,
            Self::Signaled(signal) => signal.raw(),
        }
    }

    /// `si_code` and `si_status` of the `SIGCHLD` and `waitid` report.
    pub(crate) fn child_code(self) -> (i32, i32) {
        match self {
            Self::Exited(code) => (sig::CLD_EXITED.cast_signed(), i32::from(code)),
            Self::Signaled(signal) => (sig::CLD_KILLED.cast_signed(), signal.raw()),
        }
    }
}

/// Whether a process runs, is stopped by a signal, or has exited and waits to be reaped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Life {
    Running,
    Stopped,
    Zombie(ExitStatus),
}

/// A stop or continue the parent has not collected with `wait4` yet.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum JobReport {
    Stopped(Signal),
    Continued,
}

impl JobReport {
    pub(crate) fn wstatus(self) -> i32 {
        match self {
            Self::Stopped(signal) => (signal.raw() << 8) | 0x7f,
            Self::Continued => 0xffff,
        }
    }

    pub(crate) fn child_code(self) -> (i32, i32) {
        match self {
            Self::Stopped(signal) => (sig::CLD_STOPPED.cast_signed(), signal.raw()),
            Self::Continued => (sig::CLD_CONTINUED.cast_signed(), Signal::CONT.raw()),
        }
    }
}

#[derive(Debug)]
pub(crate) struct Process {
    pub(crate) pid: Pid,
    pub(crate) parent: Pid,
    pub(crate) pgid: Pid,
    pub(crate) sid: Pid,
    pub(crate) cwd: Vnode,
    pub(crate) umask: Mode,
    pub(crate) fds: FdTable,
    pub(crate) cred: Cred,
    pub(crate) limits: Limits,
    pub(crate) image: ProcessImage,
    /// Monotonic time the process was created.
    pub(crate) start: Timespec,
    /// Monotonic time the process exited, which ends its CPU time.
    pub(crate) exited: Option<Timespec>,
    /// CPU time of the children it waited for, theirs included, as `cutime` and `cstime`.
    pub(crate) reaped: CpuTimes,
    /// Children in the order they were created or adopted, as Linux lists them for `wait4`.
    pub(crate) children: Vec<Pid>,
    /// Live tasks, the main task first.
    pub(crate) tasks: Vec<TaskId>,
    pub(crate) life: Life,
    pub(crate) report: Option<JobReport>,
    pub(crate) actions: Actions,
    /// Signals sent to the process as a whole.
    pub(crate) shared: Pending,
    /// The controlling terminal, shared by the session.
    pub(crate) ctty: Option<Rc<RefCell<Pty>>>,
    /// CPU time of the threads that ended.
    pub(crate) ended_cpu: Timespec,
    /// CPU time of the children this process waited for, and of theirs: `cutime`.
    pub(crate) children_cpu: Timespec,
}

/// CPU time in the four fields of `struct tms` and of `/proc/<pid>/stat`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct CpuTimes {
    pub(crate) utime: Timespec,
    pub(crate) stime: Timespec,
    pub(crate) cutime: Timespec,
    pub(crate) cstime: Timespec,
}

impl Process {
    /// The process's CPU time at monotonic `now`. The kernel cannot see how long a guest runs
    /// on a CPU, so user time is the process's age until it exits, as `CLOCK_PROCESS_CPUTIME_ID`
    /// reports it, and system time is zero.
    pub(crate) fn cpu_times(&self, now: Timespec) -> CpuTimes {
        CpuTimes {
            utime: crate::time::remaining(self.exited.unwrap_or(now), self.start),
            stime: Timespec::default(),
            ..self.reaped
        }
    }

    /// Adds a waited-for child's own and reaped time to `cutime` and `cstime`, as Linux
    /// `wait_task_zombie` does.
    pub(crate) fn reap(&mut self, child: CpuTimes) {
        let add = crate::time::add;
        self.reaped.cutime = add(self.reaped.cutime, add(child.utime, child.cutime));
        self.reaped.cstime = add(self.reaped.cstime, add(child.stime, child.cstime));
    }

    /// The command name Linux keeps: the executable's base name, at most 15 bytes.
    pub(crate) fn comm(&self) -> Vec<u8> {
        let path = Some(self.image.path.as_slice())
            .filter(|path| !path.is_empty())
            .or_else(|| self.image.argv.first().map(Vec::as_slice))
            .unwrap_or(b"init");
        let base = path.rsplit(|byte| *byte == b'/').next().unwrap_or(path);
        base[..base.len().min(15)].to_vec()
    }

    pub(crate) fn is_zombie(&self) -> bool {
        matches!(self.life, Life::Zombie(_))
    }
}

/// One thread of a process: its signal mask and the signals sent to it alone.
#[derive(Debug)]
pub(crate) struct Task {
    pub(crate) pid: Pid,
    pub(crate) mask: SigSet,
    pub(crate) pending: Pending,
    /// The mask a temporary mask replaced (`rt_sigsuspend`, `ppoll`, `epoll_pwait`); the next
    /// handler restores it on return.
    pub(crate) saved_mask: Option<SigSet>,
    /// A signal dequeued when it interrupted a call; the runner takes it first.
    pub(crate) committed: Option<crate::abi::Siginfo>,
    pub(crate) altstack: StackT,
    /// Whether the host was told the task has a signal for its runner.
    pub(crate) flagged: bool,
    pub(crate) cpu: CpuClock,
}

impl Task {
    fn new(pid: Pid, mask: SigSet, now: Timespec) -> Self {
        Self {
            pid,
            mask,
            pending: Pending::default(),
            saved_mask: None,
            committed: None,
            altstack: StackT {
                ss_flags: sig::SS_DISABLE.cast_signed(),
                ..StackT::default()
            },
            flagged: false,
            cpu: CpuClock::started(now),
        }
    }
}

#[derive(Debug)]
pub(crate) struct Tasks {
    processes: BTreeMap<Pid, Process>,
    tasks: BTreeMap<TaskId, Task>,
    next: u32,
}

impl Tasks {
    /// The table with only pid 1: the in-kernel init, owned by root, with no runner.
    pub(crate) fn new(init_cwd: Vnode, start: Timespec) -> Self {
        let mut tasks = Self {
            processes: BTreeMap::new(),
            tasks: BTreeMap::new(),
            next: 1,
        };
        let pid = tasks.allocate();
        tasks.processes.insert(
            pid,
            Process {
                pid,
                parent: Pid::NONE,
                pgid: pid,
                sid: pid,
                cwd: init_cwd,
                umask: Mode::new(DEFAULT_UMASK),
                fds: FdTable::default(),
                cred: Cred::ROOT,
                limits: Limits::boot(),
                image: ProcessImage::default(),
                start,
                exited: None,
                reaped: CpuTimes::default(),
                children: Vec::new(),
                tasks: Vec::new(),
                life: Life::Running,
                report: None,
                actions: Actions::default(),
                shared: Pending::default(),
                ctty: None,
                ended_cpu: Timespec::default(),
                children_cpu: Timespec::default(),
            },
        );
        tasks
    }

    fn allocate(&mut self) -> Pid {
        let pid = Pid(self.next);
        self.next += 1;
        pid
    }

    /// Adds a single-task child of `parent` in its process group and session, with its cwd,
    /// umask, user, and limits, the given descriptors, signal table, and mask.
    pub(crate) fn spawn(&mut self, parent: Pid, child: Child) -> TaskId {
        let pid = self.allocate();
        let from = self.processes.get_mut(&parent).expect("the parent exists");
        from.children.push(pid);
        let process = Process {
            pid,
            parent,
            pgid: from.pgid,
            sid: from.sid,
            cwd: from.cwd,
            umask: from.umask,
            fds: child.fds,
            cred: if from.pid == Pid::INIT {
                Cred::USER
            } else {
                from.cred
            },
            limits: from.limits,
            image: child.image,
            start: child.start,
            exited: None,
            reaped: CpuTimes::default(),
            children: Vec::new(),
            tasks: vec![TaskId(pid.0)],
            life: Life::Running,
            report: None,
            actions: child.actions,
            shared: Pending::default(),
            ctty: from.ctty.clone(),
            ended_cpu: Timespec::default(),
            children_cpu: Timespec::default(),
        };
        self.processes.insert(pid, process);
        self.tasks
            .insert(TaskId(pid.0), Task::new(pid, child.mask, child.start));
        TaskId(pid.0)
    }

    /// Adds a task to the process `pid` with `mask`; task ids and pids share one number space.
    pub(crate) fn add_task(&mut self, pid: Pid, mask: SigSet, now: Timespec) -> TaskId {
        let id = TaskId(self.allocate().0);
        self.tasks.insert(id, Task::new(pid, mask, now));
        self.processes
            .get_mut(&pid)
            .expect("the process exists")
            .tasks
            .push(id);
        id
    }

    /// Removes a task, keeping its CPU time in its process; returns whether the process has no
    /// task left.
    pub(crate) fn remove_task(&mut self, task: TaskId, now: Timespec) -> bool {
        let Some(removed) = self.tasks.remove(&task) else {
            return false;
        };
        let process = self
            .get_mut(removed.pid)
            .expect("tasks belong to processes");
        process.ended_cpu = crate::time::add(process.ended_cpu, removed.cpu.used(now));
        process.tasks.retain(|other| *other != task);
        process.tasks.is_empty()
    }

    pub(crate) fn pid_of(&self, task: TaskId) -> Option<Pid> {
        self.tasks.get(&task).map(|task| task.pid)
    }

    pub(crate) fn task(&self, task: TaskId) -> Option<&Task> {
        self.tasks.get(&task)
    }

    pub(crate) fn task_mut(&mut self, task: TaskId) -> Option<&mut Task> {
        self.tasks.get_mut(&task)
    }

    pub(crate) fn get(&self, pid: Pid) -> Option<&Process> {
        self.processes.get(&pid)
    }

    pub(crate) fn get_mut(&mut self, pid: Pid) -> Option<&mut Process> {
        self.processes.get_mut(&pid)
    }

    /// A process that has not exited.
    pub(crate) fn live(&self, pid: Pid) -> Option<&Process> {
        self.get(pid).filter(|process| !process.is_zombie())
    }

    /// Drops a reaped zombie from the table and from its parent's children.
    pub(crate) fn remove(&mut self, pid: Pid) -> Option<Process> {
        let process = self.processes.remove(&pid)?;
        if let Some(parent) = self.processes.get_mut(&process.parent) {
            parent.children.retain(|child| *child != pid);
        }
        Some(process)
    }

    pub(crate) fn processes(&self) -> impl Iterator<Item = &Process> {
        self.processes.values()
    }

    pub(crate) fn processes_mut(&mut self) -> impl Iterator<Item = &mut Process> {
        self.processes.values_mut()
    }

    /// Pids of the live processes in process group `pgid`, ascending.
    pub(crate) fn group(&self, pgid: Pid) -> Vec<Pid> {
        self.processes()
            .filter(|process| process.pgid == pgid && !process.is_zombie())
            .map(|process| process.pid)
            .collect()
    }

    /// Whether any process, zombies included, has process group `pgid`.
    pub(crate) fn group_exists(&self, pgid: Pid) -> bool {
        self.processes().any(|process| process.pgid == pgid)
    }

    pub(crate) fn count(&self) -> usize {
        self.processes.len()
    }

    pub(crate) fn threads(&self) -> impl Iterator<Item = &Task> {
        self.tasks.values()
    }

    /// The pid or task id allocated last.
    pub(crate) fn last_id(&self) -> u32 {
        self.next - 1
    }

    /// CPU time of every thread of `process`, the ended ones included.
    pub(crate) fn cpu_time(&self, process: &Process, now: Timespec) -> Timespec {
        process
            .tasks
            .iter()
            .filter_map(|task| self.task(*task))
            .fold(process.ended_cpu, |sum, task| {
                crate::time::add(sum, task.cpu.used(now))
            })
    }
}

/// What a new child starts with besides what it inherits from its parent.
#[derive(Debug)]
pub(crate) struct Child {
    pub(crate) image: ProcessImage,
    pub(crate) fds: FdTable,
    pub(crate) actions: Actions,
    pub(crate) mask: SigSet,
    pub(crate) start: Timespec,
}
