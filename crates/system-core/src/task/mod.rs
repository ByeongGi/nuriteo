//! Processes, tasks, process groups, sessions, and signal state.

pub(crate) mod caps;
pub(crate) mod cgroup;
pub(crate) mod control;
pub(crate) mod coredump;
pub(crate) mod cpu;
pub(crate) mod keys;
pub(crate) mod landlock;
pub(crate) mod mappings;
pub(crate) mod ns;
mod oom;
pub(crate) mod perf;
pub(crate) mod ptrace;
pub(crate) mod seccomp;
pub(crate) mod settings;
pub(crate) mod signal;
pub(crate) mod timer;
pub(crate) mod unsupported;
pub(crate) mod userns;

use self::settings::{Setting, Settings};
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;

use self::caps::{Caps, cap};
use crate::abi::{Errno, Mode, RLIM_INFINITY, Rlimit, StackT, Timespec, rlimit, signal as sig};
use crate::file::FdTable;
use crate::file::pty::Pty;
use crate::socket::netif::NetNs;
use crate::vfs::{NsKind, Vnode};
use cpu::{CpuClock, CpuTime};
use ns::NsFile;
use signal::{Actions, Pending, SigSet, Signal};
use userns::{Charge, IdKind, UserNsRef};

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

/// `TASK_COMM_LEN` less its zero byte: the bytes of a thread's name.
pub(crate) const COMM_MAX: usize = 15;

/// The name Linux gives what runs `path`: its last component, at most 15 bytes.
pub(crate) fn comm_of_path(path: &[u8]) -> Vec<u8> {
    let base = path.rsplit(|byte| *byte == b'/').next().unwrap_or(path);
    base[..base.len().min(COMM_MAX)].to_vec()
}

/// What a new process runs: the program the runner loads and its argument and environment
/// vectors, after `#!` lines are applied.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProcessImage {
    /// Absolute path of the program the runner loads; empty when the process has none, which
    /// makes `/proc/<pid>/exe` fail with `ENOENT`.
    pub path: Vec<u8>,
    /// The path as `execve` was given it, which the program reads as `AT_EXECFN`: a symbolic
    /// link's own name, and for a `#!` script the script's.
    pub called: Vec<u8>,
    /// Argument vector; for a `#!` script the interpreter and its argument come first.
    pub argv: Vec<Vec<u8>>,
    /// Environment strings, `NAME=value`.
    pub envp: Vec<Vec<u8>>,
    /// How to run `path`.
    pub kind: ImageKind,
    /// For the child of `nuriteo_fork`: the token its parent passed. The runner resumes the
    /// parent's program instead of starting `path` anew.
    pub resume: Option<u32>,
}

/// The user a process runs as: the one regular user, or root when the host started it so.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Cred {
    /// The effective user: whom permission checks see and who owns the files it creates.
    pub(crate) uid: u32,
    /// The effective group.
    pub(crate) gid: u32,
    /// The real user: who started it, whom `getuid` and a signal it sends name.
    pub(crate) ruid: u32,
    /// The saved user, to which the effective one may return.
    pub(crate) suid: u32,
    /// The real group.
    pub(crate) rgid: u32,
    /// The saved group.
    pub(crate) sgid: u32,
    /// The user file access is checked as (`setfsuid`): the effective one unless set apart.
    pub(crate) fsuid: u32,
    /// The group file access is checked as.
    pub(crate) fsgid: u32,
    /// The effective user and group, where `uid` and `gid` are those for files.
    pub(crate) acting: Option<(u32, u32)>,
    /// Supplementary groups.
    pub(crate) groups: Groups,
    /// The capabilities it has and how they change.
    pub(crate) caps: Caps,
    /// The user namespace it is in, where the capabilities count.
    pub(crate) user_ns: UserNsRef,
}

/// The supplementary groups of a process: at most [`Groups::MAX`], where Linux takes 65536.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Groups {
    len: u8,
    ids: [u32; Self::MAX],
}

impl Groups {
    /// What Linux called `NGROUPS_MAX` up to 2.6.3.
    pub(crate) const MAX: usize = 32;

    /// The one group a login session has: the primary group.
    const fn one(gid: u32) -> Self {
        let mut ids = [0; Self::MAX];
        ids[0] = gid;
        Self { len: 1, ids }
    }

    /// `None` when there are more than [`Groups::MAX`].
    pub(crate) fn new(list: impl Iterator<Item = u32>) -> Option<Self> {
        let mut groups = Self {
            len: 0,
            ids: [0; Self::MAX],
        };
        for id in list {
            *groups.ids.get_mut(usize::from(groups.len))? = id;
            groups.len += 1;
        }
        Some(groups)
    }

    pub(crate) fn as_slice(&self) -> &[u32] {
        &self.ids[..usize::from(self.len)]
    }
}

impl Cred {
    /// uid and gid 1000: the first regular user on common Linux distributions.
    pub(crate) const USER: Self = Self::of(1000, 1000);

    /// Owner of the boot-time directories.
    pub(crate) const ROOT: Self = Self::of(0, 0);

    /// One user and group as the real, effective, and saved ones, and the group as the only
    /// supplementary group.
    pub(crate) const fn of(uid: u32, gid: u32) -> Self {
        Self {
            uid,
            gid,
            fsuid: uid,
            fsgid: gid,
            acting: None,
            ruid: uid,
            suid: uid,
            rgid: gid,
            sgid: gid,
            groups: Groups::one(gid),
            caps: Caps::of(uid),
            user_ns: UserNsRef::BOOT,
        }
    }

    /// Whether `gid` is its effective group or one of its supplementary groups.
    pub(crate) fn in_group(&self, gid: u32) -> bool {
        self.gid == gid || self.groups.as_slice().contains(&gid)
    }

    /// As it is for a permission check `access` makes: the real user and group in place of
    /// the effective ones, and the capabilities a real root has.
    pub(crate) fn real(&self) -> Self {
        let effective = if Some(self.ruid) == self.root() {
            self.caps.permitted
        } else {
            0
        };
        Self {
            uid: self.ruid,
            gid: self.rgid,
            fsuid: self.ruid,
            fsgid: self.rgid,
            caps: Caps {
                effective,
                ..self.caps
            },
            ..self.clone()
        }
    }

    /// The user that is root in its user namespace, by the kernel's number.
    pub(crate) fn root(&self) -> Option<u32> {
        self.user_ns.known(IdKind::User, 0)
    }

    /// Whether it may do the part `cap` of what root may to what the kernel has one of, which
    /// belongs to the user namespace there is from boot: Linux `capable`.
    pub(crate) fn can(&self, cap: u32) -> bool {
        self.user_ns.is_boot() && self.can_here(cap)
    }

    /// Whether it has the capability `cap` in its own user namespace.
    pub(crate) fn can_here(&self, cap: u32) -> bool {
        self.caps.effective & (1 << cap) != 0
    }

    /// Whether it has the capability `cap` over what belongs to `ns`, as Linux `cap_capable`:
    /// in `ns` itself or a namespace above it by what it holds, and in every namespace its
    /// user made by being above it.
    pub(crate) fn can_in(&self, ns: &UserNsRef, cap: u32) -> bool {
        let mut at = ns;
        loop {
            if *at == self.user_ns {
                return self.can_here(cap);
            }
            let Some(parent) = at.parent() else {
                return false;
            };
            if *parent == self.user_ns && at.owner() == self.uid {
                return true;
            }
            at = parent;
        }
    }

    /// Whether the capability `cap` counts for a file of `uid` and `gid`: it does where its
    /// user namespace has names for both (Linux `capable_wrt_inode_uidgid`).
    pub(crate) fn can_over(&self, uid: u32, gid: u32, cap: u32) -> bool {
        self.can_here(cap)
            && self.user_ns.show(IdKind::User, uid).is_some()
            && self.user_ns.show(IdKind::Group, gid).is_some()
    }

    /// Becomes the one who has every capability in the new namespace `ns`, and none outside.
    pub(crate) fn enter(&mut self, ns: UserNsRef) {
        self.caps = Caps {
            permitted: caps::ALL,
            effective: caps::ALL,
            inheritable: 0,
            bounding: caps::ALL,
            ambient: 0,
            secure: 0,
            ..self.caps
        };
        self.user_ns = ns;
    }

