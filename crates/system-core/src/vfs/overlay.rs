//! overlayfs: one directory tree shown from several, the layers, of which at most the upper
//! one is written. See Linux `Documentation/filesystems/overlayfs.rst`, whose rules these are.
//!
//! What the layers hold stays in their filesystems. An overlay keeps a [`Node`] for each file
//! that was looked up in it, which names the file in the layers it comes from, and everything
//! asked of the node is asked of those: an [`InodeId`] of an overlay has the number of the node
//! for its inode. Before something of a lower layer changes it is copied up: made again in the
//! upper layer, in a directory of its own first, so that it is there whole or not at all.
//!
//! A name of a lower layer that was removed is covered by a whiteout in the upper one, the
//! character device 0:0. A directory that hides what is below it is opaque, which an attribute
//! says. Both are as Linux stores them, so that the layers other programs made read right.

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;

use system_storage::{Ino, Seek, SetAttr};

use super::{
    Attr, Climb, DevNumber, DirEntry, FileType, Fs, InodeId, Kind, MAY_EXEC, MAY_WRITE, MountId,
    Vfs, Vnode, flag, stored_time,
};
use crate::abi::mode::S_ISVTX;
use crate::abi::{Errno, Timespec, inotify};
use crate::task::Cred;
use crate::task::userns::IdKind;

/// How many overlays may be on each other, as Linux `FILESYSTEM_MAX_STACK_DEPTH`.
const MAX_DEPTH: u32 = 2;
/// How many nodes an overlay has before those nothing uses are forgotten: files of the layers
/// come and go without it being told, and each that was looked up once has one.
const MOST_NODES: usize = 1 << 14;
/// How many names of a file are kept before it is asked how many it has.
const FEW_NAMES: usize = 64;
/// The longest redirect, as the parameter `redirect_max` has it.
const REDIRECT_MAX: usize = 256;
/// The bytes of a file copied at once.
const CHUNK: usize = 1 << 20;
/// What an origin starts with: the version, and the magic number of an overlay file handle.
const ORIGIN: [u8; 2] = [0, 0xfb];
/// An origin: those two, its length, flags, the type of handle, the filesystem in 16 bytes, and
/// the number of the inode.
const ORIGIN_LEN: usize = 29;

/// What an overlay is asked to be.
#[derive(Debug)]
pub(crate) struct Plan {
    /// The directory that is written, and the one it is worked in.
    pub(crate) upper: Option<(InodeId, InodeId)>,
    /// The directories under it, the one on top first.
    pub(crate) lowers: Vec<InodeId>,
    /// Whether the attributes of the overlay are `user.overlay.*`, which a user may set, in
    /// place of `trusted.overlay.*`.
    pub(crate) user_xattr: bool,
    /// Whether a directory of a lower layer may be moved.
    pub(crate) redirect: Redirect,
    /// Whether the numbers of inodes tell the layer, and with it all files are on one device.
    pub(crate) xino: bool,
    /// Whether what is written is not made durable.
    pub(crate) volatile: bool,
    /// Who mounts it: on whose behalf the layers are changed.
    pub(crate) cred: Cred,
    /// The options as the mount table shows them, each after a comma.
    pub(crate) shown: String,
}

/// What is done with directories that were moved.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Redirect {
    /// They are moved, and found where they were.
    Make,
    /// None is moved; one that was is found.
    Follow,
    /// One that was moved is not to be used.
    Refuse,
}

/// A directory of a lower layer: the number of the layer, from 1, and the directory in it.
type Place = (usize, InodeId);

/// A file of an overlay.
#[derive(Debug, Clone)]
struct Node {
    /// The file in the upper layer.
    upper: Option<InodeId>,
    /// Of a directory, those it is merged from, the one on top first. Of anything else that is
    /// not in the upper layer, the file.
    lowers: Vec<Place>,
    dir: bool,
    /// Of a directory, the one above it: kept after it was removed.
    parent: Ino,
    /// The names it was found by, each with the directory. Without one it was removed.
    names: BTreeSet<(Ino, Vec<u8>)>,
    /// The file of a lower layer it has its number of, which stays when it is copied up.
    origin: Option<InodeId>,
    /// Where the lower layers have a directory that was moved.
    redirect: Option<Vec<u8>>,
    /// It was made in a way that is not followed: it is there, and not to be opened.
    refused: bool,
    held: u64,
    /// Whether the file of the layer is held for it. One that was removed in the layer is not
    /// there to hold, and its number may be that of another file when this one is let go of.
    holds: bool,
    /// Something else knows it by its number and does not hold it: a rule of Landlock, or a
    /// socket that is bound to it.
    known: bool,
}

impl Node {
    /// The file whose attributes and contents it has.
    fn real(&self) -> InodeId {
        self.upper.unwrap_or_else(|| self.lowers[0].1)
    }

    fn is_merged(&self) -> bool {
        self.lowers.len() + usize::from(self.upper.is_some()) > 1
    }
}

#[derive(Debug, Default)]
struct Nodes {
    all: BTreeMap<Ino, Node>,
    /// The node of each file of a layer that has one.
    by_real: BTreeMap<InodeId, Ino>,
    /// A file of a lower layer with several names is as many files here, as each is copied up
    /// on its own: these go by the name.
    by_name: BTreeMap<(Ino, Vec<u8>), Ino>,
    last: u64,
}

impl Nodes {
    fn add(&mut self, node: Node) -> Ino {
        self.last += 1;
        let ino = Ino(self.last);
        self.all.insert(ino, node);
        ino
    }

    fn change(&mut self, ino: Ino, change: impl FnOnce(&mut Node)) {
        if let Some(node) = self.all.get_mut(&ino) {
            change(node);
        }
    }

    /// Whether the directory `above` is `dir`, or one `dir` is in.
    fn is_above(&self, above: Ino, dir: Ino) -> bool {
        let mut climb = Climb::from(dir);
        let mut at = dir;
        while at != above {
            match self.all.get(&at) {
                Some(node) if at != Ino::ROOT && climb.goes(node.parent) => at = node.parent,
                _ => return false,
            }
        }
        true
    }

    /// Forgets the node `ino`, which has no name and is not in use.
    fn forget(&mut self, ino: Ino) {
        let Some(node) = self.all.remove(&ino) else {
            return;
        };
        let lowers = node.lowers.into_iter().map(|(_, lower)| lower);
        for real in node.upper.into_iter().chain(lowers) {
            if self.by_real.get(&real) == Some(&ino) {
                self.by_real.remove(&real);
            }
        }
        for name in &node.names {
            if self.by_name.get(name) == Some(&ino) {
                self.by_name.remove(name);
            }
        }
    }
}

/// An overlay that is mounted.
#[derive(Debug)]
pub(crate) struct Overlay {
    /// The upper layer, and the directory files are made in before they are put there.
    upper: Option<(InodeId, InodeId)>,
    /// The lower layers, the one on top first.
    lowers: Vec<InodeId>,
    /// The filesystems the layers are in, that of the upper one first, by the mount that owns
    /// each, with the device that files of it are on where the overlay has no one device.
    systems: Vec<(Option<MountId>, DevNumber)>,
    /// How far the number of the filesystem is shifted into that of an inode, with `xino`.
    shift: Option<u32>,
    /// What the names of its own attributes start with.
    prefix: &'static [u8],
    /// Whether it may not have any: it is mounted by who may not set those.
    no_xattr: bool,
    redirect: Redirect,
    pub(crate) volatile: bool,
    cred: Cred,
    pub(crate) shown: String,
    depth: u32,
    nodes: RefCell<Nodes>,
    /// How many nodes there may be before those nothing uses are forgotten.
    crowd: Cell<usize>,
    /// The number of the next file made in the work directory.
    next: Cell<u64>,
}

impl Overlay {
    fn is_crowded(&self) -> bool {
        self.nodes.borrow().all.len() > self.crowd.get()
    }

