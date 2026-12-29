//! File handles: `name_to_handle_at` names an inode, and `open_by_handle_at` opens it for one
//! with `CAP_DAC_READ_SEARCH`.

#![cfg(feature = "kernel")]

mod common;

use common::{Session, call, cstr, errno, len, openat};
use system_core::abi::{Errno, FrameBuilder, at, nr, open};
use system_core::{Kernel, Pid, ProcessImage, TaskId};

/// What the kernel fills: the mount id, the type, and twelve bytes of handle.
const RECORD: usize = 20;

fn handle_at(
    kernel: &mut Kernel,
    task: TaskId,
    dirfd: i64,
    path: &str,
    flags: u32,
) -> Result<Vec<u8>, i64> {
    let mut frame = FrameBuilder::new(nr::NAME_TO_HANDLE_AT, 1);
    frame
        .arg(0, dirfd)
        .input(1, &cstr(path))
        .output(2, RECORD)
        .arg(3, len(RECORD))
        .arg(4, i64::from(flags));
    let (ret, out) = call(kernel, task, &frame);
    if ret < 0 { Err(ret) } else { Ok(out) }
}

fn handle_of(session: &mut Session, path: &str, flags: u32) -> Result<Vec<u8>, i64> {
    let task = session.task;
    handle_at(
        &mut session.kernel,
        task,
        i64::from(at::AT_FDCWD),
        path,
        flags,
    )
}

fn open_by(kernel: &mut Kernel, task: TaskId, mount_fd: i64, handle: &[u8], flags: u32) -> i64 {
    let mut frame = FrameBuilder::new(nr::OPEN_BY_HANDLE_AT, 1);
    frame
        .arg(0, mount_fd)
        .input(1, handle)
        .arg(2, len(handle.len()))
        .arg(3, i64::from(flags));
    call(kernel, task, &frame).0
}

/// `linkat` or `renameat2` of two paths, with no flags.
fn two_paths(session: &mut Session, number: u32, from: &str, to: &str) {
    let mut frame = FrameBuilder::new(number, 1);
    frame
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(from))
        .arg(2, i64::from(at::AT_FDCWD))
        .input(3, &cstr(to))
        .arg(4, 0);
    assert_eq!(session.ret(&frame), 0, "{from} to {to}");
}

fn unlink(session: &mut Session, path: &str) {
    let mut frame = FrameBuilder::new(nr::UNLINKAT, 1);
    frame
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(path))
        .arg(2, 0);
    assert_eq!(session.ret(&frame), 0, "{path}");
}

#[test]
fn a_file_has_one_handle_under_every_name() {
    let mut session = Session::new();
    session.write_file("/tmp/one", b"the first\n");
    session.write_file("/tmp/other", b"");
    two_paths(&mut session, nr::LINKAT, "/tmp/one", "/tmp/two");
    let mut symlink = FrameBuilder::new(nr::SYMLINKAT, 1);
    symlink
        .input(0, &cstr("one"))
        .arg(1, i64::from(at::AT_FDCWD))
        .input(2, &cstr("/tmp/link"));
    assert_eq!(session.ret(&symlink), 0);

    let one = handle_of(&mut session, "/tmp/one", 0).expect("a handle");
    assert_eq!(one.len(), RECORD);
    assert_eq!(handle_of(&mut session, "/tmp/two", 0), Ok(one.clone()));
    assert_ne!(handle_of(&mut session, "/tmp/other", 0), Ok(one.clone()));
    // A symbolic link has its own, and is followed only when asked.
    assert_ne!(handle_of(&mut session, "/tmp/link", 0), Ok(one.clone()));
    assert_eq!(
        handle_of(&mut session, "/tmp/link", at::AT_SYMLINK_FOLLOW),
        Ok(one.clone())
    );
    let fd = session.open("/tmp/one", open::O_RDONLY);
    let task = session.task;
    assert_eq!(
        handle_at(&mut session.kernel, task, fd, "", at::AT_EMPTY_PATH),
        Ok(one.clone())
    );
    assert_eq!(
        handle_at(&mut session.kernel, task, fd, "", 0),
        Err(errno(Errno::ENOENT))
    );
    two_paths(&mut session, nr::RENAMEAT2, "/tmp/one", "/tmp/moved");
    assert_eq!(handle_of(&mut session, "/tmp/moved", 0), Ok(one.clone()));

    // The mount id is the one statx has; files of two filesystems differ in it.
    let root = handle_of(&mut session, "/", 0).expect("a handle");
    assert_ne!(root[..4], one[..4]);
    assert_eq!(
        handle_of(&mut session, "/tmp/moved", 1 << 27),
        Err(errno(Errno::EINVAL))
    );
    for path in ["/proc/self/status", "/proc", "/sys"] {
        assert_eq!(
            handle_of(&mut session, path, 0),
            Err(errno(Errno::EOPNOTSUPP)),
            "{path}"
        );
    }
    assert_eq!(
        handle_of(&mut session, "/tmp/none", 0),
        Err(errno(Errno::ENOENT))
    );
}

