//! Scripts: sequences of raw syscalls with the comparison each step expects.

use system_core::abi::{
    EpollEvent, FRAME_ARG_COUNT, Pollfd, Sigaction, Siginfo, StackT, Timespec, at, nr,
    signal as sig,
};

use crate::outcome::{Ids, Outcome};

/// Pseudo-syscall number of a step that reports and clears the handler runs its process
/// recorded; each runner answers it without a syscall.
pub const DELIVERIES: u32 = 0x8f00;

/// Pseudo-syscall number of a `read` that reads on until the descriptor has nothing more
/// (`EAGAIN`, end of file, or a full buffer) and returns all it read. A pty end takes what the
/// other end wrote a byte or a chunk at a time, and Linux moves each chunk into the line
/// discipline from a kernel worker: one read can see part of it. A read that finds nothing runs
/// the pending work first, so reading until nothing is left sees all of it. The virtual kernel
/// delivers at once and runs it as one `read`.
pub const READ_DRAINED: u32 = 0x8f01;

/// Handler address the virtual runner registers for [`Disposition::Record`].
pub const HANDLER_TOKEN: u64 = 0x5157_0000;

/// Which process a step runs in; `TaskLabel(0)` is the first process.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct TaskLabel(pub u8);

/// One raw argument, resolved by each runner into a register value.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Arg {
    /// A plain integer.
    Int(i64),
    /// The return value of an earlier step, by index.
    Ret(usize),
    /// Input bytes passed by pointer.
    In(Vec<u8>),
    /// A path passed by pointer with a NUL terminator appended.
    Str(Vec<u8>),
    /// An absolute path under the runner's scratch directory, NUL-terminated.
    RootPath(Vec<u8>),
    /// An output buffer of this many bytes passed by pointer.
    Out(usize),
    /// An `iovec` array whose entries point at these input buffers.
    IovIn(Vec<Vec<u8>>),
    /// An `iovec` array whose entries point at output buffers of these lengths.
    IovOut(Vec<usize>),
    /// A null pointer.
    Null,
    /// The `index`-th 32-bit integer in the output of an earlier step, such as a `pipe2` fd.
    OutInt {
        /// Index of the earlier step.
        step: usize,
        /// Which integer of its output.
        index: usize,
    },
    /// Bytes passed by pointer with 32-bit fields filled in from other arguments when the step
    /// runs; `inout` buffers are also read back as output.
    Template {
        /// The bytes before the fields are filled in.
        bytes: Vec<u8>,
        /// Byte offsets and the integer arguments written there.
        fields: Vec<(usize, Arg)>,
        /// Whether the kernel overwrites the buffer.
        inout: bool,
    },
    /// The pid of the process `label` runs in.
    Pid(TaskLabel),
    /// Minus the pid of the process `label` runs in, naming the process group it leads.
    Group(TaskLabel),
    /// The thread id of `label`.
    Tid(TaskLabel),
    /// A `struct sigaction` passed by pointer.
    Action(Action),
    /// The child a spawn step creates; the only argument of [`sys::spawn`].
    Spawn(Box<Spawn>),
    /// A `msghdr` for `sendmsg`: an optional name, iovec buffers, and control bytes, which may
    /// be a template whose descriptor fields are filled in when the step runs.
    MsgIn {
        /// `msg_name` bytes.
        name: Option<Vec<u8>>,
        /// The data buffers.
        iov: Vec<Vec<u8>>,
        /// `msg_control`: [`Arg::In`], a [`Arg::Template`], or [`Arg::Null`].
        control: Box<Arg>,
    },
    /// A `msghdr` for `recvmsg` with buffers of these lengths; zero is a null pointer.
    MsgOut {
        /// `msg_name` length.
        name: usize,
        /// The data buffer lengths.
        iov: Vec<usize>,
        /// `msg_control` length.
        control: usize,
    },
}

/// What resolves step references and label ids into register values.
#[derive(Debug, Clone, Copy)]
pub struct Resolver<'r> {
    /// Outcomes of the steps run so far.
    pub earlier: &'r [Option<Outcome>],
    /// Ids of the labels that exist so far.
    pub ids: &'r Ids,
}

/// Where a signal goes under an [`Action`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Disposition {
    /// `SIG_DFL`.
    Default,
    /// `SIG_IGN`.
    Ignore,
    /// A handler that records the signal number and `si_code` of each run.
    Record,
}

/// A signal action as a script sets it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Action {
    /// The disposition.
    pub handler: Disposition,
    /// `sa_flags`; [`Action::record`] adds `SA_SIGINFO`.
    pub flags: u64,
    /// `sa_mask`.
    pub mask: u64,
}

impl Action {
    /// `SIG_DFL` with no flags.
    pub const DEFAULT: Self = Self {
        handler: Disposition::Default,
        flags: 0,
        mask: 0,
    };
    /// `SIG_IGN` with no flags.
    pub const IGNORE: Self = Self {
        handler: Disposition::Ignore,
        flags: 0,
        mask: 0,
    };

    /// A recording handler with `SA_SIGINFO` and `flags`.
    #[must_use]
    pub fn record(flags: u32) -> Self {
        Self {
            handler: Disposition::Record,
            flags: u64::from(flags | sig::SA_SIGINFO),
            mask: 0,
        }
    }

    /// The same action with `sa_mask` set to `mask`.
    #[must_use]
    pub fn masking(self, mask: u64) -> Self {
        Self { mask, ..self }
    }

    /// The `struct sigaction` bytes, with `record` as the address of a recording handler.
    #[must_use]
    pub fn encode(&self, record: u64) -> Vec<u8> {
        let mut bytes = vec![0; Sigaction::SIZE];
        Sigaction {
            sa_handler: match self.handler {
                Disposition::Default => 0,
                Disposition::Ignore => 1,
                Disposition::Record => record,
            },
            sa_flags: self.flags,
            sa_restorer: 0,
            sa_mask: self.mask,
        }
        .encode(&mut bytes);
        bytes
    }
}

/// A `posix_spawn` file action; descriptors are integer arguments.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FileAction {
    /// `addclose`.
    Close(Arg),
    /// `adddup2`.
    Dup2 {
        /// Source descriptor.
        from: Arg,
        /// Target descriptor.
        to: Arg,
    },
    /// `addopen`.
    Open {
        /// Target descriptor.
        fd: Arg,
        /// Path, relative to the child's working directory.
        path: Vec<u8>,
        /// Open flags.
        flags: u32,
        /// Creation mode.
        mode: u32,
    },
    /// `addchdir_np`.
    Chdir(Vec<u8>),
    /// `addfchdir_np`.
    Fchdir(Arg),
}

