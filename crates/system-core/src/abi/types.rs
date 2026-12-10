//! Typed syscall arguments, parsed once from raw frame values.

use super::generated::{
    Errno, Timespec, at, clock, close_range, epoll, eventfd, fcntl, open, random, rename, seek,
    statx,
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
    /// `F_SETPIPE_SZ` with the requested size in bytes.
    SetPipeSz(u32),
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
            fcntl::F_SETPIPE_SZ => Self::SetPipeSz(low_u32(arg)),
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
pub enum CloseRangeFlags {
    /// Close them.
    Close,
    /// `CLOSE_RANGE_CLOEXEC`: mark them close-on-exec and keep them open.
    SetCloexec,
}

impl CloseRangeFlags {
    /// Parses `close_range` flags; `CLOSE_RANGE_UNSHARE` has no effect on single-task processes.
    ///
    /// # Errors
    ///
    /// `EINVAL` for unknown bits.
    pub fn decode(raw: i64) -> Result<Self, Errno> {
        let bits = low_u32(raw);
        if bits & !(close_range::CLOSE_RANGE_UNSHARE | close_range::CLOSE_RANGE_CLOEXEC) != 0 {
            return Err(Errno::EINVAL);
        }
        Ok(if bits & close_range::CLOSE_RANGE_CLOEXEC != 0 {
            Self::SetCloexec
        } else {
            Self::Close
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
    /// Parses a clock id; the alarm clocks fail as on a Linux machine without an RTC.
    ///
    /// # Errors
    ///
    /// `EINVAL` for unknown ids, the alarm clocks, and per-process CPU clock encodings.
    pub fn decode(raw: i64) -> Result<Self, Errno> {
        let Ok(id) = u32::try_from(low_i32(raw)) else {
            return Err(Errno::EINVAL);
        };
        Ok(match id {
            clock::CLOCK_REALTIME => Self::Realtime,
            clock::CLOCK_MONOTONIC => Self::Monotonic,
            clock::CLOCK_PROCESS_CPUTIME_ID => Self::ProcessCputime,
            clock::CLOCK_THREAD_CPUTIME_ID => Self::ThreadCputime,
            clock::CLOCK_MONOTONIC_RAW => Self::MonotonicRaw,
            clock::CLOCK_REALTIME_COARSE => Self::RealtimeCoarse,
            clock::CLOCK_MONOTONIC_COARSE => Self::MonotonicCoarse,
            clock::CLOCK_BOOTTIME => Self::Boottime,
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
