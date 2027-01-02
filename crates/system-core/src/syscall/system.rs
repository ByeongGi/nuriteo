//! Handlers for system-wide facts: identity, memory, randomness, and clocks.

use std::rc::Rc;

use super::{Cx, SysResult, count};
use crate::abi::clock;
use crate::abi::signal as sig;
use crate::abi::{ClockId, Errno, Gid, Sysinfo, Timespec, Timeval, Timezone, Tms, Utsname};
use crate::file::Opener;
use crate::file::bell::BellKey;
use crate::identity;
use crate::socket::netif::Conf;
use crate::task::caps::cap;
use crate::task::control::Target;
use crate::task::settings::{Setting, numbers};
use crate::task::signal::{Signal, info};
use crate::task::userns::{IdKind, UserNsRef};
use crate::task::{Pid, TaskId, coredump};
use crate::time::{add, ticks};
use crate::vfs::Change;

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

/// The longest host or domain name: a field of `utsname` less its terminator.
const NAME_MAX: usize = 64;
const SYSLOG_READ_ALL: i32 = 3;
const SYSLOG_READ_CLEAR: i32 = 4;
const SYSLOG_CLEAR: i32 = 5;
const SYSLOG_CONSOLE_LEVEL: i32 = 8;
const SYSLOG_SIZE_BUFFER: i32 = 10;
/// The size `syslog` reports for the log buffer.
const LOG_BUFFER: i64 = 1 << 14;
const RUSAGE_SELF: i32 = 0;
const RUSAGE_CHILDREN: i32 = -1;
const RUSAGE_THREAD: i32 = 1;

/// A name as a field of `utsname`.
fn uts_bytes(name: &[u8]) -> [u8; 65] {
    let mut field = [0; 65];
    field[..name.len()].copy_from_slice(name);
    field
}

