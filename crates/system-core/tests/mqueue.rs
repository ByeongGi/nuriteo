//! POSIX message queues.

#![cfg(feature = "kernel")]

mod common;

use common::{call, cstr, errno};
use system_core::abi::{Errno, FrameBuilder, Siginfo, Timespec, nr, open, signal};
use system_core::wait::{Reply, Slot, SysOutcome};
use system_core::{Kernel, Pid, ProcessImage, TaskId};

const ATTR: usize = 64;

fn attr(capacity: i64, size: i64) -> Vec<u8> {
    let mut bytes = vec![0; ATTR];
    bytes[8..16].copy_from_slice(&capacity.to_le_bytes());
    bytes[16..24].copy_from_slice(&size.to_le_bytes());
    bytes
}

fn mq_open(kernel: &mut Kernel, task: TaskId, name: &str, flags: u32, with: &[u8]) -> i64 {
    let mut frame = FrameBuilder::new(nr::MQ_OPEN, 1);
    frame
        .input(0, &cstr(name))
        .arg(1, i64::from(flags))
        .arg(2, 0o600)
        .input(3, with)
        .arg(4, i64::try_from(with.len()).expect("short"));
    call(kernel, task, &frame).0
}

fn send_frame(fd: i64, message: &[u8], priority: i64) -> FrameBuilder {
    let mut frame = FrameBuilder::new(nr::MQ_TIMEDSEND, 1);
    frame
        .arg(0, fd)
        .input(1, message)
        .arg(2, i64::try_from(message.len()).expect("short"))
        .arg(3, priority);
    frame
}

fn send(kernel: &mut Kernel, task: TaskId, fd: i64, message: &[u8], priority: i64) -> i64 {
    call(kernel, task, &send_frame(fd, message, priority)).0
}

fn receive_frame(fd: i64, room: usize) -> FrameBuilder {
    let mut frame = FrameBuilder::new(nr::MQ_TIMEDRECEIVE, 1);
    frame
        .arg(0, fd)
        .output(1, room)
        .arg(2, i64::try_from(room).expect("short"))
        .output(3, 4);
    frame
}

/// What a receive returned: the message and its priority, or the error.
fn receive(kernel: &mut Kernel, task: TaskId, fd: i64, room: usize) -> Result<(Vec<u8>, u32), i64> {
    let (ret, out) = call(kernel, task, &receive_frame(fd, room));
    if ret < 0 {
        return Err(ret);
    }
    let length = usize::try_from(ret).expect("a length");
    let priority = u32::from_le_bytes(out[room..room + 4].try_into().expect("four bytes"));
    Ok((out[..length].to_vec(), priority))
}

fn attributes(kernel: &mut Kernel, task: TaskId, fd: i64) -> [i64; 4] {
    let mut frame = FrameBuilder::new(nr::MQ_GETSETATTR, 1);
    frame.arg(0, fd).input(1, &[]).arg(2, 0).output(3, ATTR);
    let (ret, out) = call(kernel, task, &frame);
    assert_eq!(ret, 0);
    std::array::from_fn(|index| {
        i64::from_le_bytes(
            out[index * 8..index * 8 + 8]
                .try_into()
                .expect("eight bytes"),
        )
    })
}

const CREATE: u32 = open::O_CREAT | open::O_RDWR;

