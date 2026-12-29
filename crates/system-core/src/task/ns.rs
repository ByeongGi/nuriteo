//! Namespaces.
//!
//! Three kinds can be made anew: the UTS namespace, which holds the host and domain names, the
//! IPC namespace, which holds the System V objects and the POSIX message queues, and the mount
//! namespace, which holds what is mounted where. A thread is in one UTS and one IPC namespace,
//! as on Linux, and what it makes starts in the same; the mount namespace is the process's,
//! as its root and working directory are. The others are the ones there are from boot, which
//! every thread is in: `/proc/<pid>/ns` shows them and `setns` joins them, which changes
//! nothing.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use crate::identity;
use crate::vfs::{NsKind, Vnode};

/// The first inode number of a namespace made after boot. Linux numbers them from
/// `0xf0000000` as they are made; a boot takes some.
pub(crate) const FIRST_MADE: u64 = 0xf000_0100;

/// A UTS namespace: the names `uname` reports, as `sethostname` and `setdomainname` set.
#[derive(Debug)]
pub(crate) struct Uts {
    pub(crate) ino: u64,
    /// The host name and the domain name.
    pub(crate) names: RefCell<[Vec<u8>; 2]>,
}

impl Uts {
    /// The namespace there is from boot.
    pub(crate) fn boot() -> Rc<Self> {
        Rc::new(Self {
            ino: NsKind::Uts.boot_ino(),
            names: RefCell::new([
                identity::NODENAME.as_bytes().to_vec(),
                identity::DOMAINNAME.as_bytes().to_vec(),
            ]),
        })
    }

    /// A new namespace that starts with the names of this one.
    pub(crate) fn copy(&self, ino: u64) -> Rc<Self> {
        Rc::new(Self {
            ino,
            names: RefCell::new(self.names.borrow().clone()),
        })
    }
}

/// An IPC namespace. The objects in it are kept by the kernel's tables under its number; they
/// go when no thread is in it and no file is open on it.
#[derive(Debug)]
pub(crate) struct IpcNs {
    pub(crate) ino: u64,
}

/// A mount namespace: a tree of mounts, which the file system keeps, under its root. The
/// mounts go when no process is in it and no file is open on it.
#[derive(Debug)]
pub(crate) struct MntNs {
    pub(crate) ino: u64,
    /// The root directory of the root mount; `pivot_root` changes it.
    pub(crate) root: Cell<Vnode>,
}

/// What an open file of a namespace holds. The file keeps a namespace that was made alive
/// when no thread is in it any more.
#[derive(Debug, Clone)]
pub(crate) enum NsFile {
    Uts(Rc<Uts>),
    Ipc(Rc<IpcNs>),
    Mnt(Rc<MntNs>),
    /// One of the namespaces there are from boot.
    Boot(NsKind),
}

impl NsFile {
    pub(crate) fn kind(&self) -> NsKind {
        match self {
            Self::Uts(_) => NsKind::Uts,
            Self::Ipc(_) => NsKind::Ipc,
            Self::Mnt(_) => NsKind::Mnt,
            Self::Boot(kind) => kind.of(),
        }
    }

    pub(crate) fn ino(&self) -> u64 {
        match self {
            Self::Uts(uts) => uts.ino,
            Self::Ipc(ipc) => ipc.ino,
            Self::Mnt(mnt) => mnt.ino,
            Self::Boot(kind) => kind.boot_ino(),
        }
    }
}
