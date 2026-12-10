//! The namespace: a mount table over stored filesystems and `/proc`, path resolution with Linux
//! semantics, and the mutations stored filesystems support.

mod anon;
mod memfs;
mod procfs;
mod seed;
pub(crate) mod watch;

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::{Rc, Weak};

use crate::file::pty::Pty;

pub(crate) use anon::{AnonClass, AnonNode};
pub(crate) use memfs::{DevNumber, Dir, Inode, InodeId, Inodes, Node};
pub(crate) use procfs::{ProcNode, SystemInfo};
pub(crate) use watch::{Update, Watches};

use crate::abi::{Errno, Stat, Timespec, dirent, inotify, limits, mode};
use crate::task::{Cred, Pid, Tasks};

/// Symlinks followed during one resolution before `ELOOP`, as in Linux `MAXSYMLINKS`.
pub(crate) const MAX_SYMLINKS: u32 = 40;

/// Permission bits a lookup asks for.
pub(crate) const MAY_EXEC: u32 = 1;
pub(crate) const MAY_WRITE: u32 = 2;
pub(crate) const MAY_READ: u32 = 4;

/// Identifies one entry of the mount table.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) struct MountId(u32);

/// What backs a stored filesystem's bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Backing {
    /// The host's storage backend; `fsync` commits its journal.
    Storage,
    /// Kernel memory only.
    Memory,
}

/// The filesystem a mount shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Fs {
    /// A tmpfs-like filesystem of inodes in the shared table.
    Memfs(Backing),
    /// `/dev`: stored like memfs, seeded with device nodes.
    Devtmpfs,
    /// `/proc`: synthesized from kernel state on every lookup.
    Proc,
    /// pipefs: the inodes of pipes; never mounted on a path.
    Pipefs,
    /// anon_inodefs: the inode epoll and eventfd files share; never mounted on a path.
    AnonInodefs,
    /// sockfs: the inodes of sockets; never mounted on a path.
    Sockfs,
}

/// One mounted filesystem; every filesystem is mounted exactly once.
#[derive(Debug)]
pub(crate) struct Mount {
    pub(crate) fs: Fs,
    pub(crate) root: Vnode,
    /// The directory the mount covers; `None` for `/`.
    pub(crate) mountpoint: Option<InodeId>,
    pub(crate) dev: DevNumber,
}

/// A node of the namespace: a stored inode or a synthesized `/proc` entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum Vnode {
    Inode(InodeId),
    Proc(ProcNode),
    Anon(AnonNode),
}

impl Vnode {
    pub(crate) fn inode(self) -> Option<InodeId> {
        match self {
            Self::Inode(id) => Some(id),
            Self::Proc(_) | Self::Anon(_) => None,
        }
    }

    /// Fails the way Linux fails a change in a `/proc` directory once lookups succeeded:
    /// `procfs` has no create, unlink, or rename operations.
    pub(crate) fn require_stored_dir(self) -> Result<(), Errno> {
        match self {
            Self::Inode(_) => Ok(()),
            Self::Proc(_) | Self::Anon(_) => Err(Errno::EPERM),
        }
    }

    /// Fails a lookup of a missing name in a `/proc` directory, which Linux reports as
    /// `ENOENT` instead of a name that could be created.
    pub(crate) fn require_creatable(self) -> Result<(), Errno> {
        match self {
            Self::Inode(_) => Ok(()),
            Self::Proc(_) | Self::Anon(_) => Err(Errno::ENOENT),
        }
    }
}

/// The type bits of a file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FileType {
    Regular,
    Directory,
    Symlink,
    CharDev,
    Fifo,
    Socket,
    /// The anon inode, whose mode has no file type bits.
    Anon,
}

impl FileType {
    pub(crate) fn mode(self) -> u32 {
        match self {
            Self::Regular => mode::S_IFREG,
            Self::Directory => mode::S_IFDIR,
            Self::Symlink => mode::S_IFLNK,
            Self::CharDev => mode::S_IFCHR,
            Self::Fifo => mode::S_IFIFO,
            Self::Socket => mode::S_IFSOCK,
            Self::Anon => 0,
        }
    }

    pub(crate) fn dirent(self) -> u8 {
        match self {
            Self::Regular => dirent::DT_REG,
            Self::Directory => dirent::DT_DIR,
            Self::Symlink => dirent::DT_LNK,
            Self::CharDev => dirent::DT_CHR,
            Self::Fifo => dirent::DT_FIFO,
            Self::Socket => dirent::DT_SOCK,
            Self::Anon => dirent::DT_UNKNOWN,
        }
    }
}

