//! fanotify groups: a queue of events about files.
//!
//! A group names the file of an event in one of two ways. One that reports handles
//! (`FAN_REPORT_FID` and its kin) has no descriptor in the event (`FAN_NOFD`) and records of
//! `struct fanotify_event_info_fid` after it. Any other is given a descriptor of the file, which
//! is opened when the event is read; until then the event holds the file.
//!
//! The event of a permission (`FAN_OPEN_PERM`) is a question: the call it is about waits in an
//! [`Ask`] until the group writes its answer, or closes.

use std::cell::Cell;
use std::collections::VecDeque;
use std::rc::Rc;

use crate::abi::{Errno, epoll};
use crate::vfs::Vnode;
use crate::wait::{FileId, Queues, WaitKey};

/// `FAN_Q_OVERFLOW`.
pub(crate) const Q_OVERFLOW: u32 = 0x4000;
/// `FAN_ONDIR`: the subject of the event is a directory.
pub(crate) const ONDIR: u32 = 0x4000_0000;
/// `FAN_REPORT_TID`: events say the thread, not the process.
pub(crate) const REPORT_TID: u32 = 0x100;
/// `FAN_REPORT_FID`: the handle of the file an event is about.
pub(crate) const REPORT_FID: u32 = 0x200;
/// `FAN_REPORT_DIR_FID`: the handle of the directory.
pub(crate) const REPORT_DIR_FID: u32 = 0x400;
/// `FAN_REPORT_NAME`: the name in the directory, after its handle.
pub(crate) const REPORT_NAME: u32 = 0x800;

/// `FAN_REPORT_PIDFD`: a descriptor of the process that did it.
pub(crate) const REPORT_PIDFD: u32 = 0x80;
/// The flags that have a group name files by their handles.
pub(crate) const REPORT_HANDLES: u32 = REPORT_FID | REPORT_DIR_FID | REPORT_NAME;

/// `FAN_OPEN_EXEC`: a program was opened to run.
pub(crate) const OPEN_EXEC: u32 = 0x1000;
/// `FAN_OPEN_PERM`, `FAN_ACCESS_PERM` and `FAN_OPEN_EXEC_PERM`: may this be done?
pub(crate) const OPEN_PERM: u32 = 0x1_0000;
pub(crate) const ACCESS_PERM: u32 = 0x2_0000;
pub(crate) const OPEN_EXEC_PERM: u32 = 0x4_0000;
pub(crate) const PERMS: u32 = OPEN_PERM | ACCESS_PERM | OPEN_EXEC_PERM;

/// `FAN_ALLOW` and `FAN_DENY`, the answers.
const ALLOW: u32 = 1;
const DENY: u32 = 2;
/// `sizeof(struct fanotify_response)`.
const RESPONSE: usize = 8;
/// `FAN_NOFD`.
pub(crate) const NO_FD: i32 = -1;

/// `sizeof(struct fanotify_event_metadata)`, and its version.
const METADATA: usize = 24;
const VERSION: u8 = 3;
/// `FAN_EVENT_INFO_TYPE_*`.
const INFO_FID: u8 = 1;
const INFO_DFID_NAME: u8 = 2;
const INFO_DFID: u8 = 3;
const INFO_PIDFD: u8 = 4;
/// A record of a pidfd: the header and the descriptor.
const PIDFD: usize = 8;
/// The header, the filesystem id and the `struct file_handle` of a record, before a name.
const INFO: usize = 4 + 8 + 8 + HANDLE;
/// The bytes of a handle and its type, as `name_to_handle_at` gives them.
const HANDLE: usize = 12;
const HANDLE_TYPE: i32 = 0x81;

/// A file as an event names it: its filesystem and its inode number.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Fid {
    pub(crate) fsid: [i32; 2],
    pub(crate) ino: u64,
}

impl Fid {
    /// The type of the handle.
    pub(crate) const TYPE: i32 = HANDLE_TYPE;

    /// The handle of the file, as `name_to_handle_at` gives it: its number, and the device of
    /// its filesystem.
    pub(crate) fn handle(&self) -> [u8; HANDLE] {
        let mut handle = [0; HANDLE];
        handle[..8].copy_from_slice(&self.ino.to_le_bytes());
        handle[8..].copy_from_slice(&self.fsid[0].to_le_bytes());
        handle
    }
}

/// One record after the metadata of an event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Info {
    /// The file the event is about.
    Fid(Fid),
    /// The directory, without a name.
    Dfid(Fid),
    /// The directory and the name in it; `.` for the directory itself.
    DfidName(Fid, Vec<u8>),
}

