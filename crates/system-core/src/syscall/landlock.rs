//! `landlock_create_ruleset`, `landlock_add_rule`, `landlock_restrict_self`, and the question
//! the calls that open, make, remove and move files ask of the caller's Landlock domain.

use std::cell::RefCell;
use std::rc::Rc;

use super::{Cx, SysResult};
use crate::Pid;
use crate::abi::{Cloexec, Errno, Fd, OpenFlags, open};
use crate::file::FileKind;
use crate::task::caps::cap;
use crate::task::landlock::{ABI, Ruleset, access};
use crate::vfs::{FileType, Vfs, Vnode};

/// `LANDLOCK_CREATE_RULESET_VERSION`.
const CREATE_VERSION: u32 = 1;
/// `LANDLOCK_RULE_PATH_BENEATH`.
const RULE_PATH_BENEATH: u32 = 1;
/// The size of the `struct landlock_ruleset_attr` of this ABI: `handled_access_fs`.
const RULESET_ATTR: usize = 8;
/// The size of `struct landlock_path_beneath_attr`: `allowed_access` and `parent_fd`, packed.
const PATH_BENEATH_ATTR: usize = 12;
const PAGE: usize = 4096;
/// More directories above a file than any path has.
const MAX_DEPTH: usize = 4096;

/// The right to make a file of `kind` in a directory.
pub(super) fn make(kind: FileType) -> u64 {
    match kind {
        FileType::Directory => access::MAKE_DIR,
        FileType::Symlink => access::MAKE_SYM,
        FileType::CharDev => access::MAKE_CHAR,
        FileType::BlockDev => access::MAKE_BLOCK,
        FileType::Fifo => access::MAKE_FIFO,
        FileType::Socket => access::MAKE_SOCK,
        FileType::Regular | FileType::Anon => access::MAKE_REG,
    }
}

/// The right to remove a file of `kind` from a directory.
pub(super) fn remove(kind: FileType) -> u64 {
    if kind == FileType::Directory {
        access::REMOVE_DIR
    } else {
        access::REMOVE_FILE
    }
}

/// The directory above `dir`, out of a mount through its mount point; `None` at the top.
fn above(vfs: &Vfs, dir: Vnode) -> Option<Vnode> {
    let mut at = dir;
    while let Some(mountpoint) = vfs.covers(at) {
        at = mountpoint;
    }
    let parent = match at {
        Vnode::Inode(id) => Vnode::Inode(vfs.mem_parent(id)),
        Vnode::Proc(mount, node) => Vnode::Proc(mount, node.parent()),
        Vnode::Anon(_) => return None,
    };
    (parent != at).then_some(parent)
}

