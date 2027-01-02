//! What the kernel does for io_uring: starting entries, running them, and posting what became
//! of them. What an entry and a ring are is in [`crate::file::uring`].

use std::cell::RefCell;
use std::collections::VecDeque;
use std::rc::Rc;

use super::{Kernel, Ran, errno_ret};
use crate::abi::{Errno, Fd, epoll, nr, raw_call, set_frame_nr};
use crate::file::FileKind;
use crate::file::uring::{Cancel, Done, Entry, How, Op, Ring, Work, cqe, u32_at, u64_at};
use crate::task::TaskId;
use crate::wait::{CallState, OpClass, Parked, Reply, Slot, WaitKey};

type RingRef = Rc<RefCell<Ring>>;
type Chain = VecDeque<Entry>;

/// `IORING_OP_READ_MULTISHOT`.
const READ_MULTISHOT: u8 = 49;
/// What the host calls the first registered file, and those after it by what follows.
pub(crate) const REGISTERED_FILE: i64 = 0x4000_0000;
/// The operations that the cancels of one call may look at, where nothing but to look at each
/// tells which they are for. That takes a fraction of a second, in which nothing else runs.
const MOST_LOOKS: usize = 1 << 21;
/// `IORING_OP_WAITID`.
const WAITID: u8 = 50;

/// What a cancel by `user_data` is for: a linked timeout goes with what it limits.
const ANY_BUT_LINKED: [OpClass; 3] = [OpClass::Call, OpClass::Poll, OpClass::Timeout];

fn failed(errno: Errno) -> i32 {
    -errno.as_raw()
}

/// What became of an operation, before it is posted.
struct Outcome {
    res: i32,
    flags: u32,
    buffer: u64,
    out: Vec<u8>,
    /// Whether what is linked after it starts.
    ok: bool,
}

impl Outcome {
    fn of(res: i32) -> Self {
        Self {
            res,
            flags: 0,
            buffer: 0,
            out: Vec::new(),
            ok: res >= 0,
        }
    }

    /// Of a linked timeout that is not needed any more, which is no failure of it.
    fn disarmed() -> Self {
        Self {
            ok: true,
            ..Self::of(failed(Errno::ECANCELED))
        }
    }
}

impl Kernel {
    /// Does what io_uring calls left to do: gives up the operations of rings that closed and
    /// starts the entries that were submitted. Whether there was anything.
    pub(super) fn ring_work(&mut self) -> bool {
        // An operation that runs is started from here already: what it leaves is next.
        if std::mem::replace(&mut self.ringing, true) {
            return false;
        }
        let mut any = false;
        self.ring_looks = MOST_LOOKS;
        while !self.vfs.uring.is_empty() {
            any = true;
            let work = std::mem::take(&mut self.vfs.uring);
            for ring in work.closed {
                self.ring_close(&ring);
            }
            for (ring, cancel) in work.cancels {
                let res = self.ring_cancel_all(&ring, &cancel, &ANY_BUT_LINKED);
                let mut ring = ring.borrow_mut();
                ring.cancelled = Some(res);
                let key = WaitKey::Readable(ring.queues.id);
                drop(ring);
                self.sys().wake(key);
            }
            for (task, ring, entries) in work.starts {
                self.ring_submit(task, &ring, entries);
            }
            for ring in work.fed {
                self.ring_count(&ring);
                self.ring_feed(&ring);
                self.ring_release(&ring);
            }
            for (task, op) in work.cancelled {
                self.ring_end(task, *op, Outcome::of(failed(Errno::ECANCELED)));
            }
            for (task, ring, rest, running) in work.rests {
                self.ring_start(task, &ring, rest);
                drop(running);
                if !ring.borrow().held.is_empty() {
                    self.vfs.uring.fed.push(ring);
                }
            }
        }
        self.ringing = false;
        any
    }

    fn ring_close(&mut self, ring: &RingRef) {
        ring.borrow_mut().held.clear();
        let id = ring.borrow().queues.id;
        for (task, slot) in self.waits.ops_of(id, |_| true) {
            if let Some(parked) = self.unpark(task, slot) {
                self.finish_state(task, parked.state, None);
            }
        }
        let files = ring.borrow_mut().files.take();
        for file in files.into_iter().flat_map(|files| files.slots).flatten() {
            self.sys().release(file);
        }
    }

