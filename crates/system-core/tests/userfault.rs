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
        read.arg(0, fd).output(1, 32).arg(2, 32);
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
    // The features that were asked for.
    assert_eq!(rig.act(fd, REGISTER, 0, 4, MISSING), THREAD_ID);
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

const SETTLED: i64 = 5;
const REMAP: i64 = 6;
const REMOVE: i64 = 7;
const ASYNC: i64 = 8;
const FORKS: i64 = 9;
const EVERY: i64 = -1;
const SERVED: i64 = -2;
const CHANGES: i64 = 256;
const EVENT_FORK: i64 = 1 << 1;
const EVENT_REMAP: i64 = 1 << 2;
const EVENT_REMOVE: i64 = 1 << 3;
const EVENT_UNMAP: i64 = 1 << 6;
const MINOR_SHMEM: i64 = 1 << 10;
const WP_ASYNC: i64 = 1 << 15;
const MINOR: i64 = 4;

impl Rig {
    fn fork(&mut self) -> TaskId {
        let mut fork = FrameBuilder::new(nr::NURITEO_FORK, 1);
        fork.arg(0, 1).arg(2, 17).arg(3, -1);
        let pid = common::call(&mut self.kernel, self.main, &fork).0;
        TaskId::from_raw(u32::try_from(pid).expect("a child"))
    }

    fn fault(&mut self, task: TaskId, page: i64, flags: i64) -> Option<i64> {
        let args = [AT + page * PAGE, flags, 0, 0];
        self.submit(task, nr::NURITEO_USERFAULT_WAIT, &args)
    }
}

#[test]
fn a_child_has_a_file_of_its_own_for_who_follows_its_parent() {
    let mut rig = Rig::new();
    let fd = rig.watcher(EVENT_FORK);
    assert_eq!(rig.act(EVERY, FORKS, 0, 0, 0), 0);
    rig.act(fd, REGISTER, 0, 4, MISSING);
    assert_eq!(rig.act(EVERY, FORKS, 0, 0, 0), 1);
    let child = rig.fork();
    let follower = rig.thread();
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, fd).output(1, 64).arg(2, 64);
    // The one that forked waits until somebody read of it.
    let waits = rig.submit(rig.main, nr::NURITEO_USERFAULT, &[EVERY, SETTLED, 0, 0, 0]);
    assert_eq!(waits, None);
    // With no room for the descriptor it is still to be read.
    let files = |soft: u64| {
        let mut limit = FrameBuilder::new(nr::PRLIMIT64, 1);
        let value = [soft.to_le_bytes(), 4096_u64.to_le_bytes()].concat();
        limit.arg(0, 0).arg(1, 7).input(2, &value).output(3, 16);
        limit
    };
    assert_eq!(common::call(&mut rig.kernel, follower, &files(1)).0, 0);
    let (ret, _) = common::call(&mut rig.kernel, follower, &read);
    assert_eq!(ret, errno(Errno::EMFILE));
    assert_eq!(rig.replies(), []);
    assert_eq!(common::call(&mut rig.kernel, follower, &files(1024)).0, 0);
    let (ret, out) = common::call(&mut rig.kernel, follower, &read);
    assert_eq!((ret, out[0]), (32, 0x13));
    assert_eq!(rig.replies(), [(rig.main, 0)]);
    let theirs = i64::from(u32::from_le_bytes(out[8..12].try_into().expect("four")));
    assert_ne!(theirs, fd);
    assert_eq!(rig.fault(child, 1, 0), None);
    assert_eq!(rig.message(fd), Err(errno(Errno::EAGAIN)));
    let told = rig.message(theirs).expect("the child's fault");
    assert_eq!(told[2], u64::try_from(AT + PAGE).expect("an address"));
    // Closed, nobody watches the child's memory.
    assert_eq!(rig.ret(rig.main, nr::CLOSE, &[theirs]), 0);
    assert_eq!(rig.replies(), [(child, 1)]);
}

