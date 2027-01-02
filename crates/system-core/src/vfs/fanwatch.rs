//! fanotify marks, and which groups an event of the namespace goes to.
//!
//! As Linux `fanotify_group_event_mask` and `fanotify_alloc_event` do: a group has one event
//! for what happened, whether its mark on the file, its mark on the directory
//! (`FAN_EVENT_ON_CHILD`), its mark on the mount or its mark on the filesystem asked for it,
//! with the bits those marks ask for and none their ignore masks hide. What the event says of
//! the file is by the flags the group was made with.
//!
//! What is done to an open file has the mount the file was opened by: a group that is given
//! descriptors, and a mark on a mount, know of nothing else.

use std::cell::RefCell;
use std::collections::{BTreeMap, VecDeque};
use std::rc::{Rc, Weak};

use super::{InodeId, MountId, Vfs, Vnode};
use crate::abi::Errno;
use crate::file::fanotify::{
    Ask, Event, Fanotify, Fid, Info, ONDIR, PERMS, REPORT_DIR_FID, REPORT_FID, REPORT_NAME,
};
use crate::task::settings::{Setting, Settings};
use crate::task::userns::Charge;
use crate::vfs::FileType;
use crate::wait::FileId;

/// `FAN_EVENT_ON_CHILD`: a mark on a directory asks for the events of what is in it.
pub(crate) const ON_CHILD: u32 = 0x0800_0000;
/// `FAN_MODIFY`, which clears an ignore mask not told to survive it.
const MODIFY: u32 = 0x2;
/// The events of a directory's entries: `FAN_MOVED_FROM`, `FAN_MOVED_TO`, `FAN_CREATE`,
/// `FAN_DELETE`.
const DIRENT: u32 = 0x40 | 0x80 | 0x100 | 0x200;

/// `FAN_MARK_IGNORED_SURV_MODIFY`, as a mark that has it is shown.
const SURVIVES: u32 = 0x40;

/// What a mark is on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Target {
    Node(Vnode),
    Mount(MountId),
    Filesystem(MountId),
}

/// The marks of one kind: what `FAN_MARK_FLUSH` removes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Scope {
    Nodes,
    Mounts,
    Filesystems,
}

/// What the permission events of one call came to, over the attempts of it.
#[derive(Debug, Default)]
pub(crate) struct Permits {
    /// What was allowed by every group that was to be asked.
    granted: Vec<(Vnode, u32)>,
    /// The groups still to ask of what is being asked now, and for which of its bits.
    asking: Option<VecDeque<(Weak<RefCell<Fanotify>>, u32)>>,
    /// The answer that is waited for.
    waiting: Option<Ask>,
    /// The files the call made: when it runs again they are its own, and not found there.
    pub(crate) made: Vec<Vnode>,
}

impl Permits {
    /// Whether the call waits for an answer.
    pub(crate) fn is_waiting(&self) -> bool {
        self.waiting.is_some()
    }
}

/// What came of asking whether something may be done.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Permit {
    Allowed,
    Denied,
    /// The answer is not there yet.
    Waits(FileId),
}

#[derive(Debug, Clone)]
struct Mark {
    group: Weak<RefCell<Fanotify>>,
    /// The events asked for, with `FAN_ONDIR` and `FAN_EVENT_ON_CHILD`.
    mask: u32,
    /// The events not to tell of.
    ignore: u32,
    /// `FAN_MARK_IGNORED_SURV_MODIFY`: the ignore mask stays when the file is written.
    survives: bool,
}

/// A mark as `/proc/<pid>/fdinfo` shows it.
#[derive(Debug)]
pub(super) struct Listed {
    pub(super) target: Target,
    pub(super) flags: u32,
    pub(super) mask: u32,
    pub(super) ignore: u32,
}

/// Every fanotify mark, and who is doing what the namespace is told of.
#[derive(Debug, Default)]
pub(crate) struct Marks {
    nodes: BTreeMap<Vnode, Vec<Mark>>,
    mounts: BTreeMap<MountId, Vec<Mark>>,
    filesystems: BTreeMap<MountId, Vec<Mark>>,
    /// Whether a mark asks for a permission event: without one nothing has to be asked.
    asks: bool,
    /// The groups there are, each with whom it and its marks count against.
    groups: Vec<(Charge, Weak<RefCell<Fanotify>>)>,
    /// The process and the thread of the call under way; zero for what the host does.
    pub(crate) actor: (u32, u32),
}

/// What the marks of one group ask of an event.
struct Hit {
    group: Rc<RefCell<Fanotify>>,
    bits: u32,
    ignore: u32,
}