/// A child process a spawn step creates, which then runs the steps of `child`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Spawn {
    /// The label of the new process.
    pub child: TaskLabel,
    /// `POSIX_SPAWN_SETPGROUP` with this process group.
    pub pgroup: Option<Arg>,
    /// `POSIX_SPAWN_SETSID`.
    pub setsid: bool,
    /// `POSIX_SPAWN_SETSIGMASK` with this mask.
    pub sigmask: Option<u64>,
    /// `POSIX_SPAWN_SETSIGDEF` with this set.
    pub sigdefault: Option<u64>,
    /// File actions, in order.
    pub actions: Vec<FileAction>,
}

impl Spawn {
    /// A child with the spawning task's attributes and descriptors.
    #[must_use]
    pub fn new(child: TaskLabel) -> Self {
        Self {
            child,
            pgroup: None,
            setsid: false,
            sigmask: None,
            sigdefault: None,
            actions: Vec::new(),
        }
    }

    /// Puts the child in process group `pgroup`; `Arg::Int(0)` makes it a leader.
    #[must_use]
    pub fn pgroup(mut self, pgroup: Arg) -> Self {
        self.pgroup = Some(pgroup);
        self
    }

    /// Starts a new session in the child.
    #[must_use]
    pub fn setsid(mut self) -> Self {
        self.setsid = true;
        self
    }

    /// Sets the child's signal mask.
    #[must_use]
    pub fn sigmask(mut self, mask: u64) -> Self {
        self.sigmask = Some(mask);
        self
    }

    /// Resets the signals in `set` to `SIG_DFL` in the child.
    #[must_use]
    pub fn sigdefault(mut self, set: u64) -> Self {
        self.sigdefault = Some(set);
        self
    }

    /// Appends a file action.
    #[must_use]
    pub fn action(mut self, action: FileAction) -> Self {
        self.actions.push(action);
        self
    }
}

/// The signal set holding `signals`, as a mask word.
#[must_use]
pub fn sigset(signals: &[u32]) -> u64 {
    signals
        .iter()
        .fold(0, |set, signal| set | 1 << (signal - 1))
}

impl Arg {
    /// The bytes of an input argument with any template fields filled in; empty for
    /// [`Arg::Null`].
    ///
    /// # Panics
    ///
    /// Panics for arguments that are not input bytes.
    #[must_use]
    pub fn bytes(&self, resolver: &Resolver<'_>) -> Vec<u8> {
        match self {
            Self::In(bytes) => bytes.clone(),
            Self::Null => Vec::new(),
            Self::Template { .. } => self.fill(resolver),
            other => panic!("{other:?} is not input bytes"),
        }
    }

    /// The register value of an integer argument.
    ///
    /// # Panics
    ///
    /// Panics when the argument is a pointer or names a step or label that has not run.
    #[must_use]
    pub fn scalar(&self, resolver: &Resolver<'_>) -> i64 {
        let id = |label: TaskLabel| {
            resolver
                .ids
                .get(label)
                .unwrap_or_else(|| panic!("{label:?} has no process yet"))
        };
        let outcome = |step: usize| {
            resolver.earlier[step]
                .as_ref()
                .unwrap_or_else(|| panic!("step {step} has not returned"))
        };
        match self {
            Self::Int(value) => *value,
            Self::Ret(step) => outcome(*step).ret,
            Self::OutInt { step, index } => {
                let out = &outcome(*step).out;
                out.get(index * 4..index * 4 + 4).map_or(-1, |bytes| {
                    i64::from(i32::from_le_bytes(bytes.try_into().expect("4 bytes")))
                })
            }
            Self::Pid(label) => id(*label).pid,
            Self::Group(label) => -id(*label).pid,
            Self::Tid(label) => id(*label).tid,
            other => panic!("{other:?} is not an integer argument"),
        }
    }

    /// The bytes of a template with its fields filled in.
    ///
    /// # Panics
    ///
    /// Panics when `self` is not a template.
    #[must_use]
    pub fn fill(&self, resolver: &Resolver<'_>) -> Vec<u8> {
        let Self::Template { bytes, fields, .. } = self else {
            panic!("{self:?} is not a template");
        };
        let mut bytes = bytes.clone();
        for (at, arg) in fields {
            let value =
                u32::try_from(arg.scalar(resolver) & 0xffff_ffff).expect("masked to 32 bits");
            bytes[*at..*at + 4].copy_from_slice(&value.to_le_bytes());
        }
        bytes
    }
}

/// A syscall number with its raw arguments.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Call {
    /// aarch64 syscall number.
    pub nr: u32,
    /// Up to six arguments.
    pub args: Vec<Arg>,
}

impl Call {
    /// Replaces argument `index` with a null pointer.
    #[must_use]
    pub fn with_null(mut self, index: usize) -> Self {
        self.args[index] = Arg::Null;
        self
    }
}

/// Which filesystem-specific values are erased before comparing.
///
/// Inode and device numbers, `st_blocks` of anything but a symlink, `st_blksize`, `d_off`,
/// directory sizes, and dirent order are always erased; they differ between Linux filesystems.
/// Scripts run on tmpfs, whose symlink blocks the virtual kernel matches.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Normalizer {
    /// Erase `st_atime` and `st_mtime`.
    pub times: bool,
    /// How much of a successful result is compared.
    pub detail: Detail,
}

/// How much of a successful result a comparison looks at; errors always compare by errno.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Detail {
    /// Return value and decoded output.
    Full,
    /// Return value only.
    Return,
    /// Only that the call succeeded, for opaque values such as directory offsets.
    Success,
    /// The return value and `inotify_event` records, with move cookies renumbered.
    Inotify,
    /// The text of a `/proc` file, as [`crate::proc_shape::render`] reduces it.
    Proc(crate::proc_shape::ProcFile),
}

