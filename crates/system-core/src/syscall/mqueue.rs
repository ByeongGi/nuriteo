//! POSIX message queues: `mq_open`, `mq_unlink`, `mq_timedsend`, `mq_timedreceive`,
//! `mq_notify`, `mq_getsetattr`.
//!
//! A queue lives under its name until it is unlinked and the last descriptor of it closes.
//! The names are files where `mqueue` is mounted, which is nowhere until someone does; those
//! files are read and removed, and not opened as queues.

use std::cell::RefCell;
use std::rc::Rc;

use super::{CallResult, Cx, Stop, SysResult, count};
use crate::abi::{Cloexec, Errno, Fd, OpenFlags, Timespec, open};
use crate::file::mqueue::{
    MESSAGE_SIZE_MOST, MESSAGES_MOST, Mqueue, Notify, PRIORITIES, REMOVED, Told, WOKEN_UP,
};
use crate::file::{FileKind, OpenFile};
use crate::socket::Domain;
use crate::task::caps::cap;
use crate::task::control::Target;
use crate::task::settings::Setting;
use crate::task::signal::{NSIG, Signal, info};
use crate::time;
use crate::wait::WaitKey;

/// The longest name, as a file name.
const NAME_MAX: usize = 255;
/// `struct mq_attr`: flags, the most messages, the largest message, the messages held, each a
/// long, then four reserved.
const ATTR_SIZE: usize = 64;
/// `struct sigevent`: the value, the signal, how to notify.
const SIGEVENT_SIZE: usize = 64;
const SIGEV_SIGNAL: i32 = 0;
const SIGEV_NONE: i32 = 1;
const SIGEV_THREAD: i32 = 2;
/// `si_code` of the signal a queue sends.
const SI_MESGQ: i32 = -3;

fn long(bytes: &[u8], index: usize) -> i64 {
    i64::from_le_bytes(
        bytes[index * 8..index * 8 + 8]
            .try_into()
            .expect("eight bytes"),
    )
}

