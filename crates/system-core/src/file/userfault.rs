//! userfaultfd: a file that tells of the faults in ranges of a process's memory.
//!
//! The memory and what may be done with its pages are the runner's. The kernel keeps which
//! ranges a userfaultfd has, the faults it has to tell of, and the threads that wait until a
//! page is there.

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, VecDeque};
use std::rc::{Rc, Weak};

use crate::abi::{Errno, epoll};
use crate::task::{Pid, TaskId};
use crate::wait::{FileId, Queues};

/// `struct uffd_msg`.
pub(crate) const MESSAGE: usize = 32;
const UFFD_EVENT_PAGEFAULT: u8 = 0x12;
/// The most ranges of one file: `vm.max_map_count` of Linux, where each range is a mapping.
const MOST_RANGES: usize = 65_530;

/// `UFFD_FEATURE_*`: what this kernel has. There are no huge pages.
pub(crate) mod feature {
    pub(crate) const PAGEFAULT_FLAG_WP: u64 = 1 << 0;
    pub(crate) const EVENT_FORK: u64 = 1 << 1;
    pub(crate) const EVENT_REMAP: u64 = 1 << 2;
    pub(crate) const EVENT_REMOVE: u64 = 1 << 3;
    pub(crate) const MISSING_SHMEM: u64 = 1 << 5;
    pub(crate) const EVENT_UNMAP: u64 = 1 << 6;
    pub(crate) const SIGBUS: u64 = 1 << 7;
    pub(crate) const THREAD_ID: u64 = 1 << 8;
    pub(crate) const MINOR_SHMEM: u64 = 1 << 10;
    pub(crate) const EXACT_ADDRESS: u64 = 1 << 11;
    pub(crate) const WP_SHMEM: u64 = 1 << 12;
    pub(crate) const WP_UNPOPULATED: u64 = 1 << 13;
    pub(crate) const POISON: u64 = 1 << 14;
    pub(crate) const WP_ASYNC: u64 = 1 << 15;
    pub(crate) const MOVE: u64 = 1 << 16;
    pub(crate) const ALL: u64 = PAGEFAULT_FLAG_WP
        | EVENT_FORK
        | EVENT_REMAP
        | EVENT_REMOVE
        | MISSING_SHMEM
        | EVENT_UNMAP
        | SIGBUS
        | THREAD_ID
        | MINOR_SHMEM
        | EXACT_ADDRESS
        | WP_SHMEM
        | WP_UNPOPULATED
        | POISON
        | WP_ASYNC
        | MOVE;
}

/// `UFFDIO_REGISTER_MODE_*`.
pub(crate) mod mode {
    pub(crate) const MISSING: u64 = 1;
    pub(crate) const PROTECT: u64 = 2;
    pub(crate) const MINOR: u64 = 4;
}

/// What a process did to the memory it has registered, `UFFD_EVENT_*`. The thread that did it
/// waits until somebody read of it.
#[derive(Debug)]
pub(crate) enum Event {
    /// A child was made, whose copy of the memory this is the file of.
    Fork(Rc<RefCell<UserFault>>),
    Remap {
        from: u64,
        to: u64,
        length: u64,
    },
    Remove {
        start: u64,
        end: u64,
    },
    Unmap {
        start: u64,
        end: u64,
    },
}

impl Event {
    fn message(&self, child: u32) -> [u8; MESSAGE] {
        let (kind, words) = match *self {
            Self::Fork(_) => (0x13, [u64::from(child), 0, 0]),
            Self::Remap { from, to, length } => (0x14, [from, to, length]),
            Self::Remove { start, end } => (0x15, [start, end, 0]),
            Self::Unmap { start, end } => (0x16, [start, end, 0]),
        };
        let mut message = [0; MESSAGE];
        message[0] = kind;
        for (at, word) in words.iter().enumerate() {
            message[8 + at * 8..16 + at * 8].copy_from_slice(&word.to_le_bytes());
        }
        message
    }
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
    /// What is registered, by where each range starts. None meets another.
    ranges: BTreeMap<u64, Range>,
    faults: VecDeque<Fault>,
    /// What nobody read of yet, and the threads that wait for that.
    events: VecDeque<(TaskId, Event)>,
}

