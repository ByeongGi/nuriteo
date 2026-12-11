//! Scripts for open flag decoding, `O_PATH`, device files, `/proc` links, and mount boundaries.

use system_core::abi::{at, fcntl, ioctl, open, rename, statx};

use super::{CREAT, DIRECTORY, RDONLY, RDWR, WRONLY, create};
use crate::script::{Arg, Expect, Normalizer, Script, cwd, p, root, sys};

/// Bits `openat` must ignore: the unused low bits and every bit above `__O_TMPFILE`.
const UNKNOWN_OPEN_BITS: u32 = 0x3c | 0x0080_0000 | 0x0100_0000 | 0x4000_0000 | 0x8000_0000;
/// `__O_TMPFILE` without the `O_DIRECTORY` bit `O_TMPFILE` includes.
const TMPFILE_BIT: u32 = open::O_TMPFILE & !open::O_DIRECTORY;

pub(super) fn open_flag_bits(s: &mut Script) {
    let fd = s.step(sys::openat(
        cwd(),
        p("f"),
        CREAT | RDWR | UNKNOWN_OPEN_BITS,
        0o644,
    ));
    s.step(sys::fcntl(fd.clone(), fcntl::F_GETFL, 0));
    s.step(sys::write(fd.clone(), b"data"));
    s.step(sys::close(fd));
    for flags in [
        RDONLY | 0x30,
        RDONLY | open::O_SYNC,
        WRONLY | open::O_DSYNC,
        RDWR | open::O_NONBLOCK | open::O_ASYNC | 0x8000_0000,
        RDONLY | open::O_NOATIME,
    ] {
        let opened = s.step(sys::openat(cwd(), p("f"), flags, 0));
        s.step(sys::fcntl(opened.clone(), fcntl::F_GETFL, 0));
        s.step(sys::close(opened));
    }
    s.step(sys::openat(cwd(), p("."), TMPFILE_BIT | RDWR, 0o600));
    s.step(sys::openat(cwd(), p("."), open::O_TMPFILE | RDONLY, 0o600));
    s.step(sys::openat(cwd(), p("g"), CREAT | DIRECTORY | RDWR, 0o600));
    let masked = s.step(sys::openat(cwd(), p("h"), CREAT | WRONLY, 0o170_644));
    s.step(sys::fstat(masked.clone()));
    s.step(sys::close(masked));
    s.step(sys::openat(
        cwd(),
        p("/etc/hostname"),
        RDONLY | open::O_NOATIME,
        0,
    ));
    let foreign = s.step(sys::openat(cwd(), p("/etc/hostname"), RDONLY, 0));
    s.step(sys::fcntl(
        foreign.clone(),
        fcntl::F_SETFL,
        i64::from(open::O_NOATIME),
    ));
    s.step(sys::fcntl(foreign.clone(), fcntl::F_GETFL, 0));
    s.step(sys::close(foreign));
    let own = s.step(sys::openat(cwd(), p("f"), RDONLY, 0));
    s.step(sys::fcntl(
        own.clone(),
        fcntl::F_SETFL,
        i64::from(open::O_NOATIME),
    ));
    s.step(sys::fcntl(own.clone(), fcntl::F_GETFL, 0));
    s.step(sys::close(own));
}

