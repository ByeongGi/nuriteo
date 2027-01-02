//! Pipes through the driver API: blocking, partial progress, end-of-file, and closing rules.

#![cfg(feature = "kernel")]

mod common;

use common::{cstr, errno};
use system_core::abi::{Errno, FrameBuilder, Stat, at, fcntl, ioctl, mode, nr, open, signal};
use system_core::host::TestHost;
use system_core::wait::{Reply, Slot, SysOutcome};
use system_core::{Kernel, TaskId};

const CAPACITY: usize = 65_536;

struct Pipes {
    kernel: Kernel,
    main: TaskId,
}

impl Pipes {
    fn new() -> Self {
        let mut kernel = Kernel::new(TestHost::default());
        let main = common::first(&mut kernel);
        common::ignore(&mut kernel, main, signal::SIGPIPE);
        Self { main, kernel }
    }

    fn thread(&mut self) -> TaskId {
        self.kernel.create_thread(self.main).expect("init exists")
    }

    fn submit(&mut self, task: TaskId, frame: &FrameBuilder) -> SysOutcome {
        self.kernel.submit(task, Slot::Sync, frame.build())
    }

    fn done(&mut self, task: TaskId, frame: &FrameBuilder) -> Reply {
        match self.submit(task, frame) {
            SysOutcome::Done(reply) => reply,
            other => panic!("expected a finished call, got {other:?}"),
        }
    }

    fn ret(&mut self, frame: &FrameBuilder) -> i64 {
        self.done(self.main, frame).ret
    }

    fn pipe(&mut self, flags: u32) -> (i64, i64) {
        let mut frame = FrameBuilder::new(nr::PIPE2, 1);
        frame.output(0, 8).arg(1, i64::from(flags));
        let reply = self.done(self.main, &frame);
        assert_eq!(reply.ret, 0, "pipe2");
        let fds = reply.output();
        let fd = |at: usize| i64::from(i32::from_le_bytes(fds[at..at + 4].try_into().expect("4")));
        (fd(0), fd(4))
    }

    fn completions(&mut self) -> Vec<(TaskId, i64)> {
        self.kernel
            .completions()
            .map(|reply| (reply.task, reply.ret))
            .collect()
    }
}

fn read(fd: i64, len: usize) -> FrameBuilder {
    let mut frame = FrameBuilder::new(nr::READ, 1);
    frame.arg(0, fd).output(1, len).arg(2, count(len));
    frame
}

fn write(fd: i64, data: &[u8]) -> FrameBuilder {
    let mut frame = FrameBuilder::new(nr::WRITE, 1);
    frame.arg(0, fd).input(1, data).arg(2, count(data.len()));
    frame
}

fn close(fd: i64) -> FrameBuilder {
    let mut frame = FrameBuilder::new(nr::CLOSE, 1);
    frame.arg(0, fd);
    frame
}

fn count(n: usize) -> i64 {
    i64::try_from(n).expect("small")
}

#[test]
fn bytes_written_come_out_in_order_and_the_pipe_reports_itself() {
    let mut k = Pipes::new();
    let (r, w) = k.pipe(0);
    assert_eq!((r, w), (0, 1));
    assert_eq!(k.ret(&write(w, b"hello ")), 6);
    assert_eq!(k.ret(&write(w, b"world")), 5);
    let mut fionread = FrameBuilder::new(nr::IOCTL, 1);
    fionread
        .arg(0, r)
        .arg(1, i64::from(ioctl::FIONREAD))
        .output(2, 4);
    assert_eq!(k.done(k.main, &fionread).output(), 11_i32.to_le_bytes());
    let reply = k.done(k.main, &read(r, 64));
    assert_eq!(&reply.output()[..11], b"hello world");

    let mut fstat = FrameBuilder::new(nr::FSTAT, 1);
    fstat.arg(0, r).output(1, Stat::SIZE);
    let stat = Stat::decode(k.done(k.main, &fstat).output());
    assert_eq!(stat.st_mode, mode::S_IFIFO | 0o600);
    assert_eq!((stat.st_uid, stat.st_nlink, stat.st_size), (1000, 1, 0));

    let mut lseek = FrameBuilder::new(nr::LSEEK, 1);
    lseek.arg(0, r);
    assert_eq!(k.ret(&lseek), errno(Errno::ESPIPE));
    let mut getsz = FrameBuilder::new(nr::FCNTL, 1);
    getsz.arg(0, w).arg(1, i64::from(fcntl::F_GETPIPE_SZ));
    assert_eq!(k.ret(&getsz), count(CAPACITY));
    assert_eq!(k.ret(&read(w, 1)), errno(Errno::EBADF));
    assert_eq!(k.ret(&write(r, b"x")), errno(Errno::EBADF));

    let mut readlink = FrameBuilder::new(nr::READLINKAT, 1);
    readlink
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr("/proc/self/fd/0"))
        .output(2, 64)
        .arg(3, 64);
    let reply = k.done(k.main, &readlink);
    let link = &reply.output()[..usize::try_from(reply.ret).expect("readlink succeeds")];
    let expected = format!("pipe:[{}]", stat.st_ino);
    assert_eq!(link, expected.as_bytes());
}

