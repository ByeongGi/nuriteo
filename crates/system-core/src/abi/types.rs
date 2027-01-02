//! Typed syscall arguments, parsed once from raw frame values.

use super::generated::{
    Errno, Msghdr, NuriteoSpawnAction, NuriteoSpawnAttr, Timespec, at, clock, close_range, epoll,
    eventfd, fcntl, limits, open, random, rename, seek, spawn, statx,
};

fn low_u32(raw: i64) -> u32 {
    u32::try_from(raw & 0xffff_ffff).expect("masked to 32 bits")
}

fn low_i32(raw: i64) -> i32 {
    low_u32(raw).cast_signed()
}

/// An `unsigned int` argument: the low 32 bits of the register.
pub(crate) fn uint(raw: i64) -> u32 {
    low_u32(raw)
}

/// An `int` or `pid_t` argument: the low 32 bits of the register, signed.
pub(crate) fn sint(raw: i64) -> i32 {
    low_i32(raw)
}

/// A `uid_t` or `gid_t` argument of a chown call; `-1` leaves the id unchanged.
pub(crate) fn owner_id(raw: i64) -> Option<u32> {
    Some(low_u32(raw)).filter(|id| *id != u32::MAX)
}

/// `RLIM_INFINITY`: no limit.
pub const RLIM_INFINITY: u64 = u64::MAX;

/// Bit Linux uses for `O_TMPFILE` without the `O_DIRECTORY` bit it requires.
const O_TMPFILE_BIT: u32 = open::O_TMPFILE & !open::O_DIRECTORY;
/// Bit `O_SYNC` adds on top of `O_DSYNC`.
const O_SYNC_BIT: u32 = open::O_SYNC & !open::O_DSYNC;

/// A file descriptor number; Linux reads it from the low 32 bits of the register.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Fd(u32);

impl Fd {
    /// Takes the low 32 bits of a raw argument as Linux does.
    #[must_use]
    pub fn from_raw(raw: i64) -> Self {
        Self(low_u32(raw))
    }

    /// Wraps a descriptor slot index.
    #[must_use]
    pub fn new(index: u32) -> Self {
        Self(index)
    }

    /// Returns the descriptor number.
    #[must_use]
    pub fn as_u32(self) -> u32 {
        self.0
    }
}

/// The base directory of a `*at` call.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DirFd {
    /// `AT_FDCWD`: the calling process's working directory.
    Cwd,
    /// A descriptor that must refer to a directory when the path is relative.
    Fd(Fd),
}

impl DirFd {
    /// Parses a raw `dirfd`; invalid descriptors fail later, only when a relative path needs them.
    #[must_use]
    pub fn from_raw(raw: i64) -> Self {
        if low_i32(raw) == at::AT_FDCWD {
            Self::Cwd
        } else {
            Self::Fd(Fd::from_raw(raw))
        }
    }
}

/// A NUL-terminated path from the frame, without its terminator.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PathArg<'f>(&'f [u8]);

impl<'f> PathArg<'f> {
    pub(crate) fn new(bytes: &'f [u8]) -> Self {
        Self(bytes)
    }

    /// Returns the path bytes.
    #[must_use]
    pub fn as_bytes(&self) -> &'f [u8] {
        self.0
    }
}

/// How an open file may be accessed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Access {
    /// `O_RDONLY`.
    Read,
    /// `O_WRONLY`.
    Write,
    /// `O_RDWR`.
    ReadWrite,
    /// Access mode 3: neither read nor write, used for ioctl-only opens.
    None,
}

impl Access {
    /// Returns whether reads are allowed.
    #[must_use]
    pub fn readable(self) -> bool {
        matches!(self, Self::Read | Self::ReadWrite)
    }

    /// Returns whether writes are allowed.
    #[must_use]
    pub fn writable(self) -> bool {
        matches!(self, Self::Write | Self::ReadWrite)
    }
}

/// `open` flags as Linux keeps them after `openat` validated the call.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct OpenFlags(u32);

impl OpenFlags {
    /// Bits `openat` keeps; Linux clears every other bit without an error.
    const VALID: u32 = open::O_ACCMODE
        | open::O_CREAT
        | open::O_EXCL
        | open::O_NOCTTY
        | open::O_TRUNC
        | open::O_APPEND
        | open::O_NONBLOCK
        | open::O_SYNC
        | open::O_DSYNC
        | open::O_ASYNC
        | open::O_DIRECT
        | open::O_LARGEFILE
        | open::O_DIRECTORY
        | open::O_NOFOLLOW
        | open::O_NOATIME
        | open::O_CLOEXEC
        | open::O_PATH
        | open::O_TMPFILE;

