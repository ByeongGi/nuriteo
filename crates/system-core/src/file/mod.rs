//! Per-process descriptor tables and shared open file descriptions.

pub(crate) mod bell;
pub(crate) mod epoll;
pub(crate) mod eventfd;
pub(crate) mod fanotify;
pub(crate) mod fscontext;
pub(crate) mod inotify;
pub(crate) mod mqueue;
pub(crate) mod perf;
pub(crate) mod pipe;
pub(crate) mod pty;
pub(crate) mod signalfd;
pub(crate) mod timerfd;
pub(crate) mod uring;
pub(crate) mod userfault;

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use crate::abi::inotify::{IN_CLOSE_NOWRITE, IN_CLOSE_WRITE};
use crate::abi::{Access, Cloexec, Errno, Fd, OpenFlags, epoll as bits, open};
use crate::bpf::Object;
use crate::socket::SocketRef;
use crate::vfs::fanwatch::Scope;
use crate::vfs::{
    AnonClass, AnonNode, DevNumber, InodeId, MountId, ProcNode, Vfs, Vnode, fuse, watch,
};
use crate::wait::{Queues, WaitKey};
use epoll::Epoll;
use eventfd::EventFd;
use pipe::{End, Pipe};
use pty::Pty;
use signalfd::{PidFd, SignalFd};
use timerfd::TimerFd;

/// What `poll` reports for files without a poll operation, as Linux `DEFAULT_POLLMASK`.
const ALWAYS_READY: u32 = bits::EPOLLIN | bits::EPOLLOUT | bits::EPOLLRDNORM | bits::EPOLLWRNORM;

/// A character device the kernel drives, by its Linux device number.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Device {
    Null,
    Zero,
    Full,
    Random,
    Urandom,
    /// `/dev/loop-control`, which says which loop device is free.
    LoopControl,
    /// `/dev/userfaultfd`, which makes userfaultfds.
    Userfaultfd,
    /// The block device `/dev/loopN`.
    Loop(u32),
}

impl Device {
    /// The driver for a device number; Linux fails `open` with `ENXIO` when none exists.
    pub(crate) fn for_number(number: DevNumber) -> Result<Self, Errno> {
        Ok(match (number.major, number.minor) {
            (1, 3) => Self::Null,
            (1, 5) => Self::Zero,
            (1, 7) => Self::Full,
            (1, 8) => Self::Random,
            (1, 9) => Self::Urandom,
            (10, 237) => Self::LoopControl,
            (10, 126) => Self::Userfaultfd,
            _ => return Err(Errno::ENXIO),
        })
    }

    /// The driver for the number of a block device, of which there are the loop devices.
    pub(crate) fn for_block(number: DevNumber) -> Result<Self, Errno> {
        use crate::vfs::loopdev::{LOOP_MAJOR, LOOPS};
        if number.major == LOOP_MAJOR && number.minor < LOOPS {
            Ok(Self::Loop(number.minor))
        } else {
            Err(Errno::ENXIO)
        }
    }
}

