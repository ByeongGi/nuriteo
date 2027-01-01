//! Core dumps: when the end of a process by a signal leaves one, what the file is called, and
//! how the threads come to a stop for it.
//!
//! The kernel has neither the memory nor the registers of a program, so the process does not
//! end at once. Each of its threads comes to the kernel with its registers as one that is traced
//! does (`task/ptrace.rs`), and stays. When the last is there, the runner of the thread the
//! signal was for writes the file, and says so; then the process ends.

use std::cell::RefCell;

use super::control::Sys;
use super::ptrace::Desk;
use super::signal::{DefaultAction, Signal};
use super::{ExitStatus, ImageKind, Pid, TaskId, Tasks};
use crate::abi::{Errno, Siginfo, Timespec, rlimit};
use crate::wait::WaitKey;

/// `/proc/sys/kernel/core_pattern` holds one byte less.
const PATTERN_SIZE: usize = 128;
/// Linux writes no core when the limit is below a page.
const LEAST: u64 = 4096;
/// How long the threads are waited for: one that does something a signal does not cut short is
/// left out of the core rather than keeping the process from its end.
const PATIENCE: Timespec = Timespec {
    tv_sec: 5,
    tv_nsec: 0,
};

/// `kernel.core_pattern`.
#[derive(Debug)]
pub(crate) struct Pattern(RefCell<Vec<u8>>);

impl Default for Pattern {
    fn default() -> Self {
        Self(RefCell::new(b"core".to_vec()))
    }
}

impl Pattern {
    pub(crate) fn get(&self) -> Vec<u8> {
        self.0.borrow().clone()
    }

    pub(crate) fn set(&self, text: &[u8]) {
        let line = text.split(|byte| matches!(byte, b'\n' | 0)).next();
        let line = line.unwrap_or_default();
        *self.0.borrow_mut() = line[..line.len().min(PATTERN_SIZE - 1)].to_vec();
    }
}

/// A process that ends as soon as its core is written.
#[derive(Debug)]
pub(crate) struct Dump {
    pub(crate) signal: Signal,
    pub(crate) sent: Siginfo,
    /// The thread the signal was for, whose runner writes the file.
    pub(crate) task: TaskId,
    /// When it no longer waits for the other threads.
    pub(crate) until: Timespec,
}

impl Tasks {
    /// The dump the process of `task` ends with.
    pub(crate) fn dump_of(&self, task: TaskId) -> Option<&Dump> {
        self.get(self.pid_of(task)?)?.dump.as_deref()
    }
}

impl Sys<'_> {
    /// Ends `pid` by `signal`, which `task` got as `sent`: with a core first when that is the
    /// signal's action and the process may have one.
    pub(crate) fn die(&mut self, pid: Pid, task: TaskId, signal: Signal, sent: Siginfo) {
        if !self.leaves_core(pid, signal) {
            self.exit(pid, ExitStatus::Signaled(signal));
            return;
        }
        let until = crate::time::add(self.host.monotonic(), PATIENCE);
        let process = self.tasks.get_mut(pid).expect("it lives");
        // The first signal is what it ends by.
        if process.dump.is_none() {
            process.dump = Some(Box::new(Dump {
                signal,
                sent,
                task,
                until,
            }));
            for task in process.tasks.clone() {
                self.tasks.trace.call_in(task);
            }
        }
        self.settle(pid);
    }

    fn leaves_core(&self, pid: Pid, signal: Signal) -> bool {
        let pattern = self.tasks.core_pattern.0.borrow();
        self.tasks.live(pid).is_some_and(|process| {
            let limit = process.limits.get(rlimit::RLIMIT_CORE);
            signal.default_action() == DefaultAction::Core
                && process.image.kind == ImageKind::Elf
                && process.dumpable
                && limit.is_some_and(|limit| limit.rlim_cur >= LEAST)
                // A pipe to a program is not supported.
                && !matches!(pattern.first(), None | Some(b'|'))
        })
    }

    /// Whether every thread of the process `task` dumps is where it can be looked into, or
    /// will not be. Another thread that comes has the dumping one ask again.
    pub(super) fn all_in(&mut self, task: TaskId) -> bool {
        let Some(dump) = self.tasks.dump_of(task) else {
            return false;
        };
        let (dumper, until) = (dump.task, dump.until);
        if dumper != task {
            self.waits.fire(WaitKey::Signal(dumper));
            return false;
        }
        let pid = self.tasks.pid_of(task).expect("it has a dump");
        let process = self.tasks.get(pid).expect("it has a dump");
        self.host.monotonic() >= until
            || process.tasks.iter().all(|other| {
                *other == task
                    || self.tasks.trace.desk(*other).is_some_and(Desk::is_here)
                    || !self.may_suspend(*other)
            })
    }

    /// Ends the process `task` belongs to, whose core is `written` or could not be.
    pub(crate) fn dumped(&mut self, task: TaskId, written: bool) {
        let Some(pid) = self.tasks.pid_of(task) else {
            return;
        };
        let Some(dump) = self.tasks.get_mut(pid).and_then(|it| it.dump.take()) else {
            return;
        };
        let status = if written {
            ExitStatus::Dumped(dump.signal)
        } else {
            ExitStatus::Signaled(dump.signal)
        };
        self.exit(pid, status);
    }
}

/// What of a process's memory is in its core unless it says otherwise: its own, what it shares
/// with others, and the first page of an ELF file it maps. Linux `MMF_DUMP_FILTER_DEFAULT`.
pub(crate) const FILTER: u32 = 0x33;
/// The bits there are, those of memory that is not here too.
const FILTERS: u32 = 0x1ff;

/// The number written to `coredump_filter`: hexadecimal after `0x`, octal after `0`.
pub(crate) fn filter(data: &[u8]) -> Result<u32, Errno> {
    let text = std::str::from_utf8(data).map_err(|_| Errno::EINVAL)?;
    let text = text.trim_matches(|it: char| it == '\0' || it.is_ascii_whitespace());
    let (digits, radix) = match text.strip_prefix("0x").or_else(|| text.strip_prefix("0X")) {
        Some(digits) => (digits, 16),
        None if text.len() > 1 && text.starts_with('0') => (&text[1..], 8),
        None => (text, 10),
    };
    let number = u32::from_str_radix(digits, radix).map_err(|_| Errno::EINVAL)?;
    Ok(number & FILTERS)
}
