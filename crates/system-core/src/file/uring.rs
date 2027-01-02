//! An io_uring: operations a program submits and the completions it collects.
//!
//! On Linux the program and the kernel share two rings in memory. Here the rings are in the
//! program's memory, which the kernel does not see, and the program's host carries entries
//! between them and the kernel inside `io_uring_enter`: it gives each submitted entry as the
//! frame of the ordinary call that does the same work, and gets the finished ones back to
//! write as completions. An operation that would wait is a call parked in a slot of its own
//! ([`crate::wait::Slot::Op`]), which the wakeups of ordinary calls rerun.

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, VecDeque};
use std::rc::{Rc, Weak};

use super::OpenFile;
use super::eventfd::EventFd;
use crate::abi::{Errno, Fd};
use crate::task::TaskId;
use crate::wait::{FileId, Queues, Slot, WaitKey};

/// Most entries a submission ring has: `IORING_MAX_ENTRIES`.
pub(crate) const MAX_ENTRIES: u32 = 32768;

/// Most entries and completions the kernel keeps for a ring: as many as the largest completion
/// ring has room for.
const RING_COUNT: usize = 1 << 16;
/// Most bytes it keeps for one.
const RING_BYTES: usize = 128 << 20;
/// The same for all rings together.
const ALL_COUNT: usize = 1 << 19;
const ALL_BYTES: usize = 512 << 20;
/// What an entry costs besides its record: the call that is parked for it, in every index.
const ENTRY_COST: usize = 1024;
/// What a completion costs besides its note and its output, and what a group of buffers does.
const DONE_COST: usize = 128;

/// What the kernel keeps for a ring, or for all of them. A program can submit without end what
/// never completes, and never collect what does.
#[derive(Debug)]
pub(crate) struct Tally {
    count: Cell<usize>,
    bytes: Cell<usize>,
    most: (usize, usize),
    all: Option<Rc<Tally>>,
}

impl Tally {
    /// That of all rings.
    pub(crate) fn of_all() -> Rc<Self> {
        Rc::new(Self {
            count: Cell::new(0),
            bytes: Cell::new(0),
            most: (ALL_COUNT, ALL_BYTES),
            all: None,
        })
    }

    fn of_ring(all: &Rc<Self>) -> Rc<Self> {
        Rc::new(Self {
            count: Cell::new(0),
            bytes: Cell::new(0),
            most: (RING_COUNT, RING_BYTES),
            all: Some(Rc::clone(all)),
        })
    }

    /// Whether there is room for `count` more, of `bytes` in all.
    pub(crate) fn fits(&self, count: usize, bytes: usize) -> bool {
        let within = self.count.get().saturating_add(count) <= self.most.0
            && self.bytes.get().saturating_add(bytes) <= self.most.1;
        within && self.all.as_ref().is_none_or(|all| all.fits(count, bytes))
    }

    fn change(&self, count: impl Fn(usize) -> usize, bytes: impl Fn(usize) -> usize) {
        for tally in std::iter::once(self).chain(self.all.as_deref()) {
            tally.count.set(count(tally.count.get()));
            tally.bytes.set(bytes(tally.bytes.get()));
        }
    }
}

/// Counts one thing of a ring in its [`Tally`] as long as it is there.
#[derive(Debug)]
pub(crate) struct Charge {
    tally: Rc<Tally>,
    bytes: usize,
}

impl Charge {
    fn on(tally: &Rc<Tally>, bytes: usize) -> Self {
        tally.change(|count| count + 1, |all| all.saturating_add(bytes));
        Self {
            tally: Rc::clone(tally),
            bytes,
        }
    }

    fn resize(&mut self, bytes: usize) {
        let was = std::mem::replace(&mut self.bytes, bytes);
        let change = |all: usize| all.saturating_sub(was).saturating_add(bytes);
        self.tally.change(|count| count, change);
    }
}

impl Drop for Charge {
    fn drop(&mut self) {
        self.resize(0);
        self.tally
            .change(|count| count.saturating_sub(1), |all| all);
    }
}