    /// Forgets the nodes that nothing uses and that come out the same when they are looked up
    /// again. Those of the directories above one that stays do too.
    fn thin_out(&self, watched: impl Fn(Ino) -> bool) {
        let mut nodes = self.nodes.borrow_mut();
        let stays = |ino: Ino, node: &Node| {
            // Where no attribute tells the origin, only the node knows it.
            let has_origin = self.no_xattr && node.upper.is_some() && node.origin.is_some();
            ino == Ino::ROOT || node.held > 0 || node.known || has_origin || watched(ino)
        };
        let all = nodes.all.iter();
        let mut left: Vec<Ino> = all
            .filter(|(ino, node)| stays(**ino, node))
            .map(|(ino, _)| *ino)
            .collect();
        let mut stay = BTreeSet::new();
        while let Some(ino) = left.pop() {
            if stay.insert(ino)
                && let Some(node) = nodes.all.get(&ino)
            {
                left.push(node.parent);
                left.extend(node.names.iter().map(|(dir, _)| *dir));
            }
        }
        let gone: Vec<Ino> = (nodes.all.keys().copied())
            .filter(|ino| !stay.contains(ino))
            .collect();
        for ino in gone {
            nodes.forget(ino);
        }
        self.crowd.set(MOST_NODES.max(nodes.all.len() * 2));
    }

    fn node(&self, ino: Ino) -> Option<Node> {
        self.nodes.borrow().all.get(&ino).cloned()
    }

    /// Whether the file `real` of a layer is of the upper one.
    pub(super) fn is_upper(&self, real: InodeId) -> bool {
        self.upper
            .is_some_and(|(upper, _)| upper.mount == real.mount)
    }

    fn temporary(&self) -> Vec<u8> {
        self.next.set(self.next.get() + 1);
        format!("#{:x}", self.next.get()).into_bytes()
    }

    /// Whether all layers are in one filesystem, so that its numbers tell all files apart.
    fn is_one_device(&self) -> bool {
        let used = self.systems.iter().filter(|(owner, _)| owner.is_some());
        used.count() == 1
    }

    /// The name an attribute has in a layer: one that looks like an attribute of an overlay is
    /// kept apart from those of this one.
    fn escaped(&self, name: &[u8]) -> Vec<u8> {
        match name.strip_prefix(self.prefix) {
            Some(rest) => [self.prefix, b"overlay.", rest].concat(),
            None => name.to_vec(),
        }
    }

    /// The name here of an attribute in a layer; `None` for one of the overlay itself.
    fn unescaped(&self, name: Vec<u8>) -> Option<Vec<u8>> {
        match name.strip_prefix(self.prefix) {
            Some(rest) => {
                let rest = rest.strip_prefix(b"overlay.")?;
                Some([self.prefix, rest].concat())
            }
            None => Some(name),
        }
    }
}

impl Vfs {
    /// Forgets what too many lookups left in the overlays. No call may be running: it has the
    /// nodes it found.
    pub(crate) fn tend_overlays(&mut self) {
        if !self.crowded.replace(false) {
            return;
        }
        for (id, mount) in self.mounts() {
            if let Some(overlay) = mount
                .overlay
                .as_ref()
                .filter(|overlay| overlay.is_crowded())
            {
                overlay.thin_out(|ino| self.is_watched(id, ino));
            }
        }
    }

    /// Keeps a node that a rule of Landlock or a socket is known by, for as long as it has a
    /// name.
    pub(crate) fn keep_known(&self, node: Vnode) {
        if let Vnode::Inode(id) = node
            && let Some(overlay) = self.overlay(id.mount)
        {
            let mut nodes = overlay.nodes.borrow_mut();
            nodes.change(id.ino, |node| node.known = true);
        }
    }

    /// The overlay the mount `id` shows.
    pub(crate) fn overlay(&self, id: MountId) -> Option<Rc<Overlay>> {
        self.mounts[self.owner(id)].overlay.clone()
    }

    /// A mount of a new overlay, in no place yet.
    ///
    /// # Errors
    /// `EINVAL` for layers that cannot be one, `ELOOP` for lower ones that are in another, and
    /// what making the work directory failed with.
    pub(crate) fn mount_overlay(&mut self, plan: Plan, now: Timespec) -> Result<MountId, Errno> {
        let depth = self.check_layers(&plan)?;
        // The layers, and the overlay itself.
        self.may_add_mounts(plan.lowers.len() + 2)?;
        let seen = plan.upper.map(|(_, base)| base.mount);
        if let Some((_, base)) = plan.upper {
            self.may_work(base)?;
        }
        // Each layer is a mount of its own, which nobody else sees: it stays when the one it
        // was named by is taken away.
        let layer = |vfs: &mut Self, at: InodeId| {
            let mount = vfs.again(Vnode::Inode(at));
            InodeId { mount, ino: at.ino }
        };
        let upper = plan.upper.map(|(upper, base)| {
            let upper = layer(self, upper);
            let mount = upper.mount;
            let base = InodeId {
                mount,
                ino: base.ino,
            };
            (upper, base)
        });
        let lowers: Vec<InodeId> = plan.lowers.iter().map(|at| layer(self, *at)).collect();
        let no_xattr = !plan.user_xattr && !plan.cred.can(crate::task::caps::cap::SYS_ADMIN);
        let work = match upper {
            Some((_, base)) => {
                let cleared = self.clear_work(base, seen.unwrap_or(base.mount), &plan.cred, now);
                let made = cleared
                    .and_then(|()| self.work_directory(base, plan.volatile, &plan.cred, now));
                match made {
                    Ok(work) => Some(work),
                    Err(errno) => {
                        self.drop_layers(upper.map(|(upper, _)| upper), &lowers);
                        return Err(errno);
                    }
                }
            }
            None => None,
        };
        if let Some(work) = work {
            self.acquire(Vnode::Inode(work));
        }
        let mut systems = vec![match upper {
            Some((upper, _)) => (Some(self.owner(upper.mount)), Self::device_of(upper.mount)),
            None => (None, DevNumber::NONE),
        }];
        for lower in &lowers {
            let owner = Some(self.owner(lower.mount));
            if !systems.iter().any(|(known, _)| *known == owner) {
                systems.push((owner, Self::device_of(lower.mount)));
            }
        }
        // Where all files are in one filesystem their numbers are apart as they are.
        let shown = if plan.xino && systems.iter().filter(|(owner, _)| owner.is_some()).count() > 1
        {
            plan.shown + ",xino=on"
        } else {
            plan.shown
        };
        let bits = (systems.len() - 1).max(1).ilog2() + 2;
        let mut nodes = Nodes::default();
        let root = Node {
            upper: upper.map(|(upper, _)| upper),
            lowers: (1..).zip(lowers.iter().copied()).collect(),
            dir: true,
            parent: Ino::ROOT,
            names: BTreeSet::new(),
            origin: lowers.first().copied(),
            redirect: None,
            refused: false,
            held: 0,
            holds: false,
            known: false,
        };
        let reals: Vec<InodeId> = root
            .upper
            .into_iter()
            .chain(lowers.iter().copied())
            .collect();
        let ino = nodes.add(root);
        nodes
            .by_real
            .extend(reals.into_iter().map(|real| (real, ino)));
        let overlay = Overlay {
            upper: upper.and_then(|(upper, _)| Some((upper, work?))),
            lowers,
            systems,
            shift: plan.xino.then_some(65 - bits),
            prefix: if plan.user_xattr {
                b"user.overlay."
            } else {
                b"trusted.overlay."
            },
            no_xattr,
            redirect: plan.redirect,
            volatile: plan.volatile,
            cred: plan.cred,
            shown,
            depth,
            crowd: Cell::new(MOST_NODES),
            nodes: RefCell::new(nodes),
            next: Cell::new(0),
        };
        Ok(self.push_overlay(Rc::new(overlay)))
    }

    /// The device the files of the layer mounted as `layer` are on where the overlay has no one
    /// device: a number no mount that is seen has.
    fn device_of(layer: MountId) -> DevNumber {
        DevNumber {
            major: 0,
            minor: layer.0 + 1,
        }
    }

