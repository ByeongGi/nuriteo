//! `ppoll`, epoll, and eventfd, including waits that another task's step releases.

use system_core::abi::{epoll, eventfd, fcntl, ioctl, open, poll, seek};

use crate::script::{Arg, Expect, Normalizer, Script, TaskLabel, cwd, p, pipe_fds, sys};

const IN: u32 = epoll::EPOLLIN;
const OUT: u32 = epoll::EPOLLOUT;
const ADD: u32 = epoll::EPOLL_CTL_ADD;
const MOD: u32 = epoll::EPOLL_CTL_MOD;
const DEL: u32 = epoll::EPOLL_CTL_DEL;

fn other() -> TaskLabel {
    TaskLabel(1)
}

/// Expects the step after this one, plus `later`, to release it.
fn blocks(s: &Script, later: usize) -> Expect {
    Expect::BlocksUntil {
        until: s.steps.len() + 1 + later,
        then: Normalizer::DEFAULT,
    }
}

pub(super) fn ppoll_basics(s: &mut Script) {
    let pipe = s.step(sys::pipe2(open::O_NONBLOCK));
    let (r, w) = pipe_fds(&pipe);
    let both = [(r.clone(), poll::POLLIN), (w.clone(), poll::POLLOUT)];
    s.step(sys::ppoll(&both, Some(0)));
    s.step(sys::write(w.clone(), b"x"));
    s.step(sys::ppoll(&both, Some(0)));
    s.step(sys::ppoll(
        &[(r.clone(), poll::POLLIN | poll::POLLRDNORM | poll::POLLPRI)],
        Some(0),
    ));
    s.step(sys::ppoll(&[(w.clone(), poll::POLLIN)], Some(0)));
    let file = s.step(sys::openat(
        cwd(),
        p("f"),
        open::O_CREAT | open::O_RDWR,
        0o644,
    ));
    s.step(sys::ppoll(
        &[(file.clone(), poll::POLLIN | poll::POLLOUT | poll::POLLPRI)],
        None,
    ));
    s.step(sys::ppoll(
        &[(Arg::Int(-1), poll::POLLIN), (Arg::Int(99), poll::POLLIN)],
        None,
    ));
    s.step(sys::ppoll(&[], Some(0)));
    s.step(sys::ppoll(&[(r.clone(), poll::POLLIN)], Some(-1)));
    s.step(sys::ppoll(&[(r.clone(), 0)], Some(0)));
    s.step(sys::read(r.clone(), 4));
    s.step(sys::ppoll(&[(r.clone(), poll::POLLIN)], Some(20_000_000)));
    s.step(sys::close(w.clone()));
    s.step(sys::ppoll(&[(r.clone(), poll::POLLIN)], None));
    s.step(sys::ppoll(&[(r.clone(), 0)], None));
    s.step(sys::close(r));
    let pipe = s.step(sys::pipe2(0));
    let (r, w) = pipe_fds(&pipe);
    s.step(sys::close(r));
    s.step(sys::ppoll(&[(w.clone(), poll::POLLOUT)], None));
    s.step(sys::close(w));
    s.step(sys::close(file));
    s.step(sys::ppoll(&vec![(Arg::Int(-1), 0); 1025], Some(0)));
}

pub(super) fn ppoll_blocks_until_write(s: &mut Script) {
    let pipe = s.step(sys::pipe2(open::O_NONBLOCK));
    let (r, w) = pipe_fds(&pipe);
    let expect = blocks(s, 0);
    s.step_with(
        other(),
        sys::ppoll(&[(r.clone(), poll::POLLIN)], None),
        expect,
    );
    s.step(sys::write(w.clone(), b"wake"));
    s.step(sys::write(w.clone(), &vec![0; 65_536]));
    let expect = blocks(s, 0);
    s.step_with(
        other(),
        sys::ppoll(&[(w.clone(), poll::POLLOUT)], None),
        expect,
    );
    s.step(sys::read(r.clone(), 4096));
    s.step(sys::close(r));
    s.step(sys::close(w));
}

