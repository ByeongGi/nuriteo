//! What changes an image: files and directories made, named, moved, written and freed.

use std::rc::Rc;

use super::runs::{Run, Runs};
use super::{
    COMPAT_HAS_JOURNAL, EXT_ROOT, Error, ExtImage, FLAG_EXTENTS, FLAG_HUGE_FILE, FLAGS_FIXED,
    FLAGS_INHERITED, FLAGS_NAMED, FLAGS_OF_DIRS, FLAGS_OF_OTHERS, FLAGS_SHOWN, FileKind,
    INCOMPAT_EXTENTS, INCOMPAT_RECOVER, INCOMPAT_WRITTEN, Ino, Inode, NewInode, RO_DIR_NLINK,
    RO_LARGE_FILE, RO_WRITTEN, SetAttr, Timespec, corrupt, crc32, halves, sb, u16_at,
};
use crate::fs::NodeKind;

/// `EXT4_LINK_MAX`.
const MOST_LINKS: u16 = 65000;
const NAME_MAX: usize = 255;
/// The bytes of an inode past the first 128 that Linux uses.
const EXTRA: u16 = 32;

fn check_name(name: &[u8]) -> Result<(), Error> {
    let none = name.is_empty() || name == b"." || name == b"..";
    if none || name.contains(&b'/') || name.contains(&0) {
        return Err(Error::Invalid);
    }
    if name.len() > NAME_MAX {
        return Err(Error::NameTooLong);
    }
    Ok(())
}

/// The seconds of a time in 32 bits, and the field with its nanoseconds and what the seconds
/// have past 32 bits.
fn time_kept(time: Timespec) -> (u32, u32) {
    let sec = time.sec.to_le_bytes();
    let low = u32::from_le_bytes([sec[0], sec[1], sec[2], sec[3]]);
    let past = (time.sec - i64::from(low.cast_signed())) >> 32;
    let epoch = u32::try_from(past & 3).expect("two bits");
    (low, (time.nsec << 2) | epoch)
}

fn low_half(value: u32) -> [u8; 2] {
    halves(value).0.to_le_bytes()
}

fn high_half(value: u32) -> [u8; 2] {
    halves(value).1.to_le_bytes()
}

/// The flags a file of a kind may have.
fn flags_of(kind: FileKind) -> u32 {
    match kind {
        FileKind::Directory => u32::MAX,
        FileKind::Regular => !FLAGS_OF_DIRS,
        _ => FLAGS_OF_OTHERS | FLAG_EXTENTS,
    }
}

impl ExtImage {
    pub(super) fn may_write(&self) -> Result<(), Error> {
        if self.writing {
            Ok(())
        } else {
            Err(Error::ReadOnly)
        }
    }

    /// Before a change that happens at `now`.
    pub(super) fn start(&mut self, now: Timespec) -> Result<(), Error> {
        self.may_write()?;
        self.now = now;
        Ok(())
    }

    fn seconds(&self) -> u32 {
        time_kept(self.now).0
    }

    /// Lets the image be written, as a mount does.
    pub(super) fn begin(&mut self, now: Timespec) -> Result<(), Error> {
        if self.disk.incompat & INCOMPAT_RECOVER != 0 {
            return Err(Error::Unreplayed);
        }
        if self.disk.incompat & !INCOMPAT_WRITTEN != 0 || self.disk.ro_compat & !RO_WRITTEN != 0 {
            return Err(Error::ReadOnly);
        }
        let held = self
            .disk
            .blocks
            .checked_mul(self.disk.block)
            .is_some_and(|size| size <= self.data.len() as u64);
        if !held || self.disk.first_inode < EXT_ROOT || self.disk.first_data > 1 {
            return Err(corrupt("the superblock"));
        }
        if !self.groups_are_whole() {
            return Err(corrupt("the checksum of a group"));
        }
        if !self.zones_are_apart() {
            return Err(corrupt("the groups"));
        }
        self.writing = true;
        self.now = now;
        self.state = self.sb_u16(sb::STATE);
        let mounts = self.sb_u16(sb::MOUNTS).wrapping_add(1);
        self.put_sb(sb::MOUNTS, &mounts.to_le_bytes());
        self.put_sb(sb::MOUNTED, &self.seconds().to_le_bytes());
        // Until it is unmounted it is one to check: nothing is in the journal to replay.
        let state = self.state & !sb::VALID;
        self.put_sb(sb::STATE, &state.to_le_bytes());
        self.counted = true;
        let freed = self.finish_deleting();
        if freed.is_err() {
            self.writing = false;
        }
        freed?;
        self.settle()
    }

    /// Frees what was open and had no name when the image was last written.
    fn finish_deleting(&mut self) -> Result<(), Error> {
        let mut next = u64::from(self.sb_u32(sb::ORPHAN));
        self.put_sb(sb::ORPHAN, &[0; 4]);
        let mut count = 0;
        while next != 0 {
            count += 1;
            if count > self.disk.inodes || next < self.disk.first_inode {
                return Err(corrupt("the list of inodes to delete"));
            }
            let number = next;
            // The time of deletion is the next one of the list, and not a time.
            self.orphans.insert(number, false);
            let inode = self.inode(number);
            self.orphans.remove(&number);
            let mut inode = inode?;
            next = u64::from(inode.deleted);
            inode.deleted = 0;
            self.put_inode(number, &inode)?;
            if inode.links == 0 {
                self.free(number)?;
            } else if inode.kind()? == FileKind::Regular {
                // It was being cut when the machine stopped.
                self.resize(number, inode.size)?;
            }
        }
        Ok(())
    }

