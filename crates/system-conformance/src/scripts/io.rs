//! Scripts for vectored I/O, descriptor limits, `close_range`, `fsync`, `ioctl`, and
//! `renameat2` exchange and whiteout.

use system_core::abi::{at, close_range, fcntl, ioctl, open, rename, rlimit, seek};

use super::{CREAT, DIRECTORY, RDONLY, RDWR, WRONLY, create};
use crate::script::{Arg, Expect, Normalizer, Script, cwd, p, sys};

pub(super) fn vectored_io(s: &mut Script) {
    let fd = s.step(sys::openat(cwd(), p("f"), CREAT | RDWR, 0o644));
    s.step(sys::writev(fd.clone(), &[b"abc", b"", b"defgh", b"ij"]));
    s.step(sys::lseek(fd.clone(), 0, seek::SEEK_CUR));
    s.step(sys::lseek(fd.clone(), 0, seek::SEEK_SET));
    s.step(sys::readv(fd.clone(), &[2, 0, 3]));
    s.step(sys::readv(fd.clone(), &[4, 8]));
    s.step(sys::readv(fd.clone(), &[4]));
    s.step(sys::preadv(fd.clone(), &[3, 3], 1));
    s.step(sys::preadv(fd.clone(), &[3], 100));
    s.step(sys::preadv(fd.clone(), &[3], -1));
    s.step(sys::pwritev(fd.clone(), &[b"XY", b"Z"], 4));
    s.step(sys::pwritev(fd.clone(), &[b"tail"], 12));
    s.step(sys::pwritev(fd.clone(), &[b"x"], -2));
    s.step(sys::lseek(fd.clone(), 0, seek::SEEK_CUR));
    s.step(sys::pread(fd.clone(), 32, 0));
    s.step(sys::readv(fd.clone(), &[]));
    s.step(sys::writev(fd.clone(), &[]));
    s.step(sys::readv_count(fd.clone(), 1025));
    s.step(sys::readv_count(fd.clone(), -1));
    s.step(sys::fstat(fd.clone()));
    s.step(sys::close(fd));
    let ro = s.step(sys::openat(cwd(), p("f"), RDONLY, 0));
    s.step(sys::writev(ro.clone(), &[b"x"]));
    s.step(sys::pwritev(ro.clone(), &[b"x"], 0));
    s.step(sys::close(ro));
    let wo = s.step(sys::openat(cwd(), p("f"), WRONLY | open::O_APPEND, 0));
    s.step(sys::readv(wo.clone(), &[4]));
    s.step(sys::preadv(wo.clone(), &[4], 0));
    s.step(sys::readv(wo.clone(), &[]));
    s.step(sys::writev(wo.clone(), &[b"++", b"--"]));
    s.step(sys::pwritev(wo.clone(), &[b"@"], 0));
    s.step(sys::close(wo));
    let all = s.step(sys::openat(cwd(), p("f"), RDONLY, 0));
    s.step(sys::readv(all.clone(), &[8, 8, 8]));
    s.step(sys::close(all));
    let dir = s.step(sys::openat(cwd(), p("."), RDONLY | DIRECTORY, 0));
    s.step(sys::readv(dir.clone(), &[4]));
    s.step(sys::readv(dir.clone(), &[]));
    s.step(sys::preadv(dir.clone(), &[4], 0));
    s.step(sys::close(dir));
    s.step(sys::readv(Arg::Int(77), &[4]));
    s.step(sys::writev(Arg::Int(77), &[b"x"]));
}