/// What an open file description refers to.
#[derive(Debug, Clone)]
pub(crate) enum FileKind {
    Regular(InodeId),
    Directory(Vnode),
    Device(InodeId, Device),
    /// A file of `/proc` or `/sys`, with what it says.
    Proc(MountId, ProcNode, bell::ProcFile),
    /// An `O_PATH` descriptor: usable as a `dirfd` and for metadata, not for I/O.
    Path(Vnode),
    /// The read end of a pipe. For one of a named pipe that had no writer when it was opened,
    /// how many writers there had been.
    PipeRead(Rc<RefCell<Pipe>>, Option<u32>),
    PipeWrite(Rc<RefCell<Pipe>>),
    /// A named pipe opened `O_RDWR`: both ends in one description.
    PipeBoth(Rc<RefCell<Pipe>>),
    Epoll(Rc<RefCell<Epoll>>),
    EventFd(Rc<RefCell<EventFd>>),
    /// A POSIX message queue.
    Mqueue(Rc<RefCell<mqueue::Mqueue>>),
    TimerFd(Rc<RefCell<TimerFd>>),
    UserFault(Rc<RefCell<userfault::UserFault>>),
    SignalFd(Rc<RefCell<SignalFd>>),
    PidFd(Rc<RefCell<PidFd>>),
    Inotify(Rc<RefCell<inotify::Inotify>>),
    /// A fanotify group.
    Fanotify(Rc<RefCell<fanotify::Fanotify>>),
    /// An event `perf_event_open` made.
    Perf(Rc<RefCell<perf::Event>>),
    /// An io_uring.
    Ring(Rc<RefCell<uring::Ring>>),
    /// A Landlock ruleset being filled.
    Landlock(Rc<RefCell<crate::task::landlock::Ruleset>>),
    /// A filesystem that `fsopen` makes or `fspick` changes.
    FsContext(Rc<RefCell<fscontext::FsContext>>),
    /// A program `bpf` loaded.
    Bpf(crate::bpf::Object),
    /// A namespace, opened through `/proc/<pid>/ns`.
    Ns(crate::task::ns::NsFile),
    Socket(SocketRef),
    /// `/dev/fuse`: the end of a filesystem's server.
    Fuse(InodeId, Rc<fuse::Device>),
    /// `/dev/net/tun`, and the interface it is attached to.
    Tun(InodeId, crate::inet::tun::TunRef),
    /// A pty master, opened through the `/dev/ptmx` inode.
    PtyMaster(Rc<RefCell<Pty>>, InodeId),
    /// A pty slave, opened through `/dev/pts/N` or `/dev/tty`.
    /// The last is how often the terminal was hung up when it was opened.
    PtySlave(Rc<RefCell<Pty>>, InodeId, u32),
}

impl FileKind {
    pub(crate) fn vnode(&self) -> Vnode {
        match self {
            Self::Regular(id)
            | Self::Device(id, _)
            | Self::Fuse(id, _)
            | Self::Tun(id, _)
            | Self::PtyMaster(_, id)
            | Self::PtySlave(_, id, _) => Vnode::Inode(*id),
            Self::Directory(node) | Self::Path(node) => *node,
            Self::Proc(mount, node, _) => Vnode::Proc(*mount, *node),
            Self::PipeRead(pipe, _) | Self::PipeWrite(pipe) | Self::PipeBoth(pipe) => {
                Vnode::Anon(AnonNode::Pipe(pipe.borrow().ino))
            }
            Self::Epoll(_) => Vnode::Anon(AnonNode::Inode(AnonClass::Eventpoll)),
            Self::EventFd(_) => Vnode::Anon(AnonNode::Inode(AnonClass::Eventfd)),
            Self::Mqueue(_) => Vnode::Anon(AnonNode::Inode(AnonClass::Mqueue)),
            Self::UserFault(_) => Vnode::Anon(AnonNode::Inode(AnonClass::Userfaultfd)),
            Self::TimerFd(_) => Vnode::Anon(AnonNode::Inode(AnonClass::Timerfd)),
            Self::SignalFd(_) => Vnode::Anon(AnonNode::Inode(AnonClass::Signalfd)),
            Self::PidFd(_) => Vnode::Anon(AnonNode::Inode(AnonClass::Pidfd)),
            Self::Inotify(_) => Vnode::Anon(AnonNode::Inode(AnonClass::Inotify)),
            Self::Fanotify(_) => Vnode::Anon(AnonNode::Inode(AnonClass::Fanotify)),
            Self::FsContext(_) => Vnode::Anon(AnonNode::Inode(AnonClass::Fscontext)),
            Self::Bpf(Object::Program(_)) => Vnode::Anon(AnonNode::Inode(AnonClass::Program)),
            Self::Bpf(Object::Map(_)) => Vnode::Anon(AnonNode::Inode(AnonClass::BpfMap)),
            Self::Landlock(_) => Vnode::Anon(AnonNode::Inode(AnonClass::Landlock)),
            Self::Ns(ns) => Vnode::Anon(AnonNode::Ns(ns.kind(), ns.ino())),
            Self::Perf(_) => Vnode::Anon(AnonNode::Inode(AnonClass::Perf)),
            Self::Ring(_) => Vnode::Anon(AnonNode::Inode(AnonClass::Uring)),
            Self::Socket(sock) => Vnode::Anon(AnonNode::Socket(sock.borrow().ino)),
        }
    }

