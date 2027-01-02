//! What is free: the bitmaps of blocks and inodes, the counts of them, and the checksums of
//! both, which are made when everything is written.

use super::{
    COMPAT_RESIZE_INODE, COMPAT_SPARSE_SUPER2, Error, ExtImage, RO_SPARSE_SUPER, corrupt, crc16,
    crc32, halves, sb, u16_at,
};

/// Where the fields of a group descriptor are: the low halves, and the high ones of a
/// descriptor of 64 bytes.
mod desc {
    pub(super) const FREE_BLOCKS: (u64, u64) = (0x0c, 0x2c);
    pub(super) const FREE_INODES: (u64, u64) = (0x0e, 0x2e);
    pub(super) const DIRS: (u64, u64) = (0x10, 0x30);
    pub(super) const FLAGS: u64 = 0x12;
    pub(super) const BLOCKS_SUM: (u64, u64) = (0x18, 0x38);
    pub(super) const INODES_SUM: (u64, u64) = (0x1a, 0x3a);
    pub(super) const UNUSED: (u64, u64) = (0x1c, 0x32);
    pub(super) const CHECKSUM: u64 = 0x1e;
    /// `bg_flags`: no inode of the group was used, and its bitmap was not written.
    pub(super) const INODES_UNINIT: u16 = 1;
    /// `bg_flags`: the bitmap of the blocks was not written.
    pub(super) const BLOCKS_UNINIT: u16 = 2;
}

/// The first bit of `map` from `from` to `end` that is not set.
fn first_clear(map: &[u8], from: u64, end: u64) -> Option<u64> {
    let mut bit = from;
    while bit < end {
        let byte = map[usize::try_from(bit / 8).expect("in a block")];
        if bit.is_multiple_of(8) && byte == 0xff {
            bit += 8;
        } else if byte & (1 << (bit % 8)) == 0 {
            return Some(bit);
        } else {
            bit += 1;
        }
    }
    None
}

fn is_set(map: &[u8], bit: u64) -> bool {
    map[usize::try_from(bit / 8).expect("in a block")] & (1 << (bit % 8)) != 0
}

fn set_bits(map: &mut [u8], from: u64, end: u64, to: bool) {
    for bit in from..end {
        let byte = &mut map[usize::try_from(bit / 8).expect("in a block")];
        if to {
            *byte |= 1 << (bit % 8);
        } else {
            *byte &= !(1 << (bit % 8));
        }
    }
}

impl ExtImage {
    fn desc_at(&self, group: usize) -> u64 {
        (self.disk.first_data + 1) * self.disk.block + group as u64 * self.disk.desc_size
    }

    /// A count of a descriptor, whose high half is there in a descriptor of 64 bytes.
    fn count(&self, group: usize, (low, high): (u64, u64)) -> u32 {
        let at = self.desc_at(group);
        let half = |field: u64| {
            let bytes = self.bytes(at + field, 2).expect("a descriptor was read");
            u32::from(u16_at(bytes, 0))
        };
        half(low)
            | if self.disk.desc_size >= 64 {
                half(high) << 16
            } else {
                0
            }
    }

    fn set_count(&mut self, group: usize, (low, high): (u64, u64), value: u32) {
        let at = self.desc_at(group);
        let (below, above) = halves(value);
        self.put(at + low, &below.to_le_bytes())
            .expect("a descriptor was read");
        if self.disk.desc_size >= 64 {
            self.put(at + high, &above.to_le_bytes())
                .expect("a descriptor was read");
        }
        self.touched.insert(group);
    }

    fn change_count(&mut self, group: usize, field: (u64, u64), by: i64) {
        let value = i64::from(self.count(group, field)) + by;
        let most = if self.disk.desc_size >= 64 {
            u32::MAX
        } else {
            u32::from(u16::MAX)
        };
        // A count that was wrong before stays within what it can be.
        let value = u32::try_from(value.max(0)).unwrap_or(most).min(most);
        self.set_count(group, field, value);
    }

    fn flags(&self, group: usize) -> u16 {
        // Without checksums of the groups the field means nothing.
        if !self.disk.sums_groups() {
            return 0;
        }
        u16_at(
            self.bytes(self.desc_at(group) + desc::FLAGS, 2)
                .expect("a descriptor was read"),
            0,
        )
    }

    fn clear_flag(&mut self, group: usize, flag: u16) {
        let flags = self.flags(group) & !flag;
        self.put(self.desc_at(group) + desc::FLAGS, &flags.to_le_bytes())
            .expect("a descriptor was read");
        self.touched.insert(group);
    }

