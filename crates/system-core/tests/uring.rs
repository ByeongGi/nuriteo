//! io_uring: entries a host submits as frames, and the completions it takes back.

#![cfg(feature = "kernel")]

mod common;

use common::{call, errno, len};
use system_core::abi::{Errno, FrameBuilder, Timespec, nr};
use system_core::host::{TestClock, TestHost};
use system_core::wait::{Reply, Slot, SysOutcome};
use system_core::{Kernel, TaskId};

const RINGS: i64 = 0x10_0000;
const ENTRIES: i64 = 0x20_0000;
/// What a host says a ring of 8 and 16 entries at `RINGS` is.
const TOKEN: i64 = RINGS | 3 | 4 << 5;
const MILLI: i64 = 1_000_000;
/// In what `io_uring_enter` returns.
const WAITING: i64 = 1 << 32;
const RUNNING: i64 = 1 << 33;
/// The kinds of work an entry asks for.
const CALL: u32 = 0;
const TIMEOUT: u32 = 1;
const POLL: u32 = 2;
const DONE: u32 = 3;
const CANCEL: u32 = 4;
const LINK: u32 = 1;
const QUIET: u32 = 2;

/// What a take wrote: the operations still running, the completions left, and each
/// completion as its `user_data`, its result and the output of its frame.
type Taken = (u32, u32, Vec<(u64, i32, Vec<u8>)>);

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

fn setup(kernel: &mut Kernel, task: TaskId) -> i64 {
    let fd = raw(kernel, task, nr::IO_URING_SETUP, &[8, 16, RINGS, ENTRIES]);
    assert!(fd >= 0, "io_uring_setup: {fd}");
    fd
}

/// One entry as a host gives it: `argument` is the result of a `DONE` and the target of a
/// `CANCEL`, and `note` comes back with the completion.
fn entry(user_data: u64, work: u32, argument: u64, flags: u32, frame: &[u8]) -> Vec<u8> {
    Given {
        user_data,
        work,
        argument,
        flags,
        frame: frame.to_vec(),
        ..Given::default()
    }
    .bytes()
}

/// An entry with everything a host can say of it.
#[derive(Default)]
struct Given {
    user_data: u64,
    work: u32,
    argument: u64,
    flags: u32,
    /// The registered file and the place for the one it makes, each plus one.
    file: u32,
    slot: u32,
    group: u32,
    length_at: u32,
    opcode: u8,
    sqe_flags: u8,
    patches: Vec<[u32; 4]>,
    frame: Vec<u8>,
}

impl Given {
    fn bytes(&self) -> Vec<u8> {
        let note = self.user_data.to_le_bytes();
        let patches: Vec<u8> = self
            .patches
            .iter()
            .flatten()
            .flat_map(|word| word.to_le_bytes())
            .collect();
        let word = |length: usize| u32::try_from(length).expect("small").to_le_bytes();
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&word(64 + patches.len() + note.len() + self.frame.len()));
        bytes.extend_from_slice(&self.user_data.to_le_bytes());
        bytes.extend_from_slice(&self.work.to_le_bytes());
        bytes.extend_from_slice(&self.argument.to_le_bytes());
        bytes.extend_from_slice(&self.flags.to_le_bytes());
        bytes.extend_from_slice(&word(note.len()));
        bytes.extend_from_slice(&word(self.patches.len()));
        for field in [self.file, self.slot, self.group, self.length_at] {
            bytes.extend_from_slice(&field.to_le_bytes());
        }
        bytes.extend_from_slice(&[self.opcode, self.sqe_flags]);
        bytes.resize(64, 0);
        bytes.extend_from_slice(&patches);
        bytes.extend_from_slice(&note);
        bytes.extend_from_slice(&self.frame);
        bytes
    }
}

fn enter(kernel: &mut Kernel, task: TaskId, fd: i64, entries: &[Vec<u8>]) -> i64 {
    let given = entries.concat();
    let mut frame = FrameBuilder::new(nr::IO_URING_ENTER, 1);
    frame
        .arg(0, fd)
        .arg(1, TOKEN)
        .input(2, &given)
        .arg(3, len(given.len()));
    call(kernel, task, &frame).0
}

fn take_frame(fd: i64, wanted: i64, timeout: Option<i64>) -> FrameBuilder {
    let mut frame = FrameBuilder::new(nr::NURITEO_URING_TAKE, 1);
    frame
        .arg(0, fd)
        .arg(1, TOKEN)
        .arg(2, wanted | 16 << 32)
        .output(3, 4096)
        .arg(4, 4096);
    if let Some(nanos) = timeout {
        let mut span = vec![0; Timespec::SIZE];
        Timespec {
            tv_sec: 0,
            tv_nsec: nanos,
        }
        .encode(&mut span);
        frame.input(5, &span);
    }
    frame
}

