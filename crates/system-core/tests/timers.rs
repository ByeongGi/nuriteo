//! POSIX timers and interval timers: what they send and when, what they report, and their
//! errors.

#![cfg(feature = "kernel")]

mod common;

use common::{call, errno};
use system_core::abi::{
    EpollEvent, Errno, FrameBuilder, Itimerspec, Itimerval, Rlimit, Sigevent, Siginfo, Timespec,
    clock, epoll, nr, open, rlimit, signal, timer,
};
use system_core::host::{TestClock, TestHost};
use system_core::{Kernel, Pid, TaskId};

const SECOND: i64 = 1_000_000_000;
const MILLI: i64 = 1_000_000;

fn boot() -> (Kernel, TestClock, TaskId) {
    let host = TestHost::default();
    let clock = host.clock();
    let mut kernel = Kernel::new(host);
    let task = common::first(&mut kernel);
    (kernel, clock, task)
}

fn bit(signal: u32) -> u64 {
    1 << (signal - 1)
}

fn block(kernel: &mut Kernel, task: TaskId, signal: u32) {
    let mut frame = FrameBuilder::new(nr::RT_SIGPROCMASK, 1);
    frame
        .arg(0, i64::from(signal::SIG_BLOCK))
        .input(1, &bit(signal).to_le_bytes())
        .arg(3, 8);
    assert_eq!(call(kernel, task, &frame).0, 0);
}

/// Takes a pending `signal` of `task` without waiting: `None` when there is none.
fn take(kernel: &mut Kernel, task: TaskId, signal: u32) -> Option<Siginfo> {
    let mut zero = vec![0; Timespec::SIZE];
    Timespec::default().encode(&mut zero);
    let mut frame = FrameBuilder::new(nr::RT_SIGTIMEDWAIT, 1);
    frame
        .input(0, &bit(signal).to_le_bytes())
        .output(1, Siginfo::SIZE)
        .input(2, &zero)
        .arg(3, 8);
    let (ret, out) = call(kernel, task, &frame);
    if ret == errno(Errno::EAGAIN) {
        return None;
    }
    assert_eq!(ret, i64::from(signal));
    Some(Siginfo::decode(&out))
}

fn create(kernel: &mut Kernel, task: TaskId, clock: u32, event: Option<Sigevent>) -> i64 {
    let mut frame = FrameBuilder::new(nr::TIMER_CREATE, 1);
    frame.arg(0, i64::from(clock)).output(2, 4);
    if let Some(event) = event {
        let mut bytes = vec![0; Sigevent::SIZE];
        event.encode(&mut bytes);
        frame.input(1, &bytes);
    }
    let (ret, out) = call(kernel, task, &frame);
    if ret != 0 {
        return ret;
    }
    i64::from(i32::from_le_bytes(out[..4].try_into().unwrap()))
}

fn spec(value: i64, interval: i64) -> Vec<u8> {
    let mut bytes = vec![0; Itimerspec::SIZE];
    Itimerspec {
        it_interval_sec: interval / SECOND,
        it_interval_nsec: interval % SECOND,
        it_value_sec: value / SECOND,
        it_value_nsec: value % SECOND,
    }
    .encode(&mut bytes);
    bytes
}

/// `timer_settime`; returns the result and the old value's time left and interval.
fn settime(
    kernel: &mut Kernel,
    task: TaskId,
    id: i64,
    flags: u32,
    value: i64,
    interval: i64,
) -> (i64, i64, i64) {
    let mut frame = FrameBuilder::new(nr::TIMER_SETTIME, 1);
    frame
        .arg(0, id)
        .arg(1, i64::from(flags))
        .input(2, &spec(value, interval))
        .output(3, Itimerspec::SIZE);
    let (ret, out) = call(kernel, task, &frame);
    if ret != 0 {
        return (ret, 0, 0);
    }
    let old = Itimerspec::decode(&out);
    (
        0,
        old.it_value_sec * SECOND + old.it_value_nsec,
        old.it_interval_sec * SECOND + old.it_interval_nsec,
    )
}

/// `timer_gettime`: the result, the time left and the interval.
fn gettime(kernel: &mut Kernel, task: TaskId, id: i64) -> (i64, i64, i64) {
    let mut frame = FrameBuilder::new(nr::TIMER_GETTIME, 1);
    frame.arg(0, id).output(1, Itimerspec::SIZE);
    let (ret, out) = call(kernel, task, &frame);
    if ret != 0 {
        return (ret, 0, 0);
    }
    let now = Itimerspec::decode(&out);
    (
        0,
        now.it_value_sec * SECOND + now.it_value_nsec,
        now.it_interval_sec * SECOND + now.it_interval_nsec,
    )
}

fn raw(kernel: &mut Kernel, task: TaskId, number: u32, args: &[i64]) -> i64 {
    let mut frame = FrameBuilder::new(number, 1);
    for (index, arg) in args.iter().enumerate() {
        frame.arg(index, *arg);
    }
    call(kernel, task, &frame).0
}

fn itimer(value: i64, interval: i64) -> Vec<u8> {
    let mut bytes = vec![0; Itimerval::SIZE];
    Itimerval {
        it_interval_sec: interval / SECOND,
        it_interval_usec: interval % SECOND / 1000,
        it_value_sec: value / SECOND,
        it_value_usec: value % SECOND / 1000,
    }
    .encode(&mut bytes);
    bytes
}

/// `setitimer`: the result and the old value's time left and interval in nanoseconds.
fn setitimer(
    kernel: &mut Kernel,
    task: TaskId,
    which: u32,
    value: i64,
    interval: i64,
) -> (i64, i64, i64) {
    let mut frame = FrameBuilder::new(nr::SETITIMER, 1);
    frame
        .arg(0, i64::from(which))
        .input(1, &itimer(value, interval))
        .output(2, Itimerval::SIZE);
    let (ret, out) = call(kernel, task, &frame);
    if ret != 0 {
        return (ret, 0, 0);
    }
    let old = Itimerval::decode(&out);
    (
        0,
        old.it_value_sec * SECOND + old.it_value_usec * 1000,
        old.it_interval_sec * SECOND + old.it_interval_usec * 1000,
    )
}

