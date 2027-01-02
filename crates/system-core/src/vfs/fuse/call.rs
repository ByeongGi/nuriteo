//! How a call waits for a server.
//!
//! A call that has to wait is parked and runs again from its start, as everywhere in the kernel.
//! What it asked the servers on the way is in its [`Log`]: a request is sent the first time the
//! call comes to it and never again, and its answer is there each time after. What the call once
//! saw of a name stays so for it until it changes the name itself, however short the server lets
//! that be known; so it takes the same way each time, up to where it had to wait.
//!
//! The functions of the namespace have no way to say that they wait. They say that there is
//! nothing, and the [`Hub`] notes why: whoever dispatches the call looks there before it believes
//! the result. Between the two nothing may be changed, which [`Hub::settled`] is for.

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::rc::{Rc, Weak};

use system_storage::{Ino, Timespec as Stored};

use super::conn::{After, Closed, Conn, Handle, Size, State};
use crate::abi::Errno;
use crate::task::userns::IdKind;
use crate::wait::WaitKey;

/// Who calls.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Who {
    /// The user and group files are used as, as the kernel numbers them.
    pub(crate) uid: u32,
    pub(crate) gid: u32,
    /// The thread.
    pub(crate) pid: u32,
    pub(crate) umask: u32,
}

/// What became of an answer when the call first took it.
#[derive(Debug, Clone)]
pub(super) enum Kept {
    Nothing,
    Node(Ino),
    Handle(Rc<Handle>),
    Made(Ino, Rc<Handle>),
}

#[derive(Debug)]
struct Asked {
    conn: u64,
    op: u32,
    node: u64,
    body: (usize, u64),
    unique: u64,
    /// The changes of the file there were when it was asked.
    version: u64,
    answer: Option<Result<Rc<[u8]>, Errno>>,
    kept: Option<Result<Kept, Errno>>,
}

/// An answer, and its place in the log.
#[derive(Debug, Clone)]
pub(super) struct Answer {
    pub(super) bytes: Rc<[u8]>,
    pub(super) version: u64,
    at: usize,
}

type Name = (u64, Ino, Vec<u8>);

/// What one call asked, for as long as it runs.
#[derive(Debug)]
pub(crate) struct Log {
    hub: Rc<Hub>,
    /// When it began, as the host and as the files have it.
    began: Stored,
    asked: Vec<Asked>,
    names: BTreeMap<Name, Option<Ino>>,
    /// The files whose attributes it was told.
    fresh: BTreeSet<(u64, Ino)>,
    pins: Vec<(u64, Ino)>,
    /// The files that are open for the call alone.
    handles: Vec<Rc<Handle>>,
    /// It waits for a server to say what it speaks.
    starting: bool,
    /// Where in an open file it reads or writes, which another call may move meanwhile.
    start: Option<u64>,
}

impl Log {
    /// Whether the call waits for a server, which a signal does not end.
    pub(crate) fn is_waiting(&self) -> bool {
        self.starting || self.asked.iter().any(|asked| asked.answer.is_none())
    }
}

/// What is left of a log whose call is over.
#[derive(Debug)]
struct Over {
    unanswered: Vec<(u64, u64)>,
    pins: Vec<(u64, Ino)>,
}

impl Drop for Log {
    fn drop(&mut self) {
        let over = Over {
            unanswered: self
                .asked
                .iter()
                .filter(|asked| asked.answer.is_none())
                .map(|asked| (asked.conn, asked.unique))
                .collect(),
            pins: std::mem::take(&mut self.pins),
        };
        self.hub.over.borrow_mut().push(over);
    }
}

/// The call that runs.
#[derive(Debug)]
struct Call {
    log: Box<Log>,
    who: Who,
    /// The monotonic clock in nanoseconds.
    now: i128,
    /// The names it changed since it began to run this time.
    changed: BTreeMap<Name, Option<Ino>>,
    waits: Vec<WaitKey>,
    fault: Option<Errno>,
    /// The open file it is about.
    handle: Option<Rc<Handle>>,
    rename_flags: u32,
    /// The mode it gives a new file, before its umask.
    mode: Option<u32>,
}

/// What became of a call: `Ok(None)` if it has all it asked for, `Ok(Some)` with what it waits
/// for, or why it failed.
pub(crate) type Became = Result<Option<Vec<WaitKey>>, Errno>;

/// What all connections have in common.
#[derive(Debug, Default)]
pub(crate) struct Hub {
    conns: RefCell<BTreeMap<u64, Weak<RefCell<Conn>>>>,
    live: Cell<bool>,
    last: Cell<u64>,
    call: RefCell<Option<Call>>,
    pub(super) wakes: RefCell<Vec<WaitKey>>,
    pub(super) closed: RefCell<Vec<Closed>>,
    pub(super) evicted: RefCell<Vec<(u64, Ino)>>,
    over: RefCell<Vec<Over>>,
    /// Whether the answer that was taken last was taken before.
    again: Cell<bool>,
}

