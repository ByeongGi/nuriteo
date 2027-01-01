//! `/sys/fs/cgroup`: the tree of control groups as directories, each with its files.
//!
//! See [`crate::task::cgroup`] for what a group is and which of its limits are kept.

use super::{DirEntry, FileType, ProcNode, Walker};
use crate::abi::Timespec;
use crate::task::cgroup::{CONTROLLERS, Counts, Owner, ROOT};

/// A directory of a group, or one of the files in it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum CgFile {
    Dir,
    Controllers,
    Events,
    Freeze,
    Kill,
    MaxDepth,
    MaxDescendants,
    Procs,
    Stat,
    SubtreeControl,
    Threads,
    Type,
    CpuMax,
    CpuStat,
    CpuWeight,
    CpuWeightNice,
    MemoryCurrent,
    MemoryEvents,
    MemoryEventsLocal,
    MemoryHigh,
    MemoryLow,
    MemoryMax,
    MemoryMin,
    MemoryOomGroup,
    MemoryPeak,
    MemoryStat,
    SwapCurrent,
    SwapMax,
    PidsCurrent,
    PidsEvents,
    PidsMax,
    PidsPeak,
}

/// The files of a group: the name, whether it can be written, and whether the root has it.
const FILES: [(&str, CgFile, bool, bool); 31] = [
    ("cgroup.controllers", CgFile::Controllers, false, true),
    ("cgroup.events", CgFile::Events, false, false),
    ("cgroup.freeze", CgFile::Freeze, true, false),
    ("cgroup.kill", CgFile::Kill, true, false),
    ("cgroup.max.depth", CgFile::MaxDepth, true, true),
    ("cgroup.max.descendants", CgFile::MaxDescendants, true, true),
    ("cgroup.procs", CgFile::Procs, true, true),
    ("cgroup.stat", CgFile::Stat, false, true),
    ("cgroup.subtree_control", CgFile::SubtreeControl, true, true),
    ("cgroup.threads", CgFile::Threads, false, true),
    ("cgroup.type", CgFile::Type, true, false),
    ("cpu.max", CgFile::CpuMax, true, false),
    ("cpu.stat", CgFile::CpuStat, false, true),
    ("cpu.weight", CgFile::CpuWeight, true, false),
    ("cpu.weight.nice", CgFile::CpuWeightNice, true, false),
    ("memory.current", CgFile::MemoryCurrent, false, false),
    ("memory.events", CgFile::MemoryEvents, false, false),
    (
        "memory.events.local",
        CgFile::MemoryEventsLocal,
        false,
        false,
    ),
    ("memory.high", CgFile::MemoryHigh, true, false),
    ("memory.low", CgFile::MemoryLow, true, false),
    ("memory.max", CgFile::MemoryMax, true, false),
    ("memory.min", CgFile::MemoryMin, true, false),
    ("memory.oom.group", CgFile::MemoryOomGroup, true, false),
    ("memory.peak", CgFile::MemoryPeak, false, false),
    ("memory.stat", CgFile::MemoryStat, false, true),
    ("memory.swap.current", CgFile::SwapCurrent, false, false),
    ("memory.swap.max", CgFile::SwapMax, true, false),
    ("pids.current", CgFile::PidsCurrent, false, false),
    ("pids.events", CgFile::PidsEvents, false, false),
    ("pids.max", CgFile::PidsMax, true, false),
    ("pids.peak", CgFile::PidsPeak, false, false),
];

/// The `cpu.weight` of each nice value from -20 to 19, as Linux `sched_prio_to_weight` has the
/// share of a thread, of which 1024 is a weight of 100.
const NICE_WEIGHTS: [u32; 40] = [
    88761, 71755, 56483, 46273, 36291, 29154, 23254, 18705, 14949, 11916, 9548, 7620, 6100, 4904,
    3906, 3121, 2501, 1991, 1586, 1277, 1024, 820, 655, 526, 423, 335, 272, 215, 172, 137, 110, 87,
    70, 56, 45, 36, 29, 23, 18, 15,
];

/// `cpu.weight` of a group to which nothing was written.
const WEIGHT: u32 = 100;

/// The weight a group of the nice value `nice` has.
pub(crate) fn weight_of(nice: i32) -> Option<u32> {
    let at = usize::try_from(nice + 20).ok()?;
    NICE_WEIGHTS.get(at).map(|share| (share * 100 + 512) / 1024)
}

/// The nice value with the weight nearest to `weight`.
fn nice_of(weight: u32) -> i32 {
    let nearest =
        (-20..20).min_by_key(|nice| weight_of(*nice).unwrap_or(WEIGHT).max(1).abs_diff(weight));
    nearest.unwrap_or(0)
}