    /// Whether it may do what the owner `uid` of a file may: the owner itself, or one with
    /// `CAP_FOWNER`.
    pub(crate) fn owns(&self, uid: u32) -> bool {
        self.uid == uid
            || self.can_here(cap::FOWNER) && self.user_ns.show(IdKind::User, uid).is_some()
    }

    /// The credentials file access is checked with: the filesystem user and group in place of
    /// the effective ones. What `setfsuid` does to the capabilities is done by then.
    pub(crate) fn for_files(&self) -> Self {
        let mut cred = self.clone();
        cred.acting = Some((self.uid, self.gid));
        cred.uid = self.fsuid;
        cred.gid = self.fsgid;
        cred
    }
}

/// Default file mode creation mask, as set by common Linux login shells.
pub(crate) const DEFAULT_UMASK: u32 = 0o022;

/// Where ids start again after the highest, as Linux `RESERVED_PIDS`.
const PID_AGAIN: u32 = 300;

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
    /// Killed by a signal, and its core was written.
    Dumped(Signal),
}

impl ExitStatus {
    /// The `wstatus` word: the code in bits 8 to 15, or the signal in the low bits.
    pub(crate) fn wstatus(self) -> i32 {
        match self {
            Self::Exited(code) => i32::from(code) << 8,
            Self::Signaled(signal) => signal.raw(),
            Self::Dumped(signal) => signal.raw() | 0x80,
        }
    }

