//! An event `perf_event_open` made: what it counts of which threads, and the buffer its records
//! go to.
//!
//! An event counts while it and the leader of its group are enabled. What it counted of each
//! thread is added up whenever that is looked at or may end ([`Event::bank`]), so nothing is
//! done for it while the threads run.

use std::cell::RefCell;
use std::collections::VecDeque;
use std::rc::{Rc, Weak};

use crate::abi::{Errno, epoll};
use crate::task::{Pid, TaskId};
use crate::wait::{FileId, Queues};

/// The bits of `struct perf_event_attr`, from `disabled` on.
pub(crate) mod bit {
    pub(crate) const DISABLED: u64 = 1 << 0;
    pub(crate) const INHERIT: u64 = 1 << 1;
    pub(crate) const PINNED: u64 = 1 << 2;
    pub(crate) const EXCLUSIVE: u64 = 1 << 3;
    pub(crate) const EXCLUDE_USER: u64 = 1 << 4;
    pub(crate) const EXCLUDE_KERNEL: u64 = 1 << 5;
    pub(crate) const MMAP: u64 = 1 << 8;
    pub(crate) const COMM: u64 = 1 << 9;
    pub(crate) const FREQ: u64 = 1 << 10;
    pub(crate) const ENABLE_ON_EXEC: u64 = 1 << 12;
    pub(crate) const TASK: u64 = 1 << 13;
    pub(crate) const WATERMARK: u64 = 1 << 14;
    pub(crate) const PRECISE: u64 = 3 << 15;
    pub(crate) const MMAP_DATA: u64 = 1 << 17;
    pub(crate) const SAMPLE_ID_ALL: u64 = 1 << 18;
    pub(crate) const EXCLUDE_CHAIN_USER: u64 = 1 << 22;
    pub(crate) const MMAP2: u64 = 1 << 23;
    pub(crate) const COMM_EXEC: u64 = 1 << 24;
    pub(crate) const USE_CLOCKID: u64 = 1 << 25;
    pub(crate) const INHERIT_THREAD: u64 = 1 << 35;
    pub(crate) const REMOVE_ON_EXEC: u64 = 1 << 36;
    /// The records of what this kernel has none of (`context_switch`, `namespaces`,
    /// `bpf_event`, `cgroup`, build ids, `aux_output`), a buffer written backward and
    /// `sigtrap`: refused, as by a kernel older than they are.
    pub(crate) const REFUSED: u64 =
        1 << 26 | 1 << 27 | 1 << 28 | 1 << 30 | 1 << 31 | 1 << 32 | 1 << 34 | 1 << 37;
    pub(crate) const RESERVED: u64 = !0 << 38;
}

/// `PERF_FORMAT_*`: what `read` gives with the count.
pub(crate) mod format {
    pub(crate) const TOTAL_TIME_ENABLED: u64 = 1;
    pub(crate) const TOTAL_TIME_RUNNING: u64 = 2;
    pub(crate) const ID: u64 = 4;
    pub(crate) const GROUP: u64 = 8;
    pub(crate) const LOST: u64 = 16;
    pub(crate) const ALL: u64 = 31;
}

/// `PERF_SAMPLE_*`: what a sample has.
pub(crate) mod sample {
    pub(crate) const IP: u64 = 1 << 0;
    pub(crate) const TID: u64 = 1 << 1;
    pub(crate) const TIME: u64 = 1 << 2;
    pub(crate) const ADDR: u64 = 1 << 3;
    pub(crate) const READ: u64 = 1 << 4;
    pub(crate) const CALLCHAIN: u64 = 1 << 5;
    pub(crate) const ID: u64 = 1 << 6;
    pub(crate) const CPU: u64 = 1 << 7;
    pub(crate) const PERIOD: u64 = 1 << 8;
    pub(crate) const STREAM_ID: u64 = 1 << 9;
    pub(crate) const IDENTIFIER: u64 = 1 << 16;
    /// Registers, stacks and what a processor says of an access are not taken.
    pub(crate) const ALL: u64 =
        IP | TID | TIME | ADDR | READ | CALLCHAIN | ID | CPU | PERIOD | STREAM_ID | IDENTIFIER;
    /// `PERF_CONTEXT_USER`: what follows in a call chain is the program's.
    pub(crate) const CONTEXT_USER: u64 = (-512_i64).cast_unsigned();
    /// Up to `PERF_SAMPLE_WEIGHT_STRUCT`, the last Linux has.
    pub(crate) const KNOWN: u64 = (1 << 25) - 1;
}