#[test]
fn root_opens_by_a_handle_until_the_file_is_gone() {
    let mut session = Session::new();
    session.write_file("/tmp/one", b"the first\n");
    two_paths(&mut session, nr::LINKAT, "/tmp/one", "/tmp/two");
    let record = handle_of(&mut session, "/tmp/one", 0).expect("a handle");
    let handle = &record[4..];
    let user = session.task;
    let at_tmp = session.open("/tmp", open::O_RDONLY | open::O_DIRECTORY);
    assert_eq!(
        open_by(&mut session.kernel, user, at_tmp, handle, open::O_RDONLY),
        errno(Errno::EPERM)
    );

    let root = session
        .kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true)
        .expect("init exists");
    let (tmp, _) = call(
        &mut session.kernel,
        root,
        &openat("/tmp", open::O_RDONLY | open::O_DIRECTORY, 0),
    );
    assert!(tmp >= 0);
    let fd = open_by(&mut session.kernel, root, tmp, handle, open::O_RDONLY);
    assert!(fd >= 0, "{fd}");
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, fd).output(1, 32).arg(2, 32);
    let (count, text) = call(&mut session.kernel, root, &read);
    assert_eq!((count, &text[..10]), (10, &b"the first\n"[..]));

    // The handle is of the filesystem of the descriptor: of another, there is no such file or
    // another one.
    let (elsewhere, _) = call(
        &mut session.kernel,
        root,
        &openat("/proc", open::O_RDONLY | open::O_DIRECTORY, 0),
    );
    assert_eq!(
        open_by(&mut session.kernel, root, elsewhere, handle, open::O_RDONLY),
        errno(Errno::ESTALE)
    );
    let mut other = handle.to_vec();
    other[0] ^= 1;
    assert_eq!(
        open_by(&mut session.kernel, root, tmp, &other, open::O_RDONLY),
        errno(Errno::ESTALE),
        "a handle of another type"
    );
    assert_eq!(
        open_by(&mut session.kernel, root, tmp, &handle[..8], open::O_RDONLY),
        errno(Errno::ESTALE),
        "a handle of another length"
    );
    assert_eq!(
        open_by(&mut session.kernel, root, tmp, &handle[..4], open::O_RDONLY),
        errno(Errno::EINVAL),
        "no handle at all"
    );
    assert_eq!(
        open_by(&mut session.kernel, root, 99, handle, open::O_RDONLY),
        errno(Errno::EBADF)
    );

    // A name less, the file is there. With none it is there while it is open, and then gone.
    unlink(&mut session, "/tmp/one");
    let again = open_by(&mut session.kernel, root, tmp, handle, open::O_RDONLY);
    assert!(again >= 0);
    unlink(&mut session, "/tmp/two");
    let mut close = FrameBuilder::new(nr::CLOSE, 1);
    assert!(open_by(&mut session.kernel, root, tmp, handle, open::O_PATH) >= 0);
    for open in [fd, again, again + 1] {
        close.arg(0, open);
        call(&mut session.kernel, root, &close);
    }
    assert_eq!(
        open_by(&mut session.kernel, root, tmp, handle, open::O_RDONLY),
        errno(Errno::ESTALE)
    );
}