    /// The blocks of an inode table.
    pub(super) fn table_len(&self) -> u64 {
        (self.disk.inodes_per_group * self.disk.inode_size).div_ceil(self.disk.block)
    }

    /// The blocks at the start of a group that are a copy of the superblock and the
    /// descriptors, where it has one.
    pub(super) fn head_blocks(&self, group: usize) -> u64 {
        let number = group as u64;
        let has_copy = if group == 0 {
            true
        } else if self.disk.compat & COMPAT_SPARSE_SUPER2 != 0 {
            let copies = [self.sb_u32(sb::BACKUPS), self.sb_u32(sb::BACKUPS + 4)];
            copies.iter().any(|copy| u64::from(*copy) == number)
        } else if self.disk.ro_compat & RO_SPARSE_SUPER != 0 {
            number == 1
                || [3, 5, 7].iter().any(|base: &u64| {
                    let mut power = *base;
                    while power < number {
                        power *= base;
                    }
                    power == number
                })
        } else {
            true
        };
        if !has_copy {
            return 0;
        }
        let descriptors =
            (self.groups.len() as u64 * self.disk.desc_size).div_ceil(self.disk.block);
        let reserved = if self.disk.compat & COMPAT_RESIZE_INODE != 0 {
            u64::from(self.sb_u16(sb::RESERVED_GDT))
        } else {
            0
        };
        1 + descriptors + reserved
    }

    /// Notes where the filesystem has what is its own.
    pub(super) fn find_zones(&mut self) {
        let table = self.table_len();
        let mut zones = Vec::new();
        for (index, group) in self.groups.iter().enumerate() {
            let start = self.group_start(index);
            zones.push((start, start + self.head_blocks(index)));
            for (at, len) in [
                (group.blocks_map, 1),
                (group.inodes_map, 1),
                (group.table, table),
            ] {
                zones.push((at, at.saturating_add(len)));
            }
        }
        zones.retain(|(start, end)| start < end);
        zones.sort_unstable();
        self.zones = zones;
    }

    /// Whether nothing the filesystem has for itself is in two places, and all is in it.
    pub(super) fn zones_are_apart(&self) -> bool {
        self.zones.windows(2).all(|pair| pair[0].1 <= pair[1].0)
            && self
                .zones
                .iter()
                .all(|(start, end)| *start >= self.disk.first_data && *end <= self.disk.blocks)
    }

    /// Whether any of `len` blocks from `start` on are the filesystem's own.
    pub(super) fn is_own(&self, start: u64, len: u64) -> bool {
        let end = start.saturating_add(len);
        let after = self.zones.partition_point(|zone| zone.0 < end);
        self.zones[..after]
            .last()
            .is_some_and(|zone| zone.1 > start)
    }

    fn group_start(&self, group: usize) -> u64 {
        self.disk.first_data + group as u64 * self.disk.per_group
    }

    /// The blocks a group has: the last one may have fewer than the others.
    fn group_len(&self, group: usize) -> u64 {
        (self.disk.blocks - self.group_start(group)).min(self.disk.per_group)
    }

    /// Writes the bitmap of blocks of a group that has none yet.
    fn ready_blocks(&mut self, group: usize) -> Result<(), Error> {
        if self.flags(group) & desc::BLOCKS_UNINIT == 0 {
            return Ok(());
        }
        let (start, len) = (self.group_start(group), self.group_len(group));
        let head = self.head_blocks(group).min(len);
        let mut taken = vec![(0, head)];
        // Only those in the group are looked at: an image can have a great many of them. They
        // are in order and apart, or the image would not be written.
        let first = self.zones.partition_point(|zone| zone.1 <= start);
        let zones = self.zones[first..].iter();
        for (at, end) in zones.take_while(|zone| zone.0 < start + len) {
            taken.push((at.max(&start) - start, end.min(&(start + len)) - start));
        }
        let bits = self.disk.block * 8;
        let map = self.block_mut(self.groups[group].blocks_map)?;
        map.fill(0);
        for (from, end) in taken {
            set_bits(map, from, end, true);
        }
        set_bits(map, len, bits, true);
        self.clear_flag(group, desc::BLOCKS_UNINIT);
        Ok(())
    }

    fn ready_inodes(&mut self, group: usize) -> Result<(), Error> {
        if self.flags(group) & desc::INODES_UNINIT == 0 {
            return Ok(());
        }
        let (len, bits) = (self.disk.inodes_per_group, self.disk.block * 8);
        let map = self.block_mut(self.groups[group].inodes_map)?;
        map.fill(0);
        set_bits(map, len, bits, true);
        self.clear_flag(group, desc::INODES_UNINIT);
        Ok(())
    }