impl CgFile {
    pub(super) fn name(self) -> &'static str {
        FILES
            .iter()
            .find(|(_, file, ..)| *file == self)
            .map_or("cgroup", |(name, ..)| name)
    }

    pub(super) fn kind(self) -> FileType {
        if self == Self::Dir {
            FileType::Directory
        } else {
            FileType::Regular
        }
    }

    pub(super) fn perm(self) -> u32 {
        match FILES.iter().find(|(_, file, ..)| *file == self) {
            None => 0o755,
            Some((_, Self::Kill, ..)) => 0o200,
            Some((_, _, true, _)) => 0o644,
            Some(_) => 0o444,
        }
    }

    pub(crate) fn ordinal(self) -> u64 {
        self as u64
    }

    /// The files of the group `group`, which has the controllers `has`.
    fn of(group: u32, has: u8) -> impl Iterator<Item = (&'static str, Self)> {
        FILES
            .iter()
            .filter(move |(_, file, _, in_root)| {
                (group != ROOT || *in_root) && file.controller().is_none_or(|bit| has & bit != 0)
            })
            .map(|(name, file, ..)| (*name, *file))
    }

    /// The controller it is a file of. The time used is counted with none.
    fn controller(self) -> Option<u8> {
        if self == Self::CpuStat {
            return None;
        }
        let of = self.name().split('.').next();
        let found = CONTROLLERS.iter().find(|(name, _)| Some(*name) == of);
        found.map(|(_, bit)| *bit)
    }

    /// Whether who is in a cgroup namespace may write it in the group that is the root there:
    /// the others say what the namespace may use, and are for who made it.
    pub(crate) fn is_delegated(self) -> bool {
        matches!(
            self,
            Self::Procs | Self::Threads | Self::SubtreeControl | Self::MemoryOomGroup
        )
    }
}

fn max(limit: Option<u64>) -> String {
    limit.map_or_else(|| "max".to_string(), |limit| limit.to_string())
}

/// What of its memory a group keeps: nothing unless something was written.
fn protected(written: Option<u64>) -> String {
    match written {
        Some(u64::MAX) => "max\n".to_string(),
        written => format!("{}\n", written.unwrap_or(0)),
    }
}

fn weight(written: u32) -> u32 {
    if written == 0 { WEIGHT } else { written }
}

fn memory_events(counts: &Counts) -> String {
    format!(
        "low 0\nhigh {}\nmax {}\noom {}\noom_kill {}\noom_group_kill {}\n",
        counts.high, counts.max, counts.oom, counts.oom_kill, counts.oom_group_kill
    )
}

