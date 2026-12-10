//! What the kernel asks of its embedder: clocks, randomness, wakeups, storage, and runners.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use std::net::SocketAddr;

pub use crate::socket::net::ConnId;

use crate::abi::{Errno, Timespec};
use crate::task::{Pid, ProcessImage, TaskId};

/// Services the browser or native host provides to the kernel.
pub trait Host {
    /// Wall-clock time.
    fn now(&self) -> Timespec;
    /// Monotonic time shared by every process.
    fn monotonic(&self) -> Timespec;
    /// Fills `buf` with random bytes.
    fn random(&mut self, buf: &mut [u8]);
    /// Asks the host to call back into the kernel at the monotonic `deadline`.
    fn wake_at(&mut self, deadline: Timespec);
    /// The persistent storage backend.
    fn storage(&mut self) -> &mut dyn Storage;
    /// Number of CPUs processes may use, as `sched_getaffinity` and `/proc/cpuinfo` report.
    fn cpu_count(&self) -> u32;
    /// Bytes of memory, as `sysinfo` and `/proc/meminfo` report.
    fn memory_bytes(&self) -> u64;
    /// Starts a runner for the new process `pid`, whose main task id equals the pid.
    ///
    /// A runner that fails later is reported with [`HostEvent::StartFailed`].
    ///
    /// # Errors
    ///
    /// The errno `nuriteo_spawn` returns when the runner cannot be created; the child is then
    /// discarded.
    fn start_process(&mut self, pid: Pid, image: ProcessImage) -> Result<(), Errno>;
    /// Stops the runner of `pid`, which has exited or was killed; called once per process.
    fn stop_process(&mut self, pid: Pid);
    /// Raises or lowers the signal word of `task`: whether it has a signal whose handler the
    /// runner must run, taken with `nuriteo_sigtake`.
    fn signal_pending(&mut self, task: TaskId, pending: bool);
    /// Events for the host's watch subscriptions arrived in an empty queue; the host takes
    /// them with `Kernel::watch_events`.
    fn watch_ready(&mut self) {}
    /// Opens an outbound TCP connection to a non-loopback `addr` for `conn`; the host answers
    /// later with [`HostEvent::NetConnected`] or [`HostEvent::NetFailed`].
    ///
    /// # Errors
    ///
    /// The errno `connect` returns at once; without a relay that is `ENETUNREACH`.
    fn net_connect(&mut self, conn: ConnId, addr: SocketAddr) -> Result<(), Errno> {
        let _ = (conn, addr);
        Err(Errno::ENETUNREACH)
    }
    /// Bytes or the end of the guest's stream wait in `Kernel::net_take` for `conn`; called
    /// when they arrive in an empty buffer.
    fn net_send_ready(&mut self, conn: ConnId) {
        let _ = conn;
    }
    /// The guest read from `conn` after `Kernel::net_give` took less than offered; the host
    /// may offer the rest.
    fn net_recv_ready(&mut self, conn: ConnId) {
        let _ = conn;
    }
    /// The guest aborted `conn` (it closed with unread data or a zero linger); the host resets
    /// the remote connection and forgets it.
    fn net_reset(&mut self, conn: ConnId) {
        let _ = conn;
    }
    /// A TCP listener started or stopped, for the preview.
    fn port_event(&mut self, event: PortEvent) {
        let _ = event;
    }
}

/// An event a host reports after asynchronous work finishes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostEvent {
    /// The runner of `pid` could not start; the process exits with status 127.
    StartFailed(Pid),
    /// The runner of `task` stopped without `exit`, as when its worker crashed or was
    /// terminated; its whole process ends as if killed by `SIGKILL`.
    RunnerLost(TaskId),
    /// The remote end of a relayed connection accepted it.
    NetConnected(ConnId),
    /// A relayed connection could not be made: `ECONNREFUSED`, `ENETUNREACH`,
    /// `EHOSTUNREACH`, or `ETIMEDOUT`.
    NetFailed(ConnId, Errno),
    /// The remote end sent its last byte; the guest reads end of file after what it has.
    NetClosed(ConnId),
    /// The remote end reset the connection.
    NetReset(ConnId),
}

