//! One connection to a server: what waits to be read by it, what it has yet to answer, and what
//! the kernel knows of its files.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::rc::{Rc, Weak};

use system_storage::{FileKind, Ino};

use super::call::Hub;
use super::proto::{self, Body, Entry, Shown, init, notify, op};
use crate::abi::{Errno, epoll as bits, open};
use crate::task::ns::PidNs;
use crate::task::userns::UserNsRef;
use crate::vfs::Climb;
use crate::wait::{Queues, WaitKey};

/// The pages of one request: as many as go in a frame with the headers.
const MOST_PAGES: usize = 64;
/// The pages of one request for a server that did not say (`FUSE_DEFAULT_MAX_PAGES_PER_REQ`).
const USUAL_PAGES: usize = 32;
/// What is asked for ahead of a program that reads on.
pub(super) const AHEAD: usize = 128 * 1024;
/// How many files nothing uses are remembered.
const MOST_NODES: usize = 10_000;
/// How many names of a directory are remembered not to be there.
const MOST_ABSENT: usize = 1024;
/// How many requests nobody waits for may be unanswered before no file is opened: each file
/// that is closed leaves one until the server answered it.
const MOST_UNANSWERED: usize = 1 << 16;
/// Forgets that go before a request that waits too.
const FORGETS: u32 = 8;

/// What a mount asks for with its options.
#[derive(Debug, Clone)]
pub(crate) struct Options {
    /// The mode of the root until the server was asked.
    pub(crate) rootmode: u32,
    /// Who mounted it, as the kernel numbers them: without `allow_other` nobody else sees it.
    pub(crate) uid: u32,
    pub(crate) gid: u32,
    /// The mode of a file says who may use it, and not the server.
    pub(crate) default_permissions: bool,
    pub(crate) allow_other: bool,
    /// The most bytes of one read.
    pub(crate) max_read: Option<u32>,
    pub(crate) blksize: u32,
    /// It is on a block device.
    pub(crate) blk: bool,
    /// What follows `fuse.` in the name of its type.
    pub(crate) subtype: Vec<u8>,
}

/// How far a connection is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum State {
    /// The device is open and nothing is mounted with it.
    Fresh,
    /// The server was sent `FUSE_INIT`, the request of this number.
    Starting(u64),
    Running,
    /// Its answer to that was no good.
    Refused,
    /// The server is gone, or it was given up.
    Aborted,
    /// The filesystem is mounted no more.
    Ended,
}

/// What is left to do with an answer nobody waits for any more.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum After {
    Nothing,
    /// It names a file: the server is told to forget it.
    Forget,
    /// It opened a file, which is closed: whether a directory, and the flags.
    Close(bool, u32),
    /// It did both.
    ForgetAndClose(u32),
    /// It lists files with what names them.
    ForgetAll,
    /// It is the answer to `FUSE_INIT`.
    Start,
}

/// How many bytes an answer has after its header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Size {
    Exactly(usize),
    UpTo(usize),
}

#[derive(Debug)]
enum Phase {
    /// The server did not read it yet.
    Waiting,
    Sent,
    Answered(Result<Rc<[u8]>, Errno>),
}

#[derive(Debug)]
struct Request {
    op: u32,
    node: u64,
    /// The whole message, until it is sent.
    message: Vec<u8>,
    size: Size,
    after: After,
    phase: Phase,
    /// Whether a call waits for the answer.
    wanted: bool,
    interrupted: bool,
    /// The file it is about stays open until it is answered.
    _holds: Option<Rc<Handle>>,
}

/// A file the server opened.
#[derive(Debug)]
pub(crate) struct Handle {
    pub(super) hub: Rc<Hub>,
    pub(super) conn: u64,
    pub(super) node: u64,
    pub(super) fh: u64,
    /// `O_*`, and the server's `FOPEN_*`.
    pub(super) flags: u32,
    pub(super) opened: u32,
    pub(super) dir: bool,
    /// The server opens nothing, and so closes nothing.
    pub(super) bare: bool,
}

impl Handle {
    pub(crate) fn has(&self, flag: u32) -> bool {
        self.opened & flag != 0
    }

    fn accesses(&self, one: u32) -> bool {
        let access = self.flags & open::O_ACCMODE;
        access == one || access == open::O_RDWR
    }

    /// Whether the position in the file may be set.
    pub(crate) fn seekable(&self) -> bool {
        !self.has(proto::fopen::NONSEEKABLE | proto::fopen::STREAM)
    }

    pub(super) fn reads(&self) -> bool {
        self.accesses(open::O_RDONLY)
    }

    pub(super) fn writes(&self) -> bool {
        self.accesses(open::O_WRONLY)
    }
}

