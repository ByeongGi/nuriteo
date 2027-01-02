//! The memory processes share: `nuriteo_shared_map`, `nuriteo_shared_unmap`.
//!
//! A process's memory is its runner's, and no other process sees it. What programs share as
//! Linux lets them (`mmap` with `MAP_SHARED`) is in one memory every runner of the machine
//! has, the arena. The kernel never reads it: it says which pages of it are whose, so that
//! two runners are never given the same pages for different things, a forked child holds
//! what its parent held, and pages are free again when the last process that held them ends.
//!
//! Pages can be a file's: every process that maps the same part of the same file as shared is
//! given the same pages, so each sees at once what the others store. The runner of the first
//! fills them from the file and says when it has (`nuriteo_shared_ready`); the others wait for
//! that. As many pages again go with them, where the runners keep what the file held, to find
//! what to write back to it. The file stays held while its pages are.
//!
//! More pages than are mapped are set apart for a file, so that one who maps a longer part of
//! it, or a part inside of it, is given the same ones, which a process may hold by more than one
//! mapping. Each is let go of by itself. Only the very same part is not given to it twice. What is set apart and nobody has mapped
//! goes when there is no room for something else.
//!
//! A file that is made shorter takes its pages with it: those past its new end hold nothing of
//! it, and when it is longer again the first runner whose program reaches for one fills it anew
//! (`nuriteo_shared_refill`).
//!
//! A program may name the address itself (`shmat`, `mremap`, `remap_file_pages`). The pages
//! are the same in every process, so it gets those of that address only when no process holds
//! any of them; what is left of the pages around them stays as it was.
//!
//! Pages nobody holds any more rest for a moment before they are given out again. The kernel
//! ends a process before the host has stopped its runner, whose threads may store to what the
//! process held for that long: nothing of another process is there yet.

use std::collections::BTreeMap;
use std::rc::Rc;

use super::FileKind;
use super::{CallResult, Cx, Stop, SysResult};
use crate::abi::{Errno, Fd, NuriteoSharedMapArgs};
use crate::task::Pid;
use crate::vfs::InodeId;
use crate::wait::{FileId, WaitKey};

/// The first page given out; the one before it is the runners' own.
const FIRST: u32 = 1;
/// Pages of the arena, 4 KiB each: what every runner reserves address space for.
const PAGES: u32 = 1 << 18;
/// What is set apart for a file at least: 16 MiB, in pages.
const AHEAD: u32 = 1 << 12;
/// Seconds freed pages rest; the clock counts whole ones, so they rest at least one.
const REST: i64 = 2;
/// Where a riscv64 program sees the first page: `WINDOW` of crates/rv64-emu.
const WINDOW: u64 = 1 << 36;

/// Pages given out together, and who holds which of them.
#[derive(Debug)]
struct Region {
    pages: u32,
    /// By process, the spans `[start, end)` of the region it still has mapped; of a file they
    /// may overlap.
    held: BTreeMap<Pid, Vec<(u32, u32)>>,
    /// When nobody holds any of it: the second from which the pages can be given out again.
    free_at: Option<i64>,
    /// The second from which no runner that was told to stop can still store to it.
    quiet_at: i64,
    /// The file the pages map, from this offset of it.
    file: Option<Mapped>,
    /// They are what a file held, and go with the pages that map it.
    copy: bool,
}

impl Region {
    /// The page past the last that somebody holds.
    fn last(&self) -> Option<u32> {
        let spans = self.held.values().flatten();
        spans.map(|(_, end)| *end).max()
    }

    /// Whether pages nobody holds are to be looked at: a copy has no holder and is in use.
    fn is_free(&self) -> bool {
        self.held.is_empty() && !self.copy
    }
}

/// The part of a file that pages map.
#[derive(Debug, Clone)]
struct Mapped {
    inode: InodeId,
    offset: i64,
    /// The first of as many pages that keep what the file held.
    copy: u32,
    /// How many of the pages hold what the file has: those past its end do not.
    whole: u32,
    /// The file was cut inside of a page: from this byte of the mapping to the end of the page
    /// is to be cleared, by the first runner that learns of it.
    tail: Option<u64>,
    /// The process whose runner is filling the pages from the file, until it says it has.
    filling: Option<Pid>,
    /// What a process that maps the file meanwhile waits on.
    wait: FileId,
}

