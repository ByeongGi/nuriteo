//! epoll instances: an interest list keyed by open file description and descriptor number.
//!
//! An item holds its file weakly, so the last `close` of a watched file removes it from every
//! interest list, as Linux `eventpoll_release` does. Level-triggered items report whenever the
//! file is ready; edge-triggered items report only after their file's wait queues saw a wakeup
//! since the last report, or once right after `EPOLL_CTL_ADD` or `EPOLL_CTL_MOD` found the file
//! ready. Items report in ready-list order: an item joins the list when `EPOLL_CTL_ADD` or
//! `EPOLL_CTL_MOD` finds it ready, when its file's wait queue on a side it watches wakes (as
//! Linux `ep_poll_callback` does, see [`Epoll::join`]), or, for a nested epoll file, when a
//! wait first sees it ready; a reported level-triggered item goes to the back.

use std::rc::{Rc, Weak};

use super::OpenFile;
use crate::abi::{Fd, epoll};
use crate::wait::{FileId, Queues, WaitKey};

/// Bits that select the read-side wait queue.
const READ_SIDE: u32 =
    epoll::EPOLLIN | epoll::EPOLLRDNORM | epoll::EPOLLRDBAND | epoll::EPOLLPRI | epoll::EPOLLRDHUP;
/// Bits that select the write-side wait queue.
const WRITE_SIDE: u32 = epoll::EPOLLOUT | epoll::EPOLLWRNORM | epoll::EPOLLWRBAND;
/// Flags that change how an item reports rather than what it reports.
const BEHAVIOR: u32 =
    epoll::EPOLLET | epoll::EPOLLONESHOT | epoll::EPOLLEXCLUSIVE | epoll::EPOLLWAKEUP;
/// Event bits allowed with `EPOLLEXCLUSIVE`, as Linux `EPOLLEXCLUSIVE_OK_BITS`.
pub(crate) const EXCLUSIVE_OK: u32 = epoll::EPOLLIN
    | epoll::EPOLLOUT
    | epoll::EPOLLERR
    | epoll::EPOLLHUP
    | epoll::EPOLLWAKEUP
    | epoll::EPOLLET
    | epoll::EPOLLEXCLUSIVE;
/// The most epoll instances one may be nested in, as Linux `EP_MAX_NESTS`: five in a chain.
const MAX_NESTS: u32 = 4;

#[derive(Debug)]
struct Item {
    fd: Fd,
    file: Weak<OpenFile>,
    /// The wait queues whose wakeups put the item on the ready list; `None` for a nested
    /// epoll file, which joins when a wait sees it ready.
    queues: Option<FileId>,
    /// Requested events plus `EPOLLERR | EPOLLHUP`; a fired one-shot item keeps only
    /// [`BEHAVIOR`] bits.
    events: u32,
    data: u64,
    /// The file's wakeup counts when the item last joined the ready list.
    seen: (u64, u64),
    /// Place on the ready list, or `None` when the item is not on it.
    queued: Option<u64>,
    /// When it was added, among the items of every instance.
    added: u64,
}

impl Item {
    fn exclusive(&self) -> bool {
        self.events & epoll::EPOLLEXCLUSIVE != 0
    }

    fn edge(&self) -> bool {
        self.events & epoll::EPOLLET != 0
    }

    /// Whether an edge-triggered item's file saw a wakeup it cares about since it last joined
    /// the ready list.
    fn woken(&self, wakes: (u64, u64)) -> bool {
        let read = wakes.0 != self.seen.0;
        let write = wakes.1 != self.seen.1;
        match (self.events & READ_SIDE != 0, self.events & WRITE_SIDE != 0) {
            (true, true) | (false, false) => read || write,
            (true, false) => read,
            (false, true) => write,
        }
    }
}

#[derive(Debug)]
pub(crate) struct Epoll {
    pub(crate) queues: Queues,
    items: Vec<Item>,
    /// Next place on the ready list.
    tail: u64,
}

impl Epoll {
    pub(crate) fn new(id: FileId) -> Self {
        Self {
            queues: Queues::new(id),
            items: Vec::new(),
            tail: 0,
        }
    }

    /// The item for `fd` referring to `file`, if any.
    pub(crate) fn find(&self, fd: Fd, file: &Rc<OpenFile>) -> Option<usize> {
        self.items
            .iter()
            .position(|item| item.fd == fd && std::ptr::eq(item.file.as_ptr(), Rc::as_ptr(file)))
    }

    /// `added` orders the items of every instance that are `EPOLLEXCLUSIVE`.
    pub(crate) fn add(&mut self, fd: Fd, file: &Rc<OpenFile>, events: u32, data: u64, added: u64) {
        let queues = match &file.kind {
            super::FileKind::Epoll(_) => None,
            kind => kind.queues().map(|queues| queues.id),
        };
        self.items.push(Item {
            fd,
            file: Rc::downgrade(file),
            queues,
            events: 0,
            data,
            seen: (0, 0),
            queued: None,
            added,
        });
        let index = self.items.len() - 1;
        self.modify(index, file, events, data);
    }

    fn next_place(&mut self) -> u64 {
        self.tail += 1;
        self.tail
    }

    /// Whether it watches an io_uring.
    pub(crate) fn has_ring(&self) -> bool {
        self.items.iter().any(|item| {
            let file = item.file.upgrade();
            file.is_some_and(|file| matches!(file.kind, super::FileKind::Ring(_)))
        })
    }

    /// Whether the item at `index` was added with `EPOLLEXCLUSIVE`.
    pub(crate) fn exclusive(&self, index: usize) -> bool {
        self.items[index].exclusive()
    }

