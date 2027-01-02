//! System V message queues, semaphore sets and shared memory segments: keys, permissions, waiting, and what a process
//! that ends gives back.

#![cfg(feature = "kernel")]

mod common;

use common::{call, errno};
use system_core::abi::{Errno, FrameBuilder, Timespec, nr};
use system_core::host::{TestClock, TestHost};
use system_core::wait::{Reply, Slot, SysOutcome};
use system_core::{Kernel, Pid, ProcessImage, TaskId};

const IPC_CREAT: i64 = 0o1000;
const IPC_EXCL: i64 = 0o2000;
const IPC_NOWAIT: i64 = 0o4000;
const MSG_NOERROR: i64 = 0o10000;
const SEM_UNDO: i16 = 0x1000;
const IPC_RMID: i64 = 0;
const IPC_STAT: i64 = 2;
const GETVAL: i64 = 12;
const GETALL: i64 = 13;
const GETNCNT: i64 = 14;
const GETZCNT: i64 = 15;
const SETVAL: i64 = 16;
const SETALL: i64 = 17;

/// A kernel with two processes of the user and one of root.
fn boot() -> (Kernel, TestClock, TaskId, TaskId, TaskId) {
    let host = TestHost::default();
    let clock = host.clock();
    let mut kernel = Kernel::new(host);
    let one = common::first(&mut kernel);
    let two = common::first(&mut kernel);
    let root = kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true)
        .expect("init exists");
    (kernel, clock, one, two, root)
}

fn raw(kernel: &mut Kernel, task: TaskId, number: u32, args: &[i64]) -> i64 {
    let mut frame = FrameBuilder::new(number, 1);
    for (index, arg) in args.iter().enumerate() {
        frame.arg(index, *arg);
    }
    call(kernel, task, &frame).0
}

fn send(id: i64, kind: i64, text: &[u8], flags: i64) -> Vec<u8> {
    let mut frame = FrameBuilder::new(nr::MSGSND, 1);
    frame
        .arg(0, id)
        .arg(1, kind)
        .input(2, text)
        .arg(3, i64::try_from(text.len()).expect("a short text"))
        .arg(4, flags);
    frame.build()
}

fn receive(id: i64, room: usize, kind: i64, flags: i64) -> Vec<u8> {
    let mut frame = FrameBuilder::new(nr::MSGRCV, 1);
    frame
        .arg(0, id)
        .output(1, room)
        .arg(2, i64::try_from(room).expect("a small room"))
        .arg(3, kind)
        .arg(4, flags)
        .output(5, 8);
    frame.build()
}

fn done(outcome: SysOutcome) -> Reply {
    match outcome {
        SysOutcome::Done(reply) => reply,
        other => panic!("expected a finished call, got {other:?}"),
    }
}

/// The text and the type of a received message.
fn message(reply: &Reply, room: usize) -> (Vec<u8>, i64) {
    let length = usize::try_from(reply.ret).expect("a message was received");
    let output = reply.output();
    let kind = i64::from_le_bytes(output[room..room + 8].try_into().expect("eight bytes"));
    (output[..length].to_vec(), kind)
}

fn operations(ops: &[(u16, i16, i16)]) -> Vec<u8> {
    ops.iter()
        .flat_map(|(index, change, flags)| {
            [
                index.to_le_bytes(),
                change.to_le_bytes(),
                flags.to_le_bytes(),
            ]
            .concat()
        })
        .collect()
}

fn semop(id: i64, ops: &[(u16, i16, i16)]) -> Vec<u8> {
    let bytes = operations(ops);
    let mut frame = FrameBuilder::new(nr::SEMOP, 1);
    frame
        .arg(0, id)
        .input(1, &bytes)
        .arg(2, i64::try_from(bytes.len()).expect("few operations"));
    frame.build()
}

fn semctl(
    kernel: &mut Kernel,
    task: TaskId,
    id: i64,
    index: i64,
    command: i64,
    set: &[u8],
) -> (i64, Vec<u8>) {
    let mut frame = FrameBuilder::new(nr::SEMCTL, 1);
    frame
        .arg(0, id)
        .arg(1, index)
        .arg(2, command)
        .input(3, set)
        .arg(4, i64::try_from(set.len()).expect("a short input"))
        .output(5, 512);
    call(kernel, task, &frame)
}

