//! Filesystems in memory that are full: what a program fills has an end, the kernel goes on, and
//! so do the other processes.

mod common;

use std::cell::Cell;
use std::rc::Rc;

use common::{SmallHost, cstr, errno, len, openat};
use system_core::abi::{Errno, FrameBuilder, Statfs, at, nr, open};
use system_core::host::TestHost;
use system_core::{Kernel, Pid, ProcessImage, TaskId};

const MIB: usize = 1 << 20;
const PAGE: i64 = 4096;
const MS_REMOUNT: i64 = 32;

struct Small {
    kernel: Kernel,
    root: TaskId,
    low: Rc<Cell<bool>>,
}

impl Small {
    /// A machine of 16 MiB: 12 are for files, and a tmpfs without options has 8.
    fn new() -> Self {
        let low = Rc::new(Cell::new(false));
        let host = SmallHost {
            inner: TestHost::default(),
            memory: 16 << 20,
            low: Rc::clone(&low),
        };
        let mut kernel = Kernel::new(host);
        let root = kernel
            .create_process_as(Pid::INIT, ProcessImage::default(), true)
            .expect("init exists");
        Self { kernel, root, low }
    }

    fn call(&mut self, frame: &FrameBuilder) -> (i64, Vec<u8>) {
        common::call(&mut self.kernel, self.root, frame)
    }

    fn ret(&mut self, frame: &FrameBuilder) -> i64 {
        self.call(frame).0
    }

    fn create(&mut self, path: &str) -> i64 {
        self.ret(&openat(path, open::O_CREAT | open::O_RDWR, 0o644))
    }

    fn write(&mut self, fd: i64, data: &[u8]) -> i64 {
        let mut frame = FrameBuilder::new(nr::WRITE, 1);
        frame.arg(0, fd).input(1, data).arg(2, len(data.len()));
        self.ret(&frame)
    }

    /// Writes to `fd` until there is no room; returns the bytes it took.
    fn fill(&mut self, fd: i64) -> i64 {
        let data = vec![7; MIB / 2 + 100];
        let mut total = 0;
        loop {
            match self.write(fd, &data) {
                n if n > 0 => total += n,
                n => {
                    assert_eq!(n, errno(Errno::ENOSPC));
                    return total;
                }
            }
        }
    }

    fn number(&mut self, nr: u32, args: &[i64]) -> i64 {
        let mut frame = FrameBuilder::new(nr, 1);
        for (at, arg) in args.iter().enumerate() {
            frame.arg(at, *arg);
        }
        self.ret(&frame)
    }

    fn named(&mut self, nr: u32, path: &str, arg: i64) -> i64 {
        let mut frame = FrameBuilder::new(nr, 1);
        frame
            .arg(0, i64::from(at::AT_FDCWD))
            .input(1, &cstr(path))
            .arg(2, arg);
        self.ret(&frame)
    }

    fn symlink(&mut self, target: &str, path: &str) -> i64 {
        let mut frame = FrameBuilder::new(nr::SYMLINKAT, 1);
        frame
            .input(0, &cstr(target))
            .arg(1, i64::from(at::AT_FDCWD))
            .input(2, &cstr(path));
        self.ret(&frame)
    }

    fn setxattr(&mut self, path: &str, name: &str, value: &[u8]) -> i64 {
        let mut frame = FrameBuilder::new(nr::SETXATTR, 1);
        frame
            .input(0, &cstr(path))
            .input(1, &cstr(name))
            .input(2, value)
            .arg(3, len(value.len()))
            .arg(4, 0);
        self.ret(&frame)
    }

    fn mount(&mut self, at: &str, flags: i64, options: &str) -> i64 {
        let mut frame = FrameBuilder::new(nr::MOUNT, 1);
        frame
            .input(0, &cstr("none"))
            .input(1, &cstr(at))
            .input(2, &cstr("tmpfs"))
            .arg(3, flags)
            .input(4, &cstr(options));
        self.ret(&frame)
    }

    /// `f_blocks`, `f_bfree`, `f_files` and `f_ffree` of the filesystem at `path`.
    fn statfs(&mut self, path: &str) -> [u64; 4] {
        let mut frame = FrameBuilder::new(nr::STATFS, 1);
        frame.input(0, &cstr(path)).output(1, Statfs::SIZE);
        let (ret, out) = self.call(&frame);
        assert_eq!(ret, 0, "statfs {path}");
        let word = |at: usize| u64::from_le_bytes(out[at..at + 8].try_into().unwrap());
        [word(16), word(24), word(40), word(48)]
    }
}

