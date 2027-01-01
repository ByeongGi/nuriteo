//! The flags of an inode: what `FS_IOC_SETFLAGS` and `file_setattr` set, and what an immutable
//! or an append-only file then refuses.

#![cfg(feature = "kernel")]

mod common;

use common::{Session, cstr, errno, len};
use system_core::abi::{Errno, FrameBuilder, at, ioctl, nr, open};
use system_core::{Pid, ProcessImage};

const IMMUTABLE: i32 = 0x10;
const APPEND: i32 = 0x20;
const NODUMP: i32 = 0x40;
const XFLAG_APPEND: u32 = 0x10;

/// A machine whose shell is root.
fn boot() -> Session {
    let mut session = Session::new();
    session.task = session
        .kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true)
        .expect("init exists");
    session
}

fn set_flags(session: &mut Session, path: &str, flags: i32) -> i64 {
    let fd = session.open(path, open::O_RDONLY);
    assert!(fd >= 0, "{path}: {fd}");
    let mut frame = FrameBuilder::new(nr::IOCTL, 1);
    frame
        .arg(0, fd)
        .arg(1, i64::from(ioctl::FS_IOC_SETFLAGS))
        .input(2, &flags.to_le_bytes());
    let ret = session.ret(&frame);
    session.close(fd);
    ret
}

fn flags(session: &mut Session, path: &str) -> i32 {
    let fd = session.open(path, open::O_RDONLY);
    let mut frame = FrameBuilder::new(nr::IOCTL, 1);
    frame
        .arg(0, fd)
        .arg(1, i64::from(ioctl::FS_IOC_GETFLAGS))
        .output(2, 4);
    let (ret, out) = session.run(&frame);
    assert_eq!(ret, 0);
    session.close(fd);
    i32::from_le_bytes(out[..4].try_into().expect("four"))
}

fn at_path(number: u32, path: &str) -> FrameBuilder {
    let mut frame = FrameBuilder::new(number, 1);
    frame.arg(0, i64::from(at::AT_FDCWD)).input(1, &cstr(path));
    frame
}

fn setattr(xflags: u64, projid: u32) -> FrameBuilder {
    let mut attr = [0; 24];
    attr[..8].copy_from_slice(&xflags.to_le_bytes());
    attr[16..20].copy_from_slice(&projid.to_le_bytes());
    let mut frame = at_path(nr::FILE_SETATTR, "/tmp/f");
    frame.input(2, &attr).arg(3, 24).arg(4, 0);
    frame
}

#[test]
fn an_immutable_file_is_not_changed_and_keeps_its_name() {
    let mut session = boot();
    session.write_file("/tmp/f", b"kept");
    let held = session.open("/tmp/f", open::O_WRONLY);
    assert_eq!(set_flags(&mut session, "/tmp/f", IMMUTABLE | NODUMP), 0);
    assert_eq!(flags(&mut session, "/tmp/f"), IMMUTABLE | NODUMP);

    let denied = errno(Errno::EPERM);
    assert_eq!(session.open("/tmp/f", open::O_WRONLY), denied);
    assert_eq!(
        session.open("/tmp/f", open::O_RDWR | open::O_APPEND),
        denied
    );
    let mut unlink = at_path(nr::UNLINKAT, "/tmp/f");
    assert_eq!(session.ret(unlink.arg(2, 0)), denied);
    let mut chmod = at_path(nr::FCHMODAT, "/tmp/f");
    assert_eq!(session.ret(chmod.arg(2, 0o600)), denied);
    let mut rename = at_path(nr::RENAMEAT2, "/tmp/f");
    rename
        .arg(2, i64::from(at::AT_FDCWD))
        .input(3, &cstr("/tmp/g"))
        .arg(4, 0);
    assert_eq!(session.ret(&rename), denied);
    let mut link = at_path(nr::LINKAT, "/tmp/f");
    link.arg(2, i64::from(at::AT_FDCWD))
        .input(3, &cstr("/tmp/g"))
        .arg(4, 0);
    assert_eq!(session.ret(&link), denied);
    let mut truncate = FrameBuilder::new(nr::FTRUNCATE, 1);
    truncate.arg(0, held).arg(1, 0);
    assert_eq!(session.ret(&truncate), denied);
    assert_eq!(session.read_file("/tmp/f"), Ok(b"kept".to_vec()));

    assert_eq!(set_flags(&mut session, "/tmp/f", 0), 0);
    assert_eq!(session.ret(at_path(nr::UNLINKAT, "/tmp/f").arg(2, 0)), 0);
}

#[test]
fn an_append_only_file_grows_and_an_append_only_directory_gains_names() {
    let mut session = boot();
    session.write_file("/tmp/f", b"one");
    assert_eq!(set_flags(&mut session, "/tmp/f", APPEND), 0);
    let denied = errno(Errno::EPERM);
    assert_eq!(session.open("/tmp/f", open::O_WRONLY), denied);
    let truncating = open::O_WRONLY | open::O_APPEND | open::O_TRUNC;
    assert_eq!(session.open("/tmp/f", truncating), denied);
    let fd = session.open("/tmp/f", open::O_WRONLY | open::O_APPEND);
    let mut write = FrameBuilder::new(nr::WRITE, 1);
    write.arg(0, fd).input(1, b" two").arg(2, 4);
    assert_eq!(session.ret(&write), 4);
    // The flag that makes it append cannot be put down.
    const F_SETFL: i64 = 4;
    let mut set = FrameBuilder::new(nr::FCNTL, 1);
    set.arg(0, fd).arg(1, F_SETFL).arg(2, 0);
    assert_eq!(session.ret(&set), denied);
    assert_eq!(session.read_file("/tmp/f"), Ok(b"one two".to_vec()));

    assert_eq!(session.ret(at_path(nr::MKDIRAT, "/tmp/d").arg(2, 0o755)), 0);
    assert_eq!(set_flags(&mut session, "/tmp/d", APPEND), 0);
    session.write_file("/tmp/d/new", b"");
    assert_eq!(
        session.ret(at_path(nr::UNLINKAT, "/tmp/d/new").arg(2, 0)),
        denied
    );
    assert_eq!(set_flags(&mut session, "/tmp/d", IMMUTABLE), 0);
    assert_eq!(
        session.open("/tmp/d/other", open::O_CREAT | open::O_WRONLY),
        denied
    );
}

