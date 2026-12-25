//! `/proc`: nodes synthesized from the process table and host facts on every lookup.

use std::fmt::Write;

use super::{Attr, DevNumber, DirEntry, FileType, Link, PTS_MAJOR, Vfs, Walker};
use crate::abi::{Errno, Timespec, rlimit, statfs};
use crate::identity;
use crate::task::signal::{Handler, NSIG, SigSet, Signal};
use crate::task::{Cred, Life, Pid, Process, Task};

/// A node under `/proc`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum ProcNode {
    Root,
    /// `/proc/self`, a symlink to the caller's pid.
    SelfLink,
    /// `/proc/mounts`, a symlink to `self/mounts`.
    MountsLink,
    Info(ProcInfo),
    Pid(Pid, PidNode),
}

/// A system-wide file directly under `/proc`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum ProcInfo {
    Cpuinfo,
    Loadavg,
    Meminfo,
    Stat,
    Uptime,
    Version,
}

/// A node under `/proc/<pid>`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum PidNode {
    Dir,
    Cmdline,
    Cwd,
    Environ,
    Exe,
    Fds,
    Fd(u32),
    Mounts,
    Stat,
    Status,
}

const INFOS: [(&[u8], ProcInfo); 6] = [
    (b"cpuinfo", ProcInfo::Cpuinfo),
    (b"loadavg", ProcInfo::Loadavg),
    (b"meminfo", ProcInfo::Meminfo),
    (b"stat", ProcInfo::Stat),
    (b"uptime", ProcInfo::Uptime),
    (b"version", ProcInfo::Version),
];

const PID_ENTRIES: [(&[u8], PidNode); 8] = [
    (b"cmdline", PidNode::Cmdline),
    (b"cwd", PidNode::Cwd),
    (b"environ", PidNode::Environ),
    (b"exe", PidNode::Exe),
    (b"fd", PidNode::Fds),
    (b"mounts", PidNode::Mounts),
    (b"stat", PidNode::Stat),
    (b"status", PidNode::Status),
];

/// Linux `USER_HZ`: the tick rate `/proc` reports times in.
const USER_HZ: i64 = 100;

/// The kernel cannot see how much memory a runner uses, so every live process reports this
/// footprint, in KiB: enough for `ps` and `top` to show a user process rather than a kernel
/// thread.
const NOMINAL_VM_KB: u64 = 65_536;
const NOMINAL_RSS_KB: u64 = 16_384;
const PAGE_KB: u64 = 4;

/// Capabilities 0 to 40, every one Linux 6.12 defines.
const ALL_CAPS: u64 = (1 << 41) - 1;

/// Mount flags `/proc/mounts` spells out after `rw`, in Linux `show_mnt_opts` order.
const MOUNT_OPTIONS: [(i64, &str); 4] = [
    (statfs::ST_NOSUID, "nosuid"),
    (statfs::ST_NODEV, "nodev"),
    (statfs::ST_NOEXEC, "noexec"),
    (statfs::ST_RELATIME, "relatime"),
];

/// Host facts `/proc` files and `sysinfo` report.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SystemInfo {
    pub(crate) cpus: u32,
    pub(crate) memory: u64,
    /// Bytes held by files in memory-backed filesystems.
    pub(crate) used: u64,
    /// Monotonic time now, which starts at boot.
    pub(crate) uptime: Timespec,
    pub(crate) processes: usize,
}

impl ProcNode {
    pub(crate) fn parent(self) -> Self {
        match self {
            Self::Root
            | Self::SelfLink
            | Self::MountsLink
            | Self::Info(_)
            | Self::Pid(_, PidNode::Dir) => Self::Root,
            Self::Pid(pid, PidNode::Fd(_)) => Self::Pid(pid, PidNode::Fds),
            Self::Pid(pid, _) => Self::Pid(pid, PidNode::Dir),
        }
    }

