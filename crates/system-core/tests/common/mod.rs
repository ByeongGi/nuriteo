//! Helpers shared by the kernel integration tests: frames in, return values and outputs out.

#![allow(dead_code)]

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use system_core::abi::{Errno, FrameBuilder, Sigaction, Timespec, at, nr, open};
use system_core::host::{Host, TestClock, TestHost};
use system_core::storage::{Device, DeviceError, MemDevice, Policy, Store};
use system_core::wait::{Slot, SysOutcome};
use system_core::{Kernel, Pid, ProcessImage, TaskId};

/// Decodes and runs one frame; decode failures come back as `-errno` like handler failures.
pub fn call(kernel: &mut Kernel, task: TaskId, builder: &FrameBuilder) -> (i64, Vec<u8>) {
    match kernel.submit(task, Slot::Sync, builder.build()) {
        SysOutcome::Done(reply) => (reply.ret, reply.output().to_vec()),
        other => panic!("unexpected outcome {other:?}"),
    }
}

/// Creates the first process, a child of init, as a host does for its shell.
pub fn first(kernel: &mut Kernel) -> TaskId {
    kernel
        .create_process(Pid::INIT, ProcessImage::default())
        .expect("init exists")
}

/// Boots a kernel on [`TestHost`] with its first process.
pub fn boot_first() -> (Kernel, TaskId) {
    let mut kernel = Kernel::new(TestHost::default());
    let task = first(&mut kernel);
    (kernel, task)
}

/// The first call of the runner of `task`, from which on its CPU time counts.
pub fn begin(kernel: &mut Kernel, task: TaskId) {
    assert_eq!(
        call(kernel, task, &FrameBuilder::new(nr::SCHED_YIELD, 1)).0,
        0
    );
}

/// Installs a handler token for `signal` in the process of `task`, with `flags`.
pub fn catch(kernel: &mut Kernel, task: TaskId, signal: u32, flags: u64) {
    let mut act = vec![0; Sigaction::SIZE];
    Sigaction {
        sa_handler: 0x1000,
        sa_flags: flags,
        sa_restorer: 0,
        sa_mask: 0,
    }
    .encode(&mut act);
    let mut frame = FrameBuilder::new(nr::RT_SIGACTION, 1);
    frame.arg(0, i64::from(signal)).input(1, &act).arg(3, 8);
    assert_eq!(call(kernel, task, &frame).0, 0, "sigaction {signal}");
}

/// Sets `signal` to `SIG_IGN` in the process of `task`.
pub fn ignore(kernel: &mut Kernel, task: TaskId, signal: u32) {
    let mut act = vec![0; Sigaction::SIZE];
    Sigaction {
        sa_handler: 1,
        ..Sigaction::default()
    }
    .encode(&mut act);
    let mut frame = FrameBuilder::new(nr::RT_SIGACTION, 1);
    frame.arg(0, i64::from(signal)).input(1, &act).arg(3, 8);
    assert_eq!(call(kernel, task, &frame).0, 0, "ignore {signal}");
}

/// Sends `signal` to task `target` with `tgkill` from `from`.
pub fn tgkill(kernel: &mut Kernel, from: TaskId, pid: u32, target: TaskId, signal: u32) {
    let mut frame = FrameBuilder::new(nr::TGKILL, 1);
    frame
        .arg(0, i64::from(pid))
        .arg(1, i64::from(target.as_u32()))
        .arg(2, i64::from(signal));
    assert_eq!(call(kernel, from, &frame).0, 0, "tgkill {signal}");
}

pub fn errno(errno: Errno) -> i64 {
    -i64::from(errno.as_raw())
}

pub fn cstr(path: &str) -> Vec<u8> {
    let mut bytes = path.as_bytes().to_vec();
    bytes.push(0);
    bytes
}

pub fn openat(path: &str, flags: u32, mode: i64) -> FrameBuilder {
    let mut builder = FrameBuilder::new(nr::OPENAT, 1);
    builder
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(path))
        .arg(2, i64::from(flags))
        .arg(3, mode);
    builder
}