/// `PERF_RECORD_*`.
pub(crate) mod record {
    pub(crate) const MMAP: u32 = 1;
    pub(crate) const LOST: u32 = 2;
    pub(crate) const COMM: u32 = 3;
    pub(crate) const EXIT: u32 = 4;
    pub(crate) const FORK: u32 = 7;
    pub(crate) const SAMPLE: u32 = 9;
    pub(crate) const MMAP2: u32 = 10;
    /// `PERF_RECORD_MISC_USER`, and with a mapping that is no code or the name of an `execve`.
    pub(crate) const MISC_USER: u16 = 2;
    pub(crate) const MISC_MMAP_DATA: u16 = 1 << 13;
    pub(crate) const MISC_COMM_EXEC: u16 = 1 << 13;
}

/// `PERF_ATTR_SIZE_VER0`, and the longest struct whose every field is known here.
const SHORTEST: usize = 64;
const LONGEST: usize = 136;
const PAGE: usize = 4096;

/// What an event counts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Source {
    /// Nanoseconds the thread ran: `PERF_COUNT_SW_TASK_CLOCK`, and `CPU_CLOCK` of a thread.
    Clock,
    /// Times the thread gave up its processor: `PERF_COUNT_SW_CONTEXT_SWITCHES`.
    Switches,
    /// Instructions of the program the emulator ran.
    Instructions,
    /// An event that never happens here: page faults, migrations and the like.
    Nothing,
}

/// What is used of `struct perf_event_attr`.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Attr {
    pub(crate) kind: u32,
    pub(crate) config: u64,
    /// The period, or with [`bit::FREQ`] how many samples a second.
    pub(crate) period: u64,
    pub(crate) sample: u64,
    pub(crate) read: u64,
    pub(crate) bits: u64,
    /// Samples, or with [`bit::WATERMARK`] bytes, before whoever waits is woken.
    pub(crate) wakeup: u32,
    pub(crate) clock: i32,
    /// The most calls a chain has, or 0 for what is usual.
    pub(crate) depth: u16,
}

impl Attr {
    /// # Errors
    /// `E2BIG` for a struct shorter than the first version or with something in a field that is
    /// not known, `EINVAL` for what Linux refuses wherever it is.
    pub(crate) fn parse(bytes: &[u8]) -> Result<Self, Errno> {
        if bytes.len() < SHORTEST || bytes.len() > PAGE {
            return Err(Errno::E2BIG);
        }
        if bytes.iter().skip(LONGEST).any(|byte| *byte != 0) {
            return Err(Errno::E2BIG);
        }
        let mut whole = [0; LONGEST];
        let length = bytes.len().min(LONGEST);
        whole[..length].copy_from_slice(&bytes[..length]);
        let short = |at: usize| u32::from_le_bytes(whole[at..at + 4].try_into().expect("four"));
        let long = |at: usize| u64::from_le_bytes(whole[at..at + 8].try_into().expect("eight"));
        let attr = Self {
            kind: short(0),
            config: long(8),
            period: long(16),
            sample: long(24),
            read: long(32),
            bits: long(40),
            wakeup: short(48),
            clock: short(92).cast_signed(),
            depth: u16::from_le_bytes([whole[108], whole[109]]),
        };
        // `__reserved_2` and `__reserved_3`.
        let reserved = whole[110..112].iter().chain(&whole[116..120]);
        if attr.bits & (bit::RESERVED | bit::REFUSED) != 0
            || reserved.copied().any(|byte| byte != 0)
            || attr.read & !format::ALL != 0
            || attr.sample & !sample::KNOWN != 0
        {
            return Err(Errno::EINVAL);
        }
        Ok(attr)
    }