    /// Whether the directories of `plan` can be the layers of one overlay. Returns how many
    /// overlays are on each other then.
    fn check_layers(&self, plan: &Plan) -> Result<u32, Errno> {
        let mut depth = 0;
        let mut traps = BTreeSet::new();
        let real = |id: InodeId| self.canon(id);
        if let Some((upper, work)) = plan.upper {
            // The two are in one mount, and neither is in the other.
            if upper.mount != work.mount
                || self.is_ancestor(upper, work)
                || self.is_ancestor(work, upper)
                || self.overlay(upper.mount).is_some()
                || self.read_only(Vnode::Inode(upper))
            {
                return Err(Errno::EINVAL);
            }
            traps.extend([real(upper), real(work)]);
        }
        for lower in &plan.lowers {
            if !traps.insert(real(*lower)) {
                return Err(Errno::ELOOP);
            }
            let under = self.overlay(lower.mount).map_or(0, |under| under.depth);
            depth = depth.max(under);
        }
        // What the layers have above them in common is gone through once, and so is what goes in
        // a circle.
        let mut passed = BTreeSet::new();
        for lower in &plan.lowers {
            let mut at = *lower;
            while passed.insert(real(at)) {
                let above = self.mem_parent(at);
                if above == at {
                    break;
                }
                if traps.contains(&real(above)) {
                    return Err(Errno::ELOOP);
                }
                at = above;
            }
        }
        if depth >= MAX_DEPTH {
            return Err(Errno::EINVAL);
        }
        Ok(depth + 1)
    }

    /// `EINVAL` for a work directory an overlay that was not made durable left.
    fn may_work(&self, base: InodeId) -> Result<(), Errno> {
        let mut at = base;
        for name in [&b"work"[..], b"incompat", b"volatile"] {
            match self.entry(at, name) {
                Some(found) => at = found,
                None => return Ok(()),
            }
        }
        Err(Errno::EINVAL)
    }

    /// Removes the directory `work` of `base`, which an overlay that was there before left. This
    /// is done as who mounts the overlay, `cred`, could do it: a directory of another user is
    /// not theirs to delete for having been named here.
    ///
    /// What overlays leave is files, whiteouts and empty directories, and `incompat` with those
    /// in it. Linux looks as deep as that and no deeper (`ovl_workdir_cleanup`), and so does
    /// this: with more in it the directory was not one an overlay worked in.
    ///
    /// # Errors
    /// What `unlinkat` says. Linux mounts the overlay read-only then; here who asked for an
    /// upper layer is told that there is none.
    fn clear_work(
        &mut self,
        base: InodeId,
        seen: MountId,
        cred: &Cred,
        now: Timespec,
    ) -> Result<(), Errno> {
        let Some(work) = self.entry(base, b"work") else {
            return Ok(());
        };
        if self.is_directory(work) {
            // None of it goes where the whole of it cannot.
            self.may_change(base, cred)?;
            for (name, found) in self.children(work) {
                if self.is_directory(found) {
                    for (inner, _) in self.children(found) {
                        self.remove_as(found, &inner, seen, cred, now)?;
                    }
                }
                self.remove_as(work, &name, seen, cred, now)?;
            }
        }
        self.remove_as(base, b"work", seen, cred, now)
    }

    /// Makes the directory `work` in `base`.
    fn work_directory(
        &mut self,
        base: InodeId,
        volatile: bool,
        cred: &Cred,
        now: Timespec,
    ) -> Result<InodeId, Errno> {
        self.may_change(base, cred)?;
        let work = self.create(base, b"work".to_vec(), Kind::Dir, 0, cred, now)?;
        if volatile {
            let inside = self.create(work, b"incompat".to_vec(), Kind::Dir, 0, cred, now)?;
            self.create(inside, b"volatile".to_vec(), Kind::Dir, 0, cred, now)?;
        }
        Ok(work)
    }

    fn drop_layers(&mut self, upper: Option<InodeId>, lowers: &[InodeId]) {
        for layer in upper.iter().chain(lowers) {
            self.release(Vnode::Inode(*layer));
        }
    }

    /// Lets go of the layers of an overlay that is mounted nowhere and not in use.
    pub(super) fn drop_overlay(&mut self, overlay: &Overlay) {
        if let Some((_, work)) = overlay.upper {
            self.release(Vnode::Inode(work));
        }
        self.drop_layers(overlay.upper.map(|(upper, _)| upper), &overlay.lowers);
    }

    /// The directory whose filesystem an overlay has its room from: the upper layer, or the
    /// lower one on top.
    pub(crate) fn overlay_base(&self, id: MountId) -> Option<InodeId> {
        let overlay = self.overlay(id)?;
        let upper = overlay.upper.map(|(upper, _)| upper);
        upper.or_else(|| overlay.lowers.first().copied())
    }

    /// Whether the overlay mounted as `id` has no layer that is written.
    pub(crate) fn is_lower_only(&self, id: MountId) -> bool {
        self.overlay(id)
            .is_some_and(|overlay| overlay.upper.is_none())
    }

    /// Whether `cred` may add an entry to the directory `dir` of a layer.
    fn may_change(&self, dir: InodeId, cred: &Cred) -> Result<(), Errno> {
        let attr = self.attr_of(dir).ok_or(Errno::ESTALE)?;
        if attr.nlink == 0 {
            return Err(Errno::ENOENT);
        }
        self.require_writable_mount(Vnode::Inode(dir))?;
        self.require_unflagged(Vnode::Inode(dir), flag::IMMUTABLE)?;
        if attr.permits(cred, MAY_WRITE | MAY_EXEC) {
            Ok(())
        } else {
            Err(Errno::EACCES)
        }
    }

    /// Removes the entry `name` of the directory `dir` of a layer, as `cred` would with
    /// `unlinkat` in the mount `seen`, which the layer was named in.
    fn remove_as(
        &mut self,
        dir: InodeId,
        name: &[u8],
        seen: MountId,
        cred: &Cred,
        now: Timespec,
    ) -> Result<(), Errno> {
        let found = self.entry(dir, name).ok_or(Errno::ENOENT)?;
        self.may_change(dir, cred)?;
        self.require_unflagged(Vnode::Inode(dir), flag::APPEND)?;
        self.require_unflagged(Vnode::Inode(found), flag::IMMUTABLE | flag::APPEND)?;
        let (above, victim) = (self.attr_of(dir), self.attr_of(found));
        let (above, victim) = (above.ok_or(Errno::ESTALE)?, victim.ok_or(Errno::ESTALE)?);
        if above.perm & S_ISVTX != 0 && !cred.owns(above.uid) && !cred.owns(victim.uid) {
            return Err(Errno::EPERM);
        }
        if self.is_mountpoint(Vnode::Inode(found).in_mount(seen)) {
            return Err(Errno::EBUSY);
        }
        if victim.is_dir() && !self.dir_is_empty(found) {
            return Err(Errno::ENOTEMPTY);
        }
        self.remove_entry(dir, name, now)
    }

    /// The entries of a directory of a layer, which may be an overlay itself.
    fn children(&self, dir: InodeId) -> Vec<(Vec<u8>, InodeId)> {
        let mount = dir.mount;
        if let Some(overlay) = self.overlay(mount) {
            return self
                .overlay_names(&overlay, dir.ino)
                .into_keys()
                .filter_map(|name| {
                    let found = self.entry(dir, &name)?;
                    Some((name, found))
                })
                .collect();
        }
        let entries = self.store(mount).read_dir(dir.ino, None, usize::MAX);
        let entries = entries.unwrap_or_default().into_iter();
        entries
            .map(|entry| {
                let ino = entry.ino;
                (entry.name, InodeId { mount, ino })
            })
            .collect()
    }

    /// Whether a file of a layer says that there is none of its name.
    fn is_whiteout(&self, real: InodeId) -> bool {
        self.attr_of(real)
            .is_some_and(|attr| attr.kind == FileType::CharDev && attr.rdev == DevNumber::NONE)
    }

    fn is_directory(&self, real: InodeId) -> bool {
        self.attr_of(real).is_some_and(|attr| attr.is_dir())
    }

    /// The attribute `name` of the overlay on a file of a layer.
    fn mark(&self, overlay: &Overlay, real: InodeId, name: &[u8]) -> Option<Vec<u8>> {
        if overlay.no_xattr {
            return None;
        }
        let name = [overlay.prefix, name].concat();
        // Of an overlay under this one, where the name it has is kept apart.
        self.xattrs_of(real).remove(&name)
    }

