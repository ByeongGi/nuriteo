use std::collections::VecDeque;

use crate::device::{CHUNK, Device, DeviceError, read_full};

/// Bytes of read windows kept at once.
pub(crate) const CACHE_BYTES: usize = 4 << 20;
/// The first window a read that does not continue the previous one fetches.
pub(crate) const FIRST_WINDOW: usize = 32 << 10;

/// A device that keeps recently read regions, because some hosts charge a fixed cost per call
/// (about 80 µs in an off-the-record Chrome profile) and files written together sit together in
/// a pack and are read together.
///
/// A read that misses fetches a window from where it starts: [`FIRST_WINDOW`] bytes, doubling up
/// to [`CHUNK`] while each miss starts where the previous window ended. Windows are dropped least
/// recently used first once they hold more than [`CACHE_BYTES`]. A read of [`CHUNK`] bytes or more
/// goes straight to the device, so a large file is not held twice. Writes, truncates, and removes
/// pass through and drop the windows they overlap.
#[derive(Debug)]
pub(crate) struct ReadCache<D> {
    dev: D,
    windows: VecDeque<Window>,
    held: usize,
    ahead: Option<Ahead>,
}

#[derive(Debug)]
struct Window {
    name: String,
    off: u64,
    bytes: Vec<u8>,
}

impl Window {
    fn end(&self) -> u64 {
        self.off + self.bytes.len() as u64
    }
}

#[derive(Debug)]
struct Ahead {
    name: String,
    next: u64,
    size: usize,
}

impl<D: Device> ReadCache<D> {
    pub(crate) fn new(dev: D) -> Self {
        Self {
            dev,
            windows: VecDeque::new(),
            held: 0,
            ahead: None,
        }
    }

    pub(crate) fn inner(&self) -> &D {
        &self.dev
    }

    pub(crate) fn into_inner(self) -> D {
        self.dev
    }

    fn find(&mut self, name: &str, at: u64) -> Option<usize> {
        let i = self
            .windows
            .iter()
            .rposition(|w| w.name == name && w.off <= at && at < w.end())?;
        let last = self.windows.len() - 1;
        if i != last {
            let w = self.windows.remove(i).expect("found above");
            self.windows.push_back(w);
        }
        Some(last)
    }

    fn fetch(&mut self, name: &str, at: u64, want: usize) -> Result<Option<usize>, DeviceError> {
        let size = match &self.ahead {
            Some(a) if a.name == name && a.next == at => a.size * 2,
            _ => FIRST_WINDOW,
        };
        let size = size.max(want).min(CHUNK);
        let mut bytes = vec![0; size];
        let n = read_full(&mut self.dev, name, at, &mut bytes)?;
        bytes.truncate(n);
        self.ahead = Some(Ahead {
            name: name.to_owned(),
            next: at + n as u64,
            size,
        });
        if n == 0 {
            return Ok(None);
        }
        self.held += n;
        self.windows.push_back(Window {
            name: name.to_owned(),
            off: at,
            bytes,
        });
        while self.held > CACHE_BYTES {
            let old = self.windows.pop_front().expect("held counts these bytes");
            self.held -= old.bytes.len();
        }
        Ok(Some(self.windows.len() - 1))
    }

    fn forget(&mut self, name: &str, off: u64, end: u64) {
        let mut freed = 0;
        self.windows.retain(|w| {
            let keep = w.name != name || w.end() <= off || end <= w.off;
            if !keep {
                freed += w.bytes.len();
            }
            keep
        });
        self.held -= freed;
        if self.ahead.as_ref().is_some_and(|a| a.name == name) {
            self.ahead = None;
        }
    }
}

impl<D: Device> Device for ReadCache<D> {
    fn list(&mut self) -> Result<Vec<String>, DeviceError> {
        self.dev.list()
    }

    fn len(&mut self, name: &str) -> Result<Option<u64>, DeviceError> {
        self.dev.len(name)
    }

    fn read_at(&mut self, name: &str, off: u64, buf: &mut [u8]) -> Result<usize, DeviceError> {
        if buf.len() >= CHUNK {
            return self.dev.read_at(name, off, buf);
        }
        let mut done = 0;
        while done < buf.len() {
            let at = off + done as u64;
            let found = match self.find(name, at) {
                Some(i) => Some(i),
                None => self.fetch(name, at, buf.len() - done)?,
            };
            let Some(i) = found else { break };
            let w = &self.windows[i];
            let start = usize::try_from(at - w.off).expect("inside the window");
            let n = (w.bytes.len() - start).min(buf.len() - done);
            buf[done..done + n].copy_from_slice(&w.bytes[start..start + n]);
            done += n;
        }
        Ok(done)
    }

    fn write_at(&mut self, name: &str, off: u64, data: &[u8]) -> Result<(), DeviceError> {
        self.forget(name, off, off.saturating_add(data.len() as u64));
        self.dev.write_at(name, off, data)
    }

    fn truncate(&mut self, name: &str, len: u64) -> Result<(), DeviceError> {
        self.forget(name, len, u64::MAX);
        self.dev.truncate(name, len)
    }

    fn flush(&mut self, name: &str) -> Result<(), DeviceError> {
        self.dev.flush(name)
    }

