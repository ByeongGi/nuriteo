//! The mounts: which filesystem is shown where, in which mount namespace, and how what is
//! mounted in one place spreads to the others.
//!
//! A filesystem belongs to the mount that was made with it, its owner. A bind mount is another
//! mount of the same filesystem, whose inodes it names under its own id, and so is a mount in
//! the copy a new namespace gets. A mount is in one place, on a node of another mount, or is
//! the top of a tree: that of a namespace, or of a tree `open_tree` or `fsmount` keeps apart.
//!
//! Mounts that show the same directory tree to several namespaces form a peer group: what is
//! mounted or taken away in one is in the others too. A mount with a master, a group, takes
//! what happens there and gives nothing back. See Linux `Documentation/filesystems/
//! sharedsubtree.rst`, whose rules these are.

use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;

use system_storage::{FileStore, Held, Ino, Limits, MemStore, SetAttr};

use super::NsKind;
use super::fuse::Fuse;
use super::{
    AnonNode, Backing, CgFile, Climb, DevNumber, Fs, InodeId, MountId, ProcNode, Store, Vfs, Vnode,
    procfs, stored_time,
};
use crate::abi::{Errno, Timespec, statfs};
use crate::file::bell::BellKey;
use crate::task::ns::{NsFile, PidNs};
use crate::task::userns::UserNsRef;
use crate::wait::WaitKey;

/// What one `/proc` shows, as the options it was mounted with say.
#[derive(Debug, Clone, Default)]
pub(crate) struct ProcView {
    /// The PID namespace whose processes it shows, by their numbers there; `None` for the one
    /// from boot.
    pub(crate) pid_ns: Option<Rc<PidNs>>,
    /// `hidepid`: what a user sees of the processes of others.
    pub(crate) hide: u8,
    /// `gid`: the group for which nothing is hidden.
    pub(crate) gid: u32,
    /// `subset=pid`: only the processes.
    pub(crate) pids_only: bool,
}

/// One mount.
#[derive(Debug)]
pub(crate) struct Mount {
    pub(crate) fs: Fs,
    pub(crate) root: Vnode,
    /// The node the mount covers; `None` for the top of a tree.
    pub(crate) mountpoint: Option<Vnode>,
    pub(crate) dev: DevNumber,
    /// The inodes of a stored filesystem; `None` for `/proc` and the pseudo filesystems.
    pub(super) store: Option<Store>,
    /// For another mount of a filesystem, the mount that owns it.
    pub(super) shares: Option<MountId>,
    /// The mount namespace it is in; `None` once it was taken away.
    pub(crate) ns: Option<u64>,
    /// The peer group it is in: it is shared.
    pub(crate) group: Option<u32>,
    /// The group it is a slave of.
    pub(crate) master: Option<u32>,
    /// It is not bound anywhere else.
    pub(crate) unbindable: bool,
    /// How many times a node of it is held: by open files, working directories, and the mounts
    /// on its nodes.
    pub(super) held: u64,
    /// The mounts on its nodes, each with the node it is on.
    on: BTreeMap<MountId, Vnode>,
    /// Of the owner: how many other mounts of its filesystem there are.
    sharers: u32,
    /// Whether it was made after the kernel started; only such a mount is taken away.
    added: bool,
    /// It stays where it is: a copy made for less privileged eyes.
    locked: bool,
    /// Whether it came from a mount namespace of more privilege than the one it is in: its
    /// flags are not loosened there.
    pub(crate) foreign: bool,
    /// The `ST_*` flags of the mount: read-only, and what it does not let its files be.
    pub(crate) flags: i64,
    /// What it was mounted from, as the mount table names it.
    pub(crate) source: Rc<[u8]>,
    /// Of the owner: whether the filesystem itself is read-only, whatever its mounts are.
    sealed: bool,
    /// Of the owner: the loop device its filesystem is in.
    pub(super) device: Option<u32>,
    /// Of the owner: the memory the image that is its filesystem takes.
    image: Option<Held>,
    /// Of the owner of a tmpfs: the mode, the user and the group its root was made with.
    pub(crate) made: Option<(u32, u32, u32)>,
    /// Of the owner of a `/proc`.
    view: ProcView,
    /// Of the owner of an overlay, in place of a store: the layers it shows.
    pub(super) overlay: Option<Rc<super::overlay::Overlay>>,
    /// Of the owner of the files a program has: that program.
    fuse: Option<Fuse>,
    /// Of the file of a namespace: the namespace, which is there as long as the mount.
    pub(crate) keeps: Option<NsFile>,
}

impl Mount {
    /// What is left of a mount once it is out of the table: no files, and no place.
    pub(super) fn gone() -> Self {
        let empty = MemStore::with_root(0o755, system_storage::Timespec::default());
        Self {
            store: Some(Store(Box::new(empty))),
            ..Self::new(
                Fs::Memfs(Backing::Memory),
                Vnode::Anon(AnonNode::Root),
                DevNumber::NONE,
            )
        }
    }

    fn new(fs: Fs, root: Vnode, dev: DevNumber) -> Self {
        Self {
            fs,
            root,
            mountpoint: None,
            dev,
            store: None,
            shares: None,
            ns: None,
            group: None,
            master: None,
            unbindable: false,
            held: 0,
            on: BTreeMap::new(),
            sharers: 0,
            added: true,
            locked: false,
            foreign: false,
            flags: fs.statfs_kind().1,
            source: fs.name().as_bytes().into(),
            sealed: false,
            device: None,
            image: None,
            made: None,
            view: ProcView::default(),
            overlay: None,
            fuse: None,
            keeps: None,
        }
    }
}

/// A tree of mounts: that of a mount namespace, or one on its own.
#[derive(Debug)]
pub(super) struct Tree {
    top: MountId,
    /// The user namespace the mount namespace belongs to.
    owner: UserNsRef,
}

/// How mounting spreads from and to a mount.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Propagation {
    Shared,
    Slave,
    Private,
    Unbindable,
}

/// How a copy of a mount stands to the one it is a copy of.
#[derive(Debug, Clone, Copy)]
enum Kin {
    /// As the mount itself does to others: a peer of it when it is shared, a slave of its
    /// master when it has one.
    Same,
    /// A slave of it when it is shared, for a namespace of less privilege.
    Lesser,
    /// A slave of it, and shared in a group of its own.
    Slave { shared: bool },
    /// Of no group.
    Apart,
}

/// The most mounts there are at a time, in all namespaces and in none. Each takes under a
/// kilobyte, and a namespace has no more than `fs.mount-max` of them.
const MOST_MOUNTS: usize = 1 << 16;

/// A copy of a tree that mounting in a shared mount makes: of what, how it stands to that, and
/// the node it goes on.
struct Spread {
    /// The copy made for an earlier one of these, or the tree that is mounted itself.
    of: Option<usize>,
    kin: Kin,
    point: Vnode,
}

/// The numbers of the trees that are of no namespace, which is more than any namespace has.
pub(super) const FIRST_APART: u64 = 1 << 40;

impl Vfs {
    /// The mount every path starts from.
    pub(crate) const ROOT_MOUNT: MountId = MountId(0);

    pub(super) fn mount_ref(&self, id: MountId) -> &Mount {
        &self.mounts[id]
    }

    fn mount_mut(&mut self, id: MountId) -> &mut Mount {
        &mut self.mounts[id]
    }