impl UserFault {
    pub(crate) fn new(id: FileId, owner: Pid, user_only: bool, nonblocking: bool) -> Self {
        Self {
            queues: Queues::new(id),
            owner: Some(owner),
            user_only,
            features: None,
            nonblocking: Cell::new(nonblocking),
            ranges: BTreeMap::new(),
            faults: VecDeque::new(),
            events: VecDeque::new(),
        }
    }

    /// The file for the copy of the memory that the child `owner` has.
    pub(crate) fn of_child(&self, id: FileId, owner: Pid) -> Self {
        Self {
            features: self.features,
            ranges: self.ranges.clone(),
            ..Self::new(id, owner, self.user_only, self.nonblocking.get())
        }
    }

    /// Something is to be read of first: pages that are put in place now may be of no use.
    pub(crate) fn is_changing(&self) -> bool {
        !self.events.is_empty()
    }

    pub(crate) fn has_ranges(&self) -> bool {
        !self.ranges.is_empty()
    }

    /// `task` did this, and waits until somebody read of it.
    pub(crate) fn tell(&mut self, task: TaskId, event: Event) {
        self.events.push_back((task, event));
    }

    pub(crate) fn tells_for(&self, task: TaskId) -> bool {
        self.events.iter().any(|(by, _)| *by == task)
    }

    /// The next event nobody read of.
    pub(crate) fn next_event(&mut self) -> Option<(TaskId, Event)> {
        self.events.pop_front()
    }

    /// It could not be read after all.
    pub(crate) fn put_back(&mut self, task: TaskId, event: Event) {
        self.events.push_front((task, event));
    }

    pub(crate) fn event_message(event: &Event, child: u32) -> [u8; MESSAGE] {
        event.message(child)
    }

    /// What is registered of the `length` bytes at `from` is so at `to`, where they are
    /// `grown` bytes long, and not where it was.
    pub(crate) fn move_ranges(&mut self, from: u64, length: u64, to: u64, grown: u64) {
        let end = from + length;
        let moved: Vec<Range> = self
            .meeting(from, end)
            .map(|range| Range {
                start: to + (range.start.max(from) - from).min(grown),
                // What it grew by is of the last mapping.
                end: if range.end >= end {
                    to + grown
                } else {
                    to + (range.end - from).min(grown)
                },
                modes: range.modes,
            })
            .filter(|range| range.start < range.end)
            .collect();
        self.forget(from, end);
        for range in moved {
            self.ranges.insert(range.start, range);
        }
    }

    /// What is registered between `start` and `end`, by address.
    pub(crate) fn parts(&self, start: u64, end: u64) -> Vec<(u64, u64)> {
        self.meeting(start, end)
            .map(|range| (range.start.max(start), range.end.min(end)))
            .collect()
    }

    /// The modes the page at `addr` is registered in.
    pub(crate) fn modes_at(&self, addr: u64) -> u64 {
        self.holding(addr).map_or(0, |range| range.modes)
    }

    pub(crate) fn has(&self, feature: u64) -> bool {
        self.features.unwrap_or(0) & feature != 0
    }

    pub(crate) fn poll(&self) -> u32 {
        if self.features.is_none() || !self.nonblocking.get() {
            epoll::EPOLLERR
        } else if self.faults.iter().any(|fault| !fault.told) || !self.events.is_empty() {
            epoll::EPOLLIN
        } else {
            0
        }
    }

    /// The range that has `addr`.
    fn holding(&self, addr: u64) -> Option<&Range> {
        let (_, range) = self.ranges.range(..=addr).next_back()?;
        (addr < range.end).then_some(range)
    }

