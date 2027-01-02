//! The user and groups a process runs as: `setuid`, `setgid`, their `re` and `res` forms,
//! `getresuid`, `getresgid`, and `setgroups`, with the rules of Linux `kernel/sys.c`.
//!
//! The ids belong to the process, not to one thread: libc applies a change to every thread
//! anyway, and the second thread's call finds it already made.

use super::{Cx, SysResult};
use crate::abi::Errno;
use crate::task::caps::{cap, secure};
use crate::task::signal::Signal;
use crate::task::userns::IdKind;
use crate::task::{Groups, TaskId};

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

/// Whether each id of `asked` that is not to stay is the one of `now`.
fn is_all(asked: [Option<u32>; 3], now: [u32; 3]) -> bool {
    asked
        .iter()
        .zip(now)
        .all(|(asked, now)| asked.is_none_or(|id| id == now))
}

/// How a call changes the three ids, given whether the caller is root.
type Change<'a> = &'a dyn Fn(Ids, bool) -> Result<Ids, Errno>;

impl Cx<'_> {
    /// The kernel's number of the user the caller names `uid`; `None`, for no change, is
    /// itself.
    ///
    /// # Errors
    /// `EINVAL` for an id its user namespace has no place for.
    pub(super) fn uid_in(&self, uid: Option<u32>) -> Result<Option<u32>, Errno> {
        let known = |id| self.cred().user_ns.known(IdKind::User, id);
        uid.map(|id| known(id).ok_or(Errno::EINVAL)).transpose()
    }

    /// [`Cx::uid_in`] for a group.
    pub(super) fn gid_in(&self, gid: Option<u32>) -> Result<Option<u32>, Errno> {
        let known = |id| self.cred().user_ns.known(IdKind::Group, id);
        gid.map(|id| known(id).ok_or(Errno::EINVAL)).transpose()
    }

    fn uids_in<const N: usize>(&self, ids: [Option<u32>; N]) -> Result<[Option<u32>; N], Errno> {
        let mut known = ids;
        for id in &mut known {
            *id = self.uid_in(*id)?;
        }
        Ok(known)
    }

    fn gids_in<const N: usize>(&self, ids: [Option<u32>; N]) -> Result<[Option<u32>; N], Errno> {
        let mut known = ids;
        for id in &mut known {
            *id = self.gid_in(*id)?;
        }
        Ok(known)
    }

    /// What the caller calls the user the kernel numbers `uid`.
    pub(super) fn uid_out(&self, uid: u32) -> u32 {
        self.cred().user_ns.uid(uid)
    }

    /// [`Cx::uid_out`] for a group.
    pub(super) fn gid_out(&self, gid: u32) -> u32 {
        self.cred().user_ns.gid(gid)
    }

    /// `setfsuid`: the previous filesystem user, whether or not `uid` could replace it. It
    /// can when it is one of the ids the process has, or with `CAP_SETUID`.
    pub(super) fn setfsuid(&mut self, uid: u32) -> SysResult {
        let asked = self.cred().user_ns.known(IdKind::User, uid);
        let cred = self.cred_mut();
        let old = cred.fsuid;
        if let Some(uid) = asked {
            let has = [cred.ruid, cred.uid, cred.suid, old].contains(&uid);
            if has || cred.can_here(cap::SETUID) {
                cred.fsuid = uid;
                let root = cred.root();
                cred.caps = (cred.caps).after_setfsuid(Some(old) == root, Some(uid) == root);
                if uid != old {
                    self.proc_mut().parent_death = None;
                }
            }
        }
        self.own_thread_rings();
        Ok(i64::from(self.uid_out(old)))
    }

    /// `setfsgid`, as [`Cx::setfsuid`] for the group.
    pub(super) fn setfsgid(&mut self, gid: u32) -> SysResult {
        let asked = self.cred().user_ns.known(IdKind::Group, gid);
        let cred = self.cred_mut();
        let old = cred.fsgid;
        if let Some(gid) = asked {
            let has = [cred.rgid, cred.gid, cred.sgid, old].contains(&gid);
            if has || cred.can_here(cap::SETGID) {
                cred.fsgid = gid;
                if gid != old {
                    self.proc_mut().parent_death = None;
                }
            }
        }
        self.own_thread_rings();
        Ok(i64::from(self.gid_out(old)))
    }

    fn change_user(&mut self, change: Change<'_>) -> SysResult {
        let cred = self.cred_mut();
        let old = Ids {
            real: cred.ruid,
            effective: cred.uid,
            saved: cred.suid,
        };
        let new = change(old, cred.can_here(cap::SETUID))?;
        (cred.ruid, cred.uid, cred.suid) = (new.real, new.effective, new.saved);
        let changed = (old.effective, cred.fsuid) != (new.effective, new.effective);
        cred.fsuid = new.effective;
        cred.caps = cred.caps.after_setuid(
            cred.root(),
            [old.real, old.effective, old.saved],
            [new.real, new.effective, new.saved],
        );
        if changed {
            self.proc_mut().parent_death = None;
        }
        self.own_thread_rings();
        Ok(0)
    }

    fn change_group(&mut self, change: Change<'_>) -> SysResult {
        let cred = self.cred_mut();
        let old = Ids {
            real: cred.rgid,
            effective: cred.gid,
            saved: cred.sgid,
        };
        let new = change(old, cred.can_here(cap::SETGID))?;
        (cred.rgid, cred.gid, cred.sgid) = (new.real, new.effective, new.saved);
        let changed = (old.effective, cred.fsgid) != (new.effective, new.effective);
        cred.fsgid = new.effective;
        // As Linux `commit_creds`: what it asked for as another is not for who it is now.
        if changed {
            self.proc_mut().parent_death = None;
        }
        self.own_thread_rings();
        Ok(0)
    }

    pub(super) fn setuid(&mut self, uid: Option<u32>) -> SysResult {
        let uid = self.uid_in(uid)?;
        self.change_user(&|ids, root| ids.set(uid, root))
    }

    pub(super) fn setgid(&mut self, gid: Option<u32>) -> SysResult {
        let gid = self.gid_in(gid)?;
        self.change_group(&|ids, root| ids.set(gid, root))
    }

    pub(super) fn setreuid(&mut self, real: Option<u32>, effective: Option<u32>) -> SysResult {
        let [real, effective] = self.uids_in([real, effective])?;
        self.change_user(&|ids, root| ids.set_re(real, effective, root))
    }

    pub(super) fn setregid(&mut self, real: Option<u32>, effective: Option<u32>) -> SysResult {
        let [real, effective] = self.gids_in([real, effective])?;
        self.change_group(&|ids, root| ids.set_re(real, effective, root))
    }

    pub(super) fn setresuid(&mut self, ids: [Option<u32>; 3]) -> SysResult {
        let ids = self.uids_in(ids)?;
        let cred = self.cred();
        // Where nothing changes, the filesystem id, which may be another, stays too.
        let now = [cred.ruid, cred.uid, cred.suid];
        if ids[1].is_none_or(|id| id == cred.fsuid) && is_all(ids, now) {
            return Ok(0);
        }
        self.change_user(&|old, root| old.set_res(ids, root))
    }

    pub(super) fn setresgid(&mut self, ids: [Option<u32>; 3]) -> SysResult {
        let ids = self.gids_in(ids)?;
        let cred = self.cred();
        let now = [cred.rgid, cred.gid, cred.sgid];
        if ids[1].is_none_or(|id| id == cred.fsgid) && is_all(ids, now) {
            return Ok(0);
        }
        self.change_group(&|old, root| old.set_res(ids, root))
    }

    pub(super) fn getresuid(&mut self, out: [&mut [u8]; 3]) -> SysResult {
        let cred = self.cred();
        put(
            out,
            [cred.ruid, cred.uid, cred.suid].map(|id| cred.user_ns.uid(id)),
        )
    }

    pub(super) fn getresgid(&mut self, out: [&mut [u8]; 3]) -> SysResult {
        let cred = self.cred();
        put(
            out,
            [cred.rgid, cred.gid, cred.sgid].map(|id| cred.user_ns.gid(id)),
        )
    }

    /// Replaces the supplementary groups, which only root may do, and in a user namespace
    /// only once it has groups and while `/proc/<pid>/setgroups` allows it. More than [`Groups::MAX`]
    /// is `EINVAL`, as more than `NGROUPS_MAX` is on Linux; the limit here is lower.
    pub(super) fn setgroups(&mut self, size: i32, list: &[u8]) -> SysResult {
        let users = self.cred().user_ns.clone();
        let may = users.has_groups() && users.may_setgroups();
        if !may || !self.cred().can_here(cap::SETGID) {
            return Err(Errno::EPERM);
        }
        let ids = list
            .chunks_exact(4)
            .map(|id| u32::from_le_bytes(id.try_into().expect("four bytes")))
            .map(|id| users.known(IdKind::Group, id).ok_or(Errno::EINVAL))
            .collect::<Result<Vec<u32>, Errno>>()?;
        let groups = usize::try_from(size)
            .ok()
            .and_then(|_| Groups::new(ids.into_iter()))
            .ok_or(Errno::EINVAL)?;
        self.cred_mut().groups = groups;
        Ok(0)
    }
}