    pub(super) fn push_mount(
        &mut self,
        fs: Fs,
        root: impl FnOnce(MountId) -> Vnode,
        store: Option<Store>,
        shares: Option<MountId>,
    ) -> MountId {
        let id = self.mounts.next();
        let root = root(id);
        // Every mount of a filesystem is of its device, which may be a real one.
        let dev = shares.map_or(
            DevNumber {
                major: 0,
                minor: id.0 + 1,
            },
            |owner| self.mounts[owner].dev,
        );
        if let Some(owner) = shares {
            self.mount_mut(owner).sharers += 1;
        }
        self.mounts.push(Mount {
            store,
            shares,
            added: self.booted,
            ..Mount::new(fs, root, dev)
        });
        // Every mount holds its root; a pseudo filesystem has none to hold.
        if !matches!(root, Vnode::Anon(_)) {
            self.acquire(root);
        }
        id
    }

    /// Mounts `root` as the root of everything.
    pub(super) fn mount_root(&mut self, root: Box<dyn FileStore>) {
        let top = self.stored_fs(Fs::Memfs(Backing::Storage), root);
        let ns = crate::vfs::NsKind::Mnt.boot_ino();
        self.set_ns(top, Some(ns));
        let owner = UserNsRef::BOOT;
        self.trees.insert(ns, Tree { top, owner });
    }

    /// A mount of a new filesystem whose inodes are in `store`, in no place yet.
    pub(crate) fn stored_fs(&mut self, fs: Fs, mut store: Box<dyn FileStore>) -> MountId {
        store.share(&self.memory.pool);
        let root = |mount| {
            Vnode::Inode(InodeId {
                mount,
                ino: Ino::ROOT,
            })
        };
        self.push_mount(fs, root, Some(Store(store)), None)
    }

    /// A mount of the files of the server `fuse`, in no place yet.
    pub(crate) fn fuse_fs(&mut self, blk: bool, fuse: Fuse) -> MountId {
        let mount = self.stored_fs(Fs::Fuse { blk }, Box::new(fuse.clone()));
        self.mount_mut(mount).fuse = Some(fuse);
        mount
    }

    /// The server whose files the mount `id` shows, if it does.
    pub(crate) fn fuse_of(&self, id: MountId) -> Option<&Fuse> {
        let mount = self.mount_ref(id);
        match mount.fs {
            Fs::Fuse { .. } => self.mount_ref(self.owner(id)).fuse.as_ref(),
            _ => None,
        }
    }

    /// The type of the filesystem of the mount `id`, as the mount table names it.
    pub(crate) fn fstype_of(&self, id: MountId) -> String {
        self.fuse_of(id).map_or_else(
            || self.mount_ref(id).fs.name().to_owned(),
            |fuse| fuse.conn.borrow().fstype(),
        )
    }

    /// Does what the calls since the last time left to do with the servers: see
    /// [`super::fuse::Hub`]. Returns what may have been waited for.
    pub(crate) fn tend_servers(&mut self) -> Vec<WaitKey> {
        if self.fuse.idle() {
            return Vec::new();
        }
        let hub = Rc::clone(&self.fuse);
        hub.catch_up();
        let mounts: Vec<(u64, MountId)> = self
            .mounts()
            .filter_map(|(id, mount)| Some((mount.fuse.as_ref()?.conn.borrow().number(), id)))
            .collect();
        hub.each(|conn, server| {
            let mount = mounts.iter().find(|(of, _)| *of == conn);
            // What is watched is known for as long as it is there.
            server.tidy(|ino| mount.is_some_and(|(_, mount)| self.is_watched(*mount, ino)));
        });
        for (conn, ino) in hub.evicted() {
            if let Some((_, mount)) = mounts.iter().find(|(of, _)| *of == conn) {
                self.reap(*mount, vec![ino]);
            }
        }
        hub.wakes()
    }

    /// A mount of a new filesystem in memory, in no place yet: its root has mode `perm` and
    /// belongs to `owner`, and it holds what `limits` lets it.
    pub(crate) fn tmpfs(
        &mut self,
        perm: u32,
        owner: (u32, u32),
        limits: Limits,
        now: Timespec,
    ) -> MountId {
        let mut store = MemStore::with_root(perm, stored_time(now));
        store.set_limits(limits).expect("it is empty");
        let mount = self.in_memory(Fs::Memfs(Backing::Memory), store, owner, now);
        self.mount_mut(mount).made = Some((perm, owner.0, owner.1));
        mount
    }

    /// The same of a filesystem of files for the kernel's programs, which has no limits.
    pub(crate) fn bpf_fs(&mut self, perm: u32, owner: (u32, u32), now: Timespec) -> MountId {
        let store = MemStore::with_root(perm, stored_time(now));
        self.in_memory(Fs::Bpf, store, owner, now)
    }

    fn in_memory(
        &mut self,
        fs: Fs,
        store: MemStore,
        (uid, gid): (u32, u32),
        now: Timespec,
    ) -> MountId {
        let mount = self.stored_fs(fs, Box::new(store));
        let owner = SetAttr {
            uid: Some(uid),
            gid: Some(gid),
            ..SetAttr::default()
        };
        let ino = Ino::ROOT;
        // The store is in memory and new.
        let _ = self.set_attr(InodeId { mount, ino }, owner, now);
        mount
    }

    /// A mount of a new `/proc`, in no place yet.
    pub(crate) fn proc(&mut self, view: ProcView) -> MountId {
        let made = self.push_mount(Fs::Proc, |id| Vnode::Proc(id, ProcNode::Root), None, None);
        self.mount_mut(made).view = view;
        made
    }

    /// A mount of `/sys`, the message queues or the control groups, whose root is `root`, in
    /// no place yet. There is one filesystem of each, and for the queues one for each IPC
    /// namespace.
    pub(crate) fn synthesized(&mut self, fs: Fs, root: ProcNode) -> MountId {
        let same = self.mounts().find(|(_, mount)| {
            let Vnode::Proc(_, known) = mount.root else {
                return false;
            };
            mount.fs == fs && mount.shares.is_none() && (fs != Fs::Mqueue || known == root)
        });
        let owner = same.map(|(id, _)| id);
        self.push_mount(fs, |id| Vnode::Proc(id, root), None, owner)
    }

    /// A mount of the file of the namespace `ns`, in no place yet.
    pub(crate) fn mount_ns(&mut self, ns: NsFile) -> MountId {
        let node = ProcNode::Ns(ns.kind(), ns.ino());
        let owner = Some(self.nsfs);
        let made = self.push_mount(Fs::Nsfs, |id| Vnode::Proc(id, node), None, owner);
        self.mount_mut(made).keeps = Some(ns);
        made
    }

    /// The namespace of `kind` numbered `ino`, if its file is mounted somewhere.
    pub(crate) fn mounted_ns(&self, kind: NsKind, ino: u64) -> Option<NsFile> {
        let mut kept = self.mounts().filter_map(|(_, mount)| mount.keeps.as_ref());
        kept.find(|ns| ns.kind() == kind.of() && ns.ino() == ino)
            .cloned()
    }

    /// Another mount of the filesystem `root` is in, with `root` for its root, in no place yet
    /// and in no group.
    pub(crate) fn again(&mut self, root: Vnode) -> MountId {
        let made = self.copy_mount(root, Kin::Apart);
        let fs = self.mount_ref(made).fs;
        let mount = self.mount_mut(made);
        (mount.foreign, mount.locked, mount.unbindable) = (false, false, false);
        mount.source = fs.name().as_bytes().into();
        made
    }

