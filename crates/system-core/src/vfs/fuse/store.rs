//! What the kernel does with the files of a server: each operation, as it is asked for and as
//! its answer is taken.

use std::cell::RefCell;
use std::rc::Rc;

use system_storage::{
    Attr, DirEntry, Error, FileKind, FileStore, Ino, NewInode, NodeKind, RenameMode, Seek, SetAttr,
    Timespec as Stored, Usage,
};

use super::call::{Answer, Hub, Kept};
use super::conn::{AHEAD, After, Conn, Dentry, Handle, Node, Size};
use super::list;
use super::proto::{self, Body, Shown, fattr, fopen, init, op};
use crate::abi::{Errno, mode, open};
use crate::vfs::DirEntry as Record;
use crate::vfs::FileType;

/// The files of one server.
#[derive(Debug, Clone)]
pub(crate) struct Fuse {
    pub(super) hub: Rc<Hub>,
    pub(crate) conn: Rc<RefCell<Conn>>,
}

/// A file that was opened, with the number of it when it was made for that.
pub(crate) type Opened = (Ino, Rc<Handle>);

/// What `STATFS` answers.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Statfs {
    pub(crate) blocks: u64,
    pub(crate) bfree: u64,
    pub(crate) bavail: u64,
    pub(crate) files: u64,
    pub(crate) ffree: u64,
    pub(crate) bsize: u32,
    pub(crate) namelen: u32,
    pub(crate) frsize: u32,
}

const PAGE: u64 = proto::PAGE as u64;

fn server(errno: Errno) -> Error {
    Error::Server(errno.as_raw())
}

fn small(size: usize) -> u32 {
    u32::try_from(size).expect("requests are small")
}

impl Fuse {
    fn id(&self) -> u64 {
        self.conn.borrow().id
    }

    fn ask(
        &self,
        op: u32,
        ino: Ino,
        body: &[u8],
        size: Size,
        after: After,
    ) -> Result<Answer, Errno> {
        let mut conn = self.conn.borrow_mut();
        self.hub
            .ask(&mut conn, (op, ino.0), body, size, after, None)
    }

    /// Asks for something that is only done or not.
    fn tell(&self, op: u32, ino: Ino, body: &[u8]) -> Result<Answer, Errno> {
        self.ask(op, ino, body, Size::Exactly(0), After::Nothing)
    }

    /// Asks for the file an open file is of, which stays open until the answer is there.
    fn ask_of(
        &self,
        op: u32,
        handle: &Rc<Handle>,
        body: &[u8],
        size: Size,
    ) -> Result<Answer, Errno> {
        let mut conn = self.conn.borrow_mut();
        let of = (op, handle.node);
        self.hub
            .ask(&mut conn, of, body, size, After::Nothing, Some(handle))
    }

    fn has(&self, flag: u32) -> bool {
        self.conn.borrow().flags & flag != 0
    }

    fn with<T>(&self, ino: Ino, take: impl FnOnce(&Node) -> T) -> Option<T> {
        self.conn.borrow().nodes.get(&ino).map(take)
    }

    /// The number `stat` shows, and the blocks.
    pub(crate) fn shown(&self, ino: Ino) -> Option<(u64, u64, u32)> {
        self.with(ino, |node| {
            let shown = &node.shown;
            (shown.ino, shown.blocks, shown.blksize)
        })
    }

    /// Whether `cred`, in `users`, may see that there is anything at all.
    pub(crate) fn admits(&self, cred: &crate::task::Cred) -> bool {
        let conn = self.conn.borrow();
        let options = &conn.options;
        if options.allow_other {
            return conn.users.holds(&cred.user_ns);
        }
        // Whom the process acts as counts, and not whom it uses files as.
        let (uid, gid) = cred.acting.unwrap_or((cred.uid, cred.gid));
        [uid, cred.ruid, cred.suid]
            .iter()
            .all(|id| *id == options.uid)
            && [gid, cred.rgid, cred.sgid]
                .iter()
                .all(|id| *id == options.gid)
    }

    /// Whether the mode of a file says who may use it.
    pub(crate) fn heeds_modes(&self) -> bool {
        self.conn.borrow().options.default_permissions
    }

    /// Notes what the server said of a file.
    fn told(&self, ino: Ino, shown: &Shown, known_for: i128, version: u64) -> Result<(), Errno> {
        let now = self.hub.now();
        let mut conn = self.conn.borrow_mut();
        let auto = conn.flags & init::AUTO_INVAL_DATA != 0;
        let node = conn.nodes.get_mut(&ino).ok_or(Errno::ESTALE)?;
        if node.shown.attr.kind != shown.attr.kind {
            return Err(Errno::EIO);
        }
        // It was changed since the server was asked: that may not be in the answer.
        if node.version != version {
            return Ok(());
        }
        let (old, new) = (&node.shown.attr, &shown.attr);
        if old.size != new.size || (auto && old.mtime != new.mtime) {
            node.window = None;
        }
        node.shown = *shown;
        node.until = now + known_for;
        Ok(())
    }

    /// Takes an answer that is a `struct fuse_attr_out`.
    fn take_attr(&self, ino: Ino, answer: &Answer) -> Result<(), Errno> {
        self.hub.once(answer, || {
            let users = self.conn.borrow().users.clone();
            let shown = proto::attr(&answer.bytes[16..], &users)?;
            let known_for =
                proto::span(proto::long(&answer.bytes, 0), proto::int(&answer.bytes, 8));
            self.told(ino, &shown, known_for, answer.version)?;
            Ok(Kept::Nothing)
        })?;
        self.hub.told(self.id(), ino);
        Ok(())
    }

