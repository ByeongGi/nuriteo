//! Capabilities: the parts root's privilege is made of.
//!
//! Every check that root passes asks for one capability of the effective set. A process
//! whose effective user is root has them all until it gives some up with `capset`, and one
//! that leaves root for good loses them, as on Linux. The sets belong to the thread, as
//! the rest of who it is does. A file gives capabilities to who runs it with its attribute `security.capability`.

/// The capabilities the kernel asks for, by their Linux numbers.
pub(crate) mod cap {
    pub(crate) const CHOWN: u32 = 0;
    pub(crate) const DAC_OVERRIDE: u32 = 1;
    pub(crate) const DAC_READ_SEARCH: u32 = 2;
    pub(crate) const FOWNER: u32 = 3;
    pub(crate) const FSETID: u32 = 4;
    pub(crate) const KILL: u32 = 5;
    pub(crate) const SETGID: u32 = 6;
    pub(crate) const SETUID: u32 = 7;
    pub(crate) const SETPCAP: u32 = 8;
    pub(crate) const LINUX_IMMUTABLE: u32 = 9;
    pub(crate) const IPC_LOCK: u32 = 14;
    pub(crate) const NET_ADMIN: u32 = 12;
    pub(crate) const NET_RAW: u32 = 13;
    pub(crate) const IPC_OWNER: u32 = 15;
    pub(crate) const SYS_CHROOT: u32 = 18;
    pub(crate) const SYS_PTRACE: u32 = 19;
    pub(crate) const SYS_ADMIN: u32 = 21;
    pub(crate) const SYS_BOOT: u32 = 22;
    pub(crate) const SYS_TIME: u32 = 25;
    pub(crate) const SYSLOG: u32 = 34;
    pub(crate) const SYS_NICE: u32 = 23;
    pub(crate) const SYS_RESOURCE: u32 = 24;
    pub(crate) const SYS_TTY_CONFIG: u32 = 26;
    pub(crate) const MKNOD: u32 = 27;
    pub(crate) const LEASE: u32 = 28;
    pub(crate) const SETFCAP: u32 = 31;
    pub(crate) const WAKE_ALARM: u32 = 35;
    pub(crate) const PERFMON: u32 = 38;
    pub(crate) const BPF: u32 = 39;
    pub(crate) const CHECKPOINT_RESTORE: u32 = 40;
    /// `CAP_LAST_CAP` of Linux 6.12: `CAP_CHECKPOINT_RESTORE`.
    pub(crate) const LAST: u32 = 40;
}

/// The bits of `PR_SET_SECUREBITS`. Each has its lock next to it.
pub(crate) mod secure {
    /// Root gets nothing from an `execve` for being root.
    pub(crate) const NOROOT: u32 = 1 << 0;
    /// Changing the user changes no set.
    pub(crate) const NO_SETUID_FIXUP: u32 = 1 << 2;
    /// The permitted set outlives leaving root, which `PR_SET_KEEPCAPS` sets too.
    pub(crate) const KEEP_CAPS: u32 = 1 << 4;
    /// Nothing is added to the ambient set.
    pub(crate) const NO_AMBIENT_RAISE: u32 = 1 << 6;
    pub(crate) const BITS: u32 = NOROOT | NO_SETUID_FIXUP | KEEP_CAPS | NO_AMBIENT_RAISE;
    pub(crate) const LOCKS: u32 = BITS << 1;
}

/// Every capability there is.
pub(crate) const ALL: u64 = (1 << (cap::LAST + 1)) - 1;

/// The capability sets of a process and the flags that say how they change.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Caps {
    /// What it may raise into the effective set.
    pub(crate) permitted: u64,
    /// What permission checks see.
    pub(crate) effective: u64,
    /// What it keeps over an `execve` as root.
    pub(crate) inheritable: u64,
    /// What an `execve` as root may give back.
    pub(crate) bounding: u64,
    /// What it has after an `execve` of a program that gives nothing, whoever it is: always
    /// part of the permitted and of the inheritable set.
    pub(crate) ambient: u64,
    /// What of the privilege of root does not hold for it: [`secure`] bits.
    pub(crate) secure: u32,
    /// `PR_SET_NO_NEW_PRIVS`: the set-user-ID and set-group-ID bits of what it executes do
    /// nothing.
    pub(crate) no_new_privs: bool,
}

