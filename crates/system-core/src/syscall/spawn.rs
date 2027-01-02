//! `nuriteo_spawn`: `posix_spawn` semantics in one call, and the executable formats it loads.

use super::{CallResult, Cx, Require, Stop, SysResult};
use crate::abi::inotify;
use crate::abi::{
    Cloexec, DirFd, Errno, Fd, FileAction, NuriteoExecArgs, NuriteoForkArgs, NuriteoSpawnArgs,
    OpenatArgs, PathArg, SpawnRequest, rlimit,
};
use crate::file::fanotify::OPEN_EXEC;
use crate::file::{FdTable, FileKind};
use crate::kernel::PROGRAM_PLACEHOLDER;
use crate::task::caps::{Exec, FileCaps, cap};
use crate::task::control::Started;
use crate::task::mappings::Mappings;
use crate::task::settings::Setting;
use crate::task::signal::{Action, SigSet, Signal};
use crate::task::userns::IdKind;
use crate::task::{Birth, Child, ExitStatus, ImageKind, Pid, ProcessImage, TaskId};
use crate::vfs::{
    CgFile, FileType, Follow, MAY_EXEC, MAY_READ, MAY_WRITE, NsKind, ProcNode, Vnode,
};
use crate::wait::WaitKey;

/// Bytes of an executable the kernel reads to classify it, as Linux `BINPRM_BUF_SIZE`.
const HEAD: usize = 256;
/// Interpreters a `#!` chain may go through before `ELOOP`.
const MAX_INTERPRETERS: usize = 5;

/// What the head of an executable says about how to run it.
#[derive(Debug, PartialEq, Eq)]
enum Format {
    /// `#!interpreter [arg]`.
    Interpreter {
        interpreter: Vec<u8>,
        arg: Option<Vec<u8>>,
    },
    Wasm,
    Elf,
    /// The placeholder of a program the host has built in.
    Builtin,
    /// No format the kernel knows: the host runs it by path or refuses with `ENOEXEC`.
    Other,
}

const CLONE_FS: u32 = 0x200;
const CLONE_FILES: u32 = 0x400;
const CLONE_VFORK: u32 = 0x4000;
const CLONE_PARENT: u32 = 0x8000;
const CLONE_SYSVSEM: u32 = 0x4_0000;
const CLONE_CLEAR_SIGHAND: u64 = 1 << 32;
const CLONE_INTO_CGROUP: u64 = 1 << 33;

/// The flags `clone` has, of those of `clone3`.
fn low_half(flags: u64) -> u32 {
    u32::try_from(flags & u64::from(u32::MAX)).expect("masked")
}

