//! An io_uring: operations a program submits and the completions it collects.
//!
//! On Linux the program and the kernel share two rings in memory. Here the rings are in the
//! program's memory, which the kernel does not see, and the program's host carries entries
//! between them and the kernel inside `io_uring_enter`: it gives each submitted entry as the
//! frame of the ordinary call that does the same work, and gets the finished ones back to
//! write as completions. An operation that would wait is a call parked in a slot of its own
//! ([`crate::wait::Slot::Op`]), which the wakeups of ordinary calls rerun.

use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::rc::Rc;

use super::eventfd::EventFd;
use crate::abi::Errno;
use crate::task::TaskId;
use crate::wait::Queues;

/// Most entries a submission ring has, as Linux `IORING_MAX_ENTRIES` cut to what a host
/// carries in a call.
pub(crate) const MAX_ENTRIES: u32 = 4096;

/// What a submitted entry asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Work {
    /// The call in the frame; its result is the entry's.
    Call,
    /// A `clock_nanosleep` that is a timeout: sleeping to its end is `ETIME`.
    Timeout,
    /// A `ppoll` of one file: the events it found are the result.
    Poll,
    /// Nothing to run: the host knew the result.
    Done(i32),
    /// Cancels the operations submitted with this `user_data`.
    Cancel(u64),
}

/// One submitted entry, as the host gave it.
#[derive(Debug)]
pub(crate) struct Entry {
    pub(crate) user_data: u64,
    pub(crate) work: Work,
    /// `IOSQE_IO_LINK`: the next entry starts when this one succeeded.
    pub(crate) link: bool,
    /// `IOSQE_CQE_SKIP_SUCCESS`: no completion when it succeeds.
    pub(crate) quiet: bool,
    /// The host's own record of where the outputs go, which it gets back with the completion.
    pub(crate) note: Vec<u8>,
    pub(crate) frame: Vec<u8>,
}

/// A finished entry no `io_uring_enter` has taken yet.
#[derive(Debug)]
pub(crate) struct Done {
    pub(crate) user_data: u64,
    pub(crate) res: i32,
    pub(crate) note: Vec<u8>,
    /// The output region of the finished frame.
    pub(crate) out: Vec<u8>,
}

#[derive(Debug)]
pub(crate) struct Ring {
    pub(crate) queues: Queues,
    /// Where the host mapped the rings and the submission entries in the program's memory.
    pub(crate) ring_addr: u64,
    pub(crate) sqes_addr: u64,
    pub(crate) sq_entries: u32,
    pub(crate) cq_entries: u32,
    pub(crate) done: VecDeque<Done>,
    /// Operations started and not finished.
    pub(crate) pending: Rc<Cell<u32>>,
    /// The eventfd that counts completions, from `IORING_REGISTER_EVENTFD`.
    pub(crate) eventfd: Option<Rc<RefCell<EventFd>>>,
}

impl Ring {
    /// What a host that remembers this ring says it is: the address of its rings, with the
    /// sizes of both in the bits a page-aligned address leaves free. A descriptor that came
    /// to mean another ring since the host looked does not pass for it.
    pub(crate) fn token(&self) -> u64 {
        self.ring_addr
            | u64::from(self.sq_entries.trailing_zeros())
            | u64::from(self.cq_entries.trailing_zeros()) << 5
    }

    pub(crate) fn poll(&self) -> u32 {
        use crate::abi::epoll as bits;
        // Submitting never waits here. What is readable is what the kernel holds: completions
        // the host already wrote to the program's ring are the program's to remember.
        let mut ready = bits::EPOLLOUT | bits::EPOLLWRNORM;
        if !self.done.is_empty() {
            ready |= bits::EPOLLIN | bits::EPOLLRDNORM;
        }
        ready
    }
}

/// A running operation: what its parked call carries.
#[derive(Debug)]
pub(crate) struct Op {
    pub(crate) ring: Rc<RefCell<Ring>>,
    pub(crate) user_data: u64,
    pub(crate) work: Work,
    pub(crate) quiet: bool,
    pub(crate) note: Vec<u8>,
    /// The entries linked after it.
    pub(crate) next: VecDeque<Entry>,
    pending: Rc<Cell<u32>>,
}

