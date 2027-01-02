//! Syscall handlers, grouped by what they operate on.

pub(crate) mod aio;
pub(crate) mod arena;
mod barrier;
mod bpf;
mod cgroup;
mod clock;
mod coredump;
mod cred;
mod fanotify;
mod fd;
mod fileattr;
mod fsmount;
mod fuse;
pub(crate) mod futex;
mod handle;
mod inotify;
mod io;
pub(crate) mod ipc;
mod keys;
mod landlock;
pub(crate) mod lease;
mod loopdev;
pub(crate) mod low;
mod mapping;
mod mount;
mod mqueue;
mod ns;
mod overlay;
mod packet;
mod path;
mod perf;
mod pipe;
mod poll;
mod process;
mod ptrace;
pub(crate) mod sched;
mod seccomp;
mod signal;
mod socket;
mod sockio;
mod sockopt;
mod spawn;
mod stat;
mod system;
mod time;
mod timer;
mod tty;
mod tundev;
mod uring;
mod userfault;
pub(crate) mod vfork;
mod xattr;

pub(crate) use sockio::{filtered, filtered_frame, udp_header};

use std::cell::Cell;
use std::rc::Rc;

use crate::abi::nr;
use crate::abi::{Cloexec, DirFd, Errno, Fd, OpenFlags, PathArg, Syscall, Timespec, open};
use crate::file::bell::BellKey;
use crate::file::{FdEntry, FileKind, OpenFile};
use crate::host::Host;
use crate::kernel::Kernel;
use crate::socket::net::Net;
use crate::task::control::Sys;
use crate::task::settings::Setting;
use crate::task::{Cred, Pid, Process, Task, TaskId, Tasks};
use crate::vfs::fuse::Handle;
use crate::vfs::{Backing, Follow, Fs, Parent, SystemInfo, Vfs, Vnode, Walker};
use crate::wait::{CallState, WaitKey, WaitQueues};

/// The result of a handler that cannot block.
type SysResult = Result<i64, Errno>;

/// Why a call did not return a value.
#[derive(Debug)]
pub(crate) enum Stop {
    /// The call failed with this errno.
    Fail(Errno),
    /// The call waits until one of these keys fires or its deadline passes.
    Block(Vec<WaitKey>),
    /// The caller's runner was replaced (`nuriteo_exec`): nothing is left to reply to.
    Replaced,
}

impl From<Errno> for Stop {
    fn from(errno: Errno) -> Self {
        Self::Fail(errno)
    }
}

/// The result of a handler that may block.
type CallResult = Result<i64, Stop>;

/// Runs one attempt of `call` for `task`; `state` carries progress between attempts and `woken`
/// collects the wait keys the call fired.
pub(crate) fn dispatch(
    kernel: &mut Kernel,
    task: TaskId,
    call: Syscall<'_>,
    state: &mut CallState,
    woken: &mut Vec<WaitKey>,
) -> CallResult {
    let way = moves(&call);
    let result = enter(kernel, task, call, state, woken);
    // For `/proc/<pid>/io`, which has the calls that failed too.
    if let Some(writes) = way
        && !matches!(result, Err(Stop::Block(_)))
        && let Some(entry) = kernel.tasks.task_mut(task)
    {
        let moved = result.as_ref().map_or(0, |moved| moved.unsigned_abs());
        let (bytes, calls) = if writes {
            (&mut entry.io.written, &mut entry.io.writes)
        } else {
            (&mut entry.io.read, &mut entry.io.reads)
        };
        *bytes += moved;
        *calls += 1;
    }
    result
}

/// Whether the call is one that writes (`Some(true)`) or reads.
fn moves(call: &Syscall<'_>) -> Option<bool> {
    match call {
        Syscall::Read(_) | Syscall::Readv(_) | Syscall::Pread64(_) | Syscall::Preadv(_) => {
            Some(false)
        }
        Syscall::Write(_) | Syscall::Writev(_) | Syscall::Pwrite64(_) | Syscall::Pwritev(_) => {
            Some(true)
        }
        _ => None,
    }
}

fn enter(
    kernel: &mut Kernel,
    task: TaskId,
    call: Syscall<'_>,
    state: &mut CallState,
    woken: &mut Vec<WaitKey>,
) -> CallResult {
    let Kernel {
        tasks,
        vfs,
        host,
        next_id,
        waits,
        futexes,
        net,
        ipc,
        ..
    } = kernel;
    let pid = tasks.pid_of(task).ok_or(Errno::ESRCH)?;
    // Who an event of the namespace is by, for the fanotify groups that are told of it.
    vfs.watches.fan.actor = (pid.as_u32(), task.as_u32());
    let mut cx = Cx {
        task,
        pid,
        tasks,
        vfs,
        host: host.as_mut(),
        waits,
        futexes,
        net,
        ipc,
        next_id,
        state,
        woken,
        open_wait: None,
        opening: false,
        scope: crate::vfs::Scope::default(),
        opens: Opens::Plainly,
        served: None,
    };
    // The objects of an IPC namespace that ended since the last call go with it.
    for ended in cx.tasks.ended_ipc() {
        cx.end_ipc(ended);
    }
    // And the mounts of a mount namespace.
    for ended in cx.tasks.ended_mnt() {
        cx.vfs.end_namespace(ended);
    }
    cx.note_pending();
    if cx.vfs.fuse.idle() {
        return route(&mut cx, call);
    }
    cx.enter_servers();
    let result = route(&mut cx, call);
    cx.leave_servers(result)
}

