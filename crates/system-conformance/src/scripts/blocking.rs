//! Pipes and sleeps, including calls that block until another task's step releases them.
//!
//! Tasks are threads of one process: a pipe created by task 0 is usable by task 1.

use system_core::abi::{at, clock, fcntl, ioctl, open, seek, statx, timer};

use crate::script::{Arg, Expect, Normalizer, Script, TaskLabel, cwd, p, pipe_fds, sys};

const PAGE: usize = 4096;
const CAPACITY: usize = 16 * PAGE;
const MILLI: i64 = 1_000_000;

fn other() -> TaskLabel {
    TaskLabel(1)
}

/// Expects step `until`, the next step appended after this one plus `later`, to release it.
fn blocks(s: &Script, later: usize) -> Expect {
    Expect::BlocksUntil {
        until: s.steps.len() + 1 + later,
        then: Normalizer::DEFAULT,
    }
}

pub(super) fn pipe_basics(s: &mut Script) {
    let pipe = s.step(sys::pipe2(0));
    let (r, w) = pipe_fds(&pipe);
    s.step(sys::fstat(r.clone()));
    s.step(sys::fstat(w.clone()));
    s.step(sys::fcntl(r.clone(), fcntl::F_GETFL, 0));
    s.step(sys::fcntl(w.clone(), fcntl::F_GETFL, 0));
    s.step(sys::fcntl(r.clone(), fcntl::F_GETFD, 0));
    s.step(sys::fcntl(w.clone(), fcntl::F_GETPIPE_SZ, 0));
    s.step(sys::write(w.clone(), b"hello"));
    s.step(sys::ioctl(r.clone(), ioctl::FIONREAD, Arg::Out(4)));
    s.step(sys::ioctl(w.clone(), ioctl::FIONREAD, Arg::Out(4)));
    s.step(sys::read(r.clone(), 3));
    s.step(sys::read(r.clone(), 10));
    s.step(sys::lseek(r.clone(), 0, seek::SEEK_CUR));
    s.step(sys::pread(r.clone(), 4, 0));
    s.step(sys::pwrite(w.clone(), b"x", 0));
    s.step(sys::pread(r.clone(), 4, -1));
    s.step(sys::read(w.clone(), 4));
    s.step(sys::write(r.clone(), b"x"));
    s.step(sys::readlinkat(cwd(), p("/proc/self/fd/0"), 64));
    s.step(sys::readlinkat(cwd(), p("/proc/self/fd/1"), 64));
    s.step(sys::fstatat(cwd(), p("/proc/self/fd/0"), 0));
    s.step(sys::fstatat(r.clone(), p(""), at::AT_EMPTY_PATH));
    s.step(sys::statx(
        w.clone(),
        p(""),
        at::AT_EMPTY_PATH,
        statx::STATX_BASIC_STATS,
    ));
    s.step(sys::fstatfs(r.clone()));
    s.step(sys::fsync(w.clone()));
    s.step(sys::ftruncate(w.clone(), 0));
    s.step(sys::fchdir(r.clone()));
    s.step(sys::getdents(r.clone(), 256));
    s.step(sys::ioctl(r.clone(), ioctl::FIOQSIZE, Arg::Out(8)));
    s.step(sys::openat(cwd(), p("/proc/self/fd/0"), open::O_RDONLY, 0));
    s.step(sys::fcntl(w.clone(), fcntl::F_SETPIPE_SZ, 0));
    s.step(sys::fcntl(w.clone(), fcntl::F_SETPIPE_SZ, 100_000));
    s.step(sys::fcntl(r.clone(), fcntl::F_GETPIPE_SZ, 0));
    s.step(sys::fcntl(w.clone(), fcntl::F_SETPIPE_SZ, 2 << 20));
    s.step(sys::close(r));
    s.step(sys::close(w));
    let file = s.step(sys::openat(
        cwd(),
        p("f"),
        open::O_CREAT | open::O_RDWR,
        0o644,
    ));
    s.step(sys::fcntl(file.clone(), fcntl::F_GETPIPE_SZ, 0));
    s.step(sys::close(file));
    let flagged = s.step(sys::pipe2(open::O_CLOEXEC | open::O_NONBLOCK));
    let (r, w) = pipe_fds(&flagged);
    s.step(sys::fcntl(r.clone(), fcntl::F_GETFD, 0));
    s.step(sys::fcntl(w.clone(), fcntl::F_GETFL, 0));
    s.step(sys::close(r));
    s.step(sys::close(w));
    s.step(sys::pipe2(open::O_APPEND));
    s.step(sys::pipe2(open::O_DIRECT));
}

