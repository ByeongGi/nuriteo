//! Request slots, replies, wait keys, and the queues that hold parked calls until a key fires.

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::rc::{Rc, Weak};

use crate::abi::{Fd, Timespec, frame_output};
use crate::file::OpenFile;
use crate::file::epoll::Epoll;
use crate::file::uring::{Op, Work};
use crate::task::{Pid, TaskId};
use crate::vfs::{InodeId, Vnode};

/// One of a task's two request slots.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Slot {
    /// Calls the caller waits on synchronously.
    Sync,
    /// The event loop's long wait, such as `epoll_pwait`.
    Park,
    /// An operation of an io_uring, which is a call the kernel makes for the task and no host
    /// submits: its result goes to the ring.
    #[doc(hidden)]
    Op(u64),
}

/// What submitting a request did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SysOutcome {
    /// The call finished; the reply carries the return value and the output bytes.
    Done(Reply),
    /// The call is parked; its reply comes later from [`crate::Kernel::completions`].
    Blocked,
    /// The caller exited; no reply is written.
    Exited,
}

/// A finished call: the return value and the frame whose output region the handler filled.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reply {
    /// The calling task.
    pub task: TaskId,
    /// The slot the request came through.
    pub slot: Slot,
    /// Return value; a negative value is `-errno`.
    pub ret: i64,
    pub(crate) frame: Vec<u8>,
}

impl Reply {
    /// The output region of the request frame, to copy back to the caller.
    #[must_use]
    pub fn output(&self) -> &[u8] {
        frame_output(&self.frame)
    }

    /// The whole request frame with its output region filled.
    #[must_use]
    pub fn into_frame(self) -> Vec<u8> {
        self.frame
    }
}

/// Progress a blocked call already made.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Resume {
    /// Nothing happened yet.
    Fresh,
    /// `write` or `writev` already moved `done` bytes.
    Written {
        /// Bytes already transferred.
        done: usize,
    },
    /// An outbound connect was already requested from the host.
    Connecting,
    /// The call asked the runner of another thread for something, or is the one that waits
    /// while its thread is stopped.
    Asked,
    /// A barrier waits for the threads that have not passed it.
    Fenced {
        /// Which barrier.
        ticket: u64,
    },
    /// A userfaultfd was told of the fault the call waits for.
    Faulted,
    /// `io_uring_enter` took the entries it was given, and waits for completions.
    Submitted {
        /// Entries taken.
        count: usize,
    },
}

/// Identifies a pollable kernel object: a pipe, an eventfd, or an epoll instance.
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
pub(crate) enum WaitKey {
    /// The object may have become readable.
    Readable(FileId),
    /// The object may have become writable.
    Writable(FileId),
    /// A child of the process changed state.
    ChildOf(Pid),
    /// The task got a signal for its handler, or its stopped process continued.
    Signal(TaskId),
    /// The futex word was woken.
    Futex(FutexKey),
    /// A record lock on the inode was dropped or weakened.
    Lock(Vnode),
    /// A process opened the named pipe, or began to wait in its open.
    Fifo(InodeId),
    /// A fanotify group answered whether the call may go on.
    Answer(FileId),
    /// A thread passed a barrier, or is gone.
    Fence,
    /// The page the task reached for may be there.
    Fault(TaskId),
    /// The System V queue or semaphore set with this id changed or was removed.
    Ipc(i32),
    /// The key with this number was made, or the helper that was to make it ended.
    Key(i32),
    /// The server of a filesystem answered the request with this number.
    Fuse(u64),
    /// This child of a `vfork` gave its parent something, or the parent took it or goes on.
    Lent(Pid),
}

/// The two wait queues of a pollable object, with the count of wakeups each has seen.
///
/// Edge-triggered epoll compares the counts with the ones it saw at its last report.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Queues {
    pub(crate) id: FileId,
    pub(crate) readable: u64,
    pub(crate) writable: u64,
}

impl Queues {
    pub(crate) fn new(id: FileId) -> Self {
        Self {
            id,
            readable: 0,
            writable: 0,
        }
    }