impl Op {
    pub(crate) fn new(ring: &Rc<RefCell<Ring>>, entry: &mut Entry, next: VecDeque<Entry>) -> Self {
        let pending = Rc::clone(&ring.borrow().pending);
        pending.set(pending.get() + 1);
        Self {
            ring: Rc::clone(ring),
            user_data: entry.user_data,
            work: entry.work,
            quiet: entry.quiet,
            note: std::mem::take(&mut entry.note),
            next,
            pending,
        }
    }
}

impl Drop for Op {
    fn drop(&mut self) {
        self.pending.set(self.pending.get().saturating_sub(1));
    }
}

/// What system calls leave for the kernel to do once they returned: entries to start, and
/// rings whose last descriptor closed.
#[derive(Debug, Default)]
pub(crate) struct Deferred {
    pub(crate) starts: Vec<(TaskId, Rc<RefCell<Ring>>, VecDeque<Entry>)>,
    pub(crate) closed: Vec<Rc<RefCell<Ring>>>,
}

impl Deferred {
    pub(crate) fn is_empty(&self) -> bool {
        self.starts.is_empty() && self.closed.is_empty()
    }
}

/// Bytes of one entry before its note and frame: its length, `user_data`, the work and its
/// argument, the flags, and the length of the note.
pub(crate) const ENTRY_HEADER: usize = 32;
/// Bytes before the completions the host takes: the operations still running, the
/// completions left behind, and the room the first of them needs when it had too little.
pub(crate) const TAKEN_HEADER: usize = 12;
/// Bytes of one completion before its note and output: its length, `user_data`, the result,
/// and the length of the note.
pub(crate) const DONE_HEADER: usize = 20;

const LINK: u32 = 1;
const QUIET: u32 = 2;

fn u32_at(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(bytes[at..at + 4].try_into().expect("four bytes"))
}

fn u64_at(bytes: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(bytes[at..at + 8].try_into().expect("eight bytes"))
}

/// Reads the entries after the header of what the host gave.
pub(crate) fn entries(mut bytes: &[u8]) -> Result<VecDeque<Entry>, Errno> {
    let mut found = VecDeque::new();
    while !bytes.is_empty() {
        if bytes.len() < ENTRY_HEADER {
            return Err(Errno::EINVAL);
        }
        let length = u32_at(bytes, 0) as usize;
        let note = u32_at(bytes, 28) as usize;
        if length < ENTRY_HEADER + note || length > bytes.len() {
            return Err(Errno::EINVAL);
        }
        let argument = u64_at(bytes, 16);
        let work = match u32_at(bytes, 12) {
            0 => Work::Call,
            1 => Work::Timeout,
            2 => Work::Poll,
            3 => Work::Done(i32::from_le_bytes(
                bytes[16..20].try_into().expect("four bytes"),
            )),
            4 => Work::Cancel(argument),
            _ => return Err(Errno::EINVAL),
        };
        let flags = u32_at(bytes, 24);
        found.push_back(Entry {
            user_data: u64_at(bytes, 4),
            work,
            link: flags & LINK != 0,
            quiet: flags & QUIET != 0,
            note: bytes[ENTRY_HEADER..ENTRY_HEADER + note].to_vec(),
            frame: bytes[ENTRY_HEADER + note..length].to_vec(),
        });
        bytes = &bytes[length..];
    }
    Ok(found)
}

impl Done {
    pub(crate) fn len(&self) -> usize {
        DONE_HEADER + self.note.len() + self.out.len()
    }

    pub(crate) fn encode(&self, to: &mut [u8]) {
        let length = u32::try_from(self.len()).expect("a completion fits a frame");
        to[..4].copy_from_slice(&length.to_le_bytes());
        to[4..12].copy_from_slice(&self.user_data.to_le_bytes());
        to[12..16].copy_from_slice(&self.res.to_le_bytes());
        let note = u32::try_from(self.note.len()).expect("a note fits a frame");
        to[16..20].copy_from_slice(&note.to_le_bytes());
        let (head, out) = to[DONE_HEADER..].split_at_mut(self.note.len());
        head.copy_from_slice(&self.note);
        out[..self.out.len()].copy_from_slice(&self.out);
    }
}