    /// Bits `O_PATH` keeps; Linux clears the rest.
    const PATH_FLAGS: u32 = open::O_DIRECTORY | open::O_NOFOLLOW | open::O_PATH | open::O_CLOEXEC;

    /// Flags `F_SETFL` may change.
    pub(crate) const SETFL_MASK: u32 =
        open::O_APPEND | open::O_NONBLOCK | open::O_ASYNC | open::O_DIRECT | open::O_NOATIME;

    /// Flags that only affect the open call and are not kept on the open file.
    pub(crate) const OPEN_ONLY: u32 =
        open::O_CREAT | open::O_EXCL | open::O_NOCTTY | open::O_TRUNC | open::O_CLOEXEC;

    /// Parses `openat` flags as Linux `build_open_how` and `build_open_flags` do.
    ///
    /// Unknown bits are cleared, `O_LARGEFILE` is added, `O_PATH` clears every flag it ignores,
    /// and `O_SYNC` implies `O_DSYNC`.
    ///
    /// # Errors
    ///
    /// `EINVAL` for `O_CREAT | O_DIRECTORY`, and for `O_TMPFILE` without `O_DIRECTORY` or
    /// without write access.
    pub fn decode(raw: i64) -> Result<Self, Errno> {
        let mut bits = (low_u32(raw) & Self::VALID) | open::O_LARGEFILE;
        if bits & open::O_PATH != 0 {
            bits &= Self::PATH_FLAGS;
        }
        let flags = Self(bits);
        if flags.has(open::O_CREAT | open::O_DIRECTORY) {
            return Err(Errno::EINVAL);
        }
        if bits & O_TMPFILE_BIT != 0
            && (!flags.has(open::O_DIRECTORY) || flags.access() == Access::Read)
        {
            return Err(Errno::EINVAL);
        }
        if bits & O_SYNC_BIT != 0 {
            bits |= open::O_DSYNC;
        }
        Ok(Self(bits))
    }

    /// Returns whether the flags ask for `O_TMPFILE`.
    #[must_use]
    pub fn tmpfile(self) -> bool {
        self.0 & O_TMPFILE_BIT != 0
    }

    /// Wraps bits the kernel already validated.
    pub(crate) fn from_bits(bits: u32) -> Self {
        Self(bits)
    }

    /// Returns the raw bits.
    #[must_use]
    pub fn bits(self) -> u32 {
        self.0
    }

    /// Returns whether every bit of `flag` is set.
    #[must_use]
    pub fn has(self, flag: u32) -> bool {
        self.0 & flag == flag
    }

    /// Returns the access mode.
    #[must_use]
    pub fn access(self) -> Access {
        match self.0 & open::O_ACCMODE {
            open::O_RDONLY => Access::Read,
            open::O_WRONLY => Access::Write,
            open::O_RDWR => Access::ReadWrite,
            _ => Access::None,
        }
    }
}

/// Permission and special mode bits (`07777`); Linux ignores higher bits.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Mode(u32);

impl Mode {
    /// Keeps the permission and special bits of a raw argument.
    #[must_use]
    pub fn from_raw(raw: i64) -> Self {
        Self(low_u32(raw) & 0o7777)
    }

    /// Wraps permission bits.
    #[must_use]
    pub fn new(bits: u32) -> Self {
        Self(bits & 0o7777)
    }

    /// Returns the bits.
    #[must_use]
    pub fn bits(self) -> u32 {
        self.0
    }
}

/// `AT_*` flags validated against the set one syscall accepts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AtFlags(u32);

impl AtFlags {
    /// Parses flags, accepting only bits in `allowed`.
    ///
    /// # Errors
    ///
    /// `EINVAL` when a bit outside `allowed` is set.
    pub fn decode(raw: i64, allowed: u32) -> Result<Self, Errno> {
        let bits = low_u32(raw);
        if bits & !allowed != 0 {
            return Err(Errno::EINVAL);
        }
        Ok(Self(bits))
    }

    /// Parses flags like [`AtFlags::decode`] and also rejects setting every bit of `exclusive`.
    ///
    /// # Errors
    ///
    /// `EINVAL` when a bit outside `allowed` is set or all bits of `exclusive` are set.
    pub fn decode_exclusive(raw: i64, allowed: u32, exclusive: u32) -> Result<Self, Errno> {
        let flags = Self::decode(raw, allowed)?;
        if flags.0 & exclusive == exclusive {
            return Err(Errno::EINVAL);
        }
        Ok(flags)
    }

    /// Returns whether `flag` is set.
    #[must_use]
    pub fn has(self, flag: u32) -> bool {
        self.0 & flag != 0
    }
}

