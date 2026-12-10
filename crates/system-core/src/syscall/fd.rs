//! Handlers that operate on the descriptor table or on the node behind a descriptor.

use super::{Cx, SysResult, count};
use crate::abi::{
    Cloexec, CloseRangeFlags, Errno, FcntlCmd, Fd, LinuxDirent64, Mode, OpenFlags, fcntl, inotify,
};
use crate::file::{FdEntry, FileKind};
use crate::vfs::{MAY_EXEC, Node};

impl Cx<'_> {
    pub(super) fn close(&mut self, fd: Fd) -> SysResult {
        let entry = self.proc_mut().fds.remove(fd)?;
        self.release(entry);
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
        match flags {
            CloseRangeFlags::Close => {
                for entry in self.proc_mut().fds.remove_range(first, last) {
                    self.release(entry);
                }
            }
            CloseRangeFlags::SetCloexec => self.proc_mut().fds.set_cloexec_range(first, last),
        }
        Ok(0)
    }

    pub(super) fn fstat(&mut self, fd: Fd, out: &mut [u8]) -> SysResult {
        let node = self.file_raw(fd)?.kind.vnode();
        self.stat_node(node).encode(out);
        Ok(0)
    }

    pub(super) fn getdents64(&mut self, fd: Fd, out: &mut [u8]) -> SysResult {
        let file = self.file(fd)?;
        let FileKind::Directory(dir) = file.kind else {
            return Err(Errno::ENOTDIR);
        };
        let walker = self.walker();
        if walker.attr(dir).nlink == 0 {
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
        self.vfs.notify_path(dir, inotify::IN_ACCESS);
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
        if length > super::io::MAX_FILE_BYTES {
            return Err(Errno::EFBIG);
        }
        let length = usize::try_from(length).expect("below MAX_FILE_BYTES");
        let now = self.now();
        let inode = self.vfs.inode_mut(id);
        let Node::File(data) = &mut inode.node else {
            unreachable!("regular open files point at files")
        };
        super::io::grow(data, length)?;
        self.vfs.modified(id, now);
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
        self.dup_from(fd, 0, Cloexec::Keep)
    }

    fn dup_from(&mut self, fd: Fd, min: u32, cloexec: Cloexec) -> SysResult {
        let file = self.file_raw(fd)?;
        let limit = self.proc().limits.nofile();
        let new = self
            .proc_mut()
            .fds
            .insert_lowest(FdEntry { file, cloexec }, min, limit)?;
        Ok(i64::from(new.as_u32()))
    }

    pub(super) fn dup3(&mut self, old: Fd, new: Fd, cloexec: Cloexec) -> SysResult {
        if old == new {
            return Err(Errno::EINVAL);
        }
        let file = self.file_raw(old)?;
        let limit = self.proc().limits.nofile();
        if let Some(replaced) =
            self.proc_mut()
                .fds
                .insert_at(new, FdEntry { file, cloexec }, limit)?
        {
            self.release(replaced);
        }
        Ok(i64::from(new.as_u32()))
    }

    pub(super) fn fcntl(&mut self, fd: Fd, cmd: FcntlCmd) -> SysResult {
        let raw = self.file_raw(fd)?;
        if matches!(raw.kind, FileKind::Path(_)) && matches!(cmd, FcntlCmd::SetFl(_)) {
            return Err(Errno::EBADF);
        }
        match cmd {
            FcntlCmd::DupFd { min, cloexec } => self.dup_from(fd, min, cloexec),
            FcntlCmd::GetFd => Ok(match self.proc().fds.get(fd)?.cloexec {
                Cloexec::Close => i64::from(fcntl::FD_CLOEXEC),
                Cloexec::Keep => 0,
            }),
            FcntlCmd::SetFd(cloexec) => {
                self.proc_mut().fds.get_mut(fd)?.cloexec = cloexec;
                Ok(0)
            }
            FcntlCmd::GetFl => Ok(i64::from(raw.flags.get().bits())),
            FcntlCmd::GetPipeSz => self.pipe_size(&raw, None),
            FcntlCmd::SetPipeSz(size) => self.pipe_size(&raw, Some(size)),
            FcntlCmd::SetFl(requested) => {
                let current = raw.flags.get().bits();
                let adding_noatime = requested & !current & crate::abi::open::O_NOATIME != 0;
                let adding_direct = requested & !current & crate::abi::open::O_DIRECT != 0;
                if adding_direct
                    && !matches!(
                        raw.kind,
                        FileKind::Regular(_) | FileKind::PipeRead(_) | FileKind::PipeWrite(_)
                    )
                {
                    return Err(Errno::EINVAL);
                }
                if adding_noatime && self.walker().attr(raw.kind.vnode()).uid != self.cred().uid {
                    return Err(Errno::EPERM);
                }
                let kept = current & !OpenFlags::SETFL_MASK;
                raw.flags.set(OpenFlags::from_bits(
                    kept | (requested & OpenFlags::SETFL_MASK),
                ));
                Ok(0)
            }
        }
    }
}
