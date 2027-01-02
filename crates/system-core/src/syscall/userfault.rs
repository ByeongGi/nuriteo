//! `userfaultfd` and what its `ioctl` requests do in the kernel. The runner puts the pages in
//! place and takes away what the program may do with them (elf/userfault.ts).

use std::cell::RefCell;
use std::rc::Rc;

use super::{CallResult, Cx, Stop, SysResult};
use crate::abi::{
    Cloexec, Errno, Fd, NuriteoUserfaultArgs, NuriteoUserfaultWaitArgs, OpenFlags, open,
};
use crate::file::userfault::{Event, MESSAGE, UserFault, feature, mode};
use crate::file::{FileKind, OpenFile};
use crate::task::caps::cap;
use crate::task::ptrace::MailWork;
use crate::task::settings::Setting;
use crate::task::{Pid, TaskId};
use crate::wait::{Resume, WaitKey};

const UFFD_USER_MODE_ONLY: u32 = 1;

/// What `nuriteo_userfault` does.
const API: u32 = 0;
pub(super) const REGISTER: u32 = 1;
const UNREGISTER: u32 = 2;
const CHECK: u32 = 3;
const WAKE: u32 = 4;
/// Waits until somebody read of what the caller did to its memory.
const SETTLED: u32 = 5;
/// The memory went elsewhere with what is registered of it.
const REMAP: u32 = 6;
/// What the pages hold is about to go.
const REMOVE: u32 = 7;
/// Whether all of it is registered in `PROTECT` mode with nobody to tell of a write.
const ASYNC: u32 = 8;
/// Whether a child's memory is registered as the caller's is.
const FORKS: u32 = 9;
/// Whether the file is the caller's `/proc/<pid>/pagemap`.
const PAGEMAP: u32 = 10;
/// Every userfaultfd of the process.
const ALL: i32 = -1;
/// The one whose request the caller's runner does for another process.
const SERVED: i32 = -2;
/// Of `CHECK`, beside the modes: pages are to be put there.
const CHANGES: u64 = 1 << 8;
/// `UFFD_PAGEFAULT_FLAG_*`.
const FLAG_PROTECTED: u32 = 2;
const FLAG_MINOR: u32 = 4;

/// What `nuriteo_userfault_wait` says of an access.
const AGAIN: i64 = 0;
const UNWATCHED: i64 = 1;
const SIGBUS: i64 = 2;
/// The page may be used as it is.
const PRESENT: i64 = 3;
/// It may be written from now on.
const WRITABLE: i64 = 4;

