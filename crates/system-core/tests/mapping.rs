//! What the kernel does about files that programs have mapped.

#![cfg(feature = "kernel")]

mod common;

use common::{boot_first, call, cstr, errno, len, openat};
use system_core::abi::{Errno, FrameBuilder, at, nr, open};
use system_core::wait::{Slot, SysOutcome};
use system_core::{Kernel, Pid, TaskId};

const PAGE: i64 = 4096;
const PRIVATE: i64 = 1;
const READ_ONLY: i64 = 2;
const WRITABLE: i64 = 3;
/// Where the program of these tests maps things.
const AT: i64 = 0x10_0000;

fn raw(kernel: &mut Kernel, task: TaskId, number: u32, args: &[i64]) -> i64 {
    let mut frame = FrameBuilder::new(number, 1);
    for (index, arg) in args.iter().enumerate() {
        frame.arg(index, *arg);
    }
    call(kernel, task, &frame).0
}

fn open(kernel: &mut Kernel, task: TaskId, path: &str, flags: u32) -> i64 {
    call(kernel, task, &openat(path, flags, 0o755)).0
}

/// The descriptor of a new file of `size` bytes.
fn file(kernel: &mut Kernel, task: TaskId, path: &str, size: i64) -> i64 {
    let fd = open(kernel, task, path, open::O_RDWR | open::O_CREAT);
    assert!(fd >= 0, "{fd}");
    assert_eq!(raw(kernel, task, nr::FTRUNCATE, &[fd, size]), 0);
    fd
}

fn memfd(kernel: &mut Kernel, task: TaskId, flags: i64) -> i64 {
    let mut create = FrameBuilder::new(nr::MEMFD_CREATE, 1);
    create.input(0, b"name\0").arg(1, flags);
    call(kernel, task, &create).0
}

fn mapped(kernel: &mut Kernel, task: TaskId, fd: i64, pages: i64, kind: i64) -> i64 {
    raw(
        kernel,
        task,
        nr::NURITEO_MAPPED,
        &[fd, AT, pages * PAGE, 0, kind, 0],
    )
}

fn unmapped(kernel: &mut Kernel, task: TaskId, from: i64, pages: i64) {
    let args = [-1, AT + from * PAGE, pages * PAGE, 0, 0, 0];
    assert_eq!(raw(kernel, task, nr::NURITEO_MAPPED, &args), 0);
}

fn fork(kernel: &mut Kernel, task: TaskId) -> TaskId {
    let pid = raw(kernel, task, nr::NURITEO_FORK, &[0, 0, 17]);
    TaskId::main(Pid::from_raw(u32::try_from(pid).expect("a pid")))
}

/// Whether the runner is told of files that were cut, and the cuts.
fn cuts(kernel: &mut Kernel, task: TaskId) -> (bool, Vec<[i64; 3]>) {
    let mut take = FrameBuilder::new(nr::NURITEO_SIGTAKE, 1);
    take.output(0, 160);
    let (ret, out) = call(kernel, task, &take);
    assert_eq!(ret, 0, "no signal");
    let told = out[0] == 2;
    let mut ask = FrameBuilder::new(nr::NURITEO_MAP_CUTS, 1);
    ask.output(0, 24 * 8).arg(1, 24 * 8);
    let (ret, out) = call(kernel, task, &ask);
    let word = |bytes: &[u8]| i64::from_le_bytes(bytes.try_into().expect("eight"));
    let records = out[..usize::try_from(ret).expect("a count")].chunks_exact(24);
    let records = records
        .map(|one| [&one[..8], &one[8..16], &one[16..]].map(word))
        .collect();
    (told, records)
}