#[test]
fn a_user_sets_what_forbids_nothing_on_a_file_of_theirs() {
    let mut session = Session::new();
    session.write_file("/tmp/f", b"");
    assert_eq!(set_flags(&mut session, "/tmp/f", NODUMP), 0);
    let denied = errno(Errno::EPERM);
    assert_eq!(set_flags(&mut session, "/tmp/f", IMMUTABLE), denied);
    // Compressing it is nothing this filesystem does.
    let not_here = errno(Errno::EOPNOTSUPP);
    assert_eq!(set_flags(&mut session, "/tmp/f", 4), not_here);
    assert_eq!(flags(&mut session, "/tmp/f"), NODUMP);
}

#[test]
fn file_setattr_sets_the_same_flags_and_refuses_what_there_is_not() {
    let mut session = boot();
    session.write_file("/tmp/f", b"");
    assert_eq!(session.ret(&setattr(u64::from(XFLAG_APPEND), 0)), 0);
    assert_eq!(flags(&mut session, "/tmp/f"), APPEND);
    let mut get = at_path(nr::FILE_GETATTR, "/tmp/f");
    get.output(2, 24).arg(3, 0);
    let (ret, out) = session.run(&get);
    assert_eq!(ret, 0);
    assert_eq!(out[..4], XFLAG_APPEND.to_le_bytes());
    assert_eq!(out[4..24], [0; 20]);

    let invalid = errno(Errno::EINVAL);
    assert_eq!(session.ret(&setattr(1 << 40, 0)), invalid);
    let not_here = errno(Errno::EOPNOTSUPP);
    assert_eq!(session.ret(&setattr(0, 7)), not_here);
    let mut proc = at_path(nr::FILE_GETATTR, "/proc/version");
    proc.output(2, 24).arg(3, 0);
    assert_eq!(session.ret(&proc), not_here);
}

#[test]
fn fchmodat2_takes_a_descriptor_and_does_not_change_a_link() {
    let mut session = Session::new();
    session.write_file("/tmp/f", b"");
    let mut link = FrameBuilder::new(nr::SYMLINKAT, 1);
    link.input(0, &cstr("f"))
        .arg(1, i64::from(at::AT_FDCWD))
        .input(2, &cstr("/tmp/l"));
    assert_eq!(session.ret(&link), 0);
    let (nofollow, empty) = (at::AT_SYMLINK_NOFOLLOW, at::AT_EMPTY_PATH);
    let mut chmod = at_path(nr::FCHMODAT2, "/tmp/l");
    chmod.arg(2, 0o600).arg(3, i64::from(nofollow));
    assert_eq!(session.ret(&chmod), errno(Errno::EOPNOTSUPP));
    assert_eq!(session.ret(chmod.arg(3, 0)), 0);
    let fd = session.open("/tmp/f", open::O_PATH);
    let mut chmod = FrameBuilder::new(nr::FCHMODAT2, 1);
    chmod
        .arg(0, fd)
        .input(1, &cstr(""))
        .arg(2, 0o640)
        .arg(3, i64::from(empty));
    assert_eq!(session.ret(&chmod), 0);
    chmod.arg(3, 1);
    assert_eq!(session.ret(&chmod), errno(Errno::EINVAL));
}

#[test]
fn cachestat_counts_the_pages_of_a_range() {
    let mut session = Session::new();
    session.write_file("/tmp/f", &[7; 3 * 4096 + 1]);
    let fd = session.open("/tmp/f", open::O_RDONLY);
    let mut pages = |off: i64, bytes: i64| {
        let mut frame = FrameBuilder::new(nr::CACHESTAT, 1);
        frame
            .arg(0, fd)
            .arg(1, off)
            .arg(2, bytes)
            .output(3, 40)
            .arg(4, 0);
        let (ret, out) = session.run(&frame);
        assert_eq!(ret, 0);
        i64::from_le_bytes(out[..8].try_into().expect("eight"))
    };
    assert_eq!(pages(0, 0), 4);
    assert_eq!(pages(4096, 4096), 1);
    assert_eq!(pages(4095, 2), 2);
    assert_eq!(pages(len(1 << 20), 0), 0);
    let event = session.ret(FrameBuilder::new(nr::EVENTFD2, 1).arg(0, 0).arg(1, 0));
    let mut frame = FrameBuilder::new(nr::CACHESTAT, 1);
    frame.arg(0, event).output(3, 40);
    let (ret, out) = session.run(&frame);
    assert_eq!((ret, &out[..8]), (0, &[0; 8][..]), "no file, no pages");
}
