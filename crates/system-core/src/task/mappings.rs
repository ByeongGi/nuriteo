//! Which files the program of a process has mapped, and where.
//!
//! The memory is its runner's, which reads the files into it and writes back what the program
//! changed (`nuriteo_map_read`, `nuriteo_map_write`). The kernel is told of each mapping so
//! that it can do what follows from one: the file stays open as long as it is mapped, one that
//! is mapped to be written is not sealed against writing, and the runner learns when the file
//! was made shorter.

use std::collections::BTreeMap;
use std::rc::Rc;

use crate::file::OpenFile;

/// The addresses of a page, on which mappings start and end.
const PAGE: u64 = 4096;

/// What the program may do through a mapping to the file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Sharing {
    /// `MAP_PRIVATE`: nothing.
    Private,
    /// `MAP_SHARED`, and it can never write to it.
    ReadOnly,
    /// `MAP_SHARED` of a file that is open for writing: it writes, or may be let to.
    Writable,
}

#[derive(Debug, Clone)]
struct Mapping {
    end: u64,
    /// Where in the file it starts.
    offset: u64,
    file: Rc<OpenFile>,
    sharing: Sharing,
    /// The least size the file was cut to since the runner was told.
    cut: Option<u64>,
    /// Where the file was written since the runner was told, from and to an offset in it.
    stale: Option<(u64, u64)>,
}

impl Mapping {
    /// The part of it, mapped at `at`, that has the bytes from `start` to `end` of the file.
    fn part(&self, at: u64, (start, end): (u64, u64)) -> Option<(u64, u64)> {
        let last = self.offset + (self.end - at);
        let (from, to) = (start.max(self.offset), end.min(last));
        (from < to).then(|| (at + (from - self.offset), at + (to - self.offset)))
    }
}

/// The mappings of a process, by where they start.
#[derive(Debug, Clone, Default)]
pub(crate) struct Mappings {
    by_start: BTreeMap<u64, Mapping>,
    /// Whether any of them may have been cut.
    cut: bool,
    /// Whether any of them shows what is written to its file, and whether there may be news of that.
    shared: bool,
    stale: bool,
}

/// Part of a mapping that lost its file: the pages from `start` to `end`, and before them the
/// bytes from `tail` on, which is `start` when there are none.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Cut {
    pub(crate) tail: u64,
    pub(crate) start: u64,
    pub(crate) end: u64,
}

impl Mappings {
    /// `file` is mapped from `offset` at the addresses from `start` to `end`.
    pub(crate) fn add(
        &mut self,
        start: u64,
        end: u64,
        offset: u64,
        file: Rc<OpenFile>,
        sharing: Sharing,
    ) {
        let mapping = Mapping {
            end,
            offset,
            file,
            sharing,
            cut: None,
            stale: None,
        };
        self.shared |= sharing != Sharing::Private;
        self.by_start.insert(start, mapping);
    }

    /// Nothing of a file is mapped from `start` to `end` any more. Returns the files that were.
    pub(crate) fn remove(&mut self, start: u64, end: u64) -> Vec<Rc<OpenFile>> {
        let met: Vec<u64> = self
            .by_start
            .range(..end)
            .rev()
            .take_while(|(_, mapping)| mapping.end > start)
            .map(|(at, _)| *at)
            .collect();
        let mut files = Vec::new();
        for at in met {
            let mapping = self.by_start.remove(&at).expect("just listed");
            if mapping.end > end {
                let rest = Mapping {
                    offset: mapping.offset + (end - at),
                    ..mapping.clone()
                };
                self.by_start.insert(end, rest);
            }
            if at < start {
                let rest = Mapping {
                    end: start,
                    ..mapping.clone()
                };
                self.by_start.insert(at, rest);
            }
            files.push(mapping.file);
        }
        files
    }

    fn at(&self, addr: u64) -> Option<(u64, &Mapping)> {
        let (start, mapping) = self.by_start.range(..=addr).next_back()?;
        (addr < mapping.end).then_some((*start, mapping))
    }

    /// The file mapped at `addr`.
    pub(crate) fn file_at(&self, addr: u64) -> Option<&Rc<OpenFile>> {
        self.at(addr).map(|(_, mapping)| &mapping.file)
    }

    /// The file mapped at `addr`, where in it that is, and how many bytes of the mapping are left.
    pub(crate) fn place(&self, addr: u64) -> Option<(Rc<OpenFile>, u64, u64)> {
        let (start, mapping) = self.at(addr)?;
        let offset = mapping.offset + (addr - start);
        Some((Rc::clone(&mapping.file), offset, mapping.end - addr))
    }