    /// Takes `entries` apart into chains and starts each, or holds it back for those before.
    fn ring_submit(&mut self, task: TaskId, ring: &RingRef, mut entries: Chain) {
        while let Some(first) = entries.pop_front() {
            let mut chain = Chain::from([first]);
            while chain.back().is_some_and(|entry| entry.how.linked())
                && let Some(entry) = entries.pop_front()
            {
                chain.push_back(entry);
            }
            let waits = {
                let mut ring = ring.borrow_mut();
                let asks = chain.iter().any(|entry| entry.how.has(How::DRAIN));
                let drains = asks || ring.drain_next;
                ring.drain_next = asks;
                if drains && let Some(first) = chain.front_mut() {
                    first.how.set(How::DRAIN);
                }
                !ring.held.is_empty() || drains && ring.pending.get() > 0
            };
            if waits {
                ring.borrow_mut().held.push_back((task, chain));
            } else {
                self.ring_chain(task, ring, chain);
            }
        }
    }

    /// Starts the chains that waited for those before them, as far as there is nothing more to
    /// wait for.
    fn ring_release(&mut self, ring: &RingRef) {
        loop {
            let next = {
                let mut ring = ring.borrow_mut();
                let busy = ring.pending.get() > 0;
                let waits = |chain: &Chain| {
                    chain.front().is_some_and(|entry| entry.how.has(How::DRAIN)) && busy
                };
                if ring.held.front().is_none_or(|(_, chain)| waits(chain)) {
                    return;
                }
                ring.held.pop_front()
            };
            let Some((task, chain)) = next else { return };
            self.ring_chain(task, ring, chain);
        }
    }

    fn ring_chain(&mut self, task: TaskId, ring: &RingRef, chain: Chain) {
        // One that could not start at all takes those before it down too.
        if chain.iter().any(|entry| entry.how.has(How::BAD)) {
            for entry in chain {
                let res = match entry.work {
                    Work::Done(res) if entry.how.has(How::BAD) => res,
                    _ => failed(Errno::ECANCELED),
                };
                self.ring_post(ring, entry, Outcome::of(res));
            }
            return;
        }
        self.ring_start(task, ring, chain);
    }

    /// Starts the entries of a chain in order. One that waits holds the rest of them.
    fn ring_start(&mut self, task: TaskId, ring: &RingRef, mut chain: Chain) {
        // Nobody is there any more to do it for.
        if self.tasks.task(task).is_none() {
            for entry in chain {
                self.ring_post(ring, entry, Outcome::of(failed(Errno::ECANCELED)));
            }
            return;
        }
        while let Some(entry) = chain.pop_front() {
            let res = match entry.work {
                Work::Call | Work::Timeout { .. } | Work::Poll => {
                    // It starts the rest when it is over, now or later.
                    self.ring_entry(task, ring, entry, chain);
                    return;
                }
                Work::Done(res) => res,
                // There is nothing before it, or something that was over at once.
                Work::LinkTimeout => failed(Errno::EINVAL),
                Work::Cancel(user_data) => match self.ring_wanted(task, ring, &entry, user_data) {
                    Ok(cancel) => self.ring_cancel_all(ring, &cancel, &ANY_BUT_LINKED),
                    Err(errno) => failed(errno),
                },
                Work::PollUpdate(user_data) => self.ring_poll_update(ring, &entry, user_data),
                Work::TimeoutUpdate(user_data) => self.ring_timeout_update(ring, &entry, user_data),
            };
            let limit = Self::ring_limit(&entry, &mut chain);
            chain = self.ring_over(ring, entry, Outcome::of(res), chain);
            if let Some(limit) = limit {
                self.ring_post(ring, limit, Outcome::disarmed());
            }
        }
    }

    /// Takes the timeout linked to `entry` out of what follows it.
    fn ring_limit(entry: &Entry, chain: &mut Chain) -> Option<Entry> {
        let linked = entry.how.linked()
            && chain
                .front()
                .is_some_and(|next| next.work == Work::LinkTimeout);
        linked.then(|| chain.pop_front()).flatten()
    }