#[test]
fn a_file_is_read_and_written_through_its_mapping_after_it_is_closed() {
    let (mut kernel, task) = boot_first();
    let fd = file(&mut kernel, task, "/tmp/a", PAGE + 10);
    assert_eq!(mapped(&mut kernel, task, fd, 3, WRITABLE), PAGE + 10);
    assert_eq!(raw(&mut kernel, task, nr::CLOSE, &[fd]), 0);
    let mut write = FrameBuilder::new(nr::NURITEO_MAP_WRITE, 1);
    write
        .arg(0, AT + PAGE)
        .input(1, b"0123456789abcdef")
        .arg(2, 16);
    assert_eq!(call(&mut kernel, task, &write).0, 10, "up to its end");
    let mut read = FrameBuilder::new(nr::NURITEO_MAP_READ, 1);
    read.arg(0, AT + PAGE + 4).output(1, 100).arg(2, 100);
    let (ret, out) = call(&mut kernel, task, &read);
    assert_eq!((ret, &out[..6]), (6, &b"456789"[..]));
    let mut path = FrameBuilder::new(nr::NURITEO_MAP_PATH, 1);
    path.arg(0, AT).output(1, 64).arg(2, 64);
    let (ret, out) = call(&mut kernel, task, &path);
    assert_eq!((ret, &out[..6]), (6, &b"/tmp/a"[..]));
    // A hole in the middle: both ends stay, and are still at their places in the file.
    unmapped(&mut kernel, task, 0, 1);
    assert_eq!(call(&mut kernel, task, &write).0, 10);
    unmapped(&mut kernel, task, 1, 2);
    assert_eq!(call(&mut kernel, task, &write).0, errno(Errno::EFAULT));
}

#[test]
fn what_cannot_be_written_is_not_mapped_to_be() {
    let (mut kernel, task) = boot_first();
    file(&mut kernel, task, "/tmp/a", PAGE);
    let fd = open(&mut kernel, task, "/tmp/a", open::O_RDONLY);
    assert_eq!(
        mapped(&mut kernel, task, fd, 1, WRITABLE),
        errno(Errno::EACCES)
    );
    assert_eq!(mapped(&mut kernel, task, fd, 1, READ_ONLY), PAGE);
    let mut write = FrameBuilder::new(nr::NURITEO_MAP_WRITE, 1);
    write.arg(0, AT).input(1, b"x").arg(2, 1);
    assert_eq!(call(&mut kernel, task, &write).0, errno(Errno::EACCES));
    let null = open(&mut kernel, task, "/dev/null", open::O_RDWR);
    assert_eq!(
        mapped(&mut kernel, task, null, 1, PRIVATE),
        errno(Errno::ENODEV)
    );
}

#[test]
fn everyone_who_maps_a_file_is_told_when_it_is_cut() {
    let (mut kernel, task) = boot_first();
    let fd = file(&mut kernel, task, "/tmp/a", 4 * PAGE);
    assert_eq!(mapped(&mut kernel, task, fd, 4, PRIVATE), 4 * PAGE);
    let child = fork(&mut kernel, task);
    assert_eq!(cuts(&mut kernel, task), (false, vec![]));
    assert_eq!(raw(&mut kernel, task, nr::FTRUNCATE, &[fd, PAGE + 100]), 0);
    // It is longer again before they look: what is past the least it was is gone all the same.
    assert_eq!(raw(&mut kernel, task, nr::FTRUNCATE, &[fd, 4 * PAGE]), 0);
    let lost = [AT + PAGE + 100, AT + 2 * PAGE, AT + 4 * PAGE];
    for who in [task, child] {
        assert_eq!(cuts(&mut kernel, who), (true, vec![lost]));
        assert_eq!(cuts(&mut kernel, who), (false, vec![]), "told once");
    }
    let again = open(&mut kernel, child, "/tmp/a", open::O_RDWR | open::O_TRUNC);
    assert!(again >= 0);
    assert_eq!(
        cuts(&mut kernel, task),
        (true, vec![[AT, AT, AT + 4 * PAGE]])
    );
}

