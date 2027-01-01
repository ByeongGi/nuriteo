//! The driver as the kernel worker uses it: request buffer in, reply and completions out.

use kernel_wasm::driver::{Driver, MAX_FRAME_LENGTH, Outcome};
use system_core::abi::{Errno, FrameBuilder, SpawnBlock, at, nr, open};
use system_core::host::TestHost;

const SYNC: u32 = 0;
const PARK: u32 = 1;

fn submit(driver: &mut Driver, task: u32, slot: u32, frame: &[u8]) -> Outcome {
    driver
        .request_buffer(frame.len())
        .expect("frame fits")
        .copy_from_slice(frame);
    driver.submit(task, slot, frame.len())
}

fn done(driver: &mut Driver, task: u32, frame: &[u8]) -> (i64, Vec<u8>) {
    assert_eq!(submit(driver, task, SYNC, frame), Outcome::Done);
    let reply = driver.reply().expect("done leaves a reply");
    (reply.ret, reply.output.to_vec())
}

/// A driver with its first process, a child of init, as a host creates it for its shell.
fn boot() -> (Driver, u32) {
    let mut driver = Driver::new(TestHost::default());
    let first = driver.create_process(1, false).expect("init exists");
    (driver, first)
}

fn errno(errno: Errno) -> i64 {
    -i64::from(errno.as_raw())
}

fn pipe(driver: &mut Driver, task: u32) -> (i64, i64) {
    let (ret, out) = done(
        driver,
        task,
        &FrameBuilder::new(nr::PIPE2, task).output(0, 8).build(),
    );
    assert_eq!(ret, 0);
    let fd = |at: usize| i64::from(i32::from_le_bytes(out[at..at + 4].try_into().expect("4")));
    (fd(0), fd(4))
}

#[test]
fn a_finished_call_leaves_its_return_value_and_output() {
    let (mut driver, first) = boot();
    let (ret, _) = done(
        &mut driver,
        first,
        &FrameBuilder::new(nr::GETPID, first).build(),
    );
    assert_eq!(ret, i64::from(first));

    let path = b"/workspace\0";
    let (ret, out) = done(
        &mut driver,
        first,
        &FrameBuilder::new(nr::NEWFSTATAT, first)
            .arg(0, -100)
            .input(1, path)
            .output(2, 128)
            .arg(3, 0)
            .build(),
    );
    assert_eq!(ret, 0);
    let mode = u32::from_le_bytes(out[16..20].try_into().expect("4"));
    assert_eq!(mode & 0o170_000, 0o040_000, "/workspace is a directory");
}

#[test]
fn unknown_tasks_and_slots_finish_with_linux_errors() {
    let (mut driver, first) = boot();
    let frame = FrameBuilder::new(nr::GETPID, 9).build();
    assert_eq!(submit(&mut driver, 9, SYNC, &frame), Outcome::Done);
    assert_eq!(driver.reply().expect("reply").ret, errno(Errno::ESRCH));
    assert_eq!(submit(&mut driver, first, 7, &frame), Outcome::Done);
    assert_eq!(driver.reply().expect("reply").ret, errno(Errno::EINVAL));
    assert!(driver.request_buffer(MAX_FRAME_LENGTH + 1).is_none());
}

#[test]
fn a_parked_read_completes_when_another_task_writes() {
    let (mut driver, first) = boot();
    let reader = driver
        .create_thread(first)
        .expect("thread of the first process");
    let (read_end, write_end) = pipe(&mut driver, first);

    let read = FrameBuilder::new(nr::READ, reader)
        .arg(0, read_end)
        .output(1, 16)
        .arg(2, 16)
        .build();
    assert_eq!(submit(&mut driver, reader, PARK, &read), Outcome::Blocked);
    assert_eq!(driver.pending(), 0);

    let (written, _) = done(
        &mut driver,
        first,
        &FrameBuilder::new(nr::WRITE, first)
            .arg(0, write_end)
            .input(1, b"ping")
            .arg(2, 4)
            .build(),
    );
    assert_eq!(written, 4);
    assert_eq!(driver.pending(), 1, "the write woke the parked read");
    assert!(driver.next_completion());
    let reply = driver.reply().expect("completion");
    assert_eq!((reply.task, reply.slot, reply.ret), (reader, PARK, 4));
    assert_eq!(&reply.output[..4], b"ping");
    assert!(!driver.next_completion());
}

#[test]
fn cancelling_a_parked_call_drops_it_without_a_reply() {
    let mut driver = Driver::new(TestHost::default());
    let child = driver.create_process(1, false).expect("child of init");
    assert!(driver.create_process(4242, false).is_none());
    let (read_end, _write_end) = pipe(&mut driver, child);
    let read = FrameBuilder::new(nr::READ, child)
        .arg(0, read_end)
        .output(1, 4)
        .arg(2, 4)
        .build();
    assert_eq!(submit(&mut driver, child, SYNC, &read), Outcome::Blocked);
    assert!(driver.cancel(child, SYNC));
    assert!(!driver.cancel(child, SYNC), "cancel is idempotent");
    assert_eq!(driver.pending(), 0);
    assert_eq!(
        submit(&mut driver, child, SYNC, &read),
        Outcome::Blocked,
        "slot is free again"
    );
}

