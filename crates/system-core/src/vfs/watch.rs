//! Watches on namespace nodes: inotify marks and host subscriptions share one table, and every
//! event the namespace reports passes through [`Vfs::deliver`].
//!
//! Events follow Linux `fsnotify`: a name event goes to the directory's marks, a path event
//! goes to the marks of every directory naming the node (with the name) and then to the node's
//! own marks, and an inode event goes to the node's own marks only. A node is watched by inode,
//! so a rename keeps its marks.

use std::cell::RefCell;
use std::collections::{BTreeMap, VecDeque};
use std::rc::{Rc, Weak};

use system_storage::Ino;

use super::{InodeId, MountId, Vfs, Vnode};
use crate::abi::inotify;
use crate::file::OpenFile;
use crate::file::bell::{Bell, BellKey, Listener};
use crate::file::fanotify::OPEN_EXEC;
use crate::file::inotify::Inotify;
use crate::task::settings::{Setting, Settings};
use crate::task::userns::Charge;
use crate::wait::WaitKey;

/// Events the host queue holds before it reports overflow, as an inotify instance does at
/// Linux's `fs.inotify.max_queued_events`.
const MAX_QUEUED: usize = 16_384;

/// Bits a mark can ask for, besides the flags that change how it reports.
const EVENTS: u32 = inotify::IN_ALL_EVENTS;

/// One event as an inotify read returns it; `name` is set for events about a directory's child.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Event {
    pub(crate) wd: i32,
    pub(crate) mask: u32,
    pub(crate) cookie: u32,
    pub(crate) name: Option<Vec<u8>>,
}

/// Identifies a host subscription made with `Kernel::watch`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct WatchId(pub u32);

/// An event for the host: the subscription, inotify mask bits, the move cookie, and the child
/// name for events about a watched directory's entries.
///
/// An overflow is reported once with `watch` of `None` and `mask` of `IN_Q_OVERFLOW`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WatchEvent {
    /// The subscription, or `None` for an overflow.
    pub watch: Option<WatchId>,
    /// inotify event bits, with `IN_ISDIR` when the subject is a directory.
    pub mask: u32,
    /// Pairs `IN_MOVED_FROM` with `IN_MOVED_TO`; zero for other events.
    pub cookie: u32,
    /// The entry name for events about a watched directory's child.
    pub name: Option<Vec<u8>>,
}

/// Who receives a mark's events.
#[derive(Debug, Clone)]
pub(crate) enum Owner {
    Inotify(Weak<RefCell<Inotify>>),
    Host,
}

impl Owner {
    fn same(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Inotify(a), Self::Inotify(b)) => Weak::ptr_eq(a, b),
            (Self::Host, Self::Host) => true,
            (Self::Inotify(_), Self::Host) | (Self::Host, Self::Inotify(_)) => false,
        }
    }

    fn alive(&self) -> bool {
        match self {
            Self::Inotify(inotify) => inotify.strong_count() > 0,
            Self::Host => true,
        }
    }
}

#[derive(Debug, Clone)]
struct Mark {
    owner: Owner,
    wd: i32,
    /// Requested events plus `IN_ONESHOT` and `IN_EXCL_UNLINK`.
    mask: u32,
}

/// Every mark by node, the move cookie counter, and what the kernel must do after a call.
#[derive(Debug, Default)]
pub(crate) struct Watches {
    marks: BTreeMap<Vnode, Vec<Mark>>,
    cookie: u32,
    host: VecDeque<WatchEvent>,
    /// The host queue went from empty to non-empty since the kernel last told the host.
    pub(crate) host_ready: bool,
    /// Readable keys of inotify instances that got events, for the kernel to fire.
    pub(crate) wakes: Vec<WaitKey>,
    /// The inotify instances there are, each with whom it counts against.
    instances: Vec<(Charge, Weak<RefCell<Inotify>>)>,
    /// The fanotify marks.
    pub(crate) fan: super::fanwatch::Marks,
    /// What tells open files of `/proc` and `/sys` that they say something else now.
    bells: BTreeMap<BellKey, Weak<RefCell<Bell>>>,
}

