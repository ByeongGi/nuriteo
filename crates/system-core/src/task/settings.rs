//! The settings under `/proc/sys` that root may change, each of which the kernel goes by from
//! then on. A setting that would change nothing is not here: its file cannot be written, or
//! there is none.

use std::cell::Cell;

use crate::abi::Errno;
use crate::vfs::NsKind;

/// One number. Those from [`Setting::MsgMax`] on are an IPC namespace's own; the others are
/// the system's.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Setting {
    /// Ids of processes and threads are below this.
    PidMax,
    /// The most threads there may be.
    ThreadsMax,
    /// The most open files, of everyone but root.
    FileMax,
    /// The mounts of a mount namespace.
    MountMax,
    /// The highest `RLIMIT_NOFILE`, and the end of every descriptor table.
    NrOpen,
    /// The largest pipe of a user who is not root.
    PipeMaxSize,
    /// The pages of all pipes of a user, who is not root, past which a new one is small, and
    /// past which there is none; 0 is no limit.
    PipePagesSoft,
    PipePagesHard,
    /// The seconds the holder of a lease has to give it up; 0 is for ever.
    LeaseBreakTime,
    /// The events an inotify instance holds.
    InotifyEvents,
    /// The instances and the watches a user has.
    InotifyInstances,
    InotifyWatches,
    /// The events a fanotify group holds, and the groups and the marks a user has.
    FanotifyEvents,
    FanotifyGroups,
    FanotifyMarks,
    /// The longest backlog of a listening socket.
    Somaxconn,
    /// The ports given to a socket that asks for none.
    PortFirst,
    PortLast,
    /// The namespaces of each kind a user may have made that are still there.
    MaxCgroupNs,
    MaxIpcNs,
    MaxMntNs,
    MaxNetNs,
    MaxPidNs,
    MaxTimeNs,
    MaxUserNs,
    MaxUtsNs,
    /// Whether the name of a core gets the pid of its process when `core_pattern` has it not.
    CoreUsesPid,
    /// Whether everyone may have a userfaultfd that tells of the faults of system calls.
    UnprivilegedUserfaultfd,
    /// Whether anyone may put input into the terminal of its session with `TIOCSTI`.
    LegacyTiocsti,
    /// What `perf_event_open` lets a user do who is not root, less the higher it is, and the
    /// most samples a second.
    PerfParanoid,
    PerfSampleRate,
    /// The most calls a sample has.
    PerfStack,
    /// The keys and their bytes of a user who is not root, and of root.
    KeysMax,
    KeysBytes,
    KeysRootMax,
    KeysRootBytes,
    /// The seconds after its end a key is let go of, and those a persistent keyring lasts.
    KeysGcDelay,
    KeysPersistent,
    /// The longest message, the bytes of a new queue, and the most queues.
    MsgMax,
    MsgMnb,
    MsgMni,
    /// The largest segment, the pages of them all, and the most of them.
    ShmMax,
    ShmAll,
    ShmMni,
    /// The semaphores of a set, of all sets, the operations of a `semop`, and the sets.
    SemMsl,
    SemMns,
    SemOpm,
    SemMni,
    /// POSIX message queues: the most messages and the longest one of a queue of a user who
    /// is not root, what a queue that asks for nothing gets, and the most queues.
    MqMessages,
    MqSize,
    MqMessagesDefault,
    MqSizeDefault,
    MqQueues,
}

const COUNT: usize = Setting::MqQueues as usize + 1;

/// The most `kernel.shmmax` and `kernel.shmall` can say, and what they say at boot.
const SHM_MOST: u64 = u64::MAX - (1 << 24);
pub(crate) const INT: u64 = i32::MAX as u64;

