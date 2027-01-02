//! `/dev/fuse` and the calls on files a program serves ([`crate::vfs::fuse`]).

use std::rc::Rc;

use super::pipe::scatter;
use super::{CallResult, Cx, Opens, Stop, SysResult, count};
use crate::abi::{Errno, Fd, LinuxDirent64, OpenFlags, Statfs, inotify, open};
use crate::file::fscontext::Asked;
use crate::file::{FileKind, OpenFile};
use crate::task::userns::IdKind;
use crate::vfs::fuse::{Device, Fuse, Handle, Next, Options, Who};
use crate::vfs::{InodeId, MAY_EXEC, MAY_READ, MAY_WRITE, MountId, Vnode};
use crate::wait::WaitKey;

/// Whether `name` is the type of a served filesystem: if it is one on a block device, and who
/// serves it, which may be said after a dot.
pub(super) fn type_of(name: &[u8]) -> Option<(bool, &[u8])> {
    let dot = name.iter().position(|byte| *byte == b'.');
    let (base, subtype) = dot.map_or((name, &b""[..]), |dot| (&name[..dot], &name[dot + 1..]));
    match base {
        b"fuse" => Some((false, subtype)),
        b"fuseblk" => Some((true, subtype)),
        _ => None,
    }
}

/// The options of a mount, as they were given.
#[derive(Debug, Default)]
pub(super) struct Served {
    fd: Option<u32>,
    rootmode: Option<u32>,
    user_id: Option<u32>,
    group_id: Option<u32>,
    default_permissions: bool,
    allow_other: bool,
    max_read: Option<u32>,
    blksize: Option<u32>,
    subtype: Option<Vec<u8>>,
}

fn number(value: &[u8], radix: u32) -> Result<u32, Errno> {
    let text = std::str::from_utf8(value).map_err(|_| Errno::EINVAL)?;
    u32::from_str_radix(text, radix).map_err(|_| Errno::EINVAL)
}

