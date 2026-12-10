//! Metadata: `stat`, `statx`, `statfs`, and the ownership and mode rules of `setattr`.

use super::{Cx, Require, SysResult, follow_unless};
use crate::abi::{
    DirFd, Errno, Mode, NewfstatatArgs, Stat, Statfs, Statx, StatxArgs, Timespec, at, magic, mode,
    statfs, statx,
};
use crate::vfs::{Backing, Follow, Fs, Vnode};

/// `ST_VALID`: Linux sets it in every `statfs` result.
const ST_VALID: i64 = 0x20;

/// Page size `statfs` reports block counts in.
const PAGE: u64 = 4096;

impl Cx<'_> {
    pub(super) fn stat_node(&self, node: Vnode) -> Stat {
        let attr = self.walker().attr(node);
        attr.stat(self.vfs.mount_entry(attr.mount).dev)
    }

    pub(super) fn newfstatat(&mut self, a: NewfstatatArgs<'_>) -> SysResult {
        let node = self.resolve_or_empty(
            a.dirfd,
            a.path.as_bytes(),
            a.flags.has(at::AT_EMPTY_PATH),
            follow_unless(a.flags.has(at::AT_SYMLINK_NOFOLLOW)),
        )?;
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
        let attr = self.walker().attr(node);
        let mount = self.vfs.mount_entry(attr.mount);
        let stored = matches!(mount.fs, Fs::Memfs(_) | Fs::Devtmpfs);
        let requested = a.mask.bits();
        let mut mask = statx::STATX_BASIC_STATS | statx::STATX_MNT_ID;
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
        let attributes = if mount.root == node {
            u64::from(statx::STATX_ATTR_MOUNT_ROOT)
        } else {
            0
        };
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
            stx_uid: attr.uid,
            stx_gid: attr.gid,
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
            stx_dev_major: mount.dev.major,
            stx_dev_minor: mount.dev.minor,
            stx_mnt_id: u64::from(mount.dev.minor),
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
        let (f_type, f_flags) = match mount.fs {
            Fs::Proc => (
                magic::PROC_SUPER_MAGIC,
                statfs::ST_NOSUID | statfs::ST_NODEV | statfs::ST_NOEXEC | statfs::ST_RELATIME,
            ),
            Fs::Memfs(Backing::Storage) => (magic::TMPFS_MAGIC, statfs::ST_RELATIME),
            Fs::Memfs(Backing::Memory) | Fs::Devtmpfs => (
                magic::TMPFS_MAGIC,
                statfs::ST_NOSUID | statfs::ST_NODEV | statfs::ST_RELATIME,
            ),
            Fs::Pipefs => (magic::PIPEFS_MAGIC, 0),
            Fs::AnonInodefs => (magic::ANON_INODE_FS_MAGIC, 0),
        };
        let (blocks, used_blocks, files, used_files) = match mount.fs {
            Fs::Proc | Fs::Pipefs | Fs::AnonInodefs => (0, 0, 0, 0),
            Fs::Memfs(_) | Fs::Devtmpfs => {
                let blocks = self.host.memory_bytes() / 2 / PAGE;
                let used = self.vfs.used_bytes(id).div_ceil(PAGE);
                (blocks, used, blocks, self.vfs.inode_count(id))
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
            f_flags: f_flags | ST_VALID,
        }
    }

    pub(super) fn chmod_node(&mut self, node: Vnode, mode: Mode) -> SysResult {
        let Vnode::Inode(id) = node else {
            return Err(Errno::EPERM);
        };
        if self.vfs.inode(id).uid != self.cred().uid {
            return Err(Errno::EPERM);
        }
        let now = self.now();
        let inode = self.vfs.inode_mut(id);
        inode.perm = mode.bits();
        inode.ctime = now;
        Ok(0)
    }

    /// `chown` for a user without capabilities: the owner may keep its uid and move the file to
    /// its own group; set-id bits drop as Linux `chown_common` drops them.
    pub(super) fn chown_node(
        &mut self,
        node: Vnode,
        owner: Option<u32>,
        group: Option<u32>,
    ) -> SysResult {
        let Vnode::Inode(id) = node else {
            return Err(Errno::EPERM);
        };
        let cred = self.cred();
        let inode = self.vfs.inode(id);
        let is_owner = inode.uid == cred.uid;
        if owner.is_some_and(|uid| !is_owner || uid != inode.uid) {
            return Err(Errno::EPERM);
        }
        if group.is_some_and(|gid| !is_owner || (gid != inode.gid && gid != cred.gid)) {
            return Err(Errno::EPERM);
        }
        let mut perm = inode.perm;
        if !inode.is_dir() {
            perm &= !mode::S_ISUID;
            let in_group = inode.gid == cred.gid;
            if perm & mode::S_ISGID != 0 && (perm & 0o010 != 0 || !in_group) {
                perm &= !mode::S_ISGID;
            }
        }
        if perm != inode.perm && !is_owner {
            return Err(Errno::EPERM);
        }
        let now = self.now();
        let inode = self.vfs.inode_mut(id);
        inode.perm = perm;
        if let Some(gid) = group {
            inode.gid = gid;
        }
        inode.ctime = now;
        Ok(0)
    }
}

/// `STATX_ATTR_AUTOMOUNT`, which Linux lists in every attributes mask.
const AUTOMOUNT: u64 = 0x1000;
/// `STATX_ATTR_DAX`, which Linux lists in every attributes mask.
const DAX: u64 = 0x0020_0000;
