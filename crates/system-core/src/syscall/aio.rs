//! Linux AIO: `io_setup`, `io_destroy`, `io_submit`, `io_getevents`, `io_cancel`.
//!
//! A context is a queue of completions. The program's host does each operation with the
//! ordinary calls as it is submitted and hands the kernel the finished events, so an operation
//! is complete when `io_submit` returns: a program sees that as I/O that was fast. What can only
//! wait, `IOCB_CMD_POLL`, is an operation of an io_uring of its own that nobody else sees.

use std::cell::RefCell;
use std::collections::VecDeque;
use std::rc::Rc;

use super::{CallResult, Cx, Stop, SysResult, count};
use crate::abi::{Errno, Fd, Timespec};
use crate::file::FileKind;
use crate::file::uring::{Cancel, Entry, Ring, u32_at, u64_at};
use crate::time;
use crate::wait::{FileId, WaitKey};

/// `sizeof(struct io_event)`.
const EVENT: usize = 32;
/// `fs.aio-max-nr`.
const MAX_EVENTS: u32 = 65_536;
/// In the last word of an event the host gives: it is a poll to start.
const POLL: u32 = 1;

/// One AIO context of a process.
#[derive(Debug)]
pub(crate) struct AioContext {
    /// Events it was made for.
    capacity: usize,
    /// Completions no `io_getevents` took.
    events: VecDeque<[u8; EVENT]>,
    /// The polls that wait.
    polls: Vec<Poll>,
    /// What `io_getevents` waits on.
    wait: FileId,
}

/// An `IOCB_CMD_POLL` that was submitted.
#[derive(Debug)]
struct Poll {
    /// The first 16 bytes of its event: the program's own data, and the address of the `iocb`.
    name: [u8; 16],
    ring: Rc<RefCell<Ring>>,
}

impl AioContext {
    /// How many events more it has room for.
    fn room(&self) -> usize {
        let held = self.events.len() + self.polls.len();
        self.capacity.saturating_sub(held)
    }

    /// Queues the events of the polls that are over.
    fn harvest(&mut self) {
        let events = &mut self.events;
        self.polls.retain(|poll| {
            let Some(done) = poll.ring.borrow_mut().done.pop_front() else {
                return true;
            };
            // One that was cancelled found nothing.
            let found = if done.res == -Errno::ECANCELED.as_raw() {
                0
            } else {
                i64::from(done.res)
            };
            let mut event = [0; EVENT];
            event[..16].copy_from_slice(&poll.name);
            event[16..24].copy_from_slice(&found.to_le_bytes());
            events.push_back(event);
            false
        });
    }

    fn keys(&self) -> Vec<WaitKey> {
        let polls = self.polls.iter().map(|poll| poll.ring.borrow().queues.id);
        std::iter::once(self.wait)
            .chain(polls)
            .map(WaitKey::Readable)
            .collect()
    }
}