    /// Starts the call of an entry.
    fn ring_entry(&mut self, task: TaskId, ring: &RingRef, entry: Entry, mut chain: Chain) {
        let limit = Self::ring_limit(&entry, &mut chain);
        let mut op = Op::new(ring, entry, chain);
        let mut state = CallState::fresh();
        if let Work::Timeout { count, .. } = op.entry.work
            && count > 0
        {
            let mut ring = ring.borrow_mut();
            op.until = Some(ring.posted + u64::from(count));
            ring.counting += 1;
        }
        let slot = self.waits.op_slot();
        if op.entry.how.has(How::FILE) {
            let fd = match op.entry.work {
                Work::Poll => crate::abi::frame_output(&op.pristine)
                    .get(..4)
                    .map_or(-1, |fd| i64::from(u32_at(fd, 0).cast_signed())),
                _ => raw_call(&op.pristine).1[usize::from(op.entry.argument).min(5)],
            };
            let fd = Fd::from_raw(fd);
            match self.ring_file(task, ring, op.entry.file, fd) {
                // What is always ready has no end of events.
                Ok(file)
                    if op.entry.how.has(How::MULTI)
                        && op.entry.opcode == READ_MULTISHOT
                        && !file.kind.waitable() =>
                {
                    self.ring_end(task, op, Outcome::of(failed(Errno::EBADFD)));
                    if let Some(limit) = limit {
                        self.ring_post(ring, limit, Outcome::disarmed());
                    }
                    return;
                }
                Ok(file) => {
                    op.target = Rc::downgrade(&file);
                    state.pins.push((fd, file));
                    // A `tee` has two, and its source may be a registered one as well.
                    let (number, args) = raw_call(&op.pristine);
                    let source = args[0] - REGISTERED_FILE;
                    if number == nr::TEE
                        && let Ok(index) = u32::try_from(source)
                        && let Ok(file) = ring.borrow().file(index)
                    {
                        state.pins.push((Fd::from_raw(args[0]), file));
                    }
                }
                Err(errno) => {
                    self.ring_end(task, op, Outcome::of(failed(errno)));
                    if let Some(limit) = limit {
                        self.ring_post(ring, limit, Outcome::disarmed());
                    }
                    return;
                }
            }
        }
        state.op = Some(Box::new(op));
        self.ring_go(task, slot, state);
        let Some(limit) = limit else { return };
        if self.waits.op_mut(task, slot).is_none() {
            self.ring_post(ring, limit, Outcome::disarmed());
            return;
        }
        // The operation waits: the time it has begins.
        let timer = self.waits.op_slot();
        let mut limit = Op::new(ring, limit, Chain::new());
        limit.partner = Some((task, slot));
        if let Some(op) = self.waits.op_mut(task, slot) {
            op.partner = Some((task, timer));
        }
        let mut state = CallState::fresh();
        state.op = Some(Box::new(limit));
        self.ring_go(task, timer, state);
    }

    /// The registered file at `index`, or else what `fd` is to the task.
    fn ring_file(
        &self,
        task: TaskId,
        ring: &RingRef,
        index: Option<u32>,
        fd: Fd,
    ) -> Result<Rc<crate::file::OpenFile>, Errno> {
        match index {
            Some(index) => ring.borrow().file(index),
            None => {
                let process = self.process_of(task).ok_or(Errno::ESRCH)?;
                Ok(process.fds.get(fd)?.file)
            }
        }
    }

    /// Runs the operation in `state` from its start, and again as long as it goes on.
    fn ring_go(&mut self, task: TaskId, slot: Slot, state: CallState) {
        let mut next = Some(state);
        while let Some(state) = next.take() {
            if let Some((reply, op)) = self.ring_once(task, slot, state) {
                next = self.ring_ran(&reply, op);
            }
        }
    }

    /// One run of it; nothing when it waits or is over.
    fn ring_once(
        &mut self,
        task: TaskId,
        slot: Slot,
        mut state: CallState,
    ) -> Option<(Reply, Box<Op>)> {
        let op = state.op.as_deref_mut()?;
        let mut frame = op.pristine.clone();
        if op.entry.how.has(How::SELECT) {
            let ring = Rc::clone(&op.ring);
            let ring = ring.borrow();
            let group = ring.groups.get(&op.entry.group);
            op.buffer = group.and_then(|group| group.buffers.front().copied());
            let Some(buffer) = op.buffer else {
                // The program may have added some that the kernel was not told of.
                let asks = group.is_some_and(|group| group.ring.is_some()) && !op.starved;
                drop(ring);
                if asks {
                    op.starved = true;
                    let ring = Rc::clone(&op.ring);
                    self.park(task, slot, frame, state, Vec::new());
                    ring.borrow_mut().hungry = true;
                    let key = WaitKey::Readable(ring.borrow().queues.id);
                    self.sys().wake(key);
                } else if let Some(op) = state.op.take() {
                    self.finish_state(task, state, None);
                    self.ring_end(task, *op, Outcome::of(failed(Errno::ENOBUFS)));
                }
                return None;
            };
            op.starved = false;
            let at = op.entry.length_at as usize;
            if let Some(length) = frame.get_mut(at..at + 8) {
                let room = u64::from(buffer.length.saturating_sub(op.entry.overhead));
                let length_now = u64_at(length, 0).min(room);
                length.copy_from_slice(&length_now.to_le_bytes());
            }
        }
        match self.run(task, slot, frame, state) {
            Ran::Reply(reply, Some(op)) => Some((reply, op)),
            _ => None,
        }
    }

    /// Runs an operation again that waited: what it waited for may be there.
    pub(super) fn ring_wake(&mut self, task: TaskId, slot: Slot, parked: Parked) {
        let Parked { frame, state, .. } = parked;
        let op = state.op.as_deref();
        // Another may have taken the buffer meanwhile.
        if op.is_some_and(|op| op.entry.how.has(How::SELECT)) {
            self.ring_go(task, slot, state);
        } else if let Ran::Reply(reply, Some(op)) = self.run(task, slot, frame, state)
            && let Some(again) = self.ring_ran(&reply, op)
        {
            self.ring_go(task, slot, again);
        }
    }