/// What a [`RecordingHost`] saw, shared with the test that owns the kernel.
#[derive(Debug, Default)]
pub struct Record {
    pub random_chunks: Vec<usize>,
}

/// A [`TestHost`] that records random requests.
pub struct RecordingHost {
    inner: TestHost,
    record: Rc<RefCell<Record>>,
}

impl RecordingHost {
    pub fn new(record: Rc<RefCell<Record>>) -> Self {
        Self {
            inner: TestHost::default(),
            record,
        }
    }
}

impl Host for RecordingHost {
    fn now(&self) -> Timespec {
        self.inner.now()
    }
    fn monotonic(&self) -> Timespec {
        self.inner.monotonic()
    }
    fn random(&mut self, buf: &mut [u8]) {
        self.record.borrow_mut().random_chunks.push(buf.len());
        self.inner.random(buf);
    }
    fn wake_at(&mut self, deadline: Timespec) {
        self.inner.wake_at(deadline);
    }
    fn cpu_count(&self) -> u32 {
        self.inner.cpu_count()
    }
    fn memory_bytes(&self) -> u64 {
        self.inner.memory_bytes()
    }
    fn start_process(&mut self, pid: Pid, image: ProcessImage) -> Result<(), Errno> {
        self.inner.start_process(pid, image)
    }
    fn stop_process(&mut self, pid: Pid) {
        self.inner.stop_process(pid);
    }
    fn signal_pending(&mut self, task: TaskId, pending: bool) {
        self.inner.signal_pending(task, pending);
    }
}

/// A [`TestHost`] with `memory` bytes, whose kernel is short of memory while `low` is set.
pub struct SmallHost {
    pub inner: TestHost,
    pub memory: u64,
    pub low: Rc<Cell<bool>>,
}

impl Host for SmallHost {
    fn now(&self) -> Timespec {
        self.inner.now()
    }
    fn monotonic(&self) -> Timespec {
        self.inner.monotonic()
    }
    fn random(&mut self, buf: &mut [u8]) {
        self.inner.random(buf);
    }
    fn wake_at(&mut self, deadline: Timespec) {
        self.inner.wake_at(deadline);
    }
    fn cpu_count(&self) -> u32 {
        self.inner.cpu_count()
    }
    fn memory_bytes(&self) -> u64 {
        self.memory
    }
    fn low_memory(&mut self) -> bool {
        self.low.get()
    }
    fn start_process(&mut self, pid: Pid, image: ProcessImage) -> Result<(), Errno> {
        self.inner.start_process(pid, image)
    }
    fn stop_process(&mut self, pid: Pid) {
        self.inner.stop_process(pid);
    }
    fn signal_pending(&mut self, task: TaskId, pending: bool) {
        self.inner.signal_pending(task, pending);
    }
}

/// A device that outlives the kernel using it, so a test can reopen what a kernel left, and
/// that fails every call once told to.
#[derive(Debug, Clone, Default)]
pub struct SharedDevice<D = MemDevice> {
    pub files: Rc<RefCell<D>>,
    pub failing: Rc<Cell<bool>>,
}

impl<D> SharedDevice<D> {
    fn check(&self) -> Result<(), DeviceError> {
        if self.failing.get() {
            return Err(DeviceError::new(-5, "device failed"));
        }
        Ok(())
    }
}

impl<D: Device + Clone> SharedDevice<D> {
    pub fn new(device: D) -> Self {
        Self {
            files: Rc::new(RefCell::new(device)),
            failing: Rc::new(Cell::new(false)),
        }
    }

    /// A copy of what the device holds now, for a reboot that must not disturb the kernel still
    /// using this one.
    pub fn copy(&self) -> Self {
        Self {
            files: Rc::new(RefCell::new(self.files.borrow().clone())),
            failing: Rc::new(Cell::new(false)),
        }
    }

    /// Opens the store the device holds, as a boot does.
    pub fn open(&self) -> Store<Self> {
        self.open_with(Policy::default())
    }