impl Drop for Handle {
    /// The server is told once the connection is not in use: this may be while it is.
    fn drop(&mut self) {
        if !self.bare {
            let closed = Closed {
                conn: self.conn,
                node: self.node,
                fh: self.fh,
                flags: self.flags,
                dir: self.dir,
            };
            self.hub.closed.borrow_mut().push(closed);
        }
    }
}

/// What a server is told when a file is closed.
#[derive(Debug, Clone, Copy)]
pub(super) struct Closed {
    pub(super) conn: u64,
    pub(super) node: u64,
    pub(super) fh: u64,
    pub(super) flags: u32,
    pub(super) dir: bool,
}

/// A name in a directory, or that there is none.
#[derive(Debug, Clone, Copy)]
pub(super) struct Dentry {
    pub(super) node: Option<Ino>,
    /// Until when that is known without asking.
    pub(super) until: i128,
}

/// A file the server named.
#[derive(Debug)]
pub(super) struct Node {
    pub(super) shown: Shown,
    /// Until when that is known without asking.
    pub(super) until: i128,
    /// Counts the changes: an answer from before one is not what the file is now.
    pub(super) version: u64,
    pub(super) generation: u64,
    /// How often the server named it.
    lookups: u64,
    /// How often the kernel holds it, and how many calls that run do.
    held: u64,
    pins: u32,
    /// The directories that have it, and its names there.
    pub(super) names: Vec<(Ino, Vec<u8>)>,
    pub(super) entries: BTreeMap<Vec<u8>, Dentry>,
    /// What was read last, and where it is in the file.
    pub(super) window: Option<(u64, Rc<[u8]>)>,
    pub(super) handles: Vec<Weak<Handle>>,
    /// The directory was removed.
    removed: bool,
}

impl Node {
    fn new(shown: Shown, generation: u64) -> Self {
        Self {
            shown,
            until: 0,
            version: 0,
            generation,
            lookups: 0,
            held: 0,
            pins: 0,
            names: Vec::new(),
            entries: BTreeMap::new(),
            window: None,
            handles: Vec::new(),
            removed: false,
        }
    }

    /// What is known of it is to be asked again.
    pub(super) fn expire(&mut self) {
        self.until = 0;
        self.version += 1;
    }

    fn in_use(&self) -> bool {
        self.held > 0 || self.pins > 0 || self.entries.values().any(|entry| entry.node.is_some())
    }
}

/// What the device gives who reads it.
#[derive(Debug)]
pub(crate) enum Next {
    Message(Vec<u8>),
    /// Nothing yet.
    Empty,
}

#[derive(Debug)]
pub(crate) struct Conn {
    pub(super) id: u64,
    hub: Rc<Hub>,
    /// Who waits to read the device.
    pub(crate) queues: Queues,
    pub(super) state: State,
    /// How many open files of the device there are.
    pub(crate) devices: u32,
    pub(super) options: Options,
    /// Whose numbers users and processes have in what is sent: those of who mounted it.
    pub(super) users: UserNsRef,
    pub(super) pids: Rc<PidNs>,
    pub(super) minor: u32,
    /// What both sides agreed on (`FUSE_INIT`).
    pub(super) flags: u32,
    pub(super) max_write: usize,
    /// The operations the server does not have.
    pub(super) lacks: BTreeSet<u32>,
    requests: BTreeMap<u64, Request>,
    /// How many of the requests nobody waits for.
    unwanted: usize,
    waiting: VecDeque<u64>,
    interrupts: VecDeque<u64>,
    forgets: VecDeque<(u64, u64)>,
    forget_batch: u32,
    pub(super) nodes: BTreeMap<Ino, Node>,
    /// A file may have lost the last that had it.
    loose: bool,
    /// How many files there may be before those nothing uses are forgotten.
    crowd: usize,
}

impl Conn {
    pub(super) fn new(hub: Rc<Hub>, queues: Queues, users: UserNsRef, pids: Rc<PidNs>) -> Self {
        Self {
            id: queues.id.0,
            hub,
            queues,
            state: State::Fresh,
            devices: 1,
            options: Options {
                rootmode: 0,
                uid: 0,
                gid: 0,
                default_permissions: false,
                allow_other: false,
                max_read: None,
                blksize: 4096,
                blk: false,
                subtype: Vec::new(),
            },
            users,
            pids,
            minor: proto::MINOR,
            flags: 0,
            max_write: proto::PAGE,
            lacks: BTreeSet::new(),
            requests: BTreeMap::new(),
            unwanted: 0,
            waiting: VecDeque::new(),
            interrupts: VecDeque::new(),
            forgets: VecDeque::new(),
            forget_batch: FORGETS,
            nodes: BTreeMap::new(),
            loose: false,
            crowd: MOST_NODES,
        }
    }