fn taken(out: &[u8]) -> Taken {
    let (running, left, found) = flagged(out);
    let plain = |(user_data, res, _, out)| (user_data, res, out);
    (running, left, found.into_iter().map(plain).collect())
}

/// A completion with its flags, the address of its buffer and its output.
type One = (u64, i32, (u32, u64), Vec<u8>);

/// What [`Taken`] has, with that of each completion.
type Flagged = (u32, u32, Vec<One>);

fn flagged(out: &[u8]) -> Flagged {
    let half = |at: usize| u32::from_le_bytes(out[at..at + 4].try_into().expect("four"));
    let whole = |at: usize| u64::from_le_bytes(out[at..at + 8].try_into().expect("eight"));
    let mut found = Vec::new();
    let mut at = 16;
    while at < out.len() {
        let length = half(at) as usize;
        let user_data = whole(at + 4);
        let note = half(at + 28) as usize;
        if note > 0 {
            assert_eq!(out[at + 32..at + 32 + note], user_data.to_le_bytes());
        }
        found.push((
            user_data,
            half(at + 12).cast_signed(),
            (half(at + 16), whole(at + 20)),
            out[at + 32 + note..at + length].to_vec(),
        ));
        at += length;
    }
    (half(0), half(4), found)
}

fn take(kernel: &mut Kernel, task: TaskId, fd: i64) -> Taken {
    let (written, out) = call(kernel, task, &take_frame(fd, 0, None));
    assert!(written >= 16, "take: {written}");
    taken(&out[..usize::try_from(written).expect("positive")])
}

fn of_reply(reply: &Reply) -> Taken {
    taken(&reply.output()[..usize::try_from(reply.ret).expect("positive")])
}

fn pipe(kernel: &mut Kernel, task: TaskId) -> (i64, i64) {
    let mut frame = FrameBuilder::new(nr::PIPE2, 1);
    frame.output(0, 8);
    let (ret, out) = call(kernel, task, &frame);
    assert_eq!(ret, 0);
    let end = |at: usize| {
        i64::from(i32::from_le_bytes(
            out[at..at + 4].try_into().expect("four"),
        ))
    };
    (end(0), end(4))
}

fn read(fd: i64, room: usize) -> Vec<u8> {
    let mut frame = FrameBuilder::new(nr::READ, 1);
    frame.arg(0, fd).output(1, room).arg(2, len(room));
    frame.build()
}

fn write(fd: i64, data: &[u8]) -> Vec<u8> {
    let mut frame = FrameBuilder::new(nr::WRITE, 1);
    frame.arg(0, fd).input(1, data).arg(2, len(data.len()));
    frame.build()
}

fn sleep(nanos: i64) -> Vec<u8> {
    const CLOCK_MONOTONIC: i64 = 1;
    let mut span = vec![0; Timespec::SIZE];
    Timespec {
        tv_sec: 0,
        tv_nsec: nanos,
    }
    .encode(&mut span);
    let mut frame = FrameBuilder::new(nr::CLOCK_NANOSLEEP, 1);
    frame.arg(0, CLOCK_MONOTONIC).arg(1, 0).input(2, &span);
    frame.build()
}

