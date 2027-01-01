//! `/proc/<pid>/fdinfo`: what is known of a descriptor, and of some kinds of file what they are
//! set to, in the words of Linux `seq_show` and the `show_fdinfo` of each kind.

use std::fmt::Write;
use std::rc::Rc;

use super::{InodeId, MountId, Vfs, Vnode, Walker, watch};
use crate::abi::{Cloexec, Fd, open};
use crate::file::fanotify::Fid;
use crate::file::{FileKind, OpenFile};
use crate::task::Pid;

impl Walker<'_> {
    /// The file of descriptor `fd` of process `pid`, as a reader in the instance of `/proc`
    /// that is mounted as `mount` sees it.
    pub(super) fn fdinfo(&self, mount: MountId, pid: Pid, fd: u32) -> Vec<u8> {
        let entry = self
            .tasks
            .get(pid)
            .and_then(|process| process.fds.get(Fd::new(fd)).ok());
        let Some(entry) = entry else {
            return Vec::new();
        };
        let file = &*entry.file;
        let attr = self.attr(file.kind.vnode());
        let cloexec = if entry.cloexec == Cloexec::Close {
            open::O_CLOEXEC
        } else {
            0
        };
        let mut out = format!(
            "pos:\t{}\nflags:\t0{:o}\nmnt_id:\t{}\nino:\t{}\n",
            file.offset.get(),
            file.flags.get().bits() | cloexec,
            Vfs::mount_number(attr.mount),
            attr.ino,
        );
        self.write_kind(&mut out, mount, file)
            .expect("write to string");
        out.into_bytes()
    }

    fn write_kind(&self, out: &mut String, mount: MountId, file: &OpenFile) -> std::fmt::Result {
        match &file.kind {
            FileKind::EventFd(eventfd) => {
                let eventfd = eventfd.borrow();
                writeln!(out, "eventfd-count: {:16x}", eventfd.count)?;
                let semaphore = u8::from(eventfd.semaphore);
                writeln!(out, "eventfd-semaphore: {semaphore}")
            }
            FileKind::SignalFd(signals) => {
                writeln!(out, "sigmask:\t{:016x}", signals.borrow().mask.raw())
            }
            FileKind::PidFd(of) => {
                let pid = of.borrow().pid;
                let viewer = self.viewer(mount);
                // Reaped, it has no number left; one the reader does not see has none for it.
                let Some(process) = self.tasks.get(pid) else {
                    return writeln!(out, "Pid:\t-1");
                };
                let number = viewer.number(pid.as_u32());
                write!(out, "Pid:\t{number}\nNSpid:\t{number}")?;
                let mut inner = Vec::new();
                let mut ns = Some(Rc::clone(&process.pid_ns));
                while let Some(of) = ns.filter(|ns| number != 0 && !Rc::ptr_eq(ns, &viewer)) {
                    inner.push(of.number(pid.as_u32()));
                    ns = of.parent.clone();
                }
                for number in inner.iter().rev() {
                    write!(out, "\t{number}")?;
                }
                writeln!(out)
            }
            FileKind::Inotify(inotify) => {
                let owner = watch::inotify_owner(inotify);
                let mut marks = self.vfs.watches.marks_of(&owner);
                // The newest first.
                marks.sort_by_key(|(_, wd, _)| std::cmp::Reverse(*wd));
                for (node, wd, mask) in marks {
                    write!(out, "inotify wd:{wd:x} ")?;
                    self.write_node(out, node, |out| {
                        write!(out, "mask:{mask:x} ignored_mask:0 ")
                    })?;
                }
                Ok(())
            }
            FileKind::Fanotify(group) => {
                let (made, opens) = {
                    let group = group.borrow();
                    (group.made, group.opens)
                };
                writeln!(out, "fanotify flags:{made:x} event-flags:{opens:x}")?;
                for listed in self.vfs.watches.fan.marks_of(group) {
                    let words = format!(
                        "mflags:{:x} mask:{:x} ignored_mask:{:x}",
                        listed.flags, listed.mask, listed.ignore
                    );
                    match listed.target {
                        super::fanwatch::Target::Mount(mount) => {
                            let number = Vfs::mount_number(mount);
                            writeln!(out, "fanotify mnt_id:{number:x} {words}")?;
                        }
                        super::fanwatch::Target::Filesystem(mount) => {
                            let dev = self.vfs.kernel_dev(mount);
                            writeln!(out, "fanotify sdev:{dev:x} {words}")?;
                        }
                        super::fanwatch::Target::Node(node) => {
                            out.push_str("fanotify ");
                            self.write_node(out, node, |out| write!(out, "{words} "))?;
                        }
                    }
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }

    /// The line of a mark on a file, which ends with the handle of the file when it has one.
    fn write_node(
        &self,
        out: &mut String,
        node: Vnode,
        words: impl FnOnce(&mut String) -> std::fmt::Result,
    ) -> std::fmt::Result {
        let dev = self.vfs.kernel_dev(self.vfs.mount_of(node));
        write!(out, "ino:{:x} sdev:{dev:x} ", self.ino_of(node))?;
        words(out)?;
        if let Some(id) = node.inode() {
            let handle = self.vfs.fid(id).handle();
            write!(
                out,
                "fhandle-bytes:{:x} fhandle-type:{:x} f_handle:",
                handle.len(),
                Fid::TYPE
            )?;
            for byte in handle {
                write!(out, "{byte:02x}")?;
            }
        }
        out.push('\n');
        Ok(())
    }

    fn ino_of(&self, node: Vnode) -> u64 {
        match node {
            Vnode::Inode(InodeId { ino, .. }) => ino.0,
            node => self.attr(node).ino,
        }
    }
}

impl Vfs {
    /// The device of a filesystem as the kernel has it in one word: the minor number below the
    /// 12 bits of the major.
    fn kernel_dev(&self, mount: MountId) -> u64 {
        let dev = self.mount_entry(mount).dev;
        u64::from(dev.major) << 20 | u64::from(dev.minor)
    }
}