impl Cx<'_> {
    /// `RLIMIT_NPROC`: a user whose threads already number the soft limit starts no process;
    /// root does. Linux counts the threads of the real user, as here.
    fn may_start_a_process(&mut self) -> Result<(), Errno> {
        // A PID namespace whose init ended takes no process, which Linux says so.
        if self.proc().pid_ns_children.ended() {
            return Err(Errno::ENOMEM);
        }
        // The control group's limit holds root back too.
        if let Some(full) = self.tasks.full_cgroup(self.pid) {
            self.sys().refuse_task(full);
            return Err(Errno::EAGAIN);
        }
        if !self.me().sched.may_start() || !self.tasks.has_room() {
            return Err(Errno::EAGAIN);
        }
        let cred = self.cred();
        if cred.can(cap::SYS_RESOURCE) || cred.can(cap::SYS_ADMIN) {
            return Ok(());
        }
        let limit = self
            .proc()
            .limits
            .get(rlimit::RLIMIT_NPROC)
            .map_or(u64::MAX, |limit| limit.rlim_cur);
        let running = self
            .tasks
            .threads()
            .filter_map(|task| self.tasks.get(task.pid))
            .filter(|process| process.cred.ruid == cred.ruid)
            .count();
        if u64::try_from(running).unwrap_or(u64::MAX) >= limit {
            return Err(Errno::EAGAIN);
        }
        Ok(())
    }

    /// Creates a child as `posix_spawn` does: signal defaults, session, process group, file
    /// actions, and mask in glibc's order, then the exec of `path`, which closes `O_CLOEXEC`
    /// descriptors and resets caught signals. A failure leaves no child behind.
    pub(super) fn spawn(&mut self, a: NuriteoSpawnArgs<'_>) -> SysResult {
        self.may_start_a_process()?;
        let parent = self.proc();
        let (cwd, root) = (self.cwd(), self.root());
        let child = Child {
            maker: self.task,
            image: ProcessImage::default(),
            exe: None,
            birth: Birth::default(),
            ns: self.me().ns.of_child(),
            fds: parent.fds.copy(),
            maps: Mappings::default(),
            barriers: 0,
            actions: parent.actions.clone(),
            mask: self.me().mask,
            start: self.host.monotonic(),
            joins: None,
            shares_place: false,
            apart: self.apart().cloned(),
            cred: self.me().cred.clone(),
            seccomp: self.me().seccomp.clone(),
            landlock: self.me().landlock.clone(),
            keys: self.me().keys.inherited(),
            sched: self.me().sched.inherited(),
            slack: self.me().slack.inherited(),
            vectors: self.me().vectors.of_next(),
            auxv: std::rc::Rc::from([]),
            memory: None,
            name: None,
        };
        let task = self.tasks.spawn(self.pid, child);
        self.vfs.acquire(cwd);
        self.vfs.acquire(root);
        let pid = Pid::new(task.as_u32());
        let caller = std::mem::replace(&mut self.pid, pid);
        let prepared = self.prepare_child(task, a.dirfd, a.path, a.block);
        self.pid = caller;
        let started = prepared.and_then(|image| self.host.start_process(pid, image));
        match started {
            Ok(()) => {
                let parent = self.task;
                self.sys().perf_cloned(parent, task);
                self.sys().perf_execed(task);
                Ok(i64::from(pid.as_u32()))
            }
            Err(errno) => {
                self.discard_child(task, pid);
                Err(errno)
            }
        }
    }

    /// The child of a fork has its state: it has the descriptors of its parent from here on
    /// when it was made to share them, and the copy it read its state through is closed.
    pub(super) fn resumed(&mut self) {
        let process = self.proc_mut();
        process.resuming = false;
        if let Some(table) = process.joins.take() {
            let copy = std::mem::replace(&mut process.fds, table);
            for (_, entry) in copy.into_entries() {
                self.release(entry);
            }
        }
    }

    /// `nuriteo_vfork_wait`.
    pub(super) fn vfork_wait(&self, child: i32) -> CallResult {
        let pid = Pid::new(self.pid_in_signed(child).cast_unsigned());
        match self.tasks.live(pid) {
            Some(process) if process.awaited => Err(Stop::Block(vec![WaitKey::Vfork(pid)])),
            _ => Ok(0),
        }
    }

    /// The image of a program the kernel starts for itself, as the process that becomes it.
    pub(super) fn kernel_image(
        &mut self,
        path: &[u8],
        argv: Vec<Vec<u8>>,
        envp: Vec<Vec<u8>>,
    ) -> Result<ProcessImage, Errno> {
        let loaded = self.load(DirFd::Cwd, path, argv, envp, Unknown::Refuse)?;
        Ok(self.become_image(loaded))
    }

    /// Runs the spawn steps as the child, whose pid `self.pid` holds.
    fn prepare_child(
        &mut self,
        task: TaskId,
        dirfd: DirFd,
        path: PathArg<'_>,
        request: SpawnRequest<'_>,
    ) -> Result<ProcessImage, Errno> {
        let defaults = SigSet::blockable(request.sigdefault);
        for signal in defaults.delivery_order() {
            self.proc_mut().actions.set(signal, Action::DEFAULT);
        }
        if request.setsid {
            self.setsid()?;
        }
        if let Some(pgroup) = request.pgroup {
            self.setpgid(0, pgroup)?;
        }
        for action in request.actions {
            self.file_action(action)?;
        }
        if let Some(mask) = request.sigmask {
            self.tasks
                .task_mut(task)
                .expect("the child task exists")
                .mask = SigSet::blockable(mask);
        }
        let argv = request.argv.iter().map(|arg| arg.to_vec()).collect();
        let envp = request.envp.iter().map(|var| var.to_vec()).collect();
        let loaded = self.load(dirfd, path.as_bytes(), argv, envp, Unknown::Host)?;
        Ok(self.become_image(loaded))
    }

    /// The part of an exec that changes the process: `O_CLOEXEC` descriptors close, caught
    /// signals go back to their defaults, and `image` is what it runs.
    ///
    /// The file's set-user-ID and set-group-ID bits change who it runs as, as Linux
    /// `bprm_fill_uid` has it: the effective ids become the file's, unless the process asked
    /// for no new privileges. The saved and the file system ids follow the effective ones.
    fn become_image(&mut self, loaded: Loaded) -> ProcessImage {
        let Loaded {
            image,
            file,
            gained,
            name,
            secret,
        } = loaded;
        // Held before the descriptors close: one of them may be all there is of the file.
        self.vfs.acquire(file);
        if let Some(old) = self.proc_mut().exe.replace(file) {
            self.vfs.release(old);
        }
        // The others that had the table keep it as it was.
        self.own_files();
        let fds = std::mem::take(&mut self.proc_mut().fds);
        let (kept, closed): (Vec<_>, Vec<_>) = fds
            .into_entries()
            .into_iter()
            .partition(|(_, entry)| entry.cloexec == Cloexec::Keep);
        let table = FdTable::default();
        for (fd, entry) in kept {
            table.insert_at(fd, entry, u64::MAX).expect("no limit");
        }
        for (_, entry) in closed {
            self.tell_closed(&entry.file);
            self.release(entry);
        }
        // Nor does it gain anything when a user who could not do as much looks into it.
        // The time namespace named for its children is its own from here on, as on Linux: the
        // new program has no clock it read before.
        let ns = self.me().ns.of_child();
        // Of its keyrings only the session is the new program's too.
        let keys = self.me().keys.inherited();
        // Nor while another process could move its root under it (Linux `LSM_UNSAFE_SHARE`).
        let watched = {
            let pid = self.pid;
            self.sys().traced_by_a_user(pid)
        } || (self.shares_place() && !self.cred().can(cap::SETUID));
        let process = self.proc_mut();
        process.fds = table;
        process.actions = process.actions.exec();
        process.timers.exec();
        // Whatever `clone` chose, a program that was started tells of its end by `SIGCHLD`.
        process.exit_signal = Some(Signal::CHLD);
        let gains_nothing = process.cred.caps.no_new_privs || watched;
        if !gains_nothing {
            process.cred.uid = gained.uid.unwrap_or(process.cred.uid);
            process.cred.gid = gained.gid.unwrap_or(process.cred.gid);
        }
        (process.cred.suid, process.cred.sgid) = (process.cred.uid, process.cred.gid);
        let (cred, held) = (&process.cred, process.cred.caps.permitted);
        let set_id = (cred.uid, cred.gid) != (cred.ruid, cred.rgid);
        let who = Exec {
            root: cred.root(),
            real: cred.ruid,
            effective: cred.uid,
            set_id,
            gains_nothing,
        };
        process.cred.caps = cred.caps.after_exec(&who, gained.caps);
        // A program that runs as someone other than who started it, or may do more, is not for
        // that user to look into: Linux `suid_dumpable` 0. Nor is one whose file is not to be read.
        process.dumpable = !secret && !set_id && process.cred.caps.permitted & !held == 0;
        process.aio.clear();
        (process.cred.fsuid, process.cred.fsgid) = (process.cred.uid, process.cred.gid);
        process.image = image.clone();
        // The stack the vector was on is gone; the new image's runner tells of its own.
        process.auxv = std::rc::Rc::from([]);
        process.memory = None;
        process.touched = None;
        process.locked = 0;
        process.name = Some(name);
        // The thread that goes on is named anew, as Linux `begin_new_exec` names it.
        let main = crate::task::TaskId::main(self.pid);
        if let Some(task) = self.tasks.task_mut(main) {
            task.comm = None;
            task.ns = ns;
            task.keys = keys;
        }
        image
    }

    /// `nuriteo_fork`: a child that is a copy of the caller, whose runner gets `token` to
    /// find the program state its parent's runner left for it. The namespaces the flags name
    /// are the child's own.
    pub(super) fn fork(&mut self, a: &NuriteoForkArgs<'_>) -> SysResult {
        let flags = a.flags.cast_unsigned();
        let made = low_half(flags) & super::ns::namespaces();
        // A user namespace keeps its root and working directory to itself, as does a mount
        // namespace, and what is in an IPC namespace is of no use outside it.
        let low = low_half(flags);
        let both = |one: u32, other: u32| low & one != 0 && low & other != 0;
        if both(CLONE_FS, NsKind::User.flag() | NsKind::Mnt.flag())
            || both(CLONE_SYSVSEM, NsKind::Ipc.flag())
            || both(CLONE_PARENT, NsKind::Pid.flag())
        {
            return Err(Errno::EINVAL);
        }
        let birth = self.birth(a)?;
        self.may_start_a_process()?;
        let has = |kind: NsKind| made & kind.flag() != 0;
        // The user namespace comes first: the others belong to it.
        let cred = if has(NsKind::User) {
            self.in_a_new_user_ns()?
        } else {
            self.cred().clone()
        };
        if made & !NsKind::User.flag() != 0 && !cred.can_here(cap::SYS_ADMIN) {
            return Err(Errno::EPERM);
        }
        let shares_place = low & CLONE_FS != 0;
        let parent = self.proc();
        let (cwd, root, exe) = (self.cwd(), self.root(), parent.exe);
        let image = ProcessImage {
            resume: Some(a.token),
            ..parent.image.clone()
        };
        let child = Child {
            maker: self.task,
            image: image.clone(),
            exe,
            birth,
            ns: self.me().ns.of_child(),
            fds: parent.fds.copy(),
            maps: parent.maps.clone(),
            barriers: parent.barriers,
            actions: if flags & CLONE_CLEAR_SIGHAND == 0 {
                parent.actions.clone()
            } else {
                parent.actions.exec()
            },
            mask: self.me().mask,
            start: self.host.monotonic(),
            joins: (low & CLONE_FILES != 0).then(|| parent.fds.share()),
            shares_place,
            apart: self.apart().cloned(),
            cred: Some(cred.clone()),
            seccomp: self.me().seccomp.clone(),
            landlock: self.me().landlock.clone(),
            keys: self.me().keys.inherited(),
            sched: self.me().sched.inherited(),
            slack: self.me().slack.inherited(),
            vectors: self.me().vectors,
            auxv: std::rc::Rc::clone(&parent.auxv),
            memory: parent.memory,
            // A child is named as the thread that made it.
            name: Some(self.tasks.comm_of(self.task)),
        };
        // The child is the first of a PID namespace of its own; the parent's later children
        // are where they would have been.
        let children_in = std::rc::Rc::clone(&self.proc().pid_ns_children);
        if has(NsKind::Pid) {
            // Linux makes none for the child of a process that named another for its children.
            if children_in.ino != self.proc().pid_ns.ino {
                return Err(Errno::EINVAL);
            }
            let own = self.tasks.new_pid_ns(&cred, &children_in)?;
            self.proc_mut().pid_ns_children = own;
        }
        let task = self.tasks.spawn(self.pid, child);
        self.proc_mut().pid_ns_children = children_in;
        if !shares_place {
            self.vfs.acquire(cwd);
            self.vfs.acquire(root);
        }
        if let Some(exe) = exe {
            self.vfs.acquire(exe);
        }
        let pid = Pid::new(task.as_u32());
        if let Some(process) = self.tasks.get_mut(pid) {
            process.awaited = low & CLONE_VFORK != 0;
        }
        self.ipc.fork(self.pid, pid);
        // The other namespaces it leaves as it would by itself, before it runs.
        let caller = (self.pid, self.task);
        (self.pid, self.task) = (pid, task);
        let apart = self.unshare(made & !(NsKind::Pid.flag() | NsKind::User.flag()));
        // Made for it, and it is in it from the start.
        if has(NsKind::Time) && apart.is_ok() {
            let spaces = self.me().ns.of_child();
            self.me_mut().ns = spaces;
        }
        (self.pid, self.task) = caller;
        let started = apart.and_then(|_| self.host.start_process(pid, image));
        match started {
            Ok(()) => {
                let parent = self.task;
                self.userfault_forked(pid);
                self.sys().perf_cloned(parent, task);
                self.sys().cloned(parent, task);
                let maps = &self.proc().maps;
                if self.tasks.trace.is_traced(task) || maps.is_cut() || maps.is_stale() {
                    self.sys().settle(pid);
                }
                Ok(i64::from(pid.as_u32()))
            }
            Err(errno) => {
                self.discard_child(task, pid);
                Err(errno)
            }
        }
    }

    /// What the flags and the other arguments of [`Cx::fork`] say of the child itself.
    fn birth(&mut self, a: &NuriteoForkArgs<'_>) -> Result<Birth, Errno> {
        let flags = a.flags.cast_unsigned();
        let mut birth = Birth {
            signal: i32::try_from(a.signal).ok().and_then(Signal::new),
            ..Birth::default()
        };
        if low_half(flags) & CLONE_PARENT != 0 {
            // The init of a PID namespace has no siblings: its parent is outside.
            if self.proc().pid_ns.init() == Some(self.pid.as_u32()) {
                return Err(Errno::EINVAL);
            }
            birth.parent = Some(self.proc().parent);
            birth.signal = self.proc().exit_signal;
        }
        if flags & CLONE_INTO_CGROUP != 0 {
            let fd = u32::try_from(a.cgroup).map_err(|_| Errno::EBADF)?;
            let file = self.file_raw(Fd::new(fd))?;
            let (FileKind::Directory(Vnode::Proc(mount, ProcNode::Cgroup(group, CgFile::Dir)))
            | FileKind::Path(Vnode::Proc(mount, ProcNode::Cgroup(group, CgFile::Dir)))) = file.kind
            else {
                return Err(Errno::EBADF);
            };
            if self.tasks.cgroups.get(group).is_none() {
                return Err(Errno::ENODEV);
            }
            let list = Vnode::Proc(mount, ProcNode::Cgroup(group, CgFile::Procs));
            if !self.walker().permits(list, MAY_WRITE) {
                return Err(Errno::EACCES);
            }
            let me = crate::file::Opener {
                cred: self.fs_cred(),
                spaces: self.me().ns.clone(),
                pid_ns: std::rc::Rc::clone(&self.proc().pid_ns),
            };
            self.may_attach(mount, (self.proc().cgroup, group), &me)?;
            if let Some(full) = self.tasks.full_group(group) {
                self.sys().refuse_task(full);
                return Err(Errno::EAGAIN);
            }
            birth.cgroup = Some(group);
        }
        birth.tids = self.numbers_asked(a)?;
        Ok(birth)
    }

    /// The numbers `clone3` asks for with `set_tid`: in the PID namespace of the child first,
    /// then in those above it.
    fn numbers_asked(&self, a: &NuriteoForkArgs<'_>) -> Result<Vec<u32>, Errno> {
        let asked: Vec<u32> = a
            .tids
            .chunks_exact(4)
            .map(|tid| u32::from_le_bytes(tid.try_into().expect("four bytes")))
            .collect();
        let children = &self.proc().pid_ns_children;
        let made = low_half(a.flags.cast_unsigned()) & NsKind::Pid.flag() != 0;
        let mut above = Some(children);
        let most = self.setting(Setting::PidMax);
        for (level, tid) in asked.iter().enumerate() {
            if *tid == 0 || u64::from(*tid) >= most {
                return Err(Errno::EINVAL);
            }
            // The namespace that is made has nothing in it, and its first process is 1. Its
            // owner is who may make it.
            if level == 0 && made {
                if *tid != 1 {
                    return Err(Errno::EINVAL);
                }
                continue;
            }
            let ns = above.ok_or(Errno::EINVAL)?;
            let may = [cap::CHECKPOINT_RESTORE, cap::SYS_ADMIN];
            if !may.iter().any(|cap| self.cred().can_in(&ns.owner, *cap)) {
                return Err(Errno::EPERM);
            }
            if ns.is_boot() {
                if self.tasks.uses(*tid) {
                    return Err(Errno::EEXIST);
                }
            } else if ns.has(*tid) {
                return Err(Errno::EEXIST);
            } else if ns.init().is_none() && *tid != 1 {
                return Err(Errno::EINVAL);
            }
            above = ns.parent.as_ref();
        }
        Ok(asked)
    }

    /// `nuriteo_exec`: the calling process becomes the program at `path`. Its other threads
    /// end, every call it has parked is dropped, and the host swaps its runner for one of the
    /// new image under the same pid. A failure before that leaves the process as it was; a
    /// host that cannot start the new runner ends it with status 126.
    pub(super) fn exec(&mut self, a: NuriteoExecArgs<'_>) -> CallResult {
        let request = a.block;
        if request.setsid
            || request.pgroup.is_some()
            || request.sigmask.is_some()
            || request.sigdefault != 0
            || !request.actions.is_empty()
        {
            return Err(Errno::EINVAL.into());
        }
        let argv = request.argv.iter().map(|arg| arg.to_vec()).collect();
        let envp = request.envp.iter().map(|var| var.to_vec()).collect();
        let loaded = self.load(a.dirfd, a.path.as_bytes(), argv, envp, Unknown::Refuse)?;
        let pid = self.pid;
        let main = TaskId::main(pid);
        let now = self.host.monotonic();
        let caller = self.task;
        self.sys().perf_leads(caller, main);
        // The thread that goes on has the first one's id and is otherwise the caller.
        let me = self.me();
        let (mask, ns) = (me.mask, me.ns.clone());
        let (seccomp, landlock) = (me.seccomp.clone(), me.landlock.clone());
        let (sched, slack) = (me.sched.clone(), me.slack);
        let vectors = me.vectors.of_next();
        if let Some(cred) = self.me_mut().cred.take() {
            self.proc_mut().cred = cred;
        }
        // The process is from here on where the thread is that goes on.
        if let Some(apart) = self.me_mut().apart.take() {
            let process = self.proc_mut();
            process.mnt = apart.mnt;
            let left = std::mem::replace(&mut process.place, apart.place);
            self.sys().leave(left);
        }
        for task in self.proc().tasks.clone() {
            self.sys().drop_calls(task);
            self.sys().forget_rings(task);
            self.sys().leave_apart(task);
            if task != main {
                if task != self.task {
                    self.sys().trace_ended(task, pid, ExitStatus::Exited(0));
                    self.sys().perf_ended(task);
                }
                self.tasks.remove_task(task, now);
            }
        }
        self.sys()
            .execed(caller, main, loaded.image.kind == ImageKind::Elf);
        self.task = main;
        let me = self.me_mut();
        (me.mask, me.ns) = (mask, ns);
        (me.seccomp, me.landlock) = (seccomp, landlock);
        (me.sched, me.slack) = (sched, slack);
        me.vectors = vectors;
        // A new program has nothing attached, nor mapped.
        self.forget_mappings(0, u64::MAX);
        let process = self.proc_mut();
        process.barriers = 0;
        std::mem::take(&mut process.watched).end();
        self.woken.push(WaitKey::Fence);
        if std::mem::take(&mut self.proc_mut().awaited) {
            self.woken.push(WaitKey::Vfork(pid));
        }
        let seconds = self.now().tv_sec;
        for file in self.ipc.detach_all(pid, seconds) {
            self.vfs.release(Vnode::Inode(file));
        }
        self.arena_settle();
        let image = self.become_image(loaded);
        self.sys().perf_execed(main);
        let counted = self.host.instructions(main);
        // The new runner's channel starts with no signal raised; the kernel's settle raises it again.
        let entry = self.tasks.task_mut(main).expect("the main task stays");
        (entry.flagged, entry.raised, entry.asleep) = (false, false, false);
        entry.fence = None;
        entry.cpu.instructions += counted;
        entry.perf_plan = crate::file::perf::Plan::default();
        self.host.stop_process(pid);
        if self.host.start_process(pid, image).is_err() {
            self.sys()
                .exit_with(pid, ExitStatus::Exited(CANNOT_RUN), Started::No);
        } else if self.tasks.trace.is_traced(main) || !self.tasks.perf.is_empty() {
            self.sys().settle(pid);
        }
        Err(Stop::Replaced)
    }

    fn file_action(&mut self, action: FileAction<'_>) -> Result<(), Errno> {
        match action {
            FileAction::Close(fd) => {
                if u64::from(fd.as_u32()) >= self.fd_limit() {
                    return Err(Errno::EBADF);
                }
                let entry = self.proc_mut().fds.remove(fd);
                let _ = entry.map(|entry| self.close_entry(entry));
            }
            FileAction::Dup2 { from, to } if from == to => {
                self.proc().fds.set_cloexec(from, Cloexec::Keep)?;
            }
            FileAction::Dup2 { from, to } => {
                self.dup3(from, to, Cloexec::Keep)?;
            }
            FileAction::Open {
                fd,
                path,
                flags,
                mode,
            } => {
                let opened = self.openat(OpenatArgs {
                    dirfd: DirFd::Cwd,
                    path,
                    flags,
                    mode,
                })?;
                let opened = crate::abi::Fd::from_raw(opened);
                if opened != fd {
                    let moved = self.dup3(opened, fd, Cloexec::Keep);
                    let entry = self.proc_mut().fds.remove(opened)?;
                    self.close_entry(entry);
                    moved?;
                }
            }
            FileAction::Chdir(path) => {
                self.chdir(path.as_bytes())?;
            }
            FileAction::Fchdir(fd) => {
                self.fchdir(fd)?;
            }
        }
        Ok(())
    }

    /// Resolves the executable and follows `#!` lines, as Linux `exec_binprm` does. The ids
    /// gained are those of the file that runs, the interpreter of a script and not the script.
    fn load(
        &mut self,
        mut dirfd: DirFd,
        path: &[u8],
        mut argv: Vec<Vec<u8>>,
        envp: Vec<Vec<u8>>,
        unknown: Unknown,
    ) -> Result<Loaded, Errno> {
        let mut scripts = Vec::new();
        // What the program is told it was called by, which for a descriptor is where its
        // interpreter would find it.
        let called = match dirfd {
            DirFd::Fd(fd) if path.is_empty() => format!("/dev/fd/{}", fd.as_u32()).into_bytes(),
            DirFd::Fd(fd) if !path.starts_with(b"/") => {
                [format!("/dev/fd/{}/", fd.as_u32()).as_bytes(), path].concat()
            }
            _ => path.to_vec(),
        };
        // And does not find where the descriptor closes before it looks.
        let closes = match dirfd {
            DirFd::Fd(fd) if !path.starts_with(b"/") => {
                self.proc().fds.get(fd)?.cloexec == Cloexec::Close
            }
            _ => false,
        };
        // The name is of the path as it was called: a symbolic link's own, and a script's.
        let name = crate::task::comm_of_path(&called);
        let mut path = path.to_vec();
        for depth in 0..=MAX_INTERPRETERS {
            let (node, found_in) = match dirfd {
                DirFd::Fd(_) if path.is_empty() => (self.dirfd_node(dirfd, Require::Any)?, None),
                _ => self.locate_at(dirfd, &path, Follow::Yes)?,
            };
            let walker = self.walker();
            let attr = walker.attr(node);
            if attr.kind != FileType::Regular || attr.perm & 0o111 == 0 {
                return Err(Errno::EACCES);
            }
            if !walker.permits(node, MAY_EXEC) {
                return Err(Errno::EACCES);
            }
            // Who runs a file opens it to read it.
            let asks =
                crate::task::landlock::access::EXECUTE | crate::task::landlock::access::READ_FILE;
            self.landlock(node, found_in, asks)?;
            let mount_flags = self.vfs.mount_entry(attr.mount).flags;
            if mount_flags & crate::abi::statfs::ST_NOEXEC != 0 {
                return Err(Errno::EACCES);
            }
            self.permit_run(node)?;
            // One that is open for writing may change under the program: Linux took this check
            // out in 6.11 and put it back in 6.12.2.
            if let Vnode::Inode(id) = node
                && self.vfs.is_written(id)
            {
                return Err(Errno::ETXTBSY);
            }
            let head = self.head(node)?;
            self.vfs.fuse.settled()?;
            let kind = match classify(&head)? {
                Format::Interpreter { interpreter, arg } => {
                    if depth == MAX_INTERPRETERS {
                        return Err(Errno::ELOOP);
                    }
                    if closes && depth == 0 {
                        return Err(Errno::ENOENT);
                    }
                    let script = if depth == 0 { called.clone() } else { path };
                    let rest = argv.into_iter().skip(1);
                    argv = std::iter::once(interpreter.clone())
                        .chain(arg)
                        .chain(std::iter::once(script))
                        .chain(rest)
                        .collect();
                    path = interpreter;
                    dirfd = DirFd::Cwd;
                    scripts.push(node);
                    continue;
                }
                Format::Wasm => ImageKind::Wasm,
                Format::Elf => {
                    self.check_elf(node, &head)?;
                    ImageKind::Elf
                }
                Format::Other if unknown == Unknown::Refuse => return Err(Errno::ENOEXEC),
                Format::Builtin | Format::Other => ImageKind::Script,
            };
            // The kernel opened each script to read its first line. The program itself is
            // opened by who runs it.
            for script in &scripts {
                for event in [
                    inotify::IN_OPEN | OPEN_EXEC,
                    inotify::IN_ACCESS,
                    inotify::IN_CLOSE_NOWRITE,
                ] {
                    self.vfs.notify_opened(*script, event);
                }
            }
            // Nor are ids gained that the user namespace has no name for.
            let users = &self.cred().user_ns;
            let named = users.show(IdKind::User, attr.uid).is_some()
                && users.show(IdKind::Group, attr.gid).is_some();
            let gained = if mount_flags & crate::abi::statfs::ST_NOSUID != 0 || !named {
                Gained::default()
            } else {
                let group = crate::abi::mode::S_ISGID | 0o010;
                Gained {
                    uid: (attr.perm & crate::abi::mode::S_ISUID != 0).then_some(attr.uid),
                    gid: (attr.perm & group == group).then_some(attr.gid),
                    caps: None,
                }
            };
            let caps = self.cred().caps;
            let given = (mount_flags & crate::abi::statfs::ST_NOSUID == 0)
                .then(|| self.file_caps(node))
                .flatten();
            if given.is_some_and(|given| caps.falls_short(given)) {
                return Err(Errno::EPERM);
            }
            let gained = Gained {
                caps: given,
                ..gained
            };
            // The host finds its own programs by the name. One that was reached through a mount that
            // is taken away again, as a container runtime reaches itself, has the name it has
            // in the mount of its filesystem.
            let walker = self.walker();
            let named = if walker.is_inside(node) {
                node
            } else {
                self.vfs.canon_node(node)
            };
            let image = ProcessImage {
                path: walker.shown_path(named),
                called,
                argv,
                envp,
                kind,
                resume: None,
            };
            return Ok(Loaded {
                image,
                file: node,
                gained,
                name,
                secret: !walker.permits(node, MAY_READ),
            });
        }
        unreachable!("the last depth returns ELOOP")
    }

    /// The capabilities the file gives the caller, where its user namespace is the one they
    /// count in or under it.
    fn file_caps(&self, node: Vnode) -> Option<FileCaps> {
        let Vnode::Inode(id) = node else {
            return None;
        };
        let value = self.vfs.file_caps(id)?;
        let caps = FileCaps::decode(&value)?;
        self.cred().user_ns.has_root(caps.root).then_some(caps)
    }

    /// The first bytes of a regular file.
    /// What Linux `load_elf_binary` refuses of a riscv64 program while the old one can still be
    /// told of it: program headers that are not there, and an interpreter that is none. The
    /// rest the runner finds, as does one of another machine.
    fn check_elf(&mut self, node: Vnode, head: &[u8]) -> Result<(), Errno> {
        const HEADER: usize = 64;
        const PROGRAM_HEADER: usize = 56;
        const EXEC_OR_DYN: std::ops::RangeInclusive<u16> = 2..=3;
        const PT_INTERP: u32 = 3;
        const PATH_MAX: u64 = 4096;
        if !is_riscv64(head) {
            return Ok(());
        }
        let half = |at: usize| u16::from_le_bytes([head[at], head[at + 1]]);
        let (kind, size, count) = (half(16), usize::from(half(54)), usize::from(half(56)));
        let table = PROGRAM_HEADER * count;
        if !EXEC_OR_DYN.contains(&kind) || size != PROGRAM_HEADER || table == 0 || table > 1 << 16 {
            return Err(Errno::ENOEXEC);
        }
        let long = |bytes: &[u8], at: usize| {
            u64::from_le_bytes(bytes[at..at + 8].try_into().expect("eight bytes"))
        };
        let headers = self.part(node, long(head, 32), table)?;
        let Some(named) = headers
            .chunks_exact(PROGRAM_HEADER)
            .find(|header| header[..4] == PT_INTERP.to_le_bytes())
        else {
            return Ok(());
        };
        let length = long(named, 32);
        if !(2..=PATH_MAX).contains(&length) {
            return Err(Errno::ENOEXEC);
        }
        let length = usize::try_from(length).expect("a short path");
        let path = self.part(node, long(named, 8), length)?;
        let Some((0, path)) = path.split_last() else {
            return Err(Errno::ENOEXEC);
        };
        let path = path.split(|byte| *byte == 0).next().unwrap_or(path);
        let (linker, _) = self.locate_at(DirFd::Cwd, path, Follow::Yes)?;
        let walker = self.walker();
        let attr = walker.attr(linker);
        let closed = self.vfs.mount_entry(attr.mount).flags & crate::abi::statfs::ST_NOEXEC != 0;
        if attr.kind != FileType::Regular || closed || !walker.permits(linker, MAY_EXEC) {
            return Err(Errno::EACCES);
        }
        let head = self.head(linker)?;
        if head.len() < HEADER {
            return Err(Errno::EIO);
        }
        if !is_riscv64(&head) {
            return Err(Errno::ELIBBAD);
        }
        Ok(())
    }

    /// The `length` bytes at `offset` of an executable, which is none without them.
    fn part(&mut self, node: Vnode, offset: u64, length: usize) -> Result<Vec<u8>, Errno> {
        let Vnode::Inode(id) = node else {
            return Err(Errno::EACCES);
        };
        let mut bytes = vec![0; length];
        if self.vfs.read(id, offset, &mut bytes)? < length {
            return Err(Errno::ENOEXEC);
        }
        Ok(bytes)
    }

    fn head(&mut self, node: Vnode) -> Result<Vec<u8>, Errno> {
        let Vnode::Inode(id) = node else {
            return Err(Errno::EACCES);
        };
        if self.vfs.inode_attr(id).kind != FileType::Regular {
            return Err(Errno::EACCES);
        }
        let mut head = vec![0; HEAD];
        let n = self.vfs.read(id, 0, &mut head)?;
        head.truncate(n);
        Ok(head)
    }

    /// Drops a child that failed to spawn: no `SIGCHLD`, no zombie.
    pub(super) fn discard_child(&mut self, task: TaskId, pid: Pid) {
        let process = self.tasks.get_mut(pid).expect("the failed child exists");
        // Its parent has the table it was to share.
        drop(process.joins.take());
        let fds = std::mem::take(&mut process.fds);
        let (left, exe) = (process.leave_place(), process.exe.take());
        let maps = std::mem::take(&mut process.maps);
        for file in maps.into_files() {
            self.sys().release(file);
        }
        if let Some(exe) = exe {
            self.vfs.release(exe);
        }
        for (_, entry) in fds.into_entries() {
            self.release(entry);
        }
        for dir in left.into_iter().flatten() {
            self.vfs.release(dir);
        }
        let now = self.host.monotonic();
        self.tasks.remove_task(task, now);
        self.tasks.remove(pid);
    }
}