    /// Readiness as epoll bits: the one answer `ppoll`, epoll, and blocking reads share.
    pub(crate) fn poll(&self) -> u32 {
        match self {
            Self::PipeRead(pipe, before) => {
                let pipe = pipe.borrow();
                let events = pipe.poll(End::Read);
                // Nobody hung up who was never there.
                if *before == Some(pipe.opened) {
                    events & !bits::EPOLLHUP
                } else {
                    events
                }
            }
            Self::PipeWrite(pipe) => pipe.borrow().poll(End::Write),
            Self::PipeBoth(pipe) => {
                let pipe = pipe.borrow();
                pipe.poll(End::Read) | pipe.poll(End::Write)
            }
            Self::EventFd(eventfd) => eventfd.borrow().poll(),
            Self::Mqueue(queue) => queue.borrow().poll(),
            Self::TimerFd(timer) => timer.borrow().poll(),
            Self::UserFault(file) => file.borrow().poll(),
            Self::SignalFd(signals) => signals.borrow().poll(),
            Self::PidFd(process) => process.borrow().poll(),
            Self::Inotify(inotify) => inotify.borrow().poll(),
            Self::Fanotify(group) => group.borrow().poll(),
            Self::Ring(ring) => ring.borrow().poll(),
            Self::Perf(event) => event.borrow().poll(),
            Self::Socket(sock) => sock.borrow().poll(),
            Self::Fuse(_, device) => device.conn().borrow().poll(),
            Self::Tun(_, tun) => tun.borrow().poll(),
            Self::PtyMaster(pty, _) => pty.borrow().master_poll(),
            Self::PtySlave(pty, _, opened) => pty.borrow().slave_poll(*opened),
            Self::Epoll(epoll) if epoll.borrow().ready() => bits::EPOLLIN | bits::EPOLLRDNORM,
            Self::Epoll(_) => 0,
            Self::Proc(.., file) => file.poll(),
            // Linux's answer for a map that has nothing to wait for.
            Self::Bpf(Object::Map(_)) => bits::EPOLLERR,
            Self::Regular(_)
            | Self::Directory(_)
            | Self::Device(..)
            | Self::Landlock(_)
            | Self::FsContext(_)
            | Self::Bpf(Object::Program(_))
            | Self::Ns(_)
            | Self::Path(_) => ALWAYS_READY,
        }
    }

    /// A program was told what [`Self::poll`] says: some files say a thing once.
    pub(crate) fn polled(&self) {
        if let Self::Proc(.., file) = self {
            file.polled();
        }
    }

    /// Whether epoll may watch the file; Linux refuses files without a poll operation.
    pub(crate) fn pollable(&self) -> bool {
        self.queues().is_some()
            || matches!(
                self,
                Self::Epoll(_)
                    | Self::Bpf(Object::Map(_))
                    | Self::Device(_, Device::Random | Device::Urandom)
            )
    }

    /// Adds the keys that fire when the file's readiness may change.
    pub(crate) fn wait_keys(&self, keys: &mut Vec<WaitKey>) {
        match self {
            Self::Epoll(epoll) => epoll.borrow().wait_keys(keys),
            other => keys.extend(other.queues().iter().flat_map(Queues::keys)),
        }
    }

    /// Wakeups the file's read and write wait queues have seen, for edge-triggered epoll.
    pub(crate) fn wakes(&self) -> (u64, u64) {
        match self {
            Self::Epoll(epoll) => epoll.borrow().wakes(),
            other => other
                .queues()
                .map_or((0, 0), |queues| (queues.readable, queues.writable)),
        }
    }

    /// Whether a wake of the queue `id`, of its readers or its writers, is news for this
    /// file: the reading end of a pipe has none from the writers' side, nor the other way.
    pub(crate) fn hears(&self, id: crate::wait::FileId, reading: bool) -> bool {
        let listens = match self {
            Self::PipeRead(..) => reading,
            Self::PipeWrite(_) => !reading,
            _ => true,
        };
        listens && self.queues().is_some_and(|queues| queues.id == id)
    }

