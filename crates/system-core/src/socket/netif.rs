//! The network interfaces of a network namespace, and the two ways a program asks for them and
//! changes them: a routing socket (`AF_NETLINK`, `NETLINK_ROUTE`), which `getifaddrs` and `ip`
//! use, and the `SIOCGIF` and `SIOCSIF` requests of `ioctl`.
//!
//! The namespace there is from boot has two: `lo`, the loopback, and `eth0`, which stands for
//! the host's relay: its addresses are the ones a relayed connection reports as its own. A
//! namespace made since has a loopback that is down, and reaches nothing until it is brought
//! up. A `veth` pair joins two namespaces, a bridge the interfaces that are put in it, and a
//! `tun` or `tap` a program: what goes over them are packets, which [`crate::inet`] carries.
//! [`super::rtnl`] is the routing socket.

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::rc::{Rc, Weak};

use super::room::{Rooms, Share};
use crate::abi::{Errno, Timespec, socket};
use crate::inet::fib::{self, Fib, Flow, Hop, Prefix, TABLE_LOCAL, TABLE_MAIN};
use crate::inet::nft::Ruleset;
use crate::inet::packet::Mac;
use crate::inet::tun::TunRef;
use crate::inet::upper::{Upper, UpperKind};
use crate::inet::{Neighbour, Reassembly, track};
use crate::task::userns::UserNsRef;
use crate::vfs::NsKind;

/// The source address a relayed IPv4 connection reports for itself.
pub(crate) const RELAY_V4: Ipv4Addr = Ipv4Addr::new(10, 0, 2, 15);
/// The source address a relayed IPv6 connection reports for itself.
pub(crate) const RELAY_V6: Ipv6Addr = Ipv6Addr::new(0xfd00, 0, 0, 0, 0, 0, 0, 0x15);

/// Who is next on the way out of the machine: the host's end of the relay.
pub(crate) const RELAY_NEXT_V4: Ipv4Addr = Ipv4Addr::new(10, 0, 2, 2);
pub(crate) const RELAY_NEXT_V6: Ipv6Addr = Ipv6Addr::new(0xfd00, 0, 0, 0, 0, 0, 0, 2);

pub(super) const IFF_UP: u32 = 0x1;
const IFF_BROADCAST: u32 = 0x2;
const IFF_LOOPBACK: u32 = 0x8;
const IFF_POINTOPOINT: u32 = 0x10;
const IFF_RUNNING: u32 = 0x40;
const IFF_NOARP: u32 = 0x80;
const IFF_MULTICAST: u32 = 0x1000;
const IFF_LOWER_UP: u32 = 0x1_0000;

/// `ARPHRD_ETHER` and `ARPHRD_LOOPBACK`: what kind of hardware an interface is.
const ARPHRD_ETHER: u16 = 1;
const ARPHRD_LOOPBACK: u16 = 772;
pub(crate) const ARPHRD_NONE: u16 = 0xfffe;

/// `RT_SCOPE_UNIVERSE`, `RT_SCOPE_LINK` and `RT_SCOPE_HOST`: how far an address reaches.
pub(super) const SCOPE_UNIVERSE: u8 = 0;
const SCOPE_LINK: u8 = 253;
pub(super) const SCOPE_HOST: u8 = 254;

/// `IF_OPER_*`: what state an interface is in.
const OPER_UNKNOWN: u8 = 0;
const OPER_DOWN: u8 = 2;
const OPER_LOWER_DOWN: u8 = 7;
const OPER_UP: u8 = 6;

/// The most bytes of an interface's name, `IFNAMSIZ` less its zero byte.
pub(super) const NAME_MAX: usize = 15;
/// The interfaces a namespace may have; Linux has no limit, but each costs memory.
const DEVICES_MAX: usize = 1024;

/// What an interface leads to.
#[derive(Debug, Clone)]
pub(crate) enum Link {
    Loopback,
    /// The host's relay, in the namespace there is from boot.
    Relay,
    /// Nothing: what is sent there is gone.
    Dummy,
    /// One end of a pair, and which.
    Veth(Rc<Pair>, usize),
    /// A switch of the interfaces whose `master` it is.
    Bridge(Rc<Bridge>),
    /// A program that reads what is sent there.
    Tun(Rc<Tap>),
    /// Another interface, on top of which it is.
    Upper(Rc<Upper>),
}

pub(crate) const IFF_TUN: u16 = 0x0001;
pub(crate) const IFF_TAP: u16 = 0x0002;
pub(crate) const IFF_NO_PI: u16 = 0x1000;
/// Said of an interface that stays when its file is closed, and not taken.
const IFF_PERSIST: u16 = 0x0800;

/// What a bridge learned: behind which of its ports an address is, and when it is forgotten.
#[derive(Debug, Default)]
pub(crate) struct Bridge {
    pub(crate) known: RefCell<BTreeMap<Mac, (u32, Timespec)>>,
}

/// A `tun` or `tap` interface: the file that is attached to it.
#[derive(Debug)]
pub(crate) struct Tap {
    /// Whether what goes through it are Ethernet frames, or else IP packets.
    pub(crate) ethernet: bool,
    /// It stays when the file is closed.
    pub(crate) persist: Cell<bool>,
    /// The user and the group that may attach to it, besides who may change interfaces.
    pub(crate) owner: Cell<(Option<u32>, Option<u32>)>,
    pub(crate) file: RefCell<Weak<RefCell<crate::inet::tun::Tun>>>,
}

impl Tap {
    /// The `IFF_*` bits `TUNGETIFF` says, and `/sys`.
    pub(crate) fn flags(&self) -> u16 {
        let mut flags = if self.ethernet { IFF_TAP } else { IFF_TUN };
        // With nobody attached it has nothing before a packet.
        if !self.file().is_some_and(|file| file.borrow().info) {
            flags |= IFF_NO_PI;
        }
        if self.persist.get() {
            flags |= IFF_PERSIST;
        }
        flags
    }

    pub(crate) fn file(&self) -> Option<TunRef> {
        self.file.borrow().upgrade()
    }
}

/// The two ends of a `veth` pair: the namespace each is in, and its index there.
#[derive(Debug)]
pub(crate) struct Pair([RefCell<(Weak<NetNs>, u32)>; 2]);

impl Pair {
    /// A pair whose ends are nowhere yet.
    pub(super) fn new() -> Rc<Self> {
        let nowhere = || RefCell::new((Weak::new(), 0));
        Rc::new(Self([nowhere(), nowhere()]))
    }

    pub(super) fn put(&self, which: usize, ns: &Rc<NetNs>, index: u32) {
        *self.0[which].borrow_mut() = (Rc::downgrade(ns), index);
    }

    fn end(&self, which: usize) -> Option<(Rc<NetNs>, u32)> {
        let end = self.0[which].borrow();
        Some((end.0.upgrade()?, end.1))
    }
}

/// One address of an interface.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Address {
    pub(crate) ip: IpAddr,
    pub(crate) prefix: u8,
    pub(crate) scope: u8,
    pub(crate) broadcast: Option<Ipv4Addr>,
    /// `IFA_F_NOPREFIXROUTE`: no route to its network comes with it.
    pub(crate) no_route: bool,
}

impl Address {
    /// Whether it is an IPv4 address in the same network as `other`, of the same length.
    pub(crate) fn beside(&self, other: &Self) -> bool {
        self.ip.is_ipv4()
            && self.prefix == other.prefix
            && Prefix::of(self.ip, self.prefix) == Prefix::of(other.ip, other.prefix)
    }

    pub(crate) fn new(ip: IpAddr, prefix: u8) -> Self {
        let broadcast = match ip {
            IpAddr::V4(ip) if prefix < 31 && !ip.is_loopback() => {
                Some(Ipv4Addr::from(u32::from(ip) | !mask_v4(prefix)))
            }
            _ => None,
        };
        Self {
            ip,
            prefix,
            scope: if ip.is_loopback() {
                SCOPE_HOST
            } else if link_local(ip) {
                SCOPE_LINK
            } else {
                SCOPE_UNIVERSE
            },
            broadcast,
            no_route: false,
        }
    }

