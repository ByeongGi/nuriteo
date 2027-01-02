//! `perf_event_open`: counters and samples of threads, read through their descriptor or the
//! memory it is mapped to. What becomes of them as threads run is in `task/perf.rs`.
//!
//! The kernel knows how long a thread ran and how often it parked, and its runner says how many
//! instructions it ran. What a processor alone would know, as its caches and branches, is
//! `ENOENT`, as on a Linux machine whose processor does not count it.

use std::cell::RefCell;
use std::rc::Rc;

use super::{Cx, SysResult, count};
use crate::abi::{Cloexec, Errno, Fd, OpenFlags, open};
use crate::file::FileKind;
use crate::file::perf::{Attr, Buffer, Event, Source, bit, sample};
use crate::task::caps::cap;
use crate::task::control::Sys;
use crate::task::perf::EventRef;
use crate::task::settings::Setting;
use crate::task::{ImageKind, TaskId};

const PAGE: u64 = 4096;
const TYPE_HARDWARE: u32 = 0;
const TYPE_SOFTWARE: u32 = 1;
const FLAG_FD_NO_GROUP: u32 = 1;
const FLAG_FD_OUTPUT: u32 = 2;
const FLAG_PID_CGROUP: u32 = 4;
const FLAG_FD_CLOEXEC: u32 = 8;
/// `PERF_IOC_FLAG_GROUP`.
const WHOLE_GROUP: i64 = 1;

/// What an event of this type and number counts here.
fn source(attr: &Attr) -> Option<Source> {
    match (attr.kind, attr.config) {
        // CPU_CLOCK and TASK_CLOCK.
        (TYPE_SOFTWARE, 0 | 1) => Some(Source::Clock),
        // CONTEXT_SWITCHES.
        (TYPE_SOFTWARE, 3) => Some(Source::Switches),
        // PAGE_FAULTS, CPU_MIGRATIONS, PAGE_FAULTS_MIN, PAGE_FAULTS_MAJ, ALIGNMENT_FAULTS,
        // EMULATION_FAULTS and DUMMY: nothing of the kind happens to a thread here.
        (TYPE_SOFTWARE, 2 | 4..=9) => Some(Source::Nothing),
        // CPU_CYCLES and INSTRUCTIONS: the emulator's `cycle` register is `instret`.
        (TYPE_HARDWARE, 0 | 1) => Some(Source::Instructions),
        _ => None,
    }
}

