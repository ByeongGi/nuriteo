//! The namespace: a mount table over stored filesystems and `/proc`, path resolution with Linux
//! semantics, and the mutations stored filesystems support.

mod anon;
pub(crate) mod cgroupfs;
pub(crate) mod fanwatch;
mod inode;
pub(crate) mod locks;
pub(crate) mod loopdev;
mod procfs;
mod seed;
pub(crate) mod watch;

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::rc::{Rc, Weak};

use system_storage::{FileStore, Ino, MemStore, NewInode, NodeKind, RenameMode, SetAttr};

use crate::file::pty::Pty;

pub(crate) use anon::{AnonClass, AnonNode, NsKind};
pub(crate) use cgroupfs::CgFile;
pub(crate) use inode::{DevNumber, InodeId};
pub(crate) use procfs::{
    Change, ENTROPY_BITS, ProcNode, SystemInfo, SysvIpc, cpuinfo_riscv64, fixed_load, uuid,
};
pub use seed::SeedError;
pub(crate) use watch::{Update, Watches};

use crate::abi::{Errno, Stat, Timespec, dirent, inotify, limits, magic, mode, statfs};
use crate::task::caps::cap;
use crate::task::{Cred, Pid, Tasks};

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

/// `f_type` of ext2, ext3 and ext4.
const EXT_SUPER_MAGIC: i64 = 0xef53;
const MQUEUE_MAGIC: i64 = 0x1980_0202;

/// The filesystem a mount shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Fs {
    /// A tmpfs-like filesystem on a [`FileStore`].
    Memfs(Backing),
    /// `/dev`: stored like memfs, seeded with device nodes.
    Devtmpfs,
    /// An ext2, ext3 or ext4 image, read and not written; the name is the type it was
    /// mounted as.
    Ext(&'static str),
    /// `/proc`: synthesized from kernel state on every lookup.
    Proc,
    /// `/sys`: the files that say how many CPUs there are.
    Sysfs,
    /// The POSIX message queues of an IPC namespace, where `mount` puts them.
    Mqueue,
    /// pipefs: the inodes of pipes; never mounted on a path.
    Pipefs,
    /// anon_inodefs: the inode epoll and eventfd files share; never mounted on a path.
    AnonInodefs,
    /// sockfs: the inodes of sockets; never mounted on a path.
    Sockfs,
}

impl Fs {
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
            Self::Mqueue => (MQUEUE_MAGIC, statfs::ST_RELATIME),
            Self::Memfs(Backing::Storage) => (magic::TMPFS_MAGIC, statfs::ST_RELATIME),
            // The devices are there to be opened.
            Self::Devtmpfs => (magic::TMPFS_MAGIC, statfs::ST_NOSUID | statfs::ST_RELATIME),
            Self::Memfs(Backing::Memory) => (
                magic::TMPFS_MAGIC,
                statfs::ST_NOSUID | statfs::ST_NODEV | statfs::ST_RELATIME,
            ),
            Self::Ext(_) => (EXT_SUPER_MAGIC, statfs::ST_RDONLY | statfs::ST_RELATIME),
            Self::Pipefs => (magic::PIPEFS_MAGIC, 0),
            Self::AnonInodefs => (magic::ANON_INODE_FS_MAGIC, 0),
            Self::Sockfs => (magic::SOCKFS_MAGIC, 0),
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
            Self::Proc => "proc",
            Self::Sysfs => "sysfs",
            Self::Mqueue => "mqueue",
            Self::Pipefs => "pipefs",
            Self::AnonInodefs => "anon_inodefs",
            Self::Sockfs => "sockfs",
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

/// One mount. A filesystem is mounted once by the mount that has its store; a bind mount is
/// another mount of the same store, whose inodes it names under its own id.
#[derive(Debug)]
pub(crate) struct Mount {
    pub(crate) fs: Fs,
    pub(crate) root: Vnode,
    /// The directory the mount covers; `None` for `/`.
    pub(crate) mountpoint: Option<InodeId>,
    pub(crate) dev: DevNumber,
    /// The inodes of a stored filesystem; `None` for `/proc` and the pseudo filesystems.
    store: Option<Store>,
    /// For a bind mount, the mount whose store its inodes are in.
    shares: Option<MountId>,
    /// The other directories `/proc` or `/sys` is mounted on: it has no inodes that could say
    /// which mount they were reached through, so it is one mount in several places.
    also: Vec<InodeId>,
    /// The mount namespace this mount is the root of, when it is one made after boot.
    top_of: Option<u64>,
    /// How many times an inode of it is held: by open files, working directories, and the
    /// mounts on its directories.
    held: u64,
    /// Whether `mount` put it there after the kernel started; only such a mount is taken away.
    added: bool,
    /// Whether it came from a mount namespace of more privilege than the one it is in: its
    /// flags are not loosened there.
    pub(crate) foreign: bool,
    /// The `ST_*` flags of the mount: read-only, and what it does not let its files be.
    pub(crate) flags: i64,
    /// The file or loop device its filesystem is in, for a filesystem in an image.
    image: Option<loopdev::Image>,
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
        Error::Device(device) if device.code == -Errno::ENOSPC.as_raw() => Errno::ENOSPC,
        Error::Device(_) | Error::Corrupt(_) | Error::Version { .. } => Errno::EIO,
    }
}

fn stored_time(time: Timespec) -> system_storage::Timespec {
    system_storage::Timespec {
        sec: time.tv_sec,
        nsec: u32::try_from(time.tv_nsec).expect("normalized nanoseconds"),
    }
}

