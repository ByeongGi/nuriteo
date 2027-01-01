//! The network interfaces of a network namespace, and the two ways a program asks for them and
//! changes them: a routing socket (`AF_NETLINK`, `NETLINK_ROUTE`), which `getifaddrs` and `ip`
//! use, and the `SIOCGIF` and `SIOCSIF` requests of `ioctl`.
//!
//! The namespace there is from boot has two: `lo`, the loopback, and `eth0`, which stands for
//! the host's relay: its addresses are the ones a relayed connection reports as its own. A
//! namespace made since has a loopback that is down, and reaches nothing until it is brought
//! up. A `veth` pair joins two namespaces: what one end's network has in it is reached through
//! the other end, whose namespace has to have that address. There are no packets: a connection
//! finds the namespace it goes to when it is made, so nothing is forwarded, filtered or
//! counted, and there are no routes but those to the networks of the interfaces.
//!
//! A routing socket dumps links and addresses, makes, changes and deletes them; every other
//! request is `EOPNOTSUPP`, and no group ever has news.

use std::cell::{Cell, RefCell};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::rc::{Rc, Weak};

use crate::abi::{Errno, socket};
use crate::task::userns::UserNsRef;
use crate::vfs::NsKind;

/// The source address a relayed IPv4 connection reports for itself.
pub(crate) const RELAY_V4: Ipv4Addr = Ipv4Addr::new(10, 0, 2, 15);
/// The source address a relayed IPv6 connection reports for itself.
pub(crate) const RELAY_V6: Ipv6Addr = Ipv6Addr::new(0xfd00, 0, 0, 0, 0, 0, 0, 0x15);

const IFF_UP: u32 = 0x1;
const IFF_BROADCAST: u32 = 0x2;
const IFF_LOOPBACK: u32 = 0x8;
const IFF_RUNNING: u32 = 0x40;
const IFF_NOARP: u32 = 0x80;
const IFF_MULTICAST: u32 = 0x1000;
const IFF_LOWER_UP: u32 = 0x1_0000;

/// `ARPHRD_ETHER` and `ARPHRD_LOOPBACK`: what kind of hardware an interface is.
const ARPHRD_ETHER: u16 = 1;
const ARPHRD_LOOPBACK: u16 = 772;

/// `RT_SCOPE_UNIVERSE` and `RT_SCOPE_HOST`: how far an address reaches.
const SCOPE_UNIVERSE: u8 = 0;
const SCOPE_HOST: u8 = 254;

/// `IF_OPER_*`: what state an interface is in.
const OPER_UNKNOWN: u8 = 0;
const OPER_DOWN: u8 = 2;
const OPER_LOWER_DOWN: u8 = 7;
const OPER_UP: u8 = 6;

/// The most bytes of an interface's name, `IFNAMSIZ` less its zero byte.
const NAME_MAX: usize = 15;
/// The interfaces a namespace may have; Linux has no limit, but each costs memory.
const DEVICES_MAX: usize = 1024;

/// What an interface leads to.
#[derive(Debug, Clone)]
enum Link {
    Loopback,
    /// The host's relay, in the namespace there is from boot.
    Relay,
    /// Nothing: what is sent there is gone.
    Dummy,
    /// One end of a pair, and which.
    Veth(Rc<Pair>, usize),
}

/// The two ends of a `veth` pair: the namespace each is in, and its index there.
#[derive(Debug)]
struct Pair([RefCell<(Weak<NetNs>, u32)>; 2]);

impl Pair {
    fn end(&self, which: usize) -> Option<(Rc<NetNs>, u32)> {
        let end = self.0[which].borrow();
        Some((end.0.upgrade()?, end.1))
    }
}

/// One address of an interface.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Address {
    pub(crate) ip: IpAddr,
    prefix: u8,
    scope: u8,
    broadcast: Option<Ipv4Addr>,
}

impl Address {
    fn new(ip: IpAddr, prefix: u8) -> Self {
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
            } else {
                SCOPE_UNIVERSE
            },
            broadcast,
        }
    }

    /// Whether `ip` is in the network of the address.
    fn reaches(&self, ip: IpAddr) -> bool {
        match (self.ip, ip) {
            (IpAddr::V4(own), IpAddr::V4(ip)) => {
                (u32::from(own) ^ u32::from(ip)) & mask_v4(self.prefix) == 0
            }
            (IpAddr::V6(own), IpAddr::V6(ip)) => {
                let shift = 128 - u32::from(self.prefix);
                (u128::from(own) ^ u128::from(ip))
                    .checked_shr(shift)
                    .unwrap_or(0)
                    == 0
            }
            _ => false,
        }
    }
}

fn mask_v4(prefix: u8) -> u32 {
    u32::MAX.checked_shl(32 - u32::from(prefix)).unwrap_or(0)
}

/// One interface and its addresses.
#[derive(Debug, Clone)]
pub(crate) struct Interface {
    pub(crate) name: String,
    pub(crate) index: u32,
    up: bool,
    pub(crate) mtu: u32,
    pub(crate) queue: u32,
    mac: [u8; 6],
    link: Link,
    pub(crate) addresses: Vec<Address>,
}

/// The interface that leads to the host's relay.
pub(crate) const RELAY_INDEX: u32 = 2;

impl Interface {
    fn new(name: &str, index: u32, link: Link) -> Self {
        let loopback = matches!(link, Link::Loopback);
        Self {
            name: name.to_owned(),
            index,
            up: false,
            mtu: if loopback { 65_536 } else { 1500 },
            queue: 1000,
            mac: [0; 6],
            link,
            addresses: Vec::new(),
        }
    }

    fn loopback(&self) -> bool {
        matches!(self.link, Link::Loopback)
    }

    /// The other end of a pair, where there is one.
    fn peer(&self) -> Option<(Rc<NetNs>, u32)> {
        match &self.link {
            Link::Veth(pair, which) => pair.end(1 - which),
            _ => None,
        }
    }

    /// Whether what it leads to is there: for an end of a pair, that the other end is up.
    fn carrier(&self) -> bool {
        match &self.link {
            Link::Veth(..) => self
                .peer()
                .is_some_and(|(ns, index)| ns.with(index, |other| other.up) == Some(true)),
            _ => true,
        }
    }

