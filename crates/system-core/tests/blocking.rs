//! The driver API: parked calls, deadlines, wake order, cancellation, and interruption.

#![cfg(feature = "kernel")]

mod common;

use common::{call, errno};
use system_core::abi::{Errno, FrameBuilder, Timespec, clock, nr, signal, timer};
use system_core::host::{TestClock, TestHost};
use system_core::wait::{Reply, Slot, SysOutcome};
use system_core::{Kernel, ProcessImage, TaskId};

const SECOND: i64 = 1_000_000_000;

fn boot() -> (Kernel, TestClock, TaskId) {
    let host = TestHost::default();
    let clock = host.clock();
    let mut kernel = Kernel::new(host);
    let task = common::first(&mut kernel);
    (kernel, clock, task)
}

fn timespec(nanos: i64) -> Vec<u8> {
    let mut bytes = vec![0; Timespec::SIZE];
    Timespec {
        tv_sec: nanos / SECOND,
        tv_nsec: nanos % SECOND,
    }
    .encode(&mut bytes);
    bytes
}

fn nanosleep(nanos: i64) -> Vec<u8> {
    let mut frame = FrameBuilder::new(nr::NANOSLEEP, 1);
    frame.input(0, &timespec(nanos)).output(1, Timespec::SIZE);
    frame.build()
}

fn clock_nanosleep(clock: u32, flags: u32, nanos: i64) -> Vec<u8> {
    let mut frame = FrameBuilder::new(nr::CLOCK_NANOSLEEP, 1);
    frame
        .arg(0, i64::from(clock))
        .arg(1, i64::from(flags))
        .input(2, &timespec(nanos))
        .output(3, Timespec::SIZE);
    frame.build()
}

fn done(outcome: SysOutcome) -> Reply {
    match outcome {
        SysOutcome::Done(reply) => reply,
        other => panic!("expected a finished call, got {other:?}"),
    }
}

fn nanos(time: Timespec) -> i64 {
    time.tv_sec * SECOND + time.tv_nsec
}

#[test]
fn a_sleep_parks_until_its_deadline_and_the_host_is_asked_to_wake_then() {
    let (mut kernel, clock, task) = boot();
    let start = nanos(clock.monotonic());
    assert_eq!(
        kernel.submit(task, Slot::Sync, nanosleep(SECOND)),
        SysOutcome::Blocked
    );
    let wake = clock.wake_request().expect("the kernel asked for a wakeup");
    assert!(
        (SECOND..SECOND + 1_000_000).contains(&(nanos(wake) - start)),
        "wake {wake:?} is one second after {start}"
    );
    kernel.tick();
    assert_eq!(kernel.completions().count(), 0, "not due yet");
    clock.advance_to(wake);
    kernel.tick();
    let replies: Vec<Reply> = kernel.completions().collect();
    assert_eq!(replies.len(), 1);
    assert_eq!(
        (replies[0].task, replies[0].slot, replies[0].ret),
        (task, Slot::Sync, 0)
    );
}

#[test]
fn zero_and_past_absolute_sleeps_finish_at_once() {
    let (mut kernel, _, task) = boot();
    assert_eq!(done(kernel.submit(task, Slot::Sync, nanosleep(0))).ret, 0);
    let past = clock_nanosleep(clock::CLOCK_MONOTONIC, timer::TIMER_ABSTIME, 0);
    assert_eq!(done(kernel.submit(task, Slot::Sync, past)).ret, 0);
    let wall_past = clock_nanosleep(clock::CLOCK_REALTIME, timer::TIMER_ABSTIME, SECOND);
    assert_eq!(done(kernel.submit(task, Slot::Sync, wall_past)).ret, 0);
}

#[test]
fn an_absolute_monotonic_sleep_wakes_at_that_time() {
    let (mut kernel, clock, task) = boot();
    let frame = clock_nanosleep(clock::CLOCK_MONOTONIC, timer::TIMER_ABSTIME, 5 * SECOND);
    assert_eq!(kernel.submit(task, Slot::Sync, frame), SysOutcome::Blocked);
    assert_eq!(
        clock.wake_request(),
        Some(Timespec {
            tv_sec: 5,
            tv_nsec: 0
        })
    );
    clock.advance(5 * SECOND);
    kernel.tick();
    assert_eq!(
        kernel
            .completions()
            .map(|reply| reply.ret)
            .collect::<Vec<_>>(),
        [0]
    );
}

#[test]
fn invalid_sleeps_fail_without_parking() {
    let (mut kernel, _, task) = boot();
    let mut negative = FrameBuilder::new(nr::NANOSLEEP, 1);
    let mut bytes = vec![0; Timespec::SIZE];
    Timespec {
        tv_sec: 0,
        tv_nsec: SECOND,
    }
    .encode(&mut bytes);
    negative.input(0, &bytes);
    assert_eq!(
        done(kernel.submit(task, Slot::Sync, negative.build())).ret,
        errno(Errno::EINVAL)
    );
    let raw = clock_nanosleep(clock::CLOCK_MONOTONIC_RAW, 0, SECOND);
    assert_eq!(
        done(kernel.submit(task, Slot::Sync, raw)).ret,
        errno(Errno::EOPNOTSUPP)
    );
}

