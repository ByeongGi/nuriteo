//! The packets that go between network namespaces and to a tunnel: reading and writing the
//! headers of IPv4, IPv6, ICMP, UDP, TCP, ARP and Ethernet, and their checksums.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

use crate::socket::netif::Interface;
use crate::socket::queue::Came;

pub(crate) const ETH_IPV4: u16 = 0x0800;
pub(crate) const ETH_ARP: u16 = 0x0806;
pub(crate) const ETH_IPV6: u16 = 0x86dd;

pub(crate) const ICMP: u8 = 1;
pub(crate) const TCP: u8 = 6;
pub(crate) const UDP: u8 = 17;
pub(crate) const ICMPV6: u8 = 58;
const FRAGMENT: u8 = 44;

/// Bytes of an Ethernet header, of an IPv4 header without options, and of an IPv6 header.
pub(crate) const ETH: usize = 14;
pub(crate) const V4: usize = 20;
pub(crate) const V6: usize = 40;

pub(crate) type Mac = [u8; 6];
pub(crate) const BROADCAST: Mac = [0xff; 6];

pub(crate) const FIN: u8 = 1;
pub(crate) const SYN: u8 = 2;
pub(crate) const RST: u8 = 4;
pub(crate) const PSH: u8 = 8;
pub(crate) const ACK: u8 = 16;

fn half(bytes: &[u8], at: usize) -> u16 {
    u16::from_be_bytes([bytes[at], bytes[at + 1]])
}

fn word(bytes: &[u8], at: usize) -> u32 {
    u32::from_be_bytes(bytes[at..at + 4].try_into().expect("four bytes"))
}

/// The bytes a packet can have, and where its last fragment ends at most.
pub(crate) const PACKET_MAX: usize = 65_535;

/// A frame with its Ethernet header.
pub(crate) fn frame(dst: Mac, src: Mac, kind: u16, body: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(ETH + body.len());
    out.extend_from_slice(&dst);
    out.extend_from_slice(&src);
    out.extend_from_slice(&kind.to_be_bytes());
    out.extend_from_slice(body);
    out
}

/// The destination, the source and the type of a frame.
pub(crate) fn ethernet(frame: &[u8]) -> Option<(Mac, Mac, u16)> {
    let header = frame.get(..ETH)?;
    Some((
        header[..6].try_into().expect("six"),
        header[6..12].try_into().expect("six"),
        half(header, 12),
    ))
}

/// What the header of an IP packet says.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Ip {
    pub(crate) src: IpAddr,
    pub(crate) dst: IpAddr,
    pub(crate) proto: u8,
    pub(crate) ttl: u8,
    pub(crate) tos: u8,
    /// Where what it carries begins and ends.
    pub(crate) body: usize,
    pub(crate) end: usize,
    /// Of a fragment: its number, where in the whole it belongs, and whether more follow.
    pub(crate) fragment: Option<(u32, usize, bool)>,
}

impl Ip {
    /// What a socket at `to` may ask about what came in by `device`.
    pub(crate) fn came(&self, to: SocketAddr, device: &Interface) -> Came {
        Came {
            to,
            index: device.index,
            ttl: self.ttl,
            tos: self.tos,
        }
    }

    /// Reads the header of `packet`; `None` for what is no whole IP packet.
    pub(crate) fn read(packet: &[u8]) -> Option<Self> {
        match packet.first()? >> 4 {
            4 => Self::read_v4(packet),
            6 => Self::read_v6(packet),
            _ => None,
        }
    }

    /// Reads the header of a packet of which only the beginning is here, as an ICMP message
    /// carries the one it is about.
    pub(crate) fn read_part(packet: &[u8]) -> Option<Self> {
        let v4 = packet.first()? >> 4 == 4;
        let mut whole = packet.to_vec();
        if v4 {
            let length = u16::try_from(packet.len()).unwrap_or(u16::MAX);
            whole.get_mut(2..4)?.copy_from_slice(&length.to_be_bytes());
            seal_header(&mut whole);
        } else {
            let length = u16::try_from(packet.len().checked_sub(V6)?).unwrap_or(u16::MAX);
            whole.get_mut(4..6)?.copy_from_slice(&length.to_be_bytes());
        }
        Self::read(&whole)
    }