pub(super) fn o_tmpfile(s: &mut Script) {
    let link_fd0 = |name: &str| {
        sys::linkat(
            cwd(),
            p("/proc/self/fd/0"),
            cwd(),
            p(name),
            at::AT_SYMLINK_FOLLOW,
        )
    };
    s.step(sys::mkdirat(cwd(), p("d"), 0o755));
    create(s, "f", b"x");
    let fd = s.step(sys::openat(cwd(), p("d"), open::O_TMPFILE | RDWR, 0o777));
    s.step(sys::fcntl(fd.clone(), fcntl::F_GETFL, 0));
    s.step(sys::write(fd.clone(), b"unnamed"));
    s.step(sys::fstat(fd.clone()));
    let listing = s.step(sys::openat(cwd(), p("d"), RDONLY | DIRECTORY, 0));
    s.step(sys::getdents(listing.clone(), 256));
    s.step(sys::close(listing));
    s.step(link_fd0("d/named"));
    s.step(sys::fstat(fd.clone()));
    s.step(sys::fstatat(cwd(), p("d/named"), 0));
    s.step(link_fd0("d/second"));
    s.step(sys::fstat(fd.clone()));
    s.step(sys::pread(fd.clone(), 16, 0));
    s.step(sys::close(fd));
    let named = s.step(sys::openat(cwd(), p("d/named"), RDONLY, 0));
    s.step(sys::read(named.clone(), 16));
    s.step(sys::close(named));

    let excl = s.step(sys::openat(
        cwd(),
        p("d"),
        open::O_TMPFILE | open::O_EXCL | WRONLY,
        0o600,
    ));
    s.step(sys::fcntl(excl.clone(), fcntl::F_GETFL, 0));
    s.step(sys::fstat(excl.clone()));
    s.step(link_fd0("d/excl"));
    s.step(sys::linkat(
        excl.clone(),
        p(""),
        cwd(),
        p("d/excl"),
        at::AT_EMPTY_PATH,
    ));
    s.step(sys::close(excl));

    let empty = s.step(sys::openat(cwd(), p("."), open::O_TMPFILE | WRONLY, 0o644));
    s.step(sys::linkat(
        empty.clone(),
        p(""),
        cwd(),
        p("empty"),
        at::AT_EMPTY_PATH,
    ));
    s.step(sys::fstatat(cwd(), p("empty"), 0));
    s.step(sys::close(empty));

    let gone = s.step(sys::openat(cwd(), p("d/second"), RDONLY, 0));
    s.step(sys::unlinkat(cwd(), p("d/second"), 0));
    s.step(sys::unlinkat(cwd(), p("d/named"), 0));
    s.step(sys::fstat(gone.clone()));
    s.step(link_fd0("d/again"));
    s.step(sys::close(gone));

    for (path, flags) in [
        ("f", open::O_TMPFILE | RDWR),
        ("missing", open::O_TMPFILE | RDWR),
        ("missing/", open::O_TMPFILE | RDWR),
        ("d", open::O_TMPFILE | CREAT | RDWR),
        ("d", open::O_TMPFILE | RDONLY),
        ("d", TMPFILE_BIT | RDWR),
    ] {
        s.step(sys::openat(cwd(), p(path), flags, 0o600));
    }
    let path = s.step(sys::openat(
        cwd(),
        p("d"),
        open::O_TMPFILE | open::O_PATH,
        0,
    ));
    s.step(sys::fstat(path.clone()));
    s.step(sys::close(path));
    s.step(sys::fstatat(cwd(), p("d"), 0));

    s.step(sys::mkdirat(cwd(), p("removed"), 0o755));
    let removed = s.step(sys::openat(cwd(), p("removed"), RDONLY | DIRECTORY, 0));
    s.step(sys::unlinkat(cwd(), p("removed"), at::AT_REMOVEDIR));
    let orphan = s.step(sys::openat(
        removed.clone(),
        p("."),
        open::O_TMPFILE | RDWR,
        0o600,
    ));
    s.step(sys::linkat(
        orphan.clone(),
        p(""),
        removed.clone(),
        p("x"),
        at::AT_EMPTY_PATH,
    ));
    s.step(sys::close(orphan));
    s.step(sys::close(removed));
}

pub(super) fn open_path(s: &mut Script) {
    create(s, "f", b"data");
    s.step(sys::mkdirat(cwd(), p("d"), 0o755));
    create(s, "d/inner", b"x");
    s.step(sys::symlinkat(p("f"), cwd(), p("l")));
    let pf = s.step(sys::openat(cwd(), p("f"), open::O_PATH, 0));
    s.step(sys::fcntl(pf.clone(), fcntl::F_GETFL, 0));
    s.step(sys::fcntl(pf.clone(), fcntl::F_GETFD, 0));
    s.step(sys::read(pf.clone(), 4));
    s.step(sys::write(pf.clone(), b"x"));
    s.step(sys::pread(pf.clone(), 4, 0));
    s.step(sys::lseek(pf.clone(), 0, 0));
    s.step(sys::fstat(pf.clone()));
    s.step(sys::fstatat(pf.clone(), p(""), at::AT_EMPTY_PATH));
    s.step(sys::statx(
        pf.clone(),
        p(""),
        at::AT_EMPTY_PATH,
        statx::STATX_BASIC_STATS,
    ));
    s.step(sys::ftruncate(pf.clone(), 0));
    s.step(sys::fchmod(pf.clone(), 0o600));
    s.step(sys::fchown(pf.clone(), -1, -1));
    s.step(sys::fsync(pf.clone()));
    s.step(sys::ioctl(pf.clone(), ioctl::FIONREAD, Arg::Out(4)));
    s.step(sys::fstatfs(pf.clone()));
    s.step(sys::fcntl(
        pf.clone(),
        fcntl::F_SETFL,
        i64::from(open::O_APPEND),
    ));
    s.step(sys::getdents(pf.clone(), 4096));
    let copy = s.step(sys::dup(pf.clone()));
    s.step(sys::fcntl(copy.clone(), fcntl::F_GETFL, 0));
    s.step(sys::close(copy));
    s.step(sys::close(pf));
    let pd = s.step(sys::openat(cwd(), p("d"), open::O_PATH | DIRECTORY, 0));
    let inner = s.step(sys::openat(pd.clone(), p("inner"), RDONLY, 0));
    s.step(sys::read(inner.clone(), 4));
    s.step(sys::close(inner));
    s.step(sys::getdents(pd.clone(), 4096));
    s.step(sys::fchdir(pd.clone()));
    s.step(sys::getcwd(256));
    s.step(sys::chdir(root("")));
    s.step(sys::close(pd));
    let pl = s.step(sys::openat(
        cwd(),
        p("l"),
        open::O_PATH | open::O_NOFOLLOW,
        0,
    ));
    s.step(sys::fstat(pl.clone()));
    s.step(sys::fcntl(pl.clone(), fcntl::F_GETFL, 0));
    s.step(sys::readlinkat(pl.clone(), p(""), 16));
    s.step(sys::faccessat2(pl.clone(), p(""), 4, at::AT_EMPTY_PATH));
    s.step(sys::close(pl));
    s.step(sys::readlinkat(cwd(), p(""), 16));
    let followed = s.step(sys::openat(cwd(), p("l"), open::O_PATH, 0));
    s.step(sys::fstat(followed.clone()));
    s.step(sys::close(followed));
    s.step(sys::openat(cwd(), p("f"), open::O_PATH | DIRECTORY, 0));
    s.step(sys::openat(
        cwd(),
        p("missing"),
        open::O_PATH | CREAT,
        0o644,
    ));
    let excl = s.step(sys::openat(
        cwd(),
        p("f"),
        open::O_PATH | CREAT | open::O_EXCL,
        0o644,
    ));
    s.step(sys::close(excl));
    s.step(sys::fchmodat(cwd(), p("f"), 0));
    let locked = s.step(sys::openat(cwd(), p("f"), open::O_PATH, 0));
    s.step(sys::close(locked));
    s.step(sys::openat(cwd(), p("f"), RDONLY, 0));
    s.step(sys::fchmodat(cwd(), p("f"), 0o644));
}

