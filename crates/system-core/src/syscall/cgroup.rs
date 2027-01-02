//! What a program does to the control groups: `mkdir` and `rmdir` under `/sys/fs/cgroup`, and
//! the settings written to a group's files. See [`crate::task::cgroup`].

use super::{Cx, SysResult};
use crate::abi::{Errno, inotify, signal as sig};
use crate::file::Opener;
use crate::task::Pid;
use crate::task::caps::cap;
use crate::task::cgroup::{CONTROLLERS, Group, Owner, ROOT};
use crate::task::control::Target;
use crate::task::signal::{Signal, info};
use crate::task::userns::UserNsRef;
use crate::vfs::{CgFile, MAY_EXEC, MAY_WRITE, MountId, ProcNode, Vnode, Walker, weight_of};

/// A limit as it is written: a number, or `max` for none.
fn limit(word: &str) -> Result<Option<u64>, Errno> {
    if word == "max" {
        return Ok(None);
    }
    word.parse().map(Some).map_err(|_| Errno::EINVAL)
}

/// A limit on tasks: no more than there may ever be.
fn tasks_limit(word: &str) -> Result<Option<u64>, Errno> {
    const MOST: u64 = 4 * 1024 * 1024;
    limit(word)?
        .map(|value| in_bounds(value, 0..=MOST))
        .transpose()
}

/// A limit on groups; a negative number is out of range and not a mistake of another kind.
fn groups_limit(word: &str) -> Result<Option<u64>, Errno> {
    if word.parse::<i32>().is_ok_and(|value| value < 0) {
        return Err(Errno::ERANGE);
    }
    limit(word)
}

/// `value` where it is within `bounds`.
fn in_bounds(value: u64, bounds: std::ops::RangeInclusive<u64>) -> Result<u64, Errno> {
    if bounds.contains(&value) {
        Ok(value)
    } else {
        Err(Errno::EINVAL)
    }
}

/// An amount of memory as it is written: whole pages of bytes, with `K`, `M`, `G` or `T` after a
/// number of those.
fn bytes(word: &str) -> Result<Option<u64>, Errno> {
    if let Some(hex) = word.strip_prefix("0x") {
        let value = u64::from_str_radix(hex, 16).map_err(|_| Errno::EINVAL)?;
        return Ok(Some(value & !0xfff));
    }
    let unit = word.chars().last().map(|last| last.to_ascii_uppercase());
    let shift = match unit {
        Some('K') => 10,
        Some('M') => 20,
        Some('G') => 30,
        Some('T') => 40,
        _ => return Ok(limit(word)?.map(|value| value & !0xfff)),
    };
    let number: u64 = word[..word.len() - 1].parse().map_err(|_| Errno::EINVAL)?;
    let whole = number.checked_mul(1 << shift).ok_or(Errno::EINVAL)?;
    Ok(Some(whole & !0xfff))
}

/// A setting that is on or off.
fn switch(word: &str) -> Result<bool, Errno> {
    match word {
        "0" => Ok(false),
        "1" => Ok(true),
        _ if word.parse::<i32>().is_ok() => Err(Errno::ERANGE),
        _ => Err(Errno::EINVAL),
    }
}

/// The bounds of `cpu.max`, in microseconds: no less than a millisecond, and periods of no
/// more than a second.
const CPU_MAX_LEAST: u64 = 1_000;
const CPU_PERIOD_MOST: u64 = 1_000_000;