fn value(kernel: &mut Kernel, task: TaskId, id: i64, index: i64) -> i64 {
    semctl(kernel, task, id, index, GETVAL, &[]).0
}

#[test]
fn a_key_names_one_queue_and_ipc_private_always_a_new_one() {
    let (mut kernel, _, one, two, _) = boot();
    let id = raw(&mut kernel, one, nr::MSGGET, &[7, IPC_CREAT | 0o666]);
    assert!(id >= 0);
    assert_eq!(raw(&mut kernel, two, nr::MSGGET, &[7, 0]), id);
    assert_eq!(
        raw(&mut kernel, two, nr::MSGGET, &[7, IPC_CREAT | 0o666]),
        id
    );
    assert_eq!(
        raw(
            &mut kernel,
            two,
            nr::MSGGET,
            &[7, IPC_CREAT | IPC_EXCL | 0o666]
        ),
        errno(Errno::EEXIST)
    );
    assert_eq!(
        raw(&mut kernel, two, nr::MSGGET, &[8, 0]),
        errno(Errno::ENOENT)
    );
    let private = raw(&mut kernel, one, nr::MSGGET, &[0, 0o600]);
    assert_ne!(raw(&mut kernel, one, nr::MSGGET, &[0, 0o600]), private);
}

#[test]
fn messages_come_out_by_type_and_a_short_room_is_an_error_or_a_cut() {
    let (mut kernel, _, one, _, _) = boot();
    let id = raw(&mut kernel, one, nr::MSGGET, &[0, 0o600]);
    for (kind, text) in [(3, "three"), (1, "one"), (2, "two"), (1, "uno")] {
        assert_eq!(
            done(kernel.submit(one, Slot::Sync, send(id, kind, text.as_bytes(), 0))).ret,
            0
        );
    }
    let mut take = |kind: i64, flags: i64| {
        let reply = done(kernel.submit(one, Slot::Sync, receive(id, 16, kind, flags)));
        if reply.ret < 0 {
            return Err(reply.ret);
        }
        let (text, kind) = message(&reply, 16);
        Ok((String::from_utf8(text).expect("text"), kind))
    };
    assert_eq!(take(2, 0), Ok(("two".into(), 2)), "the first of a type");
    assert_eq!(
        take(-2, 0),
        Ok(("one".into(), 1)),
        "the lowest type up to 2"
    );
    assert_eq!(take(0, 0), Ok(("three".into(), 3)), "the first of any");
    assert_eq!(take(5, IPC_NOWAIT), Err(errno(Errno::ENOMSG)));
    let short = done(kernel.submit(one, Slot::Sync, receive(id, 2, 1, 0)));
    assert_eq!(short.ret, errno(Errno::E2BIG), "the message stays");
    let cut = done(kernel.submit(one, Slot::Sync, receive(id, 2, 1, MSG_NOERROR)));
    assert_eq!(message(&cut, 2), (b"un".to_vec(), 1));
    assert_eq!(
        done(kernel.submit(one, Slot::Sync, send(id, 0, b"x", 0))).ret,
        errno(Errno::EINVAL),
        "a type is positive"
    );
}

#[test]
fn a_receiver_waits_for_a_message_and_a_sender_for_room() {
    let (mut kernel, _, one, two, _) = boot();
    let id = raw(&mut kernel, one, nr::MSGGET, &[0, 0o666]);
    assert_eq!(
        kernel.submit(two, Slot::Sync, receive(id, 8, 4, 0)),
        SysOutcome::Blocked
    );
    // A message of another type wakes the receiver, which goes on waiting.
    assert_eq!(
        done(kernel.submit(one, Slot::Sync, send(id, 3, b"no", 0))).ret,
        0
    );
    kernel.tick();
    assert_eq!(kernel.completions().count(), 0);
    assert_eq!(
        done(kernel.submit(one, Slot::Sync, send(id, 4, b"yes", 0))).ret,
        0
    );
    kernel.tick();
    let replies: Vec<Reply> = kernel.completions().collect();
    assert_eq!(replies.len(), 1);
    assert_eq!(message(&replies[0], 8), (b"yes".to_vec(), 4));

    // The queue holds 16384 bytes: two messages of 8192 fill it.
    let full = vec![0u8; 8192];
    assert_eq!(
        done(kernel.submit(one, Slot::Sync, receive(id, 8, 3, 0))).ret,
        2
    );
    for _ in 0..2 {
        assert_eq!(
            done(kernel.submit(one, Slot::Sync, send(id, 1, &full, 0))).ret,
            0
        );
    }
    assert_eq!(
        done(kernel.submit(one, Slot::Sync, send(id, 1, b"more", IPC_NOWAIT))).ret,
        errno(Errno::EAGAIN)
    );
    assert_eq!(
        kernel.submit(two, Slot::Sync, send(id, 1, b"more", 0)),
        SysOutcome::Blocked
    );
    assert_eq!(
        done(kernel.submit(one, Slot::Sync, receive(id, 8192, 0, 0))).ret,
        8192
    );
    kernel.tick();
    let replies: Vec<Reply> = kernel.completions().collect();
    assert_eq!(
        replies.iter().map(|reply| reply.ret).collect::<Vec<_>>(),
        [0]
    );
}