pub(super) fn dev_files(s: &mut Script) {
    let null = s.step(sys::openat(cwd(), p("/dev/null"), RDWR, 0));
    s.step(sys::write(null.clone(), b"discard"));
    s.step(sys::read(null.clone(), 8));
    s.step(sys::pread(null.clone(), 8, 0));
    s.step(sys::lseek(null.clone(), 100, 0));
    s.step(sys::lseek(null.clone(), 0, 1));
    s.step(sys::fstat(null.clone()));
    s.step(sys::ioctl(null.clone(), ioctl::FIONREAD, Arg::Out(4)));
    s.step(sys::ioctl(null.clone(), ioctl::TCGETS, Arg::Out(64)));
    s.step(sys::fsync(null.clone()));
    s.step(sys::fchmod(null.clone(), 0o600));
    s.step(sys::ftruncate(null.clone(), 0));
    s.step(sys::getdents(null.clone(), 4096));
    s.step(sys::close(null));
    let zero = s.step(sys::openat(cwd(), p("/dev/zero"), RDWR, 0));
    s.step(sys::read(zero.clone(), 8));
    s.step(sys::readv(zero.clone(), &[3, 5]));
    s.step(sys::write(zero.clone(), b"ignored"));
    s.step(sys::lseek(zero.clone(), 0, 1));
    s.step(sys::lseek(zero.clone(), 9, 0));
    s.step(sys::close(zero));
    let full = s.step(sys::openat(cwd(), p("/dev/full"), RDWR, 0));
    s.step(sys::write(full.clone(), b"x"));
    s.step(sys::writev(full.clone(), &[b"a", b"b"]));
    s.step(sys::read(full.clone(), 4));
    s.step(sys::close(full));
    let random = s.step(sys::openat(cwd(), p("/dev/urandom"), RDONLY, 0));
    s.expect(
        sys::read(random.clone(), 16),
        Expect::Normalize(Normalizer::RETURN_ONLY),
    );
    s.step(sys::lseek(random.clone(), 0, 1));
    s.step(sys::lseek(random.clone(), 5, 0));
    s.step(sys::ioctl(random.clone(), ioctl::TCGETS, Arg::Out(64)));
    s.step(sys::ioctl(random.clone(), ioctl::FIONREAD, Arg::Out(4)));
    s.step(sys::close(random));
    for device in [
        "/dev/null",
        "/dev/zero",
        "/dev/full",
        "/dev/random",
        "/dev/urandom",
    ] {
        s.step(sys::fstatat(cwd(), p(device), 0));
        s.step(sys::statx(cwd(), p(device), 0, statx::STATX_BASIC_STATS));
    }
    s.step(sys::mkdirat(cwd(), p("/dev/x"), 0o755));
    s.step(sys::unlinkat(cwd(), p("/dev/null"), 0));
    s.step(sys::openat(cwd(), p("/dev/new"), CREAT | WRONLY, 0o644));
    s.step(sys::fchmodat(cwd(), p("/dev/null"), 0o600));
    s.step(sys::readlinkat(cwd(), p("/dev/stdin"), 64));
    s.step(sys::readlinkat(cwd(), p("/dev/fd"), 64));
    s.step(sys::faccessat(cwd(), p("/dev/null"), 2));
    s.step(sys::symlinkat(p("/dev/null"), cwd(), p("n")));
    let via_link = s.step(sys::openat(cwd(), p("n"), WRONLY | open::O_TRUNC, 0));
    s.step(sys::write(via_link.clone(), b"gone"));
    s.step(sys::close(via_link));
}

