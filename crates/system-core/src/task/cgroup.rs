//! Control groups, version 2: a tree of groups, each process in one.
//!
//! The tree is what `/sys/fs/cgroup` shows; `mkdir` there makes a group and a pid written to
//! its `cgroup.procs` moves a process. The files of a controller are in a group whose parent
//! turned the controller on for it.
//!
//! - `pids.max` is kept when a process or a thread starts.
//! - `memory.max` is kept by ending a process of a group that is over it ([`super::oom`]). What
//!   a group uses is what the runners of its processes say is in use, and not what its files
//!   take or the kernel keeps for it.
//! - `memory.high` slows down who takes more in a group that is over it, by holding the
//!   process for a while ([`super::oom`]).
//! - `cpu.max` is kept by holding the group, as a frozen one is, for the rest of a period in
//!   which it used its time up. What it used past that, until its threads noticed, comes off
//!   the periods that follow ([`Bandwidth`]).
//! - `cpu.weight` is stored: the threads run where the host puts them, and nothing here says
//!   which goes first.

use std::collections::BTreeMap;
use std::rc::{Rc, Weak};

use super::cpu::CpuTime;
use super::device::{ALLOW_MULTI, ALLOW_OVERRIDE, About, Attached, Program};
use crate::abi::{Errno, Timespec};
use crate::time::{add, remaining};

/// The group every process starts in.
pub(crate) const ROOT: u32 = 0;

/// The controllers there are, with their bits in [`Group::subtree`].
pub(crate) const CONTROLLERS: [(&str, u8); 3] = [("cpu", 1), ("memory", 2), ("pids", 4)];

/// The controllers that may share out among processes and groups side by side; `memory` does not.
const THREADED: u8 = 1 | 4;

/// What `cpu.max` has for a period when none was given.
const PERIOD_USEC: u64 = 100_000;

/// Who has a file or the directory of a group, and who may use it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Owner {
    pub(crate) uid: u32,
    pub(crate) gid: u32,
    pub(crate) perm: u32,
}

/// How often something happened in a group, and in it and those below it.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Counts {
    /// It was over `memory.high`.
    pub(crate) high: u64,
    /// It was over `memory.max`.
    pub(crate) max: u64,
    /// So that something had to end.
    pub(crate) oom: u64,
    /// The processes that did.
    pub(crate) oom_kill: u64,
    /// The times all of a group did.
    pub(crate) oom_group_kill: u64,
    /// `pids.max` refused a task.
    pub(crate) pids: u64,
}

/// What a group has used of its time in the period that runs, in nanoseconds.
///
/// A program is held between two of its instructions, some time after it used the last of what
/// it had. So the time left may be below zero, and what is missing comes off what the next
/// periods give: over many of them a group gets what `cpu.max` says.
#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct Bandwidth {
    /// When the period ends; `None` until the group has a limit.
    ends: Option<Timespec>,
    left: i128,
    /// What the group had used when `left` was last worked out.
    seen: i128,
    /// Since when it is held.
    since: Option<Timespec>,
    pub(crate) periods: u64,
    pub(crate) throttled: u64,
    held: i128,
}

pub(crate) const NANOS: i128 = 1_000_000_000;

pub(crate) fn nanos(time: Timespec) -> i128 {
    i128::from(time.tv_sec) * NANOS + i128::from(time.tv_nsec)
}

/// As a [`Timespec`]; never below zero.
pub(crate) fn from_nanos(nanos: i128) -> Timespec {
    let nanos = nanos.max(0);
    Timespec {
        tv_sec: i64::try_from(nanos / NANOS).unwrap_or(i64::MAX),
        tv_nsec: i64::try_from(nanos % NANOS).expect("less than a second"),
    }
}

impl Bandwidth {
    pub(crate) fn is_held(&self) -> bool {
        self.since.is_some()
    }

    /// The time it was held so far, in microseconds.
    pub(crate) fn held_usec(&self, now: Timespec) -> i128 {
        let since = self
            .since
            .map_or(0, |since| nanos(remaining(now, since)).max(0));
        (self.held + since) / 1000
    }

