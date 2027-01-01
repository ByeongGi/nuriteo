//! System V message queues, semaphore sets and shared memory segments.
//!
//! All are objects of the kernel that every process reaches by a key or an id, with an owner
//! and a mode as a file has. A call that cannot go on yet (a full queue, no message of the
//! type asked for, a semaphore too low) waits on the object's key, which every change to the
//! object fires; the call is then run again from the start.
//!
//! A shared memory segment is an unnamed file on the file system of `/dev/shm`. The kernel
//! maps no memory, so `shmat` here counts the attachment and hands the runner a descriptor of
//! that file, which the runner maps as it maps any file; `shmdt` takes the segment's id.
//!
//! What differs from Linux: a semaphore set has at most 256 semaphores, and `MSG_COPY`
//! is not there. An object is in the IPC namespace of the
//! thread that made it; ids are not used twice across namespaces, where Linux counts them
//! in each.

use std::collections::{BTreeMap, VecDeque};

use super::{CallResult, Cx, Stop, SysResult};
use crate::abi::{
    Cloexec, Errno, MsgctlArgs, MsggetArgs, MsgrcvArgs, MsgsndArgs, OpenFlags, SemctlArgs,
    SemgetArgs, ShmatArgs, ShmctlArgs, ShmgetArgs, Timespec, open,
};
use crate::file::FileKind;
use crate::task::caps::cap;
use crate::task::ns::IpcNs;
use crate::task::settings::Setting;
use crate::task::userns::{IdKind, UserNsRef};
use crate::task::{Cred, Pid, TaskId};
use crate::vfs::{Follow, InodeId, SysvIpc, Vnode};
use crate::wait::WaitKey;

/// The largest segment: no more memory than that is shared between processes in all.
const MOST_SEGMENT: u64 = 1 << 30;

const IPC_CREAT: i32 = 0o1000;
const IPC_EXCL: i32 = 0o2000;
const IPC_NOWAIT: i32 = 0o4000;
const MSG_NOERROR: i32 = 0o10000;
const MSG_EXCEPT: i32 = 0o20000;
const MSG_COPY: i32 = 0o40000;
const SEM_UNDO: i32 = 0x1000;

const IPC_RMID: i32 = 0;
const IPC_SET: i32 = 1;
const IPC_STAT: i32 = 2;
/// The limits, and with `MSG_INFO`, `SEM_INFO` and `SHM_INFO` what is in use; they return the
/// highest index in use, which is the highest id here.
const IPC_INFO: i32 = 3;
/// `IPC_STAT` of the object at an index, which returns its id; an index is an id here. The
/// `_ANY` ones ask no permission.
const MSG_STAT: i32 = 11;
const MSG_INFO: i32 = 12;
const MSG_STAT_ANY: i32 = 13;
const SEM_STAT: i32 = 18;
const SEM_INFO: i32 = 19;
const SEM_STAT_ANY: i32 = 20;
const SHM_STAT: i32 = 13;
const SHM_INFO: i32 = 14;
const SHM_STAT_ANY: i32 = 15;
const GETPID: i32 = 11;
const GETVAL: i32 = 12;
const GETALL: i32 = 13;
const GETNCNT: i32 = 14;
const GETZCNT: i32 = 15;
const SETVAL: i32 = 16;
const SETALL: i32 = 17;
const SHM_LOCK: i32 = 11;
const SHM_UNLOCK: i32 = 12;
const SHM_RDONLY: i32 = 0o10000;
/// The bit of a segment's mode that says `SHM_LOCK` was asked.
const SHM_LOCKED: u32 = 0o2000;

/// The highest value of a semaphore.
const SEMVMX: i32 = 32767;

const READ: u32 = 0o4;
const WRITE: u32 = 0o2;

/// `struct ipc64_perm` as the 64-bit ABI has it.
const PERM_SIZE: usize = 48;
/// `struct msqid64_ds`.
const MSQID_SIZE: usize = 120;
/// `struct semid64_ds`.
const SEMID_SIZE: usize = 88;
/// `struct shmid64_ds`.
const SHMID_SIZE: usize = 112;
/// `struct sembuf`.
const SEMBUF_SIZE: usize = 6;

/// Who owns an object and who may use it.
#[derive(Debug, Clone)]
struct Perm {
    /// The IPC namespace the object is in, by its inode number, and the user namespace that
    /// belongs to.
    ns: u64,
    users: UserNsRef,
    key: i32,
    uid: u32,
    gid: u32,
    cuid: u32,
    cgid: u32,
    mode: u32,
}

impl Perm {
    fn new(ns: &IpcNs, key: i32, cred: &Cred, flags: i32) -> Self {
        Self {
            ns: ns.ino,
            users: ns.owner.clone(),
            key,
            uid: cred.uid,
            gid: cred.gid,
            cuid: cred.uid,
            cgid: cred.gid,
            mode: flags.cast_unsigned() & 0o777,
        }
    }

    /// Whether `cred` has every bit of `want`: as the owner or the creator, else by group,
    /// else as anyone. Root has them all.
    fn permits(&self, cred: &Cred, want: u32) -> bool {
        if cred.can_in(&self.users, cap::IPC_OWNER) {
            return true;
        }
        let granted = if cred.uid == self.uid || cred.uid == self.cuid {
            self.mode >> 6
        } else if cred.in_group(self.gid) || cred.in_group(self.cgid) {
            self.mode >> 3
        } else {
            self.mode
        } & 0o7;
        want & !granted == 0
    }

    /// Whether `cred` may change or remove the object.
    fn owned_by(&self, cred: &Cred) -> bool {
        cred.can_in(&self.users, cap::SYS_ADMIN) || cred.uid == self.uid || cred.uid == self.cuid
    }

