//! Scheduling calls: what a program sets is kept and reported, and what Linux refuses is refused.

#![cfg(feature = "kernel")]

mod common;

use common::{call, errno};
use system_core::abi::{Errno, FrameBuilder, Rlimit, nr};
use system_core::{Kernel, Pid, ProcessImage, TaskId};

const PRIO_PROCESS: i64 = 0;
const PRIO_PGRP: i64 = 1;
const PRIO_USER: i64 = 2;
const SCHED_FIFO: i64 = 1;
const SCHED_BATCH: i64 = 3;
const RLIMIT_NICE: i64 = 13;

fn boot() -> (Kernel, TaskId, TaskId) {
    let (mut kernel, user) = common::boot_first();
    let root = kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true)
        .expect("init exists");
    (kernel, user, root)
}

fn raw(kernel: &mut Kernel, task: TaskId, number: u32, args: &[i64]) -> i64 {
    let mut frame = FrameBuilder::new(number, 1);
    for (index, arg) in args.iter().enumerate() {
        frame.arg(index, *arg);
    }
    call(kernel, task, &frame).0
}

/// The nice value `getpriority` stands for.
fn nice(kernel: &mut Kernel, task: TaskId, which: i64, who: i64) -> i64 {
    20 - raw(kernel, task, nr::GETPRIORITY, &[which, who])
}

fn affinity(kernel: &mut Kernel, task: TaskId, pid: i64) -> (i64, Vec<u8>) {
    let mut frame = FrameBuilder::new(nr::SCHED_GETAFFINITY, 1);
    frame.arg(0, pid).arg(1, 8).output(2, 8);
    call(kernel, task, &frame)
}

fn set_affinity(kernel: &mut Kernel, task: TaskId, pid: i64, mask: u64) -> i64 {
    let mut frame = FrameBuilder::new(nr::SCHED_SETAFFINITY, 1);
    frame.arg(0, pid).arg(1, 8).input(2, &mask.to_le_bytes());
    call(kernel, task, &frame).0
}

fn cpu(kernel: &mut Kernel, task: TaskId) -> (u32, u32) {
    let mut frame = FrameBuilder::new(nr::GETCPU, 1);
    frame.output(0, 4).output(1, 4);
    let (ret, out) = call(kernel, task, &frame);
    assert_eq!(ret, 0);
    let field = |at: usize| u32::from_le_bytes(out[at..at + 4].try_into().expect("four bytes"));
    (field(0), field(4))
}

#[test]
fn a_user_raises_its_nice_value_and_only_root_lowers_it() {
    let (mut kernel, user, root) = boot();
    let me = i64::from(user.as_u32());
    assert_eq!(nice(&mut kernel, user, PRIO_PROCESS, 0), 0);
    assert_eq!(
        raw(&mut kernel, user, nr::SETPRIORITY, &[PRIO_PROCESS, 0, 5]),
        0
    );
    assert_eq!(nice(&mut kernel, user, PRIO_PROCESS, me), 5);
    // Its group is the one it was started in, with init: the lowest value of the group.
    assert_eq!(nice(&mut kernel, user, PRIO_PGRP, 0), 0);
    assert_eq!(nice(&mut kernel, root, PRIO_USER, 1000), 5);
    assert_eq!(
        raw(&mut kernel, user, nr::SETPRIORITY, &[PRIO_PROCESS, 0, 2]),
        errno(Errno::EACCES),
        "RLIMIT_NICE is 0"
    );
    // Past the ends is the end.
    assert_eq!(
        raw(&mut kernel, user, nr::SETPRIORITY, &[PRIO_PROCESS, 0, 99]),
        0
    );
    assert_eq!(nice(&mut kernel, user, PRIO_PROCESS, 0), 19);
    assert_eq!(
        raw(&mut kernel, root, nr::SETPRIORITY, &[PRIO_PROCESS, me, -50]),
        0
    );
    assert_eq!(nice(&mut kernel, user, PRIO_PROCESS, 0), -20);
    // A child starts with its parent's.
    let parent = kernel.pid_of(user).expect("a live parent");
    let child = kernel
        .create_process(parent, ProcessImage::default())
        .expect("the parent exists");
    assert_eq!(nice(&mut kernel, child, PRIO_PROCESS, 0), -20);

    assert_eq!(
        raw(
            &mut kernel,
            user,
            nr::SETPRIORITY,
            &[PRIO_PROCESS, i64::from(root.as_u32()), 10]
        ),
        errno(Errno::EPERM)
    );
    assert_eq!(
        raw(&mut kernel, user, nr::GETPRIORITY, &[PRIO_PROCESS, 9999]),
        errno(Errno::ESRCH)
    );
    assert_eq!(
        raw(&mut kernel, user, nr::GETPRIORITY, &[7, 0]),
        errno(Errno::EINVAL)
    );
}