    /// Whether `ip` is in the network of the address.
    pub(crate) fn reaches(&self, ip: IpAddr) -> bool {
        Prefix::of(self.ip, self.prefix).has(ip)
    }
}

/// Whether an address means something only on the link it is on: `fe80::/10`.
pub(crate) fn link_local(ip: IpAddr) -> bool {
    matches!(ip, IpAddr::V6(ip) if ip.segments()[0] & 0xffc0 == 0xfe80)
}

/// What `/proc/sys/net/ipv4/conf` and `ipv6/conf` have for an interface, of what is gone by.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) struct Conf {
    /// What comes in and is for another is sent on.
    pub(crate) forwards_v4: bool,
    pub(crate) forwards_v6: bool,
    /// The network of the loopback may be reached over it.
    pub(crate) route_localnet: bool,
    /// What comes in has to come from where the answer would go: 1 over this interface, 2
    /// over any.
    pub(crate) rp_filter: u8,
    /// Others are told of its address when it comes up.
    pub(crate) arp_notify: bool,
    /// When an address goes the next in its network takes its place.
    pub(crate) promotes: bool,
    pub(crate) disable_v6: bool,
}

impl Conf {
    /// The files of `/proc/sys/net/ipv4/conf` and of the one of IPv6, as `ls` lists them.
    /// Those that no field here has are always 0.
    pub(crate) const FILES_V4: [&'static str; 12] = [
        "accept_local",
        "accept_redirects",
        "accept_source_route",
        "arp_announce",
        "arp_ignore",
        "arp_notify",
        "forwarding",
        "promote_secondaries",
        "proxy_arp",
        "route_localnet",
        "rp_filter",
        "send_redirects",
    ];
    pub(crate) const FILES_V6: [&'static str; 7] = [
        "accept_dad",
        "accept_ra",
        "accept_redirects",
        "autoconf",
        "disable_ipv6",
        "forwarding",
        "proxy_ndp",
    ];
    /// The one `/proc/sys/net/ipv4/ip_forward` is another name of.
    pub(crate) const FORWARDING_V4: u8 = 7;

    /// The name of the file `file`, counted from 1.
    pub(crate) fn file(v4: bool, file: u8) -> &'static str {
        let files: &[&str] = if v4 { &Self::FILES_V4 } else { &Self::FILES_V6 };
        files[usize::from(file) - 1]
    }

    pub(crate) fn get(&self, v4: bool, file: u8) -> u8 {
        match (v4, Self::file(v4, file)) {
            (true, "arp_notify") => self.arp_notify.into(),
            (true, "forwarding") => self.forwards_v4.into(),
            (true, "promote_secondaries") => self.promotes.into(),
            (true, "route_localnet") => self.route_localnet.into(),
            (true, "rp_filter") => self.rp_filter,
            (false, "disable_ipv6") => self.disable_v6.into(),
            (false, "forwarding") => self.forwards_v6.into(),
            _ => 0,
        }
    }

    /// Sets one; `EINVAL` for what is always 0 and is to be something else.
    pub(crate) fn set(&mut self, v4: bool, file: u8, value: u64) -> Result<(), Errno> {
        let on = value != 0;
        match (v4, Self::file(v4, file)) {
            (true, "arp_notify") => self.arp_notify = on,
            (true, "forwarding") => self.forwards_v4 = on,
            (true, "promote_secondaries") => self.promotes = on,
            (true, "route_localnet") => self.route_localnet = on,
            (true, "rp_filter") => self.rp_filter = u8::try_from(value.min(2)).expect("small"),
            (false, "disable_ipv6") => self.disable_v6 = on,
            (false, "forwarding") => self.forwards_v6 = on,
            _ if on => return Err(Errno::EINVAL),
            _ => {}
        }
        Ok(())
    }

    /// Whether what is set for all interfaces is then set for each.
    pub(crate) fn for_everyone(v4: bool, file: u8) -> bool {
        matches!(Self::file(v4, file), "forwarding" | "disable_ipv6")
    }
}

/// What went through an interface: packets and bytes that came, and that were sent, and how
/// many of each were dropped.
#[derive(Debug, Default)]
pub(crate) struct Stats {
    pub(crate) rx: Cell<(u64, u64)>,
    pub(crate) tx: Cell<(u64, u64)>,
    pub(crate) dropped: Cell<(u64, u64)>,
}

impl Stats {
    /// One of `bytes` was sent, or with `sent` false could not be.
    pub(crate) fn sent(&self, sent: bool, bytes: usize) {
        if sent {
            count(&self.tx, bytes);
        } else {
            let (came, went) = self.dropped.get();
            self.dropped.set((came, went + 1));
        }
    }

    /// One that came was dropped.
    pub(crate) fn refused(&self) {
        let (came, went) = self.dropped.get();
        self.dropped.set((came + 1, went));
    }
}

/// Adds one of `bytes` to a counter.
pub(crate) fn count(counter: &Cell<(u64, u64)>, bytes: usize) {
    let (packets, all) = counter.get();
    counter.set((packets + 1, all + bytes as u64));
}

fn mask_v4(prefix: u8) -> u32 {
    u32::MAX.checked_shl(32 - u32::from(prefix)).unwrap_or(0)
}

/// One interface and its addresses.
#[derive(Debug, Clone)]
pub(crate) struct Interface {
    pub(crate) name: String,
    pub(crate) index: u32,
    pub(crate) up: bool,
    pub(crate) mtu: u32,
    pub(crate) queue: u32,
    pub(crate) mac: Mac,
    /// The hardware address was chosen: a bridge has that of one of its ports otherwise.
    mac_chosen: bool,
    pub(crate) link: Link,
    /// The bridge it is a port of.
    pub(crate) master: Option<u32>,
    pub(crate) conf: Conf,
    pub(crate) stats: Rc<Stats>,
    /// Shared with what was looked up: an interface is copied for every packet.
    pub(crate) addresses: Rc<Vec<Address>>,
}

/// The interface that leads to the host's relay.
pub(crate) const RELAY_INDEX: u32 = 2;

impl Interface {
    /// Whether there was an address in the same network before `own`.
    pub(crate) fn is_secondary(&self, own: &Address) -> bool {
        let mut before = self.addresses.iter().take_while(|known| known.ip != own.ip);
        before.any(|known| known.beside(own))
    }

    pub(super) fn addresses_mut(&mut self) -> &mut Vec<Address> {
        Rc::make_mut(&mut self.addresses)
    }

    fn new(name: &str, index: u32, link: Link) -> Self {
        let loopback = matches!(link, Link::Loopback);
        let tunnel = matches!(&link, Link::Tun(tap) if !tap.ethernet);
        Self {
            name: name.to_owned(),
            index,
            up: false,
            mtu: if loopback { 65_536 } else { 1500 },
            queue: if tunnel { 500 } else { 1000 },
            mac: [0; 6],
            mac_chosen: false,
            link,
            master: None,
            conf: Conf::default(),
            stats: Rc::default(),
            addresses: Rc::default(),
        }
    }

    fn tap(&self) -> Option<&Tap> {
        match &self.link {
            Link::Tun(tap) => Some(tap),
            _ => None,
        }
    }

    pub(crate) fn loopback(&self) -> bool {
        matches!(self.link, Link::Loopback)
    }

    /// The other end of a pair, where there is one, or the interface below.
    pub(crate) fn peer(&self) -> Option<(Rc<NetNs>, u32)> {
        match &self.link {
            Link::Veth(pair, which) => pair.end(1 - which),
            Link::Upper(upper) => upper.lower(),
            _ => None,
        }
    }

    /// Whether what goes over it are Ethernet frames, to addresses that are asked for.
    pub(crate) fn ethernet(&self) -> bool {
        match &self.link {
            Link::Veth(..) | Link::Bridge(_) | Link::Upper(_) => true,
            Link::Tun(tap) => tap.ethernet,
            Link::Loopback | Link::Relay | Link::Dummy => false,
        }
    }