pub(super) fn epoll_basics(s: &mut Script) {
    let ep = s.step(sys::epoll_create1(0));
    let cloexec = s.step(sys::epoll_create1(epoll::EPOLL_CLOEXEC));
    s.step(sys::fcntl(cloexec.clone(), fcntl::F_GETFD, 0));
    s.step(sys::fcntl(ep.clone(), fcntl::F_GETFL, 0));
    s.step(sys::epoll_create1(1));
    s.step(sys::fstat(ep.clone()));
    s.step(sys::fstatfs(ep.clone()));
    s.step(sys::readlinkat(cwd(), p("/proc/self/fd/0"), 64));
    s.step(sys::read(ep.clone(), 8));
    s.step(sys::write(ep.clone(), b"12345678"));
    s.step(sys::lseek(ep.clone(), 0, seek::SEEK_CUR));
    s.step(sys::ioctl(ep.clone(), ioctl::FIONREAD, Arg::Out(4)));
    s.step(sys::openat(cwd(), p("/proc/self/fd/0"), open::O_RDONLY, 0));
    let pipe = s.step(sys::pipe2(open::O_NONBLOCK));
    let (r, w) = pipe_fds(&pipe);
    let file = s.step(sys::openat(
        cwd(),
        p("f"),
        open::O_CREAT | open::O_RDWR,
        0o644,
    ));
    s.step(sys::epoll_ctl(ep.clone(), ADD, file.clone(), Some((IN, 9))));
    s.step(sys::epoll_ctl(ep.clone(), ADD, r.clone(), Some((IN, 1))));
    s.step(sys::epoll_ctl(ep.clone(), ADD, r.clone(), Some((IN, 1))));
    s.step(sys::epoll_ctl(ep.clone(), MOD, w.clone(), Some((OUT, 2))));
    s.step(sys::epoll_ctl(ep.clone(), DEL, w.clone(), None));
    s.step(sys::epoll_ctl(r.clone(), ADD, w.clone(), Some((OUT, 2))));
    s.step(sys::epoll_ctl(ep.clone(), ADD, ep.clone(), Some((IN, 2))));
    s.step(sys::epoll_ctl(ep.clone(), ADD, w.clone(), None));
    s.step(sys::epoll_ctl(ep.clone(), 99, w.clone(), Some((OUT, 2))));
    s.step(sys::epoll_ctl(ep.clone(), 99, w.clone(), None));
    s.step(sys::epoll_ctl(Arg::Int(77), ADD, w.clone(), Some((OUT, 2))));
    s.step(sys::epoll_ctl(
        ep.clone(),
        ADD,
        Arg::Int(77),
        Some((OUT, 2)),
    ));
    s.step(sys::epoll_ctl(
        ep.clone(),
        ADD,
        w.clone(),
        Some((OUT | epoll::EPOLLEXCLUSIVE | epoll::EPOLLRDNORM, 2)),
    ));
    s.step(sys::epoll_ctl(
        ep.clone(),
        ADD,
        cloexec.clone(),
        Some((IN | epoll::EPOLLEXCLUSIVE, 2)),
    ));
    s.step(sys::epoll_ctl(
        ep.clone(),
        ADD,
        w.clone(),
        Some((OUT | epoll::EPOLLEXCLUSIVE, 2)),
    ));
    s.step(sys::epoll_ctl(ep.clone(), MOD, w.clone(), Some((OUT, 3))));
    s.step(sys::epoll_ctl(
        ep.clone(),
        MOD,
        r.clone(),
        Some((IN | epoll::EPOLLEXCLUSIVE, 1)),
    ));
    s.step(sys::epoll_wait(ep.clone(), 0, 0));
    s.step(sys::epoll_wait(ep.clone(), 4, 0));
    s.step(sys::write(w.clone(), b"data"));
    s.step(sys::epoll_wait(ep.clone(), 4, 0));
    s.step(sys::epoll_wait(ep.clone(), 1, 0));
    s.step(sys::epoll_wait(file.clone(), 4, 0));
    s.step(sys::epoll_ctl(
        ep.clone(),
        MOD,
        r.clone(),
        Some((IN | epoll::EPOLLRDNORM | epoll::EPOLLRDHUP, 5)),
    ));
    s.step(sys::epoll_wait(ep.clone(), 4, 0));
    s.step(sys::epoll_ctl(ep.clone(), DEL, r.clone(), Some((0, 0))));
    s.step(sys::epoll_ctl(ep.clone(), DEL, r.clone(), None));
    s.step(sys::epoll_pwait2(ep.clone(), 4, Some(0)));
    s.step(sys::epoll_pwait2(ep.clone(), 4, Some(-1)));
    s.step(sys::epoll_pwait2(ep.clone(), 4, Some(20_000_000)));
    s.step(sys::epoll_wait(ep.clone(), 4, 20));
    for fd in [r, w, file, cloexec, ep] {
        s.step(sys::close(fd));
    }
}

