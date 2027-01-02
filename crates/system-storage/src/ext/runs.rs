//! Where the blocks of a file are: by an extent tree, or by the block map of ext2 and ext3.
//! Both are read into one list of runs, which is changed and written back.

use std::collections::BTreeSet;
use std::rc::Rc;

use super::{
    Error, ExtImage, FLAG_ELSEWHERE, FLAG_EXTENTS, Inode, KEPT, KEPT_RUNS, corrupt, crc32, u16_at,
    u32_at,
};

const EXTENT_MAGIC: u16 = 0xf30a;
/// The most blocks of one extent. One that says it has more is allocated and not written, has
/// that many fewer, and reads as zeros.
const WRITTEN_MOST: u64 = 32768;
const UNWRITTEN_MOST: u64 = WRITTEN_MOST - 1;
/// The deepest extent tree there can be.
const DEEPEST: u16 = 5;
/// The extents the inode itself has room for.
const IN_INODE: usize = 4;
/// The bytes of a header, and of an entry, of an extent tree.
const ENTRY: usize = 12;
/// The blocks that the inode names itself in a block map.
const DIRECT: u64 = 12;
/// The most runs the blocks of one file may be in. They are held in memory, where each takes
/// eight times what it does in a block map.
const MOST_RUNS: usize = 1 << 21;

/// Blocks of a file that follow each other on disk too.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Run {
    /// The first of them in the file.
    pub(super) at: u64,
    /// The same one on disk.
    pub(super) block: u64,
    pub(super) len: u64,
    /// Whether they hold what the file does; they read as zeros if not.
    pub(super) written: bool,
}

impl Run {
    fn end(&self) -> u64 {
        self.at + self.len
    }

    fn goes_on_as(&self, next: &Self) -> bool {
        self.end() == next.at && self.block + self.len == next.block && self.written == next.written
    }

    /// The part of it from the block `from` of the file up to `end`.
    fn part(&self, from: u64, end: u64) -> Self {
        Self {
            at: from,
            block: self.block + (from - self.at),
            len: end - from,
            written: self.written,
        }
    }
}

/// The blocks of a file, in order.
#[derive(Debug, Clone, Default)]
pub(super) struct Runs {
    pub(super) list: Vec<Run>,
    /// The blocks that say where the others are.
    pub(super) nodes: Vec<u64>,
}

impl Runs {
    /// The first run that ends after the block `at`.
    fn from(&self, at: u64) -> usize {
        self.list.partition_point(|run| run.end() <= at)
    }

    /// Where the block `at` of the file is on disk, and how many blocks from it on are there
    /// too; or that none of that many is anywhere.
    pub(super) fn find(&self, at: u64) -> (Option<u64>, u64) {
        match self.list.get(self.from(at)) {
            Some(run) if run.at <= at => {
                let skipped = at - run.at;
                let block = run.written.then_some(run.block + skipped);
                (block, run.len - skipped)
            }
            Some(run) => (None, run.at - at),
            None => (None, u64::MAX - at),
        }
    }

    /// The holes from `from` to `end`, as the first block and the number of each.
    pub(super) fn gaps(&self, from: u64, end: u64) -> Vec<(u64, u64)> {
        let mut gaps = Vec::new();
        let mut at = from;
        for run in &self.list[self.from(from)..] {
            if run.at >= end {
                break;
            }
            if run.at > at {
                gaps.push((at, run.at - at));
            }
            at = run.end();
        }
        if at < end {
            gaps.push((at, end - at));
        }
        gaps
    }

    /// Puts a run where there is a hole.
    pub(super) fn insert(&mut self, run: Run) {
        let index = self.from(run.at);
        let joins_last = index > 0 && self.list[index - 1].goes_on_as(&run);
        let joins_next = self
            .list
            .get(index)
            .is_some_and(|next| run.goes_on_as(next));
        match (joins_last, joins_next) {
            (true, true) => {
                let next = self.list.remove(index);
                self.list[index - 1].len += run.len + next.len;
            }
            (true, false) => self.list[index - 1].len += run.len,
            (false, true) => {
                let next = &mut self.list[index];
                (next.at, next.block) = (run.at, run.block);
                next.len += run.len;
            }
            (false, false) => self.list.insert(index, run),
        }
    }

