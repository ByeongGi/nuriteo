//! Handlers that resolve paths: open, create, remove, rename, link, access, and ownership.

use std::cell::RefCell;
use std::rc::Rc;

use super::{
    CallResult, Cx, Opens, Stop, SysResult, count, follow_unless, nonempty, readfile_flags,
    writefile_flags,
};
use crate::abi::{
    Access, AccessMode, AtFlags, Cloexec, DirFd, Errno, Fchmodat2Args, FchmodatArgs, FchownatArgs,
    Fd, LinkatArgs, MkdiratArgs, MknodatArgs, Mode, NuriteoReadfileArgs, NuriteoWritefileArgs,
    OpenFlags, Openat2Args, OpenatArgs, ReadlinkatArgs, RenameFlags, Renameat2Args, SymlinkatArgs,
    Timespec, UnlinkatArgs, UtimensatArgs, Whiteout, at, inotify, limits, mode, open, rlimit,
    utime,
};
use crate::bpf::attached::access::MKNOD;
use crate::file::fanotify::OPEN_EXEC;
use crate::file::pipe::Pipe;
use crate::file::{Device, FileKind};
use crate::task::caps::cap;
use crate::task::landlock::access;
use crate::vfs::{
    AnonNode, DevNumber, FileType, Follow, InodeId, Kind, Last, Link, MAY_EXEC, MAY_READ,
    MAY_WRITE, Vfs, Vnode, flag, fuse,
};

use crate::wait::WaitKey;

/// The number of `/dev/fuse`.
const FUSE: DevNumber = DevNumber {
    major: 10,
    minor: 229,
};

