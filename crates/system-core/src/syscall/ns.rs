//! `unshare` and `setns`.
//!
//! Every kind of namespace is made; see [`crate::task::ns`] and [`crate::task::userns`].

use std::rc::Rc;

use super::{Cx, SysResult};
use crate::abi::{Cloexec, DirFd, Errno, Fd, OpenFlags, open};
use crate::file::FileKind;
use crate::task::caps::cap;
use crate::task::ns::NsFile;
use crate::task::settings::Setting;
use crate::task::{Apart, Cred, Pid, Place};
use crate::vfs::{Climb, Follow, NsKind, Vfs, Vnode};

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
        // handlers and the group that is Linux, and here the descriptors are the process's too,
        // and the PID namespace of its children.
        let shared = shared & !CLONE_FS;
        let of_all = [NsKind::Pid, NsKind::User].map(NsKind::flag);
        let apart = flags & of_all.into_iter().fold(shared, |all, flag| all | flag) != 0;
        if apart && !self.is_single() {
            return Err(Errno::EINVAL);
        }
        // The copy of the descriptors would not fit in a table that ends sooner now.
        let most = self.setting(Setting::NrOpen);
        if flags & CLONE_FILES != 0 && self.proc().fds.end() > most {
            return Err(Errno::EMFILE);
        }
        if flags & CLONE_FILES != 0 {
            self.own_files();
        }
        if flags & (CLONE_FS | NsKind::Mnt.flag() | NsKind::User.flag()) != 0 {
            self.own_place();
        }
        let made = |kind: NsKind| flags & kind.flag() != 0;
        if flags & namespaces() == 0 {
            return Ok(0);
        }
        // The user namespace comes first: the others belong to it, and who made it may make
        // them whoever it was before.
        let mut cred = self.cred().clone();
        if made(NsKind::User) {
            cred = self.in_a_new_user_ns()?;
        }
        if flags & namespaces() & !NsKind::User.flag() != 0 && !cred.can_here(cap::SYS_ADMIN) {
            return Err(Errno::EPERM);
        }
        // All of them are made before any is entered: one that cannot be leaves the caller
        // where it was.
        let mut spaces = self.me().ns.clone();
        // A PID namespace is for the children the process has from now on: it stays in its
        // own, and names another for them once.
        let children = if made(NsKind::Pid) {
            let own = Rc::clone(&self.proc().pid_ns);
            if self.proc().pid_ns_children.ino != own.ino {
                return Err(Errno::EINVAL);
            }
            Some(self.tasks.new_pid_ns(&cred, &own)?)
        } else {
            None
        };
        if made(NsKind::Uts) {
            spaces.uts = self.tasks.new_uts(&cred, &spaces.uts)?;
        }
        // A new IPC namespace is empty. What the thread attached stays attached, as on Linux,
        // and the adjustments its `SEM_UNDO` left are taken back when it ends.
        if made(NsKind::Ipc) {
            spaces.ipc = self.tasks.new_ipc(&cred)?;
        }
        if made(NsKind::Net) {
            spaces.net = self.tasks.new_net(&cred, &spaces.net)?;
        }
        if made(NsKind::Cgroup) {
            let root = self.proc().cgroup;
            spaces.cgroup = self.tasks.new_cgroup_ns(&cred, root)?;
        }
        // As the PID namespace, a time namespace is for the children.
        if made(NsKind::Time) {
            spaces.time_children = self.tasks.new_time(&cred, &spaces.time_children)?;
        }
        if made(NsKind::Mnt) {
            self.unshare_mounts(&cred)?;
        }
        self.me_mut().ns = spaces;
        if let Some(children) = children {
            self.proc_mut().pid_ns_children = children;
        }
        *self.cred_mut() = cred;
        Ok(0)
    }

    /// Gives the caller a table of descriptors of its own, when it shares one.
    pub(super) fn own_files(&mut self) {
        let process = self.proc_mut();
        if process.fds.is_shared() {
            process.fds = process.fds.copy();
        }
    }

    /// Gives the caller a root, a working directory and a umask of its own, when it shares them
    /// with another process or thread.
    fn own_place(&mut self) {
        if !self.shares_place() {
            return;
        }
        let apart = self.apart().is_some() || !self.is_single();
        let place = Rc::new(Place::clone(self.place()));
        self.vfs.acquire(place.cwd.get());
        self.vfs.acquire(place.root.get());
        let left = if apart {
            let mnt = Rc::clone(self.mnt());
            let apart = Apart { place, mnt };
            self.me_mut().apart.replace(apart).map(|old| old.place)
        } else {
            Some(std::mem::replace(&mut self.proc_mut().place, place))
        };
        if let Some(left) = left {
            self.sys().leave(left);
        }
    }

    /// Whether the caller is the only thread of its process, but for those that are ending.
    fn is_single(&self) -> bool {
        self.tasks.staying(self.proc()).len() <= 1
    }

    /// Whether the caller goes where another process or thread does.
    pub(super) fn shares_place(&self) -> bool {
        let with_siblings = self.apart().is_none() && !self.is_single();
        with_siblings || Rc::strong_count(self.place()) > 1
    }

    /// Puts the caller, which has a place of its own, into the mount namespace.
    fn enter_mnt(&mut self, mnt: Rc<crate::task::ns::MntNs>) {
        match &mut self.me_mut().apart {
            Some(apart) => apart.mnt = mnt,
            None => self.proc_mut().mnt = mnt,
        }
    }

    /// The credentials of the caller once it is in a user namespace of its own.
    ///
    /// # Errors
    /// `EPERM` for a caller whose root is not that of its mount namespace, which it could
    /// leave otherwise, and what [`crate::task::userns::UserNsRef::child`] fails with.
    pub(super) fn in_a_new_user_ns(&mut self) -> Result<Cred, Errno> {
        if self.root() != self.mnt().root.get() {
            return Err(Errno::EPERM);
        }
        let mut cred = self.cred().clone();
        let made = self.tasks.new_user(&cred)?;
        cred.enter(made);
        Ok(cred)
    }

    /// `setns`: with a file of a namespace, into that one; with a pidfd, into the namespaces
    /// of the process that the flags name.
    pub(super) fn setns(&mut self, fd: Fd, nstype: u32) -> SysResult {
        let file = self.file(fd)?;
        let to = match &file.kind {
            FileKind::Ns(ns) => {
                if nstype != 0 && nstype != ns.kind().flag() {
                    return Err(Errno::EINVAL);
                }
                vec![ns.clone()]
            }
            FileKind::PidFd(process) => {
                if nstype == 0 || nstype & !namespaces() != 0 {
                    return Err(Errno::EINVAL);
                }
                let pid = process.borrow().pid;
                if self.tasks.live(pid).is_none() {
                    return Err(Errno::ESRCH);
                }
                // Linux asks for the right to look into the process as well.
                let them = self.tasks.get(pid).expect("it is live").cred.clone();
                self.may_access(pid, &them)?;
                self.namespaces_of(pid, nstype)
            }
            _ => return Err(Errno::EINVAL),
        };
        // Each is checked before any is entered, by what the caller may do once it is in the
        // user namespace among them, which is the first.
        let mut cred = self.cred().clone();
        for ns in &to {
            self.may_enter(&cred, ns)?;
            if let NsFile::User(user) = ns {
                cred.enter(user.clone());
            }
        }
        for ns in to {
            match ns {
                NsFile::User(_) => *self.cred_mut() = cred.clone(),
                NsFile::Uts(uts) => self.me_mut().ns.uts = uts,
                NsFile::Ipc(ipc) => self.me_mut().ns.ipc = ipc,
                NsFile::Net(net) => self.me_mut().ns.net = net,
                NsFile::Cgroup(cgroup) => self.me_mut().ns.cgroup = cgroup,
                NsFile::Time(time) => {
                    time.entered.set(true);
                    let spaces = &mut self.me_mut().ns;
                    spaces.time_children = Rc::clone(&time);
                    spaces.time = time;
                }
                NsFile::Pid(pid_ns) => self.proc_mut().pid_ns_children = pid_ns,
                // The root and the working directory become the root of the namespace.
                NsFile::Mnt(mnt) => {
                    self.own_place();
                    let root = mnt.root.get();
                    self.set_root(root);
                    self.set_cwd(root);
                    self.enter_mnt(mnt);
                }
            }
        }
        Ok(0)
    }

    /// The namespace of `kind` numbered `ino`: one a thread is in, or that is mounted, or that
    /// a file is open on.
    ///
    /// # Errors
    /// `ENOENT` for one that is not there any more.
    pub(super) fn ns_file(&self, kind: NsKind, ino: u64) -> Result<NsFile, Errno> {
        let open = || {
            let files = self
                .tasks
                .processes()
                .flat_map(|process| process.fds.entries());
            files
                .into_iter()
                .find_map(|(_, entry)| match &entry.file.kind {
                    FileKind::Ns(ns) if ns.kind() == kind.of() && ns.ino() == ino => {
                        Some(ns.clone())
                    }
                    _ => None,
                })
        };
        let found = self.tasks.ns_by_ino(kind, ino);
        found
            .or_else(|| self.vfs.mounted_ns(kind, ino))
            .or_else(open)
            .ok_or(Errno::ENOENT)
    }

    /// A descriptor of the namespace `ns`, which a request on the file of another found: one
    /// that is not in those the caller is in, or under them, is not shown to it.
    pub(super) fn open_ns(&mut self, ns: NsFile) -> SysResult {
        let seen = match &ns {
            NsFile::User(user) => self.cred().user_ns.holds(user),
            NsFile::Pid(pid) => self.proc().pid_ns.holds(pid),
            _ => true,
        };
        if !seen {
            return Err(Errno::EPERM);
        }
        self.install(
            FileKind::Ns(ns),
            OpenFlags::from_bits(open::O_RDONLY),
            Cloexec::Close,
        )
    }

    /// The namespaces of the kinds `flags` names that the process `pid` is in, the user
    /// namespace first.
    fn namespaces_of(&self, pid: Pid, flags: u32) -> Vec<NsFile> {
        let process = self.tasks.get(pid).expect("the caller found it");
        let spaces = self.tasks.spaces_of(pid);
        [
            NsFile::User(process.cred.user_ns.clone()),
            NsFile::Uts(Rc::clone(&spaces.uts)),
            NsFile::Ipc(Rc::clone(&spaces.ipc)),
            NsFile::Net(Rc::clone(&spaces.net)),
            NsFile::Cgroup(Rc::clone(&spaces.cgroup)),
            NsFile::Time(Rc::clone(&spaces.time)),
            NsFile::Pid(Rc::clone(&process.pid_ns)),
            NsFile::Mnt(Rc::clone(self.tasks.mnt_of(process, None))),
        ]
        .into_iter()
        .filter(|ns| flags & ns.kind().flag() != 0)
        .collect()
    }

    /// Whether the caller, once it has `cred`, may enter `ns`: it takes `CAP_SYS_ADMIN` over
    /// the namespace and where the caller is.
    fn may_enter(&self, cred: &Cred, ns: &NsFile) -> Result<(), Errno> {
        let single = self.is_single();
        let alone = !self.shares_place();
        if let NsFile::User(user) = ns {
            // Not the one it is in: that would give back capabilities it gave up.
            if *user == cred.user_ns || !alone || !single {
                return Err(Errno::EINVAL);
            }
            return if cred.can_in(user, cap::SYS_ADMIN) {
                Ok(())
            } else {
                Err(Errno::EPERM)
            };
        }
        if !cred.can_in(&ns.owner(), cap::SYS_ADMIN) || !cred.can_here(cap::SYS_ADMIN) {
            return Err(Errno::EPERM);
        }
        match ns {
            // Into a PID namespace go the children the process has from now on, and only into
            // its own or one under it: there is no way up.
            NsFile::Pid(to) if !self.proc().pid_ns.holds(to) || to.ended() => Err(Errno::EINVAL),
            NsFile::Mnt(_) if !cred.can_here(cap::SYS_CHROOT) => Err(Errno::EPERM),
            NsFile::Mnt(_) if !alone => Err(Errno::EINVAL),
            NsFile::Time(_) if !single => Err(Errno::EUSERS),
            _ => Ok(()),
        }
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
    /// What is mounted or taken away in one is in the other from then on only where the mount
    /// it is in is shared.
    fn unshare_mounts(&mut self, cred: &Cred) -> Result<(), Errno> {
        let from = Rc::clone(self.mnt());
        let old = from.root.get();
        let made = self.tasks.new_mnt(cred, old)?;
        let copies = self
            .vfs
            .copy_namespace(from.ino, made.ino, cred.user_ns.clone())?;
        let copy_of = |vfs: &Vfs, node: Vnode| {
            let mount = vfs.mount_of(node);
            let copy = copies.iter().find(|(from, _)| *from == mount);
            copy.map_or(node, |(_, copy)| node.in_mount(*copy))
        };
        made.root.set(copy_of(self.vfs, old));
        let (root, cwd) = (self.root(), self.cwd());
        let (root, cwd) = (copy_of(self.vfs, root), copy_of(self.vfs, cwd));
        self.set_root(root);
        self.set_cwd(cwd);
        self.enter_mnt(made);
        Ok(())
    }

    /// `pivot_root`: the mount at `new_root` becomes the root of the caller's mount
    /// namespace, and the mount that was is put on `put_old`, a directory under `new_root`.
    /// Every process of the namespace whose root or working directory was the old root has
    /// the new one. Linux does it in the namespace there is from boot too; here that one keeps
    /// its root, which the kernel's own files are named from.
    pub(super) fn pivot_root(&mut self, new_root: &[u8], put_old: &[u8]) -> SysResult {
        if !self.cred().can_in(&self.mnt().owner, cap::SYS_ADMIN) {
            return Err(Errno::EPERM);
        }
        let new = self.resolve_at(DirFd::Cwd, new_root, Follow::Yes)?;
        let put = self.resolve_at(DirFd::Cwd, put_old, Follow::Yes)?;
        let walker = self.walker();
        if !walker.attr(new).is_dir() || !walker.attr(put).is_dir() {
            return Err(Errno::ENOTDIR);
        }
        self.landlock_mounts()?;
        let mnt = Rc::clone(self.mnt());
        let old = self.root();
        if !self.vfs.is_in(new, mnt.ino) || !self.vfs.is_in(old, mnt.ino) {
            return Err(Errno::EINVAL);
        }
        let old_mount = self.vfs.mount_of(old);
        if self.vfs.mount_of(new) == old_mount || self.vfs.mount_of(put) == old_mount {
            return Err(Errno::EBUSY);
        }
        // The namespace there is from boot keeps its root.
        if old == self.vfs.root() {
            return Err(Errno::EINVAL);
        }
        // The old root goes to a place that is reached from the new one. Where the two are one
        // directory, as `pivot_root(".", ".")` names them, it is stacked on the new one:
        // whoever is in it takes it away with `umount2(".")`.
        let mut at = put;
        let mut climb = Climb::from(put);
        while at != new {
            let up = walker.parent_of(at);
            if up == at || !climb.goes(up) {
                return Err(Errno::EINVAL);
            }
            at = up;
        }
        self.vfs.pivot(old, new, put)?;
        if mnt.root.get() == old {
            mnt.root.set(new);
        }
        // Those that share a place are moved as the first of them is.
        for place in self.tasks.places_in(&mnt) {
            for at in [&place.root, &place.cwd] {
                if at.get() == old {
                    at.set(new);
                    self.vfs.acquire(new);
                    self.vfs.release(old);
                }
            }
        }
        Ok(0)
    }
}