impl Watches {
    /// Has a file that is being opened hear of the changes of `key`; `id` is for the first.
    pub(crate) fn listen(&mut self, key: BellKey, id: crate::wait::FileId) -> Listener {
        self.bells.retain(|_, bell| bell.strong_count() > 0);
        let known = self.bells.get(&key).and_then(Weak::upgrade);
        let bell = known.unwrap_or_else(|| {
            let bell = Rc::new(RefCell::new(Bell::new(id)));
            self.bells.insert(key, Rc::downgrade(&bell));
            bell
        });
        Listener::new(key, bell)
    }

    /// Tells the files that are open on `key` that it changed.
    pub(crate) fn ring(&mut self, key: BellKey) {
        if let Some(bell) = self.bells.get(&key).and_then(Weak::upgrade) {
            bell.borrow_mut().ring(&mut self.wakes);
        }
    }

    /// The inotify instances there are, each with whom it counts against.
    pub(crate) fn instances(&mut self) -> Vec<(Charge, usize)> {
        self.instances
            .retain(|(_, inotify)| inotify.strong_count() > 0);
        let instances = self.instances.iter();
        instances.map(|(by, _)| (by.clone(), 1)).collect()
    }

    pub(crate) fn add_instance(&mut self, by: Charge, inotify: &Rc<RefCell<Inotify>>) {
        self.instances.push((by, Rc::downgrade(inotify)));
    }

    /// Whether `node` itself is watched, by whichever way.
    pub(super) fn is_marked(&self, node: Vnode) -> bool {
        self.marks.contains_key(&node) || self.fan.has_node(node)
    }

    /// Whether who `charge` is may have one more watch.
    pub(crate) fn has_room(&mut self, charge: &Charge, system: &Settings) -> bool {
        // An instance watches a node once: counting is for where that is not enough to know.
        let most = self.instances().len().saturating_mul(self.marks.len());
        if (most as u64) < charge.least(Setting::InotifyWatches, system) {
            return true;
        }
        let held = self.instances.iter().map(|(by, inotify)| {
            let theirs = |mark: &&Mark| matches!(&mark.owner, Owner::Inotify(owner) if Weak::ptr_eq(owner, inotify));
            (by.clone(), self.marks.values().flatten().filter(theirs).count())
        });
        let held: Vec<(Charge, usize)> = held.collect();
        charge.has_room(Setting::InotifyWatches, system, &held)
    }

    /// The marks of `owner`: the node of each, its descriptor and what it asks for.
    pub(super) fn marks_of(&self, owner: &Owner) -> Vec<(Vnode, i32, u32)> {
        let listed = |(node, marks): (&Vnode, &Vec<Mark>)| {
            let mark = marks.iter().find(|mark| mark.owner.same(owner))?;
            Some((*node, mark.wd, mark.mask))
        };
        self.marks.iter().filter_map(listed).collect()
    }

    /// Takes every event queued for the host, oldest first.
    pub(crate) fn drain_host(&mut self) -> std::collections::vec_deque::Drain<'_, WatchEvent> {
        self.host.drain(..)
    }

    /// Removes the marks `owner` has, without reporting `IN_IGNORED`.
    pub(crate) fn forget(&mut self, owner: &Owner) {
        self.marks.retain(|_, marks| {
            marks.retain(|mark| !mark.owner.same(owner));
            !marks.is_empty()
        });
    }

    fn push_host(&mut self, event: WatchEvent) {
        if self.host.len() > MAX_QUEUED {
            return;
        }
        self.host_ready |= self.host.is_empty();
        if self.host.len() == MAX_QUEUED {
            self.host.push_back(WatchEvent {
                watch: None,
                mask: inotify::IN_Q_OVERFLOW,
                cookie: 0,
                name: None,
            });
        } else if self.host.back() != Some(&event) {
            self.host.push_back(event);
        }
    }

    fn send(&mut self, owner: &Owner, event: Event) {
        match owner {
            Owner::Inotify(inotify) => {
                if let Some(inotify) = inotify.upgrade() {
                    inotify.borrow_mut().push(event, &mut self.wakes);
                }
            }
            Owner::Host => self.push_host(WatchEvent {
                watch: Some(WatchId(event.wd.cast_unsigned())),
                mask: event.mask,
                cookie: event.cookie,
                name: event.name,
            }),
        }
    }
}