    fn read_v4(packet: &[u8]) -> Option<Self> {
        let body = usize::from(packet[0] & 15) * 4;
        if packet.len() < V4 || body < V4 || packet.len() < body {
            return None;
        }
        let end = usize::from(half(packet, 2));
        if end < body || end > packet.len() || sum(&packet[..body], 0) != 0 {
            return None;
        }
        let part = half(packet, 6);
        let (at, more) = (usize::from(part & 0x1fff) * 8, part & 0x2000 != 0);
        Some(Self {
            src: IpAddr::from(<[u8; 4]>::try_from(&packet[12..16]).expect("four")),
            dst: IpAddr::from(<[u8; 4]>::try_from(&packet[16..20]).expect("four")),
            proto: packet[9],
            ttl: packet[8],
            tos: packet[1],
            body,
            end,
            fragment: (at > 0 || more).then(|| (u32::from(half(packet, 4)), at, more)),
        })
    }

    fn read_v6(packet: &[u8]) -> Option<Self> {
        if packet.len() < V6 {
            return None;
        }
        let end = V6 + usize::from(half(packet, 4));
        if end > packet.len() {
            return None;
        }
        let (mut proto, mut body, mut fragment) = (packet[6], V6, None);
        // Hop-by-hop, routing and destination options say nothing that matters here.
        while matches!(proto, 0 | 43 | 60 | FRAGMENT) {
            let header = packet.get(body..body + 8).filter(|_| body + 8 <= end)?;
            let length = if proto == FRAGMENT {
                let part = half(header, 2);
                fragment = Some((word(header, 4), usize::from(part & !7), part & 1 != 0));
                8
            } else {
                usize::from(header[1]) * 8 + 8
            };
            proto = header[0];
            body += length;
            if body > end {
                return None;
            }
            if fragment.is_some_and(|(_, at, _)| at > 0) {
                break;
            }
        }
        Some(Self {
            src: IpAddr::from(<[u8; 16]>::try_from(&packet[8..24]).expect("sixteen")),
            dst: IpAddr::from(<[u8; 16]>::try_from(&packet[24..40]).expect("sixteen")),
            proto,
            ttl: packet[7],
            tos: packet[0] << 4 | packet[1] >> 4,
            body,
            end,
            fragment,
        })
    }

    /// The source and the destination port, or for an echo its number twice.
    pub(crate) fn ports(&self, packet: &[u8]) -> Option<(u16, u16)> {
        if self.fragment.is_some_and(|(_, at, _)| at > 0) {
            return None;
        }
        let body = packet.get(self.body..self.end)?;
        match self.proto {
            TCP | UDP => (body.len() >= 4).then(|| (half(body, 0), half(body, 2))),
            ICMP | ICMPV6 if body.len() >= 8 && echo(self.proto, body[0]).is_some() => {
                Some((half(body, 4), half(body, 4)))
            }
            _ => None,
        }
    }
}

/// Whether an ICMP message of `kind` is an echo: `Some(true)` for the request.
pub(crate) fn echo(proto: u8, kind: u8) -> Option<bool> {
    match (proto, kind) {
        (ICMP, 8) | (ICMPV6, 128) => Some(true),
        (ICMP, 0) | (ICMPV6, 129) => Some(false),
        _ => None,
    }
}

/// The checksum of the Internet protocols over `bytes`, added to `start`.
fn sum(bytes: &[u8], start: u32) -> u16 {
    let mut total = u64::from(start);
    let mut pairs = bytes.chunks_exact(2);
    for pair in &mut pairs {
        total += u64::from(u16::from_be_bytes([pair[0], pair[1]]));
    }
    if let [last] = pairs.remainder() {
        total += u64::from(*last) << 8;
    }
    while total >> 16 != 0 {
        total = (total & 0xffff) + (total >> 16);
    }
    !u16::try_from(total).expect("folded")
}

/// What the addresses, the length and the protocol add to the checksum of what is carried.
fn pseudo(src: IpAddr, dst: IpAddr, proto: u8, length: usize) -> u32 {
    let add = |bytes: &[u8]| -> u32 {
        let pairs = bytes.chunks_exact(2);
        pairs.map(|pair| u32::from(half(pair, 0))).sum()
    };
    let addresses = match (src, dst) {
        (IpAddr::V4(src), IpAddr::V4(dst)) => add(&src.octets()) + add(&dst.octets()),
        (IpAddr::V6(src), IpAddr::V6(dst)) => add(&src.octets()) + add(&dst.octets()),
        _ => 0,
    };
    addresses + u32::from(proto) + u32::from(u16::try_from(length).unwrap_or(u16::MAX))
}

