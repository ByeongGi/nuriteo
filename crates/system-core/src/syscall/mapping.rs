//! The files programs have mapped, as their runners tell of them (`task/mappings.rs`).

use std::rc::Rc;

use super::{Cx, SysResult, count};
use crate::abi::{Errno, Fd, NuriteoMappedArgs, fcntl, inotify};
use crate::file::{FileKind, OpenFile};
use crate::task::Pid;
use crate::task::mappings::Sharing;
use crate::vfs::fuse::{Handle, fopen};
use crate::vfs::{InodeId, Vnode};

/// What `nuriteo_mapped` takes for the kind of a mapping.
const NOTHING: u32 = 0;
const PRIVATE: u32 = 1;
const READ_ONLY: u32 = 2;
const WRITABLE: u32 = 3;
/// Added to the kind of a mapping the program may run.
const RUNS: u32 = 1 << 8;
/// The descriptor that says the file is the one mapped at `behind`.
const BEHIND: i32 = -2;
/// The bytes of one record of `nuriteo_map_cuts`.
const CUT: usize = 24;
/// Where a riscv64 program sees the memory processes share: `WINDOW` of crates/rv64-emu.
const WINDOW: u64 = 1 << 36;
const PAGE: u64 = 4096;

impl Cx<'_> {
    /// `nuriteo_mapped`: a file is mapped at a range of addresses, or with [`NOTHING`] none is
    /// any more.
    pub(super) fn mapped(&mut self, a: &NuriteoMappedArgs) -> SysResult {
        let [addr, length, offset, behind] =
            [a.addr, a.length, a.offset, a.behind].map(u64::try_from);
        let invalid = |_| Errno::EINVAL;
        let (addr, offset) = (addr.map_err(invalid)?, offset.map_err(invalid)?);
        let end = addr
            .checked_add(length.map_err(invalid)?)
            .ok_or(Errno::EINVAL)?;
        if a.kind == NOTHING {
            self.forget_mappings(addr, end);
            return Ok(0);
        }
        let aligned = |value: u64| value.is_multiple_of(PAGE);
        if addr == end || !aligned(addr) || !aligned(end) || !aligned(offset) {
            return Err(Errno::EINVAL);
        }
        let sharing = match a.kind & !RUNS {
            PRIVATE => Sharing::Private,
            READ_ONLY => Sharing::ReadOnly,
            WRITABLE => Sharing::Writable,
            _ => return Err(Errno::EINVAL),
        };
        let file = if a.fd == BEHIND {
            let found = self.proc().maps.file_at(behind.map_err(invalid)?);
            Rc::clone(found.ok_or(Errno::EINVAL)?)
        } else {
            self.file(Fd::new(u32::try_from(a.fd).map_err(|_| Errno::EBADF)?))?
        };
        // Nothing follows from a device or a file of `/proc` being mapped.
        let FileKind::Regular(id) = file.kind else {
            return Err(Errno::ENODEV);
        };
        let access = file.access();
        if !access.readable() || sharing == Sharing::Writable && !access.writable() {
            return Err(Errno::EACCES);
        }
        // What is always read from the server is not shared as memory.
        let direct = |handle: &Rc<Handle>| handle.has(fopen::DIRECT_IO);
        if sharing != Sharing::Private && file.fuse.as_ref().is_some_and(direct) {
            return Err(Errno::ENODEV);
        }
        // One that was mapped before it was sealed can still be moved.
        let sealed = fcntl::F_SEAL_WRITE | fcntl::F_SEAL_FUTURE_WRITE;
        let seals = self.vfs.seals.get(&self.vfs.canon(id)).copied();
        if a.fd != BEHIND && sharing == Sharing::Writable && seals.unwrap_or(0) & sealed != 0 {
            return Err(Errno::EPERM);
        }
        self.look_again(Vnode::Inode(id))?;
        // In the memory processes share a part may be mapped twice: what the program could
        // write through the other it still can.
        if sharing == Sharing::ReadOnly && addr >= WINDOW && self.proc().maps.covered(addr, end) {
            let there = self.vfs.inode_attr(id).size.saturating_sub(offset);
            return Ok(there.min(end - addr).cast_signed());
        }
        self.forget_mappings(addr, end);
        let (task, place) = (self.task, (addr, end - addr, offset));
        let kind = (a.kind & RUNS != 0, sharing != Sharing::Private);
        self.sys().perf_mapped(task, place, &file, kind);
        self.proc_mut().maps.add(addr, end, offset, file, sharing);
        let there = self.vfs.inode_attr(id).size.saturating_sub(offset);
        Ok(there.min(end - addr).cast_signed())
    }

    /// Lets go of the files mapped from `start` to `end`.
    pub(super) fn forget_mappings(&mut self, start: u64, end: u64) {
        for file in self.proc_mut().maps.remove(start, end) {
            self.sys().release(file);
        }
        let pid = self.pid;
        self.sys().perf_unmapped(pid, start, end);
        self.net.unmapped(pid, start, end);
    }

    /// `nuriteo_map_read`: what the file mapped at `addr` holds there, up to the end of the
    /// mapping and of the file.
    pub(super) fn map_read(&mut self, addr: i64, buf: &mut [u8]) -> SysResult {
        // A runner that fills pages for all who map them may read past its own mapping.
        let page = addr.cast_unsigned().checked_sub(WINDOW).map(|at| at / PAGE);
        let page = page.and_then(|page| u32::try_from(page).ok());
        let fills = page.and_then(|page| self.ipc.arena.filling(self.pid, page));
        let (id, offset, left) = match fills {
            Some((id, offset, left)) if addr % PAGE.cast_signed() == 0 => (id, offset, left),
            _ => self.behind(addr)?,
        };
        let length = buf.len().min(usize::try_from(left).unwrap_or(usize::MAX));
        let buf = &mut buf[..length];
        self.vfs.fuse.about(None);
        self.vfs.read(id, offset, buf).map(count)
    }

    /// `nuriteo_map_write`: the program stored `data` at `addr`, to a file it has mapped shared.
    /// What is past the end of the file is lost, as on Linux.
    pub(super) fn map_write(&mut self, addr: i64, data: &[u8]) -> SysResult {
        let (id, offset, left) = self.behind(addr)?;
        if !self.proc().maps.writes(addr.cast_unsigned()) {
            return Err(Errno::EACCES);
        }
        let length = data.len().min(usize::try_from(left).unwrap_or(usize::MAX));
        let now = self.now();
        let written = self.vfs.write_back(id, offset, &data[..length], now)?;
        if written > 0 {
            self.drop_file_privilege(id);
            self.vfs.notify_path(Vnode::Inode(id), inotify::IN_MODIFY);
        }
        Ok(count(written))
    }

    /// `nuriteo_map_path`: the name of the file mapped at `addr`.
    pub(super) fn map_path(&mut self, addr: i64, buf: &mut [u8]) -> SysResult {
        let (id, ..) = self.behind(addr)?;
        let path = self.walker().shown_path(Vnode::Inode(id));
        let length = path.len().min(buf.len());
        buf[..length].copy_from_slice(&path[..length]);
        Ok(count(length))
    }

    /// `nuriteo_map_cuts`: the mappings whose files were made shorter since this was last
    /// asked, as many as there is room for: for each, where the bytes to clear begin, where the pages
    /// past the end do, and where those end.
    pub(super) fn map_cuts(&mut self, out: &mut [u8]) -> SysResult {
        let mut written = 0;
        for record in out.chunks_exact_mut(CUT) {
            let Some(mut cut) = self.proc_mut().maps.take_cut() else {
                break;
            };
            // The memory is every process's that maps the file: one of them clears it.
            if let Some(at) = cut.tail.checked_sub(WINDOW) {
                let page = u32::try_from(at / PAGE).unwrap_or(u32::MAX);
                let first = cut.tail < cut.start && self.ipc.arena.take_tail(page).is_some();
                if !first {
                    cut.tail = cut.start;
                }
            }
            for (bytes, value) in record
                .chunks_exact_mut(8)
                .zip([cut.tail, cut.start, cut.end])
            {
                bytes.copy_from_slice(&value.to_le_bytes());
            }
            written += CUT;
        }
        let pid = self.pid;
        self.sys().settle(pid);
        Ok(count(written))
    }

    /// `nuriteo_map_fresh`: the parts of shared mappings the caller is to read from their files
    /// again, as many as there is room for: for each its addresses, and whether the caller wrote
    /// what is there.
    pub(super) fn map_fresh(&mut self, out: &mut [u8]) -> SysResult {
        let (mut written, task) = (0, self.task);
        for record in out.chunks_exact_mut(CUT) {
            let Some((part, own)) = self.proc_mut().maps.take_fresh(task) else {
                break;
            };
            let fields = [part.start, part.end, u64::from(own)];
            for (bytes, value) in record.chunks_exact_mut(8).zip(fields) {
                bytes.copy_from_slice(&value.to_le_bytes());
            }
            written += CUT;
        }
        let pid = self.pid;
        self.sys().settle(pid);
        Ok(count(written))
    }

    /// The bytes from `from` to `to` of the file `id` were written by a call of the program:
    /// whoever has them mapped shared sees them, the caller before its call returns.
    pub(super) fn show_written(&mut self, id: InodeId, from: u64, to: u64) {
        let file = self.vfs.canon(id);
        let vfs = &*self.vfs;
        let is = |open: &OpenFile| vfs.canon_node(open.kind.vnode()).inode() == Some(file);
        let (pid, task) = (self.pid, self.task);
        let mut told: Vec<Pid> = Vec::new();
        for process in self.tasks.processes_mut() {
            let by = (process.pid == pid).then_some(task);
            if process.maps.wrote((from, to), by, is) {
                told.push(process.pid);
            }
        }
        for pid in told {
            self.sys().settle(pid);
        }
    }

    /// The file mapped at `addr`, where in it that is, and how much of the mapping is left.
    fn behind(&self, addr: i64) -> Result<(InodeId, u64, u64), Errno> {
        let (file, offset, left) = self
            .proc()
            .maps
            .place(addr.cast_unsigned())
            .ok_or(Errno::EFAULT)?;
        match file.kind {
            FileKind::Regular(id) => Ok((id, offset, left)),
            _ => Err(Errno::ENODEV),
        }
    }

    /// Gives the file `id` the size `length`. Who has it mapped loses what is past that.
    pub(super) fn resize(&mut self, id: InodeId, length: u64) -> Result<(), Errno> {
        let now = self.now();
        let before = self.vfs.inode_attr(id).size;
        self.vfs.truncate(id, length, now)?;
        // Of a file that is served the size may be another by now, and was told before.
        if length < before || self.vfs.fuse_of(id.mount).is_some() {
            self.shorten_maps(id, length);
        }
        Ok(())
    }

    /// The file `id` is `length` bytes long: who has it mapped loses what is past that.
    pub(super) fn shorten_maps(&mut self, id: InodeId, length: u64) {
        let file = self.vfs.canon(id);
        self.ipc.arena.shorten(file, length);
        let vfs = &*self.vfs;
        let is = |open: &OpenFile| vfs.canon_node(open.kind.vnode()).inode() == Some(file);
        let told: Vec<Pid> = self
            .tasks
            .processes_mut()
            .filter_map(|process| process.maps.shorten(length, is).then_some(process.pid))
            .collect();
        for pid in told {
            self.sys().settle(pid);
        }
    }

    /// Whether any program may write to `file` through a mapping.
    pub(super) fn is_mapped_to_write(&self, file: InodeId) -> bool {
        let is = |open: &OpenFile| self.vfs.canon_node(open.kind.vnode()).inode() == Some(file);
        self.tasks
            .processes()
            .any(|process| process.maps.may_write(is))
    }

    /// Whether `node` is the file of a program that runs.
    pub(super) fn is_executed(&self, node: Vnode) -> bool {
        let node = self.vfs.canon_node(node);
        let mut programs = self.tasks.processes().filter_map(|process| process.exe);
        programs.any(|exe| self.vfs.canon_node(exe) == node)
    }
}
