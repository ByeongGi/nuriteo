//! Core dumps: which ends leave one, how the threads come to a stop for it, the name and the
//! notes of the file. The runner's side is played with `nuriteo_trace` and `nuriteo_core`.

#![cfg(feature = "kernel")]

mod common;

use common::{cstr, errno, len};
use system_core::abi::{Errno, FrameBuilder, Siginfo, at, nr, open, rlimit, signal};
use system_core::host::{TestClock, TestHost};
use system_core::wait::{Slot, SysOutcome};
use system_core::{ImageKind, Kernel, Pid, ProcessImage, TaskId};

const CHECK: i64 = 0;
const DUMPED: i64 = 6;
const GO: i64 = 0;
const DUMP: i64 = 16;
const DUMPABLE: i64 = 4;
const SEGV: i32 = 11;
const KILL: i32 = 9;

struct Rig {
    kernel: Kernel,
    clock: TestClock,
    root: TaskId,
    first: TaskId,
}

impl Rig {
    fn new() -> Self {
        let host = TestHost::default();
        let clock = host.clock();
        let mut kernel = Kernel::new(host);
        let mut make = |rooted| {
            let image = ProcessImage {
                path: b"/bin/some/program".to_vec(),
                argv: vec![b"program".to_vec(), b"-x".to_vec()],
                kind: ImageKind::Elf,
                ..ProcessImage::default()
            };
            kernel
                .create_process_as(Pid::INIT, image, rooted)
                .expect("init exists")
        };
        let (root, first) = (make(true), make(false));
        let mut rig = Self {
            kernel,
            clock,
            root,
            first,
        };
        let mut chdir = plain(nr::CHDIR, &[]);
        chdir.input(0, &cstr("/tmp"));
        assert_eq!(rig.call(first, &chdir).0, 0);
        rig.limit(first, 1 << 30);
        rig
    }

    fn submit(&mut self, task: TaskId, frame: &FrameBuilder) -> Option<(i64, Vec<u8>)> {
        match self.kernel.submit(task, Slot::Sync, frame.build()) {
            SysOutcome::Done(reply) => Some((reply.ret, reply.output().to_vec())),
            SysOutcome::Blocked | SysOutcome::Exited => None,
        }
    }

    fn call(&mut self, task: TaskId, frame: &FrameBuilder) -> (i64, Vec<u8>) {
        self.submit(task, frame).expect("the call returns at once")
    }

    fn reply(&mut self, task: TaskId) -> Option<i64> {
        let replies: Vec<_> = self.kernel.completions().collect();
        Some(replies.iter().find(|reply| reply.task == task)?.ret)
    }

    fn limit(&mut self, task: TaskId, most: u64) {
        let limits = [most.to_le_bytes(), u64::MAX.to_le_bytes()].concat();
        let mut set = plain(nr::PRLIMIT64, &[0, i64::from(rlimit::RLIMIT_CORE)]);
        set.input(2, &limits);
        assert_eq!(self.call(task, &set).0, 0);
    }

    fn fork(&mut self) -> TaskId {
        let pid = self
            .call(self.first, &plain(nr::NURITEO_FORK, &[0, 0, 17]))
            .0;
        TaskId::from_raw(u32::try_from(pid).expect("a pid"))
    }

    fn thread(&mut self, of: TaskId) -> TaskId {
        self.kernel.create_thread(of).expect("there is room")
    }

    fn kill(&mut self, to: TaskId, signal: i32) {
        let frame = plain(nr::KILL, &[number(to), i64::from(signal)]);
        assert_eq!(self.call(self.first, &frame).0, 0);
    }

    fn arrive(&mut self, task: TaskId, op: i64, value: i64) -> Option<i64> {
        let mut regs = vec![0; 1080];
        regs[64 * 8..64 * 8 + 8].copy_from_slice(&u64::from(task.as_u32()).to_le_bytes());
        let mut frame = plain(nr::NURITEO_TRACE, &[op, value]);
        if op == CHECK {
            frame.input(2, &regs).arg(3, len(regs.len()));
        }
        frame.output(4, 4176);
        self.submit(task, &frame).map(|(ret, _)| ret)
    }

    /// `nuriteo_core` with room for `room` bytes.
    fn core(&mut self, task: TaskId, room: usize) -> (i64, Vec<u8>) {
        let mut frame = plain(nr::NURITEO_CORE, &[]);
        frame.output(0, room).arg(1, len(room));
        self.call(task, &frame)
    }

    /// The status of the child that ended, and the `si_code` of `waitid`.
    fn ended(&mut self) -> Option<(i32, i32)> {
        let mut look = plain(nr::WAITID, &[0, 0]);
        // WEXITED | WNOHANG | WNOWAIT
        look.output(2, 128).arg(3, 4 | 1 | 0x0100_0000);
        let (ret, out) = self.call(self.first, &look);
        assert_eq!(ret, 0);
        let info = Siginfo::decode(&out);
        let mut wait = plain(nr::WAIT4, &[-1]);
        wait.output(1, 4).arg(2, 1);
        let (pid, out) = self.call(self.first, &wait);
        let status = i32::from_le_bytes(out[..4].try_into().expect("four"));
        (pid > 0).then_some((status, info.si_code))
    }