impl Cx<'_> {
    fn may_change_cgroups(&self, dir: Vnode) -> Result<(), Errno> {
        if self.walker().permits(dir, MAY_WRITE | MAY_EXEC) {
            Ok(())
        } else {
            Err(Errno::EACCES)
        }
    }

    pub(super) fn cgroup_mkdir(
        &mut self,
        dir: Vnode,
        group: u32,
        name: &[u8],
        perm: u32,
    ) -> SysResult {
        self.may_change_cgroups(dir)?;
        // Who makes a group has it: that is how a part of the tree is handed to a user.
        let cred = self.fs_cred();
        let maker = Owner {
            uid: cred.uid,
            gid: cred.gid,
            perm,
        };
        self.tasks.cgroups.make(group, name, maker)?;
        (self.vfs).notify_group_entry(group, name, inotify::IN_CREATE);
        Ok(0)
    }

    /// Removes a group that has no process in it and no group below it.
    pub(super) fn cgroup_rmdir(&mut self, dir: Vnode, group: u32, removedir: bool) -> SysResult {
        if !removedir {
            return Err(Errno::EISDIR);
        }
        self.may_change_cgroups(dir)?;
        let below = self.tasks.cgroups.children(group).next().is_some();
        if group == ROOT || below || self.tasks.cgroup_has_processes(group) {
            return Err(Errno::EBUSY);
        }
        let found = self.tasks.cgroups.get(group).ok_or(Errno::ENOENT)?;
        let (parent, name) = (found.parent, found.name.clone());
        self.tasks.cgroups.remove(group);
        self.vfs.group_gone(group);
        (self.vfs).notify_group_entry(parent, &name, inotify::IN_DELETE);
        Ok(0)
    }

    /// Whether `who` may have a process go from the group `from` to `to`, besides the right to
    /// write `cgroup.procs` of `to`: it takes that right over the group both are in,
    /// so that who was handed a part of the tree moves processes within it alone. A cgroup
    /// namespace is such a part as well, whoever is in it.
    pub(super) fn may_attach(
        &self,
        mount: MountId,
        (from, to): (u32, u32),
        who: &Opener,
    ) -> Result<(), Errno> {
        let groups = &self.tasks.cgroups;
        let common = groups.common(from, to);
        let list = Vnode::Proc(mount, ProcNode::Cgroup(common, CgFile::Procs));
        let walker = Walker {
            cred: who.cred.clone(),
            ..self.walker()
        };
        if !walker.permits(list, MAY_WRITE) {
            return Err(Errno::EACCES);
        }
        let root = who.spaces.cgroup.root;
        if groups.ns_delegate && !(groups.is_within(from, root) && groups.is_within(to, root)) {
            return Err(Errno::ENOENT);
        }
        if self.tasks.is_invalid_group(to) {
            return Err(Errno::EOPNOTSUPP);
        }
        if !groups.takes_processes(to, self.tasks.busy_below(to)) {
            return Err(Errno::EBUSY);
        }
        Ok(())
    }

    /// A write to a file of the group, seen in `mount`: one setting, as text.
    pub(super) fn cgroup_write(
        &mut self,
        mount: MountId,
        (group, file): (u32, CgFile),
        opener: &Opener,
        data: &[u8],
    ) -> Result<(), Errno> {
        let text = std::str::from_utf8(data).map_err(|_| Errno::EINVAL)?;
        let mut words = text.split_ascii_whitespace();
        let first = words.next().ok_or(Errno::EINVAL)?;
        if self.tasks.cgroups.get(group).is_none() {
            return Err(Errno::ENODEV);
        }
        let bound = &opener.spaces.cgroup;
        let made = bound.root != ROOT || bound.owner != UserNsRef::BOOT;
        if self.tasks.cgroups.ns_delegate && made && bound.root == group && !file.is_delegated() {
            return Err(Errno::EPERM);
        }
        match file {
            CgFile::Procs => {
                let pid: u32 = first.parse().map_err(|_| Errno::EINVAL)?;
                let pid = if pid == 0 {
                    self.pid
                } else {
                    Pid::new(self.pid_in(pid))
                };
                let process = self.tasks.live(pid).ok_or(Errno::ESRCH)?;
                let from = process.cgroup;
                self.may_attach(mount, (from, group), opener)?;
                // As on Linux no limit keeps a process out: a full group only starts no more.
                let now = self.host.monotonic();
                self.tasks.leave_cpu(pid, now);
                self.tasks.get_mut(pid).ok_or(Errno::ESRCH)?.cgroup = group;
                self.tasks.crowd_grew(pid);
                self.sys().follow_group(pid);
                self.sys().group_changed(from);
                self.sys().group_changed(group);
                self.sys().count_group(group);
            }
            CgFile::SubtreeControl => {
                let (mut on, mut off) = (0, 0);
                for word in text.split_ascii_whitespace() {
                    let (turns_on, name) = match word.split_at_checked(1) {
                        Some(("+", name)) => (true, name),
                        Some(("-", name)) => (false, name),
                        _ => return Err(Errno::EINVAL),
                    };
                    let (_, bit) = CONTROLLERS
                        .iter()
                        .find(|(known, _)| *known == name)
                        .ok_or(Errno::EINVAL)?;
                    // The last word about a controller counts.
                    (on, off) = if turns_on {
                        (on | bit, off & !bit)
                    } else {
                        (on & !bit, off | bit)
                    };
                }
                let busy = self.tasks.cgroup_has_processes(group);
                let busy_below = self.tasks.busy_below(group);
                let groups = &mut self.tasks.cgroups;
                groups.turn(group, (on, off), (busy, busy_below))?;
            }
            CgFile::Freeze => {
                self.group_mut(group)?.frozen = switch(first)?;
                for pid in self.tasks.pids_under_cgroup(group) {
                    self.sys().follow_group(pid);
                }
                self.sys().group_changed(group);
                for below in self.tasks.cgroups.below(group) {
                    self.sys().group_changed(below);
                }
            }
            CgFile::Kill => {
                if first != "1" {
                    return Err(Errno::ERANGE);
                }
                for pid in self.tasks.pids_under_cgroup(group) {
                    let sent = info(Signal::KILL, sig::SI_KERNEL.cast_signed(), 0, 0);
                    self.sys().send(Target::Process(pid), Signal::KILL, sent);
                }
            }
            CgFile::MaxDepth => self.group_mut(group)?.max_depth = groups_limit(first)?,
            CgFile::MaxDescendants => self.group_mut(group)?.max_descendants = groups_limit(first)?,
            CgFile::PidsMax => self.group_mut(group)?.pids_max = tasks_limit(first)?,
            CgFile::MemoryMax => {
                self.group_mut(group)?.memory_max = bytes(first)?;
                self.sys().count_group(group);
            }
            CgFile::MemoryHigh => {
                self.group_mut(group)?.memory_high = bytes(first)?;
                self.sys().count_group(group);
            }
            CgFile::MemoryLow => {
                self.group_mut(group)?.memory_low = Some(bytes(first)?.unwrap_or(u64::MAX));
            }
            CgFile::MemoryMin => {
                self.group_mut(group)?.memory_min = Some(bytes(first)?.unwrap_or(u64::MAX));
            }
            CgFile::SwapMax => self.group_mut(group)?.swap_max = bytes(first)?,
            CgFile::MemoryOomGroup => {
                self.group_mut(group)?.oom_group = switch(first).map_err(|_| Errno::EINVAL)?;
            }
            CgFile::CpuMax => {
                let quota = limit(first)?;
                let now = self.host.monotonic();
                let found = self.group_mut(group)?;
                let period = match (words.next(), words.next()) {
                    (Some(period), None) => period.parse().map_err(|_| Errno::EINVAL)?,
                    (None, _) => found.cpu_max.1,
                    (Some(_), Some(_)) => return Err(Errno::EINVAL),
                };
                let period = in_bounds(period, CPU_MAX_LEAST..=CPU_PERIOD_MOST)?;
                let quota = quota
                    .map(|quota| in_bounds(quota, CPU_MAX_LEAST..=u64::MAX / 1000))
                    .transpose()?;
                found.cpu_max = (quota, period);
                found.bandwidth.release(now);
                self.tasks.run_groups(now);
                for pid in self.tasks.pids_under_cgroup(group) {
                    self.sys().follow_group(pid);
                }
            }
            CgFile::CpuWeight => {
                let weight = first.parse().map_err(|_| Errno::EINVAL)?;
                let weight = in_bounds(weight, 1..=10_000).map_err(|_| Errno::ERANGE)?;
                self.group_mut(group)?.cpu_weight = u32::try_from(weight).expect("in bounds");
            }
            CgFile::CpuWeightNice => {
                let nice = first.parse().map_err(|_| Errno::EINVAL)?;
                self.group_mut(group)?.cpu_weight = weight_of(nice).ok_or(Errno::ERANGE)?;
            }
            // Threads of one process are in one group here.
            CgFile::Type if first == "threaded" => return Err(Errno::EOPNOTSUPP),
            CgFile::Dir
            | CgFile::Controllers
            | CgFile::Events
            | CgFile::Stat
            | CgFile::Threads
            | CgFile::Type
            | CgFile::CpuStat
            | CgFile::MemoryCurrent
            | CgFile::MemoryEvents
            | CgFile::MemoryEventsLocal
            | CgFile::MemoryPeak
            | CgFile::MemoryStat
            | CgFile::SwapCurrent
            | CgFile::PidsCurrent
            | CgFile::PidsEvents
            | CgFile::PidsPeak => return Err(Errno::EINVAL),
        }
        Ok(())
    }

    /// `oom_score_adj` of `pid`: lower than it was let be takes the right over resources.
    pub(super) fn set_oom_adj(&mut self, pid: Pid, data: &[u8]) -> Result<(), Errno> {
        let text = std::str::from_utf8(data).map_err(|_| Errno::EINVAL)?;
        let adj: i32 = text
            .trim_end_matches('\0')
            .trim()
            .parse()
            .map_err(|_| Errno::EINVAL)?;
        if !(-1000..=1000).contains(&adj) {
            return Err(Errno::EINVAL);
        }
        let may = self.cred().can(cap::SYS_RESOURCE);
        self.tasks.live(pid).ok_or(Errno::ESRCH)?;
        let process = self.tasks.get_mut(pid).ok_or(Errno::ESRCH)?;
        let least = process.oom_adj.1;
        if adj < least && !may {
            return Err(Errno::EACCES);
        }
        process.oom_adj = (adj, if may { adj } else { least });
        Ok(())
    }

    fn group_mut(&mut self, group: u32) -> Result<&mut Group, Errno> {
        self.tasks.cgroups.get_mut(group).ok_or(Errno::ENODEV)
    }
}