/// Everything `stat` and permission checks read from a node.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Attr {
    pub(crate) kind: FileType,
    pub(crate) perm: u32,
    pub(crate) uid: u32,
    pub(crate) gid: u32,
    pub(crate) nlink: u32,
    pub(crate) size: u64,
    /// Allocated 512-byte blocks.
    pub(crate) blocks: u64,
    pub(crate) blksize: u32,
    pub(crate) rdev: DevNumber,
    pub(crate) ino: u64,
    pub(crate) mount: MountId,
    pub(crate) atime: Timespec,
    pub(crate) mtime: Timespec,
    pub(crate) ctime: Timespec,
    pub(crate) btime: Timespec,
}

impl Attr {
    pub(crate) fn is_dir(&self) -> bool {
        self.kind == FileType::Directory
    }

    pub(crate) fn permits(&self, cred: Cred, want: u32) -> bool {
        let granted = if cred.uid == self.uid {
            self.perm >> 6
        } else if cred.gid == self.gid {
            self.perm >> 3
        } else {
            self.perm
        } & 0o7;
        want & !granted == 0
    }

    pub(crate) fn stat(&self, dev: DevNumber) -> Stat {
        Stat {
            st_dev: dev.encode(),
            st_ino: self.ino,
            st_mode: self.kind.mode() | self.perm,
            st_nlink: self.nlink,
            st_uid: self.uid,
            st_gid: self.gid,
            st_rdev: self.rdev.encode(),
            st_size: i64::try_from(self.size).expect("file sizes fit in i64"),
            st_blksize: i32::try_from(self.blksize).expect("block sizes fit in i32"),
            st_blocks: i64::try_from(self.blocks).expect("block counts fit in i64"),
            st_atime: self.atime.tv_sec,
            st_atime_nsec: self.atime.tv_nsec,
            st_mtime: self.mtime.tv_sec,
            st_mtime_nsec: self.mtime.tv_nsec,
            st_ctime: self.ctime.tv_sec,
            st_ctime_nsec: self.ctime.tv_nsec,
        }
    }
}

/// The final component of a path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Last {
    Name(Vec<u8>),
    Dot,
    DotDot,
    Root,
}

/// A path resolved up to its final component.
#[derive(Debug, Clone)]
pub(crate) struct Parent {
    pub(crate) dir: Vnode,
    pub(crate) last: Last,
    pub(crate) trailing_slash: bool,
}

impl Parent {
    pub(crate) fn name(&self) -> Option<&[u8]> {
        match &self.last {
            Last::Name(name) => Some(name),
            Last::Dot | Last::DotDot | Last::Root => None,
        }
    }
}

/// Whether a trailing symlink is followed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Follow {
    Yes,
    No,
}

/// Where a symlink leads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Link {
    /// An ordinary symlink: resolve the text from the link's directory.
    Path(Vec<u8>),
    /// A `/proc` magic link: jump straight to the node it names.
    Jump(Vnode),
}

/// One `getdents64` record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DirEntry {
    pub(crate) name: Vec<u8>,
    pub(crate) ino: u64,
    pub(crate) kind: FileType,
}

/// What [`Vfs::create`] makes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Kind {
    File(Vec<u8>),
    Dir,
    Symlink(Vec<u8>),
    CharDev(DevNumber),
    Socket,
}

#[derive(Debug)]
pub(crate) struct Vfs {
    pub(crate) inodes: Inodes,
    mounts: Vec<Mount>,
    /// Mountpoint directories and the mount covering each.
    covered: BTreeMap<InodeId, MountId>,
    /// Wall-clock time the kernel booted.
    pub(crate) boot: Timespec,
    anon: anon::AnonInodes,
    pipefs: MountId,
    anonfs: MountId,
    sockfs: MountId,
    /// Open ptys by index, for `/dev/pts/N`.
    ptys: BTreeMap<u32, Weak<RefCell<Pty>>>,
    /// inotify watches and host subscriptions, and the events waiting for the kernel.
    pub(crate) watches: Watches,
}

/// Major number of pty slaves (`UNIX98_PTY_SLAVE_MAJOR`).
pub(crate) const PTS_MAJOR: u32 = 136;
/// The `tty` group devpts gives slave nodes.
const TTY_GROUP: u32 = 5;

impl Vfs {
    /// The mount every path starts from.
    pub(crate) const ROOT_MOUNT: MountId = MountId(0);

    /// Builds the boot namespace: `/`, `/tmp`, `/dev`, and `/proc`, seeded as [`seed`] lists.
    pub(crate) fn new(now: Timespec) -> Self {
        let mut vfs = Self {
            inodes: Inodes::default(),
            mounts: Vec::new(),
            covered: BTreeMap::new(),
            boot: now,
            anon: anon::AnonInodes::default(),
            pipefs: Self::ROOT_MOUNT,
            anonfs: Self::ROOT_MOUNT,
            sockfs: Self::ROOT_MOUNT,
            ptys: BTreeMap::new(),
            watches: Watches::default(),
        };
        let root = vfs.new_root(Fs::Memfs(Backing::Storage), 0o755, now);
        vfs.inodes.acquire(root);
        seed::populate(&mut vfs, now);
        vfs.pipefs = vfs.push_mount(Fs::Pipefs, Vnode::Anon(AnonNode::Root));
        vfs.anonfs = vfs.push_mount(Fs::AnonInodefs, Vnode::Anon(AnonNode::Root));
        vfs.sockfs = vfs.push_mount(Fs::Sockfs, Vnode::Anon(AnonNode::Root));
        vfs
    }

