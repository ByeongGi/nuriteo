//! Syscall outcomes and the wait conditions a blocked call parks on.

use crate::abi::Timespec;
use crate::task::{Pid, TaskId};

/// What a syscall did: finished, parked until a condition holds, or ended the caller.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SysOutcome {
    /// The call finished; a negative value is `-errno`.
    Done(i64),
    /// The caller sleeps; the kernel reruns the call with `resume` when a key fires.
    Blocked(Parked),
    /// The caller exited; no reply is written.
    Exited,
}

/// A parked call: what wakes it and how far it already got.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Parked {
    /// Conditions that wake the call.
    pub wait: WaitSet,
    /// Progress to carry into the rerun.
    pub resume: Resume,
}

/// Any of these keys, or the deadline, wakes a parked call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WaitSet {
    /// Keys that wake the call.
    pub keys: Vec<WaitKey>,
    /// Absolute monotonic deadline fixed on the first run.
    pub deadline: Option<Timespec>,
}

/// Progress a blocked call already made.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Resume {
    /// Nothing happened yet.
    Fresh,
    /// `write`, `writev`, or `send` already moved `done` bytes.
    Written {
        /// Bytes already transferred.
        done: usize,
    },
    /// An outbound connect was already requested from the host.
    Connecting,
}

/// Identifies an open file description for readiness keys.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct FileId(pub u64);

/// A futex word: the process whose memory holds it and the address.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct FutexKey {
    /// Process owning the memory.
    pub pid: Pid,
    /// Address of the futex word.
    pub addr: u64,
}

/// One condition a parked call waits for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum WaitKey {
    /// The file became readable.
    Readable(FileId),
    /// The file became writable.
    Writable(FileId),
    /// A child of the process changed state.
    ChildOf(Pid),
    /// A signal arrived for the task.
    Signal(TaskId),
    /// The futex word was woken.
    Futex(FutexKey),
    /// The deadline passed.
    Timer,
}
