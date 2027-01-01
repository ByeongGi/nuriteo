//! Namespaces.
//!
//! Every kind Linux has can be made anew: the UTS namespace holds the host and domain names,
//! the IPC namespace the System V objects and the POSIX message queues, the network namespace
//! the interfaces, ports and abstract Unix names, the cgroup namespace where the tree of
//! control groups seems to begin, the time namespace how far two clocks are from the
//! machine's, the mount namespace what is mounted where, and the PID namespace numbers the
//! processes in it from 1. The user namespace has a module of its own, [`super::userns`], and
//! every other namespace belongs to one. A thread is in one of each, as on Linux, and what it
//! makes starts in the same; the mount, PID and user namespaces are the process's here.

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::rc::Rc;

use crate::abi::Timespec;
use crate::identity;
use crate::socket::netif::NetNs;
use crate::task::settings::Settings;
use crate::task::userns::UserNsRef;
use crate::vfs::{NsKind, Vnode};

/// The first inode number of a namespace made after boot. Linux numbers them from
/// `0xf0000000` as they are made; a boot takes some.
pub(crate) const FIRST_MADE: u64 = 0xf000_0100;

/// A UTS namespace: the names `uname` reports, as `sethostname` and `setdomainname` set.
#[derive(Debug)]
pub(crate) struct Uts {
    pub(crate) ino: u64,
    /// The user namespace it belongs to, as every namespace has one.
    pub(crate) owner: UserNsRef,
    /// The host name and the domain name.
    pub(crate) names: RefCell<[Vec<u8>; 2]>,
}

impl Uts {
    /// The namespace there is from boot.
    pub(crate) fn boot() -> Rc<Self> {
        Rc::new(Self {
            ino: NsKind::Uts.boot_ino(),
            owner: UserNsRef::BOOT,
            names: RefCell::new([
                identity::NODENAME.as_bytes().to_vec(),
                identity::DOMAINNAME.as_bytes().to_vec(),
            ]),
        })
    }

    /// A new namespace that starts with the names of this one.
    pub(crate) fn copy(&self, ino: u64, owner: UserNsRef) -> Rc<Self> {
        Rc::new(Self {
            ino,
            owner,
            names: RefCell::new(self.names.borrow().clone()),
        })
    }
}

/// An IPC namespace. The objects in it are kept by the kernel's tables under its number; they
/// go when no thread is in it and no file is open on it.
#[derive(Debug)]
pub(crate) struct IpcNs {
    pub(crate) ino: u64,
    pub(crate) owner: UserNsRef,
    /// What `/proc/sys` says of its objects, at first what it says at boot.
    pub(crate) settings: Settings,
}

/// A mount namespace: a tree of mounts, which the file system keeps, under its root. The
/// mounts go when no process is in it and no file is open on it.
#[derive(Debug)]
pub(crate) struct MntNs {
    pub(crate) ino: u64,
    pub(crate) owner: UserNsRef,
    /// The root directory of the root mount; `pivot_root` changes it.
    pub(crate) root: Cell<Vnode>,
}

/// A cgroup namespace: the control group its maker was in, which seems the root of the tree to
/// those in it.
#[derive(Debug)]
pub(crate) struct CgroupNs {
    pub(crate) ino: u64,
    pub(crate) owner: UserNsRef,
    pub(crate) root: u32,
}

/// A time namespace: how far its monotonic clock and its clock of the time since boot are from
/// the machine's. They may be set until a process is in it.
#[derive(Debug)]
pub(crate) struct TimeNs {
    pub(crate) ino: u64,
    pub(crate) owner: UserNsRef,
    pub(crate) monotonic: Cell<Timespec>,
    pub(crate) boottime: Cell<Timespec>,
    /// Whether a process is or was in it.
    pub(crate) entered: Cell<bool>,
}

/// The namespaces a thread is in, but for those its process has.
#[derive(Debug, Clone)]
pub(crate) struct Spaces {
    pub(crate) uts: Rc<Uts>,
    pub(crate) ipc: Rc<IpcNs>,
    pub(crate) net: Rc<NetNs>,
    pub(crate) cgroup: Rc<CgroupNs>,
    pub(crate) time: Rc<TimeNs>,
    /// The time namespace its children start in.
    pub(crate) time_children: Rc<TimeNs>,
}

