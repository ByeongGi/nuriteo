//! The kernel behind numeric task ids and slots, with a recycled request buffer.

use std::collections::VecDeque;
use std::net::SocketAddr;

use system_core::abi::{Errno, FRAME_HEADER_LENGTH, FRAME_MAX_DATA_LENGTH};
use system_core::host::{ConnId, Host, HostEvent, Outbound, PortEvent};
use system_core::wait::{Reply, Slot, SysOutcome};
use system_core::{Kernel, Pid, ProcessImage, TaskId, WatchEvent, WatchId};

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
        Slot::Op(_) => unreachable!("a ring's operation replies to its ring, not to a host"),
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

/// One kernel and the request and reply buffers.
///
/// The host binds each channel to a task, so any task the kernel knows may submit.
pub struct Driver {
    kernel: Kernel,
    request: Vec<u8>,
    current: Option<Finished>,
    completions: VecDeque<Reply>,
}

impl std::fmt::Debug for Driver {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Driver")
            .field("pending", &self.completions.len())
            .finish_non_exhaustive()
    }
}

impl Driver {
    /// Boots a kernel on `host` with `/` in memory; the host names no task until it creates a
    /// process.
    pub fn new(host: impl Host + 'static) -> Self {
        Self::with_kernel(Kernel::new(host))
    }

    /// Drives a booted `kernel`.
    #[must_use]
    pub fn with_kernel(kernel: Kernel) -> Self {
        Self {
            kernel,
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
        let (Some(id), Some(slot_id)) = (self.task(task), slot_from_raw(slot)) else {
            let errno = if self.task(task).is_some() {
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
        let (Some(id), Some(slot)) = (self.task(task), slot_from_raw(slot)) else {
            return false;
        };
        let cancelled = self.kernel.cancel(id, slot);
        self.collect();
        cancelled
    }

    /// Creates a child process of the process `parent` (`1` is init) with an empty image, as
    /// root when `root`; returns its task id, which equals its pid.
    pub fn create_process(&mut self, parent: u32, root: bool) -> Option<u32> {
        let child =
            self.kernel
                .create_process_as(Pid::from_raw(parent), ProcessImage::default(), root)?;
        Some(child.as_u32())
    }

    /// Adds a thread to the process of `sibling`; returns its task id.
    pub fn create_thread(&mut self, sibling: u32) -> Option<u32> {
        let thread = self.kernel.create_thread(self.task(sibling)?)?;
        Some(thread.as_u32())
    }

    /// The pid of the process `task` belongs to, or `None` when the task has exited.
    #[must_use]
    pub fn pid_of(&self, task: u32) -> Option<u32> {
        self.kernel.pid_of(TaskId::from_raw(task)).map(Pid::as_u32)
    }

    /// The runner of `pid` failed to start after `start_process` accepted it; the process
    /// exits with status 127.
    pub fn start_failed(&mut self, pid: u32) {
        self.kernel
            .host_event(HostEvent::StartFailed(Pid::from_raw(pid)));
        self.collect();
    }

    /// The runner of `task` stopped without `exit`; its process ends as killed by `SIGKILL`.
    pub fn runner_lost(&mut self, task: u32) {
        self.kernel
            .host_event(HostEvent::RunnerLost(TaskId::from_raw(task)));
        self.collect();
    }

    /// Reports how a relayed connection went: connected, failed, closed, or reset.
    pub fn net_event(&mut self, event: HostEvent) {
        self.kernel.host_event(event);
        self.collect();
    }

    /// Takes up to `max` bytes the guest sent on `conn`; `None` for an unknown connection.
    pub fn net_take(&mut self, conn: u32, max: usize) -> Option<Outbound> {
        let out = self.kernel.net_take(ConnId(conn), max);
        self.collect();
        out
    }

    /// Offers bytes the remote end sent on `conn`; returns how many the guest took.
    pub fn net_give(&mut self, conn: u32, data: &[u8]) -> usize {
        let taken = self.kernel.net_give(ConnId(conn), data);
        self.collect();
        taken
    }

    /// Delivers a datagram from `from` to the guest's UDP `port`.
    pub fn net_datagram(&mut self, port: u16, from: SocketAddr, data: &[u8]) {
        self.kernel.net_datagram(port, from, data);
        self.collect();
    }

    /// Opens a host connection to the guest listener for `dest`; returns its id.
    ///
    /// # Errors
    ///
    /// As [`Kernel::net_accept`].
    pub fn net_accept(&mut self, dest: SocketAddr, peer: SocketAddr) -> Result<u32, Errno> {
        let conn = self.kernel.net_accept(dest, peer);
        self.collect();
        conn.map(|conn| conn.0)
    }

    /// Every TCP socket listening now.
    #[must_use]
    pub fn listeners(&self) -> Vec<PortEvent> {
        self.kernel.listeners()
    }

    /// Subscribes the host to inotify events on `path`; returns the subscription id.
    ///
    /// # Errors
    ///
    /// As [`Kernel::watch`].
    pub fn watch(&mut self, path: &[u8], mask: u32) -> Result<u32, Errno> {
        let watch = self.kernel.watch(path, mask);
        self.collect();
        watch.map(|watch| watch.0)
    }

    /// Ends a host subscription; returns whether it existed.
    pub fn unwatch(&mut self, watch: u32) -> bool {
        let removed = self.kernel.unwatch(WatchId(watch));
        self.collect();
        removed
    }

    /// Events for host subscriptions, oldest first.
    pub fn watch_events(&mut self) -> Vec<WatchEvent> {
        self.kernel.watch_events().collect()
    }

    /// Commits `/` now.
    ///
    /// # Errors
    ///
    /// `EIO` when the device fails.
    pub fn sync(&mut self) -> Result<(), Errno> {
        self.kernel.sync()
    }

    /// Installs a built-in program's placeholder at `path` in `/bin` or `/usr/bin`.
    ///
    /// # Errors
    ///
    /// As [`Kernel::install_program`].
    pub fn install_program(&mut self, path: &[u8]) -> Result<(), Errno> {
        let installed = self.kernel.install_program(path);
        self.collect();
        installed
    }

    /// `ENOSYS` calls by syscall number, in ascending number order.
    pub fn enosys_counts(&self) -> impl Iterator<Item = (u32, u64)> + '_ {
        self.kernel.enosys_counts()
    }

    fn task(&self, raw: u32) -> Option<TaskId> {
        let task = TaskId::from_raw(raw);
        self.kernel.pid_of(task).map(|_| task)
    }

    fn collect(&mut self) {
        self.completions.extend(self.kernel.completions());
    }
}
