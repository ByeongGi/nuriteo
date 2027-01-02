//! Inodes outside the namespace: one per pipe on pipefs, one per socket on sockfs, and the single
//! anon inode that epoll,
//! eventfd, and inotify files share.

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::{Rc, Weak};

use super::{Attr, DevNumber, FileType, Vfs};
use crate::abi::Timespec;
use crate::file::pipe::Pipe;
use crate::task::Cred;

/// A node reachable only through an open file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum AnonNode {
    /// A pipe's inode, by inode number.
    Pipe(u64),
    /// A socket's inode on sockfs, by inode number.
    Socket(u64),
    /// The shared anon inode, seen through a file of this class.
    Inode(AnonClass),
    /// A namespace, by its kind and inode number: what a link of `/proc/<pid>/ns` leads to.
    Ns(NsKind, u64),
    /// The root of a pseudo filesystem; no file refers to it.
    Root,
}

/// A kind of namespace, as `/proc/<pid>/ns` lists them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum NsKind {
    Cgroup,
    Ipc,
    Mnt,
    Net,
    Pid,
    PidForChildren,
    Time,
    TimeForChildren,
    User,
    Uts,
}

impl NsKind {
    pub(crate) const ALL: [Self; 10] = [
        Self::Cgroup,
        Self::Ipc,
        Self::Mnt,
        Self::Net,
        Self::Pid,
        Self::PidForChildren,
        Self::Time,
        Self::TimeForChildren,
        Self::User,
        Self::Uts,
    ];

    /// The name of the entry in `/proc/<pid>/ns`.
    pub(crate) fn entry(self) -> &'static str {
        match self {
            Self::PidForChildren => "pid_for_children",
            Self::TimeForChildren => "time_for_children",
            other => other.of().name(),
        }
    }

    /// The kind of the namespace itself: the one children are made in is a namespace like
    /// the one the task is in.
    pub(crate) fn of(self) -> Self {
        match self {
            Self::PidForChildren => Self::Pid,
            Self::TimeForChildren => Self::Time,
            other => other,
        }
    }

    fn name(self) -> &'static str {
        match self.of() {
            Self::Cgroup => "cgroup",
            Self::Ipc => "ipc",
            Self::Mnt => "mnt",
            Self::Net => "net",
            Self::Pid | Self::PidForChildren => "pid",
            Self::Time | Self::TimeForChildren => "time",
            Self::User => "user",
            Self::Uts => "uts",
        }
    }

    /// The `CLONE_NEW*` flag that makes one.
    pub(crate) fn flag(self) -> u32 {
        match self.of() {
            Self::Cgroup => 0x0200_0000,
            Self::Ipc => 0x0800_0000,
            Self::Mnt => 0x0002_0000,
            Self::Net => 0x4000_0000,
            Self::Pid | Self::PidForChildren => 0x2000_0000,
            Self::Time | Self::TimeForChildren => 0x80,
            Self::User => 0x1000_0000,
            Self::Uts => 0x0400_0000,
        }
    }

    /// The inode number of the namespace there is from boot: the fixed ones of Linux
    /// (`PROC_UTS_INIT_INO` and the like), and for the two Linux numbers as it boots, what it
    /// usually gives them.
    pub(crate) fn boot_ino(self) -> u64 {
        match self.of() {
            Self::Ipc => 0xefff_ffff,
            Self::Uts => 0xefff_fffe,
            Self::User => 0xefff_fffd,
            Self::Pid | Self::PidForChildren => 0xefff_fffc,
            Self::Cgroup => 0xefff_fffb,
            Self::Time | Self::TimeForChildren => 0xefff_fffa,
            Self::Net => 0xf000_0000,
            Self::Mnt => 0xf000_0001,
        }
    }
}

/// What an anon-inode file is, as its `/proc/<pid>/fd` link names it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum AnonClass {
    Eventpoll,
    Eventfd,
    Mqueue,
    Inotify,
    Fanotify,
    Landlock,
    Fscontext,
    Program,
    BpfMap,
    Perf,
    Uring,
    Timerfd,
    Userfaultfd,
    Signalfd,
    Pidfd,
}

