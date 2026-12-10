//! The block-device-like host interface: a flat directory of named, growable byte files.

use std::collections::BTreeMap;

/// The most bytes one device call moves, so one call never stalls the kernel worker for long.
pub const CHUNK: usize = 1 << 20;

/// A device failure, with a host-chosen code and text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceError {
    /// A host-defined code; negative values come from the wasm boundary.
    pub code: i32,
    /// What failed.
    pub message: String,
}

impl DeviceError {
    /// Builds an error from a code and text.
    #[must_use]
    pub fn new(code: i32, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for DeviceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} (code {})", self.message, self.code)
    }
}

impl std::error::Error for DeviceError {}

/// Synchronous storage the host provides: one flat directory per store.
///
/// Durability contract: bytes and length changes are durable only after [`Device::flush`] of that
/// file returns; until then a crash may keep any subset of them, including part of one write.
/// [`Device::remove`] may become durable at any time after it is called.
pub trait Device {
    /// Lists the file names in the directory.
    ///
    /// # Errors
    /// Host failures.
    fn list(&mut self) -> Result<Vec<String>, DeviceError>;

    /// Returns a file's length, or `None` if it does not exist.
    ///
    /// # Errors
    /// Host failures.
    fn len(&mut self, name: &str) -> Result<Option<u64>, DeviceError>;

    /// Reads at `off`, returning the count read; short only at end of file.
    ///
    /// # Errors
    /// Host failures, or a missing file.
    fn read_at(&mut self, name: &str, off: u64, buf: &mut [u8]) -> Result<usize, DeviceError>;

    /// Writes all of `data` at `off`, creating the file and zero-filling any gap.
    ///
    /// # Errors
    /// Host failures.
    fn write_at(&mut self, name: &str, off: u64, data: &[u8]) -> Result<(), DeviceError>;

    /// Sets a file's length, creating it if missing.
    ///
    /// # Errors
    /// Host failures.
    fn truncate(&mut self, name: &str, len: u64) -> Result<(), DeviceError>;

    /// Makes every earlier write and truncate of the file durable.
    ///
    /// # Errors
    /// Host failures.
    fn flush(&mut self, name: &str) -> Result<(), DeviceError>;

    /// Deletes a file; a missing file is not an error.
    ///
    /// # Errors
    /// Host failures.
    fn remove(&mut self, name: &str) -> Result<(), DeviceError>;
}

impl<D: Device + ?Sized> Device for &mut D {
    fn list(&mut self) -> Result<Vec<String>, DeviceError> {
        (**self).list()
    }
    fn len(&mut self, name: &str) -> Result<Option<u64>, DeviceError> {
        (**self).len(name)
    }
    fn read_at(&mut self, name: &str, off: u64, buf: &mut [u8]) -> Result<usize, DeviceError> {
        (**self).read_at(name, off, buf)
    }
    fn write_at(&mut self, name: &str, off: u64, data: &[u8]) -> Result<(), DeviceError> {
        (**self).write_at(name, off, data)
    }
    fn truncate(&mut self, name: &str, len: u64) -> Result<(), DeviceError> {
        (**self).truncate(name, len)
    }
    fn flush(&mut self, name: &str) -> Result<(), DeviceError> {
        (**self).flush(name)
    }
    fn remove(&mut self, name: &str) -> Result<(), DeviceError> {
        (**self).remove(name)
    }
}

/// Writes `data` at `off` in calls of at most [`CHUNK`] bytes.
pub(crate) fn write_all<D: Device + ?Sized>(
    dev: &mut D,
    name: &str,
    mut off: u64,
    data: &[u8],
) -> Result<(), DeviceError> {
    for piece in data.chunks(CHUNK) {
        dev.write_at(name, off, piece)?;
        off += piece.len() as u64;
    }
    Ok(())
}

/// Fills `buf` from `off` in calls of at most [`CHUNK`] bytes; returns the count before end of file.
pub(crate) fn read_full<D: Device + ?Sized>(
    dev: &mut D,
    name: &str,
    off: u64,
    buf: &mut [u8],
) -> Result<usize, DeviceError> {
    let mut done = 0;
    while done < buf.len() {
        let end = buf.len().min(done + CHUNK);
        let n = dev.read_at(name, off + done as u64, &mut buf[done..end])?;
        done += n;
        if n == 0 {
            break;
        }
    }
    Ok(done)
}

/// Reads a whole file, or `None` if it does not exist.
pub(crate) fn read_file<D: Device + ?Sized>(
    dev: &mut D,
    name: &str,
) -> Result<Option<Vec<u8>>, DeviceError> {
    let Some(len) = dev.len(name)? else {
        return Ok(None);
    };
    let len = usize::try_from(len).map_err(|_| DeviceError::new(-1, "file too large"))?;
    let mut buf = vec![0; len];
    let n = read_full(dev, name, 0, &mut buf)?;
    buf.truncate(n);
    Ok(Some(buf))
}

/// A device held in memory where every write is durable at once.
#[derive(Debug, Clone, Default)]
pub struct MemDevice {
    files: BTreeMap<String, Vec<u8>>,
}

impl MemDevice {
    /// An empty device.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// The bytes of every file, for inspection.
    #[must_use]
    pub fn files(&self) -> &BTreeMap<String, Vec<u8>> {
        &self.files
    }

    /// Mutable access to the files, for planting corruption in tests.
    pub fn files_mut(&mut self) -> &mut BTreeMap<String, Vec<u8>> {
        &mut self.files
    }
}

fn to_index(off: u64) -> Result<usize, DeviceError> {
    usize::try_from(off).map_err(|_| DeviceError::new(-1, "offset out of range"))
}

impl Device for MemDevice {
    fn list(&mut self) -> Result<Vec<String>, DeviceError> {
        Ok(self.files.keys().cloned().collect())
    }

    fn len(&mut self, name: &str) -> Result<Option<u64>, DeviceError> {
        Ok(self.files.get(name).map(|f| f.len() as u64))
    }

    fn read_at(&mut self, name: &str, off: u64, buf: &mut [u8]) -> Result<usize, DeviceError> {
        let file = self
            .files
            .get(name)
            .ok_or_else(|| DeviceError::new(-2, format!("{name} does not exist")))?;
        let start = to_index(off)?.min(file.len());
        let n = buf.len().min(file.len() - start);
        buf[..n].copy_from_slice(&file[start..start + n]);
        Ok(n)
    }

    fn write_at(&mut self, name: &str, off: u64, data: &[u8]) -> Result<(), DeviceError> {
        let file = self.files.entry(name.to_owned()).or_default();
        let start = to_index(off)?;
        if file.len() < start + data.len() {
            file.resize(start + data.len(), 0);
        }
        file[start..start + data.len()].copy_from_slice(data);
        Ok(())
    }

    fn truncate(&mut self, name: &str, len: u64) -> Result<(), DeviceError> {
        let len = to_index(len)?;
        self.files
            .entry(name.to_owned())
            .or_default()
            .resize(len, 0);
        Ok(())
    }

    fn flush(&mut self, _name: &str) -> Result<(), DeviceError> {
        Ok(())
    }

    fn remove(&mut self, name: &str) -> Result<(), DeviceError> {
        self.files.remove(name);
        Ok(())
    }
}
