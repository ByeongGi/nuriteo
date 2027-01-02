//! POSIX record locks (`fcntl` `F_SETLK`): byte ranges of an inode locked by a process; and
//! `flock` locks: a whole inode locked by an open file description.
//!
//! A process owns its locks, not a descriptor: one process's locks never conflict with each
//! other, a new lock replaces what the process held on the same bytes, and closing any
//! descriptor of the file drops every lock the process has on it. A spawned child has none.
//!
//! A record lock taken with `F_OFD_SETLK` is the same but for its owner, an open file
//! description: it conflicts with the locks of every other owner, the process that took it
//! included, and goes when the description's last descriptor closes.
//!
//! What is in no filesystem, a pipe or a socket, is locked as a file is.
//!
//! An open file description owns its `flock` lock: the descriptors `dup` and `fork` make
//! share it, and it goes when the last of them closes. The two kinds do not see each other.

use std::collections::BTreeMap;

use super::Vnode;
use crate::task::Pid;

/// How a range is locked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LockKind {
    /// `F_RDLCK`: any number of processes may hold it together.
    Read,
    /// `F_WRLCK`: excludes every other process.
    Write,
}

/// Bytes `start..end` of a file; a range to the end of the file, however it grows, ends at
/// [`Span::OPEN`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Span {
    pub(crate) start: u64,
    pub(crate) end: u64,
}

impl Span {
    /// The end of a range with no end.
    pub(crate) const OPEN: u64 = u64::MAX;

    fn overlaps(self, other: Self) -> bool {
        self.start < other.end && other.start < self.end
    }
}

/// Who holds a record lock.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Owner {
    /// `F_SETLK`: the process.
    Process(Pid),
    /// `F_OFD_SETLK`: the open file description.
    Description(Description),
}

impl From<Pid> for Owner {
    fn from(pid: Pid) -> Self {
        Self::Process(pid)
    }
}

/// One lock an owner holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Held {
    pub(crate) owner: Owner,
    pub(crate) kind: LockKind,
    pub(crate) span: Span,
}

/// The locks of every file, and which process each waiting `F_SETLKW` waits for.
#[derive(Debug, Default)]
pub(crate) struct Locks {
    files: BTreeMap<Vnode, Vec<Held>>,
    /// A process blocked in `F_SETLKW` and the owner of the lock in its way.
    waiting: BTreeMap<Pid, Pid>,
    /// The `flock` locks of each file, by the description that holds them.
    whole: BTreeMap<Vnode, Vec<(Description, LockKind)>>,
}

/// What names an open file description while it is open.
pub(crate) type Description = usize;

impl Locks {
    /// The first lock of another process that stops `owner` from locking `span` as `kind`.
    pub(crate) fn conflict(
        &self,
        node: Vnode,
        owner: impl Into<Owner>,
        kind: LockKind,
        span: Span,
    ) -> Option<Held> {
        let owner = owner.into();
        self.files.get(&node)?.iter().copied().find(|held| {
            held.owner != owner
                && held.span.overlaps(span)
                && (kind == LockKind::Write || held.kind == LockKind::Write)
        })
    }

    /// Makes `span` what `kind` says for `owner`: locked that way, or unlocked for `None`. What
    /// the owner held on those bytes is replaced; neighbours of the same kind are joined.
    /// Returns whether another process may now be able to lock bytes it could not.
    pub(crate) fn set(
        &mut self,
        node: Vnode,
        owner: impl Into<Owner>,
        kind: Option<LockKind>,
        span: Span,
    ) -> bool {
        let owner = owner.into();
        let held = self.files.entry(node).or_default();
        let mut loosened = false;
        let mut kept = Vec::with_capacity(held.len() + 2);
        for lock in held.drain(..) {
            if lock.owner != owner || !lock.span.overlaps(span) {
                kept.push(lock);
                continue;
            }
            loosened |= kind != Some(lock.kind) && kind != Some(LockKind::Write);
            if lock.span.start < span.start {
                kept.push(Held {
                    span: Span {
                        start: lock.span.start,
                        end: span.start,
                    },
                    ..lock
                });
            }
            if span.end < lock.span.end {
                kept.push(Held {
                    span: Span {
                        start: span.end,
                        end: lock.span.end,
                    },
                    ..lock
                });
            }
        }
        if let Some(kind) = kind {
            let mut joined = span;
            kept.retain(|lock| {
                let touches = lock.owner == owner
                    && lock.kind == kind
                    && (lock.span.end == joined.start || lock.span.start == joined.end);
                if touches {
                    joined.start = joined.start.min(lock.span.start);
                    joined.end = joined.end.max(lock.span.end);
                }
                !touches
            });
            kept.push(Held {
                owner,
                kind,
                span: joined,
            });
        }
        kept.sort_by_key(|lock| (lock.span.start, lock.owner));
        if kept.is_empty() {
            self.files.remove(&node);
        } else {
            *held = kept;
        }
        loosened
    }

    /// Whether a description other than `owner` holds a `flock` lock that stops `kind`.
    pub(crate) fn flock_conflict(&self, node: Vnode, owner: Description, kind: LockKind) -> bool {
        self.whole.get(&node).is_some_and(|held| {
            held.iter().any(|(other, theirs)| {
                *other != owner && (kind == LockKind::Write || *theirs == LockKind::Write)
            })
        })
    }