    pub(crate) fn flags(&self) -> u32 {
        let kind = match self.link {
            Link::Loopback => IFF_LOOPBACK,
            Link::Dummy => IFF_BROADCAST | IFF_NOARP,
            Link::Relay | Link::Veth(..) => IFF_BROADCAST | IFF_MULTICAST,
        };
        let state = match (self.up, self.carrier()) {
            (false, _) => 0,
            (true, false) => IFF_UP,
            (true, true) => IFF_UP | IFF_RUNNING | IFF_LOWER_UP,
        };
        kind | state
    }

    fn state(&self) -> u8 {
        match (self.up, self.carrier()) {
            (false, _) => OPER_DOWN,
            (true, false) => OPER_LOWER_DOWN,
            // Linux does not say of these two that they are up.
            (true, true) if matches!(self.link, Link::Loopback | Link::Dummy) => OPER_UNKNOWN,
            (true, true) => OPER_UP,
        }
    }

    pub(crate) fn hardware(&self) -> u16 {
        if self.loopback() {
            ARPHRD_LOOPBACK
        } else {
            ARPHRD_ETHER
        }
    }

    /// The first IPv4 address, which the requests of `ioctl` are about.
    fn v4(&self) -> Option<(Ipv4Addr, Address)> {
        self.addresses.iter().find_map(|address| match address.ip {
            IpAddr::V4(ip) => Some((ip, *address)),
            IpAddr::V6(_) => None,
        })
    }

    fn broadcast_mac(&self) -> [u8; 6] {
        if self.loopback() { [0; 6] } else { [0xff; 6] }
    }

    /// Brings it up or down. Up, the loopback has its addresses, as Linux gives it them.
    fn set_up(&mut self, up: bool) {
        if up && !self.up && self.loopback() {
            for (ip, prefix) in [
                (IpAddr::V4(Ipv4Addr::LOCALHOST), 8),
                (IpAddr::V6(Ipv6Addr::LOCALHOST), 128),
            ] {
                if !self.addresses.iter().any(|known| known.ip == ip) {
                    self.addresses.push(Address::new(ip, prefix));
                }
            }
        }
        // IPv6 addresses go when an interface does down, and IPv4 ones stay.
        if !up {
            self.addresses.retain(|address| address.ip.is_ipv4());
        }
        self.up = up;
    }

    /// The text of a file of `/sys/class/net/<name>`.
    pub(crate) fn attribute(&self, name: &str) -> Option<String> {
        let mac = |mac: [u8; 6]| mac.map(|byte| format!("{byte:02x}")).join(":");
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
            _ => return None,
        })
    }
}

/// Where a connection or a datagram to an address goes.
#[derive(Debug)]
pub(crate) enum Route {
    /// To a socket of this namespace, from this address when the sender chose none.
    Here(IpAddr),
    /// To one of another namespace, over a pair.
    There(Rc<NetNs>, IpAddr),
    /// Out of the machine, through the host's relay.
    Outside,
}

/// A network namespace: its interfaces. The sockets, ports and abstract Unix names in it are
/// kept by the kernel's tables under its number.
#[derive(Debug)]
pub(crate) struct NetNs {
    pub(crate) ino: u64,
    /// The user namespace it belongs to.
    pub(crate) owner: UserNsRef,
    /// The first and the last group that may have a socket of ICMP messages: none at first.
    pub(crate) ping_groups: Cell<(u32, u32)>,
    devices: RefCell<Vec<Interface>>,
    last_index: Cell<u32>,
}

impl NetNs {
    /// The namespace there is from boot.
    pub(crate) fn boot() -> Rc<Self> {
        let ns = Self::made(NsKind::Net.boot_ino(), UserNsRef::BOOT);
        let mut relay = Interface::new("eth0", RELAY_INDEX, Link::Relay);
        relay.mac = [0x52, 0x54, 0x00, 0x12, 0x34, 0x56];
        relay.addresses = vec![
            Address::new(IpAddr::V4(RELAY_V4), 24),
            Address::new(IpAddr::V6(RELAY_V6), 64),
        ];
        {
            let mut devices = ns.devices.borrow_mut();
            devices.push(relay);
            for device in devices.iter_mut() {
                // `set_up` is for what a program does; the relay keeps both its addresses.
                device.set_up(true);
            }
        }
        ns.last_index.set(RELAY_INDEX);
        ns
    }

    /// A new namespace, with a loopback that is down.
    pub(crate) fn made(ino: u64, owner: UserNsRef) -> Rc<Self> {
        Rc::new(Self {
            ino,
            owner,
            ping_groups: Cell::new((1, 0)),
            devices: RefCell::new(vec![Interface::new("lo", 1, Link::Loopback)]),
            last_index: Cell::new(1),
        })
    }

    pub(crate) fn is_boot(&self) -> bool {
        self.ino == NsKind::Net.boot_ino()
    }

    /// The interfaces there are now. An end of a pair goes with the namespace of the other.
    pub(crate) fn interfaces(&self) -> Vec<Interface> {
        let gone =
            |device: &Interface| matches!(device.link, Link::Veth(..)) && device.peer().is_none();
        let all = self.devices.borrow().clone();
        if all.iter().any(gone) {
            self.devices.borrow_mut().retain(|device| !gone(device));
        }
        all.into_iter().filter(|device| !gone(device)).collect()
    }

    fn with<T>(&self, index: u32, read: impl FnOnce(&Interface) -> T) -> Option<T> {
        let devices = self.devices.borrow();
        devices
            .iter()
            .find(|device| device.index == index)
            .map(read)
    }

    fn change<T>(&self, index: u32, change: impl FnOnce(&mut Interface) -> T) -> Result<T, Errno> {
        let mut devices = self.devices.borrow_mut();
        let device = devices.iter_mut().find(|device| device.index == index);
        device.map(change).ok_or(Errno::ENODEV)
    }

    /// Where `dest` is reached from here.
    ///
    /// # Errors
    /// `ENETUNREACH` with no interface that leads there, and `EHOSTUNREACH` when what is at
    /// the other end of the one that does has no such address.
    pub(crate) fn route(&self, dest: IpAddr) -> Result<Route, Errno> {
        let devices = self.interfaces();
        let up = || devices.iter().filter(|device| device.up);
        if dest.is_loopback() {
            let local = match dest {
                IpAddr::V4(_) => IpAddr::V4(Ipv4Addr::LOCALHOST),
                IpAddr::V6(_) => IpAddr::V6(Ipv6Addr::LOCALHOST),
            };
            return if up().any(Interface::loopback) {
                Ok(Route::Here(local))
            } else {
                Err(Errno::ENETUNREACH)
            };
        }
        // What is sent to an address of one's own goes over the loopback.
        if self.has(dest) {
            return if up().any(Interface::loopback) {
                Ok(Route::Here(dest))
            } else {
                Err(Errno::ENETUNREACH)
            };
        }
        for device in up().filter(|device| !matches!(device.link, Link::Relay)) {
            let Some(own) = device.addresses.iter().find(|own| own.reaches(dest)) else {
                continue;
            };
            return match device.peer() {
                Some((ns, _)) if device.carrier() && ns.has(dest) => Ok(Route::There(ns, own.ip)),
                _ => Err(Errno::EHOSTUNREACH),
            };
        }
        if up().any(|device| matches!(device.link, Link::Relay)) {
            Ok(Route::Outside)
        } else {
            Err(Errno::ENETUNREACH)
        }
    }