    pub(crate) fn name(self) -> Vec<u8> {
        match self {
            Self::Root => Vec::new(),
            Self::SelfLink => b"self".to_vec(),
            Self::MountsLink => b"mounts".to_vec(),
            Self::Info(info) => INFOS
                .iter()
                .find(|(_, known)| *known == info)
                .map(|(name, _)| name.to_vec())
                .expect("every info file is listed"),
            Self::Pid(pid, PidNode::Dir) => pid.as_u32().to_string().into_bytes(),
            Self::Pid(_, PidNode::Fd(fd)) => fd.to_string().into_bytes(),
            Self::Pid(_, node) => PID_ENTRIES
                .iter()
                .find(|(_, known)| *known == node)
                .map(|(name, _)| name.to_vec())
                .expect("every pid entry is listed"),
        }
    }

    fn kind(self) -> FileType {
        match self {
            Self::Root | Self::Pid(_, PidNode::Dir | PidNode::Fds) => FileType::Directory,
            Self::SelfLink
            | Self::MountsLink
            | Self::Pid(_, PidNode::Cwd | PidNode::Exe | PidNode::Fd(_)) => FileType::Symlink,
            Self::Info(_)
            | Self::Pid(
                _,
                PidNode::Cmdline
                | PidNode::Environ
                | PidNode::Mounts
                | PidNode::Stat
                | PidNode::Status,
            ) => FileType::Regular,
        }
    }

    fn ino(self) -> u64 {
        match self {
            Self::Root => 1,
            Self::SelfLink => 2,
            Self::MountsLink => 3,
            Self::Info(info) => 4 + info as u64,
            Self::Pid(pid, node) => {
                let tag = match node {
                    PidNode::Fd(fd) => 0x8000_0000 | u64::from(fd),
                    other => 1 + other.ordinal(),
                };
                (u64::from(pid.as_u32()) << 32) | tag
            }
        }
    }
}

impl PidNode {
    fn ordinal(self) -> u64 {
        match self {
            Self::Dir => 0,
            Self::Cmdline => 1,
            Self::Cwd => 2,
            Self::Exe => 3,
            Self::Fds => 4,
            Self::Fd(_) => 5,
            Self::Stat => 6,
            Self::Environ => 7,
            Self::Mounts => 8,
            Self::Status => 9,
        }
    }
}

fn parse_number(name: &[u8]) -> Option<u32> {
    if name.is_empty() || name.len() > 10 || !name.iter().all(u8::is_ascii_digit) {
        return None;
    }
    std::str::from_utf8(name).ok()?.parse().ok()
}