#[test]
fn messages_come_out_by_priority_and_then_by_age() {
    let (mut kernel, task) = common::boot_first();
    let queue = mq_open(&mut kernel, task, "orders", CREATE | open::O_NONBLOCK, &[]);
    assert!(queue >= 0);
    assert_eq!(
        attributes(&mut kernel, task, queue),
        [i64::from(open::O_NONBLOCK), 10, 8192, 0]
    );
    assert_eq!(send(&mut kernel, task, queue, b"low", 1), 0);
    assert_eq!(send(&mut kernel, task, queue, b"high", 9), 0);
    assert_eq!(send(&mut kernel, task, queue, b"low again", 1), 0);
    assert_eq!(send(&mut kernel, task, queue, b"", 9), 0);
    assert_eq!(attributes(&mut kernel, task, queue)[3], 4);
    let all: Vec<_> = (0..4)
        .map(|_| receive(&mut kernel, task, queue, 8192).expect("a message"))
        .collect();
    assert_eq!(
        all,
        [
            (b"high".to_vec(), 9),
            (Vec::new(), 9),
            (b"low".to_vec(), 1),
            (b"low again".to_vec(), 1)
        ]
    );
    assert_eq!(
        receive(&mut kernel, task, queue, 8192),
        Err(errno(Errno::EAGAIN))
    );

    // A buffer smaller than the largest message is refused whatever waits; so is a message
    // larger than it, and a priority past the highest.
    assert_eq!(
        receive(&mut kernel, task, queue, 8191),
        Err(errno(Errno::EMSGSIZE))
    );
    assert_eq!(
        send(&mut kernel, task, queue, &[0; 8193], 0),
        errno(Errno::EMSGSIZE)
    );
    assert_eq!(
        send(&mut kernel, task, queue, b"x", 32768),
        errno(Errno::EINVAL)
    );
    assert_eq!(send(&mut kernel, task, queue, b"x", 32767), 0);
}

#[test]
fn a_queue_is_made_once_opened_by_name_and_lasts_until_unlinked_and_closed() {
    let (mut kernel, task) = common::boot_first();
    let other = common::first(&mut kernel);
    assert_eq!(
        mq_open(&mut kernel, task, "none", open::O_RDWR, &[]),
        errno(Errno::ENOENT)
    );
    let queue = mq_open(
        &mut kernel,
        task,
        "shared",
        CREATE | open::O_EXCL,
        &attr(2, 16),
    );
    assert!(queue >= 0);
    assert_eq!(attributes(&mut kernel, task, queue), [0, 2, 16, 0]);
    assert_eq!(
        mq_open(&mut kernel, task, "shared", CREATE | open::O_EXCL, &[]),
        errno(Errno::EEXIST)
    );
    // Another process of the same user finds it, and what one sends the other receives.
    let theirs = mq_open(
        &mut kernel,
        other,
        "shared",
        open::O_RDONLY | open::O_NONBLOCK,
        &[],
    );
    assert!(theirs >= 0);
    assert_eq!(send(&mut kernel, task, queue, b"hello", 0), 0);
    assert_eq!(
        receive(&mut kernel, other, theirs, 16),
        Ok((b"hello".to_vec(), 0))
    );
    // The way a descriptor was opened bounds what it does.
    assert_eq!(
        send(&mut kernel, other, theirs, b"x", 0),
        errno(Errno::EBADF)
    );

    // Names: no slash inside, not too long; attributes within the limits of a user.
    assert_eq!(
        mq_open(&mut kernel, task, "a/b", CREATE, &[]),
        errno(Errno::EACCES)
    );
    let long = "n".repeat(256);
    assert_eq!(
        mq_open(&mut kernel, task, &long, CREATE, &[]),
        errno(Errno::ENAMETOOLONG)
    );
    for bad in [
        attr(0, 16),
        attr(2, 0),
        attr(11, 16),
        attr(2, 8193),
        attr(-1, 16),
    ] {
        assert_eq!(
            mq_open(&mut kernel, task, "bad", CREATE, &bad),
            errno(Errno::EINVAL)
        );
    }
    let root = kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true)
        .expect("a root process");
    assert!(mq_open(&mut kernel, root, "large", CREATE, &attr(100, 1 << 20)) >= 0);
    // Mode 0600 of another user: root's queue is not the user's to open or unlink.
    assert_eq!(
        mq_open(&mut kernel, task, "large", open::O_RDONLY, &[]),
        errno(Errno::EACCES)
    );
    let mut unlink = FrameBuilder::new(nr::MQ_UNLINK, 1);
    unlink.input(0, &cstr("large"));
    assert_eq!(call(&mut kernel, task, &unlink).0, errno(Errno::EACCES));

    // Unlinked, the name is gone and the open descriptors still reach the queue.
    let mut unlink = FrameBuilder::new(nr::MQ_UNLINK, 1);
    unlink.input(0, &cstr("shared"));
    assert_eq!(call(&mut kernel, task, &unlink).0, 0);
    assert_eq!(call(&mut kernel, task, &unlink).0, errno(Errno::ENOENT));
    assert_eq!(
        mq_open(&mut kernel, task, "shared", open::O_RDWR, &[]),
        errno(Errno::ENOENT)
    );
    assert_eq!(send(&mut kernel, task, queue, b"still", 0), 0);
    assert_eq!(
        receive(&mut kernel, other, theirs, 16),
        Ok((b"still".to_vec(), 0))
    );
}

