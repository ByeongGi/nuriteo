use std::collections::BTreeMap;

use crate::fs::{
    Attr, BLOCK, DirEntry, Error, FileStore, Ino, NewInode, RenameMode, Seek, SetAttr, Timespec,
    Usage,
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

/// Bytes of a file that are kept together.
const PIECE: usize = 256 << 10;
const PIECE_BYTES: u64 = PIECE as u64;
const PAGE: usize = 4096;
const _: () = assert!(PAGE as u64 == BLOCK);
/// The most bytes that are stored of one file. The memory is the kernel's own, and a file that
/// took all of it would leave the kernel none.
const MOST: u64 = 1 << 30;

/// A file's bytes in pieces of [`PIECE`] bytes, by their number, so a file grows without moving
/// the bytes it already holds, and has no piece where nothing was written. As one `Vec`, a
/// growing file moved to a new block each time it outgrew its own, holding the old and the new
/// copy at once; linear memory never shrinks, so twice the largest file written stayed resident
/// for the life of the kernel.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Pieces {
    len: u64,
    /// Pages stored, of all pieces.
    stored: u64,
    pieces: BTreeMap<u64, Piece>,
}

/// The bytes from the first page of a piece that is stored to the last. What is past them, or
/// before, is zeros.
#[derive(Debug, Clone, Default)]
struct Piece {
    /// Where `bytes` starts, at a page.
    from: usize,
    bytes: Vec<u8>,
    /// A bit for each page that is stored, and for each of those that was written.
    stored: u64,
    written: u64,
}

impl PartialEq for Piece {
    fn eq(&self, other: &Self) -> bool {
        let bytes = |piece: &Self| {
            let mut all = vec![0; PIECE];
            piece.read(0, &mut all);
            all
        };
        (self.stored, self.written) == (other.stored, other.written) && bytes(self) == bytes(other)
    }
}

impl Eq for Piece {}

/// The bits of the pages that have any byte from `from` to `to`.
fn pages(from: usize, to: usize) -> u64 {
    bits(from / PAGE, to.div_ceil(PAGE))
}

/// The bits from `first` to `end`.
fn bits(first: usize, end: usize) -> u64 {
    if first >= end {
        return 0;
    }
    (u64::MAX << first) & (u64::MAX >> (u64::BITS as usize - end))
}

/// The pieces that `start..end` is in, each with its part of it.
fn parts(start: u64, end: u64) -> impl Iterator<Item = (u64, usize, usize)> {
    let last = end.div_ceil(PIECE_BYTES);
    (start / PIECE_BYTES..last).map(move |number| {
        let base = number * PIECE_BYTES;
        let inside = |at: u64| usize::try_from(at - base).expect("inside a piece");
        (
            number,
            inside(start.max(base)),
            inside(end.min(base + PIECE_BYTES)),
        )
    })
}

impl Piece {
    fn end(&self) -> usize {
        self.from + self.bytes.len()
    }

    fn read(&self, at: usize, buf: &mut [u8]) {
        let (low, high) = (at.max(self.from), (at + buf.len()).min(self.end()));
        if low >= high {
            buf.fill(0);
            return;
        }
        buf[..low - at].fill(0);
        buf[low - at..high - at].copy_from_slice(&self.bytes[low - self.from..high - self.from]);
        buf[high - at..].fill(0);
    }

    /// Has room for `from..to`. With `exactly` no more than that: most files fit in a first
    /// piece. A later one is of a file that keeps growing, and doubles.
    fn cover(&mut self, from: usize, to: usize, exactly: bool) -> Result<(), Error> {
        let first = from / PAGE * PAGE;
        if self.bytes.is_empty() {
            self.from = first;
        }
        if first < self.from {
            let more = self.from - first;
            let mut bytes = Vec::new();
            bytes
                .try_reserve_exact(more + self.bytes.len())
                .map_err(|_| Error::NoSpace)?;
            bytes.resize(more, 0);
            bytes.extend_from_slice(&self.bytes);
            (self.from, self.bytes) = (first, bytes);
        }
        let need = to - self.from;
        if need > self.bytes.len() {
            let want = if exactly {
                need
            } else {
                need.max(2 * self.bytes.len()).min(PIECE - self.from)
            };
            self.bytes
                .try_reserve_exact(want - self.bytes.len())
                .map_err(|_| Error::NoSpace)?;
            self.bytes.resize(need, 0);
        }
        Ok(())
    }