    /// The call of an operation returned: posts what it came to, and goes on with it or with
    /// what is linked after it. What it returns is to run again.
    fn ring_ran(&mut self, reply: &Reply, mut op: Box<Op>) -> Option<CallState> {
        let (task, slot) = (reply.task, reply.slot);
        // An offset means nothing to a pipe or a socket, and io_uring reads and writes those
        // with whatever offset the entry has: the call without one has the same arguments
        // before it.
        if reply.ret == errno_ret(Errno::ESPIPE) {
            let plain = match raw_call(&reply.frame).0 {
                nr::PREAD64 => Some(nr::READ),
                nr::PWRITE64 => Some(nr::WRITE),
                nr::PREADV => Some(nr::READV),
                nr::PWRITEV => Some(nr::WRITEV),
                _ => None,
            };
            if let Some(plain) = plain {
                set_frame_nr(&mut op.pristine, plain);
                return Some(Self::ring_again(op));
            }
        }
        if let Some(keys) = Self::ring_waits(reply, &op) {
            let frame = op.pristine.clone();
            self.ring_park(task, slot, frame, op, keys);
            return None;
        }
        let mut outcome = self.ring_outcome(task, reply, &op);
        let goes_on = op.entry.how.has(How::MULTI)
            && match &mut op.entry.work {
                Work::Timeout { repeat, .. } => {
                    *repeat = repeat.wrapping_sub(1);
                    *repeat != 0
                }
                // A connection is a descriptor, which can be 0; of bytes none is the end.
                Work::Call if raw_call(&op.pristine).0 == nr::ACCEPT4 => outcome.res >= 0,
                _ => outcome.res > 0,
            };
        // One that goes on is over when the program does not take what it posts.
        let goes_on = goes_on
            && {
                let ring = op.ring.borrow();
                ring.done.len() < ring.cq_entries as usize && ring.has_room()
            }
            && !Self::ring_echoes(&op);
        if !goes_on {
            self.ring_end(task, *op, outcome);
            return None;
        }
        outcome.flags |= cqe::MORE;
        let ring = Rc::clone(&op.ring);
        let done = Done {
            user_data: op.entry.user_data,
            res: outcome.res,
            flags: outcome.flags,
            buffer: outcome.buffer,
            note: op.entry.note.clone(),
            out: outcome.out,
            charge: None,
        };
        let counted = !matches!(op.entry.work, Work::Timeout { .. });
        let polls = op.entry.work == Work::Poll;
        if !polls {
            self.ring_told(&ring, done, counted);
            return Some(Self::ring_again(op));
        }
        // A poll is told of what happens from now on, and not that it is still so.
        let wanted = crate::abi::frame_output(&op.pristine)
            .get(4..6)
            .map_or(0, |events| {
                u32::from(u16::from_le_bytes([events[0], events[1]]))
            });
        let reads = epoll::EPOLLIN | epoll::EPOLLRDNORM | epoll::EPOLLRDHUP | epoll::EPOLLPRI;
        let writes = epoll::EPOLLOUT | epoll::EPOLLWRNORM;
        let (reads, writes) = (wanted & reads != 0, wanted & writes != 0);
        let keys = Self::ring_keys(&op, reads || !writes, writes || !reads);
        let frame = op.pristine.clone();
        self.ring_park(task, slot, frame, op, keys);
        self.ring_told(&ring, done, counted);
        None
    }

    fn ring_park(
        &mut self,
        task: TaskId,
        slot: Slot,
        frame: Vec<u8>,
        mut op: Box<Op>,
        keys: Vec<WaitKey>,
    ) {
        let mut state = CallState::fresh();
        state.pins = std::mem::take(&mut op.pins);
        state.op = Some(op);
        self.park(task, slot, frame, state, keys);
    }

    /// What an operation waits on for its file to become readable or writable.
    fn ring_keys(op: &Op, reads: bool, writes: bool) -> Vec<WaitKey> {
        let mut keys = Vec::new();
        if let Some(file) = op.target.upgrade() {
            file.kind.wait_keys(&mut keys);
        }
        keys.retain(|key| match key {
            WaitKey::Readable(_) => reads,
            WaitKey::Writable(_) => writes,
            _ => true,
        });
        keys
    }

    /// Whether a poll is for something that its own completions change: it would hear of itself
    /// without end, so it is over after one.
    fn ring_echoes(op: &Op) -> bool {
        op.entry.work == Work::Poll
            && op.target.upgrade().is_some_and(|file| match &file.kind {
                FileKind::Ring(_) => true,
                FileKind::Epoll(epoll) => epoll.borrow().has_ring(),
                FileKind::EventFd(eventfd) => {
                    let told = &op.ring.borrow().eventfd;
                    told.as_ref().is_some_and(|told| Rc::ptr_eq(told, eventfd))
                }
                _ => false,
            })
    }

