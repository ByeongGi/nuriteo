//! The kernel behind numeric task ids and slots, with a recycled request buffer.

use std::collections::{BTreeMap, VecDeque};

use system_core::abi::{Errno, FRAME_HEADER_LENGTH, FRAME_MAX_DATA_LENGTH};
use system_core::host::Host;
use system_core::wait::{Reply, Slot, SysOutcome};
use system_core::{Kernel, ProcessImage, TaskId};

/// Largest frame a channel slot carries: the header plus the largest data area.
pub const MAX_FRAME_LENGTH: usize = FRAME_HEADER_LENGTH + FRAME_MAX_DATA_LENGTH;

/// What submitting a request did, as the host sees it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum Outcome {
    /// The call finished; [`Driver::reply`] holds the return value and output bytes.
    Done = 0,
    /// The call parked; its reply arrives later through [`Driver::next_completion`].
    Blocked = 1,
    /// The caller exited; no reply is written.
    Exited = 2,
}

/// A slot number as the host passes it: `0` is `sync`, `1` is `park`.
#[must_use]
pub fn slot_from_raw(raw: u32) -> Option<Slot> {
    match raw {
        0 => Some(Slot::Sync),
        1 => Some(Slot::Park),
        _ => None,
    }
}

/// The host's number for `slot`.
#[must_use]
pub fn slot_to_raw(slot: Slot) -> u32 {
    match slot {
        Slot::Sync => 0,
        Slot::Park => 1,
    }
}

fn length_field(frame: &[u8], at: usize) -> usize {
    frame
        .get(at..at + 4)
        .and_then(|bytes| bytes.try_into().ok())
        .map_or(usize::MAX, |bytes| {
            usize::try_from(u32::from_le_bytes(bytes)).unwrap_or(usize::MAX)
        })
}

/// The byte length a frame's header claims, or `usize::MAX` when the header is cut short.
fn claimed_length(frame: &[u8]) -> usize {
    FRAME_HEADER_LENGTH
        .saturating_add(length_field(frame, FRAME_IN_LEN))
        .saturating_add(length_field(frame, FRAME_OUT_LEN))
}

/// The output region the header names, or nothing when the header claims more than the frame
/// holds: the kernel rejected such a frame, and its reply carries no output.
fn output_region(frame: &[u8]) -> &[u8] {
    let start = FRAME_HEADER_LENGTH.saturating_add(length_field(frame, FRAME_IN_LEN));
    let end = start.saturating_add(length_field(frame, FRAME_OUT_LEN));
    frame.get(start..end).unwrap_or_default()
}

const FRAME_IN_LEN: usize = 72;
const FRAME_OUT_LEN: usize = 76;

/// A finished call the host copies back into the caller's slot.
#[derive(Debug)]
struct Finished {
    task: u32,
    slot: u32,
    ret: i64,
    frame: Option<Vec<u8>>,
}

impl Finished {
    fn of(reply: Reply) -> Self {
        Self {
            task: reply.task.as_u32(),
            slot: slot_to_raw(reply.slot),
            ret: reply.ret,
            frame: Some(reply.into_frame()),
        }
    }

    fn rejected(task: u32, slot: u32, errno: Errno) -> Self {
        Self {
            task,
            slot,
            ret: -i64::from(errno.as_raw()),
            frame: None,
        }
    }
}

/// The reply the host reads after [`Outcome::Done`] or [`Driver::next_completion`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReplyView<'a> {
    /// Task whose call finished.
    pub task: u32,
    /// Slot the call came through, as [`slot_to_raw`] numbers it.
    pub slot: u32,
    /// Return value; negative is `-errno`.
    pub ret: i64,
    /// The output region of the request frame, written by the handler.
    pub output: &'a [u8],
    /// The whole request frame the output region belongs to; empty for a rejected call.
    pub frame: &'a [u8],
}

/// One kernel, the task ids the host may name, and the request and reply buffers.
pub struct Driver {
    kernel: Kernel,
    tasks: BTreeMap<u32, TaskId>,
    request: Vec<u8>,
    current: Option<Finished>,
    completions: VecDeque<Reply>,
}

impl std::fmt::Debug for Driver {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Driver")
            .field("tasks", &self.tasks)
            .field("pending", &self.completions.len())
            .finish_non_exhaustive()
    }
}

impl Driver {
    /// Boots a kernel on `host`; the initial task (`1`) is the only task the host may name.
    pub fn new(host: impl Host + 'static) -> Self {
        Self {
            kernel: Kernel::new(host),
            tasks: BTreeMap::from([(TaskId::INIT.as_u32(), TaskId::INIT)]),
            request: Vec::new(),
            current: None,
            completions: VecDeque::new(),
        }
    }

