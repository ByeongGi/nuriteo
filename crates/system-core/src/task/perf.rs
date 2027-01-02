//! What happens to the events of `perf_event_open` as threads come, run and go: counts are
//! added up, samples and the records about a program put in the buffers, and runners told what
//! they are to say. All of it costs nothing while no program has an event.

use std::cell::RefCell;
use std::rc::Rc;

use super::control::{News, Sys};
use super::{ImageKind, Pid, TaskId};
use crate::abi::Timespec;
use crate::file::OpenFile;
use crate::file::perf::{
    Attr, Buffer, Event, Plan, Reading, Record, Source, bit, format, record, sample,
};
use crate::vfs::DevNumber;
use crate::wait::WaitKey;

pub(crate) type EventRef = Rc<RefCell<Event>>;

/// The events there are.
#[derive(Debug, Default)]
pub(crate) struct Events(Vec<EventRef>);

impl Events {
    pub(crate) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub(crate) fn add(&mut self, event: EventRef) {
        self.0.push(event);
    }

    /// Those `is` picks, apart from the table so that they can be worked on.
    pub(crate) fn pick(&self, is: impl Fn(&Event) -> bool) -> Vec<EventRef> {
        let picked = self.0.iter().filter(|event| is(&event.borrow()));
        picked.cloned().collect()
    }

    fn remove(&mut self, event: &EventRef) {
        self.0.retain(|other| !Rc::ptr_eq(other, event));
    }

    /// What the runner of `task` is to do for them.
    pub(crate) fn plan(&self, task: TaskId) -> Plan {
        self.0
            .iter()
            .map(|event| event.borrow())
            .filter(|event| event.is_active() && event.takes_samples() && event.counts(task))
            .fold(Plan::default(), |plan, event| Plan {
                depth: plan.depth.max(event.depth()),
                ..plan.with(event.spacing())
            })
    }

    /// The buffers process `pid` mapped, by address.
    pub(crate) fn buffers(&self, pid: Pid) -> Vec<Rc<RefCell<Buffer>>> {
        let mut found: Vec<Rc<RefCell<Buffer>>> = Vec::new();
        for event in &self.0 {
            if let Some(buffer) = &event.borrow().buffer
                && buffer.borrow().owner == pid
                && !found.iter().any(|other| Rc::ptr_eq(other, buffer))
            {
                found.push(Rc::clone(buffer));
            }
        }
        found.sort_by_key(|buffer| buffer.borrow().addr);
        found
    }

    fn is_looked_for(&self, pid: Pid) -> bool {
        self.0.iter().any(|event| {
            let event = event.borrow();
            let buffer = event.buffer.as_ref().map(|buffer| buffer.borrow());
            buffer.is_some_and(|buffer| buffer.look && buffer.owner == pid)
        })
    }
}

pub(crate) fn nanos(time: Timespec) -> u64 {
    u64::try_from(time.tv_sec).unwrap_or(0) * 1_000_000_000
        + u64::try_from(time.tv_nsec).unwrap_or(0)
}

const PROT_READ: u32 = 1;
const PROT_EXEC: u32 = 4;
/// The longest path a runner gives.
const PATH_MOST: usize = 4096;

/// What a record says of a mapping.
struct Mapped {
    addr: u64,
    length: u64,
    offset: u64,
    prot: u32,
    shared: bool,
    device: DevNumber,
    ino: u64,
}

/// The processes and threads a record names.
struct Names {
    pid: u32,
    tid: u32,
}