    /// Takes up to `want` blocks that follow each other, from `goal` on if they are free there.
    pub(super) fn take_blocks(&mut self, goal: u64, want: u64) -> Result<(u64, u64), Error> {
        let goal = goal.clamp(self.disk.first_data, self.disk.blocks - 1) - self.disk.first_data;
        let count = self.groups.len();
        let first = usize::try_from(goal / self.disk.per_group).expect("a group that is there");
        for turn in 0..=count {
            let group = (first + turn) % count;
            let from = if turn == 0 {
                goal % self.disk.per_group
            } else {
                0
            };
            if self.count(group, desc::FREE_BLOCKS) == 0 {
                continue;
            }
            self.ready_blocks(group)?;
            let len = self.group_len(group);
            let map = self.groups[group].blocks_map;
            let bits = self.block_bytes(map)?;
            let Some(start) = first_clear(bits, from, len) else {
                continue;
            };
            let most = (start + want).min(len);
            let end = (start..most).find(|bit| is_set(bits, *bit)).unwrap_or(most);
            let taken = end - start;
            if self.is_own(self.group_start(group) + start, taken) {
                return Err(corrupt("a bitmap that has the inodes as free"));
            }
            set_bits(self.block_mut(map)?, start, end, true);
            self.change_count(group, desc::FREE_BLOCKS, -taken.cast_signed());
            self.free_blocks = self.free_blocks.saturating_sub(taken);
            self.counted = true;
            return Ok((self.group_start(group) + start, taken));
        }
        Err(Error::NoSpace)
    }

    /// Gives back `len` blocks from `start` on.
    pub(super) fn give_blocks(&mut self, start: u64, len: u64) -> Result<(), Error> {
        let (mut at, end) = (start, start + len);
        if start < self.disk.first_data || end > self.disk.blocks {
            return Err(corrupt("a block to free outside the image"));
        }
        while at < end {
            let bit = (at - self.disk.first_data) % self.disk.per_group;
            let group = usize::try_from((at - self.disk.first_data) / self.disk.per_group)
                .expect("a group that is there");
            self.ready_blocks(group)?;
            let here = (end - at).min(self.disk.per_group - bit);
            let map = self.groups[group].blocks_map;
            let bits = self.block_bytes(map)?;
            if !(bit..bit + here).all(|bit| is_set(bits, bit)) {
                return Err(corrupt("a block that is free is freed"));
            }
            set_bits(self.block_mut(map)?, bit, bit + here, false);
            self.change_count(group, desc::FREE_BLOCKS, here.cast_signed());
            self.free_blocks = (self.free_blocks + here).min(self.disk.blocks);
            self.counted = true;
            at += here;
        }
        Ok(())
    }

    /// Takes an inode, in the group of the inode `near` if there is one.
    pub(super) fn take_inode(&mut self, near: u64, dir: bool) -> Result<u64, Error> {
        let count = self.groups.len();
        let each = self.disk.inodes_per_group;
        let first = usize::try_from((near - 1) / each).expect("an inode that was read");
        for turn in 0..count {
            let group = (first + turn) % count;
            if self.count(group, desc::FREE_INODES) == 0 {
                continue;
            }
            self.ready_inodes(group)?;
            let base = group as u64 * each;
            // The first inodes of the image are the filesystem's own.
            let from = (self.disk.first_inode - 1).saturating_sub(base).min(each);
            let end = each.min(self.disk.inodes.saturating_sub(base));
            let map = self.groups[group].inodes_map;
            let Some(bit) = first_clear(self.block_bytes(map)?, from, end) else {
                continue;
            };
            self.check_unused(group, base + bit + 1, bit)?;
            self.forget_inode(base + bit + 1);
            set_bits(self.block_mut(map)?, bit, bit + 1, true);
            self.change_count(group, desc::FREE_INODES, -1);
            if dir {
                self.change_count(group, desc::DIRS, 1);
            }
            if self.disk.sums_groups() {
                // The inodes at the end of the table that were never used.
                let unused = u32::try_from(each - bit - 1).expect("a count in a group");
                let was = self.count(group, desc::UNUSED);
                self.set_count(group, desc::UNUSED, was.min(unused));
            }
            self.free_inodes = self.free_inodes.saturating_sub(1);
            self.counted = true;
            return Ok(base + bit + 1);
        }
        Err(Error::NoSpace)
    }