    /// Ends the writing of the image, as the last unmount does.
    pub(super) fn end(&mut self) -> Result<(), Error> {
        if self.orphans.is_empty() {
            self.put_sb(sb::STATE, &self.state.to_le_bytes());
        }
        self.counted = true;
        self.settle()?;
        self.writing = false;
        Ok(())
    }

    /// Makes the image whole: the counts of the superblock and every checksum.
    pub(super) fn settle(&mut self) -> Result<(), Error> {
        if !self.writing {
            return Ok(());
        }
        let first = self.orphans.keys().next().copied().unwrap_or(0);
        let first = u32::try_from(first).expect("an inode number has 32 bits");
        self.put_sb(sb::ORPHAN, &first.to_le_bytes());
        let list: Vec<u64> = self.orphans.keys().copied().collect();
        for (at, number) in list.iter().enumerate() {
            let next = list.get(at + 1).copied().unwrap_or(0);
            let mut inode = self.inode(*number)?;
            inode.deleted = u32::try_from(next).expect("an inode number has 32 bits");
            self.put_inode(*number, &inode)?;
        }
        self.sum_groups()?;
        if self.counted {
            let blocks = self.free_blocks.to_le_bytes();
            self.put_sb(sb::FREE_BLOCKS, &blocks[..4]);
            if self.disk.incompat & super::INCOMPAT_64BIT != 0 {
                self.put_sb(sb::FREE_BLOCKS_HIGH, &blocks[4..]);
            }
            self.put_sb(sb::FREE_INODES, &self.free_inodes.to_le_bytes()[..4]);
            self.put_sb(sb::WRITTEN, &self.seconds().to_le_bytes());
            self.counted = false;
        }
        if self.disk.sums_metadata() {
            let end = sb::CHECKSUM;
            let sum = crc32(!0, self.bytes(sb::AT, end)?);
            self.put_sb(end, &sum.to_le_bytes());
        }
        Ok(())
    }

    /// The blocks that changed, those that follow each other together.
    pub(super) fn pieces(&self) -> Vec<(u64, Vec<u8>)> {
        /// The most bytes of one piece.
        const PIECE: u64 = 1 << 20;
        let block = self.disk.block;
        let mut pieces: Vec<(u64, u64)> = Vec::new();
        for number in &self.dirty {
            let at = number * block;
            match pieces.last_mut() {
                Some((start, len)) if *start + *len == at && *len < PIECE => *len += block,
                _ => pieces.push((at, block)),
            }
        }
        pieces
            .into_iter()
            .filter_map(|(at, len)| {
                // The last block of an image may be cut short.
                let len = len.min((self.data.len() as u64).saturating_sub(at));
                Some((at, self.bytes(at, len).ok()?.to_vec()))
            })
            .collect()
    }

    /// Writes an inode back with the checksum of it. What is not in [`Inode`] stays.
    pub(super) fn put_inode(&mut self, number: u64, inode: &Inode) -> Result<(), Error> {
        let at = self.inode_at(number)?;
        let mut raw = self.bytes(at, self.disk.inode_size)?.to_vec();
        let mut set = |at: usize, bytes: &[u8]| raw[at..at + bytes.len()].copy_from_slice(bytes);
        let size = inode.size.to_le_bytes();
        let (atime, ctime, mtime, btime) = (
            time_kept(inode.atime),
            time_kept(inode.ctime),
            time_kept(inode.mtime),
            time_kept(inode.btime),
        );
        set(0, &inode.mode.to_le_bytes());
        set(2, &low_half(inode.uid));
        set(4, &size[..4]);
        set(8, &atime.0.to_le_bytes());
        set(12, &ctime.0.to_le_bytes());
        set(16, &mtime.0.to_le_bytes());
        set(20, &inode.deleted.to_le_bytes());
        set(24, &low_half(inode.gid));
        set(26, &inode.links.to_le_bytes());
        set(28, &inode.sectors.to_le_bytes());
        set(32, &inode.flags.to_le_bytes());
        set(40, &inode.block);
        set(100, &inode.generation.to_le_bytes());
        set(104, &inode.file_acl.to_le_bytes());
        set(108, &size[4..]);
        set(118, &inode.file_acl_high.to_le_bytes());
        set(120, &high_half(inode.uid));
        set(122, &high_half(inode.gid));
        let extra = if raw.len() > 128 {
            (128 + usize::from(u16_at(&raw, 128))).min(raw.len())
        } else {
            128
        };
        for (end, field) in [
            (136, ctime.1),
            (140, mtime.1),
            (144, atime.1),
            (148, btime.0),
            (152, btime.1),
        ] {
            if end <= extra {
                raw[end - 4..end].copy_from_slice(&field.to_le_bytes());
            }
        }
        if self.disk.sums_metadata() {
            let (sum, wide) = self.inode_sum(number, &raw);
            raw[124..126].copy_from_slice(&low_half(sum));
            if wide {
                raw[130..132].copy_from_slice(&high_half(sum));
            }
        }
        self.put(at, &raw)
    }