#[test]
fn a_timer_without_an_event_sends_sigalrm_with_its_id_when_it_expires() {
    let (mut kernel, clock, task) = boot();
    block(&mut kernel, task, signal::SIGALRM);
    assert_eq!(create(&mut kernel, task, clock::CLOCK_MONOTONIC, None), 0);
    assert_eq!(create(&mut kernel, task, clock::CLOCK_MONOTONIC, None), 1);
    assert_eq!(settime(&mut kernel, task, 1, 0, SECOND, 0), (0, 0, 0));
    let wake = clock.wake_request().expect("the host is asked to wake");
    let asked = wake.tv_sec * SECOND + wake.tv_nsec;
    assert!((SECOND..SECOND + MILLI).contains(&asked), "{asked}");

    clock.advance(SECOND / 2);
    kernel.tick();
    assert_eq!(take(&mut kernel, task, signal::SIGALRM), None);
    let (ret, left, interval) = gettime(&mut kernel, task, 1);
    assert_eq!((ret, interval), (0, 0));
    assert!((SECOND / 2 - MILLI..=SECOND / 2).contains(&left), "{left}");

    clock.advance(SECOND);
    kernel.tick();
    let info = take(&mut kernel, task, signal::SIGALRM).expect("the timer's signal");
    assert_eq!(info.si_code, signal::SI_TIMER);
    assert_eq!(info.si_pid, 1, "si_tid is the timer");
    assert_eq!(info.si_uid, 0, "no overrun");
    assert_eq!(
        (info.si_status, info.si_value_high),
        (1, 0),
        "si_value is the id"
    );
    assert_eq!(gettime(&mut kernel, task, 1), (0, 0, 0), "it expired once");
    clock.advance(10 * SECOND);
    kernel.tick();
    assert_eq!(take(&mut kernel, task, signal::SIGALRM), None);
}

#[test]
fn an_interval_timer_reports_the_expirations_one_signal_stood_for() {
    let (mut kernel, clock, task) = boot();
    block(&mut kernel, task, signal::SIGUSR1);
    let event = Sigevent {
        sigev_value: 0x1122_3344_5566_7788,
        sigev_signo: signal::SIGUSR1.cast_signed(),
        sigev_notify: signal::SIGEV_SIGNAL.cast_signed(),
        sigev_notify_thread_id: 0,
    };
    let id = create(&mut kernel, task, clock::CLOCK_MONOTONIC, Some(event));
    assert_eq!(id, 0);
    assert_eq!(
        settime(&mut kernel, task, id, 0, 100 * MILLI, 100 * MILLI).0,
        0
    );
    clock.advance(450 * MILLI);
    kernel.tick();
    let info = take(&mut kernel, task, signal::SIGUSR1).expect("the timer's signal");
    assert_eq!(info.si_uid, 3, "due at 100, 200, 300 and 400 ms");
    assert_eq!(info.si_status.cast_unsigned(), 0x5566_7788);
    assert_eq!(info.si_value_high.cast_unsigned(), 0x1122_3344);
    assert_eq!(raw(&mut kernel, task, nr::TIMER_GETOVERRUN, &[id]), 3);
    let (ret, left, interval) = gettime(&mut kernel, task, id);
    assert_eq!((ret, interval), (0, 100 * MILLI));
    assert!((0..=50 * MILLI).contains(&left), "{left}");

    let (ret, left, interval) = settime(&mut kernel, task, id, 0, 0, 0);
    assert_eq!(
        (ret, interval),
        (0, 100 * MILLI),
        "the old value is what was set"
    );
    assert!(left > 0);
    assert_eq!(
        gettime(&mut kernel, task, id),
        (0, 0, 0),
        "a zero value disarms"
    );
    clock.advance(SECOND);
    kernel.tick();
    assert_eq!(take(&mut kernel, task, signal::SIGUSR1), None);
}

#[test]
fn a_timer_for_a_thread_signals_that_thread() {
    let (mut kernel, clock, task) = boot();
    let thread = kernel.create_thread(task).expect("the process exists");
    block(&mut kernel, task, signal::SIGUSR2);
    block(&mut kernel, thread, signal::SIGUSR2);
    let event = |tid: u32| Sigevent {
        sigev_value: 7,
        sigev_signo: signal::SIGUSR2.cast_signed(),
        sigev_notify: signal::SIGEV_THREAD_ID.cast_signed(),
        sigev_notify_thread_id: tid.cast_signed(),
    };
    assert_eq!(
        create(&mut kernel, task, clock::CLOCK_MONOTONIC, Some(event(9999))),
        errno(Errno::EINVAL),
        "a thread of another process, or none"
    );
    let id = create(
        &mut kernel,
        task,
        clock::CLOCK_MONOTONIC,
        Some(event(thread.as_u32())),
    );
    assert_eq!(id, 0);
    assert_eq!(settime(&mut kernel, task, id, 0, MILLI, 0).0, 0);
    clock.advance(SECOND);
    kernel.tick();
    assert_eq!(take(&mut kernel, task, signal::SIGUSR2), None);
    let info = take(&mut kernel, thread, signal::SIGUSR2).expect("the thread's signal");
    assert_eq!((info.si_code, info.si_status), (signal::SI_TIMER, 7));
}

#[test]
fn an_absolute_time_on_the_wall_clock_that_passed_expires_at_once() {
    let (mut kernel, clock, task) = boot();
    block(&mut kernel, task, signal::SIGALRM);
    let id = create(&mut kernel, task, clock::CLOCK_REALTIME, None);
    assert_eq!(
        settime(&mut kernel, task, id, timer::TIMER_ABSTIME, 1, 0).0,
        0
    );
    clock.advance(MILLI);
    kernel.tick();
    assert!(take(&mut kernel, task, signal::SIGALRM).is_some());
}

/// The test clock moves each time it is read, as a busy machine's does between two readings.
#[test]
fn a_wait_for_a_wall_time_does_not_end_before_it() {
    use system_core::wait::{Slot, SysOutcome};
    let wall = |seconds: i64| (TestHost::EPOCH_SECS + seconds) * SECOND;
    let due = |clock: &TestClock| {
        let at = clock.wake_request().expect("something is waited for");
        at.tv_sec * SECOND + at.tv_nsec
    };

    let (mut kernel, clock, task) = boot();
    let id = create(&mut kernel, task, clock::CLOCK_REALTIME, None);
    let set = settime(&mut kernel, task, id, timer::TIMER_ABSTIME, wall(5), 0);
    assert_eq!(set.0, 0);
    assert!((5 * SECOND..5 * SECOND + MILLI).contains(&due(&clock)));

    let (mut kernel, clock, task) = boot();
    let of_wall_time = [i64::from(clock::CLOCK_REALTIME), 0];
    let fd = raw(&mut kernel, task, nr::TIMERFD_CREATE, &of_wall_time);
    let set = timerfd_set(&mut kernel, task, fd, TFD_TIMER_ABSTIME, wall(5), 0);
    assert_eq!(set, 0);
    assert!((5 * SECOND..5 * SECOND + MILLI).contains(&due(&clock)));

    let (mut kernel, clock, task) = boot();
    let mut sleep = FrameBuilder::new(nr::CLOCK_NANOSLEEP, 1);
    sleep
        .arg(0, i64::from(clock::CLOCK_REALTIME))
        .arg(1, i64::from(timer::TIMER_ABSTIME))
        .input(2, &spec(wall(5), 0)[16..])
        .output(3, 16);
    assert_eq!(
        kernel.submit(task, Slot::Sync, sleep.build()),
        SysOutcome::Blocked
    );
    assert!((5 * SECOND..5 * SECOND + MILLI).contains(&due(&clock)));
}

