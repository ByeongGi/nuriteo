//! A socket's receive queue: records in arrival order, read as a byte stream or one message at a
//! time, with the descriptors `SCM_RIGHTS` attached to a record.

use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::rc::{Rc, Weak};

use super::addr::SockAddr;
use super::{Socket, Ucred};
use crate::abi::Timespec;
use crate::file::OpenFile;

/// Where a packet went, and what was in its header.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Came {
    pub(crate) to: std::net::SocketAddr,
    /// The interface it came in by.
    pub(crate) index: u32,
    pub(crate) ttl: u8,
    pub(crate) tos: u8,
}

/// What a message is counted as besides its bytes.
pub(crate) const RECORD: usize = 128;

/// What one send delivered.
#[derive(Debug)]
pub(crate) struct Record {
    pub(crate) data: Vec<u8>,
    /// Bytes a stream read already took.
    start: usize,
    pub(crate) from: Option<SockAddr>,
    pub(crate) fds: Vec<Rc<OpenFile>>,
    /// Who sent it, by the numbers of the kernel: of a Unix socket.
    pub(crate) by: Option<Ucred>,
    /// What its receiver is told of it whatever it asked for: how something went wrong.
    pub(crate) told: Vec<super::Told>,
    /// How it came, where a packet brought it. What a receiver asked to be told of that is
    /// looked at when it reads, so it may ask for it after the packet came.
    pub(crate) came: Option<Came>,
    /// When it came.
    pub(crate) at: Option<Timespec>,
    /// What its sender's buffer holds of it until it is read.
    pub(crate) charge: Option<Charge>,
    /// Bytes there were after these that a filter cut off, which a reader can be told.
    pub(crate) cut: usize,
    /// Of an answer of the kernel for which the socket has no room: what it takes of what
    /// there is for such.
    pub(crate) share: Option<super::room::Share>,
}

/// Bytes of a sender's buffer that a message takes, which are free again when it is gone.
#[derive(Debug)]
pub(crate) struct Charge {
    of: Rc<Cell<usize>>,
    bytes: usize,
    pub(crate) sender: Weak<RefCell<Socket>>,
}

impl Charge {
    /// Charges `sock` for a message of `length` bytes, in the memory Linux takes for one:
    /// `struct sk_buff`, and the bytes with room around them in a block of its allocator, or
    /// in pages where they are many.
    pub(crate) fn new(sock: &Rc<RefCell<Socket>>, length: usize) -> Self {
        const HEAD: usize = 256;
        const AROUND: usize = 320;
        const LARGE: usize = 16_384;
        const PAGE: usize = 4096;
        let linear = length.min(LARGE - AROUND);
        let bytes =
            HEAD + (linear + AROUND).next_power_of_two() + (length - linear).next_multiple_of(PAGE);
        let of = Rc::clone(&sock.borrow().unread);
        of.set(of.get() + bytes);
        let sender = Rc::downgrade(sock);
        Self { of, bytes, sender }
    }

    /// Tells who waits to send that there is room, once this is gone.
    pub(crate) fn free(self, woken: &mut Vec<crate::wait::WaitKey>) {
        let sender = self.sender.upgrade();
        drop(self);
        // The one that is at work with its own message sees to itself.
        if let Some(sender) = &sender
            && let Ok(mut sender) = sender.try_borrow_mut()
        {
            sender.queues.wake_writers(woken);
        }
    }
}

impl Drop for Charge {
    fn drop(&mut self) {
        self.of.set(self.of.get().saturating_sub(self.bytes));
    }
}

impl Record {
    pub(crate) fn new(data: Vec<u8>, from: Option<SockAddr>, fds: Vec<Rc<OpenFile>>) -> Self {
        Self {
            data,
            start: 0,
            from,
            fds,
            by: None,
            told: Vec::new(),
            came: None,
            at: None,
            charge: None,
            cut: 0,
            share: None,
        }
    }

    fn unread(&self) -> &[u8] {
        &self.data[self.start..]
    }
}

