//! Linux AIO contexts: the queue of events a host fills and `io_getevents` empties.

#![cfg(feature = "kernel")]

mod common;

use common::{call, errno, len};
use system_core::abi::{Errno, FrameBuilder, Timespec, nr};
use system_core::host::{TestClock, TestHost};
use system_core::wait::{Reply, Slot, SysOutcome};
use system_core::{Kernel, TaskId};

const EVENT: usize = 32;
const CONTEXT: i64 = 0x1000_0000;
const MILLI: i64 = 1_000_000;

fn boot() -> (Kernel, TestClock, TaskId) {
    let host = TestHost::default();
    let clock = host.clock();
    let mut kernel = Kernel::new(host);
    let task = common::first(&mut kernel);
    (kernel, clock, task)
}

fn raw(kernel: &mut Kernel, task: TaskId, number: u32, args: &[i64]) -> i64 {
    let mut frame = FrameBuilder::new(number, 1);
    for (index, arg) in args.iter().enumerate() {
        frame.arg(index, *arg);
    }
    call(kernel, task, &frame).0
}

/// An event whose `data` is `data` and whose result is `result`.
fn event(data: u64, result: i64) -> [u8; EVENT] {
    let mut bytes = [0; EVENT];
    bytes[..8].copy_from_slice(&data.to_le_bytes());
    bytes[16..24].copy_from_slice(&result.to_le_bytes());
    bytes
}

/// Queues `events` and returns the room left.
fn submit(kernel: &mut Kernel, task: TaskId, context: i64, events: &[[u8; EVENT]]) -> i64 {
    let bytes = events.concat();
    let mut frame = FrameBuilder::new(nr::IO_SUBMIT, 1);
    frame
        .arg(0, context)
        .input(1, &bytes)
        .arg(2, len(bytes.len()));
    call(kernel, task, &frame).0
}

fn getevents(context: i64, min: i64, most: usize, timeout: Option<i64>) -> FrameBuilder {
    let mut frame = FrameBuilder::new(nr::IO_GETEVENTS, 1);
    frame
        .arg(0, context)
        .arg(1, min)
        .output(2, most * EVENT)
        .arg(3, len(most * EVENT));
    if let Some(nanos) = timeout {
        let mut bytes = vec![0; Timespec::SIZE];
        Timespec {
            tv_sec: nanos / 1_000_000_000,
            tv_nsec: nanos % 1_000_000_000,
        }
        .encode(&mut bytes);
        frame.input(4, &bytes);
    }
    frame
}

/// The `data` of each event a finished `io_getevents` returned.
fn data_of(reply: &Reply) -> Vec<u64> {
    let bytes = usize::try_from(reply.ret).expect("a count of bytes");
    reply.output()[..bytes]
        .chunks_exact(EVENT)
        .map(|event| u64::from_le_bytes(event[..8].try_into().expect("eight bytes")))
        .collect()
}

fn done(kernel: &mut Kernel, task: TaskId, frame: &FrameBuilder) -> Reply {
    match kernel.submit(task, Slot::Sync, frame.build()) {
        SysOutcome::Done(reply) => reply,
        other => panic!("a call that finishes: {other:?}"),
    }
}

