//! fanotify marks, and which groups an event of the namespace goes to.
//!
//! As Linux `fanotify_group_event_mask` and `fanotify_alloc_event` do: a group has one event
//! for what happened, whether its mark on the file, its mark on the directory
//! (`FAN_EVENT_ON_CHILD`) or its mark on the filesystem asked for it, with the bits those marks
//! ask for and none their ignore masks hide. What the event says of the file is by the flags
//! the group was made with.

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::{Rc, Weak};

use super::{InodeId, MountId, Vfs, Vnode};
use crate::abi::Errno;
use crate::file::fanotify::{
    Event, Fanotify, Fid, Info, ONDIR, REPORT_DIR_FID, REPORT_FID, REPORT_NAME,
};

/// `FAN_EVENT_ON_CHILD`: a mark on a directory asks for the events of what is in it.
pub(crate) const ON_CHILD: u32 = 0x0800_0000;
/// `FAN_MODIFY`, which clears an ignore mask not told to survive it.
const MODIFY: u32 = 0x2;
/// The events of a directory's entries: `FAN_MOVED_FROM`, `FAN_MOVED_TO`, `FAN_CREATE`,
/// `FAN_DELETE`.
const DIRENT: u32 = 0x40 | 0x80 | 0x100 | 0x200;

/// What a mark is on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Target {
    Inode(InodeId),
    Filesystem(MountId),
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

/// Every fanotify mark, and who is doing what the namespace is told of.
#[derive(Debug, Default)]
pub(crate) struct Marks {
    inodes: BTreeMap<InodeId, Vec<Mark>>,
    filesystems: BTreeMap<MountId, Vec<Mark>>,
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
        self.inodes.is_empty() && self.filesystems.is_empty()
    }

    fn list(&mut self, target: Target) -> &mut Vec<Mark> {
        match target {
            Target::Inode(id) => self.inodes.entry(id).or_default(),
            Target::Filesystem(mount) => self.filesystems.entry(mount).or_default(),
        }
    }

    fn prune(&mut self) {
        self.inodes.retain(|_, marks| !marks.is_empty());
        self.filesystems.retain(|_, marks| !marks.is_empty());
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

    /// `FAN_MARK_FLUSH`: removes the group's marks on files, or those on filesystems.
    pub(crate) fn flush(&mut self, group: &Rc<RefCell<Fanotify>>, filesystems: bool) {
        let weak = Rc::downgrade(group);
        let keep = |mark: &Mark| !Weak::ptr_eq(&mark.group, &weak);
        if filesystems {
            self.filesystems
                .values_mut()
                .for_each(|marks| marks.retain(keep));
        } else {
            self.inodes
                .values_mut()
                .for_each(|marks| marks.retain(keep));
        }
        self.prune();
    }

    /// What each group asks of `event` on a file: by its mark on the file, on `parent` with
    /// `FAN_EVENT_ON_CHILD`, and on the filesystem. An event of a directory is for marks with
    /// `FAN_ONDIR`.
    fn hits(
        &mut self,
        own: Option<InodeId>,
        parent: Option<InodeId>,
        mount: MountId,
        event: u32,
        ondir: bool,
    ) -> Vec<Hit> {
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
        for mark in own
            .and_then(|id| self.inodes.get(&id))
            .into_iter()
            .flatten()
        {
            add(mark, false);
        }
        for mark in parent
            .and_then(|id| self.inodes.get(&id))
            .into_iter()
            .flatten()
        {
            add(mark, true);
        }
        for mark in self.filesystems.get(&mount).into_iter().flatten() {
            add(mark, false);
        }
        // A file that is written is no longer what an ignore mask was put on.
        if event & MODIFY != 0
            && let Some(marks) = own.and_then(|id| self.inodes.get_mut(&id))
        {
            for mark in marks.iter_mut().filter(|mark| !mark.survives) {
                mark.ignore = 0;
            }
        }
        hits.retain(|hit| hit.bits & !hit.ignore != 0);
        hits
    }
}

impl Vfs {
    fn fid(&self, id: InodeId) -> Fid {
        let dev = self.mount_entry(id.mount).dev.encode();
        Fid {
            fsid: [i32::try_from(dev).expect("small device numbers"), 0],
            ino: id.ino.0,
        }
    }

    fn fan_send(&mut self, hits: Vec<Hit>, ondir: bool, infos: impl Fn(u32) -> Option<Vec<Info>>) {
        let (pid, tid) = self.watches.fan.actor;
        for hit in hits {
            let report = hit.group.borrow().report;
            let Some(infos) = infos(report) else {
                continue;
            };
            let mask = (hit.bits & !hit.ignore & !ON_CHILD) | if ondir { ONDIR } else { 0 };
            let event = Event {
                mask,
                pid,
                tid,
                infos,
            };
            hit.group.borrow_mut().push(event, &mut self.watches.wakes);
        }
    }

    /// An event of the entry `name` of `dir`: made, removed, or moved from or to it. The file
    /// the event names is the directory.
    pub(super) fn fan_dirent(&mut self, dir: InodeId, name: &[u8], mask: u32) {
        if self.watches.fan.is_empty() {
            return;
        }
        let ondir = mask & ONDIR != 0;
        let hits = self
            .watches
            .fan
            .hits(Some(dir), None, dir.mount, mask & DIRENT, ondir);
        let fid = self.fid(dir);
        self.fan_send(hits, ondir, |report| {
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
    /// of it and the name, whichever of its marks asked.
    pub(super) fn fan_object(&mut self, node: Vnode, mask: u32, through_parent: bool) {
        if self.watches.fan.is_empty() {
            return;
        }
        let Vnode::Inode(id) = node else {
            return;
        };
        let ondir = mask & ONDIR != 0;
        let link = if through_parent && self.exists(id) {
            self.links(id).into_iter().next()
        } else {
            None
        };
        let parent = link.as_ref().map(|(dir, _)| *dir);
        let hits = self
            .watches
            .fan
            .hits(Some(id), parent, id.mount, mask & !DIRENT, ondir);
        if hits.is_empty() {
            return;
        }
        let own = self.fid(id);
        let named = link.map(|(dir, name)| (self.fid(dir), name));
        self.fan_send(hits, ondir, |report| {
            infos(report, own, named.as_ref(), ondir)
        });
    }

    /// The marks on an inode that is gone go with it.
    pub(super) fn fan_gone(&mut self, id: InodeId) {
        self.watches.fan.inodes.remove(&id);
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
