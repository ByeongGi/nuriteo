use std::collections::BTreeMap;

use crate::device::DeviceError;
use crate::pool::Pool;

/// Extended attributes: the value of each by its whole name.
pub type Xattrs = BTreeMap<Vec<u8>, Vec<u8>>;

/// Identifies an inode. Numbers are never reused within one store.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Ino(pub u64);

impl Ino {
    /// The root directory of every store.
    pub const ROOT: Self = Self(1);
}

/// A wall-clock time as `stat` reports it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Timespec {
    /// Seconds since the Unix epoch.
    pub sec: i64,
    /// Nanoseconds within the second, below 1e9.
    pub nsec: u32,
}

/// The type of an inode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FileKind {
    /// A regular file.
    Regular,
    /// A directory.
    Directory,
    /// A symbolic link.
    Symlink,
    /// A character device node.
    CharDev,
    /// A block device node.
    BlockDev,
    /// A named pipe.
    Fifo,
    /// A Unix socket node.
    Socket,
}

/// What [`FileStore::create`] makes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NodeKind {
    /// An empty regular file.
    Regular,
    /// An empty directory.
    Directory,
    /// A symbolic link holding this target text.
    Symlink(Vec<u8>),
    /// A character device with this encoded device number.
    CharDev(u64),
    /// A block device with this encoded device number.
    BlockDev(u64),
    /// A named pipe.
    Fifo,
    /// A Unix socket node.
    Socket,
}

impl NodeKind {
    /// The file type this node gets.
    #[must_use]
    pub fn file_kind(&self) -> FileKind {
        match self {
            Self::Regular => FileKind::Regular,
            Self::Directory => FileKind::Directory,
            Self::Symlink(_) => FileKind::Symlink,
            Self::CharDev(_) => FileKind::CharDev,
            Self::BlockDev(_) => FileKind::BlockDev,
            Self::Fifo => FileKind::Fifo,
            Self::Socket => FileKind::Socket,
        }
    }
}

/// A new inode's type and ownership.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewInode {
    /// What to create.
    pub kind: NodeKind,
    /// Permission bits, masked to `0o7777`.
    pub perm: u32,
    /// Owner.
    pub uid: u32,
    /// Group.
    pub gid: u32,
}

/// Everything `stat` reads from an inode, except what the kernel derives (`ino`, `dev`, blocks).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Attr {
    /// The file type.
    pub kind: FileKind,
    /// Permission bits (`0o7777`).
    pub perm: u32,
    /// Owner.
    pub uid: u32,
    /// Group.
    pub gid: u32,
    /// Directory entries naming this inode; a directory counts `.` and each child's `..`.
    pub nlink: u32,
    /// Bytes for files and symlinks; 20 bytes per entry plus two for directories, as tmpfs reports.
    pub size: u64,
    /// The device number of a device node, zero otherwise.
    pub rdev: u64,
    /// Last access, changed only through [`FileStore::set_attr`].
    pub atime: Timespec,
    /// Last data or entry change.
    pub mtime: Timespec,
    /// Last inode change.
    pub ctime: Timespec,
    /// Creation.
    pub btime: Timespec,
}

/// The attributes [`FileStore::set_attr`] changes; `None` keeps the current value. `ctime`
/// always becomes the call's `now`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SetAttr {
    /// New permission bits.
    pub perm: Option<u32>,
    /// New owner.
    pub uid: Option<u32>,
    /// New group.
    pub gid: Option<u32>,
    /// New access time; the kernel resolves `UTIME_NOW` before calling.
    pub atime: Option<Timespec>,
    /// New modification time.
    pub mtime: Option<Timespec>,
}

/// How [`FileStore::rename`] treats an existing target, as `renameat2` flags select.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RenameMode {
    /// Replace the target (plain `rename`).
    Replace,
    /// Fail with [`Error::Exists`] if the target exists (`RENAME_NOREPLACE`).
    NoReplace,
    /// Swap two existing entries (`RENAME_EXCHANGE`).
    Exchange,
}

/// One directory entry, in name order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirEntry {
    /// The entry's name.
    pub name: Vec<u8>,
    /// The inode it names.
    pub ino: Ino,
    /// That inode's type.
    pub kind: FileKind,
}

