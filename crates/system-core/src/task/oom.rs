//! The limits of control groups on memory: what is asked of the runners to know what a group
//! uses, and which process ends when it uses too much.
//!
//! A runner tells how much is mapped for its program, which is not what Linux counts: a page
//! counts once it was touched. Where a group is over its limit by what is mapped, the runners
//! in it are asked to count the pages that hold something, and only what they counted ends a
//! process. Memory is touched without a word to the kernel, so for as long as more is mapped
//! than the group may use they are asked again, every [`RECOUNT_GAP`].

use super::cgroup::{NANOS, from_nanos};
use super::control::{Sys, Target};
use super::signal::{Signal, info};
use super::{ImageKind, Pid, TaskId};
use crate::abi::{Timespec, signal as sig};
use crate::vfs::CgFile;

/// The time between two counts of a group that may pass its limit: a quarter of a second.
const RECOUNT_GAP: Timespec = Timespec {
    tv_sec: 0,
    tv_nsec: 250_000_000,
};

/// The longest a process waits for what it took over `memory.high` at one time.
const LONGEST_PENALTY: i128 = 2 * NANOS;
/// A wait that is not worth it: Linux has none of a hundredth of a second or less.
const LEAST_PENALTY: i128 = NANOS / 100;

/// How long a process waits that took `grown` bytes more while its group used `used`, past the
/// `high` it should stay under, as Linux `calculate_high_delay`: by the square of the part it
/// is over, for every 64 pages.
fn penalty(used: u64, high: u64, grown: u64) -> Option<Timespec> {
    const PRECISION: u32 = 20;
    const SCALE: u32 = 14;
    const BATCH: i128 = 64 * 4096;
    let over = i128::from(used.checked_sub(high)?) << PRECISION;
    // So far over that the wait is the longest anyway.
    let over = (over / i128::from(high.max(1))).min(1 << 30);
    let wait = (over * over * NANOS) >> (PRECISION + SCALE);
    let wait = (wait * i128::from(grown.min(1 << 30)) / BATCH).min(LONGEST_PENALTY);
    (wait > LEAST_PENALTY).then(|| from_nanos(wait))
}

/// The CPU time in which a program may have touched so much that it is counted again.
const WORTH_A_COUNT: Timespec = Timespec {
    tv_sec: 0,
    tv_nsec: 5_000_000,
};

impl super::Tasks {
    /// The bytes mapped for the programs of the group `id` and the groups below it.
    fn cgroup_mapped(&self, id: u32) -> u64 {
        let pids = self.pids_under_cgroup(id).into_iter();
        pids.filter_map(|pid| self.get(pid)?.memory)
            .map(|(_, resident)| resident)
            .sum()
    }

    /// The groups at or above `group` that are limited to less than what is mapped in them.
    fn crowded(&self, group: u32) -> Vec<u32> {
        let chain = self.cgroups.up_from(group).into_iter();
        chain
            .filter(|id| {
                let found = self.cgroups.get(*id);
                let limits = found.map(|found| [found.memory_max, found.memory_high]);
                let least = limits.into_iter().flatten().flatten().min();
                least.is_some_and(|least| self.cgroup_mapped(*id) > least)
            })
            .collect()
    }

    /// Whether the runner of `pid` is to count what its program uses.
    pub(crate) fn must_count(&self, pid: Pid) -> bool {
        self.get(pid)
            .is_some_and(|process| !self.crowded(process.cgroup).is_empty())
    }

    /// How much of `/proc/<pid>/oom_score` the process has: of a thousand, the part of the
    /// memory `total` it uses, with what `oom_score_adj` adds.
    pub(crate) fn badness(&self, pid: Pid, total: u64) -> i128 {
        let Some(process) = self.get(pid) else {
            return 0;
        };
        let used = i128::from(process.in_use()) * 1000 / i128::from(total.max(1));
        used + i128::from(process.oom_adj.0)
    }
}

