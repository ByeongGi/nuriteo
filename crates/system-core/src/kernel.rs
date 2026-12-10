//! The kernel: one instance owns every process, file, and inode.

use std::collections::BTreeMap;

use crate::abi::{Errno, Syscall};
use crate::host::{Host, HostEvent};
use crate::syscall;
use crate::task::{ProcessImage, TaskId, Tasks};
use crate::vfs::Vfs;
use crate::wait::SysOutcome;

/// A virtual Linux kernel driven one syscall at a time.
pub struct Kernel {
    pub(crate) tasks: Tasks,
    pub(crate) vfs: Vfs,
    pub(crate) host: Box<dyn Host>,
    enosys: BTreeMap<u32, u64>,
}

impl std::fmt::Debug for Kernel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Kernel")
            .field("tasks", &self.tasks)
            .field("enosys", &self.enosys)
            .finish_non_exhaustive()
    }
}

impl Kernel {
    /// Boots a kernel with `/`, `/tmp`, `/dev`, `/proc`, the seeded `/etc` and home directory,
    /// and the initial process (pid 1) whose cwd is `/`.
    pub fn new(host: impl Host + 'static) -> Self {
        let mut vfs = Vfs::new(host.now());
        let root = vfs.root();
        vfs.acquire(root);
        Self {
            tasks: Tasks::new(root, host.monotonic()),
            vfs,
            host: Box::new(host),
            enosys: BTreeMap::new(),
        }
    }

    /// Runs one syscall for `task`.
    pub fn syscall(&mut self, task: TaskId, call: Syscall<'_>) -> SysOutcome {
        if let Syscall::Unimplemented(number) = call {
            *self.enosys.entry(number).or_default() += 1;
            return SysOutcome::Done(errno_ret(Errno::ENOSYS));
        }
        match syscall::dispatch(self, task, call) {
            Ok(value) => SysOutcome::Done(value),
            Err(errno) => SysOutcome::Done(errno_ret(errno)),
        }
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

    /// Counts of `ENOSYS` calls by syscall number, in ascending number order.
    pub fn enosys_counts(&self) -> impl Iterator<Item = (u32, u64)> + '_ {
        self.enosys.iter().map(|(number, count)| (*number, *count))
    }
}

fn errno_ret(errno: Errno) -> i64 {
    -i64::from(errno.as_raw())
}