impl Normalizer {
    /// Erases times; compares everything else.
    pub const DEFAULT: Self = Self {
        times: true,
        detail: Detail::Full,
    };
    /// Keeps `st_atime` and `st_mtime`, for steps after explicit `utimensat`.
    pub const KEEP_TIMES: Self = Self {
        times: false,
        detail: Detail::Full,
    };
    /// Compares only the return value.
    pub const RETURN_ONLY: Self = Self {
        times: true,
        detail: Detail::Return,
    };
    /// Decodes `inotify_event` records and renumbers move cookies by first appearance.
    pub const INOTIFY: Self = Self {
        times: true,
        detail: Detail::Inotify,
    };
    /// Compares only success or the errno.
    pub const SUCCESS_ONLY: Self = Self {
        times: true,
        detail: Detail::Success,
    };

    /// Compares the text read from `file` by what Linux and the kernel must agree on.
    #[must_use]
    pub const fn proc(file: crate::proc_shape::ProcFile) -> Self {
        Self {
            times: true,
            detail: Detail::Proc(file),
        }
    }
}

/// What a step's result must satisfy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Expect {
    /// Equal after [`Normalizer::DEFAULT`].
    Same,
    /// Not compared.
    Ignore,
    /// Equal after the given normalization.
    Normalize(Normalizer),
    /// The call does not return until step `until` has completed, then compares like `then`.
    BlocksUntil {
        /// Index of the step that unblocks this one.
        until: usize,
        /// Comparison applied once it returns.
        then: Normalizer,
    },
}

impl Expect {
    /// The normalization this expectation compares with, or `None` when it is not compared.
    #[must_use]
    pub fn normalizer(self) -> Option<Normalizer> {
        match self {
            Self::Same => Some(Normalizer::DEFAULT),
            Self::Ignore => None,
            Self::Normalize(normalizer)
            | Self::BlocksUntil {
                then: normalizer, ..
            } => Some(normalizer),
        }
    }
}

/// One syscall in a script.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Step {
    /// The process making the call.
    pub task: TaskLabel,
    /// The call.
    pub call: Call,
    /// How its result is compared.
    pub expect: Expect,
}

/// Where a script comes from, so the Linux runner can rebuild it in its own process.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Source {
    /// A hand-written script, by name.
    Named(&'static str),
    /// A generated script.
    Random {
        /// Generator seed.
        seed: u64,
        /// Number of steps.
        len: usize,
    },
}

/// A named sequence of steps.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Script {
    /// How to rebuild the script.
    pub source: Source,
    /// The steps, run in order.
    pub steps: Vec<Step>,
}

impl Script {
    /// Starts an empty script.
    #[must_use]
    pub fn new(source: Source) -> Self {
        Self {
            source,
            steps: Vec::new(),
        }
    }

    /// Appends a step in the first process compared with [`Expect::Same`] and returns a
    /// reference to its return value.
    pub fn step(&mut self, call: Call) -> Arg {
        self.step_with(TaskLabel(0), call, Expect::Same)
    }

    /// Appends a step compared with `expect`.
    pub fn expect(&mut self, call: Call, expect: Expect) -> Arg {
        self.step_with(TaskLabel(0), call, expect)
    }

    /// Appends a step in `task`.
    pub fn step_with(&mut self, task: TaskLabel, call: Call, expect: Expect) -> Arg {
        assert!(
            call.args.len() <= FRAME_ARG_COUNT,
            "syscall {} has {} args",
            call.nr,
            call.args.len()
        );
        self.steps.push(Step { task, call, expect });
        Arg::Ret(self.steps.len() - 1)
    }
}

/// A relative path argument.
#[must_use]
pub fn p(path: &str) -> Arg {
    Arg::Str(path.as_bytes().to_vec())
}

/// An absolute path argument under the scratch directory.
#[must_use]
pub fn root(path: &str) -> Arg {
    Arg::RootPath(path.as_bytes().to_vec())
}

/// `AT_FDCWD`.
#[must_use]
pub fn cwd() -> Arg {
    Arg::Int(i64::from(at::AT_FDCWD))
}

fn call(nr: u32, args: impl Into<Vec<Arg>>) -> Call {
    Call {
        nr,
        args: args.into(),
    }
}

fn int(value: impl Into<i64>) -> Arg {
    Arg::Int(value.into())
}

fn len_arg(len: usize) -> Arg {
    Arg::Int(i64::try_from(len).expect("buffer lengths fit in i64"))
}

/// Size of `struct stat` on aarch64.
const STAT_SIZE: usize = system_core::abi::Stat::SIZE;

/// A `timespec` of `nanos` nanoseconds passed by pointer.
fn timespec(nanos: i64) -> Arg {
    let mut bytes = vec![0; Timespec::SIZE];
    Timespec {
        tv_sec: nanos / 1_000_000_000,
        tv_nsec: nanos % 1_000_000_000,
    }
    .encode(&mut bytes);
    Arg::In(bytes)
}

/// The read and write descriptors a `pipe2` step returned.
#[must_use]
pub fn pipe_fds(step: &Arg) -> (Arg, Arg) {
    let Arg::Ret(step) = step else {
        panic!("pipe_fds takes the step reference script.step returned");
    };
    (
        Arg::OutInt {
            step: *step,
            index: 0,
        },
        Arg::OutInt {
            step: *step,
            index: 1,
        },
    )
}

fn rlimit_bytes(cur: u64, max: u64) -> Arg {
    let mut bytes = vec![0; system_core::abi::Rlimit::SIZE];
    system_core::abi::Rlimit {
        rlim_cur: cur,
        rlim_max: max,
    }
    .encode(&mut bytes);
    Arg::In(bytes)
}

/// An `AF_INET` address.
#[must_use]
pub fn inet(ip: [u8; 4], port: u16) -> Vec<u8> {
    let mut bytes = vec![0; system_core::abi::SockaddrIn::SIZE];
    system_core::abi::SockaddrIn {
        sin_family: 2,
        sin_port: port.to_be_bytes(),
        sin_addr: ip,
        sin_zero: [0; 8],
    }
    .encode(&mut bytes);
    bytes
}

/// An `AF_INET6` address.
#[must_use]
pub fn inet6(ip: std::net::Ipv6Addr, port: u16) -> Vec<u8> {
    let mut bytes = vec![0; system_core::abi::SockaddrIn6::SIZE];
    system_core::abi::SockaddrIn6 {
        sin6_family: 10,
        sin6_port: port.to_be_bytes(),
        sin6_flowinfo: [0; 4],
        sin6_addr: ip.octets(),
        sin6_scope_id: 0,
    }
    .encode(&mut bytes);
    bytes
}