#[test]
fn rlimit_nice_lets_a_user_lower_its_nice_value_that_far() {
    let (mut kernel, user, root) = boot();
    let mut limit = vec![0; Rlimit::SIZE];
    Rlimit {
        rlim_cur: 25,
        rlim_max: 25,
    }
    .encode(&mut limit);
    let mut frame = FrameBuilder::new(nr::PRLIMIT64, 1);
    frame
        .arg(0, i64::from(user.as_u32()))
        .arg(1, RLIMIT_NICE)
        .input(2, &limit);
    assert_eq!(call(&mut kernel, root, &frame).0, 0);
    assert_eq!(
        raw(&mut kernel, user, nr::SETPRIORITY, &[PRIO_PROCESS, 0, -5]),
        0
    );
    assert_eq!(
        raw(&mut kernel, user, nr::SETPRIORITY, &[PRIO_PROCESS, 0, -6]),
        errno(Errno::EACCES),
        "25 allows down to -5"
    );
}

#[test]
fn a_policy_and_its_priority_are_kept_and_real_time_is_for_root() {
    let (mut kernel, user, root) = boot();
    assert_eq!(raw(&mut kernel, user, nr::SCHED_GETSCHEDULER, &[0]), 0);
    assert_eq!(
        raw(
            &mut kernel,
            user,
            nr::SCHED_SETSCHEDULER,
            &[0, SCHED_BATCH, 0]
        ),
        0
    );
    assert_eq!(
        raw(&mut kernel, user, nr::SCHED_GETSCHEDULER, &[0]),
        SCHED_BATCH
    );
    assert_eq!(
        raw(
            &mut kernel,
            user,
            nr::SCHED_SETSCHEDULER,
            &[0, SCHED_BATCH, 1]
        ),
        errno(Errno::EINVAL),
        "only real-time policies have priorities"
    );
    assert_eq!(
        raw(
            &mut kernel,
            user,
            nr::SCHED_SETSCHEDULER,
            &[0, SCHED_FIFO, 10]
        ),
        errno(Errno::EPERM)
    );
    assert_eq!(
        raw(
            &mut kernel,
            root,
            nr::SCHED_SETSCHEDULER,
            &[0, SCHED_FIFO, 10]
        ),
        0
    );
    assert_eq!(raw(&mut kernel, root, nr::SCHED_SETPARAM, &[0, 20]), 0);
    let mut frame = FrameBuilder::new(nr::SCHED_GETPARAM, 1);
    frame.arg(0, 0).output(1, 4);
    assert_eq!(
        call(&mut kernel, root, &frame),
        (0, 20i32.to_le_bytes().to_vec())
    );
    assert_eq!(
        raw(&mut kernel, root, nr::SCHED_SETPARAM, &[0, 100]),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        raw(&mut kernel, user, nr::SCHED_GET_PRIORITY_MAX, &[SCHED_FIFO]),
        99
    );
    assert_eq!(
        raw(&mut kernel, user, nr::SCHED_GET_PRIORITY_MIN, &[SCHED_FIFO]),
        1
    );
    assert_eq!(
        raw(
            &mut kernel,
            user,
            nr::SCHED_GET_PRIORITY_MAX,
            &[SCHED_BATCH]
        ),
        0
    );
    assert_eq!(
        raw(&mut kernel, user, nr::SCHED_GET_PRIORITY_MAX, &[42]),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        raw(&mut kernel, user, nr::SCHED_GETSCHEDULER, &[9999]),
        errno(Errno::ESRCH)
    );
    assert_eq!(raw(&mut kernel, user, nr::SCHED_YIELD, &[]), 0);
}

