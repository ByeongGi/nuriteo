//! The routing socket, `NETLINK_ROUTE`, which `ip`, `getifaddrs` and container tools use: it
//! dumps, makes, changes and deletes links, addresses, routes, the rules that choose among
//! tables of them, and neighbours, and tells the sockets of a group what changed.
//!
//! Of the kinds of links there are `dummy`, `veth`, `bridge`, `vlan` and `macvlan`, and `tun` is
//! shown, which `/dev/net/tun` makes ([`crate::inet`]); any other is `EOPNOTSUPP`, as in a Linux
//! without its module. Routes with several ways and the parts of a bridge
//! that are switches' own (VLANs, the spanning tree) are `EOPNOTSUPP`.

use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::net::{IpAddr, Ipv4Addr};
use std::rc::Rc;

use super::netif::{
    ARPHRD_NONE, Address, ENTRY_BYTES, IFF_UP, Interface, Link, NAME_MAX, NetNs, Pair,
    SCOPE_UNIVERSE, Tap, Way, link_local, set_mtu, valid_name,
};
use super::netlink::{
    Answers, Asked, HEADER, NLM_F_ACK, NLM_F_APPEND, NLM_F_CREATE, NLM_F_DUMP, NLM_F_DUMP_FILTERED,
    NLM_F_EXCL, NLM_F_MULTI, NLM_F_REPLACE, NLM_F_REQUEST, NLMSG_DONE, NLMSG_ERROR, NLMSG_MIN_TYPE,
    attribute, attributes, message, refusal, value_of, word,
};
use crate::abi::{Errno, socket};
use crate::inet::fib::{self, Flow, Hop, Prefix, Route, Rule, TABLE_LOCAL, TABLE_MAIN};
use crate::inet::upper::{ETH_VLAN, Mode, Upper, UpperKind};
use crate::inet::{Neighbour, Nud};

const RTM_NEWLINK: u16 = 16;
const RTM_DELLINK: u16 = 17;
const RTM_GETLINK: u16 = 18;
const RTM_SETLINK: u16 = 19;
const RTM_NEWADDR: u16 = 20;
const RTM_DELADDR: u16 = 21;
const RTM_GETADDR: u16 = 22;
const RTM_NEWROUTE: u16 = 24;
const RTM_DELROUTE: u16 = 25;
const RTM_GETROUTE: u16 = 26;
const RTM_NEWNEIGH: u16 = 28;
const RTM_DELNEIGH: u16 = 29;
const RTM_GETNEIGH: u16 = 30;
const RTM_NEWRULE: u16 = 32;
const RTM_DELRULE: u16 = 33;
const RTM_GETRULE: u16 = 34;
const RTM_NEWNSID: u16 = 88;
const RTM_GETNSID: u16 = 90;

/// `RTNLGRP_*`: the groups that are told what changed.
const GROUP_LINK: u32 = 1;
const GROUP_NEIGH: u32 = 3;
const GROUP_ADDRESS: [u32; 2] = [5, 9];
const GROUP_ROUTE: [u32; 2] = [7, 11];
const GROUP_RULE: [u32; 2] = [8, 19];

/// The addresses an interface may have; Linux has no limit but memory.
const ADDRESSES_MAX: usize = 4096;

const IFLA_ADDRESS: u16 = 1;
const IFLA_BROADCAST: u16 = 2;
const IFLA_IFNAME: u16 = 3;
const IFLA_MTU: u16 = 4;
const IFLA_LINK: u16 = 5;
const IFLA_QDISC: u16 = 6;
const IFLA_MASTER: u16 = 10;
const IFLA_TXQLEN: u16 = 13;
const IFLA_OPERSTATE: u16 = 16;
const IFLA_LINKMODE: u16 = 17;
const IFLA_LINKINFO: u16 = 18;
const IFLA_NET_NS_PID: u16 = 19;
const IFLA_STATS64: u16 = 23;
const IFLA_GROUP: u16 = 27;
const IFLA_NET_NS_FD: u16 = 28;
const IFLA_LINK_NETNSID: u16 = 37;
/// Bytes of `struct rtnl_link_stats64`.
const STATS64: usize = 200;
/// In `IFLA_LINKINFO`: what kind of interface, and what only that kind has.
const IFLA_INFO_KIND: u16 = 1;
const IFLA_INFO_DATA: u16 = 2;
const IFLA_INFO_SLAVE_KIND: u16 = 4;
/// In the data of a bridge, what it has to be without.
const IFLA_BR_STP_STATE: u16 = 5;
const IFLA_BR_VLAN_FILTERING: u16 = 7;
/// In the data of a `veth`: an `ifinfomsg` and the attributes of the other end.
const VETH_INFO_PEER: u16 = 1;
/// Bytes of `struct ifinfomsg` and of `struct ifaddrmsg`.
const IFINFOMSG: usize = 16;
const IFADDRMSG: usize = 8;

const IFA_ADDRESS: u16 = 1;
const IFA_LOCAL: u16 = 2;
const IFA_LABEL: u16 = 3;
const IFA_BROADCAST: u16 = 4;
const IFA_CACHEINFO: u16 = 6;
const IFA_FLAGS: u16 = 8;
const IFA_PROTO: u16 = 11;
/// `IFAPROT_*`: the kernel gave it to the loopback, or for the link.
const PROTO_LOOPBACK: u8 = 1;
const PROTO_LINK: u8 = 3;
/// An address that was configured, and does not expire.
const IFA_F_SECONDARY: u8 = 0x1;
const IFA_F_PERMANENT: u8 = 0x80;
const IFA_F_NOPREFIXROUTE: u32 = 0x200;

/// Bytes of `struct rtmsg`, `struct ndmsg` and `struct fib_rule_hdr`.
const RTMSG: usize = 12;

const RTA_DST: u16 = 1;
const RTA_SRC: u16 = 2;
const RTA_IIF: u16 = 3;
const RTA_OIF: u16 = 4;
const RTA_GATEWAY: u16 = 5;
const RTA_PRIORITY: u16 = 6;
const RTA_PREFSRC: u16 = 7;
const RTA_METRICS: u16 = 8;
const RTA_MULTIPATH: u16 = 9;
const RTA_TABLE: u16 = 15;
const RTA_MARK: u16 = 16;
const RTA_VIA: u16 = 18;
const RTA_PREF: u16 = 20;
const RTA_ENCAP: u16 = 22;
/// In `RTA_METRICS`: the largest packet.
const RTAX_MTU: u16 = 2;
const RTNH_F_ONLINK: u32 = 4;
const RTNH_F_LINKDOWN: u32 = 16;
/// What was found for one address, and is no route of a table.
const RTM_F_CLONED: u32 = 0x200;
/// `RT_SCOPE_NOWHERE`, by which a request to delete says that any will do.
const SCOPE_NOWHERE: u8 = 255;

/// In a message about the number a namespace has in another, which is an `rtgenmsg`.
const RTGENMSG: usize = 4;
const NETNSA_NSID: u16 = 1;
const NETNSA_PID: u16 = 2;
const NETNSA_FD: u16 = 3;

const NDA_DST: u16 = 1;
const NDA_LLADDR: u16 = 2;

const FRA_DST: u16 = 1;
const FRA_SRC: u16 = 2;
const FRA_IIFNAME: u16 = 3;
const FRA_PRIORITY: u16 = 6;
const FRA_FWMARK: u16 = 10;
const FRA_SUPPRESS_PREFIXLEN: u16 = 14;
const FRA_TABLE: u16 = 15;
const FRA_FWMASK: u16 = 16;
const FRA_OIFNAME: u16 = 17;
const FRA_PROTOCOL: u16 = 21;
const FIB_RULE_INVERT: u32 = 2;

fn name_of(interface: &Interface) -> Vec<u8> {
    [interface.name.as_bytes(), &[0]].concat()
}

