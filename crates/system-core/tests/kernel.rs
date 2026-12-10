//! Behavior of the public kernel entry points that the Linux differential cannot observe.

#![cfg(feature = "kernel")]

mod common;

use common::{call, errno, openat};
use system_core::abi::{Errno, FrameBuilder, Syscall, at, decode_request, nr, open};
use system_core::host::TestHost;
use system_core::wait::SysOutcome;
use system_core::{Kernel, ProcessImage, TaskId};

#[test]
fn decode_ignores_unknown_open_flags_and_rejects_create_directory() {
    let mut kernel = Kernel::new(TestHost::default());
    let unknown = openat("/tmp/x", open::O_CREAT | open::O_RDWR | 0x8000_0000, 0o644);
    let (fd, _) = call(&mut kernel, TaskId::INIT, &unknown);
    assert_eq!(fd, 0, "Linux openat clears unknown bits");
    let mut getfl = FrameBuilder::new(nr::FCNTL, 1);
    getfl.arg(0, fd).arg(1, 3);
    assert_eq!(
        call(&mut kernel, TaskId::INIT, &getfl).0,
        i64::from(open::O_RDWR | open::O_LARGEFILE),
        "unknown bits are not kept on the open file"
    );
    let mut frame = openat("/tmp/y", open::O_CREAT | open::O_DIRECTORY, 0o644).build();
    assert_eq!(decode_request(&mut frame).map(|_| ()), Err(Errno::EINVAL));
}

#[test]
fn decode_reports_bad_pointers_and_long_paths() {
    let mut unterminated = FrameBuilder::new(nr::OPENAT, 1);
    unterminated
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, b"/tmp/x")
        .arg(2, 0);
    let mut unterminated = unterminated.build();
    assert_eq!(
        decode_request(&mut unterminated).map(|_| ()),
        Err(Errno::EFAULT)
    );

    let mut outside = FrameBuilder::new(nr::READ, 1);
    outside.arg(0, 0).arg(1, 4096).arg(2, 8);
    assert_eq!(
        decode_request(&mut outside.build()).map(|_| ()),
        Err(Errno::EFAULT)
    );

    let long = "a".repeat(4096);
    assert_eq!(
        decode_request(&mut openat(&long, open::O_RDONLY, 0).build()).map(|_| ()),
        Err(Errno::ENAMETOOLONG)
    );
}

#[test]
fn decode_rejects_a_frame_with_another_abi_version() {
    let mut frame = FrameBuilder::new(nr::GETPID, 1).build();
    frame[4] = 1;
    assert_eq!(decode_request(&mut frame).map(|_| ()), Err(Errno::EINVAL));
}

#[test]
fn unimplemented_calls_return_enosys_and_are_counted() {
    let mut kernel = Kernel::new(TestHost::default());
    for _ in 0..3 {
        let (ret, _) = call(
            &mut kernel,
            TaskId::INIT,
            &FrameBuilder::new(nr::EPOLL_CREATE1, 1),
        );
        assert_eq!(ret, errno(Errno::ENOSYS));
    }
    assert_eq!(
        kernel.syscall(TaskId::INIT, Syscall::Unimplemented(9999)),
        SysOutcome::Done(errno(Errno::ENOSYS))
    );
    let counts: Vec<(u32, u64)> = kernel.enosys_counts().collect();
    assert_eq!(counts, vec![(nr::EPOLL_CREATE1, 3), (9999, 1)]);
}

#[test]
fn processes_have_separate_descriptor_tables_and_umasks() {
    let mut kernel = Kernel::new(TestHost::default());
    let child = kernel
        .create_process(TaskId::INIT, ProcessImage::default())
        .expect("init exists");
    let (fd, _) = call(
        &mut kernel,
        TaskId::INIT,
        &openat("/tmp/f", open::O_CREAT | open::O_WRONLY, 0o644),
    );
    assert_eq!(fd, 0);
    let mut close = FrameBuilder::new(nr::CLOSE, 1);
    close.arg(0, fd);
    assert_eq!(call(&mut kernel, child, &close).0, errno(Errno::EBADF));

    let mut umask = FrameBuilder::new(nr::UMASK, 1);
    umask.arg(0, 0o077);
    assert_eq!(call(&mut kernel, child, &umask).0, 0o022);
    assert_eq!(call(&mut kernel, TaskId::INIT, &umask).0, 0o022);
    assert_eq!(call(&mut kernel, child, &umask).0, 0o077);

    let (pid, _) = call(&mut kernel, child, &FrameBuilder::new(nr::GETPID, 1));
    assert_eq!(pid, i64::from(child.as_u32()));
    assert!(
        kernel
            .create_process(TaskId::INIT, ProcessImage::default())
            .is_some()
    );
}

#[test]
fn unlinked_file_stays_readable_until_the_last_descriptor_closes() {
    let mut kernel = Kernel::new(TestHost::default());
    let (fd, _) = call(
        &mut kernel,
        TaskId::INIT,
        &openat("/tmp/f", open::O_CREAT | open::O_RDWR, 0o644),
    );
    let mut write = FrameBuilder::new(nr::WRITE, 1);
    write.arg(0, fd).input(1, b"kept").arg(2, 4);
    assert_eq!(call(&mut kernel, TaskId::INIT, &write).0, 4);
    let mut unlink = FrameBuilder::new(nr::UNLINKAT, 1);
    unlink
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, b"/tmp/f\0")
        .arg(2, 0);
    assert_eq!(call(&mut kernel, TaskId::INIT, &unlink).0, 0);
    let mut pread = FrameBuilder::new(nr::PREAD64, 1);
    pread.arg(0, fd).output(1, 8).arg(2, 8).arg(3, 0);
    let (n, out) = call(&mut kernel, TaskId::INIT, &pread);
    assert_eq!((n, &out[..4]), (4, b"kept".as_slice()));
}
