//! Data transfer on open files: the read and write families, `lseek`, `ioctl`, and `fsync`.

use std::rc::Rc;

use super::tundev::Netdevice;
use super::{CallResult, Cx, SysResult, count};
use system_storage::Seek;

use crate::abi::{
    CachestatArgs, Cloexec, Errno, Fd, IoctlRequest, OpenFlags, Whence, inotify, open,
};
use crate::file::{Device, FileKind, OpenFile};
use crate::task::ns::NsFile;
use crate::vfs::{Backing, Change, FileType, Fs, Vnode};

/// Largest chunk the host fills per `random` call; browsers cap `getRandomValues` at 64 KiB.
pub(super) const RANDOM_CHUNK: usize = 65_536;

/// The largest regular file, as a filesystem's `s_maxbytes`: no position is past it, `ftruncate`
/// to more fails and a write stops there, with `EFBIG`. It is the last whole block below 2^53,
/// up to which the hosts, whose numbers are doubles, tell every size and offset exactly.
pub(super) const MAX_FILE_BYTES: u64 = (1 << 53) - 4096;

/// Refuses an offset from which `length` bytes go past what an offset can be.
fn require_range(offset: u64, length: usize) -> Result<(), Errno> {
    let end = offset.checked_add(length as u64);
    match end.map(i64::try_from) {
        Some(Ok(_)) => Ok(()),
        _ => Err(Errno::EINVAL),
    }
}

/// Copies the bytes of a file that is `data` from `offset` on, and returns how many.
fn copy_from(data: &[u8], buf: &mut [u8], offset: u64) -> usize {
    let start = usize::try_from(offset)
        .unwrap_or(usize::MAX)
        .min(data.len());
    let n = buf.len().min(data.len() - start);
    buf[..n].copy_from_slice(&data[start..start + n]);
    n
}

/// The number of a user or a group, in the low half of an argument.
fn id_of(arg: i64) -> u32 {
    u32::try_from(arg & i64::from(u32::MAX)).expect("32 bits")
}