#[test]
fn a_deleted_timer_is_gone() {
    let (mut kernel, clock, task) = boot();
    block(&mut kernel, task, signal::SIGALRM);
    let id = create(&mut kernel, task, clock::CLOCK_MONOTONIC, None);
    assert_eq!(settime(&mut kernel, task, id, 0, MILLI, MILLI).0, 0);
    assert_eq!(raw(&mut kernel, task, nr::TIMER_DELETE, &[id]), 0);
    clock.advance(SECOND);
    kernel.tick();
    assert_eq!(take(&mut kernel, task, signal::SIGALRM), None);
    let gone = errno(Errno::EINVAL);
    assert_eq!(gettime(&mut kernel, task, id).0, gone);
    assert_eq!(settime(&mut kernel, task, id, 0, MILLI, 0).0, gone);
    assert_eq!(raw(&mut kernel, task, nr::TIMER_GETOVERRUN, &[id]), gone);
    assert_eq!(raw(&mut kernel, task, nr::TIMER_DELETE, &[id]), gone);
    assert_eq!(
        create(&mut kernel, task, clock::CLOCK_MONOTONIC, None),
        id,
        "the id is free"
    );
}

#[test]
fn a_signal_a_timer_sent_goes_with_what_the_timer_was_set_to() {
    let (mut kernel, clock, task) = boot();
    block(&mut kernel, task, signal::SIGALRM);
    let id = create(&mut kernel, task, clock::CLOCK_MONOTONIC, None);
    let expired = |kernel: &mut Kernel| {
        assert_eq!(settime(kernel, task, id, 0, MILLI, MILLI).0, 0);
        clock.advance(5 * MILLI);
        kernel.tick();
    };
    expired(&mut kernel);
    assert_eq!(settime(&mut kernel, task, id, 0, SECOND, 0).0, 0);
    assert_eq!(take(&mut kernel, task, signal::SIGALRM), None, "set anew");
    expired(&mut kernel);
    assert_eq!(raw(&mut kernel, task, nr::TIMER_DELETE, &[id]), 0);
    assert_eq!(take(&mut kernel, task, signal::SIGALRM), None, "deleted");
    // The next timer has its id, and none of its expirations.
    assert_eq!(create(&mut kernel, task, clock::CLOCK_MONOTONIC, None), id);
    assert_eq!(settime(&mut kernel, task, id, 0, MILLI, 0).0, 0);
    clock.advance(2 * MILLI);
    kernel.tick();
    let info = take(&mut kernel, task, signal::SIGALRM).expect("the new timer's signal");
    assert_eq!(info.si_uid, 0, "once");
}

#[test]
fn timer_calls_reject_what_linux_rejects() {
    let (mut kernel, _clock, task) = boot();
    let invalid = errno(Errno::EINVAL);
    assert_eq!(create(&mut kernel, task, 99, None), invalid);
    assert_eq!(
        create(&mut kernel, task, clock::CLOCK_REALTIME_ALARM, None),
        errno(Errno::EPERM)
    );
    let event = |signo: i32, notify: i32| Sigevent {
        sigev_value: 0,
        sigev_signo: signo,
        sigev_notify: notify,
        sigev_notify_thread_id: 0,
    };
    let by_signal = signal::SIGEV_SIGNAL.cast_signed();
    assert_eq!(
        create(
            &mut kernel,
            task,
            clock::CLOCK_MONOTONIC,
            Some(event(0, by_signal))
        ),
        invalid
    );
    assert_eq!(
        create(
            &mut kernel,
            task,
            clock::CLOCK_MONOTONIC,
            Some(event(65, by_signal))
        ),
        invalid
    );
    assert_eq!(
        create(
            &mut kernel,
            task,
            clock::CLOCK_MONOTONIC,
            Some(event(10, 2))
        ),
        invalid,
        "SIGEV_THREAD is the C library's"
    );
    let none = signal::SIGEV_NONE.cast_signed();
    let id = create(
        &mut kernel,
        task,
        clock::CLOCK_MONOTONIC,
        Some(event(0, none)),
    );
    assert_eq!(id, 0, "SIGEV_NONE takes any signal number");
    assert_eq!(
        settime(&mut kernel, task, id, 2, MILLI, 0).0,
        invalid,
        "an unknown flag"
    );
    let mut frame = FrameBuilder::new(nr::TIMER_SETTIME, 1);
    let mut bytes = vec![0; Itimerspec::SIZE];
    Itimerspec {
        it_value_nsec: SECOND,
        ..Itimerspec::default()
    }
    .encode(&mut bytes);
    frame.arg(0, id).input(2, &bytes);
    assert_eq!(
        call(&mut kernel, task, &frame).0,
        invalid,
        "nanoseconds of a second or more"
    );
}

