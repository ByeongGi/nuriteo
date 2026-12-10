//! `/proc`: nodes synthesized from the process table and host facts on every lookup.

use std::collections::BTreeSet;
use std::fmt::Write;

use super::{Attr, DevNumber, DirEntry, FileType, Link, Walker};
use crate::abi::{Errno, Timespec};
use crate::identity;
use crate::task::{Cred, Life, Pid, Process};

/// A node under `/proc`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum ProcNode {
    Root,
    /// `/proc/self`, a symlink to the caller's pid.
    SelfLink,
    Info(ProcInfo),
    Pid(Pid, PidNode),
}

/// A system-wide file directly under `/proc`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum ProcInfo {
    Cpuinfo,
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
    Exe,
    Fds,
    Fd(u32),
    Stat,
}

const INFOS: [(&[u8], ProcInfo); 5] = [
    (b"cpuinfo", ProcInfo::Cpuinfo),
    (b"meminfo", ProcInfo::Meminfo),
    (b"stat", ProcInfo::Stat),
    (b"uptime", ProcInfo::Uptime),
    (b"version", ProcInfo::Version),
];

const PID_ENTRIES: [(&[u8], PidNode); 5] = [
    (b"cmdline", PidNode::Cmdline),
    (b"cwd", PidNode::Cwd),
    (b"exe", PidNode::Exe),
    (b"fd", PidNode::Fds),
    (b"stat", PidNode::Stat),
];

/// Linux `USER_HZ`: the tick rate `/proc` reports times in.
const USER_HZ: i64 = 100;

/// Host facts `/proc` files and `sysinfo` report.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SystemInfo {
    pub(crate) cpus: u32,
    pub(crate) memory: u64,
    /// Bytes held by files in memory-backed filesystems.
    pub(crate) used: u64,
    pub(crate) uptime: Timespec,
    pub(crate) processes: usize,
    /// Processes whose main thread waits in a blocking syscall, which Linux reports as `S`.
    pub(crate) sleeping: BTreeSet<Pid>,
}

impl ProcNode {
    pub(crate) fn parent(self) -> Self {
        match self {
            Self::Root | Self::SelfLink | Self::Info(_) | Self::Pid(_, PidNode::Dir) => Self::Root,
            Self::Pid(pid, PidNode::Fd(_)) => Self::Pid(pid, PidNode::Fds),
            Self::Pid(pid, _) => Self::Pid(pid, PidNode::Dir),
        }
    }

    pub(crate) fn name(self) -> Vec<u8> {
        match self {
            Self::Root => Vec::new(),
            Self::SelfLink => b"self".to_vec(),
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
            Self::SelfLink | Self::Pid(_, PidNode::Cwd | PidNode::Exe | PidNode::Fd(_)) => {
                FileType::Symlink
            }
            Self::Info(_) | Self::Pid(_, PidNode::Cmdline | PidNode::Stat) => FileType::Regular,
        }
    }

    fn ino(self) -> u64 {
        match self {
            Self::Root => 1,
            Self::SelfLink => 2,
            Self::Info(info) => 3 + info as u64,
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
            ProcNode::Root | ProcNode::SelfLink | ProcNode::Info(_) => Cred::ROOT,
        };
        let kind = node.kind();
        let perm = match node {
            ProcNode::Root | ProcNode::Pid(_, PidNode::Dir) => 0o555,
            ProcNode::SelfLink | ProcNode::Pid(_, PidNode::Cwd | PidNode::Exe) => 0o777,
            ProcNode::Info(_) | ProcNode::Pid(_, PidNode::Cmdline | PidNode::Stat) => 0o444,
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
            ProcNode::SelfLink | ProcNode::Info(_) | ProcNode::Pid(_, _) => None,
        }
    }

    pub(super) fn proc_list(&self, node: ProcNode) -> Vec<DirEntry> {
        let entry = |node: ProcNode| DirEntry {
            name: node.name(),
            ino: node.ino(),
            kind: node.kind(),
        };
        match node {
            ProcNode::Root => [ProcNode::SelfLink]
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
            ProcNode::SelfLink | ProcNode::Info(_) | ProcNode::Pid(_, _) => Vec::new(),
        }
    }

    pub(super) fn proc_link(&self, node: ProcNode) -> Option<Result<Link, Errno>> {
        let ProcNode::Pid(pid, entry) = node else {
            return match node {
                ProcNode::SelfLink => {
                    Some(Ok(Link::Path(self.pid.as_u32().to_string().into_bytes())))
                }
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
            PidNode::Dir | PidNode::Cmdline | PidNode::Fds | PidNode::Stat => return None,
        };
        Some(link.ok_or(Errno::ENOENT))
    }

    /// The bytes a `/proc` regular file holds right now.
    pub(crate) fn proc_content(&self, node: ProcNode, info: &SystemInfo) -> Vec<u8> {
        match node {
            ProcNode::Info(ProcInfo::Cpuinfo) => cpuinfo(info),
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
            ProcNode::Pid(pid, PidNode::Cmdline) => {
                self.process(pid).map_or_else(Vec::new, |process| {
                    process
                        .image
                        .argv
                        .iter()
                        .flat_map(|arg| arg.iter().copied().chain([0]))
                        .collect()
                })
            }
            ProcNode::Pid(pid, PidNode::Stat) => {
                self.process(pid).map_or_else(Vec::new, |process| {
                    pid_stat(process, info.sleeping.contains(&process.pid)).into_bytes()
                })
            }
            ProcNode::Root | ProcNode::SelfLink | ProcNode::Pid(_, _) => Vec::new(),
        }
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
            "processor\t: {cpu}\nmodel name\t: {}\nBogoMIPS\t: 0.00\n",
            identity::CPU_MODEL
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

/// `/proc/<pid>/stat`: the 52 fields of Linux `do_task_stat`, with zeros for what the kernel
/// does not track. The state is the main thread's: `S` while it waits in a syscall.
fn pid_stat(process: &Process, sleeping: bool) -> String {
    let pid = process.pid.as_u32();
    let mut fields = vec![
        pid.to_string(),
        format!("({})", String::from_utf8_lossy(&process.comm())),
        match process.life {
            Life::Running if sleeping => "S",
            Life::Running => "R",
            Life::Stopped => "T",
            Life::Zombie(_) => "Z",
        }
        .to_string(),
        process.parent.as_u32().to_string(),
        process.pgid.as_u32().to_string(),
        process.sid.as_u32().to_string(),
        "0".to_string(),
        "-1".to_string(),
        "4194304".to_string(),
    ];
    fields.extend(std::iter::repeat_n("0".to_string(), 8));
    fields.extend(["20", "0", "1", "0"].map(str::to_string));
    fields.push(ticks(process.start).to_string());
    fields.extend(["0", "0"].map(str::to_string));
    fields.push(u64::MAX.to_string());
    fields.extend(std::iter::repeat_n("0".to_string(), 12));
    fields.push("17".to_string());
    fields.extend(std::iter::repeat_n("0".to_string(), 14));
    let mut line = fields.join(" ");
    line.push('\n');
    line
}