    /// Mounts a filesystem the kernel starts with on the directory `at`.
    pub(super) fn mount_at_boot(
        &mut self,
        at: Vnode,
        fs: Fs,
        perm: u32,
        now: Timespec,
        store: Option<Box<dyn FileStore>>,
    ) {
        let made = match fs {
            Fs::Memfs(_) | Fs::Devtmpfs | Fs::Bpf => {
                let mut store =
                    store.unwrap_or_else(|| Box::new(MemStore::with_root(perm, stored_time(now))));
                // One on a device has no limit to set.
                if store.limits().is_some() {
                    let limits = self.memory.limits();
                    store.set_limits(limits).expect("it is empty");
                }
                let mount = self.stored_fs(fs, store);
                self.mount_mut(mount).made = Some((perm, 0, 0));
                let ino = Ino::ROOT;
                let root = InodeId { mount, ino };
                if self.inode_attr(root).perm != perm {
                    let stamp = Some(stored_time(now));
                    let set = SetAttr {
                        perm: Some(perm),
                        atime: stamp,
                        mtime: stamp,
                        ..SetAttr::default()
                    };
                    let _ = self.set_attr(root, set, now);
                }
                mount
            }
            Fs::Proc => self.proc(ProcView::default()),
            Fs::Sysfs => self.synthesized(fs, ProcNode::Fixed(procfs::Fixed::sys_root())),
            Fs::Cgroup2 => {
                let root = ProcNode::Cgroup(crate::task::cgroup::ROOT, CgFile::Dir);
                self.synthesized(fs, root)
            }
            Fs::Ext(_)
            | Fs::Squashfs
            | Fs::Overlay
            | Fs::Fuse { .. }
            | Fs::Mqueue
            | Fs::Pipefs
            | Fs::AnonInodefs
            | Fs::Sockfs
            | Fs::Nsfs => {
                unreachable!("not there from boot")
            }
        };
        self.attach(made, at, usize::MAX)
            .expect("the kernel mounts few");
    }

    /// The filesystem of the new mount `id` is an image that takes `held`.
    pub(crate) fn hold_image(&mut self, id: MountId, held: Held) {
        self.mount_mut(id).image = Some(held);
    }

    /// Says what the mount `id` was mounted from and with which flags.
    pub(crate) fn describe(&mut self, id: MountId, source: &[u8], flags: i64) {
        let mount = self.mount_mut(id);
        mount.source = source.into();
        mount.flags = flags;
    }

    /// Sets the `ST_*` flags of a mount, as a remount does.
    pub(crate) fn set_mount_flags(&mut self, id: MountId, flags: i64) {
        self.mount_mut(id).flags = flags;
        self.table_changed(self.mount_ref(id).ns);
    }

    /// Tells who polls the mount table of the namespace `ns` that it says something else.
    fn table_changed(&mut self, ns: Option<u64>) {
        if let Some(ns) = ns {
            self.watches.ring(BellKey::Mounts(ns));
        }
    }

    /// Makes the filesystem of the mount `id` read-only, or writable, wherever it is mounted.
    pub(crate) fn seal(&mut self, id: MountId, sealed: bool) {
        let owner = self.owner(id);
        self.mount_mut(owner).sealed = sealed;
    }

    /// Whether the filesystem of the mount `id` is read-only whatever the mount is.
    pub(crate) fn is_sealed(&self, id: MountId) -> bool {
        self.mount_ref(self.owner(id)).sealed
    }

    /// What the `/proc` that `id` is a mount of shows.
    pub(crate) fn view(&self, id: MountId) -> &ProcView {
        &self.mount_ref(self.owner(id)).view
    }

    pub(crate) fn set_view(&mut self, id: MountId, view: ProcView) {
        let owner = self.owner(id);
        self.mount_mut(owner).view = view;
    }

    /// Whether the filesystem `node` is of is mounted read-only.
    pub(crate) fn read_only(&self, node: Vnode) -> bool {
        let id = self.mount_of(node);
        self.mount_ref(id).flags & statfs::ST_RDONLY != 0 || self.is_sealed(id)
    }

    /// `EROFS` for a node of a filesystem mounted read-only.
    pub(crate) fn require_writable_mount(&self, node: Vnode) -> Result<(), Errno> {
        if self.read_only(node) {
            Err(Errno::EROFS)
        } else {
            Ok(())
        }
    }

    /// Notes that `id` was read, as the flags of its mount have it: never, each time, or when
    /// it was not since it changed, or for a day. Only a filesystem in memory or in an image
    /// keeps it: on the one of the host a read would be a change to store.
    pub(crate) fn accessed(&mut self, id: InodeId, now: Timespec) {
        const DAY: i64 = 24 * 60 * 60;
        let mount = self.mount_ref(id.mount);
        if let Some(overlay) = self.overlay(id.mount) {
            // Only the upper layer keeps them.
            let real = Self::overlay_real(&overlay, id);
            if let Some(real) = real.filter(|_| mount.flags & statfs::ST_NOATIME == 0)
                && !self.read_only(Vnode::Inode(real))
                && overlay.is_upper(real)
            {
                self.accessed(real, now);
            }
            return;
        }
        if !matches!(mount.fs, Fs::Memfs(Backing::Memory) | Fs::Ext(_))
            || mount.flags & statfs::ST_NOATIME != 0
            || self.read_only(Vnode::Inode(id))
        {
            return;
        }
        let attr = self.inode_attr(id);
        if attr.is_dir() && mount.flags & statfs::ST_NODIRATIME != 0 {
            return;
        }
        let of = |time: Timespec| (time.tv_sec, time.tv_nsec);
        let old = of(attr.atime);
        let stale = old <= of(attr.mtime) || old <= of(attr.ctime) || now.tv_sec - old.0 >= DAY;
        if mount.flags & statfs::ST_RELATIME != 0 && !stale {
            return;
        }
        let read = SetAttr {
            atime: Some(stored_time(now)),
            ..SetAttr::default()
        };
        // A read is as good where its time cannot be kept.
        let _ = self.set_attr(id, read, attr.ctime);
    }

    /// Whether `node` is the root of a mount.
    pub(crate) fn is_mount_root(&self, node: Vnode) -> bool {
        self.mount_ref(self.mount_of(node)).root == node
    }

    /// Whether the mount `node` is reached through is in the mount namespace `ns`.
    pub(crate) fn is_in(&self, node: Vnode, ns: u64) -> bool {
        self.mount_ref(self.mount_of(node)).ns == Some(ns)
    }

    pub(crate) fn root(&self) -> Vnode {
        self.mount_ref(Self::ROOT_MOUNT).root
    }

    pub(crate) fn mounts(&self) -> impl Iterator<Item = (MountId, &Mount)> {
        self.mounts.iter()
    }

    /// The mounts that are in a namespace or a tree of their own.
    fn standing(&self) -> impl Iterator<Item = (MountId, &Mount)> {
        self.mounts().filter(|(_, mount)| mount.ns.is_some())
    }

    pub(crate) fn mount_entry(&self, id: MountId) -> &Mount {
        self.mount_ref(id)
    }

    /// The `/proc` there is from boot.
    pub(crate) fn boot_proc(&self) -> MountId {
        let mut mounts = self.mounts();
        let found = mounts.find(|(_, mount)| mount.fs == Fs::Proc);
        found.expect("it is made at boot").0
    }

    pub(crate) fn mount_of(&self, node: Vnode) -> MountId {
        match node {
            Vnode::Inode(id) => id.mount,
            Vnode::Proc(mount, _) => mount,
            Vnode::Anon(AnonNode::Pipe(_)) => self.pipefs,
            Vnode::Anon(AnonNode::Socket(_)) => self.sockfs,
            Vnode::Anon(AnonNode::Ns(..)) => self.nsfs,
            Vnode::Anon(AnonNode::Inode(_) | AnonNode::Root) => self.anonfs,
        }
    }

    pub(crate) fn is_mountpoint(&self, node: Vnode) -> bool {
        self.covered.contains_key(&node)
    }