    /// The `ipc64_perm`, for a reader in the user namespace `viewer`.
    fn encode(&self, out: &mut [u8], viewer: &UserNsRef) {
        let fields = [
            self.key.cast_unsigned(),
            viewer.uid(self.uid),
            viewer.gid(self.gid),
            viewer.uid(self.cuid),
            viewer.gid(self.cgid),
            self.mode,
        ];
        for (index, field) in fields.iter().enumerate() {
            out[index * 4..index * 4 + 4].copy_from_slice(&field.to_le_bytes());
        }
    }

    /// `IPC_SET`: the owner, the group and the mode of the `ipc64_perm` in `from`,
    /// by the names of `caller`.
    fn set(&mut self, from: &[u8], caller: &UserNsRef) -> Result<(), Errno> {
        let field = |index: usize| {
            u32::from_le_bytes(
                from[index * 4..index * 4 + 4]
                    .try_into()
                    .expect("four bytes"),
            )
        };
        let uid = caller.known(IdKind::User, field(1)).ok_or(Errno::EINVAL)?;
        let gid = caller.known(IdKind::Group, field(2)).ok_or(Errno::EINVAL)?;
        (self.uid, self.gid) = (uid, gid);
        self.mode = field(5) & 0o777 | self.mode & SHM_LOCKED;
        Ok(())
    }
}

/// Writes `values` as the `int` fields of a structure.
fn put_ints(out: &mut [u8], values: &[i32]) {
    for (field, value) in out.chunks_exact_mut(4).zip(values) {
        field.copy_from_slice(&value.to_le_bytes());
    }
}

fn int(value: usize) -> i32 {
    i32::try_from(value).unwrap_or(i32::MAX)
}

fn put(out: &mut [u8], at: usize, value: i64) {
    out[at..at + 8].copy_from_slice(&value.to_le_bytes());
}

fn count(value: usize) -> i64 {
    i64::try_from(value).expect("counts fit in i64")
}

#[derive(Debug)]
struct Message {
    kind: i64,
    text: Vec<u8>,
}

#[derive(Debug)]
struct Queue {
    perm: Perm,
    messages: VecDeque<Message>,
    /// The bytes of the texts queued.
    bytes: usize,
    /// The most bytes the queue holds.
    limit: usize,
    sent: i64,
    received: i64,
    changed: i64,
    sender: u32,
    receiver: u32,
}

/// What a waiting `semop` waits for on one semaphore.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Awaits {
    Increase,
    Zero,
}

#[derive(Debug, Clone, Copy, Default)]
struct Semaphore {
    value: i32,
    /// The process of the last operation.
    pid: u32,
}

#[derive(Debug)]
struct Set {
    perm: Perm,
    semaphores: Vec<Semaphore>,
    operated: i64,
    changed: i64,
    /// The calls waiting on the set, for `GETNCNT` and `GETZCNT`.
    waiting: Vec<(TaskId, usize, Awaits)>,
}

#[derive(Debug)]
struct Segment {
    perm: Perm,
    size: u64,
    /// The unnamed file that holds the segment, held once.
    file: InodeId,
    /// Attachments by process.
    attached: BTreeMap<Pid, u32>,
    /// `IPC_RMID` was asked: the segment goes with its last attachment.
    removed: bool,
    creator: u32,
    /// The process of the last `shmat` or `shmdt`.
    last: u32,
    attached_at: i64,
    detached_at: i64,
    changed: i64,
}

const SHM_HUGETLB: i32 = 0o4000;

/// The System V objects of the kernel.
#[derive(Debug, Default)]
pub(crate) struct Ipc {
    queues: BTreeMap<i32, Queue>,
    sets: BTreeMap<i32, Set>,
    /// The sets that have a key, by namespace and key.
    set_keys: BTreeMap<(u64, i32), i32>,
    /// How many sets there are in a namespace, and how many semaphores in them.
    set_totals: BTreeMap<u64, (usize, usize)>,
    segments: BTreeMap<i32, Segment>,
    /// The memory processes share, by page.
    pub(crate) arena: super::arena::Arena,
    /// The id the next object gets; ids are not used twice.
    next: i32,
    /// What `SEM_UNDO` operations of a process added to a semaphore, taken back when it ends.
    undo: BTreeMap<(Pid, i32, usize), i32>,
}

impl Ipc {
    fn id(&mut self) -> i32 {
        let id = self.next;
        self.next += 1;
        id
    }

    /// Adds a set. There may be tens of thousands, so nothing that makes one looks at all.
    fn add_set(&mut self, set: Set) -> i32 {
        let id = self.id();
        let (ns, key) = (set.perm.ns, set.perm.key);
        if key != 0 {
            self.set_keys.insert((ns, key), id);
        }
        let totals = self.set_totals.entry(ns).or_default();
        totals.0 += 1;
        totals.1 += set.semaphores.len();
        self.sets.insert(id, set);
        id
    }

    /// Removes a set, and what is to be undone in it.
    fn remove_set(&mut self, id: i32) {
        let Some(set) = self.sets.remove(&id) else {
            return;
        };
        let (ns, key) = (set.perm.ns, set.perm.key);
        if key != 0 {
            self.set_keys.remove(&(ns, key));
        }
        if let Some(totals) = self.set_totals.get_mut(&ns) {
            totals.0 -= 1;
            totals.1 -= set.semaphores.len();
            if totals.0 == 0 {
                self.set_totals.remove(&ns);
            }
        }
        self.undo.retain(|(_, set, _), _| *set != id);
    }

    /// Ends every attachment of `pid` to a segment, as its end and its `execve` do. Returns
    /// the files of the removed segments that nothing is attached to any more, for the caller
    /// to release.
    pub(crate) fn detach_all(&mut self, pid: Pid, now: i64) -> Vec<InodeId> {
        self.arena.leave(pid, now);
        for segment in self.segments.values_mut() {
            if segment.attached.remove(&pid).is_some() {
                segment.detached_at = now;
                segment.last = pid.as_u32();
            }
        }
        self.reap()
    }