/// `RTM_NEWLINK`, or another `kind` of message: an `ifinfomsg` and what a link has.
fn link(ns: &NetNs, interface: &Interface, flags: u16, asked: Asked) -> Vec<u8> {
    let mut body = vec![0, 0];
    body.extend_from_slice(&interface.hardware().to_le_bytes());
    body.extend_from_slice(&interface.index.to_le_bytes());
    body.extend_from_slice(&ns.flags(interface).to_le_bytes());
    body.extend_from_slice(&0_u32.to_le_bytes());
    attribute(&mut body, IFLA_IFNAME, &name_of(interface));
    attribute(&mut body, IFLA_TXQLEN, &interface.queue.to_le_bytes());
    attribute(&mut body, IFLA_OPERSTATE, &[ns.state(interface)]);
    attribute(&mut body, IFLA_LINKMODE, &[0]);
    attribute(&mut body, IFLA_MTU, &interface.mtu.to_le_bytes());
    attribute(&mut body, IFLA_GROUP, &0_u32.to_le_bytes());
    // What is sent does not wait in a queue.
    attribute(&mut body, IFLA_QDISC, b"noqueue\0");
    // A tunnel of packets has no address of its own.
    if interface.hardware() != ARPHRD_NONE {
        attribute(&mut body, IFLA_ADDRESS, &interface.mac);
        attribute(&mut body, IFLA_BROADCAST, &interface.broadcast_mac());
    }
    // An index means something only in the namespace it is of, which has a number here.
    if let Some((of, peer)) = interface.peer() {
        attribute(&mut body, IFLA_LINK, &peer.to_le_bytes());
        if of.ino != ns.ino {
            attribute(&mut body, IFLA_LINK_NETNSID, &ns.id_of(&of).to_le_bytes());
        }
    }
    if let Some(master) = interface.master {
        attribute(&mut body, IFLA_MASTER, &master.to_le_bytes());
    }
    let stats = &interface.stats;
    let (rx, tx, dropped) = (stats.rx.get(), stats.tx.get(), stats.dropped.get());
    let counters = [rx.0, tx.0, rx.1, tx.1, 0, 0, dropped.0, dropped.1];
    let mut counted: Vec<u8> = counters.iter().flat_map(|one| one.to_le_bytes()).collect();
    counted.resize(STATS64, 0);
    attribute(&mut body, IFLA_STATS64, &counted);
    let kind = match interface.link {
        Link::Veth(..) => Some(&b"veth\0"[..]),
        Link::Dummy => Some(&b"dummy\0"[..]),
        Link::Bridge(_) => Some(&b"bridge\0"[..]),
        Link::Tun(_) => Some(&b"tun\0"[..]),
        Link::Upper(ref upper) => Some(match upper.kind {
            UpperKind::Vlan(_) => &b"vlan\0"[..],
            UpperKind::Macvlan(_) => &b"macvlan\0"[..],
        }),
        Link::Loopback | Link::Relay => None,
    };
    if let Some(kind) = kind {
        let mut info = Vec::new();
        attribute(&mut info, IFLA_INFO_KIND, kind);
        if interface.master.is_some() {
            attribute(&mut info, IFLA_INFO_SLAVE_KIND, b"bridge\0");
        }
        if let Link::Tun(tap) = &interface.link {
            attribute(&mut info, IFLA_INFO_DATA, &tap_data(tap));
        }
        if let Link::Upper(upper) = &interface.link {
            attribute(&mut info, IFLA_INFO_DATA, &upper_data(upper));
        }
        attribute(&mut body, IFLA_LINKINFO, &info);
    }
    message(RTM_NEWLINK, flags, asked, &body)
}

const IFLA_VLAN_ID: u16 = 1;
const IFLA_VLAN_FLAGS: u16 = 2;
const IFLA_VLAN_PROTOCOL: u16 = 5;
/// `VLAN_FLAG_REORDER_HDR`: who looks at a frame does not see the tag.
const VLAN_REORDER: u32 = 1;
const IFLA_MACVLAN_MODE: u16 = 1;
const MODES: [(u32, Mode); 3] = [(1, Mode::Private), (2, Mode::Vepa), (4, Mode::Bridge)];

/// What is told of an interface on top of another.
fn upper_data(upper: &Upper) -> Vec<u8> {
    let mut data = Vec::new();
    match upper.kind {
        UpperKind::Vlan(id) => {
            attribute(&mut data, IFLA_VLAN_PROTOCOL, &ETH_VLAN.to_be_bytes());
            attribute(&mut data, IFLA_VLAN_ID, &id.to_le_bytes());
            let flags = [VLAN_REORDER, u32::MAX].map(u32::to_le_bytes).concat();
            attribute(&mut data, IFLA_VLAN_FLAGS, &flags);
        }
        UpperKind::Macvlan(mode) => {
            let known = MODES.iter().find(|(_, known)| *known == mode);
            let number = known.map_or(0, |(number, _)| *number);
            attribute(&mut data, IFLA_MACVLAN_MODE, &number.to_le_bytes());
        }
    }
    data
}

/// What a request for an interface on top of another says it is to be.
fn upper_asked(kind: &[u8], data: &[(u16, &[u8])]) -> Result<UpperKind, Errno> {
    let half =
        |value: &[u8]| -> Result<[u8; 2], Errno> { value.try_into().map_err(|_| Errno::ERANGE) };
    if kind == b"vlan" {
        if let Some(protocol) = value_of(data, IFLA_VLAN_PROTOCOL)
            && half(protocol)? != ETH_VLAN.to_be_bytes()
        {
            return Err(Errno::EPROTONOSUPPORT);
        }
        // What else Linux can do with the tag is not here.
        if let Some(flags) = value_of(data, IFLA_VLAN_FLAGS)
            && word(flags, 0)? & word(flags, 4)? & !VLAN_REORDER != 0
        {
            return Err(Errno::EOPNOTSUPP);
        }
        let id = value_of(data, IFLA_VLAN_ID).ok_or(Errno::EINVAL)?;
        return match u16::from_le_bytes(half(id)?) {
            id @ 0..4095 => Ok(UpperKind::Vlan(id)),
            _ => Err(Errno::ERANGE),
        };
    }
    let Some(mode) = value_of(data, IFLA_MACVLAN_MODE) else {
        return Ok(UpperKind::Macvlan(Mode::Vepa));
    };
    let mode = word(mode, 0)?;
    let known = MODES.iter().find(|(number, _)| *number == mode);
    match (known, mode) {
        (Some((_, mode)), _) => Ok(UpperKind::Macvlan(*mode)),
        // Passing all through, and choosing by the source.
        (None, 8 | 16) => Err(Errno::EOPNOTSUPP),
        (None, _) => Err(Errno::EINVAL),
    }
}

/// What is told of a `tun` or `tap` interface, as `ip tuntap` asks for it.
fn tap_data(tap: &Tap) -> Vec<u8> {
    const OWNER: u16 = 1;
    const GROUP: u16 = 2;
    const TYPE: u16 = 3;
    const PI: u16 = 4;
    const VNET_HDR: u16 = 5;
    const PERSIST: u16 = 6;
    const MULTI_QUEUE: u16 = 7;
    let mut data = Vec::new();
    let (owner, group) = tap.owner.get();
    for (kind, id) in [(OWNER, owner), (GROUP, group)] {
        if let Some(id) = id {
            attribute(&mut data, kind, &id.to_le_bytes());
        }
    }
    let info = tap.file().is_some_and(|file| file.borrow().info);
    for (kind, value) in [
        (TYPE, if tap.ethernet { 2 } else { 1 }),
        (PI, u8::from(info)),
        (VNET_HDR, 0),
        (PERSIST, u8::from(tap.persist.get())),
        (MULTI_QUEUE, 0),
    ] {
        attribute(&mut data, kind, &[value]);
    }
    data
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
    let more = if own.no_route { IFA_F_NOPREFIXROUTE } else { 0 };
    let second = if interface.is_secondary(own) {
        IFA_F_SECONDARY
    } else {
        0
    };
    body[2] |= second;
    let flags = u32::from(IFA_F_PERMANENT | second) | more;
    attribute(&mut body, IFA_FLAGS, &flags.to_le_bytes());
    // Valid and preferred for ever, and made and changed at no known time.
    let times = [u32::MAX, u32::MAX, 0, 0].map(u32::to_le_bytes).concat();
    attribute(&mut body, IFA_CACHEINFO, &times);
    if own.ip.is_ipv6() && (own.ip.is_loopback() || link_local(own.ip)) {
        let by = if own.ip.is_loopback() {
            PROTO_LOOPBACK
        } else {
            PROTO_LINK
        };
        attribute(&mut body, IFA_PROTO, &[by]);
    }
    message(RTM_NEWADDR, NLM_F_MULTI, asked, &body)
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
            ns.set_mac(index, Some(mac))?;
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
        if let Some(master) = value_of(&self.found, IFLA_MASTER) {
            ns.set_master(index, Some(word(master, 0)?))?;
        }
        // With no bits named in `change`, all of them are meant, where there are any.
        let change = if self.change == 0 {
            self.flags
        } else {
            self.change
        };
        if change & IFF_UP != 0 {
            ns.bring(index, self.flags & IFF_UP != 0)?;
        }
        Ok(())
    }
}