/// What a read took from the queue.
#[derive(Debug, Default)]
pub(crate) struct Taken {
    pub(crate) bytes: usize,
    /// The whole message length, larger than `bytes` when a message was truncated.
    pub(crate) message: usize,
    pub(crate) from: Option<SockAddr>,
    pub(crate) fds: Vec<Rc<OpenFile>>,
    pub(crate) by: Option<Ucred>,
    pub(crate) told: Vec<super::Told>,
    pub(crate) came: Option<Came>,
    pub(crate) at: Option<Timespec>,
    pub(crate) charge: Option<Charge>,
}

/// How a read takes bytes of a stream.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct Manner {
    /// Leaves the bytes queued, and begins so far into them: `MSG_PEEK` and `SO_PEEK_OFF`.
    pub(crate) peek: Option<usize>,
    /// Drops them without copying: `MSG_TRUNC` of TCP.
    pub(crate) discard: bool,
    /// Stops where another process sent what follows: `SO_PASSCRED`.
    pub(crate) one_sender: bool,
}

#[derive(Debug, Default)]
pub(crate) struct RecvQueue {
    records: VecDeque<Record>,
    bytes: usize,
    /// What a TCP peer sent with `MSG_MORE`, and holds back until it sends the rest.
    held: Vec<u8>,
}

impl RecvQueue {
    pub(crate) fn push(&mut self, record: Record) {
        self.bytes += record.unread().len();
        self.records.push_back(record);
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.records.is_empty()
    }

    /// Unread bytes over every record.
    pub(crate) fn bytes(&self) -> usize {
        self.bytes
    }

    /// What the messages take, with what there is of each besides its bytes: one of none takes
    /// room too.
    pub(crate) fn room(&self) -> usize {
        self.bytes + self.records.len() * RECORD
    }

    /// Bytes that take room: the unread, and those held back.
    pub(crate) fn taken(&self) -> usize {
        self.bytes + self.held.len()
    }

    /// Keeps `data` back until [`Self::release`].
    pub(crate) fn hold(&mut self, data: &[u8]) {
        self.held.extend_from_slice(data);
    }

    pub(crate) fn held(&self) -> usize {
        self.held.len()
    }

    /// What was held back can be read; whether anything was.
    pub(crate) fn release(&mut self) -> bool {
        let held = std::mem::take(&mut self.held);
        let any = !held.is_empty();
        if any {
            self.push(Record::new(held, None, Vec::new()));
        }
        any
    }

    pub(crate) fn messages(&self) -> usize {
        self.records.len()
    }

    /// The length of the next message, as `FIONREAD` reports on datagram sockets.
    pub(crate) fn next_len(&self) -> usize {
        self.records
            .front()
            .map_or(0, |record| record.unread().len())
    }

    /// Takes every record, for a socket going away.
    pub(crate) fn drain(&mut self) -> Vec<Record> {
        self.bytes = 0;
        self.held.clear();
        self.records.drain(..).collect()
    }

    /// Reads a byte stream into `bufs` from offset `skip`: across records, stopping after the
    /// first record that carries descriptors, as Linux `unix_stream_read_generic` does. A read
    /// of no bytes takes the descriptors of the first record all the same.
    pub(crate) fn read_stream(
        &mut self,
        bufs: &mut [&mut [u8]],
        skip: usize,
        manner: Manner,
    ) -> Taken {
        let want = bufs.iter().map(|buf| buf.len()).sum::<usize>() - skip;
        let peek = manner.peek.is_some();
        let mut ahead = manner.peek.unwrap_or(0);
        let mut taken = Taken::default();
        let mut index = 0;
        let mut first = true;
        while taken.bytes < want || first {
            let Some(record) = self.records.get_mut(index) else {
                break;
            };
            if ahead > 0 && ahead >= record.unread().len() {
                ahead -= record.unread().len();
                index += 1;
                continue;
            }
            if first {
                taken.from.clone_from(&record.from);
                taken.by = record.by;
            } else if manner.one_sender && record.by != taken.by {
                break;
            }
            first = false;
            let unread = &record.unread()[std::mem::take(&mut ahead)..];
            let chunk = unread.len().min(want - taken.bytes);
            if !manner.discard {
                scatter_at(&unread[..chunk], bufs, skip + taken.bytes);
            }
            taken.bytes += chunk;
            let carried = !record.fds.is_empty();
            if carried {
                if peek {
                    taken.fds.extend(record.fds.iter().cloned());
                } else {
                    taken.fds.append(&mut record.fds);
                }
            }
            if peek {
                if carried {
                    break;
                }
                index += 1;
                continue;
            }
            record.start += chunk;
            self.bytes -= chunk;
            if !record.unread().is_empty() {
                break;
            }
            self.records.pop_front();
            if carried {
                break;
            }
        }
        taken.message = taken.bytes;
        taken
    }