/// Why a store operation failed. The first group maps one to one onto an errno; the rest are
/// storage failures the kernel reports as `EIO`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// `ENOENT`: a name or inode does not exist, or the parent was removed.
    NotFound,
    /// `EEXIST`: the name is taken.
    Exists,
    /// `ENOTDIR`: a directory was required.
    NotDir,
    /// `EISDIR`: a non-directory was required.
    IsDir,
    /// `ENOTEMPTY`: the directory has entries.
    NotEmpty,
    /// `EINVAL`: an invalid name, or a directory moved into itself.
    Invalid,
    /// `ENAMETOOLONG`: a name longer than 255 bytes.
    NameTooLong,
    /// `EPERM`: hard link to a directory.
    NotPermitted,
    /// `ENOSPC`: memory or the device ran out of room for file bytes.
    NoSpace,
    /// `EROFS`: nothing is written to this store.
    ReadOnly,
    /// `EMLINK`: a file or directory has as many names as the format can count.
    TooManyLinks,
    /// `EFBIG`: the format has no number for a block that far into a file.
    TooLarge,
    /// `EOPNOTSUPP`: the format has no way to say this.
    Unsupported,
    /// `EUCLEAN`: a journal has changes to replay first.
    Unreplayed,
    /// The device failed.
    Device(DeviceError),
    /// What keeps the files is a program, which answered with this errno.
    Server(i32),
    /// Stored bytes inside the committed region fail a check.
    Corrupt(String),
    /// A stored file was written by an unsupported format version.
    Version {
        /// The kind of file (`superblock`, `checkpoint`, `journal`, `pack`).
        file: &'static str,
        /// The version found.
        found: u32,
        /// The version this build reads.
        supported: u32,
    },
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotFound => f.write_str("no such file or directory"),
            Self::Exists => f.write_str("file exists"),
            Self::NotDir => f.write_str("not a directory"),
            Self::IsDir => f.write_str("is a directory"),
            Self::NotEmpty => f.write_str("directory not empty"),
            Self::Invalid => f.write_str("invalid argument"),
            Self::NameTooLong => f.write_str("file name too long"),
            Self::NotPermitted => f.write_str("operation not permitted"),
            Self::NoSpace => f.write_str("no space left on device"),
            Self::ReadOnly => f.write_str("read-only file system"),
            Self::TooManyLinks => f.write_str("too many links"),
            Self::TooLarge => f.write_str("file too large"),
            Self::Unsupported => f.write_str("operation not supported"),
            Self::Unreplayed => f.write_str("a journal has changes to replay"),
            Self::Device(err) => write!(f, "storage device failed: {err}"),
            Self::Server(errno) => write!(f, "filesystem server answered with errno {errno}"),
            Self::Corrupt(what) => write!(f, "storage is corrupt: {what}"),
            Self::Version {
                file,
                found,
                supported,
            } => write!(
                f,
                "{file} has format version {found}; this build reads version {supported}"
            ),
        }
    }
}

impl std::error::Error for Error {}

impl From<DeviceError> for Error {
    fn from(err: DeviceError) -> Self {
        Self::Device(err)
    }
}

/// What a file is stored by: a block all of whose bytes are in a hole is not stored.
pub const BLOCK: u64 = 4096;

/// What [`FileStore::seek`] looks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Seek {
    /// Bytes that were written (`SEEK_DATA`).
    Data,
    /// A hole, as the end of every file is (`SEEK_HOLE`).
    Hole,
}

/// Bytes and inodes a filesystem holds, as `statfs` reports them.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Usage {
    /// Bytes stored of regular files and symlinks, which the holes of files are not.
    pub bytes: u64,
    /// Inodes, unlinked ones still held included. A filesystem in memory counts what takes the
    /// room of one as one too: each name of a file after its first, and extended attributes.
    pub inodes: u64,
}

/// What a filesystem in memory holds at most; `None` is as much as there is memory for.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Limits {
    /// Blocks of [`BLOCK`] bytes, of files and long symlinks.
    pub blocks: Option<u64>,
    /// Inodes, as [`Usage::inodes`] counts them.
    pub inodes: Option<u64>,
}

/// The room of a filesystem on a device, as `statfs` reports it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Space {
    /// The size of a block, which the blocks here are counted in.
    pub block: u64,
    /// The blocks there are for files.
    pub blocks: u64,
    /// Those that are free.
    pub free: u64,
    /// Those that are free and not kept for the superuser.
    pub available: u64,
    /// The inodes there are.
    pub inodes: u64,
    /// Those that are free.
    pub free_inodes: u64,
}

