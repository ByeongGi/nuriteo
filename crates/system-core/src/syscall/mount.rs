//! `mount` and `umount2`: filesystems in memory that a program puts on a directory.
//!
//! There is one mount namespace and every filesystem is mounted once, so what Linux does with
//! one filesystem in several places (a bind mount, a second `/proc`) is refused here.

use super::{Cx, SysResult};
use crate::abi::{Errno, MountArgs};
use crate::task::caps::cap;
use crate::vfs::{Follow, Vfs};

const MS_RDONLY: i64 = 1;
const MS_REMOUNT: i64 = 32;
const MS_BIND: i64 = 4096;
const MS_MOVE: i64 = 8192;
/// `MS_UNBINDABLE`, `MS_PRIVATE`, `MS_SLAVE`, `MS_SHARED`: how mounts spread to other namespaces.
const MS_PROPAGATION: i64 = (1 << 17) | (1 << 18) | (1 << 19) | (1 << 20);
/// `MS_MGC_VAL`, which old programs put in the high half of the flags.
const MS_MGC_MASK: i64 = 0xffff_0000;
const MS_MGC_VAL: i64 = 0xc0ed_0000;

const MNT_FORCE: i32 = 1;
const MNT_DETACH: i32 = 2;
const MNT_EXPIRE: i32 = 4;
const UMOUNT_NOFOLLOW: i32 = 8;

/// What the options of a tmpfs say of its root; the default is a directory anyone may use.
struct Options {
    perm: u32,
    uid: Option<u32>,
    gid: Option<u32>,
}

/// Reads the options of a tmpfs, `name=value` or `name` with commas between.
fn options(data: &[u8]) -> Result<Options, Errno> {
    let mut found = Options {
        perm: 0o1777,
        uid: None,
        gid: None,
    };
    let text = std::str::from_utf8(data).map_err(|_| Errno::EINVAL)?;
    for option in text.split(',').filter(|option| !option.is_empty()) {
        let (name, value) = option.split_once('=').unwrap_or((option, ""));
        match name {
            "mode" => {
                found.perm = u32::from_str_radix(value, 8).map_err(|_| Errno::EINVAL)? & 0o7777;
            }
            "uid" => found.uid = Some(value.parse().map_err(|_| Errno::EINVAL)?),
            "gid" => found.gid = Some(value.parse().map_err(|_| Errno::EINVAL)?),
            // A size is not enforced: the filesystem takes what memory there is. The rest
            // changes nothing a program sees here.
            "size" | "nr_blocks" | "nr_inodes" | "huge" | "mpol" | "noswap" | "rw" | "defaults"
            | "noatime" | "relatime" | "strictatime" | "nosuid" | "suid" | "nodev" | "dev"
            | "noexec" | "exec" | "inode64" | "inode32" => {}
            _ => return Err(Errno::EINVAL),
        }
    }
    Ok(found)
}

impl Cx<'_> {
    pub(super) fn mount(&mut self, a: &MountArgs<'_>) -> SysResult {
        if !self.cred().can(cap::SYS_ADMIN) {
            return Err(Errno::EPERM);
        }
        let flags = if a.flags & MS_MGC_MASK == MS_MGC_VAL {
            a.flags & !MS_MGC_MASK
        } else {
            a.flags
        };
        let target = self.resolve_at(crate::abi::DirFd::Cwd, a.target.as_bytes(), Follow::Yes)?;
        // With one namespace there is nowhere for a mount to spread to, whatever is asked.
        if flags & MS_PROPAGATION != 0 {
            return Ok(0);
        }
        // Nothing here keeps a filesystem from being written, so a mount may not be told it is.
        if flags & (MS_BIND | MS_MOVE | MS_RDONLY) != 0 {
            return Err(Errno::EINVAL);
        }
        if flags & MS_REMOUNT != 0 {
            return if self.vfs.is_mount_root(target) || target == self.vfs.root() {
                Ok(0)
            } else {
                Err(Errno::EINVAL)
            };
        }
        if !self.walker().attr(target).is_dir() {
            return Err(Errno::ENOTDIR);
        }
        let fstype = a.fstype.as_ref().map_or(&b""[..], |name| name.as_bytes());
        match fstype {
            b"tmpfs" | b"ramfs" => {}
            // There is one of each, where the kernel put it.
            b"proc" | b"sysfs" | b"devtmpfs" | b"devpts" => return Err(Errno::EBUSY),
            _ => return Err(Errno::ENODEV),
        }
        let found = options(a.data.as_ref().map_or(&b""[..], |data| data.as_bytes()))?;
        let at = Vfs::stored(target).map_err(|_| Errno::EBUSY)?;
        let cred = self.cred();
        let owner = (found.uid.unwrap_or(cred.uid), found.gid.unwrap_or(cred.gid));
        let now = self.now();
        self.vfs.mount_tmpfs(at, found.perm, owner, now);
        Ok(0)
    }

    pub(super) fn umount(&mut self, target: &[u8], flags: i32) -> SysResult {
        if !self.cred().can(cap::SYS_ADMIN) {
            return Err(Errno::EPERM);
        }
        if flags & !(MNT_FORCE | MNT_DETACH | MNT_EXPIRE | UMOUNT_NOFOLLOW) != 0
            || (flags & MNT_EXPIRE != 0 && flags & (MNT_FORCE | MNT_DETACH) != 0)
        {
            return Err(Errno::EINVAL);
        }
        let follow = if flags & UMOUNT_NOFOLLOW == 0 {
            Follow::Yes
        } else {
            Follow::No
        };
        let root = self.resolve_at(crate::abi::DirFd::Cwd, target, follow)?;
        // The first call with MNT_EXPIRE marks a mount nobody uses, and says so with EAGAIN;
        // no mark is kept here, so a program that asks again is told the same.
        if flags & MNT_EXPIRE != 0 {
            return Err(Errno::EAGAIN);
        }
        let now = self.now();
        self.vfs.unmount(root, flags & MNT_DETACH != 0, now)?;
        Ok(0)
    }
}
