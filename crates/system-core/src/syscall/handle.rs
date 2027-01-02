//! File handles: `name_to_handle_at` and `open_by_handle_at`.
//!
//! A handle names an inode of a stored filesystem by its number. A store never gives a number
//! twice, so a handle needs no generation: one whose inode is gone is stale for good. In its
//! place is the device of the filesystem, so that a handle opens nothing on another.
//!
//! The handle of a control group is its id, which is the inode number of its directory.

use super::{Cx, Require, SysResult, count};
use crate::abi::{DirFd, Errno, OpenFlags, at};
use crate::task::caps::cap;
use crate::task::cgroup::ROOT;
use crate::vfs::{CgFile, Follow, InodeId, MountId, ProcNode, Vfs, Vnode};

/// `FILEID_INO64_GEN`: a 64-bit inode number and a generation.
const HANDLE_TYPE: i32 = 0x81;
/// `FILEID_KERNFS`: the id of a control group.
const HANDLE_KERNFS: i32 = 0xfe;
/// The bytes of a handle: the inode number and, for the generation, the device.
const HANDLE_BYTES: usize = 12;
/// `MAX_HANDLE_SZ`.
const MAX_HANDLE: usize = 128;
/// What `name_to_handle_at` fills: the mount id, the type, and the handle.
const RECORD: usize = 8 + HANDLE_BYTES;
/// `AT_HANDLE_FID`: a handle only to tell files apart, which Linux makes of any filesystem.
const AT_HANDLE_FID: u32 = 0x200;

impl Cx<'_> {
    /// The device of the filesystem `node` is on, by whichever mount of it it was reached.
    fn filesystem(&self, mount: MountId, node: Vnode) -> u32 {
        let mount = self
            .vfs
            .canon_node(node)
            .inode()
            .map_or(mount, |id| id.mount);
        let dev = self.vfs.mount_entry(mount).dev.encode();
        u32::try_from(dev).expect("small device numbers")
    }

    pub(super) fn name_to_handle_at(
        &mut self,
        dirfd: DirFd,
        path: &[u8],
        out: &mut [u8],
        flags: u32,
    ) -> SysResult {
        if flags & !(at::AT_SYMLINK_FOLLOW | at::AT_EMPTY_PATH | AT_HANDLE_FID) != 0 {
            return Err(Errno::EINVAL);
        }
        if out.len() != RECORD {
            return Err(Errno::EINVAL);
        }
        let follow = if flags & at::AT_SYMLINK_FOLLOW == 0 {
            Follow::No
        } else {
            Follow::Yes
        };
        let node = self.resolve_or_empty(dirfd, path, flags & at::AT_EMPTY_PATH != 0, follow)?;
        if let Vnode::Proc(mount, ProcNode::Cgroup(..)) = node {
            let number = i32::try_from(Vfs::mount_number(mount)).expect("few mounts");
            out[..4].copy_from_slice(&number.to_le_bytes());
            out[4..8].copy_from_slice(&HANDLE_KERNFS.to_le_bytes());
            out[8..16].copy_from_slice(&self.walker().attr(node).ino.to_le_bytes());
            return Ok(16);
        }
        let (mount, ino) = match node {
            // The number of a file of an overlay is only one while it is known.
            Vnode::Inode(id)
                if flags & AT_HANDLE_FID == 0
                    && (self.vfs.overlay(id.mount).is_some()
                        || self.vfs.fuse_of(id.mount).is_some()) =>
            {
                return Err(Errno::EOPNOTSUPP);
            }
            Vnode::Inode(id) => (id.mount, id.ino.0),
            // A file of `/proc` or `/sys`, a pipe or a socket has no number to open it by, but
            // one that tells it from others.
            _ if flags & AT_HANDLE_FID != 0 => {
                let attr = self.walker().attr(node);
                (attr.mount, attr.ino)
            }
            _ => return Err(Errno::EOPNOTSUPP),
        };
        let within = self.filesystem(mount, node);
        let mount = i32::try_from(Vfs::mount_number(mount)).expect("few mounts");
        out[..4].copy_from_slice(&mount.to_le_bytes());
        out[4..8].copy_from_slice(&HANDLE_TYPE.to_le_bytes());
        out[8..16].copy_from_slice(&ino.to_le_bytes());
        out[16..].copy_from_slice(&within.to_le_bytes());
        Ok(count(RECORD))
    }

    pub(super) fn open_by_handle_at(
        &mut self,
        mount_fd: DirFd,
        handle: &[u8],
        flags: OpenFlags,
    ) -> SysResult {
        if !self.cred().can(cap::DAC_READ_SEARCH) {
            return Err(Errno::EPERM);
        }
        let Some((kind, bytes)) = handle.split_first_chunk::<4>() else {
            return Err(Errno::EINVAL);
        };
        if bytes.is_empty() || bytes.len() > MAX_HANDLE {
            return Err(Errno::EINVAL);
        }
        let within = self.dirfd_node(mount_fd, Require::Any)?;
        if let Vnode::Proc(mount, ProcNode::Cgroup(..)) = within {
            let id: [u8; 8] = bytes.try_into().map_err(|_| Errno::ESTALE)?;
            let id = u64::from_le_bytes(id);
            let groups = self.tasks.cgroups.below(ROOT).into_iter();
            let node = std::iter::once(ROOT)
                .chain(groups)
                .map(|group| Vnode::Proc(mount, ProcNode::Cgroup(group, CgFile::Dir)))
                .find(|node| self.walker().attr(*node).ino == id)
                .filter(|_| i32::from_le_bytes(*kind) == HANDLE_KERNFS)
                .ok_or(Errno::ESTALE)?;
            return self.open_node(node, flags, false);
        }
        if i32::from_le_bytes(*kind) != HANDLE_TYPE || bytes.len() != HANDLE_BYTES {
            return Err(Errno::ESTALE);
        }
        let Vnode::Inode(at) = within else {
            return Err(Errno::ESTALE);
        };
        let (ino, generation) = bytes.split_at(8);
        let ino = u64::from_le_bytes(ino.try_into().expect("eight bytes"));
        let id = InodeId {
            mount: at.mount,
            ino: system_storage::Ino(ino),
        };
        let within = self.filesystem(id.mount, Vnode::Inode(id)).to_le_bytes();
        if generation != within || !self.vfs.exists(id) {
            return Err(Errno::ESTALE);
        }
        self.open_node(Vnode::Inode(id), flags, false)
    }
}