/// Where the checksum is in what is carried, for the protocols that have one.
fn checksum_at(proto: u8) -> Option<usize> {
    match proto {
        TCP => Some(16),
        UDP => Some(6),
        ICMP | ICMPV6 => Some(2),
        _ => None,
    }
}

/// Whether the checksum of what `packet` carries is right; a fragment has none of its own.
pub(crate) fn intact(packet: &[u8], ip: &Ip) -> bool {
    let body = &packet[ip.body..ip.end];
    let Some(at) = checksum_at(ip.proto).filter(|_| ip.fragment.is_none()) else {
        return true;
    };
    if body.len() < at + 2 {
        return false;
    }
    // An IPv4 datagram may have none.
    if ip.proto == UDP && ip.src.is_ipv4() && half(body, at) == 0 {
        return true;
    }
    let start = if ip.proto == ICMP {
        0
    } else {
        pseudo(ip.src, ip.dst, ip.proto, body.len())
    };
    sum(body, start) == 0
}

/// Puts the checksum of an IPv4 header right; an IPv6 one has none.
pub(crate) fn seal_header(packet: &mut [u8]) {
    let header = usize::from(packet[0] & 15) * 4;
    if packet[0] >> 4 == 4 && packet.len() >= header && header >= V4 {
        packet[10..12].fill(0);
        let checksum = sum(&packet[..header], 0);
        packet[10..12].copy_from_slice(&checksum.to_be_bytes());
    }
}

/// Puts the checksums of `packet` right after its addresses or ports were changed.
pub(crate) fn seal(packet: &mut [u8]) {
    seal_header(packet);
    let Some(ip) = Ip::read(packet) else { return };
    let Some(at) = checksum_at(ip.proto).filter(|_| ip.fragment.is_none()) else {
        return;
    };
    let body = &mut packet[ip.body..ip.end];
    if body.len() < at + 2 {
        return;
    }
    body[at..at + 2].fill(0);
    let start = if ip.proto == ICMP {
        0
    } else {
        pseudo(ip.src, ip.dst, ip.proto, body.len())
    };
    let checksum = match sum(body, start) {
        0 if ip.proto == UDP => 0xffff,
        checksum => checksum,
    };
    body[at..at + 2].copy_from_slice(&checksum.to_be_bytes());
}

/// An IP packet that carries `body`, with its checksums.
pub(crate) fn packet(
    src: IpAddr,
    dst: IpAddr,
    proto: u8,
    ttl: u8,
    tos: u8,
    body: &[u8],
) -> Vec<u8> {
    let mut out = around(src, dst, proto, ttl, tos, body);
    seal(&mut out);
    out
}

/// An IP packet that carries `body` as it is.
pub(crate) fn around(
    src: IpAddr,
    dst: IpAddr,
    proto: u8,
    ttl: u8,
    tos: u8,
    body: &[u8],
) -> Vec<u8> {
    let mut out = Vec::with_capacity(V6 + body.len());
    match (src, dst) {
        (IpAddr::V4(src), IpAddr::V4(dst)) => {
            let length = u16::try_from(V4 + body.len()).unwrap_or(u16::MAX);
            out.extend_from_slice(&[0x45, tos]);
            out.extend_from_slice(&length.to_be_bytes());
            out.extend_from_slice(&[0, 0, 0, 0, ttl, proto, 0, 0]);
            out.extend_from_slice(&src.octets());
            out.extend_from_slice(&dst.octets());
        }
        (src, dst) => {
            let length = u16::try_from(body.len()).unwrap_or(u16::MAX);
            out.extend_from_slice(&[0x60 | tos >> 4, tos << 4, 0, 0]);
            out.extend_from_slice(&length.to_be_bytes());
            out.extend_from_slice(&[proto, ttl]);
            out.extend_from_slice(&v6(src).octets());
            out.extend_from_slice(&v6(dst).octets());
        }
    }
    out.extend_from_slice(body);
    seal_header(&mut out);
    out
}

fn v6(ip: IpAddr) -> Ipv6Addr {
    match ip {
        IpAddr::V4(ip) => ip.to_ipv6_mapped(),
        IpAddr::V6(ip) => ip,
    }
}