/// How an existing mark's mask changes when its owner adds a watch on the node again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Update {
    Replace,
    /// `IN_MASK_ADD`.
    Add,
    /// `IN_MASK_CREATE`: an existing mark is an error.
    Create,
}

impl Vfs {
    /// Adds or updates `owner`'s mark on `node`; `new_wd` names a new mark. Returns the mark's
    /// descriptor, or `None` for an existing mark with [`Update::Create`].
    pub(crate) fn add_mark(
        &mut self,
        node: Vnode,
        owner: Owner,
        mask: u32,
        update: Update,
        new_wd: impl FnOnce() -> i32,
    ) -> Option<i32> {
        let node = self.canon_node(node);
        let marks = self.watches.marks.entry(node).or_default();
        if let Some(mark) = marks.iter_mut().find(|mark| mark.owner.same(&owner)) {
            match update {
                Update::Create => return None,
                Update::Add => mark.mask |= mask,
                Update::Replace => mark.mask = mask,
            }
            return Some(mark.wd);
        }
        let wd = new_wd();
        marks.push(Mark { owner, wd, mask });
        Some(wd)
    }

    /// Whether `owner` watches `node`.
    pub(crate) fn has_mark(&self, node: Vnode, owner: &Owner) -> bool {
        let marks = self.watches.marks.get(&self.canon_node(node));
        marks.is_some_and(|marks| marks.iter().any(|mark| mark.owner.same(owner)))
    }

    /// Removes `owner`'s mark `wd` and reports `IN_IGNORED` for it; `false` when none exists.
    pub(crate) fn remove_mark(&mut self, owner: &Owner, wd: i32) -> bool {
        let found = self.watches.marks.iter().find_map(|(node, marks)| {
            marks
                .iter()
                .position(|mark| mark.wd == wd && mark.owner.same(owner))
                .map(|index| (*node, index))
        });
        let Some((node, index)) = found else {
            return false;
        };
        self.drop_mark(node, index);
        true
    }

    fn drop_mark(&mut self, node: Vnode, index: usize) {
        let marks = self.watches.marks.get_mut(&node).expect("the mark exists");
        let mark = marks.remove(index);
        if marks.is_empty() {
            self.watches.marks.remove(&node);
        }
        self.watches.send(
            &mark.owner,
            Event {
                wd: mark.wd,
                mask: inotify::IN_IGNORED,
                cookie: 0,
                name: None,
            },
        );
    }

    /// `IN_ISDIR` when `id` is a directory.
    pub(super) fn isdir(&self, id: InodeId) -> u32 {
        if self.is_dir(id) {
            inotify::IN_ISDIR
        } else {
            0
        }
    }

    pub(super) fn node_isdir(&self, node: Vnode) -> u32 {
        match node {
            Vnode::Inode(id) if self.exists(id) => self.isdir(id),
            Vnode::Inode(_) | Vnode::Proc(..) | Vnode::Anon(_) => 0,
        }
    }

    /// An event about the entry `name` of `dir`, such as `IN_CREATE`.
    pub(super) fn notify_name(&mut self, dir: InodeId, name: &[u8], mask: u32, cookie: u32) {
        let dir = self.canon(dir);
        self.fan_dirent(dir, name, mask);
        self.deliver(Vnode::Inode(dir), mask, cookie, Some(name), false);
    }

    /// An event only the node's own marks see, such as `IN_MOVE_SELF`.
    pub(super) fn notify_inode(&mut self, node: Vnode, mask: u32) {
        let node = self.canon_node(node);
        if !self.watches.fan.is_empty() {
            self.fan_object(node, None, None, mask | self.node_isdir(node), false);
        }
        self.deliver(node, mask, 0, None, false);
    }

