//! `/sys/fs/cgroup`: the tree of control groups as directories, each with its files.
//!
//! See [`crate::task::cgroup`] for what a group is and which of its limits are kept.

use super::{DirEntry, FileType, ProcNode, Walker};
use crate::abi::Timespec;
use crate::task::cgroup::{CONTROLLERS, ROOT};

/// A directory of a group, or one of the files in it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum CgFile {
    Dir,
    Controllers,
    Events,
    Freeze,
    Kill,
    Procs,
    SubtreeControl,
    Threads,
    Type,
    CpuMax,
    CpuStat,
    MemoryCurrent,
    MemoryMax,
    PidsCurrent,
    PidsMax,
}

/// The files of a group: the name, whether it can be written, and whether the root has it.
const FILES: [(&str, CgFile, bool, bool); 14] = [
    ("cgroup.controllers", CgFile::Controllers, false, true),
    ("cgroup.events", CgFile::Events, false, false),
    ("cgroup.freeze", CgFile::Freeze, true, false),
    ("cgroup.kill", CgFile::Kill, true, false),
    ("cgroup.procs", CgFile::Procs, true, true),
    ("cgroup.subtree_control", CgFile::SubtreeControl, true, true),
    ("cgroup.threads", CgFile::Threads, false, true),
    ("cgroup.type", CgFile::Type, false, false),
    ("cpu.max", CgFile::CpuMax, true, false),
    ("cpu.stat", CgFile::CpuStat, false, true),
    ("memory.current", CgFile::MemoryCurrent, false, false),
    ("memory.max", CgFile::MemoryMax, true, false),
    ("pids.current", CgFile::PidsCurrent, false, false),
    ("pids.max", CgFile::PidsMax, true, false),
];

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

    pub(super) fn ordinal(self) -> u64 {
        self as u64
    }

    fn of(group: u32) -> impl Iterator<Item = (&'static str, Self)> {
        FILES
            .iter()
            .filter(move |(.., in_root)| group != ROOT || *in_root)
            .map(|(name, file, ..)| (*name, *file))
    }
}

fn max(limit: Option<u64>) -> String {
    limit.map_or_else(|| "max".to_string(), |limit| limit.to_string())
}

impl Walker<'_> {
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
        if let Some((_, file)) = CgFile::of(group).find(|(known, _)| known.as_bytes() == name) {
            return Some(ProcNode::Cgroup(group, file));
        }
        let child = self.tasks.cgroups.child(group, name)?;
        Some(ProcNode::Cgroup(child, CgFile::Dir))
    }

    pub(super) fn cg_list(&self, group: u32) -> Vec<DirEntry> {
        if !self.cg_exists(group) {
            return Vec::new();
        }
        let files = CgFile::of(group).map(|(name, file)| DirEntry {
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
            CgFile::Controllers if group == ROOT => names(u8::MAX),
            CgFile::Controllers => names(groups.get(found.parent).map_or(0, |up| up.subtree)),
            CgFile::SubtreeControl => names(found.subtree),
            CgFile::Events => {
                let populated = u8::from(self.tasks.cgroup_tasks(group) > 0);
                let frozen = u8::from(groups.is_frozen(group));
                format!("populated {populated}\nfrozen {frozen}\n")
            }
            CgFile::Procs => self.tasks.cgroup_ids(group, false, &self.reader()),
            CgFile::Threads => self.tasks.cgroup_ids(group, true, &self.reader()),
            CgFile::Type => "domain\n".to_string(),
            CgFile::CpuMax => format!("{} {}\n", max(found.cpu_max.0), found.cpu_max.1),
            CgFile::CpuStat => {
                let used = self.tasks.cgroup_cpu(group, now);
                let usec = |time: Timespec| time.tv_sec * 1_000_000 + time.tv_nsec / 1000;
                let (user, system) = (usec(used.user()), usec(used.system));
                let all = user + system;
                format!("usage_usec {all}\nuser_usec {user}\nsystem_usec {system}\n")
            }
            CgFile::MemoryCurrent => format!("{}\n", self.tasks.cgroup_memory(group)),
            CgFile::MemoryMax => max(found.memory_max) + "\n",
            CgFile::PidsCurrent => format!("{}\n", self.tasks.cgroup_tasks(group)),
            CgFile::PidsMax => max(found.pids_max) + "\n",
        };
        text.into_bytes()
    }
}
