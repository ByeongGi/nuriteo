//! The namespace: a mount table over stored filesystems and `/proc`, path resolution with Linux
//! semantics, and the mutations stored filesystems support.

mod anon;
pub(crate) mod cgroupfs;
pub(crate) mod fanwatch;
mod fdinfo;
pub(crate) mod fuse;
pub(crate) mod image;
mod inode;
pub(crate) mod locks;
pub(crate) mod loopdev;
mod mounts;
pub(crate) mod overlay;
mod procfs;
mod seed;
pub(crate) mod sysblock;
mod table;
pub(crate) mod watch;

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::rc::{Rc, Weak};

use system_storage::{
    FileStore, INLINE_SYMLINK, Ino, Limits, NewInode, NodeKind, Pool, RenameMode, Seek, SetAttr,
};

use crate::file::pty::Pty;

pub(crate) use anon::{AnonClass, AnonNode, NsKind};
pub(crate) use cgroupfs::{CgFile, weight_of};
pub(crate) use inode::{DevNumber, InodeId};
pub(crate) use mounts::{Mount, ProcView, Propagation};
pub(crate) use procfs::{
    Change, ENTROPY_BITS, HIDE_ALL, ProcNode, SystemInfo, SysvIpc, cpuinfo_riscv64, fixed_load,
    uuid,
};
pub use seed::SeedError;
pub(crate) use watch::{Update, Watches};

use crate::abi::{Errno, Stat, Timespec, dirent, inotify, limits, magic, mode, statfs};
use crate::task::caps::cap;
use crate::task::{Cred, Pid, TaskId, Tasks};

/// Symlinks followed during one resolution before `ELOOP`, as in Linux `MAXSYMLINKS`.
pub(crate) const MAX_SYMLINKS: u32 = 40;

/// Permission bits a lookup asks for.
pub(crate) const MAY_EXEC: u32 = 1;
pub(crate) const MAY_WRITE: u32 = 2;
pub(crate) const MAY_READ: u32 = 4;

/// The flags of an inode (`FS_*_FL`).
pub(crate) mod flag {
    /// Nothing about the file changes, nor does it gain or lose a name.
    pub(crate) const IMMUTABLE: u32 = 0x10;
    /// The file only grows; a directory only gains names.
    pub(crate) const APPEND: u32 = 0x20;
    pub(crate) const NODUMP: u32 = 0x40;
    pub(crate) const NOATIME: u32 = 0x80;
    /// Those every filesystem here has; an ext image has more, which are kept and shown.
    pub(crate) const COMMON: u32 = IMMUTABLE | APPEND | NODUMP | NOATIME;
}

/// Identifies one entry of the mount table.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) struct MountId(u32);

/// What backs a stored filesystem's bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Backing {
    /// The root filesystem, on the store the host supplied; `fsync` commits it.
    Storage,
    /// Kernel memory only.
    Memory,
}

/// `f_type` of squashfs.
const SQUASHFS_MAGIC: i64 = 0x7371_7368;
/// `f_type` of ext2, ext3 and ext4.
const EXT_SUPER_MAGIC: i64 = 0xef53;
const MQUEUE_MAGIC: i64 = 0x1980_0202;
const NSFS_MAGIC: i64 = 0x6e73_6673;
const CGROUP2_SUPER_MAGIC: i64 = 0x6367_7270;
const BPF_FS_MAGIC: i64 = 0xcafe_4a11;
const OVERLAYFS_SUPER_MAGIC: i64 = 0x794c_7630;
const FUSE_SUPER_MAGIC: i64 = 0x6573_5546;

/// The filesystem a mount shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Fs {
    /// A tmpfs-like filesystem on a [`FileStore`].
    Memfs(Backing),
    /// `/dev`: stored like memfs, seeded with device nodes.
    Devtmpfs,
    /// An ext2, ext3 or ext4 image, which is written when it is on a loop device; the name is
    /// the type it was mounted as.
    Ext(&'static str),
    /// A squashfs image, which is never written.
    Squashfs,
    /// `/proc`: synthesized from kernel state on every lookup.
    Proc,
    /// `/sys`: the files that say how many CPUs there are.
    Sysfs,
    /// The tree of control groups.
    Cgroup2,
    /// The POSIX message queues of an IPC namespace, where `mount` puts them.
    Mqueue,
    /// The names programs and maps of `bpf` are kept by.
    Bpf,
    /// Directories of other filesystems shown as one ([`overlay`]).
    Overlay,
    /// The files of a program of the guest ([`fuse`]), on a block device with `blk`.
    Fuse { blk: bool },
    /// pipefs: the inodes of pipes; never mounted on a path.
    Pipefs,
    /// anon_inodefs: the inode epoll and eventfd files share; never mounted on a path.
    AnonInodefs,
    /// sockfs: the inodes of sockets; never mounted on a path.
    Sockfs,
    /// nsfs: the files of namespaces, each mounted by itself with a bind.
    Nsfs,
}

impl Fs {
    /// Whether it is an image in a file.
    pub(crate) fn is_image(self) -> bool {
        matches!(self, Self::Ext(_) | Self::Squashfs)
    }

    /// The `statfs` type magic and the mount flags, which `/proc/mounts` spells out.
    pub(crate) fn statfs_kind(self) -> (i64, i64) {
        match self {
            Self::Proc => (
                magic::PROC_SUPER_MAGIC,
                statfs::ST_NOSUID | statfs::ST_NODEV | statfs::ST_NOEXEC | statfs::ST_RELATIME,
            ),
            Self::Sysfs => (
                magic::SYSFS_MAGIC,
                statfs::ST_NOSUID | statfs::ST_NODEV | statfs::ST_NOEXEC | statfs::ST_RELATIME,
            ),
            Self::Cgroup2 => (
                CGROUP2_SUPER_MAGIC,
                statfs::ST_NOSUID | statfs::ST_NODEV | statfs::ST_NOEXEC | statfs::ST_RELATIME,
            ),
            Self::Mqueue => (MQUEUE_MAGIC, statfs::ST_RELATIME),
            Self::Bpf => (BPF_FS_MAGIC, statfs::ST_RELATIME),
            Self::Memfs(Backing::Storage) => (magic::TMPFS_MAGIC, statfs::ST_RELATIME),
            // The devices are there to be opened.
            Self::Devtmpfs => (magic::TMPFS_MAGIC, statfs::ST_NOSUID | statfs::ST_RELATIME),
            Self::Memfs(Backing::Memory) => (
                magic::TMPFS_MAGIC,
                statfs::ST_NOSUID | statfs::ST_NODEV | statfs::ST_RELATIME,
            ),
            Self::Ext(_) => (EXT_SUPER_MAGIC, statfs::ST_RDONLY | statfs::ST_RELATIME),
            Self::Squashfs => (SQUASHFS_MAGIC, statfs::ST_RDONLY | statfs::ST_RELATIME),
            Self::Overlay => (OVERLAYFS_SUPER_MAGIC, statfs::ST_RELATIME),
            Self::Fuse { .. } => (FUSE_SUPER_MAGIC, statfs::ST_RELATIME),
            Self::Pipefs => (magic::PIPEFS_MAGIC, 0),
            Self::AnonInodefs => (magic::ANON_INODE_FS_MAGIC, 0),
            Self::Sockfs => (magic::SOCKFS_MAGIC, 0),
            Self::Nsfs => (NSFS_MAGIC, 0),
        }
    }

    /// The type name `/proc/mounts` shows, which is also the source name of these
    /// filesystems; the stored root is `rootfs`, as an initramfs root is.
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Memfs(Backing::Storage) => "rootfs",
            Self::Memfs(Backing::Memory) => "tmpfs",
            Self::Devtmpfs => "devtmpfs",
            Self::Ext(name) => name,
            Self::Squashfs => "squashfs",
            Self::Proc => "proc",
            Self::Sysfs => "sysfs",
            Self::Cgroup2 => "cgroup2",
            Self::Mqueue => "mqueue",
            Self::Bpf => "bpf",
            Self::Overlay => "overlay",
            Self::Fuse { blk: false } => "fuse",
            Self::Fuse { blk: true } => "fuseblk",
            Self::Pipefs => "pipefs",
            Self::AnonInodefs => "anon_inodefs",
            Self::Sockfs => "sockfs",
            Self::Nsfs => "nsfs",
        }
    }
}

/// The memory there is for what filesystems hold in it.
#[derive(Debug, Clone)]
pub(crate) struct Memory {
    /// What all of them have between them. The kernel keeps the rest for itself: a program that
    /// fills a filesystem must leave it enough to delete the file again.
    pub(crate) pool: Pool,
    /// Blocks, and inodes, a tmpfs has when its options do not say, as on Linux: half the
    /// pages of the machine.
    pub(crate) half: u64,
}

impl Memory {
    /// For a machine with `machine` bytes, `kernel` of which the kernel can have.
    pub(crate) fn of(machine: u64, kernel: u64) -> Self {
        Self {
            pool: Pool::new(kernel.min(machine) / 4 * 3),
            half: machine / 2 / system_storage::BLOCK,
        }
    }

    /// The limits of a tmpfs without options.
    pub(crate) fn limits(&self) -> Limits {
        Limits {
            blocks: Some(self.half),
            inodes: Some(self.half),
        }
    }
}

/// The inodes of a stored filesystem.
struct Store(Box<dyn FileStore>);

impl std::fmt::Debug for Store {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Store")
            .field("usage", &self.0.usage())
            .finish_non_exhaustive()
    }
}

/// A node of the namespace: a stored inode or a synthesized `/proc` entry, with the mount it
/// was reached through.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum Vnode {
    Inode(InodeId),
    Proc(MountId, ProcNode),
    Anon(AnonNode),
}

impl Vnode {
    pub(crate) fn inode(self) -> Option<InodeId> {
        match self {
            Self::Inode(id) => Some(id),
            Self::Proc(..) | Self::Anon(_) => None,
        }
    }

    /// The same node of the filesystem, as the mount `id` of it has it.
    pub(crate) fn in_mount(self, id: MountId) -> Self {
        match self {
            Self::Inode(inode) => Self::Inode(InodeId {
                mount: id,
                ino: inode.ino,
            }),
            Self::Proc(_, node) => Self::Proc(id, node),
            Self::Anon(_) => self,
        }
    }

    /// Fails the way Linux fails a change in a `/proc` directory once lookups succeeded:
    /// `procfs` has no create, unlink, or rename operations.
    pub(crate) fn require_stored_dir(self) -> Result<(), Errno> {
        match self {
            Self::Inode(_) => Ok(()),
            Self::Proc(..) | Self::Anon(_) => Err(Errno::EPERM),
        }
    }