    pub(crate) fn has(&self, bit: u64) -> bool {
        self.bits & bit != 0
    }

    /// Whether it takes samples, which an event with a period does.
    pub(crate) fn samples(&self) -> bool {
        self.period != 0
    }
}

/// What a thread did by some moment: the count of the event's source, and the nanoseconds it ran.
/// There is no count of a thread whose runner does not count.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct Reading {
    pub(crate) count: Option<u64>,
    pub(crate) nanos: u64,
}

/// A thread an event counts.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Counted {
    pub(crate) task: TaskId,
    /// Whether the event is for the processor the thread is on.
    pub(crate) here: bool,
    /// The reading up to which all is added up.
    since: Reading,
    /// What was counted and run since the last sample.
    unsampled: (u64, u64),
}

/// The count, and the nanoseconds the event was enabled and counting.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct Total {
    pub(crate) count: u64,
    pub(crate) enabled: u64,
    pub(crate) running: u64,
}

/// The events that are enabled and read together, the leader first. An event of no group is
/// the leader of its own.
pub(crate) type Group = Rc<RefCell<Vec<Weak<RefCell<Event>>>>>;

#[derive(Debug)]
pub(crate) struct Event {
    pub(crate) queues: Queues,
    pub(crate) id: u64,
    pub(crate) attr: Attr,
    pub(crate) source: Source,
    /// The thread that opened it, for `PR_TASK_PERF_EVENTS_DISABLE`, and its process.
    pub(crate) opener: TaskId,
    pub(crate) owner: Pid,
    /// The processor it is for, if for one.
    pub(crate) cpu: Option<u32>,
    /// It counts whatever runs on its processor.
    pub(crate) everyone: bool,
    pub(crate) group: Group,
    pub(crate) enabled: bool,
    /// It and its leader are enabled.
    active: bool,
    total: Total,
    /// When the time of its processor was last added up.
    looked: u64,
    pub(crate) threads: Vec<Counted>,
    pub(crate) buffer: Option<Rc<RefCell<Buffer>>>,
    /// `PERF_EVENT_IOC_REFRESH`: the samples left until it is disabled.
    pub(crate) left: Option<u32>,
    /// Samples there was no room for.
    pub(crate) lost: u64,
    /// A descriptor is open on it, or a mapping holds it.
    pub(crate) open: bool,
    pub(crate) mapped: bool,
}

impl Event {
    pub(crate) fn new(
        file: FileId,
        attr: Attr,
        source: Source,
        opener: (TaskId, Pid),
        cpu: Option<u32>,
        everyone: bool,
    ) -> Self {
        Self {
            queues: Queues::new(file),
            id: file.0,
            attr,
            source,
            opener: opener.0,
            owner: opener.1,
            cpu,
            everyone,
            group: Group::default(),
            enabled: !attr.has(bit::DISABLED),
            active: false,
            total: Total::default(),
            looked: 0,
            threads: Vec::new(),
            buffer: None,
            left: None,
            lost: 0,
            open: true,
            mapped: false,
        }
    }

    pub(crate) fn is_active(&self) -> bool {
        self.active
    }

    /// Goes on, or stops, counting; what was counted until then must be added up.
    pub(crate) fn set_active(&mut self, active: bool) {
        self.active = active;
    }

    pub(crate) fn counts(&self, task: TaskId) -> bool {
        self.threads
            .iter()
            .any(|thread| thread.task == task && thread.here)
    }

    /// Counts `task` from `now` on.
    pub(crate) fn follow(&mut self, task: TaskId, here: bool, now: Reading) {
        self.threads.push(Counted {
            task,
            here,
            since: now,
            unsampled: (0, 0),
        });
    }

