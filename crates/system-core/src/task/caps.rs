//! Capabilities: the parts root's privilege is made of.
//!
//! Every check that root passes asks for one capability of the effective set. A process
//! whose effective user is root has them all until it gives some up with `capset`, and one
//! that leaves root for good loses them, as on Linux. The sets belong to the process: a
//! thread that changes them changes them for all its threads, where Linux keeps them per
//! thread. There are no file capabilities and no ambient set.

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
    pub(crate) const WAKE_ALARM: u32 = 35;
    pub(crate) const PERFMON: u32 = 38;
    pub(crate) const BPF: u32 = 39;
    pub(crate) const CHECKPOINT_RESTORE: u32 = 40;
    /// `CAP_LAST_CAP` of Linux 6.12: `CAP_CHECKPOINT_RESTORE`.
    pub(crate) const LAST: u32 = 40;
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
    /// `PR_SET_KEEPCAPS`: the permitted set outlives leaving root.
    pub(crate) keep: bool,
    /// `PR_SET_NO_NEW_PRIVS`: the set-user-ID and set-group-ID bits of what it executes do
    /// nothing.
    pub(crate) no_new_privs: bool,
}

impl Caps {
    /// The sets of a process started as `uid`: root has everything, a user nothing.
    pub(crate) const fn of(uid: u32) -> Self {
        let held = if uid == 0 { ALL } else { 0 };
        Self {
            permitted: held,
            effective: held,
            inheritable: 0,
            bounding: ALL,
            keep: false,
            no_new_privs: false,
        }
    }

    /// The sets after the user ids changed from `old` to `new`, each real, effective, saved:
    /// Linux `cap_task_fix_setuid`. `root` is the user that is root in the process's user
    /// namespace, if one is.
    #[must_use]
    pub(crate) fn after_setuid(mut self, root: Option<u32>, old: [u32; 3], new: [u32; 3]) -> Self {
        let is_root = |id: &u32| Some(*id) == root;
        if old.iter().any(is_root) && !new.iter().any(is_root) {
            if !self.keep {
                self.permitted = 0;
            }
            self.effective = 0;
        }
        if is_root(&old[1]) && !is_root(&new[1]) {
            self.effective = 0;
        }
        if !is_root(&old[1]) && is_root(&new[1]) {
            self.effective = self.permitted;
        }
        self
    }

    /// The sets of the program an `execve` starts, with no file capabilities: root gets what
    /// the bounding set allows and what it inherits, anyone else nothing. `root` is as for
    /// [`Self::after_setuid`].
    #[must_use]
    pub(crate) fn after_exec(self, root: Option<u32>, real: u32, effective: u32) -> Self {
        let permitted = if Some(real) == root || Some(effective) == root {
            self.bounding | self.inheritable
        } else {
            0
        };
        Self {
            permitted,
            effective: if Some(effective) == root {
                permitted
            } else {
                0
            },
            keep: false,
            ..self
        }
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
            ..self
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leaving_root_for_good_gives_up_everything_and_a_visit_only_the_effective_set() {
        let root = Caps::of(0);
        let visiting = root.after_setuid(Some(0), [0, 0, 0], [0, 1000, 0]);
        assert_eq!((visiting.permitted, visiting.effective), (ALL, 0));
        let back = visiting.after_setuid(Some(0), [0, 1000, 0], [0, 0, 0]);
        assert_eq!(back.effective, ALL);
        let gone = root.after_setuid(Some(0), [0, 0, 0], [1000, 1000, 1000]);
        assert_eq!((gone.permitted, gone.effective), (0, 0));
        let kept = Caps { keep: true, ..root }.after_setuid(Some(0), [0, 0, 0], [1000, 1000, 1000]);
        assert_eq!((kept.permitted, kept.effective), (ALL, 0));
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
        assert_eq!(dropped.after_exec(Some(0), 0, 0).effective, ALL);
        let bounded = Caps {
            bounding: ALL & !(1 << cap::MKNOD),
            ..dropped
        };
        assert_eq!(
            bounded.after_exec(Some(0), 0, 0).effective,
            ALL & !(1 << cap::MKNOD)
        );
        assert_eq!(Caps::of(0).after_exec(Some(0), 1000, 1000).permitted, 0);
        let visiting = Caps::of(0).after_exec(Some(0), 0, 1000);
        assert_eq!((visiting.permitted, visiting.effective), (ALL, 0));
    }
}