#[test]
fn removing_a_queue_ends_the_calls_that_wait_on_it() {
    let (mut kernel, _, one, two, _) = boot();
    let id = raw(&mut kernel, one, nr::MSGGET, &[0, 0o666]);
    assert_eq!(
        kernel.submit(two, Slot::Sync, receive(id, 8, 0, 0)),
        SysOutcome::Blocked
    );
    let mut remove = FrameBuilder::new(nr::MSGCTL, 1);
    remove
        .arg(0, id)
        .arg(1, IPC_RMID)
        .input(2, &[])
        .arg(3, 0)
        .output(4, 120);
    assert_eq!(call(&mut kernel, one, &remove).0, 0);
    kernel.tick();
    let replies: Vec<Reply> = kernel.completions().collect();
    assert_eq!(
        replies.iter().map(|reply| reply.ret).collect::<Vec<_>>(),
        [errno(Errno::EIDRM)]
    );
    assert_eq!(
        done(kernel.submit(one, Slot::Sync, receive(id, 8, 0, 0))).ret,
        errno(Errno::EINVAL)
    );
}

#[test]
fn the_mode_of_a_queue_decides_who_may_use_it_and_its_owner_who_removes_it() {
    let (mut kernel, _, one, _, root) = boot();
    let id = raw(&mut kernel, root, nr::MSGGET, &[9, IPC_CREAT | 0o644]);
    assert_eq!(
        done(kernel.submit(one, Slot::Sync, send(id, 1, b"x", 0))).ret,
        errno(Errno::EACCES),
        "others may only read"
    );
    assert_eq!(
        raw(&mut kernel, one, nr::MSGGET, &[9, 0o222]),
        errno(Errno::EACCES)
    );
    assert_eq!(
        done(kernel.submit(root, Slot::Sync, send(id, 1, b"x", 0))).ret,
        0
    );
    assert_eq!(
        done(kernel.submit(one, Slot::Sync, receive(id, 8, 0, 0))).ret,
        1
    );
    let mut stat = FrameBuilder::new(nr::MSGCTL, 1);
    stat.arg(0, id)
        .arg(1, IPC_STAT)
        .input(2, &[])
        .arg(3, 0)
        .output(4, 120);
    let (ret, ds) = call(&mut kernel, one, &stat);
    assert_eq!(ret, 0);
    let field = |at: usize| u32::from_le_bytes(ds[at..at + 4].try_into().expect("four bytes"));
    assert_eq!(
        (field(0), field(4), field(20)),
        (9, 0, 0o644),
        "key, owner, mode"
    );
    let mut remove = FrameBuilder::new(nr::MSGCTL, 1);
    remove
        .arg(0, id)
        .arg(1, IPC_RMID)
        .input(2, &[])
        .arg(3, 0)
        .output(4, 120);
    assert_eq!(call(&mut kernel, one, &remove).0, errno(Errno::EPERM));
    assert_eq!(call(&mut kernel, root, &remove).0, 0);
}

