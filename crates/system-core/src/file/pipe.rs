//! Pipes: a ring of page buffers with Linux's merge, packet, and capacity rules.
//!
//! A pipe is full when every slot holds a buffer, however few bytes they hold, and a write
//! of at most `PIPE_BUF` bytes is never split, as in Linux `pipe_write`.

use std::collections::VecDeque;

use crate::abi::{Errno, epoll};
use crate::wait::{FileId, Queues};

/// Bytes in one pipe buffer: a page.
pub(crate) const PAGE: usize = 4096;
/// Buffers in a new pipe: 64 KiB.
pub(crate) const DEFAULT_SLOTS: usize = 16;
/// The buffers of a new pipe of a user whose pipes have as many as they may, as Linux
/// `PIPE_MIN_DEF_BUFFERS`.
pub(crate) const FEW_SLOTS: usize = 2;

/// One page of pipe data; the unread bytes are `page[start..]`.
#[derive(Debug)]
struct Buf {
    page: Vec<u8>,
    start: usize,
    /// Written in packet mode (`O_DIRECT`): never merged, read whole.
    packet: bool,
}

/// Which end of a pipe a file is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum End {
    Read,
    Write,
}

#[derive(Debug)]
pub(crate) struct Pipe {
    pub(crate) queues: Queues,
    pub(crate) ino: u64,
    bufs: VecDeque<Buf>,
    slots: usize,
    pub(crate) readers: u32,
    pub(crate) writers: u32,
    /// How often a named pipe was opened to be written.
    pub(crate) opened: u32,
}

impl Pipe {
    /// A pipe with one read and one write end open.
    pub(crate) fn new(id: FileId, ino: u64) -> Self {
        Self {
            queues: Queues::new(id),
            ino,
            bufs: VecDeque::new(),
            slots: DEFAULT_SLOTS,
            readers: 1,
            writers: 1,
            opened: 0,
        }
    }

    pub(crate) fn slots(&self) -> usize {
        self.slots
    }

    /// Gives a new pipe `slots` buffers.
    pub(crate) fn set_slots(&mut self, slots: usize) {
        self.slots = slots;
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.bufs.is_empty()
    }

    pub(crate) fn is_full(&self) -> bool {
        self.bufs.len() >= self.slots
    }

    /// Unread bytes, as `FIONREAD` reports them.
    pub(crate) fn len(&self) -> usize {
        self.bufs.iter().map(|buf| buf.page.len() - buf.start).sum()
    }

    /// Capacity in bytes, as `F_GETPIPE_SZ` reports it.
    pub(crate) fn capacity(&self) -> usize {
        self.slots * PAGE
    }

    /// Readiness of one end as epoll bits, as Linux `pipe_poll` reports it.
    pub(crate) fn poll(&self, end: End) -> u32 {
        match end {
            End::Read => {
                let mut events = 0;
                if !self.is_empty() {
                    events |= epoll::EPOLLIN | epoll::EPOLLRDNORM;
                }
                if self.writers == 0 {
                    events |= epoll::EPOLLHUP;
                }
                events
            }
            End::Write => {
                let mut events = 0;
                if !self.is_full() {
                    events |= epoll::EPOLLOUT | epoll::EPOLLWRNORM;
                }
                if self.readers == 0 {
                    events |= epoll::EPOLLERR;
                }
                events
            }
        }
    }

    /// Takes up to `want` bytes from the front; a packet buffer ends the read.
    pub(crate) fn read(&mut self, want: usize) -> Vec<u8> {
        let mut out = Vec::new();
        while out.len() < want {
            let Some(buf) = self.bufs.front_mut() else {
                break;
            };
            let take = (buf.page.len() - buf.start).min(want - out.len());
            out.extend_from_slice(&buf.page[buf.start..buf.start + take]);
            buf.start += take;
            let packet = buf.packet;
            if packet || buf.start == buf.page.len() {
                self.bufs.pop_front();
            }
            if packet {
                break;
            }
        }
        out
    }

    /// Drops `count` bytes from the front, over packets too: what `splice` moved.
    pub(crate) fn consume(&mut self, mut count: usize) {
        while let Some(buf) = self.bufs.front_mut() {
            let take = (buf.page.len() - buf.start).min(count);
            buf.start += take;
            count -= take;
            if buf.start < buf.page.len() {
                return;
            }
            self.bufs.pop_front();
            if count == 0 {
                return;
            }
        }
    }

    /// Puts bytes back before the others. They had room before they were read, which a writer
    /// may have taken since: the pipe then holds more than its slots for a while.
    pub(crate) fn unread(&mut self, data: &[u8]) {
        for page in data.chunks(PAGE).rev() {
            self.bufs.push_front(Buf {
                page: page.to_vec(),
                start: 0,
                packet: false,
            });
        }
    }

