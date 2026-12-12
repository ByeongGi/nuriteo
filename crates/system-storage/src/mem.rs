use crate::fs::{
    Attr, DirEntry, Error, FileStore, Ino, NewInode, RenameMode, SetAttr, Timespec, Usage,
};
use crate::tree::{Content, Inode, MetaOp, Tree};

/// The in-memory store; [`FileStore::commit`] does nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemStore {
    tree: Tree<Pieces>,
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

/// Bytes of a piece of a file: every piece but the last holds this many.
const PIECE: usize = 256 << 10;

/// A file's bytes in pieces of [`PIECE`] bytes, every piece but the last full, so a file grows
/// without moving the bytes it already holds. As one `Vec`, a growing file moved to a new block
/// each time it outgrew its own, holding the old and the new copy at once; linear memory never
/// shrinks, so twice the largest file written stayed resident for the life of the kernel.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Pieces {
    len: usize,
    pieces: Vec<Vec<u8>>,
}

impl Content for Pieces {
    fn size(&self) -> u64 {
        self.len as u64
    }
}

impl Pieces {
    /// Copies the bytes from `start` into `buf`; returns how many there were.
    fn read(&self, start: usize, buf: &mut [u8]) -> usize {
        let start = start.min(self.len);
        let n = buf.len().min(self.len - start);
        let mut done = 0;
        while done < n {
            let at = start + done;
            let piece = &self.pieces[at / PIECE];
            let from = at % PIECE;
            let take = (piece.len() - from).min(n - done);
            buf[done..done + take].copy_from_slice(&piece[from..from + take]);
            done += take;
        }
        n
    }

    /// Writes `data` at `start`, growing the file first.
    fn write(&mut self, start: usize, data: &[u8]) -> Result<(), Error> {
        let end = start.checked_add(data.len()).ok_or(Error::Invalid)?;
        if self.len < end {
            self.resize(end)?;
        }
        let mut done = 0;
        while done < data.len() {
            let at = start + done;
            let piece = &mut self.pieces[at / PIECE];
            let from = at % PIECE;
            let take = (piece.len() - from).min(data.len() - done);
            piece[from..from + take].copy_from_slice(&data[done..done + take]);
            done += take;
        }
        Ok(())
    }

    /// Cuts or zero-extends the file to `len` bytes. Fails with [`Error::NoSpace`], the file
    /// unchanged, instead of aborting when memory cannot hold them, as a full tmpfs does.
    fn resize(&mut self, len: usize) -> Result<(), Error> {
        let was = self.len;
        while self.len < len {
            if let Err(error) = self.extend(len - self.len) {
                self.cut(was);
                return Err(error);
            }
        }
        self.cut(len);
        Ok(())
    }

    /// Adds up to `more` zeroed bytes, at most what the last piece has room for.
    fn extend(&mut self, more: usize) -> Result<(), Error> {
        if self.pieces.last().is_none_or(|piece| piece.len() == PIECE) {
            self.pieces.try_reserve(1).map_err(|_| Error::NoSpace)?;
            self.pieces.push(Vec::new());
        }
        let first = self.pieces.len() == 1;
        let last = self
            .pieces
            .last_mut()
            .expect("a piece with room was just ensured");
        let more = more.min(PIECE - last.len());
        let need = last.len() + more;
        // The first piece holds exactly the file's bytes, as most files fit in it; a later piece,
        // of a file that keeps growing, doubles.
        let want = if first {
            need
        } else {
            need.max(2 * last.len()).min(PIECE)
        };
        last.try_reserve_exact(want - last.len())
            .map_err(|_| Error::NoSpace)?;
        last.resize(last.len() + more, 0);
        self.len += more;
        Ok(())
    }

    /// Drops the bytes from `len` on; nothing when the file is not longer.
    fn cut(&mut self, len: usize) {
        if len >= self.len {
            return;
        }
        let keep = len.div_ceil(PIECE);
        self.pieces.truncate(keep);
        if let Some(last) = self.pieces.last_mut() {
            last.truncate(len - (keep - 1) * PIECE);
        }
        self.len = len;
    }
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
        Ok(data.read(index(off)?, buf))
    }

    fn write(&mut self, ino: Ino, off: u64, data: &[u8], now: Timespec) -> Result<(), Error> {
        self.tree.file(ino)?;
        if data.is_empty() {
            return Ok(());
        }
        let start = index(off)?;
        start.checked_add(data.len()).ok_or(Error::Invalid)?;
        self.tree.file_mut(ino, now)?.write(start, data)
    }

    fn truncate(&mut self, ino: Ino, len: u64, now: Timespec) -> Result<(), Error> {
        let len = index(len)?;
        self.tree.file_mut(ino, now)?.resize(len)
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

#[cfg(test)]
mod tests {
    use super::{PIECE, Pieces};

    fn bytes(pieces: &Pieces) -> Vec<u8> {
        let mut out = vec![0; pieces.len];
        assert_eq!(pieces.read(0, &mut out), pieces.len);
        out
    }

    #[test]
    fn writes_and_reads_across_pieces_as_one_buffer_does() {
        let mut model = Vec::new();
        let mut file = Pieces::default();
        let mut seed = 7_u32;
        for _ in 0..200 {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            let start = (seed as usize >> 3) % (3 * PIECE);
            let len = (seed as usize >> 11) % (PIECE + 9);
            let data: Vec<u8> = (0..len)
                .map(|i| (i ^ seed as usize).to_le_bytes()[0])
                .collect();
            file.write(start, &data).unwrap();
            if model.len() < start + len {
                model.resize(start + len, 0);
            }
            model[start..start + len].copy_from_slice(&data);
            if seed.is_multiple_of(5) {
                let len = (seed as usize >> 7) % (model.len() + PIECE);
                file.resize(len).unwrap();
                model.resize(len, 0);
            }
            assert_eq!(bytes(&file), model);
            let start = (seed as usize >> 5) % (model.len() + 3);
            let mut buf = vec![0xAA; 1000];
            let n = file.read(start, &mut buf);
            let expect = model.get(start.min(model.len())..).unwrap_or(&[]);
            assert_eq!(&buf[..n], &expect[..n.min(expect.len())]);
            assert_eq!(n, 1000.min(expect.len()));
        }
    }

    #[test]
    fn every_piece_but_the_last_is_full_so_equal_bytes_compare_equal() {
        let mut grown = Pieces::default();
        for _ in 0..5 {
            grown.write(grown.len, &[1; 40_000]).unwrap();
        }
        let mut whole = Pieces::default();
        whole.write(0, &[1; 200_000]).unwrap();
        assert_eq!(grown, whole);
        assert!(
            grown
                .pieces
                .iter()
                .rev()
                .skip(1)
                .all(|piece| piece.len() == PIECE)
        );
        grown.resize(PIECE).unwrap();
        assert_eq!(grown.pieces.len(), 1);
        grown.resize(0).unwrap();
        assert_eq!(grown, Pieces::default());
    }
}
