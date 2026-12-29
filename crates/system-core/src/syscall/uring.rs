//! io_uring: `io_uring_setup`, `io_uring_enter`, `io_uring_register`.
//!
//! The rings are in the program's memory, where its host reads and writes them; see
//! [`crate::file::uring`]. `io_uring_enter` is how entries get here and completions get back.

use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::rc::Rc;

use super::{CallResult, Cx, Stop, SysResult, count};
use crate::abi::{Cloexec, Errno, Fd, OpenFlags, Timespec, open};
use crate::file::FileKind;
use crate::file::uring::{MAX_ENTRIES, Ring, TAKEN_HEADER, entries};
use crate::time;
use crate::wait::{Queues, Resume, WaitKey};

/// `IORING_REGISTER_EVENTFD`, `IORING_UNREGISTER_EVENTFD` and `IORING_REGISTER_EVENTFD_ASYNC`.
const REGISTER_EVENTFD: u32 = 4;
const UNREGISTER_EVENTFD: u32 = 5;
const REGISTER_EVENTFD_ASYNC: u32 = 7;
/// What a host asks to find the rings of a descriptor: where they are and how large.
const WHERE_RINGS: u32 = 0x100;
const WHERE_ENTRIES: u32 = 0x101;
const HOW_MANY: u32 = 0x102;

/// In what `io_uring_enter` returns: completions wait to be taken, and operations still run.
const WAITING: i64 = 1 << 32;
const RUNNING: i64 = 1 << 33;

