use std::collections::BTreeMap;

use crate::fs::{
    Attr, BLOCK, DirEntry, Error, FileStore, Ino, Limits, NewInode, NodeKind, RenameMode, Seek,
    SetAttr, Timespec, Usage,
};
use crate::pool::Pool;
use crate::tree::{Body, Content, Inode, MetaOp, Tree};

/// The in-memory store; [`FileStore::commit`] does nothing.
#[derive(Debug)]
pub struct MemStore {
    tree: Tree<Pieces>,
    limits: Limits,
    pool: Pool,
    /// Bytes of `pool` it has.
    held: u64,
    /// Blocks stored, of files and long symlinks.
    blocks: u64,
    /// Names of files beyond the first of each.
    names: u64,
    /// Bytes of extended attributes.
    xattrs: u64,
}

/// What an inode takes of the room for them, and of memory: itself, its name and its place in
/// the trees. Linux counts as many for one on tmpfs (`BOGO_INODE_SIZE`).
const INODE: u64 = 1024;
/// Target length from which tmpfs keeps a symlink in a page of its own instead of the inode
/// (`SHORT_SYMLINK_LEN` counts the terminating NUL).
pub const INLINE_SYMLINK: u64 = 128;

/// The blocks and the memory that are left for a file to grow.
#[derive(Debug, Clone, Copy)]
struct Room {
    blocks: u64,
    bytes: u64,
}

impl Default for MemStore {
    fn default() -> Self {
        Self::of(Tree::new())
    }
}

impl Clone for MemStore {
    fn clone(&self) -> Self {
        self.pool.note(self.held);
        Self {
            tree: self.tree.clone(),
            pool: self.pool.clone(),
            ..*self
        }
    }
}

/// Two are equal when their files are.
impl PartialEq for MemStore {
    fn eq(&self, other: &Self) -> bool {
        self.tree == other.tree
    }
}

impl Eq for MemStore {}

impl Drop for MemStore {
    fn drop(&mut self) {
        self.pool.give(self.held);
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
        Self::of(Tree::with_root(perm, now))
    }

    /// A store with `tree`, which holds a root and nothing else.
    fn of(tree: Tree<Pieces>) -> Self {
        let pool = Pool::default();
        pool.note(INODE);
        Self {
            tree,
            limits: Limits::default(),
            pool,
            held: INODE,
            blocks: 0,
            names: 0,
            xattrs: 0,
        }
    }

    fn blocks_left(&self) -> u64 {
        let most = self.limits.blocks.unwrap_or(u64::MAX);
        most.saturating_sub(self.blocks)
    }

    /// Bytes taken of the room for inodes.
    fn inode_space(&self) -> u64 {
        (self.tree.inodes.len() as u64 + self.names) * INODE + self.xattrs
    }

    fn take(&mut self, bytes: u64) -> Result<(), Error> {
        self.pool.take(bytes)?;
        self.held += bytes;
        Ok(())
    }

    fn give(&mut self, bytes: u64) {
        self.pool.give(bytes);
        self.held -= bytes;
    }

    /// Takes the room of an inode, or of another name of one, and `bytes` more of memory.
    fn take_inode(&mut self, bytes: u64) -> Result<(), Error> {
        let most = self.limits.inodes.unwrap_or(u64::MAX);
        if self.inode_space() + INODE > most.saturating_mul(INODE) {
            return Err(Error::NoSpace);
        }
        self.take(INODE + bytes)
    }

    /// Gives back what the inodes `freed` had.
    fn forget(&mut self, freed: Vec<(Ino, Inode<Pieces>)>) -> Vec<Ino> {
        let gone = |(ino, inode): (Ino, Inode<Pieces>)| {
            let (blocks, bytes) = match &inode.body {
                Body::File(data) => (data.stored, data.held),
                Body::Symlink(target) => (symlink_blocks(target), target.len() as u64),
                Body::Dir(_) | Body::Special(..) => (0, 0),
            };
            self.blocks -= blocks;
            self.give(INODE + bytes);
            ino
        };
        freed.into_iter().map(gone).collect()
    }

