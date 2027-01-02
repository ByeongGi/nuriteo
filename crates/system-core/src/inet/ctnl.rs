//! The messages of `NETLINK_NETFILTER` by which `conntrack`, and Docker as it removes a
//! container, read and end the connections a namespace keeps track of. A connection is not made
//! or changed by them, and nobody is told of new ones. What is not counted here, the bytes and
//! packets of each and the numbers of each processor, is left out as by a kernel that does not.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

use super::packet::{ICMP, ICMPV6, TCP, UDP};
use super::track::{ASSURED, ENTRIES_MAX, Entry, SEEN_REPLY, Table, Tuple};
use crate::abi::{Errno, Timespec};
use crate::socket::netlink::{Asked, attribute, attributes, message, value_of};

/// `NFNL_SUBSYS_CTNETLINK`, the upper half of the type of a message, and its requests.
pub(super) const CONNTRACK: u16 = 1 << 8;
const NEW: u16 = 0;
const GET: u16 = 1;
const DELETE: u16 = 2;
const GET_ZERO: u16 = 3;
const STATS_CPU: u16 = 4;
const STATS: u16 = 5;

/// `NLA_F_NESTED`, which the attributes that hold others have set here.
const NESTED: u16 = 0x8000;

const ORIGINAL: u16 = 1;
const REPLY: u16 = 2;
const MARK: u16 = 8;
const ID: u16 = 12;
const MARK_MASK: u16 = 21;

type Found<'a> = Vec<(u16, &'a [u8])>;

/// Whether the answer to a request is all there is of something.
pub(super) fn is_dump(kind: u16) -> bool {
    kind & 0xff00 == CONNTRACK && matches!(kind & 0xff, GET | GET_ZERO | STATS_CPU)
}

fn number(value: &[u8]) -> Result<u32, Errno> {
    let bytes = value.get(..4).ok_or(Errno::EINVAL)?;
    Ok(u32::from_be_bytes(bytes.try_into().expect("four")))
}

/// The addresses are of IPv4 or IPv6 as `family` says.
fn family_of(tuple: &Tuple) -> u8 {
    if tuple.src.is_ipv4() { 2 } else { 10 }
}

fn told_tuple(tuple: &Tuple, reply: bool) -> Vec<u8> {
    let mut ip = Vec::new();
    let (from, to) = if tuple.src.is_ipv4() { (1, 2) } else { (3, 4) };
    for (kind, address) in [(from, tuple.src.ip()), (to, tuple.dst.ip())] {
        match address {
            IpAddr::V4(address) => attribute(&mut ip, kind, &address.octets()),
            IpAddr::V6(address) => attribute(&mut ip, kind, &address.octets()),
        }
    }
    let mut proto = Vec::new();
    attribute(&mut proto, 1, &[tuple.proto]);
    match tuple.proto {
        ICMP | ICMPV6 => {
            let first = if tuple.proto == ICMP { 4 } else { 7 };
            let (ask, answer) = if first == 4 { (8, 0) } else { (128, 129) };
            attribute(&mut proto, first, &tuple.src.port().to_be_bytes());
            attribute(&mut proto, first + 1, &[if reply { answer } else { ask }]);
            attribute(&mut proto, first + 2, &[0]);
        }
        TCP | UDP => {
            attribute(&mut proto, 2, &tuple.src.port().to_be_bytes());
            attribute(&mut proto, 3, &tuple.dst.port().to_be_bytes());
        }
        _ => {}
    }
    let mut all = Vec::new();
    attribute(&mut all, NESTED | 1, &ip);
    attribute(&mut all, NESTED | 2, &proto);
    all
}

fn tuple(value: &[u8]) -> Result<Tuple, Errno> {
    let all = attributes(value);
    let ip = attributes(value_of(&all, 1).ok_or(Errno::EINVAL)?);
    let proto = attributes(value_of(&all, 2).ok_or(Errno::EINVAL)?);
    let v4 = |kind| {
        let bytes: [u8; 4] = value_of(&ip, kind)?.try_into().ok()?;
        Some(IpAddr::V4(Ipv4Addr::from(bytes)))
    };
    let v6 = |kind| {
        let bytes: [u8; 16] = value_of(&ip, kind)?.try_into().ok()?;
        Some(IpAddr::V6(Ipv6Addr::from(bytes)))
    };
    let pair = v4(1).zip(v4(2)).or_else(|| v6(3).zip(v6(4)));
    let (src, dst) = pair.ok_or(Errno::EINVAL)?;
    let number = *value_of(&proto, 1)
        .and_then(<[u8]>::first)
        .ok_or(Errno::EINVAL)?;
    let port = |kind| {
        let bytes = value_of(&proto, kind).and_then(|value| value.get(..2));
        let bytes = bytes.ok_or(Errno::EINVAL)?;
        Ok(u16::from_be_bytes([bytes[0], bytes[1]]))
    };
    let (from, to) = match number {
        TCP | UDP => (port(2)?, port(3)?),
        ICMP => (port(4)?, port(4)?),
        ICMPV6 => (port(7)?, port(7)?),
        _ => (0, 0),
    };
    Ok(Tuple {
        proto: number,
        src: SocketAddr::new(src, from),
        dst: SocketAddr::new(dst, to),
    })
}