    /// Allocates the root directory of a new stored filesystem and its mount entry.
    fn new_root(&mut self, fs: Fs, perm: u32, now: Timespec) -> InodeId {
        let mount = MountId(u32::try_from(self.mounts.len()).expect("few mounts"));
        let root = self
            .inodes
            .alloc(dir_inode(InodeId::UNSET, mount, perm, Cred::ROOT, now));
        self.inodes
            .get_mut(root)
            .dir_mut()
            .expect("roots are directories")
            .parent = root;
        self.push_mount(fs, Vnode::Inode(root));
        root
    }

    fn push_mount(&mut self, fs: Fs, root: Vnode) -> MountId {
        let id = MountId(u32::try_from(self.mounts.len()).expect("few mounts"));
        self.mounts.push(Mount {
            fs,
            root,
            mountpoint: None,
            dev: DevNumber {
                major: 0,
                minor: id.0 + 1,
            },
        });
        id
    }

    /// Mounts a new filesystem on the directory `at`; stored filesystems get a root with `perm`.
    pub(crate) fn mount(&mut self, at: InodeId, fs: Fs, perm: u32, now: Timespec) -> MountId {
        let root = match fs {
            Fs::Memfs(_) | Fs::Devtmpfs => {
                let root = self.new_root(fs, perm, now);
                self.inodes.acquire(root);
                self.inodes.get(root).mount
            }
            Fs::Proc => self.push_mount(fs, Vnode::Proc(ProcNode::Root)),
            Fs::Pipefs | Fs::AnonInodefs | Fs::Sockfs => {
                unreachable!("pseudo filesystems have no mountpoint")
            }
        };
        self.inodes.acquire(at);
        self.mounts[index(root)].mountpoint = Some(at);
        self.covered.insert(at, root);
        root
    }

    /// Creates a pty with the lowest free index and its `/dev/pts/N` node, owned by `cred`'s
    /// user and the `tty` group with mode 0620, as devpts mounted with `gid=5,mode=620` does.
    pub(crate) fn new_pty(
        &mut self,
        cred: Cred,
        now: Timespec,
        build: impl FnOnce(u32, InodeId) -> Pty,
    ) -> Rc<RefCell<Pty>> {
        let index = (0..)
            .find(|index| !self.ptys.contains_key(index))
            .expect("a free pty index");
        let (dir, _) = seed::parent(self, "/dev/pts/x");
        let owner = Cred {
            uid: cred.uid,
            gid: TTY_GROUP,
        };
        let number = DevNumber {
            major: PTS_MAJOR,
            minor: index,
        };
        let node = self.create(
            dir,
            index.to_string().into_bytes(),
            Kind::CharDev(number),
            0o620,
            owner,
            now,
        );
        let pty = Rc::new(RefCell::new(build(index, node)));
        self.ptys.insert(index, Rc::downgrade(&pty));
        pty
    }

    /// The open pty `index`.
    pub(crate) fn pty(&self, index: u32) -> Option<Rc<RefCell<Pty>>> {
        self.ptys.get(&index).and_then(Weak::upgrade)
    }

    /// Forgets pty `index` and removes `/dev/pts/N`, as devpts does when the master closes.
    pub(crate) fn remove_pty(&mut self, index: u32) {
        if self.ptys.remove(&index).is_some() {
            let (dir, _) = seed::parent(self, "/dev/pts/x");
            let name = index.to_string().into_bytes();
            if self.entry(dir, &name).is_some() {
                self.remove_entry(dir, &name, self.boot);
            }
        }
    }

    pub(crate) fn root(&self) -> Vnode {
        self.mounts[index(Self::ROOT_MOUNT)].root
    }

    pub(crate) fn mounts(&self) -> impl Iterator<Item = (MountId, &Mount)> {
        self.mounts
            .iter()
            .enumerate()
            .map(|(index, mount)| (MountId(u32::try_from(index).expect("few mounts")), mount))
    }

    pub(crate) fn mount_entry(&self, id: MountId) -> &Mount {
        &self.mounts[index(id)]
    }

    pub(crate) fn proc_mount(&self) -> MountId {
        let index = self
            .mounts
            .iter()
            .position(|mount| mount.fs == Fs::Proc)
            .expect("/proc is mounted at boot");
        MountId(u32::try_from(index).expect("few mounts"))
    }

