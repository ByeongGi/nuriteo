//! Scripts for `statx`, `statfs`, ownership, and access checks.

use system_core::abi::{at, statx};

use super::{CREAT, RDONLY, WRONLY, create};
use crate::script::{Arg, Script, cwd, p, sys};

pub(super) fn symlink_blocks(s: &mut Script) {
    for len in [1, 59, 60, 127, 128, 4095] {
        let name = format!("l{len}");
        s.step(sys::symlinkat(p(&"t".repeat(len)), cwd(), p(&name)));
        s.step(sys::fstatat(cwd(), p(&name), at::AT_SYMLINK_NOFOLLOW));
        s.step(sys::statx(
            cwd(),
            p(&name),
            at::AT_SYMLINK_NOFOLLOW,
            statx::STATX_BASIC_STATS,
        ));
    }
}

pub(super) fn statx_variants(s: &mut Script) {
    create(s, "f", b"12345");
    s.step(sys::mkdirat(cwd(), p("d"), 0o750));
    s.step(sys::symlinkat(p("f"), cwd(), p("l")));
    for mask in [
        statx::STATX_BASIC_STATS,
        0,
        statx::STATX_BASIC_STATS | statx::STATX_BTIME,
        0xfff,
        statx::STATX_TYPE | statx::STATX_SIZE,
    ] {
        s.step(sys::statx(cwd(), p("f"), 0, mask));
    }
    s.step(sys::statx(cwd(), p("d"), 0, statx::STATX_BASIC_STATS));
    s.step(sys::statx(cwd(), p("l"), 0, statx::STATX_BASIC_STATS));
    s.step(sys::statx(
        cwd(),
        p("l"),
        at::AT_SYMLINK_NOFOLLOW,
        statx::STATX_BASIC_STATS,
    ));
    s.step(sys::statx(cwd(), p("missing"), 0, statx::STATX_BASIC_STATS));
    s.step(sys::statx(cwd(), p("f/"), 0, statx::STATX_BASIC_STATS));
    s.step(sys::statx(cwd(), p("f"), 0, statx::STATX__RESERVED));
    s.step(sys::statx(
        cwd(),
        p("f"),
        at::AT_STATX_FORCE_SYNC | at::AT_STATX_DONT_SYNC,
        statx::STATX_BASIC_STATS,
    ));
    s.step(sys::statx(
        cwd(),
        p("f"),
        at::AT_STATX_FORCE_SYNC,
        statx::STATX_BASIC_STATS,
    ));
    s.step(sys::statx(
        cwd(),
        p("f"),
        at::AT_STATX_DONT_SYNC,
        statx::STATX_BASIC_STATS,
    ));
    s.step(sys::statx(cwd(), p("f"), 0x1, statx::STATX_BASIC_STATS));
    s.step(sys::statx(
        cwd(),
        p("f"),
        at::AT_REMOVEDIR,
        statx::STATX_BASIC_STATS,
    ));
    s.step(sys::statx(cwd(), p(""), 0, statx::STATX_BASIC_STATS));
    s.step(sys::statx(
        cwd(),
        p(""),
        at::AT_EMPTY_PATH,
        statx::STATX_BASIC_STATS,
    ));
    s.step(sys::statx(
        cwd(),
        Arg::Null,
        at::AT_EMPTY_PATH,
        statx::STATX_BASIC_STATS,
    ));
    s.step(sys::statx(cwd(), Arg::Null, 0, statx::STATX_BASIC_STATS));
    let fd = s.step(sys::openat(cwd(), p("f"), RDONLY, 0));
    s.step(sys::statx(
        fd.clone(),
        p(""),
        at::AT_EMPTY_PATH,
        statx::STATX_BASIC_STATS,
    ));
    s.step(sys::statx(
        fd.clone(),
        Arg::Null,
        at::AT_EMPTY_PATH,
        statx::STATX_BASIC_STATS,
    ));
    s.step(sys::statx(fd.clone(), p("x"), 0, statx::STATX_BASIC_STATS));
    s.step(sys::close(fd));
    s.step(sys::fstatat(cwd(), p("f"), at::AT_STATX_FORCE_SYNC));
    s.step(sys::fstatat(cwd(), p("f"), at::AT_STATX_DONT_SYNC));
    s.step(sys::fstatat(cwd(), p("f"), at::AT_NO_AUTOMOUNT));
    s.step(sys::statfs(p(".")));
    s.step(sys::statfs(p("f")));
    s.step(sys::statfs(p("missing")));
    s.step(sys::statfs(p("/dev/null")));
    let dir = s.step(sys::openat(cwd(), p("d"), RDONLY, 0));
    s.step(sys::fstatfs(dir.clone()));
    s.step(sys::close(dir));
    s.step(sys::fstatfs(Arg::Int(77)));
}