impl Cx<'_> {
    /// `io_setup`: a context for `capacity` events under `id`, the address of the page the
    /// host mapped for it. Linux's id is an address too, which libaio reads.
    pub(super) fn io_setup(&mut self, capacity: u32, id: i64) -> SysResult {
        if capacity == 0 || capacity as usize > (1 << 28) / EVENT || id == 0 {
            return Err(Errno::EINVAL);
        }
        if capacity > MAX_EVENTS {
            return Err(Errno::EAGAIN);
        }
        let aio = &self.proc().aio;
        if aio.contains_key(&id) {
            return Err(Errno::EINVAL);
        }
        let taken: usize = aio.values().map(|context| context.capacity).sum();
        if taken + capacity as usize > MAX_EVENTS as usize {
            return Err(Errno::EAGAIN);
        }
        let context = AioContext {
            capacity: capacity as usize,
            events: VecDeque::new(),
            polls: Vec::new(),
            wait: self.new_file_id(),
        };
        self.proc_mut().aio.insert(id, context);
        Ok(0)
    }

    /// `io_destroy`: whoever waits for its events finds it gone.
    pub(super) fn io_destroy(&mut self, id: i64) -> SysResult {
        let context = self.proc_mut().aio.remove(&id).ok_or(Errno::EINVAL)?;
        self.woken.push(WaitKey::Readable(context.wait));
        let rings = context.polls.into_iter().map(|poll| poll.ring);
        self.vfs.uring.closed.extend(rings);
        Ok(0)
    }

    /// Starts the poll `event` stands for: its third word is the descriptor and, one more than
    /// it is, that of an eventfd to count on, and the last one the events under [`POLL`].
    fn aio_poll(&mut self, id: i64, event: &[u8]) -> SysResult {
        let fd = Fd::from_raw(i64::from(u32_at(event, 16).cast_signed()));
        if !self.file(fd)?.kind.waitable() {
            return Err(Errno::EINVAL);
        }
        let context = self.proc().aio.get(&id).ok_or(Errno::EINVAL)?;
        if context.room() == 0 || !self.vfs.rings.fits(1, 0) {
            return Err(Errno::EAGAIN);
        }
        let mut ring = Ring::new(self.new_file_id(), &self.vfs.rings);
        if let Some(counter) = u32_at(event, 20).checked_sub(1) {
            let file = self.file(Fd::new(counter))?;
            let FileKind::EventFd(eventfd) = &file.kind else {
                return Err(Errno::EINVAL);
            };
            ring.eventfd = Some(Rc::clone(eventfd));
        }
        let mut entry = Entry::poll(fd, (u32_at(event, 24) & 0xffff) as u16);
        ring.charge(&mut entry);
        let ring = Rc::new(RefCell::new(ring));
        let poll = Poll {
            name: event[..16].try_into().expect("sixteen bytes"),
            ring: Rc::clone(&ring),
        };
        let context = self.proc_mut().aio.get_mut(&id).ok_or(Errno::EINVAL)?;
        context.polls.push(poll);
        let wait = context.wait;
        self.woken.push(WaitKey::Readable(wait));
        self.vfs
            .uring
            .starts
            .push((self.task, ring, VecDeque::from([entry])));
        Ok(0)
    }

    /// `io_cancel`: a poll that waits is over, and its event comes like any other.
    pub(super) fn io_cancel(&mut self, id: i64, iocb: i64) -> SysResult {
        let context = self.proc().aio.get(&id).ok_or(Errno::EINVAL)?;
        let named = |poll: &&Poll| u64_at(&poll.name, 8) == iocb.cast_unsigned();
        let poll = context.polls.iter().find(named).ok_or(Errno::EINVAL)?;
        if !poll.ring.borrow().done.is_empty() {
            return Err(Errno::EINVAL);
        }
        let ring = Rc::clone(&poll.ring);
        let cancel = Cancel::of_user_data(0);
        self.vfs.uring.cancels.push((ring, cancel));
        Err(Errno::EINPROGRESS)
    }

    /// The host's half of `io_submit`: queues the finished `events` and returns the room left.
    /// With no events it only asks for the room, and one under [`POLL`] is a poll to start.
    pub(super) fn io_submit(&mut self, id: i64, events: &[u8]) -> SysResult {
        if !events.len().is_multiple_of(EVENT) {
            return Err(Errno::EINVAL);
        }
        if events.len() == EVENT && u32_at(events, 28) == POLL {
            return self.aio_poll(id, events);
        }
        let context = self.proc_mut().aio.get_mut(&id).ok_or(Errno::EINVAL)?;
        // The host asks for the room first, and threads may have done so at the same time; but
        // it is a program that says so.
        let held = context.events.len() + context.polls.len() + events.len() / EVENT;
        if held > context.capacity + MAX_EVENTS as usize {
            return Err(Errno::EAGAIN);
        }
        for event in events.chunks_exact(EVENT) {
            context
                .events
                .push_back(event.try_into().expect("a whole event"));
        }
        let room = context.room();
        let wait = context.wait;
        if !events.is_empty() {
            self.woken.push(WaitKey::Readable(wait));
        }
        Ok(count(room))
    }

    /// `io_getevents`: up to as many events as `out` has room for, once there are `min` or
    /// the time is up. Returns the bytes written.
    pub(super) fn io_getevents(
        &mut self,
        id: i64,
        min: i64,
        out: &mut [u8],
        timeout: Option<Timespec>,
    ) -> CallResult {
        let room = out.len() / EVENT;
        let min = usize::try_from(min).map_err(|_| Errno::EINVAL)?;
        if min > room {
            return Err(Errno::EINVAL.into());
        }
        let timeout = timeout.map(time::valid).transpose()?;
        self.swap_kept_mask();
        let context = self.proc_mut().aio.get_mut(&id).ok_or(Errno::EINVAL)?;
        context.harvest();
        let (have, keys) = (context.events.len(), context.keys());
        if let Some(span) = timeout
            && self.state.deadline.is_none()
        {
            self.state.deadline = Some(time::add(self.host.monotonic(), span));
        }
        if have < min && !self.expired() {
            if self.state.interrupted {
                return Err(Errno::EINTR.into());
            }
            return Err(Stop::Block(keys));
        }
        let context = self.proc_mut().aio.get_mut(&id).expect("found above");
        let taken = have.min(room);
        for (slot, event) in out
            .chunks_exact_mut(EVENT)
            .zip(context.events.drain(..taken))
        {
            slot.copy_from_slice(&event);
        }
        Ok(count(taken * EVENT))
    }
}
