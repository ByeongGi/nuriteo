//! The FUSE protocol as `linux/fuse.h` has it: the numbers, and the structs both sides send.

use system_storage::{Attr, FileKind, Timespec as Stored};

use crate::abi::{Errno, mode};
use crate::task::userns::{IdKind, UserNsRef};

/// The version spoken here. A server of a later minor speaks this one; one of an earlier has
/// [`OLDEST_MINOR`] at least.
pub(super) const MAJOR: u32 = 7;
pub(super) const MINOR: u32 = 31;
/// The structs have been as they are here since.
pub(super) const OLDEST_MINOR: u32 = 12;
/// From here on many inodes are forgotten at once.
pub(super) const BATCH_MINOR: u32 = 16;

pub(super) const PAGE: usize = 4096;
/// `sizeof(struct fuse_in_header)`, `fuse_out_header` and `fuse_entry_out`.
pub(super) const IN_HEADER: usize = 40;
pub(super) const OUT_HEADER: usize = 16;
pub(super) const ENTRY: usize = 128;
pub(super) const ATTR: usize = 88;
pub(super) const ATTR_OUT: usize = 16 + ATTR;
pub(super) const OPEN_OUT: usize = 16;
pub(super) const WRITE_IN: usize = 40;
/// `FUSE_MIN_READ_BUFFER`.
pub(super) const MIN_READ_BUFFER: usize = 8192;
/// `FUSE_ROOT_ID`.
pub(super) const ROOT: u64 = 1;

/// The operations.
pub(super) mod op {
    pub(crate) const LOOKUP: u32 = 1;
    pub(crate) const FORGET: u32 = 2;
    pub(crate) const GETATTR: u32 = 3;
    pub(crate) const SETATTR: u32 = 4;
    pub(crate) const READLINK: u32 = 5;
    pub(crate) const SYMLINK: u32 = 6;
    pub(crate) const MKNOD: u32 = 8;
    pub(crate) const MKDIR: u32 = 9;
    pub(crate) const UNLINK: u32 = 10;
    pub(crate) const RMDIR: u32 = 11;
    pub(crate) const RENAME: u32 = 12;
    pub(crate) const LINK: u32 = 13;
    pub(crate) const OPEN: u32 = 14;
    pub(crate) const READ: u32 = 15;
    pub(crate) const WRITE: u32 = 16;
    pub(crate) const STATFS: u32 = 17;
    pub(crate) const RELEASE: u32 = 18;
    pub(crate) const FSYNC: u32 = 20;
    pub(crate) const SETXATTR: u32 = 21;
    pub(crate) const GETXATTR: u32 = 22;
    pub(crate) const LISTXATTR: u32 = 23;
    pub(crate) const REMOVEXATTR: u32 = 24;
    pub(crate) const FLUSH: u32 = 25;
    pub(crate) const INIT: u32 = 26;
    pub(crate) const OPENDIR: u32 = 27;
    pub(crate) const READDIR: u32 = 28;
    pub(crate) const RELEASEDIR: u32 = 29;
    pub(crate) const FSYNCDIR: u32 = 30;
    pub(crate) const ACCESS: u32 = 34;
    pub(crate) const CREATE: u32 = 35;
    pub(crate) const INTERRUPT: u32 = 36;
    pub(crate) const DESTROY: u32 = 38;
    pub(crate) const BATCH_FORGET: u32 = 42;
    pub(crate) const FALLOCATE: u32 = 43;
    pub(crate) const READDIRPLUS: u32 = 44;
    pub(crate) const RENAME2: u32 = 45;
    pub(crate) const LSEEK: u32 = 46;

    /// Whether the operation changes what the server has.
    pub(crate) fn changes(op: u32) -> bool {
        matches!(
            op,
            SETATTR
                | SYMLINK
                | MKNOD
                | MKDIR
                | UNLINK
                | RMDIR
                | RENAME
                | RENAME2
                | LINK
                | WRITE
                | CREATE
                | FALLOCATE
        )
    }
}