#[test]
fn what_is_done_to_the_memory_is_told_and_waited_for() {
    let mut rig = Rig::new();
    let fd = rig.watcher(EVENT_REMAP | EVENT_REMOVE | EVENT_UNMAP);
    rig.act(fd, REGISTER, 0, 4, MISSING);
    let at = |page: i64| u64::try_from(AT + page * PAGE).expect("an address");
    assert_eq!(rig.act(EVERY, REMOVE, 8, 1, 0), 0);
    assert_eq!(rig.act(EVERY, REMOVE, 1, 1, 0), 1);
    // What is put there now may be of no use.
    assert_eq!(rig.act(fd, CHECK, 0, 1, CHANGES), errno(Errno::EAGAIN));
    assert_eq!(rig.act(fd, CHECK, 0, 1, 0), 0);
    assert_eq!(rig.message(fd), Ok([0x15, at(1), at(2), 0]));
    assert_eq!(rig.act(fd, CHECK, 0, 1, CHANGES), 0);
    assert_eq!(rig.act(EVERY, SETTLED, 0, 0, 0), 0);
    // Only of what is registered.
    assert_eq!(rig.act(EVERY, REMOVE, 3, 4, 0), 1);
    assert_eq!(rig.message(fd), Ok([0x15, at(3), at(4), 0]));
    // Two pages go to 20, where they are three.
    let to = (AT / PAGE + 20) | 3 << 32;
    assert_eq!(rig.act(EVERY, REMAP, 2, 2, to), 1);
    assert_eq!(rig.message(fd), Ok([0x14, at(2), at(20), 2 * 4096]));
    assert_eq!(rig.message(fd), Ok([0x16, at(2), at(4), 0]));
    assert_eq!(rig.act(fd, CHECK, 20, 3, MISSING), 0);
    assert_eq!(rig.act(fd, CHECK, 2, 1, MISSING), errno(Errno::ENOENT));
    assert_eq!(rig.act(EVERY, UNREGISTER, 0, 2, 0), 1);
    assert_eq!(rig.message(fd), Ok([0x16, at(0), at(2), 0]));
    assert_eq!(rig.act(EVERY, UNREGISTER, 0, 2, 0), 0);
}

#[test]
fn another_process_has_the_runner_put_the_page_there() {
    let mut rig = Rig::new();
    let fd = rig.watcher(0);
    rig.act(fd, REGISTER, 0, 4, MISSING);
    let other = rig.fork();
    let misses = rig.thread();
    // In a call, which no signal ends.
    let args = [AT, 1, 0, 1];
    assert_eq!(rig.submit(misses, nr::NURITEO_USERFAULT_WAIT, &args), None);
    let check = [fd, CHECK, AT, PAGE, 0];
    let refused = rig.ret(other, nr::NURITEO_USERFAULT, &check);
    assert_eq!(refused, errno(Errno::ESRCH));
    let ask = |fd: i64| {
        let mut ask = FrameBuilder::new(nr::NURITEO_USERFAULT_ASK, 1);
        ask.arg(0, fd)
            .arg(1, 0xc028_aa03)
            .input(2, b"what it is given");
        ask.arg(3, 16).output(4, 48);
        ask.build()
    };
    let main = rig.main;
    let asked = rig.kernel.submit(other, Slot::Sync, ask(fd));
    assert_eq!(asked, SysOutcome::Blocked);
    // Whose thread is asked is the kernel's choice: here the one that runs.
    let trace = |rig: &mut Rig, task: TaskId, op: i64, state: &[u8]| {
        let mut frame = FrameBuilder::new(nr::NURITEO_TRACE, 1);
        frame.arg(0, op).arg(1, common::len(state.len()));
        frame.input(2, state).arg(3, common::len(state.len()));
        frame.output(4, 4176);
        common::call(&mut rig.kernel, task, &frame)
    };
    let (next, reply) = trace(&mut rig, main, 7, &[]);
    assert_eq!(next, 64);
    assert_eq!(reply[..4], 0xc028_aa03_u32.to_le_bytes());
    assert_eq!(&reply[16..32], b"what it is given");
    // While it does it, the file is at hand by no descriptor.
    assert_eq!(rig.act(SERVED, CHECK, 0, 1, 0), 0);
    assert_eq!(rig.act(SERVED, WAKE, 0, 1, 1), 0);
    assert_eq!(rig.replies(), [(misses, 0)]);
    let (next, _) = trace(&mut rig, main, 8, &[7; 48]);
    assert_eq!(next & 3, 0);
    assert_eq!(rig.replies(), [(other, 48)]);
    assert_eq!(rig.act(SERVED, CHECK, 0, 1, 0), errno(Errno::EBADF));
    // The memory goes with its process.
    rig.kernel.submit(
        main,
        Slot::Sync,
        FrameBuilder::new(nr::EXIT_GROUP, 1).build(),
    );
    assert!(matches!(
        rig.kernel.submit(other, Slot::Sync, ask(fd)),
        SysOutcome::Done(reply) if reply.ret == errno(Errno::ESRCH)
    ));
}

#[test]
fn a_page_that_is_there_waits_only_where_that_is_asked_for() {
    let mut rig = Rig::new();
    let fd = rig.watcher(MINOR_SHMEM | WP_ASYNC);
    rig.act(fd, REGISTER, 0, 1, MISSING);
    rig.act(fd, REGISTER, 1, 1, MINOR);
    rig.act(fd, REGISTER, 2, 2, PROTECT);
    let main = rig.main;
    assert_eq!(rig.fault(main, 0, 4), Some(3));
    assert_eq!(rig.fault(main, 1, 0), Some(3));
    // Written without a word to anybody.
    assert_eq!(rig.fault(main, 2, 3), Some(4));
    assert_eq!(rig.act(EVERY, ASYNC, 2, 2, 0), 1);
    assert_eq!(rig.act(EVERY, ASYNC, 1, 2, 0), 0);
    let waits = rig.thread();
    assert_eq!(rig.fault(waits, 1, 4), None);
    assert_eq!(rig.message(fd).expect("a fault")[1], 4);
}
