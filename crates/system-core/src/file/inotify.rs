//! inotify instances: a queue of events with Linux's merge and overflow rules.

use std::collections::VecDeque;

use crate::abi::{Errno, InotifyEvent, epoll, inotify};
use crate::vfs::watch::Event;
use crate::wait::{FileId, Queues, WaitKey};

#[derive(Debug)]
pub(crate) struct Inotify {
    pub(crate) queues: Queues,
    events: VecDeque<Event>,
    /// The last descriptor handed out; Linux allocates them cyclically from 1.
    last_wd: i32,
    /// The events it holds before it reports overflow: `fs.inotify.max_queued_events` as it
    /// was when the instance was made.
    most: usize,
}

impl Inotify {
    pub(crate) fn new(id: FileId, most: usize) -> Self {
        Self {
            queues: Queues::new(id),
            events: VecDeque::new(),
            last_wd: 0,
            most,
        }
    }

    /// A descriptor for a new mark.
    pub(crate) fn next_wd(&mut self) -> i32 {
        self.last_wd = self.last_wd.checked_add(1).unwrap_or(1);
        self.last_wd
    }

    /// Queues `event`: one identical to the last queued event merges into it, and a full queue
    /// takes one `IN_Q_OVERFLOW` and drops the rest, as Linux `fsnotify_add_event` does.
    pub(crate) fn push(&mut self, event: Event, wakes: &mut Vec<WaitKey>) {
        if self.events.len() >= self.most {
            if self
                .events
                .iter()
                .any(|queued| queued.mask == inotify::IN_Q_OVERFLOW)
            {
                return;
            }
            self.events.push_back(Event {
                wd: -1,
                mask: inotify::IN_Q_OVERFLOW,
                cookie: 0,
                name: None,
            });
        } else if self.events.back() == Some(&event) {
            return;
        } else {
            self.events.push_back(event);
        }
        self.queues.wake_readers(wakes);
    }

    pub(crate) fn poll(&self) -> u32 {
        if self.events.is_empty() {
            0
        } else {
            epoll::EPOLLIN | epoll::EPOLLRDNORM
        }
    }

    /// Bytes a read would return if its buffer held every queued event, as `FIONREAD` reports.
    pub(crate) fn pending(&self) -> usize {
        self.events.iter().map(record_len).sum()
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.events.is_empty()
    }

    /// Moves the whole events that fit into `buf`.
    ///
    /// # Errors
    ///
    /// `EINVAL` when the first event does not fit.
    pub(crate) fn read(&mut self, buf: &mut [u8]) -> Result<usize, Errno> {
        let mut written = 0;
        while let Some(event) = self.events.front() {
            let len = record_len(event);
            let Some(record) = buf.get_mut(written..written + len) else {
                break;
            };
            encode(event, record);
            written += len;
            self.events.pop_front();
        }
        if written == 0 {
            return Err(Errno::EINVAL);
        }
        Ok(written)
    }
}

/// Bytes of one `inotify_event` record: the header and the name padded with NULs to a
/// multiple of the header size.
fn record_len(event: &Event) -> usize {
    InotifyEvent::SIZE + name_len(event)
}

fn name_len(event: &Event) -> usize {
    event.name.as_ref().map_or(0, |name| {
        (name.len() + 1).next_multiple_of(InotifyEvent::SIZE)
    })
}

fn encode(event: &Event, record: &mut [u8]) {
    let len = name_len(event);
    InotifyEvent {
        wd: event.wd,
        mask: event.mask,
        cookie: event.cookie,
        len: u32::try_from(len).expect("names are at most NAME_MAX bytes"),
    }
    .encode(record);
    let tail = &mut record[InotifyEvent::SIZE..];
    tail.fill(0);
    if let Some(name) = &event.name {
        tail[..name.len()].copy_from_slice(name);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const QUEUED: usize = 16;

    fn event(wd: i32, mask: u32, name: Option<&[u8]>) -> Event {
        Event {
            wd,
            mask,
            cookie: 0,
            name: name.map(<[u8]>::to_vec),
        }
    }

    #[test]
    fn identical_consecutive_events_merge() {
        let mut queue = Inotify::new(FileId(1), QUEUED);
        let mut wakes = Vec::new();
        queue.push(event(1, inotify::IN_MODIFY, Some(b"f")), &mut wakes);
        queue.push(event(1, inotify::IN_MODIFY, Some(b"f")), &mut wakes);
        queue.push(event(1, inotify::IN_ACCESS, Some(b"f")), &mut wakes);
        queue.push(event(1, inotify::IN_MODIFY, Some(b"f")), &mut wakes);
        assert_eq!(queue.events.len(), 3);
        assert_eq!(wakes.len(), 3, "a merged event wakes nobody");
    }

    #[test]
    fn a_full_queue_reports_one_overflow() {
        let mut queue = Inotify::new(FileId(1), QUEUED);
        let mut wakes = Vec::new();
        for index in 0..QUEUED + 5 {
            let mask = if index % 2 == 0 {
                inotify::IN_MODIFY
            } else {
                inotify::IN_ACCESS
            };
            queue.push(event(1, mask, None), &mut wakes);
        }
        assert_eq!(queue.events.len(), QUEUED + 1);
        assert_eq!(
            queue.events.back().map(|e| e.mask),
            Some(inotify::IN_Q_OVERFLOW)
        );
    }

    #[test]
    fn names_pad_to_the_header_size_and_a_short_buffer_fails() {
        let mut queue = Inotify::new(FileId(1), QUEUED);
        queue.push(event(3, inotify::IN_CREATE, Some(b"abc")), &mut Vec::new());
        assert_eq!(queue.pending(), 32);
        assert_eq!(queue.read(&mut [0; 31]), Err(Errno::EINVAL));
        let mut buf = [0xff; 40];
        assert_eq!(queue.read(&mut buf), Ok(32));
        assert_eq!(&buf[16..20], b"abc\0");
        assert_eq!(buf[31], 0);
    }
}