/// `renameat2` behavior when the target exists.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RenameFlags {
    /// Replace the target; `Whiteout::Leave` is `RENAME_WHITEOUT`.
    Replace(Whiteout),
    /// `RENAME_NOREPLACE`: fail with `EEXIST` when the target exists.
    NoReplace(Whiteout),
    /// `RENAME_EXCHANGE`: swap source and target, which must both exist.
    Exchange,
}

/// Whether `renameat2` leaves a whiteout device at the source name.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Whiteout {
    /// The source name disappears.
    None,
    /// `RENAME_WHITEOUT`: a 0:0 character device takes the source name.
    Leave,
}

impl RenameFlags {
    /// Parses `renameat2` flags.
    ///
    /// # Errors
    ///
    /// `EINVAL` for unknown bits and for `RENAME_EXCHANGE` with another flag.
    pub fn decode(raw: i64) -> Result<Self, Errno> {
        let bits = low_u32(raw);
        let known = rename::RENAME_NOREPLACE | rename::RENAME_EXCHANGE | rename::RENAME_WHITEOUT;
        if bits & !known != 0 {
            return Err(Errno::EINVAL);
        }
        let whiteout = if bits & rename::RENAME_WHITEOUT != 0 {
            Whiteout::Leave
        } else {
            Whiteout::None
        };
        Ok(match bits & !rename::RENAME_WHITEOUT {
            0 => Self::Replace(whiteout),
            rename::RENAME_NOREPLACE => Self::NoReplace(whiteout),
            rename::RENAME_EXCHANGE if whiteout == Whiteout::None => Self::Exchange,
            _ => return Err(Errno::EINVAL),
        })
    }
}

/// Whether a new descriptor is closed on exec.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Cloexec {
    /// The descriptor survives exec.
    Keep,
    /// The descriptor is closed on exec.
    Close,
}

/// `dup3` flags: only `O_CLOEXEC` is accepted.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Dup3Flags(pub Cloexec);

impl Dup3Flags {
    /// Parses `dup3` flags.
    ///
    /// # Errors
    ///
    /// `EINVAL` for any bit other than `O_CLOEXEC`.
    pub fn decode(raw: i64) -> Result<Self, Errno> {
        match low_u32(raw) {
            0 => Ok(Self(Cloexec::Keep)),
            open::O_CLOEXEC => Ok(Self(Cloexec::Close)),
            _ => Err(Errno::EINVAL),
        }
    }
}

/// `faccessat` mode: `F_OK` or a mask of `R_OK`, `W_OK`, `X_OK`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AccessMode(u32);

impl AccessMode {
    /// Parses an access mode.
    ///
    /// # Errors
    ///
    /// `EINVAL` when bits outside `R_OK | W_OK | X_OK` are set.
    pub fn decode(raw: i64) -> Result<Self, Errno> {
        let bits = low_u32(raw);
        if bits & !0o7 != 0 {
            return Err(Errno::EINVAL);
        }
        Ok(Self(bits))
    }

    /// Returns the `rwx` mask in the low three bits.
    #[must_use]
    pub fn bits(self) -> u32 {
        self.0
    }
}

/// `lseek` origin.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Whence {
    /// `SEEK_SET`.
    Set,
    /// `SEEK_CUR`.
    Cur,
    /// `SEEK_END`.
    End,
    /// `SEEK_DATA`.
    Data,
    /// `SEEK_HOLE`.
    Hole,
}

impl Whence {
    /// Parses a whence value.
    ///
    /// # Errors
    ///
    /// `EINVAL` for unknown values.
    pub fn decode(raw: i64) -> Result<Self, Errno> {
        Ok(match low_u32(raw) {
            seek::SEEK_SET => Self::Set,
            seek::SEEK_CUR => Self::Cur,
            seek::SEEK_END => Self::End,
            seek::SEEK_DATA => Self::Data,
            seek::SEEK_HOLE => Self::Hole,
            _ => return Err(Errno::EINVAL),
        })
    }
}