    /// Goes on to monotonic `now`, by when the group had used `used`, with `quota` of each
    /// `period`, in microseconds. Returns whether it began or ceased to be held.
    fn advance(&mut self, now: Timespec, used: i128, quota: Option<u64>, period: u64) -> bool {
        let Some(quota) = quota else {
            return self.release(now);
        };
        let (quota, period) = (i128::from(quota) * 1000, i128::from(period) * 1000);
        let Some(ends) = self.ends else {
            self.ends = Some(add(now, from_nanos(period)));
            self.left = quota;
            self.seen = used;
            return false;
        };
        let ran = used - self.seen;
        self.left -= ran;
        self.seen = used;
        let past = nanos(now) - nanos(ends);
        if past >= 0 {
            let gone = past / period + 1;
            self.ends = Some(add(ends, from_nanos(gone * period)));
            // Periods in which the group did nothing do not count: Linux has no timer for it then.
            if ran > 0 || self.is_held() {
                self.periods += 1;
            }
            self.left = (self.left + gone * quota).min(quota);
        }
        if self.left > 0 {
            self.stop_holding(now)
        } else if self.is_held() {
            false
        } else {
            self.since = Some(now);
            self.throttled += 1;
            true
        }
    }

    fn stop_holding(&mut self, now: Timespec) -> bool {
        let Some(since) = self.since.take() else {
            return false;
        };
        self.held += nanos(remaining(now, since)).max(0);
        true
    }

    /// Forgets the period: the limit is gone, or another.
    pub(crate) fn release(&mut self, now: Timespec) -> bool {
        self.ends = None;
        self.stop_holding(now)
    }

    /// When to look again at a group of which `threads` run and that has used `used`.
    fn next(&self, now: Timespec, used: i128, threads: usize) -> Option<Timespec> {
        if self.is_held() {
            return self.ends;
        }
        let threads = i128::try_from(threads).ok().filter(|count| *count > 0)?;
        let left = self.left - (used - self.seen);
        Some(add(now, from_nanos((left / threads).max(GRAIN))))
    }
}

/// The shortest wait before a group that runs is looked at again.
const GRAIN: i128 = 1_000_000;

#[derive(Debug, Default)]
pub(crate) struct Group {
    pub(crate) parent: u32,
    pub(crate) name: Vec<u8>,
    /// `pids.max`; `None` is `max`.
    pub(crate) pids_max: Option<u64>,
    /// `memory.max` in bytes; `None` is `max`.
    pub(crate) memory_max: Option<u64>,
    /// `memory.high`, `memory.low`, `memory.min` and `memory.swap.max`, of which only the first
    /// does anything.
    pub(crate) memory_high: Option<u64>,
    pub(crate) memory_low: Option<u64>,
    pub(crate) memory_min: Option<u64>,
    pub(crate) swap_max: Option<u64>,
    /// `memory.oom.group`: all of it ends when something has to.
    pub(crate) oom_group: bool,
    /// The most memory it used, and the most tasks it had.
    pub(crate) memory_peak: u64,
    pub(crate) pids_peak: u64,
    /// `cpu.max`: the time of each period a group may run, and the period, in microseconds.
    pub(crate) cpu_max: (Option<u64>, u64),
    pub(crate) bandwidth: Bandwidth,
    /// `cpu.weight`, or 0 for what it is unless something is written.
    pub(crate) cpu_weight: u32,
    /// The CPU time of processes that ended in it or left it, and of groups in it that were
    /// removed.
    pub(crate) cpu_gone: CpuTime,
    /// What happened in it and below it, and in itself alone.
    pub(crate) counts: Counts,
    pub(crate) local: Counts,
    /// `cgroup.max.depth` and `cgroup.max.descendants`.
    pub(crate) max_depth: Option<u64>,
    pub(crate) max_descendants: Option<u64>,
    /// Who made it, and has its files unless they were given to another.
    pub(crate) maker: Option<Owner>,
    /// The owners of those files that `chown` or `chmod` changed, by their number.
    pub(crate) owners: BTreeMap<u64, Owner>,
    /// Whether it had processes and was frozen when `cgroup.events` was last told of.
    pub(crate) told: (bool, bool),
    /// The controllers `cgroup.subtree_control` turned on for the groups below.
    pub(crate) subtree: u8,
    /// `cgroup.freeze`: nothing in it or below it runs.
    pub(crate) frozen: bool,
    /// The programs that say which devices its processes may use.
    pub(crate) devices: Attached,
}

#[derive(Debug)]
pub(crate) struct Cgroups {
    groups: BTreeMap<u32, Group>,
    next: u32,
    /// Every program that was loaded, for as long as something has it.
    programs: Vec<Weak<Program>>,
    next_program: u32,
    /// The mount option `nsdelegate`: a cgroup namespace is a bound for who is in it.
    pub(crate) ns_delegate: bool,
    /// When the memory of groups near their limit is counted again.
    pub(crate) recount: Option<Timespec>,
    /// The processes that wait for what they took over `memory.high`, and until when.
    pub(crate) penalties: BTreeMap<super::Pid, Timespec>,
}