    pub fn open_with(&self, policy: Policy) -> Store<Self> {
        Store::open(self.clone(), policy).expect("the store opens")
    }
}

impl<D: Device> Device for SharedDevice<D> {
    fn list(&mut self) -> Result<Vec<String>, DeviceError> {
        self.check()?;
        self.files.borrow_mut().list()
    }
    fn len(&mut self, name: &str) -> Result<Option<u64>, DeviceError> {
        self.check()?;
        self.files.borrow_mut().len(name)
    }
    fn read_at(&mut self, name: &str, off: u64, buf: &mut [u8]) -> Result<usize, DeviceError> {
        self.check()?;
        self.files.borrow_mut().read_at(name, off, buf)
    }
    fn write_at(&mut self, name: &str, off: u64, data: &[u8]) -> Result<(), DeviceError> {
        self.check()?;
        self.files.borrow_mut().write_at(name, off, data)
    }
    fn truncate(&mut self, name: &str, len: u64) -> Result<(), DeviceError> {
        self.check()?;
        self.files.borrow_mut().truncate(name, len)
    }
    fn flush(&mut self, name: &str) -> Result<(), DeviceError> {
        self.check()?;
        self.files.borrow_mut().flush(name)
    }
    fn remove(&mut self, name: &str) -> Result<(), DeviceError> {
        self.check()?;
        self.files.borrow_mut().remove(name)
    }
}

/// A kernel on [`TestHost`] driven as one task.
pub struct Session {
    pub kernel: Kernel,
    pub task: TaskId,
    clock: Option<TestClock>,
}

impl Session {
    pub fn new() -> Self {
        let host = TestHost::default();
        let clock = host.clock();
        Self::booted(Kernel::new(host), Some(clock))
    }

    pub fn with_host(host: impl Host + 'static) -> Self {
        Self::booted(Kernel::new(host), None)
    }

    /// Moves the [`TestHost`] clock forward.
    pub fn advance(&self, nanos: i64) {
        self.clock
            .as_ref()
            .expect("the session owns its test clock")
            .advance(nanos);
    }

    /// A kernel whose `/` is the store on `device`.
    pub fn on_device<D: Device + Clone + 'static>(device: &SharedDevice<D>) -> Self {
        Self::on_store(device.open())
    }

    /// A kernel whose `/` is `store`.
    pub fn on_store(store: impl system_core::storage::FileStore + 'static) -> Self {
        let host = TestHost::default();
        let clock = host.clock();
        let kernel = Kernel::with_root(host, Box::new(store)).expect("the seeds fit");
        Self::booted(kernel, Some(clock))
    }

    fn booted(mut kernel: Kernel, clock: Option<TestClock>) -> Self {
        let task = first(&mut kernel);
        Self {
            kernel,
            task,
            clock,
        }
    }

    pub fn run(&mut self, builder: &FrameBuilder) -> (i64, Vec<u8>) {
        call(&mut self.kernel, self.task, builder)
    }

    pub fn ret(&mut self, builder: &FrameBuilder) -> i64 {
        self.run(builder).0
    }

    pub fn open(&mut self, path: &str, flags: u32) -> i64 {
        self.ret(&openat(path, flags, 0o644))
    }

    pub fn close(&mut self, fd: i64) {
        let mut close = FrameBuilder::new(nr::CLOSE, 1);
        close.arg(0, fd);
        assert_eq!(self.ret(&close), 0, "close {fd}");
    }

    pub fn write_file(&mut self, path: &str, data: &[u8]) {
        let fd = self.open(path, open::O_CREAT | open::O_WRONLY | open::O_TRUNC);
        assert!(fd >= 0, "create {path}: {fd}");
        let mut write = FrameBuilder::new(nr::WRITE, 1);
        write.arg(0, fd).input(1, data).arg(2, len(data.len()));
        assert_eq!(self.ret(&write), len(data.len()), "write {path}");
        self.close(fd);
    }

    /// Reads a whole file with `openat`, `read`, and `close`.
    pub fn read_file(&mut self, path: &str) -> Result<Vec<u8>, i64> {
        let fd = self.open(path, open::O_RDONLY);
        if fd < 0 {
            return Err(fd);
        }
        let mut data = Vec::new();
        loop {
            let mut read = FrameBuilder::new(nr::READ, 1);
            read.arg(0, fd).output(1, 4096).arg(2, 4096);
            let (n, out) = self.run(&read);
            if n <= 0 {
                self.close(fd);
                return if n == 0 { Ok(data) } else { Err(n) };
            }
            data.extend_from_slice(&out[..usize::try_from(n).expect("positive")]);
        }
    }

    pub fn readlink(&mut self, path: &str) -> Result<Vec<u8>, i64> {
        let mut readlink = FrameBuilder::new(nr::READLINKAT, 1);
        readlink
            .arg(0, i64::from(at::AT_FDCWD))
            .input(1, &cstr(path))
            .output(2, 4096)
            .arg(3, 4096);
        let (n, out) = self.run(&readlink);
        if n < 0 {
            return Err(n);
        }
        Ok(out[..usize::try_from(n).expect("positive")].to_vec())
    }

    /// Names `getdents64` lists for a directory, in listing order.
    pub fn list(&mut self, path: &str) -> Vec<(String, u8)> {
        let fd = self.open(path, open::O_RDONLY | open::O_DIRECTORY);
        assert!(fd >= 0, "open {path}: {fd}");
        let mut getdents = FrameBuilder::new(nr::GETDENTS64, 1);
        getdents.arg(0, fd).output(1, 8192).arg(2, 8192);
        let (n, out) = self.run(&getdents);
        assert!(n > 0, "getdents {path}: {n}");
        self.close(fd);
        dirents(&out[..usize::try_from(n).expect("positive")])
    }
}