    /// The inode of a regular file.
    pub(super) fn file(&self, number: u64) -> Result<Inode, Error> {
        let inode = self.inode(number)?;
        match inode.kind()? {
            FileKind::Regular => Ok(inode),
            FileKind::Directory => Err(Error::IsDir),
            _ => Err(Error::Invalid),
        }
    }

    /// The regular file `number`, to change.
    fn file_to_change(&self, number: u64) -> Result<Inode, Error> {
        let inode = self.file(number)?;
        if inode.flags & FLAG_HUGE_FILE != 0 {
            return Err(corrupt("a file larger than the image"));
        }
        Ok(inode)
    }

    /// The inode of a directory that still has a name.
    fn live_dir(&self, number: u64) -> Result<Inode, Error> {
        let inode = self.inode(number)?;
        if inode.kind()? != FileKind::Directory {
            return Err(Error::NotDir);
        }
        if inode.links == 0 {
            return Err(Error::NotFound);
        }
        Ok(inode)
    }

    /// Where the blocks of an inode are looked for first: in its group.
    pub(super) fn goal_of(&self, number: u64) -> u64 {
        let group = (number - 1) / self.disk.inodes_per_group;
        self.disk.first_data + group * self.disk.per_group
    }

    /// Whether `dir` has no name but `.` and `..`.
    fn is_empty(&self, dir: u64) -> Result<bool, Error> {
        Ok(self.names_of(dir)?.by.is_empty())
    }

    /// The inode a name of `dir` has.
    fn named(&self, dir: u64, name: &[u8]) -> Result<u64, Error> {
        Ok(self.names_of(dir)?.by.get(name).ok_or(Error::NotFound)?.ino)
    }

    fn touch(&self, inode: &mut Inode) {
        inode.mtime = self.now;
        inode.ctime = self.now;
    }

    /// A subdirectory more or less. One with too many to count says 1, and then always does.
    fn count_subdir(&self, inode: &mut Inode, more: bool) {
        let uncounted = self.disk.ro_compat & RO_DIR_NLINK != 0;
        if inode.links == 1 && uncounted {
            return;
        }
        inode.links = if more {
            inode.links.saturating_add(1)
        } else {
            inode.links.saturating_sub(1).max(2)
        };
        if inode.links >= MOST_LINKS && uncounted {
            inode.links = 1;
        }
    }

    fn may_have_subdir(&self, inode: &Inode) -> Result<(), Error> {
        if self.disk.ro_compat & RO_DIR_NLINK == 0 && inode.links >= MOST_LINKS {
            return Err(Error::TooManyLinks);
        }
        Ok(())
    }

    /// Makes an inode with no name yet, next to the directory `near`.
    fn make(&mut self, near: u64, node: &NewInode) -> Result<(u64, Inode), Error> {
        let kind = node.kind.file_kind();
        let is_dir = kind == FileKind::Directory;
        if let NodeKind::Symlink(target) = &node.kind
            && target.len() as u64 >= self.disk.block
        {
            return Err(Error::NameTooLong);
        }
        let number = self.take_inode(near, is_dir)?;
        let made = self.fill(number, near, node);
        if made.is_err() {
            self.maps.get_mut().remove(&number);
            let at = self.inode_at(number)?;
            self.bytes_mut(at, self.disk.inode_size)?.fill(0);
            self.give_inode(number, is_dir)?;
        }
        Ok((number, made?))
    }