/// The ids the set-user-ID and set-group-ID bits of an executable give the process that runs
/// it: none on a `nosuid` mount, and no group from a file its group cannot execute.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct Gained {
    uid: Option<u32>,
    gid: Option<u32>,
    /// What its attribute `security.capability` gives.
    caps: Option<FileCaps>,
}

/// What [`Cx::load`] found a process is to run.
struct Loaded {
    image: ProcessImage,
    /// The file of the program.
    file: Vnode,
    gained: Gained,
    /// What the process is called from then on.
    name: Vec<u8>,
    /// Whether who runs it may not read its file.
    secret: bool,
}

/// What `load` does with a file in no format the kernel knows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Unknown {
    /// The host decides: it may have a program for the path, or refuse the spawn.
    Host,
    /// `ENOEXEC`, as `execve` reports it: a shell then runs the file as a script itself.
    Refuse,
}

/// The exit status of a process whose new image could not be started, as shells report it.
const CANNOT_RUN: u8 = 126;

/// Whether `head` is that of an ELF file for the machine the runner has.
fn is_riscv64(head: &[u8]) -> bool {
    const CLASS64: u8 = 2;
    const EM_RISCV: [u8; 2] = 243_u16.to_le_bytes();
    head.len() >= 64
        && head.starts_with(b"\x7fELF")
        && head[4] == CLASS64
        && head[18..20] == EM_RISCV
}

