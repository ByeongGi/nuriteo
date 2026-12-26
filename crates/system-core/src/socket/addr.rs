//! Socket addresses: parsing `sockaddr` bytes the way each family's bind and connect check them,
//! and encoding them back.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, SocketAddrV4, SocketAddrV6};

use crate::abi::{Errno, SockaddrIn, SockaddrIn6, SockaddrUn, socket};

/// Bytes of `sun_path`.
const SUN_PATH: usize = 108;

/// The name of an `AF_UNIX` socket.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum UnixAddr {
    Unnamed,
    /// A filesystem path, as the caller spelled it.
    Path(Vec<u8>),
    /// A name in the abstract namespace, without the leading NUL.
    Abstract(Vec<u8>),
}

/// A bound or peer address.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SockAddr {
    Inet(SocketAddr),
    Unix(UnixAddr),
    /// A `sockaddr_nl`: the port of a routing socket, 0 for the kernel, and its groups.
    Netlink {
        port: u32,
        groups: u32,
    },
}

impl SockAddr {
    /// The `sockaddr` bytes `getsockname`, `accept`, and `recvfrom` return; an IPv4 address on
    /// an IPv6 socket is reported as IPv4-mapped.
    pub(crate) fn encode(&self, v6: bool) -> Vec<u8> {
        match self {
            Self::Inet(addr) if v6 => {
                let (ip, flowinfo, scope) = match addr {
                    SocketAddr::V4(v4) => (v4.ip().to_ipv6_mapped(), 0, 0),
                    SocketAddr::V6(v6) => (*v6.ip(), v6.flowinfo(), v6.scope_id()),
                };
                let mut bytes = vec![0; SockaddrIn6::SIZE];
                SockaddrIn6 {
                    sin6_family: family(socket::AF_INET6),
                    sin6_port: addr.port().to_be_bytes(),
                    sin6_flowinfo: flowinfo.to_be_bytes(),
                    sin6_addr: ip.octets(),
                    sin6_scope_id: scope,
                }
                .encode(&mut bytes);
                bytes
            }
            Self::Inet(addr) => {
                let ip = match addr.ip() {
                    IpAddr::V4(ip) => ip,
                    IpAddr::V6(ip) => ip.to_ipv4_mapped().unwrap_or(Ipv4Addr::UNSPECIFIED),
                };
                let mut bytes = vec![0; SockaddrIn::SIZE];
                SockaddrIn {
                    sin_family: family(socket::AF_INET),
                    sin_port: addr.port().to_be_bytes(),
                    sin_addr: ip.octets(),
                    sin_zero: [0; 8],
                }
                .encode(&mut bytes);
                bytes
            }
            Self::Netlink { port, groups } => [
                &family(socket::AF_NETLINK).to_le_bytes()[..],
                &[0, 0],
                &port.to_le_bytes(),
                &groups.to_le_bytes(),
            ]
            .concat(),
            Self::Unix(name) => {
                let mut bytes = vec![0; SockaddrUn::SIZE];
                SockaddrUn {
                    sun_family: family(socket::AF_UNIX),
                }
                .encode(&mut bytes);
                match name {
                    UnixAddr::Unnamed => {}
                    UnixAddr::Path(path) => {
                        bytes.extend_from_slice(path);
                        bytes.push(0);
                    }
                    UnixAddr::Abstract(name) => {
                        bytes.push(0);
                        bytes.extend_from_slice(name);
                    }
                }
                bytes
            }
        }
    }

    pub(crate) fn inet(&self) -> Option<SocketAddr> {
        match self {
            Self::Inet(addr) => Some(*addr),
            Self::Unix(_) | Self::Netlink { .. } => None,
        }
    }
}

fn family(raw: u32) -> u16 {
    u16::try_from(raw).expect("address families fit in u16")
}

/// The family field of a `sockaddr`, or `None` when the bytes are too short to hold it.
pub(crate) fn family_of(bytes: &[u8]) -> Option<u32> {
    bytes
        .get(..2)
        .map(|raw| u32::from(u16::from_le_bytes([raw[0], raw[1]])))
}