    /// `si_code` and `si_status` of the `SIGCHLD` and `waitid` report.
    pub(crate) fn child_code(self) -> (i32, i32) {
        match self {
            Self::Exited(code) => (sig::CLD_EXITED.cast_signed(), i32::from(code)),
            Self::Signaled(signal) => (sig::CLD_KILLED.cast_signed(), signal.raw()),
            Self::Dumped(signal) => (sig::CLD_DUMPED.cast_signed(), signal.raw()),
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
    /// The key it is to make, when it is a helper the kernel started for that.
    pub(crate) helps: Option<keys::Helps>,
    /// Which of the processes of its id it is: 0 while no id was given twice, and then a
    /// number no other process has.
    pub(crate) generation: u32,
    pub(crate) pid: Pid,
    pub(crate) parent: Pid,
    pub(crate) pgid: Pid,
    pub(crate) sid: Pid,
    pub(crate) place: Rc<Place>,
    /// The mount namespace it is in.
    pub(crate) mnt: Rc<ns::MntNs>,
    /// The PID namespace it is in, from its start to its end.
    pub(crate) pid_ns: Rc<ns::PidNs>,
    /// The PID namespace its children start in: its own, or one `unshare` or `setns` named.
    pub(crate) pid_ns_children: Rc<ns::PidNs>,
    /// The control group it is in.
    pub(crate) cgroup: u32,
    /// The signal its parent is sent when it ends; `None` for nothing. A child of another
    /// signal than `SIGCHLD` is waited for with `__WCLONE` or `__WALL` only.
    pub(crate) exit_signal: Option<Signal>,
    /// `personality`: kept and inherited.
    pub(crate) personality: u32,
    /// `PR_SET_DUMPABLE`: whether it may leave a core.
    pub(crate) dumpable: bool,
    /// `/proc/<pid>/coredump_filter`.
    pub(crate) core_filter: u32,
    /// It ends as soon as its core is written.
    pub(crate) dump: Option<Box<coredump::Dump>>,
    /// `PR_SET_PDEATHSIG`: the signal this process gets when its parent ends.
    pub(crate) parent_death: Option<Signal>,
    /// The thread of its parent that made it, whose end is the one it is told of.
    pub(crate) maker: Option<TaskId>,
    /// `PR_SET_CHILD_SUBREAPER`: the process its descendants go to when their parent ends,
    /// in place of init.
    pub(crate) subreaper: bool,
    /// Whether it is the child of a fork whose runner has yet to take the program's state: it
    /// restores the signal mask when it has.
    pub(crate) resuming: bool,
    /// The table of descriptors it shares with its parent (`CLONE_FILES`) once that is so. Until
    /// then it has a copy, for its runner closes what it reads the state through.
    pub(crate) joins: Option<FdTable>,
    /// What it has for its parent, which waits for it (`CLONE_VFORK`).
    pub(crate) lent: Option<crate::syscall::vfork::Lent>,
    /// `PR_SET_THP_DISABLE`: kept, inherited and reported. There are no huge pages.
    pub(crate) no_huge_pages: bool,
    /// AIO contexts by id. A fork's child has none and `execve` drops them, as Linux.
    pub(crate) aio: std::collections::BTreeMap<i64, crate::syscall::aio::AioContext>,
    pub(crate) fds: FdTable,
    /// The files its program has mapped.
    pub(crate) maps: mappings::Mappings,
    /// The userfaultfds of its memory.
    pub(crate) watched: crate::file::userfault::Watched,
    /// The barriers it registered for, as `MEMBARRIER_CMD_REGISTER_*`.
    pub(crate) barriers: u32,
    pub(crate) cred: Cred,
    pub(crate) limits: Limits,
    pub(crate) image: ProcessImage,
    /// The file of the program, which is held while it runs.
    pub(crate) exe: Option<Vnode>,
    /// Monotonic time the process was created.
    pub(crate) start: Timespec,
    /// Children in the order they were created or adopted, as Linux lists them for `wait4`.
    pub(crate) children: Vec<Pid>,
    /// Live tasks, the main task first.
    pub(crate) tasks: Vec<TaskId>,
    pub(crate) life: Life,
    /// The CPU time it had used when it came into its control group, which is not the group's.
    pub(crate) cgroup_cpu: CpuTime,
    /// What its runner counted to be in use when it last did, and how much was mapped then: of
    /// a process in a group with a limit on memory.
    pub(crate) touched: Option<(u64, u64)>,
    /// The CPU time it had used by then.
    pub(crate) touched_cpu: Timespec,
    /// `oom_score_adj`, and the least it may be without the right over resources.
    pub(crate) oom_adj: (i32, i32),
    /// Its control group is frozen or has no time left: it does not go on, and who waits for it
    /// is not told.
    pub(crate) frozen: bool,
    pub(crate) report: Option<JobReport>,
    pub(crate) actions: Actions,
    /// Signals sent to the process as a whole.
    pub(crate) shared: Pending,
    /// The controlling terminal, shared by the session.
    pub(crate) ctty: Option<Rc<RefCell<Pty>>>,
    /// A session leader's terminal foreground group when the terminal hung up: Linux
    /// `tty_old_pgrp`, which gets `SIGHUP` and `SIGCONT` when the leader exits.
    pub(crate) tty_old_pgrp: Option<Pid>,
    /// CPU time of the threads that ended.
    pub(crate) ended_cpu: CpuTime,
    /// Times its ended threads parked.
    pub(crate) ended_parks: u64,
    /// What its threads that ended read and wrote.
    pub(crate) ended_io: IoCount,
    /// The auxiliary vector its runner gave its program, as `/proc/<pid>/auxv` reads.
    pub(crate) auxv: Rc<[u8]>,
    /// The bytes its runner has mapped for it, and those of them not only reserved; `None`
    /// for a program whose runner does not tell.
    pub(crate) memory: Option<(u64, u64)>,
    /// The most that was mapped so, which an exec does not take back (`ru_maxrss`).
    pub(crate) max_resident: u64,
    /// The most of any child this process waited for, and of theirs.
    pub(crate) children_max_resident: u64,
    /// Bytes its program has locked in memory (`VmLck`).
    pub(crate) locked: u64,
    /// The name its last exec gave it: the last component of the path as it was called, which
    /// a symbolic link or a `#!` line makes differ from the file that runs. `None` for a
    /// process the host started.
    pub(crate) name: Option<Vec<u8>>,
    /// CPU time of the children this process waited for, and of theirs: `cutime`.
    pub(crate) children_cpu: CpuTime,
    pub(crate) timers: timer::Timers,
}

/// Where a process is, which those that `clone` made with `CLONE_FS` share.
#[derive(Debug, Clone)]
pub(crate) struct Place {
    pub(crate) cwd: Cell<Vnode>,
    /// Where `/` is: the root of the namespace until `chroot`.
    pub(crate) root: Cell<Vnode>,
    pub(crate) umask: Cell<Mode>,
}

impl Place {
    /// Lets go of a place: the directories nothing is in any more, if this was the last there.
    pub(crate) fn leave(place: Rc<Self>) -> Option<[Vnode; 2]> {
        let last = Rc::try_unwrap(place).ok()?;
        Some([last.cwd.get(), last.root.get()])
    }
}

/// Where a thread is that is not where its process is, as `unshare` with `CLONE_FS` or
/// `CLONE_NEWNS`, and `setns`, leave one that has siblings.
#[derive(Debug, Clone)]
pub(crate) struct Apart {
    pub(crate) place: Rc<Place>,
    pub(crate) mnt: Rc<ns::MntNs>,
}

impl Process {
    /// Whether its threads wait, and do not go on with their calls. A new process is not held
    /// before it has the memory its parent sends it, as its parent waits for it.
    pub(crate) fn is_held(&self) -> bool {
        (self.life == Life::Stopped || self.frozen) && !self.resuming
    }

    pub(crate) fn cwd(&self) -> Vnode {
        self.place.cwd.get()
    }

    pub(crate) fn root(&self) -> Vnode {
        self.place.root.get()
    }

    /// Lets go of the place, as a process that ends: the directories nothing is in then.
    pub(crate) fn leave_place(&mut self) -> Option<[Vnode; 2]> {
        let kept = Rc::new(Place::clone(&self.place));
        let place = std::mem::replace(&mut self.place, kept);
        Place::leave(place)
    }

    /// The command name Linux keeps: the executable's base name, at most 15 bytes.
    pub(crate) fn comm(&self) -> Vec<u8> {
        if let Some(name) = &self.name {
            return name.clone();
        }
        let path = Some(self.image.path.as_slice())
            .filter(|path| !path.is_empty())
            .or_else(|| self.image.argv.first().map(Vec::as_slice))
            .unwrap_or(b"init");
        comm_of_path(path)
    }

    /// Whether the process runs a program. One the host made and drives itself has no image:
    /// the kernel cannot see when such a client is idle, so the load and the CPU time of the
    /// system leave it out.
    pub(crate) fn runs_a_program(&self) -> bool {
        !self.image.path.is_empty()
    }

    pub(crate) fn is_zombie(&self) -> bool {
        matches!(self.life, Life::Zombie(_))
    }

    /// The bytes its program uses: what its runner counted, with what was mapped since, or all
    /// that is mapped where it was not asked to count.
    pub(crate) fn in_use(&self) -> u64 {
        let mapped = self.memory.map_or(0, |(_, resident)| resident);
        self.touched.map_or(mapped, |(touched, then)| {
            (touched + mapped.saturating_sub(then)).min(mapped)
        })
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
    /// Where its list of robust futexes is, for `get_robust_list`.
    pub(crate) robust_list: i64,
    /// The signal mask for its next wait that takes one from here.
    pub(crate) next_mask: Option<u64>,
    /// The io_urings it registered to use without a descriptor.
    pub(crate) rings: Vec<Option<Rc<crate::file::OpenFile>>>,
    pub(crate) altstack: StackT,
    /// Whether a call of the task was cut short for the signal it has for its runner.
    pub(crate) flagged: bool,
    /// Its runner is to count what the program uses, and say so with `nuriteo_memory`.
    pub(crate) counts: bool,
    /// Whether the host was told that the kernel has something for the runner.
    pub(crate) raised: bool,
    /// The first barrier of another thread that waits for this one to call the kernel.
    pub(crate) fence: Option<u64>,
    /// It sleeps in its runner, and calls the kernel before it goes on.
    pub(crate) asleep: bool,
    /// It runs no more of the program, and tells who joins it so before the kernel sees its end.
    pub(crate) leaving: bool,
    pub(crate) cpu: CpuClock,
    /// The policy, priority and CPUs the task asked for.
    pub(crate) sched: crate::syscall::sched::Sched,
    /// The timer slack the task asked for.
    pub(crate) slack: Slack,
    /// Whether it may use the vector instructions of riscv64.
    pub(crate) vectors: VectorControl,
    /// What the task's system calls go through.
    pub(crate) seccomp: seccomp::Seccomp,
    /// Who the thread is, when it or the first one changed that since they were the same:
    /// `None` is who its process is, which is who the first thread is.
    pub(crate) cred: Option<Cred>,
    /// The Landlock layers the task restricted itself with.
    pub(crate) landlock: landlock::Domain,
    /// What its runner was last told to do for the events that count it.
    pub(crate) perf_plan: crate::file::perf::Plan,
    /// An event wants to know what its runner mapped for a new program.
    pub(crate) perf_maps: bool,
    /// What the last `bpf` of the task has for `nuriteo_bpf_reply`.
    pub(crate) bpf_reply: Vec<u8>,
    /// What it read and wrote, for `/proc/<pid>/io`.
    pub(crate) io: IoCount,
    /// Its keyrings.
    pub(crate) keys: keys::Rings,
    /// The name the thread gave itself (`PR_SET_NAME`) or began with: that of the thread that
    /// made it. `None` is the name of its process's image.
    pub(crate) comm: Option<Vec<u8>>,
    /// The namespaces the task is in.
    pub(crate) ns: ns::Spaces,
    /// Where it is, when that is not where its process is.
    pub(crate) apart: Option<Apart>,
}

impl Task {
    fn new(pid: Pid, mask: SigSet, ns: ns::Spaces) -> Self {
        Self {
            pid,
            mask,
            pending: Pending::default(),
            saved_mask: None,
            committed: None,
            robust_list: 0,
            next_mask: None,
            rings: Vec::new(),
            altstack: StackT {
                ss_flags: sig::SS_DISABLE.cast_signed(),
                ..StackT::default()
            },
            flagged: false,
            counts: false,
            raised: false,
            fence: None,
            asleep: false,
            leaving: false,
            cpu: CpuClock::new(),
            sched: crate::syscall::sched::Sched::default(),
            slack: Slack::default(),
            vectors: VectorControl::default(),
            seccomp: seccomp::Seccomp::Off,
            cred: None,
            landlock: landlock::Domain::default(),
            perf_maps: false,
            bpf_reply: Vec::new(),
            perf_plan: crate::file::perf::Plan::default(),
            io: IoCount::default(),
            keys: keys::Rings::default(),
            comm: None,
            ns,
            apart: None,
        }
    }
}

/// The bytes the calls that read and write moved, and how many calls there were.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct IoCount {
    pub(crate) read: u64,
    pub(crate) written: u64,
    pub(crate) reads: u64,
    pub(crate) writes: u64,
}

impl IoCount {
    pub(crate) const fn plus(self, other: Self) -> Self {
        Self {
            read: self.read + other.read,
            written: self.written + other.written,
            reads: self.reads + other.reads,
            writes: self.writes + other.writes,
        }
    }

    /// The lines of `/proc/<pid>/io`. Files are in memory: nothing goes to a disk.
    pub(crate) fn text(self) -> String {
        format!(
            "rchar: {}\nwchar: {}\nsyscr: {}\nsyscw: {}\nread_bytes: 0\nwrite_bytes: 0\n\
             cancelled_write_bytes: 0\n",
            self.read, self.written, self.reads, self.writes
        )
    }
}

/// `PR_RISCV_V_SET_CONTROL`: whether a thread of a riscv64 program may use vector instructions.
/// The kernel keeps it, for it outlives the program, and the runner goes by it.
#[derive(Debug, Clone, Copy)]
pub(crate) struct VectorControl(u8);

impl Default for VectorControl {
    fn default() -> Self {
        Self(Self::ON)
    }
}

impl VectorControl {
    const OFF: u8 = 1;
    const ON: u8 = 2;
    /// The program there is, in these bits, and above them the one the thread runs next, where 0
    /// says nothing of it.
    const NOW: u8 = 3;
    const NEXT: u32 = 2;
    /// What is said of the next program holds for those after it too.
    const INHERIT: u8 = 1 << 4;

    pub(crate) fn raw(self) -> i64 {
        i64::from(self.0)
    }

    /// After the thread asked for `arg`. What it has it cannot give back.
    pub(crate) fn set(self, arg: i64) -> Result<Self, Errno> {
        let arg = u8::try_from(arg)
            .ok()
            .filter(|arg| arg & !(Self::INHERIT | 0xf) == 0)
            .ok_or(Errno::EINVAL)?;
        let held = self.0 & Self::NOW;
        let now = match arg & Self::NOW {
            0 => held,
            Self::OFF if held != Self::OFF => return Err(Errno::EPERM),
            3 => return Err(Errno::EINVAL),
            asked => asked,
        };
        if arg >> Self::NEXT & Self::NOW == 3 {
            return Err(Errno::EINVAL);
        }
        Ok(Self(arg & !Self::NOW | now))
    }

    /// That of the program the thread runs next.
    pub(crate) fn of_next(self) -> Self {
        let now = match self.0 >> Self::NEXT & Self::NOW {
            0 => Self::ON,
            asked => asked,
        };
        let kept = if self.0 & Self::INHERIT == 0 {
            0
        } else {
            self.0 & !Self::NOW
        };
        Self(kept | now)
    }
}

/// `PR_SET_TIMERSLACK`: how late a timer of the task may be, in nanoseconds. Kept and reported;
/// the host's timers are later than that whatever is asked.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Slack {
    pub(crate) current: i64,
    /// What setting 0 goes back to: the current value of the task that made this one.
    pub(crate) reset: i64,
}

impl Default for Slack {
    fn default() -> Self {
        Self {
            current: 50_000,
            reset: 50_000,
        }
    }
}

impl Slack {
    /// The slack of what the task starts.
    pub(crate) const fn inherited(self) -> Self {
        Self {
            current: self.current,
            reset: self.current,
        }
    }
}

#[derive(Debug)]
pub(crate) struct Tasks {
    processes: BTreeMap<Pid, Process>,
    tasks: BTreeMap<TaskId, Task>,
    /// The processes that had a timer or a limit on their CPU time since they were made. The
    /// kernel looks for the next of them to be due after every call, which has to cost nothing
    /// for the many that never had one.
    timed: BTreeSet<Pid>,
    next: u32,
    /// The ids given since `wrapped`, each of which something may have had before.
    reuses: u32,
    /// What tells this boot from others.
    pub(crate) boot_id: [u8; 16],
    /// The settings of the system under `/proc/sys`.
    pub(crate) settings: Settings,
    pub(crate) core_pattern: coredump::Pattern,
    /// The keys there are.
    pub(crate) keys: keys::Keys,
    /// Ids were given up to the highest, or from one that was asked for, so one that comes
    /// next may still be in use.
    wrapped: bool,
    /// What programs asked for that the kernel does not have.
    pub(crate) unsupported: unsupported::Log,
    /// The threads others trace.
    pub(crate) trace: ptrace::Trace,
    /// The load averages.
    load: cpu::Load,
    /// The CPU time of the processes that are gone: reaped, with every thread ended.
    gone_cpu: CpuTime,
    /// The namespaces there are from boot.
    spaces: ns::Spaces,
    /// The namespaces made since, by kind and who made them: as many as `/proc/sys/user`
    /// allows are there at a time.
    ns_made: Vec<(NsKind, Charge, std::rc::Weak<dyn std::any::Any>)>,
    /// The IPC namespaces made since, to see when one ends.
    ipc_made: Vec<(u64, std::rc::Weak<ns::IpcNs>)>,
    /// The mount namespace there is from boot.
    mnt: Rc<ns::MntNs>,
    /// The PID namespace there is from boot.
    pid_ns: Rc<ns::PidNs>,
    /// The mount namespaces made that have not ended.
    mnt_made: Vec<(u64, std::rc::Weak<ns::MntNs>)>,
    /// The events of `perf_event_open`.
    pub(crate) perf: perf::Events,
    /// The tree of control groups.
    pub(crate) cgroups: cgroup::Cgroups,
    /// The programs and maps of `bpf`.
    pub(crate) bpf: crate::bpf::Objects,
    /// The inode number of the next namespace made.
    next_ns: u64,
    /// The number of the last barrier (`syscall/barrier.rs`).
    fences: u64,
}

impl Tasks {
    /// The network namespace there is from boot.
    pub(crate) fn boot_net(&self) -> &Rc<NetNs> {
        &self.spaces.net
    }