    /// Has what is known of a file be what it is: the server is asked when it said that it was
    /// known for no longer, or with `now` whatever it said.
    pub(crate) fn refresh(&self, ino: Ino, now: bool) -> Result<(), Errno> {
        let known = self.hub.is_fresh(self.id(), ino)
            || (!now
                && self
                    .with(ino, |node| node.until > self.hub.now())
                    .ok_or(Errno::ESTALE)?);
        if known {
            return self.hub.settled();
        }
        let body = Body::new().int(0).int(0).long(0);
        let size = Size::Exactly(proto::ATTR_OUT);
        let answer = self.ask(op::GETATTR, ino, &body.0, size, After::Nothing)?;
        self.take_attr(ino, &answer)
    }

    /// What is known of a name without asking.
    fn cached(&self, dir: Ino, name: &[u8]) -> Option<Option<Ino>> {
        let now = self.hub.now();
        let conn = self.conn.borrow();
        let entry = conn.nodes.get(&dir)?.entries.get(name)?;
        (entry.until > now).then_some(entry.node)
    }

    fn look_up(&self, dir: Ino, name: &[u8]) -> Result<Ino, Errno> {
        let key = (self.id(), dir, name.to_vec());
        if let Some(seen) = self.hub.seen(&key) {
            return seen.ok_or(Errno::ENOENT);
        }
        let found = if let Some(cached) = self.cached(dir, name) {
            self.hub.settled()?;
            cached
        } else {
            let body = Body::new().name(name);
            let size = Size::Exactly(proto::ENTRY);
            match self.ask(op::LOOKUP, dir, &body.0, size, After::Forget) {
                Ok(answer) => match self.take_entry(dir, name, &answer)? {
                    Kept::Node(ino) => Some(ino),
                    _ => None,
                },
                Err(Errno::ENOENT) => {
                    let mut conn = self.conn.borrow_mut();
                    conn.absent(dir, name, 0, self.hub.now());
                    None
                }
                Err(errno) => return Err(errno),
            }
        };
        let mut conn = self.conn.borrow_mut();
        self.hub.saw(&mut conn, key, found);
        found.ok_or(Errno::ENOENT)
    }

    /// Takes an answer that begins with a `struct fuse_entry_out`.
    fn take_entry(&self, dir: Ino, name: &[u8], answer: &Answer) -> Result<Kept, Errno> {
        let kept = self.hub.once(answer, || {
            let now = self.hub.now();
            let mut conn = self.conn.borrow_mut();
            let users = conn.users.clone();
            match proto::entry(&answer.bytes, &users)? {
                Ok(entry) => conn.name(dir, name, &entry, now).map(Kept::Node),
                Err(absent_for) => {
                    conn.absent(dir, name, now + absent_for, now);
                    Ok(Kept::Nothing)
                }
            }
        })?;
        if let Kept::Node(ino) = kept {
            self.hub.told(self.id(), ino);
        }
        Ok(kept)
    }

    /// Notes what an operation made, which is a new name of `dir`.
    fn take_made(
        &self,
        dir: Ino,
        name: &[u8],
        answer: &Answer,
        kind: FileKind,
    ) -> Result<Ino, Errno> {
        // It is not what was there before, which may be known to be there still.
        let Kept::Node(ino) = self.take_entry(dir, name, answer)? else {
            return Err(Errno::EIO);
        };
        if self.with(ino, |node| node.shown.attr.kind) != Some(kind) {
            return Err(Errno::EIO);
        }
        self.made(dir, name, ino);
        Ok(ino)
    }

    fn made(&self, dir: Ino, name: &[u8], ino: Ino) {
        let mut conn = self.conn.borrow_mut();
        if let Some(dir) = conn.nodes.get_mut(&dir) {
            dir.expire();
        }
        self.hub.pin(&mut conn, ino);
        self.hub.changed((conn.id, dir, name.to_vec()), Some(ino));
    }

    fn umask(&self) -> u32 {
        self.hub.who().map_or(0, |who| who.umask)
    }

    /// The mode a server is told for a new file that is to have `perm`.
    fn told_mode(&self, perm: u32) -> u32 {
        let whole = self.hub.mode().filter(|_| self.has(init::DONT_MASK));
        whole.map_or(perm, |mode| mode & 0o7777)
    }

    fn make(&self, dir: Ino, name: &[u8], node: &NewInode) -> Result<Ino, Errno> {
        let (size, kind) = (Size::Exactly(proto::ENTRY), node.kind.file_kind());
        let perm = self.told_mode(node.perm);
        let (op, body) = match &node.kind {
            NodeKind::Directory => (
                op::MKDIR,
                Body::new().int(perm).int(self.umask()).name(name),
            ),
            NodeKind::Symlink(target) => (op::SYMLINK, Body::new().name(name).name(target)),
            other => {
                let (rdev, bits) = match other {
                    NodeKind::CharDev(rdev) => (*rdev, mode::S_IFCHR),
                    NodeKind::BlockDev(rdev) => (*rdev, mode::S_IFBLK),
                    NodeKind::Fifo => (0, mode::S_IFIFO),
                    NodeKind::Socket => (0, mode::S_IFSOCK),
                    _ => (0, mode::S_IFREG),
                };
                let rdev = u32::try_from(rdev).unwrap_or(0);
                let body = Body::new().int(bits | perm).int(rdev);
                (op::MKNOD, body.int(self.umask()).int(0).name(name))
            }
        };
        let answer = self
            .ask(op, dir, &body.0, size, After::Forget)
            .map_err(|errno| match (op, errno) {
                (op::SYMLINK, Errno::ENOSYS) => Errno::EPERM,
                (_, errno) => errno,
            })?;
        self.take_made(dir, name, &answer, kind)
    }

    fn handle_of(&self, answer: &[u8], node: Ino, flags: u32, dir: bool) -> Rc<Handle> {
        let handle = Rc::new(Handle {
            hub: Rc::clone(&self.hub),
            conn: self.id(),
            node: node.0,
            fh: proto::long(answer, 0),
            flags,
            opened: proto::int(answer, 8),
            dir,
            bare: false,
        });
        self.note(node, &handle);
        handle
    }