#[test]
fn entries_are_calls_that_complete_at_once_or_when_what_they_wait_for_comes() {
    let (mut kernel, _clock, task) = boot();
    let fd = setup(&mut kernel, task);
    let (reader, writer) = pipe(&mut kernel, task);
    let bad = [8, 16, RINGS + 4096, ENTRIES];
    let other = raw(&mut kernel, task, nr::IO_URING_SETUP, &bad);
    assert_eq!(
        raw(
            &mut kernel,
            task,
            nr::IO_URING_SETUP,
            &[6, 16, RINGS, ENTRIES]
        ),
        errno(Errno::EINVAL),
        "a power of two"
    );

    // A write has nothing to wait for; the read of an empty pipe does.
    let done = enter(
        &mut kernel,
        task,
        fd,
        &[entry(1, CALL, 0, 0, &write(writer, b"hello"))],
    );
    assert_eq!(done, 1 | WAITING);
    assert_eq!(take(&mut kernel, task, fd), (0, 0, vec![(1, 5, vec![])]));
    let both = [
        entry(2, CALL, 0, 0, &read(reader, 16)),
        entry(3, CALL, 0, 0, &read(reader, 16)),
    ];
    assert_eq!(enter(&mut kernel, task, fd, &both), 2 | WAITING | RUNNING);
    let (running, left, found) = take(&mut kernel, task, fd);
    assert_eq!((running, left), (1, 0));
    assert_eq!(found.len(), 1);
    assert_eq!(
        (found[0].0, found[0].1, &found[0].2[..5]),
        (2, 5, &b"hello"[..])
    );

    // A take waits for as many as it is asked for, and what arrives wakes it.
    assert_eq!(
        kernel.submit(task, Slot::Sync, take_frame(fd, 1, None).build()),
        SysOutcome::Blocked
    );
    let thread = kernel.create_thread(task).expect("a thread");
    let mut direct = FrameBuilder::new(nr::WRITE, 1);
    direct.arg(0, writer).input(1, b"more").arg(2, 4);
    assert_eq!(call(&mut kernel, thread, &direct).0, 4);
    let replies: Vec<Reply> = kernel.completions().collect();
    assert_eq!(replies.len(), 1);
    let (running, left, found) = of_reply(&replies[0]);
    assert_eq!((running, left), (0, 0));
    assert_eq!(
        (found[0].0, found[0].1, &found[0].2[..4]),
        (3, 4, &b"more"[..])
    );

    // An entry that reads or writes at an offset does so on a pipe too, which has none.
    let mut at = FrameBuilder::new(nr::PWRITE64, 1);
    at.arg(0, writer).input(1, b"piped").arg(2, 5).arg(3, 0);
    let mut from = FrameBuilder::new(nr::PREAD64, 1);
    from.arg(0, reader).output(1, 16).arg(2, 16).arg(3, 0);
    let both = [
        entry(20, CALL, 0, 0, &at.build()),
        entry(21, CALL, 0, 0, &from.build()),
    ];
    assert_eq!(enter(&mut kernel, task, fd, &both), 2 | WAITING);
    let (_, _, found) = take(&mut kernel, task, fd);
    assert_eq!((found[0].0, found[0].1), (20, 5));
    assert_eq!(
        (found[1].0, found[1].1, &found[1].2[..5]),
        (21, 5, &b"piped"[..])
    );

    // A failure is the result of its entry, not of the call that submitted it.
    let closed = entry(4, CALL, 0, 0, &read(999, 16));
    assert_eq!(enter(&mut kernel, task, fd, &[closed]), 1 | WAITING);
    let (_, _, found) = take(&mut kernel, task, fd);
    assert_eq!(
        found,
        [(
            4,
            i32::try_from(errno(Errno::EBADF)).expect("small"),
            vec![]
        )]
    );

    // The address a host has for the rings is checked: a descriptor it took for another
    // ring's is found out.
    assert_eq!(enter(&mut kernel, task, other, &[]), errno(Errno::ESTALE));
    assert_eq!(
        enter(&mut kernel, task, reader, &[]),
        errno(Errno::EOPNOTSUPP)
    );
    assert_eq!(
        enter(&mut kernel, task, fd, &[vec![1, 2, 3]]),
        errno(Errno::EINVAL)
    );
}

