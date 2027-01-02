//! What is refused while the kernel is short of memory.

use crate::abi::{FcntlCmd, Fd, Syscall, epoll, open};
use crate::file::FileKind;
use crate::kernel::Kernel;
use crate::task::TaskId;

/// Whether `call` makes the kernel keep more than it did: a file, a descriptor, a process, bytes
/// on their way. Such a call is `ENOMEM` while there is little memory, as Linux has it where an
/// allocation fails, and the others go on: closing, deleting, reading, waiting, ending.
///
/// Files in memory have a limit of their own that is reached long before. This is for all the
/// rest, which has as many limits as kinds, or for root none: pipes, sockets, queues, locks.
///
/// The calls listed are those known to keep nothing, or to be what makes room. One that is not
/// listed is taken to grow, so that a new one is refused until somebody looked at it.
pub(crate) fn grows(kernel: &Kernel, task: TaskId, call: &Syscall<'_>) -> bool {
    match call {
        // A terminal takes few bytes, and is where one sees what is wrong.
        Syscall::Write(a) => !is_terminal(kernel, task, a.fd),
        Syscall::Writev(a) => !is_terminal(kernel, task, a.fd),
        // What a file, a pipe or a socket is asked is about itself. The files that are a part of
        // the kernel, as those of userfaultfd, perf, tun and FUSE are, are told to keep things.
        Syscall::Ioctl(a) => !is_plain(kernel, task, a.fd),
        Syscall::EpollCtl(a) => a.op.cast_unsigned() == epoll::EPOLL_CTL_ADD,
        Syscall::Fcntl(a) => matches!(a.cmd, FcntlCmd::DupFd { .. }),
        // What is open for reading only takes a descriptor, which one that deletes files needs.
        Syscall::Openat(a) => a.flags.has(open::O_CREAT) || a.flags.access().writable(),
        // One that submits nothing collects, which makes room.
        Syscall::IoUringEnter(a) => !a.given.is_empty(),
        Syscall::Openat2(a) => a.flags.has(open::O_CREAT) || a.flags.access().writable(),
        // Only what registers memory is kept; the rest says what became of it.
        Syscall::NuriteoUserfault(a) => a.op == super::userfault::REGISTER,
        // `PR_SET_SECCOMP`, whose filter stays.
        Syscall::Prctl(a) => a.option == PR_SET_SECCOMP,
        _ => !keeps_nothing(call),
    }
}

/// `PR_SET_SECCOMP` of `prctl`.
const PR_SET_SECCOMP: i32 = 22;