    fn note(&self, ino: Ino, handle: &Rc<Handle>) {
        let mut conn = self.conn.borrow_mut();
        let Some(node) = conn.nodes.get_mut(&ino) else {
            return;
        };
        node.handles.retain(|handle| handle.strong_count() > 0);
        node.handles.push(Rc::downgrade(handle));
        if !handle.has(fopen::KEEP_CACHE) {
            node.window = None;
        }
        if handle.flags & open::O_TRUNC != 0 {
            node.shown.attr.size = 0;
            node.window = None;
            node.expire();
        }
    }

    /// The flags of `open` a server is told.
    fn told_flags(&self, flags: u32) -> u32 {
        let flags = flags & !(open::O_CREAT | open::O_EXCL | open::O_NOCTTY | open::O_CLOEXEC);
        if self.cuts_on_open() {
            flags
        } else {
            flags & !open::O_TRUNC
        }
    }

    /// Whether the server cuts a file itself when it is opened with `O_TRUNC`.
    pub(crate) fn cuts_on_open(&self) -> bool {
        self.has(init::ATOMIC_O_TRUNC)
    }

    /// Opens a file or a directory.
    pub(crate) fn open(&self, ino: Ino, flags: u32, dir: bool) -> Result<Rc<Handle>, Errno> {
        let flags = self.told_flags(flags);
        let (op, optional) = if dir {
            (op::OPENDIR, init::NO_OPENDIR_SUPPORT)
        } else {
            (op::OPEN, init::NO_OPEN_SUPPORT)
        };
        let body = Body::new().int(flags).int(0);
        let size = Size::Exactly(proto::OPEN_OUT);
        match self.ask(op, ino, &body.0, size, After::Close(dir, flags)) {
            Ok(answer) => {
                let kept = self.hub.once(&answer, || {
                    Ok(Kept::Handle(self.handle_of(&answer.bytes, ino, flags, dir)))
                })?;
                match kept {
                    Kept::Handle(handle) => Ok(handle),
                    _ => Err(Errno::EIO),
                }
            }
            Err(Errno::ENOSYS) if self.has(optional) => {
                let same =
                    |handle: &Handle| handle.bare && handle.node == ino.0 && handle.flags == flags;
                if let Some(handle) = self.hub.own(same) {
                    return Ok(handle);
                }
                let handle = Rc::new(Handle {
                    hub: Rc::clone(&self.hub),
                    conn: self.id(),
                    node: ino.0,
                    fh: 0,
                    flags,
                    opened: fopen::KEEP_CACHE,
                    dir,
                    bare: true,
                });
                self.note(ino, &handle);
                self.hub.keep(&handle);
                Ok(handle)
            }
            Err(errno) => Err(errno),
        }
    }

    /// Makes a file and opens it. `None` is a server that can only do one after the other.
    pub(crate) fn create_open(
        &self,
        dir: Ino,
        name: &[u8],
        flags: u32,
        perm: u32,
    ) -> Result<Option<Opened>, Errno> {
        let told = flags & !(open::O_NOCTTY | open::O_CLOEXEC);
        let body = Body::new()
            .int(told)
            .int(mode::S_IFREG | self.told_mode(perm))
            .int(self.umask())
            .int(0)
            .name(name);
        let size = Size::Exactly(proto::ENTRY + proto::OPEN_OUT);
        let after = After::ForgetAndClose(told);
        let answer = match self.ask(op::CREATE, dir, &body.0, size, after) {
            Err(Errno::ENOSYS) => return Ok(None),
            answer => answer?,
        };
        let kept = self.hub.once(&answer, || {
            let now = self.hub.now();
            let (entry, opened) = answer.bytes.split_at(proto::ENTRY);
            let users = self.conn.borrow().users.clone();
            let entry = proto::entry(entry, &users)?.map_err(|_| Errno::EIO)?;
            // It is open whatever becomes of the rest.
            let handle = self.handle_of(opened, Ino(entry.node), told, false);
            if entry.shown.attr.kind != FileKind::Regular {
                self.conn.borrow_mut().forget(entry.node, 1);
                return Err(Errno::EIO);
            }
            let ino = self.conn.borrow_mut().name(dir, name, &entry, now)?;
            self.note(ino, &handle);
            Ok(Kept::Made(ino, handle))
        })?;
        let Kept::Made(ino, handle) = kept else {
            return Err(Errno::EIO);
        };
        self.hub.told(self.id(), ino);
        self.made(dir, name, ino);
        Ok(Some((ino, handle)))
    }

    /// An open file of `ino` to read or write by: the one the call is about, another that is
    /// open, or one that is opened for the call.
    fn by(&self, ino: Ino, write: bool) -> Result<Rc<Handle>, Errno> {
        let id = self.id();
        let fits = |handle: &Handle| {
            let can = if write {
                handle.writes()
            } else {
                handle.reads()
            };
            handle.conn == id && handle.node == ino.0 && can && !handle.dir
        };
        if let Some(handle) = self.hub.handle().filter(|handle| fits(handle)) {
            return Ok(handle);
        }
        if let Some(handle) = self.hub.own(fits) {
            return Ok(handle);
        }
        let open = self.with(ino, |node| {
            let mut handles = node.handles.iter().filter_map(std::rc::Weak::upgrade);
            handles.find(|handle| fits(handle))
        });
        let handle = match open.flatten() {
            Some(handle) => handle,
            None => {
                let flags = if write {
                    open::O_WRONLY
                } else {
                    open::O_RDONLY
                };
                self.open(ino, flags, false)?
            }
        };
        self.hub.keep(&handle);
        Ok(handle)
    }

    fn read_body(handle: &Handle, off: u64, size: usize) -> Vec<u8> {
        let body = Body::new().long(handle.fh).long(off).int(small(size));
        body.int(0).long(0).int(handle.flags).int(0).0
    }

