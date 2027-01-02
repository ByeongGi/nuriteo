//! A socket's receive queue: records in arrival order, read as a byte stream or one message at a
//! time, with the descriptors `SCM_RIGHTS` attached to a record.

use std::collections::VecDeque;
use std::rc::Rc;

use super::Ucred;
use super::addr::SockAddr;
use crate::file::OpenFile;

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
    /// What else the receiver asked to be told of it.
    pub(crate) told: Vec<super::Told>,
    /// Bytes there were after these that a filter cut off, which a reader can be told.
    pub(crate) cut: usize,
    /// Of an answer of the kernel for which the socket has no room: what it takes of what
    /// there is for such.
    pub(crate) share: Option<super::room::Share>,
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
    /// first record that carries descriptors, as Linux `unix_stream_read_generic` does.
    /// With `apart` it also stops before the bytes of another sender.
    /// `peek` leaves the bytes queued; `discard` drops them without copying (TCP `MSG_TRUNC`).
    pub(crate) fn read_stream(
        &mut self,
        bufs: &mut [&mut [u8]],
        skip: usize,
        peek: bool,
        discard: bool,
        apart: bool,
    ) -> Taken {
        let want = bufs.iter().map(|buf| buf.len()).sum::<usize>() - skip;
        let mut taken = Taken::default();
        let mut index = 0;
        while taken.bytes < want {
            let Some(record) = self.records.get_mut(index) else {
                break;
            };
            if taken.bytes == 0 {
                taken.from.clone_from(&record.from);
                taken.by = record.by;
            } else if apart && taken.by != record.by {
                break;
            }
            let chunk = record.unread().len().min(want - taken.bytes);
            if !discard {
                scatter_at(&record.unread()[..chunk], bufs, skip + taken.bytes);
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

    /// Reads the next message into `bufs`, dropping what does not fit unless `peek` keeps it.
    pub(crate) fn read_message(&mut self, bufs: &mut [&mut [u8]], peek: bool) -> Option<Taken> {
        let record = self.records.front_mut()?;
        let data = record.unread();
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
        };
        if peek {
            taken.fds = record.fds.clone();
        } else {
            let record = self.records.pop_front().expect("checked above");
            self.bytes -= record.unread().len();
            taken.fds = record.fds;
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
        let taken = q.read_stream(&mut [&mut a, &mut b], 1, false, false, false);
        assert_eq!(taken.bytes, 5);
        assert_eq!((&a, &b), (&[0, b'a'], b"bcde"));
        assert_eq!(q.bytes(), 2);
        let mut c = [0; 8];
        assert_eq!(q.read_stream(&mut [&mut c], 0, true, false, false).bytes, 2);
        assert_eq!(q.bytes(), 2, "peek leaves bytes");
    }

    #[test]
    fn messages_truncate_and_report_their_length() {
        let mut q = queue(&[b"hello", b""]);
        let mut small = [0; 3];
        let taken = q.read_message(&mut [&mut small], false).expect("a message");
        assert_eq!((taken.bytes, taken.message, &small), (3, 5, b"hel"));
        let empty = q
            .read_message(&mut [&mut small], false)
            .expect("an empty message");
        assert_eq!((empty.bytes, empty.message), (0, 0));
        assert!(q.is_empty());
    }
}