/// `RTM_NEWLINK`: changes the link named, or with `NLM_F_CREATE` makes it.
fn new_link(ns: &Rc<NetNs>, flags: u16, body: &[u8], find: Find<'_>) -> Result<(), Errno> {
    let asked = LinkAsked::read(body)?;
    if u32::from(body[0]) != socket::AF_UNSPEC {
        return Err(Errno::EOPNOTSUPP);
    }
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
        b"bridge" => {
            let data = value_of(&info, IFLA_INFO_DATA).map(attributes);
            let data = data.unwrap_or_default();
            for kind in [IFLA_BR_STP_STATE, IFLA_BR_VLAN_FILTERING] {
                let value = value_of(&data, kind).unwrap_or(&[]);
                if value.iter().any(|byte| *byte != 0) {
                    return Err(Errno::EOPNOTSUPP);
                }
            }
            let index = home.add(asked.name()?, "bridge", Link::Bridge(Rc::default()))?;
            plain.apply(&home, index, find)
        }
        kind @ (b"vlan" | b"macvlan") => {
            let data = value_of(&info, IFLA_INFO_DATA).map(attributes);
            let kind = upper_asked(kind, &data.unwrap_or_default())?;
            let lower = value_of(&asked.found, IFLA_LINK).ok_or(Errno::EINVAL)?;
            let lower = ns.device(word(lower, 0)?).ok_or(Errno::ENODEV)?;
            if let Some(mtu) = value_of(&asked.found, IFLA_MTU)
                && word(mtu, 0)? > lower.mtu
            {
                return Err(Errno::EINVAL);
            }
            let upper = Upper::on(ns, &lower, kind)?;
            let index = ns.add_upper(&home, asked.name()?, &upper, &lower)?;
            let done = plain.apply(&home, index, find);
            if done.is_err() {
                home.remove(index)?;
            }
            done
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
            let pair = Pair::new();
            let other = other_ns.add(other_name, "veth", Link::Veth(Rc::clone(&pair), 1))?;
            pair.put(1, &other_ns, other);
            let own = match home.add(asked.name()?, "veth", Link::Veth(Rc::clone(&pair), 0)) {
                Ok(own) => own,
                Err(errno) => {
                    other_ns.remove(other)?;
                    return Err(errno);
                }
            };
            pair.put(0, &home, own);
            let mut done = plain.apply(&home, own, find);
            if let (Ok(()), Some(peer)) = (done, &peer) {
                let mut peer = LinkAsked {
                    found: peer.found.clone(),
                    ..*peer
                };
                (peer.found).retain(|(kind, _)| ![IFLA_NET_NS_PID, IFLA_NET_NS_FD].contains(kind));
                peer.index = 0;
                done = peer.apply(&other_ns, other, find);
            }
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
    let asked = match value_of(&found, IFA_FLAGS) {
        Some(flags) => word(flags, 0)?,
        None => u32::from(body[2]),
    };
    made.no_route = asked & IFA_F_NOPREFIXROUTE != 0;
    if add && !ns.room_for(ENTRY_BYTES) {
        return Err(Errno::ENOBUFS);
    }
    let mut gone = Vec::new();
    ns.change(index, |device| {
        // The relay's addresses are the host's to say.
        if matches!(device.link, Link::Relay) {
            return Err(Errno::EOPNOTSUPP);
        }
        if add && ip.is_ipv6() && device.conf.disable_v6 {
            return Err(Errno::EACCES);
        }
        let same = |known: &Address| known.ip == ip && known.prefix == prefix;
        let there = device.addresses.iter().position(same);
        match (add, there) {
            (false, None) => return Err(Errno::EADDRNOTAVAIL),
            (false, Some(at)) => {
                // Those that were made second to it go too, unless the next of them is to
                // take its place.
                let first = device.addresses[at];
                if !device.conf.promotes && !device.is_secondary(&first) {
                    let second = |other: &Address| other.ip != ip && other.beside(&first);
                    gone.extend(
                        device
                            .addresses
                            .iter()
                            .filter(|other| second(other))
                            .map(|one| one.ip),
                    );
                }
                (device.addresses_mut()).retain(|known| {
                    !same(known) && !(gone.contains(&known.ip) && known.beside(&first))
                });
            }
            (true, Some(_)) if flags & NLM_F_REPLACE == 0 => return Err(Errno::EEXIST),
            (true, Some(at)) => device.addresses_mut()[at] = made,
            (true, None) if device.addresses.len() >= ADDRESSES_MAX => {
                return Err(Errno::ENOBUFS);
            }
            (true, None) => device.addresses_mut().push(made),
        }
        Ok(())
    })??;
    if !add {
        // What was to come from it goes with it.
        gone.push(ip);
        let gone = |source: IpAddr| gone.contains(&source);
        (ns.fib.borrow_mut().routes).retain(|route| !route.source.is_some_and(gone));
    }
    ns.follow(index);
    Ok(())
}

// ---- Routes --------------------------------------------------------------------------------

fn bytes_of(ip: IpAddr) -> Vec<u8> {
    match ip {
        IpAddr::V4(ip) => ip.octets().to_vec(),
        IpAddr::V6(ip) => ip.octets().to_vec(),
    }
}

/// An address as the attributes of a request of `family` have one.
fn address_of(v4: bool, value: &[u8]) -> Result<IpAddr, Errno> {
    if v4 {
        let ip: [u8; 4] = value
            .get(..4)
            .ok_or(Errno::EINVAL)?
            .try_into()
            .expect("four");
        Ok(ip.into())
    } else {
        let ip: [u8; 16] = value
            .get(..16)
            .ok_or(Errno::EINVAL)?
            .try_into()
            .expect("sixteen");
        Ok(ip.into())
    }
}

/// Whether a request is about IPv4: `None` for both, or a family without routes.
fn family(body: &[u8]) -> Result<Option<bool>, Errno> {
    match u32::from(*body.first().ok_or(Errno::EINVAL)?) {
        socket::AF_INET => Ok(Some(true)),
        socket::AF_INET6 => Ok(Some(false)),
        socket::AF_UNSPEC => Ok(None),
        _ => Err(Errno::EOPNOTSUPP),
    }
}

fn family_byte(v4: bool) -> u8 {
    u8::try_from(if v4 {
        socket::AF_INET
    } else {
        socket::AF_INET6
    })
    .expect("a family")
}

/// The eight bits an old header has for the number of a table.
fn table_byte(table: u32) -> u8 {
    u8::try_from(table).unwrap_or(252)
}

/// An `rtmsg` and the attributes of a route, or with `found` of the way to one address.
fn route(
    ns: &NetNs,
    kind: u16,
    route: &Route,
    found: Option<(&Way, IpAddr)>,
    flags: u16,
    asked: Asked,
) -> Vec<u8> {
    let v4 = route.to.ip.is_ipv4();
    let onlink = route.hop.is_some_and(|hop| hop.onlink && hop.via.is_some());
    let length = match found {
        Some(_) if v4 => 32,
        Some(_) => 128,
        None => route.to.length,
    };
    let mut body = vec![family_byte(v4), length, 0, 0];
    body.extend_from_slice(&[table_byte(route.table), route.protocol]);
    body.extend_from_slice(&[route.scope, route.kind]);
    let more = if onlink { RTNH_F_ONLINK } else { 0 };
    let cloned = if found.is_some() { RTM_F_CLONED } else { 0 };
    let device = route.hop.and_then(|hop| ns.device(hop.device));
    let down = device.is_some_and(|device| !ns.carrier(&device));
    let down = if down { RTNH_F_LINKDOWN } else { 0 };
    body.extend_from_slice(&(more | cloned | down).to_le_bytes());
    attribute(&mut body, RTA_TABLE, &route.table.to_le_bytes());
    let to = found.map_or(route.to.ip, |(_, to)| to);
    if length > 0 {
        attribute(&mut body, RTA_DST, &bytes_of(to));
    }
    if route.metric != 0 {
        attribute(&mut body, RTA_PRIORITY, &route.metric.to_le_bytes());
    }
    let source = found.map_or(route.source, |(way, _)| Some(way.source));
    if let Some(source) = source {
        attribute(&mut body, RTA_PREFSRC, &bytes_of(source));
    }
    if let Some(via) = route.hop.and_then(|hop| hop.via) {
        attribute(&mut body, RTA_GATEWAY, &bytes_of(via));
    }
    if let Some(hop) = route.hop {
        attribute(&mut body, RTA_OIF, &hop.device.to_le_bytes());
    }
    if let Some(mtu) = route.mtu {
        let mut metrics = Vec::new();
        attribute(&mut metrics, RTAX_MTU, &mtu.to_le_bytes());
        attribute(&mut body, RTA_METRICS, &metrics);
    }
    if !v4 {
        attribute(&mut body, RTA_PREF, &[0]);
    }
    message(kind, flags, asked, &body)
}

/// What a request says of a route.
struct RouteAsked {
    route: Route,
    /// The metric, the interface and the protocol, where the request names them.
    metric: Option<u32>,
    device: Option<u32>,
    via: Option<IpAddr>,
}

impl RouteAsked {
    fn read(body: &[u8]) -> Result<Self, Errno> {
        let found = attributes(body.get(RTMSG..).ok_or(Errno::EINVAL)?);
        let v4 = family(body)?.ok_or(Errno::EAFNOSUPPORT)?;
        let [length, source_length, tos] = [body[1], body[2], body[3]];
        for kind in [RTA_MULTIPATH, RTA_ENCAP] {
            if value_of(&found, kind).is_some() {
                return Err(Errno::EOPNOTSUPP);
            }
        }
        // A route by where a packet is from, or by its class, is not here.
        if source_length != 0 || tos != 0 {
            return Err(Errno::EOPNOTSUPP);
        }
        if length > if v4 { 32 } else { 128 } {
            return Err(Errno::EINVAL);
        }
        let number = |kind| {
            value_of(&found, kind)
                .map(|value| word(value, 0))
                .transpose()
        };
        let ip = |kind| {
            value_of(&found, kind)
                .map(|value| address_of(v4, value))
                .transpose()
        };
        let to = ip(RTA_DST)?.unwrap_or(fib::any(v4));
        let net = Prefix::of(to, length);
        if v4 && net.ip != to {
            return Err(Errno::EINVAL);
        }
        let mut via = ip(RTA_GATEWAY)?;
        if let Some(raw) = value_of(&found, RTA_VIA) {
            let family = raw.get(..2).ok_or(Errno::EINVAL)?;
            if family != [family_byte(v4), 0] {
                return Err(Errno::EOPNOTSUPP);
            }
            via = Some(address_of(v4, &raw[2..])?);
        }
        let via = via.filter(|via| !via.is_unspecified());
        let metrics = value_of(&found, RTA_METRICS)
            .map(attributes)
            .unwrap_or_default();
        let mtu = value_of(&metrics, RTAX_MTU)
            .map(|mtu| word(mtu, 0))
            .transpose()?;
        let table = number(RTA_TABLE)?.unwrap_or(u32::from(body[4]));
        let (metric, device) = (
            number(RTA_PRIORITY)?,
            number(RTA_OIF)?.filter(|index| *index != 0),
        );
        let flags = word(body, 8)?;
        Ok(Self {
            metric,
            device,
            via,
            route: Route {
                table: if table == 0 { TABLE_MAIN } else { table },
                to: net,
                kind: body[7],
                protocol: body[5],
                scope: if v4 { body[6] } else { fib::SCOPE_UNIVERSE },
                metric: metric.unwrap_or(0),
                hop: None,
                source: ip(RTA_PREFSRC)?,
                mtu: mtu.filter(|mtu| *mtu != 0),
            },
        }
        .online(flags & RTNH_F_ONLINK != 0))
    }

    fn online(mut self, onlink: bool) -> Self {
        self.route.hop = self.device.map(|device| Hop {
            device,
            via: self.via,
            onlink,
        });
        if onlink && self.route.hop.is_none() {
            self.route.kind = 0;
        }
        self
    }

    /// The route it asks to be made, with what it leaves out.
    fn made(mut self, ns: &NetNs) -> Result<Route, Errno> {
        let v4 = self.route.to.ip.is_ipv4();
        if !v4 && self.route.metric == 0 {
            self.route.metric = 1024;
        }
        if self.route.table == TABLE_LOCAL {
            return Err(Errno::EOPNOTSUPP);
        }
        match self.route.kind {
            fib::UNICAST => {}
            fib::BLACKHOLE | fib::UNREACHABLE | fib::PROHIBIT | fib::THROW => {
                if self.via.is_some() || self.device.is_some() && v4 {
                    return Err(Errno::EINVAL);
                }
                // IPv6 has them lead to the loopback.
                self.route.hop = None;
                return Ok(self.route);
            }
            0 => return Err(Errno::EINVAL),
            _ => return Err(Errno::EOPNOTSUPP),
        }
        let onlink = self.route.hop.is_some_and(|hop| hop.onlink);
        let mut device = self.device;
        if let Some(via) = self.via {
            if ns.address_type(via, None) != fib::UNICAST {
                return Err(Errno::EINVAL);
            }
            let named = device.and_then(|index| ns.device(index));
            if onlink || link_local(via) {
                device.ok_or(Errno::EINVAL)?;
            } else {
                let way = ns.way(&Flow {
                    to: via,
                    from: None,
                    mark: 0,
                    input: None,
                    output: named.as_ref().map(|one| (one.index, one.name.as_str())),
                });
                // Who is next has to be on a link.
                let way = way.ok().filter(|way| {
                    let hop = way.route.hop;
                    hop.is_some_and(|hop| hop.via.is_none() && !hop.onlink)
                });
                let way = way.ok_or(if v4 {
                    Errno::ENETUNREACH
                } else {
                    Errno::EHOSTUNREACH
                })?;
                device = Some(way.device);
            }
        }
        let index = device.ok_or(Errno::ENODEV)?;
        let device = ns.device(index).ok_or(Errno::ENODEV)?;
        if !device.up {
            return Err(Errno::ENETDOWN);
        }
        if let Some(source) = self.route.source
            && ns.address_type(source, None) != fib::LOCAL
        {
            return Err(Errno::EINVAL);
        }
        self.route.hop = Some(Hop {
            device: index,
            via: self.via,
            onlink,
        });
        Ok(self.route)
    }

    /// Whether `known` is the route it asks to be deleted.
    fn means(&self, known: &Route) -> bool {
        let asked = &self.route;
        known.table == asked.table
            && known.to == asked.to
            && (asked.kind == 0 || asked.kind == known.kind)
            && (asked.protocol == 0 || asked.protocol == known.protocol)
            && ([SCOPE_NOWHERE, 0].contains(&asked.scope) || asked.scope == known.scope)
            && self.metric.is_none_or(|metric| metric == known.metric)
            && self
                .via
                .is_none_or(|via| known.hop.is_some_and(|hop| hop.via == Some(via)))
            && (self.device).is_none_or(|one| known.hop.is_some_and(|hop| hop.device == one))
            && asked
                .source
                .is_none_or(|source| known.source == Some(source))
    }
}

/// `RTM_GETROUTE` of one address.
fn get_route(ns: &NetNs, body: &[u8], asked: Asked) -> Result<Vec<u8>, Errno> {
    let found = attributes(body.get(RTMSG..).ok_or(Errno::EINVAL)?);
    let v4 = family(body)?.ok_or(Errno::EOPNOTSUPP)?;
    let number = |kind| {
        value_of(&found, kind)
            .map(|value| word(value, 0))
            .transpose()
    };
    let ip = |kind| {
        value_of(&found, kind)
            .map(|value| address_of(v4, value))
            .transpose()
    };
    let to = ip(RTA_DST)?.unwrap_or(fib::any(v4));
    let device = |kind| -> Result<Option<Interface>, Errno> {
        let index = number(kind)?.filter(|index| *index != 0);
        index
            .map(|index| ns.device(index).ok_or(Errno::ENODEV))
            .transpose()
    };
    let (input, output) = (device(RTA_IIF)?, device(RTA_OIF)?);
    let way = ns.way(&Flow {
        to,
        from: ip(RTA_SRC)?,
        mark: number(RTA_MARK)?.unwrap_or(0),
        input: input.as_ref().map(|device| device.name.as_str()),
        output: output
            .as_ref()
            .map(|device| (device.index, device.name.as_str())),
    })?;
    let mut shown = way.route.clone();
    if way.here() {
        shown.hop = shown.hop.map(|hop| Hop { device: 1, ..hop });
    }
    (shown.metric, shown.protocol) = (0, 0);
    shown.scope = fib::SCOPE_UNIVERSE;
    Ok(route(ns, RTM_NEWROUTE, &shown, Some((&way, to)), 0, asked))
}

// ---- Rules ---------------------------------------------------------------------------------

fn rule(kind: u16, rule: &Rule, flags: u16, asked: Asked) -> Vec<u8> {
    let invert = if rule.invert { FIB_RULE_INVERT } else { 0 };
    let mut body = vec![family_byte(rule.v4), rule.to.length, rule.from.length, 0];
    body.extend_from_slice(&[table_byte(rule.table), 0, 0, rule.action]);
    body.extend_from_slice(&invert.to_le_bytes());
    attribute(&mut body, FRA_TABLE, &rule.table.to_le_bytes());
    let suppress = rule.suppress.unwrap_or(u32::MAX);
    attribute(&mut body, FRA_SUPPRESS_PREFIXLEN, &suppress.to_le_bytes());
    attribute(&mut body, FRA_PROTOCOL, &[rule.protocol]);
    if rule.priority != 0 {
        attribute(&mut body, FRA_PRIORITY, &rule.priority.to_le_bytes());
    }
    for (kind, name) in [(FRA_IIFNAME, &rule.input), (FRA_OIFNAME, &rule.output)] {
        if let Some(name) = name {
            attribute(&mut body, kind, &[name.as_bytes(), &[0]].concat());
        }
    }
    if rule.mark != (0, 0) {
        attribute(&mut body, FRA_FWMARK, &rule.mark.0.to_le_bytes());
        attribute(&mut body, FRA_FWMASK, &rule.mark.1.to_le_bytes());
    }
    for (kind, prefix) in [(FRA_DST, rule.to), (FRA_SRC, rule.from)] {
        if prefix.length > 0 {
            attribute(&mut body, kind, &bytes_of(prefix.ip));
        }
    }
    message(kind, flags, asked, &body)
}

/// A rule as a request has it, and the priority it names.
fn rule_asked(body: &[u8]) -> Result<(Rule, Option<u32>), Errno> {
    let found = attributes(body.get(RTMSG..).ok_or(Errno::EINVAL)?);
    let v4 = family(body)?.ok_or(Errno::EAFNOSUPPORT)?;
    let number = |kind| {
        value_of(&found, kind)
            .map(|value| word(value, 0))
            .transpose()
    };
    // What no interface can be called is refused, as by the policy of Linux for a name.
    let name = |kind| {
        let Some(value) = value_of(&found, kind) else {
            return Ok(None);
        };
        let end = value.iter().position(|byte| *byte == 0);
        let name = &value[..end.unwrap_or(value.len())];
        if name.len() > NAME_MAX {
            return Err(Errno::ERANGE);
        }
        Ok(Some(String::from_utf8_lossy(name).into_owned()))
    };
    let prefix = |kind, length: u8| {
        if length > if v4 { 32 } else { 128 } {
            return Err(Errno::EINVAL);
        }
        let ip = value_of(&found, kind).map(|value| address_of(v4, value));
        Ok(Prefix::of(ip.transpose()?.unwrap_or(fib::any(v4)), length))
    };
    let known = [
        FRA_DST,
        FRA_SRC,
        FRA_IIFNAME,
        FRA_PRIORITY,
        FRA_FWMARK,
        FRA_SUPPRESS_PREFIXLEN,
        FRA_TABLE,
        FRA_FWMASK,
        FRA_OIFNAME,
        FRA_PROTOCOL,
    ];
    if body[3] != 0 || found.iter().any(|(kind, _)| !known.contains(kind)) {
        return Err(Errno::EOPNOTSUPP);
    }
    let priority = number(FRA_PRIORITY)?;
    let mark = number(FRA_FWMARK)?;
    let mask = number(FRA_FWMASK)?.unwrap_or(if mark.is_some() { u32::MAX } else { 0 });
    let mut made = Rule::new(
        v4,
        priority.unwrap_or(0),
        number(FRA_TABLE)?.unwrap_or(u32::from(body[4])),
    );
    made.action = body[7];
    made.to = prefix(FRA_DST, body[1])?;
    made.from = prefix(FRA_SRC, body[2])?;
    made.input = name(FRA_IIFNAME)?;
    made.output = name(FRA_OIFNAME)?;
    made.mark = (mark.unwrap_or(0), mask);
    made.suppress = number(FRA_SUPPRESS_PREFIXLEN)?.filter(|length| *length != u32::MAX);
    made.invert = word(body, 8)? & FIB_RULE_INVERT != 0;
    made.protocol = value_of(&found, FRA_PROTOCOL)
        .and_then(|value| value.first().copied())
        .unwrap_or(0);
    Ok((made, priority))
}

fn change_rule(ns: &NetNs, add: bool, flags: u16, body: &[u8]) -> Result<(), Errno> {
    let (rule, priority) = rule_asked(body)?;
    if add && !ns.room_for(2 * ENTRY_BYTES) {
        return Err(Errno::ENOMEM);
    }
    let mut fib = ns.fib.borrow_mut();
    if add {
        let action = [
            fib::TO_TABLE,
            fib::BLACKHOLE,
            fib::UNREACHABLE,
            fib::PROHIBIT,
        ];
        if !action.contains(&rule.action) {
            return Err(Errno::EOPNOTSUPP);
        }
        if rule.action == fib::TO_TABLE && rule.table == 0 {
            return Err(Errno::EINVAL);
        }
        return fib.add_rule(rule, priority, flags & NLM_F_EXCL != 0);
    }
    let all = fib::any(rule.v4);
    let at = fib.rules.iter().position(|known| {
        known.v4 == rule.v4
            && (rule.action == 0 || known.action == rule.action)
            && (rule.table == 0 || known.table == rule.table)
            && priority.is_none_or(|priority| known.priority == priority)
            && (rule.to == known.to || rule.to == Prefix { ip: all, length: 0 })
            && (rule.from == known.from || rule.from == Prefix { ip: all, length: 0 })
            && (rule.input.is_none() || rule.input == known.input)
            && (rule.output.is_none() || rule.output == known.output)
            && (rule.mark == (0, 0) || rule.mark == known.mark)
    });
    // The first, by which addresses are local, stays.
    let at = at.ok_or(Errno::ENOENT)?;
    fib.rules.remove(at);
    Ok(())
}

// ---- Neighbours ----------------------------------------------------------------------------

fn neighbour(
    kind: u16,
    (index, ip): (u32, IpAddr),
    known: &Neighbour,
    flags: u16,
    asked: Asked,
) -> Vec<u8> {
    let mut body = vec![family_byte(ip.is_ipv4()), 0, 0, 0];
    body.extend_from_slice(&index.to_le_bytes());
    body.extend_from_slice(&known.state.raw().to_le_bytes());
    body.extend_from_slice(&[0, fib::UNICAST]);
    attribute(&mut body, NDA_DST, &bytes_of(ip));
    if let Some(mac) = known.mac {
        attribute(&mut body, NDA_LLADDR, &mac);
    }
    message(kind, flags, asked, &body)
}

fn change_neighbour(ns: &NetNs, add: bool, flags: u16, body: &[u8]) -> Result<(), Errno> {
    let found = attributes(body.get(RTMSG..).ok_or(Errno::EINVAL)?);
    let v4 = family(body)?.ok_or(Errno::EAFNOSUPPORT)?;
    let (index, state) = (word(body, 4)?, u16::from_le_bytes([body[8], body[9]]));
    let device = ns.device(index).ok_or(Errno::ENODEV)?;
    let ip = address_of(v4, value_of(&found, NDA_DST).ok_or(Errno::EINVAL)?)?;
    if add && !ns.room_for(ENTRY_BYTES) {
        return Err(Errno::ENOBUFS);
    }
    let mut all = ns.neighbours.borrow_mut();
    if !add {
        return all.remove(&(index, ip)).map(drop).ok_or(Errno::ENOENT);
    }
    if !device.ethernet() {
        return Err(Errno::EINVAL);
    }
    let there = all.contains_key(&(index, ip));
    if !there && all.len() >= crate::inet::NEIGHBOURS_MAX {
        return Err(Errno::ENOBUFS);
    }
    if there && flags & NLM_F_EXCL != 0 {
        return Err(Errno::EEXIST);
    }
    if !there && flags & NLM_F_CREATE == 0 {
        return Err(Errno::ENOENT);
    }
    let mac = value_of(&found, NDA_LLADDR)
        .map(|mac| mac.try_into().map_err(|_| Errno::EINVAL))
        .transpose()?;
    let mut made = Neighbour::known(mac.ok_or(Errno::EINVAL)?);
    made.state = Nud::of(state).ok_or(Errno::EINVAL)?;
    all.insert((index, ip), made);
    Ok(())
}

// ---- What changed --------------------------------------------------------------------------

/// Everything a namespace tells of, by what it is: the group that hears of it, and the two
/// messages that say it is there and that it is gone.
pub(crate) type Picture = BTreeMap<(u8, Vec<u8>), (u32, Vec<u8>, u16)>;

/// What the routing sockets of `ns` could tell of it now.
pub(crate) fn picture(ns: &NetNs) -> Picture {
    let asked = Asked { seq: 0, port: 0 };
    let mut all = Picture::new();
    for one in ns.interfaces() {
        // What went through it is no news.
        let mut quiet = one.clone();
        quiet.stats = Rc::default();
        let index = one.index.to_le_bytes().to_vec();
        let told = link(ns, &quiet, 0, asked);
        all.insert((0, index.clone()), (GROUP_LINK, told, RTM_DELLINK));
        for own in one.addresses.iter() {
            let mut told = address(&one, own, asked);
            // It is the only one.
            told[6..8].copy_from_slice(&[0, 0]);
            let key = [&index[..], &bytes_of(own.ip), &[own.prefix]].concat();
            let group = GROUP_ADDRESS[usize::from(own.ip.is_ipv6())];
            all.insert((1, key), (group, told, RTM_DELADDR));
        }
    }
    let fib = ns.fib.borrow();
    for one in &fib.routes {
        let told = route(ns, RTM_NEWROUTE, one, None, 0, asked);
        let group = GROUP_ROUTE[usize::from(one.to.ip.is_ipv6())];
        all.insert((2, told[HEADER..].to_vec()), (group, told, RTM_DELROUTE));
    }
    for one in &fib.rules {
        let told = rule(RTM_NEWRULE, one, 0, asked);
        let group = GROUP_RULE[usize::from(!one.v4)];
        all.insert((3, told[HEADER..].to_vec()), (group, told, RTM_DELRULE));
    }
    for (at, known) in ns.neighbours.borrow().iter() {
        let told = neighbour(RTM_NEWNEIGH, *at, known, 0, asked);
        let key = [&at.0.to_le_bytes()[..], &bytes_of(at.1)].concat();
        all.insert((4, key), (GROUP_NEIGH, told, RTM_DELNEIGH));
    }
    all
}

/// The messages that say what became of one picture to be the other, each for its group.
pub(crate) fn news(before: &Picture, after: &Picture) -> Vec<(u32, Vec<u8>)> {
    let mut all = Vec::new();
    for (key, (group, told, gone)) in before.iter().rev() {
        if !after.contains_key(key) {
            let mut told = told.clone();
            told[4..6].copy_from_slice(&gone.to_le_bytes());
            all.push((*group, told));
        }
    }
    for (key, (group, told, _)) in after {
        if before.get(key).is_none_or(|(_, was, _)| was != told) {
            all.push((*group, told.clone()));
        }
    }
    all
}

/// Messages as datagrams, each with as many as a reader of a page or two takes.
fn datagrams(told: impl IntoIterator<Item = Vec<u8>>) -> Vec<Vec<u8>> {
    let mut all: Vec<Vec<u8>> = Vec::new();
    for one in told {
        match all.last_mut() {
            Some(last) if last.len() + one.len() <= 8192 => last.extend(one),
            _ => all.push(one),
        }
    }
    all
}

/// The order in which a table is told: of IPv4 by address, and of IPv6 what is in a network
/// before the network.
fn in_order(one: &Route, other: &Route) -> Ordering {
    let (a, b) = (one.to, other.to);
    let by_address = a.ip.cmp(&b.ip).then(b.length.cmp(&a.length));
    if a.ip.is_ipv4() || b.ip.is_ipv4() || a == b {
        return by_address;
    }
    if a.has(b.ip) && a.length < b.length {
        return Ordering::Greater;
    }
    if b.has(a.ip) && b.length < a.length {
        return Ordering::Less;
    }
    by_address
}

/// The number a namespace has in another.
fn namespace(id: i32, flags: u16, asked: Asked) -> Vec<u8> {
    let mut body = vec![0; RTGENMSG];
    attribute(&mut body, NETNSA_NSID, &id.to_le_bytes());
    message(RTM_NEWNSID, flags, asked, &body)
}

/// The namespace a request about its number names, and the number.
fn namespace_asked(body: &[u8], find: Find<'_>) -> Result<(Rc<NetNs>, i32), Errno> {
    let found = attributes(body.get(RTGENMSG..).ok_or(Errno::EINVAL)?);
    let number = |kind| {
        value_of(&found, kind)
            .map(|value| word(value, 0))
            .transpose()
    };
    let named = match (number(NETNSA_PID)?, number(NETNSA_FD)?) {
        (Some(pid), _) => Named::Pid(pid),
        (None, Some(fd)) => Named::Fd(fd),
        (None, None) => return Err(Errno::EINVAL),
    };
    let id = number(NETNSA_NSID)?.map_or(-1, u32::cast_signed);
    Ok((find(named)?, id))
}

/// `SIOCSIFADDR` and `SIOCDIFADDR` of IPv6: the request of a routing socket a `struct in6_ifreq`
/// is the same as. It has the address, the length of its prefix and the index of the interface.
pub(crate) fn address_by_request(ns: &NetNs, add: bool, entry: &[u8]) -> Result<(), Errno> {
    let prefix = u8::try_from(word(entry, 16)?).map_err(|_| Errno::EINVAL)?;
    let mut body = vec![family_byte(false), prefix, 0, SCOPE_UNIVERSE];
    body.extend_from_slice(&entry[20..24]);
    attribute(&mut body, IFA_LOCAL, &entry[..16]);
    change_address(ns, add, 0, &body)
}

/// `SIOCADDRT` and `SIOCDELRT`: the request of a routing socket a `struct rtentry` is the same
/// as. The interface is there by its index, or 0.
pub(crate) fn route_by_request(ns: &Rc<NetNs>, add: bool, entry: &[u8]) -> Result<(), Errno> {
    const RTF_UP: u16 = 1;
    const RTF_GATEWAY: u16 = 2;
    const RTF_HOST: u16 = 4;
    const RTF_MTU: u16 = 0x40;
    const RTF_REJECT: u16 = 0x200;
    let half = |at: usize| u16::from_le_bytes([entry[at], entry[at + 1]]);
    let ip = |at: usize| {
        let inet = u32::from(half(at)) == socket::AF_INET;
        inet.then(|| <[u8; 4]>::try_from(&entry[at + 4..at + 8]).expect("four bytes"))
    };
    let (flags, metric) = (half(56), half(80));
    let to = ip(8).ok_or(Errno::EAFNOSUPPORT)?;
    let mask = ip(40).unwrap_or([0; 4]);
    let length = if flags & RTF_HOST != 0 {
        32
    } else {
        u32::from_be_bytes(mask).leading_ones()
    };
    if flags & RTF_HOST == 0 && u32::from_be_bytes(mask).count_ones() != length {
        return Err(Errno::EINVAL);
    }
    if add && flags & RTF_UP == 0 {
        return Err(Errno::EINVAL);
    }
    let via = ip(24).filter(|_| flags & RTF_GATEWAY != 0);
    let kind = if flags & RTF_REJECT != 0 {
        fib::UNREACHABLE
    } else {
        fib::UNICAST
    };
    let scope = match (via, add) {
        (None, true) if kind == fib::UNICAST => fib::SCOPE_LINK,
        (_, true) => fib::SCOPE_UNIVERSE,
        (_, false) => SCOPE_NOWHERE,
    };
    let length = u8::try_from(length).expect("at most 32");
    let protocol = if add { fib::PROTO_BOOT } else { 0 };
    let table = table_byte(TABLE_MAIN);
    let mut body = vec![
        family_byte(true),
        length,
        0,
        0,
        table,
        protocol,
        scope,
        kind,
        0,
        0,
        0,
        0,
    ];
    attribute(&mut body, RTA_DST, &to);
    if let Some(via) = via {
        attribute(&mut body, RTA_GATEWAY, &via);
    }
    let device = word(entry, 88)?;
    if device != 0 {
        attribute(&mut body, RTA_OIF, &device.to_le_bytes());
    }
    // One more than the metric, so that none is 0.
    if let Some(metric) = metric.checked_sub(1) {
        attribute(&mut body, RTA_PRIORITY, &u32::from(metric).to_le_bytes());
    }
    if flags & RTF_MTU != 0 {
        let mut metrics = Vec::new();
        attribute(&mut metrics, RTAX_MTU, &word(entry, 96)?.to_le_bytes());
        attribute(&mut body, RTA_METRICS, &metrics);
    }
    let (kind, create) = if add {
        (RTM_NEWROUTE, NLM_F_CREATE)
    } else {
        (RTM_DELROUTE, 0)
    };
    let asked = Asked { seq: 0, port: 0 };
    let request = message(kind, NLM_F_REQUEST | NLM_F_ACK | create, asked, &body);
    let answers = answer(ns, &request, 0, EVERYTHING, &|_| Err(Errno::EINVAL));
    let result = answers
        .all
        .last()
        .map_or(Ok(0), |said| word(said, HEADER))?;
    match result.cast_signed() {
        0 => Ok(()),
        errno => Err(Errno::from_raw(-errno).unwrap_or(Errno::EINVAL)),
    }
}

/// A change the kernel makes by itself.
const EVERYTHING: Sender = Sender {
    able: true,
    strict: false,
};

/// What of the socket that asks matters to the answer.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Sender {
    /// Whether it may change the interfaces.
    pub(crate) able: bool,
    /// Whether the head and the attributes of a request for all there is say which of them
    /// (`NETLINK_GET_STRICT_CHK`). Without that, Linux goes by the family alone.
    pub(crate) strict: bool,
}