    fn fill(&mut self, number: u64, near: u64, node: &NewInode) -> Result<Inode, Error> {
        let kind = node.kind.file_kind();
        let (bits, links) = match kind {
            FileKind::Regular => (0x8000_u16, 1),
            FileKind::Directory => (0x4000, 2),
            FileKind::Symlink => (0xa000, 1),
            FileKind::CharDev => (0x2000, 1),
            FileKind::BlockDev => (0x6000, 1),
            FileKind::Fifo => (0x1000, 1),
            FileKind::Socket => (0xc000, 1),
        };
        let at = self.inode_at(number)?;
        // The generation tells this file from the one that had the inode before.
        let generation = {
            let before = self.bytes(at + 100, 4)?;
            crc32(super::u32_at(before, 0), &self.now.nsec.to_le_bytes()).wrapping_add(1)
        };
        let wanted = self.sb_u16(sb::EXTRA_WANTED).max(EXTRA);
        let raw = self.bytes_mut(at, self.disk.inode_size)?;
        raw.fill(0);
        if raw.len() > 128 {
            let most = u16::try_from(raw.len() - 128).unwrap_or(EXTRA);
            let extra = if wanted.is_multiple_of(4) {
                wanted
            } else {
                EXTRA
            };
            raw[128..130].copy_from_slice(&extra.min(most).to_le_bytes());
        }
        let inherited = self.inode(near)?.flags & FLAGS_INHERITED;
        let perm = u16::try_from(node.perm & 0o7777).expect("twelve bits");
        let mut inode = Inode {
            mode: bits | perm,
            uid: node.uid,
            gid: node.gid,
            size: 0,
            links,
            flags: inherited & flags_of(kind),
            sectors: 0,
            file_acl: 0,
            file_acl_high: 0,
            deleted: 0,
            generation,
            block: [0; 60],
            atime: self.now,
            mtime: self.now,
            ctime: self.now,
            btime: self.now,
        };
        let short = matches!(&node.kind, NodeKind::Symlink(target) if target.len() < 60);
        let mapped = matches!(kind, FileKind::Regular | FileKind::Directory)
            || (kind == FileKind::Symlink && !short);
        if mapped && self.disk.incompat & INCOMPAT_EXTENTS != 0 {
            inode.flags |= FLAG_EXTENTS;
            self.write_runs(number, &mut inode, &mut Runs::default(), &[])?;
        }
        match &node.kind {
            NodeKind::Symlink(target) if short => {
                inode.size = target.len() as u64;
                inode.block[..target.len()].copy_from_slice(target);
            }
            NodeKind::Symlink(target) => {
                let mut bytes = vec![0; self.disk.block_len()];
                bytes[..target.len()].copy_from_slice(target);
                let block = self.grow_dir(number, &mut inode, 0)?;
                self.put(block * self.disk.block, &bytes)?;
                inode.size = target.len() as u64;
            }
            NodeKind::Directory => {
                let seed = self.inode_seed(number, generation);
                let bytes = self.first_block(number, near, seed);
                let block = self.grow_dir(number, &mut inode, 0)?;
                self.put(block * self.disk.block, &bytes)?;
                inode.size = self.disk.block;
            }
            NodeKind::CharDev(device) | NodeKind::BlockDev(device) => {
                let major = (device >> 8) & 0xfff;
                let minor = (device & 0xff) | ((device >> 12) & 0xf_ff00);
                let word = |value: u64| u32::try_from(value).map_err(|_| Error::Invalid);
                if major < 256 && minor < 256 {
                    inode.set_word(0, word((major << 8) | minor)?);
                } else {
                    let low = (minor & 0xff) | (major << 8) | ((minor & !0xff) << 12);
                    inode.set_word(1, word(low)?);
                }
            }
            NodeKind::Regular | NodeKind::Fifo | NodeKind::Socket => {}
        }
        self.put_inode(number, &inode)?;
        Ok(inode)
    }

    /// Gives a directory or a symbolic link the block `at`, whose place on disk it returns.
    pub(super) fn grow_dir(
        &mut self,
        number: u64,
        inode: &mut Inode,
        at: u64,
    ) -> Result<u64, Error> {
        let mut runs = (*self.runs_to_change(number, inode)?).clone();
        let goal = self.goal_after(number, &runs, at);
        let (block, _) = self.take_blocks(goal, 1)?;
        let run = Run {
            at,
            block,
            len: 1,
            written: true,
        };
        self.add_runs(number, inode, &mut runs, vec![run])?;
        Ok(block)
    }

    /// The blocks of an inode that is changed: a link that is still made may look like one
    /// whose target is in the inode.
    fn runs_to_change(&self, number: u64, inode: &Inode) -> Result<Rc<Runs>, Error> {
        if inode.sectors == 0 {
            return Ok(Rc::new(Runs::default()));
        }
        self.runs(number, inode)
    }

    /// Where the block `at` of a file is best: after the one before it.
    fn goal_after(&self, number: u64, runs: &Runs, at: u64) -> u64 {
        let before = runs.list.partition_point(|run| run.at <= at);
        match before.checked_sub(1).map(|index| runs.list[index]) {
            Some(run) => run.block + (at - run.at),
            None => self.goal_of(number),
        }
    }

    /// Adds blocks that were taken to a file, or gives them all back.
    fn add_runs(
        &mut self,
        number: u64,
        inode: &mut Inode,
        runs: &mut Runs,
        added: Vec<Run>,
    ) -> Result<(), Error> {
        let before = runs.clone();
        let changed: Vec<_> = added.iter().map(|run| (*run, true)).collect();
        for run in &added {
            runs.insert(*run);
        }
        let blocks: u64 = added.iter().map(|run| run.len).sum();
        if let Err(err) = self.write_runs(number, inode, runs, &changed) {
            *runs = before;
            self.give_runs(&added)?;
            return Err(err);
        }
        self.count_sectors(inode, blocks.cast_signed());
        self.keep_runs(number, &Rc::new(runs.clone()));
        Ok(())
    }

    fn give_runs(&mut self, runs: &[Run]) -> Result<(), Error> {
        for run in runs {
            self.give_blocks(run.block, run.len)?;
        }
        Ok(())
    }

    /// Takes the blocks from `from` to `end` from a file.
    fn cut_runs(
        &mut self,
        number: u64,
        inode: &mut Inode,
        from: u64,
        end: u64,
    ) -> Result<(), Error> {
        let mut runs = (*self.runs_to_change(number, inode)?).clone();
        let cut = runs.cut(from, end);
        if cut.is_empty() {
            return Ok(());
        }
        // A hole in the middle of an extent makes one more, which may need a block: of those
        // that go, when no other is free.
        let blocks: u64 = cut.iter().map(|run| run.len).sum();
        if !self.can_say(inode, &runs, blocks) {
            return Err(Error::NoSpace);
        }
        let changed: Vec<_> = cut.iter().map(|run| (*run, false)).collect();
        self.give_runs(&cut)?;
        self.write_runs(number, inode, &mut runs, &changed)?;
        self.count_sectors(inode, -blocks.cast_signed());
        self.keep_runs(number, &Rc::new(runs));
        Ok(())
    }

