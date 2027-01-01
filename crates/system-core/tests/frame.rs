//! Frame rules: several outputs per call, null outputs, `iovec` arrays, `ioctl` requests, and
//! extension calls in the status table.

#![cfg(feature = "kernel")]

mod common;

use common::{Session, cstr, errno};
use system_core::abi::{
    Errno, FRAME_HEADER_LENGTH, FrameBuilder, Iovec, Stat, Status, at, clock, decode_request,
    inotify, ioctl, nr, open, rlimit, syscall_info,
};

/// Byte offset of argument `index` in a frame header.
fn arg_offset(index: usize) -> usize {
    16 + index * 8
}

fn set_arg(frame: &mut [u8], index: usize, value: i64) {
    frame[arg_offset(index)..arg_offset(index) + 8].copy_from_slice(&value.to_le_bytes());
}

fn get_arg(frame: &[u8], index: usize) -> i64 {
    i64::from_le_bytes(
        frame[arg_offset(index)..arg_offset(index) + 8]
            .try_into()
            .expect("8 bytes"),
    )
}

fn readfile(path: &str, stat_first: bool, len: usize) -> FrameBuilder {
    let mut builder = FrameBuilder::new(nr::NURITEO_READFILE, 1);
    builder
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(path))
        .arg(2, 0)
        .arg(5, i64::try_from(len).expect("small"));
    if stat_first {
        builder.output(3, Stat::SIZE).output(4, len);
    } else {
        builder.output(4, len).output(3, Stat::SIZE);
    }
    builder
}

#[test]
fn each_output_argument_addresses_its_own_region() {
    let mut session = Session::new();
    for stat_first in [true, false] {
        let (n, out) = session.run(&readfile("/etc/hostname", stat_first, 32));
        assert_eq!(n, 8, "bytes of /etc/hostname");
        let (stat, data) = if stat_first {
            (&out[..Stat::SIZE], &out[Stat::SIZE..])
        } else {
            (&out[32..], &out[..32])
        };
        assert_eq!(
            Stat::decode(stat).st_size,
            8,
            "stat lands in its own region"
        );
        assert_eq!(&data[..8], b"nuriteo\n", "data lands in its own region");
    }
}

#[test]
fn overlapping_or_misplaced_outputs_fail_with_efault() {
    let mut frame = readfile("/etc/hostname", true, 32).build();
    let stat = get_arg(&frame, 3);
    set_arg(&mut frame, 4, stat + 8);
    assert_eq!(
        decode_request(&mut frame).map(|_| ()),
        Err(Errno::EFAULT),
        "overlap"
    );

    let mut frame = readfile("/etc/hostname", true, 32).build();
    set_arg(
        &mut frame,
        3,
        i64::try_from(FRAME_HEADER_LENGTH).expect("small"),
    );
    assert_eq!(
        decode_request(&mut frame).map(|_| ()),
        Err(Errno::EFAULT),
        "into input"
    );

    let mut frame = readfile("/etc/hostname", true, 32).build();
    set_arg(&mut frame, 4, 0);
    assert_eq!(
        decode_request(&mut frame).map(|_| ()),
        Err(Errno::EFAULT),
        "required output is NULL"
    );
}

#[test]
fn nullable_outputs_accept_null() {
    let mut session = Session::new();
    let mut both_null = FrameBuilder::new(nr::GETTIMEOFDAY, 1);
    both_null.arg(0, 0).arg(1, 0);
    assert_eq!(session.ret(&both_null), 0);

    let mut res = FrameBuilder::new(nr::CLOCK_GETRES, 1);
    res.arg(0, i64::from(clock::CLOCK_MONOTONIC)).arg(1, 0);
    assert_eq!(session.ret(&res), 0);

    let mut tp = FrameBuilder::new(nr::CLOCK_GETTIME, 1);
    tp.arg(0, i64::from(clock::CLOCK_MONOTONIC)).arg(1, 0);
    assert_eq!(
        session.ret(&tp),
        errno(Errno::EFAULT),
        "clock_gettime needs its output"
    );

    let mut prlimit = FrameBuilder::new(nr::PRLIMIT64, 1);
    prlimit.arg(1, i64::from(rlimit::RLIMIT_NOFILE));
    assert_eq!(session.ret(&prlimit), 0, "prlimit64 with neither limit");
}