/// A supported `fcntl` command with its argument.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FcntlCmd {
    /// `F_DUPFD` or `F_DUPFD_CLOEXEC`: duplicate to the lowest free descriptor at or above `min`.
    DupFd {
        /// Lowest acceptable descriptor number.
        min: u32,
        /// Close-on-exec flag of the new descriptor.
        cloexec: Cloexec,
    },
    /// `F_GETFD`.
    GetFd,
    /// `F_SETFD`.
    SetFd(Cloexec),
    /// `F_GETFL`.
    GetFl,
    /// `F_SETFL` with the raw requested flags.
    SetFl(u32),
    /// `F_GETPIPE_SZ`.
    GetPipeSz,
    /// `F_SETOWN`: the process, or as a negative number the process group, that `SIGIO` goes to.
    SetOwn(i32),
    /// `F_GETOWN`.
    GetOwn,
    /// `F_SETOWN_EX`: a thread, a process or a group (`F_OWNER_*`), and its id. The runner
    /// passes both in one number: the kind is the high half.
    SetOwnEx {
        /// `F_OWNER_TID`, `F_OWNER_PID` or `F_OWNER_PGRP`.
        kind: u32,
        /// The id.
        id: i32,
    },
    /// `F_GETOWN_EX`: the same number.
    GetOwnEx,
    /// `F_SETSIG`: the signal sent in place of `SIGIO`.
    SetSig(i32),
    /// `F_GETSIG`.
    GetSig,
    /// `F_SETLEASE`: `F_RDLCK`, `F_WRLCK`, or `F_UNLCK` to give the lease up.
    SetLease(i32),
    /// `F_GETLEASE`.
    GetLease,
    /// `F_CREATED_QUERY`: whether the open that made the description made the file.
    CreatedQuery,
    /// `F_SETPIPE_SZ` with the requested size in bytes.
    SetPipeSz(u32),
    /// `F_ADD_SEALS` with the seals to add.
    AddSeals(u32),
    /// `F_GET_SEALS`.
    GetSeals,
}

impl FcntlCmd {
    /// Parses a command and its argument.
    ///
    /// # Errors
    ///
    /// `EINVAL` for commands the kernel does not support.
    pub fn decode(cmd: i64, arg: i64) -> Result<Self, Errno> {
        Ok(match low_u32(cmd) {
            fcntl::F_DUPFD => Self::DupFd {
                min: low_u32(arg),
                cloexec: Cloexec::Keep,
            },
            fcntl::F_DUPFD_CLOEXEC => Self::DupFd {
                min: low_u32(arg),
                cloexec: Cloexec::Close,
            },
            fcntl::F_GETFD => Self::GetFd,
            fcntl::F_SETFD if low_u32(arg) & fcntl::FD_CLOEXEC != 0 => Self::SetFd(Cloexec::Close),
            fcntl::F_SETFD => Self::SetFd(Cloexec::Keep),
            fcntl::F_GETFL => Self::GetFl,
            fcntl::F_SETFL => Self::SetFl(low_u32(arg)),
            fcntl::F_GETPIPE_SZ => Self::GetPipeSz,
            fcntl::F_SETOWN => Self::SetOwn(low_u32(arg).cast_signed()),
            fcntl::F_GETOWN => Self::GetOwn,
            fcntl::F_SETOWN_EX => Self::SetOwnEx {
                kind: low_u32(arg >> 32),
                id: low_u32(arg).cast_signed(),
            },
            fcntl::F_GETOWN_EX => Self::GetOwnEx,
            fcntl::F_SETSIG => Self::SetSig(low_u32(arg).cast_signed()),
            fcntl::F_GETSIG => Self::GetSig,
            fcntl::F_SETLEASE => Self::SetLease(low_u32(arg).cast_signed()),
            fcntl::F_GETLEASE => Self::GetLease,
            fcntl::F_CREATED_QUERY => Self::CreatedQuery,
            fcntl::F_SETPIPE_SZ => Self::SetPipeSz(low_u32(arg)),
            fcntl::F_ADD_SEALS => Self::AddSeals(low_u32(arg)),
            fcntl::F_GET_SEALS => Self::GetSeals,
            _ => return Err(Errno::EINVAL),
        })
    }
}

/// Flag bits of a call that rejects every bit outside `KNOWN`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct KnownFlags<const KNOWN: u32>(u32);

impl<const KNOWN: u32> KnownFlags<KNOWN> {
    /// Parses flags.
    ///
    /// # Errors
    ///
    /// `EINVAL` when a bit outside `KNOWN` is set.
    pub fn decode(raw: i64) -> Result<Self, Errno> {
        let bits = low_u32(raw);
        if bits & !KNOWN != 0 {
            return Err(Errno::EINVAL);
        }
        Ok(Self(bits))
    }

    /// Returns the raw bits.
    #[must_use]
    pub fn bits(self) -> u32 {
        self.0
    }

    /// Returns whether every bit of `flag` is set.
    #[must_use]
    pub fn has(self, flag: u32) -> bool {
        self.0 & flag == flag
    }

    /// Close-on-exec for the new descriptors; every flag set here uses the `O_CLOEXEC` bit.
    #[must_use]
    pub fn cloexec(self) -> Cloexec {
        if self.has(open::O_CLOEXEC) {
            Cloexec::Close
        } else {
            Cloexec::Keep
        }
    }
}

/// `pipe2` flags.
pub type PipeFlags = KnownFlags<{ open::O_CLOEXEC | open::O_NONBLOCK | open::O_DIRECT }>;
/// `eventfd2` flags.
pub type EventFdFlags =
    KnownFlags<{ eventfd::EFD_SEMAPHORE | eventfd::EFD_CLOEXEC | eventfd::EFD_NONBLOCK }>;