    /// Whether the socket that gave a connection or bytes has more of them.
    fn ring_has_more(op: &Op) -> bool {
        let Some(file) = op.target.upgrade() else {
            return false;
        };
        let FileKind::Socket(socket) = &file.kind else {
            return false;
        };
        match raw_call(&op.pristine).0 {
            nr::ACCEPT4 => file.kind.poll() & epoll::EPOLLIN != 0,
            nr::RECVFROM | nr::RECVMSG => {
                let socket = socket.borrow();
                socket.tcp() && socket.rx.bytes() > 0
            }
            _ => false,
        }
    }

    fn ring_tty(op: &Op) -> bool {
        op.target.upgrade().is_some_and(|file| {
            matches!(file.kind, FileKind::PtyMaster(..) | FileKind::PtySlave(..))
        })
    }

    /// What an operation that would not wait waits on all the same: to io_uring `O_NONBLOCK` of
    /// a file it can wait for means nothing, and only `MSG_DONTWAIT` and `RWF_NOWAIT` do.
    fn ring_waits(reply: &Reply, op: &Op) -> Option<Vec<WaitKey>> {
        const MSG_DONTWAIT: i64 = 0x40;
        if op.entry.work != Work::Call {
            return None;
        }
        let again = reply.ret == errno_ret(Errno::EAGAIN);
        let started = reply.ret == errno_ret(Errno::EINPROGRESS);
        let (number, args) = raw_call(&op.pristine);
        let (waits, reads) = match number {
            nr::ACCEPT4 => (again, true),
            nr::RECVFROM => (again && args[3] & MSG_DONTWAIT == 0, true),
            nr::RECVMSG => (again && args[2] & MSG_DONTWAIT == 0, true),
            nr::SENDTO => (again && args[3] & MSG_DONTWAIT == 0, false),
            nr::SENDMSG => (again && args[2] & MSG_DONTWAIT == 0, false),
            // Of other files only a terminal is not waited for.
            nr::READ | nr::PREAD64 | nr::READV | nr::PREADV => (again && !Self::ring_tty(op), true),
            nr::WRITE | nr::PWRITE64 | nr::WRITEV | nr::PWRITEV => {
                (again && !Self::ring_tty(op), false)
            }
            nr::CONNECT => (again || started, false),
            _ => (false, false),
        };
        let keys = waits.then(|| Self::ring_keys(op, reads, !reads))?;
        (!keys.is_empty()).then_some(keys)
    }

    fn ring_again(mut op: Box<Op>) -> CallState {
        let mut state = CallState::fresh();
        state.pins = std::mem::take(&mut op.pins);
        state.op = Some(op);
        state
    }

    /// What the reply of its call makes of an operation.
    fn ring_outcome(&mut self, task: TaskId, reply: &Reply, op: &Op) -> Outcome {
        let out = reply.output();
        let ret = i32::try_from(reply.ret).unwrap_or(failed(Errno::EOVERFLOW));
        match op.entry.work {
            // Sleeping to the end is how a timeout fires.
            Work::Timeout { .. } | Work::LinkTimeout if ret == 0 => {
                let mut outcome = Outcome::of(failed(Errno::ETIME));
                outcome.ok = op.entry.how.has(How::ETIME_OK);
                outcome
            }
            // The `revents` of the one `pollfd`.
            Work::Poll if ret > 0 && out.len() >= 8 => {
                Outcome::of(i32::from(u16::from_le_bytes([out[6], out[7]])))
            }
            Work::Call if ret >= 0 => {
                let mut outcome = Outcome::of(ret);
                let length = match op.entry.how.has(How::TAIL) {
                    true => out.len().min(usize::try_from(ret).unwrap_or(0)),
                    false => out.len(),
                };
                outcome.out = out[..length].to_vec();
                if Self::ring_has_more(op) {
                    outcome.flags |= cqe::SOCK_NONEMPTY;
                }
                if op.entry.how.has(How::VALUE)
                    && let Some(at) = out.len().checked_sub(4)
                {
                    outcome.res = u32_at(out, at).cast_signed();
                }
                if let Some(slot) = op.entry.slot {
                    outcome.res = self.ring_place(task, &op.ring, slot, ret);
                    outcome.ok = outcome.res >= 0;
                }
                if let Some(buffer) = op.buffer.filter(|_| ret > 0) {
                    let mut ring = op.ring.borrow_mut();
                    if let Some(group) = ring.groups.get_mut(&op.entry.group)
                        && group.buffers.front() == Some(&buffer)
                    {
                        group.taken = group.taken.wrapping_add(1);
                        ring.consume(op.entry.group, 1);
                    }
                    // The host puts some of its own before what arrived.
                    outcome.res += op.entry.overhead.cast_signed();
                    outcome.buffer = buffer.addr;
                    outcome.flags |= cqe::BUFFER | u32::from(buffer.id) << cqe::BUFFER_SHIFT;
                }
                outcome
            }
            _ => Outcome::of(ret),
        }
    }

