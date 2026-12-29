//! `unshare` and `setns`.
//!
//! A UTS and an IPC namespace are made; see [`crate::task::ns`]. A kernel built without a kind of
//! namespace answers `EINVAL` to the flag that makes one, and so does this.

use std::rc::Rc;

use super::{Cx, SysResult};
use crate::abi::{Errno, Fd};
use crate::file::FileKind;
use crate::task::caps::cap;
use crate::task::ns::NsFile;
use crate::vfs::NsKind;

const CLONE_VM: u32 = 0x100;
const CLONE_FS: u32 = 0x200;
const CLONE_FILES: u32 = 0x400;
const CLONE_SIGHAND: u32 = 0x800;
const CLONE_THREAD: u32 = 0x1_0000;
const CLONE_SYSVSEM: u32 = 0x4_0000;

/// The flags of every kind of namespace.
fn namespaces() -> u32 {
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
        // directory are the process's too.
        if flags & shared != 0 && self.proc().tasks.len() > 1 {
            return Err(Errno::EINVAL);
        }
        if flags & NsKind::User.flag() != 0 {
            return Err(Errno::EINVAL);
        }
        let made = flags & namespaces();
        if made != 0 {
            if !self.cred().can(cap::SYS_ADMIN) {
                return Err(Errno::EPERM);
            }
            if made & !(NsKind::Uts.flag() | NsKind::Ipc.flag()) != 0 {
                return Err(Errno::EINVAL);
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
                (
                    (nstype & NsKind::Uts.flag() != 0).then(|| self.tasks.uts_of(pid)),
                    (nstype & NsKind::Ipc.flag() != 0).then(|| self.tasks.ipc_of(pid)),
                )
            }
            _ => return Err(Errno::EINVAL),
        };
        if let Some(uts) = uts {
            self.me_mut().uts = uts;
        }
        if let Some(ipc) = ipc {
            self.me_mut().ipc = ipc;
        }
        Ok(0)
    }
}