    /// Whether readiness of the file can be waited for, and so signalled.
    pub(crate) fn waitable(&self) -> bool {
        self.queues().is_some()
    }

    fn queues(&self) -> Option<Queues> {
        match self {
            Self::PipeRead(pipe, _) | Self::PipeWrite(pipe) | Self::PipeBoth(pipe) => {
                Some(pipe.borrow().queues)
            }
            Self::EventFd(eventfd) => Some(eventfd.borrow().queues),
            Self::Mqueue(queue) => Some(queue.borrow().queues),
            Self::TimerFd(timer) => Some(timer.borrow().queues),
            Self::UserFault(file) => Some(file.borrow().queues),
            Self::SignalFd(signals) => Some(signals.borrow().queues),
            Self::PidFd(process) => Some(process.borrow().queues),
            Self::Inotify(inotify) => Some(inotify.borrow().queues),
            Self::Fanotify(group) => Some(group.borrow().queues),
            Self::Ring(ring) => Some(ring.borrow().queues),
            Self::Perf(event) => Some(event.borrow().queues),
            Self::Socket(sock) => Some(sock.borrow().queues),
            Self::Fuse(_, device) => Some(device.conn().borrow().queues),
            Self::Tun(_, tun) => Some(tun.borrow().queues),
            Self::Epoll(epoll) => Some(epoll.borrow().queues),
            Self::PtyMaster(pty, _) => Some(pty.borrow().master_queues),
            Self::PtySlave(pty, ..) => Some(pty.borrow().slave_queues),
            Self::Proc(.., file) => file.queues(),
            Self::Regular(_)
            | Self::Directory(_)
            | Self::Device(..)
            | Self::Landlock(_)
            | Self::FsContext(_)
            | Self::Bpf(_)
            | Self::Ns(_)
            | Self::Path(_) => None,
        }
    }

    /// Whether the file has a position; `lseek`, `pread`, and `pwrite` fail with `ESPIPE`
    /// on the rest.
    pub(crate) fn seekable(&self) -> bool {
        !matches!(
            self,
            Self::PipeRead(..)
                | Self::PipeWrite(_)
                | Self::PipeBoth(_)
                | Self::Epoll(_)
                | Self::EventFd(_)
                | Self::Mqueue(_)
                | Self::TimerFd(_)
                | Self::UserFault(_)
                | Self::SignalFd(_)
                | Self::PidFd(_)
                | Self::Inotify(_)
                | Self::Fanotify(_)
                | Self::Landlock(_)
                | Self::FsContext(_)
                | Self::Bpf(_)
                | Self::Ns(_)
                | Self::Perf(_)
                | Self::Ring(_)
                | Self::Socket(_)
                | Self::Fuse(..)
                | Self::Tun(..)
                | Self::PtyMaster(..)
                | Self::PtySlave(..)
        )
    }
}

/// An open file description; `dup` shares it, so the offset and status flags are shared.
#[derive(Debug)]
pub(crate) struct OpenFile {
    /// One of the files the kernel has open, for as long as this is there.
    pub(crate) _counted: Rc<()>,
    pub(crate) flags: Cell<OpenFlags>,
    pub(crate) offset: Cell<u64>,
    /// Set where the Landlock domain of the opener denied truncating the file: `ftruncate`
    /// through this description is refused, whoever holds it.
    pub(crate) no_truncate: Cell<bool>,
    /// It is one of those that keep its file from being executed: a file opened for writing,
    /// and not the first description of one in memory, which no `open` made.
    pub(crate) writes: Cell<bool>,
    /// Whether the `open` that made the description made the file too.
    pub(crate) created: Cell<bool>,
    /// For a descriptor of a tree of mounts of its own, the number of that: unless it was
    /// mounted somewhere, it goes with the description.
    pub(crate) tree: Cell<Option<u64>>,
    /// For a file about a process in `/proc`, which of the processes of that id it was.
    pub(crate) generation: u32,
    /// For a file of a control group, or of one that sets something, who opened it.
    pub(crate) opener: Option<Box<Opener>>,
    /// It was given to a fanotify group with an event: what is done to it is no event.
    pub(crate) quiet: bool,
    /// For a file of a filesystem a program serves, what its server calls the open file.
    pub(crate) fuse: Option<Rc<fuse::Handle>>,
    pub(crate) kind: FileKind,
}

