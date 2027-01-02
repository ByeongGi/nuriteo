//! Files of `/proc` and `/sys` that say when what they tell has changed.
//!
//! Such a file is always readable, so that `poll` for reading returns at once; that it changed
//! is `POLLPRI` and `POLLERR`. There are two ways to have heard of it. A file of `/sys` and of
//! the control groups, as Linux `kernfs_generic_poll`, goes on saying so until it is read from
//! the start, and says so at first. The mount tables and the names of the host, as
//! `mounts_poll` and `proc_sys_poll`, say so to one `poll`, and not of what was before the
//! `open`.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use crate::abi::epoll;
use crate::vfs::ProcNode;
use crate::wait::{FileId, Queues, WaitKey};

const READABLE: u32 = epoll::EPOLLIN | epoll::EPOLLRDNORM;
const NEWS: u32 = epoll::EPOLLERR | epoll::EPOLLPRI;

/// What may change under the files that are open on it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum BellKey {
    /// A file of `/sys` or of a control group.
    Node(ProcNode),
    /// What is mounted in the mount namespace with this number.
    Mounts(u64),
    /// The host name or the domain name, by its place in the UTS namespace. Linux has one of
    /// these for all namespaces too.
    Name(usize),
}

/// The changes of one thing, for as long as a file is open on it.
#[derive(Debug)]
pub(crate) struct Bell {
    queues: Queues,
    rung: u64,
}

impl Bell {
    pub(crate) fn new(id: FileId) -> Self {
        Self {
            queues: Queues::new(id),
            rung: 0,
        }
    }

    pub(crate) fn ring(&mut self, wakes: &mut Vec<WaitKey>) {
        self.rung += 1;
        self.queues.wake_all(wakes);
    }
}

/// How an open file hears of changes.
#[derive(Debug, Clone)]
pub(crate) struct Listener {
    pub(crate) key: BellKey,
    bell: Rc<RefCell<Bell>>,
    /// The changes it heard of; `None` before the first reading.
    heard: Rc<Cell<Option<u64>>>,
}

impl Listener {
    pub(crate) fn new(key: BellKey, bell: Rc<RefCell<Bell>>) -> Self {
        let rung = bell.borrow().rung;
        let heard = match key {
            BellKey::Node(_) => None,
            BellKey::Mounts(_) | BellKey::Name(_) => Some(rung),
        };
        Self {
            key,
            bell,
            heard: Rc::new(Cell::new(heard)),
        }
    }

    fn hear(&self) {
        self.heard.set(Some(self.bell.borrow().rung));
    }

    fn poll(&self) -> u32 {
        let news = self.heard.get() != Some(self.bell.borrow().rung);
        match self.key {
            BellKey::Node(_) => super::ALWAYS_READY | if news { NEWS } else { 0 },
            BellKey::Mounts(_) => READABLE | if news { NEWS } else { 0 },
            BellKey::Name(_) if news => READABLE | NEWS,
            BellKey::Name(_) => super::ALWAYS_READY,
        }
    }
}

/// What an open file of `/proc` or `/sys` keeps.
#[derive(Debug, Clone)]
pub(crate) struct ProcFile {
    /// The bytes it held when it was opened, or when it was last read from the start.
    bytes: Rc<RefCell<Rc<[u8]>>>,
    pub(crate) listener: Option<Listener>,
}

impl From<Vec<u8>> for ProcFile {
    fn from(bytes: Vec<u8>) -> Self {
        Self {
            bytes: Rc::new(RefCell::new(bytes.into())),
            listener: None,
        }
    }
}

impl ProcFile {
    pub(crate) fn bytes(&self) -> Rc<[u8]> {
        Rc::clone(&self.bytes.borrow())
    }

    /// It is read from the start, where it says `bytes` now.
    pub(crate) fn read_anew(&self, bytes: Vec<u8>) {
        *self.bytes.borrow_mut() = bytes.into();
        if let Some(listener) = &self.listener
            && let BellKey::Node(_) = listener.key
        {
            listener.hear();
        }
    }

    pub(super) fn poll(&self) -> u32 {
        (self.listener.as_ref()).map_or(super::ALWAYS_READY, Listener::poll)
    }

    /// Somebody was told what [`Self::poll`] says.
    pub(super) fn polled(&self) {
        if let Some(listener) = &self.listener
            && !matches!(listener.key, BellKey::Node(_))
        {
            listener.hear();
        }
    }

    pub(super) fn queues(&self) -> Option<Queues> {
        let listener = self.listener.as_ref()?;
        Some(listener.bell.borrow().queues)
    }
}