/// Runs `call` by its handler.
fn route(cx: &mut Cx<'_>, call: Syscall<'_>) -> CallResult {
    if (cx.vfs.watches.fan.asks() || cx.state.awaits_permit())
        && let Some(fd) = reads(&call)
    {
        cx.permit_read(fd)?;
    }
    match call {
        Syscall::Openat(a) => cx.open_waiting(a),
        Syscall::Openat2(a) => cx.openat2(a),
        Syscall::Truncate(a) => {
            let done = cx.truncate(a.path.as_bytes(), a.length);
            cx.or_waits(done)
        }
        Syscall::Msgsnd(a) => cx.msgsnd(a),
        Syscall::IoGetevents(a) => cx.io_getevents(a.ctx_id, a.min_nr, a.events, a.timeout),
        Syscall::NuriteoNextMask(a) => {
            cx.next_mask(a.mask.ok_or(Errno::EFAULT)?);
            Ok(0)
        }
        Syscall::IoUringEnter(a) => cx.io_uring_enter(a.fd, a.ring_addr, a.given),
        Syscall::IoUringRegister(a) => cx.io_uring_register(a.fd, a.opcode, a.value, a.given),
        Syscall::NuriteoUringTake(a) => cx.uring_take(a.fd, a.ring_addr, a.want, a.out, a.timeout),
        Syscall::NuriteoSharedMap(a) => cx.shared_map(a),
        Syscall::NuriteoSharedRefill(a) => cx.shared_refill(a.page),
        Syscall::Membarrier(a) => cx.membarrier(&a),
        Syscall::NuriteoBarrier => cx.own_barrier(),
        Syscall::NuriteoUserfaultWait(a) => cx.userfault_wait(&a),
        Syscall::NuriteoVforkGive(a) => cx.vfork_give(a.data),
        Syscall::NuriteoVforkWait(a) => {
            let child = cx.pid_in(a.pid.cast_unsigned());
            cx.vfork_wait(Pid::new(child), a.data)
        }
        Syscall::NuriteoUserfault(a) => cx.userfault(&a),
        Syscall::NuriteoUserfaultAsk(a) => cx.userfault_ask(a.fd, a.request, a.data, a.reply),
        Syscall::Tee(a) => cx.tee(a.fd_in, a.fd_out, a.len, a.flags),
        Syscall::NuriteoSplice(a) => cx.splice(&a),
        Syscall::NuriteoPipeRoom(a) => cx.pipe_room(a.fd, a.flags),
        Syscall::MqTimedsend(a) => cx.mq_timedsend(a.mqdes, a.msg, a.prio, a.abs_timeout),
        Syscall::MqTimedreceive(a) => cx.mq_timedreceive(a.mqdes, a.msg, a.prio, a.abs_timeout),
        Syscall::Msgrcv(a) => cx.msgrcv(a),
        Syscall::Semop(a) => cx.semop(a.semid, a.sops, None),
        Syscall::Semtimedop(a) => cx.semop(a.semid, a.sops, a.timeout),
        Syscall::Read(a) => cx.read_blocking(a.fd, &mut [a.buf]),
        Syscall::Readv(mut a) => {
            if a.iov.iter().all(|buf| buf.is_empty()) {
                a.iov.clear();
            }
            cx.read_blocking(a.fd, &mut a.iov)
        }
        Syscall::Write(a) => cx.write_blocking(a.fd, &[a.buf]),
        Syscall::Writev(mut a) => {
            if a.iov.iter().all(|buf| buf.is_empty()) {
                a.iov.clear();
            }
            cx.write_blocking(a.fd, &a.iov)
        }
        Syscall::EpollPwait(a) => cx.epoll_wait(
            a.epfd,
            a.events,
            a.maxevents,
            poll::millis(a.timeout),
            a.sigmask,
        ),
        Syscall::EpollPwait2(a) => match a.timeout.map(crate::time::valid).transpose() {
            Ok(timeout) => cx.epoll_wait(a.epfd, a.events, a.maxevents, timeout, a.sigmask),
            Err(errno) => Err(Stop::Fail(errno)),
        },
        Syscall::Ppoll(a) => cx.ppoll(a.fds, a.nfds, a.tmo_p, a.sigmask),
        Syscall::Nanosleep(a) => cx.nanosleep(a.req, a.rem),
        Syscall::ClockNanosleep(a) => cx.clock_nanosleep(a.clockid, a.flags, a.req, a.rem),
        Syscall::Ioctl(a) => cx.ioctl_blocking(a.fd, a.request),
        Syscall::Wait4(a) => {
            let pid = cx.pid_in_signed(a.pid);
            let waited = cx.wait4(pid, a.wstatus, a.options, a.rusage)?;
            Ok(cx.pid_ret(waited))
        }
        Syscall::Waitid(a) => {
            let id = cx.waitid_in(a.idtype, a.id);
            cx.waitid(a.idtype, id, a.infop, a.options, a.rusage)
        }
        Syscall::Ptrace(a) => {
            let pid = cx.pid_in_signed(a.pid);
            cx.ptrace(a.request, pid, a.addr, a.data, a.out)
        }
        Syscall::ProcessVmReadv(a) => cx.process_vm_read(cx.pid_in_signed(a.pid), a.addr, a.buf),
        Syscall::ProcessVmWritev(a) => cx.process_vm_write(cx.pid_in_signed(a.pid), a.addr, a.data),
        Syscall::NuriteoTrace(a) => cx.trace(a.op, a.value, a.state, a.reply),
        Syscall::RtSigsuspend(a) => cx.sigsuspend(a.mask, a.sigsetsize),
        Syscall::RtSigtimedwait(a) => cx.sigtimedwait(a.set, a.info, a.timeout, a.sigsetsize),
        Syscall::Futex(a) => cx.futex(a),
        Syscall::NuriteoFcntlLock(a) => cx.fcntl_lock(a.fd, a.cmd, a.lock, a.out),
        Syscall::Flock(a) => cx.flock(a.fd, a.operation),
        Syscall::NuriteoExec(a) => {
            let done = cx.exec(a);
            cx.or_asked(done)
        }
        Syscall::NuriteoSpawn(a) => {
            let done = cx.spawn(a).map(|pid| cx.pid_ret(pid));
            cx.or_asked(done.map_err(Stop::Fail))
        }
        Syscall::NuriteoReadfile(a) => {
            let done = cx.readfile(a);
            cx.or_asked(done.map_err(Stop::Fail))
        }
        Syscall::NuriteoWritefile(a) => {
            let done = cx.writefile(a);
            cx.or_asked(done.map_err(Stop::Fail))
        }
        Syscall::OpenByHandleAt(a) => {
            let done = cx.open_by_handle_at(a.mount_fd, a.handle, a.flags);
            cx.or_asked(done.map_err(Stop::Fail))
        }
        Syscall::AddKey(a) => cx.with_keys(|cx| cx.add_key(&a)),
        Syscall::RequestKey(a) => cx.request_key(&a),
        Syscall::Keyctl(a) => cx.with_keys(|cx| cx.keyctl(&a)),
        Syscall::NuriteoKeyctlGet(a) => cx.with_keys(|cx| cx.keyctl_get(a.option, a.key, a.buf)),
        Syscall::Connect(a) => cx.connect(a.fd, a.addr),
        Syscall::Accept(a) => cx.accept4(a.fd, a.addr, 0),
        Syscall::Accept4(a) => cx.accept4(a.fd, a.addr, a.flags),
        Syscall::Sendto(a) => cx.sock_send(a.fd, &[a.buf], a.flags, a.dest_addr, &[]),
        Syscall::Sendmsg(a) => cx.sendmsg(a.fd, &a.msg, a.flags),
        Syscall::Recvfrom(a) => cx.recvfrom(a.fd, a.buf, a.flags, a.src_addr),
        Syscall::Recvmsg(a) => cx.recvmsg(a.fd, a.msg, a.flags),
        Syscall::Pread64(a) if let Some(pid) = cx.memory_behind(a.fd) => {
            cx.read_memory(a.fd, pid, &mut [a.buf], Some(a.offset))
        }
        Syscall::Preadv(mut a) if let Some(pid) = cx.memory_behind(a.fd) => {
            cx.read_memory(a.fd, pid, &mut a.iov, Some(a.offset))
        }
        Syscall::Pwrite64(a) if let Some(pid) = cx.memory_behind(a.fd) => {
            cx.write_memory(a.fd, pid, &[a.buf], Some(a.offset))
        }
        Syscall::Pwritev(a) if let Some(pid) = cx.memory_behind(a.fd) => {
            cx.write_memory(a.fd, pid, &a.iov, Some(a.offset))
        }
        call => cx.immediate(call).map_err(Stop::Fail),
    }
}

/// The descriptor a call reads a file or a directory by.
fn reads(call: &Syscall<'_>) -> Option<Fd> {
    match call {
        Syscall::Read(a) => Some(a.fd),
        Syscall::Readv(a) => Some(a.fd),
        Syscall::Pread64(a) => Some(a.fd),
        Syscall::Preadv(a) => Some(a.fd),
        Syscall::Getdents64(a) => Some(a.fd),
        _ => None,
    }
}

