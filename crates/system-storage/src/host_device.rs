//! The device a wasm embedder provides through the `storage_device` import module. Names are
//! UTF-8 at `name_ptr, name_len`; a negative return is an error code, `-28` (`ENOSPC`) for a
//! full device:
//! - `list(buf_ptr, buf_cap) -> i32`: writes names joined by `\n`; returns the byte length, which
//!   may exceed `buf_cap`, in which case nothing was written and the store retries.
//! - `len(name_ptr, name_len) -> i64`: the length, or `-1` when the file does not exist.
//! - `read(name_ptr, name_len, off: i64, buf_ptr, buf_len) -> i32`: bytes read.
//! - `write(name_ptr, name_len, off: i64, data_ptr, data_len) -> i32`: zero.
//! - `truncate(name_ptr, name_len, len: i64) -> i32`, `flush(name_ptr, name_len) -> i32`,
//!   `remove(name_ptr, name_len) -> i32`: zero.

use crate::device::{Device, DeviceError};

#[link(wasm_import_module = "storage_device")]
unsafe extern "C" {
    fn list(buf: *mut u8, cap: usize) -> i32;
    fn len(name: *const u8, name_len: usize) -> i64;
    fn read(name: *const u8, name_len: usize, off: i64, buf: *mut u8, buf_len: usize) -> i32;
    fn write(name: *const u8, name_len: usize, off: i64, data: *const u8, data_len: usize) -> i32;
    fn truncate(name: *const u8, name_len: usize, len: i64) -> i32;
    fn flush(name: *const u8, name_len: usize) -> i32;
    fn remove(name: *const u8, name_len: usize) -> i32;
}

/// The `storage_device` imports as a [`Device`].
#[derive(Debug, Clone, Copy, Default)]
pub struct HostDevice;

fn check(code: i32, what: &str, name: &str) -> Result<i32, DeviceError> {
    if code < 0 {
        Err(DeviceError::new(code, format!("{what} {name}")))
    } else {
        Ok(code)
    }
}

fn offset(off: u64) -> Result<i64, DeviceError> {
    i64::try_from(off).map_err(|_| DeviceError::new(-22, "offset out of range"))
}

impl Device for HostDevice {
    fn list(&mut self) -> Result<Vec<String>, DeviceError> {
        let mut buf = vec![0u8; 4096];
        loop {
            // SAFETY: the host writes at most `buf.len()` bytes into `buf`.
            let n = check(unsafe { list(buf.as_mut_ptr(), buf.len()) }, "list", "")?;
            let n = usize::try_from(n).expect("non-negative");
            if n <= buf.len() {
                let text = std::str::from_utf8(&buf[..n])
                    .map_err(|_| DeviceError::new(-22, "file names are not UTF-8"))?;
                return Ok(text
                    .split('\n')
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .collect());
            }
            buf.resize(n, 0);
        }
    }

    fn len(&mut self, name: &str) -> Result<Option<u64>, DeviceError> {
        // SAFETY: the host reads `name` only during the call.
        let n = unsafe { len(name.as_ptr(), name.len()) };
        match n {
            -1 => Ok(None),
            n if n < 0 => Err(DeviceError::new(
                i32::try_from(n).unwrap_or(-5),
                format!("len {name}"),
            )),
            n => Ok(Some(n.unsigned_abs())),
        }
    }

    fn read_at(&mut self, name: &str, off: u64, buf: &mut [u8]) -> Result<usize, DeviceError> {
        // SAFETY: the host writes at most `buf.len()` bytes into `buf`.
        let n = unsafe {
            read(
                name.as_ptr(),
                name.len(),
                offset(off)?,
                buf.as_mut_ptr(),
                buf.len(),
            )
        };
        Ok(usize::try_from(check(n, "read", name)?).expect("non-negative"))
    }

    fn write_at(&mut self, name: &str, off: u64, data: &[u8]) -> Result<(), DeviceError> {
        // SAFETY: the host reads `name` and `data` only during the call.
        let n = unsafe {
            write(
                name.as_ptr(),
                name.len(),
                offset(off)?,
                data.as_ptr(),
                data.len(),
            )
        };
        check(n, "write", name).map(drop)
    }

    fn truncate(&mut self, name: &str, size: u64) -> Result<(), DeviceError> {
        // SAFETY: the host reads `name` only during the call.
        check(
            unsafe { truncate(name.as_ptr(), name.len(), offset(size)?) },
            "truncate",
            name,
        )
        .map(drop)
    }

    fn flush(&mut self, name: &str) -> Result<(), DeviceError> {
        // SAFETY: the host reads `name` only during the call.
        check(unsafe { flush(name.as_ptr(), name.len()) }, "flush", name).map(drop)
    }

    fn remove(&mut self, name: &str) -> Result<(), DeviceError> {
        // SAFETY: the host reads `name` only during the call.
        check(unsafe { remove(name.as_ptr(), name.len()) }, "remove", name).map(drop)
    }
}
