//! In-memory inodes: files, directories, symlinks, and character devices with link and
//! reference counts, shared by every stored filesystem.

use std::collections::BTreeMap;

use crate::abi::Timespec;

use super::MountId;

/// Identifies an inode; never reused within one kernel.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) struct InodeId(u64);

impl InodeId {
    /// Stands in for the root directory's parent until the root exists.
    pub(crate) const UNSET: Self = Self(0);

    pub(crate) fn as_u64(self) -> u64 {
        self.0
    }
}

#[derive(Debug)]
pub(crate) enum Node {
    File(Vec<u8>),
    Dir(Dir),
    Symlink(Vec<u8>),
    CharDev(DevNumber),
    /// A Unix socket's name; the socket is found by this inode.
    Socket,
}

/// A device number split into Linux major and minor parts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) struct DevNumber {
    pub(crate) major: u32,
    pub(crate) minor: u32,
}

impl DevNumber {
    /// Encodes the number as `st_dev` and `st_rdev` carry it (Linux `new_encode_dev`).
    pub(crate) fn encode(self) -> u64 {
        u64::from(self.minor & 0xff)
            | (u64::from(self.major) << 8)
            | (u64::from(self.minor & !0xff) << 12)
    }
}

#[derive(Debug)]
pub(crate) struct Dir {
    pub(crate) entries: BTreeMap<Vec<u8>, InodeId>,
    pub(crate) parent: InodeId,
}

#[derive(Debug)]
pub(crate) struct Inode {
    pub(crate) node: Node,
    pub(crate) mount: MountId,
    pub(crate) perm: u32,
    pub(crate) uid: u32,
    pub(crate) gid: u32,
    pub(crate) nlink: u32,
    pub(crate) atime: Timespec,
    pub(crate) mtime: Timespec,
    pub(crate) ctime: Timespec,
    pub(crate) btime: Timespec,
    /// Open file descriptions and working directories that keep the inode alive.
    pub(crate) refs: u32,
    /// The directory entries naming the inode, as `(parent, name)`.
    pub(crate) links: Vec<(InodeId, Vec<u8>)>,
    /// The last entry that named the inode once none does, which an open file still reports
    /// events under, as a Linux dentry keeps its parent after unlink.
    pub(crate) last_link: Option<(InodeId, Vec<u8>)>,
}

impl Inode {
    pub(crate) fn dir(&self) -> Option<&Dir> {
        match &self.node {
            Node::Dir(dir) => Some(dir),
            Node::File(_) | Node::Symlink(_) | Node::CharDev(_) | Node::Socket => None,
        }
    }

    pub(crate) fn dir_mut(&mut self) -> Option<&mut Dir> {
        match &mut self.node {
            Node::Dir(dir) => Some(dir),
            Node::File(_) | Node::Symlink(_) | Node::CharDev(_) | Node::Socket => None,
        }
    }

    pub(crate) fn is_dir(&self) -> bool {
        matches!(self.node, Node::Dir(_))
    }

    pub(crate) fn size(&self) -> u64 {
        let len = match &self.node {
            Node::File(bytes) | Node::Symlink(bytes) => bytes.len(),
            Node::Dir(dir) => (dir.entries.len() + 2) * DIR_ENTRY_SIZE,
            Node::CharDev(_) | Node::Socket => 0,
        };
        len as u64
    }
}

/// Bytes a directory entry adds to a directory's size, as tmpfs reports it.
const DIR_ENTRY_SIZE: usize = 20;

#[derive(Debug, Default)]
pub(crate) struct Inodes {
    map: BTreeMap<InodeId, Inode>,
    next: u64,
    /// Inodes freed since the namespace last reported them to watches.
    pub(crate) freed: Vec<InodeId>,
}

impl Inodes {
    pub(crate) fn alloc(&mut self, inode: Inode) -> InodeId {
        self.next += 1;
        let id = InodeId(self.next);
        self.map.insert(id, inode);
        id
    }

    pub(crate) fn get(&self, id: InodeId) -> &Inode {
        self.map
            .get(&id)
            .unwrap_or_else(|| panic!("inode {id:?} is referenced but missing"))
    }

    pub(crate) fn get_mut(&mut self, id: InodeId) -> &mut Inode {
        self.map
            .get_mut(&id)
            .unwrap_or_else(|| panic!("inode {id:?} is referenced but missing"))
    }

    pub(crate) fn acquire(&mut self, id: InodeId) {
        self.get_mut(id).refs += 1;
    }

    pub(crate) fn release(&mut self, id: InodeId) {
        let inode = self.get_mut(id);
        inode.refs -= 1;
        self.free_if_unused(id);
    }

    /// Frees the inode once no directory entry and no open reference keep it; a freed
    /// directory drops the reference its `..` held on its parent.
    pub(crate) fn free_if_unused(&mut self, id: InodeId) {
        let inode = self.get(id);
        if inode.nlink != 0 || inode.refs != 0 {
            return;
        }
        let removed = self.map.remove(&id).expect("checked above");
        self.freed.push(id);
        if let Node::Dir(dir) = removed.node {
            self.release(dir.parent);
        }
    }

    pub(crate) fn iter(&self) -> impl Iterator<Item = &Inode> {
        self.map.values()
    }

    pub(crate) fn contains(&self, id: InodeId) -> bool {
        self.map.contains_key(&id)
    }
}