impl Hub {
    /// Whether nothing was opened that a server could answer by.
    pub(crate) fn idle(&self) -> bool {
        !self.live.get()
    }

    pub(super) fn add(&self, id: u64, conn: &Rc<RefCell<Conn>>) {
        self.conns.borrow_mut().insert(id, Rc::downgrade(conn));
        self.live.set(true);
    }

    fn conn(&self, id: u64) -> Option<Rc<RefCell<Conn>>> {
        self.conns.borrow().get(&id).and_then(Weak::upgrade)
    }

    /// The number of a request: even, as the odd ones are of the interrupts of them.
    pub(super) fn number(&self) -> u64 {
        self.last.set(self.last.get() + 2);
        self.last.get()
    }

    /// A call runs, for the first time or again.
    pub(crate) fn enter(self: &Rc<Self>, log: Option<Box<Log>>, who: Who, now: i128, wall: Stored) {
        let mut log = log.unwrap_or_else(|| {
            Box::new(Log {
                hub: Rc::clone(self),
                began: wall,
                asked: Vec::new(),
                names: BTreeMap::new(),
                fresh: BTreeSet::new(),
                pins: Vec::new(),
                handles: Vec::new(),
                starting: false,
                start: None,
            })
        });
        log.starting = false;
        *self.call.borrow_mut() = Some(Call {
            log,
            who,
            now,
            changed: BTreeMap::new(),
            waits: Vec::new(),
            fault: None,
            handle: None,
            rename_flags: 0,
            mode: None,
        });
    }

    /// The call returned. What it returned counts only with `Ok(None)`: it waits for what is in
    /// `Ok(Some)`, or failed.
    pub(crate) fn leave(&self) -> (Option<Box<Log>>, Became) {
        let Some(call) = self.call.borrow_mut().take() else {
            return (None, Ok(None));
        };
        let became = if !call.waits.is_empty() {
            Ok(Some(call.waits))
        } else {
            call.fault.map_or(Ok(None), Err)
        };
        (Some(call.log), became)
    }

    /// Whether what was asked so far was answered: what was found is so.
    ///
    /// # Errors
    /// Why not: `EAGAIN` while the call waits, or what the server answered.
    pub(crate) fn settled(&self) -> Result<(), Errno> {
        match &*self.call.borrow() {
            Some(call) if !call.waits.is_empty() => Err(Errno::EAGAIN),
            Some(Call {
                fault: Some(errno), ..
            }) => Err(*errno),
            _ => Ok(()),
        }
    }

    pub(crate) fn is_waiting(&self) -> bool {
        matches!(&*self.call.borrow(), Some(call) if !call.waits.is_empty())
    }

    /// The call fails with `errno`, whatever it makes of it.
    pub(crate) fn fail(&self, errno: Errno) {
        if let Some(call) = &mut *self.call.borrow_mut() {
            call.fault.get_or_insert(errno);
        }
    }

    /// The open file the call is about.
    pub(crate) fn about(&self, handle: Option<&Rc<Handle>>) {
        if let Some(call) = &mut *self.call.borrow_mut() {
            call.handle = handle.cloned();
        }
    }

    pub(super) fn handle(&self) -> Option<Rc<Handle>> {
        self.call.borrow().as_ref()?.handle.clone()
    }

    /// The mode the call gives a new file, before its umask.
    pub(crate) fn make_with(&self, mode: u32) {
        if let Some(call) = &mut *self.call.borrow_mut() {
            call.mode = Some(mode);
        }
    }

    pub(super) fn mode(&self) -> Option<u32> {
        self.call.borrow().as_ref()?.mode
    }

    /// The flags `renameat2` has, which the kernel heeds itself before it moves a name.
    pub(crate) fn rename_with(&self, flags: u32) {
        if let Some(call) = &mut *self.call.borrow_mut() {
            call.rename_flags = flags;
        }
    }

    pub(super) fn rename_flags(&self) -> u32 {
        (self.call.borrow().as_ref()).map_or(0, |call| call.rename_flags)
    }

    pub(super) fn who(&self) -> Option<Who> {
        self.call.borrow().as_ref().map(|call| call.who)
    }

    /// The monotonic clock in nanoseconds.
    pub(super) fn now(&self) -> i128 {
        self.call.borrow().as_ref().map_or(0, |call| call.now)
    }

    /// The time the call began: what it sends is to be the same each time it runs.
    pub(super) fn began(&self) -> Stored {
        (self.call.borrow().as_ref()).map_or_else(Stored::default, |call| call.log.began)
    }