    /// Moves the descriptor a call made to the place `slot` of the registered files. The result
    /// is 0, or the place when it was the ring's to choose.
    fn ring_place(&mut self, task: TaskId, ring: &RingRef, slot: u32, fd: i32) -> i32 {
        let Some(process) = self.process_of(task) else {
            return failed(Errno::ESRCH);
        };
        let Ok(entry) = process.fds.remove(Fd::from_raw(i64::from(fd))) else {
            return failed(Errno::EBADF);
        };
        let placed = ring.borrow_mut().place_file(slot, entry.file);
        match placed {
            Ok((at, old)) => {
                if let Some(old) = old {
                    self.sys().release(old);
                }
                at
            }
            Err((errno, file)) => {
                self.sys().release(file);
                failed(errno)
            }
        }
    }

    /// Ends an operation: posts it, ends the timeout that was linked to it or the operation it
    /// was the timeout of, and starts what is linked after it.
    fn ring_end(&mut self, task: TaskId, mut op: Op, outcome: Outcome) {
        for (_, pinned) in std::mem::take(&mut op.pins) {
            self.sys().release(pinned);
        }
        let ring = Rc::clone(&op.ring);
        if op.until.is_some() {
            ring.borrow_mut().counting -= 1;
        }
        let mut outcome = outcome;
        let partner = op.partner.take();
        // One that was to hear nothing of its timeout does not hear that it fired either.
        outcome.ok |= op.entry.work == Work::LinkTimeout;
        if op.entry.work == Work::LinkTimeout
            && outcome.res == failed(Errno::ETIME)
            && let Some((owner, slot)) = partner
        {
            // Fired: who it limits is cancelled, and says so first.
            if let Some(limited) = self.waits.op_mut(owner, slot) {
                limited.partner = None;
                // To cancel a `waitid` is to succeed with 1, and that is what Linux reports.
                if limited.entry.opcode == WAITID {
                    outcome.res = 1;
                }
                self.ring_cancel(owner, slot);
            } else {
                outcome = Outcome::of(failed(Errno::ENOENT));
            }
        }
        let work = op.entry.work;
        let next = std::mem::take(&mut op.next);
        let entry = op.take_entry();
        let Op { running, .. } = op;
        let rest = self.ring_over(&ring, entry, outcome, next);
        if work != Work::LinkTimeout
            && let Some((owner, slot)) = partner
        {
            self.ring_stop(owner, slot, Outcome::disarmed());
        }
        // Not from here: a chain is as long as the program likes, and the stack is not.
        if !rest.is_empty() {
            self.vfs.uring.rests.push((task, ring, rest, running));
        }
    }

    /// Posts what became of `entry`. Gives back the entries linked after it when they are to
    /// start, and cancels them when they are not.
    fn ring_over(&mut self, ring: &RingRef, entry: Entry, outcome: Outcome, next: Chain) -> Chain {
        let goes_on = outcome.ok || entry.how.has(How::HARD);
        // Who wanted to hear nothing of it hears that it failed, and of nothing after it.
        let silent = entry.how.has(How::QUIET);
        let mut next = next;
        if goes_on && let Ok(length) = usize::try_from(outcome.res) {
            let output = &outcome.out[..length.min(outcome.out.len())];
            for place in &entry.feeds {
                let found = next.binary_search_by_key(place, |held| held.place);
                if let Some(held) = found.ok().and_then(|at| next.get_mut(at)) {
                    held.patch(entry.place, output);
                }
            }
        }
        self.ring_post(ring, entry, outcome);
        if !goes_on {
            for held in std::mem::take(&mut next) {
                if silent {
                    continue;
                }
                self.ring_post(ring, held, Outcome::of(failed(Errno::ECANCELED)));
            }
        }
        next
    }

