//! A test-only wasm module that runs `system-storage` against a host device, so the OPFS and
//! Node backends can be exercised before the store is wired into the kernel.
//!
//! It imports the device as `system_storage::HostDevice` describes.
//!
//! Exports drive the store by path. Arguments go through the buffer `st_buffer(len)` returns;
//! results come back in the same buffer, whose pointer `st_buffer(0)` returns.

#[cfg(target_arch = "wasm32")]
mod entry;