    /// # Errors
    /// `EIO` where the overlay may not have attributes.
    fn set_mark(
        &mut self,
        overlay: &Overlay,
        real: InodeId,
        name: &[u8],
        value: &[u8],
    ) -> Result<(), Errno> {
        if overlay.no_xattr {
            return Err(Errno::EIO);
        }
        let name = [overlay.prefix, name].concat();
        self.keep_xattr(self.canon(real), &name, value)
    }

    fn is_opaque(&self, overlay: &Overlay, real: InodeId) -> bool {
        self.mark(overlay, real, b"opaque").as_deref() == Some(b"y")
    }

    /// The file of a lower layer that one of the upper layer says it was copied from.
    fn origin_of(&self, overlay: &Overlay, real: InodeId) -> Option<InodeId> {
        let mark = self.mark(overlay, real, b"origin")?;
        if mark.len() != ORIGIN_LEN || mark[..2] != ORIGIN {
            return None;
        }
        let word = |at: usize| u64::from_le_bytes(mark[at..at + 8].try_into().expect("eight"));
        let (device, ino) = (word(5), Ino(word(21)));
        let layer = overlay.lowers.iter().find(|layer| {
            let owner = self.owner(layer.mount);
            self.mounts[owner].dev.encode() == device
        })?;
        let mount = layer.mount;
        let origin = InodeId { mount, ino };
        let found = self.attr_of(origin)?;
        let same = self.attr_of(real)?.kind == found.kind;
        (same && found.nlink == 1).then_some(origin)
    }

    fn mark_origin(&mut self, overlay: &Overlay, real: InodeId, origin: InodeId) {
        let owner = self.owner(origin.mount);
        let device = self.mounts[owner].dev.encode();
        let mut mark = vec![ORIGIN[0], ORIGIN[1], 29, 0, 0x81];
        mark.extend_from_slice(&device.to_le_bytes());
        mark.extend_from_slice(&[0; 8]);
        mark.extend_from_slice(&origin.ino.0.to_le_bytes());
        // Where there are no attributes, the number does not outlive the mount.
        let _ = self.set_mark(overlay, real, b"origin", &mark);
    }

    /// The directories of the lower layers after `layer` in which a directory that was moved
    /// was, and its name there. `places` are those its own name is looked up in.
    fn redirected(
        &self,
        overlay: &Overlay,
        layer: usize,
        redirect: &[u8],
        places: &[Place],
    ) -> Option<(Vec<Place>, Vec<u8>)> {
        let after = |place: &&Place| place.0 > layer;
        let Some(path) = redirect.strip_prefix(b"/") else {
            let plain = !redirect.is_empty() && !redirect.contains(&b'/');
            let places = places.iter().filter(after).copied().collect();
            return plain.then(|| (places, redirect.to_vec()));
        };
        let mut parts: Vec<&[u8]> = path.split(|byte| *byte == b'/').collect();
        let name = parts.pop().filter(|name| !name.is_empty())?;
        let roots = (1..).zip(overlay.lowers.iter().copied());
        let places = roots
            .filter(|(number, _)| *number > layer)
            .filter_map(|(number, root)| {
                let mut at = root;
                for part in &parts {
                    at = self.entry(at, part)?;
                }
                Some((number, at))
            });
        Some((places.collect(), name.to_vec()))
    }

    /// The entry `name` of a directory of an overlay.
    pub(super) fn overlay_entry(
        &self,
        overlay: &Overlay,
        dir: InodeId,
        name: &[u8],
    ) -> Option<InodeId> {
        let parent = overlay.node(dir.ino).filter(|node| node.dir)?;
        let real = match parent.upper {
            Some(upper) => self.entry(upper, name),
            None => None,
        };
        if real.is_some_and(|real| self.is_whiteout(real)) {
            return None;
        }
        let mut found = Node {
            upper: real,
            lowers: Vec::new(),
            dir: real.is_some_and(|real| self.is_directory(real)),
            parent: dir.ino,
            names: BTreeSet::from([(dir.ino, name.to_vec())]),
            origin: None,
            redirect: None,
            refused: false,
            held: 0,
            holds: false,
            known: false,
        };
        let (mut places, mut wanted) = (parent.lowers, name.to_vec());
        let mut above = real.map(|real| (0, real));
        let mut at = 0;
        loop {
            // What is found in a layer says whether those below are looked in, and where.
            if let Some((layer, real)) = above.take() {
                if !self.is_directory(real) {
                    found.refused = self.mark(overlay, real, b"metacopy").is_some();
                    break;
                }
                if self.is_opaque(overlay, real) {
                    break;
                }
                if let Some(redirect) = self.mark(overlay, real, b"redirect") {
                    let followed = (overlay.redirect != Redirect::Refuse)
                        .then(|| self.redirected(overlay, layer, &redirect, &places))
                        .flatten();
                    let Some(followed) = followed else {
                        found.refused = true;
                        break;
                    };
                    (places, wanted) = followed;
                    at = 0;
                    if layer == 0 {
                        found.redirect = Some(redirect);
                    }
                }
            }
            let Some((layer, lower)) = places.get(at).copied() else {
                break;
            };
            at += 1;
            let Some(real) = self.entry(lower, &wanted) else {
                continue;
            };
            let dir = self.is_directory(real);
            let first = found.upper.is_none() && found.lowers.is_empty();
            if self.is_whiteout(real) || (!dir && !first) {
                break;
            }
            found.dir = dir;
            found.lowers.push((layer, real));
            above = Some((layer, real));
        }
        if found.upper.is_none() && found.lowers.is_empty() {
            return None;
        }
        let mount = dir.mount;
        let ino = self.overlay_node(overlay, found)?;
        Some(InodeId { mount, ino })
    }

    /// The node there is of the file `found` describes, or a new one. Nothing for a directory
    /// that was moved in its layer to below where it still is here: as Linux has it, the two
    /// are not to be in each other, and until the other is looked up where it is now there is
    /// no such entry.
    fn overlay_node(&self, overlay: &Overlay, mut found: Node) -> Option<Ino> {
        let real = found.real();
        let name = found
            .names
            .first()
            .cloned()
            .expect("it has just been found");
        let by_name = found.upper.is_none() && !found.dir && self.has_names(real);
        let links = |real| self.attr_of(real).map_or(1, |attr| attr.nlink);
        let mut nodes = overlay.nodes.borrow_mut();
        let known = if by_name {
            nodes.by_name.get(&name)
        } else {
            nodes.by_real.get(&real)
        };
        if let Some(ino) = known.copied() {
            let moves = |node: &Node| node.dir && (node.parent != name.0 || ino == Ino::ROOT);
            if nodes.all.get(&ino).is_some_and(moves) && nodes.is_above(ino, name.0) {
                return None;
            }
            nodes.change(ino, |node| {
                if node.dir {
                    node.parent = name.0;
                    node.names.clear();
                }
                // A file that is renamed in its layer leaves a name here each time.
                if node.names.len() >= FEW_NAMES
                    && node.names.len() >= usize::try_from(links(real)).unwrap_or(FEW_NAMES)
                {
                    node.names.clear();
                }
                node.names.insert(name);
            });
            return Some(ino);
        }
        found.origin = match found.upper {
            Some(upper) if !found.dir => self.origin_of(overlay, upper),
            _ => found.lowers.first().map(|(_, lower)| *lower),
        };
        let reals: Vec<InodeId> = found
            .upper
            .into_iter()
            .chain(found.lowers.iter().map(|(_, lower)| *lower))
            .collect();
        let ino = nodes.add(found);
        if nodes.all.len() > overlay.crowd.get() {
            self.crowded.set(true);
        }
        if by_name {
            nodes.by_name.insert(name, ino);
        } else {
            nodes
                .by_real
                .extend(reals.into_iter().map(|real| (real, ino)));
        }
        Some(ino)
    }

    /// Whether a file of a layer has more than one name.
    fn has_names(&self, real: InodeId) -> bool {
        self.attr_of(real).is_some_and(|attr| attr.nlink > 1)
    }