    fn ring_post(&mut self, ring: &RingRef, entry: Entry, outcome: Outcome) {
        let notified = entry.how.has(How::NOTIFY) && outcome.res >= 0;
        // The one that says that the buffer is free is never left out.
        let quiet = entry.how.has(How::QUIET) && outcome.ok;
        let counted = !matches!(entry.work, Work::Timeout { .. });
        if !quiet {
            let done = Done {
                user_data: entry.user_data,
                res: outcome.res,
                flags: outcome.flags | if notified { cqe::MORE } else { 0 },
                buffer: outcome.buffer,
                note: entry.note,
                out: outcome.out,
                charge: entry.charge,
            };
            self.ring_told(ring, done, counted);
        }
        if notified {
            /// `IORING_NOTIF_USAGE_ZC_COPIED`.
            const COPIED: i32 = i32::MIN;
            let reports = entry.how.has(How::REPORT);
            let done = Done {
                user_data: entry.user_data,
                res: if reports { COPIED } else { 0 },
                flags: cqe::NOTIF,
                ..Done::default()
            };
            self.ring_told(ring, done, counted);
        }
        // A wait for the ring looks again even when nothing was queued: what it submitted has
        // been started. And what was held back for this may start.
        let key = WaitKey::Readable(ring.borrow().queues.id);
        self.sys().wake(key);
        if !ring.borrow().held.is_empty() {
            self.vfs.uring.fed.push(Rc::clone(ring));
        }
    }

    /// Queues a completion on `ring` and wakes who waits for one.
    fn ring_told(&mut self, ring: &RingRef, done: Done, counted: bool) {
        let mut woken = Vec::new();
        ring.borrow_mut().post(done, counted, &mut woken);
        for key in woken {
            self.sys().wake(key);
        }
        if counted {
            self.ring_count(ring);
        }
    }

    /// Ends the timeouts that have seen as many completions as they count.
    fn ring_count(&mut self, ring: &RingRef) {
        if ring.borrow().counting == 0 {
            return;
        }
        let (id, posted) = (ring.borrow().queues.id, ring.borrow().posted);
        for (task, slot) in self.waits.ops_counted(id, posted) {
            self.ring_stop(task, slot, Outcome::of(0));
        }
    }

    /// Runs the operations again that waited for buffers.
    fn ring_feed(&mut self, ring: &RingRef) {
        if !std::mem::take(&mut ring.borrow_mut().fed) {
            return;
        }
        let id = ring.borrow().queues.id;
        for (task, slot) in self.waits.ops_starved(id) {
            if let Some(parked) = self.unpark(task, slot) {
                self.ring_go(task, slot, parked.state);
            }
        }
    }

    /// Ends a waiting operation with `outcome`.
    fn ring_stop(&mut self, task: TaskId, slot: Slot, outcome: Outcome) {
        let Some(mut parked) = self.unpark(task, slot) else {
            return;
        };
        let op = parked.state.op.take();
        self.finish_state(task, parked.state, None);
        if let Some(op) = op {
            self.ring_end(task, *op, outcome);
        }
    }

    /// Ends a waiting operation as cancelled, with what was linked after it.
    fn ring_cancel(&mut self, task: TaskId, slot: Slot) {
        self.ring_stop(task, slot, Outcome::of(failed(Errno::ECANCELED)));
    }

    /// Ends it as cancelled once the entry that cancels it was posted, which Linux says first.
    fn ring_cancel_next(&mut self, task: TaskId, slot: Slot) {
        let Some(mut parked) = self.unpark(task, slot) else {
            return;
        };
        let op = parked.state.op.take();
        self.finish_state(task, parked.state, None);
        self.vfs.uring.cancelled.extend(op.map(|op| (task, op)));
    }

    /// What the entry of a cancel asks for: the frame holds the flags, a descriptor and an
    /// operation.
    fn ring_wanted(
        &self,
        task: TaskId,
        ring: &RingRef,
        entry: &Entry,
        user_data: u64,
    ) -> Result<Cancel, Errno> {
        if entry.frame.len() < 12 {
            return Ok(Cancel::of_user_data(user_data));
        }
        let fd = Fd::from_raw(i64::from(u32_at(&entry.frame, 4).cast_signed()));
        let mut cancel = Cancel {
            flags: u32_at(&entry.frame, 0),
            opcode: entry.frame[8],
            ..Cancel::of_user_data(user_data)
        };
        if cancel.has(Cancel::FD) {
            cancel.file = Rc::downgrade(&self.ring_file(task, ring, entry.file, fd)?);
        }
        Ok(cancel)
    }

