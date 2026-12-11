//! Differential tests: the same syscall scripts on the virtual kernel and on real Linux.
//!
//! The virtual runner drives `system_core::Kernel` through the frame decoder. The Linux runner
//! (aarch64 Linux only, non-root) executes the scripts with raw syscalls in a separate process.

pub mod compare;
#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
pub mod linux;
pub mod outcome;
pub mod proc_shape;
pub mod random;
pub mod script;
pub mod scripts;
pub mod virt;