/// What a call that needs a permission waits for, shared by the call and the event.
#[derive(Debug, Clone)]
pub(crate) struct Ask {
    pub(crate) id: FileId,
    /// Whether the group allowed it, once it said so.
    pub(crate) answer: Rc<Cell<Option<bool>>>,
}

impl Ask {
    pub(crate) fn new(id: FileId) -> Self {
        Self {
            id,
            answer: Rc::new(Cell::new(None)),
        }
    }

    /// Whether the call that asked is gone: it was killed while it waited.
    fn is_moot(&self) -> bool {
        Rc::strong_count(&self.answer) == 1
    }

    fn settle(&self, allowed: bool, wakes: &mut Vec<WaitKey>) {
        self.answer.set(Some(allowed));
        wakes.push(WaitKey::Answer(self.id));
    }
}

#[derive(Debug, Clone)]
pub(crate) struct Event {
    pub(crate) mask: u32,
    /// The process and the thread that did it.
    pub(crate) pid: u32,
    pub(crate) tid: u32,
    pub(crate) infos: Vec<Info>,
    /// The file, in a group that is given descriptors. The event holds it.
    pub(crate) file: Option<Vnode>,
    /// For a question, whom the answer is for.
    pub(crate) ask: Option<Ask>,
}

/// The descriptors an event is read with.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Handed {
    pub(crate) file: i32,
    pub(crate) pidfd: i32,
}

/// How far back in the queue an event looks for one to merge into: Linux looks at 128 of those
/// that have the same hash.
const MERGE_MOST: usize = 1024;

#[derive(Debug)]
pub(crate) struct Fanotify {
    pub(crate) queues: Queues,
    events: VecDeque<Event>,
    /// The questions that were read, by the descriptor each was read with.
    asked: Vec<(i32, Ask)>,
    /// The `FAN_REPORT_*` flags it was made with.
    pub(crate) report: u32,
    /// The flags the files of its events are opened with.
    pub(crate) opens: u32,
    /// The flags `fanotify_init` was called with, for who asks what the group is.
    pub(crate) made: u32,
    /// The order questions are put in: `FAN_CLASS_PRE_CONTENT` comes before
    /// `FAN_CLASS_CONTENT`. Zero for `FAN_CLASS_NOTIF`, which asks nothing.
    pub(crate) class: u32,
    /// Made by one without `CAP_SYS_ADMIN`: it is not told the pids of others, and marks
    /// neither mounts nor filesystems.
    pub(crate) unprivileged: bool,
    /// The events it holds before it reports overflow; `None` with `FAN_UNLIMITED_QUEUE`.
    most: Option<usize>,
    /// Whether its marks count against whom it counts against: not with `FAN_UNLIMITED_MARKS`.
    pub(crate) counts_marks: bool,
}

impl Fanotify {
    pub(crate) fn new(id: FileId, report: u32, unprivileged: bool, most: Option<usize>) -> Self {
        Self {
            queues: Queues::new(id),
            events: VecDeque::new(),
            asked: Vec::new(),
            report,
            opens: 0,
            made: 0,
            class: 0,
            unprivileged,
            most,
            counts_marks: true,
        }
    }

    /// Whether it names files by their handles, and not by descriptors.
    pub(crate) fn names_handles(&self) -> bool {
        self.report & REPORT_HANDLES != 0
    }

    /// Queues `event`, and says whether it is in the queue now. One about the same file by the
    /// same process as one of the last queued merges its mask into it, unless one is of a
    /// directory and the other not, as Linux `fanotify_merge` does; a full queue takes one
    /// `FAN_Q_OVERFLOW` and drops the rest.
    pub(crate) fn push(&mut self, event: Event, wakes: &mut Vec<WaitKey>) -> bool {
        let same = |queued: &&mut Event| {
            queued.infos == event.infos
                && queued.file == event.file
                && queued.ask.is_none()
                && (queued.pid, queued.tid) == (event.pid, event.tid)
                && queued.mask & ONDIR == event.mask & ONDIR
                && queued.mask != Q_OVERFLOW
        };
        if event.ask.is_none()
            && let Some(queued) = self.events.iter_mut().rev().take(MERGE_MOST).find(same)
        {
            queued.mask |= event.mask;
            return false;
        }
        if self.most.is_some_and(|most| self.events.len() >= most) {
            if self
                .events
                .back()
                .is_some_and(|last| last.mask == Q_OVERFLOW)
            {
                return false;
            }
            self.events.push_back(Event {
                mask: Q_OVERFLOW,
                pid: 0,
                tid: 0,
                infos: Vec::new(),
                file: None,
                ask: None,
            });
            self.queues.wake_readers(wakes);
            return false;
        }
        self.events.push_back(event);
        self.queues.wake_readers(wakes);
        true
    }

