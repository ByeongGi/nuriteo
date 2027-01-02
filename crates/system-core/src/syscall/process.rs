//! Handlers for per-process state and lifecycle: working directory, umask, limits, affinity,
//! exit, wait, process groups, and sessions.

use std::cmp::Ordering;
use std::rc::Rc;

use super::{CallResult, Cx, Stop, SysResult, count};
use crate::abi::{
    Errno, Fd, KcmpArgs, Mode, Rlimit, Rusage, Siginfo, limits, open, rlimit, signal as sig, wait,
};
use crate::file::FileKind;
use crate::task::caps::cap;
use crate::task::control::child_info;
use crate::task::cpu::CpuTime;
use crate::task::settings::Setting;
use crate::task::signal::Signal;
use crate::task::{ExitStatus, JobReport, Life, Pid, Process, TaskId};
use crate::wait::WaitKey;

/// `sizeof(struct robust_list_head)`.
const ROBUST_HEAD: i64 = 24;

impl Cx<'_> {
    pub(super) fn set_robust_list(&mut self, head: i64, len: i64) -> SysResult {
        if len != ROBUST_HEAD {
            return Err(Errno::EINVAL);
        }
        self.me_mut().robust_list = head;
        Ok(0)
    }

    pub(super) fn get_robust_list(
        &mut self,
        pid: i32,
        head: &mut [u8],
        len: &mut [u8],
    ) -> SysResult {
        let list = match u32::try_from(pid) {
            Ok(0) => self.me().robust_list,
            Ok(pid) => {
                let id = self.pid_in(pid);
                let task = self.tasks.task(TaskId::from_raw(id));
                // The init that the kernel itself is has a process and no thread.
                let of = task.map_or(Pid::new(id), |task| task.pid);
                let process = self.tasks.live(of).ok_or(Errno::ESRCH)?;
                if of != self.pid {
                    self.may_access(of, &process.cred)?;
                }
                task.map_or(0, |task| task.robust_list)
            }
            Err(_) => return Err(Errno::ESRCH),
        };
        head.copy_from_slice(&list.to_le_bytes());
        len.copy_from_slice(&ROBUST_HEAD.to_le_bytes());
        Ok(0)
    }

    /// `kcmp`: whether two threads have the same of what the type says; else 1 or 2, which
    /// orders what they have. The threads of a process share all of it but their open files
    /// are told apart one by one, and two processes share their descriptors or their root and
    /// directory when `clone` made one of them so.
    pub(super) fn kcmp(&mut self, a: &KcmpArgs) -> SysResult {
        const KCMP_FILE: i32 = 0;
        const KCMP_VM: i32 = 1;
        const KCMP_FILES: i32 = 2;
        const KCMP_FS: i32 = 3;
        const KCMP_SYSVSEM: i32 = 6;
        const KCMP_EPOLL_TFD: i32 = 7;
        let process = |number: i32| {
            let id = u32::try_from(number).ok().filter(|id| *id > 0);
            let id = id.map(|id| TaskId::from_raw(self.pid_in(id)));
            let pid = id.and_then(|id| self.tasks.pid_of(id));
            pid.and_then(|pid| self.tasks.live(pid)).ok_or(Errno::ESRCH)
        };
        let (one, other) = (process(a.pid1)?, process(a.pid2)?);
        self.may_access(one.pid, &one.cred)?;
        self.may_access(other.pid, &other.cred)?;
        let (one, other) = match a.r#type {
            KCMP_FILE => {
                let file = |process: &Process, index: i32| {
                    let fd = u32::try_from(index).map_err(|_| Errno::EBADF)?;
                    Ok(Rc::as_ptr(&process.fds.get(Fd::new(fd))?.file).addr())
                };
                (file(one, a.idx1)?, file(other, a.idx2)?)
            }
            KCMP_EPOLL_TFD => return Err(Errno::EOPNOTSUPP),
            KCMP_FILES => (one.fds.id(), other.fds.id()),
            KCMP_FS => {
                let of = |process: &Process| Rc::as_ptr(self.tasks.place_of(process, None)).addr();
                (of(one), of(other))
            }
            KCMP_VM..=KCMP_SYSVSEM => {
                let of = |process: &Process| {
                    usize::try_from(process.pid.as_u32()).expect("ids are small")
                };
                (of(one), of(other))
            }
            _ => return Err(Errno::EINVAL),
        };
        Ok(match one.cmp(&other) {
            Ordering::Equal => 0,
            Ordering::Less => 1,
            Ordering::Greater => 2,
        })
    }

    pub(super) fn getcwd(&mut self, buf: &mut [u8]) -> SysResult {
        let path = self.walker().path_of(self.cwd())?;
        if path.len() >= limits::PATH_MAX {
            return Err(Errno::ENAMETOOLONG);
        }
        if path.len() + 1 > buf.len() {
            return Err(Errno::ERANGE);
        }
        buf[..path.len()].copy_from_slice(&path);
        buf[path.len()] = 0;
        Ok(count(path.len() + 1))
    }

    pub(super) fn umask(&mut self, mask: Mode) -> i64 {
        let old = self.place().umask.replace(Mode::new(mask.bits() & 0o777));
        i64::from(old.bits())
    }

    /// The process a pid argument names: `0` is the caller.
    fn target(&self, pid: i32) -> Result<Pid, Errno> {
        if pid == 0 {
            return Ok(self.pid);
        }
        let pid = Pid::new(u32::try_from(pid).map_err(|_| Errno::ESRCH)?);
        self.tasks.get(pid).map(|_| pid).ok_or(Errno::ESRCH)
    }

    /// `prlimit64`; `getrlimit` and `setrlimit` call it for the caller.
    pub(super) fn prlimit(
        &mut self,
        pid: i32,
        resource: u32,
        new: Option<Rlimit>,
        old: Option<&mut [u8]>,
    ) -> SysResult {
        let pid = self.target(pid)?;
        let me = self.cred();
        let nr_open = self.setting(Setting::NrOpen);
        let process = self.tasks.get_mut(pid).expect("target checked the pid");
        let current = process.limits.get(resource).ok_or(Errno::EINVAL)?;
        // Linux `check_prlimit_permission`: the limits of another process are its user's and
        // root's to see and to set.
        let theirs = &process.cred;
        let same_user = [theirs.uid, theirs.ruid, theirs.suid] == [me.ruid; 3];
        if pid != self.pid && !me.can_in(&theirs.user_ns, cap::SYS_RESOURCE) && !same_user {
            return Err(Errno::EPERM);
        }
        if let Some(new) = new {
            if new.rlim_cur > new.rlim_max {
                return Err(Errno::EINVAL);
            }
            if resource == rlimit::RLIMIT_NOFILE && new.rlim_max > nr_open {
                return Err(Errno::EPERM);
            }
            // Only root raises a hard limit.
            if new.rlim_max > current.rlim_max && !me.can(cap::SYS_RESOURCE) {
                return Err(Errno::EPERM);
            }
        }
        if let Some(out) = old {
            current.encode(out);
        }
        if let Some(new) = new {
            process.limits.set(resource, new);
            if resource == rlimit::RLIMIT_CPU {
                self.tasks.note_timed(pid);
            }
        }
        Ok(0)
    }
}