impl AnonNode {
    /// The name Linux shows for the file, such as `pipe:[12]` or `anon_inode:[eventfd]`.
    pub(crate) fn name(self) -> Vec<u8> {
        match self {
            Self::Pipe(ino) => format!("pipe:[{ino}]").into_bytes(),
            Self::Socket(ino) => format!("socket:[{ino}]").into_bytes(),
            Self::Inode(AnonClass::Eventpoll) => b"anon_inode:[eventpoll]".to_vec(),
            Self::Inode(AnonClass::Eventfd) => b"anon_inode:[eventfd]".to_vec(),
            Self::Inode(AnonClass::Mqueue) => b"anon_inode:[mqueue]".to_vec(),
            Self::Inode(AnonClass::Inotify) => b"anon_inode:inotify".to_vec(),
            Self::Inode(AnonClass::Fanotify) => b"anon_inode:[fanotify]".to_vec(),
            Self::Inode(AnonClass::Fscontext) => b"anon_inode:[fscontext]".to_vec(),
            Self::Inode(AnonClass::Program) => b"anon_inode:bpf-prog".to_vec(),
            Self::Inode(AnonClass::BpfMap) => b"anon_inode:bpf-map".to_vec(),
            Self::Inode(AnonClass::Landlock) => b"anon_inode:landlock-ruleset".to_vec(),
            Self::Inode(AnonClass::Perf) => b"anon_inode:[perf_event]".to_vec(),
            Self::Inode(AnonClass::Uring) => b"anon_inode:[io_uring]".to_vec(),
            Self::Inode(AnonClass::Userfaultfd) => b"anon_inode:[userfaultfd]".to_vec(),
            Self::Inode(AnonClass::Timerfd) => b"anon_inode:[timerfd]".to_vec(),
            Self::Inode(AnonClass::Signalfd) => b"anon_inode:[signalfd]".to_vec(),
            Self::Inode(AnonClass::Pidfd) => b"anon_inode:[pidfd]".to_vec(),
            Self::Ns(kind, ino) => format!("{}:[{ino}]", kind.name()).into_bytes(),
            Self::Root => b"/".to_vec(),
        }
    }
}

/// Metadata of one pipe inode; it lives while any end of the pipe is open.
#[derive(Debug, Clone)]
pub(crate) struct PipeInode {
    /// The pipe, for opening it again through `/proc/<pid>/fd`.
    pub(crate) pipe: Weak<RefCell<Pipe>>,
    pub(crate) uid: u32,
    pub(crate) gid: u32,
    pub(crate) perm: u32,
    pub(crate) atime: Timespec,
    pub(crate) mtime: Timespec,
    pub(crate) ctime: Timespec,
    refs: u32,
}

/// Owner and times of one socket inode; it lives while any file refers to the socket.
#[derive(Debug, Clone)]
pub(crate) struct SocketInode {
    pub(crate) uid: u32,
    pub(crate) gid: u32,
    pub(crate) perm: u32,
    pub(crate) atime: Timespec,
    pub(crate) mtime: Timespec,
    pub(crate) ctime: Timespec,
    refs: u32,
}

/// Pipe and socket inodes by number.
#[derive(Debug, Default)]
pub(crate) struct AnonInodes {
    pipes: BTreeMap<u64, PipeInode>,
    sockets: BTreeMap<u64, SocketInode>,
    next_ino: u64,
}

/// Inode number of the shared anon inode.
const ANON_INO: u64 = 1;

impl Vfs {
    /// Allocates the inode of a new pipe, owned by `cred`; the caller acquires it per open end.
    pub(crate) fn new_pipe_inode(&mut self, cred: &Cred, now: Timespec) -> u64 {
        self.anon.next_ino += 1;
        let ino = self.anon.next_ino;
        self.anon.pipes.insert(
            ino,
            PipeInode {
                pipe: Weak::new(),
                uid: cred.uid,
                gid: cred.gid,
                perm: 0o600,
                atime: now,
                mtime: now,
                ctime: now,
                refs: 0,
            },
        );
        ino
    }

    /// The buffers of the pipes that `uid` made.
    pub(crate) fn pipe_pages(&self, uid: u32) -> usize {
        let theirs = self.anon.pipes.values().filter(|inode| inode.uid == uid);
        theirs
            .filter_map(|inode| inode.pipe.upgrade())
            .map(|pipe| pipe.borrow().slots())
            .sum()
    }