/// What a submitted entry asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Work {
    /// The call in the frame; its result is the entry's.
    Call,
    /// A `clock_nanosleep` that is a timeout: sleeping to its end is `ETIME`. With a count it
    /// is over, and succeeded, when the ring has posted that many completions more.
    Timeout { count: u32, repeat: u32 },
    /// A `ppoll` of one file: the events it found are the result.
    Poll,
    /// Nothing to run: the host knew the result.
    Done(i32),
    /// Cancels the operations the frame tells of, a [`Cancel`].
    Cancel(u64),
    /// Ends the poll submitted with this `user_data`, or changes it to what the frame says.
    PollUpdate(u64),
    /// Ends the timeout submitted with this `user_data`, or sets it to the time in the frame.
    TimeoutUpdate(u64),
    /// A `clock_nanosleep` that cancels the operation before it in the chain when it is over.
    LinkTimeout,
}

/// How an entry is carried out.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct How(u32);

impl How {
    /// `IOSQE_IO_LINK`: the next entry starts when this one succeeded.
    pub(crate) const LINK: u32 = 1;
    /// `IOSQE_CQE_SKIP_SUCCESS`: no completion when it succeeds.
    pub(crate) const QUIET: u32 = 2;
    /// `IOSQE_IO_HARDLINK`: the next starts whatever became of this one.
    pub(crate) const HARD: u32 = 4;
    /// `IOSQE_IO_DRAIN`: starts when nothing that came before runs.
    pub(crate) const DRAIN: u32 = 8;
    /// The output is as long as the result says.
    pub(crate) const TAIL: u32 = 2048;
    /// The result is the number at the end of the output.
    pub(crate) const VALUE: u32 = 4096;
    /// It goes on after a completion, each of which says so.
    pub(crate) const MULTI: u32 = 16;
    /// `IOSQE_BUFFER_SELECT`: its output goes to a buffer of the group.
    pub(crate) const SELECT: u32 = 32;
    /// The first argument of the call is a file the entry holds from the start.
    pub(crate) const FILE: u32 = 64;
    /// A second completion says that the buffer is free, as for `SEND_ZC`.
    pub(crate) const NOTIFY: u32 = 128;
    /// And what that says is that the bytes were copied.
    pub(crate) const REPORT: u32 = 256;
    /// `IORING_TIMEOUT_ETIME_SUCCESS`: a timeout that is over succeeded, for what is linked.
    pub(crate) const ETIME_OK: u32 = 512;
    /// The entry is none that could start, so that nothing of its chain does.
    pub(crate) const BAD: u32 = 1024;

    pub(crate) fn has(self, flag: u32) -> bool {
        self.0 & flag != 0
    }

    pub(crate) fn set(&mut self, flag: u32) {
        self.0 |= flag;
    }

    pub(crate) fn put(&mut self, flag: u32, on: bool) {
        self.0 = if on { self.0 | flag } else { self.0 & !flag };
    }

    /// Whether the next entry belongs to the same chain.
    pub(crate) fn linked(self) -> bool {
        self.has(Self::LINK | Self::HARD)
    }
}

/// Bytes an entry's output puts into the input of one after it in the chain: the host copied
/// that before the first ran.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Patch {
    /// The place in the chain of the entry they come from.
    from: u32,
    out_at: u32,
    in_at: u32,
    length: u32,
}

/// One submitted entry, as the host gave it.
#[derive(Debug)]
pub(crate) struct Entry {
    pub(crate) user_data: u64,
    pub(crate) work: Work,
    pub(crate) how: How,
    /// The registered file that stands for the descriptor, and which argument that is.
    pub(crate) file: Option<u32>,
    pub(crate) argument: u8,
    /// Where the descriptor the call makes goes among the registered files.
    pub(crate) slot: Option<u32>,
    /// The group of buffers, and where in the frame the length is that a buffer limits, less
    /// what the host itself puts into it.
    pub(crate) group: u32,
    pub(crate) length_at: u32,
    pub(crate) overhead: u32,
    /// `IORING_OP_*` and the `IOSQE_*` flags, for restrictions and for a cancel by kind.
    pub(crate) opcode: u8,
    pub(crate) flags: u8,
    /// Its place in the chain.
    pub(crate) place: u32,
    pub(crate) patches: Vec<Patch>,
    /// The places of the entries whose patches take from this one.
    pub(crate) feeds: Vec<u32>,
    /// What it costs, and what counts that once the ring took it.
    pub(crate) cost: usize,
    pub(crate) charge: Option<Charge>,
    /// The host's own record of where the outputs go, which it gets back with the completion.
    pub(crate) note: Vec<u8>,
    pub(crate) frame: Vec<u8>,
}