pub(super) fn close_range_fds(s: &mut Script) {
    let first = s.step(sys::openat(cwd(), p("f"), CREAT | RDWR, 0o644));
    for _ in 0..4 {
        s.step(sys::dup(first.clone()));
    }
    s.step(sys::close_range(1, 2, 0));
    for fd in 0..5 {
        s.step(sys::fcntl(Arg::Int(fd), fcntl::F_GETFD, 0));
    }
    s.step(sys::close_range(3, 4, close_range::CLOSE_RANGE_CLOEXEC));
    for fd in 0..5 {
        s.step(sys::fcntl(Arg::Int(fd), fcntl::F_GETFD, 0));
    }
    s.step(sys::close_range(5, 3, 0));
    s.step(sys::close_range(0, 10, 0x8));
    s.step(sys::close_range(10, 999, 0));
    s.step(sys::close_range(4, 4, close_range::CLOSE_RANGE_UNSHARE));
    s.step(sys::fcntl(Arg::Int(4), fcntl::F_GETFD, 0));
    s.step(sys::dup(first.clone()));
    s.step(sys::close_range(
        3,
        3,
        close_range::CLOSE_RANGE_UNSHARE | close_range::CLOSE_RANGE_CLOEXEC,
    ));
    s.step(sys::fcntl(Arg::Int(3), fcntl::F_GETFD, 0));
    s.step(sys::close_range(1, 999, 0));
    s.step(sys::fcntl(Arg::Int(1), fcntl::F_GETFD, 0));
    s.step(sys::fcntl(Arg::Int(0), fcntl::F_GETFD, 0));
}

pub(super) fn nofile_limit(s: &mut Script) {
    s.step(sys::getrlimit(rlimit::RLIMIT_NOFILE));
    s.step(sys::prlimit64(
        Arg::Int(0),
        rlimit::RLIMIT_NOFILE,
        Some((8, 4096)),
        true,
    ));
    s.step(sys::getrlimit(rlimit::RLIMIT_NOFILE));
    let first = s.step(sys::openat(cwd(), p("f"), CREAT | RDWR, 0o644));
    for _ in 1..8 {
        s.step(sys::openat(cwd(), p("f"), RDONLY, 0));
    }
    s.step(sys::openat(cwd(), p("f"), RDONLY, 0));
    s.step(sys::dup(first.clone()));
    s.step(sys::fcntl(first.clone(), fcntl::F_DUPFD, 8));
    s.step(sys::fcntl(first.clone(), fcntl::F_DUPFD, 3));
    s.step(sys::dup3(first.clone(), Arg::Int(8), 0));
    s.step(sys::dup3(first.clone(), Arg::Int(7), 0));
    s.step(sys::close(Arg::Int(5)));
    s.step(sys::openat(cwd(), p("f"), RDONLY, 0));
    s.step(sys::setrlimit(rlimit::RLIMIT_NOFILE, 9, 8));
    s.step(sys::setrlimit(rlimit::RLIMIT_NOFILE, 8, 8192));
    s.step(sys::setrlimit(rlimit::RLIMIT_NOFILE, 4, 4096));
    s.step(sys::getrlimit(rlimit::RLIMIT_NOFILE));
    s.step(sys::dup(first.clone()));
    s.step(sys::close(Arg::Int(2)));
    s.step(sys::dup(first.clone()));
    s.step(sys::getrlimit(99));
    s.step(sys::setrlimit(99, 1, 1));
    s.step(sys::prlimit64(
        Arg::Int(-5),
        rlimit::RLIMIT_NOFILE,
        None,
        true,
    ));
    s.step(sys::prlimit64(Arg::Int(0), 99, None, false));
    s.step(sys::prlimit64(Arg::Int(0), 99, None, true));
    let me = s.expect(sys::getpid(), Expect::Normalize(Normalizer::SUCCESS_ONLY));
    s.step(sys::prlimit64(me, rlimit::RLIMIT_NOFILE, None, true));
    s.step(sys::prlimit64(
        Arg::Int(0),
        rlimit::RLIMIT_NOFILE,
        None,
        false,
    ));
    s.step(sys::prlimit64(
        Arg::Int(0),
        rlimit::RLIMIT_NOFILE,
        Some((1024, 4096)),
        false,
    ));
    s.step(sys::getrlimit(rlimit::RLIMIT_NOFILE));
    s.expect(
        sys::getrlimit(rlimit::RLIMIT_STACK),
        Expect::Normalize(Normalizer::SUCCESS_ONLY),
    );
}