    /// Whether what goes over it has a header of Ethernet for who looks: all but the packets
    /// of a tunnel.
    pub(crate) fn framed(&self) -> bool {
        self.hardware() != ARPHRD_NONE
    }

    /// Whether what it leads to is there: for an end of a pair, that the other end is up. Of a
    /// bridge only the namespace knows.
    pub(crate) fn carrier(&self) -> bool {
        match &self.link {
            Link::Tun(tap) => tap.file().is_some(),
            Link::Veth(..) => self
                .peer()
                .is_some_and(|(ns, index)| ns.with(index, |other| other.up) == Some(true)),
            // That one is not below this one, so this comes to an end.
            Link::Upper(_) => self.peer().is_some_and(|(ns, index)| {
                let lower = ns.device(index);
                lower.is_some_and(|lower| lower.up && ns.carrier(&lower))
            }),
            _ => true,
        }
    }

    pub(crate) fn flags(&self) -> u32 {
        let kind = match self.link {
            Link::Loopback => IFF_LOOPBACK,
            Link::Dummy => IFF_BROADCAST | IFF_NOARP,
            Link::Tun(ref tap) if !tap.ethernet => IFF_POINTOPOINT | IFF_NOARP | IFF_MULTICAST,
            Link::Relay | Link::Veth(..) | Link::Bridge(_) | Link::Tun(_) | Link::Upper(_) => {
                IFF_BROADCAST | IFF_MULTICAST
            }
        };
        let state = match (self.up, self.carrier()) {
            (false, _) => 0,
            (true, false) => IFF_UP,
            (true, true) => IFF_UP | IFF_RUNNING | IFF_LOWER_UP,
        };
        kind | state
    }

    pub(super) fn state(&self) -> u8 {
        match (self.up, self.carrier()) {
            (false, _) => OPER_DOWN,
            (true, false) if !matches!(self.link, Link::Veth(..) | Link::Upper(_)) => OPER_DOWN,
            (true, false) => OPER_LOWER_DOWN,
            // Linux does not say of these that they are up.
            (true, true) if matches!(self.link, Link::Loopback | Link::Dummy | Link::Tun(_)) => {
                OPER_UNKNOWN
            }
            (true, true) => OPER_UP,
        }
    }

    pub(crate) fn hardware(&self) -> u16 {
        match &self.link {
            Link::Loopback => ARPHRD_LOOPBACK,
            Link::Tun(tap) if !tap.ethernet => ARPHRD_NONE,
            _ => ARPHRD_ETHER,
        }
    }

    /// The first IPv4 address, which the requests of `ioctl` are about.
    fn v4(&self) -> Option<(Ipv4Addr, Address)> {
        self.addresses.iter().find_map(|address| match address.ip {
            IpAddr::V4(ip) => Some((ip, *address)),
            IpAddr::V6(_) => None,
        })
    }

    pub(super) fn broadcast_mac(&self) -> [u8; 6] {
        if self.loopback() { [0; 6] } else { [0xff; 6] }
    }

    /// The address of its own an interface has on its link, made from that of its hardware.
    fn own_link_local(&self) -> Option<Address> {
        let has = matches!(
            self.link,
            Link::Veth(..) | Link::Bridge(_) | Link::Dummy | Link::Tun(_) | Link::Upper(_)
        );
        if !has || self.hardware() != ARPHRD_ETHER || self.conf.disable_v6 {
            return None;
        }
        let [a, b, c, d, e, f] = self.mac;
        let id = [a ^ 2, b, c, 0xff, 0xfe, d, e, f];
        let ip = u128::from(0xfe80_u16) << 112 | u128::from(u64::from_be_bytes(id));
        Some(Address::new(IpAddr::V6(ip.into()), 64))
    }

    /// Brings it up or down. Up, the loopback has its addresses, as Linux gives it them, and
    /// what is on a link one of that.
    fn set_up(&mut self, up: bool) {
        if up
            && !self.up
            && let Some(own) = self.own_link_local()
            && !(self.addresses.iter()).any(|known| link_local(known.ip))
        {
            self.addresses_mut().push(own);
        }
        if up && !self.up && self.loopback() {
            for (ip, prefix) in [
                (IpAddr::V4(Ipv4Addr::LOCALHOST), 8),
                (IpAddr::V6(Ipv6Addr::LOCALHOST), 128),
            ] {
                if !self.addresses.iter().any(|known| known.ip == ip) {
                    self.addresses_mut().push(Address::new(ip, prefix));
                }
            }
        }
        // IPv6 addresses go when an interface does down, and IPv4 ones stay.
        if !up {
            self.addresses_mut().retain(|address| address.ip.is_ipv4());
        }
        self.up = up;
    }

    /// The text of a file of `/sys/class/net/<name>`.
    pub(crate) fn attribute(&self, name: &str) -> Option<String> {
        let mac = |mac: [u8; 6]| mac.map(|byte| format!("{byte:02x}")).join(":");
        let id = |id: Option<u32>| id.map_or("-1".to_owned(), |id| id.to_string());
        Some(match name {
            "address" => mac(self.mac),
            "broadcast" => mac(self.broadcast_mac()),
            "carrier" => u8::from(self.up && self.carrier()).to_string(),
            "flags" => format!("{:#x}", self.flags() & 0xffff & !IFF_RUNNING),
            "ifindex" => self.index.to_string(),
            "iflink" => self
                .peer()
                .map_or(self.index, |(_, index)| index)
                .to_string(),
            "mtu" => self.mtu.to_string(),
            "operstate" => match self.state() {
                OPER_UNKNOWN => "unknown",
                OPER_DOWN => "down",
                OPER_LOWER_DOWN => "lowerlayerdown",
                _ => "up",
            }
            .to_owned(),
            "tx_queue_len" => self.queue.to_string(),
            "uevent" => format!("INTERFACE={}\nIFINDEX={}", self.name, self.index),
            "type" => self.hardware().to_string(),
            "tun_flags" => format!("{:#x}", self.tap()?.flags()),
            "owner" => id(self.tap()?.owner.get().0),
            "group" => id(self.tap()?.owner.get().1),
            _ => return None,
        })
    }
}

/// Where a connection or a datagram to an address goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Route {
    /// To a socket of this namespace, from this address when the sender chose none.
    Here(IpAddr),
    /// Over an interface, as packets.
    There(IpAddr),
    /// Out of the machine, through the host's relay.
    Outside,
}

/// What a sender asks of the way to an address.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct Wish {
    /// The address it is bound to.
    pub(crate) from: Option<IpAddr>,
    pub(crate) mark: u32,
    /// The interface it has to leave by.
    pub(crate) device: Option<u32>,
}

/// The way a packet goes: the interface it leaves by, or came in by where it is for this
/// namespace, who is next, and where it is from if nobody chose.
#[derive(Debug, Clone)]
pub(crate) struct Way {
    /// `RTN_*`.
    pub(crate) kind: u8,
    pub(crate) device: u32,
    pub(crate) next: IpAddr,
    pub(crate) source: IpAddr,
    pub(crate) route: fib::Route,
}

impl Way {
    pub(crate) fn here(&self) -> bool {
        self.kind == fib::LOCAL
    }
}

/// Whose a file of `/proc/sys/net/*/conf` is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum ConfOf {
    All,
    Default,
    Device(u32),
}

