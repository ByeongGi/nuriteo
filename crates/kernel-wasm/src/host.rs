//! The kernel's [`Host`] backed by functions the kernel worker passes in at instantiation.

use system_core::abi::{Errno, Timespec};
use system_core::host::{BlobId, Extent, Host, MemoryStorage, Storage, StorageError, StorageImage};
use system_core::{Pid, ProcessImage, TaskId};

const NANOS_PER_SEC: i64 = 1_000_000_000;

/// Functions the kernel worker provides in the `nuriteo_kernel_host` import module.
#[cfg(target_arch = "wasm32")]
mod imports {
    #[link(wasm_import_module = "nuriteo_kernel_host")]
    unsafe extern "C" {
        pub(super) fn now_ns() -> i64;
        pub(super) fn monotonic_ns() -> i64;
        pub(super) fn random(ptr: *mut u8, len: usize);
        pub(super) fn wake_at_ns(deadline: i64);
        pub(super) fn cpu_count() -> u32;
        pub(super) fn memory_bytes() -> u64;
        pub(super) fn storage_commit(ptr: *const u8, len: usize) -> u32;
        pub(super) fn panic(ptr: *const u8, len: usize);
    }
}

/// Native stand-ins so the exports compile and lint on the build host; tests use `TestHost`.
#[cfg(not(target_arch = "wasm32"))]
mod imports {
    use std::sync::OnceLock;
    use std::time::{Instant, SystemTime, UNIX_EPOCH};

    fn start() -> Instant {
        static START: OnceLock<Instant> = OnceLock::new();
        *START.get_or_init(Instant::now)
    }

    pub(super) unsafe fn now_ns() -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |since| {
                i64::try_from(since.as_nanos()).unwrap_or(i64::MAX)
            })
    }

    pub(super) unsafe fn monotonic_ns() -> i64 {
        i64::try_from(start().elapsed().as_nanos()).unwrap_or(i64::MAX)
    }

    pub(super) unsafe fn random(ptr: *mut u8, len: usize) {
        // SAFETY: callers pass a live, writable buffer of `len` bytes.
        let buf = unsafe { std::slice::from_raw_parts_mut(ptr, len) };
        buf.fill(0x5a);
    }

    pub(super) unsafe fn wake_at_ns(_deadline: i64) {}

    pub(super) unsafe fn cpu_count() -> u32 {
        1
    }

    pub(super) unsafe fn memory_bytes() -> u64 {
        1 << 30
    }

    pub(super) unsafe fn storage_commit(_ptr: *const u8, _len: usize) -> u32 {
        0
    }

    pub(super) unsafe fn panic(_ptr: *const u8, _len: usize) {}
}

/// Reports a panic message to the kernel worker just before the module traps.
pub fn report_panic(message: &str) {
    // SAFETY: the import only reads `len` bytes at `ptr`, which `message` keeps alive.
    unsafe { imports::panic(message.as_ptr(), message.len()) }
}

/// The host the browser or Node kernel worker provides through imports.
///
/// File bytes stay in wasm memory; `commit` reaches the worker, which keeps no journal yet.
#[derive(Debug, Default)]
pub struct WasmHost {
    storage: CommitToHost,
}

impl Host for WasmHost {
    fn now(&self) -> Timespec {
        // SAFETY: the import takes no arguments.
        timespec(unsafe { imports::now_ns() })
    }

    fn monotonic(&self) -> Timespec {
        // SAFETY: the import takes no arguments.
        timespec(unsafe { imports::monotonic_ns() })
    }

    fn random(&mut self, buf: &mut [u8]) {
        // SAFETY: the import writes at most `buf.len()` bytes into `buf`.
        unsafe { imports::random(buf.as_mut_ptr(), buf.len()) }
    }

    fn wake_at(&mut self, deadline: Timespec) {
        let nanos = deadline
            .tv_sec
            .saturating_mul(NANOS_PER_SEC)
            .saturating_add(deadline.tv_nsec);
        // SAFETY: the import takes a plain integer.
        unsafe { imports::wake_at_ns(nanos) }
    }

    fn storage(&mut self) -> &mut dyn Storage {
        &mut self.storage
    }

    fn cpu_count(&self) -> u32 {
        // SAFETY: the import takes no arguments.
        unsafe { imports::cpu_count() }
    }

    fn memory_bytes(&self) -> u64 {
        // SAFETY: the import takes no arguments.
        unsafe { imports::memory_bytes() }
    }

    fn start_process(&mut self, _pid: Pid, _image: ProcessImage) -> Result<(), Errno> {
        Err(Errno::ENOSYS)
    }

    fn stop_process(&mut self, _pid: Pid) {}

    fn signal_pending(&mut self, _task: TaskId, _pending: bool) {}
}

fn timespec(nanos: i64) -> Timespec {
    Timespec {
        tv_sec: nanos.div_euclid(NANOS_PER_SEC),
        tv_nsec: nanos.rem_euclid(NANOS_PER_SEC),
    }
}

/// In-memory packs whose journal commits are also handed to the host.
#[derive(Debug, Default)]
struct CommitToHost {
    memory: MemoryStorage,
}

impl Storage for CommitToHost {
    fn read(&mut self, blob: BlobId, off: u64, buf: &mut [u8]) -> Result<usize, StorageError> {
        self.memory.read(blob, off, buf)
    }

    fn append(&mut self, bytes: &[u8]) -> Result<Extent, StorageError> {
        self.memory.append(bytes)
    }

    fn commit(&mut self, journal: &[u8]) -> Result<(), StorageError> {
        // SAFETY: the import only reads `journal.len()` bytes at the pointer.
        if unsafe { imports::storage_commit(journal.as_ptr(), journal.len()) } != 0 {
            return Err(StorageError::Io);
        }
        self.memory.commit(journal)
    }

    fn load(&mut self) -> Result<StorageImage, StorageError> {
        self.memory.load()
    }
}

#[cfg(test)]
mod tests {
    use super::timespec;

    #[test]
    fn nanoseconds_split_into_a_normalized_timespec() {
        let ts = timespec(-1);
        assert_eq!((ts.tv_sec, ts.tv_nsec), (-1, 999_999_999));
        let ts = timespec(3_000_000_007);
        assert_eq!((ts.tv_sec, ts.tv_nsec), (3, 7));
    }
}