impl Sys<'_> {
    /// What the group of `pid` uses has changed: counts it, and ends something where it is more
    /// than the group may use. Where the runner of `pid` has just counted, `counted` is by how
    /// much more the program uses than when it was counted before.
    pub(crate) fn charge(&mut self, pid: Pid, counted: Option<u64>) {
        let Some(process) = self.tasks.live(pid) else {
            return;
        };
        let group = process.cgroup;
        let chain = self.tasks.cgroups.up_from(group);
        for id in &chain {
            let used = self.tasks.cgroup_memory(*id);
            if let Some(found) = self.tasks.cgroups.get_mut(*id) {
                found.memory_peak = found.memory_peak.max(used);
            }
        }
        if self.tasks.crowded(group).is_empty() {
            return;
        }
        if self.tasks.cgroups.recount.is_none() {
            let now = self.host.monotonic();
            self.tasks.cgroups.recount = Some(crate::time::add(now, RECOUNT_GAP));
        }
        let Some(grown) = counted else {
            if self.may_be_over(pid) {
                self.send_to_count(pid);
            }
            return;
        };
        let mut waits: Option<Timespec> = None;
        for id in chain {
            let Some(found) = self.tasks.cgroups.get(id) else {
                continue;
            };
            let (max, high) = (found.memory_max, found.memory_high);
            let used = self.tasks.cgroup_memory(id);
            if high.is_some_and(|high| used > high) {
                self.tasks.cgroups.count(id, |counts| counts.high += 1);
                self.tell_group(id, CgFile::MemoryEvents);
                waits = waits.max(penalty(used, high.unwrap_or(0), grown));
            }
            // What was only mapped by who did not count is not held against the group.
            if let Some(max) = max.filter(|max| self.counted_in(id) > *max) {
                self.tasks.cgroups.count(id, |counts| counts.max += 1);
                self.out_of_memory(id, max);
            }
        }
        // There is nothing to take back from a group that is over `memory.high`: no swap, and
        // no files that could be read again. What is left of Linux's answer is to slow down who
        // goes on taking more.
        if let Some(wait) = waits {
            let until = crate::time::add(self.host.monotonic(), wait);
            self.tasks.cgroups.penalties.insert(pid, until);
            self.follow_group(pid);
        }
    }

    /// The bytes that were counted in the group `id` and below it.
    fn counted_in(&self, id: u32) -> u64 {
        let pids = self.tasks.pids_under_cgroup(id).into_iter();
        pids.filter_map(|pid| self.tasks.get(pid)?.touched)
            .map(|(touched, _)| touched)
            .sum()
    }

    /// Ends the process of the group `id` that uses the most, or all of the group that is to
    /// end as one.
    fn out_of_memory(&mut self, id: u32, max: u64) {
        let chosen = self
            .tasks
            .pids_under_cgroup(id)
            .into_iter()
            .filter(|pid| {
                let process = self.tasks.get(*pid);
                process.is_some_and(|it| it.oom_adj.0 > -1000 && it.runs_a_program())
            })
            .max_by_key(|pid| (self.tasks.badness(*pid, max), *pid));
        self.tasks.cgroups.count(id, |counts| counts.oom += 1);
        self.tell_group(id, CgFile::MemoryEvents);
        let Some(chosen) = chosen else {
            return;
        };
        let at = self.tasks.get(chosen).map_or(id, |process| process.cgroup);
        // The uppermost group, of those that ran out, that is to end as one.
        let chain = self.tasks.cgroups.up_from(at).into_iter();
        let whole = chain
            .filter(|group| self.tasks.cgroups.is_within(*group, id))
            .rfind(|group| {
                let found = self.tasks.cgroups.get(*group);
                found.is_some_and(|found| found.oom_group)
            });
        let victims = match whole {
            Some(whole) => {
                self.tasks
                    .cgroups
                    .count(whole, |counts| counts.oom_group_kill += 1);
                self.tell_group(whole, CgFile::MemoryEvents);
                let all = self.tasks.pids_under_cgroup(whole).into_iter();
                let spared = |pid: &Pid| {
                    let process = self.tasks.get(*pid);
                    process.is_some_and(|process| process.oom_adj.0 <= -1000)
                };
                all.filter(|pid| !spared(pid)).collect()
            }
            None => vec![chosen],
        };
        for pid in victims {
            let at = self.tasks.get(pid).map_or(id, |process| process.cgroup);
            self.tasks.cgroups.count(at, |counts| counts.oom_kill += 1);
            self.tell_group(at, CgFile::MemoryEvents);
            let sent = info(Signal::KILL, sig::SI_KERNEL.cast_signed(), 0, 0);
            self.send(Target::Process(pid), Signal::KILL, sent);
        }
    }

    /// Asks the runners of crowded groups to count, when the time for that has come.
    pub(crate) fn recount(&mut self, now: Timespec) {
        if self.tasks.cgroups.recount.is_none_or(|at| at > now) {
            return;
        }
        self.tasks.cgroups.recount = None;
        let pids: Vec<Pid> = self.tasks.processes().map(|process| process.pid).collect();
        let mut crowded = false;
        for pid in pids {
            if !self.tasks.must_count(pid) {
                continue;
            }
            crowded = true;
            self.ask_to_count(pid, now);
        }
        if crowded {
            self.tasks.cgroups.recount = Some(crate::time::add(now, RECOUNT_GAP));
        }
    }

    /// Has `pid` counted again, unless it hardly ran since it was.
    fn ask_to_count(&mut self, pid: Pid, now: Timespec) {
        let Some(process) = self.tasks.live(pid) else {
            return;
        };
        let used = self.tasks.cpu_time(process, now).total;
        let ran = crate::time::remaining(used, process.touched_cpu);
        let idle = process.touched.is_some() && ran < WORTH_A_COUNT;
        if !idle {
            self.send_to_count(pid);
        }
    }

    /// Whether a group of `pid` is over its limit if all was used that was mapped since its
    /// programs were counted. What `pid` mapped since has to be worth it: near the limit a
    /// count for every page would take longer than the program.
    fn may_be_over(&self, pid: Pid) -> bool {
        let Some(process) = self.tasks.get(pid) else {
            return false;
        };
        let mapped = process.memory.map_or(0, |(_, resident)| resident);
        let grown = process
            .touched
            .map_or(mapped, |(_, then)| mapped.saturating_sub(then));
        let mut chain = self.tasks.cgroups.up_from(process.cgroup).into_iter();
        chain.any(|id| {
            let found = self.tasks.cgroups.get(id);
            let limits = found.map(|found| [found.memory_max, found.memory_high]);
            let least = limits.into_iter().flatten().flatten().min();
            least.is_some_and(|least| grown >= least / 16 && self.tasks.cgroup_memory(id) > least)
        })
    }

    /// Has a thread of `pid` count what the program uses. Only a runner of riscv64 code can.
    fn send_to_count(&mut self, pid: Pid) {
        let Some(process) = self.tasks.live(pid) else {
            return;
        };
        if process.image.kind != ImageKind::Elf {
            return;
        }
        // One that runs is at hand; one that waits has its call cut short, and makes it again.
        let runs = |task: &&TaskId| {
            let entry = self.tasks.task(**task);
            entry.is_some_and(|task| !task.cpu.is_parked())
        };
        let found = process.tasks.iter().find(runs);
        let Some(task) = found.or(process.tasks.first()).copied() else {
            return;
        };
        self.tasks.task_mut(task).expect("live tasks exist").counts = true;
        self.settle(pid);
    }

    /// Has the group `id` counted at once: it was given another limit, or a process.
    pub(crate) fn count_group(&mut self, id: u32) {
        for pid in self.tasks.pids_under_cgroup(id) {
            if let Some(process) = self.tasks.get_mut(pid) {
                process.touched = None;
            }
        }
        if !self.tasks.crowded(id).is_empty() {
            self.tasks.cgroups.recount = Some(self.host.monotonic());
        }
    }

    /// Counts a task refused for the limit of the group `full`.
    pub(crate) fn refuse_task(&mut self, full: u32) {
        self.tasks.cgroups.count(full, |counts| counts.pids += 1);
        self.tell_group(full, CgFile::PidsEvents);
    }

    /// Tells who watches `file` of the group `id`, and of the groups above it, that it changed.
    pub(crate) fn tell_group(&mut self, id: u32, file: CgFile) {
        if file == CgFile::MemoryEvents {
            self.vfs.notify_group(id, CgFile::MemoryEventsLocal);
        }
        for at in self.tasks.cgroups.up_from(id) {
            self.vfs.notify_group(at, file);
        }
    }

    /// Looks whether the group `id` and those above it have processes by now and are frozen,
    /// and tells who watches `cgroup.events` of one where that is news.
    pub(crate) fn group_changed(&mut self, id: u32) {
        for at in self.tasks.cgroups.up_from(id) {
            let now = (
                self.tasks.cgroup_tasks(at) > 0,
                self.tasks.cgroups.is_frozen(at),
            );
            let Some(group) = self.tasks.cgroups.get_mut(at) else {
                continue;
            };
            if std::mem::replace(&mut group.told, now) != now {
                self.vfs.notify_group(at, CgFile::Events);
            }
        }
    }
}