#[test]
fn a_timeout_fires_as_etime_and_a_cancel_ends_what_waits() {
    let (mut kernel, clock, task) = boot();
    let fd = setup(&mut kernel, task);
    let (reader, _writer) = pipe(&mut kernel, task);
    let etime = -62;
    let ecanceled = -125;

    let timed = entry(7, TIMEOUT, 0, 0, &sleep(20 * MILLI));
    assert_eq!(enter(&mut kernel, task, fd, &[timed]), 1 | RUNNING);
    assert_eq!(
        kernel.submit(task, Slot::Sync, take_frame(fd, 1, None).build()),
        SysOutcome::Blocked
    );
    clock.advance(10 * MILLI);
    kernel.tick();
    assert_eq!(kernel.completions().count(), 0);
    clock.advance(11 * MILLI);
    kernel.tick();
    let replies: Vec<Reply> = kernel.completions().collect();
    assert_eq!(of_reply(&replies[0]), (0, 0, vec![(7, etime, vec![])]));

    // A take with a time of its own returns with nothing when it is up.
    let waits = entry(8, CALL, 0, 0, &read(reader, 16));
    assert_eq!(enter(&mut kernel, task, fd, &[waits]), 1 | RUNNING);
    assert_eq!(
        kernel.submit(task, Slot::Sync, take_frame(fd, 1, Some(5 * MILLI)).build()),
        SysOutcome::Blocked
    );
    clock.advance(6 * MILLI);
    kernel.tick();
    let replies: Vec<Reply> = kernel.completions().collect();
    assert_eq!(of_reply(&replies[0]), (1, 0, vec![]));

    // Cancelled by the `user_data` it was submitted with; a cancel of nothing says so.
    let cancels = [entry(9, CANCEL, 8, 0, &[]), entry(10, CANCEL, 8, 0, &[])];
    assert_eq!(enter(&mut kernel, task, fd, &cancels), 2 | WAITING);
    let enoent = i32::try_from(errno(Errno::ENOENT)).expect("small");
    assert_eq!(
        take(&mut kernel, task, fd),
        (
            0,
            0,
            vec![(9, 0, vec![]), (10, enoent, vec![]), (8, ecanceled, vec![])]
        )
    );

    // A poll's result is the events it found.
    const POLLIN: u8 = 1;
    let mut pollfd = Vec::new();
    pollfd.extend_from_slice(&i32::try_from(reader).expect("small").to_le_bytes());
    pollfd.extend_from_slice(&[POLLIN, 0, 0, 0]);
    let mut poll = FrameBuilder::new(nr::PPOLL, 1);
    poll.inout(0, &pollfd).arg(1, 1);
    let polled = entry(11, POLL, 0, 0, &poll.build());
    assert_eq!(enter(&mut kernel, task, fd, &[polled]), 1 | RUNNING);
    let mut direct = FrameBuilder::new(nr::WRITE, 1);
    direct.arg(0, _writer).input(1, b"x").arg(2, 1);
    assert_eq!(call(&mut kernel, task, &direct).0, 1);
    assert_eq!(take(&mut kernel, task, fd), (0, 0, vec![(11, 1, vec![])]));
}

#[test]
fn a_linked_entry_starts_after_the_one_before_it_and_falls_with_it() {
    let (mut kernel, _clock, task) = boot();
    let fd = setup(&mut kernel, task);
    let (reader, writer) = pipe(&mut kernel, task);
    let ecanceled = -125;

    // The write is held until the read before it is done, which waits for the first write.
    let chain = [
        entry(1, CALL, 0, LINK, &read(reader, 4)),
        entry(2, CALL, 0, LINK, &write(writer, b"second")),
        entry(3, DONE, 0, 0, &[]),
        entry(4, DONE, 7, 0, &[]),
    ];
    assert_eq!(enter(&mut kernel, task, fd, &chain), 4 | WAITING | RUNNING);
    assert_eq!(take(&mut kernel, task, fd), (1, 0, vec![(4, 7, vec![])]));
    let mut direct = FrameBuilder::new(nr::WRITE, 1);
    direct.arg(0, writer).input(1, b"go").arg(2, 2);
    assert_eq!(call(&mut kernel, task, &direct).0, 2);
    let (running, _, found) = take(&mut kernel, task, fd);
    assert_eq!(running, 0);
    let results: Vec<(u64, i32)> = found.iter().map(|done| (done.0, done.1)).collect();
    assert_eq!(results, [(1, 2), (2, 6), (3, 0)]);

    // One that fails takes what is linked after it down, and no further.
    let chain = [
        entry(5, CALL, 0, LINK, &read(999, 4)),
        entry(6, DONE, 0, LINK, &[]),
        entry(7, DONE, 0, 0, &[]),
        entry(8, DONE, 0, 0, &[]),
    ];
    assert_eq!(enter(&mut kernel, task, fd, &chain), 4 | WAITING);
    let (_, _, found) = take(&mut kernel, task, fd);
    let results: Vec<(u64, i32)> = found.iter().map(|done| (done.0, done.1)).collect();
    let ebadf = i32::try_from(errno(Errno::EBADF)).expect("small");
    assert_eq!(
        results,
        [(5, ebadf), (6, ecanceled), (7, ecanceled), (8, 0)]
    );

    // A quiet entry has no completion when it succeeds.
    let quiet = [
        entry(9, DONE, 0, QUIET, &[]),
        entry(10, DONE, u64::from((-5i32).cast_unsigned()), QUIET, &[]),
    ];
    assert_eq!(enter(&mut kernel, task, fd, &quiet), 2 | WAITING);
    assert_eq!(take(&mut kernel, task, fd), (0, 0, vec![(10, -5, vec![])]));
}

