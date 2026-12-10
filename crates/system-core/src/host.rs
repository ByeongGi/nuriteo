//! What the kernel asks of its embedder: clocks, randomness, wakeups, and storage.

use std::cell::Cell;
use std::rc::Rc;

use crate::abi::Timespec;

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
}

/// An event a host reports after asynchronous work finishes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostEvent {}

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
        }
    }

    /// A handle to this host's clock.
    #[must_use]
    pub fn clock(&self) -> TestClock {
        self.clock.clone()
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
}
