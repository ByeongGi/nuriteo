//! A stored file's bytes as a sorted list of pack extents; gaps are holes that read as zeros.

use crate::record::Extent;
use crate::tree::Content;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct FileData {
    pub(crate) size: u64,
    /// Sorted by `file_off`, non-overlapping, all below `size`.
    pub(crate) extents: Vec<Extent>,
}

impl Content for FileData {
    fn size(&self) -> u64 {
        self.size
    }
}

fn contiguous(a: &Extent, b: &Extent) -> bool {
    a.file_end() == b.file_off && a.pack == b.pack && a.pack_end() == b.pack_off
}

impl FileData {
    /// Replaces the file range `placed` covers with `placed`, a contiguous run of new extents in
    /// file order; returns the extents (or parts) it displaced.
    pub(crate) fn overwrite(&mut self, placed: &[Extent]) -> Vec<Extent> {
        let (Some(first), Some(last)) = (placed.first(), placed.last()) else {
            return Vec::new();
        };
        let (off, end) = (first.file_off, last.file_end());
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
        // A sequential write lands right after the file's previous bytes in the same pack.
        let seam = i + left;
        if seam > 0 && contiguous(&self.extents[seam - 1], &self.extents[seam]) {
            self.extents[seam - 1].len += self.extents[seam].len;
            self.extents.remove(seam);
        }
        self.size = self.size.max(end);
        dropped
    }

    /// Sets the size, returning the extents (or parts) cut off.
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

    /// The extents overlapping `[off, end)`, clipped to it.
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