/// Who opened a file that sets something: what is written through it is done by their rights
/// and to the namespaces they were in, so that one with more rights, or in others, that was
/// handed the descriptor lends neither.
#[derive(Debug)]
pub(crate) struct Opener {
    pub(crate) cred: crate::task::Cred,
    pub(crate) spaces: crate::task::ns::Spaces,
    pub(crate) pid_ns: Rc<crate::task::ns::PidNs>,
}

impl OpenFile {
    /// Its status flags were set: a userfaultfd goes by one where only the file is at hand.
    pub(crate) fn told_flags(&self) {
        if let FileKind::UserFault(file) = &self.kind {
            let nonblocking = self.flags.get().has(open::O_NONBLOCK);
            file.borrow().nonblocking.set(nonblocking);
        }
    }

    /// Whether it has a position; see [`FileKind::seekable`].
    pub(crate) fn seekable(&self) -> bool {
        self.kind.seekable() && self.fuse.as_ref().is_none_or(|handle| handle.seekable())
    }

    /// How the description may be accessed; an `O_PATH` descriptor allows neither.
    pub(crate) fn access(&self) -> Access {
        if self.flags.get().has(open::O_PATH) {
            Access::None
        } else {
            self.flags.get().access()
        }
    }
}

/// What closing the last reference to an open file leaves for the caller to finish.
#[derive(Debug)]
pub(crate) enum Closed {
    Nothing,
    /// A pty whose last master closed: its session must be hung up.
    Pty(Rc<RefCell<Pty>>),
    /// A socket whose last file closed: its connection and names must go.
    Socket(SocketRef),
    /// A userfaultfd: the threads that wait for it must go on.
    UserFault(Rc<RefCell<userfault::UserFault>>),
    /// An event, which goes on while it is mapped.
    Perf(Rc<RefCell<perf::Event>>),
}

