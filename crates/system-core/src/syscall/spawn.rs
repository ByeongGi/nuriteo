//! `nuriteo_spawn`: `posix_spawn` semantics in one call, and the executable formats it loads.

use super::{Cx, SysResult};
use crate::abi::{
    Cloexec, DirFd, Errno, FileAction, NuriteoSpawnArgs, OpenatArgs, PathArg, SpawnRequest,
};
use crate::file::FdTable;
use crate::task::signal::{Action, SigSet};
use crate::task::{Child, ImageKind, Pid, ProcessImage, TaskId};
use crate::vfs::{FileType, Follow, MAY_EXEC, Vnode};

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
    /// No format the kernel knows: the host runs it by path or refuses with `ENOEXEC`.
    Other,
}

impl Cx<'_> {
    /// Creates a child as `posix_spawn` does: signal defaults, session, process group, file
    /// actions, and mask in glibc's order, then the exec of `path`, which closes `O_CLOEXEC`
    /// descriptors and resets caught signals. A failure leaves no child behind.
    pub(super) fn spawn(&mut self, a: NuriteoSpawnArgs<'_>) -> SysResult {
        let parent = self.proc();
        let cwd = parent.cwd;
        let child = Child {
            image: ProcessImage::default(),
            fds: parent.fds.clone(),
            actions: parent.actions.clone(),
            mask: self.me().mask,
            start: self.host.monotonic(),
        };
        let task = self.tasks.spawn(self.pid, child);
        self.vfs.acquire(cwd);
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
        let image = self.load(dirfd, path.as_bytes(), argv, envp)?;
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
        let process = self.proc_mut();
        process.fds = table;
        process.actions = process.actions.exec();
        process.image = image.clone();
        Ok(image)
    }

    fn file_action(&mut self, action: FileAction<'_>) -> Result<(), Errno> {
        match action {
            FileAction::Close(fd) => {
                if u64::from(fd.as_u32()) >= self.proc().limits.nofile() {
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

    /// Resolves the executable and follows `#!` lines, as Linux `exec_binprm` does.
    fn load(
        &mut self,
        mut dirfd: DirFd,
        path: &[u8],
        mut argv: Vec<Vec<u8>>,
        envp: Vec<Vec<u8>>,
    ) -> Result<ProcessImage, Errno> {
        let mut path = path.to_vec();
        for depth in 0..=MAX_INTERPRETERS {
            let node = self.resolve_at(dirfd, &path, Follow::Yes)?;
            let walker = self.walker();
            let attr = walker.attr(node);
            if attr.kind != FileType::Regular || attr.perm & 0o111 == 0 {
                return Err(Errno::EACCES);
            }
            if !walker.permits(node, MAY_EXEC) {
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
                Format::Other => ImageKind::Script,
            };
            return Ok(ProcessImage {
                path: self.walker().path_of(node)?,
                argv,
                envp,
                kind,
            });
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
        let cwd = process.cwd;
        for (_, entry) in fds.into_entries() {
            self.release(entry);
        }
        self.vfs.release(cwd);
        let now = self.host.monotonic();
        self.tasks.remove_task(task, now);
        self.tasks.remove(pid);
    }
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
    }
}