    pub(super) fn make_named(
        &mut self,
        parent: u64,
        name: &[u8],
        node: &NewInode,
    ) -> Result<u64, Error> {
        check_name(name)?;
        let mut dir = self.live_dir(parent)?;
        if self.names_of(parent)?.by.contains_key(name) {
            return Err(Error::Exists);
        }
        let kind = node.kind.file_kind();
        if kind == FileKind::Directory {
            self.may_have_subdir(&dir)?;
        }
        let (number, _) = self.make(parent, node)?;
        let named = self.add_name(parent, &mut dir, name, (number, kind));
        if named.is_ok() {
            if kind == FileKind::Directory {
                self.count_subdir(&mut dir, true);
            }
            self.touch(&mut dir);
            self.remember(number, parent, name);
        }
        self.put_inode(parent, &dir)?;
        if let Err(err) = named {
            let mut inode = self.inode(number)?;
            inode.links = 0;
            self.put_inode(number, &inode)?;
            self.free(number)?;
            return Err(err);
        }
        Ok(number)
    }

    pub(super) fn make_unnamed(
        &mut self,
        dir: u64,
        node: &NewInode,
        linkable: bool,
    ) -> Result<u64, Error> {
        if self.inode(dir)?.kind()? != FileKind::Directory {
            return Err(Error::NotDir);
        }
        if node.kind != NodeKind::Regular {
            return Err(Error::Invalid);
        }
        let (number, mut inode) = self.make(dir, node)?;
        inode.links = 0;
        self.put_inode(number, &inode)?;
        self.orphans.insert(number, linkable);
        self.held.insert(number, 1);
        Ok(number)
    }

    pub(super) fn name_again(
        &mut self,
        parent: u64,
        name: &[u8],
        number: u64,
    ) -> Result<(), Error> {
        check_name(name)?;
        let mut inode = self.inode(number)?;
        let kind = inode.kind()?;
        if kind == FileKind::Directory {
            return Err(Error::NotPermitted);
        }
        if inode.links == 0 && self.orphans.get(&number) != Some(&true) {
            return Err(Error::NotFound);
        }
        if inode.links >= MOST_LINKS {
            return Err(Error::TooManyLinks);
        }
        let mut dir = self.live_dir(parent)?;
        if self.names_of(parent)?.by.contains_key(name) {
            return Err(Error::Exists);
        }
        let named = self.add_name(parent, &mut dir, name, (number, kind));
        if named.is_ok() {
            self.touch(&mut dir);
        }
        self.put_inode(parent, &dir)?;
        named?;
        self.orphans.remove(&number);
        inode.links += 1;
        inode.deleted = 0;
        inode.ctime = self.now;
        self.remember(number, parent, name);
        self.put_inode(number, &inode)
    }

    /// Looks at what a name is that is to go.
    fn to_remove(&self, parent: u64, name: &[u8], dir: bool) -> Result<u64, Error> {
        check_name(name)?;
        let number = self.named(parent, name)?;
        let is_dir = self.inode(number)?.kind()? == FileKind::Directory;
        match (is_dir, dir) {
            (true, false) => Err(Error::IsDir),
            (false, true) => Err(Error::NotDir),
            // A root that is in a directory of itself is not one to remove.
            (true, true) if number == EXT_ROOT || number == parent => {
                Err(corrupt("a directory in itself"))
            }
            (true, true) if !self.is_empty(number)? => Err(Error::NotEmpty),
            _ => Ok(number),
        }
    }

    pub(super) fn remove(
        &mut self,
        parent: u64,
        name: &[u8],
        dir: bool,
    ) -> Result<Vec<Ino>, Error> {
        let number = self.to_remove(parent, name, dir)?;
        let up = self.live_dir(parent)?;
        self.drop_name(parent, &up, name)?;
        self.unname(parent, name, number)
    }

    /// After the name `name` of `number` went from `parent`, or became that of another.
    fn unname(&mut self, parent: u64, name: &[u8], number: u64) -> Result<Vec<Ino>, Error> {
        self.forget(number, parent, name);
        let mut inode = self.inode(number)?;
        let mut up = self.inode(parent)?;
        let is_dir = inode.kind()? == FileKind::Directory;
        if is_dir {
            inode.links = 0;
            self.count_subdir(&mut up, false);
        } else {
            inode.links = inode.links.saturating_sub(1);
        }
        self.touch(&mut up);
        inode.ctime = self.now;
        self.put_inode(parent, &up)?;
        self.put_inode(number, &inode)?;
        if inode.links > 0 {
            return Ok(Vec::new());
        }
        if self.held.contains_key(&number) {
            self.orphans.insert(number, false);
            if is_dir {
                // Its `..` is still asked for.
                *self.held.entry(parent).or_default() += 1;
            }
            return Ok(Vec::new());
        }
        self.free(number)?;
        Ok(vec![Self::stored_as(number)])
    }

