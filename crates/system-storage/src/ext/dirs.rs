//! Directories: blocks of entries, each of which says how far the next one is.
//!
//! A hash index is not read: the blocks with the entries are the same with one and without,
//! and those with the index look like blocks with no entry. It is taken out before a name is
//! added, as where the name goes would have to follow it.

use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;

use super::{
    Error, ExtImage, FLAG_INDEX, FileKind, Inode, KEPT, KEPT_NAMES, corrupt, crc32, u16_at, u32_at,
};

/// The bytes of an entry before its name.
const HEAD: usize = 8;
/// The entry at the end of a block that has the checksum of it: an inode of 0, this length, no
/// name, and a type there is not.
const TAIL: usize = 12;
const TAIL_TYPE: u8 = 0xde;
/// The largest directory that is read. Its names are held in memory, and an image may say
/// that one has more of them than there is room for.
const LARGEST: u64 = 64 << 20;
/// The most names of one that is read: each takes more memory than it does in the image.
const MOST_NAMES: usize = 1 << 20;

/// An entry of a directory.
#[derive(Debug, Clone, Copy)]
pub(super) struct Entry {
    pub(super) ino: u64,
    /// The type it says the inode has; 0 where the filesystem does not say.
    pub(super) kind: u8,
    /// The block of the directory it is in.
    block: u64,
}

/// A directory as it was read.
#[derive(Debug, Clone, Default)]
pub(super) struct Names {
    pub(super) by: BTreeMap<Vec<u8>, Entry>,
    /// The inode of `..`; 0 when there is none.
    pub(super) up: u64,
    /// The first block that may have room for another name.
    room: u64,
}

/// An entry as it is in a block.
struct Slot {
    at: usize,
    len: usize,
    ino: u32,
    name_len: usize,
    kind: u8,
}

impl Slot {
    fn is(&self, block: &[u8], name: &[u8]) -> bool {
        let start = self.at + HEAD;
        self.ino != 0 && block.get(start..start + self.name_len) == Some(name)
    }
}

fn space_of(name: usize) -> usize {
    (HEAD + name).next_multiple_of(4)
}

/// The type an entry says for an inode of `kind`.
pub(super) fn type_of(kind: FileKind) -> u8 {
    match kind {
        FileKind::Regular => 1,
        FileKind::Directory => 2,
        FileKind::CharDev => 3,
        FileKind::BlockDev => 4,
        FileKind::Fifo => 5,
        FileKind::Socket => 6,
        FileKind::Symlink => 7,
    }
}

/// Writes an entry of `len` bytes at `at`.
fn write_entry(block: &mut [u8], at: usize, len: usize, (ino, kind, name): (u32, u8, &[u8])) {
    // A block of 64 KiB says its whole length as 65535.
    let length = u16::try_from(len).unwrap_or(u16::MAX);
    block[at..at + 4].copy_from_slice(&ino.to_le_bytes());
    block[at + 4..at + 6].copy_from_slice(&length.to_le_bytes());
    block[at + 6] = u8::try_from(name.len()).expect("a name that was checked");
    block[at + 7] = kind;
    block[at + HEAD..at + HEAD + name.len()].copy_from_slice(name);
}

impl ExtImage {
    /// The entries of a block, up to where its checksum is.
    fn slots(&self, block: &[u8]) -> Result<Vec<Slot>, Error> {
        self.slots_to(block, self.entries_end(block))
    }

    fn slots_to(&self, block: &[u8], end: usize) -> Result<Vec<Slot>, Error> {
        let mut slots = Vec::new();
        let mut at = 0;
        while at < end {
            if at + HEAD > end {
                return Err(corrupt("an entry of a directory"));
            }
            let len = match usize::from(u16_at(block, at + 4)) {
                0 | 0xffff if block.len() == 65536 => 65536,
                len => len,
            };
            let name_len = usize::from(block[at + 6]);
            if len < HEAD || !len.is_multiple_of(4) || at + len > end || HEAD + name_len > len {
                return Err(corrupt("an entry of a directory"));
            }
            slots.push(Slot {
                at,
                len,
                ino: u32_at(block, at),
                name_len,
                kind: if self.disk.has_types() {
                    block[at + 7]
                } else {
                    0
                },
            });
            at += len;
        }
        Ok(slots)
    }