impl Spaces {
    /// The namespaces there are from boot.
    pub(crate) fn boot() -> Self {
        let time = Rc::new(TimeNs {
            ino: NsKind::Time.boot_ino(),
            owner: UserNsRef::BOOT,
            monotonic: Cell::default(),
            boottime: Cell::default(),
            entered: Cell::new(true),
        });
        Self {
            uts: Uts::boot(),
            ipc: Rc::new(IpcNs {
                ino: NsKind::Ipc.boot_ino(),
                owner: UserNsRef::BOOT,
                settings: Settings::default(),
            }),
            net: NetNs::boot(),
            cgroup: Rc::new(CgroupNs {
                ino: NsKind::Cgroup.boot_ino(),
                owner: UserNsRef::BOOT,
                root: super::cgroup::ROOT,
            }),
            time_children: Rc::clone(&time),
            time,
        }
    }

    /// The spaces of a child: it is in the time namespace its maker named for children.
    pub(crate) fn of_child(&self) -> Self {
        self.time_children.entered.set(true);
        Self {
            time: Rc::clone(&self.time_children),
            ..self.clone()
        }
    }
}

/// How deep PID namespaces nest, as Linux `MAX_PID_NS_LEVEL`.
pub(crate) const PID_DEPTH: usize = 32;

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
    pub(crate) owner: UserNsRef,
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
        Self::made(NsKind::Pid.boot_ino(), None, UserNsRef::BOOT)
    }

    /// A new namespace under `parent`, with nothing in it.
    pub(crate) fn made(ino: u64, parent: Option<Rc<Self>>, owner: UserNsRef) -> Rc<Self> {
        Rc::new(Self {
            ino,
            owner,
            parent,
            known: RefCell::default(),
            numbered: RefCell::default(),
            next: Cell::new(1),
            init: Cell::new(0),
            ended: Cell::new(false),
        })
    }

    /// How many namespaces are above it.
    pub(crate) fn depth(&self) -> usize {
        std::iter::successors(self.parent.as_deref(), |ns| ns.parent.as_deref()).count()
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
    /// above: by the numbers of `asked`, its own namespace's first, and where there are no
    /// more by the next one. The first in a namespace is its init.
    pub(crate) fn admit(&self, pid: u32, asked: &[u32]) {
        let mut asked = asked.iter().copied();
        let mut at = Some(self);
        let mut own = true;
        while let Some(ns) = at.filter(|ns| !ns.is_boot()) {
            let number = asked.next().unwrap_or_else(|| {
                let mut number = ns.next.get();
                while ns.known.borrow().contains_key(&number) {
                    number += 1;
                }
                ns.next.set(number + 1);
                number
            });
            // The next is after the init even when that asked for its number.
            ns.next.set(ns.next.get().max(2));
            ns.known.borrow_mut().insert(number, pid);
            ns.numbered.borrow_mut().insert(pid, number);
            if own && number == 1 {
                ns.init.set(pid);
            }
            own = false;
            at = ns.parent.as_deref();
        }
    }

    /// Whether the number `number` is of a process or a thread here.
    pub(crate) fn has(&self, number: u32) -> bool {
        self.known.borrow().contains_key(&number)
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
    Net(Rc<NetNs>),
    Cgroup(Rc<CgroupNs>),
    Time(Rc<TimeNs>),
    User(UserNsRef),
}

impl NsFile {
    pub(crate) fn kind(&self) -> NsKind {
        match self {
            Self::Uts(_) => NsKind::Uts,
            Self::Ipc(_) => NsKind::Ipc,
            Self::Mnt(_) => NsKind::Mnt,
            Self::Pid(_) => NsKind::Pid,
            Self::Net(_) => NsKind::Net,
            Self::Cgroup(_) => NsKind::Cgroup,
            Self::Time(_) => NsKind::Time,
            Self::User(_) => NsKind::User,
        }
    }

    pub(crate) fn ino(&self) -> u64 {
        match self {
            Self::Uts(uts) => uts.ino,
            Self::Ipc(ipc) => ipc.ino,
            Self::Mnt(mnt) => mnt.ino,
            Self::Pid(pid) => pid.ino,
            Self::Net(net) => net.ino,
            Self::Cgroup(cgroup) => cgroup.ino,
            Self::Time(time) => time.ino,
            Self::User(user) => user.ino(),
        }
    }

    /// The user namespace it belongs to: for a user namespace, its parent, or itself for the
    /// one from boot.
    pub(crate) fn owner(&self) -> UserNsRef {
        match self {
            Self::Uts(uts) => uts.owner.clone(),
            Self::Ipc(ipc) => ipc.owner.clone(),
            Self::Mnt(mnt) => mnt.owner.clone(),
            Self::Pid(pid) => pid.owner.clone(),
            Self::Net(net) => net.owner.clone(),
            Self::Cgroup(cgroup) => cgroup.owner.clone(),
            Self::Time(time) => time.owner.clone(),
            Self::User(user) => user.parent().cloned().unwrap_or_default(),
        }
    }
}