#[test]
fn the_operations_of_one_semop_happen_together_or_not_at_all() {
    let (mut kernel, _, one, two, _) = boot();
    let id = raw(&mut kernel, one, nr::SEMGET, &[0, 2, 0o666]);
    assert_eq!(
        raw(&mut kernel, one, nr::SEMGET, &[0, 0, 0o666]),
        errno(Errno::EINVAL)
    );
    assert_eq!(semctl(&mut kernel, one, id, 0, SETALL, &[2, 0, 0, 0]).0, 0);
    // The second operation cannot be done, so the first is not either.
    let both = semop(id, &[(0, -1, 0), (1, -1, 0)]);
    assert_eq!(kernel.submit(two, Slot::Sync, both), SysOutcome::Blocked);
    assert_eq!(value(&mut kernel, one, id, 0), 2);
    assert_eq!(semctl(&mut kernel, one, id, 1, GETNCNT, &[]).0, 1);
    assert_eq!(semctl(&mut kernel, one, id, 0, GETNCNT, &[]).0, 0);
    assert_eq!(
        done(kernel.submit(one, Slot::Sync, semop(id, &[(1, 1, 0)]))).ret,
        0
    );
    kernel.tick();
    assert_eq!(
        kernel
            .completions()
            .map(|reply| reply.ret)
            .collect::<Vec<_>>(),
        [0]
    );
    let (_, all) = semctl(&mut kernel, one, id, 0, GETALL, &[]);
    assert_eq!(all[..4], [1, 0, 0, 0]);
    assert_eq!(semctl(&mut kernel, one, id, 1, GETNCNT, &[]).0, 0);
    assert_eq!(
        done(kernel.submit(one, Slot::Sync, semop(id, &[(1, -1, 0o4000)]))).ret,
        errno(Errno::EAGAIN),
        "IPC_NOWAIT"
    );
    assert_eq!(
        done(kernel.submit(one, Slot::Sync, semop(id, &[(2, 1, 0)]))).ret,
        errno(Errno::EFBIG)
    );
    assert_eq!(
        semctl(&mut kernel, one, id, 0, SETVAL, &40000i32.to_le_bytes()).0,
        errno(Errno::ERANGE)
    );
}

