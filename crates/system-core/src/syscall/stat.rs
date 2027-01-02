//! Metadata: `stat`, `statx`, `statfs`, and the ownership and mode rules of `setattr`.

use super::{Cx, Require, SysResult, follow_unless};
use crate::abi::{
    DirFd, Errno, Mode, NewfstatatArgs, Stat, Statfs, Statx, StatxArgs, Timespec, at, inotify,
    mode, statx,
};
use crate::task::caps::cap;
use crate::task::cgroup::Owner;
use crate::vfs::{AnonNode, Follow, Fs, MountId, ProcNode, Vnode, flag};

/// Ownership and mode of a node, as `chmod` and `chown` check them.
#[derive(Clone, Copy)]
struct Meta {
    uid: u32,
    gid: u32,
    perm: u32,
    dir: bool,
}

/// `ST_VALID`: Linux sets it in every `statfs` result.
const ST_VALID: i64 = 0x20;

/// Page size `statfs` reports block counts in.
const PAGE: u64 = 4096;

impl Cx<'_> {
    pub(super) fn stat_node(&self, node: Vnode) -> Stat {
        let attr = self.walker().attr_with_blocks(node);
        let mut stat = attr.stat(self.vfs.device(node));
        (stat.st_uid, stat.st_gid) = (self.uid_out(attr.uid), self.gid_out(attr.gid));
        stat
    }

    pub(super) fn newfstatat(&mut self, a: NewfstatatArgs<'_>) -> SysResult {
        let node = self.resolve_or_empty(
            a.dirfd,
            a.path.as_bytes(),
            a.flags.has(at::AT_EMPTY_PATH),
            follow_unless(a.flags.has(at::AT_SYMLINK_NOFOLLOW)),
        )?;
        self.look_at(node, false)?;
        self.stat_node(node).encode(a.statbuf);
        Ok(0)
    }

    pub(super) fn statx(&mut self, a: StatxArgs<'_>) -> SysResult {
        let empty_path = a.flags.has(at::AT_EMPTY_PATH);
        let follow = follow_unless(a.flags.has(at::AT_SYMLINK_NOFOLLOW));
        let node = match a.path {
            None if empty_path => self.dirfd_node(a.dirfd, Require::Any)?,
            None => return Err(Errno::EFAULT),
            Some(path) => self.resolve_or_empty(a.dirfd, path.as_bytes(), empty_path, follow)?,
        };
        self.look_at(node, a.flags.has(at::AT_STATX_FORCE_SYNC))?;
        let attr = self.walker().attr_with_blocks(node);
        let mount = self.vfs.mount_entry(attr.mount);
        let stored =
            mount.fs.is_image() || matches!(mount.fs, Fs::Memfs(_) | Fs::Devtmpfs | Fs::Bpf);
        let stored = stored || mount.fs == Fs::Overlay;
        let dev = self.vfs.device(node);
        let requested = a.mask.bits();
        let mut mask = statx::STATX_BASIC_STATS | statx::STATX_MNT_ID;
        // Either of the two ids, in the one field there is.
        let mut number = crate::vfs::Vfs::mount_number(attr.mount);
        if requested & statx::STATX_MNT_ID_UNIQUE != 0 {
            number += crate::vfs::Vfs::UNIQUE;
            mask = mask & !statx::STATX_MNT_ID | statx::STATX_MNT_ID_UNIQUE;
        }
        if stored && requested & statx::STATX_BTIME != 0 {
            mask |= statx::STATX_BTIME;
        }
        if stored && requested & (statx::STATX_MTIME | statx::STATX_CTIME) == 0 {
            mask &= !(statx::STATX_MTIME | statx::STATX_CTIME);
        }
        let mut attributes_mask = u64::from(statx::STATX_ATTR_MOUNT_ROOT) | AUTOMOUNT | DAX;
        if stored {
            attributes_mask |= u64::from(
                statx::STATX_ATTR_APPEND | statx::STATX_ATTR_IMMUTABLE | statx::STATX_ATTR_NODUMP,
            );
        }
        if matches!(mount.fs, Fs::Ext(_)) {
            attributes_mask |= EXT_ATTRIBUTES;
        }
        let mut attributes = if mount.root == node {
            u64::from(statx::STATX_ATTR_MOUNT_ROOT)
        } else {
            0
        };
        // `STATX_ATTR_*` are the inode flags of the same names.
        attributes |= u64::from(
            self.inode_flags(node).unwrap_or(0)
                & (flag::IMMUTABLE | flag::APPEND | flag::NODUMP | COMPRESSED),
        );
        let stamp = |time: Timespec| {
            (
                time.tv_sec,
                u32::try_from(time.tv_nsec).expect("nanoseconds fit in u32"),
            )
        };
        let (stx_atime_sec, stx_atime_nsec) = stamp(attr.atime);
        let (stx_mtime_sec, stx_mtime_nsec) = stamp(attr.mtime);
        let (stx_ctime_sec, stx_ctime_nsec) = stamp(attr.ctime);
        let (stx_btime_sec, stx_btime_nsec) = if mask & statx::STATX_BTIME != 0 {
            stamp(attr.btime)
        } else {
            (0, 0)
        };
        Statx {
            stx_mask: mask,
            stx_blksize: attr.blksize,
            stx_attributes: attributes,
            stx_nlink: attr.nlink,
            stx_uid: self.uid_out(attr.uid),
            stx_gid: self.gid_out(attr.gid),
            stx_mode: u16::try_from(attr.kind.mode() | attr.perm).expect("modes fit in u16"),
            stx_ino: attr.ino,
            stx_size: attr.size,
            stx_blocks: attr.blocks,
            stx_attributes_mask: attributes_mask,
            stx_atime_sec,
            stx_atime_nsec,
            stx_btime_sec,
            stx_btime_nsec,
            stx_ctime_sec,
            stx_ctime_nsec,
            stx_mtime_sec,
            stx_mtime_nsec,
            stx_rdev_major: attr.rdev.major,
            stx_rdev_minor: attr.rdev.minor,
            stx_dev_major: dev.major,
            stx_dev_minor: dev.minor,
            stx_mnt_id: number,
            stx_dio_mem_align: 0,
            stx_dio_offset_align: 0,
        }
        .encode(a.statxbuf);
        Ok(0)
    }

    pub(super) fn statfs(&mut self, path: &[u8], out: &mut [u8]) -> SysResult {
        let node = self.resolve_at(DirFd::Cwd, path, Follow::Yes)?;
        self.statfs_node(node).encode(out);
        Ok(0)
    }

    pub(super) fn statfs_node(&self, node: Vnode) -> Statfs {
        let id = self.vfs.mount_of(node);
        let mount = self.vfs.mount_entry(id);
        let fsid = [
            i32::try_from(mount.dev.encode()).expect("small device numbers"),
            0,
        ];
        let f_type = mount.fs.statfs_kind().0;
        let sealed = if self.vfs.is_sealed(id) {
            crate::abi::statfs::ST_RDONLY
        } else {
            0
        };
        let (blocks, used_blocks, files, used_files) = match mount.fs {
            Fs::Proc | Fs::Sysfs | Fs::Cgroup2 | Fs::Mqueue | Fs::Bpf => (0, 0, 0, 0),
            Fs::Pipefs | Fs::AnonInodefs | Fs::Sockfs | Fs::Nsfs => (0, 0, 0, 0),
            Fs::Memfs(_) | Fs::Devtmpfs => return self.statfs_memory(id, f_type, fsid, sealed),
            // The room is that of the layer that is written.
            Fs::Overlay => {
                let base = self.vfs.overlay_base(id).expect("an overlay has a layer");
                let base = self.statfs_node(Vnode::Inode(base));
                let (used, files) = (base.f_blocks - base.f_bfree, base.f_files - base.f_ffree);
                (base.f_blocks, used, base.f_files, files)
            }
            Fs::Fuse { .. } => return self.statfs_served(id, f_type, fsid, sealed),
            Fs::Ext(_) if let Some(space) = self.vfs.space(id) => {
                let size = i64::try_from(space.block).expect("at most 64 KiB");
                return Statfs {
                    f_type,
                    f_bsize: size,
                    f_blocks: space.blocks,
                    f_bfree: space.free,
                    f_bavail: space.available,
                    f_files: space.inodes,
                    f_ffree: space.free_inodes,
                    f_fsid: fsid,
                    f_namelen: 255,
                    f_frsize: size,
                    f_flags: mount.flags | sealed | ST_VALID,
                };
            }
            // An image is full: what it holds is all it will hold.
            Fs::Ext(_) | Fs::Squashfs => {
                let used = self.vfs.used_bytes(id).div_ceil(PAGE);
                let files = self.vfs.inode_count(id);
                (used, used, files, files)
            }
        };
        Statfs {
            f_type,
            f_bsize: PAGE.cast_signed(),
            f_blocks: blocks,
            f_bfree: blocks.saturating_sub(used_blocks),
            f_bavail: blocks.saturating_sub(used_blocks),
            f_files: files,
            f_ffree: files.saturating_sub(used_files),
            f_fsid: fsid,
            f_namelen: 255,
            f_frsize: PAGE.cast_signed(),
            f_flags: mount.flags | sealed | ST_VALID,
        }
    }

    /// Of a filesystem in memory, or of the one the host stores, whose end the kernel does not
    /// know and which is as large as the memory.
    fn statfs_memory(&self, id: MountId, f_type: i64, fsid: [i32; 2], sealed: i64) -> Statfs {
        let usual = self.vfs.memory.limits();
        let limits = self.vfs.limits(id);
        let of = limits.unwrap_or(usual);
        let used = self.vfs.used_bytes(id).div_ceil(PAGE);
        let inodes = self.vfs.inode_count(id);
        let pool = &self.vfs.memory.pool;
        // No more is free than there is memory for, whatever the limit: the others may have it.
        let most = if limits.is_some() {
            pool.left() / PAGE
        } else {
            u64::MAX
        };
        // The root of a machine without storage has all there is. As on Linux, a tmpfs without
        // a limit says nothing.
        let root = id == crate::vfs::Vfs::ROOT_MOUNT;
        let whole = if root { pool.most() / PAGE } else { 0 };
        let (blocks, files) = (of.blocks.unwrap_or(whole), of.inodes.unwrap_or(whole));
        let free = blocks.saturating_sub(used).min(most);
        Statfs {
            f_type,
            f_bsize: PAGE.cast_signed(),
            f_blocks: blocks,
            f_bfree: free,
            f_bavail: free,
            f_files: files,
            f_ffree: files.saturating_sub(inodes),
            f_fsid: fsid,
            f_namelen: 255,
            f_frsize: PAGE.cast_signed(),
            f_flags: self.vfs.mount_entry(id).flags | sealed | ST_VALID,
        }
    }

    pub(super) fn chmod_node(&mut self, node: Vnode, mode: Mode) -> SysResult {
        let now = self.now();
        let cred = self.fs_cred();
        let meta = self.meta(node)?;
        let left = self.is_left_to_server(node);
        if !cred.owns(meta.uid) && !left {
            return Err(Errno::EPERM);
        }
        // A file sealed with F_SEAL_EXEC keeps its execute bits as they are.
        let sealed = self.vfs.canon_node(node).inode();
        let sealed = sealed.and_then(|file| self.vfs.seals.get(&file));
        if sealed.is_some_and(|seals| seals & crate::abi::fcntl::F_SEAL_EXEC != 0)
            && (mode.bits() ^ meta.perm) & 0o111 != 0
        {
            return Err(Errno::EPERM);
        }
        // A file is not given to run as a group its owner is not in.
        let foreign = !cred.in_group(meta.gid) && !cred.can_over(meta.uid, meta.gid, cap::FSETID);
        let perm = if foreign && !left {
            mode.bits() & !mode::S_ISGID
        } else {
            mode.bits()
        };
        self.copy_up(node)?;
        self.set_meta(node, perm, None, None, now)?;
        self.vfs.fuse.settled()?;
        self.vfs.notify_path(node, inotify::IN_ATTRIB);
        Ok(0)
    }

    pub(super) fn chown_node(
        &mut self,
        node: Vnode,
        owner: Option<u32>,
        group: Option<u32>,
    ) -> SysResult {
        let (owner, group) = (self.uid_in(owner)?, self.gid_in(group)?);
        let now = self.now();
        let cred = self.fs_cred();
        let meta = self.meta(node)?;
        // Root gives a file to anyone; an owner keeps it and moves it among its own groups.
        let left = self.is_left_to_server(node);
        let root = left || cred.can_over(meta.uid, meta.gid, cap::CHOWN);
        let is_owner = left || cred.owns(meta.uid);
        if owner.is_some_and(|uid| !root && (!is_owner || uid != meta.uid)) {
            return Err(Errno::EPERM);
        }
        if group.is_some_and(|gid| !root && (!is_owner || (gid != meta.gid && !cred.in_group(gid))))
        {
            return Err(Errno::EPERM);
        }
        let mut perm = meta.perm;
        if !meta.dir {
            perm &= !mode::S_ISUID;
            let in_group = cred.in_group(meta.gid);
            if perm & mode::S_ISGID != 0 && (perm & 0o010 != 0 || !in_group) {
                perm &= !mode::S_ISGID;
            }
        }
        if perm != meta.perm && !is_owner {
            return Err(Errno::EPERM);
        }
        self.copy_up(node)?;
        if !meta.dir {
            self.drop_file_caps(node);
        }
        self.set_meta(node, perm, owner, group, now)?;
        self.vfs.fuse.settled()?;
        if owner.is_some() || group.is_some() {
            self.vfs.notify_path(node, inotify::IN_ATTRIB);
        }
        Ok(0)
    }

    /// Makes sure that `node` may be changed: [`crate::vfs::Vfs::copy_up`].
    pub(super) fn copy_up(&mut self, node: Vnode) -> Result<(), Errno> {
        let now = self.now();
        match node {
            Vnode::Inode(id) => self.vfs.copy_up(id, now),
            _ => Ok(()),
        }
    }

    /// The fields `chmod` and `chown` check; `/proc` refuses with `EPERM` and the anon inode
    /// with `EOPNOTSUPP`.
    fn meta(&self, node: Vnode) -> Result<Meta, Errno> {
        if matches!(node, Vnode::Inode(_)) {
            self.vfs.require_writable_mount(node)?;
            self.vfs
                .require_unflagged(node, flag::IMMUTABLE | flag::APPEND)?;
        }
        let (uid, gid, perm, dir) = match node {
            Vnode::Inode(id) => {
                self.require_admitted(node)?;
                let attr = self.vfs.inode_attr(id);
                (attr.uid, attr.gid, attr.perm, attr.is_dir())
            }
            Vnode::Anon(AnonNode::Pipe(ino)) => {
                let inode = self.vfs.pipe_inode(ino);
                (inode.uid, inode.gid, inode.perm, false)
            }
            Vnode::Anon(AnonNode::Socket(ino)) => {
                let inode = self.vfs.socket_inode(ino);
                (inode.uid, inode.gid, inode.perm, false)
            }
            Vnode::Anon(AnonNode::Inode(_) | AnonNode::Ns(..) | AnonNode::Root) => {
                return Err(Errno::EOPNOTSUPP);
            }
            Vnode::Proc(_, ProcNode::Cgroup(..)) => {
                self.vfs.require_writable_mount(node)?;
                let attr = self.walker().attr(node);
                (attr.uid, attr.gid, attr.perm, attr.is_dir())
            }
            Vnode::Proc(..) => return Err(Errno::EPERM),
        };
        Ok(Meta {
            uid,
            gid,
            perm,
            dir,
        })
    }

    /// A file that changed hands or content gives no capabilities to who runs it.
    fn drop_file_caps(&mut self, node: Vnode) {
        let Vnode::Inode(id) = node else {
            return;
        };
        if self.vfs.file_caps(id).is_some() {
            let now = self.now();
            let name = crate::task::caps::FileCaps::NAME;
            // The file is its filesystem's own by now, so that nothing is left to fail.
            let gone = self.vfs.set_xattr(id, name, None, now);
            debug_assert!(gone.is_ok(), "the file was copied up");
        }
    }

    /// A file whose content changed gives no ids to who runs it, as Linux `file_remove_privs`
    /// has it: the set-user-ID bit goes, and the set-group-ID bit of a file its group can
    /// execute. A process with `CAP_FSETID` leaves them. The capabilities go whoever it was.
    pub(super) fn drop_file_privilege(&mut self, file: crate::vfs::InodeId) {
        self.drop_file_caps(Vnode::Inode(file));
        let attr = self.vfs.inode_attr(file);
        let perm = attr.perm;
        let group = mode::S_ISGID | 0o010;
        let mut kept = perm & !mode::S_ISUID;
        if perm & group == group {
            kept &= !mode::S_ISGID;
        }
        if kept == perm || self.fs_cred().can_over(attr.uid, attr.gid, cap::FSETID) {
            return;
        }
        let now = self.now();
        // An image whose inode cannot be written was not written to either.
        let _ = self.set_meta(Vnode::Inode(file), kept, None, None, now);
    }

    /// Sets the mode bits and, when given, the group of a node [`Cx::meta`] accepted, and
    /// stamps its `ctime`.
    fn set_meta(
        &mut self,
        node: Vnode,
        perm: u32,
        uid: Option<u32>,
        gid: Option<u32>,
        now: Timespec,
    ) -> Result<(), Errno> {
        match node {
            Vnode::Inode(id) => {
                // A server is told of what changes, and of nothing else.
                let same = (uid.is_some() || gid.is_some())
                    && self.vfs.fuse_of(id.mount).is_some()
                    && self.vfs.inode_attr(id).perm == perm;
                let set = crate::storage::SetAttr {
                    perm: (!same).then_some(perm),
                    uid,
                    gid,
                    ..crate::storage::SetAttr::default()
                };
                self.vfs.set_attr(id, set, now)?;
            }
            Vnode::Anon(AnonNode::Pipe(ino)) => {
                let inode = self.vfs.pipe_inode_mut(ino);
                inode.perm = perm;
                inode.uid = uid.unwrap_or(inode.uid);
                inode.gid = gid.unwrap_or(inode.gid);
                inode.ctime = now;
            }
            Vnode::Anon(AnonNode::Socket(ino)) => {
                let inode = self.vfs.socket_inode_mut(ino);
                inode.perm = perm;
                inode.uid = uid.unwrap_or(inode.uid);
                inode.gid = gid.unwrap_or(inode.gid);
                inode.ctime = now;
            }
            Vnode::Proc(_, ProcNode::Cgroup(group, file)) => {
                let was = self.walker().attr(node);
                let owner = Owner {
                    uid: uid.unwrap_or(was.uid),
                    gid: gid.unwrap_or(was.gid),
                    perm,
                };
                if let Some(group) = self.tasks.cgroups.get_mut(group) {
                    group.owners.insert(file.ordinal(), owner);
                }
            }
            Vnode::Anon(AnonNode::Inode(_) | AnonNode::Ns(..) | AnonNode::Root)
            | Vnode::Proc(..) => {
                unreachable!("meta refuses these nodes")
            }
        }
        Ok(())
    }
}

/// `STATX_ATTR_COMPRESSED` and `STATX_ATTR_ENCRYPTED`, which ext2 and ext4 list.
const EXT_ATTRIBUTES: u64 = COMPRESSED as u64 | 0x800;
/// Nothing is compressed by ext4 either: the flag is kept and shown.
const COMPRESSED: u32 = 0x4;
/// `STATX_ATTR_AUTOMOUNT`, which Linux lists in every attributes mask.
const AUTOMOUNT: u64 = 0x1000;
/// `STATX_ATTR_DAX`, which Linux lists in every attributes mask.
const DAX: u64 = 0x0020_0000;
