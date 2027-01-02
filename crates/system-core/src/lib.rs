//! In-memory kernel used by the Nuriteo guest ABI.
//!
//! Files, processes, pipes, and the wire protocol live here so the WASM
//! adapter can dispatch them without a host operating system.
//!
//! With the `kernel` feature, `Kernel` is the virtual kernel with the Linux
//! syscall ABI in `abi`. The `fs`, `io`, `net`, `process`, and `protocol`
//! modules serve the shipped adapter until its callers move to `Kernel`; the
//! feature keeps the shipped `system-wasm` build byte-identical until then.

#[cfg(feature = "kernel")]
pub mod abi;
#[cfg(feature = "kernel")]
mod bpf;
#[cfg(feature = "kernel")]
mod file;
#[cfg(feature = "kernel")]
mod hash;
#[cfg(feature = "kernel")]
pub mod host;
#[cfg(feature = "kernel")]
mod identity;
#[cfg(feature = "kernel")]
mod inet;
#[cfg(feature = "kernel")]
mod kernel;
#[cfg(feature = "kernel")]
mod modular;
#[cfg(feature = "kernel")]
mod socket;
#[cfg(feature = "kernel")]
mod syscall;
#[cfg(feature = "kernel")]
mod task;
#[cfg(feature = "kernel")]
mod time;
#[cfg(feature = "kernel")]
mod vfs;
#[cfg(feature = "kernel")]
pub mod wait;

#[cfg(feature = "kernel")]
pub use kernel::{COMMIT_INTERVAL, Kernel, PROGRAM_PLACEHOLDER};
#[cfg(feature = "kernel")]
pub use system_storage as storage;
#[cfg(feature = "kernel")]
pub use task::{ImageKind, Pid, ProcessImage, TaskId};
#[cfg(feature = "kernel")]
pub use vfs::SeedError;
#[cfg(feature = "kernel")]
pub use vfs::watch::{WatchEvent, WatchId};

/// In-memory filesystem shared by guest processes.
pub mod fs;
/// Pipes, PTYs, and the file-descriptor kernel.
pub mod io;
/// Byte and object quotas for one kernel instance.
pub mod limits;
/// In-memory TCP-style listeners and connections.
pub mod net;
/// Process table, sessions, and virtual signals.
pub mod process;
/// Guest ABI frames and opcode decoding.
pub mod protocol;

/// ABI version and kernel name reported to a guest.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct KernelInfo {
    /// ABI version guests must send in each frame.
    pub abi_version: u32,
    /// Kernel name reported with that version.
    pub name: &'static str,
}

/// ABI version this kernel reports to guests.
pub const ABI_VERSION: u32 = 1;

/// Returns the ABI version and kernel name.
#[must_use]
pub fn kernel_info() -> KernelInfo {
    KernelInfo {
        abi_version: ABI_VERSION,
        name: "nuriteo-system",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exposes_initial_kernel_info() {
        let info = kernel_info();

        assert_eq!(info.abi_version, 1);
        assert_eq!(info.name, "nuriteo-system");
    }
}