    /// Asks the server of `conn`.
    ///
    /// # Errors
    /// `EAGAIN` while the answer is not there, what the server answered, `ENOSYS` for what it
    /// answered so before, `ENOTCONN` without one and `ECONNREFUSED` for one that does not speak
    /// what the kernel does.
    pub(super) fn ask(
        &self,
        conn: &mut Conn,
        (op, node): (u32, u64),
        body: &[u8],
        size: Size,
        after: After,
        holds: Option<&Rc<Handle>>,
    ) -> Result<Answer, Errno> {
        self.settled()?;
        self.ask_more(conn, (op, node), body, size, after, holds)
    }

    /// [`Hub::ask`] that does not mind that something else was asked and is waited for.
    pub(super) fn ask_more(
        &self,
        conn: &mut Conn,
        (op, node): (u32, u64),
        body: &[u8],
        size: Size,
        after: After,
        holds: Option<&Rc<Handle>>,
    ) -> Result<Answer, Errno> {
        let mut call = self.call.borrow_mut();
        let call = call.as_mut().ok_or(Errno::EIO)?;
        let mut hasher = DefaultHasher::new();
        body.hash(&mut hasher);
        let body_is = (body.len(), hasher.finish());
        let known = call.log.asked.iter().position(|asked| {
            (asked.conn, asked.op, asked.node, asked.body) == (conn.id, op, node, body_is)
        });
        let at = if let Some(at) = known {
            at
        } else {
            match conn.state {
                State::Running => {}
                State::Starting(unique) => {
                    call.log.starting = true;
                    call.waits.push(WaitKey::Fuse(unique));
                    return Err(Errno::EAGAIN);
                }
                State::Refused => return Err(Errno::ECONNREFUSED),
                State::Fresh | State::Aborted | State::Ended => return Err(Errno::ENOTCONN),
            }
            if conn.lacks.contains(&op) {
                return Err(Errno::ENOSYS);
            }
            let users = &conn.users;
            let who = (
                users.show(IdKind::User, call.who.uid).unwrap_or(u32::MAX),
                users.show(IdKind::Group, call.who.gid).unwrap_or(u32::MAX),
                conn.pids.number(call.who.pid),
            );
            let version = conn.nodes.get(&Ino(node)).map_or(0, |node| node.version);
            let unique = conn.send(op, node, body, who, size, after, holds.cloned(), true);
            call.log.asked.push(Asked {
                conn: conn.id,
                op,
                node,
                body: body_is,
                unique,
                version,
                answer: None,
                kept: None,
            });
            call.log.asked.len() - 1
        };
        let asked = &mut call.log.asked[at];
        if asked.answer.is_none() {
            asked.answer = conn.take(asked.unique);
        }
        match &asked.answer {
            None => {
                call.waits.push(WaitKey::Fuse(asked.unique));
                Err(Errno::EAGAIN)
            }
            Some(Err(errno)) => {
                if *errno == Errno::ENOSYS {
                    conn.lacks.insert(op);
                }
                Err(*errno)
            }
            Some(Ok(bytes)) => Ok(Answer {
                bytes: Rc::clone(bytes),
                version: asked.version,
                at,
            }),
        }
    }

    /// Does `apply` with an answer the first time the call has it, and gives what came of it
    /// each time.
    pub(super) fn once(
        &self,
        answer: &Answer,
        apply: impl FnOnce() -> Result<Kept, Errno>,
    ) -> Result<Kept, Errno> {
        let kept = {
            let call = self.call.borrow();
            let asked = &call.as_ref().ok_or(Errno::EIO)?.log.asked[answer.at];
            asked.kept.clone()
        };
        self.again.set(kept.is_some());
        if let Some(kept) = kept {
            return kept;
        }
        let kept = apply();
        if let Some(call) = &mut *self.call.borrow_mut() {
            call.log.asked[answer.at].kept = Some(kept.clone());
        }
        kept
    }

    /// Whether the answer that was taken last was taken before: what it made known is known.
    pub(crate) fn is_again(&self) -> bool {
        self.again.get()
    }

    /// Where the call reads or writes: at `start`, if it is the first to say so.
    pub(crate) fn start(&self, start: u64) -> u64 {
        let mut call = self.call.borrow_mut();
        call.as_mut()
            .map_or(start, |call| *call.log.start.get_or_insert(start))
    }

    /// The call is made as another user, as `access` is.
    pub(crate) fn act_as(&self, uid: u32, gid: u32) {
        if let Some(call) = &mut *self.call.borrow_mut() {
            (call.who.uid, call.who.gid) = (uid, gid);
        }
    }

    /// Tells the server that the thread `who` closed a descriptor of a file, and does not wait
    /// for what it says.
    pub(crate) fn flush_later(self: &Rc<Self>, handle: &Rc<Handle>, who: u32) {
        if let Some(fuse) = self.server_of(handle) {
            fuse.flush_later(handle, who);
        }
    }