impl Entry {
    /// A poll of `file`, which is `fd` to the call, for `events`.
    pub(crate) fn poll(fd: Fd, events: u16) -> Self {
        let mut pollfd = fd.as_u32().to_le_bytes().to_vec();
        pollfd.extend_from_slice(&events.to_le_bytes());
        pollfd.extend_from_slice(&[0, 0]);
        let mut frame = crate::abi::FrameBuilder::new(crate::abi::nr::PPOLL, 0);
        frame.inout(0, &pollfd).arg(1, 1).arg(4, 8);
        Self {
            user_data: 0,
            work: Work::Poll,
            how: How(How::FILE),
            file: None,
            argument: 0,
            slot: None,
            group: 0,
            length_at: 0,
            overhead: 0,
            opcode: 0,
            flags: 0,
            place: 0,
            patches: Vec::new(),
            feeds: Vec::new(),
            cost: ENTRY_COST,
            charge: None,
            note: Vec::new(),
            frame: frame.build(),
        }
    }

    /// Puts what the entry at `place` of the chain read into the frame, where the host says.
    pub(crate) fn patch(&mut self, place: u32, output: &[u8]) {
        for patch in self.patches.iter().filter(|patch| patch.from == place) {
            let (out_at, in_at) = (patch.out_at as usize, patch.in_at as usize);
            let end = output
                .len()
                .min(out_at.saturating_add(patch.length as usize));
            // The header is not what the program reads into.
            if in_at >= crate::abi::FRAME_HEADER_LENGTH
                && let Some(bytes) = output.get(out_at..end)
                && let Some(into) = in_at
                    .checked_add(bytes.len())
                    .and_then(|end| self.frame.get_mut(in_at..end))
            {
                into.copy_from_slice(bytes);
            }
        }
    }
}

/// `IORING_CQE_F_*`.
pub(crate) mod cqe {
    pub(crate) const BUFFER: u32 = 1;
    pub(crate) const MORE: u32 = 2;
    pub(crate) const SOCK_NONEMPTY: u32 = 4;
    pub(crate) const NOTIF: u32 = 8;
    pub(crate) const BUFFER_SHIFT: u32 = 16;
}

/// A finished entry no `io_uring_enter` has taken yet.
#[derive(Debug, Default)]
pub(crate) struct Done {
    pub(crate) user_data: u64,
    pub(crate) res: i32,
    pub(crate) flags: u32,
    /// The address of the buffer that was chosen.
    pub(crate) buffer: u64,
    pub(crate) note: Vec<u8>,
    /// The output region of the finished frame.
    pub(crate) out: Vec<u8>,
    /// What counts it: that of its entry, or one of its own from when it is posted.
    pub(crate) charge: Option<Charge>,
}

/// A buffer a program gave a ring to put what arrives in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Buffer {
    pub(crate) addr: u64,
    pub(crate) length: u32,
    pub(crate) id: u16,
}

/// The buffers of one group.
#[derive(Debug, Default)]
pub(crate) struct Group {
    pub(crate) buffers: VecDeque<Buffer>,
    /// For a ring of buffers in the program's memory, where it is and how many it has. The
    /// kernel does not see what the program adds there; the host tells it at each call.
    pub(crate) ring: Option<(u64, u32)>,
    /// Buffers taken from it so far.
    pub(crate) taken: u32,
    charge: Option<Charge>,
}