    /// Where the entries of a block end: a block with an index has no checksum where the
    /// others have one.
    fn entries_end(&self, block: &[u8]) -> usize {
        if self.disk.sums_metadata() && has_tail(block) {
            block.len() - TAIL
        } else {
            block.len()
        }
    }

    /// The blocks of a directory on disk. It has no holes, and no block twice.
    fn dir_blocks(&self, number: u64, inode: &Inode) -> Result<Vec<u64>, Error> {
        if inode.size > LARGEST || !inode.size.is_multiple_of(self.disk.block) {
            return Err(corrupt("the size of a directory"));
        }
        let runs = self.runs(number, inode)?;
        let mut seen = BTreeSet::new();
        (0..inode.size / self.disk.block)
            .map(|at| {
                let block = runs
                    .find(at)
                    .0
                    .ok_or_else(|| corrupt("a hole in a directory"))?;
                if !seen.insert(block) {
                    return Err(corrupt("a block that is twice in a directory"));
                }
                Ok(block)
            })
            .collect()
    }

    /// The names of the directory `number`.
    pub(super) fn names_of(&self, number: u64) -> Result<Rc<Names>, Error> {
        if let Some(names) = self.dirs.borrow().get(&number) {
            return Ok(Rc::clone(names));
        }
        let inode = self.inode(number)?;
        if inode.kind()? != FileKind::Directory {
            return Err(Error::NotDir);
        }
        let seed = self.inode_seed(number, inode.generation);
        let mut names = Names::default();
        for (at, block) in (0_u64..).zip(self.dir_blocks(number, &inode)?) {
            let bytes = self.block_bytes(block)?;
            if is_index(&inode, at, bytes) {
                if at == 0 {
                    names.up = self.up_of_index(bytes)?;
                }
                continue;
            }
            if self.disk.sums_metadata() && has_tail(bytes) {
                let end = bytes.len() - TAIL;
                if crc32(seed, &bytes[..end]) != u32_at(bytes, end + HEAD) {
                    return Err(corrupt("the checksum of a directory"));
                }
            }
            for slot in self.slots(bytes)? {
                let start = slot.at + HEAD;
                let name = &bytes[start..start + slot.name_len];
                let ino = u64::from(slot.ino);
                if ino == 0 || name.is_empty() || name == b"." {
                    continue;
                }
                if name == b".." {
                    names.up = ino;
                    continue;
                }
                // No path has such a name in it.
                if name.contains(&b'/') || name.contains(&0) {
                    continue;
                }
                if names.by.len() >= MOST_NAMES {
                    return Err(corrupt("a directory with too many names"));
                }
                names.by.entry(name.to_vec()).or_insert(Entry {
                    ino,
                    kind: slot.kind,
                    block: at,
                });
            }
        }
        let names = Rc::new(names);
        self.keep_names(number, &names);
        Ok(names)
    }

    /// What `..` is in the directory `number`, of which only the first block is read.
    pub(super) fn up_of(&self, number: u64, inode: &Inode) -> Result<u64, Error> {
        if let Some(names) = self.dirs.borrow().get(&number) {
            return Ok(names.up);
        }
        let first = self.runs(number, inode)?.find(0).0;
        let bytes = self.block_bytes(first.ok_or_else(|| corrupt("a hole in a directory"))?)?;
        let slots = if is_index(inode, 0, bytes) {
            return self.up_of_index(bytes);
        } else {
            self.slots(bytes)?
        };
        let up = slots.iter().find(|slot| slot.is(bytes, b".."));
        up.map(|slot| u64::from(slot.ino))
            .ok_or_else(|| corrupt("a directory with no parent"))
    }