    /// Whether `file` holds a segment.
    pub(crate) fn is_segment(&self, file: InodeId) -> bool {
        self.segments.values().any(|segment| segment.file == file)
    }

    /// A forked child has what its parent had attached.
    pub(crate) fn fork(&mut self, parent: Pid, child: Pid) {
        self.arena.fork(parent, child);
        for segment in self.segments.values_mut() {
            if let Some(count) = segment.attached.get(&parent).copied() {
                segment.attached.insert(child, count);
            }
        }
    }

    /// Drops the removed segments with no attachment and returns their files.
    fn reap(&mut self) -> Vec<InodeId> {
        let gone: Vec<i32> = self
            .segments
            .iter()
            .filter(|(_, segment)| segment.removed && segment.attached.is_empty())
            .map(|(id, _)| *id)
            .collect();
        gone.into_iter()
            .filter_map(|id| self.segments.remove(&id))
            .map(|segment| segment.file)
            .collect()
    }

    /// A process ended: its `SEM_UNDO` adjustments are taken back. Returns the sets changed,
    /// whose waiters must look again.
    pub(crate) fn exit(&mut self, pid: Pid) -> Vec<WaitKey> {
        let mine: Vec<(Pid, i32, usize)> = self
            .undo
            .range((pid, i32::MIN, 0)..=(pid, i32::MAX, usize::MAX))
            .map(|(key, _)| *key)
            .collect();
        let mut changed = Vec::new();
        for key in mine {
            let adjust = self.undo.remove(&key).expect("the key was just listed");
            let (_, id, index) = key;
            if let Some(semaphore) = self
                .sets
                .get_mut(&id)
                .and_then(|set| set.semaphores.get_mut(index))
            {
                semaphore.value = (semaphore.value + adjust).clamp(0, SEMVMX);
                semaphore.pid = pid.as_u32();
                changed.push(WaitKey::Ipc(id));
            }
        }
        changed
    }
}

/// What `msgget` and `semget` do with a key: the object that has it, when the caller may use
/// it as `flags` asks, or `None` when one is to be made.
fn find(
    found: Option<(i32, Perm)>,
    key: i32,
    flags: i32,
    cred: &Cred,
) -> Result<Option<i32>, Errno> {
    let Some((id, perm)) = found.filter(|_| key != 0) else {
        return if key == 0 || flags & IPC_CREAT != 0 {
            Ok(None)
        } else {
            Err(Errno::ENOENT)
        };
    };
    if flags & IPC_CREAT != 0 && flags & IPC_EXCL != 0 {
        return Err(Errno::EEXIST);
    }
    let asked = flags.cast_unsigned() & 0o777;
    let want = (asked >> 6 | asked >> 3 | asked) & 0o7;
    if !perm.permits(cred, want) {
        return Err(Errno::EACCES);
    }
    Ok(Some(id))
}