impl Walker<'_> {
    fn process(&self, pid: Pid) -> Option<&Process> {
        self.tasks.get(pid)
    }

    pub(super) fn proc_attr(&self, node: ProcNode) -> Attr {
        let owner = match node {
            ProcNode::Pid(pid, _) => self.process(pid).map_or(Cred::ROOT, |process| process.cred),
            ProcNode::Root | ProcNode::SelfLink | ProcNode::MountsLink | ProcNode::Info(_) => {
                Cred::ROOT
            }
        };
        let kind = node.kind();
        let perm = match node {
            ProcNode::Root | ProcNode::Pid(_, PidNode::Dir) => 0o555,
            ProcNode::SelfLink
            | ProcNode::MountsLink
            | ProcNode::Pid(_, PidNode::Cwd | PidNode::Exe) => 0o777,
            ProcNode::Pid(_, PidNode::Environ) => 0o400,
            ProcNode::Info(_)
            | ProcNode::Pid(
                _,
                PidNode::Cmdline | PidNode::Mounts | PidNode::Stat | PidNode::Status,
            ) => 0o444,
            ProcNode::Pid(_, PidNode::Fds) => 0o500,
            ProcNode::Pid(pid, PidNode::Fd(fd)) => self.fd_link_perm(pid, fd),
        };
        let boot = self.vfs.boot;
        Attr {
            kind,
            perm,
            uid: owner.uid,
            gid: owner.gid,
            nlink: if kind == FileType::Directory { 2 } else { 1 },
            size: 0,
            blocks: 0,
            blksize: 1024,
            rdev: DevNumber::NONE,
            ino: node.ino(),
            mount: self.vfs.proc_mount(),
            atime: boot,
            mtime: boot,
            ctime: boot,
            btime: boot,
        }
    }

    /// `r-x` for a readable descriptor and `-wx` for a writable one, as Linux shows fd links.
    fn fd_link_perm(&self, pid: Pid, fd: u32) -> u32 {
        let Some(entry) = self
            .process(pid)
            .and_then(|process| process.fds.get(crate::abi::Fd::new(fd)).ok())
        else {
            return 0;
        };
        let access = entry.file.access();
        let mut perm = 0;
        if access.readable() {
            perm |= 0o500;
        }
        if access.writable() {
            perm |= 0o300;
        }
        perm
    }

    pub(super) fn proc_entry(&self, node: ProcNode, name: &[u8]) -> Option<ProcNode> {
        match node {
            ProcNode::Root => {
                if name == b"self" {
                    return Some(ProcNode::SelfLink);
                }
                if name == b"mounts" {
                    return Some(ProcNode::MountsLink);
                }
                if let Some((_, info)) = INFOS.iter().find(|(known, _)| *known == name) {
                    return Some(ProcNode::Info(*info));
                }
                let pid = Pid::new(parse_number(name)?);
                self.process(pid)?;
                Some(ProcNode::Pid(pid, PidNode::Dir))
            }
            ProcNode::Pid(pid, PidNode::Dir) => {
                self.process(pid)?;
                PID_ENTRIES
                    .iter()
                    .find(|(known, _)| *known == name)
                    .map(|(_, entry)| ProcNode::Pid(pid, *entry))
            }
            ProcNode::Pid(pid, PidNode::Fds) => {
                let fd = parse_number(name)?;
                self.process(pid)?.fds.get(crate::abi::Fd::new(fd)).ok()?;
                Some(ProcNode::Pid(pid, PidNode::Fd(fd)))
            }
            ProcNode::SelfLink | ProcNode::MountsLink | ProcNode::Info(_) | ProcNode::Pid(_, _) => {
                None
            }
        }
    }

    pub(super) fn proc_list(&self, node: ProcNode) -> Vec<DirEntry> {
        let entry = |node: ProcNode| DirEntry {
            name: node.name(),
            ino: node.ino(),
            kind: node.kind(),
        };
        match node {
            ProcNode::Root => [ProcNode::SelfLink, ProcNode::MountsLink]
                .into_iter()
                .chain(INFOS.iter().map(|(_, info)| ProcNode::Info(*info)))
                .chain(
                    self.tasks
                        .processes()
                        .map(|process| ProcNode::Pid(process.pid, PidNode::Dir)),
                )
                .map(entry)
                .collect(),
            ProcNode::Pid(pid, PidNode::Dir) => PID_ENTRIES
                .iter()
                .map(|(_, node)| entry(ProcNode::Pid(pid, *node)))
                .collect(),
            ProcNode::Pid(pid, PidNode::Fds) => {
                self.process(pid).map_or_else(Vec::new, |process| {
                    process
                        .fds
                        .iter()
                        .map(|(fd, _)| entry(ProcNode::Pid(pid, PidNode::Fd(fd.as_u32()))))
                        .collect()
                })
            }
            ProcNode::SelfLink | ProcNode::MountsLink | ProcNode::Info(_) | ProcNode::Pid(_, _) => {
                Vec::new()
            }
        }
    }

    pub(super) fn proc_link(&self, node: ProcNode) -> Option<Result<Link, Errno>> {
        let ProcNode::Pid(pid, entry) = node else {
            return match node {
                ProcNode::SelfLink => {
                    Some(Ok(Link::Path(self.pid.as_u32().to_string().into_bytes())))
                }
                ProcNode::MountsLink => Some(Ok(Link::Path(b"self/mounts".to_vec()))),
                ProcNode::Root | ProcNode::Info(_) | ProcNode::Pid(_, _) => None,
            };
        };
        let process = self.process(pid);
        let link = match entry {
            PidNode::Cwd => process
                .filter(|process| !process.is_zombie())
                .map(|process| Link::Jump(process.cwd)),
            PidNode::Exe => process
                .filter(|process| !process.is_zombie() && !process.image.path.is_empty())
                .map(|process| Link::Path(process.image.path.clone())),
            PidNode::Fd(fd) => process
                .and_then(|process| process.fds.get(crate::abi::Fd::new(fd)).ok())
                .map(|entry| Link::Jump(entry.file.kind.vnode())),
            PidNode::Dir
            | PidNode::Cmdline
            | PidNode::Environ
            | PidNode::Fds
            | PidNode::Mounts
            | PidNode::Stat
            | PidNode::Status => return None,
        };
        Some(link.ok_or(Errno::ENOENT))
    }

    /// The bytes a `/proc` regular file holds right now.
    pub(crate) fn proc_content(&self, node: ProcNode, info: &SystemInfo) -> Vec<u8> {
        match node {
            ProcNode::Info(ProcInfo::Cpuinfo) => cpuinfo(info),
            ProcNode::Info(ProcInfo::Loadavg) => self.loadavg(),
            ProcNode::Info(ProcInfo::Meminfo) => meminfo(info),
            ProcNode::Info(ProcInfo::Stat) => stat(self.vfs.boot, info),
            ProcNode::Info(ProcInfo::Uptime) => uptime(info),
            ProcNode::Info(ProcInfo::Version) => format!(
                "Linux version {} ({}@{}) {}\n",
                identity::RELEASE,
                identity::NODENAME,
                identity::NODENAME,
                identity::VERSION
            )
            .into_bytes(),
            ProcNode::Pid(_, PidNode::Mounts) => self.mounts(),
            ProcNode::Pid(pid, node) => self.process(pid).map_or_else(Vec::new, |process| {
                let strings = |strings: &[Vec<u8>]| -> Vec<u8> {
                    strings
                        .iter()
                        .flat_map(|string| string.iter().copied().chain([0]))
                        .collect()
                };
                match node {
                    PidNode::Cmdline => strings(&process.image.argv),
                    PidNode::Environ if process.is_zombie() => Vec::new(),
                    PidNode::Environ => strings(&process.image.envp),
                    PidNode::Stat => self.facts(process, info).stat().into_bytes(),
                    PidNode::Status => self.facts(process, info).status().into_bytes(),
                    PidNode::Dir
                    | PidNode::Cwd
                    | PidNode::Exe
                    | PidNode::Fds
                    | PidNode::Fd(_)
                    | PidNode::Mounts => Vec::new(),
                }
            }),
            ProcNode::Root | ProcNode::SelfLink | ProcNode::MountsLink => Vec::new(),
        }
    }

    /// Load averages, runnable and total threads, and the last id allocated. The kernel keeps
    /// no run-queue history, so the averages stay at zero, as `sysinfo` reports them.
    fn loadavg(&self) -> Vec<u8> {
        let threads = self.tasks.threads().count();
        let running = self
            .tasks
            .threads()
            .filter(|task| !task.cpu.is_parked())
            .count();
        format!(
            "0.00 0.00 0.00 {running}/{threads} {}\n",
            self.tasks.last_id()
        )
        .into_bytes()
    }

    fn facts<'a>(&'a self, process: &'a Process, info: &SystemInfo) -> Facts<'a> {
        let leader = process
            .tasks
            .first()
            .and_then(|task| self.tasks.task(*task));
        let now = info.uptime;
        let (tty_nr, tpgid) = process.ctty.as_ref().map_or((0, -1), |pty| {
            let pty = pty.borrow();
            let device = DevNumber {
                major: PTS_MAJOR,
                minor: pty.index,
            };
            (
                device.encode(),
                pty.pgrp.map_or(0, |pgrp| i64::from(pgrp.as_u32())),
            )
        });
        let queued = self
            .tasks
            .threads()
            .filter_map(|task| Some((task, self.tasks.get(task.pid)?)))
            .filter(|(_, owner)| owner.cred.ruid == process.cred.ruid)
            .map(|(task, _)| task.pending.len())
            .sum::<usize>()
            + self
                .tasks
                .processes()
                .filter(|other| other.cred.ruid == process.cred.ruid)
                .map(|other| other.shared.len())
                .sum::<usize>();
        Facts {
            process,
            leader,
            state: RunState::of(process, leader),
            cpu: self.tasks.cpu_time(process, now),
            tty_nr,
            tpgid,
            queued,
            cpus: info.cpus,
        }
    }
}

