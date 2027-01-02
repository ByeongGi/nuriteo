//! `/proc`: nodes synthesized from the process table and host facts on every lookup. `/sys`
//! is made of the same nodes: the few of its files that say how many CPUs there are.

use std::collections::BTreeMap;
use std::fmt::Write;
use std::rc::Rc;

use super::cgroupfs::CgFile;
use super::loopdev::LOOPS;
use super::sysblock::{BlockFile, disk_name, disk_named, disk_number, disk_numbered};
use super::{
    Attr, Backing, Climb, DevNumber, DirEntry, FileType, Fs, Link, Mount, MountId, Vnode, Walker,
};
use crate::abi::limits::PATH_MAX;
use crate::abi::{Errno, Timespec, rlimit, statfs};
use crate::file::bell::BellKey;
use crate::identity;
use crate::socket::netif::{Conf, ConfOf};
use crate::socket::shown::{self, Listed};
use crate::task::cpu::CpuTime;
use crate::task::ns::PidNs;
use crate::task::settings::Setting;
use crate::task::signal::{Handler, NSIG, SigSet, Signal};
use crate::task::userns::IdKind;
use crate::task::{Cred, Life, Pid, Process, Task, TaskId};
use crate::time::add;

/// A node under `/proc`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum ProcNode {
    Root,
    /// `/proc/self`, a symlink to the caller's pid.
    SelfLink,
    /// `/proc/thread-self`, a symlink to the calling thread's directory.
    ThreadSelfLink,
    /// `/proc/mounts`, a symlink to `self/mounts`.
    MountsLink,
    Info(ProcInfo),
    Pid(Pid, PidNode),
    /// A file or a directory that is always there, under `/proc` or `/sys`.
    Fixed(Fixed),
    /// A directory or a file of a control group, under `/sys/fs/cgroup`.
    Cgroup(u32, CgFile),
    /// The directory of a network interface of the reader's namespace under
    /// `/sys/class/net`, by its index, for 0; and the files in it from 1.
    Interface(u32, u8),
    /// The directory of a loop device under `/sys/block`, and what is in it.
    Block(u32, BlockFile),
    /// The link to it in `/sys/dev/block`, by its number.
    BlockLink(u32),
    /// The directory of what is set for a network interface, or for all, of the reader's
    /// namespace under `/proc/sys/net/ipv4/conf`, or with `false` that of IPv6, for 0; and
    /// the files in it from 1.
    Conf(bool, ConfOf, u8),
    /// The directory of the POSIX message queues of an IPC namespace, as `mount -t mqueue`
    /// shows it, which is no part of `/proc`.
    Queues(u64),
    /// A message queue in it, by the number of the kernel's object.
    Queue(u64, u64),
    /// The file of a namespace that is mounted, by its inode number: no part of `/proc`.
    Ns(super::NsKind, u64),
}

/// What a file that is always there says.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FixedFile {
    Filesystems,
    NetDev,
    /// The sockets of one family and type in the reader's network namespace.
    Sockets(Listed),
    /// The IPv6 addresses, and the routes of IPv4.
    NetAddresses,
    NetRoutes,
    CapLastCap,
    NgroupsMax,
    Osrelease,
    Ostype,
    /// The bits of the random pool, which is always full.
    Entropy,
    /// A new random UUID at every open, which the opener makes: it has the host's randomness.
    Uuid,
    /// The UUID of this boot.
    BootId,
    Version,
    /// The host name or the domain name of the UTS namespace, by its place there.
    UtsName(usize),
    /// Settings that can be changed, side by side.
    Settings(&'static [Setting]),
    /// The limit of the user namespace of who reads it.
    UserLimit(Setting),
    /// The open files, 0, and the most there may be.
    FileNr,
    /// What the file of a core dump is called.
    CorePattern,
    /// The id given last, which can be set for the next to follow.
    NsLastPid,
    /// The groups that may have a socket of ICMP messages.
    PingGroups,
    /// Whether what came for others is sent on.
    IpForward,
    /// What is written asks to forget what can be read again.
    DropCaches,
    /// Whether the kernel is in a state its makers do not vouch for: it never is.
    Overflow,
    Tainted,
    /// The objects of System V IPC, which the opener lists: it has them.
    SysvIpc(SysvIpc),
    /// The keys there are, and what they come to for each user: listed by the opener too.
    Keys,
    KeyUsers,
    /// The CPUs there are, as a range.
    Cpus,
    /// The KiB of memory for records of `perf_event_open` a user may have: Linux's number,
    /// for tools to go by. The memory is the program's own here.
    PerfMemory,
    /// `unprivileged_bpf_disabled`.
    BpfDisabled,
    /// The number `perf_event_open` knows a source of events by.
    EventSource(u32),
    /// What is so of this kernel and cannot be changed.
    Number(u32),
    /// What the kernel was started with: nothing.
    Cmdline,
    /// The names of the device numbers in use, and of the controllers of cgroups version 1.
    Devices,
    Cgroups,
}

/// What a file under `/proc` that can be written changes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Change {
    Settings(&'static [Setting]),
    UserLimit(Setting),
    UtsName(usize),
    CorePattern,
    /// `coredump_filter` of a process.
    CoreFilter(Pid),
    /// How soon the process ends when memory runs out.
    OomAdj(Pid),
    PingGroups,
    /// What is set for an interface: the protocol, whose, and which file.
    Conf(bool, ConfOf, u8),
    LastPid,
    DropCaches,
    /// A map of the user namespace of a process, and whether `setgroups` is allowed there.
    IdMap(Pid, IdKind),
    Setgroups(Pid),
    /// The clocks of the time namespace the children of a process start in.
    Clocks(Pid),
    /// The name of a thread, for which its siblings may ask.
    Comm(Pid, TaskId),
}

/// The files of `/proc/sysvipc`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SysvIpc {
    Msg,
    Sem,
    Shm,
}

/// The files and directories that are always there, by path; a directory has no file. Every
/// value under `/proc/sys` is one this kernel goes by, and those that can be written it goes
/// by from then on.
const FIXED: &[(&str, Option<FixedFile>)] = &[
    ("/proc/cgroups", Some(FixedFile::Cgroups)),
    ("/proc/cmdline", Some(FixedFile::Cmdline)),
    ("/proc/devices", Some(FixedFile::Devices)),
    ("/proc/filesystems", Some(FixedFile::Filesystems)),
    ("/proc/key-users", Some(FixedFile::KeyUsers)),
    ("/proc/keys", Some(FixedFile::Keys)),
    ("/proc/net", None),
    ("/proc/net/dev", Some(FixedFile::NetDev)),
    ("/proc/net/if_inet6", Some(FixedFile::NetAddresses)),
    ("/proc/net/raw", Some(FixedFile::Sockets(Listed::Raw))),
    ("/proc/net/raw6", Some(FixedFile::Sockets(Listed::Raw6))),
    ("/proc/net/route", Some(FixedFile::NetRoutes)),
    ("/proc/net/tcp", Some(FixedFile::Sockets(Listed::Tcp))),
    ("/proc/net/tcp6", Some(FixedFile::Sockets(Listed::Tcp6))),
    ("/proc/net/udp", Some(FixedFile::Sockets(Listed::Udp))),
    ("/proc/net/udp6", Some(FixedFile::Sockets(Listed::Udp6))),
    ("/proc/net/unix", Some(FixedFile::Sockets(Listed::Unix))),
    ("/proc/sys", None),
    ("/proc/sys/dev", None),
    ("/proc/sys/dev/tty", None),
    (
        "/proc/sys/dev/tty/legacy_tiocsti",
        Some(FixedFile::Settings(&[Setting::LegacyTiocsti])),
    ),
    ("/proc/sys/fs", None),
    (
        "/proc/sys/fs/file-max",
        Some(FixedFile::Settings(&[Setting::FileMax])),
    ),
    ("/proc/sys/fs/file-nr", Some(FixedFile::FileNr)),
    (
        "/proc/sys/fs/mount-max",
        Some(FixedFile::Settings(&[Setting::MountMax])),
    ),
    ("/proc/sys/fs/fanotify", None),
    (
        "/proc/sys/fs/fanotify/max_queued_events",
        Some(FixedFile::Settings(&[Setting::FanotifyEvents])),
    ),
    (
        "/proc/sys/fs/fanotify/max_user_groups",
        Some(FixedFile::Settings(&[Setting::FanotifyGroups])),
    ),
    (
        "/proc/sys/fs/fanotify/max_user_marks",
        Some(FixedFile::Settings(&[Setting::FanotifyMarks])),
    ),
    ("/proc/sys/fs/inotify", None),
    (
        "/proc/sys/fs/inotify/max_queued_events",
        Some(FixedFile::Settings(&[Setting::InotifyEvents])),
    ),
    (
        "/proc/sys/fs/mount-max",
        Some(FixedFile::Settings(&[Setting::MountMax])),
    ),
    (
        "/proc/sys/fs/nr_open",
        Some(FixedFile::Settings(&[Setting::NrOpen])),
    ),
    (
        "/proc/sys/fs/pipe-max-size",
        Some(FixedFile::Settings(&[Setting::PipeMaxSize])),
    ),
    (
        "/proc/sys/fs/inotify/max_user_instances",
        Some(FixedFile::Settings(&[Setting::InotifyInstances])),
    ),
    (
        "/proc/sys/fs/inotify/max_user_watches",
        Some(FixedFile::Settings(&[Setting::InotifyWatches])),
    ),
    (
        "/proc/sys/fs/lease-break-time",
        Some(FixedFile::Settings(&[Setting::LeaseBreakTime])),
    ),
    ("/proc/sys/fs/mqueue", None),
    (
        "/proc/sys/fs/mqueue/msg_default",
        Some(FixedFile::Settings(&[Setting::MqMessagesDefault])),
    ),
    (
        "/proc/sys/fs/mqueue/msg_max",
        Some(FixedFile::Settings(&[Setting::MqMessages])),
    ),
    (
        "/proc/sys/fs/mqueue/msgsize_default",
        Some(FixedFile::Settings(&[Setting::MqSizeDefault])),
    ),
    (
        "/proc/sys/fs/mqueue/msgsize_max",
        Some(FixedFile::Settings(&[Setting::MqSize])),
    ),
    (
        "/proc/sys/fs/mqueue/queues_max",
        Some(FixedFile::Settings(&[Setting::MqQueues])),
    ),
    (
        "/proc/sys/fs/pipe-user-pages-hard",
        Some(FixedFile::Settings(&[Setting::PipePagesHard])),
    ),
    (
        "/proc/sys/fs/pipe-user-pages-soft",
        Some(FixedFile::Settings(&[Setting::PipePagesSoft])),
    ),
    ("/proc/sys/kernel", None),
    ("/proc/sys/kernel/cap_last_cap", Some(FixedFile::CapLastCap)),
    (
        "/proc/sys/kernel/core_pattern",
        Some(FixedFile::CorePattern),
    ),
    (
        "/proc/sys/kernel/core_uses_pid",
        Some(FixedFile::Settings(&[Setting::CoreUsesPid])),
    ),
    ("/proc/sys/kernel/domainname", Some(FixedFile::UtsName(1))),
    ("/proc/sys/kernel/hostname", Some(FixedFile::UtsName(0))),
    ("/proc/sys/kernel/keys", None),
    (
        "/proc/sys/kernel/keys/gc_delay",
        Some(FixedFile::Settings(&[Setting::KeysGcDelay])),
    ),
    (
        "/proc/sys/kernel/keys/maxbytes",
        Some(FixedFile::Settings(&[Setting::KeysBytes])),
    ),
    (
        "/proc/sys/kernel/keys/maxkeys",
        Some(FixedFile::Settings(&[Setting::KeysMax])),
    ),
    (
        "/proc/sys/kernel/keys/persistent_keyring_expiry",
        Some(FixedFile::Settings(&[Setting::KeysPersistent])),
    ),
    (
        "/proc/sys/kernel/keys/root_maxbytes",
        Some(FixedFile::Settings(&[Setting::KeysRootBytes])),
    ),
    (
        "/proc/sys/kernel/keys/root_maxkeys",
        Some(FixedFile::Settings(&[Setting::KeysRootMax])),
    ),
    (
        "/proc/sys/kernel/msgmax",
        Some(FixedFile::Settings(&[Setting::MsgMax])),
    ),
    (
        "/proc/sys/kernel/msgmnb",
        Some(FixedFile::Settings(&[Setting::MsgMnb])),
    ),
    (
        "/proc/sys/kernel/msgmni",
        Some(FixedFile::Settings(&[Setting::MsgMni])),
    ),
    ("/proc/sys/kernel/ngroups_max", Some(FixedFile::NgroupsMax)),
    ("/proc/sys/kernel/ns_last_pid", Some(FixedFile::NsLastPid)),
    ("/proc/sys/kernel/osrelease", Some(FixedFile::Osrelease)),
    ("/proc/sys/kernel/ostype", Some(FixedFile::Ostype)),
    ("/proc/sys/kernel/overflowgid", Some(FixedFile::Overflow)),
    ("/proc/sys/kernel/overflowuid", Some(FixedFile::Overflow)),
    (
        "/proc/sys/kernel/unprivileged_bpf_disabled",
        Some(FixedFile::BpfDisabled),
    ),
    (
        "/proc/sys/kernel/perf_event_max_sample_rate",
        Some(FixedFile::Settings(&[Setting::PerfSampleRate])),
    ),
    (
        "/proc/sys/kernel/perf_event_max_stack",
        Some(FixedFile::Settings(&[Setting::PerfStack])),
    ),
    (
        "/proc/sys/kernel/perf_event_mlock_kb",
        Some(FixedFile::PerfMemory),
    ),
    (
        "/proc/sys/kernel/perf_event_paranoid",
        Some(FixedFile::Settings(&[Setting::PerfParanoid])),
    ),
    (
        "/proc/sys/kernel/pid_max",
        Some(FixedFile::Settings(&[Setting::PidMax])),
    ),
    ("/proc/sys/kernel/random", None),
    ("/proc/sys/kernel/random/boot_id", Some(FixedFile::BootId)),
    (
        "/proc/sys/kernel/random/entropy_avail",
        Some(FixedFile::Entropy),
    ),
    ("/proc/sys/kernel/random/poolsize", Some(FixedFile::Entropy)),
    ("/proc/sys/kernel/random/uuid", Some(FixedFile::Uuid)),
    (
        "/proc/sys/kernel/sem",
        Some(FixedFile::Settings(&[
            Setting::SemMsl,
            Setting::SemMns,
            Setting::SemOpm,
            Setting::SemMni,
        ])),
    ),
    (
        "/proc/sys/kernel/shmall",
        Some(FixedFile::Settings(&[Setting::ShmAll])),
    ),
    (
        "/proc/sys/kernel/shmmax",
        Some(FixedFile::Settings(&[Setting::ShmMax])),
    ),
    (
        "/proc/sys/kernel/shmmni",
        Some(FixedFile::Settings(&[Setting::ShmMni])),
    ),
    ("/proc/sys/kernel/tainted", Some(FixedFile::Tainted)),
    (
        "/proc/sys/kernel/threads-max",
        Some(FixedFile::Settings(&[Setting::ThreadsMax])),
    ),
    ("/proc/sys/kernel/version", Some(FixedFile::Version)),
    ("/proc/sys/net", None),
    ("/proc/sys/net/core", None),
    (
        "/proc/sys/net/core/somaxconn",
        Some(FixedFile::Settings(&[Setting::Somaxconn])),
    ),
    ("/proc/sys/net/ipv4", None),
    (CONF_V4_AT, None),
    ("/proc/sys/net/ipv4/ip_forward", Some(FixedFile::IpForward)),
    (
        "/proc/sys/net/ipv4/ip_local_port_range",
        Some(FixedFile::Settings(&[
            Setting::PortFirst,
            Setting::PortLast,
        ])),
    ),
    (
        "/proc/sys/net/ipv4/ping_group_range",
        Some(FixedFile::PingGroups),
    ),
    ("/proc/sys/net/ipv6", None),
    (CONF_V6_AT, None),
    ("/proc/sys/user", None),
    (
        "/proc/sys/user/max_fanotify_groups",
        Some(FixedFile::UserLimit(Setting::FanotifyGroups)),
    ),
    (
        "/proc/sys/user/max_fanotify_marks",
        Some(FixedFile::UserLimit(Setting::FanotifyMarks)),
    ),
    (
        "/proc/sys/user/max_inotify_instances",
        Some(FixedFile::UserLimit(Setting::InotifyInstances)),
    ),
    (
        "/proc/sys/user/max_inotify_watches",
        Some(FixedFile::UserLimit(Setting::InotifyWatches)),
    ),
    (
        "/proc/sys/user/max_cgroup_namespaces",
        Some(FixedFile::UserLimit(Setting::MaxCgroupNs)),
    ),
    (
        "/proc/sys/user/max_ipc_namespaces",
        Some(FixedFile::UserLimit(Setting::MaxIpcNs)),
    ),
    (
        "/proc/sys/user/max_mnt_namespaces",
        Some(FixedFile::UserLimit(Setting::MaxMntNs)),
    ),
    (
        "/proc/sys/user/max_net_namespaces",
        Some(FixedFile::UserLimit(Setting::MaxNetNs)),
    ),
    (
        "/proc/sys/user/max_pid_namespaces",
        Some(FixedFile::UserLimit(Setting::MaxPidNs)),
    ),
    (
        "/proc/sys/user/max_time_namespaces",
        Some(FixedFile::UserLimit(Setting::MaxTimeNs)),
    ),
    (
        "/proc/sys/user/max_user_namespaces",
        Some(FixedFile::UserLimit(Setting::MaxUserNs)),
    ),
    (
        "/proc/sys/user/max_uts_namespaces",
        Some(FixedFile::UserLimit(Setting::MaxUtsNs)),
    ),
    ("/proc/sys/vm", None),
    ("/proc/sys/vm/drop_caches", Some(FixedFile::DropCaches)),
    (
        "/proc/sys/vm/unprivileged_userfaultfd",
        Some(FixedFile::Settings(&[Setting::UnprivilegedUserfaultfd])),
    ),
    // A program is at the addresses its file asks for, and the rest at the same ones each time.
    (
        "/proc/sys/kernel/randomize_va_space",
        Some(FixedFile::Number(0)),
    ),
    // One that runs as another user leaves no core.
    (
        "/proc/sys/fs/protected_hardlinks",
        Some(FixedFile::Number(1)),
    ),
    ("/proc/sys/fs/suid_dumpable", Some(FixedFile::Number(0))),
    // As many mappings as there is room for, none of them refused for what the others have.
    (
        "/proc/sys/vm/max_map_count",
        Some(FixedFile::Number(i32::MAX.cast_unsigned())),
    ),
    ("/proc/sys/vm/mmap_min_addr", Some(FixedFile::Number(4096))),
    ("/proc/sys/vm/overcommit_memory", Some(FixedFile::Number(1))),
    ("/proc/sysvipc", None),
    ("/proc/sysvipc/msg", Some(FixedFile::SysvIpc(SysvIpc::Msg))),
    ("/proc/sysvipc/sem", Some(FixedFile::SysvIpc(SysvIpc::Sem))),
    ("/proc/sysvipc/shm", Some(FixedFile::SysvIpc(SysvIpc::Shm))),
    (SYS, None),
    (BLOCK_AT, None),
    ("/sys/bus", None),
    ("/sys/bus/event_source", None),
    ("/sys/bus/event_source/devices", None),
    ("/sys/bus/event_source/devices/cpu", None),
    (
        "/sys/bus/event_source/devices/cpu/type",
        Some(FixedFile::EventSource(4)),
    ),
    ("/sys/bus/event_source/devices/software", None),
    (
        "/sys/bus/event_source/devices/software/type",
        Some(FixedFile::EventSource(1)),
    ),
    ("/sys/class", None),
    (NET_AT, None),
    ("/sys/dev", None),
    (BLOCK_LINKS_AT, None),
    ("/sys/devices", None),
    ("/sys/devices/system", None),
    ("/sys/devices/system/cpu", None),
    ("/sys/devices/system/cpu/online", Some(FixedFile::Cpus)),
    ("/sys/devices/system/cpu/possible", Some(FixedFile::Cpus)),
    ("/sys/devices/system/cpu/present", Some(FixedFile::Cpus)),
    ("/sys/fs", None),
    ("/sys/fs/bpf", None),
    (CGROUP_AT, None),
];