    /// The number the kernel knows the connection by.
    pub(crate) fn number(&self) -> u64 {
        self.id
    }

    pub(crate) fn is_fresh(&self) -> bool {
        self.state == State::Fresh
    }

    pub(super) fn max_read(&self) -> usize {
        let asked = self
            .options
            .max_read
            .map_or(usize::MAX, |most| most as usize);
        asked.clamp(proto::PAGE, MOST_PAGES.min(USUAL_PAGES) * proto::PAGE)
    }

    /// Mounts a filesystem with it: the server is asked what it speaks.
    pub(super) fn start(&mut self, options: Options) {
        let kind = proto::kind_of(options.rootmode).expect("the options were checked");
        let time = system_storage::Timespec::default();
        let shown = Shown {
            attr: system_storage::Attr {
                kind,
                perm: options.rootmode & 0o7777,
                uid: options.uid,
                gid: options.gid,
                nlink: 1,
                size: 0,
                rdev: 0,
                atime: time,
                mtime: time,
                ctime: time,
                btime: time,
            },
            ino: proto::ROOT,
            blocks: 0,
            blksize: 4096,
        };
        self.nodes.insert(Ino::ROOT, Node::new(shown, 0));
        self.options = options;
        let body = Body::new()
            .int(proto::MAJOR)
            .int(proto::MINOR)
            .int(u32::try_from(AHEAD).expect("small"))
            .int(init::OFFERED);
        let size = Size::UpTo(64);
        // Nobody asks for it, so it is from nobody.
        let unique = self.send(
            op::INIT,
            0,
            &body.0,
            (0, 0, 0),
            size,
            After::Start,
            None,
            false,
        );
        self.state = State::Starting(unique);
    }

    fn wake(&mut self) {
        let mut woken = self.hub.wakes.borrow_mut();
        self.queues.wake_readers(&mut woken);
    }

