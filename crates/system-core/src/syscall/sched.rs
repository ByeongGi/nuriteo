//! Scheduling: nice values, policies, CPU affinity.
//!
//! Nothing here changes when a task runs: the host's scheduler runs the workers. The calls
//! keep what a program sets and report it back, and refuse what Linux refuses, so that a
//! program that lowers its priority or pins a thread goes on as it would on Linux.

use super::{Cx, SysResult, count};
use crate::abi::{Errno, Timespec, rlimit};
use crate::task::caps::cap;
use crate::task::userns::IdKind;
use crate::task::{Pid, TaskId};

const PRIO_PROCESS: i32 = 0;
const PRIO_PGRP: i32 = 1;
const PRIO_USER: i32 = 2;
const IOPRIO_CLASS_SHIFT: u32 = 13;
const IOPRIO_CLASS_NONE: i32 = 0;
const IOPRIO_CLASS_RT: i32 = 1;
const IOPRIO_CLASS_BE: i32 = 2;
const IOPRIO_CLASS_IDLE: i32 = 3;
/// What a process that set none is taken to have where two are compared: best effort, level 4.
const IOPRIO_NORM: u16 = (2 << IOPRIO_CLASS_SHIFT) | 4;
const NICE_MIN: i32 = -20;
const NICE_MAX: i32 = 19;

const SCHED_OTHER: u32 = 0;
const SCHED_FIFO: u32 = 1;
const SCHED_RR: u32 = 2;
const SCHED_BATCH: u32 = 3;
const SCHED_IDLE: u32 = 5;
const SCHED_DEADLINE: u32 = 6;
const SCHED_RESET_ON_FORK: u32 = 0x4000_0000;
const RT_PRIORITY_MAX: i32 = 99;
/// The time slice `sched_rr_get_interval` reports, as Linux's default for `SCHED_RR`.
const RR_INTERVAL: Timespec = Timespec {
    tv_sec: 0,
    tv_nsec: 100_000_000,
};

/// The shortest runtime and the shortest and longest period of `SCHED_DEADLINE`, in
/// nanoseconds.
const DEADLINE_RUNTIME_MIN: u64 = 1024;
const DEADLINE_PERIOD: std::ops::RangeInclusive<u64> = 100_000..=(1 << 22) * 1000;
/// The share of a CPU, in 2^20ths, that the runtimes may take together: 95 %, as Linux
/// `sched_rt_runtime_us` leaves it.
const DEADLINE_SHARE: u64 = (950_000 << DEADLINE_SHIFT) / 1_000_000;
const DEADLINE_SHIFT: u32 = 20;

/// The time a `SCHED_DEADLINE` task asked for: `runtime` in each `period`, before `deadline`
/// of it is over.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct Deadline {
    runtime: u64,
    deadline: u64,
    period: u64,
}

impl Deadline {
    fn new(runtime: u64, deadline: u64, period: u64) -> Result<Self, Errno> {
        let period = if period == 0 { deadline } else { period };
        let ordered = runtime <= deadline && deadline <= period;
        if runtime < DEADLINE_RUNTIME_MIN || !ordered || !DEADLINE_PERIOD.contains(&period) {
            return Err(Errno::EINVAL);
        }
        Ok(Self {
            runtime,
            deadline,
            period,
        })
    }

    /// Its share of a CPU.
    fn share(self) -> u64 {
        (self.runtime << DEADLINE_SHIFT) / self.period
    }
}

/// How a task asked to be scheduled.
#[derive(Debug, Clone, Default)]
pub(crate) struct Sched {
    pub(crate) policy: u32,
    pub(crate) priority: i32,
    /// The CPUs the task asked to run on, as a bit set; `None` is all of them.
    pub(crate) affinity: Option<Vec<u8>>,
    /// `SCHED_RESET_ON_FORK`: what the task starts is scheduled as any other.
    pub(crate) reset: bool,
    /// The nice value, -20 to 19: kept and reported, with no effect on scheduling.
    pub(crate) nice: i32,
    /// The I/O priority `ioprio_set` gave: kept and reported, with no effect.
    pub(crate) ioprio: u16,
    /// The time of a `SCHED_DEADLINE` task.
    deadline: Option<Deadline>,
}

