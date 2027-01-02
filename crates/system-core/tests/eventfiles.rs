//! signalfd and pidfd: pending signals read as records, and a process as a file.

#![cfg(feature = "kernel")]

mod common;

use common::{call, errno};
use system_core::abi::{EpollEvent, Errno, FrameBuilder, epoll, nr, signal};
use system_core::wait::{Reply, Slot, SysOutcome};
use system_core::{Kernel, TaskId};

const SFD_NONBLOCK: i64 = 0o4000;
const RECORD: usize = 128;

fn bit(signal: u32) -> u64 {
    1 << (signal - 1)
}

fn raw(kernel: &mut Kernel, task: TaskId, number: u32, args: &[i64]) -> i64 {
    let mut frame = FrameBuilder::new(number, 1);
    for (index, arg) in args.iter().enumerate() {
        frame.arg(index, *arg);
    }
    call(kernel, task, &frame).0
}

fn block(kernel: &mut Kernel, task: TaskId, mask: u64) {
    let mut frame = FrameBuilder::new(nr::RT_SIGPROCMASK, 1);
    frame
        .arg(0, i64::from(signal::SIG_BLOCK))
        .input(1, &mask.to_le_bytes())
        .arg(3, 8);
    assert_eq!(call(kernel, task, &frame).0, 0);
}

fn signalfd(kernel: &mut Kernel, task: TaskId, fd: i64, mask: u64, flags: i64) -> i64 {
    let mut frame = FrameBuilder::new(nr::SIGNALFD4, 1);
    frame
        .arg(0, fd)
        .input(1, &mask.to_le_bytes())
        .arg(2, 8)
        .arg(3, flags);
    call(kernel, task, &frame).0
}

fn read(fd: i64, records: usize) -> Vec<u8> {
    let mut frame = FrameBuilder::new(nr::READ, 1);
    let room = records * RECORD;
    frame
        .arg(0, fd)
        .output(1, room)
        .arg(2, i64::try_from(room).expect("a small buffer"));
    frame.build()
}

fn done(outcome: SysOutcome) -> Reply {
    match outcome {
        SysOutcome::Done(reply) => reply,
        other => panic!("expected a finished call, got {other:?}"),
    }
}

/// The signal numbers and senders of the records a read returned.
fn records(reply: &Reply) -> Vec<(u32, u32)> {
    let length = usize::try_from(reply.ret).expect("records were read");
    reply.output()[..length]
        .chunks(RECORD)
        .map(|record| {
            let field =
                |at: usize| u32::from_le_bytes(record[at..at + 4].try_into().expect("four bytes"));
            (field(0), field(12))
        })
        .collect()
}

fn pid_of(task: TaskId) -> i64 {
    i64::from(task.as_u32())
}

fn watch(kernel: &mut Kernel, task: TaskId, fd: i64) -> Vec<u8> {
    let ep = raw(kernel, task, nr::EPOLL_CREATE1, &[0]);
    let mut event = vec![0; EpollEvent::SIZE];
    EpollEvent {
        events: epoll::EPOLLIN,
        data: 9,
    }
    .encode(&mut event);
    let mut add = FrameBuilder::new(nr::EPOLL_CTL, 1);
    add.arg(0, ep)
        .arg(1, i64::from(epoll::EPOLL_CTL_ADD))
        .arg(2, fd)
        .input(3, &event);
    assert_eq!(call(kernel, task, &add).0, 0);
    let mut wait = FrameBuilder::new(nr::EPOLL_PWAIT, 1);
    wait.arg(0, ep)
        .output(1, EpollEvent::SIZE)
        .arg(2, 1)
        .arg(3, -1);
    wait.build()
}