    /// Zeros `from..to`, where there are bytes.
    fn clear(&mut self, from: usize, to: usize) {
        let (low, high) = (from.max(self.from), to.min(self.end()));
        if low < high {
            self.bytes[low - self.from..high - self.from].fill(0);
        }
    }

    /// The pages of `gone` are stored no more; returns how many were.
    fn drop_pages(&mut self, gone: u64) -> u64 {
        let dropped = self.stored & gone;
        if dropped == 0 {
            return 0;
        }
        self.stored &= !gone;
        self.written &= !gone;
        let first = self.stored.trailing_zeros() as usize * PAGE;
        let end = (u64::BITS - self.stored.leading_zeros()) as usize * PAGE;
        if self.stored == 0 {
            self.bytes = Vec::new();
        } else {
            self.bytes.truncate(end - self.from);
            if first > self.from {
                self.bytes
                    .drain(..(first - self.from).min(self.bytes.len()));
                self.from = first;
            }
            self.bytes.shrink_to_fit();
        }
        u64::from(dropped.count_ones())
    }
}

impl Content for Pieces {
    fn size(&self) -> u64 {
        self.len
    }

    fn stored(&self) -> u64 {
        self.stored * BLOCK
    }
}

impl Pieces {
    /// Copies the bytes from `start` into `buf`; returns how many there were.
    fn read(&self, start: u64, buf: &mut [u8]) -> usize {
        let left = self.len.saturating_sub(start);
        let n = usize::try_from(left).unwrap_or(usize::MAX).min(buf.len());
        let mut done = 0;
        for (number, from, to) in parts(start, start + n as u64) {
            let part = &mut buf[done..done + to - from];
            match self.pieces.get(&number) {
                Some(piece) => piece.read(from, part),
                None => part.fill(0),
            }
            done += to - from;
        }
        n
    }

    /// Has memory for `start..end`, all or, with [`Error::NoSpace`] as a full tmpfs has it, no
    /// more than before.
    fn cover(&mut self, start: u64, end: u64) -> Result<(), Error> {
        // Known without going over the pieces, of which a range can have billions.
        if end - start > MOST {
            return Err(Error::NoSpace);
        }
        let missing: u64 = parts(start, end)
            .map(|(number, from, to)| {
                let stored = self.pieces.get(&number).map_or(0, |piece| piece.stored);
                u64::from((pages(from, to) & !stored).count_ones())
            })
            .sum();
        if (self.stored + missing) * BLOCK > MOST {
            return Err(Error::NoSpace);
        }
        for (number, from, to) in parts(start, end) {
            let piece = self.pieces.entry(number).or_default();
            if let Err(error) = piece.cover(from, to, number == 0) {
                self.pieces.retain(|_, piece| piece.stored != 0);
                return Err(error);
            }
        }
        Ok(())
    }

    /// The pages of `start..end`, which is covered, are stored from now on, and with `written`
    /// have been written.
    fn mark(&mut self, start: u64, end: u64, written: bool) {
        for (number, from, to) in parts(start, end) {
            let piece = self.pieces.get_mut(&number).expect("covered before");
            let pages = pages(from, to);
            self.stored += u64::from((pages & !piece.stored).count_ones());
            piece.stored |= pages;
            if written {
                piece.written |= pages;
            }
        }
    }

    /// Writes `data` at `start`, growing the file first.
    fn write(&mut self, start: u64, data: &[u8]) -> Result<(), Error> {
        let end = start.checked_add(data.len() as u64).ok_or(Error::Invalid)?;
        self.cover(start, end)?;
        let mut done = 0;
        for (number, from, to) in parts(start, end) {
            let piece = self.pieces.get_mut(&number).expect("covered before");
            let at = from - piece.from;
            piece.bytes[at..at + to - from].copy_from_slice(&data[done..done + to - from]);
            done += to - from;
        }
        self.mark(start, end, true);
        self.len = self.len.max(end);
        Ok(())
    }

    /// Cuts the file to `len` bytes, or makes it that long by a hole at its end.
    fn resize(&mut self, len: u64) {
        if len > self.len {
            self.len = len;
            return;
        }
        // What was reserved past the end goes too.
        self.pieces
            .split_off(&len.div_ceil(PIECE_BYTES))
            .values()
            .for_each(|piece| {
                self.stored -= u64::from(piece.stored.count_ones());
            });
        self.punch(len, len.next_multiple_of(PIECE_BYTES));
        self.len = len;
    }