/// Target length from which tmpfs keeps a symlink in a page of its own instead of the inode
/// (`SHORT_SYMLINK_LEN` counts the terminating NUL), so shorter targets report no blocks.
const INLINE_SYMLINK: u64 = 128;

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
    mounts: Vec<Mount>,
    /// Mountpoint directories and the mount covering each.
    covered: BTreeMap<InodeId, MountId>,
    /// The mountpoints whose mounts stay: a copy made for less privileged eyes.
    locked: BTreeSet<InodeId>,
    /// Wall-clock time the kernel booted.
    pub(crate) boot: Timespec,
    anon: anon::AnonInodes,
    pipefs: MountId,
    anonfs: MountId,
    sockfs: MountId,
    /// The loop devices, each with the file it has.
    loops: [Option<loopdev::Loop>; loopdev::LOOPS as usize],
    /// Open ptys by index, for `/dev/pts/N`.
    ptys: BTreeMap<u32, Weak<RefCell<Pty>>>,
    /// inotify watches and host subscriptions, and the events waiting for the kernel.
    pub(crate) watches: Watches,
    /// What io_uring calls left to do once they returned.
    pub(crate) uring: crate::file::uring::Deferred,
    /// The entry each inode that lost its last name while held had last; events on it still
    /// name that entry, as a Linux dentry keeps its parent after unlink.
    last_link: BTreeMap<InodeId, (InodeId, Vec<u8>)>,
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
    /// The seals (`F_SEAL_*`) of the files `memfd_create` made; no other file has an entry.
    pub(crate) seals: BTreeMap<InodeId, u32>,
    /// The open timerfds, which the tick expires.
    pub(crate) timerfds: crate::file::timerfd::TimerFds,
    /// The open pidfds, which are told when their process ends.
    pub(crate) pidfds: crate::file::signalfd::PidFds,
    /// The pending signals of the task whose call runs, which the signalfds read.
    pub(crate) pending_now: Rc<Cell<u64>>,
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

    /// The mount every path starts from.
    pub(crate) const ROOT_MOUNT: MountId = MountId(0);

    /// Builds the boot namespace on `root`: `/tmp` on `tmp`, `/dev` and `/proc` mounted over it,
    /// and the entries [`seed`] lists that `root` lacks, so a persistent root keeps what it holds.
    pub(crate) fn new(
        now: Timespec,
        root: Box<dyn FileStore>,
        tmp: Box<dyn FileStore>,
    ) -> Result<Self, SeedError> {
        let mut vfs = Self {
            mounts: Vec::new(),
            covered: BTreeMap::new(),
            locked: BTreeSet::new(),
            boot: now,
            anon: anon::AnonInodes::default(),
            pipefs: Self::ROOT_MOUNT,
            anonfs: Self::ROOT_MOUNT,
            sockfs: Self::ROOT_MOUNT,
            loops: Default::default(),
            ptys: BTreeMap::new(),
            watches: Watches::default(),
            uring: crate::file::uring::Deferred::default(),
            last_link: BTreeMap::new(),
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
            seals: BTreeMap::new(),
            timerfds: crate::file::timerfd::TimerFds::default(),
            pidfds: crate::file::signalfd::PidFds::default(),
            pending_now: Rc::new(Cell::new(0)),
        };
        let root = vfs.push_stored(Fs::Memfs(Backing::Storage), root);
        vfs.acquire(Vnode::Inode(root));
        seed::populate(&mut vfs, now, tmp)?;
        vfs.pipefs = vfs.push_mount(Fs::Pipefs, Vnode::Anon(AnonNode::Root), None);
        vfs.anonfs = vfs.push_mount(Fs::AnonInodefs, Vnode::Anon(AnonNode::Root), None);
        vfs.sockfs = vfs.push_mount(Fs::Sockfs, Vnode::Anon(AnonNode::Root), None);
        Ok(vfs)
    }

    /// Adds a mount entry for a stored filesystem and returns its root.
    fn push_stored(&mut self, fs: Fs, store: Box<dyn FileStore>) -> InodeId {
        let mount = MountId(u32::try_from(self.mounts.len()).expect("few mounts"));
        let root = InodeId {
            mount,
            ino: Ino::ROOT,
        };
        self.push_mount(fs, Vnode::Inode(root), Some(Store(store)));
        root
    }

    fn push_mount(&mut self, fs: Fs, root: Vnode, store: Option<Store>) -> MountId {
        let id = MountId(u32::try_from(self.mounts.len()).expect("few mounts"));
        self.mounts.push(Mount {
            fs,
            root,
            mountpoint: None,
            dev: DevNumber {
                major: 0,
                minor: id.0 + 1,
            },
            store,
            shares: None,
            also: Vec::new(),
            top_of: None,
            held: 0,
            added: false,
            foreign: false,
            flags: fs.statfs_kind().1,
            image: None,
        });
        id
    }

    /// Mounts an empty filesystem in memory on the directory `at`, as `mount` asks for a tmpfs:
    /// its root has mode `perm` and belongs to `uid` and `gid`.
    pub(crate) fn mount_tmpfs(
        &mut self,
        at: InodeId,
        perm: u32,
        (uid, gid): (u32, u32),
        flags: i64,
        now: Timespec,
    ) {
        let mount = self.mount(at, Fs::Memfs(Backing::Memory), perm, now, None);
        self.mounts[index(mount)].added = true;
        self.mounts[index(mount)].flags = flags;
        let root = InodeId {
            mount,
            ino: Ino::ROOT,
        };
        let owner = SetAttr {
            uid: Some(uid),
            gid: Some(gid),
            ..SetAttr::default()
        };
        self.set_attr(root, owner, now);
    }

    /// Sets the `ST_*` flags of a mount, as a remount does.
    pub(crate) fn set_mount_flags(&mut self, id: MountId, flags: i64) {
        self.mounts[index(id)].flags = flags;
    }

    /// Whether the filesystem `node` is of is mounted read-only.
    pub(crate) fn read_only(&self, node: Vnode) -> bool {
        self.mounts[index(self.mount_of(node))].flags & statfs::ST_RDONLY != 0
    }

    /// `EROFS` for a node of a filesystem mounted read-only.
    pub(crate) fn require_writable_mount(&self, node: Vnode) -> Result<(), Errno> {
        if self.read_only(node) {
            Err(Errno::EROFS)
        } else {
            Ok(())
        }
    }

    /// Whether `node` is the root of a filesystem mounted on a directory.
    pub(crate) fn is_mount_root(&self, node: Vnode) -> bool {
        self.covers(node).is_some()
    }

    /// Takes away the filesystem whose root is `root`, which `mount` put there. What it held
    /// is freed when nothing of it is in use; `lazy` takes it from the names while something
    /// is, and whoever has a file of it open keeps the file.
    ///
    /// # Errors
    /// `EINVAL` when `root` is not the root of a mounted filesystem. `EBUSY` for a filesystem
    /// the kernel started with, for one with a filesystem mounted inside, and unless `lazy`
    /// for one with an open file or a process's directory in it.
    pub(crate) fn unmount(&mut self, root: Vnode, lazy: bool, now: Timespec) -> Result<(), Errno> {
        let Some(at) = self.covers(root) else {
            return Err(Errno::EINVAL);
        };
        if self.is_locked(at) {
            return Err(Errno::EINVAL);
        }
        let id = self.mount_of(root);
        let mount = &self.mounts[index(id)];
        // The mount's own hold on its root is the one that is always there.
        let busy = mount.held > 1;
        if !mount.added || (busy && !lazy) {
            return Err(Errno::EBUSY);
        }
        // What is mounted in it goes with it, which only a lazy call finds there.
        let mut inside = self.tree(id);
        inside.remove(0);
        self.detach(inside, now);
        self.covered.remove(&at);
        self.mounts[index(id)].mountpoint = None;
        self.release(Vnode::Inode(at));
        self.release(root);
        // Its files go when nothing names an inode of them any more: no open file, and no
        // other mount of the same filesystem.
        self.reclaim(self.owner(id), now);
        Ok(())
    }

    /// Mounts a new filesystem on the directory `at`; a stored filesystem gets `store`, or an
    /// empty memory store, with its root's mode set to `perm`.
    pub(crate) fn mount(
        &mut self,
        at: InodeId,
        fs: Fs,
        perm: u32,
        now: Timespec,
        store: Option<Box<dyn FileStore>>,
    ) -> MountId {
        let root = match fs {
            Fs::Memfs(_) | Fs::Devtmpfs => {
                let store =
                    store.unwrap_or_else(|| Box::new(MemStore::with_root(perm, stored_time(now))));
                let root = self.push_stored(fs, store);
                if self.inode_attr(root).perm != perm {
                    let stamp = Some(stored_time(now));
                    let set = SetAttr {
                        perm: Some(perm),
                        atime: stamp,
                        mtime: stamp,
                        ..SetAttr::default()
                    };
                    self.set_attr(root, set, now);
                }
                self.acquire(Vnode::Inode(root));
                root.mount
            }
            // An image is as it is: its root has the mode it was made with.
            Fs::Ext(_) => {
                let store = store.expect("an image is mounted from its bytes");
                let root = self.push_stored(fs, store);
                self.acquire(Vnode::Inode(root));
                self.mounts[index(root.mount)].added = true;
                root.mount
            }
            Fs::Proc => self.push_mount(fs, Vnode::Proc(ProcNode::Root), None),
            Fs::Sysfs => {
                let root = ProcNode::Fixed(procfs::Fixed::sys_root());
                self.push_mount(fs, Vnode::Proc(root), None)
            }
            Fs::Mqueue | Fs::Pipefs | Fs::AnonInodefs | Fs::Sockfs => {
                unreachable!("not mounted this way")
            }
        };
        self.acquire(Vnode::Inode(at));
        self.mounts[index(root)].mountpoint = Some(at);
        self.covered.insert(at, root);
        root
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

    /// The mount of `/proc`, or of `/sys`: both are there from boot.
    fn synthesized_mount(&self, fs: Fs) -> MountId {
        let index = self
            .mounts
            .iter()
            .position(|mount| mount.fs == fs)
            .expect("each is made at boot");
        MountId(u32::try_from(index).expect("few mounts"))
    }

    pub(crate) fn mount_of(&self, node: Vnode) -> MountId {
        match node {
            Vnode::Inode(id) => id.mount,
            Vnode::Proc(ProcNode::Fixed(fixed)) if fixed.in_sys() => {
                self.synthesized_mount(Fs::Sysfs)
            }
            Vnode::Proc(ProcNode::Cgroup(..) | ProcNode::Interface(..)) => {
                self.synthesized_mount(Fs::Sysfs)
            }
            Vnode::Proc(ProcNode::Queues(ns) | ProcNode::Queue(ns, _)) => self
                .queues_mount(ns)
                .expect("the directory is reached through its mount"),
            Vnode::Proc(_) => self.synthesized_mount(Fs::Proc),
            Vnode::Anon(AnonNode::Pipe(_)) => self.pipefs,
            Vnode::Anon(AnonNode::Socket(_)) => self.sockfs,
            Vnode::Anon(AnonNode::Inode(_) | AnonNode::Ns(..) | AnonNode::Root) => self.anonfs,
        }
    }

    pub(crate) fn is_mountpoint(&self, id: InodeId) -> bool {
        self.covered.contains_key(&id)
    }

    /// Returns the root of the mount covering `node`, the last one where mounts are stacked, or
    /// `node` when nothing covers it.
    fn cross(&self, node: Vnode) -> Vnode {
        let mut at = node;
        while let Vnode::Inode(id) = at
            && let Some(mount) = self.covered.get(&id)
        {
            at = self.mounts[index(*mount)].root;
        }
        at
    }

    /// The mount of the message queues of the IPC namespace `ns`, made when they were first
    /// mounted.
    fn queues_mount(&self, ns: u64) -> Option<MountId> {
        let root = Vnode::Proc(ProcNode::Queues(ns));
        self.mounts()
            .find(|(_, mount)| mount.root == root)
            .map(|(id, _)| id)
    }

    /// Mounts the message queues of the IPC namespace `ns` on the directory `at`.
    pub(crate) fn mount_queues(&mut self, ns: u64, at: InodeId) {
        let id = self.queues_mount(ns).unwrap_or_else(|| {
            self.push_mount(Fs::Mqueue, Vnode::Proc(ProcNode::Queues(ns)), None);
            self.queues_mount(ns).expect("made just now")
        });
        self.mount_at_too(id, at);
    }

    /// The IPC namespace `ns` ended: its queues go, or where they are mounted stay to be seen
    /// until they are not, and no more are made.
    pub(crate) fn end_queues(&mut self, ns: u64) {
        let mounted = self
            .queues_mount(ns)
            .is_some_and(|id| !self.mounts[index(id)].also.is_empty());
        if mounted {
            self.ended_queues.insert(ns);
        } else {
            self.ended_queues.remove(&ns);
            self.mqueues.retain(|(of, _), _| *of != ns);
        }
    }

    /// The mounts with no inodes of their own: `/proc`, `/sys` and those of message queues.
    fn synthesized(&self) -> Vec<MountId> {
        self.mounts()
            .filter(|(_, mount)| matches!(mount.root, Vnode::Proc(_)))
            .map(|(id, _)| id)
            .collect()
    }

    /// Mounts `/proc` or `/sys` (`fs`) on the directory `at` as well.
    pub(crate) fn mount_also(&mut self, fs: Fs, at: InodeId) {
        self.mount_at_too(self.synthesized_mount(fs), at);
    }

    /// Shows the mount `id`, which has no inodes of its own, on the directory `at` as well.
    pub(crate) fn mount_at_too(&mut self, id: MountId, at: InodeId) {
        self.acquire(Vnode::Inode(at));
        self.covered.insert(at, id);
        self.mounts[index(id)].also.push(at);
    }

    /// Takes `/proc` or `/sys` away from the directory `at`, where [`Vfs::mount_also`] put it;
    /// whether it was there.
    pub(crate) fn unmount_also(&mut self, at: InodeId) -> bool {
        let Some(id) = self.covered.get(&at).copied() else {
            return false;
        };
        let also = &mut self.mounts[index(id)].also;
        let Some(found) = also.iter().position(|point| *point == at) else {
            return false;
        };
        also.remove(found);
        self.covered.remove(&at);
        self.release(Vnode::Inode(at));
        if let Vnode::Proc(ProcNode::Queues(ns)) = self.mounts[index(id)].root
            && self.ended_queues.contains(&ns)
        {
            self.end_queues(ns);
        }
        true
    }

    /// The number the mount `id` goes by in `/proc/<pid>/mountinfo` and for `statx`. There is no
    /// 0, and 1 is what the root of everything is on.
    pub(crate) fn mount_number(id: MountId) -> u64 {
        u64::from(id.0) + 2
    }

    /// The path of `root`, the root of a mount, in the filesystem it is a directory of.
    pub(crate) fn root_in_store(&self, root: Vnode) -> Vec<u8> {
        let mut names = Vec::new();
        let mut at = root.inode();
        while let Some(id) = at
            && id.ino != Ino::ROOT
            && let Some((parent, name)) = self.links(id).into_iter().next()
        {
            names.push(name);
            at = Some(parent);
        }
        if names.is_empty() {
            return b"/".to_vec();
        }
        let parts = names.iter().rev();
        parts.flat_map(|name| [b"/", &name[..]].concat()).collect()
    }

    /// Every directory the mount whose root is `node` is on, the first one first; none for a
    /// node that is no mount root.
    pub(crate) fn mountpoints(&self, node: Vnode) -> Vec<InodeId> {
        let mount = &self.mounts[index(self.mount_of(node))];
        if mount.root != node {
            return Vec::new();
        }
        mount
            .mountpoint
            .iter()
            .chain(&mount.also)
            .copied()
            .collect()
    }

    /// The root of the filesystem of devices, and its `pts` directory.
    pub(crate) fn dev_dirs(&self) -> Option<(InodeId, Option<InodeId>)> {
        let mount = self.mounts.iter().find(|mount| mount.fs == Fs::Devtmpfs)?;
        let root = mount.root.inode()?;
        Some((root, self.entry(root, b"pts")))
    }

    /// Returns the mountpoint a mount root covers, or `None` for any other node.
    pub(crate) fn covers(&self, node: Vnode) -> Option<InodeId> {
        let mount = &self.mounts[index(self.mount_of(node))];
        if mount.root == node {
            mount.mountpoint
        } else {
            None
        }
    }

    /// The mount whose store the inodes of `mount` are in: itself, unless it is a bind mount.
    pub(crate) fn owner(&self, mount: MountId) -> MountId {
        self.mounts[index(mount)].shares.unwrap_or(mount)
    }

    /// The one id of an inode, whichever mount it was reached through: what the kernel keeps
    /// of a file (its locks, its watches, its attributes) is kept under this.
    pub(crate) fn canon(&self, id: InodeId) -> InodeId {
        InodeId {
            mount: self.owner(id.mount),
            ino: id.ino,
        }
    }

    /// [`Vfs::canon`] of a node; a node that is no stored inode is itself.
    pub(crate) fn canon_node(&self, node: Vnode) -> Vnode {
        match node {
            Vnode::Inode(id) => Vnode::Inode(self.canon(id)),
            Vnode::Proc(_) | Vnode::Anon(_) => node,
        }
    }

    /// Mounts the directory `source` a second time, on the directory `at`: a bind mount. The
    /// new mount has the flags of the one `source` is in, as on Linux.
    pub(crate) fn bind(&mut self, source: InodeId, at: InodeId) -> MountId {
        let id = self.bind_apart(source);
        self.mounts[index(id)].mountpoint = Some(at);
        self.acquire(Vnode::Inode(at));
        self.covered.insert(at, id);
        id
    }

    /// A mount of the directory `source` that is on no directory.
    fn bind_apart(&mut self, source: InodeId) -> MountId {
        let from = &self.mounts[index(source.mount)];
        let (fs, dev, flags, foreign) = (from.fs, from.dev, from.flags, from.foreign);
        let shares = Some(self.owner(source.mount));
        let id = MountId(u32::try_from(self.mounts.len()).expect("few mounts"));
        let root = Vnode::Inode(InodeId {
            mount: id,
            ino: source.ino,
        });
        self.mounts.push(Mount {
            fs,
            root,
            mountpoint: None,
            dev,
            store: None,
            shares,
            also: Vec::new(),
            top_of: None,
            held: 0,
            added: true,
            foreign,
            flags,
            image: None,
        });
        self.acquire(root);
        id
    }

    /// A copy of the mounts of a namespace, for the new mount namespace `ns`: a mount of the
    /// root directory `root`, and of everything mounted under it. Each mount that has a copy
    /// is returned with the copy, the root first.
    ///
    /// With `lock` the new namespace is one of less privilege: what is mounted in it stays
    /// where it is, as it may hide what is under it.
    pub(crate) fn copy_namespace(
        &mut self,
        root: InodeId,
        ns: u64,
        lock: bool,
    ) -> Vec<(MountId, MountId)> {
        let top = self.bind_apart(root);
        self.mounts[index(top)].top_of = Some(ns);
        let copies = self.bind_below(root, top);
        // `/proc` and `/sys` are where they were.
        for id in self.synthesized() {
            let mount = &self.mounts[index(id)];
            let points: Vec<InodeId> = mount
                .mountpoint
                .iter()
                .chain(&mount.also)
                .copied()
                .collect();
            for point in points {
                if let Some((_, copy)) = copies.iter().find(|(copied, _)| *copied == point.mount) {
                    self.mount_at_too(
                        id,
                        InodeId {
                            mount: *copy,
                            ino: point.ino,
                        },
                    );
                }
            }
        }
        if lock {
            let made: Vec<MountId> = copies.iter().map(|(_, copy)| *copy).collect();
            for id in &made {
                self.mounts[index(*id)].foreign = true;
            }
            let points = self
                .covered
                .keys()
                .filter(|point| made.contains(&point.mount));
            let points: Vec<InodeId> = points.copied().collect();
            self.locked.extend(points);
        }
        copies
    }

    /// Whether what is mounted on the directory `at` has to stay there.
    pub(crate) fn is_locked(&self, at: InodeId) -> bool {
        self.locked.contains(&at)
    }

    /// The mounts that are in the tree of the mount `top`: itself and those mounted in it.
    fn tree(&self, top: MountId) -> Vec<MountId> {
        let mut tree = vec![top];
        let mut at = 0;
        while at < tree.len() {
            for (id, mount) in self.mounts() {
                let inside = mount
                    .mountpoint
                    .is_some_and(|point| point.mount == tree[at]);
                if inside && mount.root.inode().is_some() && !tree.contains(&id) {
                    tree.push(id);
                }
            }
            at += 1;
        }
        tree
    }

    /// Takes away every mount of the mount namespace `ns`, which no process is in any more.
    pub(crate) fn end_namespace(&mut self, ns: u64, now: Timespec) {
        let Some(top) = self
            .mounts
            .iter()
            .position(|mount| mount.top_of == Some(ns))
        else {
            return;
        };
        let top = MountId(u32::try_from(top).expect("few mounts"));
        let tree = self.tree(top);
        self.detach(tree, now);
    }

    /// Takes the mounts of `tree` away from the directories they are on, and `/proc` and
    /// `/sys` from the directories of those mounts. `tree` is as [`Vfs::tree`] gives it.
    fn detach(&mut self, tree: Vec<MountId>, now: Timespec) {
        for id in self.synthesized() {
            let points = self.mounts[index(id)].also.clone();
            for point in points
                .into_iter()
                .filter(|point| tree.contains(&point.mount))
            {
                self.unmount_also(point);
            }
        }
        self.locked.retain(|point| !tree.contains(&point.mount));
        // The deepest first, so that each is in use by nothing when its turn comes.
        for id in tree.into_iter().rev() {
            let mount = &mut self.mounts[index(id)];
            let (root, point) = (mount.root, mount.mountpoint.take());
            mount.top_of = None;
            if let Some(point) = point {
                self.covered.remove(&point);
                self.release(Vnode::Inode(point));
            }
            self.release(root);
            self.reclaim(self.owner(id), now);
        }
    }

    /// Frees the files of the filesystem the mount `owner` has the store of, when it is
    /// mounted nowhere and nothing of it is in use.
    fn reclaim(&mut self, owner: MountId, now: Timespec) {
        let used =
            |mount: &Mount| mount.mountpoint.is_some() || mount.top_of.is_some() || mount.held > 0;
        let mount = &self.mounts[index(owner)];
        let bound = self
            .mounts
            .iter()
            .any(|other| other.shares == Some(owner) && used(other));
        if mount.added && mount.store.is_some() && !used(mount) && !bound {
            let empty = MemStore::with_root(0o755, stored_time(now));
            self.mounts[index(owner)].store = Some(Store(Box::new(empty)));
            self.loop_unmounted(owner);
        }
    }

    /// Makes the mount whose root is `new_root` the root of the mount namespace `ns`, and puts
    /// the mount that was on the directory `put_old`, as `pivot_root` does.
    ///
    /// # Errors
    /// `EINVAL` when `new_root` is not the root of a mount on a directory, or `old_root` is
    /// not the root of the namespace.
    pub(crate) fn pivot(
        &mut self,
        ns: u64,
        old_root: Vnode,
        new_root: Vnode,
        put_old: InodeId,
    ) -> Result<(), Errno> {
        let (old, new) = (self.mount_of(old_root), self.mount_of(new_root));
        let at = self.covers(new_root).ok_or(Errno::EINVAL)?;
        if self.is_locked(at) {
            return Err(Errno::EINVAL);
        }
        if self.mounts[index(old)].top_of != Some(ns) || self.mounts[index(old)].root != old_root {
            return Err(Errno::EINVAL);
        }
        self.covered.remove(&at);
        self.release(Vnode::Inode(at));
        self.mounts[index(new)].mountpoint = None;
        self.mounts[index(new)].top_of = Some(ns);
        self.acquire(Vnode::Inode(put_old));
        self.covered.insert(put_old, old);
        self.mounts[index(old)].mountpoint = Some(put_old);
        self.mounts[index(old)].top_of = None;
        Ok(())
    }

    /// Whether `node` is the root of a mount that is on no directory: the root of a
    /// namespace, or of a mount taken away while in use. There is nothing above it.
    pub(crate) fn is_top(&self, node: Vnode) -> bool {
        let mount = &self.mounts[index(self.mount_of(node))];
        mount.root == node && mount.mountpoint.is_none()
    }

    /// [`Vfs::bind`], and the stored filesystems mounted under `source` bound at the same
    /// places under `at`, as `MS_REC` asks. `/proc` and `/sys` are not: each is one mount with
    /// one set of flags, and who binds a tree makes the copy read-only next.
    pub(crate) fn bind_tree(&mut self, source: InodeId, at: InodeId) {
        let top = self.bind(source, at);
        self.bind_below(source, top);
    }

    /// Binds the stored filesystems mounted under `source` at the same places in `top`, a
    /// mount of `source` made just now. Each mount that has a copy is returned with the copy.
    fn bind_below(&mut self, source: InodeId, top: MountId) -> Vec<(MountId, MountId)> {
        let before = self.mounts.len() - 1;
        // Each mount that has a copy, with the copy.
        let mut copies = vec![(source.mount, top)];
        loop {
            let next = (0..before).find_map(|at| {
                let id = MountId(u32::try_from(at).expect("few mounts"));
                let mount = &self.mounts[at];
                let (point, root) = (mount.mountpoint?, mount.root.inode()?);
                if copies.iter().any(|(copied, _)| *copied == id) {
                    return None;
                }
                let (_, copy) = copies.iter().find(|(copied, _)| *copied == point.mount)?;
                let inside = point.mount != source.mount || self.is_under(point, source);
                inside.then_some((id, root, *copy, point.ino))
            });
            let Some((id, root, copy, ino)) = next else {
                break;
            };
            let made = self.bind(root, InodeId { mount: copy, ino });
            copies.push((id, made));
        }
        copies
    }

    /// Whether the directory `dir` is `ancestor` or below it, in one mount.
    fn is_under(&self, dir: InodeId, ancestor: InodeId) -> bool {
        let root = self.mounts[index(dir.mount)].root;
        let mut at = dir;
        loop {
            if at == ancestor {
                return true;
            }
            if Vnode::Inode(at) == root || at.ino == Ino::ROOT {
                return false;
            }
            at = self.mem_parent(at);
        }
    }

    /// Moves the mount whose root is `root` onto the directory `at`, as `MS_MOVE` asks.
    ///
    /// # Errors
    /// `EINVAL` when `root` is not the root of a mount put there by `mount`, or `at` is in
    /// that mount.
    pub(crate) fn move_mount(&mut self, root: Vnode, at: InodeId) -> Result<(), Errno> {
        let old = self.covers(root).ok_or(Errno::EINVAL)?;
        if self.is_locked(old) {
            return Err(Errno::EINVAL);
        }
        let id = self.mount_of(root);
        if !self.mounts[index(id)].added || at.mount == id {
            return Err(Errno::EINVAL);
        }
        self.acquire(Vnode::Inode(at));
        self.covered.remove(&old);
        self.release(Vnode::Inode(old));
        self.covered.insert(at, id);
        self.mounts[index(id)].mountpoint = Some(at);
        Ok(())
    }

    fn store(&self, mount: MountId) -> &dyn FileStore {
        let mount = self.owner(mount);
        self.mounts[index(mount)]
            .store
            .as_ref()
            .map(|store| store.0.as_ref())
            .expect("stored inodes live on stored mounts")
    }

    fn store_mut(&mut self, mount: MountId) -> &mut dyn FileStore {
        let mount = self.owner(mount);
        self.mounts[index(mount)]
            .store
            .as_mut()
            .map(|store| store.0.as_mut())
            .expect("stored inodes live on stored mounts")
    }

    /// Whether the inode still exists: named by an entry or held.
    pub(crate) fn exists(&self, id: InodeId) -> bool {
        self.store(id.mount).attr(id.ino).is_ok()
    }

    pub(crate) fn inode_attr(&self, id: InodeId) -> Attr {
        let stored = self
            .store(id.mount)
            .attr(id.ino)
            .unwrap_or_else(|_| panic!("inode {id:?} is referenced but missing"));
        let kind = FileType::stored(stored.kind);
        let blocks = match kind {
            FileType::Symlink if stored.size < INLINE_SYMLINK => 0,
            FileType::Regular | FileType::Symlink => stored.size.div_ceil(4096) * 8,
            FileType::Directory
            | FileType::CharDev
            | FileType::BlockDev
            | FileType::Fifo
            | FileType::Socket
            | FileType::Anon => 0,
        };
        Attr {
            kind,
            perm: stored.perm,
            uid: stored.uid,
            gid: stored.gid,
            nlink: stored.nlink,
            size: stored.size,
            blocks,
            blksize: 4096,
            rdev: DevNumber::decode(stored.rdev),
            ino: id.as_u64(),
            mount: id.mount,
            atime: kernel_time(stored.atime),
            mtime: kernel_time(stored.mtime),
            ctime: kernel_time(stored.ctime),
            btime: kernel_time(stored.btime),
        }
    }

    pub(crate) fn is_dir(&self, id: InodeId) -> bool {
        self.inode_attr(id).is_dir()
    }

    /// Keeps a node alive for an open file or a working directory.
    pub(crate) fn acquire(&mut self, node: Vnode) {
        match node {
            Vnode::Inode(id) => {
                self.store_mut(id.mount)
                    .retain(id.ino)
                    .expect("a held inode exists");
                self.mounts[index(id.mount)].held += 1;
            }
            Vnode::Anon(anon) => self.acquire_anon(anon),
            Vnode::Proc(_) => {}
        }
    }

    /// Drops a reference taken with [`Vfs::acquire`].
    pub(crate) fn release(&mut self, node: Vnode) {
        match node {
            Vnode::Inode(id) => {
                let freed = self
                    .store_mut(id.mount)
                    .release(id.ino)
                    .expect("a released inode was held");
                let held = &mut self.mounts[index(id.mount)].held;
                *held = held.saturating_sub(1);
                self.reap(self.owner(id.mount), freed);
            }
            Vnode::Anon(anon) => self.release_anon(anon),
            Vnode::Proc(_) => {}
        }
    }

    /// The inode behind a stored node; `/proc` nodes refuse changes with `EACCES`.
    pub(crate) fn stored(node: Vnode) -> Result<InodeId, Errno> {
        node.inode().ok_or(Errno::EACCES)
    }

    /// The directory above `node`: `..` of a directory, and for a file, which another may be
    /// mounted on, the first one that has a name for it.
    pub(crate) fn mem_parent(&self, node: InodeId) -> InodeId {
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
        let ino = self.store(dir.mount).lookup(dir.ino, name).ok()?;
        Some(InodeId {
            mount: dir.mount,
            ino,
        })
    }

    /// Whether the directory `dir` has no entries.
    pub(crate) fn dir_is_empty(&self, dir: InodeId) -> bool {
        self.store(dir.mount)
            .read_dir(dir.ino, None, 1)
            .is_ok_and(|entries| entries.is_empty())
    }

    /// A symlink's target, or `None` for any other inode.
    pub(crate) fn symlink_target(&self, id: InodeId) -> Option<Vec<u8>> {
        self.store(id.mount).readlink(id.ino).ok()
    }

    /// Every entry naming `id`, as `(directory, name)`.
    pub(crate) fn links(&self, id: InodeId) -> Vec<(InodeId, Vec<u8>)> {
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
        self.notify_name(parent, &name, inotify::IN_CREATE | isdir, 0);
        Ok(InodeId {
            mount: parent.mount,
            ino,
        })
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
        self.mounts[index(dir.mount)].held += 1;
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
        if self.exists(id) && self.links(id).is_empty() {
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
        let id = self.entry(parent, name).ok_or(Errno::ENOENT)?;
        let isdir = self.isdir(id);
        let store = self.store_mut(parent.mount);
        let freed = if isdir == 0 {
            store.unlink(parent.ino, name, stored_time(now))
        } else {
            store.rmdir(parent.ino, name, stored_time(now))
        }
        .map_err(store_errno)?;
        self.remember_last_link(id, (parent, name));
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
        let id = self.entry(old_parent, old_name).ok_or(Errno::ENOENT)?;
        let target = self
            .entry(new_parent, &new_name)
            .map(|target| (target, self.isdir(target)));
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
        if let Some((target, _)) = target {
            self.remember_last_link(target, (new_parent, &new_name));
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
        let old = self.entry(old_parent, old_name).ok_or(Errno::ENOENT)?;
        let new = self.entry(new_parent, new_name).ok_or(Errno::ENOENT)?;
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

    /// Reads file bytes at `off`; zero at or past the end.
    ///
    /// # Errors
    /// `EIO` when the device fails.
    pub(crate) fn read(&mut self, id: InodeId, off: u64, buf: &mut [u8]) -> Result<usize, Errno> {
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
        self.store_mut(id.mount)
            .write(id.ino, off, data, stored_time(now))
            .map_err(store_errno)
    }

    /// Cuts or zero-extends a file to `len` bytes and stamps `mtime` and `ctime`.
    ///
    /// # Errors
    /// `ENOSPC` when memory cannot hold the bytes.
    pub(crate) fn truncate(&mut self, id: InodeId, len: u64, now: Timespec) -> Result<(), Errno> {
        self.require_writable_mount(Vnode::Inode(id))?;
        if let Some(seals) = self.seals.get(&self.canon(id)).copied() {
            let size = self.inode_attr(id).size;
            if (len < size && seals & crate::abi::fcntl::F_SEAL_SHRINK != 0)
                || (len > size && seals & crate::abi::fcntl::F_SEAL_GROW != 0)
            {
                return Err(Errno::EPERM);
            }
        }
        self.store_mut(id.mount)
            .truncate(id.ino, len, stored_time(now))
            .map_err(store_errno)
    }

    /// The [`flag`]s of `id`.
    pub(crate) fn flags(&self, id: InodeId) -> u32 {
        self.flags.get(&self.canon(id)).copied().unwrap_or(0)
    }

    pub(crate) fn set_flags(&mut self, id: InodeId, flags: u32) {
        let id = self.canon(id);
        if flags == 0 {
            self.flags.remove(&id);
        } else {
            self.flags.insert(id, flags);
        }
    }

    /// Refuses a change of `node` that one of the flags `against` forbids, root's too.
    pub(crate) fn require_unflagged(&self, node: Vnode, against: u32) -> Result<(), Errno> {
        match node {
            Vnode::Inode(id) if self.flags(id) & against != 0 => Err(Errno::EPERM),
            _ => Ok(()),
        }
    }

    /// Changes the attributes `set` names and stamps `ctime`.
    pub(crate) fn set_attr(&mut self, id: InodeId, set: SetAttr, now: Timespec) {
        self.store_mut(id.mount)
            .set_attr(id.ino, set, stored_time(now))
            .expect("setting attributes of a live inode is in memory");
    }

    /// Bytes stored in regular files and symlinks of one mount.
    pub(crate) fn used_bytes(&self, mount: MountId) -> u64 {
        self.store(mount).usage().bytes
    }

    /// Inodes of one mount.
    pub(crate) fn inode_count(&self, mount: MountId) -> u64 {
        self.store(mount).usage().inodes
    }

    /// Makes every change to the filesystems the host stores durable.
    ///
    /// # Errors
    /// `EIO` when the device fails.
    pub(crate) fn commit(&mut self) -> Result<(), Errno> {
        self.persistent().commit().map_err(store_errno)
    }

    /// Whether the filesystems the host stores hold changes not yet durable.
    pub(crate) fn uncommitted(&self) -> bool {
        self.store(Self::ROOT_MOUNT).dirty()
    }

    /// Commits, then runs one bounded step of the store's upkeep; `true` when more remains.
    ///
    /// # Errors
    /// `EIO` when the device fails.
    pub(crate) fn maintain(&mut self) -> Result<bool, Errno> {
        Ok(self.persistent().maintain().map_err(store_errno)?.more)
    }

    fn persistent(&mut self) -> &mut dyn FileStore {
        self.store_mut(Self::ROOT_MOUNT)
    }
}

fn index(id: MountId) -> usize {
    usize::try_from(id.0).expect("u32 fits in usize")
}

/// Read-only view for resolving paths as one process: the namespace plus the process table
/// that `/proc` shows.
#[derive(Clone)]
pub(crate) struct Walker<'a> {
    pub(crate) vfs: &'a Vfs,
    pub(crate) tasks: &'a Tasks,
    pub(crate) pid: Pid,
    pub(crate) cred: Cred,
    /// Where `/` is for the process: `..` does not go above it.
    pub(crate) root: Vnode,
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
        if want & MAY_WRITE != 0
            && let Vnode::Proc(proc) = node
            && proc.is_setting()
        {
            return Some(self.cred.uid) == self.cred.root()
                && self.owns_setting(proc)
                && proc.changes().is_some();
        }
        self.attr(node).permits(&self.cred, want)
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
            Vnode::Proc(node) => self.proc_entry(node, name).map(Vnode::Proc),
            Vnode::Anon(_) => None,
        }
    }

    /// The parent directory, crossing up out of a mount root; the process's root is its own.
    /// The mountpoint a mount root covers. `/proc` and `/sys` may be on several directories:
    /// the one under the root of this walk is meant, so `..` does not leave a `chroot`.
    fn covers(&self, node: Vnode) -> Option<InodeId> {
        let first = self.vfs.covers(node)?;
        if !matches!(node, Vnode::Proc(_)) {
            return Some(first);
        }
        let points = self.vfs.mountpoints(node);
        if points.len() < 2 {
            return Some(first);
        }
        let inside = points
            .iter()
            .find(|point| self.is_inside(Vnode::Inode(**point)));
        Some(inside.copied().unwrap_or(first))
    }

    /// Whether `node` is at or below the root of this walk.
    pub(crate) fn is_inside(&self, node: Vnode) -> bool {
        let mut at = node;
        loop {
            if at == self.root {
                return true;
            }
            if at == self.vfs.root() {
                return false;
            }
            if let Some(mountpoint) = self.vfs.covers(at) {
                at = Vnode::Inode(mountpoint);
                continue;
            }
            if self.vfs.is_top(at) {
                return false;
            }
            let Vnode::Inode(id) = at else {
                return false;
            };
            let parent = self.vfs.mem_parent(id);
            if parent == id {
                return false;
            }
            at = Vnode::Inode(parent);
        }
    }

    pub(crate) fn parent_of(&self, dir: Vnode) -> Vnode {
        if dir == self.root {
            return dir;
        }
        if let Some(mountpoint) = self.covers(dir) {
            return self.parent_of(Vnode::Inode(mountpoint));
        }
        if self.vfs.is_top(dir) {
            return dir;
        }
        match dir {
            Vnode::Inode(id) => Vnode::Inode(self.vfs.mem_parent(id)),
            Vnode::Proc(node) => Vnode::Proc(self.proc_parent(node)),
            Vnode::Anon(_) => dir,
        }
    }

    pub(crate) fn link(&self, node: Vnode) -> Option<Result<Link, Errno>> {
        match node {
            Vnode::Inode(id) => self
                .vfs
                .symlink_target(id)
                .map(|target| Ok(Link::Path(target))),
            Vnode::Proc(node) => self.proc_link(node),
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
            Last::DotDot => (self.parent_of(parent.dir), None),
            Last::Name(name) => {
                let child = self.entry(parent.dir, name).ok_or(Errno::ENOENT)?;
                match self.link(child) {
                    Some(link) if follow == Follow::Yes || parent.trailing_slash => {
                        *hops += 1;
                        if *hops > MAX_SYMLINKS {
                            return Err(Errno::ELOOP);
                        }
                        match link? {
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
                    Some(_) | None => (self.vfs.cross(child), Some(parent.dir)),
                }
            }
        };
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
            Vnode::Proc(node) => self.parent_of(Vnode::Proc(node)),
        };
        let mut entries = vec![dot(b".", dir), dot(b"..", parent)];
        match dir {
            Vnode::Inode(id) => {
                let stored = self
                    .vfs
                    .store(id.mount)
                    .read_dir(id.ino, None, usize::MAX)
                    .expect("listing a directory");
                entries.extend(stored.into_iter().map(|entry| DirEntry {
                    name: entry.name,
                    ino: entry.ino.0,
                    kind: FileType::stored(entry.kind),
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
        // A node outside the process's root is named from the root of the namespace.
        while current != self.root && current != self.vfs.root() {
            if let Some(mountpoint) = self.covers(current) {
                current = Vnode::Inode(mountpoint);
                continue;
            }
            if self.vfs.is_top(current) {
                break;
            }
            match current {
                Vnode::Inode(id) => {
                    let (parent, name) =
                        self.vfs.links(id).into_iter().next().ok_or(Errno::ENOENT)?;
                    parts.push(name);
                    current = Vnode::Inode(parent);
                }
                Vnode::Proc(proc) => {
                    parts.push(self.proc_name(proc));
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

    fn boot() -> Vfs {
        Vfs::new(NOW, Box::new(MemStore::new()), Box::new(MemStore::new()))
            .expect("seeding memory succeeds")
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