/// What `FUSE_INIT` agrees on.
pub(super) mod init {
    pub(crate) const ASYNC_READ: u32 = 1;
    pub(crate) const ATOMIC_O_TRUNC: u32 = 1 << 3;
    pub(crate) const BIG_WRITES: u32 = 1 << 5;
    pub(crate) const DONT_MASK: u32 = 1 << 6;
    pub(crate) const SPLICE_WRITE: u32 = 1 << 7;
    pub(crate) const SPLICE_MOVE: u32 = 1 << 8;
    pub(crate) const SPLICE_READ: u32 = 1 << 9;
    pub(crate) const AUTO_INVAL_DATA: u32 = 1 << 12;
    pub(crate) const DO_READDIRPLUS: u32 = 1 << 13;
    pub(crate) const READDIRPLUS_AUTO: u32 = 1 << 14;
    pub(crate) const NO_OPEN_SUPPORT: u32 = 1 << 17;
    pub(crate) const PARALLEL_DIROPS: u32 = 1 << 18;
    pub(crate) const ABORT_ERROR: u32 = 1 << 21;
    pub(crate) const MAX_PAGES: u32 = 1 << 22;
    pub(crate) const NO_OPENDIR_SUPPORT: u32 = 1 << 24;
    /// All that is done here, and nothing that is not.
    pub(crate) const OFFERED: u32 = ASYNC_READ
        | ATOMIC_O_TRUNC
        | BIG_WRITES
        | DONT_MASK
        | SPLICE_WRITE
        | SPLICE_MOVE
        | SPLICE_READ
        | AUTO_INVAL_DATA
        | DO_READDIRPLUS
        | READDIRPLUS_AUTO
        | NO_OPEN_SUPPORT
        | PARALLEL_DIROPS
        | ABORT_ERROR
        | MAX_PAGES
        | NO_OPENDIR_SUPPORT;
}

/// What the answer to an open says of the file (`FOPEN_*`).
pub(crate) mod fopen {
    pub(crate) const DIRECT_IO: u32 = 1;
    pub(crate) const KEEP_CACHE: u32 = 2;
    pub(crate) const NONSEEKABLE: u32 = 4;
    pub(crate) const STREAM: u32 = 16;
    pub(crate) const NOFLUSH: u32 = 32;
}

/// Which fields of `struct fuse_setattr_in` count (`FATTR_*`).
pub(super) mod fattr {
    pub(crate) const MODE: u32 = 1;
    pub(crate) const UID: u32 = 1 << 1;
    pub(crate) const GID: u32 = 1 << 2;
    pub(crate) const SIZE: u32 = 1 << 3;
    pub(crate) const ATIME: u32 = 1 << 4;
    pub(crate) const MTIME: u32 = 1 << 5;
    pub(crate) const FH: u32 = 1 << 6;
    pub(crate) const ATIME_NOW: u32 = 1 << 7;
    pub(crate) const MTIME_NOW: u32 = 1 << 8;
}

/// The messages a server sends unasked (`FUSE_NOTIFY_*`).
pub(super) mod notify {
    pub(crate) const INVAL_INODE: i32 = 2;
    pub(crate) const INVAL_ENTRY: i32 = 3;
    pub(crate) const DELETE: i32 = 6;
}

/// Puts the fields of a struct one after the other.
#[derive(Debug, Default)]
pub(super) struct Body(pub(super) Vec<u8>);

impl Body {
    pub(super) fn new() -> Self {
        Self::default()
    }

    pub(super) fn int(mut self, value: u32) -> Self {
        self.0.extend_from_slice(&value.to_le_bytes());
        self
    }

    pub(super) fn long(mut self, value: u64) -> Self {
        self.0.extend_from_slice(&value.to_le_bytes());
        self
    }

    pub(super) fn bytes(mut self, bytes: &[u8]) -> Self {
        self.0.extend_from_slice(bytes);
        self
    }

    /// A name and the zero after it.
    pub(super) fn name(self, name: &[u8]) -> Self {
        let mut named = self.bytes(name);
        named.0.push(0);
        named
    }
}

pub(super) fn half(bytes: &[u8], at: usize) -> u16 {
    u16::from_le_bytes(bytes[at..at + 2].try_into().expect("two bytes"))
}