    /// Whether `ip` is an address a socket here may have: of an interface, or any of the
    /// loopback's network. The relay's stand for the host's, which are not for the sockets
    /// here.
    pub(crate) fn has(&self, ip: IpAddr) -> bool {
        let devices = self.devices.borrow();
        devices
            .iter()
            .filter(|device| !matches!(device.link, Link::Relay))
            .flat_map(|device| device.addresses.iter().map(move |own| (device, own)))
            .any(|(device, own)| {
                own.ip == ip || device.loopback() && ip.is_ipv4() && own.reaches(ip)
            })
    }

    /// Adds an interface, with the name asked for or the first free one that begins with
    /// `prefix`.
    fn add(&self, name: Option<&str>, prefix: &str, link: Link) -> Result<u32, Errno> {
        let taken = |name: &str| {
            let devices = self.devices.borrow();
            devices.iter().any(|device| device.name == name)
        };
        if self.devices.borrow().len() >= DEVICES_MAX {
            return Err(Errno::ENOSPC);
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
    fn remove(&self, index: u32) -> Result<(), Errno> {
        let link = self
            .with(index, |device| device.link.clone())
            .ok_or(Errno::ENODEV)?;
        let Link::Veth(pair, which) = link else {
            if !matches!(link, Link::Dummy) {
                return Err(Errno::EOPNOTSUPP);
            }
            self.devices
                .borrow_mut()
                .retain(|device| device.index != index);
            return Ok(());
        };
        if let Some((ns, other)) = pair.end(1 - which) {
            ns.devices
                .borrow_mut()
                .retain(|device| device.index != other);
        }
        self.devices
            .borrow_mut()
            .retain(|device| device.index != index);
        Ok(())
    }

    /// Moves an interface to the namespace `to`: down, and without its addresses.
    fn move_to(&self, index: u32, to: &Rc<Self>) -> Result<u32, Errno> {
        if std::ptr::eq(self, Rc::as_ptr(to)) {
            return Ok(index);
        }
        let (name, link) = self
            .with(index, |device| (device.name.clone(), device.link.clone()))
            .ok_or(Errno::ENODEV)?;
        // The loopback stays where it is, and so does what leads to the host.
        if matches!(link, Link::Loopback | Link::Relay) {
            return Err(Errno::EINVAL);
        }
        if to.devices.borrow().iter().any(|device| device.name == name) {
            return Err(Errno::EEXIST);
        }
        let mut devices = self.devices.borrow_mut();
        let at = devices.iter().position(|device| device.index == index);
        let mut device = devices.remove(at.expect("it was found"));
        drop(devices);
        device.set_up(false);
        device.addresses.clear();
        // It keeps its index where that is free.
        let taken = to.devices.borrow().iter().any(|other| other.index == index);
        if taken {
            device.index = to.last_index.get() + 1;
        }
        to.last_index.set(to.last_index.get().max(device.index));
        if let Link::Veth(pair, which) = &device.link {
            *pair.0[*which].borrow_mut() = (Rc::downgrade(to), device.index);
        }
        let now = device.index;
        to.devices.borrow_mut().push(device);
        Ok(now)
    }
}

/// Whether an interface may be called `name`, as Linux `dev_valid_name`.
fn valid_name(name: &str) -> bool {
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
        SIOCSIFFLAGS => ns.change(index, |device| device.set_up(value & IFF_UP != 0)),
        SIOCSIFMTU => set_mtu(ns, index, value),
        SIOCSIFTXQLEN => ns.change(index, |device| device.queue = value),
        // An address set this way takes the place of the first, with the prefix of its class,
        // and brings the interface up.
        SIOCSIFADDR => {
            let prefix = match ip.octets()[0] {
                0..=127 => 8,
                128..=191 => 16,
                _ => 24,
            };
            ns.change(index, |device| {
                let first = device.v4().map(|(_, first)| first);
                device.addresses.retain(|known| Some(*known) != first);
                if !ip.is_unspecified() {
                    device
                        .addresses
                        .insert(0, Address::new(IpAddr::V4(ip), prefix));
                    device.set_up(true);
                }
            })
        }
        _ => {
            let (own, first) = interface.v4().ok_or(Errno::EADDRNOTAVAIL)?;
            let ones = u32::from(ip).leading_ones();
            if u32::from(ip).count_ones() != ones {
                return Err(Errno::EINVAL);
            }
            let prefix = u8::try_from(ones).expect("at most 32");
            ns.change(index, |device| {
                for known in device.addresses.iter_mut().filter(|known| **known == first) {
                    *known = Address::new(IpAddr::V4(own), prefix);
                }
            })
        }
    }
}

/// Sets an MTU: an IPv4 packet has to fit, and no more than a device takes.
fn set_mtu(ns: &NetNs, index: u32, mtu: u32) -> Result<(), Errno> {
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

// ---- The routing socket --------------------------------------------------------------------

/// Bytes of `struct nlmsghdr`.
const HEADER: usize = 16;

const NLMSG_ERROR: u16 = 2;
const NLMSG_DONE: u16 = 3;
/// Message types below this one are for the socket itself and ask nothing.
const NLMSG_MIN_TYPE: u16 = 16;
const RTM_NEWLINK: u16 = 16;
const RTM_DELLINK: u16 = 17;
const RTM_GETLINK: u16 = 18;
const RTM_SETLINK: u16 = 19;
const RTM_NEWADDR: u16 = 20;
const RTM_DELADDR: u16 = 21;
const RTM_GETADDR: u16 = 22;

const NLM_F_REQUEST: u16 = 0x1;
const NLM_F_MULTI: u16 = 0x2;
/// Asks for an answer when nothing went wrong too.
const NLM_F_ACK: u16 = 0x4;
/// With a request that makes something: fail if it is there, and make it if it is not.
const NLM_F_REPLACE: u16 = 0x100;
const NLM_F_EXCL: u16 = 0x200;
const NLM_F_CREATE: u16 = 0x400;
/// `NLM_F_ROOT | NLM_F_MATCH`: either asks for all there is.
const NLM_F_DUMP: u16 = 0x300;

const IFLA_ADDRESS: u16 = 1;
const IFLA_BROADCAST: u16 = 2;
const IFLA_IFNAME: u16 = 3;
const IFLA_MTU: u16 = 4;
const IFLA_LINK: u16 = 5;
const IFLA_TXQLEN: u16 = 13;
const IFLA_OPERSTATE: u16 = 16;
const IFLA_LINKMODE: u16 = 17;
const IFLA_LINKINFO: u16 = 18;
const IFLA_NET_NS_PID: u16 = 19;
const IFLA_NET_NS_FD: u16 = 28;
/// In `IFLA_LINKINFO`: what kind of interface, and what only that kind has.
const IFLA_INFO_KIND: u16 = 1;
const IFLA_INFO_DATA: u16 = 2;
/// In the data of a `veth`: an `ifinfomsg` and the attributes of the other end.
const VETH_INFO_PEER: u16 = 1;
/// The bits of an attribute's type that say how its value is laid out.
const NLA_TYPE: u16 = 0x3fff;

/// Bytes of `struct ifinfomsg` and of `struct ifaddrmsg`.
const IFINFOMSG: usize = 16;
const IFADDRMSG: usize = 8;

const IFA_ADDRESS: u16 = 1;
const IFA_LOCAL: u16 = 2;
const IFA_LABEL: u16 = 3;
const IFA_BROADCAST: u16 = 4;
const IFA_FLAGS: u16 = 8;
/// An address that was configured, and does not expire.
const IFA_F_PERMANENT: u8 = 0x80;

/// The header of the request a message answers.
#[derive(Debug, Clone, Copy)]
struct Asked {
    seq: u32,
    port: u32,
}

fn pad(out: &mut Vec<u8>) {
    out.resize(out.len().next_multiple_of(4), 0);
}

/// One message: a header and a body, padded to four bytes.
fn message(kind: u16, flags: u16, asked: Asked, body: &[u8]) -> Vec<u8> {
    let length = u32::try_from(HEADER + body.len()).expect("a short message");
    let mut out = Vec::with_capacity(HEADER + body.len());
    out.extend_from_slice(&length.to_le_bytes());
    out.extend_from_slice(&kind.to_le_bytes());
    out.extend_from_slice(&flags.to_le_bytes());
    out.extend_from_slice(&asked.seq.to_le_bytes());
    out.extend_from_slice(&asked.port.to_le_bytes());
    out.extend_from_slice(body);
    pad(&mut out);
    out
}

/// Appends one attribute: its length, its type and its value, padded to four bytes.
fn attribute(out: &mut Vec<u8>, kind: u16, value: &[u8]) {
    let length = u16::try_from(4 + value.len()).expect("a short attribute");
    out.extend_from_slice(&length.to_le_bytes());
    out.extend_from_slice(&kind.to_le_bytes());
    out.extend_from_slice(value);
    pad(out);
}

fn name_of(interface: &Interface) -> Vec<u8> {
    [interface.name.as_bytes(), &[0]].concat()
}

/// `RTM_NEWLINK`: an `ifinfomsg` and what a link has.
fn link(ns: &NetNs, interface: &Interface, flags: u16, asked: Asked) -> Vec<u8> {
    let mut body = vec![0, 0];
    body.extend_from_slice(&interface.hardware().to_le_bytes());
    body.extend_from_slice(&interface.index.to_le_bytes());
    body.extend_from_slice(&interface.flags().to_le_bytes());
    body.extend_from_slice(&0_u32.to_le_bytes());
    attribute(&mut body, IFLA_IFNAME, &name_of(interface));
    attribute(&mut body, IFLA_TXQLEN, &interface.queue.to_le_bytes());
    attribute(&mut body, IFLA_OPERSTATE, &[interface.state()]);
    attribute(&mut body, IFLA_LINKMODE, &[0]);
    attribute(&mut body, IFLA_MTU, &interface.mtu.to_le_bytes());
    attribute(&mut body, IFLA_ADDRESS, &interface.mac);
    attribute(&mut body, IFLA_BROADCAST, &interface.broadcast_mac());
    // An index means something only in the namespace it is of, so the other end is named only
    // when it is in this one.
    if let Some((_, peer)) = interface.peer().filter(|(of, _)| of.ino == ns.ino) {
        attribute(&mut body, IFLA_LINK, &peer.to_le_bytes());
    }
    let kind = match interface.link {
        Link::Veth(..) => Some(&b"veth\0"[..]),
        Link::Dummy => Some(&b"dummy\0"[..]),
        Link::Loopback | Link::Relay => None,
    };
    if let Some(kind) = kind {
        let mut info = Vec::new();
        attribute(&mut info, IFLA_INFO_KIND, kind);
        attribute(&mut body, IFLA_LINKINFO, &info);
    }
    message(RTM_NEWLINK, flags, asked, &body)
}

/// `RTM_NEWADDR`: an `ifaddrmsg` and one address of an interface.
fn address(interface: &Interface, own: &Address, asked: Asked) -> Vec<u8> {
    let family = match own.ip {
        IpAddr::V4(_) => socket::AF_INET,
        IpAddr::V6(_) => socket::AF_INET6,
    };
    let family = u8::try_from(family).expect("a family");
    let mut body = vec![family, own.prefix, IFA_F_PERMANENT, own.scope];
    body.extend_from_slice(&interface.index.to_le_bytes());
    match own.ip {
        IpAddr::V6(ip) => attribute(&mut body, IFA_ADDRESS, &ip.octets()),
        IpAddr::V4(ip) => {
            attribute(&mut body, IFA_ADDRESS, &ip.octets());
            attribute(&mut body, IFA_LOCAL, &ip.octets());
            if let Some(broadcast) = own.broadcast {
                attribute(&mut body, IFA_BROADCAST, &broadcast.octets());
            }
            attribute(&mut body, IFA_LABEL, &name_of(interface));
        }
    }
    attribute(
        &mut body,
        IFA_FLAGS,
        &u32::from(IFA_F_PERMANENT).to_le_bytes(),
    );
    message(RTM_NEWADDR, NLM_F_MULTI, asked, &body)
}

/// The attributes in `bytes`, by type and value; what is cut short ends them.
fn attributes(mut bytes: &[u8]) -> Vec<(u16, &[u8])> {
    let mut found = Vec::new();
    while bytes.len() >= 4 {
        let length = usize::from(u16::from_le_bytes([bytes[0], bytes[1]]));
        if length < 4 || length > bytes.len() {
            break;
        }
        let kind = u16::from_le_bytes([bytes[2], bytes[3]]) & NLA_TYPE;
        found.push((kind, &bytes[4..length]));
        bytes = &bytes[length.next_multiple_of(4).min(bytes.len())..];
    }
    found
}

fn value_of<'a>(found: &[(u16, &'a [u8])], kind: u16) -> Option<&'a [u8]> {
    found
        .iter()
        .find(|(known, _)| *known == kind)
        .map(|(_, value)| *value)
}