impl Marks {
    pub(super) fn is_empty(&self) -> bool {
        self.nodes.is_empty() && self.mounts.is_empty() && self.filesystems.is_empty()
    }

    /// Whether `node` itself has a mark.
    pub(super) fn has_node(&self, node: Vnode) -> bool {
        self.nodes.contains_key(&node)
    }

    /// Whether some group is to be asked before a file is opened or read.
    pub(crate) fn asks(&self) -> bool {
        self.asks
    }

    fn list(&mut self, target: Target) -> &mut Vec<Mark> {
        match target {
            Target::Node(node) => self.nodes.entry(node).or_default(),
            Target::Mount(mount) => self.mounts.entry(mount).or_default(),
            Target::Filesystem(mount) => self.filesystems.entry(mount).or_default(),
        }
    }

    /// The groups there are, by whom they count against.
    pub(crate) fn groups(&mut self) -> Vec<(Charge, usize)> {
        self.groups.retain(|(_, group)| group.strong_count() > 0);
        let groups = self.groups.iter();
        groups.map(|(by, _)| (by.clone(), 1)).collect()
    }

    pub(crate) fn add_group(&mut self, by: Charge, group: &Rc<RefCell<Fanotify>>) {
        self.groups.push((by, Rc::downgrade(group)));
    }

    /// Whether `group` has a mark on `target`, or may have one more.
    pub(crate) fn has_room(
        &self,
        target: Target,
        group: &Rc<RefCell<Fanotify>>,
        system: &Settings,
    ) -> bool {
        let of = |mark: &Mark, group: &Weak<_>| Weak::ptr_eq(&mark.group, group);
        let weak = Rc::downgrade(group);
        let there = match target {
            Target::Node(node) => self.nodes.get(&node),
            Target::Mount(mount) => self.mounts.get(&mount),
            Target::Filesystem(mount) => self.filesystems.get(&mount),
        };
        let marked = there.is_some_and(|marks| marks.iter().any(|mark| of(mark, &weak)));
        if marked || !group.borrow().counts_marks {
            return true;
        }
        let Some(charge) = self.groups.iter().find(|(_, one)| Weak::ptr_eq(one, &weak)) else {
            return true;
        };
        let marks = || {
            let apart = self.mounts.values().chain(self.filesystems.values());
            self.nodes.values().chain(apart).flatten()
        };
        // Counting is for where there are enough to matter.
        if (marks().count() as u64) < charge.0.least(Setting::FanotifyMarks, system) {
            return true;
        }
        let counted = self.groups.iter().filter(|(_, group)| {
            let group = group.upgrade();
            group.is_some_and(|group| group.borrow().counts_marks)
        });
        let held: Vec<(Charge, usize)> = counted
            .map(|(by, group)| (by.clone(), marks().filter(|mark| of(mark, group)).count()))
            .collect();
        charge.0.has_room(Setting::FanotifyMarks, system, &held)
    }

    fn prune(&mut self) {
        self.nodes.retain(|_, marks| !marks.is_empty());
        self.mounts.retain(|_, marks| !marks.is_empty());
        self.filesystems.retain(|_, marks| !marks.is_empty());
        self.asks = (self.nodes.values())
            .chain(self.mounts.values())
            .chain(self.filesystems.values())
            .flatten()
            .any(|mark| mark.mask & PERMS != 0);
    }

    /// Adds `mask` to what the group's mark on `target` asks for, or to what it ignores.
    pub(crate) fn add(
        &mut self,
        target: Target,
        group: &Rc<RefCell<Fanotify>>,
        mask: u32,
        ignore: bool,
        survives: bool,
    ) {
        let weak = Rc::downgrade(group);
        let marks = self.list(target);
        let index = marks
            .iter()
            .position(|mark| Weak::ptr_eq(&mark.group, &weak))
            .unwrap_or_else(|| {
                marks.push(Mark {
                    group: weak,
                    mask: 0,
                    ignore: 0,
                    survives: false,
                });
                marks.len() - 1
            });
        let mark = &mut marks[index];
        if ignore {
            mark.ignore |= mask;
            mark.survives = survives;
        } else {
            mark.mask |= mask;
            self.asks |= mask & PERMS != 0;
        }
    }