pub(super) fn epoll_level_edge_oneshot(s: &mut Script) {
    let ep = s.step(sys::epoll_create1(0));
    let level = s.step(sys::pipe2(open::O_NONBLOCK));
    let (lr, lw) = pipe_fds(&level);
    let edge = s.step(sys::pipe2(open::O_NONBLOCK));
    let (er, ew) = pipe_fds(&edge);
    let once = s.step(sys::pipe2(open::O_NONBLOCK));
    let (or, ow) = pipe_fds(&once);
    s.step(sys::write(ew.clone(), b"before"));
    s.step(sys::epoll_ctl(ep.clone(), ADD, lr.clone(), Some((IN, 1))));
    s.step(sys::epoll_ctl(
        ep.clone(),
        ADD,
        er.clone(),
        Some((IN | epoll::EPOLLET, 2)),
    ));
    s.step(sys::epoll_ctl(
        ep.clone(),
        ADD,
        or.clone(),
        Some((IN | epoll::EPOLLONESHOT, 3)),
    ));
    s.step(sys::epoll_ctl(
        ep.clone(),
        ADD,
        ew.clone(),
        Some((OUT | epoll::EPOLLET, 4)),
    ));
    s.step(sys::epoll_wait(ep.clone(), 8, 0));
    s.step(sys::epoll_wait(ep.clone(), 8, 0));
    s.step(sys::write(lw.clone(), b"l"));
    s.step(sys::write(ow.clone(), b"o"));
    s.step(sys::epoll_wait(ep.clone(), 8, 0));
    s.step(sys::epoll_wait(ep.clone(), 8, 0));
    s.step(sys::write(ew.clone(), b"again"));
    s.step(sys::write(ow.clone(), b"o"));
    s.step(sys::epoll_wait(ep.clone(), 8, 0));
    s.step(sys::epoll_wait(ep.clone(), 8, 0));
    s.step(sys::read(er.clone(), 3));
    s.step(sys::epoll_wait(ep.clone(), 8, 0));
    s.step(sys::epoll_ctl(
        ep.clone(),
        MOD,
        or.clone(),
        Some((IN | epoll::EPOLLONESHOT, 3)),
    ));
    s.step(sys::epoll_wait(ep.clone(), 8, 0));
    s.step(sys::epoll_wait(ep.clone(), 8, 0));
    s.step(sys::epoll_ctl(
        ep.clone(),
        MOD,
        er.clone(),
        Some((IN | epoll::EPOLLET, 2)),
    ));
    s.step(sys::epoll_wait(ep.clone(), 8, 0));
    s.step(sys::write(ew.clone(), &vec![0; 65_536]));
    s.step(sys::epoll_wait(ep.clone(), 8, 0));
    s.step(sys::read(er.clone(), 1000));
    s.step(sys::epoll_wait(ep.clone(), 8, 0));
    s.step(sys::read(er.clone(), 4096));
    s.step(sys::epoll_wait(ep.clone(), 8, 0));
    s.step(sys::close(lw.clone()));
    s.step(sys::epoll_wait(ep.clone(), 8, 0));
    for fd in [lr, lw, er, ew, or, ow, ep] {
        s.expect(sys::close(fd), Expect::Ignore);
    }
}