    /// Returns the root of the mount covering `node`, the last one where mounts are stacked, or
    /// `node` when nothing covers it.
    pub(crate) fn cross(&self, node: Vnode) -> Vnode {
        let mut at = node;
        while let Some(mount) = self.covered.get(&at) {
            at = self.mount_ref(*mount).root;
        }
        at
    }

    /// What the ids that `statx` gives for `STATX_MNT_ID_UNIQUE` are more than the others. A
    /// number of a mount is not used again here, so there is nothing else to tell them apart.
    pub(crate) const UNIQUE: u64 = 1 << 31;

    /// The mount with the unique id `id`, which there may not be.
    pub(crate) fn mount_numbered(id: u64) -> Option<MountId> {
        let number = id.checked_sub(Self::UNIQUE + 2)?;
        u32::try_from(number).ok().map(MountId)
    }

    /// The number the mount `id` goes by in `/proc/<pid>/mountinfo` and for `statx`. There is no
    /// 0, and 1 is what the root of everything is on.
    pub(crate) fn mount_number(id: MountId) -> u64 {
        u64::from(id.0) + 2
    }

    /// The root of the filesystem of devices, and its `pts` directory.
    pub(crate) fn dev_dirs(&self) -> Option<(InodeId, Option<InodeId>)> {
        let (_, mount) = self.mounts().find(|(_, mount)| mount.fs == Fs::Devtmpfs)?;
        let root = mount.root.inode()?;
        Some((root, self.entry(root, b"pts")))
    }

    /// Returns the node a mount root covers, or `None` for any other node.
    pub(crate) fn covers(&self, node: Vnode) -> Option<Vnode> {
        let mount = self.mount_ref(self.mount_of(node));
        mount.mountpoint.filter(|_| mount.root == node)
    }

    /// Whether `node` is the root of a mount that is on nothing: the root of a namespace, or
    /// of a mount taken away while in use. There is nothing above it.
    pub(crate) fn is_top(&self, node: Vnode) -> bool {
        let mount = self.mount_ref(self.mount_of(node));
        mount.root == node && mount.mountpoint.is_none()
    }

    /// The mount that owns the filesystem of `mount`: itself, unless it is another mount of
    /// one that was there.
    pub(crate) fn owner(&self, mount: MountId) -> MountId {
        self.mount_ref(mount).shares.unwrap_or(mount)
    }

    /// Whether `mount` is of the type `fs`, and it or another mount of its filesystem is still
    /// in a place or in use.
    pub(crate) fn stands(&self, mount: MountId, fs: Fs) -> bool {
        self.mounts().any(|(id, entry)| {
            self.owner(id) == mount && entry.fs == fs && (entry.ns.is_some() || entry.held > 0)
        })
    }

    /// The one id of an inode, whichever mount it was reached through: what the kernel keeps
    /// of a file (its locks, its watches, its attributes) is kept under this.
    pub(crate) fn canon(&self, id: InodeId) -> InodeId {
        InodeId {
            mount: self.owner(id.mount),
            ino: id.ino,
        }
    }

    /// [`Vfs::canon`] of a node.
    pub(crate) fn canon_node(&self, node: Vnode) -> Vnode {
        node.in_mount(self.owner(self.mount_of(node)))
    }

    /// Whether `node` is `ancestor` or below it, in one mount.
    pub(crate) fn is_under(&self, node: Vnode, ancestor: Vnode) -> bool {
        let root = self.mount_ref(self.mount_of(node)).root;
        let mut at = node;
        let mut climb = Climb::from(node);
        loop {
            if at == ancestor {
                return true;
            }
            if at == root {
                return false;
            }
            match self.directly_above(at) {
                Some(up) if climb.goes(up) => at = up,
                _ => return false,
            }
        }
    }

    /// The node above `at` in its filesystem; `None` for the top of it.
    fn directly_above(&self, at: Vnode) -> Option<Vnode> {
        let up = match at {
            Vnode::Inode(id) => Vnode::Inode(self.mem_parent(id)),
            Vnode::Proc(mount, node) => Vnode::Proc(mount, node.parent()),
            Vnode::Anon(_) => return None,
        };
        (up != at).then_some(up)
    }

    /// `at` and all that is above it in its filesystem, as [`Vfs::canon_node`] has them: whether
    /// another mount of it shows `at` is whether its root is among them.
    fn line_of(&self, at: Vnode) -> BTreeSet<Vnode> {
        let mut line = BTreeSet::new();
        let mut next = Some(at);
        while let Some(node) = next.filter(|node| line.insert(self.canon_node(*node))) {
            next = self.directly_above(node);
        }
        line
    }

    /// Those of the nodes `points` of one mount that are `source` or below it. Many may be far
    /// down the same way, which is gone only once.
    fn all_under(&self, points: impl Iterator<Item = Vnode>, source: Vnode) -> BTreeSet<Vnode> {
        let root = self.mount_ref(self.mount_of(source)).root;
        let mut known = BTreeMap::from([(root, false), (source, true)]);
        let mut under = BTreeSet::new();
        for point in points {
            let mut way = Vec::new();
            let mut at = point;
            let found = loop {
                if let Some(known) = known.get(&at) {
                    break *known;
                }
                // Where the way goes in a circle it comes to what it began with.
                known.insert(at, false);
                way.push(at);
                match self.directly_above(at) {
                    Some(up) => at = up,
                    None => break false,
                }
            };
            known.extend(way.into_iter().map(|node| (node, found)));
            if found {
                under.insert(point);
            }
        }
        under
    }

    /// The mounts in the tree under the mount `top`: itself first, and each after the one it
    /// is on.
    pub(crate) fn tree(&self, top: MountId) -> Vec<MountId> {
        let mut tree = vec![top];
        let mut at = 0;
        while at < tree.len() {
            tree.extend(self.on(tree[at]).into_iter().map(|(_, id)| id));
            at += 1;
        }
        tree
    }

    /// The mounts on the nodes of the mount `id`, in the order they were made, each with the
    /// node it is on.
    fn on(&self, id: MountId) -> Vec<(Vnode, MountId)> {
        let on = self.mount_ref(id).on.iter();
        on.map(|(mount, point)| (*point, *mount)).collect()
    }

    /// Puts a mount that is on nothing on the node `at`, which nothing covers.
    fn connect(&mut self, id: MountId, at: Vnode) {
        self.acquire(at);
        self.covered.insert(at, id);
        self.mount_mut(id).mountpoint = Some(at);
        let under = self.mount_of(at);
        self.mount_mut(under).on.insert(id, at);
    }

    /// Takes a mount from the node it is on, and returns that.
    fn disconnect(&mut self, id: MountId) -> Option<Vnode> {
        let at = self.mount_mut(id).mountpoint.take()?;
        self.covered.remove(&at);
        let under = self.mount_of(at);
        self.mount_mut(under).on.remove(&id);
        self.release(at);
        Some(at)
    }

    /// Another mount of the filesystem `root` is in, which has `root` for its root.
    fn copy_mount(&mut self, root: Vnode, kin: Kin) -> MountId {
        let from = self.mount_of(root);
        let (fs, owner) = (self.mount_ref(from).fs, self.owner(from));
        let made = self.push_mount(fs, |id| root.in_mount(id), None, Some(owner));
        let group = match kin {
            Kin::Slave { shared: true } => Some(self.groups.number()),
            _ => None,
        };
        let old = self.mount_ref(from);
        let (group, master) = match kin {
            Kin::Same => (old.group, old.master),
            Kin::Lesser => (None, old.group.or(old.master)),
            Kin::Slave { .. } => (group, old.group),
            Kin::Apart => (None, None),
        };
        let (flags, foreign) = (old.flags, old.foreign);
        let (locked, unbindable, source) = (old.locked, old.unbindable, Rc::clone(&old.source));
        let keeps = old.keeps.clone();
        let mount = self.mount_mut(made);
        mount.keeps = keeps;
        (mount.flags, mount.foreign) = (flags, foreign);
        (mount.locked, mount.unbindable, mount.source) = (locked, unbindable, source);
        self.set_groups(made, group, master);
        made
    }