pub(super) fn pipe_read_blocks_until_write(s: &mut Script) {
    let pipe = s.step(sys::pipe2(0));
    let (r, w) = pipe_fds(&pipe);
    let expect = blocks(s, 1);
    s.step_with(other(), sys::read(r.clone(), 16), expect);
    s.step(sys::getpid());
    s.step(sys::write(w.clone(), b"ping"));
    s.step(sys::ioctl(r.clone(), ioctl::FIONREAD, Arg::Out(4)));
    let expect = blocks(s, 0);
    s.step_with(other(), sys::readv(r.clone(), &[2, 8]), expect);
    s.step(sys::writev(w.clone(), &[b"ab", b"cdef"]));
    s.step(sys::close(r));
    s.step(sys::close(w));
}

pub(super) fn pipe_write_blocks_while_full(s: &mut Script) {
    let pipe = s.step(sys::pipe2(0));
    let (r, w) = pipe_fds(&pipe);
    let data: Vec<u8> = (0..CAPACITY + 100)
        .map(|i| b'a' + u8::try_from(i % 26).expect("below 26"))
        .collect();
    let expect = blocks(s, 1);
    s.step_with(other(), sys::write(w.clone(), &data), expect);
    s.step(sys::getpid());
    s.step(sys::read(r.clone(), PAGE));
    s.step(sys::ioctl(r.clone(), ioctl::FIONREAD, Arg::Out(4)));
    s.step(sys::read(r.clone(), 10));
    let expect = blocks(s, 0);
    s.step_with(other(), sys::write(w.clone(), &[b'z'; 3 * PAGE]), expect);
    for _ in 0..20 {
        s.step(sys::read(r.clone(), PAGE));
    }
    s.step(sys::close(r));
    s.step(sys::close(w));
}

pub(super) fn pipe_eof_and_epipe(s: &mut Script) {
    let pipe = s.step(sys::pipe2(0));
    let (r, w) = pipe_fds(&pipe);
    s.step(sys::write(w.clone(), b"last"));
    s.step(sys::read(r.clone(), 2));
    s.step_with(other(), sys::read(r.clone(), 16), Expect::Same);
    let expect = blocks(s, 0);
    s.step_with(other(), sys::read(r.clone(), 16), expect);
    s.step(sys::close(w.clone()));
    s.step(sys::read(r.clone(), 16));
    s.step(sys::close(r));

    let pipe = s.step(sys::pipe2(0));
    let (r, w) = pipe_fds(&pipe);
    s.step(sys::close(r));
    s.step(sys::write(w.clone(), b"lost"));
    s.step(sys::write(w.clone(), b""));
    s.step(sys::close(w));

    let pipe = s.step(sys::pipe2(0));
    let (r, w) = pipe_fds(&pipe);
    let expect = blocks(s, 0);
    s.step_with(
        other(),
        sys::write(w.clone(), &vec![b'q'; CAPACITY + 10]),
        expect,
    );
    s.step(sys::close(r));
    s.step(sys::write(w.clone(), b"x"));
    s.step(sys::close(w));
}

pub(super) fn pipe_close_while_reading(s: &mut Script) {
    let pipe = s.step(sys::pipe2(0));
    let (r, w) = pipe_fds(&pipe);
    let expect = blocks(s, 1);
    s.step_with(other(), sys::read(r.clone(), 8), expect);
    s.step(sys::close(r.clone()));
    s.step(sys::write(w.clone(), b"kept"));
    s.step(sys::write(w.clone(), b"x"));
    s.step(sys::close(w));
}

