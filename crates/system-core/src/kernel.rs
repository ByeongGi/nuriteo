//! The kernel: one instance owns every process, file, and inode, and every parked call.

use std::collections::BTreeMap;

use std::cell::RefCell;
use std::net::SocketAddr;
use std::rc::Rc;

use system_storage::{FileStore, MemStore};

use crate::abi::{
    Errno, Fd, Request, Syscall, Timespec, decode_request, inotify, set_frame_ret, signal,
};
use crate::file::{FdTable, OpenFile};
use crate::host::{ConnId, Host, HostEvent, Outbound, PortEvent};
use crate::socket::addr::SockAddr;
use crate::socket::net::{Net, Proto};
use crate::socket::queue::Record;
use crate::socket::{Link, Pending, Phase, SHUTDOWN_MASK, Socket, conn};
use crate::syscall::{self, Stop};
use crate::task::control::{Started, Sys};
use crate::task::signal::{Actions, SigSet, Signal};
use crate::task::{Child, Cred, ExitStatus, Life, Pid, ProcessImage, TaskId, Tasks};
use crate::vfs::watch::{Owner, WatchEvent, WatchId};
use crate::vfs::{Follow, Kind, SeedError, Update, Vfs, Vnode, Walker};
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
        let mut vfs = Vfs::new(host.now(), root, tmp)?;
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
        let outcome = match self.run(task, slot, frame, CallState::fresh()) {
            Ran::Reply(reply) => SysOutcome::Done(reply),
            Ran::Parked => SysOutcome::Blocked,
            Ran::Gone => SysOutcome::Exited,
        };
        self.settle();
        outcome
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
        for (target, signal, info) in signals {
            self.sys().send(target, signal, info);
        }
        let mut woken = Vec::new();
        self.vfs.timerfds.expire(now, &mut woken);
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
        let Some(sock) = self
            .net
            .relays
            .get(&conn)
            .and_then(|relay| relay.sock.upgrade())
        else {
            return data.len();
        };
        let mut s = sock.borrow_mut();
        let room = (s.opts.rcvbuf as usize).saturating_sub(s.rx.bytes());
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
            .find(Proto::Tcp, dest, Socket::listening)
            .ok_or(Errno::ECONNREFUSED)?;
        if matches!(&listener.borrow().link, Link::Listen(queue) if queue.full()) {
            return Err(Errno::EAGAIN);
        }
        let id = crate::wait::FileId(self.next_id);
        self.next_id += 1;
        let server = {
            let l = listener.borrow();
            let cred = Cred::of(l.cred.uid, l.cred.gid);
            let now = self.vfs.clock.at(self.host.now());
            let ino = self.vfs.new_socket_inode(cred, now);
            let mut server = Socket::new(id, ino, l.domain, l.kind, l.protocol, l.cred);
            server.opts = l.opts;
            server.local = Some(SockAddr::Inet(dest));
            server.remote = Some(SockAddr::Inet(peer));
            server.phase = Phase::Connected;
            Rc::new(RefCell::new(server))
        };
        let conn = self.net.new_relay(&server);
        server.borrow_mut().link = Link::Remote(conn);
        let mut woken = Vec::new();
        {
            let mut l = listener.borrow_mut();
            if let Link::Listen(queue) = &mut l.link {
                queue.ready.push_back(server);
            }
            l.queues.wake_readers(&mut woken);
        }
        for key in woken {
            self.sys().wake(key);
        }
        self.settle();
        Ok(conn)
    }

    /// Every TCP socket listening now, as the port events reported them.
    pub fn listeners(&self) -> Vec<PortEvent> {
        self.net
            .listeners()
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
        let (cwd, root_dir) = (from.cwd, from.root);
        let child = Child {
            image,
            uts: self.tasks.uts_of(parent),
            ipc: self.tasks.ipc_of(parent),
            fds: FdTable::default(),
            actions: Actions::default(),
            mask: SigSet::EMPTY,
            start: self.host.monotonic(),
            cred: root.then_some(Cred::ROOT),
            seccomp: crate::task::seccomp::Seccomp::Off,
            landlock: crate::task::landlock::Domain::default(),
            auxv: std::rc::Rc::from([]),
            memory: None,
            name: None,
        };
        let task = self.tasks.spawn(parent, child);
        self.vfs.acquire(cwd);
        self.vfs.acquire(root_dir);
        Some(task)
    }

    /// Adds a task (thread) to the process of `sibling` with the sibling's signal mask; it
    /// shares the descriptor table and signal handlers.
    ///
    /// Returns `None` when `sibling` does not exist.
    pub fn create_thread(&mut self, sibling: TaskId) -> Option<TaskId> {
        let entry = self.tasks.task(sibling)?;
        let (pid, mask, seccomp) = (entry.pid, entry.mask, entry.seccomp.clone());
        let (landlock, comm) = (entry.landlock.clone(), entry.comm.clone());
        let uts = std::rc::Rc::clone(&entry.uts);
        let ipc = std::rc::Rc::clone(&entry.ipc);
        let now = self.host.monotonic();
        let thread = self.tasks.add_task(pid, mask, now);
        // A thread starts under the filters and in the Landlock domain of the one that made it.
        let made = self.tasks.task_mut(thread).expect("just added");
        made.seccomp = seccomp;
        made.landlock = landlock;
        made.comm = comm;
        made.uts = uts;
        made.ipc = ipc;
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
            cred: self.tasks.get(Pid::INIT).expect("init lives").cred,
            root: self.vfs.root(),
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
            .create(parent, name.to_vec(), Kind::File, 0o755, Cred::ROOT, now)?;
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

    /// Runs one attempt of a call.
    ///
    /// A call that would wait while its task has a signal for a handler runs once more as
    /// interrupted; it then returns the bytes it moved, `EINTR`, or the restart marker when the
    /// handler has `SA_RESTART` and Linux restarts the call.
    fn run(&mut self, task: TaskId, slot: Slot, mut frame: Vec<u8>, mut state: CallState) -> Ran {
        let stopped = self
            .tasks
            .pid_of(task)
            .and_then(|pid| self.tasks.get(pid))
            .is_some_and(|process| process.life == Life::Stopped);
        if stopped {
            self.park(task, slot, frame, state, Vec::new());
            return Ran::Parked;
        }
        let (mut result, number) = self.attempt(task, &mut frame, &mut state);
        if matches!(result, Err(Stop::Block(_))) && self.sys().catchable(task).is_some() {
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
                Resume::Fresh | Resume::Written { .. } | Resume::Connecting => {
                    let restarts = syscall::restartable(number)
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
        self.finish_state(task, state, Some(ret));
        set_frame_ret(&mut frame, ret);
        Ran::Reply(Reply::new(task, slot, ret, frame))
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
    fn settle(&mut self) {
        loop {
            for key in std::mem::take(&mut self.vfs.watches.wakes) {
                self.sys().wake(key);
            }
            let Some((task, slot)) = self.waits.next_runnable() else {
                break;
            };
            let parked = self.unpark(task, slot).expect("runnable calls are parked");
            if let Ran::Reply(reply) = self.run(task, slot, parked.frame, parked.state) {
                self.waits.completions.push_back(reply);
            }
        }
        if std::mem::take(&mut self.vfs.watches.host_ready) {
            self.host.watch_ready();
        }
        if self.upkeep.is_none() && self.vfs.uncommitted() {
            self.upkeep = Some(crate::time::add(self.host.monotonic(), COMMIT_INTERVAL));
        }
        let now = self.host.monotonic();
        let timers = [self.tasks.timer_wake(now), self.tasks.cpu_limit_wake(now)];
        let timers = timers.into_iter().flatten().min();
        let timerfds = self.vfs.timerfds.next();
        let next = [
            self.waits.earliest_deadline(),
            self.upkeep,
            timers,
            timerfds,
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
    }
}

fn stored_now(host: &impl Host) -> system_storage::Timespec {
    let now = host.now();
    system_storage::Timespec {
        sec: now.tv_sec,
        nsec: u32::try_from(now.tv_nsec).expect("normalized nanoseconds"),
    }
}

/// What one attempt of a call came to.
enum Ran {
    Reply(Reply),
    Parked,
    /// The caller's process exited during the call; no reply is written.
    Gone,
}

/// Exit status of a process whose runner could not start, as shells report "not found".
const START_FAILED: u8 = 127;

fn errno_ret(errno: Errno) -> i64 {
    -i64::from(errno.as_raw())
}
