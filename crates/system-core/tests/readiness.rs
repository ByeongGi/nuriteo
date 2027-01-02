//! Readiness waits through the driver API: deadlines that survive retries and the park slot.

#![cfg(feature = "kernel")]

mod common;

use common::errno;
use system_core::abi::{
    EpollEvent, Errno, FrameBuilder, Pollfd, Timespec, epoll, nr, poll, signal,
};
use system_core::host::{TestClock, TestHost};
use system_core::wait::{Reply, Slot, SysOutcome};
use system_core::{Kernel, TaskId};

const MILLI: i64 = 1_000_000;

struct Rig {
    kernel: Kernel,
    main: TaskId,
    clock: TestClock,
}

impl Rig {
    fn new() -> Self {
        let host = TestHost::default();
        let clock = host.clock();
        let mut kernel = Kernel::new(host);
        let main = common::first(&mut kernel);
        Self {
            main,
            kernel,
            clock,
        }
    }

    fn done(&mut self, task: TaskId, frame: &FrameBuilder) -> Reply {
        match self.kernel.submit(task, Slot::Sync, frame.build()) {
            SysOutcome::Done(reply) => reply,
            other => panic!("expected a finished call, got {other:?}"),
        }
    }

    fn ret(&mut self, frame: &FrameBuilder) -> i64 {
        self.done(self.main, frame).ret
    }

    fn pipe(&mut self) -> (i64, i64) {
        let mut frame = FrameBuilder::new(nr::PIPE2, 1);
        frame.output(0, 8);
        let reply = self.done(self.main, &frame);
        let fd = |at: usize| {
            i64::from(i32::from_le_bytes(
                reply.output()[at..at + 4].try_into().expect("4 bytes"),
            ))
        };
        (fd(0), fd(4))
    }

    fn epoll(&mut self) -> i64 {
        let mut frame = FrameBuilder::new(nr::EPOLL_CREATE1, 1);
        frame.arg(0, 0);
        self.ret(&frame)
    }

    fn add(&mut self, task: TaskId, ep: i64, fd: i64, events: u32, data: u64) -> i64 {
        let mut bytes = vec![0; EpollEvent::SIZE];
        EpollEvent { events, data }.encode(&mut bytes);
        let mut frame = FrameBuilder::new(nr::EPOLL_CTL, 1);
        frame
            .arg(0, ep)
            .arg(1, i64::from(epoll::EPOLL_CTL_ADD))
            .arg(2, fd)
            .input(3, &bytes);
        self.done(task, &frame).ret
    }
}

fn epoll_wait(ep: i64, timeout_ms: i32) -> FrameBuilder {
    let mut frame = FrameBuilder::new(nr::EPOLL_PWAIT, 1);
    frame
        .arg(0, ep)
        .output(1, 4 * EpollEvent::SIZE)
        .arg(2, 4)
        .arg(3, i64::from(timeout_ms));
    frame
}

fn nanos(time: Timespec) -> i64 {
    time.tv_sec * 1_000_000_000 + time.tv_nsec
}

#[test]
fn a_wait_woken_without_events_keeps_its_first_deadline() {
    let mut rig = Rig::new();
    let (r, _w) = rig.pipe();
    let (r2, _w2) = rig.pipe();
    let ep = rig.epoll();
    assert_eq!(rig.add(rig.main, ep, r, epoll::EPOLLIN, 1), 0);
    let waiter = rig.kernel.create_thread(rig.main).expect("init exists");
    let start = nanos(rig.clock.monotonic());
    let outcome = rig
        .kernel
        .submit(waiter, Slot::Sync, epoll_wait(ep, 100).build());
    assert_eq!(outcome, SysOutcome::Blocked);
    rig.clock.advance(60 * MILLI);
    assert_eq!(
        rig.add(rig.main, ep, r2, epoll::EPOLLIN, 2),
        0,
        "wakes the waiter"
    );
    assert_eq!(
        rig.kernel.completions().count(),
        0,
        "nothing ready, so it waits again"
    );
    let wake = nanos(rig.clock.wake_request().expect("a deadline is armed"));
    assert!(
        (100 * MILLI..101 * MILLI).contains(&(wake - start)),
        "the deadline stays 100 ms after the first attempt, got {} ns",
        wake - start
    );
    rig.clock.advance(40 * MILLI);
    rig.kernel.tick();
    let replies: Vec<(TaskId, i64)> = rig.kernel.completions().map(|r| (r.task, r.ret)).collect();
    assert_eq!(replies, [(waiter, 0)]);
}