    fn remove(&mut self, name: &str) -> Result<(), DeviceError> {
        self.forget(name, 0, u64::MAX);
        self.dev.remove(name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::device::MemDevice;

    /// Counts the reads that reach the device.
    #[derive(Default)]
    struct Counting {
        mem: MemDevice,
        reads: usize,
    }

    impl Device for Counting {
        fn list(&mut self) -> Result<Vec<String>, DeviceError> {
            self.mem.list()
        }
        fn len(&mut self, name: &str) -> Result<Option<u64>, DeviceError> {
            self.mem.len(name)
        }
        fn read_at(&mut self, name: &str, off: u64, buf: &mut [u8]) -> Result<usize, DeviceError> {
            self.reads += 1;
            self.mem.read_at(name, off, buf)
        }
        fn write_at(&mut self, name: &str, off: u64, data: &[u8]) -> Result<(), DeviceError> {
            self.mem.write_at(name, off, data)
        }
        fn truncate(&mut self, name: &str, len: u64) -> Result<(), DeviceError> {
            self.mem.truncate(name, len)
        }
        fn flush(&mut self, name: &str) -> Result<(), DeviceError> {
            self.mem.flush(name)
        }
        fn remove(&mut self, name: &str) -> Result<(), DeviceError> {
            self.mem.remove(name)
        }
    }

    fn pattern(len: usize) -> Vec<u8> {
        (0..len)
            .map(|i| u8::try_from(i * 31 % 251).expect("below 251"))
            .collect()
    }

    fn cache_over(name: &str, bytes: &[u8]) -> ReadCache<Counting> {
        let mut dev = Counting::default();
        dev.write_at(name, 0, bytes).unwrap();
        ReadCache::new(dev)
    }

    fn read(cache: &mut ReadCache<Counting>, name: &str, off: u64, len: usize) -> Vec<u8> {
        let mut buf = vec![0; len];
        let n = cache.read_at(name, off, &mut buf).unwrap();
        buf.truncate(n);
        buf
    }

    #[test]
    fn reading_a_pack_in_order_takes_few_device_reads() {
        let bytes = pattern(8 << 20);
        let mut cache = cache_over("p", &bytes);
        let mut off = 0;
        for len in [300, 5000, 17, 40_000, 9000].iter().cycle() {
            if off >= bytes.len() {
                break;
            }
            let got = read(&mut cache, "p", off as u64, *len);
            assert_eq!(got, bytes[off..(off + len).min(bytes.len())]);
            off += len;
        }
        let reads = cache.inner().reads;
        assert!(reads <= 16, "8 MiB in order took {reads} device reads");
        assert!(cache.held <= CACHE_BYTES);
    }

    #[test]
    fn scattered_reads_fetch_the_first_window_only() {
        let bytes = pattern(4 << 20);
        let mut cache = cache_over("p", &bytes);
        for k in 0..50u64 {
            let off = (k * 7919 * 4096) % (4 << 20);
            let len = 100.min(bytes.len() - off as usize);
            assert_eq!(
                read(&mut cache, "p", off, len),
                bytes[off as usize..][..len]
            );
        }
        let reads = cache.inner().reads;
        assert!(reads <= 50, "{reads}");
        assert!(cache.held <= 50 * FIRST_WINDOW);
    }

    #[test]
    fn a_large_read_goes_straight_to_the_device() {
        let bytes = pattern(3 << 20);
        let mut cache = cache_over("p", &bytes);
        assert_eq!(read(&mut cache, "p", 5, CHUNK), bytes[5..5 + CHUNK]);
        assert_eq!(cache.held, 0, "a read of a whole chunk is not kept");
    }

    #[test]
    fn writes_truncates_and_removes_drop_what_they_change() {
        let mut cache = cache_over("p", &pattern(100_000));
        let _ = read(&mut cache, "p", 0, 10);
        cache.write_at("p", 4, b"new").unwrap();
        assert_eq!(
            read(&mut cache, "p", 3, 5),
            [pattern(4)[3], b'n', b'e', b'w', pattern(8)[7]]
        );
        cache.truncate("p", 2).unwrap();
        cache.truncate("p", 6).unwrap();
        assert_eq!(
            read(&mut cache, "p", 0, 10),
            [pattern(2), vec![0; 4]].concat()
        );
        cache.remove("p").unwrap();
        cache.write_at("p", 0, b"again").unwrap();
        assert_eq!(read(&mut cache, "p", 0, 10), b"again");
    }

    #[test]
    fn a_read_past_a_short_window_sees_bytes_appended_since() {
        let mut cache = cache_over("p", b"head");
        assert_eq!(read(&mut cache, "p", 0, 100), b"head");
        cache.write_at("p", 4, b"-tail").unwrap();
        assert_eq!(read(&mut cache, "p", 0, 100), b"head-tail");
    }

    #[test]
    fn windows_stay_within_the_bound() {
        let bytes = pattern(16 << 20);
        let mut cache = cache_over("p", &bytes);
        for k in 0..400u64 {
            let off = (k * 40_009) % (16 << 20);
            let _ = read(&mut cache, "p", off, 60_000);
            assert!(cache.held <= CACHE_BYTES);
        }
    }
}