/// A process's scheduling state, as the thread-group leader's.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RunState {
    Running,
    /// Waiting in a syscall, Linux's interruptible sleep.
    Sleeping,
    Stopped,
    Zombie,
}

impl RunState {
    fn of(process: &Process, leader: Option<&Task>) -> Self {
        match process.life {
            Life::Zombie(_) => Self::Zombie,
            Life::Stopped => Self::Stopped,
            Life::Running if leader.is_some_and(|leader| leader.cpu.is_parked()) => Self::Sleeping,
            Life::Running => Self::Running,
        }
    }

    fn letter(self) -> char {
        match self {
            Self::Running => 'R',
            Self::Sleeping => 'S',
            Self::Stopped => 'T',
            Self::Zombie => 'Z',
        }
    }

    fn word(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Sleeping => "sleeping",
            Self::Stopped => "stopped",
            Self::Zombie => "zombie",
        }
    }
}

/// What `stat` and `status` report about one process, gathered once.
struct Facts<'a> {
    process: &'a Process,
    leader: Option<&'a Task>,
    state: RunState,
    cpu: Timespec,
    tty_nr: u64,
    /// Foreground process group of the controlling terminal; -1 without one.
    tpgid: i64,
    /// Signals queued for the process's user.
    queued: usize,
    cpus: u32,
}