#[test]
fn a_memfd_that_is_mapped_to_be_written_is_not_sealed_against_it() {
    const F_ADD_SEALS: i64 = 1033;
    const WRITE: i64 = 8;
    const FUTURE_WRITE: i64 = 16;
    let (mut kernel, task) = boot_first();
    let fd = memfd(&mut kernel, task, 2);
    assert_eq!(raw(&mut kernel, task, nr::FTRUNCATE, &[fd, PAGE]), 0);
    assert_eq!(mapped(&mut kernel, task, fd, 1, WRITABLE), PAGE);
    let child = fork(&mut kernel, task);
    let seal = |kernel: &mut Kernel, seals| raw(kernel, task, nr::FCNTL, &[fd, F_ADD_SEALS, seals]);
    assert_eq!(seal(&mut kernel, WRITE), errno(Errno::EBUSY));
    unmapped(&mut kernel, task, 0, 1);
    assert_eq!(
        seal(&mut kernel, WRITE),
        errno(Errno::EBUSY),
        "the child has it mapped"
    );
    unmapped(&mut kernel, child, 0, 1);
    assert_eq!(mapped(&mut kernel, task, fd, 1, READ_ONLY), PAGE);
    assert_eq!(seal(&mut kernel, FUTURE_WRITE), 0);
    assert_eq!(seal(&mut kernel, WRITE), 0);
    assert_eq!(
        mapped(&mut kernel, task, fd, 1, WRITABLE),
        errno(Errno::EPERM)
    );
}

fn exec(kernel: &mut Kernel, task: TaskId, path: &str) -> Option<i64> {
    let mut block = vec![0; 24];
    block.extend_from_slice(&1_u32.to_le_bytes());
    block.extend_from_slice(&[0; 12]);
    block.extend_from_slice(b"it\0");
    let mut frame = FrameBuilder::new(nr::NURITEO_EXEC, 1);
    frame
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(path))
        .input(2, &block)
        .arg(3, len(block.len()));
    match kernel.submit(task, Slot::Sync, frame.build()) {
        SysOutcome::Done(reply) => Some(reply.ret),
        _ => None,
    }
}

#[test]
fn a_program_is_not_written_while_it_runs_nor_run_while_it_is_written() {
    let (mut kernel, task) = boot_first();
    let busy = errno(Errno::ETXTBSY);
    let fd = open(&mut kernel, task, "/tmp/it", open::O_RDWR | open::O_CREAT);
    let mut write = FrameBuilder::new(nr::WRITE, 1);
    write.arg(0, fd).input(1, b"\0asm\x01\0\0\0").arg(2, 8);
    assert_eq!(call(&mut kernel, task, &write).0, 8);
    let child = fork(&mut kernel, task);
    assert_eq!(exec(&mut kernel, child, "/tmp/it"), Some(busy));
    // Both have the descriptor.
    assert_eq!(raw(&mut kernel, task, nr::CLOSE, &[fd]), 0);
    assert_eq!(exec(&mut kernel, child, "/tmp/it"), Some(busy));
    assert_eq!(raw(&mut kernel, child, nr::CLOSE, &[fd]), 0);
    assert_eq!(exec(&mut kernel, child, "/tmp/it"), None, "it runs");
    assert_eq!(open(&mut kernel, task, "/tmp/it", open::O_WRONLY), busy);
    assert_eq!(
        open(&mut kernel, task, "/tmp/it", open::O_RDONLY | open::O_TRUNC),
        busy
    );
    let mut truncate = FrameBuilder::new(nr::TRUNCATE, 1);
    truncate.input(0, &cstr("/tmp/it")).arg(1, 0);
    assert_eq!(call(&mut kernel, task, &truncate).0, busy);
    assert!(open(&mut kernel, task, "/tmp/it", open::O_RDONLY) >= 0);
    let mut frame = FrameBuilder::new(nr::EXIT_GROUP, 1);
    frame.arg(0, 0);
    let _ = kernel.submit(child, Slot::Sync, frame.build());
    assert!(open(&mut kernel, task, "/tmp/it", open::O_WRONLY) >= 0);
}

/// Whether the runner is told of files that were written to, and the parts.
fn fresh(kernel: &mut Kernel, task: TaskId) -> (bool, Vec<[i64; 3]>) {
    let mut take = FrameBuilder::new(nr::NURITEO_SIGTAKE, 1);
    take.output(0, 160);
    let (ret, out) = call(kernel, task, &take);
    assert_eq!(ret, 0, "no signal");
    let mut ask = FrameBuilder::new(nr::NURITEO_MAP_FRESH, 1);
    ask.output(0, 24 * 8).arg(1, 24 * 8);
    let (ret, parts) = call(kernel, task, &ask);
    let word = |bytes: &[u8]| i64::from_le_bytes(bytes.try_into().expect("eight"));
    let parts = parts[..usize::try_from(ret).expect("a count")].chunks_exact(24);
    let parts = parts.map(|one| [&one[..8], &one[8..16], &one[16..]].map(word));
    (out[0] == 16, parts.collect())
}