    /// What `..` is in the first block of a directory with an index, which has the index after
    /// it, and may have what was a checksum there before it did.
    fn up_of_index(&self, bytes: &[u8]) -> Result<u64, Error> {
        let slots = self.slots_to(bytes, bytes.len())?;
        match slots[..] {
            [_, Slot { ino, .. }] => Ok(u64::from(ino)),
            _ => Err(corrupt("a directory with an index and no parent")),
        }
    }

    fn keep_names(&self, number: u64, names: &Rc<Names>) {
        let mut dirs = self.dirs.borrow_mut();
        let held: usize = dirs.values().map(|names| names.by.len()).sum();
        if (dirs.len() >= KEPT || held >= KEPT_NAMES) && !dirs.contains_key(&number) {
            dirs.clear();
        }
        dirs.insert(number, Rc::clone(names));
    }

    /// Changes what is remembered of a directory as it was changed on disk.
    fn change_names(&mut self, number: u64, change: impl FnOnce(&mut Names)) {
        if let Some(names) = self.dirs.get_mut().get_mut(&number) {
            change(Rc::make_mut(names));
        }
    }

    /// Puts a block of a directory back with the checksum of what it has now.
    fn put_dir_block(&mut self, seed: u32, block: u64, mut bytes: Vec<u8>) -> Result<(), Error> {
        if self.disk.sums_metadata() && has_tail(&bytes) {
            let end = bytes.len() - TAIL;
            let sum = crc32(seed, &bytes[..end]);
            bytes[end + HEAD..].copy_from_slice(&sum.to_le_bytes());
        }
        self.put(block * self.disk.block, &bytes)
    }

    /// An empty block of a directory: one entry of nothing, and room for the checksum.
    fn empty_block(&self) -> Vec<u8> {
        let size = self.disk.block_len();
        let mut bytes = vec![0; size];
        let end = if self.disk.sums_metadata() {
            write_entry(&mut bytes, size - TAIL, TAIL, (0, TAIL_TYPE, b""));
            size - TAIL
        } else {
            size
        };
        write_entry(&mut bytes, 0, end, (0, 0, b""));
        bytes
    }

    fn said_type(&self, kind: u8) -> u8 {
        if self.disk.has_types() { kind } else { 0 }
    }

    /// The first block of a new directory, with `.` and `..`.
    pub(super) fn first_block(&self, own: u64, up: u64, seed: u32) -> Vec<u8> {
        let mut bytes = self.empty_block();
        let end = self.entries_end(&bytes);
        self.write_dots(&mut bytes, end, own, up);
        if self.disk.sums_metadata() {
            let sum = crc32(seed, &bytes[..end]);
            bytes[end + HEAD..].copy_from_slice(&sum.to_le_bytes());
        }
        bytes
    }

    fn write_dots(&self, bytes: &mut [u8], end: usize, own: u64, up: u64) {
        let dir = self.said_type(type_of(FileKind::Directory));
        let number = |ino: u64| u32::try_from(ino).expect("an inode number has 32 bits");
        write_entry(bytes, 0, 12, (number(own), dir, b"."));
        write_entry(bytes, 12, end - 12, (number(up), dir, b".."));
    }

    /// Takes the index out of a directory, whose blocks then are those of one without.
    fn drop_index(&mut self, number: u64, inode: &mut Inode) -> Result<(), Error> {
        if inode.flags & FLAG_INDEX == 0 {
            return Ok(());
        }
        let up = self.names_of(number)?.up;
        let seed = self.inode_seed(number, inode.generation);
        for (at, block) in (0_u64..).zip(self.dir_blocks(number, inode)?) {
            if is_index(inode, at, self.block_bytes(block)?) {
                let mut bytes = self.empty_block();
                if at == 0 {
                    let end = self.entries_end(&bytes);
                    self.write_dots(&mut bytes, end, number, up);
                }
                self.put_dir_block(seed, block, bytes)?;
            }
        }
        inode.flags &= !FLAG_INDEX;
        self.change_names(number, |names| names.room = 0);
        Ok(())
    }