/// Drops one reference to an open file description, closing it when it was the last.
pub(crate) fn release(file: Rc<OpenFile>, vfs: &mut Vfs, woken: &mut Vec<WaitKey>) -> Closed {
    let description = Rc::as_ptr(&file).addr();
    let Ok(file) = Rc::try_unwrap(file) else {
        return Closed::Nothing;
    };
    // The last descriptor of the description is closed: its `flock` lock goes, and the record
    // locks it owns.
    let node = vfs.canon_node(file.kind.vnode());
    let whole = vfs.locks.flock(node, description, None);
    let records = vfs
        .locks
        .release(node, crate::vfs::locks::Owner::Description(description));
    if whole || records {
        woken.push(WaitKey::Lock(node));
    }
    if !matches!(file.kind, FileKind::Path(_)) {
        let mask = if file.access().writable() {
            IN_CLOSE_WRITE
        } else {
            IN_CLOSE_NOWRITE
        };
        vfs.notify_file(&file, mask);
    }
    let mut closed = Closed::Nothing;
    match &file.kind {
        FileKind::PipeRead(pipe, _) => {
            let mut pipe = pipe.borrow_mut();
            pipe.readers -= 1;
            pipe.queues.wake_all(woken);
        }
        FileKind::PipeWrite(pipe) => {
            let mut pipe = pipe.borrow_mut();
            pipe.writers -= 1;
            pipe.queues.wake_all(woken);
        }
        FileKind::PipeBoth(pipe) => {
            let mut pipe = pipe.borrow_mut();
            pipe.readers -= 1;
            pipe.writers -= 1;
            pipe.queues.wake_all(woken);
        }
        FileKind::PtyMaster(pty, _) => {
            let mut inner = pty.borrow_mut();
            inner.masters -= 1;
            if inner.masters == 0 {
                inner.hung_up = true;
                inner.slave_queues.wake_all(woken);
                vfs.remove_pty(inner.index);
                closed = Closed::Pty(Rc::clone(pty));
            }
        }
        FileKind::PtySlave(pty, ..) => {
            let mut inner = pty.borrow_mut();
            inner.slaves -= 1;
            if inner.slaves == 0 {
                inner.slave_closed = true;
                inner.master_queues.wake_all(woken);
            }
        }
        FileKind::Inotify(inotify) => vfs.watches.forget(&watch::inotify_owner(inotify)),
        FileKind::Fanotify(group) => {
            for scope in [Scope::Nodes, Scope::Mounts, Scope::Filesystems] {
                vfs.watches.fan.flush(group, scope);
            }
            let files = group.borrow_mut().close(woken);
            for node in files {
                vfs.release(node);
            }
        }
        FileKind::UserFault(file) => closed = Closed::UserFault(Rc::clone(file)),
        FileKind::Tun(_, tun) => tun.borrow_mut().close(),
        FileKind::Socket(sock) => closed = Closed::Socket(Rc::clone(sock)),
        FileKind::Perf(event) => closed = Closed::Perf(Rc::clone(event)),
        FileKind::Device(_, Device::Loop(number)) => vfs.loop_closed(*number),
        FileKind::Fuse(_, device) => device.conn().borrow_mut().device_closed(),
        // What it still runs is given up, once the call that closed it returned.
        FileKind::Ring(ring) => vfs.uring.closed.push(Rc::clone(ring)),
        FileKind::FsContext(context) => match context.borrow().phase {
            fscontext::Phase::Made(mount) => vfs.discard(mount),
            fscontext::Phase::Picked(root) => vfs.release(root),
            fscontext::Phase::Asking | fscontext::Phase::Done => {}
        },
        FileKind::Regular(_)
        | FileKind::Directory(_)
        | FileKind::Device(..)
        | FileKind::Proc(..)
        | FileKind::Path(_)
        | FileKind::Epoll(_)
        | FileKind::EventFd(_)
        | FileKind::Mqueue(_)
        | FileKind::TimerFd(_)
        | FileKind::SignalFd(_)
        | FileKind::Landlock(_)
        | FileKind::Bpf(_)
        | FileKind::Ns(_)
        | FileKind::PidFd(_) => {}
    }
    if file.writes.get() {
        vfs.write_ended(file.kind.vnode());
    }
    vfs.release(file.kind.vnode());
    if let Some(tree) = file.tree.get() {
        vfs.end_namespace(tree);
    }
    closed
}

#[derive(Debug, Clone)]
pub(crate) struct FdEntry {
    pub(crate) file: Rc<OpenFile>,
    pub(crate) cloexec: Cloexec,
}

/// Descriptor slots; allocation always takes the lowest free number. Processes that `clone`
/// made with `CLONE_FILES` have one table: a copy and a share are asked for by name.
#[derive(Debug, Default)]
pub(crate) struct FdTable {
    slots: Rc<RefCell<Vec<Option<FdEntry>>>>,
}

impl FdTable {
    /// A table of its own with the same descriptors.
    pub(crate) fn copy(&self) -> Self {
        Self {
            slots: Rc::new(RefCell::new(self.slots.borrow().clone())),
        }
    }

    /// The same table, for another process.
    pub(crate) fn share(&self) -> Self {
        Self {
            slots: Rc::clone(&self.slots),
        }
    }

    pub(crate) fn is_shared(&self) -> bool {
        Rc::strong_count(&self.slots) > 1
    }

    /// What tells the table from others.
    pub(crate) fn id(&self) -> usize {
        Rc::as_ptr(&self.slots).addr()
    }

    pub(crate) fn get(&self, fd: Fd) -> Result<FdEntry, Errno> {
        let slots = self.slots.borrow();
        let entry = slots.get(index(fd)).and_then(Option::as_ref);
        entry.cloned().ok_or(Errno::EBADF)
    }

    pub(crate) fn set_cloexec(&self, fd: Fd, cloexec: Cloexec) -> Result<(), Errno> {
        let mut slots = self.slots.borrow_mut();
        let entry = slots.get_mut(index(fd)).and_then(Option::as_mut);
        entry.ok_or(Errno::EBADF)?.cloexec = cloexec;
        Ok(())
    }