impl Cx<'_> {
    /// Handlers that always finish on their first attempt.
    fn immediate(&mut self, call: Syscall<'_>) -> SysResult {
        let cx = self;
        match call {
            Syscall::Close(a) => cx.close(a.fd),
            Syscall::CloseRange(a) => cx.close_range(a.first, a.last, a.flags),
            Syscall::Pread64(a) => cx.readv(a.fd, &mut [a.buf], Some(a.offset)),
            Syscall::Preadv(a) => cx.readv(a.fd, &mut { a.iov }, Some(a.offset)),
            Syscall::Pwrite64(a) => cx.writev(a.fd, &[a.buf], Some(a.offset)),
            Syscall::Pwritev(a) => cx.writev(a.fd, &a.iov, Some(a.offset)),
            Syscall::Lseek(a) => cx.lseek(a.fd, a.offset, a.whence),
            Syscall::Fsync(a) => cx.fsync(a.fd),
            Syscall::IoSetup(a) => cx.io_setup(a.nr_events, a.id),
            Syscall::IoDestroy(a) => cx.io_destroy(a.ctx_id),
            Syscall::IoCancel(a) => cx.io_cancel(a.ctx_id, a.iocb),
            Syscall::IoSubmit(a) => cx.io_submit(a.ctx_id, a.events),
            Syscall::IoUringSetup(a) => cx.io_uring_setup(
                a.sq_entries,
                a.cq_entries,
                a.ring_addr,
                a.sqes_addr,
                a.setup,
            ),
            Syscall::SyncFileRange(a) => cx.sync_file_range(a.fd, a.offset, a.nbytes, a.flags),
            Syscall::Fdatasync(a) => cx.fdatasync(a.fd),
            Syscall::Sync => cx.sync(),
            Syscall::Syncfs(a) => cx.syncfs(a.fd),
            Syscall::Fstat(a) => cx.fstat(a.fd, a.statbuf),
            Syscall::Newfstatat(a) => cx.newfstatat(a),
            Syscall::Statx(a) => cx.statx(a),
            Syscall::Statfs(a) => cx.statfs(a.path.as_bytes(), a.buf),
            Syscall::Fstatfs(a) => cx.fstatfs(a.fd, a.buf),
            Syscall::Getdents64(a) => cx.getdents64(a.fd, a.dirp),
            Syscall::Mkdirat(a) => cx.mkdirat(a),
            Syscall::Mknodat(a) => cx.mknodat(a),
            Syscall::IoprioGet(a) => cx.ioprio_get(a.which, cx.who_in(a.which, a.who, 3)),
            Syscall::IoprioSet(a) => cx.ioprio_set(a.which, cx.who_in(a.which, a.who, 3), a.ioprio),
            Syscall::Getpriority(a) => cx.getpriority(a.which, cx.who_in(a.which, a.who, 2)),
            Syscall::Setpriority(a) => {
                cx.setpriority(a.which, cx.who_in(a.which, a.who, 2), a.prio)
            }
            Syscall::SchedSetscheduler(a) => {
                cx.sched_setscheduler(cx.pid_in_signed(a.pid), a.policy, a.priority)
            }
            Syscall::SchedSetparam(a) => cx.sched_setparam(cx.pid_in_signed(a.pid), a.priority),
            Syscall::SchedGetscheduler(a) => cx.sched_getscheduler(cx.pid_in_signed(a.pid)),
            Syscall::SchedGetparam(a) => cx.sched_getparam(cx.pid_in_signed(a.pid), a.param),
            Syscall::SchedGetPriorityMax(a) => Cx::sched_priority_bound(a.policy, true),
            Syscall::SchedGetPriorityMin(a) => Cx::sched_priority_bound(a.policy, false),
            Syscall::SchedRrGetInterval(a) => {
                cx.sched_rr_get_interval(cx.pid_in_signed(a.pid), a.interval)
            }
            Syscall::SchedSetaffinity(a) => cx.sched_setaffinity(cx.pid_in_signed(a.pid), a.mask),
            Syscall::Getcpu(a) => cx.getcpu(a.cpu, a.node),
            Syscall::SchedYield => Ok(0),
            Syscall::Capget(a) => cx.capget(cx.pid_in_signed(a.pid), a.sets),
            Syscall::Capset(a) => cx.capset(
                cx.pid_in_signed(a.pid),
                [a.effective, a.permitted, a.inheritable],
            ),
            Syscall::Prctl(a) => cx.prctl(a.option, [a.arg2, a.arg3, a.arg4, a.arg5]),
            Syscall::Setxattr(a) => cx.setxattr(
                a.path.as_bytes(),
                Follow::Yes,
                a.name.as_bytes(),
                a.value,
                a.flags,
            ),
            Syscall::Lsetxattr(a) => cx.setxattr(
                a.path.as_bytes(),
                Follow::No,
                a.name.as_bytes(),
                a.value,
                a.flags,
            ),
            Syscall::Fsetxattr(a) => cx.fsetxattr(a.fd, a.name.as_bytes(), a.value, a.flags),
            Syscall::Getxattr(a) => {
                cx.getxattr(a.path.as_bytes(), Follow::Yes, a.name.as_bytes(), a.value)
            }
            Syscall::Lgetxattr(a) => {
                cx.getxattr(a.path.as_bytes(), Follow::No, a.name.as_bytes(), a.value)
            }
            Syscall::Fgetxattr(a) => cx.fgetxattr(a.fd, a.name.as_bytes(), a.value),
            Syscall::Listxattr(a) => cx.listxattr(a.path.as_bytes(), Follow::Yes, a.list),
            Syscall::Llistxattr(a) => cx.listxattr(a.path.as_bytes(), Follow::No, a.list),
            Syscall::Flistxattr(a) => cx.flistxattr(a.fd, a.list),
            Syscall::Removexattr(a) => {
                cx.removexattr(a.path.as_bytes(), Follow::Yes, a.name.as_bytes())
            }
            Syscall::Lremovexattr(a) => {
                cx.removexattr(a.path.as_bytes(), Follow::No, a.name.as_bytes())
            }
            Syscall::Fremovexattr(a) => cx.fremovexattr(a.fd, a.name.as_bytes()),
            Syscall::Unlinkat(a) => cx.unlinkat(a),
            Syscall::Renameat2(a) => cx.renameat2(a),
            Syscall::Symlinkat(a) => cx.symlinkat(a),
            Syscall::Readlinkat(a) => cx.readlinkat(a),
            Syscall::Linkat(a) => cx.linkat(a),
            Syscall::Ftruncate(a) => cx.ftruncate(a.fd, a.length),
            Syscall::Fallocate(a) => cx.fallocate(a.fd, a.mode, a.offset, a.len),
            Syscall::Getcwd(a) => cx.getcwd(a.buf),
            Syscall::Chdir(a) => cx.chdir(a.path.as_bytes()),
            Syscall::Chroot(a) => cx.chroot(a.path.as_bytes()),
            Syscall::PivotRoot(a) => cx.pivot_root(a.new_root.as_bytes(), a.put_old.as_bytes()),
            Syscall::Mount(a) => cx.mount(&a),
            Syscall::Umount2(a) => cx.umount(a.target.as_bytes(), a.flags),
            Syscall::Fchdir(a) => cx.fchdir(a.fd),
            Syscall::Dup(a) => cx.dup(a.oldfd),
            Syscall::Dup3(a) => cx.dup3(a.oldfd, a.newfd, a.flags.0),
            Syscall::Fcntl(a) => cx.fcntl(a.fd, a.cmd),
            Syscall::Faccessat(a) => cx.faccessat(a.dirfd, a.path.as_bytes(), a.mode, None),
            Syscall::Faccessat2(a) => {
                cx.faccessat(a.dirfd, a.path.as_bytes(), a.mode, Some(a.flags))
            }
            Syscall::Fchmod(a) => cx.fchmod(a.fd, a.mode),
            Syscall::Fchmodat(a) => cx.fchmodat(a),
            Syscall::Fchmodat2(a) => cx.fchmodat2(a),
            Syscall::FileGetattr(a) => {
                let path = a.path.as_ref().map(PathArg::as_bytes);
                cx.file_getattr(a.dirfd, path, a.attr, a.at_flags)
            }
            Syscall::FileSetattr(a) => {
                let path = a.path.as_ref().map(PathArg::as_bytes);
                cx.file_setattr(a.dirfd, path, a.attr, a.at_flags)
            }
            Syscall::Cachestat(a) => cx.cachestat(a),
            Syscall::Kcmp(a) => cx.kcmp(&a),
            Syscall::Vhangup => cx.vhangup(),
            Syscall::Fchown(a) => cx.fchown(a.fd, a.owner, a.group),
            Syscall::Fchownat(a) => cx.fchownat(a),
            Syscall::Utimensat(a) => cx.utimensat(a),
            Syscall::Umask(a) => Ok(cx.umask(a.mask)),
            Syscall::Getpid => Ok(i64::from(cx.pid_out(cx.pid.as_u32()))),
            // The parent of the init of a PID namespace is not seen from there: 0.
            Syscall::Getppid => Ok(i64::from(cx.pid_out(cx.proc().parent.as_u32()))),
            Syscall::Gettid => Ok(i64::from(cx.pid_out(cx.task.as_u32()))),
            Syscall::Getuid => Ok(i64::from(cx.uid_out(cx.cred().ruid))),
            Syscall::Geteuid => Ok(i64::from(cx.uid_out(cx.cred().uid))),
            Syscall::Setuid(a) => cx.setuid(a.uid),
            Syscall::Setgid(a) => cx.setgid(a.gid),
            Syscall::Setreuid(a) => cx.setreuid(a.ruid, a.euid),
            Syscall::Setregid(a) => cx.setregid(a.rgid, a.egid),
            Syscall::Setresuid(a) => cx.setresuid([a.ruid, a.euid, a.suid]),
            Syscall::Setresgid(a) => cx.setresgid([a.rgid, a.egid, a.sgid]),
            Syscall::Getresuid(a) => cx.getresuid([a.ruid, a.euid, a.suid]),
            Syscall::Getresgid(a) => cx.getresgid([a.rgid, a.egid, a.sgid]),
            Syscall::Setgroups(a) => cx.setgroups(a.size, a.list),
            Syscall::Getgid => Ok(i64::from(cx.gid_out(cx.cred().rgid))),
            Syscall::Getegid => Ok(i64::from(cx.gid_out(cx.cred().gid))),
            Syscall::Msgget(a) => cx.msgget(a),
            Syscall::Msgctl(a) => cx.msgctl(a),
            Syscall::Semget(a) => cx.semget(a),
            Syscall::Shmget(a) => cx.shmget(a),
            Syscall::Shmat(a) => cx.shmat(a),
            Syscall::Shmdt(a) => cx.shmdt(a.shmid),
            Syscall::Shmctl(a) => cx.shmctl(a),
            Syscall::Semctl(a) => cx.semctl(a),
            Syscall::Prlimit64(a) => cx.prlimit(
                cx.pid_in_signed(a.pid),
                a.resource,
                a.new_limit,
                a.old_limit,
            ),
            Syscall::Getrlimit(a) => cx.prlimit(0, a.resource, None, Some(a.rlim)),
            Syscall::Setrlimit(a) => cx.prlimit(0, a.resource, Some(a.rlim), None),
            Syscall::SchedGetaffinity(a) => cx.sched_getaffinity(cx.pid_in_signed(a.pid), a.mask),
            Syscall::Uname(a) => cx.uname(a.buf),
            Syscall::Sysinfo(a) => cx.sysinfo(a.info),
            Syscall::Times(a) => cx.times(a.buf),
            Syscall::Getitimer(a) => cx.getitimer(a.which, a.curr_value),
            Syscall::Setitimer(a) => cx.setitimer(a.which, a.new_value, a.old_value),
            Syscall::TimerCreate(a) => cx.timer_create(a.clockid, a.sevp, a.timerid),
            Syscall::TimerGettime(a) => cx.timer_gettime(a.timerid, a.curr_value),
            Syscall::TimerGetoverrun(a) => cx.timer_getoverrun(a.timerid),
            Syscall::TimerSettime(a) => {
                cx.timer_settime(a.timerid, a.flags, a.new_value, a.old_value)
            }
            Syscall::TimerDelete(a) => cx.timer_delete(a.timerid),
            Syscall::Getgroups(a) => cx.getgroups(a.size, a.list),
            Syscall::Getrandom(a) => cx.getrandom(a.buf),
            Syscall::Personality(a) => cx.personality(a.persona),
            Syscall::Setfsuid(a) => cx.setfsuid(a.uid),
            Syscall::Setfsgid(a) => cx.setfsgid(a.gid),
            Syscall::ClockSettime(a) => cx.clock_settime(a.clockid, a.tp),
            Syscall::Settimeofday(a) => {
                cx.settimeofday(a.tv, (a.has_tz != 0).then_some((a.minuteswest, a.dsttime)))
            }
            Syscall::Adjtimex(a) => cx.adjtimex(a.request, a.state),
            Syscall::ClockAdjtime(a) => cx.clock_adjtime(a.clockid, a.request, a.state),
            Syscall::Unshare(a) => cx.unshare(a.flags),
            Syscall::Setns(a) => cx.setns(a.fd, a.nstype),
            Syscall::Sethostname(a) => cx.set_name(0, a.name),
            Syscall::Setdomainname(a) => cx.set_name(1, a.name),
            Syscall::Syslog(a) => cx.syslog(a.action, a.buf),
            Syscall::Getrusage(a) => cx.getrusage(a.who, a.usage),
            Syscall::Swapon(_) | Syscall::Swapoff(_) => cx.swap(),
            Syscall::Reboot(a) => cx.reboot(a.magic, a.magic2, a.cmd),
            Syscall::ClockGettime(a) => cx.clock_gettime(a.clockid, a.tp),
            Syscall::ClockGetres(a) => cx.clock_getres(a.clockid, a.res),
            Syscall::Gettimeofday(a) => cx.gettimeofday(a.tv, a.tz),
            Syscall::Pipe2(a) => cx.pipe2(a.pipefd, a.flags),
            Syscall::Eventfd2(a) => cx.eventfd2(a.initval, a.flags),
            Syscall::MqOpen(a) => cx.mq_open(a.name.as_bytes(), a.oflag, a.mode, a.attr),
            Syscall::MqUnlink(a) => cx.mq_unlink(a.name.as_bytes()),
            Syscall::MqNotify(a) => cx.mq_notify(a.mqdes, a.sevp),
            Syscall::MqGetsetattr(a) => cx.mq_getsetattr(a.mqdes, a.newattr, a.oldattr),
            Syscall::TimerfdCreate(a) => cx.timerfd_create(a.clockid, a.flags),
            Syscall::TimerfdSettime(a) => {
                cx.timerfd_settime(a.fd, a.flags, a.new_value, a.old_value)
            }
            Syscall::TimerfdGettime(a) => cx.timerfd_gettime(a.fd, a.curr_value),
            Syscall::MemfdCreate(a) => cx.memfd_create(a.name.as_bytes(), a.flags),
            Syscall::Signalfd4(a) => cx.signalfd4(a.fd, a.mask, a.sizemask, a.flags),
            Syscall::PidfdOpen(a) => cx.pidfd_open(cx.pid_in_signed(a.pid), a.flags),
            Syscall::PidfdGetfd(a) => cx.pidfd_getfd(a.pidfd, a.targetfd, a.flags),
            Syscall::PidfdSendSignal(a) => cx.pidfd_send_signal(a.pidfd, a.sig, a.info, a.flags),
            Syscall::RtSigqueueinfo(a) => cx.sigqueueinfo(cx.pid_in_signed(a.pid), a.sig, a.info),
            Syscall::RtTgsigqueueinfo(a) => cx.tgsigqueueinfo(
                cx.pid_in_signed(a.tgid),
                cx.pid_in_signed(a.tid),
                a.sig,
                a.info,
            ),
            Syscall::EpollCreate1(a) => cx.epoll_create1(a.flags),
            Syscall::EpollCtl(a) => cx.epoll_ctl(a.epfd, a.op, a.fd, a.event),
            Syscall::InotifyInit1(a) => cx.inotify_init1(a.flags),
            Syscall::Socket(a) => cx.socket(a.domain, a.r#type, a.protocol),
            Syscall::Socketpair(a) => cx.socketpair(a.domain, a.r#type, a.protocol, a.sv),
            Syscall::Bind(a) => cx.bind(a.fd, a.addr),
            Syscall::Listen(a) => cx.listen(a.fd, a.backlog),
            Syscall::Getsockname(a) => cx.getsockname(a.fd, a.addr),
            Syscall::Getpeername(a) => cx.getpeername(a.fd, a.addr),
            Syscall::Setsockopt(a) => cx.setsockopt(a.fd, a.level, a.optname, a.optval),
            Syscall::Getsockopt(a) => cx.getsockopt(a.fd, a.level, a.optname, a.optval),
            Syscall::Shutdown(a) => cx.shutdown(a.fd, a.how),
            Syscall::InotifyAddWatch(a) => cx.inotify_add_watch(a.fd, a.path.as_bytes(), a.mask),
            Syscall::InotifyRmWatch(a) => cx.inotify_rm_watch(a.fd, a.wd),
            Syscall::Exit(a) => cx.exit_thread(a.status),
            Syscall::ExitGroup(a) => cx.exit_group(a.status),
            Syscall::SetTidAddress => Ok(i64::from(cx.pid_out(cx.task.as_u32()))),
            Syscall::Getpgid(a) => cx
                .getpgid(cx.pid_in_signed(a.pid))
                .map(|pgid| cx.pid_ret(pgid)),
            Syscall::Setpgid(a) => cx.setpgid(cx.pid_in_signed(a.pid), cx.pid_in_signed(a.pgid)),
            Syscall::Getsid(a) => cx
                .getsid(cx.pid_in_signed(a.pid))
                .map(|sid| cx.pid_ret(sid)),
            Syscall::Setsid => cx.setsid().map(|sid| cx.pid_ret(sid)),
            Syscall::Kill(a) => cx.kill(cx.pid_in_signed(a.pid), a.sig),
            Syscall::Tkill(a) => cx.tgkill(None, cx.pid_in_signed(a.tid), a.sig),
            Syscall::Tgkill(a) => cx.tgkill(
                Some(cx.pid_in_signed(a.tgid)),
                cx.pid_in_signed(a.tid),
                a.sig,
            ),
            Syscall::RtSigaction(a) => cx.sigaction(a.sig, a.act, a.oact, a.sigsetsize),
            Syscall::RtSigprocmask(a) => cx.sigprocmask(a.how, a.set, a.oset, a.sigsetsize),
            Syscall::RtSigpending(a) => cx.sigpending(a.set, a.sigsetsize),
            Syscall::Sigaltstack(a) => cx.sigaltstack(a.ss, a.old_ss),
            Syscall::NuriteoSigtake(a) => cx.sigtake(a.info),
            Syscall::NuriteoCore(a) => cx.core(a.buf),
            Syscall::NuriteoFork(a) => cx.fork(&a).map(|pid| cx.pid_ret(pid)),
            Syscall::NuriteoSharedUnmap(a) => cx.shared_unmap(a.page, a.pages),
            Syscall::NuriteoSharedReady(a) => cx.shared_ready(a.page),
            Syscall::NuriteoMapped(a) => cx.mapped(&a),
            Syscall::NuriteoMapRead(a) => cx.map_read(a.addr, a.buf),
            Syscall::NuriteoMapWrite(a) => cx.map_write(a.addr, a.data),
            Syscall::NuriteoMapPath(a) => cx.map_path(a.addr, a.buf),
            Syscall::NuriteoMapCuts(a) => cx.map_cuts(a.cuts),
            Syscall::NuriteoMapStale(a) => cx.map_stale(a.parts),
            Syscall::NuriteoMapOver(a) => cx.map_over(a.fd, a.offset, a.length, a.parts),
            Syscall::NuriteoPerfMap(a) => cx.perf_map(a.fd, a.addr, a.length),
            Syscall::NuriteoPerfWork(a) => cx.perf_work(a.after, a.all != 0, a.work),
            Syscall::NuriteoPerfTake(a) => cx.perf_take(a.addr, a.tail, a.records),
            Syscall::NuriteoPacketMap(a) => cx.packet_map(a.fd, a.addr, a.length),
            Syscall::NuriteoPacketWork(a) => cx.packet_work(a.after, a.work),
            Syscall::NuriteoPacketTake(a) => cx.packet_take(a.addr, a.slot, a.unread != 0, a.frame),
            Syscall::NuriteoPerfMapped(a) => {
                let task = cx.task;
                let place = [a.addr, a.length, a.offset].map(i64::cast_unsigned);
                cx.sys().perf_loaded(task, place, a.prot, a.path);
                Ok(0)
            }
            Syscall::NuriteoPerfSample(a) => {
                let task = cx.task;
                cx.sys().perf_sample(task, a.pc.cast_unsigned(), a.calls);
                Ok(0)
            }
            Syscall::NuriteoFault(a) => cx.fault(a.signal, a.code, a.addr),
            Syscall::Bpf(a) => cx.bpf(a.cmd, a.data, a.index),
            Syscall::NuriteoBpfReply(a) => cx.bpf_reply(a.reply),
            Syscall::Seccomp(a) => cx
                .seccomp(a.operation, a.flags, a.args)
                .map(|tid| cx.pid_ret(tid)),
            Syscall::NuriteoKeyData(a) => cx.key_data(a.data),
            Syscall::LandlockCreateRuleset(a) => cx.landlock_create_ruleset(a.attr, a.flags),
            Syscall::LandlockAddRule(a) => {
                cx.landlock_add_rule(a.ruleset_fd, a.rule_type, a.attr, a.flags)
            }
            Syscall::LandlockRestrictSelf(a) => cx.landlock_restrict_self(a.ruleset_fd, a.flags),
            Syscall::NuriteoSeccomp(a) => cx.seccomp_check(a.data),
            Syscall::NuriteoAuxv(a) => cx.set_auxv(a.auxv),
            Syscall::NuriteoSetDeadline(a) => {
                let times = [a.runtime, a.deadline, a.period];
                cx.set_deadline(cx.pid_in_signed(a.pid), times, a.reset != 0)
            }
            Syscall::NuriteoGetDeadline(a) => cx.get_deadline(cx.pid_in_signed(a.pid), a.out),
            Syscall::NuriteoLocked(a) => cx.set_locked(a.bytes, a.more),
            Syscall::SetRobustList(a) => cx.set_robust_list(a.head, a.len),
            Syscall::GetRobustList(a) => cx.get_robust_list(a.pid, a.head, a.len),
            Syscall::NuriteoMemory(a) => cx.set_memory(a.size, a.resident, a.touched),
            Syscall::NuriteoProgram => cx.open_program(),
            Syscall::OpenTree(a) => cx.open_tree(a.dirfd, a.path.as_bytes(), a.flags, None),
            Syscall::OpenTreeAttr(a) => {
                cx.open_tree(a.dirfd, a.path.as_bytes(), a.flags, Some(a.attr))
            }
            Syscall::MoveMount(a) => cx.move_mount(
                (a.from_dirfd, a.from_path),
                (a.to_dirfd, a.to_path),
                a.flags,
            ),
            Syscall::Fsopen(a) => cx.fsopen(a.fsname.as_bytes(), a.flags),
            Syscall::Fsconfig(a) => {
                let key = a.key.as_ref().map(|key| key.as_bytes());
                let value = a.value.as_ref().map(|value| value.as_bytes());
                cx.fsconfig(a.fd, a.cmd, key, value, a.aux)
            }
            Syscall::Fsmount(a) => cx.fsmount(a.fs_fd, a.flags, a.attr_flags),
            Syscall::Fspick(a) => cx.fspick(a.dirfd, a.path.as_bytes(), a.flags),
            Syscall::MountSetattr(a) => {
                cx.mount_setattr(a.dirfd, a.path.as_bytes(), a.flags, a.attr)
            }
            Syscall::Statmount(a) => cx.statmount(
                fsmount::MountRequest::new(a.mnt_id, a.param, a.mnt_ns_id)?,
                a.buf,
                a.flags,
            ),
            Syscall::Listmount(a) => cx.listmount(
                fsmount::MountRequest::new(a.mnt_id, a.param, a.mnt_ns_id)?,
                a.buf,
                a.flags,
            ),
            Syscall::FanotifyInit(a) => cx.fanotify_init(a.flags, a.event_f_flags),
            Syscall::FanotifyMark(a) => {
                cx.fanotify_mark(a.fanotify_fd, a.flags, a.mask, a.dirfd, a.path)
            }
            Syscall::NameToHandleAt(a) => {
                cx.name_to_handle_at(a.dirfd, a.path.as_bytes(), a.handle, a.flags)
            }
            Syscall::NuriteoSetComm(a) => cx.set_comm(a.name),
            Syscall::NuriteoAsleep(a) => cx.asleep(a.asleep),
            Syscall::Userfaultfd(a) => cx.userfaultfd(a.flags),
            Syscall::NuriteoTask(a) => cx.task_lives(a.task),
            Syscall::NuriteoGetComm(a) => cx.get_comm(a.buf),
            Syscall::NuriteoUnsupported(a) => cx.unsupported(a.kind, a.number, a.args),
            Syscall::PerfEventOpen(a) => {
                cx.perf_event_open(a.attr, cx.pid_in_signed(a.pid), a.cpu, a.group_fd, a.flags)
            }
            Syscall::NuriteoMaps(a) => cx.open_maps(a.maps, a.cloexec, a.kind),
            Syscall::NuriteoNetdevice(a) => {
                cx.netdevice(a.fd, a.request, a.name.as_bytes(), a.index, a.out)
            }
            Syscall::Unimplemented(_) => Err(Errno::ENOSYS),
            Syscall::Ioctl(_)
            | Syscall::Wait4(_)
            | Syscall::Waitid(_)
            | Syscall::Ptrace(_)
            | Syscall::ProcessVmReadv(_)
            | Syscall::ProcessVmWritev(_)
            | Syscall::NuriteoTrace(_)
            | Syscall::RtSigsuspend(_)
            | Syscall::RtSigtimedwait(_)
            | Syscall::Futex(_)
            | Syscall::NuriteoFcntlLock(_)
            | Syscall::Flock(_)
            | Syscall::NuriteoExec(_)
            | Syscall::NuriteoSpawn(_)
            | Syscall::NuriteoReadfile(_)
            | Syscall::NuriteoWritefile(_)
            | Syscall::OpenByHandleAt(_)
            | Syscall::Truncate(_)
            | Syscall::AddKey(_)
            | Syscall::RequestKey(_)
            | Syscall::Keyctl(_)
            | Syscall::NuriteoKeyctlGet(_)
            | Syscall::Connect(_)
            | Syscall::Accept(_)
            | Syscall::Accept4(_)
            | Syscall::Sendto(_)
            | Syscall::Sendmsg(_)
            | Syscall::Recvfrom(_)
            | Syscall::Recvmsg(_)
            | Syscall::Openat(_)
            | Syscall::Openat2(_)
            | Syscall::Msgsnd(_)
            | Syscall::IoGetevents(_)
            | Syscall::IoUringEnter(_)
            | Syscall::NuriteoNextMask(_)
            | Syscall::IoUringRegister(_)
            | Syscall::NuriteoUringTake(_)
            | Syscall::NuriteoSharedMap(_)
            | Syscall::NuriteoSharedRefill(_)
            | Syscall::Membarrier(_)
            | Syscall::NuriteoBarrier
            | Syscall::NuriteoUserfaultWait(_)
            | Syscall::NuriteoVforkGive(_)
            | Syscall::NuriteoVforkWait(_)
            | Syscall::Tee(_)
            | Syscall::NuriteoSplice(_)
            | Syscall::NuriteoPipeRoom(_)
            | Syscall::MqTimedsend(_)
            | Syscall::MqTimedreceive(_)
            | Syscall::Msgrcv(_)
            | Syscall::Semop(_)
            | Syscall::Semtimedop(_)
            | Syscall::Read(_)
            | Syscall::Readv(_)
            | Syscall::Write(_)
            | Syscall::Writev(_)
            | Syscall::EpollPwait(_)
            | Syscall::EpollPwait2(_)
            | Syscall::Ppoll(_)
            | Syscall::Nanosleep(_)
            | Syscall::NuriteoUserfault(_)
            | Syscall::NuriteoUserfaultAsk(_)
            | Syscall::ClockNanosleep(_) => {
                unreachable!("dispatch routes blocking calls")
            }
        }
    }
}

/// Everything one handler touches: the caller, the process table, the namespace, and the host.
struct Cx<'k> {
    task: TaskId,
    pid: Pid,
    tasks: &'k mut Tasks,
    vfs: &'k mut Vfs,
    host: &'k mut dyn Host,
    waits: &'k mut WaitQueues,
    futexes: &'k mut futex::Futexes,
    net: &'k mut Net,
    ipc: &'k mut ipc::Ipc,
    next_id: &'k mut u64,
    state: &'k mut CallState,
    woken: &'k mut Vec<WaitKey>,
    /// What this call's `open` must wait for: the other end of a named pipe, the holder of a
    /// lease, or the runner of the process whose `maps` it opens.
    open_wait: Option<Vec<WaitKey>>,
    /// The call is an `open` that can wait.
    opening: bool,
    /// Where the path of an `openat2` may lead.
    scope: crate::vfs::Scope,
    /// What the files that are opened now are for.
    opens: Opens,
    /// What the server calls the file that is opened now.
    served: Option<Rc<Handle>>,
}