/// A listening TCP socket appeared or went away, for the preview to connect to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PortEvent {
    /// The address the listener is bound to: a wildcard, a loopback address, or `::`.
    pub addr: SocketAddr,
    /// The process that created the socket.
    pub pid: Pid,
    /// `true` when it started listening, `false` when it stopped.
    pub listening: bool,
}

/// Bytes the guest sent on a relayed connection, as `Kernel::net_take` returns them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outbound {
    /// Bytes in order.
    pub data: Vec<u8>,
    /// The guest shut down writing and every byte before it is in `data` or was taken.
    pub fin: bool,
}

/// Identifies one pack file in a storage backend.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct BlobId(pub u64);

/// A byte range appended to a pack file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Extent {
    /// Pack file holding the bytes.
    pub blob: BlobId,
    /// Byte offset inside the pack file.
    pub offset: u64,
    /// Length in bytes.
    pub len: u64,
}

/// The committed journal a backend returns at boot.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StorageImage {
    /// Journal bytes in commit order.
    pub journal: Vec<u8>,
}

/// A storage backend failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum StorageError {
    /// The requested blob or range does not exist.
    NotFound,
    /// The backend failed to read or write.
    Io,
}

impl std::fmt::Display for StorageError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::NotFound => "storage range not found",
            Self::Io => "storage i/o failed",
        })
    }
}

impl std::error::Error for StorageError {}

/// Synchronous log-structured storage: packs of file bytes plus a metadata journal.
pub trait Storage {
    /// Reads bytes of `blob` starting at `off` into `buf`, returning the count read.
    ///
    /// # Errors
    ///
    /// Returns a [`StorageError`] when the blob is missing or the read fails.
    fn read(&mut self, blob: BlobId, off: u64, buf: &mut [u8]) -> Result<usize, StorageError>;
    /// Appends bytes to the current pack.
    ///
    /// # Errors
    ///
    /// Returns a [`StorageError`] when the write fails.
    fn append(&mut self, bytes: &[u8]) -> Result<Extent, StorageError>;
    /// Durably records journal entries.
    ///
    /// # Errors
    ///
    /// Returns a [`StorageError`] when the commit fails.
    fn commit(&mut self, journal: &[u8]) -> Result<(), StorageError>;
    /// Loads the committed journal.
    ///
    /// # Errors
    ///
    /// Returns a [`StorageError`] when the backend cannot be read.
    fn load(&mut self) -> Result<StorageImage, StorageError>;
}

/// Storage held in memory, for tests and throwaway sessions.
#[derive(Debug, Clone, Default)]
pub struct MemoryStorage {
    pack: Vec<u8>,
    journal: Vec<u8>,
}

impl Storage for MemoryStorage {
    fn read(&mut self, blob: BlobId, off: u64, buf: &mut [u8]) -> Result<usize, StorageError> {
        if blob != BlobId(0) {
            return Err(StorageError::NotFound);
        }
        let start = usize::try_from(off).map_err(|_| StorageError::NotFound)?;
        let rest = self.pack.get(start..).ok_or(StorageError::NotFound)?;
        let count = rest.len().min(buf.len());
        buf[..count].copy_from_slice(&rest[..count]);
        Ok(count)
    }

    fn append(&mut self, bytes: &[u8]) -> Result<Extent, StorageError> {
        let offset = self.pack.len() as u64;
        self.pack.extend_from_slice(bytes);
        Ok(Extent {
            blob: BlobId(0),
            offset,
            len: bytes.len() as u64,
        })
    }

    fn commit(&mut self, journal: &[u8]) -> Result<(), StorageError> {
        self.journal.extend_from_slice(journal);
        Ok(())
    }

