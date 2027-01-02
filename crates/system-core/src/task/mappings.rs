//! Which files the program of a process has mapped, and where.
//!
//! The memory is its runner's, which reads the files into it and writes back what the program
//! changed (`nuriteo_map_read`, `nuriteo_map_write`). The kernel is told of each mapping so
//! that it can do what follows from one: the file stays open as long as it is mapped, one that
//! is mapped to be written is not sealed against writing, and the runner learns when the file
//! was made shorter or was written to.

use std::collections::BTreeMap;
use std::rc::Rc;

use crate::file::OpenFile;
use crate::task::TaskId;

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
    /// The bytes of the file somebody else wrote since the runner was told, and maybe some
    /// between them.
    fresh: Option<(u64, u64)>,
}

/// How many parts the threads of a process have to show that they wrote themselves. A call
/// writes one, but for `io_uring_enter`, and each may be mapped many times over.
const OWN_MAX: usize = 1024;

/// The mappings of a process, by where they start.
#[derive(Debug, Clone, Default)]
pub(crate) struct Mappings {
    by_start: BTreeMap<u64, Mapping>,
    /// Whether any of them may have been cut.
    cut: bool,
    /// Whether any of them may have something new to show.
    fresh: bool,
    /// What threads of the process wrote themselves, each before its call returned.
    own: Vec<(TaskId, Fresh)>,
}

/// Addresses of a shared mapping whose file was written to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Fresh {
    pub(crate) start: u64,
    pub(crate) end: u64,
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
            fresh: None,
        };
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

    /// The bytes from `from` to `to` of a file that `is` the one in question were written, by
    /// the thread `by` if it is one of this process; whether a shared mapping is to show them.
    ///
    /// A thread is told of its own parts alone and exactly: it shows them before its call
    /// returns, and if another thread were told, this one could read on before that was done.
    /// Past [`OWN_MAX`] parts it is told as another process is.
    pub(crate) fn wrote(
        &mut self,
        (from, to): (u64, u64),
        by: Option<TaskId>,
        is: impl Fn(&OpenFile) -> bool,
    ) -> bool {
        let mut met = false;
        for (at, mapping) in &mut self.by_start {
            let last = mapping.offset + (mapping.end - at);
            let (start, end) = (from.max(mapping.offset), to.min(last));
            if mapping.sharing == Sharing::Private || start >= end || !is(&mapping.file) {
                continue;
            }
            met = true;
            if let Some(task) = by.filter(|_| self.own.len() < OWN_MAX) {
                let here = |offset: u64| at + (offset - mapping.offset);
                let part = Fresh {
                    start: here(start),
                    end: here(end),
                };
                self.own.push((task, part));
            } else {
                let (low, high) = mapping.fresh.unwrap_or((start, end));
                mapping.fresh = Some((low.min(start), high.max(end)));
                self.fresh = true;
            }
        }
        met
    }

    /// Whether `task` is to show what was written to a file.
    pub(crate) fn is_fresh(&self, task: TaskId) -> bool {
        self.fresh || self.own.iter().any(|(by, _)| *by == task)
    }

    /// The next part `task` is to show, and whether it wrote that itself.
    pub(crate) fn take_fresh(&mut self, task: TaskId) -> Option<(Fresh, bool)> {
        if let Some(at) = self.own.iter().position(|(by, _)| *by == task) {
            return Some((self.own.remove(at).1, true));
        }
        for (at, mapping) in &mut self.by_start {
            let Some((from, to)) = mapping.fresh.take() else {
                continue;
            };
            // A mapping that was cut in two has what was written to both.
            let last = mapping.offset + (mapping.end - at);
            let (from, to) = (from.max(mapping.offset), to.min(last));
            if from < to {
                let here = |offset: u64| at + (offset - mapping.offset);
                return Some((
                    Fresh {
                        start: here(from),
                        end: here(to),
                    },
                    false,
                ));
            }
        }
        self.fresh = false;
        None
    }

    /// The mappings as a forked child has them: what the parent's threads were to show, it shows.
    pub(crate) fn of_child(&self) -> Self {
        let mut all = self.clone();
        for (_, part) in std::mem::take(&mut all.own) {
            let found = all.by_start.range_mut(..=part.start).next_back();
            if let Some((at, mapping)) = found.filter(|(_, mapping)| part.start < mapping.end) {
                let (from, to) = (
                    mapping.offset + (part.start - at),
                    mapping.offset + (part.end - at),
                );
                let (low, high) = mapping.fresh.unwrap_or((from, to));
                mapping.fresh = Some((low.min(from), high.max(to)));
                all.fresh = true;
            }
        }
        all
    }

    /// The thread `task` ended.
    pub(crate) fn thread_ended(&mut self, task: TaskId) {
        self.own.retain(|(by, _)| *by != task);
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