    /// Makes `owner`'s `flock` lock on `node` what `kind` says, or none. Returns whether a
    /// description that waits may now be able to lock.
    pub(crate) fn flock(
        &mut self,
        node: Vnode,
        owner: Description,
        kind: Option<LockKind>,
    ) -> bool {
        let held = self.whole.entry(node).or_default();
        let before = held
            .iter()
            .find(|(other, _)| *other == owner)
            .map(|(_, kind)| *kind);
        held.retain(|(other, _)| *other != owner);
        if let Some(kind) = kind {
            held.push((owner, kind));
        }
        if held.is_empty() {
            self.whole.remove(&node);
        }
        before.is_some() && before != kind && kind != Some(LockKind::Write)
    }

    /// Drops every lock `owner` has on `node`, as closing one of its descriptors does. Returns
    /// whether there was one.
    pub(crate) fn release(&mut self, node: Vnode, owner: impl Into<Owner>) -> bool {
        let owner = owner.into();
        let Some(held) = self.files.get_mut(&node) else {
            return false;
        };
        let before = held.len();
        held.retain(|lock| lock.owner != owner);
        let dropped = held.len() != before;
        if held.is_empty() {
            self.files.remove(&node);
        }
        dropped
    }

    /// Drops everything of a process that ended; returns the files it had locks on.
    pub(crate) fn release_owner(&mut self, owner: Pid) -> Vec<Vnode> {
        self.waiting.remove(&owner);
        let owner = Owner::Process(owner);
        let mut freed = Vec::new();
        self.files.retain(|node, held| {
            let before = held.len();
            held.retain(|lock| lock.owner != owner);
            if held.len() != before {
                freed.push(*node);
            }
            !held.is_empty()
        });
        freed
    }

    /// Whether `owner` waiting for `blocker` would close a cycle of processes that each wait
    /// for the next: the deadlock `F_SETLKW` refuses with `EDEADLK`.
    pub(crate) fn would_deadlock(&self, owner: Pid, blocker: Pid) -> bool {
        let mut at = blocker;
        for _ in 0..self.waiting.len() {
            match self.waiting.get(&at) {
                Some(next) if *next == owner => return true,
                Some(next) => at = *next,
                None => return false,
            }
        }
        false
    }

    /// Records that `owner` waits for `blocker`, or with `None` that it waits no more.
    pub(crate) fn wait_for(&mut self, owner: Pid, blocker: Option<Pid>) {
        match blocker {
            Some(blocker) => self.waiting.insert(owner, blocker),
            None => self.waiting.remove(&owner),
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vfs::{InodeId, MountId};
    use system_storage::Ino;

    fn pids() -> (Pid, Pid) {
        (Pid::new(10), Pid::new(11))
    }

    fn span(start: u64, end: u64) -> Span {
        Span { start, end }
    }

    fn file() -> Vnode {
        Vnode::Inode(InodeId {
            mount: MountId(0),
            ino: Ino(7),
        })
    }

    #[test]
    fn readers_share_and_a_writer_excludes() {
        let (a, b) = pids();
        let mut locks = Locks::default();
        locks.set(file(), a, Some(LockKind::Read), span(0, 10));
        assert_eq!(locks.conflict(file(), b, LockKind::Read, span(5, 6)), None);
        let found = locks.conflict(file(), b, LockKind::Write, span(9, 20));
        assert_eq!(
            found.map(|held| (held.owner, held.span)),
            Some((Owner::Process(a), span(0, 10)))
        );
        assert_eq!(
            locks.conflict(file(), b, LockKind::Write, span(10, 20)),
            None
        );
        assert_eq!(
            locks.conflict(file(), a, LockKind::Write, span(0, 10)),
            None
        );
    }

    #[test]
    fn a_new_lock_splits_and_joins_the_owners_ranges() {
        let (a, b) = pids();
        let mut locks = Locks::default();
        locks.set(file(), a, Some(LockKind::Write), span(0, 100));
        assert!(locks.set(file(), a, None, span(40, 60)));
        assert_eq!(
            locks.conflict(file(), b, LockKind::Read, span(40, 60)),
            None
        );
        assert!(
            locks
                .conflict(file(), b, LockKind::Read, span(39, 41))
                .is_some()
        );
        assert!(
            locks
                .conflict(file(), b, LockKind::Read, span(59, 61))
                .is_some()
        );
        assert!(!locks.set(file(), a, Some(LockKind::Write), span(40, 60)));
        assert_eq!(
            locks.files[&file()],
            [Held {
                owner: Owner::Process(a),
                kind: LockKind::Write,
                span: span(0, 100)
            }]
        );
        assert!(locks.set(file(), a, Some(LockKind::Read), span(0, Span::OPEN)));
        assert_eq!(locks.files[&file()].len(), 1);
    }

    #[test]
    fn release_drops_a_processs_locks_and_a_cycle_is_a_deadlock() {
        let (a, b) = pids();
        let mut locks = Locks::default();
        locks.set(file(), a, Some(LockKind::Write), span(0, 1));
        locks.set(file(), b, Some(LockKind::Write), span(1, 2));
        locks.wait_for(a, Some(b));
        assert!(locks.would_deadlock(b, a));
        assert!(!locks.would_deadlock(a, b));
        assert!(locks.release(file(), a));
        assert!(!locks.release(file(), a));
        assert_eq!(locks.release_owner(b), [file()]);
        assert!(locks.files.is_empty());
    }
}