    /// A copy of the directory or file `source` and of what is mounted below it, in no place:
    /// each mount with its copy, the one `source` is in first. A mount that is unbindable is
    /// left out with what is on it, unless `all`.
    fn copy_tree(&mut self, source: Vnode, kin: Kin, all: bool) -> Vec<(MountId, MountId)> {
        let top = self.copy_mount(source, kin);
        self.mount_mut(top).locked = false;
        let mut copies = vec![(self.mount_of(source), top)];
        let mut at = 0;
        while at < copies.len() {
            let (from, to) = copies[at];
            let on = self.on(from);
            let under = match at {
                0 => self.all_under(on.iter().map(|(point, _)| *point), source),
                _ => BTreeSet::new(),
            };
            for (point, id) in on {
                let mount = self.mount_ref(id);
                let inside = at > 0 || under.contains(&point);
                if !inside || (mount.unbindable && !all) {
                    continue;
                }
                let copy = self.copy_mount(mount.root, kin);
                self.connect(copy, point.in_mount(to));
                copies.push((id, copy));
            }
            at += 1;
        }
        copies
    }

    /// The copy of `source` a bind mount is, in no place yet: with `below`, of what is mounted
    /// under it too.
    ///
    /// # Errors
    /// `EINVAL` for what is not to be bound, and for a part of a tree that hides another;
    /// `ENOSPC` when there would be too many mounts.
    pub(crate) fn bound(&mut self, source: Vnode, below: bool) -> Result<MountId, Errno> {
        let from = self.mount_of(source);
        if self.mount_ref(from).unbindable {
            return Err(Errno::EINVAL);
        }
        if below {
            self.may_add_mounts(self.tree(from).len())?;
            return Ok(self.copy_tree(source, Kin::Same, false)[0].1);
        }
        self.may_add_mounts(1)?;
        let on = self.on(from).into_iter();
        let locked = on.filter(|(point, id)| self.mount_ref(*id).locked && *point != source);
        let locked = locked.map(|(point, _)| point);
        if !self.all_under(locked, source).is_empty() {
            return Err(Errno::EINVAL);
        }
        let made = self.copy_mount(source, Kin::Same);
        self.mount_mut(made).locked = false;
        Ok(made)
    }

    /// Puts the tree whose top is `top`, which is on nothing, on the node `at`, and a copy of
    /// it wherever mounting there spreads to.
    ///
    /// # Errors
    /// `ENOSPC`, with nothing changed, where a namespace would have more than `most` mounts.
    pub(crate) fn attach(&mut self, top: MountId, at: Vnode, most: usize) -> Result<(), Errno> {
        let parent = self.mount_of(at);
        let spreads = self.spreads(at);
        self.require_room(top, at, &spreads, most)?;
        if self.mount_ref(parent).group.is_some() {
            // What is mounted in a shared mount is shared.
            for id in self.tree(top) {
                self.set_propagation(id, Propagation::Shared);
            }
        }
        let mut copies: Vec<(MountId, Vnode)> = Vec::new();
        for spread in &spreads {
            let of = spread.of.map_or(top, |at| copies[at].0);
            let root = self.mount_ref(of).root;
            let copy = self.copy_tree(root, spread.kin, false)[0].1;
            copies.push((copy, spread.point));
        }
        self.place(top, at, parent);
        for (copy, point) in copies {
            self.place(copy, point, parent);
        }
        Ok(())
    }

    /// The copies that mounting on `at` makes: one for each peer of the mount that is in, and
    /// one for each slave of theirs, and for theirs.
    fn spreads(&self, at: Vnode) -> Vec<Spread> {
        let parent = self.mount_of(at);
        let Some(group) = self.mount_ref(parent).group else {
            return Vec::new();
        };
        let line = self.line_of(at);
        let shown = |id: &MountId| {
            let mount = self.mount_ref(*id);
            let shows = mount.ns.is_some() && line.contains(&self.canon_node(mount.root));
            shows.then(|| at.in_mount(*id))
        };
        let peers = self.groups.members(group).filter(|peer| *peer != parent);
        let mut spreads: Vec<Spread> = peers
            .filter_map(|peer| shown(&peer))
            .map(|point| Spread {
                of: None,
                kin: Kin::Same,
                point,
            })
            .collect();
        // The groups of slaves that are left, each with the copy its own are copies of. They
        // may be as deep below each other as there are mounts.
        let mut seen = BTreeSet::from([group]);
        let mut left = vec![(group, None)];
        while let Some((group, mut of)) = left.pop() {
            if seen.len() > 1 {
                let mut first = None;
                for point in self.groups.members(group).filter_map(|id| shown(&id)) {
                    spreads.push(match first {
                        Some(_) => Spread {
                            of: first,
                            kin: Kin::Same,
                            point,
                        },
                        None => Spread {
                            of,
                            kin: Kin::Slave { shared: true },
                            point,
                        },
                    });
                    first.get_or_insert(spreads.len() - 1);
                }
                of = first;
            }
            let mut groups = BTreeSet::new();
            for slave in self.groups.slaves(group) {
                let mount = self.mount_ref(slave);
                if mount.ns.is_none() {
                    continue;
                }
                if let Some(own) = mount.group {
                    groups.insert(own);
                } else if let Some(point) = shown(&slave) {
                    let kin = Kin::Slave { shared: false };
                    spreads.push(Spread { of, kin, point });
                }
            }
            let new = groups.into_iter().rev().filter(|own| seen.insert(*own));
            left.extend(new.map(|own| (own, of)));
        }
        spreads
    }

    /// `ENOSPC` where putting the tree `top` on `at`, and its copies where `spreads` has them,
    /// makes more mounts than a namespace may have, or than there may be.
    fn require_room(
        &self,
        top: MountId,
        at: Vnode,
        spreads: &[Spread],
        most: usize,
    ) -> Result<(), Errno> {
        let size = self.tree(top).len();
        self.may_add_mounts(size.saturating_mul(spreads.len()))?;
        let ns_of = |point| self.mount_ref(self.mount_of(point)).ns;
        // What moves inside a namespace is counted there.
        let moves = self.mount_ref(top).ns.is_some() && self.mount_ref(top).ns == ns_of(at);
        let own = (!moves).then_some(at);
        let mut more: BTreeMap<Option<u64>, usize> = BTreeMap::new();
        for point in own.into_iter().chain(spreads.iter().map(|to| to.point)) {
            *more.entry(ns_of(point)).or_default() += size;
        }
        for (ns, more) in more {
            let there = ns.and_then(|ns| self.mounts_in.get(&ns)).copied();
            if there.unwrap_or(0).saturating_add(more) > most {
                return Err(Errno::ENOSPC);
            }
        }
        Ok(())
    }

    /// `ENOSPC` where there may not be `more` mounts than there are.
    pub(crate) fn may_add_mounts(&self, more: usize) -> Result<(), Errno> {
        let (there, numbers) = self.mounts.count();
        if there.saturating_add(more) > MOST_MOUNTS || more > numbers {
            return Err(Errno::ENOSPC);
        }
        Ok(())
    }

