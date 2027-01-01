//! Extended attributes: named values on an inode.
//!
//! The values live beside the namespace, in memory, for as long as their inode does; the
//! stores do not keep them, so those of a file on the stored filesystem do not outlive the
//! kernel. `user.*` is the files' users'; `trusted.*` and `security.*` are root's to set.
//! There are no access control lists, so `system.*` is not supported.

use super::{Cx, Follow, SysResult, count};
use crate::abi::{DirFd, Errno, Fd, inotify};
use crate::storage::SetAttr;
use crate::task::caps::cap;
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

    fn xattr_changed(&mut self, id: InodeId) {
        let now = self.now();
        self.vfs.set_attr(id, SetAttr::default(), now);
        self.vfs.notify_path(Vnode::Inode(id), inotify::IN_ATTRIB);
    }

    fn set_xattr(&mut self, node: Vnode, name: &[u8], value: &[u8], flags: i32) -> SysResult {
        if flags & !(XATTR_CREATE | XATTR_REPLACE) != 0 {
            return Err(Errno::EINVAL);
        }
        space(name)?;
        if value.len() > SIZE_MAX {
            return Err(Errno::E2BIG);
        }
        let id = self.vfs.canon(Self::xattr_inode(node)?);
        self.may_set_xattr(id, name)?;
        let held = self
            .vfs
            .xattrs
            .get(&id)
            .is_some_and(|all| all.contains_key(name));
        if held && flags & XATTR_CREATE != 0 {
            return Err(Errno::EEXIST);
        }
        if !held && flags & XATTR_REPLACE != 0 {
            return Err(Errno::ENODATA);
        }
        self.vfs
            .xattrs
            .entry(id)
            .or_default()
            .insert(name.to_vec(), value.to_vec());
        self.xattr_changed(id);
        Ok(0)
    }

    fn get_xattr(&mut self, node: Vnode, name: &[u8], out: &mut [u8]) -> SysResult {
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
        let value = self
            .vfs
            .xattrs
            .get(&id)
            .and_then(|all| all.get(name))
            .ok_or(Errno::ENODATA)?;
        report(value, out)
    }

    /// The names of the attributes, each ended by a NUL; a user is not shown `trusted.*`.
    fn list_xattr(&mut self, node: Vnode, out: &mut [u8]) -> SysResult {
        let root = self.cred().can(cap::SYS_ADMIN);
        let mut names = Vec::new();
        if let Vnode::Inode(id) = node {
            for name in self
                .vfs
                .xattrs
                .get(&id)
                .into_iter()
                .flat_map(|all| all.keys())
            {
                if root || !name.starts_with(b"trusted.") {
                    names.extend_from_slice(name);
                    names.push(0);
                }
            }
        }
        report(&names, out)
    }

    fn remove_xattr(&mut self, node: Vnode, name: &[u8]) -> SysResult {
        space(name)?;
        let id = self.vfs.canon(Self::xattr_inode(node)?);
        self.may_set_xattr(id, name)?;
        let all = self.vfs.xattrs.get_mut(&id).ok_or(Errno::ENODATA)?;
        all.remove(name).ok_or(Errno::ENODATA)?;
        if all.is_empty() {
            self.vfs.xattrs.remove(&id);
        }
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
