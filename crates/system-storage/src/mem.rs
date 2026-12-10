use crate::fs::{
    Attr, DirEntry, Error, FileStore, Ino, NewInode, RenameMode, SetAttr, Timespec, Usage,
};
use crate::tree::{Inode, MetaOp, Tree};

/// The in-memory store; [`FileStore::commit`] does nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemStore {
    tree: Tree<Vec<u8>>,
}

impl Default for MemStore {
    fn default() -> Self {
        Self { tree: Tree::new() }
    }
}

impl MemStore {
    /// A store holding only the root directory.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// A store whose root directory is owned by root with `perm`, made at `now`.
    #[must_use]
    pub fn with_root(perm: u32, now: Timespec) -> Self {
        Self {
            tree: Tree::with_root(perm, now),
        }
    }
}

fn index(n: u64) -> Result<usize, Error> {
    usize::try_from(n).map_err(|_| Error::Invalid)
}

/// Grows `data` to `len` zeroed bytes, failing with [`Error::NoSpace`] instead of aborting when
/// memory cannot hold them, as a full tmpfs does.
fn grow(data: &mut Vec<u8>, len: usize) -> Result<(), Error> {
    if let Some(more) = len.checked_sub(data.len()).filter(|more| *more > 0) {
        data.try_reserve_exact(more).map_err(|_| Error::NoSpace)?;
    }
    data.resize(len, 0);
    Ok(())
}

fn inos<C>(freed: Vec<(Ino, Inode<C>)>) -> Vec<Ino> {
    freed.into_iter().map(|(ino, _)| ino).collect()
}

impl FileStore for MemStore {
    fn attr(&self, ino: Ino) -> Result<Attr, Error> {
        Ok(self.tree.get(ino)?.attr())
    }

    fn lookup(&self, dir: Ino, name: &[u8]) -> Result<Ino, Error> {
        self.tree.lookup(dir, name)
    }

    fn parent(&self, dir: Ino) -> Result<Ino, Error> {
        self.tree.parent(dir)
    }

    fn read_dir(&self, dir: Ino, after: Option<&[u8]>, max: usize) -> Result<Vec<DirEntry>, Error> {
        self.tree.read_dir(dir, after, max)
    }

    fn links(&self, ino: Ino) -> Result<Vec<(Ino, Vec<u8>)>, Error> {
        self.tree.links(ino)
    }

    fn readlink(&self, ino: Ino) -> Result<Vec<u8>, Error> {
        self.tree.readlink(ino)
    }

    fn create(
        &mut self,
        parent: Ino,
        name: &[u8],
        node: NewInode,
        now: Timespec,
    ) -> Result<Ino, Error> {
        let ino = Ino(self.tree.next_ino);
        self.tree.apply(&MetaOp::Create {
            parent,
            name: name.to_vec(),
            ino,
            node,
            now,
        })?;
        Ok(ino)
    }

    fn tmpfile(
        &mut self,
        dir: Ino,
        node: NewInode,
        linkable: bool,
        now: Timespec,
    ) -> Result<Ino, Error> {
        let ino = Ino(self.tree.next_ino);
        self.tree.tmpfile(dir, ino, &node, linkable, now)?;
        Ok(ino)
    }

    fn link(&mut self, parent: Ino, name: &[u8], ino: Ino, now: Timespec) -> Result<(), Error> {
        self.tree
            .apply(&MetaOp::Link {
                parent,
                name: name.to_vec(),
                ino,
                now,
            })
            .map(drop)
    }

    fn unlink(&mut self, parent: Ino, name: &[u8], now: Timespec) -> Result<Vec<Ino>, Error> {
        self.tree
            .apply(&MetaOp::Unlink {
                parent,
                name: name.to_vec(),
                now,
            })
            .map(inos)
    }

    fn rmdir(&mut self, parent: Ino, name: &[u8], now: Timespec) -> Result<Vec<Ino>, Error> {
        self.tree
            .apply(&MetaOp::Rmdir {
                parent,
                name: name.to_vec(),
                now,
            })
            .map(inos)
    }

    fn rename(
        &mut self,
        from_parent: Ino,
        from_name: &[u8],
        to_parent: Ino,
        to_name: &[u8],
        mode: RenameMode,
        now: Timespec,
    ) -> Result<Vec<Ino>, Error> {
        self.tree
            .apply(&MetaOp::Rename {
                from_parent,
                from_name: from_name.to_vec(),
                to_parent,
                to_name: to_name.to_vec(),
                mode,
                now,
            })
            .map(inos)
    }

    fn set_attr(&mut self, ino: Ino, set: SetAttr, now: Timespec) -> Result<(), Error> {
        self.tree
            .apply(&MetaOp::SetAttr { ino, set, now })
            .map(drop)
    }

    fn read(&mut self, ino: Ino, off: u64, buf: &mut [u8]) -> Result<usize, Error> {
        let data = self.tree.file(ino)?;
        let start = index(off)?.min(data.len());
        let n = buf.len().min(data.len() - start);
        buf[..n].copy_from_slice(&data[start..start + n]);
        Ok(n)
    }

    fn write(&mut self, ino: Ino, off: u64, data: &[u8], now: Timespec) -> Result<(), Error> {
        self.tree.file(ino)?;
        if data.is_empty() {
            return Ok(());
        }
        let start = index(off)?;
        let end = start.checked_add(data.len()).ok_or(Error::Invalid)?;
        let file = self.tree.file_mut(ino, now)?;
        if file.len() < end {
            grow(file, end)?;
        }
        file[start..end].copy_from_slice(data);
        Ok(())
    }

    fn truncate(&mut self, ino: Ino, len: u64, now: Timespec) -> Result<(), Error> {
        let len = index(len)?;
        grow(self.tree.file_mut(ino, now)?, len)
    }

    fn retain(&mut self, ino: Ino) -> Result<(), Error> {
        self.tree.retain(ino)
    }

    fn release(&mut self, ino: Ino) -> Result<Vec<Ino>, Error> {
        self.tree.release(ino).map(inos)
    }

    fn usage(&self) -> Usage {
        self.tree.usage()
    }

    fn commit(&mut self) -> Result<(), Error> {
        Ok(())
    }
}