impl Facts<'_> {
    fn threads(&self) -> usize {
        self.process.tasks.len().max(1)
    }

    fn pending(&self) -> SigSet {
        self.leader
            .map_or(SigSet::EMPTY, |leader| leader.pending.set())
    }

    fn blocked(&self) -> SigSet {
        self.leader.map_or(SigSet::EMPTY, |leader| leader.mask)
    }

    /// Signals whose handler `pick` accepts.
    fn handled(&self, pick: impl Fn(Handler) -> bool) -> SigSet {
        (1..=NSIG)
            .filter_map(|number| Signal::new(i32::try_from(number).ok()?))
            .filter(|signal| pick(self.process.actions.get(*signal).handler))
            .fold(SigSet::EMPTY, SigSet::with)
    }

    fn ignored(&self) -> SigSet {
        self.handled(|handler| handler == Handler::Ignore)
    }

    fn caught(&self) -> SigSet {
        self.handled(|handler| matches!(handler, Handler::Catch(_)))
    }

    /// `(VmSize, VmRSS)` in KiB; a zombie has released its memory.
    fn memory_kb(&self) -> Option<(u64, u64)> {
        (self.state != RunState::Zombie).then_some((NOMINAL_VM_KB, NOMINAL_RSS_KB))
    }

    /// `FDSize`: the slots of the descriptor table, which Linux grows in powers of two.
    fn fd_size(&self) -> u32 {
        if self.state == RunState::Zombie {
            return 0;
        }
        match self.process.fds.iter().map(|(fd, _)| fd.as_u32()).max() {
            Some(top) if top >= 64 => (top / 128 + 1).next_power_of_two() * 128,
            _ => 64,
        }
    }

    /// `/proc/<pid>/stat`: the 52 fields of Linux `do_task_stat`, with zeros for what the
    /// kernel does not track. All CPU time is user time.
    fn stat(&self) -> String {
        let process = self.process;
        let (vsize, rss) = self
            .memory_kb()
            .map_or((0, 0), |(size, rss)| (size * 1024, rss / PAGE_KB));
        let rsslim = process
            .limits
            .get(rlimit::RLIMIT_RSS)
            .map_or(u64::MAX, |limit| limit.rlim_cur);
        let legacy = |set: SigSet| set.raw() & 0x7fff_ffff;
        let exit_code = match process.life {
            Life::Zombie(status) => status.wstatus(),
            Life::Running | Life::Stopped => 0,
        };
        let fields: [String; 52] = [
            process.pid.as_u32().to_string(),
            format!("({})", String::from_utf8_lossy(&process.comm())),
            self.state.letter().to_string(),
            process.parent.as_u32().to_string(),
            process.pgid.as_u32().to_string(),
            process.sid.as_u32().to_string(),
            self.tty_nr.to_string(),
            self.tpgid.to_string(),
            "4194304".to_string(),
            "0".to_string(),
            "0".to_string(),
            "0".to_string(),
            "0".to_string(),
            ticks(self.cpu).to_string(),
            "0".to_string(),
            ticks(process.children_cpu).to_string(),
            "0".to_string(),
            "20".to_string(),
            "0".to_string(),
            self.threads().to_string(),
            "0".to_string(),
            ticks(process.start).to_string(),
            vsize.to_string(),
            rss.to_string(),
            rsslim.to_string(),
            "0".to_string(),
            "0".to_string(),
            "0".to_string(),
            "0".to_string(),
            "0".to_string(),
            legacy(self.pending()).to_string(),
            legacy(self.blocked()).to_string(),
            legacy(self.ignored()).to_string(),
            legacy(self.caught()).to_string(),
            "0".to_string(),
            "0".to_string(),
            "0".to_string(),
            "17".to_string(),
            "0".to_string(),
            "0".to_string(),
            "0".to_string(),
            "0".to_string(),
            "0".to_string(),
            "0".to_string(),
            "0".to_string(),
            "0".to_string(),
            "0".to_string(),
            "0".to_string(),
            "0".to_string(),
            "0".to_string(),
            "0".to_string(),
            exit_code.to_string(),
        ];
        let mut line = fields.join(" ");
        line.push('\n');
        line
    }

    /// `/proc/<pid>/status` in Linux 6.12 field order; the `Vm` block is left out for a
    /// zombie, as Linux leaves it out for a task without memory.
    fn status(&self) -> String {
        let process = self.process;
        let pid = process.pid.as_u32();
        let cred = process.cred;
        let caps = if cred.is_root() { ALL_CAPS } else { 0 };
        let mut out = String::new();
        let mut line = |key: &str, value: &dyn std::fmt::Display| {
            writeln!(out, "{key}:\t{value}").expect("write to string");
        };
        line("Name", &String::from_utf8_lossy(&process.comm()));
        line("Umask", &format!("{:04o}", process.umask.bits()));
        line(
            "State",
            &format!("{} ({})", self.state.letter(), self.state.word()),
        );
        line("Tgid", &pid);
        line("Ngid", &0);
        line("Pid", &pid);
        line("PPid", &process.parent.as_u32());
        line("TracerPid", &0);
        let (uid, gid) = (cred.uid, cred.gid);
        line(
            "Uid",
            &format!("{}\t{uid}\t{}\t{uid}", cred.ruid, cred.suid),
        );
        line(
            "Gid",
            &format!("{}\t{gid}\t{}\t{gid}", cred.rgid, cred.sgid),
        );
        line("FDSize", &self.fd_size());
        let groups: Vec<String> = cred.groups.as_slice().iter().map(u32::to_string).collect();
        line("Groups", &format!("{} ", groups.join(" ")));
        line("NStgid", &pid);
        line("NSpid", &pid);
        line("NSpgid", &process.pgid.as_u32());
        line("NSsid", &process.sid.as_u32());
        line("Kthread", &0);
        if let Some((size, rss)) = self.memory_kb() {
            let kb = |value: u64| format!("{value:>8} kB");
            for (key, value) in [
                ("VmPeak", size),
                ("VmSize", size),
                ("VmLck", 0),
                ("VmPin", 0),
                ("VmHWM", rss),
                ("VmRSS", rss),
                ("RssAnon", rss),
                ("RssFile", 0),
                ("RssShmem", 0),
                ("VmData", size),
                ("VmStk", 0),
                ("VmExe", 0),
                ("VmLib", 0),
                ("VmPTE", 0),
                ("VmSwap", 0),
                ("HugetlbPages", 0),
            ] {
                line(key, &kb(value));
            }
            line("CoreDumping", &0);
            line("THP_enabled", &0);
        }
        let sigpending = process
            .limits
            .get(rlimit::RLIMIT_SIGPENDING)
            .map_or(u64::MAX, |limit| limit.rlim_cur);
        let hex = |bits: u64| format!("{bits:016x}");
        line("Threads", &self.threads());
        line("SigQ", &format!("{}/{sigpending}", self.queued));
        line("SigPnd", &hex(self.pending().raw()));
        line("ShdPnd", &hex(process.shared.set().raw()));
        line("SigBlk", &hex(self.blocked().raw()));
        line("SigIgn", &hex(self.ignored().raw()));
        line("SigCgt", &hex(self.caught().raw()));
        line("CapInh", &hex(0));
        line("CapPrm", &hex(caps));
        line("CapEff", &hex(caps));
        line("CapBnd", &hex(ALL_CAPS));
        line("CapAmb", &hex(0));
        line("NoNewPrivs", &0);
        line("Seccomp", &0);
        line("Seccomp_filters", &0);
        line("Speculation_Store_Bypass", &"unknown");
        line("SpeculationIndirectBranch", &"unknown");
        line(
            "Cpus_allowed",
            &format!("{:x}", (1_u64 << self.cpus.min(63)) - 1),
        );
        line(
            "Cpus_allowed_list",
            &match self.cpus {
                0 | 1 => "0".to_string(),
                cpus => format!("0-{}", cpus - 1),
            },
        );
        line("Mems_allowed", &1);
        line("Mems_allowed_list", &0);
        line(
            "voluntary_ctxt_switches",
            &self.leader.map_or(0, |leader| leader.cpu.parks),
        );
        line("nonvoluntary_ctxt_switches", &0);
        out
    }
}