/// An `AF_INET` address, as `inet_bind` and `inet_dgram_connect` check one: shorter than
/// `sockaddr_in` is `EINVAL`. The family is left for the caller to judge.
pub(crate) fn parse_v4(bytes: &[u8]) -> Result<SocketAddrV4, Errno> {
    if bytes.len() < SockaddrIn::SIZE {
        return Err(Errno::EINVAL);
    }
    let raw = SockaddrIn::decode(bytes);
    Ok(SocketAddrV4::new(
        Ipv4Addr::from(raw.sin_addr),
        u16::from_be_bytes(raw.sin_port),
    ))
}

/// An `AF_INET6` address; Linux accepts the 24-byte RFC 2133 form without a scope id.
pub(crate) fn parse_v6(bytes: &[u8]) -> Result<SocketAddrV6, Errno> {
    const RFC2133: usize = 24;
    if bytes.len() < RFC2133 {
        return Err(Errno::EINVAL);
    }
    let mut full = [0; SockaddrIn6::SIZE];
    let n = bytes.len().min(SockaddrIn6::SIZE);
    full[..n].copy_from_slice(&bytes[..n]);
    let raw = SockaddrIn6::decode(&full);
    Ok(SocketAddrV6::new(
        Ipv6Addr::from(raw.sin6_addr),
        u16::from_be_bytes(raw.sin6_port),
        u32::from_be_bytes(raw.sin6_flowinfo),
        raw.sin6_scope_id,
    ))
}

/// What an `AF_UNIX` address asks for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum UnixTarget {
    /// Only the family: `bind` picks an abstract name.
    Autobind,
    Named(UnixAddr),
}

/// An `AF_UNIX` address, as Linux `unix_validate_addr` and `unix_mkname_bsd` read one: a path
/// ends at the first NUL within the given length.
pub(crate) fn parse_unix(bytes: &[u8]) -> Result<UnixTarget, Errno> {
    if family_of(bytes) != Some(socket::AF_UNIX) || bytes.len() > SockaddrUn::SIZE + SUN_PATH {
        return Err(Errno::EINVAL);
    }
    let path = &bytes[SockaddrUn::SIZE..];
    Ok(match path.first() {
        None => UnixTarget::Autobind,
        Some(0) => UnixTarget::Named(UnixAddr::Abstract(path[1..].to_vec())),
        Some(_) => {
            let end = path
                .iter()
                .position(|byte| *byte == 0)
                .unwrap_or(path.len());
            UnixTarget::Named(UnixAddr::Path(path[..end].to_vec()))
        }
    })
}

/// Whether `ip` names this machine: the IPv4 loopback network, the IPv6 loopback, and the
/// IPv4-mapped forms of the IPv4 loopback.
pub(crate) fn is_loopback(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => ip.is_loopback(),
        IpAddr::V6(ip) => {
            ip.is_loopback() || ip.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
        }
    }
}

/// Folds an IPv4-mapped IPv6 address to IPv4, so both families compare alike.
pub(crate) fn canonical(addr: SocketAddr) -> SocketAddr {
    match addr {
        SocketAddr::V6(v6) => match v6.ip().to_ipv4_mapped() {
            Some(v4) => SocketAddr::new(IpAddr::V4(v4), v6.port()),
            None => addr,
        },
        SocketAddr::V4(_) => addr,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unix_paths_end_at_the_first_nul_and_abstract_names_keep_every_byte() {
        let mut bytes = vec![1, 0];
        bytes.extend_from_slice(b"sock\0junk");
        assert_eq!(
            parse_unix(&bytes),
            Ok(UnixTarget::Named(UnixAddr::Path(b"sock".to_vec())))
        );
        assert_eq!(
            parse_unix(&[1, 0, 0, b'a', 0]),
            Ok(UnixTarget::Named(UnixAddr::Abstract(b"a\0".to_vec())))
        );
        assert_eq!(parse_unix(&[1, 0]), Ok(UnixTarget::Autobind));
        assert_eq!(parse_unix(&[2, 0, b'x']), Err(Errno::EINVAL));
    }

    #[test]
    fn mapped_addresses_encode_for_the_socket_family() {
        let addr = SockAddr::Inet("127.0.0.1:80".parse().expect("valid"));
        let v6 = addr.encode(true);
        assert_eq!(v6.len(), SockaddrIn6::SIZE);
        assert_eq!(&v6[8..24], &Ipv4Addr::LOCALHOST.to_ipv6_mapped().octets());
        assert_eq!(addr.encode(false)[2..8], [0, 80, 127, 0, 0, 1]);
        assert!(is_loopback("::ffff:127.0.0.2".parse().expect("valid")));
    }
}