    /// The names in a directory of an overlay, each with the file of the layer it is of.
    fn overlay_names(&self, overlay: &Overlay, dir: Ino) -> BTreeMap<Vec<u8>, InodeId> {
        let mut names = BTreeMap::new();
        let Some(node) = overlay.node(dir) else {
            return names;
        };
        let mut hidden = BTreeSet::new();
        let lowers = node.lowers.iter().map(|(_, lower)| *lower);
        for real in node.upper.into_iter().chain(lowers) {
            for (name, found) in self.children(real) {
                if hidden.contains(&name) || names.contains_key(&name) {
                    continue;
                }
                if self.is_whiteout(found) {
                    hidden.insert(name);
                } else {
                    names.insert(name, found);
                }
            }
        }
        names
    }

    pub(super) fn overlay_is_empty(&self, overlay: &Overlay, dir: InodeId) -> bool {
        self.overlay_names(overlay, dir.ino).is_empty()
    }

    /// The entries of a directory of an overlay, as `getdents64` has them.
    pub(super) fn overlay_list(&self, overlay: &Overlay, dir: InodeId) -> Vec<DirEntry> {
        let names = self.overlay_names(overlay, dir.ino);
        let entries = names.into_iter().filter_map(|(name, real)| {
            let attr = self.attr_of(real)?;
            let ino = if attr.is_dir() {
                // That of a directory is the one of the lower layer on top that has it.
                let found = self.overlay_entry(overlay, dir, &name)?;
                self.inode_attr(found).ino
            } else {
                let of = self.origin_of(overlay, real).unwrap_or(real);
                self.overlay_number(overlay, dir.mount, of, Ino(0), false).1
            };
            let kind = attr.kind;
            Some(DirEntry { name, ino, kind })
        });
        entries.collect()
    }

    /// The device and the number the file `of` of a layer has as the node `ino`.
    fn overlay_number(
        &self,
        overlay: &Overlay,
        mount: MountId,
        of: InodeId,
        ino: Ino,
        dir: bool,
    ) -> (DevNumber, u64) {
        let own = self.mounts[mount].dev;
        let real = self.attr_of(of).map_or(0, |attr| attr.ino);
        if overlay.is_one_device() {
            return (own, real);
        }
        let owner = Some(self.owner(of.mount));
        let mut systems = (0_u64..).zip(&overlay.systems);
        let (number, device) = systems
            .find(|(_, (known, _))| *known == owner)
            .map_or((0, own), |(number, (_, device))| (number, *device));
        match overlay.shift {
            Some(shift) if real >> shift == 0 => (own, real | number << shift),
            // A directory is on the device of the overlay, with a number that is only of this
            // mount.
            _ if dir => (own, ino.0),
            _ => (device, real),
        }
    }

    /// The device the file `id` is on.
    pub(crate) fn device(&self, node: Vnode) -> DevNumber {
        let mount = self.mount_of(node);
        let own = self.mounts[mount].dev;
        let (Some(overlay), Vnode::Inode(id)) = (self.overlay(mount), node) else {
            return own;
        };
        overlay.node(id.ino).map_or(own, |node| {
            let of = node.origin.unwrap_or_else(|| node.real());
            self.overlay_number(&overlay, mount, of, id.ino, node.dir).0
        })
    }

    /// The attributes of a node. The layers may be changed under an overlay, which then has
    /// nodes with no file: those have the attributes of an empty one that was removed.
    pub(super) fn overlay_attr(&self, overlay: &Overlay, id: InodeId) -> Attr {
        let node = overlay.node(id.ino);
        let attr = node.as_ref().and_then(|node| self.attr_of(node.real()));
        let (Some(node), Some(mut attr)) = (node, attr) else {
            return Attr::gone(id);
        };
        let of = node.origin.unwrap_or_else(|| node.real());
        attr.ino = self
            .overlay_number(overlay, id.mount, of, id.ino, node.dir)
            .1;
        attr.mount = id.mount;
        if node.dir && node.names.is_empty() && id.ino != Ino::ROOT {
            attr.nlink = 0;
        } else if node.dir && node.is_merged() {
            attr.nlink = 1;
        }
        attr
    }

    pub(super) fn overlay_has(overlay: &Overlay, id: InodeId) -> bool {
        overlay.nodes.borrow().all.contains_key(&id.ino)
    }

    /// The file of a layer a node is now.
    pub(super) fn overlay_real(overlay: &Overlay, id: InodeId) -> Option<InodeId> {
        overlay.node(id.ino).map(|node| node.real())
    }

    /// `EPERM` for a node made in a way that is not followed: a directory that was moved, where
    /// that is refused, and a file whose contents are in another layer (`metacopy`).
    pub(crate) fn require_followed(&self, node: Vnode) -> Result<(), Errno> {
        let Vnode::Inode(id) = node else {
            return Ok(());
        };
        let Some(overlay) = self.overlay(id.mount) else {
            return Ok(());
        };
        match overlay.node(id.ino) {
            Some(node) if node.refused => Err(Errno::EPERM),
            _ => Ok(()),
        }
    }

    pub(super) fn overlay_parent(overlay: &Overlay, id: InodeId) -> InodeId {
        let parent = overlay.node(id.ino).map_or(Ino::ROOT, |node| {
            if node.dir {
                node.parent
            } else {
                node.names.first().map_or(Ino::ROOT, |(dir, _)| *dir)
            }
        });
        InodeId {
            mount: id.mount,
            ino: parent,
        }
    }

    pub(super) fn overlay_links(overlay: &Overlay, id: InodeId) -> Vec<(InodeId, Vec<u8>)> {
        let names = overlay.node(id.ino).map(|node| node.names);
        let mount = id.mount;
        let names = names.unwrap_or_default().into_iter();
        names
            .map(|(ino, name)| (InodeId { mount, ino }, name))
            .collect()
    }

    /// A node is in use: what it is of stays too.
    pub(super) fn overlay_acquire(&mut self, overlay: &Overlay, id: InodeId) {
        let mut real = None;
        overlay.nodes.borrow_mut().change(id.ino, |node| {
            node.held += 1;
            real = (node.held == 1).then(|| node.real());
        });
        if let Some(real) = real.filter(|real| self.exists(*real)) {
            self.acquire(Vnode::Inode(real));
            let mut nodes = overlay.nodes.borrow_mut();
            nodes.change(id.ino, |node| node.holds = true);
        }
    }

    pub(super) fn overlay_release(&mut self, overlay: &Overlay, id: InodeId) {
        let mut real = None;
        overlay.nodes.borrow_mut().change(id.ino, |node| {
            node.held = node.held.saturating_sub(1);
            if node.held == 0 && std::mem::take(&mut node.holds) {
                real = Some(node.real());
            }
        });
        if let Some(real) = real {
            self.release(Vnode::Inode(real));
        }
        self.overlay_settle(overlay, id);
    }

    /// Forgets a node that lost its last name and is not in use.
    fn overlay_settle(&mut self, overlay: &Overlay, id: InodeId) {
        let Some(node) = overlay.node(id.ino) else {
            return;
        };
        let named = !node.names.is_empty() || id.ino == Ino::ROOT;
        if named || node.held > 0 {
            return;
        }
        // A file with a name nobody has looked up yet is still there.
        let elsewhere = node.upper.filter(|_| !node.dir);
        if elsewhere.is_some_and(|real| self.attr_of(real).is_some_and(|attr| attr.nlink > 0)) {
            return;
        }
        overlay.nodes.borrow_mut().forget(id.ino);
        if node.dir {
            self.gone_dirs.insert(self.canon(id));
        }
        self.reap(self.owner(id.mount), vec![id.ino]);
    }

    /// Makes sure that the file `id` may be changed: one of a lower layer of an overlay is
    /// copied up.
    ///
    /// # Errors
    /// `EROFS` where there is no upper layer, `EOVERFLOW` for a file of an owner who mounted
    /// the overlay has no name for, and what the copy failed with.
    pub(crate) fn copy_up(&mut self, id: InodeId, now: Timespec) -> Result<(), Errno> {
        match self.overlay(id.mount) {
            Some(overlay) => self.raise(&overlay, id.ino, now).map(|_| ()),
            None => Ok(()),
        }
    }

