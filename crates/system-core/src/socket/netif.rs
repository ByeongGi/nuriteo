//! The network interfaces of the machine, and the two ways a program asks for them: a routing
//! socket (`AF_NETLINK`, `NETLINK_ROUTE`), which `getifaddrs` uses, and the `SIOCGIF` requests
//! of `ioctl`.
//!
//! There are two, and they never change: `lo`, the loopback every socket of this kernel can
//! reach, and `eth0`, which stands for the host's relay: its addresses are the ones a relayed
//! connection reports as its own. A routing socket answers the dumps of links and of
//! addresses and a link asked for by index; every other request is `EOPNOTSUPP`, and no group
//! ever has news.

use std::net::{Ipv4Addr, Ipv6Addr};

use crate::abi::{Errno, socket};

/// The source address a relayed IPv4 connection reports for itself.
pub(crate) const RELAY_V4: Ipv4Addr = Ipv4Addr::new(10, 0, 2, 15);
/// The source address a relayed IPv6 connection reports for itself.
pub(crate) const RELAY_V6: Ipv6Addr = Ipv6Addr::new(0xfd00, 0, 0, 0, 0, 0, 0, 0x15);

const IFF_UP: u32 = 0x1;
const IFF_BROADCAST: u32 = 0x2;
const IFF_LOOPBACK: u32 = 0x8;
const IFF_RUNNING: u32 = 0x40;
const IFF_MULTICAST: u32 = 0x1000;
const IFF_LOWER_UP: u32 = 0x1_0000;

/// `ARPHRD_ETHER` and `ARPHRD_LOOPBACK`: what kind of hardware an interface is.
const ARPHRD_ETHER: u16 = 1;
const ARPHRD_LOOPBACK: u16 = 772;

/// `RT_SCOPE_UNIVERSE` and `RT_SCOPE_HOST`: how far an address reaches.
const SCOPE_UNIVERSE: u8 = 0;
const SCOPE_HOST: u8 = 254;

/// One interface and its addresses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Interface {
    pub(crate) name: &'static str,
    pub(crate) index: u32,
    flags: u32,
    hardware: u16,
    mtu: u32,
    queue: u32,
    /// `IF_OPER_UP`, or `IF_OPER_UNKNOWN` as Linux says of its loopback.
    state: u8,
    mac: [u8; 6],
    pub(crate) v4: Ipv4Addr,
    v4_prefix: u8,
    v6: Ipv6Addr,
    v6_prefix: u8,
    scope: u8,
}

/// The interface that leads to the host's relay.
pub(crate) const RELAY_INDEX: u32 = 2;

pub(crate) const INTERFACES: [Interface; 2] = [
    Interface {
        name: "lo",
        index: 1,
        flags: IFF_UP | IFF_LOOPBACK | IFF_RUNNING | IFF_LOWER_UP,
        hardware: ARPHRD_LOOPBACK,
        mtu: 65_536,
        queue: 1000,
        state: 0,
        mac: [0; 6],
        v4: Ipv4Addr::LOCALHOST,
        v4_prefix: 8,
        v6: Ipv6Addr::LOCALHOST,
        v6_prefix: 128,
        scope: SCOPE_HOST,
    },
    Interface {
        name: "eth0",
        index: 2,
        flags: IFF_UP | IFF_BROADCAST | IFF_RUNNING | IFF_MULTICAST | IFF_LOWER_UP,
        hardware: ARPHRD_ETHER,
        mtu: 1500,
        queue: 1000,
        state: 6,
        mac: [0x52, 0x54, 0x00, 0x12, 0x34, 0x56],
        v4: RELAY_V4,
        v4_prefix: 24,
        v6: RELAY_V6,
        v6_prefix: 64,
        scope: SCOPE_UNIVERSE,
    },
];

impl Interface {
    fn loopback(&self) -> bool {
        self.flags & IFF_LOOPBACK != 0
    }

    fn netmask(&self) -> Ipv4Addr {
        Ipv4Addr::from(u32::MAX << (32 - u32::from(self.v4_prefix)))
    }

    /// The address every host of its network hears; the loopback has none.
    fn broadcast(&self) -> Option<Ipv4Addr> {
        (!self.loopback()).then(|| Ipv4Addr::from(u32::from(self.v4) | !u32::from(self.netmask())))
    }

