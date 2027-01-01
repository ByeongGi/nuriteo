use crate::fs::{BLOCK, Seek};
use crate::record::Extent;
use crate::tree::Content;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct FileData {
    pub(crate) size: u64,
    pub(crate) extents: Vec<Extent>,
}

impl Content for FileData {
    fn size(&self) -> u64 {
        self.size
    }

    fn stored(&self) -> u64 {
        let (mut blocks, mut counted) = (0, 0);
        for extent in &self.extents {
            let first = (extent.file_off / BLOCK).max(counted);
            counted = extent.file_end().div_ceil(BLOCK);
            blocks += counted - first;
        }
        blocks * BLOCK
    }
}

fn contiguous(a: &Extent, b: &Extent) -> bool {
    a.file_end() == b.file_off && a.pack == b.pack && a.pack_end() == b.pack_off
}

impl FileData {
    pub(crate) fn overwrite(&mut self, placed: &[Extent]) -> Vec<Extent> {
        let (Some(first), Some(last)) = (placed.first(), placed.last()) else {
            return Vec::new();
        };
        let (off, end) = (first.file_off, last.file_end());
        let dropped = self.replace(off, end, placed);
        self.size = self.size.max(end);
        dropped
    }

    /// Nothing is stored from `off` to `end` any more.
    pub(crate) fn remove(&mut self, off: u64, end: u64) -> Vec<Extent> {
        if off >= end {
            return Vec::new();
        }
        self.replace(off, end, &[])
    }

    /// Puts `placed`, which are from `off` to `end` or are none, in the place of what is there.
    fn replace(&mut self, off: u64, end: u64, placed: &[Extent]) -> Vec<Extent> {
        let i = self.extents.partition_point(|e| e.file_end() <= off);
        let j = self.extents.partition_point(|e| e.file_off < end);
        let mut dropped = Vec::new();
        let mut middle = Vec::with_capacity(placed.len() + 2);
        for e in &self.extents[i..j] {
            if e.file_off < off {
                middle.push(Extent {
                    len: off - e.file_off,
                    ..*e
                });
            }
            let cut_start = e.file_off.max(off);
            let cut_end = e.file_end().min(end);
            dropped.push(Extent {
                file_off: cut_start,
                pack: e.pack,
                pack_off: e.pack_off + (cut_start - e.file_off),
                len: cut_end - cut_start,
            });
        }
        let left = middle.len();
        middle.extend_from_slice(placed);
        if let Some(e) = self.extents[i..j].last().filter(|e| e.file_end() > end) {
            middle.push(Extent {
                file_off: end,
                pack: e.pack,
                pack_off: e.pack_off + (end - e.file_off),
                len: e.file_end() - end,
            });
        }
        self.extents.splice(i..j, middle);
        let seam = i + left;
        if seam > 0
            && !placed.is_empty()
            && contiguous(&self.extents[seam - 1], &self.extents[seam])
        {
            self.extents[seam - 1].len += self.extents[seam].len;
            self.extents.remove(seam);
        }
        dropped
    }

    /// Whether the block `at` is in has any byte stored.
    pub(crate) fn has_block(&self, at: u64) -> bool {
        let first = at / BLOCK * BLOCK;
        self.pieces(first, first + BLOCK).next().is_some()
    }

    /// Where the blocks that are stored, or those that are not, start at or after `off`.
    pub(crate) fn seek(&self, off: u64, what: Seek) -> Option<u64> {
        if off >= self.size {
            return None;
        }
        let from = self
            .extents
            .partition_point(|e| e.file_end().next_multiple_of(BLOCK) <= off);
        let mut rest = self.extents[from..].iter();
        if what == Seek::Data {
            return rest.next().map(|e| (e.file_off / BLOCK * BLOCK).max(off));
        }
        let mut hole = off;
        for extent in rest {
            if extent.file_off / BLOCK * BLOCK > hole {
                break;
            }
            hole = extent.file_end().next_multiple_of(BLOCK);
        }
        Some(hole.min(self.size))
    }

    pub(crate) fn truncate(&mut self, len: u64) -> Vec<Extent> {
        let mut dropped = Vec::new();
        let keep = self.extents.partition_point(|e| e.file_end() <= len);
        if let Some(e) = self.extents.get_mut(keep).filter(|e| e.file_off < len) {
            let cut = len - e.file_off;
            dropped.push(Extent {
                file_off: len,
                pack: e.pack,
                pack_off: e.pack_off + cut,
                len: e.len - cut,
            });
            e.len = cut;
            dropped.extend(self.extents.drain(keep + 1..));
        } else {
            dropped.extend(self.extents.drain(keep..));
        }
        self.size = len;
        dropped
    }