#[test]
fn a_signalfd_reads_the_blocked_signals_that_are_pending() {
    let (mut kernel, task) = common::boot_first();
    let other = common::first(&mut kernel);
    let mask = bit(signal::SIGUSR1) | bit(signal::SIGTERM);
    block(&mut kernel, task, mask);
    let fd = signalfd(&mut kernel, task, -1, mask, SFD_NONBLOCK);
    assert!(fd >= 0, "{fd}");
    assert_eq!(
        done(kernel.submit(task, Slot::Sync, read(fd, 2))).ret,
        errno(Errno::EAGAIN)
    );
    let me = pid_of(task);
    assert_eq!(
        raw(
            &mut kernel,
            other,
            nr::KILL,
            &[me, i64::from(signal::SIGTERM)]
        ),
        0
    );
    assert_eq!(
        raw(
            &mut kernel,
            task,
            nr::KILL,
            &[me, i64::from(signal::SIGUSR1)]
        ),
        0
    );
    let reply = done(kernel.submit(task, Slot::Sync, read(fd, 4)));
    let mut got = records(&reply);
    got.sort_unstable();
    let sender = |task: TaskId| task.as_u32();
    assert_eq!(
        got,
        [
            (signal::SIGUSR1, sender(task)),
            (signal::SIGTERM, sender(other))
        ]
    );
    assert_eq!(
        done(kernel.submit(task, Slot::Sync, read(fd, 1))).ret,
        errno(Errno::EAGAIN),
        "they were taken"
    );
    // A buffer shorter than a record, and a mask for something that is no signalfd.
    let mut short = FrameBuilder::new(nr::READ, 1);
    short.arg(0, fd).output(1, 100).arg(2, 100);
    assert_eq!(
        done(kernel.submit(task, Slot::Sync, short.build())).ret,
        errno(Errno::EINVAL)
    );
    let ep = raw(&mut kernel, task, nr::EPOLL_CREATE1, &[0]);
    assert_eq!(
        signalfd(&mut kernel, task, ep, mask, 0),
        errno(Errno::EINVAL)
    );
    // A new mask for the same descriptor.
    assert_eq!(signalfd(&mut kernel, task, fd, bit(signal::SIGUSR1), 0), fd);
    assert_eq!(
        raw(
            &mut kernel,
            task,
            nr::KILL,
            &[me, i64::from(signal::SIGTERM)]
        ),
        0
    );
    assert_eq!(
        done(kernel.submit(task, Slot::Sync, read(fd, 1))).ret,
        errno(Errno::EAGAIN),
        "SIGTERM is no longer in the mask"
    );
}

#[test]
fn a_read_and_an_epoll_wait_for_a_signal_to_arrive() {
    let (mut kernel, task) = common::boot_first();
    let other = common::first(&mut kernel);
    let mask = bit(signal::SIGUSR2);
    block(&mut kernel, task, mask);
    let fd = signalfd(&mut kernel, task, -1, mask, 0);
    let me = pid_of(task);
    assert_eq!(
        kernel.submit(task, Slot::Sync, read(fd, 1)),
        SysOutcome::Blocked
    );
    assert_eq!(
        raw(
            &mut kernel,
            other,
            nr::KILL,
            &[me, i64::from(signal::SIGUSR2)]
        ),
        0
    );
    let replies: Vec<Reply> = kernel.completions().collect();
    assert_eq!(replies.len(), 1);
    assert_eq!(records(&replies[0]), [(signal::SIGUSR2, other.as_u32())]);

    let wait = watch(&mut kernel, task, fd);
    assert_eq!(kernel.submit(task, Slot::Sync, wait), SysOutcome::Blocked);
    assert_eq!(
        raw(
            &mut kernel,
            other,
            nr::KILL,
            &[me, i64::from(signal::SIGUSR2)]
        ),
        0
    );
    let replies: Vec<Reply> = kernel.completions().collect();
    assert_eq!(
        replies.iter().map(|reply| reply.ret).collect::<Vec<_>>(),
        [1]
    );
    assert_eq!(EpollEvent::decode(replies[0].output()).data, 9);
    assert_eq!(done(kernel.submit(task, Slot::Sync, read(fd, 1))).ret, 128);
}

