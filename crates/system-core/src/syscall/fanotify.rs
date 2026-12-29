//! `fanotify_init`, `fanotify_mark`, and reading fanotify events.
//!
//! The checks and their order are those of Linux `fanotify_init` and `do_fanotify_mark`.

use std::cell::RefCell;
use std::rc::Rc;

use super::{CallResult, Cx, Require, Stop, SysResult, count};
use crate::abi::{Cloexec, DirFd, Errno, Fd, OpenFlags, PathArg, open};
use crate::file::fanotify::{Fanotify, ONDIR, REPORT_DIR_FID, REPORT_FID, REPORT_NAME, REPORT_TID};
use crate::file::{FileKind, OpenFile};
use crate::task::caps::cap;
use crate::vfs::fanwatch::{ON_CHILD, Target};
use crate::vfs::{Follow, MAY_READ, Vnode};
use crate::wait::WaitKey;

/// `fanotify_init` flags.
const CLOEXEC: u32 = 0x1;
const NONBLOCK: u32 = 0x2;
const UNLIMITED_QUEUE: u32 = 0x10;
const UNLIMITED_MARKS: u32 = 0x20;
/// The flags of a group this kernel makes; the classes of permission events,
/// `FAN_ENABLE_AUDIT`, `FAN_REPORT_PIDFD` and `FAN_REPORT_TARGET_FID` are not among them.
const INIT_FLAGS: u32 = CLOEXEC
    | NONBLOCK
    | UNLIMITED_QUEUE
    | UNLIMITED_MARKS
    | REPORT_TID
    | REPORT_FID
    | REPORT_DIR_FID
    | REPORT_NAME;
/// `FANOTIFY_ADMIN_INIT_FLAGS`: what only one with `CAP_SYS_ADMIN` asks for.
const ADMIN_FLAGS: u32 = 0x4 | 0x8 | 0x40 | 0x80 | UNLIMITED_QUEUE | UNLIMITED_MARKS | REPORT_TID;

/// `fanotify_mark` flags.
const MARK_ADD: u32 = 0x1;
const MARK_REMOVE: u32 = 0x2;
const MARK_DONT_FOLLOW: u32 = 0x4;
const MARK_ONLYDIR: u32 = 0x8;
const MARK_MOUNT: u32 = 0x10;
const MARK_IGNORED_MASK: u32 = 0x20;
const MARK_IGNORED_SURV_MODIFY: u32 = 0x40;
const MARK_FLUSH: u32 = 0x80;
const MARK_FILESYSTEM: u32 = 0x100;
/// The flags Linux has, `FAN_MARK_EVICTABLE` and `FAN_MARK_IGNORE` among them, and those of
/// them this kernel takes.
const MARK_KNOWN: u32 = 0x7ff;
const MARK_FLAGS: u32 = MARK_ADD
    | MARK_REMOVE
    | MARK_DONT_FOLLOW
    | MARK_ONLYDIR
    | MARK_MOUNT
    | MARK_IGNORED_MASK
    | MARK_IGNORED_SURV_MODIFY
    | MARK_FLUSH
    | MARK_FILESYSTEM;

/// The events a mark asks for: `FAN_ACCESS` to `FAN_MOVE_SELF`, and `FAN_OPEN_EXEC`, which
/// nothing here reports.
const EVENTS: u32 = 0xfff | 0x1000;

