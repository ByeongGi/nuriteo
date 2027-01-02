//! How much memory what programs leave with the network may take. Each thing has a limit of its
//! own, of a socket, an interface or a namespace; but of those a program can make thousands, so
//! what they have together is counted here, over all of the namespaces.

use std::cell::Cell;
use std::rc::Rc;

/// What may be left in bytes, and how much is.
#[derive(Debug)]
pub(crate) struct Room {
    most: usize,
    taken: Cell<usize>,
}

impl Room {
    fn of(most: usize) -> Rc<Self> {
        Rc::new(Self {
            most,
            taken: Cell::new(0),
        })
    }

    /// A share of it with nothing in it yet.
    pub(crate) fn share(self: &Rc<Self>) -> Share {
        Share {
            of: Rc::clone(self),
            bytes: 0,
        }
    }

    /// A share of `bytes`, if there are as many left.
    pub(crate) fn take(self: &Rc<Self>, bytes: usize) -> Option<Share> {
        let mut share = self.share();
        share.fit(bytes).then_some(share)
    }

    #[cfg(test)]
    pub(crate) fn taken(&self) -> usize {
        self.taken.get()
    }
}

/// What one of those who have some of a [`Room`] has; it is given back with this.
#[derive(Debug)]
pub(crate) struct Share {
    of: Rc<Room>,
    bytes: usize,
}

impl Share {
    /// Has the share be of `bytes`. Says whether there are as many; if not it stays as it was.
    pub(crate) fn fit(&mut self, bytes: usize) -> bool {
        let others = self.of.taken.get() - self.bytes;
        let fits = bytes <= self.bytes || bytes <= self.of.most.saturating_sub(others);
        if fits {
            self.of.taken.set(others + bytes);
            self.bytes = bytes;
        }
        fits
    }
}

impl Drop for Share {
    fn drop(&mut self) {
        self.of.taken.set(self.of.taken.get() - self.bytes);
    }
}

const MIB: usize = 1 << 20;

/// What all the network namespaces of a kernel share.
#[derive(Debug, Clone)]
pub(crate) struct Rooms {
    /// Packets that wait: for a neighbour, for their other parts, for who reads a tunnel.
    pub(crate) packets: Rc<Room>,
    /// What is set up: interfaces, addresses, routes, rules, neighbours, connections.
    pub(crate) tables: Rc<Room>,
    /// Answers of the kernel to netlink requests past what a socket has room for.
    pub(crate) answers: Rc<Room>,
}

impl Default for Rooms {
    fn default() -> Self {
        Self {
            packets: Room::of(64 * MIB),
            tables: Room::of(128 * MIB),
            answers: Room::of(64 * MIB),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_is_shared_is_never_more_than_there_is_and_comes_back() {
        let room = Room::of(100);
        let mut one = room.take(60).expect("there is as much");
        assert!(room.take(41).is_none());
        let two = room.take(40).expect("the rest");
        assert!(!one.fit(61));
        assert!(!one.fit(usize::MAX));
        assert!(one.fit(10));
        assert_eq!(room.taken(), 50);
        drop((one, two));
        assert_eq!(room.taken(), 0);
    }
}
