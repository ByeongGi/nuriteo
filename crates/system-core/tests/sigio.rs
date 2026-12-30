//! Signal-driven I/O: a file with `O_ASYNC` tells its owner with `SIGIO` that it became ready.

#![cfg(feature = "kernel")]

mod common;

use common::{call, errno, openat};
use system_core::abi::{Errno, FrameBuilder, Siginfo, Timespec, nr, open, signal};
use system_core::{Kernel, TaskId};

const F_GETFL: i64 = 3;
const F_SETFL: i64 = 4;
const F_SETOWN: i64 = 8;
const F_GETOWN: i64 = 9;
const SI_KERNEL: i32 = 0x80;

fn raw(kernel: &mut Kernel, task: TaskId, number: u32, args: &[i64]) -> i64 {
    let mut frame = FrameBuilder::new(number, 1);
    for (index, arg) in args.iter().enumerate() {
        frame.arg(index, *arg);
    }
    call(kernel, task, &frame).0
}

fn pipe(kernel: &mut Kernel, task: TaskId) -> (i64, i64) {
    let mut frame = FrameBuilder::new(nr::PIPE2, 1);
    frame.output(0, 8).arg(1, 0);
    let (ret, out) = call(kernel, task, &frame);
    assert_eq!(ret, 0);
    let fd = |at: usize| {
        i64::from(i32::from_le_bytes(
            out[at..at + 4].try_into().expect("an fd"),
        ))
    };
    (fd(0), fd(4))
}

fn write(kernel: &mut Kernel, task: TaskId, fd: i64) {
    let mut frame = FrameBuilder::new(nr::WRITE, 1);
    frame.arg(0, fd).input(1, b"x").arg(2, 1);
    assert_eq!(call(kernel, task, &frame).0, 1);
}

/// Whether a `SIGIO` from the kernel was pending for `task`; takes it.
fn told(kernel: &mut Kernel, task: TaskId) -> bool {
    let mut zero = vec![0; Timespec::SIZE];
    Timespec::default().encode(&mut zero);
    let mut frame = FrameBuilder::new(nr::RT_SIGTIMEDWAIT, 1);
    frame
        .input(0, &(1u64 << (signal::SIGIO - 1)).to_le_bytes())
        .output(1, Siginfo::SIZE)
        .input(2, &zero)
        .arg(3, 8);
    let (ret, out) = call(kernel, task, &frame);
    if ret == errno(Errno::EAGAIN) {
        return false;
    }
    assert_eq!(ret, i64::from(signal::SIGIO));
    assert_eq!(Siginfo::decode(&out).si_code, SI_KERNEL);
    true
}

fn block_sigio(kernel: &mut Kernel, task: TaskId) {
    let mut frame = FrameBuilder::new(nr::RT_SIGPROCMASK, 1);
    frame
        .arg(0, i64::from(signal::SIG_BLOCK))
        .input(1, &(1u64 << (signal::SIGIO - 1)).to_le_bytes())
        .arg(3, 8);
    assert_eq!(call(kernel, task, &frame).0, 0);
}

#[test]
fn the_owner_of_a_pipe_with_o_async_is_told_when_there_is_something_to_read() {
    let (mut kernel, task) = common::boot_first();
    let other = common::first(&mut kernel);
    block_sigio(&mut kernel, task);
    block_sigio(&mut kernel, other);
    let (reader, writer) = pipe(&mut kernel, task);
    let me = i64::from(task.as_u32());

    // Neither the flag alone nor the owner alone signals.
    let flags = raw(&mut kernel, task, nr::FCNTL, &[reader, F_GETFL]);
    let asynchronous = flags | i64::from(open::O_ASYNC);
    assert_eq!(
        raw(
            &mut kernel,
            task,
            nr::FCNTL,
            &[reader, F_SETFL, asynchronous]
        ),
        0
    );
    assert_eq!(raw(&mut kernel, task, nr::FCNTL, &[reader, F_GETOWN]), 0);
    write(&mut kernel, task, writer);
    assert!(!told(&mut kernel, task), "no owner");

    assert_eq!(
        raw(&mut kernel, task, nr::FCNTL, &[reader, F_SETOWN, me]),
        0
    );
    assert_eq!(raw(&mut kernel, task, nr::FCNTL, &[reader, F_GETOWN]), me);
    write(&mut kernel, task, writer);
    assert!(told(&mut kernel, task));
    assert!(!told(&mut kernel, task), "once for one write");

    // The owner may be another process.
    let them = i64::from(other.as_u32());
    assert_eq!(
        raw(&mut kernel, task, nr::FCNTL, &[reader, F_SETOWN, them]),
        0
    );
    write(&mut kernel, task, writer);
    assert!(told(&mut kernel, other));
    assert!(!told(&mut kernel, task));

    // Without the flag there is no signal; nor after the owner is taken away.
    assert_eq!(
        raw(&mut kernel, task, nr::FCNTL, &[reader, F_SETFL, flags]),
        0
    );
    write(&mut kernel, task, writer);
    assert!(!told(&mut kernel, other));
    assert_eq!(
        raw(
            &mut kernel,
            task,
            nr::FCNTL,
            &[reader, F_SETFL, asynchronous]
        ),
        0
    );
    assert_eq!(raw(&mut kernel, task, nr::FCNTL, &[reader, F_SETOWN, 0]), 0);
    write(&mut kernel, task, writer);
    assert!(!told(&mut kernel, other));
}