/// `/proc/devices`: the major numbers of `/dev`.
const DEVICES: &str = "Character devices:
  1 mem
  5 /dev/tty
  5 /dev/console
  5 /dev/ptmx
 10 misc
136 pts

Block devices:
  7 loop
";

/// The size of Linux's random pool in bits.
pub(crate) const ENTROPY_BITS: i32 = 256;

/// The directory the tree of control groups is mounted on, which is empty but for that.
const CGROUP_AT: &str = "/sys/fs/cgroup";

/// The directories of what is set for the network interfaces.
const CONF_V4_AT: &str = "/proc/sys/net/ipv4/conf";
const CONF_V6_AT: &str = "/proc/sys/net/ipv6/conf";

/// The directory of the network interfaces, and what there is to read of each.
const NET_AT: &str = "/sys/class/net";
/// The last three are there for a `tun` or `tap` interface.
const INTERFACE_FILES: [&str; 14] = [
    "address",
    "broadcast",
    "carrier",
    "flags",
    "ifindex",
    "iflink",
    "mtu",
    "operstate",
    "tx_queue_len",
    "type",
    "uevent",
    "tun_flags",
    "owner",
    "group",
];

/// The directory of the block devices, and that of the links to them by number.
const BLOCK_AT: &str = "/sys/block";
const BLOCK_LINKS_AT: &str = "/sys/dev/block";

const PROC: &str = "/proc";
const SYS: &str = "/sys";

/// One entry of [`FIXED`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) struct Fixed(u16);

impl Fixed {
    fn at(path: &str) -> Option<Self> {
        let index = FIXED.iter().position(|(known, _)| *known == path)?;
        Some(Self(u16::try_from(index).expect("a short table")))
    }

    /// The root of `/sys`.
    pub(crate) fn sys_root() -> Self {
        Self::at(SYS).expect("/sys is listed")
    }

    /// The directory of `/sys` the control groups are mounted on.
    pub(crate) fn cgroup_place() -> Self {
        Self::at(CGROUP_AT).expect("it is listed")
    }

    fn path(self) -> &'static str {
        FIXED[usize::from(self.0)].0
    }

    fn file(self) -> Option<FixedFile> {
        FIXED[usize::from(self.0)].1
    }

    /// The directory an entry is in, and its name there.
    fn split(path: &'static str) -> (&'static str, &'static str) {
        path.rsplit_once('/').expect("an absolute path")
    }

    fn parent(self) -> ProcNode {
        match Self::split(self.path()).0 {
            "" => ProcNode::Fixed(self),
            PROC => ProcNode::Root,
            dir => ProcNode::Fixed(Self::at(dir).expect("every directory is listed")),
        }
    }

    /// The entries of the directory at `dir`.
    fn children(dir: &'static str) -> impl Iterator<Item = Self> {
        (0..FIXED.len())
            .map(|index| Self(u16::try_from(index).expect("a short table")))
            .filter(move |entry| Self::split(entry.path()).0 == dir)
    }

    fn child(dir: &'static str, name: &[u8]) -> Option<Self> {
        Self::children(dir).find(|entry| Self::split(entry.path()).1.as_bytes() == name)
    }
}

/// A version 4 UUID of 16 random bytes, as `/proc/sys/kernel/random/uuid` prints one.
pub(crate) fn uuid(mut random: [u8; 16]) -> Vec<u8> {
    random[6] = random[6] & 0x0f | 0x40;
    random[8] = random[8] & 0x3f | 0x80;
    let hex: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}\n",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    )
    .into_bytes()
}

/// A system-wide file directly under `/proc`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum ProcInfo {
    Cpuinfo,
    Loadavg,
    Meminfo,
    Stat,
    Uptime,
    /// What programs asked for that the kernel does not have; not a file of Linux.
    Unsupported,
    Version,
}

/// A node under `/proc/<pid>`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum PidNode {
    Dir,
    Cmdline,
    Cwd,
    /// Its root directory.
    Root,
    Environ,
    Exe,
    Fds,
    Fd(u32),
    /// `fdinfo`: a file about each descriptor.
    FdInfos,
    FdInfo(u32),
    /// The address space, which the process's runner has: empty unless the process reads its
    /// own, when its runner says what it holds (`nuriteo_maps`).
    Maps,
    /// `mem`: the memory itself, which the process's runner reads and writes.
    Mem,
    /// `smaps`: the same, with what is known of each range.
    Smaps,
    /// `pagemap`: eight bytes for each page, which the process's runner knows.
    Pagemap,
    /// `statm`: the memory figures in pages.
    Statm,
    /// `comm`: the name of the process.
    Comm,
    /// `limits`: its resource limits.
    Limits,
    /// `io`: what it read and wrote.
    Io,
    /// `coredump_filter`: which memory a core dump has.
    CoredumpFilter,
    /// `oom_score`: which process ends first when its control group is out of memory.
    OomScore,
    /// `oom_score_adj`: what is added to that, from -1000 (never) to 1000.
    OomScoreAdj,
    /// `timerslack_ns`: how late the timers of the main thread may be.
    Timerslack,
    /// The auxiliary vector the process's runner told of.
    Auxv,
    Mounts,
    MountInfo,
    /// `ns`: a link for each namespace the process is in.
    Ns,
    NsLink(super::NsKind),
    Stat,
    Status,
    /// `cgroup`: the control group the process is in.
    Cgroup,
    /// The maps of the user namespace the process is in, and whether `setgroups` is allowed
    /// there.
    UidMap,
    GidMap,
    ProjidMap,
    Setgroups,
    /// `timens_offsets`: the clocks of the time namespace its children start in.
    TimensOffsets,
    /// `task`: a directory for each thread.
    Tasks,
    /// A file of a thread's directory, or the directory itself.
    Task(TaskId, TaskFile),
}

/// What is under `/proc/<pid>/task/<tid>`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum TaskFile {
    Dir,
    /// `/proc/<tid>`, which is not listed and has what a process's directory has.
    Whole,
    /// `/proc/<tid>/task`.
    Siblings,
    /// The processes that are children of the thread: here, of its process for the first one.
    Children,
    Io,
    Comm,
    Maps,
    Mem,
    Stat,
    Status,
    /// Where the thread is and the namespaces it is in, which its siblings need not share.
    Cwd,
    Root,
    Mounts,
    MountInfo,
    Ns,
    NsLink(super::NsKind),
}

impl TaskFile {
    fn ordinal(self) -> u64 {
        match self {
            Self::Dir => 0,
            Self::Comm => 1,
            Self::Maps => 2,
            Self::Mem => 3,
            Self::Stat => 4,
            Self::Status => 5,
            Self::Cwd => 6,
            Self::Root => 7,
            Self::Mounts => 8,
            Self::MountInfo => 9,
            Self::Ns => 10,
            Self::Whole => 11,
            Self::Siblings => 12,
            Self::Children => 13,
            Self::Io => 14,
            Self::NsLink(kind) => 16 + kind as u64,
        }
    }
}

/// What is a thread's own. The other files of its directory are those of its process.
const TASK_ENTRIES: [(&[u8], TaskFile); 12] = [
    (b"children", TaskFile::Children),
    (b"comm", TaskFile::Comm),
    (b"cwd", TaskFile::Cwd),
    (b"io", TaskFile::Io),
    (b"maps", TaskFile::Maps),
    (b"mem", TaskFile::Mem),
    (b"mountinfo", TaskFile::MountInfo),
    (b"mounts", TaskFile::Mounts),
    (b"ns", TaskFile::Ns),
    (b"root", TaskFile::Root),
    (b"stat", TaskFile::Stat),
    (b"status", TaskFile::Status),
];

/// What only the directory of a process has.
const OF_PROCESS: [&[u8]; 4] = [
    b"coredump_filter",
    b"task",
    b"timens_offsets",
    b"timerslack_ns",
];

/// What the directory of a thread has that is its process's.
fn shared_entries() -> impl Iterator<Item = &'static (&'static [u8], PidNode)> {
    let own = |name| TASK_ENTRIES.iter().any(|(known, _)| *known == name);
    PID_ENTRIES
        .iter()
        .filter(move |(name, _)| !own(*name) && !OF_PROCESS.contains(name))
}

const INFOS: [(&[u8], ProcInfo); 7] = [
    (b"cpuinfo", ProcInfo::Cpuinfo),
    (b"loadavg", ProcInfo::Loadavg),
    (b"meminfo", ProcInfo::Meminfo),
    (b"stat", ProcInfo::Stat),
    (b"unsupported", ProcInfo::Unsupported),
    (b"uptime", ProcInfo::Uptime),
    (b"version", ProcInfo::Version),
];

const PID_ENTRIES: [(&[u8], PidNode); 32] = [
    (b"auxv", PidNode::Auxv),
    (b"cgroup", PidNode::Cgroup),
    (b"cmdline", PidNode::Cmdline),
    (b"comm", PidNode::Comm),
    (b"coredump_filter", PidNode::CoredumpFilter),
    (b"oom_score", PidNode::OomScore),
    (b"oom_score_adj", PidNode::OomScoreAdj),
    (b"cwd", PidNode::Cwd),
    (b"environ", PidNode::Environ),
    (b"exe", PidNode::Exe),
    (b"fd", PidNode::Fds),
    (b"fdinfo", PidNode::FdInfos),
    (b"gid_map", PidNode::GidMap),
    (b"io", PidNode::Io),
    (b"limits", PidNode::Limits),
    (b"maps", PidNode::Maps),
    (b"mem", PidNode::Mem),
    (b"mountinfo", PidNode::MountInfo),
    (b"mounts", PidNode::Mounts),
    (b"ns", PidNode::Ns),
    (b"pagemap", PidNode::Pagemap),
    (b"projid_map", PidNode::ProjidMap),
    (b"root", PidNode::Root),
    (b"setgroups", PidNode::Setgroups),
    (b"smaps", PidNode::Smaps),
    (b"stat", PidNode::Stat),
    (b"statm", PidNode::Statm),
    (b"status", PidNode::Status),
    (b"task", PidNode::Tasks),
    (b"timens_offsets", PidNode::TimensOffsets),
    (b"timerslack_ns", PidNode::Timerslack),
    (b"uid_map", PidNode::UidMap),
];

/// The links to who reads them, which are in every `/proc`.
const OWN_LINKS: [ProcNode; 2] = [ProcNode::SelfLink, ProcNode::ThreadSelfLink];

/// `hidepid=invisible`: a process that is hidden is not there by name.
const HIDE_NAMES: u8 = 2;
/// `hidepid=ptraceable`: nor for the group of `gid`.
pub(crate) const HIDE_ALL: u8 = 4;

/// Linux `USER_HZ`: the tick rate `/proc` reports times in.
const USER_HZ: i64 = 100;

/// The kernel cannot see how much memory a runner uses, so every live process reports this
/// footprint, in KiB: enough for `ps` and `top` to show a user process rather than a kernel
/// thread.
const NOMINAL_VM_KB: u64 = 65_536;
const NOMINAL_RSS_KB: u64 = 16_384;
const PAGE_KB: u64 = 4;

/// Mount flags `/proc/mounts` spells out after `rw`, in Linux `show_mnt_opts` order.
const MOUNT_OPTIONS: [(i64, &str); 7] = [
    (statfs::ST_NOSUID, "nosuid"),
    (statfs::ST_NODEV, "nodev"),
    (statfs::ST_NOEXEC, "noexec"),
    (statfs::ST_NOATIME, "noatime"),
    (statfs::ST_NODIRATIME, "nodiratime"),
    (statfs::ST_RELATIME, "relatime"),
    (statfs::ST_NOSYMFOLLOW, "nosymfollow"),
];