    /// Up to `want` bytes from the front, which stay in the pipe: what `tee` copies.
    pub(crate) fn peek(&self, want: usize) -> Vec<u8> {
        let mut out = Vec::new();
        for buf in &self.bufs {
            let take = (buf.page.len() - buf.start).min(want - out.len());
            out.extend_from_slice(&buf.page[buf.start..buf.start + take]);
            if out.len() == want {
                break;
            }
        }
        out
    }

    /// The first step of a fresh write: the part of `total` beyond whole pages goes into the
    /// last buffer when that buffer takes merges and has room. Returns the bytes taken.
    pub(crate) fn merge(&mut self, data: &[u8], total: usize) -> usize {
        let chars = total % PAGE;
        let Some(last) = self.bufs.back_mut() else {
            return 0;
        };
        if chars == 0 || last.packet || last.page.len() + chars > PAGE {
            return 0;
        }
        last.page.extend_from_slice(&data[..chars]);
        chars
    }

    /// Writes whole pages into free slots until `data` is used up or the pipe is full.
    /// Returns the bytes taken.
    pub(crate) fn fill(&mut self, data: &[u8], packet: bool) -> usize {
        let mut taken = 0;
        while taken < data.len() && !self.is_full() {
            let page = &data[taken..data.len().min(taken + PAGE)];
            self.bufs.push_back(Buf {
                page: page.to_vec(),
                start: 0,
                packet,
            });
            taken += page.len();
        }
        taken
    }

    /// `F_SETPIPE_SZ`: rounds `size` up to a power-of-two number of pages and returns the new
    /// capacity in bytes.
    ///
    /// # Errors
    ///
    /// `EINVAL` above 2 GiB, `EPERM` when `may_grow` refuses the number of buffers, which it
    /// is asked for more than there are, and `EBUSY` when the pipe holds more buffers than
    /// the new size has slots.
    pub(crate) fn resize(
        &mut self,
        size: u32,
        may_grow: impl FnOnce(usize) -> bool,
    ) -> Result<usize, Errno> {
        if size > 1 << 31 {
            return Err(Errno::EINVAL);
        }
        let slots = (size as usize).div_ceil(PAGE).max(1).next_power_of_two();
        if slots > self.slots && !may_grow(slots) {
            return Err(Errno::EPERM);
        }
        if slots < self.bufs.len() {
            return Err(Errno::EBUSY);
        }
        self.slots = slots;
        Ok(self.capacity())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pipe() -> Pipe {
        Pipe::new(FileId(1), 1)
    }

    #[test]
    fn small_writes_merge_into_one_page() {
        let mut pipe = pipe();
        assert_eq!(pipe.fill(b"abc", false), 3);
        assert_eq!(pipe.merge(b"de", 2), 2);
        assert_eq!(pipe.len(), 5);
        assert_eq!(pipe.bufs.len(), 1);
        assert_eq!(pipe.read(10), b"abcde");
        assert!(pipe.is_empty());
    }

    #[test]
    fn a_full_ring_refuses_pages_even_with_bytes_read() {
        let mut pipe = pipe();
        let data = vec![7; 16 * PAGE];
        assert_eq!(pipe.fill(&data, false), 16 * PAGE);
        assert!(pipe.is_full());
        assert_eq!(pipe.read(1).len(), 1);
        assert!(pipe.is_full(), "a partly read page still holds its slot");
        assert_eq!(pipe.fill(b"x", false), 0);
        assert_eq!(pipe.read(PAGE - 1).len(), PAGE - 1);
        assert!(!pipe.is_full());
    }

    #[test]
    fn what_was_read_goes_back_to_the_front() {
        let mut pipe = pipe();
        pipe.fill(&[1; PAGE], false);
        pipe.fill(b"rest", false);
        let data = pipe.read(PAGE);
        pipe.unread(&data[10..]);
        assert_eq!(pipe.len(), PAGE - 10 + 4);
        pipe.consume(PAGE - 10);
        assert_eq!(pipe.read(10), b"rest");
    }

    #[test]
    fn packets_are_read_one_at_a_time_and_truncated() {
        let mut pipe = pipe();
        pipe.fill(b"first", true);
        pipe.fill(b"second", true);
        assert_eq!(pipe.merge(b"zz", 2), 0, "packets never merge");
        assert_eq!(pipe.read(3), b"fir");
        assert_eq!(pipe.read(100), b"second");
    }

    #[test]
    fn resize_rounds_to_powers_of_two_pages() {
        let mut pipe = pipe();
        let below = |slots| slots <= 256;
        assert_eq!(pipe.resize(0, below), Ok(PAGE));
        assert_eq!(pipe.resize(5 * 4096, below), Ok(8 * PAGE));
        assert_eq!(pipe.resize(2 << 20, below), Err(Errno::EPERM));
        pipe.fill(&[1; 3 * PAGE], false);
        assert_eq!(pipe.resize(4096, below), Err(Errno::EBUSY));
    }
}