    pub(crate) fn wake_readers(&mut self, woken: &mut Vec<WaitKey>) {
        self.readable += 1;
        woken.push(WaitKey::Readable(self.id));
    }

    pub(crate) fn wake_writers(&mut self, woken: &mut Vec<WaitKey>) {
        self.writable += 1;
        woken.push(WaitKey::Writable(self.id));
    }

    pub(crate) fn wake_all(&mut self, woken: &mut Vec<WaitKey>) {
        self.wake_readers(woken);
        self.wake_writers(woken);
    }

    pub(crate) fn keys(&self) -> [WaitKey; 2] {
        [WaitKey::Readable(self.id), WaitKey::Writable(self.id)]
    }
}

/// Per-call state that survives parking: progress, the fixed deadline, and pinned files.
#[derive(Debug)]
pub(crate) struct CallState {
    pub(crate) resume: Resume,
    /// Absolute monotonic deadline, fixed on the first run.
    pub(crate) deadline: Option<Timespec>,
    /// Files the call looked up; a retry keeps using them even after `close`, as Linux does.
    pub(crate) pins: Vec<(Fd, Rc<OpenFile>)>,
    /// The call is rerun because a signal interrupted its wait.
    pub(crate) interrupted: bool,
    /// The call parked at least once.
    pub(crate) parked: bool,
    /// The call replaced the signal mask until it returns, as `ppoll` with a mask does.
    pub(crate) temp_mask: bool,
    /// The deadline is the timeout of a socket, which Linux does not begin again after a
    /// handler: the interrupted call is `EINTR` whatever the handler asked for.
    pub(crate) socket_timeout: bool,
    /// Input bytes a waiting terminal read last saw, to restart its `VTIME` timer on new input.
    pub(crate) seen: usize,
    /// The futex queue entry of a waiting `futex` call.
    pub(crate) futex: Option<u64>,
    /// The io_uring operation the call is, in a [`Slot::Op`].
    pub(crate) op: Option<Box<Op>>,
    /// What fanotify groups were asked for the call. It is made when one is asked: this state is
    /// part of every call, and hardly any has it.
    pub(crate) permits: Option<Box<crate::vfs::fanwatch::Permits>>,
    /// The key a call waits for.
    pub(crate) key: Option<Rc<crate::task::keys::Key>>,
    /// The helper that makes it was started for this call, which waits for the end of it too.
    /// Linux lets nothing interrupt that.
    pub(crate) helped: bool,
    /// What it asked the servers of filesystems.
    pub(crate) fuse: Option<Box<crate::vfs::fuse::Log>>,
}

impl CallState {
    pub(crate) fn fresh() -> Self {
        Self {
            resume: Resume::Fresh,
            deadline: None,
            pins: Vec::new(),
            interrupted: false,
            parked: false,
            temp_mask: false,
            socket_timeout: false,
            seen: 0,
            futex: None,
            op: None,
            permits: None,
            key: None,
            helped: false,
            fuse: None,
        }
    }

    /// Whether the call waits for the answer of a fanotify group or of the server of a
    /// filesystem, or for a helper of the kernel. Linux lets only a kill end that.
    pub(crate) fn awaits_permit(&self) -> bool {
        self.helped
            || (self.permits.as_ref()).is_some_and(|permits| permits.is_waiting())
            || self.awaits_server()
    }

    /// Whether the call waits for the server of a filesystem.
    pub(crate) fn awaits_server(&self) -> bool {
        self.fuse.as_ref().is_some_and(|log| log.is_waiting())
    }
}

/// A call waiting in a slot.
#[derive(Debug)]
pub(crate) struct Parked {
    pub(crate) frame: Vec<u8>,
    pub(crate) state: CallState,
    keys: Vec<WaitKey>,
    seq: u64,
}

/// Orders wakeups: earlier parks run first.
type Ticket = (u64, TaskId, Slot);

/// The kinds of operations a call names by their `user_data`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum OpClass {
    Call,
    Poll,
    Timeout,
    LinkTimeout,
}