/// What of an image has to be written to the device it is on.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Unwritten {
    /// Bytes, each with where they go.
    pub pieces: Vec<(u64, Vec<u8>)>,
    /// When the newest of the changes was made.
    pub newest: Timespec,
}

/// What one [`FileStore::maintain`] did.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Maintenance {
    /// A commit ran.
    pub committed: bool,
    /// A checkpoint ran.
    pub checkpointed: bool,
    /// This many packs were compacted.
    pub compacted: usize,
    /// Another call has work to do: more packs passed the compaction threshold.
    pub more: bool,
}

/// The inode-level filesystem the kernel's VFS drives. Path walking, permissions, open file
/// descriptions, and errno selection beyond [`Error`] stay in the kernel.
///
/// Every mutation takes the kernel's `now` so replay reproduces times exactly.
pub trait FileStore {
    /// Reads an inode's attributes.
    ///
    /// # Errors
    /// [`Error::NotFound`] for an unknown inode.
    fn attr(&self, ino: Ino) -> Result<Attr, Error>;

    /// Finds `name` in the directory `dir`.
    ///
    /// # Errors
    /// [`Error::NotFound`] or [`Error::NotDir`].
    fn lookup(&self, dir: Ino, name: &[u8]) -> Result<Ino, Error>;

    /// Returns the directory holding `dir`'s `..`; the root is its own parent.
    ///
    /// # Errors
    /// [`Error::NotFound`] or [`Error::NotDir`].
    fn parent(&self, dir: Ino) -> Result<Ino, Error>;

    /// Lists up to `max` entries of `dir` whose names sort after `after`.
    ///
    /// # Errors
    /// [`Error::NotFound`] or [`Error::NotDir`].
    fn read_dir(&self, dir: Ino, after: Option<&[u8]>, max: usize) -> Result<Vec<DirEntry>, Error>;

    /// Every entry naming `ino`, as `(directory, name)` in directory then name order; none for
    /// the root or an inode no entry names.
    ///
    /// # Errors
    /// [`Error::NotFound`].
    fn links(&self, ino: Ino) -> Result<Vec<(Ino, Vec<u8>)>, Error>;

    /// Returns a symlink's target.
    ///
    /// # Errors
    /// [`Error::NotFound`], or [`Error::Invalid`] for a non-symlink.
    fn readlink(&self, ino: Ino) -> Result<Vec<u8>, Error>;

    /// The extended attributes an image has for `ino`, each with its whole name. Those of a
    /// filesystem that is written are the kernel's to keep.
    ///
    /// # Errors
    /// [`Error::NotFound`], or [`Error::Corrupt`].
    fn xattrs(&self, _ino: Ino) -> Result<Xattrs, Error> {
        Ok(Xattrs::new())
    }

    /// Whether the store keeps extended attributes itself, which [`FileStore::set_xattrs`] sets.
    fn keeps_xattrs(&self) -> bool {
        false
    }

    /// Makes `all` the extended attributes of `ino`, in a store that keeps them.
    ///
    /// # Errors
    /// [`Error::NoSpace`] when they do not fit, and the old ones stay; [`Error::NotFound`].
    fn set_xattrs(&mut self, _ino: Ino, _all: &Xattrs) -> Result<(), Error> {
        Err(Error::Unsupported)
    }

    /// The flags of `ino` as `chattr` names them (`FS_*_FL`), of a store that keeps them.
    fn flags(&self, _ino: Ino) -> Option<u32> {
        None
    }

    /// Makes `flags` the flags of `ino`, in a store that keeps them. What a program may only read
    /// stays as it is.
    ///
    /// # Errors
    /// [`Error::Unsupported`] for a flag the store does not have or cannot change, or that a
    /// file of this kind has not.
    fn set_flags(&mut self, _ino: Ino, _flags: u32, _now: Timespec) -> Result<(), Error> {
        Err(Error::Unsupported)
    }

    /// Creates `name` in `parent`.
    ///
    /// # Errors
    /// [`Error::Exists`], [`Error::NotFound`] for a removed parent, name errors.
    fn create(
        &mut self,
        parent: Ino,
        name: &[u8],
        node: NewInode,
        now: Timespec,
    ) -> Result<Ino, Error>;