#[test]
fn calls_with_the_same_deadline_finish_in_the_order_they_parked() {
    let (mut kernel, clock, task) = boot();
    let tasks: Vec<TaskId> = (0..4)
        .map(|_| kernel.create_thread(task).expect("init exists"))
        .collect();
    let deadline = clock_nanosleep(clock::CLOCK_MONOTONIC, timer::TIMER_ABSTIME, 2 * SECOND);
    for task in tasks.iter().rev() {
        assert_eq!(
            kernel.submit(*task, Slot::Sync, deadline.clone()),
            SysOutcome::Blocked
        );
    }
    clock.advance(3 * SECOND);
    kernel.tick();
    let order: Vec<TaskId> = kernel.completions().map(|reply| reply.task).collect();
    let expected: Vec<TaskId> = tasks.iter().rev().copied().collect();
    assert_eq!(order, expected);
}

#[test]
fn a_cancelled_call_never_replies() {
    let (mut kernel, clock, task) = boot();
    assert_eq!(
        kernel.submit(task, Slot::Sync, nanosleep(SECOND)),
        SysOutcome::Blocked
    );
    assert!(kernel.cancel(task, Slot::Sync));
    assert!(!kernel.cancel(task, Slot::Sync), "nothing left to cancel");
    clock.advance(2 * SECOND);
    kernel.tick();
    assert_eq!(kernel.completions().count(), 0);
    assert_eq!(
        done(kernel.submit(task, Slot::Sync, nanosleep(0))).ret,
        0,
        "slot is free"
    );
}

#[test]
fn an_interrupted_sleep_returns_eintr_with_the_time_left() {
    let (mut kernel, clock, task) = boot();
    assert_eq!(
        kernel.submit(task, Slot::Sync, nanosleep(10 * SECOND)),
        SysOutcome::Blocked
    );
    clock.advance(4 * SECOND);
    let sender = kernel.create_thread(task).expect("the process exists");
    common::catch(&mut kernel, sender, signal::SIGUSR1, 0);
    common::tgkill(&mut kernel, sender, task.as_u32(), task, signal::SIGUSR1);
    let replies: Vec<Reply> = kernel.completions().collect();
    assert_eq!(replies.len(), 1);
    assert_eq!(replies[0].ret, errno(Errno::EINTR));
    let left = nanos(Timespec::decode(replies[0].output()));
    assert!(
        (5 * SECOND..6 * SECOND).contains(&left),
        "about six seconds left, got {left}"
    );
    clock.advance(10 * SECOND);
    kernel.tick();
    assert_eq!(
        kernel.completions().count(),
        0,
        "the interrupted sleep is gone"
    );
}

#[test]
fn the_park_slot_waits_while_the_sync_slot_keeps_working() {
    let (mut kernel, clock, task) = boot();
    assert_eq!(
        kernel.submit(task, Slot::Park, nanosleep(SECOND)),
        SysOutcome::Blocked
    );
    let getpid = FrameBuilder::new(nr::GETPID, 1).build();
    assert_eq!(
        done(kernel.submit(task, Slot::Sync, getpid)).ret,
        i64::from(task.as_u32())
    );
    assert_eq!(
        kernel.submit(task, Slot::Sync, nanosleep(3 * SECOND)),
        SysOutcome::Blocked
    );
    clock.advance(2 * SECOND);
    kernel.tick();
    let first: Vec<(Slot, i64)> = kernel.completions().map(|r| (r.slot, r.ret)).collect();
    assert_eq!(first, [(Slot::Park, 0)]);
    clock.advance(2 * SECOND);
    kernel.tick();
    let second: Vec<(Slot, i64)> = kernel.completions().map(|r| (r.slot, r.ret)).collect();
    assert_eq!(second, [(Slot::Sync, 0)]);
}

#[test]
#[should_panic(expected = "busy")]
fn submitting_to_a_busy_slot_is_a_host_bug() {
    let (mut kernel, _, task) = boot();
    kernel.submit(task, Slot::Sync, nanosleep(SECOND));
    kernel.submit(task, Slot::Sync, nanosleep(SECOND));
}

/// Its time was kept as the next one to wake at, and the sleeps of all others never ended.
#[test]
fn a_sleeper_that_is_stopped_does_not_hold_up_the_others() {
    let (mut kernel, clock, one) = boot();
    let parent = kernel.pid_of(one).expect("alive");
    let other = kernel
        .create_process(parent, ProcessImage::default())
        .expect("a child");
    let sleep = |kernel: &mut Kernel, task, nanos: i64| {
        let outcome = kernel.submit(task, Slot::Sync, nanosleep(nanos));
        assert_eq!(outcome, SysOutcome::Blocked);
    };
    let pid = i64::from(kernel.pid_of(other).expect("alive").as_u32());
    let send = |kernel: &mut Kernel, signal: u32| {
        let mut frame = FrameBuilder::new(nr::KILL, 1);
        frame.arg(0, pid).arg(1, i64::from(signal));
        assert_eq!(call(kernel, one, &frame).0, 0);
    };
    sleep(&mut kernel, other, 1_000_000);
    send(&mut kernel, signal::SIGSTOP);
    clock.advance(2_000_000);
    kernel.tick();
    sleep(&mut kernel, one, 5_000_000);
    let wake = clock.wake_request().expect("the kernel asked for a wakeup");
    clock.advance_to(wake);
    kernel.tick();
    let replies: Vec<_> = kernel.completions().map(|reply| reply.task).collect();
    assert_eq!(replies, [one]);
    send(&mut kernel, signal::SIGCONT);
    let replies: Vec<_> = kernel.completions().map(|reply| reply.task).collect();
    assert_eq!(replies, [other], "its own is over when it goes on");
}
