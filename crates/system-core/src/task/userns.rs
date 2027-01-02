//! User namespaces: what the ids of users and groups mean, and where capabilities count.
//!
//! The kernel keeps every id as the one the namespace from boot knows it by, in credentials,
//! on files and on everything else that has an owner. A namespace made since has two maps,
//! written once through `/proc/<pid>/uid_map` and `gid_map`, between those ids and the ones
//! its processes name; an id goes through them where a call brings it in or takes it out. An
//! id with no place in the map is shown as [`OVERFLOW`].
//!
//! A capability counts against what belongs to the user namespace of the process that has it,
//! or to one made under it. What the kernel has only one of belongs to the one from boot.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use crate::abi::Errno;
use crate::task::settings::{INT, Setting, Settings};
use crate::vfs::NsKind;

/// `/proc/sys/kernel/overflowuid` and `overflowgid`: who an id that is not mapped is shown as.
pub(crate) const OVERFLOW: u32 = 65534;

/// How deep user namespaces nest: a namespace at this depth has none under it.
const MAX_LEVEL: u32 = 32;

/// The most lines a map takes, as Linux `UID_GID_MAP_MAX_EXTENTS`.
const MAX_EXTENTS: usize = 340;

/// A run of ids: `count` from `inside` in the namespace are those from `outside`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Extent {
    pub(crate) inside: u32,
    pub(crate) outside: u32,
    pub(crate) count: u32,
}

/// Which of the two maps.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum IdKind {
    User,
    Group,
}

/// The map of one kind of id; empty until it is written.
#[derive(Debug, Default)]
pub(crate) struct IdMap(RefCell<Vec<Extent>>);

impl IdMap {
    fn is_written(&self) -> bool {
        !self.0.borrow().is_empty()
    }

    fn translate(&self, id: u32, from: fn(&Extent) -> u32, to: fn(&Extent) -> u32) -> Option<u32> {
        self.0.borrow().iter().find_map(|extent| {
            let at = id.checked_sub(from(extent))?;
            (at < extent.count).then(|| to(extent) + at)
        })
    }
}

/// A user namespace made since boot.
#[derive(Debug)]
pub(crate) struct UserNs {
    pub(crate) ino: u64,
    parent: UserNsRef,
    level: u32,
    /// The effective user that made it, who has every capability in it from outside.
    owner: u32,
    uids: IdMap,
    gids: IdMap,
    /// Whether `setgroups` may be called in it, as `/proc/<pid>/setgroups` says.
    setgroups: Cell<bool>,
    /// What `/proc/sys/user` shows in it: limits on what its users have, and those of the
    /// namespaces under it. There is none at first, besides those of the namespaces above.
    limits: Settings,
}

/// Whom something that is limited counts against: a user in its namespace, and for each
/// namespace above the user that made the one under it, as Linux `inc_ucount`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Charge {
    ns: UserNsRef,
    uid: u32,
}

impl Charge {
    pub(crate) fn of(cred: &crate::task::Cred) -> Self {
        Self {
            ns: cred.user_ns.clone(),
            uid: cred.uid,
        }
    }

    fn levels(&self) -> impl Iterator<Item = Self> {
        std::iter::successors(Some(self.clone()), |at| {
            Some(Self {
                ns: at.ns.parent()?.clone(),
                uid: at.ns.owner(),
            })
        })
    }

    /// Whether one more may be had where as many of `setting` are `held` by each: no more than
    /// the limit of each namespace, of which `system` has those of the one from boot.
    pub(crate) fn has_room(
        &self,
        setting: Setting,
        system: &Settings,
        held: &[(Self, usize)],
    ) -> bool {
        self.levels().all(|level| {
            let theirs = held
                .iter()
                .filter(|(by, _)| by.levels().any(|at| at == level));
            let count: usize = theirs.map(|(_, count)| count).sum();
            (count as u64) < level.ns.limit(setting, system)
        })
    }

    /// The least of the limits that hold.
    pub(crate) fn least(&self, setting: Setting, system: &Settings) -> u64 {
        let limits = self.levels().map(|level| level.ns.limit(setting, system));
        limits.min().unwrap_or(0)
    }
}

/// A user namespace; `None` is the one there is from boot.
#[derive(Debug, Clone, Default)]
pub(crate) struct UserNsRef(Option<Rc<UserNs>>);

impl PartialEq for UserNsRef {
    fn eq(&self, other: &Self) -> bool {
        self.ino() == other.ino()
    }
}

impl Eq for UserNsRef {}

impl UserNsRef {
    pub(crate) const BOOT: Self = Self(None);