pub(super) fn fsync_and_ioctl(s: &mut Script) {
    create(s, "f", b"0123456789");
    let fd = s.step(sys::openat(cwd(), p("f"), RDWR, 0));
    s.step(sys::fsync(fd.clone()));
    s.step(sys::fdatasync(fd.clone()));
    s.step(sys::ioctl(fd.clone(), ioctl::FIONREAD, Arg::Out(4)));
    s.step(sys::lseek(fd.clone(), 4, seek::SEEK_SET));
    s.step(sys::ioctl(fd.clone(), ioctl::FIONREAD, Arg::Out(4)));
    s.step(sys::lseek(fd.clone(), 20, seek::SEEK_SET));
    s.step(sys::ioctl(fd.clone(), ioctl::FIONREAD, Arg::Out(4)));
    s.step(sys::ioctl(fd.clone(), ioctl::FIOQSIZE, Arg::Out(8)));
    s.step(sys::ioctl(fd.clone(), ioctl::FIOCLEX, Arg::Int(0)));
    s.step(sys::fcntl(fd.clone(), fcntl::F_GETFD, 0));
    s.step(sys::ioctl(fd.clone(), ioctl::FIONCLEX, Arg::Int(0)));
    s.step(sys::fcntl(fd.clone(), fcntl::F_GETFD, 0));
    s.step(sys::ioctl(
        fd.clone(),
        ioctl::FIONBIO,
        Arg::In(1_i32.to_le_bytes().to_vec()),
    ));
    s.step(sys::fcntl(fd.clone(), fcntl::F_GETFL, 0));
    s.step(sys::ioctl(
        fd.clone(),
        ioctl::FIONBIO,
        Arg::In(0_i32.to_le_bytes().to_vec()),
    ));
    s.step(sys::fcntl(fd.clone(), fcntl::F_GETFL, 0));
    s.step(sys::ioctl(
        fd.clone(),
        ioctl::FIOASYNC,
        Arg::In(0_i32.to_le_bytes().to_vec()),
    ));
    s.step(sys::ioctl(
        fd.clone(),
        ioctl::FIOASYNC,
        Arg::In(1_i32.to_le_bytes().to_vec()),
    ));
    s.step(sys::ioctl(fd.clone(), ioctl::TCGETS, Arg::Out(64)));
    s.step(sys::ioctl(fd.clone(), ioctl::TIOCGWINSZ, Arg::Out(8)));
    s.step(sys::ioctl(fd.clone(), 0x1234, Arg::Int(0)));
    s.step(sys::close(fd));
    let ro = s.step(sys::openat(cwd(), p("f"), RDONLY, 0));
    s.step(sys::fsync(ro.clone()));
    s.step(sys::close(ro));
    let dir = s.step(sys::openat(cwd(), p("."), RDONLY | DIRECTORY, 0));
    s.step(sys::fsync(dir.clone()));
    s.step(sys::fdatasync(dir.clone()));
    s.step(sys::ioctl(dir.clone(), ioctl::FIONREAD, Arg::Out(4)));
    s.step(sys::ioctl(dir.clone(), ioctl::FIOQSIZE, Arg::Out(8)));
    s.step(sys::ioctl(dir.clone(), ioctl::FIOCLEX, Arg::Int(0)));
    s.step(sys::close(dir));
    s.step(sys::fsync(Arg::Int(77)));
    s.step(sys::ioctl(Arg::Int(77), ioctl::FIONREAD, Arg::Out(4)));
}