    /// Reads the next message into `bufs`, dropping what does not fit. `peek` keeps it, and
    /// begins so far into what is queued.
    pub(crate) fn read_message(
        &mut self,
        bufs: &mut [&mut [u8]],
        peek: Option<usize>,
    ) -> Option<Taken> {
        let mut ahead = peek.unwrap_or(0);
        let at = self.records.iter().position(|record| {
            let passed = ahead > 0 && ahead >= record.unread().len();
            if passed {
                ahead -= record.unread().len();
            }
            !passed
        })?;
        let record = &self.records[at];
        let data = &record.unread()[ahead..];
        let room: usize = bufs.iter().map(|buf| buf.len()).sum();
        let bytes = data.len().min(room);
        scatter_at(&data[..bytes], bufs, 0);
        let mut taken = Taken {
            bytes,
            message: data.len(),
            from: record.from.clone(),
            fds: Vec::new(),
            by: record.by,
            told: record.told.clone(),
            came: record.came,
            at: record.at,
            charge: None,
        };
        if peek.is_some() {
            taken.fds = record.fds.clone();
        } else {
            let record = self.records.pop_front().expect("checked above");
            self.bytes -= record.unread().len();
            taken.fds = record.fds;
            taken.charge = record.charge;
        }
        Some(taken)
    }
}

/// Copies `data` into `bufs` as one contiguous span starting `at` bytes in.
fn scatter_at(mut data: &[u8], bufs: &mut [&mut [u8]], mut at: usize) {
    for buf in bufs {
        if at >= buf.len() {
            at -= buf.len();
            continue;
        }
        let n = (buf.len() - at).min(data.len());
        buf[at..at + n].copy_from_slice(&data[..n]);
        data = &data[n..];
        at = 0;
        if data.is_empty() {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn queue(chunks: &[&[u8]]) -> RecvQueue {
        let mut queue = RecvQueue::default();
        for chunk in chunks {
            queue.push(Record::new(chunk.to_vec(), None, Vec::new()));
        }
        queue
    }

    #[test]
    fn stream_reads_cross_records_and_resume_at_an_offset() {
        let mut q = queue(&[b"abc", b"defg"]);
        let mut a = [0; 2];
        let mut b = [0; 4];
        let taken = q.read_stream(&mut [&mut a, &mut b], 1, Manner::default());
        assert_eq!(taken.bytes, 5);
        assert_eq!((&a, &b), (&[0, b'a'], b"bcde"));
        assert_eq!(q.bytes(), 2);
        let mut c = [0; 8];
        let peek = Manner {
            peek: Some(0),
            ..Manner::default()
        };
        assert_eq!(q.read_stream(&mut [&mut c], 0, peek).bytes, 2);
        assert_eq!(q.bytes(), 2, "peek leaves bytes");
    }

    #[test]
    fn messages_truncate_and_report_their_length() {
        let mut q = queue(&[b"hello", b""]);
        let mut small = [0; 3];
        let taken = q.read_message(&mut [&mut small], None).expect("a message");
        assert_eq!((taken.bytes, taken.message, &small), (3, 5, b"hel"));
        let empty = q
            .read_message(&mut [&mut small], None)
            .expect("an empty message");
        assert_eq!((empty.bytes, empty.message), (0, 0));
        assert!(q.is_empty());
    }
}