/// `epoll_create1` flags.
pub type EpollCreateFlags = KnownFlags<{ epoll::EPOLL_CLOEXEC }>;

/// Reads two consecutive `timespec` values.
pub(crate) fn timespec_pair(bytes: &[u8]) -> [Timespec; 2] {
    [
        Timespec::decode(bytes),
        Timespec::decode(&bytes[Timespec::SIZE..]),
    ]
}

/// What `close_range` does to the descriptors in its range.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct CloseRangeFlags {
    /// `CLOSE_RANGE_CLOEXEC`: mark them close-on-exec and keep them open.
    pub mark: bool,
    /// `CLOSE_RANGE_UNSHARE`: take a table of the caller's own first.
    pub unshare: bool,
}

impl CloseRangeFlags {
    /// Parses `close_range` flags.
    ///
    /// # Errors
    ///
    /// `EINVAL` for unknown bits.
    pub fn decode(raw: i64) -> Result<Self, Errno> {
        let bits = low_u32(raw);
        if bits & !(close_range::CLOSE_RANGE_UNSHARE | close_range::CLOSE_RANGE_CLOEXEC) != 0 {
            return Err(Errno::EINVAL);
        }
        Ok(Self {
            mark: bits & close_range::CLOSE_RANGE_CLOEXEC != 0,
            unshare: bits & close_range::CLOSE_RANGE_UNSHARE != 0,
        })
    }
}

/// `getrandom` flags; the pool is always ready, so none of them changes the result.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct GetrandomFlags(u32);

impl GetrandomFlags {
    /// Parses `getrandom` flags.
    ///
    /// # Errors
    ///
    /// `EINVAL` for unknown bits and for `GRND_INSECURE` with `GRND_RANDOM`.
    pub fn decode(raw: i64) -> Result<Self, Errno> {
        let bits = low_u32(raw);
        let both = random::GRND_INSECURE | random::GRND_RANDOM;
        if bits & !(random::GRND_NONBLOCK | both) != 0 || bits & both == both {
            return Err(Errno::EINVAL);
        }
        Ok(Self(bits))
    }

    /// Returns the raw bits.
    #[must_use]
    pub fn bits(self) -> u32 {
        self.0
    }
}

/// A clock `clock_gettime` and `clock_getres` accept.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ClockId {
    /// `CLOCK_REALTIME`.
    Realtime,
    /// `CLOCK_MONOTONIC`.
    Monotonic,
    /// `CLOCK_PROCESS_CPUTIME_ID`.
    ProcessCputime,
    /// `CLOCK_THREAD_CPUTIME_ID`.
    ThreadCputime,
    /// `CLOCK_MONOTONIC_RAW`.
    MonotonicRaw,
    /// `CLOCK_REALTIME_COARSE`.
    RealtimeCoarse,
    /// `CLOCK_MONOTONIC_COARSE`.
    MonotonicCoarse,
    /// `CLOCK_BOOTTIME`.
    Boottime,
    /// `CLOCK_TAI`.
    Tai,
}

impl ClockId {
    /// Parses a clock id; the clocks that wake the machine are the ones they are named for, as
    /// the machine never sleeps.
    ///
    /// # Errors
    ///
    /// `EINVAL` for unknown ids and per-process CPU clock encodings.
    pub fn decode(raw: i64) -> Result<Self, Errno> {
        let Ok(id) = u32::try_from(low_i32(raw)) else {
            return Err(Errno::EINVAL);
        };
        Ok(match id {
            clock::CLOCK_REALTIME | clock::CLOCK_REALTIME_ALARM => Self::Realtime,
            clock::CLOCK_MONOTONIC => Self::Monotonic,
            clock::CLOCK_PROCESS_CPUTIME_ID => Self::ProcessCputime,
            clock::CLOCK_THREAD_CPUTIME_ID => Self::ThreadCputime,
            clock::CLOCK_MONOTONIC_RAW => Self::MonotonicRaw,
            clock::CLOCK_REALTIME_COARSE => Self::RealtimeCoarse,
            clock::CLOCK_MONOTONIC_COARSE => Self::MonotonicCoarse,
            clock::CLOCK_BOOTTIME | clock::CLOCK_BOOTTIME_ALARM => Self::Boottime,
            clock::CLOCK_TAI => Self::Tai,
            _ => return Err(Errno::EINVAL),
        })
    }
}

/// The fields a `statx` caller asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct StatxMask(u32);

