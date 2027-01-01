//! `membarrier`, and the waiting for the other threads of a program it is made of.
//!
//! A thread of a riscv64 program looks at its signal word every so many instructions and comes
//! to the kernel when it is raised, and that is a full memory barrier on both sides: the word,
//! the request and the reply are atomics of the host. A thread that waits in a call has passed
//! one before, and passes another before it runs on. So the word of the others is raised, and
//! the caller waits until each has made a call.

use super::{CallResult, Cx, Stop};
use crate::abi::{Errno, MembarrierArgs};
use crate::task::{ImageKind, Pid, TaskId};
use crate::wait::{Resume, Slot, WaitKey};

const QUERY: i32 = 0;
const GLOBAL: u32 = 1 << 0;
const GLOBAL_EXPEDITED: u32 = 1 << 1;
const REGISTER_GLOBAL_EXPEDITED: u32 = 1 << 2;
const PRIVATE_EXPEDITED: u32 = 1 << 3;
const REGISTER_PRIVATE_EXPEDITED: u32 = 1 << 4;
const PRIVATE_EXPEDITED_SYNC_CORE: u32 = 1 << 5;
const REGISTER_PRIVATE_EXPEDITED_SYNC_CORE: u32 = 1 << 6;
const GET_REGISTRATIONS: u32 = 1 << 9;
/// Linux has two more where it has restartable sequences.
const COMMANDS: u32 = GLOBAL
    | GLOBAL_EXPEDITED
    | REGISTER_GLOBAL_EXPEDITED
    | PRIVATE_EXPEDITED
    | REGISTER_PRIVATE_EXPEDITED
    | PRIVATE_EXPEDITED_SYNC_CORE
    | REGISTER_PRIVATE_EXPEDITED_SYNC_CORE
    | GET_REGISTRATIONS;

impl Cx<'_> {
    pub(super) fn membarrier(&mut self, a: &MembarrierArgs) -> CallResult {
        if self.proc().image.kind != ImageKind::Elf {
            return Err(Errno::ENOSYS.into());
        }
        // `MEMBARRIER_CMD_FLAG_CPU` is for restartable sequences alone.
        if a.flags != 0 {
            return Err(Errno::EINVAL.into());
        }
        if a.cmd == QUERY {
            return Ok(i64::from(COMMANDS));
        }
        let command = a.cmd.cast_unsigned();
        match command {
            GLOBAL => self.barrier(|_, _| true),
            // Its own threads are among them when it is registered itself.
            GLOBAL_EXPEDITED => {
                self.barrier(|_, registered| registered & REGISTER_GLOBAL_EXPEDITED != 0)
            }
            PRIVATE_EXPEDITED | PRIVATE_EXPEDITED_SYNC_CORE => {
                // Each command to register is the bit after the one it is for.
                if self.proc().barriers & (command << 1) == 0 {
                    return Err(Errno::EPERM.into());
                }
                self.own_barrier()
            }
            REGISTER_GLOBAL_EXPEDITED
            | REGISTER_PRIVATE_EXPEDITED
            | REGISTER_PRIVATE_EXPEDITED_SYNC_CORE => {
                self.proc_mut().barriers |= command;
                Ok(0)
            }
            GET_REGISTRATIONS => Ok(i64::from(self.proc().barriers)),
            _ => Err(Errno::EINVAL.into()),
        }
    }

    /// `nuriteo_barrier`: the other threads of the process.
    pub(super) fn own_barrier(&mut self) -> CallResult {
        let own = self.pid;
        self.barrier(|pid, _| pid == own)
    }

    /// Waits until every other thread of the processes that are `meant`, by their pid and what
    /// they registered for, has come out of its program once.
    fn barrier(&mut self, meant: impl Fn(Pid, u32) -> bool) -> CallResult {
        let ticket = match self.state.resume {
            Resume::Fenced { ticket } => ticket,
            _ => self.raise_fences(meant),
        };
        if self.tasks.owes_fence(ticket) {
            self.state.resume = Resume::Fenced { ticket };
            return Err(Stop::Block(vec![WaitKey::Fence]));
        }
        Ok(0)
    }

    fn raise_fences(&mut self, meant: impl Fn(Pid, u32) -> bool) -> u64 {
        let ticket = self.tasks.next_fence();
        let met: Vec<(Pid, Vec<TaskId>)> = self
            .tasks
            .processes()
            .filter(|process| process.image.kind == ImageKind::Elf && !process.is_zombie())
            .filter(|process| meant(process.pid, process.barriers))
            .map(|process| (process.pid, process.tasks.clone()))
            .collect();
        for (pid, tasks) in met {
            let mut any = false;
            for task in tasks {
                if task == self.task || self.waits.is_parked(task, Slot::Sync) {
                    continue;
                }
                let entry = self.tasks.task_mut(task).expect("live tasks exist");
                // One that sleeps in its runner calls the kernel before it goes on.
                if entry.asleep {
                    continue;
                }
                entry.fence.get_or_insert(ticket);
                any = true;
            }
            if any {
                self.sys().settle(pid);
            }
        }
        ticket
    }
}