    /// Reads a file.
    pub(crate) fn read_at(&self, ino: Ino, off: u64, buf: &mut [u8]) -> Result<usize, Errno> {
        if buf.is_empty() {
            return Ok(0);
        }
        let handle = self.by(ino, false)?;
        if handle.has(fopen::DIRECT_IO) || handle.flags & open::O_DIRECT != 0 {
            return self.read_through(&handle, off, buf);
        }
        let end = off.saturating_add(buf.len() as u64);
        let size = |fuse: &Self| fuse.with(ino, |node| node.shown.attr.size);
        if self.has(init::AUTO_INVAL_DATA) || end > size(self).ok_or(Errno::ESTALE)? {
            self.refresh(ino, false)?;
        }
        let size = size(self).ok_or(Errno::ESTALE)?;
        let end = end.min(size);
        if off >= end {
            return Ok(0);
        }
        let window = self.with(ino, |node| node.window.clone()).flatten();
        if let Some((start, bytes)) = &window
            && *start <= off
            && end <= start + bytes.len() as u64
        {
            let at = usize::try_from(off - start).expect("inside the window");
            let count = usize::try_from(end - off).expect("as the buffer");
            buf[..count].copy_from_slice(&bytes[at..at + count]);
            return Ok(count);
        }
        let start = off / PAGE * PAGE;
        let goes_on = off == 0
            || window.is_some_and(|(start, bytes)| {
                let read = start + bytes.len() as u64;
                off <= read && start < off
            });
        let ahead = if goes_on { AHEAD as u64 } else { 0 };
        let stop = end
            .next_multiple_of(PAGE)
            .max(start + ahead)
            .min(size.next_multiple_of(PAGE));
        let most = self.conn.borrow().max_read();
        let length = usize::try_from(stop - start).expect("as the buffer and a window");
        let mut read: Vec<u8> = Vec::with_capacity(length);
        let mut answers = Vec::new();
        self.hub.settled()?;
        for at in (0..length).step_by(most) {
            let count = most.min(length - at);
            let body = Self::read_body(&handle, start + at as u64, count);
            let (size, of) = (Size::UpTo(count), (op::READ, handle.node));
            let mut conn = self.conn.borrow_mut();
            let hub = &self.hub;
            answers.push((
                count,
                hub.ask_more(&mut conn, of, &body, size, After::Nothing, Some(&handle)),
            ));
        }
        self.hub.settled()?;
        for (count, answer) in answers {
            match answer {
                Ok(answer) => {
                    read.extend_from_slice(&answer.bytes);
                    if answer.bytes.len() < count {
                        break;
                    }
                }
                // What was read before counts, if it is of what was wanted.
                Err(_) if start + read.len() as u64 > off => break,
                Err(errno) => return Err(errno),
            }
        }
        let at = usize::try_from(off - start).expect("less than a page");
        let count = read.len().saturating_sub(at);
        let count = count.min(usize::try_from(end - off).expect("as the buffer"));
        if count > 0 {
            buf[..count].copy_from_slice(&read[at..at + count]);
        }
        if read.len() <= AHEAD
            && let Some(node) = self.conn.borrow_mut().nodes.get_mut(&ino)
        {
            node.window = Some((start, read.into()));
        }
        Ok(count)
    }

    /// Reads what the server has now, as much at a time as it takes.
    fn read_through(&self, handle: &Rc<Handle>, off: u64, buf: &mut [u8]) -> Result<usize, Errno> {
        let most = self.conn.borrow().max_read();
        let mut done = 0;
        for chunk in buf.chunks_mut(most) {
            let body = Self::read_body(handle, off.saturating_add(done as u64), chunk.len());
            let size = Size::UpTo(chunk.len());
            match self.ask_of(op::READ, handle, &body, size) {
                Ok(answer) => {
                    chunk[..answer.bytes.len()].copy_from_slice(&answer.bytes);
                    done += answer.bytes.len();
                    if answer.bytes.len() < chunk.len() {
                        break;
                    }
                }
                Err(Errno::EAGAIN) if self.hub.is_waiting() => return Err(Errno::EAGAIN),
                Err(_) if done > 0 => break,
                Err(errno) => return Err(errno),
            }
        }
        Ok(done)
    }

    /// Writes to a file and returns how much the server took; `mapped` is what a program left
    /// in its memory.
    pub(crate) fn write_at(
        &self,
        ino: Ino,
        off: u64,
        data: &[u8],
        mapped: bool,
    ) -> Result<usize, Errno> {
        /// `FUSE_WRITE_CACHE`.
        const CACHED: u32 = 1;
        if data.is_empty() {
            return Ok(0);
        }
        let handle = self.by(ino, true)?;
        let most = self.conn.borrow().max_write;
        let mut done = 0;
        for chunk in data.chunks(most) {
            let at = off.saturating_add(done as u64);
            let body = Body::new()
                .long(handle.fh)
                .long(at)
                .int(small(chunk.len()))
                .int(if mapped { CACHED } else { 0 })
                .long(0)
                .int(handle.flags)
                .int(0)
                .bytes(chunk);
            let answer = match self.ask_of(op::WRITE, &handle, &body.0, Size::Exactly(8)) {
                Ok(answer) => answer,
                Err(Errno::EAGAIN) if self.hub.is_waiting() => return Err(Errno::EAGAIN),
                Err(_) if done > 0 => break,
                Err(errno) => return Err(errno),
            };
            let count = proto::int(&answer.bytes, 0) as usize;
            if count > chunk.len() {
                return if done > 0 { Ok(done) } else { Err(Errno::EIO) };
            }
            self.hub.once(&answer, || {
                let mut conn = self.conn.borrow_mut();
                if let Some(node) = conn.nodes.get_mut(&ino) {
                    let size = &mut node.shown.attr.size;
                    *size = (*size).max(at.saturating_add(count as u64));
                    node.window = None;
                    node.expire();
                }
                Ok(Kept::Nothing)
            })?;
            done += count;
            if count < chunk.len() {
                break;
            }
        }
        Ok(done)
    }