/// Which children a `wait4` or `waitid` call waits for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Select {
    Any,
    Pid(Pid),
    Group(Pid),
}

/// A child state change a wait call reports.
#[derive(Debug, Clone, Copy)]
struct Found {
    pid: Pid,
    uid: u32,
    change: Change,
    /// CPU time of the child and of the children it waited for.
    cpu: CpuTime,
    /// The most memory it, or one of the children it waited for, had at a time.
    resident: u64,
}

/// What `wait4` and `waitid` say a child used: its CPU time and its memory, and zeros for the
/// rest.
fn usage(found: &Found) -> Rusage {
    let cpu = found.cpu;
    let user = cpu.user();
    Rusage {
        ru_utime_sec: user.tv_sec,
        ru_utime_usec: user.tv_nsec / 1000,
        ru_stime_sec: cpu.system.tv_sec,
        ru_stime_usec: cpu.system.tv_nsec / 1000,
        ru_maxrss: (found.resident / 1024).cast_signed(),
    }
}

#[derive(Debug, Clone, Copy)]
enum Change {
    Exited(ExitStatus),
    Job(JobReport),
    /// A traced thread stopped: the signal, with the event above it.
    Traced(u32),
}

impl Change {
    fn wstatus(self) -> i32 {
        match self {
            Self::Exited(status) => status.wstatus(),
            Self::Job(report) => report.wstatus(),
            Self::Traced(code) => (code << 8 | 0x7f).cast_signed(),
        }
    }

    fn child_code(self) -> (i32, i32) {
        match self {
            Self::Exited(status) => status.child_code(),
            Self::Job(report) => report.child_code(),
            Self::Traced(code) => (sig::CLD_TRAPPED.cast_signed(), code.cast_signed()),
        }
    }
}

/// Whether a wait call consumes what it reports, or leaves it for the next wait (`WNOWAIT`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Consume {
    Yes,
    No,
}