pub(super) fn int(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(bytes[at..at + 4].try_into().expect("four bytes"))
}

pub(super) fn long(bytes: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(bytes[at..at + 8].try_into().expect("eight bytes"))
}

/// What a server says of a file.
#[derive(Debug, Clone, Copy)]
pub(super) struct Shown {
    pub(super) attr: Attr,
    /// The number `stat` shows, which is not the one the file goes by in the protocol.
    pub(super) ino: u64,
    pub(super) blocks: u64,
    pub(super) blksize: u32,
}

/// The type a mode has; `None` for a mode of no type.
pub(super) fn kind_of(bits: u32) -> Option<FileKind> {
    Some(match bits & mode::S_IFMT {
        mode::S_IFREG => FileKind::Regular,
        mode::S_IFDIR => FileKind::Directory,
        mode::S_IFLNK => FileKind::Symlink,
        mode::S_IFCHR => FileKind::CharDev,
        mode::S_IFBLK => FileKind::BlockDev,
        mode::S_IFIFO => FileKind::Fifo,
        mode::S_IFSOCK => FileKind::Socket,
        _ => return None,
    })
}

/// Reads a `struct fuse_attr`, whose ids are those of `users`.
///
/// # Errors
/// `EIO` for one that is of no type, or larger than a file can be.
pub(super) fn attr(bytes: &[u8], users: &UserNsRef) -> Result<Shown, Errno> {
    const LAST_NANO: u32 = 999_999_999;
    let size = long(bytes, 8);
    let bits = int(bytes, 60);
    let kind = kind_of(bits).ok_or(Errno::EIO)?;
    if i64::try_from(size).is_err() {
        return Err(Errno::EIO);
    }
    let time = |sec: usize, nsec: usize| Stored {
        sec: long(bytes, sec).cast_signed(),
        nsec: int(bytes, nsec).min(LAST_NANO),
    };
    let ctime = time(40, 56);
    Ok(Shown {
        attr: Attr {
            kind,
            perm: bits & 0o7777,
            uid: users
                .known(IdKind::User, int(bytes, 68))
                .unwrap_or(u32::MAX),
            gid: users
                .known(IdKind::Group, int(bytes, 72))
                .unwrap_or(u32::MAX),
            nlink: int(bytes, 64),
            size,
            rdev: u64::from(int(bytes, 76)),
            atime: time(24, 48),
            mtime: time(32, 52),
            ctime,
            btime: ctime,
        },
        ino: long(bytes, 0),
        // Programs are told of bytes too, which are to fit as well.
        blocks: long(bytes, 16).min(i64::MAX.cast_unsigned() >> 9),
        blksize: match int(bytes, 80) {
            0 => 4096,
            size => size.min(1 << 30),
        },
    })
}

/// How long something is known, in nanoseconds.
pub(super) fn span(seconds: u64, nanos: u32) -> i128 {
    i128::from(seconds) * 1_000_000_000 + i128::from(nanos.min(999_999_999))
}

/// A `struct fuse_entry_out`.
#[derive(Debug, Clone, Copy)]
pub(super) struct Entry {
    pub(super) node: u64,
    pub(super) generation: u64,
    pub(super) named_for: i128,
    pub(super) known_for: i128,
    pub(super) shown: Shown,
}

/// Reads one; `None` is the answer that there is no such name, and for how long there is none.
///
/// # Errors
/// `EIO` for the number of the root, or a bad attribute.
pub(super) fn entry(bytes: &[u8], users: &UserNsRef) -> Result<Result<Entry, i128>, Errno> {
    let (node, named_for) = (long(bytes, 0), span(long(bytes, 16), int(bytes, 32)));
    if node == 0 {
        return Ok(Err(named_for));
    }
    if node == ROOT {
        return Err(Errno::EIO);
    }
    Ok(Ok(Entry {
        node,
        generation: long(bytes, 8),
        named_for,
        known_for: span(long(bytes, 24), int(bytes, 36)),
        shown: attr(&bytes[40..ENTRY], users)?,
    }))
}
