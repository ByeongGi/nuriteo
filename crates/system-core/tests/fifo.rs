//! Named pipes and `mknodat`: the opens of the two ends wait for each other.

#![cfg(feature = "kernel")]

mod common;

use common::{call, cstr, errno, openat};
use system_core::abi::{Errno, FrameBuilder, Stat, at, nr, open};
use system_core::wait::{Reply, Slot, SysOutcome};
use system_core::{Kernel, Pid, ProcessImage, TaskId};

const S_IFREG: i64 = 0o100_000;
const S_IFIFO: i64 = 0o010_000;
const S_IFCHR: i64 = 0o020_000;
const S_IFBLK: i64 = 0o060_000;
const PATH: &str = "/tmp/pipe";

fn mknod(kernel: &mut Kernel, task: TaskId, path: &str, mode: i64, dev: i64) -> i64 {
    let mut frame = FrameBuilder::new(nr::MKNODAT, 1);
    frame
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(path))
        .arg(2, mode)
        .arg(3, dev);
    call(kernel, task, &frame).0
}

fn kind(kernel: &mut Kernel, task: TaskId, path: &str) -> u32 {
    let mut frame = FrameBuilder::new(nr::NEWFSTATAT, 1);
    frame
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(path))
        .output(2, Stat::SIZE)
        .arg(3, 0);
    let (ret, out) = call(kernel, task, &frame);
    assert_eq!(ret, 0, "stat {path}");
    Stat::decode(&out).st_mode & 0o170_000
}

fn done(outcome: SysOutcome) -> Reply {
    match outcome {
        SysOutcome::Done(reply) => reply,
        other => panic!("expected a finished call, got {other:?}"),
    }
}

fn write(kernel: &mut Kernel, task: TaskId, fd: i64, bytes: &[u8]) -> i64 {
    let mut frame = FrameBuilder::new(nr::WRITE, 1);
    frame
        .arg(0, fd)
        .input(1, bytes)
        .arg(2, i64::try_from(bytes.len()).expect("a short write"));
    done(kernel.submit(task, Slot::Sync, frame.build())).ret
}

fn read(fd: i64) -> Vec<u8> {
    let mut frame = FrameBuilder::new(nr::READ, 1);
    frame.arg(0, fd).output(1, 16).arg(2, 16);
    frame.build()
}

fn bytes(reply: &Reply) -> Vec<u8> {
    reply.output()[..usize::try_from(reply.ret).expect("a count")].to_vec()
}

fn close(kernel: &mut Kernel, task: TaskId, fd: i64) {
    let mut frame = FrameBuilder::new(nr::CLOSE, 1);
    frame.arg(0, fd);
    assert_eq!(call(kernel, task, &frame).0, 0);
}

fn boot() -> (Kernel, TaskId, TaskId) {
    let (mut kernel, one) = common::boot_first();
    let two = common::first(&mut kernel);
    assert_eq!(mknod(&mut kernel, one, PATH, S_IFIFO | 0o644, 0), 0);
    (kernel, one, two)
}

#[test]
fn the_opens_of_the_two_ends_wait_for_each_other() {
    let (mut kernel, one, two) = boot();
    assert_eq!(kind(&mut kernel, one, PATH), 0o010_000);
    assert_eq!(
        mknod(&mut kernel, one, PATH, S_IFIFO | 0o644, 0),
        errno(Errno::EEXIST)
    );
    // A writer that will not wait finds no reader.
    let hasty = openat(PATH, open::O_WRONLY | open::O_NONBLOCK, 0);
    assert_eq!(call(&mut kernel, two, &hasty).0, errno(Errno::ENXIO));

    let reader = openat(PATH, open::O_RDONLY, 0).build();
    assert_eq!(kernel.submit(one, Slot::Sync, reader), SysOutcome::Blocked);
    let writer = done(kernel.submit(two, Slot::Sync, openat(PATH, open::O_WRONLY, 0).build())).ret;
    assert!(writer >= 0, "the writer saw the reader wait: {writer}");
    let replies: Vec<Reply> = kernel.completions().collect();
    assert_eq!(replies.len(), 1, "and the reader's open finished with it");
    let reader = replies[0].ret;
    assert!(reader >= 0);

    assert_eq!(
        kernel.submit(one, Slot::Sync, read(reader)),
        SysOutcome::Blocked
    );
    assert_eq!(write(&mut kernel, two, writer, b"through"), 7);
    let replies: Vec<Reply> = kernel.completions().collect();
    assert_eq!(bytes(&replies[0]), b"through");
    // The last writer closes: the reader is at the end.
    close(&mut kernel, two, writer);
    assert_eq!(done(kernel.submit(one, Slot::Sync, read(reader))).ret, 0);
    close(&mut kernel, one, reader);
}