    pub(crate) fn mount_of(&self, node: Vnode) -> MountId {
        match node {
            Vnode::Inode(id) => self.inode(id).mount,
            Vnode::Proc(_) => self.proc_mount(),
            Vnode::Anon(AnonNode::Pipe(_)) => self.pipefs,
            Vnode::Anon(AnonNode::Socket(_)) => self.sockfs,
            Vnode::Anon(AnonNode::Inode(_) | AnonNode::Root) => self.anonfs,
        }
    }

    pub(crate) fn is_mountpoint(&self, id: InodeId) -> bool {
        self.covered.contains_key(&id)
    }

    /// Returns the root of the mount covering `node`, or `node` when nothing covers it.
    fn cross(&self, node: Vnode) -> Vnode {
        match node {
            Vnode::Inode(id) => self
                .covered
                .get(&id)
                .map_or(node, |mount| self.mounts[index(*mount)].root),
            Vnode::Proc(_) | Vnode::Anon(_) => node,
        }
    }

    /// Returns the mountpoint a mount root covers, or `None` for any other node.
    fn covers(&self, node: Vnode) -> Option<InodeId> {
        let mount = &self.mounts[index(self.mount_of(node))];
        if mount.root == node {
            mount.mountpoint
        } else {
            None
        }
    }

    pub(crate) fn inode(&self, id: InodeId) -> &Inode {
        self.inodes.get(id)
    }

    pub(crate) fn inode_mut(&mut self, id: InodeId) -> &mut Inode {
        self.inodes.get_mut(id)
    }

    pub(crate) fn inode_attr(&self, id: InodeId) -> Attr {
        let inode = self.inode(id);
        let size = inode.size();
        let (kind, rdev) = match &inode.node {
            Node::File(_) => (FileType::Regular, DevNumber::NONE),
            Node::Dir(_) => (FileType::Directory, DevNumber::NONE),
            Node::Symlink(_) => (FileType::Symlink, DevNumber::NONE),
            Node::CharDev(number) => (FileType::CharDev, *number),
            Node::Socket => (FileType::Socket, DevNumber::NONE),
        };
        let blocks = match kind {
            FileType::Regular | FileType::Symlink => size.div_ceil(4096) * 8,
            FileType::Directory
            | FileType::CharDev
            | FileType::Fifo
            | FileType::Socket
            | FileType::Anon => 0,
        };
        Attr {
            kind,
            perm: inode.perm,
            uid: inode.uid,
            gid: inode.gid,
            nlink: inode.nlink,
            size,
            blocks,
            blksize: 4096,
            rdev,
            ino: id.as_u64(),
            mount: inode.mount,
            atime: inode.atime,
            mtime: inode.mtime,
            ctime: inode.ctime,
            btime: inode.btime,
        }
    }

    /// Keeps a node alive for an open file or a working directory.
    pub(crate) fn acquire(&mut self, node: Vnode) {
        match node {
            Vnode::Inode(id) => self.inodes.acquire(id),
            Vnode::Anon(anon) => self.acquire_anon(anon),
            Vnode::Proc(_) => {}
        }
    }

    /// Drops a reference taken with [`Vfs::acquire`].
    pub(crate) fn release(&mut self, node: Vnode) {
        match node {
            Vnode::Inode(id) => {
                self.inodes.release(id);
                self.reap();
            }
            Vnode::Anon(anon) => self.release_anon(anon),
            Vnode::Proc(_) => {}
        }
    }

    /// The inode behind a stored node; `/proc` nodes refuse changes with `EACCES`.
    pub(crate) fn stored(node: Vnode) -> Result<InodeId, Errno> {
        node.inode().ok_or(Errno::EACCES)
    }

    pub(crate) fn mem_parent(&self, dir: InodeId) -> InodeId {
        self.inode(dir)
            .dir()
            .expect("mem_parent takes a directory")
            .parent
    }

    pub(crate) fn entry(&self, dir: InodeId, name: &[u8]) -> Option<InodeId> {
        self.inode(dir)
            .dir()
            .and_then(|dir| dir.entries.get(name).copied())
    }

    /// Returns whether `ancestor` is `dir` or one of its parents within one filesystem.
    pub(crate) fn is_ancestor(&self, ancestor: InodeId, mut dir: InodeId) -> bool {
        loop {
            if dir == ancestor {
                return true;
            }
            let parent = self.mem_parent(dir);
            if parent == dir {
                return false;
            }
            dir = parent;
        }
    }

    /// Adds a new inode under `parent` and returns it.
    pub(crate) fn create(
        &mut self,
        parent: InodeId,
        name: Vec<u8>,
        kind: Kind,
        perm: u32,
        cred: Cred,
        now: Timespec,
    ) -> InodeId {
        let mount = self.inode(parent).mount;
        let inode = match kind {
            Kind::Dir => {
                self.inodes.acquire(parent);
                self.inode_mut(parent).nlink += 1;
                dir_inode(parent, mount, perm, cred, now)
            }
            Kind::File(bytes) => leaf(Node::File(bytes), mount, perm, cred, now),
            Kind::Symlink(target) => leaf(Node::Symlink(target), mount, perm, cred, now),
            Kind::CharDev(number) => leaf(Node::CharDev(number), mount, perm, cred, now),
            Kind::Socket => leaf(Node::Socket, mount, perm, cred, now),
        };
        let id = self.inodes.alloc(inode);
        self.insert_entry(parent, name.clone(), id, now);
        self.notify_name(parent, &name, inotify::IN_CREATE | self.isdir(id), 0);
        id
    }