    /// Takes `mask` from the group's mark on `target`; a mark left asking and ignoring nothing
    /// goes away.
    ///
    /// # Errors
    ///
    /// `ENOENT` when the group has no mark there.
    pub(crate) fn remove(
        &mut self,
        target: Target,
        group: &Rc<RefCell<Fanotify>>,
        mask: u32,
        ignore: bool,
    ) -> Result<(), Errno> {
        let weak = Rc::downgrade(group);
        let marks = self.list(target);
        let found = marks
            .iter()
            .position(|mark| Weak::ptr_eq(&mark.group, &weak));
        if let Some(index) = found {
            let mark = &mut marks[index];
            if ignore {
                mark.ignore &= !mask;
            } else {
                mark.mask &= !mask;
            }
            // The flags alone ask for no event.
            if mark.mask & !(ONDIR | ON_CHILD) == 0 && mark.ignore == 0 {
                marks.remove(index);
            }
        }
        self.prune();
        found.map(|_| ()).ok_or(Errno::ENOENT)
    }

    /// `FAN_MARK_FLUSH`: removes the group's marks of one kind.
    pub(crate) fn flush(&mut self, group: &Rc<RefCell<Fanotify>>, scope: Scope) {
        let weak = Rc::downgrade(group);
        let keep = |mark: &Mark| !Weak::ptr_eq(&mark.group, &weak);
        match scope {
            Scope::Nodes => (self.nodes.values_mut()).for_each(|marks| marks.retain(keep)),
            Scope::Mounts => (self.mounts.values_mut()).for_each(|marks| marks.retain(keep)),
            Scope::Filesystems => {
                (self.filesystems.values_mut()).for_each(|marks| marks.retain(keep));
            }
        }
        self.prune();
    }

    /// The marks of `group`, those on files before those on mounts and on filesystems.
    pub(super) fn marks_of(&self, group: &Rc<RefCell<Fanotify>>) -> Vec<Listed> {
        let weak = Rc::downgrade(group);
        let listed = |target: Target, marks: &[Mark]| {
            let mark = marks.iter().find(|mark| Weak::ptr_eq(&mark.group, &weak))?;
            Some(Listed {
                target,
                flags: if mark.survives { SURVIVES } else { 0 },
                mask: mark.mask,
                ignore: mark.ignore,
            })
        };
        let nodes = (self.nodes.iter()).filter_map(|(at, marks)| listed(Target::Node(*at), marks));
        let mounts =
            (self.mounts.iter()).filter_map(|(at, marks)| listed(Target::Mount(*at), marks));
        let filesystems = (self.filesystems.iter())
            .filter_map(|(at, marks)| listed(Target::Filesystem(*at), marks));
        nodes.chain(mounts).chain(filesystems).collect()
    }

    /// A file that is written is no longer what an ignore mask was put on, by whichever mark
    /// the writing is told through.
    fn forget_ignored(
        &mut self,
        own: Vnode,
        parent: Option<InodeId>,
        reached: Option<MountId>,
        filesystem: MountId,
    ) {
        let forget = |marks: &mut Vec<Mark>, asked: u32| {
            for mark in marks {
                if !mark.survives && mark.mask & asked == asked {
                    mark.ignore = 0;
                }
            }
        };
        if let Some(marks) = self.nodes.get_mut(&own) {
            forget(marks, 0);
        }
        if let Some(marks) = parent.and_then(|id| self.nodes.get_mut(&Vnode::Inode(id))) {
            forget(marks, ON_CHILD);
        }
        if let Some(marks) = reached.and_then(|mount| self.mounts.get_mut(&mount)) {
            forget(marks, 0);
        }
        if let Some(marks) = self.filesystems.get_mut(&filesystem) {
            forget(marks, 0);
        }
    }

    /// What each group asks of `event` on a file: by its mark on the file, on `parent` with
    /// `FAN_EVENT_ON_CHILD`, on the mount it was `reached` by, and on the filesystem. An event
    /// of a directory is for marks with `FAN_ONDIR`.
    fn hits(
        &mut self,
        own: Vnode,
        parent: Option<InodeId>,
        reached: Option<MountId>,
        filesystem: MountId,
        event: u32,
        ondir: bool,
    ) -> Vec<Hit> {
        if event & MODIFY != 0 {
            self.forget_ignored(own, parent, reached, filesystem);
        }
        let mut hits: Vec<Hit> = Vec::new();
        let mut add = |mark: &Mark, through_child: bool| {
            let Some(group) = mark.group.upgrade() else {
                return;
            };
            let asks =
                (!through_child || mark.mask & ON_CHILD != 0) && (!ondir || mark.mask & ONDIR != 0);
            let bits = if asks { mark.mask & event } else { 0 };
            let ignore = if through_child { 0 } else { mark.ignore };
            match hits.iter_mut().find(|hit| Rc::ptr_eq(&hit.group, &group)) {
                Some(hit) => {
                    hit.bits |= bits;
                    hit.ignore |= ignore;
                }
                None => hits.push(Hit {
                    group,
                    bits,
                    ignore,
                }),
            }
        };
        for mark in self.nodes.get(&own).into_iter().flatten() {
            add(mark, false);
        }
        for mark in parent
            .and_then(|id| self.nodes.get(&Vnode::Inode(id)))
            .into_iter()
            .flatten()
        {
            add(mark, true);
        }
        for mark in reached
            .and_then(|mount| self.mounts.get(&mount))
            .into_iter()
            .flatten()
        {
            add(mark, false);
        }
        for mark in self.filesystems.get(&filesystem).into_iter().flatten() {
            add(mark, false);
        }
        hits.retain(|hit| hit.bits & !hit.ignore != 0);
        hits
    }
}

