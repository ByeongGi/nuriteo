//! The kernel: one instance owns every process, file, and inode, and every parked call.

use std::collections::{BTreeMap, VecDeque};

use std::cell::RefCell;
use std::net::{IpAddr, SocketAddr};
use std::rc::Rc;

use system_storage::{FileStore, MemStore};

use crate::abi::{
    Errno, Fd, Request, Syscall, Timespec, decode_request, inotify, nr, set_frame_ret, signal,
};
use crate::file::uring::{Done, Entry, Op, Ring, Work};
use crate::file::{FdTable, OpenFile};
use crate::host::{ConnId, Host, HostEvent, Outbound, PortEvent};
use crate::inet::{Stack, packet};
use crate::socket::addr::{SockAddr, canonical};
use crate::socket::net::{Net, Proto};
use crate::socket::netif::{RELAY_V4, RELAY_V6};
use crate::socket::queue::Record;
use crate::socket::{Link, Pending, SHUTDOWN_MASK, Socket, conn};
use crate::syscall::{self, Stop};
use crate::task::control::{Started, Sys};
use crate::task::signal::{Actions, SigSet, Signal};
use crate::task::{Birth, Child, Cred, ExitStatus, Life, Pid, ProcessImage, TaskId, Tasks};
use crate::vfs::watch::{Owner, WatchEvent, WatchId};
use crate::vfs::{Follow, Kind, Memory, NsKind, SeedError, Update, Vfs, Vnode, Walker};
use crate::wait::WaitKey;
use crate::wait::{CallState, Parked, Reply, Resume, Slot, SysOutcome, WaitQueues};

/// A built-in program's bytes: no `#!`, ELF, or wasm magic, so `nuriteo_spawn` resolves it as
/// a script image by its own path and the host picks the program.
pub const PROGRAM_PLACEHOLDER: &[u8] = b"nuriteo built-in program\n";

/// A virtual Linux kernel driven by request frames, one call at a time.
///
/// A call that cannot finish parks in its slot. The kernel reruns it when one of its wait keys
/// fires or its deadline passes, and queues the reply for [`Kernel::completions`].
pub struct Kernel {
    pub(crate) tasks: Tasks,
    pub(crate) vfs: Vfs,
    pub(crate) host: Box<dyn Host>,
    pub(crate) next_id: u64,
    pub(crate) waits: WaitQueues,
    pub(crate) futexes: syscall::futex::Futexes,
    pub(crate) ipc: syscall::ipc::Ipc,
    pub(crate) net: Net,
    enosys: BTreeMap<u32, u64>,
    /// The last host watch id handed out.
    last_watch: u32,
    /// When the timer commits `/` and runs a step of its store's upkeep; set once a change is
    /// uncommitted or upkeep remains.
    upkeep: Option<Timespec>,
}

/// How long a change to `/` may stay uncommitted before the timer commits it.
pub const COMMIT_INTERVAL: Timespec = Timespec {
    tv_sec: 1,
    tv_nsec: 0,
};

/// The pause between two upkeep steps, so guests run between them.
const UPKEEP_GAP: Timespec = Timespec {
    tv_sec: 0,
    tv_nsec: 20_000_000,
};

impl std::fmt::Debug for Kernel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Kernel")
            .field("tasks", &self.tasks)
            .field("waits", &self.waits)
            .field("enosys", &self.enosys)
            .finish_non_exhaustive()
    }
}

/// The lock commands of `fcntl`, which come as `nuriteo_fcntl_lock`: `F_GETLK` to `F_SETLKW` and
/// the three of `F_OFD_`.
const FCNTL_LOCKS: [i64; 6] = [5, 6, 7, 36, 37, 38];

/// Which argument of `nuriteo_userfault_wait` says that a system call waits.
const USERFAULT_INSIDE: usize = 3;

impl Kernel {
    /// Boots a kernel whose `/` lives in memory; see [`Kernel::with_root`].
    pub fn new(host: impl Host + 'static) -> Self {
        let root = MemStore::with_root(0o755, stored_now(&host));
        Self::with_root(host, Box::new(root)).expect("an empty memory root takes every seed")
    }

    /// Boots a kernel on the store `root` for `/`, with `/tmp`, `/dev`, and `/proc` mounted
    /// over it, the seeded `/etc`, home, and `/workspace` entries `root` lacks, and pid 1: an
    /// init without a runner that adopts orphans and reaps them. The host creates the first
    /// process with [`Kernel::create_process`].
    ///
    /// Changes to `root` become durable on `fsync`, `syncfs`, `sync`, a process exit, and a
    /// timer [`COMMIT_INTERVAL`] after the first uncommitted change.
    ///
    /// # Errors
    ///
    /// [`SeedError`] when `root` holds something where a seed entry belongs, such as a file
    /// where `/tmp` is mounted.
    pub fn with_root(
        host: impl Host + 'static,
        root: Box<dyn FileStore>,
    ) -> Result<Self, SeedError> {
        let tmp = MemStore::with_root(0o1777, stored_now(&host));
        Self::with_stores(host, root, Box::new(tmp))
    }

    /// Boots as [`Kernel::with_root`] does with `/tmp` on `tmp` instead of kernel memory, so
    /// the conformance scripts, which work in `/tmp`, can run on a persistent store. `/tmp`
    /// is never committed.
    ///
    /// # Errors
    ///
    /// [`SeedError`] as [`Kernel::with_root`] reports it.
    pub fn with_stores(
        host: impl Host + 'static,
        root: Box<dyn FileStore>,
        tmp: Box<dyn FileStore>,
    ) -> Result<Self, SeedError> {
        let memory = Memory::of(host.memory_bytes(), host.kernel_bytes());
        let mut vfs = Vfs::new(host.now(), root, tmp, memory)?;
        let root = vfs.root();
        // Init holds it twice: as its working directory and as its root.
        vfs.acquire(root);
        vfs.acquire(root);
        Ok(Self {
            tasks: Tasks::new(root, host.monotonic()),
            vfs,
            host: Box::new(host),
            next_id: 1,
            waits: WaitQueues::default(),
            futexes: syscall::futex::Futexes::default(),
            ipc: syscall::ipc::Ipc::default(),
            net: Net::default(),
            enosys: BTreeMap::new(),
            last_watch: 0,
            upkeep: None,
        })
    }