    /// Open descriptors in ascending order.
    pub(crate) fn entries(&self) -> Vec<(Fd, FdEntry)> {
        numbered(self.slots.borrow().iter().cloned())
    }

    /// One past the highest open descriptor.
    pub(crate) fn end(&self) -> u64 {
        let last = self.slots.borrow().iter().rposition(Option::is_some);
        last.map_or(0, |last| last as u64 + 1)
    }

    /// What closes when a process lets go of the table: every open descriptor with its entry,
    /// in ascending order, or nothing while another process has the table.
    pub(crate) fn into_entries(self) -> Vec<(Fd, FdEntry)> {
        Rc::try_unwrap(self.slots).map_or_else(|_| Vec::new(), |slots| numbered(slots.into_inner()))
    }

    /// Places `entry` at the lowest free descriptor not below `min` and below `limit`.
    pub(crate) fn insert_lowest(&self, entry: FdEntry, min: u32, limit: u64) -> Result<Fd, Errno> {
        let start = usize::try_from(min).expect("u32 fits in usize");
        let free = {
            let slots = self.slots.borrow();
            (start..)
                .find(|slot| slots.get(*slot).is_none_or(Option::is_none))
                .expect("unbounded range has a free slot")
        };
        if free as u64 >= limit {
            return Err(Errno::EMFILE);
        }
        let fd = Fd::new(u32::try_from(free).expect("slot below a u32 limit"));
        self.put(fd, entry);
        Ok(fd)
    }

    /// Places `entry` at `fd`, returning the entry it replaced.
    pub(crate) fn insert_at(
        &self,
        fd: Fd,
        entry: FdEntry,
        limit: u64,
    ) -> Result<Option<FdEntry>, Errno> {
        if u64::from(fd.as_u32()) >= limit {
            return Err(Errno::EBADF);
        }
        Ok(self.put(fd, entry))
    }

    pub(crate) fn remove(&self, fd: Fd) -> Result<FdEntry, Errno> {
        let mut slots = self.slots.borrow_mut();
        let entry = slots.get_mut(index(fd)).and_then(Option::take);
        entry.ok_or(Errno::EBADF)
    }

    /// Removes every open descriptor from `first` to `last`, inclusive.
    pub(crate) fn remove_range(&self, first: u32, last: u32) -> Vec<FdEntry> {
        let mut slots = self.slots.borrow_mut();
        let removed = range_mut(&mut slots, first, last).filter_map(Option::take);
        removed.collect()
    }

    /// Marks every open descriptor from `first` to `last`, inclusive, close-on-exec.
    pub(crate) fn set_cloexec_range(&self, first: u32, last: u32) {
        let mut slots = self.slots.borrow_mut();
        for entry in range_mut(&mut slots, first, last).flatten() {
            entry.cloexec = Cloexec::Close;
        }
    }

    fn put(&self, fd: Fd, entry: FdEntry) -> Option<FdEntry> {
        let slot = index(fd);
        let mut slots = self.slots.borrow_mut();
        if slots.len() <= slot {
            slots.resize(slot + 1, None);
        }
        slots[slot].replace(entry)
    }
}

fn numbered(slots: impl IntoIterator<Item = Option<FdEntry>>) -> Vec<(Fd, FdEntry)> {
    let slots = slots.into_iter().enumerate();
    let open = slots.filter_map(|(slot, entry)| {
        let fd = Fd::new(u32::try_from(slot).expect("slots stay below RLIMIT_NOFILE"));
        entry.map(|entry| (fd, entry))
    });
    open.collect()
}

fn range_mut(
    slots: &mut [Option<FdEntry>],
    first: u32,
    last: u32,
) -> impl Iterator<Item = &mut Option<FdEntry>> {
    let first = usize::try_from(first).expect("u32 fits in usize");
    let last = usize::try_from(last).expect("u32 fits in usize");
    let slots = slots.iter_mut().enumerate();
    slots
        .filter(move |(slot, _)| (first..=last).contains(slot))
        .map(|(_, entry)| entry)
}

fn index(fd: Fd) -> usize {
    usize::try_from(fd.as_u32()).expect("u32 fits in usize")
}