    /// Changes attributes; `size` cuts the file or makes it longer.
    pub(crate) fn change(
        &self,
        ino: Ino,
        set: SetAttr,
        size: Option<u64>,
        now: Stored,
    ) -> Result<(), Errno> {
        let users = self.conn.borrow().users.clone();
        let began = self.hub.began();
        let mut valid = 0;
        let mut note = |flag: u32, given: bool| {
            if given {
                valid |= flag;
            }
        };
        note(fattr::MODE, set.perm.is_some());
        note(fattr::UID, set.uid.is_some());
        note(fattr::GID, set.gid.is_some());
        note(fattr::SIZE, size.is_some());
        note(fattr::ATIME, set.atime.is_some());
        note(fattr::MTIME, set.mtime.is_some());
        // What is to be the time it is now is the server's to say.
        note(fattr::ATIME_NOW, set.atime == Some(now));
        note(fattr::MTIME_NOW, set.mtime == Some(now));
        let time = |given: Option<Stored>| match given {
            Some(time) if time == now => began,
            Some(time) => time,
            None => Stored::default(),
        };
        let (atime, mtime) = (time(set.atime), time(set.mtime));
        // Of a file that is open for writing the server is told which.
        let id = self.id();
        let handle = self
            .hub
            .handle()
            .filter(|handle| size.is_some() && handle.conn == id && handle.node == ino.0);
        note(fattr::FH, handle.as_ref().is_some_and(|by| by.writes()));
        let bits = self
            .with(ino, |node| FileType::stored(node.shown.attr.kind).mode())
            .ok_or(Errno::ESTALE)?;
        let kind = crate::task::userns::IdKind::User;
        let uid = match set.uid {
            Some(uid) => users.show(kind, uid).ok_or(Errno::EOVERFLOW)?,
            None => 0,
        };
        let kind = crate::task::userns::IdKind::Group;
        let gid = match set.gid {
            Some(gid) => users.show(kind, gid).ok_or(Errno::EOVERFLOW)?,
            None => 0,
        };
        let body = Body::new()
            .int(valid)
            .int(0)
            .long(handle.map_or(0, |handle| handle.fh))
            .long(size.unwrap_or(0))
            .long(0)
            .long(atime.sec.cast_unsigned())
            .long(mtime.sec.cast_unsigned())
            .long(0)
            .int(atime.nsec)
            .int(mtime.nsec)
            .int(0)
            .int(set.perm.map_or(0, |perm| bits | perm))
            .int(0)
            .int(uid)
            .int(gid)
            .int(0);
        let out = Size::Exactly(proto::ATTR_OUT);
        let answer = self.ask(op::SETATTR, ino, &body.0, out, After::Nothing)?;
        self.hub.once(&answer, || {
            let shown = proto::attr(&answer.bytes[16..], &users)?;
            let known_for =
                proto::span(proto::long(&answer.bytes, 0), proto::int(&answer.bytes, 8));
            let mut conn = self.conn.borrow_mut();
            let node = conn.nodes.get_mut(&ino).ok_or(Errno::ESTALE)?;
            node.expire();
            if size.is_some() {
                node.window = None;
            }
            let version = node.version;
            drop(conn);
            self.told(ino, &shown, known_for, version)?;
            Ok(Kept::Nothing)
        })?;
        self.hub.told(id, ino);
        Ok(())
    }

    fn read_link(&self, ino: Ino) -> Result<Vec<u8>, Errno> {
        let most = Size::UpTo(proto::PAGE - 1);
        let answer = self.ask(op::READLINK, ino, &[], most, After::Nothing)?;
        // It ends where a zero is, as for everyone who reads it on Linux.
        let target = answer.bytes.split(|byte| *byte == 0).next();
        Ok(target.unwrap_or_default().to_vec())
    }

    /// The file `name` of `dir` lost that name.
    fn removed(&self, dir: Ino, name: &[u8]) {
        let mut conn = self.conn.borrow_mut();
        if let Some(ino) = conn.unname(dir, name) {
            conn.unlinked(ino);
        }
        if let Some(dir) = conn.nodes.get_mut(&dir) {
            dir.expire();
        }
    }

    fn remove(&self, op: u32, dir: Ino, name: &[u8]) -> Result<(), Errno> {
        let body = Body::new().name(name);
        let answer = self.tell(op, dir, &body.0)?;
        self.hub.once(&answer, || {
            self.removed(dir, name);
            Ok(Kept::Nothing)
        })?;
        self.hub.changed((self.id(), dir, name.to_vec()), None);
        Ok(())
    }

    fn move_name(
        &self,
        (from, old): (Ino, &[u8]),
        (to, new): (Ino, &[u8]),
        swap: bool,
    ) -> Result<(), Errno> {
        /// `RENAME_EXCHANGE`.
        const EXCHANGE: u32 = 2;
        let moved = self.look_up(from, old)?;
        let other = match self.look_up(to, new) {
            Ok(ino) => Some(ino),
            Err(Errno::ENOENT) => None,
            Err(errno) => return Err(errno),
        };
        let flags = self.hub.rename_flags() | if swap { EXCHANGE } else { 0 };
        let (op, body) = if flags == 0 {
            (op::RENAME, Body::new().long(to.0))
        } else {
            (op::RENAME2, Body::new().long(to.0).int(flags).int(0))
        };
        let body = body.name(old).name(new);
        let answer = self.tell(op, from, &body.0).map_err(|errno| {
            // A server without it cannot do what only it can.
            if errno == Errno::ENOSYS && op == op::RENAME2 {
                Errno::EINVAL
            } else {
                errno
            }
        })?;
        self.hub.once(&answer, || {
            let now = self.hub.now();
            let mut conn = self.conn.borrow_mut();
            let until = |conn: &Conn, dir: Ino, name: &[u8]| {
                let entry = conn.nodes.get(&dir).and_then(|dir| dir.entries.get(name));
                entry.map_or(now, |entry| entry.until)
            };
            let (first, second) = (until(&conn, from, old), until(&conn, to, new));
            conn.unname(from, old);
            conn.unname(to, new);
            match other {
                Some(other) if swap => conn.put(from, old, other, second),
                Some(other) => conn.unlinked(other),
                None => {}
            }
            conn.put(to, new, moved, first);
            for ino in [from, to, moved].into_iter().chain(other) {
                if let Some(node) = conn.nodes.get_mut(&ino) {
                    node.expire();
                }
            }
            Ok(Kept::Nothing)
        })?;
        let id = self.id();
        let left = other.filter(|_| swap);
        self.hub.changed((id, from, old.to_vec()), left);
        self.hub.changed((id, to, new.to_vec()), Some(moved));
        Ok(())
    }

