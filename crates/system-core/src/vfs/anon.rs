//! Inodes outside the namespace: one per pipe on pipefs, and the single anon inode that epoll,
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
    /// The shared anon inode, seen through a file of this class.
    Inode(AnonClass),
    /// The root of a pseudo filesystem; no file refers to it.
    Root,
}

/// What an anon-inode file is, as its `/proc/<pid>/fd` link names it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum AnonClass {
    Eventpoll,
    Eventfd,
    Inotify,
}

impl AnonNode {
    /// The name Linux shows for the file, such as `pipe:[12]` or `anon_inode:[eventfd]`.
    pub(crate) fn name(self) -> Vec<u8> {
        match self {
            Self::Pipe(ino) => format!("pipe:[{ino}]").into_bytes(),
            Self::Inode(AnonClass::Eventpoll) => b"anon_inode:[eventpoll]".to_vec(),
            Self::Inode(AnonClass::Eventfd) => b"anon_inode:[eventfd]".to_vec(),
            Self::Inode(AnonClass::Inotify) => b"anon_inode:inotify".to_vec(),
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

/// Pipe inodes by number.
#[derive(Debug, Default)]
pub(crate) struct AnonInodes {
    pipes: BTreeMap<u64, PipeInode>,
    next_ino: u64,
}

/// Inode number of the shared anon inode.
const ANON_INO: u64 = 1;

impl Vfs {
    /// Allocates the inode of a new pipe, owned by `cred`; the caller acquires it per open end.
    pub(crate) fn new_pipe_inode(&mut self, cred: Cred, now: Timespec) -> u64 {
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
        if let AnonNode::Pipe(ino) = node {
            self.pipe_inode_mut(ino).refs += 1;
        }
    }

    pub(super) fn release_anon(&mut self, node: AnonNode) {
        if let AnonNode::Pipe(ino) = node {
            let inode = self.pipe_inode_mut(ino);
            inode.refs -= 1;
            if inode.refs == 0 {
                self.anon.pipes.remove(&ino);
            }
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