    /// The number of a new barrier.
    pub(crate) fn next_fence(&mut self) -> u64 {
        self.fences += 1;
        self.fences
    }

    /// Whether a thread has not called the kernel since barrier `ticket`, or one before it, began.
    pub(crate) fn owes_fence(&self, ticket: u64) -> bool {
        self.tasks
            .values()
            .any(|task| task.fence.is_some_and(|first| first <= ticket))
    }

    /// The table with only pid 1: the in-kernel init, owned by root, with no runner.
    pub(crate) fn new(init_cwd: Vnode, start: Timespec) -> Self {
        let mut tasks = Self {
            perf: perf::Events::default(),
            processes: BTreeMap::new(),
            tasks: BTreeMap::new(),
            timed: BTreeSet::new(),
            next: 1,
            reuses: 0,
            boot_id: [0; 16],
            settings: Settings::default(),
            core_pattern: coredump::Pattern::default(),
            keys: keys::Keys::default(),
            wrapped: false,
            unsupported: unsupported::Log::default(),
            trace: ptrace::Trace::default(),
            load: cpu::Load::started(start),
            gone_cpu: CpuTime::default(),
            spaces: ns::Spaces::boot(),
            ns_made: Vec::new(),
            ipc_made: Vec::new(),
            mnt: Rc::new(ns::MntNs {
                ino: NsKind::Mnt.boot_ino(),
                owner: UserNsRef::BOOT,
                root: std::cell::Cell::new(init_cwd),
            }),
            pid_ns: ns::PidNs::boot(),
            mnt_made: Vec::new(),
            cgroups: cgroup::Cgroups::new(),
            bpf: crate::bpf::Objects::default(),
            next_ns: ns::FIRST_MADE,
            fences: 0,
        };
        let pid = tasks.allocate();
        tasks.processes.insert(
            pid,
            Process {
                helps: None,
                generation: 0,
                pid,
                parent: Pid::NONE,
                pgid: pid,
                sid: pid,
                place: Rc::new(Place {
                    cwd: Cell::new(init_cwd),
                    root: Cell::new(init_cwd),
                    umask: Cell::new(Mode::new(DEFAULT_UMASK)),
                }),
                mnt: Rc::clone(&tasks.mnt),
                pid_ns: Rc::clone(&tasks.pid_ns),
                pid_ns_children: Rc::clone(&tasks.pid_ns),
                cgroup: cgroup::ROOT,
                exit_signal: Some(Signal::CHLD),
                personality: 0,
                dumpable: true,
                core_filter: coredump::FILTER,
                dump: None,
                parent_death: None,
                maker: None,
                subreaper: false,
                no_huge_pages: false,
                resuming: false,
                joins: None,
                lent: None,
                aio: std::collections::BTreeMap::new(),
                fds: FdTable::default(),
                maps: mappings::Mappings::default(),
                watched: crate::file::userfault::Watched::default(),
                barriers: 0,
                cred: Cred::ROOT,
                limits: Limits::boot(),
                image: ProcessImage::default(),
                exe: None,
                start,
                children: Vec::new(),
                tasks: Vec::new(),
                life: Life::Running,
                cgroup_cpu: CpuTime::default(),
                touched: None,
                touched_cpu: Timespec::default(),
                oom_adj: (0, 0),
                frozen: false,
                report: None,
                actions: Actions::default(),
                shared: Pending::default(),
                ctty: None,
                tty_old_pgrp: None,
                ended_cpu: CpuTime::default(),
                ended_parks: 0,
                ended_io: IoCount::default(),
                auxv: Rc::from([]),
                memory: None,
                max_resident: 0,
                children_max_resident: 0,
                locked: 0,
                name: None,
                children_cpu: CpuTime::default(),
                timers: timer::Timers::default(),
            },
        );
        tasks
    }

    /// The next id that nothing goes by: no process or thread, and no process group or session.
    fn allocate(&mut self) -> Pid {
        let end = self.pid_max();
        while self.next < end && self.names(self.next) {
            self.next += 1;
        }
        if self.next >= end {
            self.next = PID_AGAIN;
            self.wrapped = true;
            while self.names(self.next) {
                self.next += 1;
            }
        }
        if self.wrapped {
            self.reuses += 1;
        }
        let pid = Pid(self.next);
        self.next += 1;
        pid
    }

    fn pid_max(&self) -> u32 {
        u32::try_from(self.settings.get(Setting::PidMax)).expect("within its range")
    }

    /// Whether one more thread is within `threads-max`, and there is an id for it.
    pub(crate) fn has_room(&self) -> bool {
        let threads = self.tasks.len();
        if threads as u64 >= self.settings.get(Setting::ThreadsMax) {
            return false;
        }
        let ids = self.pid_max() - PID_AGAIN;
        // Three numbers at most to a process, its own, its group's and its session's: only
        // where they could be all there are is it worth looking.
        let most = threads + self.processes.len() * 3;
        most < ids as usize || (PID_AGAIN..self.pid_max()).any(|id| !self.uses(id))
    }

