//! Handlers that operate on the descriptor table or on the node behind a descriptor.

use super::{CallResult, Cx, Stop, SysResult, count};
use crate::abi::{
    Cloexec, CloseRangeFlags, Errno, FcntlCmd, Fd, Flock, LinuxDirent64, Mode, OpenFlags, fcntl,
    inotify, seek,
};
use crate::file::{FdEntry, FileKind, OpenFile};
use crate::task::signal::Signal;
use crate::task::{Pid, TaskId};
use crate::vfs::Owner as Owned;
use crate::vfs::locks::{LockKind, Owner, Span};
use crate::vfs::{InodeId, MAY_EXEC, Vnode, flag};
use crate::wait::WaitKey;
use std::rc::Rc;

/// `F_OWNER_TID`, `F_OWNER_PID` and `F_OWNER_PGRP`.
const OWNER_THREAD: u32 = 0;
const OWNER_PROCESS: u32 = 1;
const OWNER_GROUP: u32 = 2;

/// A constant of `struct flock`'s 16-bit fields.
fn short(value: u32) -> i16 {
    i16::try_from(value).expect("flock constants fit in 16 bits")
}

impl Cx<'_> {
    pub(super) fn close(&mut self, fd: Fd) -> SysResult {
        if let Some(done) = self.close_served(fd) {
            return done;
        }
        let entry = self.proc_mut().fds.remove(fd)?;
        self.close_entry(entry);
        Ok(0)
    }

    /// Closes a descriptor of the calling process: the process's record locks on the file go
    /// with it, whichever descriptor took them.
    pub(super) fn close_entry(&mut self, entry: FdEntry) {
        self.drop_record_locks(&entry.file);
        self.tell_closed(&entry.file);
        self.release(entry);
    }

    pub(super) fn drop_record_locks(&mut self, file: &OpenFile) {
        let node = self.vfs.canon_node(file.kind.vnode());
        if self.vfs.locks.release(node, self.pid) {
            self.woken.push(WaitKey::Lock(node));
        }
    }

    /// `flock`: the description's lock on the whole file.
    pub(super) fn flock(&mut self, fd: Fd, operation: i32) -> CallResult {
        const LOCK_SH: i32 = 1;
        const LOCK_EX: i32 = 2;
        const LOCK_NB: i32 = 4;
        const LOCK_UN: i32 = 8;
        let file = self.file(fd)?;
        let kind = match operation & !LOCK_NB {
            LOCK_SH => Some(LockKind::Read),
            LOCK_EX => Some(LockKind::Write),
            LOCK_UN => None,
            _ => return Err(Errno::EINVAL.into()),
        };
        let node = self.vfs.canon_node(file.kind.vnode());
        let description = Rc::as_ptr(&file).addr();
        if let Some(kind) = kind
            && self.vfs.locks.flock_conflict(node, description, kind)
        {
            if operation & LOCK_NB != 0 {
                return Err(Errno::EAGAIN.into());
            }
            self.pin(fd, &file);
            return Err(Stop::Block(vec![WaitKey::Lock(node)]));
        }
        if self.vfs.locks.flock(node, description, kind) {
            self.woken.push(WaitKey::Lock(node));
        }
        Ok(0)
    }

    /// `fallocate`: room is taken in a file that is in memory, and is not in the stored
    /// filesystem, which writes what is overwritten to another place. Of the modes there are a
    /// hole and, beyond Linux's tmpfs, zeros. Nothing moves the bytes that follow.
    pub(super) fn fallocate(&mut self, fd: Fd, mode: i32, offset: i64, len: i64) -> SysResult {
        const KEEP_SIZE: i32 = 1;
        const PUNCH_HOLE: i32 = 2;
        const ZERO_RANGE: i32 = 0x10;
        let file = self.file(fd)?;
        if offset < 0 || len <= 0 {
            return Err(Errno::EINVAL);
        }
        if !file.access().writable() {
            return Err(Errno::EBADF);
        }
        let id = match &file.kind {
            FileKind::Regular(id) => *id,
            FileKind::PipeRead(..) | FileKind::PipeWrite(_) | FileKind::PipeBoth(_) => {
                return Err(Errno::ESPIPE);
            }
            FileKind::Directory(_) => return Err(Errno::EISDIR),
            _ => return Err(Errno::ENODEV),
        };
        if file.fuse.is_some() {
            return self.allocate_served(&file, id, mode, offset, len);
        }
        let zero = match mode {
            0 | KEEP_SIZE => false,
            ZERO_RANGE => true,
            mode if mode == PUNCH_HOLE | KEEP_SIZE || mode == ZERO_RANGE | KEEP_SIZE => true,
            _ => return Err(Errno::EOPNOTSUPP),
        };
        // An append-only file keeps what it has.
        let against = if zero { flag::APPEND } else { 0 };
        self.vfs
            .require_unflagged(Vnode::Inode(id), flag::IMMUTABLE | against)?;
        let (start, len) = (offset.cast_unsigned(), len.cast_unsigned());
        let end = start.checked_add(len).ok_or(Errno::EFBIG)?;
        if end > super::io::MAX_FILE_BYTES {
            return Err(Errno::EFBIG);
        }
        let now = self.now();
        let (size, keeps_size) = (self.vfs.inode_attr(id).size, mode & KEEP_SIZE != 0);
        if !keeps_size && end > size && end > self.file_size_limit() {
            return Err(self.past_file_size_limit());
        }
        if zero {
            self.vfs.punch(id, start, len, now)?;
        }
        if mode & PUNCH_HOLE == 0 {
            self.vfs.reserve(id, start, len, keeps_size, now)?;
        }
        let changed = crate::storage::SetAttr {
            mtime: Some(crate::vfs::stored_time(now)),
            ..Default::default()
        };
        self.vfs.set_attr(id, changed, now);
        if !keeps_size && end > size {
            self.vfs.truncate(id, end, now)?;
        }
        self.vfs.notify_file(&file, crate::abi::inotify::IN_MODIFY);
        Ok(0)
    }

    /// `fcntl` with `F_GETLK`, `F_SETLK` or `F_SETLKW`, or with the three of `F_OFD_`, whose
    /// lock the open file description owns.
    pub(super) fn fcntl_lock(
        &mut self,
        fd: Fd,
        cmd: i32,
        lock: Flock,
        out: Option<&mut [u8]>,
    ) -> CallResult {
        let pid = self.pid;
        // A retry of a waiting call starts over; so does the record of whom it waits for.
        self.vfs.locks.wait_for(pid, None);
        let cmd = cmd.cast_unsigned();
        let of_description = matches!(
            cmd,
            fcntl::F_OFD_GETLK | fcntl::F_OFD_SETLK | fcntl::F_OFD_SETLKW
        );
        let cmd = match cmd {
            fcntl::F_OFD_GETLK => fcntl::F_GETLK,
            fcntl::F_OFD_SETLK => fcntl::F_SETLK,
            fcntl::F_OFD_SETLKW => fcntl::F_SETLKW,
            other => other,
        };
        if !matches!(cmd, fcntl::F_GETLK | fcntl::F_SETLK | fcntl::F_SETLKW) {
            return Err(Errno::EINVAL.into());
        }
        // Linux wants the field it will answer in to be clear.
        if of_description && lock.l_pid != 0 {
            return Err(Errno::EINVAL.into());
        }
        let file = self.file(fd)?;
        let owner = if of_description {
            Owner::Description(Rc::as_ptr(&file).addr())
        } else {
            Owner::Process(pid)
        };
        let node = self.vfs.canon_node(file.kind.vnode());
        let kind = match u32::try_from(lock.l_type) {
            Ok(fcntl::F_RDLCK) => Some(LockKind::Read),
            Ok(fcntl::F_WRLCK) => Some(LockKind::Write),
            Ok(fcntl::F_UNLCK) => None,
            _ => return Err(Errno::EINVAL.into()),
        };
        let base = match u32::try_from(lock.l_whence) {
            Ok(seek::SEEK_SET) => 0,
            Ok(seek::SEEK_CUR) => i64::try_from(file.offset.get()).expect("offsets fit in i64"),
            Ok(seek::SEEK_END) => {
                self.look_again(file.kind.vnode())?;
                let size = self.walker().attr(file.kind.vnode()).size;
                i64::try_from(size).expect("sizes fit in i64")
            }
            _ => return Err(Errno::EINVAL.into()),
        };
        // A negative length names the bytes before the start; zero, every byte from it on.
        let start = base.checked_add(lock.l_start).ok_or(Errno::EOVERFLOW)?;
        let (start, end) = match lock.l_len {
            0 => (start, None),
            len if len > 0 => (start, Some(start.checked_add(len).ok_or(Errno::EOVERFLOW)?)),
            len => (start.checked_add(len).ok_or(Errno::EINVAL)?, Some(start)),
        };
        let span = Span {
            start: u64::try_from(start).map_err(|_| Errno::EINVAL)?,
            end: end.map_or(Span::OPEN, i64::cast_unsigned),
        };

        if cmd == fcntl::F_GETLK {
            let kind = kind.ok_or(Errno::EINVAL)?;
            let out = out.ok_or(Errno::EFAULT)?;
            let found = match self.vfs.locks.conflict(node, owner, kind, span) {
                None => Flock {
                    l_type: short(fcntl::F_UNLCK),
                    ..lock
                },
                Some(held) => Flock {
                    l_type: match held.kind {
                        LockKind::Read => short(fcntl::F_RDLCK),
                        LockKind::Write => short(fcntl::F_WRLCK),
                    },
                    l_whence: short(seek::SEEK_SET),
                    l_start: held.span.start.cast_signed(),
                    l_len: match held.span.end {
                        Span::OPEN => 0,
                        end => (end - held.span.start).cast_signed(),
                    },
                    l_pid: match held.owner {
                        Owner::Process(holder) => self.pid_out(holder.as_u32()).cast_signed(),
                        Owner::Description(_) => -1,
                    },
                },
            };
            found.encode(out);
            return Ok(0);
        }

        let access = file.flags.get().access();
        match kind {
            Some(LockKind::Read) if !access.readable() => return Err(Errno::EBADF.into()),
            Some(LockKind::Write) if !access.writable() => return Err(Errno::EBADF.into()),
            _ => {}
        }
        if let Some(kind) = kind
            && let Some(held) = self.vfs.locks.conflict(node, owner, kind, span)
        {
            if cmd == fcntl::F_SETLK {
                return Err(Errno::EAGAIN.into());
            }
            // Only a process that waits for a process can be part of a cycle the kernel sees:
            // a description may be shared, and Linux looks for no deadlock among such locks.
            if let (Owner::Process(_), Owner::Process(holder)) = (owner, held.owner) {
                if self.vfs.locks.would_deadlock(pid, holder) {
                    return Err(Errno::EDEADLK.into());
                }
                self.vfs.locks.wait_for(pid, Some(holder));
            }
            self.pin(fd, &file);
            return Err(Stop::Block(vec![WaitKey::Lock(node)]));
        }
        if self.vfs.locks.set(node, owner, kind, span) {
            self.woken.push(WaitKey::Lock(node));
        }
        // Only `F_GETLK` has an answer; the others hand the lock back as it came.
        if let Some(out) = out {
            lock.encode(out);
        }
        Ok(0)
    }

    pub(super) fn close_range(
        &mut self,
        first: u32,
        last: u32,
        flags: CloseRangeFlags,
    ) -> SysResult {
        if first > last {
            return Err(Errno::EINVAL);
        }
        // The threads of a process have one table whatever they ask for.
        if flags.unshare {
            self.own_files();
        }
        if flags.mark {
            self.proc().fds.set_cloexec_range(first, last);
            return Ok(0);
        }
        for entry in self.proc().fds.remove_range(first, last) {
            self.close_entry(entry);
        }
        Ok(0)
    }

    pub(super) fn fstat(&mut self, fd: Fd, out: &mut [u8]) -> SysResult {
        let node = self.file_raw(fd)?.kind.vnode();
        self.look_at(node, false)?;
        self.stat_node(node).encode(out);
        Ok(0)
    }

    pub(super) fn getdents64(&mut self, fd: Fd, out: &mut [u8]) -> SysResult {
        let file = self.file(fd)?;
        let FileKind::Directory(dir) = file.kind else {
            return Err(Errno::ENOTDIR);
        };
        if let Some(handle) = &file.fuse {
            return self.served_entries(&file, handle, dir, out);
        }
        let walker = self.walker();
        let ended = match dir {
            Vnode::Proc(_, node) => node
                .process()
                .is_some_and(|pid| self.tasks.get(pid).is_none()),
            _ => walker.attr(dir).nlink == 0,
        };
        if ended {
            return Err(Errno::ENOENT);
        }
        let entries = walker.list(dir);
        let start = usize::try_from(file.offset.get()).unwrap_or(usize::MAX);
        let mut written = 0;
        let mut position = start;
        for entry in entries.iter().skip(start) {
            let name = &entry.name;
            let reclen = (LinuxDirent64::SIZE + name.len() + 1).next_multiple_of(8);
            let Some(record) = out.get_mut(written..written + reclen) else {
                break;
            };
            position += 1;
            LinuxDirent64 {
                d_ino: entry.ino,
                d_off: position as i64,
                d_reclen: u16::try_from(reclen).expect("names are at most NAME_MAX bytes"),
                d_type: entry.kind.dirent(),
            }
            .encode(record);
            record[LinuxDirent64::SIZE..LinuxDirent64::SIZE + name.len()].copy_from_slice(name);
            record[LinuxDirent64::SIZE + name.len()..].fill(0);
            written += reclen;
        }
        if written == 0 && position < entries.len() {
            return Err(Errno::EINVAL);
        }
        self.vfs.notify_file(&file, inotify::IN_ACCESS);
        if let Vnode::Inode(id) = dir {
            self.accessed(&file, id);
        }
        file.offset.set(position as u64);
        Ok(count(written))
    }

    pub(super) fn ftruncate(&mut self, fd: Fd, length: i64) -> SysResult {
        let length = u64::try_from(length).map_err(|_| Errno::EINVAL)?;
        let file = self.file(fd)?;
        let FileKind::Regular(id) = file.kind else {
            return Err(Errno::EINVAL);
        };
        if !file.access().writable() {
            return Err(Errno::EINVAL);
        }
        if file.no_truncate.get() {
            return Err(Errno::EACCES);
        }
        self.cut(id, length)
    }

    /// Gives the file `id` the size `length`, for a caller who may.
    pub(super) fn cut(&mut self, id: InodeId, length: u64) -> SysResult {
        self.vfs
            .require_unflagged(Vnode::Inode(id), flag::IMMUTABLE | flag::APPEND)?;
        if length > self.vfs.inode_attr(id).size && length > self.file_size_limit() {
            return Err(self.past_file_size_limit());
        }
        if length > super::io::MAX_FILE_BYTES {
            return Err(Errno::EFBIG);
        }
        self.resize(id, length)?;
        self.drop_file_privilege(id);
        self.vfs.fuse.settled()?;
        self.vfs
            .notify_path(Vnode::Inode(id), crate::abi::inotify::IN_MODIFY);
        Ok(0)
    }

    pub(super) fn fchdir(&mut self, fd: Fd) -> SysResult {
        let node = self.file_raw(fd)?.kind.vnode();
        let walker = self.walker();
        if !walker.attr(node).is_dir() {
            return Err(Errno::ENOTDIR);
        }
        if !walker.permits(node, MAY_EXEC) {
            return Err(Errno::EACCES);
        }
        self.ask_access(node, MAY_EXEC)?;
        self.set_cwd(node);
        Ok(0)
    }

    pub(super) fn fchmod(&mut self, fd: Fd, mode: Mode) -> SysResult {
        let node = self.file(fd)?.kind.vnode();
        self.chmod_node(node, mode)
    }

    pub(super) fn fchown(&mut self, fd: Fd, owner: Option<u32>, group: Option<u32>) -> SysResult {
        let node = self.file(fd)?.kind.vnode();
        self.chown_node(node, owner, group)
    }

    pub(super) fn fstatfs(&mut self, fd: Fd, out: &mut [u8]) -> SysResult {
        let node = self.file_raw(fd)?.kind.vnode();
        self.statfs_node(node).encode(out);
        Ok(0)
    }

    pub(super) fn dup(&mut self, fd: Fd) -> SysResult {
        self.dup_from(fd, None, Cloexec::Keep)
    }

    fn dup_from(&mut self, fd: Fd, min: Option<u32>, cloexec: Cloexec) -> SysResult {
        let file = self.file_raw(fd)?;
        let limit = self.fd_limit();
        // What `F_DUPFD` says of a lowest one past the limit; `dup` has none and is `EMFILE`.
        if min.is_some_and(|min| u64::from(min) >= limit) {
            return Err(Errno::EINVAL);
        }
        let new = self.proc_mut().fds.insert_lowest(
            FdEntry { file, cloexec },
            min.unwrap_or(0),
            limit,
        )?;
        Ok(i64::from(new.as_u32()))
    }

    pub(super) fn dup3(&mut self, old: Fd, new: Fd, cloexec: Cloexec) -> SysResult {
        if old == new {
            return Err(Errno::EINVAL);
        }
        let file = self.file_raw(old)?;
        let limit = self.fd_limit();
        if let Some(replaced) =
            self.proc_mut()
                .fds
                .insert_at(new, FdEntry { file, cloexec }, limit)?
        {
            self.close_entry(replaced);
        }
        Ok(i64::from(new.as_u32()))
    }

    /// Whom the signals of `file` go to.
    pub(super) fn owner(&self, file: &Rc<OpenFile>) -> Option<&Owned> {
        let of = Rc::as_ptr(file);
        self.vfs
            .owners
            .iter()
            .find(|owner| owner.file.as_ptr() == of)
    }

    fn owner_mut(&mut self, file: &Rc<OpenFile>) -> Option<&mut Owned> {
        let of = Rc::as_ptr(file);
        let owners = &mut self.vfs.owners;
        owners.iter_mut().find(|owner| owner.file.as_ptr() == of)
    }

    /// The seals of a memfd, or of any other file in memory, which is not to be sealed.
    fn seals_of(&self, node: Vnode) -> Option<u32> {
        const IN_MEMORY: crate::vfs::Fs = crate::vfs::Fs::Memfs(crate::vfs::Backing::Memory);
        let file = self.vfs.canon_node(node).inode()?;
        let held = self.vfs.seals.get(&file).copied();
        let plain = || {
            self.vfs.mount_entry(self.vfs.mount_of(node)).fs == IN_MEMORY
                && self.vfs.inode_attr(file).kind == crate::vfs::FileType::Regular
        };
        held.or_else(|| plain().then_some(fcntl::F_SEAL_SEAL))
    }

    pub(super) fn set_owner(&mut self, fd: Fd, file: &Rc<OpenFile>, to: i32, thread: bool) {
        let (uid, euid) = (self.cred().ruid, self.cred().uid);
        if let Some(owner) = self.owner_mut(file) {
            (owner.to, owner.thread) = (to, thread);
            (owner.uid, owner.euid) = (uid, euid);
            return;
        }
        self.vfs
            .owners
            .retain(|owner| owner.file.strong_count() > 0);
        self.vfs.owners.push(Owned {
            file: Rc::downgrade(file),
            to,
            thread,
            signal: 0,
            fd: i32::try_from(fd.as_u32()).unwrap_or(-1),
            uid,
            euid,
        });
    }

    /// `F_SETOWN` and its like: a process, or a process group when negative, by the caller's
    /// numbers, gets the signals of `file`; 0 is nobody.
    pub(super) fn own(&mut self, fd: Fd, file: &Rc<OpenFile>, to: i32) -> Result<(), Errno> {
        if to == i32::MIN {
            return Err(Errno::EINVAL);
        }
        let to = self.pid_in_signed(to);
        let id = Pid::new(to.unsigned_abs());
        let there = match to {
            0 => true,
            to if to < 0 => !self.tasks.group(id).is_empty(),
            _ => self.tasks.get(id).is_some(),
        };
        if !there {
            return Err(Errno::ESRCH);
        }
        self.set_owner(fd, file, to, false);
        Ok(())
    }

    /// Whom [`Cx::own`] gave the signals of `file` to.
    pub(super) fn owned_by(&self, file: &Rc<OpenFile>) -> i32 {
        let to = self.owner(file).map_or(0, |owner| owner.to);
        let seen = self.pid_out(to.unsigned_abs()).cast_signed();
        if to < 0 { -seen } else { seen }
    }

    /// `O_ASYNC` was set through `fd`, which is the one its signals name until it is cleared.
    pub(super) fn signals_with(&mut self, fd: Fd, file: &Rc<OpenFile>) {
        if let Some(owner) = self.owner_mut(file) {
            owner.fd = i32::try_from(fd.as_u32()).unwrap_or(-1);
        }
    }

    pub(super) fn fcntl(&mut self, fd: Fd, cmd: FcntlCmd) -> SysResult {
        let raw = self.file_raw(fd)?;
        // Linux `check_fcntl_cmd`: what a descriptor of a place alone is good for.
        let of_places = matches!(
            cmd,
            FcntlCmd::DupFd { .. }
                | FcntlCmd::GetFd
                | FcntlCmd::SetFd(_)
                | FcntlCmd::GetFl
                | FcntlCmd::CreatedQuery
        );
        if matches!(raw.kind, FileKind::Path(_)) && !of_places {
            return Err(Errno::EBADF);
        }
        match cmd {
            FcntlCmd::DupFd { min, cloexec } => self.dup_from(fd, Some(min), cloexec),
            FcntlCmd::GetFd => Ok(match self.proc().fds.get(fd)?.cloexec {
                Cloexec::Close => i64::from(fcntl::FD_CLOEXEC),
                Cloexec::Keep => 0,
            }),
            FcntlCmd::SetFd(cloexec) => {
                self.proc().fds.set_cloexec(fd, cloexec)?;
                Ok(0)
            }
            FcntlCmd::GetFl => Ok(i64::from(raw.flags.get().bits())),
            FcntlCmd::GetPipeSz => self.pipe_size(&raw, None),
            FcntlCmd::SetOwn(to) => {
                self.own(fd, &raw, to)?;
                Ok(0)
            }
            FcntlCmd::GetOwn => Ok(i64::from(self.owned_by(&raw))),
            FcntlCmd::SetOwnEx { kind, id } => {
                if kind > OWNER_GROUP {
                    return Err(Errno::EINVAL);
                }
                if id < 0 {
                    return Err(Errno::ESRCH);
                }
                let to = self.pid_in(id.cast_unsigned());
                let there = match kind {
                    _ if to == 0 => true,
                    OWNER_THREAD => self.tasks.task(TaskId::from_raw(to)).is_some(),
                    OWNER_GROUP => !self.tasks.group(Pid::new(to)).is_empty(),
                    _ => self.tasks.get(Pid::new(to)).is_some(),
                };
                if !there {
                    return Err(Errno::ESRCH);
                }
                let to = to.cast_signed();
                let to = if kind == OWNER_GROUP { -to } else { to };
                self.set_owner(fd, &raw, to, kind == OWNER_THREAD);
                Ok(0)
            }
            FcntlCmd::GetOwnEx => {
                let (to, thread) = self
                    .owner(&raw)
                    .map_or((0, false), |owner| (owner.to, owner.thread));
                let kind = match to {
                    // As Linux has it of a file with no owner.
                    0 => OWNER_THREAD,
                    _ if thread => OWNER_THREAD,
                    to if to < 0 => OWNER_GROUP,
                    _ => OWNER_PROCESS,
                };
                Ok(i64::from(kind) << 32 | i64::from(self.pid_out(to.unsigned_abs())))
            }
            FcntlCmd::SetSig(signal) => {
                if signal != 0 {
                    Signal::new(signal).ok_or(Errno::EINVAL)?;
                }
                let held = self.owner(&raw).map(|owner| (owner.to, owner.thread));
                let (to, thread) = held.unwrap_or((0, false));
                if held.is_none() {
                    self.set_owner(fd, &raw, to, thread);
                }
                if let Some(owner) = self.owner_mut(&raw) {
                    owner.signal = signal;
                }
                Ok(0)
            }
            FcntlCmd::GetSig => Ok(i64::from(self.owner(&raw).map_or(0, |owner| owner.signal))),
            FcntlCmd::SetLease(kind) => self.set_lease(fd, &raw, kind),
            FcntlCmd::GetLease => Ok(self.get_lease(&raw)),
            FcntlCmd::CreatedQuery => Ok(i64::from(raw.created.get())),
            FcntlCmd::SetPipeSz(size) => self.pipe_size(&raw, Some(size)),
            FcntlCmd::GetSeals => {
                let node = raw.kind.vnode();
                self.seals_of(node).map(i64::from).ok_or(Errno::EINVAL)
            }
            FcntlCmd::AddSeals(add) => {
                const KNOWN: u32 = fcntl::F_SEAL_SEAL
                    | fcntl::F_SEAL_SHRINK
                    | fcntl::F_SEAL_GROW
                    | fcntl::F_SEAL_WRITE
                    | fcntl::F_SEAL_FUTURE_WRITE
                    | fcntl::F_SEAL_EXEC;
                let file = self
                    .vfs
                    .canon_node(raw.kind.vnode())
                    .inode()
                    .ok_or(Errno::EINVAL)?;
                let held = self.seals_of(raw.kind.vnode()).ok_or(Errno::EINVAL)?;
                if add & !KNOWN != 0 {
                    return Err(Errno::EINVAL);
                }
                if !raw.access().writable() || held & fcntl::F_SEAL_SEAL != 0 {
                    return Err(Errno::EPERM);
                }
                // One that cannot be executed any more is not to be written either.
                let executable = self.vfs.inode_attr(file).perm & 0o111 != 0;
                let implied = if add & fcntl::F_SEAL_EXEC != 0 && executable {
                    fcntl::F_SEAL_SHRINK
                        | fcntl::F_SEAL_GROW
                        | fcntl::F_SEAL_WRITE
                        | fcntl::F_SEAL_FUTURE_WRITE
                } else {
                    0
                };
                let add = add | implied;
                if add & !held & fcntl::F_SEAL_WRITE != 0 && self.is_mapped_to_write(file) {
                    return Err(Errno::EBUSY);
                }
                self.vfs.seals.insert(file, held | add);
                Ok(0)
            }
            FcntlCmd::SetFl(requested) => {
                let current = raw.flags.get().bits();
                let appends = crate::abi::open::O_APPEND;
                if current & !requested & appends != 0 {
                    self.vfs.require_unflagged(raw.kind.vnode(), flag::APPEND)?;
                }
                let adding_noatime = requested & !current & crate::abi::open::O_NOATIME != 0;
                let adding_direct = requested & !current & crate::abi::open::O_DIRECT != 0;
                if adding_direct
                    && !matches!(
                        raw.kind,
                        FileKind::Regular(_)
                            | FileKind::PipeRead(..)
                            | FileKind::PipeWrite(_)
                            | FileKind::PipeBoth(_)
                    )
                {
                    return Err(Errno::EINVAL);
                }
                if adding_noatime
                    && !self
                        .fs_cred()
                        .owns(self.walker().attr(raw.kind.vnode()).uid)
                {
                    return Err(Errno::EPERM);
                }
                if requested & !current & crate::abi::open::O_ASYNC != 0 {
                    self.signals_with(fd, &raw);
                }
                let kept = current & !OpenFlags::SETFL_MASK;
                raw.flags.set(OpenFlags::from_bits(
                    kept | (requested & OpenFlags::SETFL_MASK),
                ));
                raw.told_flags();
                Ok(0)
            }
        }
    }
}
