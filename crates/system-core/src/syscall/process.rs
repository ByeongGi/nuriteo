//! Handlers for per-process state: working directory, umask, resource limits, and CPU affinity.

use super::{Cx, SysResult, count};
use crate::abi::{Errno, Mode, Rlimit, rlimit};
use crate::task::{NR_OPEN, Pid};

impl Cx<'_> {
    pub(super) fn getcwd(&mut self, buf: &mut [u8]) -> SysResult {
        let path = self.walker().path_of(self.proc().cwd)?;
        if path.len() + 1 > buf.len() {
            return Err(Errno::ERANGE);
        }
        buf[..path.len()].copy_from_slice(&path);
        buf[path.len()] = 0;
        Ok(count(path.len() + 1))
    }

    pub(super) fn umask(&mut self, mask: Mode) -> i64 {
        let old = std::mem::replace(&mut self.proc_mut().umask, Mode::new(mask.bits() & 0o777));
        i64::from(old.bits())
    }

    /// The process a pid argument names: `0` is the caller.
    fn target(&self, pid: i32) -> Result<Pid, Errno> {
        if pid == 0 {
            return Ok(self.pid);
        }
        let pid = Pid::new(u32::try_from(pid).map_err(|_| Errno::ESRCH)?);
        self.tasks.get(pid).map(|_| pid).ok_or(Errno::ESRCH)
    }

    /// `prlimit64`; `getrlimit` and `setrlimit` call it for the caller.
    pub(super) fn prlimit(
        &mut self,
        pid: i32,
        resource: u32,
        new: Option<Rlimit>,
        old: Option<&mut [u8]>,
    ) -> SysResult {
        let pid = self.target(pid)?;
        let process = self.tasks.get_mut(pid).expect("target checked the pid");
        let current = process.limits.get(resource).ok_or(Errno::EINVAL)?;
        if let Some(new) = new {
            if new.rlim_cur > new.rlim_max {
                return Err(Errno::EINVAL);
            }
            if resource == rlimit::RLIMIT_NOFILE && new.rlim_max > NR_OPEN {
                return Err(Errno::EPERM);
            }
            if new.rlim_max > current.rlim_max {
                return Err(Errno::EPERM);
            }
        }
        if let Some(out) = old {
            current.encode(out);
        }
        if let Some(new) = new {
            process.limits.set(resource, new);
        }
        Ok(0)
    }

    pub(super) fn sched_getaffinity(&mut self, pid: i32, mask: &mut [u8]) -> SysResult {
        self.target(pid)?;
        let cpus = usize::try_from(self.host.cpu_count()).expect("u32 fits in usize");
        if mask.len() * 8 < cpus || !mask.len().is_multiple_of(8) {
            return Err(Errno::EINVAL);
        }
        let size = cpus.div_ceil(64) * 8;
        let written = mask.len().min(size);
        mask[..written].fill(0);
        for cpu in 0..cpus.min(written * 8) {
            mask[cpu / 8] |= 1 << (cpu % 8);
        }
        Ok(count(written))
    }
}