#[test]
fn the_real_interval_timer_sends_sigalrm_from_the_kernel() {
    let (mut kernel, clock, task) = boot();
    block(&mut kernel, task, signal::SIGALRM);
    assert_eq!(
        setitimer(&mut kernel, task, timer::ITIMER_REAL, 2 * SECOND, 0),
        (0, 0, 0)
    );
    clock.advance(SECOND);
    let mut frame = FrameBuilder::new(nr::GETITIMER, 1);
    frame
        .arg(0, i64::from(timer::ITIMER_REAL))
        .output(1, Itimerval::SIZE);
    let (ret, out) = call(&mut kernel, task, &frame);
    let now = Itimerval::decode(&out);
    assert_eq!((ret, now.it_value_sec, now.it_interval_sec), (0, 0, 0));
    assert!(
        (990_000..=1_000_000).contains(&now.it_value_usec),
        "{now:?}"
    );

    // Setting it again replaces it and reports what was left: `alarm` is this.
    let (ret, left, _) = setitimer(&mut kernel, task, timer::ITIMER_REAL, 500 * MILLI, 0);
    assert_eq!(ret, 0);
    assert!((990 * MILLI..=SECOND).contains(&left), "{left}");
    clock.advance(SECOND);
    kernel.tick();
    let info = take(&mut kernel, task, signal::SIGALRM).expect("the alarm");
    assert_eq!(info.si_code, signal::SI_KERNEL.cast_signed());
    assert_eq!((info.si_pid, info.si_uid), (0, 0));
    clock.advance(10 * SECOND);
    kernel.tick();
    assert_eq!(
        take(&mut kernel, task, signal::SIGALRM),
        None,
        "it had no interval"
    );

    assert_eq!(
        setitimer(&mut kernel, task, 3, SECOND, 0).0,
        errno(Errno::EINVAL)
    );
    let mut frame = FrameBuilder::new(nr::SETITIMER, 1);
    let mut bytes = vec![0; Itimerval::SIZE];
    Itimerval {
        it_value_usec: 1_000_000,
        ..Itimerval::default()
    }
    .encode(&mut bytes);
    frame.arg(0, 0).input(1, &bytes);
    assert_eq!(call(&mut kernel, task, &frame).0, errno(Errno::EINVAL));
}

#[test]
fn the_virtual_timer_leaves_out_the_time_in_the_kernel() {
    let (mut kernel, clock, task) = boot();
    block(&mut kernel, task, signal::SIGPROF);
    block(&mut kernel, task, signal::SIGVTALRM);
    for which in [timer::ITIMER_VIRTUAL, timer::ITIMER_PROF] {
        assert_eq!(
            setitimer(&mut kernel, task, which, 20 * MILLI, 0).0,
            0,
            "{which}"
        );
    }
    // Each call takes the test's clock a microsecond or more, all of it in the kernel but one.
    let mut ask = FrameBuilder::new(nr::GETPPID, 1);
    ask.arg(0, 0);
    let fired = (0..50_000).any(|_| {
        call(&mut kernel, task, &ask);
        kernel.tick();
        take(&mut kernel, task, signal::SIGPROF).is_some()
    });
    assert!(
        fired,
        "the time in the kernel counts for the profiling timer"
    );
    assert_eq!(take(&mut kernel, task, signal::SIGVTALRM), None);
    clock.advance(20 * MILLI);
    kernel.tick();
    assert!(take(&mut kernel, task, signal::SIGVTALRM).is_some());
}

#[test]
fn the_profiling_timer_counts_the_time_the_process_runs() {
    let (mut kernel, clock, task) = boot();
    block(&mut kernel, task, signal::SIGPROF);
    assert_eq!(
        setitimer(
            &mut kernel,
            task,
            timer::ITIMER_PROF,
            100 * MILLI,
            100 * MILLI
        )
        .0,
        0
    );
    assert!(
        clock.wake_request().is_some(),
        "a running thread may use the time up"
    );
    clock.advance(250 * MILLI);
    kernel.tick();
    let info = take(&mut kernel, task, signal::SIGPROF).expect("the profiling signal");
    assert_eq!(info.si_code, signal::SI_KERNEL.cast_signed());
    assert_eq!(setitimer(&mut kernel, task, timer::ITIMER_PROF, 0, 0).0, 0);
    clock.advance(SECOND);
    kernel.tick();
    assert_eq!(
        take(&mut kernel, task, signal::SIGPROF),
        None,
        "a zero value stops it"
    );
}

const TFD_NONBLOCK: i64 = 0o4000;
const TFD_TIMER_ABSTIME: i64 = 1;

fn timerfd_set(
    kernel: &mut Kernel,
    task: TaskId,
    fd: i64,
    flags: i64,
    value: i64,
    interval: i64,
) -> i64 {
    let mut frame = FrameBuilder::new(nr::TIMERFD_SETTIME, 1);
    frame
        .arg(0, fd)
        .arg(1, flags)
        .input(2, &spec(value, interval))
        .output(3, Itimerspec::SIZE);
    call(kernel, task, &frame).0
}

fn timerfd_left(kernel: &mut Kernel, task: TaskId, fd: i64) -> (i64, i64) {
    let mut frame = FrameBuilder::new(nr::TIMERFD_GETTIME, 1);
    frame.arg(0, fd).output(1, Itimerspec::SIZE);
    let (ret, out) = call(kernel, task, &frame);
    assert_eq!(ret, 0);
    let now = Itimerspec::decode(&out);
    (
        now.it_value_sec * SECOND + now.it_value_nsec,
        now.it_interval_sec * SECOND + now.it_interval_nsec,
    )
}

fn read_count(fd: i64) -> Vec<u8> {
    let mut frame = FrameBuilder::new(nr::READ, 1);
    frame.arg(0, fd).output(1, 8).arg(2, 8);
    frame.build()
}

fn count(reply: &system_core::wait::Reply) -> u64 {
    assert_eq!(reply.ret, 8);
    u64::from_le_bytes(reply.output()[..8].try_into().expect("eight bytes"))
}

#[test]
fn a_timerfd_is_read_as_the_expirations_since_the_last_read() {
    use system_core::wait::{Slot, SysOutcome};
    let (mut kernel, clock, task) = boot();
    let fd = raw(
        &mut kernel,
        task,
        nr::TIMERFD_CREATE,
        &[i64::from(clock::CLOCK_MONOTONIC), 0],
    );
    assert!(fd >= 0);
    assert_eq!(timerfd_left(&mut kernel, task, fd), (0, 0), "disarmed");
    assert_eq!(timerfd_set(&mut kernel, task, fd, 0, SECOND, SECOND / 4), 0);
    let wake = clock.wake_request().expect("the host is asked to wake");
    let asked = wake.tv_sec * SECOND + wake.tv_nsec;
    assert!((SECOND..SECOND + MILLI).contains(&asked), "{asked}");

    // A read waits for the first expiration, which the tick brings.
    assert_eq!(
        kernel.submit(task, Slot::Sync, read_count(fd)),
        SysOutcome::Blocked
    );
    clock.advance(SECOND / 2);
    kernel.tick();
    assert_eq!(kernel.completions().count(), 0);
    clock.advance_to(wake);
    kernel.tick();
    let replies: Vec<_> = kernel.completions().collect();
    assert_eq!(replies.iter().map(count).collect::<Vec<_>>(), [1]);

    // Three more intervals pass without a tick: a read counts them itself.
    clock.advance(3 * SECOND / 4 + MILLI);
    match kernel.submit(task, Slot::Sync, read_count(fd)) {
        SysOutcome::Done(reply) => assert_eq!(count(&reply), 3),
        other => panic!("the read did not finish: {other:?}"),
    }
    let (left, interval) = timerfd_left(&mut kernel, task, fd);
    assert_eq!(interval, SECOND / 4);
    assert!((1..SECOND / 4).contains(&left), "{left}");

    // Setting it again forgets what was not read; zero disarms it.
    clock.advance(SECOND);
    assert_eq!(timerfd_set(&mut kernel, task, fd, 0, 0, 0), 0);
    assert_eq!(timerfd_left(&mut kernel, task, fd), (0, 0));
    assert_eq!(
        kernel.submit(task, Slot::Sync, read_count(fd)),
        SysOutcome::Blocked
    );
}