    /// The server of an open file.
    pub(crate) fn server_of(self: &Rc<Self>, handle: &Handle) -> Option<super::Fuse> {
        let conn = self.conn(handle.conn)?;
        let hub = Rc::clone(self);
        Some(super::Fuse { hub, conn })
    }

    /// What the call saw of a name already.
    pub(super) fn seen(&self, name: &Name) -> Option<Option<Ino>> {
        let call = self.call.borrow();
        let call = call.as_ref()?;
        let found = call.changed.get(name);
        found.or_else(|| call.log.names.get(name)).copied()
    }

    /// The call saw what a name is. The file stays known as long as the call runs.
    pub(super) fn saw(&self, conn: &mut Conn, name: Name, found: Option<Ino>) {
        if let Some(call) = &mut *self.call.borrow_mut() {
            if let Some(ino) = found {
                conn.pin(ino);
                call.log.pins.push((conn.id, ino));
            }
            call.log.names.insert(name, found);
        }
    }

    /// The call made a name what it is now.
    pub(super) fn changed(&self, name: Name, is: Option<Ino>) {
        if let Some(call) = &mut *self.call.borrow_mut() {
            call.changed.insert(name, is);
        }
    }

    /// Keeps `ino` known as long as the call runs.
    pub(super) fn pin(&self, conn: &mut Conn, ino: Ino) {
        if let Some(call) = &mut *self.call.borrow_mut() {
            conn.pin(ino);
            call.log.pins.push((conn.id, ino));
        }
    }

    /// Whether the call was told the attributes of a file already.
    pub(super) fn is_fresh(&self, conn: u64, ino: Ino) -> bool {
        matches!(&*self.call.borrow(), Some(call) if call.log.fresh.contains(&(conn, ino)))
    }

    pub(super) fn told(&self, conn: u64, ino: Ino) {
        if let Some(call) = &mut *self.call.borrow_mut() {
            call.log.fresh.insert((conn, ino));
        }
    }

    /// Keeps a file open as long as the call runs.
    pub(super) fn keep(&self, handle: &Rc<Handle>) {
        if let Some(call) = &mut *self.call.borrow_mut()
            && !(call.log.handles.iter()).any(|kept| Rc::ptr_eq(kept, handle))
        {
            call.log.handles.push(Rc::clone(handle));
        }
    }

    /// The files that are open for the call alone.
    pub(super) fn own(&self, wanted: impl Fn(&Handle) -> bool) -> Option<Rc<Handle>> {
        let call = self.call.borrow();
        let handles = &call.as_ref()?.log.handles;
        handles.iter().find(|handle| wanted(handle)).cloned()
    }

    /// Tells the servers a call waits for that it got a signal.
    pub(crate) fn interrupt(&self, log: &Log) {
        for asked in log.asked.iter().filter(|asked| asked.answer.is_none()) {
            if let Some(conn) = self.conn(asked.conn) {
                conn.borrow_mut().interrupt(asked.unique);
            }
        }
    }

    /// Does what was put off while the connections were in use: files are closed, and what
    /// calls that are over asked is undone.
    pub(crate) fn catch_up(&self) {
        loop {
            let closed = std::mem::take(&mut *self.closed.borrow_mut());
            let over = std::mem::take(&mut *self.over.borrow_mut());
            if closed.is_empty() && over.is_empty() {
                break;
            }
            for over in over {
                for (conn, unique) in over.unanswered {
                    if let Some(conn) = self.conn(conn) {
                        conn.borrow_mut().abandon(unique);
                    }
                }
                for (conn, ino) in over.pins {
                    if let Some(conn) = self.conn(conn) {
                        conn.borrow_mut().unpin(ino);
                    }
                }
            }
            for closed in closed {
                if let Some(conn) = self.conn(closed.conn) {
                    conn.borrow_mut().close(closed);
                }
            }
        }
        let mut conns = self.conns.borrow_mut();
        conns.retain(|_, conn| conn.strong_count() > 0);
        self.live.set(!conns.is_empty());
    }

    /// The files that were forgotten since this was asked last, each with its connection.
    pub(crate) fn evicted(&self) -> Vec<(u64, Ino)> {
        std::mem::take(&mut self.evicted.borrow_mut())
    }

    /// What may have been waited for since this was asked last.
    pub(crate) fn wakes(&self) -> Vec<WaitKey> {
        std::mem::take(&mut self.wakes.borrow_mut())
    }

    /// Calls `tidy` with every connection.
    pub(crate) fn each(&self, mut tidy: impl FnMut(u64, &mut Conn)) {
        let conns: Vec<_> = (self.conns.borrow().iter())
            .filter_map(|(id, conn)| Some((*id, conn.upgrade()?)))
            .collect();
        for (id, conn) in conns {
            tidy(id, &mut conn.borrow_mut());
        }
    }
}