    /// The value of a setting for the process `pid`: the system's, or of its IPC namespace.
    pub(crate) fn setting_of(&self, pid: Pid, setting: Setting) -> u64 {
        if setting.of_ipc() {
            self.spaces_of(pid).ipc.settings.get(setting)
        } else {
            self.settings.get(setting)
        }
    }

    /// The id given last in the PID namespace `viewer`, as `ns_last_pid` says it.
    pub(crate) fn last_id_in(&self, viewer: &ns::PidNs) -> u32 {
        viewer.last().unwrap_or_else(|| self.last_id())
    }

    /// Makes the next id in `viewer` the first free one after `last`.
    pub(crate) fn set_last_id(&mut self, viewer: &ns::PidNs, last: u32) {
        if !viewer.set_last(last) {
            self.next = last + 1;
            self.wrapped = true;
        }
    }

    /// Whether something goes by the number `id`. Nothing does while every id is new.
    fn names(&self, id: u32) -> bool {
        self.wrapped && self.uses(id)
    }

    pub(crate) fn uses(&self, id: u32) -> bool {
        self.tasks.contains_key(&TaskId(id))
            || self
                .processes
                .values()
                .any(|process| process.pid.0 == id || process.pgid.0 == id || process.sid.0 == id)
    }

    /// Adds a single-task child of `parent` in its process group and session, with its cwd,
    /// umask, user, and limits, the given descriptors, signal table, and mask.
    ///
    /// What the child's [`Birth`] says of it is as `clone3` asked; the numbers it asked for
    /// are free.
    pub(crate) fn spawn(&mut self, maker: Pid, child: Child) -> TaskId {
        self.count_load(child.start);
        let birth = child.birth;
        let parent = birth.parent.unwrap_or(maker);
        let from = self.processes.get(&maker).expect("the maker exists");
        let asked = birth.tids.get(from.pid_ns_children.depth()).copied();
        let pid = asked.map_or_else(|| self.allocate(), Pid);
        // The ids to come may run into one that was asked for, so they are looked at from now
        // on, and this one may have been another's before.
        if asked.is_some() {
            self.wrapped = true;
            self.reuses += 1;
        }
        let up = self.processes.get_mut(&parent).expect("the parent exists");
        up.children.push(pid);
        let from = self.processes.get(&maker).expect("the maker exists");
        from.pid_ns_children.admit(pid.0, &birth.tids);
        let at = child.apart.unwrap_or_else(|| Apart {
            place: Rc::clone(&from.place),
            mnt: Rc::clone(&from.mnt),
        });
        let process = Process {
            helps: None,
            generation: self.reuses,
            pid,
            parent,
            pgid: from.pgid,
            sid: from.sid,
            place: if child.shares_place {
                at.place
            } else {
                Rc::new(Place::clone(&at.place))
            },
            mnt: at.mnt,
            pid_ns: Rc::clone(&from.pid_ns_children),
            pid_ns_children: Rc::clone(&from.pid_ns_children),
            cgroup: birth.cgroup.unwrap_or(from.cgroup),
            exit_signal: birth.signal,
            personality: from.personality,
            dumpable: from.dumpable,
            core_filter: from.core_filter,
            dump: None,
            // A child does not inherit it.
            parent_death: None,
            maker: Some(child.maker),
            // Nor this: a child of a subreaper is not one.
            subreaper: false,
            no_huge_pages: from.no_huge_pages,
            resuming: child.image.resume.is_some(),
            joins: child.joins,
            lent: child.lent,
            aio: std::collections::BTreeMap::new(),
            fds: child.fds,
            maps: child.maps,
            watched: crate::file::userfault::Watched::default(),
            barriers: child.barriers,
            cred: match child.cred {
                Some(cred) => cred,
                None if from.pid == Pid::INIT => Cred::USER,
                None => from.cred.clone(),
            },
            limits: from.limits,
            image: child.image,
            exe: child.exe,
            start: child.start,
            children: Vec::new(),
            tasks: vec![TaskId(pid.0)],
            life: Life::Running,
            cgroup_cpu: CpuTime::default(),
            touched: from.touched.filter(|_| child.memory == from.memory),
            touched_cpu: Timespec::default(),
            oom_adj: from.oom_adj,
            frozen: self.cgroups.holds(birth.cgroup.unwrap_or(from.cgroup)),
            report: None,
            actions: child.actions,
            shared: Pending::default(),
            ctty: from.ctty.clone(),
            tty_old_pgrp: None,
            ended_cpu: CpuTime::default(),
            ended_parks: 0,
            ended_io: IoCount::default(),
            auxv: child.auxv,
            memory: child.memory,
            max_resident: child.memory.map_or(0, |(_, resident)| resident),
            children_max_resident: 0,
            locked: 0,
            name: child.name,
            children_cpu: CpuTime::default(),
            timers: timer::Timers::default(),
        };
        if timer::cpu_limit(&process).is_some() {
            self.timed.insert(pid);
        }
        self.processes.insert(pid, process);
        let mut first = Task::new(pid, child.mask, child.ns);
        first.seccomp = child.seccomp;
        first.landlock = child.landlock;
        first.keys = child.keys;
        first.sched = child.sched;
        first.slack = child.slack;
        first.vectors = child.vectors;
        self.tasks.insert(TaskId(pid.0), first);
        self.crowd_grew(pid);
        TaskId(pid.0)
    }

    /// Adds a task to the process `pid` with `mask`; task ids and pids share one number space.
    pub(crate) fn add_task(&mut self, pid: Pid, mask: SigSet, now: Timespec) -> TaskId {
        self.count_load(now);
        let id = TaskId(self.allocate().0);
        if let Some(process) = self.processes.get(&pid) {
            process.pid_ns.admit(id.0, &[]);
        }
        let spaces = self.spaces_of(pid).clone();
        self.tasks.insert(id, Task::new(pid, mask, spaces));
        self.processes
            .get_mut(&pid)
            .expect("the process exists")
            .tasks
            .push(id);
        self.crowd_grew(pid);
        id
    }

    /// Removes a task, keeping its CPU time in its process; returns whether the process has no
    /// task left.
    pub(crate) fn remove_task(&mut self, task: TaskId, now: Timespec) -> bool {
        self.count_load(now);
        let Some(removed) = self.tasks.remove(&task) else {
            return false;
        };
        let process = self
            .get_mut(removed.pid)
            .expect("tasks belong to processes");
        process.ended_cpu = process.ended_cpu.plus(removed.cpu.used(now));
        process.ended_parks += removed.cpu.parks;
        process.ended_io = process.ended_io.plus(removed.io);
        process.tasks.retain(|other| *other != task);
        process.tasks.is_empty()
    }

    pub(crate) fn pid_of(&self, task: TaskId) -> Option<Pid> {
        self.tasks.get(&task).map(|task| task.pid)
    }

    /// Counts a refusal of `number` to process `pid` for `/proc/unsupported`.
    pub(crate) fn note_unsupported(
        &mut self,
        pid: Pid,
        kind: unsupported::Kind,
        number: u64,
        args: [i64; 6],
    ) {
        let comm = self
            .get(pid)
            .map(|process| self.comm(process))
            .unwrap_or_default();
        let args = args.map(i64::cast_unsigned);
        self.unsupported
            .note(pid.as_u32(), &comm, kind, number, args);
    }

    pub(crate) fn task(&self, task: TaskId) -> Option<&Task> {
        self.tasks.get(&task)
    }

    pub(crate) fn task_mut(&mut self, task: TaskId) -> Option<&mut Task> {
        self.tasks.get_mut(&task)
    }

    /// Who `task` is.
    pub(crate) fn cred(&self, task: TaskId) -> Option<&Cred> {
        let entry = self.task(task)?;
        entry
            .cred
            .as_ref()
            .or_else(|| self.get(entry.pid).map(|process| &process.cred))
    }

    /// Who `task`, a live one, is, to be changed for it alone.
    pub(crate) fn cred_mut(&mut self, task: TaskId) -> &mut Cred {
        let pid = self.tasks[&task].pid;
        let process = self.processes.get_mut(&pid).expect("live tasks have one");
        if task != TaskId::main(pid) {
            let entry = self.tasks.get_mut(&task).expect("live tasks exist");
            return entry.cred.get_or_insert_with(|| process.cred.clone());
        }
        // The others stay who they are.
        for other in process.tasks.iter().filter(|other| **other != task) {
            if let Some(entry) = self.tasks.get_mut(other) {
                entry.cred.get_or_insert_with(|| process.cred.clone());
            }
        }
        &mut process.cred
    }