/// What only who acts as root for files has: Linux `CAP_FS_SET`.
const OVER_FILES: u64 = 1 << cap::CHOWN
    | 1 << cap::DAC_OVERRIDE
    | 1 << cap::DAC_READ_SEARCH
    | 1 << cap::FOWNER
    | 1 << cap::FSETID
    | 1 << cap::LINUX_IMMUTABLE
    | 1 << cap::MKNOD;

impl Caps {
    /// The sets of a process started as `uid`: root has everything, a user nothing.
    pub(crate) const fn of(uid: u32) -> Self {
        let held = if uid == 0 { ALL } else { 0 };
        Self {
            permitted: held,
            effective: held,
            inheritable: 0,
            bounding: ALL,
            ambient: 0,
            secure: 0,
            no_new_privs: false,
        }
    }

    /// The sets after the user ids changed from `old` to `new`, each real, effective, saved:
    /// Linux `cap_task_fix_setuid`. `root` is the user that is root in the process's user
    /// namespace, if one is.
    #[must_use]
    pub(crate) fn after_setuid(mut self, root: Option<u32>, old: [u32; 3], new: [u32; 3]) -> Self {
        if self.is_secure(secure::NO_SETUID_FIXUP) {
            return self;
        }
        let is_root = |id: &u32| Some(*id) == root;
        if old.iter().any(is_root) && !new.iter().any(is_root) {
            if !self.is_secure(secure::KEEP_CAPS) {
                self.permitted = 0;
            }
            self.effective = 0;
            self.ambient = 0;
        }
        if is_root(&old[1]) && !is_root(&new[1]) {
            self.effective = 0;
        }
        if !is_root(&old[1]) && is_root(&new[1]) {
            self.effective = self.permitted;
        }
        self
    }

    /// The sets after the user of its files changed: Linux `cap_task_fix_setuid` for
    /// `LSM_SETID_FS`. `was` and `is` say whether the user before and after is root.
    #[must_use]
    pub(crate) fn after_setfsuid(mut self, was: bool, is: bool) -> Self {
        if self.is_secure(secure::NO_SETUID_FIXUP) {
            return self;
        }
        match (was, is) {
            (true, false) => self.effective &= !OVER_FILES,
            (false, true) => self.effective |= self.permitted & OVER_FILES,
            _ => {}
        }
        self
    }

    /// The sets of the program an `execve` starts, as Linux `cap_bprm_creds_from_file`: what
    /// the file gives, within the bounding set, and what the file lets it inherit. Root gets
    /// what a file that gives everything would give. `who` has the user it runs as from then on.
    #[must_use]
    pub(crate) fn after_exec(self, who: &Exec, file: Option<FileCaps>) -> Self {
        // With `NOROOT` no user is more than another.
        let is_root = |id: u32| Some(id) == who.root && !self.is_secure(secure::NOROOT);
        // A set-user-ID program of root's that says which capabilities it needs gets those.
        let by_file = file.is_some() && is_root(who.effective) && !is_root(who.real);
        let (mut permitted, mut raised) = match file {
            Some(file) => (self.given(file), file.effective),
            None => (0, false),
        };
        if !by_file {
            if is_root(who.real) || is_root(who.effective) {
                permitted = self.bounding | self.inheritable;
            }
            raised |= is_root(who.effective);
        }
        if who.gains_nothing {
            permitted &= self.permitted;
        }
        let ambient = if file.is_some() || who.set_id {
            0
        } else {
            self.ambient
        };
        permitted |= ambient;
        Self {
            permitted,
            effective: if raised { permitted } else { ambient },
            ambient,
            secure: self.secure & !secure::KEEP_CAPS,
            ..self
        }
    }