impl StatxMask {
    /// Parses a `statx` mask; unknown request bits other than the reserved one are ignored.
    ///
    /// # Errors
    ///
    /// `EINVAL` when `STATX__RESERVED` is set.
    pub fn decode(raw: i64) -> Result<Self, Errno> {
        let bits = low_u32(raw);
        if bits & statx::STATX__RESERVED != 0 {
            return Err(Errno::EINVAL);
        }
        Ok(Self(bits))
    }

    /// Returns the requested bits.
    #[must_use]
    pub fn bits(self) -> u32 {
        self.0
    }
}

/// A decoded `nuriteo_spawn` block: what the child gets besides the executable path.
#[derive(Debug)]
pub struct SpawnRequest<'f> {
    /// Process group: `None` keeps the parent's, `Some(0)` makes the child a group leader.
    pub pgroup: Option<i32>,
    /// `POSIX_SPAWN_SETSID`: the child starts a new session.
    pub setsid: bool,
    /// `POSIX_SPAWN_SETSIGMASK`: the child's signal mask; `None` inherits the caller's.
    pub sigmask: Option<u64>,
    /// `POSIX_SPAWN_SETSIGDEF`: signals reset to `SIG_DFL` in the child.
    pub sigdefault: u64,
    /// Argument strings without their terminators.
    pub argv: Vec<&'f [u8]>,
    /// Environment strings without their terminators.
    pub envp: Vec<&'f [u8]>,
    /// File actions, applied in order.
    pub actions: Vec<FileAction<'f>>,
}

/// One `posix_spawn` file action.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileAction<'f> {
    /// Close `fd`; a descriptor that is not open is skipped, as glibc does.
    Close(Fd),
    /// `dup2(from, to)`; equal descriptors clear close-on-exec.
    Dup2 {
        /// Source descriptor.
        from: Fd,
        /// Target descriptor.
        to: Fd,
    },
    /// Open `path` and place the result at `fd`.
    Open {
        /// Target descriptor.
        fd: Fd,
        /// Path, relative to the child's working directory.
        path: PathArg<'f>,
        /// Open flags.
        flags: OpenFlags,
        /// Creation mode.
        mode: Mode,
    },
    /// Change the child's working directory.
    Chdir(PathArg<'f>),
    /// Change the child's working directory to the directory `fd` refers to.
    Fchdir(Fd),
}

impl<'f> SpawnRequest<'f> {
    /// Parses a spawn block laid out as `nuriteo_spawn_attr` in the syscall table.
    ///
    /// # Errors
    ///
    /// `EINVAL` for unknown flags or action kinds, a truncated block, strings without a
    /// terminator, or trailing bytes; `ENAMETOOLONG` for a path of `PATH_MAX` bytes or more.
    pub fn decode(block: &'f [u8]) -> Result<Self, Errno> {
        let head = block
            .get(..NuriteoSpawnAttr::SIZE)
            .map(NuriteoSpawnAttr::decode)
            .ok_or(Errno::EINVAL)?;
        let known = spawn::POSIX_SPAWN_RESETIDS
            | spawn::POSIX_SPAWN_SETPGROUP
            | spawn::POSIX_SPAWN_SETSIGDEF
            | spawn::POSIX_SPAWN_SETSIGMASK
            | spawn::POSIX_SPAWN_SETSID;
        if head.flags & !known != 0 {
            return Err(Errno::EINVAL);
        }
        let mut rest = &block[NuriteoSpawnAttr::SIZE..];
        let mut strings = |count: u32| -> Result<Vec<&'f [u8]>, Errno> {
            (0..count).map(|_| take_string(&mut rest)).collect()
        };
        let argv = strings(head.argc)?;
        let envp = strings(head.envc)?;
        let mut actions = Vec::new();
        for _ in 0..head.nactions {
            let action = rest
                .get(..NuriteoSpawnAction::SIZE)
                .map(NuriteoSpawnAction::decode)
                .ok_or(Errno::EINVAL)?;
            rest = &rest[NuriteoSpawnAction::SIZE..];
            let fd = Fd::from_raw(i64::from(action.fd));
            actions.push(match action.kind {
                spawn::SPAWN_CLOSE => FileAction::Close(fd),
                spawn::SPAWN_DUP2 => FileAction::Dup2 {
                    from: Fd::from_raw(i64::from(action.src)),
                    to: fd,
                },
                spawn::SPAWN_OPEN => FileAction::Open {
                    fd,
                    path: take_path(&mut rest)?,
                    flags: OpenFlags::decode(i64::from(action.flags))?,
                    mode: Mode::new(action.mode),
                },
                spawn::SPAWN_CHDIR => FileAction::Chdir(take_path(&mut rest)?),
                spawn::SPAWN_FCHDIR => FileAction::Fchdir(fd),
                _ => return Err(Errno::EINVAL),
            });
        }
        if !rest.is_empty() {
            return Err(Errno::EINVAL);
        }
        let has = |flag: u32| head.flags & flag != 0;
        Ok(Self {
            pgroup: has(spawn::POSIX_SPAWN_SETPGROUP).then_some(head.pgroup),
            setsid: has(spawn::POSIX_SPAWN_SETSID),
            sigmask: has(spawn::POSIX_SPAWN_SETSIGMASK).then_some(head.sigmask),
            sigdefault: if has(spawn::POSIX_SPAWN_SETSIGDEF) {
                head.sigdefault
            } else {
                0
            },
            argv,
            envp,
            actions,
        })
    }
}

