//! `inotify_init1`, `inotify_add_watch`, `inotify_rm_watch`, and reading inotify events.

use std::cell::RefCell;
use std::rc::Rc;

use super::{CallResult, Cx, Stop, SysResult, count};
use crate::abi::{Cloexec, DirFd, Errno, Fd, OpenFlags, inotify, open};
use crate::file::inotify::Inotify;
use crate::file::{FileKind, OpenFile};
use crate::task::settings::Setting;
use crate::task::userns::Charge;
use crate::vfs::watch::inotify_owner;
use crate::vfs::{Follow, MAY_READ, Update};
use crate::wait::WaitKey;

/// Every bit `inotify_add_watch` accepts, as Linux `ALL_INOTIFY_BITS`.
const ALL_BITS: u32 = inotify::IN_ALL_EVENTS
    | inotify::IN_ONLYDIR
    | inotify::IN_DONT_FOLLOW
    | inotify::IN_EXCL_UNLINK
    | inotify::IN_MASK_ADD
    | inotify::IN_MASK_CREATE
    | inotify::IN_ISDIR
    | inotify::IN_ONESHOT;

impl Cx<'_> {
    pub(super) fn inotify_init1(&mut self, flags: i32) -> SysResult {
        let flags = flags.cast_unsigned();
        if flags & !(inotify::IN_CLOEXEC | inotify::IN_NONBLOCK) != 0 {
            return Err(Errno::EINVAL);
        }
        let charge = Charge::of(&self.cred());
        let held = self.vfs.watches.instances();
        if !charge.has_room(Setting::InotifyInstances, &self.tasks.settings, &held) {
            return Err(Errno::EMFILE);
        }
        let id = self.new_file_id();
        let most = self.size_of(Setting::InotifyEvents);
        let inotify = Rc::new(RefCell::new(Inotify::new(id, most)));
        self.vfs.watches.add_instance(charge, &inotify);
        let cloexec = if flags & inotify::IN_CLOEXEC != 0 {
            Cloexec::Close
        } else {
            Cloexec::Keep
        };
        self.install(
            FileKind::Inotify(inotify),
            OpenFlags::from_bits(open::O_RDONLY | (flags & inotify::IN_NONBLOCK)),
            cloexec,
        )
    }

    pub(super) fn inotify_add_watch(&mut self, fd: Fd, path: &[u8], mask: u32) -> SysResult {
        if mask & inotify::IN_MASK_ADD != 0 && mask & inotify::IN_MASK_CREATE != 0 {
            return Err(Errno::EINVAL);
        }
        if mask & ALL_BITS == 0 || mask & !ALL_BITS != 0 {
            return Err(Errno::EINVAL);
        }
        let file = self.file(fd)?;
        let inotify = instance(&file)?;
        let follow = if mask & inotify::IN_DONT_FOLLOW != 0 {
            Follow::No
        } else {
            Follow::Yes
        };
        let node = self.resolve_at(DirFd::Cwd, path, follow)?;
        let walker = self.walker();
        if mask & inotify::IN_ONLYDIR != 0 && !walker.attr(node).is_dir() {
            return Err(Errno::ENOTDIR);
        }
        if !walker.permits(node, MAY_READ) {
            return Err(Errno::EACCES);
        }
        let update = if mask & inotify::IN_MASK_CREATE != 0 {
            Update::Create
        } else if mask & inotify::IN_MASK_ADD != 0 {
            Update::Add
        } else {
            Update::Replace
        };
        let kept = mask & (inotify::IN_ALL_EVENTS | inotify::IN_ONESHOT | inotify::IN_EXCL_UNLINK);
        let owner = inotify_owner(&inotify);
        // A watch there is can be changed when there is no room for another.
        if !self.vfs.has_mark(node, &owner)
            && !(self.vfs.watches).has_room(&Charge::of(&self.cred()), &self.tasks.settings)
        {
            return Err(Errno::ENOSPC);
        }
        let wd = self
            .vfs
            .add_mark(node, owner, kept, update, || inotify.borrow_mut().next_wd())
            .ok_or(Errno::EEXIST)?;
        Ok(i64::from(wd))
    }

    pub(super) fn inotify_rm_watch(&mut self, fd: Fd, wd: i32) -> SysResult {
        let file = self.file(fd)?;
        let inotify = instance(&file)?;
        if !self.vfs.remove_mark(&inotify_owner(&inotify), wd) {
            return Err(Errno::EINVAL);
        }
        Ok(0)
    }

    /// `read` and `readv` of an inotify instance: whole events per buffer, as Linux loops a
    /// plain `read` over the vector; an empty queue waits unless the file is non-blocking.
    pub(super) fn inotify_read(
        &mut self,
        fd: Fd,
        file: &Rc<OpenFile>,
        inotify: &Rc<RefCell<Inotify>>,
        bufs: &mut [&mut [u8]],
    ) -> CallResult {
        if bufs.is_empty() {
            return Ok(0);
        }
        let mut queue = inotify.borrow_mut();
        if queue.is_empty() {
            if file.flags.get().has(open::O_NONBLOCK) {
                return Err(Errno::EAGAIN.into());
            }
            let key = WaitKey::Readable(queue.queues.id);
            drop(queue);
            self.pin(fd, file);
            return Err(Stop::Block(vec![key]));
        }
        let mut total = 0;
        for buf in bufs.iter_mut() {
            if queue.is_empty() {
                break;
            }
            match queue.read(buf) {
                Ok(n) => total += n,
                Err(errno) if total == 0 => return Err(errno.into()),
                Err(_) => break,
            }
        }
        Ok(count(total))
    }
}

/// The inotify instance behind an open file; Linux fails other files with `EINVAL`.
fn instance(file: &OpenFile) -> Result<Rc<RefCell<Inotify>>, Errno> {
    match &file.kind {
        FileKind::Inotify(inotify) => Ok(Rc::clone(inotify)),
        _ => Err(Errno::EINVAL),
    }
}
