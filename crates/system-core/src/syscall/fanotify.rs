//! `fanotify_init`, `fanotify_mark`, and reading fanotify events.
//!
//! The checks and their order are those of Linux `fanotify_init` and `do_fanotify_mark`.

use std::cell::RefCell;
use std::rc::Rc;

use super::{CallResult, Cx, Opens, Require, Stop, SysResult, count};
use crate::abi::{Cloexec, DirFd, Errno, Fd, OpenFlags, PathArg, open};
use crate::file::fanotify::{
    self, ACCESS_PERM, Event, Fanotify, Handed, NO_FD, ONDIR, OPEN_EXEC, OPEN_EXEC_PERM, OPEN_PERM,
    PERMS, REPORT_DIR_FID, REPORT_FID, REPORT_NAME, REPORT_PIDFD, REPORT_TID,
};
use crate::file::{FileKind, OpenFile};
use crate::task::caps::cap;
use crate::task::settings::Setting;
use crate::task::userns::Charge;
use crate::vfs::fanwatch::{ON_CHILD, Permit, Scope, Target};
use crate::vfs::{Follow, MAY_READ, Vnode};
use crate::wait::WaitKey;

/// `fanotify_init` flags.
const CLOEXEC: u32 = 0x1;
const NONBLOCK: u32 = 0x2;
const CLASS_CONTENT: u32 = 0x4;
const CLASS_PRE_CONTENT: u32 = 0x8;
const CLASSES: u32 = CLASS_CONTENT | CLASS_PRE_CONTENT;
const UNLIMITED_QUEUE: u32 = 0x10;
const UNLIMITED_MARKS: u32 = 0x20;
/// The flags of a group this kernel makes; `FAN_ENABLE_AUDIT` and `FAN_REPORT_TARGET_FID` are
/// not among them.
const INIT_FLAGS: u32 = CLOEXEC
    | NONBLOCK
    | CLASSES
    | UNLIMITED_QUEUE
    | UNLIMITED_MARKS
    | REPORT_TID
    | REPORT_PIDFD
    | REPORT_FID
    | REPORT_DIR_FID
    | REPORT_NAME;
/// `FANOTIFY_ADMIN_INIT_FLAGS`: what only one with `CAP_SYS_ADMIN` asks for.
const ADMIN_FLAGS: u32 =
    CLASSES | 0x40 | REPORT_PIDFD | UNLIMITED_QUEUE | UNLIMITED_MARKS | REPORT_TID;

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