impl Setting {
    /// What it is at boot, the least and the most it can be: Linux's, where this kernel has
    /// no lower limit of its own.
    const fn values(self) -> (u64, u64, u64) {
        match self {
            Self::PidMax => (4_194_304, 301, 4_194_304),
            // Linux takes the first from the memory there is: this is that of 4 GiB.
            Self::ThreadsMax => (32_768, 20, 0x3fff_ffff),
            Self::FileMax => (i64::MAX.cast_unsigned(), 0, i64::MAX.cast_unsigned()),
            // Linux has 100 000, and can be interrupted while it copies them. Containers of
            // podman, and systemd until it is up, get by with 128.
            Self::MountMax => (4096, 1, 16_384),
            Self::NrOpen => (1_048_576, 64, INT - 63),
            Self::PipeMaxSize => (1_048_576, 4096, 1 << 31),
            Self::PipePagesSoft => (16_384, 0, INT),
            Self::PipePagesHard => (0, 0, INT),
            Self::LeaseBreakTime => (45, 0, INT),
            Self::InotifyEvents | Self::FanotifyEvents => (16_384, 0, INT),
            Self::InotifyInstances => (128, 0, INT),
            Self::InotifyWatches | Self::FanotifyMarks => (1_048_576, 0, INT),
            Self::FanotifyGroups => (128, 0, INT),
            Self::Somaxconn => (4096, 0, INT),
            Self::PortFirst => (32_768, 1, 65_535),
            Self::PortLast => (60_999, 1, 65_535),
            // Half the threads there may be, as Linux sets them at boot.
            Self::MaxCgroupNs
            | Self::MaxIpcNs
            | Self::MaxMntNs
            | Self::MaxNetNs
            | Self::MaxPidNs
            | Self::MaxTimeNs
            | Self::MaxUserNs
            | Self::MaxUtsNs => (16_384, 0, INT),
            Self::CoreUsesPid => (0, 0, INT),
            Self::UnprivilegedUserfaultfd | Self::LegacyTiocsti => (0, 0, 1),
            // `-1` is [`u64::MAX`], which a write gives by itself.
            Self::PerfParanoid => (1, 0, INT),
            Self::PerfSampleRate => (10_000, 1, 100_000),
            // Linux lets root have 655,360, of which its records hold 8,000.
            Self::PerfStack => (127, 0, 1024),
            Self::KeysMax => (200, 1, INT),
            Self::KeysBytes => (20_000, 1, INT),
            Self::KeysRootMax => (1_000_000, 1, INT),
            Self::KeysRootBytes => (25_000_000, 1, INT),
            Self::KeysGcDelay => (300, 0, INT),
            Self::KeysPersistent => (259_200, 0, INT),
            // The runners have room for a text of this many bytes.
            Self::MsgMax => (8192, 0, 8192),
            Self::MsgMnb => (16_384, 0, INT),
            Self::MsgMni | Self::SemMni => (32_000, 0, 32_768),
            Self::ShmMax | Self::ShmAll => (SHM_MOST, 0, u64::MAX),
            Self::ShmMni => (4096, 0, 32_768),
            // And for the values of this many semaphores, and this many operations.
            Self::SemMsl => (256, 0, 256),
            Self::SemMns => (32_000 * 256, 0, INT),
            Self::SemOpm => (500, 0, 500),
            Self::MqMessages | Self::MqMessagesDefault => (10, 1, 65_536),
            Self::MqSize | Self::MqSizeDefault => (8192, 128, 16 << 20),
            Self::MqQueues => (256, 0, INT),
        }
    }

    /// The one that limits the namespaces of `kind`.
    pub(crate) fn most_of(kind: NsKind) -> Self {
        match kind.of() {
            NsKind::Cgroup => Self::MaxCgroupNs,
            NsKind::Ipc => Self::MaxIpcNs,
            NsKind::Mnt => Self::MaxMntNs,
            NsKind::Net => Self::MaxNetNs,
            NsKind::Pid | NsKind::PidForChildren => Self::MaxPidNs,
            NsKind::Time | NsKind::TimeForChildren => Self::MaxTimeNs,
            NsKind::User => Self::MaxUserNs,
            NsKind::Uts => Self::MaxUtsNs,
        }
    }

    pub(crate) const fn of_ipc(self) -> bool {
        self as usize >= Self::MsgMax as usize
    }

    /// `value` as the setting takes it.
    ///
    /// # Errors
    ///
    /// `EINVAL` for a value out of its range.
    pub(crate) fn accept(self, value: u64) -> Result<u64, Errno> {
        let (_, least, most) = self.values();
        // Linux rounds the size of a pipe as `F_SETPIPE_SZ` does.
        let value = if self == Self::PipeMaxSize {
            value
                .max(least)
                .checked_next_power_of_two()
                .ok_or(Errno::EINVAL)?
        } else {
            value
        };
        if (least..=most).contains(&value) {
            Ok(value)
        } else {
            Err(Errno::EINVAL)
        }
    }

    pub(crate) const fn at_boot(self) -> u64 {
        self.values().0
    }
}

/// The values of the settings that were changed.
#[derive(Debug)]
pub(crate) struct Settings([Cell<Option<u64>>; COUNT]);

impl Default for Settings {
    fn default() -> Self {
        Self([const { Cell::new(None) }; COUNT])
    }
}

impl Settings {
    pub(crate) fn get(&self, setting: Setting) -> u64 {
        self.0[setting as usize]
            .get()
            .unwrap_or_else(|| setting.at_boot())
    }

    /// What was set, where something was.
    pub(crate) fn given(&self, setting: Setting) -> Option<u64> {
        self.0[setting as usize].get()
    }

    pub(crate) fn set(&self, setting: Setting, value: u64) {
        self.0[setting as usize].set(Some(value));
    }
}

/// The numbers of a write to a setting of `most` of them, as text. Fewer change the first.
///
/// # Errors
///
/// `EINVAL` for what is no number, and for none.
pub(crate) fn numbers(data: &[u8], most: usize) -> Result<Vec<u64>, Errno> {
    let text = std::str::from_utf8(data).map_err(|_| Errno::EINVAL)?;
    let numbers = text
        .trim_end_matches('\0')
        .split_ascii_whitespace()
        .take(most)
        .map(|word| word.parse().map_err(|_| Errno::EINVAL))
        .collect::<Result<Vec<u64>, _>>()?;
    if numbers.is_empty() {
        return Err(Errno::EINVAL);
    }
    Ok(numbers)
}