/// Splits a NUL-terminated string off the front of `rest`.
fn take_string<'f>(rest: &mut &'f [u8]) -> Result<&'f [u8], Errno> {
    let end = rest
        .iter()
        .position(|byte| *byte == 0)
        .ok_or(Errno::EINVAL)?;
    let (string, tail) = rest.split_at(end);
    *rest = &tail[1..];
    Ok(string)
}

fn take_path<'f>(rest: &mut &'f [u8]) -> Result<PathArg<'f>, Errno> {
    let path = take_string(rest)?;
    if path.len() >= limits::PATH_MAX {
        return Err(Errno::ENAMETOOLONG);
    }
    Ok(PathArg::new(path))
}

/// Encodes a `nuriteo_spawn` block for callers: the runner shims and tests.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SpawnBlock {
    head: NuriteoSpawnAttr,
    strings: Vec<u8>,
    actions: Vec<u8>,
}

impl SpawnBlock {
    /// A block with `argv`, an empty environment, and no attributes or actions.
    #[must_use]
    pub fn new(argv: &[&[u8]]) -> Self {
        let mut block = Self::default();
        for arg in argv {
            block.strings.extend_from_slice(arg);
            block.strings.push(0);
        }
        block.head.argc = u32::try_from(argv.len()).expect("argument counts fit in u32");
        block
    }

    /// Appends environment strings after the argument strings.
    pub fn env(&mut self, envp: &[&[u8]]) -> &mut Self {
        for var in envp {
            self.strings.extend_from_slice(var);
            self.strings.push(0);
        }
        self.head.envc += u32::try_from(envp.len()).expect("environment counts fit in u32");
        self
    }

    /// `POSIX_SPAWN_SETPGROUP` with `pgroup`; 0 makes the child a group leader.
    pub fn pgroup(&mut self, pgroup: i32) -> &mut Self {
        self.head.flags |= spawn::POSIX_SPAWN_SETPGROUP;
        self.head.pgroup = pgroup;
        self
    }

    /// `POSIX_SPAWN_SETSID`.
    pub fn setsid(&mut self) -> &mut Self {
        self.head.flags |= spawn::POSIX_SPAWN_SETSID;
        self
    }

    /// `POSIX_SPAWN_SETSIGMASK` with `mask`.
    pub fn sigmask(&mut self, mask: u64) -> &mut Self {
        self.head.flags |= spawn::POSIX_SPAWN_SETSIGMASK;
        self.head.sigmask = mask;
        self
    }

    /// `POSIX_SPAWN_SETSIGDEF` with `set`.
    pub fn sigdefault(&mut self, set: u64) -> &mut Self {
        self.head.flags |= spawn::POSIX_SPAWN_SETSIGDEF;
        self.head.sigdefault = set;
        self
    }

    /// A close action.
    pub fn close(&mut self, fd: i32) -> &mut Self {
        self.action(spawn::SPAWN_CLOSE, fd, 0, 0, 0, None)
    }

    /// A `dup2(from, to)` action.
    pub fn dup2(&mut self, from: i32, to: i32) -> &mut Self {
        self.action(spawn::SPAWN_DUP2, to, from, 0, 0, None)
    }

    /// An open action placing `path` at `fd`.
    pub fn open(&mut self, fd: i32, path: &[u8], flags: u32, mode: u32) -> &mut Self {
        self.action(spawn::SPAWN_OPEN, fd, 0, flags, mode, Some(path))
    }

    /// A `chdir` action.
    pub fn chdir(&mut self, path: &[u8]) -> &mut Self {
        self.action(spawn::SPAWN_CHDIR, 0, 0, 0, 0, Some(path))
    }

    /// An `fchdir` action.
    pub fn fchdir(&mut self, fd: i32) -> &mut Self {
        self.action(spawn::SPAWN_FCHDIR, fd, 0, 0, 0, None)
    }