    pub(crate) fn get(&self, pid: Pid) -> Option<&Process> {
        self.processes.get(&pid)
    }

    pub(crate) fn get_mut(&mut self, pid: Pid) -> Option<&mut Process> {
        self.processes.get_mut(&pid)
    }

    /// A process that has not exited.
    /// The threads of `process` that have not said that they end.
    pub(crate) fn staying(&self, process: &Process) -> Vec<TaskId> {
        let tasks = process.tasks.iter().copied();
        tasks
            .filter(|task| self.task(*task).is_some_and(|task| !task.leaving))
            .collect()
    }

    pub(crate) fn live(&self, pid: Pid) -> Option<&Process> {
        self.get(pid).filter(|process| !process.is_zombie())
    }

    /// Drops a reaped zombie from the table and from its parent's children.
    pub(crate) fn remove(&mut self, pid: Pid) -> Option<Process> {
        let process = self.processes.remove(&pid)?;
        self.timed.remove(&pid);
        if process.runs_a_program() {
            self.gone_cpu = self.gone_cpu.plus(process.ended_cpu);
        }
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

    pub(crate) fn task_ids(&self) -> Vec<TaskId> {
        self.tasks.keys().copied().collect()
    }

    /// The namespaces of the process `pid`: those its first thread is in. A process with no
    /// thread, as the init of the kernel, is in the ones there are from boot.
    pub(crate) fn spaces_of(&self, pid: Pid) -> &ns::Spaces {
        self.get(pid)
            .and_then(|process| process.tasks.first())
            .and_then(|task| self.task(*task))
            .map_or(&self.spaces, |task| &task.ns)
    }

    /// Where a thread of a process is: the first when none is named, which is where the
    /// process is said to be.
    fn apart_of(&self, process: &Process, thread: Option<TaskId>) -> Option<&Apart> {
        let thread = thread.or_else(|| process.tasks.first().copied())?;
        self.task(thread)?.apart.as_ref()
    }

    pub(crate) fn place_of<'a>(
        &'a self,
        process: &'a Process,
        thread: Option<TaskId>,
    ) -> &'a Rc<Place> {
        let apart = self.apart_of(process, thread);
        apart.map_or(&process.place, |apart| &apart.place)
    }