#[test]
fn unimplemented_calls_are_counted() {
    let (mut driver, first) = boot();
    let (ret, _) = done(
        &mut driver,
        first,
        &FrameBuilder::new(nr::EXECVE, first).build(),
    );
    assert_eq!(ret, errno(Errno::ENOSYS));
    done(
        &mut driver,
        first,
        &FrameBuilder::new(nr::EXECVE, first).build(),
    );
    let counts: Vec<(u32, u64)> = driver.enosys_counts().collect();
    assert_eq!(counts, vec![(nr::EXECVE, 2)]);
}

#[test]
fn a_call_can_park_and_finish_within_its_own_submit() {
    let (mut driver, first) = boot();
    let reader = driver
        .create_thread(first)
        .expect("thread of the first process");
    let (read_end, write_end) = pipe(&mut driver, first);
    let read = FrameBuilder::new(nr::READ, reader)
        .arg(0, read_end)
        .output(1, 1 << 17)
        .arg(2, 1 << 17)
        .build();
    assert_eq!(submit(&mut driver, reader, SYNC, &read), Outcome::Blocked);

    let bytes = vec![7; 65_536 + 1_277];
    let write = FrameBuilder::new(nr::WRITE, first)
        .arg(0, write_end)
        .input(1, &bytes)
        .arg(2, i64::try_from(bytes.len()).expect("fits"))
        .build();
    assert_eq!(
        submit(&mut driver, first, SYNC, &write),
        Outcome::Blocked,
        "the write filled the pipe and parked"
    );
    let mut finished = Vec::new();
    while driver.next_completion() {
        let reply = driver.reply().expect("completion");
        finished.push((reply.task, reply.ret));
    }
    assert_eq!(
        finished,
        vec![(reader, 65_536), (first, 66_813)],
        "the parked read drained the pipe, so the write finished before submit returned"
    );
}

#[test]
fn a_header_that_claims_more_than_was_submitted_never_reaches_older_bytes() {
    let (mut driver, first) = boot();
    let path = b"/workspace\0";
    let long = FrameBuilder::new(nr::NEWFSTATAT, first)
        .arg(0, -100)
        .input(1, path)
        .output(2, 4096)
        .arg(3, 0)
        .build();
    assert_eq!(done(&mut driver, first, &long).0, 0);

    let mut short = FrameBuilder::new(nr::NEWFSTATAT, first)
        .arg(0, -100)
        .input(1, path)
        .output(2, 128)
        .arg(3, 0)
        .build();
    let claimed = u32::try_from(long.len() - 80 - path.len()).expect("fits");
    short[76..80].copy_from_slice(&claimed.to_le_bytes());
    assert_eq!(
        done(&mut driver, first, &short).0,
        errno(Errno::EINVAL),
        "the kernel sees only the submitted bytes, not the longer buffer behind them"
    );

    let (ret, _) = done(
        &mut driver,
        first,
        &FrameBuilder::new(nr::GETPID, first).build(),
    );
    assert_eq!(ret, i64::from(first), "a short frame after a long one");
}

#[test]
fn a_spawned_child_submits_without_registering_and_a_lost_runner_is_reaped() {
    let (mut driver, first) = boot();
    let path = b"/tmp/tool.wasm\0";
    let (fd, _) = done(
        &mut driver,
        first,
        &FrameBuilder::new(nr::OPENAT, first)
            .arg(0, i64::from(at::AT_FDCWD))
            .input(1, path)
            .arg(2, i64::from(open::O_CREAT | open::O_WRONLY))
            .arg(3, 0o755)
            .build(),
    );
    let module = b"\0asm\x01\0\0\0";
    let write = FrameBuilder::new(nr::WRITE, first)
        .arg(0, fd)
        .input(1, module)
        .arg(2, 8)
        .build();
    assert_eq!(done(&mut driver, first, &write).0, 8);
    // A file that is open for writing is not run.
    let close = FrameBuilder::new(nr::CLOSE, first).arg(0, fd).build();
    assert_eq!(done(&mut driver, first, &close).0, 0);
    let block = SpawnBlock::new(&[b"tool"]).encode();
    let spawn = FrameBuilder::new(nr::NURITEO_SPAWN, first)
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, path)
        .input(2, &block)
        .arg(3, i64::try_from(block.len()).expect("small"))
        .build();
    let (pid, _) = done(&mut driver, first, &spawn);
    let child = u32::try_from(pid).expect("a pid");
    assert_eq!(driver.pid_of(child), Some(child));
    let getppid = FrameBuilder::new(nr::GETPPID, child).build();
    assert_eq!(
        done(&mut driver, child, &getppid).0,
        i64::from(first),
        "the child's channel reaches the kernel as soon as it exists"
    );

    driver.runner_lost(child);
    assert_eq!(driver.pid_of(child), None);
    let wait = FrameBuilder::new(nr::WAIT4, first)
        .arg(0, pid)
        .output(1, 4)
        .arg(2, 0)
        .build();
    let (reaped, status) = done(&mut driver, first, &wait);
    assert_eq!(
        (reaped, &status[..4]),
        (pid, &9_i32.to_le_bytes()[..]),
        "killed by SIGKILL"
    );
    assert_eq!(
        done(&mut driver, child, &getppid).0,
        errno(Errno::ESRCH),
        "a reaped task can no longer submit"
    );
}
