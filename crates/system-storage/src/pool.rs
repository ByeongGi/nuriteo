//! The memory that stores take from together.

use std::cell::Cell;
use std::rc::Rc;

use crate::fs::Error;

/// An amount of memory that everything which has a handle of it takes from: the files of every
/// filesystem in memory are in one heap, and what one of them fills the others do not have.
#[derive(Debug, Clone)]
pub struct Pool(Rc<Shared>);

#[derive(Debug)]
struct Shared {
    most: u64,
    used: Cell<u64>,
}

impl Default for Pool {
    /// One without an end.
    fn default() -> Self {
        Self::new(u64::MAX)
    }
}

impl Pool {
    /// A pool of `most` bytes.
    #[must_use]
    pub fn new(most: u64) -> Self {
        Self(Rc::new(Shared {
            most,
            used: Cell::new(0),
        }))
    }

    /// The bytes it had at first.
    #[must_use]
    pub fn most(&self) -> u64 {
        self.0.most
    }

    /// The bytes that can still be taken.
    #[must_use]
    pub fn left(&self) -> u64 {
        self.0.most.saturating_sub(self.0.used.get())
    }

    /// Takes `bytes`.
    ///
    /// # Errors
    /// [`Error::NoSpace`] when there are fewer left.
    pub fn take(&self, bytes: u64) -> Result<(), Error> {
        if bytes > self.left() {
            return Err(Error::NoSpace);
        }
        self.note(bytes);
        Ok(())
    }

    /// Takes `bytes` that are in memory already, whether they are left or not.
    pub(crate) fn note(&self, bytes: u64) {
        self.0.used.set(self.0.used.get().saturating_add(bytes));
    }

    /// Gives back `bytes` that were taken.
    pub fn give(&self, bytes: u64) {
        self.0.used.set(self.0.used.get().saturating_sub(bytes));
    }

    /// Takes `bytes` for as long as what is returned is kept.
    ///
    /// # Errors
    /// As [`Pool::take`].
    pub fn hold(&self, bytes: u64) -> Result<Held, Error> {
        self.take(bytes)?;
        Ok(Held {
            pool: self.clone(),
            bytes,
        })
    }
}

/// Bytes taken from a [`Pool`], which go back to it when this is dropped.
#[derive(Debug, Default)]
pub struct Held {
    pool: Pool,
    bytes: u64,
}

impl Held {
    /// Takes the same from `pool` instead, whether it is left there or not.
    pub(crate) fn share(&mut self, pool: &Pool) {
        let bytes = self.bytes;
        self.set(0);
        self.pool = pool.clone();
        self.set(bytes);
    }

    /// Whether `bytes` more can be taken.
    pub(crate) fn has_room(&self, bytes: u64) -> bool {
        self.pool.left() >= bytes
    }

    /// Holds `bytes`, which are in memory already, in place of what it held.
    pub(crate) fn set(&mut self, bytes: u64) {
        self.pool.give(self.bytes);
        self.pool.note(bytes);
        self.bytes = bytes;
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        self.pool.give(self.bytes);
    }
}