impl Group {
    /// Has what counts the group count the buffers it has now.
    fn weigh(&mut self, tally: &Rc<Tally>) {
        let bytes = DONE_COST + self.buffers.len() * size_of::<Buffer>();
        match &mut self.charge {
            Some(charge) => charge.resize(bytes),
            None => self.charge = Some(Charge::on(tally, bytes)),
        }
    }

    /// The tail of a ring of buffers up to which its buffers are here.
    pub(crate) fn tail(&self) -> u16 {
        (self
            .taken
            .wrapping_add(self.buffers.len().try_into().unwrap_or(0))
            & 0xffff) as u16
    }
}

/// What a ring was restricted to, by `IORING_REGISTER_RESTRICTIONS`.
#[derive(Debug, Default, Clone)]
pub(crate) struct Restrictions {
    pub(crate) registers: Vec<u8>,
    pub(crate) opcodes: Vec<u8>,
    pub(crate) flags_allowed: u8,
    pub(crate) flags_required: u8,
}

impl Restrictions {
    /// Makes `entry` one that failed when it is none of those the ring takes.
    pub(crate) fn apply(&self, entry: &mut Entry) {
        let allowed = self.opcodes.contains(&entry.opcode)
            && entry.flags & self.flags_required == self.flags_required
            && entry.flags & !(self.flags_allowed | self.flags_required) == 0;
        if !allowed {
            entry.work = Work::Done(-Errno::EACCES.as_raw());
            entry.how.set(How::BAD);
        }
    }
}

/// The files of `IORING_REGISTER_FILES`.
#[derive(Debug, Default)]
pub(crate) struct Files {
    pub(crate) slots: Vec<Option<Rc<OpenFile>>>,
    pub(crate) tags: Vec<u64>,
    /// Where a file that asks for any place is put: from the first to before the second.
    pub(crate) range: (u32, u32),
}

/// A buffer of `IORING_REGISTER_BUFFERS`: its address, its length, and the tag that is posted
/// when it is let go.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct Fixed {
    pub(crate) addr: u64,
    pub(crate) length: u64,
    pub(crate) tag: u64,
}

#[derive(Debug)]
pub(crate) struct Ring {
    pub(crate) queues: Queues,
    /// What the kernel keeps for it.
    pub(crate) tally: Rc<Tally>,
    /// Where the host mapped the rings and the submission entries in the program's memory.
    pub(crate) ring_addr: u64,
    pub(crate) sqes_addr: u64,
    pub(crate) sq_entries: u32,
    pub(crate) cq_entries: u32,
    /// The `IORING_SETUP_*` flags, for a host that did not make the ring.
    pub(crate) setup: u32,
    /// It takes entries: not while `IORING_SETUP_R_DISABLED` holds.
    pub(crate) enabled: bool,
    pub(crate) restrictions: Option<Restrictions>,
    pub(crate) done: VecDeque<Done>,
    /// Completions posted so far that were not of timeouts, which timeouts count.
    pub(crate) posted: u64,
    /// A timeout posted since a wait last returned, and the next ends for it however many
    /// completions it is for.
    pub(crate) rung: bool,
    /// Timeouts that run and count those.
    pub(crate) counting: u32,
    /// Operations started and not finished.
    pub(crate) pending: Rc<Cell<u32>>,
    /// Chains that wait for those before them, by who submitted them.
    pub(crate) held: VecDeque<(TaskId, VecDeque<Entry>)>,
    /// The chain after one that drained waits for it in turn.
    pub(crate) drain_next: bool,
    pub(crate) files: Option<Files>,
    pub(crate) fixed: Option<Vec<Fixed>>,
    pub(crate) groups: BTreeMap<u32, Group>,
    /// An operation found no buffer in a ring of them, and the host is to look what the program
    /// added; and the host did.
    pub(crate) hungry: bool,
    pub(crate) fed: bool,
    /// The one task that submits, with `IORING_SETUP_SINGLE_ISSUER`.
    pub(crate) issuer: Option<TaskId>,
    /// Counts what a host remembers of the ring and has to ask for again.
    pub(crate) version: u32,
    /// The eventfd that counts completions, from `IORING_REGISTER_EVENTFD`.
    pub(crate) eventfd: Option<Rc<RefCell<EventFd>>>,
    /// It does not for now.
    pub(crate) muted: bool,
    /// `IORING_REGISTER_IOWQ_MAX_WORKERS`: numbers to read back, since no operation needs a
    /// thread to wait in.
    pub(crate) workers: (u32, u32),
    /// What the last cancel made by a call came to, until the call looks.
    pub(crate) cancelled: Option<i32>,
}