impl Vfs {
    pub(super) fn fid(&self, id: InodeId) -> Fid {
        let dev = self.mount_entry(id.mount).dev.encode();
        Fid {
            fsid: [i32::try_from(dev).expect("small device numbers"), 0],
            ino: id.ino.0,
        }
    }

    /// Whether a descriptor of `node` can be given to a group: Linux gives those of files and
    /// directories alone.
    fn is_given(&self, node: Vnode) -> bool {
        match node {
            Vnode::Inode(id) => {
                self.exists(id)
                    && matches!(
                        self.inode_attr(id).kind,
                        FileType::Regular | FileType::Directory
                    )
            }
            Vnode::Proc(..) => true,
            Vnode::Anon(_) => false,
        }
    }

    /// Tells the groups of `hits`: those that name files by handles with the records of
    /// `infos`, and the others with `file`, when a descriptor of it can be given.
    fn fan_send(
        &mut self,
        hits: Vec<Hit>,
        ondir: bool,
        file: Option<Vnode>,
        infos: impl Fn(u32) -> Option<Vec<Info>>,
    ) {
        let (pid, tid) = self.watches.fan.actor;
        for hit in hits {
            let (report, handles) = {
                let group = hit.group.borrow();
                (group.report, group.names_handles())
            };
            let bits = hit.bits & !hit.ignore & !ON_CHILD;
            // That it is a directory is told where the descriptor does not tell it.
            let (mask, file, infos) = if handles {
                let Some(infos) = infos(report) else {
                    continue;
                };
                (bits | if ondir { ONDIR } else { 0 }, None, infos)
            } else {
                let Some(file) = file else {
                    continue;
                };
                (bits & !ONDIR, Some(file), Vec::new())
            };
            let event = Event {
                mask,
                pid,
                tid,
                infos,
                file,
                ask: None,
            };
            let queued = hit.group.borrow_mut().push(event, &mut self.watches.wakes);
            if let (true, Some(file)) = (queued, file) {
                self.acquire(file);
            }
        }
    }

    /// An event of the entry `name` of `dir`: made, removed, or moved from or to it. The file
    /// the event names is the directory.
    pub(super) fn fan_dirent(&mut self, dir: InodeId, name: &[u8], mask: u32) {
        if self.watches.fan.is_empty() {
            return;
        }
        let ondir = mask & ONDIR != 0;
        let hits = self.watches.fan.hits(
            Vnode::Inode(dir),
            None,
            None,
            dir.mount,
            mask & DIRENT,
            ondir,
        );
        let fid = self.fid(dir);
        self.fan_send(hits, ondir, None, |report| {
            Some(vec![if report & REPORT_NAME != 0 {
                Info::DfidName(fid, name.to_vec())
            } else if report & REPORT_DIR_FID != 0 {
                Info::Dfid(fid)
            } else {
                Info::Fid(fid)
            }])
        });
    }

    /// An event of the file `node` itself. With `through_parent` the event came by a name: the
    /// directory naming the file is asked too, and a group that reports directories is told
    /// of it and the name, whichever of its marks asked. What was done to an open file has the
    /// file as `opened`, and was `reached` by a mount.
    pub(super) fn fan_object(
        &mut self,
        node: Vnode,
        opened: Option<Vnode>,
        reached: Option<MountId>,
        mask: u32,
        through_parent: bool,
    ) {
        if self.watches.fan.is_empty() {
            return;
        }
        let ondir = mask & ONDIR != 0;
        let link = self.named(node).filter(|_| through_parent);
        let parent = link.as_ref().map(|(dir, _)| *dir);
        let filesystem = self.mount_of(node);
        let hits = self
            .watches
            .fan
            .hits(node, parent, reached, filesystem, mask & !DIRENT, ondir);
        if hits.is_empty() {
            return;
        }
        let own = node.inode().map(|id| self.fid(id));
        let named = link.map(|(dir, name)| (self.fid(dir), name));
        let given = opened.filter(|opened| self.is_given(*opened));
        self.fan_send(hits, ondir, given, |report| {
            infos(report, own?, named.as_ref(), ondir)
        });
    }