/// The names of the entries `getdents64` gave, and what kind each is.
pub fn dirents(mut rest: &[u8]) -> Vec<(String, u8)> {
    let mut names = Vec::new();
    while !rest.is_empty() {
        let reclen = usize::from(u16::from_le_bytes([rest[16], rest[17]]));
        let name = &rest[19..reclen];
        let end = name
            .iter()
            .position(|byte| *byte == 0)
            .unwrap_or(name.len());
        names.push((String::from_utf8_lossy(&name[..end]).into_owned(), rest[18]));
        rest = &rest[reclen..];
    }
    names
}

pub fn len(n: usize) -> i64 {
    i64::try_from(n).expect("small")
}

/// Runs `test` on a stack as small as that of the kernel in a browser, and fails when it takes
/// more than `seconds`: what would hang or recurse without end fails then, and does not take
/// the other tests with it.
pub fn bounded(seconds: u64, test: impl FnOnce() + Send + 'static) {
    const STACK: usize = 1 << 20;
    let (done, over) = std::sync::mpsc::channel();
    let run = move || {
        test();
        let _ = done.send(());
    };
    let thread = std::thread::Builder::new().stack_size(STACK).spawn(run);
    let thread = thread.expect("a thread starts");
    match over.recv_timeout(std::time::Duration::from_secs(seconds)) {
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
            panic!("it takes more than {seconds} seconds")
        }
        _ => {
            if let Err(panic) = thread.join() {
                std::panic::resume_unwind(panic);
            }
        }
    }
}

/// Numbers that look random and are the same for the same seed.
#[derive(Clone)]
pub struct Dice(u64);

impl Dice {
    pub fn new(seed: u64) -> Self {
        Self(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1)
    }

    pub fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }

    /// One of the numbers below `end`.
    pub fn below(&mut self, end: usize) -> usize {
        usize::try_from((self.next() >> 32) % end as u64).expect("small")
    }

    pub fn of<'a, T>(&mut self, all: &'a [T]) -> &'a T {
        &all[self.below(all.len())]
    }
}

/// How many cases a fuzz test does: `few`, or what `NURITEO_FUZZ_CASES` says.
pub fn cases(few: u64) -> u64 {
    let asked = std::env::var("NURITEO_FUZZ_CASES").ok();
    asked.map_or(few, |asked| asked.parse().expect("a number"))
}