    /// Fails a lookup of a missing name in a `/proc` directory, which Linux reports as
    /// `ENOENT` instead of a name that could be created.
    pub(crate) fn require_creatable(self) -> Result<(), Errno> {
        match self {
            Self::Inode(_) => Ok(()),
            Self::Proc(..) | Self::Anon(_) => Err(Errno::ENOENT),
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
    BlockDev,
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
            Self::BlockDev => mode::S_IFBLK,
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
            Self::BlockDev => dirent::DT_BLK,
            Self::Fifo => dirent::DT_FIFO,
            Self::Socket => dirent::DT_SOCK,
            Self::Anon => dirent::DT_UNKNOWN,
        }
    }

    /// The type of a directory entry; one that does not say is taken for what says nothing.
    fn from_dirent(kind: u32) -> Self {
        [
            Self::Regular,
            Self::Directory,
            Self::Symlink,
            Self::CharDev,
            Self::BlockDev,
            Self::Fifo,
            Self::Socket,
        ]
        .into_iter()
        .find(|known| u32::from(known.dirent()) == kind)
        .unwrap_or(Self::Anon)
    }

    fn stored(kind: system_storage::FileKind) -> Self {
        use system_storage::FileKind as Stored;
        match kind {
            Stored::Regular => Self::Regular,
            Stored::Directory => Self::Directory,
            Stored::Symlink => Self::Symlink,
            Stored::CharDev => Self::CharDev,
            Stored::Fifo => Self::Fifo,
            Stored::Socket => Self::Socket,
            Stored::BlockDev => Self::BlockDev,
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
    /// Allocated 512-byte blocks: [`Walker::attr_with_blocks`] counts them, and elsewhere
    /// there are 0, as a file with holes has to be walked for them.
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
    /// The attributes of a file that is not there any more.
    fn gone(id: InodeId) -> Self {
        Self {
            kind: FileType::Regular,
            perm: 0,
            uid: 0,
            gid: 0,
            nlink: 0,
            size: 0,
            blocks: 0,
            blksize: 4096,
            rdev: DevNumber::NONE,
            ino: id.as_u64(),
            mount: id.mount,
            atime: Timespec::default(),
            mtime: Timespec::default(),
            ctime: Timespec::default(),
            btime: Timespec::default(),
        }
    }

    pub(crate) fn is_dir(&self) -> bool {
        self.kind == FileType::Directory
    }

    /// Whether `cred` may do `want`. `CAP_DAC_OVERRIDE` reads and writes anything, searches
    /// any directory, and executes a file that anyone may execute; `CAP_DAC_READ_SEARCH`
    /// reads anything and searches any directory.
    pub(crate) fn permits(&self, cred: &Cred, want: u32) -> bool {
        let can = |cap| cred.can_over(self.uid, self.gid, cap);
        if can(cap::DAC_OVERRIDE)
            && (want & MAY_EXEC == 0 || self.is_dir() || self.perm & 0o111 != 0)
        {
            return true;
        }
        let searches = if self.is_dir() { MAY_EXEC } else { 0 };
        if can(cap::DAC_READ_SEARCH) && want & !(MAY_READ | searches) == 0 {
            return true;
        }
        let granted = if cred.uid == self.uid {
            self.perm >> 6
        } else if cred.in_group(self.gid) {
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
            // Images and servers say these, and may say anything.
            st_size: i64::try_from(self.size).unwrap_or(i64::MAX),
            st_blksize: i32::try_from(self.blksize).unwrap_or(i32::MAX),
            st_blocks: i64::try_from(self.blocks).unwrap_or(i64::MAX),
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

/// What `openat2` forbids on the way to a file (`RESOLVE_*`).
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct Scope {
    /// No other mount is gone to.
    pub(crate) no_xdev: bool,
    /// No link of `/proc` is followed that jumps to a file, as `exe` and those in `fd` do.
    pub(crate) no_magic_links: bool,
    /// No link is followed at all.
    pub(crate) no_links: bool,
    /// The directory the way may not leave.
    pub(crate) beneath: Option<Vnode>,
    /// The directory it began in is the root on the way.
    pub(crate) in_root: bool,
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
    File,
    Dir,
    Symlink(Vec<u8>),
    CharDev(DevNumber),
    BlockDev(DevNumber),
    Fifo,
    Socket,
}

impl Kind {
    fn node(self) -> NodeKind {
        match self {
            Self::File => NodeKind::Regular,
            Self::Dir => NodeKind::Directory,
            Self::Symlink(target) => NodeKind::Symlink(target),
            Self::CharDev(number) => NodeKind::CharDev(number.encode()),
            Self::BlockDev(number) => NodeKind::BlockDev(number.encode()),
            Self::Fifo => NodeKind::Fifo,
            Self::Socket => NodeKind::Socket,
        }
    }
}

/// A named pipe some process has open or waits to open. The pipe lives while a descriptor of
/// it is open; the tasks are those blocked in `open` until the other end is opened.
#[derive(Debug, Default)]
pub(crate) struct Fifo {
    pub(crate) pipe: Weak<RefCell<crate::file::pipe::Pipe>>,
    pub(crate) readers: std::collections::BTreeSet<crate::task::TaskId>,
    pub(crate) writers: std::collections::BTreeSet<crate::task::TaskId>,
}

/// The errno a store failure reports; the kernel checks names, kinds, and emptiness first, so
/// only device trouble and a full device reach a caller in practice.
pub(crate) fn store_errno(err: system_storage::Error) -> Errno {
    use system_storage::Error;
    match err {
        Error::NotFound => Errno::ENOENT,
        Error::Exists => Errno::EEXIST,
        Error::NotDir => Errno::ENOTDIR,
        Error::IsDir => Errno::EISDIR,
        Error::NotEmpty => Errno::ENOTEMPTY,
        Error::Invalid => Errno::EINVAL,
        Error::NameTooLong => Errno::ENAMETOOLONG,
        Error::NotPermitted => Errno::EPERM,
        Error::NoSpace => Errno::ENOSPC,
        Error::ReadOnly => Errno::EROFS,
        Error::TooManyLinks => Errno::EMLINK,
        Error::TooLarge => Errno::EFBIG,
        Error::Unsupported => Errno::EOPNOTSUPP,
        Error::Unreplayed => Errno::EUCLEAN,
        Error::Device(device) if device.code == -Errno::ENOSPC.as_raw() => Errno::ENOSPC,
        Error::Server(errno) => Errno::from_raw(errno).unwrap_or(Errno::EIO),
        Error::Device(_) | Error::Corrupt(_) | Error::Version { .. } => Errno::EIO,
    }
}

fn stored_time(time: Timespec) -> system_storage::Timespec {
    system_storage::Timespec {
        sec: time.tv_sec,
        nsec: u32::try_from(time.tv_nsec).expect("normalized nanoseconds"),
    }
}

fn kernel_time(time: system_storage::Timespec) -> Timespec {
    Timespec {
        tv_sec: time.sec,
        tv_nsec: i64::from(time.nsec),
    }
}

/// Whom `SIGIO` of an open file goes to, and on whose behalf.
#[derive(Debug, Clone)]
pub(crate) struct Owner {
    pub(crate) file: std::rc::Weak<crate::file::OpenFile>,
    /// A process, or as a negative number a process group; 0 is nobody.
    pub(crate) to: i32,
    /// Whether `to` is a thread, which alone is told (`F_SETOWN_EX` with `F_OWNER_TID`).
    pub(crate) thread: bool,
    /// The signal in place of `SIGIO` (`F_SETSIG`), which then says of which descriptor it
    /// is; 0 is `SIGIO`, which says nothing.
    pub(crate) signal: i32,
    pub(crate) fd: i32,
    /// The real and effective user of the process that named the owner: the signal reaches
    /// only processes that user could signal.
    pub(crate) uid: u32,
    pub(crate) euid: u32,
}

#[derive(Debug)]
pub(crate) struct Vfs {
    mounts: table::Table,
    /// How many mounts are in each mount namespace, and in each tree of its own.
    mounts_in: BTreeMap<u64, usize>,
    /// The peer groups the mounts are in.
    groups: table::Groups,
    /// The nodes mounts are on, and the mount covering each.
    covered: BTreeMap<Vnode, MountId>,
    /// The trees of mounts, by the number of the mount namespace.
    trees: BTreeMap<u64, mounts::Tree>,
    /// The number the next tree of its own gets.
    next_apart: u64,
    /// Whether what the kernel starts with is there.
    booted: bool,
    /// Wall-clock time the kernel booted.
    pub(crate) boot: Timespec,
    anon: anon::AnonInodes,
    pipefs: MountId,
    anonfs: MountId,
    nsfs: MountId,
    sockfs: MountId,
    /// The loop devices, each with the file it has.
    loops: [Option<loopdev::Loop>; loopdev::LOOPS as usize],
    /// How many open files there are of each.
    loop_opens: [u32; loopdev::LOOPS as usize],
    loop_use: [loopdev::Use; loopdev::LOOPS as usize],
    /// Open ptys by index, for `/dev/pts/N`.
    ptys: BTreeMap<u32, Weak<RefCell<Pty>>>,
    /// `/dev/console` once it was opened, and the terminal that prints what it is given.
    console: Option<Rc<RefCell<Pty>>>,
    console_output: Option<Weak<RefCell<Pty>>>,
    /// inotify watches and host subscriptions, and the events waiting for the kernel.
    pub(crate) watches: Watches,
    /// What io_uring calls left to do once they returned.
    pub(crate) uring: crate::file::uring::Deferred,
    /// What the kernel keeps for all of them.
    pub(crate) rings: Rc<crate::file::uring::Tally>,
    /// The entry each inode that lost its last name while held had last; events on it still
    /// name that entry, as a Linux dentry keeps its parent after unlink.
    last_link: BTreeMap<InodeId, (InodeId, Vec<u8>)>,
    /// The directories that have no name any more and are still held: what becomes of them is
    /// told as of a directory.
    gone_dirs: BTreeSet<InodeId>,
    /// An overlay has more nodes than are kept.
    crowded: Cell<bool>,
    /// The names `memfd_create` was given for the files it made.
    pub(crate) memfds: BTreeMap<InodeId, Vec<u8>>,
    /// POSIX record locks, by inode.
    pub(crate) locks: locks::Locks,
    /// The named pipes that are open or being opened.
    pub(crate) fifos: BTreeMap<InodeId, Fifo>,
    /// The owners `F_SETOWN` gave open files: whom `SIGIO` goes to when a file with `O_ASYNC`
    /// becomes ready.
    pub(crate) owners: Vec<Owner>,
    /// The POSIX message queues by name.
    /// The POSIX message queues, by the IPC namespace they are in and their name.
    /// The IPC namespaces that ended while their message queues are mounted.
    pub(crate) ended_queues: BTreeSet<u64>,
    pub(crate) mqueues: BTreeMap<(u64, Vec<u8>), Rc<RefCell<crate::file::mqueue::Mqueue>>>,
    /// The wall clock as programs set it.
    pub(crate) clock: crate::time::WallClock,
    /// The kernel log `syslog` reads.
    pub(crate) log: Vec<u8>,
    /// Shared by every open file, so that its count is theirs and one more.
    files: Rc<()>,
    /// The leases of open files.
    pub(crate) leases: Vec<crate::syscall::lease::Lease>,
    /// The [`flag`]s of the inodes that have any.
    flags: BTreeMap<InodeId, u32>,
    /// Extended attributes, by inode and name, for as long as the inode lives.
    pub(crate) xattrs: BTreeMap<InodeId, BTreeMap<Vec<u8>, Vec<u8>>>,
    pub(crate) memory: Memory,
    /// The filesystem, which is mounted nowhere, of the files `memfd_create` and `shmget` make.
    /// As on Linux it has no limit of its own.
    pub(crate) shm: InodeId,
    /// The seals (`F_SEAL_*`) of the files `memfd_create` made; no other file has an entry.
    pub(crate) seals: BTreeMap<InodeId, u32>,
    /// How many open file descriptions write to each file.
    writers: BTreeMap<InodeId, u32>,
    /// The open timerfds, which the tick expires.
    pub(crate) timerfds: crate::file::timerfd::TimerFds,
    /// The open pidfds, which are told when their process ends.
    pub(crate) pidfds: crate::file::signalfd::PidFds,
    /// The pending signals of the task whose call runs, which the signalfds read.
    pub(crate) pending_now: Rc<Cell<u64>>,
    /// What the call that runs asks programs that have files of their own.
    pub(crate) fuse: Rc<fuse::Hub>,
}

/// Major number of pty slaves (`UNIX98_PTY_SLAVE_MAJOR`).
pub(crate) const PTS_MAJOR: u32 = 136;
/// The `tty` group devpts gives slave nodes.
const TTY_GROUP: u32 = 5;

impl Vfs {
    /// The files that are open.
    pub(crate) fn open_files(&self) -> u64 {
        Rc::strong_count(&self.files) as u64 - 1
    }

    /// Counts one more for as long as what is returned is kept.
    pub(crate) fn count_file(&self) -> Rc<()> {
        Rc::clone(&self.files)
    }

    /// Builds the boot namespace on `root`: `/tmp` on `tmp`, `/dev` and `/proc` mounted over it,
    /// and the entries [`seed`] lists that `root` lacks, so a persistent root keeps what it holds.
    pub(crate) fn new(
        now: Timespec,
        root: Box<dyn FileStore>,
        tmp: Box<dyn FileStore>,
        memory: Memory,
    ) -> Result<Self, SeedError> {
        let mut vfs = Self {
            mounts: table::Table::new(),
            mounts_in: BTreeMap::new(),
            groups: table::Groups::default(),
            covered: BTreeMap::new(),
            trees: BTreeMap::new(),
            next_apart: mounts::FIRST_APART,
            booted: false,
            boot: now,
            anon: anon::AnonInodes::default(),
            pipefs: Self::ROOT_MOUNT,
            anonfs: Self::ROOT_MOUNT,
            nsfs: Self::ROOT_MOUNT,
            sockfs: Self::ROOT_MOUNT,
            loops: Default::default(),
            loop_opens: Default::default(),
            loop_use: Default::default(),
            ptys: BTreeMap::new(),
            console: None,
            console_output: None,
            watches: Watches::default(),
            uring: crate::file::uring::Deferred::default(),
            rings: crate::file::uring::Tally::of_all(),
            last_link: BTreeMap::new(),
            gone_dirs: BTreeSet::new(),
            crowded: Cell::new(false),
            memfds: BTreeMap::new(),
            locks: locks::Locks::default(),
            fifos: BTreeMap::new(),
            owners: Vec::new(),
            ended_queues: BTreeSet::new(),
            mqueues: BTreeMap::new(),
            clock: crate::time::WallClock::default(),
            files: Rc::new(()),
            log: format!(
                "<5>[    0.000000] Linux version {} {}\n",
                crate::identity::RELEASE,
                crate::identity::VERSION
            )
            .into_bytes(),
            leases: Vec::new(),
            flags: BTreeMap::new(),
            xattrs: BTreeMap::new(),
            memory,
            shm: InodeId {
                mount: Self::ROOT_MOUNT,
                ino: Ino::ROOT,
            },
            seals: BTreeMap::new(),
            writers: BTreeMap::new(),
            timerfds: crate::file::timerfd::TimerFds::default(),
            pidfds: crate::file::signalfd::PidFds::default(),
            pending_now: Rc::new(Cell::new(0)),
            fuse: Rc::default(),
        };
        vfs.mount_root(root);
        seed::populate(&mut vfs, now, tmp)?;
        let root = |_| Vnode::Anon(AnonNode::Root);
        vfs.pipefs = vfs.push_mount(Fs::Pipefs, root, None, None);
        vfs.anonfs = vfs.push_mount(Fs::AnonInodefs, root, None, None);
        vfs.nsfs = vfs.push_mount(Fs::Nsfs, root, None, None);
        vfs.sockfs = vfs.push_mount(Fs::Sockfs, root, None, None);
        vfs.shm.mount = vfs.tmpfs(0o1777, (0, 0), Limits::default(), now);
        vfs.booted = true;
        Ok(vfs)
    }

    /// Creates a pty with the lowest free index and its `/dev/pts/N` node, owned by `cred`'s
    /// user and the `tty` group with mode 0620, as devpts mounted with `gid=5,mode=620` does.
    ///
    /// # Errors
    /// The errno creating the node failed with.
    pub(crate) fn new_pty(
        &mut self,
        cred: &Cred,
        now: Timespec,
        build: impl FnOnce(u32, InodeId) -> Pty,
    ) -> Result<Rc<RefCell<Pty>>, Errno> {
        let index = (0..)
            .find(|index| !self.ptys.contains_key(index))
            .expect("a free pty index");
        let (dir, _) = seed::parent(self, "/dev/pts/x")?;
        let owner = Cred {
            gid: TTY_GROUP,
            ..cred.clone()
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
            &owner,
            now,
        )?;
        let pty = Rc::new(RefCell::new(build(index, node)));
        self.ptys.insert(index, Rc::downgrade(&pty));
        Ok(pty)
    }

    /// The terminal behind `/dev/console`, which `build` makes when it is opened first.
    pub(crate) fn console(&mut self, build: impl FnOnce() -> Pty) -> Rc<RefCell<Pty>> {
        let made = || Rc::new(RefCell::new(build()));
        Rc::clone(self.console.get_or_insert_with(made))
    }

    /// The terminal `TIOCCONS` has the console print on.
    pub(crate) fn console_output(&self) -> Option<Rc<RefCell<Pty>>> {
        self.console_output.as_ref()?.upgrade()
    }

    pub(crate) fn print_console_on(&mut self, pty: Option<&Rc<RefCell<Pty>>>) {
        self.console_output = pty.map(Rc::downgrade);
    }

    /// The open pty `index`.
    pub(crate) fn pty(&self, index: u32) -> Option<Rc<RefCell<Pty>>> {
        self.ptys.get(&index).and_then(Weak::upgrade)
    }

    /// Forgets pty `index` and removes `/dev/pts/N`, as devpts does when the master closes.
    pub(crate) fn remove_pty(&mut self, index: u32) {
        if self.ptys.remove(&index).is_some() {
            let Ok((dir, _)) = seed::parent(self, "/dev/pts/x") else {
                return;
            };
            let name = index.to_string().into_bytes();
            if self.entry(dir, &name).is_some() {
                self.remove_entry(dir, &name, self.boot)
                    .expect("devtmpfs removes in memory");
            }
        }
    }

    fn store(&self, mount: MountId) -> &dyn FileStore {
        let mount = self.owner(mount);
        self.mounts[mount]
            .store
            .as_ref()
            .map(|store| store.0.as_ref())
            .expect("stored inodes live on stored mounts")
    }

    fn store_mut(&mut self, mount: MountId) -> &mut dyn FileStore {
        let mount = self.owner(mount);
        self.mounts[mount]
            .store
            .as_mut()
            .map(|store| store.0.as_mut())
            .expect("stored inodes live on stored mounts")
    }

    /// Whether the inode still exists: named by an entry or held.
    pub(crate) fn exists(&self, id: InodeId) -> bool {
        if let Some(overlay) = self.overlay(id.mount) {
            return Self::overlay_has(&overlay, id);
        }
        self.store(id.mount).attr(id.ino).is_ok()
    }

    /// What the locks on the file `node` are kept by: a pipe and a socket, which are of no
    /// mount, can be locked as well.
    pub(crate) fn lock_key(&self, node: Vnode) -> Option<InodeId> {
        let of = |last: u32, ino| InodeId {
            mount: MountId(u32::MAX - last),
            ino: Ino(ino),
        };
        match self.canon_node(node) {
            Vnode::Inode(id) => Some(id),
            Vnode::Anon(AnonNode::Pipe(ino)) => Some(of(0, ino)),
            Vnode::Anon(AnonNode::Socket(ino)) => Some(of(1, ino)),
            Vnode::Anon(_) | Vnode::Proc(..) => None,
        }
    }

    /// The attributes of an inode that was found. Those of a file that is not there after all,
    /// which a damaged image or a server can have come of, are of one that was deleted.
    pub(crate) fn inode_attr(&self, id: InodeId) -> Attr {
        self.attr_of(id).unwrap_or_else(|| Attr::gone(id))
    }

    /// The attributes of an inode there may not be.
    fn attr_of(&self, id: InodeId) -> Option<Attr> {
        if let Some(overlay) = self.overlay(id.mount) {
            return Some(self.overlay_attr(&overlay, id));
        }
        let stored = self.store(id.mount).attr(id.ino).ok()?;
        let kind = FileType::stored(stored.kind);
        // A server numbers its files for itself, and says how they are stored.
        let (ino, blksize) = self
            .fuse_of(id.mount)
            .and_then(|fuse| fuse.shown(id.ino))
            .map_or((id.as_u64(), 4096), |(ino, _, size)| (ino, size));
        let blksize = self.image_block(id.mount).unwrap_or(blksize);
        Some(Attr {
            kind,
            perm: stored.perm,
            uid: stored.uid,
            gid: stored.gid,
            nlink: stored.nlink,
            size: stored.size,
            blocks: 0,
            blksize,
            rdev: DevNumber::decode(stored.rdev),
            ino,
            mount: id.mount,
            atime: kernel_time(stored.atime),
            mtime: kernel_time(stored.mtime),
            ctime: kernel_time(stored.ctime),
            btime: kernel_time(stored.btime),
        })
    }

    /// The size of a block of an ext image, which its files are stored in.
    fn image_block(&self, id: MountId) -> Option<u32> {
        if !matches!(self.mount_ref(id).fs, Fs::Ext(_)) {
            return None;
        }
        u32::try_from(self.store(id).space()?.block).ok()
    }

    /// The room of the filesystem of the mount `id`, where it is on a device with an end.
    pub(crate) fn space(&self, id: MountId) -> Option<system_storage::Space> {
        self.store(id).space()
    }

    pub(crate) fn is_dir(&self, id: InodeId) -> bool {
        self.inode_attr(id).is_dir()
    }

    /// Keeps a node alive for an open file or a working directory.
    pub(crate) fn acquire(&mut self, node: Vnode) {
        match node {
            Vnode::Inode(id) => {
                if let Some(overlay) = self.overlay(id.mount) {
                    self.overlay_acquire(&overlay, id);
                } else {
                    // An image that is damaged may not have what it listed: then nothing is
                    // held, and nothing comes of giving that back.
                    let _ = self.store_mut(id.mount).retain(id.ino);
                }
                self.mounts[id.mount].held += 1;
            }
            Vnode::Anon(anon) => self.acquire_anon(anon),
            Vnode::Proc(mount, _) => self.mounts[mount].held += 1,
        }
    }

    /// Drops a reference taken with [`Vfs::acquire`].
    pub(crate) fn release(&mut self, node: Vnode) {
        match node {
            Vnode::Inode(id) => {
                if let Some(overlay) = self.overlay(id.mount) {
                    self.overlay_release(&overlay, id);
                    self.let_go(id.mount);
                    return;
                }
                let freed = self.store_mut(id.mount).release(id.ino);
                self.reap(id.mount, freed.unwrap_or_default());
                self.let_go(id.mount);
            }
            Vnode::Anon(anon) => self.release_anon(anon),
            Vnode::Proc(mount, _) => self.let_go(mount),
        }
    }

    /// A node of the mount `id` is held by one less: the last of a mount that was taken away
    /// frees what its filesystem has.
    fn let_go(&mut self, id: MountId) {
        let mount = &mut self.mounts[id];
        mount.held = mount.held.saturating_sub(1);
        if mount.held == 0 && mount.ns.is_none() {
            self.reclaim(id);
        }
    }

    /// The inode behind a stored node; `/proc` nodes refuse changes with `EACCES`.
    pub(crate) fn stored(node: Vnode) -> Result<InodeId, Errno> {
        node.inode().ok_or(Errno::EACCES)
    }

    /// The directory above `node`: `..` of a directory, and for a file, which another may be
    /// mounted on, the first one that has a name for it.
    pub(crate) fn mem_parent(&self, node: InodeId) -> InodeId {
        if let Some(overlay) = self.overlay(node.mount) {
            return Self::overlay_parent(&overlay, node);
        }
        if let Ok(ino) = self.store(node.mount).parent(node.ino) {
            let mount = node.mount;
            return InodeId { mount, ino };
        }
        let named = self.links(node).into_iter().next();
        named.map_or_else(
            || InodeId {
                mount: node.mount,
                ino: Ino::ROOT,
            },
            |(dir, _)| dir,
        )
    }

    pub(crate) fn entry(&self, dir: InodeId, name: &[u8]) -> Option<InodeId> {
        if let Some(overlay) = self.overlay(dir.mount) {
            return self.overlay_entry(&overlay, dir, name);
        }
        let ino = self.store(dir.mount).lookup(dir.ino, name).ok()?;
        Some(InodeId {
            mount: dir.mount,
            ino,
        })
    }

    /// Whether the directory `dir` has no entries.
    pub(crate) fn dir_is_empty(&self, dir: InodeId) -> bool {
        if let Some(overlay) = self.overlay(dir.mount) {
            return self.overlay_is_empty(&overlay, dir);
        }
        self.store(dir.mount)
            .read_dir(dir.ino, None, 1)
            .is_ok_and(|entries| entries.is_empty())
    }

    /// A symlink's target, or `None` for any other inode.
    pub(crate) fn symlink_target(&self, id: InodeId) -> Option<Vec<u8>> {
        if let Some(overlay) = self.overlay(id.mount) {
            return self.symlink_target(Self::overlay_real(&overlay, id)?);
        }
        self.store(id.mount).readlink(id.ino).ok()
    }

    /// Every entry naming `id`, as `(directory, name)`.
    pub(crate) fn links(&self, id: InodeId) -> Vec<(InodeId, Vec<u8>)> {
        if let Some(overlay) = self.overlay(id.mount) {
            return Self::overlay_links(&overlay, id);
        }
        self.store(id.mount)
            .links(id.ino)
            .unwrap_or_default()
            .into_iter()
            .map(|(dir, name)| {
                (
                    InodeId {
                        mount: id.mount,
                        ino: dir,
                    },
                    name,
                )
            })
            .collect()
    }

    /// Returns whether `ancestor` is `dir` or one of its parents within one filesystem. Where
    /// the parents go in a circle everything is: who asks is about to move one into the other.
    pub(crate) fn is_ancestor(&self, ancestor: InodeId, mut dir: InodeId) -> bool {
        let mut climb = Climb::from(dir);
        loop {
            if dir == ancestor {
                return true;
            }
            let parent = self.mem_parent(dir);
            if parent == dir {
                return false;
            }
            if !climb.goes(parent) {
                return true;
            }
            dir = parent;
        }
    }

    /// The group and the mode of what `cred` makes in `parent`, as Linux `inode_init_owner` has
    /// them. In a set-group-ID directory it is of the directory's group, and a directory there
    /// is set-group-ID itself; a file its group can execute is that only when whoever makes
    /// it is in the group.
    fn group_of_new(&self, parent: InodeId, dir: bool, perm: u32, cred: &Cred) -> (u32, u32) {
        let above = self.inode_attr(parent);
        if above.perm & mode::S_ISGID == 0 {
            return (cred.gid, perm);
        }
        let perm = if dir {
            perm | mode::S_ISGID
        } else if perm & mode::S_ISGID != 0
            && !cred.in_group(above.gid)
            && !cred.can_over(above.uid, above.gid, cap::FSETID)
        {
            perm & !mode::S_ISGID
        } else {
            perm
        };
        (above.gid, perm)
    }

    /// Adds a new inode under `parent` and returns it.
    ///
    /// # Errors
    /// The errno the store failed with.
    pub(crate) fn create(
        &mut self,
        parent: InodeId,
        name: Vec<u8>,
        kind: Kind,
        perm: u32,
        cred: &Cred,
        now: Timespec,
    ) -> Result<InodeId, Errno> {
        // A file there is a program or a map, which `bpf` puts there.
        if self.mount_entry(parent.mount).fs == Fs::Bpf
            && (!matches!(kind, Kind::Dir | Kind::Symlink(_)) || name.contains(&b'.'))
        {
            return Err(Errno::EPERM);
        }
        self.create_any(parent, name, kind, perm, cred, now)
    }

    /// The file a program or a map has in a `bpf` filesystem.
    pub(crate) fn create_pinned(
        &mut self,
        parent: InodeId,
        name: Vec<u8>,
        perm: u32,
        cred: &Cred,
        now: Timespec,
    ) -> Result<InodeId, Errno> {
        if name.contains(&b'.') {
            return Err(Errno::EPERM);
        }
        self.create_any(parent, name, Kind::File, perm, cred, now)
    }

    fn create_any(
        &mut self,
        parent: InodeId,
        name: Vec<u8>,
        kind: Kind,
        perm: u32,
        cred: &Cred,
        now: Timespec,
    ) -> Result<InodeId, Errno> {
        if let Some(overlay) = self.overlay(parent.mount) {
            return self.overlay_create(&overlay, (parent, name), (kind, perm), cred, now);
        }
        self.fuse.settled()?;
        let isdir = if kind == Kind::Dir {
            inotify::IN_ISDIR
        } else {
            0
        };
        let (gid, perm) = self.group_of_new(parent, kind == Kind::Dir, perm, cred);
        let node = NewInode {
            kind: kind.node(),
            perm,
            uid: cred.uid,
            gid,
        };
        let ino = self
            .store_mut(parent.mount)
            .create(parent.ino, &name, node, stored_time(now))
            .map_err(store_errno)?;
        // A call that waited for the server since has told of it.
        if self.fuse_of(parent.mount).is_none() || !self.fuse.is_again() {
            self.notify_name(parent, &name, inotify::IN_CREATE | isdir, 0);
        }
        Ok(InodeId {
            mount: parent.mount,
            ino,
        })
    }

    /// Has the server of `dir` make the file `name` and open it with `flags`. `None` where that
    /// is done in two steps.
    ///
    /// # Errors
    /// What the server answered, or `EAGAIN` while it did not.
    pub(crate) fn create_served(
        &mut self,
        dir: InodeId,
        name: &[u8],
        flags: u32,
        perm: u32,
    ) -> Result<Option<(InodeId, Rc<fuse::Handle>)>, Errno> {
        let Some(fuse) = self.fuse_of(dir.mount) else {
            return Ok(None);
        };
        let made = fuse.create_open(dir.ino, name, flags, perm)?;
        if made.is_some() && !self.fuse.is_again() {
            self.notify_name(dir, name, inotify::IN_CREATE, 0);
        }
        Ok(made.map(|(ino, handle)| {
            let mount = dir.mount;
            (InodeId { mount, ino }, handle)
        }))
    }

    /// Makes an unnamed regular file on `dir`'s filesystem for `O_TMPFILE`, held once; the caller
    /// drops that hold with [`Vfs::release`].
    ///
    /// # Errors
    /// The errno the store failed with.
    pub(crate) fn tmpfile(
        &mut self,
        dir: InodeId,
        perm: u32,
        cred: &Cred,
        linkable: bool,
        now: Timespec,
    ) -> Result<InodeId, Errno> {
        if let Some(overlay) = self.overlay(dir.mount) {
            return self.overlay_tmpfile(&overlay, dir, perm, cred, linkable, now);
        }
        self.fuse.settled()?;
        let (gid, perm) = self.group_of_new(dir, false, perm, cred);
        let node = NewInode {
            kind: NodeKind::Regular,
            perm,
            uid: cred.uid,
            gid,
        };
        let ino = self
            .store_mut(dir.mount)
            .tmpfile(dir.ino, node, linkable, stored_time(now))
            .map_err(store_errno)?;
        // The store made it held once, as `acquire` would have.
        self.mounts[dir.mount].held += 1;
        Ok(InodeId {
            mount: dir.mount,
            ino,
        })
    }

    /// Adds a hard link to an existing non-directory inode.
    ///
    /// # Errors
    /// The errno the store failed with.
    pub(crate) fn link(
        &mut self,
        parent: InodeId,
        name: Vec<u8>,
        target: InodeId,
        now: Timespec,
    ) -> Result<(), Errno> {
        if let Some(overlay) = self.overlay(parent.mount) {
            return self.overlay_link(&overlay, parent, name, target, now);
        }
        self.fuse.settled()?;
        self.store_mut(parent.mount)
            .link(parent.ino, &name, target.ino, stored_time(now))
            .map_err(store_errno)?;
        self.notify_inode(
            Vnode::Inode(target),
            inotify::IN_ATTRIB | self.isdir(target),
        );
        self.notify_name(parent, &name, inotify::IN_CREATE, 0);
        Ok(())
    }

    /// Notes the entry an inode that is still held just lost as its last.
    fn remember_last_link(&mut self, id: InodeId, entry: (InodeId, &[u8])) {
        // One with more names has one still, and there may be many of them to list.
        if !self.exists(id) || self.inode_attr(id).nlink > 1 {
            return;
        }
        if self.links(id).is_empty() {
            let (id, dir) = (self.canon(id), self.canon(entry.0));
            self.last_link.insert(id, (dir, entry.1.to_vec()));
        }
    }

    /// Removes the entry `name` from `parent`, dropping the link it held.
    ///
    /// # Errors
    /// The errno the store failed with.
    pub(crate) fn remove_entry(
        &mut self,
        parent: InodeId,
        name: &[u8],
        now: Timespec,
    ) -> Result<(), Errno> {
        if let Some(overlay) = self.overlay(parent.mount) {
            return self.overlay_remove(&overlay, parent, name, now);
        }
        let id = self.entry(parent, name).ok_or(Errno::ENOENT)?;
        self.fuse.settled()?;
        let isdir = self.isdir(id);
        let store = self.store_mut(parent.mount);
        let freed = if isdir == 0 {
            store.unlink(parent.ino, name, stored_time(now))
        } else {
            store.rmdir(parent.ino, name, stored_time(now))
        }
        .map_err(store_errno)?;
        self.remember_last_link(id, (parent, name));
        if isdir != 0 {
            self.gone_dirs.insert(self.canon(id));
        }
        if isdir == 0 {
            self.notify_inode(Vnode::Inode(id), inotify::IN_ATTRIB);
        }
        self.reap(parent.mount, freed);
        self.notify_name(parent, name, inotify::IN_DELETE | isdir, 0);
        Ok(())
    }

    /// Moves `old_name` in `old_parent` to `new_name` in `new_parent`, replacing any target the
    /// caller already checked.
    ///
    /// # Errors
    /// The errno the store failed with.
    pub(crate) fn rename(
        &mut self,
        old_parent: InodeId,
        old_name: &[u8],
        new_parent: InodeId,
        new_name: Vec<u8>,
        now: Timespec,
    ) -> Result<(), Errno> {
        if let Some(overlay) = self.overlay(old_parent.mount) {
            let (old, new) = ((old_parent, old_name), (new_parent, &new_name[..]));
            return self.overlay_rename(&overlay, old, new, now);
        }
        let id = self.entry(old_parent, old_name).ok_or(Errno::ENOENT)?;
        let target = self
            .entry(new_parent, &new_name)
            .map(|target| (target, self.isdir(target)));
        self.fuse.settled()?;
        let freed = self
            .store_mut(old_parent.mount)
            .rename(
                old_parent.ino,
                old_name,
                new_parent.ino,
                &new_name,
                RenameMode::Replace,
                stored_time(now),
            )
            .map_err(store_errno)?;
        if let Some((target, isdir)) = target {
            self.remember_last_link(target, (new_parent, &new_name));
            if isdir != 0 {
                self.gone_dirs.insert(self.canon(target));
            }
        }
        self.notify_move(id, (old_parent, old_name), (new_parent, &new_name));
        if let Some((target, isdir)) = target {
            self.notify_inode(Vnode::Inode(target), inotify::IN_ATTRIB | isdir);
        }
        self.notify_inode(Vnode::Inode(id), inotify::IN_MOVE_SELF);
        self.reap(old_parent.mount, freed);
        Ok(())
    }

    /// Swaps two existing entries the caller already checked.
    ///
    /// # Errors
    /// The errno the store failed with.
    pub(crate) fn exchange(
        &mut self,
        old_parent: InodeId,
        old_name: &[u8],
        new_parent: InodeId,
        new_name: &[u8],
        now: Timespec,
    ) -> Result<(), Errno> {
        if let Some(overlay) = self.overlay(old_parent.mount) {
            let (old, new) = ((old_parent, old_name), (new_parent, new_name));
            return self.overlay_exchange(&overlay, old, new, now);
        }
        let old = self.entry(old_parent, old_name).ok_or(Errno::ENOENT)?;
        let new = self.entry(new_parent, new_name).ok_or(Errno::ENOENT)?;
        self.fuse.settled()?;
        self.store_mut(old_parent.mount)
            .rename(
                old_parent.ino,
                old_name,
                new_parent.ino,
                new_name,
                RenameMode::Exchange,
                stored_time(now),
            )
            .map_err(store_errno)?;
        self.notify_move(old, (old_parent, old_name), (new_parent, new_name));
        self.notify_inode(Vnode::Inode(old), inotify::IN_MOVE_SELF);
        self.notify_move(new, (new_parent, new_name), (old_parent, old_name));
        self.notify_inode(Vnode::Inode(new), inotify::IN_MOVE_SELF);
        Ok(())
    }

    /// Whether `id` is watched, or has a mark of a fanotify group.
    fn is_watched(&self, mount: MountId, ino: Ino) -> bool {
        self.watches.is_marked(Vnode::Inode(InodeId { mount, ino }))
    }

    /// Reads file bytes at `off`; zero at or past the end.
    ///
    /// # Errors
    /// `EIO` when the device fails.
    pub(crate) fn read(&mut self, id: InodeId, off: u64, buf: &mut [u8]) -> Result<usize, Errno> {
        if let Some(overlay) = self.overlay(id.mount) {
            let real = Self::overlay_real(&overlay, id).ok_or(Errno::ESTALE)?;
            return self.read(real, off, buf);
        }
        self.store_mut(id.mount)
            .read(id.ino, off, buf)
            .map_err(store_errno)
    }

    /// Writes all of `data` at `off`, growing the file, and stamps `mtime` and `ctime`.
    ///
    /// # Errors
    /// `ENOSPC` when memory or the device is full, `EIO` when the device fails.
    pub(crate) fn write(
        &mut self,
        id: InodeId,
        off: u64,
        data: &[u8],
        now: Timespec,
    ) -> Result<(), Errno> {
        self.fuse.settled()?;
        self.require_writable_mount(Vnode::Inode(id))?;
        if let Some(seals) = self.seals.get(&self.canon(id)).copied() {
            let grows = off.saturating_add(data.len() as u64) > self.inode_attr(id).size;
            if seals & (crate::abi::fcntl::F_SEAL_WRITE | crate::abi::fcntl::F_SEAL_FUTURE_WRITE)
                != 0
                || (grows && seals & crate::abi::fcntl::F_SEAL_GROW != 0)
            {
                return Err(Errno::EPERM);
            }
        }
        if let Some(overlay) = self.overlay(id.mount) {
            let real = self.raise(&overlay, id.ino, now)?;
            return self.write(real, off, data, now);
        }
        self.store_mut(id.mount)
            .write(id.ino, off, data, stored_time(now))
            .map_err(store_errno)
    }

    /// How many of `len` bytes at `off` there is room to write.
    ///
    /// # Errors
    /// `ENOSPC` when there is none for the first.
    pub(crate) fn room(&self, id: InodeId, off: u64, len: usize) -> Result<usize, Errno> {
        if let Some(overlay) = self.overlay(id.mount) {
            let real = Self::overlay_real(&overlay, id).ok_or(Errno::ESTALE)?;
            return self.room(real, off, len);
        }
        match self.store(id.mount).room(id.ino, off, len) {
            Ok(0) if len > 0 => Err(Errno::ENOSPC),
            room => room.map_err(store_errno),
        }
    }

    /// A file was opened for writing.
    pub(crate) fn write_began(&mut self, id: InodeId) {
        *self.writers.entry(self.canon(id)).or_default() += 1;
    }

    /// What `write_began` noted is closed.
    pub(crate) fn write_ended(&mut self, node: Vnode) {
        let Some(id) = self.canon_node(node).inode() else {
            return;
        };
        if let Some(count) = self.writers.get_mut(&id) {
            *count -= 1;
            if *count == 0 {
                self.writers.remove(&id);
            }
        }
    }

    /// Whether a file is open for writing.
    pub(crate) fn is_written(&self, id: InodeId) -> bool {
        self.writers.contains_key(&self.canon(id))
    }

    /// Writes what a program stored to its mapping of a file, which neither grows by it nor is
    /// kept from it by a seal that came after the mapping.
    ///
    /// # Errors
    /// `ENOSPC` when memory or the device is full, `EIO` when the device fails.
    pub(crate) fn write_back(
        &mut self,
        id: InodeId,
        off: u64,
        data: &[u8],
        now: Timespec,
    ) -> Result<usize, Errno> {
        let left = self.inode_attr(id).size.saturating_sub(off);
        let length = usize::try_from(left).unwrap_or(usize::MAX).min(data.len());
        if length > 0 {
            self.store_mut(id.mount)
                .write(id.ino, off, &data[..length], stored_time(now))
                .map_err(store_errno)?;
        }
        Ok(length)
    }

    /// The 512-byte blocks that are stored of a file or a symlink; nothing else has any.
    fn blocks(&self, id: InodeId, attr: &Attr) -> u64 {
        if let Some(overlay) = self.overlay(id.mount) {
            return Self::overlay_real(&overlay, id).map_or(0, |real| self.blocks(real, attr));
        }
        match attr.kind {
            FileType::Regular => self.store(id.mount).stored(id.ino).unwrap_or(0) / 512,
            _ if self.image_block(id.mount).is_some() => {
                self.store(id.mount).stored(id.ino).unwrap_or(0) / 512
            }
            FileType::Symlink if attr.size >= INLINE_SYMLINK => attr.size.div_ceil(4096) * 8,
            _ => 0,
        }
    }

    /// Where the data, or the hole, of a file at or after `off` starts.
    ///
    /// # Errors
    /// `ENXIO` when `off` is not inside the file, or no data follows it.
    pub(crate) fn seek(&self, id: InodeId, off: u64, what: Seek) -> Result<u64, Errno> {
        if let Some(overlay) = self.overlay(id.mount) {
            let real = Self::overlay_real(&overlay, id).ok_or(Errno::ESTALE)?;
            return self.seek(real, off, what);
        }
        self.store(id.mount)
            .seek(id.ino, off, what)
            .map_err(store_errno)?
            .ok_or(Errno::ENXIO)
    }

    /// Makes a hole of `len` bytes at `off`, and stamps `mtime` and `ctime`.
    ///
    /// # Errors
    /// `EPERM` for a sealed file, `EIO` when the device fails.
    pub(crate) fn punch(
        &mut self,
        id: InodeId,
        off: u64,
        len: u64,
        now: Timespec,
    ) -> Result<(), Errno> {
        use crate::abi::fcntl::{F_SEAL_FUTURE_WRITE, F_SEAL_WRITE};
        self.fuse.settled()?;
        self.require_writable_mount(Vnode::Inode(id))?;
        let seals = self.seals.get(&self.canon(id)).copied().unwrap_or(0);
        if seals & (F_SEAL_WRITE | F_SEAL_FUTURE_WRITE) != 0 {
            return Err(Errno::EPERM);
        }
        if let Some(overlay) = self.overlay(id.mount) {
            let real = self.raise(&overlay, id.ino, now)?;
            return self.punch(real, off, len, now);
        }
        self.store_mut(id.mount)
            .punch(id.ino, off, len, stored_time(now))
            .map_err(store_errno)
    }

    /// Takes the room of `len` bytes at `off`, for a file that is to grow up to them or, with
    /// `keep_size`, stays as long as it is.
    ///
    /// # Errors
    /// `EPERM` for a file sealed against growing, `ENOSPC` when there is no room.
    pub(crate) fn reserve(
        &mut self,
        id: InodeId,
        off: u64,
        len: u64,
        keep_size: bool,
        now: Timespec,
    ) -> Result<(), Errno> {
        self.fuse.settled()?;
        self.require_writable_mount(Vnode::Inode(id))?;
        let seals = self.seals.get(&self.canon(id)).copied().unwrap_or(0);
        let grows = !keep_size && off.saturating_add(len) > self.inode_attr(id).size;
        if grows && seals & crate::abi::fcntl::F_SEAL_GROW != 0 {
            return Err(Errno::EPERM);
        }
        if let Some(overlay) = self.overlay(id.mount) {
            let real = self.raise(&overlay, id.ino, now)?;
            return self.reserve(real, off, len, keep_size, now);
        }
        self.store_mut(id.mount)
            .reserve(id.ino, off, len)
            .map_err(store_errno)
    }

    /// Cuts or zero-extends a file to `len` bytes and stamps `mtime` and `ctime`.
    ///
    /// # Errors
    /// `ENOSPC` when memory cannot hold the bytes.
    pub(crate) fn truncate(&mut self, id: InodeId, len: u64, now: Timespec) -> Result<(), Errno> {
        self.fuse.settled()?;
        self.require_writable_mount(Vnode::Inode(id))?;
        if let Some(seals) = self.seals.get(&self.canon(id)).copied() {
            let size = self.inode_attr(id).size;
            if (len < size && seals & crate::abi::fcntl::F_SEAL_SHRINK != 0)
                || (len > size && seals & crate::abi::fcntl::F_SEAL_GROW != 0)
            {
                return Err(Errno::EPERM);
            }
        }
        if let Some(overlay) = self.overlay(id.mount) {
            let real = self.raise(&overlay, id.ino, now)?;
            return self.truncate(real, len, now);
        }
        self.store_mut(id.mount)
            .truncate(id.ino, len, stored_time(now))
            .map_err(store_errno)
    }

    /// The [`flag`]s of `id`.
    pub(crate) fn flags(&self, id: InodeId) -> u32 {
        if let Some(overlay) = self.overlay(id.mount) {
            return Self::overlay_real(&overlay, id).map_or(0, |real| self.flags(real));
        }
        // An ext image keeps them itself, those it was made with too.
        if let Some(flags) = self.store(id.mount).flags(id.ino) {
            return flags;
        }
        // This is on the way of every change, and mostly nothing has any.
        if self.flags.is_empty() {
            return 0;
        }
        self.flags.get(&self.canon(id)).copied().unwrap_or(0)
    }

    /// Sets the [`flag`]s of `id`, which is in the upper layer where it is of an overlay.
    ///
    /// # Errors
    /// `EOPNOTSUPP` for a flag its filesystem has not, or cannot change.
    pub(crate) fn set_flags(
        &mut self,
        id: InodeId,
        flags: u32,
        now: Timespec,
    ) -> Result<(), Errno> {
        if let Some(overlay) = self.overlay(id.mount) {
            return match Self::overlay_real(&overlay, id) {
                Some(real) => self.set_flags(real, flags, now),
                None => Ok(()),
            };
        }
        let store = self.store_mut(id.mount);
        if store.flags(id.ino).is_some() {
            let set = store.set_flags(id.ino, flags, stored_time(now));
            return set.map_err(store_errno);
        }
        if flags & !flag::COMMON != 0 {
            return Err(Errno::EOPNOTSUPP);
        }
        let id = self.canon(id);
        if flags == 0 {
            self.flags.remove(&id);
        } else {
            self.flags.insert(id, flags);
        }
        Ok(())
    }

    /// Refuses a change of `node` that one of the flags `against` forbids, root's too.
    pub(crate) fn require_unflagged(&self, node: Vnode, against: u32) -> Result<(), Errno> {
        match node {
            Vnode::Inode(id) if self.flags(id) & against != 0 => Err(Errno::EPERM),
            _ => Ok(()),
        }
    }

    /// Changes the attributes `set` names and stamps `ctime`. A file of an overlay was copied
    /// up before ([`Vfs::copy_up`]), which may fail.
    ///
    /// # Errors
    /// What the store failed with: an image may be damaged.
    pub(crate) fn set_attr(
        &mut self,
        id: InodeId,
        set: SetAttr,
        now: Timespec,
    ) -> Result<(), Errno> {
        if let Some(overlay) = self.overlay(id.mount) {
            let real = self.raise(&overlay, id.ino, now)?;
            return self.set_attr(real, set, now);
        }
        // The call is told so by [`fuse::Hub::leave`].
        if self.fuse.settled().is_err() {
            return Ok(());
        }
        let set = (self.store_mut(id.mount)).set_attr(id.ino, set, stored_time(now));
        if let Err(system_storage::Error::Server(errno)) = set {
            let errno = Errno::from_raw(errno).unwrap_or(Errno::EIO);
            self.fuse.fail(errno);
            return Ok(());
        }
        set.map_err(store_errno)
    }

    /// Bytes stored in regular files and symlinks of one mount.
    pub(crate) fn used_bytes(&self, mount: MountId) -> u64 {
        self.store(mount).usage().bytes
    }

    /// The attribute that says which capabilities the file gives to who runs it.
    pub(crate) fn file_caps(&self, id: InodeId) -> Option<Vec<u8>> {
        // Most files have no attributes at all, and this is asked with every write.
        let name = crate::task::caps::FileCaps::NAME;
        if let Some(own) = self.xattrs.get(&id) {
            return own.get(name).cloned();
        }
        self.xattrs_of(id).remove(name)
    }

    /// The extended attributes of the file `id`.
    pub(crate) fn xattrs_of(&self, id: InodeId) -> BTreeMap<Vec<u8>, Vec<u8>> {
        if let Some(overlay) = self.overlay(id.mount) {
            return self.overlay_xattrs(&overlay, id);
        }
        if let Some(all) = self.xattrs.get(&self.canon(id)) {
            return all.clone();
        }
        let image = self.store(id.mount).xattrs(id.ino);
        image.unwrap_or_default()
    }

    /// Gives the file `id` the extended attribute `name`, in place of one of that name.
    ///
    /// # Errors
    /// `ENOSPC` when there is no room for it.
    pub(super) fn keep_xattr(
        &mut self,
        id: InodeId,
        name: &[u8],
        value: &[u8],
    ) -> Result<(), Errno> {
        if self.store(id.mount).keeps_xattrs() {
            let mut all = self.xattrs_of(id);
            all.insert(name.to_vec(), value.to_vec());
            let set = self.store_mut(id.mount).set_xattrs(id.ino, &all);
            return set.map_err(store_errno);
        }
        let held = self.xattrs.get(&id).and_then(|all| all.get(name));
        let old = held.map_or(0, |value| xattr_bytes(name, value));
        let new = xattr_bytes(name, value);
        self.store_mut(id.mount)
            .note_xattrs(old, new)
            .map_err(store_errno)?;
        let all = self.xattrs.entry(id).or_default();
        all.insert(name.to_vec(), value.to_vec());
        Ok(())
    }

    /// Takes the extended attribute `name` from the file `id`; returns whether it had it.
    pub(super) fn drop_xattr(&mut self, id: InodeId, name: &[u8]) -> bool {
        if self.store(id.mount).keeps_xattrs() {
            let mut all = self.xattrs_of(id);
            let had = all.remove(name).is_some();
            return had && self.store_mut(id.mount).set_xattrs(id.ino, &all).is_ok();
        }
        let Some(all) = self.xattrs.get_mut(&id) else {
            return false;
        };
        let Some(value) = all.remove(name) else {
            return false;
        };
        if all.is_empty() {
            self.xattrs.remove(&id);
        }
        self.free_xattrs(id, xattr_bytes(name, &value));
        true
    }

    fn free_xattrs(&mut self, id: InodeId, bytes: u64) {
        // There is always room for less.
        let _ = self.store_mut(id.mount).note_xattrs(bytes, 0);
    }

    /// The file `id` is gone, and its extended attributes with it.
    fn forget_xattrs(&mut self, id: InodeId) {
        // A file of an overlay never has any here: they are its layers'.
        let Some(all) = self.xattrs.remove(&id) else {
            return;
        };
        let bytes = all.iter().map(|(name, value)| xattr_bytes(name, value));
        self.free_xattrs(id, bytes.sum());
    }

    /// What the filesystem of `mount` holds at most, for one in memory.
    pub(crate) fn limits(&self, mount: MountId) -> Option<Limits> {
        self.store(mount).limits()
    }

    /// Sets what the filesystem of `mount` holds at most.
    ///
    /// # Errors
    /// `EINVAL` when it holds more, or had no limit.
    pub(crate) fn set_limits(&mut self, mount: MountId, limits: Limits) -> Result<(), Errno> {
        self.store_mut(mount)
            .set_limits(limits)
            .map_err(store_errno)
    }

    /// Inodes of one mount.
    pub(crate) fn inode_count(&self, mount: MountId) -> u64 {
        self.store(mount).usage().inodes
    }

    /// Makes every change to the filesystems the host stores durable, and those to the images
    /// in files first.
    ///
    /// # Errors
    /// `EIO` when the device fails.
    pub(crate) fn commit(&mut self) -> Result<(), Errno> {
        let written = self.write_images();
        self.persistent().commit().map_err(store_errno)?;
        written
    }

    /// Whether the filesystems the host stores hold changes not yet durable, or an image some
    /// its file does not have.
    pub(crate) fn uncommitted(&self) -> bool {
        self.store(Self::ROOT_MOUNT).dirty() || self.has_dirty_image()
    }

    /// Commits, then runs one bounded step of the store's upkeep; `true` when more remains.
    ///
    /// # Errors
    /// `EIO` when the device fails.
    pub(crate) fn maintain(&mut self) -> Result<bool, Errno> {
        self.write_images()?;
        Ok(self.persistent().maintain().map_err(store_errno)?.more)
    }

    fn persistent(&mut self) -> &mut dyn FileStore {
        self.store_mut(Self::ROOT_MOUNT)
    }
}

/// The bytes an extended attribute is counted as: itself and its place among the others, about
/// what Linux `simple_xattr_space` has.
fn xattr_bytes(name: &[u8], value: &[u8]) -> u64 {
    const PLACE: usize = 64;
    (PLACE + name.len() + value.len()) as u64
}

/// Watches a walk toward the root for going in a circle. No walk of a filesystem should, but
/// the directories of an overlay are moved beneath it, and those of an image are where the image
/// says. How deep a file is has no limit, so that a count of steps would not do: one step is
/// remembered, a later one each time the walk has got twice as far, and who comes by it again
/// goes round (Brent's algorithm).
#[derive(Debug)]
pub(crate) struct Climb<T> {
    passed: T,
    steps: u64,
    until: u64,
}

impl<T: Copy + PartialEq> Climb<T> {
    /// A walk that starts at `at`.
    pub(crate) fn from(at: T) -> Self {
        Self {
            passed: at,
            steps: 0,
            until: 1,
        }
    }

    /// Notes the step to `next`: whether the walk is to go on from there.
    pub(crate) fn goes(&mut self, next: T) -> bool {
        if next == self.passed {
            return false;
        }
        self.steps += 1;
        if self.steps == self.until {
            (self.passed, self.steps, self.until) = (next, 0, self.until * 2);
        }
        true
    }
}

/// Read-only view for resolving paths as one process: the namespace plus the process table
/// that `/proc` shows.
#[derive(Clone)]
pub(crate) struct Walker<'a> {
    pub(crate) vfs: &'a Vfs,
    pub(crate) tasks: &'a Tasks,
    pub(crate) pid: Pid,
    pub(crate) task: TaskId,
    pub(crate) cred: Cred,
    /// Where `/` is for the process: `..` does not go above it.
    pub(crate) root: Vnode,
    pub(crate) scope: Scope,
}

impl Walker<'_> {
    pub(crate) fn attr(&self, node: Vnode) -> Attr {
        match node {
            Vnode::Inode(id) => self.vfs.inode_attr(id),
            Vnode::Proc(mount, node) => self.proc_attr(mount, node),
            Vnode::Anon(node) => self.vfs.anon_attr(node),
        }
    }

    /// [`Self::attr`] with the blocks that `stat` shows.
    pub(crate) fn attr_with_blocks(&self, node: Vnode) -> Attr {
        let mut attr = self.attr(node);
        if let Vnode::Inode(id) = node {
            attr.blocks = self.vfs.blocks(id, &attr);
        }
        attr
    }

    pub(crate) fn permits(&self, node: Vnode, want: u32) -> bool {
        if want & MAY_WRITE != 0
            && let Vnode::Proc(_, proc) = node
            && proc.is_setting()
        {
            // The limits of a user namespace are for who rules over it.
            return match proc.changes() {
                None => false,
                Some(Change::UserLimit(_)) => self.cred.can_here(cap::SYS_RESOURCE),
                Some(_) => self.owns_setting(proc),
            };
        }
        if let Vnode::Inode(id) = node
            && let Some(fuse) = self.vfs.fuse_of(id.mount)
        {
            return self.fuse_permits(fuse, id, want);
        }
        self.attr(node).permits(&self.cred, want)
    }

    /// Whether the server's options let the caller do `want`, where the server itself is not
    /// asked yet. Without the kernel's checks it says so with the operation.
    fn fuse_permits(&self, fuse: &fuse::Fuse, id: InodeId, want: u32) -> bool {
        if !fuse.admits(&self.cred) {
            return false;
        }
        let runs = want & MAY_EXEC != 0 && !self.attr(Vnode::Inode(id)).is_dir();
        if !fuse.heeds_modes() && !runs {
            return true;
        }
        match fuse.refresh(id.ino, false) {
            Ok(()) => {}
            Err(Errno::EAGAIN) if self.vfs.fuse.is_waiting() => return false,
            Err(errno) => {
                self.vfs.fuse.fail(errno);
                return false;
            }
        }
        let attr = self.attr(Vnode::Inode(id));
        if fuse.heeds_modes() {
            attr.permits(&self.cred, want)
        } else {
            attr.perm & 0o111 != 0
        }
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
        let removed = match dir {
            // How many links a server says a directory has is its own affair.
            Vnode::Inode(id) if let Some(fuse) = self.vfs.fuse_of(id.mount) => {
                fuse.is_removed(id.ino)
            }
            _ => self.attr(dir).nlink == 0,
        };
        if removed {
            return Err(Errno::ENOENT);
        }
        self.vfs.require_writable_mount(dir)?;
        self.vfs.require_unflagged(dir, flag::IMMUTABLE)?;
        self.require(dir, MAY_WRITE | MAY_EXEC)
    }

    /// Enforces the sticky-directory rule: only the owner of the entry or the directory may remove it.
    pub(crate) fn require_may_delete(&self, dir: Vnode, victim: Vnode) -> Result<(), Errno> {
        self.require_dir_writable(dir)?;
        self.vfs.require_unflagged(dir, flag::APPEND)?;
        self.vfs
            .require_unflagged(victim, flag::IMMUTABLE | flag::APPEND)?;
        // A server that does not have the kernel heed the modes heeds them itself.
        let server = dir.inode().and_then(|id| self.vfs.fuse_of(id.mount));
        if server.is_some_and(|fuse| !fuse.heeds_modes()) {
            return Ok(());
        }
        let dir = self.attr(dir);
        if dir.perm & mode::S_ISVTX != 0
            && !self.cred.owns(dir.uid)
            && !self.cred.owns(self.attr(victim).uid)
        {
            return Err(Errno::EPERM);
        }
        Ok(())
    }

    /// The entry `name` in `dir` as stored, without crossing a mount on it.
    pub(crate) fn entry(&self, dir: Vnode, name: &[u8]) -> Option<Vnode> {
        match dir {
            Vnode::Inode(id) => self.vfs.entry(id, name).map(Vnode::Inode),
            Vnode::Proc(mount, node) => {
                let found = self.proc_entry(mount, node, name)?;
                Some(Vnode::Proc(mount, found))
            }
            Vnode::Anon(_) => None,
        }
    }

    /// Whether `node` is at or below the root of this walk.
    pub(crate) fn is_inside(&self, node: Vnode) -> bool {
        let mut at = node;
        let mut climb = Climb::from(node);
        loop {
            if at == self.root {
                return true;
            }
            if at == self.vfs.root() {
                return false;
            }
            let up = match self.vfs.covers(at) {
                Some(mountpoint) => mountpoint,
                None if self.vfs.is_top(at) => return false,
                None => self.node_above(at),
            };
            if up == at || !climb.goes(up) {
                return false;
            }
            at = up;
        }
    }

    /// Those of `nodes` that are at or below the root of this walk. What they have above them in
    /// common is gone through only once.
    pub(crate) fn all_inside(&self, nodes: impl Iterator<Item = Vnode>) -> BTreeSet<Vnode> {
        let mut known = BTreeMap::from([(self.vfs.root(), false), (self.root, true)]);
        let mut inside = BTreeSet::new();
        for node in nodes {
            let mut way = Vec::new();
            let mut at = node;
            let found = loop {
                if let Some(known) = known.get(&at) {
                    break *known;
                }
                known.insert(at, false);
                way.push(at);
                at = match self.vfs.covers(at) {
                    Some(mountpoint) => mountpoint,
                    None if self.vfs.is_top(at) => break false,
                    None => self.node_above(at),
                };
            };
            known.extend(way.into_iter().map(|at| (at, found)));
            if found {
                inside.insert(node);
            }
        }
        inside
    }

    /// The directory above `node` in its mount.
    fn node_above(&self, node: Vnode) -> Vnode {
        match node {
            Vnode::Inode(id) => Vnode::Inode(self.vfs.mem_parent(id)),
            Vnode::Proc(mount, proc) => Vnode::Proc(mount, self.proc_parent(proc)),
            Vnode::Anon(_) => node,
        }
    }

    /// The parent directory, crossing up out of a mount root; the process's root is its own.
    pub(crate) fn parent_of(&self, dir: Vnode) -> Vnode {
        let mut dir = dir;
        // As many mounts as there are may be on each other.
        while dir != self.root {
            match self.vfs.covers(dir) {
                Some(mountpoint) => dir = mountpoint,
                None if self.vfs.is_top(dir) => break,
                None => return self.node_above(dir),
            }
        }
        dir
    }

    pub(crate) fn link(&self, node: Vnode) -> Option<Result<Link, Errno>> {
        match node {
            Vnode::Inode(id) => self
                .vfs
                .symlink_target(id)
                .map(|target| Ok(Link::Path(target))),
            Vnode::Proc(mount, node) => self.proc_link(mount, node),
            Vnode::Anon(_) => None,
        }
    }

    /// Resolves every component but the last, following symlinks on the way.
    pub(crate) fn walk(&self, base: Vnode, path: &[u8], hops: &mut u32) -> Result<Parent, Errno> {
        let mut dir = if path.first() == Some(&b'/') {
            self.root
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
        self.vfs.fuse.settled()?;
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
        self.vfs.require_followed(dir)?;
        // A process another user's `hidepid` closes, or one that closes itself.
        if let Vnode::Proc(mount, node) = dir
            && let Some(pid) = node.process()
            && self.is_hidden(mount, pid, 1)
        {
            return Err(Errno::EPERM);
        }
        self.require(dir, MAY_EXEC)
    }

    /// `ELOOP` where the mount a symbolic link is on has links not followed, or none is to be.
    pub(crate) fn may_follow(&self, link: Vnode) -> Result<(), Errno> {
        let mount = self.vfs.mount_entry(self.vfs.mount_of(link));
        if mount.flags & statfs::ST_NOSYMFOLLOW == 0 && !self.scope.no_links {
            Ok(())
        } else {
            Err(Errno::ELOOP)
        }
    }

    /// The directory above `dir`, if the way may go there.
    fn up(&self, dir: Vnode) -> Result<Vnode, Errno> {
        if self.scope.beneath == Some(dir) {
            return Err(Errno::EXDEV);
        }
        self.on_mount_of(dir, self.parent_of(dir))
    }

    /// What is mounted on `node`, or that, if the way may go there.
    fn onto(&self, node: Vnode) -> Result<Vnode, Errno> {
        self.on_mount_of(node, self.vfs.cross(node))
    }

    fn on_mount_of(&self, from: Vnode, to: Vnode) -> Result<Vnode, Errno> {
        if self.scope.no_xdev && self.vfs.mount_of(from) != self.vfs.mount_of(to) {
            return Err(Errno::EXDEV);
        }
        Ok(to)
    }

    /// Whether the way may go where `link`, found in `dir`, leads.
    pub(crate) fn may_go(&self, dir: Vnode, link: &Link) -> Result<(), Errno> {
        match link {
            Link::Jump(_) if self.scope.no_magic_links => Err(Errno::ELOOP),
            Link::Jump(_) if self.scope.beneath.is_some() || self.scope.in_root => {
                Err(Errno::EXDEV)
            }
            Link::Jump(node) => self.on_mount_of(dir, *node).map(drop),
            Link::Path(target) if target.first() == Some(&b'/') => {
                if self.scope.beneath.is_some() {
                    return Err(Errno::EXDEV);
                }
                self.on_mount_of(dir, self.root).map(drop)
            }
            Link::Path(_) => Ok(()),
        }
    }

    fn step(&self, dir: Vnode, part: &[u8], hops: &mut u32) -> Result<Vnode, Errno> {
        self.search(dir)?;
        match part {
            b"." => Ok(dir),
            b".." => self.up(dir),
            name if name.len() > limits::NAME_MAX => Err(Errno::ENAMETOOLONG),
            name => {
                let child = self.entry(dir, name).ok_or(Errno::ENOENT)?;
                match self.link(child) {
                    Some(link) => {
                        self.may_follow(child)?;
                        let link = link?;
                        self.may_go(dir, &link)?;
                        self.follow_link(dir, link, hops)
                    }
                    None => self.onto(child),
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
        self.locate(parent, follow, hops).map(|(found, _)| found)
    }

    /// [`Walker::lookup`], and the directory the node was found in: the one whose entry names
    /// it, after the symlinks followed. `None` for `.`, `..`, the root, and what a link of
    /// `/proc` jumped to.
    pub(crate) fn locate(
        &self,
        parent: &Parent,
        follow: Follow,
        hops: &mut u32,
    ) -> Result<(Vnode, Option<Vnode>), Errno> {
        let (found, dir) = match &parent.last {
            Last::Root => (self.root, None),
            Last::Dot => (parent.dir, None),
            Last::DotDot => (self.up(parent.dir)?, None),
            Last::Name(name) => {
                let child = self.entry(parent.dir, name).ok_or(Errno::ENOENT)?;
                // What is not followed is not read: it may take a server to.
                let follows = follow == Follow::Yes || parent.trailing_slash;
                match follows.then(|| self.link(child)).flatten() {
                    Some(link) => {
                        *hops += 1;
                        if *hops > MAX_SYMLINKS {
                            return Err(Errno::ELOOP);
                        }
                        self.may_follow(child)?;
                        let link = link?;
                        self.may_go(parent.dir, &link)?;
                        match link {
                            Link::Jump(node) => (node, None),
                            Link::Path(target) if target.is_empty() => {
                                return Err(Errno::ENOENT);
                            }
                            Link::Path(target) => {
                                let inner = self.walk(parent.dir, &target, hops)?;
                                self.locate(&inner, Follow::Yes, hops)?
                            }
                        }
                    }
                    None => (self.onto(child)?, Some(parent.dir)),
                }
            }
        };
        self.vfs.fuse.settled()?;
        if parent.trailing_slash && !self.attr(found).is_dir() {
            return Err(Errno::ENOTDIR);
        }
        Ok((found, dir))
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
            Vnode::Proc(..) => self.parent_of(dir),
        };
        let mut entries = vec![dot(b".", dir), dot(b"..", parent)];
        match dir {
            Vnode::Inode(id) if let Some(overlay) = self.vfs.overlay(id.mount) => {
                entries.extend(self.vfs.overlay_list(&overlay, id));
            }
            Vnode::Inode(id) => {
                let stored = self
                    .vfs
                    .store(id.mount)
                    .read_dir(id.ino, None, usize::MAX)
                    // A directory of a damaged image shows nothing.
                    .unwrap_or_default();
                entries.extend(stored.into_iter().map(|entry| DirEntry {
                    name: entry.name,
                    ino: entry.ino.0,
                    kind: FileType::stored(entry.kind),
                }));
            }
            Vnode::Proc(mount, node) => entries.extend(self.proc_list(mount, node)),
            Vnode::Anon(_) => {}
        }
        entries
    }

    /// The absolute path of a node, crossing mounts upwards.
    pub(crate) fn path_of(&self, node: Vnode) -> Result<Vec<u8>, Errno> {
        self.path_by(node, usize::MAX, |id| self.vfs.links(id).into_iter().next())
    }

    /// The path of a node that is under the root of this walk, when it is no longer than a
    /// program can name.
    pub(crate) fn short_path_inside(&self, node: Vnode) -> Option<Vec<u8>> {
        let (path, whole) = self
            .climb_by(node, limits::PATH_MAX, |id| {
                self.vfs.links(id).into_iter().next()
            })
            .ok()?;
        whole.then_some(path)
    }

    /// What a link of `/proc` to `node` reads as: its path, and for what was deleted the one
    /// it had last, told to be that.
    pub(crate) fn shown_path(&self, node: Vnode) -> Vec<u8> {
        if let Ok(path) = self.path_of(node) {
            return path;
        }
        let last = |id: InodeId| {
            self.vfs.links(id).into_iter().next().or_else(|| {
                let (dir, name) = self.vfs.last_link.get(&self.vfs.canon(id))?;
                let (mount, ino) = (id.mount, dir.ino);
                Some((InodeId { mount, ino }, name.clone()))
            })
        };
        let id = node.inode().map(|id| self.vfs.canon(id));
        let mut path = match id.and_then(|id| self.vfs.memfds.get(&id)) {
            Some(name) => [b"/memfd:", &name[..]].concat(),
            // One that never had a name goes by its number.
            None => self
                .path_by(node, usize::MAX, last)
                .unwrap_or_else(|_| format!("/#{}", id.map_or(0, |id| id.ino.0)).into_bytes()),
        };
        path.extend_from_slice(b" (deleted)");
        path
    }

    fn path_by(
        &self,
        node: Vnode,
        most: usize,
        link: impl Fn(InodeId) -> Option<(InodeId, Vec<u8>)>,
    ) -> Result<Vec<u8>, Errno> {
        self.climb_by(node, most, link).map(|(path, _)| path)
    }

    /// The path of `node`, and whether it starts at the root of this walk, and not where a
    /// namespace or what was taken from one does.
    ///
    /// # Errors
    /// `ENOENT` for what `link` has no name for, `ENAMETOOLONG` for a path of more than `most`
    /// bytes, `ELOOP` where the directories are in a circle.
    fn climb_by(
        &self,
        node: Vnode,
        most: usize,
        link: impl Fn(InodeId) -> Option<(InodeId, Vec<u8>)>,
    ) -> Result<(Vec<u8>, bool), Errno> {
        if let Vnode::Anon(anon) = node {
            return Ok((anon.name(), false));
        }
        let mut parts: Vec<Vec<u8>> = Vec::new();
        let mut length = 0;
        let mut current = node;
        let mut climb = Climb::from(node);
        // A node outside the process's root is named from the root of the namespace.
        while current != self.root && current != self.vfs.root() {
            let (up, name) = match (self.vfs.covers(current), current) {
                (Some(mountpoint), _) => (mountpoint, None),
                _ if self.vfs.is_top(current) => break,
                (None, Vnode::Inode(id)) => {
                    let (parent, name) = link(id).ok_or(Errno::ENOENT)?;
                    (Vnode::Inode(parent), Some(name))
                }
                (None, Vnode::Proc(mount, proc)) => {
                    let name = self.proc_name(mount, proc);
                    (self.node_above(current), Some(name))
                }
                (None, Vnode::Anon(_)) => break,
            };
            length += name.as_ref().map_or(0, |name| name.len() + 1);
            if length > most {
                return Err(Errno::ENAMETOOLONG);
            }
            if !climb.goes(up) {
                return Err(Errno::ELOOP);
            }
            parts.extend(name);
            current = up;
        }
        let whole = current == self.root;
        if parts.is_empty() {
            return Ok((b"/".to_vec(), whole));
        }
        let parts = parts.iter().rev();
        let path = parts.flat_map(|part| [b"/".as_slice(), part]).flatten();
        Ok((path.copied().collect(), whole))
    }
}

#[cfg(test)]
mod tests {
    use system_storage::MemStore;

    use super::*;

    const NOW: Timespec = Timespec {
        tv_sec: 1,
        tv_nsec: 0,
    };

    fn boot() -> Vfs {
        let memory = Memory::of(1 << 30, 1 << 30);
        let (root, tmp) = (MemStore::new(), MemStore::new());
        Vfs::new(NOW, Box::new(root), Box::new(tmp), memory).expect("seeding memory succeeds")
    }

    fn root(vfs: &Vfs) -> InodeId {
        vfs.root().inode().expect("stored root")
    }

    #[test]
    fn unlinked_inode_is_freed_on_last_release() {
        let mut vfs = boot();
        let file = vfs
            .create(
                root(&vfs),
                b"f".to_vec(),
                Kind::File,
                0o644,
                &Cred::USER,
                NOW,
            )
            .unwrap();
        vfs.acquire(Vnode::Inode(file));
        vfs.remove_entry(root(&vfs), b"f", NOW).unwrap();
        assert!(vfs.exists(file), "open file survives unlink");
        vfs.release(Vnode::Inode(file));
        assert!(!vfs.exists(file), "last close frees it");
    }

    #[test]
    fn removed_directory_keeps_its_parent_until_freed() {
        let mut vfs = boot();
        let outer = vfs
            .create(
                root(&vfs),
                b"a".to_vec(),
                Kind::Dir,
                0o755,
                &Cred::USER,
                NOW,
            )
            .unwrap();
        let inner = vfs
            .create(outer, b"b".to_vec(), Kind::Dir, 0o755, &Cred::USER, NOW)
            .unwrap();
        vfs.acquire(Vnode::Inode(inner));
        vfs.remove_entry(outer, b"b", NOW).unwrap();
        vfs.remove_entry(root(&vfs), b"a", NOW).unwrap();
        assert_eq!(
            vfs.mem_parent(inner),
            outer,
            "a removed cwd still resolves .."
        );
        assert!(vfs.exists(outer));
        vfs.release(Vnode::Inode(inner));
        assert!(!vfs.exists(inner) && !vfs.exists(outer), "both freed");
    }
}