    /// Whether `task` is on the processor the event is for, from now on.
    pub(crate) fn put_here(&mut self, task: TaskId, here: bool) {
        for thread in self.threads.iter_mut().filter(|it| it.task == task) {
            thread.here = here;
        }
    }

    /// Adds up what `task` did until `now`.
    pub(crate) fn bank(&mut self, task: TaskId, now: Reading) {
        let (active, everyone) = (self.active, self.everyone);
        let Some(thread) = self.threads.iter_mut().find(|it| it.task == task) else {
            return;
        };
        let since = thread.since;
        thread.since = Reading {
            count: now.count.or(since.count),
            ..now
        };
        if !active {
            return;
        }
        let ran = now.nanos.saturating_sub(since.nanos);
        if !everyone {
            self.total.enabled += ran;
        }
        // One whose runner has yet to count began at nothing.
        let Some(count) = now.count.filter(|_| thread.here) else {
            return;
        };
        let more = count.saturating_sub(since.count.unwrap_or(0));
        // The clock of a processor goes on with no thread to run.
        if !(everyone && self.source == Source::Clock) {
            self.total.count += more;
        }
        thread.unsampled.0 += more;
        thread.unsampled.1 += ran;
        if !everyone {
            self.total.running += ran;
        }
    }

    /// Adds up the time that went by until `now` on the processor the event is for, if for one.
    pub(crate) fn bank_time(&mut self, now: u64) {
        let nanos = now.saturating_sub(std::mem::replace(&mut self.looked, now));
        if self.active && self.everyone {
            self.total.enabled += nanos;
            self.total.running += nanos;
            if self.source == Source::Clock {
                self.total.count += nanos;
            }
        }
    }

    pub(crate) fn total(&self) -> Total {
        self.total
    }

    /// `PERF_EVENT_IOC_RESET`: the count starts over; the times do not.
    pub(crate) fn reset(&mut self) {
        self.total.count = 0;
    }

    pub(crate) fn forget(&mut self, task: TaskId) -> bool {
        let before = self.threads.len();
        self.threads.retain(|thread| thread.task != task);
        self.threads.len() != before
    }

    /// Every thread it counted ended.
    pub(crate) fn is_over(&self) -> bool {
        self.threads.is_empty() && !self.everyone
    }

    pub(crate) fn takes_samples(&self) -> bool {
        self.attr.samples() && matches!(self.source, Source::Clock | Source::Instructions)
    }

    /// How many calls its samples have.
    pub(crate) fn depth(&self) -> u64 {
        let chains = self.attr.sample & sample::CALLCHAIN != 0;
        let wanted = chains && !self.attr.has(bit::EXCLUDE_CHAIN_USER);
        if wanted {
            u64::from(self.attr.depth)
        } else {
            0
        }
    }

    /// How far apart its samples are, for the runner that takes them.
    pub(crate) fn spacing(&self) -> Spacing {
        let period = self.attr.period;
        if self.attr.has(bit::FREQ) {
            Spacing::Nanos((NANOS / period.max(1)).max(CLOSEST_NANOS))
        } else if self.source == Source::Clock {
            Spacing::Nanos(period.max(CLOSEST_NANOS))
        } else {
            Spacing::Instructions(period.max(CLOSEST_INSTRUCTIONS))
        }
    }

    /// What `task` counted since its last sample when another is due, which begins anew.
    pub(crate) fn take_due(&mut self, task: TaskId) -> Option<u64> {
        let (freq, spacing) = (self.attr.has(bit::FREQ), self.spacing());
        let period = self.attr.period;
        let thread = self.threads.iter_mut().find(|it| it.task == task)?;
        let (count, nanos) = thread.unsampled;
        let due = match spacing {
            // The runner's clock and the kernel's are read a moment apart.
            Spacing::Nanos(nanos_apart) => nanos >= nanos_apart - nanos_apart / 8,
            Spacing::Instructions(apart) => count >= apart,
        };
        if !due || count == 0 {
            return None;
        }
        if self.source == Source::Clock {
            // As a timer of Linux, which is set anew after it was late and makes nothing up: its
            // sample stands for one period. What went by since the last is no measure of where
            // the program was. A busy host may not have run it for hundreds of periods of that.
            thread.unsampled = (0, 0);
            return Some(if freq { NANOS / period.max(1) } else { period });
        }
        if freq {
            thread.unsampled = (0, 0);
            return Some(count);
        }
        // A sample stands for every period that went by since the last.
        let whole = (count / period).max(1) * period;
        thread.unsampled = (count.saturating_sub(whole), 0);
        Some(whole)
    }