fn pwrite(kernel: &mut Kernel, task: TaskId, fd: i64, data: &[u8], offset: i64) {
    let mut write = FrameBuilder::new(nr::PWRITE64, 1);
    write
        .arg(0, fd)
        .input(1, data)
        .arg(2, len(data.len()))
        .arg(3, offset);
    assert_eq!(call(kernel, task, &write).0, len(data.len()));
}

#[test]
fn what_is_written_to_a_file_is_told_to_who_wrote_and_to_who_maps_it() {
    let (mut kernel, task) = boot_first();
    let fd = file(&mut kernel, task, "/tmp/a", 4 * PAGE);
    assert_eq!(mapped(&mut kernel, task, fd, 4, READ_ONLY), 4 * PAGE);
    let other = fork(&mut kernel, task);
    assert_eq!(fresh(&mut kernel, task), (false, vec![]));
    pwrite(&mut kernel, task, fd, b"one", 10);
    pwrite(&mut kernel, task, fd, b"two", PAGE + 20);
    // Who wrote has each part as it is, and only once.
    let own = vec![[AT + 10, AT + 13, 1], [AT + PAGE + 20, AT + PAGE + 23, 1]];
    assert_eq!(fresh(&mut kernel, task), (true, own));
    assert_eq!(fresh(&mut kernel, task), (false, vec![]));
    // Another process has all between them, to compare with what it has.
    let all = vec![[AT + 10, AT + PAGE + 23, 0]];
    assert_eq!(fresh(&mut kernel, other), (true, all));
    // What is not mapped, and what is mapped to be its own, is nobody's news.
    pwrite(&mut kernel, task, fd, b"past", 4 * PAGE);
    assert_eq!(fresh(&mut kernel, task), (false, vec![]));
    assert_eq!(mapped(&mut kernel, task, fd, 4, PRIVATE), 4 * PAGE);
    pwrite(&mut kernel, task, fd, b"one", 10);
    assert_eq!(fresh(&mut kernel, task), (false, vec![]));
    assert!(fresh(&mut kernel, other).0);
}

#[test]
fn what_a_thread_wrote_and_did_not_show_has_a_limit() {
    let (mut kernel, task) = boot_first();
    let fd = file(&mut kernel, task, "/tmp/a", PAGE);
    assert_eq!(mapped(&mut kernel, task, fd, 1, READ_ONLY), PAGE);
    for at in 0..3000 {
        pwrite(&mut kernel, task, fd, b"x", at);
    }
    let mut parts = Vec::new();
    loop {
        let (_, more) = fresh(&mut kernel, task);
        if more.is_empty() {
            break;
        }
        parts.extend(more);
    }
    assert_eq!(parts.len(), 1024 + 1);
    // The rest is there in one.
    assert_eq!(parts[1024], [AT + 1024, AT + 3000, 0]);
}

#[test]
fn a_thread_is_not_told_of_what_another_one_wrote() {
    let (mut kernel, task) = boot_first();
    let fd = file(&mut kernel, task, "/tmp/a", PAGE);
    assert_eq!(mapped(&mut kernel, task, fd, 1, READ_ONLY), PAGE);
    let thread = kernel.create_thread(task).expect("it is there");
    pwrite(&mut kernel, thread, fd, b"mine", 0);
    // If it were, the writer could go on before it was shown.
    assert_eq!(fresh(&mut kernel, task), (false, vec![]));
    // A child made meanwhile has no such thread: it shows it itself.
    let child = fork(&mut kernel, task);
    assert_eq!(fresh(&mut kernel, child), (true, vec![[AT, AT + 4, 0]]));
    assert_eq!(fresh(&mut kernel, thread), (true, vec![[AT, AT + 4, 1]]));
}
