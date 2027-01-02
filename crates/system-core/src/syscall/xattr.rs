//! Extended attributes: named values on an inode.
//!
//! The values live beside the namespace, in memory, for as long as their inode does; the
//! stores do not keep them, so those of a file on the stored filesystem do not outlive the
//! kernel. `user.*` is the files' users'; `trusted.*` and `security.*` are root's to set, but
//! for the capabilities of a file, which the root of a user namespace gives within it.
//! There are no access control lists, so `system.*` is not supported.

use super::{Cx, Follow, SysResult, count};
use crate::abi::{DirFd, Errno, Fd, inotify};
use crate::storage::SetAttr;
use crate::task::caps::{FileCaps, cap};
use crate::task::userns::IdKind;
use crate::vfs::{FileType, InodeId, MAY_READ, MAY_WRITE, Vnode, flag};

const XATTR_CREATE: i32 = 1;
const XATTR_REPLACE: i32 = 2;
const NAME_MAX: usize = 255;
const SIZE_MAX: usize = 65536;
const STICKY: u32 = 0o1000;

/// The name spaces an attribute name may start with.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Space {
    User,
    Trusted,
    Security,
}

fn space(name: &[u8]) -> Result<Space, Errno> {
    if name.is_empty() || name.len() > NAME_MAX {
        return Err(Errno::ERANGE);
    }
    let spaces = [
        (&b"user."[..], Space::User),
        (b"trusted.", Space::Trusted),
        (b"security.", Space::Security),
    ];
    for (prefix, space) in spaces {
        match name.strip_prefix(prefix) {
            // As Linux `xattr_resolve_name`: a name space alone names nothing.
            Some([]) => return Err(Errno::EINVAL),
            Some(_) => return Ok(space),
            None => {}
        }
    }
    Err(Errno::EOPNOTSUPP)
}

/// Copies `value` to a caller that gave `out`; a caller that gave no room asks for the size.
fn report(value: &[u8], out: &mut [u8]) -> SysResult {
    if out.is_empty() {
        return Ok(count(value.len()));
    }
    out.get_mut(..value.len())
        .ok_or(Errno::ERANGE)?
        .copy_from_slice(value);
    Ok(count(value.len()))
}