    pub(crate) fn pieces(&self, off: u64, end: u64) -> impl Iterator<Item = Extent> + '_ {
        let i = self.extents.partition_point(|e| e.file_end() <= off);
        self.extents[i..]
            .iter()
            .take_while(move |e| e.file_off < end)
            .map(move |e| {
                let start = e.file_off.max(off);
                Extent {
                    file_off: start,
                    pack: e.pack,
                    pack_off: e.pack_off + (start - e.file_off),
                    len: e.file_end().min(end) - start,
                }
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ext(file_off: u64, pack: u32, pack_off: u64, len: u64) -> Extent {
        Extent {
            file_off,
            pack,
            pack_off,
            len,
        }
    }

    #[test]
    fn sequential_writes_grow_one_extent() {
        let mut f = FileData::default();
        f.overwrite(&[ext(0, 1, 16, 10)]);
        f.overwrite(&[ext(10, 1, 26, 5)]);
        assert_eq!(f.extents, vec![ext(0, 1, 16, 15)]);
        assert_eq!(f.size, 15);
    }

    #[test]
    fn overwrite_in_the_middle_splits_and_reports_what_it_displaced() {
        let mut f = FileData::default();
        f.overwrite(&[ext(0, 1, 100, 10)]);
        let dropped = f.overwrite(&[ext(3, 2, 16, 4)]);
        assert_eq!(dropped, vec![ext(3, 1, 103, 4)]);
        assert_eq!(
            f.extents,
            vec![ext(0, 1, 100, 3), ext(3, 2, 16, 4), ext(7, 1, 107, 3)]
        );
        let dropped = f.overwrite(&[ext(2, 3, 16, 6)]);
        assert_eq!(
            dropped,
            vec![ext(2, 1, 102, 1), ext(3, 2, 16, 4), ext(7, 1, 107, 1)]
        );
        assert_eq!(
            f.extents,
            vec![ext(0, 1, 100, 2), ext(2, 3, 16, 6), ext(8, 1, 108, 2)]
        );
    }

    #[test]
    fn blocks_are_stored_when_any_byte_of_them_is() {
        let mut f = FileData::default();
        f.overwrite(&[ext(10, 1, 16, 5)]);
        f.overwrite(&[ext(100, 1, 21, 4000)]);
        f.overwrite(&[ext(5 * BLOCK, 1, 5000, 2 * BLOCK)]);
        assert_eq!(f.stored(), 4 * BLOCK);
        assert_eq!(f.seek(0, Seek::Data), Some(0));
        assert_eq!(f.seek(20, Seek::Data), Some(20));
        assert_eq!(f.seek(20, Seek::Hole), Some(2 * BLOCK));
        assert_eq!(f.seek(2 * BLOCK, Seek::Hole), Some(2 * BLOCK));
        assert_eq!(f.seek(2 * BLOCK, Seek::Data), Some(5 * BLOCK));
        assert_eq!(f.seek(5 * BLOCK, Seek::Hole), Some(7 * BLOCK));
        assert_eq!(f.seek(7 * BLOCK, Seek::Hole), None);
        let dropped = f.remove(5 * BLOCK, 6 * BLOCK);
        assert_eq!(dropped, vec![ext(5 * BLOCK, 1, 5000, BLOCK)]);
        assert_eq!((f.size, f.stored()), (7 * BLOCK, 3 * BLOCK));
        f.truncate(9 * BLOCK);
        assert_eq!(f.seek(8 * BLOCK, Seek::Data), None);
        assert_eq!(f.seek(6 * BLOCK, Seek::Hole), Some(7 * BLOCK));
    }

    #[test]
    fn writes_past_the_end_leave_a_hole_and_truncate_cuts() {
        let mut f = FileData::default();
        f.overwrite(&[ext(100, 1, 16, 10)]);
        assert_eq!(f.size, 110);
        assert_eq!(
            f.pieces(0, 105).collect::<Vec<_>>(),
            vec![ext(100, 1, 16, 5)]
        );
        assert_eq!(f.truncate(104), vec![ext(104, 1, 20, 6)]);
        assert_eq!(f.extents, vec![ext(100, 1, 16, 4)]);
        assert_eq!(f.truncate(50), vec![ext(100, 1, 16, 4)]);
        assert!(f.extents.is_empty());
        assert!(f.truncate(4096).is_empty());
        assert_eq!(f.size, 4096);
    }
}
