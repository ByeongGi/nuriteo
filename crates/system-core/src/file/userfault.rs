//! userfaultfd: a file that tells of the faults in ranges of a process's memory.
//!
//! The memory and what may be done with its pages are the runner's. The kernel keeps which
//! ranges a userfaultfd has, the faults it has to tell of, and the threads that wait until a
//! page is there.

use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::rc::{Rc, Weak};

use crate::abi::epoll;
use crate::task::{Pid, TaskId};
use crate::wait::{FileId, Queues};

/// `struct uffd_msg`.
pub(crate) const MESSAGE: usize = 32;
const UFFD_EVENT_PAGEFAULT: u8 = 0x12;

/// `UFFD_FEATURE_*`: what this kernel has. There are no events but faults, and no memory but a
/// process's own that is no file's.
pub(crate) mod feature {
    pub(crate) const PAGEFAULT_FLAG_WP: u64 = 1 << 0;
    pub(crate) const SIGBUS: u64 = 1 << 7;
    pub(crate) const THREAD_ID: u64 = 1 << 8;
    pub(crate) const EXACT_ADDRESS: u64 = 1 << 11;
    pub(crate) const WP_UNPOPULATED: u64 = 1 << 13;
    pub(crate) const POISON: u64 = 1 << 14;
    pub(crate) const MOVE: u64 = 1 << 16;
    pub(crate) const ALL: u64 =
        PAGEFAULT_FLAG_WP | SIGBUS | THREAD_ID | EXACT_ADDRESS | WP_UNPOPULATED | POISON | MOVE;
}

/// A range of addresses registered in the modes `UFFDIO_REGISTER_MODE_*`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Range {
    start: u64,
    end: u64,
    modes: u64,
}

/// A thread that waits for a page.
#[derive(Debug, Clone, Copy)]
struct Fault {
    task: TaskId,
    addr: u64,
    flags: u32,
    /// A read told of it.
    told: bool,
}

#[derive(Debug)]
pub(crate) struct UserFault {
    pub(crate) queues: Queues,
    /// The process whose memory it is for, while that is the memory it was made for.
    pub(crate) owner: Option<Pid>,
    /// `UFFD_USER_MODE_ONLY`: a system call that reaches for a page fails.
    pub(crate) user_only: bool,
    /// What `UFFDIO_API` asked for, once it did.
    pub(crate) features: Option<u64>,
    /// Whether the file is open with `O_NONBLOCK`, without which Linux has nothing to poll.
    pub(crate) nonblocking: Cell<bool>,
    ranges: Vec<Range>,
    faults: VecDeque<Fault>,
}

impl UserFault {
    pub(crate) fn new(id: FileId, owner: Pid, user_only: bool, nonblocking: bool) -> Self {
        Self {
            queues: Queues::new(id),
            owner: Some(owner),
            user_only,
            features: None,
            nonblocking: Cell::new(nonblocking),
            ranges: Vec::new(),
            faults: VecDeque::new(),
        }
    }

    pub(crate) fn has(&self, feature: u64) -> bool {
        self.features.unwrap_or(0) & feature != 0
    }

    pub(crate) fn poll(&self) -> u32 {
        if self.features.is_none() || !self.nonblocking.get() {
            epoll::EPOLLERR
        } else if self.faults.iter().any(|fault| !fault.told) {
            epoll::EPOLLIN
        } else {
            0
        }
    }

    /// Whether any of it is from `start` to `end`.
    pub(crate) fn meets(&self, start: u64, end: u64) -> bool {
        self.ranges
            .iter()
            .any(|range| range.start < end && start < range.end)
    }

    /// Whether all from `start` to `end` is registered in `modes`.
    pub(crate) fn covers(&self, mut start: u64, end: u64, modes: u64) -> bool {
        while start < end {
            let found = self
                .ranges
                .iter()
                .find(|range| range.start <= start && start < range.end);
            match found {
                Some(range) if range.modes & modes == modes => start = range.end,
                _ => return false,
            }
        }
        true
    }

    pub(crate) fn register(&mut self, start: u64, end: u64, modes: u64) {
        self.forget(start, end);
        self.ranges.push(Range { start, end, modes });
    }