    /// What the namespace allows of `setting`; `system` has it for the one from boot.
    pub(crate) fn limit(&self, setting: Setting, system: &Settings) -> u64 {
        match &self.0 {
            None => system.get(setting),
            Some(ns) => ns.limits.given(setting).unwrap_or(INT),
        }
    }

    pub(crate) fn set_limit(&self, setting: Setting, system: &Settings, value: u64) {
        match &self.0 {
            None => system.set(setting, value),
            Some(ns) => ns.limits.set(setting, value),
        }
    }

    pub(crate) fn is_boot(&self) -> bool {
        self.0.is_none()
    }

    pub(crate) fn ino(&self) -> u64 {
        self.0
            .as_ref()
            .map_or_else(|| NsKind::User.boot_ino(), |ns| ns.ino)
    }

    /// The namespace it was made in; `None` for the one from boot.
    pub(crate) fn parent(&self) -> Option<&Self> {
        self.0.as_ref().map(|ns| &ns.parent)
    }

    /// The user who made it, by the kernel's number.
    pub(crate) fn owner(&self) -> u32 {
        self.0.as_ref().map_or(0, |ns| ns.owner)
    }

    /// For the table that counts them: whether anything still holds it.
    pub(crate) fn downgrade(&self) -> std::rc::Weak<UserNs> {
        self.0
            .as_ref()
            .map_or_else(std::rc::Weak::new, Rc::downgrade)
    }

    /// A new namespace under this one, made by the user `owner` of `group`.
    ///
    /// # Errors
    /// `ENOSPC` where namespaces are nested as deep as they go, and `EPERM` when this one has
    /// no name for who makes it.
    pub(crate) fn child(&self, ino: u64, owner: u32, group: u32) -> Result<Self, Errno> {
        let level = self.0.as_ref().map_or(0, |ns| ns.level) + 1;
        // Linux looks at the level of the one above, so there are one more than its 32.
        if level > MAX_LEVEL + 1 {
            return Err(Errno::ENOSPC);
        }
        if self.show(IdKind::User, owner).is_none() || self.show(IdKind::Group, group).is_none() {
            return Err(Errno::EPERM);
        }
        Ok(Self(Some(Rc::new(UserNs {
            ino,
            parent: self.clone(),
            level,
            owner,
            uids: IdMap::default(),
            gids: IdMap::default(),
            setgroups: Cell::new(self.may_setgroups()),
            limits: Settings::default(),
        }))))
    }

    fn map(&self, kind: IdKind) -> Option<&IdMap> {
        self.0.as_ref().map(|ns| match kind {
            IdKind::User => &ns.uids,
            IdKind::Group => &ns.gids,
        })
    }

    /// The kernel's number of the id that this namespace calls `id`.
    pub(crate) fn known(&self, kind: IdKind, id: u32) -> Option<u32> {
        if id == u32::MAX {
            return None;
        }
        match self.map(kind) {
            None => Some(id),
            Some(map) => map.translate(id, |extent| extent.inside, |extent| extent.outside),
        }
    }

    /// What this namespace calls the id the kernel numbers `id`; `None` when it has no name
    /// for it.
    pub(crate) fn show(&self, kind: IdKind, id: u32) -> Option<u32> {
        match self.map(kind) {
            None => Some(id),
            Some(map) => map.translate(id, |extent| extent.outside, |extent| extent.inside),
        }
    }

    /// [`Self::show`] for an answer that always has an id in it.
    pub(crate) fn uid(&self, id: u32) -> u32 {
        self.show(IdKind::User, id).unwrap_or(OVERFLOW)
    }

    /// [`Self::uid`] for a group.
    pub(crate) fn gid(&self, id: u32) -> u32 {
        self.show(IdKind::Group, id).unwrap_or(OVERFLOW)
    }

    /// Whether the user the kernel numbers `id` is root here or in a namespace above.
    pub(crate) fn has_root(&self, id: u32) -> bool {
        let mut at = Some(self);
        while let Some(ns) = at {
            if ns.show(IdKind::User, id) == Some(0) {
                return true;
            }
            at = ns.parent();
        }
        false
    }

    /// Whether this is `other` or one `other` was made under.
    pub(crate) fn holds(&self, other: &Self) -> bool {
        let mut at = Some(other);
        while let Some(ns) = at {
            if ns == self {
                return true;
            }
            at = ns.parent();
        }
        false
    }

    /// Whether `setgroups` may be called: not before there are groups to name, and not once it
    /// was denied.
    pub(crate) fn may_setgroups(&self) -> bool {
        self.0.as_ref().is_none_or(|ns| ns.setgroups.get())
    }

    /// Whether the groups have names here, without which none can be given up either.
    pub(crate) fn has_groups(&self) -> bool {
        self.map(IdKind::Group).is_none_or(IdMap::is_written)
    }