    pub(crate) fn modify(&mut self, index: usize, file: &OpenFile, events: u32, data: u64) {
        let place = self.next_place();
        let item = &mut self.items[index];
        item.events = events | epoll::EPOLLERR | epoll::EPOLLHUP;
        item.data = data;
        item.seen = file.kind.wakes();
        if item.queued.is_none() && file.kind.poll() & item.events & !BEHAVIOR != 0 {
            item.queued = Some(place);
        }
    }

    pub(crate) fn remove(&mut self, index: usize) {
        self.items.remove(index);
    }

    /// A wakeup on `key`: every item watching that side of the woken queues joins the back of
    /// the ready list unless it is already on it, as Linux `ep_poll_callback` does at wakeup
    /// time. Whether the file is ready is checked when a wait reports, so the list keeps the
    /// order files woke in, not the order a later wait happened to look at them.
    ///
    /// Whoever waits for the instance does not wait for the file of an `EPOLLEXCLUSIVE` item:
    /// what is returned is when the first of those that are concerned was added, for
    /// [`crate::wait::WaitQueues::fire`] to pick one instance.
    pub(crate) fn join(&mut self, key: WaitKey) -> Option<u64> {
        let (id, side) = match key {
            WaitKey::Readable(id) => (id, READ_SIDE),
            WaitKey::Writable(id) => (id, WRITE_SIDE),
            _ => return None,
        };
        let mut tail = self.tail;
        let mut first: Option<u64> = None;
        for item in &mut self.items {
            if item.exclusive() && item.queues == Some(id) && item.events & side != 0 {
                first = Some(first.map_or(item.added, |first| first.min(item.added)));
            }
            if item.queued.is_none() && item.queues == Some(id) && item.events & side != 0 {
                tail += 1;
                item.queued = Some(tail);
            }
        }
        self.tail = tail;
        first
    }

    /// Reports up to `max` ready items as `(events, data)`, consuming edges and one-shots.
    pub(crate) fn collect(&mut self, max: usize) -> Vec<(u32, u64)> {
        self.items.retain(|item| item.file.strong_count() > 0);
        let joined = self.next_place();
        for item in &mut self.items {
            let file = item.file.upgrade().expect("dead items were dropped");
            let wakes = file.kind.wakes();
            let woken = if item.edge() {
                item.woken(wakes)
            } else {
                file.kind.poll() & item.events & !BEHAVIOR != 0
            };
            if item.queued.is_none() && woken {
                item.queued = Some(joined);
                item.seen = wakes;
            }
        }
        let mut order: Vec<usize> = (0..self.items.len())
            .filter(|index| self.items[*index].queued.is_some())
            .collect();
        order.sort_by_key(|index| (self.items[*index].queued, *index));
        let mut tail = self.tail;
        let mut ready = Vec::new();
        for index in order {
            if ready.len() == max {
                break;
            }
            let item = &mut self.items[index];
            let file = item.file.upgrade().expect("dead items were dropped");
            let events = file.kind.poll() & item.events & !BEHAVIOR;
            file.kind.polled();
            item.queued = None;
            item.seen = file.kind.wakes();
            if events == 0 {
                continue;
            }
            ready.push((events, item.data));
            if item.events & epoll::EPOLLONESHOT != 0 {
                item.events &= BEHAVIOR;
            } else if !item.edge() {
                tail += 1;
                item.queued = Some(tail);
            }
        }
        self.tail = tail;
        ready
    }

    /// Whether a wait would report something now, without consuming it.
    pub(crate) fn ready(&self) -> bool {
        self.items.iter().any(|item| {
            item.file.upgrade().is_some_and(|file| {
                (!item.edge() || item.queued.is_some() || item.woken(file.kind.wakes()))
                    && file.kind.poll() & item.events & !BEHAVIOR != 0
            })
        })
    }

    /// Keys that fire when a watched file, or the interest list itself, changes.
    pub(crate) fn wait_keys(&self, keys: &mut Vec<WaitKey>) {
        keys.push(WaitKey::Readable(self.queues.id));
        for item in &self.items {
            let Some(file) = item.file.upgrade() else {
                continue;
            };
            let before = keys.len();
            file.kind.wait_keys(keys);
            if item.exclusive() {
                let mut at = before;
                while let Some(key) = keys.get(at) {
                    let id = match key {
                        WaitKey::Readable(id) | WaitKey::Writable(id) => Some(*id),
                        _ => None,
                    };
                    if id.is_some() && id == item.queues {
                        keys.remove(at);
                    } else {
                        at += 1;
                    }
                }
            }
        }
    }

    /// Wakeups of this instance and of every file it watches.
    pub(crate) fn wakes(&self) -> (u64, u64) {
        self.items
            .iter()
            .filter_map(|item| item.file.upgrade())
            .map(|file| file.kind.wakes())
            .fold(
                (self.queues.readable, self.queues.writable),
                |sum, wakes| (sum.0 + wakes.0, sum.1 + wakes.1),
            )
    }

    /// Whether watching `target` from this instance would make a cycle or nest too deep.
    pub(crate) fn would_loop(this: &Rc<OpenFile>, target: &OpenFile) -> bool {
        fn depth(file: &OpenFile, this: &Rc<OpenFile>) -> Option<u32> {
            if std::ptr::eq(file, Rc::as_ptr(this)) {
                return None;
            }
            let super::FileKind::Epoll(epoll) = &file.kind else {
                return Some(0);
            };
            let epoll = epoll.borrow();
            let mut deepest = 0;
            for child in epoll.items.iter().filter_map(|item| item.file.upgrade()) {
                deepest = deepest.max(depth(&child, this)? + 1);
            }
            Some(deepest)
        }
        depth(target, this).is_none_or(|levels| levels > MAX_NESTS)
    }
}
