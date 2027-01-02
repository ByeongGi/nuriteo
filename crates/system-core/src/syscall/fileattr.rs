//! The flags of an inode that `chattr` sets: `FS_IOC_GETFLAGS` and `FS_IOC_SETFLAGS`, the
//! `struct fsxattr` of the same, and `file_getattr` and `file_setattr`.
//!
//! The files here have those tmpfs has, and those of an ext image the ones ext4 has. An immutable file cannot be changed in any way nor
//! gain or lose a name; an append-only one only grows. What nothing here acts on - an extent
//! size, a project - is refused. Only an ext image keeps the flags with its files.

use super::{Cx, SysResult, follow_unless};
use crate::abi::{AtFlags, DirFd, Errno, at};
use crate::storage::SetAttr;
use crate::task::caps::cap;
use crate::vfs::{InodeId, Vnode, flag};

/// `struct file_attr` and `struct fsxattr`: the `FS_XFLAG_` flags, then the extent size, the
/// count of extents, the project and the extent size of a copy. The first is 64 bits wide in
/// the one and 32 in the other.
const FILE_ATTR: usize = 24;
const FSXATTR: usize = 28;

/// The flags as `FS_*_FL` and as `FS_XFLAG_*`.
const NAMES: [(u32, u32); 4] = [
    (flag::IMMUTABLE, 0x8),
    (flag::APPEND, 0x10),
    (flag::NOATIME, 0x40),
    (flag::NODUMP, 0x80),
];

fn to_xflags(flags: u32) -> u32 {
    let named = NAMES.iter().filter(|(flag, _)| flags & flag != 0);
    named.fold(0, |all, (_, xflag)| all | xflag)
}

fn from_xflags(xflags: u32) -> Result<u32, Errno> {
    let named = NAMES.iter().filter(|(_, xflag)| xflags & xflag != 0);
    let flags = named.fold(0, |all, (flag, _)| all | flag);
    if to_xflags(flags) == xflags {
        Ok(flags)
    } else {
        Err(Errno::EOPNOTSUPP)
    }
}

fn word(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(bytes[at..at + 4].try_into().expect("four bytes"))
}

impl Cx<'_> {
    /// The inode whose flags those of `node` are; only files of a filesystem have any.
    fn flagged(&self, node: Vnode) -> Result<InodeId, Errno> {
        // What a server keeps with its files is asked for by what it takes an `ioctl` with,
        // which no request is sent for.
        let own = self.vfs.canon_node(node).inode();
        own.filter(|id| self.vfs.fuse_of(id.mount).is_none())
            .ok_or(Errno::ENOTTY)
    }

    pub(super) fn inode_flags(&self, node: Vnode) -> Result<u32, Errno> {
        Ok(self.vfs.flags(self.flagged(node)?))
    }

    pub(super) fn set_inode_flags(&mut self, node: Vnode, flags: u32) -> SysResult {
        let id = self.flagged(node)?;
        self.vfs.require_writable_mount(node)?;
        let cred = self.fs_cred();
        if !cred.owns(self.vfs.inode_attr(id).uid) {
            return Err(Errno::EPERM);
        }
        let changed = self.vfs.flags(id) ^ flags;
        if changed & (flag::IMMUTABLE | flag::APPEND) != 0 && !cred.can(cap::LINUX_IMMUTABLE) {
            return Err(Errno::EPERM);
        }
        self.copy_up(Vnode::Inode(id))?;
        let now = self.now();
        self.vfs.set_flags(id, flags, now)?;
        self.vfs.set_attr(id, SetAttr::default(), now)?;
        Ok(0)
    }

    /// Sets the flags that have a name among `xflags`; the others of the file stay.
    fn set_xflags(&mut self, node: Vnode, xflags: u32) -> SysResult {
        let others = self.inode_flags(node)? & !flag::COMMON;
        self.set_inode_flags(node, others | from_xflags(xflags)?)
    }

    /// `FS_IOC_FSGETXATTR`.
    pub(super) fn fsxattr(&self, node: Vnode, out: &mut [u8]) -> Result<(), Errno> {
        let flags = self.inode_flags(node)?;
        out[..FSXATTR].fill(0);
        out[..4].copy_from_slice(&to_xflags(flags).to_le_bytes());
        Ok(())
    }

    /// `FS_IOC_FSSETXATTR`.
    pub(super) fn set_fsxattr(&mut self, node: Vnode, attr: &[u8]) -> SysResult {
        self.flagged(node)?;
        // An extent size, a project or an extent size of a copy; the count of extents is only read.
        if word(attr, 4) != 0 || word(attr, 12) != 0 || word(attr, 16) != 0 {
            return Err(Errno::EOPNOTSUPP);
        }
        self.set_xflags(node, word(attr, 0))
    }

    fn attr_node(&self, dirfd: DirFd, path: Option<&[u8]>, flags: AtFlags) -> Result<Vnode, Errno> {
        let empty = flags.has(at::AT_EMPTY_PATH);
        let follow = follow_unless(flags.has(at::AT_SYMLINK_NOFOLLOW));
        match path {
            None if empty => self.resolve_or_empty(dirfd, b"", true, follow),
            None => Err(Errno::EFAULT),
            Some(path) => self.resolve_or_empty(dirfd, path, empty, follow),
        }
    }

    pub(super) fn file_getattr(
        &mut self,
        dirfd: DirFd,
        path: Option<&[u8]>,
        out: &mut [u8],
        flags: AtFlags,
    ) -> SysResult {
        let node = self.attr_node(dirfd, path, flags)?;
        let flags = self.inode_flags(node).map_err(|_| Errno::EOPNOTSUPP)?;
        out[..FILE_ATTR].fill(0);
        out[..4].copy_from_slice(&to_xflags(flags).to_le_bytes());
        Ok(0)
    }

    pub(super) fn file_setattr(
        &mut self,
        dirfd: DirFd,
        path: Option<&[u8]>,
        attr: &[u8],
        flags: AtFlags,
    ) -> SysResult {
        /// Every `FS_XFLAG_*` there is, but the one that only says that there are attributes.
        const KNOWN: u32 = 0x0001_fffb;
        if attr.len() != FILE_ATTR {
            return Err(Errno::EINVAL);
        }
        if word(attr, 4) != 0 || word(attr, 0) & !KNOWN != 0 {
            return Err(Errno::EINVAL);
        }
        let node = self.attr_node(dirfd, path, flags)?;
        self.flagged(node).map_err(|_| Errno::EOPNOTSUPP)?;
        if word(attr, 8) != 0 || word(attr, 16) != 0 || word(attr, 20) != 0 {
            return Err(Errno::EOPNOTSUPP);
        }
        self.set_xflags(node, word(attr, 0))
    }
}