fn word(value: &[u8], at: usize) -> Result<u32, Errno> {
    let bytes = value.get(at..at + 4).ok_or(Errno::EINVAL)?;
    Ok(u32::from_le_bytes(bytes.try_into().expect("four")))
}

/// Another network namespace, as a request names one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Named {
    /// The one the process of this number is in.
    Pid(u32),
    /// The one this descriptor is open on.
    Fd(u32),
}

/// Finds the namespace a request names, for a caller that may put an interface there.
pub(crate) type Find<'a> = &'a dyn Fn(Named) -> Result<Rc<NetNs>, Errno>;

/// What a request says of one link: an `ifinfomsg` and its attributes.
struct LinkAsked<'a> {
    index: u32,
    flags: u32,
    change: u32,
    found: Vec<(u16, &'a [u8])>,
}

impl<'a> LinkAsked<'a> {
    fn read(body: &'a [u8]) -> Result<Self, Errno> {
        Ok(Self {
            index: word(body, 4)?,
            flags: word(body, 8)?,
            change: word(body, 12)?,
            found: attributes(body.get(IFINFOMSG..).ok_or(Errno::EINVAL)?),
        })
    }

    fn name(&self) -> Result<Option<&'a str>, Errno> {
        let Some(name) = value_of(&self.found, IFLA_IFNAME) else {
            return Ok(None);
        };
        let end = name
            .iter()
            .position(|byte| *byte == 0)
            .unwrap_or(name.len());
        let name = std::str::from_utf8(&name[..end]).map_err(|_| Errno::EINVAL)?;
        if valid_name(name) {
            Ok(Some(name))
        } else {
            Err(Errno::EINVAL)
        }
    }

    /// The interface it is about: by its index, or with none by its name.
    fn target(&self, ns: &NetNs) -> Result<Option<Interface>, Errno> {
        let all = ns.interfaces();
        if self.index != 0 {
            let found = all.into_iter().find(|device| device.index == self.index);
            return Ok(found);
        }
        let name = self.name()?;
        Ok(all
            .into_iter()
            .find(|device| Some(device.name.as_str()) == name))
    }

    fn elsewhere(&self, find: Find<'_>) -> Result<Option<Rc<NetNs>>, Errno> {
        if let Some(pid) = value_of(&self.found, IFLA_NET_NS_PID) {
            return find(Named::Pid(word(pid, 0)?)).map(Some);
        }
        if let Some(fd) = value_of(&self.found, IFLA_NET_NS_FD) {
            return find(Named::Fd(word(fd, 0)?)).map(Some);
        }
        Ok(None)
    }

    /// Changes the interface `index` of `ns` to what is asked. A move to another namespace
    /// is first, and the rest is done there, as on Linux.
    fn apply(&self, ns: &Rc<NetNs>, index: u32, find: Find<'_>) -> Result<(), Errno> {
        let (ns, index) = match self.elsewhere(find)? {
            Some(to) => {
                let index = ns.move_to(index, &to)?;
                (to, index)
            }
            None => (Rc::clone(ns), index),
        };
        if let Some(mtu) = value_of(&self.found, IFLA_MTU) {
            set_mtu(&ns, index, word(mtu, 0)?)?;
        }
        if let Some(mac) = value_of(&self.found, IFLA_ADDRESS) {
            let mac = mac.try_into().map_err(|_| Errno::EINVAL)?;
            ns.change(index, |device| device.mac = mac)?;
        }
        if let Some(queue) = value_of(&self.found, IFLA_TXQLEN) {
            let queue = word(queue, 0)?;
            ns.change(index, |device| device.queue = queue)?;
        }
        if let Some(name) = self.name()?.filter(|_| self.index != 0) {
            let others = ns.interfaces();
            if others
                .iter()
                .any(|device| device.name == name && device.index != index)
            {
                return Err(Errno::EEXIST);
            }
            ns.change(index, |device| name.clone_into(&mut device.name))?;
        }
        // With no bits named in `change`, all of them are meant, where there are any.
        let change = if self.change == 0 {
            self.flags
        } else {
            self.change
        };
        if change & IFF_UP != 0 {
            ns.change(index, |device| device.set_up(self.flags & IFF_UP != 0))?;
        }
        Ok(())
    }
}