    /// A new period begins.
    pub(crate) fn clear_due(&mut self) {
        for thread in &mut self.threads {
            thread.unsampled = (0, 0);
        }
    }

    pub(crate) fn poll(&self) -> u32 {
        let mut ready = 0;
        if self
            .buffer
            .as_ref()
            .is_some_and(|buffer| buffer.borrow().news)
        {
            ready |= epoll::EPOLLIN | epoll::EPOLLRDNORM;
        }
        // A counter with no buffer has nothing to wait for, which Linux says so.
        if self.buffer.is_none() || self.is_over() {
            ready |= epoll::EPOLLHUP;
        }
        ready
    }
}

const NANOS: u64 = 1_000_000_000;
/// The closest samples are taken: Linux's clocks fire no more often, and for the emulator
/// this many instructions are about as long.
const CLOSEST_NANOS: u64 = 10_000;
const CLOSEST_INSTRUCTIONS: u64 = 10_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Spacing {
    Nanos(u64),
    Instructions(u64),
}

/// What the runner of a thread does for the events that count it: how many nanoseconds, and how
/// many instructions, apart it says where the thread is. 0 is never.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct Plan {
    pub(crate) nanos: u64,
    pub(crate) instructions: u64,
    /// The most calls it gives with the place, from the last that was made; 0 for none.
    pub(crate) depth: u64,
}

impl Plan {
    pub(crate) fn with(self, spacing: Spacing) -> Self {
        let least = |old: u64, new: u64| if old == 0 { new } else { old.min(new) };
        match spacing {
            Spacing::Nanos(nanos) => Self {
                nanos: least(self.nanos, nanos),
                ..self
            },
            Spacing::Instructions(instructions) => Self {
                instructions: least(self.instructions, instructions),
                ..self
            },
        }
    }
}

/// The records a program reads in memory it mapped. The memory is its runner's: records wait
/// here until the runner takes them there.
#[derive(Debug)]
pub(crate) struct Buffer {
    /// The process that mapped it, at this address, with room for `size` bytes of records.
    pub(crate) owner: Pid,
    pub(crate) addr: u64,
    pub(crate) size: u64,
    waiting: VecDeque<Vec<u8>>,
    /// Bytes of `waiting`, and how many were ever put in the memory.
    held: u64,
    pub(crate) head: u64,
    /// Records lost since the last that was kept, and the event the first was for.
    lost: u64,
    lost_id: u64,
    /// Samples and bytes since whoever waits was woken.
    samples: u32,
    bytes: u64,
    /// `PERF_EVENT_IOC_PAUSE_OUTPUT`.
    pub(crate) paused: bool,
    /// Whoever waits is to be woken, until all is read.
    pub(crate) news: bool,
    /// The runner is to have a look: there is something for it to take, or to say.
    pub(crate) look: bool,
}

impl Buffer {
    pub(crate) fn new(owner: Pid, addr: u64, size: u64) -> Self {
        Self {
            owner,
            addr,
            size,
            waiting: VecDeque::new(),
            held: 0,
            head: 0,
            lost: 0,
            lost_id: 0,
            samples: 0,
            bytes: 0,
            paused: false,
            news: false,
            look: true,
        }
    }

    /// Keeps `record` for the program; whether there was room.
    fn push(&mut self, record: Vec<u8>) -> bool {
        let length = record.len() as u64;
        if self.paused || self.held + length > self.size {
            return false;
        }
        self.held += length;
        self.bytes += length;
        self.waiting.push_back(record);
        self.look = true;
        true
    }

