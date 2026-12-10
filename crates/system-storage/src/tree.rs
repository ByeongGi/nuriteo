//! The namespace: inodes, directories, link counts, and the one reducer every namespace change
//! goes through, live and during replay.

use std::collections::BTreeMap;

use crate::fs::{
    Attr, DirEntry, Error, FileKind, Ino, NewInode, NodeKind, RenameMode, SetAttr, Timespec,
};

/// What a regular file's bytes are, as one store keeps them.
pub(crate) trait Content: Default {
    fn size(&self) -> u64;
}

impl Content for Vec<u8> {
    fn size(&self) -> u64 {
        self.len() as u64
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Meta {
    pub(crate) perm: u32,
    pub(crate) uid: u32,
    pub(crate) gid: u32,
    pub(crate) nlink: u32,
    pub(crate) atime: Timespec,
    pub(crate) mtime: Timespec,
    pub(crate) ctime: Timespec,
    pub(crate) btime: Timespec,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Dir {
    pub(crate) entries: BTreeMap<Vec<u8>, Ino>,
    pub(crate) parent: Ino,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Body<C> {
    File(C),
    Dir(Dir),
    Symlink(Vec<u8>),
    Special(FileKind, u64),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Inode<C> {
    pub(crate) meta: Meta,
    pub(crate) body: Body<C>,
    /// Kernel holders; never stored, so every inode is unheld after a reopen.
    pub(crate) refs: u32,
}

impl<C: Content> Inode<C> {
    pub(crate) fn kind(&self) -> FileKind {
        match &self.body {
            Body::File(_) => FileKind::Regular,
            Body::Dir(_) => FileKind::Directory,
            Body::Symlink(_) => FileKind::Symlink,
            Body::Special(kind, _) => *kind,
        }
    }

    fn dir(&self) -> Result<&Dir, Error> {
        match &self.body {
            Body::Dir(dir) => Ok(dir),
            _ => Err(Error::NotDir),
        }
    }

    fn dir_mut(&mut self) -> Result<&mut Dir, Error> {
        match &mut self.body {
            Body::Dir(dir) => Ok(dir),
            _ => Err(Error::NotDir),
        }
    }

    pub(crate) fn attr(&self) -> Attr {
        let (size, rdev) = match &self.body {
            Body::File(data) => (data.size(), 0),
            Body::Dir(dir) => ((dir.entries.len() as u64 + 2) * 20, 0),
            Body::Symlink(target) => (target.len() as u64, 0),
            Body::Special(_, rdev) => (0, *rdev),
        };
        let m = &self.meta;
        Attr {
            kind: self.kind(),
            perm: m.perm,
            uid: m.uid,
            gid: m.gid,
            nlink: m.nlink,
            size,
            rdev,
            atime: m.atime,
            mtime: m.mtime,
            ctime: m.ctime,
            btime: m.btime,
        }
    }
}

/// A namespace change: the unit the journal records and replay re-applies.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum MetaOp {
    Create {
        parent: Ino,
        name: Vec<u8>,
        ino: Ino,
        node: NewInode,
        now: Timespec,
    },
    Link {
        parent: Ino,
        name: Vec<u8>,
        ino: Ino,
        now: Timespec,
    },
    Unlink {
        parent: Ino,
        name: Vec<u8>,
        now: Timespec,
    },
    Rmdir {
        parent: Ino,
        name: Vec<u8>,
        now: Timespec,
    },
    Rename {
        from_parent: Ino,
        from_name: Vec<u8>,
        to_parent: Ino,
        to_name: Vec<u8>,
        mode: RenameMode,
        now: Timespec,
    },
    SetAttr {
        ino: Ino,
        set: SetAttr,
        now: Timespec,
    },
}

const NAME_MAX: usize = 255;

fn check_name(name: &[u8]) -> Result<(), Error> {
    if name.is_empty() || name == b"." || name == b".." || name.contains(&b'/') || name.contains(&0)
    {
        return Err(Error::Invalid);
    }
    if name.len() > NAME_MAX {
        return Err(Error::NameTooLong);
    }
    Ok(())
}

/// Every inode of one store, keyed by number.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Tree<C> {
    pub(crate) inodes: BTreeMap<Ino, Inode<C>>,
    pub(crate) next_ino: u64,
}

impl<C: Content> Tree<C> {
    /// A tree holding only the root directory, owned by root with mode `0755`.
    pub(crate) fn new() -> Self {
        let mut inodes = BTreeMap::new();
        inodes.insert(
            Ino::ROOT,
            Inode {
                meta: Meta {
                    perm: 0o755,
                    uid: 0,
                    gid: 0,
                    nlink: 2,
                    atime: Timespec::default(),
                    mtime: Timespec::default(),
                    ctime: Timespec::default(),
                    btime: Timespec::default(),
                },
                body: Body::Dir(Dir {
                    entries: BTreeMap::new(),
                    parent: Ino::ROOT,
                }),
                refs: 0,
            },
        );
        Self {
            inodes,
            next_ino: Ino::ROOT.0 + 1,
        }
    }

    pub(crate) fn get(&self, ino: Ino) -> Result<&Inode<C>, Error> {
        self.inodes.get(&ino).ok_or(Error::NotFound)
    }

    pub(crate) fn get_mut(&mut self, ino: Ino) -> Result<&mut Inode<C>, Error> {
        self.inodes.get_mut(&ino).ok_or(Error::NotFound)
    }

    pub(crate) fn file(&self, ino: Ino) -> Result<&C, Error> {
        match &self.get(ino)?.body {
            Body::File(data) => Ok(data),
            _ => Err(Error::IsDir),
        }
    }

    /// A file's content for a data change, with `mtime` and `ctime` set to `now`.
    pub(crate) fn file_mut(&mut self, ino: Ino, now: Timespec) -> Result<&mut C, Error> {
        let inode = self.get_mut(ino)?;
        match &mut inode.body {
            Body::File(data) => {
                inode.meta.mtime = now;
                inode.meta.ctime = now;
                Ok(data)
            }
            _ => Err(Error::IsDir),
        }
    }

    pub(crate) fn lookup(&self, dir: Ino, name: &[u8]) -> Result<Ino, Error> {
        self.get(dir)?
            .dir()?
            .entries
            .get(name)
            .copied()
            .ok_or(Error::NotFound)
    }

    pub(crate) fn parent(&self, dir: Ino) -> Result<Ino, Error> {
        Ok(self.get(dir)?.dir()?.parent)
    }

    pub(crate) fn read_dir(
        &self,
        dir: Ino,
        after: Option<&[u8]>,
        max: usize,
    ) -> Result<Vec<DirEntry>, Error> {
        use std::ops::Bound;
        let entries = &self.get(dir)?.dir()?.entries;
        let start = after.map_or(Bound::Unbounded, Bound::Excluded);
        entries
            .range::<[u8], _>((start, Bound::Unbounded))
            .take(max)
            .map(|(name, ino)| {
                Ok(DirEntry {
                    name: name.clone(),
                    ino: *ino,
                    kind: self.get(*ino)?.kind(),
                })
            })
            .collect()
    }

    pub(crate) fn readlink(&self, ino: Ino) -> Result<Vec<u8>, Error> {
        match &self.get(ino)?.body {
            Body::Symlink(target) => Ok(target.clone()),
            _ => Err(Error::Invalid),
        }
    }

    pub(crate) fn retain(&mut self, ino: Ino) -> Result<(), Error> {
        self.get_mut(ino)?.refs += 1;
        Ok(())
    }

    /// Drops a holder, returning the inode if that freed it.
    pub(crate) fn release(&mut self, ino: Ino) -> Result<Option<Inode<C>>, Error> {
        let inode = self.get_mut(ino)?;
        inode.refs = inode.refs.checked_sub(1).ok_or(Error::Invalid)?;
        Ok(self.free_if_unused(ino))
    }

    fn free_if_unused(&mut self, ino: Ino) -> Option<Inode<C>> {
        let inode = self.inodes.get(&ino)?;
        if inode.meta.nlink != 0 || inode.refs != 0 {
            return None;
        }
        self.inodes.remove(&ino)
    }

    /// Whether `ino` is `ancestor` or lies below it.
    fn is_within(&self, mut ino: Ino, ancestor: Ino) -> Result<bool, Error> {
        loop {
            if ino == ancestor {
                return Ok(true);
            }
            let parent = self.parent(ino)?;
            if parent == ino {
                return Ok(false);
            }
            ino = parent;
        }
    }

    fn live_dir(&self, dir: Ino) -> Result<&Dir, Error> {
        let inode = self.get(dir)?;
        let d = inode.dir()?;
        if inode.meta.nlink == 0 {
            return Err(Error::NotFound);
        }
        Ok(d)
    }

    fn touch_dir(&mut self, dir: Ino, now: Timespec) {
        let meta = &mut self.inodes.get_mut(&dir).expect("checked dir").meta;
        meta.mtime = now;
        meta.ctime = now;
    }

    /// Validates and applies one namespace change, returning every inode it freed. On error the
    /// tree is unchanged.
    pub(crate) fn apply(&mut self, op: &MetaOp) -> Result<Vec<Inode<C>>, Error> {
        match op {
            MetaOp::Create {
                parent,
                name,
                ino,
                node,
                now,
            } => self
                .create(*parent, name, *ino, node, *now)
                .map(|()| Vec::new()),
            MetaOp::Link {
                parent,
                name,
                ino,
                now,
            } => self.link(*parent, name, *ino, *now).map(|()| Vec::new()),
            MetaOp::Unlink { parent, name, now } => self.remove(*parent, name, false, *now),
            MetaOp::Rmdir { parent, name, now } => self.remove(*parent, name, true, *now),
            MetaOp::Rename {
                from_parent,
                from_name,
                to_parent,
                to_name,
                mode,
                now,
            } => self.rename(*from_parent, from_name, *to_parent, to_name, *mode, *now),
            MetaOp::SetAttr { ino, set, now } => {
                let meta = &mut self.get_mut(*ino)?.meta;
                if let Some(perm) = set.perm {
                    meta.perm = perm & 0o7777;
                }
                if let Some(uid) = set.uid {
                    meta.uid = uid;
                }
                if let Some(gid) = set.gid {
                    meta.gid = gid;
                }
                if let Some(atime) = set.atime {
                    meta.atime = atime;
                }
                if let Some(mtime) = set.mtime {
                    meta.mtime = mtime;
                }
                meta.ctime = *now;
                Ok(Vec::new())
            }
        }
    }

    fn create(
        &mut self,
        parent: Ino,
        name: &[u8],
        ino: Ino,
        node: &NewInode,
        now: Timespec,
    ) -> Result<(), Error> {
        check_name(name)?;
        if self.live_dir(parent)?.entries.contains_key(name) {
            return Err(Error::Exists);
        }
        if ino.0 < self.next_ino || self.inodes.contains_key(&ino) {
            return Err(Error::Invalid);
        }
        let body = match &node.kind {
            NodeKind::Regular => Body::File(C::default()),
            NodeKind::Directory => Body::Dir(Dir {
                entries: BTreeMap::new(),
                parent,
            }),
            NodeKind::Symlink(target) => Body::Symlink(target.clone()),
            NodeKind::CharDev(rdev) => Body::Special(FileKind::CharDev, *rdev),
            NodeKind::BlockDev(rdev) => Body::Special(FileKind::BlockDev, *rdev),
            NodeKind::Fifo => Body::Special(FileKind::Fifo, 0),
            NodeKind::Socket => Body::Special(FileKind::Socket, 0),
        };
        let is_dir = matches!(body, Body::Dir(_));
        self.inodes.insert(
            ino,
            Inode {
                meta: Meta {
                    perm: node.perm & 0o7777,
                    uid: node.uid,
                    gid: node.gid,
                    nlink: if is_dir { 2 } else { 1 },
                    atime: now,
                    mtime: now,
                    ctime: now,
                    btime: now,
                },
                body,
                refs: 0,
            },
        );
        self.next_ino = ino.0 + 1;
        let dir = self.get_mut(parent)?;
        if is_dir {
            dir.meta.nlink += 1;
        }
        dir.dir_mut()?.entries.insert(name.to_vec(), ino);
        self.touch_dir(parent, now);
        Ok(())
    }

    fn link(&mut self, parent: Ino, name: &[u8], ino: Ino, now: Timespec) -> Result<(), Error> {
        check_name(name)?;
        let target = self.get(ino)?;
        if matches!(target.body, Body::Dir(_)) {
            return Err(Error::NotPermitted);
        }
        if target.meta.nlink == 0 {
            return Err(Error::NotFound);
        }
        if self.live_dir(parent)?.entries.contains_key(name) {
            return Err(Error::Exists);
        }
        let meta = &mut self.get_mut(ino)?.meta;
        meta.nlink += 1;
        meta.ctime = now;
        self.get_mut(parent)?
            .dir_mut()?
            .entries
            .insert(name.to_vec(), ino);
        self.touch_dir(parent, now);
        Ok(())
    }

    /// Checks that `name` in `parent` may be removed as a directory or as a non-directory.
    fn check_remove(&self, parent: Ino, name: &[u8], dir: bool) -> Result<Ino, Error> {
        check_name(name)?;
        let ino = self.lookup(parent, name)?;
        match (&self.get(ino)?.body, dir) {
            (Body::Dir(d), true) if !d.entries.is_empty() => Err(Error::NotEmpty),
            (Body::Dir(_), false) => Err(Error::IsDir),
            (Body::Dir(_), true) => Ok(ino),
            (_, true) => Err(Error::NotDir),
            (_, false) => Ok(ino),
        }
    }

    fn remove(
        &mut self,
        parent: Ino,
        name: &[u8],
        dir: bool,
        now: Timespec,
    ) -> Result<Vec<Inode<C>>, Error> {
        let ino = self.check_remove(parent, name, dir)?;
        Ok(self
            .drop_entry(parent, name, ino, now)
            .into_iter()
            .collect())
    }

    /// Removes a checked entry and its link; returns the inode if that freed it.
    fn drop_entry(
        &mut self,
        parent: Ino,
        name: &[u8],
        ino: Ino,
        now: Timespec,
    ) -> Option<Inode<C>> {
        let p = self.inodes.get_mut(&parent).expect("checked parent");
        if let Body::Dir(d) = &mut p.body {
            d.entries.remove(name);
        }
        let child = self.inodes.get_mut(&ino).expect("checked child");
        child.meta.ctime = now;
        if matches!(child.body, Body::Dir(_)) {
            child.meta.nlink = 0;
            self.inodes
                .get_mut(&parent)
                .expect("checked parent")
                .meta
                .nlink -= 1;
        } else {
            child.meta.nlink -= 1;
        }
        self.touch_dir(parent, now);
        self.free_if_unused(ino)
    }

    fn rename(
        &mut self,
        from_parent: Ino,
        from_name: &[u8],
        to_parent: Ino,
        to_name: &[u8],
        mode: RenameMode,
        now: Timespec,
    ) -> Result<Vec<Inode<C>>, Error> {
        check_name(from_name)?;
        check_name(to_name)?;
        self.live_dir(to_parent)?;
        let src = self.lookup(from_parent, from_name)?;
        let dst = self.lookup(to_parent, to_name).ok();
        let src_dir = matches!(self.get(src)?.body, Body::Dir(_));
        if mode == RenameMode::Exchange {
            let dst = dst.ok_or(Error::NotFound)?;
            let dst_dir = matches!(self.get(dst)?.body, Body::Dir(_));
            if (src_dir && self.is_within(to_parent, src)?)
                || (dst_dir && self.is_within(from_parent, dst)?)
            {
                return Err(Error::Invalid);
            }
            if src == dst {
                return Ok(Vec::new());
            }
            self.set_entry(from_parent, from_name, dst);
            self.set_entry(to_parent, to_name, src);
            self.reparent(src, from_parent, to_parent);
            self.reparent(dst, to_parent, from_parent);
            for ino in [src, dst] {
                self.inodes.get_mut(&ino).expect("checked").meta.ctime = now;
            }
            self.touch_dir(from_parent, now);
            self.touch_dir(to_parent, now);
            return Ok(Vec::new());
        }
        if src_dir && self.is_within(to_parent, src)? {
            return Err(Error::Invalid);
        }
        let mut freed = Vec::new();
        if let Some(dst) = dst {
            if mode == RenameMode::NoReplace {
                return Err(Error::Exists);
            }
            if dst == src {
                return Ok(Vec::new());
            }
            let dst_dir = matches!(self.get(dst)?.body, Body::Dir(_));
            match (src_dir, dst_dir) {
                (true, false) => return Err(Error::NotDir),
                (false, true) => return Err(Error::IsDir),
                _ => {}
            }
            self.check_remove(to_parent, to_name, dst_dir)?;
            freed.extend(self.drop_entry(to_parent, to_name, dst, now));
        }
        if let Body::Dir(d) = &mut self.inodes.get_mut(&from_parent).expect("looked up").body {
            d.entries.remove(from_name);
        }
        self.set_entry(to_parent, to_name, src);
        self.reparent(src, from_parent, to_parent);
        self.inodes.get_mut(&src).expect("looked up").meta.ctime = now;
        self.touch_dir(from_parent, now);
        self.touch_dir(to_parent, now);
        Ok(freed)
    }

    fn set_entry(&mut self, dir: Ino, name: &[u8], ino: Ino) {
        if let Body::Dir(d) = &mut self.inodes.get_mut(&dir).expect("checked dir").body {
            d.entries.insert(name.to_vec(), ino);
        }
    }

    /// Moves a directory's `..` from `from` to `to`, adjusting both link counts.
    fn reparent(&mut self, ino: Ino, from: Ino, to: Ino) {
        if from == to {
            return;
        }
        let Body::Dir(d) = &mut self.inodes.get_mut(&ino).expect("checked").body else {
            return;
        };
        d.parent = to;
        self.inodes.get_mut(&from).expect("checked").meta.nlink -= 1;
        self.inodes.get_mut(&to).expect("checked").meta.nlink += 1;
    }

    /// Checks the invariants replay and checkpoints rely on: entries name live inodes, link
    /// counts match entries, directories point back at their parents, every inode is reachable.
    pub(crate) fn check(&self) -> Result<(), String> {
        let root = self.get(Ino::ROOT).map_err(|_| "missing root".to_owned())?;
        if !matches!(root.body, Body::Dir(_)) {
            return Err("root is not a directory".into());
        }
        let mut links: BTreeMap<Ino, u32> = BTreeMap::new();
        for (&ino, inode) in &self.inodes {
            if ino.0 >= self.next_ino {
                return Err(format!("inode {} at or past next {}", ino.0, self.next_ino));
            }
            if let Body::Dir(d) = &inode.body {
                if inode.meta.nlink == 0 {
                    continue;
                }
                *links.entry(ino).or_default() += 1;
                for (name, child) in &d.entries {
                    let c = self
                        .inodes
                        .get(child)
                        .ok_or_else(|| format!("entry {name:?} names missing inode {}", child.0))?;
                    *links.entry(*child).or_default() += 1;
                    if let Body::Dir(cd) = &c.body {
                        if cd.parent != ino {
                            return Err(format!("directory {} has the wrong parent", child.0));
                        }
                        *links.entry(ino).or_default() += 1;
                    }
                }
            }
        }
        *links.entry(Ino::ROOT).or_default() += 1;
        for (&ino, inode) in &self.inodes {
            let want = links.get(&ino).copied().unwrap_or(0);
            if inode.meta.nlink != want && !(inode.meta.nlink == 0 && inode.refs > 0) {
                return Err(format!(
                    "inode {} has nlink {} but {want} links",
                    ino.0, inode.meta.nlink
                ));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(sec: i64) -> Timespec {
        Timespec { sec, nsec: 0 }
    }

    fn node(kind: NodeKind) -> NewInode {
        NewInode {
            kind,
            perm: 0o644,
            uid: 1,
            gid: 1,
        }
    }

    fn mk(tree: &mut Tree<Vec<u8>>, parent: Ino, name: &[u8], kind: NodeKind) -> Ino {
        let ino = Ino(tree.next_ino);
        tree.apply(&MetaOp::Create {
            parent,
            name: name.to_vec(),
            ino,
            node: node(kind),
            now: t(1),
        })
        .unwrap();
        ino
    }

    fn rename(
        tree: &mut Tree<Vec<u8>>,
        a: (Ino, &[u8]),
        b: (Ino, &[u8]),
        mode: RenameMode,
    ) -> Result<usize, Error> {
        tree.apply(&MetaOp::Rename {
            from_parent: a.0,
            from_name: a.1.to_vec(),
            to_parent: b.0,
            to_name: b.1.to_vec(),
            mode,
            now: t(9),
        })
        .map(|freed| freed.len())
    }

    #[test]
    fn directory_link_counts_follow_subdirectories_and_moves() {
        let mut tree = Tree::<Vec<u8>>::new();
        let a = mk(&mut tree, Ino::ROOT, b"a", NodeKind::Directory);
        let b = mk(&mut tree, Ino::ROOT, b"b", NodeKind::Directory);
        let c = mk(&mut tree, a, b"c", NodeKind::Directory);
        assert_eq!(tree.get(Ino::ROOT).unwrap().meta.nlink, 4);
        assert_eq!(tree.get(a).unwrap().meta.nlink, 3);
        rename(&mut tree, (a, b"c"), (b, b"c"), RenameMode::Replace).unwrap();
        assert_eq!(tree.get(a).unwrap().meta.nlink, 2);
        assert_eq!(tree.get(b).unwrap().meta.nlink, 3);
        assert_eq!(tree.parent(c).unwrap(), b);
        assert_eq!(tree.get(c).unwrap().meta.ctime, t(9));
        tree.check().unwrap();
    }

    #[test]
    fn rename_follows_linux_rules() {
        let mut tree = Tree::<Vec<u8>>::new();
        let d = mk(&mut tree, Ino::ROOT, b"d", NodeKind::Directory);
        let sub = mk(&mut tree, d, b"sub", NodeKind::Directory);
        mk(&mut tree, sub, b"f", NodeKind::Regular);
        let f = mk(&mut tree, Ino::ROOT, b"f", NodeKind::Regular);
        let e = mk(&mut tree, Ino::ROOT, b"e", NodeKind::Directory);
        assert_eq!(
            rename(
                &mut tree,
                (Ino::ROOT, b"d"),
                (sub, b"x"),
                RenameMode::Replace
            ),
            Err(Error::Invalid)
        );
        assert_eq!(
            rename(
                &mut tree,
                (Ino::ROOT, b"f"),
                (Ino::ROOT, b"d"),
                RenameMode::Replace
            ),
            Err(Error::IsDir)
        );
        assert_eq!(
            rename(
                &mut tree,
                (Ino::ROOT, b"d"),
                (Ino::ROOT, b"f"),
                RenameMode::Replace
            ),
            Err(Error::NotDir)
        );
        assert_eq!(
            rename(
                &mut tree,
                (Ino::ROOT, b"e"),
                (d, b"sub"),
                RenameMode::Replace
            ),
            Err(Error::NotEmpty)
        );
        assert_eq!(
            rename(
                &mut tree,
                (Ino::ROOT, b"f"),
                (Ino::ROOT, b"e"),
                RenameMode::NoReplace
            ),
            Err(Error::Exists)
        );
        assert_eq!(
            rename(
                &mut tree,
                (Ino::ROOT, b"nope"),
                (Ino::ROOT, b"x"),
                RenameMode::Replace
            ),
            Err(Error::NotFound)
        );
        let before = tree.clone();
        assert_eq!(
            rename(
                &mut tree,
                (Ino::ROOT, b"f"),
                (Ino::ROOT, b"f"),
                RenameMode::Replace
            ),
            Ok(0)
        );
        assert_eq!(tree, before, "renaming onto the same inode changes nothing");
        assert_eq!(
            rename(
                &mut tree,
                (Ino::ROOT, b"f"),
                (Ino::ROOT, b"e"),
                RenameMode::Exchange
            ),
            Ok(0)
        );
        assert_eq!(tree.lookup(Ino::ROOT, b"e").unwrap(), f);
        assert_eq!(tree.lookup(Ino::ROOT, b"f").unwrap(), e);
        let g = mk(&mut tree, Ino::ROOT, b"g", NodeKind::Regular);
        assert_eq!(
            rename(
                &mut tree,
                (Ino::ROOT, b"g"),
                (Ino::ROOT, b"e"),
                RenameMode::Replace
            ),
            Ok(1),
            "replaced file is freed"
        );
        assert_eq!(tree.lookup(Ino::ROOT, b"e").unwrap(), g);
        assert!(tree.get(f).is_err());
        tree.check().unwrap();
    }

    #[test]
    fn unlinked_open_inodes_live_until_released() {
        let mut tree = Tree::<Vec<u8>>::new();
        let f = mk(&mut tree, Ino::ROOT, b"f", NodeKind::Regular);
        tree.retain(f).unwrap();
        let freed = tree
            .apply(&MetaOp::Unlink {
                parent: Ino::ROOT,
                name: b"f".to_vec(),
                now: t(2),
            })
            .unwrap();
        assert!(freed.is_empty());
        assert_eq!(tree.get(f).unwrap().meta.nlink, 0);
        assert_eq!(
            tree.apply(&MetaOp::Link {
                parent: Ino::ROOT,
                name: b"g".to_vec(),
                ino: f,
                now: t(3)
            }),
            Err(Error::NotFound),
            "an unlinked inode cannot be linked again"
        );
        assert!(tree.release(f).unwrap().is_some());
        assert!(tree.get(f).is_err());
    }

    #[test]
    fn removal_checks_kind_and_emptiness() {
        let mut tree = Tree::<Vec<u8>>::new();
        let d = mk(&mut tree, Ino::ROOT, b"d", NodeKind::Directory);
        mk(&mut tree, d, b"f", NodeKind::Regular);
        let rm = |tree: &mut Tree<Vec<u8>>, parent, name: &[u8], dir| {
            let name = name.to_vec();
            let now = t(4);
            tree.apply(&if dir {
                MetaOp::Rmdir { parent, name, now }
            } else {
                MetaOp::Unlink { parent, name, now }
            })
        };
        assert_eq!(rm(&mut tree, Ino::ROOT, b"d", false), Err(Error::IsDir));
        assert_eq!(rm(&mut tree, Ino::ROOT, b"d", true), Err(Error::NotEmpty));
        assert_eq!(rm(&mut tree, d, b"f", true), Err(Error::NotDir));
        rm(&mut tree, d, b"f", false).unwrap();
        tree.retain(d).unwrap();
        rm(&mut tree, Ino::ROOT, b"d", true).unwrap();
        assert_eq!(
            tree.apply(&MetaOp::Create {
                parent: d,
                name: b"x".to_vec(),
                ino: Ino(tree.next_ino),
                node: node(NodeKind::Regular),
                now: t(5)
            }),
            Err(Error::NotFound),
            "a removed directory takes no new entries"
        );
        assert_eq!(tree.get(Ino::ROOT).unwrap().meta.nlink, 2);
    }

    #[test]
    fn names_are_checked() {
        let mut tree = Tree::<Vec<u8>>::new();
        for (name, err) in [
            (&b""[..], Error::Invalid),
            (b".", Error::Invalid),
            (b"..", Error::Invalid),
            (b"a/b", Error::Invalid),
            (&[b'x'; 256][..], Error::NameTooLong),
        ] {
            let op = MetaOp::Create {
                parent: Ino::ROOT,
                name: name.to_vec(),
                ino: Ino(tree.next_ino),
                node: node(NodeKind::Regular),
                now: t(1),
            };
            assert_eq!(tree.apply(&op), Err(err));
        }
    }
}