/// Which routes a request for all of them wants.
struct RoutesAsked {
    table: u32,
    protocol: u8,
    kind: u8,
    device: u32,
}

impl RoutesAsked {
    fn read(ns: &NetNs, body: &[u8]) -> Result<Self, Errno> {
        let head = body.get(..RTMSG).ok_or(Errno::EINVAL)?;
        // Length, source length and class say nothing of a route that is asked for.
        if head[1..4] != [0; 3] {
            return Err(Errno::EINVAL);
        }
        let found = attributes(&body[RTMSG..]);
        let number = |kind| {
            let value = value_of(&found, kind);
            value.map(|value| word(value, 0)).transpose()
        };
        let device = number(RTA_OIF)?.unwrap_or(0);
        if device != 0 && ns.device(device).is_none() {
            return Err(Errno::ENODEV);
        }
        Ok(Self {
            table: number(RTA_TABLE)?.unwrap_or(u32::from(head[4])),
            protocol: head[5],
            kind: head[7],
            device,
        })
    }

    fn fits(&self, route: &Route) -> bool {
        (self.table == 0 || self.table == route.table)
            && (self.protocol == 0 || self.protocol == route.protocol)
            && (self.kind == 0 || self.kind == route.kind)
            && (self.device == 0 || route.hop.is_some_and(|hop| hop.device == self.device))
    }