impl Cx<'_> {
    /// Has the servers know who makes the call that runs now.
    pub(super) fn enter_servers(&mut self) {
        let cred = self.fs_cred();
        let who = Who {
            uid: cred.uid,
            gid: cred.gid,
            pid: self.task.as_u32(),
            umask: self.place().umask.get().bits(),
        };
        let now = crate::time::nanos(self.host.monotonic());
        let wall = self.now();
        let wall = crate::storage::Timespec {
            sec: wall.tv_sec,
            nsec: u32::try_from(wall.tv_nsec).expect("normalized nanoseconds"),
        };
        let log = self.state.fuse.take();
        self.vfs.fuse.enter(log, who, now, wall);
    }

    /// The mode `bits` of a new file without what the umask of the caller takes from it. A
    /// server may want to do that itself.
    pub(super) fn masked(&self, bits: u32) -> u32 {
        self.vfs.fuse.make_with(bits);
        bits & !self.place().umask.get().bits()
    }

    /// `result`, if the call has all it asked of the servers; else what became of that.
    pub(super) fn leave_servers(&mut self, result: CallResult) -> CallResult {
        let (log, became) = self.vfs.fuse.leave();
        self.state.fuse = log;
        // The caller is not there any more to wait.
        if matches!(result, Err(Stop::Replaced)) {
            return result;
        }
        match became {
            Ok(None) => result,
            Ok(Some(keys)) => Err(Stop::Block(keys)),
            Err(errno) => Err(Stop::Fail(errno)),
        }
    }

    /// Reads the options `asked` has for a served filesystem.
    ///
    /// # Errors
    /// `EINVAL` for one there is none of, or that has no such value.
    pub(super) fn served_options(&self, asked: &Asked) -> Result<Served, Errno> {
        let (blk, subtype) = type_of(&asked.fstype).ok_or(Errno::EINVAL)?;
        let mut found = Served {
            subtype: (!subtype.is_empty()).then(|| subtype.to_vec()),
            ..Served::default()
        };
        for (name, value) in &asked.options {
            match &name[..] {
                b"fd" => found.fd = Some(number(value, 10)?),
                b"rootmode" => {
                    let mode = number(value, 8)?;
                    if !crate::vfs::fuse::is_mode(mode) {
                        return Err(Errno::EINVAL);
                    }
                    found.rootmode = Some(mode);
                }
                b"user_id" => found.user_id = Some(number(value, 10)?),
                b"group_id" => found.group_id = Some(number(value, 10)?),
                b"default_permissions" if value.is_empty() => found.default_permissions = true,
                b"allow_other" if value.is_empty() => found.allow_other = true,
                b"max_read" => found.max_read = Some(number(value, 10)?),
                b"blksize" if blk => {
                    let size = number(value, 10)?;
                    if !size.is_power_of_two() || !(512..=4096).contains(&size) {
                        return Err(Errno::EINVAL);
                    }
                    found.blksize = Some(size);
                }
                b"subtype" if found.subtype.is_none() => found.subtype = Some(value.clone()),
                _ => return Err(Errno::EINVAL),
            }
        }
        Ok(found)
    }

    /// A mount of the files of the server that has the device `asked` names, in no place yet.
    pub(super) fn served_filesystem(&mut self, asked: &Asked) -> Result<MountId, Errno> {
        let (blk, _) = type_of(&asked.fstype).ok_or(Errno::ENODEV)?;
        let found = self.served_options(asked)?;
        let users = self.cred().user_ns;
        let known = |kind, id: Option<u32>| users.known(kind, id?);
        let (Some(fd), Some(rootmode)) = (found.fd, found.rootmode) else {
            return Err(Errno::EINVAL);
        };
        let options = Options {
            rootmode,
            uid: known(IdKind::User, found.user_id).ok_or(Errno::EINVAL)?,
            gid: known(IdKind::Group, found.group_id).ok_or(Errno::EINVAL)?,
            default_permissions: found.default_permissions,
            allow_other: found.allow_other,
            max_read: found.max_read,
            blksize: found.blksize.unwrap_or(512),
            blk,
            subtype: found.subtype.unwrap_or_default(),
        };
        if blk {
            self.require_block_device(asked)?;
        }
        let file = self.file(Fd::new(fd)).map_err(|_| Errno::EINVAL)?;
        let FileKind::Fuse(_, device) = &file.kind else {
            return Err(Errno::EINVAL);
        };
        let pids = Rc::clone(&self.proc().pid_ns);
        let fuse = device.mount(options, &users, pids)?;
        Ok(self.vfs.fuse_fs(blk, fuse))
    }

    fn require_block_device(&self, asked: &Asked) -> Result<(), Errno> {
        use crate::abi::DirFd;
        use crate::vfs::{FileType, Follow};
        let source = asked.source.as_deref().ok_or(Errno::EINVAL)?;
        let source = self.resolve_at(DirFd::Cwd, source, Follow::Yes)?;
        let attr = self.walker().attr(source);
        if attr.kind != FileType::BlockDev {
            return Err(Errno::ENOTBLK);
        }
        crate::file::Device::for_block(attr.rdev).map(|_| ())
    }

    /// A server reads the next request.
    pub(super) fn serve_read(
        &mut self,
        fd: Fd,
        file: &Rc<OpenFile>,
        device: &Device,
        bufs: &mut [&mut [u8]],
    ) -> CallResult {
        if !file.access().readable() {
            return Err(Errno::EBADF.into());
        }
        let room = bufs.iter().map(|buf| buf.len()).sum();
        let conn = device.conn();
        let mut conn = conn.borrow_mut();
        match conn.next(room)? {
            Next::Message(message) => {
                scatter(&message, bufs);
                Ok(count(message.len()))
            }
            Next::Empty if file.flags.get().has(open::O_NONBLOCK) => Err(Errno::EAGAIN.into()),
            Next::Empty => {
                let key = WaitKey::Readable(conn.queues.id);
                self.pin(fd, file);
                Err(Stop::Block(vec![key]))
            }
        }
    }

    /// A server answers.
    pub(super) fn serve_write(file: &OpenFile, device: &Device, bufs: &[&[u8]]) -> SysResult {
        if !file.access().writable() {
            return Err(Errno::EBADF);
        }
        let message = bufs.concat();
        device.conn().borrow_mut().answer(&message)?;
        Ok(count(message.len()))
    }

    /// The server of `node`, and its inode, where it has one.
    pub(super) fn served_by(&self, node: Vnode) -> Option<(Fuse, InodeId)> {
        let id = node.inode()?;
        Some((self.vfs.fuse_of(id.mount)?.clone(), id))
    }

    /// `EACCES` for a caller whom the files of a server are not for.
    pub(super) fn require_admitted(&self, node: Vnode) -> Result<(), Errno> {
        match self.served_by(node) {
            Some((fuse, _)) if !fuse.admits(&self.fs_cred()) => Err(Errno::EACCES),
            _ => Ok(()),
        }
    }

    /// Whether who may change `node` is for its server to say.
    pub(super) fn is_left_to_server(&self, node: Vnode) -> bool {
        self.served_by(node)
            .is_some_and(|(fuse, _)| !fuse.heeds_modes())
    }

    /// Has the attributes of a served file be what they are: see [`Fuse::refresh`].
    pub(super) fn look_again(&self, node: Vnode) -> Result<(), Errno> {
        match self.served_by(node) {
            Some((fuse, id)) => fuse.refresh(id.ino, false),
            None => Ok(()),
        }
    }

    /// The same for a caller that looks at them.
    pub(super) fn look_at(&self, node: Vnode, now: bool) -> Result<(), Errno> {
        self.require_admitted(node)?;
        match self.served_by(node) {
            Some((fuse, id)) => fuse.refresh(id.ino, now),
            None => Ok(()),
        }
    }

    /// Asks the server of `node` whether the caller may do `want`.
    pub(super) fn ask_access(&self, node: Vnode, want: u32) -> Result<(), Errno> {
        match self.served_by(node) {
            Some((fuse, id)) => fuse.access(id.ino, want & (MAY_READ | MAY_WRITE | MAY_EXEC)),
            None => Ok(()),
        }
    }

    /// Opens `node` with its server, for the description that is made of it next; `cut` it is
    /// to be empty then.
    pub(super) fn open_served(
        &mut self,
        node: Vnode,
        flags: OpenFlags,
        cut: bool,
    ) -> Result<(), Errno> {
        let Some((fuse, id)) = self.served_by(node) else {
            return Ok(());
        };
        let attr = self.walker().attr(node);
        let is_dir = attr.is_dir();
        if !is_dir && attr.kind != crate::vfs::FileType::Regular || self.served.is_some() {
            return Ok(());
        }
        let mut bits = flags.bits() | open::O_LARGEFILE;
        if !cut {
            bits &= !open::O_TRUNC;
        }
        if self.opens == Opens::ForEvent && is_dir {
            bits &= !open::O_ACCMODE;
        }
        let handle = fuse.open(id.ino, bits, is_dir)?;
        if cut && !fuse.cuts_on_open() {
            self.vfs.fuse.about(Some(&handle));
            let now = self.now();
            self.vfs.truncate(id, 0, now)?;
        }
        self.served = Some(handle);
        Ok(())
    }

    /// Closes `fd` if it is of a file that is served, and waits for what the server says; the
    /// descriptor is gone at once.
    pub(super) fn close_served(&mut self, fd: Fd) -> Option<SysResult> {
        if self.vfs.fuse.idle() {
            return None;
        }
        let closing = self.state.parked.then(|| {
            let mut pins = self.state.pins.iter();
            pins.find(|(pinned, _)| *pinned == fd)
                .map(|(_, file)| Rc::clone(file))
        });
        let file = match closing.flatten() {
            Some(file) => file,
            None => {
                let fds = &self.proc().fds;
                fds.get(fd).ok()?.file.fuse.as_ref()?;
                let entry = fds.remove(fd).ok()?;
                self.drop_record_locks(&entry.file);
                // It is let go of with the call.
                let file = Rc::clone(&entry.file);
                self.state.pins.push((fd, entry.file));
                file
            }
        };
        Some(self.flush(&file).map(|()| 0))
    }

    /// Closes what the call itself opened. It is opened again if the call has to wait.
    pub(super) fn close_opened(&mut self, fd: Fd) -> SysResult {
        let entry = self.proc_mut().fds.remove(fd)?;
        let said = self.flush(&entry.file);
        self.drop_record_locks(&entry.file);
        self.release(entry);
        said.map(|()| 0)
    }

    fn flush(&self, file: &OpenFile) -> Result<(), Errno> {
        match (&file.fuse, self.served_by(file.kind.vnode())) {
            (Some(handle), Some((fuse, _))) => fuse.flush(handle),
            _ => Ok(()),
        }
    }

    /// Tells the server of `file` that a descriptor of it is closed by who does not wait.
    pub(super) fn tell_closed(&self, file: &OpenFile) {
        if let Some(handle) = &file.fuse {
            self.vfs.fuse.flush_later(handle, self.task.as_u32());
        }
    }

    /// `read` and `pread64` of a served file.
    pub(super) fn read_served(
        &mut self,
        file: &OpenFile,
        id: InodeId,
        bufs: &mut [&mut [u8]],
        offset: Option<u64>,
    ) -> SysResult {
        let start = offset.unwrap_or_else(|| self.vfs.fuse.start(file.offset.get()));
        let n = match bufs {
            [buf] => self.vfs.read(id, start, buf)?,
            bufs => {
                let mut data = vec![0; bufs.iter().map(|buf| buf.len()).sum()];
                let n = self.vfs.read(id, start, &mut data)?;
                scatter(&data[..n], bufs);
                n
            }
        };
        if offset.is_none() {
            file.offset.set(start + n as u64);
        }
        if n > 0 {
            self.vfs.notify_file(file, inotify::IN_ACCESS);
        }
        Ok(count(n))
    }

    /// `write` and `pwrite64` of a served file.
    pub(super) fn write_served(
        &mut self,
        file: &OpenFile,
        id: InodeId,
        bufs: &[&[u8]],
        offset: Option<u64>,
    ) -> SysResult {
        let data = bufs.concat();
        let node = Vnode::Inode(id);
        let (fuse, _) = self.served_by(node).ok_or(Errno::EIO)?;
        let start = if file.flags.get().has(open::O_APPEND) {
            self.look_again(node)?;
            fuse.size(id.ino)
        } else {
            offset.unwrap_or_else(|| file.offset.get())
        };
        // The file may have grown by what the call wrote before it had to wait.
        let start = self.vfs.fuse.start(start);
        if data.is_empty() {
            return Ok(0);
        }
        self.vfs.require_writable_mount(node)?;
        let limit = self.file_size_limit();
        if start >= limit {
            return Err(self.past_file_size_limit());
        }
        let most = super::io::MAX_FILE_BYTES;
        if start >= most {
            return Err(Errno::EFBIG);
        }
        let room = usize::try_from(most.min(limit) - start).unwrap_or(usize::MAX);
        let data = &data[..data.len().min(room)];
        self.drop_file_privilege(id);
        self.vfs.fuse.settled()?;
        let n = fuse.write_at(id.ino, start, data, false)?;
        if offset.is_none() {
            file.offset.set(start + n as u64);
        }
        if n > 0 {
            self.vfs.notify_file(file, inotify::IN_MODIFY);
        }
        Ok(count(n))
    }

    pub(super) fn sync_served(&self, handle: &Rc<Handle>, data: bool) -> SysResult {
        let file = self.served_handle(handle)?;
        file.sync(handle, data)?;
        Ok(0)
    }

    fn served_handle(&self, handle: &Rc<Handle>) -> Result<Fuse, Errno> {
        self.vfs.fuse.server_of(handle).ok_or(Errno::ENOTCONN)
    }

    /// `fallocate` of a served file, which is for its server to do.
    pub(super) fn allocate_served(
        &mut self,
        file: &OpenFile,
        id: InodeId,
        how: i32,
        offset: i64,
        len: i64,
    ) -> SysResult {
        /// What FUSE takes: to keep the size, to punch a hole, and to write zeros.
        const KNOWN: i32 = 0x13;
        const KEEP_SIZE: i32 = 1;
        if how & !KNOWN != 0 {
            return Err(Errno::EOPNOTSUPP);
        }
        let (start, len) = (offset.cast_unsigned(), len.cast_unsigned());
        let end = start.checked_add(len).ok_or(Errno::EFBIG)?;
        if end > super::io::MAX_FILE_BYTES {
            return Err(Errno::EFBIG);
        }
        let (fuse, id) = self.served_by(Vnode::Inode(id)).ok_or(Errno::EIO)?;
        if how & KEEP_SIZE == 0 && end > fuse.size(id.ino) && end > self.file_size_limit() {
            return Err(self.past_file_size_limit());
        }
        self.vfs.require_writable_mount(Vnode::Inode(id))?;
        fuse.allocate(id.ino, how.cast_unsigned(), start, len)?;
        self.vfs.notify_file(file, inotify::IN_MODIFY);
        Ok(0)
    }

    /// `getdents64` of a served directory, whose server says where each entry is.
    pub(super) fn served_entries(
        &mut self,
        file: &OpenFile,
        handle: &Rc<Handle>,
        dir: Vnode,
        out: &mut [u8],
    ) -> SysResult {
        let (fuse, id) = self.served_by(dir).ok_or(Errno::EIO)?;
        if fuse.is_removed(id.ino) {
            return Err(Errno::ENOENT);
        }
        let listed = fuse.list(handle, file.offset.get(), out.len())?;
        let (mut written, mut next) = (0, file.offset.get());
        for (entry, after) in &listed {
            let name = &entry.name;
            let length = (LinuxDirent64::SIZE + name.len() + 1).next_multiple_of(8);
            let Some(record) = out.get_mut(written..written + length) else {
                break;
            };
            LinuxDirent64 {
                d_ino: entry.ino,
                d_off: after.cast_signed(),
                d_reclen: u16::try_from(length).expect("names are short"),
                d_type: entry.kind.dirent(),
            }
            .encode(record);
            let (_, rest) = record.split_at_mut(LinuxDirent64::SIZE);
            rest[..name.len()].copy_from_slice(name);
            rest[name.len()..].fill(0);
            (written, next) = (written + length, *after);
        }
        if written == 0 && !listed.is_empty() {
            return Err(Errno::EINVAL);
        }
        file.offset.set(next);
        self.vfs.notify_file(file, inotify::IN_ACCESS);
        Ok(count(written))
    }

    /// `statfs` of a served filesystem. Who it is not for sees only what it is.
    pub(super) fn statfs_served(
        &self,
        id: MountId,
        f_type: i64,
        fsid: [i32; 2],
        sealed: i64,
    ) -> Statfs {
        /// `ST_VALID`.
        const VALID: i64 = 0x20;
        let mut out = Statfs {
            f_type,
            f_bsize: 0,
            f_blocks: 0,
            f_bfree: 0,
            f_bavail: 0,
            f_files: 0,
            f_ffree: 0,
            f_fsid: fsid,
            f_namelen: 0,
            f_frsize: 0,
            f_flags: self.vfs.mount_entry(id).flags | sealed | VALID,
        };
        let Some(fuse) = self.vfs.fuse_of(id) else {
            return out;
        };
        if !fuse.admits(&self.fs_cred()) {
            return out;
        }
        match fuse.statfs() {
            Ok(said) => {
                out.f_bsize = i64::from(said.bsize);
                out.f_blocks = said.blocks;
                out.f_bfree = said.bfree;
                out.f_bavail = said.bavail;
                out.f_files = said.files;
                out.f_ffree = said.ffree;
                out.f_namelen = i64::from(said.namelen);
                // As `statfs` of the C library has it: the one is the other where it is not said.
                let fragment = if said.frsize == 0 {
                    said.bsize
                } else {
                    said.frsize
                };
                out.f_frsize = i64::from(fragment);
            }
            Err(errno) => self.vfs.fuse.fail(errno),
        }
        out
    }
}
