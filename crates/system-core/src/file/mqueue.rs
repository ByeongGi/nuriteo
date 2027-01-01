//! POSIX message queues: named queues of messages with priorities.

use std::collections::VecDeque;

use crate::abi::epoll;
use crate::socket::SocketRef;
use crate::task::{Cred, Pid, TaskId};
use crate::wait::{FileId, Queues};

/// The most a queue holds whoever asks, and the largest message: Linux's hard limits.
pub(crate) const MESSAGES_MOST: usize = 65536;
pub(crate) const MESSAGE_SIZE_MOST: usize = 16 << 20;
/// One more than the highest priority (`MQ_PRIO_MAX`).
pub(crate) const PRIORITIES: u32 = 32768;

/// Who is told once that a message arrived on the empty queue.
#[derive(Debug, Clone)]
pub(crate) struct Notify {
    pub(crate) pid: Pid,
    pub(crate) how: Told,
}

/// How whoever registered is told.
#[derive(Debug, Clone)]
pub(crate) enum Told {
    /// `SIGEV_NONE`: not at all.
    Not,
    /// `SIGEV_SIGNAL`: by this signal with this value.
    Signal { signal: i32, value: u64 },
    /// `SIGEV_THREAD`: by the cookie, on the netlink socket a thread of the C library reads.
    /// Its last byte says what happened.
    Socket { sock: SocketRef, cookie: [u8; 32] },
}

/// The last byte of a cookie: a message arrived, or the registration was taken back.
pub(crate) const WOKEN_UP: u8 = 1;
pub(crate) const REMOVED: u8 = 2;

#[derive(Debug)]
pub(crate) struct Mqueue {
    pub(crate) queues: Queues,
    /// By priority, highest first; among equals the oldest first.
    messages: VecDeque<(u32, Vec<u8>)>,
    pub(crate) capacity: usize,
    pub(crate) message_size: usize,
    pub(crate) uid: u32,
    pub(crate) gid: u32,
    pub(crate) mode: u32,
    pub(crate) notify: Option<Notify>,
    /// Tasks that wait in `mq_timedreceive`: a message that one of them takes notifies no one.
    pub(crate) receivers: Vec<TaskId>,
}

impl Mqueue {
    pub(crate) fn new(
        id: FileId,
        capacity: usize,
        message_size: usize,
        cred: &Cred,
        mode: u32,
    ) -> Self {
        Self {
            queues: Queues::new(id),
            messages: VecDeque::new(),
            capacity,
            message_size,
            uid: cred.uid,
            gid: cred.gid,
            mode,
            notify: None,
            receivers: Vec::new(),
        }
    }

    pub(crate) fn len(&self) -> usize {
        self.messages.len()
    }

    /// What a read of its file in a mounted `mqueue` says: the bytes in it, and who is told of
    /// a message and how, by its number in `viewer`.
    pub(crate) fn status(&self, viewer: &crate::task::ns::PidNs) -> Vec<u8> {
        let size: usize = self.messages.iter().map(|(_, data)| data.len()).sum();
        let (notify, signal, pid) = self.notify.as_ref().map_or((0, 0, 0), |notify| {
            // `SIGEV_SIGNAL`, `SIGEV_NONE` and `SIGEV_THREAD`.
            let (kind, signal) = match notify.how {
                Told::Signal { signal, .. } => (0, signal),
                Told::Not => (1, 0),
                Told::Socket { .. } => (2, 0),
            };
            (kind, signal, viewer.number(notify.pid.as_u32()))
        });
        format!("QSIZE:{size:<10} NOTIFY:{notify:<5} SIGNO:{signal:<5} NOTIFY_PID:{pid:<6}\n")
            .into_bytes()
    }

    pub(crate) fn full(&self) -> bool {
        self.messages.len() >= self.capacity
    }

    /// Whether `cred` may open the queue for reading and for writing, by its mode.
    pub(crate) fn permits(&self, cred: &Cred, read: bool, write: bool) -> bool {
        if cred.can_over(self.uid, self.gid, crate::task::caps::cap::DAC_OVERRIDE) {
            return true;
        }
        let shift = if cred.uid == self.uid {
            6
        } else if cred.gid == self.gid || cred.groups.as_slice().contains(&self.gid) {
            3
        } else {
            0
        };
        let bits = self.mode >> shift;
        (!read || bits & 4 != 0) && (!write || bits & 2 != 0)
    }

    /// Adds a message behind those of its priority and above.
    pub(crate) fn push(&mut self, priority: u32, data: Vec<u8>) {
        let at = self
            .messages
            .iter()
            .position(|(other, _)| *other < priority)
            .unwrap_or(self.messages.len());
        self.messages.insert(at, (priority, data));
    }

    /// The oldest message of the highest priority.
    pub(crate) fn pop(&mut self) -> Option<(u32, Vec<u8>)> {
        self.messages.pop_front()
    }

    /// Readiness as epoll bits: a message to take, room for one more.
    pub(crate) fn poll(&self) -> u32 {
        let mut events = 0;
        if !self.messages.is_empty() {
            events |= epoll::EPOLLIN | epoll::EPOLLRDNORM;
        }
        if !self.full() {
            events |= epoll::EPOLLOUT | epoll::EPOLLWRNORM;
        }
        events
    }
}