/// An `AF_UNIX` path address with its terminating NUL.
#[must_use]
pub fn unix_path(path: &str) -> Vec<u8> {
    let mut bytes = vec![1, 0];
    bytes.extend_from_slice(path.as_bytes());
    bytes.push(0);
    bytes
}

/// An `AF_UNIX` abstract address.
#[must_use]
pub fn unix_abstract(name: &[u8]) -> Vec<u8> {
    let mut bytes = vec![1, 0, 0];
    bytes.extend_from_slice(name);
    bytes
}

/// An `SCM_RIGHTS` control message passing the descriptors `fds`.
#[must_use]
pub fn rights(fds: &[Arg]) -> Arg {
    let len = system_core::abi::Cmsghdr::SIZE + 4 * fds.len();
    let mut bytes = vec![0; len.next_multiple_of(8)];
    system_core::abi::Cmsghdr {
        cmsg_len: len as u64,
        cmsg_level: 1,
        cmsg_type: 1,
    }
    .encode(&mut bytes);
    Arg::Template {
        bytes,
        fields: fds
            .iter()
            .enumerate()
            .map(|(index, fd)| (system_core::abi::Cmsghdr::SIZE + 4 * index, fd.clone()))
            .collect(),
        inout: false,
    }
}

/// A `socklen_t` the kernel reads and rewrites.
fn socklen(len: usize) -> Arg {
    Arg::Template {
        bytes: u32::try_from(len)
            .expect("small lengths")
            .to_le_bytes()
            .to_vec(),
        fields: Vec::new(),
        inout: true,
    }
}

/// Bytes reserved for an address a call returns.
pub const ADDR_OUT: usize = 128;

/// Raw syscall builders, one per implemented call.
pub mod sys {
    use super::*;