    /// Whether the file `name` in `dir` has another name.
    fn has_other_name(&self, dir: Ino, name: &[u8]) -> bool {
        let found = self.tree.lookup(dir, name);
        let inode = found.and_then(|ino| self.tree.get(ino));
        inode.is_ok_and(|inode| !matches!(inode.body, Body::Dir(_)) && inode.meta.nlink > 1)
    }

    /// A file that has more lost one of its names.
    fn forget_name(&mut self) {
        self.names -= 1;
        self.give(INODE);
    }

    /// Changes the bytes of a file and counts what it then has.
    fn edit<T>(
        &mut self,
        ino: Ino,
        change: impl FnOnce(&mut Pieces, Room) -> Result<T, Error>,
    ) -> Result<T, Error> {
        let room = Room {
            blocks: self.blocks_left(),
            bytes: self.pool.left(),
        };
        let data = self.tree.contents_mut(ino)?;
        let (blocks, bytes) = (data.stored, data.held);
        let changed = change(data, room);
        self.blocks = self.blocks - blocks + data.stored;
        self.held = self.held - bytes + data.held;
        self.pool.give(bytes);
        self.pool.note(data.held);
        changed
    }
}

/// The blocks a symlink to `target` has.
fn symlink_blocks(target: &[u8]) -> u64 {
    u64::from(target.len() as u64 >= INLINE_SYMLINK)
}