/// Host facts `/proc` files and `sysinfo` report.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct SystemInfo {
    pub(crate) cpus: u32,
    pub(crate) memory: u64,
    /// Bytes held by files in memory-backed filesystems.
    pub(crate) used: u64,
    /// Monotonic time now, which starts at boot.
    pub(crate) uptime: Timespec,
    pub(crate) processes: usize,
    /// Bytes the runners of programs hold for them.
    pub(crate) resident: u64,
    /// CPU time programs have used since boot.
    pub(crate) busy: CpuTime,
    /// The load averages over one, five and fifteen minutes.
    pub(crate) load: [f64; 3],
    /// Threads that run a program now.
    pub(crate) running: usize,
    /// Threads with no call parked, those the host drives itself among them, and all threads.
    pub(crate) awake: usize,
    pub(crate) threads: usize,
    /// The pid or task id given last.
    pub(crate) last_id: u32,
}

impl SystemInfo {
    /// Bytes neither files in memory nor programs hold.
    pub(crate) fn free(&self) -> u64 {
        self.memory
            .saturating_sub(self.used)
            .saturating_sub(self.resident)
    }

    /// `(user, system, idle)` in ticks, of all CPUs: what programs used and the rest of the
    /// time.
    fn cpu_ticks(&self) -> (i64, i64, i64) {
        let all = ticks(self.uptime) * i64::from(self.cpus);
        let user = ticks(self.busy.user()).min(all);
        let system = ticks(self.busy.system).min(all - user);
        (user, system, all - user - system)
    }
}

/// A load average as `sysinfo` has it: fixed point with 16 bits of fraction.
pub(crate) fn fixed_load(load: f64) -> u64 {
    // A load is not negative and far below 2^48.
    #[expect(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "a small positive number"
    )]
    let fixed = (load * 65536.0).round() as u64;
    fixed
}

impl ProcNode {
    /// Whether this is `/proc/cpuinfo`, which reads differently by the machine of the reader.
    pub(crate) fn is_cpuinfo(self) -> bool {
        self == Self::Info(ProcInfo::Cpuinfo)
    }

    /// `/proc/<pid>/maps`, or `smaps`.
    pub(crate) fn maps_of(pid: Pid, detailed: bool) -> Self {
        let node = if detailed {
            PidNode::Smaps
        } else {
            PidNode::Maps
        };
        Self::Pid(pid, node)
    }

    /// Whether this tells what is in the memory of a process, which one that ended has not.
    pub(crate) fn is_of_memory(self) -> bool {
        let strings = matches!(
            self,
            Self::Pid(_, PidNode::Cmdline | PidNode::Environ | PidNode::Auxv)
        );
        strings || self.maps().is_some()
    }

    pub(crate) fn is_detailed(self) -> bool {
        matches!(self, Self::Pid(_, PidNode::Smaps))
    }

    /// The process whose `/proc/<pid>/maps` or `smaps`, or that of a thread, this is.
    pub(crate) fn maps(self) -> Option<Pid> {
        match self {
            Self::Pid(pid, PidNode::Maps | PidNode::Smaps | PidNode::Task(_, TaskFile::Maps)) => {
                Some(pid)
            }
            _ => None,
        }
    }

    /// The process whose `/proc/<pid>/mem` or `pagemap`, or `mem` of a thread, this is.
    pub(crate) fn memory(self) -> Option<Pid> {
        match self {
            Self::Pid(pid, PidNode::Mem | PidNode::Pagemap | PidNode::Task(_, TaskFile::Mem)) => {
                Some(pid)
            }
            _ => None,
        }
    }

    /// Whether this is a `/proc/<pid>/pagemap`, which `memory` has too.
    pub(crate) fn is_pagemap(self) -> bool {
        matches!(self, Self::Pid(_, PidNode::Pagemap))
    }

    pub(crate) fn parent(self) -> Self {
        match self {
            Self::Root
            | Self::SelfLink
            | Self::ThreadSelfLink
            | Self::MountsLink
            | Self::Info(_)
            | Self::Pid(_, PidNode::Dir) => Self::Root,
            Self::Pid(pid, PidNode::Fd(_)) => Self::Pid(pid, PidNode::Fds),
            Self::Pid(pid, PidNode::FdInfo(_)) => Self::Pid(pid, PidNode::FdInfos),
            Self::Pid(pid, PidNode::NsLink(_)) => Self::Pid(pid, PidNode::Ns),
            Self::Pid(pid, PidNode::Task(_, TaskFile::Dir)) => Self::Pid(pid, PidNode::Tasks),
            Self::Pid(_, PidNode::Task(_, TaskFile::Whole)) => Self::Root,
            Self::Pid(pid, PidNode::Task(id, TaskFile::Siblings)) => {
                Self::Pid(pid, PidNode::Task(id, TaskFile::Whole))
            }
            Self::Pid(pid, PidNode::Task(id, TaskFile::NsLink(_))) => {
                Self::Pid(pid, PidNode::Task(id, TaskFile::Ns))
            }
            Self::Pid(pid, PidNode::Task(id, _)) => {
                Self::Pid(pid, PidNode::Task(id, TaskFile::Dir))
            }
            Self::Pid(pid, _) => Self::Pid(pid, PidNode::Dir),
            Self::Fixed(fixed) => fixed.parent(),
            // The directory above a group's is known to the table of groups; see
            // [`Walker::proc_parent`]. This is the root of the tree.
            Self::Cgroup(_, CgFile::Dir) => Self::Cgroup(crate::task::cgroup::ROOT, CgFile::Dir),
            Self::Cgroup(group, _) => Self::Cgroup(group, CgFile::Dir),
            Self::Interface(_, 0) => Self::Fixed(Fixed::at(NET_AT).expect("it is listed")),
            Self::Interface(index, _) => Self::Interface(index, 0),
            Self::Block(_, BlockFile::DIR) => {
                Self::Fixed(Fixed::at(BLOCK_AT).expect("it is listed"))
            }
            Self::Block(number, file) => Self::Block(number, file.parent()),
            Self::BlockLink(_) => Self::Fixed(Fixed::at(BLOCK_LINKS_AT).expect("it is listed")),
            Self::Conf(v4, _, 0) => {
                let at = if v4 { CONF_V4_AT } else { CONF_V6_AT };
                Self::Fixed(Fixed::at(at).expect("it is listed"))
            }
            Self::Conf(v4, of, _) => Self::Conf(v4, of, 0),
            Self::Queues(ns) | Self::Queue(ns, _) => Self::Queues(ns),
            Self::Ns(..) => self,
        }
    }

    /// Whether this is the file whose content its opener makes: a random UUID.
    pub(crate) fn is_uuid(self) -> bool {
        matches!(self, Self::Fixed(fixed) if fixed.file() == Some(FixedFile::Uuid))
    }

    /// Which file of `/proc/sysvipc` this is: its opener lists what is in it.
    pub(crate) fn sysvipc(self) -> Option<SysvIpc> {
        match self {
            Self::Fixed(fixed) => match fixed.file() {
                Some(FixedFile::SysvIpc(of)) => Some(of),
                _ => None,
            },
            _ => None,
        }
    }

    /// Whether this is the list of the keys (`Some(true)`), or of whom they are charged to.
    pub(crate) fn lists_keys(self) -> Option<bool> {
        match self {
            Self::Fixed(fixed) => match fixed.file() {
                Some(FixedFile::Keys) => Some(true),
                Some(FixedFile::KeyUsers) => Some(false),
                _ => None,
            },
            _ => None,
        }
    }

    /// Whether this is under `/proc/sys`. The mode bits hold for root too there: what has no
    /// bit to write nobody writes, and the others only root does, whatever it is capable of.
    pub(crate) fn is_setting(self) -> bool {
        match self {
            Self::Fixed(fixed) => fixed.path().starts_with("/proc/sys/"),
            Self::Conf(..) => true,
            _ => false,
        }
    }

    /// The root of `/sys`.
    pub(crate) fn sys_root() -> Self {
        Self::Fixed(Fixed::sys_root())
    }

    /// Whether this is an entry of a `/proc/<pid>/fd`.
    pub(crate) fn is_descriptor(self) -> bool {
        matches!(self, Self::Pid(_, PidNode::Fd(_)))
    }

    /// Whether this is a directory there is only for something to be mounted on.
    pub(crate) fn is_mount_place(self) -> bool {
        self == Self::Fixed(Fixed::cgroup_place())
    }

    /// Whether nothing is made or removed here, whatever the mode bits let one do.
    pub(crate) fn is_immutable(self) -> bool {
        matches!(
            self,
            Self::Ns(..)
                | Self::Pid(
                    _,
                    PidNode::Dir | PidNode::Task(_, TaskFile::Dir | TaskFile::Whole)
                )
        )
    }

    /// The process it is about.
    pub(crate) fn process(self) -> Option<Pid> {
        match self {
            Self::Pid(pid, _) => Some(pid),
            _ => None,
        }
    }

    /// What a write to this file changes; `None` for one that takes none.
    pub(crate) fn changes(self) -> Option<Change> {
        let fixed = match self {
            Self::Fixed(fixed) => fixed,
            Self::Pid(pid, PidNode::CoredumpFilter) => return Some(Change::CoreFilter(pid)),
            Self::Pid(pid, PidNode::OomScoreAdj) => return Some(Change::OomAdj(pid)),
            Self::Pid(pid, PidNode::Comm) => return Some(Change::Comm(pid, TaskId::main(pid))),
            Self::Pid(pid, PidNode::Task(id, TaskFile::Comm)) => {
                return Some(Change::Comm(pid, id));
            }
            Self::Pid(pid, PidNode::UidMap) => return Some(Change::IdMap(pid, IdKind::User)),
            Self::Pid(pid, PidNode::GidMap) => return Some(Change::IdMap(pid, IdKind::Group)),
            Self::Pid(pid, PidNode::Setgroups) => return Some(Change::Setgroups(pid)),
            Self::Pid(pid, PidNode::TimensOffsets) => return Some(Change::Clocks(pid)),
            Self::Conf(v4, of, file) if file > 0 => return Some(Change::Conf(v4, of, file)),
            _ => return None,
        };
        match fixed.file()? {
            FixedFile::Settings(settings) => Some(Change::Settings(settings)),
            FixedFile::UserLimit(setting) => Some(Change::UserLimit(setting)),
            FixedFile::UtsName(which) => Some(Change::UtsName(which)),
            FixedFile::CorePattern => Some(Change::CorePattern),
            FixedFile::NsLastPid => Some(Change::LastPid),
            FixedFile::PingGroups => Some(Change::PingGroups),
            FixedFile::IpForward => Some(Change::Conf(true, ConfOf::All, Conf::FORWARDING_V4)),
            FixedFile::DropCaches => Some(Change::DropCaches),
            _ => None,
        }
    }

    pub(crate) fn name(self) -> Vec<u8> {
        match self {
            Self::Root => Vec::new(),
            Self::SelfLink => b"self".to_vec(),
            Self::ThreadSelfLink => b"thread-self".to_vec(),
            Self::MountsLink => b"mounts".to_vec(),
            Self::Info(info) => INFOS
                .iter()
                .find(|(_, known)| *known == info)
                .map(|(name, _)| name.to_vec())
                .expect("every info file is listed"),
            Self::Fixed(fixed) => Fixed::split(fixed.path()).1.as_bytes().to_vec(),
            Self::Cgroup(_, file) => file.name().as_bytes().to_vec(),
            // The name of its directory is known to its namespace; see [`Walker::proc_name`].
            // A queue's name is known to the table of them; see [`Walker::proc_name`].
            Self::Interface(_, 0)
            | Self::Conf(_, ConfOf::Device(_), 0)
            | Self::Queues(_)
            | Self::Queue(..)
            | Self::Ns(..) => Vec::new(),
            Self::Conf(_, ConfOf::All, 0) => b"all".to_vec(),
            Self::Conf(_, ConfOf::Default, 0) => b"default".to_vec(),
            Self::Conf(v4, _, file) => Conf::file(v4, file).as_bytes().to_vec(),
            Self::Block(number, BlockFile::DIR) => disk_name(number).into_bytes(),
            Self::Block(_, file) => file.name().as_bytes().to_vec(),
            Self::BlockLink(number) => disk_number(number).into_bytes(),
            Self::Interface(_, file) => INTERFACE_FILES[usize::from(file) - 1].as_bytes().to_vec(),
            Self::Pid(pid, PidNode::Dir) => pid.as_u32().to_string().into_bytes(),
            Self::Pid(_, PidNode::Fd(fd) | PidNode::FdInfo(fd)) => fd.to_string().into_bytes(),
            Self::Pid(_, PidNode::NsLink(kind) | PidNode::Task(_, TaskFile::NsLink(kind))) => {
                kind.entry().as_bytes().to_vec()
            }
            Self::Pid(_, PidNode::Task(id, TaskFile::Dir | TaskFile::Whole)) => {
                id.as_u32().to_string().into_bytes()
            }
            Self::Pid(_, PidNode::Task(_, TaskFile::Siblings)) => b"task".to_vec(),
            Self::Pid(_, PidNode::Task(_, file)) => TASK_ENTRIES
                .iter()
                .find(|(_, known)| *known == file)
                .map(|(name, _)| name.to_vec())
                .expect("every file of a thread is listed"),
            Self::Pid(_, node) => PID_ENTRIES
                .iter()
                .find(|(_, known)| *known == node)
                .map(|(name, _)| name.to_vec())
                .expect("every pid entry is listed"),
        }
    }

    fn kind(self) -> FileType {
        match self {
            Self::Root
            | Self::Pid(
                _,
                PidNode::Dir
                | PidNode::Fds
                | PidNode::FdInfos
                | PidNode::Ns
                | PidNode::Tasks
                | PidNode::Task(
                    _,
                    TaskFile::Dir | TaskFile::Ns | TaskFile::Whole | TaskFile::Siblings,
                ),
            ) => FileType::Directory,
            Self::Fixed(fixed) if fixed.file().is_none() => FileType::Directory,
            Self::Fixed(_) => FileType::Regular,
            Self::Cgroup(_, file) => file.kind(),
            Self::Interface(_, 0) | Self::Conf(_, _, 0) | Self::Queues(_) => FileType::Directory,
            Self::Interface(..) | Self::Conf(..) | Self::Queue(..) | Self::Ns(..) => {
                FileType::Regular
            }
            Self::Block(_, file) => file.kind(),
            Self::SelfLink
            | Self::ThreadSelfLink
            | Self::MountsLink
            | Self::BlockLink(_)
            | Self::Pid(
                _,
                PidNode::Cwd
                | PidNode::Root
                | PidNode::Exe
                | PidNode::Fd(_)
                | PidNode::NsLink(_)
                | PidNode::Task(_, TaskFile::Cwd | TaskFile::Root | TaskFile::NsLink(_)),
            ) => FileType::Symlink,
            Self::Info(_)
            | Self::Pid(
                _,
                PidNode::Cmdline
                | PidNode::Environ
                | PidNode::Auxv
                | PidNode::Maps
                | PidNode::Mem
                | PidNode::Smaps
                | PidNode::Pagemap
                | PidNode::Mounts
                | PidNode::MountInfo
                | PidNode::Stat
                | PidNode::Statm
                | PidNode::Comm
                | PidNode::Limits
                | PidNode::Io
                | PidNode::Timerslack
                | PidNode::CoredumpFilter
                | PidNode::OomScore
                | PidNode::OomScoreAdj
                | PidNode::FdInfo(_)
                | PidNode::Status
                | PidNode::Cgroup
                | PidNode::UidMap
                | PidNode::GidMap
                | PidNode::ProjidMap
                | PidNode::Setgroups
                | PidNode::TimensOffsets
                | PidNode::Task(..),
            ) => FileType::Regular,
        }
    }

    /// The process whose directory it is.
    pub(crate) fn process_dir(self) -> Option<Pid> {
        match self {
            Self::Pid(pid, PidNode::Dir) => Some(pid),
            _ => None,
        }
    }

