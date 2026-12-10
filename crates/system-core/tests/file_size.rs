//! The largest file the kernel holds, and what Linux reports past it.

#![cfg(feature = "kernel")]

mod common;

use common::{Session, errno};
use system_core::abi::{Errno, FrameBuilder, nr, open};

const LIMIT: i64 = 1 << 30;

fn ftruncate(session: &mut Session, fd: i64, length: i64) -> i64 {
    let mut frame = FrameBuilder::new(nr::FTRUNCATE, 1);
    frame.arg(0, fd).arg(1, length);
    session.ret(&frame)
}

fn pwrite(session: &mut Session, fd: i64, data: &[u8], offset: i64) -> i64 {
    let mut frame = FrameBuilder::new(nr::PWRITE64, 1);
    frame
        .arg(0, fd)
        .input(1, data)
        .arg(2, i64::try_from(data.len()).expect("small"))
        .arg(3, offset);
    session.ret(&frame)
}

#[test]
fn growing_a_file_past_the_limit_fails_with_efbig_and_changes_nothing() {
    let mut session = Session::new();
    let fd = session.open("/tmp/big", open::O_CREAT | open::O_RDWR);
    assert_eq!(pwrite(&mut session, fd, b"keep", 0), 4);
    assert_eq!(ftruncate(&mut session, fd, 1 << 31), errno(Errno::EFBIG));
    assert_eq!(ftruncate(&mut session, fd, LIMIT + 1), errno(Errno::EFBIG));
    assert_eq!(pwrite(&mut session, fd, b"x", LIMIT), errno(Errno::EFBIG));
    assert_eq!(pwrite(&mut session, fd, b"x", 1 << 31), errno(Errno::EFBIG));
    assert_eq!(
        pwrite(&mut session, fd, b"", 1 << 31),
        0,
        "an empty write checks no limit"
    );
    assert_eq!(ftruncate(&mut session, fd, -1), errno(Errno::EINVAL));
    session.close(fd);
    assert_eq!(session.read_file("/tmp/big"), Ok(b"keep".to_vec()));
}

#[test]
fn a_file_within_the_limit_grows_with_zeros_and_shrinks() {
    let mut session = Session::new();
    let fd = session.open("/tmp/sparse", open::O_CREAT | open::O_RDWR);
    assert_eq!(pwrite(&mut session, fd, b"ab", 0), 2);
    assert_eq!(ftruncate(&mut session, fd, 1 << 16), 0);
    assert_eq!(pwrite(&mut session, fd, b"z", (1 << 16) + 3), 1);
    assert_eq!(ftruncate(&mut session, fd, 1), 0);
    assert_eq!(pwrite(&mut session, fd, b"0123456789", 0), 10);
    assert_eq!(
        pwrite(&mut session, fd, b"XY", 4),
        2,
        "an overwrite inside the file"
    );
    session.close(fd);
    assert_eq!(
        session.read_file("/tmp/sparse"),
        Ok(b"0123XY6789".to_vec()),
        "keeps the bytes after it"
    );
}
