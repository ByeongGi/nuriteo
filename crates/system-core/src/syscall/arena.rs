//! The memory processes share: `nuriteo_shared_map`, `nuriteo_shared_unmap`.
//!
//! A process's memory is its runner's, and no other process sees it. What programs share as
//! Linux lets them (`mmap` with `MAP_SHARED`) is in one memory every runner of the machine
//! has, the arena. The kernel never reads it: it says which pages of it are whose, so that
//! two runners are never given the same pages for different things, a forked child holds
//! what its parent held, and pages are free again when the last process that held them ends.
//!
//! Pages nobody holds any more rest for a moment before they are given out again. The kernel
//! ends a process before the host has stopped its runner, whose threads may store to what the
//! process held for that long: nothing of another process is there yet.

use std::collections::BTreeMap;

use super::{Cx, SysResult};
use crate::abi::Errno;
use crate::task::Pid;

/// The first page given out; the one before it is the runners' own.
const FIRST: u32 = 1;
/// Pages of the arena, 4 KiB each: what every runner reserves address space for.
const PAGES: u32 = 1 << 18;
/// Seconds freed pages rest; the clock counts whole ones, so they rest at least one.
const REST: i64 = 2;

/// Pages given out together, and who holds which of them.
#[derive(Debug)]
struct Region {
    pages: u32,
    /// By process, the spans `[start, end)` of the region it still has mapped.
    held: BTreeMap<Pid, Vec<(u32, u32)>>,
    /// When nobody holds any of it: the second from which the pages can be given out again.
    free_at: Option<i64>,
}

/// Which pages of the arena are in use.
#[derive(Debug, Default)]
pub(crate) struct Arena {
    /// By first page.
    regions: BTreeMap<u32, Region>,
    /// Pages from here on were never given out, so they hold zeros.
    untouched: u32,
}

impl Arena {
    /// The lowest gap `pages` fit in.
    fn gap(&self, pages: u32) -> Option<u32> {
        let mut at = FIRST;
        for (start, region) in &self.regions {
            if start - at >= pages {
                break;
            }
            at = start + region.pages;
        }
        (pages <= PAGES - at).then_some(at)
    }

    /// Where `pages` go at second `now`: not where pages still rest, unless there is nowhere
    /// else.
    fn place(&mut self, pages: u32, now: i64) -> Option<u32> {
        self.regions
            .retain(|_, region| region.free_at.is_none_or(|at| at > now));
        self.gap(pages).or_else(|| {
            self.regions.retain(|_, region| region.free_at.is_none());
            self.gap(pages)
        })
    }

    /// Gives `pid` `pages` pages nothing else has, at second `now`. Returns the first, and
    /// whether any of them was used before.
    fn map(&mut self, pid: Pid, pages: u32, now: i64) -> Result<(u32, bool), Errno> {
        if pages == 0 {
            return Err(Errno::EINVAL);
        }
        let at = self.place(pages, now).ok_or(Errno::ENOMEM)?;
        let region = Region {
            pages,
            held: BTreeMap::from([(pid, vec![(at, at + pages)])]),
            free_at: None,
        };
        self.regions.insert(at, region);
        let used = at < self.untouched.max(FIRST);
        self.untouched = self.untouched.max(at + pages);
        Ok((at, used))
    }

    /// `pid` lets go of `[from, to)` at second `now`; a region nobody holds any page of is
    /// free once it has rested.
    fn unmap(&mut self, pid: Pid, from: u32, to: u32, now: i64) {
        for (start, region) in &mut self.regions {
            if *start >= to || start + region.pages <= from || region.free_at.is_some() {
                continue;
            }
            if let Some(spans) = region.held.get_mut(&pid) {
                *spans = spans
                    .iter()
                    .flat_map(|&(a, b)| [(a, b.min(from)), (a.max(to), b)])
                    .filter(|(a, b)| a < b)
                    .collect();
                if spans.is_empty() {
                    region.held.remove(&pid);
                }
            }
            if region.held.is_empty() {
                region.free_at = Some(now + REST);
            }
        }
    }

