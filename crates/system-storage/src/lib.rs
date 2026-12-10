//! A crash-safe, log-structured store for the virtual kernel's persistent filesystem.
//!
//! File bytes are appended to a few large pack files, namespace and attribute changes are
//! appended to a checksummed journal, and the index lives in memory, rebuilt at open from the
//! newest checkpoint plus the journal after it. The host supplies a [`Device`]: OPFS sync access
//! handles in the browser, real files in Node tests, memory elsewhere.
//!
//! The kernel's VFS drives a [`FileStore`]: [`Store`] persists, [`MemStore`] does not.

mod codec;
mod data;
mod device;
mod fs;
mod mem;
mod record;
mod store;
mod tree;

pub use codec::{crc32c, crc32c_append};
pub use device::{CHUNK, Device, DeviceError, MemDevice};
pub use fs::{
    Attr, DirEntry, Error, FileKind, FileStore, Ino, NewInode, NodeKind, RenameMode, SetAttr,
    Timespec,
};
pub use mem::MemStore;
pub use store::{FORMAT_VERSION, Maintenance, Policy, Stats, Store};