    /// `openat`.
    #[must_use]
    pub fn openat(dirfd: Arg, path: Arg, flags: u32, mode: u32) -> Call {
        call(nr::OPENAT, [dirfd, path, int(flags), int(mode)])
    }
    /// `close`.
    #[must_use]
    pub fn close(fd: Arg) -> Call {
        call(nr::CLOSE, [fd])
    }
    /// `read` into a buffer of `len` bytes.
    #[must_use]
    pub fn read(fd: Arg, len: usize) -> Call {
        call(nr::READ, [fd, Arg::Out(len), len_arg(len)])
    }
    /// A non-blocking `read` repeated until nothing is left; see [`READ_DRAINED`].
    #[must_use]
    pub fn read_drained(fd: Arg, len: usize) -> Call {
        call(READ_DRAINED, [fd, Arg::Out(len), len_arg(len)])
    }
    /// `write`.
    #[must_use]
    pub fn write(fd: Arg, data: &[u8]) -> Call {
        call(nr::WRITE, [fd, Arg::In(data.to_vec()), len_arg(data.len())])
    }
    /// `pread64`.
    #[must_use]
    pub fn pread(fd: Arg, len: usize, offset: i64) -> Call {
        call(nr::PREAD64, [fd, Arg::Out(len), len_arg(len), int(offset)])
    }
    /// `pwrite64`.
    #[must_use]
    pub fn pwrite(fd: Arg, data: &[u8], offset: i64) -> Call {
        call(
            nr::PWRITE64,
            [fd, Arg::In(data.to_vec()), len_arg(data.len()), int(offset)],
        )
    }
    /// `lseek`.
    #[must_use]
    pub fn lseek(fd: Arg, offset: i64, whence: u32) -> Call {
        call(nr::LSEEK, [fd, int(offset), int(whence)])
    }
    /// `fstat`.
    #[must_use]
    pub fn fstat(fd: Arg) -> Call {
        call(nr::FSTAT, [fd, Arg::Out(STAT_SIZE)])
    }
    /// `newfstatat`.
    #[must_use]
    pub fn fstatat(dirfd: Arg, path: Arg, flags: u32) -> Call {
        call(
            nr::NEWFSTATAT,
            [dirfd, path, Arg::Out(STAT_SIZE), int(flags)],
        )
    }
    /// `getdents64` into a buffer of `len` bytes.
    #[must_use]
    pub fn getdents(fd: Arg, len: usize) -> Call {
        call(nr::GETDENTS64, [fd, Arg::Out(len), len_arg(len)])
    }
    /// `mkdirat`.
    #[must_use]
    pub fn mkdirat(dirfd: Arg, path: Arg, mode: u32) -> Call {
        call(nr::MKDIRAT, [dirfd, path, int(mode)])
    }
    /// `unlinkat`.
    #[must_use]
    pub fn unlinkat(dirfd: Arg, path: Arg, flags: u32) -> Call {
        call(nr::UNLINKAT, [dirfd, path, int(flags)])
    }
    /// `renameat2`.
    #[must_use]
    pub fn renameat2(olddirfd: Arg, oldpath: Arg, newdirfd: Arg, newpath: Arg, flags: u32) -> Call {
        call(
            nr::RENAMEAT2,
            [olddirfd, oldpath, newdirfd, newpath, int(flags)],
        )
    }
    /// `symlinkat`.
    #[must_use]
    pub fn symlinkat(target: Arg, newdirfd: Arg, linkpath: Arg) -> Call {
        call(nr::SYMLINKAT, [target, newdirfd, linkpath])
    }
    /// `readlinkat` into a buffer of `len` bytes.
    #[must_use]
    pub fn readlinkat(dirfd: Arg, path: Arg, len: usize) -> Call {
        call(nr::READLINKAT, [dirfd, path, Arg::Out(len), len_arg(len)])
    }
    /// `linkat`.
    #[must_use]
    pub fn linkat(olddirfd: Arg, oldpath: Arg, newdirfd: Arg, newpath: Arg, flags: u32) -> Call {
        call(
            nr::LINKAT,
            [olddirfd, oldpath, newdirfd, newpath, int(flags)],
        )
    }
    /// `ftruncate`.
    #[must_use]
    pub fn ftruncate(fd: Arg, length: i64) -> Call {
        call(nr::FTRUNCATE, [fd, int(length)])
    }
    /// `getcwd` into a buffer of `len` bytes.
    #[must_use]
    pub fn getcwd(len: usize) -> Call {
        call(nr::GETCWD, [Arg::Out(len), len_arg(len)])
    }
    /// `chdir`.
    #[must_use]
    pub fn chdir(path: Arg) -> Call {
        call(nr::CHDIR, [path])
    }
    /// `fchdir`.
    #[must_use]
    pub fn fchdir(fd: Arg) -> Call {
        call(nr::FCHDIR, [fd])
    }
    /// `dup`.
    #[must_use]
    pub fn dup(fd: Arg) -> Call {
        call(nr::DUP, [fd])
    }
    /// `dup3`.
    #[must_use]
    pub fn dup3(oldfd: Arg, newfd: Arg, flags: u32) -> Call {
        call(nr::DUP3, [oldfd, newfd, int(flags)])
    }
    /// `fcntl`.
    #[must_use]
    pub fn fcntl(fd: Arg, cmd: u32, arg: i64) -> Call {
        call(nr::FCNTL, [fd, int(cmd), int(arg)])
    }
    /// `faccessat`.
    #[must_use]
    pub fn faccessat(dirfd: Arg, path: Arg, mode: u32) -> Call {
        call(nr::FACCESSAT, [dirfd, path, int(mode)])
    }
    /// `fchmod`.
    #[must_use]
    pub fn fchmod(fd: Arg, mode: u32) -> Call {
        call(nr::FCHMOD, [fd, int(mode)])
    }
    /// `fchmodat`.
    #[must_use]
    pub fn fchmodat(dirfd: Arg, path: Arg, mode: u32) -> Call {
        call(nr::FCHMODAT, [dirfd, path, int(mode)])
    }
    /// `utimensat`; `times` of `None` passes a null pointer.
    #[must_use]
    pub fn utimensat(dirfd: Arg, path: Arg, times: Option<[Timespec; 2]>, flags: u32) -> Call {
        let times = times.map_or(Arg::Null, |times| {
            let mut bytes = vec![0; 2 * Timespec::SIZE];
            times[0].encode(&mut bytes);
            times[1].encode(&mut bytes[Timespec::SIZE..]);
            Arg::In(bytes)
        });
        call(nr::UTIMENSAT, [dirfd, path, times, int(flags)])
    }
    /// `umask`.
    #[must_use]
    pub fn umask(mask: u32) -> Call {
        call(nr::UMASK, [int(mask)])
    }
    /// `getpid`.
    #[must_use]
    pub fn getpid() -> Call {
        call(nr::GETPID, [])
    }
    /// `readv` into buffers of these lengths.
    #[must_use]
    pub fn readv(fd: Arg, lens: &[usize]) -> Call {
        call(
            nr::READV,
            [fd, Arg::IovOut(lens.to_vec()), len_arg(lens.len())],
        )
    }
    /// `writev` of these chunks.
    #[must_use]
    pub fn writev(fd: Arg, chunks: &[&[u8]]) -> Call {
        let chunks: Vec<Vec<u8>> = chunks.iter().map(|chunk| chunk.to_vec()).collect();
        let count = len_arg(chunks.len());
        call(nr::WRITEV, [fd, Arg::IovIn(chunks), count])
    }
    /// `preadv` into buffers of these lengths.
    #[must_use]
    pub fn preadv(fd: Arg, lens: &[usize], offset: i64) -> Call {
        let count = len_arg(lens.len());
        call(
            nr::PREADV,
            [fd, Arg::IovOut(lens.to_vec()), count, int(offset), int(0)],
        )
    }
    /// `pwritev` of these chunks.
    #[must_use]
    pub fn pwritev(fd: Arg, chunks: &[&[u8]], offset: i64) -> Call {
        let chunks: Vec<Vec<u8>> = chunks.iter().map(|chunk| chunk.to_vec()).collect();
        let count = len_arg(chunks.len());
        call(
            nr::PWRITEV,
            [fd, Arg::IovIn(chunks), count, int(offset), int(0)],
        )
    }
    /// `readv` with a raw `iovcnt` and no buffers.
    #[must_use]
    pub fn readv_count(fd: Arg, iovcnt: i64) -> Call {
        call(nr::READV, [fd, Arg::IovOut(Vec::new()), int(iovcnt)])
    }
    /// `statx` with an output buffer.
    #[must_use]
    pub fn statx(dirfd: Arg, path: Arg, flags: u32, mask: u32) -> Call {
        call(
            nr::STATX,
            [
                dirfd,
                path,
                int(flags),
                int(mask),
                Arg::Out(system_core::abi::Statx::SIZE),
            ],
        )
    }
    /// `statfs`.
    #[must_use]
    pub fn statfs(path: Arg) -> Call {
        call(nr::STATFS, [path, Arg::Out(system_core::abi::Statfs::SIZE)])
    }
    /// `fstatfs`.
    #[must_use]
    pub fn fstatfs(fd: Arg) -> Call {
        call(nr::FSTATFS, [fd, Arg::Out(system_core::abi::Statfs::SIZE)])
    }
    /// `fchownat`; `-1` keeps an id.
    #[must_use]
    pub fn fchownat(dirfd: Arg, path: Arg, owner: i64, group: i64, flags: u32) -> Call {
        call(
            nr::FCHOWNAT,
            [dirfd, path, int(owner), int(group), int(flags)],
        )
    }
    /// `fchown`; `-1` keeps an id.
    #[must_use]
    pub fn fchown(fd: Arg, owner: i64, group: i64) -> Call {
        call(nr::FCHOWN, [fd, int(owner), int(group)])
    }
    /// `faccessat2`.
    #[must_use]
    pub fn faccessat2(dirfd: Arg, path: Arg, mode: u32, flags: u32) -> Call {
        call(nr::FACCESSAT2, [dirfd, path, int(mode), int(flags)])
    }
    /// `close_range`.
    #[must_use]
    pub fn close_range(first: u32, last: u32, flags: u32) -> Call {
        call(nr::CLOSE_RANGE, [int(first), int(last), int(flags)])
    }
    /// `fsync`.
    #[must_use]
    pub fn fsync(fd: Arg) -> Call {
        call(nr::FSYNC, [fd])
    }
    /// `fdatasync`.
    #[must_use]
    pub fn fdatasync(fd: Arg) -> Call {
        call(nr::FDATASYNC, [fd])
    }
    /// `ioctl` with an explicit argument.
    #[must_use]
    pub fn ioctl(fd: Arg, request: u32, arg: Arg) -> Call {
        call(nr::IOCTL, [fd, int(request), arg])
    }
    /// `uname`.
    #[must_use]
    pub fn uname() -> Call {
        call(nr::UNAME, [Arg::Out(system_core::abi::Utsname::SIZE)])
    }
    /// `times`; `out` of false passes a null buffer. `after` names an earlier `times` step
    /// whose ticks this one must not fall below: it rides in the unused second register, and
    /// the comparison reads it from there.
    #[must_use]
    pub fn times(out: bool, after: Option<Arg>) -> Call {
        let buf = if out {
            Arg::Out(system_core::abi::Tms::SIZE)
        } else {
            Arg::Null
        };
        call(nr::TIMES, [buf, after.unwrap_or(Arg::Int(0))])
    }
    /// `getgroups` with room for `size` groups; `size` of 0 passes a null list.
    #[must_use]
    pub fn getgroups(size: i64) -> Call {
        let list = usize::try_from(size)
            .ok()
            .filter(|size| *size > 0)
            .map_or(Arg::Null, |size| Arg::Out(size * 4));
        call(nr::GETGROUPS, [int(size), list])
    }
    /// `sysinfo`.
    #[must_use]
    pub fn sysinfo() -> Call {
        call(nr::SYSINFO, [Arg::Out(system_core::abi::Sysinfo::SIZE)])
    }
    /// `sched_getaffinity` into a mask of `len` bytes.
    #[must_use]
    pub fn sched_getaffinity(pid: Arg, len: usize) -> Call {
        call(nr::SCHED_GETAFFINITY, [pid, len_arg(len), Arg::Out(len)])
    }
    /// `getrandom` of `len` bytes.
    #[must_use]
    pub fn getrandom(len: usize, flags: u32) -> Call {
        call(nr::GETRANDOM, [Arg::Out(len), len_arg(len), int(flags)])
    }
    /// `clock_gettime`.
    #[must_use]
    pub fn clock_gettime(clock: i64) -> Call {
        call(nr::CLOCK_GETTIME, [int(clock), Arg::Out(Timespec::SIZE)])
    }
    /// `clock_getres`; `out` of false passes a null pointer.
    #[must_use]
    pub fn clock_getres(clock: i64, out: bool) -> Call {
        let res = if out {
            Arg::Out(Timespec::SIZE)
        } else {
            Arg::Null
        };
        call(nr::CLOCK_GETRES, [int(clock), res])
    }
    /// `gettimeofday`; each `false` passes a null pointer.
    #[must_use]
    pub fn gettimeofday(tv: bool, tz: bool) -> Call {
        let tv = if tv { Arg::Out(16) } else { Arg::Null };
        let tz = if tz { Arg::Out(8) } else { Arg::Null };
        call(nr::GETTIMEOFDAY, [tv, tz])
    }
    /// `prlimit64`; `new` of `None` and `old` of false pass null pointers.
    #[must_use]
    pub fn prlimit64(pid: Arg, resource: u32, new: Option<(u64, u64)>, old: bool) -> Call {
        let new = new.map_or(Arg::Null, |(cur, max)| rlimit_bytes(cur, max));
        let old = if old {
            Arg::Out(system_core::abi::Rlimit::SIZE)
        } else {
            Arg::Null
        };
        call(nr::PRLIMIT64, [pid, int(resource), new, old])
    }
    /// `getrlimit`.
    #[must_use]
    pub fn getrlimit(resource: u32) -> Call {
        call(
            nr::GETRLIMIT,
            [int(resource), Arg::Out(system_core::abi::Rlimit::SIZE)],
        )
    }
    /// `setrlimit`.
    #[must_use]
    pub fn setrlimit(resource: u32, cur: u64, max: u64) -> Call {
        call(nr::SETRLIMIT, [int(resource), rlimit_bytes(cur, max)])
    }
    /// `nuriteo_readfile` into a buffer of `len` bytes; the virtual kernel only.
    #[must_use]
    pub fn readfile(dirfd: Arg, path: Arg, len: usize) -> Call {
        call(
            nr::NURITEO_READFILE,
            [
                dirfd,
                path,
                int(0),
                Arg::Out(STAT_SIZE),
                Arg::Out(len),
                len_arg(len),
            ],
        )
    }
    /// `pipe2`; its descriptors are [`pipe_fds`] of the returned step.
    #[must_use]
    pub fn pipe2(flags: u32) -> Call {
        call(nr::PIPE2, [Arg::Out(8), int(flags)])
    }
    /// `nanosleep` for `nanos` nanoseconds, with room for the remaining time.
    #[must_use]
    pub fn nanosleep(nanos: i64) -> Call {
        call(nr::NANOSLEEP, [timespec(nanos), Arg::Out(Timespec::SIZE)])
    }
    /// `clock_nanosleep`.
    #[must_use]
    pub fn clock_nanosleep(clock: u32, flags: u32, nanos: i64) -> Call {
        call(
            nr::CLOCK_NANOSLEEP,
            [
                int(clock),
                int(flags),
                timespec(nanos),
                Arg::Out(Timespec::SIZE),
            ],
        )
    }
    /// `ppoll` over `(fd, events)` pairs; `timeout` of `None` waits forever.
    #[must_use]
    pub fn ppoll(fds: &[(Arg, i16)], timeout: Option<i64>) -> Call {
        let mut bytes = vec![0; fds.len() * Pollfd::SIZE];
        let mut fields = Vec::new();
        for (index, (fd, events)) in fds.iter().enumerate() {
            let at = index * Pollfd::SIZE;
            bytes[at + Pollfd::OFFSET_EVENTS..at + Pollfd::OFFSET_EVENTS + 2]
                .copy_from_slice(&events.to_le_bytes());
            fields.push((at + Pollfd::OFFSET_FD, fd.clone()));
        }
        let fds_arg = Arg::Template {
            bytes,
            fields,
            inout: true,
        };
        let timeout = timeout.map_or(Arg::Null, timespec);
        call(
            nr::PPOLL,
            [fds_arg, len_arg(fds.len()), timeout, Arg::Null, int(8)],
        )
    }
    /// `epoll_create1`.
    #[must_use]
    pub fn epoll_create1(flags: u32) -> Call {
        call(nr::EPOLL_CREATE1, [int(flags)])
    }
    /// `epoll_ctl`; `event` of `None` passes a null pointer.
    #[must_use]
    pub fn epoll_ctl(epfd: Arg, op: u32, fd: Arg, event: Option<(u32, u64)>) -> Call {
        let event = event.map_or(Arg::Null, |(events, data)| {
            let mut bytes = vec![0; EpollEvent::SIZE];
            EpollEvent { events, data }.encode(&mut bytes);
            Arg::In(bytes)
        });
        call(nr::EPOLL_CTL, [epfd, int(op), fd, event])
    }
    /// `epoll_pwait` with room for `max` events and a millisecond timeout.
    #[must_use]
    pub fn epoll_wait(epfd: Arg, max: usize, timeout: i32) -> Call {
        call(
            nr::EPOLL_PWAIT,
            [
                epfd,
                Arg::Out(max * EpollEvent::SIZE),
                len_arg(max),
                int(timeout),
                Arg::Null,
                int(8),
            ],
        )
    }
    /// `epoll_pwait2` with room for `max` events; `timeout` of `None` waits forever.
    #[must_use]
    pub fn epoll_pwait2(epfd: Arg, max: usize, timeout: Option<i64>) -> Call {
        let timeout = timeout.map_or(Arg::Null, timespec);
        call(
            nr::EPOLL_PWAIT2,
            [
                epfd,
                Arg::Out(max * EpollEvent::SIZE),
                len_arg(max),
                timeout,
                Arg::Null,
                int(8),
            ],
        )
    }
    /// `eventfd2`.
    #[must_use]
    pub fn eventfd2(initval: u32, flags: u32) -> Call {
        call(nr::EVENTFD2, [int(initval), int(flags)])
    }
    /// `write` of one native-endian `u64`, as eventfd takes it.
    #[must_use]
    pub fn write_u64(fd: Arg, value: u64) -> Call {
        write(fd, &value.to_le_bytes())
    }
    /// `getppid`.
    #[must_use]
    pub fn getppid() -> Call {
        call(nr::GETPPID, [])
    }
    /// `gettid`.
    #[must_use]
    pub fn gettid() -> Call {
        call(nr::GETTID, [])
    }
    /// `getpgid`.
    #[must_use]
    pub fn getpgid(pid: Arg) -> Call {
        call(nr::GETPGID, [pid])
    }
    /// `setpgid`.
    #[must_use]
    pub fn setpgid(pid: Arg, pgid: Arg) -> Call {
        call(nr::SETPGID, [pid, pgid])
    }
    /// `getsid`.
    #[must_use]
    pub fn getsid(pid: Arg) -> Call {
        call(nr::GETSID, [pid])
    }
    /// `setsid`.
    #[must_use]
    pub fn setsid() -> Call {
        call(nr::SETSID, [])
    }
    /// `kill`.
    #[must_use]
    pub fn kill(pid: Arg, signal: u32) -> Call {
        call(nr::KILL, [pid, int(signal)])
    }
    /// `tkill`.
    #[must_use]
    pub fn tkill(tid: Arg, signal: u32) -> Call {
        call(nr::TKILL, [tid, int(signal)])
    }
    /// `tgkill`.
    #[must_use]
    pub fn tgkill(tgid: Arg, tid: Arg, signal: u32) -> Call {
        call(nr::TGKILL, [tgid, tid, int(signal)])
    }
    /// `exit`, which ends the calling thread.
    #[must_use]
    pub fn exit(code: i64) -> Call {
        call(nr::EXIT, [int(code)])
    }
    /// `exit_group`.
    #[must_use]
    pub fn exit_group(code: i64) -> Call {
        call(nr::EXIT_GROUP, [int(code)])
    }
    /// `wait4` with room for the status word and no `rusage`.
    #[must_use]
    pub fn wait4(pid: Arg, options: u32) -> Call {
        call(nr::WAIT4, [pid, Arg::Out(4), int(options), Arg::Null])
    }
    /// `waitid` with room for the `siginfo` and no `rusage`.
    #[must_use]
    pub fn waitid(idtype: u32, id: Arg, options: u32) -> Call {
        call(
            nr::WAITID,
            [
                int(idtype),
                id,
                Arg::Out(Siginfo::SIZE),
                int(options),
                Arg::Null,
            ],
        )
    }
    /// `rt_sigaction`; `act` of `None` and `old` of false pass null pointers.
    #[must_use]
    pub fn sigaction(signal: u32, act: Option<Action>, old: bool) -> Call {
        let act = act.map_or(Arg::Null, Arg::Action);
        let old = if old {
            Arg::Out(Sigaction::SIZE)
        } else {
            Arg::Null
        };
        call(nr::RT_SIGACTION, [int(signal), act, old, int(8)])
    }
    /// `rt_sigprocmask`; `set` of `None` passes a null pointer.
    #[must_use]
    pub fn sigprocmask(how: u32, set: Option<u64>) -> Call {
        let set = set.map_or(Arg::Null, |set| Arg::In(set.to_le_bytes().to_vec()));
        call(nr::RT_SIGPROCMASK, [int(how), set, Arg::Out(8), int(8)])
    }
    /// `rt_sigpending`.
    #[must_use]
    pub fn sigpending() -> Call {
        call(nr::RT_SIGPENDING, [Arg::Out(8), int(8)])
    }
    /// `rt_sigsuspend`.
    #[must_use]
    pub fn sigsuspend(mask: u64) -> Call {
        call(
            nr::RT_SIGSUSPEND,
            [Arg::In(mask.to_le_bytes().to_vec()), int(8)],
        )
    }
    /// `rt_sigtimedwait`; `timeout` of `None` waits forever.
    #[must_use]
    pub fn sigtimedwait(set: u64, timeout: Option<i64>) -> Call {
        let timeout = timeout.map_or(Arg::Null, timespec);
        call(
            nr::RT_SIGTIMEDWAIT,
            [
                Arg::In(set.to_le_bytes().to_vec()),
                Arg::Out(Siginfo::SIZE),
                timeout,
                int(8),
            ],
        )
    }
    /// `sigaltstack`; `ss` of `None` passes a null pointer.
    #[must_use]
    pub fn sigaltstack(ss: Option<StackT>) -> Call {
        let ss = ss.map_or(Arg::Null, |ss| {
            let mut bytes = vec![0; StackT::SIZE];
            ss.encode(&mut bytes);
            Arg::In(bytes)
        });
        call(nr::SIGALTSTACK, [ss, Arg::Out(StackT::SIZE)])
    }
    /// Creates a child process that runs the steps of `spawn.child`.
    #[must_use]
    pub fn spawn(spawn: Spawn) -> Call {
        call(nr::NURITEO_SPAWN, [Arg::Spawn(Box::new(spawn))])
    }
    /// Reports and clears the handler runs the calling process recorded.
    #[must_use]
    pub fn deliveries() -> Call {
        call(DELIVERIES, [])
    }
    /// An `int` passed by pointer, such as a `TIOCSPGRP` argument.
    #[must_use]
    pub fn int_ptr(value: Arg) -> Arg {
        Arg::Template {
            bytes: vec![0; 4],
            fields: vec![(0, value)],
            inout: false,
        }
    }
    /// `inotify_init1`.
    #[must_use]
    pub fn inotify_init1(flags: u32) -> Call {
        call(nr::INOTIFY_INIT1, [int(flags)])
    }
    /// `inotify_add_watch`.
    #[must_use]
    pub fn inotify_add_watch(fd: Arg, path: Arg, mask: u32) -> Call {
        call(nr::INOTIFY_ADD_WATCH, [fd, path, int(mask)])
    }
    /// `inotify_rm_watch`.
    #[must_use]
    pub fn inotify_rm_watch(fd: Arg, wd: Arg) -> Call {
        call(nr::INOTIFY_RM_WATCH, [fd, wd])
    }
    /// `socket`.
    #[must_use]
    pub fn socket(domain: u32, ty: u32, protocol: u32) -> Call {
        call(nr::SOCKET, [int(domain), int(ty), int(protocol)])
    }
    /// `socketpair`.
    #[must_use]
    pub fn socketpair(domain: u32, ty: u32, protocol: u32) -> Call {
        call(
            nr::SOCKETPAIR,
            [int(domain), int(ty), int(protocol), Arg::Out(8)],
        )
    }
    /// `bind`.
    #[must_use]
    pub fn bind(fd: Arg, addr: Vec<u8>) -> Call {
        let len = len_arg(addr.len());
        call(nr::BIND, [fd, Arg::In(addr), len])
    }
    /// `connect`.
    #[must_use]
    pub fn connect(fd: Arg, addr: Vec<u8>) -> Call {
        let len = len_arg(addr.len());
        call(nr::CONNECT, [fd, Arg::In(addr), len])
    }
    /// `listen`.
    #[must_use]
    pub fn listen(fd: Arg, backlog: i64) -> Call {
        call(nr::LISTEN, [fd, int(backlog)])
    }
    /// `accept4` with room for the peer address.
    #[must_use]
    pub fn accept4(fd: Arg, flags: u32) -> Call {
        call(
            nr::ACCEPT4,
            [fd, Arg::Out(ADDR_OUT), socklen(ADDR_OUT), int(flags)],
        )
    }
    /// `accept` without an address.
    #[must_use]
    pub fn accept(fd: Arg) -> Call {
        call(nr::ACCEPT, [fd, Arg::Null, Arg::Null])
    }
    /// `getsockname`.
    #[must_use]
    pub fn getsockname(fd: Arg) -> Call {
        call(nr::GETSOCKNAME, [fd, Arg::Out(ADDR_OUT), socklen(ADDR_OUT)])
    }
    /// `getpeername`.
    #[must_use]
    pub fn getpeername(fd: Arg) -> Call {
        call(nr::GETPEERNAME, [fd, Arg::Out(ADDR_OUT), socklen(ADDR_OUT)])
    }
    /// `sendto`; `dest` of `None` passes a null address.
    #[must_use]
    pub fn sendto(fd: Arg, data: &[u8], flags: u32, dest: Option<Vec<u8>>) -> Call {
        let (dest, len) = match dest {
            Some(addr) => {
                let len = len_arg(addr.len());
                (Arg::In(addr), len)
            }
            None => (Arg::Null, int(0)),
        };
        call(
            nr::SENDTO,
            [
                fd,
                Arg::In(data.to_vec()),
                len_arg(data.len()),
                int(flags),
                dest,
                len,
            ],
        )
    }
    /// `recvfrom` into `len` bytes, with room for the sender's address when `addr` is set.
    #[must_use]
    pub fn recvfrom(fd: Arg, len: usize, flags: u32, addr: bool) -> Call {
        let (src, srclen) = if addr {
            (Arg::Out(ADDR_OUT), socklen(ADDR_OUT))
        } else {
            (Arg::Null, Arg::Null)
        };
        call(
            nr::RECVFROM,
            [fd, Arg::Out(len), len_arg(len), int(flags), src, srclen],
        )
    }
    /// `setsockopt` with an `int` value.
    #[must_use]
    pub fn setsockopt_int(fd: Arg, level: u32, name: u32, value: i32) -> Call {
        setsockopt(fd, level, name, value.to_le_bytes().to_vec())
    }
    /// `setsockopt` with raw value bytes.
    #[must_use]
    pub fn setsockopt(fd: Arg, level: u32, name: u32, value: Vec<u8>) -> Call {
        let len = len_arg(value.len());
        call(
            nr::SETSOCKOPT,
            [fd, int(level), int(name), Arg::In(value), len],
        )
    }
    /// `getsockopt` into `len` bytes.
    #[must_use]
    pub fn getsockopt(fd: Arg, level: u32, name: u32, len: usize) -> Call {
        call(
            nr::GETSOCKOPT,
            [fd, int(level), int(name), Arg::Out(len), socklen(len)],
        )
    }
    /// `shutdown`.
    #[must_use]
    pub fn shutdown(fd: Arg, how: u32) -> Call {
        call(nr::SHUTDOWN, [fd, int(how)])
    }
    /// `sendmsg`.
    #[must_use]
    pub fn sendmsg(
        fd: Arg,
        name: Option<Vec<u8>>,
        iov: &[&[u8]],
        control: Arg,
        flags: u32,
    ) -> Call {
        let msg = Arg::MsgIn {
            name,
            iov: iov.iter().map(|chunk| chunk.to_vec()).collect(),
            control: Box::new(control),
        };
        call(nr::SENDMSG, [fd, msg, int(flags)])
    }
    /// `recvmsg` with a name buffer, data buffers, and a control buffer of these lengths.
    #[must_use]
    pub fn recvmsg(fd: Arg, name: usize, iov: &[usize], control: usize, flags: u32) -> Call {
        let msg = Arg::MsgOut {
            name,
            iov: iov.to_vec(),
            control,
        };
        call(nr::RECVMSG, [fd, msg, int(flags)])
    }
    /// Any syscall by number with integer arguments.
    #[must_use]
    pub fn raw(nr: u32, args: &[i64]) -> Call {
        call(nr, args.iter().copied().map(Arg::Int).collect::<Vec<_>>())
    }
}