impl Walker<'_> {
    /// Who has the file and who may use it.
    pub(super) fn cg_owner(&self, group: u32, file: CgFile) -> Owner {
        let found = self.tasks.cgroups.get(group);
        let given = found.and_then(|found| found.owners.get(&file.ordinal()).copied());
        given.unwrap_or_else(|| {
            let maker = found.and_then(|found| found.maker);
            let maker = maker.unwrap_or(Owner {
                uid: 0,
                gid: 0,
                perm: 0o755,
            });
            let perm = if file == CgFile::Dir {
                maker.perm
            } else {
                file.perm()
            };
            Owner { perm, ..maker }
        })
    }

    /// Whether the group is still there: a directory of one that was removed is empty.
    pub(super) fn cg_exists(&self, group: u32) -> bool {
        self.tasks.cgroups.get(group).is_some()
    }

    /// The group that is the root of the tree for the reader: that of its cgroup namespace.
    pub(super) fn cg_root(&self) -> u32 {
        self.tasks.spaces_of(self.pid).cgroup.root
    }

    pub(super) fn cg_entry(&self, group: u32, name: &[u8]) -> Option<ProcNode> {
        if !self.cg_exists(group) {
            return None;
        }
        if let Some((_, file)) = CgFile::of(group, self.tasks.cgroups.controllers(group))
            .find(|(known, _)| known.as_bytes() == name)
        {
            return Some(ProcNode::Cgroup(group, file));
        }
        let child = self.tasks.cgroups.child(group, name)?;
        Some(ProcNode::Cgroup(child, CgFile::Dir))
    }

    pub(super) fn cg_list(&self, group: u32) -> Vec<DirEntry> {
        if !self.cg_exists(group) {
            return Vec::new();
        }
        let files =
            CgFile::of(group, self.tasks.cgroups.controllers(group)).map(|(name, file)| DirEntry {
                name: name.as_bytes().to_vec(),
                ino: ProcNode::Cgroup(group, file).ino(),
                kind: FileType::Regular,
            });
        let groups = self
            .tasks
            .cgroups
            .children(group)
            .map(|(id, child)| DirEntry {
                name: child.name.clone(),
                ino: ProcNode::Cgroup(id, CgFile::Dir).ino(),
                kind: FileType::Directory,
            });
        files.chain(groups).collect()
    }

    /// The name of a group's directory in the one above it.
    pub(super) fn cg_name(&self, group: u32) -> Vec<u8> {
        match self.tasks.cgroups.get(group) {
            Some(found) if group != ROOT => found.name.clone(),
            _ => b"cgroup".to_vec(),
        }
    }

    /// The directory above the directory of `group`; `None` for the root of the tree.
    pub(super) fn cg_parent(&self, group: u32) -> Option<ProcNode> {
        let found = self.tasks.cgroups.get(group)?;
        (group != ROOT).then_some(ProcNode::Cgroup(found.parent, CgFile::Dir))
    }

    pub(super) fn cg_content(
        &self,
        group: u32,
        file: CgFile,
        now: crate::abi::Timespec,
    ) -> Vec<u8> {
        let groups = &self.tasks.cgroups;
        let Some(found) = groups.get(group) else {
            return Vec::new();
        };
        let names = |bits: u8| -> String {
            let on: Vec<&str> = CONTROLLERS
                .iter()
                .filter(|(_, bit)| bits & bit != 0)
                .map(|(name, _)| *name)
                .collect();
            on.join(" ") + "\n"
        };
        let text = match file {
            CgFile::Dir | CgFile::Kill => String::new(),
            CgFile::Freeze => format!("{}\n", u8::from(found.frozen)),
            // What the group above gave it; the root has every controller.
            CgFile::Controllers => names(groups.controllers(group)),
            CgFile::SubtreeControl => names(found.subtree),
            CgFile::Events => {
                let populated = u8::from(self.tasks.cgroup_tasks(group) > 0);
                let frozen = u8::from(groups.is_frozen(group));
                format!("populated {populated}\nfrozen {frozen}\n")
            }
            CgFile::Procs => self.tasks.cgroup_ids(group, false, &self.reader()),
            CgFile::Threads => self.tasks.cgroup_ids(group, true, &self.reader()),
            CgFile::Type if self.tasks.is_invalid_group(group) => "domain invalid\n".to_string(),
            CgFile::Type if self.tasks.shares_with_processes(group) => {
                "domain threaded\n".to_string()
            }
            CgFile::Type => "domain\n".to_string(),
            CgFile::CpuMax => format!("{} {}\n", max(found.cpu_max.0), found.cpu_max.1),
            CgFile::CpuStat => {
                let used = self.tasks.cgroup_cpu(group, now);
                let usec = |time: Timespec| time.tv_sec * 1_000_000 + time.tv_nsec / 1000;
                let (user, system) = (usec(used.user()), usec(used.system));
                let all = user + system;
                let mut out = format!(
                    "usage_usec {all}
user_usec {user}
system_usec {system}
"
                );
                if groups.controllers(group) & 1 != 0 && group != ROOT {
                    let kept = &found.bandwidth;
                    out.push_str(&format!(
                        "nr_periods {}\nnr_throttled {}\nthrottled_usec {}\nnr_bursts 0\nburst_usec 0\n",
                        kept.periods,
                        kept.throttled,
                        kept.held_usec(now)
                    ));
                }
                out
            }
            CgFile::CpuWeight => format!("{}\n", weight(found.cpu_weight)),
            CgFile::CpuWeightNice => format!("{}\n", nice_of(weight(found.cpu_weight))),
            CgFile::MaxDepth => max(found.max_depth) + "\n",
            CgFile::MaxDescendants => max(found.max_descendants) + "\n",
            CgFile::Stat => format!(
                "nr_descendants {}\nnr_dying_descendants 0\n",
                groups.descendants(group)
            ),
            CgFile::MemoryCurrent => format!("{}\n", self.tasks.cgroup_memory(group)),
            CgFile::MemoryMax => max(found.memory_max) + "\n",
            CgFile::MemoryHigh => max(found.memory_high) + "\n",
            CgFile::MemoryLow => protected(found.memory_low),
            CgFile::MemoryMin => protected(found.memory_min),
            CgFile::MemoryOomGroup => format!("{}\n", u8::from(found.oom_group)),
            CgFile::MemoryPeak => format!(
                "{}\n",
                found.memory_peak.max(self.tasks.cgroup_memory(group))
            ),
            CgFile::MemoryEvents => memory_events(&found.counts),
            CgFile::MemoryEventsLocal => memory_events(&found.local),
            // Only what the programs use is counted, and not apart from what of it is of files.
            CgFile::MemoryStat => format!(
                "anon {}\nfile 0\nkernel 0\nshmem 0\n",
                self.tasks.cgroup_memory(group)
            ),
            CgFile::SwapCurrent => "0\n".to_string(),
            CgFile::SwapMax => max(found.swap_max) + "\n",
            CgFile::PidsEvents => format!("max {}\n", found.counts.pids),
            CgFile::PidsPeak => {
                format!("{}\n", found.pids_peak.max(self.tasks.cgroup_tasks(group)))
            }
            CgFile::PidsCurrent => format!("{}\n", self.tasks.cgroup_tasks(group)),
            CgFile::PidsMax => max(found.pids_max) + "\n",
        };
        text.into_bytes()
    }
}