pub(super) fn pipe_buf_atomicity(s: &mut Script) {
    let pipe = s.step(sys::pipe2(open::O_NONBLOCK));
    let (r, w) = pipe_fds(&pipe);
    s.step(sys::write(w.clone(), &vec![b'a'; CAPACITY - 100]));
    s.step(sys::write(w.clone(), &[b'b'; 100]));
    s.step(sys::write(w.clone(), &[b'c'; 1]));
    s.step(sys::write(w.clone(), &[b'c'; 4000]));
    s.step(sys::read(r.clone(), PAGE - 1));
    s.step(sys::write(w.clone(), &[b'c'; 1]));
    s.step(sys::read(r.clone(), 1));
    s.step(sys::write(w.clone(), &[b'd'; 4096]));
    s.step(sys::read(r.clone(), PAGE));
    s.step(sys::write(w.clone(), &[b'e'; 5000]));
    s.step(sys::ioctl(r.clone(), ioctl::FIONREAD, Arg::Out(4)));
    for _ in 0..17 {
        s.step(sys::read(r.clone(), 1000));
    }
    s.step(sys::write(w.clone(), &[b'f'; 10]));
    s.step(sys::write(w.clone(), &[b'g'; 5000]));
    s.step(sys::fcntl(w.clone(), fcntl::F_SETFL, 0));
    s.step(sys::fcntl(w.clone(), fcntl::F_SETPIPE_SZ, 0));
    s.step(sys::fcntl(w.clone(), fcntl::F_SETPIPE_SZ, 8192));
    s.step(sys::write(w.clone(), &[b'h'; 2000]));
    s.step(sys::fcntl(
        w.clone(),
        fcntl::F_SETFL,
        i64::from(open::O_NONBLOCK),
    ));
    s.step(sys::write(w.clone(), &[b'i'; 4000]));
    s.step(sys::close(r));
    s.step(sys::close(w));

    let pipe = s.step(sys::pipe2(0));
    let (r, w) = pipe_fds(&pipe);
    s.step(sys::write(w.clone(), &vec![b'a'; CAPACITY - 100]));
    let expect = blocks(s, 1);
    s.step_with(other(), sys::write(w.clone(), &[b'b'; 3000]), expect);
    s.step(sys::read(r.clone(), 100));
    s.step(sys::read(r.clone(), PAGE));
    s.step(sys::ioctl(r.clone(), ioctl::FIONREAD, Arg::Out(4)));
    s.step(sys::close(r));
    s.step(sys::close(w));
}

pub(super) fn pipe_packets(s: &mut Script) {
    let pipe = s.step(sys::pipe2(open::O_DIRECT | open::O_NONBLOCK));
    let (r, w) = pipe_fds(&pipe);
    s.step(sys::fcntl(r.clone(), fcntl::F_GETFL, 0));
    s.step(sys::write(w.clone(), b"abc"));
    s.step(sys::write(w.clone(), b"defg"));
    s.step(sys::write(w.clone(), &[b'h'; 5000]));
    s.step(sys::ioctl(r.clone(), ioctl::FIONREAD, Arg::Out(4)));
    s.step(sys::read(r.clone(), 2));
    s.step(sys::read(r.clone(), 10));
    s.step(sys::read(r.clone(), 10_000));
    s.step(sys::read(r.clone(), 10_000));
    s.step(sys::fcntl(
        w.clone(),
        fcntl::F_SETFL,
        i64::from(open::O_NONBLOCK),
    ));
    s.step(sys::write(w.clone(), b"merge"));
    s.step(sys::write(w.clone(), b"d"));
    s.step(sys::read(r.clone(), 3));
    s.step(sys::read(r.clone(), 10));
    s.step(sys::read(r.clone(), 10));
    s.step(sys::close(r));
    s.step(sys::close(w));
}

pub(super) fn sleeps(s: &mut Script) {
    s.step(sys::nanosleep(0));
    s.step(sys::nanosleep(5 * MILLI));
    s.step(sys::nanosleep(1_000_000_000));
    s.step(sys::nanosleep(-1));
    s.step(sys::clock_nanosleep(clock::CLOCK_MONOTONIC, 0, 5 * MILLI));
    s.step(sys::clock_nanosleep(
        clock::CLOCK_MONOTONIC,
        timer::TIMER_ABSTIME,
        0,
    ));
    s.step(sys::clock_nanosleep(
        clock::CLOCK_REALTIME,
        timer::TIMER_ABSTIME,
        MILLI,
    ));
    s.step(sys::clock_nanosleep(clock::CLOCK_BOOTTIME, 0, MILLI));
    s.step(sys::clock_nanosleep(clock::CLOCK_TAI, 0, MILLI));
    s.step(sys::clock_nanosleep(clock::CLOCK_MONOTONIC, 2, MILLI));
    for clock in [
        clock::CLOCK_PROCESS_CPUTIME_ID,
        clock::CLOCK_THREAD_CPUTIME_ID,
        clock::CLOCK_MONOTONIC_RAW,
        clock::CLOCK_REALTIME_COARSE,
        clock::CLOCK_MONOTONIC_COARSE,
    ] {
        s.step(sys::clock_nanosleep(clock, 0, 0));
    }
    // Linux answers EOPNOTSUPP before the CAP_WAKE_ALARM check when the machine has no RTC
    // that can wake it (`alarm_clock_nsleep`), which depends on the hardware, not the kernel.
    s.expect(
        sys::clock_nanosleep(clock::CLOCK_REALTIME_ALARM, 0, 0),
        Expect::Ignore,
    );
    s.step(sys::clock_nanosleep(99, 0, 0));
    s.step(sys::nanosleep(0).with_null(1));
}