    /// Takes out what there is from `from` to `end`, which is then a hole.
    pub(super) fn cut(&mut self, from: u64, end: u64) -> Vec<Run> {
        if from >= end {
            return Vec::new();
        }
        let first = self.from(from);
        let last = first + self.list[first..].partition_point(|run| run.at < end);
        let mut stays = Vec::new();
        let mut taken = Vec::new();
        for run in &self.list[first..last] {
            if run.at < from {
                stays.push(run.part(run.at, from));
            }
            taken.push(run.part(run.at.max(from), run.end().min(end)));
            if run.end() > end {
                stays.push(run.part(end, run.end()));
            }
        }
        self.list.splice(first..last, stays);
        taken
    }

    /// Adds what follows all there is, while the blocks of a file are read.
    fn push(&mut self, run: Run) -> Result<(), Error> {
        let full = self.list.len() >= MOST_RUNS;
        match self.list.last_mut() {
            Some(last) if last.end() > run.at => Err(corrupt("blocks of a file out of order")),
            Some(last) if last.goes_on_as(&run) => {
                last.len += run.len;
                Ok(())
            }
            _ if full => Err(corrupt("a file in more pieces than are read")),
            _ => {
                self.list.push(run);
                Ok(())
            }
        }
    }
}

/// An entry of an extent tree: an extent, or the node that has those from a block on.
fn extent_entry(run: &Run) -> [u8; ENTRY] {
    let mut entry = [0; ENTRY];
    let block = run.block.to_le_bytes();
    let more = if run.written { 0 } else { WRITTEN_MOST };
    entry[..4].copy_from_slice(&run.at.to_le_bytes()[..4]);
    entry[4..6].copy_from_slice(&(run.len + more).to_le_bytes()[..2]);
    entry[6..8].copy_from_slice(&block[4..6]);
    entry[8..].copy_from_slice(&block[..4]);
    entry
}

fn index_entry(at: u64, node: u64) -> [u8; ENTRY] {
    let mut entry = [0; ENTRY];
    let node = node.to_le_bytes();
    entry[..4].copy_from_slice(&at.to_le_bytes()[..4]);
    entry[4..8].copy_from_slice(&node[..4]);
    entry[8..10].copy_from_slice(&node[4..6]);
    entry
}

/// The extents that say where `runs` are, each with its first block: there is a most that one
/// can have.
fn extent_entries(runs: &Runs) -> Vec<(u64, [u8; ENTRY])> {
    let mut entries = Vec::new();
    for run in &runs.list {
        let most = if run.written {
            WRITTEN_MOST
        } else {
            UNWRITTEN_MOST
        };
        let mut at = run.at;
        while at < run.end() {
            let part = run.part(at, run.end().min(at + most));
            entries.push((at, extent_entry(&part)));
            at = part.end();
        }
    }
    entries
}

/// A node of an extent tree with `entries`, `size` bytes of it.
fn extent_node(entries: &[[u8; ENTRY]], most: usize, depth: u16, size: usize) -> Vec<u8> {
    let count = |count: usize| {
        u16::try_from(count)
            .expect("entries of a block")
            .to_le_bytes()
    };
    let mut node = vec![0; size];
    node[..2].copy_from_slice(&EXTENT_MAGIC.to_le_bytes());
    node[2..4].copy_from_slice(&count(entries.len()));
    node[4..6].copy_from_slice(&count(most));
    node[6..8].copy_from_slice(&depth.to_le_bytes());
    for (index, entry) in entries.iter().enumerate() {
        node[(index + 1) * ENTRY..(index + 2) * ENTRY].copy_from_slice(entry);
    }
    node
}