    fn add_link(&self, dir: Ino, name: &[u8], ino: Ino) -> Result<(), Errno> {
        let body = Body::new().long(ino.0).name(name);
        let size = Size::Exactly(proto::ENTRY);
        let answer = self
            .ask(op::LINK, dir, &body.0, size, After::Forget)
            .map_err(|errno| match errno {
                Errno::ENOSYS => Errno::EPERM,
                errno => errno,
            })?;
        let Kept::Node(made) = self.take_entry(dir, name, &answer)? else {
            return Err(Errno::EIO);
        };
        self.made(dir, name, made);
        Ok(())
    }

    /// Whether the caller may do `want` with a file, as the server says: for `access`, and to
    /// go to a directory. One that does not say lets everything.
    pub(crate) fn access(&self, ino: Ino, want: u32) -> Result<(), Errno> {
        if self.heeds_modes() {
            return Ok(());
        }
        let body = Body::new().int(want).int(0);
        match self.tell(op::ACCESS, ino, &body.0) {
            Ok(_) | Err(Errno::ENOSYS) => Ok(()),
            Err(errno) => Err(errno),
        }
    }

    pub(crate) fn statfs(&self) -> Result<Statfs, Errno> {
        let size = Size::Exactly(80);
        let answer = self.ask(op::STATFS, Ino::ROOT, &[], size, After::Nothing)?;
        let (long, int) = (
            |at| proto::long(&answer.bytes, at),
            |at| proto::int(&answer.bytes, at),
        );
        Ok(Statfs {
            blocks: long(0),
            bfree: long(8),
            bavail: long(16),
            files: long(24),
            ffree: long(32),
            bsize: int(40),
            namelen: int(44),
            frsize: int(48),
        })
    }

    /// Has the server make what was written durable. One that has nothing to do for it says
    /// that it does not know it.
    pub(crate) fn sync(&self, handle: &Rc<Handle>, data: bool) -> Result<(), Errno> {
        let op = if handle.dir { op::FSYNCDIR } else { op::FSYNC };
        let body = Body::new().long(handle.fh).int(u32::from(data)).int(0);
        match self.ask_of(op, handle, &body.0, Size::Exactly(0)) {
            Ok(_) | Err(Errno::ENOSYS) => Ok(()),
            Err(errno) => Err(errno),
        }
    }

    fn flush_body(handle: &Handle) -> Vec<u8> {
        Body::new().long(handle.fh).int(0).int(0).long(0).0
    }

    /// Tells the server that a descriptor of the file is closed, and returns what it says.
    pub(crate) fn flush(&self, handle: &Rc<Handle>) -> Result<(), Errno> {
        if handle.dir || handle.has(fopen::NOFLUSH) {
            return Ok(());
        }
        let body = Self::flush_body(handle);
        match self.ask_of(op::FLUSH, handle, &body, Size::Exactly(0)) {
            Ok(_) | Err(Errno::ENOSYS) => Ok(()),
            Err(errno) => Err(errno),
        }
    }

    /// [`Fuse::flush`] of who does not wait for it, for the thread `who`.
    pub(crate) fn flush_later(&self, handle: &Rc<Handle>, who: u32) {
        let mut conn = self.conn.borrow_mut();
        if handle.dir
            || handle.has(fopen::NOFLUSH)
            || conn.state != super::conn::State::Running
            || conn.lacks.contains(&op::FLUSH)
        {
            return;
        }
        let (body, holds) = (Self::flush_body(handle), Some(Rc::clone(handle)));
        let (size, who) = (Size::Exactly(0), (0, 0, conn.pids.number(who)));
        conn.send(
            op::FLUSH,
            handle.node,
            &body,
            who,
            size,
            After::Nothing,
            holds,
            false,
        );
    }

    /// `fallocate` with the flags `how`.
    pub(crate) fn allocate(&self, ino: Ino, how: u32, off: u64, len: u64) -> Result<(), Errno> {
        /// `FALLOC_FL_KEEP_SIZE`.
        const KEEP_SIZE: u32 = 1;
        let handle = self.by(ino, true)?;
        let body = Body::new().long(handle.fh).long(off).long(len);
        let body = body.int(how).int(0);
        let answer = self
            .ask_of(op::FALLOCATE, &handle, &body.0, Size::Exactly(0))
            .map_err(|errno| match errno {
                Errno::ENOSYS => Errno::EOPNOTSUPP,
                errno => errno,
            })?;
        self.hub.once(&answer, || {
            if let Some(node) = self.conn.borrow_mut().nodes.get_mut(&ino) {
                if how & KEEP_SIZE == 0 {
                    let size = &mut node.shown.attr.size;
                    *size = (*size).max(off.saturating_add(len));
                }
                node.window = None;
                node.expire();
            }
            Ok(Kept::Nothing)
        })?;
        Ok(())
    }

    /// Where the data, or the hole, at or after `off` starts.
    fn find(&self, ino: Ino, off: u64, what: Seek) -> Result<u64, Errno> {
        let whence = match what {
            Seek::Data => 3,
            Seek::Hole => 4,
        };
        let handle = match self.by(ino, false) {
            Ok(handle) => handle,
            // One that is open for writing finds it as well.
            Err(Errno::EACCES) => self.by(ino, true)?,
            Err(errno) => return Err(errno),
        };
        let body = Body::new().long(handle.fh).long(off).int(whence).int(0);
        match self.ask_of(op::LSEEK, &handle, &body.0, Size::Exactly(8)) {
            Ok(answer) => Ok(proto::long(&answer.bytes, 0)),
            Err(Errno::ENOSYS) => {
                self.refresh(ino, false)?;
                let size = self.with(ino, |node| node.shown.attr.size);
                let size = size.ok_or(Errno::ESTALE)?;
                match what {
                    _ if off >= size => Err(Errno::ENXIO),
                    Seek::Data => Ok(off),
                    Seek::Hole => Ok(size),
                }
            }
            Err(errno) => Err(errno),
        }
    }