    fn load(&mut self) -> Result<StorageImage, StorageError> {
        Ok(StorageImage {
            journal: self.journal.clone(),
        })
    }
}

/// A deterministic host: the clock advances one microsecond per reading, random bytes come from
/// a seeded generator, and the machine has [`TestHost::CPUS`] CPUs and [`TestHost::MEMORY`]
/// bytes of memory.
#[derive(Debug)]
pub struct TestHost {
    clock: TestClock,
    state: u64,
    storage: MemoryStorage,
    runners: TestRunners,
    notices: TestNotices,
}

/// Notifications a [`TestHost`] received, shared with the test that drives the kernel.
#[derive(Debug, Clone, Default)]
pub struct TestNotices {
    inner: Rc<RefCell<NoticeLog>>,
}

#[derive(Debug, Default)]
struct NoticeLog {
    watch_ready: u32,
    ports: Vec<PortEvent>,
    relay: bool,
    remotes: Vec<(SocketAddr, Remote)>,
    connects: Vec<(ConnId, SocketAddr)>,
    answered: Vec<ConnId>,
    echo: Vec<(ConnId, Vec<u8>)>,
    closed: Vec<ConnId>,
    resets: Vec<ConnId>,
}

/// How a remote end the [`TestHost`] relay reaches behaves.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Remote {
    /// Sends back every byte, and ends its stream after the guest ends its own.
    Echo,
    /// Refuses the connection.
    Refuse,
    /// Sends these bytes and ends its stream at once.
    Greet(Vec<u8>),
    /// Resets the connection once it is up.
    Reset,
}

impl TestNotices {
    /// How many times the kernel said watch events arrived in an empty queue.
    #[must_use]
    pub fn watch_ready(&self) -> u32 {
        self.inner.borrow().watch_ready
    }

    /// Listener changes the kernel reported, in order.
    #[must_use]
    pub fn ports(&self) -> Vec<PortEvent> {
        self.inner.borrow().ports.clone()
    }

    /// Turns the relay on: connections to `addr` reach `remote`; other addresses refuse.
    pub fn serve(&self, addr: SocketAddr, remote: Remote) {
        let mut log = self.inner.borrow_mut();
        log.relay = true;
        log.remotes.push((addr, remote));
    }

    /// Connections the guest reset, in order.
    #[must_use]
    pub fn resets(&self) -> Vec<ConnId> {
        self.inner.borrow().resets.clone()
    }

    /// Plays every remote end until nothing changes: answers connects, echoes bytes, and ends
    /// streams, through the kernel's relay entry points.
    pub fn pump(&self, kernel: &mut crate::Kernel) {
        loop {
            let mut progress = false;
            let pending: Vec<(ConnId, SocketAddr)> = {
                let log = self.inner.borrow();
                log.connects
                    .iter()
                    .filter(|(conn, _)| !log.answered.contains(conn))
                    .copied()
                    .collect()
            };
            for (conn, addr) in pending {
                progress = true;
                let remote = self.remote(addr);
                self.inner.borrow_mut().answered.push(conn);
                match remote {
                    None | Some(Remote::Refuse) => {
                        kernel.host_event(HostEvent::NetFailed(conn, Errno::ECONNREFUSED));
                    }
                    Some(Remote::Echo) => kernel.host_event(HostEvent::NetConnected(conn)),
                    Some(Remote::Greet(bytes)) => {
                        kernel.host_event(HostEvent::NetConnected(conn));
                        kernel.net_give(conn, &bytes);
                        kernel.host_event(HostEvent::NetClosed(conn));
                    }
                    Some(Remote::Reset) => {
                        kernel.host_event(HostEvent::NetConnected(conn));
                        kernel.host_event(HostEvent::NetReset(conn));
                    }
                }
            }
            let live: Vec<(ConnId, SocketAddr)> = {
                let log = self.inner.borrow();
                log.connects
                    .iter()
                    .filter(|(conn, _)| !log.closed.contains(conn))
                    .copied()
                    .collect()
            };
            for (conn, addr) in live {
                if self.remote(addr) != Some(Remote::Echo) {
                    continue;
                }
                let Some(out) = kernel.net_take(conn, 65_536) else {
                    continue;
                };
                let mut log = self.inner.borrow_mut();
                let at = log.echo.iter().position(|(id, _)| *id == conn);
                let buffer = match at {
                    Some(at) => &mut log.echo[at].1,
                    None => {
                        log.echo.push((conn, Vec::new()));
                        &mut log.echo.last_mut().expect("just pushed").1
                    }
                };
                progress |= !out.data.is_empty();
                buffer.extend_from_slice(&out.data);
                let waiting = std::mem::take(buffer);
                drop(log);
                let taken = kernel.net_give(conn, &waiting);
                progress |= taken > 0;
                let mut log = self.inner.borrow_mut();
                let at = log
                    .echo
                    .iter()
                    .position(|(id, _)| *id == conn)
                    .expect("kept");
                log.echo[at].1 = waiting[taken..].to_vec();
                if out.fin && log.echo[at].1.is_empty() {
                    log.closed.push(conn);
                    drop(log);
                    kernel.host_event(HostEvent::NetClosed(conn));
                    progress = true;
                }
            }
            if !progress {
                return;
            }
        }
    }

