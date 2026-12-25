//! Handlers for system-wide facts: identity, memory, randomness, and clocks.

use super::{Cx, SysResult, count};
use crate::abi::{ClockId, Errno, Gid, Sysinfo, Timespec, Timeval, Timezone, Tms, Utsname};
use crate::identity;
use crate::time::ticks;

/// Resolution of the high-resolution clocks.
const HIGH_RES: Timespec = Timespec {
    tv_sec: 0,
    tv_nsec: 1,
};
/// Resolution of the coarse clocks: one tick of a 1000 Hz kernel, as the reference kernel reports.
const COARSE_RES: Timespec = Timespec {
    tv_sec: 0,
    tv_nsec: 1_000_000,
};

impl Cx<'_> {
    pub(super) fn uname(&mut self, out: &mut [u8]) -> SysResult {
        Utsname {
            sysname: uts_field(identity::SYSNAME),
            nodename: uts_field(identity::NODENAME),
            release: uts_field(identity::RELEASE),
            version: uts_field(identity::VERSION),
            machine: uts_field(identity::MACHINE),
            domainname: uts_field(identity::DOMAINNAME),
        }
        .encode(out);
        Ok(0)
    }

    pub(super) fn sysinfo(&mut self, out: &mut [u8]) -> SysResult {
        let info = self.system_info();
        let uptime = info.uptime.tv_sec + i64::from(info.uptime.tv_nsec != 0);
        Sysinfo {
            uptime,
            loads: [0; 3],
            totalram: info.memory,
            freeram: info.memory.saturating_sub(info.used),
            sharedram: info.used,
            bufferram: 0,
            totalswap: 0,
            freeswap: 0,
            procs: u16::try_from(info.processes).unwrap_or(u16::MAX),
            pad: 0,
            totalhigh: 0,
            freehigh: 0,
            mem_unit: 1,
        }
        .encode(out);
        Ok(0)
    }

    pub(super) fn getrandom(&mut self, buf: &mut [u8]) -> SysResult {
        self.fill_random(buf);
        Ok(count(buf.len()))
    }

    fn clock(&self, clock: ClockId) -> Timespec {
        match clock {
            ClockId::Realtime | ClockId::RealtimeCoarse | ClockId::Tai => self.host.now(),
            ClockId::Monotonic
            | ClockId::MonotonicRaw
            | ClockId::MonotonicCoarse
            | ClockId::Boottime => self.host.monotonic(),
            ClockId::ProcessCputime => self.tasks.cpu_time(self.proc(), self.host.monotonic()),
            ClockId::ThreadCputime => self.me().cpu.used(self.host.monotonic()),
        }
    }

    /// `times`: the caller's and its waited-for children's CPU time in `USER_HZ` ticks, and
    /// the ticks since boot. The kernel splits no system time out of the CPU clock, so
    /// `tms_stime` and `tms_cstime` are zero.
    pub(super) fn times(&mut self, buf: Option<&mut [u8]>) -> SysResult {
        let now = self.host.monotonic();
        if let Some(out) = buf {
            Tms {
                tms_utime: ticks(self.tasks.cpu_time(self.proc(), now)),
                tms_stime: 0,
                tms_cutime: ticks(self.proc().children_cpu),
                tms_cstime: 0,
            }
            .encode(out);
        }
        Ok(ticks(now))
    }

    pub(super) fn getgroups(&mut self, size: i32, list: &mut [u8]) -> SysResult {
        getgroups(self.cred().groups.as_slice(), size, list)
    }

    pub(super) fn clock_gettime(&mut self, clock: ClockId, out: &mut [u8]) -> SysResult {
        self.clock(clock).encode(out);
        Ok(0)
    }

    pub(super) fn clock_getres(&mut self, clock: ClockId, out: Option<&mut [u8]>) -> SysResult {
        let res = match clock {
            ClockId::RealtimeCoarse | ClockId::MonotonicCoarse => COARSE_RES,
            _ => HIGH_RES,
        };
        if let Some(out) = out {
            res.encode(out);
        }
        Ok(0)
    }

    pub(super) fn gettimeofday(
        &mut self,
        tv: Option<&mut [u8]>,
        tz: Option<&mut [u8]>,
    ) -> SysResult {
        if let Some(out) = tv {
            let now = self.host.now();
            Timeval {
                tv_sec: now.tv_sec,
                tv_usec: now.tv_nsec / 1000,
            }
            .encode(out);
        }
        if let Some(out) = tz {
            Timezone::default().encode(out);
        }
        Ok(0)
    }
}

/// Linux `getgroups`: `size` 0 asks for the count; a list too small for every group is
/// `EINVAL`.
fn getgroups(groups: &[u32], size: i32, list: &mut [u8]) -> SysResult {
    let wanted = usize::try_from(size).map_err(|_| Errno::EINVAL)?;
    if wanted != 0 {
        if wanted < groups.len() {
            return Err(Errno::EINVAL);
        }
        for (gid, out) in groups.iter().zip(list.chunks_exact_mut(Gid::SIZE)) {
            Gid { gid: *gid }.encode(out);
        }
    }
    Ok(count(groups.len()))
}

/// A `utsname` field: the text, NUL-padded to 65 bytes.
fn uts_field(text: &str) -> [u8; 65] {
    let mut field = [0; 65];
    field[..text.len()].copy_from_slice(text.as_bytes());
    field
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn getgroups_counts_copies_and_rejects_a_short_list() {
        let mut list = [0; 8];
        assert_eq!(getgroups(&[5, 7], 0, &mut []), Ok(2));
        assert_eq!(getgroups(&[5, 7], 1, &mut list[..4]), Err(Errno::EINVAL));
        assert_eq!(getgroups(&[5, 7], -1, &mut []), Err(Errno::EINVAL));
        assert_eq!(getgroups(&[5, 7], 2, &mut list), Ok(2));
        assert_eq!(list, [5, 0, 0, 0, 7, 0, 0, 0]);
        assert_eq!(getgroups(&[], 4, &mut [0; 16]), Ok(0));
    }
}