    /// Adds a hard link to an existing non-directory inode.
    pub(crate) fn link(&mut self, parent: InodeId, name: Vec<u8>, target: InodeId, now: Timespec) {
        let inode = self.inode_mut(target);
        inode.nlink += 1;
        inode.ctime = now;
        self.insert_entry(parent, name.clone(), target, now);
        self.notify_inode(
            Vnode::Inode(target),
            inotify::IN_ATTRIB | self.isdir(target),
        );
        self.notify_name(parent, &name, inotify::IN_CREATE, 0);
    }

    fn insert_entry(&mut self, parent: InodeId, name: Vec<u8>, id: InodeId, now: Timespec) {
        let dir = self.inode_mut(parent);
        dir.mtime = now;
        dir.ctime = now;
        dir.dir_mut()
            .expect("entries live in directories")
            .entries
            .insert(name.clone(), id);
        let inode = self.inode_mut(id);
        inode.links.push((parent, name));
        inode.last_link = None;
    }

    fn take_entry(&mut self, parent: InodeId, name: &[u8], now: Timespec) -> InodeId {
        let dir = self.inode_mut(parent);
        dir.mtime = now;
        dir.ctime = now;
        let id = dir
            .dir_mut()
            .expect("entries live in directories")
            .entries
            .remove(name)
            .expect("entry exists");
        let inode = self.inode_mut(id);
        inode.ctime = now;
        let at = inode
            .links
            .iter()
            .position(|(dir, link)| *dir == parent && link == name)
            .expect("entries are recorded as links");
        let link = inode.links.swap_remove(at);
        if inode.links.is_empty() {
            inode.last_link = Some(link);
        }
        id
    }

    /// Removes the entry `name` from `parent`, dropping the link it held.
    pub(crate) fn remove_entry(&mut self, parent: InodeId, name: &[u8], now: Timespec) {
        let id = self.take_entry(parent, name, now);
        let isdir = self.isdir(id);
        if isdir == 0 {
            self.notify_inode(Vnode::Inode(id), inotify::IN_ATTRIB);
        }
        self.drop_link(parent, id);
        self.inodes.free_if_unused(id);
        self.reap();
        self.notify_name(parent, name, inotify::IN_DELETE | isdir, 0);
    }

    /// Drops the link count an entry of `id` in `parent` held.
    fn drop_link(&mut self, parent: InodeId, id: InodeId) {
        let inode = self.inode_mut(id);
        if inode.is_dir() {
            inode.nlink = 0;
            self.inode_mut(parent).nlink -= 1;
        } else {
            inode.nlink -= 1;
        }
    }

    /// Moves a directory's `..` from `from` to `to`, adjusting both link counts.
    fn reparent(&mut self, id: InodeId, from: InodeId, to: InodeId) {
        if !self.inode(id).is_dir() || from == to {
            return;
        }
        self.inode_mut(from).nlink -= 1;
        self.inode_mut(to).nlink += 1;
        self.inodes.acquire(to);
        self.inode_mut(id).dir_mut().expect("checked above").parent = to;
        self.inodes.release(from);
        self.reap();
    }

    /// Moves `old_name` in `old_parent` to `new_name` in `new_parent`, replacing any target the
    /// caller already checked.
    pub(crate) fn rename(
        &mut self,
        old_parent: InodeId,
        old_name: &[u8],
        new_parent: InodeId,
        new_name: Vec<u8>,
        now: Timespec,
    ) {
        let target = self.entry(new_parent, &new_name);
        if let Some(target) = target {
            self.take_entry(new_parent, &new_name, now);
            self.drop_link(new_parent, target);
        }
        let id = self.take_entry(old_parent, old_name, now);
        self.reparent(id, old_parent, new_parent);
        self.insert_entry(new_parent, new_name.clone(), id, now);
        self.notify_move(id, (old_parent, old_name), (new_parent, &new_name));
        if let Some(target) = target {
            self.notify_inode(
                Vnode::Inode(target),
                inotify::IN_ATTRIB | self.isdir(target),
            );
        }
        self.notify_inode(Vnode::Inode(id), inotify::IN_MOVE_SELF);
        if let Some(target) = target {
            self.inodes.free_if_unused(target);
            self.reap();
        }
    }