impl OpClass {
    fn of(op: &Op) -> Self {
        match op.entry.work {
            Work::Poll => Self::Poll,
            Work::Timeout { .. } => Self::Timeout,
            Work::LinkTimeout => Self::LinkTimeout,
            _ => Self::Call,
        }
    }
}

/// The waiting operations of one io_uring by the numbers of their slots, which are in the order
/// they started. There may be as many as the ring takes, and as many calls that look for one.
#[derive(Debug, Default)]
struct RingOps {
    all: BTreeMap<u64, TaskId>,
    named: BTreeSet<(u64, OpClass, u64)>,
    /// Those that are over when the ring has posted so much.
    until: BTreeSet<(u64, u64)>,
    /// Those that wait for buffers.
    starved: BTreeSet<u64>,
}

impl RingOps {
    fn insert(&mut self, number: u64, task: TaskId, op: &Op) {
        self.all.insert(number, task);
        self.named
            .insert((op.entry.user_data, OpClass::of(op), number));
        self.until.extend(op.until.map(|until| (until, number)));
        self.starved.extend(op.starved.then_some(number));
    }

    fn remove(&mut self, number: u64, op: &Op) {
        self.all.remove(&number);
        let class = OpClass::of(op);
        self.named.remove(&(op.entry.user_data, class, number));
        if let Some(until) = op.until {
            self.until.remove(&(until, number));
        }
        self.starved.remove(&number);
    }
}

/// Parked calls indexed by slot, by wait key, and by deadline, plus finished replies.
#[derive(Debug, Default)]
pub(crate) struct WaitQueues {
    parked: BTreeMap<(TaskId, Slot), Parked>,
    waiters: BTreeMap<WaitKey, BTreeSet<Ticket>>,
    timers: BTreeSet<(Timespec, Ticket)>,
    runnable: BTreeSet<Ticket>,
    next_seq: u64,
    next_op: u64,
    pub(crate) completions: VecDeque<Reply>,
    /// The deadline the host was last asked to wake the kernel at.
    pub(crate) armed: Option<Timespec>,
    /// Every live epoll instance, told of each wakeup so its ready list keeps wakeup order.
    epolls: Vec<Weak<RefCell<Epoll>>>,
    ops: BTreeMap<FileId, RingOps>,
}

impl WaitQueues {
    pub(crate) fn is_parked(&self, task: TaskId, slot: Slot) -> bool {
        self.parked.contains_key(&(task, slot))
    }

    pub(crate) fn park(
        &mut self,
        task: TaskId,
        slot: Slot,
        frame: Vec<u8>,
        mut state: CallState,
        mut keys: Vec<WaitKey>,
    ) {
        state.parked = true;
        // A signal interrupts what the task waits in. What a ring does for it only looks again,
        // since a signalfd may be what it is for.
        keys.push(WaitKey::Signal(task));
        let seq = self.next_seq;
        self.next_seq += 1;
        let ticket = (seq, task, slot);
        for key in &keys {
            self.waiters.entry(*key).or_default().insert(ticket);
        }
        if let Some(deadline) = state.deadline {
            self.timers.insert((deadline, ticket));
        }
        if let (Slot::Op(number), Some(op)) = (slot, &state.op) {
            let ops = self.ops.entry(op.ring_id).or_default();
            ops.insert(number, task, op);
        }
        let previous = self.parked.insert(
            (task, slot),
            Parked {
                frame,
                state,
                keys,
                seq,
            },
        );
        assert!(previous.is_none(), "{task:?} {slot:?} parked twice");
    }

    /// The time does not wake a parked call any more; it has its deadline still.
    pub(crate) fn forget_deadline(&mut self, task: TaskId, slot: Slot) {
        let Some(parked) = self.parked.get(&(task, slot)) else {
            return;
        };
        if let Some(deadline) = parked.state.deadline {
            self.timers.remove(&(deadline, (parked.seq, task, slot)));
        }
    }

