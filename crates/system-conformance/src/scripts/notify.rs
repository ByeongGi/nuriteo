//! inotify: watch management, event records for every kind of change, and queue limits.

use system_core::abi::{at, epoll, fcntl, inotify as ev, ioctl, open, rename};

use crate::script::{Arg, Expect, Normalizer, Script, TaskLabel, cwd, p, sys};

const ALL: u32 = ev::IN_ALL_EVENTS;
const NONBLOCK: u32 = ev::IN_NONBLOCK;

/// Reads the queued events of a non-blocking instance and compares them record by record.
fn events(s: &mut Script, fd: &Arg) {
    s.expect(
        sys::read(fd.clone(), 4096),
        Expect::Normalize(Normalizer::INOTIFY),
    );
}

fn file(s: &mut Script, path: &str, flags: u32) -> Arg {
    s.step(sys::openat(cwd(), p(path), flags, 0o644))
}

pub(super) fn inotify_watches(s: &mut Script) {
    s.step(sys::inotify_init1(0x1));
    let fd = s.step(sys::inotify_init1(NONBLOCK | ev::IN_CLOEXEC));
    s.step(sys::fcntl(fd.clone(), fcntl::F_GETFL, 0));
    s.step(sys::fcntl(fd.clone(), fcntl::F_GETFD, 0));
    s.step(sys::fstat(fd.clone()));
    s.step(sys::readlinkat(cwd(), p("/proc/self/fd/0"), 64));
    s.step(sys::mkdirat(cwd(), p("d"), 0o755));
    let plain = file(s, "d/f", open::O_CREAT | open::O_WRONLY);
    s.step(sys::inotify_add_watch(Arg::Int(99), p("d"), ALL));
    s.step(sys::inotify_add_watch(plain.clone(), p("d"), ALL));
    s.step(sys::inotify_add_watch(fd.clone(), p("missing"), ALL));
    s.step(sys::inotify_add_watch(
        fd.clone(),
        p("d/f"),
        ALL | ev::IN_ONLYDIR,
    ));
    s.step(sys::inotify_add_watch(
        fd.clone(),
        p("d"),
        ALL | ev::IN_MASK_ADD | ev::IN_MASK_CREATE,
    ));
    s.step(sys::inotify_add_watch(fd.clone(), p("d"), 0));
    s.step(sys::inotify_add_watch(fd.clone(), p("d"), ev::IN_ONLYDIR));
    s.step(sys::inotify_add_watch(fd.clone(), p("d"), ev::IN_CREATE));
    s.step(sys::inotify_add_watch(
        fd.clone(),
        p("d"),
        ev::IN_DELETE | ev::IN_MASK_CREATE,
    ));
    s.step(sys::inotify_add_watch(
        fd.clone(),
        p("d/"),
        ev::IN_DELETE | ev::IN_MASK_ADD,
    ));
    let dir = s.step(sys::inotify_add_watch(fd.clone(), p("d/f"), ALL));
    s.step(sys::symlinkat(p("f"), cwd(), p("d/link")));
    s.step(sys::inotify_add_watch(
        fd.clone(),
        p("d/link"),
        ev::IN_ATTRIB | ev::IN_DONT_FOLLOW,
    ));
    s.step(sys::inotify_add_watch(
        fd.clone(),
        p("d/link"),
        ev::IN_ATTRIB,
    ));
    s.step(sys::fchmodat(cwd(), p("d/f"), 0o200));
    s.step(sys::inotify_add_watch(fd.clone(), p("d/f"), ALL));
    s.step(sys::fchmodat(cwd(), p("d/f"), 0o644));
    events(s, &fd);
    s.step(sys::inotify_rm_watch(fd.clone(), Arg::Int(77)));
    s.step(sys::inotify_rm_watch(plain.clone(), dir.clone()));
    s.step(sys::inotify_rm_watch(fd.clone(), dir.clone()));
    s.step(sys::inotify_rm_watch(fd.clone(), dir));
    s.step(sys::ioctl(fd.clone(), ioctl::FIONREAD, Arg::Out(4)));
    s.step(sys::read(fd.clone(), 15));
    events(s, &fd);
    events(s, &fd);
    s.step(sys::write(fd.clone(), b"x"));
    s.step(sys::lseek(fd.clone(), 0, 0));
    s.step(sys::pread(fd.clone(), 64, 0));
    s.step(sys::close(plain));
    s.step(sys::close(fd));
}