    /// The directory that names `node`, and the name in it.
    fn named(&self, node: Vnode) -> Option<(InodeId, Vec<u8>)> {
        let id = node.inode().filter(|id| self.exists(*id))?;
        let links = self.links(id);
        // One that was removed while the file is open still says where it was.
        (links.into_iter().next()).or_else(|| self.last_link.get(&id).cloned())
    }

    /// Asks the groups with a mark for the permission event `perm` whether the file `opened`
    /// may be opened or read: one after the other, those that see a file before it has its
    /// content (`FAN_CLASS_PRE_CONTENT`) first. `state` is what the call that wants it was
    /// told before.
    pub(crate) fn permit(
        &mut self,
        opened: Vnode,
        perm: u32,
        state: &mut Permits,
        mut new_id: impl FnMut() -> FileId,
    ) -> Permit {
        if let Some(ask) = &state.waiting {
            match ask.answer.get() {
                None => return Permit::Waits(ask.id),
                Some(allowed) => {
                    state.waiting = None;
                    if !allowed {
                        return Permit::Denied;
                    }
                }
            }
        }
        if state.granted.contains(&(opened, perm)) {
            return Permit::Allowed;
        }
        let mut asking = match state.asking.take() {
            Some(asking) => asking,
            None => self.questions_of(opened, perm),
        };
        let (pid, tid) = self.watches.fan.actor;
        while let Some((group, mask)) = asking.pop_front() {
            // A group that closed meanwhile has nothing against it.
            let Some(group) = group.upgrade() else {
                continue;
            };
            let ask = Ask::new(new_id());
            let event = Event {
                mask,
                pid,
                tid,
                infos: Vec::new(),
                file: Some(opened),
                ask: Some(ask.clone()),
            };
            // Nor one whose queue is full, as on Linux.
            if group.borrow_mut().push(event, &mut self.watches.wakes) {
                self.acquire(opened);
                let id = ask.id;
                state.waiting = Some(ask);
                state.asking = Some(asking);
                return Permit::Waits(id);
            }
        }
        state.granted.push((opened, perm));
        Permit::Allowed
    }

    /// The groups to ask for `perm` of `opened`, in the order they are asked in.
    fn questions_of(
        &mut self,
        opened: Vnode,
        perm: u32,
    ) -> VecDeque<(Weak<RefCell<Fanotify>>, u32)> {
        if !self.is_given(opened) {
            return VecDeque::new();
        }
        let node = self.canon_node(opened);
        let ondir = self.node_isdir(node) != 0;
        let parent = self.named(node).map(|(dir, _)| dir);
        let reached = Some(self.mount_of(opened));
        let filesystem = self.mount_of(node);
        let mut hits = (self.watches.fan).hits(node, parent, reached, filesystem, perm, ondir);
        hits.sort_by_key(|hit| std::cmp::Reverse(hit.group.borrow().class));
        hits.into_iter()
            .map(|hit| (Rc::downgrade(&hit.group), hit.bits & !hit.ignore))
            .collect()
    }

    /// The marks on an inode that is gone go with it.
    pub(super) fn fan_gone(&mut self, id: InodeId) {
        self.watches.fan.nodes.remove(&Vnode::Inode(id));
    }
}

/// The records of an event on the file `own`, by the flags of the group, as Linux
/// `fanotify_alloc_event` and `copy_info_records_to_user` choose them. `named` is the
/// directory and the name in it, when the group is told of them. `None` for a group that
/// reports directories alone and has none to report.
fn infos(report: u32, own: Fid, named: Option<&(Fid, Vec<u8>)>, ondir: bool) -> Option<Vec<Info>> {
    if report & REPORT_DIR_FID == 0 {
        return Some(vec![Info::Fid(own)]);
    }
    if ondir {
        // A directory is its own directory: with names, under the name `.`.
        return Some(vec![if report & REPORT_NAME != 0 {
            Info::DfidName(own, b".".to_vec())
        } else {
            Info::Dfid(own)
        }]);
    }
    let Some((dir, name)) = named else {
        return (report & REPORT_FID != 0).then(|| vec![Info::Fid(own)]);
    };
    let mut infos = vec![if report & REPORT_NAME != 0 {
        Info::DfidName(*dir, name.clone())
    } else {
        Info::Dfid(*dir)
    }];
    if report & REPORT_FID != 0 {
        infos.push(Info::Fid(own));
    }
    Some(infos)
}
