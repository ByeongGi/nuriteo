//! `mount` and `umount2`: filesystems in memory that a program puts on a directory.
//!
//! There is one mount namespace. A stored filesystem is mounted in several places by a bind
//! mount, each with flags of its own; `/proc` and `/sys` are mounted once. A mount has the
//! flags of Linux: read-only, and no set-user-ID programs, devices or programs at all.

use super::{Cx, SysResult};
use crate::abi::Access;
use crate::abi::statfs;
use crate::abi::{Errno, MountArgs};
use crate::file::Device;
use crate::file::FileKind;
use crate::task::caps::cap;
use crate::task::userns::UserNsRef;
use crate::vfs::loopdev::Image;
use crate::vfs::{FileType, Follow, Fs, NsKind, Vfs, Vnode};

const MS_RDONLY: i64 = 1;
/// `MS_RDONLY`, `MS_NOSUID`, `MS_NODEV` and `MS_NOEXEC`, which have the values of their `ST_*`.
const MS_KEPT: i64 = statfs::ST_RDONLY | statfs::ST_NOSUID | statfs::ST_NODEV | statfs::ST_NOEXEC;
const MS_REMOUNT: i64 = 32;
const MS_BIND: i64 = 4096;
const MS_MOVE: i64 = 8192;
const MS_REC: i64 = 16384;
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
        if !self.cred().can_in(&self.proc().mnt.owner, cap::SYS_ADMIN) {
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
        let kept = (flags & MS_KEPT) | statfs::ST_RELATIME;
        // A remount changes the flags of what is mounted there; with MS_BIND Linux changes
        // them for that one place, which is the only place here.
        if flags & MS_REMOUNT != 0 {
            if !self.vfs.is_mount_root(target) && target != self.vfs.root() {
                return Err(Errno::EINVAL);
            }
            let mount = self.vfs.mount_of(target);
            let was = self.vfs.mount_entry(mount).flags;
            if kept & MS_RDONLY != 0 && was & MS_RDONLY == 0 && self.written_to(target) {
                return Err(Errno::EBUSY);
            }
            // What came from a namespace above is not loosened: the filesystem is not the
            // caller's, and the flags of its mount stay.
            if self.vfs.mount_entry(mount).foreign
                && (flags & MS_BIND == 0 || was & MS_KEPT & !kept != 0)
            {
                return Err(Errno::EPERM);
            }
            // `/proc` and `/sys` are one mount wherever they are, so their flags are those of the
            // namespace from boot: another has them as they are.
            if matches!(target, Vnode::Proc(_))
                && self.proc().mnt.ino != NsKind::Mnt.boot_ino()
                && was & MS_KEPT != kept & MS_KEPT
            {
                return Err(Errno::EPERM);
            }
            // An image is read and not written, whatever is asked.
            if matches!(self.vfs.mount_entry(mount).fs, Fs::Ext(_)) && kept & MS_RDONLY == 0 {
                return Err(Errno::EROFS);
            }
            self.vfs.set_mount_flags(mount, kept);
            return Ok(0);
        }
        if flags & (MS_BIND | MS_MOVE) != 0 {
            return self.mount_again(a, target, flags);
        }
        if !self.walker().attr(target).is_dir() {
            return Err(Errno::ENOTDIR);
        }
        let fstype = a.fstype.as_ref().map_or(&b""[..], |name| name.as_bytes());
        self.may_mount(fstype)?;
        match fstype {
            b"tmpfs" | b"ramfs" => {}
            b"ext2" => return self.mount_image(a, target, "ext2", kept),
            b"ext3" => return self.mount_image(a, target, "ext3", kept),
            b"ext4" => return self.mount_image(a, target, "ext4", kept),
            // The tree of control groups is in `/sys` from boot: mounting it there is done,
            // and there is no other place for it.
            b"cgroup2" => {
                let tree =
                    crate::vfs::ProcNode::Cgroup(self.me().ns.cgroup.root, crate::vfs::CgFile::Dir);
                return if target == Vnode::Proc(tree) {
                    Ok(0)
                } else {
                    Err(Errno::EBUSY)
                };
            }
            // There is one of each, and it is mounted here too: what Linux does for these,
            // but for a devpts, which is a new one there.
            b"proc" | b"sysfs" | b"mqueue" | b"devtmpfs" | b"devpts" => {
                // On the `/proc` or `/sys` there is, a second is what is there already: it
                // shows each reader the processes of its own PID namespace as it is, which is
                // what `unshare --mount-proc` mounts one for.
                let there = self.vfs.mount_entry(self.vfs.mount_of(target));
                let same = match fstype {
                    b"proc" => there.fs == Fs::Proc,
                    b"sysfs" => there.fs == Fs::Sysfs,
                    _ => false,
                };
                if same && there.root == target {
                    return Ok(0);
                }
                let at = Vfs::stored(target).map_err(|_| Errno::EBUSY)?;
                let (dev, pts) = self.vfs.dev_dirs().ok_or(Errno::ENODEV)?;
                match fstype {
                    b"proc" => self.vfs.mount_also(Fs::Proc, at),
                    b"sysfs" => self.vfs.mount_also(Fs::Sysfs, at),
                    b"mqueue" => {
                        let ns = self.me().ns.ipc.ino;
                        self.vfs.mount_queues(ns, at);
                    }
                    b"devtmpfs" => drop(self.vfs.bind(dev, at)),
                    _ => drop(self.vfs.bind(pts.ok_or(Errno::ENODEV)?, at)),
                }
                return Ok(0);
            }
            _ => return Err(Errno::ENODEV),
        }
        let found = options(a.data.as_ref().map_or(&b""[..], |data| data.as_bytes()))?;
        let at = Vfs::stored(target).map_err(|_| Errno::EBUSY)?;
        let (uid, gid) = (self.uid_in(found.uid)?, self.gid_in(found.gid)?);
        let cred = self.cred();
        let owner = (uid.unwrap_or(cred.uid), gid.unwrap_or(cred.gid));
        let now = self.now();
        self.vfs.mount_tmpfs(at, found.perm, owner, kept, now);
        Ok(0)
    }

    /// Whether the caller may mount a filesystem of the type `fstype`, besides having the
    /// right to change what is mounted: one that shows a namespace takes the right over that
    /// one, and one that reads what it is given, as an image, over the machine.
    fn may_mount(&self, fstype: &[u8]) -> Result<(), Errno> {
        let spaces = &self.me().ns;
        let of = match fstype {
            b"proc" => self.proc().pid_ns.owner.clone(),
            b"sysfs" => spaces.net.owner.clone(),
            b"cgroup2" => spaces.cgroup.owner.clone(),
            b"mqueue" => spaces.ipc.owner.clone(),
            b"ext2" | b"ext3" | b"ext4" | b"devtmpfs" => UserNsRef::BOOT,
            _ => return Ok(()),
        };
        if self.cred().can_in(&of, cap::SYS_ADMIN) {
            Ok(())
        } else {
            Err(Errno::EPERM)
        }
    }

    /// Mounts the ext2, ext3 or ext4 filesystem in the file `source` on `target`, read-only.
    /// Linux mounts a block device, and a file through a loop device; here the file itself may
    /// be named too. Its bytes are read once: what is written to the file later does not show.
    fn mount_image(
        &mut self,
        a: &MountArgs<'_>,
        target: Vnode,
        name: &'static str,
        kept: i64,
    ) -> SysResult {
        // Mounted to be written, it is refused as a write-protected device is; `mount` then
        // asks again for it read-only.
        if kept & MS_RDONLY == 0 {
            return Err(Errno::EACCES);
        }
        let source = a.source.as_ref().ok_or(Errno::EFAULT)?;
        let source = self.resolve_at(crate::abi::DirFd::Cwd, source.as_bytes(), Follow::Yes)?;
        let attr = self.walker().attr(source);
        // A loop device is the file it has; one with none has no filesystem.
        let (file, start, size, device) = match (attr.kind, source) {
            (FileType::Regular, Vnode::Inode(file)) => (file, 0, attr.size, None),
            (FileType::BlockDev, _) => {
                let Device::Loop(number) = Device::for_block(attr.rdev)? else {
                    return Err(Errno::ENXIO);
                };
                let (file, start, size) = self.vfs.loop_span(number).ok_or(Errno::EINVAL)?;
                (file, start, size, Some(number))
            }
            _ => return Err(Errno::ENOTBLK),
        };
        let at = Vfs::stored(target).map_err(|_| Errno::EBUSY)?;
        let mut bytes = vec![0; usize::try_from(size).map_err(|_| Errno::EFBIG)?];
        let read = self.vfs.read(file, start, &mut bytes)?;
        bytes.truncate(read);
        let image = system_storage::ext::ExtImage::open(bytes).map_err(|err| match err {
            system_storage::Error::Corrupt(_) => Errno::EUCLEAN,
            _ => Errno::EINVAL,
        })?;
        if !image.is_of_type(name) {
            return Err(Errno::EINVAL);
        }
        let now = self.now();
        let store: Box<dyn system_storage::FileStore> = Box::new(image);
        let mount = self.vfs.mount(at, Fs::Ext(name), 0, now, Some(store));
        self.vfs.set_mount_flags(mount, kept);
        let source = a
            .source
            .as_ref()
            .expect("checked above")
            .as_bytes()
            .to_vec();
        self.vfs.set_image(mount, Image { source, device });
        Ok(0)
    }

    /// `MS_BIND`: the directory or file `source` is mounted on `target` too, with `MS_REC` and what is
    /// mounted under it. `MS_MOVE`: the mount at `source` goes to `target`.
    fn mount_again(&mut self, a: &MountArgs<'_>, target: Vnode, flags: i64) -> SysResult {
        let source = a.source.as_ref().ok_or(Errno::EFAULT)?;
        let source = self.resolve_at(crate::abi::DirFd::Cwd, source.as_bytes(), Follow::Yes)?;
        let (from, onto) = (self.walker().attr(source), self.walker().attr(target));
        // A directory goes on a directory, and a file of any kind on one that is none.
        if from.is_dir() != onto.is_dir() {
            return Err(Errno::ENOTDIR);
        }
        let at = Vfs::stored(target).map_err(|_| Errno::EINVAL)?;
        if flags & MS_MOVE != 0 {
            self.vfs.move_mount(source, at)?;
            return Ok(0);
        }
        // `/proc` and `/sys` have no store to mount again: the one mount is here too.
        if let Vnode::Proc(_) = source {
            if !self.vfs.is_mount_root(source) {
                return Err(Errno::EINVAL);
            }
            let fs = self.vfs.mount_entry(self.vfs.mount_of(source)).fs;
            self.vfs.mount_also(fs, at);
            return Ok(0);
        }
        let source = Vfs::stored(source).map_err(|_| Errno::EINVAL)?;
        if flags & MS_REC != 0 {
            self.vfs.bind_tree(source, at);
        } else {
            self.vfs.bind(source, at);
        }
        Ok(0)
    }

    /// Whether a file of the filesystem `root` is of is open for writing, which keeps the
    /// filesystem from becoming read-only.
    fn written_to(&self, root: Vnode) -> bool {
        let mount = self.vfs.mount_of(root);
        self.tasks.processes().any(|process| {
            process.fds.iter().any(|(_, entry)| {
                let writes = matches!(entry.file.access(), Access::Write | Access::ReadWrite);
                let there = match entry.file.kind {
                    FileKind::Regular(id) => id.mount == mount,
                    _ => false,
                };
                writes && there
            })
        })
    }

    pub(super) fn umount(&mut self, target: &[u8], flags: i32) -> SysResult {
        if !self.cred().can_in(&self.proc().mnt.owner, cap::SYS_ADMIN) {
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
        // `/proc` and `/sys` are one mount wherever they are: the path says which place.
        if let Vnode::Proc(_) = root {
            let walker = self.walker();
            let parent = walker.walk(self.proc().cwd, target, &mut 0)?;
            let at = parent
                .name()
                .and_then(|name| walker.entry(parent.dir, name))
                .and_then(Vnode::inode);
            if at.is_some_and(|at| self.vfs.is_locked(at)) {
                return Err(Errno::EINVAL);
            }
            if at.is_some_and(|at| self.vfs.unmount_also(at)) {
                return Ok(0);
            }
        }
        let now = self.now();
        self.vfs.unmount(root, flags & MNT_DETACH != 0, now)?;
        Ok(0)
    }
}