impl Walker<'_> {
    /// The mount table in mount order, one `source target type options 0 0` line per mount,
    /// with the options `statfs` reports as flags.
    fn mounts(&self) -> Vec<u8> {
        let mut out = String::new();
        for (id, mount) in self.vfs.mounts() {
            if mount.mountpoint.is_none() && id != Vfs::ROOT_MOUNT {
                continue;
            }
            let target = self.path_of(mount.root).unwrap_or_default();
            let flags = mount.fs.statfs_kind().1;
            let options = std::iter::once("rw")
                .chain(
                    MOUNT_OPTIONS
                        .iter()
                        .filter(|(flag, _)| flags & flag != 0)
                        .map(|(_, name)| *name),
                )
                .collect::<Vec<_>>()
                .join(",");
            let name = mount.fs.name();
            writeln!(
                out,
                "{name} {} {name} {options} 0 0",
                String::from_utf8_lossy(&target)
            )
            .expect("write to string");
        }
        out.into_bytes()
    }
}

fn kib(bytes: u64) -> u64 {
    bytes / 1024
}

fn meminfo(info: &SystemInfo) -> Vec<u8> {
    let free = info.memory.saturating_sub(info.used);
    let rows = [
        ("MemTotal:", kib(info.memory)),
        ("MemFree:", kib(free)),
        ("MemAvailable:", kib(free)),
        ("Buffers:", 0),
        ("Cached:", kib(info.used)),
        ("SwapCached:", 0),
        ("SwapTotal:", 0),
        ("SwapFree:", 0),
        ("Shmem:", kib(info.used)),
    ];
    let mut out = String::new();
    for (label, value) in rows {
        writeln!(out, "{label:<16}{value:>8} kB").expect("write to string");
    }
    out.into_bytes()
}