impl Cx<'_> {
    /// `read`, `readv`, `pread64`, and `preadv`: `offset` of `None` uses and advances the file
    /// offset.
    pub(super) fn readv(
        &mut self,
        fd: Fd,
        bufs: &mut [&mut [u8]],
        offset: Option<i64>,
    ) -> SysResult {
        let offset = offset
            .map(|offset| u64::try_from(offset).map_err(|_| Errno::EINVAL))
            .transpose()?;
        let file = self.file(fd)?;
        if offset.is_some() && !file.seekable() {
            return Err(Errno::ESPIPE);
        }
        if !file.access().readable() {
            return Err(Errno::EBADF);
        }
        if matches!(file.kind, FileKind::Epoll(_)) {
            return Err(Errno::EINVAL);
        }
        let start = offset.unwrap_or_else(|| file.offset.get());
        require_range(start, bufs.iter().map(|buf| buf.len()).sum())?;
        if file.fuse.is_some()
            && let FileKind::Regular(id) = file.kind
        {
            return self.read_served(&file, id, bufs, offset);
        }
        let mut total = 0;
        for buf in bufs.iter_mut() {
            let n = match self.read_at(&file, buf, start + total as u64) {
                Ok(n) => n,
                Err(errno) if total == 0 => return Err(errno),
                Err(_) => break,
            };
            total += n;
            if n < buf.len() {
                break;
            }
        }
        if offset.is_none() && advances(&file) {
            file.offset.set(start + total as u64);
        }
        if total > 0 {
            self.vfs.notify_file(&file, inotify::IN_ACCESS);
        }
        // At its end too, where nothing is read.
        if let FileKind::Regular(id) = file.kind {
            self.accessed(&file, id);
        }
        Ok(count(total))
    }

    /// Notes that `id` was read through `file`, unless that was opened not to.
    pub(super) fn accessed(&mut self, file: &OpenFile, id: crate::vfs::InodeId) {
        if !file.flags.get().has(crate::abi::open::O_NOATIME) {
            let now = self.now();
            self.vfs.accessed(id, now);
        }
    }

    fn read_at(&mut self, file: &OpenFile, buf: &mut [u8], offset: u64) -> Result<usize, Errno> {
        match &file.kind {
            FileKind::Regular(id) => self.vfs.read(*id, offset, buf),
            // Nothing tells of a process that is no more.
            FileKind::Proc(_, node, _)
                if node
                    .process()
                    .is_some_and(|pid| self.tasks.get(pid).is_none())
                    && !node.changes().is_some_and(|change| {
                        matches!(change, Change::IdMap(..) | Change::Setgroups(_))
                    }) =>
            {
                Err(Errno::ESRCH)
            }
            FileKind::Proc(_, node, _)
                if node.is_of_memory()
                    && node
                        .process()
                        .is_some_and(|pid| self.tasks.live(pid).is_none()) =>
            {
                Ok(0)
            }
            // What a setting is now, not what it was when the file was opened.
            FileKind::Proc(mount, node, _)
                if node.is_setting() && !node.is_uuid() || node.changes().is_some() =>
            {
                let info = self.system_info();
                let data = self.walker().proc_content(*mount, *node, &info);
                Ok(copy_from(&data, buf, offset))
            }
            FileKind::Proc(mount, node, file) => {
                if offset == 0
                    && let Some(listener) = &file.listener
                    && self.bell_of(*node) == Some(listener.key)
                {
                    let info = self.system_info();
                    file.read_anew(self.walker().proc_content(*mount, *node, &info));
                }
                Ok(copy_from(&file.bytes(), buf, offset))
            }
            FileKind::Device(_, Device::Null) => Ok(0),
            FileKind::Device(_, Device::Zero | Device::Full) => {
                buf.fill(0);
                Ok(buf.len())
            }
            FileKind::Device(_, Device::Random | Device::Urandom) => {
                self.fill_random(buf);
                Ok(buf.len())
            }
            FileKind::Device(_, Device::Loop(number)) => self.loop_read(*number, offset, buf),
            FileKind::Device(_, Device::LoopControl | Device::Userfaultfd) => Err(Errno::EINVAL),
            FileKind::Directory(_) => Err(Errno::EISDIR),
            FileKind::Path(_) => Err(Errno::EBADF),
            FileKind::Epoll(_) => Err(Errno::EINVAL),
            FileKind::Mqueue(queue) => {
                let pid_ns = std::rc::Rc::clone(&self.proc().pid_ns);
                Ok(copy_from(&queue.borrow().status(&pid_ns), buf, offset))
            }
            FileKind::PtyMaster(..) | FileKind::PtySlave(..) => Err(Errno::EAGAIN),
            FileKind::PipeRead(..)
            | FileKind::PipeWrite(_)
            | FileKind::PipeBoth(_)
            | FileKind::EventFd(_)
            | FileKind::TimerFd(_)
            | FileKind::UserFault(_)
            | FileKind::SignalFd(_)
            | FileKind::PidFd(_)
            | FileKind::Inotify(_)
            | FileKind::Fanotify(_)
            | FileKind::Landlock(_)
            | FileKind::FsContext(_)
            | FileKind::Bpf(_)
            | FileKind::Ns(_)
            | FileKind::Perf(_)
            | FileKind::Ring(_)
            | FileKind::Fuse(..)
            | FileKind::Socket(_)
            | FileKind::Tun(..) => {
                // What can be read of these went through `read_blocking`; of the others, an
                // io_uring for one, nothing can.
                Err(Errno::EINVAL)
            }
        }
    }

    /// Fills `buf` from the host in chunks it can serve in one call.
    pub(super) fn fill_random(&mut self, buf: &mut [u8]) {
        for chunk in buf.chunks_mut(RANDOM_CHUNK) {
            self.host.random(chunk);
        }
    }

    /// `write`, `writev`, `pwrite64`, and `pwritev`: `offset` of `None` uses and advances the
    /// file offset; `O_APPEND` always writes at the end.
    pub(super) fn writev(&mut self, fd: Fd, bufs: &[&[u8]], offset: Option<i64>) -> SysResult {
        let offset = offset
            .map(|offset| u64::try_from(offset).map_err(|_| Errno::EINVAL))
            .transpose()?;
        let file = self.file(fd)?;
        if offset.is_some() && !file.seekable() {
            return Err(Errno::ESPIPE);
        }
        if !file.access().writable() {
            return Err(Errno::EBADF);
        }
        if matches!(file.kind, FileKind::Epoll(_)) {
            return Err(Errno::EINVAL);
        }
        let mut position = offset.unwrap_or_else(|| file.offset.get());
        require_range(position, bufs.iter().map(|buf| buf.len()).sum())?;
        if file.fuse.is_some()
            && let FileKind::Regular(id) = file.kind
        {
            return self.write_served(&file, id, bufs, offset);
        }
        let mut total = 0;
        for buf in bufs {
            let written;
            (position, written) = match self.write_at(&file, buf, position) {
                Ok(done) => done,
                Err(errno) if total == 0 => return Err(errno),
                Err(_) => break,
            };
            total += written;
            if written < buf.len() {
                break;
            }
        }
        if offset.is_none() && advances(&file) {
            file.offset.set(position);
        }
        if total > 0 {
            self.vfs.notify_file(&file, inotify::IN_MODIFY);
        }
        Ok(count(total))
    }

    /// Writes `buf` at `offset`, or at the end with `O_APPEND`, and returns the end offset and
    /// the bytes written: fewer than `buf` holds when the write reaches [`MAX_FILE_BYTES`].
    fn write_at(
        &mut self,
        file: &OpenFile,
        buf: &[u8],
        offset: u64,
    ) -> Result<(u64, usize), Errno> {
        let id = match file.kind {
            FileKind::Regular(id) => id,
            // A file of a control group takes a setting; the others of `/proc` and `/sys`
            // take nothing.
            FileKind::Proc(mount, crate::vfs::ProcNode::Cgroup(group, setting), _) => {
                let opener = file.opener.as_deref().ok_or(Errno::EBADF)?;
                self.cgroup_write(mount, (group, setting), opener, buf)?;
                return Ok((offset + buf.len() as u64, buf.len()));
            }
            FileKind::Proc(_, node, _) if let Some(change) = node.changes() => {
                // As Linux, only what is written at the start is a value.
                if offset == 0 {
                    let opener = file.opener.as_deref().ok_or(Errno::EBADF)?;
                    self.change_setting(change, opener, buf)?;
                }
                return Ok((offset + buf.len() as u64, buf.len()));
            }
            FileKind::Device(_, Device::Full) => return Err(Errno::ENOSPC),
            FileKind::Device(_, Device::Loop(number)) => {
                let written = self.loop_write(number, offset, buf)?;
                return Ok((offset + written as u64, written));
            }
            FileKind::Device(_, Device::LoopControl | Device::Userfaultfd) => {
                return Err(Errno::EINVAL);
            }
            FileKind::Device(_, Device::Null | Device::Zero | Device::Random | Device::Urandom) => {
                return Ok((offset + buf.len() as u64, buf.len()));
            }
            // Root may open any of the others for writing; there is nothing to write to.
            FileKind::Proc(..) => return Err(Errno::EIO),
            FileKind::Epoll(_) => return Err(Errno::EINVAL),
            FileKind::Directory(_)
            | FileKind::Path(_)
            | FileKind::PipeRead(..)
            | FileKind::PipeWrite(_)
            | FileKind::PipeBoth(_)
            | FileKind::EventFd(_)
            | FileKind::Mqueue(_)
            | FileKind::TimerFd(_)
            | FileKind::UserFault(_)
            | FileKind::SignalFd(_)
            | FileKind::PidFd(_)
            | FileKind::Inotify(_)
            | FileKind::Fanotify(_)
            | FileKind::Landlock(_)
            | FileKind::FsContext(_)
            | FileKind::Bpf(_)
            | FileKind::Ns(_)
            | FileKind::Perf(_)
            | FileKind::Ring(_)
            | FileKind::Socket(_)
            | FileKind::Fuse(..)
            | FileKind::Tun(..)
            | FileKind::PtyMaster(..)
            | FileKind::PtySlave(..) => {
                // What can be written to of these went another way.
                return Err(Errno::EINVAL);
            }
        };
        let now = self.now();
        let append = file.flags.get().has(open::O_APPEND);
        let start = if append {
            self.vfs.inode_attr(id).size
        } else {
            offset
        };
        if buf.is_empty() {
            return Ok((start, 0));
        }
        // A write that starts below `RLIMIT_FSIZE` is cut at it; one that starts at it fails.
        let limit = self.file_size_limit();
        if start >= limit {
            return Err(self.past_file_size_limit());
        }
        if start >= MAX_FILE_BYTES {
            return Err(Errno::EFBIG);
        }
        let room = usize::try_from(MAX_FILE_BYTES.min(limit) - start).unwrap_or(usize::MAX);
        // What fits in a full filesystem is written, and the next write fails.
        let room = self.vfs.room(id, start, buf.len().min(room))?;
        let buf = &buf[..room];
        self.vfs.write(id, start, buf, now)?;
        self.drop_file_privilege(id);
        self.shown(id, start, buf.len(), None);
        Ok((start + buf.len() as u64, buf.len()))
    }

    pub(super) fn lseek(&mut self, fd: Fd, offset: i64, whence: u32) -> SysResult {
        let file = self.file(fd)?;
        let whence = Whence::decode(i64::from(whence))?;
        let current = i64::try_from(file.offset.get()).expect("offsets fit in i64");
        if matches!(
            file.kind,
            FileKind::Epoll(_)
                | FileKind::EventFd(_)
                | FileKind::Mqueue(_)
                | FileKind::Inotify(_)
                | FileKind::Fanotify(_)
                | FileKind::Landlock(_)
                | FileKind::FsContext(_)
                | FileKind::Bpf(_)
                | FileKind::Ns(_)
                | FileKind::Perf(_)
                | FileKind::Ring(_)
                | FileKind::TimerFd(_)
                | FileKind::UserFault(_)
                | FileKind::SignalFd(_)
                | FileKind::PidFd(_)
        ) {
            return Ok(current);
        }
        if !file.seekable() {
            return Err(Errno::ESPIPE);
        }
        let target = match (&file.kind, whence) {
            (FileKind::Device(_, Device::Null | Device::Zero | Device::Full), _) => Some(0),
            (FileKind::Device(_, Device::Random | Device::Urandom), _) => return Ok(current),
            (_, Whence::Set) => Some(offset),
            (_, Whence::Cur) => current.checked_add(offset),
            (FileKind::Device(_, Device::Loop(number)), Whence::End) => {
                self.loop_size(*number).cast_signed().checked_add(offset)
            }
            (
                FileKind::Device(_, Device::Loop(_) | Device::LoopControl | Device::Userfaultfd),
                _,
            ) => {
                return Err(Errno::EINVAL);
            }
            // Linux has most of these end where their names do; what is there is read from an
            // offset into what is listed, so the end is past all of it.
            (FileKind::Directory(dir), Whence::End) => {
                let entries = self.walker().list(*dir).len();
                i64::try_from(entries)
                    .ok()
                    .and_then(|end| end.checked_add(offset))
            }
            (FileKind::Directory(_) | FileKind::Proc(..), _) => return Err(Errno::EINVAL),
            (FileKind::Regular(id), whence) => {
                if whence == Whence::End {
                    self.look_again(Vnode::Inode(*id))?;
                }
                let size = i64::try_from(self.vfs.inode_attr(*id).size).expect("sizes fit in i64");
                match whence {
                    Whence::End => size.checked_add(offset),
                    Whence::Data | Whence::Hole => {
                        let from = u64::try_from(offset).map_err(|_| Errno::ENXIO)?;
                        let what = match whence {
                            Whence::Data => Seek::Data,
                            _ => Seek::Hole,
                        };
                        Some(self.vfs.seek(*id, from, what)?.cast_signed())
                    }
                    Whence::Set | Whence::Cur => unreachable!("handled above"),
                }
            }
            (FileKind::Path(_), _) => unreachable!("file() rejects O_PATH"),
            (
                FileKind::PipeRead(..)
                | FileKind::PipeWrite(_)
                | FileKind::PipeBoth(_)
                | FileKind::Epoll(_)
                | FileKind::EventFd(_)
                | FileKind::Mqueue(_)
                | FileKind::TimerFd(_)
                | FileKind::UserFault(_)
                | FileKind::SignalFd(_)
                | FileKind::PidFd(_)
                | FileKind::Inotify(_)
                | FileKind::Fanotify(_)
                | FileKind::Landlock(_)
                | FileKind::FsContext(_)
                | FileKind::Bpf(_)
                | FileKind::Ns(_)
                | FileKind::Perf(_)
                | FileKind::Ring(_)
                | FileKind::Socket(_)
                | FileKind::Fuse(..)
                | FileKind::Tun(..)
                | FileKind::PtyMaster(..)
                | FileKind::PtySlave(..),
                _,
            ) => unreachable!("checked by seekable"),
        };
        let target = target.filter(|target| *target >= 0).ok_or(Errno::EINVAL)?;
        if matches!(file.kind, FileKind::Regular(_)) && target.cast_unsigned() > MAX_FILE_BYTES {
            return Err(Errno::EINVAL);
        }
        file.offset.set(target.cast_unsigned());
        Ok(target)
    }

    pub(super) fn ioctl(&mut self, fd: Fd, request: IoctlRequest<'_>) -> SysResult {
        let file = self.file(fd)?;
        let attr = self.walker().attr(file.kind.vnode());
        if let IoctlRequest::Other { request, arg } = &request {
            let (kind, request) = (crate::task::unsupported::Kind::Ioctl, u64::from(*request));
            let args = [i64::from(fd.as_u32()), request.cast_signed(), *arg, 0, 0, 0];
            self.tasks.note_unsupported(self.pid, kind, request, args);
        }
        let nanos = matches!(request, IoctlRequest::Siocgstampns(_));
        match request {
            IoctlRequest::Fioclex => self.proc().fds.set_cloexec(fd, Cloexec::Close)?,
            IoctlRequest::Fionclex => self.proc().fds.set_cloexec(fd, Cloexec::Keep)?,
            IoctlRequest::Fionbio(arg) => set_flag(&file, open::O_NONBLOCK, int(arg) != 0),
            IoctlRequest::Fioasync(arg) => {
                let on = int(arg) != 0;
                if on != file.flags.get().has(open::O_ASYNC) {
                    // Only a file whose readiness can be waited for has it signalled.
                    let random = matches!(
                        file.kind,
                        FileKind::Device(_, Device::Random | Device::Urandom)
                    );
                    if !random && !file.kind.waitable() {
                        return Err(Errno::ENOTTY);
                    }
                    if on {
                        self.signals_with(fd, &file);
                    }
                    set_flag(&file, open::O_ASYNC, on);
                }
            }
            IoctlRequest::Fiosetown(arg) | IoctlRequest::Siocspgrp(arg)
                if matches!(file.kind, FileKind::Socket(_)) =>
            {
                self.own(fd, &file, int(arg))?;
            }
            IoctlRequest::Fiogetown(out) | IoctlRequest::Siocgpgrp(out)
                if matches!(file.kind, FileKind::Socket(_)) =>
            {
                out.copy_from_slice(&self.owned_by(&file).to_le_bytes());
            }
            IoctlRequest::Fionread(out) if Self::pipe_unread(&file).is_some() => {
                let unread = Self::pipe_unread(&file).expect("checked by the guard");
                let unread = i32::try_from(unread).expect("pipes hold at most 1 MiB");
                out.copy_from_slice(&unread.to_le_bytes());
            }
            IoctlRequest::Fionread(out) if let FileKind::Socket(sock) = &file.kind => {
                let s = sock.borrow();
                if s.tcp() && s.listening() {
                    return Err(Errno::EINVAL);
                }
                let unread = if s.kind == crate::socket::Kind::Dgram {
                    s.rx.next_len()
                } else {
                    s.rx.bytes()
                };
                out.copy_from_slice(&i32::try_from(unread).unwrap_or(i32::MAX).to_le_bytes());
            }
            IoctlRequest::Siocgstamp(out) | IoctlRequest::Siocgstampns(out)
                if let FileKind::Socket(sock) = &file.kind =>
            {
                let at = sock.borrow().stamp.ok_or(Errno::ENOENT)?;
                let part = if nanos { at.tv_nsec } else { at.tv_nsec / 1000 };
                out.copy_from_slice(&[at.tv_sec.to_le_bytes(), part.to_le_bytes()].concat());
            }
            // What a connection of this kernel sends is there at once; only a Unix socket counts
            // what its peer did not read yet.
            IoctlRequest::Tiocoutq(out) if let FileKind::Socket(sock) = &file.kind => {
                let peer = {
                    let s = sock.borrow();
                    if s.tcp() && s.listening() {
                        return Err(Errno::EINVAL);
                    }
                    s.peer().filter(|_| s.domain == crate::socket::Domain::Unix)
                };
                let unread = peer.map_or(0, |peer| peer.borrow().rx.bytes());
                out.copy_from_slice(&i32::try_from(unread).unwrap_or(i32::MAX).to_le_bytes());
            }
            IoctlRequest::NsGetUserns if let FileKind::Ns(ns) = &file.kind => {
                let owner = match ns {
                    NsFile::User(user) => user.parent().cloned().ok_or(Errno::EPERM)?,
                    _ => ns.owner(),
                };
                return self.open_ns(NsFile::User(owner));
            }
            IoctlRequest::NsGetParent if let FileKind::Ns(ns) = &file.kind => {
                let parent = match ns {
                    NsFile::User(user) => user.parent().cloned().map(NsFile::User),
                    NsFile::Pid(pid) => pid.parent.clone().map(NsFile::Pid),
                    _ => return Err(Errno::EINVAL),
                };
                return self.open_ns(parent.ok_or(Errno::EPERM)?);
            }
            IoctlRequest::NsGetNstype if let FileKind::Ns(ns) = &file.kind => {
                return Ok(i64::from(ns.kind().flag()));
            }
            IoctlRequest::NsGetMntnsId(out) if let FileKind::Ns(ns) = &file.kind => {
                if ns.kind() != crate::vfs::NsKind::Mnt {
                    return Err(Errno::EINVAL);
                }
                out.copy_from_slice(&ns.ino().to_le_bytes());
            }
            IoctlRequest::NsGetOwnerUid(out) if let FileKind::Ns(ns) = &file.kind => {
                let NsFile::User(user) = ns else {
                    return Err(Errno::EINVAL);
                };
                out.copy_from_slice(&self.uid_out(user.owner()).to_le_bytes());
            }
            IoctlRequest::UserfaultfdIocNew(flags)
                if matches!(file.kind, FileKind::Device(_, Device::Userfaultfd)) =>
            {
                return self.new_userfault(i32::try_from(flags).map_err(|_| Errno::EINVAL)?);
            }
            IoctlRequest::FuseDevIocClone(other) if let FileKind::Fuse(_, device) = &file.kind => {
                let other = Fd::new(u32::try_from(int(other)).map_err(|_| Errno::EBADF)?);
                let FileKind::Fuse(_, other) = &self.file(other)?.kind else {
                    return Err(Errno::EINVAL);
                };
                device.join(other)?;
            }
            IoctlRequest::Tunsetiff(ifreq) if let FileKind::Tun(_, tun) = &file.kind => {
                self.tun_attach(tun, ifreq)?;
            }
            IoctlRequest::Tungetiff(out) if let FileKind::Tun(_, tun) = &file.kind => {
                Self::tun_attached(tun, out)?;
            }
            IoctlRequest::Tungetfeatures(out) if matches!(file.kind, FileKind::Tun(..)) => {
                out.copy_from_slice(&Self::tun_features().to_le_bytes());
            }
            IoctlRequest::Tunsetpersist(on) if let FileKind::Tun(_, tun) = &file.kind => {
                Self::tun_change(tun, |tap| tap.persist.set(on != 0))?;
            }
            IoctlRequest::Tunsetowner(id) if let FileKind::Tun(_, tun) = &file.kind => {
                let user = self.uid_in(Some(id_of(id)))?;
                Self::tun_change(tun, |tap| tap.owner.set((user, tap.owner.get().1)))?;
            }
            IoctlRequest::Tunsetgroup(id) if let FileKind::Tun(_, tun) = &file.kind => {
                let group = self.gid_in(Some(id_of(id)))?;
                Self::tun_change(tun, |tap| tap.owner.set((tap.owner.get().0, group)))?;
            }
            // Nothing is left for the program to do to a packet: each is whole.
            IoctlRequest::Tunsetoffload(what) if let FileKind::Tun(_, tun) = &file.kind => {
                Self::tun_change(tun, |_| ())?;
                if what != 0 {
                    return Err(Errno::EINVAL);
                }
            }
            IoctlRequest::Siocsifhwaddr(ifreq) => {
                self.netdevice_by(fd, Netdevice::Mac(ifreq))?;
            }
            IoctlRequest::Siocsifaddr(entry) => {
                self.netdevice_by(fd, Netdevice::Address(true, entry))?;
            }
            IoctlRequest::Siocdifaddr(entry) => {
                self.netdevice_by(fd, Netdevice::Address(false, entry))?;
            }
            IoctlRequest::Siocaddrt(entry) => {
                self.netdevice_by(fd, Netdevice::Route(true, entry))?;
            }
            IoctlRequest::Siocdelrt(entry) => {
                self.netdevice_by(fd, Netdevice::Route(false, entry))?;
            }
            IoctlRequest::LoopCtlGetFree
                if matches!(file.kind, FileKind::Device(_, Device::LoopControl)) =>
            {
                return self.vfs.loop_free().map(i64::from).ok_or(Errno::ENOSPC);
            }
            IoctlRequest::LoopSetFd(backing) if let Some(number) = Self::loop_of(&file) => {
                self.loop_set_fd(&file, number, backing)?;
            }
            IoctlRequest::LoopClrFd if let Some(number) = Self::loop_of(&file) => {
                self.vfs.loop_detach(number)?;
            }
            IoctlRequest::LoopSetStatus64(status) if let Some(number) = Self::loop_of(&file) => {
                self.loop_set_status(number, status)?;
            }
            IoctlRequest::LoopGetStatus64(out) if let Some(number) = Self::loop_of(&file) => {
                self.loop_status(number, out)?;
            }
            IoctlRequest::LoopConfigure(config) if let Some(number) = Self::loop_of(&file) => {
                self.loop_configure(&file, number, config)?;
            }
            IoctlRequest::Blkgetsize64(out) if let Some(number) = Self::loop_of(&file) => {
                out.copy_from_slice(&self.loop_size(number).to_le_bytes());
            }
            // In sectors of 512 bytes, which is also the size of a sector.
            IoctlRequest::Blkgetsize(out) if let Some(number) = Self::loop_of(&file) => {
                out.copy_from_slice(&(self.loop_size(number) / 512).to_le_bytes());
            }
            // What is read or written at once: a sector, whichever way it is asked.
            IoctlRequest::Blksszget(out)
            | IoctlRequest::Blkpbszget(out)
            | IoctlRequest::Blkiomin(out)
                if let Some(number) = Self::loop_of(&file) =>
            {
                out.copy_from_slice(&self.loop_sector(number).to_le_bytes()[..4]);
            }
            IoctlRequest::Blkbszget(out) if Self::loop_of(&file).is_some() => {
                out.copy_from_slice(&4096_i32.to_le_bytes());
            }
            // The size of what is held in memory, of which there is none here.
            IoctlRequest::Blkbszset(size) if Self::loop_of(&file).is_some() => {
                let size = int(size).cast_unsigned();
                if !size.is_power_of_two() || !(512..=4096).contains(&size) {
                    return Err(Errno::EINVAL);
                }
            }
            IoctlRequest::Blkioopt(out)
            | IoctlRequest::Blkalignoff(out)
            | IoctlRequest::Blkdiscardzeroes(out)
                if Self::loop_of(&file).is_some() =>
            {
                out.fill(0);
            }
            IoctlRequest::Blkrotational(out) if Self::loop_of(&file).is_some() => out.fill(0),
            IoctlRequest::Blkroget(out) if let Some(number) = Self::loop_of(&file) => {
                let sealed = !self.vfs.loop_is_written(number);
                out.copy_from_slice(&i32::from(sealed).to_le_bytes());
            }
            IoctlRequest::Blkroset(on) if let Some(number) = Self::loop_of(&file) => {
                self.loop_set_read_only(number, int(on) != 0)?;
            }
            // Nothing that was written is held back from the file, but what a filesystem has.
            IoctlRequest::Blkflsbuf if Self::loop_of(&file).is_some() => self.vfs.commit()?,
            IoctlRequest::Blkdiscard(range) | IoctlRequest::Blkzeroout(range)
                if let Some(number) = Self::loop_of(&file) =>
            {
                self.loop_discard(&file, number, range)?;
            }
            IoctlRequest::LoopChangeFd(backing) if let Some(number) = Self::loop_of(&file) => {
                self.loop_change_fd(number, backing)?;
            }
            // How much is read ahead is kept to be asked for: nothing is, from memory.
            IoctlRequest::Blkraset(sectors) if let Some(number) = Self::loop_of(&file) => {
                if !self.cred().can(crate::task::caps::cap::SYS_ADMIN) {
                    return Err(Errno::EACCES);
                }
                self.vfs.set_read_ahead(number, sectors.cast_unsigned());
            }
            IoctlRequest::Blkraget(out) if let Some(number) = Self::loop_of(&file) => {
                out.copy_from_slice(&self.vfs.read_ahead(number).to_le_bytes());
            }
            // The size is that of the file whenever it is asked for.
            IoctlRequest::LoopSetCapacity if let Some(number) = Self::loop_of(&file) => {
                self.vfs.loop_device(number).ok_or(Errno::ENXIO)?;
            }
            // There is no cache to go around.
            IoctlRequest::LoopSetDirectIo(_) if let Some(number) = Self::loop_of(&file) => {
                self.vfs.loop_device(number).ok_or(Errno::ENXIO)?;
                return Err(Errno::EINVAL);
            }
            IoctlRequest::LoopSetBlockSize(size) if let Some(number) = Self::loop_of(&file) => {
                self.loop_set_sector(number, size)?;
            }
            IoctlRequest::FsIocGetflags(out) => {
                let flags = self.inode_flags(file.kind.vnode())?;
                out.copy_from_slice(&flags.to_le_bytes());
            }
            IoctlRequest::FsIocSetflags(flags) => {
                return self.set_inode_flags(file.kind.vnode(), int(flags).cast_unsigned());
            }
            IoctlRequest::FsIocFsgetxattr(out) => self.fsxattr(file.kind.vnode(), out)?,
            IoctlRequest::FsIocFssetxattr(attr) => {
                return self.set_fsxattr(file.kind.vnode(), attr);
            }
            IoctlRequest::Rndgetentcnt(out)
                if matches!(
                    file.kind,
                    FileKind::Device(_, Device::Random | Device::Urandom)
                ) =>
            {
                out.copy_from_slice(&crate::vfs::ENTROPY_BITS.to_le_bytes());
            }
            IoctlRequest::PerfEventIocEnable(flags) if let FileKind::Perf(event) = &file.kind => {
                return self.perf_enable(event, flags, true);
            }
            IoctlRequest::PerfEventIocDisable(flags) if let FileKind::Perf(event) = &file.kind => {
                return self.perf_enable(event, flags, false);
            }
            IoctlRequest::PerfEventIocReset(flags) if let FileKind::Perf(event) = &file.kind => {
                return self.perf_reset(event, flags);
            }
            IoctlRequest::PerfEventIocRefresh(more) if let FileKind::Perf(event) = &file.kind => {
                return self.perf_refresh(event, more);
            }
            IoctlRequest::PerfEventIocPeriod(period) if let FileKind::Perf(event) = &file.kind => {
                return self.perf_period(event, period);
            }
            IoctlRequest::PerfEventIocSetOutput(fd) if let FileKind::Perf(event) = &file.kind => {
                return self.perf_output(event, fd);
            }
            IoctlRequest::PerfEventIocPauseOutput(paused)
                if let FileKind::Perf(event) = &file.kind =>
            {
                let event = event.borrow();
                let buffer = event.buffer.as_ref().ok_or(Errno::EINVAL)?;
                buffer.borrow_mut().paused = paused != 0;
            }
            IoctlRequest::PerfEventIocId(out) if let FileKind::Perf(event) = &file.kind => {
                out.copy_from_slice(&event.borrow().id.to_le_bytes());
            }
            IoctlRequest::Fionread(out) if let FileKind::Fanotify(group) = &file.kind => {
                let pending = i32::try_from(group.borrow().pending()).unwrap_or(i32::MAX);
                out.copy_from_slice(&pending.to_le_bytes());
            }
            IoctlRequest::Fionread(out) if let FileKind::Inotify(inotify) = &file.kind => {
                let pending = i32::try_from(inotify.borrow().pending()).unwrap_or(i32::MAX);
                out.copy_from_slice(&pending.to_le_bytes());
            }
            IoctlRequest::Fionread(out) if attr.kind == FileType::Regular => {
                let pending = attr.size.cast_signed() - file.offset.get().cast_signed();
                out.copy_from_slice(&pending.to_le_bytes()[..4]);
            }
            IoctlRequest::Fioqsize(out)
                if matches!(
                    attr.kind,
                    FileType::Regular | FileType::Directory | FileType::Symlink
                ) =>
            {
                let attr = self.walker().attr_with_blocks(file.kind.vnode());
                out.copy_from_slice(&(attr.blocks * 512).to_le_bytes());
            }
            IoctlRequest::Fionread(_)
            | IoctlRequest::Fioqsize(_)
            | IoctlRequest::Fiosetown(_)
            | IoctlRequest::Siocspgrp(_)
            | IoctlRequest::Fiogetown(_)
            | IoctlRequest::Siocgpgrp(_)
            | IoctlRequest::Siocgstamp(_)
            | IoctlRequest::Siocgstampns(_)
            | IoctlRequest::PerfEventIocEnable(_)
            | IoctlRequest::PerfEventIocDisable(_)
            | IoctlRequest::PerfEventIocRefresh(_)
            | IoctlRequest::PerfEventIocReset(_)
            | IoctlRequest::PerfEventIocPeriod(_)
            | IoctlRequest::PerfEventIocSetOutput(_)
            | IoctlRequest::PerfEventIocPauseOutput(_)
            | IoctlRequest::PerfEventIocId(_)
            | IoctlRequest::LoopSetFd(_)
            | IoctlRequest::LoopClrFd
            | IoctlRequest::LoopSetStatus64(_)
            | IoctlRequest::LoopGetStatus64(_)
            | IoctlRequest::LoopConfigure(_)
            | IoctlRequest::LoopCtlGetFree
            | IoctlRequest::LoopChangeFd(_)
            | IoctlRequest::Blkraset(_)
            | IoctlRequest::Blkraget(_)
            | IoctlRequest::LoopSetCapacity
            | IoctlRequest::LoopSetDirectIo(_)
            | IoctlRequest::LoopSetBlockSize(_)
            | IoctlRequest::Blkroset(_)
            | IoctlRequest::Blkflsbuf
            | IoctlRequest::Blkdiscard(_)
            | IoctlRequest::Blkiomin(_)
            | IoctlRequest::Blkioopt(_)
            | IoctlRequest::Blkalignoff(_)
            | IoctlRequest::Blkpbszget(_)
            | IoctlRequest::Blkdiscardzeroes(_)
            | IoctlRequest::Blkrotational(_)
            | IoctlRequest::Blkzeroout(_)
            | IoctlRequest::Blkbszget(_)
            | IoctlRequest::Blkbszset(_)
            | IoctlRequest::Tunsetiff(_)
            | IoctlRequest::Tungetiff(_)
            | IoctlRequest::Tungetfeatures(_)
            | IoctlRequest::Tunsetpersist(_)
            | IoctlRequest::Tunsetowner(_)
            | IoctlRequest::Tunsetgroup(_)
            | IoctlRequest::Tunsetoffload(_)
            | IoctlRequest::Blkroget(_)
            | IoctlRequest::NsGetUserns
            | IoctlRequest::NsGetParent
            | IoctlRequest::NsGetNstype
            | IoctlRequest::NsGetOwnerUid(_)
            | IoctlRequest::NsGetMntnsId(_)
            | IoctlRequest::Blkgetsize(_)
            | IoctlRequest::Blksszget(_)
            | IoctlRequest::Blkgetsize64(_)
            | IoctlRequest::Rndgetentcnt(_)
            | IoctlRequest::Other { .. }
            | IoctlRequest::Tcgets(_)
            | IoctlRequest::Tcsets(_)
            | IoctlRequest::Tcsetsw(_)
            | IoctlRequest::Tcsetsf(_)
            | IoctlRequest::Tcgets2(_)
            | IoctlRequest::Tcsets2(_)
            | IoctlRequest::Tcsetsw2(_)
            | IoctlRequest::Tcsetsf2(_)
            | IoctlRequest::Tiocgwinsz(_)
            | IoctlRequest::Tiocswinsz(_)
            | IoctlRequest::Tiocgpgrp(_)
            | IoctlRequest::Tiocspgrp(_)
            | IoctlRequest::Tiocgsid(_)
            | IoctlRequest::Tiocgptn(_)
            | IoctlRequest::Tiocsptlck(_)
            | IoctlRequest::Tiocoutq(_)
            | IoctlRequest::Tiocsctty(_)
            | IoctlRequest::Tiocnotty
            | IoctlRequest::Tiocgptpeer(_)
            | IoctlRequest::Tcsbrkp(_)
            | IoctlRequest::Tiocsbrk
            | IoctlRequest::Tioccbrk
            | IoctlRequest::Tiocexcl
            | IoctlRequest::Tiocnxcl
            | IoctlRequest::Tiocgexcl(_)
            | IoctlRequest::Tiocsti(_)
            | IoctlRequest::Tiocpkt(_)
            | IoctlRequest::Tiocgpkt(_)
            | IoctlRequest::Tiocgptlck(_)
            | IoctlRequest::Tiocsig(_)
            | IoctlRequest::Tiocgetd(_)
            | IoctlRequest::Tiocsetd(_)
            | IoctlRequest::Tiocgdev(_)
            | IoctlRequest::Tiocvhangup
            | IoctlRequest::Tioccons
            | IoctlRequest::UserfaultfdIocNew(_)
            | IoctlRequest::FuseDevIocClone(_)
            | IoctlRequest::Tcflsh(_)
            | IoctlRequest::Tcsbrk(_)
            | IoctlRequest::Tcxonc(_) => {
                return Err(
                    if matches!(
                        file.kind,
                        FileKind::Device(_, Device::Random | Device::Urandom) | FileKind::Epoll(_)
                    ) {
                        Errno::EINVAL
                    } else {
                        Errno::ENOTTY
                    },
                );
            }
        }
        Ok(0)
    }

    /// `ioctl`: terminal requests on a pty may wait for job control; the rest finish at once.
    pub(super) fn ioctl_blocking(&mut self, fd: Fd, request: IoctlRequest<'_>) -> CallResult {
        let file = self.file(fd)?;
        let generic = matches!(
            request,
            IoctlRequest::Fioclex
                | IoctlRequest::Fionclex
                | IoctlRequest::Fionbio(_)
                | IoctlRequest::Fioasync(_)
        );
        if !generic && matches!(file.kind, FileKind::PtyMaster(..) | FileKind::PtySlave(..)) {
            return self.tty_ioctl(&file, request);
        }
        Ok(self.ioctl(fd, request)?)
    }

    /// `cachestat`: the pages of a range of a file, all of which are in memory. Those of the
    /// stored filesystem that `fsync` would write are not counted apart: none is known dirty.
    pub(super) fn cachestat(&mut self, a: CachestatArgs<'_>) -> SysResult {
        const PAGE: u64 = 4096;
        let file = self.file(a.fd)?;
        if a.flags != 0 {
            return Err(Errno::EINVAL);
        }
        let attr = self.walker().attr(file.kind.vnode());
        let pages = match file.kind {
            FileKind::Regular(_) => attr.size.div_ceil(PAGE),
            // What is no file has no pages.
            _ => 0,
        };
        let (off, len) = (a.off.cast_unsigned(), a.len.cast_unsigned());
        // No length is up to the end.
        let end = match len {
            0 => pages,
            len => off.saturating_add(len).div_ceil(PAGE).min(pages),
        };
        a.cstat.fill(0);
        a.cstat[..8].copy_from_slice(&end.saturating_sub(off / PAGE).to_le_bytes());
        Ok(0)
    }

    /// `sync_file_range`: Linux's checks, and nothing more. The call promises no durability,
    /// and when data reaches storage is the store's to decide.
    pub(super) fn sync_file_range(
        &mut self,
        fd: Fd,
        offset: i64,
        len: i64,
        flags: u32,
    ) -> SysResult {
        const VALID: u32 = 7;
        let file = self.file(fd)?;
        if flags & !VALID != 0
            || offset < 0
            || offset.checked_add(len).is_none_or(|end| end < offset)
        {
            return Err(Errno::EINVAL);
        }
        if !matches!(file.kind, FileKind::Regular(_) | FileKind::Directory(_)) {
            return Err(Errno::ESPIPE);
        }
        // `SYNC_FILE_RANGE_WRITE`. An image has more than the range written, and nothing else
        // has a device that what is written could be late for.
        if flags & 2 != 0 {
            self.vfs.write_images()?;
        }
        Ok(0)
    }

    pub(super) fn fdatasync(&mut self, fd: Fd) -> SysResult {
        match &self.file(fd)?.fuse {
            Some(handle) => self.sync_served(handle, true),
            None => self.fsync(fd),
        }
    }

    pub(super) fn fsync(&mut self, fd: Fd) -> SysResult {
        let file = self.file(fd)?;
        if let Some(handle) = &file.fuse {
            return self.sync_served(handle, false);
        }
        let node = match file.kind {
            FileKind::Regular(id) => Vnode::Inode(id),
            FileKind::Directory(node @ Vnode::Inode(_)) => node,
            FileKind::Device(_, Device::Loop(_)) => {
                self.vfs.commit()?;
                return Ok(0);
            }
            FileKind::Directory(Vnode::Proc(..) | Vnode::Anon(_))
            | FileKind::Device(..)
            | FileKind::Proc(..)
            | FileKind::Path(_)
            | FileKind::PipeRead(..)
            | FileKind::PipeWrite(_)
            | FileKind::PipeBoth(_)
            | FileKind::Epoll(_)
            | FileKind::EventFd(_)
            | FileKind::Mqueue(_)
            | FileKind::TimerFd(_)
            | FileKind::UserFault(_)
            | FileKind::SignalFd(_)
            | FileKind::PidFd(_)
            | FileKind::Inotify(_)
            | FileKind::Fanotify(_)
            | FileKind::Landlock(_)
            | FileKind::FsContext(_)
            | FileKind::Bpf(_)
            | FileKind::Ns(_)
            | FileKind::Perf(_)
            | FileKind::Ring(_)
            | FileKind::Socket(_)
            | FileKind::Fuse(..)
            | FileKind::Tun(..)
            | FileKind::PtyMaster(..)
            | FileKind::PtySlave(..) => return Err(Errno::EINVAL),
        };
        self.syncfs_node(node)
    }

    /// Commits the filesystem holding `node` when the host stores it.
    pub(super) fn syncfs_node(&mut self, node: Vnode) -> SysResult {
        let mount = self.vfs.mount_of(node);
        if let Some(overlay) = self.vfs.overlay(mount) {
            return match self.vfs.overlay_base(mount) {
                Some(base) if !overlay.volatile => self.syncfs_node(Vnode::Inode(base)),
                _ => Ok(0),
            };
        }
        // What is on a loop device is in a file, which is to last too.
        let on_device = self.vfs.loop_under(mount).is_some();
        if on_device || self.vfs.mount_entry(mount).fs == Fs::Memfs(Backing::Storage) {
            self.vfs.commit()?;
        }
        Ok(0)
    }

    /// `syncfs`: commits the filesystem holding `fd`'s file, which may be any open file.
    pub(super) fn syncfs(&mut self, fd: Fd) -> SysResult {
        let node = self.file(fd)?.kind.vnode();
        self.syncfs_node(node)
    }

    /// `sync`: commits every stored filesystem; like Linux it reports no failure.
    pub(super) fn sync(&mut self) -> SysResult {
        self.vfs.commit().ok();
        Ok(0)
    }
}

/// Whether transfers move the file offset; Linux memory devices leave it alone, and a block
/// device is read from where the last read ended.
fn advances(file: &OpenFile) -> bool {
    !matches!(file.kind, FileKind::Device(..))
        || matches!(file.kind, FileKind::Device(_, Device::Loop(_)))
}

fn int(bytes: &[u8]) -> i32 {
    i32::from_le_bytes(
        bytes
            .try_into()
            .expect("the table sizes this argument as an int"),
    )
}

fn set_flag(file: &Rc<OpenFile>, flag: u32, on: bool) {
    let bits = file.flags.get().bits();
    let bits = if on { bits | flag } else { bits & !flag };
    file.flags.set(OpenFlags::from_bits(bits));
    file.told_flags();
}