#[test]
fn the_cpus_a_task_asks_for_are_what_it_is_told_it_runs_on() {
    let (mut kernel, user, _) = boot();
    let (written, all) = affinity(&mut kernel, user, 0);
    assert_eq!(written, 8);
    let all = u64::from_le_bytes(all[..8].try_into().expect("eight bytes"));
    assert!(
        all.count_ones() >= 2,
        "the test host has several CPUs: {all:#b}"
    );
    assert_eq!(cpu(&mut kernel, user), (0, 0));

    // CPU 1 and one that does not exist: what exists of the mask is kept.
    assert_eq!(set_affinity(&mut kernel, user, 0, 0b10 | 1 << 63), 0);
    let (_, mine) = affinity(&mut kernel, user, 0);
    assert_eq!(
        u64::from_le_bytes(mine[..8].try_into().expect("eight bytes")),
        0b10
    );
    assert_eq!(cpu(&mut kernel, user), (1, 0));
    assert_eq!(
        set_affinity(&mut kernel, user, 0, 1 << 63),
        errno(Errno::EINVAL),
        "none of them exists"
    );
    assert_eq!(
        set_affinity(&mut kernel, user, 9999, 1),
        errno(Errno::ESRCH)
    );
    // A negative id is a task that is not there, not a bad argument.
    assert_eq!(set_affinity(&mut kernel, user, -1, 1), errno(Errno::ESRCH));
    assert_eq!(affinity(&mut kernel, user, -1).0, errno(Errno::ESRCH));
}

#[test]
fn an_io_priority_is_kept_and_the_real_time_class_is_for_root() {
    const WHO_PROCESS: i64 = 1;
    const WHO_PGRP: i64 = 2;
    const WHO_USER: i64 = 3;
    let value = |class: i64, level: i64| (class << 13) | level;
    let (mut kernel, user, root) = boot();
    let me = i64::from(user.as_u32());
    let get =
        |kernel: &mut Kernel, task, which, who| raw(kernel, task, nr::IOPRIO_GET, &[which, who]);
    let set = |kernel: &mut Kernel, task, which, who, ioprio| {
        raw(kernel, task, nr::IOPRIO_SET, &[which, who, ioprio])
    };

    // One that set none has none.
    assert_eq!(get(&mut kernel, user, WHO_PROCESS, 0), 0);
    assert_eq!(set(&mut kernel, user, WHO_PROCESS, 0, value(2, 3)), 0);
    assert_eq!(get(&mut kernel, user, WHO_PROCESS, me), value(2, 3));
    assert_eq!(set(&mut kernel, user, WHO_PROCESS, 0, value(3, 0)), 0);
    assert_eq!(get(&mut kernel, root, WHO_USER, 1000), value(3, 0));

    // What is refused: a class there is not, no class with a level, the real-time class for a
    // user, a process there is not, another's process, and a way to name one there is not.
    for (which, who, ioprio, want) in [
        (WHO_PROCESS, 0, value(4, 0), Errno::EINVAL),
        (WHO_PROCESS, 0, value(0, 1), Errno::EINVAL),
        (WHO_PROCESS, 0, value(1, 0), Errno::EPERM),
        (WHO_PROCESS, 9999, value(2, 0), Errno::ESRCH),
        (
            WHO_PROCESS,
            i64::from(root.as_u32()),
            value(2, 0),
            Errno::EPERM,
        ),
        (0, 0, value(2, 0), Errno::EINVAL),
        (4, 0, value(2, 0), Errno::EINVAL),
    ] {
        assert_eq!(
            set(&mut kernel, user, which, who, ioprio),
            errno(want),
            "{which} {who} {ioprio:#x}"
        );
    }
    assert_eq!(get(&mut kernel, user, 0, 0), errno(Errno::EINVAL));
    assert_eq!(
        get(&mut kernel, user, WHO_PROCESS, 9999),
        errno(Errno::ESRCH)
    );

    // Root has the real-time class, and of a group the best is told: one with none counts as
    // best effort at level 4, which idle is worse than and real time better.
    assert_eq!(get(&mut kernel, user, WHO_PGRP, 0), value(2, 4));
    assert_eq!(set(&mut kernel, root, WHO_PROCESS, 0, value(1, 2)), 0);
    assert_eq!(get(&mut kernel, user, WHO_PGRP, 0), value(1, 2));
    assert_eq!(set(&mut kernel, root, WHO_PROCESS, me, 0), 0);
    assert_eq!(get(&mut kernel, user, WHO_PROCESS, 0), 0);
}