#[test]
fn the_event_loop_waits_in_the_park_slot_while_sync_calls_run() {
    let mut rig = Rig::new();
    let (r, w) = rig.pipe();
    let ep = rig.epoll();
    assert_eq!(rig.add(rig.main, ep, r, epoll::EPOLLIN, 7), 0);
    let outcome = rig
        .kernel
        .submit(rig.main, Slot::Park, epoll_wait(ep, -1).build());
    assert_eq!(outcome, SysOutcome::Blocked);
    let mut write = FrameBuilder::new(nr::WRITE, 1);
    write.arg(0, w).input(1, b"go").arg(2, 2);
    assert_eq!(rig.ret(&write), 2, "the sync slot is free");
    let replies: Vec<Reply> = rig.kernel.completions().collect();
    assert_eq!(replies.len(), 1);
    assert_eq!((replies[0].slot, replies[0].ret), (Slot::Park, 1));
    let event = EpollEvent::decode(replies[0].output());
    assert_eq!((event.events, event.data), (epoll::EPOLLIN, 7));
}

#[test]
fn an_interrupted_poll_returns_eintr() {
    let mut rig = Rig::new();
    let (r, _w) = rig.pipe();
    let mut bytes = vec![0; Pollfd::SIZE];
    Pollfd {
        fd: i32::try_from(r).expect("small"),
        events: poll::POLLIN,
        revents: 0,
    }
    .encode(&mut bytes);
    let mut ppoll = FrameBuilder::new(nr::PPOLL, 1);
    ppoll.inout(0, &bytes).arg(1, 1).arg(4, 8);
    let outcome = rig.kernel.submit(rig.main, Slot::Sync, ppoll.build());
    assert_eq!(outcome, SysOutcome::Blocked);
    let sender = rig
        .kernel
        .create_thread(rig.main)
        .expect("the process exists");
    common::catch(&mut rig.kernel, sender, signal::SIGUSR1, 0);
    let pid = rig.main.as_u32();
    common::tgkill(&mut rig.kernel, sender, pid, rig.main, signal::SIGUSR1);
    let replies: Vec<i64> = rig.kernel.completions().map(|reply| reply.ret).collect();
    assert_eq!(replies, [errno(Errno::EINTR)]);
}

#[test]
fn one_of_the_instances_that_watch_a_file_is_woken_when_they_ask_for_that() {
    let mut rig = Rig::new();
    let (r, w) = rig.pipe();
    let exclusive = epoll::EPOLLIN | epoll::EPOLLEXCLUSIVE;
    let mut wait = |rig: &mut Rig, events: u32| {
        let ep = rig.epoll();
        assert_eq!(rig.add(rig.main, ep, r, events, 1), 0);
        let waiter = rig.kernel.create_thread(rig.main).expect("room");
        let frame = epoll_wait(ep, -1).build();
        let outcome = rig.kernel.submit(waiter, Slot::Sync, frame);
        assert_eq!(outcome, SysOutcome::Blocked);
        waiter
    };
    let first = wait(&mut rig, exclusive);
    let second = wait(&mut rig, exclusive | epoll::EPOLLET);
    let every = wait(&mut rig, epoll::EPOLLIN);
    let third = wait(&mut rig, exclusive);
    let write = |rig: &mut Rig| {
        let mut frame = FrameBuilder::new(nr::WRITE, 1);
        frame.arg(0, w).input(1, b"x").arg(2, 1);
        assert_eq!(rig.ret(&frame), 1);
        let mut woken: Vec<TaskId> = rig.kernel.completions().map(|reply| reply.task).collect();
        woken.sort_unstable();
        woken
    };
    assert_eq!(write(&mut rig), [first, every]);
    assert_eq!(write(&mut rig), [second]);
    assert_eq!(write(&mut rig), [third]);
    assert!(write(&mut rig).is_empty(), "nobody waits");
    // What is there already is found by whoever comes later.
    let ep = rig.epoll();
    assert_eq!(rig.add(rig.main, ep, r, exclusive, 9), 0);
    assert_eq!(rig.ret(&epoll_wait(ep, 0)), 1);
}