impl Cx<'_> {
    /// `io_uring_setup`: a ring of `sq_entries` submissions and `cq_entries` completions,
    /// which the host mapped at `ring_addr` and `sqes_addr` of the program's memory.
    pub(super) fn io_uring_setup(
        &mut self,
        sq_entries: u32,
        cq_entries: u32,
        ring_addr: i64,
        sqes_addr: i64,
    ) -> SysResult {
        let sized = |entries: u32, most: u32| entries.is_power_of_two() && entries <= most;
        if !sized(sq_entries, MAX_ENTRIES) || !sized(cq_entries, 2 * MAX_ENTRIES) {
            return Err(Errno::EINVAL);
        }
        let aligned = |addr: i64| addr > 0 && addr % 4096 == 0;
        if cq_entries < sq_entries || !aligned(ring_addr) || !aligned(sqes_addr) {
            return Err(Errno::EINVAL);
        }
        let ring = Ring {
            queues: Queues::new(self.new_file_id()),
            ring_addr: ring_addr.cast_unsigned(),
            sqes_addr: sqes_addr.cast_unsigned(),
            sq_entries,
            cq_entries,
            done: VecDeque::new(),
            pending: Rc::new(Cell::new(0)),
            eventfd: None,
        };
        self.install(
            FileKind::Ring(Rc::new(RefCell::new(ring))),
            OpenFlags::from_bits(open::O_RDWR),
            Cloexec::Close,
        )
    }

    fn ring(&self, fd: Fd) -> Result<Rc<RefCell<Ring>>, Errno> {
        match &self.file(fd)?.kind {
            FileKind::Ring(ring) => Ok(Rc::clone(ring)),
            _ => Err(Errno::EOPNOTSUPP),
        }
    }

    /// The submitting half of `io_uring_enter`: takes the entries in `given`, which are
    /// started before it returns. Returns their number, with [`WAITING`] and [`RUNNING`] for
    /// what the ring holds then. `ESTALE` when the host's address for the rings is not this
    /// ring's: the descriptor is of another ring than the one it remembers.
    pub(super) fn io_uring_enter(&mut self, fd: Fd, ring_addr: i64, given: &[u8]) -> CallResult {
        let ring = self.ring(fd)?;
        if ring.borrow().token() != ring_addr.cast_unsigned() {
            return Err(Errno::ESTALE.into());
        }
        let taken = match self.state.resume {
            Resume::Submitted { count } => count,
            _ => {
                let submitted = entries(given)?;
                let count = submitted.len();
                if count > 0 {
                    self.state.resume = Resume::Submitted { count };
                    let wait = ring.borrow().queues.id;
                    self.vfs
                        .uring
                        .starts
                        .push((self.task, Rc::clone(&ring), submitted));
                    // They are started when this returns; then it says what they came to.
                    return Err(Stop::Block(vec![WaitKey::Readable(wait)]));
                }
                0
            }
        };
        let ring = ring.borrow();
        let mut ret = count(taken);
        if !ring.done.is_empty() {
            ret |= WAITING;
        }
        if ring.pending.get() > 0 {
            ret |= RUNNING;
        }
        Ok(ret)
    }

    /// The collecting half: writes the completions there are to `out`, at most `room` of
    /// them, after waiting for `wanted`. Returns the bytes written.
    pub(super) fn uring_take(
        &mut self,
        fd: Fd,
        ring_addr: i64,
        want: i64,
        out: &mut [u8],
        timeout: Option<Timespec>,
    ) -> CallResult {
        if out.len() < TAKEN_HEADER {
            return Err(Errno::EINVAL.into());
        }
        let ring = self.ring(fd)?;
        let mut ring = ring.borrow_mut();
        if ring.token() != ring_addr.cast_unsigned() {
            return Err(Errno::ESTALE.into());
        }
        let room = usize::try_from(want >> 32).map_err(|_| Errno::EINVAL)?;
        let wanted = usize::try_from(want & 0xffff_ffff)
            .expect("masked")
            .min(room);
        let timeout = timeout.map(time::valid).transpose()?;
        if let Some(span) = timeout
            && self.state.deadline.is_none()
        {
            self.state.deadline = Some(time::add(self.host.monotonic(), span));
        }
        if ring.done.len() < wanted && !self.expired() {
            if self.state.interrupted {
                return Err(Errno::EINTR.into());
            }
            return Err(Stop::Block(vec![WaitKey::Readable(ring.queues.id)]));
        }
        let mut written = TAKEN_HEADER;
        let mut taken = 0;
        while taken < room
            && let Some(done) = ring.done.front()
            && written + done.len() <= out.len()
        {
            done.encode(&mut out[written..]);
            written += done.len();
            taken += 1;
            ring.done.pop_front();
        }
        // One that fits no such buffer is asked for again with a larger one.
        let needs = match ring.done.front() {
            Some(done) if taken == 0 && room > 0 => TAKEN_HEADER + done.len(),
            _ => 0,
        };
        let left = u32::try_from(ring.done.len()).unwrap_or(u32::MAX);
        let needs = u32::try_from(needs).expect("a completion fits a frame");
        out[..4].copy_from_slice(&ring.pending.get().to_le_bytes());
        out[4..8].copy_from_slice(&left.to_le_bytes());
        out[8..12].copy_from_slice(&needs.to_le_bytes());
        Ok(count(written))
    }

    /// `io_uring_register`: the eventfd that counts completions. The rest of what Linux
    /// registers (fixed files and buffers, restrictions, worker limits) is `EINVAL`.
    pub(super) fn io_uring_register(&mut self, fd: Fd, opcode: u32, value: i64) -> SysResult {
        let ring = self.ring(fd)?;
        match opcode {
            REGISTER_EVENTFD | REGISTER_EVENTFD_ASYNC => {
                let file = self.file(Fd::from_raw(value))?;
                let FileKind::EventFd(eventfd) = &file.kind else {
                    return Err(Errno::EINVAL);
                };
                let mut ring = ring.borrow_mut();
                if ring.eventfd.is_some() {
                    return Err(Errno::EBUSY);
                }
                ring.eventfd = Some(Rc::clone(eventfd));
                Ok(0)
            }
            UNREGISTER_EVENTFD => match ring.borrow_mut().eventfd.take() {
                Some(_) => Ok(0),
                None => Err(Errno::ENXIO),
            },
            WHERE_RINGS => Ok(ring.borrow().ring_addr.cast_signed()),
            WHERE_ENTRIES => Ok(ring.borrow().sqes_addr.cast_signed()),
            HOW_MANY => {
                let ring = ring.borrow();
                Ok(i64::from(ring.sq_entries) | i64::from(ring.cq_entries) << 32)
            }
            _ => Err(Errno::EINVAL),
        }
    }
}