pub(super) fn inotify_file_events(s: &mut Script) {
    let fd = s.step(sys::inotify_init1(NONBLOCK));
    s.step(sys::mkdirat(cwd(), p("d"), 0o755));
    s.step(sys::inotify_add_watch(fd.clone(), p("d"), ALL));
    let w = file(s, "d/f", open::O_CREAT | open::O_WRONLY);
    events(s, &fd);
    s.step(sys::inotify_add_watch(fd.clone(), p("d/f"), ALL));
    s.step(sys::write(w.clone(), b"hello"));
    s.step(sys::write(w.clone(), b"again"));
    s.step(sys::write(w.clone(), b""));
    s.step(sys::ftruncate(w.clone(), 2));
    s.step(sys::close(w));
    events(s, &fd);
    let r = file(s, "d/f", open::O_RDONLY);
    s.step(sys::read(r.clone(), 3));
    s.step(sys::read(r.clone(), 3));
    s.step(sys::pread(r.clone(), 10, 9));
    s.step(sys::close(r));
    events(s, &fd);
    let t = file(s, "d/f", open::O_WRONLY | open::O_TRUNC);
    s.step(sys::close(t));
    let rw = file(s, "d/f", open::O_RDWR | open::O_APPEND);
    s.step(sys::writev(rw.clone(), &[b"ab", b"cd"]));
    s.step(sys::close(rw));
    events(s, &fd);
    s.step(sys::fchmodat(cwd(), p("d/f"), 0o600));
    s.step(sys::fchownat(cwd(), p("d/f"), -1, -1, 0));
    events(s, &fd);
    s.step(sys::utimensat(cwd(), p("d/f"), None, 0));
    s.step(sys::utimensat(
        cwd(),
        p("d/f"),
        Some([
            super::ts(1, 0),
            super::ts(0, system_core::abi::utime::UTIME_OMIT),
        ]),
        0,
    ));
    s.step(sys::utimensat(
        cwd(),
        p("d/f"),
        Some([
            super::ts(0, system_core::abi::utime::UTIME_OMIT),
            super::ts(2, 0),
        ]),
        0,
    ));
    events(s, &fd);
    s.step(sys::mkdirat(cwd(), p("d/sub"), 0o755));
    let sub = file(s, "d/sub", open::O_RDONLY | open::O_DIRECTORY);
    s.step(sys::getdents(sub.clone(), 512));
    s.step(sys::close(sub));
    let own = file(s, "d", open::O_RDONLY | open::O_DIRECTORY);
    s.step(sys::getdents(own.clone(), 512));
    s.step(sys::close(own));
    s.step(sys::symlinkat(p("f"), cwd(), p("d/l")));
    s.step(sys::openat(cwd(), p("d/f"), open::O_PATH, 0));
    events(s, &fd);
    s.step(sys::close(fd));
}