    fn action(
        &mut self,
        kind: u32,
        fd: i32,
        src: i32,
        flags: u32,
        mode: u32,
        path: Option<&[u8]>,
    ) -> &mut Self {
        let mut bytes = [0; NuriteoSpawnAction::SIZE];
        NuriteoSpawnAction {
            kind,
            fd,
            src,
            flags,
            mode,
        }
        .encode(&mut bytes);
        self.actions.extend_from_slice(&bytes);
        if let Some(path) = path {
            self.actions.extend_from_slice(path);
            self.actions.push(0);
        }
        self.head.nactions += 1;
        self
    }

    /// The block bytes.
    #[must_use]
    pub fn encode(&self) -> Vec<u8> {
        let mut bytes = vec![0; NuriteoSpawnAttr::SIZE];
        self.head.encode(&mut bytes);
        bytes.extend_from_slice(&self.strings);
        bytes.extend_from_slice(&self.actions);
        bytes
    }
}

/// The fourth `futex` argument, decoded by the operation it belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FutexTimeout {
    /// A wait with a null `timespec`: no time limit.
    Forever,
    /// A wait's `timespec`: relative for `FUTEX_WAIT`, absolute for `FUTEX_WAIT_BITSET`.
    At(Timespec),
    /// `val2` of a requeue: how many waiters move.
    Value(u32),
    /// An operation that ignores the argument.
    Unused,
}

/// An output buffer whose capacity comes from a `socklen_t` the caller passes by pointer, as
/// `accept`, `getsockname`, `recvfrom`, and `getsockopt` take it; the call stores the full
/// length back in that word.
#[derive(Debug)]
pub struct SizedOut<'f> {
    buf: &'f mut [u8],
    len: &'f mut [u8],
}

impl SizedOut<'_> {
    /// Bytes the caller made room for.
    #[must_use]
    pub fn capacity(&self) -> usize {
        self.buf.len()
    }

    /// Copies as much of `value` as fits and stores `value.len()` as the length.
    pub fn put(&mut self, value: &[u8]) {
        let n = value.len().min(self.buf.len());
        self.buf[..n].copy_from_slice(&value[..n]);
        self.set_len(value.len());
    }

    /// Copies as much of `value` as fits and stores the bytes copied as the length, as
    /// `getsockopt` reports.
    pub fn put_min(&mut self, value: &[u8]) {
        let n = value.len().min(self.buf.len());
        self.buf[..n].copy_from_slice(&value[..n]);
        self.set_len(n);
    }

    /// How many bytes the caller has room for.
    #[must_use]
    pub fn room(&self) -> usize {
        self.buf.len()
    }

    /// Stores `len` in the caller's length word.
    pub fn set_len(&mut self, len: usize) {
        let len = u32::try_from(len).expect("socket values are small");
        self.len.copy_from_slice(&len.to_le_bytes());
    }
}

/// The parts of a `msghdr` that `sendmsg` reads.
#[derive(Debug)]
pub struct MsgIn<'f> {
    /// `msg_name`, or `None` for a null pointer.
    pub name: Option<&'f [u8]>,
    /// The `msg_iov` buffers.
    pub iov: Vec<&'f [u8]>,
    /// The `msg_control` bytes.
    pub control: &'f [u8],
}

/// A `msghdr` that `recvmsg` fills: the header and the buffers it points at.
#[derive(Debug)]
pub struct MsgOut<'f> {
    header: &'f mut [u8],
    /// `msg_name`, or `None` for a null pointer.
    pub name: Option<&'f mut [u8]>,
    /// The `msg_iov` buffers.
    pub iov: Vec<&'f mut [u8]>,
    /// `msg_control`, or `None` for a null pointer.
    pub control: Option<&'f mut [u8]>,
}

impl MsgOut<'_> {
    /// Stores `msg_namelen`, `msg_controllen`, and `msg_flags` in the header.
    pub fn finish(&mut self, namelen: usize, controllen: usize, flags: u32) {
        let namelen = u32::try_from(namelen).expect("addresses are small");
        let at = Msghdr::OFFSET_MSG_NAMELEN;
        self.header[at..at + 4].copy_from_slice(&namelen.to_le_bytes());
        let at = Msghdr::OFFSET_MSG_CONTROLLEN;
        self.header[at..at + 8].copy_from_slice(&(controllen as u64).to_le_bytes());
        let at = Msghdr::OFFSET_MSG_FLAGS;
        self.header[at..at + 4].copy_from_slice(&flags.to_le_bytes());
    }
}

impl<'f> SizedOut<'f> {
    pub(super) fn new(buf: &'f mut [u8], len: &'f mut [u8]) -> Self {
        Self { buf, len }
    }
}

impl<'f> MsgOut<'f> {
    pub(super) fn new(
        header: &'f mut [u8],
        name: Option<&'f mut [u8]>,
        iov: Vec<&'f mut [u8]>,
        control: Option<&'f mut [u8]>,
    ) -> Self {
        Self {
            header,
            name,
            iov,
            control,
        }
    }
}