/// Why a file is opened, where it is not for the caller to have.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Opens {
    /// The caller opens it for itself.
    Plainly,
    /// It is the program the caller runs.
    ToRun,
    /// `nuriteo_readfile` opens it, and reads it at once.
    ToRead,
    /// It goes to a fanotify group with an event about it.
    ForEvent,
}

impl Cx<'_> {
    /// The wall clock, as programs set it.
    fn now(&self) -> Timespec {
        self.vfs.clock.at(self.host.now())
    }

    /// The monotonic time at which the wall clock reads `at`, or now if it did. The wall clock
    /// is read first: what passes between the two readings makes a wait that much late, and a
    /// wait may end late but never before its time.
    fn wall_deadline(&self, at: Timespec) -> Timespec {
        let left = crate::time::remaining(at, self.now());
        crate::time::add(self.host.monotonic(), left)
    }

    fn sys(&mut self) -> Sys<'_> {
        Sys {
            tasks: self.tasks,
            vfs: self.vfs,
            host: self.host,
            waits: self.waits,
            net: self.net,
            ipc: self.ipc,
        }
    }

    fn me(&self) -> &Task {
        self.tasks.task(self.task).expect("the calling task exists")
    }

    fn me_mut(&mut self) -> &mut Task {
        self.tasks
            .task_mut(self.task)
            .expect("the calling task exists")
    }

    fn proc(&self) -> &Process {
        self.tasks
            .get(self.pid)
            .expect("the calling process exists")
    }

    /// The calling thread's own place and mount namespace, when it left those of its process.
    fn apart(&self) -> Option<&crate::task::Apart> {
        // A call made for a child that starts is the child's.
        let me = self.tasks.task(self.task).filter(|me| me.pid == self.pid);
        me.and_then(|me| me.apart.as_ref())
    }

    fn place(&self) -> &Rc<crate::task::Place> {
        self.apart()
            .map_or_else(|| &self.proc().place, |apart| &apart.place)
    }

    fn mnt(&self) -> &Rc<crate::task::ns::MntNs> {
        self.apart()
            .map_or_else(|| &self.proc().mnt, |apart| &apart.mnt)
    }

    /// The working directory of the caller, and its root.
    fn cwd(&self) -> Vnode {
        self.place().cwd.get()
    }

    fn root(&self) -> Vnode {
        self.place().root.get()
    }

    /// The value of a setting under `/proc/sys`, as the calling thread is under it.
    fn setting(&self, setting: Setting) -> u64 {
        if setting.of_ipc() {
            self.me().ns.ipc.settings.get(setting)
        } else {
            self.tasks.settings.get(setting)
        }
    }

    /// The same for a setting that counts things or bytes in memory.
    fn size_of(&self, setting: Setting) -> usize {
        usize::try_from(self.setting(setting)).unwrap_or(usize::MAX)
    }

    /// The end of the calling process's descriptors: its `RLIMIT_NOFILE` and `nr_open`.
    fn fd_limit(&self) -> u64 {
        let most = self.setting(Setting::NrOpen);
        self.proc().limits.nofile().min(most)
    }

    fn proc_mut(&mut self) -> &mut Process {
        self.tasks
            .get_mut(self.pid)
            .expect("the calling process exists")
    }

    fn cred(&self) -> Cred {
        self.my_cred().clone()
    }

    /// Who the calling thread is.
    fn my_cred(&self) -> &Cred {
        self.me().cred.as_ref().unwrap_or(&self.proc().cred)
    }

    /// The same, to be changed: of the calling thread alone, as on Linux. The C library makes
    /// each thread change when a program changes its user.
    fn cred_mut(&mut self) -> &mut Cred {
        self.tasks.cred_mut(self.task)
    }

    /// The credentials file access is checked with; see [`Cred::for_files`].
    fn fs_cred(&self) -> Cred {
        self.my_cred().for_files()
    }

    fn walker(&self) -> Walker<'_> {
        Walker {
            vfs: self.vfs,
            tasks: self.tasks,
            pid: self.pid,
            task: self.task,
            cred: self.fs_cred(),
            root: match self.scope.beneath {
                Some(dir) if self.scope.in_root => dir,
                _ => self.root(),
            },
            scope: crate::vfs::Scope {
                beneath: self.scope.beneath.filter(|_| !self.scope.in_root),
                ..self.scope
            },
        }
    }

    fn system_info(&self) -> SystemInfo {
        let now = self.host.monotonic();
        SystemInfo {
            cpus: self.host.cpu_count(),
            memory: self.host.memory_bytes(),
            used: self.memory_used(),
            uptime: now,
            processes: self.tasks.count(),
            resident: self.tasks.resident(),
            busy: self.tasks.busy(now),
            load: self.tasks.load(now),
            running: self.tasks.running(),
            awake: self
                .tasks
                .threads()
                .filter(|task| !task.cpu.is_parked())
                .count(),
            threads: self.tasks.threads().count(),
            last_id: self.tasks.last_id(),
        }
    }

    /// Bytes held by memory-backed filesystems, which count against host memory.
    fn memory_used(&self) -> u64 {
        self.vfs
            .mounts()
            .filter(|(_, mount)| matches!(mount.fs, Fs::Memfs(Backing::Memory)))
            .map(|(id, _)| self.vfs.used_bytes(id))
            .sum()
    }

    /// The open file behind `fd`; `O_PATH` descriptors fail with `EBADF` as Linux `fdget` does.
    fn file(&self, fd: Fd) -> Result<Rc<OpenFile>, Errno> {
        let file = self.file_raw(fd)?;
        if matches!(file.kind, FileKind::Path(_)) {
            return Err(Errno::EBADF);
        }
        self.vfs.fuse.about(file.fuse.as_ref());
        Ok(file)
    }

    /// The open file behind `fd`, `O_PATH` descriptors included, as Linux `fdget_raw` does.
    fn file_raw(&self, fd: Fd) -> Result<Rc<OpenFile>, Errno> {
        if let Some((_, pinned)) = self.state.pins.iter().find(|(pinned, _)| *pinned == fd) {
            return Ok(Rc::clone(pinned));
        }
        Ok(self.proc().fds.get(fd)?.file)
    }

    /// Keeps `file` as what `fd` means to this call if it parks and runs again.
    fn pin(&mut self, fd: Fd, file: &Rc<OpenFile>) {
        if self.state.pins.iter().all(|(pinned, _)| *pinned != fd) {
            self.state.pins.push((fd, Rc::clone(file)));
        }
    }

    /// The call's absolute monotonic deadline: `timeout` from the first attempt, kept across
    /// retries; `None` waits forever.
    fn deadline(&mut self, timeout: Option<Timespec>) -> Option<Timespec> {
        if self.state.deadline.is_none()
            && let Some(timeout) = timeout
        {
            let now = self.host.monotonic();
            self.state.deadline = Some(crate::time::add(now, timeout));
        }
        self.state.deadline
    }

    /// Whether the call's deadline has passed.
    fn expired(&self) -> bool {
        self.state
            .deadline
            .is_some_and(|deadline| self.host.monotonic() >= deadline)
    }

    /// A new id for a pollable object.
    /// What tells of the changes of the file `node`, when something does.
    fn bell_of(&self, node: crate::vfs::ProcNode) -> Option<BellKey> {
        self.walker().bell_of(node)
    }

    fn new_file_id(&mut self) -> crate::wait::FileId {
        let id = crate::wait::FileId(*self.next_id);
        *self.next_id += 1;
        id
    }

    /// The directory a relative path starts from.
    fn base(&self, dirfd: DirFd, path: &[u8]) -> Result<Vnode, Errno> {
        if path.first() == Some(&b'/') {
            return match self.scope.beneath {
                Some(_) if !self.scope.in_root => Err(Errno::EXDEV),
                _ => Ok(self.walker().root),
            };
        }
        self.dirfd_node(dirfd, Require::Directory)
    }

    fn dirfd_node(&self, dirfd: DirFd, require: Require) -> Result<Vnode, Errno> {
        let DirFd::Fd(fd) = dirfd else {
            return Ok(self.cwd());
        };
        let file = self.file_raw(fd)?;
        if self.outlived(&file) {
            return Err(Errno::ENOENT);
        }
        let node = file.kind.vnode();
        if require == Require::Directory && !self.walker().attr(node).is_dir() {
            return Err(Errno::ENOTDIR);
        }
        Ok(node)
    }

    fn walk_at(&self, dirfd: DirFd, path: &[u8], hops: &mut u32) -> Result<Parent, Errno> {
        let path = nonempty(path)?;
        let base = self.base(dirfd, path)?;
        self.walker().walk(base, path, hops)
    }

    fn resolve_at(&self, dirfd: DirFd, path: &[u8], follow: Follow) -> Result<Vnode, Errno> {
        self.locate_at(dirfd, path, follow).map(|(node, _)| node)
    }

    /// [`Cx::resolve_at`], and the directory the node was found in when a name led to it.
    fn locate_at(
        &self,
        dirfd: DirFd,
        path: &[u8],
        follow: Follow,
    ) -> Result<(Vnode, Option<Vnode>), Errno> {
        let mut hops = 0;
        let parent = self.walk_at(dirfd, path, &mut hops)?;
        self.walker().locate(&parent, follow, &mut hops)
    }

    /// Resolves `path`, or the `dirfd` itself when the path is empty and `AT_EMPTY_PATH` is set.
    fn resolve_or_empty(
        &self,
        dirfd: DirFd,
        path: &[u8],
        empty_path: bool,
        follow: Follow,
    ) -> Result<Vnode, Errno> {
        if path.is_empty() && empty_path {
            return self.dirfd_node(dirfd, Require::Any);
        }
        self.resolve_at(dirfd, path, follow)
    }

    /// Which of the processes of its id the one that `node` is about is; 0 for another file.
    fn generation(&self, node: Vnode) -> u32 {
        let about = match node {
            Vnode::Proc(_, node) => node.process(),
            _ => None,
        };
        about
            .and_then(|pid| self.tasks.get(pid))
            .map_or(0, |process| process.generation)
    }

    /// Whether `file` is about a process in `/proc` that is gone and whose id another has.
    fn outlived(&self, file: &OpenFile) -> bool {
        file.generation != self.generation(file.kind.vnode())
    }

    fn install(&mut self, kind: FileKind, flags: OpenFlags, cloexec: Cloexec) -> SysResult {
        self.vfs.fuse.settled()?;
        let node = kind.vnode();
        let on_loop = match kind {
            FileKind::Device(_, crate::file::Device::Loop(number)) => Some(number),
            _ => None,
        };
        // Root goes past the limit, so that it can still raise it.
        if self.vfs.open_files() >= self.setting(Setting::FileMax)
            && !self.cred().can(crate::task::caps::cap::SYS_ADMIN)
        {
            return Err(Errno::ENFILE);
        }
        let sets = match node {
            Vnode::Proc(_, crate::vfs::ProcNode::Cgroup(..)) => true,
            Vnode::Proc(_, node) => node.changes().is_some(),
            _ => false,
        };
        let file = Rc::new(OpenFile {
            _counted: self.vfs.count_file(),
            flags: Cell::new(flags),
            offset: Cell::new(0),
            no_truncate: Cell::new(false),
            writes: Cell::new(false),
            created: Cell::new(false),
            tree: Cell::new(None),
            generation: self.generation(node),
            opener: sets.then(|| {
                Box::new(crate::file::Opener {
                    cred: self.fs_cred(),
                    spaces: self.me().ns.clone(),
                    pid_ns: Rc::clone(&self.proc().pid_ns),
                })
            }),
            quiet: self.opens == Opens::ForEvent,
            fuse: self.served.take(),
            kind,
        });
        let limit = self.fd_limit();
        let fd = self
            .proc_mut()
            .fds
            .insert_lowest(FdEntry { file, cloexec }, 0, limit)?;
        self.vfs.acquire(node);
        if let Some(number) = on_loop {
            self.vfs.loop_opened(number);
        }
        Ok(i64::from(fd.as_u32()))
    }

    /// Drops one descriptor's share of an open file, closing the file on the last share.
    fn release(&mut self, entry: FdEntry) {
        self.sys().release(entry.file);
    }

    fn set_cwd(&mut self, dir: Vnode) {
        self.vfs.acquire(dir);
        let old = self.place().cwd.replace(dir);
        self.vfs.release(old);
    }

    fn set_root(&mut self, dir: Vnode) {
        self.vfs.acquire(dir);
        let old = self.place().root.replace(dir);
        self.vfs.release(old);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Require {
    Directory,
    Any,
}

fn nonempty(path: &[u8]) -> Result<&[u8], Errno> {
    if path.is_empty() {
        Err(Errno::ENOENT)
    } else {
        Ok(path)
    }
}

/// Whether Linux restarts the call after a handler with `SA_RESTART`: it returns
/// `-ERESTARTSYS` when interrupted. `ppoll`, `epoll_pwait`, the sleeps, the signal waits, and
/// the calls of System V IPC return `EINTR` instead, and so do the calls of a socket while its
/// timeout runs (`CallState::socket_timeout`). A `connect` that begins again finds the socket
/// connecting and waits on.
pub(crate) fn restartable(number: u32) -> bool {
    matches!(
        number,
        nr::READ
            | nr::READV
            | nr::WRITE
            | nr::WRITEV
            | nr::WAIT4
            | nr::WAITID
            | nr::IOCTL
            | nr::FUTEX
            | nr::OPENAT
            | nr::OPENAT2
            | nr::FLOCK
            | nr::ACCEPT
            | nr::ACCEPT4
            | nr::CONNECT
            | nr::RECVFROM
            | nr::RECVMSG
            | nr::SENDTO
            | nr::SENDMSG
            | nr::ADD_KEY
            | nr::REQUEST_KEY
            | nr::KEYCTL
            | nr::NURITEO_KEYCTL_GET
    )
}

fn count(n: usize) -> i64 {
    i64::try_from(n).expect("byte counts fit in i64")
}

fn follow_unless(nofollow: bool) -> Follow {
    if nofollow { Follow::No } else { Follow::Yes }
}

/// How `nuriteo_writefile` opens its file: what was in it goes with the first of its pieces.
fn writefile_flags(first: bool) -> OpenFlags {
    let truncate = if first { open::O_TRUNC } else { 0 };
    OpenFlags::decode(i64::from(
        open::O_WRONLY | open::O_CREAT | open::O_CLOEXEC | truncate,
    ))
    .expect("O_WRONLY with O_CREAT, O_CLOEXEC and O_TRUNC is valid")
}

/// `O_RDONLY | O_CLOEXEC`: how `nuriteo_readfile` opens its file.
fn readfile_flags() -> OpenFlags {
    OpenFlags::decode(i64::from(open::O_RDONLY | open::O_CLOEXEC))
        .expect("O_RDONLY | O_CLOEXEC is valid")
}
