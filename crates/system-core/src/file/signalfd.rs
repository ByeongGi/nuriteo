//! signalfd: pending signals read as records, and pidfd: a process as a file.

use std::cell::{Cell, RefCell};
use std::rc::{Rc, Weak};

use crate::abi::epoll;
use crate::task::Pid;
use crate::task::signal::SigSet;
use crate::wait::{FileId, Queues, WaitKey};

/// `struct signalfd_siginfo`.
pub(crate) const SIGINFO_SIZE: usize = 128;

/// A signalfd is readable while a signal of its mask is pending for the task that asks. The
/// file cannot see tasks, so the kernel keeps the pending set of the task whose call runs in
/// a cell every signalfd shares, and each call that looks does so while it is that task's.
#[derive(Debug)]
pub(crate) struct SignalFd {
    pub(crate) queues: Queues,
    pub(crate) mask: SigSet,
    /// The pending signals of the task whose call runs.
    pending: Rc<Cell<u64>>,
}

impl SignalFd {
    pub(crate) fn new(id: FileId, mask: SigSet, pending: Rc<Cell<u64>>) -> Self {
        Self {
            queues: Queues::new(id),
            mask,
            pending,
        }
    }

    pub(crate) fn poll(&self) -> u32 {
        if self.pending.get() & self.mask.raw() != 0 {
            epoll::EPOLLIN | epoll::EPOLLRDNORM
        } else {
            0
        }
    }
}

/// A pidfd: readable once its process has ended.
#[derive(Debug)]
pub(crate) struct PidFd {
    pub(crate) queues: Queues,
    pub(crate) pid: Pid,
    pub(crate) ended: bool,
    /// It was waited for too.
    pub(crate) gone: bool,
}

impl PidFd {
    pub(crate) fn poll(&self) -> u32 {
        if self.gone {
            epoll::EPOLLIN | epoll::EPOLLRDNORM | epoll::EPOLLHUP
        } else if self.ended {
            epoll::EPOLLIN | epoll::EPOLLRDNORM
        } else {
            0
        }
    }
}

/// Every pidfd that is open, to be told when its process ends.
#[derive(Debug, Default)]
pub(crate) struct PidFds {
    open: Vec<Weak<RefCell<PidFd>>>,
}

impl PidFds {
    pub(crate) fn add(&mut self, file: &Rc<RefCell<PidFd>>) {
        self.open.retain(|file| file.strong_count() > 0);
        self.open.push(Rc::downgrade(file));
    }

    /// Process `pid` ended: its pidfds are readable from now on.
    pub(crate) fn ended(&mut self, pid: Pid, woken: &mut Vec<WaitKey>) {
        self.change(pid, woken, |file| !std::mem::replace(&mut file.ended, true));
    }

    /// Process `pid` was waited for, and there is nothing left of it.
    pub(crate) fn gone(&mut self, pid: Pid, woken: &mut Vec<WaitKey>) {
        self.change(pid, woken, |file| {
            file.ended = true;
            !std::mem::replace(&mut file.gone, true)
        });
    }

    fn change(
        &mut self,
        pid: Pid,
        woken: &mut Vec<WaitKey>,
        mut change: impl FnMut(&mut PidFd) -> bool,
    ) {
        self.open.retain(|file| {
            let Some(file) = file.upgrade() else {
                return false;
            };
            let mut file = file.borrow_mut();
            if file.pid == pid && change(&mut file) {
                file.queues.wake_readers(woken);
            }
            true
        });
    }
}