impl Cx<'_> {
    /// The IPC namespace of the calling thread, which the objects it sees are in.
    fn ipc_ns(&self) -> u64 {
        self.me().ns.ipc.ino
    }

    /// An IPC namespace that no thread is in and no file is open on ends: its queues and
    /// semaphore sets go, and its segments when nothing is attached to them any more.
    pub(super) fn end_ipc(&mut self, ns: u64) {
        let queues: Vec<i32> = self
            .ipc
            .queues
            .iter()
            .filter(|(_, queue)| queue.perm.ns == ns)
            .map(|(id, _)| *id)
            .collect();
        let sets: Vec<i32> = self
            .ipc
            .sets
            .iter()
            .filter(|(_, set)| set.perm.ns == ns)
            .map(|(id, _)| *id)
            .collect();
        for id in queues {
            self.ipc.queues.remove(&id);
            self.woken.push(WaitKey::Ipc(id));
        }
        for id in sets {
            self.ipc.remove_set(id);
            self.woken.push(WaitKey::Ipc(id));
        }
        for segment in self
            .ipc
            .segments
            .values_mut()
            .filter(|segment| segment.perm.ns == ns)
        {
            segment.removed = true;
        }
        for file in self.ipc.reap() {
            self.vfs.release(Vnode::Inode(file));
        }
        self.vfs.end_queues(ns);
    }

    fn seconds(&self) -> i64 {
        self.now().tv_sec
    }

    /// The errno for an id that names nothing: the object was removed while the call waited
    /// for it, or it never was.
    fn gone(&self) -> Errno {
        if self.state.parked {
            Errno::EIDRM
        } else {
            Errno::EINVAL
        }
    }

    pub(super) fn msgget(&mut self, a: MsggetArgs) -> SysResult {
        let cred = self.cred();
        let ns = self.ipc_ns();
        let found = self
            .ipc
            .queues
            .iter()
            .find(|(_, queue)| queue.perm.key == a.key && queue.perm.ns == ns)
            .map(|(id, queue)| (*id, queue.perm.clone()));
        if let Some(id) = find(found, a.key, a.msgflg, &cred)? {
            return Ok(i64::from(id));
        }
        let there = self.ipc.queues.values().filter(|queue| queue.perm.ns == ns);
        if there.count() >= self.size_of(Setting::MsgMni) {
            return Err(Errno::ENOSPC);
        }
        let limit = self.size_of(Setting::MsgMnb);
        let id = self.ipc.id();
        let now = self.seconds();
        self.ipc.queues.insert(
            id,
            Queue {
                perm: Perm::new(&self.me().ns.ipc, a.key, &cred, a.msgflg),
                messages: VecDeque::new(),
                bytes: 0,
                limit,
                sent: 0,
                received: 0,
                changed: now,
                sender: 0,
                receiver: 0,
            },
        );
        Ok(i64::from(id))
    }

    pub(super) fn msgsnd(&mut self, a: MsgsndArgs<'_>) -> CallResult {
        if a.mtype < 1 || a.mtext.len() > self.size_of(Setting::MsgMax) {
            return Err(Errno::EINVAL.into());
        }
        let (cred, pid, now, gone) = (self.cred(), self.pid, self.seconds(), self.gone());
        let ns = self.ipc_ns();
        let queue = self
            .ipc
            .queues
            .get_mut(&a.msqid)
            .filter(|found| found.perm.ns == ns)
            .ok_or(gone)?;
        if !queue.perm.permits(&cred, WRITE) {
            return Err(Errno::EACCES.into());
        }
        if queue.bytes + a.mtext.len() > queue.limit {
            if a.msgflg & IPC_NOWAIT != 0 {
                return Err(Errno::EAGAIN.into());
            }
            return Err(Stop::Block(vec![WaitKey::Ipc(a.msqid)]));
        }
        queue.bytes += a.mtext.len();
        queue.messages.push_back(Message {
            kind: a.mtype,
            text: a.mtext.to_vec(),
        });
        queue.sent = now;
        queue.sender = pid.as_u32();
        self.woken.push(WaitKey::Ipc(a.msqid));
        Ok(0)
    }

    pub(super) fn msgrcv(&mut self, a: MsgrcvArgs<'_>) -> CallResult {
        if a.msgflg & MSG_COPY != 0 {
            return Err(Errno::ENOSYS.into());
        }
        let (cred, pid, now, gone) = (self.cred(), self.pid, self.seconds(), self.gone());
        let ns = self.ipc_ns();
        let queue = self
            .ipc
            .queues
            .get_mut(&a.msqid)
            .filter(|found| found.perm.ns == ns)
            .ok_or(gone)?;
        if !queue.perm.permits(&cred, READ) {
            return Err(Errno::EACCES.into());
        }
        // The first message, the first of a type, the first not of it, or the first of the
        // lowest type up to a bound.
        let found = match a.msgtyp {
            0 => (!queue.messages.is_empty()).then_some(0),
            kind if kind > 0 => {
                let except = a.msgflg & MSG_EXCEPT != 0;
                queue
                    .messages
                    .iter()
                    .position(|message| (message.kind == kind) != except)
            }
            bound => queue
                .messages
                .iter()
                .enumerate()
                .filter(|(_, message)| message.kind <= bound.saturating_neg())
                .min_by_key(|(_, message)| message.kind)
                .map(|(index, _)| index),
        };
        let Some(index) = found else {
            if a.msgflg & IPC_NOWAIT != 0 {
                return Err(Errno::ENOMSG.into());
            }
            return Err(Stop::Block(vec![WaitKey::Ipc(a.msqid)]));
        };
        let length = queue.messages[index].text.len();
        if length > a.mtext.len() && a.msgflg & MSG_NOERROR == 0 {
            return Err(Errno::E2BIG.into());
        }
        let message = queue.messages.remove(index).expect("the index was found");
        let taken = length.min(a.mtext.len());
        a.mtext[..taken].copy_from_slice(&message.text[..taken]);
        a.mtype.copy_from_slice(&message.kind.to_le_bytes());
        queue.bytes -= length;
        queue.received = now;
        queue.receiver = pid.as_u32();
        self.woken.push(WaitKey::Ipc(a.msqid));
        Ok(count(taken))
    }

    pub(super) fn msgctl(&mut self, a: MsgctlArgs<'_>) -> SysResult {
        let (cred, now) = (self.cred(), self.seconds());
        let ns = self.ipc_ns();
        if matches!(a.cmd, IPC_INFO | MSG_INFO) {
            let mine = || {
                self.ipc
                    .queues
                    .iter()
                    .filter(|(_, queue)| queue.perm.ns == ns)
            };
            let limit = |setting| int(self.size_of(setting));
            let max = limit(Setting::MsgMax);
            let (mnb, mni) = (limit(Setting::MsgMnb), limit(Setting::MsgMni));
            // `struct msginfo`: msgpool, msgmap, msgmax, msgmnb, msgmni, msgssz, msgtql, and a
            // short. `MSG_INFO` has the queues, the messages and their bytes in three of them.
            let (pool, map, tql) = if a.cmd == MSG_INFO {
                (
                    int(mine().count()),
                    int(mine().map(|(_, queue)| queue.messages.len()).sum()),
                    int(mine().map(|(_, queue)| queue.bytes).sum()),
                )
            } else {
                ((mnb / 1024).saturating_mul(mni / 1024), mnb, mnb)
            };
            let limits = [pool, map, max, mnb, mni, 16, tql];
            a.stat.fill(0);
            put_ints(a.stat, &limits);
            a.stat[28..30].copy_from_slice(&u16::MAX.to_le_bytes());
            return Ok(i64::from(mine().map(|(id, _)| *id).max().unwrap_or(0)));
        }
        let viewer = std::rc::Rc::clone(&self.proc().pid_ns);
        let most = self.size_of(Setting::MsgMnb);
        let queue = self
            .ipc
            .queues
            .get_mut(&a.msqid)
            .filter(|found| found.perm.ns == ns)
            .ok_or(Errno::EINVAL)?;
        match a.cmd {
            IPC_STAT | MSG_STAT | MSG_STAT_ANY => {
                if a.cmd != MSG_STAT_ANY && !queue.perm.permits(&cred, READ) {
                    return Err(Errno::EACCES);
                }
                a.stat.fill(0);
                queue.perm.encode(a.stat, &cred.user_ns);
                put(a.stat, PERM_SIZE, queue.sent);
                put(a.stat, PERM_SIZE + 8, queue.received);
                put(a.stat, PERM_SIZE + 16, queue.changed);
                put(a.stat, PERM_SIZE + 24, count(queue.bytes));
                put(a.stat, PERM_SIZE + 32, count(queue.messages.len()));
                put(a.stat, PERM_SIZE + 40, count(queue.limit));
                let (sender, receiver) =
                    (viewer.number(queue.sender), viewer.number(queue.receiver));
                let pids = i64::from(sender) | i64::from(receiver) << 32;
                put(a.stat, PERM_SIZE + 48, pids);
                if a.cmd != IPC_STAT {
                    return Ok(i64::from(a.msqid));
                }
            }
            IPC_SET => {
                if a.set.len() < MSQID_SIZE {
                    return Err(Errno::EFAULT);
                }
                if !queue.perm.owned_by(&cred) {
                    return Err(Errno::EPERM);
                }
                let limit = u64::from_le_bytes(
                    a.set[PERM_SIZE + 40..PERM_SIZE + 48]
                        .try_into()
                        .expect("eight bytes"),
                );
                let limit = usize::try_from(limit).map_err(|_| Errno::EINVAL)?;
                if limit > most && !cred.can(cap::SYS_RESOURCE) {
                    return Err(Errno::EPERM);
                }
                queue.perm.set(a.set, &cred.user_ns)?;
                queue.limit = limit;
                queue.changed = now;
                self.woken.push(WaitKey::Ipc(a.msqid));
            }
            IPC_RMID => {
                if !queue.perm.owned_by(&cred) {
                    return Err(Errno::EPERM);
                }
                self.ipc.queues.remove(&a.msqid);
                self.woken.push(WaitKey::Ipc(a.msqid));
            }
            _ => return Err(Errno::EINVAL),
        }
        Ok(0)
    }

    pub(super) fn semget(&mut self, a: SemgetArgs) -> SysResult {
        let ns = self.ipc_ns();
        let cred = self.cred();
        let asked = usize::try_from(a.nsems).map_err(|_| Errno::EINVAL)?;
        let found = self.ipc.set_keys.get(&(ns, a.key));
        let found = found.map(|id| (*id, self.ipc.sets[id].perm.clone()));
        if let Some(id) = find(found, a.key, a.semflg, &cred)? {
            if asked > self.ipc.sets[&id].semaphores.len() {
                return Err(Errno::EINVAL);
            }
            return Ok(i64::from(id));
        }
        if asked == 0 || asked > self.size_of(Setting::SemMsl) {
            return Err(Errno::EINVAL);
        }
        let (sets, semaphores) = self.ipc.set_totals.get(&ns).copied().unwrap_or_default();
        if sets >= self.size_of(Setting::SemMni)
            || semaphores + asked > self.size_of(Setting::SemMns)
        {
            return Err(Errno::ENOSPC);
        }
        let now = self.seconds();
        let id = self.ipc.add_set(Set {
            perm: Perm::new(&self.me().ns.ipc, a.key, &cred, a.semflg),
            semaphores: vec![Semaphore::default(); asked],
            operated: 0,
            changed: now,
            waiting: Vec::new(),
        });
        Ok(i64::from(id))
    }

    /// `semop` and `semtimedop`: every operation at once, or none and a wait.
    pub(super) fn semop(
        &mut self,
        semid: i32,
        sops: &[u8],
        timeout: Option<Timespec>,
    ) -> CallResult {
        self.deadline(timeout);
        let operations: Vec<(usize, i32, i32)> = sops
            .chunks_exact(SEMBUF_SIZE)
            .map(|op| {
                let field = |at: usize| [op[at], op[at + 1]];
                (
                    usize::from(u16::from_le_bytes(field(0))),
                    i32::from(i16::from_le_bytes(field(2))),
                    i32::from(i16::from_le_bytes(field(4))),
                )
            })
            .collect();
        if operations.is_empty() || !sops.len().is_multiple_of(SEMBUF_SIZE) {
            return Err(Errno::EINVAL.into());
        }
        if operations.len() > self.size_of(Setting::SemOpm) {
            return Err(Errno::E2BIG.into());
        }
        let (cred, pid, task, now, gone) = (
            self.cred(),
            self.pid,
            self.task,
            self.seconds(),
            self.gone(),
        );
        let (expired, interrupted) = (self.expired(), self.state.interrupted);
        let ns = self.ipc_ns();
        let set = self
            .ipc
            .sets
            .get_mut(&semid)
            .filter(|found| found.perm.ns == ns)
            .ok_or(gone)?;
        // Whatever this call waited for when it last ran, it looks again.
        set.waiting.retain(|(waiter, _, _)| *waiter != task);
        if operations
            .iter()
            .any(|(index, _, _)| *index >= set.semaphores.len())
        {
            return Err(Errno::EFBIG.into());
        }
        let alters = operations.iter().any(|(_, change, _)| *change != 0);
        if !set.perm.permits(&cred, if alters { WRITE } else { READ }) {
            return Err(Errno::EACCES.into());
        }
        let mut values: Vec<i32> = set.semaphores.iter().map(|sem| sem.value).collect();
        let mut blocked = None;
        for (index, change, flags) in &operations {
            let value = &mut values[*index];
            if *change > 0 {
                if *value + change > SEMVMX {
                    return Err(Errno::ERANGE.into());
                }
                *value += change;
            } else if *change < 0 && *value + change >= 0 {
                *value += change;
            } else if *change < 0 {
                blocked = Some((*index, Awaits::Increase, *flags));
                break;
            } else if *value != 0 {
                blocked = Some((*index, Awaits::Zero, *flags));
                break;
            }
        }
        if let Some((index, awaits, flags)) = blocked {
            if flags & IPC_NOWAIT != 0 || expired {
                return Err(Errno::EAGAIN.into());
            }
            // An interrupted call is about to return: it waits for nothing.
            if !interrupted {
                set.waiting.push((task, index, awaits));
            }
            return Err(Stop::Block(vec![WaitKey::Ipc(semid)]));
        }
        for (index, change, flags) in &operations {
            set.semaphores[*index].pid = pid.as_u32();
            if flags & SEM_UNDO != 0 && *change != 0 {
                *self.ipc.undo.entry((pid, semid, *index)).or_default() -= change;
            }
        }
        for (semaphore, value) in set.semaphores.iter_mut().zip(values) {
            semaphore.value = value;
        }
        set.operated = now;
        self.woken.push(WaitKey::Ipc(semid));
        Ok(0)
    }

    pub(super) fn semctl(&mut self, a: SemctlArgs<'_>) -> SysResult {
        let (cred, pid, now) = (self.cred(), self.pid, self.seconds());
        let live: Vec<TaskId> = self
            .ipc
            .sets
            .get(&a.semid)
            .map(|set| {
                set.waiting
                    .iter()
                    .map(|(task, _, _)| *task)
                    .filter(|task| self.tasks.task(*task).is_some())
                    .collect()
            })
            .unwrap_or_default();
        let ns = self.ipc_ns();
        if matches!(a.cmd, IPC_INFO | SEM_INFO) {
            let mine = || self.ipc.sets.iter().filter(|(_, set)| set.perm.ns == ns);
            // `struct seminfo`: semmap, semmni, semmns, semmnu, semmsl, semopm, semume, semusz,
            // semvmx, semaem. `SEM_INFO` has the sets and the semaphores in use in the last
            // but two and the last.
            let limit = |setting| int(self.size_of(setting));
            let (all, mni) = (limit(Setting::SemMns), limit(Setting::SemMni));
            let (msl, opm) = (limit(Setting::SemMsl), limit(Setting::SemOpm));
            let (usz, aem) = if a.cmd == SEM_INFO {
                (
                    int(mine().count()),
                    int(mine().map(|(_, set)| set.semaphores.len()).sum()),
                )
            } else {
                (20, SEMVMX)
            };
            let limits = [all, mni, all, all, msl, opm, opm, usz, SEMVMX, aem];
            put_ints(a.out, &limits);
            return Ok(i64::from(mine().map(|(id, _)| *id).max().unwrap_or(0)));
        }
        let viewer = std::rc::Rc::clone(&self.proc().pid_ns);
        let set = self
            .ipc
            .sets
            .get_mut(&a.semid)
            .filter(|found| found.perm.ns == ns)
            .ok_or(Errno::EINVAL)?;
        set.waiting.retain(|(task, _, _)| live.contains(task));
        let reads = matches!(
            a.cmd,
            GETVAL | GETPID | GETNCNT | GETZCNT | GETALL | IPC_STAT | SEM_STAT
        );
        let writes = matches!(a.cmd, SETVAL | SETALL);
        if (reads && !set.perm.permits(&cred, READ)) || (writes && !set.perm.permits(&cred, WRITE))
        {
            return Err(Errno::EACCES);
        }
        let one = matches!(a.cmd, GETVAL | GETPID | GETNCNT | GETZCNT | SETVAL);
        let index = usize::try_from(a.semnum).unwrap_or(usize::MAX);
        if one && index >= set.semaphores.len() {
            return Err(Errno::EINVAL);
        }
        let waiting = |set: &Set, awaits: Awaits| {
            count(
                set.waiting
                    .iter()
                    .filter(|(_, at, what)| *at == index && *what == awaits)
                    .count(),
            )
        };
        match a.cmd {
            GETVAL => return Ok(i64::from(set.semaphores[index].value)),
            GETPID => return Ok(i64::from(viewer.number(set.semaphores[index].pid))),
            GETNCNT => return Ok(waiting(set, Awaits::Increase)),
            GETZCNT => return Ok(waiting(set, Awaits::Zero)),
            GETALL => {
                for (semaphore, out) in set.semaphores.iter().zip(a.out.chunks_exact_mut(2)) {
                    let value = u16::try_from(semaphore.value).expect("values are below 32768");
                    out.copy_from_slice(&value.to_le_bytes());
                }
            }
            IPC_STAT | SEM_STAT | SEM_STAT_ANY => {
                a.out[..SEMID_SIZE].fill(0);
                set.perm.encode(a.out, &cred.user_ns);
                put(a.out, PERM_SIZE, set.operated);
                put(a.out, PERM_SIZE + 8, set.changed);
                put(a.out, PERM_SIZE + 16, count(set.semaphores.len()));
                if a.cmd != IPC_STAT {
                    return Ok(i64::from(a.semid));
                }
            }
            SETVAL | SETALL => {
                let values: Vec<i32> = if a.cmd == SETVAL {
                    let bytes = a.set.get(..4).ok_or(Errno::EFAULT)?;
                    vec![i32::from_le_bytes(bytes.try_into().expect("four bytes"))]
                } else {
                    if a.set.len() != set.semaphores.len() * 2 {
                        return Err(Errno::EFAULT);
                    }
                    a.set
                        .chunks_exact(2)
                        .map(|value| i32::from(u16::from_le_bytes([value[0], value[1]])))
                        .collect()
                };
                if values.iter().any(|value| !(0..=SEMVMX).contains(value)) {
                    return Err(Errno::ERANGE);
                }
                let first = if a.cmd == SETVAL { index } else { 0 };
                for (offset, value) in values.into_iter().enumerate() {
                    set.semaphores[first + offset] = Semaphore {
                        value,
                        pid: pid.as_u32(),
                    };
                    // A value set outright is no longer what any process adjusted.
                    self.ipc
                        .undo
                        .retain(|(_, id, at), _| *id != a.semid || *at != first + offset);
                }
                set.changed = now;
                self.woken.push(WaitKey::Ipc(a.semid));
            }
            IPC_SET => {
                if a.set.len() < SEMID_SIZE {
                    return Err(Errno::EFAULT);
                }
                if !set.perm.owned_by(&cred) {
                    return Err(Errno::EPERM);
                }
                set.perm.set(a.set, &cred.user_ns)?;
                set.changed = now;
            }
            IPC_RMID => {
                if !set.perm.owned_by(&cred) {
                    return Err(Errno::EPERM);
                }
                self.ipc.remove_set(a.semid);
                self.woken.push(WaitKey::Ipc(a.semid));
            }
            _ => return Err(Errno::EINVAL),
        }
        Ok(0)
    }

    /// Makes an unnamed file on the file system of `/dev/shm`, held once: the memory of a
    /// shared memory segment or of a `memfd_create`.
    pub(super) fn memory_file(&mut self, perm: u32, owner: &Cred) -> Result<InodeId, Errno> {
        let now = self.now();
        let mut hops = 0;
        let walker = self.walker();
        let parent = walker.walk(self.vfs.root(), b"/dev/shm", &mut hops)?;
        let dir = walker
            .lookup(&parent, Follow::Yes, &mut hops)?
            .inode()
            .ok_or(Errno::ENOSPC)?;
        self.vfs.tmpfile(dir, perm, owner, false, now)
    }

    pub(super) fn shmget(&mut self, a: ShmgetArgs) -> SysResult {
        let ns = self.ipc_ns();
        let cred = self.cred();
        let size = u64::try_from(a.size).map_err(|_| Errno::EINVAL)?;
        let found = self
            .ipc
            .segments
            .iter()
            .find(|(_, segment)| {
                segment.perm.key == a.key && segment.perm.ns == ns && !segment.removed
            })
            .map(|(id, segment)| (*id, segment.perm.clone()));
        if let Some(id) = find(found, a.key, a.shmflg, &cred)? {
            if size > self.ipc.segments[&id].size {
                return Err(Errno::EINVAL);
            }
            return Ok(i64::from(id));
        }
        if size == 0 || size > MOST_SEGMENT || size > self.setting(Setting::ShmMax) {
            return Err(Errno::EINVAL);
        }
        // There are no huge pages: a kernel built without them says so.
        if a.shmflg & SHM_HUGETLB != 0 {
            return Err(Errno::EINVAL);
        }
        let (mut segments, mut pages) = (0, size.div_ceil(4096));
        for segment in self
            .ipc
            .segments
            .values()
            .filter(|found| found.perm.ns == ns)
        {
            segments += 1;
            pages += segment.size.div_ceil(4096);
        }
        if segments >= self.size_of(Setting::ShmMni) || pages > self.setting(Setting::ShmAll) {
            return Err(Errno::ENOSPC);
        }
        let now = self.now();
        let file = self.memory_file(0o600, &Cred::ROOT)?;
        if let Err(errno) = self.vfs.truncate(file, size, now) {
            self.vfs.release(Vnode::Inode(file));
            return Err(errno);
        }
        let id = self.ipc.id();
        let pid = self.pid.as_u32();
        self.ipc.segments.insert(
            id,
            Segment {
                perm: Perm::new(&self.me().ns.ipc, a.key, &cred, a.shmflg),
                size,
                file,
                attached: BTreeMap::new(),
                removed: false,
                creator: pid,
                last: 0,
                attached_at: 0,
                detached_at: 0,
                changed: now.tv_sec,
            },
        );
        Ok(i64::from(id))
    }

    /// Counts an attachment and opens the segment's file for the runner to map.
    pub(super) fn shmat(&mut self, a: ShmatArgs) -> SysResult {
        let (cred, pid, now) = (self.cred(), self.pid, self.seconds());
        let read_only = a.shmflg & SHM_RDONLY != 0;
        let ns = self.ipc_ns();
        let segment = self
            .ipc
            .segments
            .get(&a.shmid)
            .filter(|found| found.perm.ns == ns)
            .ok_or(Errno::EINVAL)?;
        let want = if read_only { READ } else { READ | WRITE };
        if !segment.perm.permits(&cred, want) {
            return Err(Errno::EACCES);
        }
        let access = if read_only {
            open::O_RDONLY
        } else {
            open::O_RDWR
        };
        let file = FileKind::Regular(segment.file);
        let fd = self.install(file, OpenFlags::from_bits(access), Cloexec::Close)?;
        let segment = self
            .ipc
            .segments
            .get_mut(&a.shmid)
            .expect("the segment was just found");
        *segment.attached.entry(pid).or_default() += 1;
        segment.attached_at = now;
        segment.last = pid.as_u32();
        Ok(fd)
    }

    pub(super) fn shmdt(&mut self, id: i32) -> SysResult {
        let (pid, now) = (self.pid, self.seconds());
        let ns = self.ipc_ns();
        let segment = self
            .ipc
            .segments
            .get_mut(&id)
            .filter(|found| found.perm.ns == ns)
            .ok_or(Errno::EINVAL)?;
        let count = segment.attached.get_mut(&pid).ok_or(Errno::EINVAL)?;
        *count -= 1;
        if *count == 0 {
            segment.attached.remove(&pid);
        }
        segment.detached_at = now;
        segment.last = pid.as_u32();
        for file in self.ipc.reap() {
            self.vfs.release(Vnode::Inode(file));
        }
        Ok(0)
    }

    pub(super) fn shmctl(&mut self, a: ShmctlArgs<'_>) -> SysResult {
        let (cred, now) = (self.cred(), self.seconds());
        let ns = self.ipc_ns();
        if matches!(a.cmd, IPC_INFO | SHM_INFO) {
            let mine = || {
                self.ipc
                    .segments
                    .iter()
                    .filter(|(_, segment)| segment.perm.ns == ns)
            };
            a.stat.fill(0);
            let fields: [u64; 5] = if a.cmd == SHM_INFO {
                // `struct shm_info`: the segments, and their pages, all of them resident.
                let pages = mine().map(|(_, segment)| segment.size.div_ceil(4096)).sum();
                [mine().count() as u64, pages, pages, 0, 0]
            } else {
                // `struct shminfo64`: shmmax, shmmin, shmmni, shmseg, shmall.
                let most = self.setting(Setting::ShmMni);
                let [max, all] = [Setting::ShmMax, Setting::ShmAll].map(|of| self.setting(of));
                [max, 1, most, most, all]
            };
            for (field, value) in a.stat.chunks_exact_mut(8).zip(fields) {
                field.copy_from_slice(&value.to_le_bytes());
            }
            return Ok(i64::from(mine().map(|(id, _)| *id).max().unwrap_or(0)));
        }
        let viewer = std::rc::Rc::clone(&self.proc().pid_ns);
        let segment = self
            .ipc
            .segments
            .get_mut(&a.shmid)
            .filter(|found| found.perm.ns == ns)
            .ok_or(Errno::EINVAL)?;
        match a.cmd {
            IPC_STAT | SHM_STAT | SHM_STAT_ANY => {
                if a.cmd != SHM_STAT_ANY && !segment.perm.permits(&cred, READ) {
                    return Err(Errno::EACCES);
                }
                a.stat.fill(0);
                segment.perm.encode(a.stat, &cred.user_ns);
                let attached: u32 = segment.attached.values().sum();
                put(
                    a.stat,
                    PERM_SIZE,
                    i64::try_from(segment.size).expect("sizes fit in i64"),
                );
                put(a.stat, PERM_SIZE + 8, segment.attached_at);
                put(a.stat, PERM_SIZE + 16, segment.detached_at);
                put(a.stat, PERM_SIZE + 24, segment.changed);
                let (creator, last) = (viewer.number(segment.creator), viewer.number(segment.last));
                let pids = i64::from(creator) | i64::from(last) << 32;
                put(a.stat, PERM_SIZE + 32, pids);
                put(a.stat, PERM_SIZE + 40, i64::from(attached));
                if a.cmd != IPC_STAT {
                    return Ok(i64::from(a.shmid));
                }
            }
            IPC_SET => {
                if a.set.len() < SHMID_SIZE {
                    return Err(Errno::EFAULT);
                }
                if !segment.perm.owned_by(&cred) {
                    return Err(Errno::EPERM);
                }
                segment.perm.set(a.set, &cred.user_ns)?;
                segment.changed = now;
            }
            IPC_RMID => {
                if !segment.perm.owned_by(&cred) {
                    return Err(Errno::EPERM);
                }
                // Its key names nothing from now on; those attached keep it until they let go.
                segment.removed = true;
                for file in self.ipc.reap() {
                    self.vfs.release(Vnode::Inode(file));
                }
            }
            // Memory is never paged out; the mark is there to be read.
            SHM_LOCK | SHM_UNLOCK => {
                if !segment.perm.owned_by(&cred) {
                    return Err(Errno::EPERM);
                }
                segment.perm.mode &= !SHM_LOCKED;
                if a.cmd == SHM_LOCK {
                    segment.perm.mode |= SHM_LOCKED;
                }
            }
            _ => return Err(Errno::EINVAL),
        }
        Ok(0)
    }
}