pub(super) fn rename_exchange_whiteout(s: &mut Script) {
    create(s, "a", b"aaa");
    create(s, "b", b"bb");
    s.step(sys::mkdirat(cwd(), p("d"), 0o755));
    create(s, "d/x", b"x");
    s.step(sys::mkdirat(cwd(), p("e"), 0o755));
    s.step(sys::renameat2(
        cwd(),
        p("a"),
        cwd(),
        p("b"),
        rename::RENAME_EXCHANGE,
    ));
    let a = s.step(sys::openat(cwd(), p("a"), RDONLY, 0));
    s.step(sys::read(a.clone(), 8));
    s.step(sys::close(a));
    s.step(sys::renameat2(
        cwd(),
        p("a"),
        cwd(),
        p("d"),
        rename::RENAME_EXCHANGE,
    ));
    s.step(sys::fstatat(cwd(), p("a"), 0));
    s.step(sys::fstatat(cwd(), p("d"), 0));
    s.step(sys::fstatat(cwd(), p("a/x"), 0));
    s.step(sys::renameat2(
        cwd(),
        p("a"),
        cwd(),
        p("e"),
        rename::RENAME_EXCHANGE,
    ));
    s.step(sys::renameat2(
        cwd(),
        p("e/x"),
        cwd(),
        p("b"),
        rename::RENAME_EXCHANGE,
    ));
    s.step(sys::fstatat(cwd(), p("e/x"), 0));
    s.step(sys::renameat2(
        cwd(),
        p("b"),
        cwd(),
        p("missing"),
        rename::RENAME_EXCHANGE,
    ));
    s.step(sys::renameat2(
        cwd(),
        p("missing"),
        cwd(),
        p("b"),
        rename::RENAME_EXCHANGE,
    ));
    s.step(sys::renameat2(
        cwd(),
        p("b"),
        cwd(),
        p("d"),
        rename::RENAME_EXCHANGE | rename::RENAME_NOREPLACE,
    ));
    s.step(sys::renameat2(
        cwd(),
        p("b"),
        cwd(),
        p("d"),
        rename::RENAME_EXCHANGE | rename::RENAME_WHITEOUT,
    ));
    s.step(sys::renameat2(
        cwd(),
        p("e"),
        cwd(),
        p("e/x"),
        rename::RENAME_EXCHANGE,
    ));
    s.step(sys::renameat2(
        cwd(),
        p("e/x"),
        cwd(),
        p("e"),
        rename::RENAME_EXCHANGE,
    ));
    s.step(sys::renameat2(
        cwd(),
        p("d/"),
        cwd(),
        p("e/"),
        rename::RENAME_EXCHANGE,
    ));
    s.step(sys::renameat2(
        cwd(),
        p("b"),
        cwd(),
        p("e/"),
        rename::RENAME_EXCHANGE,
    ));
    s.step(sys::renameat2(
        cwd(),
        p("b"),
        cwd(),
        p("b"),
        rename::RENAME_EXCHANGE,
    ));
    s.step(sys::renameat2(
        cwd(),
        p("b"),
        cwd(),
        p("c"),
        rename::RENAME_WHITEOUT,
    ));
    s.step(sys::fstatat(cwd(), p("b"), at::AT_SYMLINK_NOFOLLOW));
    s.step(sys::openat(cwd(), p("b"), RDONLY, 0));
    s.step(sys::renameat2(
        cwd(),
        p("c"),
        cwd(),
        p("d"),
        rename::RENAME_WHITEOUT | rename::RENAME_NOREPLACE,
    ));
    s.step(sys::renameat2(
        cwd(),
        p("c"),
        cwd(),
        p("f"),
        rename::RENAME_WHITEOUT | rename::RENAME_NOREPLACE,
    ));
    s.step(sys::fstatat(cwd(), p("c"), at::AT_SYMLINK_NOFOLLOW));
    s.step(sys::renameat2(cwd(), p("f"), cwd(), p("c"), 0));
    s.step(sys::fstatat(cwd(), p("c"), 0));
    s.step(sys::unlinkat(cwd(), p("b"), 0));
    s.step(sys::renameat2(
        cwd(),
        p("d"),
        cwd(),
        p("g"),
        rename::RENAME_WHITEOUT,
    ));
    s.step(sys::fstatat(cwd(), p("d"), at::AT_SYMLINK_NOFOLLOW));
    s.step(sys::fstatat(cwd(), p("g"), 0));
    s.step(sys::renameat2(cwd(), p("g"), cwd(), p("h"), 0x8));
}