impl Cx<'_> {
    pub(super) fn uname(&mut self, out: &mut [u8]) -> SysResult {
        let names = self.me().ns.uts.names.borrow();
        Utsname {
            sysname: uts_field(identity::SYSNAME),
            nodename: uts_bytes(&names[0]),
            release: uts_field(identity::RELEASE),
            version: uts_field(identity::VERSION),
            machine: uts_field(identity::MACHINE),
            domainname: uts_bytes(&names[1]),
        }
        .encode(out);
        Ok(0)
    }

    /// `sethostname` (`which` 0) and `setdomainname` (1): the names of the UTS namespace the
    /// thread is in.
    pub(super) fn set_name(&mut self, which: usize, name: &[u8]) -> SysResult {
        if !self.cred().can_in(&self.me().ns.uts.owner, cap::SYS_ADMIN) {
            return Err(Errno::EPERM);
        }
        if name.len() > NAME_MAX {
            return Err(Errno::EINVAL);
        }
        self.me().ns.uts.names.borrow_mut()[which] = name.to_vec();
        self.vfs.watches.ring(BellKey::Name(which));
        Ok(0)
    }

    /// A write to a file under `/proc` that has settings: all of its values are changed, or none.
    /// Who opened the file was asked whether they may, so that what is changed is of the
    /// namespaces they were in, whoever writes.
    pub(super) fn change_setting(
        &mut self,
        change: Change,
        opener: &Opener,
        data: &[u8],
    ) -> Result<(), Errno> {
        match change {
            Change::Settings(settings) => {
                // The one setting that is below nothing, where it lets everyone do all.
                if let [Setting::PerfParanoid] = settings
                    && data.trim_ascii() == b"-1"
                {
                    self.tasks.settings.set(Setting::PerfParanoid, u64::MAX);
                    return Ok(());
                }
                let numbers = numbers(data, settings.len())?;
                let mut accepted = Vec::new();
                for (setting, number) in settings.iter().zip(numbers) {
                    accepted.push((*setting, setting.accept(number)?));
                }
                if let [(Setting::PortFirst, first), rest @ ..] = &accepted[..] {
                    let last = rest.first().map(|(_, last)| *last);
                    if *first > last.unwrap_or_else(|| self.setting(Setting::PortLast)) {
                        return Err(Errno::EINVAL);
                    }
                }
                for (setting, value) in accepted {
                    if setting.of_ipc() {
                        opener.spaces.ipc.settings.set(setting, value);
                    } else {
                        self.tasks.settings.set(setting, value);
                    }
                }
            }
            Change::UserLimit(setting) => {
                let value = setting.accept(numbers(data, 1)?[0])?;
                let ns = &opener.cred.user_ns;
                ns.set_limit(setting, &self.tasks.settings, value);
            }
            Change::UtsName(which) => {
                let name = data.split(|byte| matches!(byte, b'\n' | 0)).next();
                let name = name.unwrap_or_default();
                let name = &name[..name.len().min(NAME_MAX)];
                opener.spaces.uts.names.borrow_mut()[which] = name.to_vec();
                self.vfs.watches.ring(BellKey::Name(which));
            }
            Change::CoreFilter(pid) => {
                let filter = coredump::filter(data)?;
                self.tasks.live(pid).ok_or(Errno::ESRCH)?;
                let process = self.tasks.get_mut(pid).ok_or(Errno::ESRCH)?;
                process.core_filter = filter;
            }
            Change::OomAdj(pid) => self.set_oom_adj(pid, data)?,
            Change::CorePattern => self.tasks.core_pattern.set(data),
            // Files are in memory and nowhere else, so that there is nothing to forget.
            Change::DropCaches => {
                if !(1..=4).contains(&numbers(data, 1)?[0]) {
                    return Err(Errno::EINVAL);
                }
            }
            Change::PingGroups => {
                let user_ns = &opener.cred.user_ns;
                let known = |gid: &u64| {
                    let gid = u32::try_from(*gid).ok()?;
                    user_ns.known(IdKind::Group, gid)
                };
                let groups = &opener.spaces.net.ping_groups;
                let range = match numbers(data, 2)?.as_slice() {
                    [first, last] => known(first).zip(known(last)),
                    [first, ..] => known(first).map(|first| (first, groups.get().1)),
                    [] => None,
                };
                let (first, last) = range.ok_or(Errno::EINVAL)?;
                // One that ends before it begins has no group in it, and is always the same.
                groups.set(if last < first { (1, 0) } else { (first, last) });
            }
            Change::Conf(v4, of, file) => {
                let value = numbers(data, 1)?[0];
                Conf::default().set(v4, file, value)?;
                let everyone = Conf::for_everyone(v4, file);
                let change = |conf: &mut Conf| {
                    conf.set(v4, file, value).expect("it was accepted");
                };
                (opener.spaces.net).configure(of, change, everyone)?;
            }
            Change::LastPid => {
                let last = numbers(data, 1)?[0];
                let last = u32::try_from(last).map_err(|_| Errno::EINVAL)?;
                if u64::from(last) >= self.setting(Setting::PidMax) {
                    return Err(Errno::EINVAL);
                }
                self.tasks.set_last_id(&opener.pid_ns, last);
            }
            Change::IdMap(pid, kind) => {
                let ns = self.user_ns_of(pid)?;
                let cred = self.cred();
                // A program with more rights than who opened it may have been given it to
                // write to, as its standard output.
                if !cred.can_in(&ns, cap::SYS_ADMIN) || !opener.cred.can_in(&ns, cap::SYS_ADMIN) {
                    return Err(Errno::EPERM);
                }
                let set_id = match kind {
                    IdKind::User => cap::SETUID,
                    IdKind::Group => cap::SETGID,
                };
                let parent = ns.parent().ok_or(Errno::EPERM)?;
                let able = cred.can_in(parent, set_id) && opener.cred.can_in(parent, set_id);
                let writer = (cred.uid, cred.gid);
                ns.write_map(kind, data, writer, &cred.user_ns, able)?;
            }
            Change::Setgroups(pid) => {
                let ns = self.user_ns_of(pid)?;
                if !opener.cred.can_in(&ns, cap::SYS_ADMIN) {
                    return Err(Errno::EPERM);
                }
                ns.set_setgroups(data)?;
            }
            Change::Clocks(pid) => self.set_clocks(pid, opener, data)?,
            // As Linux `comm_write`: of the writer's own process, and what is too long is cut.
            Change::Comm(pid, task) => {
                let entry = self.tasks.task_mut(task).ok_or(Errno::ESRCH)?;
                if pid != self.pid {
                    return Err(Errno::EINVAL);
                }
                let name = data.split(|byte| *byte == 0).next().unwrap_or_default();
                entry.comm = Some(name[..name.len().min(15)].to_vec());
            }
        }
        Ok(())
    }

    fn user_ns_of(&self, pid: Pid) -> Result<UserNsRef, Errno> {
        let process = self.tasks.live(pid).ok_or(Errno::ESRCH)?;
        Ok(process.cred.user_ns.clone())
    }

    /// A write to `/proc/<pid>/timens_offsets`: lines of a clock, by name or number, and the
    /// seconds and nanoseconds it is ahead. Once a process is in the namespace the clocks stay.
    fn set_clocks(&self, pid: Pid, opener: &Opener, data: &[u8]) -> Result<(), Errno> {
        self.tasks.live(pid).ok_or(Errno::ESRCH)?;
        let ns = Rc::clone(&self.tasks.spaces_of(pid).time_children);
        let text = crate::task::userns::written(data)?;
        let mut asked = Vec::new();
        for line in text.trim_end_matches('\n').split('\n') {
            let fields: Vec<&str> = line.split_ascii_whitespace().collect();
            let [clock, seconds, nanos] = fields[..] else {
                return Err(Errno::EINVAL);
            };
            let clock = match clock {
                "monotonic" | "1" => &ns.monotonic,
                "boottime" | "7" => &ns.boottime,
                _ => return Err(Errno::EINVAL),
            };
            let by = Timespec {
                tv_sec: seconds.parse().map_err(|_| Errno::EINVAL)?,
                tv_nsec: nanos.parse().map_err(|_| Errno::EINVAL)?,
            };
            if !(0..1_000_000_000).contains(&by.tv_nsec) {
                return Err(Errno::EINVAL);
            }
            asked.push((clock, by));
        }
        if !opener.cred.can_in(&ns.owner, cap::SYS_TIME) {
            return Err(Errno::EPERM);
        }
        // Neither clock may be before zero, or so far ahead that it ends.
        let now = self.host.monotonic().tv_sec;
        for (_, by) in &asked {
            if !(0..=i64::MAX / 2_000_000_000).contains(&now.saturating_add(by.tv_sec)) {
                return Err(Errno::ERANGE);
            }
        }
        if ns.entered.get() {
            return Err(Errno::EACCES);
        }
        for (clock, by) in asked {
            clock.set(by);
        }
        Ok(())
    }

    /// `personality`: the previous one; `0xffffffff` only asks.
    pub(super) fn personality(&mut self, persona: u32) -> SysResult {
        let process = self.proc_mut();
        let old = process.personality;
        if persona != u32::MAX {
            process.personality = persona;
        }
        Ok(i64::from(old))
    }

    /// `syslog`. No message arrives after boot, so the read that waits for one returns 0.
    pub(super) fn syslog(&mut self, action: i32, buf: &mut [u8]) -> SysResult {
        let open_to_all = matches!(action, SYSLOG_READ_ALL | SYSLOG_SIZE_BUFFER);
        // Linux asks who calls before it looks at what is asked.
        if !open_to_all && !self.cred().can(cap::SYSLOG) && !self.cred().can(cap::SYS_ADMIN) {
            return Err(Errno::EPERM);
        }
        if !(0..=SYSLOG_SIZE_BUFFER).contains(&action) {
            return Err(Errno::EINVAL);
        }
        match action {
            SYSLOG_READ_ALL | SYSLOG_READ_CLEAR => {
                // The newest messages that fit, as Linux.
                let log = &self.vfs.log;
                let from = log.len().saturating_sub(buf.len());
                let copied = log.len() - from;
                buf[..copied].copy_from_slice(&log[from..]);
                if action == SYSLOG_READ_CLEAR {
                    self.vfs.log.clear();
                }
                Ok(count(copied))
            }
            SYSLOG_CLEAR => {
                self.vfs.log.clear();
                Ok(0)
            }
            // The level arrives where the length does.
            SYSLOG_CONSOLE_LEVEL if !(1..=8).contains(&buf.len()) => Err(Errno::EINVAL),
            SYSLOG_SIZE_BUFFER => Ok(LOG_BUFFER),
            _ => Ok(0),
        }
    }

    /// The thread waits in its runner (1), runs again (0), or runs no more and is about to end
    /// (2). One that waits is as a call that is parked, to `/proc`,
    /// the CPU clock and the load averages.
    pub(super) fn asleep(&mut self, asleep: i32) -> SysResult {
        if asleep == 2 {
            self.me_mut().leaving = true;
            return Ok(0);
        }
        let asleep = asleep != 0;
        let now = self.host.monotonic();
        self.tasks.count_load(now);
        self.me_mut().asleep = asleep;
        let clock = &mut self.me_mut().cpu;
        if asleep {
            clock.park(now);
        } else {
            clock.resume(now);
        }
        Ok(0)
    }

    /// The id of the calling thread, the same in every PID namespace, or whether the thread
    /// with such an id is still there.
    pub(super) fn task_lives(&mut self, task: i32) -> SysResult {
        match u32::try_from(task).map_err(|_| Errno::EINVAL)? {
            0 => Ok(i64::from(self.task.as_u32())),
            id => Ok(i64::from(self.tasks.task(TaskId::from_raw(id)).is_some())),
        }
    }

    /// `getrusage`. The kernel counts no faults: there are the two CPU times, `ru_maxrss` is
    /// what the runner told of, and the rest is zero.
    pub(super) fn getrusage(&mut self, who: i32, out: &mut [u8]) -> SysResult {
        let now = self.host.monotonic();
        // `ru_nvcsw`: the times a thread gave up the CPU, which here is to wait in a call.
        const RU_NVCSW: usize = 128;
        const RU_MAXRSS: usize = 32;
        let (used, waits) = match who {
            RUSAGE_SELF => {
                let process = self.proc();
                let threads = process
                    .tasks
                    .iter()
                    .filter_map(|task| self.tasks.task(*task));
                let waits = threads.map(|task| task.cpu.parks).sum::<u64>() + process.ended_parks;
                (self.tasks.cpu_time(process, now), waits)
            }
            RUSAGE_CHILDREN => (self.proc().children_cpu, 0),
            RUSAGE_THREAD => (self.me().cpu.used(now), self.me().cpu.parks),
            _ => return Err(Errno::EINVAL),
        };
        out.fill(0);
        for (out, time) in out.chunks_exact_mut(16).zip([used.user(), used.system]) {
            out[..8].copy_from_slice(&time.tv_sec.to_le_bytes());
            out[8..].copy_from_slice(&(time.tv_nsec / 1000).to_le_bytes());
        }
        out[RU_NVCSW..RU_NVCSW + 8].copy_from_slice(&waits.to_le_bytes());
        let resident = match who {
            RUSAGE_CHILDREN => self.proc().children_max_resident,
            _ => self.proc().max_resident,
        };
        out[RU_MAXRSS..RU_MAXRSS + 8].copy_from_slice(&(resident / 1024).to_le_bytes());
        Ok(0)
    }

    /// `reboot`, as Linux answers it in a container: the commands that stop a machine end
    /// every process. Nothing starts them again: that is the host's to do.
    pub(super) fn reboot(&mut self, magic: u32, magic2: u32, cmd: u32) -> SysResult {
        const MAGIC: u32 = 0xfee1_dead;
        const MAGIC2: [u32; 4] = [672_274_793, 85_072_278, 369_367_448, 537_993_216];
        const CAD_OFF: u32 = 0;
        const CAD_ON: u32 = 0x89ab_cdef;
        const RESTART: u32 = 0x0123_4567;
        const HALT: u32 = 0xcdef_0123;
        const POWER_OFF: u32 = 0x4321_fedc;
        const RESTART2: u32 = 0xa1b2_c3d4;
        if !self.cred().can_in(&self.proc().pid_ns.owner, cap::SYS_BOOT) {
            return Err(Errno::EPERM);
        }
        if magic != MAGIC || !MAGIC2.contains(&magic2) {
            return Err(Errno::EINVAL);
        }
        match cmd {
            // Ctrl-Alt-Del has no key here to mean anything.
            CAD_OFF | CAD_ON => Ok(0),
            // In a PID namespace it is the namespace that goes down: its init ends as if
            // killed, by SIGHUP for a restart and by SIGINT for a halt, which is how whoever
            // waits for it learns what was asked.
            RESTART | RESTART2 | HALT | POWER_OFF if !self.proc().pid_ns.is_boot() => {
                let ns = std::rc::Rc::clone(&self.proc().pid_ns);
                let signal = if matches!(cmd, RESTART | RESTART2) {
                    Signal::HUP
                } else {
                    Signal::INT
                };
                if let Some(init) = ns.init() {
                    let status = crate::task::ExitStatus::Signaled(signal);
                    self.sys().exit(Pid::new(init), status);
                }
                Ok(0)
            }
            RESTART | RESTART2 | HALT | POWER_OFF => {
                let all: Vec<Pid> = self.tasks.processes().map(|process| process.pid).collect();
                for pid in all.into_iter().filter(|pid| *pid != Pid::INIT) {
                    let sent = info(Signal::KILL, sig::SI_KERNEL.cast_signed(), 0, 0);
                    self.sys().send(Target::Process(pid), Signal::KILL, sent);
                }
                Ok(0)
            }
            _ => Err(Errno::EINVAL),
        }
    }

    /// `swapon` and `swapoff`: nothing is a swap area.
    pub(super) fn swap(&mut self) -> SysResult {
        if self.cred().can(cap::SYS_ADMIN) {
            Err(Errno::EINVAL)
        } else {
            Err(Errno::EPERM)
        }
    }

    pub(super) fn sysinfo(&mut self, out: &mut [u8]) -> SysResult {
        let info = self.system_info();
        let up = add(info.uptime, self.ahead(ClockId::Boottime));
        let uptime = up.tv_sec + i64::from(up.tv_nsec != 0);
        Sysinfo {
            uptime,
            loads: info.load.map(crate::vfs::fixed_load),
            totalram: info.memory,
            freeram: info.free(),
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

    /// How far the caller's time namespace has the clock ahead of the machine's.
    pub(super) fn ahead(&self, clock: ClockId) -> Timespec {
        let ns = &self.me().ns.time;
        match clock {
            ClockId::Boottime => ns.boottime.get(),
            ClockId::Monotonic | ClockId::MonotonicRaw | ClockId::MonotonicCoarse => {
                ns.monotonic.get()
            }
            _ => Timespec::default(),
        }
    }

    /// [`Cx::ahead`] of the clock with the number `clock`, for a time on it.
    pub(super) fn ahead_of(&self, clock: i32) -> Timespec {
        match clock.cast_unsigned() {
            clock::CLOCK_MONOTONIC => self.ahead(ClockId::Monotonic),
            clock::CLOCK_BOOTTIME | clock::CLOCK_BOOTTIME_ALARM => self.ahead(ClockId::Boottime),
            _ => Timespec::default(),
        }
    }

    fn clock(&self, clock: ClockId) -> Timespec {
        match clock {
            ClockId::Realtime | ClockId::RealtimeCoarse | ClockId::Tai => self.now(),
            ClockId::Monotonic
            | ClockId::MonotonicRaw
            | ClockId::MonotonicCoarse
            | ClockId::Boottime => add(self.host.monotonic(), self.ahead(clock)),
            ClockId::ProcessCputime => {
                let now = self.host.monotonic();
                self.tasks.cpu_time(self.proc(), now).total
            }
            ClockId::ThreadCputime => self.me().cpu.used(self.host.monotonic()).total,
        }
    }

    /// `times`: the caller's and its waited-for children's CPU time in `USER_HZ` ticks, and
    /// the ticks since boot.
    pub(super) fn times(&mut self, buf: Option<&mut [u8]>) -> SysResult {
        let now = self.host.monotonic();
        if let Some(out) = buf {
            let own = self.tasks.cpu_time(self.proc(), now);
            let children = self.proc().children_cpu;
            Tms {
                tms_utime: ticks(own.user()),
                tms_stime: ticks(own.system),
                tms_cutime: ticks(children.user()),
                tms_cstime: ticks(children.system),
            }
            .encode(out);
        }
        Ok(ticks(now))
    }

    pub(super) fn getgroups(&mut self, size: i32, list: &mut [u8]) -> SysResult {
        let cred = self.cred();
        let groups = cred.groups.as_slice().iter();
        let groups: Vec<u32> = groups.map(|gid| self.gid_out(*gid)).collect();
        getgroups(&groups, size, list)
    }

    /// The CPU time a clock `clock_getcpuclockid` or `pthread_getcpuclockid` gave counts: the
    /// complement of a process or a thread, and below it which time of it (Linux
    /// `posix_cpu_clock_get`).
    fn cpu_clock(&self, id: i32) -> Result<Timespec, Errno> {
        const KIND: i32 = 3;
        const PER_THREAD: i32 = 4;
        const USED: i32 = 0;
        const USER: i32 = 1;
        const SCHEDULED: i32 = 2;
        let now = self.host.monotonic();
        let of = self.pid_in((!(id >> 3)).cast_unsigned());
        let used = if id & PER_THREAD == 0 {
            let process = match of {
                0 => self.proc(),
                _ if of == self.task.as_u32() => self.proc(),
                _ => self.tasks.get(Pid::new(of)).ok_or(Errno::EINVAL)?,
            };
            self.tasks.cpu_time(process, now)
        } else {
            let task = TaskId::from_raw(of);
            match of {
                0 => self.me().cpu.used(now),
                _ if self.tasks.pid_of(task) != Some(self.pid) => return Err(Errno::EINVAL),
                _ => self.tasks.task(task).ok_or(Errno::EINVAL)?.cpu.used(now),
            }
        };
        match id & KIND {
            USED | SCHEDULED => Ok(used.total),
            USER => Ok(used.user()),
            // The clock of a device, by its descriptor: there is none.
            _ => Err(Errno::EINVAL),
        }
    }

    pub(super) fn clock_gettime(&mut self, clock: i32, out: &mut [u8]) -> SysResult {
        let now = if clock < 0 {
            self.cpu_clock(clock)?
        } else {
            self.clock(ClockId::decode(i64::from(clock))?)
        };
        now.encode(out);
        Ok(0)
    }

    pub(super) fn clock_getres(&mut self, clock: i32, out: Option<&mut [u8]>) -> SysResult {
        if clock < 0 {
            self.cpu_clock(clock)?;
            if let Some(out) = out {
                HIGH_RES.encode(out);
            }
            return Ok(0);
        }
        let res = match ClockId::decode(i64::from(clock))? {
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
            let now = self.now();
            Timeval {
                tv_sec: now.tv_sec,
                tv_usec: now.tv_nsec / 1000,
            }
            .encode(out);
        }
        if let Some(out) = tz {
            let (tz_minuteswest, tz_dsttime) = self.vfs.clock.zone;
            Timezone {
                tz_minuteswest,
                tz_dsttime,
            }
            .encode(out);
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