    /// Swaps two existing entries the caller already checked.
    pub(crate) fn exchange(
        &mut self,
        old_parent: InodeId,
        old_name: &[u8],
        new_parent: InodeId,
        new_name: &[u8],
        now: Timespec,
    ) {
        let old = self.take_entry(old_parent, old_name, now);
        let new = self.take_entry(new_parent, new_name, now);
        self.reparent(old, old_parent, new_parent);
        self.reparent(new, new_parent, old_parent);
        self.insert_entry(old_parent, old_name.to_vec(), new, now);
        self.insert_entry(new_parent, new_name.to_vec(), old, now);
        self.notify_move(old, (old_parent, old_name), (new_parent, new_name));
        self.notify_inode(Vnode::Inode(old), inotify::IN_MOVE_SELF);
        self.notify_move(new, (new_parent, new_name), (old_parent, old_name));
        self.notify_inode(Vnode::Inode(new), inotify::IN_MOVE_SELF);
    }

    /// Returns the name `id` has in `parent`.
    fn name_in(&self, parent: InodeId, id: InodeId) -> Option<&[u8]> {
        self.inode(parent)
            .dir()?
            .entries
            .iter()
            .find(|(_, child)| **child == id)
            .map(|(name, _)| name.as_slice())
    }

    /// Finds a directory holding a link to the non-directory `id`, searching its filesystem.
    fn find_parent(&self, id: InodeId) -> Option<InodeId> {
        let Vnode::Inode(root) = self.mounts[index(self.inode(id).mount)].root else {
            return None;
        };
        let mut pending = vec![root];
        while let Some(dir) = pending.pop() {
            for child in self.inode(dir).dir()?.entries.values() {
                if *child == id {
                    return Some(dir);
                }
                if self.inode(*child).is_dir() {
                    pending.push(*child);
                }
            }
        }
        None
    }

    /// Bytes stored in regular files and symlinks of one mount.
    pub(crate) fn used_bytes(&self, mount: MountId) -> u64 {
        self.inodes
            .iter()
            .filter(|inode| inode.mount == mount)
            .map(|inode| match &inode.node {
                Node::File(bytes) | Node::Symlink(bytes) => bytes.len() as u64,
                Node::Dir(_) | Node::CharDev(_) | Node::Socket => 0,
            })
            .sum()
    }

    /// Inodes of one mount.
    pub(crate) fn inode_count(&self, mount: MountId) -> u64 {
        self.inodes
            .iter()
            .filter(|inode| inode.mount == mount)
            .count() as u64
    }
}

impl DevNumber {
    /// Device number 0:0, carried by every node that is not a device.
    pub(crate) const NONE: Self = Self { major: 0, minor: 0 };
}

fn index(id: MountId) -> usize {
    usize::try_from(id.0).expect("u32 fits in usize")
}

fn dir_inode(parent: InodeId, mount: MountId, perm: u32, cred: Cred, now: Timespec) -> Inode {
    Inode {
        node: Node::Dir(Dir {
            entries: BTreeMap::new(),
            parent,
        }),
        mount,
        perm,
        uid: cred.uid,
        gid: cred.gid,
        nlink: 2,
        atime: now,
        mtime: now,
        ctime: now,
        btime: now,
        refs: 0,
        links: Vec::new(),
        last_link: None,
    }
}

fn leaf(node: Node, mount: MountId, perm: u32, cred: Cred, now: Timespec) -> Inode {
    Inode {
        node,
        mount,
        perm,
        uid: cred.uid,
        gid: cred.gid,
        nlink: 1,
        atime: now,
        mtime: now,
        ctime: now,
        btime: now,
        refs: 0,
        links: Vec::new(),
        last_link: None,
    }
}

/// Read-only view for resolving paths as one process: the namespace plus the process table
/// that `/proc` shows.
#[derive(Clone, Copy)]
pub(crate) struct Walker<'a> {
    pub(crate) vfs: &'a Vfs,
    pub(crate) tasks: &'a Tasks,
    pub(crate) pid: Pid,
    pub(crate) cred: Cred,
}