    /// A forked child holds what its parent holds.
    pub(crate) fn fork(&mut self, parent: Pid, child: Pid) {
        for region in self.regions.values_mut() {
            if let Some(spans) = region.held.get(&parent).cloned() {
                region.held.insert(child, spans);
            }
        }
    }

    /// `pid` ended or became another program: it holds nothing.
    pub(crate) fn leave(&mut self, pid: Pid, now: i64) {
        self.unmap(pid, 0, PAGES, now);
    }

    /// Pages in use, for a test.
    #[cfg(test)]
    fn used(&self) -> u32 {
        self.regions
            .values()
            .filter(|region| region.free_at.is_none())
            .map(|region| region.pages)
            .sum()
    }
}

impl Cx<'_> {
    /// `nuriteo_shared_map`: twice the first page, plus one when the pages must be cleared.
    pub(super) fn shared_map(&mut self, fd: i32, offset: i64, pages: u32) -> SysResult {
        // Pages that are a file's are not kept yet: a runner maps a file as its own copy.
        if fd != -1 || offset != 0 {
            return Err(Errno::EINVAL);
        }
        let now = self.now().tv_sec;
        let (at, used) = self.ipc.arena.map(self.pid, pages, now)?;
        Ok(i64::from(at) * 2 + i64::from(used))
    }

    /// `nuriteo_shared_unmap`.
    pub(super) fn shared_unmap(&mut self, page: u32, pages: u32) -> SysResult {
        let end = page.checked_add(pages).ok_or(Errno::EINVAL)?;
        if page < FIRST || end > PAGES {
            return Err(Errno::EINVAL);
        }
        let now = self.now().tv_sec;
        self.ipc.arena.unmap(self.pid, page, end, now);
        Ok(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pages_are_free_when_the_last_holder_lets_go() {
        let (a, b) = (Pid::new(2), Pid::new(3));
        let mut arena = Arena::default();
        assert_eq!(arena.map(a, 4, 0), Ok((FIRST, false)));
        assert_eq!(arena.map(a, 2, 0), Ok((FIRST + 4, false)));
        arena.fork(a, b);
        arena.leave(a, 0);
        assert_eq!(arena.used(), 6);
        // The child lets go of the middle of the first region: it still holds its ends.
        arena.unmap(b, FIRST + 1, FIRST + 3, 0);
        assert_eq!(arena.used(), 6);
        arena.unmap(b, FIRST, FIRST + 1, 0);
        arena.unmap(b, FIRST + 3, FIRST + 4, 0);
        assert_eq!(arena.used(), 2);
        // What was freed rests: the next pages are ones never used.
        assert_eq!(arena.map(a, 3, 1), Ok((FIRST + 6, false)));
        // Rested, the gap is used again, and what is put there must be cleared.
        assert_eq!(arena.map(a, 3, REST), Ok((FIRST, true)));
        assert_eq!(arena.map(a, 2, REST), Ok((FIRST + 9, false)));
        arena.leave(a, REST);
        arena.leave(b, REST);
        assert_eq!(arena.used(), 0);
    }

    #[test]
    fn the_arena_has_an_end() {
        let (a, b) = (Pid::new(2), Pid::new(3));
        let mut arena = Arena::default();
        assert_eq!(arena.map(a, PAGES, 0), Err(Errno::ENOMEM));
        assert_eq!(arena.map(a, PAGES - FIRST, 0), Ok((FIRST, false)));
        assert_eq!(arena.map(b, 1, 0), Err(Errno::ENOMEM));
        assert_eq!(arena.map(b, 0, 0), Err(Errno::EINVAL));
        // With nowhere else to go, pages that still rest are given out.
        arena.leave(a, 0);
        assert_eq!(arena.map(b, 8, 0), Ok((FIRST, true)));
    }
}