/// A network namespace: its interfaces, routes and rules. The sockets, ports and abstract Unix names in it are
/// kept by the kernel's tables under its number.
#[derive(Debug)]
pub(crate) struct NetNs {
    pub(crate) ino: u64,
    /// The user namespace it belongs to.
    pub(crate) owner: UserNsRef,
    /// The first and the last group that may have a socket of ICMP messages: none at first.
    pub(crate) ping_groups: Cell<(u32, u32)>,
    devices: RefCell<Vec<Interface>>,
    /// What is on top of them, in whichever namespace.
    uppers: RefCell<Vec<Weak<Upper>>>,
    last_index: Cell<u32>,
    pub(crate) fib: RefCell<Fib>,
    /// By interface and address.
    pub(crate) neighbours: RefCell<BTreeMap<(u32, IpAddr), Neighbour>>,
    /// The tables of nftables. Who runs them holds the ones there were.
    pub(crate) rules: RefCell<Rc<Ruleset>>,
    pub(crate) tracks: track::Table,
    pub(crate) parts: RefCell<Reassembly>,
    /// The numbers other namespaces have here, by which the other end of a pair is told of.
    ids: RefCell<BTreeMap<i32, Weak<NetNs>>>,
    /// What holds for every interface, and what one made later starts with.
    pub(crate) conf_all: Cell<Conf>,
    pub(crate) conf_default: Cell<Conf>,
    /// What all namespaces have together for what programs leave with them, and what this one
    /// has of it for what is set up, and for its rules.
    pub(crate) rooms: Rooms,
    share: RefCell<Share>,
    pub(crate) rules_share: RefCell<Share>,
}

/// The bytes things are counted as: about what they take.
const DEVICE_BYTES: usize = 1024;
pub(crate) const ENTRY_BYTES: usize = 128;

impl NetNs {
    /// The namespace there is from boot.
    pub(crate) fn boot() -> Rc<Self> {
        let ns = Self::made(NsKind::Net.boot_ino(), UserNsRef::BOOT, Rooms::default());
        let mut relay = Interface::new("eth0", RELAY_INDEX, Link::Relay);
        relay.mac = [0x52, 0x54, 0x00, 0x12, 0x34, 0x56];
        relay.addresses = Rc::new(vec![
            Address::new(IpAddr::V4(RELAY_V4), 24),
            Address::new(IpAddr::V6(RELAY_V6), 64),
        ]);
        {
            let mut devices = ns.devices.borrow_mut();
            devices.push(relay);
            for device in devices.iter_mut() {
                // `set_up` is for what a program does; the relay keeps both its addresses.
                device.set_up(true);
            }
        }
        ns.last_index.set(RELAY_INDEX);
        ns.follow(RELAY_INDEX);
        for next in [IpAddr::V4(RELAY_NEXT_V4), IpAddr::V6(RELAY_NEXT_V6)] {
            let default = fib::Route {
                table: TABLE_MAIN,
                to: Prefix::all(next.is_ipv4()),
                kind: fib::UNICAST,
                protocol: fib::PROTO_BOOT,
                scope: fib::SCOPE_UNIVERSE,
                metric: if next.is_ipv4() { 0 } else { 1024 },
                hop: Some(Hop {
                    device: RELAY_INDEX,
                    via: Some(next),
                    onlink: false,
                }),
                source: None,
                mtu: None,
            };
            let added = ns.fib.borrow_mut().add(default, true, false, false);
            added.expect("the table was empty");
        }
        ns
    }

    /// A new namespace, with a loopback that is down.
    pub(crate) fn made(ino: u64, owner: UserNsRef, rooms: Rooms) -> Rc<Self> {
        Rc::new(Self {
            ino,
            owner,
            ping_groups: Cell::new((1, 0)),
            devices: RefCell::new(vec![Interface::new("lo", 1, Link::Loopback)]),
            uppers: RefCell::default(),
            last_index: Cell::new(1),
            fib: RefCell::default(),
            neighbours: RefCell::default(),
            rules: RefCell::default(),
            tracks: track::Table::within(&rooms.tables),
            parts: RefCell::default(),
            ids: RefCell::default(),
            conf_all: Cell::default(),
            conf_default: Cell::default(),
            share: RefCell::new(rooms.tables.share()),
            rules_share: RefCell::new(rooms.tables.share()),
            rooms,
        })
    }

    /// Whether there is room for `more` bytes of interfaces, addresses, routes, neighbours and
    /// the like, besides those there are.
    pub(crate) fn room_for(&self, more: usize) -> bool {
        let devices = self.devices.borrow();
        let of_device = |device: &Interface| {
            let learned = match &device.link {
                Link::Bridge(bridge) => bridge.known.borrow().len(),
                _ => 0,
            };
            DEVICE_BYTES + (device.addresses.len() + learned) * ENTRY_BYTES
        };
        let fib = self.fib.borrow();
        let entries = fib.routes.len()
            + 2 * fib.rules.len()
            + self.neighbours.borrow().len()
            + self.ids.borrow().len();
        let all = devices.iter().map(of_device).sum::<usize>() + entries * ENTRY_BYTES;
        self.share.borrow_mut().fit(all + more)
    }

    /// The ports of a bridge.
    pub(crate) fn ports(&self, bridge: u32) -> Vec<Interface> {
        // An end of a pair whose other end is gone is none.
        let there = |port: &Interface| {
            !matches!(port.link, Link::Veth(..) | Link::Upper(_)) || port.peer().is_some()
        };
        let devices = self.devices.borrow();
        let ports = devices.iter().filter(|port| port.master == Some(bridge));
        ports.filter(|port| there(port)).cloned().collect()
    }

    /// What it takes to find a packet's way here, in steps.
    pub(crate) fn steps(&self) -> usize {
        let fib = self.fib.borrow();
        (self.devices.borrow().len() + fib.routes.len()) / 16 + fib.rules.len()
    }

    pub(crate) fn is_boot(&self) -> bool {
        self.ino == NsKind::Net.boot_ino()
    }

    /// The interfaces there are now. An end of a pair goes with the namespace of the other.
    pub(crate) fn interfaces(&self) -> Vec<Interface> {
        let gone = |device: &Interface| {
            matches!(device.link, Link::Veth(..) | Link::Upper(_)) && device.peer().is_none()
        };
        let all = self.devices.borrow().clone();
        if all.iter().any(gone) {
            self.devices.borrow_mut().retain(|device| !gone(device));
            for device in all.iter().filter(|device| gone(device)) {
                self.follow(device.index);
            }
        }
        all.into_iter().filter(|device| !gone(device)).collect()
    }

    /// The interface numbered `index`.
    pub(crate) fn device(&self, index: u32) -> Option<Interface> {
        self.with(index, Interface::clone)
    }

    pub(crate) fn device_named(&self, name: &str) -> Option<Interface> {
        let devices = self.devices.borrow();
        devices.iter().find(|device| device.name == name).cloned()
    }

    /// Whether what an interface leads to is there: a bridge, whether a port of it is.
    pub(crate) fn carrier(&self, device: &Interface) -> bool {
        match device.link {
            Link::Bridge(_) => (self.devices.borrow().iter())
                .any(|port| port.master == Some(device.index) && port.up && port.carrier()),
            _ => device.carrier(),
        }
    }

    /// The flags and the state of an interface, of which a bridge has those of its ports.
    pub(crate) fn flags(&self, device: &Interface) -> u32 {
        match device.link {
            Link::Bridge(_) if !self.carrier(device) => {
                device.flags() & !(IFF_RUNNING | IFF_LOWER_UP)
            }
            _ => device.flags(),
        }
    }

    pub(super) fn state(&self, device: &Interface) -> u8 {
        match device.link {
            Link::Bridge(_) if !self.carrier(device) => OPER_DOWN,
            _ => device.state(),
        }
    }

    /// The table `local`, as it is told.
    pub(super) fn local_routes(&self) -> Vec<fib::Route> {
        let devices = self.interfaces();
        let up = devices.iter().filter(|device| device.up);
        let owns = up.flat_map(|device| device.addresses.iter().map(move |own| (device, own)));
        let mut all = Vec::new();
        for (device, own) in owns {
            all.extend(self.local(own.ip));
            let IpAddr::V4(ip) = own.ip else { continue };
            if device.loopback() {
                all.extend(self.local(own.ip).map(|route| fib::Route {
                    to: Prefix::of(own.ip, own.prefix),
                    ..route
                }));
            }
            let last = Ipv4Addr::from(u32::from(ip) | !mask_v4(own.prefix));
            let last = self.local(last.into());
            all.extend(last.filter(|route| route.kind == fib::BROADCAST));
        }
        for route in all.iter_mut().filter(|route| route.kind == fib::BROADCAST) {
            route.scope = fib::SCOPE_LINK;
        }
        all
    }