#[test]
fn a_timerfd_is_readable_to_poll_once_it_expired_and_takes_the_wall_clock() {
    use system_core::wait::{Slot, SysOutcome};
    let (mut kernel, clock, task) = boot();
    let fd = raw(
        &mut kernel,
        task,
        nr::TIMERFD_CREATE,
        &[i64::from(clock::CLOCK_REALTIME), TFD_NONBLOCK],
    );
    match kernel.submit(task, Slot::Sync, read_count(fd)) {
        SysOutcome::Done(reply) => assert_eq!(reply.ret, errno(Errno::EAGAIN)),
        other => panic!("a read without O_NONBLOCK semantics: {other:?}"),
    }
    // An epoll that watches it waits until the tick expires it.
    let ep = raw(&mut kernel, task, nr::EPOLL_CREATE1, &[0]);
    let mut event = vec![0; EpollEvent::SIZE];
    EpollEvent {
        events: epoll::EPOLLIN,
        data: 7,
    }
    .encode(&mut event);
    let mut add = FrameBuilder::new(nr::EPOLL_CTL, 1);
    add.arg(0, ep)
        .arg(1, i64::from(epoll::EPOLL_CTL_ADD))
        .arg(2, fd)
        .input(3, &event);
    assert_eq!(call(&mut kernel, task, &add).0, 0);
    let mut wait = FrameBuilder::new(nr::EPOLL_PWAIT, 1);
    wait.arg(0, ep)
        .output(1, EpollEvent::SIZE)
        .arg(2, 1)
        .arg(3, -1);
    assert_eq!(timerfd_set(&mut kernel, task, fd, 0, SECOND, 0), 0);
    assert_eq!(
        kernel.submit(task, Slot::Sync, wait.build()),
        SysOutcome::Blocked
    );
    clock.advance(SECOND + MILLI);
    kernel.tick();
    let replies: Vec<_> = kernel.completions().collect();
    assert_eq!(
        replies.iter().map(|reply| reply.ret).collect::<Vec<_>>(),
        [1]
    );
    assert_eq!(EpollEvent::decode(replies[0].output()).data, 7);
    match kernel.submit(task, Slot::Sync, read_count(fd)) {
        SysOutcome::Done(reply) => assert_eq!(count(&reply), 1),
        other => panic!("the read did not finish: {other:?}"),
    }

    // An absolute wall time that passed is due at once.
    assert_eq!(
        timerfd_set(&mut kernel, task, fd, TFD_TIMER_ABSTIME, 1, 0),
        0
    );
    match kernel.submit(task, Slot::Sync, read_count(fd)) {
        SysOutcome::Done(reply) => assert_eq!(count(&reply), 1),
        other => panic!("the read did not finish: {other:?}"),
    }

    assert_eq!(
        raw(
            &mut kernel,
            task,
            nr::TIMERFD_CREATE,
            &[i64::from(clock::CLOCK_PROCESS_CPUTIME_ID), 0]
        ),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        raw(&mut kernel, task, nr::TIMERFD_CREATE, &[0, 1]),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        timerfd_set(&mut kernel, task, fd, 4, SECOND, 0),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        timerfd_set(&mut kernel, task, ep, 0, SECOND, 0),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        timerfd_set(&mut kernel, task, 77, 0, SECOND, 0),
        errno(Errno::EBADF)
    );
}

/// The test clock moves a little each time it is read: times are compared within a millisecond.
macro_rules! assert_near {
    ($left:expr, $right:expr $(,)?) => {{
        let (left, right): (i64, i64) = ($left, $right);
        assert!((left - right).abs() < MILLI, "{left} is not near {right}");
    }};
}

fn root(kernel: &mut Kernel) -> TaskId {
    kernel
        .create_process_as(
            system_core::Pid::INIT,
            system_core::ProcessImage::default(),
            true,
        )
        .expect("a root process")
}

/// A clock's time in nanoseconds.
fn time_of(kernel: &mut Kernel, task: TaskId, clock: u32) -> i64 {
    let mut frame = FrameBuilder::new(nr::CLOCK_GETTIME, 1);
    frame.arg(0, i64::from(clock)).output(1, Timespec::SIZE);
    let (ret, out) = call(kernel, task, &frame);
    assert_eq!(ret, 0);
    let now = Timespec::decode(&out);
    now.tv_sec * SECOND + now.tv_nsec
}

fn set_clock(kernel: &mut Kernel, task: TaskId, clock: u32, tv_sec: i64, tv_nsec: i64) -> i64 {
    let mut bytes = vec![0; Timespec::SIZE];
    Timespec { tv_sec, tv_nsec }.encode(&mut bytes);
    let mut frame = FrameBuilder::new(nr::CLOCK_SETTIME, 1);
    frame.arg(0, i64::from(clock)).input(1, &bytes);
    call(kernel, task, &frame).0
}

fn settimeofday(
    kernel: &mut Kernel,
    task: TaskId,
    time: Option<(i64, i64)>,
    west: Option<i64>,
) -> i64 {
    let mut frame = FrameBuilder::new(nr::SETTIMEOFDAY, 1);
    let bytes: Vec<u8> = time
        .map(|(sec, usec)| [sec.to_le_bytes(), usec.to_le_bytes()].concat())
        .unwrap_or_default();
    frame
        .input(0, &bytes)
        .arg(1, common::len(bytes.len()))
        .arg(2, i64::from(west.is_some()))
        .arg(3, west.unwrap_or(0));
    call(kernel, task, &frame).0
}