    /// Notes that the mount `id` is in the mount namespace, or the tree, `ns`.
    fn set_ns(&mut self, id: MountId, ns: Option<u64>) {
        let was = std::mem::replace(&mut self.mount_mut(id).ns, ns);
        if let Some(ns) = ns {
            *self.mounts_in.entry(ns).or_default() += 1;
        }
        if let Some(was) = was
            && let Some(count) = self.mounts_in.get_mut(&was)
        {
            *count -= 1;
            if *count == 0 {
                self.mounts_in.remove(&was);
            }
        }
    }

    /// Puts the mount `id` in the peer group `group`, as a slave of `master`.
    fn set_groups(&mut self, id: MountId, group: Option<u32>, master: Option<u32>) {
        let mount = self.mount_mut(id);
        let was = (mount.group, mount.master);
        (mount.group, mount.master) = (group, master);
        self.groups.moved(id, was, (group, master));
    }

    /// The node `at` as the mount `id` of its filesystem shows it, if it does.
    fn node_in(&self, at: Vnode, id: MountId) -> Option<Vnode> {
        let node = at.in_mount(id);
        self.is_under(node, self.mount_ref(id).root).then_some(node)
    }

    /// Puts the tree `top` on `at`, which makes it part of the namespace there. What covers
    /// `at` already stays on top. `from` is the mount it was mounted in first: in a namespace
    /// of less privilege the parts of the tree are not taken from each other.
    fn place(&mut self, top: MountId, at: Vnode, from: MountId) {
        let ns = self.mount_ref(self.mount_of(at)).ns;
        let owner = |id: MountId| {
            let tree = self.mount_ref(id).ns.and_then(|ns| self.trees.get(&ns));
            tree.map(|tree| tree.owner.clone())
        };
        let lesser = owner(self.mount_of(at)) != owner(from);
        let over = self.covered.get(&at).copied();
        if let Some(over) = over {
            self.disconnect(over);
        }
        self.connect(top, at);
        for id in self.tree(top) {
            self.set_ns(id, ns);
            let mount = self.mount_mut(id);
            if lesser {
                mount.foreign = true;
                mount.locked = id != top;
            }
        }
        if let Some(over) = over {
            let point = self.cross(self.mount_ref(top).root);
            self.connect(over, point);
        }
        self.table_changed(ns);
    }

    /// Keeps the tree `top`, which is on nothing, as one of its own, and returns its number.
    pub(crate) fn keep_apart(&mut self, top: MountId, owner: UserNsRef) -> u64 {
        // A number is not used again: who made a tree may ask for its end after it was moved.
        let number = self.next_apart;
        self.next_apart += 1;
        self.trees.insert(number, Tree { top, owner });
        for id in self.tree(top) {
            self.set_ns(id, Some(number));
        }
        number
    }

    /// Whether `node` is in a tree of its own, of no namespace.
    pub(crate) fn is_in_a_tree(&self, node: Vnode) -> bool {
        let ns = self.mount_ref(self.mount_of(node)).ns;
        ns.is_some_and(|ns| ns >= FIRST_APART)
    }

    /// The user namespace the mount namespace `ns` belongs to.
    pub(crate) fn owner_of_ns(&self, ns: u64) -> Option<UserNsRef> {
        let tree = self.trees.get(&ns).filter(|_| ns < FIRST_APART)?;
        Some(tree.owner.clone())
    }

    /// The root of the mount namespace `ns`.
    pub(crate) fn root_of_ns(&self, ns: u64) -> Option<Vnode> {
        let tree = self.trees.get(&ns)?;
        Some(self.mount_ref(tree.top).root)
    }

    /// `MOVE_MOUNT_SET_GROUP`: the mount at `to` spreads as the one at `from` does.
    ///
    /// # Errors
    /// `EINVAL` when the two are not mounts of one filesystem, of which `from` shows all that
    /// `to` does, when `from` is private or `to` is not, and when something that has to stay
    /// is in `from`.
    pub(crate) fn join_group(&mut self, from: Vnode, to: Vnode) -> Result<(), Errno> {
        let (source, target) = (self.mount_of(from), self.mount_of(to));
        let (a, b) = (self.mount_ref(source), self.mount_ref(target));
        let private = |mount: &Mount| mount.group.is_none() && mount.master.is_none();
        let wrong = !self.is_mount_root(from)
            || !self.is_mount_root(to)
            || a.ns.is_none()
            || self.owner(source) != self.owner(target)
            || self.node_in(b.root, source).is_none()
            || private(a)
            || !private(b)
            || self
                .on(source)
                .iter()
                .any(|(_, id)| self.mount_ref(*id).locked);
        if wrong {
            return Err(Errno::EINVAL);
        }
        let (group, master) = (a.group, a.master);
        self.set_groups(target, group, master);
        self.mount_mut(target).unbindable = false;
        Ok(())
    }

    /// The number of the tree of its own that `node` is the root of, when it is.
    pub(crate) fn apart(&self, node: Vnode) -> Option<u64> {
        let id = self.mount_of(node);
        let ns = self.mount_ref(id).ns.filter(|ns| *ns >= FIRST_APART)?;
        let tree = self.trees.get(&ns)?;
        (tree.top == id && self.is_mount_root(node)).then_some(ns)
    }

    /// Takes away a mount that was made and is in no place yet, with what is on it.
    pub(crate) fn discard(&mut self, top: MountId) {
        self.detach(self.tree(top));
    }

    /// Changes how mounting spreads from and to the mount `id`.
    pub(crate) fn set_propagation(&mut self, id: MountId, kind: Propagation) {
        let (group, mut master) = (self.mount_ref(id).group, self.mount_ref(id).master);
        if kind == Propagation::Shared {
            if group.is_none() {
                let group = self.groups.number();
                self.set_groups(id, Some(group), master);
            }
            self.mount_mut(id).unbindable = false;
            return;
        }
        // Out of its group, a mount is a slave of it. The last of a group leaves its slaves to
        // its own master, and is a slave of that only.
        if let Some(group) = group {
            if self.groups.members(group).any(|other| other != id) {
                master = Some(group);
            } else {
                let slaves: Vec<MountId> = self.groups.slaves(group).collect();
                for slave in slaves {
                    let own = self.mount_ref(slave).group;
                    self.set_groups(slave, own, master);
                }
            }
        }
        if kind != Propagation::Slave {
            master = None;
            self.mount_mut(id).unbindable = kind == Propagation::Unbindable;
        }
        self.set_groups(id, None, master);
    }

    /// The nearest of the group `group` and those above it that has a mount `seen` takes: of
    /// the master of a mount, what `propagate_from` names in `mountinfo`.
    pub(super) fn dominating(&self, group: u32, seen: impl Fn(MountId) -> bool) -> Option<u32> {
        let mut group = group;
        let mut passed = BTreeSet::new();
        while passed.insert(group) {
            let mut members = self.groups.members(group);
            if members.any(|id| self.mount_ref(id).ns.is_some() && seen(id)) {
                return Some(group);
            }
            let member = self.groups.members(group).next()?;
            group = self.mount_ref(member).master?;
        }
        None
    }

    /// Every mount that what happens in `group` spreads to.
    fn receivers(&self, group: u32) -> Vec<MountId> {
        let mut groups = vec![group];
        let mut known = BTreeSet::from([group]);
        let mut found = Vec::new();
        let mut seen = BTreeSet::new();
        let mut at = 0;
        while at < groups.len() {
            let (members, slaves) = (
                self.groups.members(groups[at]),
                self.groups.slaves(groups[at]),
            );
            let all: BTreeSet<MountId> = members.chain(slaves).collect();
            for id in all {
                let mount = self.mount_ref(id);
                if mount.ns.is_some() && seen.insert(id) {
                    found.push(id);
                    groups.extend(mount.group.filter(|own| known.insert(*own)));
                }
            }
            at += 1;
        }
        found
    }