#[test]
fn a_read_of_an_empty_pipe_waits_for_a_writer() {
    let mut k = Pipes::new();
    let (r, w) = k.pipe(0);
    let reader = k.thread();
    assert_eq!(k.submit(reader, &read(r, 16)), SysOutcome::Blocked);
    assert!(k.completions().is_empty());
    assert_eq!(k.ret(&write(w, b"ping")), 4);
    let replies: Vec<Reply> = k.kernel.completions().collect();
    assert_eq!(replies.len(), 1);
    assert_eq!((replies[0].task, replies[0].ret), (reader, 4));
    assert_eq!(&replies[0].output()[..4], b"ping");
}

#[test]
fn nonblocking_ends_fail_with_eagain_instead_of_waiting() {
    let mut k = Pipes::new();
    let (r, w) = k.pipe(open::O_NONBLOCK);
    assert_eq!(k.ret(&read(r, 1)), errno(Errno::EAGAIN));
    assert_eq!(k.ret(&write(w, &vec![1; CAPACITY + 10])), count(CAPACITY));
    assert_eq!(k.ret(&write(w, b"x")), errno(Errno::EAGAIN));
}

#[test]
fn a_large_write_commits_what_fits_and_finishes_with_the_full_count() {
    let mut k = Pipes::new();
    let (r, w) = k.pipe(0);
    let writer = k.thread();
    let data: Vec<u8> = (0..3 * CAPACITY)
        .map(|i| u8::try_from(i % 251).expect("below 251"))
        .collect();
    assert_eq!(k.submit(writer, &write(w, &data)), SysOutcome::Blocked);
    let mut received = Vec::new();
    while received.len() < data.len() {
        let reply = k.done(k.main, &read(r, 10_000));
        let n = usize::try_from(reply.ret).expect("reads succeed");
        assert!(n > 0, "the writer keeps the pipe fed");
        received.extend_from_slice(&reply.output()[..n]);
    }
    assert_eq!(received, data);
    assert_eq!(k.completions(), [(writer, count(data.len()))]);
}

#[test]
fn an_interrupted_write_returns_the_bytes_it_moved() {
    let mut k = Pipes::new();
    let (_, w) = k.pipe(0);
    let writer = k.thread();
    assert_eq!(
        k.submit(writer, &write(w, &vec![0; CAPACITY + 100])),
        SysOutcome::Blocked
    );
    let pid = k.main.as_u32();
    common::catch(&mut k.kernel, k.main, signal::SIGUSR1, 0);
    common::tgkill(&mut k.kernel, k.main, pid, writer, signal::SIGUSR1);
    assert_eq!(k.completions(), [(writer, count(CAPACITY))]);
    let other = k.thread();
    assert_eq!(k.submit(other, &write(w, b"x")), SysOutcome::Blocked);
    common::tgkill(&mut k.kernel, k.main, pid, other, signal::SIGUSR1);
    assert_eq!(k.completions(), [(other, errno(Errno::EINTR))]);
}

#[test]
fn closing_the_writer_ends_a_waiting_read_with_eof() {
    let mut k = Pipes::new();
    let (r, w) = k.pipe(0);
    let reader = k.thread();
    assert_eq!(k.submit(reader, &read(r, 8)), SysOutcome::Blocked);
    assert_eq!(k.ret(&close(w)), 0);
    assert_eq!(k.completions(), [(reader, 0)]);
    assert_eq!(k.ret(&read(r, 8)), 0);
}

#[test]
fn closing_the_reader_fails_writers_with_epipe_or_their_partial_count() {
    let mut k = Pipes::new();
    let (r, w) = k.pipe(0);
    let writer = k.thread();
    assert_eq!(
        k.submit(writer, &write(w, &vec![0; CAPACITY + 1])),
        SysOutcome::Blocked
    );
    assert_eq!(k.ret(&close(r)), 0);
    assert_eq!(k.completions(), [(writer, count(CAPACITY))]);
    assert_eq!(k.ret(&write(w, b"x")), errno(Errno::EPIPE));
}

