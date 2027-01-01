//! Barriers between threads, and userfaultfd: what the kernel does of them.

#![cfg(feature = "kernel")]

mod common;

use common::errno;
use system_core::abi::{Errno, FrameBuilder, nr, open};
use system_core::host::{TestHost, TestRunners};
use system_core::wait::{Slot, SysOutcome};
use system_core::{ImageKind, Kernel, Pid, ProcessImage, TaskId};

const PAGE: i64 = 4096;
const AT: i64 = 0x10_0000;
const API: i64 = 0;
const REGISTER: i64 = 1;
const UNREGISTER: i64 = 2;
const CHECK: i64 = 3;
const WAKE: i64 = 4;
const MISSING: i64 = 1;
const PROTECT: i64 = 2;
const GLOBAL: i64 = 1;
const PRIVATE: i64 = 8;
const THREAD_ID: i64 = 1 << 8;

struct Rig {
    kernel: Kernel,
    runners: TestRunners,
    main: TaskId,
}

impl Rig {
    /// A riscv64 program that runs as root.
    fn new() -> Self {
        let host = TestHost::default();
        let runners = host.runners();
        let mut kernel = Kernel::new(host);
        let image = ProcessImage {
            path: b"/bin/program".to_vec(),
            kind: ImageKind::Elf,
            ..ProcessImage::default()
        };
        let main = kernel
            .create_process_as(Pid::INIT, image, true)
            .expect("init lives");
        Self {
            kernel,
            runners,
            main,
        }
    }

    fn thread(&mut self) -> TaskId {
        self.kernel.create_thread(self.main).expect("main exists")
    }

    fn submit(&mut self, task: TaskId, number: u32, args: &[i64]) -> Option<i64> {
        let mut frame = FrameBuilder::new(number, 1);
        for (index, arg) in args.iter().enumerate() {
            frame.arg(index, *arg);
        }
        match self.kernel.submit(task, Slot::Sync, frame.build()) {
            SysOutcome::Done(reply) => Some(reply.ret),
            SysOutcome::Blocked => None,
            SysOutcome::Exited => panic!("the caller is gone"),
        }
    }

    fn ret(&mut self, task: TaskId, number: u32, args: &[i64]) -> i64 {
        self.submit(task, number, args).expect("does not wait")
    }

    fn replies(&mut self) -> Vec<(TaskId, i64)> {
        self.kernel
            .completions()
            .map(|reply| (reply.task, reply.ret))
            .collect()
    }

    /// A userfaultfd that is ready, which does not wait.
    fn watcher(&mut self, features: i64) -> i64 {
        let flags = i64::from(open::O_NONBLOCK);
        let fd = self.ret(self.main, nr::USERFAULTFD, &[flags]);
        assert!(fd >= 0, "{fd}");
        assert!(self.ret(self.main, nr::NURITEO_USERFAULT, &[fd, API, 0, 0, features]) > 0);
        fd
    }

    fn act(&mut self, fd: i64, op: i64, page: i64, pages: i64, arg: i64) -> i64 {
        let args = [fd, op, AT + page * PAGE, pages * PAGE, arg];
        self.ret(self.main, nr::NURITEO_USERFAULT, &args)
    }

    fn message(&mut self, fd: i64) -> Result<[u64; 4], i64> {
        let mut read = FrameBuilder::new(nr::READ, 1);
        read.arg(0, fd).output(1, 64).arg(2, 64);
        let (ret, out) = common::call(&mut self.kernel, self.main, &read);
        if ret < 0 {
            return Err(ret);
        }
        assert_eq!(ret, 32);
        let words = out[..32].chunks_exact(8);
        let words: Vec<u64> = words
            .map(|word| u64::from_le_bytes(word.try_into().expect("eight")))
            .collect();
        Ok(words.try_into().expect("four"))
    }
}

