//! Leases (`F_SETLEASE`): the holder of one is told by a signal when another open of the file
//! would conflict, and that open waits until the holder gives the lease up or the time for it
//! (`/proc/sys/fs/lease-break-time`) is over.

use std::rc::{Rc, Weak};

use super::{Cx, SysResult};
use crate::abi::{Errno, Fd, Timespec};
use crate::file::{FileKind, OpenFile};
use crate::task::caps::cap;
use crate::task::settings::Setting;
use crate::vfs::{InodeId, Vnode};
use crate::wait::WaitKey;

/// What a lease is: `F_RDLCK`, `F_WRLCK`, or with `F_UNLCK` that there is none.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Kind {
    Read = 0,
    Write = 1,
    None = 2,
}

/// The lease an open file has.
#[derive(Debug)]
pub(crate) struct Lease {
    file: Weak<OpenFile>,
    pub(crate) inode: InodeId,
    kind: Kind,
    /// What it is to become for an open that waits, and when that is done for the holder; no
    /// time is never.
    breaking: Option<(Kind, Option<Timespec>)>,
}

impl Lease {
    pub(crate) fn is_of_open_file(&self) -> bool {
        self.file.strong_count() > 0
    }
}

impl Cx<'_> {
    pub(super) fn get_lease(&self, file: &Rc<OpenFile>) -> i64 {
        let kind = self
            .lease_at(file)
            .map_or(Kind::None, |at| match &self.vfs.leases[at] {
                Lease {
                    breaking: Some((to, _)),
                    ..
                } => *to,
                lease => lease.kind,
            });
        kind as i64
    }

    fn lease_at(&self, file: &Rc<OpenFile>) -> Option<usize> {
        let of = Rc::as_ptr(file);
        let mut leases = self.vfs.leases.iter();
        leases.position(|lease| lease.file.as_ptr() == of)
    }

    pub(super) fn set_lease(&mut self, fd: Fd, file: &Rc<OpenFile>, kind: i32) -> SysResult {
        let kind = match kind {
            0 => Kind::Read,
            1 => Kind::Write,
            2 => Kind::None,
            _ => return Err(Errno::EINVAL),
        };
        let FileKind::Regular(id) = file.kind else {
            return Err(Errno::EINVAL);
        };
        let cred = self.fs_cred();
        if cred.uid != self.vfs.inode_attr(id).uid && !cred.can(cap::LEASE) {
            return Err(Errno::EACCES);
        }
        let inode = self.vfs.canon(id);
        self.end_overdue_leases(self.host.monotonic());
        let held = self.lease_at(file);
        if kind == Kind::None {
            self.vfs.leases.remove(held.ok_or(Errno::EAGAIN)?);
            self.woken.push(WaitKey::Lock(Vnode::Inode(inode)));
            return Ok(0);
        }
        let conflicts = self.vfs.leases.iter().any(|lease| {
            let others =
                lease.inode == inode && !std::ptr::eq(lease.file.as_ptr(), Rc::as_ptr(file));
            others && (kind == Kind::Write || lease.kind == Kind::Write || lease.breaking.is_some())
        });
        if conflicts || self.opened_against(file, inode, kind) {
            return Err(Errno::EAGAIN);
        }
        match held {
            Some(at) => {
                let lease = &mut self.vfs.leases[at];
                // The open that waits conflicts with anything but what it asked for.
                if lease.breaking.is_some_and(|(to, _)| to != kind) {
                    return Err(Errno::EAGAIN);
                }
                lease.kind = kind;
                lease.breaking = None;
                self.woken.push(WaitKey::Lock(Vnode::Inode(inode)));
            }
            None => {
                self.vfs.leases.push(Lease {
                    file: Rc::downgrade(file),
                    inode,
                    kind,
                    breaking: None,
                });
                if self.owner(file).is_none_or(|owner| owner.to == 0) {
                    let me = self.pid.as_u32().cast_signed();
                    self.set_owner(fd, file, me, false);
                }
            }
        }
        Ok(0)
    }

    /// Makes the leases whose holders took too long what they were to become.
    fn end_overdue_leases(&mut self, now: Timespec) {
        self.vfs.leases.retain_mut(|lease| match lease.breaking {
            Some((to, Some(at))) if at <= now => {
                lease.kind = to;
                lease.breaking = None;
                to != Kind::None
            }
            _ => true,
        });
    }

    /// Whether the file is open in a way a new lease of `kind` conflicts with: for writing
    /// against a read lease, and by anything but `file` against a write lease.
    fn opened_against(&self, file: &Rc<OpenFile>, inode: InodeId, kind: Kind) -> bool {
        let mut opened = self
            .tasks
            .processes()
            .flat_map(|process| process.fds.entries())
            .map(|(_, entry)| entry.file);
        opened.any(|other| {
            let FileKind::Regular(id) = other.kind else {
                return false;
            };
            self.vfs.canon(id) == inode
                && match kind {
                    Kind::Write => !Rc::ptr_eq(&other, file),
                    Kind::Read | Kind::None => other.access().writable(),
                }
        })
    }

    /// Breaks the leases that an open of `id` conflicts with, telling their holders. With
    /// `Some`, the open waits for that key: a holder has not given its lease up yet.
    pub(super) fn break_leases(
        &mut self,
        id: InodeId,
        writes: bool,
        nonblock: bool,
    ) -> Result<Option<WaitKey>, Errno> {
        if self.vfs.leases.is_empty() {
            return Ok(None);
        }
        let inode = self.vfs.canon(id);
        let now = self.host.monotonic();
        let to = if writes { Kind::None } else { Kind::Read };
        let until = match self.setting(Setting::LeaseBreakTime) {
            0 => None,
            seconds => Some(crate::time::add(
                now,
                Timespec {
                    tv_sec: seconds.cast_signed(),
                    tv_nsec: 0,
                },
            )),
        };
        self.end_overdue_leases(now);
        let mut told = Vec::new();
        let mut waits = None;
        for lease in &mut self.vfs.leases {
            if lease.inode != inode || lease.kind == Kind::Read && !writes {
                continue;
            }
            let at = match lease.breaking {
                Some((already, at)) if already == Kind::None || already == to => at,
                _ => {
                    lease.breaking = Some((to, until));
                    told.push(lease.file.clone());
                    until
                }
            };
            let first = waits.flatten().into_iter().chain(at).min();
            waits = Some(first);
        }
        for file in told {
            let owners = self.vfs.owners.iter();
            let owner = owners
                .clone()
                .find(|owner| owner.file.ptr_eq(&file))
                .cloned();
            if let Some(owner) = owner {
                self.sys().tell(&owner, crate::task::control::News::Message);
            }
        }
        let Some(until) = waits else {
            return Ok(None);
        };
        if nonblock {
            return Err(Errno::EAGAIN);
        }
        self.state.deadline = until;
        Ok(Some(WaitKey::Lock(Vnode::Inode(inode))))
    }
}
