//! A crash-safe, log-structured store for the virtual kernel's persistent filesystem.
//!
//! File bytes are appended to a few large pack files, namespace and attribute changes are
//! appended to a checksummed journal, and the index lives in memory, rebuilt at open from the
//! newest checkpoint plus the journal after it. The host supplies a [`Device`]: OPFS sync access
//! handles in the browser, real files in Node tests, memory elsewhere.
//!
//! The kernel's VFS drives a [`FileStore`]: [`Store`] persists, [`MemStore`] does not.
//!
//! # On-disk format, version 1
//!
//! Integers are little-endian. `bytes` is a `u32` length then the bytes. A time is `i64`
//! seconds then `u32` nanoseconds. Every checksum is CRC-32C.
//!
//! - `super`: two 32-byte slots at offsets 0 and 512, each `"VKSUPER\0"`, version `u32`, sequence
//!   `u64`, generation `u64`, checksum of the first 28 bytes. A write goes to slot `seq % 2`; the
//!   valid slot with the higher sequence names the current generation.
//! - `ckpt-<g>`: `"VKCKPT\0\0"`, version `u32`, generation `u64`, body length `u64`, body,
//!   checksum of everything before it. The body is the next inode number `u64`, the next pack id
//!   `u32`, the linked inodes, the packs (`id u32`, `end u64`), and the snapshots (name `bytes`,
//!   generation `u64`, journal offset `u64`, pinned pack ids). An inode is its number `u64`;
//!   `perm`, `uid`, `gid`, `nlink` as `u32`; `atime`, `mtime`, `ctime`, `btime`; then a tag: `0`
//!   file (size `u64`, extents), `1` directory (parent `u64`, entries as name `bytes` and inode
//!   `u64`), `2` symlink (target `bytes`), `3` device, fifo, or socket (kind `u8`, `rdev u64`).
//!   An extent list is a count then `file_off u64`, `pack u32`, `pack_off u64`, `len u64` each.
//! - `journal-<g>`: a 24-byte header (`"VKJRNL\0\0"`, version `u32`, generation `u64`, checksum),
//!   then records `len u32 | crc u32 | kind u8 | payload`, where `len` counts the kind and payload
//!   and the checksum covers `len`, kind, and payload. Kinds: 1 create, 2 link, 3 unlink, 4 rmdir,
//!   5 rename (one record, any mode), 6 set attributes, 7 file data (whole extent lists of every
//!   file written since the previous record), 8 pack moved by compaction, 9 snapshot, 10 snapshot
//!   dropped, 11 commit (sequence number, 1 upward within each journal).
//! - `pack-<id>`: `"VKPACK\0\0"`, version `u32`, id `u32`, then appended file bytes.
//!
//! A commit flushes the packs it wrote, then writes its records and a commit record to the journal
//! and flushes it. Recovery reads the superblock and checkpoint, replays records until the end or
//! the first damaged record, and reports corruption if a whole commit record numbered two past the
//! last replayed one lies beyond the damage. It then truncates the journal there, cuts every pack
//! to the highest byte a record referenced, and deletes files nothing references. A checkpoint
//! writes `ckpt-<g+1>` and an empty `journal-<g+1>`, flushes both, then switches the superblock.

mod cache;
mod codec;
mod data;
mod device;
pub mod ext;
mod fs;
#[cfg(target_arch = "wasm32")]
mod host_device;
mod mem;
mod pool;
mod record;
pub mod squash;
mod store;
mod tree;

pub use codec::{crc32c, crc32c_append};
pub use device::{CHUNK, Device, DeviceError, MemDevice};
pub use fs::{
    Attr, BLOCK, DirEntry, Error, FileKind, FileStore, Ino, Limits, Maintenance, NewInode,
    NodeKind, RenameMode, Seek, SetAttr, Space, Timespec, Unwritten, Usage, Xattrs,
};
#[cfg(target_arch = "wasm32")]
pub use host_device::HostDevice;
pub use mem::{INLINE_SYMLINK, MemStore};
pub use pool::{Held, Pool};
pub use store::{FORMAT_VERSION, Policy, Stats, Store};