#[test]
fn a_full_queue_makes_a_sender_wait_and_an_empty_one_a_receiver() {
    let (mut kernel, task) = common::boot_first();
    let other = common::first(&mut kernel);
    let queue = mq_open(&mut kernel, task, "narrow", CREATE, &attr(1, 8));
    let theirs = mq_open(&mut kernel, other, "narrow", open::O_RDWR, &[]);

    // The receiver waits for a message, and gets the one sent.
    let waiting = receive_frame(theirs, 8).build();
    assert!(matches!(
        kernel.submit(other, Slot::Sync, waiting),
        SysOutcome::Blocked
    ));
    assert_eq!(send(&mut kernel, task, queue, b"first", 3), 0);
    let done: Vec<Reply> = kernel.completions().collect();
    assert_eq!(done.len(), 1);
    assert_eq!(done[0].ret, 5);

    // The sender waits for room, and gets it when the message is taken.
    assert_eq!(send(&mut kernel, task, queue, b"second", 0), 0);
    let waiting = send_frame(queue, b"third", 0).build();
    assert!(matches!(
        kernel.submit(task, Slot::Sync, waiting),
        SysOutcome::Blocked
    ));
    assert_eq!(
        receive(&mut kernel, other, theirs, 8),
        Ok((b"second".to_vec(), 0))
    );
    let done: Vec<Reply> = kernel.completions().collect();
    assert_eq!(done.len(), 1);
    assert_eq!(done[0].ret, 0);
    assert_eq!(
        receive(&mut kernel, other, theirs, 8),
        Ok((b"third".to_vec(), 0))
    );

    // A time already past ends the wait at once; a time that is no time is refused only when
    // the call would wait.
    let mut past = vec![0; Timespec::SIZE];
    Timespec {
        tv_sec: 1,
        tv_nsec: 0,
    }
    .encode(&mut past);
    let mut timed = receive_frame(theirs, 8);
    timed.input(4, &past);
    assert_eq!(call(&mut kernel, other, &timed).0, errno(Errno::ETIMEDOUT));
    let mut invalid = vec![0; Timespec::SIZE];
    Timespec {
        tv_sec: 1,
        tv_nsec: 2_000_000_000,
    }
    .encode(&mut invalid);
    let mut timed = receive_frame(theirs, 8);
    timed.input(4, &invalid);
    assert_eq!(call(&mut kernel, other, &timed).0, errno(Errno::EINVAL));
    let mut timed = send_frame(queue, b"fits", 0);
    timed.input(4, &invalid);
    assert_eq!(call(&mut kernel, task, &timed).0, 0);
}

/// `struct sigevent` that asks for `signo` carrying `value`.
fn by_signal(signo: u32, value: u64) -> Vec<u8> {
    let mut event = vec![0; 64];
    event[..8].copy_from_slice(&value.to_le_bytes());
    event[8..12].copy_from_slice(&signo.to_le_bytes());
    event
}

fn notify(kernel: &mut Kernel, task: TaskId, fd: i64, event: &[u8]) -> i64 {
    let mut frame = FrameBuilder::new(nr::MQ_NOTIFY, 1);
    frame
        .arg(0, fd)
        .input(1, event)
        .arg(2, i64::try_from(event.len()).expect("short"));
    call(kernel, task, &frame).0
}