#[test]
fn a_program_that_fills_a_filesystem_leaves_the_kernel_and_the_others_running() {
    let mut m = Small::new();
    let [blocks, free, ..] = m.statfs("/tmp");
    assert_eq!((blocks, free), (2048, 2048));
    let big = m.create("/tmp/big");
    let took = m.fill(big);
    assert_eq!(took, 2048 * PAGE, "a tmpfs is half of the machine");
    assert_eq!(m.statfs("/tmp")[1], 0);
    // The others have what is left of the memory for files, and no more.
    let left = m.statfs("/")[1];
    let other = m.create("/other");
    let took = m.fill(other);
    assert!(
        took > 3 << 20 && took <= i64::try_from(left).unwrap() * PAGE,
        "{took}"
    );
    for (path, kind) in [("/tmp/f", "a file"), ("/f", "another")] {
        let fd = m.create(path);
        if fd >= 0 {
            assert_eq!(m.write(fd, b"x"), errno(Errno::ENOSPC), "{kind}");
        } else {
            assert_eq!(fd, errno(Errno::ENOSPC), "{kind}");
        }
    }
    // What is there is read and written over, and another process starts and runs.
    assert_eq!(m.number(nr::LSEEK, &[big, 0, 0]), 0);
    assert_eq!(m.write(big, b"over"), 4);
    let child = m
        .kernel
        .create_process(Pid::INIT, ProcessImage::default())
        .expect("a process");
    let mut pipe = FrameBuilder::new(nr::PIPE2, 1);
    pipe.output(0, 8).arg(1, 0);
    assert_eq!(common::call(&mut m.kernel, child, &pipe).0, 0);
    // Deleted and closed, all of it is free again.
    assert_eq!(m.named(nr::UNLINKAT, "/tmp/big", 0), 0);
    assert_eq!(m.statfs("/tmp")[1], 0);
    assert_eq!(m.number(nr::CLOSE, &[big]), 0);
    assert_eq!(m.statfs("/tmp")[1], 2048);
    // `/other` holds the rest of the memory, of which what the kernel keeps of the files that
    // were made since takes a page at most.
    let again = m.create("/tmp/again");
    let took = m.fill(again);
    assert!(took >= 2047 * PAGE, "{took}");
}

#[test]
fn files_that_memfd_create_makes_share_the_memory() {
    let mut m = Small::new();
    let mut frame = FrameBuilder::new(nr::MEMFD_CREATE, 1);
    frame.input(0, &cstr("m")).arg(1, 0);
    let fd = m.ret(&frame);
    assert!(fd >= 0, "{fd}");
    let took = m.fill(fd);
    assert!((11 << 20..=12 << 20).contains(&took), "{took}");
    assert!(m.statfs("/tmp")[1] < 64);
    assert_eq!(m.number(nr::CLOSE, &[fd]), 0);
    assert_eq!(m.statfs("/tmp")[1], 2048);
}

#[test]
fn a_mount_holds_what_its_options_say() {
    let mut m = Small::new();
    assert_eq!(m.named(nr::MKDIRAT, "/m", 0o755), 0);
    for bad in [
        "size=",
        "size=1x",
        "size=9999999999999999g",
        "nr_inodes=-1",
        "nr_blocks=1%",
    ] {
        assert_eq!(m.mount("/m", 0, bad), errno(Errno::EINVAL), "{bad}");
    }
    assert_eq!(m.mount("/m", 0, "size=65k,nr_inodes=5,mode=700"), 0);
    assert_eq!(m.statfs("/m"), [17, 17, 5, 4]);
    let fd = m.create("/m/a");
    let data = vec![1; 20 * 4096];
    assert_eq!(m.write(fd, &data), 17 * PAGE, "what fits is written");
    assert_eq!(m.write(fd, &data), errno(Errno::ENOSPC));
    assert_eq!(m.statfs("/m"), [17, 0, 5, 3]);
    // A hole takes no room, a long symlink a block, and a short one none.
    assert_eq!(m.number(nr::FTRUNCATE, &[fd, 1 << 30]), 0);
    assert_eq!(
        m.number(nr::FALLOCATE, &[fd, 0, 1 << 29, PAGE]),
        errno(Errno::ENOSPC)
    );
    assert_eq!(m.symlink(&"x".repeat(200), "/m/long"), errno(Errno::ENOSPC));
    assert_eq!(m.symlink("short", "/m/short"), 0);
    // Punched, there is room again.
    assert_eq!(m.number(nr::FALLOCATE, &[fd, 3, 0, PAGE]), 0);
    assert_eq!(m.number(nr::FALLOCATE, &[fd, 0, 1 << 29, PAGE]), 0);
    assert_eq!(m.statfs("/m"), [17, 0, 5, 2]);
    // Attributes and directories take the room of inodes.
    let much = errno(Errno::ENOSPC);
    assert_eq!(m.setxattr("/m/a", "user.a", &[1; 3000]), much);
    assert_eq!(m.setxattr("/m/a", "user.a", &[1; 1000]), 0);
    assert_eq!(m.statfs("/m")[3], 0);
    for (call, mode) in [(nr::MKDIRAT, 0o755), (nr::MKNODAT, 0o010_644)] {
        assert_eq!(m.named(call, "/m/d", mode), much);
    }
    assert_eq!(m.create("/m/f"), much);
    assert_eq!(m.symlink("s", "/m/s"), much);
    assert_eq!(m.named(nr::UNLINKAT, "/m/short", 0), 0);
    assert_eq!(m.named(nr::MKDIRAT, "/m/d", 0o755), 0);

    let table = m.ret(&openat("/proc/mounts", open::O_RDONLY, 0));
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, table).output(1, 4096).arg(2, 4096);
    let (_, text) = m.call(&read);
    let text = String::from_utf8_lossy(&text).into_owned();
    let line = text.lines().find(|line| line.contains(" /m ")).unwrap();
    assert_eq!(
        line,
        "none /m tmpfs rw,relatime,size=68k,nr_inodes=5,mode=700 0 0"
    );
}