    /// Frees an inode with no name and no holder, and its blocks.
    fn free(&mut self, number: u64) -> Result<(), Error> {
        let mut inode = self.inode(number)?;
        let is_dir = inode.kind()? == FileKind::Directory;
        if inode.has_blocks(self.disk.block) {
            self.cut_runs(number, &mut inode, 0, u64::MAX)?;
        }
        self.drop_attribute_block(&mut inode)?;
        self.orphans.remove(&number);
        self.maps.get_mut().remove(&number);
        self.dirs.get_mut().remove(&number);
        self.names.get_mut().remove(&number);
        inode.size = 0;
        inode.links = 0;
        inode.deleted = self.seconds().max(1);
        self.put_inode(number, &inode)?;
        self.give_inode(number, is_dir)
    }

    pub(super) fn let_go(&mut self, number: u64) -> Result<Vec<Ino>, Error> {
        let mut freed = Vec::new();
        let mut next = Some(number);
        while let Some(number) = next.take() {
            let count = self.held.get_mut(&number).ok_or(Error::Invalid)?;
            *count -= 1;
            if *count > 0 {
                break;
            }
            self.held.remove(&number);
            if !self.orphans.contains_key(&number) {
                break;
            }
            // A removed directory holds the one it was in.
            if self
                .inode(number)
                .is_ok_and(|inode| inode.mode & 0xf000 == 0x4000)
                && let Ok(names) = self.names_of(number)
            {
                next = self.held.contains_key(&names.up).then_some(names.up);
            }
            // Blocks that are not as they should be stay taken, for `e2fsck` to find.
            let _ = self.free(number);
            self.orphans.remove(&number);
            freed.push(Self::stored_as(number));
        }
        Ok(freed)
    }

    /// Whether `number` is `above` or below it.
    fn is_within(&self, mut number: u64, above: u64) -> Result<bool, Error> {
        for _ in 0..=self.disk.inodes {
            if number == above {
                return Ok(true);
            }
            if number == EXT_ROOT {
                return Ok(false);
            }
            number = self.names_of(number)?.up;
        }
        Err(corrupt("directories in each other"))
    }

    /// Notes that an inode is in another directory now.
    fn moved(&mut self, number: u64, from: (u64, &[u8]), to: (u64, &[u8])) -> Result<(), Error> {
        self.forget(number, from.0, from.1);
        self.remember(number, to.0, to.1);
        let mut inode = self.inode(number)?;
        inode.ctime = self.now;
        if inode.kind()? == FileKind::Directory && from.0 != to.0 {
            self.turn_up(number, &mut inode, to.0)?;
            self.change_dir(from.0, |image, dir| image.count_subdir(dir, false))?;
            self.change_dir(to.0, |image, dir| image.count_subdir(dir, true))?;
        }
        self.put_inode(number, &inode)
    }

    fn change_dir(
        &mut self,
        number: u64,
        change: impl FnOnce(&Self, &mut Inode),
    ) -> Result<(), Error> {
        let mut dir = self.inode(number)?;
        change(self, &mut dir);
        self.touch(&mut dir);
        self.put_inode(number, &dir)
    }

    pub(super) fn exchange(
        &mut self,
        (from, from_name): (u64, &[u8]),
        (to, to_name): (u64, &[u8]),
    ) -> Result<(), Error> {
        check_name(from_name)?;
        check_name(to_name)?;
        self.live_dir(to)?;
        let (src, dst) = (self.named(from, from_name)?, self.named(to, to_name)?);
        let (src_kind, dst_kind) = (self.inode(src)?.kind()?, self.inode(dst)?.kind()?);
        if (src_kind == FileKind::Directory && self.is_within(to, src)?)
            || (dst_kind == FileKind::Directory && self.is_within(from, dst)?)
        {
            return Err(Error::Invalid);
        }
        if src == dst {
            return Ok(());
        }
        let dir = self.live_dir(from)?;
        self.turn_name(from, &dir, from_name, (dst, dst_kind))?;
        let dir = self.live_dir(to)?;
        self.turn_name(to, &dir, to_name, (src, src_kind))?;
        self.moved(src, (from, from_name), (to, to_name))?;
        self.moved(dst, (to, to_name), (from, from_name))?;
        self.change_dir(from, |_, _| {})?;
        self.change_dir(to, |_, _| {})
    }

    pub(super) fn move_entry(
        &mut self,
        (from, from_name): (u64, &[u8]),
        (to, to_name): (u64, &[u8]),
        replace: bool,
    ) -> Result<Vec<Ino>, Error> {
        check_name(from_name)?;
        check_name(to_name)?;
        let mut dir = self.live_dir(to)?;
        let src = self.named(from, from_name)?;
        let kind = self.inode(src)?.kind()?;
        let src_dir = kind == FileKind::Directory;
        if src_dir && self.is_within(to, src)? {
            return Err(Error::Invalid);
        }
        let dst = self.named(to, to_name).ok();
        let mut freed = Vec::new();
        if let Some(dst) = dst {
            if !replace {
                return Err(Error::Exists);
            }
            if dst == src {
                return Ok(Vec::new());
            }
            let dst_dir = self.inode(dst)?.kind()? == FileKind::Directory;
            match (src_dir, dst_dir) {
                (true, false) => return Err(Error::NotDir),
                (false, true) => return Err(Error::IsDir),
                _ => {}
            }
            self.to_remove(to, to_name, dst_dir)?;
            self.turn_name(to, &dir, to_name, (src, kind))?;
            freed = self.unname(to, to_name, dst)?;
        } else {
            if src_dir && from != to {
                self.may_have_subdir(&dir)?;
            }
            let named = self.add_name(to, &mut dir, to_name, (src, kind));
            self.put_inode(to, &dir)?;
            named?;
        }
        let dir = self.live_dir(from)?;
        self.drop_name(from, &dir, from_name)?;
        self.moved(src, (from, from_name), (to, to_name))?;
        self.change_dir(from, |_, _| {})?;
        self.change_dir(to, |_, _| {})?;
        Ok(freed)
    }