impl Ring {
    /// An empty ring that waiters find under `id`, with no room said and no memory of the
    /// program's.
    pub(crate) fn new(id: FileId, all: &Rc<Tally>) -> Self {
        Self {
            queues: Queues::new(id),
            tally: Tally::of_ring(all),
            ring_addr: 0,
            sqes_addr: 0,
            sq_entries: 1,
            cq_entries: 1,
            setup: 0,
            enabled: true,
            restrictions: None,
            done: VecDeque::new(),
            posted: 0,
            rung: false,
            counting: 0,
            pending: Rc::new(Cell::new(0)),
            held: VecDeque::new(),
            drain_next: false,
            files: None,
            fixed: None,
            groups: BTreeMap::new(),
            hungry: false,
            fed: false,
            issuer: None,
            version: 0,
            workers: (4, 4096),
            cancelled: None,
            eventfd: None,
            muted: false,
        }
    }

    /// What a host that remembers this ring says it is: the address of its rings, with the
    /// sizes of both in the bits a page-aligned address leaves free. A descriptor that came
    /// to mean another ring since the host looked does not pass for it, nor does what the host
    /// remembers of buffers that were registered or let go since.
    pub(crate) fn token(&self) -> u64 {
        self.ring_addr
            | u64::from(self.sq_entries.trailing_zeros())
            | u64::from(self.cq_entries.trailing_zeros()) << 5
            | u64::from(self.version & 0xf_ffff) << 32
    }

    /// Operations that run or wait for their turn.
    pub(crate) fn busy(&self) -> u32 {
        self.pending.get() + u32::try_from(self.held.len()).unwrap_or(u32::MAX >> 1)
    }

    /// Queues a completion and counts it on the eventfd.
    pub(crate) fn post(&mut self, mut done: Done, counted: bool, woken: &mut Vec<WaitKey>) {
        let cost = DONE_COST + done.note.len() + done.out.len();
        match &mut done.charge {
            Some(charge) => charge.resize(cost),
            None => done.charge = Some(Charge::on(&self.tally, cost)),
        }
        self.done.push_back(done);
        self.posted += u64::from(counted);
        self.rung |= !counted;
        self.queues.wake_readers(woken);
        if let Some(eventfd) = self.eventfd.as_ref().filter(|_| !self.muted) {
            let mut eventfd = eventfd.borrow_mut();
            eventfd.count = eventfd.count.saturating_add(1);
            eventfd.queues.wake_readers(woken);
        }
    }

    /// Whether one more completion may be posted that no entry was counted for.
    pub(crate) fn has_room(&self) -> bool {
        self.tally.fits(1, DONE_COST)
    }

    /// How many of `entries` there is room for, in whole chains.
    pub(crate) fn room_for(&self, entries: &VecDeque<Entry>) -> usize {
        let (mut fitting, mut bytes) = (0, 0_usize);
        for (at, entry) in (1..).zip(entries) {
            bytes = bytes.saturating_add(entry.cost);
            if !self.tally.fits(at, bytes) {
                break;
            }
            if !entry.how.linked() || at == entries.len() {
                fitting = at;
            }
        }
        fitting
    }

    /// Counts `entry` among what the ring keeps.
    pub(crate) fn charge(&self, entry: &mut Entry) {
        entry.charge = Some(Charge::on(&self.tally, entry.cost));
    }

    /// Adds `buffers` to the group `id`, where there is room for them.
    pub(crate) fn provide(
        &mut self,
        id: u32,
        buffers: impl ExactSizeIterator<Item = Buffer>,
    ) -> Result<(), Errno> {
        let more = buffers.len() * size_of::<Buffer>();
        if !self.tally.fits(1, more) {
            return Err(Errno::ENOMEM);
        }
        let group = self.groups.entry(id).or_default();
        group.buffers.extend(buffers);
        group.weigh(&self.tally);
        Ok(())
    }