#[test]
fn the_reading_end_hears_nothing_of_room_to_write_and_the_end_of_writers_is_news() {
    let (mut kernel, task) = common::boot_first();
    block_sigio(&mut kernel, task);
    let (reader, writer) = pipe(&mut kernel, task);
    let me = i64::from(task.as_u32());
    let flags = raw(&mut kernel, task, nr::FCNTL, &[reader, F_GETFL]) | i64::from(open::O_ASYNC);
    assert_eq!(
        raw(&mut kernel, task, nr::FCNTL, &[reader, F_SETFL, flags]),
        0
    );
    assert_eq!(
        raw(&mut kernel, task, nr::FCNTL, &[reader, F_SETOWN, me]),
        0
    );
    write(&mut kernel, task, writer);
    assert!(told(&mut kernel, task));
    // Reading makes room, which is the writers' news.
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, reader).output(1, 1).arg(2, 1);
    assert_eq!(call(&mut kernel, task, &read).0, 1);
    assert!(!told(&mut kernel, task));
    assert_eq!(raw(&mut kernel, task, nr::CLOSE, &[writer]), 0);
    assert!(told(&mut kernel, task), "the last writer left");
}

#[test]
fn a_user_cannot_have_sigio_sent_to_a_process_of_another_user() {
    let (mut kernel, task) = common::boot_first();
    let root = kernel
        .create_process_as(
            system_core::Pid::INIT,
            system_core::ProcessImage::default(),
            true,
        )
        .expect("a root process");
    block_sigio(&mut kernel, task);
    block_sigio(&mut kernel, root);
    let asynchronous = |kernel: &mut Kernel, of: TaskId, to: TaskId| {
        let (reader, writer) = pipe(kernel, of);
        let flags = raw(kernel, of, nr::FCNTL, &[reader, F_GETFL]) | i64::from(open::O_ASYNC);
        assert_eq!(raw(kernel, of, nr::FCNTL, &[reader, F_SETFL, flags]), 0);
        // Naming the owner is allowed; whether the signal is sent is decided when it would be.
        let owner = i64::from(to.as_u32());
        assert_eq!(raw(kernel, of, nr::FCNTL, &[reader, F_SETOWN, owner]), 0);
        write(kernel, of, writer);
    };
    asynchronous(&mut kernel, task, root);
    assert!(
        !told(&mut kernel, root),
        "a user's file does not signal root"
    );
    asynchronous(&mut kernel, root, task);
    assert!(told(&mut kernel, task), "root's file signals anyone");
}

#[test]
fn fioasync_is_for_files_whose_readiness_can_be_waited_for() {
    let (mut kernel, task) = common::boot_first();
    let (reader, _) = pipe(&mut kernel, task);
    let on = 1i32.to_le_bytes();
    let fioasync = |fd: i64| {
        let mut frame = FrameBuilder::new(nr::IOCTL, 1);
        frame.arg(0, fd).arg(1, 0x5452).input(2, &on);
        frame
    };
    assert_eq!(call(&mut kernel, task, &fioasync(reader)).0, 0);
    let flags = raw(&mut kernel, task, nr::FCNTL, &[reader, F_GETFL]);
    assert_ne!(flags & i64::from(open::O_ASYNC), 0);
    let file = call(
        &mut kernel,
        task,
        &openat("/tmp/plain", open::O_CREAT | open::O_RDWR, 0o600),
    )
    .0;
    assert_eq!(
        call(&mut kernel, task, &fioasync(file)).0,
        errno(Errno::ENOTTY)
    );
}