    /// The events to read: a question nobody waits for an answer to is none.
    fn live(&self) -> impl Iterator<Item = &Event> {
        self.events
            .iter()
            .filter(|event| !event.ask.as_ref().is_some_and(Ask::is_moot))
    }

    pub(crate) fn poll(&self) -> u32 {
        if self.live().next().is_none() {
            0
        } else {
            epoll::EPOLLIN | epoll::EPOLLRDNORM
        }
    }

    /// Bytes a read would return if its buffer held every queued event, as `FIONREAD` reports.
    pub(crate) fn pending(&self) -> usize {
        self.live().map(|event| self.event_len(event)).sum()
    }

    /// Takes the first event if it fits into `room` bytes, with the bytes it is; `None` when
    /// there is none. The files of the questions nobody waits for any more go to `dropped`.
    ///
    /// # Errors
    ///
    /// `EINVAL` when it does not fit.
    pub(crate) fn take(
        &mut self,
        room: usize,
        dropped: &mut Vec<Vnode>,
    ) -> Result<Option<(Event, usize)>, Errno> {
        while let Some(event) = self.events.front() {
            if event.ask.as_ref().is_some_and(Ask::is_moot) {
                dropped.extend(self.events.pop_front().and_then(|event| event.file));
                continue;
            }
            let len = self.event_len(event);
            if len > room {
                return Err(Errno::EINVAL);
            }
            return Ok(self.events.pop_front().map(|event| (event, len)));
        }
        Ok(None)
    }

    /// Writes `event` to `record`, with the descriptors it is read with and who did it, for
    /// the process `reader`. A question waits for its answer from now on.
    pub(crate) fn hand(
        &mut self,
        event: Event,
        handed: Handed,
        reader: u32,
        seen: impl Fn(u32) -> u32,
        record: &mut [u8],
    ) {
        let who = if self.unprivileged && event.pid != reader {
            // One without privilege learns of its own doing, not who else did something.
            0
        } else if self.report & REPORT_TID != 0 {
            event.tid
        } else {
            event.pid
        };
        let pidfd = (self.report & REPORT_PIDFD != 0).then_some(handed.pidfd);
        // By the number the reader knows it by; 0 for one it does not see.
        encode(&event, seen(who), handed.file, pidfd, record);
        if let Some(ask) = event.ask {
            self.asked.push((handed.file, ask));
        }
    }

    /// The answer to a question, as `write` gives it: the descriptor it was read with, and
    /// whether to allow it. Returns the bytes it took.
    ///
    /// # Errors
    ///
    /// `EINVAL` for what is no answer, and `ENOENT` when no question has that descriptor.
    pub(crate) fn answer(
        &mut self,
        bytes: &[u8],
        wakes: &mut Vec<WaitKey>,
    ) -> Result<usize, Errno> {
        let (fd, response) = bytes
            .get(..RESPONSE)
            .and_then(|bytes| bytes.split_first_chunk::<4>())
            .ok_or(Errno::EINVAL)?;
        let fd = i32::from_le_bytes(*fd);
        let allowed = match response.try_into().map(u32::from_le_bytes) {
            Ok(ALLOW) => true,
            Ok(DENY) => false,
            _ => return Err(Errno::EINVAL),
        };
        if fd < 0 {
            return Err(Errno::EINVAL);
        }
        let index = self
            .asked
            .iter()
            .position(|(read, _)| *read == fd)
            .ok_or(Errno::ENOENT)?;
        self.asked.remove(index).1.settle(allowed, wakes);
        Ok(RESPONSE)
    }

    /// The group closes: what it was asked is allowed, and the files its events hold are
    /// returned.
    pub(crate) fn close(&mut self, wakes: &mut Vec<WaitKey>) -> Vec<Vnode> {
        for (_, ask) in self.asked.drain(..) {
            ask.settle(true, wakes);
        }
        let mut files = Vec::new();
        for event in self.events.drain(..) {
            files.extend(event.file);
            if let Some(ask) = event.ask {
                ask.settle(true, wakes);
            }
        }
        files
    }