    /// Cancels the operations `cancel` is for. The result is their number when it is for more
    /// than one, and else whether there was one.
    fn ring_cancel_all(&mut self, ring: &RingRef, cancel: &Cancel, classes: &[OpClass]) -> i32 {
        let many = cancel.has(Cancel::ALL | Cancel::ANY);
        let id = ring.borrow().queues.id;
        let named = !cancel.has(Cancel::ANY | Cancel::FD | Cancel::OP);
        // To look at each is for what has no index, and for those held back, which have none.
        let looks = if named { 0 } else { self.waits.count_ops(id) } + ring.borrow().held.len();
        let Some(left) = self.ring_looks.checked_sub(looks) else {
            return failed(Errno::EAGAIN);
        };
        self.ring_looks = left;
        let found = if named {
            (self.waits).ops_named(id, cancel.user_data, classes, many)
        } else {
            let wanted = |op: &Op| op.entry.work != Work::LinkTimeout && cancel.meets(op);
            let mut found = self.waits.ops_of(id, wanted);
            found.truncate(if many { usize::MAX } else { 1 });
            found
        };
        let waits = found.first().is_some_and(|(owner, slot)| {
            let op = self.waits.op_mut(*owner, *slot);
            op.is_some_and(|op| op.entry.opcode == WAITID)
        });
        for (owner, slot) in &found {
            self.ring_cancel_next(*owner, *slot);
        }
        // Those that did not start yet are cancelled too.
        let held: Vec<(TaskId, Chain)> = {
            let mut ring = ring.borrow_mut();
            let held = std::mem::take(&mut ring.held);
            let meets = |chain: &Chain| {
                cancel.has(Cancel::ANY)
                    || !cancel.has(Cancel::FD | Cancel::OP)
                        && chain
                            .iter()
                            .any(|entry| entry.user_data == cancel.user_data)
            };
            let (gone, stay): (Vec<_>, Vec<_>) = held
                .into_iter()
                .partition(|(_, chain)| (many || found.is_empty()) && meets(chain));
            ring.held = stay.into();
            gone
        };
        let count = found.len() + held.len();
        for entry in held.into_iter().flat_map(|(_, chain)| chain) {
            self.ring_post(ring, entry, Outcome::of(failed(Errno::ECANCELED)));
        }
        match (many, count) {
            (true, count) => i32::try_from(count).unwrap_or(i32::MAX),
            (false, 0) => failed(Errno::ENOENT),
            (false, _) => i32::from(waits),
        }
    }

    /// `IORING_OP_POLL_REMOVE`: ends a poll, or with a frame (flags, events, new `user_data`)
    /// has it look for other events or go by another name.
    fn ring_poll_update(&mut self, ring: &RingRef, entry: &Entry, user_data: u64) -> i32 {
        /// `IORING_POLL_ADD_MULTI`, `IORING_POLL_UPDATE_EVENTS` and `_USER_DATA`.
        const MULTI: u32 = 1;
        const EVENTS: u32 = 2;
        const USER_DATA: u32 = 4;
        if entry.frame.len() < 16 {
            let cancel = Cancel::of_user_data(user_data);
            return self.ring_cancel_all(ring, &cancel, &[OpClass::Poll]);
        }
        let flags = u32_at(&entry.frame, 0);
        let id = ring.borrow().queues.id;
        let found = (self.waits).ops_named(id, user_data, &[OpClass::Poll], false);
        let Some((task, slot)) = found.first().copied() else {
            return failed(Errno::ENOENT);
        };
        let Some(mut parked) = self.unpark(task, slot) else {
            return failed(Errno::ENOENT);
        };
        if let Some(op) = parked.state.op.as_deref_mut() {
            if flags & USER_DATA != 0 {
                op.entry.user_data = u64_at(&entry.frame, 8);
            }
            if flags & EVENTS != 0 {
                let events = entry.frame[4..6].to_vec();
                let start = op.pristine.len() - crate::abi::frame_output(&op.pristine).len();
                op.pristine[start + 4..start + 6].copy_from_slice(&events);
                op.entry.how.put(How::MULTI, flags & MULTI != 0);
            }
        }
        // It looks at once: what it asks for now may be so already.
        self.ring_go(task, slot, parked.state);
        0
    }

    /// `IORING_OP_TIMEOUT_REMOVE`: ends a timeout, or with the frame of another sleep has it
    /// end at that time.
    fn ring_timeout_update(&mut self, ring: &RingRef, entry: &Entry, user_data: u64) -> i32 {
        // `IORING_LINK_TIMEOUT_UPDATE`, for which the host sets the field, asks for one that is
        // linked to an operation.
        let linked = entry.slot.is_some();
        let class = if linked && !entry.frame.is_empty() {
            OpClass::LinkTimeout
        } else {
            OpClass::Timeout
        };
        let id = ring.borrow().queues.id;
        let found = self.waits.ops_named(id, user_data, &[class], false);
        let Some((task, slot)) = found.first().copied() else {
            return failed(Errno::ENOENT);
        };
        if entry.frame.is_empty() {
            self.ring_cancel_next(task, slot);
            return 0;
        }
        let Some(mut parked) = self.unpark(task, slot) else {
            return failed(Errno::ENOENT);
        };
        parked.state.deadline = None;
        parked.state.resume = crate::wait::Resume::Fresh;
        if let Some(op) = parked.state.op.as_deref_mut() {
            op.pristine.clone_from(&entry.frame);
        }
        self.ring_go(task, slot, parked.state);
        0
    }
}