impl ExtImage {
    /// The blocks of the inode `number`, as they were last read or changed.
    pub(super) fn runs(&self, number: u64, inode: &Inode) -> Result<Rc<Runs>, Error> {
        if let Some(runs) = self.maps.borrow().get(&number) {
            return Ok(Rc::clone(runs));
        }
        let mut runs = Runs::default();
        let mut seen = BTreeSet::new();
        if !inode.has_blocks(self.disk.block) {
            return Ok(Rc::new(runs));
        }
        if inode.flags & FLAG_ELSEWHERE != 0 {
            return Err(corrupt("a file whose data is in its inode"));
        }
        if inode.flags & FLAG_EXTENTS != 0 {
            let seed = self.inode_seed(number, inode.generation);
            self.read_extents(&inode.block, None, seed, &mut seen, &mut runs)?;
        } else {
            for index in 0..DIRECT {
                let block = inode.word(usize::try_from(index).expect("under twelve"));
                self.push_mapped(index, block, &mut runs)?;
            }
            let per = self.disk.block / 4;
            let (mut at, mut span) = (DIRECT, 1);
            for level in 0..3_usize {
                let node = inode.word(12 + level);
                self.read_map(node, at, span, &mut seen, &mut runs)?;
                span *= per;
                at += span;
            }
        }
        runs.list.shrink_to_fit();
        let runs = Rc::new(runs);
        self.keep_runs(number, &runs);
        Ok(runs)
    }

    /// Remembers the blocks of a file that is read or was changed.
    pub(super) fn keep_runs(&self, number: u64, runs: &Rc<Runs>) {
        let mut maps = self.maps.borrow_mut();
        let size = |runs: &Rc<Runs>| runs.list.len() + runs.nodes.len();
        let others = maps.iter().filter(|(held, _)| **held != number);
        let held: usize = others.map(|(_, runs)| size(runs)).sum();
        if held + size(runs) > KEPT_RUNS || (maps.len() >= KEPT && !maps.contains_key(&number)) {
            maps.clear();
        }
        maps.insert(number, Rc::clone(runs));
    }

    /// Whether a file may have blocks there.
    pub(super) fn check_range(&self, block: u64, len: u64) -> Result<(), Error> {
        let inside = block > self.disk.first_data
            && block
                .checked_add(len)
                .is_some_and(|end| end <= self.disk.blocks)
            && !self.is_own(block, len);
        inside
            .then_some(())
            .ok_or_else(|| corrupt("a block of a file where there is none for files"))
    }

    /// Notes a block that says where others are. One that is met twice would be read for ever,
    /// or as often as the tree is wide to the power of how deep it is.
    fn note_node(&self, node: u64, seen: &mut BTreeSet<u64>, runs: &mut Runs) -> Result<(), Error> {
        self.check_range(node, 1)?;
        if !seen.insert(node) {
            return Err(corrupt("a block that maps a file in two places"));
        }
        runs.nodes.push(node);
        Ok(())
    }

    fn read_extents(
        &self,
        node: &[u8],
        depth: Option<u16>,
        seed: u32,
        seen: &mut BTreeSet<u64>,
        runs: &mut Runs,
    ) -> Result<(), Error> {
        let here = u16_at(node, 6);
        if u16_at(node, 0) != EXTENT_MAGIC
            || here > DEEPEST
            || depth.is_some_and(|depth| depth != here)
        {
            return Err(corrupt("an extent tree"));
        }
        let (entries, most) = (usize::from(u16_at(node, 2)), usize::from(u16_at(node, 4)));
        if entries > most || (most + 1) * ENTRY > node.len() {
            return Err(corrupt("an extent node"));
        }
        // The checksum follows the room for entries; the root is in the inode, which has one.
        let end = (most + 1) * ENTRY;
        if depth.is_some()
            && self.disk.sums_metadata()
            && (end + 4 > node.len() || crc32(seed, &node[..end]) != u32_at(node, end))
        {
            return Err(corrupt("the checksum of an extent node"));
        }
        for entry in node[ENTRY..(entries + 1) * ENTRY].chunks_exact(ENTRY) {
            let at = u64::from(u32_at(entry, 0));
            if here > 0 {
                let below = u64::from(u32_at(entry, 4)) | (u64::from(u16_at(entry, 8)) << 32);
                self.note_node(below, seen, runs)?;
                self.read_extents(self.block_bytes(below)?, Some(here - 1), seed, seen, runs)?;
                continue;
            }
            let length = u64::from(u16_at(entry, 4));
            let written = length <= WRITTEN_MOST;
            let run = Run {
                at,
                block: (u64::from(u16_at(entry, 6)) << 32) | u64::from(u32_at(entry, 8)),
                len: if written {
                    length
                } else {
                    length - WRITTEN_MOST
                },
                written,
            };
            // No block of a file has a number of more than 32 bits.
            if run.len == 0 || run.end() > 1 << 32 {
                return Err(corrupt("an extent of no blocks or too many"));
            }
            self.check_range(run.block, run.len)?;
            runs.push(run)?;
        }
        Ok(())
    }