/// The calls that read, wait, take away or set what is there already.
fn keeps_nothing(call: &Syscall<'_>) -> bool {
    // Files: reading them, and taking them away.
    let files = matches!(
        call,
        Syscall::Read(_)
            | Syscall::Readv(_)
            | Syscall::Pread64(_)
            | Syscall::Preadv(_)
            | Syscall::NuriteoReadfile(_)
            | Syscall::Lseek(_)
            | Syscall::Close(_)
            | Syscall::CloseRange(_)
            | Syscall::Getdents64(_)
            | Syscall::Getcwd(_)
            | Syscall::Chdir(_)
            | Syscall::Fchdir(_)
            | Syscall::Faccessat(_)
            | Syscall::Faccessat2(_)
            | Syscall::Readlinkat(_)
            | Syscall::Newfstatat(_)
            | Syscall::Fstat(_)
            | Syscall::Statx(_)
            | Syscall::Statfs(_)
            | Syscall::Fstatfs(_)
            | Syscall::Getxattr(_)
            | Syscall::Lgetxattr(_)
            | Syscall::Fgetxattr(_)
            | Syscall::Listxattr(_)
            | Syscall::Llistxattr(_)
            | Syscall::Flistxattr(_)
            | Syscall::Removexattr(_)
            | Syscall::Lremovexattr(_)
            | Syscall::Fremovexattr(_)
            | Syscall::Unlinkat(_)
            | Syscall::Renameat2(_)
            | Syscall::Truncate(_)
            | Syscall::Ftruncate(_)
            | Syscall::Fchmod(_)
            | Syscall::Fchown(_)
            | Syscall::Flock(_)
            | Syscall::Sync
            | Syscall::Fsync(_)
            | Syscall::Fdatasync(_)
            | Syscall::SyncFileRange(_)
            | Syscall::Syncfs(_)
            | Syscall::Cachestat(_)
            | Syscall::FileGetattr(_)
            | Syscall::NameToHandleAt(_)
            | Syscall::Umask(_)
            | Syscall::Umount2(_)
            | Syscall::Statmount(_)
            | Syscall::Listmount(_)
            | Syscall::InotifyRmWatch(_)
    );
    // Waiting, and what ends, wakes or stops what runs.
    let waits = matches!(
        call,
        Syscall::EpollPwait(_)
            | Syscall::EpollPwait2(_)
            | Syscall::Ppoll(_)
            | Syscall::Futex(_)
            | Syscall::Nanosleep(_)
            | Syscall::ClockNanosleep(_)
            | Syscall::Wait4(_)
            | Syscall::Waitid(_)
            | Syscall::Exit(_)
            | Syscall::ExitGroup(_)
            | Syscall::Vhangup
            | Syscall::Reboot(_)
            | Syscall::Kill(_)
            | Syscall::Tkill(_)
            | Syscall::Tgkill(_)
            | Syscall::PidfdSendSignal(_)
            | Syscall::Sigaltstack(_)
            | Syscall::RtSigsuspend(_)
            | Syscall::RtSigaction(_)
            | Syscall::RtSigprocmask(_)
            | Syscall::RtSigpending(_)
            | Syscall::RtSigtimedwait(_)
            | Syscall::NuriteoSigtake(_)
            | Syscall::NuriteoFault(_)
            | Syscall::NuriteoUserfaultWait(_)
            | Syscall::NuriteoUserfaultAsk(_)
            | Syscall::NuriteoAsleep(_)
            | Syscall::NuriteoTrace(_)
            | Syscall::IoGetevents(_)
            | Syscall::IoCancel(_)
            | Syscall::IoDestroy(_)
            | Syscall::NuriteoUringTake(_)
            | Syscall::NuriteoSeccomp(_)
            | Syscall::Ptrace(_)
            | Syscall::ProcessVmReadv(_)
            | Syscall::ProcessVmWritev(_)
    );
    // Taking what was sent, and taking queues away.
    let takes = matches!(
        call,
        Syscall::Recvfrom(_)
            | Syscall::Recvmsg(_)
            | Syscall::Accept(_)
            | Syscall::Accept4(_)
            | Syscall::Shutdown(_)
            | Syscall::Getsockname(_)
            | Syscall::Getpeername(_)
            | Syscall::Getsockopt(_)
            | Syscall::MqUnlink(_)
            | Syscall::MqTimedreceive(_)
            | Syscall::MqGetsetattr(_)
            | Syscall::Msgctl(_)
            | Syscall::Msgrcv(_)
            | Syscall::Semctl(_)
            | Syscall::Semop(_)
            | Syscall::Semtimedop(_)
            | Syscall::Shmctl(_)
            | Syscall::Shmdt(_)
            | Syscall::NuriteoSharedUnmap(_)
            | Syscall::NuriteoSharedReady(_)
            | Syscall::NuriteoMemory(_)
            | Syscall::NuriteoLocked(_)
    );
    files || waits || takes || tells_of_a_process(call) || serves_a_program(call)
}

/// What the runner of a program does for one that runs already, which would not go on without:
/// reading its file, telling of what was mapped and fetching the rest of an answer.
fn serves_a_program(call: &Syscall<'_>) -> bool {
    matches!(
        call,
        Syscall::NuriteoProgram
            | Syscall::NuriteoCore(_)
            | Syscall::NuriteoSharedMap(_)
            | Syscall::NuriteoSharedRefill(_)
            | Syscall::NuriteoMapped(_)
            | Syscall::NuriteoMapRead(_)
            | Syscall::NuriteoMapWrite(_)
            | Syscall::NuriteoMapPath(_)
            | Syscall::NuriteoMapCuts(_)
            | Syscall::NuriteoBarrier
            | Syscall::NuriteoNextMask(_)
            | Syscall::NuriteoGetDeadline(_)
            | Syscall::NuriteoSetDeadline(_)
            | Syscall::NuriteoNetdevice(_)
            | Syscall::NuriteoKeyctlGet(_)
            | Syscall::NuriteoBpfReply(_)
            | Syscall::NuriteoPerfWork(_)
            | Syscall::NuriteoPerfTake(_)
            | Syscall::NuriteoPerfMapped(_)
            | Syscall::NuriteoPerfSample(_)
            // A child holds little for its parent, whose memory is wrong without it.
            | Syscall::NuriteoVforkGive(_)
            | Syscall::NuriteoVforkWait(_)
            | Syscall::NuriteoPipeRoom(_)
            | Syscall::NuriteoPacketMap(_)
            | Syscall::NuriteoPacketWork(_)
            | Syscall::NuriteoPacketTake(_)
    )
}