    fn exists(&mut self, path: &str) -> bool {
        let mut frame = plain(nr::OPENAT, &[i64::from(at::AT_FDCWD)]);
        frame.input(1, &cstr(path));
        let fd = self.call(self.first, &frame).0;
        assert!(fd >= 0 || fd == errno(Errno::ENOENT), "{path}: {fd}");
        fd >= 0
    }

    fn set(&mut self, task: TaskId, setting: &str, value: &str) -> i64 {
        let mut frame = plain(nr::OPENAT, &[i64::from(at::AT_FDCWD)]);
        let path = if setting.starts_with('/') {
            setting.to_owned()
        } else {
            format!("/proc/sys/kernel/{setting}")
        };
        frame
            .input(1, &cstr(&path))
            .arg(2, i64::from(open::O_WRONLY));
        let fd = self.call(task, &frame).0;
        if fd < 0 {
            return fd;
        }
        let mut write = plain(nr::WRITE, &[fd]);
        write.input(1, value.as_bytes()).arg(2, len(value.len()));
        self.call(task, &write).0
    }

    /// Ends a child by `SIGSEGV` with a core, whose name is wanted.
    fn dies(&mut self) -> TaskId {
        let child = self.fork();
        self.kill(child, SEGV);
        assert_eq!(self.arrive(child, CHECK, 0), Some(DUMP));
        assert!(self.core(child, 1 << 16).0 > 0);
        assert_eq!(self.arrive(child, DUMPED, 1), None);
        assert_eq!(self.ended(), Some((SEGV | 0x80, 3)));
        child
    }
}

fn number(task: TaskId) -> i64 {
    i64::from(task.as_u32())
}

fn plain(nr: u32, args: &[i64]) -> FrameBuilder {
    let mut frame = FrameBuilder::new(nr, 1);
    for (index, arg) in args.iter().enumerate() {
        frame.arg(index, *arg);
    }
    frame
}

/// The type and the content of each note.
fn notes(mut bytes: &[u8]) -> Vec<(u32, Vec<u8>)> {
    let mut all = Vec::new();
    while !bytes.is_empty() {
        let word = |at: usize| u32::from_le_bytes(bytes[at..at + 4].try_into().expect("four"));
        let size = usize::try_from(word(4)).expect("small");
        assert_eq!((word(0), &bytes[12..17]), (5, &b"CORE\0"[..]));
        all.push((word(8), bytes[20..20 + size].to_vec()));
        bytes = &bytes[20 + size.next_multiple_of(4)..];
    }
    all
}

#[test]
fn every_thread_comes_in_before_the_core_is_written() {
    let mut rig = Rig::new();
    let child = rig.fork();
    let (second, third) = (rig.thread(child), rig.thread(child));
    // One waits in a call, one computes.
    let wait = plain(nr::PPOLL, &[0, 0, 0, 0, 8]);
    assert!(rig.submit(second, &wait).is_none());
    rig.kill(child, SEGV);
    assert_eq!(rig.reply(second), Some(-514), "its call is cut short");
    assert_eq!(rig.ended(), None);
    assert_eq!(rig.arrive(child, CHECK, 0), None);
    assert_eq!(rig.arrive(second, CHECK, 0), None);
    // A handler does not run any more.
    let mut take = plain(nr::NURITEO_SIGTAKE, &[]);
    take.output(0, 160);
    let (ret, out) = rig.call(third, &take);
    assert_eq!((ret, out[0]), (0, 1));
    assert_eq!(rig.reply(child), None);
    assert_eq!(rig.arrive(third, CHECK, 0), None);
    assert_eq!(rig.reply(child), Some(DUMP));

    assert_eq!(rig.core(child, 100).0, errno(Errno::ERANGE));
    assert!(!rig.exists("/tmp/core"));
    let (ret, out) = rig.core(child, 1 << 16);
    let out = &out[..usize::try_from(ret).expect("it is made")];
    assert_eq!(out[8..16], (1u64 << 30).to_le_bytes());
    assert_eq!(out[16..24], 0x33u64.to_le_bytes());
    let notes = notes(&out[24..]);
    let kinds: Vec<u32> = notes.iter().map(|(kind, _)| *kind).collect();
    assert_eq!(kinds, [1, 3, 0x5349_4749, 6, 2, 1, 2, 1, 2]);
    let int =
        |bytes: &[u8], at: usize| i32::from_le_bytes(bytes[at..at + 4].try_into().expect("four"));
    let status = &notes[0].1;
    assert_eq!(status.len(), 376);
    assert_eq!([int(status, 0), int(status, 12)], [SEGV, SEGV]);
    // Each thread by its number and its program counter, which is the same here.
    for (note, task) in [(0, child), (5, second), (7, third)] {
        let (_, status) = &notes[note];
        assert_eq!(i64::from(int(status, 32)), number(task));
        assert_eq!(i64::from(int(status, 112)), number(task));
    }
    let info = &notes[1].1;
    assert_eq!((info.len(), &info[40..48]), (136, &b"program\0"[..]));
    assert_eq!(info[56..67], b"program -x\0"[..]);
    assert_eq!(Siginfo::decode(&notes[2].1).si_signo, SEGV);

    assert_eq!(rig.arrive(child, DUMPED, 1), None);
    assert_eq!(rig.ended(), Some((SEGV | 0x80, 3)));
    assert!(rig.exists("/tmp/core"));
}