/// The pending `SIGUSR1` of `task`, taken, if there is one.
fn taken(kernel: &mut Kernel, task: TaskId) -> Option<Siginfo> {
    let mut zero = vec![0; Timespec::SIZE];
    Timespec::default().encode(&mut zero);
    let mut frame = FrameBuilder::new(nr::RT_SIGTIMEDWAIT, 1);
    frame
        .input(0, &(1u64 << (signal::SIGUSR1 - 1)).to_le_bytes())
        .output(1, Siginfo::SIZE)
        .input(2, &zero)
        .arg(3, 8);
    let (ret, out) = call(kernel, task, &frame);
    (ret > 0).then(|| Siginfo::decode(&out))
}

#[test]
fn one_process_is_told_once_of_a_message_on_the_empty_queue() {
    let (mut kernel, task) = common::boot_first();
    let other = common::first(&mut kernel);
    let mut mask = FrameBuilder::new(nr::RT_SIGPROCMASK, 1);
    mask.arg(0, i64::from(signal::SIG_BLOCK))
        .input(1, &(1u64 << (signal::SIGUSR1 - 1)).to_le_bytes())
        .arg(3, 8);
    assert_eq!(call(&mut kernel, task, &mask).0, 0);
    let queue = mq_open(&mut kernel, task, "news", CREATE | open::O_NONBLOCK, &[]);
    let theirs = mq_open(&mut kernel, other, "news", open::O_RDWR, &[]);

    assert_eq!(
        notify(
            &mut kernel,
            task,
            queue,
            &by_signal(signal::SIGUSR1, 0x1234_5678_9abc)
        ),
        0
    );
    assert_eq!(
        notify(&mut kernel, other, theirs, &by_signal(signal::SIGUSR1, 0)),
        errno(Errno::EBUSY)
    );
    assert_eq!(send(&mut kernel, other, theirs, b"one", 0), 0);
    let told = taken(&mut kernel, task).expect("the signal");
    assert_eq!(told.si_code, -3, "SI_MESGQ");
    assert_eq!(
        told.si_pid,
        i32::try_from(kernel.pid_of(other).expect("live").as_u32()).expect("a pid")
    );
    let value = u64::from(told.si_status.cast_unsigned())
        | u64::from(told.si_value_high.cast_unsigned()) << 32;
    assert_eq!(value, 0x1234_5678_9abc);

    // Once: the registration is spent, and a queue that is not empty tells no one anyway.
    assert_eq!(send(&mut kernel, other, theirs, b"two", 0), 0);
    assert!(taken(&mut kernel, task).is_none());
    assert_eq!(
        notify(&mut kernel, task, queue, &by_signal(signal::SIGUSR1, 1)),
        0
    );
    assert_eq!(send(&mut kernel, other, theirs, b"three", 0), 0);
    assert!(
        taken(&mut kernel, task).is_none(),
        "the queue was not empty"
    );

    // Removed by the one who registered, and only by it.
    assert_eq!(notify(&mut kernel, other, theirs, &[]), 0);
    assert_eq!(
        notify(&mut kernel, other, theirs, &by_signal(signal::SIGUSR1, 0)),
        errno(Errno::EBUSY)
    );
    assert_eq!(notify(&mut kernel, task, queue, &[]), 0);
    assert_eq!(
        notify(&mut kernel, other, theirs, &by_signal(signal::SIGUSR1, 0)),
        0
    );

    // SIGEV_THREAD and a signal that is none.
    let mut thread = by_signal(signal::SIGUSR1, 0);
    thread[12..16].copy_from_slice(&2i32.to_le_bytes());
    assert_eq!(
        notify(&mut kernel, task, queue, &thread),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        notify(&mut kernel, task, queue, &by_signal(65, 0)),
        errno(Errno::EINVAL)
    );
}