impl Sched {
    /// The processor the task is said to be on: the first it may run on.
    pub(crate) fn cpu(&self) -> u32 {
        let allowed = self.affinity.iter().flatten().enumerate();
        let first = allowed.into_iter().find(|(_, byte)| **byte != 0);
        first.map_or(0, |(index, byte)| {
            u32::try_from(index * 8).expect("a CPU number") + byte.trailing_zeros()
        })
    }

    /// Whether the task may start others: the time of a `SCHED_DEADLINE` task is its alone,
    /// so it does only with `SCHED_RESET_ON_FORK`.
    pub(crate) fn may_start(&self) -> bool {
        self.deadline.is_none() || self.reset
    }

    /// How a process or thread that the task starts is scheduled.
    pub(crate) fn inherited(&self) -> Self {
        if !self.reset {
            return self.clone();
        }
        let (policy, priority) = if realtime(self.policy) || self.deadline.is_some() {
            (SCHED_OTHER, 0)
        } else {
            (self.policy, self.priority)
        };
        Self {
            policy,
            priority,
            affinity: self.affinity.clone(),
            nice: self.nice.max(0),
            ioprio: self.ioprio,
            reset: false,
            deadline: None,
        }
    }
}

fn realtime(policy: u32) -> bool {
    matches!(policy, SCHED_FIFO | SCHED_RR)
}