    fn event_len(&self, event: &Event) -> usize {
        let pidfd = if self.report & REPORT_PIDFD == 0 || event.mask == Q_OVERFLOW {
            0
        } else {
            PIDFD
        };
        METADATA + event.infos.iter().map(info_len).sum::<usize>() + pidfd
    }
}

/// Denies the question of an event whose file could not be opened for the group.
pub(crate) fn deny(event: &Event, wakes: &mut Vec<WaitKey>) {
    if let Some(ask) = &event.ask {
        ask.settle(false, wakes);
    }
}

fn info_len(info: &Info) -> usize {
    match info {
        Info::Fid(_) | Info::Dfid(_) => INFO,
        // The name and its zero byte, padded to `FANOTIFY_EVENT_ALIGN`.
        Info::DfidName(_, name) => (INFO + name.len() + 1).next_multiple_of(4),
    }
}

fn small<T: TryFrom<usize>>(len: usize) -> T {
    T::try_from(len)
        .ok()
        .expect("an event is a few hundred bytes")
}

fn encode(event: &Event, who: u32, file: i32, pidfd: Option<i32>, record: &mut [u8]) {
    record.fill(0);
    let whole = small::<u32>(record.len());
    record[..4].copy_from_slice(&whole.to_le_bytes());
    record[4] = VERSION;
    record[6..8].copy_from_slice(&small::<u16>(METADATA).to_le_bytes());
    record[8..16].copy_from_slice(&u64::from(event.mask).to_le_bytes());
    record[16..20].copy_from_slice(&file.to_le_bytes());
    record[20..24].copy_from_slice(&who.to_le_bytes());
    let mut at = METADATA;
    for info in &event.infos {
        let len = info_len(info);
        let out = &mut record[at..at + len];
        let (kind, fid, name) = match info {
            Info::Fid(fid) => (INFO_FID, fid, None),
            Info::Dfid(fid) => (INFO_DFID, fid, None),
            Info::DfidName(fid, name) => (INFO_DFID_NAME, fid, Some(name)),
        };
        out[0] = kind;
        out[2..4].copy_from_slice(&small::<u16>(len).to_le_bytes());
        out[4..8].copy_from_slice(&fid.fsid[0].to_le_bytes());
        out[8..12].copy_from_slice(&fid.fsid[1].to_le_bytes());
        out[12..16].copy_from_slice(&small::<u32>(HANDLE).to_le_bytes());
        out[16..20].copy_from_slice(&HANDLE_TYPE.to_le_bytes());
        out[20..32].copy_from_slice(&fid.handle());
        if let Some(name) = name {
            out[INFO..INFO + name.len()].copy_from_slice(name);
        }
        at += len;
    }
    if let Some(pidfd) = pidfd
        && let Some(out) = record.get_mut(at..at + PIDFD)
    {
        out[0] = INFO_PIDFD;
        out[2..4].copy_from_slice(&small::<u16>(PIDFD).to_le_bytes());
        out[4..8].copy_from_slice(&pidfd.to_le_bytes());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MODIFY: u32 = 2;
    const OPEN: u32 = 0x20;
    const MAX_QUEUED: usize = 16;

    fn fid(ino: u64) -> Fid {
        Fid { fsid: [7, 0], ino }
    }

    fn event(mask: u32, pid: u32, infos: Vec<Info>) -> Event {
        Event {
            mask,
            pid,
            tid: pid,
            infos,
            file: None,
            ask: None,
        }
    }

    #[test]
    fn events_about_one_file_by_one_process_merge_their_masks() {
        let mut group = Fanotify::new(FileId(1), REPORT_FID, false, Some(MAX_QUEUED));
        let mut wakes = Vec::new();
        group.push(event(OPEN, 5, vec![Info::Fid(fid(3))]), &mut wakes);
        group.push(event(OPEN, 5, vec![Info::Fid(fid(4))]), &mut wakes);
        group.push(event(MODIFY, 5, vec![Info::Fid(fid(3))]), &mut wakes);
        group.push(event(MODIFY, 6, vec![Info::Fid(fid(3))]), &mut wakes);
        group.push(event(OPEN | ONDIR, 5, vec![Info::Fid(fid(3))]), &mut wakes);
        assert_eq!(group.events.len(), 4);
        assert_eq!(group.events[0].mask, OPEN | MODIFY);
        assert_eq!(wakes.len(), 4, "a merged event wakes nobody");
    }

    #[test]
    fn an_event_is_its_metadata_and_a_record_for_each_handle() {
        let mut group = Fanotify::new(
            FileId(1),
            REPORT_FID | REPORT_DIR_FID | REPORT_NAME,
            true,
            Some(MAX_QUEUED),
        );
        let infos = vec![Info::DfidName(fid(2), b"name".to_vec()), Info::Fid(fid(9))];
        group.push(event(MODIFY, 5, infos), &mut Vec::new());
        // 24 of metadata, 32 and the name padded to 8, and 32.
        assert_eq!(group.pending(), 24 + 40 + 32);
        let mut dropped = Vec::new();
        assert!(matches!(group.take(95, &mut dropped), Err(Errno::EINVAL)));
        let (event, len) = group.take(96, &mut dropped).unwrap().unwrap();
        let mut buf = [0xff; 128];
        let handed = Handed {
            file: NO_FD,
            pidfd: NO_FD,
        };
        group.hand(event, handed, 6, |pid| pid, &mut buf[..len]);
        assert_eq!(u32::from_le_bytes(buf[..4].try_into().unwrap()), 96);
        assert_eq!((buf[4], buf[6]), (3, 24));
        assert_eq!(i32::from_le_bytes(buf[16..20].try_into().unwrap()), -1);
        assert_eq!(
            buf[20..24],
            [0; 4],
            "another's pid is not told to one without privilege"
        );
        assert_eq!((buf[24], buf[26]), (INFO_DFID_NAME, 40));
        assert_eq!(&buf[24 + 32..24 + 37], b"name\0");
        assert_eq!((buf[64], buf[66]), (INFO_FID, 32));
        assert_eq!(u64::from_le_bytes(buf[84..92].try_into().unwrap()), 9);
    }

    #[test]
    fn a_question_is_answered_once_by_its_descriptor() {
        let mut group = Fanotify::new(FileId(1), 0, false, Some(MAX_QUEUED));
        let mut wakes = Vec::new();
        let asks = [7, 8, 9].map(|id| Ask::new(FileId(id)));
        for ask in &asks {
            let event = Event {
                ask: Some(ask.clone()),
                ..event(OPEN_PERM, 5, Vec::new())
            };
            assert!(group.push(event, &mut wakes), "questions do not merge");
        }
        let answers = asks.each_ref().map(|ask| Rc::clone(&ask.answer));
        let [first, second, third] = asks;
        // Who asked the second was killed: it is not read, nor waited for.
        drop((second, answers[1].clone()));
        let [one, two, three] = answers;
        drop(two);
        let mut dropped = Vec::new();
        for fd in [3, 4] {
            let (event, len) = group.take(64, &mut dropped).unwrap().unwrap();
            let handed = Handed {
                file: fd,
                pidfd: -1,
            };
            group.hand(event, handed, 1, |pid| pid, &mut vec![0; len]);
        }
        assert!(group.take(64, &mut dropped).unwrap().is_none());
        wakes.clear();
        let say = |fd: i32, response: u32| [fd.to_le_bytes(), response.to_le_bytes()].concat();
        assert_eq!(group.answer(&say(4, 3), &mut wakes), Err(Errno::EINVAL));
        assert_eq!(group.answer(&say(-1, 1), &mut wakes), Err(Errno::EINVAL));
        assert_eq!(group.answer(&say(5, 1), &mut wakes), Err(Errno::ENOENT));
        assert_eq!(group.answer(&[0; 4], &mut wakes), Err(Errno::EINVAL));
        assert_eq!(group.answer(&say(4, DENY), &mut wakes), Ok(8));
        assert_eq!(group.answer(&say(4, DENY), &mut wakes), Err(Errno::ENOENT));
        assert_eq!((one.get(), three.get()), (None, Some(false)));
        assert_eq!(wakes, [WaitKey::Answer(third.id)]);
        group.close(&mut wakes);
        assert_eq!(one.get(), Some(true), "a group that closes allows");
        assert_eq!(wakes.last(), Some(&WaitKey::Answer(first.id)));
    }

    #[test]
    fn a_full_queue_reports_one_overflow() {
        let mut group = Fanotify::new(FileId(1), REPORT_FID, false, Some(MAX_QUEUED));
        let mut wakes = Vec::new();
        for ino in 0..MAX_QUEUED as u64 + 5 {
            group.push(event(OPEN, 5, vec![Info::Fid(fid(ino))]), &mut wakes);
        }
        assert_eq!(group.events.len(), MAX_QUEUED + 1);
        assert_eq!(
            group.events.back().map(|event| event.mask),
            Some(Q_OVERFLOW)
        );
    }
}