    /// Adds a name that is not there to a directory. `inode` is that of the directory, which
    /// the caller writes back, as it does when this fails.
    pub(super) fn add_name(
        &mut self,
        number: u64,
        inode: &mut Inode,
        name: &[u8],
        (ino, kind): (u64, FileKind),
    ) -> Result<(), Error> {
        self.drop_index(number, inode)?;
        // The names are not held here: what is changed of them would be changed in a copy.
        let room = self.names_of(number)?.room;
        let seed = self.inode_seed(number, inode.generation);
        let blocks = self.dir_blocks(number, inode)?;
        let need = space_of(name.len());
        let kind = self.said_type(type_of(kind));
        let wanted = (
            u32::try_from(ino).expect("an inode number has 32 bits"),
            kind,
            name,
        );
        for (at, block) in (0_u64..).zip(&blocks).skip(index_of(room)) {
            let bytes = self.block_bytes(*block)?;
            let found = self.slots(bytes)?.into_iter().find_map(|slot| {
                let used = if slot.ino == 0 {
                    0
                } else {
                    space_of(slot.name_len)
                };
                (slot.len >= used + need).then_some((slot, used))
            });
            let Some((slot, used)) = found else {
                continue;
            };
            let mut bytes = bytes.to_vec();
            if used > 0 {
                let short = u16::try_from(used).expect("less than a block");
                bytes[slot.at + 4..slot.at + 6].copy_from_slice(&short.to_le_bytes());
            }
            write_entry(&mut bytes, slot.at + used, slot.len - used, wanted);
            self.put_dir_block(seed, *block, bytes)?;
            self.note_name(number, name, (ino, kind), at);
            return Ok(());
        }
        let at = blocks.len() as u64;
        let size = inode.size + self.disk.block;
        if size > LARGEST || self.names_of(number)?.by.len() >= MOST_NAMES {
            return Err(Error::NoSpace);
        }
        let block = self.grow_dir(number, inode, at)?;
        inode.size = size;
        let mut bytes = self.empty_block();
        let end = self.entries_end(&bytes);
        write_entry(&mut bytes, 0, end, wanted);
        self.put_dir_block(seed, block, bytes)?;
        self.note_name(number, name, (ino, kind), at);
        Ok(())
    }

    fn note_name(&mut self, number: u64, name: &[u8], (ino, kind): (u64, u8), block: u64) {
        // What was full for this name may have room for a shorter one; it is not looked at
        // again until something goes from it.
        self.change_names(number, |names| {
            names.room = names.room.max(block);
            names.by.insert(name.to_vec(), Entry { ino, kind, block });
        });
    }

    /// The block a name is in, its bytes, and the entries of it with the place of the name.
    fn find_name(
        &self,
        number: u64,
        inode: &Inode,
        name: &[u8],
    ) -> Result<(u64, u64, Vec<Slot>, usize), Error> {
        let at = self
            .names_of(number)?
            .by
            .get(name)
            .ok_or(Error::NotFound)?
            .block;
        let blocks = self.dir_blocks(number, inode)?;
        let block = *blocks
            .get(index_of(at))
            .ok_or_else(|| corrupt("a directory that is shorter than it was"))?;
        let bytes = self.block_bytes(block)?;
        let slots = self.slots(bytes)?;
        let place = slots
            .iter()
            .position(|slot| slot.is(bytes, name))
            .ok_or_else(|| corrupt("a name that went from a directory"))?;
        Ok((at, block, slots, place))
    }