/// The events a mark asks for: `FAN_ACCESS` to `FAN_MOVE_SELF`, `FAN_OPEN_EXEC`, and those
/// that ask for permission.
const EVENTS: u32 = 0xfff | OPEN_EXEC | PERMS;
/// Those of an open file, which a descriptor can be given of: `FAN_ACCESS`, `FAN_MODIFY`, the
/// two of closing, `FAN_OPEN`, and as above.
const FD_EVENTS: u32 = 0x1 | 0x2 | 0x8 | 0x10 | 0x20 | OPEN_EXEC | PERMS;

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
        // Who did it is told as a process or as a thread.
        if flags & REPORT_PIDFD != 0 && flags & REPORT_TID != 0 {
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
        let class = flags & CLASSES;
        if class == CLASSES || (fid_mode && class != 0) {
            return Err(Errno::EINVAL);
        }
        if reports & REPORT_NAME != 0 && reports & REPORT_DIR_FID == 0 {
            return Err(Errno::EINVAL);
        }
        let charge = Charge::of(&self.cred());
        let held = self.vfs.watches.fan.groups();
        if !charge.has_room(Setting::FanotifyGroups, &self.tasks.settings, &held) {
            return Err(Errno::EMFILE);
        }
        let id = self.new_file_id();
        let most = self.size_of(Setting::FanotifyEvents);
        let mut group = Fanotify::new(
            id,
            flags & (reports | REPORT_TID | REPORT_PIDFD),
            !admin,
            (flags & UNLIMITED_QUEUE == 0).then_some(most),
        );
        group.opens = event_f_flags;
        group.made = flags & !(CLOEXEC | NONBLOCK);
        group.class = class;
        group.counts_marks = flags & UNLIMITED_MARKS == 0;
        let group = Rc::new(RefCell::new(group));
        self.vfs.watches.fan.add_group(charge, &group);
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
            FileKind::Fanotify(group),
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
        let (class, handles) = {
            let group = group.borrow();
            (group.class, group.names_handles())
        };
        if mask & PERMS != 0 && class == 0 {
            return Err(Errno::EINVAL);
        }
        // What is done to a name and not to an open file has no descriptor to give, nor a mount
        // it came by.
        if mask & !(FD_EVENTS | ONDIR | ON_CHILD) != 0 && (!handles || kind == MARK_MOUNT) {
            return Err(Errno::EINVAL);
        }
        if command == MARK_FLUSH {
            let scope = match kind {
                MARK_MOUNT => Scope::Mounts,
                MARK_FILESYSTEM => Scope::Filesystems,
                _ => Scope::Nodes,
            };
            self.vfs.watches.fan.flush(&group, scope);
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
        let directory = walker.attr(node).is_dir();
        if node.inode().is_none() && command == MARK_ADD {
            // The kernel would wait for an answer about a file it makes up as it is read.
            if mask & PERMS != 0 {
                return Err(Errno::EINVAL);
            }
            // The mount of the pipes and the sockets is the kernel's own.
            if kind != 0 && matches!(node, Vnode::Anon(_)) {
                return Err(Errno::EINVAL);
            }
            // A file with no handle: `/proc` and `/sys` have no filesystem id.
            if handles {
                return Err(Errno::ENODEV);
            }
        }
        let mount = self.vfs.mount_of(node);
        let (target, mask) = match kind {
            MARK_FILESYSTEM => (Target::Filesystem(self.vfs.owner(mount)), mask),
            MARK_MOUNT => (Target::Mount(mount), mask & !ON_CHILD),
            _ if directory => (Target::Node(self.vfs.canon_node(node)), mask),
            _ => (Target::Node(self.vfs.canon_node(node)), mask & !ON_CHILD),
        };
        let marks = &mut self.vfs.watches.fan;
        if command == MARK_ADD {
            let survives = flags & MARK_IGNORED_SURV_MODIFY != 0;
            // A mark there is can be changed when there is no room for another.
            if !marks.has_room(target, &group, &self.tasks.settings) {
                return Err(Errno::ENOSPC);
            }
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
        if group.borrow().poll() == 0 {
            if file.flags.get().has(open::O_NONBLOCK) {
                return Err(Errno::EAGAIN.into());
            }
            let key = WaitKey::Readable(group.borrow().queues.id);
            self.pin(fd, file);
            return Err(Stop::Block(vec![key]));
        }
        let mut total = 0;
        for buf in bufs.iter_mut() {
            let mut used = 0;
            loop {
                let mut dropped = Vec::new();
                let taken = group.borrow_mut().take(buf.len() - used, &mut dropped);
                for node in dropped {
                    self.vfs.release(node);
                }
                let (event, len) = match taken {
                    Ok(Some(taken)) => taken,
                    Ok(None) => break,
                    Err(errno) if total == 0 => return Err(errno.into()),
                    Err(_) => break,
                };
                let record = &mut buf[used..used + len];
                match self.hand_event(group, event, record) {
                    Ok(()) => {}
                    Err(errno) if total == 0 => return Err(errno.into()),
                    Err(_) => return Ok(count(total)),
                }
                used += len;
                total += len;
            }
        }
        Ok(count(total))
    }

    /// Writes an event to `record` as the caller reads it, with its file opened for the caller.
    /// What is asked about a file that cannot be opened is denied.
    fn hand_event(
        &mut self,
        group: &Rc<RefCell<Fanotify>>,
        event: Event,
        record: &mut [u8],
    ) -> Result<(), Errno> {
        /// `FAN_EPIDFD`: there is a process, and no descriptor of it.
        const NO_PIDFD: i32 = -2;
        let (opens, report) = {
            let group = group.borrow();
            (group.opens, group.report)
        };
        let node = event.file;
        let mut handed = Handed {
            file: NO_FD,
            pidfd: NO_FD,
        };
        if let Some(node) = node {
            self.opens = Opens::ForEvent;
            let opened = self.open_node(node, OpenFlags::from_bits(opens), true);
            self.opens = Opens::Plainly;
            match opened {
                Ok(fd) => handed.file = i32::try_from(fd).expect("a descriptor"),
                Err(errno) => {
                    fanotify::deny(&event, self.woken);
                    self.vfs.release(node);
                    return Err(errno);
                }
            }
        }
        let viewer = Rc::clone(&self.proc().pid_ns);
        // Of a process the reader does not see there is no descriptor for it either.
        if report & REPORT_PIDFD != 0 && viewer.number(event.pid) != 0 {
            handed.pidfd = match self.pidfd_open(event.pid.cast_signed(), 0) {
                Ok(fd) => i32::try_from(fd).expect("a descriptor"),
                Err(Errno::ESRCH) => NO_FD,
                Err(_) => NO_PIDFD,
            };
        }
        let reader = self.pid.as_u32();
        let seen = |pid| viewer.number(pid);
        group.borrow_mut().hand(event, handed, reader, seen, record);
        if let Some(node) = node {
            self.vfs.release(node);
        }
        Ok(())
    }

    /// `write` to a fanotify group: the answer to what it was asked.
    pub(super) fn fanotify_write(
        &mut self,
        group: &Rc<RefCell<Fanotify>>,
        bufs: &[&[u8]],
    ) -> SysResult {
        let bytes = bufs.concat();
        group.borrow_mut().answer(&bytes, self.woken)?;
        Ok(count(bytes.len()))
    }

    /// Asks whether `node` may be opened, for what [`Cx::opens`] says. `EINTR` with
    /// [`Cx::open_wait`] set when the answer has to be waited for, and `EPERM` when it is no.
    pub(super) fn permit_open(&mut self, node: Vnode) -> Result<(), Errno> {
        if self.opens == Opens::ForEvent {
            return Ok(());
        }
        self.permit(node, OPEN_PERM)?;
        if self.opens == Opens::ToRead {
            self.permit(node, ACCESS_PERM)?;
        }
        Ok(())
    }

    /// Asks whether the program `node` may be opened to be run, as [`Cx::permit_open`] does.
    pub(super) fn permit_run(&mut self, node: Vnode) -> Result<(), Errno> {
        self.permit(node, OPEN_EXEC_PERM)?;
        self.permit(node, OPEN_PERM)
    }

    fn permit(&mut self, node: Vnode, perm: u32) -> Result<(), Errno> {
        // A call that waited goes on by its answer, whatever became of the marks.
        if !self.vfs.watches.fan.asks() && !self.state.awaits_permit() {
            return Ok(());
        }
        let next = &mut *self.next_id;
        let new_id = || {
            let id = crate::wait::FileId(*next);
            *next += 1;
            id
        };
        let permits = self.state.permits.get_or_insert_default();
        match (self.vfs).permit(node, perm, permits, new_id) {
            Permit::Allowed => Ok(()),
            Permit::Denied => Err(Errno::EPERM),
            Permit::Waits(id) => {
                self.open_wait = Some(vec![WaitKey::Answer(id)]);
                Err(Errno::EINTR)
            }
        }
    }

    /// Asks whether the file of `fd` may be read, when that is a file or a directory the call
    /// could read.
    pub(super) fn permit_read(&mut self, fd: Fd) -> Result<(), Stop> {
        let Ok(file) = self.file(fd) else {
            return Ok(());
        };
        if file.quiet || !file.access().readable() {
            return Ok(());
        }
        let asked = self.permit(file.kind.vnode(), ACCESS_PERM);
        if self.state.awaits_permit() {
            self.pin(fd, &file);
        }
        self.or_asked(asked.map(|()| 0).map_err(Stop::Fail))
            .map(|_| ())
    }

    /// `done`, or the wait for the answer of a fanotify group when that is what ended the call.
    pub(super) fn or_asked(&mut self, done: CallResult) -> CallResult {
        match self.open_wait.take() {
            Some(keys) if self.state.awaits_permit() => Err(Stop::Block(keys)),
            _ => done,
        }
    }
}