pub(super) fn epoll_close_while_watched(s: &mut Script) {
    let ep = s.step(sys::epoll_create1(0));
    s.step(sys::epoll_wait(ep.clone(), 4, 20));
    let pipe = s.step(sys::pipe2(open::O_NONBLOCK));
    let (r, w) = pipe_fds(&pipe);
    let copy = s.step(sys::dup(r.clone()));
    s.step(sys::epoll_ctl(ep.clone(), ADD, r.clone(), Some((IN, 1))));
    s.step(sys::write(w.clone(), b"x"));
    s.step(sys::close(r.clone()));
    s.step(sys::epoll_wait(ep.clone(), 4, 0));
    s.step(sys::epoll_ctl(ep.clone(), DEL, r.clone(), None));
    s.step(sys::epoll_ctl(ep.clone(), ADD, copy.clone(), Some((IN, 2))));
    s.step(sys::close(copy.clone()));
    s.step(sys::epoll_wait(ep.clone(), 4, 0));
    s.step(sys::write(w.clone(), b"x"));
    let again = s.step(sys::pipe2(open::O_NONBLOCK));
    let (r2, w2) = pipe_fds(&again);
    s.step(sys::epoll_ctl(ep.clone(), ADD, r2.clone(), Some((IN, 3))));
    s.step(sys::write(w2.clone(), b"y"));
    s.step(sys::epoll_wait(ep.clone(), 4, 0));
    for fd in [w, r2, w2, ep] {
        s.step(sys::close(fd));
    }
}

/// Items join the ready list when their file wakes, not when a wait looks: a file that became
/// ready with no wait in progress reports before one `EPOLL_CTL_ADD` found ready later.
pub(super) fn epoll_ready_order(s: &mut Script) {
    let ep = s.step(sys::epoll_create1(0));
    let mut ends = Vec::new();
    for _ in 0..4 {
        let pipe = s.step(sys::pipe2(open::O_NONBLOCK));
        ends.push(pipe_fds(&pipe));
    }
    let [(ar, aw), (br, bw), (cr, cw), (dr, dw)] = <[_; 4]>::try_from(ends).expect("four pipes");
    s.step(sys::epoll_ctl(ep.clone(), ADD, ar.clone(), Some((IN, 1))));
    s.step(sys::epoll_ctl(ep.clone(), ADD, cr.clone(), Some((IN, 3))));
    s.step(sys::epoll_ctl(
        ep.clone(),
        ADD,
        dr.clone(),
        Some((IN | epoll::EPOLLET, 4)),
    ));
    s.step(sys::write(cw.clone(), b"c"));
    s.step(sys::write(dw.clone(), b"d"));
    s.step(sys::write(aw.clone(), b"a"));
    s.step(sys::write(bw.clone(), b"b"));
    s.step(sys::epoll_ctl(ep.clone(), ADD, br.clone(), Some((IN, 2))));
    s.step(sys::epoll_wait(ep.clone(), 8, 0));
    s.step(sys::epoll_wait(ep.clone(), 1, 0));
    s.step(sys::read(cr.clone(), 8));
    s.step(sys::write(dw.clone(), b"d"));
    s.step(sys::write(cw.clone(), b"c"));
    s.step(sys::epoll_wait(ep.clone(), 8, 0));
    s.step(sys::epoll_wait(ep.clone(), 8, 0));
    for fd in [ar, aw, br, bw, cr, cw, dr, dw, ep] {
        s.step(sys::close(fd));
    }
}

pub(super) fn epoll_blocks_until_write(s: &mut Script) {
    let ep = s.step(sys::epoll_create1(0));
    let pipe = s.step(sys::pipe2(open::O_NONBLOCK));
    let (r, w) = pipe_fds(&pipe);
    s.step(sys::epoll_ctl(ep.clone(), ADD, r.clone(), Some((IN, 7))));
    let expect = blocks(s, 0);
    s.step_with(other(), sys::epoll_wait(ep.clone(), 4, -1), expect);
    s.step(sys::write(w.clone(), b"go"));
    let expect = blocks(s, 1);
    s.step_with(other(), sys::epoll_pwait2(ep.clone(), 4, None), expect);
    s.step(sys::read(r.clone(), 2));
    s.step(sys::epoll_ctl(
        ep.clone(),
        MOD,
        r.clone(),
        Some((IN | OUT, 8)),
    ));
    let inner = s.step(sys::epoll_create1(0));
    s.step(sys::epoll_ctl(
        inner.clone(),
        ADD,
        w.clone(),
        Some((OUT, 9)),
    ));
    let outer = s.step(sys::epoll_create1(0));
    s.step(sys::epoll_ctl(
        outer.clone(),
        ADD,
        inner.clone(),
        Some((IN, 10)),
    ));
    s.step(sys::epoll_ctl(
        inner.clone(),
        ADD,
        outer.clone(),
        Some((IN, 11)),
    ));
    s.step(sys::epoll_wait(outer.clone(), 4, 0));
    s.step(sys::ppoll(&[(inner.clone(), poll::POLLIN)], Some(0)));
    s.step(sys::epoll_ctl(inner.clone(), DEL, w.clone(), None));
    s.step(sys::epoll_wait(outer.clone(), 4, 0));
    s.step(sys::epoll_ctl(
        inner.clone(),
        ADD,
        r.clone(),
        Some((IN, 12)),
    ));
    let expect = blocks(s, 0);
    s.step_with(other(), sys::epoll_wait(outer.clone(), 4, -1), expect);
    s.step(sys::write(w.clone(), b"nested"));
    for fd in [r, w, ep, inner, outer] {
        s.step(sys::close(fd));
    }
}

