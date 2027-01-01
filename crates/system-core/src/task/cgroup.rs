//! Control groups, version 2: a tree of groups, each process in one.
//!
//! The tree is what `/sys/fs/cgroup` shows; `mkdir` there makes a group and a pid written to
//! its `cgroup.procs` moves a process. The limit on the number of tasks (`pids.max`) is kept
//! when a process starts. The limits on memory and CPU time are stored and read back, and
//! what the group uses is counted, but nothing is held back by them: the memory of a program
//! is its runner's, and there is no scheduler here to give a group less time.

use std::collections::BTreeMap;

use crate::abi::Errno;

/// The group every process starts in.
pub(crate) const ROOT: u32 = 0;

/// The controllers there are, with their bits in [`Group::subtree`].
pub(crate) const CONTROLLERS: [(&str, u8); 3] = [("cpu", 1), ("memory", 2), ("pids", 4)];

#[derive(Debug, Default)]
pub(crate) struct Group {
    pub(crate) parent: u32,
    pub(crate) name: Vec<u8>,
    /// `pids.max`; `None` is `max`.
    pub(crate) pids_max: Option<u64>,
    /// `memory.max` in bytes; `None` is `max`.
    pub(crate) memory_max: Option<u64>,
    /// `cpu.max`: the time of each period a group may run, and the period, in microseconds.
    pub(crate) cpu_max: (Option<u64>, u64),
    /// The controllers `cgroup.subtree_control` turned on for the groups below.
    pub(crate) subtree: u8,
}

#[derive(Debug)]
pub(crate) struct Cgroups {
    groups: BTreeMap<u32, Group>,
    next: u32,
}

impl Cgroups {
    pub(crate) fn new() -> Self {
        let root = Group {
            cpu_max: (None, 100_000),
            ..Group::default()
        };
        Self {
            groups: BTreeMap::from([(ROOT, root)]),
            next: ROOT + 1,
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
    /// `ENOENT` when `parent` is gone, `EEXIST` when it has the name.
    pub(crate) fn make(&mut self, parent: u32, name: &[u8]) -> Result<u32, Errno> {
        if !self.groups.contains_key(&parent) {
            return Err(Errno::ENOENT);
        }
        if self.child(parent, name).is_some() {
            return Err(Errno::EEXIST);
        }
        let id = self.next;
        self.next += 1;
        let made = Group {
            parent,
            name: name.to_vec(),
            cpu_max: (None, 100_000),
            ..Group::default()
        };
        self.groups.insert(id, made);
        Ok(id)
    }

    pub(crate) fn remove(&mut self, id: u32) {
        if id != ROOT {
            self.groups.remove(&id);
        }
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