impl Cgroups {
    pub(crate) fn new() -> Self {
        let root = Group {
            cpu_max: (None, PERIOD_USEC),
            ..Group::default()
        };
        Self {
            groups: BTreeMap::from([(ROOT, root)]),
            next: ROOT + 1,
            programs: Vec::new(),
            next_program: 1,
            ns_delegate: true,
            recount: None,
            penalties: BTreeMap::new(),
        }
    }

    pub(crate) fn get(&self, id: u32) -> Option<&Group> {
        self.groups.get(&id)
    }

    pub(crate) fn get_mut(&mut self, id: u32) -> Option<&mut Group> {
        self.groups.get_mut(&id)
    }

    /// The groups directly in `parent`.
    pub(crate) fn children(&self, parent: u32) -> impl Iterator<Item = (u32, &Group)> {
        self.groups
            .iter()
            .filter(move |(id, group)| group.parent == parent && **id != ROOT)
            .map(|(id, group)| (*id, group))
    }

    pub(crate) fn child(&self, parent: u32, name: &[u8]) -> Option<u32> {
        self.children(parent)
            .find(|(_, group)| group.name == name)
            .map(|(id, _)| id)
    }

    /// Makes the group `name` in `parent`.
    ///
    /// # Errors
    /// `ENOENT` when `parent` is gone, `EEXIST` when it has the name, `EAGAIN` when a group
    /// above allows no more.
    pub(crate) fn make(&mut self, parent: u32, name: &[u8], maker: Owner) -> Result<u32, Errno> {
        if !self.groups.contains_key(&parent) {
            return Err(Errno::ENOENT);
        }
        if self.child(parent, name).is_some() {
            return Err(Errno::EEXIST);
        }
        let full = self.up_from(parent).into_iter().zip(1_u64..);
        let full = full.filter_map(|(id, depth)| Some((id, depth, self.groups.get(&id)?)));
        if full.into_iter().any(|(id, depth, group)| {
            group.max_depth.is_some_and(|max| depth > max)
                || group
                    .max_descendants
                    .is_some_and(|max| self.descendants(id) >= max)
        }) {
            return Err(Errno::EAGAIN);
        }
        let id = self.next;
        self.next += 1;
        let made = Group {
            parent,
            name: name.to_vec(),
            cpu_max: (None, PERIOD_USEC),
            maker: Some(maker),
            ..Group::default()
        };
        self.groups.insert(id, made);
        Ok(id)
    }

    pub(crate) fn remove(&mut self, id: u32) {
        if id == ROOT {
            return;
        }
        let gone = self.groups.remove(&id);
        if let Some(gone) = gone
            && let Some(up) = self.groups.get_mut(&gone.parent)
        {
            up.cpu_gone = up.cpu_gone.plus(gone.cpu_gone);
        }
    }

    /// The groups below `id`.
    pub(crate) fn below(&self, id: u32) -> Vec<u32> {
        let all = self.groups.keys().copied();
        all.filter(|group| *group != id && self.is_within(*group, id))
            .collect()
    }

    /// How many groups are below `id`.
    pub(crate) fn descendants(&self, id: u32) -> u64 {
        self.below(id).len() as u64
    }

    /// The controllers the group `id` has: those the one above it turned on. The root has all.
    pub(crate) fn controllers(&self, id: u32) -> u8 {
        if id == ROOT {
            return CONTROLLERS.iter().fold(0, |all, (_, bit)| all | bit);
        }
        let up = self.groups.get(&id).map(|group| group.parent);
        up.and_then(|up| self.groups.get(&up))
            .map_or(0, |up| up.subtree)
    }

    /// Changes which controllers the groups in `id` have; `busy` is whether processes are in
    /// `id` itself, and `busy_below` whether any are in the groups directly in it.
    ///
    /// # Errors
    /// `ENOENT` for a controller `id` does not have, `EBUSY` for one a group in it gave on, and
    /// for one that would have the processes of `id` contend with the groups in it;
    /// `EOPNOTSUPP` for such a one where others are shared with processes already.
    pub(crate) fn turn(
        &mut self,
        id: u32,
        (on, off): (u8, u8),
        (busy, busy_below): (bool, bool),
    ) -> Result<(), Errno> {
        let has = self.controllers(id);
        let group = self.groups.get(&id).ok_or(Errno::ENODEV)?;
        let on = on & !group.subtree;
        let off = off & group.subtree;
        if on & !has != 0 {
            return Err(Errno::ENOENT);
        }
        if self.children(id).any(|(_, child)| child.subtree & off != 0) {
            return Err(Errno::EBUSY);
        }
        if on & !THREADED != 0 && self.is_shared(id, busy) {
            return Err(Errno::EOPNOTSUPP);
        }
        if on != 0 && busy && id != ROOT {
            let side_by_side = on & !THREADED == 0 && group.subtree & !THREADED == 0 && !busy_below;
            if !side_by_side {
                return Err(Errno::EBUSY);
            }
        }
        let below: Vec<u32> = self.children(id).map(|(child, _)| child).collect();
        for child in below {
            self.groups
                .get_mut(&child)
                .expect("it was listed")
                .forget(off);
        }
        let group = self.groups.get_mut(&id).expect("it was looked at");
        group.subtree = (group.subtree | on) & !off;
        Ok(())
    }

