//! eventfd: a 64-bit counter that reads drain and writes add to.

use crate::abi::epoll;
use crate::wait::{FileId, Queues};

/// The largest value the counter holds; a write that would pass it waits.
pub(crate) const MAX: u64 = u64::MAX - 1;

#[derive(Debug)]
pub(crate) struct EventFd {
    pub(crate) queues: Queues,
    pub(crate) count: u64,
    /// `EFD_SEMAPHORE`: each read takes one.
    pub(crate) semaphore: bool,
}

impl EventFd {
    pub(crate) fn new(id: FileId, count: u64, semaphore: bool) -> Self {
        Self {
            queues: Queues::new(id),
            count,
            semaphore,
        }
    }

    /// Readiness as epoll bits, as Linux `eventfd_poll` reports it.
    pub(crate) fn poll(&self) -> u32 {
        let mut events = 0;
        if self.count > 0 {
            events |= epoll::EPOLLIN | epoll::EPOLLRDNORM;
        }
        if self.count == u64::MAX {
            events |= epoll::EPOLLERR;
        }
        if self.count < MAX {
            events |= epoll::EPOLLOUT | epoll::EPOLLWRNORM;
        }
        events
    }

    /// Takes what a read returns: the whole count, or one in semaphore mode.
    pub(crate) fn take(&mut self) -> u64 {
        let value = if self.semaphore { 1 } else { self.count };
        self.count -= value;
        value
    }

    /// Whether adding `value` keeps the counter at or below [`MAX`].
    pub(crate) fn fits(&self, value: u64) -> bool {
        MAX - self.count >= value
    }
}