#[test]
fn a_barrier_waits_for_the_threads_that_run() {
    let mut rig = Rig::new();
    let (main, runs, waits) = (rig.main, rig.thread(), rig.thread());
    assert_eq!(
        rig.ret(main, nr::MEMBARRIER, &[PRIVATE, 0, 0]),
        errno(Errno::EPERM)
    );
    assert_eq!(rig.ret(main, nr::MEMBARRIER, &[PRIVATE << 1, 0, 0]), 0);
    // A thread that is in a call is out of its program.
    let event = rig.ret(main, nr::EVENTFD2, &[0, 0]);
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, event).output(1, 8).arg(2, 8);
    let blocked = rig.kernel.submit(waits, Slot::Sync, read.build());
    assert_eq!(blocked, SysOutcome::Blocked);
    assert_eq!(rig.submit(main, nr::MEMBARRIER, &[PRIVATE, 0, 0]), None);
    assert_eq!(rig.runners.flagged(), [runs]);
    assert!(rig.replies().is_empty());
    assert!(rig.ret(runs, nr::GETPID, &[]) > 0);
    assert_eq!(rig.replies(), [(main, 0)]);
    assert!(rig.runners.flagged().is_empty());

    // Two at a time: the second is in a call itself.
    assert_eq!(rig.submit(main, nr::MEMBARRIER, &[GLOBAL, 0, 0]), None);
    assert_eq!(rig.submit(runs, nr::NURITEO_BARRIER, &[]), Some(0));
    assert_eq!(rig.replies(), [(main, 0)]);

    // One that ends passes none.
    assert_eq!(rig.submit(main, nr::MEMBARRIER, &[PRIVATE, 0, 0]), None);
    rig.kernel
        .submit(runs, Slot::Sync, FrameBuilder::new(nr::EXIT, 1).build());
    assert_eq!(rig.replies(), [(main, 0)]);
    assert_eq!(
        rig.ret(main, nr::MEMBARRIER, &[1 << 7, 0, 0]),
        errno(Errno::EINVAL)
    );
}

#[test]
fn a_fault_waits_until_its_page_is_put_in_place() {
    let mut rig = Rig::new();
    let thread = rig.thread();
    let fd = rig.watcher(THREAD_ID);
    assert_eq!(rig.act(fd, REGISTER, 0, 4, MISSING), 0);
    assert_eq!(rig.act(fd, CHECK, 1, 3, MISSING), 0);
    assert_eq!(rig.act(fd, CHECK, 1, 4, MISSING), errno(Errno::ENOENT));
    assert_eq!(rig.act(fd, CHECK, 1, 1, PROTECT), errno(Errno::ENOENT));
    let other = rig.watcher(0);
    assert_eq!(rig.act(other, REGISTER, 3, 2, MISSING), errno(Errno::EBUSY));

    assert_eq!(rig.message(fd), Err(errno(Errno::EAGAIN)));
    let wait = [AT + PAGE + 20, 1, 0, 0];
    assert_eq!(rig.submit(thread, nr::NURITEO_USERFAULT_WAIT, &wait), None);
    let id = u64::from(thread.as_u32());
    let page = (AT + PAGE).cast_unsigned();
    assert_eq!(rig.message(fd), Ok([0x12, 1, page, id]));
    assert_eq!(rig.message(fd), Err(errno(Errno::EAGAIN)), "told once");
    // Another page is not the one.
    assert_eq!(rig.act(fd, WAKE, 0, 1, 1), 0);
    assert!(rig.replies().is_empty());
    assert_eq!(rig.act(fd, WAKE, 1, 1, 2), 0);
    assert_eq!(rig.replies(), [(thread, 0)]);
    // One that looked before the page was there does not wait for it.
    let late = [AT + PAGE, 0, 1, 0];
    assert_eq!(rig.ret(thread, nr::NURITEO_USERFAULT_WAIT, &late), 0);

    // What is unmapped, or whose userfaultfd is closed, is nobody's.
    assert_eq!(rig.act(-1, UNREGISTER, 1, 1, 0), 0);
    assert_eq!(
        rig.ret(thread, nr::NURITEO_USERFAULT_WAIT, &[AT + PAGE, 0, 2, 0]),
        1
    );
    assert_eq!(
        rig.submit(thread, nr::NURITEO_USERFAULT_WAIT, &[AT, 0, 2, 0]),
        None
    );
    assert_eq!(rig.ret(rig.main, nr::CLOSE, &[fd]), 0);
    assert_eq!(rig.replies(), [(thread, 1)]);
    assert_eq!(
        rig.ret(thread, nr::NURITEO_USERFAULT_WAIT, &[AT, 0, 2, 0]),
        1
    );
}

#[test]
fn a_child_has_its_parents_userfaultfd_and_not_its_memory() {
    let mut rig = Rig::new();
    let fd = rig.watcher(0);
    assert_eq!(rig.act(fd, REGISTER, 0, 1, MISSING), 0);
    let pid = rig.ret(rig.main, nr::NURITEO_FORK, &[0, 0, 17]);
    let child = TaskId::main(Pid::from_raw(u32::try_from(pid).expect("a pid")));
    let args = [fd, WAKE, AT, PAGE, 1];
    assert_eq!(
        rig.ret(child, nr::NURITEO_USERFAULT, &args),
        errno(Errno::ESRCH)
    );
    assert_eq!(
        rig.ret(child, nr::NURITEO_USERFAULT_WAIT, &[AT, 0, 0, 0]),
        1
    );
}