    /// Whether the group `id` takes processes: one that shares out among the groups in it does
    /// not, but for what may be shared with processes. `busy_below` is as for [`Self::turn`].
    pub(crate) fn takes_processes(&self, id: u32, busy_below: bool) -> bool {
        let subtree = self.groups.get(&id).map_or(0, |group| group.subtree);
        id == ROOT || subtree == 0 || (subtree & !THREADED == 0 && !busy_below)
    }

    /// Whether the group `id`, in which there are processes if it is `busy`, shares out among
    /// those and the groups in it: a "domain threaded" group, which the threads of its
    /// processes could go below. Processes may not be in the groups in it.
    pub(crate) fn is_shared(&self, id: u32, busy: bool) -> bool {
        let subtree = self.groups.get(&id).map_or(0, |group| group.subtree);
        id != ROOT && busy && subtree & THREADED != 0
    }

    /// Counts something in `id` itself and in all it is in.
    pub(crate) fn count(&mut self, id: u32, what: impl Fn(&mut Counts)) {
        for at in self.up_from(id) {
            if let Some(group) = self.groups.get_mut(&at) {
                what(&mut group.counts);
                if at == id {
                    what(&mut group.local);
                }
            }
        }
    }

    /// The groups with a limit on CPU time.
    fn limited(&self) -> impl Iterator<Item = (u32, &Group)> {
        let groups = self.groups.iter().map(|(id, group)| (*id, group));
        groups.filter(|(_, group)| group.cpu_max.0.is_some() || group.bandwidth.is_held())
    }

    /// Whether what is in the group `id` does not go on.
    pub(crate) fn holds(&self, id: u32) -> bool {
        self.is_frozen(id) || self.is_throttled(id)
    }

    /// The CPU time of what ended in the group `id` or below it, or left.
    pub(crate) fn gone(&self, id: u32) -> CpuTime {
        let below = self
            .groups
            .iter()
            .filter(|(at, _)| self.is_within(**at, id));
        below.fold(CpuTime::default(), |sum, (_, group)| {
            sum.plus(group.cpu_gone)
        })
    }

    /// Whether the group `id` or one above it used up its time.
    pub(crate) fn is_throttled(&self, id: u32) -> bool {
        let chain = self.up_from(id);
        let mut groups = chain.iter().filter_map(|at| self.groups.get(at));
        groups.any(|group| group.bandwidth.is_held())
    }

    /// The group that is both `a` or above it and `b` or above it.
    pub(crate) fn common(&self, a: u32, b: u32) -> u32 {
        let above = self.up_from(b);
        let mut chain = self.up_from(a).into_iter();
        chain.find(|at| above.contains(at)).unwrap_or(ROOT)
    }

    /// The group and the groups above it, up to the root.
    pub(crate) fn up_from(&self, id: u32) -> Vec<u32> {
        let mut chain = vec![id];
        let mut at = id;
        while at != ROOT {
            let Some(group) = self.groups.get(&at) else {
                break;
            };
            at = group.parent;
            chain.push(at);
        }
        chain
    }

    /// Loads a program, as one that says which devices may be used.
    ///
    /// # Errors
    /// Those of [`Program::new`].
    pub(crate) fn load(&mut self, about: About, insns: &[u8]) -> Result<Rc<Program>, Errno> {
        let program = Rc::new(Program::new(self.next_program, about, insns)?);
        self.next_program += 1;
        self.programs.retain(|known| known.strong_count() > 0);
        self.programs.push(Rc::downgrade(&program));
        Ok(program)
    }

    /// The loaded program with the number `id`.
    pub(crate) fn program(&self, id: u32) -> Option<Rc<Program>> {
        let mut all = self.programs.iter().filter_map(Weak::upgrade);
        all.find(|program| program.id == id)
    }