    /// Whether an inode the bitmap has as free is no file that is there.
    fn check_unused(&self, group: usize, number: u64, bit: u64) -> Result<(), Error> {
        // What was never used may hold anything: `mke2fs` leaves it to be cleared later.
        let unused = if self.disk.sums_groups() {
            u64::from(self.count(group, desc::UNUSED))
        } else {
            0
        };
        let was_used = bit < self.disk.inodes_per_group.saturating_sub(unused);
        let links = u16_at(self.bytes(self.inode_at(number)? + 26, 2)?, 0);
        if self.held.contains_key(&number)
            || self.orphans.contains_key(&number)
            || self.dirs.borrow().contains_key(&number)
            || (was_used && links != 0)
        {
            return Err(corrupt("a bitmap that has a file as free"));
        }
        Ok(())
    }

    pub(super) fn give_inode(&mut self, number: u64, dir: bool) -> Result<(), Error> {
        let each = self.disk.inodes_per_group;
        let group = usize::try_from((number - 1) / each).expect("an inode that was read");
        let bit = (number - 1) % each;
        self.ready_inodes(group)?;
        let map = self.groups[group].inodes_map;
        if !is_set(self.block_bytes(map)?, bit) {
            return Err(corrupt("an inode that is free is freed"));
        }
        set_bits(self.block_mut(map)?, bit, bit + 1, false);
        self.change_count(group, desc::FREE_INODES, 1);
        if dir {
            self.change_count(group, desc::DIRS, -1);
        }
        self.free_inodes = (self.free_inodes + 1).min(self.disk.inodes);
        self.counted = true;
        Ok(())
    }

    /// The checksum a group descriptor should have.
    fn desc_sum(&self, group: usize) -> u16 {
        let raw = self
            .bytes(self.desc_at(group), self.disk.desc_size)
            .expect("a descriptor was read");
        let number = u32::try_from(group).expect("few groups").to_le_bytes();
        let at = usize::try_from(desc::CHECKSUM).expect("small");
        if self.disk.sums_metadata() {
            let sum = crc32(crc32(self.disk.seed, &number), &raw[..at]);
            return halves(crc32(crc32(sum, &[0; 2]), &raw[at + 2..])).0;
        }
        let sum = crc16(crc16(!0, &self.disk.uuid), &number);
        crc16(crc16(sum, &raw[..at]), &raw[at + 2..])
    }

    /// Whether every group descriptor is what its checksum says.
    pub(super) fn groups_are_whole(&self) -> bool {
        !self.disk.sums_groups()
            || (0..self.groups.len()).all(|group| {
                let at = self.desc_at(group) + desc::CHECKSUM;
                self.bytes(at, 2)
                    .is_ok_and(|kept| u16_at(kept, 0) == self.desc_sum(group))
            })
    }

    /// Makes the checksums of the groups that changed.
    pub(super) fn sum_groups(&mut self) -> Result<(), Error> {
        for group in std::mem::take(&mut self.touched) {
            if self.disk.sums_metadata() {
                let MapSums { blocks, inodes } = self.map_sums(group)?;
                if let Some(sum) = blocks {
                    self.set_count(group, desc::BLOCKS_SUM, sum);
                }
                if let Some(sum) = inodes {
                    self.set_count(group, desc::INODES_SUM, sum);
                }
            }
            if self.disk.sums_groups() {
                let sum = self.desc_sum(group);
                self.put(self.desc_at(group) + desc::CHECKSUM, &sum.to_le_bytes())?;
            }
        }
        self.touched.clear();
        Ok(())
    }

    /// The checksums of the bitmaps of a group, of those that were written.
    fn map_sums(&self, group: usize) -> Result<MapSums, Error> {
        let flags = self.flags(group);
        let sum = |map: u64, bits: u64| {
            let len = usize::try_from(bits / 8).expect("in a block");
            Ok::<_, Error>(crc32(self.disk.seed, &self.block_bytes(map)?[..len]))
        };
        let at = self.groups[group];
        Ok(MapSums {
            blocks: (flags & desc::BLOCKS_UNINIT == 0)
                .then(|| sum(at.blocks_map, self.disk.per_group))
                .transpose()?,
            inodes: (flags & desc::INODES_UNINIT == 0)
                .then(|| sum(at.inodes_map, self.disk.inodes_per_group))
                .transpose()?,
        })
    }
}

/// The checksums of the two bitmaps of a group.
struct MapSums {
    blocks: Option<u32>,
    inodes: Option<u32>,
}