impl Cx<'_> {
    /// The threads `which` and `who` name for `getpriority` and `setpriority`: one, or all of
    /// several processes.
    fn priority_targets(&self, which: i32, who: i32) -> Result<Vec<TaskId>, Errno> {
        let who = u32::try_from(who).map_err(|_| Errno::ESRCH)?;
        let me = self.proc();
        let found: Vec<Pid> = match which {
            PRIO_PROCESS if who == 0 => return Ok(vec![self.task]),
            PRIO_PROCESS => {
                let task = TaskId::from_raw(who);
                // One that ended is there until its parent waits for it.
                let there =
                    self.tasks.task(task).is_some() || self.tasks.get(Pid::new(who)).is_some();
                return if there {
                    Ok(vec![task])
                } else {
                    Err(Errno::ESRCH)
                };
            }
            PRIO_PGRP => self
                .tasks
                .group(if who == 0 { me.pgid } else { Pid::new(who) }),
            PRIO_USER => {
                let uid = if who == 0 {
                    self.my_cred().uid
                } else {
                    self.my_cred()
                        .user_ns
                        .known(IdKind::User, who)
                        .ok_or(Errno::EINVAL)?
                };
                self.tasks
                    .processes()
                    .filter(|process| process.cred.uid == uid && !process.is_zombie())
                    .map(|process| process.pid)
                    .collect()
            }
            _ => return Err(Errno::EINVAL),
        };
        let found: Vec<TaskId> = found
            .into_iter()
            .filter_map(|pid| self.tasks.live(pid))
            .flat_map(|process| process.tasks.iter().copied())
            .collect();
        if found.is_empty() {
            return Err(Errno::ESRCH);
        }
        Ok(found)
    }

    /// `ioprio_get`: the I/O priority of the thread named, and of several the best, as Linux
    /// `ioprio_best` has it.
    pub(super) fn ioprio_get(&mut self, which: i32, who: i32) -> SysResult {
        let best = self
            .ioprio_targets(which, who)?
            .into_iter()
            .filter_map(|task| self.tasks.task(task))
            .map(|task| task.sched.ioprio)
            .reduce(|one, other| {
                let valued = |ioprio: u16| if ioprio == 0 { IOPRIO_NORM } else { ioprio };
                valued(one).min(valued(other))
            })
            .ok_or(Errno::ESRCH)?;
        Ok(i64::from(best))
    }

    /// `ioprio_set`: kept and reported. The real-time class is for one with `CAP_SYS_ADMIN`
    /// or `CAP_SYS_NICE`.
    pub(super) fn ioprio_set(&mut self, which: i32, who: i32, ioprio: i32) -> SysResult {
        let class = ioprio >> IOPRIO_CLASS_SHIFT;
        let data = ioprio & ((1 << IOPRIO_CLASS_SHIFT) - 1);
        let me = self.cred();
        match class {
            IOPRIO_CLASS_RT if !me.can(cap::SYS_ADMIN) && !me.can(cap::SYS_NICE) => {
                return Err(Errno::EPERM);
            }
            IOPRIO_CLASS_RT | IOPRIO_CLASS_BE | IOPRIO_CLASS_IDLE => {}
            IOPRIO_CLASS_NONE if data == 0 => {}
            _ => return Err(Errno::EINVAL),
        }
        let kept = u16::try_from(ioprio).map_err(|_| Errno::EINVAL)?;
        let mut result = Err(Errno::ESRCH);
        for task in self.ioprio_targets(which, who)? {
            let Some(theirs) = self.tasks.cred(task) else {
                continue;
            };
            if !me.can_in(&theirs.user_ns, cap::SYS_NICE)
                && me.uid != theirs.uid
                && me.uid != theirs.ruid
            {
                return Err(Errno::EPERM);
            }
            if let Some(entry) = self.tasks.task_mut(task) {
                entry.sched.ioprio = kept;
            }
            result = Ok(0);
        }
        result
    }

    /// The processes `IOPRIO_WHO_PROCESS` (1), `IOPRIO_WHO_PGRP` and `IOPRIO_WHO_USER` name.
    fn ioprio_targets(&self, which: i32, who: i32) -> Result<Vec<TaskId>, Errno> {
        if !(1..=3).contains(&which) {
            return Err(Errno::EINVAL);
        }
        self.priority_targets(which - 1, who)
    }

    /// `getpriority`: 20 less the lowest nice value of the processes named, as the system
    /// call returns it; the C library turns it back.
    pub(super) fn getpriority(&mut self, which: i32, who: i32) -> SysResult {
        let nice = self
            .priority_targets(which, who)?
            .into_iter()
            .map(|task| self.tasks.task(task).map_or(0, |task| task.sched.nice))
            .min()
            .ok_or(Errno::ESRCH)?;
        Ok(i64::from(20 - nice))
    }

    /// `setpriority`: a user sets the nice value of its own processes and may only raise it
    /// past what `RLIMIT_NICE` allows.
    pub(super) fn setpriority(&mut self, which: i32, who: i32, nice: i32) -> SysResult {
        let nice = nice.clamp(NICE_MIN, NICE_MAX);
        let me = self.cred();
        let limit = self.proc().limits.get(rlimit::RLIMIT_NICE);
        // A limit of r lets the nice value go down to 20 - r.
        let floor = limit.map_or(NICE_MAX + 1, |limit| {
            20 - i32::try_from(limit.rlim_cur.min(40)).expect("at most 40")
        });
        let targets = self.priority_targets(which, who)?;
        // As Linux `set_one_prio`: a refusal is the result, and success only where nothing
        // was refused.
        let mut result = Err(Errno::ESRCH);
        for task in targets {
            let old = self.tasks.task(task).map_or(0, |task| task.sched.nice);
            let ended = self.tasks.get(Pid::new(task.as_u32()));
            let Some(theirs) = self.tasks.cred(task).or(ended.map(|process| &process.cred)) else {
                continue;
            };
            if !me.can_in(&theirs.user_ns, cap::SYS_NICE)
                && me.uid != theirs.uid
                && me.uid != theirs.ruid
            {
                result = Err(Errno::EPERM);
            } else if !me.can(cap::SYS_NICE) && nice < old && nice < floor {
                result = Err(Errno::EACCES);
            } else {
                if let Some(entry) = self.tasks.task_mut(task) {
                    entry.sched.nice = nice;
                }
                if result == Err(Errno::ESRCH) {
                    result = Ok(0);
                }
            }
        }
        result
    }

    /// The task a scheduling call names by thread id; 0 is the caller.
    fn sched_task(&self, pid: i32) -> Result<TaskId, Errno> {
        if pid == 0 {
            return Ok(self.task);
        }
        let task = TaskId::from_raw(u32::try_from(pid).map_err(|_| Errno::EINVAL)?);
        self.tasks.task(task).map(|_| task).ok_or(Errno::ESRCH)
    }

    /// Whether the caller may change how `task` is scheduled.
    fn may_schedule(&self, task: TaskId) -> Result<(), Errno> {
        let me = self.cred();
        let theirs = self
            .tasks
            .pid_of(task)
            .and_then(|pid| self.tasks.get(pid))
            .map(|process| &process.cred)
            .ok_or(Errno::ESRCH)?;
        if me.can_in(&theirs.user_ns, cap::SYS_NICE)
            || me.uid == theirs.uid
            || me.uid == theirs.ruid
        {
            Ok(())
        } else {
            Err(Errno::EPERM)
        }
    }

    fn set_schedule(&mut self, task: TaskId, policy: u32, priority: i32, reset: bool) -> SysResult {
        let valid = match policy {
            SCHED_OTHER | SCHED_BATCH | SCHED_IDLE => priority == 0,
            SCHED_FIFO | SCHED_RR => (1..=RT_PRIORITY_MAX).contains(&priority),
            _ => false,
        };
        if !valid {
            return Err(Errno::EINVAL);
        }
        self.may_schedule(task)?;
        // `RLIMIT_RTPRIO` is 0: only root has real-time priorities.
        if realtime(policy) && !self.cred().can(cap::SYS_NICE) {
            return Err(Errno::EPERM);
        }
        let able = self.cred().can(cap::SYS_NICE);
        let sched = &mut self
            .tasks
            .task_mut(task)
            .expect("found by sched_task")
            .sched;
        // Only a privileged task takes the flag back.
        if sched.reset && !reset && !able {
            return Err(Errno::EPERM);
        }
        (sched.policy, sched.priority, sched.reset) = (policy, priority, reset);
        sched.deadline = None;
        Ok(0)
    }

    /// `nuriteo_set_deadline`: `SCHED_DEADLINE` with a runtime, a deadline and a period. Like
    /// the other policies it is kept and changes nothing of when the task runs.
    pub(super) fn set_deadline(&mut self, pid: i32, times: [i64; 3], reset: bool) -> SysResult {
        if pid < 0 {
            return Err(Errno::EINVAL);
        }
        let task = self.sched_task(pid)?;
        // One past what is signed is no time to Linux either.
        let [runtime, deadline, period] =
            times.map(|time| u64::try_from(time).map_err(|_| Errno::EINVAL));
        let wanted = Deadline::new(runtime?, deadline?, period?)?;
        if !self.cred().can(cap::SYS_NICE) {
            return Err(Errno::EPERM);
        }
        // The CPUs are given out as one: a task that keeps to some of them cannot be counted.
        let every = self.every_cpu();
        let affinity = &self.tasks.task(task).expect("found").sched.affinity;
        if affinity.as_ref().is_some_and(|some| *some != every) {
            return Err(Errno::EPERM);
        }
        let all = self.tasks.threads().filter_map(|task| task.sched.deadline);
        let taken: u64 = all.map(Deadline::share).sum();
        let had = self.tasks.task(task).expect("found").sched.deadline;
        if taken - had.map_or(0, Deadline::share) + wanted.share()
            > DEADLINE_SHARE * u64::from(self.host.cpu_count())
        {
            return Err(Errno::EBUSY);
        }
        let sched = &mut self.tasks.task_mut(task).expect("found").sched;
        (sched.policy, sched.priority, sched.reset) = (SCHED_DEADLINE, 0, reset);
        sched.deadline = Some(wanted);
        Ok(0)
    }

    /// `nuriteo_get_deadline`: the three times of the task, zeros where it has none.
    pub(super) fn get_deadline(&mut self, pid: i32, out: &mut [u8]) -> SysResult {
        let task = self.sched_task(pid)?;
        let kept = self.tasks.task(task).expect("found").sched.deadline;
        let kept = kept.unwrap_or_default();
        let times = [kept.runtime, kept.deadline, kept.period];
        for (field, time) in out.chunks_exact_mut(8).zip(times) {
            field.copy_from_slice(&time.to_le_bytes());
        }
        Ok(0)
    }

    pub(super) fn sched_setscheduler(&mut self, pid: i32, policy: i32, priority: i32) -> SysResult {
        if pid < 0 || policy < 0 {
            return Err(Errno::EINVAL);
        }
        let task = self.sched_task(pid)?;
        let policy = policy.cast_unsigned();
        let reset = policy & SCHED_RESET_ON_FORK != 0;
        self.set_schedule(task, policy & !SCHED_RESET_ON_FORK, priority, reset)
    }

    pub(super) fn sched_setparam(&mut self, pid: i32, priority: i32) -> SysResult {
        if pid < 0 {
            return Err(Errno::EINVAL);
        }
        let task = self.sched_task(pid)?;
        let sched = &self.tasks.task(task).expect("found").sched;
        let (policy, reset) = (sched.policy, sched.reset);
        self.set_schedule(task, policy, priority, reset)
    }

    pub(super) fn sched_getscheduler(&mut self, pid: i32) -> SysResult {
        if pid < 0 {
            return Err(Errno::EINVAL);
        }
        let task = self.sched_task(pid)?;
        let sched = &self.tasks.task(task).expect("found").sched;
        let reset = if sched.reset { SCHED_RESET_ON_FORK } else { 0 };
        Ok(i64::from(sched.policy | reset))
    }

    pub(super) fn sched_getparam(&mut self, pid: i32, out: &mut [u8]) -> SysResult {
        if pid < 0 {
            return Err(Errno::EINVAL);
        }
        let task = self.sched_task(pid)?;
        let priority = self.tasks.task(task).expect("found").sched.priority;
        out[..4].copy_from_slice(&priority.to_le_bytes());
        Ok(0)
    }

    pub(super) fn sched_priority_bound(policy: i32, max: bool) -> SysResult {
        match u32::try_from(policy) {
            Ok(SCHED_FIFO | SCHED_RR) => Ok(if max { i64::from(RT_PRIORITY_MAX) } else { 1 }),
            Ok(SCHED_OTHER | SCHED_BATCH | SCHED_IDLE | SCHED_DEADLINE) => Ok(0),
            _ => Err(Errno::EINVAL),
        }
    }

    pub(super) fn sched_rr_get_interval(&mut self, pid: i32, out: &mut [u8]) -> SysResult {
        if pid < 0 {
            return Err(Errno::EINVAL);
        }
        let task = self.sched_task(pid)?;
        // A `SCHED_FIFO` task has no slice: it runs until it waits.
        let interval = match self.tasks.task(task).expect("found").sched.policy {
            SCHED_FIFO => Timespec::default(),
            _ => RR_INTERVAL,
        };
        interval.encode(out);
        Ok(0)
    }

    /// The bit set of the CPUs there are, in as many bytes as `sched_getaffinity` writes.
    fn every_cpu(&self) -> Vec<u8> {
        let cpus = usize::try_from(self.host.cpu_count()).expect("u32 fits in usize");
        let mut mask = vec![0; cpus.div_ceil(64) * 8];
        for cpu in 0..cpus {
            mask[cpu / 8] |= 1 << (cpu % 8);
        }
        mask
    }

    /// The task an affinity call names. Linux looks a negative id up like any other and finds
    /// no such task, where the other scheduling calls refuse it as an argument.
    fn affinity_task(&self, pid: i32) -> Result<TaskId, Errno> {
        if pid < 0 {
            return Err(Errno::ESRCH);
        }
        self.sched_task(pid)
    }

    /// `sched_setaffinity`: the CPUs of the mask that exist; none of them is an error.
    pub(super) fn sched_setaffinity(&mut self, pid: i32, mask: &[u8]) -> SysResult {
        let task = self.affinity_task(pid)?;
        self.may_schedule(task)?;
        let mut allowed = self.every_cpu();
        for (index, byte) in allowed.iter_mut().enumerate() {
            *byte &= mask.get(index).copied().unwrap_or(0);
        }
        if allowed.iter().all(|byte| *byte == 0) {
            return Err(Errno::EINVAL);
        }
        // Its time was given out over every CPU.
        let every = self.every_cpu();
        let sched = &mut self.tasks.task_mut(task).expect("found").sched;
        if sched.deadline.is_some() && allowed != every {
            return Err(Errno::EBUSY);
        }
        sched.affinity = Some(allowed);
        self.sys().perf_moved(task);
        Ok(0)
    }

    pub(super) fn sched_getaffinity(&mut self, pid: i32, mask: &mut [u8]) -> SysResult {
        let task = self.affinity_task(pid)?;
        let every = self.every_cpu();
        let cpus = usize::try_from(self.host.cpu_count()).expect("u32 fits in usize");
        if mask.len() * 8 < cpus || !mask.len().is_multiple_of(8) {
            return Err(Errno::EINVAL);
        }
        let allowed = self.tasks.task(task).expect("found").sched.affinity.clone();
        let allowed = allowed.unwrap_or(every);
        let written = mask.len().min(allowed.len());
        mask[..written].copy_from_slice(&allowed[..written]);
        Ok(count(written))
    }

    /// `getcpu`: the first CPU the caller may run on, on node 0.
    pub(super) fn getcpu(&mut self, cpu: Option<&mut [u8]>, node: Option<&mut [u8]>) -> SysResult {
        if let Some(cpu) = cpu {
            cpu[..4].copy_from_slice(&self.me().sched.cpu().to_le_bytes());
        }
        if let Some(node) = node {
            node[..4].fill(0);
        }
        Ok(0)
    }
}
