//! fanotify groups: a queue of events that name files by their handles.
//!
//! Only groups that report file handles are here (`FAN_REPORT_FID` and its kin): an event has
//! no descriptor (`FAN_NOFD`) and is followed by records of `struct fanotify_event_info_fid`.

use std::collections::VecDeque;

use crate::abi::{Errno, epoll};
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

/// `fanotify_max_queued_events`.
const MAX_QUEUED: usize = 16_384;
/// `sizeof(struct fanotify_event_metadata)`, and its version.
const METADATA: usize = 24;
const VERSION: u8 = 3;
/// `FAN_EVENT_INFO_TYPE_*`.
const INFO_FID: u8 = 1;
const INFO_DFID_NAME: u8 = 2;
const INFO_DFID: u8 = 3;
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Event {
    pub(crate) mask: u32,
    /// The process and the thread that did it.
    pub(crate) pid: u32,
    pub(crate) tid: u32,
    pub(crate) infos: Vec<Info>,
}

#[derive(Debug)]
pub(crate) struct Fanotify {
    pub(crate) queues: Queues,
    events: VecDeque<Event>,
    /// The `FAN_REPORT_*` flags it was made with.
    pub(crate) report: u32,
    /// Made by one without `CAP_SYS_ADMIN`: it is not told the pids of others, and marks
    /// neither mounts nor filesystems.
    pub(crate) unprivileged: bool,
    /// `FAN_UNLIMITED_QUEUE`.
    unlimited: bool,
}

impl Fanotify {
    pub(crate) fn new(id: FileId, report: u32, unprivileged: bool, unlimited: bool) -> Self {
        Self {
            queues: Queues::new(id),
            events: VecDeque::new(),
            report,
            unprivileged,
            unlimited,
        }
    }

    /// Queues `event`. One about the same file by the same process as a queued one merges its
    /// mask into it, unless one is of a directory and the other not, as Linux
    /// `fanotify_merge` does; a full queue takes one `FAN_Q_OVERFLOW` and drops the rest.
    pub(crate) fn push(&mut self, event: Event, wakes: &mut Vec<WaitKey>) {
        let same = |queued: &&mut Event| {
            queued.infos == event.infos
                && (queued.pid, queued.tid) == (event.pid, event.tid)
                && queued.mask & ONDIR == event.mask & ONDIR
                && queued.mask != Q_OVERFLOW
        };
        if let Some(queued) = self.events.iter_mut().rev().find(same) {
            queued.mask |= event.mask;
            return;
        }
        if !self.unlimited && self.events.len() >= MAX_QUEUED {
            if self
                .events
                .back()
                .is_some_and(|last| last.mask == Q_OVERFLOW)
            {
                return;
            }
            self.events.push_back(Event {
                mask: Q_OVERFLOW,
                pid: 0,
                tid: 0,
                infos: Vec::new(),
            });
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
        self.events.iter().map(event_len).sum()
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.events.is_empty()
    }

    /// Moves the whole events that fit into `buf`, for the process `reader`.
    ///
    /// # Errors
    ///
    /// `EINVAL` when the first event does not fit.
    pub(crate) fn read(
        &mut self,
        buf: &mut [u8],
        reader: u32,
        seen: impl Fn(u32) -> u32,
    ) -> Result<usize, Errno> {
        let mut written = 0;
        while let Some(event) = self.events.front() {
            let len = event_len(event);
            let Some(record) = buf.get_mut(written..written + len) else {
                break;
            };
            let who = if self.unprivileged && event.pid != reader {
                // One without privilege learns of its own doing, not who else did something.
                0
            } else if self.report & REPORT_TID != 0 {
                event.tid
            } else {
                event.pid
            };
            // By the number the reader knows it by; 0 for one it does not see.
            encode(event, seen(who), record);
            written += len;
            self.events.pop_front();
        }
        if written == 0 {
            return Err(Errno::EINVAL);
        }
        Ok(written)
    }
}

fn info_len(info: &Info) -> usize {
    match info {
        Info::Fid(_) | Info::Dfid(_) => INFO,
        // The name and its zero byte, padded to `FANOTIFY_EVENT_ALIGN`.
        Info::DfidName(_, name) => (INFO + name.len() + 1).next_multiple_of(4),
    }
}

fn event_len(event: &Event) -> usize {
    METADATA + event.infos.iter().map(info_len).sum::<usize>()
}

fn small<T: TryFrom<usize>>(len: usize) -> T {
    T::try_from(len)
        .ok()
        .expect("an event is a few hundred bytes")
}

fn encode(event: &Event, who: u32, record: &mut [u8]) {
    record.fill(0);
    let whole = small::<u32>(record.len());
    record[..4].copy_from_slice(&whole.to_le_bytes());
    record[4] = VERSION;
    record[6..8].copy_from_slice(&small::<u16>(METADATA).to_le_bytes());
    record[8..16].copy_from_slice(&u64::from(event.mask).to_le_bytes());
    // `FAN_NOFD`: a group that reports handles opens nothing.
    record[16..20].copy_from_slice(&(-1i32).to_le_bytes());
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
        out[20..28].copy_from_slice(&fid.ino.to_le_bytes());
        // The device of the filesystem, as in the handles of `name_to_handle_at`.
        out[28..32].copy_from_slice(&fid.fsid[0].to_le_bytes());
        if let Some(name) = name {
            out[INFO..INFO + name.len()].copy_from_slice(name);
        }
        at += len;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MODIFY: u32 = 2;
    const OPEN: u32 = 0x20;

    fn fid(ino: u64) -> Fid {
        Fid { fsid: [7, 0], ino }
    }

    fn event(mask: u32, pid: u32, infos: Vec<Info>) -> Event {
        Event {
            mask,
            pid,
            tid: pid,
            infos,
        }
    }

    #[test]
    fn events_about_one_file_by_one_process_merge_their_masks() {
        let mut group = Fanotify::new(FileId(1), REPORT_FID, false, false);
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
            false,
        );
        let infos = vec![Info::DfidName(fid(2), b"name".to_vec()), Info::Fid(fid(9))];
        group.push(event(MODIFY, 5, infos), &mut Vec::new());
        // 24 of metadata, 32 and the name padded to 8, and 32.
        assert_eq!(group.pending(), 24 + 40 + 32);
        assert_eq!(group.read(&mut [0; 95], 5, |pid| pid), Err(Errno::EINVAL));
        let mut buf = [0xff; 128];
        assert_eq!(group.read(&mut buf, 6, |pid| pid), Ok(96));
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
    fn a_full_queue_reports_one_overflow() {
        let mut group = Fanotify::new(FileId(1), REPORT_FID, false, false);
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
