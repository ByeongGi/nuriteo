//! Interfaces on top of another: a VLAN, whose frames have its tag on the one below, and a
//! macvlan, which has a hardware address of its own there.

use std::cell::RefCell;
use std::rc::{Rc, Weak};

use super::packet::{self, ETH, Mac};
use super::{Frame, Stack};
use crate::abi::Errno;
use crate::socket::netif::{Interface, Link, NetNs};

/// The type of a frame with the tag of a VLAN.
pub(crate) const ETH_VLAN: u16 = 0x8100;
/// How many interfaces may be one on another, as in Linux.
const NESTED_MAX: usize = 8;
/// And how many on one: each is looked at for every frame that comes.
const UPPERS_MAX: usize = 256;
/// Where the type of a frame is, and so where a tag goes.
const TYPE: usize = 12;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum UpperKind {
    Vlan(u16),
    Macvlan(Mode),
}

/// What the macvlans of one interface see of one another.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Mode {
    /// Nothing, even where what is next on the link sends it back.
    Private,
    /// What is next on the link sends back.
    Vepa,
    /// All.
    Bridge,
}

/// What one such interface is, which is below it, and where it is itself.
#[derive(Debug)]
pub(crate) struct Upper {
    pub(crate) kind: UpperKind,
    lower: (Weak<NetNs>, u32),
    own: RefCell<(Weak<NetNs>, u32)>,
}

impl Upper {
    /// One on top of the interface `lower` of `ns`, which is nowhere yet.
    ///
    /// # Errors
    /// `EINVAL` for what has no frames, `EEXIST` for a VLAN that is there, `EBUSY` for a
    /// macvlan on the port of a bridge, and `EMFILE` with too many.
    pub(crate) fn on(
        ns: &Rc<NetNs>,
        lower: &Interface,
        kind: UpperKind,
    ) -> Result<Rc<Self>, Errno> {
        match (&lower.link, kind) {
            // What goes to the host are packets, and there is no link for the frames.
            (Link::Relay, _) => return Err(Errno::EOPNOTSUPP),
            (_, UpperKind::Vlan(_)) if lower.loopback() => return Err(Errno::EOPNOTSUPP),
            _ if !lower.framed() || lower.loopback() => return Err(Errno::EINVAL),
            (_, UpperKind::Macvlan(_)) if lower.master.is_some() => return Err(Errno::EBUSY),
            _ => {}
        }
        let all = ns.uppers(lower.index);
        if let UpperKind::Vlan(_) = kind
            && all.iter().any(|(upper, ..)| upper.kind == kind)
        {
            return Err(Errno::EEXIST);
        }
        let mut depth = 1;
        let mut below = lower.clone();
        while let Link::Upper(upper) = &below.link {
            depth += 1;
            let (ns, index) = upper.lower().ok_or(Errno::ENODEV)?;
            below = ns.device(index).ok_or(Errno::ENODEV)?;
        }
        if all.len() >= UPPERS_MAX || depth >= NESTED_MAX {
            return Err(Errno::EMFILE);
        }
        Ok(Rc::new(Self {
            kind,
            lower: (Rc::downgrade(ns), lower.index),
            own: RefCell::new((Weak::new(), 0)),
        }))
    }

    pub(crate) fn lower(&self) -> Option<(Rc<NetNs>, u32)> {
        Some((self.lower.0.upgrade()?, self.lower.1))
    }

    pub(crate) fn is_on(&self, index: u32) -> bool {
        self.lower.1 == index
    }

    pub(crate) fn put(&self, ns: &Rc<NetNs>, index: u32) {
        *self.own.borrow_mut() = (Rc::downgrade(ns), index);
    }

    pub(crate) fn place(&self) -> Option<(Rc<NetNs>, u32)> {
        let own = self.own.borrow();
        Some((own.0.upgrade()?, own.1))
    }
}