impl Cx<'_> {
    /// A structure a caller may leave out: no bytes for none, else all `size` of them.
    fn structure(bytes: &[u8], size: usize) -> Result<Option<&[u8]>, Errno> {
        match bytes.len() {
            0 => Ok(None),
            len if len == size => Ok(Some(bytes)),
            _ => Err(Errno::EINVAL),
        }
    }

    fn mqueue(&self, fd: Fd) -> Result<(Rc<OpenFile>, Rc<RefCell<Mqueue>>), Errno> {
        let file = self.file(fd)?;
        let FileKind::Mqueue(queue) = &file.kind else {
            return Err(Errno::EBADF);
        };
        let queue = Rc::clone(queue);
        Ok((file, queue))
    }

    /// `mq_open`. The name comes without the slash the C library takes off.
    pub(super) fn mq_open(
        &mut self,
        name: &[u8],
        flags: OpenFlags,
        mode: u32,
        attr: &[u8],
    ) -> SysResult {
        let attr = Self::structure(attr, ATTR_SIZE)?;
        if name.contains(&b'/') {
            return Err(Errno::EACCES);
        }
        if name.is_empty() || name == b"." || name == b".." {
            return Err(Errno::ENOENT);
        }
        if name.len() > NAME_MAX {
            return Err(Errno::ENAMETOOLONG);
        }
        let cred = self.fs_cred();
        let access = flags.bits() & open::O_ACCMODE;
        let (read, write) = match access {
            open::O_RDONLY => (true, false),
            open::O_WRONLY => (false, true),
            open::O_RDWR => (true, true),
            _ => return Err(Errno::EINVAL),
        };
        let queue = match self.vfs.mqueues.get(&(self.me().ns.ipc.ino, name.to_vec())) {
            Some(_) if flags.has(open::O_CREAT) && flags.has(open::O_EXCL) => {
                return Err(Errno::EEXIST);
            }
            Some(queue) => {
                if !queue.borrow().permits(&cred, read, write) {
                    return Err(Errno::EACCES);
                }
                Rc::clone(queue)
            }
            None if !flags.has(open::O_CREAT) => return Err(Errno::ENOENT),
            None => self.new_queue(self.me().ns.ipc.ino, name, attr, mode)?,
        };
        let status = access | (flags.bits() & open::O_NONBLOCK);
        // As Linux, the descriptor closes on exec whatever was asked.
        self.install(
            FileKind::Mqueue(queue),
            OpenFlags::from_bits(status),
            Cloexec::Close,
        )
    }

    /// Makes the queue `name` in the IPC namespace `ns`, as large as `attr` asks or by default.
    fn new_queue(
        &mut self,
        ns: u64,
        name: &[u8],
        attr: Option<&[u8]>,
        mode: u32,
    ) -> Result<Rc<RefCell<Mqueue>>, Errno> {
        // One that ended while its queues are mounted has no more made.
        if self.vfs.ended_queues.contains(&ns) {
            return Err(Errno::EACCES);
        }
        let cred = self.fs_cred();
        let there = self.vfs.mqueues.keys().filter(|(of, _)| *of == ns);
        if there.count() >= self.size_of(Setting::MqQueues) && !cred.can(cap::SYS_RESOURCE) {
            return Err(Errno::ENOSPC);
        }
        let messages = self.size_of(Setting::MqMessages);
        let message = self.size_of(Setting::MqSize);
        let (capacity, size) = match attr {
            None => (
                self.size_of(Setting::MqMessagesDefault).min(messages),
                self.size_of(Setting::MqSizeDefault).min(message),
            ),
            Some(attr) => {
                let privileged = cred.can(cap::SYS_RESOURCE);
                let most = if privileged {
                    (MESSAGES_MOST, MESSAGE_SIZE_MOST)
                } else {
                    (messages, message)
                };
                let asked = |index| usize::try_from(long(attr, index)).ok().filter(|n| *n > 0);
                match (asked(1), asked(2)) {
                    (Some(capacity), Some(size)) if capacity <= most.0 && size <= most.1 => {
                        (capacity, size)
                    }
                    _ => return Err(Errno::EINVAL),
                }
            }
        };
        let id = self.new_file_id();
        let mode = mode & 0o777 & !self.proc().place.umask.get().bits();
        let queue = Rc::new(RefCell::new(Mqueue::new(id, capacity, size, &cred, mode)));
        self.vfs
            .mqueues
            .insert((ns, name.to_vec()), Rc::clone(&queue));
        Ok(queue)
    }

    /// `open` with `O_CREAT` of a name there is not in a mounted `mqueue`: a queue of the
    /// size a queue has when none is asked for, open as one.
    pub(super) fn create_queue(
        &mut self,
        ns: u64,
        name: &[u8],
        flags: OpenFlags,
        mode: u32,
    ) -> SysResult {
        let queue = self.new_queue(ns, name, None, mode)?;
        let kept = flags.bits() & (open::O_ACCMODE | open::O_NONBLOCK);
        let cloexec = if flags.has(open::O_CLOEXEC) {
            Cloexec::Close
        } else {
            Cloexec::Keep
        };
        self.install(FileKind::Mqueue(queue), OpenFlags::from_bits(kept), cloexec)
    }

    /// `mq_unlink`: by the owner of the queue, as a file is removed from a sticky directory.
    pub(super) fn mq_unlink(&mut self, name: &[u8]) -> SysResult {
        if name.len() > NAME_MAX {
            return Err(Errno::ENAMETOOLONG);
        }
        self.unlink_queue(self.me().ns.ipc.ino, name)
    }

    /// Removes the queue `name` of the IPC namespace `ns`.
    pub(super) fn unlink_queue(&mut self, ns: u64, name: &[u8]) -> SysResult {
        let cred = self.fs_cred();
        let named = (ns, name.to_vec());
        let queue = self.vfs.mqueues.get(&named).ok_or(Errno::ENOENT)?;
        if !cred.owns(queue.borrow().uid) {
            return Err(Errno::EACCES);
        }
        self.vfs.mqueues.remove(&named);
        Ok(0)
    }

    /// Waits on `key` for the queue to change, until the absolute wall-clock `timeout`.
    fn mq_wait(
        &mut self,
        fd: Fd,
        file: &Rc<OpenFile>,
        key: WaitKey,
        timeout: Option<Timespec>,
    ) -> Stop {
        if file.flags.get().has(open::O_NONBLOCK) {
            return Errno::EAGAIN.into();
        }
        if let Some(until) = timeout
            && self.state.deadline.is_none()
        {
            let now = self.host.monotonic();
            self.state.deadline = Some(time::add(now, time::remaining(until, self.now())));
        }
        if self.expired() {
            return Errno::ETIMEDOUT.into();
        }
        if self.state.interrupted {
            return Errno::EINTR.into();
        }
        self.pin(fd, file);
        Stop::Block(vec![key])
    }

    pub(super) fn mq_timedsend(
        &mut self,
        fd: Fd,
        data: &[u8],
        priority: u32,
        timeout: Option<Timespec>,
    ) -> CallResult {
        let (file, queue) = self.mqueue(fd)?;
        if !file.access().writable() {
            return Err(Errno::EBADF.into());
        }
        if priority >= PRIORITIES {
            return Err(Errno::EINVAL.into());
        }
        let timeout = timeout.map(time::valid).transpose();
        let mut q = queue.borrow_mut();
        if data.len() > q.message_size {
            return Err(Errno::EMSGSIZE.into());
        }
        if q.full() {
            let key = WaitKey::Writable(q.queues.id);
            drop(q);
            // A time that is no time matters only to a call that would wait, as on Linux.
            return Err(self.mq_wait(fd, &file, key, timeout?));
        }
        let was_empty = q.len() == 0;
        q.push(priority, data.to_vec());
        q.queues.wake_readers(self.woken);
        // Whoever registered is told once, unless a receiver was waiting for the message.
        let tasks = &*self.tasks;
        q.receivers.retain(|task| tasks.task(*task).is_some());
        let told = if was_empty && q.receivers.is_empty() {
            q.notify.take()
        } else {
            None
        };
        drop(q);
        if let Some(Notify { how, .. }) = &told {
            self.mq_tell(how, WOKEN_UP);
        }
        if let Some(Notify {
            pid,
            how: Told::Signal { signal, value },
        }) = told
            && let Some(signal) = Signal::new(signal)
        {
            let mut sent = info(signal, SI_MESGQ, self.pid.as_u32(), self.cred().ruid);
            let bytes = value.to_le_bytes();
            sent.si_status = i32::from_le_bytes(bytes[..4].try_into().expect("four bytes"));
            sent.si_value_high = i32::from_le_bytes(bytes[4..].try_into().expect("four bytes"));
            self.sys().send(Target::Process(pid), signal, sent);
        }
        Ok(0)
    }

    pub(super) fn mq_timedreceive(
        &mut self,
        fd: Fd,
        out: &mut [u8],
        priority: Option<&mut [u8]>,
        timeout: Option<Timespec>,
    ) -> CallResult {
        let (file, queue) = self.mqueue(fd)?;
        if !file.access().readable() {
            return Err(Errno::EBADF.into());
        }
        let timeout = timeout.map(time::valid).transpose();
        let me = self.task;
        let mut q = queue.borrow_mut();
        q.receivers.retain(|task| *task != me);
        if out.len() < q.message_size {
            return Err(Errno::EMSGSIZE.into());
        }
        let Some((sent_with, data)) = q.pop() else {
            let key = WaitKey::Readable(q.queues.id);
            drop(q);
            let stop = self.mq_wait(fd, &file, key, timeout?);
            if matches!(stop, Stop::Block(_)) {
                queue.borrow_mut().receivers.push(me);
            }
            return Err(stop);
        };
        q.queues.wake_writers(self.woken);
        out[..data.len()].copy_from_slice(&data);
        if let Some(priority) = priority {
            priority.copy_from_slice(&sent_with.to_le_bytes());
        }
        Ok(count(data.len()))
    }

    /// `mq_notify`: one process registers to be told, once, of a message arriving on the empty
    /// queue; with no event the caller's registration is removed. For notification by a thread
    /// (`SIGEV_THREAD`) the event is followed by the cookie its value points at, and its signal
    /// is a netlink socket.
    pub(super) fn mq_notify(&mut self, fd: Fd, event: &[u8]) -> SysResult {
        let (event, cookie) = event.split_at(event.len().min(SIGEVENT_SIZE));
        let event = Self::structure(event, SIGEVENT_SIZE)?;
        let (_, queue) = self.mqueue(fd)?;
        let pid = self.pid;
        let mut q = queue.borrow_mut();
        // A registration of a process that is gone is no registration.
        if q.notify
            .as_ref()
            .is_some_and(|held| self.tasks.get(held.pid).is_none())
        {
            q.notify = None;
        }
        let Some(event) = event else {
            let mine = q.notify.take_if(|held| held.pid == pid);
            drop(q);
            if let Some(Notify { how, .. }) = mine {
                self.mq_tell(&how, REMOVED);
            }
            return Ok(0);
        };
        let value = u64::from_le_bytes(event[..8].try_into().expect("eight bytes"));
        let number = i32::from_le_bytes(event[8..12].try_into().expect("four bytes"));
        let how = match i32::from_le_bytes(event[12..16].try_into().expect("four bytes")) {
            SIGEV_NONE => Told::Not,
            SIGEV_SIGNAL => {
                if !(1..=NSIG.cast_signed()).contains(&number) {
                    return Err(Errno::EINVAL);
                }
                Told::Signal {
                    signal: number,
                    value,
                }
            }
            SIGEV_THREAD => {
                let cookie = cookie.try_into().map_err(|_| Errno::EINVAL)?;
                let fd = u32::try_from(number).map_err(|_| Errno::EBADF)?;
                let (_, sock) = self.socket_of(Fd::new(fd))?;
                if sock.borrow().domain != Domain::Netlink {
                    return Err(Errno::EINVAL);
                }
                Told::Socket { sock, cookie }
            }
            _ => return Err(Errno::EINVAL),
        };
        if q.notify.is_some() {
            return Err(Errno::EBUSY);
        }
        q.notify = Some(Notify { pid, how });
        Ok(0)
    }

    /// Tells the thread that waits for word of a queue; a signal is sent apart.
    fn mq_tell(&mut self, how: &Told, what: u8) {
        if let Told::Socket { sock, cookie } = how {
            let mut cookie = cookie.to_vec();
            cookie[31] = what;
            self.netlink_tell(sock, cookie);
        }
    }

    /// `mq_getsetattr`: the attributes, of which only `O_NONBLOCK` of the descriptor changes.
    pub(super) fn mq_getsetattr(
        &mut self,
        fd: Fd,
        new: &[u8],
        old: Option<&mut [u8]>,
    ) -> SysResult {
        let new = Self::structure(new, ATTR_SIZE)?;
        let (file, queue) = self.mqueue(fd)?;
        if let Some(new) = new
            && long(new, 0) & !i64::from(open::O_NONBLOCK) != 0
        {
            return Err(Errno::EINVAL);
        }
        let flags = file.flags.get().bits();
        if let Some(old) = old {
            let q = queue.borrow();
            old.fill(0);
            let fields = [
                i64::from(flags & open::O_NONBLOCK),
                q.capacity.cast_signed() as i64,
                q.message_size.cast_signed() as i64,
                q.len().cast_signed() as i64,
            ];
            for (index, field) in fields.iter().enumerate() {
                old[index * 8..index * 8 + 8].copy_from_slice(&field.to_le_bytes());
            }
        }
        if let Some(new) = new {
            let nonblock = low(long(new, 0)) & open::O_NONBLOCK;
            file.flags
                .set(OpenFlags::from_bits((flags & !open::O_NONBLOCK) | nonblock));
        }
        Ok(0)
    }
}

fn low(value: i64) -> u32 {
    u32::try_from(value & i64::from(u32::MAX)).expect("masked to 32 bits")
}