    fn broadcast_mac(&self) -> [u8; 6] {
        if self.loopback() { [0; 6] } else { [0xff; 6] }
    }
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

/// A `SIOCGIF` request of `ioctl` about the interface called `name`, or for `SIOCGIFNAME`
/// numbered `index`: what it writes, which is one `ifreq`, or for `SIOCGIFCONF` one for every
/// interface with its IPv4 address.
///
/// # Errors
/// `ENODEV` for an interface there is not and `ENOTTY` for a request that is none of these.
pub(crate) fn request(request: u32, name: &[u8], index: u32) -> Result<Vec<u8>, Errno> {
    if request == SIOCGIFCONF {
        return Ok(INTERFACES
            .iter()
            .flat_map(|interface| ifreq(interface, &sockaddr_in(interface.v4)))
            .collect());
    }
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
    if !known.contains(&request) {
        return Err(Errno::ENOTTY);
    }
    let interface = if request == SIOCGIFNAME {
        INTERFACES.iter().find(|interface| interface.index == index)
    } else {
        INTERFACES
            .iter()
            .find(|interface| interface.name.as_bytes() == name)
    };
    let interface = interface.ok_or(Errno::ENODEV)?;
    let value: Vec<u8> = match request {
        SIOCGIFNAME | SIOCGIFINDEX => interface.index.to_le_bytes().to_vec(),
        // The sixteen bits `ifr_flags` holds: the rest are for a routing socket to tell.
        SIOCGIFFLAGS => (interface.flags & 0xffff).to_le_bytes()[..2].to_vec(),
        SIOCGIFADDR => sockaddr_in(interface.v4).to_vec(),
        SIOCGIFBRDADDR => {
            sockaddr_in(interface.broadcast().unwrap_or(Ipv4Addr::UNSPECIFIED)).to_vec()
        }
        SIOCGIFNETMASK => sockaddr_in(interface.netmask()).to_vec(),
        SIOCGIFMTU => interface.mtu.to_le_bytes().to_vec(),
        SIOCGIFTXQLEN => interface.queue.to_le_bytes().to_vec(),
        _ => [&interface.hardware.to_le_bytes()[..], &interface.mac].concat(),
    };
    Ok(ifreq(interface, &value).to_vec())
}

// ---- The routing socket --------------------------------------------------------------------

/// Bytes of `struct nlmsghdr`.
const HEADER: usize = 16;

const NLMSG_ERROR: u16 = 2;
const NLMSG_DONE: u16 = 3;
/// Message types below this one are for the socket itself and ask nothing.
const NLMSG_MIN_TYPE: u16 = 16;
const RTM_NEWLINK: u16 = 16;
const RTM_GETLINK: u16 = 18;
const RTM_NEWADDR: u16 = 20;
const RTM_GETADDR: u16 = 22;

const NLM_F_REQUEST: u16 = 0x1;
const NLM_F_MULTI: u16 = 0x2;
/// `NLM_F_ROOT | NLM_F_MATCH`: either asks for all there is.
const NLM_F_DUMP: u16 = 0x300;

const IFLA_ADDRESS: u16 = 1;
const IFLA_BROADCAST: u16 = 2;
const IFLA_IFNAME: u16 = 3;
const IFLA_MTU: u16 = 4;
const IFLA_TXQLEN: u16 = 13;
const IFLA_OPERSTATE: u16 = 16;
const IFLA_LINKMODE: u16 = 17;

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
fn link(interface: &Interface, flags: u16, asked: Asked) -> Vec<u8> {
    let mut body = vec![0, 0];
    body.extend_from_slice(&interface.hardware.to_le_bytes());
    body.extend_from_slice(&interface.index.to_le_bytes());
    body.extend_from_slice(&interface.flags.to_le_bytes());
    body.extend_from_slice(&0_u32.to_le_bytes());
    attribute(&mut body, IFLA_IFNAME, &name_of(interface));
    attribute(&mut body, IFLA_TXQLEN, &interface.queue.to_le_bytes());
    attribute(&mut body, IFLA_OPERSTATE, &[interface.state]);
    attribute(&mut body, IFLA_LINKMODE, &[0]);
    attribute(&mut body, IFLA_MTU, &interface.mtu.to_le_bytes());
    attribute(&mut body, IFLA_ADDRESS, &interface.mac);
    attribute(&mut body, IFLA_BROADCAST, &interface.broadcast_mac());
    message(RTM_NEWLINK, flags, asked, &body)
}

/// `RTM_NEWADDR`: an `ifaddrmsg` and one address of a family.
fn address(interface: &Interface, v6: bool, asked: Asked) -> Vec<u8> {
    let (family, prefix) = if v6 {
        (socket::AF_INET6, interface.v6_prefix)
    } else {
        (socket::AF_INET, interface.v4_prefix)
    };
    let family = u8::try_from(family).expect("a family");
    let mut body = vec![family, prefix, IFA_F_PERMANENT, interface.scope];
    body.extend_from_slice(&interface.index.to_le_bytes());
    if v6 {
        attribute(&mut body, IFA_ADDRESS, &interface.v6.octets());
    } else {
        attribute(&mut body, IFA_ADDRESS, &interface.v4.octets());
        attribute(&mut body, IFA_LOCAL, &interface.v4.octets());
        if let Some(broadcast) = interface.broadcast() {
            attribute(&mut body, IFA_BROADCAST, &broadcast.octets());
        }
        attribute(&mut body, IFA_LABEL, &name_of(interface));
    }
    attribute(
        &mut body,
        IFA_FLAGS,
        &u32::from(IFA_F_PERMANENT).to_le_bytes(),
    );
    message(RTM_NEWADDR, NLM_F_MULTI, asked, &body)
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

/// What the kernel answers to one datagram a routing socket sent it, as the datagrams the
/// socket then reads. `port` is the socket's own address, which every answer names.
pub(crate) fn answer(mut sent: &[u8], port: u32) -> Vec<Vec<u8>> {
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
        match kind {
            RTM_GETLINK if dump => {
                let links = INTERFACES.iter().map(|one| link(one, NLM_F_MULTI, asked));
                answers.push(links.flatten().collect());
                answers.push(done());
            }
            // One link, by the index in the `ifinfomsg` of the request.
            RTM_GETLINK => {
                let index = body
                    .get(4..8)
                    .map(|raw| u32::from_le_bytes(raw.try_into().expect("four")));
                let found = INTERFACES.iter().find(|one| Some(one.index) == index);
                answers.push(match found {
                    Some(one) => link(one, 0, asked),
                    None => refusal(Errno::ENODEV, request, asked),
                });
            }
            RTM_GETADDR if dump => {
                // The family the request names, or both.
                let wanted = u32::from(body.first().copied().unwrap_or(0));
                // Linux dumps one family after the other.
                let addresses = [(socket::AF_INET, false), (socket::AF_INET6, true)]
                    .into_iter()
                    .filter(|(family, _)| wanted == socket::AF_UNSPEC || wanted == *family)
                    .flat_map(|(_, v6)| INTERFACES.iter().map(move |one| address(one, v6, asked)));
                let addresses: Vec<u8> = addresses.flatten().collect();
                if !addresses.is_empty() {
                    answers.push(addresses);
                }
                answers.push(done());
            }
            _ => answers.push(refusal(Errno::EOPNOTSUPP, request, asked)),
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

    /// The attributes after the first `skip` bytes of a body.
    fn attributes(body: &[u8], skip: usize) -> Vec<(u16, Vec<u8>)> {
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
        for ((kind, flags, seq, port, body), interface) in links.iter().zip(&INTERFACES) {
            assert_eq!(
                (*kind, *flags, *seq, *port),
                (RTM_NEWLINK, NLM_F_MULTI, 7, 42)
            );
            assert_eq!(body[4..8], interface.index.to_le_bytes());
            let name = attributes(body, 16)
                .into_iter()
                .find(|(kind, _)| *kind == IFLA_IFNAME);
            assert_eq!(name.expect("a name").1, name_of(interface));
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
        let local = attributes(&found[1].4, 8)
            .into_iter()
            .find(|(kind, _)| *kind == IFA_LOCAL);
        assert_eq!(local.expect("an address").1, RELAY_V4.octets());
        let broadcast = attributes(&found[1].4, 8)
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
        let request = |kind: u32, name: &str| request(kind, name.as_bytes(), 0);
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
        assert_eq!(request(0x8914, "lo"), Err(Errno::ENOTTY));
        let by_index = super::request(SIOCGIFNAME, b"", 1).expect("index 1");
        assert_eq!(by_index[..3], *b"lo\0");
        let all = request(SIOCGIFCONF, "").expect("every interface");
        assert_eq!(all.len(), 2 * IFREQ);
        assert_eq!(all[IFREQ..IFREQ + 5], *b"eth0\0");
    }
}