pub(super) fn eventfd_counters(s: &mut Script) {
    let fd = s.step(sys::eventfd2(3, 0));
    s.step(sys::fcntl(fd.clone(), fcntl::F_GETFL, 0));
    s.step(sys::fstat(fd.clone()));
    s.step(sys::fstatfs(fd.clone()));
    s.step(sys::readlinkat(cwd(), p("/proc/self/fd/0"), 64));
    s.step(sys::lseek(fd.clone(), 0, seek::SEEK_CUR));
    s.step(sys::ioctl(fd.clone(), ioctl::FIONREAD, Arg::Out(4)));
    s.step(sys::read(fd.clone(), 8));
    s.step(sys::read(fd.clone(), 4));
    s.step(sys::write(fd.clone(), &[1, 0, 0, 0]));
    s.step(sys::write_u64(fd.clone(), 5));
    s.step(sys::write_u64(fd.clone(), 7));
    s.step(sys::writev(fd.clone(), &[&[1, 0, 0, 0], &[0, 0, 0, 0]]));
    s.step(sys::read(fd.clone(), 16));
    s.step(sys::readv(fd.clone(), &[4, 4]));
    s.step(sys::write_u64(fd.clone(), u64::MAX));
    s.step(sys::write_u64(fd.clone(), 0));
    s.step(sys::ppoll(
        &[(fd.clone(), poll::POLLIN | poll::POLLOUT)],
        Some(0),
    ));
    s.step(sys::close(fd));
    let sem = s.step(sys::eventfd2(
        2,
        eventfd::EFD_SEMAPHORE | eventfd::EFD_NONBLOCK,
    ));
    s.step(sys::fcntl(sem.clone(), fcntl::F_GETFL, 0));
    s.step(sys::read(sem.clone(), 8));
    s.step(sys::read(sem.clone(), 8));
    s.step(sys::read(sem.clone(), 8));
    s.step(sys::write_u64(sem.clone(), u64::MAX - 1));
    s.step(sys::write_u64(sem.clone(), 1));
    s.step(sys::write_u64(sem.clone(), 0));
    s.step(sys::ppoll(
        &[(sem.clone(), poll::POLLIN | poll::POLLOUT)],
        Some(0),
    ));
    s.step(sys::read(sem.clone(), 8));
    s.step(sys::close(sem));
    let cloexec = s.step(sys::eventfd2(0, eventfd::EFD_CLOEXEC));
    s.step(sys::fcntl(cloexec.clone(), fcntl::F_GETFD, 0));
    s.step(sys::openat(cwd(), p("/proc/self/fd/0"), open::O_RDONLY, 0));
    let expect = blocks(s, 0);
    s.step_with(other(), sys::read(cloexec.clone(), 8), expect);
    s.step(sys::write_u64(cloexec.clone(), 42));
    s.step(sys::write_u64(cloexec.clone(), u64::MAX - 1));
    let expect = blocks(s, 0);
    s.step_with(other(), sys::write_u64(cloexec.clone(), 1), expect);
    s.step(sys::read(cloexec.clone(), 8));
    s.step(sys::close(cloexec));
    s.step(sys::eventfd2(0, 2));
}