#[test]
fn a_context_queues_events_in_order_and_hands_them_out() {
    let (mut kernel, _clock, task) = boot();
    assert_eq!(
        raw(&mut kernel, task, nr::IO_SETUP, &[0, CONTEXT]),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        raw(&mut kernel, task, nr::IO_SETUP, &[4, 0]),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        raw(&mut kernel, task, nr::IO_SETUP, &[1 << 20, CONTEXT]),
        errno(Errno::EAGAIN)
    );
    assert_eq!(raw(&mut kernel, task, nr::IO_SETUP, &[4, CONTEXT]), 0);
    assert_eq!(
        raw(&mut kernel, task, nr::IO_SETUP, &[4, CONTEXT]),
        errno(Errno::EINVAL)
    );

    assert_eq!(submit(&mut kernel, task, CONTEXT, &[]), 4, "room for four");
    assert_eq!(
        submit(&mut kernel, task, CONTEXT + 1, &[]),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        submit(
            &mut kernel,
            task,
            CONTEXT,
            &[event(1, 12), event(2, -5), event(3, 0)]
        ),
        1
    );
    // As many as fit, oldest first; the rest stays.
    let reply = done(&mut kernel, task, &getevents(CONTEXT, 1, 2, None));
    assert_eq!(data_of(&reply), [1, 2]);
    assert_eq!(
        i64::from_le_bytes(reply.output()[48..56].try_into().unwrap()),
        -5
    );
    assert_eq!(
        data_of(&done(&mut kernel, task, &getevents(CONTEXT, 0, 8, None))),
        [3]
    );
    assert_eq!(
        data_of(&done(&mut kernel, task, &getevents(CONTEXT, 0, 8, None))),
        [] as [u64; 0]
    );

    assert_eq!(
        done(&mut kernel, task, &getevents(CONTEXT, 3, 2, None)).ret,
        errno(Errno::EINVAL)
    );
    assert_eq!(
        done(&mut kernel, task, &getevents(CONTEXT, -1, 2, None)).ret,
        errno(Errno::EINVAL)
    );
    assert_eq!(
        done(&mut kernel, task, &getevents(CONTEXT + 1, 0, 2, None)).ret,
        errno(Errno::EINVAL)
    );

    assert_eq!(raw(&mut kernel, task, nr::IO_DESTROY, &[CONTEXT]), 0);
    assert_eq!(
        raw(&mut kernel, task, nr::IO_DESTROY, &[CONTEXT]),
        errno(Errno::EINVAL)
    );
}

#[test]
fn io_getevents_waits_for_the_least_it_was_asked_for_or_the_time() {
    let (mut kernel, clock, task) = boot();
    let other = kernel.create_thread(task).expect("a thread");
    assert_eq!(raw(&mut kernel, task, nr::IO_SETUP, &[8, CONTEXT]), 0);
    // Two are wanted: one is not enough to wake it.
    let wait = getevents(CONTEXT, 2, 4, None);
    assert_eq!(
        kernel.submit(task, Slot::Sync, wait.build()),
        SysOutcome::Blocked
    );
    submit(&mut kernel, other, CONTEXT, &[event(1, 0)]);
    assert_eq!(kernel.completions().count(), 0);
    submit(&mut kernel, other, CONTEXT, &[event(2, 0)]);
    let replies: Vec<Reply> = kernel.completions().collect();
    assert_eq!(replies.len(), 1);
    assert_eq!(data_of(&replies[0]), [1, 2]);

    // With a time: what is there when it is up, which may be nothing.
    let timed = getevents(CONTEXT, 2, 4, Some(20 * MILLI));
    assert_eq!(
        kernel.submit(task, Slot::Sync, timed.build()),
        SysOutcome::Blocked
    );
    submit(&mut kernel, other, CONTEXT, &[event(3, 0)]);
    clock.advance(21 * MILLI);
    kernel.tick();
    let replies: Vec<Reply> = kernel.completions().collect();
    assert_eq!(replies.len(), 1);
    assert_eq!(data_of(&replies[0]), [3]);
    assert_eq!(
        done(&mut kernel, task, &getevents(CONTEXT, 1, 4, Some(0))).ret,
        0
    );

    // A context destroyed under a waiter is no context.
    assert_eq!(
        kernel.submit(task, Slot::Sync, wait.build()),
        SysOutcome::Blocked
    );
    assert_eq!(raw(&mut kernel, other, nr::IO_DESTROY, &[CONTEXT]), 0);
    let replies: Vec<Reply> = kernel.completions().collect();
    assert_eq!(replies.len(), 1);
    assert_eq!(replies[0].ret, errno(Errno::EINVAL));
}