    /// Removes a parked call from every index.
    pub(crate) fn take(&mut self, task: TaskId, slot: Slot) -> Option<Parked> {
        let parked = self.parked.remove(&(task, slot))?;
        let ticket = (parked.seq, task, slot);
        for key in &parked.keys {
            if let Some(tickets) = self.waiters.get_mut(key) {
                tickets.remove(&ticket);
                if tickets.is_empty() {
                    self.waiters.remove(key);
                }
            }
        }
        if let Some(deadline) = parked.state.deadline {
            self.timers.remove(&(deadline, ticket));
        }
        self.runnable.remove(&ticket);
        if let (Slot::Op(number), Some(op)) = (slot, &parked.state.op)
            && let Some(ops) = self.ops.get_mut(&op.ring_id)
        {
            ops.remove(number, op);
            if ops.all.is_empty() {
                self.ops.remove(&op.ring_id);
            }
        }
        Some(parked)
    }

    /// A slot for an operation of an io_uring.
    pub(crate) fn op_slot(&mut self) -> Slot {
        self.next_op += 1;
        Slot::Op(self.next_op)
    }

    /// Has `heir` wait in the io_uring operations of `task`, which ends.
    pub(crate) fn bequeath(&mut self, task: TaskId, heir: TaskId) {
        let slots: Vec<Slot> = self
            .parked
            .range((task, Slot::Op(0))..=(task, Slot::Op(u64::MAX)))
            .map(|((_, slot), _)| *slot)
            .collect();
        for slot in slots {
            let Some(mut parked) = self.take(task, slot) else {
                continue;
            };
            if let Some((owner, _)) = parked
                .state
                .op
                .as_deref_mut()
                .and_then(|op| op.partner.as_mut())
            {
                *owner = heir;
            }
            parked.keys.retain(|key| *key != WaitKey::Signal(task));
            self.park(heir, slot, parked.frame, parked.state, parked.keys);
        }
    }

    fn slots_of(ops: &RingOps, numbers: impl IntoIterator<Item = u64>) -> Vec<(TaskId, Slot)> {
        let numbers = numbers.into_iter();
        numbers
            .filter_map(|number| Some((*ops.all.get(&number)?, Slot::Op(number))))
            .collect()
    }

    /// How many operations of the ring `ring` wait.
    pub(crate) fn count_ops(&self, ring: FileId) -> usize {
        self.ops.get(&ring).map_or(0, |ops| ops.all.len())
    }

    /// The waiting operations of `ring` that `wanted` picks, in the order they were started.
    /// This looks at each.
    pub(crate) fn ops_of(&self, ring: FileId, wanted: impl Fn(&Op) -> bool) -> Vec<(TaskId, Slot)> {
        let all = self.ops.get(&ring).into_iter().flat_map(|ops| &ops.all);
        all.map(|(number, task)| (*task, Slot::Op(*number)))
            .filter(|at| {
                let parked = self.parked.get(at);
                let op = parked.and_then(|parked| parked.state.op.as_deref());
                op.is_some_and(&wanted)
            })
            .collect()
    }

    /// Those of `classes` with this `user_data`, or the first of them.
    pub(crate) fn ops_named(
        &self,
        ring: FileId,
        user_data: u64,
        classes: &[OpClass],
        many: bool,
    ) -> Vec<(TaskId, Slot)> {
        let Some(ops) = self.ops.get(&ring) else {
            return Vec::new();
        };
        let mut numbers: Vec<u64> = Vec::new();
        for class in classes {
            let range = (user_data, *class, 0)..=(user_data, *class, u64::MAX);
            let named = ops.named.range(range).map(|(_, _, number)| *number);
            numbers.extend(named.take(if many { usize::MAX } else { 1 }));
        }
        numbers.sort_unstable();
        numbers.truncate(if many { usize::MAX } else { 1 });
        Self::slots_of(ops, numbers)
    }

    /// The timeouts that are over now that the ring has posted `posted`.
    pub(crate) fn ops_counted(&self, ring: FileId, posted: u64) -> Vec<(TaskId, Slot)> {
        let Some(ops) = self.ops.get(&ring) else {
            return Vec::new();
        };
        let over = ops.until.range(..=(posted, u64::MAX));
        let mut numbers: Vec<u64> = over.map(|(_, number)| *number).collect();
        numbers.sort_unstable();
        Self::slots_of(ops, numbers)
    }