impl Cx<'_> {
    fn xattr_path(&self, path: &[u8], follow: Follow) -> Result<Vnode, Errno> {
        self.resolve_at(DirFd::Cwd, path, follow)
    }

    fn xattr_fd(&self, fd: Fd) -> Result<Vnode, Errno> {
        Ok(self.file(fd)?.kind.vnode())
    }

    /// The inode that holds the attributes of `node`; only files of a filesystem have them.
    fn xattr_inode(node: Vnode) -> Result<InodeId, Errno> {
        match node {
            Vnode::Inode(id) => Ok(id),
            Vnode::Anon(_) | Vnode::Proc(..) => Err(Errno::EOPNOTSUPP),
        }
    }

    /// Whether the caller may change the attribute `name` of `id`.
    fn may_set_xattr(&self, id: InodeId, name: &[u8]) -> Result<(), Errno> {
        self.vfs.require_writable_mount(Vnode::Inode(id))?;
        self.vfs
            .require_unflagged(Vnode::Inode(id), flag::IMMUTABLE | flag::APPEND)?;
        let cred = self.fs_cred();
        let attr = self.vfs.inode_attr(id);
        match space(name)? {
            Space::Security if name == FileCaps::NAME => cred
                .can_over(attr.uid, attr.gid, cap::SETFCAP)
                .then_some(())
                .ok_or(Errno::EPERM),
            Space::Trusted | Space::Security if !cred.can(cap::SYS_ADMIN) => Err(Errno::EPERM),
            Space::Trusted | Space::Security => Ok(()),
            // The mode of a link or a special file says who may use it, not who may
            // label it: only files and directories have user attributes.
            Space::User if !matches!(attr.kind, FileType::Regular | FileType::Directory) => {
                Err(Errno::EPERM)
            }
            Space::User if attr.is_dir() && attr.perm & STICKY != 0 && !cred.owns(attr.uid) => {
                Err(Errno::EPERM)
            }
            Space::User if !self.walker().permits(Vnode::Inode(id), MAY_WRITE) => {
                Err(Errno::EACCES)
            }
            Space::User => Ok(()),
        }
    }

    /// Whether the caller may change the attribute `name` of a file a program serves, which
    /// has whatever attributes its server has.
    fn may_change_served_xattr(&self, node: Vnode, name: &[u8]) -> Result<(), Errno> {
        if name.is_empty() || name.len() > NAME_MAX {
            return Err(Errno::ERANGE);
        }
        self.require_admitted(node)?;
        self.vfs.require_writable_mount(node)?;
        match space(name) {
            Ok(Space::Trusted) if !self.cred().can(cap::SYS_ADMIN) => Err(Errno::EPERM),
            Ok(Space::User) => {
                let attr = self.walker().attr(node);
                if !matches!(attr.kind, FileType::Regular | FileType::Directory) {
                    return Err(Errno::EPERM);
                }
                if self.walker().permits(node, MAY_WRITE) {
                    Ok(())
                } else {
                    Err(Errno::EACCES)
                }
            }
            _ => Ok(()),
        }
    }

    fn may_read_served_xattr(&self, node: Vnode, name: &[u8]) -> Result<(), Errno> {
        if name.is_empty() || name.len() > NAME_MAX {
            return Err(Errno::ERANGE);
        }
        self.require_admitted(node)?;
        match space(name) {
            Ok(Space::Trusted) if !self.cred().can(cap::SYS_ADMIN) => Err(Errno::ENODATA),
            Ok(Space::User) if !self.walker().permits(node, MAY_READ) => Err(Errno::EACCES),
            _ => Ok(()),
        }
    }

    fn xattr_changed(&mut self, id: InodeId) {
        let now = self.now();
        self.vfs.set_attr(id, SetAttr::default(), now);
        self.vfs.notify_path(Vnode::Inode(id), inotify::IN_ATTRIB);
    }

    fn set_xattr(&mut self, node: Vnode, name: &[u8], value: &[u8], flags: i32) -> SysResult {
        if flags & !(XATTR_CREATE | XATTR_REPLACE) != 0 {
            return Err(Errno::EINVAL);
        }
        if let Some((fuse, id)) = self.served_by(node) {
            self.may_change_served_xattr(node, name)?;
            if value.len() > SIZE_MAX {
                return Err(Errno::E2BIG);
            }
            fuse.set_xattr(id.ino, name, value, flags.cast_unsigned())?;
            self.vfs.notify_path(node, inotify::IN_ATTRIB);
            return Ok(0);
        }
        space(name)?;
        if value.len() > SIZE_MAX {
            return Err(Errno::E2BIG);
        }
        let id = self.vfs.canon(Self::xattr_inode(node)?);
        let caps = (name == FileCaps::NAME)
            .then(|| self.caps_to_keep(value))
            .transpose()?;
        let value = caps.as_deref().unwrap_or(value);
        self.may_set_xattr(id, name)?;
        let held = self.vfs.xattrs_of(id).contains_key(name);
        if held && flags & XATTR_CREATE != 0 {
            return Err(Errno::EEXIST);
        }
        if !held && flags & XATTR_REPLACE != 0 {
            return Err(Errno::ENODATA);
        }
        let now = self.now();
        self.vfs.set_xattr(id, name, Some(value), now)?;
        self.xattr_changed(id);
        Ok(0)
    }

    fn get_xattr(&mut self, node: Vnode, name: &[u8], out: &mut [u8]) -> SysResult {
        if let Some((fuse, id)) = self.served_by(node) {
            self.may_read_served_xattr(node, name)?;
            return report(&fuse.xattr(id.ino, Some(name))?, out);
        }
        let kind = space(name)?;
        let id = self.vfs.canon(Self::xattr_inode(node)?);
        let attr = self.vfs.inode_attr(id);
        match kind {
            // What a user cannot set it is told is not there.
            Space::Trusted if !self.cred().can(cap::SYS_ADMIN) => return Err(Errno::ENODATA),
            Space::User if !matches!(attr.kind, FileType::Regular | FileType::Directory) => {
                return Err(Errno::ENODATA);
            }
            Space::User if !self.walker().permits(node, MAY_READ) => return Err(Errno::EACCES),
            _ => {}
        }
        let all = self.vfs.xattrs_of(id);
        let value = all.get(name).ok_or(Errno::ENODATA)?;
        if name == FileCaps::NAME {
            return report(&self.caps_to_show(value)?, out);
        }
        report(value, out)
    }

    /// The capabilities of a file as the kernel keeps them, which a user namespace gives for
    /// itself: with its root in them, by the kernel's number (Linux `cap_convert_nscap`).
    fn caps_to_keep(&self, value: &[u8]) -> Result<Vec<u8>, Errno> {
        if value.len() < 20 {
            return Err(Errno::EINVAL);
        }
        let caps = FileCaps::decode(value).ok_or(Errno::EINVAL)?;
        let users = self.cred().user_ns;
        let root = users.known(IdKind::User, caps.root).ok_or(Errno::EINVAL)?;
        Ok(FileCaps::for_root(value, (root != 0).then_some(root)))
    }

    /// And as the caller is shown them: those of its own root, or of a namespace above, have
    /// no root in them (Linux `cap_inode_getsecurity`).
    fn caps_to_show(&self, value: &[u8]) -> Result<Vec<u8>, Errno> {
        let caps = FileCaps::decode(value).ok_or(Errno::EINVAL)?;
        let users = self.cred().user_ns;
        match users.show(IdKind::User, caps.root) {
            Some(root) if root != 0 => Ok(FileCaps::for_root(value, Some(root))),
            _ if users.has_root(caps.root) => Ok(FileCaps::for_root(value, None)),
            _ => Err(Errno::EOVERFLOW),
        }
    }

    /// The names of the attributes, each ended by a NUL; a user is not shown `trusted.*`.
    fn list_xattr(&mut self, node: Vnode, out: &mut [u8]) -> SysResult {
        let root = self.cred().can(cap::SYS_ADMIN);
        let mut names = Vec::new();
        if let Some((fuse, id)) = self.served_by(node) {
            self.require_admitted(node)?;
            return report(&fuse.xattr(id.ino, None)?, out);
        }
        if let Vnode::Inode(id) = node {
            for name in self.vfs.xattrs_of(id).into_keys() {
                if root || !name.starts_with(b"trusted.") {
                    names.extend_from_slice(&name);
                    names.push(0);
                }
            }
        }
        report(&names, out)
    }

    fn remove_xattr(&mut self, node: Vnode, name: &[u8]) -> SysResult {
        if let Some((fuse, id)) = self.served_by(node) {
            self.may_change_served_xattr(node, name)?;
            fuse.remove_xattr(id.ino, name)?;
            self.vfs.notify_path(node, inotify::IN_ATTRIB);
            return Ok(0);
        }
        space(name)?;
        let id = self.vfs.canon(Self::xattr_inode(node)?);
        self.may_set_xattr(id, name)?;
        if !self.vfs.xattrs_of(id).contains_key(name) {
            return Err(Errno::ENODATA);
        }
        let now = self.now();
        self.vfs.set_xattr(id, name, None, now)?;
        self.xattr_changed(id);
        Ok(0)
    }

    pub(super) fn setxattr(
        &mut self,
        path: &[u8],
        follow: Follow,
        name: &[u8],
        value: &[u8],
        flags: i32,
    ) -> SysResult {
        let node = self.xattr_path(path, follow)?;
        self.set_xattr(node, name, value, flags)
    }

    pub(super) fn fsetxattr(&mut self, fd: Fd, name: &[u8], value: &[u8], flags: i32) -> SysResult {
        let node = self.xattr_fd(fd)?;
        self.set_xattr(node, name, value, flags)
    }

    pub(super) fn getxattr(
        &mut self,
        path: &[u8],
        follow: Follow,
        name: &[u8],
        out: &mut [u8],
    ) -> SysResult {
        let node = self.xattr_path(path, follow)?;
        self.get_xattr(node, name, out)
    }

    pub(super) fn fgetxattr(&mut self, fd: Fd, name: &[u8], out: &mut [u8]) -> SysResult {
        let node = self.xattr_fd(fd)?;
        self.get_xattr(node, name, out)
    }

    pub(super) fn listxattr(&mut self, path: &[u8], follow: Follow, out: &mut [u8]) -> SysResult {
        let node = self.xattr_path(path, follow)?;
        self.list_xattr(node, out)
    }

    pub(super) fn flistxattr(&mut self, fd: Fd, out: &mut [u8]) -> SysResult {
        let node = self.xattr_fd(fd)?;
        self.list_xattr(node, out)
    }

    pub(super) fn removexattr(&mut self, path: &[u8], follow: Follow, name: &[u8]) -> SysResult {
        let node = self.xattr_path(path, follow)?;
        self.remove_xattr(node, name)
    }

    pub(super) fn fremovexattr(&mut self, fd: Fd, name: &[u8]) -> SysResult {
        let node = self.xattr_fd(fd)?;
        self.remove_xattr(node, name)
    }
}
