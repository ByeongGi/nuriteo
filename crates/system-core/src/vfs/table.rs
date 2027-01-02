//! The table of mounts, and the peer groups they are in.
//!
//! The number of a mount is not given to another one: programs keep it (`statx`,
//! `name_to_handle_at`), and so does what the kernel knows of files. Programs make and take
//! away as many mounts as they like, though, so what is gone must not stay in the table. It is
//! in pages that are let go of once nothing in them is left.

use std::collections::{BTreeMap, BTreeSet};
use std::ops::{Index, IndexMut};

use super::MountId;
use super::mounts::Mount;

/// Mounts in a page, a power of two.
const PAGE: usize = 64;
/// The numbers of mounts end here: those above are of what is no mount (`Vfs::lock_key`), and a
/// unique number is one more than this and the number (`Vfs::UNIQUE`).
const MOST_NUMBERS: usize = 1 << 31;

type Page = [Option<Box<Mount>>; PAGE];

#[derive(Debug)]
pub(super) struct Table {
    pages: Vec<Option<Box<Page>>>,
    next: usize,
    live: usize,
    /// What the number of a mount that is gone leads to: one without files, which is nowhere.
    gone: Box<Mount>,
    /// The same to be changed, which changes nothing.
    scratch: Box<Mount>,
}

fn place(id: MountId) -> (usize, usize) {
    let at = id.0 as usize;
    (at / PAGE, at % PAGE)
}

impl Table {
    pub(super) fn new() -> Self {
        Self {
            pages: Vec::new(),
            next: 0,
            live: 0,
            gone: Box::new(Mount::gone()),
            scratch: Box::new(Mount::gone()),
        }
    }

    /// The number the next mount gets.
    pub(super) fn next(&self) -> MountId {
        MountId(u32::try_from(self.next).expect("numbers end before"))
    }

    /// The mounts there are, and how many more there are numbers for.
    pub(super) fn count(&self) -> (usize, usize) {
        (self.live, MOST_NUMBERS.saturating_sub(self.next))
    }

    pub(super) fn push(&mut self, mount: Mount) -> MountId {
        let id = self.next();
        let (page, slot) = place(id);
        if page == self.pages.len() {
            self.pages.push(None);
        }
        let page = self.pages[page].get_or_insert_with(|| Box::new([const { None }; PAGE]));
        page[slot] = Some(Box::new(mount));
        self.next += 1;
        self.live += 1;
        id
    }

    pub(super) fn get(&self, id: MountId) -> Option<&Mount> {
        let (page, slot) = place(id);
        self.pages.get(page)?.as_ref()?[slot].as_deref()
    }

    pub(super) fn remove(&mut self, id: MountId) {
        let (at, slot) = place(id);
        let Some(Some(page)) = self.pages.get_mut(at) else {
            return;
        };
        if page[slot].take().is_some() {
            self.live -= 1;
        }
        // The last page is the one the next mount goes to.
        let empty = page.iter().all(Option::is_none);
        if empty && at + 1 < self.pages.len() {
            self.pages[at] = None;
        }
    }

    pub(super) fn iter(&self) -> impl Iterator<Item = (MountId, &Mount)> {
        let pages = self.pages.iter().enumerate();
        pages
            .filter_map(|(at, page)| Some((at, page.as_deref()?)))
            .flat_map(|(at, page)| {
                page.iter().enumerate().filter_map(move |(slot, mount)| {
                    let id = MountId(u32::try_from(at * PAGE + slot).ok()?);
                    Some((id, mount.as_deref()?))
                })
            })
    }
}

impl Index<MountId> for Table {
    type Output = Mount;

    fn index(&self, id: MountId) -> &Mount {
        self.get(id).unwrap_or(&self.gone)
    }
}

impl IndexMut<MountId> for Table {
    fn index_mut(&mut self, id: MountId) -> &mut Mount {
        let (page, slot) = place(id);
        let page = self.pages.get_mut(page).and_then(Option::as_mut);
        match page.and_then(|page| page[slot].as_deref_mut()) {
            Some(mount) => mount,
            None => {
                *self.scratch = Mount::gone();
                &mut self.scratch
            }
        }
    }
}

/// The mounts of one peer group, and its slaves.
#[derive(Debug, Default)]
struct Group {
    members: BTreeSet<MountId>,
    slaves: BTreeSet<MountId>,
}

/// The peer groups there are, by their numbers.
#[derive(Debug, Default)]
pub(super) struct Groups {
    all: BTreeMap<u32, Group>,
    /// Numbers below the highest one that no group has.
    free: BTreeSet<u32>,
    last: u32,
}

impl Groups {
    /// The smallest number no group has, which is one from now on.
    pub(super) fn number(&mut self) -> u32 {
        let number = self.free.pop_first().unwrap_or_else(|| {
            self.last += 1;
            self.last
        });
        self.all.insert(number, Group::default());
        number
    }

    pub(super) fn members(&self, group: u32) -> impl Iterator<Item = MountId> + '_ {
        let group = self.all.get(&group).into_iter();
        group.flat_map(|group| group.members.iter().copied())
    }

    pub(super) fn slaves(&self, group: u32) -> impl Iterator<Item = MountId> + '_ {
        let group = self.all.get(&group).into_iter();
        group.flat_map(|group| group.slaves.iter().copied())
    }

    /// The mount `id` is of other groups: `was` and `is` are the one it is in and the one it is
    /// a slave of.
    pub(super) fn moved(
        &mut self,
        id: MountId,
        was: (Option<u32>, Option<u32>),
        is: (Option<u32>, Option<u32>),
    ) {
        if let Some(group) = is.0 {
            self.all.entry(group).or_default().members.insert(id);
        }
        if let Some(master) = is.1 {
            self.all.entry(master).or_default().slaves.insert(id);
        }
        if let Some(left) = was.0.filter(|_| was.0 != is.0) {
            if let Some(group) = self.all.get_mut(&left) {
                group.members.remove(&id);
            }
            self.forget_empty(left);
        }
        if let Some(left) = was.1.filter(|_| was.1 != is.1) {
            if let Some(group) = self.all.get_mut(&left) {
                group.slaves.remove(&id);
            }
            self.forget_empty(left);
        }
    }

    fn forget_empty(&mut self, number: u32) {
        let empty = |group: &Group| group.members.is_empty() && group.slaves.is_empty();
        if self.all.get(&number).is_some_and(empty) {
            self.all.remove(&number);
            self.free.insert(number);
        }
    }
}