const F_SETSIG: i64 = 10;
const F_GETSIG: i64 = 11;
const F_SETOWN_EX: i64 = 15;
const F_GETOWN_EX: i64 = 16;
const OWNER_PROCESS: i64 = 1;
const OWNER_GROUP: i64 = 2;

#[test]
fn a_signal_of_the_programs_choice_says_which_descriptor_is_ready() {
    const POLL_IN: i32 = 1;
    let (mut kernel, task) = common::boot_first();
    let me = i64::from(task.as_u32());
    let chosen = signal::SIGUSR1;
    let mut block = FrameBuilder::new(nr::RT_SIGPROCMASK, 1);
    block
        .arg(0, i64::from(signal::SIG_BLOCK))
        .input(1, &(1u64 << (chosen - 1)).to_le_bytes())
        .arg(3, 8);
    assert_eq!(call(&mut kernel, task, &block).0, 0);

    let (reader, writer) = pipe(&mut kernel, task);
    let mut fcntl = |cmd: i64, arg: i64| raw(&mut kernel, task, nr::FCNTL, &[reader, cmd, arg]);
    assert_eq!(fcntl(F_GETOWN_EX, 0), 0);
    assert_eq!(fcntl(F_SETSIG, 65), errno(Errno::EINVAL));
    assert_eq!(fcntl(F_SETSIG, i64::from(chosen)), 0);
    assert_eq!(fcntl(F_GETSIG, 0), i64::from(chosen));
    assert_eq!(fcntl(F_SETOWN_EX, 3 << 32 | me), errno(Errno::EINVAL));
    assert_eq!(
        fcntl(F_SETOWN_EX, OWNER_PROCESS << 32 | 9999),
        errno(Errno::ESRCH)
    );
    // A thread, as `F_OWNER_TID` is 0.
    assert_eq!(fcntl(F_SETOWN_EX, me), 0);
    assert_eq!(fcntl(F_GETOWN_EX, 0), me);
    assert_eq!(
        fcntl(F_GETSIG, 0),
        i64::from(chosen),
        "the owner changed alone"
    );
    assert_eq!(fcntl(F_SETFL, i64::from(open::O_ASYNC)), 0);
    write(&mut kernel, task, writer);

    let mut zero = vec![0; Timespec::SIZE];
    Timespec::default().encode(&mut zero);
    let mut wait = FrameBuilder::new(nr::RT_SIGTIMEDWAIT, 1);
    wait.input(0, &(1u64 << (chosen - 1)).to_le_bytes())
        .output(1, Siginfo::SIZE)
        .input(2, &zero)
        .arg(3, 8);
    let (ret, out) = call(&mut kernel, task, &wait);
    assert_eq!(ret, i64::from(chosen));
    let int = |at: usize| i32::from_le_bytes(out[at..at + 4].try_into().expect("four"));
    // `si_code`, then `si_band` and `si_fd` of the union.
    assert_eq!((int(8), int(16)), (POLL_IN, 0x41));
    assert_eq!(i64::from(int(24)), reader);
}

#[test]
fn a_group_that_owns_a_file_is_given_back_as_one() {
    let (mut kernel, task) = common::boot_first();
    let (reader, _) = pipe(&mut kernel, task);
    let group = raw(&mut kernel, task, nr::GETPGID, &[0]);
    let owner = OWNER_GROUP << 32 | group;
    assert_eq!(
        raw(&mut kernel, task, nr::FCNTL, &[reader, F_SETOWN_EX, owner]),
        0
    );
    assert_eq!(
        raw(&mut kernel, task, nr::FCNTL, &[reader, F_GETOWN_EX, 0]),
        owner
    );
    assert_eq!(
        raw(&mut kernel, task, nr::FCNTL, &[reader, F_GETOWN]),
        -group
    );
}

#[test]
fn a_description_knows_whether_its_open_made_the_file() {
    const F_CREATED_QUERY: i64 = 1028;
    let (mut kernel, task) = common::boot_first();
    let flags = open::O_CREAT | open::O_RDWR;
    for created in [1, 0] {
        let (fd, _) = call(&mut kernel, task, &openat("/tmp/made", flags, 0o600));
        assert!(fd >= 0);
        assert_eq!(
            raw(&mut kernel, task, nr::FCNTL, &[fd, F_CREATED_QUERY, 0]),
            created
        );
    }
}