#[test]
fn a_waiting_read_keeps_its_file_after_another_thread_closes_the_descriptor() {
    let mut k = Pipes::new();
    let (r, w) = k.pipe(0);
    let reader = k.thread();
    assert_eq!(k.submit(reader, &read(r, 8)), SysOutcome::Blocked);
    assert_eq!(k.ret(&close(r)), 0);
    assert!(k.completions().is_empty(), "close does not wake the reader");
    assert_eq!(
        k.ret(&write(w, b"late")),
        4,
        "the waiting read still counts as a reader"
    );
    assert_eq!(k.completions(), [(reader, 4)]);
    assert_eq!(
        k.ret(&write(w, b"x")),
        errno(Errno::EPIPE),
        "now the read end is gone"
    );
}

#[test]
fn cancelling_a_waiting_read_drops_its_hold_on_the_pipe() {
    let mut k = Pipes::new();
    let (r, w) = k.pipe(0);
    let reader = k.thread();
    assert_eq!(k.submit(reader, &read(r, 8)), SysOutcome::Blocked);
    assert_eq!(k.ret(&close(r)), 0);
    assert!(k.kernel.cancel(reader, Slot::Sync));
    assert_eq!(k.ret(&write(w, b"x")), errno(Errno::EPIPE));
}

#[test]
fn readers_wake_in_the_order_they_waited() {
    let mut k = Pipes::new();
    let (r, w) = k.pipe(0);
    let first = k.thread();
    let second = k.thread();
    assert_eq!(k.submit(first, &read(r, 2)), SysOutcome::Blocked);
    assert_eq!(k.submit(second, &read(r, 2)), SysOutcome::Blocked);
    assert_eq!(k.ret(&write(w, b"abc")), 3);
    assert_eq!(k.completions(), [(first, 2), (second, 1)]);
}

#[test]
fn small_writes_stay_whole_when_the_pipe_is_nearly_full() {
    let mut k = Pipes::new();
    let (r, w) = k.pipe(open::O_NONBLOCK);
    assert_eq!(
        k.ret(&write(w, &vec![0; CAPACITY - 100])),
        count(CAPACITY - 100)
    );
    assert_eq!(
        k.ret(&write(w, &[1; 100])),
        100,
        "the tail of the last page takes 100 bytes"
    );
    assert_eq!(
        k.ret(&write(w, &[2; 4000])),
        errno(Errno::EAGAIN),
        "PIPE_BUF writes never split"
    );
    assert_eq!(k.ret(&read(r, 4096)), 4096);
    assert_eq!(k.ret(&write(w, &[2; 4000])), 4000);
}

fn tee(source: i64, target: i64, len: i64, flags: i64) -> FrameBuilder {
    let mut frame = FrameBuilder::new(nr::TEE, 1);
    frame
        .arg(0, source)
        .arg(1, target)
        .arg(2, len)
        .arg(3, flags);
    frame
}