#[test]
fn a_pidfd_is_readable_once_its_process_ended_and_signals_only_that_process() {
    let (mut kernel, task) = common::boot_first();
    let other = common::first(&mut kernel);
    let parent = kernel.pid_of(task).expect("a live parent");
    let child = kernel
        .create_process(parent, system_core::ProcessImage::default())
        .expect("the parent exists");
    let fd = raw(&mut kernel, task, nr::PIDFD_OPEN, &[pid_of(child), 0]);
    assert!(fd >= 0, "{fd}");
    assert_eq!(
        raw(&mut kernel, task, nr::PIDFD_OPEN, &[9999, 0]),
        errno(Errno::ESRCH)
    );
    assert_eq!(
        raw(&mut kernel, task, nr::PIDFD_OPEN, &[0, 0]),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        raw(&mut kernel, task, nr::PIDFD_OPEN, &[pid_of(child), 1]),
        errno(Errno::EINVAL)
    );
    // Signal 0 only asks whether it could be sent.
    assert_eq!(
        raw(&mut kernel, task, nr::PIDFD_SEND_SIGNAL, &[fd, 0, 0]),
        0
    );

    let wait = watch(&mut kernel, task, fd);
    assert_eq!(kernel.submit(task, Slot::Sync, wait), SysOutcome::Blocked);
    let term = i64::from(signal::SIGTERM);
    // The waiter is parked, so another process ends the child, through its own pidfd.
    let theirs = raw(&mut kernel, other, nr::PIDFD_OPEN, &[pid_of(child), 0]);
    assert_eq!(
        raw(
            &mut kernel,
            other,
            nr::PIDFD_SEND_SIGNAL,
            &[theirs, term, 0]
        ),
        0
    );
    let replies: Vec<Reply> = kernel.completions().collect();
    assert_eq!(
        replies.iter().map(|reply| reply.ret).collect::<Vec<_>>(),
        [1],
        "it ended"
    );

    // waitid by the descriptor reports the child; after that the descriptor names no one.
    const P_PIDFD: i64 = 3;
    const WEXITED: i64 = 4;
    let mut waitid = FrameBuilder::new(nr::WAITID, 1);
    waitid
        .arg(0, P_PIDFD)
        .arg(1, fd)
        .output(2, 128)
        .arg(3, WEXITED);
    let (ret, info) = call(&mut kernel, task, &waitid);
    assert_eq!(ret, 0);
    let field = |at: usize| i32::from_le_bytes(info[at..at + 4].try_into().expect("four bytes"));
    assert_eq!(field(0), signal::SIGCHLD.cast_signed());
    let mut poll = FrameBuilder::new(nr::PPOLL, 1);
    let asked = [
        i32::try_from(fd).expect("small").to_le_bytes(),
        1i32.to_le_bytes(),
    ]
    .concat();
    poll.inout(0, &asked).arg(1, 1).arg(3, 0);
    let (ready, told) = call(&mut kernel, task, &poll);
    assert_eq!(
        (ready, told[6]),
        (1, 0x11),
        "readable, and hung up once it was waited for"
    );
    assert_eq!(
        raw(&mut kernel, task, nr::PIDFD_SEND_SIGNAL, &[fd, term, 0]),
        errno(Errno::ESRCH)
    );
    let ep = raw(&mut kernel, task, nr::EPOLL_CREATE1, &[0]);
    assert_eq!(
        raw(&mut kernel, task, nr::PIDFD_SEND_SIGNAL, &[ep, 0, 0]),
        errno(Errno::EBADF)
    );
}

#[test]
fn pidfd_getfd_shares_an_open_file_of_the_process_with_the_caller() {
    let (mut kernel, task) = common::boot_first();
    let other = common::first(&mut kernel);
    let root = kernel
        .create_process_as(
            system_core::Pid::INIT,
            system_core::ProcessImage::default(),
            true,
        )
        .expect("init exists");
    // The other process has an eventfd with a count of 5.
    let theirs = raw(&mut kernel, other, nr::EVENTFD2, &[5, 0]);
    let process = raw(&mut kernel, task, nr::PIDFD_OPEN, &[pid_of(other), 0]);
    let mine = raw(&mut kernel, task, nr::PIDFD_GETFD, &[process, theirs, 0]);
    assert!(mine >= 0, "{mine}");
    assert_eq!(
        raw(&mut kernel, task, nr::FCNTL, &[mine, 1]),
        1,
        "FD_CLOEXEC"
    );
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, mine).output(1, 8).arg(2, 8);
    let (ret, count) = call(&mut kernel, task, &read);
    assert_eq!(
        (ret, count),
        (8, 5u64.to_le_bytes().to_vec()),
        "the same open file"
    );

    assert_eq!(
        raw(&mut kernel, task, nr::PIDFD_GETFD, &[process, 99, 0]),
        errno(Errno::EBADF)
    );
    assert_eq!(
        raw(&mut kernel, task, nr::PIDFD_GETFD, &[process, theirs, 1]),
        errno(Errno::EINVAL)
    );
    // A user may not take a descriptor of root's process; root may take anyone's.
    let roots = raw(&mut kernel, task, nr::PIDFD_OPEN, &[pid_of(root), 0]);
    assert_eq!(
        raw(&mut kernel, task, nr::PIDFD_GETFD, &[roots, 0, 0]),
        errno(Errno::EPERM)
    );
    let users = raw(&mut kernel, root, nr::PIDFD_OPEN, &[pid_of(other), 0]);
    assert!(raw(&mut kernel, root, nr::PIDFD_GETFD, &[users, theirs, 0]) >= 0);
}