    /// Puts a record in, and before it how many were lost. Whether it was kept, and whether
    /// whoever waits is to be woken.
    pub(crate) fn put(&mut self, record: Vec<u8>, id: u64, attr: &Attr) -> (bool, bool) {
        let sampled = record.starts_with(&record::SAMPLE.to_le_bytes());
        if self.lost > 0 {
            let mut told = Record::new(record::LOST, 0);
            told.long(self.lost_id).long(self.lost);
            if self.push(told.finish()) {
                self.lost = 0;
            }
        }
        if self.lost > 0 || !self.push(record) {
            if self.lost == 0 {
                self.lost_id = id;
            }
            self.lost += 1;
            // The program may have read some since the runner last looked.
            self.look = !self.paused;
            return (false, false);
        }
        self.samples += u32::from(sampled);
        let wakeup = attr.wakeup;
        let wake = if attr.has(bit::WATERMARK) && wakeup > 0 {
            self.bytes >= u64::from(wakeup)
        } else if !attr.has(bit::WATERMARK) && wakeup > 0 && self.samples >= wakeup {
            true
        } else {
            self.bytes >= self.size / 2
        };
        if wake {
            (self.samples, self.bytes, self.news) = (0, 0, true);
        }
        (true, wake)
    }

    /// Whole records for the memory, whose reader is at `tail`, as `out` has room for.
    pub(crate) fn take(&mut self, tail: u64, out: &mut [u8]) -> usize {
        let unread = self.head.saturating_sub(tail).min(self.size);
        let room = usize::try_from(self.size - unread).unwrap_or(usize::MAX);
        let mut written = 0;
        while let Some(record) = self.waiting.front() {
            let end = written + record.len();
            if end > room || end > out.len() {
                break;
            }
            out[written..end].copy_from_slice(record);
            written = end;
            self.waiting.pop_front();
        }
        self.held -= written as u64;
        self.head += written as u64;
        // With no room in the memory there is no more to do until the program read some of it,
        // which is looked at when it asks or something new comes.
        let blocked = self
            .waiting
            .front()
            .is_none_or(|next| written + next.len() > room);
        self.look = !blocked;
        if unread == 0 && written == 0 && self.waiting.is_empty() {
            self.news = false;
        }
        written
    }
}

/// A record as it is put together.
pub(crate) struct Record(Vec<u8>);

impl Record {
    pub(crate) fn new(kind: u32, misc: u16) -> Self {
        let mut bytes = Vec::with_capacity(64);
        bytes.extend(kind.to_le_bytes());
        bytes.extend(misc.to_le_bytes());
        bytes.extend([0; 2]);
        Self(bytes)
    }

    pub(crate) fn short(&mut self, value: u32) -> &mut Self {
        self.0.extend(value.to_le_bytes());
        self
    }

    pub(crate) fn long(&mut self, value: u64) -> &mut Self {
        self.0.extend(value.to_le_bytes());
        self
    }

    /// A string with its zero byte, and more until the next is a multiple of eight.
    pub(crate) fn text(&mut self, text: &[u8]) -> &mut Self {
        self.0.extend(text);
        self.0.push(0);
        self.0.resize(self.0.len().next_multiple_of(8), 0);
        self
    }