    pub(crate) const fn is_secure(self, bit: u32) -> bool {
        self.secure & bit != 0
    }

    /// `PR_SET_SECUREBITS`: a bit whose lock is set stays as it is, and so does the lock.
    ///
    /// # Errors
    /// `None` when the change asks for more, or there is no such bit.
    pub(crate) fn secured(self, bits: u32) -> Option<Self> {
        let locks = self.secure & secure::LOCKS;
        let allowed = bits & !(secure::BITS | secure::LOCKS) == 0
            && (locks >> 1) & (self.secure ^ bits) == 0
            && locks & !bits == 0;
        allowed.then_some(Self {
            secure: bits,
            ..self
        })
    }

    const fn given(self, file: FileCaps) -> u64 {
        (self.bounding & file.permitted) | (self.inheritable & file.inheritable)
    }

    /// Whether the program, which does not look at what it has, would run without something
    /// it needs: it is not started then.
    pub(crate) const fn falls_short(self, file: FileCaps) -> bool {
        file.effective && file.permitted & !self.given(file) != 0
    }

    /// `capset`: nothing is gained. The permitted set only shrinks, the effective set stays
    /// inside it, and the inheritable set grows only by what is permitted and bounded.
    ///
    /// # Errors
    /// `None` when the change asks for more.
    pub(crate) fn set(self, effective: u64, permitted: u64, inheritable: u64) -> Option<Self> {
        let may_set_any = self.effective & (1 << cap::SETPCAP) != 0;
        let gained = inheritable & !self.inheritable;
        let allowed = permitted & !self.permitted == 0
            && effective & !permitted == 0
            && gained & !self.permitted == 0
            && (may_set_any || gained & !self.bounding == 0)
            && (effective | permitted | inheritable) & !ALL == 0;
        allowed.then_some(Self {
            permitted,
            effective,
            inheritable,
            ambient: self.ambient & permitted & inheritable,
            ..self
        })
    }
}

/// Who a program that an `execve` starts runs as.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Exec {
    /// The user that is root in the process's user namespace, if one is.
    pub(crate) root: Option<u32>,
    pub(crate) real: u32,
    pub(crate) effective: u32,
    /// The effective user or group is not the real one.
    pub(crate) set_id: bool,
    /// It gets nothing its caller had not: `PR_SET_NO_NEW_PRIVS`, or someone watches it.
    pub(crate) gains_nothing: bool,
}

/// The capabilities a file gives: its attribute `security.capability`, which Linux calls
/// `struct vfs_ns_cap_data`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct FileCaps {
    pub(crate) permitted: u64,
    pub(crate) inheritable: u64,
    /// They are raised for a program that does not do it by itself.
    pub(crate) effective: bool,
    /// The user that is root in the user namespace they count in and below, by the kernel's
    /// number.
    pub(crate) root: u32,
}

impl FileCaps {
    /// The attribute's name.
    pub(crate) const NAME: &[u8] = b"security.capability";

    const REVISION: u32 = 0xff00_0000;
    const V1: u32 = 0x0100_0000;
    const V2: u32 = 0x0200_0000;
    const V3: u32 = 0x0300_0000;
    const EFFECTIVE: u32 = 1;

    /// The attribute's value as Linux reads it: of revision 1 with 32 capabilities, 2 with
    /// 64, or 3, which has the root user as well. `None` for what is none of them.
    pub(crate) fn decode(value: &[u8]) -> Option<Self> {
        let (words, []) = value.as_chunks::<4>() else {
            return None;
        };
        let words: Vec<u32> = words.iter().map(|word| u32::from_le_bytes(*word)).collect();
        let (magic, sets) = words.split_first()?;
        let (permitted, inheritable, root) = match (magic & Self::REVISION, sets) {
            (Self::V1, &[permitted, inheritable]) => ([permitted, 0], [inheritable, 0], 0),
            (Self::V2, &[p0, i0, p1, i1]) => ([p0, p1], [i0, i1], 0),
            (Self::V3, &[p0, i0, p1, i1, root]) => ([p0, p1], [i0, i1], root),
            _ => return None,
        };
        let wide = |[low, high]: [u32; 2]| (u64::from(high) << 32 | u64::from(low)) & ALL;
        Some(Self {
            permitted: wide(permitted),
            inheritable: wide(inheritable),
            effective: magic & Self::EFFECTIVE != 0,
            root,
        })
    }

