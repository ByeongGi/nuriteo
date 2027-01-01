//! Namespaces.
//!
//! Four kinds can be made anew: the UTS namespace, which holds the host and domain names, the
//! IPC namespace, which holds the System V objects and the POSIX message queues, the mount
//! namespace, which holds what is mounted where, and the PID namespace, which numbers the
//! processes in it from 1. A thread is in one UTS and one IPC namespace,
//! as on Linux, and what it makes starts in the same; the mount namespace is the process's,
//! as its root and working directory are. The others are the ones there are from boot, which
//! every thread is in: `/proc/<pid>/ns` shows them and `setns` joins them, which changes
//! nothing.

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::rc::Rc;

use crate::identity;
use crate::task::settings::Settings;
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
    /// What `/proc/sys` says of its objects, at first what it says at boot.
    pub(crate) settings: Settings,
}

/// A mount namespace: a tree of mounts, which the file system keeps, under its root. The
/// mounts go when no process is in it and no file is open on it.
#[derive(Debug)]
pub(crate) struct MntNs {
    pub(crate) ino: u64,
    /// The root directory of the root mount; `pivot_root` changes it.
    pub(crate) root: Cell<Vnode>,
}

/// A number no process has: what a pid that names nothing in a namespace stands for.
pub(crate) const NOWHERE: u32 = i32::MAX.cast_unsigned();

/// A PID namespace: the numbers its processes and threads go by. The kernel knows each by
/// one number, which is the one of the namespace there is from boot; a namespace made since
/// numbers what is in it, and in the namespaces made under it, from 1. The first process in
/// it is its init: the orphans of the namespace are its children, and when it ends the
/// others end too.
#[derive(Debug)]
pub(crate) struct PidNs {
    pub(crate) ino: u64,
    /// The namespace it was made in; `None` for the one from boot.
    pub(crate) parent: Option<Rc<PidNs>>,
    /// The number the kernel knows each by, by the number here.
    known: RefCell<BTreeMap<u32, u32>>,
    /// The number here of each, by the number the kernel knows it by.
    numbered: RefCell<BTreeMap<u32, u32>>,
    next: Cell<u32>,
    /// The process that is its init, as the kernel knows it; 0 before there is one.
    init: Cell<u32>,
    ended: Cell<bool>,
}

impl PidNs {
    /// The namespace there is from boot.
    pub(crate) fn boot() -> Rc<Self> {
        Self::made(NsKind::Pid.boot_ino(), None)
    }

    /// A new namespace under `parent`, with nothing in it.
    pub(crate) fn made(ino: u64, parent: Option<Rc<Self>>) -> Rc<Self> {
        Rc::new(Self {
            ino,
            parent,
            known: RefCell::default(),
            numbered: RefCell::default(),
            next: Cell::new(1),
            init: Cell::new(0),
            ended: Cell::new(false),
        })
    }

    /// The number given last here; `None` in the namespace from boot, which the table of
    /// processes numbers.
    pub(crate) fn last(&self) -> Option<u32> {
        (!self.is_boot()).then(|| self.next.get() - 1)
    }

    /// Makes `last` the number given last; `false` in the namespace from boot.
    pub(crate) fn set_last(&self, last: u32) -> bool {
        if !self.is_boot() {
            self.next.set(last + 1);
        }
        !self.is_boot()
    }

    pub(crate) fn is_boot(&self) -> bool {
        self.parent.is_none()
    }

    /// The number here of what the kernel knows as `pid`; 0 for what is not in this
    /// namespace or one under it, as Linux shows a process that is not seen.
    pub(crate) fn number(&self, pid: u32) -> u32 {
        if self.is_boot() {
            return pid;
        }
        self.numbered.borrow().get(&pid).copied().unwrap_or(0)
    }

    /// What the kernel knows the number `number` of this namespace as; [`NOWHERE`] for a
    /// number nothing has.
    pub(crate) fn named(&self, number: u32) -> u32 {
        if self.is_boot() {
            return number;
        }
        self.known.borrow().get(&number).copied().unwrap_or(NOWHERE)
    }

    /// Numbers a new process or thread, `pid` to the kernel, here and in every namespace
    /// above. The first in a namespace is its init.
    pub(crate) fn admit(&self, pid: u32) {
        let mut at = Some(self);
        let mut own = true;
        while let Some(ns) = at.filter(|ns| !ns.is_boot()) {
            let mut number = ns.next.get();
            while ns.known.borrow().contains_key(&number) {
                number += 1;
            }
            ns.next.set(number + 1);
            ns.known.borrow_mut().insert(number, pid);
            ns.numbered.borrow_mut().insert(pid, number);
            if own && number == 1 {
                ns.init.set(pid);
            }
            own = false;
            at = ns.parent.as_deref();
        }
    }

    /// The init of the namespace, as the kernel knows it; `None` for the namespace from
    /// boot, whose init is the kernel's, and for one with no process yet.
    pub(crate) fn init(&self) -> Option<u32> {
        Some(self.init.get()).filter(|pid| *pid != 0)
    }

    /// Whether `other` is this namespace or one made under it.
    pub(crate) fn holds(&self, other: &Self) -> bool {
        let mut at = Some(other);
        while let Some(ns) = at {
            if ns.ino == self.ino {
                return true;
            }
            at = ns.parent.as_deref();
        }
        false
    }

    /// Its init ended: nothing starts in it any more.
    pub(crate) fn end(&self) {
        self.ended.set(true);
    }

    pub(crate) fn ended(&self) -> bool {
        self.ended.get()
    }
}

/// What an open file of a namespace holds. The file keeps a namespace that was made alive
/// when no thread is in it any more.
#[derive(Debug, Clone)]
pub(crate) enum NsFile {
    Uts(Rc<Uts>),
    Ipc(Rc<IpcNs>),
    Mnt(Rc<MntNs>),
    Pid(Rc<PidNs>),
    /// One of the namespaces there are from boot.
    Boot(NsKind),
}

impl NsFile {
    pub(crate) fn kind(&self) -> NsKind {
        match self {
            Self::Uts(_) => NsKind::Uts,
            Self::Ipc(_) => NsKind::Ipc,
            Self::Mnt(_) => NsKind::Mnt,
            Self::Pid(_) => NsKind::Pid,
            Self::Boot(kind) => kind.of(),
        }
    }

    pub(crate) fn ino(&self) -> u64 {
        match self {
            Self::Uts(uts) => uts.ino,
            Self::Ipc(ipc) => ipc.ino,
            Self::Mnt(mnt) => mnt.ino,
            Self::Pid(pid) => pid.ino,
            Self::Boot(kind) => kind.boot_ino(),
        }
    }
}