#[test]
fn a_ring_counts_on_an_eventfd_is_polled_and_gives_up_what_it_runs_when_closed() {
    const REGISTER_EVENTFD: i64 = 4;
    const UNREGISTER_EVENTFD: i64 = 5;
    let (mut kernel, _clock, task) = boot();
    let fd = setup(&mut kernel, task);
    let (reader, writer) = pipe(&mut kernel, task);
    let eventfd = raw(&mut kernel, task, nr::EVENTFD2, &[0, 0]);
    let register = [fd, REGISTER_EVENTFD, eventfd];
    assert_eq!(raw(&mut kernel, task, nr::IO_URING_REGISTER, &register), 0);
    assert_eq!(
        raw(&mut kernel, task, nr::IO_URING_REGISTER, &register),
        errno(Errno::EBUSY)
    );
    assert_eq!(
        raw(&mut kernel, task, nr::IO_URING_REGISTER, &[fd, 0x100, 0]),
        RINGS
    );
    assert_eq!(
        raw(&mut kernel, task, nr::IO_URING_REGISTER, &[fd, 0x101, 0]),
        ENTRIES
    );
    assert_eq!(
        raw(&mut kernel, task, nr::IO_URING_REGISTER, &[fd, 0x102, 0]),
        8 | 16 << 32
    );
    assert_eq!(
        raw(&mut kernel, task, nr::IO_URING_REGISTER, &[fd, 99, 0]),
        errno(Errno::EINVAL)
    );

    let two = [entry(1, DONE, 0, 0, &[]), entry(2, DONE, 0, 0, &[])];
    assert_eq!(enter(&mut kernel, task, fd, &two), 2 | WAITING);
    let mut count = FrameBuilder::new(nr::READ, 1);
    count.arg(0, eventfd).output(1, 8).arg(2, 8);
    assert_eq!(call(&mut kernel, task, &count).1, 2u64.to_le_bytes());
    let unregister = [fd, UNREGISTER_EVENTFD, 0];
    assert_eq!(
        raw(&mut kernel, task, nr::IO_URING_REGISTER, &unregister),
        0
    );

    // Readable while the kernel holds completions for it.
    let polled = |kernel: &mut Kernel| {
        let mut pollfd = Vec::new();
        pollfd.extend_from_slice(&i32::try_from(fd).expect("small").to_le_bytes());
        pollfd.extend_from_slice(&[1, 0, 0, 0]);
        let mut zero = vec![0; Timespec::SIZE];
        Timespec::default().encode(&mut zero);
        let mut poll = FrameBuilder::new(nr::PPOLL, 1);
        poll.inout(0, &pollfd).arg(1, 1).input(2, &zero);
        call(kernel, task, &poll).0
    };
    assert_eq!(polled(&mut kernel), 1);
    assert_eq!(take(&mut kernel, task, fd).2.len(), 2);
    assert_eq!(polled(&mut kernel), 0);

    // Closed with a read still waiting: the read is given up, and the pipe is as it was.
    let waits = entry(3, CALL, 0, 0, &read(reader, 16));
    assert_eq!(enter(&mut kernel, task, fd, &[waits]), 1 | RUNNING);
    assert_eq!(raw(&mut kernel, task, nr::CLOSE, &[fd]), 0);
    let mut direct = FrameBuilder::new(nr::WRITE, 1);
    direct.arg(0, writer).input(1, b"kept").arg(2, 4);
    assert_eq!(call(&mut kernel, task, &direct).0, 4);
    let mut frame = FrameBuilder::new(nr::READ, 1);
    frame.arg(0, reader).output(1, 16).arg(2, 16);
    let (got, out) = call(&mut kernel, task, &frame);
    assert_eq!((got, &out[..4]), (4, &b"kept"[..]));

    // And one whose process ends takes its operations with it.
    let fd = setup(&mut kernel, task);
    let waits = entry(4, CALL, 0, 0, &read(reader, 16));
    assert_eq!(enter(&mut kernel, task, fd, &[waits]), 1 | RUNNING);
    let mut exit = FrameBuilder::new(nr::EXIT_GROUP, 1);
    exit.arg(0, 0);
    let _ = kernel.submit(task, Slot::Sync, exit.build());
    assert_eq!(kernel.completions().count(), 0);
}

/// The ring's token as of now: it changes when buffers are registered.
fn token(kernel: &mut Kernel, task: TaskId, fd: i64) -> i64 {
    let setup = raw(kernel, task, nr::IO_URING_REGISTER, &[fd, 0x103, 0]);
    TOKEN | (setup >> 32) << 32
}

fn enter_as(kernel: &mut Kernel, task: TaskId, fd: i64, entries: &[Vec<u8>]) -> i64 {
    let token = token(kernel, task, fd);
    let given = entries.concat();
    let mut frame = FrameBuilder::new(nr::IO_URING_ENTER, 1);
    frame
        .arg(0, fd)
        .arg(1, token)
        .input(2, &given)
        .arg(3, len(given.len()));
    call(kernel, task, &frame).0
}