impl Cx<'_> {
    pub(super) fn openat(&mut self, a: OpenatArgs<'_>) -> SysResult {
        let flags = a.flags;
        let creating = flags.has(open::O_CREAT);
        let cred = self.fs_cred();
        let mut hops = 0;
        let mut parent = self.walk_at(a.dirfd, a.path.as_bytes(), &mut hops)?;
        if flags.tmpfile() {
            let walker = self.walker();
            let dir = walker.lookup(&parent, Follow::Yes, &mut hops)?;
            if !walker.attr(dir).is_dir() {
                return Err(Errno::ENOTDIR);
            }
            self.vfs.require_writable_mount(dir)?;
            if !walker.permits(dir, MAY_WRITE | MAY_EXEC) {
                return Err(Errno::EACCES);
            }
            let above = dir;
            let dir = dir.inode().ok_or(Errno::EOPNOTSUPP)?;
            let perm = a.mode.bits() & !self.place().umask.get().bits();
            let linkable = !flags.has(open::O_EXCL);
            let now = self.now();
            let id = Vnode::Inode(self.vfs.tmpfile(dir, perm, &cred, linkable, now)?);
            let opened = self
                .landlock_open(id, Some(above), flags, true)
                .and_then(|()| self.open_node(id, flags, true));
            if let Ok(fd) = opened
                && self.landlock_denied(id, Some(above), access::TRUNCATE) != 0
            {
                self.file_raw(Fd::from_raw(fd))?.no_truncate.set(true);
            }
            self.vfs.release(id);
            return opened;
        }
        let (node, found_in, created) = loop {
            let walker = self.walker();
            if !creating {
                let follow = follow_unless(flags.has(open::O_NOFOLLOW));
                let (node, found_in) = walker.locate(&parent, follow, &mut hops)?;
                break (node, found_in, false);
            }
            if parent.trailing_slash {
                return Err(Errno::EISDIR);
            }
            let Some(name) = parent.name() else {
                return Err(Errno::EISDIR);
            };
            match walker.entry(parent.dir, name) {
                Some(made)
                    if (self.state.permits.as_ref())
                        .is_some_and(|permits| permits.made.contains(&made)) =>
                {
                    break (made, Some(parent.dir), true);
                }
                Some(_) if flags.has(open::O_EXCL) => return Err(Errno::EEXIST),
                Some(existing) => match walker.link(existing) {
                    Some(_) if flags.has(open::O_NOFOLLOW) => return Err(Errno::ELOOP),
                    Some(_) if walker.may_follow(existing).is_err() => return Err(Errno::ELOOP),
                    Some(link) => match link? {
                        link if let Err(why) = walker.may_go(parent.dir, &link) => return Err(why),
                        Link::Jump(node) => break (node, None, false),
                        Link::Path(target) => {
                            hops += 1;
                            if hops > crate::vfs::MAX_SYMLINKS {
                                return Err(Errno::ELOOP);
                            }
                            let target = nonempty(&target)?;
                            parent = walker.walk(parent.dir, target, &mut hops)?;
                        }
                    },
                    None => {
                        let node = walker.lookup(&parent, Follow::No, &mut hops)?;
                        if walker.attr(node).is_dir() {
                            return Err(Errno::EISDIR);
                        }
                        break (node, Some(parent.dir), false);
                    }
                },
                None => {
                    if let Vnode::Proc(_, crate::vfs::ProcNode::Queues(ns)) = parent.dir {
                        let name = name.to_vec();
                        return self.create_queue(ns, &name, flags, a.mode.bits());
                    }
                    parent.dir.require_creatable()?;
                    self.landlock(parent.dir, None, access::MAKE_REG)?;
                    walker.require_dir_writable(parent.dir)?;
                    let dir = Vfs::stored(parent.dir)?;
                    let perm = self.masked(a.mode.bits());
                    let name = name.to_vec();
                    self.vfs.fuse.settled()?;
                    let bits = flags.bits();
                    if let Some((id, handle)) = self.vfs.create_served(dir, &name, bits, perm)? {
                        self.served = Some(handle);
                        break (Vnode::Inode(id), Some(parent.dir), true);
                    }
                    let now = self.now();
                    let id = self.vfs.create(dir, name, Kind::File, perm, &cred, now)?;
                    break (Vnode::Inode(id), Some(parent.dir), true);
                }
            }
        };
        self.landlock_open(node, found_in, flags, created)?;
        if created {
            if self.vfs.watches.fan.asks() {
                let permits = self.state.permits.get_or_insert_default();
                permits.made.push(node);
            }
            self.permit_open(node)?;
        }
        let fd = self.open_node(node, flags, created)?;
        if created {
            let fd = Fd::new(u32::try_from(fd).expect("a descriptor"));
            self.file_raw(fd)?.created.set(true);
        }
        // What may not truncate the file by its name may not through the descriptor either.
        if self.landlock_denied(node, found_in, access::TRUNCATE) != 0 {
            let fd = Fd::new(u32::try_from(fd).expect("a descriptor"));
            self.file_raw(fd)?.no_truncate.set(true);
        }
        Ok(fd)
    }

    /// `nuriteo_program`: the file of the program the caller runs, whatever its name is now.
    /// Linux reads it for the process too, so its permission to read is not asked for.
    pub(super) fn open_program(&mut self) -> SysResult {
        let exe = self.proc().exe.ok_or(Errno::ENOENT)?;
        let flags = OpenFlags::from_bits(open::O_RDONLY | open::O_CLOEXEC);
        self.opens = Opens::ToRun;
        self.open_node(exe, flags, true)
    }

    /// `memfd_create`: an unnamed file in memory. Its name is for people: `/proc` shows it.
    pub(super) fn memfd_create(&mut self, name: &[u8], flags: u32) -> SysResult {
        const MFD_CLOEXEC: u32 = 1;
        const MFD_ALLOW_SEALING: u32 = 2;
        const MFD_NOEXEC_SEAL: u32 = 8;
        const MFD_EXEC: u32 = 0x10;
        if flags & !(MFD_CLOEXEC | MFD_ALLOW_SEALING | MFD_NOEXEC_SEAL | MFD_EXEC) != 0
            || flags & (MFD_NOEXEC_SEAL | MFD_EXEC) == MFD_NOEXEC_SEAL | MFD_EXEC
        {
            return Err(Errno::EINVAL);
        }
        let perm = if flags & MFD_NOEXEC_SEAL != 0 {
            0o666
        } else {
            0o777
        };
        let cred = self.fs_cred();
        let file = self.memory_file(perm, &cred)?;
        // A file that was not made to be sealed is sealed against seals from the start; one
        // made without execute bits keeps them off.
        let seals = match flags & (MFD_ALLOW_SEALING | MFD_NOEXEC_SEAL) {
            0 => crate::abi::fcntl::F_SEAL_SEAL,
            sealing if sealing & MFD_NOEXEC_SEAL != 0 => crate::abi::fcntl::F_SEAL_EXEC,
            _ => 0,
        };
        self.vfs.seals.insert(file, seals);
        self.vfs.memfds.insert(file, name.to_vec());
        let id = Vnode::Inode(file);
        let cloexec = if flags & MFD_CLOEXEC != 0 {
            open::O_CLOEXEC
        } else {
            0
        };
        let opened = self.open_node(id, OpenFlags::from_bits(open::O_RDWR | cloexec), true);
        self.vfs.release(id);
        opened
    }

    /// `nuriteo_unsupported`: a refusal the caller's runner made, counted with the kernel's own.
    pub(super) fn unsupported(&mut self, kind: u32, number: i64, args: &[u8]) -> SysResult {
        let kind = crate::task::unsupported::Kind::from_raw(kind).ok_or(Errno::EINVAL)?;
        let args: &[u8; 48] = args.try_into().map_err(|_| Errno::EINVAL)?;
        let mut words = [0; 6];
        for (word, bytes) in words.iter_mut().zip(args.chunks_exact(8)) {
            *word = i64::from_le_bytes(bytes.try_into().expect("eight bytes"));
        }
        self.tasks
            .note_unsupported(self.pid, kind, number.cast_unsigned(), words);
        Ok(0)
    }

    /// `nuriteo_set_comm`: `PR_SET_NAME`, which names the calling thread. Linux takes the bytes
    /// before the first zero and silently keeps 15 of them.
    pub(super) fn set_comm(&mut self, name: &[u8]) -> SysResult {
        let end = name
            .iter()
            .position(|byte| *byte == 0)
            .unwrap_or(name.len());
        let name = &name[..end.min(crate::task::COMM_MAX)];
        self.me_mut().comm = Some(name.to_vec());
        let task = self.task;
        self.sys().perf_named(task, false);
        Ok(0)
    }

    /// `nuriteo_get_comm`: `PR_GET_NAME`, the name of the calling thread and its zero byte.
    pub(super) fn get_comm(&mut self, buf: &mut [u8]) -> SysResult {
        let name = self.tasks.comm_of(self.task);
        if name.len() + 1 > buf.len() {
            return Err(Errno::ERANGE);
        }
        buf[..name.len()].copy_from_slice(&name);
        buf[name.len()] = 0;
        Ok(count(name.len() + 1))
    }

    /// `nuriteo_memory`: what the caller's runner has mapped for its program.
    /// `touched` is how much of it the program uses, where the runner was asked to count that,
    /// and negative where it was not.
    pub(super) fn set_memory(&mut self, size: i64, resident: i64, touched: i64) -> SysResult {
        let size = u64::try_from(size).map_err(|_| Errno::EINVAL)?;
        let resident = u64::try_from(resident).map_err(|_| Errno::EINVAL)?;
        if resident > size {
            return Err(Errno::EINVAL);
        }
        let now = self.host.monotonic();
        let used = self.tasks.cpu_time(self.proc(), now).total;
        let process = self.proc_mut();
        process.memory = Some((size, resident));
        process.max_resident = process.max_resident.max(resident);
        let mut grown = None;
        if let Ok(touched) = u64::try_from(touched) {
            let touched = touched.min(resident);
            let before = process.touched.replace((touched, resident));
            grown = Some(touched.saturating_sub(before.map_or(0, |(before, _)| before)));
            process.touched_cpu = used;
        }
        let pid = self.pid;
        self.sys().charge(pid, grown);
        Ok(0)
    }

    /// `nuriteo_locked`: how much memory the caller has locked, or asks to have.
    pub(super) fn set_locked(&mut self, bytes: i64, more: u32) -> SysResult {
        let bytes = u64::try_from(bytes).map_err(|_| Errno::EINVAL)?;
        if more != 0 && !self.cred().can(cap::IPC_LOCK) {
            let limit = self.proc().limits.get(rlimit::RLIMIT_MEMLOCK);
            match limit.expect("a known resource").rlim_cur {
                0 => return Err(Errno::EPERM),
                limit if bytes > limit => return Err(Errno::ENOMEM),
                _ => {}
            }
        }
        self.proc_mut().locked = bytes;
        Ok(0)
    }

    /// `nuriteo_auxv`: the auxiliary vector the caller's runner gave its program.
    pub(super) fn set_auxv(&mut self, auxv: &[u8]) -> SysResult {
        const PAIR: usize = 16;
        const MOST: usize = 1024;
        if auxv.is_empty() || auxv.len() > MOST || !auxv.len().is_multiple_of(PAIR) {
            return Err(Errno::EINVAL);
        }
        self.proc_mut().auxv = auxv.into();
        Ok(0)
    }

    /// The caller's `/proc/<pid>/maps`, or with `kind` 1 its `smaps`, open for reading, with
    /// the lines its runner wrote.
    pub(super) fn open_maps(&mut self, maps: &[u8], cloexec: u32, kind: u32) -> SysResult {
        let node = crate::vfs::ProcNode::maps_of(self.pid, kind != 0);
        let mount = self.vfs.boot_proc();
        let cloexec = if cloexec == 0 {
            Cloexec::Keep
        } else {
            Cloexec::Close
        };
        let kind = FileKind::Proc(mount, node, maps.to_vec().into());
        let fd = self.install(kind, OpenFlags::from_bits(open::O_RDONLY), cloexec)?;
        self.vfs
            .notify_opened(Vnode::Proc(mount, node), inotify::IN_OPEN);
        Ok(fd)
    }

    /// Opens a resolved node with `flags`, as Linux `do_open` and `may_open` do.
    pub(super) fn open_node(&mut self, node: Vnode, flags: OpenFlags, created: bool) -> SysResult {
        let attr = self.walker().attr(node);
        if flags.has(open::O_DIRECTORY) && !attr.is_dir() && !flags.tmpfile() {
            return Err(Errno::ENOTDIR);
        }
        let cloexec = if flags.has(open::O_CLOEXEC) {
            Cloexec::Close
        } else {
            Cloexec::Keep
        };
        let kept = OpenFlags::from_bits(flags.bits() & !OpenFlags::OPEN_ONLY);
        if flags.has(open::O_PATH) {
            return self.install(FileKind::Path(node), kept, cloexec);
        }
        let mut want = match flags.access() {
            Access::Read => MAY_READ,
            Access::Write => MAY_WRITE,
            Access::ReadWrite | Access::None => MAY_READ | MAY_WRITE,
        };
        if flags.has(open::O_TRUNC) {
            want |= MAY_WRITE;
        }
        match attr.kind {
            FileType::Symlink => return Err(Errno::ELOOP),
            // A fanotify group has the directories of its events with the flags it asked for.
            FileType::Directory if want & MAY_WRITE != 0 && self.opens != Opens::ForEvent => {
                return Err(Errno::EISDIR);
            }
            // What has no blocks of its own is not read past the page cache.
            FileType::Directory if flags.has(open::O_DIRECT) => return Err(Errno::EINVAL),
            FileType::Directory
            | FileType::Regular
            | FileType::CharDev
            | FileType::BlockDev
            | FileType::Fifo
            | FileType::Socket
            | FileType::Anon => {}
        }
        let cred = self.fs_cred();
        if !created && !self.walker().permits(node, want) {
            return Err(Errno::EACCES);
        }
        // What is named there is got with `bpf`.
        if attr.kind == FileType::Regular
            && self.vfs.mount_entry(attr.mount).fs == crate::vfs::Fs::Bpf
        {
            return Err(Errno::EIO);
        }
        // A device is not one where the mount says there are none.
        if matches!(attr.kind, FileType::CharDev | FileType::BlockDev)
            && self.vfs.mount_entry(attr.mount).flags & crate::abi::statfs::ST_NODEV != 0
        {
            return Err(Errno::EACCES);
        }
        self.group_lets_open(attr.kind, attr.rdev, want)?;
        // A device, a FIFO or a socket of a read-only filesystem is still written to: what is
        // written is not kept there.
        let kept_there = matches!(attr.kind, FileType::Regular | FileType::Directory);
        if kept_there && (want & MAY_WRITE != 0 || flags.has(open::O_TRUNC)) {
            self.vfs.require_writable_mount(node)?;
        }
        if want & MAY_WRITE != 0 && !created {
            self.vfs.require_unflagged(node, flag::IMMUTABLE)?;
            if !flags.has(open::O_APPEND) || flags.has(open::O_TRUNC) {
                self.vfs.require_unflagged(node, flag::APPEND)?;
            }
        }
        if flags.has(open::O_NOATIME) && !cred.owns(attr.uid) {
            return Err(Errno::EPERM);
        }
        // A program that runs is not written to. Linux took this out in 6.11 and put it back in
        // 6.12.2.
        let writes = attr.kind == FileType::Regular && want & MAY_WRITE != 0;
        if writes && self.is_executed(node) {
            return Err(Errno::ETXTBSY);
        }
        if !created {
            self.permit_open(node)?;
        }
        if let Vnode::Inode(id) = node
            && attr.kind == FileType::Regular
            && !created
        {
            let writes = want & MAY_WRITE != 0 || flags.has(open::O_TRUNC);
            if let Some(key) = self.break_leases(id, writes, flags.has(open::O_NONBLOCK))? {
                self.open_wait = Some(vec![key]);
                return Err(Errno::EINTR);
            }
        }
        self.vfs.require_followed(node)?;
        if kept_there && want & MAY_WRITE != 0 && !created {
            self.copy_up(node)?;
        }
        let truncate = flags.has(open::O_TRUNC) && !created && attr.kind == FileType::Regular;
        let kind = match (attr.kind, node) {
            (FileType::Directory, _) => FileKind::Directory(node),
            (FileType::Regular, Vnode::Inode(id)) => FileKind::Regular(id),
            (FileType::Regular, Vnode::Proc(_, crate::vfs::ProcNode::Ns(kind, ino))) => {
                FileKind::Ns(self.ns_file(kind, ino)?)
            }
            (FileType::Regular, Vnode::Proc(at, proc)) if proc.is_uuid() => {
                let mut random = [0; 16];
                self.fill_random(&mut random);
                FileKind::Proc(at, proc, crate::vfs::uuid(random).into())
            }
            (FileType::Regular, Vnode::Proc(at, proc)) if let Some(of) = proc.sysvipc() => {
                FileKind::Proc(at, proc, self.sysvipc(of).into())
            }
            (FileType::Regular, Vnode::Proc(at, proc)) if let Some(keys) = proc.lists_keys() => {
                FileKind::Proc(at, proc, self.list_keys(keys).into())
            }
            (FileType::Regular, Vnode::Proc(at, proc))
                if let Some(pid) = proc.maps().filter(|_| self.opening) =>
            {
                match self.maps_of(pid, proc.is_detailed()) {
                    Ok(Ok(lines)) => FileKind::Proc(at, proc, lines.into()),
                    Ok(Err(ret)) => return Ok(ret),
                    Err(Stop::Block(keys)) => {
                        self.open_wait = Some(keys);
                        return Err(Errno::EAGAIN);
                    }
                    Err(Stop::Fail(errno)) => return Err(errno),
                    Err(Stop::Replaced) => unreachable!("only an execve replaces the caller"),
                }
            }
            (FileType::Regular, Vnode::Proc(at, proc)) if let Some(pid) = proc.memory() => {
                self.may_open_memory(pid)?;
                // Only a process's own runner tells of its pages.
                if proc.is_pagemap() && pid != self.pid {
                    return Err(Errno::EACCES);
                }
                FileKind::Proc(at, proc, Vec::new().into())
            }
            // A riscv64 program is told of the machine it runs on, which is the emulator's.
            (FileType::Regular, Vnode::Proc(at, proc))
                if proc.is_cpuinfo() && self.proc().image.kind == crate::ImageKind::Elf =>
            {
                let info = self.system_info();
                FileKind::Proc(at, proc, crate::vfs::cpuinfo_riscv64(&info).into())
            }
            (FileType::Regular, Vnode::Proc(at, proc)) => {
                let info = self.system_info();
                let data = self.walker().proc_content(at, proc, &info);
                let mut file = crate::file::bell::ProcFile::from(data);
                file.listener = self.bell_of(proc).map(|key| {
                    let id = self.new_file_id();
                    self.vfs.watches.listen(key, id)
                });
                FileKind::Proc(at, proc, file)
            }
            (FileType::CharDev, Vnode::Inode(id)) if attr.rdev == FUSE => {
                let (hub, number) = (Rc::clone(&self.vfs.fuse), self.new_file_id());
                let (users, pids) = (self.cred().user_ns, Rc::clone(&self.proc().pid_ns));
                FileKind::Fuse(id, Rc::new(fuse::Device::open(&hub, number, users, pids)))
            }
            (FileType::CharDev, Vnode::Inode(id))
                if (attr.rdev.major, attr.rdev.minor) == crate::inet::tun::DEVICE =>
            {
                FileKind::Tun(id, self.open_tun())
            }
            (FileType::CharDev, Vnode::Inode(id)) => match self.open_tty(id, attr.rdev, flags) {
                Some(kind) => kind?,
                None => FileKind::Device(id, Device::for_number(attr.rdev)?),
            },
            (FileType::BlockDev, Vnode::Inode(id)) => {
                let device = Device::for_block(attr.rdev)?;
                // To have the device alone, which a mounted filesystem has already.
                let Device::Loop(number) = device else {
                    return Err(Errno::ENXIO);
                };
                if flags.has(open::O_EXCL) && self.vfs.image_on(number).is_some() {
                    return Err(Errno::EBUSY);
                }
                FileKind::Device(id, device)
            }
            (FileType::Fifo, Vnode::Inode(id)) => self.open_fifo(id, flags)?,
            (FileType::Fifo, Vnode::Anon(AnonNode::Pipe(ino))) => {
                let pipe = self.vfs.pipe(ino);
                match flags.access() {
                    Access::Read => {
                        pipe.borrow_mut().readers += 1;
                        FileKind::PipeRead(pipe, None)
                    }
                    Access::Write => {
                        pipe.borrow_mut().writers += 1;
                        FileKind::PipeWrite(pipe)
                    }
                    Access::ReadWrite | Access::None => return Err(Errno::ENXIO),
                }
            }
            (FileType::Regular, Vnode::Anon(AnonNode::Ns(kind, ino))) => {
                FileKind::Ns(self.ns_file(kind, ino)?)
            }
            (FileType::Anon | FileType::Socket, _) => return Err(Errno::ENXIO),
            (FileType::CharDev | FileType::BlockDev, Vnode::Proc(..))
            | (FileType::Regular | FileType::CharDev | FileType::BlockDev, Vnode::Anon(_))
            | (FileType::Symlink | FileType::Fifo, _) => {
                unreachable!("/proc has no devices; symlinks and anon nodes returned above")
            }
        };
        self.open_served(node, flags, truncate)?;
        let fd = self.install(kind, kept, cloexec)?;
        if let Vnode::Inode(id) = node
            && writes
            && !self.vfs.memfds.contains_key(&id)
            && let Ok(file) = self.file(crate::abi::Fd::from_raw(fd))
            && file.access().writable()
        {
            file.writes.set(true);
            self.vfs.write_began(id);
        }
        if self.opens != Opens::ForEvent {
            let run = if self.opens == Opens::ToRun {
                OPEN_EXEC
            } else {
                0
            };
            self.vfs.notify_opened(node, inotify::IN_OPEN | run);
        }
        if let (true, Vnode::Inode(id)) = (truncate, node) {
            if self.vfs.fuse_of(id.mount).is_some() {
                self.shorten_maps(id, 0);
            } else {
                self.resize(id, 0)?;
                self.drop_file_privilege(id);
            }
            self.vfs.notify_path(node, inotify::IN_MODIFY);
        }
        Ok(fd)
    }

    /// `nuriteo_readfile`: `openat(O_RDONLY | O_CLOEXEC)`, `fstat`, `read` until end of file or
    /// a full buffer, then `close`; any failure after the open closes the file first.
    pub(super) fn readfile(&mut self, a: NuriteoReadfileArgs<'_>) -> SysResult {
        self.opens = Opens::ToRead;
        let fd = self.openat(OpenatArgs {
            dirfd: a.dirfd,
            path: a.path,
            flags: readfile_flags(),
            mode: Mode::new(0),
        })?;
        let fd = crate::abi::Fd::from_raw(fd);
        let result = self.fstat(fd, a.statbuf).and_then(|_| {
            let mut total = 0;
            let file = self.file(fd)?;
            while total < a.buf.len() {
                let left = &mut a.buf[total..];
                // Where it reads is not kept with the file, which is opened each time the call
                // runs.
                let n = match (&file.fuse, &file.kind) {
                    (Some(_), FileKind::Regular(id)) => {
                        let read = self.vfs.read(*id, total as u64, left)?;
                        count(read)
                    }
                    _ => self.readv(fd, &mut [left], None)?,
                };
                if n == 0 {
                    break;
                }
                total += usize::try_from(n).expect("reads return a count");
            }
            Ok(count(total))
        });
        self.close_opened(fd)?;
        result
    }

    /// `nuriteo_writefile`: `openat(O_WRONLY | O_CREAT | O_CLOEXEC)`, with `O_TRUNC` for the piece
    /// at the start, `pwrite64`, then `close`. A watcher's queue has one `IN_MODIFY` of it: the
    /// two changes are equal events with no read between them.
    pub(super) fn writefile(&mut self, a: NuriteoWritefileArgs<'_>) -> SysResult {
        if a.offset < 0 {
            return Err(Errno::EINVAL);
        }
        let fd = self.openat(OpenatArgs {
            dirfd: a.dirfd,
            path: a.path,
            flags: writefile_flags(a.offset == 0),
            mode: a.mode,
        })?;
        let fd = Fd::from_raw(fd);
        let result = self.writev(fd, &[a.buf], Some(a.offset));
        self.close_opened(fd)?;
        result
    }

    pub(super) fn mkdirat(&mut self, a: MkdiratArgs<'_>) -> SysResult {
        let cred = self.fs_cred();
        let parent = self.walk_at(a.dirfd, a.path.as_bytes(), &mut 0)?;
        let walker = self.walker();
        let Some(name) = parent.name() else {
            return Err(Errno::EEXIST);
        };
        if walker.entry(parent.dir, name).is_some() {
            return Err(Errno::EEXIST);
        }
        self.vfs.require_writable_mount(parent.dir)?;
        if let Vnode::Proc(_, crate::vfs::ProcNode::Cgroup(group, crate::vfs::CgFile::Dir)) =
            parent.dir
        {
            let umask = self.place().umask.get().bits();
            return self.cgroup_mkdir(parent.dir, group, name, a.mode.bits() & 0o1777 & !umask);
        }
        parent.dir.require_creatable()?;
        self.landlock(parent.dir, None, access::MAKE_DIR)?;
        walker.require_dir_writable(parent.dir)?;
        let dir = Vfs::stored(parent.dir)?;
        let perm = self.masked(a.mode.bits() & 0o1777);
        let name = name.to_vec();
        let now = self.now();
        self.vfs.create(dir, name, Kind::Dir, perm, &cred, now)?;
        Ok(0)
    }

    /// `openat2`: [`Cx::openat`] on a way that `resolve` limits.
    pub(super) fn openat2(&mut self, a: Openat2Args<'_>) -> CallResult {
        const NO_XDEV: u64 = 1;
        const NO_MAGICLINKS: u64 = 2;
        const NO_SYMLINKS: u64 = 4;
        const BENEATH: u64 = 8;
        const IN_ROOT: u64 = 0x10;
        let has = |flag| a.resolve.cast_unsigned() & flag != 0;
        let known = NO_XDEV | NO_MAGICLINKS | NO_SYMLINKS | BENEATH | IN_ROOT;
        if has(!known) || has(BENEATH) && has(IN_ROOT) {
            return Err(Errno::EINVAL.into());
        }
        let beneath = if has(BENEATH | IN_ROOT) {
            Some(self.dirfd_node(a.dirfd, super::Require::Directory)?)
        } else {
            None
        };
        // Until the end of the call, as it is the only one that resolves a path in it.
        self.scope = crate::vfs::Scope {
            no_xdev: has(NO_XDEV),
            no_magic_links: has(NO_MAGICLINKS | NO_SYMLINKS),
            no_links: has(NO_SYMLINKS),
            beneath,
            in_root: has(IN_ROOT),
        };
        self.open_waiting(OpenatArgs {
            dirfd: a.dirfd,
            path: a.path,
            flags: a.flags,
            mode: a.mode,
        })
    }

    /// `openat` that waits where `open` of a named pipe waits for its other end, for a lease of
    /// the file, and for the runner of another process to say what its `maps` holds.
    pub(super) fn open_waiting(&mut self, a: OpenatArgs<'_>) -> CallResult {
        self.opening = true;
        let opened = self.openat(a);
        self.or_waits(opened)
    }

    /// `done`, or the wait [`Cx::open_wait`] says is what ended the call.
    pub(super) fn or_waits(&mut self, done: SysResult) -> CallResult {
        match done {
            Err(errno) => match self.open_wait.take() {
                Some(keys) => Err(Stop::Block(keys)),
                None => Err(errno.into()),
            },
            Ok(fd) => Ok(fd),
        }
    }

    /// `truncate`: no file is opened for it, so nobody is told that one was.
    pub(super) fn truncate(&mut self, path: &[u8], length: i64) -> SysResult {
        let length = u64::try_from(length).map_err(|_| Errno::EINVAL)?;
        let (node, found_in) = self.locate_at(DirFd::Cwd, path, Follow::Yes)?;
        let kind = self.walker().attr(node).kind;
        if kind == FileType::Directory {
            return Err(Errno::EISDIR);
        }
        if let Vnode::Anon(AnonNode::Ns(..)) = node {
            return Err(Errno::EPERM);
        }
        if kind != FileType::Regular {
            return Err(Errno::EINVAL);
        }
        self.vfs.require_writable_mount(node)?;
        if let Vnode::Proc(_, proc) = node
            && proc.is_immutable()
        {
            return Err(Errno::EPERM);
        }
        if !self.walker().permits(node, MAY_WRITE) {
            return Err(Errno::EACCES);
        }
        let Vnode::Inode(id) = node else {
            // What is in a file of `/proc` is not cut, and Linux says nothing of it.
            return Ok(0);
        };
        self.landlock(node, found_in, access::TRUNCATE)?;
        if self.is_executed(node) {
            return Err(Errno::ETXTBSY);
        }
        if let Some(key) = self.break_leases(id, true, false)? {
            self.open_wait = Some(vec![key]);
            return Err(Errno::EINTR);
        }
        self.cut(id, length)
    }

    /// Opens named pipe `id`. A reader waits for a writer and a writer for a reader, each
    /// counting the other's wait as its presence, so the two opens finish together;
    /// `O_NONBLOCK` reads at once and writes only to a reader; `O_RDWR` is both ends.
    fn open_fifo(&mut self, id: InodeId, flags: OpenFlags) -> Result<FileKind, Errno> {
        // One pipe, by whichever mount of its filesystem the name was reached.
        let id = self.vfs.canon(id);
        let task = self.task;
        let pipe = match self.vfs.fifos.get(&id).and_then(|fifo| fifo.pipe.upgrade()) {
            Some(pipe) => pipe,
            None => {
                let now = self.now();
                let slots = self.slots_of_a_pipe()?;
                let ino = self.vfs.new_pipe_inode(&self.fs_cred(), now);
                let mut pipe = Pipe::new(self.new_file_id(), ino);
                pipe.set_slots(slots);
                (pipe.readers, pipe.writers) = (0, 0);
                let pipe = Rc::new(RefCell::new(pipe));
                self.vfs.pipe_inode_mut(ino).pipe = Rc::downgrade(&pipe);
                self.vfs.fifos.entry(id).or_default().pipe = Rc::downgrade(&pipe);
                pipe
            }
        };
        let tasks = &*self.tasks;
        let fifo = self.vfs.fifos.get_mut(&id).expect("made above");
        // A task that ended while it waited is not an end of the pipe.
        fifo.readers.retain(|waiter| tasks.task(*waiter).is_some());
        fifo.writers.retain(|waiter| tasks.task(*waiter).is_some());
        fifo.readers.remove(&task);
        fifo.writers.remove(&task);
        let nonblock = flags.has(open::O_NONBLOCK);
        let (readers, writers) = (pipe.borrow().readers, pipe.borrow().writers);
        let kind = match flags.access() {
            Access::Read if writers > 0 || !fifo.writers.is_empty() || nonblock => {
                let mut ends = pipe.borrow_mut();
                ends.readers += 1;
                let before = (ends.writers == 0).then_some(ends.opened);
                drop(ends);
                FileKind::PipeRead(pipe, before)
            }
            Access::Write if readers > 0 || !fifo.readers.is_empty() => {
                let mut ends = pipe.borrow_mut();
                ends.writers += 1;
                ends.opened += 1;
                drop(ends);
                FileKind::PipeWrite(pipe)
            }
            Access::Write if nonblock => return Err(Errno::ENXIO),
            Access::ReadWrite | Access::None => {
                let mut ends = pipe.borrow_mut();
                ends.readers += 1;
                ends.writers += 1;
                ends.opened += 1;
                drop(ends);
                FileKind::PipeBoth(pipe)
            }
            access => {
                // A call a signal interrupts ends here and leaves no trace of its wait.
                if !self.state.interrupted {
                    if access == Access::Read {
                        fifo.readers.insert(task);
                    } else {
                        fifo.writers.insert(task);
                    }
                    self.woken.push(WaitKey::Fifo(id));
                }
                self.open_wait = Some(vec![WaitKey::Fifo(id)]);
                return Err(Errno::EINTR);
            }
        };
        self.woken.push(WaitKey::Fifo(id));
        Ok(kind)
    }

    /// `mknodat`: a regular file, a named pipe, a socket node, or for root a device.
    pub(super) fn mknodat(&mut self, a: MknodatArgs<'_>) -> SysResult {
        let cred = self.fs_cred();
        let kind = match a.mode & mode::S_IFMT {
            0 | mode::S_IFREG => Kind::File,
            mode::S_IFIFO => Kind::Fifo,
            mode::S_IFSOCK => Kind::Socket,
            mode::S_IFCHR => Kind::CharDev(DevNumber::decode(u64::from(a.dev))),
            mode::S_IFBLK => Kind::BlockDev(DevNumber::decode(u64::from(a.dev))),
            mode::S_IFDIR => return Err(Errno::EPERM),
            _ => return Err(Errno::EINVAL),
        };
        let parent = self.walk_at(a.dirfd, a.path.as_bytes(), &mut 0)?;
        let walker = self.walker();
        let Some(name) = parent.name() else {
            return Err(Errno::EEXIST);
        };
        if walker.entry(parent.dir, name).is_some() {
            return Err(Errno::EEXIST);
        }
        parent.dir.require_creatable()?;
        let made = match kind {
            Kind::Fifo => access::MAKE_FIFO,
            Kind::Socket => access::MAKE_SOCK,
            Kind::CharDev(_) => access::MAKE_CHAR,
            Kind::BlockDev(_) => access::MAKE_BLOCK,
            _ => access::MAKE_REG,
        };
        self.landlock(parent.dir, None, made)?;
        walker.require_dir_writable(parent.dir)?;
        // Anyone may make what overlayfs reads as a name that is gone.
        let device = match kind {
            Kind::CharDev(device) => device != DevNumber::NONE,
            _ => matches!(kind, Kind::BlockDev(_)),
        };
        if device && !cred.can(cap::MKNOD) {
            return Err(Errno::EPERM);
        }
        match kind {
            // The character device 0:0 is how overlayfs says that a file is gone.
            Kind::CharDev(DevNumber::NONE) => {}
            Kind::CharDev(device) => self.group_lets(FileType::CharDev, device, MKNOD)?,
            Kind::BlockDev(device) => self.group_lets(FileType::BlockDev, device, MKNOD)?,
            _ => {}
        }
        let dir = Vfs::stored(parent.dir)?;
        let perm = self.masked(a.mode & 0o7777);
        let name = name.to_vec();
        let now = self.now();
        let id = self.vfs.create(dir, name, kind, perm, &cred, now)?;
        // A named pipe that had this inode before it is not this one.
        let id = self.vfs.canon(id);
        self.vfs.fifos.remove(&id);
        Ok(0)
    }

    pub(super) fn unlinkat(&mut self, a: UnlinkatArgs<'_>) -> SysResult {
        let removedir = a.flags.has(at::AT_REMOVEDIR);
        let parent = self.walk_at(a.dirfd, a.path.as_bytes(), &mut 0)?;
        let name = match (&parent.last, removedir) {
            (Last::Name(name), _) => name.clone(),
            (Last::Dot, true) => return Err(Errno::EINVAL),
            (Last::DotDot, true) => return Err(Errno::ENOTEMPTY),
            (Last::Root, true) => return Err(Errno::EBUSY),
            (Last::Dot | Last::DotDot | Last::Root, false) => return Err(Errno::EISDIR),
        };
        self.vfs.require_writable_mount(parent.dir)?;
        let walker = self.walker();
        let victim = walker.entry(parent.dir, &name).ok_or(Errno::ENOENT)?;
        let is_dir = walker.attr(victim).is_dir();
        if !removedir && parent.trailing_slash {
            return Err(if is_dir {
                Errno::EISDIR
            } else {
                Errno::ENOTDIR
            });
        }
        if let Vnode::Proc(_, crate::vfs::ProcNode::Cgroup(group, crate::vfs::CgFile::Dir)) = victim
        {
            return self.cgroup_rmdir(parent.dir, group, removedir);
        }
        if let Vnode::Proc(_, crate::vfs::ProcNode::Queue(ns, _)) = victim
            && !removedir
        {
            let name = parent.name().unwrap_or_default().to_vec();
            return self.unlink_queue(ns, &name);
        }
        parent.dir.require_stored_dir()?;
        // Asked for what the call is to remove, whatever is there.
        let removed = if removedir {
            access::REMOVE_DIR
        } else {
            access::REMOVE_FILE
        };
        self.landlock(parent.dir, None, removed)?;
        walker.require_may_delete(parent.dir, victim)?;
        match (removedir, is_dir) {
            (true, false) => return Err(Errno::ENOTDIR),
            (false, true) => return Err(Errno::EISDIR),
            _ => {}
        }
        let dir = Vfs::stored(parent.dir)?;
        let victim = Vfs::stored(victim)?;
        if self.vfs.is_mountpoint(Vnode::Inode(victim)) {
            return Err(Errno::EBUSY);
        }
        if is_dir && !self.vfs.dir_is_empty(victim) {
            return Err(Errno::ENOTEMPTY);
        }
        let now = self.now();
        self.vfs.remove_entry(dir, &name, now)?;
        Ok(0)
    }

    pub(super) fn renameat2(&mut self, a: Renameat2Args<'_>) -> SysResult {
        let old = self.walk_at(a.olddirfd, a.oldpath.as_bytes(), &mut 0)?;
        let new = self.walk_at(a.newdirfd, a.newpath.as_bytes(), &mut 0)?;
        if self.vfs.mount_of(old.dir) != self.vfs.mount_of(new.dir) {
            return Err(Errno::EXDEV);
        }
        let exchange = a.flags == RenameFlags::Exchange;
        let Some(old_name) = old.name() else {
            return Err(Errno::EBUSY);
        };
        let Some(new_name) = new.name() else {
            return Err(if matches!(a.flags, RenameFlags::NoReplace(_)) {
                Errno::EEXIST
            } else {
                Errno::EBUSY
            });
        };
        self.vfs.require_writable_mount(old.dir)?;
        let walker = self.walker();
        let source = walker.entry(old.dir, old_name).ok_or(Errno::ENOENT)?;
        let target = walker.entry(new.dir, new_name);
        if target.is_none() {
            new.dir.require_creatable()?;
        }
        match (a.flags, target) {
            (RenameFlags::NoReplace(_), Some(_)) => return Err(Errno::EEXIST),
            (RenameFlags::Exchange, None) => return Err(Errno::ENOENT),
            _ => {}
        }
        let source_is_dir = walker.attr(source).is_dir();
        let target_is_dir = target.is_some_and(|target| walker.attr(target).is_dir());
        if exchange && !target_is_dir && new.trailing_slash {
            return Err(Errno::ENOTDIR);
        }
        if !source_is_dir && (old.trailing_slash || (!exchange && new.trailing_slash)) {
            return Err(Errno::ENOTDIR);
        }
        let ancestor = |dir: Vnode, of: Vnode| match (dir.inode(), of.inode()) {
            (Some(dir), Some(of)) => self.vfs.is_ancestor(dir, of),
            _ => false,
        };
        if source_is_dir && ancestor(source, new.dir) {
            return Err(Errno::EINVAL);
        }
        if target_is_dir && target.is_some_and(|target| ancestor(target, old.dir)) {
            return Err(if exchange {
                Errno::EINVAL
            } else {
                Errno::ENOTEMPTY
            });
        }
        let same = target == Some(source);
        if !same {
            old.dir.require_stored_dir()?;
        }
        if self.landlocked() {
            let moved = walker.attr(source).kind;
            let replaced = target.map(|target| walker.attr(target).kind);
            let mut leave = super::landlock::remove(moved);
            let mut enter = super::landlock::make(moved);
            match replaced {
                Some(kind) if exchange => {
                    leave |= super::landlock::make(kind);
                    enter |= super::landlock::remove(kind);
                }
                Some(kind) => enter |= super::landlock::remove(kind),
                None => {}
            }
            if old.dir == new.dir {
                self.landlock(old.dir, None, leave | enter)?;
            } else {
                let mut moves = vec![(source, old.dir, new.dir)];
                if exchange {
                    moves.extend(target.map(|target| (target, new.dir, old.dir)));
                }
                self.landlock_refer(&moves, &[(old.dir, leave), (new.dir, enter)])?;
            }
        }
        if same {
            return Ok(0);
        }
        walker.require_may_delete(old.dir, source)?;
        match target {
            Some(target) => {
                walker.require_may_delete(new.dir, target)?;
                if !exchange {
                    match (source_is_dir, target_is_dir) {
                        (true, false) => return Err(Errno::ENOTDIR),
                        (false, true) => return Err(Errno::EISDIR),
                        _ => {}
                    }
                }
            }
            None => walker.require_dir_writable(new.dir)?,
        }
        if old.dir != new.dir {
            if source_is_dir && !walker.permits(source, MAY_WRITE) {
                return Err(Errno::EACCES);
            }
            if exchange
                && target_is_dir
                && target.is_some_and(|target| !walker.permits(target, MAY_WRITE))
            {
                return Err(Errno::EACCES);
            }
        }
        let (old_dir, new_dir) = (Vfs::stored(old.dir)?, Vfs::stored(new.dir)?);
        let source = Vfs::stored(source)?;
        let target = target.map(Vfs::stored).transpose()?;
        if self.vfs.is_mountpoint(Vnode::Inode(source))
            || target.is_some_and(|target| self.vfs.is_mountpoint(Vnode::Inode(target)))
        {
            return Err(Errno::EBUSY);
        }
        if !exchange && target_is_dir && target.is_some_and(|target| !self.vfs.dir_is_empty(target))
        {
            return Err(Errno::ENOTEMPTY);
        }
        let leaves = RenameFlags::Replace(Whiteout::Leave);
        let leaves = a.flags == leaves || a.flags == RenameFlags::NoReplace(Whiteout::Leave);
        if leaves && self.vfs.overlay(old_dir.mount).is_some() {
            return Err(Errno::EINVAL);
        }
        if self.vfs.fuse_of(old_dir.mount).is_some() {
            if leaves {
                return Err(Errno::EINVAL);
            }
            /// `RENAME_NOREPLACE`.
            const NOREPLACE: u32 = 1;
            let noreplace = matches!(a.flags, RenameFlags::NoReplace(_));
            let flags = if noreplace { NOREPLACE } else { 0 };
            self.vfs.fuse.rename_with(flags);
        }
        let (old_name, new_name) = (old_name.to_vec(), new_name.to_vec());
        let now = self.now();
        let cred = self.fs_cred();
        match a.flags {
            RenameFlags::Exchange => self
                .vfs
                .exchange(old_dir, &old_name, new_dir, &new_name, now)?,
            RenameFlags::Replace(whiteout) | RenameFlags::NoReplace(whiteout) => {
                self.vfs
                    .rename(old_dir, &old_name, new_dir, new_name, now)?;
                if whiteout == Whiteout::Leave {
                    let kind = Kind::CharDev(DevNumber::NONE);
                    self.vfs.create(old_dir, old_name, kind, 0, &cred, now)?;
                }
            }
        }
        Ok(0)
    }

    pub(super) fn symlinkat(&mut self, a: SymlinkatArgs<'_>) -> SysResult {
        let target = nonempty(a.target.as_bytes())?.to_vec();
        let cred = self.fs_cred();
        let parent = self.walk_at(a.newdirfd, a.linkpath.as_bytes(), &mut 0)?;
        let name = self.creatable_name(&parent.last, parent.dir, parent.trailing_slash)?;
        self.landlock(parent.dir, None, access::MAKE_SYM)?;
        self.walker().require_dir_writable(parent.dir)?;
        let dir = Vfs::stored(parent.dir)?;
        let now = self.now();
        self.vfs
            .create(dir, name, Kind::Symlink(target), 0o777, &cred, now)?;
        Ok(0)
    }

    /// The name a non-directory may be created under: `EEXIST` when taken, `ENOENT` for a trailing slash.
    fn creatable_name(
        &self,
        last: &Last,
        dir: Vnode,
        trailing_slash: bool,
    ) -> Result<Vec<u8>, Errno> {
        let Last::Name(name) = last else {
            return Err(Errno::EEXIST);
        };
        if self.walker().entry(dir, name).is_some() {
            return Err(Errno::EEXIST);
        }
        if trailing_slash {
            return Err(Errno::ENOENT);
        }
        self.vfs.require_writable_mount(dir)?;
        dir.require_creatable()?;
        Ok(name.clone())
    }

    pub(super) fn readlinkat(&mut self, a: ReadlinkatArgs<'_>) -> SysResult {
        if a.buf.is_empty() {
            return Err(Errno::EINVAL);
        }
        let empty_path = a.dirfd != DirFd::Cwd;
        let node = self.resolve_or_empty(a.dirfd, a.path.as_bytes(), empty_path, Follow::No)?;
        let walker = self.walker();
        let target = match walker.link(node).ok_or(Errno::EINVAL)?? {
            Link::Path(target) => target,
            Link::Jump(node) => walker.shown_path(node),
        };
        if target.len() >= limits::PATH_MAX {
            return Err(Errno::ENAMETOOLONG);
        }
        let n = target.len().min(a.buf.len());
        a.buf[..n].copy_from_slice(&target[..n]);
        Ok(count(n))
    }

    pub(super) fn linkat(&mut self, a: LinkatArgs<'_>) -> SysResult {
        let follow = follow_unless(!a.flags.has(at::AT_SYMLINK_FOLLOW));
        let source = self.resolve_or_empty(
            a.olddirfd,
            a.oldpath.as_bytes(),
            a.flags.has(at::AT_EMPTY_PATH),
            follow,
        )?;
        // Where the file is linked from, for a Landlock domain: by its name when it has one.
        let source_dir = match a.oldpath.as_bytes() {
            [] => None,
            path if self.landlocked() => self.locate_at(a.olddirfd, path, follow)?.1,
            _ => None,
        };
        let parent = self.walk_at(a.newdirfd, a.newpath.as_bytes(), &mut 0)?;
        let name = self.creatable_name(&parent.last, parent.dir, parent.trailing_slash)?;
        if self.vfs.mount_of(source) != self.vfs.mount_of(parent.dir) {
            return Err(Errno::EXDEV);
        }
        self.vfs.require_writable_mount(parent.dir)?;
        self.may_link(source)?;
        let walker = self.walker();
        let attr = walker.attr(source);
        if self.landlocked() {
            let made = super::landlock::make(attr.kind);
            let from = source_dir.or_else(|| {
                let (dir, _) = self.vfs.links(source.inode()?).into_iter().next()?;
                Some(Vnode::Inode(dir))
            });
            match from {
                Some(from) if from != parent.dir => self.landlock_refer(
                    &[(source, from, parent.dir)],
                    &[(from, 0), (parent.dir, made)],
                )?,
                _ => self.landlock(parent.dir, None, made)?,
            }
        }
        walker.require_dir_writable(parent.dir)?;
        if attr.is_dir() {
            return Err(Errno::EPERM);
        }
        self.vfs
            .require_unflagged(source, flag::IMMUTABLE | flag::APPEND)?;
        let dir = Vfs::stored(parent.dir)?;
        let source = source.inode().ok_or(Errno::EPERM)?;
        let now = self.now();
        self.vfs.link(dir, name, source, now)?;
        Ok(0)
    }

    /// `protected_hardlinks`: of another's file, which one could not keep after its owner
    /// removed it, there is a link only when it is plain and one may read and write it.
    fn may_link(&self, source: Vnode) -> Result<(), Errno> {
        let (walker, cred) = (self.walker(), self.fs_cred());
        let attr = walker.attr(source);
        let runs_as_group = attr.perm & 0o2010 == 0o2010;
        let plain =
            attr.kind == FileType::Regular && attr.perm & mode::S_ISUID == 0 && !runs_as_group;
        if cred.owns(attr.uid) || (plain && walker.permits(source, MAY_READ | MAY_WRITE)) {
            Ok(())
        } else {
            Err(Errno::EPERM)
        }
    }

    /// `faccessat` and, with `flags`, `faccessat2`.
    pub(super) fn faccessat(
        &mut self,
        dirfd: DirFd,
        path: &[u8],
        mode: AccessMode,
        flags: Option<AtFlags>,
    ) -> SysResult {
        let has = |flag| flags.is_some_and(|flags| flags.has(flag));
        // Without `AT_EACCESS` the question is what the real user may do, on the way to the
        // file as well: the check runs as that user, as Linux runs it under other credentials.
        let cred = self.cred();
        if !has(at::AT_EACCESS) {
            *self.cred_mut() = cred.real();
        }
        let real = self.fs_cred();
        if !self.vfs.fuse.idle() {
            self.vfs.fuse.act_as(real.uid, real.gid);
        }
        let allowed = self
            .resolve_or_empty(
                dirfd,
                path,
                has(at::AT_EMPTY_PATH),
                follow_unless(has(at::AT_SYMLINK_NOFOLLOW)),
            )
            .and_then(|node| {
                let kept_there = matches!(
                    self.walker().attr(node).kind,
                    FileType::Regular | FileType::Directory | FileType::Symlink
                );
                if kept_there && mode.bits() & MAY_WRITE != 0 {
                    self.vfs.require_writable_mount(node)?;
                    self.vfs.require_unflagged(node, flag::IMMUTABLE)?;
                }
                if !self.walker().permits(node, mode.bits()) {
                    return Err(Errno::EACCES);
                }
                // Nothing on a `noexec` mount is run, whatever its mode says.
                if mode.bits() & MAY_EXEC != 0
                    && self.walker().attr(node).kind == FileType::Regular
                    && self.vfs.mount_entry(self.vfs.mount_of(node)).flags
                        & crate::abi::statfs::ST_NOEXEC
                        != 0
                {
                    return Err(Errno::EACCES);
                }
                self.ask_access(node, mode.bits())?;
                let attr = self.walker().attr(node);
                self.group_lets_open(attr.kind, attr.rdev, mode.bits())?;
                Ok(0)
            });
        *self.cred_mut() = cred;
        allowed
    }

    pub(super) fn fchmodat(&mut self, a: FchmodatArgs<'_>) -> SysResult {
        let node = self.resolve_at(a.dirfd, a.path.as_bytes(), Follow::Yes)?;
        self.chmod_node(node, a.mode)
    }

    /// `fchmodat2`: `fchmodat` that can take a descriptor alone, and not follow a link. The
    /// mode of a link itself is not kept.
    pub(super) fn fchmodat2(&mut self, a: Fchmodat2Args<'_>) -> SysResult {
        let node = self.resolve_or_empty(
            a.dirfd,
            a.path.as_bytes(),
            a.flags.has(at::AT_EMPTY_PATH),
            follow_unless(a.flags.has(at::AT_SYMLINK_NOFOLLOW)),
        )?;
        if self.walker().attr(node).kind == FileType::Symlink {
            return Err(Errno::EOPNOTSUPP);
        }
        self.chmod_node(node, a.mode)
    }

    pub(super) fn fchownat(&mut self, a: FchownatArgs<'_>) -> SysResult {
        let node = self.resolve_or_empty(
            a.dirfd,
            a.path.as_bytes(),
            a.flags.has(at::AT_EMPTY_PATH),
            follow_unless(a.flags.has(at::AT_SYMLINK_NOFOLLOW)),
        )?;
        self.chown_node(node, a.owner, a.group)
    }

    pub(super) fn utimensat(&mut self, a: UtimensatArgs<'_>) -> SysResult {
        let omitted =
            |times: [Timespec; 2]| times.iter().all(|time| time.tv_nsec == utime::UTIME_OMIT);
        // Nothing is to change: the file is not even looked for.
        if a.times.is_some_and(omitted) {
            return Ok(0);
        }
        let times = match a.times {
            Some(times) if times.iter().any(|time| !nsec_valid(time.tv_nsec)) => {
                return Err(Errno::EINVAL);
            }
            Some(times) if times.iter().all(|time| time.tv_nsec == utime::UTIME_NOW) => None,
            other => other,
        };
        let follow = follow_unless(a.flags.has(at::AT_SYMLINK_NOFOLLOW));
        let node = match a.path {
            None if a.dirfd == DirFd::Cwd => return Err(Errno::EFAULT),
            // Flags are for a name, and there is none.
            None if a.flags.has(at::AT_SYMLINK_NOFOLLOW) || a.flags.has(at::AT_EMPTY_PATH) => {
                return Err(Errno::EINVAL);
            }
            None => match a.dirfd {
                DirFd::Fd(fd) => self.file(fd)?.kind.vnode(),
                DirFd::Cwd => unreachable!("refused above"),
            },
            Some(path) => self.resolve_or_empty(
                a.dirfd,
                path.as_bytes(),
                a.flags.has(at::AT_EMPTY_PATH),
                follow,
            )?,
        };
        if matches!(node, Vnode::Inode(_)) {
            self.vfs.require_writable_mount(node)?;
            // Of an append-only file the times may only become now.
            let against = if times.is_some() { flag::APPEND } else { 0 };
            self.vfs
                .require_unflagged(node, flag::IMMUTABLE | against)?;
        }
        let walker = self.walker();
        self.require_admitted(node)?;
        let left = self.is_left_to_server(node);
        let owner = left || self.fs_cred().owns(walker.attr(node).uid);
        match times {
            Some(_) if !owner => return Err(Errno::EPERM),
            None if !owner && !walker.permits(node, MAY_WRITE) => return Err(Errno::EACCES),
            _ => {}
        }
        let Vnode::Inode(id) = node else {
            return Err(Errno::EPERM);
        };
        let now = self.now();
        let [atime, mtime] = times.unwrap_or(
            [Timespec {
                tv_sec: 0,
                tv_nsec: utime::UTIME_NOW,
            }; 2],
        );
        let (atime, mtime) = (pick(atime, now), pick(mtime, now));
        let stored = |time: Timespec| crate::storage::Timespec {
            sec: time.tv_sec,
            nsec: u32::try_from(time.tv_nsec).expect("checked by nsec_valid"),
        };
        let set = crate::storage::SetAttr {
            atime: atime.map(stored),
            mtime: mtime.map(stored),
            ..crate::storage::SetAttr::default()
        };
        self.vfs.copy_up(id, now)?;
        self.vfs.set_attr(id, set, now);
        self.vfs.fuse.settled()?;
        let mask = match (atime.is_some(), mtime.is_some()) {
            (true, true) => inotify::IN_ATTRIB,
            (true, false) => inotify::IN_ACCESS,
            (false, _) => inotify::IN_MODIFY,
        };
        self.vfs.notify_path(node, mask);
        Ok(0)
    }

    pub(super) fn chdir(&mut self, path: &[u8]) -> SysResult {
        let node = self.resolve_at(DirFd::Cwd, path, Follow::Yes)?;
        let walker = self.walker();
        if !walker.attr(node).is_dir() {
            return Err(Errno::ENOTDIR);
        }
        if !walker.permits(node, MAY_EXEC) {
            return Err(Errno::EACCES);
        }
        self.ask_access(node, MAY_EXEC)?;
        self.set_cwd(node);
        Ok(0)
    }

    /// Makes a directory the `/` of the caller and of the processes it starts from then on.
    /// The working directory stays where it is, as on Linux, and so do open descriptors.
    pub(super) fn chroot(&mut self, path: &[u8]) -> SysResult {
        let node = self.resolve_at(DirFd::Cwd, path, Follow::Yes)?;
        let walker = self.walker();
        if !walker.attr(node).is_dir() {
            return Err(Errno::ENOTDIR);
        }
        if !walker.permits(node, MAY_EXEC) {
            return Err(Errno::EACCES);
        }
        self.ask_access(node, MAY_EXEC)?;
        if !self.cred().can_here(cap::SYS_CHROOT) {
            return Err(Errno::EPERM);
        }
        self.set_root(node);
        Ok(0)
    }
}

fn nsec_valid(nsec: i64) -> bool {
    (0..1_000_000_000).contains(&nsec) || nsec == utime::UTIME_NOW || nsec == utime::UTIME_OMIT
}

fn pick(time: Timespec, now: Timespec) -> Option<Timespec> {
    match time.tv_nsec {
        utime::UTIME_OMIT => None,
        utime::UTIME_NOW => Some(now),
        _ => Some(time),
    }
}