    /// Has the routes go by what became of an interface: those to the networks of its
    /// addresses are there while it is up, and none leads out of one that is down.
    pub(super) fn follow(&self, index: u32) {
        let device = self.device(index).filter(|device| device.up);
        let mut fib = self.fib.borrow_mut();
        let Some(device) = device else {
            fib.forget(index);
            (self.neighbours.borrow_mut()).retain(|(of, _), _| *of != index);
            return;
        };
        fib.routes.retain(|route| {
            route.protocol != fib::PROTO_KERNEL || route.hop.is_none_or(|hop| hop.device != index)
        });
        if device.loopback() {
            return;
        }
        for own in device.addresses.iter().filter(|own| !own.no_route) {
            let v4 = own.ip.is_ipv4();
            if own.prefix == if v4 { 32 } else { 128 } {
                continue;
            }
            let route = fib::Route {
                table: TABLE_MAIN,
                to: Prefix::of(own.ip, own.prefix),
                kind: fib::UNICAST,
                protocol: fib::PROTO_KERNEL,
                scope: if v4 {
                    fib::SCOPE_LINK
                } else {
                    fib::SCOPE_UNIVERSE
                },
                metric: if v4 { 0 } else { 256 },
                hop: Some(Hop {
                    device: index,
                    via: None,
                    onlink: false,
                }),
                source: v4.then_some(own.ip),
                mtu: None,
            };
            // A second address of one network shares the route of the first.
            let _ = fib.add(route, true, false, true);
        }
    }

    fn with<T>(&self, index: u32, read: impl FnOnce(&Interface) -> T) -> Option<T> {
        let devices = self.devices.borrow();
        devices
            .iter()
            .find(|device| device.index == index)
            .map(read)
    }

    pub(super) fn change<T>(
        &self,
        index: u32,
        change: impl FnOnce(&mut Interface) -> T,
    ) -> Result<T, Errno> {
        let mut devices = self.devices.borrow_mut();
        let device = devices.iter_mut().find(|device| device.index == index);
        device.map(change).ok_or(Errno::ENODEV)
    }

    /// What the table `local` has for an address: one of an interface that is up, any of the
    /// loopback's network, or the one that means all of a network.
    fn local(&self, ip: IpAddr) -> Option<fib::Route> {
        let devices = self.devices.borrow();
        let up = devices.iter().filter(|device| device.up);
        let mut all = up.flat_map(|device| device.addresses.iter().map(move |own| (device, own)));
        let (device, own, kind) = all.find_map(|(device, own)| {
            let whole = device.loopback() && ip.is_ipv4() && own.reaches(ip);
            if own.ip == ip || whole {
                return Some((device, own, fib::LOCAL));
            }
            let (IpAddr::V4(at), IpAddr::V4(to)) = (own.ip, ip) else {
                return None;
            };
            let last = Ipv4Addr::from(u32::from(at) | !mask_v4(own.prefix));
            (own.prefix < 31 && last == to).then_some((device, own, fib::BROADCAST))
        })?;
        Some(fib::Route {
            table: TABLE_LOCAL,
            to: Prefix::of(ip, if ip.is_ipv4() { 32 } else { 128 }),
            kind,
            protocol: fib::PROTO_KERNEL,
            scope: fib::SCOPE_HOST,
            metric: 0,
            hop: Some(Hop {
                device: device.index,
                via: None,
                onlink: false,
            }),
            source: Some(if kind == fib::LOCAL { ip } else { own.ip }),
            mtu: None,
        })
    }

    /// `RTN_*` of an address, of the interface `device` if one is given.
    pub(crate) fn address_type(&self, ip: IpAddr, device: Option<u32>) -> u8 {
        if ip.is_multicast() {
            return fib::MULTICAST;
        }
        if ip == IpAddr::V4(Ipv4Addr::BROADCAST) {
            return fib::BROADCAST;
        }
        self.local(ip)
            .filter(|route| device.is_none() || route.hop.map(|hop| hop.device) == device)
            .map_or(fib::UNICAST, |route| route.kind)
    }

    /// The address what leaves by the interface `index` for `next` comes from, where nobody
    /// chose one: of its own the one in the network of `next`, or the first, and with none of
    /// its own that of another.
    pub(crate) fn source_for(&self, index: u32, next: IpAddr) -> Option<IpAddr> {
        let devices = self.devices.borrow();
        let fits = |own: &&Address| own.ip.is_ipv4() == next.is_ipv4();
        let near = link_local(next);
        let own = devices.iter().find(|device| device.index == index)?;
        let mut all: Vec<Address> = own.addresses.iter().filter(fits).copied().collect();
        // One that means something only on the link is for what is there.
        all.sort_by_key(|one| (link_local(one.ip) != near, !one.reaches(next)));
        let others = || {
            let up = devices.iter().filter(|device| device.up);
            up.flat_map(|device| device.addresses.iter())
                .filter(fits)
                .find(|one| one.scope == SCOPE_UNIVERSE)
                .map(|one| one.ip)
        };
        all.first().map(|one| one.ip).or_else(others)
    }

    /// The way from here to an address.
    ///
    /// # Errors
    /// `ENETUNREACH` with no route, or what the one there is says.
    pub(crate) fn way(&self, flow: &Flow<'_>) -> Result<Way, Errno> {
        let output = flow.output;
        let route = match output {
            // All of a link, or a place on it, is there where the sender says it is.
            Some((index, _))
                if flow.to == IpAddr::V4(Ipv4Addr::BROADCAST)
                    || flow.to.is_multicast()
                    || link_local(flow.to) && self.local(flow.to).is_none() =>
            {
                fib::Route::direct(flow.to, index)
            }
            _ => {
                let found = self.fib.borrow().lookup(flow, |ip| self.local(ip));
                match (found, output) {
                    // Without a route, what has to leave by an interface goes there directly.
                    (Err(Errno::ENETUNREACH), Some((index, _))) => {
                        fib::Route::direct(flow.to, index)
                    }
                    (found, _) => found?,
                }
            }
        };
        let hop = route.hop.ok_or(Errno::ENETUNREACH)?;
        let next = hop.via.unwrap_or(flow.to);
        let source = route.source.or_else(|| self.source_for(hop.device, next));
        let any = if flow.to.is_ipv4() {
            IpAddr::V4(Ipv4Addr::UNSPECIFIED)
        } else {
            IpAddr::V6(Ipv6Addr::UNSPECIFIED)
        };
        Ok(Way {
            kind: route.kind,
            device: hop.device,
            next,
            source: source.unwrap_or(any),
            route,
        })
    }

    /// Where a socket here reaches `dest`.
    ///
    /// # Errors
    /// `ENETUNREACH` with no interface that leads there, and what a route says that refuses.
    pub(crate) fn route(&self, dest: IpAddr, wish: Wish) -> Result<Route, Errno> {
        // An end of a pair whose other end is gone leads nowhere.
        self.interfaces();
        let name = wish.device.and_then(|index| self.device(index));
        let way = self.way(&Flow {
            to: dest,
            from: wish.from,
            mark: wish.mark,
            input: None,
            output: name
                .as_ref()
                .map(|device| (device.index, device.name.as_str())),
        })?;
        if way.here() {
            // What is sent to an address of one's own goes over the loopback.
            let source = match dest {
                IpAddr::V4(ip) if ip.is_loopback() => IpAddr::V4(Ipv4Addr::LOCALHOST),
                ip => ip,
            };
            return match self.with(1, |lo| lo.up) {
                Some(true) => Ok(Route::Here(source)),
                _ => Err(Errno::ENETUNREACH),
            };
        }
        if way.route.hop.is_some() && way.source.is_unspecified() {
            return Err(Errno::EADDRNOTAVAIL);
        }
        match self.with(way.device, |device| matches!(device.link, Link::Relay)) {
            Some(true) => Ok(Route::Outside),
            _ => Ok(Route::There(way.source)),
        }
    }