#[test]
fn a_writer_that_waits_first_is_let_in_by_the_reader() {
    let (mut kernel, one, two) = boot();
    let writer = openat(PATH, open::O_WRONLY, 0).build();
    assert_eq!(kernel.submit(two, Slot::Sync, writer), SysOutcome::Blocked);
    let reader = done(kernel.submit(one, Slot::Sync, openat(PATH, open::O_RDONLY, 0).build())).ret;
    assert!(reader >= 0);
    let replies: Vec<Reply> = kernel.completions().collect();
    assert_eq!(replies.len(), 1);
    let writer = replies[0].ret;
    assert_eq!(write(&mut kernel, two, writer, b"hello"), 5);
    assert_eq!(
        bytes(&done(kernel.submit(one, Slot::Sync, read(reader)))),
        b"hello"
    );
}

#[test]
fn a_reader_that_does_not_wait_and_an_open_of_both_ends_never_block() {
    let (mut kernel, one, two) = boot();
    let early = openat(PATH, open::O_RDONLY | open::O_NONBLOCK, 0);
    let reader = call(&mut kernel, one, &early).0;
    assert!(reader >= 0);
    assert_eq!(
        done(kernel.submit(one, Slot::Sync, read(reader))).ret,
        0,
        "no writer: the end"
    );
    let both = call(&mut kernel, two, &openat(PATH, open::O_RDWR, 0)).0;
    assert!(both >= 0);
    assert_eq!(write(&mut kernel, two, both, b"x"), 1);
    assert_eq!(
        bytes(&done(kernel.submit(one, Slot::Sync, read(reader)))),
        b"x"
    );
    assert_eq!(write(&mut kernel, two, both, b"y"), 1);
    assert_eq!(
        bytes(&done(kernel.submit(two, Slot::Sync, read(both)))),
        b"y"
    );
    // With the description that is both ends open, a writer needs no one else.
    let writer = call(
        &mut kernel,
        one,
        &openat(PATH, open::O_WRONLY | open::O_NONBLOCK, 0),
    )
    .0;
    assert!(writer >= 0);
}

/// The events of `POLLIN` on `fd` that are there now.
fn poll(kernel: &mut Kernel, task: TaskId, fd: i64) -> i16 {
    const POLLIN: i16 = 1;
    let fd = i32::try_from(fd).expect("a descriptor");
    let asked = [
        &fd.to_le_bytes()[..],
        &POLLIN.to_le_bytes(),
        &0_i16.to_le_bytes(),
    ];
    let mut frame = FrameBuilder::new(nr::PPOLL, 1);
    frame.inout(0, &asked.concat()).arg(1, 1).input(2, &[0; 16]);
    let (ret, out) = call(kernel, task, &frame);
    assert!(ret >= 0, "ppoll: {ret}");
    i16::from_le_bytes([out[6], out[7]])
}