/// The completions there are, each with its flags, the address of its buffer and its output.
fn all(kernel: &mut Kernel, task: TaskId, fd: i64) -> Vec<One> {
    let token = token(kernel, task, fd);
    let mut frame = take_frame(fd, 0, None);
    frame.arg(1, token);
    let (written, out) = call(kernel, task, &frame);
    assert!(written >= 16, "take: {written}");
    flagged(&out[..usize::try_from(written).expect("positive")]).2
}

/// Each completion as its `user_data` and its result.
fn results(kernel: &mut Kernel, task: TaskId, fd: i64) -> Vec<(u64, i32)> {
    let found = all(kernel, task, fd);
    found.iter().map(|done| (done.0, done.1)).collect()
}

fn register(
    kernel: &mut Kernel,
    task: TaskId,
    fd: i64,
    opcode: i64,
    value: i64,
    given: &[u8],
) -> i64 {
    let mut frame = FrameBuilder::new(nr::IO_URING_REGISTER, 1);
    frame
        .arg(0, fd)
        .arg(1, opcode)
        .arg(2, value)
        .input(3, given)
        .arg(4, len(given.len()));
    call(kernel, task, &frame).0
}

fn write_now(kernel: &mut Kernel, task: TaskId, fd: i64, data: &[u8]) {
    let mut frame = FrameBuilder::new(nr::WRITE, 1);
    frame.arg(0, fd).input(1, data).arg(2, len(data.len()));
    assert_eq!(call(kernel, task, &frame).0, len(data.len()));
}

fn poll_of(fd: i64) -> Vec<u8> {
    let mut pollfd = i32::try_from(fd).expect("small").to_le_bytes().to_vec();
    pollfd.extend_from_slice(&[1, 0, 0, 0]);
    let mut poll = FrameBuilder::new(nr::PPOLL, 1);
    poll.inout(0, &pollfd).arg(1, 1);
    poll.build()
}

/// Registered files as a host gives them: the descriptor and the tag of each.
fn files(given: &[(i64, u64)]) -> Vec<u8> {
    let mut bytes = Vec::new();
    for (fd, tag) in given {
        bytes.extend_from_slice(&i32::try_from(*fd).expect("small").to_le_bytes());
        bytes.extend_from_slice(&[0; 4]);
        bytes.extend_from_slice(&tag.to_le_bytes());
    }
    bytes
}

const MULTI: u32 = 16;
const SELECT: u32 = 32;
const DRAIN: u32 = 8;
/// The ring holds the file the frame names while the entry runs.
const FILE: u32 = 64;
/// What a host names registered files from in a frame.
const REGISTERED_FILE: i64 = 0x4000_0000;
const LINK_TIMEOUT: u32 = 7;
const MORE: u32 = 2;
const ECANCELED: i32 = -125;

#[test]
fn registered_files_are_held_and_let_go_with_their_tags() {
    const REGISTER_FILES: i64 = 2;
    const UNREGISTER_FILES: i64 = 3;
    const UPDATE: i64 = 6;
    const INSTALL: i64 = 0x113;
    let (mut kernel, _clock, task) = boot();
    let fd = setup(&mut kernel, task);
    let (reader, writer) = pipe(&mut kernel, task);
    let given = files(&[(reader, 0), (writer, 77), (-1, 0)]);
    let registered = register(&mut kernel, task, fd, REGISTER_FILES, 0, &given);
    assert_eq!(registered, 0);
    assert_eq!(
        register(&mut kernel, task, fd, REGISTER_FILES, 0, &given),
        errno(Errno::EBUSY)
    );
    // No descriptor is left, and the pipe is open by the ring.
    assert_eq!(raw(&mut kernel, task, nr::CLOSE, &[reader]), 0);
    assert_eq!(raw(&mut kernel, task, nr::CLOSE, &[writer]), 0);
    let fixed = |user_data, file, frame: Vec<u8>| {
        Given {
            user_data,
            file,
            flags: FILE,
            frame,
            ..Given::default()
        }
        .bytes()
    };
    let at = |place: i64| REGISTERED_FILE + place;
    let three = [
        fixed(1, 2, write(at(1), b"held")),
        fixed(2, 1, read(at(0), 16)),
        fixed(3, 3, read(at(2), 16)),
    ];
    assert_eq!(enter(&mut kernel, task, fd, &three), 3 | WAITING);
    let ebadf = i32::try_from(errno(Errno::EBADF)).expect("small");
    assert_eq!(results(&mut kernel, task, fd), [(1, 4), (2, 4), (3, ebadf)]);

    let back = register(&mut kernel, task, fd, INSTALL, 0, &[]);
    assert!(back >= 0, "installed: {back}");
    // One that is taken away says so by its tag, and the last writer is gone with it.
    let gone = files(&[(-1, 0)]);
    assert_eq!(register(&mut kernel, task, fd, UPDATE, 1, &gone), 1);
    assert_eq!(results(&mut kernel, task, fd), [(77, 0)]);
    let (ended, _) = call(&mut kernel, task, &{
        let mut frame = FrameBuilder::new(nr::READ, 1);
        frame.arg(0, back).output(1, 4).arg(2, 4);
        frame
    });
    assert_eq!(ended, 0);
    let all_gone = register(&mut kernel, task, fd, UNREGISTER_FILES, 0, &[]);
    assert_eq!(all_gone, 0);
    assert_eq!(
        register(&mut kernel, task, fd, UNREGISTER_FILES, 0, &[]),
        errno(Errno::ENXIO)
    );
}

