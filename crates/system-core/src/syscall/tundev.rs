//! `/dev/net/tun`: the `ioctl` requests that attach a file to a `tun` or `tap` interface, and
//! reading and writing its packets. With them are the requests of `ioctl` about interfaces
//! whose structure says more than a name and a number.

use std::cell::{Cell, RefCell};
use std::rc::{Rc, Weak};

use super::{CallResult, Cx, Stop, count};
use crate::abi::{Errno, Fd, open};
use crate::file::OpenFile;
use crate::inet::packet;
use crate::inet::tun::{Put, Tun, TunRef};
use crate::socket::Domain;
use crate::socket::netif::{self, IFF_NO_PI, IFF_TAP, IFF_TUN, Link, Tap};
use crate::socket::rtnl;
use crate::task::caps::cap;
use crate::wait::WaitKey;

/// Nothing, and taken by Linux too.
const IFF_ONE_QUEUE: u16 = 0x2000;
const IFF_TUN_EXCL: u16 = 0x8000;
/// A header of checksum offloading before each packet, and several files for one interface.
const IFF_VNET_HDR: u16 = 0x4000;
const IFF_MULTI_QUEUE: u16 = 0x0100;

/// The largest packet, with the header of Ethernet and what says its type before it.
const WRITE_MAX: usize = packet::PACKET_MAX + packet::ETH + 4;

const KINDS: u16 = IFF_TUN | IFF_TAP;
/// Bytes of the name in a `struct ifreq`.
const NAME: usize = 16;

/// The name in a `struct ifreq`.
fn name_of(ifreq: &[u8]) -> Result<&str, Errno> {
    let end = ifreq[..NAME].iter().position(|byte| *byte == 0);
    std::str::from_utf8(&ifreq[..end.unwrap_or(NAME - 1)]).map_err(|_| Errno::EINVAL)
}

