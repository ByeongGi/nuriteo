//! A test-only wasm module that runs `system-storage` against a host device, so the OPFS and
//! Node backends can be exercised before the store is wired into the kernel.
//!
//! Imports, module `storage_device` (names are UTF-8 at `name_ptr, name_len`; a negative
//! return is an error code):
//! - `list(buf_ptr, buf_cap) -> i32`: writes names joined by `\n`; returns the byte length, which
//!   may exceed `buf_cap`, in which case nothing was written and the store retries.
//! - `len(name_ptr, name_len) -> i64`: the length, or `-1` when the file does not exist.
//! - `read(name_ptr, name_len, off: i64, buf_ptr, buf_len) -> i32`: bytes read.
//! - `write(name_ptr, name_len, off: i64, data_ptr, data_len) -> i32`: zero.
//! - `truncate(name_ptr, name_len, len: i64) -> i32`, `flush(name_ptr, name_len) -> i32`,
//!   `remove(name_ptr, name_len) -> i32`: zero.
//!
//! Exports drive the store by path. Arguments go through the buffer `st_buffer(len)` returns;
//! results come back in the same buffer, whose pointer `st_buffer(0)` returns.

#[cfg(target_arch = "wasm32")]
mod entry;