    /// The node `ino` in the upper layer, where it is copied first if it is not there, after the
    /// directories it is in.
    pub(super) fn raise(
        &mut self,
        overlay: &Overlay,
        ino: Ino,
        now: Timespec,
    ) -> Result<InodeId, Errno> {
        // There may be more directories above it than the stack has room for.
        let mut way = Vec::new();
        let mut at = ino;
        let mut climb = Climb::from(ino);
        let mut real = loop {
            let node = overlay.node(at).ok_or(Errno::ESTALE)?;
            if node.upper.is_some() {
                break node.upper;
            }
            self.may_raise(overlay, &node)?;
            way.push(at);
            match node.names.first() {
                Some((dir, _)) if climb.goes(*dir) => at = *dir,
                Some(_) => return Err(Errno::ELOOP),
                None if node.dir => return Err(Errno::ESTALE),
                None => break None,
            }
        };
        for ino in way.into_iter().rev() {
            let above = match real {
                Some(real) => Some(self.written_dir(overlay, real)?),
                None => None,
            };
            real = Some(self.raise_one(overlay, ino, above, now)?);
        }
        real.ok_or(Errno::ESTALE)
    }

    /// Whether a node of a lower layer may be copied up.
    fn may_raise(&self, overlay: &Overlay, node: &Node) -> Result<(), Errno> {
        if overlay.upper.is_none() {
            return Err(Errno::EROFS);
        }
        if node.refused {
            return Err(Errno::EPERM);
        }
        let attr = self.attr_of(node.real()).ok_or(Errno::ESTALE)?;
        let owners = &overlay.cred.user_ns;
        if owners.show(IdKind::User, attr.uid).is_none()
            || owners.show(IdKind::Group, attr.gid).is_none()
        {
            return Err(Errno::EOVERFLOW);
        }
        Ok(())
    }

    /// Copies the node `ino` of a lower layer up, into the directory `above` of the upper one
    /// where it has a name.
    fn raise_one(
        &mut self,
        overlay: &Overlay,
        ino: Ino,
        above: Option<InodeId>,
        now: Timespec,
    ) -> Result<InodeId, Errno> {
        let node = overlay.node(ino).ok_or(Errno::ESTALE)?;
        let (_, work) = overlay.upper.ok_or(Errno::EROFS)?;
        let lower = node.real();
        let attr = self.attr_of(lower).ok_or(Errno::ESTALE)?;
        let place = node.names.first().cloned();
        let temporary = overlay.temporary();
        let made = self.copy_of(overlay, work, &temporary, lower, &attr, now);
        let real = match made {
            Ok(real) => real,
            Err(errno) => {
                self.remove_entry(work, &temporary, now).ok();
                return Err(errno);
            }
        };
        if node.held > 0 {
            self.acquire(Vnode::Inode(real));
        }
        let put = match (place, above) {
            (Some((_, name)), Some(above)) => self.keeping_times(above, now, |vfs| {
                vfs.rename(work, &temporary, above, name, now)
            }),
            // A file that is open and has no name gets none.
            _ => self.remove_entry(work, &temporary, now),
        };
        if let Err(errno) = put {
            self.remove_entry(work, &temporary, now).ok();
            if node.held > 0 {
                self.release(Vnode::Inode(real));
            }
            return Err(errno);
        }
        {
            let mut nodes = overlay.nodes.borrow_mut();
            if !node.dir {
                nodes.by_real.remove(&lower);
                for name in &node.names {
                    nodes.by_name.remove(name);
                }
            }
            nodes.by_real.insert(real, ino);
            nodes.change(ino, |node| {
                node.upper = Some(real);
                node.holds = node.held > 0;
                if !node.dir {
                    node.lowers.clear();
                    // Each name of a file with several is another one now.
                    node.origin = node.origin.filter(|_| attr.nlink == 1);
                }
            });
        }
        if node.holds {
            self.release(Vnode::Inode(lower));
        }
        Ok(real)
    }

    /// [`Vfs::raise`] of a directory whose entries change: who mounted the overlay, on whose
    /// behalf that is done, has to be let to.
    fn raise_dir(&mut self, overlay: &Overlay, dir: Ino, now: Timespec) -> Result<InodeId, Errno> {
        let real = self.raise(overlay, dir, now)?;
        self.written_dir(overlay, real)
    }

    /// The directory `real` of the upper layer, where who mounted the overlay may change it.
    fn written_dir(&self, overlay: &Overlay, real: InodeId) -> Result<InodeId, Errno> {
        let attr = self.attr_of(real).ok_or(Errno::ESTALE)?;
        if attr.permits(&overlay.cred, MAY_WRITE | MAY_EXEC) {
            Ok(real)
        } else {
            Err(Errno::EACCES)
        }
    }

    /// Runs `change`, which the times of the directory `dir` of a layer do not show.
    fn keeping_times(
        &mut self,
        dir: InodeId,
        now: Timespec,
        change: impl FnOnce(&mut Self) -> Result<(), Errno>,
    ) -> Result<(), Errno> {
        let attr = self.attr_of(dir).ok_or(Errno::ESTALE)?;
        change(self)?;
        self.set_attr(dir, times_of(&attr), now)
    }

    /// Makes a copy of the file `lower`, whose attributes are `attr`, in the work directory.
    fn copy_of(
        &mut self,
        overlay: &Overlay,
        work: InodeId,
        name: &[u8],
        lower: InodeId,
        attr: &Attr,
        now: Timespec,
    ) -> Result<InodeId, Errno> {
        let kind = match attr.kind {
            FileType::Regular | FileType::Anon => Kind::File,
            FileType::Directory => Kind::Dir,
            FileType::Symlink => Kind::Symlink(self.symlink_target(lower).ok_or(Errno::ESTALE)?),
            FileType::CharDev => Kind::CharDev(attr.rdev),
            FileType::BlockDev => Kind::BlockDev(attr.rdev),
            FileType::Fifo => Kind::Fifo,
            FileType::Socket => Kind::Socket,
        };
        let owner = Cred {
            uid: attr.uid,
            gid: attr.gid,
            ..overlay.cred.clone()
        };
        let real = self.create(work, name.to_vec(), kind, attr.perm, &owner, now)?;
        if attr.kind == FileType::Regular {
            self.copy_contents(lower, real, attr.size, now)?;
        }
        let kept: BTreeMap<Vec<u8>, Vec<u8>> = self
            .xattrs_of(lower)
            .into_iter()
            .filter(|(name, _)| overlay.unescaped(name.clone()).is_some())
            .collect();
        for (name, value) in &kept {
            self.keep_xattr(self.canon(real), name, value)?;
        }
        if attr.is_dir() || attr.nlink == 1 {
            self.mark_origin(overlay, real, lower);
        }
        let own = self.flags(real);
        let flags = own & !flag::COMMON | self.flags(lower) & flag::COMMON;
        if flags != own {
            self.set_flags(real, flags, now)?;
        }
        self.set_attr(real, times_of(attr), now)?;
        Ok(real)
    }

    fn copy_contents(
        &mut self,
        from: InodeId,
        to: InodeId,
        size: u64,
        now: Timespec,
    ) -> Result<(), Errno> {
        let most = usize::try_from(size).unwrap_or(CHUNK).min(CHUNK);
        let mut bytes = vec![0; most];
        let mut at = 0;
        while at < size {
            // Past a hole, which may be far longer than what the file holds.
            at = match self.seek(from, at, Seek::Data) {
                Err(Errno::ENXIO) => break,
                found => found?,
            };
            let data = self.seek(from, at, Seek::Hole)? - at;
            let most = usize::try_from(data).unwrap_or(CHUNK).min(bytes.len());
            let read = self.read(from, at, &mut bytes[..most])?;
            if read == 0 {
                break;
            }
            if bytes[..read].iter().any(|byte| *byte != 0) {
                self.write(to, at, &bytes[..read], now)?;
            }
            at += read as u64;
        }
        if self.inode_attr(to).size != size {
            self.truncate(to, size, now)?;
        }
        Ok(())
    }

    /// Whether a lower layer shows `name` in the directory `dir`: once it is gone from the
    /// upper one, a whiteout has to cover it.
    fn lower_has(&self, overlay: &Overlay, dir: Ino, name: &[u8]) -> bool {
        let lowers = overlay.node(dir).map(|node| node.lowers);
        let mut found = lowers.unwrap_or_default().into_iter();
        let found = found.find_map(|(_, lower)| self.entry(lower, name));
        found.is_some_and(|real| !self.is_whiteout(real))
    }