pub(super) fn inotify_moves_and_deletes(s: &mut Script) {
    let fd = s.step(sys::inotify_init1(NONBLOCK));
    s.step(sys::mkdirat(cwd(), p("a"), 0o755));
    s.step(sys::mkdirat(cwd(), p("b"), 0o755));
    s.step(sys::mkdirat(cwd(), p("c"), 0o755));
    for name in ["a/f", "a/g", "a/h", "b/t", "a/x"] {
        let fd = file(s, name, open::O_CREAT | open::O_WRONLY);
        s.step(sys::close(fd));
    }
    s.step(sys::inotify_add_watch(fd.clone(), p("a"), ALL));
    s.step(sys::inotify_add_watch(fd.clone(), p("b"), ALL));
    s.step(sys::inotify_add_watch(fd.clone(), p("a/f"), ALL));
    s.step(sys::inotify_add_watch(fd.clone(), p("b/t"), ALL));
    s.step(sys::renameat2(cwd(), p("a/f"), cwd(), p("a/f2"), 0));
    events(s, &fd);
    s.step(sys::renameat2(cwd(), p("a/f2"), cwd(), p("b/f3"), 0));
    events(s, &fd);
    s.step(sys::renameat2(cwd(), p("b/f3"), cwd(), p("c/f4"), 0));
    s.step(sys::renameat2(cwd(), p("a/g"), cwd(), p("b/t"), 0));
    events(s, &fd);
    s.step(sys::renameat2(
        cwd(),
        p("a/h"),
        cwd(),
        p("b/t"),
        rename::RENAME_EXCHANGE,
    ));
    s.step(sys::renameat2(cwd(), p("a/x"), cwd(), p("a/sub"), 0));
    s.step(sys::mkdirat(cwd(), p("a/dir"), 0o755));
    s.step(sys::renameat2(cwd(), p("a/dir"), cwd(), p("b/dir"), 0));
    events(s, &fd);
    s.step(sys::inotify_add_watch(fd.clone(), p("c/f4"), ALL));
    s.step(sys::unlinkat(cwd(), p("c/f4"), 0));
    s.step(sys::inotify_add_watch(fd.clone(), p("b/t"), ALL));
    s.step(sys::linkat(cwd(), p("b/t"), cwd(), p("a/link"), 0));
    s.step(sys::unlinkat(cwd(), p("b/t"), 0));
    events(s, &fd);
    let open = file(s, "a/link", open::O_WRONLY);
    s.step(sys::unlinkat(cwd(), p("a/link"), 0));
    s.step(sys::write(open.clone(), b"ghost"));
    events(s, &fd);
    s.step(sys::close(open));
    events(s, &fd);
    s.step(sys::inotify_add_watch(fd.clone(), p("b/dir"), ALL));
    s.step(sys::mkdirat(cwd(), p("b/dir/inner"), 0o755));
    s.step(sys::renameat2(
        cwd(),
        p("b/dir/inner"),
        cwd(),
        p("b/dir/moved"),
        0,
    ));
    s.step(sys::unlinkat(cwd(), p("b/dir/moved"), at::AT_REMOVEDIR));
    s.step(sys::unlinkat(cwd(), p("b/dir"), at::AT_REMOVEDIR));
    events(s, &fd);
    s.step(sys::mkdirat(cwd(), p("b/e"), 0o755));
    s.step(sys::renameat2(cwd(), p("a/sub"), cwd(), p("b/e"), 0));
    s.step(sys::mkdirat(cwd(), p("b/e2"), 0o755));
    s.step(sys::inotify_add_watch(fd.clone(), p("b/e2"), ALL));
    s.step(sys::mkdirat(cwd(), p("b/e3"), 0o755));
    s.step(sys::renameat2(cwd(), p("b/e3"), cwd(), p("b/e2"), 0));
    events(s, &fd);
    s.step(sys::unlinkat(cwd(), p("b/e2"), at::AT_REMOVEDIR));
    s.step(sys::unlinkat(cwd(), p("b/e"), at::AT_REMOVEDIR));
    s.step(sys::unlinkat(cwd(), p("b"), at::AT_REMOVEDIR));
    events(s, &fd);
    s.step(sys::close(fd));
}