    /// Those that wait for buffers.
    pub(crate) fn ops_starved(&self, ring: FileId) -> Vec<(TaskId, Slot)> {
        let ops = self.ops.get(&ring);
        ops.map_or_else(Vec::new, |ops| {
            Self::slots_of(ops, ops.starved.iter().copied())
        })
    }

    /// The operation parked in `slot` of `task`.
    pub(crate) fn op_mut(&mut self, task: TaskId, slot: Slot) -> Option<&mut Op> {
        self.parked.get_mut(&(task, slot))?.state.op.as_deref_mut()
    }

    /// Whether a parked call holds the futex queue entry `token`.
    pub(crate) fn holds_futex(&self, token: u64) -> bool {
        self.parked
            .values()
            .any(|parked| parked.state.futex == Some(token))
    }

    /// Removes every call `task` has parked.
    pub(crate) fn cancel_task(&mut self, task: TaskId) -> Vec<Parked> {
        let slots: Vec<Slot> = self
            .parked
            .range((task, Slot::Sync)..=(task, Slot::Op(u64::MAX)))
            .map(|((_, slot), _)| *slot)
            .collect();
        slots
            .into_iter()
            .filter_map(|slot| self.take(task, slot))
            .collect()
    }

    /// Marks every call waiting on `key` runnable and lets every epoll instance put the items
    /// the wakeup concerns on its ready list. Of the instances that watch the file with
    /// `EPOLLEXCLUSIVE` only the first that someone waits for is woken, as on Linux.
    pub(crate) fn fire(&mut self, key: WaitKey) {
        if let Some(tickets) = self.waiters.get(&key) {
            self.runnable.extend(tickets.iter().copied());
        }
        if matches!(key, WaitKey::Readable(_) | WaitKey::Writable(_)) {
            let mut exclusive: Vec<(u64, FileId)> = Vec::new();
            self.epolls.retain(|epoll| {
                let Some(epoll) = epoll.upgrade() else {
                    return false;
                };
                let mut epoll = epoll.borrow_mut();
                let id = epoll.queues.id;
                exclusive.extend(epoll.join(key).map(|added| (added, id)));
                true
            });
            exclusive.sort_unstable();
            for (_, epoll) in exclusive {
                // Who was woken already and has yet to run waits no more.
                let waiting = self.waiters.get(&WaitKey::Readable(epoll));
                let waiting = waiting.filter(|tickets| !tickets.is_subset(&self.runnable));
                if let Some(tickets) = waiting {
                    self.runnable.extend(tickets.iter().copied());
                    break;
                }
            }
        }
    }

    /// Starts telling `epoll` of wakeups; it stops once the instance is dropped.
    pub(crate) fn watch_epoll(&mut self, epoll: &Rc<RefCell<Epoll>>) {
        self.epolls.push(Rc::downgrade(epoll));
    }

    /// Marks every call whose deadline is not after `now` runnable.
    pub(crate) fn expire(&mut self, now: Timespec) {
        let due: Vec<Ticket> = self
            .timers
            .iter()
            .take_while(|(deadline, _)| *deadline <= now)
            .map(|(_, ticket)| *ticket)
            .collect();
        self.runnable.extend(due);
    }

    /// The earliest runnable call, in park order.
    pub(crate) fn next_runnable(&mut self) -> Option<(TaskId, Slot)> {
        let (_, task, slot) = self.runnable.pop_first()?;
        Some((task, slot))
    }

    pub(crate) fn earliest_deadline(&self) -> Option<Timespec> {
        self.timers.first().map(|(deadline, _)| *deadline)
    }
}

impl Reply {
    pub(crate) fn new(task: TaskId, slot: Slot, ret: i64, frame: Vec<u8>) -> Self {
        Self {
            task,
            slot,
            ret,
            frame,
        }
    }
}