impl Cx<'_> {
    pub(super) fn fanotify_init(&mut self, flags: u32, event_f_flags: u32) -> SysResult {
        let reports = flags & (REPORT_FID | REPORT_DIR_FID | REPORT_NAME);
        let fid_mode = reports != 0;
        let admin = self.cred().can(cap::SYS_ADMIN);
        if !admin && (flags & ADMIN_FLAGS != 0 || !fid_mode) {
            return Err(Errno::EPERM);
        }
        if flags & !INIT_FLAGS != 0 {
            return Err(Errno::EINVAL);
        }
        let known = open::O_ACCMODE
            | open::O_APPEND
            | open::O_NONBLOCK
            | open::O_SYNC
            | open::O_CLOEXEC
            | open::O_LARGEFILE
            | open::O_NOATIME;
        if event_f_flags & !known != 0 || event_f_flags & open::O_ACCMODE == open::O_ACCMODE {
            return Err(Errno::EINVAL);
        }
        if reports & REPORT_NAME != 0 && reports & REPORT_DIR_FID == 0 {
            return Err(Errno::EINVAL);
        }
        if !fid_mode {
            // A group whose events carry open descriptors: not here, and a program that finds
            // the call missing does without it.
            return Err(Errno::ENOSYS);
        }
        let id = self.new_file_id();
        let group = Fanotify::new(
            id,
            flags & (reports | REPORT_TID),
            !admin,
            flags & UNLIMITED_QUEUE != 0,
        );
        let cloexec = if flags & CLOEXEC == 0 {
            Cloexec::Keep
        } else {
            Cloexec::Close
        };
        let nonblock = if flags & NONBLOCK == 0 {
            0
        } else {
            open::O_NONBLOCK
        };
        self.install(
            FileKind::Fanotify(Rc::new(RefCell::new(group))),
            OpenFlags::from_bits(open::O_RDWR | nonblock),
            cloexec,
        )
    }

    pub(super) fn fanotify_mark(
        &mut self,
        fd: Fd,
        flags: u32,
        mask: i64,
        dirfd: DirFd,
        path: Option<PathArg<'_>>,
    ) -> SysResult {
        let Ok(mask) = u32::try_from(mask) else {
            return Err(Errno::EINVAL);
        };
        if flags & !MARK_KNOWN != 0 || flags & !MARK_FLAGS != 0 {
            return Err(Errno::EINVAL);
        }
        let kind = flags & (MARK_MOUNT | MARK_FILESYSTEM);
        if kind == MARK_MOUNT | MARK_FILESYSTEM {
            return Err(Errno::EINVAL);
        }
        let command = flags & (MARK_ADD | MARK_REMOVE | MARK_FLUSH);
        match command {
            MARK_ADD | MARK_REMOVE if mask == 0 => return Err(Errno::EINVAL),
            MARK_ADD | MARK_REMOVE => {}
            MARK_FLUSH if flags & !(MARK_MOUNT | MARK_FILESYSTEM | MARK_FLUSH) != 0 => {
                return Err(Errno::EINVAL);
            }
            MARK_FLUSH => {}
            _ => return Err(Errno::EINVAL),
        }
        if mask & !(EVENTS | ONDIR | ON_CHILD) != 0 {
            return Err(Errno::EINVAL);
        }
        let ignore = flags & MARK_IGNORED_MASK != 0;
        // `FAN_ONDIR` and `FAN_EVENT_ON_CHILD` say nothing in an ignore mask.
        let mask = if ignore {
            mask & !(ONDIR | ON_CHILD)
        } else {
            mask
        };
        let file = self.file_raw(fd)?;
        let FileKind::Fanotify(group) = &file.kind else {
            return Err(Errno::EINVAL);
        };
        let group = Rc::clone(group);
        if kind != 0 && (!self.cred().can(cap::SYS_ADMIN) || group.borrow().unprivileged) {
            return Err(Errno::EPERM);
        }
        // An event with no path to tell which mount it came by is not for a mount mark; and a
        // mount mark needs the mount a file was reached by, which the kernel does not keep.
        if kind == MARK_MOUNT {
            return Err(Errno::EINVAL);
        }
        if command == MARK_FLUSH {
            self.vfs.watches.fan.flush(&group, kind == MARK_FILESYSTEM);
            return Ok(0);
        }
        let follow = if flags & MARK_DONT_FOLLOW == 0 {
            Follow::Yes
        } else {
            Follow::No
        };
        let node = match path {
            Some(path) => self.resolve_at(dirfd, path.as_bytes(), follow)?,
            None => self.dirfd_node(dirfd, Require::Any)?,
        };
        let walker = self.walker();
        if flags & MARK_ONLYDIR != 0 && !walker.attr(node).is_dir() {
            return Err(Errno::ENOTDIR);
        }
        if !walker.permits(node, MAY_READ) {
            return Err(Errno::EACCES);
        }
        // A file with no handle: `/proc` and `/sys` have no filesystem id (`ENODEV`).
        let Vnode::Inode(id) = node else {
            return Err(Errno::ENODEV);
        };
        let target = if kind == MARK_FILESYSTEM {
            Target::Filesystem(self.vfs.owner(id.mount))
        } else {
            Target::Inode(self.vfs.canon(id))
        };
        let marks = &mut self.vfs.watches.fan;
        if command == MARK_ADD {
            let survives = flags & MARK_IGNORED_SURV_MODIFY != 0;
            marks.add(target, &group, mask, ignore, survives);
        } else {
            marks.remove(target, &group, mask, ignore)?;
        }
        Ok(0)
    }

    /// `read` and `readv` of a fanotify group: whole events per buffer; an empty queue waits
    /// unless the file is non-blocking.
    pub(super) fn fanotify_read(
        &mut self,
        fd: Fd,
        file: &Rc<OpenFile>,
        group: &Rc<RefCell<Fanotify>>,
        bufs: &mut [&mut [u8]],
    ) -> CallResult {
        if bufs.is_empty() {
            return Ok(0);
        }
        let mut queue = group.borrow_mut();
        if queue.is_empty() {
            if file.flags.get().has(open::O_NONBLOCK) {
                return Err(Errno::EAGAIN.into());
            }
            let key = WaitKey::Readable(queue.queues.id);
            drop(queue);
            self.pin(fd, file);
            return Err(Stop::Block(vec![key]));
        }
        let reader = self.pid.as_u32();
        let viewer = Rc::clone(&self.proc().pid_ns);
        let mut total = 0;
        for buf in bufs.iter_mut() {
            if queue.is_empty() {
                break;
            }
            match queue.read(buf, reader, |pid| viewer.number(pid)) {
                Ok(n) => total += n,
                Err(errno) if total == 0 => return Err(errno.into()),
                Err(_) => break,
            }
        }
        Ok(count(total))
    }
}