    /// A whiteout in the work directory, by its name there.
    fn whiteout(
        &mut self,
        overlay: &Overlay,
        work: InodeId,
        now: Timespec,
    ) -> Result<Vec<u8>, Errno> {
        let name = overlay.temporary();
        let kind = Kind::CharDev(DevNumber::NONE);
        self.create(work, name.clone(), kind, 0, &overlay.cred, now)?;
        Ok(name)
    }

    /// Removes the whiteouts in a directory of the upper layer that is empty but for them.
    fn clear_whiteouts(
        &mut self,
        overlay: &Overlay,
        dir: InodeId,
        now: Timespec,
    ) -> Result<(), Errno> {
        for (name, found) in self.children(dir) {
            if self.is_whiteout(found) {
                self.may_change(dir, &overlay.cred)?;
                self.remove_entry(dir, &name, now)?;
            }
        }
        Ok(())
    }

    /// Puts what `make` makes in the upper directory `above` by `name`, in place of a whiteout
    /// where there is one: then it is made in the work directory first.
    fn place_new(
        &mut self,
        overlay: &Overlay,
        above: InodeId,
        name: &[u8],
        now: Timespec,
        make: impl FnOnce(&mut Self, InodeId, Vec<u8>) -> Result<InodeId, Errno>,
    ) -> Result<InodeId, Errno> {
        if self.entry(above, name).is_none() {
            return make(self, above, name.to_vec());
        }
        let (_, work) = overlay.upper.ok_or(Errno::EROFS)?;
        let temporary = overlay.temporary();
        let real = make(self, work, temporary.clone())?;
        let opaque = if self.is_directory(real) {
            self.set_mark(overlay, real, b"opaque", b"y")
        } else {
            Ok(())
        };
        let put = opaque.and_then(|()| self.exchange(work, &temporary, above, name, now));
        let cleared = self.remove_entry(work, &temporary, now);
        put.and(cleared).map(|()| real)
    }

    /// A node for the new file `real` of the upper layer, which `name` in `dir` is.
    fn add_node(&self, overlay: &Overlay, dir: InodeId, name: &[u8], real: InodeId) -> InodeId {
        let node = Node {
            upper: Some(real),
            lowers: Vec::new(),
            dir: self.is_directory(real),
            parent: dir.ino,
            names: BTreeSet::from([(dir.ino, name.to_vec())]),
            origin: None,
            redirect: None,
            refused: false,
            held: 0,
            holds: false,
            known: false,
        };
        let mut nodes = overlay.nodes.borrow_mut();
        let ino = nodes.add(node);
        nodes.by_real.insert(real, ino);
        if nodes.all.len() > overlay.crowd.get() {
            self.crowded.set(true);
        }
        let mount = dir.mount;
        InodeId { mount, ino }
    }

    pub(super) fn overlay_create(
        &mut self,
        overlay: &Overlay,
        (parent, name): (InodeId, Vec<u8>),
        (kind, perm): (Kind, u32),
        cred: &Cred,
        now: Timespec,
    ) -> Result<InodeId, Errno> {
        let isdir = if kind == Kind::Dir {
            inotify::IN_ISDIR
        } else {
            0
        };
        if kind == Kind::CharDev(DevNumber::NONE) {
            return Err(Errno::EPERM);
        }
        let above = self.raise_dir(overlay, parent.ino, now)?;
        let (gid, perm) = self.group_of_new(parent, kind == Kind::Dir, perm, cred);
        let owner = Cred {
            gid,
            ..cred.clone()
        };
        let real = self.place_new(overlay, above, &name, now, |vfs, dir, name| {
            vfs.create(dir, name, kind, perm, &owner, now)
        })?;
        let id = self.add_node(overlay, parent, &name, real);
        self.notify_name(parent, &name, inotify::IN_CREATE | isdir, 0);
        Ok(id)
    }

    pub(super) fn overlay_tmpfile(
        &mut self,
        overlay: &Overlay,
        dir: InodeId,
        perm: u32,
        cred: &Cred,
        linkable: bool,
        now: Timespec,
    ) -> Result<InodeId, Errno> {
        self.raise_dir(overlay, dir.ino, now)?;
        let (_, work) = overlay.upper.ok_or(Errno::EROFS)?;
        let (gid, perm) = self.group_of_new(dir, false, perm, cred);
        let owner = Cred {
            gid,
            ..cred.clone()
        };
        let real = self.tmpfile(work, perm, &owner, linkable, now)?;
        let id = self.add_node(overlay, dir, b"", real);
        // It has no name, and the hold on the file is the one on the node.
        overlay.nodes.borrow_mut().change(id.ino, |node| {
            node.names.clear();
            (node.held, node.holds) = (1, true);
        });
        self.mounts[dir.mount].held += 1;
        Ok(id)
    }

    pub(super) fn overlay_link(
        &mut self,
        overlay: &Overlay,
        parent: InodeId,
        name: Vec<u8>,
        target: InodeId,
        now: Timespec,
    ) -> Result<(), Errno> {
        let real = self.raise(overlay, target.ino, now)?;
        let above = self.raise_dir(overlay, parent.ino, now)?;
        self.place_new(overlay, above, &name, now, |vfs, dir, name| {
            vfs.link(dir, name, real, now)?;
            Ok(real)
        })?;
        overlay.nodes.borrow_mut().change(target.ino, |node| {
            node.names.insert((parent.ino, name.clone()));
        });
        self.notify_inode(Vnode::Inode(target), inotify::IN_ATTRIB);
        self.notify_name(parent, &name, inotify::IN_CREATE, 0);
        Ok(())
    }

    pub(super) fn overlay_remove(
        &mut self,
        overlay: &Overlay,
        parent: InodeId,
        name: &[u8],
        now: Timespec,
    ) -> Result<(), Errno> {
        let id = self.entry(parent, name).ok_or(Errno::ENOENT)?;
        let isdir = self.isdir(id);
        let (_, work) = overlay.upper.ok_or(Errno::EROFS)?;
        let above = self.raise_dir(overlay, parent.ino, now)?;
        let cover = if self.lower_has(overlay, parent.ino, name) {
            Some(self.whiteout(overlay, work, now)?)
        } else {
            None
        };
        if let Some(upper) = overlay.node(id.ino).and_then(|node| node.upper) {
            if isdir != 0 {
                self.clear_whiteouts(overlay, upper, now)?;
            }
            self.remove_entry(above, name, now)?;
        }
        if let Some(cover) = cover {
            self.rename(work, &cover, above, name.to_vec(), now)?;
        }
        self.unname(overlay, id, (parent, name));
        if isdir == 0 {
            self.notify_inode(Vnode::Inode(id), inotify::IN_ATTRIB);
        }
        self.overlay_settle(overlay, id);
        self.notify_name(parent, name, inotify::IN_DELETE | isdir, 0);
        Ok(())
    }

    /// Takes the name `entry` from the node `id`.
    fn unname(&mut self, overlay: &Overlay, id: InodeId, entry: (InodeId, &[u8])) {
        {
            let key = (entry.0.ino, entry.1.to_vec());
            let mut nodes = overlay.nodes.borrow_mut();
            if nodes.by_name.get(&key) == Some(&id.ino) {
                nodes.by_name.remove(&key);
            }
            nodes.change(id.ino, |node| {
                node.names.remove(&key);
            });
        }
        self.remember_last_link(id, entry);
    }

    /// The path a directory has in the lower layers.
    fn path_below(overlay: &Overlay, dir: Ino) -> Vec<u8> {
        let mut parts: Vec<Vec<u8>> = Vec::new();
        let mut at = dir;
        let mut climb = Climb::from(dir);
        while at != Ino::ROOT
            && let Some(node) = overlay.node(at)
        {
            let name = node.redirect.or_else(|| {
                let name = node.names.first();
                name.map(|(_, name)| name.clone())
            });
            let name = name.unwrap_or_default();
            at = node.parent;
            if let Some(path) = name.strip_prefix(b"/") {
                parts.push(path.to_vec());
                break;
            }
            parts.push(name);
            if !climb.goes(at) {
                break;
            }
        }
        let parts = parts.iter().rev();
        parts.flat_map(|part| [b"/", &part[..]].concat()).collect()
    }