    /// Allocates the sockfs inode of a new socket, owned by `cred`, with mode 0777.
    pub(crate) fn new_socket_inode(&mut self, cred: &Cred, now: Timespec) -> u64 {
        self.anon.next_ino += 1;
        let ino = self.anon.next_ino;
        self.anon.sockets.insert(
            ino,
            SocketInode {
                uid: cred.uid,
                gid: cred.gid,
                perm: 0o777,
                atime: now,
                mtime: now,
                ctime: now,
                refs: 0,
            },
        );
        ino
    }

    pub(crate) fn socket_inode(&self, ino: u64) -> &SocketInode {
        &self.anon.sockets[&ino]
    }

    pub(crate) fn pipe_inode(&self, ino: u64) -> &PipeInode {
        &self.anon.pipes[&ino]
    }

    pub(crate) fn socket_inode_mut(&mut self, ino: u64) -> &mut SocketInode {
        self.anon
            .sockets
            .get_mut(&ino)
            .expect("open sockets have inodes")
    }

    pub(crate) fn pipe_inode_mut(&mut self, ino: u64) -> &mut PipeInode {
        self.anon
            .pipes
            .get_mut(&ino)
            .expect("open pipes have inodes")
    }

    /// The pipe behind a pipe inode.
    pub(crate) fn pipe(&self, ino: u64) -> Rc<RefCell<Pipe>> {
        self.anon.pipes[&ino]
            .pipe
            .upgrade()
            .expect("a pipe inode lives no longer than its pipe")
    }

    pub(super) fn acquire_anon(&mut self, node: AnonNode) {
        match node {
            AnonNode::Pipe(ino) => self.pipe_inode_mut(ino).refs += 1,
            AnonNode::Socket(ino) => self.socket_inode_mut(ino).refs += 1,
            AnonNode::Inode(_) | AnonNode::Ns(..) | AnonNode::Root => {}
        }
    }

    pub(super) fn release_anon(&mut self, node: AnonNode) {
        match node {
            AnonNode::Pipe(ino) => {
                let inode = self.pipe_inode_mut(ino);
                inode.refs -= 1;
                if inode.refs == 0 {
                    self.anon.pipes.remove(&ino);
                }
            }
            AnonNode::Socket(ino) => {
                let inode = self.socket_inode_mut(ino);
                inode.refs -= 1;
                if inode.refs == 0 {
                    self.anon.sockets.remove(&ino);
                }
            }
            AnonNode::Inode(_) | AnonNode::Ns(..) | AnonNode::Root => {}
        }
    }

    pub(super) fn anon_attr(&self, node: AnonNode) -> Attr {
        let (kind, ino, owner, times, mount) = match node {
            AnonNode::Pipe(ino) => {
                let inode = &self.anon.pipes[&ino];
                let times = (inode.atime, inode.mtime, inode.ctime);
                let owner = (inode.uid, inode.gid, inode.perm);
                (FileType::Fifo, ino, owner, times, self.pipefs)
            }
            AnonNode::Socket(ino) => {
                let inode = &self.anon.sockets[&ino];
                let times = (inode.atime, inode.mtime, inode.ctime);
                let owner = (inode.uid, inode.gid, inode.perm);
                (FileType::Socket, ino, owner, times, self.sockfs)
            }
            AnonNode::Ns(_, ino) => {
                let boot = (self.boot, self.boot, self.boot);
                let owner = (Cred::ROOT.uid, Cred::ROOT.gid, 0o444);
                (FileType::Regular, ino, owner, boot, self.anonfs)
            }
            AnonNode::Inode(_) | AnonNode::Root => {
                let boot = (self.boot, self.boot, self.boot);
                let owner = (Cred::ROOT.uid, Cred::ROOT.gid, 0o600);
                (FileType::Anon, ANON_INO, owner, boot, self.anonfs)
            }
        };
        Attr {
            kind,
            perm: owner.2,
            uid: owner.0,
            gid: owner.1,
            nlink: 1,
            size: 0,
            blocks: 0,
            blksize: 4096,
            rdev: DevNumber::NONE,
            ino,
            mount,
            atime: times.0,
            mtime: times.1,
            ctime: times.2,
            btime: times.2,
        }
    }
}