pub(super) fn ownership(s: &mut Script) {
    create(s, "f", b"x");
    s.step(sys::mkdirat(cwd(), p("d"), 0o755));
    s.step(sys::symlinkat(p("f"), cwd(), p("l")));
    for (owner, group) in [
        (-1, -1),
        (1000, -1),
        (-1, 1000),
        (1000, 1000),
        (0, -1),
        (-1, 0),
        (0, 0),
    ] {
        s.step(sys::fchownat(cwd(), p("f"), owner, group, 0));
    }
    s.step(sys::fchownat(cwd(), p("d"), 1000, 1000, 0));
    s.step(sys::fchownat(
        cwd(),
        p("l"),
        -1,
        1000,
        at::AT_SYMLINK_NOFOLLOW,
    ));
    s.step(sys::fchownat(cwd(), p("l"), -1, -1, at::AT_REMOVEDIR));
    s.step(sys::fchownat(cwd(), p(""), -1, -1, 0));
    s.step(sys::fchownat(cwd(), p("missing"), -1, -1, 0));
    s.step(sys::fchmodat(cwd(), p("f"), 0o6755));
    s.step(sys::fstatat(cwd(), p("f"), 0));
    s.step(sys::fchownat(cwd(), p("f"), -1, -1, 0));
    s.step(sys::fstatat(cwd(), p("f"), 0));
    s.step(sys::fchmodat(cwd(), p("f"), 0o2745));
    s.step(sys::fchownat(cwd(), p("f"), 1000, -1, 0));
    s.step(sys::fstatat(cwd(), p("f"), 0));
    s.step(sys::fchmodat(cwd(), p("d"), 0o2755));
    s.step(sys::fchownat(cwd(), p("d"), -1, -1, 0));
    s.step(sys::fstatat(cwd(), p("d"), 0));
    let fd = s.step(sys::openat(cwd(), p("f"), RDONLY, 0));
    s.step(sys::fchown(fd.clone(), -1, 1000));
    s.step(sys::fchown(fd.clone(), 0, -1));
    s.step(sys::fchownat(fd.clone(), p(""), -1, -1, at::AT_EMPTY_PATH));
    s.step(sys::close(fd));
    s.step(sys::fchown(Arg::Int(77), -1, -1));
    s.step(sys::fchownat(cwd(), p("/etc/hostname"), 0, -1, 0));
    s.step(sys::fchownat(cwd(), p("/etc/hostname"), -1, 1000, 0));
    s.step(sys::fchownat(cwd(), p("/dev/null"), 1000, -1, 0));
}

pub(super) fn access_checks(s: &mut Script) {
    create(s, "f", b"x");
    s.step(sys::fchmodat(cwd(), p("f"), 0o640));
    s.step(sys::symlinkat(p("missing"), cwd(), p("dangling")));
    for mode in [0, 2, 4, 6, 1, 7, 8] {
        s.step(sys::faccessat2(cwd(), p("f"), mode, 0));
    }
    for flags in [
        at::AT_EACCESS,
        at::AT_SYMLINK_NOFOLLOW,
        at::AT_EMPTY_PATH,
        at::AT_EACCESS | at::AT_SYMLINK_NOFOLLOW,
        at::AT_SYMLINK_FOLLOW,
        0x1,
    ] {
        s.step(sys::faccessat2(cwd(), p("f"), 4, flags));
    }
    s.step(sys::faccessat2(cwd(), p("dangling"), 0, 0));
    s.step(sys::faccessat2(
        cwd(),
        p("dangling"),
        0,
        at::AT_SYMLINK_NOFOLLOW,
    ));
    s.step(sys::faccessat2(cwd(), p(""), 0, 0));
    s.step(sys::faccessat2(cwd(), p(""), 4, at::AT_EMPTY_PATH));
    s.step(sys::faccessat(cwd(), p(""), 0));
    let fd = s.step(sys::openat(cwd(), p("f"), RDONLY, 0));
    s.step(sys::faccessat2(fd.clone(), p(""), 2, at::AT_EMPTY_PATH));
    s.step(sys::faccessat2(fd.clone(), p("x"), 0, 0));
    s.step(sys::close(fd));
    s.step(sys::faccessat2(cwd(), p("/etc/hostname"), 2, 0));
    s.step(sys::faccessat2(cwd(), p("/etc/hostname"), 4, 0));
    s.step(sys::faccessat2(cwd(), p("/proc/meminfo"), 2, 0));
    s.step(sys::faccessat2(cwd(), p("/dev/null"), 6, 0));
    let locked = s.step(sys::openat(cwd(), p("g"), CREAT | WRONLY, 0o000));
    s.step(sys::close(locked));
    s.step(sys::faccessat2(cwd(), p("g"), 0, 0));
    s.step(sys::faccessat2(cwd(), p("g"), 4, at::AT_EACCESS));
}
