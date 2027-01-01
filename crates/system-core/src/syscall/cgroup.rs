//! What a program does to the control groups: `mkdir` and `rmdir` under `/sys/fs/cgroup`, and
//! the settings written to a group's files. See [`crate::task::cgroup`].

use super::{Cx, SysResult};
use crate::abi::{Errno, signal as sig};
use crate::task::Pid;
use crate::task::cgroup::{CONTROLLERS, ROOT};
use crate::task::control::Target;
use crate::task::signal::{Signal, info};
use crate::vfs::{CgFile, MAY_EXEC, MAY_WRITE, Vnode};

/// A limit as it is written: a number, or `max` for none.
fn limit(word: &str) -> Result<Option<u64>, Errno> {
    if word == "max" {
        return Ok(None);
    }
    word.parse().map(Some).map_err(|_| Errno::EINVAL)
}

impl Cx<'_> {
    fn may_change_cgroups(&self, dir: Vnode) -> Result<(), Errno> {
        if self.walker().permits(dir, MAY_WRITE | MAY_EXEC) {
            Ok(())
        } else {
            Err(Errno::EACCES)
        }
    }

    pub(super) fn cgroup_mkdir(&mut self, dir: Vnode, group: u32, name: &[u8]) -> SysResult {
        self.may_change_cgroups(dir)?;
        self.tasks.cgroups.make(group, name)?;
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
        self.tasks.cgroups.remove(group);
        Ok(0)
    }

    /// A write to a file of the group: one setting, as text.
    pub(super) fn cgroup_write(
        &mut self,
        group: u32,
        file: CgFile,
        data: &[u8],
    ) -> Result<(), Errno> {
        let text = std::str::from_utf8(data).map_err(|_| Errno::EINVAL)?;
        let mut words = text.split_ascii_whitespace();
        let first = words.next().ok_or(Errno::EINVAL)?;
        if self.tasks.cgroups.get(group).is_none() {
            return Err(Errno::ENODEV);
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
                // One more task where it goes, unless it is under that limit already.
                let from = process.cgroup;
                let tasks = process.tasks.len().max(1) as u64;
                let groups = &self.tasks.cgroups;
                let full = groups.up_from(group).into_iter().any(|id| {
                    let limit = groups.get(id).and_then(|found| found.pids_max);
                    let inside = groups.is_within(from, id);
                    !inside
                        && limit.is_some_and(|limit| self.tasks.cgroup_tasks(id) + tasks > limit)
                });
                if full {
                    return Err(Errno::EAGAIN);
                }
                self.tasks.get_mut(pid).ok_or(Errno::ESRCH)?.cgroup = group;
                self.sys().follow_group(pid);
            }
            CgFile::SubtreeControl => {
                let mut bits = self
                    .tasks
                    .cgroups
                    .get(group)
                    .map_or(0, |found| found.subtree);
                for word in text.split_ascii_whitespace() {
                    let (on, name) = match word.split_at_checked(1) {
                        Some(("+", name)) => (true, name),
                        Some(("-", name)) => (false, name),
                        _ => return Err(Errno::EINVAL),
                    };
                    let (_, bit) = CONTROLLERS
                        .iter()
                        .find(|(known, _)| *known == name)
                        .ok_or(Errno::EINVAL)?;
                    bits = if on { bits | bit } else { bits & !bit };
                }
                self.group_mut(group)?.subtree = bits;
            }
            CgFile::Freeze => {
                self.group_mut(group)?.frozen = match first {
                    "0" => false,
                    "1" => true,
                    _ => return Err(Errno::ERANGE),
                };
                for pid in self.tasks.pids_under_cgroup(group) {
                    self.sys().follow_group(pid);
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
            CgFile::PidsMax => self.group_mut(group)?.pids_max = limit(first)?,
            CgFile::MemoryMax => self.group_mut(group)?.memory_max = limit(first)?,
            CgFile::CpuMax => {
                let quota = limit(first)?;
                let found = self.group_mut(group)?;
                let period = match words.next() {
                    Some(period) => period.parse().map_err(|_| Errno::EINVAL)?,
                    None => found.cpu_max.1,
                };
                if period == 0 {
                    return Err(Errno::EINVAL);
                }
                found.cpu_max = (quota, period);
            }
            CgFile::Dir
            | CgFile::Controllers
            | CgFile::Events
            | CgFile::Threads
            | CgFile::Type
            | CgFile::CpuStat
            | CgFile::MemoryCurrent
            | CgFile::PidsCurrent => return Err(Errno::EINVAL),
        }
        Ok(())
    }

    fn group_mut(&mut self, group: u32) -> Result<&mut crate::task::cgroup::Group, Errno> {
        self.tasks.cgroups.get_mut(group).ok_or(Errno::ENODEV)
    }
}