    /// The `count` buffers of the group `id` that are next are gone.
    pub(crate) fn consume(&mut self, id: u32, count: usize) {
        if let Some(group) = self.groups.get_mut(&id) {
            group.buffers.drain(..count.min(group.buffers.len()));
            group.weigh(&self.tally);
        }
    }

    pub(crate) fn file(&self, index: u32) -> Result<Rc<OpenFile>, Errno> {
        let files = self.files.as_ref().ok_or(Errno::EBADF)?;
        let slot = files.slots.get(index as usize).and_then(Option::as_ref);
        slot.map(Rc::clone).ok_or(Errno::EBADF)
    }

    /// Puts `file` in the place `slot` of the registered files, or with `u32::MAX - 1` in the
    /// first that is free. Returns the result of the entry and what was there, or the file back.
    #[allow(clippy::type_complexity)]
    pub(crate) fn place_file(
        &mut self,
        slot: u32,
        file: Rc<OpenFile>,
    ) -> Result<(i32, Option<Rc<OpenFile>>), (Errno, Rc<OpenFile>)> {
        /// `IORING_FILE_INDEX_ALLOC`, as the kernel has it after taking one off.
        const ANY: u32 = u32::MAX - 1;
        let Some(files) = &mut self.files else {
            let errno = if slot == ANY {
                Errno::ENFILE
            } else {
                Errno::ENXIO
            };
            return Err((errno, file));
        };
        if slot == ANY {
            let (from, to) = files.range;
            let free = (from..to).find(|at| files.slots[*at as usize].is_none());
            let Some(at) = free else {
                return Err((Errno::ENFILE, file));
            };
            files.slots[at as usize] = Some(file);
            return Ok((at.cast_signed(), None));
        }
        let Some(place) = files.slots.get_mut(slot as usize) else {
            return Err((Errno::EINVAL, file));
        };
        Ok((0, place.replace(file)))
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
    /// What the ring's waiters find it under, and its operations too.
    pub(crate) ring_id: FileId,
    pub(crate) entry: Entry,
    /// The entries linked after it.
    pub(crate) next: VecDeque<Entry>,
    /// The frame as the host gave it, for one that runs again.
    pub(crate) pristine: Vec<u8>,
    /// The file it is for, which a cancel can name.
    pub(crate) target: Weak<OpenFile>,
    /// The buffer it writes to, when one is chosen.
    pub(crate) buffer: Option<Buffer>,
    /// The files its call held, which the next run of one that goes on has again.
    pub(crate) pins: Vec<(Fd, Rc<OpenFile>)>,
    /// It waits for its host to say what buffers the program added.
    pub(crate) starved: bool,
    /// For a timeout that counts: what [`Ring::posted`] is when it is over.
    pub(crate) until: Option<u64>,
    /// The timeout linked to it, or the operation this is the timeout of.
    pub(crate) partner: Option<(TaskId, Slot)>,
    /// What counts it among those that run, until the entries linked after it do.
    pub(crate) running: Running,
}

/// Counts one among a ring's [`Ring::pending`] as long as it is there.
#[derive(Debug)]
pub(crate) struct Running(Rc<Cell<u32>>);

impl Running {
    fn on(ring: &Rc<RefCell<Ring>>) -> Self {
        let pending = Rc::clone(&ring.borrow().pending);
        pending.set(pending.get() + 1);
        Self(pending)
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        self.0.set(self.0.get().saturating_sub(1));
    }
}

impl Op {
    pub(crate) fn new(ring: &Rc<RefCell<Ring>>, mut entry: Entry, next: VecDeque<Entry>) -> Self {
        Self {
            running: Running::on(ring),
            ring_id: ring.borrow().queues.id,
            ring: Rc::clone(ring),
            pristine: std::mem::take(&mut entry.frame),
            entry,
            next,
            target: Weak::new(),
            buffer: None,
            pins: Vec::new(),
            starved: false,
            until: None,
            partner: None,
        }
    }
}

impl Op {
    /// The entry, for its completion.
    pub(crate) fn take_entry(&mut self) -> Entry {
        let entry = &mut self.entry;
        Entry {
            note: std::mem::take(&mut entry.note),
            frame: Vec::new(),
            patches: Vec::new(),
            feeds: std::mem::take(&mut entry.feeds),
            charge: entry.charge.take(),
            ..*entry
        }
    }
}

/// What is left of a chain whose turn has come: who submitted it, its ring, its entries, and
/// what counts them as running until they start.
pub(crate) type Rest = (TaskId, Rc<RefCell<Ring>>, VecDeque<Entry>, Running);

/// What system calls leave for the kernel to do once they returned: entries to start, rings
/// whose last descriptor closed, and rings that were told of new buffers.
#[derive(Debug, Default)]
pub(crate) struct Deferred {
    pub(crate) starts: Vec<(TaskId, Rc<RefCell<Ring>>, VecDeque<Entry>)>,
    pub(crate) closed: Vec<Rc<RefCell<Ring>>>,
    pub(crate) fed: Vec<Rc<RefCell<Ring>>>,
    /// What was linked after an operation that is over, and still counts as running.
    pub(crate) rests: Vec<Rest>,
    /// Operations that were cancelled, or whose task is gone.
    pub(crate) cancelled: Vec<(TaskId, Box<Op>)>,
    /// Cancels a call waits for the result of.
    pub(crate) cancels: Vec<(Rc<RefCell<Ring>>, Cancel)>,
}

impl Deferred {
    pub(crate) fn is_empty(&self) -> bool {
        self.starts.is_empty()
            && self.closed.is_empty()
            && self.fed.is_empty()
            && self.cancels.is_empty()
            && self.rests.is_empty()
            && self.cancelled.is_empty()
    }
}

/// Which operations a cancel is for.
#[derive(Debug, Clone)]
pub(crate) struct Cancel {
    pub(crate) user_data: u64,
    pub(crate) flags: u32,
    pub(crate) file: Weak<OpenFile>,
    pub(crate) opcode: u8,
}

impl Cancel {
    pub(crate) const ALL: u32 = 1;
    pub(crate) const FD: u32 = 2;
    pub(crate) const ANY: u32 = 4;
    pub(crate) const FD_FIXED: u32 = 8;
    pub(crate) const USERDATA: u32 = 16;
    pub(crate) const OP: u32 = 32;