    /// Makes every change to `/` durable now, as `sync` does.
    ///
    /// # Errors
    ///
    /// `EIO` when the device fails; the changes stay pending for the next attempt.
    pub fn sync(&mut self) -> Result<(), Errno> {
        self.vfs.commit()
    }

    /// Runs the request in `frame` for `task` through `slot`.
    ///
    /// Calls woken by this one finish too; their replies wait in [`Kernel::completions`].
    ///
    /// # Panics
    ///
    /// Panics when `slot` of `task` already holds a parked call.
    pub fn submit(&mut self, task: TaskId, slot: Slot, frame: Vec<u8>) -> SysOutcome {
        assert!(
            !self.waits.is_parked(task, slot),
            "{task:?} submitted to its busy {slot:?} slot"
        );
        let now = self.host.monotonic();
        if let Some(entry) = self.tasks.task_mut(task) {
            entry.cpu.enter(now);
        }
        self.pass_fence(task);
        let state = self.resumed_state(task, slot, &frame);
        let outcome = match self.run(task, slot, frame, state) {
            Ran::Reply(reply, _) => SysOutcome::Done(reply),
            Ran::Parked => SysOutcome::Blocked,
            Ran::Gone => SysOutcome::Exited,
        };
        // What the call set off is the caller's too, as on Linux what it wakes is.
        let now = self.settle();
        if let Some(entry) = self.tasks.task_mut(task) {
            if matches!(outcome, SysOutcome::Exited) {
                entry.cpu.replaced(now);
            } else {
                entry.cpu.leave(now);
            }
        }
        outcome
    }

    /// `task` has come out of its program, which the barriers of other threads waited for.
    fn pass_fence(&mut self, task: TaskId) {
        let Some(entry) = self.tasks.task_mut(task) else {
            return;
        };
        if entry.fence.take().is_some() {
            let pid = entry.pid;
            self.waits.fire(WaitKey::Fence);
            self.sys().settle(pid);
        }
    }