    fn remote(&self, addr: SocketAddr) -> Option<Remote> {
        self.inner
            .borrow()
            .remotes
            .iter()
            .find(|(known, _)| *known == addr)
            .map(|(_, remote)| remote.clone())
    }
}

/// What a [`TestHost`] did with processes, shared with the test that drives the kernel.
#[derive(Debug, Clone, Default)]
pub struct TestRunners {
    inner: Rc<RefCell<RunnerLog>>,
}

#[derive(Debug, Default)]
struct RunnerLog {
    started: Vec<(Pid, ProcessImage)>,
    stopped: Vec<Pid>,
    flagged: Vec<TaskId>,
    refuse: Option<Errno>,
}

impl TestRunners {
    /// Processes started, in order, with their images.
    #[must_use]
    pub fn started(&self) -> Vec<(Pid, ProcessImage)> {
        self.inner.borrow().started.clone()
    }

    /// Processes stopped, in order.
    #[must_use]
    pub fn stopped(&self) -> Vec<Pid> {
        self.inner.borrow().stopped.clone()
    }

    /// Tasks whose signal word is raised now, ascending.
    #[must_use]
    pub fn flagged(&self) -> Vec<TaskId> {
        self.inner.borrow().flagged.clone()
    }

    /// Makes the next starts fail with `errno`, or succeed again with `None`.
    pub fn refuse(&self, errno: Option<Errno>) {
        self.inner.borrow_mut().refuse = errno;
    }
}

/// The clock of a [`TestHost`], shared with the test so it can move time and see wake requests.
#[derive(Debug, Clone, Default)]
pub struct TestClock {
    nanos: Rc<Cell<i64>>,
    wake: Rc<Cell<Option<Timespec>>>,
}

impl TestClock {
    /// Monotonic time now, without advancing the clock.
    #[must_use]
    pub fn monotonic(&self) -> Timespec {
        let nanos = self.nanos.get();
        Timespec {
            tv_sec: nanos / 1_000_000_000,
            tv_nsec: nanos % 1_000_000_000,
        }
    }

    /// Moves the clock forward by `nanos` nanoseconds.
    pub fn advance(&self, nanos: i64) {
        self.nanos.set(self.nanos.get() + nanos);
    }

    /// Moves the clock forward to the monotonic time `to`; an earlier `to` changes nothing.
    pub fn advance_to(&self, to: Timespec) {
        let nanos = to.tv_sec * 1_000_000_000 + to.tv_nsec;
        self.nanos.set(self.nanos.get().max(nanos));
    }