    pub(crate) fn of_user_data(user_data: u64) -> Self {
        Self {
            user_data,
            flags: 0,
            file: Weak::new(),
            opcode: 0,
        }
    }

    pub(crate) fn has(&self, flag: u32) -> bool {
        self.flags & flag != 0
    }

    /// Whether `op` is one it is for.
    pub(crate) fn meets(&self, op: &Op) -> bool {
        if self.has(Self::ANY) {
            return true;
        }
        let by_data = !self.has(Self::FD | Self::OP) || self.has(Self::USERDATA);
        (!by_data || op.entry.user_data == self.user_data)
            && (!self.has(Self::FD) || Weak::ptr_eq(&op.target, &self.file))
            && (!self.has(Self::OP) || op.entry.opcode == self.opcode)
    }
}

/// Bytes of one entry before its patches, its note and its frame.
pub(crate) const ENTRY_HEADER: usize = 64;
/// Bytes of one patch.
const PATCH: usize = 16;
/// Bytes before the completions the host takes: the operations still running, the
/// completions left behind, the room the first of them needs when it had too little, and
/// whether an operation waits for the host to look for buffers.
pub(crate) const TAKEN_HEADER: usize = 16;
/// Bytes of one completion before its note and output: its length, `user_data`, the result,
/// the flags, the address of the buffer, and the length of the note.
pub(crate) const DONE_HEADER: usize = 32;

pub(crate) fn u32_at(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(bytes[at..at + 4].try_into().expect("four bytes"))
}

pub(crate) fn u64_at(bytes: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(bytes[at..at + 8].try_into().expect("eight bytes"))
}

/// Reads the entries of what the host gave.
pub(crate) fn entries(mut bytes: &[u8]) -> Result<VecDeque<Entry>, Errno> {
    let mut found: VecDeque<Entry> = VecDeque::new();
    let mut place = 0;
    while !bytes.is_empty() {
        if bytes.len() < ENTRY_HEADER {
            return Err(Errno::EINVAL);
        }
        let length = u32_at(bytes, 0) as usize;
        let note = u32_at(bytes, 28) as usize;
        let count = u32_at(bytes, 32) as usize;
        let noted = count
            .checked_mul(PATCH)
            .and_then(|patches| patches.checked_add(ENTRY_HEADER))
            .filter(|at| at.checked_add(note).is_some_and(|end| end <= length))
            .ok_or(Errno::EINVAL)?;
        if length > bytes.len() {
            return Err(Errno::EINVAL);
        }
        let argument = u64_at(bytes, 16);
        let first = u32_at(bytes, 16);
        let second = u32_at(bytes, 20);
        let work = match u32_at(bytes, 12) {
            0 => Work::Call,
            1 => Work::Timeout {
                count: first,
                repeat: second,
            },
            2 => Work::Poll,
            3 => Work::Done(first.cast_signed()),
            4 => Work::Cancel(argument),
            5 => Work::PollUpdate(argument),
            6 => Work::TimeoutUpdate(argument),
            7 => Work::LinkTimeout,
            _ => return Err(Errno::EINVAL),
        };
        let how = How(u32_at(bytes, 24));
        // What runs later is taken for a frame by all that looks at it until then.
        let frame = &bytes[noted + note..length];
        let output = match work {
            Work::Call | Work::Timeout { .. } | Work::Poll | Work::LinkTimeout => {
                crate::abi::kept_frame(frame)?
            }
            _ => 0,
        };
        let length_at = u32_at(bytes, 48);
        // A poll has one `pollfd`.
        if work == Work::Poll && output < 8 || !crate::abi::may_patch(length_at as usize) {
            return Err(Errno::EINVAL);
        }
        let patch = |at: usize| Patch {
            from: u32_at(bytes, at),
            out_at: u32_at(bytes, at + 4),
            in_at: u32_at(bytes, at + 8),
            length: u32_at(bytes, at + 12),
        };
        let some = |value: u32| value.checked_sub(1);
        let patches: Vec<Patch> = (ENTRY_HEADER..noted).step_by(PATCH).map(patch).collect();
        let first_of_chain = found.len() - place as usize;
        for patch in patches.iter().filter(|patch| patch.from < place) {
            let feeds = &mut found[first_of_chain + patch.from as usize].feeds;
            if feeds.last() != Some(&place) {
                feeds.push(place);
            }
        }
        found.push_back(Entry {
            user_data: u64_at(bytes, 4),
            work,
            how,
            file: some(u32_at(bytes, 36)),
            slot: some(u32_at(bytes, 40)),
            group: u32_at(bytes, 44),
            length_at,
            opcode: bytes[52],
            flags: bytes[53],
            argument: bytes[54],
            overhead: u32_at(bytes, 56),
            place,
            patches,
            feeds: Vec::new(),
            // A call that runs has its frame twice.
            cost: length.saturating_mul(2).saturating_add(ENTRY_COST),
            charge: None,
            note: bytes[noted..noted + note].to_vec(),
            frame: frame.to_vec(),
        });
        place = if how.linked() { place + 1 } else { 0 };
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
        to[16..20].copy_from_slice(&self.flags.to_le_bytes());
        to[20..28].copy_from_slice(&self.buffer.to_le_bytes());
        let note = u32::try_from(self.note.len()).expect("a note fits a frame");
        to[28..32].copy_from_slice(&note.to_le_bytes());
        let (head, out) = to[DONE_HEADER..].split_at_mut(self.note.len());
        head.copy_from_slice(&self.note);
        out[..self.out.len()].copy_from_slice(&self.out);
    }
}