    /// Whether what is mapped at `addr` is the file itself, to be written.
    pub(crate) fn writes(&self, addr: u64) -> bool {
        self.at(addr)
            .is_some_and(|(_, mapping)| mapping.sharing == Sharing::Writable)
    }

    /// Whether what is mapped from `start` to `end` is all there to be written.
    pub(crate) fn covered(&self, start: u64, end: u64) -> bool {
        let mut at = start;
        while at < end {
            match self.at(at) {
                Some((_, mapping)) if mapping.sharing == Sharing::Writable => at = mapping.end,
                _ => return false,
            }
        }
        true
    }

    /// Whether the program may write through a mapping to a file that `is` the one in question.
    pub(crate) fn may_write(&self, is: impl Fn(&OpenFile) -> bool) -> bool {
        self.by_start
            .values()
            .any(|mapping| mapping.sharing == Sharing::Writable && is(&mapping.file))
    }

    /// A file that `is` the one in question was cut to `size` bytes; whether any mapping loses by it.
    pub(crate) fn shorten(&mut self, size: u64, is: impl Fn(&OpenFile) -> bool) -> bool {
        let mut lost = false;
        for (start, mapping) in &mut self.by_start {
            if mapping.offset + (mapping.end - start) > size && is(&mapping.file) {
                mapping.cut = Some(mapping.cut.map_or(size, |before| before.min(size)));
                lost = true;
            }
        }
        self.cut |= lost;
        lost
    }

    /// The bytes from `start` to `end` of a file that `is` the one in question were written, but
    /// through the mapping at `but`; whether any mapping is to show that.
    pub(crate) fn written(
        &mut self,
        (start, end): (u64, u64),
        but: Option<u64>,
        is: impl Fn(&OpenFile) -> bool,
    ) -> bool {
        if !self.shared {
            return false;
        }
        let mut shows = false;
        for (at, mapping) in &mut self.by_start {
            let itself = but.is_some_and(|addr| (*at..mapping.end).contains(&addr));
            if mapping.sharing == Sharing::Private
                || itself
                || mapping.part(*at, (start, end)).is_none()
                || !is(&mapping.file)
            {
                continue;
            }
            let (from, to) = mapping.stale.unwrap_or((start, end));
            mapping.stale = Some((from.min(start), to.max(end)));
            shows = true;
        }
        self.stale |= shows;
        shows
    }

    /// Whether the runner is to be told of a file that was written.
    pub(crate) fn is_stale(&self) -> bool {
        self.stale
    }

    /// The next part of a mapping whose file was written there.
    pub(crate) fn take_stale(&mut self) -> Option<(u64, u64)> {
        for (at, mapping) in &mut self.by_start {
            if let Some(range) = mapping.stale.take()
                && let Some(part) = mapping.part(*at, range)
            {
                return Some(part);
            }
        }
        self.stale = false;
        None
    }

    /// Where the program may write the bytes from `start` to `end` of a file that `is` the one
    /// in question.
    pub(crate) fn over(
        &self,
        start: u64,
        end: u64,
        is: impl Fn(&OpenFile) -> bool,
    ) -> Vec<(u64, u64)> {
        let written = |(at, mapping): (&u64, &Mapping)| {
            let part = mapping.part(*at, (start, end))?;
            (mapping.sharing == Sharing::Writable && is(&mapping.file)).then_some(part)
        };
        self.by_start.iter().filter_map(written).collect()
    }

    /// Whether the runner is to be told of a file that was cut.
    pub(crate) fn is_cut(&self) -> bool {
        self.cut
    }

    /// The next mapping whose file was cut.
    pub(crate) fn take_cut(&mut self) -> Option<Cut> {
        let found = self
            .by_start
            .iter_mut()
            .find(|(_, mapping)| mapping.cut.is_some());
        let Some((start, mapping)) = found else {
            self.cut = false;
            return None;
        };
        let left = mapping.cut.take()?.saturating_sub(mapping.offset);
        Some(Cut {
            tail: (start + left).min(mapping.end),
            start: (start + left.next_multiple_of(PAGE)).min(mapping.end),
            end: mapping.end,
        })
    }

    /// Every file, as the process ends or becomes another program.
    pub(crate) fn into_files(self) -> impl Iterator<Item = Rc<OpenFile>> {
        self.by_start.into_values().map(|mapping| mapping.file)
    }
}
