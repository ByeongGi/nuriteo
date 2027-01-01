//! `perf_event_open`: software counters of one thread, read through their descriptor.
//!
//! The kernel counts what it knows of a thread: the time it ran and the times it parked. The
//! instructions a program ran, its cache misses and the like are its processor's to count, and
//! here that is an emulator in the program's runner: those events are `ENOENT`, as on a Linux
//! machine whose processor offers no counters.

use std::cell::RefCell;
use std::rc::Rc;

use super::{Cx, SysResult, count};
use crate::abi::{Cloexec, Errno, OpenFlags, open};
use crate::file::FileKind;
use crate::file::perf::{Counter, Reading, Source};
use crate::task::TaskId;
use crate::task::caps::cap;

/// `PERF_ATTR_SIZE_VER0`, the shortest `struct perf_event_attr`.
const ATTR_SHORTEST: usize = 64;
const PAGE: usize = 4096;
const TYPE_SOFTWARE: u32 = 1;
const FLAG_FD_NO_GROUP: u32 = 1;
const FLAG_FD_CLOEXEC: u32 = 8;
const FORMAT_TOTAL_TIME_ENABLED: u64 = 1;
const FORMAT_TOTAL_TIME_RUNNING: u64 = 2;
const FORMAT_ID: u64 = 4;
/// The `disabled` bit of the attribute's flags.
const ATTR_DISABLED: u64 = 1;

/// What `PERF_COUNT_SW_*` number `config` counts here.
fn software(config: u64) -> Option<Source> {
    match config {
        // CPU_CLOCK and TASK_CLOCK.
        0 | 1 => Some(Source::Clock),
        // CONTEXT_SWITCHES.
        3 => Some(Source::Switches),
        // PAGE_FAULTS, CPU_MIGRATIONS, PAGE_FAULTS_MIN, PAGE_FAULTS_MAJ, ALIGNMENT_FAULTS,
        // EMULATION_FAULTS and DUMMY: nothing of the kind happens to a thread here.
        2 | 4..=9 => Some(Source::Nothing),
        _ => None,
    }
}

fn word(bytes: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(bytes[at..at + 8].try_into().expect("eight bytes"))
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
        if flags & !(FLAG_FD_NO_GROUP | FLAG_FD_CLOEXEC) != 0 {
            return Err(Errno::EINVAL);
        }
        if attr.len() < ATTR_SHORTEST || attr.len() > PAGE {
            return Err(Errno::E2BIG);
        }
        let kind = u32::from_le_bytes(attr[..4].try_into().expect("four bytes"));
        let (config, period) = (word(attr, 8), word(attr, 16));
        let (read_format, bits) = (word(attr, 32), word(attr, 40));
        if read_format & !(FORMAT_TOTAL_TIME_ENABLED | FORMAT_TOTAL_TIME_RUNNING | FORMAT_ID) != 0 {
            return Err(Errno::EINVAL);
        }
        // A counter of every thread on a processor is the administrator's.
        if pid == -1 {
            return Err(if cpu < 0 {
                Errno::EINVAL
            } else {
                Errno::EACCES
            });
        }
        let task = match u32::try_from(pid) {
            Ok(0) => self.task,
            Ok(tid) => TaskId::from_raw(tid),
            Err(_) => return Err(Errno::EINVAL),
        };
        let target = self.tasks.task(task).ok_or(Errno::ESRCH)?.pid;
        let cred = self.cred();
        let theirs = &self.tasks.get(target).ok_or(Errno::ESRCH)?.cred;
        if target != self.pid && theirs.uid != cred.uid && !cred.can(cap::SYS_ADMIN) {
            return Err(Errno::EACCES);
        }
        if group_fd != -1 && flags & FLAG_FD_NO_GROUP == 0 {
            return Err(Errno::EINVAL);
        }
        let source = if kind == TYPE_SOFTWARE {
            software(config).ok_or(Errno::ENOENT)?
        } else {
            return Err(Errno::ENOENT);
        };
        // Samples go to a buffer the program maps, which there is none of.
        if period != 0 {
            return Err(Errno::EOPNOTSUPP);
        }
        let now = self.perf_reading(task, source).ok_or(Errno::ESRCH)?;
        let id = self.new_file_id().0;
        let enabled = bits & ATTR_DISABLED == 0;
        let counter = Counter::new(task, source, read_format, id, enabled, now);
        let cloexec = if flags & FLAG_FD_CLOEXEC == 0 {
            Cloexec::Keep
        } else {
            Cloexec::Close
        };
        self.install(
            FileKind::Perf(Rc::new(RefCell::new(counter))),
            OpenFlags::from_bits(open::O_RDWR),
            cloexec,
        )
    }

    /// What `source` counts of `task` by now; `None` once the thread ended.
    fn perf_reading(&self, task: TaskId, source: Source) -> Option<Reading> {
        let cpu = &self.tasks.task(task)?.cpu;
        let ran = cpu.used(self.host.monotonic()).total;
        let nanos = u64::try_from(ran.tv_sec).unwrap_or(0) * 1_000_000_000
            + u64::try_from(ran.tv_nsec).unwrap_or(0);
        Some((
            match source {
                Source::Clock => nanos,
                Source::Switches => cpu.parks,
                Source::Nothing => 0,
            },
            nanos,
        ))
    }

    /// Brings `counter` up to now, and returns it for the caller to read or change.
    pub(super) fn perf_seen<'c>(
        &self,
        counter: &'c RefCell<Counter>,
    ) -> std::cell::RefMut<'c, Counter> {
        let mut counter = counter.borrow_mut();
        let now = self.perf_reading(counter.task, counter.source);
        counter.see(now);
        counter
    }

    /// `read`: the count, then what the read format asked for.
    pub(super) fn perf_read(
        &self,
        counter: &RefCell<Counter>,
        bufs: &mut [&mut [u8]],
    ) -> SysResult {
        let counter = self.perf_seen(counter);
        let (value, time) = counter.value();
        let mut words = vec![value];
        // A thread's counter is counting whenever the thread runs: both times are that one.
        for format in [FORMAT_TOTAL_TIME_ENABLED, FORMAT_TOTAL_TIME_RUNNING] {
            if counter.read_format & format != 0 {
                words.push(time);
            }
        }
        if counter.read_format & FORMAT_ID != 0 {
            words.push(counter.id);
        }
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
}
