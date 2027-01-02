//! `pipe2` and the blocking read and write paths every file kind goes through.

use std::cell::RefCell;
use std::rc::Rc;

use super::{CallResult, Cx, Stop, SysResult, count};
use crate::abi::{Errno, Fd, NuriteoSpliceArgs, OpenFlags, PipeFlags, epoll, open};
use crate::file::pipe::{DEFAULT_SLOTS, FEW_SLOTS, PAGE, Pipe};
use crate::file::{FileKind, OpenFile};
use crate::task::caps::cap;
use crate::task::settings::Setting;
use crate::wait::{Resume, WaitKey};

const SPLICE_F_NONBLOCK: u32 = 2;

impl Cx<'_> {
    /// The buffers of every pipe of the caller's user; 0 for root, whom no limit holds.
    fn pipe_pages(&self) -> usize {
        let cred = self.cred();
        if cred.can(cap::SYS_RESOURCE) || cred.can(cap::SYS_ADMIN) {
            return 0;
        }
        self.vfs.pipe_pages(cred.uid)
    }

    /// Whether `pages`, as [`Self::pipe_pages`] counts them, are more than a limit; 0 is none.
    fn pipe_pages_past(&self, limit: Setting, pages: usize) -> bool {
        let cred = self.cred();
        let held = !cred.can(cap::SYS_RESOURCE) && !cred.can(cap::SYS_ADMIN);
        let most = self.size_of(limit);
        held && most != 0 && pages > most
    }

    /// The buffers a new pipe has, as Linux `alloc_pipe_info`: fewer for a user whose pipes
    /// have many, or where `fs.pipe-max-size` is less.
    pub(super) fn slots_of_a_pipe(&self) -> Result<usize, Errno> {
        let most = self.size_of(Setting::PipeMaxSize);
        let mut slots = DEFAULT_SLOTS;
        if slots * PAGE > most && !self.cred().can(cap::SYS_RESOURCE) {
            slots = most / PAGE;
        }
        let there = self.pipe_pages();
        if self.pipe_pages_past(Setting::PipePagesSoft, there + slots) {
            slots = slots.min(FEW_SLOTS);
        }
        if self.pipe_pages_past(Setting::PipePagesHard, there + slots) {
            return Err(Errno::ENFILE);
        }
        Ok(slots)
    }

    pub(super) fn pipe2(&mut self, out: &mut [u8], flags: PipeFlags) -> SysResult {
        let id = self.new_file_id();
        let now = self.now();
        let slots = self.slots_of_a_pipe()?;
        let ino = self.vfs.new_pipe_inode(&self.fs_cred(), now);
        let mut pipe = Pipe::new(id, ino);
        pipe.set_slots(slots);
        let pipe = Rc::new(RefCell::new(pipe));
        self.vfs.pipe_inode_mut(ino).pipe = Rc::downgrade(&pipe);
        let nonblock = flags.bits() & open::O_NONBLOCK;
        let read = self.install(
            FileKind::PipeRead(Rc::clone(&pipe), None),
            OpenFlags::from_bits(open::O_RDONLY | nonblock),
            flags.cloexec(),
        )?;
        let write = match self.install(
            FileKind::PipeWrite(pipe),
            OpenFlags::from_bits(open::O_WRONLY | (flags.bits() & open::O_DIRECT) | nonblock),
            flags.cloexec(),
        ) {
            Ok(fd) => fd,
            Err(errno) => {
                self.close(fd_of(read))?;
                return Err(errno);
            }
        };
        for (slot, fd) in out.chunks_exact_mut(4).zip([read, write]) {
            let fd = i32::try_from(fd).expect("descriptors fit in i32");
            slot.copy_from_slice(&fd.to_le_bytes());
        }
        Ok(0)
    }

    /// `read` and `readv`: pipes may block; every other kind finishes at once.
    pub(super) fn read_blocking(&mut self, fd: Fd, bufs: &mut [&mut [u8]]) -> CallResult {
        let file = self.file(fd)?;
        let pipe = match &file.kind {
            FileKind::PipeRead(pipe, _) | FileKind::PipeBoth(pipe) => pipe,
            FileKind::EventFd(_) if bufs.is_empty() => return Ok(self.readv(fd, bufs, None)?),
            FileKind::EventFd(eventfd) => return self.eventfd_read(fd, &file, eventfd, bufs),
            FileKind::UserFault(faults) => return self.userfault_read(fd, &file, faults, bufs),
            FileKind::TimerFd(timer) => return self.timerfd_read(fd, &file, timer, bufs),
            FileKind::SignalFd(signals) => return self.signalfd_read(fd, &file, signals, bufs),
            FileKind::PidFd(_) | FileKind::Landlock(_) | FileKind::Ns(_) | FileKind::Bpf(_) => {
                return Err(Errno::EINVAL.into());
            }
            FileKind::FsContext(context) => {
                let message = context.borrow_mut().messages.pop_front();
                let message = message.ok_or(Errno::ENODATA)?;
                let room: usize = bufs.iter().map(|buf| buf.len()).sum();
                scatter(message.as_bytes(), bufs);
                return Ok(count(message.len().min(room)));
            }
            FileKind::Perf(event) => return Ok(self.perf_read(event, bufs)?),
            FileKind::Fuse(_, device) => return self.serve_read(fd, &file, device, bufs),
            FileKind::Inotify(inotify) => return self.inotify_read(fd, &file, inotify, bufs),
            FileKind::Fanotify(group) => return self.fanotify_read(fd, &file, group, bufs),
            FileKind::Tun(_, tun) => return self.tun_read(fd, &file, tun, bufs),
            // A read of nothing is nothing, where a `recv` of nothing waits for something.
            FileKind::Socket(_) if bufs.iter().all(|buf| buf.is_empty()) => return Ok(0),
            FileKind::Socket(_) => {
                let received = self.sock_recv(fd, bufs, 0)?;
                for file in received.fds {
                    self.sys().release(file);
                }
                return Ok(received.ret);
            }
            FileKind::PtyMaster(..) | FileKind::PtySlave(..) if bufs.is_empty() => return Ok(0),
            FileKind::PtyMaster(..) | FileKind::PtySlave(..) => {
                if !file.access().readable() {
                    return Err(Errno::EBADF.into());
                }
                return self.tty_read(fd, &file, bufs);
            }
            FileKind::Proc(_, node, _) if let Some(pid) = node.memory() => {
                return self.read_memory(fd, pid, bufs, None);
            }
            _ => return Ok(self.readv(fd, bufs, None)?),
        };
        let want: usize = bufs.iter().map(|buf| buf.len()).sum();
        if want == 0 {
            return Ok(0);
        }
        let ready = file.kind.poll();
        let mut pipe = pipe.borrow_mut();
        if ready & epoll::EPOLLIN != 0 {
            let was_full = pipe.is_full();
            let data = pipe.read(want);
            scatter(&data, bufs);
            if was_full {
                pipe.queues.wake_writers(self.woken);
            }
            if self.state.parked && !pipe.is_empty() {
                pipe.queues.wake_readers(self.woken);
            }
            let now = self.now();
            self.vfs.pipe_inode_mut(pipe.ino).atime = now;
            return Ok(count(data.len()));
        }
        // To `poll` a writer that never was has not hung up, and to `read` it is the end.
        if pipe.writers == 0 {
            return Ok(0);
        }
        if file.flags.get().has(open::O_NONBLOCK) {
            return Err(Errno::EAGAIN.into());
        }
        let key = WaitKey::Readable(pipe.queues.id);
        drop(pipe);
        self.pin(fd, &file);
        Err(Stop::Block(vec![key]))
    }

    /// `write` and `writev`: a blocking write to a pipe commits what fits, parks, and finishes
    /// with the full count once everything is written.
    pub(super) fn write_blocking(&mut self, fd: Fd, bufs: &[&[u8]]) -> CallResult {
        let file = self.file(fd)?;
        let pipe = match &file.kind {
            FileKind::PipeWrite(pipe) | FileKind::PipeBoth(pipe) => pipe,
            FileKind::EventFd(eventfd) => return self.eventfd_write(fd, &file, eventfd, bufs),
            FileKind::Fanotify(group) => return Ok(self.fanotify_write(group, bufs)?),
            FileKind::Fuse(_, device) => return Ok(Self::serve_write(&file, device, bufs)?),
            FileKind::TimerFd(_)
            | FileKind::UserFault(_)
            | FileKind::SignalFd(_)
            | FileKind::PidFd(_)
            | FileKind::Perf(_)
            | FileKind::Ring(_)
            | FileKind::Landlock(_)
            | FileKind::FsContext(_)
            | FileKind::Bpf(_)
            | FileKind::Ns(_) => {
                return Err(Errno::EINVAL.into());
            }
            FileKind::Tun(_, tun) => return Ok(count(self.tun_write(&file, tun, bufs)?)),
            FileKind::Socket(_) => return self.sock_send(fd, bufs, 0, None, &[]),
            FileKind::PtyMaster(..) | FileKind::PtySlave(..) => {
                if !file.access().writable() {
                    return Err(Errno::EBADF.into());
                }
                if bufs.iter().all(|buf| buf.is_empty()) {
                    return Ok(0);
                }
                return self.tty_write(fd, &file, bufs);
            }
            FileKind::Proc(_, node, _) if let Some(pid) = node.memory() => {
                return self.write_memory(fd, pid, bufs, None);
            }
            _ => return Ok(self.writev(fd, bufs, None)?),
        };
        let data = bufs.concat();
        if data.is_empty() {
            return Ok(0);
        }
        let mut pipe = pipe.borrow_mut();
        let mut done = match self.state.resume {
            Resume::Fresh => 0,
            Resume::Written { done } => done,
            Resume::Connecting
            | Resume::Asked
            | Resume::Fenced { .. }
            | Resume::Faulted
            | Resume::Submitted { .. } => {
                unreachable!("pipes never connect")
            }
        };
        let start = done;
        let fresh = !self.state.parked;
        if fresh {
            if pipe.readers == 0 {
                self.raise_sigpipe();
                return Err(Errno::EPIPE.into());
            }
            done += pipe.merge(&data, data.len());
        }
        let packet = file.flags.get().has(open::O_DIRECT);
        if pipe.readers == 0 {
            self.raise_sigpipe();
        } else {
            done += pipe.fill(&data[done..], packet);
            if done < data.len() && !file.flags.get().has(open::O_NONBLOCK) {
                if done > start {
                    pipe.queues.wake_readers(self.woken);
                }
                let key = WaitKey::Writable(pipe.queues.id);
                drop(pipe);
                self.state.resume = Resume::Written { done };
                self.pin(fd, &file);
                return Err(Stop::Block(vec![key]));
            }
        }
        if done == 0 {
            return Err(if pipe.readers == 0 {
                Errno::EPIPE
            } else {
                Errno::EAGAIN
            }
            .into());
        }
        pipe.queues.wake_readers(self.woken);
        if !fresh && !pipe.is_full() {
            pipe.queues.wake_writers(self.woken);
        }
        let now = self.now();
        let inode = self.vfs.pipe_inode_mut(pipe.ino);
        inode.mtime = now;
        inode.ctime = now;
        Ok(count(done))
    }

    /// `tee`: copies up to `len` bytes of what the pipe `source` holds into the pipe `target`.
    /// The bytes stay in `source`. Linux shares the pages; a program sees the same.
    pub(super) fn tee(&mut self, source: Fd, target: Fd, len: i64, flags: u32) -> CallResult {
        const SPLICE_F_ALL: u32 = 0xf;
        if flags & !SPLICE_F_ALL != 0 {
            return Err(Errno::EINVAL.into());
        }
        let Ok(len) = usize::try_from(len) else {
            return Err(Errno::EINVAL.into());
        };
        if len == 0 {
            return Ok(0);
        }
        let (from_file, to_file) = (self.file(source)?, self.file(target)?);
        if !from_file.access().readable() || !to_file.access().writable() {
            return Err(Errno::EBADF.into());
        }
        let pipe_of = |file: &OpenFile| match &file.kind {
            FileKind::PipeRead(pipe, _) | FileKind::PipeWrite(pipe) | FileKind::PipeBoth(pipe) => {
                Some(Rc::clone(pipe))
            }
            _ => None,
        };
        let (Some(from), Some(to)) = (pipe_of(&from_file), pipe_of(&to_file)) else {
            return Err(Errno::EINVAL.into());
        };
        if Rc::ptr_eq(&from, &to) {
            return Err(Errno::EINVAL.into());
        }
        let waits = flags & SPLICE_F_NONBLOCK == 0
            && !from_file.flags.get().has(open::O_NONBLOCK)
            && !to_file.flags.get().has(open::O_NONBLOCK);
        let (from, mut to) = (from.borrow(), to.borrow_mut());
        if from.is_empty() {
            if from.writers == 0 {
                return Ok(0);
            }
            if !waits {
                return Err(Errno::EAGAIN.into());
            }
            let key = WaitKey::Readable(from.queues.id);
            drop((from, to));
            self.pin(source, &from_file);
            return Err(Stop::Block(vec![key]));
        }
        if to.readers == 0 {
            drop((from, to));
            self.raise_sigpipe();
            return Err(Errno::EPIPE.into());
        }
        if to.is_full() {
            if !waits {
                return Err(Errno::EAGAIN.into());
            }
            let key = WaitKey::Writable(to.queues.id);
            drop((from, to));
            self.pin(target, &to_file);
            return Err(Stop::Block(vec![key]));
        }
        let copied = to.fill(&from.peek(len), false);
        to.queues.wake_readers(self.woken);
        let now = self.now();
        let inode = self.vfs.pipe_inode_mut(to.ino);
        inode.mtime = now;
        inode.ctime = now;
        Ok(count(copied))
    }

    /// `nuriteo_pipe_room`: what the pipe takes at once, for who reads something to put there.
    pub(super) fn pipe_room(&mut self, fd: Fd, flags: u32) -> CallResult {
        let file = self.file(fd)?;
        let (FileKind::PipeWrite(pipe) | FileKind::PipeBoth(pipe)) = &file.kind else {
            return Err(Errno::EBADF.into());
        };
        let pipe = pipe.borrow();
        if pipe.readers == 0 {
            return Ok(count(pipe.capacity()));
        }
        if !pipe.is_full() {
            return Ok(count(pipe.room()));
        }
        if flags & SPLICE_F_NONBLOCK != 0 || file.flags.get().has(open::O_NONBLOCK) {
            return Err(Errno::EAGAIN.into());
        }
        let key = WaitKey::Writable(pipe.queues.id);
        drop(pipe);
        self.pin(fd, &file);
        Err(Stop::Block(vec![key]))
    }

    /// `nuriteo_splice`: what the pipe `source` holds goes to `target`. It leaves the pipe when
    /// `target` has taken it, so none is lost where that takes less.
    pub(super) fn splice(&mut self, a: &NuriteoSpliceArgs) -> CallResult {
        let file = self.file(a.source)?;
        let (FileKind::PipeRead(pipe, _) | FileKind::PipeBoth(pipe)) = &file.kind else {
            return Err(Errno::EINVAL.into());
        };
        // What comes out of a pipe does not go back into it.
        if let FileKind::PipeWrite(to) | FileKind::PipeBoth(to) = &self.file(a.target)?.kind
            && Rc::ptr_eq(pipe, to)
        {
            return Err(Errno::EINVAL.into());
        }
        let asked = a.flags & SPLICE_F_NONBLOCK != 0;
        let data = {
            let pipe = pipe.borrow();
            if pipe.is_empty() && pipe.writers == 0 {
                return Ok(0);
            }
            if pipe.is_empty() {
                if asked || file.flags.get().has(open::O_NONBLOCK) {
                    return Err(Errno::EAGAIN.into());
                }
                let key = WaitKey::Readable(pipe.queues.id);
                drop(pipe);
                self.pin(a.source, &file);
                return Err(Stop::Block(vec![key]));
            }
            pipe.peek(usize::try_from(a.length).unwrap_or(0))
        };
        let wrote = if a.offset >= 0 {
            self.writev(a.target, &[&data], Some(a.offset))
                .map_err(Stop::from)
        } else {
            self.write_blocking(a.target, &[&data])
        };
        let done = match wrote {
            Ok(done) => usize::try_from(done).unwrap_or(0),
            // Part of it is there: that is what is told, and the rest stays in the pipe.
            Err(Stop::Block(keys)) => match self.written() {
                0 if asked => return Err(Errno::EAGAIN.into()),
                0 => return Err(Stop::Block(keys)),
                done => done,
            },
            Err(stop) => return Err(stop),
        };
        let mut pipe = pipe.borrow_mut();
        pipe.consume(done);
        pipe.queues.wake_writers(self.woken);
        Ok(count(done))
    }

    /// `FIONREAD` on a pipe: unread bytes.
    pub(super) fn pipe_unread(file: &OpenFile) -> Option<usize> {
        match &file.kind {
            FileKind::PipeRead(pipe, _) | FileKind::PipeWrite(pipe) | FileKind::PipeBoth(pipe) => {
                Some(pipe.borrow().len())
            }
            _ => None,
        }
    }

    /// `F_GETPIPE_SZ` and `F_SETPIPE_SZ`.
    pub(super) fn pipe_size(&mut self, file: &OpenFile, size: Option<u32>) -> SysResult {
        let (FileKind::PipeRead(pipe, _) | FileKind::PipeWrite(pipe) | FileKind::PipeBoth(pipe)) =
            &file.kind
        else {
            return Err(Errno::EBADF);
        };
        // What the user has in other pipes, which is asked before this one is borrowed.
        let there = match size {
            Some(_) => self.pipe_pages(),
            None => 0,
        };
        let mut pipe = pipe.borrow_mut();
        let bytes = match size {
            None => pipe.capacity(),
            Some(size) => {
                let now = pipe.slots();
                let bytes = pipe.resize(size, |slots| {
                    let most = self.size_of(Setting::PipeMaxSize);
                    (slots * PAGE <= most || self.cred().can(cap::SYS_RESOURCE))
                        && !self.pipe_pages_past(Setting::PipePagesSoft, there + slots - now)
                        && !self.pipe_pages_past(Setting::PipePagesHard, there + slots - now)
                })?;
                pipe.queues.wake_writers(self.woken);
                bytes
            }
        };
        Ok(count(bytes))
    }
}

/// Copies `data` across `bufs` in order.
pub(super) fn scatter(mut data: &[u8], bufs: &mut [&mut [u8]]) {
    for buf in bufs {
        let n = buf.len().min(data.len());
        buf[..n].copy_from_slice(&data[..n]);
        data = &data[n..];
    }
}

fn fd_of(raw: i64) -> Fd {
    Fd::new(u32::try_from(raw).expect("installed descriptors are small"))
}

#[cfg(test)]
mod tests {
    use super::scatter;

    #[test]
    fn scatter_fills_buffers_in_order() {
        let (mut a, mut b) = ([0; 2], [0; 3]);
        scatter(b"abcd", &mut [&mut a, &mut b]);
        assert_eq!((&a, &b), (b"ab", &[b'c', b'd', 0]));
    }
}