    fn push_mapped(&self, at: u64, block: u32, runs: &mut Runs) -> Result<(), Error> {
        if block == 0 {
            return Ok(());
        }
        let run = Run {
            at,
            block: u64::from(block),
            len: 1,
            written: true,
        };
        self.check_range(run.block, 1)?;
        runs.push(run)
    }

    /// Reads the blocks a block of a block map names, each of which has `span` blocks below it.
    fn read_map(
        &self,
        node: u32,
        at: u64,
        span: u64,
        seen: &mut BTreeSet<u64>,
        runs: &mut Runs,
    ) -> Result<(), Error> {
        if node == 0 {
            return Ok(());
        }
        self.note_node(u64::from(node), seen, runs)?;
        let names = self.block_bytes(u64::from(node))?;
        for (index, name) in (0_u64..).zip(names.chunks_exact(4)) {
            let (at, below) = (at + index * span, u32_at(name, 0));
            if span == 1 {
                self.push_mapped(at, below, runs)?;
            } else {
                self.read_map(below, at, span / (self.disk.block / 4), seen, runs)?;
            }
        }
        Ok(())
    }

    /// The most blocks a file can have: there is no number for one after them.
    pub(super) fn most_blocks(&self, inode: &Inode) -> u64 {
        let named = u64::from(u32::MAX);
        if inode.flags & FLAG_EXTENTS != 0 {
            return named;
        }
        let per = self.disk.block / 4;
        (DIRECT + per + per * per + per * per * per).min(named)
    }

    fn extents_per_node(&self) -> usize {
        (self.disk.block_len() - ENTRY) / ENTRY
    }

    /// How many blocks an extent tree of `extents` takes besides the inode.
    fn nodes_for(&self, extents: usize) -> usize {
        let per = self.extents_per_node();
        let (mut level, mut nodes) = (extents, 0);
        while level > IN_INODE {
            level = level.div_ceil(per);
            nodes += level;
        }
        nodes
    }

    /// How many blocks a file may need besides `more` new ones of data.
    pub(super) fn nodes_needed(&self, inode: &Inode, runs: &Runs, more: u64) -> u64 {
        if inode.flags & FLAG_EXTENTS != 0 {
            let most = usize::try_from(more.min(2)).expect("two");
            return self
                .nodes_for(runs.list.len() + most)
                .saturating_sub(runs.nodes.len()) as u64;
        }
        let per = self.disk.block / 4;
        let last = runs.list.last().map_or(0, Run::end);
        // The first blocks are named by the inode, and the next by one block more.
        if last + more <= DIRECT {
            0
        } else {
            more.div_ceil(per) + 2
        }
    }

    /// Whether the blocks to say where `runs` are would be there once `given` more are free.
    pub(super) fn can_say(&self, inode: &Inode, runs: &Runs, given: u64) -> bool {
        if inode.flags & FLAG_EXTENTS == 0 {
            // A hole in a block map takes nothing.
            return true;
        }
        let more = self
            .nodes_for(extent_entries(runs).len())
            .saturating_sub(runs.nodes.len());
        more as u64 <= self.free_blocks + given
    }