    /// Whether `ip` is an address a socket here may have: of an interface, or any of the
    /// loopback's network.
    pub(crate) fn has(&self, ip: IpAddr) -> bool {
        let devices = self.devices.borrow();
        devices
            .iter()
            .flat_map(|device| device.addresses.iter().map(move |own| (device, own)))
            .any(|(device, own)| {
                own.ip == ip || device.loopback() && ip.is_ipv4() && own.reaches(ip)
            })
    }

    /// Brings an interface up or down.
    pub(super) fn bring(&self, index: u32, up: bool) -> Result<(), Errno> {
        self.change(index, |device| device.set_up(up))?;
        self.follow(index);
        Ok(())
    }

    /// Gives an interface a hardware address, or with none that of the first of its ports, to
    /// a bridge for which none was chosen.
    pub(super) fn set_mac(&self, index: u32, mac: Option<Mac>) -> Result<(), Errno> {
        let least = {
            let devices = self.devices.borrow();
            let ports = devices.iter().filter(|port| port.master == Some(index));
            ports.map(|port| port.mac).min()
        };
        self.change(index, |device| {
            match mac {
                Some(mac) => (device.mac, device.mac_chosen) = (mac, true),
                None if device.mac_chosen => return,
                None => device.mac = least.unwrap_or(device.mac),
            }
            // The address it has on the link goes with it, until it is brought up.
            if !device.up {
                (device.addresses_mut()).retain(|own| !link_local(own.ip));
            }
        })
    }

    /// Puts an interface in a bridge, or takes it out of the one it is in.
    pub(super) fn set_master(&self, index: u32, master: Option<u32>) -> Result<(), Errno> {
        if let Some(master) = master.filter(|master| *master != 0) {
            let bridge = self.device(master).ok_or(Errno::ENODEV)?;
            let port = self.device(index).ok_or(Errno::ENODEV)?;
            if !matches!(bridge.link, Link::Bridge(_)) {
                return Err(Errno::EOPNOTSUPP);
            }
            // A bridge in a bridge would be a loop.
            if matches!(port.link, Link::Bridge(_)) {
                return Err(Errno::ELOOP);
            }
            if port.hardware() != ARPHRD_ETHER || matches!(port.link, Link::Relay | Link::Dummy) {
                return Err(Errno::EINVAL);
            }
            let macvlan = |upper: &Upper| matches!(upper.kind, UpperKind::Macvlan(_));
            if self.uppers(index).iter().any(|(upper, ..)| macvlan(upper)) {
                return Err(Errno::EBUSY);
            }
        }
        let master = master.filter(|master| *master != 0);
        let was = self.change(index, |device| {
            std::mem::replace(&mut device.master, master)
        })?;
        for bridge in [was, master].into_iter().flatten() {
            if let Some(Link::Bridge(learned)) = self.with(bridge, |device| device.link.clone()) {
                learned
                    .known
                    .borrow_mut()
                    .retain(|_, (port, _)| *port != index);
                self.set_mac(bridge, None)?;
            }
        }
        Ok(())
    }

    /// The number another namespace has here, if it has one.
    pub(super) fn known_id(&self, of: &Rc<Self>) -> Option<i32> {
        let ids = self.ids.borrow();
        let found = ids
            .iter()
            .find(|(_, known)| known.as_ptr() == Rc::as_ptr(of));
        found.map(|(id, _)| *id)
    }

    /// The number another namespace has here, which it gets now if it had none.
    pub(super) fn id_of(&self, of: &Rc<Self>) -> i32 {
        if let Some(id) = self.known_id(of) {
            return id;
        }
        let mut ids = self.ids.borrow_mut();
        ids.retain(|_, known| known.strong_count() > 0);
        let id = (0..)
            .find(|id| !ids.contains_key(id))
            .expect("a free number");
        ids.insert(id, Rc::downgrade(of));
        id
    }

    /// Gives another namespace the number `id`, or with a negative one a free one.
    pub(super) fn name_id(&self, of: &Rc<Self>, id: i32) -> Result<(), Errno> {
        if self.known_id(of).is_some() {
            return Err(Errno::EEXIST);
        }
        if !self.room_for(ENTRY_BYTES) {
            return Err(Errno::ENOMEM);
        }
        if id < 0 {
            self.id_of(of);
            return Ok(());
        }
        let mut ids = self.ids.borrow_mut();
        ids.retain(|_, known| known.strong_count() > 0);
        if ids.contains_key(&id) {
            return Err(Errno::ENOSPC);
        }
        ids.insert(id, Rc::downgrade(of));
        Ok(())
    }

    pub(super) fn all_ids(&self) -> Vec<i32> {
        let ids = self.ids.borrow();
        let live = ids.iter().filter(|(_, known)| known.strong_count() > 0);
        live.map(|(id, _)| *id).collect()
    }

    /// Sets what `/proc/sys/net/*/conf` has for all interfaces, for those to come, or for one.
    pub(crate) fn configure(
        &self,
        of: ConfOf,
        change: impl Fn(&mut Conf),
        everyone: bool,
    ) -> Result<(), Errno> {
        let without = |ns: &Self| -> Vec<(u32, bool)> {
            let devices = ns.devices.borrow();
            let all = devices.iter();
            all.map(|device| (device.index, device.conf.disable_v6))
                .collect()
        };
        let before = without(self);
        let cell = |cell: &Cell<Conf>| {
            let mut conf = cell.get();
            change(&mut conf);
            cell.set(conf);
        };
        match of {
            ConfOf::All => {
                cell(&self.conf_all);
                // Some say by it what every interface is to have, now and later.
                if everyone {
                    cell(&self.conf_default);
                    for device in self.devices.borrow_mut().iter_mut() {
                        change(&mut device.conf);
                    }
                }
            }
            ConfOf::Default => cell(&self.conf_default),
            ConfOf::Device(index) => self.change(index, |device| change(&mut device.conf))?,
        }
        // Without IPv6 an interface has no address of it, and with it again one on the link.
        let now = without(self);
        for (index, _) in now.into_iter().filter(|one| !before.contains(one)) {
            self.change(index, |device| {
                if device.conf.disable_v6 {
                    (device.addresses_mut()).retain(|own| own.ip.is_ipv4());
                } else if device.up
                    && let Some(own) = device.own_link_local()
                    && !(device.addresses.iter()).any(|own| own.ip.is_ipv6())
                {
                    device.addresses_mut().push(own);
                }
            })?;
            self.follow(index);
        }
        Ok(())
    }

    pub(crate) fn conf_of(&self, of: ConfOf) -> Option<Conf> {
        match of {
            ConfOf::All => Some(self.conf_all.get()),
            ConfOf::Default => Some(self.conf_default.get()),
            ConfOf::Device(index) => self.with(index, |device| device.conf),
        }
    }

    /// Adds an interface, with the name asked for or the first free one that begins with
    /// `prefix`.
    pub(crate) fn add(&self, name: Option<&str>, prefix: &str, link: Link) -> Result<u32, Errno> {
        let taken = |name: &str| {
            let devices = self.devices.borrow();
            devices.iter().any(|device| device.name == name)
        };
        if self.devices.borrow().len() >= DEVICES_MAX {
            return Err(Errno::ENOSPC);
        }
        if !self.room_for(DEVICE_BYTES) {
            return Err(Errno::ENOMEM);
        }
        let name = match name {
            Some(name) if taken(name) => return Err(Errno::EEXIST),
            Some(name) => name.to_owned(),
            None => (0..)
                .map(|number: u32| format!("{prefix}{number}"))
                .find(|name| !taken(name))
                .expect("a free number"),
        };
        let index = self.last_index.get() + 1;
        self.last_index.set(index);
        let mut made = Interface::new(&name, index, link);
        made.conf = self.conf_default.get();
        // Locally administered, and its own in every namespace.
        let [ns, index_bytes] = [self.ino.to_le_bytes(), u64::from(index).to_le_bytes()];
        made.mac = [
            0x02,
            ns[1],
            ns[0],
            index_bytes[2],
            index_bytes[1],
            index_bytes[0],
        ];
        self.devices.borrow_mut().push(made);
        Ok(index)
    }