/// `RTM_NEWLINK`: changes the link named, or with `NLM_F_CREATE` makes it.
fn new_link(ns: &Rc<NetNs>, flags: u16, body: &[u8], find: Find<'_>) -> Result<(), Errno> {
    let asked = LinkAsked::read(body)?;
    if let Some(there) = asked.target(ns)? {
        if flags & NLM_F_EXCL != 0 {
            return Err(Errno::EEXIST);
        }
        return asked.apply(ns, there.index, find);
    }
    if flags & NLM_F_CREATE == 0 {
        return Err(Errno::ENODEV);
    }
    let info = attributes(value_of(&asked.found, IFLA_LINKINFO).ok_or(Errno::EOPNOTSUPP)?);
    let kind = value_of(&info, IFLA_INFO_KIND).ok_or(Errno::EOPNOTSUPP)?;
    let plain = LinkAsked {
        index: 0,
        flags: asked.flags,
        change: asked.change,
        found: asked
            .found
            .iter()
            .copied()
            .filter(|(kind, _)| ![IFLA_NET_NS_PID, IFLA_NET_NS_FD].contains(kind))
            .collect(),
    };
    let home = asked.elsewhere(find)?.unwrap_or_else(|| Rc::clone(ns));
    match kind.strip_suffix(&[0]).unwrap_or(kind) {
        b"dummy" => {
            let index = home.add(asked.name()?, "dummy", Link::Dummy)?;
            plain.apply(&home, index, find)
        }
        b"veth" => {
            let data = value_of(&info, IFLA_INFO_DATA)
                .map(attributes)
                .unwrap_or_default();
            let peer = value_of(&data, VETH_INFO_PEER);
            let peer = peer.map(LinkAsked::read).transpose()?;
            let (other_ns, other_name) = match &peer {
                Some(peer) => (peer.elsewhere(find)?, peer.name()?),
                None => (None, None),
            };
            // The other end is made where the request is, unless it says where.
            let other_ns = other_ns.unwrap_or_else(|| Rc::clone(ns));
            let nowhere = || RefCell::new((Weak::new(), 0));
            let pair = Rc::new(Pair([nowhere(), nowhere()]));
            let other = other_ns.add(other_name, "veth", Link::Veth(Rc::clone(&pair), 1))?;
            *pair.0[1].borrow_mut() = (Rc::downgrade(&other_ns), other);
            let own = match home.add(asked.name()?, "veth", Link::Veth(Rc::clone(&pair), 0)) {
                Ok(own) => own,
                Err(errno) => {
                    other_ns
                        .devices
                        .borrow_mut()
                        .retain(|device| device.index != other);
                    return Err(errno);
                }
            };
            *pair.0[0].borrow_mut() = (Rc::downgrade(&home), own);
            let done = plain.apply(&home, own, find);
            if done.is_err() {
                home.remove(own)?;
            }
            done
        }
        _ => Err(Errno::EOPNOTSUPP),
    }
}