#[test]
fn some_ends_leave_no_core() {
    let mut rig = Rig::new();
    let quiet = |rig: &mut Rig, signal: i32| {
        let child = rig.fork();
        rig.kill(child, signal);
        assert_eq!(rig.ended(), Some((signal, 2)), "signal {signal}");
    };
    quiet(&mut rig, signal::SIGTERM.cast_signed());
    let root = rig.root;
    assert!(rig.set(root, "core_pattern", "|/bin/handler %p\n") > 0);
    quiet(&mut rig, SEGV);
    assert!(rig.set(root, "core_pattern", "core\n") > 0);
    let first = rig.first;
    rig.limit(first, 4095);
    quiet(&mut rig, SEGV);
    rig.limit(first, u64::MAX);
    assert_eq!(rig.call(first, &plain(nr::PRCTL, &[DUMPABLE, 0])).0, 0);
    quiet(&mut rig, SEGV);
    assert_eq!(rig.call(first, &plain(nr::PRCTL, &[DUMPABLE, 1])).0, 0);

    // One that could not be written is not told of.
    let child = rig.fork();
    rig.kill(child, SEGV);
    assert_eq!(rig.arrive(child, CHECK, 0), Some(DUMP));
    assert_eq!(rig.arrive(child, DUMPED, 0), None);
    assert_eq!(rig.ended(), Some((SEGV, 2)));
    // `SIGKILL` does not wait for the core.
    let child = rig.fork();
    rig.kill(child, SEGV);
    rig.kill(child, KILL);
    assert_eq!(rig.ended(), Some((KILL, 2)));
    // Nor does a thread that never comes keep the process.
    let child = rig.fork();
    rig.thread(child);
    rig.kill(child, SEGV);
    assert_eq!(rig.arrive(child, CHECK, 0), None);
    rig.clock.advance(6_000_000_000);
    rig.kernel.tick();
    assert_eq!(rig.reply(child), Some(DUMP));
    rig.arrive(child, DUMPED, 1);
    assert_eq!(rig.ended(), Some((SEGV | 0x80, 3)));
    // Without a signal nothing asks for one.
    let child = rig.fork();
    assert_eq!(rig.arrive(child, CHECK, 0), Some(GO | 8));
    assert_eq!(rig.core(child, 1 << 16).0, errno(Errno::EPERM));
}

#[test]
fn the_pattern_names_the_file() {
    let mut rig = Rig::new();
    let (root, first) = (rig.root, rig.first);
    assert_eq!(rig.set(first, "core_pattern", "x"), errno(Errno::EACCES));
    assert!(rig.set(root, "core_uses_pid", "1") > 0);
    let child = rig.dies();
    assert!(rig.exists(&format!("/tmp/core.{}", child.as_u32())));
    assert!(rig.set(root, "core_pattern", "/tmp/%e-%f-%E-%s-%%-%p-%q%") > 0);
    let child = rig.dies();
    let name = format!("program-program-!bin!some!program-11-%-{}-", child.as_u32());
    assert!(rig.exists(&format!("/tmp/{name}")), "{name}");
}

#[test]
fn a_process_says_which_memory_is_in_its_core() {
    const FILTER: &str = "/proc/self/coredump_filter";
    let mut rig = Rig::new();
    let first = rig.first;
    for wrong in ["", "x", "0x", "8 1"] {
        assert_eq!(
            rig.set(first, FILTER, wrong),
            errno(Errno::EINVAL),
            "{wrong}"
        );
    }
    for (written, kept) in [("0x1\n", 1), ("017", 15), ("65535", 0x1ff), ("0", 0)] {
        assert!(rig.set(first, FILTER, written) > 0);
        // A child has its parent's.
        let child = rig.fork();
        rig.kill(child, SEGV);
        assert_eq!(rig.arrive(child, CHECK, 0), Some(DUMP));
        let (ret, out) = rig.core(child, 1 << 16);
        assert!(ret > 0);
        assert_eq!(out[16..24], u64::to_le_bytes(kept), "{written}");
        rig.arrive(child, DUMPED, 1);
        rig.ended();
    }
    // That of another user's process is not to be changed.
    let other = format!("/proc/{}/coredump_filter", rig.root.as_u32());
    assert_eq!(rig.set(first, &other, "1"), errno(Errno::EACCES));
}
