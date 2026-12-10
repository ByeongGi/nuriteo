//! The kernel: one instance owns every process, file, and inode, and every parked call.

use std::collections::BTreeMap;

use crate::abi::{Errno, Request, Syscall, decode_request, set_frame_ret};
use crate::file;
use crate::host::{Host, HostEvent};
use crate::syscall::{self, Stop};
use crate::task::{ProcessImage, TaskId, Tasks};
use crate::vfs::Vfs;
use crate::wait::{CallState, Reply, Resume, Slot, SysOutcome, WaitQueues};

/// A virtual Linux kernel driven by request frames, one call at a time.
///
/// A call that cannot finish parks in its slot. The kernel reruns it when one of its wait keys
/// fires or its deadline passes, and queues the reply for [`Kernel::completions`].
pub struct Kernel {
    pub(crate) tasks: Tasks,
    pub(crate) vfs: Vfs,
    pub(crate) host: Box<dyn Host>,
    pub(crate) next_id: u64,
    waits: WaitQueues,
    enosys: BTreeMap<u32, u64>,
}

impl std::fmt::Debug for Kernel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Kernel")
            .field("tasks", &self.tasks)
            .field("waits", &self.waits)
            .field("enosys", &self.enosys)
            .finish_non_exhaustive()
    }
}

impl Kernel {
    /// Boots a kernel with `/`, `/tmp`, `/dev`, `/proc`, the seeded `/etc`, home, and
    /// `/workspace` directories, and the initial process (pid 1) whose cwd is `/`.
    pub fn new(host: impl Host + 'static) -> Self {
        let mut vfs = Vfs::new(host.now());
        let root = vfs.root();
        vfs.acquire(root);
        Self {
            tasks: Tasks::new(root, host.monotonic()),
            vfs,
            host: Box::new(host),
            next_id: 1,
            waits: WaitQueues::default(),
            enosys: BTreeMap::new(),
        }
    }

    /// Runs the request in `frame` for `task` through `slot`.
    ///
    /// Calls woken by this one finish too; their replies wait in [`Kernel::completions`].
    ///
    /// # Panics
    ///
    /// Panics when `slot` of `task` already holds a parked call.
    pub fn submit(&mut self, task: TaskId, slot: Slot, frame: Vec<u8>) -> SysOutcome {
        assert!(
            !self.waits.is_parked(task, slot),
            "{task:?} submitted to its busy {slot:?} slot"
        );
        let outcome = match self.run(task, slot, frame, CallState::fresh()) {
            Some(reply) => SysOutcome::Done(reply),
            None => SysOutcome::Blocked,
        };
        self.settle();
        outcome
    }

