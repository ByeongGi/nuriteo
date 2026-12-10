//! A [`FileStore`] kept only in memory, for `/tmp`, throwaway sessions, and as the model the
//! crash tests compare the persistent store against.

use crate::fs::{Attr, DirEntry, Error, FileStore, Ino, NewInode, RenameMode, SetAttr, Timespec};
use crate::tree::{MetaOp, Tree};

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
}

fn index(n: u64) -> Result<usize, Error> {
    usize::try_from(n).map_err(|_| Error::Invalid)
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

    fn unlink(&mut self, parent: Ino, name: &[u8], now: Timespec) -> Result<(), Error> {
        self.tree
            .apply(&MetaOp::Unlink {
                parent,
                name: name.to_vec(),
                now,
            })
            .map(drop)
    }

    fn rmdir(&mut self, parent: Ino, name: &[u8], now: Timespec) -> Result<(), Error> {
        self.tree
            .apply(&MetaOp::Rmdir {
                parent,
                name: name.to_vec(),
                now,
            })
            .map(drop)
    }

    fn rename(
        &mut self,
        from_parent: Ino,
        from_name: &[u8],
        to_parent: Ino,
        to_name: &[u8],
        mode: RenameMode,
        now: Timespec,
    ) -> Result<(), Error> {
        self.tree
            .apply(&MetaOp::Rename {
                from_parent,
                from_name: from_name.to_vec(),
                to_parent,
                to_name: to_name.to_vec(),
                mode,
                now,
            })
            .map(drop)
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
            file.resize(end, 0);
        }
        file[start..end].copy_from_slice(data);
        Ok(())
    }

    fn truncate(&mut self, ino: Ino, len: u64, now: Timespec) -> Result<(), Error> {
        let len = index(len)?;
        self.tree.file_mut(ino, now)?.resize(len, 0);
        Ok(())
    }

    fn retain(&mut self, ino: Ino) -> Result<(), Error> {
        self.tree.retain(ino)
    }

    fn release(&mut self, ino: Ino) -> Result<(), Error> {
        self.tree.release(ino).map(drop)
    }

    fn commit(&mut self) -> Result<(), Error> {
        Ok(())
    }
}