#[test]
fn a_remount_changes_the_limits_and_not_below_what_is_there() {
    let mut m = Small::new();
    assert_eq!(m.named(nr::MKDIRAT, "/m", 0o755), 0);
    assert_eq!(m.mount("/m", 0, "size=50%,nr_inodes=1k"), 0);
    assert_eq!(m.statfs("/m"), [2048, 2048, 1024, 1023]);
    let fd = m.create("/m/a");
    assert_eq!(m.write(fd, &[1; 3 * 4096]), 3 * PAGE);
    let small = errno(Errno::EINVAL);
    assert_eq!(m.mount("/m", MS_REMOUNT, "size=8k"), small);
    assert_eq!(m.mount("/m", MS_REMOUNT, "nr_inodes=1"), small);
    assert_eq!(m.mount("/m", MS_REMOUNT, "nr_blocks=4"), 0);
    assert_eq!(m.statfs("/m"), [4, 1, 1024, 1022]);
    assert_eq!(m.write(fd, &[1; 3 * 4096]), PAGE);
    // What is not named stays, and no limit is not taken back.
    assert_eq!(m.mount("/m", MS_REMOUNT, "nr_inodes=7"), 0);
    assert_eq!(m.statfs("/m"), [4, 0, 7, 5]);
    assert_eq!(m.mount("/m", MS_REMOUNT, "size=0"), 0);
    assert_eq!(m.statfs("/m")[0], 0);
    assert_eq!(m.mount("/m", MS_REMOUNT, "size=1m"), small);
    assert_eq!(m.write(fd, &[1; 3 * 4096]), 3 * PAGE);
}

#[test]
fn a_filesystem_taken_away_gives_its_memory_back() {
    let mut m = Small::new();
    assert_eq!(m.named(nr::MKDIRAT, "/m", 0o755), 0);
    let before = m.statfs("/")[1];
    for _ in 0..4 {
        assert_eq!(m.mount("/m", 0, ""), 0);
        let fd = m.create("/m/a");
        assert_eq!(m.fill(fd), 2048 * PAGE);
        assert_eq!(m.number(nr::CLOSE, &[fd]), 0);
        assert_eq!(m.setxattr("/m/a", "user.a", &[1; 60_000]), 0);
        let mut umount = FrameBuilder::new(nr::UMOUNT2, 1);
        umount.input(0, &cstr("/m")).arg(1, 0);
        assert_eq!(m.ret(&umount), 0);
    }
    // The root of each that was mounted stays counted until the mount table forgets it.
    assert!(before - m.statfs("/")[1] <= 2);
}

#[test]
fn a_kernel_short_of_memory_takes_on_nothing_new() {
    let mut m = Small::new();
    let fd = m.create("/tmp/f");
    assert_eq!(m.write(fd, b"before"), 6);
    m.low.set(true);
    let none = errno(Errno::ENOMEM);
    assert_eq!(m.write(fd, b"x"), none);
    assert_eq!(m.create("/tmp/g"), none);
    assert_eq!(m.named(nr::MKDIRAT, "/tmp/d", 0o755), none);
    assert_eq!(m.number(nr::DUP, &[fd]), none);
    let mut pipe = FrameBuilder::new(nr::PIPE2, 1);
    pipe.output(0, 8).arg(1, 0);
    assert_eq!(m.ret(&pipe), none);
    // One nobody thought of is refused too: what goes on is what is known to keep nothing.
    assert_eq!(m.number(nr::LISTEN, &[fd, 5]), none);
    assert_eq!(m.number(nr::NURITEO_USERFAULT, &[fd, 1]), none);
    // What gives memory back, or needs none, goes on.
    let dir = m.ret(&openat("/tmp", open::O_RDONLY, 0));
    assert!(dir >= 0, "{dir}");
    assert_eq!(m.number(nr::CLOSE, &[dir]), 0);
    assert_eq!(m.number(nr::FTRUNCATE, &[fd, 0]), 0);
    assert_eq!(m.named(nr::UNLINKAT, "/tmp/f", 0), 0);
    assert_eq!(m.number(nr::CLOSE, &[fd]), 0);
    m.low.set(false);
    assert!(m.create("/tmp/g") >= 0);
}