    /// Takes a name out of a directory: the entry before it then reaches over it.
    pub(super) fn drop_name(
        &mut self,
        number: u64,
        inode: &Inode,
        name: &[u8],
    ) -> Result<(), Error> {
        let (at, block, slots, place) = self.find_name(number, inode, name)?;
        let mut bytes = self.block_bytes(block)?.to_vec();
        let slot = &slots[place];
        if place == 0 {
            bytes[slot.at..slot.at + 4].fill(0);
        } else {
            let before = &slots[place - 1];
            let len = u16::try_from(before.len + slot.len).unwrap_or(u16::MAX);
            bytes[before.at + 4..before.at + 6].copy_from_slice(&len.to_le_bytes());
        }
        let seed = self.inode_seed(number, inode.generation);
        self.put_dir_block(seed, block, bytes)?;
        self.change_names(number, |names| {
            names.by.remove(name);
            names.room = names.room.min(at);
        });
        Ok(())
    }

    /// Makes a name that is there that of another inode.
    pub(super) fn turn_name(
        &mut self,
        number: u64,
        inode: &Inode,
        name: &[u8],
        (ino, kind): (u64, FileKind),
    ) -> Result<(), Error> {
        let (_, block, slots, place) = self.find_name(number, inode, name)?;
        let mut bytes = self.block_bytes(block)?.to_vec();
        let (slot, kind) = (&slots[place], self.said_type(type_of(kind)));
        let said = u32::try_from(ino).expect("an inode number has 32 bits");
        bytes[slot.at..slot.at + 4].copy_from_slice(&said.to_le_bytes());
        bytes[slot.at + 7] = kind;
        let seed = self.inode_seed(number, inode.generation);
        self.put_dir_block(seed, block, bytes)?;
        self.change_names(number, |names| {
            if let Some(entry) = names.by.get_mut(name) {
                (entry.ino, entry.kind) = (ino, kind);
            }
        });
        Ok(())
    }

    /// Makes `up` what `..` of a directory is.
    pub(super) fn turn_up(&mut self, number: u64, inode: &mut Inode, up: u64) -> Result<(), Error> {
        self.drop_index(number, inode)?;
        let blocks = self.dir_blocks(number, inode)?;
        let block = *blocks
            .first()
            .ok_or_else(|| corrupt("a directory of no blocks"))?;
        let mut bytes = self.block_bytes(block)?.to_vec();
        let slots = self.slots(&bytes)?;
        let slot = slots
            .iter()
            .find(|slot| bytes[slot.at + HEAD..].starts_with(b"..") && slot.name_len == 2)
            .ok_or_else(|| corrupt("a directory with no parent"))?;
        let said = u32::try_from(up).expect("an inode number has 32 bits");
        bytes[slot.at..slot.at + 4].copy_from_slice(&said.to_le_bytes());
        let seed = self.inode_seed(number, inode.generation);
        self.put_dir_block(seed, block, bytes)?;
        self.change_names(number, |names| names.up = up);
        Ok(())
    }
}

fn index_of(block: u64) -> usize {
    usize::try_from(block).expect("a block of a directory that was read")
}

/// Whether the block `at` of a directory has its index, or a part of that, and no names.
fn is_index(dir: &Inode, at: u64, bytes: &[u8]) -> bool {
    let whole = matches!(usize::from(u16_at(bytes, 4)), 0 | 0xffff if bytes.len() == 65536)
        || usize::from(u16_at(bytes, 4)) == bytes.len();
    dir.flags & FLAG_INDEX != 0 && (at == 0 || (u32_at(bytes, 0) == 0 && whole))
}

/// Whether a block ends with the entry that has its checksum.
fn has_tail(block: &[u8]) -> bool {
    let tail = &block[block.len() - TAIL..];
    u32_at(tail, 0) == 0
        && usize::from(u16_at(tail, 4)) == TAIL
        && tail[6] == 0
        && tail[7] == TAIL_TYPE
}