    /// The value of an extended attribute, or with no `name` the names there are.
    pub(crate) fn xattr(&self, ino: Ino, name: Option<&[u8]>) -> Result<Vec<u8>, Errno> {
        /// `XATTR_SIZE_MAX`, which is `XATTR_LIST_MAX` too.
        const MOST: usize = 65536;
        let (op, body) = (
            if name.is_some() {
                op::GETXATTR
            } else {
                op::LISTXATTR
            },
            Body::new().int(small(MOST)).int(0),
        );
        let body = match name {
            Some(name) => body.name(name),
            None => body,
        };
        let answer = self
            .ask(op, ino, &body.0, Size::UpTo(MOST), After::Nothing)
            .map_err(Self::without_xattrs)?;
        let bytes = answer.bytes.to_vec();
        // Each name ends with a zero, and is one.
        let whole = name.is_some()
            || bytes.is_empty()
            || (bytes.last() == Some(&0)
                && bytes[..bytes.len() - 1]
                    .split(|byte| *byte == 0)
                    .all(|name| !name.is_empty()));
        if whole { Ok(bytes) } else { Err(Errno::EIO) }
    }

    fn without_xattrs(errno: Errno) -> Errno {
        match errno {
            Errno::ENOSYS => Errno::EOPNOTSUPP,
            errno => errno,
        }
    }

    pub(crate) fn set_xattr(
        &self,
        ino: Ino,
        name: &[u8],
        value: &[u8],
        flags: u32,
    ) -> Result<(), Errno> {
        let body = Body::new().int(small(value.len())).int(flags);
        let body = body.name(name).bytes(value);
        let answer = self.tell(op::SETXATTR, ino, &body.0);
        self.take_change(ino, answer.map_err(Self::without_xattrs))
    }

    pub(crate) fn remove_xattr(&self, ino: Ino, name: &[u8]) -> Result<(), Errno> {
        let body = Body::new().name(name);
        let answer = self.tell(op::REMOVEXATTR, ino, &body.0);
        self.take_change(ino, answer.map_err(Self::without_xattrs))
    }

    /// Something of the file changed, which its `ctime` shows.
    fn take_change(&self, ino: Ino, answer: Result<Answer, Errno>) -> Result<(), Errno> {
        self.hub.once(&answer?, || {
            if let Some(node) = self.conn.borrow_mut().nodes.get_mut(&ino) {
                node.expire();
            }
            Ok(Kept::Nothing)
        })?;
        Ok(())
    }

    /// The entries of an open directory from `off` on, as many as `room` bytes of the records
    /// `getdents64` gives may hold, each with where the next begins.
    pub(crate) fn list(
        &self,
        handle: &Rc<Handle>,
        off: u64,
        room: usize,
    ) -> Result<Vec<(Record, u64)>, Errno> {
        const MOST: usize = 65536;
        let (on, auto) = (
            self.has(init::DO_READDIRPLUS),
            self.has(init::READDIRPLUS_AUTO),
        );
        // The first part is read with all that is to be known of the files: who lists them asks.
        let plus = on && (!auto || off == 0);
        let size = room.clamp(proto::PAGE, MOST);
        let body = Self::read_body(handle, off, size);
        let (op, after) = if plus {
            (op::READDIRPLUS, After::ForgetAll)
        } else {
            (op::READDIR, After::Nothing)
        };
        let answer = {
            let mut conn = self.conn.borrow_mut();
            let (of, size) = ((op, handle.node), Size::UpTo(size));
            self.hub
                .ask(&mut conn, of, &body, size, after, Some(handle))
        };
        let answer = match answer {
            Err(Errno::ENOSYS) if plus => {
                self.conn.borrow_mut().flags &= !init::DO_READDIRPLUS;
                return self.list(handle, off, room);
            }
            answer => answer?,
        };
        if plus {
            self.hub.once(&answer, || {
                self.note_all(Ino(handle.node), &answer.bytes);
                Ok(Kept::Nothing)
            })?;
        }
        let listed = list::entries(&answer.bytes, plus)?;
        listed
            .iter()
            .map(|listed| {
                if i64::try_from(listed.next).is_err() {
                    return Err(Errno::EIO);
                }
                let record = Record {
                    name: listed.name.to_vec(),
                    ino: listed.ino,
                    kind: FileType::from_dirent(listed.kind),
                };
                Ok((record, listed.next))
            })
            .collect()
    }

    /// Notes the files an answer to `READDIRPLUS` names.
    fn note_all(&self, dir: Ino, answer: &[u8]) {
        let now = self.hub.now();
        let mut conn = self.conn.borrow_mut();
        let users = conn.users.clone();
        for listed in list::entries(answer, true).unwrap_or_default() {
            if listed.is_dot() {
                continue;
            }
            // One that is no good is as if it had been listed without.
            if let Some(entry) = listed.entry
                && let Ok(Ok(entry)) = proto::entry(entry, &users)
            {
                let _ = conn.name(dir, listed.name, &entry, now);
            }
        }
    }

    /// Whether the directory was removed.
    pub(crate) fn is_removed(&self, dir: Ino) -> bool {
        self.conn.borrow().is_removed(dir)
    }

    /// The size that is known of a file.
    pub(crate) fn size(&self, ino: Ino) -> u64 {
        self.with(ino, |node| node.shown.attr.size).unwrap_or(0)
    }

    /// Nothing is mounted with the connection any more.
    pub(crate) fn end(&self) {
        self.conn.borrow_mut().end();
    }
}