fn iovec_bytes(entries: &[(i64, u64)]) -> Vec<u8> {
    entries
        .iter()
        .flat_map(|(base, len)| {
            let mut entry = [0; Iovec::SIZE];
            Iovec {
                iov_base: *base,
                iov_len: *len,
            }
            .encode(&mut entry);
            entry
        })
        .collect()
}

#[test]
fn readv_fills_each_iovec_output_in_order() {
    let mut session = Session::new();
    session.write_file("/tmp/f", b"abcdefgh");
    let fd = session.open("/tmp/f", open::O_RDONLY);
    let mut readv = FrameBuilder::new(nr::READV, 1);
    readv.arg(0, fd).output_iovec(1, &[3, 0, 4]).arg(2, 3);
    let (n, out) = session.run(&readv);
    assert_eq!((n, out.as_slice()), (7, b"abcdefg".as_slice()));
}

#[test]
fn iovec_arrays_are_checked_like_linux_import_iovec() {
    let mut session = Session::new();
    session.write_file("/tmp/f", b"abc");
    let fd = session.open("/tmp/f", open::O_RDWR);

    let mut too_many = FrameBuilder::new(nr::WRITEV, 1);
    too_many
        .arg(0, fd)
        .input(1, &iovec_bytes(&[(0, 0); 1025]))
        .arg(2, 1025);
    assert_eq!(
        session.ret(&too_many),
        errno(Errno::EINVAL),
        "more than UIO_MAXIOV"
    );

    let mut negative = FrameBuilder::new(nr::WRITEV, 1);
    negative
        .arg(0, fd)
        .input(1, &iovec_bytes(&[(0, u64::MAX)]))
        .arg(2, 1);
    assert_eq!(
        session.ret(&negative),
        errno(Errno::EINVAL),
        "negative iov_len"
    );

    let mut outside = FrameBuilder::new(nr::WRITEV, 1);
    outside
        .arg(0, fd)
        .input(1, &iovec_bytes(&[(1 << 40, 4)]))
        .arg(2, 1);
    assert_eq!(
        session.ret(&outside),
        errno(Errno::EFAULT),
        "base outside the frame"
    );

    let mut empty = FrameBuilder::new(nr::WRITEV, 1);
    empty
        .arg(0, fd)
        .input(1, &iovec_bytes(&[(1 << 40, 0)]))
        .arg(2, 1);
    assert_eq!(
        session.ret(&empty),
        0,
        "an empty segment is never dereferenced"
    );
}

#[test]
fn ioctl_arguments_are_sized_by_request() {
    let mut session = Session::new();
    session.write_file("/tmp/f", b"abcdef");
    let fd = session.open("/tmp/f", open::O_RDONLY);
    let mut fionread = FrameBuilder::new(nr::IOCTL, 1);
    fionread
        .arg(0, fd)
        .arg(1, i64::from(ioctl::FIONREAD))
        .output(2, 4);
    assert_eq!(session.run(&fionread), (0, 6_i32.to_le_bytes().to_vec()));

    let mut null_out = FrameBuilder::new(nr::IOCTL, 1);
    null_out
        .arg(0, fd)
        .arg(1, i64::from(ioctl::FIONREAD))
        .arg(2, 0);
    assert_eq!(session.ret(&null_out), errno(Errno::EFAULT));

    let mut unknown = FrameBuilder::new(nr::IOCTL, 1);
    unknown.arg(0, fd).arg(1, 0x1234).arg(2, 0xdead);
    assert_eq!(
        session.ret(&unknown),
        errno(Errno::ENOTTY),
        "unknown requests reach the file"
    );
}

#[test]
fn extension_calls_share_the_syscall_table() {
    let readfile = syscall_info(nr::NURITEO_READFILE).expect("listed");
    assert_eq!(
        (readfile.name, readfile.status, readfile.extension),
        ("nuriteo_readfile", Status::Implemented, true)
    );
    let spawn = syscall_info(nr::NURITEO_SPAWN).expect("listed");
    assert_eq!((spawn.status, spawn.extension), (Status::Implemented, true));
    assert!(!syscall_info(nr::OPENAT).expect("listed").extension);

    let mut session = Session::new();
    assert_eq!(
        session.ret(&FrameBuilder::new(nr::EXECVE, 1)),
        errno(Errno::ENOSYS),
        "processes start with nuriteo_spawn, not execve"
    );
    let counts: Vec<(u32, u64)> = session.kernel.enosys_counts().collect();
    assert_eq!(counts, vec![(nr::EXECVE, 1)]);
}