#[test]
fn a_linked_timeout_ends_what_it_is_linked_to_or_is_not_needed() {
    let (mut kernel, clock, task) = boot();
    let fd = setup(&mut kernel, task);
    let (reader, writer) = pipe(&mut kernel, task);
    let etime = -62;
    let chain = [
        entry(1, CALL, 0, LINK, &read(reader, 4)),
        entry(2, LINK_TIMEOUT, 0, 0, &sleep(20 * MILLI)),
    ];
    assert_eq!(enter(&mut kernel, task, fd, &chain), 2 | RUNNING);
    clock.advance(21 * MILLI);
    kernel.tick();
    let mut found = results(&mut kernel, task, fd);
    found.sort_unstable();
    assert_eq!(found, [(1, ECANCELED), (2, etime)]);

    assert_eq!(enter(&mut kernel, task, fd, &chain), 2 | RUNNING);
    write_now(&mut kernel, task, writer, b"now");
    let mut found = results(&mut kernel, task, fd);
    found.sort_unstable();
    assert_eq!(found, [(1, 3), (2, ECANCELED)]);
    assert_eq!(take(&mut kernel, task, fd).0, 0, "nothing runs on");
}

#[test]
fn a_multishot_goes_on_with_a_buffer_for_each_until_there_is_none() {
    const FEED: i64 = 0x110;
    const GROUP: u32 = 7;
    const BUFFER: u32 = 1;
    let (mut kernel, _clock, task) = boot();
    let fd = setup(&mut kernel, task);
    let (reader, writer) = pipe(&mut kernel, task);
    let buffer = |addr: u64, id: u32| {
        let mut bytes = addr.to_le_bytes().to_vec();
        bytes.extend_from_slice(&4u32.to_le_bytes());
        bytes.extend_from_slice(&id.to_le_bytes());
        bytes
    };
    let two = [buffer(0x1000, 40), buffer(0x2000, 41)].concat();
    let fed = register(&mut kernel, task, fd, FEED, i64::from(GROUP), &two);
    assert_eq!(fed, 0);

    let frame = read(reader, 16);
    // The length is the third argument, which a buffer limits.
    let length_at = frame
        .windows(8)
        .position(|eight| eight == 16u64.to_le_bytes())
        .expect("the length");
    let multi = Given {
        user_data: 5,
        flags: MULTI | SELECT,
        group: GROUP,
        length_at: u32::try_from(length_at).expect("small"),
        frame,
        ..Given::default()
    };
    assert_eq!(
        enter_as(&mut kernel, task, fd, &[multi.bytes()]),
        1 | RUNNING
    );
    write_now(&mut kernel, task, writer, b"one");
    let found = all(&mut kernel, task, fd);
    assert_eq!(found.len(), 1);
    assert_eq!((found[0].0, found[0].1), (5, 3));
    assert_eq!(found[0].2, (BUFFER | MORE | 40 << 16, 0x1000));
    assert_eq!(&found[0].3[..3], b"one");
    // Four bytes fit the next, and for the fifth there is no buffer.
    write_now(&mut kernel, task, writer, b"fives");
    let found = all(&mut kernel, task, fd);
    assert_eq!(found.len(), 2);
    assert_eq!(
        (found[0].1, found[0].2),
        (4, (BUFFER | MORE | 41 << 16, 0x2000))
    );
    let enobufs = i32::try_from(errno(Errno::ENOBUFS)).expect("small");
    assert_eq!((found[1].1, found[1].2.0), (enobufs, 0));
    assert_eq!(take_running(&mut kernel, task, fd), 0);
}