impl Cx<'_> {
    /// A file of `/proc/sysvipc`: the objects of the caller's IPC namespace, a line each, with
    /// the columns of Linux.
    pub(super) fn sysvipc(&self, of: SysvIpc) -> Vec<u8> {
        let ns = self.ipc_ns();
        let viewer = &self.proc().pid_ns;
        let mut out = match of {
            SysvIpc::Msg => "       key      msqid perms      cbytes       qnum lspid lrpid   uid   gid  cuid  cgid      stime      rtime      ctime\n",
            SysvIpc::Sem => "       key      semid perms      nsems   uid   gid  cuid  cgid      otime      ctime\n",
            SysvIpc::Shm => "       key      shmid perms                  size  cpid  lpid nattch   uid   gid  cuid  cgid      atime      dtime      ctime                   rss                  swap\n",
        }
        .to_string();
        let head = |id: i32, perm: &Perm| format!("{:>10} {id:>10}  {:>4o}", perm.key, perm.mode);
        let users = &self.cred().user_ns;
        let owners = |perm: &Perm| {
            format!(
                "{:>5} {:>5} {:>5} {:>5}",
                users.uid(perm.uid),
                users.gid(perm.gid),
                users.uid(perm.cuid),
                users.gid(perm.cgid)
            )
        };
        match of {
            SysvIpc::Msg => {
                for (id, queue) in self.ipc.queues.iter().filter(|(_, it)| it.perm.ns == ns) {
                    out += &format!(
                        "{}  {:>10} {:>10} {:>5} {:>5} {} {:>10} {:>10} {:>10}\n",
                        head(*id, &queue.perm),
                        queue.bytes,
                        queue.messages.len(),
                        viewer.number(queue.sender),
                        viewer.number(queue.receiver),
                        owners(&queue.perm),
                        queue.sent,
                        queue.received,
                        queue.changed
                    );
                }
            }
            SysvIpc::Sem => {
                for (id, set) in self.ipc.sets.iter().filter(|(_, it)| it.perm.ns == ns) {
                    out += &format!(
                        "{} {:>10} {} {:>10} {:>10}\n",
                        head(*id, &set.perm),
                        set.semaphores.len(),
                        owners(&set.perm),
                        set.operated,
                        set.changed
                    );
                }
            }
            SysvIpc::Shm => {
                for (id, segment) in self.ipc.segments.iter().filter(|(_, it)| it.perm.ns == ns) {
                    // Every page of a segment is in memory from the start.
                    let resident = segment.size.next_multiple_of(4096);
                    out += &format!(
                        "{} {:>21} {:>5} {:>5}  {:>5} {} {:>10} {:>10} {:>10} {resident:>21} {:>21}\n",
                        head(*id, &segment.perm),
                        segment.size,
                        viewer.number(segment.creator),
                        viewer.number(segment.last),
                        segment.attached.values().sum::<u32>(),
                        owners(&segment.perm),
                        segment.attached_at,
                        segment.detached_at,
                        segment.changed,
                        0
                    );
                }
            }
        }
        out.into_bytes()
    }
}