    /// Nothing from `start` to `end` is registered any more.
    pub(crate) fn forget(&mut self, start: u64, end: u64) {
        let mut kept = Vec::with_capacity(self.ranges.len() + 1);
        for range in self.ranges.drain(..) {
            if range.end <= start || end <= range.start {
                kept.push(range);
                continue;
            }
            if range.start < start {
                kept.push(Range {
                    end: start,
                    ..range
                });
            }
            if end < range.end {
                kept.push(Range {
                    start: end,
                    ..range
                });
            }
        }
        self.ranges = kept;
    }

    /// `task` waits for the page at `addr`.
    pub(crate) fn add_fault(&mut self, task: TaskId, addr: u64, flags: u32) {
        self.drop_fault(task);
        self.faults.push_back(Fault {
            task,
            addr,
            flags,
            told: false,
        });
    }

    pub(crate) fn drop_fault(&mut self, task: TaskId) {
        self.faults.retain(|fault| fault.task != task);
    }

    pub(crate) fn awaits(&self, task: TaskId) -> bool {
        self.faults.iter().any(|fault| fault.task == task)
    }

    /// The threads that waited for a page from `start` to `end`, which do not any more.
    pub(crate) fn wake(&mut self, start: u64, end: u64) -> Vec<TaskId> {
        let (woken, kept) = self
            .faults
            .drain(..)
            .partition(|fault| (start..end).contains(&fault.addr));
        self.faults = kept;
        let woken: VecDeque<Fault> = woken;
        woken.into_iter().map(|fault| fault.task).collect()
    }

    /// The `struct uffd_msg` of the next fault nobody was told of; `named` gives a thread's id.
    pub(crate) fn next(&mut self, named: impl Fn(TaskId) -> u32) -> Option<[u8; MESSAGE]> {
        let exact = self.has(feature::EXACT_ADDRESS);
        let with_id = self.has(feature::THREAD_ID);
        let fault = self.faults.iter_mut().find(|fault| !fault.told)?;
        fault.told = true;
        let addr = if exact {
            fault.addr
        } else {
            fault.addr & !0xfff
        };
        let mut message = [0; MESSAGE];
        message[0] = UFFD_EVENT_PAGEFAULT;
        message[8..16].copy_from_slice(&u64::from(fault.flags).to_le_bytes());
        message[16..24].copy_from_slice(&addr.to_le_bytes());
        if with_id {
            message[24..28].copy_from_slice(&named(fault.task).to_le_bytes());
        }
        Some(message)
    }
}

/// The userfaultfds of a process's memory. A child and a new program have none.
#[derive(Debug, Default)]
pub(crate) struct Watched {
    files: Vec<Weak<RefCell<UserFault>>>,
    /// The highest count of pages put in place the runner has told of.
    pub(crate) put: u64,
}

impl Watched {
    pub(crate) fn add(&mut self, file: &Rc<RefCell<UserFault>>) {
        self.files.retain(|file| file.strong_count() > 0);
        self.files.push(Rc::downgrade(file));
    }

    pub(crate) fn files(&self) -> impl Iterator<Item = Rc<RefCell<UserFault>>> + '_ {
        self.files.iter().filter_map(Weak::upgrade)
    }

    /// The one that has the page at `addr`.
    pub(crate) fn at(&self, addr: u64) -> Option<Rc<RefCell<UserFault>>> {
        self.files()
            .find(|file| file.borrow().meets(addr, addr + 1))
    }

    /// The memory is gone: what is still open is for none.
    pub(crate) fn end(self) {
        for file in self.files() {
            let mut file = file.borrow_mut();
            file.owner = None;
            file.ranges.clear();
            file.faults.clear();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_range_is_split_and_covered_piece_by_piece() {
        let mut file = UserFault::new(FileId(1), Pid::INIT, false, true);
        file.register(0x1000, 0x5000, 1);
        file.register(0x5000, 0x6000, 3);
        assert!(file.covers(0x1000, 0x6000, 1));
        assert!(!file.covers(0x1000, 0x6000, 2));
        file.forget(0x2000, 0x3000);
        assert!(!file.covers(0x1000, 0x6000, 1));
        assert!(file.covers(0x1000, 0x2000, 1));
        assert!(file.covers(0x3000, 0x6000, 1));
        assert!(!file.meets(0x2000, 0x3000));
    }
}