    /// Makes an unnamed regular file on `dir`'s filesystem, as `O_TMPFILE` does: `nlink` zero,
    /// held once by the caller, who drops that hold with [`FileStore::release`]. Unless
    /// [`FileStore::link`] names it first, its last release frees it, and a reopened store never
    /// holds it. `linkable` false refuses that link, as `O_EXCL` asks.
    ///
    /// # Errors
    /// [`Error::NotFound`], [`Error::NotDir`], or [`Error::Invalid`] for a non-regular `node`.
    fn tmpfile(
        &mut self,
        dir: Ino,
        node: NewInode,
        linkable: bool,
        now: Timespec,
    ) -> Result<Ino, Error>;

    /// Adds a hard link `name` in `parent` to the non-directory `ino`.
    ///
    /// # Errors
    /// [`Error::NotPermitted`] for a directory, [`Error::NotFound`] for an unlinked inode other
    /// than a linkable [`FileStore::tmpfile`], [`Error::Exists`].
    fn link(&mut self, parent: Ino, name: &[u8], ino: Ino, now: Timespec) -> Result<(), Error>;

    /// Removes the non-directory entry `name`; returns the inodes that freed.
    ///
    /// # Errors
    /// [`Error::NotFound`], [`Error::IsDir`].
    fn unlink(&mut self, parent: Ino, name: &[u8], now: Timespec) -> Result<Vec<Ino>, Error>;

    /// Removes the empty directory `name`; returns the inodes that freed.
    ///
    /// # Errors
    /// [`Error::NotFound`], [`Error::NotDir`], [`Error::NotEmpty`].
    fn rmdir(&mut self, parent: Ino, name: &[u8], now: Timespec) -> Result<Vec<Ino>, Error>;

    /// Moves or swaps an entry in one step, with `renameat2` rules; returns the inodes that
    /// freed: a replaced target no one holds.
    ///
    /// # Errors
    /// [`Error::NotFound`], [`Error::Exists`], [`Error::IsDir`], [`Error::NotDir`],
    /// [`Error::NotEmpty`], [`Error::Invalid`] for a directory moved below itself.
    fn rename(
        &mut self,
        from_parent: Ino,
        from_name: &[u8],
        to_parent: Ino,
        to_name: &[u8],
        mode: RenameMode,
        now: Timespec,
    ) -> Result<Vec<Ino>, Error>;

    /// Changes attributes and sets `ctime` to `now`.
    ///
    /// # Errors
    /// [`Error::NotFound`].
    fn set_attr(&mut self, ino: Ino, set: SetAttr, now: Timespec) -> Result<(), Error>;

    /// Reads file bytes at `off`; returns the count, zero at or past the end. Holes read as zeros.
    ///
    /// # Errors
    /// [`Error::NotFound`], [`Error::IsDir`] for a non-file, storage errors.
    fn read(&mut self, ino: Ino, off: u64, buf: &mut [u8]) -> Result<usize, Error>;

    /// Writes all of `data` at `off`, growing the file, and sets `mtime` and `ctime` to `now`.
    /// An empty `data` changes nothing.
    ///
    /// # Errors
    /// [`Error::NotFound`], [`Error::IsDir`] for a non-file, storage errors.
    fn write(&mut self, ino: Ino, off: u64, data: &[u8], now: Timespec) -> Result<(), Error>;

    /// Sets a file's size, cutting or zero-extending, and sets `mtime` and `ctime` to `now`.
    ///
    /// # Errors
    /// [`Error::NotFound`], [`Error::IsDir`] for a non-file, storage errors.
    fn truncate(&mut self, ino: Ino, len: u64, now: Timespec) -> Result<(), Error>;

    /// The bytes of the [`BLOCK`]s that are stored of a file.
    ///
    /// # Errors
    /// [`Error::NotFound`], [`Error::IsDir`] for a non-file.
    fn stored(&self, ino: Ino) -> Result<u64, Error> {
        Ok(self.attr(ino)?.size.next_multiple_of(BLOCK))
    }

    /// Where the data, or the hole, at or after `off` starts; `None` when `off` is not inside
    /// the file, or only a hole follows it.
    ///
    /// # Errors
    /// [`Error::NotFound`], [`Error::IsDir`] for a non-file.
    fn seek(&self, ino: Ino, off: u64, what: Seek) -> Result<Option<u64>, Error> {
        let size = self.attr(ino)?.size;
        Ok((off < size).then_some(match what {
            Seek::Data => off,
            Seek::Hole => size,
        }))
    }

