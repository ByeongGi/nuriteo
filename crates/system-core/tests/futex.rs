//! futex queues: the runner passes the word it read, the kernel queues and wakes the waiters.

#![cfg(feature = "kernel")]

mod common;

use common::errno;
use system_core::abi::{Errno, FrameBuilder, NuriteoFutexWord, Timespec, futex, nr, signal};
use system_core::host::{TestClock, TestHost};
use system_core::wait::{Slot, SysOutcome};
use system_core::{Kernel, TaskId};

const WORD: u64 = 0x1000;
const OTHER: u64 = 0x2000;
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
            kernel,
            main,
            clock,
        }
    }

    fn thread(&mut self) -> TaskId {
        self.kernel.create_thread(self.main).expect("main exists")
    }

    fn submit(&mut self, task: TaskId, frame: &FrameBuilder) -> SysOutcome {
        self.kernel.submit(task, Slot::Sync, frame.build())
    }

    fn ret(&mut self, task: TaskId, frame: &FrameBuilder) -> i64 {
        match self.submit(task, frame) {
            SysOutcome::Done(reply) => reply.ret,
            other => panic!("expected a finished call, got {other:?}"),
        }
    }

    fn parks(&mut self, task: TaskId, frame: &FrameBuilder) {
        assert_eq!(self.submit(task, frame), SysOutcome::Blocked);
    }

    fn replies(&mut self) -> Vec<(TaskId, i64)> {
        self.kernel
            .completions()
            .map(|reply| (reply.task, reply.ret))
            .collect()
    }
}

fn word(addr: u64, value: u32) -> Vec<u8> {
    let mut bytes = vec![0; NuriteoFutexWord::SIZE];
    NuriteoFutexWord { addr, value }.encode(&mut bytes);
    bytes
}

fn op(op: u32, addr: u64, seen: u32, val: u32) -> FrameBuilder {
    let mut frame = FrameBuilder::new(nr::FUTEX, 1);
    frame
        .input(0, &word(addr, seen))
        .arg(1, i64::from(op | futex::FUTEX_PRIVATE_FLAG))
        .arg(2, i64::from(val));
    frame
}

fn wait(addr: u64, seen: u32, expected: u32) -> FrameBuilder {
    op(futex::FUTEX_WAIT, addr, seen, expected)
}

fn wake(addr: u64, count: u32) -> FrameBuilder {
    op(futex::FUTEX_WAKE, addr, 0, count)
}

fn timespec(nanos: i64) -> Vec<u8> {
    let mut bytes = vec![0; Timespec::SIZE];
    Timespec {
        tv_sec: nanos / 1_000_000_000,
        tv_nsec: nanos % 1_000_000_000,
    }
    .encode(&mut bytes);
    bytes
}

#[test]
fn a_wait_compares_the_word_the_runner_read() {
    let mut rig = Rig::new();
    let main = rig.main;
    assert_eq!(rig.ret(main, &wait(WORD, 1, 0)), errno(Errno::EAGAIN));
    assert_eq!(rig.ret(main, &wake(WORD, 1)), 0, "nobody waits");
    assert_eq!(rig.ret(main, &wait(WORD + 2, 0, 0)), errno(Errno::EINVAL));
    assert_eq!(
        rig.ret(main, &op(futex::FUTEX_WAIT_BITSET, WORD, 0, 0)),
        errno(Errno::EINVAL),
        "a zero bitset"
    );
    assert_eq!(
        rig.ret(main, &op(futex::FUTEX_LOCK_PI, WORD, 0, 0)),
        errno(Errno::ENOSYS)
    );
    let mut null = FrameBuilder::new(nr::FUTEX, 1);
    null.arg(1, i64::from(futex::FUTEX_WAKE)).arg(2, 1);
    assert_eq!(rig.ret(main, &null), errno(Errno::EFAULT));
}

#[test]
fn wakes_take_waiters_in_arrival_order_up_to_the_count() {
    let mut rig = Rig::new();
    let waiters: Vec<TaskId> = (0..3).map(|_| rig.thread()).collect();
    for waiter in &waiters {
        rig.parks(*waiter, &wait(WORD, 5, 5));
    }
    let main = rig.main;
    assert_eq!(rig.ret(main, &wake(OTHER, 9)), 0, "another word");
    assert_eq!(rig.ret(main, &wake(WORD, 2)), 2);
    let mut woken = rig.replies();
    woken.sort();
    assert_eq!(woken, [(waiters[0], 0), (waiters[1], 0)]);
    assert_eq!(rig.ret(main, &wake(WORD, i32::MAX.cast_unsigned())), 1);
    assert_eq!(rig.replies(), [(waiters[2], 0)]);
}