impl Conn {
    /// Puts the file `ino` in `dir` as `name`.
    fn put(&mut self, dir: Ino, name: &[u8], ino: Ino, until: i128) {
        let Some(node) = self.nodes.get_mut(&ino) else {
            return;
        };
        node.names.push((dir, name.to_vec()));
        if let Some(dir) = self.nodes.get_mut(&dir) {
            let dentry = Dentry {
                node: Some(ino),
                until,
            };
            dir.entries.insert(name.to_vec(), dentry);
        }
    }
}

impl FileStore for Fuse {
    fn attr(&self, ino: Ino) -> Result<Attr, Error> {
        self.with(ino, |node| node.shown.attr)
            .ok_or(Error::NotFound)
    }

    fn lookup(&self, dir: Ino, name: &[u8]) -> Result<Ino, Error> {
        self.look_up(dir, name).map_err(|errno| {
            if errno == Errno::ENOENT {
                return Error::NotFound;
            }
            self.hub.fail(errno);
            server(errno)
        })
    }

    fn parent(&self, dir: Ino) -> Result<Ino, Error> {
        if dir == Ino::ROOT {
            return Ok(dir);
        }
        let above = self.with(dir, |node| {
            let is_dir = node.shown.attr.kind == FileKind::Directory;
            is_dir.then(|| node.names.first().map_or(Ino::ROOT, |(dir, _)| *dir))
        });
        above.ok_or(Error::NotFound)?.ok_or(Error::NotDir)
    }

    /// None: whoever lists a directory has it open, and [`Fuse::list`] for it.
    fn read_dir(&self, _: Ino, _: Option<&[u8]>, _: usize) -> Result<Vec<DirEntry>, Error> {
        Ok(Vec::new())
    }

    fn links(&self, ino: Ino) -> Result<Vec<(Ino, Vec<u8>)>, Error> {
        self.with(ino, |node| node.names.clone())
            .ok_or(Error::NotFound)
    }

    fn readlink(&self, ino: Ino) -> Result<Vec<u8>, Error> {
        if self.attr(ino)?.kind != FileKind::Symlink {
            return Err(Error::Invalid);
        }
        self.read_link(ino).map_err(|errno| {
            self.hub.fail(errno);
            server(errno)
        })
    }

    fn create(&mut self, dir: Ino, name: &[u8], node: NewInode, _: Stored) -> Result<Ino, Error> {
        self.make(dir, name, &node).map_err(server)
    }

    fn tmpfile(&mut self, _: Ino, _: NewInode, _: bool, _: Stored) -> Result<Ino, Error> {
        Err(server(Errno::EOPNOTSUPP))
    }

    fn link(&mut self, parent: Ino, name: &[u8], ino: Ino, _: Stored) -> Result<(), Error> {
        self.add_link(parent, name, ino).map_err(server)
    }

    fn unlink(&mut self, parent: Ino, name: &[u8], _: Stored) -> Result<Vec<Ino>, Error> {
        self.remove(op::UNLINK, parent, name).map_err(server)?;
        Ok(Vec::new())
    }

    fn rmdir(&mut self, parent: Ino, name: &[u8], _: Stored) -> Result<Vec<Ino>, Error> {
        self.remove(op::RMDIR, parent, name).map_err(server)?;
        Ok(Vec::new())
    }

    fn rename(
        &mut self,
        from_parent: Ino,
        from_name: &[u8],
        to_parent: Ino,
        to_name: &[u8],
        mode: RenameMode,
        _: Stored,
    ) -> Result<Vec<Ino>, Error> {
        let swap = mode == RenameMode::Exchange;
        self.move_name((from_parent, from_name), (to_parent, to_name), swap)
            .map_err(server)?;
        Ok(Vec::new())
    }

    fn set_attr(&mut self, ino: Ino, set: SetAttr, now: Stored) -> Result<(), Error> {
        self.change(ino, set, None, now).map_err(server)
    }

    fn read(&mut self, ino: Ino, off: u64, buf: &mut [u8]) -> Result<usize, Error> {
        self.read_at(ino, off, buf).map_err(server)
    }

    /// What is written past the calls is what programs left in their mappings.
    fn write(&mut self, ino: Ino, off: u64, data: &[u8], _: Stored) -> Result<(), Error> {
        let count = self.write_at(ino, off, data, true).map_err(server)?;
        if count == data.len() {
            Ok(())
        } else {
            Err(server(Errno::EIO))
        }
    }

    fn truncate(&mut self, ino: Ino, len: u64, now: Stored) -> Result<(), Error> {
        self.change(ino, SetAttr::default(), Some(len), now)
            .map_err(server)
    }

    fn stored(&self, ino: Ino) -> Result<u64, Error> {
        self.with(ino, |node| node.shown.blocks * 512)
            .ok_or(Error::NotFound)
    }

    fn seek(&self, ino: Ino, off: u64, what: Seek) -> Result<Option<u64>, Error> {
        match self.find(ino, off, what) {
            Ok(at) => Ok(Some(at)),
            Err(Errno::ENXIO) => Ok(None),
            Err(errno) => Err(server(errno)),
        }
    }

    fn punch(&mut self, ino: Ino, off: u64, len: u64, _: Stored) -> Result<(), Error> {
        /// `FALLOC_FL_PUNCH_HOLE`, with `FALLOC_FL_KEEP_SIZE`.
        const PUNCH: u32 = 3;
        self.allocate(ino, PUNCH, off, len).map_err(server)
    }

    fn retain(&mut self, ino: Ino) -> Result<(), Error> {
        let held = self.conn.borrow_mut().hold(ino);
        held.map_err(|_| Error::NotFound)
    }

    fn release(&mut self, ino: Ino) -> Result<Vec<Ino>, Error> {
        self.conn.borrow_mut().let_go(ino);
        Ok(Vec::new())
    }

    fn usage(&self) -> Usage {
        Usage::default()
    }

    fn commit(&mut self) -> Result<(), Error> {
        Ok(())
    }
}