    /// Changes `i_blocks` by a number of blocks.
    pub(super) fn count_sectors(&self, inode: &mut Inode, blocks: i64) {
        let sectors = self.disk.block.cast_signed() / 512 * blocks;
        let all = (i64::from(inode.sectors) + sectors).max(0);
        inode.sectors = u32::try_from(all).unwrap_or(u32::MAX);
    }

    /// Writes the extent tree of `runs`, taking and giving back blocks for it. Nothing is
    /// changed when there are too few.
    fn write_extents(
        &mut self,
        number: u64,
        inode: &mut Inode,
        runs: &mut Runs,
    ) -> Result<(), Error> {
        let mut entries = extent_entries(runs);
        let (needed, had) = (self.nodes_for(entries.len()), runs.nodes.len());
        let goal = runs
            .list
            .first()
            .map_or(self.disk.first_data, |run| run.block);
        while runs.nodes.len() < needed {
            match self.take_blocks(goal, 1) {
                Ok((node, _)) => runs.nodes.push(node),
                Err(err) => {
                    for node in runs.nodes.split_off(had) {
                        self.give_blocks(node, 1)?;
                    }
                    return Err(err);
                }
            }
        }
        for node in runs.nodes.split_off(needed) {
            self.give_blocks(node, 1)?;
        }
        self.count_sectors(inode, needed as i64 - had as i64);
        let seed = self.inode_seed(number, inode.generation);
        let (per, size) = (self.extents_per_node(), self.disk.block_len());
        let mut free = runs.nodes.iter().copied();
        let mut depth = 0;
        while entries.len() > IN_INODE {
            let mut above = Vec::new();
            for part in entries.chunks(per) {
                let node = free.next().expect("as many as were counted");
                let raw: Vec<_> = part.iter().map(|(_, entry)| *entry).collect();
                let mut bytes = extent_node(&raw, per, depth, size);
                let end = (per + 1) * ENTRY;
                if self.disk.sums_metadata() {
                    let sum = crc32(seed, &bytes[..end]);
                    bytes[end..end + 4].copy_from_slice(&sum.to_le_bytes());
                }
                self.put(node * self.disk.block, &bytes)?;
                above.push((part[0].0, index_entry(part[0].0, node)));
            }
            entries = above;
            depth += 1;
        }
        let raw: Vec<_> = entries.iter().map(|(_, entry)| *entry).collect();
        inode
            .block
            .copy_from_slice(&extent_node(&raw, IN_INODE, depth, 60));
        Ok(())
    }

    /// Says in the block map that the block `at` of the file is `block`, or is a hole, and
    /// takes or gives back the blocks of the map that needs.
    fn set_mapped(
        &mut self,
        inode: &mut Inode,
        runs: &mut Runs,
        at: u64,
        block: u32,
    ) -> Result<(), Error> {
        if at < DIRECT {
            inode.set_word(usize::try_from(at).expect("under twelve"), block);
            return Ok(());
        }
        let per = self.disk.block / 4;
        let (mut rest, mut span, mut level) = (at - DIRECT, per, 0);
        while rest >= span {
            rest -= span;
            span *= per;
            level += 1;
        }
        let top = inode.word(12 + level);
        let now = self.map_below(top, rest, span / per, block, runs)?;
        inode.set_word(12 + level, now);
        Ok(())
    }