pub(super) fn proc_links(s: &mut Script) {
    create(s, "f", b"hello");
    let fd = s.step(sys::openat(cwd(), p("f"), RDONLY, 0));
    s.step(sys::readlinkat(cwd(), p("/proc/self/fd/0"), 256));
    s.step(sys::readlinkat(cwd(), p("/proc/self/cwd"), 256));
    let again = s.step(sys::openat(cwd(), p("/proc/self/fd/0"), RDONLY, 0));
    s.step(sys::read(again.clone(), 16));
    s.step(sys::close(again));
    s.step(sys::fstatat(cwd(), p("/proc/self/fd/0"), 0));
    s.step(sys::fstatat(cwd(), p("/proc/self/fd/9"), 0));
    s.step(sys::readlinkat(cwd(), p("/proc/self/fd/9"), 64));
    s.step(sys::fstatat(cwd(), p("/proc/self/cwd"), 0));
    s.step(sys::faccessat(cwd(), p("/proc/self/fd/0"), 4));
    s.step(sys::mkdirat(cwd(), p("/proc/self/fd/x"), 0o755));
    let listing = s.step(sys::openat(
        cwd(),
        p("/proc/self/fd"),
        RDONLY | DIRECTORY,
        0,
    ));
    s.step(sys::close(listing));
    s.step(sys::close(fd));
    let meminfo = s.step(sys::openat(cwd(), p("/proc/meminfo"), RDONLY, 0));
    s.expect(
        sys::read(meminfo.clone(), 9),
        Expect::Normalize(Normalizer::DEFAULT),
    );
    s.step(sys::close(meminfo));
    s.step(sys::openat(cwd(), p("/proc/meminfo"), WRONLY, 0));
    for path in [
        "/proc/uptime",
        "/proc/version",
        "/proc/stat",
        "/proc/cpuinfo",
        "/proc/self/stat",
    ] {
        let opened = s.step(sys::openat(cwd(), p(path), RDONLY, 0));
        s.step(sys::close(opened));
    }
    s.step(sys::statfs(p("/proc")));
    s.step(sys::statfs(p("/proc/self/fd")));
}

pub(super) fn mount_boundaries(s: &mut Script) {
    create(s, "f", b"x");
    s.step(sys::renameat2(cwd(), p("f"), cwd(), p("/f"), 0));
    s.step(sys::renameat2(cwd(), p("f"), cwd(), p("/dev/f"), 0));
    s.step(sys::renameat2(cwd(), p("f"), cwd(), p("/proc/f"), 0));
    s.step(sys::renameat2(cwd(), p("/etc/hostname"), cwd(), p("h"), 0));
    s.step(sys::renameat2(
        cwd(),
        p("f"),
        cwd(),
        p("/proc/f"),
        rename::RENAME_NOREPLACE,
    ));
    s.step(sys::linkat(cwd(), p("f"), cwd(), p("/proc/f"), 0));
    s.step(sys::linkat(cwd(), p("/etc/hostname"), cwd(), p("h"), 0));
    s.step(sys::linkat(cwd(), p("f"), cwd(), p("/dev/null"), 0));
    s.step(sys::renameat2(
        cwd(),
        p("/dev/null"),
        cwd(),
        p("/dev/zero"),
        rename::RENAME_EXCHANGE,
    ));
    s.step(sys::mkdirat(cwd(), p("/proc/x"), 0o755));
    s.step(sys::mkdirat(cwd(), p("/proc/self"), 0o755));
    s.step(sys::unlinkat(cwd(), p("/proc/self/stat"), 0));
    s.step(sys::renameat2(
        cwd(),
        p("/proc/self/stat"),
        cwd(),
        p("/proc/self/x"),
        0,
    ));
    s.step(sys::unlinkat(cwd(), p("/tmp"), at::AT_REMOVEDIR));
    s.step(sys::statx(cwd(), p("."), 0, statx::STATX_BASIC_STATS));
    s.expect(
        sys::fstatat(cwd(), p("/proc/self"), 0),
        Expect::Normalize(Normalizer::RETURN_ONLY),
    );
    s.step(sys::chdir(p("/tmp/..")));
    s.step(sys::getcwd(64));
    s.step(sys::chdir(root("")));
}
