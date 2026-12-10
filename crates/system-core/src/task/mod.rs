//! Processes and tasks.

use std::collections::BTreeMap;

use crate::abi::{Mode, RLIM_INFINITY, Rlimit, Timespec, rlimit};
use crate::file::FdTable;
use crate::vfs::Vnode;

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
    /// The task of the initial process.
    pub const INIT: Self = Self(1);

    /// Returns the numeric id.
    #[must_use]
    pub fn as_u32(self) -> u32 {
        self.0
    }
}

/// What a new process runs, as `/proc/<pid>/exe` and `/proc/<pid>/cmdline` report it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProcessImage {
    /// Absolute path of the executable; `None` makes `/proc/<pid>/exe` fail with `ENOENT`.
    pub exe: Option<Vec<u8>>,
    /// Argument vector.
    pub argv: Vec<Vec<u8>>,
}

/// The single non-root user every process runs as.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Cred {
    pub(crate) uid: u32,
    pub(crate) gid: u32,
}

impl Cred {
    /// uid and gid 1000: the first regular user on common Linux distributions.
    pub(crate) const USER: Self = Self {
        uid: 1000,
        gid: 1000,
    };

    /// Owner of the boot-time directories.
    pub(crate) const ROOT: Self = Self { uid: 0, gid: 0 };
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

#[derive(Debug)]
pub(crate) struct Process {
    pub(crate) pid: Pid,
    pub(crate) parent: Pid,
    pub(crate) cwd: Vnode,
    pub(crate) umask: Mode,
    pub(crate) fds: FdTable,
    pub(crate) cred: Cred,
    pub(crate) limits: Limits,
    pub(crate) exe: Option<Vec<u8>>,
    pub(crate) argv: Vec<Vec<u8>>,
    /// Monotonic time the process was created.
    pub(crate) start: Timespec,
}

impl Process {
    /// The command name Linux keeps: the executable's base name, at most 15 bytes.
    pub(crate) fn comm(&self) -> Vec<u8> {
        let path = self
            .exe
            .as_deref()
            .or_else(|| self.argv.first().map(Vec::as_slice))
            .unwrap_or(b"init");
        let base = path.rsplit(|byte| *byte == b'/').next().unwrap_or(path);
        base[..base.len().min(15)].to_vec()
    }
}

#[derive(Debug)]
pub(crate) struct Tasks {
    processes: BTreeMap<Pid, Process>,
    owners: BTreeMap<TaskId, Pid>,
    next: u32,
}

impl Tasks {
    pub(crate) fn new(init_cwd: Vnode, start: Timespec) -> Self {
        let mut tasks = Self {
            processes: BTreeMap::new(),
            owners: BTreeMap::new(),
            next: 1,
        };
        tasks.insert(|pid| Process {
            pid,
            parent: Pid::NONE,
            cwd: init_cwd,
            umask: Mode::new(DEFAULT_UMASK),
            fds: FdTable::default(),
            cred: Cred::USER,
            limits: Limits::boot(),
            exe: None,
            argv: Vec::new(),
            start,
        });
        tasks
    }

    /// Adds a single-task child of `parent` with its cwd, umask, user, and limits, and no
    /// open descriptors.
    pub(crate) fn spawn(
        &mut self,
        parent: Pid,
        image: ProcessImage,
        start: Timespec,
    ) -> Option<TaskId> {
        let from = self.processes.get(&parent)?;
        let (cwd, umask, cred, limits) = (from.cwd, from.umask, from.cred, from.limits);
        Some(self.insert(|pid| Process {
            pid,
            parent,
            cwd,
            umask,
            fds: FdTable::default(),
            cred,
            limits,
            exe: image.exe,
            argv: image.argv,
            start,
        }))
    }

    fn insert(&mut self, build: impl FnOnce(Pid) -> Process) -> TaskId {
        let id = self.next;
        self.next += 1;
        let pid = Pid(id);
        self.processes.insert(pid, build(pid));
        self.owners.insert(TaskId(id), pid);
        TaskId(id)
    }

    /// Adds a task to the process `pid`; task ids and pids share one number space.
    pub(crate) fn add_task(&mut self, pid: Pid) -> TaskId {
        let id = self.next;
        self.next += 1;
        self.owners.insert(TaskId(id), pid);
        TaskId(id)
    }

    pub(crate) fn pid_of(&self, task: TaskId) -> Option<Pid> {
        self.owners.get(&task).copied()
    }

    pub(crate) fn get(&self, pid: Pid) -> Option<&Process> {
        self.processes.get(&pid)
    }

    pub(crate) fn get_mut(&mut self, pid: Pid) -> Option<&mut Process> {
        self.processes.get_mut(&pid)
    }

    pub(crate) fn processes(&self) -> impl Iterator<Item = &Process> {
        self.processes.values()
    }

    pub(crate) fn count(&self) -> usize {
        self.processes.len()
    }
}