    /// The same below one block of the map, each of whose names has `span` blocks below it.
    /// Returns the block, which may be new, or 0 when it has nothing any more.
    fn map_below(
        &mut self,
        node: u32,
        rest: u64,
        span: u64,
        block: u32,
        runs: &mut Runs,
    ) -> Result<u32, Error> {
        let fresh = node == 0;
        let node = if fresh {
            if block == 0 {
                return Ok(0);
            }
            let goal = u64::from(block);
            let (node, _) = self.take_blocks(goal, 1)?;
            self.block_mut(node)?.fill(0);
            runs.nodes.push(node);
            u32::try_from(node).map_err(|_| Error::TooLarge)?
        } else {
            // It was looked at when the file was read, and another file may have it too.
            self.check_range(u64::from(node), 1)?;
            node
        };
        let place = u64::from(node) * self.disk.block + rest / span * 4;
        let now = if span == 1 {
            Ok(block)
        } else {
            let below = u32_at(self.bytes(place, 4)?, 0);
            let per = self.disk.block / 4;
            self.map_below(below, rest % span, span / per, block, runs)
        };
        // A block of the map that was made for one that could not be goes again.
        let (now, failed) = match now {
            Ok(now) => (now, None),
            Err(err) => (0, Some(err)),
        };
        if failed.is_none() || fresh {
            self.put(place, &now.to_le_bytes())?;
        }
        let empty = now == 0
            && self
                .block_bytes(u64::from(node))?
                .iter()
                .all(|byte| *byte == 0);
        if empty {
            self.give_blocks(u64::from(node), 1)?;
            runs.nodes.retain(|held| *held != u64::from(node));
        }
        match failed {
            Some(err) => Err(err),
            None => Ok(if empty { 0 } else { node }),
        }
    }

    /// Says where the blocks of a file are now. `changed` is what was added to `runs` or cut
    /// from it, with whether it is there now. On an error the blocks are named as they were.
    pub(super) fn write_runs(
        &mut self,
        number: u64,
        inode: &mut Inode,
        runs: &mut Runs,
        changed: &[(Run, bool)],
    ) -> Result<(), Error> {
        if inode.flags & FLAG_EXTENTS != 0 {
            return self.write_extents(number, inode, runs);
        }
        let had = runs.nodes.len();
        let mut done = Vec::new();
        let blocks = changed
            .iter()
            .flat_map(|(run, there)| (0..run.len).map(move |more| (run, more, *there)));
        for (run, more, there) in blocks {
            let block = if there { run.block + more } else { 0 };
            let block = u32::try_from(block).map_err(|_| Error::TooLarge)?;
            if let Err(err) = self.set_mapped(inode, runs, run.at + more, block) {
                for at in done {
                    self.set_mapped(inode, runs, at, 0)?;
                }
                return Err(err);
            }
            if there {
                done.push(run.at + more);
            }
        }
        self.count_sectors(inode, runs.nodes.len() as i64 - had as i64);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{Run, Runs};

    fn run(at: u64, block: u64, len: u64, written: bool) -> Run {
        Run {
            at,
            block,
            len,
            written,
        }
    }

    fn index(at: u64) -> usize {
        usize::try_from(at).expect("under 64")
    }

    #[test]
    fn runs_join_split_and_leave_holes_as_a_map_of_single_blocks_does() {
        let mut runs = Runs::default();
        let mut model = [None; 64];
        let mut seed = 5_u64;
        for turn in 0..4000_u64 {
            seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
            let (from, len) = ((seed >> 33) % 64, (seed >> 41) % 9 + 1);
            let end = (from + len).min(64);
            if turn.is_multiple_of(3) {
                let cut = runs.cut(from, end);
                let mut expected = Vec::new();
                for at in from..end {
                    expected.extend(model[index(at)].take().map(|found| (at, found)));
                }
                let single = cut.iter().flat_map(|run| {
                    (0..run.len).map(|more| (run.at + more, (run.block + more, run.written)))
                });
                assert!(single.eq(expected));
            } else {
                let written = turn.is_multiple_of(2);
                for (at, len) in runs.gaps(from, end) {
                    // Near in the file is near on disk, so that runs do join.
                    let block = 100 + at;
                    runs.insert(run(at, block, len, written));
                    for more in 0..len {
                        let slot = &mut model[index(at + more)];
                        assert!(slot.is_none());
                        *slot = Some((block + more, written));
                    }
                }
            }
            for at in 0..64 {
                let (found, left) = runs.find(at);
                let expected = model[index(at)];
                assert_eq!(found, expected.filter(|(_, w)| *w).map(|(block, _)| block));
                assert!(left > 0);
            }
            assert!(
                runs.list
                    .windows(2)
                    .all(|pair| pair[0].end() <= pair[1].at && !pair[0].goes_on_as(&pair[1]))
            );
        }
    }
}