    pub(super) fn ino(self) -> u64 {
        match self {
            Self::Root => 1,
            Self::SelfLink => 2,
            Self::ThreadSelfLink => 0x800,
            Self::MountsLink => 3,
            Self::Info(info) => 4 + info as u64,
            Self::Fixed(fixed) => 0x1000 + u64::from(fixed.0),
            Self::Queues(_) => 0x1800_0000,
            Self::Queue(_, id) => 0x1800_0001 + id,
            Self::Block(number, file) => 0x1900_0000 + (u64::from(number) << 8) + file.ordinal(),
            Self::BlockLink(number) => 0x1a00_0000 + u64::from(number),
            Self::Ns(_, ino) => ino,
            Self::Conf(v4, of, file) => {
                let of = match of {
                    ConfOf::All => 0,
                    ConfOf::Default => 1,
                    ConfOf::Device(index) => 2 + u64::from(index),
                };
                0x1400_0000 + (of << 8) + (u64::from(!v4) << 7) + u64::from(file)
            }
            Self::Interface(index, file) => 0x1000_0000 + (u64::from(index) << 8) + u64::from(file),
            Self::Cgroup(group, file) => 0x2000_0000 + (u64::from(group) << 8) + file.ordinal(),
            Self::Pid(pid, node) => {
                let tag = match node {
                    PidNode::Fd(fd) => 0x8000_0000 | u64::from(fd),
                    // A descriptor is below a million.
                    PidNode::FdInfo(fd) => 0xc000_0000 | u64::from(fd),
                    // An id has 22 bits.
                    PidNode::Task(id, file) => {
                        0x4000_0000 | file.ordinal() << 24 | u64::from(id.as_u32())
                    }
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
            Self::FdInfos => 0x10f,
            Self::FdInfo(_) => 0x110,
            Self::Limits => 0x112,
            Self::Io => 0x113,
            Self::Stat => 6,
            Self::Environ => 7,
            Self::Mounts => 8,
            Self::MountInfo => 0x109,
            Self::Status => 9,
            Self::Maps => 10,
            Self::Smaps => 0x103,
            Self::Pagemap => 0x10d,
            Self::Auxv => 11,
            Self::Statm => 12,
            Self::Comm => 13,
            Self::Timerslack => 0x102,
            Self::Mem => 0x104,
            Self::CoredumpFilter => 0x105,
            Self::OomScore => 0x111,
            Self::OomScoreAdj => 0x10e,
            Self::Ns => 14,
            Self::Cgroup => 15,
            Self::UidMap => 0x10a,
            Self::GidMap => 0x10b,
            Self::ProjidMap => 0x106,
            Self::Setgroups => 0x107,
            Self::TimensOffsets => 0x108,
            Self::Root => 0x10c,
            Self::Tasks => 0x100,
            Self::Task(..) => 0x101,
            Self::NsLink(kind) => 16 + kind as u64,
        }
    }
}

fn parse_number(name: &[u8]) -> Option<u32> {
    let canonical = name == b"0" || !name.starts_with(b"0");
    if name.is_empty() || !canonical || name.len() > 10 || !name.iter().all(u8::is_ascii_digit) {
        return None;
    }
    std::str::from_utf8(name).ok()?.parse().ok()
}

impl Walker<'_> {
    /// The directory above `node`.
    pub(super) fn proc_parent(&self, node: ProcNode) -> ProcNode {
        match node {
            ProcNode::Cgroup(group, CgFile::Dir) => {
                self.cg_parent(group).unwrap_or_else(|| node.parent())
            }
            _ => node.parent(),
        }
    }

    /// The name of `node` in the directory above it.
    pub(super) fn proc_name(&self, mount: MountId, node: ProcNode) -> Vec<u8> {
        match node {
            ProcNode::Cgroup(group, CgFile::Dir) => self.cg_name(group),
            ProcNode::Interface(index, 0) | ProcNode::Conf(_, ConfOf::Device(index), 0) => self
                .own_net()
                .interfaces()
                .iter()
                .find(|known| known.index == index)
                .map_or_else(Vec::new, |known| known.name.clone().into_bytes()),
            ProcNode::Queue(_, id) => self.queue(id).map_or_else(Vec::new, |(name, _)| name),
            // A process by its number in the namespace this `/proc` is of.
            ProcNode::Pid(pid, PidNode::Dir) => self
                .viewer(mount)
                .number(pid.as_u32())
                .to_string()
                .into_bytes(),
            _ => node.name(),
        }
    }

    /// The PID namespace whose processes the `/proc` that `mount` is one of shows, each by its
    /// number there: that of whoever mounted it.
    pub(super) fn viewer(&self, mount: MountId) -> Rc<PidNs> {
        let of = self.vfs.view(mount).pid_ns.clone();
        of.unwrap_or_else(|| Rc::clone(&self.tasks.get(Pid::INIT).expect("init lives").pid_ns))
    }

    /// The PID namespace of the reader, whose numbers the files outside `/proc` have.
    pub(super) fn reader(&self) -> Rc<PidNs> {
        let reader = self
            .tasks
            .get(self.pid)
            .or_else(|| self.tasks.get(Pid::INIT));
        Rc::clone(&reader.expect("init lives").pid_ns)
    }

    /// Whether the `/proc` of `mount` keeps the process `pid` from the reader, as `hidepid` of
    /// `least` or more asks: one of another user, whom the reader may not look into.
    pub(super) fn is_hidden(&self, mount: MountId, pid: Pid, least: u8) -> bool {
        let view = self.vfs.view(mount);
        if view.hide < least || (view.hide != HIDE_ALL && self.cred.in_group(view.gid)) {
            return false;
        }
        let Some(process) = self.process(pid) else {
            return false;
        };
        !self.may_look_into(process)
    }

    /// Linux `ptrace_may_access` with the ids file access is checked by.
    fn may_look_into(&self, process: &Process) -> bool {
        if process.pid == self.pid {
            return true;
        }
        // A Landlock domain keeps its threads from what is not under it.
        let domains = (self.tasks.domain(self.pid), self.tasks.domain(process.pid));
        if let (Some(mine), Some(theirs)) = domains
            && !mine.reaches(theirs)
        {
            return false;
        }
        let (me, them) = (&self.cred, &process.cred);
        let same = [them.uid, them.suid, them.ruid] == [me.fsuid; 3]
            && [them.gid, them.sgid, them.rgid] == [me.fsgid; 3]
            && process.dumpable;
        same || me.can_in(&them.user_ns, crate::task::caps::cap::SYS_PTRACE)
    }

    /// What tells of the changes of the file `node`, when something does.
    pub(crate) fn bell_of(&self, node: ProcNode) -> Option<BellKey> {
        let mounts = |pid, thread| {
            let process = self.process(pid).filter(|process| !process.is_zombie())?;
            Some(BellKey::Mounts(self.tasks.mnt_of(process, thread).ino))
        };
        match node {
            ProcNode::Cgroup(_, CgFile::Dir) | ProcNode::Interface(_, 0) => None,
            ProcNode::Cgroup(..) | ProcNode::Interface(..) => Some(BellKey::Node(node)),
            ProcNode::Fixed(fixed) => match fixed.file()? {
                FixedFile::UtsName(which) => Some(BellKey::Name(which)),
                _ if fixed.path().starts_with("/sys/") => Some(BellKey::Node(node)),
                _ => None,
            },
            ProcNode::Pid(pid, PidNode::Mounts | PidNode::MountInfo) => mounts(pid, None),
            ProcNode::Pid(pid, PidNode::Task(id, TaskFile::Mounts | TaskFile::MountInfo)) => {
                mounts(pid, Some(id))
            }
            _ => None,
        }
    }

    /// The files of an interface, by the numbers they have in its directory.
    fn interface_files(&self, index: u32) -> Vec<(u8, &'static str)> {
        let Some(device) = self.own_net().device(index) else {
            return Vec::new();
        };
        let files = (1..).zip(INTERFACE_FILES);
        files
            .filter(|(_, name)| device.attribute(name).is_some())
            .collect()
    }

    /// The network namespace of the thread that reads, whose interfaces `/sys/class/net` and
    /// `/proc/sys/net` show.
    fn own_net(&self) -> Rc<crate::socket::netif::NetNs> {
        let task = self.tasks.task(self.task);
        let spaces = task.map_or_else(|| self.tasks.spaces_of(self.pid), |task| &task.ns);
        Rc::clone(&spaces.net)
    }

    /// What is set for an interface of the reader's namespace, or for all of them.
    fn conf(&self, v4: bool, of: ConfOf, file: u8) -> Vec<u8> {
        let conf = self.own_net().conf_of(of);
        conf.map_or_else(Vec::new, |conf| {
            format!("{}\n", conf.get(v4, file)).into_bytes()
        })
    }

    /// Whether the reader is in a namespace that the value under `/proc/sys` is of, or above
    /// it, so that its root may change it: one of the IPC namespace, the last pid of the PID
    /// namespace, or the groups of the network namespace. The other values are the machine's.
    pub(super) fn owns_setting(&self, node: ProcNode) -> bool {
        if Some(self.cred.uid) != self.cred.root() {
            return false;
        }
        let of = match node.changes() {
            Some(Change::Settings(settings)) if settings.iter().all(|one| one.of_ipc()) => {
                self.tasks.spaces_of(self.pid).ipc.owner.clone()
            }
            Some(Change::LastPid) => self.reader().owner.clone(),
            Some(Change::PingGroups | Change::Conf(..)) => self.own_net().owner.clone(),
            _ => crate::task::userns::UserNsRef::BOOT,
        };
        self.cred.user_ns.holds(&of)
    }

    /// The inode number of `node`: another for each process that has an id in turn. Its number
    /// is above the 22 bits of the id, and in the low half too: programs keep an inode in an
    /// `int`.
    fn proc_ino(&self, node: ProcNode) -> u64 {
        let generation = match node {
            ProcNode::Pid(pid, _) => self.tasks.get(pid).map_or(0, |process| process.generation),
            _ => 0,
        };
        {
            let generation = u64::from(generation & 0x1ff);
            node.ino() ^ (generation << 54) ^ (generation << 8)
        }
    }

    fn process(&self, pid: Pid) -> Option<&Process> {
        self.tasks.get(pid)
    }

    /// The root of the user namespace the network namespace of the reader belongs to.
    fn net_owner(&self) -> Cred {
        let ns = self.own_net();
        let root = |kind| ns.owner.known(kind, 0).unwrap_or(0);
        Cred {
            uid: root(IdKind::User),
            gid: root(IdKind::Group),
            ..Cred::ROOT
        }
    }

    pub(super) fn proc_attr(&self, mount: MountId, node: ProcNode) -> Attr {
        let owner = match node {
            ProcNode::Pid(pid, _) => self
                .process(pid)
                .map_or(Cred::ROOT, |process| process.cred.clone()),
            ProcNode::Queue(_, id) => self.queue(id).map_or(Cred::ROOT, |(_, queue)| {
                let queue = queue.borrow();
                Cred {
                    uid: queue.uid,
                    gid: queue.gid,
                    ..Cred::ROOT
                }
            }),
            ProcNode::Cgroup(group, file) => {
                let owner = self.cg_owner(group, file);
                Cred {
                    uid: owner.uid,
                    gid: owner.gid,
                    ..Cred::ROOT
                }
            }
            // What is set of the network is root's of the user namespace that made the
            // network namespace.
            ProcNode::Conf(..) => self.net_owner(),
            ProcNode::Fixed(_)
                if matches!(node.changes(), Some(Change::PingGroups | Change::Conf(..))) =>
            {
                self.net_owner()
            }
            ProcNode::Root
            | ProcNode::SelfLink
            | ProcNode::ThreadSelfLink
            | ProcNode::MountsLink
            | ProcNode::Info(_)
            | ProcNode::Fixed(_)
            | ProcNode::Interface(..)
            | ProcNode::Block(..)
            | ProcNode::BlockLink(_)
            | ProcNode::Ns(..)
            | ProcNode::Queues(_) => Cred::ROOT,
        };
        let kind = node.kind();
        let perm = match node {
            ProcNode::Root
            | ProcNode::Pid(
                _,
                PidNode::Dir
                | PidNode::Tasks
                | PidNode::Task(_, TaskFile::Dir | TaskFile::Whole | TaskFile::Siblings),
            ) => 0o555,
            ProcNode::Fixed(fixed) if fixed.file().is_none() => 0o555,
            ProcNode::Fixed(_) if node.changes() == Some(Change::DropCaches) => 0o200,
            ProcNode::Fixed(_) if node.changes().is_some() => 0o644,
            ProcNode::Fixed(_) => 0o444,
            ProcNode::Cgroup(group, file) => self.cg_owner(group, file).perm,
            ProcNode::Interface(_, 0) => 0o755,
            ProcNode::Conf(_, _, 0) => 0o555,
            ProcNode::Conf(..) => 0o644,
            ProcNode::Queues(_) => 0o1777,
            ProcNode::Queue(_, id) => self.queue(id).map_or(0, |(_, queue)| queue.borrow().mode),
            ProcNode::Interface(..) | ProcNode::Ns(..) => 0o444,
            ProcNode::Block(..) if node.kind() == FileType::Directory => 0o755,
            ProcNode::Block(..) => 0o444,
            ProcNode::BlockLink(_) => 0o777,
            ProcNode::Pid(
                _,
                PidNode::UidMap
                | PidNode::GidMap
                | PidNode::ProjidMap
                | PidNode::Setgroups
                | PidNode::TimensOffsets,
            ) => 0o644,
            ProcNode::SelfLink
            | ProcNode::ThreadSelfLink
            | ProcNode::MountsLink
            | ProcNode::Pid(
                _,
                PidNode::Cwd
                | PidNode::Root
                | PidNode::Exe
                | PidNode::NsLink(_)
                | PidNode::Task(_, TaskFile::Cwd | TaskFile::Root | TaskFile::NsLink(_)),
            ) => 0o777,
            ProcNode::Pid(_, PidNode::Ns | PidNode::Task(_, TaskFile::Ns)) => 0o511,
            ProcNode::Pid(
                _,
                PidNode::Environ
                | PidNode::Auxv
                | PidNode::Pagemap
                | PidNode::Io
                | PidNode::Task(_, TaskFile::Io),
            ) => 0o400,
            ProcNode::Pid(_, PidNode::Comm | PidNode::Task(_, TaskFile::Comm)) => 0o644,
            ProcNode::Pid(_, PidNode::Mem | PidNode::Task(_, TaskFile::Mem)) => 0o600,
            ProcNode::Info(_)
            | ProcNode::Pid(
                _,
                PidNode::Cmdline
                | PidNode::Maps
                | PidNode::Smaps
                | PidNode::Mounts
                | PidNode::MountInfo
                | PidNode::Stat
                | PidNode::OomScore
                | PidNode::Statm
                | PidNode::Limits
                | PidNode::Timerslack
                | PidNode::Status
                | PidNode::Cgroup
                | PidNode::Task(..),
            ) => 0o444,
            ProcNode::Pid(_, PidNode::CoredumpFilter | PidNode::OomScoreAdj) => 0o644,
            ProcNode::Pid(_, PidNode::Fds) => 0o500,
            // For those who may look into the process, whoever that is.
            ProcNode::Pid(pid, PidNode::FdInfos | PidNode::FdInfo(_))
                if !(self.process(pid)).is_some_and(|process| self.may_look_into(process)) =>
            {
                0
            }
            ProcNode::Pid(_, PidNode::FdInfos) => 0o555,
            ProcNode::Pid(_, PidNode::FdInfo(_)) => 0o444,
            ProcNode::Pid(pid, PidNode::Fd(fd)) => self.fd_link_perm(pid, fd),
        };
        let boot = self.vfs.boot;
        Attr {
            kind,
            perm,
            uid: owner.uid,
            gid: owner.gid,
            nlink: match node {
                // A group that was removed: its directory is of no name any more.
                ProcNode::Cgroup(group, _) if !self.cg_exists(group) => 0,
                // Its own two and the `..` of each thread's.
                ProcNode::Pid(pid, PidNode::Tasks | PidNode::Task(_, TaskFile::Siblings)) => {
                    self.process(pid).map_or(2, |process| {
                        2 + u32::try_from(process.tasks.len()).unwrap_or(u32::MAX - 2)
                    })
                }
                _ if kind == FileType::Directory => 2,
                _ => 1,
            },
            size: 0,
            blocks: 0,
            blksize: 1024,
            rdev: DevNumber::NONE,
            ino: self.proc_ino(node),
            mount,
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

    pub(super) fn proc_entry(
        &self,
        mount: MountId,
        node: ProcNode,
        name: &[u8],
    ) -> Option<ProcNode> {
        match node {
            ProcNode::Root => {
                if name == b"self" {
                    return Some(ProcNode::SelfLink);
                }
                if name == b"thread-self" {
                    return Some(ProcNode::ThreadSelfLink);
                }
                if !self.vfs.view(mount).pids_only {
                    if name == b"mounts" {
                        return Some(ProcNode::MountsLink);
                    }
                    if let Some((_, info)) = INFOS.iter().find(|(known, _)| *known == name) {
                        return Some(ProcNode::Info(*info));
                    }
                    if let Some(fixed) = Fixed::child(PROC, name) {
                        return Some(ProcNode::Fixed(fixed));
                    }
                }
                let number = self.viewer(mount).named(parse_number(name)?);
                let of = self.tasks.pid_of(TaskId::from_raw(number));
                if of.is_some_and(|pid| self.is_hidden(mount, pid, HIDE_NAMES)) {
                    return None;
                }
                if self.process(Pid::new(number)).is_some() {
                    return Some(ProcNode::Pid(Pid::new(number), PidNode::Dir));
                }
                // A thread is there by its number too, though it is not listed.
                let id = TaskId::from_raw(number);
                let pid = self.tasks.pid_of(id)?;
                Some(ProcNode::Pid(pid, PidNode::Task(id, TaskFile::Whole)))
            }
            ProcNode::Pid(pid, PidNode::Dir) => {
                self.process(pid)?;
                PID_ENTRIES
                    .iter()
                    .find(|(known, _)| *known == name)
                    .map(|(_, entry)| ProcNode::Pid(pid, *entry))
            }
            ProcNode::Pid(pid, PidNode::Ns) => {
                self.process(pid)?;
                super::NsKind::ALL
                    .into_iter()
                    .find(|kind| kind.entry().as_bytes() == name)
                    .map(|kind| ProcNode::Pid(pid, PidNode::NsLink(kind)))
            }
            ProcNode::Pid(pid, PidNode::Fds) => {
                let fd = parse_number(name)?;
                self.process(pid)?.fds.get(crate::abi::Fd::new(fd)).ok()?;
                Some(ProcNode::Pid(pid, PidNode::Fd(fd)))
            }
            ProcNode::Pid(pid, PidNode::FdInfos) => {
                let fd = parse_number(name)?;
                self.process(pid)?.fds.get(crate::abi::Fd::new(fd)).ok()?;
                Some(ProcNode::Pid(pid, PidNode::FdInfo(fd)))
            }
            ProcNode::Pid(pid, PidNode::Tasks | PidNode::Task(_, TaskFile::Siblings)) => {
                let id = TaskId::from_raw(self.viewer(mount).named(parse_number(name)?));
                let found = self.process(pid)?.tasks.contains(&id);
                found.then_some(ProcNode::Pid(pid, PidNode::Task(id, TaskFile::Dir)))
            }
            ProcNode::Pid(pid, PidNode::Task(id, TaskFile::Ns)) => super::NsKind::ALL
                .into_iter()
                .find(|kind| kind.entry().as_bytes() == name)
                .map(|kind| ProcNode::Pid(pid, PidNode::Task(id, TaskFile::NsLink(kind)))),
            ProcNode::Pid(pid, PidNode::Task(id, dir @ (TaskFile::Dir | TaskFile::Whole))) => {
                self.tasks.task(id)?;
                if dir == TaskFile::Whole && name == b"task" {
                    return Some(ProcNode::Pid(pid, PidNode::Task(id, TaskFile::Siblings)));
                }
                let own = TASK_ENTRIES.iter().find(|(known, _)| *known == name);
                let node = own.map(|(_, file)| PidNode::Task(id, *file)).or_else(|| {
                    let mut shared = shared_entries();
                    shared
                        .find(|(known, _)| *known == name)
                        .map(|(_, node)| *node)
                })?;
                Some(ProcNode::Pid(pid, node))
            }
            ProcNode::Fixed(fixed) if fixed.file().is_none() => {
                if fixed.path() == NET_AT {
                    let interfaces = self.own_net().interfaces();
                    let found = interfaces
                        .iter()
                        .find(|interface| interface.name.as_bytes() == name)?;
                    return Some(ProcNode::Interface(found.index, 0));
                }
                if fixed.path() == BLOCK_AT {
                    return disk_named(name).map(|number| ProcNode::Block(number, BlockFile::DIR));
                }
                if fixed.path() == BLOCK_LINKS_AT {
                    return disk_numbered(name).map(ProcNode::BlockLink);
                }
                if let CONF_V4_AT | CONF_V6_AT = fixed.path() {
                    let of = match name {
                        b"all" => ConfOf::All,
                        b"default" => ConfOf::Default,
                        name => {
                            let name = std::str::from_utf8(name).ok()?;
                            ConfOf::Device(self.own_net().device_named(name)?.index)
                        }
                    };
                    return Some(ProcNode::Conf(fixed.path() == CONF_V4_AT, of, 0));
                }
                Fixed::child(fixed.path(), name).map(ProcNode::Fixed)
            }
            ProcNode::Cgroup(group, CgFile::Dir) => self.cg_entry(group, name),
            ProcNode::Interface(index, 0) => {
                let mut files = self.interface_files(index).into_iter();
                let (file, _) = files.find(|(_, known)| known.as_bytes() == name)?;
                Some(ProcNode::Interface(index, file))
            }
            ProcNode::Block(number, dir) => self
                .block_list(number, dir)
                .into_iter()
                .find(|entry| entry.name().as_bytes() == name)
                .map(|entry| ProcNode::Block(number, entry)),
            ProcNode::BlockLink(_) => None,
            ProcNode::Queues(ns) => {
                let named = (ns, name.to_vec());
                let queue = self.vfs.mqueues.get(&named)?;
                Some(ProcNode::Queue(ns, queue.borrow().queues.id.0))
            }
            ProcNode::Conf(v4, of, 0) => {
                let mut files = conf_files(v4);
                files
                    .find(|file| Conf::file(v4, *file).as_bytes() == name)
                    .map(|file| ProcNode::Conf(v4, of, file))
            }
            ProcNode::Cgroup(..)
            | ProcNode::Interface(..)
            | ProcNode::Conf(..)
            | ProcNode::Queue(..)
            | ProcNode::Ns(..) => None,
            ProcNode::SelfLink
            | ProcNode::ThreadSelfLink
            | ProcNode::MountsLink
            | ProcNode::Info(_)
            | ProcNode::Pid(_, _)
            | ProcNode::Fixed(_) => None,
        }
    }

    pub(super) fn proc_list(&self, mount: MountId, node: ProcNode) -> Vec<DirEntry> {
        let entry = |node: ProcNode| DirEntry {
            name: node.name(),
            ino: self.proc_ino(node),
            kind: node.kind(),
        };
        match node {
            ProcNode::Root => OWN_LINKS
                .into_iter()
                .chain([ProcNode::MountsLink])
                .chain(INFOS.iter().map(|(_, info)| ProcNode::Info(*info)))
                .chain(Fixed::children(PROC).map(ProcNode::Fixed))
                .filter(|node| OWN_LINKS.contains(node) || !self.vfs.view(mount).pids_only)
                .map(entry)
                .chain({
                    let viewer = self.viewer(mount);
                    let processes = self.tasks.processes();
                    let shown =
                        processes.filter(|process| !self.is_hidden(mount, process.pid, HIDE_NAMES));
                    let seen = shown.filter_map(move |process| {
                        let node = ProcNode::Pid(process.pid, PidNode::Dir);
                        let number = viewer.number(process.pid.as_u32());
                        (number != 0).then(|| DirEntry {
                            name: number.to_string().into_bytes(),
                            ..entry(node)
                        })
                    });
                    seen.collect::<Vec<_>>()
                })
                .collect(),
            ProcNode::Pid(pid, PidNode::Dir) => PID_ENTRIES
                .iter()
                .map(|(_, node)| entry(ProcNode::Pid(pid, *node)))
                .collect(),
            ProcNode::Pid(pid, PidNode::Task(id, TaskFile::Ns)) => super::NsKind::ALL
                .into_iter()
                .map(|kind| PidNode::Task(id, TaskFile::NsLink(kind)))
                .map(|node| entry(ProcNode::Pid(pid, node)))
                .collect(),
            ProcNode::Pid(pid, PidNode::Ns) => super::NsKind::ALL
                .into_iter()
                .map(|kind| entry(ProcNode::Pid(pid, PidNode::NsLink(kind))))
                .collect(),
            ProcNode::Pid(pid, node @ (PidNode::Fds | PidNode::FdInfos)) => {
                let about = match node {
                    PidNode::Fds => PidNode::Fd,
                    _ => PidNode::FdInfo,
                };
                self.process(pid).map_or_else(Vec::new, |process| {
                    process
                        .fds
                        .entries()
                        .iter()
                        .map(|(fd, _)| entry(ProcNode::Pid(pid, about(fd.as_u32()))))
                        .collect()
                })
            }
            ProcNode::Pid(pid, PidNode::Tasks | PidNode::Task(_, TaskFile::Siblings)) => {
                let viewer = self.viewer(mount);
                self.process(pid).map_or_else(Vec::new, |process| {
                    process
                        .tasks
                        .iter()
                        .map(|id| DirEntry {
                            name: viewer.number(id.as_u32()).to_string().into_bytes(),
                            ..entry(ProcNode::Pid(pid, PidNode::Task(*id, TaskFile::Dir)))
                        })
                        .collect()
                })
            }
            ProcNode::Pid(pid, PidNode::Task(id, dir @ (TaskFile::Dir | TaskFile::Whole))) => {
                let siblings = (dir == TaskFile::Whole).then_some(TaskFile::Siblings);
                TASK_ENTRIES
                    .iter()
                    .map(|(_, file)| *file)
                    .chain(siblings)
                    .map(|file| PidNode::Task(id, file))
                    .chain(shared_entries().map(|(_, node)| *node))
                    .map(|node| entry(ProcNode::Pid(pid, node)))
                    .collect()
            }
            ProcNode::Fixed(fixed) if fixed.file().is_none() => {
                let conf = match fixed.path() {
                    CONF_V4_AT => Some(true),
                    CONF_V6_AT => Some(false),
                    _ => None,
                };
                let interfaces = if fixed.path() == NET_AT || conf.is_some() {
                    self.own_net().interfaces()
                } else {
                    Vec::new()
                };
                let mut all = Vec::new();
                if let Some(v4) = conf {
                    all.push(entry(ProcNode::Conf(v4, ConfOf::All, 0)));
                    all.push(entry(ProcNode::Conf(v4, ConfOf::Default, 0)));
                }
                all.extend(interfaces.iter().map(|interface| DirEntry {
                    name: interface.name.clone().into_bytes(),
                    ..entry(conf.map_or(ProcNode::Interface(interface.index, 0), |v4| {
                        ProcNode::Conf(v4, ConfOf::Device(interface.index), 0)
                    }))
                }));
                let disk = |number| match fixed.path() {
                    BLOCK_AT => Some(ProcNode::Block(number, BlockFile::DIR)),
                    BLOCK_LINKS_AT => Some(ProcNode::BlockLink(number)),
                    _ => None,
                };
                Fixed::children(fixed.path())
                    .map(ProcNode::Fixed)
                    .chain((0..LOOPS).filter_map(disk))
                    .map(entry)
                    .chain(all)
                    .collect()
            }
            ProcNode::Cgroup(group, CgFile::Dir) => self.cg_list(group),
            ProcNode::Interface(index, 0) => self
                .interface_files(index)
                .into_iter()
                .map(|(file, _)| entry(ProcNode::Interface(index, file)))
                .collect(),
            ProcNode::Block(number, dir) => self
                .block_list(number, dir)
                .into_iter()
                .map(|file| entry(ProcNode::Block(number, file)))
                .collect(),
            ProcNode::BlockLink(_) => Vec::new(),
            ProcNode::Conf(v4, of, 0) => conf_files(v4)
                .map(|file| entry(ProcNode::Conf(v4, of, file)))
                .collect(),
            ProcNode::Queues(ns) => {
                let queues = self.vfs.mqueues.iter().filter(|((of, _), _)| *of == ns);
                queues
                    .map(|((_, name), queue)| DirEntry {
                        name: name.clone(),
                        ..entry(ProcNode::Queue(ns, queue.borrow().queues.id.0))
                    })
                    .collect()
            }
            ProcNode::Cgroup(..)
            | ProcNode::Interface(..)
            | ProcNode::Conf(..)
            | ProcNode::Queue(..)
            | ProcNode::Ns(..) => Vec::new(),
            ProcNode::SelfLink
            | ProcNode::ThreadSelfLink
            | ProcNode::MountsLink
            | ProcNode::Info(_)
            | ProcNode::Pid(_, _)
            | ProcNode::Fixed(_) => Vec::new(),
        }
    }

    pub(super) fn proc_link(&self, mount: MountId, node: ProcNode) -> Option<Result<Link, Errno>> {
        let ProcNode::Pid(pid, entry) = node else {
            return match node {
                ProcNode::SelfLink => {
                    // There is none for a reader this `/proc` does not show.
                    let own = self.viewer(mount).number(self.pid.as_u32());
                    Some(if own == 0 {
                        Err(Errno::ENOENT)
                    } else {
                        Ok(Link::Path(own.to_string().into_bytes()))
                    })
                }
                ProcNode::ThreadSelfLink => {
                    let viewer = self.viewer(mount);
                    let [pid, task] =
                        [self.pid.as_u32(), self.task.as_u32()].map(|id| viewer.number(id));
                    Some(if pid == 0 {
                        Err(Errno::ENOENT)
                    } else {
                        Ok(Link::Path(format!("{pid}/task/{task}").into_bytes()))
                    })
                }
                ProcNode::MountsLink => Some(Ok(Link::Path(b"self/mounts".to_vec()))),
                ProcNode::BlockLink(number) => {
                    let to = format!("../../block/{}", disk_name(number));
                    Some(Ok(Link::Path(to.into_bytes())))
                }
                ProcNode::Root
                | ProcNode::Info(_)
                | ProcNode::Pid(_, _)
                | ProcNode::Fixed(_)
                | ProcNode::Interface(..)
                | ProcNode::Block(..)
                | ProcNode::Conf(..)
                | ProcNode::Queues(_)
                | ProcNode::Queue(..)
                | ProcNode::Ns(..)
                | ProcNode::Cgroup(..) => None,
            };
        };
        let process = self.process(pid);
        // A link of one thread is the same link of the process, but for whose place it is.
        let (thread, entry) = match entry {
            PidNode::Task(id, TaskFile::Cwd) => (Some(id), PidNode::Cwd),
            PidNode::Task(id, TaskFile::Root) => (Some(id), PidNode::Root),
            PidNode::Task(id, TaskFile::NsLink(kind)) => (Some(id), PidNode::NsLink(kind)),
            entry => (None, entry),
        };
        let process = process.filter(|_| thread.is_none_or(|id| self.tasks.task(id).is_some()));
        // Where another process is, what it runs and what it has open is for who may look into
        // it.
        let guarded = matches!(
            entry,
            PidNode::Cwd | PidNode::Root | PidNode::Exe | PidNode::Fd(_)
        );
        if guarded && process.is_some_and(|process| !self.may_look_into(process)) {
            return Some(Err(Errno::EACCES));
        }
        let link = match entry {
            PidNode::Cwd => process
                .filter(|process| !process.is_zombie())
                .map(|process| Link::Jump(self.tasks.place_of(process, thread).cwd.get())),
            PidNode::Root => process
                .filter(|process| !process.is_zombie())
                .map(|process| Link::Jump(self.tasks.place_of(process, thread).root.get())),
            // The file itself. A program of the host's is none, and has a name only.
            PidNode::Exe => process
                .filter(|process| !process.is_zombie() && !process.image.path.is_empty())
                .map(|process| {
                    let named = || Link::Path(process.image.path.clone());
                    process.exe.map_or_else(named, Link::Jump)
                }),
            PidNode::Fd(fd) => process
                .and_then(|process| process.fds.get(crate::abi::Fd::new(fd)).ok())
                .map(|entry| Link::Jump(entry.file.kind.vnode())),
            // A process that ended is in no namespace.
            PidNode::NsLink(kind) => {
                process
                    .filter(|process| !process.is_zombie())
                    .map(|process| {
                        let task = thread.and_then(|id| self.tasks.task(id));
                        let spaces =
                            task.map_or_else(|| self.tasks.spaces_of(pid), |task| &task.ns);
                        let ino = match kind {
                            super::NsKind::Uts => spaces.uts.ino,
                            super::NsKind::Ipc => spaces.ipc.ino,
                            super::NsKind::Net => spaces.net.ino,
                            super::NsKind::Cgroup => spaces.cgroup.ino,
                            super::NsKind::Time => spaces.time.ino,
                            super::NsKind::TimeForChildren => spaces.time_children.ino,
                            super::NsKind::Mnt => self.tasks.mnt_of(process, thread).ino,
                            super::NsKind::Pid => process.pid_ns.ino,
                            super::NsKind::PidForChildren => process.pid_ns_children.ino,
                            super::NsKind::User => process.cred.user_ns.ino(),
                        };
                        Link::Jump(super::Vnode::Anon(super::AnonNode::Ns(kind.of(), ino)))
                    })
            }
            PidNode::Dir
            | PidNode::Ns
            | PidNode::Cmdline
            | PidNode::Environ
            | PidNode::Auxv
            | PidNode::Fds
            | PidNode::FdInfos
            | PidNode::FdInfo(_)
            | PidNode::Maps
            | PidNode::Mem
            | PidNode::Smaps
            | PidNode::Pagemap
            | PidNode::Mounts
            | PidNode::MountInfo
            | PidNode::Stat
            | PidNode::Statm
            | PidNode::Comm
            | PidNode::Limits
            | PidNode::Io
            | PidNode::Timerslack
            | PidNode::CoredumpFilter
            | PidNode::OomScore
            | PidNode::OomScoreAdj
            | PidNode::Cgroup
            | PidNode::Tasks
            | PidNode::Task(..)
            | PidNode::UidMap
            | PidNode::GidMap
            | PidNode::ProjidMap
            | PidNode::Setgroups
            | PidNode::TimensOffsets
            | PidNode::Status => return None,
        };
        Some(link.ok_or(Errno::ENOENT))
    }

    /// The bytes a `/proc` regular file holds right now.
    pub(crate) fn proc_content(
        &self,
        mount: MountId,
        node: ProcNode,
        info: &SystemInfo,
    ) -> Vec<u8> {
        match node {
            ProcNode::Info(ProcInfo::Cpuinfo) => cpuinfo(info),
            ProcNode::Info(ProcInfo::Loadavg) => loadavg(info),
            ProcNode::Info(ProcInfo::Meminfo) => meminfo(info),
            ProcNode::Info(ProcInfo::Stat) => stat(self.vfs.boot, info),
            ProcNode::Info(ProcInfo::Uptime) => {
                let ahead = self.tasks.spaces_of(self.pid).time.boottime.get();
                uptime(info, ahead)
            }
            ProcNode::Info(ProcInfo::Unsupported) => self.tasks.unsupported.render(),
            ProcNode::Info(ProcInfo::Version) => format!(
                "Linux version {} ({}@{}) {}\n",
                identity::RELEASE,
                identity::NODENAME,
                identity::NODENAME,
                identity::VERSION
            )
            .into_bytes(),
            ProcNode::Pid(pid, PidNode::Mounts) => self.mounts(pid, None),
            ProcNode::Pid(pid, PidNode::MountInfo) => self.mountinfo(pid, None),
            ProcNode::Pid(pid, PidNode::Task(id, TaskFile::Mounts)) => self.mounts(pid, Some(id)),
            ProcNode::Pid(pid, PidNode::Task(id, TaskFile::MountInfo)) => {
                self.mountinfo(pid, Some(id))
            }
            ProcNode::Pid(pid, node) => self.process(pid).map_or_else(Vec::new, |process| {
                let strings = |strings: &[Vec<u8>]| -> Vec<u8> {
                    strings
                        .iter()
                        .flat_map(|string| string.iter().copied().chain([0]))
                        .collect()
                };
                match node {
                    PidNode::Cmdline if process.is_zombie() => Vec::new(),
                    PidNode::Cmdline => strings(&process.image.argv),
                    PidNode::Limits => limits(&process.limits).into_bytes(),
                    PidNode::Io => {
                        let threads = process.tasks.iter().filter_map(|id| self.tasks.task(*id));
                        let all = threads.fold(process.ended_io, |sum, task| sum.plus(task.io));
                        all.text().into_bytes()
                    }
                    PidNode::Task(id, TaskFile::Io) => {
                        let task = self.tasks.task(id);
                        task.map_or_else(Vec::new, |task| task.io.text().into_bytes())
                    }
                    PidNode::Task(id, TaskFile::Children) if id == TaskId::main(pid) => {
                        let viewer = self.viewer(mount);
                        let children = process.children.iter();
                        children
                            .flat_map(|child| {
                                format!("{} ", viewer.number(child.as_u32())).into_bytes()
                            })
                            .collect()
                    }
                    PidNode::Comm => {
                        let mut name = self.tasks.comm(process);
                        name.push(b'\n');
                        name
                    }
                    PidNode::Environ if process.is_zombie() => Vec::new(),
                    PidNode::Environ => strings(&process.image.envp),
                    PidNode::Auxv if process.is_zombie() => Vec::new(),
                    PidNode::Auxv => process.auxv.to_vec(),
                    PidNode::Stat => self.facts(mount, process, info).stat().into_bytes(),
                    PidNode::Statm => self.facts(mount, process, info).statm().into_bytes(),
                    PidNode::Status => self.facts(mount, process, info).status().into_bytes(),
                    PidNode::Cgroup => {
                        let path = self.tasks.cgroups.path(process.cgroup, self.cg_root());
                        [b"0::".as_slice(), &path, b"\n"].concat()
                    }
                    PidNode::UidMap => {
                        let of = &process.cred.user_ns;
                        of.map_text(IdKind::User, &self.cred.user_ns).into_bytes()
                    }
                    PidNode::GidMap => {
                        let of = &process.cred.user_ns;
                        of.map_text(IdKind::Group, &self.cred.user_ns).into_bytes()
                    }
                    // No file here is of a project.
                    PidNode::ProjidMap if process.cred.user_ns.is_boot() => {
                        b"         0          0 4294967295\n".to_vec()
                    }
                    PidNode::ProjidMap => Vec::new(),
                    PidNode::Setgroups if process.cred.user_ns.may_setgroups() => {
                        b"allow\n".to_vec()
                    }
                    PidNode::Setgroups => b"deny\n".to_vec(),
                    PidNode::TimensOffsets => {
                        let ns = &self.tasks.spaces_of(pid).time_children;
                        let line = |name: &str, by: Timespec| {
                            format!("{name:<10} {:>10} {:>9}\n", by.tv_sec, by.tv_nsec)
                        };
                        let lines = line("monotonic", ns.monotonic.get())
                            + &line("boottime", ns.boottime.get());
                        lines.into_bytes()
                    }
                    PidNode::CoredumpFilter if process.is_zombie() => Vec::new(),
                    PidNode::CoredumpFilter => {
                        format!("{:08x}\n", process.core_filter).into_bytes()
                    }
                    PidNode::OomScore => {
                        // As Linux shows it: of what the machine has, from 0 to 2000.
                        let part = self.tasks.badness(process.pid, info.memory);
                        let shown = (1000 + part).clamp(0, 2000) * 2 / 3;
                        format!("{shown}\n").into_bytes()
                    }
                    PidNode::OomScoreAdj => format!("{}\n", process.oom_adj.0).into_bytes(),
                    PidNode::FdInfo(fd) => self.fdinfo(mount, pid, fd),
                    PidNode::Timerslack => {
                        // Of the main thread, as its `/proc/<pid>` is.
                        let slack = self
                            .tasks
                            .task(TaskId::from_raw(process.pid.as_u32()))
                            .map_or(0, |task| task.slack.current);
                        format!("{slack}\n").into_bytes()
                    }
                    PidNode::Task(id, TaskFile::Comm) => {
                        [self.tasks.comm_of(id).as_slice(), b"\n"].concat()
                    }
                    PidNode::Task(id, file @ (TaskFile::Stat | TaskFile::Status)) => {
                        let Some(facts) = self.thread_facts(mount, process, id, info) else {
                            return Vec::new();
                        };
                        let text = match file {
                            TaskFile::Stat => facts.stat_of(id.as_u32()),
                            _ => facts.status_of(id.as_u32()),
                        };
                        text.into_bytes()
                    }
                    PidNode::Dir
                    | PidNode::Tasks
                    | PidNode::Task(
                        _,
                        TaskFile::Dir
                        | TaskFile::Whole
                        | TaskFile::Siblings
                        | TaskFile::Children
                        | TaskFile::Maps
                        | TaskFile::Mem
                        | TaskFile::Cwd
                        | TaskFile::Root
                        | TaskFile::Mounts
                        | TaskFile::MountInfo
                        | TaskFile::Ns
                        | TaskFile::NsLink(_),
                    )
                    | PidNode::Cwd
                    | PidNode::Root
                    | PidNode::Exe
                    | PidNode::Fds
                    | PidNode::FdInfos
                    | PidNode::Fd(_)
                    | PidNode::Ns
                    | PidNode::NsLink(_)
                    | PidNode::Maps
                    | PidNode::Mem
                    | PidNode::Smaps
                    | PidNode::Pagemap
                    | PidNode::Mounts
                    | PidNode::MountInfo => Vec::new(),
                }
            }),
            ProcNode::Fixed(fixed) => self.fixed_content(fixed, info),
            ProcNode::Cgroup(group, file) => self.cg_content(group, file, info.uptime),
            ProcNode::Interface(index, file) => {
                let interfaces = self.own_net().interfaces();
                let found = interfaces.iter().find(|known| known.index == index);
                let name = usize::from(file)
                    .checked_sub(1)
                    .map(|at| INTERFACE_FILES[at]);
                found
                    .zip(name)
                    .and_then(|(found, name)| found.attribute(name))
                    .map_or_else(Vec::new, |text| (text + "\n").into_bytes())
            }
            ProcNode::Block(number, file) => self.block_content(number, file),
            ProcNode::BlockLink(_) => Vec::new(),
            ProcNode::Conf(v4, of, file) if file > 0 => self.conf(v4, of, file),
            ProcNode::Queue(_, id) => self
                .queue(id)
                .map_or_else(Vec::new, |(_, queue)| queue.borrow().status(&self.reader())),
            ProcNode::Queues(_)
            | ProcNode::Root
            | ProcNode::SelfLink
            | ProcNode::ThreadSelfLink
            | ProcNode::MountsLink
            | ProcNode::Conf(..)
            // Opening it gives the namespace.
            | ProcNode::Ns(..) => Vec::new(),
        }
    }

    /// The name and the message queue whose object is `id`, which is there until it is removed.
    fn queue(
        &self,
        id: u64,
    ) -> Option<(Vec<u8>, Rc<std::cell::RefCell<crate::file::mqueue::Mqueue>>)> {
        let mut queues = self.vfs.mqueues.iter();
        queues
            .find(|(_, queue)| queue.borrow().queues.id.0 == id)
            .map(|((_, name), queue)| (name.clone(), Rc::clone(queue)))
    }

    /// The sockets of the reader's network namespace that a descriptor leads to, oldest first.
    fn sockets(&self) -> Vec<crate::socket::SocketRef> {
        let ns = self.tasks.spaces_of(self.pid).net.ino;
        let mut all: Vec<_> = (self.tasks.processes())
            .flat_map(|process| process.fds.entries())
            .filter_map(|(_, entry)| match &entry.file.kind {
                crate::file::FileKind::Socket(sock) if sock.borrow().ns.ino == ns => {
                    Some(shown::with_waiting(sock))
                }
                _ => None,
            })
            .flatten()
            .collect();
        all.sort_by_key(shown::ino);
        all.dedup_by_key(|sock| shown::ino(sock));
        all
    }

    /// What a file that is always there says right now.
    fn fixed_content(&self, fixed: Fixed, info: &SystemInfo) -> Vec<u8> {
        let line = |value: &dyn std::fmt::Display| format!("{value}\n").into_bytes();
        let name = |name: &[u8]| [name, b"\n"].concat();
        match fixed.file() {
            None
            | Some(
                FixedFile::Uuid
                | FixedFile::SysvIpc(_)
                | FixedFile::DropCaches
                | FixedFile::Keys
                | FixedFile::KeyUsers,
            ) => Vec::new(),
            Some(FixedFile::BootId) => uuid(self.tasks.boot_id),
            // The types there are to mount; none is on a block device.
            Some(FixedFile::Filesystems) => [Fs::Sysfs, Fs::Memfs(Backing::Memory), Fs::Proc]
                .into_iter()
                .chain([Fs::Cgroup2, Fs::Devtmpfs, Fs::Sockfs])
                .chain([Fs::Bpf, Fs::Pipefs, Fs::Mqueue, Fs::Overlay])
                .chain([Fs::Fuse { blk: false }])
                .map(|fs| format!("nodev\t{}\n", fs.name()))
                // The types that are on a block device.
                .chain(
                    ["ext3", "ext2", "ext4", "squashfs", "fuseblk"]
                        .map(|name| format!("\t{name}\n")),
                )
                .flat_map(String::into_bytes)
                .collect(),
            Some(FixedFile::NetDev) => net_dev(&self.tasks.spaces_of(self.pid).net),
            Some(FixedFile::Sockets(listed)) => listed.text(&self.sockets()),
            Some(FixedFile::NetAddresses) => net_addresses(&self.tasks.spaces_of(self.pid).net),
            Some(FixedFile::NetRoutes) => net_routes(&self.tasks.spaces_of(self.pid).net),
            Some(FixedFile::Settings(settings)) => {
                let values: Vec<String> = settings
                    .iter()
                    .map(|setting| {
                        let value = self.tasks.setting_of(self.pid, *setting);
                        if *setting == Setting::PerfParanoid {
                            value.cast_signed().to_string()
                        } else {
                            value.to_string()
                        }
                    })
                    .collect();
                line(&values.join("	"))
            }
            Some(FixedFile::UserLimit(setting)) => {
                let ns = &self.cred.user_ns;
                line(&ns.limit(setting, &self.tasks.settings))
            }
            Some(FixedFile::UtsName(which)) => {
                name(&self.tasks.spaces_of(self.pid).uts.names.borrow()[which])
            }
            Some(FixedFile::CorePattern) => name(&self.tasks.core_pattern.get()),
            Some(FixedFile::FileNr) => {
                let most = self.tasks.settings.get(Setting::FileMax);
                line(&format!("{}	0	{most}", self.vfs.open_files()))
            }
            Some(FixedFile::IpForward) => self.conf(true, ConfOf::All, Conf::FORWARDING_V4),
            Some(FixedFile::PingGroups) => {
                let (first, last) = self.own_net().ping_groups.get();
                let shown = |gid| self.cred.user_ns.gid(gid);
                line(&format!("{}\t{}", shown(first), shown(last)))
            }
            Some(FixedFile::NsLastPid) => line(&self.tasks.last_id_in(&self.reader())),
            Some(FixedFile::Entropy) => line(&ENTROPY_BITS),
            Some(FixedFile::CapLastCap) => line(&crate::task::caps::cap::LAST),
            Some(FixedFile::NgroupsMax) => line(&crate::task::Groups::MAX),
            Some(FixedFile::Osrelease) => line(&identity::RELEASE),
            Some(FixedFile::Ostype) => line(&identity::SYSNAME),
            Some(FixedFile::Version) => line(&identity::VERSION),
            Some(FixedFile::Overflow) => line(&crate::task::userns::OVERFLOW),
            Some(FixedFile::Tainted) => line(&0),
            Some(FixedFile::PerfMemory) => line(&516),
            // As on Linux from boot; here it stays so.
            Some(FixedFile::BpfDisabled) => line(&2),
            Some(FixedFile::EventSource(number) | FixedFile::Number(number)) => line(&number),
            Some(FixedFile::Cmdline) => b"\n".to_vec(),
            Some(FixedFile::Devices) => DEVICES.as_bytes().to_vec(),
            Some(FixedFile::Cgroups) => b"#subsys_name\thierarchy\tnum_cgroups\tenabled\n".to_vec(),
            Some(FixedFile::Cpus) if info.cpus <= 1 => b"0\n".to_vec(),
            Some(FixedFile::Cpus) => format!("0-{}\n", info.cpus - 1).into_bytes(),
        }
    }

    /// Load averages, runnable and total threads, and the last id allocated. The kernel keeps
    /// no run-queue history, so the averages stay at zero, as `sysinfo` reports them.
    /// The facts of the thread `id` of `process`.
    fn thread_facts<'a>(
        &'a self,
        mount: MountId,
        process: &'a Process,
        id: TaskId,
        info: &SystemInfo,
    ) -> Option<Facts<'a>> {
        let task = self.tasks.task(id)?;
        let tracee = self.tasks.trace.tracee(id);
        let halted = tracee.is_some_and(|tracee| tracee.halt.is_some());
        Some(Facts {
            state: RunState::of(process, Some(task), halted),
            leader: Some(task),
            tracer: tracee.map(|tracee| tracee.tracer),
            cpu: task.cpu.used(info.uptime),
            ..self.facts(mount, process, info)
        })
    }

    fn facts<'a>(&'a self, mount: MountId, process: &'a Process, info: &SystemInfo) -> Facts<'a> {
        let leader = process
            .tasks
            .first()
            .and_then(|task| self.tasks.task(*task));
        let halted = self
            .tasks
            .trace
            .tracee(crate::task::TaskId::main(process.pid))
            .is_some_and(|tracee| tracee.halt.is_some());
        let now = info.uptime;
        let (tty_nr, tpgid) = process.ctty.as_ref().map_or((0, -1), |pty| {
            let pty = pty.borrow();
            (
                pty.device().encode(),
                pty.pgrp.map_or(0, |pgrp| {
                    i64::from(self.viewer(mount).number(pgrp.as_u32()))
                }),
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
            state: RunState::of(process, leader, halted),
            tracer: self.tasks.tracer_of(process.pid),
            cpu: self.tasks.cpu_time(process, now),
            tty_nr,
            tpgid,
            queued,
            cpus: info.cpus,
            viewer: self.viewer(mount),
            users: self.cred.user_ns.clone(),
            ahead: self.tasks.spaces_of(self.pid).time.boottime.get(),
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
    /// Stopped for its tracer.
    Traced,
    Zombie,
}

impl RunState {
    fn of(process: &Process, leader: Option<&Task>, halted: bool) -> Self {
        match process.life {
            Life::Zombie(_) => Self::Zombie,
            // Its first thread ended and others go on.
            _ if leader.is_none() => Self::Zombie,
            _ if halted => Self::Traced,
            Life::Stopped => Self::Stopped,
            // Its runner waits for the memory of its parent: the program itself is copied, on
            // Linux by a call that has not returned, and is at no call that waits.
            Life::Running if process.resuming => Self::Running,
            Life::Running if leader.is_some_and(|leader| leader.cpu.is_parked()) => Self::Sleeping,
            Life::Running => Self::Running,
        }
    }

    fn letter(self) -> char {
        match self {
            Self::Running => 'R',
            Self::Sleeping => 'S',
            Self::Stopped => 'T',
            Self::Traced => 't',
            Self::Zombie => 'Z',
        }
    }

    fn word(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Sleeping => "sleeping",
            Self::Stopped => "stopped",
            Self::Traced => "tracing stop",
            Self::Zombie => "zombie",
        }
    }
}

/// What `stat` and `status` report about one process, gathered once.
struct Facts<'a> {
    process: &'a Process,
    leader: Option<&'a Task>,
    state: RunState,
    tracer: Option<Pid>,
    cpu: CpuTime,
    tty_nr: u64,
    /// Foreground process group of the controlling terminal; -1 without one.
    tpgid: i64,
    /// Signals queued for the process's user.
    queued: usize,
    cpus: u32,
    /// The PID namespace the `/proc` is of, by whose numbers the processes are named.
    viewer: Rc<PidNs>,
    /// The user namespace of the reader, by whose numbers the users are.
    users: crate::task::userns::UserNsRef,
    /// And the time namespace, whose clock since boot is this far ahead.
    ahead: Timespec,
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

    /// The number the reader knows `pid` by; 0 for one it does not see.
    fn seen(&self, pid: Pid) -> u32 {
        self.viewer.number(pid.as_u32())
    }

    /// The numbers of `pid` from the PID namespace of the `/proc` down to the one the process is
    /// in, as the `NS` lines of `status` list them.
    fn nested(&self, pid: Pid) -> String {
        let mut chain = Vec::new();
        let mut at = Some(&self.process.pid_ns);
        while let Some(ns) = at {
            chain.push(ns.number(pid.as_u32()).to_string());
            if ns.ino == self.viewer.ino {
                break;
            }
            at = ns.parent.as_ref();
        }
        chain.reverse();
        chain.join("\t")
    }

    /// The name of the process: that of its first thread.
    fn comm(&self) -> Vec<u8> {
        self.leader
            .and_then(|leader| leader.comm.clone())
            .unwrap_or_else(|| self.process.comm())
    }

    /// `(VmSize, VmRSS)` in KiB; a zombie has released its memory.
    fn memory_kb(&self) -> Option<(u64, u64)> {
        (self.state != RunState::Zombie).then(|| match self.process.memory {
            Some((size, resident)) => (size.div_ceil(1024), resident.div_ceil(1024)),
            // A program whose runner does not tell: figures that are plausible and no more.
            None => (NOMINAL_VM_KB, NOMINAL_RSS_KB),
        })
    }

    /// `FDSize`: the slots of the descriptor table, which Linux grows in powers of two.
    fn fd_size(&self) -> u32 {
        if self.state == RunState::Zombie {
            return 0;
        }
        match u32::try_from(self.process.fds.end())
            .ok()
            .and_then(|end| end.checked_sub(1))
        {
            Some(top) if top >= 64 => (top / 128 + 1).next_power_of_two() * 128,
            _ => 64,
        }
    }

    /// `/proc/<pid>/statm`: size, resident, shared, text, lib, data and dirty, in pages. What is
    /// resident is counted as data; nothing is told of what is shared or of the text.
    fn statm(&self) -> String {
        let (size, rss) = self.memory_kb().unwrap_or((0, 0));
        let (size, rss) = (size / PAGE_KB, rss / PAGE_KB);
        format!("{size} {rss} 0 0 0 {rss} 0\n")
    }

    /// `/proc/<pid>/stat`: the 52 fields of Linux `do_task_stat`, with zeros for what the
    /// kernel does not track. All CPU time is user time.
    fn stat(&self) -> String {
        self.stat_of(self.process.pid.as_u32())
    }

    /// The fields of `stat` for the thread `id` of the process, whose facts these are.
    fn stat_of(&self, id: u32) -> String {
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
        let nice = self.leader.map_or(0, |task| task.sched.nice);
        let fields: [String; 52] = [
            self.viewer.number(id).to_string(),
            format!("({})", String::from_utf8_lossy(&self.comm())),
            self.state.letter().to_string(),
            self.seen(process.parent).to_string(),
            self.seen(process.pgid).to_string(),
            self.seen(process.sid).to_string(),
            self.tty_nr.to_string(),
            self.tpgid.to_string(),
            // `PF_RANDOMIZE`, which Linux's user processes have, and `PF_EXITING`.
            if matches!(process.life, Life::Zombie(_)) {
                "4194308"
            } else {
                "4194304"
            }
            .to_string(),
            "0".to_string(),
            "0".to_string(),
            "0".to_string(),
            "0".to_string(),
            ticks(self.cpu.user()).to_string(),
            ticks(self.cpu.system).to_string(),
            ticks(process.children_cpu.user()).to_string(),
            ticks(process.children_cpu.system).to_string(),
            (20 + nice).to_string(),
            nice.to_string(),
            self.threads().to_string(),
            "0".to_string(),
            ticks(add(process.start, self.ahead)).to_string(),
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
        self.status_of(self.process.pid.as_u32())
    }

    /// The lines of `status` for the thread `id` of the process, whose facts these are.
    fn status_of(&self, id: u32) -> String {
        let process = self.process;
        let pid = self.seen(process.pid);
        let cred = self.leader.and_then(|task| task.cred.as_ref());
        let cred = cred.unwrap_or(&process.cred);
        let caps = cred.caps;
        let mut out = String::new();
        let mut line = |key: &str, value: &dyn std::fmt::Display| {
            writeln!(out, "{key}:\t{value}").expect("write to string");
        };
        line("Name", &String::from_utf8_lossy(&self.comm()));
        line(
            "Umask",
            &format!("{:04o}", process.place.umask.get().bits()),
        );
        line(
            "State",
            &format!("{} ({})", self.state.letter(), self.state.word()),
        );
        line("Tgid", &pid);
        line("Ngid", &0);
        line("Pid", &self.viewer.number(id));
        line("PPid", &self.seen(process.parent));
        line(
            "TracerPid",
            &self.tracer.map_or(0, |tracer| self.seen(tracer)),
        );
        let uids = [cred.ruid, cred.uid, cred.suid, cred.fsuid];
        let gids = [cred.rgid, cred.gid, cred.sgid, cred.fsgid];
        let uids = uids.map(|id| self.users.uid(id).to_string());
        let gids = gids.map(|id| self.users.gid(id).to_string());
        line("Uid", &uids.join("\t"));
        line("Gid", &gids.join("\t"));
        line("FDSize", &self.fd_size());
        let groups = cred.groups.as_slice().iter();
        let groups: Vec<String> = groups.map(|id| self.users.gid(*id).to_string()).collect();
        line("Groups", &format!("{} ", groups.join(" ")));
        line("NStgid", &self.nested(process.pid));
        line("NSpid", &self.nested(process.pid));
        line("NSpgid", &self.nested(process.pgid));
        line("NSsid", &self.nested(process.sid));
        line("Kthread", &0);
        if let Some((size, rss)) = self.memory_kb() {
            let kb = |value: u64| format!("{value:>8} kB");
            for (key, value) in [
                ("VmPeak", size),
                ("VmSize", size),
                ("VmLck", self.process.locked / 1024),
                ("VmPin", 0),
                ("VmHWM", rss.max(self.process.max_resident / 1024)),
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
            line("CoreDumping", &u8::from(process.dump.is_some()));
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
        line("CapInh", &hex(caps.inheritable));
        line("CapPrm", &hex(caps.permitted));
        line("CapEff", &hex(caps.effective));
        line("CapBnd", &hex(caps.bounding));
        line("CapAmb", &hex(caps.ambient));
        line("NoNewPrivs", &u8::from(caps.no_new_privs));
        let seccomp = self.leader.map(|leader| &leader.seccomp);
        line("Seccomp", &seccomp.map_or(0, |seccomp| seccomp.mode()));
        line(
            "Seccomp_filters",
            &seccomp.map_or(0, |seccomp| seccomp.filters()),
        );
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
    /// The mounts of the namespace of the process `pid` that it can reach, in the order they
    /// were made: the mount its root is the root of, and those on nodes under its root.
    fn mount_table(&self, pid: Pid, thread: Option<TaskId>) -> Vec<MountLine> {
        let Some(process) = self.process(pid).filter(|process| !process.is_zombie()) else {
            return Vec::new();
        };
        let from = Walker {
            root: self.tasks.place_of(process, thread).root.get(),
            ..self.clone()
        };
        let ns = self.tasks.mnt_of(process, thread).ino;
        let here = self.vfs.mounts().filter(|(_, mount)| mount.ns == Some(ns));
        let places = from.places_of(here.map(|(id, _)| id));
        // Many may be slaves of one group, far below the one that is asked for.
        let mut above: BTreeMap<u32, Option<u32>> = BTreeMap::new();
        places
            .iter()
            .map(|(id, target)| {
                let (id, mount) = (*id, self.vfs.mount_entry(*id));
                let parent = mount
                    .mountpoint
                    .map_or(1, |at| super::Vfs::mount_number(self.vfs.mount_of(at)));
                let access = |read_only| if read_only { "ro" } else { "rw" };
                let shown = MOUNT_OPTIONS
                    .iter()
                    .filter(|(flag, _)| mount.flags & flag != 0)
                    .map(|(_, name)| *name);
                let options = std::iter::once(access(mount.flags & statfs::ST_RDONLY != 0))
                    .chain(shown)
                    .collect::<Vec<_>>()
                    .join(",");
                let mut spreads = String::new();
                if let Some(group) = mount.group {
                    write!(spreads, " shared:{group}").expect("write to string");
                }
                if let Some(master) = mount.master {
                    write!(spreads, " master:{master}").expect("write to string");
                    let from = above.entry(master).or_insert_with(|| {
                        self.vfs.dominating(master, |id| places.contains_key(&id))
                    });
                    if let Some(from) = from.filter(|from| *from != master) {
                        write!(spreads, " propagate_from:{from}").expect("write to string");
                    }
                }
                if mount.unbindable {
                    spreads.push_str(" unbindable");
                }
                let sealed = access(self.vfs.is_sealed(id));
                MountLine {
                    number: super::Vfs::mount_number(id),
                    parent,
                    dev: mount.dev,
                    root: escaped(&self.root_of(mount)),
                    target: escaped(target),
                    options,
                    spreads,
                    fstype: self.vfs.fstype_of(id),
                    source: escaped(&mount.source),
                    of_all: sealed.to_owned() + &self.proc_options(id) + &self.tmpfs_options(id),
                }
            })
            .collect()
    }

    /// The nearest group above the mount `id`, a slave, that has a mount of the namespace `ns`
    /// under the root of the reader.
    pub(crate) fn takes_from(&self, id: MountId, ns: u64) -> Option<u32> {
        let reached = |id| {
            let mount = self.vfs.mount_entry(id);
            mount.ns == Some(ns) && self.place_of(mount).is_some()
        };
        (self.vfs).dominating(self.vfs.mount_entry(id).master?, reached)
    }

    /// Where the reader finds a mount: the path of the node it is on, or `/` for the mount its
    /// root is the root of; `None` for one that is not under its root.
    pub(crate) fn place_of(&self, mount: &Mount) -> Option<Vec<u8>> {
        if mount.root == self.root {
            return Some(b"/".to_vec());
        }
        self.short_path_inside(mount.mountpoint?)
    }

    /// What [`Walker::place_of`] is for each of `ids` that has one. The way through the mounts
    /// that many are on is gone once.
    fn places_of(&self, ids: impl Iterator<Item = MountId>) -> BTreeMap<MountId, Vec<u8>> {
        let mut known: BTreeMap<MountId, Option<Vec<u8>>> = BTreeMap::new();
        let mut places = BTreeMap::new();
        for id in ids {
            let mut way = Vec::new();
            let mut at = id;
            let mut place = loop {
                if let Some(known) = known.get(&at) {
                    break known.clone();
                }
                let mount = self.vfs.mount_entry(at);
                if mount.root == self.root {
                    break Some(Vec::new());
                }
                let inner = mount
                    .mountpoint
                    .and_then(|point| Some((point, self.path_in_mount(point)?)));
                let Some((point, (path, whole))) = inner else {
                    break None;
                };
                way.push((at, path));
                if whole {
                    break Some(Vec::new());
                }
                at = self.vfs.mount_of(point);
            };
            for (id, path) in way.into_iter().rev() {
                place = place
                    .map(|above| [above, path].concat())
                    .filter(|place| place.len() <= PATH_MAX);
                known.insert(id, place.clone());
            }
            if let Some(place) = place {
                let top = place.is_empty();
                places.insert(id, if top { b"/".to_vec() } else { place });
            }
        }
        places
    }

    /// The path of `node` from the top of its mount, or from the root of this walk where that is
    /// passed first, and which it is from.
    fn path_in_mount(&self, node: Vnode) -> Option<(Vec<u8>, bool)> {
        let top = self.vfs.mount_entry(self.vfs.mount_of(node)).root;
        let mut parts = Vec::new();
        let mut length = 0;
        let mut at = node;
        let mut climb = Climb::from(node);
        while at != self.root && at != top {
            let (up, name) = match at {
                Vnode::Inode(id) => {
                    let (parent, name) = self.vfs.links(id).into_iter().next()?;
                    (Vnode::Inode(parent), name)
                }
                Vnode::Proc(mount, proc) => (self.node_above(at), self.proc_name(mount, proc)),
                Vnode::Anon(_) => return None,
            };
            length += name.len() + 1;
            if length > PATH_MAX || !climb.goes(up) {
                return None;
            }
            parts.push(name);
            at = up;
        }
        let parts = parts.iter().rev();
        let path = parts.flat_map(|part| [b"/".as_slice(), part]).flatten();
        Some((path.copied().collect(), at == self.root))
    }

    /// The path of the root of a mount in its filesystem.
    pub(crate) fn root_of(&self, mount: &Mount) -> Vec<u8> {
        let mut names = Vec::new();
        match mount.root {
            Vnode::Inode(root) => {
                let mut at = root;
                let mut climb = Climb::from(at);
                let mut length = 0;
                while at.ino != system_storage::Ino::ROOT
                    && let Some((parent, name)) = self.vfs.links(at).into_iter().next()
                    && climb.goes(parent)
                    && length < PATH_MAX
                {
                    length += name.len() + 1;
                    names.push(name);
                    at = parent;
                }
            }
            Vnode::Proc(_, ProcNode::Cgroup(group, CgFile::Dir)) => {
                return self.tasks.cgroups.path(group, self.cg_root());
            }
            // Linux names it without a slash.
            Vnode::Proc(_, ProcNode::Ns(kind, ino)) => {
                return super::AnonNode::Ns(kind, ino).name();
            }
            Vnode::Proc(id, root) => {
                let mut at = root;
                while self.proc_parent(at) != at {
                    names.push(self.proc_name(id, at));
                    at = self.proc_parent(at);
                }
            }
            Vnode::Anon(_) => {}
        }
        if names.is_empty() {
            return b"/".to_vec();
        }
        let parts = names.iter().rev();
        parts.flat_map(|name| [b"/", &name[..]].concat()).collect()
    }

    /// The options of a `/proc` or an overlay, each after a comma.
    pub(crate) fn proc_options(&self, id: MountId) -> String {
        let view = self.vfs.view(id);
        let mut out = String::new();
        if view.gid != 0 {
            write!(out, ",gid={}", self.cred.user_ns.gid(view.gid)).expect("write to string");
        }
        let hide = match view.hide {
            0 => "",
            1 => ",hidepid=noaccess",
            HIDE_NAMES => ",hidepid=invisible",
            _ => ",hidepid=ptraceable",
        };
        out.push_str(hide);
        if view.pids_only {
            out.push_str(",subset=pid");
        }
        if let Some(overlay) = self.vfs.overlay(id) {
            out.push_str(&overlay.shown);
        }
        if let Some(fuse) = self.vfs.fuse_of(id) {
            out.push_str(&fuse.conn.borrow().shown(&self.cred.user_ns));
        }
        if self.vfs.mount_ref(id).fs == super::Fs::Cgroup2 && self.tasks.cgroups.ns_delegate {
            out.push_str(",nsdelegate");
        }
        out
    }

    /// What the options of a tmpfs say that is not so without any, as Linux
    /// `shmem_show_options`.
    fn tmpfs_options(&self, id: MountId) -> String {
        let owner = self.vfs.mount_entry(self.vfs.owner(id));
        let mut out = String::new();
        let Some((perm, uid, gid)) = owner.made else {
            return out;
        };
        let Some(limits) = self.vfs.limits(id) else {
            return out;
        };
        let usual = self.vfs.memory.limits();
        if limits.blocks != usual.blocks {
            let kib = limits.blocks.unwrap_or(0) * (system_storage::BLOCK / 1024);
            write!(out, ",size={kib}k").expect("write to string");
        }
        if limits.inodes != usual.inodes {
            let inodes = limits.inodes.unwrap_or(0);
            write!(out, ",nr_inodes={inodes}").expect("write to string");
        }
        if perm != 0o1777 && owner.fs != Fs::Devtmpfs {
            write!(out, ",mode={perm:03o}").expect("write to string");
        }
        let space = &self.cred.user_ns;
        if uid != 0 {
            write!(out, ",uid={}", space.uid(uid)).expect("write to string");
        }
        if gid != 0 {
            write!(out, ",gid={}", space.gid(gid)).expect("write to string");
        }
        out
    }

    /// The mount table, one `source target type options 0 0` line per mount, with the options
    /// `statfs` reports as flags.
    fn mounts(&self, pid: Pid, thread: Option<TaskId>) -> Vec<u8> {
        let mut out = String::new();
        for line in self.mount_table(pid, thread) {
            let (source, target, fstype) = (line.source, line.target, line.fstype);
            // One that is read-only either way is told to be.
            let options = match line.of_all.strip_prefix("ro") {
                Some(rest) => format!("ro{}{rest}", &line.options[2..]),
                None => line.options + &line.of_all[2..],
            };
            writeln!(out, "{source} {target} {fstype} {options} 0 0").expect("write to string");
        }
        out.into_bytes()
    }

    /// The mount table with the number of each mount and of the one it is on, its device, the
    /// directory of its filesystem that is its root, and how mounting spreads to and from it.
    fn mountinfo(&self, pid: Pid, thread: Option<TaskId>) -> Vec<u8> {
        let mut out = String::new();
        for line in self.mount_table(pid, thread) {
            writeln!(
                out,
                "{} {} {}:{} {} {} {}{} - {} {} {}",
                line.number,
                line.parent,
                line.dev.major,
                line.dev.minor,
                line.root,
                line.target,
                line.options,
                line.spreads,
                line.fstype,
                line.source,
                line.of_all,
            )
            .expect("write to string");
        }
        out.into_bytes()
    }
}

/// A mount, for `/proc/<pid>/mounts` and `mountinfo`.
struct MountLine {
    number: u64,
    parent: u64,
    dev: DevNumber,
    root: String,
    target: String,
    options: String,
    /// The optional fields, each after a space.
    spreads: String,
    fstype: String,
    source: String,
    /// The options of the filesystem, which every mount of it has.
    of_all: String,
}

/// A name in the mount table, whose fields are apart by spaces: what would end one is told by
/// its octal number.
fn escaped(name: &[u8]) -> String {
    let mut out = String::new();
    for part in String::from_utf8_lossy(name).chars() {
        match part {
            ' ' | '\t' | '\n' | '\\' => {
                write!(out, "\\{:03o}", u32::from(part)).expect("write to string");
            }
            _ => out.push(part),
        }
    }
    out
}

fn kib(bytes: u64) -> u64 {
    bytes / 1024
}

/// `/proc/loadavg`: the averages, the threads with no call parked of all, and the last id
/// given. The averages count the threads of programs alone: one the host drives itself has no
/// call parked while its client idles, which is not load.
fn loadavg(info: &SystemInfo) -> Vec<u8> {
    let [one, five, fifteen] = info.load;
    format!(
        "{one:.2} {five:.2} {fifteen:.2} {}/{} {}\n",
        info.awake, info.threads, info.last_id
    )
    .into_bytes()
}

fn meminfo(info: &SystemInfo) -> Vec<u8> {
    let free = info.free();
    let rows = [
        ("MemTotal:", kib(info.memory)),
        ("MemFree:", kib(free)),
        ("MemAvailable:", kib(free)),
        ("Buffers:", 0),
        ("Cached:", kib(info.used)),
        ("SwapCached:", 0),
        ("SwapTotal:", 0),
        ("SwapFree:", 0),
        ("AnonPages:", kib(info.resident)),
        ("Shmem:", kib(info.used)),
        ("SReclaimable:", 0),
    ];
    let mut out = String::new();
    for (label, value) in rows {
        writeln!(out, "{label:<16}{value:>8} kB").expect("write to string");
    }
    out.into_bytes()
}

/// `/proc/net/dev`: the interfaces and their counters, which the kernel does not keep.
/// The numbers of the files there are about an interface.
fn conf_files(v4: bool) -> impl Iterator<Item = u8> {
    let files = if v4 {
        Conf::FILES_V4.len()
    } else {
        Conf::FILES_V6.len()
    };
    1..=u8::try_from(files).expect("a few")
}

fn net_dev(ns: &crate::socket::netif::NetNs) -> Vec<u8> {
    let mut out = String::from(
        "Inter-|   Receive                                                |  Transmit\n \
         face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs \
         drop fifo colls carrier compressed\n",
    );
    for interface in ns.interfaces() {
        let stats = &interface.stats;
        let ((came, came_bytes), (went, went_bytes)) = (stats.rx.get(), stats.tx.get());
        let (lost_in, lost_out) = stats.dropped.get();
        writeln!(
            out,
            "{:>6}: {came_bytes:7} {came:7} {:4} {lost_in:4} {:4} {:5} {:10} {:9} \
             {went_bytes:8} {went:7} {:4} {lost_out:4} {:4} {:5} {:7} {:10}",
            interface.name, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0
        )
        .expect("write to string");
    }
    out.into_bytes()
}

/// `/proc/net/if_inet6`: address, interface, length of the prefix, scope, flags and name.
fn net_addresses(ns: &crate::socket::netif::NetNs) -> Vec<u8> {
    /// `IFA_F_PERMANENT`.
    const PERMANENT: u8 = 0x80;
    let mut out = String::new();
    for interface in ns.interfaces() {
        for own in interface.addresses.iter() {
            let std::net::IpAddr::V6(ip) = own.ip else {
                continue;
            };
            // `IPV6_ADDR_LOOPBACK` and `IPV6_ADDR_LINKLOCAL`.
            let scope = match ip {
                ip if ip.is_loopback() => 0x10,
                ip if ip.is_unicast_link_local() => 0x20,
                _ => 0,
            };
            writeln!(
                out,
                "{:032x} {:02x} {:02x} {scope:02x} {PERMANENT:02x} {:>8}",
                u128::from(ip),
                interface.index,
                own.prefix,
                interface.name
            )
            .expect("write to string");
        }
    }
    out.into_bytes()
}

/// `/proc/net/route`: the routes of IPv4 in the main table, each line filled up to 127 bytes.
/// Addresses are as they are in memory, read as a number of this machine.
fn net_routes(ns: &crate::socket::netif::NetNs) -> Vec<u8> {
    use std::net::IpAddr;
    const UP: u32 = 1;
    const GATEWAY: u32 = 2;
    const HOST: u32 = 4;
    const REJECT: u32 = 0x200;
    let number = |ip: IpAddr| match ip {
        IpAddr::V4(ip) => u32::from_le_bytes(ip.octets()),
        IpAddr::V6(_) => 0,
    };
    let head =
        "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT";
    let mut out = format!("{head:<127}\n");
    let fib = ns.fib.borrow();
    let all = fib.routes.iter();
    for one in all.filter(|one| one.table == crate::inet::fib::TABLE_MAIN && one.to.ip.is_ipv4()) {
        let hop = one.hop.as_ref();
        let device = hop.and_then(|hop| ns.device(hop.device));
        let name = device.map_or_else(|| "*".to_owned(), |device| device.name);
        let gateway = hop.and_then(|hop| hop.via);
        let mut flags = if hop.is_some() { UP } else { REJECT };
        if gateway.is_some() {
            flags |= GATEWAY;
        }
        if one.to.length == 32 {
            flags |= HOST;
        }
        let mask = u32::MAX
            .checked_shl(32 - u32::from(one.to.length))
            .unwrap_or(0);
        let line = format!(
            "{name}\t{:08X}\t{:08X}\t{flags:04X}\t0\t0\t{}\t{:08X}\t{}\t0\t0",
            number(one.to.ip),
            gateway.map_or(0, number),
            one.metric,
            mask.swap_bytes(),
            one.mtu.unwrap_or(0)
        );
        writeln!(out, "{line:<127}").expect("write to string");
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

/// `/proc/cpuinfo` as a riscv64 Linux writes it, for a program of that machine: the harts the
/// emulator gives it, with the instruction set the emulator runs.
pub(crate) fn cpuinfo_riscv64(info: &SystemInfo) -> Vec<u8> {
    let mut out = String::new();
    for cpu in 0..info.cpus {
        writeln!(
            out,
            "processor\t: {cpu}\nhart\t\t: {cpu}\nisa\t\t: {isa}\nmmu\t\t: sv39\n\
             mvendorid\t: 0x0\nmarchid\t\t: 0x0\nmimpid\t\t: 0x0\nhart isa\t: {isa}\n",
            isa = identity::RISCV64_ISA
        )
        .expect("write to string");
    }
    out.into_bytes()
}

fn ticks(time: Timespec) -> i64 {
    time.tv_sec * USER_HZ + time.tv_nsec / (1_000_000_000 / USER_HZ)
}

fn stat(boot: Timespec, info: &SystemInfo) -> Vec<u8> {
    // The kernel does not know which CPU ran what: each has an even share.
    let (user, system, idle) = info.cpu_ticks();
    let cpus = i64::from(info.cpus.max(1));
    let mut out = format!("cpu  {user} 0 {system} {idle} 0 0 0 0 0 0\n");
    for cpu in 0..info.cpus {
        writeln!(
            out,
            "cpu{cpu} {} 0 {} {} 0 0 0 0 0 0",
            user / cpus,
            system / cpus,
            idle / cpus
        )
        .expect("write to string");
    }
    write!(
        out,
        "intr 0\nctxt 0\nbtime {}\nprocesses {}\nprocs_running {}\nprocs_blocked 0\nsoftirq 0 0 0 0 0 0 0 0 0 0 0\n",
        boot.tv_sec, info.last_id, info.running
    )
    .expect("write to string");
    out.into_bytes()
}

/// `/proc/<pid>/limits`: a table whose columns tools take apart by their width.
fn limits(limits: &crate::task::Limits) -> String {
    const ROWS: [(&str, u32, &str); 16] = [
        ("Max cpu time", rlimit::RLIMIT_CPU, "seconds"),
        ("Max file size", rlimit::RLIMIT_FSIZE, "bytes"),
        ("Max data size", rlimit::RLIMIT_DATA, "bytes"),
        ("Max stack size", rlimit::RLIMIT_STACK, "bytes"),
        ("Max core file size", rlimit::RLIMIT_CORE, "bytes"),
        ("Max resident set", rlimit::RLIMIT_RSS, "bytes"),
        ("Max processes", rlimit::RLIMIT_NPROC, "processes"),
        ("Max open files", rlimit::RLIMIT_NOFILE, "files"),
        ("Max locked memory", rlimit::RLIMIT_MEMLOCK, "bytes"),
        ("Max address space", rlimit::RLIMIT_AS, "bytes"),
        ("Max file locks", rlimit::RLIMIT_LOCKS, "locks"),
        ("Max pending signals", rlimit::RLIMIT_SIGPENDING, "signals"),
        ("Max msgqueue size", rlimit::RLIMIT_MSGQUEUE, "bytes"),
        ("Max nice priority", rlimit::RLIMIT_NICE, ""),
        ("Max realtime priority", rlimit::RLIMIT_RTPRIO, ""),
        ("Max realtime timeout", rlimit::RLIMIT_RTTIME, "us"),
    ];
    let mut out = format!(
        "{:<25} {:<20} {:<20} {:<10}\n",
        "Limit", "Soft Limit", "Hard Limit", "Units"
    );
    let shown = |value: u64| match value {
        crate::abi::RLIM_INFINITY => "unlimited".to_string(),
        value => value.to_string(),
    };
    for (name, resource, unit) in ROWS {
        let Some(limit) = limits.get(resource) else {
            continue;
        };
        let (soft, hard) = (shown(limit.rlim_cur), shown(limit.rlim_max));
        let unit = if unit.is_empty() {
            String::new()
        } else {
            format!("{unit:<10}")
        };
        writeln!(out, "{name:<25} {soft:<20} {hard:<20} {unit}").expect("write to string");
    }
    out
}

fn uptime(info: &SystemInfo, ahead: Timespec) -> Vec<u8> {
    let hundredths = |time: Timespec| (time.tv_sec, time.tv_nsec / 10_000_000);
    let (secs, frac) = hundredths(add(info.uptime, ahead));
    let (_, _, idle) = info.cpu_ticks();
    format!(
        "{secs}.{frac:02} {}.{:02}\n",
        idle / USER_HZ,
        idle % USER_HZ
    )
    .into_bytes()
}