/// `RTM_NEWADDR` and `RTM_DELADDR`: an address of the interface an `ifaddrmsg` names.
fn change_address(ns: &NetNs, add: bool, flags: u16, body: &[u8]) -> Result<(), Errno> {
    let found = attributes(body.get(IFADDRMSG..).ok_or(Errno::EINVAL)?);
    let (family, prefix, index) = (u32::from(body[0]), body[1], word(body, 4)?);
    let given = value_of(&found, IFA_LOCAL).or_else(|| value_of(&found, IFA_ADDRESS));
    let given = given.ok_or(if add {
        Errno::EINVAL
    } else {
        Errno::EADDRNOTAVAIL
    })?;
    let (ip, most) = match family {
        socket::AF_INET => {
            let ip: [u8; 4] = given.try_into().map_err(|_| Errno::EINVAL)?;
            (IpAddr::from(ip), 32)
        }
        socket::AF_INET6 => {
            let ip: [u8; 16] = given.try_into().map_err(|_| Errno::EINVAL)?;
            (IpAddr::from(ip), 128)
        }
        _ => return Err(Errno::EOPNOTSUPP),
    };
    if prefix > most {
        return Err(Errno::EINVAL);
    }
    let mut made = Address::new(ip, prefix);
    if ip.is_ipv4() {
        // Linux keeps what it is told, and `ip` tells no broadcast address unless asked to.
        made.broadcast = value_of(&found, IFA_BROADCAST)
            .and_then(|raw| <[u8; 4]>::try_from(raw).ok())
            .map(Ipv4Addr::from);
    }
    if body[3] != SCOPE_UNIVERSE {
        made.scope = body[3];
    }
    ns.change(index, |device| {
        // The relay's addresses are the host's to say.
        if matches!(device.link, Link::Relay) {
            return Err(Errno::EOPNOTSUPP);
        }
        let same = |known: &Address| known.ip == ip && known.prefix == prefix;
        let there = device.addresses.iter().position(same);
        match (add, there) {
            (false, None) => return Err(Errno::EADDRNOTAVAIL),
            (false, Some(at)) => {
                device.addresses.remove(at);
            }
            (true, Some(_)) if flags & NLM_F_REPLACE == 0 => return Err(Errno::EEXIST),
            (true, Some(at)) => device.addresses[at] = made,
            (true, None) => device.addresses.push(made),
        }
        Ok(())
    })?
}

/// `NLMSG_ERROR`: the error and the request it is about.
fn refusal(errno: Errno, request: &[u8], asked: Asked) -> Vec<u8> {
    let code = -errno.as_raw();
    message(
        NLMSG_ERROR,
        0,
        asked,
        &[&code.to_le_bytes()[..], request].concat(),
    )
}