impl Cx<'_> {
    pub(super) fn exit_thread(&mut self, status: i32) -> SysResult {
        let code = exit_code(status);
        let task = self.task;
        self.sys().exit_task(task, code);
        Ok(0)
    }

    pub(super) fn exit_group(&mut self, status: i32) -> SysResult {
        let pid = self.pid;
        self.sys().exit(pid, ExitStatus::Exited(exit_code(status)));
        Ok(0)
    }

    pub(super) fn wait4(
        &mut self,
        pid: i32,
        wstatus: Option<&mut [u8]>,
        options: i32,
        rusage: Option<&mut [u8]>,
    ) -> CallResult {
        let options = options.cast_unsigned();
        let known = wait::WNOHANG
            | wait::WUNTRACED
            | wait::WCONTINUED
            | wait::__WNOTHREAD
            | wait::__WALL
            | wait::__WCLONE.cast_unsigned();
        if options & !known != 0 {
            return Err(Errno::EINVAL.into());
        }
        if pid == i32::MIN {
            return Err(Errno::ESRCH.into());
        }
        let select = match pid {
            -1 => Select::Any,
            0 => Select::Group(self.proc().pgid),
            pid if pid < 0 => Select::Group(Pid::new(pid.unsigned_abs())),
            pid => Select::Pid(Pid::new(pid.cast_unsigned())),
        };
        match self.wait_child(select, options | wait::WEXITED, Consume::Yes)? {
            Some(found) => {
                if let Some(out) = wstatus {
                    out.copy_from_slice(&found.change.wstatus().to_le_bytes());
                }
                if let Some(out) = rusage {
                    usage(&found).encode(out);
                }
                Ok(i64::from(found.pid.as_u32()))
            }
            None if options & wait::WNOHANG != 0 => Ok(0),
            None => Err(Stop::Block(vec![WaitKey::ChildOf(self.pid)])),
        }
    }

    pub(super) fn waitid(
        &mut self,
        idtype: i32,
        id: i32,
        infop: Option<&mut [u8]>,
        options: i32,
        rusage: Option<&mut [u8]>,
    ) -> CallResult {
        let options = options.cast_unsigned();
        let known = wait::WNOHANG
            | wait::WNOWAIT
            | wait::WEXITED
            | wait::WSTOPPED
            | wait::WCONTINUED
            | wait::__WNOTHREAD
            | wait::__WALL
            | wait::__WCLONE.cast_unsigned();
        if options & !known != 0
            || options & (wait::WEXITED | wait::WSTOPPED | wait::WCONTINUED) == 0
        {
            return Err(Errno::EINVAL.into());
        }
        // A pidfd that was opened not to block does not here either.
        let mut nonblock = false;
        let select = match u32::try_from(idtype) {
            Ok(wait::P_ALL) => Select::Any,
            Ok(wait::P_PID) if id > 0 => Select::Pid(Pid::new(id.cast_unsigned())),
            Ok(wait::P_PGID) if id == 0 => Select::Group(self.proc().pgid),
            Ok(wait::P_PGID) if id > 0 => Select::Group(Pid::new(id.cast_unsigned())),
            Ok(wait::P_PIDFD) => {
                let file = self.file(Fd::new(u32::try_from(id).map_err(|_| Errno::EBADF)?))?;
                nonblock = file.flags.get().has(open::O_NONBLOCK);
                match &file.kind {
                    FileKind::PidFd(process) => Select::Pid(process.borrow().pid),
                    _ => return Err(Errno::EBADF.into()),
                }
            }
            _ => return Err(Errno::EINVAL.into()),
        };
        let consume = if options & wait::WNOWAIT == 0 {
            Consume::Yes
        } else {
            Consume::No
        };
        let found = match self.wait_child(select, options, consume)? {
            Some(found) => Some(found),
            None if options & wait::WNOHANG != 0 => None,
            None if nonblock => return Err(Errno::EAGAIN.into()),
            None => return Err(Stop::Block(vec![WaitKey::ChildOf(self.pid)])),
        };
        if let Some(out) = infop {
            let info = found.map_or_else(Siginfo::default, |found| {
                let (code, status) = found.change.child_code();
                let mut info = child_info(found.pid, found.uid, code, status);
                info.si_pid = self.pid_out(found.pid.as_u32()).cast_signed();
                info.si_uid = self.uid_out(found.uid);
                info
            });
            info.encode(out);
        }
        if let Some(out) = rusage {
            found
                .map_or_else(Rusage::default, |found| usage(&found))
                .encode(out);
        }
        Ok(0)
    }

    /// The first child matching `select` with a change `options` asks for, in the order
    /// Linux lists children; consuming a zombie reaps it.
    fn wait_child(
        &mut self,
        select: Select,
        options: u32,
        consume: Consume,
    ) -> Result<Option<Found>, Errno> {
        // Of the children that send another signal than SIGCHLD with `__WCLONE`, of the others
        // without, and of both with `__WALL`.
        let all = options & wait::__WALL != 0;
        let clones = options & wait::__WCLONE.cast_unsigned() != 0;
        let wanted = |child: Pid| {
            let process = self.tasks.get(child).expect("children exist");
            all || clones == (process.exit_signal != Some(Signal::CHLD))
        };
        let eligible: Vec<Pid> = self
            .proc()
            .children
            .iter()
            .copied()
            .filter(|child| wanted(*child) && self.selects(select, *child))
            .filter(|child| {
                // Of one that ended only its end is still to come.
                let ended = self.tasks.get(*child).is_some_and(Process::is_zombie);
                options & wait::WEXITED != 0 || !ended
            })
            .collect();
        let (traces, traced) = self.wait_traced(select, options, consume);
        if eligible.is_empty() && !traces {
            return Err(Errno::ECHILD);
        }
        if traced.is_some() {
            return Ok(traced);
        }
        let now = self.host.monotonic();
        for child in eligible {
            // Its tracer waits for the end of it first.
            if self.tasks.trace.holds(child) {
                continue;
            }
            let process = self.tasks.get(child).expect("children exist");
            let cpu = self.tasks.cpu_time(process, now).plus(process.children_cpu);
            let resident = process.max_resident.max(process.children_max_resident);
            let process = self.tasks.get_mut(child).expect("children exist");
            let uid = process.cred.uid;
            let change = match (process.life, process.report) {
                (Life::Zombie(status), _) if options & wait::WEXITED != 0 => {
                    if consume == Consume::Yes {
                        let reaped = self.sys().bury(child).expect("children exist");
                        let me = self.proc_mut();
                        me.children_cpu = me
                            .children_cpu
                            .plus(reaped.ended_cpu)
                            .plus(reaped.children_cpu);
                        me.children_max_resident = me
                            .children_max_resident
                            .max(reaped.max_resident)
                            .max(reaped.children_max_resident);
                    }
                    Change::Exited(status)
                }
                (Life::Stopped, Some(report @ JobReport::Stopped(_)))
                    if options & wait::WSTOPPED != 0 =>
                {
                    if consume == Consume::Yes {
                        process.report = None;
                    }
                    Change::Job(report)
                }
                (Life::Running, Some(report @ JobReport::Continued))
                    if options & wait::WCONTINUED != 0 =>
                {
                    if consume == Consume::Yes {
                        process.report = None;
                    }
                    Change::Job(report)
                }
                _ => continue,
            };
            return Ok(Some(Found {
                pid: child,
                uid,
                change,
                cpu,
                resident,
            }));
        }
        Ok(None)
    }

    /// Whether the caller traces what `select` names, and the first of it that stopped or
    /// ended. A tracer is told of a stop whether it asked for stops or not.
    fn wait_traced(
        &mut self,
        select: Select,
        options: u32,
        consume: Consume,
    ) -> (bool, Option<Found>) {
        let me = self.pid;
        let now = self.host.monotonic();
        let ended = options & wait::WEXITED != 0;
        let mut any = false;
        let gone = self.tasks.trace.ended.iter().position(|gone| {
            let mine = gone.tracer == me && self.selects_thread(select, gone.task, gone.pid);
            any |= mine;
            mine && ended
        });
        if let Some(at) = gone {
            let gone = self.tasks.trace.ended[at];
            if consume == Consume::Yes {
                self.tasks.trace.ended.remove(at);
            }
            return (
                true,
                Some(Found {
                    pid: Pid::new(gone.task.as_u32()),
                    uid: gone.uid,
                    change: Change::Exited(gone.status),
                    cpu: CpuTime::default(),
                    resident: 0,
                }),
            );
        }
        for pid in self.tasks.trace.held_for(me) {
            if !self.selects(select, pid) {
                continue;
            }
            let Some(process) = self.tasks.get(pid) else {
                continue;
            };
            let Life::Zombie(status) = process.life else {
                continue;
            };
            any = true;
            if ended {
                let found = Found {
                    pid,
                    uid: process.cred.uid,
                    change: Change::Exited(status),
                    cpu: self.tasks.cpu_time(process, now).plus(process.children_cpu),
                    resident: process.max_resident.max(process.children_max_resident),
                };
                if consume == Consume::Yes {
                    self.sys().unhold(pid);
                }
                return (true, Some(found));
            }
        }
        for task in self.tasks.trace.tracees_of(me) {
            let Some(pid) = self.tasks.pid_of(task) else {
                continue;
            };
            if !self.selects_thread(select, task, pid) {
                continue;
            }
            any = true;
            let halt = self
                .tasks
                .trace
                .tracee_mut(task)
                .and_then(|tracee| tracee.halt.as_mut())
                .filter(|halt| !halt.reported);
            let Some(halt) = halt else {
                continue;
            };
            halt.reported = consume == Consume::Yes;
            let code = halt.code;
            let process = self.tasks.get(pid).expect("tasks belong to processes");
            let found = Found {
                pid: Pid::new(task.as_u32()),
                uid: process.cred.uid,
                change: Change::Traced(code),
                cpu: self.tasks.cpu_time(process, now).plus(process.children_cpu),
                resident: process.max_resident.max(process.children_max_resident),
            };
            return (true, Some(found));
        }
        (any, None)
    }

    fn selects_thread(&self, select: Select, task: TaskId, pid: Pid) -> bool {
        match select {
            Select::Any => true,
            Select::Pid(named) => named.as_u32() == task.as_u32(),
            Select::Group(_) => self.selects(select, pid),
        }
    }

    fn selects(&self, select: Select, child: Pid) -> bool {
        match select {
            Select::Any => true,
            Select::Pid(pid) => pid == child,
            Select::Group(pgid) => self.tasks.get(child).is_some_and(|p| p.pgid == pgid),
        }
    }

    /// The process a `getpgid`-style pid names: `0` is the caller; a thread id names its
    /// process; zombies still count.
    fn lookup(&self, pid: i32) -> Result<&Process, Errno> {
        if pid == 0 {
            return Ok(self.proc());
        }
        let raw = u32::try_from(pid).map_err(|_| Errno::ESRCH)?;
        let pid = self
            .tasks
            .pid_of(TaskId::from_raw(raw))
            .unwrap_or(Pid::new(raw));
        self.tasks.get(pid).ok_or(Errno::ESRCH)
    }

    pub(super) fn getpgid(&mut self, pid: i32) -> SysResult {
        Ok(i64::from(self.lookup(pid)?.pgid.as_u32()))
    }

    pub(super) fn getsid(&mut self, pid: i32) -> SysResult {
        Ok(i64::from(self.lookup(pid)?.sid.as_u32()))
    }

    /// `setpgid` with Linux's checks: only the caller or a child that has not exec'd, and a
    /// child spawned by `nuriteo_spawn` always has.
    pub(super) fn setpgid(&mut self, pid: i32, pgid: i32) -> SysResult {
        let pid = if pid == 0 {
            self.pid.as_u32().cast_signed()
        } else {
            pid
        };
        let pgid = if pgid == 0 { pid } else { pgid };
        if pgid < 0 {
            return Err(Errno::EINVAL);
        }
        let raw = u32::try_from(pid).map_err(|_| Errno::ESRCH)?;
        let target = match self.tasks.pid_of(TaskId::from_raw(raw)) {
            Some(owner) if owner.as_u32() != raw => return Err(Errno::EINVAL),
            _ => Pid::new(raw),
        };
        let process = self.tasks.get(target).ok_or(Errno::ESRCH)?;
        let me = self.proc();
        if process.parent == self.pid {
            if process.sid != me.sid {
                return Err(Errno::EPERM);
            }
            // A fork's child is moved until it executes a program; a spawned one has.
            if process.image.resume.is_none() {
                return Err(Errno::EACCES);
            }
        } else if target != self.pid {
            return Err(Errno::ESRCH);
        }
        if process.sid == target {
            return Err(Errno::EPERM);
        }
        let pgid = Pid::new(pgid.cast_unsigned());
        if pgid != target
            && !self
                .tasks
                .processes()
                .any(|other| other.pgid == pgid && other.sid == me.sid)
        {
            return Err(Errno::EPERM);
        }
        self.tasks.get_mut(target).ok_or(Errno::ESRCH)?.pgid = pgid;
        Ok(0)
    }

    pub(super) fn setsid(&mut self) -> SysResult {
        if self.tasks.group_exists(self.pid) {
            return Err(Errno::EPERM);
        }
        let pid = self.pid;
        let process = self.proc_mut();
        process.sid = pid;
        process.pgid = pid;
        process.ctty = None;
        Ok(i64::from(pid.as_u32()))
    }
}

/// The low byte of an exit status, as Linux keeps it.
fn exit_code(status: i32) -> u8 {
    u8::try_from(status & 0xff).expect("masked to a byte")
}