    pub(crate) fn mnt_of<'a>(
        &'a self,
        process: &'a Process,
        thread: Option<TaskId>,
    ) -> &'a Rc<ns::MntNs> {
        let apart = self.apart_of(process, thread);
        apart.map_or(&process.mnt, |apart| &apart.mnt)
    }

    /// The places of everything in the mount namespace `mnt`; one that is shared comes as
    /// often as it is.
    pub(crate) fn places_in<'a>(
        &'a self,
        mnt: &'a Rc<ns::MntNs>,
    ) -> impl Iterator<Item = &'a Place> {
        let processes = self
            .processes()
            .map(|process| (&process.place, &process.mnt));
        let apart = self.tasks.values().filter_map(|task| task.apart.as_ref());
        processes
            .chain(apart.map(|apart| (&apart.place, &apart.mnt)))
            .filter(move |(_, inside)| Rc::ptr_eq(inside, mnt))
            .map(|(place, _)| &**place)
    }

    /// The namespace of `kind` with the inode number `ino` that a thread is in.
    pub(crate) fn ns_by_ino(&self, kind: NsKind, ino: u64) -> Option<NsFile> {
        let spaces =
            || std::iter::once(&self.spaces).chain(self.tasks.values().map(|task| &task.ns));
        let all = || self.processes.values();
        match kind.of() {
            NsKind::Uts => spaces()
                .find(|ns| ns.uts.ino == ino)
                .map(|ns| NsFile::Uts(Rc::clone(&ns.uts))),
            NsKind::Ipc => spaces()
                .find(|ns| ns.ipc.ino == ino)
                .map(|ns| NsFile::Ipc(Rc::clone(&ns.ipc))),
            NsKind::Net => spaces()
                .find(|ns| ns.net.ino == ino)
                .map(|ns| NsFile::Net(Rc::clone(&ns.net))),
            NsKind::Cgroup => spaces()
                .find(|ns| ns.cgroup.ino == ino)
                .map(|ns| NsFile::Cgroup(Rc::clone(&ns.cgroup))),
            NsKind::Time | NsKind::TimeForChildren => spaces()
                .flat_map(|ns| [&ns.time, &ns.time_children])
                .find(|ns| ns.ino == ino)
                .map(|ns| NsFile::Time(Rc::clone(ns))),
            NsKind::Mnt => all()
                .map(|process| &process.mnt)
                .chain(
                    self.tasks
                        .values()
                        .filter_map(|task| task.apart.as_ref().map(|apart| &apart.mnt)),
                )
                .find(|mnt| mnt.ino == ino)
                .map(|mnt| NsFile::Mnt(Rc::clone(mnt))),
            NsKind::Pid | NsKind::PidForChildren => all()
                .flat_map(|process| [&process.pid_ns, &process.pid_ns_children])
                .find(|ns| ns.ino == ino)
                .map(|ns| NsFile::Pid(Rc::clone(ns))),
            NsKind::User => all()
                .map(|process| &process.cred.user_ns)
                .find(|ns| ns.ino() == ino)
                .map(|ns| NsFile::User(ns.clone())),
        }
    }

    /// The number of a namespace that the user `maker` makes, whose liveness `watch` tells
    /// once it is made.
    ///
    /// # Errors
    /// `ENOSPC` when the user has as many of the kind as `/proc/sys/user` allows.
    pub(crate) fn number_ns(&mut self, kind: NsKind, cred: &Cred) -> Result<u64, Errno> {
        self.ns_made.retain(|(_, _, made)| made.strong_count() > 0);
        let same = self.ns_made.iter().filter(|(of, ..)| *of == kind);
        let held: Vec<(Charge, usize)> = same.map(|(_, by, _)| (by.clone(), 1)).collect();
        if !Charge::of(cred).has_room(Setting::most_of(kind), &self.settings, &held) {
            return Err(Errno::ENOSPC);
        }
        self.next_ns += 1;
        Ok(self.next_ns - 1)
    }

    /// Counts a namespace [`Self::number_ns`] numbered for as long as it is there.
    pub(crate) fn count_ns<T: 'static>(&mut self, kind: NsKind, maker: &Cred, made: &Rc<T>) {
        let watch = Rc::downgrade(made);
        self.ns_made.push((kind, Charge::of(maker), watch));
    }

    /// A new, empty IPC namespace.
    pub(crate) fn new_ipc(&mut self, cred: &Cred) -> Result<Rc<ns::IpcNs>, Errno> {
        let made = Rc::new(ns::IpcNs {
            ino: self.number_ns(NsKind::Ipc, cred)?,
            owner: cred.user_ns.clone(),
            settings: Settings::default(),
        });
        self.count_ns(NsKind::Ipc, cred, &made);
        self.ipc_made.push((made.ino, Rc::downgrade(&made)));
        Ok(made)
    }

    /// A new user namespace under that of `cred`, made by its user.
    pub(crate) fn new_user(&mut self, cred: &Cred) -> Result<UserNsRef, Errno> {
        let ino = self.number_ns(NsKind::User, cred)?;
        let made = cred.user_ns.child(ino, cred.uid, cred.gid)?;
        self.ns_made
            .push((NsKind::User, Charge::of(cred), made.downgrade()));
        Ok(made)
    }

    /// A new network namespace, with a loopback that is down. `near` is any other.
    pub(crate) fn new_net(&mut self, cred: &Cred, near: &NetNs) -> Result<Rc<NetNs>, Errno> {
        let ino = self.number_ns(NsKind::Net, cred)?;
        let made = NetNs::made(ino, cred.user_ns.clone(), near.rooms.clone());
        self.count_ns(NsKind::Net, cred, &made);
        Ok(made)
    }

    /// A new cgroup namespace, in which the group `root` is the root of the tree.
    pub(crate) fn new_cgroup_ns(
        &mut self,
        cred: &Cred,
        root: u32,
    ) -> Result<Rc<ns::CgroupNs>, Errno> {
        let made = Rc::new(ns::CgroupNs {
            ino: self.number_ns(NsKind::Cgroup, cred)?,
            owner: cred.user_ns.clone(),
            root,
        });
        self.count_ns(NsKind::Cgroup, cred, &made);
        Ok(made)
    }

    /// A new time namespace, whose clocks are those of `from` until they are set.
    pub(crate) fn new_time(
        &mut self,
        cred: &Cred,
        from: &ns::TimeNs,
    ) -> Result<Rc<ns::TimeNs>, Errno> {
        let made = Rc::new(ns::TimeNs {
            ino: self.number_ns(NsKind::Time, cred)?,
            owner: cred.user_ns.clone(),
            monotonic: from.monotonic.clone(),
            boottime: from.boottime.clone(),
            entered: std::cell::Cell::new(false),
        });
        self.count_ns(NsKind::Time, cred, &made);
        Ok(made)
    }

    /// The IPC namespaces that ended since this was last asked: no thread is in them and no
    /// file is open on them.
    pub(crate) fn ended_ipc(&mut self) -> Vec<u64> {
        if self.ipc_made.is_empty() {
            return Vec::new();
        }
        let ended = self
            .ipc_made
            .iter()
            .filter(|(_, made)| made.strong_count() == 0)
            .map(|(ino, _)| *ino)
            .collect();
        self.ipc_made.retain(|(_, made)| made.strong_count() > 0);
        ended
    }

    /// A new PID namespace under `parent`, that belongs to the user namespace of `cred`.
    pub(crate) fn new_pid_ns(
        &mut self,
        cred: &Cred,
        parent: &Rc<ns::PidNs>,
    ) -> Result<Rc<ns::PidNs>, Errno> {
        if parent.depth() >= ns::PID_DEPTH {
            return Err(Errno::ENOSPC);
        }
        let ino = self.number_ns(NsKind::Pid, cred)?;
        let made = ns::PidNs::made(ino, Some(Rc::clone(parent)), cred.user_ns.clone());
        self.count_ns(NsKind::Pid, cred, &made);
        Ok(made)
    }

    /// The processes of the PID namespace `ns` and of the namespaces under it that have not
    /// ended, but for `init`.
    pub(crate) fn in_pid_ns(&self, ns: &ns::PidNs, init: Pid) -> Vec<Pid> {
        self.processes
            .values()
            .filter(|process| process.pid != init && !process.is_zombie())
            .filter(|process| ns.holds(&process.pid_ns))
            .map(|process| process.pid)
            .collect()
    }

    /// A new mount namespace, whose root `root` will be set to; its number is the one the
    /// mounts copied for it are made under.
    pub(crate) fn new_mnt(&mut self, cred: &Cred, root: Vnode) -> Result<Rc<ns::MntNs>, Errno> {
        let made = Rc::new(ns::MntNs {
            ino: self.number_ns(NsKind::Mnt, cred)?,
            owner: cred.user_ns.clone(),
            root: std::cell::Cell::new(root),
        });
        self.count_ns(NsKind::Mnt, cred, &made);
        self.mnt_made.push((made.ino, Rc::downgrade(&made)));
        Ok(made)
    }

    /// The mount namespaces that ended since this was last asked.
    pub(crate) fn ended_mnt(&mut self) -> Vec<u64> {
        if self.mnt_made.is_empty() {
            return Vec::new();
        }
        let ended = self
            .mnt_made
            .iter()
            .filter(|(_, made)| made.strong_count() == 0)
            .map(|(ino, _)| *ino)
            .collect();
        self.mnt_made.retain(|(_, made)| made.strong_count() > 0);
        ended
    }

    /// A new UTS namespace with the names of `from`.
    pub(crate) fn new_uts(&mut self, cred: &Cred, from: &ns::Uts) -> Result<Rc<ns::Uts>, Errno> {
        let ino = self.number_ns(NsKind::Uts, cred)?;
        let made = from.copy(ino, cred.user_ns.clone());
        self.count_ns(NsKind::Uts, cred, &made);
        Ok(made)
    }

    /// The pid or task id allocated last.
    pub(crate) fn last_id(&self) -> u32 {
        self.next - 1
    }

    /// The Landlock layers of the process `pid`: those of its first thread that is there.
    pub(crate) fn domain(&self, pid: Pid) -> Option<&landlock::Domain> {
        let first = *self.get(pid)?.tasks.first()?;
        Some(&self.task(first)?.landlock)
    }

    /// How many threads run a program now: not parked, of a process that is neither stopped
    /// nor ended.
    pub(crate) fn running(&self) -> usize {
        self.tasks
            .values()
            .filter(|task| !task.cpu.is_parked())
            .filter_map(|task| self.get(task.pid))
            .filter(|process| process.life == Life::Running && !process.frozen)
            .filter(|process| process.runs_a_program())
            .count()
    }

    /// Counts the running threads into the load averages when five seconds have gone by.
    /// Called before a thread's state changes, so the count is that of the time gone by.
    pub(crate) fn count_load(&mut self, now: Timespec) {
        if self.load.is_due(now) {
            let running = self.running();
            self.load.fold(now, running);
        }
    }

    /// The load averages over one, five and fifteen minutes.
    pub(crate) fn load(&self, now: Timespec) -> [f64; 3] {
        self.load.averages(now, self.running())
    }

    /// The CPU time programs have used since boot.
    pub(crate) fn busy(&self, now: Timespec) -> CpuTime {
        self.processes
            .values()
            .filter(|process| process.runs_a_program())
            .fold(self.gone_cpu, |sum, process| {
                sum.plus(self.cpu_time(process, now))
            })
    }

    /// The bytes the runners of live processes hold for their programs, as they told.
    pub(crate) fn resident(&self) -> u64 {
        self.processes
            .values()
            .filter(|process| !process.is_zombie())
            .filter_map(|process| process.memory)
            .map(|(_, resident)| resident)
            .sum()
    }

    /// The name of a thread: its own, or that of its process's image; at most 15 bytes.
    pub(crate) fn comm_of(&self, task: TaskId) -> Vec<u8> {
        let Some(entry) = self.task(task) else {
            return Vec::new();
        };
        entry
            .comm
            .clone()
            .or_else(|| self.get(entry.pid).map(Process::comm))
            .unwrap_or_default()
    }

    /// The name of a process: that of its first thread.
    pub(crate) fn comm(&self, process: &Process) -> Vec<u8> {
        process
            .tasks
            .first()
            .and_then(|task| self.task(*task))
            .and_then(|task| task.comm.clone())
            .unwrap_or_else(|| process.comm())
    }

    /// The processes in the group `id` itself that have not ended.
    fn in_cgroup(&self, id: u32) -> impl Iterator<Item = &Process> {
        self.processes
            .values()
            .filter(move |process| process.cgroup == id && !process.is_zombie())
    }

    /// The pids of the group `id` and of the groups below it.
    pub(crate) fn pids_under_cgroup(&self, id: u32) -> Vec<Pid> {
        self.under_cgroup(id).map(|process| process.pid).collect()
    }

    /// The processes of the group `id` and of the groups below it.
    fn under_cgroup(&self, id: u32) -> impl Iterator<Item = &Process> {
        self.processes.values().filter(move |process| {
            !process.is_zombie() && self.cgroups.is_within(process.cgroup, id)
        })
    }

    /// Whether a process is in the group `id` itself: such a group is not removed.
    pub(crate) fn cgroup_has_processes(&self, id: u32) -> bool {
        self.in_cgroup(id).next().is_some()
    }

    /// The pids of the group, or the ids of its threads, one a line: `cgroup.procs` and
    /// `cgroup.threads`.
    pub(crate) fn cgroup_ids(&self, id: u32, threads: bool, viewer: &ns::PidNs) -> String {
        let mut out = String::new();
        for process in self.in_cgroup(id) {
            let ids: Vec<u32> = if threads {
                process.tasks.iter().map(|task| task.0).collect()
            } else {
                vec![process.pid.0]
            };
            // By the numbers of the reader; what it does not see is left out.
            for id in ids
                .into_iter()
                .map(|id| viewer.number(id))
                .filter(|id| *id != 0)
            {
                out.push_str(&format!("{id}\n"));
            }
        }
        out
    }

    /// The tasks of the group and the groups below it: `pids.current`.
    pub(crate) fn cgroup_tasks(&self, id: u32) -> u64 {
        self.under_cgroup(id)
            .map(|process| process.tasks.len().max(1) as u64)
            .sum()
    }

    /// The bytes in use by the programs of the group and the groups below it, as their
    /// runners told.
    pub(crate) fn cgroup_memory(&self, id: u32) -> u64 {
        self.under_cgroup(id).map(Process::in_use).sum()
    }

    /// The CPU time of the group and the groups below it: of what is there, for as long as it
    /// has been, and of what was.
    pub(crate) fn cgroup_cpu(&self, id: u32, now: Timespec) -> CpuTime {
        let gone = self.cgroups.gone(id);
        let programs = self.under_cgroup(id).filter(|it| it.runs_a_program());
        programs.fold(gone, |sum, process| {
            sum.plus(self.cpu_time(process, now).since(process.cgroup_cpu))
        })
    }

    /// Leaves the CPU time `pid` used in its group with the group, as it ends or goes to another.
    pub(crate) fn leave_cpu(&mut self, pid: Pid, now: Timespec) {
        let Some(process) = self.get(pid) else {
            return;
        };
        let used = self.cpu_time(process, now);
        let here = if process.runs_a_program() {
            used.since(process.cgroup_cpu)
        } else {
            CpuTime::default()
        };
        let group = process.cgroup;
        if let Some(group) = self.cgroups.get_mut(group) {
            group.cpu_gone = group.cpu_gone.plus(here);
        }
        self.get_mut(pid).expect("it was there").cgroup_cpu = used;
    }

    /// The threads of the group and the groups below it that run.
    pub(crate) fn cgroup_running(&self, id: u32) -> usize {
        let tasks = self
            .under_cgroup(id)
            .filter(|process| process.runs_a_program())
            .flat_map(|process| &process.tasks);
        tasks
            .filter(|task| self.task(**task).is_some_and(|task| !task.cpu.is_parked()))
            .count()
    }

    /// Remembers how many tasks the groups `pid` is in have, if they never had as many.
    pub(crate) fn crowd_grew(&mut self, pid: Pid) {
        let Some(group) = self.get(pid).map(|process| process.cgroup) else {
            return;
        };
        for id in self.cgroups.up_from(group) {
            if id == cgroup::ROOT {
                continue;
            }
            let tasks = self.cgroup_tasks(id);
            if let Some(group) = self.cgroups.get_mut(id) {
                group.pids_peak = group.pids_peak.max(tasks);
            }
        }
    }

    /// Whether the group `id` is a "domain threaded" one, as [`cgroup::Cgroups::is_shared`] says.
    pub(crate) fn shares_with_processes(&self, id: u32) -> bool {
        self.cgroups.is_shared(id, self.cgroup_has_processes(id))
    }

    /// Whether the group `id` takes no process as it is in a "domain threaded" one.
    pub(crate) fn is_invalid_group(&self, id: u32) -> bool {
        let above = self.cgroups.up_from(id).into_iter().skip(1);
        above.into_iter().any(|up| self.shares_with_processes(up))
    }

    /// Whether processes are in the groups directly in `id`, or below them.
    pub(crate) fn busy_below(&self, id: u32) -> bool {
        self.under_cgroup(id).any(|process| process.cgroup != id)
    }

    /// The group at or above that of `pid` that has no room for one more task, by its
    /// `pids.max`.
    pub(crate) fn full_cgroup(&self, pid: Pid) -> Option<u32> {
        self.full_group(self.get(pid)?.cgroup)
    }

    /// The group at or above `group` that has no room for one more task.
    pub(crate) fn full_group(&self, group: u32) -> Option<u32> {
        self.cgroups.up_from(group).into_iter().find(|id| {
            let limit = self.cgroups.get(*id).and_then(|group| group.pids_max);
            limit.is_some_and(|limit| self.cgroup_tasks(*id) >= limit)
        })
    }

    /// CPU time of every thread of `process`, the ended ones included.
    pub(crate) fn cpu_time(&self, process: &Process, now: Timespec) -> CpuTime {
        process
            .tasks
            .iter()
            .filter_map(|task| self.task(*task))
            .fold(process.ended_cpu, |sum, task| sum.plus(task.cpu.used(now)))
    }
}