    /// Replies of parked calls that finished, in the order they finished.
    pub fn completions(&mut self) -> impl Iterator<Item = Reply> + '_ {
        self.waits.completions.drain(..)
    }

    /// Reruns every parked call whose deadline is not after the host's monotonic time.
    ///
    /// The host calls this at or after the time the kernel asked for with [`Host::wake_at`].
    pub fn tick(&mut self) {
        let now = self.host.monotonic();
        self.waits.expire(now);
        let mut signals = self.tasks.expire_timers(now);
        signals.extend(self.tasks.expire_cpu_limits(now));
        for group in self.tasks.run_groups(now) {
            for pid in self.tasks.pids_under_cgroup(group) {
                self.sys().follow_group(pid);
            }
        }
        for pid in self.tasks.end_penalties(now) {
            self.sys().follow_group(pid);
        }
        self.sys().recount(now);
        for (target, signal, info) in signals {
            self.sys().send(target, signal, info);
        }
        let mut woken = Vec::new();
        self.vfs.timerfds.expire(now, &mut woken);
        for key in woken {
            self.sys().wake(key);
        }
        self.with_stack(|stack| stack.tick());
        let mut woken = Vec::new();
        self.net.release_held(now, &mut woken);
        for key in woken {
            self.sys().wake(key);
        }
        if self.upkeep.is_some_and(|at| at <= now) {
            self.upkeep = match self.vfs.maintain() {
                Ok(true) => Some(crate::time::add(now, UPKEEP_GAP)),
                Ok(false) => None,
                Err(_) => Some(crate::time::add(now, COMMIT_INTERVAL)),
            };
        }
        self.settle();
    }

    /// Drops the call parked in `slot` of `task` without a reply, as when the caller is gone.
    ///
    /// Returns whether a call was parked there.
    pub fn cancel(&mut self, task: TaskId, slot: Slot) -> bool {
        let Some(parked) = self.unpark(task, slot) else {
            return false;
        };
        self.finish_state(task, parked.state, None);
        self.settle();
        true
    }

    /// Handles a completion the host reports after asynchronous work.
    pub fn host_event(&mut self, event: HostEvent) {
        match event {
            // What another namespace sent out of the machine has no socket here.
            HostEvent::NetConnected(conn) if self.net.wire.carries(conn) => {
                self.with_stack(|stack| stack.host_connected(conn, Ok(())));
            }
            HostEvent::NetFailed(conn, errno) if self.net.wire.carries(conn) => {
                self.with_stack(|stack| stack.host_connected(conn, Err(errno)));
            }
            HostEvent::NetClosed(conn) if self.net.wire.carries(conn) => {
                self.with_stack(|stack| stack.host_ended(conn, false));
            }
            HostEvent::NetReset(conn) if self.net.wire.carries(conn) => {
                self.with_stack(|stack| stack.host_ended(conn, true));
            }
            HostEvent::StartFailed(pid) => {
                self.sys()
                    .exit_with(pid, ExitStatus::Exited(START_FAILED), Started::No);
            }
            HostEvent::RunnerLost(task) => {
                if let Some(pid) = self.tasks.pid_of(task) {
                    self.sys().exit(pid, ExitStatus::Signaled(Signal::KILL));
                }
            }
            HostEvent::NetConnected(conn) => self.relay_event(conn, |sock, _| {
                if matches!(sock.link, Link::Pending(Pending::Relay(id)) if id == conn) {
                    sock.link = Link::Remote(conn);
                }
            }),
            HostEvent::NetFailed(conn, errno) => {
                self.relay_event(conn, |sock, _| {
                    if matches!(sock.link, Link::Pending(Pending::Relay(id)) if id == conn) {
                        sock.link = Link::Closed;
                        sock.error = Some(errno);
                        sock.shutdown = SHUTDOWN_MASK;
                    }
                });
                self.net.relays.remove(&conn);
            }
            HostEvent::NetClosed(conn) => {
                self.relay_event(conn, conn::end_of_file);
            }
            HostEvent::NetReset(conn) => {
                self.relay_event(conn, |sock, woken| {
                    if matches!(sock.link, Link::Remote(id) if id == conn) {
                        conn::reset(sock, woken);
                    }
                });
                self.net.relays.remove(&conn);
            }
        }
        self.settle();
    }

    fn stack<'a>(&'a mut self, woken: &'a mut Vec<WaitKey>) -> Stack<'a> {
        Stack {
            now: self.host.monotonic(),
            net: &mut self.net,
            vfs: &mut self.vfs,
            host: self.host.as_mut(),
            next_id: &mut self.next_id,
            woken,
        }
    }

    /// Does something to the packets on their way, and wakes who waited for it.
    fn with_stack<T>(&mut self, act: impl FnOnce(&mut Stack<'_>) -> T) -> T {
        let mut woken = Vec::new();
        let done = act(&mut self.stack(&mut woken));
        for key in woken {
            self.sys().wake(key);
        }
        done
    }

    /// Applies a host answer to the socket of a relayed connection and wakes its waiters.
    fn relay_event(&mut self, conn: ConnId, apply: impl FnOnce(&mut Socket, &mut Vec<WaitKey>)) {
        let Some(sock) = self
            .net
            .relays
            .get(&conn)
            .and_then(|relay| relay.sock.upgrade())
        else {
            return;
        };
        let mut woken = Vec::new();
        let mut s = sock.borrow_mut();
        apply(&mut s, &mut woken);
        s.queues.wake_all(&mut woken);
        drop(s);
        for key in woken {
            self.sys().wake(key);
        }
    }

    /// Takes up to `max` bytes the guest sent on a relayed connection; `fin` is set once the
    /// guest shut down writing and every byte before it was taken. `None` for an unknown
    /// connection.
    pub fn net_take(&mut self, conn: ConnId, max: usize) -> Option<Outbound> {
        let relay = self.net.relays.get_mut(&conn)?;
        let n = max.min(relay.out.len());
        let data: Vec<u8> = relay.out.drain(..n).collect();
        let fin = relay.fin && relay.out.is_empty();
        let sock = relay.sock.upgrade();
        if self.net.wire.carries(conn) {
            if n > 0 {
                self.with_stack(|stack| stack.host_took(conn));
                self.settle();
            }
            return Some(Outbound { data, fin });
        }
        if fin && sock.is_none() {
            self.net.relays.remove(&conn);
        }
        if n > 0
            && let Some(sock) = sock
        {
            let mut woken = Vec::new();
            sock.borrow_mut().queues.wake_writers(&mut woken);
            for key in woken {
                self.sys().wake(key);
            }
            self.settle();
        }
        Some(Outbound { data, fin })
    }

    /// Offers bytes the remote end sent on a relayed connection; returns how many the guest's
    /// receive buffer took. Fewer than offered means the host waits for
    /// [`Host::net_recv_ready`] before offering the rest.
    pub fn net_give(&mut self, conn: ConnId, data: &[u8]) -> usize {
        if self.net.wire.carries(conn) {
            let taken = self.with_stack(|stack| stack.host_gave(conn, data));
            self.settle();
            return taken;
        }
        let Some(sock) = self
            .net
            .relays
            .get(&conn)
            .and_then(|relay| relay.sock.upgrade())
        else {
            return data.len();
        };
        let mut s = sock.borrow_mut();
        let room = (s.opts.rcvbuf as usize).saturating_sub(s.rx.taken());
        let n = room.min(data.len());
        if n < data.len() {
            s.relay_blocked = true;
        }
        let mut woken = Vec::new();
        if n > 0 {
            s.rx.push(Record::new(data[..n].to_vec(), None, Vec::new()));
            s.queues.wake_readers(&mut woken);
        }
        drop(s);
        for key in woken {
            self.sys().wake(key);
        }
        self.settle();
        n
    }

    /// Delivers a UDP datagram that came from `from`, outside the kernel, to the guest's `port`.
    /// As on a network, it is lost when no socket there takes it or its buffer is full.
    pub fn net_datagram(&mut self, port: u16, from: SocketAddr, data: &[u8]) {
        let local = match from {
            SocketAddr::V4(_) => IpAddr::V4(RELAY_V4),
            SocketAddr::V6(_) => IpAddr::V6(RELAY_V6),
        };
        // It may be the answer to what another namespace sent, which the rules know.
        let boot = Rc::clone(&self.tasks.boot_net());
        if !boot.rules.borrow().idle() {
            let body = packet::udp(from.port(), port, data);
            let bytes = packet::packet(from.ip(), local, packet::UDP, 64, 0, &body);
            self.with_stack(|stack| stack.from_outside(&boot, bytes));
            self.settle();
            return;
        }
        let receiver = self.net.find(
            NsKind::Net.boot_ino(),
            Proto::Udp,
            SocketAddr::new(local, port),
            |sock| {
                sock.remote
                    .as_ref()
                    .and_then(SockAddr::inet)
                    .is_none_or(|peer| canonical(peer) == from)
            },
        );
        let Some(receiver) = receiver else { return };
        let mut woken = Vec::new();
        {
            let mut r = receiver.borrow_mut();
            if r.rx.bytes() + data.len() > r.opts.rcvbuf as usize {
                return;
            }
            let record = Record::new(data.to_vec(), Some(SockAddr::Inet(from)), Vec::new());
            r.rx.push(record);
            r.queues.wake_readers(&mut woken);
        }
        for key in woken {
            self.sys().wake(key);
        }
        self.settle();
    }

    /// Opens a connection from the host to the guest's TCP listener for `dest`, as a client at
    /// `peer` would, and returns its id. The connection waits in the listener's backlog for
    /// `accept`; bytes then move as on an outbound relay: [`Kernel::net_give`] in,
    /// [`Kernel::net_take`] out, [`HostEvent::NetClosed`] or [`HostEvent::NetReset`] to end it.
    ///
    /// # Errors
    ///
    /// `ECONNREFUSED` when no TCP socket listens on `dest`, and `EAGAIN` when its backlog is
    /// full, where Linux would drop the SYN for the client to retry.
    pub fn net_accept(&mut self, dest: SocketAddr, peer: SocketAddr) -> Result<ConnId, Errno> {
        let listener = self
            .net
            .find(NsKind::Net.boot_ino(), Proto::Tcp, dest, Socket::listening)
            .ok_or(Errno::ECONNREFUSED)?;
        if matches!(&listener.borrow().link, Link::Listen(queue) if queue.full()) {
            return Err(Errno::EAGAIN);
        }
        let mut woken = Vec::new();
        let server = self.stack(&mut woken).child(&listener, dest, peer);
        let conn = self.net.new_relay(&server);
        server.borrow_mut().link = Link::Remote(conn);
        self.stack(&mut woken).queue(&listener, server);
        for key in woken {
            self.sys().wake(key);
        }
        self.settle();
        Ok(conn)
    }

    /// Every TCP socket listening now, as the port events reported them.
    pub fn listeners(&self) -> Vec<PortEvent> {
        self.net
            .listeners(NsKind::Net.boot_ino())
            .into_iter()
            .map(|(addr, sock)| PortEvent {
                addr,
                pid: Pid::from_raw(sock.borrow().cred.pid),
                listening: true,
            })
            .collect()
    }

    /// Creates a child of `parent` running `image`, with the parent's cwd, umask, user,
    /// process group, session, and resource limits, and no open descriptors. The caller runs
    /// it; the host is not asked to start it.
    ///
    /// Returns `None` when `parent` is not a live process.
    pub fn create_process(&mut self, parent: Pid, image: ProcessImage) -> Option<TaskId> {
        self.create_process_as(parent, image, false)
    }

    /// As [`Kernel::create_process`]; with `root` the child runs as root, whom ownership and
    /// permission bits do not hold back, and so do the processes it starts. No system call
    /// makes a process root: this is the host's way to install what `/usr` and `/etc` hold.
    pub fn create_process_as(
        &mut self,
        parent: Pid,
        image: ProcessImage,
        root: bool,
    ) -> Option<TaskId> {
        let from = self.tasks.live(parent)?;
        let (cwd, root_dir) = (from.cwd(), from.root());
        let walker = crate::vfs::Walker {
            vfs: &self.vfs,
            tasks: &self.tasks,
            pid: parent,
            task: TaskId::main(parent),
            cred: from.cred.clone(),
            root: root_dir,
            scope: crate::vfs::Scope::default(),
        };
        let mut hops = 0;
        let found = walker
            .walk(cwd, &image.path, &mut hops)
            .and_then(|parent| walker.lookup(&parent, crate::vfs::Follow::Yes, &mut hops));
        let exe = found.ok().filter(|node| node.inode().is_some());
        let child = Child {
            image,
            exe,
            birth: Birth::default(),
            ns: self.tasks.spaces_of(parent).of_child(),
            fds: FdTable::default(),
            maps: crate::task::mappings::Mappings::default(),
            barriers: 0,
            joins: None,
            shares_place: false,
            apart: None,
            actions: Actions::default(),
            mask: SigSet::EMPTY,
            start: self.host.monotonic(),
            cred: root.then_some(Cred::ROOT),
            seccomp: crate::task::seccomp::Seccomp::Off,
            landlock: crate::task::landlock::Domain::default(),
            keys: crate::task::keys::Rings::default(),
            sched: crate::syscall::sched::Sched::default(),
            slack: crate::task::Slack::default(),
            auxv: std::rc::Rc::from([]),
            memory: None,
            name: None,
        };
        let task = self.tasks.spawn(parent, child);
        self.vfs.acquire(cwd);
        self.vfs.acquire(root_dir);
        if let Some(exe) = exe {
            self.vfs.acquire(exe);
        }
        Some(task)
    }

    /// Adds a task (thread) to the process of `sibling` with the sibling's signal mask; it
    /// shares the descriptor table and signal handlers.
    ///
    /// Returns `None` when `sibling` does not exist, and when there are as many threads as
    /// there may be, its control group is full, or the sibling may start none.
    pub fn create_thread(&mut self, sibling: TaskId) -> Option<TaskId> {
        if !self.tasks.has_room() {
            return None;
        }
        let pid = self.tasks.task(sibling)?.pid;
        if let Some(full) = self.tasks.full_cgroup(pid) {
            self.sys().refuse_task(full);
            return None;
        }
        // A host may name the first thread whoever it is; a traced one that makes a thread says
        // so before.
        let sibling = self.sys().cloner(pid).unwrap_or(sibling);
        let entry = self.tasks.task(sibling)?;
        if !entry.sched.may_start() {
            return None;
        }
        let (mask, seccomp) = (entry.mask, entry.seccomp.clone());
        let (landlock, comm) = (entry.landlock.clone(), entry.comm.clone());
        let (sched, slack) = (entry.sched.inherited(), entry.slack.inherited());
        let (spaces, apart) = (entry.ns.clone(), entry.apart.clone());
        let now = self.host.monotonic();
        let keys = self.sys().thread_rings(sibling);
        let thread = self.tasks.add_task(pid, mask, now);
        // A thread starts under the filters and in the Landlock domain of the one that made it.
        let made = self.tasks.task_mut(thread).expect("just added");
        made.seccomp = seccomp;
        made.landlock = landlock;
        made.keys = keys;
        made.comm = comm;
        made.sched = sched;
        made.slack = slack;
        made.ns = spaces;
        made.apart = apart;
        self.sys().cloned(sibling, thread);
        Some(thread)
    }

    /// The process `task` belongs to, or `None` when the task has exited.
    #[must_use]
    pub fn pid_of(&self, task: TaskId) -> Option<Pid> {
        self.tasks.pid_of(task)
    }

    /// Subscribes the host to inotify events on the node at the absolute `path`, resolved as
    /// init with its final symlink followed. Adding a watch on a node the host already watches
    /// replaces its mask and returns the same id.
    ///
    /// Events wait in [`Kernel::watch_events`]; [`Host::watch_ready`] says when some arrived.
    ///
    /// # Errors
    ///
    /// The errno path resolution fails with, or `EINVAL` for a mask without event bits.
    pub fn watch(&mut self, path: &[u8], mask: u32) -> Result<WatchId, Errno> {
        let mask = mask & (inotify::IN_ALL_EVENTS | inotify::IN_EXCL_UNLINK);
        if mask == 0 {
            return Err(Errno::EINVAL);
        }
        let walker = Walker {
            vfs: &self.vfs,
            tasks: &self.tasks,
            pid: Pid::INIT,
            task: TaskId::main(Pid::INIT),
            cred: self.tasks.get(Pid::INIT).expect("init lives").cred.clone(),
            root: self.vfs.root(),
            scope: crate::vfs::Scope::default(),
        };
        let mut hops = 0;
        let parent = walker.walk(self.vfs.root(), path, &mut hops)?;
        let node = walker.lookup(&parent, Follow::Yes, &mut hops)?;
        let last = &mut self.last_watch;
        let wd = self
            .vfs
            .add_mark(node, Owner::Host, mask, Update::Replace, || {
                *last += 1;
                last.cast_signed()
            })
            .expect("replacing never refuses");
        Ok(WatchId(wd.cast_unsigned()))
    }

    /// Ends a host subscription; its last event is `IN_IGNORED`. Returns whether it existed.
    pub fn unwatch(&mut self, watch: WatchId) -> bool {
        let removed = self.vfs.remove_mark(&Owner::Host, watch.0.cast_signed());
        self.settle();
        removed
    }

    /// Events for host subscriptions, oldest first; identical consecutive events are merged and
    /// a full queue reports one overflow, as an inotify instance does.
    pub fn watch_events(&mut self) -> impl Iterator<Item = WatchEvent> + '_ {
        self.vfs.watches.drain_host()
    }

    /// Installs a built-in program's placeholder at `path`, a direct child of `/bin` or
    /// `/usr/bin`: a root-owned file of mode 0755 holding [`PROGRAM_PLACEHOLDER`]. No user may
    /// write there; this is the host's way in.
    ///
    /// What already holds the name stays. A placeholder is left alone, so installing on every
    /// boot of a persistent root writes nothing; and a file or link that root put there, a
    /// distribution's own program of that name, is the one that runs.
    ///
    /// # Errors
    ///
    /// `EINVAL` for any other path, and `EIO` or `ENOSPC` when the store fails.
    pub fn install_program(&mut self, path: &[u8]) -> Result<(), Errno> {
        let (dir, name) = [&b"/bin/"[..], b"/usr/bin/"]
            .into_iter()
            .find_map(|dir| Some((&dir[..dir.len() - 1], path.strip_prefix(dir)?)))
            .ok_or(Errno::EINVAL)?;
        if name.is_empty() || name.contains(&b'/') || name == b"." || name == b".." {
            return Err(Errno::EINVAL);
        }
        let mut parent = self.vfs.root().inode().expect("the root is stored");
        for part in dir
            .split(|byte| *byte == b'/')
            .filter(|part| !part.is_empty())
        {
            parent = self
                .vfs
                .entry(parent, part)
                .expect("/bin and /usr/bin are seeded");
        }
        if self.vfs.entry(parent, name).is_some() {
            return Ok(());
        }
        let now = self.vfs.clock.at(self.host.now());
        let id = self
            .vfs
            .create(parent, name.to_vec(), Kind::File, 0o755, &Cred::ROOT, now)?;
        self.vfs.write(id, 0, PROGRAM_PLACEHOLDER, now)?;
        // The host does this, not a process.
        self.vfs.watches.fan.actor = (0, 0);
        self.vfs.notify_path(Vnode::Inode(id), inotify::IN_MODIFY);
        self.settle();
        Ok(())
    }

    /// Counts of `ENOSYS` calls by syscall number, in ascending number order.
    pub fn enosys_counts(&self) -> impl Iterator<Item = (u32, u64)> + '_ {
        self.enosys.iter().map(|(number, count)| (*number, *count))
    }

    pub(crate) fn sys(&mut self) -> Sys<'_> {
        Sys {
            tasks: &mut self.tasks,
            vfs: &mut self.vfs,
            host: self.host.as_mut(),
            waits: &mut self.waits,
            net: &mut self.net,
            ipc: &mut self.ipc,
        }
    }

    /// What the call in `frame` starts from: where it was when it is one that was interrupted
    /// for its thread to stop for a tracer. Any other call gives that one up.
    fn resumed_state(&mut self, task: TaskId, slot: Slot, frame: &[u8]) -> CallState {
        if self.tasks.trace.is_idle() || slot != Slot::Sync {
            return CallState::fresh();
        }
        if let Some(state) = self.tasks.trace.again(task, frame) {
            return state;
        }
        let number = crate::abi::raw_call(frame).0;
        // What a runner calls between the two.
        let between = [
            nr::NURITEO_SIGTAKE,
            nr::NURITEO_MEMORY,
            nr::NURITEO_TRACE,
            nr::NURITEO_SECCOMP,
            nr::NURITEO_UNSUPPORTED,
        ];
        if !between.contains(&number)
            && let Some(state) = self.tasks.trace.forsake(task)
        {
            self.finish_state(task, state, None);
        }
        CallState::fresh()
    }

    /// Whether a call that would wait is cut short for its thread to stop for a tracer, to
    /// serve its memory, or to count it.
    fn yields(&mut self, task: TaskId, number: u32) -> bool {
        let counts = self.tasks.task(task).is_some_and(|entry| entry.counts);
        if self.tasks.trace.is_idle() && !counts {
            return false;
        }
        // The runner that fills a mapping is quick, and a stopped thread waits in the first.
        let waits = [nr::NURITEO_TRACE, nr::NURITEO_SHARED_MAP];
        !waits.contains(&number)
            && (counts || self.sys().owes(task))
            && self.sys().may_suspend(task)
    }

    /// Runs one attempt of a call.
    ///
    /// A call that would wait while its task has a signal for a handler runs once more as
    /// interrupted; it then returns the bytes it moved, `EINTR`, or the restart marker when the
    /// handler has `SA_RESTART` and Linux restarts the call.
    #[allow(clippy::too_many_lines)]
    fn run(&mut self, task: TaskId, slot: Slot, mut frame: Vec<u8>, mut state: CallState) -> Ran {
        let stopped = self
            .tasks
            .pid_of(task)
            .and_then(|pid| self.tasks.get(pid))
            .is_some_and(|process| process.life == Life::Stopped || process.frozen);
        // A traced thread stops where its tracer sees it, and not in a call.
        if stopped && !self.tasks.trace.is_traced(task) && !self.sys().owes(task) {
            self.park(task, slot, frame, state, Vec::new());
            // Its time may be over, which it sees when it goes on and nothing waits for.
            self.waits.forget_deadline(task, slot);
            return Ran::Parked;
        }
        let (mut result, number) = self.attempt(task, &mut frame, &mut state);
        // What the call gave a ring to do is started now, and a call that waits for it looks
        // again: operations that do not wait are complete when `io_uring_enter` returns.
        if self.ring_work() && matches!(result, Err(Stop::Block(_))) {
            result = self.attempt(task, &mut frame, &mut state).0;
        }
        // The others are quick to pass a barrier, and the page a system call reached for is not
        // given up for a signal.
        let steady = matches!(number, nr::MEMBARRIER | nr::NURITEO_BARRIER)
            || number == nr::NURITEO_USERFAULT_WAIT
                && crate::abi::raw_call(&frame).1[USERFAULT_INSIDE] != 0;
        let op = matches!(slot, Slot::Op(_)) || steady;
        // A call that a fanotify group is asked about is ended by nothing but a kill.
        let held = state.awaits_permit();
        let asks = matches!(
            number,
            nr::PTRACE | nr::PROCESS_VM_READV | nr::PROCESS_VM_WRITEV | nr::NURITEO_TRACE
        ) || state.resume == Resume::Asked;
        if !op && !held && matches!(result, Err(Stop::Block(_))) && self.yields(task, number) {
            if asks {
                self.tasks.trace.withdraw(task);
                state = CallState::fresh();
            }
            let ret = match state.resume {
                Resume::Written { done } if done > 0 => {
                    i64::try_from(done).expect("byte counts fit in i64")
                }
                Resume::Submitted { count } if count > 0 => 0,
                // The entries of a ring are taken by now: the call is not made again.
                _ if number == nr::NURITEO_URING_TAKE => errno_ret(Errno::EINTR),
                _ => {
                    let ret = self.tasks.trace.suspend(task, number, frame.clone(), state);
                    set_frame_ret(&mut frame, ret);
                    return Ran::Reply(Reply::new(task, slot, ret, frame), None);
                }
            };
            self.finish_state(task, state, None);
            set_frame_ret(&mut frame, ret);
            return Ran::Reply(Reply::new(task, slot, ret, frame), None);
        }
        if !op
            && !asks
            && !held
            && matches!(result, Err(Stop::Block(_)))
            && self.sys().catchable(task).is_some()
        {
            state.interrupted = true;
            state.parked = true;
            result = self.attempt(task, &mut frame, &mut state).0;
        }
        if self.tasks.task(task).is_none() || matches!(result, Err(Stop::Replaced)) {
            self.release_pins(state.pins);
            return Ran::Gone;
        }
        let ret = match result {
            Ok(value) => value,
            Err(Stop::Fail(errno)) => errno_ret(errno),
            Err(Stop::Block(_)) if state.interrupted => match state.resume {
                Resume::Written { done } if done > 0 => {
                    i64::try_from(done).expect("byte counts fit in i64")
                }
                // The entries it took are taken: it returns with no completions.
                Resume::Submitted { count } if count > 0 => 0,
                Resume::Fresh
                | Resume::Asked
                | Resume::Written { .. }
                | Resume::Connecting
                | Resume::Fenced { .. }
                | Resume::Faulted
                | Resume::Submitted { .. } => {
                    let restarts = syscall::restartable(number)
                        && !state.socket_timeout
                        && self
                            .sys()
                            .commit(task)
                            .is_some_and(|action| action.has(signal::SA_RESTART));
                    if restarts {
                        -i64::from(signal::ERESTARTSYS)
                    } else {
                        errno_ret(Errno::EINTR)
                    }
                }
            },
            Err(Stop::Block(keys)) => {
                self.park(task, slot, frame, state, keys);
                return Ran::Parked;
            }
            Err(Stop::Replaced) => unreachable!("a replaced caller left above"),
        };
        let op = state.op.take();
        self.finish_state(task, state, Some(ret));
        set_frame_ret(&mut frame, ret);
        Ran::Reply(Reply::new(task, slot, ret, frame), op)
    }

    /// Does what io_uring calls left to do: gives up the operations of rings that closed and
    /// starts the entries that were submitted. Whether there was anything.
    fn ring_work(&mut self) -> bool {
        let mut any = false;
        while !self.vfs.uring.is_empty() {
            any = true;
            let work = std::mem::take(&mut self.vfs.uring);
            for ring in work.closed {
                for (task, slot) in self.waits.ops_of(&ring, None) {
                    if let Some(parked) = self.unpark(task, slot) {
                        self.finish_state(task, parked.state, None);
                    }
                }
            }
            for (task, ring, entries) in work.starts {
                self.ring_start(task, &ring, entries);
            }
        }
        any
    }

    /// Starts `entries` in order. One linked to the next holds the next back until it
    /// succeeded, and takes it down with it when it did not.
    fn ring_start(&mut self, task: TaskId, ring: &RingRef, mut entries: VecDeque<Entry>) {
        while let Some(mut entry) = entries.pop_front() {
            let mut next = VecDeque::new();
            let mut linked = entry.link;
            while linked {
                let Some(held) = entries.pop_front() else {
                    break;
                };
                linked = held.link;
                next.push_back(held);
            }
            let res = match entry.work {
                Work::Done(res) => res,
                Work::Cancel(target) => {
                    let found = self.waits.ops_of(ring, Some(target));
                    for (owner, slot) in &found {
                        self.ring_cancel(*owner, *slot);
                    }
                    if found.is_empty() {
                        -(Errno::ENOENT as i32)
                    } else {
                        0
                    }
                }
                Work::Call | Work::Timeout | Work::Poll => {
                    let frame = std::mem::take(&mut entry.frame);
                    let mut state = CallState::fresh();
                    state.op = Some(Box::new(Op::new(ring, &mut entry, next)));
                    let slot = self.waits.op_slot();
                    let mut ran = self.run(task, slot, frame, state);
                    // An offset means nothing to a pipe or a socket, and io_uring reads and
                    // writes those with whatever offset the entry has: the call without one
                    // has the same arguments before it.
                    if let Ran::Reply(reply, Some(op)) = ran {
                        let plain = match crate::abi::raw_call(&reply.frame).0 {
                            nr::PREAD64 => Some(nr::READ),
                            nr::PWRITE64 => Some(nr::WRITE),
                            nr::PREADV => Some(nr::READV),
                            nr::PWRITEV => Some(nr::WRITEV),
                            _ => None,
                        };
                        ran = match plain {
                            Some(plain) if reply.ret == errno_ret(Errno::ESPIPE) => {
                                let mut frame = reply.frame;
                                crate::abi::set_frame_nr(&mut frame, plain);
                                let mut state = CallState::fresh();
                                state.op = Some(op);
                                self.run(task, slot, frame, state)
                            }
                            _ => Ran::Reply(reply, Some(op)),
                        };
                    }
                    if let Ran::Reply(reply, Some(op)) = ran {
                        // Its links come back to the front: they are next.
                        for held in self.ring_reply(&reply, *op).into_iter().rev() {
                            entries.push_front(held);
                        }
                    }
                    continue;
                }
            };
            let done = Done {
                user_data: entry.user_data,
                res,
                note: std::mem::take(&mut entry.note),
                out: Vec::new(),
            };
            for held in self
                .ring_done(ring, done, entry.quiet, next)
                .into_iter()
                .rev()
            {
                entries.push_front(held);
            }
        }
    }

    /// Ends a waiting operation as cancelled, with what was linked after it.
    fn ring_cancel(&mut self, task: TaskId, slot: Slot) {
        let Some(mut parked) = self.unpark(task, slot) else {
            return;
        };
        let Some(mut op) = parked.state.op.take() else {
            return;
        };
        self.finish_state(task, parked.state, None);
        let done = Done {
            user_data: op.user_data,
            res: -(Errno::ECANCELED as i32),
            note: std::mem::take(&mut op.note),
            out: Vec::new(),
        };
        let next = std::mem::take(&mut op.next);
        let ring = Rc::clone(&op.ring);
        drop(op);
        self.ring_done(&ring, done, false, next);
    }

    /// The completion of an operation whose call returned; gives back the entries linked
    /// after it when they are to start.
    fn ring_reply(&mut self, reply: &Reply, mut op: Op) -> VecDeque<Entry> {
        let out = crate::abi::frame_output(&reply.frame);
        let ret = i32::try_from(reply.ret).unwrap_or(-(Errno::EOVERFLOW as i32));
        let res = match op.work {
            // Sleeping to the end is how a timeout fires.
            Work::Timeout if ret == 0 => -(Errno::ETIME as i32),
            // The `revents` of the one `pollfd`.
            Work::Poll if ret > 0 && out.len() >= 8 => {
                i32::from(u16::from_le_bytes([out[6], out[7]]))
            }
            _ => ret,
        };
        let done = Done {
            user_data: op.user_data,
            res,
            note: std::mem::take(&mut op.note),
            out: if matches!(op.work, Work::Call) && ret >= 0 {
                out.to_vec()
            } else {
                Vec::new()
            },
        };
        let (next, quiet) = (std::mem::take(&mut op.next), op.quiet);
        let ring = Rc::clone(&op.ring);
        drop(op);
        self.ring_done(&ring, done, quiet, next)
    }

    /// Queues a completion on `ring` and wakes who waits for one. `next` is what was linked
    /// after the entry: returned to be started when it succeeded, cancelled when it did not.
    fn ring_done(
        &mut self,
        ring: &RingRef,
        done: Done,
        quiet: bool,
        next: VecDeque<Entry>,
    ) -> VecDeque<Entry> {
        let failed = done.res < 0;
        let mut woken = Vec::new();
        let mut post = |done: Done| {
            let mut ring = ring.borrow_mut();
            ring.done.push_back(done);
            ring.queues.wake_readers(&mut woken);
            if let Some(eventfd) = &ring.eventfd {
                let mut eventfd = eventfd.borrow_mut();
                eventfd.count = eventfd.count.saturating_add(1);
                eventfd.queues.wake_readers(&mut woken);
            }
        };
        if failed || !quiet {
            post(done);
        }
        let mut left = next;
        if failed {
            for mut held in left.drain(..) {
                post(Done {
                    user_data: held.user_data,
                    res: -(Errno::ECANCELED as i32),
                    note: std::mem::take(&mut held.note),
                    out: Vec::new(),
                });
            }
        }
        // A wait for the ring looks again even when nothing was queued: what it submitted
        // has been started.
        woken.push(WaitKey::Readable(ring.borrow().queues.id));
        for key in woken {
            self.sys().wake(key);
        }
        left
    }

    /// Parks a call; a call parked in the sync slot holds its runner, which stops using CPU.
    fn park(
        &mut self,
        task: TaskId,
        slot: Slot,
        frame: Vec<u8>,
        state: CallState,
        keys: Vec<WaitKey>,
    ) {
        if slot == Slot::Sync {
            let now = self.host.monotonic();
            self.tasks.count_load(now);
            if let Some(entry) = self.tasks.task_mut(task) {
                entry.cpu.park(now);
            }
        }
        self.waits.park(task, slot, frame, state, keys);
    }

    /// Takes a parked call back to run or drop it; its runner uses CPU again.
    fn unpark(&mut self, task: TaskId, slot: Slot) -> Option<Parked> {
        let parked = self.waits.take(task, slot)?;
        if slot == Slot::Sync {
            let now = self.host.monotonic();
            self.tasks.count_load(now);
            if let Some(entry) = self.tasks.task_mut(task) {
                entry.cpu.resume(now);
            }
        }
        Some(parked)
    }

    /// Decodes and dispatches the frame once; returns the result and the syscall number.
    fn attempt(
        &mut self,
        task: TaskId,
        frame: &mut [u8],
        state: &mut CallState,
    ) -> (Result<i64, Stop>, u32) {
        let mut woken = Vec::new();
        let (asked, raw) = crate::abi::raw_call(frame);
        let (result, number) = match decode_request(frame) {
            Err(errno) => {
                // A `fcntl` command nobody knows is refused where the frame is read.
                let unknown = asked == crate::abi::nr::FCNTL
                    && errno == Errno::EINVAL
                    && crate::abi::FcntlCmd::decode(raw[1], 0).is_err()
                    && !FCNTL_LOCKS.contains(&raw[1]);
                if let (true, Some(pid)) = (unknown, self.tasks.task(task).map(|task| task.pid)) {
                    let kind = crate::task::unsupported::Kind::Fcntl;
                    self.tasks
                        .note_unsupported(pid, kind, raw[1].cast_unsigned(), raw);
                }
                (Err(Stop::Fail(errno)), 0)
            }
            Ok(Request {
                call: Syscall::Unimplemented(number),
                ..
            }) => {
                *self.enosys.entry(number).or_default() += 1;
                if let Some(pid) = self.tasks.task(task).map(|task| task.pid) {
                    let kind = crate::task::unsupported::Kind::Syscall;
                    self.tasks
                        .note_unsupported(pid, kind, u64::from(number), raw);
                }
                (Err(Stop::Fail(Errno::ENOSYS)), number)
            }
            // A call that waited is let finish: what it did so far would be lost.
            Ok(request)
                if !state.parked
                    && self.host.low_memory()
                    && syscall::low::grows(self, task, &request.call) =>
            {
                (Err(Stop::Fail(Errno::ENOMEM)), request.call.nr())
            }
            Ok(request) => {
                let number = request.call.nr();
                (
                    syscall::dispatch(self, task, request.call, state, &mut woken),
                    number,
                )
            }
        };
        for key in woken {
            self.sys().wake(key);
        }
        (result, number)
    }

    /// The process `task` belongs to.
    pub(crate) fn process_of(&self, task: TaskId) -> Option<&crate::task::Process> {
        self.tasks.get(self.tasks.pid_of(task)?)
    }

    /// Releases what a finished or cancelled call held; a temporary signal mask is restored
    /// unless the call was interrupted for a handler, which restores it on return.
    fn finish_state(&mut self, task: TaskId, state: CallState, ret: Option<i64>) {
        let interrupted = ret.is_some_and(|ret| {
            ret == errno_ret(Errno::EINTR) || ret == -i64::from(signal::ERESTARTSYS)
        });
        if state.temp_mask
            && !interrupted
            && let Some(entry) = self.tasks.task_mut(task)
            && let Some(saved) = entry.saved_mask.take()
        {
            entry.mask = saved;
            let pid = entry.pid;
            self.sys().settle(pid);
        }
        self.release_pins(state.pins);
    }

    /// Drops the file references a finished or cancelled call held.
    fn release_pins(&mut self, pins: Vec<(Fd, Rc<OpenFile>)>) {
        for (_, pinned) in pins {
            self.sys().release(pinned);
        }
    }

    /// Reruns woken calls until none is runnable, then asks the host for the next deadline.
    /// Returns the time at which it was done.
    fn settle(&mut self) -> Timespec {
        loop {
            for key in std::mem::take(&mut self.vfs.watches.wakes) {
                self.sys().wake(key);
            }
            if !self.net.wire.idle() {
                self.with_stack(|stack| stack.run());
            }
            self.ring_work();
            let Some((task, slot)) = self.waits.next_runnable() else {
                if self.net.wire.idle() {
                    break;
                }
                continue;
            };
            let parked = self.unpark(task, slot).expect("runnable calls are parked");
            match self.run(task, slot, parked.frame, parked.state) {
                Ran::Reply(reply, Some(op)) => {
                    let ring = Rc::clone(&op.ring);
                    let next = self.ring_reply(&reply, *op);
                    self.ring_start(task, &ring, next);
                }
                Ran::Reply(reply, None) => self.waits.completions.push_back(reply),
                Ran::Parked | Ran::Gone => {}
            }
        }
        if std::mem::take(&mut self.vfs.watches.host_ready) {
            self.host.watch_ready();
        }
        if self.upkeep.is_none() && self.vfs.uncommitted() {
            self.upkeep = Some(crate::time::add(self.host.monotonic(), COMMIT_INTERVAL));
        }
        let now = self.host.monotonic();
        let timers = [
            self.tasks.timer_wake(now),
            self.tasks.cpu_limit_wake(now),
            self.tasks.groups_wake(now),
        ];
        let timers = timers.into_iter().flatten().min();
        let timerfds = self.vfs.timerfds.next();
        let next = [
            self.waits.earliest_deadline(),
            self.upkeep,
            timers,
            timerfds,
            self.net.held_until(),
            self.net.wire.next(),
        ]
        .into_iter()
        .flatten()
        .min();
        if let Some(at) = next
            && next != self.waits.armed
        {
            self.host.wake_at(at);
        }
        self.waits.armed = next;
        now
    }
}

fn stored_now(host: &impl Host) -> system_storage::Timespec {
    let now = host.now();
    system_storage::Timespec {
        sec: now.tv_sec,
        nsec: u32::try_from(now.tv_nsec).expect("normalized nanoseconds"),
    }
}

type RingRef = Rc<RefCell<Ring>>;

/// What one attempt of a call came to.
enum Ran {
    /// The reply, and for an operation of an io_uring what it was.
    Reply(Reply, Option<Box<Op>>),
    Parked,
    /// The caller's process exited during the call; no reply is written.
    Gone,
}

/// Exit status of a process whose runner could not start, as shells report "not found".
const START_FAILED: u8 = 127;

fn errno_ret(errno: Errno) -> i64 {
    -i64::from(errno.as_raw())
}
