//! Linux AIO: `io_setup`, `io_destroy`, `io_submit`, `io_getevents`.
//!
//! A context is a queue of completions. The program's host does each operation with the
//! ordinary calls as it is submitted and hands the kernel the finished events, so an operation
//! is complete when `io_submit` returns: a program sees that as I/O that was fast.

use std::collections::VecDeque;

use super::{CallResult, Cx, Stop, SysResult, count};
use crate::abi::{Errno, Timespec};
use crate::time;
use crate::wait::{FileId, WaitKey};

/// `sizeof(struct io_event)`.
const EVENT: usize = 32;
/// `fs.aio-max-nr`.
const MAX_EVENTS: u32 = 65_536;

/// One AIO context of a process.
#[derive(Debug)]
pub(crate) struct AioContext {
    /// Events it was made for.
    capacity: usize,
    /// Completions no `io_getevents` took.
    events: VecDeque<[u8; EVENT]>,
    /// What `io_getevents` waits on.
    wait: FileId,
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
        if self.proc().aio.contains_key(&id) {
            return Err(Errno::EINVAL);
        }
        let context = AioContext {
            capacity: capacity as usize,
            events: VecDeque::new(),
            wait: self.new_file_id(),
        };
        self.proc_mut().aio.insert(id, context);
        Ok(0)
    }

    /// `io_destroy`: whoever waits for its events finds it gone.
    pub(super) fn io_destroy(&mut self, id: i64) -> SysResult {
        let context = self.proc_mut().aio.remove(&id).ok_or(Errno::EINVAL)?;
        self.woken.push(WaitKey::Readable(context.wait));
        Ok(0)
    }

    /// The host's half of `io_submit`: queues the finished `events` and returns the room left.
    /// With no events it only asks for the room.
    pub(super) fn io_submit(&mut self, id: i64, events: &[u8]) -> SysResult {
        if !events.len().is_multiple_of(EVENT) {
            return Err(Errno::EINVAL);
        }
        let context = self.proc_mut().aio.get_mut(&id).ok_or(Errno::EINVAL)?;
        for event in events.chunks_exact(EVENT) {
            context
                .events
                .push_back(event.try_into().expect("a whole event"));
        }
        let room = context.capacity.saturating_sub(context.events.len());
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
        let context = self.proc().aio.get(&id).ok_or(Errno::EINVAL)?;
        let (have, wait) = (context.events.len(), context.wait);
        if let Some(span) = timeout
            && self.state.deadline.is_none()
        {
            self.state.deadline = Some(time::add(self.host.monotonic(), span));
        }
        if have < min && !self.expired() {
            if self.state.interrupted {
                return Err(Errno::EINTR.into());
            }
            return Err(Stop::Block(vec![WaitKey::Readable(wait)]));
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