    /// A request buffer of `len` bytes, or `None` above [`MAX_FRAME_LENGTH`].
    ///
    /// The bytes are whatever earlier frames left there: the host writes every byte the kernel
    /// reads and may skip an output tail the kernel only writes. The buffer keeps its longest
    /// length, so a short request between long ones costs no refill.
    ///
    /// Its address can change after every [`Driver::submit`], so the host asks again before
    /// each request. The last reply's output stays readable until this call, which reuses that
    /// reply's frame allocation.
    pub fn request_buffer(&mut self, len: usize) -> Option<&mut [u8]> {
        if len > MAX_FRAME_LENGTH {
            return None;
        }
        if self.request.capacity() == 0
            && let Some(frame) = self
                .current
                .as_mut()
                .and_then(|current| current.frame.take())
        {
            self.request = frame;
        }
        if self.request.len() < len {
            self.request.resize(len, 0);
        }
        Some(&mut self.request[..len])
    }

    /// Runs the first `len` bytes of the request buffer for `task` through `slot`.
    ///
    /// A task or slot the kernel does not know finishes with `ESRCH` or `EINVAL`.
    pub fn submit(&mut self, task: u32, slot: u32, len: usize) -> Outcome {
        let (Some(id), Some(slot_id)) = (self.tasks.get(&task).copied(), slot_from_raw(slot))
        else {
            let errno = if self.tasks.contains_key(&task) {
                Errno::EINVAL
            } else {
                Errno::ESRCH
            };
            self.current = Some(Finished::rejected(task, slot, errno));
            return Outcome::Done;
        };
        // The kernel reads as far as the header claims; past `len` lie bytes of older frames.
        if claimed_length(&self.request) > len {
            self.request.truncate(len);
        }
        let frame = std::mem::take(&mut self.request);
        let outcome = self.kernel.submit(id, slot_id, frame);
        self.collect();
        match outcome {
            SysOutcome::Done(reply) => {
                self.current = Some(Finished::of(reply));
                Outcome::Done
            }
            SysOutcome::Blocked => Outcome::Blocked,
            SysOutcome::Exited => Outcome::Exited,
        }
    }

    /// The last finished call: the direct reply of [`Driver::submit`] or the completion
    /// [`Driver::next_completion`] moved here.
    #[must_use]
    pub fn reply(&self) -> Option<ReplyView<'_>> {
        let finished = self.current.as_ref()?;
        let frame = finished.frame.as_deref().unwrap_or_default();
        Some(ReplyView {
            task: finished.task,
            slot: finished.slot,
            ret: finished.ret,
            output: output_region(frame),
            frame,
        })
    }

    /// Replies of parked calls not yet handed to the host.
    #[must_use]
    pub fn pending(&self) -> usize {
        self.completions.len()
    }

    /// Moves the oldest parked call's reply into [`Driver::reply`]; `false` when none is left.
    pub fn next_completion(&mut self) -> bool {
        let Some(reply) = self.completions.pop_front() else {
            return false;
        };
        self.current = Some(Finished::of(reply));
        true
    }

    /// Reruns parked calls whose deadline passed.
    pub fn tick(&mut self) {
        self.kernel.tick();
        self.collect();
    }

    /// Drops the call parked in `slot` of `task`; returns whether one was parked.
    pub fn cancel(&mut self, task: u32, slot: u32) -> bool {
        let (Some(id), Some(slot)) = (self.tasks.get(&task).copied(), slot_from_raw(slot)) else {
            return false;
        };
        let cancelled = self.kernel.cancel(id, slot);
        self.collect();
        cancelled
    }

    /// Interrupts every parked call of `task` as a signal would.
    pub fn interrupt(&mut self, task: u32) {
        if let Some(id) = self.tasks.get(&task).copied() {
            self.kernel.interrupt(id);
            self.collect();
        }
    }

    /// Creates a child process of `parent` with an empty image; returns its task id.
    pub fn create_process(&mut self, parent: u32) -> Option<u32> {
        let parent = *self.tasks.get(&parent)?;
        let child = self
            .kernel
            .create_process(parent, ProcessImage::default())?;
        Some(self.register(child))
    }

    /// Adds a thread to the process of `sibling`; returns its task id.
    pub fn create_thread(&mut self, sibling: u32) -> Option<u32> {
        let sibling = *self.tasks.get(&sibling)?;
        let thread = self.kernel.create_thread(sibling)?;
        Some(self.register(thread))
    }

    /// `ENOSYS` calls by syscall number, in ascending number order.
    pub fn enosys_counts(&self) -> impl Iterator<Item = (u32, u64)> + '_ {
        self.kernel.enosys_counts()
    }

    fn register(&mut self, task: TaskId) -> u32 {
        let raw = task.as_u32();
        self.tasks.insert(raw, task);
        raw
    }

    fn collect(&mut self) {
        self.completions.extend(self.kernel.completions());
    }
}