/// What `Arena::share` found for a part of a file.
enum Shared {
    /// The pages from this one on, which the caller now holds too, and those of the copy.
    Held(u32, u32),
    /// Another process is filling the pages: wait on this.
    Filling(FileId),
    /// No pages map it.
    None,
}

/// Which pages of the arena are in use.
#[derive(Debug, Default)]
pub(crate) struct Arena {
    /// By first page.
    regions: BTreeMap<u32, Region>,
    /// Pages from here on were never given out, so they hold zeros.
    untouched: u32,
    /// Files whose pages nobody holds any more, for the kernel to let go of.
    released: Vec<InodeId>,
    /// Files that are mapped by one more run of pages, for the kernel to hold on to.
    acquired: Vec<InodeId>,
    /// What processes that waited for pages to be filled must be woken on.
    woken: Vec<WaitKey>,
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
            quiet_at: 0,
            file: None,
            copy: false,
        };
        self.regions.insert(at, region);
        Ok((at, self.touch(at, pages)))
    }

    /// Notes that `pages` pages from `at` are in use; whether any of them may have been before.
    fn touch(&mut self, at: u32, pages: u32) -> bool {
        let used = at < self.untouched.max(FIRST);
        self.untouched = self.untouched.max(at + pages);
        used
    }

    /// Cuts the region `page` is inside of in two before it.
    fn cut(&mut self, page: u32) {
        let Some((&start, region)) = self.regions.range_mut(..page).next_back() else {
            return;
        };
        let end = start + region.pages;
        if end <= page {
            return;
        }
        let left = page - start;
        region.pages = left;
        let mut held = BTreeMap::new();
        region.held.retain(|pid, spans| {
            let part = |from: u32, to: u32| -> Vec<(u32, u32)> {
                let spans = spans.iter().map(|&(a, b)| (a.max(from), b.min(to)));
                spans.filter(|(a, b)| a < b).collect()
            };
            let (before, after) = (part(start, page), part(page, end));
            if !after.is_empty() {
                held.insert(*pid, after);
            }
            *spans = before;
            !spans.is_empty()
        });
        let file = region.file.clone().map(|file| {
            let bytes = u64::from(left) * PAGE;
            Mapped {
                offset: file.offset + bytes.cast_signed(),
                copy: file.copy + left,
                whole: file.whole.saturating_sub(left),
                tail: file
                    .tail
                    .filter(|tail| *tail > bytes)
                    .map(|tail| tail - bytes),
                ..file
            }
        });
        if let Some(kept) = &mut region.file {
            kept.whole = kept.whole.min(left);
            let bytes = u64::from(left) * PAGE;
            kept.tail = kept.tail.filter(|tail| *tail < bytes);
        }
        let right = Region {
            pages: end - page,
            held,
            free_at: region.free_at,
            quiet_at: region.quiet_at,
            file,
            copy: region.copy,
        };
        if let Some(file) = &right.file {
            self.acquired.push(file.inode);
        }
        let copy = right.file.as_ref().map(|file| file.copy);
        self.regions.insert(page, right);
        if let Some(copy) = copy {
            self.cut(copy);
        }
    }

    /// Makes the `pages` pages from `at` nobody's, to be given out as one, at second `now`.
    ///
    /// # Errors
    /// `EBUSY` when a process holds any of them or they keep what a file held, and `EAGAIN`
    /// while the runner of a process that ended may still store to them.
    fn clear(&mut self, at: u32, pages: u32, now: i64) -> Result<(), Errno> {
        let end = at.checked_add(pages).filter(|end| *end <= PAGES);
        let end = end
            .filter(|_| at >= FIRST && pages > 0)
            .ok_or(Errno::EINVAL)?;
        for (start, region) in self.regions.range(..end) {
            if start + region.pages <= at {
                continue;
            }
            let wanted = |&(a, b): &(u32, u32)| a < end && b > at;
            if region.copy || region.held.values().flatten().any(wanted) {
                return Err(Errno::EBUSY);
            }
            if region
                .file
                .as_ref()
                .is_some_and(|file| file.filling.is_some())
            {
                return Err(Errno::EBUSY);
            }
            if region.quiet_at > now {
                return Err(Errno::EAGAIN);
            }
        }
        self.cut(at);
        self.cut(end);
        let inside: Vec<u32> = self
            .regions
            .range(at..end)
            .map(|(start, _)| *start)
            .collect();
        for start in inside {
            self.end(start, now);
            self.regions.remove(&start);
        }
        // What is left on either side may be held by nobody now.
        let left: Vec<u32> = self
            .regions
            .iter()
            .filter(|(_, region)| region.is_free() && region.free_at.is_none())
            .map(|(start, _)| *start)
            .collect();
        for start in left {
            self.end(start, now);
        }
        Ok(())
    }

    /// Nobody holds the region at `start` any more: it rests, and so does what its file held.
    fn end(&mut self, start: u32, now: i64) {
        let Some(region) = self.regions.get_mut(&start) else {
            return;
        };
        region.free_at = Some(now + REST);
        // The next process to map the file reads it again.
        if let Some(file) = region.file.take() {
            self.released.push(file.inode);
            self.woken.push(WaitKey::Readable(file.wait));
            if let Some(copy) = self.regions.get_mut(&file.copy) {
                copy.copy = false;
                copy.free_at = Some(now + REST);
                copy.quiet_at = now + REST;
            }
        }
    }

    /// Gives `pid` the `pages` pages from `at`, when nobody has them.
    fn map_at(&mut self, pid: Pid, at: u32, pages: u32, now: i64) -> Result<(u32, bool), Errno> {
        self.clear(at, pages, now)?;
        let region = Region {
            pages,
            held: BTreeMap::from([(pid, vec![(at, at + pages)])]),
            free_at: None,
            quiet_at: 0,
            file: None,
            copy: false,
        };
        self.regions.insert(at, region);
        Ok((at, self.touch(at, pages)))
    }

    /// Has the pages from `at`, just mapped, be `file`'s from `offset`, with the pages from
    /// `copy` on for what it held.
    fn of_file(&mut self, at: u32, file: Mapped) {
        let region = self.regions.get_mut(&at).expect("just mapped");
        let (pages, copy) = (region.pages, file.copy);
        region.file = Some(file);
        let kept = Region {
            pages,
            held: BTreeMap::new(),
            free_at: None,
            quiet_at: 0,
            file: None,
            copy: true,
        };
        self.regions.insert(copy, kept);
    }

    /// The region `page` is in.
    fn around(&mut self, page: u32) -> Option<(u32, &mut Region)> {
        let (start, region) = self.regions.range_mut(..=page).next_back()?;
        (page < start + region.pages).then_some((*start, region))
    }

    /// `inode` was cut to `size` bytes: its pages past that are its no more.
    pub(crate) fn shorten(&mut self, inode: InodeId, size: u64) {
        for region in self.regions.values_mut() {
            let pages = region.pages;
            let Some(file) = region.file.as_mut().filter(|file| file.inode == inode) else {
                continue;
            };
            let bytes = size.saturating_sub(file.offset.cast_unsigned());
            let whole = pages_of(bytes, pages);
            if whole < file.whole || (whole == file.whole && bytes < u64::from(whole) * PAGE) {
                file.whole = whole;
                let cut =
                    bytes > 0 && !bytes.is_multiple_of(PAGE) && bytes < u64::from(pages) * PAGE;
                file.tail = cut.then_some(bytes);
            }
        }
    }

    /// Where in the mapping the page `page` is in is a byte from which on its page is to be
    /// cleared, for the first that asks: as a page and an offset in it.
    pub(crate) fn take_tail(&mut self, page: u32) -> Option<(u32, u64)> {
        let (start, region) = self.around(page)?;
        let tail = region.file.as_mut()?.tail.take()?;
        let index = u32::try_from(tail / PAGE).ok()?;
        Some((start + index, tail % PAGE))
    }

    /// Gives up the pages set apart for files that no process has mapped, at second `now`.
    fn trim(&mut self, now: i64) {
        let spare: Vec<u32> = (self.regions.iter())
            .filter(|(_, region)| region.file.as_ref().is_some_and(|f| f.filling.is_none()))
            .filter_map(|(start, region)| {
                let last = region.last()?;
                (last < start + region.pages).then_some(last)
            })
            .collect();
        for page in spare {
            self.cut(page);
            self.end(page, now);
        }
    }

    /// The parts of `[from, to)` that `pid` holds.
    fn holds(&self, pid: Pid, from: u32, to: u32) -> Vec<(u32, u32)> {
        let spans = (self.regions.values()).filter_map(|region| region.held.get(&pid));
        let parts = spans.flatten().map(|&(a, b)| (a.max(from), b.min(to)));
        parts.filter(|(a, b)| a < b).collect()
    }

    /// `pid` lets go of `[from, to)` at second `now`: of one mapping when one is just there,
    /// though another may have the same pages, and else of all there is. A region nobody holds any page of is
    /// free once it has rested. `ended` when its runner may not have stopped.
    fn unmap(&mut self, pid: Pid, from: u32, to: u32, now: i64, ended: bool) {
        let mut free = Vec::new();
        for (start, region) in &mut self.regions {
            if *start >= to
                || start + region.pages <= from
                || region.free_at.is_some()
                || region.copy
            {
                continue;
            }
            if let Some(spans) = region.held.get_mut(&pid) {
                if let Some(one) = spans.iter().position(|span| *span == (from, to)) {
                    spans.remove(one);
                } else {
                    *spans = spans
                        .iter()
                        .flat_map(|&(a, b)| [(a, b.min(from)), (a.max(to), b)])
                        .filter(|(a, b)| a < b)
                        .collect();
                }
                if spans.is_empty() {
                    region.held.remove(&pid);
                }
                if ended {
                    region.quiet_at = now + REST;
                }
            }
            if region.held.is_empty() {
                free.push(*start);
            } else if let Some(file) = &mut region.file
                && file.filling == Some(pid)
            {
                // Whoever was filling the pages is gone: those that wait cannot tell what it
                // read, so the mapping ends for them too and each reads the file itself.
                file.filling = None;
                self.woken.push(WaitKey::Readable(file.wait));
            }
        }
        for start in free {
            self.end(start, now);
        }
    }

    /// Gives `pid` the pages that map `pages` pages of `inode` from `offset`, when there are
    /// such pages. Of a `whole` file, a segment, a process gets them once, and all of them.
    fn share(
        &mut self,
        pid: Pid,
        (inode, offset, pages): (InodeId, i64, u32),
        at: Option<u32>,
        moves: bool,
        whole: bool,
    ) -> Result<Shared, Errno> {
        // How many pages into a region that maps `from` on the part begins, if it is in it.
        let inside = |region: &Region, from: i64| {
            let skipped = u32::try_from((offset - from) / PAGE.cast_signed()).ok()?;
            let fits = skipped.checked_add(pages)? <= region.pages;
            (offset >= from && fits).then_some(skipped)
        };
        let found = self.regions.iter_mut().find(|(start, region)| {
            let Some(file) = region.file.as_ref().filter(|file| file.inode == inode) else {
                return false;
            };
            let skipped = inside(region, file.offset).filter(|_| !whole);
            (file.offset == offset || skipped.is_some())
                && at.is_none_or(|at| at == **start + skipped.unwrap_or(0))
                // Pages that are only the caller's, which moves its mapping, are about to go.
                && !(moves && region.held.len() == 1 && region.held.contains_key(&pid))
        });
        let Some((start, region)) = found else {
            return Ok(Shared::None);
        };
        let file = region.file.as_ref().expect("found by its file");
        let skipped = inside(region, file.offset).ok_or(Errno::EBUSY)?;
        if whole && (region.pages != pages || region.held.contains_key(&pid)) {
            return Err(Errno::EBUSY);
        }
        if file.filling.is_some() {
            return Ok(Shared::Filling(file.wait));
        }
        let (first, copy) = (start + skipped, file.copy + skipped);
        // Who maps the very same part again wants it apart: one is watched or guarded, and
        // the other is not.
        let spans = region.held.entry(pid).or_default();
        if spans.contains(&(first, first + pages)) {
            return Err(Errno::EBUSY);
        }
        spans.push((first, first + pages));
        Ok(Shared::Held(first, copy))
    }

    /// Whether `pid` alone holds pages of the region `page` is in.
    fn is_alone(&mut self, pid: Pid, page: u32) -> bool {
        self.around(page)
            .is_some_and(|(_, region)| region.held.len() == 1 && region.held.contains_key(&pid))
    }

    /// The file the runner of `pid` is filling the page `page` from, where in it that is, and
    /// how many bytes of the pages are left from there.
    pub(crate) fn filling(&self, pid: Pid, page: u32) -> Option<(InodeId, u64, u64)> {
        let (start, region) = self.regions.range(..=page).next_back()?;
        let (skipped, file) = (page - start, region.file.as_ref()?);
        let left = region.pages.checked_sub(skipped).filter(|left| *left > 0)?;
        let fills = file.filling == Some(pid);
        let at = file.offset.cast_unsigned() + u64::from(skipped) * PAGE;
        fills.then_some((file.inode, at, u64::from(left) * PAGE))
    }

    /// Whether any pages that a process holds map `inode`.
    fn maps(&self, inode: InodeId) -> bool {
        let mut files = self
            .regions
            .values()
            .filter_map(|region| region.file.as_ref());
        files.any(|file| file.inode == inode)
    }

    /// The pages `pid` was filling from a file hold it now.
    fn ready(&mut self, pid: Pid, page: u32) -> Result<(), Errno> {
        let file = self
            .around(page)
            .and_then(|(_, region)| region.file.as_mut())
            .filter(|file| file.filling == Some(pid))
            .ok_or(Errno::EINVAL)?;
        file.filling = None;
        let wait = file.wait;
        self.woken.push(WaitKey::Readable(wait));
        Ok(())
    }

    /// The files to hold, those to let go of and the waits to end since this was last asked.
    pub(crate) fn settle(&mut self) -> (Vec<InodeId>, Vec<InodeId>, Vec<WaitKey>) {
        (
            std::mem::take(&mut self.acquired),
            std::mem::take(&mut self.released),
            std::mem::take(&mut self.woken),
        )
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
        self.unmap(pid, 0, PAGES, now, true);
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

/// What `nuriteo_shared_map` adds to four times the first page.
const CLEAR: i64 = 1;
const FILL: i64 = 2;
/// And from this bit on the first page of what the file held.
const COPY_SHIFT: u32 = 20;
const PAGE: u64 = 4096;
/// What `nuriteo_shared_map` takes for `behind` to give only pages that are there.
const JOIN: i64 = 1;
/// The descriptor that says the file is the one behind an address.
const BEHIND: i32 = -2;

/// How many of `most` pages `bytes` bytes reach into.
fn pages_of(bytes: u64, most: u32) -> u32 {
    u32::try_from(bytes.div_ceil(PAGE)).map_or(most, |pages| pages.min(most))
}

impl Cx<'_> {
    /// `nuriteo_shared_map`: four times the first page, plus [`CLEAR`] when the pages must be
    /// cleared and [`FILL`] when the caller must fill them from the file and say so; of a file,
    /// the first page of its copy is above them.
    pub(super) fn shared_map(&mut self, a: NuriteoSharedMapArgs) -> CallResult {
        let NuriteoSharedMapArgs {
            fd,
            offset,
            pages,
            at,
            behind,
        } = a;
        let now = self.now().tv_sec;
        let chosen = (at != 0).then_some(at);
        if fd == -1 {
            if offset != 0 {
                return Err(Errno::EINVAL.into());
            }
            // They take the place of pages the caller is about to let go of, which another
            // process would go on with.
            if behind != 0 {
                let page = u64::try_from(behind)
                    .ok()
                    .and_then(|addr| addr.checked_sub(WINDOW))
                    .and_then(|at| u32::try_from(at / PAGE).ok())
                    .ok_or(Errno::EINVAL)?;
                if !self.ipc.arena.is_alone(self.pid, page) {
                    return Err(Errno::EBUSY.into());
                }
            }
            let (at, used) = match chosen {
                Some(at) => self.ipc.arena.map_at(self.pid, at, pages, now)?,
                None => self.ipc.arena.map(self.pid, pages, now)?,
            };
            self.arena_settle();
            return Ok(i64::from(at) * 4 + i64::from(used) * CLEAR);
        }
        let file = if fd == BEHIND {
            let maps = &self.proc().maps;
            Rc::clone(maps.file_at(behind.cast_unsigned()).ok_or(Errno::EINVAL)?)
        } else {
            self.file(Fd::new(u32::try_from(fd).map_err(|_| Errno::EBADF)?))?
        };
        let FileKind::Regular(inode) = file.kind else {
            return Err(Errno::ENODEV.into());
        };
        // One memory for a file, by whichever mount of its filesystem it was opened.
        let inode = self.vfs.canon(inode);
        if offset < 0 || offset % 4096 != 0 || pages == 0 || pages > PAGES / 2 {
            return Err(Errno::EINVAL.into());
        }
        let segment = self.ipc.is_segment(inode);
        let part = (inode, offset, pages);
        let arena = &mut self.ipc.arena;
        match arena.share(self.pid, part, chosen, fd == BEHIND, segment)? {
            Shared::Held(at, copy) => {
                return Ok((i64::from(copy) << COPY_SHIFT) + i64::from(at) * 4);
            }
            Shared::Filling(wait) => {
                if self.state.interrupted {
                    return Err(Errno::EINTR.into());
                }
                return Err(Stop::Block(vec![WaitKey::Readable(wait)]));
            }
            Shared::None if fd != BEHIND && behind == JOIN => return Err(Errno::ENOENT.into()),
            Shared::None => {}
        }
        let (at, copy, used) = if let Some(at) = chosen {
            // A segment is at one address in every process that has it attached: nothing else
            // keeps what one of them stores in sight of the others.
            if segment && self.ipc.arena.maps(inode) {
                return Err(Errno::EBUSY.into());
            }
            let (at, used) = self.ipc.arena.map_at(self.pid, at, pages, now)?;
            match self.ipc.arena.map(self.pid, pages, now) {
                Ok((copy, before)) => (at, copy, used || before),
                Err(errno) => {
                    self.ipc.arena.unmap(self.pid, at, at + pages, now, false);
                    self.arena_settle();
                    return Err(errno.into());
                }
            }
        } else {
            // The pages of the mapping and those set apart, and as many for what the file held.
            let (pid, arena) = (self.pid, &mut self.ipc.arena);
            let ahead = if segment { pages } else { pages.max(AHEAD) };
            let (room, (at, used)) = match arena.map(pid, ahead * 2, now) {
                Ok(got) => (ahead, got),
                Err(_) => {
                    arena.trim(now);
                    (pages, arena.map(pid, pages * 2, now)?)
                }
            };
            arena.cut(at + room);
            if let Some(region) = arena.regions.get_mut(&at) {
                region.held = BTreeMap::from([(pid, vec![(at, at + pages)])]);
            }
            (at, at + room, used)
        };
        let wait = self.new_file_id();
        self.vfs.acquire(crate::vfs::Vnode::Inode(inode));
        let size = self.vfs.inode_attr(inode).size;
        let mapped = Mapped {
            inode,
            offset,
            copy,
            whole: pages_of(size.saturating_sub(offset.cast_unsigned()), pages),
            tail: None,
            filling: Some(self.pid),
            wait,
        };
        self.ipc.arena.of_file(at, mapped);
        self.arena_settle();
        Ok((i64::from(copy) << COPY_SHIFT) + i64::from(at) * 4 + i64::from(used) * CLEAR + FILL)
    }

    /// `nuriteo_shared_refill`: the program of the caller reached for `page`, which was past
    /// the end of the file it maps. 0 when it still is; else the page past the last that the
    /// file has now, and above it the first the caller must fill and say so, if any.
    pub(super) fn shared_refill(&mut self, page: u32) -> CallResult {
        let pid = self.pid;
        let region = self.ipc.arena.around(page).ok_or(Errno::EINVAL)?;
        let (start, pages) = (region.0, region.1.pages);
        let holds = region.1.held.get(&pid);
        if !holds.is_some_and(|spans| spans.iter().any(|&(a, b)| a <= page && page < b)) {
            return Err(Errno::EINVAL.into());
        }
        let file = region.1.file.as_ref().ok_or(Errno::EINVAL)?;
        if file.filling.is_some() {
            if self.state.interrupted {
                return Err(Errno::EINTR.into());
            }
            return Err(Stop::Block(vec![WaitKey::Readable(file.wait)]));
        }
        let (inode, offset) = (file.inode, file.offset.cast_unsigned());
        // Only what somebody has mapped is read.
        let mapped = region.1.last().map_or(pages, |last| last - start);
        let size = self.vfs.inode_attr(inode).size;
        let there = pages_of(size.saturating_sub(offset), mapped);
        if page - start >= there {
            return Ok(0);
        }
        let (_, region) = self.ipc.arena.around(page).expect("found above");
        let file = region.file.as_mut().expect("found above");
        let first = file.whole;
        if first < there {
            file.whole = there;
            file.filling = Some(pid);
            return Ok((i64::from(start + first) << COPY_SHIFT) + i64::from(start + there));
        }
        Ok(i64::from(start + there))
    }

    /// `nuriteo_shared_ready`.
    pub(super) fn shared_ready(&mut self, page: u32) -> SysResult {
        self.ipc.arena.ready(self.pid, page)?;
        self.arena_settle();
        Ok(0)
    }

    /// Lets go of the files and ends the waits that a change of the arena left.
    pub(super) fn arena_settle(&mut self) {
        let (held, files, woken) = self.ipc.arena.settle();
        for file in held {
            self.vfs.acquire(crate::vfs::Vnode::Inode(file));
        }
        for file in files {
            self.vfs.release(crate::vfs::Vnode::Inode(file));
        }
        self.woken.extend(woken);
    }

    /// `nuriteo_shared_unmap`.
    pub(super) fn shared_unmap(&mut self, page: u32, pages: u32) -> SysResult {
        let end = page.checked_add(pages).ok_or(Errno::EINVAL)?;
        if page < FIRST || end > PAGES {
            return Err(Errno::EINVAL);
        }
        let now = self.now().tv_sec;
        self.ipc.arena.unmap(self.pid, page, end, now, false);
        // What of a file was mapped there is not any more, but where another mapping has it.
        let mut left = self.ipc.arena.holds(self.pid, page, end);
        left.sort_unstable();
        left.push((end, end));
        let mut from = page;
        for (kept, next) in left {
            if from < kept {
                let [from, to] = [from, kept].map(|page| WINDOW + u64::from(page) * PAGE);
                self.forget_mappings(from, to);
            }
            from = from.max(next);
        }
        self.arena_settle();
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
        arena.unmap(b, FIRST + 1, FIRST + 3, 0, false);
        assert_eq!(arena.used(), 6);
        arena.unmap(b, FIRST, FIRST + 1, 0, false);
        arena.unmap(b, FIRST + 3, FIRST + 4, 0, false);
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
    fn who_maps_a_page_twice_lets_go_of_one_mapping_at_a_time() {
        let a = Pid::new(2);
        let mut arena = Arena::default();
        let (at, _) = arena.map(a, 8, 0).expect("room");
        let region = arena.regions.get_mut(&at).expect("made");
        region.held = BTreeMap::from([(a, vec![(at, at + 1), (at, at + 8)])]);
        arena.unmap(a, at, at + 8, 0, false);
        assert_eq!(arena.holds(a, at, at + 8), [(at, at + 1)]);
        arena.unmap(a, at, at + 1, 0, false);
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