/// What the kernel answers to one datagram a routing socket of `ns` sent it, as the datagrams
/// the socket then reads. `port` is the socket's own address, which every answer names; `able`
/// is whether the sender may change the interfaces, and `find` finds other namespaces for it.
pub(crate) fn answer(
    ns: &Rc<NetNs>,
    mut sent: &[u8],
    port: u32,
    able: bool,
    find: Find<'_>,
) -> Vec<Vec<u8>> {
    let mut answers = Vec::new();
    while sent.len() >= HEADER {
        let field = |at: usize| u32::from_le_bytes(sent[at..at + 4].try_into().expect("four"));
        let length = field(0) as usize;
        if length < HEADER || length > sent.len() {
            break;
        }
        let half = |at: usize| u16::from_le_bytes([sent[at], sent[at + 1]]);
        let (kind, flags) = (half(4), half(6));
        let asked = Asked {
            seq: field(8),
            port,
        };
        let request = &sent[..length];
        let body = &request[HEADER..];
        sent = &sent[length.next_multiple_of(4).min(sent.len())..];
        if flags & NLM_F_REQUEST == 0 || kind < NLMSG_MIN_TYPE {
            continue;
        }
        let dump = flags & NLM_F_DUMP != 0;
        let done = || message(NLMSG_DONE, NLM_F_MULTI, asked, &0_i32.to_le_bytes());
        let changed = match kind {
            RTM_GETLINK if dump => {
                let interfaces = ns.interfaces();
                let links = interfaces
                    .iter()
                    .map(|one| link(ns, one, NLM_F_MULTI, asked));
                answers.push(links.flatten().collect());
                answers.push(done());
                continue;
            }
            // One link, by the index in the `ifinfomsg` of the request or by its name.
            RTM_GETLINK => {
                let found = LinkAsked::read(body).and_then(|asked| asked.target(ns));
                match found.and_then(|found| found.ok_or(Errno::ENODEV)) {
                    Ok(one) => {
                        answers.push(link(ns, &one, 0, asked));
                        Ok(())
                    }
                    Err(errno) => Err(errno),
                }
            }
            RTM_GETADDR if dump => {
                // The family the request names, or both; Linux dumps one after the other.
                let wanted = u32::from(body.first().copied().unwrap_or(0));
                let interfaces = ns.interfaces();
                let mut addresses = Vec::new();
                for (family, v4) in [(socket::AF_INET, true), (socket::AF_INET6, false)] {
                    if wanted != socket::AF_UNSPEC && wanted != family {
                        continue;
                    }
                    for one in &interfaces {
                        for own in one.addresses.iter().filter(|own| own.ip.is_ipv4() == v4) {
                            addresses.extend(address(one, own, asked));
                        }
                    }
                }
                if !addresses.is_empty() {
                    answers.push(addresses);
                }
                answers.push(done());
                continue;
            }
            RTM_NEWLINK | RTM_SETLINK | RTM_DELLINK | RTM_NEWADDR | RTM_DELADDR if !able => {
                Err(Errno::EPERM)
            }
            RTM_NEWLINK => new_link(ns, flags, body, find),
            RTM_SETLINK => new_link(ns, flags & !(NLM_F_CREATE | NLM_F_EXCL), body, find),
            RTM_DELLINK => LinkAsked::read(body)
                .and_then(|asked| asked.target(ns))
                .and_then(|found| found.ok_or(Errno::ENODEV))
                .and_then(|found| ns.remove(found.index)),
            RTM_NEWADDR | RTM_DELADDR => change_address(ns, kind == RTM_NEWADDR, flags, body),
            _ => Err(Errno::EOPNOTSUPP),
        };
        match changed {
            Err(errno) => answers.push(refusal(errno, request, asked)),
            // No error, about the header of the request alone.
            Ok(()) if flags & NLM_F_ACK != 0 => {
                let body = [&0_i32.to_le_bytes()[..], &request[..HEADER]].concat();
                answers.push(message(NLMSG_ERROR, 0, asked, &body));
            }
            Ok(()) => {}
        }
    }
    answers
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A request with no attributes: a header and a body.
    fn ask(kind: u16, flags: u16, seq: u32, body: &[u8]) -> Vec<u8> {
        message(kind, flags, Asked { seq, port: 0 }, body)
    }

    /// The messages of a datagram as type, flags, sequence, port and body.
    fn messages(mut datagram: &[u8]) -> Vec<(u16, u16, u32, u32, Vec<u8>)> {
        let mut found = Vec::new();
        while !datagram.is_empty() {
            let field = |at: usize| u32::from_le_bytes(datagram[at..at + 4].try_into().unwrap());
            let length = field(0) as usize;
            found.push((
                u16::from_le_bytes([datagram[4], datagram[5]]),
                u16::from_le_bytes([datagram[6], datagram[7]]),
                field(8),
                field(12),
                datagram[HEADER..length].to_vec(),
            ));
            datagram = &datagram[length.next_multiple_of(4)..];
        }
        found
    }

    fn answer(sent: &[u8], port: u32) -> Vec<Vec<u8>> {
        super::answer(&NetNs::boot(), sent, port, true, &|_| Err(Errno::ESRCH))
    }

    /// The attributes after the first `skip` bytes of a body.
    fn after(body: &[u8], skip: usize) -> Vec<(u16, Vec<u8>)> {
        let mut rest = &body[skip..];
        let mut found = Vec::new();
        while rest.len() >= 4 {
            let length = usize::from(u16::from_le_bytes([rest[0], rest[1]]));
            found.push((
                u16::from_le_bytes([rest[2], rest[3]]),
                rest[4..length].to_vec(),
            ));
            rest = &rest[length.next_multiple_of(4).min(rest.len())..];
        }
        found
    }

    #[test]
    fn a_dump_of_links_names_both_interfaces_and_ends_with_done() {
        let answers = answer(
            &ask(RTM_GETLINK, NLM_F_REQUEST | NLM_F_DUMP, 7, &[0; 16]),
            42,
        );
        assert_eq!(answers.len(), 2);
        let links = messages(&answers[0]);
        assert_eq!(links.len(), 2);
        for ((kind, flags, seq, port, body), interface) in
            links.iter().zip(NetNs::boot().interfaces())
        {
            assert_eq!(
                (*kind, *flags, *seq, *port),
                (RTM_NEWLINK, NLM_F_MULTI, 7, 42)
            );
            assert_eq!(body[4..8], interface.index.to_le_bytes());
            let name = after(body, 16)
                .into_iter()
                .find(|(kind, _)| *kind == IFLA_IFNAME);
            assert_eq!(name.expect("a name").1, name_of(&interface));
        }
        let done = messages(&answers[1]);
        assert_eq!((done[0].0, done[0].2, done[0].3), (NLMSG_DONE, 7, 42));
    }

    #[test]
    fn a_dump_of_addresses_gives_each_family_or_the_one_asked_for() {
        let both = answer(&ask(RTM_GETADDR, NLM_F_REQUEST | NLM_F_DUMP, 1, &[0; 8]), 9);
        let found = messages(&both[0]);
        let families: Vec<u8> = found.iter().map(|message| message.4[0]).collect();
        assert_eq!(families, [2, 2, 10, 10]);
        let (prefix, scope) = (found[0].4[1], found[0].4[3]);
        assert_eq!((prefix, scope), (8, SCOPE_HOST));
        let local = after(&found[1].4, 8)
            .into_iter()
            .find(|(kind, _)| *kind == IFA_LOCAL);
        assert_eq!(local.expect("an address").1, RELAY_V4.octets());
        let broadcast = after(&found[1].4, 8)
            .into_iter()
            .find(|(kind, _)| *kind == IFA_BROADCAST);
        assert_eq!(broadcast.expect("a broadcast address").1, [10, 0, 2, 255]);

        let v6 = answer(
            &ask(
                RTM_GETADDR,
                NLM_F_REQUEST | NLM_F_DUMP,
                1,
                &[10, 0, 0, 0, 0, 0, 0, 0],
            ),
            9,
        );
        let families: Vec<u8> = messages(&v6[0])
            .iter()
            .map(|message| message.4[0])
            .collect();
        assert_eq!(families, [10, 10]);
    }

    #[test]
    fn what_is_not_answered_is_an_error_about_the_request() {
        // RTM_GETROUTE.
        let request = ask(26, NLM_F_REQUEST | NLM_F_DUMP, 3, &[0; 12]);
        let answers = answer(&request, 5);
        let (kind, _, seq, port, body) = messages(&answers[0]).remove(0);
        assert_eq!((kind, seq, port), (NLMSG_ERROR, 3, 5));
        assert_eq!(body[..4], (-Errno::EOPNOTSUPP.as_raw()).to_le_bytes());
        assert_eq!(body[4..], request[..]);
        // A link there is not, and one there is.
        let mut body = [0; 16];
        body[4] = 9;
        let missing = answer(&ask(RTM_GETLINK, NLM_F_REQUEST, 4, &body), 5);
        assert_eq!(messages(&missing[0])[0].0, NLMSG_ERROR);
        body[4] = 2;
        let found = answer(&ask(RTM_GETLINK, NLM_F_REQUEST, 4, &body), 5);
        assert_eq!(messages(&found[0])[0].0, RTM_NEWLINK);
        // What asks nothing gets nothing, and neither does half a header.
        assert!(answer(&ask(NLMSG_DONE, NLM_F_REQUEST, 1, &[]), 5).is_empty());
        assert!(answer(&ask(RTM_GETLINK, 0, 1, &[0; 16]), 5).is_empty());
        assert!(answer(&[1, 2, 3], 5).is_empty());
    }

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

    fn change(ns: &Rc<NetNs>, kind: u16, flags: u16, body: &[u8], to: &Rc<NetNs>) -> i32 {
        let sent = ask(kind, NLM_F_REQUEST | NLM_F_ACK | flags, 1, body);
        let answers = super::answer(ns, &sent, 1, true, &|_| Ok(Rc::clone(to)));
        let (kind, _, _, _, body) = messages(&answers[0]).remove(0);
        assert_eq!(kind, NLMSG_ERROR);
        i32::from_le_bytes(body[..4].try_into().expect("four"))
    }

    fn of_link(index: u32, up: bool, more: &[(u16, &[u8])]) -> Vec<u8> {
        let mut body = vec![0; 4];
        body.extend_from_slice(&index.to_le_bytes());
        body.extend_from_slice(&u32::from(up).to_le_bytes());
        body.extend_from_slice(&u32::from(up).to_le_bytes());
        for (kind, value) in more {
            attribute(&mut body, *kind, value);
        }
        body
    }

    fn of_address(index: u32, ip: [u8; 4], prefix: u8) -> Vec<u8> {
        let mut body = vec![2, prefix, 0, 0];
        body.extend_from_slice(&index.to_le_bytes());
        attribute(&mut body, IFA_LOCAL, &ip);
        body
    }

    #[test]
    fn a_pair_joins_two_namespaces_once_both_ends_are_up() {
        let (one, two) = (
            NetNs::made(100, UserNsRef::BOOT),
            NetNs::made(101, UserNsRef::BOOT),
        );
        let far = IpAddr::from([10, 1, 0, 2]);
        assert!(matches!(
            one.route(IpAddr::V4(Ipv4Addr::LOCALHOST)),
            Err(Errno::ENETUNREACH)
        ));
        assert_eq!(
            change(&one, RTM_NEWLINK, 0, &of_link(1, true, &[]), &two),
            0
        );
        assert!(matches!(
            one.route(IpAddr::V4(Ipv4Addr::LOCALHOST)),
            Ok(Route::Here(_))
        ));

        let mut peer = vec![0; IFINFOMSG];
        attribute(&mut peer, IFLA_IFNAME, b"far\0");
        attribute(&mut peer, IFLA_NET_NS_PID, &7_u32.to_le_bytes());
        let mut data = Vec::new();
        attribute(&mut data, VETH_INFO_PEER, &peer);
        let mut info = Vec::new();
        attribute(&mut info, IFLA_INFO_KIND, b"veth\0");
        attribute(&mut info, IFLA_INFO_DATA, &data);
        let make = of_link(
            0,
            false,
            &[(IFLA_IFNAME, b"near\0"), (IFLA_LINKINFO, &info)],
        );
        let create = NLM_F_CREATE | NLM_F_EXCL;
        assert_eq!(change(&one, RTM_NEWLINK, create, &make, &two), 0);
        assert_eq!(
            change(&one, RTM_NEWLINK, create, &make, &two),
            -Errno::EEXIST.as_raw()
        );
        let index = |ns: &NetNs| ns.interfaces().last().expect("an end").index;
        let (near, other) = (index(&one), index(&two));
        assert_eq!(two.interfaces().len(), 2);

        for (ns, at, ip) in [(&one, near, [10, 1, 0, 1]), (&two, other, [10, 1, 0, 2])] {
            assert_eq!(
                change(ns, RTM_NEWADDR, create, &of_address(at, ip, 24), &two),
                0
            );
        }
        assert!(matches!(one.route(far), Err(Errno::ENETUNREACH)), "down");
        assert_eq!(
            change(&one, RTM_NEWLINK, 0, &of_link(near, true, &[]), &two),
            0
        );
        assert!(
            matches!(one.route(far), Err(Errno::EHOSTUNREACH)),
            "no carrier"
        );
        assert_eq!(
            change(&two, RTM_NEWLINK, 0, &of_link(other, true, &[]), &two),
            0
        );
        let Ok(Route::There(ns, source)) = one.route(far) else {
            panic!("the pair leads there");
        };
        assert_eq!((ns.ino, source), (101, IpAddr::from([10, 1, 0, 1])));
        assert!(matches!(
            one.route(IpAddr::from([10, 1, 0, 9])),
            Err(Errno::EHOSTUNREACH)
        ));
        assert!(matches!(
            one.route(IpAddr::from([8, 8, 8, 8])),
            Err(Errno::ENETUNREACH)
        ));

        // One end goes with the namespace of the other.
        drop((ns, two));
        assert_eq!(one.interfaces().len(), 1);
    }

    #[test]
    fn who_may_not_change_an_interface_is_told_so() {
        let ns = NetNs::made(100, UserNsRef::BOOT);
        let sent = ask(RTM_NEWLINK, NLM_F_REQUEST, 1, &of_link(1, true, &[]));
        let answers = super::answer(&ns, &sent, 1, false, &|_| Err(Errno::ESRCH));
        let body = &messages(&answers[0])[0].4;
        assert_eq!(body[..4], (-Errno::EPERM.as_raw()).to_le_bytes());
        let set = |able| super::request(&ns, SIOCSIFFLAGS, b"lo", IFF_UP, able);
        assert_eq!(set(false), Err(Errno::EPERM));
        assert_eq!(set(true), Ok(Vec::new()));
        assert!(ns.has(IpAddr::from([127, 0, 0, 5])));
    }
}
