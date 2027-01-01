//! `unshare` and `setns`.
//!
//! A UTS, an IPC, a mount and a PID namespace are made; see [`crate::task::ns`]. A kernel built without a kind of
//! namespace answers `EINVAL` to the flag that makes one, and so does this.

use std::rc::Rc;

use super::{Cx, SysResult};
use crate::abi::{DirFd, Errno, Fd};
use crate::file::FileKind;
use crate::task::caps::cap;
use crate::task::ns::NsFile;
use crate::task::settings::Setting;
use crate::vfs::{Follow, InodeId, MountId, NsKind, Vfs, Vnode};

const CLONE_VM: u32 = 0x100;
const CLONE_FS: u32 = 0x200;
const CLONE_FILES: u32 = 0x400;
const CLONE_SIGHAND: u32 = 0x800;
const CLONE_THREAD: u32 = 0x1_0000;
const CLONE_SYSVSEM: u32 = 0x4_0000;

/// The flags of every kind of namespace.
pub(super) fn namespaces() -> u32 {
    NsKind::ALL.iter().fold(0, |all, kind| all | kind.flag())
}

impl Cx<'_> {
    /// `unshare`.
    pub(super) fn unshare(&mut self, flags: u32) -> SysResult {
        let shared = CLONE_VM | CLONE_FS | CLONE_FILES | CLONE_SIGHAND | CLONE_THREAD;
        if flags & !(shared | CLONE_SYSVSEM | namespaces()) != 0 {
            return Err(Errno::EINVAL);
        }
        // What the threads of a process share cannot be taken apart: for the memory, the
        // handlers and the group that is Linux, and here the descriptors and the working
        // directory are the process's too, and with the directory the mount namespace.
        let apart = flags & (shared | NsKind::Mnt.flag() | NsKind::Pid.flag()) != 0;
        if apart && self.proc().tasks.len() > 1 {
            return Err(Errno::EINVAL);
        }
        if flags & NsKind::User.flag() != 0 {
            return Err(Errno::EINVAL);
        }
        // The copy of the descriptors would not fit in a table that ends sooner now.
        let most = self.setting(Setting::NrOpen);
        if flags & CLONE_FILES != 0 && self.proc().fds.end() > most {
            return Err(Errno::EMFILE);
        }
        let made = flags & namespaces();
        if made != 0 {
            if !self.cred().can(cap::SYS_ADMIN) {
                return Err(Errno::EPERM);
            }
            let kinds = [NsKind::Uts, NsKind::Ipc, NsKind::Mnt, NsKind::Pid];
            if made & !kinds.iter().fold(0, |all, kind| all | kind.flag()) != 0 {
                return Err(Errno::EINVAL);
            }
            // A PID namespace is for the children the process has from now on: it stays in
            // its own, and names another for them once.
            if made & NsKind::Pid.flag() != 0 {
                let own = Rc::clone(&self.proc().pid_ns);
                if self.proc().pid_ns_children.ino != own.ino {
                    return Err(Errno::EINVAL);
                }
                self.proc_mut().pid_ns_children = self.tasks.new_pid_ns(&own);
            }
            if made & NsKind::Mnt.flag() != 0 {
                self.unshare_mounts()?;
            }
            if made & NsKind::Uts.flag() != 0 {
                let old = Rc::clone(&self.me().uts);
                self.me_mut().uts = self.tasks.new_uts(&old);
            }
            // A new IPC namespace is empty. What the thread attached stays attached, as on
            // Linux, and the adjustments its `SEM_UNDO` left are taken back when it ends.
            if made & NsKind::Ipc.flag() != 0 {
                self.me_mut().ipc = self.tasks.new_ipc();
            }
        }
        Ok(0)
    }

    /// `setns`: with a file of a namespace, into that one; with a pidfd, into the namespaces
    /// of the process that the flags name.
    pub(super) fn setns(&mut self, fd: Fd, nstype: u32) -> SysResult {
        let file = self.file(fd)?;
        let mut mnt = None;
        let mut pid_ns = None;
        let (uts, ipc) = match &file.kind {
            FileKind::Ns(ns) => {
                if nstype != 0 && nstype != ns.kind().flag() {
                    return Err(Errno::EINVAL);
                }
                if !self.cred().can(cap::SYS_ADMIN) {
                    return Err(Errno::EPERM);
                }
                match ns {
                    NsFile::Uts(uts) => (Some(Rc::clone(uts)), None),
                    NsFile::Ipc(ipc) => (None, Some(Rc::clone(ipc))),
                    NsFile::Mnt(to) => {
                        mnt = Some(Rc::clone(to));
                        (None, None)
                    }
                    NsFile::Pid(to) => {
                        pid_ns = Some(Rc::clone(to));
                        (None, None)
                    }
                    // Linux lets no one into the user namespace it is in.
                    NsFile::Boot(NsKind::User) => return Err(Errno::EINVAL),
                    NsFile::Boot(_) => (None, None),
                }
            }
            FileKind::PidFd(process) => {
                if nstype == 0 || nstype & !namespaces() != 0 {
                    return Err(Errno::EINVAL);
                }
                let pid = process.borrow().pid;
                if self.tasks.live(pid).is_none() {
                    return Err(Errno::ESRCH);
                }
                if !self.cred().can(cap::SYS_ADMIN) {
                    return Err(Errno::EPERM);
                }
                if nstype & NsKind::User.flag() != 0 {
                    return Err(Errno::EINVAL);
                }
                if nstype & NsKind::Mnt.flag() != 0 {
                    mnt = self.tasks.get(pid).map(|process| Rc::clone(&process.mnt));
                }
                if nstype & NsKind::Pid.flag() != 0 {
                    pid_ns = self
                        .tasks
                        .get(pid)
                        .map(|process| Rc::clone(&process.pid_ns));
                }
                (
                    (nstype & NsKind::Uts.flag() != 0).then(|| self.tasks.uts_of(pid)),
                    (nstype & NsKind::Ipc.flag() != 0).then(|| self.tasks.ipc_of(pid)),
                )
            }
            _ => return Err(Errno::EINVAL),
        };
        // Into a PID namespace go the children the process has from now on, and only into
        // its own or one under it: there is no way up.
        if let Some(to) = &pid_ns
            && (!self.proc().pid_ns.holds(to) || to.ended())
        {
            return Err(Errno::EINVAL);
        }
        if let Some(to) = pid_ns {
            self.proc_mut().pid_ns_children = to;
        }
        if let Some(uts) = uts {
            self.me_mut().uts = uts;
        }
        if let Some(ipc) = ipc {
            self.me_mut().ipc = ipc;
        }
        // Into a mount namespace: the root and the working directory become its root, as on
        // Linux, which asks for the right to `chroot` too.
        if let Some(mnt) = mnt {
            if !self.cred().can(cap::SYS_CHROOT) {
                return Err(Errno::EPERM);
            }
            if self.proc().tasks.len() > 1 {
                return Err(Errno::EINVAL);
            }
            let root = mnt.root.get();
            self.set_root(root);
            self.set_cwd(root);
            self.proc_mut().mnt = mnt;
        }
        Ok(0)
    }

    /// The number the caller knows the process or thread `pid` by: its number in the caller's
    /// PID namespace, and 0 for one that is not seen from there.
    pub(super) fn pid_out(&self, pid: u32) -> u32 {
        self.proc().pid_ns.number(pid)
    }

    /// The process or thread the caller names with `number`; a number that names nothing in
    /// its PID namespace is one no process has.
    pub(super) fn pid_in(&self, number: u32) -> u32 {
        self.proc().pid_ns.named(number)
    }

    /// [`Cx::pid_in`] for an argument that names a process when positive and a process group
    /// when negative; 0 and -1 name no one by number.
    pub(super) fn pid_in_signed(&self, number: i32) -> i32 {
        match number {
            0 | -1 | i32::MIN => number,
            number if number > 0 => self.pid_in(number.cast_unsigned()).cast_signed(),
            number => -self.pid_in(number.unsigned_abs()).cast_signed(),
        }
    }

    /// A pid a call returns, as the caller knows it; what is not a pid, 0 and an error
    /// among it, is as it was.
    pub(super) fn pid_ret(&self, pid: i64) -> i64 {
        match u32::try_from(pid) {
            Ok(pid) if pid > 0 => i64::from(self.pid_out(pid)),
            _ => pid,
        }
    }

    /// The `who` of a call that names a process or a process group by it, unless `which` is
    /// `user`, the one that names a user.
    pub(super) fn who_in(&self, which: i32, who: i32, user: i32) -> i32 {
        if which == user {
            who
        } else {
            self.pid_in_signed(who)
        }
    }

    /// The `id` of `waitid`, which is a pid for `P_PID` and `P_PGID`.
    pub(super) fn waitid_in(&self, idtype: i32, id: i32) -> i32 {
        const P_PID: i32 = 1;
        const P_PGID: i32 = 2;
        if idtype == P_PID || idtype == P_PGID {
            self.pid_in_signed(id)
        } else {
            id
        }
    }

    /// A mount namespace of the caller's own: a copy of every mount of the one it is in.
    /// What is mounted or taken away in one is not in the other from then on.
    fn unshare_mounts(&mut self) -> Result<(), Errno> {
        let old = self.proc().mnt.root.get();
        let from = Vfs::stored(old).map_err(|_| Errno::EINVAL)?;
        let made = self.tasks.new_mnt(old);
        let copies = self.vfs.copy_namespace(from, made.ino);
        let copy_of = |node: Vnode| match node {
            Vnode::Inode(id) => Vnode::Inode(copied(&copies, id)),
            Vnode::Proc(_) | Vnode::Anon(_) => node,
        };
        made.root.set(copy_of(old));
        let (root, cwd) = (copy_of(self.proc().root), copy_of(self.proc().cwd));
        self.set_root(root);
        self.set_cwd(cwd);
        self.proc_mut().mnt = made;
        Ok(())
    }

    /// `pivot_root`: the mount at `new_root` becomes the root of the caller's mount
    /// namespace, and the mount that was is put on `put_old`, a directory under `new_root`.
    /// Every process of the namespace whose root or working directory was the old root has
    /// the new one. Linux does it in the namespace there is from boot too; here that one keeps
    /// its root, which the kernel's own files are named from.
    pub(super) fn pivot_root(&mut self, new_root: &[u8], put_old: &[u8]) -> SysResult {
        if !self.cred().can(cap::SYS_ADMIN) {
            return Err(Errno::EPERM);
        }
        let new = self.resolve_at(DirFd::Cwd, new_root, Follow::Yes)?;
        let put = self.resolve_at(DirFd::Cwd, put_old, Follow::Yes)?;
        let walker = self.walker();
        if !walker.attr(new).is_dir() || !walker.attr(put).is_dir() {
            return Err(Errno::ENOTDIR);
        }
        let mnt = Rc::clone(&self.proc().mnt);
        let old = mnt.root.get();
        // The caller's root is the root of the namespace, the new root is another mount, and
        // the old root goes to a place that is reached from the new one.
        if self.proc().root != old || mnt.ino == NsKind::Mnt.boot_ino() {
            return Err(Errno::EINVAL);
        }
        if self.vfs.mount_of(new) == self.vfs.mount_of(old) {
            return Err(Errno::EBUSY);
        }
        // Linux stacks the old root on the new one when the two are the same directory.
        if put == new {
            return Err(Errno::EINVAL);
        }
        let mut at = put;
        while at != new {
            let up = walker.parent_of(at);
            if up == at {
                return Err(Errno::EINVAL);
            }
            at = up;
        }
        let put = Vfs::stored(put).map_err(|_| Errno::EINVAL)?;
        self.vfs.pivot(mnt.ino, old, new, put)?;
        mnt.root.set(new);
        let inside: Vec<_> = self
            .tasks
            .processes()
            .filter(|process| Rc::ptr_eq(&process.mnt, &mnt))
            .map(|process| (process.pid, process.root == old, process.cwd == old))
            .collect();
        for (pid, root, cwd) in inside {
            for moved in [root, cwd] {
                if moved {
                    self.vfs.acquire(new);
                    self.vfs.release(old);
                }
            }
            let process = self.tasks.get_mut(pid).expect("it was listed");
            if root {
                process.root = new;
            }
            if cwd {
                process.cwd = new;
            }
        }
        Ok(0)
    }
}

/// The inode `id` in the copy of its mount, or itself when its mount has none.
fn copied(copies: &[(MountId, MountId)], id: InodeId) -> InodeId {
    let mount = copies
        .iter()
        .find(|(from, _)| *from == id.mount)
        .map_or(id.mount, |(_, copy)| *copy);
    InodeId { mount, ino: id.ino }
}
