//! Handlers for system-wide facts: identity, memory, randomness, and clocks.

use super::{Cx, SysResult, count};
use crate::abi::{ClockId, Sysinfo, Timespec, Timeval, Timezone, Utsname};
use crate::identity;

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
            ClockId::ProcessCputime | ClockId::ThreadCputime => {
                elapsed(self.host.monotonic(), self.proc().start)
            }
        }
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

/// A `utsname` field: the text, NUL-padded to 65 bytes.
fn uts_field(text: &str) -> [u8; 65] {
    let mut field = [0; 65];
    field[..text.len()].copy_from_slice(text.as_bytes());
    field
}

fn elapsed(now: Timespec, since: Timespec) -> Timespec {
    let nanos = (now.tv_sec - since.tv_sec) * 1_000_000_000 + (now.tv_nsec - since.tv_nsec);
    let nanos = nanos.max(0);
    Timespec {
        tv_sec: nanos / 1_000_000_000,
        tv_nsec: nanos % 1_000_000_000,
    }
}