    pub(super) fn set(&mut self, number: u64, set: SetAttr) -> Result<(), Error> {
        let mut inode = self.inode(number)?;
        if let Some(perm) = set.perm {
            let perm = u16::try_from(perm & 0o7777).expect("twelve bits");
            inode.mode = (inode.mode & 0xf000) | perm;
        }
        inode.uid = set.uid.unwrap_or(inode.uid);
        inode.gid = set.gid.unwrap_or(inode.gid);
        inode.atime = set.atime.unwrap_or(inode.atime);
        inode.mtime = set.mtime.unwrap_or(inode.mtime);
        inode.ctime = self.now;
        self.put_inode(number, &inode)
    }

    /// Gives an inode the flags `chattr` names.
    pub(super) fn mark(&mut self, number: u64, flags: u32) -> Result<(), Error> {
        let mut inode = self.inode(number)?;
        let named = flags & FLAGS_NAMED;
        if flags & !FLAGS_SHOWN != 0
            || named & !flags_of(inode.kind()?) != 0
            || (named ^ inode.flags) & FLAGS_FIXED != 0
        {
            return Err(Error::Unsupported);
        }
        inode.flags = inode.flags & !FLAGS_NAMED | named;
        inode.ctime = self.now;
        self.put_inode(number, &inode)
    }

    /// Makes the bytes from `from` to `end` of a file zeros, where they are in blocks it has.
    fn zero(&mut self, runs: &Runs, from: u64, end: u64) -> Result<(), Error> {
        let block = self.disk.block;
        let mut at = from;
        while at < end {
            let (found, blocks) = runs.find(at / block);
            let next = (at / block).saturating_add(blocks).saturating_mul(block);
            let next = next.min(end);
            if let Some(found) = found {
                self.bytes_mut(found * block + at % block, next - at)?
                    .fill(0);
            }
            at = next;
        }
        Ok(())
    }

    /// The file has a size past what the oldest format has room for.
    fn note_size(&mut self, size: u64) {
        if size >= 1 << 31 && self.disk.ro_compat & RO_LARGE_FILE == 0 {
            self.disk.ro_compat |= RO_LARGE_FILE;
            self.put_sb(sb::RO_COMPAT, &self.disk.ro_compat.to_le_bytes());
            self.counted = true;
        }
    }

    fn check_end(&self, inode: &Inode, end: u64) -> Result<(), Error> {
        if end.div_ceil(self.disk.block) > self.most_blocks(inode) {
            return Err(Error::TooLarge);
        }
        Ok(())
    }

    /// Takes blocks for every hole from the block `from` to `end`.
    fn fill_holes(
        &mut self,
        number: u64,
        inode: &mut Inode,
        (from, end): (u64, u64),
        written: bool,
    ) -> Result<(), Error> {
        let mut runs = (*self.runs_to_change(number, inode)?).clone();
        let mut added: Vec<Run> = Vec::new();
        for (mut at, mut len) in runs.gaps(from, end) {
            while len > 0 {
                let goal = match added.last() {
                    Some(last) if last.at + last.len == at => last.block + last.len,
                    _ => self.goal_after(number, &runs, at),
                };
                match self.take_blocks(goal, len) {
                    Ok((block, taken)) => {
                        added.push(Run {
                            at,
                            block,
                            len: taken,
                            written,
                        });
                        at += taken;
                        len -= taken;
                    }
                    Err(err) => {
                        self.give_runs(&added)?;
                        return Err(err);
                    }
                }
            }
        }
        if written {
            let size = self.disk.block;
            for run in &added {
                self.bytes_mut(run.block * size, run.len * size)?.fill(0);
            }
        }
        if added.is_empty() {
            return Ok(());
        }
        self.add_runs(number, inode, &mut runs, added)
    }

    /// Makes the blocks from `from` to `end` that read as zeros hold those zeros.
    fn make_written(
        &mut self,
        number: u64,
        inode: &mut Inode,
        from: u64,
        end: u64,
    ) -> Result<(), Error> {
        let before = self.runs_to_change(number, inode)?;
        let first = before.list.partition_point(|run| run.at + run.len <= from);
        let some = before.list[first..]
            .iter()
            .take_while(|run| run.at < end)
            .any(|run| !run.written);
        if !some {
            return Ok(());
        }
        let mut runs = (*before).clone();
        let cut = runs.cut(from, end);
        let size = self.disk.block;
        for run in &cut {
            if !run.written {
                self.bytes_mut(run.block * size, run.len * size)?.fill(0);
            }
            runs.insert(Run {
                written: true,
                ..*run
            });
        }
        // Only extents say that a block was not written, so there is no block map to change.
        self.write_runs(number, inode, &mut runs, &[])?;
        self.keep_runs(number, &Rc::new(runs));
        Ok(())
    }

