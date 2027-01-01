//! `nuriteo_spawn`: `posix_spawn` semantics in one call, and the executable formats it loads.

use super::{CallResult, Cx, Stop, SysResult};
use crate::abi::{
    Cloexec, DirFd, Errno, FileAction, NuriteoExecArgs, NuriteoSpawnArgs, OpenatArgs, PathArg,
    SpawnRequest, rlimit,
};
use crate::file::FdTable;
use crate::kernel::PROGRAM_PLACEHOLDER;
use crate::task::caps::cap;
use crate::task::control::Started;
use crate::task::signal::{Action, SigSet};
use crate::task::{Child, ExitStatus, ImageKind, Pid, ProcessImage, TaskId};
use crate::vfs::{FileType, Follow, MAY_EXEC, NsKind, Vnode};

/// Bytes of an executable the kernel reads to classify it, as Linux `BINPRM_BUF_SIZE`.
const HEAD: usize = 256;
/// Interpreters a `#!` chain may go through before `ELOOP`.
const MAX_INTERPRETERS: usize = 4;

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

impl Cx<'_> {
    /// `RLIMIT_NPROC`: a user whose threads already number the soft limit starts no process;
    /// root does. Linux counts the threads of the real user, as here.
    fn may_start_a_process(&self) -> Result<(), Errno> {
        // A PID namespace whose init ended takes no process, which Linux says so.
        if self.proc().pid_ns_children.ended() {
            return Err(Errno::ENOMEM);
        }
        // The control group's limit holds root back too.
        if !self.me().sched.may_start()
            || !self.tasks.cgroup_has_room(self.pid)
            || !self.tasks.has_room()
        {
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
        let (cwd, root) = (parent.cwd, parent.root);
        let child = Child {
            image: ProcessImage::default(),
            ns: self.me().ns.of_child(),
            fds: parent.fds.clone(),
            actions: parent.actions.clone(),
            mask: self.me().mask,
            start: self.host.monotonic(),
            cred: None,
            seccomp: self.me().seccomp.clone(),
            landlock: self.me().landlock.clone(),
            sched: self.me().sched.inherited(),
            slack: self.me().slack.inherited(),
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
            Ok(()) => Ok(i64::from(pid.as_u32())),
            Err(errno) => {
                self.discard_child(task, pid);
                Err(errno)
            }
        }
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
        let (image, gained, name) = self.load(dirfd, path.as_bytes(), argv, envp, Unknown::Host)?;
        self.become_image(&image, gained, name);
        Ok(image)
    }

    /// The part of an exec that changes the process: `O_CLOEXEC` descriptors close, caught
    /// signals go back to their defaults, and `image` is what it runs.
    ///
    /// The file's set-user-ID and set-group-ID bits change who it runs as, as Linux
    /// `bprm_fill_uid` has it: the effective ids become the file's, unless the process asked
    /// for no new privileges. The saved and the file system ids follow the effective ones.
    fn become_image(&mut self, image: &ProcessImage, gained: Gained, name: Vec<u8>) {
        let fds = std::mem::take(&mut self.proc_mut().fds);
        let (kept, closed): (Vec<_>, Vec<_>) = fds
            .into_entries()
            .into_iter()
            .partition(|(_, entry)| entry.cloexec == Cloexec::Keep);
        let mut table = FdTable::default();
        for (fd, entry) in kept {
            table.insert_at(fd, entry, u64::MAX).expect("no limit");
        }
        for (_, entry) in closed {
            self.release(entry);
        }
        // Nor does it gain anything when a user who could not do as much looks into it.
        let watched = {
            let pid = self.pid;
            self.sys().traced_by_a_user(pid)
        };
        let process = self.proc_mut();
        process.fds = table;
        process.actions = process.actions.exec();
        process.timers.exec();
        if !process.cred.caps.no_new_privs && !watched {
            process.cred.uid = gained.uid.unwrap_or(process.cred.uid);
            process.cred.gid = gained.gid.unwrap_or(process.cred.gid);
        }
        (process.cred.suid, process.cred.sgid) = (process.cred.uid, process.cred.gid);
        process.cred.caps =
            process
                .cred
                .caps
                .after_exec(process.cred.root(), process.cred.ruid, process.cred.uid);
        // A program that runs as someone other than who started it is not for that user to
        // look into: Linux `suid_dumpable` 0.
        process.dumpable =
            (process.cred.uid, process.cred.gid) == (process.cred.ruid, process.cred.rgid);
        process.aio.clear();
        (process.cred.fsuid, process.cred.fsgid) = (process.cred.uid, process.cred.gid);
        process.image = image.clone();
        // The stack the vector was on is gone; the new image's runner tells of its own.
        process.auxv = std::rc::Rc::from([]);
        process.memory = None;
        process.locked = 0;
        process.name = Some(name);
        // The thread that goes on is named anew, as Linux `begin_new_exec` names it.
        let main = crate::task::TaskId::main(self.pid);
        if let Some(task) = self.tasks.task_mut(main) {
            task.comm = None;
        }
    }

    /// `nuriteo_fork`: a child that is a copy of the caller, whose runner gets `token` to
    /// find the program state its parent's runner left for it. The namespaces `flags` names are
    /// the child's own.
    pub(super) fn fork(&mut self, token: u32, flags: u32) -> SysResult {
        self.may_start_a_process()?;
        let made = flags & super::ns::namespaces();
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
        let parent = self.proc();
        let (cwd, root) = (parent.cwd, parent.root);
        let image = ProcessImage {
            resume: Some(token),
            ..parent.image.clone()
        };
        let child = Child {
            image: image.clone(),
            ns: self.me().ns.of_child(),
            fds: parent.fds.clone(),
            actions: parent.actions.clone(),
            mask: self.me().mask,
            start: self.host.monotonic(),
            cred: Some(cred.clone()),
            seccomp: self.me().seccomp.clone(),
            landlock: self.me().landlock.clone(),
            sched: self.me().sched.inherited(),
            slack: self.me().slack.inherited(),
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
        self.vfs.acquire(cwd);
        self.vfs.acquire(root);
        let pid = Pid::new(task.as_u32());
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
                self.sys().cloned(parent, task);
                if self.tasks.trace.is_traced(task) {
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
        let (image, gained, name) =
            self.load(a.dirfd, a.path.as_bytes(), argv, envp, Unknown::Refuse)?;
        let pid = self.pid;
        let main = TaskId::main(pid);
        let now = self.host.monotonic();
        for task in self.proc().tasks.clone() {
            for parked in self.waits.cancel_task(task) {
                for (_, pinned) in parked.state.pins {
                    self.sys().release(pinned);
                }
            }
            if task != main {
                if task != self.task {
                    self.sys().trace_ended(task, pid, ExitStatus::Exited(0));
                }
                self.tasks.remove_task(task, now);
            }
        }
        let caller = self.task;
        self.sys()
            .execed(caller, main, image.kind == ImageKind::Elf);
        // A new program has nothing attached.
        let seconds = self.now().tv_sec;
        for file in self.ipc.detach_all(pid, seconds) {
            self.vfs.release(Vnode::Inode(file));
        }
        self.arena_settle();
        self.become_image(&image, gained, name);
        // The new runner's channel starts with no signal raised; the kernel's settle raises it again.
        self.tasks
            .task_mut(main)
            .expect("the main task stays")
            .flagged = false;
        self.host.stop_process(pid);
        if self.host.start_process(pid, image).is_err() {
            self.sys()
                .exit_with(pid, ExitStatus::Exited(CANNOT_RUN), Started::No);
        } else if self.tasks.trace.is_traced(main) {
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
                let _ = self.close(fd);
            }
            FileAction::Dup2 { from, to } if from == to => {
                self.proc_mut().fds.get_mut(from)?.cloexec = Cloexec::Keep;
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
                    self.close(opened)?;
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
    ) -> Result<(ProcessImage, Gained, Vec<u8>), Errno> {
        // The name is of the path as it was called: a symbolic link's own, and a script's.
        let name = crate::task::comm_of_path(path);
        let mut path = path.to_vec();
        for depth in 0..=MAX_INTERPRETERS {
            let (node, found_in) = self.locate_at(dirfd, &path, Follow::Yes)?;
            let walker = self.walker();
            let attr = walker.attr(node);
            if attr.kind != FileType::Regular || attr.perm & 0o111 == 0 {
                return Err(Errno::EACCES);
            }
            if !walker.permits(node, MAY_EXEC) {
                return Err(Errno::EACCES);
            }
            self.landlock(node, found_in, crate::task::landlock::access::EXECUTE)?;
            let mount_flags = self.vfs.mount_entry(attr.mount).flags;
            if mount_flags & crate::abi::statfs::ST_NOEXEC != 0 {
                return Err(Errno::EACCES);
            }
            let head = self.head(node)?;
            let kind = match classify(&head)? {
                Format::Interpreter { interpreter, arg } => {
                    if depth == MAX_INTERPRETERS {
                        return Err(Errno::ELOOP);
                    }
                    let rest = argv.into_iter().skip(1);
                    argv = std::iter::once(interpreter.clone())
                        .chain(arg)
                        .chain(std::iter::once(path))
                        .chain(rest)
                        .collect();
                    path = interpreter;
                    dirfd = DirFd::Cwd;
                    continue;
                }
                Format::Wasm => ImageKind::Wasm,
                Format::Elf => ImageKind::Elf,
                Format::Other if unknown == Unknown::Refuse => return Err(Errno::ENOEXEC),
                Format::Builtin | Format::Other => ImageKind::Script,
            };
            let gained = if mount_flags & crate::abi::statfs::ST_NOSUID != 0 {
                Gained::default()
            } else {
                let group = crate::abi::mode::S_ISGID | 0o010;
                Gained {
                    uid: (attr.perm & crate::abi::mode::S_ISUID != 0).then_some(attr.uid),
                    gid: (attr.perm & group == group).then_some(attr.gid),
                }
            };
            let image = ProcessImage {
                path: self.walker().path_of(node)?,
                argv,
                envp,
                kind,
                resume: None,
            };
            return Ok((image, gained, name));
        }
        unreachable!("the last depth returns ELOOP")
    }

    /// The first bytes of a regular file.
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
    fn discard_child(&mut self, task: TaskId, pid: Pid) {
        let process = self.tasks.get_mut(pid).expect("the failed child exists");
        let fds = std::mem::take(&mut process.fds);
        let (cwd, root) = (process.cwd, process.root);
        for (_, entry) in fds.into_entries() {
            self.release(entry);
        }
        self.vfs.release(cwd);
        self.vfs.release(root);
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