#[test]
fn a_wait_for_zero_ends_when_the_semaphore_reaches_it() {
    let (mut kernel, _, one, two, _) = boot();
    let id = raw(&mut kernel, one, nr::SEMGET, &[0, 1, 0o666]);
    assert_eq!(
        semctl(&mut kernel, one, id, 0, SETVAL, &1i32.to_le_bytes()).0,
        0
    );
    assert_eq!(
        kernel.submit(two, Slot::Sync, semop(id, &[(0, 0, 0)])),
        SysOutcome::Blocked
    );
    assert_eq!(semctl(&mut kernel, one, id, 0, GETZCNT, &[]).0, 1);
    assert_eq!(
        done(kernel.submit(one, Slot::Sync, semop(id, &[(0, -1, 0)]))).ret,
        0
    );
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
fn semtimedop_gives_up_at_its_time() {
    let (mut kernel, clock, one, _, _) = boot();
    let id = raw(&mut kernel, one, nr::SEMGET, &[0, 1, 0o666]);
    let bytes = operations(&[(0, -1, 0)]);
    let mut time = vec![0; Timespec::SIZE];
    Timespec {
        tv_sec: 2,
        tv_nsec: 0,
    }
    .encode(&mut time);
    let mut frame = FrameBuilder::new(nr::SEMTIMEDOP, 1);
    frame.arg(0, id).input(1, &bytes).arg(2, 6).input(3, &time);
    assert_eq!(
        kernel.submit(one, Slot::Sync, frame.build()),
        SysOutcome::Blocked
    );
    let wake = clock.wake_request().expect("the kernel asked for a wakeup");
    clock.advance_to(wake);
    kernel.tick();
    assert_eq!(
        kernel
            .completions()
            .map(|reply| reply.ret)
            .collect::<Vec<_>>(),
        [errno(Errno::EAGAIN)]
    );
}

#[test]
fn what_a_process_did_with_sem_undo_is_taken_back_when_it_ends() {
    let (mut kernel, _, one, two, _) = boot();
    let id = raw(&mut kernel, one, nr::SEMGET, &[0, 1, 0o666]);
    assert_eq!(
        semctl(&mut kernel, one, id, 0, SETVAL, &1i32.to_le_bytes()).0,
        0
    );
    // The second process takes the semaphore, as a lock, and ends without giving it back.
    assert_eq!(
        done(kernel.submit(two, Slot::Sync, semop(id, &[(0, -1, SEM_UNDO)]))).ret,
        0
    );
    assert_eq!(value(&mut kernel, one, id, 0), 0);
    assert_eq!(
        kernel.submit(one, Slot::Sync, semop(id, &[(0, -1, 0)])),
        SysOutcome::Blocked
    );
    let mut exit = FrameBuilder::new(nr::EXIT_GROUP, 1);
    exit.arg(0, 0);
    assert_eq!(
        kernel.submit(two, Slot::Sync, exit.build()),
        SysOutcome::Exited
    );
    kernel.tick();
    assert_eq!(
        kernel
            .completions()
            .map(|reply| reply.ret)
            .collect::<Vec<_>>(),
        [0]
    );
    assert_eq!(
        value(&mut kernel, one, id, 0),
        0,
        "the waiter took what came back"
    );
}

fn shmctl(kernel: &mut Kernel, task: TaskId, id: i64, command: i64) -> (i64, Vec<u8>) {
    let mut frame = FrameBuilder::new(nr::SHMCTL, 1);
    frame
        .arg(0, id)
        .arg(1, command)
        .input(2, &[])
        .arg(3, 0)
        .output(4, 112);
    call(kernel, task, &frame)
}

/// The attachments `IPC_STAT` counts.
fn attached(kernel: &mut Kernel, task: TaskId, id: i64) -> i64 {
    let (ret, ds) = shmctl(kernel, task, id, IPC_STAT);
    assert_eq!(ret, 0);
    i64::from_le_bytes(ds[88..96].try_into().expect("eight bytes"))
}

#[test]
fn a_segment_is_a_file_of_its_size_that_those_attached_share() {
    let (mut kernel, _, one, two, _) = boot();
    let id = raw(&mut kernel, one, nr::SHMGET, &[5, 100, IPC_CREAT | 0o666]);
    assert!(id >= 0);
    assert_eq!(
        raw(&mut kernel, one, nr::SHMGET, &[6, 0, IPC_CREAT | 0o666]),
        errno(Errno::EINVAL),
        "a new segment has a size"
    );
    assert_eq!(raw(&mut kernel, two, nr::SHMGET, &[5, 0, 0]), id);
    assert_eq!(
        raw(&mut kernel, two, nr::SHMGET, &[5, 200, 0]),
        errno(Errno::EINVAL),
        "larger than the segment"
    );
    let (_, ds) = shmctl(&mut kernel, one, id, IPC_STAT);
    assert_eq!(
        u64::from_le_bytes(ds[48..56].try_into().expect("eight bytes")),
        100
    );

    // Both attach: each gets a descriptor of the one file.
    let writer = raw(&mut kernel, one, nr::SHMAT, &[id, 0]);
    let reader = raw(&mut kernel, two, nr::SHMAT, &[id, 0o10000]);
    assert!(writer >= 0 && reader >= 0);
    assert_eq!(attached(&mut kernel, one, id), 2);
    let mut write = FrameBuilder::new(nr::PWRITE64, 1);
    write.arg(0, writer).input(1, b"shared").arg(2, 6).arg(3, 0);
    assert_eq!(call(&mut kernel, one, &write).0, 6);
    let mut read = FrameBuilder::new(nr::PREAD64, 1);
    read.arg(0, reader).output(1, 6).arg(2, 6).arg(3, 0);
    assert_eq!(call(&mut kernel, two, &read), (6, b"shared".to_vec()));
    let mut write = FrameBuilder::new(nr::PWRITE64, 1);
    write.arg(0, reader).input(1, b"x").arg(2, 1).arg(3, 0);
    assert_eq!(
        call(&mut kernel, two, &write).0,
        errno(Errno::EBADF),
        "SHM_RDONLY"
    );
}

#[test]
fn a_removed_segment_lasts_until_its_last_attachment_ends() {
    let (mut kernel, _, user, _, one) = boot();
    let id = raw(&mut kernel, one, nr::SHMGET, &[5, 4096, IPC_CREAT | 0o600]);
    assert_eq!(
        raw(&mut kernel, user, nr::SHMAT, &[id, 0]),
        errno(Errno::EACCES)
    );
    assert_eq!(
        shmctl(&mut kernel, user, id, IPC_RMID).0,
        errno(Errno::EPERM)
    );
    assert!(raw(&mut kernel, one, nr::SHMAT, &[id, 0]) >= 0);
    assert_eq!(shmctl(&mut kernel, one, id, IPC_RMID).0, 0);
    // Its key is free again, and the one attached still has it.
    assert_eq!(
        raw(&mut kernel, one, nr::SHMGET, &[5, 0, 0]),
        errno(Errno::ENOENT)
    );
    assert_eq!(attached(&mut kernel, one, id), 1);
    assert_eq!(raw(&mut kernel, one, nr::SHMDT, &[id]), 0);
    assert_eq!(
        shmctl(&mut kernel, one, id, IPC_STAT).0,
        errno(Errno::EINVAL)
    );
    assert_eq!(
        raw(&mut kernel, one, nr::SHMDT, &[id]),
        errno(Errno::EINVAL)
    );
}

#[test]
fn a_process_that_ends_lets_go_of_what_it_attached() {
    let (mut kernel, _, one, two, _) = boot();
    let id = raw(&mut kernel, one, nr::SHMGET, &[0, 4096, 0o666]);
    assert!(raw(&mut kernel, two, nr::SHMAT, &[id, 0]) >= 0);
    assert!(raw(&mut kernel, two, nr::SHMAT, &[id, 0]) >= 0);
    assert_eq!(attached(&mut kernel, one, id), 2);
    assert_eq!(shmctl(&mut kernel, one, id, IPC_RMID).0, 0);
    let mut exit = FrameBuilder::new(nr::EXIT_GROUP, 1);
    exit.arg(0, 0);
    assert_eq!(
        kernel.submit(two, Slot::Sync, exit.build()),
        SysOutcome::Exited
    );
    assert_eq!(
        shmctl(&mut kernel, one, id, IPC_STAT).0,
        errno(Errno::EINVAL)
    );
}

#[test]
fn memfd_create_makes_an_unnamed_file_that_is_read_and_written() {
    let (mut kernel, _, one, _, _) = boot();
    let mut create = FrameBuilder::new(nr::MEMFD_CREATE, 1);
    create.input(0, b"name\0").arg(1, 1);
    let fd = call(&mut kernel, one, &create).0;
    assert!(fd >= 0, "{fd}");
    assert_eq!(raw(&mut kernel, one, nr::FTRUNCATE, &[fd, 4096]), 0);
    let mut write = FrameBuilder::new(nr::PWRITE64, 1);
    write.arg(0, fd).input(1, b"memory").arg(2, 6).arg(3, 4090);
    assert_eq!(call(&mut kernel, one, &write).0, 6);
    let mut read = FrameBuilder::new(nr::PREAD64, 1);
    read.arg(0, fd).output(1, 6).arg(2, 6).arg(3, 4090);
    assert_eq!(call(&mut kernel, one, &read), (6, b"memory".to_vec()));
    // FD_CLOEXEC is set by MFD_CLOEXEC.
    assert_eq!(raw(&mut kernel, one, nr::FCNTL, &[fd, 1]), 1);
    let mut bad = FrameBuilder::new(nr::MEMFD_CREATE, 1);
    bad.input(0, b"name\0").arg(1, 4);
    assert_eq!(
        call(&mut kernel, one, &bad).0,
        errno(Errno::EINVAL),
        "MFD_HUGETLB"
    );
}

#[test]
fn a_memfd_made_for_it_is_sealed_against_shrinking_growing_and_writing() {
    const F_ADD_SEALS: i64 = 1033;
    const F_GET_SEALS: i64 = 1034;
    const SEAL: i64 = 1;
    const SHRINK: i64 = 2;
    const GROW: i64 = 4;
    const WRITE: i64 = 8;
    const EXEC: i64 = 32;
    let (mut kernel, _, one, _, _) = boot();
    let make = |kernel: &mut Kernel, flags: i64| {
        let mut create = FrameBuilder::new(nr::MEMFD_CREATE, 1);
        create.input(0, b"name\0").arg(1, flags);
        let fd = call(kernel, one, &create).0;
        assert!(fd >= 0, "{fd}");
        fd
    };
    let pwrite = |kernel: &mut Kernel, fd: i64, at: i64| {
        let mut write = FrameBuilder::new(nr::PWRITE64, 1);
        write.arg(0, fd).input(1, b"ab").arg(2, 2).arg(3, at);
        call(kernel, one, &write).0
    };
    let denied = errno(Errno::EPERM);

    // Not made to be sealed: it has the seal that stops seals, and takes no other.
    let plain = make(&mut kernel, 0);
    assert_eq!(
        raw(&mut kernel, one, nr::FCNTL, &[plain, F_GET_SEALS]),
        SEAL
    );
    assert_eq!(
        raw(&mut kernel, one, nr::FCNTL, &[plain, F_ADD_SEALS, WRITE]),
        denied
    );

    let fd = make(&mut kernel, 2);
    assert_eq!(raw(&mut kernel, one, nr::FCNTL, &[fd, F_GET_SEALS]), 0);
    assert_eq!(raw(&mut kernel, one, nr::FTRUNCATE, &[fd, 100]), 0);
    assert_eq!(
        raw(&mut kernel, one, nr::FCNTL, &[fd, F_ADD_SEALS, 0x1000]),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        raw(&mut kernel, one, nr::FCNTL, &[fd, F_ADD_SEALS, SHRINK]),
        0
    );
    assert_eq!(raw(&mut kernel, one, nr::FTRUNCATE, &[fd, 50]), denied);
    assert_eq!(raw(&mut kernel, one, nr::FTRUNCATE, &[fd, 200]), 0);
    assert_eq!(
        raw(&mut kernel, one, nr::FCNTL, &[fd, F_ADD_SEALS, GROW]),
        0
    );
    assert_eq!(raw(&mut kernel, one, nr::FTRUNCATE, &[fd, 300]), denied);
    assert_eq!(pwrite(&mut kernel, fd, 199), denied, "past the end");
    assert_eq!(pwrite(&mut kernel, fd, 10), 2, "inside what it has");
    assert_eq!(
        raw(&mut kernel, one, nr::FCNTL, &[fd, F_ADD_SEALS, WRITE]),
        0
    );
    assert_eq!(pwrite(&mut kernel, fd, 10), denied);
    assert_eq!(
        raw(&mut kernel, one, nr::FCNTL, &[fd, F_GET_SEALS]),
        SHRINK | GROW | WRITE
    );
    let mut read = FrameBuilder::new(nr::PREAD64, 1);
    read.arg(0, fd).output(1, 2).arg(2, 2).arg(3, 10);
    assert_eq!(call(&mut kernel, one, &read), (2, b"ab".to_vec()));
    // The seal of seals ends it.
    assert_eq!(
        raw(&mut kernel, one, nr::FCNTL, &[fd, F_ADD_SEALS, SEAL]),
        0
    );
    assert_eq!(
        raw(&mut kernel, one, nr::FCNTL, &[fd, F_ADD_SEALS, SEAL]),
        denied
    );

    // Made without execute bits, it keeps them off.
    let noexec = make(&mut kernel, 8);
    assert_eq!(
        raw(&mut kernel, one, nr::FCNTL, &[noexec, F_GET_SEALS]),
        EXEC
    );
    assert_eq!(raw(&mut kernel, one, nr::FCHMOD, &[noexec, 0o777]), denied);
    assert_eq!(raw(&mut kernel, one, nr::FCHMOD, &[noexec, 0o600]), 0);

    // Another file in memory is as a memfd that was made for no seals.
    let (file, _) = call(
        &mut kernel,
        one,
        &common::openat(
            "/tmp/plain",
            system_core::abi::open::O_CREAT | system_core::abi::open::O_RDWR,
            0o644,
        ),
    );
    assert!(file >= 0);
    assert_eq!(
        raw(&mut kernel, one, nr::FCNTL, &[file, F_GET_SEALS]),
        1,
        "F_SEAL_SEAL"
    );
}

/// `msgctl`, `shmctl` (`stat` at 4) or `semctl` (`out` at 5) with a command that writes.
fn info(kernel: &mut Kernel, task: TaskId, number: u32, id: i64, command: i64) -> (i64, Vec<u8>) {
    let mut frame = FrameBuilder::new(number, 1);
    if number == nr::SEMCTL {
        frame
            .arg(0, id)
            .arg(1, 0)
            .arg(2, command)
            .input(3, &[])
            .arg(4, 0)
            .output(5, 512);
    } else {
        let size = if number == nr::MSGCTL { 120 } else { 112 };
        frame
            .arg(0, id)
            .arg(1, command)
            .input(2, &[])
            .arg(3, 0)
            .output(4, size);
    }
    call(kernel, task, &frame)
}

#[test]
fn the_info_commands_tell_the_limits_and_what_is_in_use_as_ipcs_asks() {
    const IPC_INFO: i64 = 3;
    const MSG_STAT: i64 = 11;
    const MSG_INFO: i64 = 12;
    const MSG_STAT_ANY: i64 = 13;
    const SEM_STAT: i64 = 18;
    const SEM_INFO: i64 = 19;
    const SHM_STAT: i64 = 13;
    const SHM_INFO: i64 = 14;
    let (mut kernel, _, one, two, _) = boot();
    let kernel = &mut kernel;
    let int = |bytes: &[u8], field: usize| {
        i32::from_le_bytes(bytes[field * 4..field * 4 + 4].try_into().expect("four"))
    };
    let long = |bytes: &[u8], field: usize| {
        u64::from_le_bytes(bytes[field * 8..field * 8 + 8].try_into().expect("eight"))
    };

    // Nothing made: the limits, and index 0 as the highest.
    let (highest, limits) = info(kernel, one, nr::MSGCTL, 0, IPC_INFO);
    assert_eq!(highest, 0);
    assert_eq!(
        (int(&limits, 2), int(&limits, 3), int(&limits, 4)),
        (8192, 16384, 32000),
        "msgmax, msgmnb, msgmni"
    );

    // A queue no one reads, with a message; a set; a segment.
    let queue = raw(kernel, one, nr::MSGGET, &[7, IPC_CREAT | 0o200]);
    assert_eq!(
        done(kernel.submit(one, Slot::Sync, send(queue, 1, b"hello", 0))).ret,
        0
    );
    let set = raw(kernel, one, nr::SEMGET, &[8, 3, IPC_CREAT | 0o644]);
    let segment = raw(kernel, one, nr::SHMGET, &[9, 5000, IPC_CREAT | 0o644]);
    assert!(queue >= 0 && set > queue && segment > set);

    let (highest, used) = info(kernel, two, nr::MSGCTL, 0, MSG_INFO);
    assert_eq!(highest, queue);
    assert_eq!((int(&used, 0), int(&used, 1), int(&used, 6)), (1, 1, 5));
    let (highest, used) = info(kernel, two, nr::SEMCTL, 0, SEM_INFO);
    assert_eq!(highest, set);
    assert_eq!(
        (int(&used, 7), int(&used, 9)),
        (1, 3),
        "sets and semaphores"
    );
    let (_, limits) = info(kernel, two, nr::SEMCTL, 0, IPC_INFO);
    assert_eq!(
        (int(&limits, 1), int(&limits, 4), int(&limits, 5)),
        (32000, 256, 500)
    );
    let (highest, used) = info(kernel, two, nr::SHMCTL, 0, SHM_INFO);
    assert_eq!(highest, segment);
    assert_eq!((int(&used, 0), long(&used, 1), long(&used, 2)), (1, 2, 2));
    let (_, limits) = info(kernel, two, nr::SHMCTL, 0, IPC_INFO);
    assert_eq!(
        (long(&limits, 1), long(&limits, 2)),
        (1, 4096),
        "shmmin, shmmni"
    );

    // By index, which returns the id: with the permission IPC_STAT asks, or with none.
    assert_eq!(
        info(kernel, two, nr::MSGCTL, queue, MSG_STAT).0,
        errno(Errno::EACCES)
    );
    let (id, stat) = info(kernel, two, nr::MSGCTL, queue, MSG_STAT_ANY);
    assert_eq!(
        (id, int(&stat, 0), long(&stat, 9)),
        (queue, 7, 5),
        "key, bytes"
    );
    assert_eq!(info(kernel, two, nr::SEMCTL, set, SEM_STAT).0, set);
    assert_eq!(info(kernel, two, nr::SHMCTL, segment, SHM_STAT).0, segment);
    assert_eq!(
        info(kernel, two, nr::SHMCTL, segment + 1, SHM_STAT).0,
        errno(Errno::EINVAL)
    );
}