    /// Writes `/proc/<pid>/setgroups`: `deny` only before the groups are mapped, and `allow`
    /// only while nobody denied it.
    pub(crate) fn set_setgroups(&self, text: &[u8]) -> Result<(), Errno> {
        let allow = match written(text)?.trim_ascii_end() {
            "allow" => true,
            "deny" => false,
            _ => return Err(Errno::EINVAL),
        };
        let Some(ns) = &self.0 else {
            return if allow { Ok(()) } else { Err(Errno::EPERM) };
        };
        let kept = ns.setgroups.get() == allow;
        if !kept && (allow || ns.gids.is_written()) {
            return Err(Errno::EPERM);
        }
        ns.setgroups.set(allow);
        Ok(())
    }

    /// The text of a map for a reader in `viewer`: the second column is the id as the reader
    /// knows it, or for a reader in this same namespace as the parent does.
    pub(crate) fn map_text(&self, kind: IdKind, viewer: &Self) -> String {
        let line = |inside: u32, outside: u32, count: u32| {
            format!("{inside:>10} {outside:>10} {count:>10}\n")
        };
        let Some(map) = self.map(kind) else {
            return line(0, 0, u32::MAX);
        };
        let seen_from = if viewer == self {
            self.parent().expect("only the one from boot has none")
        } else {
            viewer
        };
        map.0
            .borrow()
            .iter()
            .map(|extent| {
                let outside = seen_from.show(kind, extent.outside).unwrap_or(u32::MAX);
                line(extent.inside, outside, extent.count)
            })
            .collect()
    }

    /// Writes a map, as Linux `map_write`: once, whole, by someone in the namespace or in its
    /// parent. `writer` is the effective user of the one who writes, `writer_ns` the namespace
    /// it is in, and `able` whether it may set any id of the parent (`CAP_SETUID` or
    /// `CAP_SETGID` there). Without that it may map its own id alone, and its group only when
    /// `setgroups` was denied, which would let it out of a group that keeps it from something.
    pub(crate) fn write_map(
        &self,
        kind: IdKind,
        text: &[u8],
        writer: (u32, u32),
        writer_ns: &Self,
        able: bool,
    ) -> Result<(), Errno> {
        let Some(ns) = &self.0 else {
            return Err(Errno::EPERM);
        };
        let map = self.map(kind).expect("it was made");
        if map.is_written() {
            return Err(Errno::EPERM);
        }
        if writer_ns != self && *writer_ns != ns.parent {
            return Err(Errno::EPERM);
        }
        let asked = parse(text)?;
        if !able {
            let own = match kind {
                IdKind::User => writer.0,
                IdKind::Group => writer.1,
            };
            let one = matches!(asked[..], [Extent { outside, count: 1, .. }]
                if ns.parent.known(kind, outside) == Some(own));
            let may = one && writer.0 == ns.owner && (kind == IdKind::User || !ns.setgroups.get());
            if !may {
                return Err(Errno::EPERM);
            }
        }
        // Each run is kept by the kernel's numbers, and so has to be one run in the parent too.
        let mut kept = Vec::with_capacity(asked.len());
        for extent in asked {
            let last = extent.outside + (extent.count - 1);
            let first = ns.parent.known(kind, extent.outside).ok_or(Errno::EPERM)?;
            let end = ns.parent.known(kind, last).ok_or(Errno::EPERM)?;
            if end.checked_sub(first) != Some(extent.count - 1) {
                return Err(Errno::EPERM);
            }
            kept.push(Extent {
                outside: first,
                ..extent
            });
        }
        *map.0.borrow_mut() = kept;
        Ok(())
    }
}

/// What is written to a file of a namespace, which Linux reads as C does a string: up to the
/// first zero byte. runc writes its maps with the zero they end in.
pub(crate) fn written(data: &[u8]) -> Result<&str, Errno> {
    let text = data.split(|byte| *byte == 0).next().unwrap_or_default();
    std::str::from_utf8(text).map_err(|_| Errno::EINVAL)
}