#[test]
fn readfile_returns_a_prefix_when_the_buffer_is_too_small() {
    let mut session = Session::new();
    session.write_file("/tmp/big", &[7; 100]);
    let (n, out) = session.run(&readfile("/tmp/big", true, 40));
    assert_eq!(n, 40, "the buffer bounds the result");
    assert_eq!(
        Stat::decode(&out[..Stat::SIZE]).st_size,
        100,
        "stat shows the full size"
    );
    assert_eq!(
        session.open("/tmp/big", open::O_RDONLY),
        0,
        "no descriptor leaks"
    );
}

fn writefile(path: &str, mode: i64, data: &[u8], offset: i64) -> FrameBuilder {
    let mut builder = FrameBuilder::new(nr::NURITEO_WRITEFILE, 1);
    builder
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(path))
        .arg(2, mode)
        .input(3, data)
        .arg(4, i64::try_from(data.len()).expect("small"))
        .arg(5, offset);
    builder
}

#[test]
fn writefile_replaces_a_file_as_one_change_to_who_watches_it() {
    let mut session = Session::new();
    session.write_file("/tmp/note", b"the old and longer text");
    let mut init = FrameBuilder::new(nr::INOTIFY_INIT1, 1);
    init.arg(0, i64::from(open::O_NONBLOCK));
    let queue = session.ret(&init);
    let mut add = FrameBuilder::new(nr::INOTIFY_ADD_WATCH, 1);
    add.arg(0, queue)
        .input(1, &cstr("/tmp/note"))
        .arg(2, i64::from(inotify::IN_MODIFY));
    assert_eq!(session.ret(&add), 1);
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, queue).output(1, 256).arg(2, 256);

    assert_eq!(session.ret(&writefile("/tmp/note", 0o600, b"new", 0)), 3);
    assert_eq!(session.ret(&read), 16, "one event, of a file with no name");
    assert_eq!(session.ret(&read), errno(Errno::EAGAIN));
    assert_eq!(session.read_file("/tmp/note").as_deref(), Ok(&b"new"[..]));

    // A piece that is not the first leaves what is before it.
    assert_eq!(session.ret(&writefile("/tmp/note", 0o600, b"er", 3)), 2);
    assert_eq!(session.read_file("/tmp/note").as_deref(), Ok(&b"newer"[..]));
    assert_eq!(session.ret(&writefile("/tmp/note", 0o600, b"", 0)), 0);
    assert_eq!(session.read_file("/tmp/note").as_deref(), Ok(&b""[..]));
}

#[test]
fn writefile_reports_what_open_and_write_do_and_leaks_no_descriptor() {
    let mut session = Session::new();
    for (path, offset, expected) in [
        ("/tmp/none/file", 0, Errno::ENOENT),
        ("/tmp", 0, Errno::EISDIR),
        ("/root/x", 0, Errno::EACCES),
        ("/tmp/new", -1, Errno::EINVAL),
        ("/tmp/new", 1 << 53, Errno::EFBIG),
    ] {
        assert_eq!(
            session.ret(&writefile(path, 0o644, b"x", offset)),
            errno(expected),
            "{path} at {offset}"
        );
    }
    assert_eq!(session.open("/etc/hostname", open::O_RDONLY), 0);
}

#[test]
fn readfile_reports_open_and_read_errors_and_rejects_flags() {
    let mut session = Session::new();
    assert_eq!(
        session.ret(&readfile("/tmp/missing", true, 8)),
        errno(Errno::ENOENT)
    );
    assert_eq!(
        session.ret(&readfile("/tmp", true, 8)),
        errno(Errno::EISDIR)
    );
    assert_eq!(
        session.ret(&readfile("/root/x", true, 8)),
        errno(Errno::EACCES)
    );
    let mut flagged = readfile("/etc/hostname", true, 8);
    flagged.arg(2, i64::from(at::AT_SYMLINK_NOFOLLOW));
    assert_eq!(
        session.ret(&flagged),
        errno(Errno::EINVAL),
        "flags are reserved"
    );
    assert_eq!(
        session.open("/etc/hostname", open::O_RDONLY),
        0,
        "no descriptor leaks"
    );
}