#[test]
fn bitset_wakes_choose_waiters_by_mask() {
    let mut rig = Rig::new();
    let (one, two) = (rig.thread(), rig.thread());
    let mut first = op(futex::FUTEX_WAIT_BITSET, WORD, 0, 0);
    first.arg(5, 0b01);
    let mut second = op(futex::FUTEX_WAIT_BITSET, WORD, 0, 0);
    second.arg(5, 0b10);
    rig.parks(one, &first);
    rig.parks(two, &second);
    let mut wake = op(futex::FUTEX_WAKE_BITSET, WORD, 0, 5);
    wake.arg(5, 0b10);
    let main = rig.main;
    assert_eq!(rig.ret(main, &wake), 1);
    assert_eq!(rig.replies(), [(two, 0)]);
    assert_eq!(rig.ret(main, &op(futex::FUTEX_WAKE, WORD, 0, 5)), 1);
    assert_eq!(rig.replies(), [(one, 0)]);
}

#[test]
fn relative_and_absolute_waits_time_out() {
    let mut rig = Rig::new();
    let waiter = rig.thread();
    let mut relative = wait(WORD, 0, 0);
    relative.input(3, &timespec(10 * MILLI));
    rig.parks(waiter, &relative);
    rig.clock.advance(10 * MILLI);
    rig.kernel.tick();
    assert_eq!(rig.replies(), [(waiter, errno(Errno::ETIMEDOUT))]);

    let at = rig.clock.monotonic();
    let deadline = at.tv_sec * 1_000_000_000 + at.tv_nsec + 5 * MILLI;
    let mut absolute = op(futex::FUTEX_WAIT_BITSET, WORD, 0, 0);
    absolute
        .input(3, &timespec(deadline))
        .arg(5, i64::from(u32::MAX));
    rig.parks(waiter, &absolute);
    rig.clock.advance(5 * MILLI);
    rig.kernel.tick();
    assert_eq!(rig.replies(), [(waiter, errno(Errno::ETIMEDOUT))]);

    let mut past = wait(WORD, 0, 0);
    past.input(3, &timespec(0));
    assert_eq!(rig.ret(waiter, &past), errno(Errno::ETIMEDOUT));
}

#[test]
fn requeue_moves_waiters_to_another_word() {
    let mut rig = Rig::new();
    let waiters: Vec<TaskId> = (0..3).map(|_| rig.thread()).collect();
    for waiter in &waiters {
        rig.parks(*waiter, &wait(WORD, 0, 0));
    }
    let mut stale = op(futex::FUTEX_CMP_REQUEUE, WORD, 4, 1);
    stale.arg(3, 1).input(4, &word(OTHER, 0)).arg(5, 3);
    let main = rig.main;
    assert_eq!(
        rig.ret(main, &stale),
        errno(Errno::EAGAIN),
        "the word moved on"
    );
    let mut requeue = op(futex::FUTEX_CMP_REQUEUE, WORD, 3, 1);
    requeue.arg(3, 1).input(4, &word(OTHER, 0)).arg(5, 3);
    assert_eq!(rig.ret(main, &requeue), 2, "one woken and one moved");
    assert_eq!(rig.replies(), [(waiters[0], 0)]);
    assert_eq!(rig.ret(main, &wake(OTHER, 5)), 1);
    assert_eq!(rig.replies(), [(waiters[1], 0)]);
    assert_eq!(rig.ret(main, &wake(WORD, 5)), 1);
    assert_eq!(rig.replies(), [(waiters[2], 0)]);
}

#[test]
fn signals_and_cancels_leave_the_queue() {
    let mut rig = Rig::new();
    let main = rig.main;
    common::catch(&mut rig.kernel, main, signal::SIGUSR1, 0);
    let (waiter, gone) = (rig.thread(), rig.thread());
    rig.parks(waiter, &wait(WORD, 0, 0));
    rig.parks(gone, &wait(WORD, 0, 0));
    assert!(rig.kernel.cancel(gone, Slot::Sync));
    let pid = rig.kernel.pid_of(main).expect("alive").as_u32();
    common::tgkill(&mut rig.kernel, main, pid, waiter, signal::SIGUSR1);
    assert_eq!(rig.replies(), [(waiter, errno(Errno::EINTR))]);
    assert_eq!(rig.ret(main, &wake(WORD, 5)), 0, "neither counts as woken");
}
