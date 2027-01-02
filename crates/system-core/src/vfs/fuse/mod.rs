//! FUSE: filesystems whose files a program of the guest has.
//!
//! The program, the server, opens `/dev/fuse` and mounts a filesystem with it. What processes
//! do there is sent to it as requests it reads from the device, and it writes the answers.
//! [`Conn`] is one such connection, [`Fuse`] its files as the namespace has them, and [`Hub`]
//! what a call that waits for a server has asked so far.
//!
//! A server is a program like any other: nothing it answers is believed before it was looked at,
//! and nobody but those who use its files waits for it.

mod call;
mod conn;
mod list;
mod proto;
mod store;

use std::cell::RefCell;
use std::rc::Rc;

pub(crate) use call::{Hub, Log, Who};
pub(crate) use conn::{Conn, Handle, Next, Options};
pub(crate) use proto::fopen;
pub(crate) use store::Fuse;

use crate::abi::Errno;
use crate::task::ns::PidNs;
use crate::task::userns::UserNsRef;
use crate::wait::{FileId, Queues};

/// An open file of `/dev/fuse`.
#[derive(Debug)]
pub(crate) struct Device {
    hub: Rc<Hub>,
    conn: RefCell<Rc<RefCell<Conn>>>,
    /// Where it was opened: only there is it mounted with.
    users: UserNsRef,
}

impl Device {
    pub(crate) fn open(hub: &Rc<Hub>, id: FileId, users: UserNsRef, pids: Rc<PidNs>) -> Self {
        let conn = Conn::new(Rc::clone(hub), Queues::new(id), users.clone(), pids);
        let conn = Rc::new(RefCell::new(conn));
        hub.add(id.0, &conn);
        Self {
            hub: Rc::clone(hub),
            conn: RefCell::new(conn),
            users,
        }
    }

    pub(crate) fn conn(&self) -> Rc<RefCell<Conn>> {
        Rc::clone(&self.conn.borrow())
    }

    /// Mounts a filesystem with it, which has the ids of `users`.
    ///
    /// # Errors
    /// `EINVAL` when one is mounted with it already, or it was opened in another namespace.
    pub(crate) fn mount(
        &self,
        options: Options,
        users: &UserNsRef,
        pids: Rc<PidNs>,
    ) -> Result<Fuse, Errno> {
        let conn = self.conn();
        {
            let mut conn = conn.borrow_mut();
            if !conn.is_fresh() || self.users != *users {
                return Err(Errno::EINVAL);
            }
            conn.pids = pids;
            conn.start(options);
        }
        let hub = Rc::clone(&self.hub);
        Ok(Fuse { hub, conn })
    }

    /// Has it be another open file of the connection `of` has (`FUSE_DEV_IOC_CLONE`).
    ///
    /// # Errors
    /// `EINVAL` when it is in use already, or `of` is not.
    pub(crate) fn join(&self, of: &Self) -> Result<(), Errno> {
        let (own, other) = (self.conn(), of.conn());
        if Rc::ptr_eq(&own, &other) || !own.borrow().is_fresh() || other.borrow().is_fresh() {
            return Err(Errno::EINVAL);
        }
        other.borrow_mut().devices += 1;
        own.borrow_mut().device_closed();
        *self.conn.borrow_mut() = other;
        Ok(())
    }
}

/// Whether `bits` is a mode the root of a filesystem can have: of any type, and no more bits
/// than a mode has.
pub(crate) fn is_mode(bits: u32) -> bool {
    bits & !0o177_777 == 0 && proto::kind_of(bits).is_some()
}