    /// Zeros `start..end`, and stores none of the pages that are all in it.
    fn punch(&mut self, start: u64, end: u64) {
        let touched: Vec<u64> = match (start / PIECE_BYTES, end.div_ceil(PIECE_BYTES)) {
            (first, last) if first < last => self
                .pieces
                .range(first..last)
                .map(|(number, _)| *number)
                .collect(),
            _ => return,
        };
        for number in touched {
            let base = number * PIECE_BYTES;
            let inside = |at: u64| usize::try_from(at - base).expect("inside a piece");
            let (from, to) = (inside(start.max(base)), inside(end.min(base + PIECE_BYTES)));
            let piece = self.pieces.get_mut(&number).expect("listed above");
            piece.clear(from, to);
            self.stored -= piece.drop_pages(bits(from.div_ceil(PAGE), to / PAGE));
            if piece.stored == 0 {
                self.pieces.remove(&number);
            }
        }
    }

    fn seek(&self, off: u64, what: Seek) -> Option<u64> {
        if off >= self.len {
            return None;
        }
        let mut at = off;
        while at < self.len {
            let number = at / PIECE_BYTES;
            let base = number * PIECE_BYTES;
            let Some((next, piece)) = self.pieces.range(number..).next() else {
                break;
            };
            if *next != number {
                if what == Seek::Hole {
                    return Some(at);
                }
                at = next * PIECE_BYTES;
                continue;
            }
            let page = usize::try_from(at - base).expect("inside a piece") / PAGE;
            let wanted = match what {
                Seek::Data => piece.written,
                Seek::Hole => !piece.written,
            } & bits(page, PIECE / PAGE);
            if wanted != 0 {
                let found = base + u64::from(wanted.trailing_zeros()) * BLOCK;
                return Some(found.max(at))
                    .filter(|found| *found < self.len)
                    .or(self.end(what));
            }
            at = base + PIECE_BYTES;
        }
        if at < self.len && what == Seek::Hole {
            return Some(at);
        }
        self.end(what)
    }

    /// The end of a file is a hole.
    fn end(&self, what: Seek) -> Option<u64> {
        (what == Seek::Hole).then_some(self.len)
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
        Ok(data.read(off, buf))
    }

    fn write(&mut self, ino: Ino, off: u64, data: &[u8], now: Timespec) -> Result<(), Error> {
        self.tree.file(ino)?;
        if data.is_empty() {
            return Ok(());
        }
        off.checked_add(data.len() as u64).ok_or(Error::Invalid)?;
        self.tree.file_mut(ino, now)?.write(off, data)
    }

    fn truncate(&mut self, ino: Ino, len: u64, now: Timespec) -> Result<(), Error> {
        self.tree.file_mut(ino, now)?.resize(len);
        Ok(())
    }

    fn stored(&self, ino: Ino) -> Result<u64, Error> {
        Ok(Content::stored(self.tree.file(ino)?))
    }

    fn seek(&self, ino: Ino, off: u64, what: Seek) -> Result<Option<u64>, Error> {
        Ok(self.tree.file(ino)?.seek(off, what))
    }

    fn punch(&mut self, ino: Ino, off: u64, len: u64, now: Timespec) -> Result<(), Error> {
        let end = off.checked_add(len).ok_or(Error::Invalid)?;
        self.tree.file_mut(ino, now)?.punch(off, end);
        Ok(())
    }