impl Walker<'_> {
    pub(crate) fn attr(&self, node: Vnode) -> Attr {
        match node {
            Vnode::Inode(id) => self.vfs.inode_attr(id),
            Vnode::Proc(node) => self.proc_attr(node),
            Vnode::Anon(node) => self.vfs.anon_attr(node),
        }
    }

    pub(crate) fn permits(&self, node: Vnode, want: u32) -> bool {
        self.attr(node).permits(self.cred, want)
    }

    fn require(&self, node: Vnode, want: u32) -> Result<(), Errno> {
        if self.permits(node, want) {
            Ok(())
        } else {
            Err(Errno::EACCES)
        }
    }

    /// Requires a live, searchable, writable directory to add or remove entries in.
    pub(crate) fn require_dir_writable(&self, dir: Vnode) -> Result<(), Errno> {
        if self.attr(dir).nlink == 0 {
            return Err(Errno::ENOENT);
        }
        self.require(dir, MAY_WRITE | MAY_EXEC)
    }

    /// Enforces the sticky-directory rule: only the owner of the entry or the directory may remove it.
    pub(crate) fn require_may_delete(&self, dir: Vnode, victim: Vnode) -> Result<(), Errno> {
        self.require_dir_writable(dir)?;
        let dir = self.attr(dir);
        if dir.perm & mode::S_ISVTX != 0
            && dir.uid != self.cred.uid
            && self.attr(victim).uid != self.cred.uid
        {
            return Err(Errno::EPERM);
        }
        Ok(())
    }

    /// The entry `name` in `dir` as stored, without crossing a mount on it.
    pub(crate) fn entry(&self, dir: Vnode, name: &[u8]) -> Option<Vnode> {
        match dir {
            Vnode::Inode(id) => self.vfs.entry(id, name).map(Vnode::Inode),
            Vnode::Proc(node) => self.proc_entry(node, name).map(Vnode::Proc),
            Vnode::Anon(_) => None,
        }
    }

    /// The parent directory, crossing up out of a mount root.
    pub(crate) fn parent_of(&self, dir: Vnode) -> Vnode {
        if let Some(mountpoint) = self.vfs.covers(dir) {
            return self.parent_of(Vnode::Inode(mountpoint));
        }
        match dir {
            Vnode::Inode(id) => Vnode::Inode(self.vfs.mem_parent(id)),
            Vnode::Proc(node) => Vnode::Proc(node.parent()),
            Vnode::Anon(_) => dir,
        }
    }

    pub(crate) fn link(&self, node: Vnode) -> Option<Result<Link, Errno>> {
        match node {
            Vnode::Inode(id) => match &self.vfs.inode(id).node {
                Node::Symlink(target) => Some(Ok(Link::Path(target.clone()))),
                Node::File(_) | Node::Dir(_) | Node::CharDev(_) | Node::Socket => None,
            },
            Vnode::Proc(node) => self.proc_link(node),
            Vnode::Anon(_) => None,
        }
    }

    /// Resolves every component but the last, following symlinks on the way.
    pub(crate) fn walk(&self, base: Vnode, path: &[u8], hops: &mut u32) -> Result<Parent, Errno> {
        let mut dir = if path.first() == Some(&b'/') {
            self.vfs.root()
        } else {
            base
        };
        let parts: Vec<&[u8]> = path
            .split(|byte| *byte == b'/')
            .filter(|part| !part.is_empty())
            .collect();
        let trailing_slash = path.len() > 1 && path.ends_with(b"/");
        let Some((last, intermediate)) = parts.split_last() else {
            return Ok(Parent {
                dir,
                last: Last::Root,
                trailing_slash: false,
            });
        };
        for part in intermediate {
            dir = self.step(dir, part, hops)?;
        }
        self.search(dir)?;
        let last = match *last {
            b"." => Last::Dot,
            b".." => Last::DotDot,
            name if name.len() > limits::NAME_MAX => return Err(Errno::ENAMETOOLONG),
            name => Last::Name(name.to_vec()),
        };
        Ok(Parent {
            dir,
            last,
            trailing_slash,
        })
    }

    fn search(&self, dir: Vnode) -> Result<(), Errno> {
        if !self.attr(dir).is_dir() {
            return Err(Errno::ENOTDIR);
        }
        self.require(dir, MAY_EXEC)
    }

    fn step(&self, dir: Vnode, part: &[u8], hops: &mut u32) -> Result<Vnode, Errno> {
        self.search(dir)?;
        match part {
            b"." => Ok(dir),
            b".." => Ok(self.parent_of(dir)),
            name if name.len() > limits::NAME_MAX => Err(Errno::ENAMETOOLONG),
            name => {
                let child = self.entry(dir, name).ok_or(Errno::ENOENT)?;
                match self.link(child) {
                    Some(link) => self.follow_link(dir, link?, hops),
                    None => Ok(self.vfs.cross(child)),
                }
            }
        }
    }

    /// Follows one symlink found in `dir`.
    pub(crate) fn follow_link(
        &self,
        dir: Vnode,
        link: Link,
        hops: &mut u32,
    ) -> Result<Vnode, Errno> {
        *hops += 1;
        if *hops > MAX_SYMLINKS {
            return Err(Errno::ELOOP);
        }
        match link {
            Link::Jump(node) => Ok(node),
            Link::Path(target) if target.is_empty() => Err(Errno::ENOENT),
            Link::Path(target) => {
                let parent = self.walk(dir, &target, hops)?;
                self.lookup(&parent, Follow::Yes, hops)
            }
        }
    }

    /// Resolves the final component of `parent`.
    pub(crate) fn lookup(
        &self,
        parent: &Parent,
        follow: Follow,
        hops: &mut u32,
    ) -> Result<Vnode, Errno> {
        let found = match &parent.last {
            Last::Root => self.vfs.root(),
            Last::Dot => parent.dir,
            Last::DotDot => self.parent_of(parent.dir),
            Last::Name(name) => {
                let child = self.entry(parent.dir, name).ok_or(Errno::ENOENT)?;
                match self.link(child) {
                    Some(link) if follow == Follow::Yes || parent.trailing_slash => {
                        self.follow_link(parent.dir, link?, hops)?
                    }
                    Some(_) | None => self.vfs.cross(child),
                }
            }
        };
        if parent.trailing_slash && !self.attr(found).is_dir() {
            return Err(Errno::ENOTDIR);
        }
        Ok(found)
    }

    /// The records `getdents64` returns for `dir`, starting with `.` and `..`.
    pub(crate) fn list(&self, dir: Vnode) -> Vec<DirEntry> {
        let dot = |name: &[u8], node: Vnode| DirEntry {
            name: name.to_vec(),
            ino: self.attr(node).ino,
            kind: FileType::Directory,
        };
        let parent = match dir {
            Vnode::Inode(id) if self.vfs.covers(dir).is_none() => {
                Vnode::Inode(self.vfs.mem_parent(id))
            }
            Vnode::Inode(_) | Vnode::Anon(_) => dir,
            Vnode::Proc(node) => self.parent_of(Vnode::Proc(node)),
        };
        let mut entries = vec![dot(b".", dir), dot(b"..", parent)];
        match dir {
            Vnode::Inode(id) => {
                let stored = self.vfs.inode(id).dir().expect("listing a directory");
                entries.extend(stored.entries.iter().map(|(name, child)| {
                    let attr = self.vfs.inode_attr(*child);
                    DirEntry {
                        name: name.clone(),
                        ino: attr.ino,
                        kind: attr.kind,
                    }
                }));
            }
            Vnode::Proc(node) => entries.extend(self.proc_list(node)),
            Vnode::Anon(_) => {}
        }
        entries
    }

    /// The absolute path of a node, crossing mounts upwards.
    pub(crate) fn path_of(&self, node: Vnode) -> Result<Vec<u8>, Errno> {
        if let Vnode::Anon(anon) = node {
            return Ok(anon.name());
        }
        let mut parts: Vec<Vec<u8>> = Vec::new();
        let mut current = node;
        while current != self.vfs.root() {
            if let Some(mountpoint) = self.vfs.covers(current) {
                current = Vnode::Inode(mountpoint);
                continue;
            }
            match current {
                Vnode::Inode(id) => {
                    let inode = self.vfs.inode(id);
                    if inode.nlink == 0 {
                        return Err(Errno::ENOENT);
                    }
                    let parent = match inode.dir() {
                        Some(dir) => dir.parent,
                        None => self.vfs.find_parent(id).ok_or(Errno::ENOENT)?,
                    };
                    let name = self.vfs.name_in(parent, id).ok_or(Errno::ENOENT)?;
                    parts.push(name.to_vec());
                    current = Vnode::Inode(parent);
                }
                Vnode::Proc(proc) => {
                    parts.push(proc.name());
                    current = self.parent_of(current);
                }
                Vnode::Anon(_) => unreachable!("anon nodes return early"),
            }
        }
        if parts.is_empty() {
            return Ok(b"/".to_vec());
        }
        Ok(parts
            .iter()
            .rev()
            .flat_map(|part| [b"/".as_slice(), part])
            .flatten()
            .copied()
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: Timespec = Timespec {
        tv_sec: 1,
        tv_nsec: 0,
    };

    fn root(vfs: &Vfs) -> InodeId {
        vfs.root().inode().expect("stored root")
    }

    #[test]
    fn unlinked_inode_is_freed_on_last_release() {
        let mut vfs = Vfs::new(NOW);
        let file = vfs.create(
            root(&vfs),
            b"f".to_vec(),
            Kind::File(Vec::new()),
            0o644,
            Cred::USER,
            NOW,
        );
        vfs.inodes.acquire(file);
        vfs.remove_entry(root(&vfs), b"f", NOW);
        assert!(vfs.inodes.contains(file), "open file survives unlink");
        vfs.inodes.release(file);
        assert!(!vfs.inodes.contains(file), "last close frees it");
    }

    #[test]
    fn removed_directory_keeps_its_parent_until_freed() {
        let mut vfs = Vfs::new(NOW);
        let outer = vfs.create(root(&vfs), b"a".to_vec(), Kind::Dir, 0o755, Cred::USER, NOW);
        let inner = vfs.create(outer, b"b".to_vec(), Kind::Dir, 0o755, Cred::USER, NOW);
        vfs.inodes.acquire(inner);
        vfs.remove_entry(outer, b"b", NOW);
        vfs.remove_entry(root(&vfs), b"a", NOW);
        assert_eq!(
            vfs.mem_parent(inner),
            outer,
            "a removed cwd still resolves .."
        );
        assert!(vfs.inodes.contains(outer));
        vfs.inodes.release(inner);
        assert!(
            !vfs.inodes.contains(inner) && !vfs.inodes.contains(outer),
            "both freed"
        );
    }
}
