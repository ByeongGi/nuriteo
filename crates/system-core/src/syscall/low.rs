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
pub(crate) fn grows(kernel: &Kernel, task: TaskId, call: &Syscall<'_>) -> bool {
    match call {
        // A terminal takes few bytes, and is where one sees what is wrong.
        Syscall::Write(a) => !is_terminal(kernel, task, a.fd),
        Syscall::Writev(a) => !is_terminal(kernel, task, a.fd),
        Syscall::EpollCtl(a) => a.op.cast_unsigned() == epoll::EPOLL_CTL_ADD,
        Syscall::Fcntl(a) => matches!(a.cmd, FcntlCmd::DupFd { .. }),
        // What is open for reading only takes a descriptor, which one that deletes files needs.
        Syscall::Openat(a) => a.flags.has(open::O_CREAT) || a.flags.access().writable(),
        // One that submits nothing collects, which makes room.
        Syscall::IoUringEnter(a) => !a.given.is_empty(),
        Syscall::Pwrite64(_)
        | Syscall::Pwritev(_)
        | Syscall::NuriteoWritefile(_)
        | Syscall::Fallocate(_)
        | Syscall::Mkdirat(_)
        | Syscall::Mknodat(_)
        | Syscall::Symlinkat(_)
        | Syscall::Linkat(_)
        | Syscall::Setxattr(_)
        | Syscall::Lsetxattr(_)
        | Syscall::Fsetxattr(_)
        | Syscall::Mount(_)
        | Syscall::Fsopen(_)
        | Syscall::Fsmount(_)
        | Syscall::OpenTree(_)
        | Syscall::OpenTreeAttr(_)
        | Syscall::Unshare(_)
        | Syscall::MemfdCreate(_)
        | Syscall::Shmget(_)
        | Syscall::Semget(_)
        | Syscall::Msgget(_)
        | Syscall::Msgsnd(_)
        | Syscall::MqOpen(_)
        | Syscall::MqTimedsend(_)
        | Syscall::AddKey(_)
        | Syscall::RequestKey(_)
        | Syscall::Pipe2(_)
        | Syscall::Tee(_)
        | Syscall::Socket(_)
        | Syscall::Socketpair(_)
        | Syscall::Bind(_)
        | Syscall::Connect(_)
        | Syscall::Sendto(_)
        | Syscall::Sendmsg(_)
        | Syscall::Eventfd2(_)
        | Syscall::Signalfd4(_)
        | Syscall::TimerfdCreate(_)
        | Syscall::TimerCreate(_)
        | Syscall::EpollCreate1(_)
        | Syscall::InotifyInit1(_)
        | Syscall::InotifyAddWatch(_)
        | Syscall::FanotifyInit(_)
        | Syscall::FanotifyMark(_)
        | Syscall::IoSetup(_)
        | Syscall::IoUringSetup(_)
        | Syscall::IoUringRegister(_)
        | Syscall::Userfaultfd(_)
        | Syscall::PerfEventOpen(_)
        | Syscall::Bpf(_)
        | Syscall::Seccomp(_)
        | Syscall::LandlockCreateRuleset(_)
        | Syscall::LandlockAddRule(_)
        | Syscall::PidfdOpen(_)
        | Syscall::PidfdGetfd(_)
        | Syscall::RtSigqueueinfo(_)
        | Syscall::Dup(_)
        | Syscall::Dup3(_)
        | Syscall::NuriteoFcntlLock(_)
        | Syscall::NuriteoFork(_)
        | Syscall::NuriteoSpawn(_) => true,
        _ => false,
    }
}

fn is_terminal(kernel: &Kernel, task: TaskId, fd: Fd) -> bool {
    let process = kernel.process_of(task);
    let entry = process.and_then(|process| process.fds.get(fd).ok());
    entry.is_some_and(|entry| {
        let kind = &entry.file.kind;
        matches!(kind, FileKind::PtySlave(..) | FileKind::PtyMaster(..))
    })
}