#[test]
fn tee_copies_what_a_pipe_holds_and_leaves_it_there() {
    const SPLICE_F_NONBLOCK: i64 = 2;
    let mut k = Pipes::new();
    let (r, w) = k.pipe(0);
    let (copy_r, copy_w) = k.pipe(0);
    assert_eq!(k.ret(&write(w, b"duplicated")), 10);
    assert_eq!(k.ret(&tee(r, copy_w, 4, 0)), 4);
    assert_eq!(k.ret(&tee(r, copy_w, 100, 0)), 10);
    assert_eq!(
        &k.done(k.main, &read(copy_r, 64)).output()[..14],
        b"duplduplicated"
    );
    assert_eq!(&k.done(k.main, &read(r, 64)).output()[..10], b"duplicated");

    // What Linux rejects: other flags, a file that is no pipe, a pipe to itself, the wrong ends.
    assert_eq!(k.ret(&tee(r, copy_w, 1, 16)), errno(Errno::EINVAL));
    assert_eq!(k.ret(&tee(r, copy_w, 0, 0)), 0);
    assert_eq!(k.ret(&tee(r, w, 1, 0)), errno(Errno::EINVAL));
    assert_eq!(k.ret(&tee(w, copy_w, 1, 0)), errno(Errno::EBADF));
    assert_eq!(k.ret(&tee(r, copy_r, 1, 0)), errno(Errno::EBADF));
    assert_eq!(k.ret(&tee(99, copy_w, 1, 0)), errno(Errno::EBADF));
    let file = k.ret(&common::openat(
        "/tmp/tee",
        open::O_CREAT | open::O_RDWR,
        0o600,
    ));
    assert_eq!(k.ret(&tee(file, copy_w, 1, 0)), errno(Errno::EINVAL));

    // An empty pipe: not waiting is EAGAIN; waiting ends when something is written.
    assert_eq!(
        k.ret(&tee(r, copy_w, 8, SPLICE_F_NONBLOCK)),
        errno(Errno::EAGAIN)
    );
    let waiter = k.thread();
    assert_eq!(k.submit(waiter, &tee(r, copy_w, 8, 0)), SysOutcome::Blocked);
    assert_eq!(k.ret(&write(w, b"late")), 4);
    assert_eq!(k.completions(), vec![(waiter, 4)]);
    assert_eq!(&k.done(k.main, &read(copy_r, 64)).output()[..4], b"late");

    // A full target: what fits is not waited for twice.
    let filler = vec![b'x'; CAPACITY];
    assert_eq!(k.ret(&write(copy_w, &filler)), count(CAPACITY));
    assert_eq!(
        k.ret(&tee(r, copy_w, 4, SPLICE_F_NONBLOCK)),
        errno(Errno::EAGAIN)
    );
    assert_eq!(k.submit(waiter, &tee(r, copy_w, 4, 0)), SysOutcome::Blocked);
    assert_eq!(k.done(k.main, &read(copy_r, CAPACITY)).ret, count(CAPACITY));
    assert_eq!(k.completions(), vec![(waiter, 4)]);

    // No writer left on an empty source is the end; no reader on the target is EPIPE.
    assert_eq!(k.done(k.main, &read(r, 64)).ret, 4);
    assert_eq!(k.ret(&close(w)), 0);
    assert_eq!(k.ret(&tee(r, copy_w, 4, 0)), 0);
    let (r2, w2) = k.pipe(0);
    assert_eq!(k.ret(&write(w2, b"more")), 4);
    assert_eq!(k.ret(&close(copy_r)), 0);
    assert_eq!(k.ret(&tee(r2, copy_w, 4, 0)), errno(Errno::EPIPE));
}

#[test]
fn sync_file_range_checks_what_linux_checks() {
    let mut k = Pipes::new();
    let (r, _w) = k.pipe(0);
    let file = k.ret(&common::openat(
        "/tmp/range",
        open::O_CREAT | open::O_RDWR,
        0o600,
    ));
    let range = |fd: i64, offset: i64, len: i64, flags: i64| {
        let mut frame = FrameBuilder::new(nr::SYNC_FILE_RANGE, 1);
        frame.arg(0, fd).arg(1, offset).arg(2, len).arg(3, flags);
        frame
    };
    assert_eq!(k.ret(&range(file, 0, 0, 7)), 0);
    assert_eq!(k.ret(&range(file, 4096, 4096, 2)), 0);
    assert_eq!(k.ret(&range(file, 0, 0, 8)), errno(Errno::EINVAL));
    assert_eq!(k.ret(&range(file, -1, 0, 0)), errno(Errno::EINVAL));
    assert_eq!(k.ret(&range(file, 10, -20, 0)), errno(Errno::EINVAL));
    assert_eq!(k.ret(&range(r, 0, 0, 0)), errno(Errno::ESPIPE));
    assert_eq!(k.ret(&range(99, 0, 0, 0)), errno(Errno::EBADF));
}

#[test]
fn a_splice_between_pipes_takes_what_it_moves() {
    let mut k = Pipes::new();
    let (r, w) = k.pipe(0);
    let (to_r, to_w) = k.pipe(0);
    assert_eq!(k.ret(&write(w, b"abcdef")), 6);
    let mut splice = FrameBuilder::new(nr::NURITEO_PIPE_SPLICE, 1);
    splice.arg(0, r).arg(1, to_w).arg(2, 4).arg(3, 0);
    assert_eq!(k.ret(&splice), 4);
    // What the other end did not take goes back before the rest.
    let mut unread = FrameBuilder::new(nr::NURITEO_PIPE_UNREAD, 1);
    unread.arg(0, r).input(1, b"cd").arg(2, 2);
    assert_eq!(k.ret(&unread), 0);
    let reply = k.done(k.main, &read(r, 16));
    assert_eq!((reply.ret, &reply.output()[..4]), (4, &b"cdef"[..]));
    let reply = k.done(k.main, &read(to_r, 16));
    assert_eq!((reply.ret, &reply.output()[..4]), (4, &b"abcd"[..]));
}