    pub(super) fn write_at(&mut self, number: u64, off: u64, data: &[u8]) -> Result<(), Error> {
        let mut inode = self.file_to_change(number)?;
        if data.is_empty() {
            return Ok(());
        }
        let end = off.checked_add(data.len() as u64).ok_or(Error::TooLarge)?;
        self.check_end(&inode, end)?;
        let size = self.disk.block;
        let (from, to) = (off / size, end.div_ceil(size));
        self.fill_holes(number, &mut inode, (from, to), true)?;
        // From here on the inode is written even when this fails: it has the blocks.
        let written = self.make_written(number, &mut inode, from, to);
        let copied = written.and_then(|()| self.copy_in(number, &inode, off, data));
        if copied.is_ok() {
            inode.size = inode.size.max(end);
            self.touch(&mut inode);
            self.note_size(inode.size);
        }
        self.put_inode(number, &inode)?;
        copied
    }

    fn copy_in(&mut self, number: u64, inode: &Inode, off: u64, data: &[u8]) -> Result<(), Error> {
        let runs = self.runs(number, inode)?;
        let size = self.disk.block;
        if off > inode.size {
            // What was after the end of the file in its last block was not of the file.
            self.zero(
                &runs,
                inode.size,
                off.min(inode.size.next_multiple_of(size)),
            )?;
        }
        let mut done = 0;
        while done < data.len() {
            let at = off + done as u64;
            let (found, blocks) = runs.find(at / size);
            let block = found.ok_or_else(|| corrupt("a block that was just taken"))?;
            let here = blocks.saturating_mul(size) - at % size;
            let left = data.len() - done;
            let take = usize::try_from(here).map_or(left, |here| here.min(left));
            self.bytes_mut(block * size + at % size, take as u64)?
                .copy_from_slice(&data[done..done + take]);
            done += take;
        }
        Ok(())
    }

    pub(super) fn resize(&mut self, number: u64, len: u64) -> Result<(), Error> {
        let mut inode = self.file_to_change(number)?;
        self.check_end(&inode, len)?;
        let size = self.disk.block;
        let cut = self.cut_runs(number, &mut inode, len.div_ceil(size), u64::MAX);
        if cut.is_ok() {
            let runs = self.runs_to_change(number, &inode)?;
            let edge = inode.size.min(len);
            self.zero(&runs, edge, edge.next_multiple_of(size))?;
            inode.size = len;
            self.touch(&mut inode);
            self.note_size(len);
        }
        self.put_inode(number, &inode)?;
        cut
    }

    pub(super) fn clear(&mut self, number: u64, off: u64, len: u64) -> Result<(), Error> {
        let mut inode = self.file_to_change(number)?;
        let size = self.disk.block;
        let end = off.saturating_add(len);
        // What is past the end of the file goes too, and the rest of its last block with it.
        let (first, last) = (off.div_ceil(size), end / size);
        let runs = self.runs_to_change(number, &inode)?;
        self.zero(&runs, off, end.min(off.next_multiple_of(size)))?;
        if last >= first {
            self.zero(&runs, (last * size).max(off), end)?;
        }
        let cut = self.cut_runs(number, &mut inode, first, last);
        if cut.is_ok() {
            self.touch(&mut inode);
        }
        self.put_inode(number, &inode)?;
        cut
    }

    /// Takes the blocks of a range, which then read as zeros until they are written.
    pub(super) fn take(&mut self, number: u64, off: u64, len: u64) -> Result<(), Error> {
        let mut inode = self.file_to_change(number)?;
        if inode.flags & FLAG_EXTENTS == 0 {
            return Err(Error::Unsupported);
        }
        let end = off.checked_add(len).ok_or(Error::TooLarge)?;
        self.check_end(&inode, end)?;
        let range = (off / self.disk.block, end.div_ceil(self.disk.block));
        self.fill_holes(number, &mut inode, range, false)?;
        self.put_inode(number, &inode)
    }

    pub(super) fn room_for(&self, number: u64, off: u64, len: usize) -> Result<usize, Error> {
        let inode = self.file(number)?;
        let size = self.disk.block;
        let end = off.checked_add(len as u64).ok_or(Error::TooLarge)?;
        let most = self.most_blocks(&inode).saturating_mul(size);
        if off >= most {
            return Err(Error::TooLarge);
        }
        let end = end.min(most);
        let runs = self.runs_to_change(number, &inode)?;
        let gaps = runs.gaps(off / size, end.div_ceil(size));
        let missing: u64 = gaps.iter().map(|(_, len)| len).sum();
        let needed = missing + self.nodes_needed(&inode, &runs, missing);
        let fits = |end: u64| usize::try_from(end - off).expect("no more than `len`");
        if missing == 0 || needed <= self.free_blocks {
            return Ok(fits(end));
        }
        // Up to the first block there would be none for.
        let over = needed - self.free_blocks;
        let mut left = missing.saturating_sub(over);
        for (at, len) in gaps {
            if left < len {
                return Ok(fits(((at + left) * size).clamp(off, end)));
            }
            left -= len;
        }
        Ok(fits(end))
    }

    /// Whether the image has a journal, which is left empty.
    #[must_use]
    pub fn has_journal(&self) -> bool {
        self.disk.compat & COMPAT_HAS_JOURNAL != 0
    }
}