    /// Whether it leaves any out.
    fn filters(&self) -> bool {
        self.table != 0 || self.protocol != 0 || self.kind != 0 || self.device != 0
    }
}

/// The routes a request for all of them gets, as its messages.
fn all_routes(ns: &NetNs, body: &[u8], by: Sender, asked: Asked) -> Result<Vec<Vec<u8>>, Errno> {
    let wanted = family(body).unwrap_or(None);
    let only = if by.strict {
        Some(RoutesAsked::read(ns, body)?)
    } else {
        None
    };
    let mut all = ns.fib.borrow().routes.clone();
    all.sort_by(in_order);
    all.extend(ns.local_routes());
    all.retain(|one| wanted.is_none_or(|v4| v4 == one.to.ip.is_ipv4()));
    let mut flags = NLM_F_MULTI;
    if let Some(only) = &only {
        // The tables there always are may be empty, and another is there with its first route.
        let there = only.table == 0
            || (TABLE_MAIN - 1..=TABLE_LOCAL).contains(&only.table)
            || all.iter().any(|one| one.table == only.table);
        if !there && wanted.is_some() {
            return Err(Errno::ENOENT);
        }
        all.retain(|one| only.fits(one));
        if only.filters() {
            flags |= NLM_F_DUMP_FILTERED;
        }
    }
    let told = all.iter();
    Ok(told
        .map(|one| route(ns, RTM_NEWROUTE, one, None, flags, asked))
        .collect())
}