    /// Makes a directory that goes to another place ready for that: what it is merged from is
    /// found from there, and nothing of a lower layer at that place is merged with it.
    fn ready_to_move(
        &mut self,
        overlay: &Overlay,
        dir: InodeId,
        to: InodeId,
        now: Timespec,
    ) -> Result<InodeId, Errno> {
        let node = overlay.node(dir.ino).ok_or(Errno::ESTALE)?;
        if !node.dir {
            return self.raise(overlay, dir.ino, now);
        }
        if node.lowers.is_empty() {
            let real = self.raise(overlay, dir.ino, now)?;
            let merged = overlay.node(to.ino).is_some_and(|to| !to.lowers.is_empty());
            if merged && !self.is_opaque(overlay, real) {
                self.set_mark(overlay, real, b"opaque", b"y")
                    .map_err(|_| Errno::EXDEV)?;
            }
            return Ok(real);
        }
        let path = if node.parent == to.ino {
            // In the same directory its name is enough, unless it came from elsewhere.
            let name = node.names.first().map(|(_, name)| name.clone());
            node.redirect.or(name).ok_or(Errno::ESTALE)?
        } else {
            Self::path_below(overlay, dir.ino)
        };
        if overlay.redirect != Redirect::Make || path.len() > REDIRECT_MAX {
            return Err(Errno::EXDEV);
        }
        let real = self.raise(overlay, dir.ino, now)?;
        self.set_mark(overlay, real, b"redirect", &path)
            .map_err(|_| Errno::EXDEV)?;
        overlay.nodes.borrow_mut().change(dir.ino, |node| {
            node.redirect = Some(path);
        });
        Ok(real)
    }

    /// Gives the node `id` the name `to` in place of `from`.
    fn renamed(overlay: &Overlay, id: InodeId, from: (InodeId, &[u8]), to: (InodeId, &[u8])) {
        overlay.nodes.borrow_mut().change(id.ino, |node| {
            node.names.remove(&(from.0.ino, from.1.to_vec()));
            node.names.insert((to.0.ino, to.1.to_vec()));
            if node.dir {
                node.parent = to.0.ino;
            }
        });
    }

    pub(super) fn overlay_rename(
        &mut self,
        overlay: &Overlay,
        old: (InodeId, &[u8]),
        new: (InodeId, &[u8]),
        now: Timespec,
    ) -> Result<(), Errno> {
        let id = self.entry(old.0, old.1).ok_or(Errno::ENOENT)?;
        let target = self
            .entry(new.0, new.1)
            .map(|target| (target, self.isdir(target)));
        let (_, work) = overlay.upper.ok_or(Errno::EROFS)?;
        // The layers may have been changed since the caller looked.
        if self.isdir(id) != 0 && self.is_ancestor(id, new.0) {
            return Err(Errno::EINVAL);
        }
        self.ready_to_move(overlay, id, new.0, now)?;
        let from = self.raise_dir(overlay, old.0.ino, now)?;
        let to = self.raise_dir(overlay, new.0.ino, now)?;
        let mut cover = if self.lower_has(overlay, old.0.ino, old.1) {
            Some(self.whiteout(overlay, work, now)?)
        } else {
            None
        };
        let there = self.entry(to, new.1);
        if let Some(there) = there.filter(|there| self.is_directory(*there)) {
            self.clear_whiteouts(overlay, there, now)?;
        }
        if there.is_some_and(|there| self.is_whiteout(there)) {
            // The whiteout goes where the file was, and covers that name if it has to.
            self.exchange(from, old.1, to, new.1, now)?;
            match cover.take() {
                Some(unused) => self.remove_entry(work, &unused, now)?,
                None => self.remove_entry(from, old.1, now)?,
            }
        } else {
            self.rename(from, old.1, to, new.1.to_vec(), now)?;
        }
        if let Some(cover) = cover {
            self.rename(work, &cover, from, old.1.to_vec(), now)?;
        }
        Self::renamed(overlay, id, old, new);
        if let Some((target, _)) = target {
            self.unname(overlay, target, new);
        }
        self.notify_move(id, old, new);
        if let Some((target, isdir)) = target {
            self.notify_inode(Vnode::Inode(target), inotify::IN_ATTRIB | isdir);
        }
        self.notify_inode(Vnode::Inode(id), inotify::IN_MOVE_SELF);
        if let Some((target, _)) = target {
            self.overlay_settle(overlay, target);
        }
        Ok(())
    }

    pub(super) fn overlay_exchange(
        &mut self,
        overlay: &Overlay,
        old: (InodeId, &[u8]),
        new: (InodeId, &[u8]),
        now: Timespec,
    ) -> Result<(), Errno> {
        let first = self.entry(old.0, old.1).ok_or(Errno::ENOENT)?;
        let second = self.entry(new.0, new.1).ok_or(Errno::ENOENT)?;
        // Neither is made ready where the other may not be moved.
        for id in [first, second] {
            let node = overlay.node(id.ino).ok_or(Errno::ESTALE)?;
            let to = if id == first { new.0 } else { old.0 };
            if node.dir && self.is_ancestor(id, to) {
                return Err(Errno::EINVAL);
            }
            if node.dir && !node.lowers.is_empty() && overlay.redirect != Redirect::Make {
                return Err(Errno::EXDEV);
            }
        }
        self.ready_to_move(overlay, first, new.0, now)?;
        self.ready_to_move(overlay, second, old.0, now)?;
        let from = self.raise_dir(overlay, old.0.ino, now)?;
        let to = self.raise_dir(overlay, new.0.ino, now)?;
        self.exchange(from, old.1, to, new.1, now)?;
        Self::renamed(overlay, first, old, new);
        Self::renamed(overlay, second, new, old);
        self.notify_move(first, old, new);
        self.notify_inode(Vnode::Inode(first), inotify::IN_MOVE_SELF);
        self.notify_move(second, new, old);
        self.notify_inode(Vnode::Inode(second), inotify::IN_MOVE_SELF);
        Ok(())
    }

    /// The extended attributes of a node, without those of the overlay.
    pub(super) fn overlay_xattrs(
        &self,
        overlay: &Overlay,
        id: InodeId,
    ) -> BTreeMap<Vec<u8>, Vec<u8>> {
        let Some(real) = Self::overlay_real(overlay, id) else {
            return BTreeMap::new();
        };
        let all = self.xattrs_of(real).into_iter();
        all.filter_map(|(name, value)| Some((overlay.unescaped(name)?, value)))
            .collect()
    }

    /// Sets the extended attribute `name` of `id`, or with no value removes it, which the
    /// caller checked.
    ///
    /// # Errors
    /// What copying the file up failed with.
    pub(crate) fn set_xattr(
        &mut self,
        id: InodeId,
        name: &[u8],
        value: Option<&[u8]>,
        now: Timespec,
    ) -> Result<(), Errno> {
        let (id, name) = match self.overlay(id.mount) {
            Some(overlay) => {
                let real = self.raise(&overlay, id.ino, now)?;
                (real, overlay.escaped(name))
            }
            None => (self.canon(id), name.to_vec()),
        };
        let id = self.canon(id);
        match value {
            Some(value) => self.keep_xattr(id, &name, value)?,
            None => {
                self.drop_xattr(id, &name);
            }
        }
        Ok(())
    }

    /// Mounts an overlay in no place yet.
    fn push_overlay(&mut self, overlay: Rc<Overlay>) -> MountId {
        let root = |_| Vnode::Anon(super::AnonNode::Root);
        let mount = self.push_mount(Fs::Overlay, root, None, None);
        let sealed = overlay.upper.is_none();
        let ino = Ino::ROOT;
        let root = Vnode::Inode(InodeId { mount, ino });
        let entry = &mut self.mounts[mount];
        (entry.root, entry.overlay) = (root, Some(overlay));
        self.acquire(root);
        if sealed {
            self.seal(mount, true);
        }
        mount
    }
}

fn times_of(attr: &Attr) -> SetAttr {
    SetAttr {
        atime: Some(stored_time(attr.atime)),
        mtime: Some(stored_time(attr.mtime)),
        ..SetAttr::default()
    }
}
