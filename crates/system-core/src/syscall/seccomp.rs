//! `seccomp`, and the question a runner asks of every call a thread with a seccomp mode makes.
//!
//! The kernel keeps the mode and the filters; the runner has the call as the program made it
//! (the number and arguments of its own architecture), so it brings each call here as a
//! `struct seccomp_data` before it makes it and does what the answer says.

use std::rc::Rc;

use super::{Cx, SysResult};
use crate::abi::{Errno, Siginfo};
use crate::task::caps::cap;
use crate::task::seccomp::{DATA_SIZE, Filter, Seccomp, ret};
use crate::task::signal::Signal;
use crate::task::{ExitStatus, TaskId};

const SET_MODE_STRICT: u32 = 0;
const SET_MODE_FILTER: u32 = 1;
const GET_ACTION_AVAIL: u32 = 2;
const FLAG_TSYNC: u32 = 1;
const FLAG_LOG: u32 = 2;
const FLAG_SPEC_ALLOW: u32 = 4;
/// `SYS_SECCOMP`, the `si_code` of the `SIGSYS` a filter sends.
const SYS_SECCOMP: i32 = 1;
const MAX_ERRNO: u32 = 4095;
/// What strict mode lets through: `read`, `write`, `exit` and `rt_sigreturn`.
const STRICT_CALLS: [u32; 4] = [
    crate::abi::nr::READ,
    crate::abi::nr::WRITE,
    crate::abi::nr::EXIT,
    crate::abi::nr::RT_SIGRETURN,
];

impl Cx<'_> {
    pub(super) fn seccomp(&mut self, operation: u32, flags: u32, args: &[u8]) -> SysResult {
        match operation {
            SET_MODE_STRICT if flags == 0 && args.is_empty() => self.seccomp_strict(),
            SET_MODE_FILTER => self.seccomp_filter(flags, args),
            GET_ACTION_AVAIL if flags == 0 => {
                let action: [u8; 4] = args.try_into().map_err(|_| Errno::EFAULT)?;
                let known = [
                    ret::KILL_PROCESS,
                    ret::KILL_THREAD,
                    ret::TRAP,
                    ret::ERRNO,
                    ret::TRACE,
                    ret::LOG,
                    ret::ALLOW,
                ];
                if known.contains(&u32::from_le_bytes(action)) {
                    Ok(0)
                } else {
                    Err(Errno::EOPNOTSUPP)
                }
            }
            _ => Err(Errno::EINVAL),
        }
    }

    /// `SECCOMP_SET_MODE_STRICT`, and `prctl(PR_SET_SECCOMP, SECCOMP_MODE_STRICT)`.
    pub(super) fn seccomp_strict(&mut self) -> SysResult {
        let me = self.me_mut();
        if matches!(me.seccomp, Seccomp::Filter(_)) {
            return Err(Errno::EINVAL);
        }
        me.seccomp = Seccomp::Strict;
        Ok(0)
    }

    fn seccomp_filter(&mut self, flags: u32, program: &[u8]) -> SysResult {
        // A listener would need a second process to answer for this one's calls.
        if flags & !(FLAG_TSYNC | FLAG_LOG | FLAG_SPEC_ALLOW) != 0 {
            return Err(Errno::EINVAL);
        }
        if program.is_empty() || !program.len().is_multiple_of(8) {
            return Err(Errno::EINVAL);
        }
        let cred = self.cred().clone();
        if !cred.caps.no_new_privs && !cred.can_here(cap::SYS_ADMIN) {
            return Err(Errno::EACCES);
        }
        let mine = self.me().seccomp.clone();
        let filter = Rc::new(Filter::new(program, mine.newest().cloned())?);
        if matches!(mine, Seccomp::Strict) {
            return Err(Errno::EINVAL);
        }
        let threads: Vec<TaskId> = if flags & FLAG_TSYNC == 0 {
            vec![self.task]
        } else {
            self.proc().tasks.clone()
        };
        // Every thread takes the caller's filters, or none does: the first that has some of
        // its own, or is in strict mode, is named.
        let apart = threads.iter().find(|thread| {
            let other = self.tasks.task(**thread).expect("live tasks exist");
            **thread != self.task && !other.seccomp.may_follow(&mine)
        });
        if let Some(thread) = apart {
            return Ok(i64::from(thread.as_u32()));
        }
        // A thread that gets the filters gains no privilege from now on either, when the
        // caller does not.
        let bound = cred.caps.no_new_privs;
        for thread in threads {
            let entry = self.tasks.task_mut(thread).expect("live tasks exist");
            entry.seccomp = Seccomp::Filter(Rc::clone(&filter));
            if let Some(own) = entry.cred.as_mut().filter(|_| bound) {
                own.caps.no_new_privs = true;
            }
        }
        if bound && flags & FLAG_TSYNC != 0 {
            self.proc_mut().cred.caps.no_new_privs = true;
        }
        Ok(0)
    }

    /// What the caller's mode says of the call `data` describes.
    pub(super) fn seccomp_check(&mut self, data: &[u8]) -> SysResult {
        let data: &[u8; DATA_SIZE] = data.try_into().map_err(|_| Errno::EINVAL)?;
        let number = u32::from_le_bytes(data[..4].try_into().expect("four bytes"));
        let verdict = match &self.me().seccomp {
            Seccomp::Off => ret::ALLOW,
            Seccomp::Strict if STRICT_CALLS.contains(&number) => ret::ALLOW,
            Seccomp::Strict => {
                self.end_thread(Signal::KILL);
                return Ok(0);
            }
            Seccomp::Filter(newest) => newest.verdict(data),
        };
        let detail = verdict & ret::DATA;
        let answer = match verdict & ret::ACTION {
            ret::ALLOW | ret::LOG => ret::ALLOW,
            ret::ERRNO => ret::ERRNO | detail.min(MAX_ERRNO),
            // Nobody traces, and nobody listens.
            ret::TRACE | ret::USER_NOTIF => ret::ERRNO | Errno::ENOSYS.as_raw().unsigned_abs(),
            ret::TRAP => {
                self.force(Signal::SYS, refused(data, detail));
                ret::TRAP
            }
            ret::KILL_THREAD => {
                self.end_thread(Signal::SYS);
                return Ok(0);
            }
            // SECCOMP_RET_KILL_PROCESS, and what no kernel knows.
            _ => {
                let (pid, task) = (self.pid, self.task);
                self.sys()
                    .die(pid, task, Signal::SYS, refused(data, detail));
                // With a core to write it lives on until its runner looks at its signals.
                ret::TRAP
            }
        };
        Ok(i64::from(answer))
    }

    /// Ends the calling thread alone; its process, when it was the last, ends by `signal`.
    fn end_thread(&mut self, signal: Signal) {
        let task = self.task;
        self.sys().end_task(task, ExitStatus::Signaled(signal));
    }
}

/// The `SIGSYS` of a refused call: `si_call_addr`, `si_syscall` and `si_arch` lie where the
/// sender's pid, uid and the value of a queued signal do.
fn refused(data: &[u8; DATA_SIZE], detail: u32) -> Siginfo {
    let word = |at: usize| u32::from_le_bytes(data[at..at + 4].try_into().expect("four bytes"));
    Siginfo {
        si_signo: Signal::SYS.raw(),
        si_errno: detail.cast_signed(),
        si_code: SYS_SECCOMP,
        si_pid: word(8).cast_signed(),
        si_uid: word(12),
        si_status: word(0).cast_signed(),
        si_value_high: word(4).cast_signed(),
        ..Siginfo::default()
    }
}