#[test]
fn the_wall_clock_is_set_by_an_administrator_for_everyone() {
    let (mut kernel, clock, user) = boot();
    let admin = root(&mut kernel);
    clock.advance(SECOND);
    let wall = time_of(&mut kernel, user, clock::CLOCK_REALTIME);
    let steady = time_of(&mut kernel, user, clock::CLOCK_MONOTONIC);
    let day = 86_400;
    let target = wall / SECOND + day;
    // Linux looks at the time before it looks at who asks.
    assert_eq!(
        set_clock(&mut kernel, user, clock::CLOCK_REALTIME, target, SECOND),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        set_clock(&mut kernel, user, clock::CLOCK_REALTIME, target, 0),
        errno(Errno::EPERM)
    );
    assert_near!(time_of(&mut kernel, user, clock::CLOCK_REALTIME), wall);
    // Only the wall clock can be set at all.
    assert_eq!(
        set_clock(&mut kernel, admin, clock::CLOCK_MONOTONIC, target, 0),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        set_clock(
            &mut kernel,
            admin,
            clock::CLOCK_PROCESS_CPUTIME_ID,
            target,
            0
        ),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        set_clock(&mut kernel, admin, 99, target, 0),
        errno(Errno::EINVAL)
    );
    // A time at which the machine would have started before 1970.
    assert_eq!(
        set_clock(&mut kernel, admin, clock::CLOCK_REALTIME, 0, 0),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        set_clock(&mut kernel, admin, clock::CLOCK_REALTIME, target, 5),
        0
    );
    assert_near!(
        time_of(&mut kernel, user, clock::CLOCK_REALTIME),
        target * SECOND + 5
    );
    assert_near!(time_of(&mut kernel, user, clock::CLOCK_MONOTONIC), steady);
    // It goes on from there.
    clock.advance(SECOND);
    assert_near!(
        time_of(&mut kernel, user, clock::CLOCK_REALTIME),
        (target + 1) * SECOND + 5
    );
    // A file made now is of that time.
    let made = common::openat(
        "/tmp/after",
        system_core::abi::open::O_CREAT | system_core::abi::open::O_WRONLY,
        0o644,
    );
    let fd = call(&mut kernel, user, &made).0;
    assert!(fd >= 0);
    let mut stat = FrameBuilder::new(nr::FSTAT, 1);
    stat.arg(0, fd).output(1, system_core::abi::Stat::SIZE);
    let (ret, out) = call(&mut kernel, user, &stat);
    assert_eq!(ret, 0);
    assert_eq!(system_core::abi::Stat::decode(&out).st_mtime, target + 1);

    // settimeofday: the same clock in microseconds, and a timezone that is only kept.
    assert_eq!(
        settimeofday(&mut kernel, user, None, None),
        errno(Errno::EPERM)
    );
    assert_eq!(
        settimeofday(&mut kernel, admin, Some((target, 1_000_001)), None),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        settimeofday(&mut kernel, admin, None, Some(16 * 60)),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        settimeofday(
            &mut kernel,
            admin,
            Some((target - day, 250_000)),
            Some(-540)
        ),
        0
    );
    assert_near!(
        time_of(&mut kernel, user, clock::CLOCK_REALTIME),
        (target - day) * SECOND + 250 * MILLI
    );
    let mut get = FrameBuilder::new(nr::GETTIMEOFDAY, 1);
    get.output(0, 16).output(1, 8);
    let (ret, out) = call(&mut kernel, user, &get);
    assert_eq!(ret, 0);
    assert_eq!(
        i64::from_le_bytes(out[..8].try_into().unwrap()),
        target - day
    );
    assert_eq!(i32::from_le_bytes(out[16..20].try_into().unwrap()), -540);
}

#[test]
fn timers_set_to_a_wall_time_move_when_the_wall_clock_is_set() {
    use system_core::wait::{Slot, SysOutcome};
    const TFD_TIMER_CANCEL_ON_SET: i64 = 2;
    let (mut kernel, clock, task) = boot();
    let admin = root(&mut kernel);
    block(&mut kernel, task, signal::SIGALRM);
    clock.advance(SECOND);
    let wall = time_of(&mut kernel, task, clock::CLOCK_REALTIME);
    let realtime = i64::from(clock::CLOCK_REALTIME);
    // Three timers due in ten seconds of wall time, and one due in ten seconds whatever the wall says.
    let cancelled = raw(
        &mut kernel,
        task,
        nr::TIMERFD_CREATE,
        &[realtime, TFD_NONBLOCK],
    );
    let moved = raw(
        &mut kernel,
        task,
        nr::TIMERFD_CREATE,
        &[realtime, TFD_NONBLOCK],
    );
    let relative = raw(
        &mut kernel,
        task,
        nr::TIMERFD_CREATE,
        &[realtime, TFD_NONBLOCK],
    );
    let due = wall + 10 * SECOND;
    let how = TFD_TIMER_ABSTIME | TFD_TIMER_CANCEL_ON_SET;
    assert_eq!(timerfd_set(&mut kernel, task, cancelled, how, due, 0), 0);
    assert_eq!(
        timerfd_set(&mut kernel, task, moved, TFD_TIMER_ABSTIME, due, 0),
        0
    );
    assert_eq!(
        timerfd_set(
            &mut kernel,
            task,
            relative,
            TFD_TIMER_CANCEL_ON_SET,
            10 * SECOND,
            0
        ),
        0
    );
    let posix = create(&mut kernel, task, clock::CLOCK_REALTIME, None);
    assert_eq!(
        settime(&mut kernel, task, posix, timer::TIMER_ABSTIME, due, 0).0,
        0
    );

    // The wall clock jumps nine seconds ahead.
    assert_eq!(
        set_clock(
            &mut kernel,
            admin,
            clock::CLOCK_REALTIME,
            (wall + 9 * SECOND) / SECOND,
            (wall + 9 * SECOND) % SECOND
        ),
        0
    );
    let read = |kernel: &mut Kernel, fd: i64| match kernel.submit(task, Slot::Sync, read_count(fd))
    {
        SysOutcome::Done(reply) => reply,
        other => panic!("a read that does not wait: {other:?}"),
    };
    // The one that asked hears of it, once; the others do not.
    assert_eq!(read(&mut kernel, cancelled).ret, errno(Errno::ECANCELED));
    assert_eq!(read(&mut kernel, cancelled).ret, errno(Errno::EAGAIN));
    assert_eq!(read(&mut kernel, moved).ret, errno(Errno::EAGAIN));
    assert_eq!(read(&mut kernel, relative).ret, errno(Errno::EAGAIN));
    assert_near!(timerfd_left(&mut kernel, task, cancelled).0, SECOND);
    assert_near!(timerfd_left(&mut kernel, task, moved).0, SECOND);
    assert_near!(timerfd_left(&mut kernel, task, relative).0, 10 * SECOND);
    assert_near!(gettime(&mut kernel, task, posix).1, SECOND);

    clock.advance(SECOND + MILLI);
    kernel.tick();
    assert_eq!(count(&read(&mut kernel, cancelled)), 1);
    assert_eq!(count(&read(&mut kernel, moved)), 1);
    assert_eq!(read(&mut kernel, relative).ret, errno(Errno::EAGAIN));
    assert!(take(&mut kernel, task, signal::SIGALRM).is_some());

    // Set back, a wall time is further away.
    assert_eq!(
        timerfd_set(
            &mut kernel,
            task,
            moved,
            TFD_TIMER_ABSTIME,
            due + 20 * SECOND,
            0
        ),
        0
    );
    let left = timerfd_left(&mut kernel, task, moved).0;
    assert_eq!(
        set_clock(
            &mut kernel,
            admin,
            clock::CLOCK_REALTIME,
            wall / SECOND,
            wall % SECOND
        ),
        0
    );
    let now = time_of(&mut kernel, task, clock::CLOCK_REALTIME);
    assert_near!(now, wall);
    assert_near!(
        timerfd_left(&mut kernel, task, moved).0,
        due + 20 * SECOND - wall
    );
    assert!(timerfd_left(&mut kernel, task, moved).0 > left);
}