    /// Makes `len` bytes at `off` read as zeros and stores no block that lies inside them, and
    /// sets `mtime` and `ctime` to `now`. The size stays.
    ///
    /// # Errors
    /// [`Error::NotFound`], [`Error::IsDir`] for a non-file, storage errors.
    fn punch(&mut self, ino: Ino, off: u64, len: u64, now: Timespec) -> Result<(), Error>;

    /// Takes the room of `len` bytes at `off` now, past the end of the file too, so that writing
    /// them does not run out of it. They read as before, and the size stays. A store that writes
    /// what is overwritten to another place has nothing to take, and does nothing.
    ///
    /// # Errors
    /// [`Error::NotFound`], [`Error::IsDir`] for a non-file, [`Error::NoSpace`].
    fn reserve(&mut self, _ino: Ino, _off: u64, _len: u64) -> Result<(), Error> {
        Ok(())
    }

    /// How many of `len` bytes at `off` there is room to write: fewer where the filesystem ends
    /// before them. The device of a store that has one says so itself when it is written.
    ///
    /// # Errors
    /// [`Error::NotFound`], [`Error::IsDir`] for a non-file.
    fn room(&self, _ino: Ino, _off: u64, len: usize) -> Result<usize, Error> {
        Ok(len)
    }

    /// Takes the memory for what it holds from `pool` from now on, where it holds its files in
    /// memory.
    fn share(&mut self, _pool: &Pool) {}

    /// What it holds at most, for a store in memory.
    fn limits(&self) -> Option<Limits> {
        None
    }

    /// Sets what it holds at most. One that had no limit gets none, as its files were made
    /// without being counted on Linux.
    ///
    /// # Errors
    /// [`Error::Invalid`] when it holds more already, had no such limit, or takes none.
    fn set_limits(&mut self, _limits: Limits) -> Result<(), Error> {
        Err(Error::Invalid)
    }

    /// The extended attributes of its files, which the kernel keeps, take `new` bytes where
    /// they took `old`.
    ///
    /// # Errors
    /// [`Error::NoSpace`] when they have no room, and nothing is noted.
    fn note_xattrs(&mut self, _old: u64, _new: u64) -> Result<(), Error> {
        Ok(())
    }

    /// Notes that the kernel holds `ino` open; an unlinked inode lives until its last release.
    ///
    /// # Errors
    /// [`Error::NotFound`].
    fn retain(&mut self, ino: Ino) -> Result<(), Error>;

    /// Drops one [`FileStore::retain`]; frees the inode once no entry and no holder remain, and
    /// a freed removed directory releases the parent its `..` held. Returns the inodes that freed.
    ///
    /// # Errors
    /// [`Error::NotFound`].
    fn release(&mut self, ino: Ino) -> Result<Vec<Ino>, Error>;

    /// Bytes and inodes held now.
    fn usage(&self) -> Usage;

    /// The room there is, for a store on a device with an end.
    fn space(&self) -> Option<Space> {
        None
    }

    /// Lets an image be written from now on.
    ///
    /// # Errors
    /// [`Error::ReadOnly`] for an image with something that is only read, [`Error::Unreplayed`],
    /// [`Error::Corrupt`].
    fn begin_writing(&mut self, _now: Timespec) -> Result<(), Error> {
        Err(Error::ReadOnly)
    }

    /// Ends the writing of an image: what is left in [`FileStore::unwritten`] marks it as one
    /// that was unmounted.
    ///
    /// # Errors
    /// [`Error::Corrupt`].
    fn end_writing(&mut self) -> Result<(), Error> {
        Ok(())
    }

    /// What of an image changed and has to be written to its device, as of the last
    /// [`FileStore::commit`].
    fn unwritten(&self) -> Unwritten {
        Unwritten::default()
    }

    /// Notes that all of [`FileStore::unwritten`] is on the device.
    fn was_written(&mut self) {}

    /// Makes every change so far durable (`fsync`, `syncfs`, exit).
    ///
    /// # Errors
    /// Storage errors.
    fn commit(&mut self) -> Result<(), Error>;

    /// Whether some change is not yet durable.
    fn dirty(&self) -> bool {
        false
    }

    /// Commits, then runs at most one bounded step of upkeep: a checkpoint once the journal
    /// passed its threshold, else the compaction of one pack.
    ///
    /// # Errors
    /// Storage errors.
    fn maintain(&mut self) -> Result<Maintenance, Error> {
        Ok(Maintenance::default())
    }
}
