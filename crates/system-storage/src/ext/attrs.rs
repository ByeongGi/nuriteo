//! Extended attributes: in an inode after its own fields, and in one block that inodes with
//! the same ones may share.

use super::{Error, ExtImage, Inode, Xattrs, corrupt, crc32, u16_at, u32_at};

const MAGIC: u32 = 0xea02_0000;
/// The bytes of the header of a block of attributes.
const BLOCK_HEAD: usize = 32;
/// The bytes of an entry before its name.
const ENTRY: usize = 16;
/// What an entry says of the start of a name; the longer one of two that fit is first.
const PREFIXES: [(u8, &[u8]); 6] = [
    (1, b"user."),
    (2, ACCESS),
    (3, DEFAULT),
    (4, b"trusted."),
    (6, b"security."),
    (7, b"system."),
];
const ACCESS: &[u8] = b"system.posix_acl_access";
const DEFAULT: &[u8] = b"system.posix_acl_default";

/// An attribute as it is stored: the number of its prefix, the rest of its name, its value.
type Kept = (u8, Vec<u8>, Vec<u8>);

/// The value of an access control list as programs see it, from what is on disk: that says a
/// user or group only for the entries that have one.
fn list_shown(kept: &[u8]) -> Option<Vec<u8>> {
    if kept.len() < 4 || u32_at(kept, 0) != 1 {
        return None;
    }
    let mut shown = 2_u32.to_le_bytes().to_vec();
    let mut rest = &kept[4..];
    while rest.len() >= 4 {
        let named = matches!(u16_at(rest, 0), 2 | 8);
        shown.extend(&rest[..4]);
        if named {
            shown.extend(rest.get(4..8)?);
        } else {
            shown.extend([0xff; 4]);
        }
        rest = &rest[if named { 8 } else { 4 }..];
    }
    rest.is_empty().then_some(shown)
}

fn list_kept(shown: &[u8]) -> Option<Vec<u8>> {
    if shown.len() < 4 || u32_at(shown, 0) != 2 || !(shown.len() - 4).is_multiple_of(8) {
        return None;
    }
    let mut kept = 1_u32.to_le_bytes().to_vec();
    for entry in shown[4..].chunks_exact(8) {
        let named = matches!(u16_at(entry, 0), 2 | 8);
        kept.extend(&entry[..if named { 8 } else { 4 }]);
    }
    Some(kept)
}

fn split(name: &[u8], value: &[u8]) -> Result<Kept, Error> {
    let (index, prefix) = PREFIXES
        .iter()
        .find(|(index, prefix)| {
            if matches!(index, 2 | 3) {
                name == *prefix
            } else {
                name.starts_with(prefix)
            }
        })
        .ok_or(Error::Unsupported)?;
    let value = if matches!(index, 2 | 3) {
        list_kept(value).ok_or(Error::Invalid)?
    } else {
        value.to_vec()
    };
    let rest = &name[prefix.len()..];
    if rest.len() > 255 {
        return Err(Error::NameTooLong);
    }
    Ok((*index, rest.to_vec(), value))
}

/// The room an attribute takes: its entry and its value.
fn room_of((_, name, value): &Kept) -> usize {
    (ENTRY + name.len()).next_multiple_of(4) + value.len().next_multiple_of(4)
}

/// `e_hash`, which a shared block is found by.
fn hash_of((_, name, value): &Kept) -> u32 {
    let hash = name.iter().fold(0_u32, |hash, byte| {
        // The name is of signed bytes on most machines, and of unsigned ones here as there.
        hash.rotate_left(5) ^ u32::from(*byte)
    });
    value.chunks(4).fold(hash, |hash, word| {
        let mut bytes = [0; 4];
        bytes[..word.len()].copy_from_slice(word);
        hash.rotate_left(16) ^ u32::from_le_bytes(bytes)
    })
}

/// Writes the entries of `all` at `first` of `area` and their values from its end down; a
/// value is said to be so far from `base`. Returns what the hashes of the entries make.
fn write_area(area: &mut [u8], first: usize, base: usize, all: &[Kept]) -> Result<u32, Error> {
    let bad = |_| corrupt("an extended attribute that does not fit");
    let (mut at, mut end) = (first, area.len());
    let mut block_hash = 0_u32;
    for kept in all {
        let (index, name, value) = kept;
        end -= value.len().next_multiple_of(4);
        area[end..end + value.len()].copy_from_slice(value);
        let offset = if value.is_empty() { 0 } else { end - base };
        let hash = hash_of(kept);
        area[at] = u8::try_from(name.len()).map_err(bad)?;
        area[at + 1] = *index;
        let offset = u16::try_from(offset).map_err(bad)?;
        area[at + 2..at + 4].copy_from_slice(&offset.to_le_bytes());
        let size = u32::try_from(value.len()).map_err(bad)?;
        area[at + 8..at + 12].copy_from_slice(&size.to_le_bytes());
        area[at + 12..at + 16].copy_from_slice(&hash.to_le_bytes());
        area[at + ENTRY..at + ENTRY + name.len()].copy_from_slice(name);
        at += (ENTRY + name.len()).next_multiple_of(4);
        block_hash = block_hash.rotate_left(16) ^ hash;
    }
    Ok(block_hash)
}