    /// The value with another root, `None` for the root of who reads it.
    pub(crate) fn for_root(value: &[u8], root: Option<u32>) -> Vec<u8> {
        let flags = u32::from_le_bytes([value[0], value[1], value[2], value[3]]) & !Self::REVISION;
        let magic = flags | if root.is_some() { Self::V3 } else { Self::V2 };
        let mut out = magic.to_le_bytes().to_vec();
        out.extend_from_slice(&value[4..20]);
        out.extend(root.into_iter().flat_map(u32::to_le_bytes));
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn as_user(real: u32, effective: u32) -> Exec {
        Exec {
            root: Some(0),
            real,
            effective,
            set_id: real != effective,
            gains_nothing: false,
        }
    }

    #[test]
    fn a_file_gives_capabilities_to_who_runs_it() {
        let (one, other) = (1 << cap::SETUID, 1 << cap::MKNOD);
        let file = FileCaps {
            permitted: one,
            inheritable: other,
            effective: true,
            root: 0,
        };
        let user = Caps::of(1000);
        let run = user.after_exec(&as_user(1000, 1000), Some(file));
        assert_eq!((run.permitted, run.effective), (one, one));
        let quiet = FileCaps {
            effective: false,
            ..file
        };
        let run = user.after_exec(&as_user(1000, 1000), Some(quiet));
        assert_eq!((run.permitted, run.effective), (one, 0));
        let heir = Caps {
            inheritable: other,
            ..user
        };
        let run = heir.after_exec(&as_user(1000, 1000), Some(file));
        assert_eq!(run.permitted, one | other);
        // Nobody gains by it who asked not to, and the bounding set holds.
        let held = Exec {
            gains_nothing: true,
            ..as_user(1000, 1000)
        };
        assert_eq!(user.after_exec(&held, Some(file)).permitted, 0);
        let bounded = Caps {
            bounding: ALL & !one,
            ..user
        };
        assert!(bounded.falls_short(file) && !bounded.falls_short(quiet));
        // Root has everything whatever the file says, but not by the set-user-ID bit of one
        // that says what it needs.
        assert_eq!(
            Caps::of(0)
                .after_exec(&as_user(0, 0), Some(quiet))
                .effective,
            ALL
        );
        assert_eq!(
            user.after_exec(&as_user(1000, 0), Some(file)).effective,
            one
        );
        assert_eq!(user.after_exec(&as_user(1000, 0), None).effective, ALL);
    }

    #[test]
    fn the_ambient_set_outlives_an_exec_and_not_a_program_that_gives() {
        let one = 1 << cap::SETUID;
        let caps = Caps {
            permitted: one,
            inheritable: one,
            ambient: one,
            ..Caps::of(1000)
        };
        let run = caps.after_exec(&as_user(1000, 1000), None);
        assert_eq!((run.permitted, run.effective, run.ambient), (one, one, one));
        let file = FileCaps {
            permitted: 0,
            inheritable: 0,
            effective: false,
            root: 0,
        };
        assert_eq!(caps.after_exec(&as_user(1000, 1000), Some(file)).ambient, 0);
        assert_eq!(caps.set(0, one, 0).expect("less").ambient, 0);
    }

    #[test]
    fn the_attribute_of_a_file_is_read_in_all_its_revisions() {
        let two = [
            1, 0, 0, 2, 0x80, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0,
        ];
        let caps = FileCaps::decode(&two).expect("revision 2");
        assert_eq!(caps.permitted, 1 << 32 | 1 << cap::SETUID);
        assert!(caps.effective);
        let three = FileCaps::for_root(&two, Some(1000));
        assert_eq!(three.len(), 24);
        let read = FileCaps::decode(&three).expect("revision 3");
        assert_eq!(read, FileCaps { root: 1000, ..caps });
        assert_eq!(FileCaps::for_root(&three, None), two);
        assert_eq!(FileCaps::decode(&two[..12]), None);
        assert_eq!(FileCaps::decode(&[]), None);
    }

    #[test]
    fn leaving_root_for_good_gives_up_everything_and_a_visit_only_the_effective_set() {
        let root = Caps::of(0);
        let visiting = root.after_setuid(Some(0), [0, 0, 0], [0, 1000, 0]);
        assert_eq!((visiting.permitted, visiting.effective), (ALL, 0));
        let back = visiting.after_setuid(Some(0), [0, 1000, 0], [0, 0, 0]);
        assert_eq!(back.effective, ALL);
        let gone = root.after_setuid(Some(0), [0, 0, 0], [1000, 1000, 1000]);
        assert_eq!((gone.permitted, gone.effective), (0, 0));
        let keeps = root.secured(secure::KEEP_CAPS).expect("nothing is locked");
        let kept = keeps.after_setuid(Some(0), [0, 0, 0], [1000, 1000, 1000]);
        assert_eq!((kept.permitted, kept.effective), (ALL, 0));
        let still = root.secured(secure::NO_SETUID_FIXUP).expect("not locked");
        let same = still.after_setuid(Some(0), [0, 0, 0], [1000, 1000, 1000]);
        assert_eq!((same.permitted, same.effective), (ALL, ALL));
    }

    #[test]
    fn a_locked_bit_stays_and_root_may_be_nobody_special() {
        let locked = secure::NOROOT | secure::NOROOT << 1;
        let caps = Caps::of(0).secured(locked).expect("nothing was locked");
        assert_eq!(caps.secured(0), None);
        assert_eq!(caps.secured(secure::NOROOT << 1), None);
        assert_eq!(caps.secured(1 << 8), None);
        let more = caps.secured(locked | secure::KEEP_CAPS).expect("is free");
        let run = more.after_exec(&as_user(0, 0), None);
        assert_eq!((run.permitted, run.effective), (0, 0));
        assert_eq!(run.secure, locked, "what it keeps is for one program");
    }

    #[test]
    fn capset_takes_away_and_never_gives() {
        let root = Caps::of(0);
        let one = 1 << cap::CHOWN;
        let less = root.set(one, one, 0).expect("giving up is allowed");
        assert_eq!((less.permitted, less.effective), (one, one));
        assert_eq!(less.set(ALL, ALL, 0), None, "what is gone stays gone");
        assert_eq!(
            less.set(one | 2, one, 0),
            None,
            "effective outside permitted"
        );
        assert!(
            less.set(0, one, one).is_some(),
            "what is permitted may be inherited"
        );
        assert_eq!(less.set(0, one, 2), None);
        assert_eq!(Caps::of(1000).set(one, one, 0), None);
        assert_eq!(root.set(1 << 41, ALL, 0), None, "no such capability");
    }

    #[test]
    fn an_exec_as_root_gets_back_what_the_bounding_set_allows() {
        let one = 1 << cap::CHOWN;
        let dropped = Caps::of(0).set(one, one, 0).expect("allowed");
        assert_eq!(dropped.after_exec(&as_user(0, 0), None).effective, ALL);
        let bounded = Caps {
            bounding: ALL & !(1 << cap::MKNOD),
            ..dropped
        };
        assert_eq!(
            bounded.after_exec(&as_user(0, 0), None).effective,
            ALL & !(1 << cap::MKNOD)
        );
        assert_eq!(
            Caps::of(0).after_exec(&as_user(1000, 1000), None).permitted,
            0
        );
        let visiting = Caps::of(0).after_exec(&as_user(0, 1000), None);
        assert_eq!((visiting.permitted, visiting.effective), (ALL, 0));
    }
}