    /// The ranges with anything from `start` to `end`, by address.
    fn meeting(&self, start: u64, end: u64) -> impl Iterator<Item = &Range> + '_ {
        let first = self.holding(start).map_or(start, |range| range.start);
        // Where nothing is asked for nothing is met.
        let last = end.max(first);
        self.ranges
            .range(first..last)
            .map(|(_, range)| range)
            .filter(move |range| start < range.end && range.start < end)
    }

    /// Whether any of it is from `start` to `end`.
    pub(crate) fn meets(&self, start: u64, end: u64) -> bool {
        self.meeting(start, end).next().is_some()
    }

    /// Whether all from `start` to `end` is registered in `modes`.
    pub(crate) fn covers(&self, mut start: u64, end: u64, modes: u64) -> bool {
        for range in self.meeting(start, end) {
            if start < range.start || range.modes & modes != modes {
                return false;
            }
            start = range.end;
        }
        start >= end
    }

    /// Registers what is from `start` to `end` in `modes`.
    ///
    /// # Errors
    /// `ENOMEM` for more ranges than a process may have mappings on Linux, where each is one.
    pub(crate) fn register(&mut self, start: u64, end: u64, modes: u64) -> Result<(), Errno> {
        // A range put into one of other modes leaves three.
        if self.ranges.len() + 2 > MOST_RANGES {
            return Err(Errno::ENOMEM);
        }
        self.forget(start, end);
        self.ranges.insert(start, Range { start, end, modes });
        Ok(())
    }

    /// Nothing from `start` to `end` is registered any more.
    pub(crate) fn forget(&mut self, start: u64, end: u64) {
        let met: Vec<Range> = self.meeting(start, end).copied().collect();
        for range in met {
            self.ranges.remove(&range.start);
            if range.start < start {
                let kept = Range {
                    end: start,
                    ..range
                };
                self.ranges.insert(kept.start, kept);
            }
            if end < range.end {
                let kept = Range {
                    start: end,
                    ..range
                };
                self.ranges.insert(kept.start, kept);
            }
        }
    }

    /// `task` waits for the page at `addr`.
    pub(crate) fn add_fault(&mut self, task: TaskId, addr: u64, flags: u32) {
        // One that served another process meanwhile waits for the same, which was told.
        let same = |fault: &Fault| (fault.task, fault.addr, fault.flags) == (task, addr, flags);
        if self.faults.iter().any(same) {
            return;
        }
        self.faults.retain(|fault| fault.task != task);
        self.faults.push_back(Fault {
            task,
            addr,
            flags,
            told: false,
        });
    }

    /// `task` waits for nothing any more.
    pub(crate) fn drop_fault(&mut self, task: TaskId) {
        self.faults.retain(|fault| fault.task != task);
        self.events.retain(|(by, _)| *by != task);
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

    /// The file is closed: every thread that waited for it.
    pub(crate) fn close(&mut self) -> Vec<TaskId> {
        let mut woken = self.wake(0, u64::MAX);
        woken.extend(self.events.drain(..).map(|(task, _)| task));
        woken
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
        file.register(0x1000, 0x5000, 1).expect("the first");
        file.register(0x5000, 0x6000, 3).expect("the second");
        assert!(file.covers(0x1000, 0x6000, 1));
        assert!(!file.covers(0x1000, 0x6000, 2));
        file.forget(0x2000, 0x3000);
        assert!(!file.covers(0x1000, 0x6000, 1));
        assert!(file.covers(0x1000, 0x2000, 1));
        assert!(file.covers(0x3000, 0x6000, 1));
        assert!(!file.meets(0x2000, 0x3000));
        assert_eq!(
            file.parts(0x1800, 0x5800),
            [(0x1800, 0x2000), (0x3000, 0x5000), (0x5000, 0x5800)]
        );
        file.register(0x2000, 0x3000, 1).expect("the hole");
        assert_eq!(
            file.parts(0, u64::MAX),
            [
                (0x1000, 0x2000),
                (0x2000, 0x3000),
                (0x3000, 0x5000),
                (0x5000, 0x6000)
            ]
        );
    }

    /// Each page is a range of its own, and the kernel looks through none of them in turn.
    #[test]
    fn there_are_only_so_many_ranges() {
        let mut file = UserFault::new(FileId(1), Pid::INIT, false, true);
        let most = MOST_RANGES as u64;
        let page = |index: u64| (index * 0x2000, index * 0x2000 + 0x1000);
        let made = (0..most + 10)
            .take_while(|index| file.register(page(*index).0, page(*index).1, 1).is_ok())
            .count();
        assert_eq!(made, MOST_RANGES - 1);
        assert!(file.covers(0, 0x1000, 1) && !file.covers(0, 0x3000, 1));
        file.forget(0, u64::MAX);
        assert!(!file.has_ranges());
        assert_eq!(file.register(0, 0x1000, 1), Ok(()));
    }
}