/// Reads entries of `area` from `first` on, whose values are so far from `base`.
fn read_area(area: &[u8], first: usize, base: usize, all: &mut Xattrs) -> Result<(), Error> {
    let bad = || corrupt("extended attributes");
    let mut at = first;
    while let Some(head) = area.get(at..at + 4) {
        if head == [0; 4] {
            return Ok(());
        }
        let entry = area.get(at..at + ENTRY).ok_or_else(bad)?;
        let end = at + ENTRY + usize::from(entry[0]);
        let name = area.get(at + ENTRY..end).ok_or_else(bad)?;
        // A value in an inode of its own is not read.
        let elsewhere = u32_at(entry, 4) != 0;
        let size = usize::try_from(u32_at(entry, 8)).map_err(|_| bad())?;
        let start = base + usize::from(u16_at(entry, 2));
        let value = if elsewhere || size == 0 {
            &[]
        } else {
            start
                .checked_add(size)
                .and_then(|end| area.get(start..end))
                .ok_or_else(bad)?
        };
        let prefix = PREFIXES.iter().find(|(index, _)| *index == entry[1]);
        // An access control list has all of its name in the number of it.
        if matches!(entry[1], 2 | 3) && !name.is_empty() {
            return Err(bad());
        }
        if let Some((index, prefix)) = prefix.filter(|_| !elsewhere) {
            let value = if matches!(index, 2 | 3) {
                list_shown(value).ok_or_else(bad)?
            } else {
                value.to_vec()
            };
            all.insert([prefix, name].concat(), value);
        }
        at = end.next_multiple_of(4);
    }
    Ok(())
}

impl ExtImage {
    /// Where in an inode its attributes start, when it has room for any.
    fn inside(&self, number: u64) -> Result<Option<(u64, Vec<u8>)>, Error> {
        let at = self.inode_at(number)?;
        let raw = self.bytes(at, self.disk.inode_size)?;
        if raw.len() <= 128 {
            return Ok(None);
        }
        let start = 128 + usize::from(u16_at(raw, 128));
        if !start.is_multiple_of(4) || start + 4 > raw.len() {
            return Ok(None);
        }
        Ok(Some((at + start as u64, raw[start..].to_vec())))
    }

    fn attribute_block(inode: &Inode) -> u64 {
        u64::from(inode.file_acl) | (u64::from(inode.file_acl_high) << 32)
    }

    fn check_attribute_block(&self, block: u64) -> Result<&[u8], Error> {
        self.check_range(block, 1)?;
        let bytes = self.block_bytes(block)?;
        if u32_at(bytes, 0) != MAGIC || u32_at(bytes, 8) != 1 {
            return Err(corrupt("a block of extended attributes"));
        }
        if self.disk.sums_metadata() && self.attribute_sum(block, bytes) != u32_at(bytes, 16) {
            return Err(corrupt("the checksum of extended attributes"));
        }
        Ok(bytes)
    }

    fn attribute_sum(&self, block: u64, bytes: &[u8]) -> u32 {
        let sum = crc32(crc32(self.disk.seed, &block.to_le_bytes()), &bytes[..16]);
        crc32(crc32(sum, &[0; 4]), &bytes[20..])
    }

    /// All the extended attributes of an inode.
    pub(super) fn attributes(&self, number: u64, inode: &Inode) -> Result<Xattrs, Error> {
        let mut all = Xattrs::new();
        let block = Self::attribute_block(inode);
        if block != 0 {
            read_area(self.check_attribute_block(block)?, BLOCK_HEAD, 0, &mut all)?;
        }
        if let Some((_, area)) = self.inside(number)?
            && u32_at(&area, 0) == MAGIC
        {
            read_area(&area, 4, 4, &mut all)?;
        }
        Ok(all)
    }