#[test]
fn a_writer_that_never_was_has_not_hung_up() {
    const POLLIN: i16 = 1;
    const POLLHUP: i16 = 16;
    let (mut kernel, one, two) = boot();
    let kernel = &mut kernel;
    let quiet = open::O_RDONLY | open::O_NONBLOCK;
    let reader = call(kernel, one, &openat(PATH, quiet, 0)).0;
    assert_eq!(poll(kernel, one, reader), 0);
    let writer = call(kernel, two, &openat(PATH, open::O_WRONLY, 0)).0;
    assert_eq!(poll(kernel, one, reader), 0);
    assert_eq!(write(kernel, two, writer, b"x"), 1);
    assert_eq!(poll(kernel, one, reader), POLLIN);
    close(kernel, two, writer);
    assert_eq!(poll(kernel, one, reader), POLLIN | POLLHUP);
    // To one that comes after it there was no writer yet.
    let late = call(kernel, one, &openat(PATH, quiet, 0)).0;
    assert_eq!(poll(kernel, one, late), POLLIN);
    let all = kernel.submit(one, Slot::Sync, read(late));
    assert_eq!(bytes(&done(all)), b"x");
    assert_eq!(poll(kernel, one, late), 0);
    assert_eq!(poll(kernel, one, reader), POLLHUP);
}

#[test]
fn mknodat_makes_files_and_for_root_devices() {
    let (mut kernel, user, _) = boot();
    let root = kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true)
        .expect("init exists");
    assert_eq!(
        mknod(&mut kernel, user, "/tmp/plain", S_IFREG | 0o600, 0),
        0
    );
    assert_eq!(kind(&mut kernel, user, "/tmp/plain"), 0o100_000);
    assert_eq!(mknod(&mut kernel, user, "/tmp/untyped", 0o600, 0), 0);
    assert_eq!(kind(&mut kernel, user, "/tmp/untyped"), 0o100_000);
    // Device 1:3 is the null device.
    let null = (1 << 8) | 3;
    assert_eq!(
        mknod(&mut kernel, user, "/home/user/null", S_IFCHR | 0o666, null),
        errno(Errno::EPERM)
    );
    assert_eq!(
        mknod(&mut kernel, root, "/home/user/null", S_IFCHR | 0o666, null),
        0
    );
    assert_eq!(kind(&mut kernel, user, "/home/user/null"), 0o020_000);
    // The umask left it 0644: root writes to it, a user only reads.
    let fd = call(
        &mut kernel,
        root,
        &openat("/home/user/null", open::O_RDWR, 0),
    )
    .0;
    assert!(fd >= 0, "{fd}");
    assert_eq!(write(&mut kernel, root, fd, b"gone"), 4);
    assert_eq!(done(kernel.submit(root, Slot::Sync, read(fd))).ret, 0);
    assert_eq!(
        call(
            &mut kernel,
            user,
            &openat("/home/user/null", open::O_RDWR, 0)
        )
        .0,
        errno(Errno::EACCES)
    );
    // A block device is root's to make too; one with no driver is not opened.
    assert_eq!(
        mknod(&mut kernel, user, "/home/user/disk", S_IFBLK | 0o600, 0),
        errno(Errno::EPERM)
    );
    assert_eq!(
        mknod(&mut kernel, root, "/home/user/disk", S_IFBLK | 0o600, 0),
        0
    );
    assert_eq!(kind(&mut kernel, user, "/home/user/disk"), 0o060_000);
    assert_eq!(
        call(
            &mut kernel,
            root,
            &openat("/home/user/disk", open::O_RDONLY, 0)
        )
        .0,
        errno(Errno::ENXIO)
    );
    assert_eq!(
        mknod(&mut kernel, user, "/tmp/missing/node", S_IFIFO | 0o600, 0),
        errno(Errno::ENOENT)
    );
    // `/tmp` is mounted to have no devices: one is made there and not opened.
    assert_eq!(
        mknod(&mut kernel, root, "/tmp/null", S_IFCHR | 0o666, null),
        0
    );
    assert_eq!(
        call(&mut kernel, root, &openat("/tmp/null", open::O_RDWR, 0)).0,
        errno(Errno::EACCES)
    );
}