    /// The programs that are asked about a process of the group `id`: its own or else the
    /// nearest above, and every one above that is asked along with those below it.
    pub(crate) fn asked(&self, id: u32) -> impl Iterator<Item = &Attached> {
        let mut any = false;
        let chain = self.up_from(id).into_iter();
        let attached = chain.filter_map(|at| self.groups.get(&at).map(|group| &group.devices));
        attached.filter(move |attached| {
            let asked = !any || attached.flags & ALLOW_MULTI != 0;
            any |= asked && !attached.programs.is_empty();
            asked
        })
    }

    /// Whether the groups above `id` let it have programs of its own.
    pub(crate) fn may_attach_below(&self, id: u32) -> bool {
        let above = self.up_from(id).into_iter().skip(1);
        above
            .filter_map(|at| self.groups.get(&at))
            .find(|group| !group.devices.programs.is_empty())
            .is_none_or(|group| group.devices.flags & (ALLOW_MULTI | ALLOW_OVERRIDE) != 0)
    }

    /// Whether the group `id` or one above it is frozen.
    pub(crate) fn is_frozen(&self, id: u32) -> bool {
        let chain = self.up_from(id);
        let mut groups = chain.iter().filter_map(|at| self.groups.get(at));
        groups.any(|group| group.frozen)
    }

    /// Whether the group `id` is `ancestor` or below it.
    pub(crate) fn is_within(&self, id: u32, ancestor: u32) -> bool {
        self.up_from(id).contains(&ancestor)
    }

    /// The path of a group from the group `root`, as `/proc/<pid>/cgroup` shows it to a reader
    /// whose cgroup namespace begins there: a group that is not under it is reached by `..`.
    pub(crate) fn path(&self, id: u32, root: u32) -> Vec<u8> {
        let above = self.up_from(root);
        let chain = self.up_from(id);
        let common = above.iter().position(|at| chain.contains(at));
        let common = common.unwrap_or(above.len() - 1);
        let ups = vec![b"..".as_slice(); common];
        let shared = above[common];
        let down: Vec<&[u8]> = chain
            .iter()
            .take_while(|at| **at != shared)
            .filter_map(|at| self.groups.get(at).map(|group| group.name.as_slice()))
            .collect();
        let names: Vec<&[u8]> = ups.into_iter().chain(down.into_iter().rev()).collect();
        if names.is_empty() {
            return b"/".to_vec();
        }
        names
            .into_iter()
            .flat_map(|name| [b"/".as_slice(), name])
            .flatten()
            .copied()
            .collect()
    }
}

impl Group {
    /// Sets what the controllers in `bits` had for it back: it no longer has them.
    fn forget(&mut self, bits: u8) {
        for (name, bit) in CONTROLLERS {
            if bits & bit == 0 {
                continue;
            }
            match name {
                "cpu" => {
                    self.cpu_max = (None, PERIOD_USEC);
                    self.cpu_weight = 0;
                }
                "memory" => {
                    self.memory_max = None;
                    self.memory_high = None;
                    self.memory_low = None;
                    self.memory_min = None;
                    self.swap_max = None;
                    self.oom_group = false;
                }
                _ => self.pids_max = None,
            }
        }
    }
}

impl super::Tasks {
    /// Goes on to monotonic `now` with every group that has a limit on CPU time; returns those
    /// that began or ceased to be held.
    pub(crate) fn run_groups(&mut self, now: Timespec) -> Vec<u32> {
        let limited: Vec<(u32, i128)> = self
            .cgroups
            .limited()
            .map(|(id, _)| (id, nanos(self.cgroup_cpu(id, now).total)))
            .collect();
        let mut changed = Vec::new();
        for (id, used) in limited {
            let group = self.cgroups.groups.get_mut(&id).expect("it was listed");
            let (quota, period) = group.cpu_max;
            if group.bandwidth.advance(now, used, quota, period) {
                changed.push(id);
            }
        }
        changed
    }

    /// Ends the waits for `memory.high` that are over by `now`, and returns whose they were.
    pub(crate) fn end_penalties(&mut self, now: Timespec) -> Vec<super::Pid> {
        let over = |until: &Timespec| *until <= now;
        let waits = &mut self.cgroups.penalties;
        let ended = waits.iter().filter(|(_, until)| over(until));
        let ended = ended.map(|(pid, _)| *pid).collect();
        waits.retain(|_, until| !over(until));
        ended
    }

    /// When a group next uses its time up or gets more.
    pub(crate) fn groups_wake(&self, now: Timespec) -> Option<Timespec> {
        let limited = self.cgroups.limited().filter_map(|(id, group)| {
            let used = nanos(self.cgroup_cpu(id, now).total);
            group.bandwidth.next(now, used, self.cgroup_running(id))
        });
        let penalties = self.cgroups.penalties.values().copied();
        limited.chain(self.cgroups.recount).chain(penalties).min()
    }
}