    /// The mounts that are where those of `gone` are in the mounts that what happens to them
    /// spreads to, and how many of them are there for the first of `gone`.
    fn copies_of(&self, gone: &[MountId]) -> (Vec<MountId>, usize) {
        let mut taken: BTreeSet<MountId> = gone.iter().copied().collect();
        let mut found = Vec::new();
        let place = |id: &MountId| {
            let point = self.mount_ref(*id).mountpoint?;
            Some((self.mount_ref(self.mount_of(point)).group?, point))
        };
        if let Some((group, point)) = gone.first().and_then(place) {
            for receiver in self.receivers(group) {
                let child = self.covered.get(&point.in_mount(receiver)).copied();
                found.extend(child.filter(|child| taken.insert(*child)));
            }
        }
        let first = found.len();
        // Of the others those in one group are looked for together: there may be many, and as
        // many mounts to look in.
        let mut groups: Vec<u32> = Vec::new();
        let mut points: BTreeMap<u32, BTreeSet<Vnode>> = BTreeMap::new();
        for (group, point) in gone.iter().skip(1).filter_map(place) {
            let points = points.entry(group).or_insert_with(|| {
                groups.push(group);
                BTreeSet::new()
            });
            points.insert(self.canon_node(point));
        }
        for group in groups {
            let points = &points[&group];
            for receiver in self.receivers(group) {
                let on = self.mount_ref(receiver).on.iter();
                let there = on.filter(|(_, point)| points.contains(&self.canon_node(**point)));
                found.extend(
                    there
                        .map(|(child, _)| *child)
                        .filter(|id| taken.insert(*id)),
                );
            }
        }
        (found, first)
    }

    /// The mounts that go with `gone`: those where taking away the mounts of `gone` spreads to,
    /// but for one with something else mounted in it, and one that has to stay.
    fn going_with(&self, gone: &[MountId]) -> Vec<MountId> {
        let (found, unlocked) = self.copies_of(gone);
        // What is a copy of the mount that is taken away itself goes though it was to stay: who
        // mounted it there takes it from everywhere.
        let places: BTreeMap<MountId, usize> =
            (0..).zip(&found).map(|(at, id)| (*id, at)).collect();
        let gone: BTreeSet<MountId> = gone.iter().copied().collect();
        let mut going = vec![true; found.len()];
        // The first that has to stay is looked for, and then the first again: one that stays
        // changes that of what it is on, and of what is on it.
        let mut left: BTreeSet<usize> = (0..found.len()).collect();
        while let Some(at) = left.pop_first() {
            let goes = |id: &MountId| {
                gone.contains(id) || places.get(id).is_some_and(|place| going[*place])
            };
            let mount = self.mount_ref(found[at]);
            let parent = mount.mountpoint.map(|point| self.mount_of(point));
            let parent_goes = parent.is_some_and(|parent| goes(&parent));
            // What is on its root goes where it was, unless that goes too.
            let holds = mount
                .on
                .iter()
                .any(|(child, point)| !goes(child) && (*point != mount.root || parent_goes));
            let stays = holds || !mount.added || (mount.locked && !parent_goes && at >= unlocked);
            if going[at] && stays {
                going[at] = false;
                let near = parent.iter().chain(mount.on.keys());
                let near = near.filter_map(|id| places.get(id));
                left.extend(near.filter(|place| going[**place]));
            }
        }
        let all = found.into_iter().zip(going);
        all.filter(|(_, goes)| *goes).map(|(id, _)| id).collect()
    }

    /// Whether something but the mount itself, and what is on its root, holds a node of it.
    fn is_busy(&self, id: MountId) -> bool {
        let mount = self.mount_ref(id);
        mount.held > 1 + u64::from(self.covered.contains_key(&mount.root))
    }

    /// Takes away the mount whose root is `root`. What its filesystem held is freed when
    /// nothing of it is in use; `lazy` takes it from the names while something is, and whoever
    /// has a file of it open keeps the file.
    ///
    /// # Errors
    /// `EINVAL` when `root` is not the root of a mount on something, or the mount has to stay.
    /// `EBUSY` for one the kernel started with, and unless `lazy` for one with a mount inside,
    /// or with an open file or a process's directory in it, here or where this spreads to.
    pub(crate) fn unmount(&mut self, root: Vnode, lazy: bool) -> Result<(), Errno> {
        if self.covers(root).is_none() {
            return Err(Errno::EINVAL);
        }
        let id = self.mount_of(root);
        let mount = self.mount_ref(id);
        if mount.locked {
            return Err(Errno::EINVAL);
        }
        // The mount's own hold on its root is the one that is always there.
        let awaited = self
            .fuse_of(id)
            .is_some_and(|fuse| fuse.conn.borrow().is_awaited());
        if !mount.added || ((mount.held > 1 || awaited) && !lazy) {
            return Err(Errno::EBUSY);
        }
        let mut gone = if lazy { self.tree(id) } else { vec![id] };
        let going = self.going_with(&gone);
        if !lazy && going.iter().any(|id| self.is_busy(*id)) {
            return Err(Errno::EBUSY);
        }
        gone.extend(going);
        self.detach(gone);
        Ok(())
    }

    /// Takes the mounts `gone` away. What is mounted in them is among them, but for what is on
    /// the root of one: that goes where the mount was.
    fn detach(&mut self, gone: Vec<MountId>) {
        // The deepest first, so that each is in use by nothing when its turn comes.
        let mut depths: BTreeMap<MountId, usize> = BTreeMap::new();
        for id in &gone {
            let mut way = Vec::new();
            let mut at = Some(*id);
            while let Some(id) = at.filter(|id| !depths.contains_key(id)) {
                way.push(id);
                let point = self.mount_ref(id).mountpoint;
                at = point.map(|point| self.mount_of(point));
            }
            let above = at.map_or(0, |id| depths[&id] + 1);
            depths.extend(way.into_iter().rev().zip(above..));
        }
        let mut gone: Vec<(usize, MountId)> =
            gone.into_iter().map(|id| (depths[&id], id)).collect();
        gone.sort_by_key(|(depth, _)| std::cmp::Reverse(*depth));
        for (_, id) in gone {
            let root = self.mount_ref(id).root;
            let over = self.covered.get(&root).copied();
            if let Some(over) = over {
                self.disconnect(over);
            }
            let point = self.disconnect(id);
            if let (Some(over), Some(point)) = (over, point) {
                self.connect(over, point);
            }
            self.set_propagation(id, Propagation::Private);
            let mount = self.mount_mut(id);
            mount.locked = false;
            mount.keeps = None;
            let ns = mount.ns;
            self.set_ns(id, None);
            self.table_changed(ns);
            self.release(root);
        }
    }

    /// A copy of the mounts of the namespace `from`, for the new mount namespace `ns` of
    /// `owner`. Each mount is returned with its copy, the root first.
    ///
    /// Where `owner` is another user namespace, one of less privilege, what is mounted stays
    /// where it is, as it may hide what is under it, and nothing spreads back.
    ///
    /// # Errors
    /// `ENOSPC` when there would be too many mounts.
    pub(crate) fn copy_namespace(
        &mut self,
        from: u64,
        ns: u64,
        owner: UserNsRef,
    ) -> Result<Vec<(MountId, MountId)>, Errno> {
        let most = self.mounts_in.get(&from).copied();
        self.may_add_mounts(most.unwrap_or(0))?;
        let old = self.trees.get(&from).expect("a process is in it");
        let (top, lesser) = (old.top, old.owner != owner);
        let root = self.mount_ref(top).root;
        let kin = if lesser { Kin::Lesser } else { Kin::Same };
        let copies = self.copy_tree(root, kin, true);
        let top = copies[0].1;
        self.trees.insert(ns, Tree { top, owner });
        for (_, copy) in &copies {
            self.set_ns(*copy, Some(ns));
            let mount = self.mount_mut(*copy);
            if lesser {
                mount.foreign = true;
                mount.locked = *copy != top;
            }
        }
        Ok(copies)
    }