const PR_TASK_PERF_EVENTS_DISABLE: i32 = 31;
const PR_TASK_PERF_EVENTS_ENABLE: i32 = 32;
const PR_SET_MM: i32 = 35;
const PR_SET_PDEATHSIG: i32 = 1;
const PR_GET_PDEATHSIG: i32 = 2;
const PR_GET_DUMPABLE: i32 = 3;
const PR_SET_DUMPABLE: i32 = 4;
const PR_GET_KEEPCAPS: i32 = 7;
const PR_SET_KEEPCAPS: i32 = 8;
const PR_CAPBSET_READ: i32 = 23;
const PR_CAPBSET_DROP: i32 = 24;
const PR_GET_SECCOMP: i32 = 21;
const PR_SET_SECCOMP: i32 = 22;
const PR_GET_TIMING: i32 = 13;
const PR_SET_TIMING: i32 = 14;
const PR_GET_SECUREBITS: i32 = 27;
const PR_SET_SECUREBITS: i32 = 28;
const PR_SET_TIMERSLACK: i32 = 29;
const PR_GET_TIMERSLACK: i32 = 30;
const PR_SET_THP_DISABLE: i32 = 41;
const PR_GET_THP_DISABLE: i32 = 42;
const PR_SET_CHILD_SUBREAPER: i32 = 36;
const PR_GET_CHILD_SUBREAPER: i32 = 37;
const PR_SET_NO_NEW_PRIVS: i32 = 38;
const PR_GET_NO_NEW_PRIVS: i32 = 39;
const PR_CAP_AMBIENT: i32 = 47;
const PR_RISCV_V_SET_CONTROL: i32 = 69;
const PR_RISCV_V_GET_CONTROL: i32 = 70;
const PR_CAP_AMBIENT_IS_SET: i64 = 1;
const PR_CAP_AMBIENT_RAISE: i64 = 2;
const PR_CAP_AMBIENT_LOWER: i64 = 3;
const PR_CAP_AMBIENT_CLEAR_ALL: i64 = 4;