fn deadline(kernel: &mut Kernel, task: TaskId, times: [i64; 3], reset: i64) -> i64 {
    let [runtime, deadline, period] = times;
    let args = [0, runtime, deadline, period, reset];
    raw(kernel, task, nr::NURITEO_SET_DEADLINE, &args)
}

#[test]
fn a_task_with_a_deadline_is_given_no_more_than_the_cpus_have() {
    const MS: i64 = 1_000_000;
    let (mut kernel, user, root) = boot();
    let ask = [10 * MS, 30 * MS, 0];
    assert_eq!(deadline(&mut kernel, user, ask, 0), errno(Errno::EPERM));
    for wrong in [
        [30 * MS, 10 * MS, 30 * MS],
        [1000, 30 * MS, 30 * MS],
        [10 * MS, 30 * MS, 20 * MS],
        [2000, 50_000, 50_000],
        [10 * MS, 0, 0],
    ] {
        assert_eq!(deadline(&mut kernel, root, wrong, 0), errno(Errno::EINVAL));
    }
    assert_eq!(deadline(&mut kernel, root, ask, 0), 0);
    assert_eq!(raw(&mut kernel, root, nr::SCHED_GETSCHEDULER, &[0]), 6);
    let mut get = FrameBuilder::new(nr::NURITEO_GET_DEADLINE, 1);
    get.arg(0, 0).output(1, 24);
    let (ret, times) = call(&mut kernel, root, &get);
    let times: Vec<i64> = times
        .chunks_exact(8)
        .map(|time| i64::from_le_bytes(time.try_into().expect("eight bytes")))
        .collect();
    assert_eq!((ret, times), (0, vec![10 * MS, 30 * MS, 30 * MS]));

    // It starts another only when that one is scheduled as any other.
    assert!(kernel.create_thread(root).is_none());
    assert_eq!(deadline(&mut kernel, root, ask, 1), 0);
    let mut others = Vec::new();
    let refused = loop {
        let other = kernel.create_thread(root).expect("it may");
        assert_eq!(raw(&mut kernel, other, nr::SCHED_GETSCHEDULER, &[0]), 0);
        match deadline(&mut kernel, other, [30 * MS, 30 * MS, 0], 0) {
            0 => others.push(other),
            refused => break refused,
        }
    };
    assert_eq!(refused, errno(Errno::EBUSY));
    // With no deadline any more, its time is there for another.
    if let Some(other) = others.pop() {
        let args = [0, SCHED_BATCH, 0];
        assert_eq!(raw(&mut kernel, other, nr::SCHED_SETSCHEDULER, &args), 0);
        assert_eq!(deadline(&mut kernel, other, [30 * MS, 30 * MS, 0], 0), 0);
    }
}

#[test]
fn each_thread_has_its_own_nice_value() {
    let (mut kernel, user, _) = boot();
    let other = kernel.create_thread(user).expect("a thread");
    let mine = i64::from(other.as_u32());
    assert_eq!(
        raw(&mut kernel, user, nr::SETPRIORITY, &[PRIO_PROCESS, mine, 7]),
        0
    );
    assert_eq!(nice(&mut kernel, other, PRIO_PROCESS, 0), 7);
    assert_eq!(nice(&mut kernel, user, PRIO_PROCESS, 0), 0);
    let third = kernel.create_thread(other).expect("a thread");
    assert_eq!(nice(&mut kernel, third, PRIO_PROCESS, 0), 7);
}