    /// Takes away every mount of the mount namespace `ns`, which no process is in any more, or
    /// of a tree of its own, which no file is open on.
    pub(crate) fn end_namespace(&mut self, ns: u64) {
        if let Some(tree) = self.trees.remove(&ns) {
            self.detach(self.tree(tree.top));
        }
    }

    /// Puts the mount whose root is `new` where the one whose root is `old` is, and that one on
    /// `put`, as `pivot_root` does.
    ///
    /// # Errors
    /// `EINVAL` when either is not the root of a mount, when `new` is on nothing or has to stay
    /// where it is, and when one of the places is in a shared mount.
    pub(crate) fn pivot(&mut self, old: Vnode, new: Vnode, put: Vnode) -> Result<(), Errno> {
        let (old_id, new_id) = (self.mount_of(old), self.mount_of(new));
        let at = self.covers(new).ok_or(Errno::EINVAL)?;
        let shared = |node| self.mount_ref(self.mount_of(node)).group.is_some();
        if !self.is_mount_root(old)
            || self.mount_ref(new_id).locked
            || shared(put)
            || shared(at)
            || self.covers(old).is_some_and(shared)
        {
            return Err(Errno::EINVAL);
        }
        self.acquire(put);
        self.disconnect(new_id);
        match self.disconnect(old_id) {
            Some(place) => self.connect(new_id, place),
            None => {
                let tree = self.trees.values_mut().find(|tree| tree.top == old_id);
                tree.expect("it is the top of a namespace").top = new_id;
            }
        }
        // Where the new root is stacked on itself, the old one goes on top.
        self.connect(old_id, self.cross(put));
        self.release(put);
        // The old root is as locked as the new one was not.
        let locked = std::mem::take(&mut self.mount_mut(old_id).locked);
        self.mount_mut(new_id).locked = locked;
        self.table_changed(self.mount_ref(new_id).ns);
        Ok(())
    }

    /// Moves the mount whose root is `root` onto the node `at`, as `MS_MOVE` asks.
    ///
    /// # Errors
    /// `EINVAL` when `root` is not the root of a mount put there by `mount`, when it has to
    /// stay, is in a shared mount, or would be copied though it is not to be. `ELOOP` when `at`
    /// is in what moves. `ENOSPC` as [`Vfs::attach`].
    pub(crate) fn move_mount(&mut self, root: Vnode, at: Vnode, most: usize) -> Result<(), Errno> {
        let id = self.mount_of(root);
        let apart = self.apart(root);
        let mount = self.mount_ref(id);
        match self.covers(root) {
            Some(_) if mount.locked || !mount.added => return Err(Errno::EINVAL),
            Some(old) if self.mount_ref(self.mount_of(old)).group.is_some() => {
                return Err(Errno::EINVAL);
            }
            None if apart.is_none() => return Err(Errno::EINVAL),
            _ => {}
        }
        let tree = self.tree(id);
        let onto = self.mount_of(at);
        if tree.contains(&onto) {
            return Err(Errno::ELOOP);
        }
        let unbindable = tree.iter().any(|id| self.mount_ref(*id).unbindable);
        if self.mount_ref(onto).group.is_some() && unbindable {
            return Err(Errno::EINVAL);
        }
        // Once it is taken from where it is there is nothing left to fail.
        self.require_room(id, at, &self.spreads(at), most)?;
        if let Some(apart) = apart {
            self.trees.remove(&apart);
        }
        self.disconnect(id);
        self.attach(id, at, most)
    }

    /// The mount `id`, which is in no place and not in use, leaves the table, and its filesystem
    /// goes with its last one.
    pub(super) fn reclaim(&mut self, id: MountId) {
        let used = |mount: &Mount| mount.ns.is_some() || mount.held > 0;
        let owner = self.owner(id);
        if owner != id && !used(self.mount_ref(id)) {
            self.set_groups(id, None, None);
            self.mounts.remove(id);
            self.mount_mut(owner).sharers -= 1;
        }
        let mount = self.mount_ref(owner);
        if !mount.added || used(mount) || mount.sharers > 0 {
            return;
        }
        self.reclaim_files(owner);
        self.set_groups(owner, None, None);
        self.mounts.remove(owner);
    }

    /// Frees the files of the filesystem the mount `owner` has.
    fn reclaim_files(&mut self, owner: MountId) {
        if let Some(overlay) = self.mount_mut(owner).overlay.take() {
            self.drop_overlay(&overlay);
            return;
        }
        if self.mount_ref(owner).store.is_some() {
            self.unmounted(owner);
            // No one is left to be told that the file of its device could not be written.
            let _ = self.end_image(owner);
            if let Some(fuse) = self.mount_mut(owner).fuse.take() {
                fuse.end();
            }
            // What the kernel keeps beside the files went with them.
            self.xattrs.retain(|id, _| id.mount != owner);
            self.flags.retain(|id, _| id.mount != owner);
            self.last_link.retain(|id, _| id.mount != owner);
            self.loop_unmounted(owner);
        } else if let Vnode::Proc(_, ProcNode::Queues(ns)) = self.mount_ref(owner).root
            && self.ended_queues.contains(&ns)
        {
            self.end_queues(ns);
        }
    }

    /// The IPC namespace `ns` ended: its queues go, or where they are mounted stay to be seen
    /// until they are not, and no more are made.
    pub(crate) fn end_queues(&mut self, ns: u64) {
        let mounted = self.mounts().any(|(_, mount)| {
            let root = matches!(mount.root, Vnode::Proc(_, ProcNode::Queues(of)) if of == ns);
            root && (mount.ns.is_some() || mount.held > 0)
        });
        if mounted {
            self.ended_queues.insert(ns);
        } else {
            self.ended_queues.remove(&ns);
            self.mqueues.retain(|(of, _), _| *of != ns);
        }
    }

    /// Whether the mount namespace `ns` shows all of a filesystem of the type `fs`: one may be
    /// mounted there by who has no right over the machine only when it shows nothing that is
    /// hidden now.
    pub(crate) fn shows_all_of(&self, fs: Fs, ns: u64, flags: i64) -> bool {
        self.standing().any(|(id, mount)| {
            let whole = match mount.root {
                Vnode::Proc(_, ProcNode::Root) => true,
                Vnode::Proc(_, ProcNode::Fixed(at)) => at == procfs::Fixed::sys_root(),
                _ => false,
            };
            let kept = mount.foreign && mount.flags & statfs::ST_RDONLY & !flags != 0;
            // What is mounted on a directory made for it hides nothing.
            let hides = |(point, child): &(Vnode, MountId)| {
                let made_for_it = matches!(point, Vnode::Proc(_, node) if node.is_mount_place());
                self.mount_ref(*child).locked && !made_for_it
            };
            mount.fs == fs
                && mount.ns == Some(ns)
                && whole
                && !kept
                && !self.on(id).iter().any(hides)
        })
    }

    /// Takes away what is mounted on the files of `/proc` of a process that is gone.
    pub(crate) fn forget_process(&mut self, pid: crate::task::Pid) {
        let on_it: Vec<MountId> = self
            .covered
            .iter()
            .filter(
                |(point, _)| matches!(point, Vnode::Proc(_, node) if node.process() == Some(pid)),
            )
            .map(|(_, id)| *id)
            .collect();
        for id in on_it {
            self.detach(self.tree(id));
        }
    }
}