/// What `clone3` may say of the process it makes, and `fork` does not.
#[derive(Debug, Clone)]
pub(crate) struct Birth {
    /// The signal its parent is sent when it ends; `None` for nothing.
    pub(crate) signal: Option<Signal>,
    /// Its parent, when that is not who makes it.
    pub(crate) parent: Option<Pid>,
    /// Its control group, when that is not the one of who makes it.
    pub(crate) cgroup: Option<u32>,
    /// The numbers it gets in its PID namespace and the ones above it, as far as there are.
    pub(crate) tids: Vec<u32>,
}

impl Default for Birth {
    fn default() -> Self {
        Self {
            signal: Some(Signal::CHLD),
            parent: None,
            cgroup: None,
            tids: Vec::new(),
        }
    }
}

/// What a new child starts with besides what it inherits from its parent.
#[derive(Debug)]
pub(crate) struct Child {
    /// The thread that makes it.
    pub(crate) maker: TaskId,
    pub(crate) image: ProcessImage,
    /// The file of it, which whoever makes the child holds for it.
    pub(crate) exe: Option<Vnode>,
    pub(crate) birth: Birth,
    /// The namespaces it starts in, from those of the thread that starts it.
    pub(crate) ns: ns::Spaces,
    pub(crate) fds: FdTable,
    /// The files its program has mapped, as its parent's has.
    pub(crate) maps: mappings::Mappings,
    /// The barriers its program is registered for, as its parent's is.
    pub(crate) barriers: u32,
    /// The table it is to share once it runs, in place of `fds`.
    pub(crate) joins: Option<FdTable>,
    /// Its parent waits for it (`CLONE_VFORK`).
    pub(crate) lent: Option<crate::syscall::vfork::Lent>,
    /// Whether it has the root, the working directory and the umask of its parent, and not
    /// copies of them: whoever makes the child holds the directories of a copy for it.
    pub(crate) shares_place: bool,
    /// Where the thread that starts it is, when that is not where its process is.
    pub(crate) apart: Option<Apart>,
    pub(crate) actions: Actions,
    pub(crate) mask: SigSet,
    pub(crate) start: Timespec,
    /// The user it runs as, when that is not its parent's.
    pub(crate) cred: Option<Cred>,
    /// The seccomp mode and filters of the thread that starts it.
    pub(crate) seccomp: seccomp::Seccomp,
    /// The Landlock domain of the thread that starts it.
    pub(crate) landlock: landlock::Domain,
    /// The session keyring of the thread that starts it.
    pub(crate) keys: keys::Rings,
    /// How it is scheduled, from the thread that starts it.
    pub(crate) sched: crate::syscall::sched::Sched,
    /// Its timer slack, likewise.
    pub(crate) slack: Slack,
    /// Whether it may use vector instructions, likewise.
    pub(crate) vectors: VectorControl,
    /// The auxiliary vector of the image: its parent's for a fork, none for a new image.
    pub(crate) auxv: Rc<[u8]>,
    /// What its runner has mapped: its parent's for a fork.
    pub(crate) memory: Option<(u64, u64)>,
    /// The name of the process: its parent's for a fork.
    pub(crate) name: Option<Vec<u8>>,
}

#[cfg(test)]
mod tests {
    use super::VectorControl;
    use crate::abi::Errno;

    /// As Linux 6.18 has it in `riscv_v_vstate_ctrl_set_current` and `start_thread`.
    #[test]
    fn vectors_are_allowed_to_a_thread_and_to_the_programs_it_runs() {
        let on = VectorControl::default();
        assert_eq!((on.raw(), on.of_next().raw()), (2, 2));
        assert_eq!(on.set(1).err(), Some(Errno::EPERM), "what it has it keeps");
        for wrong in [3, 3 << 2, 1 << 5, -1, 1 << 40] {
            assert_eq!(on.set(wrong).err(), Some(Errno::EINVAL), "{wrong}");
        }
        // Off for the next program only, and for all after it.
        let next = on.set(1 << 2).expect("allowed");
        assert_eq!((next.raw(), next.of_next().raw()), (6, 1));
        assert_eq!(next.of_next().of_next().raw(), 2);
        let all = on.set(1 << 4 | 1 << 2).expect("allowed").of_next();
        assert_eq!((all.raw(), all.of_next().raw()), (21, 21));
        // A program that was started without them can have them.
        assert_eq!(all.set(2).expect("allowed").raw(), 2);
    }
}