fn cpuinfo(info: &SystemInfo) -> Vec<u8> {
    let mut out = String::new();
    for cpu in 0..info.cpus {
        writeln!(
            out,
            "processor\t: {cpu}\nmodel name\t: {}\nBogoMIPS\t: 0.00\nFeatures\t: {}\n",
            identity::CPU_MODEL,
            identity::CPU_FEATURES
        )
        .expect("write to string");
    }
    out.into_bytes()
}

fn ticks(time: Timespec) -> i64 {
    time.tv_sec * USER_HZ + time.tv_nsec / (1_000_000_000 / USER_HZ)
}

fn stat(boot: Timespec, info: &SystemInfo) -> Vec<u8> {
    let idle = ticks(info.uptime);
    let mut out = format!("cpu  0 0 0 {} 0 0 0 0 0 0\n", idle * i64::from(info.cpus));
    for cpu in 0..info.cpus {
        writeln!(out, "cpu{cpu} 0 0 0 {idle} 0 0 0 0 0 0").expect("write to string");
    }
    write!(
        out,
        "intr 0\nctxt 0\nbtime {}\nprocesses {}\nprocs_running 1\nprocs_blocked 0\n",
        boot.tv_sec, info.processes
    )
    .expect("write to string");
    out.into_bytes()
}

fn uptime(info: &SystemInfo) -> Vec<u8> {
    let hundredths = |time: Timespec| (time.tv_sec, time.tv_nsec / 10_000_000);
    let (secs, frac) = hundredths(info.uptime);
    let idle = ticks(info.uptime) * i64::from(info.cpus);
    format!(
        "{secs}.{frac:02} {}.{:02}\n",
        idle / USER_HZ,
        idle % USER_HZ
    )
    .into_bytes()
}