impl Cx<'_> {
    pub(super) fn landlock_create_ruleset(&mut self, attr: &[u8], flags: u32) -> SysResult {
        if flags != 0 {
            return if flags == CREATE_VERSION && attr.is_empty() {
                Ok(ABI)
            } else {
                Err(Errno::EINVAL)
            };
        }
        if attr.len() < RULESET_ATTR {
            return Err(Errno::EINVAL);
        }
        // A larger struct is one of a later ABI: its other fields must ask for nothing.
        if attr.len() > PAGE || attr[RULESET_ATTR..].iter().any(|byte| *byte != 0) {
            return Err(Errno::E2BIG);
        }
        let handled = u64::from_le_bytes(attr[..RULESET_ATTR].try_into().expect("eight bytes"));
        if handled == 0 {
            return Err(Errno::ENOMSG);
        }
        if handled & !access::ALL != 0 {
            return Err(Errno::EINVAL);
        }
        self.install(
            FileKind::Landlock(Rc::new(RefCell::new(Ruleset::new(handled)))),
            OpenFlags::from_bits(open::O_RDWR),
            Cloexec::Close,
        )
    }

    pub(super) fn landlock_add_rule(
        &mut self,
        ruleset: Fd,
        rule_type: u32,
        attr: &[u8],
        flags: u32,
    ) -> SysResult {
        if flags != 0 {
            return Err(Errno::EINVAL);
        }
        let ruleset = self.ruleset(ruleset)?;
        if rule_type != RULE_PATH_BENEATH {
            return Err(Errno::EINVAL);
        }
        let attr: &[u8; PATH_BENEATH_ATTR] = attr.try_into().map_err(|_| Errno::EFAULT)?;
        let allowed = u64::from_le_bytes(attr[..8].try_into().expect("eight bytes"));
        let parent = i32::from_le_bytes(attr[8..].try_into().expect("four bytes"));
        if allowed == 0 {
            return Err(Errno::ENOMSG);
        }
        if allowed & !ruleset.borrow().asked() != 0 {
            return Err(Errno::EINVAL);
        }
        let parent = u32::try_from(parent).map_err(|_| Errno::EBADF)?;
        let node = self.file_raw(Fd::new(parent))?.kind.vnode();
        // A pipe, a socket and the like are in no hierarchy a rule could be about.
        if matches!(node, Vnode::Anon(_)) {
            return Err(Errno::EBADFD);
        }
        if !self.walker().attr(node).is_dir() && allowed & !access::FILE != 0 {
            return Err(Errno::EINVAL);
        }
        // A rule is on the file, by whichever mount of its filesystem it is reached.
        ruleset
            .borrow_mut()
            .allow(self.vfs.canon_node(node), allowed);
        Ok(0)
    }

    pub(super) fn landlock_restrict_self(&mut self, ruleset: Fd, flags: u32) -> SysResult {
        let cred = self.cred();
        if !cred.caps.no_new_privs && !cred.can_here(cap::SYS_ADMIN) {
            return Err(Errno::EPERM);
        }
        if flags != 0 {
            return Err(Errno::EINVAL);
        }
        let layer = self.ruleset(ruleset)?.borrow().clone();
        let domain = self.me().landlock.under(layer).ok_or(Errno::E2BIG)?;
        self.me_mut().landlock = domain;
        Ok(0)
    }

    fn ruleset(&self, fd: Fd) -> Result<Rc<RefCell<Ruleset>>, Errno> {
        match &self.file_raw(fd)?.kind {
            FileKind::Landlock(ruleset) => Ok(Rc::clone(ruleset)),
            _ => Err(Errno::EBADFD),
        }
    }

    /// Whether the caller has restricted itself: the checks below cost nothing when it has not.
    pub(super) fn landlocked(&self) -> bool {
        !self.me().landlock.is_empty()
    }

    /// Requires the caller's domain to have the process `pid` under it.
    pub(super) fn landlock_reach(&self, pid: Pid) -> Result<(), Errno> {
        let theirs = self.tasks.domain(pid);
        if pid == self.pid || theirs.is_none_or(|theirs| self.me().landlock.reaches(theirs)) {
            Ok(())
        } else {
            Err(Errno::EPERM)
        }
    }

    /// No thread in a domain changes what is mounted where: a rule is about a file, and a file
    /// would be found in another place.
    pub(super) fn landlock_mounts(&self) -> Result<(), Errno> {
        if self.landlocked() {
            Err(Errno::EPERM)
        } else {
            Ok(())
        }
    }

    /// `node` and every directory above it. `dir` is the directory a file that is not one was
    /// found in; without it, the first that names it.
    fn landlock_chain(&self, node: Vnode, dir: Option<Vnode>) -> Vec<Vnode> {
        let mut chain = vec![node];
        let mut at = if self.walker().attr(node).is_dir() {
            Some(node)
        } else {
            let named = || {
                let id = node.inode()?;
                let (dir, _) = self.vfs.links(id).into_iter().next()?;
                Some(Vnode::Inode(dir))
            };
            let dir = match (dir, node) {
                (Some(dir), _) => Some(dir),
                (None, Vnode::Proc(mount, proc)) => Some(Vnode::Proc(mount, proc.parent())),
                (None, _) => named(),
            };
            chain.extend(dir);
            dir
        };
        while let Some(dir) = at {
            at = above(self.vfs, dir).filter(|_| chain.len() < MAX_DEPTH);
            chain.extend(at);
        }
        chain
            .into_iter()
            .map(|node| self.vfs.canon_node(node))
            .collect()
    }

    /// The accesses of `want` the caller's domain denies on `node`, found in `dir`.
    pub(super) fn landlock_denied(&self, node: Vnode, dir: Option<Vnode>, want: u64) -> u64 {
        // A pipe, a socket and the like are reached by a descriptor and not through a hierarchy.
        if !self.landlocked() || want == 0 || matches!(node, Vnode::Anon(_)) {
            return 0;
        }
        let chain = self.landlock_chain(node, dir);
        self.me().landlock.denied(&chain, want)
    }

    /// Requires the caller's domain to allow `want` on `node`, found in `dir`.
    pub(super) fn landlock(&self, node: Vnode, dir: Option<Vnode>, want: u64) -> Result<(), Errno> {
        if self.landlock_denied(node, dir, want) == 0 {
            Ok(())
        } else {
            Err(Errno::EACCES)
        }
    }

    /// What opening `node` with `flags` asks of the domain, as Linux `hook_file_open` does.
    pub(super) fn landlock_open(
        &self,
        node: Vnode,
        dir: Option<Vnode>,
        flags: OpenFlags,
        created: bool,
    ) -> Result<(), Errno> {
        if !self.landlocked() || flags.has(open::O_PATH) {
            return Ok(());
        }
        let is_dir = self.walker().attr(node).is_dir();
        let access = flags.access();
        // Linux says so before it asks a domain.
        if is_dir && (access.writable() || flags.has(open::O_TRUNC)) {
            return Err(Errno::EISDIR);
        }
        let mut want = 0;
        // Access mode 3 opens a file for neither.
        if access.readable() {
            want |= if is_dir {
                access::READ_DIR
            } else {
                access::READ_FILE
            };
        }
        if access.writable() {
            want |= access::WRITE_FILE;
        }
        // A device and a pipe are not cut, and a file that was made now has nothing to cut.
        let regular = self.walker().attr(node).kind == FileType::Regular;
        if flags.has(open::O_TRUNC) && regular && !created {
            want |= access::TRUNCATE;
        }
        self.landlock(node, dir, want)
    }

    /// Requires the domain to allow reparenting: each of `moved` is a file, the directory it is
    /// in and the other directory it goes to, and `asked` is what making and removing ask of
    /// the directories. A file may not go where a layer allows more on it than where it was. A
    /// right to make or remove that is denied is `EACCES`; the move itself, `EXDEV`.
    pub(super) fn landlock_refer(
        &self,
        moved: &[(Vnode, Vnode, Vnode)],
        asked: &[(Vnode, u64)],
    ) -> Result<(), Errno> {
        if !self.landlocked() {
            return Ok(());
        }
        let mut refer = false;
        for (dir, want) in asked {
            let denied = self.landlock_denied(*dir, None, want | access::REFER);
            if denied & !access::REFER != 0 {
                return Err(Errno::EACCES);
            }
            refer |= denied != 0;
        }
        let gains = moved.iter().any(|(node, from, to)| {
            let kinds = if self.walker().attr(*node).is_dir() {
                access::ALL
            } else {
                access::FILE
            };
            // Where it was, the rules on the file itself count with those above it.
            let mut here = vec![self.vfs.canon_node(*node)];
            here.extend(self.landlock_chain(*from, None));
            let there = self.landlock_chain(*to, None);
            self.me().landlock.gains(&here, &there, kinds)
        });
        if refer || gains {
            return Err(Errno::EXDEV);
        }
        Ok(())
    }
}
