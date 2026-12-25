//! The user and groups a process runs as: `setuid`, `setgid`, their `re` and `res` forms,
//! `getresuid`, `getresgid`, and `setgroups`, with the rules of Linux `kernel/sys.c`.
//!
//! The ids belong to the process, not to one thread: libc applies a change to every thread
//! anyway, and the second thread's call finds it already made.

use super::{Cx, SysResult};
use crate::abi::Errno;
use crate::task::Groups;

/// The real, effective, and saved id of a user or of a group.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Ids {
    real: u32,
    effective: u32,
    saved: u32,
}

impl Ids {
    fn has(self, id: u32) -> bool {
        id == self.real || id == self.effective || id == self.saved
    }

    /// `setuid` and `setgid`: with the right to, all three; without, the effective id alone,
    /// and only to the real or the saved one.
    fn set(self, id: Option<u32>, privileged: bool) -> Result<Self, Errno> {
        let id = id.ok_or(Errno::EINVAL)?;
        if privileged {
            Ok(Self {
                real: id,
                effective: id,
                saved: id,
            })
        } else if id == self.real || id == self.saved {
            Ok(Self {
                effective: id,
                ..self
            })
        } else {
            Err(Errno::EPERM)
        }
    }

    /// `setreuid` and `setregid`: `None` keeps an id. The saved id follows the effective one
    /// when the real id is set or the effective id becomes other than the old real id.
    fn set_re(
        self,
        real: Option<u32>,
        effective: Option<u32>,
        privileged: bool,
    ) -> Result<Self, Errno> {
        let mut new = self;
        if let Some(id) = real {
            if !privileged && id != self.real && id != self.effective {
                return Err(Errno::EPERM);
            }
            new.real = id;
        }
        if let Some(id) = effective {
            if !privileged && !self.has(id) {
                return Err(Errno::EPERM);
            }
            new.effective = id;
        }
        if real.is_some() || effective.is_some_and(|id| id != self.real) {
            new.saved = new.effective;
        }
        Ok(new)
    }

    /// `setresuid` and `setresgid`: `None` keeps an id; without the right to, each new id is
    /// one of the three it has.
    fn set_res(self, ids: [Option<u32>; 3], privileged: bool) -> Result<Self, Errno> {
        if !privileged && ids.iter().flatten().any(|id| !self.has(*id)) {
            return Err(Errno::EPERM);
        }
        let [real, effective, saved] = ids;
        Ok(Self {
            real: real.unwrap_or(self.real),
            effective: effective.unwrap_or(self.effective),
            saved: saved.unwrap_or(self.saved),
        })
    }
}

/// How a call changes the three ids, given whether the caller is root.
type Change<'a> = &'a dyn Fn(Ids, bool) -> Result<Ids, Errno>;