/// What a process asks or sets of itself and of others: numbers that each has one of.
fn tells_of_a_process(call: &Syscall<'_>) -> bool {
    matches!(
        call,
        Syscall::Getpid
            | Syscall::Getppid
            | Syscall::Getuid
            | Syscall::Geteuid
            | Syscall::Getgid
            | Syscall::Getegid
            | Syscall::Gettid
            | Syscall::SetTidAddress
            | Syscall::SetRobustList(_)
            | Syscall::GetRobustList(_)
            | Syscall::Getpgid(_)
            | Syscall::Setpgid(_)
            | Syscall::Getsid(_)
            | Syscall::Setsid
            | Syscall::Getgroups(_)
            | Syscall::Setuid(_)
            | Syscall::Setgid(_)
            | Syscall::Setreuid(_)
            | Syscall::Setregid(_)
            | Syscall::Setresuid(_)
            | Syscall::Getresuid(_)
            | Syscall::Setresgid(_)
            | Syscall::Getresgid(_)
            | Syscall::Setfsuid(_)
            | Syscall::Setfsgid(_)
            | Syscall::Capget(_)
            | Syscall::Capset(_)
            | Syscall::Personality(_)
            | Syscall::Getpriority(_)
            | Syscall::Setpriority(_)
            | Syscall::IoprioGet(_)
            | Syscall::IoprioSet(_)
            | Syscall::SchedYield
            | Syscall::SchedGetparam(_)
            | Syscall::SchedSetparam(_)
            | Syscall::SchedGetscheduler(_)
            | Syscall::SchedSetscheduler(_)
            | Syscall::SchedGetaffinity(_)
            | Syscall::SchedSetaffinity(_)
            | Syscall::SchedGetPriorityMax(_)
            | Syscall::SchedGetPriorityMin(_)
            | Syscall::SchedRrGetInterval(_)
            | Syscall::Getcpu(_)
            | Syscall::Membarrier(_)
            | Syscall::Times(_)
            | Syscall::Getrusage(_)
            | Syscall::Getrlimit(_)
            | Syscall::Setrlimit(_)
            | Syscall::Prlimit64(_)
            | Syscall::Uname(_)
            | Syscall::Sysinfo(_)
            | Syscall::Syslog(_)
            | Syscall::Kcmp(_)
            | Syscall::Getrandom(_)
            | Syscall::ClockGettime(_)
            | Syscall::ClockGetres(_)
            | Syscall::ClockSettime(_)
            | Syscall::ClockAdjtime(_)
            | Syscall::Adjtimex(_)
            | Syscall::Gettimeofday(_)
            | Syscall::Settimeofday(_)
            | Syscall::Getitimer(_)
            | Syscall::Setitimer(_)
            | Syscall::TimerGettime(_)
            | Syscall::TimerGetoverrun(_)
            | Syscall::TimerSettime(_)
            | Syscall::TimerDelete(_)
            | Syscall::TimerfdSettime(_)
            | Syscall::TimerfdGettime(_)
            // A program that starts takes the place of the one before it.
            | Syscall::NuriteoExec(_)
            | Syscall::NuriteoTask(_)
            | Syscall::NuriteoMaps(_)
            | Syscall::NuriteoAuxv(_)
            | Syscall::NuriteoUnsupported(_)
            | Syscall::NuriteoSetComm(_)
            | Syscall::NuriteoGetComm(_)
            | Syscall::Unimplemented(_)
    )
}

fn kind_of(kernel: &Kernel, task: TaskId, fd: Fd, is: impl FnOnce(&FileKind) -> bool) -> bool {
    let process = kernel.process_of(task);
    let entry = process.and_then(|process| process.fds.get(fd).ok());
    entry.is_some_and(|entry| is(&entry.file.kind))
}

fn is_terminal(kernel: &Kernel, task: TaskId, fd: Fd) -> bool {
    kind_of(kernel, task, fd, |kind| {
        matches!(kind, FileKind::PtySlave(..) | FileKind::PtyMaster(..))
    })
}

/// Whether `fd` is a file, a terminal, a pipe or a socket, or nothing.
fn is_plain(kernel: &Kernel, task: TaskId, fd: Fd) -> bool {
    !kind_of(kernel, task, fd, |kind| {
        matches!(
            kind,
            FileKind::Device(..)
                | FileKind::Tun(..)
                | FileKind::Fuse(..)
                | FileKind::Perf(_)
                | FileKind::UserFault(_)
                | FileKind::Fanotify(_)
                | FileKind::Ns(_)
                | FileKind::Ring(_)
        )
    })
}