    /// Puts a request where the server reads it, and returns its number.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn send(
        &mut self,
        op: u32,
        node: u64,
        body: &[u8],
        (uid, gid, pid): (u32, u32, u32),
        size: Size,
        after: After,
        holds: Option<Rc<Handle>>,
        wanted: bool,
    ) -> u64 {
        let unique = self.hub.number();
        let length = proto::IN_HEADER + body.len();
        let message = Body::new()
            .int(u32::try_from(length).expect("requests fit in a frame"))
            .int(op)
            .long(unique)
            .long(node)
            .int(uid)
            .int(gid)
            .int(pid)
            .int(0)
            .bytes(body);
        let request = Request {
            op,
            node,
            message: message.0,
            size,
            after,
            phase: Phase::Waiting,
            wanted,
            interrupted: false,
            _holds: holds,
        };
        self.unwanted += usize::from(!wanted);
        self.requests.insert(unique, request);
        self.waiting.push_back(unique);
        self.wake();
        unique
    }

    fn drop_request(&mut self, unique: u64) -> Option<Request> {
        let request = self.requests.remove(&unique)?;
        self.unwanted -= usize::from(!request.wanted);
        Some(request)
    }

    /// Whether another file may be opened, which leaves a request when it is closed.
    ///
    /// # Errors
    /// `ENOMEM` when the server answers nothing and has too many left.
    pub(super) fn may_open(&self) -> Result<(), Errno> {
        if self.unwanted < MOST_UNANSWERED {
            Ok(())
        } else {
            Err(Errno::ENOMEM)
        }
    }

    /// The server is to forget that it named `node` `count` times.
    pub(super) fn forget(&mut self, node: u64, count: u64) {
        if count == 0 || matches!(self.state, State::Aborted | State::Ended) {
            return;
        }
        self.forgets.push_back((node, count));
        self.wake();
    }

    /// Takes the answer to the request `unique`, if it is there.
    pub(super) fn take(&mut self, unique: u64) -> Option<Result<Rc<[u8]>, Errno>> {
        let request = self.requests.get(&unique)?;
        if !matches!(request.phase, Phase::Answered(_)) {
            return None;
        }
        match self.drop_request(unique)?.phase {
            Phase::Answered(answer) => Some(answer),
            _ => None,
        }
    }

    /// The call that waits for `unique` got a signal: the server is told, once it has read the
    /// request, and may answer `EINTR`, or as if nothing had been.
    pub(super) fn interrupt(&mut self, unique: u64) {
        let Some(request) = self.requests.get_mut(&unique) else {
            return;
        };
        if std::mem::replace(&mut request.interrupted, true)
            || self.lacks.contains(&op::INTERRUPT)
            || !matches!(request.phase, Phase::Sent)
        {
            return;
        }
        self.interrupts.push_back(unique);
        self.wake();
    }

    /// Nobody waits for `unique` any more: its caller was killed, or does not need it. What the
    /// server does by it is undone as far as it can be.
    pub(super) fn abandon(&mut self, unique: u64) {
        let Some(request) = self.requests.get_mut(&unique) else {
            return;
        };
        self.unwanted += usize::from(std::mem::replace(&mut request.wanted, false));
        match request.phase {
            Phase::Waiting => {
                self.drop_request(unique);
                self.waiting.retain(|other| *other != unique);
            }
            Phase::Sent => self.interrupt(unique),
            Phase::Answered(_) => {
                if let Some(request) = self.drop_request(unique)
                    && let Phase::Answered(Ok(answer)) = &request.phase
                {
                    self.clean_up(request.op, request.node, request.after, answer);
                }
            }
        }
    }

    /// Does what an answer nobody takes asks for.
    fn clean_up(&mut self, op: u32, node: u64, after: After, answer: &[u8]) {
        if op::changes(op) {
            self.distrust();
        }
        let close = |conn: &mut Self, node, at, dir, flags| {
            let fh = proto::long(answer, at);
            conn.close(Closed {
                conn: conn.id,
                node,
                fh,
                flags,
                dir,
            });
        };
        match after {
            After::Nothing | After::Start => {}
            After::Forget => self.forget_named(proto::long(answer, 0)),
            After::Close(dir, flags) => close(self, node, 0, dir, flags),
            After::ForgetAndClose(flags) => {
                let made = proto::long(answer, 0);
                close(self, made, proto::ENTRY, false, flags);
                self.forget_named(made);
            }
            After::ForgetAll => {
                for listed in super::list::entries(answer, true).unwrap_or_default() {
                    if let Some(entry) = listed.entry.filter(|_| !listed.is_dot()) {
                        self.forget_named(proto::long(entry, 0));
                    }
                }
            }
        }
    }

    fn forget_named(&mut self, node: u64) {
        if node > proto::ROOT {
            self.forget(node, 1);
        }
    }

    /// What is known may not be so any more.
    fn distrust(&mut self) {
        for node in self.nodes.values_mut() {
            node.expire();
            node.window = None;
            for entry in node.entries.values_mut() {
                entry.until = 0;
            }
        }
    }

    /// Tells the server that a file is closed.
    pub(super) fn close(&mut self, closed: Closed) {
        if !matches!(self.state, State::Starting(_) | State::Running) {
            return;
        }
        let op = if closed.dir {
            op::RELEASEDIR
        } else {
            op::RELEASE
        };
        let body = Body::new().long(closed.fh).int(closed.flags).int(0).long(0);
        let nobody = (0, 0, 0);
        let size = Size::Exactly(0);
        self.send(
            op,
            closed.node,
            &body.0,
            nobody,
            size,
            After::Nothing,
            None,
            false,
        );
    }

    /// The next message for a reader with `room` bytes.
    ///
    /// # Errors
    /// `EPERM` before a mount, `EINVAL` for too little room, `ENODEV` after the end.
    pub(crate) fn next(&mut self, room: usize) -> Result<Next, Errno> {
        match self.state {
            State::Fresh => return Err(Errno::EPERM),
            State::Aborted if self.flags & init::ABORT_ERROR != 0 => {
                return Err(Errno::ECONNABORTED);
            }
            State::Aborted => return Err(Errno::ENODEV),
            _ => {}
        }
        let least = proto::IN_HEADER + proto::WRITE_IN + self.max_write;
        if room < least.max(proto::MIN_READ_BUFFER) {
            return Err(Errno::EINVAL);
        }
        while let Some(unique) = self.interrupts.pop_front() {
            if matches!(self.requests.get(&unique), Some(request) if matches!(request.phase, Phase::Sent))
            {
                let body = Body::new().long(unique);
                return Ok(Next::Message(self.unasked(
                    op::INTERRUPT,
                    unique | 1,
                    0,
                    &body.0,
                )));
            }
        }
        loop {
            if !self.forgets.is_empty() && (self.waiting.is_empty() || self.forget_batch > 0) {
                self.forget_batch = self.forget_batch.saturating_sub(1);
                return Ok(Next::Message(self.next_forget(room)));
            }
            self.forget_batch = FORGETS;
            let Some(unique) = self.waiting.pop_front() else {
                // What was left to say is said.
                return if self.state == State::Ended {
                    Err(Errno::ENODEV)
                } else {
                    Ok(Next::Empty)
                };
            };
            let Some(request) = self.requests.get_mut(&unique) else {
                continue;
            };
            let message = std::mem::take(&mut request.message);
            if message.len() > room {
                let errno = if request.op == op::SETXATTR {
                    Errno::E2BIG
                } else {
                    Errno::EIO
                };
                self.finish(unique, Err(errno));
                continue;
            }
            request.phase = Phase::Sent;
            if request.interrupted && !self.lacks.contains(&op::INTERRUPT) {
                self.interrupts.push_back(unique);
            }
            return Ok(Next::Message(message));
        }
    }

    /// A message no answer is waited for.
    fn unasked(&self, op: u32, unique: u64, node: u64, body: &[u8]) -> Vec<u8> {
        let length = proto::IN_HEADER + body.len();
        let header = Body::new()
            .int(u32::try_from(length).expect("small"))
            .int(op)
            .long(unique)
            .long(node)
            .long(0)
            .long(0);
        header.bytes(body).0
    }

    fn next_forget(&mut self, room: usize) -> Vec<u8> {
        const ONE: usize = 16;
        let number = self.hub.number();
        if self.minor < proto::BATCH_MINOR || self.forgets.len() == 1 {
            let (node, count) = self.forgets.pop_front().expect("there is one");
            let body = Body::new().long(count);
            return self.unasked(op::FORGET, number, node, &body.0);
        }
        let most = (room - proto::IN_HEADER - 8) / ONE;
        let count = self.forgets.len().min(most);
        let mut body = Body::new().int(u32::try_from(count).expect("few")).int(0);
        for (node, count) in self.forgets.drain(..count) {
            body = body.long(node).long(count);
        }
        self.unasked(op::BATCH_FORGET, number, 0, &body.0)
    }

    /// Takes a message of the server: an answer, or a notice.
    ///
    /// # Errors
    /// `EINVAL` for one that is not as long as it says or as its answer is, `ENOENT` for an
    /// answer to nothing, `EPERM` before a mount, and `ENODEV` after the end.
    pub(crate) fn answer(&mut self, message: &[u8]) -> Result<(), Errno> {
        /// The most an error is (`ERESTARTSYS`), which no server says.
        const ERRORS: i32 = -512;
        match self.state {
            State::Fresh => return Err(Errno::EPERM),
            State::Aborted => return Err(Errno::ENOENT),
            _ => {}
        }
        if message.len() < proto::OUT_HEADER || proto::int(message, 0) as usize != message.len() {
            return Err(Errno::EINVAL);
        }
        let (header, body) = message.split_at(proto::OUT_HEADER);
        let error = proto::int(header, 4).cast_signed();
        let unique = proto::long(header, 8);
        if unique == 0 {
            return self.notice(error, body);
        }
        if error > 0 || error <= ERRORS {
            return Err(Errno::EINVAL);
        }
        let asked = unique & !1;
        let request = self.requests.get(&asked).ok_or(Errno::ENOENT)?;
        if !matches!(request.phase, Phase::Sent) {
            return Err(Errno::ENOENT);
        }
        if unique & 1 != 0 {
            if !body.is_empty() {
                return Err(Errno::EINVAL);
            }
            match Errno::from_raw(-error) {
                Some(Errno::ENOSYS) => {
                    self.lacks.insert(op::INTERRUPT);
                }
                // It did not see the request yet, and is told once more however often it says so.
                Some(Errno::EAGAIN) if !self.interrupts.contains(&asked) => {
                    self.interrupts.push_back(asked);
                    self.wake();
                }
                _ => {}
            }
            return Ok(());
        }
        if error != 0 {
            if !body.is_empty() {
                return Err(Errno::EINVAL);
            }
            let errno = Errno::from_raw(-error).unwrap_or(Errno::EIO);
            self.finish(asked, Err(errno));
            return Ok(());
        }
        let right = match request.size {
            Size::Exactly(size) => body.len() == size,
            Size::UpTo(most) => body.len() <= most,
        };
        if !right {
            self.finish(asked, Err(Errno::EIO));
            return Err(Errno::EINVAL);
        }
        self.finish(asked, Ok(body.into()));
        Ok(())
    }

    /// The request `unique` is answered.
    fn finish(&mut self, unique: u64, answer: Result<Rc<[u8]>, Errno>) {
        let Some(request) = self.requests.get_mut(&unique) else {
            return;
        };
        if request.after == After::Start {
            self.drop_request(unique);
            self.agree(answer);
            self.hub.wakes.borrow_mut().push(WaitKey::Fuse(unique));
            return;
        }
        if request.wanted {
            request.phase = Phase::Answered(answer);
            self.hub.wakes.borrow_mut().push(WaitKey::Fuse(unique));
            return;
        }
        let Some(request) = self.drop_request(unique) else {
            return;
        };
        match answer {
            Ok(answer) => self.clean_up(request.op, request.node, request.after, &answer),
            Err(Errno::ENOSYS) => {
                self.lacks.insert(request.op);
            }
            Err(_) => {}
        }
    }

    /// Reads what the server says it speaks.
    fn agree(&mut self, answer: Result<Rc<[u8]>, Errno>) {
        /// The size of the struct up to `max_write`, and up to `max_pages`.
        const SHORT: usize = 24;
        const LONG: usize = 32;
        self.state = State::Refused;
        let Ok(answer) = answer else { return };
        if answer.len() < SHORT || proto::int(&answer, 0) != proto::MAJOR {
            return;
        }
        let minor = proto::int(&answer, 4);
        if minor < proto::OLDEST_MINOR {
            return;
        }
        self.minor = minor.min(proto::MINOR);
        self.flags = proto::int(&answer, 12) & init::OFFERED;
        let pages = if self.flags & init::MAX_PAGES != 0 && answer.len() >= LONG {
            usize::from(proto::half(&answer, 28)).clamp(1, MOST_PAGES)
        } else {
            USUAL_PAGES
        };
        let most = if self.flags & init::BIG_WRITES != 0 {
            pages * proto::PAGE
        } else {
            proto::PAGE
        };
        let asked = proto::int(&answer, 20) as usize;
        self.max_write = asked.clamp(proto::PAGE, most.max(proto::PAGE));
        self.state = State::Running;
    }

    /// What a server says unasked: that what the kernel knows is not so any more.
    fn notice(&mut self, code: i32, body: &[u8]) -> Result<(), Errno> {
        /// `NAME_MAX`.
        const NAME: usize = 255;
        let named = |at: usize, length: usize| {
            let name = body.get(at..).ok_or(Errno::EINVAL)?;
            if length > NAME {
                return Err(Errno::ENAMETOOLONG);
            }
            if name.len() != length + 1 {
                return Err(Errno::EINVAL);
            }
            Ok(name[..length].to_vec())
        };
        match code {
            notify::INVAL_INODE => {
                if body.len() != 24 {
                    return Err(Errno::EINVAL);
                }
                let node = self.nodes.get_mut(&Ino(proto::long(body, 0)));
                let node = node.ok_or(Errno::ENOENT)?;
                node.expire();
                // A negative offset is of the attributes alone.
                if proto::long(body, 8).cast_signed() >= 0 {
                    node.window = None;
                }
            }
            notify::INVAL_ENTRY => {
                if body.len() < 16 {
                    return Err(Errno::EINVAL);
                }
                let name = named(16, proto::int(body, 8) as usize)?;
                let dir = self.nodes.get_mut(&Ino(proto::long(body, 0)));
                let dir = dir.ok_or(Errno::ENOENT)?;
                dir.expire();
                let entry = dir.entries.get_mut(&name).ok_or(Errno::ENOENT)?;
                entry.until = 0;
            }
            notify::DELETE => {
                if body.len() < 24 {
                    return Err(Errno::EINVAL);
                }
                let name = named(24, proto::int(body, 16) as usize)?;
                let (dir, child) = (Ino(proto::long(body, 0)), Ino(proto::long(body, 8)));
                let parent = self.nodes.get_mut(&dir).ok_or(Errno::ENOENT)?;
                parent.expire();
                let found = parent.entries.get(&name).and_then(|entry| entry.node);
                if found != Some(child) {
                    return Err(Errno::ENOENT);
                }
                self.unname(dir, &name);
            }
            _ => return Err(Errno::EINVAL),
        }
        Ok(())
    }

    /// Readiness of the device as epoll bits.
    pub(crate) fn poll(&self) -> u32 {
        let writable = bits::EPOLLOUT | bits::EPOLLWRNORM;
        match self.state {
            State::Fresh | State::Aborted => bits::EPOLLERR,
            _ if self.waiting.is_empty()
                && self.forgets.is_empty()
                && self.interrupts.is_empty() =>
            {
                if self.state == State::Ended {
                    bits::EPOLLERR
                } else {
                    writable
                }
            }
            _ => writable | bits::EPOLLIN | bits::EPOLLRDNORM,
        }
    }

    /// Whether a call is in the midst of what it does with the files.
    pub(crate) fn is_awaited(&self) -> bool {
        self.requests.len() > self.unwanted
    }

    /// Ends every request, as when the server is gone: who waits is told so.
    pub(crate) fn abort(&mut self) {
        if matches!(self.state, State::Fresh | State::Aborted) {
            return;
        }
        let was = std::mem::replace(&mut self.state, State::Aborted);
        if let State::Starting(unique) = was {
            self.requests.remove(&unique);
            self.hub.wakes.borrow_mut().push(WaitKey::Fuse(unique));
        }
        self.requests.retain(|_, request| request.wanted);
        self.unwanted = 0;
        for (unique, request) in &mut self.requests {
            if !matches!(request.phase, Phase::Answered(_)) {
                request.phase = Phase::Answered(Err(Errno::ECONNABORTED));
                self.hub.wakes.borrow_mut().push(WaitKey::Fuse(*unique));
            }
        }
        self.waiting.clear();
        self.interrupts.clear();
        self.forgets.clear();
        self.wake();
    }

    /// Nothing is mounted with it any more.
    pub(super) fn end(&mut self) {
        if matches!(self.state, State::Starting(_) | State::Running) {
            if self.options.blk && self.state == State::Running {
                let (nobody, size) = ((0, 0, 0), Size::Exactly(0));
                self.send(
                    op::DESTROY,
                    0,
                    &[],
                    nobody,
                    size,
                    After::Nothing,
                    None,
                    false,
                );
            }
            self.state = State::Ended;
        } else {
            self.abort();
        }
        self.nodes.clear();
        self.wake();
    }

    /// An open file of the device is closed; with the last the server is gone.
    pub(crate) fn device_closed(&mut self) {
        self.devices -= 1;
        if self.devices == 0 {
            self.abort();
        }
    }

    /// Notes the file an answer names as the entry `name` of `dir`.
    ///
    /// # Errors
    /// `EIO` when the server gives the number of a file to one of another type, and `ELOOP` for
    /// a directory that would be in itself.
    pub(super) fn name(
        &mut self,
        dir: Ino,
        name: &[u8],
        entry: &Entry,
        now: i128,
    ) -> Result<Ino, Errno> {
        let ino = Ino(entry.node);
        let (kind, is_dir) = (
            entry.shown.attr.kind,
            entry.shown.attr.kind == FileKind::Directory,
        );
        let known = self.nodes.get(&ino).map(|node| node.shown.attr.kind);
        let wrong = if known.is_some_and(|known| known != kind) {
            Some(Errno::EIO)
        } else if is_dir && self.is_above(ino, dir) {
            Some(Errno::ELOOP)
        } else if !self.nodes.contains_key(&dir) {
            Some(Errno::ESTALE)
        } else {
            None
        };
        if let Some(errno) = wrong {
            self.forget(entry.node, 1);
            return Err(errno);
        }
        let node = self
            .nodes
            .entry(ino)
            .or_insert_with(|| Node::new(entry.shown, entry.generation));
        node.lookups += 1;
        node.pins += 1;
        node.shown = entry.shown;
        node.until = now + entry.known_for;
        node.version += 1;
        // The server gave the number to another file.
        if node.generation != entry.generation {
            node.generation = entry.generation;
            node.window = None;
        }
        let moved = is_dir && !node.names.is_empty() && node.names[0] != (dir, name.to_vec());
        if moved {
            let (old, name) = self.nodes[&ino].names[0].clone();
            self.unname(old, &name);
        }
        let before = self.nodes[&dir]
            .entries
            .get(name)
            .and_then(|entry| entry.node);
        if before.is_some_and(|before| before != ino) {
            self.unname(dir, name);
        }
        let node = self.nodes.get_mut(&ino).expect("just made");
        node.pins -= 1;
        if !node
            .names
            .iter()
            .any(|(at, known)| *at == dir && known == name)
        {
            node.names.push((dir, name.to_vec()));
        }
        node.removed = false;
        let dentry = Dentry {
            node: Some(ino),
            until: now + entry.named_for,
        };
        let parent = self.nodes.get_mut(&dir).expect("checked above");
        parent.entries.insert(name.to_vec(), dentry);
        Ok(ino)
    }

    /// Notes that `dir` has no entry `name`, until `until`.
    pub(super) fn absent(&mut self, dir: Ino, name: &[u8], until: i128, now: i128) {
        self.unname(dir, name);
        let Some(dir) = self.nodes.get_mut(&dir).filter(|_| until > now) else {
            return;
        };
        if dir
            .entries
            .values()
            .filter(|entry| entry.node.is_none())
            .count()
            >= MOST_ABSENT
        {
            dir.entries.retain(|_, entry| entry.node.is_some());
        }
        dir.entries
            .insert(name.to_vec(), Dentry { node: None, until });
    }

    /// Takes the entry `name` from `dir`.
    pub(super) fn unname(&mut self, dir: Ino, name: &[u8]) -> Option<Ino> {
        let entry = self.nodes.get_mut(&dir)?.entries.remove(name)?;
        let node = self.nodes.get_mut(&entry.node?)?;
        node.names
            .retain(|(at, known)| (*at, &known[..]) != (dir, name));
        self.loose = true;
        entry.node
    }

    /// The file `ino` lost a name: what the server will say of it next is known already.
    pub(super) fn unlinked(&mut self, ino: Ino) {
        let Some(node) = self.nodes.get_mut(&ino) else {
            return;
        };
        node.expire();
        let attr = &mut node.shown.attr;
        if attr.kind == FileKind::Directory {
            attr.nlink = 0;
            node.removed = true;
        } else {
            attr.nlink = attr.nlink.saturating_sub(1);
        }
    }

    /// Whether `dir` is a directory that was removed.
    pub(super) fn is_removed(&self, dir: Ino) -> bool {
        self.nodes.get(&dir).is_none_or(|node| node.removed)
    }

    /// Whether the directory `above` is `dir`, or one `dir` is in.
    fn is_above(&self, above: Ino, mut dir: Ino) -> bool {
        let mut climb = Climb::from(dir);
        loop {
            if above == dir {
                return true;
            }
            let names = self.nodes.get(&dir).map(|node| &node.names);
            let Some((parent, _)) = names.and_then(|names| names.first()) else {
                return false;
            };
            if !climb.goes(*parent) {
                return true;
            }
            dir = *parent;
        }
    }

    pub(super) fn pin(&mut self, ino: Ino) {
        if let Some(node) = self.nodes.get_mut(&ino) {
            node.pins += 1;
        }
    }

    pub(super) fn unpin(&mut self, ino: Ino) {
        if let Some(node) = self.nodes.get_mut(&ino) {
            node.pins = node.pins.saturating_sub(1);
            self.loose |= node.pins == 0 && node.names.is_empty();
        }
    }

    pub(super) fn hold(&mut self, ino: Ino) -> Result<(), Errno> {
        self.nodes.get_mut(&ino).ok_or(Errno::ENOENT)?.held += 1;
        Ok(())
    }

    pub(super) fn let_go(&mut self, ino: Ino) {
        if let Some(node) = self.nodes.get_mut(&ino) {
            node.held = node.held.saturating_sub(1);
            self.loose |= node.held == 0 && node.names.is_empty();
        }
    }

    /// Forgets the files that nothing has, and when there are many those that nothing uses,
    /// but none that is `kept` for something else, unless it was deleted.
    pub(crate) fn tidy(&mut self, kept: impl Fn(Ino) -> bool) {
        let crowded = self.nodes.len() > self.crowd;
        if !std::mem::take(&mut self.loose) && !crowded {
            return;
        }
        loop {
            let gone: Vec<Ino> = self
                .nodes
                .iter()
                .filter(|(ino, node)| {
                    **ino != Ino::ROOT
                        && !node.in_use()
                        && (crowded || node.names.is_empty())
                        && (node.shown.attr.nlink == 0 || !kept(**ino))
                })
                .map(|(ino, _)| *ino)
                .collect();
            if gone.is_empty() {
                break;
            }
            for ino in gone {
                let node = self.nodes.remove(&ino).expect("it was there");
                for (dir, name) in &node.names {
                    if let Some(dir) = self.nodes.get_mut(dir) {
                        dir.entries.remove(name);
                    }
                }
                self.forget(ino.0, node.lookups);
                self.hub.evicted.borrow_mut().push((self.id, ino));
            }
        }
        self.crowd = MOST_NODES.max(self.nodes.len() * 2);
    }

    /// The options as the mount table shows them.
    pub(crate) fn shown(&self, viewer: &UserNsRef) -> String {
        use std::fmt::Write;
        let of = &self.options;
        let mut out = format!(
            ",user_id={},group_id={}",
            viewer.uid(of.uid),
            viewer.gid(of.gid)
        );
        if of.default_permissions {
            out.push_str(",default_permissions");
        }
        if of.allow_other {
            out.push_str(",allow_other");
        }
        if let Some(most) = of.max_read {
            write!(out, ",max_read={most}").expect("write to string");
        }
        if of.blk && of.blksize != 512 {
            write!(out, ",blksize={}", of.blksize).expect("write to string");
        }
        out
    }

    /// The name of its type.
    pub(crate) fn fstype(&self) -> String {
        let base = if self.options.blk { "fuseblk" } else { "fuse" };
        if self.options.subtype.is_empty() {
            return base.to_owned();
        }
        format!("{base}.{}", String::from_utf8_lossy(&self.options.subtype))
    }
}
