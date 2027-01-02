//! Readiness: `ppoll`, epoll, and eventfd.

use std::cell::RefCell;
use std::rc::Rc;

use super::{CallResult, Cx, Stop, SysResult, count};
use crate::abi::{
    EpollCreateFlags, EpollEvent, Errno, EventFdFlags, Fd, OpenFlags, Pollfd, Timespec, epoll,
    eventfd, open, poll,
};
use crate::file::epoll::{EXCLUSIVE_OK, Epoll};
use crate::file::eventfd::EventFd;
use crate::file::{FileKind, OpenFile};
use crate::time;
use crate::wait::WaitKey;

/// Most events one `epoll_wait` may ask for, as Linux `EP_MAX_EVENTS`.
const MAX_EVENTS: i32 = i32::MAX / 16;

impl Cx<'_> {
    pub(super) fn eventfd2(&mut self, initval: u32, flags: EventFdFlags) -> SysResult {
        let id = self.new_file_id();
        let semaphore = flags.has(eventfd::EFD_SEMAPHORE);
        let eventfd = EventFd::new(id, u64::from(initval), semaphore);
        let status = open::O_RDWR | (flags.bits() & open::O_NONBLOCK);
        self.install(
            FileKind::EventFd(Rc::new(RefCell::new(eventfd))),
            OpenFlags::from_bits(status),
            flags.cloexec(),
        )
    }

    /// `read` of an eventfd: eight bytes of count once the count is not zero.
    pub(super) fn eventfd_read(
        &mut self,
        fd: Fd,
        file: &Rc<OpenFile>,
        eventfd: &RefCell<EventFd>,
        bufs: &mut [&mut [u8]],
    ) -> CallResult {
        if bufs.iter().map(|buf| buf.len()).sum::<usize>() < 8 {
            return Err(Errno::EINVAL.into());
        }
        let mut eventfd = eventfd.borrow_mut();
        if eventfd.poll() & epoll::EPOLLIN == 0 {
            if file.flags.get().has(open::O_NONBLOCK) {
                return Err(Errno::EAGAIN.into());
            }
            let key = WaitKey::Readable(eventfd.queues.id);
            drop(eventfd);
            self.pin(fd, file);
            return Err(Stop::Block(vec![key]));
        }
        let value = eventfd.take();
        eventfd.queues.wake_writers(self.woken);
        super::pipe::scatter(&value.to_le_bytes(), bufs);
        Ok(8)
    }

    /// `write` and `writev` of an eventfd: each buffer is one write, as Linux loops over the
    /// vector for files without `write_iter`; a later buffer that fails ends the call.
    pub(super) fn eventfd_write(
        &mut self,
        fd: Fd,
        file: &Rc<OpenFile>,
        eventfd: &RefCell<EventFd>,
        bufs: &[&[u8]],
    ) -> CallResult {
        let mut done = 0;
        for buf in bufs {
            match self.eventfd_add(fd, file, eventfd, buf) {
                Ok(n) => done += n,
                Err(stop) if done == 0 => return Err(stop),
                Err(_) => break,
            }
        }
        Ok(done)
    }

    /// One write of an eventfd: exactly eight bytes, added to the count, waiting while the sum
    /// would pass the largest count.
    fn eventfd_add(
        &mut self,
        fd: Fd,
        file: &Rc<OpenFile>,
        eventfd: &RefCell<EventFd>,
        data: &[u8],
    ) -> CallResult {
        let Ok(bytes) = <[u8; 8]>::try_from(data) else {
            return Err(Errno::EINVAL.into());
        };
        let value = u64::from_le_bytes(bytes);
        if value == u64::MAX {
            return Err(Errno::EINVAL.into());
        }
        let mut eventfd = eventfd.borrow_mut();
        if !eventfd.fits(value) {
            if file.flags.get().has(open::O_NONBLOCK) {
                return Err(Errno::EAGAIN.into());
            }
            let key = WaitKey::Writable(eventfd.queues.id);
            drop(eventfd);
            self.pin(fd, file);
            return Err(Stop::Block(vec![key]));
        }
        eventfd.count += value;
        eventfd.queues.wake_readers(self.woken);
        Ok(8)
    }

    pub(super) fn epoll_create1(&mut self, flags: EpollCreateFlags) -> SysResult {
        let id = self.new_file_id();
        let epoll = Rc::new(RefCell::new(Epoll::new(id)));
        self.waits.watch_epoll(&epoll);
        self.install(
            FileKind::Epoll(epoll),
            OpenFlags::from_bits(open::O_RDWR),
            flags.cloexec(),
        )
    }

    /// `epoll_ctl`, with Linux's order of checks.
    pub(super) fn epoll_ctl(
        &mut self,
        epfd: Fd,
        op: i32,
        fd: Fd,
        event: Option<EpollEvent>,
    ) -> SysResult {
        let del = op == ctl(epoll::EPOLL_CTL_DEL);
        let event = match event {
            Some(event) => event,
            None if del => EpollEvent::default(),
            None => return Err(Errno::EFAULT),
        };
        let epoll_file = self.file(epfd)?;
        let target = self.file(fd)?;
        if !target.kind.pollable() {
            return Err(Errno::EPERM);
        }
        let events = event.events & !epoll::EPOLLWAKEUP;
        let FileKind::Epoll(instance) = &epoll_file.kind else {
            return Err(Errno::EINVAL);
        };
        if Rc::ptr_eq(&epoll_file, &target) {
            return Err(Errno::EINVAL);
        }
        let nested = matches!(target.kind, FileKind::Epoll(_));
        if !del && events & epoll::EPOLLEXCLUSIVE != 0 {
            let add = op == ctl(epoll::EPOLL_CTL_ADD);
            if op == ctl(epoll::EPOLL_CTL_MOD) || add && (nested || events & !EXCLUSIVE_OK != 0) {
                return Err(Errno::EINVAL);
            }
        }
        if op == ctl(epoll::EPOLL_CTL_ADD) && nested && Epoll::would_loop(&epoll_file, &target) {
            return Err(Errno::ELOOP);
        }
        let added = self.new_file_id().0;
        let mut instance = instance.borrow_mut();
        let found = instance.find(fd, &target);
        match (u32::try_from(op), found) {
            (Ok(epoll::EPOLL_CTL_ADD), Some(_)) => return Err(Errno::EEXIST),
            (Ok(epoll::EPOLL_CTL_ADD), None) => {
                instance.add(fd, &target, events, event.data, added);
            }
            (Ok(epoll::EPOLL_CTL_MOD), Some(index)) if instance.exclusive(index) => {
                return Err(Errno::EINVAL);
            }
            (Ok(epoll::EPOLL_CTL_MOD), Some(index)) => {
                instance.modify(index, &target, events, event.data);
            }
            (Ok(epoll::EPOLL_CTL_DEL), Some(index)) => instance.remove(index),
            (Ok(epoll::EPOLL_CTL_MOD | epoll::EPOLL_CTL_DEL), None) => {
                return Err(Errno::ENOENT);
            }
            _ => return Err(Errno::EINVAL),
        }
        instance.queues.wake_readers(self.woken);
        Ok(0)
    }

    /// `epoll_pwait` and `epoll_pwait2`; a `timeout` of `None` waits forever, and `sigmask`
    /// replaces the signal mask until the call returns.
    pub(super) fn epoll_wait(
        &mut self,
        epfd: Fd,
        out: &mut [u8],
        maxevents: i32,
        timeout: Option<Timespec>,
        sigmask: Option<u64>,
    ) -> CallResult {
        if let Some(mask) = sigmask {
            self.swap_mask(mask);
        }
        if !(1..=MAX_EVENTS).contains(&maxevents) {
            return Err(Errno::EINVAL.into());
        }
        let file = self.file(epfd)?;
        let FileKind::Epoll(instance) = &file.kind else {
            return Err(Errno::EINVAL.into());
        };
        self.deadline(timeout);
        let max = usize::try_from(maxevents).expect("checked positive");
        let ready = instance.borrow_mut().collect(max);
        for ((events, data), slot) in ready.iter().zip(out.chunks_exact_mut(EpollEvent::SIZE)) {
            EpollEvent {
                events: *events,
                data: *data,
            }
            .encode(slot);
        }
        if !ready.is_empty() || self.expired() {
            return Ok(count(ready.len()));
        }
        let mut keys = Vec::new();
        instance.borrow().wait_keys(&mut keys);
        self.pin(epfd, &file);
        Err(Stop::Block(keys))
    }

    /// `ppoll`; `sigmask` replaces the signal mask until the call returns.
    pub(super) fn ppoll(
        &mut self,
        fds: &mut [u8],
        nfds: u32,
        timeout: Option<Timespec>,
        sigmask: Option<u64>,
    ) -> CallResult {
        let timeout = timeout.map(time::valid).transpose()?;
        if let Some(mask) = sigmask {
            self.swap_mask(mask);
        }
        if u64::from(nfds) > self.proc().limits.nofile() {
            return Err(Errno::EINVAL.into());
        }
        self.deadline(timeout);
        let mut ready = 0;
        let mut keys = Vec::new();
        for slot in fds.chunks_exact_mut(Pollfd::SIZE) {
            let mut entry = Pollfd::decode(slot);
            let revents = match u32::try_from(entry.fd) {
                Err(_) => 0,
                Ok(fd) => match self.file(Fd::new(fd)) {
                    Err(_) => u32::from(poll::POLLNVAL.cast_unsigned()),
                    Ok(file) => {
                        file.kind.wait_keys(&mut keys);
                        let wanted = u32::from(entry.events.cast_unsigned())
                            | epoll::EPOLLERR
                            | epoll::EPOLLHUP;
                        let found = file.kind.poll() & wanted;
                        file.kind.polled();
                        found
                    }
                },
            };
            entry.revents = i16::from_ne_bytes(
                u16::try_from(revents)
                    .expect("poll bits fit in 16")
                    .to_ne_bytes(),
            );
            entry.encode(slot);
            if revents != 0 {
                ready += 1;
            }
        }
        if ready > 0 || self.expired() {
            return Ok(ready);
        }
        Err(Stop::Block(keys))
    }
}

/// An `EPOLL_CTL_*` value as the signed `op` argument.
fn ctl(op: u32) -> i32 {
    i32::try_from(op).expect("epoll_ctl ops are small")
}

/// A millisecond timeout of `epoll_pwait`; a negative one waits forever.
pub(super) fn millis(timeout: i32) -> Option<Timespec> {
    (timeout >= 0).then(|| time::from_millis(timeout))
}