fn told(entry: &Entry, now: Timespec, flags: u16, asked: Asked) -> Vec<u8> {
    let mut body = vec![family_of(&entry.original), 0, 0, 0];
    let status = entry.status.get();
    let word = |body: &mut Vec<u8>, kind, value: u32| attribute(body, kind, &value.to_be_bytes());
    attribute(
        &mut body,
        NESTED | ORIGINAL,
        &told_tuple(&entry.original, false),
    );
    attribute(
        &mut body,
        NESTED | REPLY,
        &told_tuple(&entry.reply.get(), true),
    );
    word(&mut body, 3, status);
    let left = entry.until.get().tv_sec - now.tv_sec;
    word(&mut body, 7, u32::try_from(left).unwrap_or(0));
    if entry.original.proto == TCP {
        // `TCP_CONNTRACK_*`, as far as it is known here.
        let state = if entry.over.get() {
            7
        } else if status & ASSURED != 0 {
            3
        } else if status & SEEN_REPLY != 0 {
            2
        } else {
            1
        };
        let mut tcp = Vec::new();
        attribute(&mut tcp, 1, &[state]);
        let mut info = Vec::new();
        attribute(&mut info, NESTED | 1, &tcp);
        attribute(&mut body, NESTED | 4, &info);
    }
    word(&mut body, MARK, entry.mark.get());
    word(&mut body, ID, entry.id);
    word(&mut body, 11, 1);
    message(CONNTRACK | NEW, flags, asked, &body)
}

/// Whether a request goes through every connection there is.
pub(super) fn walks(kind: u16, dump: bool, found: &Found<'_>) -> bool {
    let names = [ORIGINAL, REPLY].map(|tuple| value_of(found, tuple).is_some());
    dump || kind & 0xff == DELETE && names == [false; 2]
}

/// Does a request and gives what is told. `family` is 0 for both.
pub(super) fn answer(
    tracks: &Table,
    (kind, dump, flags): (u16, bool, u16),
    family: u8,
    found: &Found<'_>,
    asked: Asked,
    now: Timespec,
) -> Result<Vec<Vec<u8>>, Errno> {
    let mark = value_of(found, MARK).map(number).transpose()?;
    let mask = value_of(found, MARK_MASK).map(number).transpose()?;
    let chosen = |entry: &Entry| {
        let marked = mark.is_none_or(|mark| entry.mark.get() & mask.unwrap_or(u32::MAX) == mark);
        marked && (family == 0 || family == family_of(&entry.original))
    };
    let one = || {
        let named = value_of(found, ORIGINAL).or_else(|| value_of(found, REPLY));
        let named = named.map(tuple).transpose()?;
        let entry = named.map(|tuple| tracks.known_as(&tuple, now).ok_or(Errno::ENOENT));
        entry.transpose()
    };
    match kind & 0xff {
        GET | GET_ZERO if dump => {
            let all = tracks.entries(now);
            let all = all.iter().filter(|entry| chosen(entry));
            Ok(all.map(|entry| told(entry, now, flags, asked)).collect())
        }
        GET | GET_ZERO => {
            let entry = one()?.ok_or(Errno::EINVAL)?;
            Ok(vec![told(&entry, now, flags, asked)])
        }
        DELETE => {
            if let Some(entry) = one()? {
                let id = value_of(found, ID).map(number).transpose()?;
                if id.is_some_and(|id| id != entry.id) {
                    return Err(Errno::ENOENT);
                }
                tracks.forget(|other| other.id == entry.id);
            } else {
                // With no connection named it is all of them.
                tracks.forget(chosen);
            }
            Ok(Vec::new())
        }
        // Nothing is counted for a processor.
        STATS_CPU if dump => Ok(Vec::new()),
        STATS => {
            let mut body = vec![0; 4];
            let count = u32::try_from(tracks.count()).unwrap_or(u32::MAX);
            let most = u32::try_from(ENTRIES_MAX).expect("it is small");
            attribute(&mut body, 1, &count.to_be_bytes());
            attribute(&mut body, 2, &most.to_be_bytes());
            Ok(vec![message(CONNTRACK | STATS, 0, asked, &body)])
        }
        NEW => Err(Errno::EOPNOTSUPP),
        _ => Err(Errno::EINVAL),
    }
}