/// A UDP datagram, whose checksum [`packet`] fills in.
pub(crate) fn udp(from: u16, to: u16, data: &[u8]) -> Vec<u8> {
    let length = u16::try_from(8 + data.len()).unwrap_or(u16::MAX);
    let mut out = Vec::with_capacity(8 + data.len());
    for field in [from, to, length, 0] {
        out.extend_from_slice(&field.to_be_bytes());
    }
    out.extend_from_slice(data);
    out
}

/// An ICMP message: its type, its code and what follows the checksum.
pub(crate) fn icmp(kind: u8, code: u8, rest: [u8; 4], data: &[u8]) -> Vec<u8> {
    let mut out = vec![kind, code, 0, 0];
    out.extend_from_slice(&rest);
    out.extend_from_slice(data);
    out
}

/// The header of a TCP segment, and where its data begins.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Segment {
    pub(crate) from: u16,
    pub(crate) to: u16,
    pub(crate) seq: u32,
    pub(crate) ack: u32,
    pub(crate) flags: u8,
    pub(crate) window: u16,
    /// The options of a SYN that matter: the largest segment, and by how much the window is
    /// scaled.
    pub(crate) mss: Option<u16>,
    pub(crate) scale: Option<u8>,
    pub(crate) data: usize,
}

impl Segment {
    pub(crate) fn read(body: &[u8]) -> Option<Self> {
        if body.len() < 20 {
            return None;
        }
        let data = usize::from(body[12] >> 4) * 4;
        if data < 20 || data > body.len() {
            return None;
        }
        let (mut mss, mut scale) = (None, None);
        let mut options = &body[20..data];
        while let [kind, rest @ ..] = options {
            match kind {
                0 => break,
                1 => options = rest,
                _ => {
                    let length = rest.first().map_or(0, |length| usize::from(*length));
                    if length < 2 || length > options.len() {
                        break;
                    }
                    match (kind, length) {
                        (2, 4) => mss = Some(half(options, 2)),
                        (3, 3) => scale = Some(options[2].min(14)),
                        _ => {}
                    }
                    options = &options[length..];
                }
            }
        }
        Some(Self {
            from: half(body, 0),
            to: half(body, 2),
            seq: word(body, 4),
            ack: word(body, 8),
            flags: body[13] & 0x3f,
            window: half(body, 14),
            mss,
            scale,
            data,
        })
    }

    pub(crate) fn write(&self, data: &[u8]) -> Vec<u8> {
        let mut options = Vec::new();
        if let Some(mss) = self.mss {
            options.extend_from_slice(&[2, 4]);
            options.extend_from_slice(&mss.to_be_bytes());
        }
        if let Some(scale) = self.scale {
            options.extend_from_slice(&[1, 3, 3, scale]);
        }
        let header = u8::try_from(20 + options.len()).expect("few options");
        let mut out = Vec::with_capacity(usize::from(header) + data.len());
        out.extend_from_slice(&self.from.to_be_bytes());
        out.extend_from_slice(&self.to.to_be_bytes());
        out.extend_from_slice(&self.seq.to_be_bytes());
        out.extend_from_slice(&self.ack.to_be_bytes());
        out.extend_from_slice(&[header << 2, self.flags]);
        out.extend_from_slice(&self.window.to_be_bytes());
        out.extend_from_slice(&[0; 4]);
        out.extend_from_slice(&options);
        out.extend_from_slice(data);
        out
    }
}

/// An ARP message about IPv4 on Ethernet.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Arp {
    /// Whether it asks, or else answers.
    pub(crate) asks: bool,
    pub(crate) from: (Mac, Ipv4Addr),
    pub(crate) to: (Mac, Ipv4Addr),
}

impl Arp {
    pub(crate) fn read(body: &[u8]) -> Option<Self> {
        let body = body.get(..28)?;
        if body[..6] != [0, 1, 8, 0, 6, 4] {
            return None;
        }
        let end = |at: usize| {
            let mac: Mac = body[at..at + 6].try_into().expect("six");
            let ip: [u8; 4] = body[at + 6..at + 10].try_into().expect("four");
            (mac, Ipv4Addr::from(ip))
        };
        match half(body, 6) {
            operation @ (1 | 2) => Some(Self {
                asks: operation == 1,
                from: end(8),
                to: end(18),
            }),
            _ => None,
        }
    }

    pub(crate) fn write(&self) -> Vec<u8> {
        let mut out = vec![0, 1, 8, 0, 6, 4, 0, if self.asks { 1 } else { 2 }];
        for (mac, ip) in [self.from, self.to] {
            out.extend_from_slice(&mac);
            out.extend_from_slice(&ip.octets());
        }
        out
    }
}