impl Cx<'_> {
    fn change_user(&mut self, change: Change<'_>) -> SysResult {
        let cred = &mut self.proc_mut().cred;
        let old = Ids {
            real: cred.ruid,
            effective: cred.uid,
            saved: cred.suid,
        };
        let new = change(old, cred.is_root())?;
        (cred.ruid, cred.uid, cred.suid) = (new.real, new.effective, new.saved);
        Ok(0)
    }

    fn change_group(&mut self, change: Change<'_>) -> SysResult {
        let cred = &mut self.proc_mut().cred;
        let old = Ids {
            real: cred.rgid,
            effective: cred.gid,
            saved: cred.sgid,
        };
        let new = change(old, cred.is_root())?;
        (cred.rgid, cred.gid, cred.sgid) = (new.real, new.effective, new.saved);
        Ok(0)
    }

    pub(super) fn setuid(&mut self, uid: Option<u32>) -> SysResult {
        self.change_user(&|ids, root| ids.set(uid, root))
    }

    pub(super) fn setgid(&mut self, gid: Option<u32>) -> SysResult {
        self.change_group(&|ids, root| ids.set(gid, root))
    }

    pub(super) fn setreuid(&mut self, real: Option<u32>, effective: Option<u32>) -> SysResult {
        self.change_user(&|ids, root| ids.set_re(real, effective, root))
    }

    pub(super) fn setregid(&mut self, real: Option<u32>, effective: Option<u32>) -> SysResult {
        self.change_group(&|ids, root| ids.set_re(real, effective, root))
    }

    pub(super) fn setresuid(&mut self, ids: [Option<u32>; 3]) -> SysResult {
        self.change_user(&|old, root| old.set_res(ids, root))
    }

    pub(super) fn setresgid(&mut self, ids: [Option<u32>; 3]) -> SysResult {
        self.change_group(&|old, root| old.set_res(ids, root))
    }

    pub(super) fn getresuid(&mut self, out: [&mut [u8]; 3]) -> SysResult {
        let cred = self.cred();
        put(out, [cred.ruid, cred.uid, cred.suid])
    }

    pub(super) fn getresgid(&mut self, out: [&mut [u8]; 3]) -> SysResult {
        let cred = self.cred();
        put(out, [cred.rgid, cred.gid, cred.sgid])
    }

    /// Replaces the supplementary groups, which only root may do. More than [`Groups::MAX`]
    /// is `EINVAL`, as more than `NGROUPS_MAX` is on Linux; the limit here is lower.
    pub(super) fn setgroups(&mut self, size: i32, list: &[u8]) -> SysResult {
        if !self.cred().is_root() {
            return Err(Errno::EPERM);
        }
        let ids = list
            .chunks_exact(4)
            .map(|id| u32::from_le_bytes(id.try_into().expect("four bytes")));
        let groups = usize::try_from(size)
            .ok()
            .and_then(|_| Groups::new(ids))
            .ok_or(Errno::EINVAL)?;
        self.proc_mut().cred.groups = groups;
        Ok(0)
    }
}

fn put(out: [&mut [u8]; 3], ids: [u32; 3]) -> SysResult {
    for (out, id) in out.into_iter().zip(ids) {
        out.copy_from_slice(&id.to_le_bytes());
    }
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    const USER: Ids = Ids {
        real: 1000,
        effective: 1000,
        saved: 1000,
    };
    const ROOT: Ids = Ids {
        real: 0,
        effective: 0,
        saved: 0,
    };

    fn ids(real: u32, effective: u32, saved: u32) -> Ids {
        Ids {
            real,
            effective,
            saved,
        }
    }

    #[test]
    fn root_sets_all_three_and_a_user_only_moves_among_its_own() {
        assert_eq!(ROOT.set(Some(7), true), Ok(ids(7, 7, 7)));
        assert_eq!(USER.set(Some(0), false), Err(Errno::EPERM));
        assert_eq!(USER.set(None, false), Err(Errno::EINVAL));
        let dropped = ids(1000, 1000, 0);
        assert_eq!(dropped.set(Some(0), false), Ok(ids(1000, 0, 0)));
    }

    #[test]
    fn setting_the_real_id_makes_the_saved_id_the_effective_one() {
        let swapped = ids(1000, 0, 0).set_re(Some(0), Some(1000), false);
        assert_eq!(swapped, Ok(ids(0, 1000, 1000)));
        assert_eq!(
            ids(1000, 0, 0).set_re(None, Some(1000), false),
            Ok(ids(1000, 1000, 0)),
            "the old real id as the effective one keeps the saved id"
        );
        assert_eq!(ROOT.set_re(None, Some(5), true), Ok(ids(0, 5, 5)));
        assert_eq!(USER.set_re(Some(1), None, false), Err(Errno::EPERM));
        assert_eq!(
            ids(1000, 2, 3).set_re(Some(3), None, false),
            Err(Errno::EPERM)
        );
    }

    #[test]
    fn the_three_ids_are_set_apart_and_a_user_stays_within_them() {
        assert_eq!(
            ROOT.set_res([Some(1), Some(2), Some(3)], true),
            Ok(ids(1, 2, 3))
        );
        assert_eq!(
            ids(1, 2, 3).set_res([Some(3), None, Some(1)], false),
            Ok(ids(3, 2, 1))
        );
        assert_eq!(
            ids(1, 2, 3).set_res([None, Some(4), None], false),
            Err(Errno::EPERM)
        );
        assert_eq!(USER.set_res([None; 3], false), Ok(USER));
    }
}