/// Reads the format from the head of an executable, as Linux `binfmt_script` parses `#!`.
fn classify(head: &[u8]) -> Result<Format, Errno> {
    if head.is_empty() {
        return Err(Errno::ENOEXEC);
    }
    if head.starts_with(b"\0asm") {
        return Ok(Format::Wasm);
    }
    if head.starts_with(b"\x7fELF") {
        return Ok(Format::Elf);
    }
    if head == PROGRAM_PLACEHOLDER {
        return Ok(Format::Builtin);
    }
    let Some(line) = head.strip_prefix(b"#!") else {
        return Ok(Format::Other);
    };
    let blank = |byte: &u8| *byte == b' ' || *byte == b'\t';
    let line = match line.iter().position(|byte| *byte == b'\n') {
        Some(end) => &line[..end],
        None => line,
    };
    let start = line
        .iter()
        .position(|byte| !blank(byte))
        .unwrap_or(line.len());
    let line = &line[start..];
    let end = line.iter().position(blank).unwrap_or(line.len());
    let (interpreter, rest) = line.split_at(end);
    if interpreter.is_empty() {
        return Err(Errno::ENOEXEC);
    }
    let rest = &rest[rest
        .iter()
        .position(|byte| !blank(byte))
        .unwrap_or(rest.len())..];
    let trimmed = rest.len() - rest.iter().rev().take_while(|byte| blank(byte)).count();
    let arg = Some(rest[..trimmed].to_vec()).filter(|arg| !arg.is_empty());
    Ok(Format::Interpreter {
        interpreter: interpreter.to_vec(),
        arg,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shebang_lines_split_into_interpreter_and_one_argument() {
        assert_eq!(
            classify(b"#! /usr/bin/env  node --flag \nrest"),
            Ok(Format::Interpreter {
                interpreter: b"/usr/bin/env".to_vec(),
                arg: Some(b"node --flag".to_vec()),
            })
        );
        assert_eq!(
            classify(b"#!/bin/sh"),
            Ok(Format::Interpreter {
                interpreter: b"/bin/sh".to_vec(),
                arg: None,
            })
        );
        assert_eq!(classify(b"#!  \n"), Err(Errno::ENOEXEC));
        assert_eq!(classify(b""), Err(Errno::ENOEXEC));
        assert_eq!(classify(b"\0asm\x01"), Ok(Format::Wasm));
        assert_eq!(classify(b"\x7fELF"), Ok(Format::Elf));
        assert_eq!(classify(b"plain text"), Ok(Format::Other));
        assert_eq!(classify(PROGRAM_PLACEHOLDER), Ok(Format::Builtin));
    }
}