pub(super) fn inotify_watch_flags(s: &mut Script) {
    let fd = s.step(sys::inotify_init1(NONBLOCK));
    s.step(sys::mkdirat(cwd(), p("d"), 0o755));
    let w = file(s, "d/f", open::O_CREAT | open::O_WRONLY);
    s.step(sys::inotify_add_watch(
        fd.clone(),
        p("d"),
        ev::IN_MODIFY | ev::IN_EXCL_UNLINK,
    ));
    s.step(sys::write(w.clone(), b"seen"));
    s.step(sys::unlinkat(cwd(), p("d/f"), 0));
    s.step(sys::write(w.clone(), b"hidden"));
    s.step(sys::close(w));
    events(s, &fd);
    s.step(sys::inotify_add_watch(
        fd.clone(),
        p("d"),
        ev::IN_CREATE | ev::IN_ONESHOT,
    ));
    let one = file(s, "d/one", open::O_CREAT | open::O_WRONLY);
    let two = file(s, "d/two", open::O_CREAT | open::O_WRONLY);
    events(s, &fd);
    s.step(sys::inotify_add_watch(
        fd.clone(),
        p("d"),
        ev::IN_CLOSE_WRITE,
    ));
    s.step(sys::inotify_add_watch(
        fd.clone(),
        p("d"),
        ev::IN_DELETE | ev::IN_MASK_ADD,
    ));
    s.step(sys::close(one));
    s.step(sys::unlinkat(cwd(), p("d/one"), 0));
    s.step(sys::inotify_add_watch(fd.clone(), p("d"), ev::IN_ATTRIB));
    s.step(sys::close(two));
    s.step(sys::fchmodat(cwd(), p("d/two"), 0o600));
    events(s, &fd);
    s.step(sys::close(fd));
}

/// Two watches see each write, so nothing merges and the queue overflows after
/// `max_queued_events` (16384) events.
pub(super) fn inotify_overflow(s: &mut Script) {
    let fd = s.step(sys::inotify_init1(NONBLOCK));
    s.step(sys::mkdirat(cwd(), p("d"), 0o755));
    let w = file(s, "d/f", open::O_CREAT | open::O_WRONLY);
    s.step(sys::inotify_add_watch(fd.clone(), p("d"), ev::IN_MODIFY));
    s.step(sys::inotify_add_watch(fd.clone(), p("d/f"), ev::IN_MODIFY));
    for _ in 0..8193 {
        s.expect(sys::write(w.clone(), b"x"), Expect::Ignore);
    }
    s.step(sys::ioctl(fd.clone(), ioctl::FIONREAD, Arg::Out(4)));
    for _ in 0..4 {
        s.expect(
            sys::read(fd.clone(), 65536),
            Expect::Normalize(Normalizer::RETURN_ONLY),
        );
    }
    events(s, &fd);
    s.step(sys::write(w.clone(), b"x"));
    events(s, &fd);
    s.step(sys::close(w));
    s.step(sys::close(fd));
}

pub(super) fn inotify_blocking_read(s: &mut Script) {
    let fd = s.step(sys::inotify_init1(0));
    s.step(sys::mkdirat(cwd(), p("d"), 0o755));
    s.step(sys::inotify_add_watch(fd.clone(), p("d"), ev::IN_CREATE));
    let ep = s.step(sys::epoll_create1(0));
    s.step(sys::epoll_ctl(
        ep.clone(),
        epoll::EPOLL_CTL_ADD,
        fd.clone(),
        Some((epoll::EPOLLIN | epoll::EPOLLET, 7)),
    ));
    s.step(sys::epoll_wait(ep.clone(), 4, 0));
    let read = s.steps.len();
    s.step_with(
        TaskLabel(1),
        sys::read(fd.clone(), 4096),
        Expect::BlocksUntil {
            until: read + 1,
            then: Normalizer::INOTIFY,
        },
    );
    let created = file(s, "d/new", open::O_CREAT | open::O_WRONLY);
    s.step(sys::close(created));
    let late = file(s, "d/late", open::O_CREAT | open::O_WRONLY);
    s.step(sys::epoll_wait(ep.clone(), 4, 0));
    s.step(sys::epoll_wait(ep.clone(), 4, 0));
    s.step(sys::ioctl(fd.clone(), ioctl::FIONREAD, Arg::Out(4)));
    s.expect(
        sys::read(fd.clone(), 4096),
        Expect::Normalize(Normalizer::INOTIFY),
    );
    s.step(sys::close(late));
    s.step(sys::close(ep));
    s.step(sys::close(fd));
}