    /// Replies of parked calls that finished, in the order they finished.
    pub fn completions(&mut self) -> impl Iterator<Item = Reply> + '_ {
        self.waits.completions.drain(..)
    }

    /// Reruns every parked call whose deadline is not after the host's monotonic time.
    ///
    /// The host calls this at or after the time the kernel asked for with [`Host::wake_at`].
    pub fn tick(&mut self) {
        let now = self.host.monotonic();
        self.waits.expire(now);
        self.settle();
    }

    /// Drops the call parked in `slot` of `task` without a reply, as when the caller is gone.
    ///
    /// Returns whether a call was parked there.
    pub fn cancel(&mut self, task: TaskId, slot: Slot) -> bool {
        let Some(parked) = self.waits.take(task, slot) else {
            return false;
        };
        self.release_pins(parked.state);
        self.settle();
        true
    }

    /// Ends the waits of `task` as a signal would: each parked call returns `EINTR`, the bytes
    /// it already transferred, or what its handler reports for an interrupted wait.
    ///
    /// Signals arrive in phase 2b; this is the hook their delivery uses.
    pub fn interrupt(&mut self, task: TaskId) {
        for slot in self.waits.slots_of(task) {
            let parked = self
                .waits
                .take(task, slot)
                .expect("listed slots are parked");
            let mut state = parked.state;
            state.interrupted = true;
            let reply = self
                .run(task, slot, parked.frame, state)
                .expect("an interrupted call finishes");
            self.waits.completions.push_back(reply);
        }
        self.settle();
    }

    /// Handles a completion the host reports after asynchronous work.
    pub fn host_event(&mut self, event: HostEvent) {
        match event {}
    }

    /// Creates a child of `parent` running `image`, with the parent's cwd, umask, user, and
    /// resource limits, and no open descriptors.
    ///
    /// Returns `None` when `parent` does not exist.
    pub fn create_process(&mut self, parent: TaskId, image: ProcessImage) -> Option<TaskId> {
        let parent = self.tasks.pid_of(parent)?;
        let task = self.tasks.spawn(parent, image, self.host.monotonic())?;
        let cwd = self.tasks.get(parent)?.cwd;
        self.vfs.acquire(cwd);
        Some(task)
    }

    /// Adds a task (thread) to the process of `sibling`; it shares the descriptor table.
    ///
    /// Returns `None` when `sibling` does not exist.
    pub fn create_thread(&mut self, sibling: TaskId) -> Option<TaskId> {
        let pid = self.tasks.pid_of(sibling)?;
        Some(self.tasks.add_task(pid))
    }

    /// Counts of `ENOSYS` calls by syscall number, in ascending number order.
    pub fn enosys_counts(&self) -> impl Iterator<Item = (u32, u64)> + '_ {
        self.enosys.iter().map(|(number, count)| (*number, *count))
    }

    /// Runs one attempt of a call; `None` means it parked.
    fn run(
        &mut self,
        task: TaskId,
        slot: Slot,
        mut frame: Vec<u8>,
        mut state: CallState,
    ) -> Option<Reply> {
        let mut woken = Vec::new();
        let result = match decode_request(&mut frame) {
            Err(errno) => Err(Stop::Fail(errno)),
            Ok(Request {
                call: Syscall::Unimplemented(number),
                ..
            }) => {
                *self.enosys.entry(number).or_default() += 1;
                Err(Stop::Fail(Errno::ENOSYS))
            }
            Ok(request) => syscall::dispatch(self, task, request.call, &mut state, &mut woken),
        };
        for key in woken {
            self.waits.fire(key);
        }
        let ret = match result {
            Ok(value) => value,
            Err(Stop::Fail(errno)) => errno_ret(errno),
            Err(Stop::Block(_)) if state.interrupted => match state.resume {
                Resume::Written { done } if done > 0 => {
                    i64::try_from(done).expect("byte counts fit in i64")
                }
                Resume::Fresh | Resume::Written { .. } | Resume::Connecting => {
                    errno_ret(Errno::EINTR)
                }
            },
            Err(Stop::Block(keys)) => {
                self.waits.park(task, slot, frame, state, keys);
                return None;
            }
        };
        self.release_pins(state);
        set_frame_ret(&mut frame, ret);
        Some(Reply::new(task, slot, ret, frame))
    }

    /// Drops the file references a finished or cancelled call held.
    fn release_pins(&mut self, state: CallState) {
        let mut woken = Vec::new();
        for (_, pinned) in state.pins {
            file::release(pinned, &mut self.vfs, &mut woken);
        }
        for key in woken {
            self.waits.fire(key);
        }
    }

    /// Reruns woken calls until none is runnable, then asks the host for the next deadline.
    fn settle(&mut self) {
        while let Some((task, slot)) = self.waits.next_runnable() {
            let parked = self
                .waits
                .take(task, slot)
                .expect("runnable calls are parked");
            if let Some(reply) = self.run(task, slot, parked.frame, parked.state) {
                self.waits.completions.push_back(reply);
            }
        }
        let next = self.waits.earliest_deadline();
        if let Some(at) = next
            && next != self.waits.armed
        {
            self.host.wake_at(at);
        }
        self.waits.armed = next;
    }
}

fn errno_ret(errno: Errno) -> i64 {
    -i64::from(errno.as_raw())
}