impl Cx<'_> {
    /// Opens `/dev/net/tun`: a file with no interface yet, that makes one in the network
    /// namespace of who opened it.
    pub(super) fn open_tun(&mut self) -> TunRef {
        let id = self.new_file_id();
        let ns = Rc::clone(&self.me().ns.net);
        Rc::new(RefCell::new(Tun::new(id, ns)))
    }

    /// `TUNSETIFF`: makes the interface a `struct ifreq` names, or attaches to the one there.
    pub(super) fn tun_attach(&mut self, tun: &TunRef, ifreq: &[u8]) -> Result<(), Errno> {
        if tun.borrow().at.is_some() {
            return Err(Errno::EEXIST);
        }
        let name = name_of(ifreq)?;
        let flags = u16::from_le_bytes([ifreq[NAME], ifreq[NAME + 1]]);
        if flags & (IFF_VNET_HDR | IFF_MULTI_QUEUE) != 0 {
            return Err(Errno::EINVAL);
        }
        let ethernet = flags & KINDS == IFF_TAP;
        let ns = Rc::clone(&tun.borrow().ns);
        let able = self.cred().can_in(&ns.owner, cap::NET_ADMIN);
        let before = self.picture();
        let index = if let Some(there) = ns.device_named(name) {
            if flags & IFF_TUN_EXCL != 0 {
                return Err(Errno::EBUSY);
            }
            let Link::Tun(tap) = &there.link else {
                return Err(Errno::EINVAL);
            };
            if tap.ethernet != ethernet {
                return Err(Errno::EINVAL);
            }
            let cred = self.cred();
            let (user, group) = tap.owner.get();
            let owns = user.is_none_or(|user| user == cred.uid)
                && group.is_none_or(|group| cred.in_group(group));
            if !owns && !able {
                return Err(Errno::EPERM);
            }
            if tap.file().is_some() {
                return Err(Errno::EBUSY);
            }
            *tap.file.borrow_mut() = Rc::downgrade(tun);
            there.index
        } else {
            if !able {
                return Err(Errno::EPERM);
            }
            let prefix = match flags & KINDS {
                IFF_TUN => "tun",
                IFF_TAP => "tap",
                _ => return Err(Errno::EINVAL),
            };
            let (name, prefix) = match name.strip_suffix("%d") {
                Some(prefix) => (None, prefix),
                None if name.is_empty() => (None, prefix),
                None => (Some(name), prefix),
            };
            // The number that comes after the prefix has room for three digits.
            if !netif::valid_name(name.unwrap_or(&format!("{prefix}000"))) {
                return Err(Errno::EINVAL);
            }
            let tap = Tap {
                ethernet,
                persist: Cell::new(false),
                owner: Cell::new((None, None)),
                file: RefCell::new(Rc::downgrade(tun)),
            };
            ns.add(name, prefix, Link::Tun(Rc::new(tap)))?
        };
        let mut file = tun.borrow_mut();
        file.at = Some((Rc::downgrade(&ns), index));
        file.ethernet = ethernet;
        file.info = flags & IFF_NO_PI == 0;
        drop(file);
        self.tell_news(before);
        Ok(())
    }

    /// `TUNGETIFF`: the name of the interface and what it is.
    pub(super) fn tun_attached(tun: &TunRef, out: &mut [u8]) -> Result<(), Errno> {
        let file = tun.borrow();
        let (ns, index) = file.device().ok_or(Errno::EBADFD)?;
        let device = ns.device(index).ok_or(Errno::EBADFD)?;
        let Link::Tun(tap) = &device.link else {
            return Err(Errno::EBADFD);
        };
        out.fill(0);
        out[..device.name.len()].copy_from_slice(device.name.as_bytes());
        out[NAME..NAME + 2].copy_from_slice(&tap.flags().to_le_bytes());
        Ok(())
    }

    /// The bits `TUNSETIFF` takes, which `TUNGETFEATURES` says.
    pub(super) fn tun_features() -> u32 {
        u32::from(IFF_TUN | IFF_TAP | IFF_NO_PI | IFF_ONE_QUEUE)
    }

    /// Changes what is kept of the interface a file is attached to.
    pub(super) fn tun_change(tun: &TunRef, change: impl FnOnce(&Tap)) -> Result<(), Errno> {
        let (ns, index) = tun.borrow().device().ok_or(Errno::EBADFD)?;
        match ns.device(index).ok_or(Errno::EBADFD)?.link {
            Link::Tun(tap) => change(&tap),
            _ => return Err(Errno::EBADFD),
        }
        Ok(())
    }

    /// Reads one packet, or waits for one.
    pub(super) fn tun_read(
        &mut self,
        fd: Fd,
        file: &Rc<OpenFile>,
        tun: &TunRef,
        bufs: &mut [&mut [u8]],
    ) -> CallResult {
        if !file.access().readable() {
            return Err(Errno::EBADF.into());
        }
        let mut inner = tun.borrow_mut();
        if inner.device().is_none() {
            return Err(Errno::EBADFD.into());
        }
        let room = bufs.iter().map(|buf| buf.len()).sum();
        if let Some(packet) = inner.take(room)? {
            super::pipe::scatter(&packet, bufs);
            return Ok(count(packet.len()));
        }
        if file.flags.get().has(open::O_NONBLOCK) {
            return Err(Errno::EAGAIN.into());
        }
        let key = WaitKey::Readable(inner.queues.id);
        drop(inner);
        self.pin(fd, file);
        Err(Stop::Block(vec![key]))
    }

    /// Writes one packet, which comes in by the interface.
    pub(super) fn tun_write(
        &mut self,
        file: &Rc<OpenFile>,
        tun: &TunRef,
        bufs: &[&[u8]],
    ) -> Result<usize, Errno> {
        if !file.access().writable() {
            return Err(Errno::EBADF);
        }
        let (ns, index) = tun.borrow().device().ok_or(Errno::EBADFD)?;
        // More than the largest packet with all that may be before it is none.
        let length = bufs.iter().map(|buf| buf.len()).sum::<usize>();
        if length > WRITE_MAX {
            return Err(Errno::EMSGSIZE);
        }
        let written = bufs.concat();
        let Put { bytes, link } = tun.borrow().carried(&written)?;
        if !ns.device(index).is_some_and(|device| device.up) {
            return Err(Errno::EIO);
        }
        let mut stack = self.stack();
        stack.net.wire.written(&ns, index, link, bytes);
        stack.run();
        Ok(written.len())
    }

    /// The files attached to the interfaces of a namespace.
    pub(super) fn tuns_of(ns: &crate::socket::netif::NetNs) -> Vec<Weak<RefCell<Tun>>> {
        let links = ns.interfaces().into_iter();
        links
            .filter_map(|device| match device.link {
                Link::Tun(tap) => Some(tap.file.borrow().clone()),
                _ => None,
            })
            .collect()
    }

    /// Wakes who reads from a file whose interface was deleted.
    pub(super) fn tuns_gone(&mut self, tuns: Vec<Weak<RefCell<Tun>>>) {
        for tun in tuns.iter().filter_map(Weak::upgrade) {
            let mut tun = tun.borrow_mut();
            if tun.device().is_none() {
                tun.queues.wake_all(self.woken);
            }
        }
    }

    /// `SIOCSIFHWADDR`, and `SIOCADDRT` and `SIOCDELRT`, of any socket, and `SIOCSIFADDR` and
    /// `SIOCDIFADDR` of one of IPv6, which name an address in a structure of their own. In the `struct rtentry`
    /// of the routes the index of the interface is where a program has the address of its
    /// name.
    pub(super) fn netdevice_by(&mut self, fd: Fd, what: Netdevice<'_>) -> Result<(), Errno> {
        let (_, sock) = self.socket_of(fd).map_err(|errno| match errno {
            Errno::ENOTSOCK => Errno::ENOTTY,
            other => other,
        })?;
        let ns = Rc::clone(&sock.borrow().ns);
        if !self.cred().can_in(&ns.owner, cap::NET_ADMIN) {
            return Err(Errno::EPERM);
        }
        let before = self.picture();
        match what {
            Netdevice::Mac(ifreq) => {
                let device = ns.device_named(name_of(ifreq)?).ok_or(Errno::ENODEV)?;
                let family = u16::from_le_bytes([ifreq[NAME], ifreq[NAME + 1]]);
                let mac = ifreq[NAME + 2..NAME + 8].try_into().expect("six bytes");
                netif::set_mac_by_request(&ns, &device, family, mac)?;
            }
            Netdevice::Address(..) if sock.borrow().domain != Domain::Inet6 => {
                return Err(Errno::ENOTTY);
            }
            Netdevice::Address(add, entry) => rtnl::address_by_request(&ns, add, entry)?,
            Netdevice::Route(add, entry) => rtnl::route_by_request(&ns, add, entry)?,
        }
        self.tell_news(before);
        Ok(())
    }
}

/// A request of `ioctl` with a structure of its own.
pub(super) enum Netdevice<'a> {
    Mac(&'a [u8]),
    /// Whether the address is added, and the `struct in6_ifreq`.
    Address(bool, &'a [u8]),
    /// Whether the route is added, and the `struct rtentry`.
    Route(bool, &'a [u8]),
}