/// Bytes of a file that are kept together.
const PIECE: usize = 256 << 10;
const PIECE_BYTES: u64 = PIECE as u64;
const PAGE: usize = 4096;
const _: () = assert!(PAGE as u64 == BLOCK);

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
    /// Bytes of memory the pieces have, which can be more: what is between two pages of a
    /// piece, and what the last one may grow into.
    held: u64,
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

    /// The bytes of memory it has.
    fn held(&self) -> u64 {
        self.bytes.capacity() as u64
    }

    /// Has room for `from..to`, taking no more than `left` bytes of memory for it. With
    /// `exactly` no more than that: most files fit in a first piece. A later one is of a file
    /// that keeps growing, and doubles.
    fn cover(&mut self, from: usize, to: usize, exactly: bool, left: u64) -> Result<(), Error> {
        let had = self.held();
        let may_have = |want: usize| want as u64 <= had.saturating_add(left);
        let first = from / PAGE * PAGE;
        if self.bytes.is_empty() {
            self.from = first;
        }
        if first < self.from {
            let more = self.from - first;
            let want = more + self.bytes.len();
            if !may_have(want) {
                return Err(Error::NoSpace);
            }
            let mut bytes = Vec::new();
            bytes.try_reserve_exact(want).map_err(|_| Error::NoSpace)?;
            bytes.resize(more, 0);
            bytes.extend_from_slice(&self.bytes);
            (self.from, self.bytes) = (first, bytes);
        }
        let need = to - self.from;
        if need > self.bytes.capacity() {
            let mut want = need;
            if !exactly {
                want = need.max(2 * self.bytes.len()).min(PIECE - self.from);
            }
            if !may_have(want) {
                want = need;
            }
            if !may_have(want) {
                return Err(Error::NoSpace);
            }
            self.bytes
                .try_reserve_exact(want - self.bytes.len())
                .map_err(|_| Error::NoSpace)?;
        }
        if need > self.bytes.len() {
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

    /// The pages of `start..end` that are not stored.
    fn missing(&self, start: u64, end: u64) -> u64 {
        parts(start, end)
            .map(|(number, from, to)| {
                let stored = self.pieces.get(&number).map_or(0, |piece| piece.stored);
                u64::from((pages(from, to) & !stored).count_ones())
            })
            .sum()
    }

    /// Where a write of `start..end` ends that stores no more than `blocks` pages it did not.
    fn reach(&self, start: u64, end: u64, blocks: u64) -> u64 {
        if (end - start) / BLOCK + 2 <= blocks {
            return end;
        }
        let mut left = blocks;
        let mut at = start;
        while at < end {
            let number = at / PIECE_BYTES;
            let page = at % PIECE_BYTES / BLOCK;
            let stored = self.pieces.get(&number).map_or(0, |piece| piece.stored);
            if stored & (1 << page) == 0 {
                if left == 0 {
                    return at;
                }
                left -= 1;
            }
            at = (at / BLOCK + 1) * BLOCK;
        }
        end
    }

    /// Has memory for `start..end`, all or, with [`Error::NoSpace`] as a full tmpfs has it, no
    /// more than before.
    fn cover(&mut self, start: u64, end: u64, room: Room) -> Result<(), Error> {
        // Known without going over the pieces, of which a range can have billions.
        let most = self
            .stored
            .saturating_add(room.blocks.min(room.bytes / BLOCK));
        if (end - start) / BLOCK > most.saturating_add(self.held / BLOCK) {
            return Err(Error::NoSpace);
        }
        if self.missing(start, end) > room.blocks {
            return Err(Error::NoSpace);
        }
        let had = self.held;
        for (number, from, to) in parts(start, end) {
            let left = had.saturating_add(room.bytes) - self.held;
            let piece = self.pieces.entry(number).or_default();
            let before = piece.held();
            let covered = piece.cover(from, to, number == 0, left);
            self.held = self.held - before + piece.held();
            if let Err(error) = covered {
                self.drop_empty();
                return Err(error);
            }
        }
        Ok(())
    }

    /// Drops the pieces that no page is stored of.
    fn drop_empty(&mut self) {
        let held = &mut self.held;
        self.pieces.retain(|_, piece| {
            if piece.stored == 0 {
                *held -= piece.held();
            }
            piece.stored != 0
        });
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
    fn write(&mut self, start: u64, data: &[u8], room: Room) -> Result<(), Error> {
        let end = start.checked_add(data.len() as u64).ok_or(Error::Invalid)?;
        self.cover(start, end, room)?;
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
                self.held -= piece.held();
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
            let before = piece.held();
            piece.clear(from, to);
            self.stored -= piece.drop_pages(bits(from.div_ceil(PAGE), to / PAGE));
            self.held = self.held - before + piece.held();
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
        let (blocks, bytes) = match &node.kind {
            NodeKind::Symlink(target) => (symlink_blocks(target), target.len() as u64),
            _ => (0, 0),
        };
        if blocks > self.blocks_left() {
            return Err(Error::NoSpace);
        }
        self.take_inode(bytes)?;
        let ino = Ino(self.tree.next_ino);
        let created = self.tree.apply(&MetaOp::Create {
            parent,
            name: name.to_vec(),
            ino,
            node,
            now,
        });
        if let Err(error) = created {
            self.give(INODE + bytes);
            return Err(error);
        }
        self.blocks += blocks;
        Ok(ino)
    }

    fn tmpfile(
        &mut self,
        dir: Ino,
        node: NewInode,
        linkable: bool,
        now: Timespec,
    ) -> Result<Ino, Error> {
        self.take_inode(0)?;
        let ino = Ino(self.tree.next_ino);
        if let Err(error) = self.tree.tmpfile(dir, ino, &node, linkable, now) {
            self.give(INODE);
            return Err(error);
        }
        Ok(ino)
    }

    fn link(&mut self, parent: Ino, name: &[u8], ino: Ino, now: Timespec) -> Result<(), Error> {
        // The first name of a file is counted with it.
        let another = self.tree.get(ino)?.meta.nlink > 0;
        if another {
            self.take_inode(0)?;
        }
        let linked = self.tree.apply(&MetaOp::Link {
            parent,
            name: name.to_vec(),
            ino,
            now,
        });
        match linked {
            Ok(_) if another => self.names += 1,
            Err(_) if another => self.give(INODE),
            _ => {}
        }
        linked.map(drop)
    }

    fn unlink(&mut self, parent: Ino, name: &[u8], now: Timespec) -> Result<Vec<Ino>, Error> {
        let named = self.has_other_name(parent, name);
        let freed = self.tree.apply(&MetaOp::Unlink {
            parent,
            name: name.to_vec(),
            now,
        })?;
        if named {
            self.forget_name();
        }
        Ok(self.forget(freed))
    }

    fn rmdir(&mut self, parent: Ino, name: &[u8], now: Timespec) -> Result<Vec<Ino>, Error> {
        let freed = self.tree.apply(&MetaOp::Rmdir {
            parent,
            name: name.to_vec(),
            now,
        })?;
        Ok(self.forget(freed))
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
        // A name of the file it already names is left alone.
        let replaces = mode == RenameMode::Replace
            && self.tree.lookup(from_parent, from_name) != self.tree.lookup(to_parent, to_name);
        let named = replaces && self.has_other_name(to_parent, to_name);
        let freed = self.tree.apply(&MetaOp::Rename {
            from_parent,
            from_name: from_name.to_vec(),
            to_parent,
            to_name: to_name.to_vec(),
            mode,
            now,
        })?;
        if named {
            self.forget_name();
        }
        Ok(self.forget(freed))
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
        self.edit(ino, |file, room| file.write(off, data, room))?;
        self.tree.file_mut(ino, now).map(drop)
    }

    fn truncate(&mut self, ino: Ino, len: u64, now: Timespec) -> Result<(), Error> {
        self.edit(ino, |file, _| {
            file.resize(len);
            Ok(())
        })?;
        self.tree.file_mut(ino, now).map(drop)
    }

    fn stored(&self, ino: Ino) -> Result<u64, Error> {
        Ok(Content::stored(self.tree.file(ino)?))
    }

    fn seek(&self, ino: Ino, off: u64, what: Seek) -> Result<Option<u64>, Error> {
        Ok(self.tree.file(ino)?.seek(off, what))
    }

    fn punch(&mut self, ino: Ino, off: u64, len: u64, now: Timespec) -> Result<(), Error> {
        let end = off.checked_add(len).ok_or(Error::Invalid)?;
        self.edit(ino, |file, _| {
            file.punch(off, end);
            Ok(())
        })?;
        self.tree.file_mut(ino, now).map(drop)
    }

    fn reserve(&mut self, ino: Ino, off: u64, len: u64) -> Result<(), Error> {
        let end = off.checked_add(len).ok_or(Error::Invalid)?;
        self.edit(ino, |file, room| {
            file.cover(off, end, room)?;
            file.mark(off, end, false);
            Ok(())
        })
    }

    fn room(&self, ino: Ino, off: u64, len: usize) -> Result<usize, Error> {
        let data = self.tree.file(ino)?;
        let end = off.checked_add(len as u64).ok_or(Error::Invalid)?;
        // One less than there is memory for: a file need not have memory for all of its last
        // block, and then takes the rest of it too.
        let memory = (self.pool.left() / BLOCK).saturating_sub(1);
        let blocks = self.blocks_left().min(memory);
        let reached = data.reach(off, end, blocks) - off;
        Ok(usize::try_from(reached).expect("no more than `len`"))
    }

    fn share(&mut self, pool: &Pool) {
        self.pool.give(self.held);
        pool.note(self.held);
        self.pool = pool.clone();
    }

    fn limits(&self) -> Option<Limits> {
        Some(self.limits)
    }

    fn set_limits(&mut self, limits: Limits) -> Result<(), Error> {
        let used = self.usage();
        let now = self.limits;
        // A store that is new has nothing that was not counted.
        let fresh = self.tree.next_ino == Ino::ROOT.0 + 1;
        for (most, was, used) in [
            (limits.blocks, now.blocks, used.bytes / BLOCK),
            (limits.inodes, now.inodes, used.inodes),
        ] {
            if let Some(most) = most
                && ((was.is_none() && !fresh) || most < used)
            {
                return Err(Error::Invalid);
            }
        }
        self.limits = limits;
        Ok(())
    }

    fn note_xattrs(&mut self, old: u64, new: u64) -> Result<(), Error> {
        let most = self.limits.inodes.unwrap_or(u64::MAX);
        if new > old {
            if self.inode_space() + (new - old) > most.saturating_mul(INODE) {
                return Err(Error::NoSpace);
            }
            self.take(new - old)?;
        } else {
            self.give(old - new);
        }
        self.xattrs = self.xattrs - old + new;
        Ok(())
    }

    fn retain(&mut self, ino: Ino) -> Result<(), Error> {
        self.tree.retain(ino)
    }

    fn release(&mut self, ino: Ino) -> Result<Vec<Ino>, Error> {
        let freed = self.tree.release(ino)?;
        Ok(self.forget(freed))
    }

    fn usage(&self) -> Usage {
        Usage {
            bytes: self.blocks * BLOCK,
            inodes: self.inode_space().div_ceil(INODE),
        }
    }

    fn commit(&mut self) -> Result<(), Error> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{INODE, MemStore, PAGE, PIECE, Pieces, Room};
    use crate::fs::{
        BLOCK, Error, FileStore, Ino, Limits, NewInode, NodeKind, RenameMode, Seek, Timespec,
    };
    use crate::pool::Pool;

    const ALL: Room = Room {
        blocks: u64::MAX,
        bytes: u64::MAX,
    };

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
                file.write(start as u64, &data, ALL).unwrap();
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
            let held: u64 = file.pieces.values().map(super::Piece::held).sum();
            assert_eq!(file.held, held);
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
        file.write(far + 200_000, &[9], ALL).unwrap();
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
        file.write(0, b"head", ALL).unwrap();
        file.cover(0, 3 * BLOCK, ALL).unwrap();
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
    fn a_range_past_the_room_takes_nothing() {
        let mut file = Pieces::default();
        file.resize(64 << 20);
        let few = Room {
            blocks: 100,
            bytes: 1 << 20,
        };
        assert_eq!(file.cover(0, 101 * BLOCK, few), Err(Error::NoSpace));
        assert_eq!(file.cover(0, 1 << 52, few), Err(Error::NoSpace));
        // There are blocks for it, and no memory.
        let poor = Room {
            blocks: 1000,
            bytes: PIECE as u64,
        };
        let two = (PIECE + PAGE) as u64;
        assert_eq!(file.cover(0, two, poor), Err(Error::NoSpace));
        assert_eq!((file.pieces.len(), file.held), (0, 0));
    }

    fn file() -> NewInode {
        NewInode {
            kind: NodeKind::Regular,
            perm: 0o644,
            uid: 0,
            gid: 0,
        }
    }

    const NOW: Timespec = Timespec { sec: 1, nsec: 0 };

    fn limited(blocks: u64, inodes: u64) -> MemStore {
        let mut store = MemStore::new();
        let limits = Limits {
            blocks: Some(blocks),
            inodes: Some(inodes),
        };
        store.set_limits(limits).unwrap();
        store
    }

    #[test]
    fn a_full_store_takes_what_fits_and_then_nothing() {
        let mut store = limited(10, 100);
        let a = store.create(Ino::ROOT, b"a", file(), NOW).unwrap();
        let data = vec![7; 12 * PAGE];
        assert_eq!(store.room(a, 100, data.len()), Ok(10 * PAGE - 100));
        assert_eq!(store.write(a, 0, &data, NOW), Err(Error::NoSpace));
        store.write(a, 0, &data[..10 * PAGE], NOW).unwrap();
        assert_eq!(store.room(a, 10 * BLOCK, 1), Ok(0));
        // What is there is written over, and a hole takes nothing.
        assert_eq!(store.room(a, 5, 100), Ok(100));
        store.truncate(a, 1 << 40, NOW).unwrap();
        assert_eq!(store.reserve(a, 10 * BLOCK, 1), Err(Error::NoSpace));
        let long = NewInode {
            kind: NodeKind::Symlink(vec![b'x'; 200]),
            ..file()
        };
        let linked = store.create(Ino::ROOT, b"l", long.clone(), NOW);
        assert_eq!(linked, Err(Error::NoSpace));
        store.punch(a, 0, BLOCK, NOW).unwrap();
        store.create(Ino::ROOT, b"l", long, NOW).unwrap();
        assert_eq!(store.usage().bytes, 10 * BLOCK);
        store.unlink(Ino::ROOT, b"a", NOW).unwrap();
        store.unlink(Ino::ROOT, b"l", NOW).unwrap();
        assert_eq!((store.usage().bytes, store.usage().inodes), (0, 1));
        assert_eq!(store.held, INODE);
    }

    #[test]
    fn names_and_attributes_take_the_room_of_inodes() {
        let mut store = limited(10, 4);
        let a = store.create(Ino::ROOT, b"a", file(), NOW).unwrap();
        store.link(Ino::ROOT, b"b", a, NOW).unwrap();
        store.link(Ino::ROOT, b"c", a, NOW).unwrap();
        let full = Err(Error::NoSpace);
        assert_eq!(store.link(Ino::ROOT, b"d", a, NOW), full);
        assert_eq!(
            store.create(Ino::ROOT, b"d", file(), NOW),
            Err(Error::NoSpace)
        );
        assert_eq!(store.note_xattrs(0, 1), full);
        // One name replaces another of the same file by doing nothing.
        let same = RenameMode::Replace;
        store
            .rename(Ino::ROOT, b"a", Ino::ROOT, b"b", same, NOW)
            .unwrap();
        assert_eq!(store.usage().inodes, 4);
        store.unlink(Ino::ROOT, b"a", NOW).unwrap();
        store.note_xattrs(0, INODE).unwrap();
        assert_eq!(store.usage().inodes, 4);
        store.note_xattrs(INODE, 0).unwrap();
        store.create(Ino::ROOT, b"e", file(), NOW).unwrap();
        store
            .rename(Ino::ROOT, b"e", Ino::ROOT, b"b", same, NOW)
            .unwrap();
        assert_eq!((store.names, store.usage().inodes), (0, 3));
        store.unlink(Ino::ROOT, b"b", NOW).unwrap();
        store.unlink(Ino::ROOT, b"c", NOW).unwrap();
        assert_eq!((store.usage().inodes, store.held), (1, INODE));
    }

    #[test]
    fn limits_are_not_set_below_what_is_there() {
        let mut store = limited(10, 10);
        let a = store.create(Ino::ROOT, b"a", file(), NOW).unwrap();
        store.write(a, 0, &[1; 3 * PAGE], NOW).unwrap();
        let limits = |blocks, inodes| Limits { blocks, inodes };
        for few in [limits(Some(2), Some(10)), limits(Some(10), Some(1))] {
            assert_eq!(store.set_limits(few), Err(Error::Invalid));
        }
        store.set_limits(limits(Some(3), Some(2))).unwrap();
        store.set_limits(limits(None, Some(2))).unwrap();
        let again = store.set_limits(limits(Some(100), Some(2)));
        assert_eq!(again, Err(Error::Invalid));
    }

    #[test]
    fn stores_of_one_pool_leave_each_other_what_they_give_back() {
        let pool = Pool::new(4 * INODE + 9 * BLOCK);
        let (mut one, mut other) = (MemStore::new(), MemStore::new());
        one.share(&pool);
        other.share(&pool);
        let a = one.create(Ino::ROOT, b"a", file(), NOW).unwrap();
        let b = other.create(Ino::ROOT, b"b", file(), NOW).unwrap();
        one.write(a, 0, &[1; 6 * PAGE], NOW).unwrap();
        assert_eq!(other.room(b, 0, 8 * PAGE), Ok(2 * PAGE));
        assert_eq!(other.write(b, 0, &[1; 4 * PAGE], NOW), Err(Error::NoSpace));
        other.write(b, 0, &[1; 2 * PAGE], NOW).unwrap();
        assert_eq!(pool.left(), BLOCK);
        assert_eq!(other.room(b, 2 * BLOCK, 1), Ok(0));
        pool.take(BLOCK).unwrap();
        assert_eq!(
            one.create(Ino::ROOT, b"c", file(), NOW),
            Err(Error::NoSpace)
        );
        drop(one);
        assert_eq!(pool.left(), 2 * INODE + 6 * BLOCK);
        other.write(b, 0, &[1; 3 * PAGE], NOW).unwrap();
        drop(other);
        pool.give(BLOCK);
        assert_eq!(pool.left(), pool.most());
    }

    #[test]
    fn equal_bytes_compare_equal_however_they_came() {
        let mut grown = Pieces::default();
        for _ in 0..5 {
            grown.write(grown.len, &[1; 40_000], ALL).unwrap();
        }
        let mut whole = Pieces::default();
        whole.write(0, &[1; 200_000], ALL).unwrap();
        assert_eq!(grown, whole);
        grown.resize(0);
        assert_eq!(grown, Pieces::default());
    }
}