    /// Lets go of the block of attributes an inode has, which others may have too.
    pub(super) fn drop_attribute_block(&mut self, inode: &mut Inode) -> Result<(), Error> {
        let block = Self::attribute_block(inode);
        if block == 0 {
            return Ok(());
        }
        let others = u32_at(self.check_attribute_block(block)?, 4).saturating_sub(1);
        if others == 0 {
            self.give_blocks(block, 1)?;
        } else {
            let mut bytes = self.block_bytes(block)?.to_vec();
            bytes[4..8].copy_from_slice(&others.to_le_bytes());
            self.put_attribute_block(block, bytes)?;
        }
        (inode.file_acl, inode.file_acl_high) = (0, 0);
        self.count_sectors(inode, -1);
        Ok(())
    }

    fn put_attribute_block(&mut self, block: u64, mut bytes: Vec<u8>) -> Result<(), Error> {
        if self.disk.sums_metadata() {
            let sum = self.attribute_sum(block, &bytes);
            bytes[16..20].copy_from_slice(&sum.to_le_bytes());
        }
        self.put(block * self.disk.block, &bytes)
    }

    /// Makes `all` the attributes of an inode: in the inode what fits there, and the rest in
    /// a block.
    pub(super) fn put_attributes(&mut self, number: u64, all: &Xattrs) -> Result<(), Error> {
        let mut inode = self.inode(number)?;
        let mut kept = all
            .iter()
            .map(|(name, value)| split(name, value))
            .collect::<Result<Vec<_>, _>>()?;
        // A block has them in this order.
        kept.sort_by(|(a, x, _), (b, y, _)| (a, x.len(), x).cmp(&(b, y.len(), y)));
        let inside = self.inside(number)?;
        // The magic number before the entries, and the four zeros after them.
        let mut room = inside
            .as_ref()
            .map_or(0, |(_, area)| area.len().saturating_sub(8));
        let (within, beyond): (Vec<_>, Vec<_>) = kept.into_iter().partition(|one| {
            let needs = room_of(one);
            let fits = needs <= room;
            if fits {
                room -= needs;
            }
            fits
        });
        let size = self.disk.block_len();
        if beyond.iter().map(room_of).sum::<usize>() > size - BLOCK_HEAD - 4 {
            return Err(Error::NoSpace);
        }
        let had = Self::attribute_block(&inode);
        if beyond.is_empty() {
            self.drop_attribute_block(&mut inode)?;
        } else {
            let alone = had != 0 && u32_at(self.check_attribute_block(had)?, 4) == 1;
            let block = if alone {
                had
            } else {
                let goal = self.goal_of(number);
                let (block, _) = self.take_blocks(goal, 1)?;
                self.drop_attribute_block(&mut inode)?;
                self.count_sectors(&mut inode, 1);
                block
            };
            let mut bytes = vec![0; size];
            let hash = write_area(&mut bytes, BLOCK_HEAD, 0, &beyond)?;
            for (at, word) in [(0, MAGIC), (4, 1), (8, 1), (12, hash)] {
                bytes[at..at + 4].copy_from_slice(&word.to_le_bytes());
            }
            self.put_attribute_block(block, bytes)?;
            let at = block.to_le_bytes();
            inode.file_acl = u32_at(&at, 0);
            inode.file_acl_high = u16_at(&at, 4);
        }
        if let Some((at, area)) = inside {
            let mut area = vec![0; area.len()];
            if !within.is_empty() {
                area[..4].copy_from_slice(&MAGIC.to_le_bytes());
                write_area(&mut area, 4, 4, &within)?;
            }
            self.put(at, &area)?;
        }
        self.put_inode(number, &inode)
    }
}

#[cfg(test)]
mod tests {
    use super::{list_kept, list_shown};

    #[test]
    fn an_access_control_list_is_as_it_was_after_it_is_kept() {
        let mut shown = 2_u32.to_le_bytes().to_vec();
        for (tag, id) in [
            (1_u16, !0_u32),
            (2, 1000),
            (4, !0),
            (8, 5),
            (16, !0),
            (32, !0),
        ] {
            shown.extend(tag.to_le_bytes());
            shown.extend(6_u16.to_le_bytes());
            shown.extend(id.to_le_bytes());
        }
        let kept = list_kept(&shown).expect("a list");
        assert_eq!(kept.len(), 4 + 4 * 4 + 2 * 8);
        assert_eq!(list_shown(&kept), Some(shown.clone()));
        assert_eq!(list_shown(&kept[..kept.len() - 1]), None);
        assert_eq!(list_kept(&shown[..shown.len() - 1]), None);
        assert_eq!(list_kept(b""), None);
    }
}