/// `frame` with the tag of the VLAN `id` in it.
fn tagged(frame: &[u8], id: u16) -> Vec<u8> {
    let tag = [ETH_VLAN.to_be_bytes(), id.to_be_bytes()].concat();
    [&frame[..TYPE], &tag, &frame[TYPE..]].concat()
}

/// The VLAN a frame is of, and the frame without its tag.
fn untagged(frame: &[u8]) -> Option<(u16, Vec<u8>)> {
    let (_, _, ETH_VLAN) = packet::ethernet(frame)? else {
        return None;
    };
    // Room for the tag, and the type of what is in it.
    let tag = frame.get(ETH..ETH + 4)?;
    let id = u16::from_be_bytes([tag[0], tag[1]]) & 0xfff;
    Some((id, [&frame[..TYPE], &frame[ETH + 2..]].concat()))
}

impl Stack<'_> {
    /// Puts a frame of `out` on the interface below it. Returns whether it went anywhere.
    pub(super) fn put_lower(&mut self, out: &Interface, upper: &Upper, frame: Vec<u8>) -> bool {
        let Some((ns, index)) = upper.lower() else {
            return false;
        };
        let Some(lower) = ns.device(index).filter(|lower| lower.up) else {
            return false;
        };
        match upper.kind {
            UpperKind::Vlan(id) => self.put(&ns, &lower, tagged(&frame, id)),
            UpperKind::Macvlan(Mode::Bridge) => {
                let bridged = |kind| kind == UpperKind::Macvlan(Mode::Bridge);
                if !self.raise(&ns, index, &frame, |kind, place| {
                    bridged(kind) && place != (out.index, &out.mac)
                }) {
                    self.put(&ns, &lower, frame);
                }
            }
            UpperKind::Macvlan(_) => self.put(&ns, &lower, frame),
        }
        true
    }

    /// Gives a frame that came by the interface `index` of `ns`, or was sent there by one of
    /// them, to those macvlans on it that `fits` lets have it. Returns whether it was for one of
    /// them alone.
    fn raise(
        &mut self,
        ns: &Rc<NetNs>,
        index: u32,
        frame: &[u8],
        fits: impl Fn(UpperKind, (u32, &Mac)) -> bool,
    ) -> bool {
        let Some((to, from, _)) = packet::ethernet(frame) else {
            return false;
        };
        let all = ns.uppers(index);
        self.net.wire.steps += all.len();
        let many = to[0] & 1 != 0;
        for (upper, home, device) in &all {
            if !fits(upper.kind, (device.index, &device.mac)) || !many && device.mac != to {
                continue;
            }
            // A private one does not hear of the others, whichever way that came.
            let secret = upper.kind == UpperKind::Macvlan(Mode::Private)
                && all.iter().any(|(_, _, other)| other.mac == from);
            if !secret {
                self.hand(home, device.index, frame.to_vec());
            }
            if !many {
                return true;
            }
        }
        false
    }

    /// What came by `device` as it is on the link, for the interfaces on top of it. Returns
    /// whether `device` has no more to do with it.
    pub(super) fn lift(&mut self, ns: &Rc<NetNs>, device: &Interface, frame: &[u8]) -> bool {
        if !ns.has_uppers() {
            return false;
        }
        if let Some((id, inner)) = untagged(frame) {
            let all = ns.uppers(device.index);
            let of = all
                .iter()
                .find(|(upper, ..)| upper.kind == UpperKind::Vlan(id));
            if let Some((_, home, upper)) = of {
                self.hand(home, upper.index, inner);
                return true;
            }
        }
        let macvlan = |kind| matches!(kind, UpperKind::Macvlan(_));
        self.raise(ns, device.index, frame, |kind, _| macvlan(kind))
    }

    /// Has a frame come in by the interface `device` of `ns`.
    fn hand(&mut self, ns: &Rc<NetNs>, device: u32, bytes: Vec<u8>) {
        self.net.wire.push(Frame {
            ns: Rc::downgrade(ns),
            device,
            link: true,
            bytes,
            tracked: None,
            mark: 0,
            hops: 0,
            here: false,
            quiet: false,
        });
    }
}