impl Cx<'_> {
    pub(super) fn userfaultfd(&mut self, flags: i32) -> SysResult {
        let only = flags.cast_unsigned() & UFFD_USER_MODE_ONLY != 0;
        if !only
            && self.setting(Setting::UnprivilegedUserfaultfd) == 0
            && !self.cred().can(cap::SYS_PTRACE)
        {
            return Err(Errno::EPERM);
        }
        self.new_userfault(flags)
    }

    /// What `/dev/userfaultfd` gives whoever could open it, too.
    pub(super) fn new_userfault(&mut self, flags: i32) -> SysResult {
        let flags = flags.cast_unsigned();
        if flags & !(open::O_CLOEXEC | open::O_NONBLOCK | UFFD_USER_MODE_ONLY) != 0 {
            return Err(Errno::EINVAL);
        }
        let file = UserFault::new(
            self.new_file_id(),
            self.pid,
            flags & UFFD_USER_MODE_ONLY != 0,
            flags & open::O_NONBLOCK != 0,
        );
        let file = Rc::new(RefCell::new(file));
        self.proc_mut().watched.add(&file);
        let cloexec = if flags & open::O_CLOEXEC != 0 {
            Cloexec::Close
        } else {
            Cloexec::Keep
        };
        self.install(
            FileKind::UserFault(file),
            OpenFlags::from_bits(open::O_RDWR | (flags & open::O_NONBLOCK)),
            cloexec,
        )
    }

    pub(super) fn userfault(&mut self, a: &NuriteoUserfaultArgs) -> CallResult {
        let start = a.start.cast_unsigned();
        let end = start
            .checked_add(a.length.cast_unsigned())
            .ok_or(Errno::EINVAL)?;
        let arg = a.arg.cast_unsigned();
        if a.fd == ALL {
            return self.every_userfault(a.op, start, end, arg);
        }
        let file = if a.fd == SERVED {
            let desk = self.tasks.trace.desk(self.task);
            desk.and_then(crate::task::ptrace::Desk::serves)
                .ok_or(Errno::EBADF)?
        } else {
            let open = self.file(fd_of(a.fd)?)?;
            match &open.kind {
                FileKind::UserFault(file) => Rc::clone(file),
                FileKind::Proc(_, node, _) if a.op == PAGEMAP && node.is_pagemap() => {
                    // Who looks at another's asks that one's runner, which there is no way to here.
                    let own = node.memory() == Some(self.pid);
                    return if own { Ok(0) } else { Err(Errno::EIO.into()) };
                }
                _ => return Err(Errno::ENOTTY.into()),
            }
        };
        if a.op == API {
            let mut file = file.borrow_mut();
            if arg & !feature::ALL != 0 || file.features.is_some() {
                return Err(Errno::EINVAL.into());
            }
            // Who follows a child has a hold on its memory.
            if arg & feature::EVENT_FORK != 0 && !self.cred().can(cap::SYS_PTRACE) {
                return Err(Errno::EPERM.into());
            }
            file.features = Some(arg);
            return Ok(feature::ALL.cast_signed());
        }
        if file.borrow().features.is_none() {
            return Err(Errno::EINVAL.into());
        }
        if file.borrow().owner != Some(self.pid) {
            return Err(Errno::ESRCH.into());
        }
        match a.op {
            REGISTER => {
                let others = self.proc().watched.files();
                let taken = others
                    .filter(|other| !Rc::ptr_eq(other, &file))
                    .any(|other| other.borrow().meets(start, end));
                if taken {
                    return Err(Errno::EBUSY.into());
                }
                file.borrow_mut().register(start, end, arg)?;
                // The features, which the modes go by.
                let features = file.borrow().features.unwrap_or(0);
                return Ok(features.cast_signed());
            }
            UNREGISTER => {
                file.borrow_mut().forget(start, end);
                self.wake_faults(&file, start, end);
            }
            CHECK => {
                let file = file.borrow();
                if arg & CHANGES != 0 && file.is_changing() {
                    return Err(Errno::EAGAIN.into());
                }
                if !file.covers(start, end, arg & !CHANGES) {
                    return Err(Errno::ENOENT.into());
                }
            }
            WAKE => {
                let watched = &mut self.proc_mut().watched;
                watched.put = watched.put.max(arg);
                self.wake_faults(&file, start, end);
            }
            _ => return Err(Errno::EINVAL.into()),
        }
        Ok(0)
    }

    /// What the process does to its memory, for every userfaultfd it has. Above 0 when the
    /// caller is to wait, by `SETTLED`, until somebody read of it.
    fn every_userfault(&mut self, op: u32, start: u64, end: u64, arg: u64) -> CallResult {
        let files: Vec<_> = self.proc().watched.files().collect();
        let task = self.task;
        let told = std::cell::Cell::new(0);
        let tell = |file: &RefCell<UserFault>, event, woken: &mut Vec<WaitKey>| {
            let mut file = file.borrow_mut();
            file.tell(task, event);
            file.queues.wake_readers(woken);
            told.set(1);
        };
        match op {
            UNREGISTER => {
                for file in files {
                    let met = file.borrow().meets(start, end);
                    if met && file.borrow().has(feature::EVENT_UNMAP) {
                        tell(&file, Event::Unmap { start, end }, self.woken);
                    }
                    file.borrow_mut().forget(start, end);
                    self.wake_faults(&file, start, end);
                }
            }
            REMOVE => {
                for file in files {
                    if !file.borrow().has(feature::EVENT_REMOVE) {
                        continue;
                    }
                    // Each mapping is told of for itself, unlike for `munmap`.
                    let parts = file.borrow().parts(start, end);
                    for (start, end) in parts {
                        tell(&file, Event::Remove { start, end }, self.woken);
                    }
                }
            }
            REMAP => {
                // Where it went, in pages, and above that how many it is long there.
                let (to, grown) = ((arg & 0xffff_ffff) << 12, (arg >> 32) << 12);
                let length = end - start;
                for file in files {
                    let met = file.borrow().meets(start, end);
                    if !met {
                        continue;
                    }
                    if to == start {
                        file.borrow_mut().move_ranges(start, length, to, grown);
                        told.set(1);
                    } else if file.borrow().has(feature::EVENT_REMAP) {
                        file.borrow_mut().move_ranges(start, length, to, grown);
                        let from = start;
                        tell(&file, Event::Remap { from, to, length }, self.woken);
                        // And where it was is unmapped.
                        if file.borrow().has(feature::EVENT_UNMAP) {
                            tell(&file, Event::Unmap { start, end }, self.woken);
                        }
                    }
                    self.wake_faults(&file, start, end);
                }
            }
            ASYNC => {
                let covers = files.iter().any(|file| {
                    let file = file.borrow();
                    file.has(feature::WP_ASYNC) && file.covers(start, end, mode::PROTECT)
                });
                return Ok(i64::from(covers));
            }
            FORKS => {
                let forks = files.iter().any(|file| {
                    let file = file.borrow();
                    file.has(feature::EVENT_FORK) && file.has_ranges()
                });
                return Ok(i64::from(forks));
            }
            SETTLED => {
                if files.iter().any(|file| file.borrow().tells_for(task)) {
                    return Err(Stop::Block(vec![WaitKey::Fault(task)]));
                }
            }
            _ => return Err(Errno::EBADF.into()),
        }
        Ok(told.get())
    }

    /// The child `pid` was made: files that follow it have one of its memory, which who reads of
    /// it is given.
    pub(super) fn userfault_forked(&mut self, pid: Pid) {
        let files: Vec<_> = self.proc().watched.files().collect();
        for file in files {
            let follows = file.borrow().has(feature::EVENT_FORK) && file.borrow().has_ranges();
            if !follows {
                continue;
            }
            let theirs = file.borrow().of_child(self.new_file_id(), pid);
            let theirs = Rc::new(RefCell::new(theirs));
            if let Some(child) = self.tasks.get_mut(pid) {
                child.watched.add(&theirs);
            }
            let mut file = file.borrow_mut();
            file.tell(self.task, Event::Fork(theirs));
            file.queues.wake_readers(self.woken);
        }
    }

    /// An `ioctl` of a userfaultfd that is for the memory of another process: its runner does it.
    /// `reply` has what came of it, an errno below 0 or 0, and the request's fields after.
    pub(super) fn userfault_ask(
        &mut self,
        fd: Fd,
        request: u32,
        data: &[u8],
        reply: &mut [u8],
    ) -> CallResult {
        let open = self.file(fd)?;
        let FileKind::UserFault(file) = &open.kind else {
            return Err(Errno::ENOTTY.into());
        };
        let Some(owner) = file.borrow().owner else {
            return Err(Errno::ESRCH.into());
        };
        if owner == self.pid {
            return Err(Errno::EINVAL.into());
        }
        let task = self.memory_host(owner, TaskId::main(owner));
        let work = MailWork::Userfault {
            file: Rc::clone(file),
            request,
            data: data.to_vec(),
        };
        let answer = self.asked(task, 0, work)?;
        // It ended, or started another program.
        if answer.is_empty() {
            return Err(Errno::ESRCH.into());
        }
        let length = answer.len().min(reply.len());
        reply[..length].copy_from_slice(&answer[..length]);
        Ok(super::count(length))
    }

    /// The file of a child's memory, for who reads that there is the child.
    fn userfault_of_child(&mut self, theirs: &Rc<RefCell<UserFault>>) -> SysResult {
        let nonblocking = theirs.borrow().nonblocking.get();
        let flags = if nonblocking { open::O_NONBLOCK } else { 0 };
        self.install(
            FileKind::UserFault(Rc::clone(theirs)),
            OpenFlags::from_bits(open::O_RDWR | flags),
            Cloexec::Keep,
        )
    }

    fn wake_faults(&mut self, file: &RefCell<UserFault>, start: u64, end: u64) {
        let tasks = file.borrow_mut().wake(start, end);
        self.woken.extend(tasks.into_iter().map(WaitKey::Fault));
    }

    pub(super) fn userfault_wait(&mut self, a: &NuriteoUserfaultWaitArgs) -> CallResult {
        let addr = a.addr.cast_unsigned();
        let watched = &self.proc().watched;
        let Some(file) = watched.at(addr) else {
            return Ok(UNWATCHED);
        };
        let waits = self.state.resume == Resume::Faulted;
        // The runner looked at the page before it asked, and it may have been put there since.
        if !waits && watched.put > a.seen.cast_unsigned() {
            return Ok(AGAIN);
        }
        let mut of = file.borrow_mut();
        let modes = of.modes_at(addr);
        if a.flags & FLAG_PROTECTED != 0 {
            if of.has(feature::WP_ASYNC) {
                return Ok(WRITABLE);
            }
        } else {
            // A page processes share may be there by another's doing, or be only missing where
            // the program asks of those that are there.
            let wanted = if a.flags & FLAG_MINOR == 0 {
                mode::MISSING
            } else {
                mode::MINOR
            };
            if modes & wanted == 0 {
                return Ok(PRESENT);
            }
        }
        if of.has(feature::SIGBUS) || a.inside != 0 && of.user_only {
            return Ok(SIGBUS);
        }
        if waits && !of.awaits(self.task) {
            return Ok(AGAIN);
        }
        if self.state.interrupted {
            of.drop_fault(self.task);
            return Err(Errno::EINTR.into());
        }
        if !waits {
            of.add_fault(self.task, addr, a.flags);
            of.queues.wake_readers(self.woken);
            self.state.resume = Resume::Faulted;
        }
        Err(Stop::Block(vec![WaitKey::Fault(self.task)]))
    }

    pub(super) fn userfault_read(
        &mut self,
        fd: Fd,
        file: &Rc<OpenFile>,
        faults: &RefCell<UserFault>,
        bufs: &mut [&mut [u8]],
    ) -> CallResult {
        let of = faults;
        let mut faults = of.borrow_mut();
        let room = bufs.iter().map(|buf| buf.len()).sum::<usize>() / MESSAGE;
        if faults.features.is_none() || room == 0 {
            return Err(Errno::EINVAL.into());
        }
        let named = |task: crate::task::TaskId| {
            u32::try_from(self.pid_ret(i64::from(task.as_u32()))).unwrap_or(0)
        };
        let mut told = Vec::new();
        while told.len() < room * MESSAGE
            && let Some(message) = faults.next(named)
        {
            told.extend_from_slice(&message);
        }
        drop(faults);
        while told.len() < room * MESSAGE {
            let Some((task, event)) = of.borrow_mut().next_event() else {
                break;
            };
            let child = match &event {
                Event::Fork(theirs) => match self.userfault_of_child(theirs) {
                    Ok(fd) => u32::try_from(fd).unwrap_or(0),
                    Err(errno) => {
                        // Who forked waits until it was read.
                        of.borrow_mut().put_back(task, event);
                        if told.is_empty() {
                            return Err(errno.into());
                        }
                        break;
                    }
                },
                _ => 0,
            };
            self.woken.push(WaitKey::Fault(task));
            told.extend_from_slice(&UserFault::event_message(&event, child));
        }
        let faults = of.borrow();
        if told.is_empty() {
            if file.flags.get().has(open::O_NONBLOCK) {
                return Err(Errno::EAGAIN.into());
            }
            let key = WaitKey::Readable(faults.queues.id);
            drop(faults);
            self.pin(fd, file);
            return Err(Stop::Block(vec![key]));
        }
        super::pipe::scatter(&told, bufs);
        Ok(super::count(told.len()))
    }
}

fn fd_of(fd: i32) -> Result<Fd, Errno> {
    u32::try_from(fd).map(Fd::new).map_err(|_| Errno::EBADF)
}