    fn reserve(&mut self, ino: Ino, off: u64, len: u64) -> Result<(), Error> {
        let end = off.checked_add(len).ok_or(Error::Invalid)?;
        let data = self.tree.contents_mut(ino)?;
        data.cover(off, end)?;
        data.mark(off, end, false);
        Ok(())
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
    use super::{MOST, PAGE, PIECE, Pieces};
    use crate::fs::{BLOCK, Error, Seek};

    fn bytes(pieces: &Pieces) -> Vec<u8> {
        let mut out = vec![0xAA; usize::try_from(pieces.len).unwrap()];
        assert_eq!(pieces.read(0, &mut out), out.len());
        out
    }

    /// What a file should hold, and which pages of it were written.
    #[derive(Default)]
    struct Model {
        bytes: Vec<u8>,
        written: Vec<bool>,
    }

    impl Model {
        fn resize(&mut self, len: usize) {
            self.bytes.resize(len, 0);
            self.written.resize(len.div_ceil(PAGE), false);
        }

        fn seek(&self, off: usize, what: Seek) -> Option<u64> {
            (off < self.bytes.len()).then_some(())?;
            (off..self.bytes.len())
                .find(|at| self.written[at / PAGE] == (what == Seek::Data))
                .or((what == Seek::Hole).then_some(self.bytes.len()))
                .map(|at| at as u64)
        }
    }

    #[test]
    fn a_file_with_holes_is_as_one_buffer_is() {
        let mut model = Model::default();
        let mut file = Pieces::default();
        let mut seed = 7_u32;
        for _ in 0..400 {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            let start = (seed as usize >> 3) % (4 * PIECE);
            let len = (seed as usize >> 11) % (PIECE / 4 + 9) + 1;
            let end = start + len;
            if seed.is_multiple_of(3) {
                file.punch(start as u64, end as u64);
                let cut = end.min(model.bytes.len());
                if start < cut {
                    model.bytes[start..cut].fill(0);
                }
                for page in start.div_ceil(PAGE)..(end / PAGE).min(model.written.len()) {
                    model.written[page] = false;
                }
            } else {
                let data: Vec<u8> = (0..len)
                    .map(|i| (i ^ seed as usize).to_le_bytes()[0])
                    .collect();
                file.write(start as u64, &data).unwrap();
                if model.bytes.len() < end {
                    model.resize(end);
                }
                model.bytes[start..end].copy_from_slice(&data);
                model.written[start / PAGE..end.div_ceil(PAGE)].fill(true);
            }
            if seed.is_multiple_of(7) {
                let len = (seed as usize >> 7) % (model.bytes.len() + PIECE);
                file.resize(len as u64);
                model.resize(len);
            }
            assert!(bytes(&file) == model.bytes);
            let written = model.written.iter().filter(|written| **written).count();
            assert_eq!(file.stored, written as u64);
            let at = (seed as usize >> 5) % (model.bytes.len() + 3);
            for what in [Seek::Data, Seek::Hole] {
                assert_eq!(
                    file.seek(at as u64, what),
                    model.seek(at, what),
                    "{what:?} {at}"
                );
            }
        }
    }

    #[test]
    fn a_byte_far_out_takes_one_page() {
        let mut file = Pieces::default();
        let far = 5 << 40;
        file.write(far + 200_000, &[9]).unwrap();
        assert_eq!((file.len, file.stored), (far + 200_001, 1));
        let held: usize = file
            .pieces
            .values()
            .map(|piece| piece.bytes.capacity())
            .sum();
        assert!(held <= PAGE);
        let page = (far + 200_000) / BLOCK * BLOCK;
        assert_eq!(file.seek(0, Seek::Data), Some(page));
        assert_eq!(file.seek(0, Seek::Hole), Some(0));
        assert_eq!(file.seek(page, Seek::Hole), Some(file.len));
        let mut last = [1; 4];
        assert_eq!(file.read(far + 199_998, &mut last), 3);
        assert_eq!(last, [0, 0, 9, 1]);
        file.resize(10);
        assert_eq!((file.stored, file.pieces.len()), (0, 0));
    }

    #[test]
    fn what_is_reserved_is_stored_and_still_a_hole() {
        let mut file = Pieces::default();
        file.write(0, b"head").unwrap();
        file.cover(0, 3 * BLOCK).unwrap();
        file.mark(0, 3 * BLOCK, false);
        assert_eq!((file.len, file.stored), (4, 3));
        file.resize(3 * BLOCK);
        assert_eq!(file.stored, 3);
        assert_eq!(file.seek(0, Seek::Hole), Some(BLOCK));
        assert_eq!(file.seek(BLOCK, Seek::Data), None);
        file.resize(4);
        assert_eq!((bytes(&file), file.stored), (b"head".to_vec(), 1));
    }

    #[test]
    fn a_file_stores_no_more_than_the_most() {
        let mut file = Pieces::default();
        file.resize(MOST * 4);
        assert_eq!(file.cover(0, MOST + 1), Err(Error::NoSpace));
        assert_eq!(file.cover(0, 1 << 52), Err(Error::NoSpace));
        assert_eq!(file.cover(MOST - 1, 2 * MOST - 1), Err(Error::NoSpace));
        assert!(file.pieces.is_empty());
    }

    #[test]
    fn equal_bytes_compare_equal_however_they_came() {
        let mut grown = Pieces::default();
        for _ in 0..5 {
            grown.write(grown.len, &[1; 40_000]).unwrap();
        }
        let mut whole = Pieces::default();
        whole.write(0, &[1; 200_000]).unwrap();
        assert_eq!(grown, whole);
        grown.resize(0);
        assert_eq!(grown, Pieces::default());
    }
}