/// Cuts `packet` into fragments of at most `mtu` bytes; `id` tells them from others'. None of
/// one that is a fragment itself and would end past what a packet can have.
pub(crate) fn fragments(packet: &[u8], mtu: usize, id: u32) -> Vec<Vec<u8>> {
    let Some(ip) = Ip::read(packet) else {
        return Vec::new();
    };
    if packet.len() <= mtu {
        return vec![packet.to_vec()];
    }
    let body = &packet[ip.body..ip.end];
    let v4 = ip.src.is_ipv4();
    let header = if v4 { ip.body } else { ip.body + 8 };
    let Some(room) = mtu.checked_sub(header).map(|room| room / 8 * 8) else {
        return Vec::new();
    };
    if room == 0 {
        return Vec::new();
    }
    let (_, first, more_after) = ip.fragment.unwrap_or((0, 0, false));
    if first + body.len() > PACKET_MAX {
        return Vec::new();
    }
    let mut out = Vec::new();
    for (index, part) in body.chunks(room).enumerate() {
        let at = first + index * room;
        let more = more_after || at - first + part.len() < body.len();
        let mut one = packet[..ip.body].to_vec();
        if v4 {
            let length = u16::try_from(header + part.len()).unwrap_or(u16::MAX);
            let place = u16::try_from(at / 8).unwrap_or(0) | u16::from(more) << 13;
            one[2..4].copy_from_slice(&length.to_be_bytes());
            one[4..6].copy_from_slice(&id.to_be_bytes()[2..]);
            one[6..8].copy_from_slice(&place.to_be_bytes());
        } else {
            let length = u16::try_from(header - V6 + part.len()).unwrap_or(u16::MAX);
            let place = u16::try_from(at).unwrap_or(0) | u16::from(more);
            one[4..6].copy_from_slice(&length.to_be_bytes());
            one[6] = FRAGMENT;
            one.extend_from_slice(&[ip.proto, 0]);
            one.extend_from_slice(&place.to_be_bytes());
            one.extend_from_slice(&id.to_be_bytes());
        }
        one.extend_from_slice(part);
        seal_header(&mut one);
        out.push(one);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: IpAddr = IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1));
    const B: IpAddr = IpAddr::V4(Ipv4Addr::new(10, 0, 0, 2));

    #[test]
    fn what_is_written_is_read_and_intact() {
        let six = (
            IpAddr::V6(Ipv6Addr::LOCALHOST),
            IpAddr::V6(Ipv6Addr::new(0xfd00, 0, 0, 0, 0, 0, 0, 2)),
        );
        for (src, dst) in [(A, B), six] {
            let made = packet(src, dst, UDP, 64, 0x10, &udp(5, 6, b"odd"));
            let ip = Ip::read(&made).expect("a packet");
            assert_eq!((ip.src, ip.dst, ip.proto), (src, dst, UDP));
            assert_eq!((ip.ttl, ip.tos, ip.end), (64, 0x10, made.len()));
            assert_eq!(ip.ports(&made), Some((5, 6)));
            assert!(intact(&made, &ip));
            let mut bad = made.clone();
            *bad.last_mut().expect("bytes") ^= 1;
            assert!(!intact(&bad, &ip));
        }
    }

    #[test]
    fn a_segment_keeps_its_options() {
        let segment = Segment {
            from: 1,
            to: 2,
            seq: 3,
            ack: 4,
            flags: SYN | ACK,
            window: 5,
            mss: Some(1460),
            scale: Some(7),
            data: 28,
        };
        assert_eq!(Segment::read(&segment.write(b"data")), Some(segment));
    }

    #[test]
    fn fragments_fit_and_carry_all_of_it() {
        let data: Vec<u8> = (0..4000_u32).map(|byte| byte.to_le_bytes()[0]).collect();
        let whole = packet(A, B, UDP, 64, 0, &udp(5, 6, &data));
        let parts = fragments(&whole, 1500, 9);
        assert_eq!(parts.len(), 3);
        let mut body = Vec::new();
        for (index, part) in parts.iter().enumerate() {
            assert!(part.len() <= 1500);
            let ip = Ip::read(part).expect("a packet");
            assert_eq!(ip.fragment, Some((9, body.len(), index < 2)));
            body.extend_from_slice(&part[ip.body..ip.end]);
        }
        assert_eq!(body, whole[V4..]);
    }
}