const TIMEX: usize = 208;

/// `adjtimex` on `clock`, or the plain call for `None`: the return value and the struct.
fn adjust(kernel: &mut Kernel, task: TaskId, clock: Option<u32>, request: &[u8]) -> (i64, Vec<u8>) {
    let (number, at) = match clock {
        Some(_) => (nr::CLOCK_ADJTIME, 1),
        None => (nr::ADJTIMEX, 0),
    };
    let mut frame = FrameBuilder::new(number, 1);
    if let Some(clock) = clock {
        frame.arg(0, i64::from(clock));
    }
    frame
        .input(at, request)
        .arg(at + 1, common::len(request.len()))
        .output(at + 2, TIMEX);
    call(kernel, task, &frame)
}

fn timex(modes: u32, fields: &[(usize, i64)]) -> Vec<u8> {
    let mut bytes = vec![0; TIMEX];
    bytes[..4].copy_from_slice(&modes.to_le_bytes());
    for (at, value) in fields {
        bytes[*at..*at + 8].copy_from_slice(&value.to_le_bytes());
    }
    bytes
}

fn field(bytes: &[u8], at: usize) -> i64 {
    i64::from_le_bytes(bytes[at..at + 8].try_into().expect("eight bytes"))
}

#[test]
fn adjtimex_reports_to_anyone_and_changes_for_an_administrator() {
    const ADJ_STATUS: u32 = 0x10;
    const ADJ_SETOFFSET: u32 = 0x100;
    const ADJ_NANO: u32 = 0x2000;
    const ADJ_TICK: u32 = 0x4000;
    const TIME_ERROR: i64 = 5;
    const STA_UNSYNC: i64 = 0x40;
    let (mut kernel, clock, user) = boot();
    let admin = root(&mut kernel);
    clock.advance(SECOND);
    let wall = time_of(&mut kernel, user, clock::CLOCK_REALTIME);
    // As a machine that just started: nothing disciplines the clock.
    let (state, out) = adjust(&mut kernel, user, None, &timex(0, &[]));
    assert_eq!(state, TIME_ERROR);
    assert_eq!(field(&out, 40) & 0xffff_ffff, STA_UNSYNC);
    assert_eq!(field(&out, 88), 10_000, "the tick in microseconds");
    assert_near!(field(&out, 72) * SECOND + field(&out, 80) * 1000, wall);
    // A change is for an administrator.
    assert_eq!(
        adjust(&mut kernel, user, None, &timex(ADJ_STATUS, &[])).0,
        errno(Errno::EPERM)
    );
    assert_eq!(
        adjust(&mut kernel, admin, None, &timex(ADJ_TICK, &[(88, 20_000)])).0,
        errno(Errno::EINVAL)
    );
    let (state, out) = adjust(&mut kernel, admin, None, &timex(ADJ_STATUS, &[]));
    assert_eq!(state, 0, "synchronized, says its administrator");
    assert_eq!(field(&out, 40) & 0xffff_ffff, 0);
    assert_eq!(adjust(&mut kernel, user, None, &timex(0, &[])).0, 0);
    // A step, in nanoseconds: five and a half seconds ahead.
    let step = timex(ADJ_SETOFFSET | ADJ_NANO, &[(72, 5), (80, SECOND / 2)]);
    let (state, out) = adjust(&mut kernel, admin, Some(clock::CLOCK_REALTIME), &step);
    assert_eq!(state, 0);
    assert_near!(
        field(&out, 72) * SECOND + field(&out, 80),
        wall + 5 * SECOND + SECOND / 2
    );
    assert_near!(
        time_of(&mut kernel, user, clock::CLOCK_REALTIME),
        wall + 5 * SECOND + SECOND / 2
    );
    assert_eq!(
        adjust(
            &mut kernel,
            admin,
            Some(clock::CLOCK_REALTIME),
            &timex(ADJ_SETOFFSET | ADJ_NANO, &[(80, SECOND)])
        )
        .0,
        errno(Errno::EINVAL)
    );
    // No other clock is adjusted.
    assert_eq!(
        adjust(
            &mut kernel,
            admin,
            Some(clock::CLOCK_MONOTONIC),
            &timex(0, &[])
        )
        .0,
        errno(Errno::EOPNOTSUPP)
    );
    assert_eq!(
        adjust(&mut kernel, admin, Some(99), &timex(0, &[])).0,
        errno(Errno::EINVAL)
    );
}

/// Sets a limit of the calling process and returns what it was.
fn limit(kernel: &mut Kernel, task: TaskId, resource: u32, new: Option<(u64, u64)>) -> Rlimit {
    let mut frame = FrameBuilder::new(nr::PRLIMIT64, 1);
    frame
        .arg(0, 0)
        .arg(1, i64::from(resource))
        .output(3, Rlimit::SIZE);
    let mut bytes = vec![0; Rlimit::SIZE];
    if let Some((rlim_cur, rlim_max)) = new {
        Rlimit { rlim_cur, rlim_max }.encode(&mut bytes);
        frame.input(2, &bytes);
    }
    let (ret, out) = call(kernel, task, &frame);
    assert_eq!(ret, 0);
    Rlimit::decode(&out)
}