    pub(crate) fn finish(mut self) -> Vec<u8> {
        let length =
            u16::try_from(self.0.len()).expect("a record is shorter than a path and a page");
        self.0[6..8].copy_from_slice(&length.to_le_bytes());
        self.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(bits: u64, period: u64) -> Event {
        let mut attr = [0; SHORTEST];
        attr[0] = 1;
        attr[16..24].copy_from_slice(&period.to_le_bytes());
        attr[40..48].copy_from_slice(&bits.to_le_bytes());
        let attr = Attr::parse(&attr).expect("an attribute");
        let opener = (TaskId::from_raw(2), Pid::from_raw(2));
        Event::new(FileId(1), attr, Source::Clock, opener, None, false)
    }

    fn at(nanos: u64) -> Reading {
        Reading {
            count: Some(nanos),
            nanos,
        }
    }

    #[test]
    fn an_event_counts_its_threads_while_active() {
        let (a, b) = (TaskId::from_raw(2), TaskId::from_raw(3));
        let mut event = event(0, 0);
        event.follow(a, true, at(100));
        event.bank(a, at(150));
        assert_eq!(event.total(), Total::default());
        event.set_active(true);
        event.follow(b, true, at(0));
        event.bank(a, at(180));
        event.bank(b, at(5));
        assert_eq!(event.total().count, 35);
        event.reset();
        event.bank(a, at(190));
        let total = event.total();
        assert_eq!((total.count, total.enabled, total.running), (10, 45, 45));
        // A thread on another processor is enabled there and not counted.
        let other = TaskId::from_raw(4);
        event.follow(other, false, at(0));
        event.bank(other, at(7));
        let total = event.total();
        assert_eq!((total.count, total.enabled, total.running), (10, 52, 45));
        assert!(event.forget(a) && event.forget(b) && event.forget(other));
        assert!(event.is_over());
    }

    #[test]
    fn a_sample_of_a_clock_stands_for_one_period() {
        let task = TaskId::from_raw(2);
        let mut event = event(0, 50_000);
        event.follow(task, true, at(0));
        event.set_active(true);
        event.bank(task, at(30_000));
        assert_eq!(event.take_due(task), None);
        event.bank(task, at(120_000));
        assert_eq!(event.take_due(task), Some(50_000), "the late one too");
        event.bank(task, at(150_000));
        assert_eq!(
            event.take_due(task),
            None,
            "a sample is a period after the last"
        );
        // Asked for so many a second, as `perf record -F` does, it is as long as that says.
        let mut event = self::event(bit::FREQ, 1000);
        event.follow(task, true, at(0));
        event.set_active(true);
        event.bank(task, at(200_000_000));
        assert_eq!(event.take_due(task), Some(1_000_000));
    }

    #[test]
    fn a_buffer_says_what_it_had_no_room_for() {
        let attr = event(0, 1).attr;
        let sample = || {
            let mut record = Record::new(record::SAMPLE, record::MISC_USER);
            record.long(7);
            record.finish()
        };
        let mut buffer = Buffer::new(Pid::from_raw(2), 4096, 40);
        assert_eq!(buffer.put(sample(), 1, &attr), (true, false));
        // Half of it is taken: whoever waits is woken.
        assert_eq!(buffer.put(sample(), 1, &attr), (true, true));
        assert_eq!(buffer.put(sample(), 1, &attr), (false, false));
        let mut out = [0; 64];
        assert_eq!(buffer.take(0, &mut out), 32);
        assert!(buffer.news && !buffer.look);
        // There is room here again, but of the memory only 8 bytes are left.
        assert!(buffer.put(sample(), 1, &attr).0 && buffer.look);
        assert_eq!(buffer.take(0, &mut out), 0);
        assert!(!buffer.look, "until the program reads some");
        assert_eq!(buffer.take(32, &mut out), 40);
        assert_eq!(out[0], 2, "PERF_RECORD_LOST");
        assert_eq!(out[16], 1, "one was");
        buffer.take(72, &mut out);
        assert!(!buffer.news);
    }

    #[test]
    fn an_attribute_with_something_unknown_is_refused() {
        let mut attr = [0; 200];
        assert!(Attr::parse(&attr).is_ok());
        attr[150] = 1;
        assert_eq!(Attr::parse(&attr).err(), Some(Errno::E2BIG));
        assert_eq!(Attr::parse(&attr[..60]).err(), Some(Errno::E2BIG));
        let mut attr = [0; SHORTEST];
        attr[47] = 1;
        assert_eq!(Attr::parse(&attr).err(), Some(Errno::EINVAL));
    }
}