impl Sys<'_> {
    /// Whether the kernel has something for the runner of `task` to do for an event.
    pub(crate) fn owes_perf(&self, pid: Pid, task: TaskId) -> bool {
        let events = &self.tasks.perf;
        let Some(entry) = self.tasks.task(task) else {
            return false;
        };
        entry.perf_maps
            || entry.perf_plan != events.plan(task)
            || !events.is_empty() && events.is_looked_for(pid)
    }

    /// What `event` counts of `task` by now.
    fn perf_reading(&self, event: &Event, task: TaskId) -> Option<Reading> {
        let entry = self.tasks.task(task)?;
        let cpu = &entry.cpu;
        let nanos = nanos(cpu.used(self.host.monotonic()).total);
        let count = match event.source {
            Source::Clock => Some(nanos),
            // Linux switches in the kernel, and counts nothing for who leaves the kernel out.
            Source::Switches if event.attr.has(bit::EXCLUDE_KERNEL) => Some(0),
            Source::Switches => Some(cpu.parks),
            // All the emulator runs is the program's.
            Source::Instructions if event.attr.has(bit::EXCLUDE_USER) => Some(0),
            Source::Instructions => {
                let counts = self.tasks.get(entry.pid)?.image.kind == ImageKind::Elf;
                counts.then(|| cpu.instructions + self.host.instructions(task))
            }
            Source::Nothing => Some(0),
        };
        Some(Reading { count, nanos })
    }

    /// Adds up what `event` counted by now.
    pub(crate) fn perf_bank(&self, event: &EventRef) {
        let tasks: Vec<TaskId> = event.borrow().threads.iter().map(|it| it.task).collect();
        for task in tasks {
            let now = self.perf_reading(&event.borrow(), task);
            if let Some(now) = now {
                event.borrow_mut().bank(task, now);
            }
        }
        let now = nanos(self.host.monotonic());
        event.borrow_mut().bank_time(now);
    }

    /// The events of the group of `event`, the leader first.
    pub(crate) fn perf_group(event: &EventRef) -> Vec<EventRef> {
        let group = Rc::clone(&event.borrow().group);
        let members = group.borrow();
        members.iter().filter_map(std::rc::Weak::upgrade).collect()
    }

    /// Changes something of the events of a group, which then count or do not.
    pub(crate) fn perf_change(&mut self, group: &[EventRef], change: impl FnOnce()) {
        for event in group {
            self.perf_bank(event);
        }
        change();
        let leads = group.first().is_some_and(|leader| leader.borrow().enabled);
        for event in group {
            let active = leads && event.borrow().enabled;
            event.borrow_mut().set_active(active);
        }
        self.perf_tell(group);
    }

    /// Tells the runners of the threads the events count what is changed for them.
    fn perf_tell(&mut self, events: &[EventRef]) {
        let mut pids: Vec<Pid> = events
            .iter()
            .filter(|event| event.borrow().takes_samples())
            .flat_map(|event| event.borrow().threads.clone())
            .filter_map(|thread| self.tasks.pid_of(thread.task))
            .collect();
        pids.sort_unstable();
        pids.dedup();
        for pid in pids {
            self.settle(pid);
        }
    }

    /// Whether the events of processor `cpu` are for `task`.
    fn is_on(&self, cpu: Option<u32>, task: TaskId) -> bool {
        let Some(cpu) = cpu else {
            return true;
        };
        let task = self.tasks.task(task);
        task.is_some_and(|task| task.sched.cpu() == cpu)
    }

    /// `event` counts `task` from now on.
    pub(crate) fn perf_follow(&mut self, event: &EventRef, task: TaskId) {
        let here = self.is_on(event.borrow().cpu, task);
        let now = self.perf_reading(&event.borrow(), task);
        if let Some(now) = now {
            event.borrow_mut().follow(task, here, now);
        }
    }

    /// The last descriptor of `event` closed, or what it had mapped went.
    pub(crate) fn perf_closed(&mut self, event: &EventRef) {
        {
            let event = event.borrow();
            if event.open || event.mapped {
                return;
            }
        }
        let group = Self::perf_group(event);
        // Without their leader the others of a group are each for themselves.
        if group
            .first()
            .is_some_and(|leader| Rc::ptr_eq(leader, event))
        {
            for other in &group[1..] {
                self.perf_bank(other);
                let mut other_mut = other.borrow_mut();
                other_mut.group = Rc::new(RefCell::new(vec![Rc::downgrade(other)]));
                let enabled = other_mut.enabled;
                other_mut.set_active(enabled);
            }
        } else {
            let members = Rc::clone(&event.borrow().group);
            members
                .borrow_mut()
                .retain(|other| other.upgrade().is_some_and(|it| !Rc::ptr_eq(&it, event)));
        }
        event.borrow_mut().buffer = None;
        self.tasks.perf.remove(event);
        self.perf_tell(&group);
        self.perf_tell(std::slice::from_ref(event));
    }

    /// The memory process `pid` had for records from `start` to `end` is gone.
    pub(crate) fn perf_unmapped(&mut self, pid: Pid, start: u64, end: u64) {
        if self.tasks.perf.is_empty() {
            return;
        }
        let gone = self.tasks.perf.pick(|event| {
            event.buffer.as_ref().is_some_and(|buffer| {
                let buffer = buffer.borrow();
                buffer.owner == pid && (start..end).contains(&buffer.addr)
            })
        });
        for event in gone {
            event.borrow_mut().buffer = None;
            event.borrow_mut().mapped = false;
            self.perf_closed(&event);
        }
    }

    /// The thread `parent` made `made`, which is of another process when `forks`.
    pub(crate) fn perf_cloned(&mut self, parent: TaskId, made: TaskId) {
        if self.tasks.perf.is_empty() {
            return;
        }
        let forks = self.tasks.pid_of(parent) != self.tasks.pid_of(made);
        self.perf_born(record::FORK, made, parent);
        let inherited = self.tasks.perf.pick(|event| {
            let of_parent = event.threads.iter().any(|thread| thread.task == parent);
            let inherits =
                event.attr.has(bit::INHERIT) && !(forks && event.attr.has(bit::INHERIT_THREAD));
            event.everyone || of_parent && inherits
        });
        for event in &inherited {
            self.perf_follow(event, made);
        }
        self.perf_tell(&inherited);
    }

    /// The record of a thread that began or ends.
    fn perf_born(&mut self, kind: u32, task: TaskId, parent: TaskId) {
        const ASKED: u64 = bit::TASK | bit::COMM | bit::MMAP | bit::MMAP2 | bit::MMAP_DATA;
        // The news of a new thread is its maker's.
        let about = if kind == record::FORK { parent } else { task };
        for event in self.perf_told(ASKED, about) {
            let (child, maker) = (self.names(&event, task), self.names(&event, parent));
            let time = self.perf_time(&event.borrow().attr);
            let mut made = Record::new(kind, 0);
            made.short(child.pid).short(maker.pid);
            made.short(child.tid).short(maker.tid).long(time);
            self.perf_say(&event, about, made);
        }
    }

    /// `task` ends: what it did stays in the counts.
    pub(crate) fn perf_ended(&mut self, task: TaskId) {
        if self.tasks.perf.is_empty() {
            return;
        }
        let pid = self.tasks.pid_of(task);
        let parent = pid
            .and_then(|pid| self.tasks.get(pid))
            .map_or(Pid::NONE, |process| process.parent);
        self.perf_born(record::EXIT, task, TaskId::main(parent));
        let counted = self
            .tasks
            .perf
            .pick(|event| event.threads.iter().any(|thread| thread.task == task));
        for event in counted {
            self.perf_bank(&event);
            let mut of = event.borrow_mut();
            of.forget(task);
            let mut woken = Vec::new();
            if of.is_over() {
                of.queues.wake_readers(&mut woken);
            }
            drop(of);
            for key in woken {
                self.waits.fire(key);
            }
        }
    }

    /// The thread `caller` is about to be all there is of its process, as `main`: what counted
    /// it goes on, and what counted the one that was `main` is over.
    pub(crate) fn perf_leads(&mut self, caller: TaskId, main: TaskId) {
        if caller == main || self.tasks.perf.is_empty() {
            return;
        }
        self.perf_ended(main);
        let moved = self
            .tasks
            .perf
            .pick(|event| event.threads.iter().any(|thread| thread.task == caller));
        for event in moved {
            self.perf_bank(&event);
            event.borrow_mut().forget(caller);
            self.perf_follow(&event, main);
        }
    }

    /// `task` may run on other processors than before.
    pub(crate) fn perf_moved(&mut self, task: TaskId) {
        let counted = self.tasks.perf.pick(|event| {
            event.cpu.is_some() && event.threads.iter().any(|thread| thread.task == task)
        });
        for event in &counted {
            self.perf_bank(event);
            let here = self.is_on(event.borrow().cpu, task);
            event.borrow_mut().put_here(task, here);
        }
        self.perf_tell(&counted);
    }

    /// The process of `main` became another program.
    pub(crate) fn perf_execed(&mut self, main: TaskId) {
        if self.tasks.perf.is_empty() {
            return;
        }
        let counted = self
            .tasks
            .perf
            .pick(|event| event.threads.iter().any(|thread| thread.task == main));
        for event in counted {
            if event.borrow().attr.has(bit::REMOVE_ON_EXEC) {
                self.perf_bank(&event);
                event.borrow_mut().forget(main);
            } else if event.borrow().attr.has(bit::ENABLE_ON_EXEC) {
                let group = Self::perf_group(&event);
                self.perf_change(&group, || {
                    let mut event = event.borrow_mut();
                    event.enabled = true;
                    event.attr.bits &= !bit::ENABLE_ON_EXEC;
                });
            }
        }
        self.perf_named(main, true);
        const MAPS: u64 = bit::MMAP | bit::MMAP2 | bit::MMAP_DATA;
        let maps = !self.perf_told(MAPS, main).is_empty();
        if let Some(entry) = self.tasks.task_mut(main) {
            entry.perf_maps = maps;
        }
    }

    /// `task` has another name, by `execve` when `execs`.
    pub(crate) fn perf_named(&mut self, task: TaskId, execs: bool) {
        if self.tasks.perf.is_empty() {
            return;
        }
        for event in self.perf_told(bit::COMM, task) {
            let names = self.names(&event, task);
            let misc = if execs && event.borrow().attr.has(bit::COMM_EXEC) {
                record::MISC_COMM_EXEC
            } else {
                0
            };
            let mut named = Record::new(record::COMM, misc);
            named.short(names.pid).short(names.tid);
            named.text(&self.tasks.comm_of(task));
            self.perf_say(&event, task, named);
        }
    }

    /// The program of `task` mapped `file` from `offset` at `addr`, to run it when `runs`.
    pub(crate) fn perf_mapped(
        &mut self,
        task: TaskId,
        (addr, length, offset): (u64, u64, u64),
        file: &OpenFile,
        (runs, shared): (bool, bool),
    ) {
        if self.tasks.perf.is_empty() {
            return;
        }
        let asked = if runs {
            bit::MMAP | bit::MMAP2
        } else {
            bit::MMAP_DATA
        };
        let told = self.perf_told(asked, task);
        let Some(pid) = self.tasks.pid_of(task).filter(|_| !told.is_empty()) else {
            return;
        };
        let node = file.kind.vnode();
        let process = self.tasks.get(pid).expect("a process of its thread");
        let apart = self.tasks.task(task).and_then(|it| it.apart.as_ref());
        let walker = crate::vfs::Walker {
            vfs: self.vfs,
            tasks: self.tasks,
            pid,
            task,
            cred: process.cred.clone(),
            root: apart.map_or_else(|| process.root(), |apart| apart.place.root.get()),
            scope: crate::vfs::Scope::default(),
        };
        let path = walker.shown_path(node);
        let attr = walker.attr(node);
        let of = Mapped {
            addr,
            length,
            offset,
            prot: PROT_READ | if runs { PROT_EXEC } else { 0 },
            shared,
            device: self.vfs.mount_entry(attr.mount).dev,
            ino: attr.ino,
        };
        for event in told {
            self.perf_say_mapped(&event, task, &of, &path);
        }
    }

    /// The runner of `task` mapped a part of the file `path` for the program to begin with.
    pub(crate) fn perf_loaded(
        &mut self,
        task: TaskId,
        [addr, length, offset]: [u64; 3],
        prot: u32,
        path: &[u8],
    ) {
        let asked = if prot & PROT_EXEC != 0 {
            bit::MMAP | bit::MMAP2
        } else {
            bit::MMAP_DATA
        };
        let of = Mapped {
            addr,
            length,
            offset,
            prot,
            shared: false,
            device: DevNumber::NONE,
            ino: 0,
        };
        let path = &path[..path.len().min(PATH_MOST)];
        for event in self.perf_told(asked, task) {
            self.perf_say_mapped(&event, task, &of, path);
        }
    }

    fn perf_say_mapped(&mut self, event: &EventRef, task: TaskId, of: &Mapped, path: &[u8]) {
        let names = self.names(event, task);
        let full = event.borrow().attr.has(bit::MMAP2);
        let kind = if full { record::MMAP2 } else { record::MMAP };
        let data = if of.prot & PROT_EXEC == 0 {
            record::MISC_MMAP_DATA
        } else {
            0
        };
        let mut mapped = Record::new(kind, record::MISC_USER | data);
        mapped.short(names.pid).short(names.tid);
        mapped.long(of.addr).long(of.length).long(of.offset);
        if full {
            mapped.short(of.device.major).short(of.device.minor);
            mapped.long(of.ino).long(0);
            // MAP_SHARED and MAP_PRIVATE.
            mapped.short(of.prot).short(if of.shared { 1 } else { 2 });
        }
        mapped.text(path);
        self.perf_say(event, task, mapped);
    }

    /// The events that asked for any of the records `asked` and count `task` now.
    fn perf_told(&self, asked: u64, task: TaskId) -> Vec<EventRef> {
        self.tasks.perf.pick(|event| {
            event.attr.has(asked)
                && event.is_active()
                && event.buffer.is_some()
                && event.counts(task)
        })
    }

    /// `task` and its process, as whoever opened `event` knows them.
    fn names(&self, event: &EventRef, task: TaskId) -> Names {
        let ns = self
            .tasks
            .get(event.borrow().owner)
            .map(|process| Rc::clone(&process.pid_ns));
        let number = |id: u32| match &ns {
            Some(ns) if !ns.is_boot() => ns.number(id),
            _ => id,
        };
        let pid = self.tasks.pid_of(task).map_or(task.as_u32(), Pid::as_u32);
        Names {
            pid: number(pid),
            tid: number(task.as_u32()),
        }
    }

    /// The time of a record, by the clock the event asked for.
    fn perf_time(&self, attr: &Attr) -> u64 {
        const CLOCK_REALTIME: i32 = 0;
        const CLOCK_TAI: i32 = 11;
        let wall = attr.has(bit::USE_CLOCKID) && [CLOCK_REALTIME, CLOCK_TAI].contains(&attr.clock);
        nanos(if wall {
            self.vfs.clock.at(self.host.now())
        } else {
            self.host.monotonic()
        })
    }

    /// Puts a record that is no sample in the buffer of `event`, with who and when behind it
    /// when it asked for that (`sample_id_all`).
    fn perf_say(&mut self, event: &EventRef, task: TaskId, mut said: Record) {
        let (attr, id) = (event.borrow().attr, event.borrow().id);
        if attr.has(bit::SAMPLE_ID_ALL) {
            let names = self.names(event, task);
            let asked = |what: u64| attr.sample & what != 0;
            if asked(sample::TID) {
                said.short(names.pid).short(names.tid);
            }
            if asked(sample::TIME) {
                said.long(self.perf_time(&attr));
            }
            if asked(sample::ID) {
                said.long(id);
            }
            if asked(sample::STREAM_ID) {
                said.long(id);
            }
            if asked(sample::CPU) {
                said.short(self.perf_cpu(task)).short(0);
            }
            if asked(sample::IDENTIFIER) {
                said.long(id);
            }
        }
        self.perf_put(event, said.finish());
    }

    fn perf_cpu(&self, task: TaskId) -> u32 {
        let task = self.tasks.task(task);
        task.map_or(0, |task| task.sched.cpu())
    }

    /// Puts a record in the buffer of `event`.
    fn perf_put(&mut self, event: &EventRef, bytes: Vec<u8>) {
        let Some(buffer) = event.borrow().buffer.clone() else {
            return;
        };
        let (attr, id) = (event.borrow().attr, event.borrow().id);
        let looked = buffer.borrow().look;
        let (kept, wake) = buffer.borrow_mut().put(bytes, id, &attr);
        event.borrow_mut().lost += u64::from(!kept);
        if wake {
            let sharing = self.tasks.perf.pick(|event| {
                let of = event.buffer.as_ref();
                of.is_some_and(|other| Rc::ptr_eq(other, &buffer))
            });
            let mut woken: Vec<WaitKey> = Vec::new();
            for event in sharing {
                event.borrow_mut().queues.wake_readers(&mut woken);
            }
            for key in woken {
                self.waits.fire(key);
            }
        }
        let owner = buffer.borrow().owner;
        if !looked && buffer.borrow().look {
            self.settle(owner);
        }
    }

    /// The runner of `task` says that its program is at `place`, and where `calls` return to,
    /// the last first: a sample for each event that has one due.
    pub(crate) fn perf_sample(&mut self, task: TaskId, place: u64, calls: &[u8]) {
        let taking = self
            .tasks
            .perf
            .pick(|event| event.is_active() && event.takes_samples() && event.counts(task));
        for event in taking {
            let now = self.perf_reading(&event.borrow(), task);
            if let Some(now) = now {
                event.borrow_mut().bank(task, now);
            }
            let Some(period) = event.borrow_mut().take_due(task) else {
                continue;
            };
            // Where the program is, is the program's.
            if event.borrow().attr.has(bit::EXCLUDE_USER) {
                continue;
            }
            let bytes = self.sampled(&event, task, (place, calls), period);
            self.perf_put(&event, bytes);
            let last = {
                let mut event = event.borrow_mut();
                event.left = event.left.map(|left| left.saturating_sub(1));
                event.left.take_if(|left| *left == 0).is_some()
            };
            if last {
                let group = Self::perf_group(&event);
                self.perf_change(&group, || event.borrow_mut().enabled = false);
            }
            // Whoever asked for a signal gets one for each, whatever the buffer holds.
            let id = event.borrow().queues.id;
            self.tell_owners(id, if last { News::End } else { News::Input });
        }
    }

    fn sampled(
        &self,
        event: &EventRef,
        task: TaskId,
        (place, calls): (u64, &[u8]),
        period: u64,
    ) -> Vec<u8> {
        let (attr, id) = (event.borrow().attr, event.borrow().id);
        let names = self.names(event, task);
        let asked = |what: u64| attr.sample & what != 0;
        let mut taken = Record::new(record::SAMPLE, record::MISC_USER);
        if asked(sample::IDENTIFIER) {
            taken.long(id);
        }
        if asked(sample::IP) {
            taken.long(place);
        }
        if asked(sample::TID) {
            taken.short(names.pid).short(names.tid);
        }
        if asked(sample::TIME) {
            taken.long(self.perf_time(&attr));
        }
        if asked(sample::ADDR) {
            taken.long(0);
        }
        if asked(sample::ID) {
            taken.long(id);
        }
        if asked(sample::STREAM_ID) {
            taken.long(id);
        }
        if asked(sample::CPU) {
            taken.short(self.perf_cpu(task)).short(0);
        }
        if asked(sample::PERIOD) {
            taken.long(period);
        }
        if asked(sample::READ) {
            for word in self.perf_words(event) {
                taken.long(word);
            }
        }
        if asked(sample::CALLCHAIN) {
            // The place is the first of the chain, and counts.
            let depth = usize::try_from(event.borrow().depth()).unwrap_or(0);
            let calls = calls.chunks_exact(8).take(depth.saturating_sub(1));
            if depth == 0 {
                taken.long(0);
            } else {
                taken.long(calls.len() as u64 + 2);
                taken.long(sample::CONTEXT_USER).long(place);
            }
            for call in calls.filter(|_| depth != 0) {
                taken.long(u64::from_le_bytes(call.try_into().expect("eight bytes")));
            }
        }
        taken.finish()
    }

    /// What `read` gives of `event`, as its read format says.
    pub(crate) fn perf_words(&self, event: &EventRef) -> Vec<u64> {
        let asked = event.borrow().attr.read;
        let has = |what: u64| asked & what != 0;
        let shown = |event: &EventRef| {
            self.perf_bank(event);
            let event = event.borrow();
            let mut words = vec![event.total().count];
            if has(format::ID) {
                words.push(event.id);
            }
            if has(format::LOST) {
                words.push(event.lost);
            }
            words
        };
        let mut words = shown(event);
        let total = event.borrow().total();
        let times = [
            (format::TOTAL_TIME_ENABLED, total.enabled),
            (format::TOTAL_TIME_RUNNING, total.running),
        ];
        let times = times.iter().filter(|(asked, _)| has(*asked));
        let times: Vec<u64> = times.map(|(_, time)| *time).collect();
        if !has(format::GROUP) {
            words.splice(1..1, times);
            return words;
        }
        let members = Self::perf_group(event);
        // A member of a group that is not its leader shows the group all the same.
        let mut all = vec![members.len() as u64];
        all.extend(times);
        all.extend(members.iter().flat_map(shown));
        all
    }
}