/// What the kernel answers to one datagram a routing socket of `ns` sent it, as the datagrams
/// the socket then reads. `port` is the socket's own address, which every answer names, and
/// `find` finds other namespaces for the sender.
pub(crate) fn answer(
    ns: &Rc<NetNs>,
    mut sent: &[u8],
    port: u32,
    by: Sender,
    find: Find<'_>,
) -> Answers {
    let mut answers = Answers::default();
    while sent.len() >= HEADER && answers.room() {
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
                answers.extend(datagrams(links));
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
                // And with the strict reading of it the one interface it names.
                let device = if by.strict {
                    word(body, 4).unwrap_or(0)
                } else {
                    0
                };
                if device != 0 && ns.device(device).is_none() {
                    answers.push(refusal(Errno::ENODEV, request, asked));
                    continue;
                }
                let interfaces = ns.interfaces();
                let mut addresses = Vec::new();
                for (family, v4) in [(socket::AF_INET, true), (socket::AF_INET6, false)] {
                    if wanted != socket::AF_UNSPEC && wanted != family {
                        continue;
                    }
                    let named = |one: &&Interface| device == 0 || one.index == device;
                    for one in interfaces.iter().filter(named) {
                        for own in one.addresses.iter().filter(|own| own.ip.is_ipv4() == v4) {
                            addresses.push(address(one, own, asked));
                        }
                    }
                }
                answers.extend(datagrams(addresses));
                answers.push(done());
                continue;
            }
            RTM_GETROUTE if dump => match all_routes(ns, body, by, asked) {
                Ok(told) => {
                    answers.extend(datagrams(told));
                    answers.push(done());
                    continue;
                }
                Err(errno) => Err(errno),
            },
            RTM_GETRULE | RTM_GETNEIGH if dump => {
                let wanted = family(body).unwrap_or(None);
                let fits = |v4: bool| wanted.is_none_or(|wanted| wanted == v4);
                let flags = NLM_F_MULTI;
                let told: Vec<Vec<u8>> = match kind {
                    RTM_GETRULE => {
                        let fib = ns.fib.borrow();
                        let all = fib.rules.iter().filter(|one| fits(one.v4));
                        all.map(|one| rule(RTM_NEWRULE, one, flags, asked))
                            .collect()
                    }
                    _ => {
                        let all = ns.neighbours.borrow();
                        let all = all.iter().filter(|((_, ip), _)| fits(ip.is_ipv4()));
                        all.map(|(at, one)| neighbour(RTM_NEWNEIGH, *at, one, flags, asked))
                            .collect()
                    }
                };
                answers.extend(datagrams(told));
                answers.push(done());
                continue;
            }
            RTM_GETNSID if dump => {
                let all = ns.all_ids().into_iter();
                let told = all.map(|id| namespace(id, NLM_F_MULTI, asked));
                answers.extend(datagrams(told));
                answers.push(done());
                continue;
            }
            RTM_GETNSID => namespace_asked(body, find).map(|(of, _)| {
                // One that has none is told of as -1.
                let id = ns.known_id(&of).unwrap_or(-1);
                answers.push(namespace(id, 0, asked));
            }),
            RTM_GETROUTE => get_route(ns, body, asked).map(|found| answers.push(found)),
            RTM_NEWLINK | RTM_SETLINK | RTM_DELLINK | RTM_NEWADDR | RTM_DELADDR | RTM_NEWROUTE
            | RTM_DELROUTE | RTM_NEWNEIGH | RTM_DELNEIGH | RTM_NEWRULE | RTM_DELRULE
            | RTM_NEWNSID
                if !by.able =>
            {
                Err(Errno::EPERM)
            }
            RTM_NEWROUTE => RouteAsked::read(body)
                .and_then(|asked| asked.made(ns))
                .and_then(|made| {
                    let has = |flag| flags & flag != 0;
                    let (create, replace) = (has(NLM_F_CREATE), has(NLM_F_REPLACE));
                    let append = has(NLM_F_APPEND);
                    if !ns.room_for(ENTRY_BYTES) {
                        return Err(Errno::ENOMEM);
                    }
                    (ns.fib.borrow_mut()).add(made, create, replace, append)
                }),
            RTM_DELROUTE => RouteAsked::read(body).and_then(|asked| {
                let mut fib = ns.fib.borrow_mut();
                fib.remove(|known| asked.means(known)).map(drop)
            }),
            RTM_NEWRULE | RTM_DELRULE => change_rule(ns, kind == RTM_NEWRULE, flags, body),
            RTM_NEWNEIGH | RTM_DELNEIGH => change_neighbour(ns, kind == RTM_NEWNEIGH, flags, body),
            RTM_NEWNSID => namespace_asked(body, find).and_then(|(of, id)| ns.name_id(&of, id)),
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
    // What was taken away makes room for others.
    ns.room_for(0);
    answers
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::socket::netif::{RELAY_V4, Route, Wish};
    use crate::socket::room::Rooms;
    use crate::task::userns::UserNsRef;

    const SCOPE_HOST: u8 = 254;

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
        super::answer(&NetNs::boot(), sent, port, super::EVERYTHING, &|_| {
            Err(Errno::ESRCH)
        })
        .all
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
        // RTM_GETQDISC.
        let request = ask(38, NLM_F_REQUEST | NLM_F_DUMP, 3, &[0; 12]);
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

    fn change(ns: &Rc<NetNs>, kind: u16, flags: u16, body: &[u8], to: &Rc<NetNs>) -> i32 {
        let sent = ask(kind, NLM_F_REQUEST | NLM_F_ACK | flags, 1, body);
        let answers = super::answer(ns, &sent, 1, super::EVERYTHING, &|_| Ok(Rc::clone(to))).all;
        let (kind, _, _, _, body) = messages(&answers[0]).remove(0);
        assert_eq!(kind, NLMSG_ERROR);
        i32::from_le_bytes(body[..4].try_into().expect("four"))
    }

    fn way(ns: &NetNs, to: IpAddr) -> Result<Route, Errno> {
        ns.route(to, Wish::default())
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
            NetNs::made(100, UserNsRef::BOOT, Rooms::default()),
            NetNs::made(101, UserNsRef::BOOT, Rooms::default()),
        );
        let far = IpAddr::from([10, 1, 0, 2]);
        assert!(matches!(
            way(&one, IpAddr::V4(Ipv4Addr::LOCALHOST)),
            Err(Errno::ENETUNREACH)
        ));
        assert_eq!(
            change(&one, RTM_NEWLINK, 0, &of_link(1, true, &[]), &two),
            0
        );
        assert!(matches!(
            way(&one, IpAddr::V4(Ipv4Addr::LOCALHOST)),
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
        assert!(matches!(way(&one, far), Err(Errno::ENETUNREACH)), "down");
        assert_eq!(
            change(&one, RTM_NEWLINK, 0, &of_link(near, true, &[]), &two),
            0
        );
        // That nobody is at the other end is found out by sending.
        assert!(matches!(way(&one, far), Ok(Route::There(_))));
        assert_eq!(
            change(&two, RTM_NEWLINK, 0, &of_link(other, true, &[]), &two),
            0
        );
        let Ok(Route::There(source)) = way(&one, far) else {
            panic!("the pair leads there");
        };
        assert_eq!(source, IpAddr::from([10, 1, 0, 1]));
        // Who is there is asked on the link, not of the routes.
        assert!(matches!(
            way(&one, IpAddr::from([10, 1, 0, 9])),
            Ok(Route::There(_))
        ));
        assert!(matches!(
            way(&one, IpAddr::from([8, 8, 8, 8])),
            Err(Errno::ENETUNREACH)
        ));

        // One end goes with the namespace of the other.
        drop(two);
        assert_eq!(one.interfaces().len(), 1);
    }

    #[test]
    fn who_may_not_change_an_interface_is_told_so() {
        let ns = NetNs::made(100, UserNsRef::BOOT, Rooms::default());
        let sent = ask(RTM_NEWLINK, NLM_F_REQUEST, 1, &of_link(1, true, &[]));
        let nobody = super::Sender {
            able: false,
            strict: false,
        };
        let answers = super::answer(&ns, &sent, 1, nobody, &|_| Err(Errno::ESRCH)).all;
        let body = &messages(&answers[0])[0].4;
        assert_eq!(body[..4], (-Errno::EPERM.as_raw()).to_le_bytes());
    }
}