    /// Takes an interface away, and the other end of a pair with it.
    pub(crate) fn remove(&self, index: u32) -> Result<(), Errno> {
        let link = self
            .with(index, |device| device.link.clone())
            .ok_or(Errno::ENODEV)?;
        if matches!(link, Link::Loopback | Link::Relay) {
            return Err(Errno::EOPNOTSUPP);
        }
        if let Link::Veth(pair, which) = link
            && let Some((ns, other)) = pair.end(1 - which)
        {
            ns.drop_device(other);
        }
        self.drop_device(index);
        Ok(())
    }

    /// Whether any interface here has others on top of it.
    pub(crate) fn has_uppers(&self) -> bool {
        !self.uppers.borrow().is_empty()
    }

    /// The interfaces on top of the one numbered `index`, each with the namespace it is in.
    pub(crate) fn uppers(&self, index: u32) -> Vec<(Rc<Upper>, Rc<Self>, Interface)> {
        let all: Vec<_> = {
            let uppers = self.uppers.borrow();
            let all = uppers.iter().filter_map(Weak::upgrade);
            all.filter(|upper| upper.is_on(index)).collect()
        };
        let place = |upper: Rc<Upper>| {
            let (ns, own) = upper.place()?;
            let device = ns.device(own)?;
            Some((upper, ns, device))
        };
        all.into_iter().filter_map(place).collect()
    }

    /// Adds the interface `upper` to `home`, on top of one of this namespace.
    pub(super) fn add_upper(
        &self,
        home: &Rc<Self>,
        name: Option<&str>,
        upper: &Rc<Upper>,
        lower: &Interface,
    ) -> Result<u32, Errno> {
        let vlan = matches!(upper.kind, UpperKind::Vlan(_));
        let prefix = if vlan { "vlan" } else { "macvlan" };
        let index = home.add(name, prefix, Link::Upper(Rc::clone(upper)))?;
        upper.put(home, index);
        home.change(index, |device| {
            device.mtu = lower.mtu;
            // A VLAN is the same machine on the link.
            if vlan {
                device.mac = lower.mac;
            }
        })?;
        let mut uppers = self.uppers.borrow_mut();
        uppers.retain(|known| known.strong_count() > 0);
        uppers.push(Rc::downgrade(upper));
        Ok(index)
    }

    /// Takes away what is on top of an interface that goes.
    fn drop_uppers(&self, index: u32) {
        for (_, ns, upper) in self.uppers(index) {
            ns.drop_device(upper.index);
        }
    }

    fn drop_device(&self, index: u32) {
        self.drop_uppers(index);
        let _ = self.set_master(index, None);
        let mut devices = self.devices.borrow_mut();
        devices.retain(|device| device.index != index);
        (self.uppers.borrow_mut()).retain(|known| known.strong_count() > 0);
        for port in devices.iter_mut().filter(|port| port.master == Some(index)) {
            port.master = None;
        }
        drop(devices);
        self.follow(index);
    }

    /// Moves an interface to the namespace `to`: down, and without its addresses.
    pub(super) fn move_to(&self, index: u32, to: &Rc<Self>) -> Result<u32, Errno> {
        if std::ptr::eq(self, Rc::as_ptr(to)) {
            return Ok(index);
        }
        let (name, link) = self
            .with(index, |device| (device.name.clone(), device.link.clone()))
            .ok_or(Errno::ENODEV)?;
        // The loopback stays where it is, and so do a bridge and what leads to the host.
        if matches!(link, Link::Loopback | Link::Relay | Link::Bridge(_)) {
            return Err(Errno::EINVAL);
        }
        if to.devices.borrow().iter().any(|device| device.name == name) {
            return Err(Errno::EEXIST);
        }
        if to.devices.borrow().len() >= DEVICES_MAX {
            return Err(Errno::ENOSPC);
        }
        if !to.room_for(DEVICE_BYTES) {
            return Err(Errno::ENOMEM);
        }
        self.set_master(index, None)?;
        self.drop_uppers(index);
        let mut devices = self.devices.borrow_mut();
        let at = devices.iter().position(|device| device.index == index);
        let mut device = devices.remove(at.expect("it was found"));
        drop(devices);
        self.follow(index);
        device.set_up(false);
        device.addresses = Rc::default();
        // It keeps its index where that is free.
        let taken = to.devices.borrow().iter().any(|other| other.index == index);
        if taken {
            device.index = to.last_index.get() + 1;
        }
        to.last_index.set(to.last_index.get().max(device.index));
        if let Link::Veth(pair, which) = &device.link {
            pair.put(*which, to, device.index);
        }
        if let Link::Upper(upper) = &device.link {
            upper.put(to, device.index);
        }
        if let Link::Tun(tap) = &device.link
            && let Some(file) = tap.file()
        {
            file.borrow_mut().at = Some((Rc::downgrade(to), device.index));
        }
        let now = device.index;
        to.devices.borrow_mut().push(device);
        Ok(now)
    }
}

/// Whether an interface may be called `name`, as Linux `dev_valid_name`.
pub(crate) fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= NAME_MAX
        && name != "."
        && name != ".."
        && !name.contains(|c: char| c == '/' || c == ':' || c.is_ascii_whitespace())
}

// ---- `ioctl` -------------------------------------------------------------------------------

/// Bytes of `struct ifreq`: a name of 16 and a union of 24.
pub(crate) const IFREQ: usize = 40;
const NAME: usize = 16;

const SIOCGIFNAME: u32 = 0x8910;
const SIOCGIFCONF: u32 = 0x8912;
const SIOCGIFFLAGS: u32 = 0x8913;
const SIOCGIFADDR: u32 = 0x8915;
const SIOCGIFBRDADDR: u32 = 0x8919;
const SIOCGIFNETMASK: u32 = 0x891b;
const SIOCGIFMTU: u32 = 0x8921;
const SIOCGIFHWADDR: u32 = 0x8927;
const SIOCGIFINDEX: u32 = 0x8933;
const SIOCGIFTXQLEN: u32 = 0x8942;
const SIOCSIFFLAGS: u32 = 0x8914;
const SIOCSIFADDR: u32 = 0x8916;
const SIOCSIFNETMASK: u32 = 0x891c;
const SIOCSIFMTU: u32 = 0x8922;
const SIOCSIFTXQLEN: u32 = 0x8943;

fn ifreq(interface: &Interface, value: &[u8]) -> [u8; IFREQ] {
    let mut out = [0; IFREQ];
    out[..interface.name.len()].copy_from_slice(interface.name.as_bytes());
    out[NAME..NAME + value.len()].copy_from_slice(value);
    out
}

/// A `sockaddr_in` without a port, as the union of an `ifreq` holds an address.
fn sockaddr_in(ip: Ipv4Addr) -> [u8; 8] {
    let family = u16::try_from(socket::AF_INET)
        .expect("a family")
        .to_le_bytes();
    let ip = ip.octets();
    [family[0], family[1], 0, 0, ip[0], ip[1], ip[2], ip[3]]
}