#[test]
fn a_process_past_its_cpu_limit_is_told_every_second_and_killed_at_the_hard_one() {
    let (mut kernel, clock, task) = boot();
    block(&mut kernel, task, signal::SIGXCPU);
    limit(&mut kernel, task, rlimit::RLIMIT_CPU, Some((1, 3)));
    assert!(
        clock.wake_request().is_some(),
        "a running thread may use the time up"
    );
    clock.advance(SECOND / 2);
    kernel.tick();
    assert_eq!(take(&mut kernel, task, signal::SIGXCPU), None, "not yet");
    clock.advance(SECOND / 2 + MILLI);
    kernel.tick();
    let info = take(&mut kernel, task, signal::SIGXCPU).expect("the soft limit");
    assert_eq!(info.si_code, signal::SI_KERNEL.cast_signed());
    kernel.tick();
    assert_eq!(take(&mut kernel, task, signal::SIGXCPU), None, "once");
    // The soft limit is a second later now, which is how the next one comes.
    assert_eq!(
        limit(&mut kernel, task, rlimit::RLIMIT_CPU, None).rlim_cur,
        2
    );
    clock.advance(SECOND);
    kernel.tick();
    assert!(take(&mut kernel, task, signal::SIGXCPU).is_some());
    assert!(kernel.pid_of(task).is_some());
    clock.advance(SECOND);
    kernel.tick();
    assert_eq!(kernel.pid_of(task), None, "killed at the hard limit");
}

#[test]
fn a_forked_child_has_its_parents_cpu_limit_and_is_told_of_it() {
    let (mut kernel, clock, parent) = boot();
    block(&mut kernel, parent, signal::SIGXCPU);
    limit(&mut kernel, parent, rlimit::RLIMIT_CPU, Some((1, 3)));
    let pid = raw(&mut kernel, parent, nr::NURITEO_FORK, &[0, 0, 17]);
    let child = TaskId::main(Pid::from_raw(u32::try_from(pid).expect("a pid")));
    block(&mut kernel, child, signal::SIGXCPU);
    clock.advance(SECOND + MILLI);
    kernel.tick();
    assert!(take(&mut kernel, child, signal::SIGXCPU).is_some());
}

#[test]
fn a_file_grown_past_the_size_limit_is_a_signal_and_efbig() {
    let (mut kernel, _, task) = boot();
    block(&mut kernel, task, signal::SIGXFSZ);
    limit(&mut kernel, task, rlimit::RLIMIT_FSIZE, Some((100, 100)));
    let (fd, _) = call(
        &mut kernel,
        task,
        &common::openat("/tmp/limited", open::O_CREAT | open::O_RDWR, 0o644),
    );
    assert!(fd >= 0);
    let pwrite = |kernel: &mut Kernel, at: i64| {
        let mut frame = FrameBuilder::new(nr::PWRITE64, 1);
        frame.arg(0, fd).input(1, &[7; 60]).arg(2, 60).arg(3, at);
        call(kernel, task, &frame).0
    };
    let raw = |kernel: &mut Kernel, number: u32, args: &[i64]| {
        let mut frame = FrameBuilder::new(number, 1);
        for (index, arg) in args.iter().enumerate() {
            frame.arg(index, *arg);
        }
        call(kernel, task, &frame).0
    };
    assert_eq!(pwrite(&mut kernel, 0), 60);
    assert_eq!(pwrite(&mut kernel, 60), 40, "cut at the limit");
    assert_eq!(take(&mut kernel, task, signal::SIGXFSZ), None);
    assert_eq!(pwrite(&mut kernel, 100), errno(Errno::EFBIG));
    let info = take(&mut kernel, task, signal::SIGXFSZ).expect("a write at the limit");
    assert_eq!(info.si_code, signal::SI_USER.cast_signed());
    assert_eq!(
        raw(&mut kernel, nr::FTRUNCATE, &[fd, 200]),
        errno(Errno::EFBIG)
    );
    assert!(take(&mut kernel, task, signal::SIGXFSZ).is_some());
    assert_eq!(
        raw(&mut kernel, nr::FALLOCATE, &[fd, 0, 0, 200]),
        errno(Errno::EFBIG)
    );
    assert!(take(&mut kernel, task, signal::SIGXFSZ).is_some());
    // What stays inside the limit, shrinking included, is as before.
    assert_eq!(raw(&mut kernel, nr::FTRUNCATE, &[fd, 100]), 0);
    assert_eq!(raw(&mut kernel, nr::FTRUNCATE, &[fd, 10]), 0);
    assert_eq!(raw(&mut kernel, nr::FALLOCATE, &[fd, 0, 0, 100]), 0);
    assert_eq!(take(&mut kernel, task, signal::SIGXFSZ), None);
}

#[test]
fn expirations_while_the_signal_waits_are_its_overrun_and_stop_at_the_largest_int() {
    let (mut kernel, clock, task) = boot();
    block(&mut kernel, task, signal::SIGALRM);
    let id = create(&mut kernel, task, clock::CLOCK_MONOTONIC, None);
    settime(&mut kernel, task, id, 0, 100 * MILLI, 100 * MILLI);
    for _ in 0..3 {
        clock.advance(100 * MILLI);
        kernel.tick();
    }
    let overrun = |kernel: &mut Kernel| raw(kernel, task, nr::TIMER_GETOVERRUN, &[id]);
    assert_eq!(overrun(&mut kernel), 0, "no signal was delivered");
    let info = take(&mut kernel, task, signal::SIGALRM).expect("the timer's signal");
    assert_eq!(info.si_uid, 2);
    assert_eq!(overrun(&mut kernel), 2);

    // Three seconds ago by the wall clock, and every nanosecond since.
    let id = create(&mut kernel, task, clock::CLOCK_REALTIME, None);
    clock.advance(5 * SECOND);
    kernel.tick();
    while take(&mut kernel, task, signal::SIGALRM).is_some() {}
    let past = time_of(&mut kernel, task, clock::CLOCK_REALTIME) - 3 * SECOND;
    settime(&mut kernel, task, id, timer::TIMER_ABSTIME, past, 1);
    kernel.tick();
    take(&mut kernel, task, signal::SIGALRM).expect("the timer's signal");
    let overrun = raw(&mut kernel, task, nr::TIMER_GETOVERRUN, &[id]);
    assert_eq!(overrun, i64::from(i32::MAX));
}