fn take_running(kernel: &mut Kernel, task: TaskId, fd: i64) -> u32 {
    let token = token(kernel, task, fd);
    let mut frame = take_frame(fd, 0, None);
    frame.arg(1, token);
    let (_, out) = call(kernel, task, &frame);
    u32::from_le_bytes(out[..4].try_into().expect("four"))
}

#[test]
fn a_poll_goes_on_until_it_is_cancelled() {
    let (mut kernel, _clock, task) = boot();
    let fd = setup(&mut kernel, task);
    let (reader, writer) = pipe(&mut kernel, task);
    let poll = entry(1, POLL, 0, MULTI | FILE, &poll_of(reader));
    assert_eq!(enter(&mut kernel, task, fd, &[poll]), 1 | RUNNING);
    for _ in 0..3 {
        write_now(&mut kernel, task, writer, b"x");
        let found = all(&mut kernel, task, fd);
        assert_eq!(found.len(), 1);
        assert_eq!((found[0].0, found[0].1, found[0].2.0), (1, 1, MORE));
    }
    let cancel = entry(2, CANCEL, 1, 0, &[]);
    assert_eq!(enter(&mut kernel, task, fd, &[cancel]), 1 | WAITING);
    assert_eq!(results(&mut kernel, task, fd), [(2, 0), (1, ECANCELED)]);
}

#[test]
fn a_drained_entry_waits_for_all_before_it_and_holds_those_after_it() {
    let (mut kernel, _clock, task) = boot();
    let fd = setup(&mut kernel, task);
    let (reader, writer) = pipe(&mut kernel, task);
    let given = [
        entry(1, CALL, 0, 0, &read(reader, 4)),
        entry(2, DONE, 0, DRAIN, &[]),
        entry(3, DONE, 0, 0, &[]),
    ];
    assert_eq!(enter(&mut kernel, task, fd, &given), 3 | RUNNING);
    write_now(&mut kernel, task, writer, b"go");
    assert_eq!(results(&mut kernel, task, fd), [(1, 2), (2, 0), (3, 0)]);
}

#[test]
fn a_message_is_a_completion_on_another_ring() {
    const MESSAGE: i64 = 0x114;
    let (mut kernel, _clock, task) = boot();
    let fd = setup(&mut kernel, task);
    let other = setup(&mut kernel, task);
    let mut given = [0; 40];
    given[16..20].copy_from_slice(&1234u32.to_le_bytes());
    given[24..32].copy_from_slice(&99u64.to_le_bytes());
    given[32..36].copy_from_slice(&i32::try_from(other).expect("small").to_le_bytes());
    assert_eq!(register(&mut kernel, task, fd, MESSAGE, 0, &given), 0);
    assert_eq!(results(&mut kernel, task, other), [(99, 1234)]);
    assert_eq!(results(&mut kernel, task, fd), []);
    given[32..36].copy_from_slice(&999u32.to_le_bytes());
    let none = register(&mut kernel, task, fd, MESSAGE, 0, &given);
    assert_eq!(none, errno(Errno::EBADF));
}

#[test]
fn what_a_thread_submitted_goes_on_when_it_exits() {
    let (mut kernel, _clock, task) = boot();
    let fd = setup(&mut kernel, task);
    let (reader, writer) = pipe(&mut kernel, task);
    let thread = kernel.create_thread(task).expect("a thread");
    let waits = entry(1, CALL, 0, 0, &read(reader, 4));
    assert_eq!(enter(&mut kernel, thread, fd, &[waits]), 1 | RUNNING);
    let mut exit = FrameBuilder::new(nr::EXIT, 1);
    exit.arg(0, 0);
    let _ = kernel.submit(thread, Slot::Sync, exit.build());
    write_now(&mut kernel, task, writer, b"late");
    assert_eq!(results(&mut kernel, task, fd), [(1, 4)]);
}

#[test]
fn a_ring_is_not_read_and_a_long_chain_ends() {
    let (mut kernel, _clock, task) = boot();
    let fd = setup(&mut kernel, task);
    let mut frame = FrameBuilder::new(nr::READ, 1);
    frame.arg(0, fd).output(1, 8).arg(2, 8);
    assert_eq!(call(&mut kernel, task, &frame).0, errno(Errno::EINVAL));
    let chain: Vec<Vec<u8>> = (0..4096).map(|at| entry(at, DONE, 0, LINK, &[])).collect();
    assert_eq!(enter(&mut kernel, task, fd, &chain), 4096 | WAITING);
}
