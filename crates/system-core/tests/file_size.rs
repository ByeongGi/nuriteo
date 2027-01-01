//! Files with holes, offsets past what 32 bits count, and the largest file.

#![cfg(feature = "kernel")]

mod common;

use common::{Session, errno};
use system_core::abi::{Errno, FrameBuilder, Stat, nr, open, seek};

/// Past 4 GiB, in the middle of a block.
const FAR: i64 = (5 << 30) + 5000;
/// The largest file.
const MOST: i64 = (1 << 53) - 4096;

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
    assert_eq!(ftruncate(&mut session, fd, MOST + 1), errno(Errno::EFBIG));
    assert_eq!(pwrite(&mut session, fd, b"x", MOST), errno(Errno::EFBIG));
    assert_eq!(
        pwrite(&mut session, fd, b"x", i64::MAX),
        errno(Errno::EINVAL),
        "no offset is past it"
    );
    assert_eq!(
        pwrite(&mut session, fd, b"", i64::MAX),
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

fn call(session: &mut Session, nr: u32, args: &[i64]) -> i64 {
    let mut frame = FrameBuilder::new(nr, 1);
    for (index, arg) in args.iter().enumerate() {
        frame.arg(index, *arg);
    }
    session.ret(&frame)
}

fn lseek(session: &mut Session, fd: i64, offset: i64, whence: u32) -> i64 {
    call(session, nr::LSEEK, &[fd, offset, i64::from(whence)])
}

/// The size of a file and the blocks that are stored of it.
fn stat(session: &mut Session, fd: i64) -> (i64, i64) {
    let mut frame = FrameBuilder::new(nr::FSTAT, 1);
    frame.arg(0, fd).output(1, Stat::SIZE);
    let (ret, bytes) = session.run(&frame);
    assert_eq!(ret, 0);
    let stat = Stat::decode(&bytes);
    (stat.st_size, stat.st_blocks)
}

#[test]
fn a_file_far_longer_than_memory_stores_what_was_written() {
    let mut session = Session::new();
    let fd = session.open("/tmp/far", open::O_CREAT | open::O_RDWR);
    assert_eq!(pwrite(&mut session, fd, b"head", 0), 4);
    assert_eq!(pwrite(&mut session, fd, b"tail", FAR), 4);
    assert_eq!(stat(&mut session, fd), (FAR + 4, 16));
    let page = FAR / 4096 * 4096;
    for (from, whence, found) in [
        (0, seek::SEEK_DATA, 0),
        (0, seek::SEEK_HOLE, 4096),
        (4096, seek::SEEK_DATA, page),
        (1 << 31, seek::SEEK_HOLE, 1 << 31),
        (FAR, seek::SEEK_DATA, FAR),
        (FAR, seek::SEEK_HOLE, FAR + 4),
        (FAR + 4, seek::SEEK_HOLE, errno(Errno::ENXIO)),
        (-1, seek::SEEK_DATA, errno(Errno::ENXIO)),
        (0, seek::SEEK_END, FAR + 4),
    ] {
        assert_eq!(
            lseek(&mut session, fd, from, whence),
            found,
            "{from} {whence}"
        );
    }
    let mut read = FrameBuilder::new(nr::PREAD64, 1);
    read.arg(0, fd).output(1, 9).arg(2, 9).arg(3, FAR - 2);
    let (count, bytes) = session.run(&read);
    assert_eq!((count, &bytes[..6]), (6, &b"\0\0tail"[..]));
    assert_eq!(ftruncate(&mut session, fd, MOST), 0);
    assert_eq!(stat(&mut session, fd), (MOST, 16));
    assert_eq!(pwrite(&mut session, fd, b"xyz", MOST - 2), 2);
    assert_eq!(
        lseek(&mut session, fd, 1, seek::SEEK_END),
        errno(Errno::EINVAL)
    );
    assert_eq!(ftruncate(&mut session, fd, 2), 0);
    assert_eq!(stat(&mut session, fd), (2, 8));
}

#[test]
fn a_hole_gives_its_blocks_back_and_room_that_is_taken_has_them() {
    const KEEP_SIZE: i64 = 1;
    const PUNCH_HOLE: i64 = 2;
    let mut session = Session::new();
    let fd = session.open("/tmp/holes", open::O_CREAT | open::O_RDWR);
    assert_eq!(pwrite(&mut session, fd, &[7; 4 * 4096], 0), 4 * 4096);
    let punch = [fd, PUNCH_HOLE | KEEP_SIZE, 4000, 4096 + 96];
    assert_eq!(call(&mut session, nr::FALLOCATE, &punch), 0);
    assert_eq!(stat(&mut session, fd), (4 * 4096, 24));
    assert_eq!(lseek(&mut session, fd, 0, seek::SEEK_HOLE), 4096);
    assert_eq!(lseek(&mut session, fd, 4096, seek::SEEK_DATA), 2 * 4096);
    let take = [fd, KEEP_SIZE, 0, 8 * 4096];
    assert_eq!(call(&mut session, nr::FALLOCATE, &take), 0);
    assert_eq!(stat(&mut session, fd), (4 * 4096, 64));
    assert_eq!(
        lseek(&mut session, fd, 0, seek::SEEK_HOLE),
        4096,
        "room is no data"
    );
}