    /// What was done to an open file, such as `IN_ACCESS`. Of a file that a fanotify group was
    /// given with an event nobody is told: the group would tell itself.
    pub(crate) fn notify_file(&mut self, file: &OpenFile, mask: u32) {
        if !file.quiet {
            self.notify_opened(file.kind.vnode(), mask);
        }
    }

    /// The same of a file the kernel opened itself, by the name `node` it opened.
    pub(crate) fn notify_opened(&mut self, node: Vnode, mask: u32) {
        self.notify(node, Some(node), Some(self.mount_of(node)), mask);
    }

    /// An event about a node reached through a path, such as `IN_ATTRIB`.
    pub(crate) fn notify_path(&mut self, node: Vnode, mask: u32) {
        self.notify(node, None, None, mask);
    }

    /// The marks of each directory naming the node see the event with the name, then its own
    /// marks. What is done to a file of an overlay is done to that of the layer it is in, whose
    /// watchers hear of it first, as on Linux since 6.5. Those of a mount do not: an overlay
    /// has mounts of its own for its layers.
    fn notify(&mut self, node: Vnode, opened: Option<Vnode>, reached: Option<MountId>, mask: u32) {
        // Nobody watches: the usual case, and this is on the way of every read and write.
        if self.watches.marks.is_empty() && self.watches.fan.is_empty() {
            return;
        }
        let node = self.canon_node(node);
        if let Vnode::Inode(id) = node
            && let Some(overlay) = self.overlay(id.mount)
            && let Some(real) = Self::overlay_real(&overlay, id)
        {
            let real = Vnode::Inode(real);
            self.notify(real, opened.map(|_| real), None, mask);
        }
        let mask = mask | self.node_isdir(node);
        self.fan_object(node, opened, reached, mask, true);
        // inotify has no such event.
        let mask = mask & !OPEN_EXEC;
        if self.watches.marks.is_empty() {
            return;
        }
        if let Vnode::Inode(id) = node {
            let mut links = self.links(id);
            let unlinked = links.is_empty();
            if unlinked {
                links.extend(self.last_link.get(&id).cloned());
            }
            for (dir, name) in links {
                self.deliver(Vnode::Inode(dir), mask, 0, Some(&name), unlinked);
            }
            self.deliver(node, mask, 0, None, unlinked);
        } else {
            self.deliver(node, mask, 0, None, false);
        }
    }

    /// Reports that `file` of the control group `id` says something else now, in whichever
    /// mount of the groups it is watched.
    pub(crate) fn notify_group(&mut self, id: u32, file: super::CgFile) {
        let changed = super::ProcNode::Cgroup(id, file);
        self.watches.ring(BellKey::Node(changed));
        for node in self.watched(|node| node == changed) {
            self.deliver(node, inotify::IN_MODIFY, 0, None, false);
        }
    }

    /// The files of `/proc` and `/sys` that are watched, in any mount, and are as `wanted`.
    fn watched(&self, wanted: impl Fn(super::ProcNode) -> bool) -> Vec<Vnode> {
        let marks = self.watches.marks.keys().copied();
        marks
            .filter(|node| matches!(node, Vnode::Proc(_, node) if wanted(*node)))
            .collect()
    }

    /// Reports the group `name` that was made in the control group `parent`, or removed.
    pub(crate) fn notify_group_entry(&mut self, parent: u32, name: &[u8], mask: u32) {
        let dir = super::ProcNode::Cgroup(parent, super::CgFile::Dir);
        for node in self.watched(|node| node == dir) {
            self.deliver(node, mask | inotify::IN_ISDIR, 0, Some(name), false);
        }
    }

    /// The control group `id` is gone, and the watches on it and its files with it.
    pub(crate) fn group_gone(&mut self, id: u32) {
        let of_it = |node| matches!(node, super::ProcNode::Cgroup(group, _) if group == id);
        for node in self.watched(of_it) {
            self.deliver(node, inotify::IN_DELETE_SELF, 0, None, false);
            while self.watches.marks.contains_key(&node) {
                self.drop_mark(node, 0);
            }
        }
    }