    /// The deadline the kernel last asked the host to wake it at.
    #[must_use]
    pub fn wake_request(&self) -> Option<Timespec> {
        self.wake.get()
    }

    fn tick(&self) -> i64 {
        self.advance(1_000);
        self.nanos.get()
    }
}

impl TestHost {
    /// Wall-clock start of every test host: 2026-01-01T00:00:00Z.
    pub const EPOCH_SECS: i64 = 1_767_225_600;
    /// CPU count of every test host.
    pub const CPUS: u32 = 4;
    /// Memory size of every test host: 8 GiB.
    pub const MEMORY: u64 = 8 << 30;

    /// Creates a host whose random stream is fixed by `seed`.
    #[must_use]
    pub fn new(seed: u64) -> Self {
        Self {
            clock: TestClock::default(),
            state: seed | 1,
            storage: MemoryStorage::default(),
            runners: TestRunners::default(),
            notices: TestNotices::default(),
        }
    }

    /// A handle to this host's clock.
    #[must_use]
    pub fn clock(&self) -> TestClock {
        self.clock.clone()
    }

    /// A handle to what this host did with processes.
    #[must_use]
    pub fn runners(&self) -> TestRunners {
        self.runners.clone()
    }

    /// A handle to the notifications this host received.
    #[must_use]
    pub fn notices(&self) -> TestNotices {
        self.notices.clone()
    }
}

impl Default for TestHost {
    fn default() -> Self {
        Self::new(0)
    }
}

impl Host for TestHost {
    fn now(&self) -> Timespec {
        let nanos = self.clock.tick();
        Timespec {
            tv_sec: Self::EPOCH_SECS + nanos / 1_000_000_000,
            tv_nsec: nanos % 1_000_000_000,
        }
    }

    fn monotonic(&self) -> Timespec {
        self.clock.tick();
        self.clock.monotonic()
    }

    fn random(&mut self, buf: &mut [u8]) {
        for byte in buf {
            self.state ^= self.state << 13;
            self.state ^= self.state >> 7;
            self.state ^= self.state << 17;
            *byte = self.state.to_le_bytes()[0];
        }
    }

    fn wake_at(&mut self, deadline: Timespec) {
        self.clock.wake.set(Some(deadline));
    }

    fn storage(&mut self) -> &mut dyn Storage {
        &mut self.storage
    }

    fn cpu_count(&self) -> u32 {
        Self::CPUS
    }

    fn memory_bytes(&self) -> u64 {
        Self::MEMORY
    }

    fn start_process(&mut self, pid: Pid, image: ProcessImage) -> Result<(), Errno> {
        let mut log = self.runners.inner.borrow_mut();
        if let Some(errno) = log.refuse {
            return Err(errno);
        }
        log.started.push((pid, image));
        Ok(())
    }

    fn stop_process(&mut self, pid: Pid) {
        self.runners.inner.borrow_mut().stopped.push(pid);
    }

    fn signal_pending(&mut self, task: TaskId, pending: bool) {
        let flagged = &mut self.runners.inner.borrow_mut().flagged;
        flagged.retain(|other| *other != task);
        if pending {
            flagged.push(task);
            flagged.sort();
        }
    }

    fn watch_ready(&mut self) {
        self.notices.inner.borrow_mut().watch_ready += 1;
    }

    fn net_connect(&mut self, conn: ConnId, addr: SocketAddr) -> Result<(), Errno> {
        let mut log = self.notices.inner.borrow_mut();
        if !log.relay {
            return Err(Errno::ENETUNREACH);
        }
        log.connects.push((conn, addr));
        Ok(())
    }

    fn net_reset(&mut self, conn: ConnId) {
        self.notices.inner.borrow_mut().resets.push(conn);
    }

    fn port_event(&mut self, event: PortEvent) {
        self.notices.inner.borrow_mut().ports.push(event);
    }
}