impl Cx<'_> {
    pub(super) fn perf_event_open(
        &mut self,
        attr: &[u8],
        pid: i32,
        cpu: i32,
        group_fd: i32,
        flags: u32,
    ) -> SysResult {
        if flags & !(FLAG_FD_NO_GROUP | FLAG_FD_OUTPUT | FLAG_PID_CGROUP | FLAG_FD_CLOEXEC) != 0 {
            return Err(Errno::EINVAL);
        }
        let mut attr = Attr::parse(attr)?;
        let trusted = self.cred().can(cap::PERFMON) || self.cred().can(cap::SYS_ADMIN);
        // `-1`, which lets everyone do all, is kept as the highest number.
        let paranoid = self.setting(Setting::PerfParanoid).cast_signed();
        if paranoid > 1 && !trusted && !attr.has(bit::EXCLUDE_KERNEL) {
            return Err(Errno::EACCES);
        }
        self.check_period(&attr, attr.period)?;
        if flags & FLAG_PID_CGROUP != 0 {
            return Err(if pid == -1 || cpu == -1 {
                Errno::EINVAL
            } else {
                Errno::EOPNOTSUPP
            });
        }
        let named = if group_fd == -1 {
            None
        } else {
            let fd = u32::try_from(group_fd).map_err(|_| Errno::EBADF)?;
            Some(self.perf_event(Fd::new(fd))?)
        };
        let leader = named.clone().filter(|_| flags & FLAG_FD_NO_GROUP == 0);
        let task = match pid {
            -1 => None,
            0 => Some(self.task),
            _ => {
                let tid = u32::try_from(pid).map_err(|_| Errno::ESRCH)?;
                let task = TaskId::from_raw(tid);
                self.tasks.task(task).ok_or(Errno::ESRCH)?;
                Some(task)
            }
        };
        let cpu = match u32::try_from(cpu) {
            Ok(cpu) if cpu < self.host.cpu_count() => Some(cpu),
            Err(_) if cpu == -1 && task.is_some() => None,
            _ => return Err(Errno::EINVAL),
        };
        let inherits = attr.has(bit::INHERIT);
        if let Some(leader) = leader.as_ref().filter(|_| task.is_some())
            && leader.borrow().attr.has(bit::INHERIT) != inherits
        {
            return Err(Errno::EINVAL);
        }
        let source = self.perf_source(&attr, task)?;
        self.may_count(task, trusted, paranoid)?;
        if let Some(leader) = &leader {
            let first = Sys::perf_group(leader).first().cloned();
            let of = leader.borrow();
            let same = |one: &Event| one.threads.first().map(|thread| thread.task) == task;
            if !first.is_some_and(|first| Rc::ptr_eq(&first, leader))
                || of.cpu != cpu
                || of.everyone != task.is_none()
                || !of.everyone && !same(&of)
                || attr.has(bit::EXCLUSIVE | bit::PINNED)
                || clock_of(&of.attr) != clock_of(&attr)
            {
                return Err(Errno::EINVAL);
            }
        }
        if attr.sample & sample::CALLCHAIN != 0 {
            let most = self.setting(Setting::PerfStack);
            if u64::from(attr.depth) > most {
                return Err(Errno::EOVERFLOW);
            }
            if attr.depth == 0 {
                attr.depth = u16::try_from(most).unwrap_or(u16::MAX);
            }
        }
        let id = self.new_file_id();
        let opener = (self.task, self.pid);
        let event = Event::new(id, attr, source, opener, cpu, task.is_none());
        let event: EventRef = Rc::new(RefCell::new(event));
        if flags & FLAG_FD_OUTPUT != 0
            && let Some(output) = &named
        {
            redirect(&event, output)?;
        }
        let counted = match task {
            Some(task) => vec![task],
            None => self.tasks.task_ids(),
        };
        self.tasks.perf.add(Rc::clone(&event));
        for task in counted {
            self.sys().perf_follow(&event, task);
        }
        let group = match &leader {
            Some(leader) => Rc::clone(&leader.borrow().group),
            None => Rc::default(),
        };
        group.borrow_mut().push(Rc::downgrade(&event));
        event.borrow_mut().group = group;
        let members = Sys::perf_group(&event);
        self.sys().perf_change(&members, || ());
        let cloexec = if flags & FLAG_FD_CLOEXEC == 0 {
            Cloexec::Keep
        } else {
            Cloexec::Close
        };
        let kind = FileKind::Perf(Rc::clone(&event));
        let opened = self.install(kind, OpenFlags::from_bits(open::O_RDWR), cloexec);
        if opened.is_err() {
            event.borrow_mut().open = false;
            self.sys().perf_closed(&event);
        }
        opened
    }

    /// Whether samples may be `period` apart, or taken as often a second.
    fn check_period(&self, attr: &Attr, period: u64) -> Result<(), Errno> {
        let fits = if attr.has(bit::FREQ) {
            period <= self.setting(Setting::PerfSampleRate)
        } else {
            period.cast_signed() >= 0
        };
        if fits { Ok(()) } else { Err(Errno::EINVAL) }
    }

    fn perf_source(&self, attr: &Attr, task: Option<TaskId>) -> Result<Source, Errno> {
        let source = source(attr).ok_or(Errno::ENOENT)?;
        if source == Source::Instructions {
            // Only the runners of riscv64 programs count.
            let process = task.and_then(|task| self.tasks.get(self.tasks.pid_of(task)?));
            if process.is_some_and(|process| process.image.kind != ImageKind::Elf) {
                return Err(Errno::ENOENT);
            }
            if attr.has(bit::PRECISE) {
                return Err(Errno::EOPNOTSUPP);
            }
        }
        if attr.sample & !sample::ALL != 0 {
            return Err(Errno::EOPNOTSUPP);
        }
        // The kernel sees a thread park, and not from where.
        if attr.samples() && source == Source::Switches {
            return Err(Errno::EOPNOTSUPP);
        }
        if attr.has(bit::INHERIT)
            && !attr.has(bit::INHERIT_THREAD)
            && attr.sample & sample::READ != 0
        {
            return Err(Errno::EINVAL);
        }
        Ok(source)
    }

    /// Whether the caller may count `task`, or with `None` whatever runs on a processor.
    fn may_count(&self, task: Option<TaskId>, trusted: bool, paranoid: i64) -> Result<(), Errno> {
        if trusted {
            return Ok(());
        }
        let Some(task) = task else {
            return if paranoid > 0 {
                Err(Errno::EACCES)
            } else {
                Ok(())
            };
        };
        // As Linux `ptrace_may_access` has it: not one that gained rights as it started either.
        let target = self.tasks.pid_of(task).ok_or(Errno::ESRCH)?;
        if target == self.pid {
            return Ok(());
        }
        self.may_access_process(target)
            .map_err(|errno| match errno {
                Errno::EPERM => Errno::EACCES,
                other => other,
            })
    }

    fn perf_event(&self, fd: Fd) -> Result<EventRef, Errno> {
        match &self.file(fd)?.kind {
            FileKind::Perf(event) => Ok(Rc::clone(event)),
            _ => Err(Errno::EBADF),
        }
    }

    /// `read`: what the read format asked for.
    pub(super) fn perf_read(&mut self, event: &EventRef, bufs: &mut [&mut [u8]]) -> SysResult {
        let words = self.sys().perf_words(event);
        let bytes: Vec<u8> = words.iter().flat_map(|word| word.to_le_bytes()).collect();
        if bufs.iter().map(|buf| buf.len()).sum::<usize>() < bytes.len() {
            return Err(Errno::ENOSPC);
        }
        let mut rest = &bytes[..];
        for buf in bufs.iter_mut() {
            let n = rest.len().min(buf.len());
            buf[..n].copy_from_slice(&rest[..n]);
            rest = &rest[n..];
        }
        Ok(count(bytes.len()))
    }

    /// `PERF_EVENT_IOC_ENABLE` and `DISABLE`, of the event or its whole group.
    pub(super) fn perf_enable(&mut self, event: &EventRef, flags: i64, on: bool) -> SysResult {
        let group = Sys::perf_group(event);
        self.sys().perf_change(&group, || {
            for other in &group {
                if flags & WHOLE_GROUP != 0 || Rc::ptr_eq(other, event) {
                    other.borrow_mut().enabled = on;
                }
            }
        });
        Ok(0)
    }

    /// `PERF_EVENT_IOC_RESET`.
    pub(super) fn perf_reset(&mut self, event: &EventRef, flags: i64) -> SysResult {
        for other in Sys::perf_group(event) {
            if flags & WHOLE_GROUP != 0 || Rc::ptr_eq(&other, event) {
                self.sys().perf_bank(&other);
                other.borrow_mut().reset();
            }
        }
        Ok(0)
    }

    /// `PERF_EVENT_IOC_REFRESH`: enabled for `more` samples.
    pub(super) fn perf_refresh(&mut self, event: &EventRef, more: i64) -> SysResult {
        {
            let mut event = event.borrow_mut();
            if event.attr.has(bit::INHERIT) || !event.attr.samples() {
                return Err(Errno::EINVAL);
            }
            let left = event.left.unwrap_or(0);
            let left = i64::from(left).saturating_add(more);
            event.left = u32::try_from(left).ok().filter(|left| *left > 0);
        }
        self.perf_enable(event, 0, true)
    }

    /// `PERF_EVENT_IOC_PERIOD`.
    pub(super) fn perf_period(&mut self, event: &EventRef, period: &[u8]) -> SysResult {
        let period = u64::from_le_bytes(period.try_into().map_err(|_| Errno::EINVAL)?);
        let attr = event.borrow().attr;
        if !attr.samples() || period == 0 {
            return Err(Errno::EINVAL);
        }
        self.check_period(&attr, period)?;
        let group = Sys::perf_group(event);
        self.sys().perf_change(&group, || {
            let mut event = event.borrow_mut();
            event.attr.period = period;
            event.clear_due();
        });
        Ok(0)
    }

    /// `PERF_EVENT_IOC_SET_OUTPUT`: the records of `event` go where those of `fd` do, or with
    /// -1 nowhere.
    pub(super) fn perf_output(&mut self, event: &EventRef, fd: i64) -> SysResult {
        if fd == -1 {
            if event.borrow().mapped {
                return Err(Errno::EINVAL);
            }
            event.borrow_mut().buffer = None;
            return Ok(0);
        }
        let fd = u32::try_from(fd).map_err(|_| Errno::EBADF)?;
        let output = self.perf_event(Fd::new(fd))?;
        redirect(event, &output).map(|()| 0)
    }

    /// `prctl` `PR_TASK_PERF_EVENTS_ENABLE` and `DISABLE`: every event the caller opened.
    pub(super) fn perf_enable_own(&mut self, on: bool) -> SysResult {
        let me = self.task;
        for event in self.tasks.perf.pick(|event| event.opener == me) {
            self.perf_enable(&event, 0, on)?;
        }
        Ok(0)
    }

    /// `nuriteo_perf_map`: the caller's runner made memory for the records of `fd`.
    pub(super) fn perf_map(&mut self, fd: Fd, addr: i64, length: i64) -> SysResult {
        let event = self.perf_event(fd)?;
        let invalid = |_| Errno::EINVAL;
        let addr = u64::try_from(addr).map_err(invalid)?;
        let length = u64::try_from(length).map_err(invalid)?;
        let size = length.checked_sub(PAGE).ok_or(Errno::EINVAL)?;
        if !size.is_multiple_of(PAGE) || size != 0 && !size.is_power_of_two() {
            return Err(Errno::EINVAL);
        }
        let pid = self.pid;
        let mut event = event.borrow_mut();
        // Linux has no buffer that every processor writes to at once.
        if event.attr.has(bit::INHERIT) && event.cpu.is_none() || event.buffer.is_some() {
            return Err(Errno::EINVAL);
        }
        event.buffer = Some(Rc::new(RefCell::new(Buffer::new(pid, addr, size))));
        event.mapped = true;
        Ok(0)
    }

    /// `nuriteo_perf_work`: what the caller's runner is to do.
    pub(super) fn perf_work(&mut self, after: i64, all: bool, out: &mut [u8]) -> SysResult {
        let (pid, task) = (self.pid, self.task);
        let plan = self.tasks.perf.plan(task);
        self.me_mut().perf_plan = plan;
        let after = after.cast_unsigned();
        let buffers = self.tasks.perf.buffers(pid);
        let next = buffers.iter().map(|buffer| buffer.borrow());
        let next = next
            .filter(|buffer| buffer.addr > after && (all || buffer.look))
            .map(|buffer| [buffer.addr, buffer.size, buffer.head])
            .next();
        let [addr, size, head] = next.unwrap_or_default();
        let maps = std::mem::take(&mut self.me_mut().perf_maps);
        let words = [
            plan.nanos,
            plan.instructions,
            addr,
            size,
            head,
            u64::from(maps),
            plan.depth,
        ];
        for (out, word) in out.chunks_exact_mut(8).zip(words) {
            out.copy_from_slice(&word.to_le_bytes());
        }
        self.sys().settle(pid);
        Ok(0)
    }

    /// `nuriteo_perf_take`: records for the memory at `addr`.
    pub(super) fn perf_take(&mut self, addr: i64, tail: i64, out: &mut [u8]) -> SysResult {
        let pid = self.pid;
        let addr = addr.cast_unsigned();
        let buffers = self.tasks.perf.buffers(pid);
        let found = buffers.iter().find(|buffer| buffer.borrow().addr == addr);
        let buffer = found.ok_or(Errno::EINVAL)?;
        let taken = buffer.borrow_mut().take(tail.cast_unsigned(), out);
        self.sys().settle(pid);
        Ok(count(taken))
    }
}

/// The clock an event says the time by.
fn clock_of(attr: &Attr) -> Option<i32> {
    attr.has(bit::USE_CLOCKID).then_some(attr.clock)
}

/// The records of `event` go where those of `output` do.
fn redirect(event: &EventRef, output: &EventRef) -> Result<(), Errno> {
    if Rc::ptr_eq(event, output) {
        return Err(Errno::EINVAL);
    }
    let mut event = event.borrow_mut();
    let output = output.borrow();
    if event.cpu != output.cpu || clock_of(&event.attr) != clock_of(&output.attr) || event.mapped {
        return Err(Errno::EINVAL);
    }
    event.buffer = Some(output.buffer.clone().ok_or(Errno::EINVAL)?);
    Ok(())
}