/// The bit of the capability a `prctl` argument names.
fn cap_bit(raw: i64) -> Result<u64, Errno> {
    u32::try_from(raw)
        .ok()
        .filter(|cap| *cap <= cap::LAST)
        .map(|cap| 1 << cap)
        .ok_or(Errno::EINVAL)
}

impl Cx<'_> {
    /// `capget`: the effective, permitted and inheritable sets of a process.
    pub(super) fn capget(&mut self, pid: i32, out: &mut [u8]) -> SysResult {
        let caps = match pid {
            0 => self.cred().caps,
            pid => {
                let task = TaskId::from_raw(u32::try_from(pid).map_err(|_| Errno::EINVAL)?);
                self.tasks.cred(task).ok_or(Errno::ESRCH)?.caps
            }
        };
        for (out, set) in
            out.chunks_exact_mut(8)
                .zip([caps.effective, caps.permitted, caps.inheritable])
        {
            out.copy_from_slice(&set.to_le_bytes());
        }
        Ok(0)
    }

    /// `capset`: of the caller only, and only what gives nothing new.
    pub(super) fn capset(&mut self, pid: i32, sets: [i64; 3]) -> SysResult {
        if pid != 0 && pid.cast_unsigned() != self.task.as_u32() {
            return Err(Errno::EPERM);
        }
        let [effective, permitted, inheritable] = sets.map(i64::cast_unsigned);
        let cred = self.cred_mut();
        cred.caps = cred
            .caps
            .set(effective, permitted, inheritable)
            .ok_or(Errno::EPERM)?;
        Ok(0)
    }

    /// The `prctl` options that read and change how capabilities are kept.
    pub(super) fn prctl(&mut self, option: i32, args: [i64; 4]) -> SysResult {
        let [arg, rest @ ..] = args;
        let unused = |rest: &[i64]| {
            if rest.iter().all(|arg| *arg == 0) {
                Ok(())
            } else {
                Err(Errno::EINVAL)
            }
        };
        match option {
            PR_GET_DUMPABLE => return Ok(i64::from(self.proc().dumpable)),
            // Which addresses are for what the runner knows; who may not say so is told that.
            PR_SET_MM if !self.cred().can(cap::SYS_RESOURCE) => return Err(Errno::EPERM),
            PR_GET_SECCOMP => return Ok(i64::from(self.me().seccomp.mode())),
            // A filter is a pointer to a program, which the runner brings through `seccomp`.
            PR_SET_SECCOMP => {
                return if arg == 1 {
                    self.seccomp_strict()
                } else {
                    Err(Errno::EINVAL)
                };
            }
            PR_SET_PDEATHSIG => {
                self.proc_mut().parent_death = match i32::try_from(arg) {
                    Ok(0) => None,
                    Ok(raw) => Some(Signal::new(raw).ok_or(Errno::EINVAL)?),
                    Err(_) => return Err(Errno::EINVAL),
                };
                return Ok(0);
            }
            // Linux stores it where the second argument points; the caller's runner does that.
            PR_GET_PDEATHSIG => {
                let signal = self.proc().parent_death;
                return Ok(signal.map_or(0, |signal| i64::from(signal.number())));
            }
            PR_GET_TIMERSLACK => return Ok(self.me().slack.current),
            PR_SET_TIMERSLACK => {
                let slack = &mut self.me_mut().slack;
                slack.current = if arg <= 0 { slack.reset } else { arg };
                return Ok(0);
            }
            PR_RISCV_V_GET_CONTROL => return Ok(self.me().vectors.raw()),
            PR_RISCV_V_SET_CONTROL => {
                self.me_mut().vectors = self.me().vectors.set(arg)?;
                return Ok(0);
            }
            // Only statistical timing (0) was ever there.
            PR_GET_TIMING => return Ok(0),
            PR_SET_TIMING => return if arg == 0 { Ok(0) } else { Err(Errno::EINVAL) },
            PR_SET_THP_DISABLE => {
                unused(&rest)?;
                self.proc_mut().no_huge_pages = arg != 0;
                return Ok(0);
            }
            PR_GET_THP_DISABLE => {
                unused(&args)?;
                return Ok(i64::from(self.proc().no_huge_pages));
            }
            PR_SET_CHILD_SUBREAPER => {
                self.proc_mut().subreaper = arg != 0;
                return Ok(0);
            }
            // As `PR_GET_PDEATHSIG`: returned here, stored by the caller's runner.
            PR_GET_CHILD_SUBREAPER => return Ok(i64::from(self.proc().subreaper)),
            PR_SET_DUMPABLE => {
                self.proc_mut().dumpable = match arg {
                    0 => false,
                    1 => true,
                    _ => return Err(Errno::EINVAL),
                };
                return Ok(0);
            }
            PR_TASK_PERF_EVENTS_DISABLE => return self.perf_enable_own(false),
            PR_TASK_PERF_EVENTS_ENABLE => return self.perf_enable_own(true),
            _ => {}
        }
        let may_set = self.cred().can_here(cap::SETPCAP);
        let caps = &mut self.cred_mut().caps;
        match option {
            PR_GET_KEEPCAPS => Ok(i64::from(caps.is_secure(secure::KEEP_CAPS))),
            PR_SET_KEEPCAPS => {
                let others = caps.secure & !secure::KEEP_CAPS;
                let bits = match arg {
                    0 => others,
                    1 => others | secure::KEEP_CAPS,
                    _ => return Err(Errno::EINVAL),
                };
                // Locked, it is not set again even to what it is.
                if caps.is_secure(secure::KEEP_CAPS << 1) {
                    return Err(Errno::EPERM);
                }
                caps.secure = bits;
                Ok(0)
            }
            PR_CAPBSET_READ => Ok(i64::from(caps.bounding & cap_bit(arg)? != 0)),
            PR_CAPBSET_DROP => {
                if !may_set {
                    return Err(Errno::EPERM);
                }
                caps.bounding &= !cap_bit(arg)?;
                Ok(0)
            }
            PR_GET_SECUREBITS => Ok(i64::from(caps.secure)),
            PR_SET_SECUREBITS if !may_set => Err(Errno::EPERM),
            PR_SET_SECUREBITS => {
                let bits = u32::try_from(arg).map_err(|_| Errno::EPERM)?;
                *caps = caps.secured(bits).ok_or(Errno::EPERM)?;
                Ok(0)
            }
            PR_SET_NO_NEW_PRIVS => {
                if arg != 1 {
                    return Err(Errno::EINVAL);
                }
                unused(&rest)?;
                caps.no_new_privs = true;
                Ok(0)
            }
            PR_GET_NO_NEW_PRIVS => {
                unused(&args)?;
                Ok(i64::from(caps.no_new_privs))
            }
            PR_CAP_AMBIENT => {
                if arg == PR_CAP_AMBIENT_CLEAR_ALL {
                    unused(&rest)?;
                    caps.ambient = 0;
                    return Ok(0);
                }
                unused(&rest[1..])?;
                let bit = cap_bit(rest[0])?;
                match arg {
                    PR_CAP_AMBIENT_IS_SET => return Ok(i64::from(caps.ambient & bit != 0)),
                    PR_CAP_AMBIENT_LOWER => caps.ambient &= !bit,
                    PR_CAP_AMBIENT_RAISE
                        if caps.permitted & caps.inheritable & bit == 0
                            || caps.is_secure(secure::NO_AMBIENT_RAISE) =>
                    {
                        return Err(Errno::EPERM);
                    }
                    PR_CAP_AMBIENT_RAISE => caps.ambient |= bit,
                    _ => return Err(Errno::EINVAL),
                }
                Ok(0)
            }
            _ => {
                let kind = crate::task::unsupported::Kind::Prctl;
                let number = u64::from(option.cast_unsigned());
                let args = [i64::from(option), arg, rest[0], rest[1], rest[2], 0];
                self.tasks.note_unsupported(self.pid, kind, number, args);
                Err(Errno::EINVAL)
            }
        }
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