/// A `SIOCGIF` or `SIOCSIF` request of `ioctl` about the interface of `ns` called `name`, or
/// for `SIOCGIFNAME` numbered `value`: what it writes, which is one `ifreq`, or for
/// `SIOCGIFCONF` one for every interface that is up with its IPv4 address, and nothing for a
/// request that sets something. `value` is what that one sets: the first word of the union, or
/// the IPv4 address in it as it lies in memory.
///
/// # Errors
/// `ENODEV` for an interface there is not, `EADDRNOTAVAIL` for the address of one that has
/// none, `EPERM` for a change when not `able`, and `ENOTTY` for a request that is none of
/// these.
pub(crate) fn request(
    ns: &NetNs,
    request: u32,
    name: &[u8],
    value: u32,
    able: bool,
) -> Result<Vec<u8>, Errno> {
    let interfaces = ns.interfaces();
    if request == SIOCGIFCONF {
        return Ok(interfaces
            .iter()
            .filter_map(|interface| Some(ifreq(interface, &sockaddr_in(interface.v4()?.0))))
            .flatten()
            .collect());
    }
    let sets = [
        SIOCSIFFLAGS,
        SIOCSIFADDR,
        SIOCSIFNETMASK,
        SIOCSIFMTU,
        SIOCSIFTXQLEN,
    ]
    .contains(&request);
    let known = [
        SIOCGIFNAME,
        SIOCGIFFLAGS,
        SIOCGIFADDR,
        SIOCGIFBRDADDR,
        SIOCGIFNETMASK,
        SIOCGIFMTU,
        SIOCGIFHWADDR,
        SIOCGIFINDEX,
        SIOCGIFTXQLEN,
    ];
    if !sets && !known.contains(&request) {
        return Err(Errno::ENOTTY);
    }
    if sets && !able {
        return Err(Errno::EPERM);
    }
    let interface = if request == SIOCGIFNAME {
        interfaces.iter().find(|interface| interface.index == value)
    } else {
        interfaces
            .iter()
            .find(|interface| interface.name.as_bytes() == name)
    };
    let interface = interface.ok_or(Errno::ENODEV)?;
    if sets {
        set(ns, interface, request, value)?;
        return Ok(Vec::new());
    }
    let address = || interface.v4().ok_or(Errno::EADDRNOTAVAIL);
    let value: Vec<u8> = match request {
        SIOCGIFNAME | SIOCGIFINDEX => interface.index.to_le_bytes().to_vec(),
        // The sixteen bits `ifr_flags` holds: the rest are for a routing socket to tell.
        SIOCGIFFLAGS => (interface.flags() & 0xffff).to_le_bytes()[..2].to_vec(),
        SIOCGIFADDR => sockaddr_in(address()?.0).to_vec(),
        SIOCGIFBRDADDR => {
            sockaddr_in(address()?.1.broadcast.unwrap_or(Ipv4Addr::UNSPECIFIED)).to_vec()
        }
        SIOCGIFNETMASK => sockaddr_in(Ipv4Addr::from(mask_v4(address()?.1.prefix))).to_vec(),
        SIOCGIFMTU => interface.mtu.to_le_bytes().to_vec(),
        SIOCGIFTXQLEN => interface.queue.to_le_bytes().to_vec(),
        _ => [&interface.hardware().to_le_bytes()[..], &interface.mac].concat(),
    };
    Ok(ifreq(interface, &value).to_vec())
}

/// What a `SIOCSIF` request sets.
fn set(ns: &NetNs, interface: &Interface, request: u32, value: u32) -> Result<(), Errno> {
    let ip = Ipv4Addr::from(value.to_le_bytes());
    let index = interface.index;
    if matches!(interface.link, Link::Relay) && matches!(request, SIOCSIFADDR | SIOCSIFNETMASK) {
        return Err(Errno::EOPNOTSUPP);
    }
    match request {
        SIOCSIFFLAGS => ns.bring(index, value & IFF_UP != 0),
        SIOCSIFMTU => set_mtu(ns, index, value),
        SIOCSIFTXQLEN => ns.change(index, |device| device.queue = value),
        // An address set this way takes the place of the first, with the prefix of its class.
        SIOCSIFADDR => {
            let prefix = match ip.octets()[0] {
                0..=127 => 8,
                128..=191 => 16,
                _ => 24,
            };
            ns.change(index, |device| {
                let first = device.v4().map(|(_, first)| first);
                (device.addresses_mut()).retain(|known| Some(*known) != first);
                if !ip.is_unspecified() {
                    device
                        .addresses_mut()
                        .insert(0, Address::new(IpAddr::V4(ip), prefix));
                }
            })?;
            ns.follow(index);
            Ok(())
        }
        _ => {
            let (own, first) = interface.v4().ok_or(Errno::EADDRNOTAVAIL)?;
            let ones = u32::from(ip).leading_ones();
            if u32::from(ip).count_ones() != ones {
                return Err(Errno::EINVAL);
            }
            let prefix = u8::try_from(ones).expect("at most 32");
            ns.change(index, |device| {
                for known in (device.addresses_mut().iter_mut()).filter(|known| **known == first) {
                    *known = Address::new(IpAddr::V4(own), prefix);
                }
            })?;
            ns.follow(index);
            Ok(())
        }
    }
}

/// `SIOCSIFHWADDR`: gives an interface the hardware address of a `sockaddr`.
///
/// # Errors
/// `EINVAL` for one of another kind or that is no address of one interface, and `EOPNOTSUPP`
/// for an interface that keeps its own.
pub(crate) fn set_mac_by_request(
    ns: &NetNs,
    device: &Interface,
    family: u16,
    mac: Mac,
) -> Result<(), Errno> {
    if device.hardware() != ARPHRD_ETHER || matches!(device.link, Link::Relay) {
        return Err(Errno::EOPNOTSUPP);
    }
    if family != device.hardware() || mac[0] & 1 != 0 || mac == [0; 6] {
        return Err(Errno::EINVAL);
    }
    ns.set_mac(device.index, Some(mac))
}

/// Sets an MTU: an IPv4 packet has to fit, and no more than a device takes.
pub(super) fn set_mtu(ns: &NetNs, index: u32, mtu: u32) -> Result<(), Errno> {
    ns.change(index, |device| {
        let most = if device.loopback() {
            u32::MAX >> 1
        } else {
            65_535
        };
        if !(68..=most).contains(&mtu) {
            return Err(Errno::EINVAL);
        }
        device.mtu = mtu;
        Ok(())
    })?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_ioctl_reads_one_thing_of_an_interface_by_its_name() {
        let request =
            |kind: u32, name: &str| super::request(&NetNs::boot(), kind, name.as_bytes(), 0, false);
        let flags = request(SIOCGIFFLAGS, "lo").expect("lo");
        assert_eq!(u16::from_le_bytes([flags[16], flags[17]]), 0x49);
        let address = request(SIOCGIFADDR, "eth0").expect("eth0");
        assert_eq!(address[16..24], [2, 0, 0, 0, 10, 0, 2, 15]);
        let mask = request(SIOCGIFNETMASK, "eth0").expect("eth0");
        assert_eq!(mask[20..24], [255, 255, 255, 0]);
        let hardware = request(SIOCGIFHWADDR, "eth0").expect("eth0");
        assert_eq!(hardware[16..24], [1, 0, 0x52, 0x54, 0x00, 0x12, 0x34, 0x56]);
        assert_eq!(request(SIOCGIFINDEX, "eth0").expect("eth0")[16], 2);
        assert_eq!(request(SIOCGIFMTU, "nothing"), Err(Errno::ENODEV));
        assert_eq!(request(0x8970, "lo"), Err(Errno::ENOTTY));
        let by_index = super::request(&NetNs::boot(), SIOCGIFNAME, b"", 1, false).expect("index 1");
        assert_eq!(by_index[..3], *b"lo\0");
        let all = request(SIOCGIFCONF, "").expect("every interface");
        assert_eq!(all.len(), 2 * IFREQ);
        assert_eq!(all[IFREQ..IFREQ + 5], *b"eth0\0");
    }

    #[test]
    fn who_may_not_change_an_interface_is_told_so_by_an_ioctl_too() {
        let ns = NetNs::made(100, UserNsRef::BOOT, Rooms::default());
        let set = |able| super::request(&ns, SIOCSIFFLAGS, b"lo", IFF_UP, able);
        assert_eq!(set(false), Err(Errno::EPERM));
        assert_eq!(set(true), Ok(Vec::new()));
        assert!(ns.has(IpAddr::from([127, 0, 0, 5])));
    }
}