/// Reads the lines of a map: three numbers each, in runs that share no id on either side.
fn parse(text: &[u8]) -> Result<Vec<Extent>, Errno> {
    let text = written(text)?;
    let mut extents: Vec<Extent> = Vec::new();
    for line in text.trim_end_matches('\n').split('\n') {
        let mut fields = line.split_ascii_whitespace().map(str::parse::<u32>);
        let mut next = || fields.next().and_then(Result::ok).ok_or(Errno::EINVAL);
        let extent = Extent {
            inside: next()?,
            outside: next()?,
            count: next()?,
        };
        if fields.next().is_some() {
            return Err(Errno::EINVAL);
        }
        let ends = |start: u32| {
            start
                .checked_add(extent.count)
                .filter(|_| start != u32::MAX)
        };
        if extent.count == 0 || ends(extent.inside).is_none() || ends(extent.outside).is_none() {
            return Err(Errno::EINVAL);
        }
        let apart = |a: u32, b: u32, other: &Extent| a >= b + other.count || b >= a + extent.count;
        let fits = extents.iter().all(|other| {
            apart(extent.inside, other.inside, other) && apart(extent.outside, other.outside, other)
        });
        if !fits || extents.len() == MAX_EXTENTS {
            return Err(Errno::EINVAL);
        }
        extents.push(extent);
    }
    Ok(extents)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn under(parent: &UserNsRef, owner: u32) -> UserNsRef {
        parent
            .child(7 + u64::from(owner), owner, owner)
            .expect("it may be made")
    }

    #[test]
    fn a_user_maps_itself_alone_and_its_group_only_without_setgroups() {
        let ns = under(&UserNsRef::BOOT, 1000);
        let boot = UserNsRef::BOOT;
        assert_eq!(ns.uid(1000), OVERFLOW, "nothing is mapped yet");
        let write = |kind, text: &[u8]| ns.write_map(kind, text, (1000, 1000), &boot, false);
        assert_eq!(write(IdKind::User, b"0 0 1"), Err(Errno::EPERM));
        assert_eq!(write(IdKind::User, b"0 1000 2"), Err(Errno::EPERM));
        assert_eq!(write(IdKind::User, b"0 1000 1\n"), Ok(()));
        assert_eq!(
            write(IdKind::User, b"0 1000 1\n"),
            Err(Errno::EPERM),
            "once"
        );
        assert_eq!((ns.uid(1000), ns.uid(0)), (0, OVERFLOW));
        assert_eq!(ns.known(IdKind::User, 0), Some(1000));
        assert_eq!(ns.known(IdKind::User, 1), None);
        assert_eq!(write(IdKind::Group, b"0 1000 1"), Err(Errno::EPERM));
        assert_eq!(ns.set_setgroups(b"deny\n"), Ok(()));
        assert_eq!(write(IdKind::Group, b"0 1000 1"), Ok(()));
        assert_eq!(ns.set_setgroups(b"allow"), Err(Errno::EPERM));
    }

    #[test]
    fn a_nested_map_goes_through_its_parents() {
        let boot = UserNsRef::BOOT;
        let outer = under(&boot, 0);
        outer
            .write_map(IdKind::User, b"0 100000 65536", (0, 0), &boot, true)
            .expect("root maps what it likes");
        outer
            .write_map(IdKind::Group, b"0 100000 65536", (0, 0), &boot, true)
            .expect("and groups");
        let inner = under(&outer, 100_000);
        let write =
            |text: &[u8]| inner.write_map(IdKind::User, text, (100_000, 100_000), &outer, true);
        assert_eq!(write(b"0 70000 1"), Err(Errno::EPERM), "not in the parent");
        assert_eq!(write(b"0 1000 10\n10 2000 10\n"), Ok(()));
        assert_eq!(inner.known(IdKind::User, 12), Some(102_002));
        assert_eq!(
            inner.map_text(IdKind::User, &inner),
            "         0       1000         10\n        10       2000         10\n"
        );
        assert_eq!(
            inner.map_text(IdKind::User, &boot),
            "         0     101000         10\n        10     102000         10\n"
        );
        assert!(boot.holds(&inner) && outer.holds(&inner) && !inner.holds(&outer));
    }

    #[test]
    fn a_map_is_whole_or_refused() {
        for bad in [
            &b""[..],
            b"0 1000",
            b"0 1000 0",
            b"0 1000 1 1",
            b"x 1000 1",
            b"0 4294967295 1",
            b"0 1000 10\n5 3000 10",
            b"0 1000 10\n50 1005 10",
        ] {
            assert_eq!(parse(bad), Err(Errno::EINVAL), "{bad:?}");
        }
    }

    #[test]
    fn namespaces_nest_thirty_three_deep() {
        let mut at = UserNsRef::BOOT;
        for _ in 0..=MAX_LEVEL {
            at = at.child(9, 0, 0).expect("not deep yet");
            at.write_map(
                IdKind::User,
                b"0 0 1",
                (0, 0),
                &at.parent().expect("made").clone(),
                true,
            )
            .expect("mapped");
            at.write_map(
                IdKind::Group,
                b"0 0 1",
                (0, 0),
                &at.parent().expect("made").clone(),
                true,
            )
            .expect("mapped");
        }
        assert_eq!(at.child(9, 0, 0).err(), Some(Errno::ENOSPC));
    }
}