    /// The filesystem of `owner` is unmounted, and what watched its files is told.
    pub(super) fn unmounted(&mut self, owner: MountId) {
        let all = self.watches.marks.keys().copied();
        let nodes: Vec<Vnode> = all
            .filter(|node| matches!(node, Vnode::Inode(id) if id.mount == owner))
            .collect();
        for node in nodes {
            for mark in self.watches.marks.remove(&node).unwrap_or_default() {
                // Every watch has it, whatever it asked for.
                for mask in [inotify::IN_UNMOUNT, inotify::IN_IGNORED] {
                    let event = Event {
                        wd: mark.wd,
                        mask,
                        cookie: 0,
                        name: None,
                    };
                    self.watches.send(&mark.owner, event);
                }
            }
        }
    }

    /// Stamps a change of `id`'s data and reports `IN_MODIFY`.
    /// `IN_MOVED_FROM` and `IN_MOVED_TO` with one fresh cookie.
    pub(super) fn notify_move(
        &mut self,
        id: InodeId,
        from: (InodeId, &[u8]),
        to: (InodeId, &[u8]),
    ) {
        self.watches.cookie = self.watches.cookie.wrapping_add(1);
        let cookie = self.watches.cookie;
        let isdir = self.isdir(id);
        self.notify_name(from.0, from.1, inotify::IN_MOVED_FROM | isdir, cookie);
        self.notify_name(to.0, to.1, inotify::IN_MOVED_TO | isdir, cookie);
    }

    /// Reports inodes freed since the last call: `IN_DELETE_SELF`, then `IN_IGNORED` as their
    /// marks go away.
    pub(super) fn reap(&mut self, mount: MountId, freed: Vec<Ino>) {
        // What is kept of a file is kept under the mount that owns its filesystem.
        let mount = self.owner(mount);
        for ino in freed {
            let id = InodeId { mount, ino };
            self.last_link.remove(&id);
            self.memfds.remove(&id);
            self.forget_xattrs(id);
            self.flags.remove(&id);
            self.seals.remove(&id);
            self.fifos.remove(&id);
            let node = Vnode::Inode(id);
            let isdir = if self.gone_dirs.remove(&id) {
                inotify::IN_ISDIR
            } else {
                0
            };
            self.fan_object(node, None, None, inotify::IN_DELETE_SELF | isdir, false);
            self.fan_gone(id);
            if !self.watches.marks.contains_key(&node) {
                continue;
            }
            self.deliver(node, inotify::IN_DELETE_SELF, 0, None, false);
            while self.watches.marks.contains_key(&node) {
                self.drop_mark(node, 0);
            }
        }
    }

    /// The one place events leave the namespace: sends an event to the marks on `node` that
    /// ask for it; `unlinked` skips marks with `IN_EXCL_UNLINK`, which Linux applies to path
    /// events on unlinked files.
    fn deliver(
        &mut self,
        node: Vnode,
        mask: u32,
        cookie: u32,
        name: Option<&[u8]>,
        unlinked: bool,
    ) {
        let Some(marks) = self.watches.marks.get_mut(&node) else {
            return;
        };
        marks.retain(|mark| mark.owner.alive());
        if marks.is_empty() {
            self.watches.marks.remove(&node);
            return;
        }
        let chosen: Vec<Mark> = marks
            .iter()
            .filter(|mark| mark.mask & mask & EVENTS != 0)
            .filter(|mark| !(unlinked && mark.mask & inotify::IN_EXCL_UNLINK != 0))
            .cloned()
            .collect();
        for mark in chosen {
            self.watches.send(
                &mark.owner,
                Event {
                    wd: mark.wd,
                    mask,
                    cookie,
                    name: name.map(<[u8]>::to_vec),
                },
            );
            if mark.mask & inotify::IN_ONESHOT != 0
                && let Some(index) = self.watches.marks.get(&node).and_then(|marks| {
                    marks
                        .iter()
                        .position(|other| other.wd == mark.wd && other.owner.same(&mark.owner))
                })
            {
                self.drop_mark(node, index);
            }
        }
    }
}

/// The owner of an inotify instance's marks.
pub(crate) fn inotify_owner(inotify: &Rc<RefCell<Inotify>>) -> Owner {
    Owner::Inotify(Rc::downgrade(inotify))
}
