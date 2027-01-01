//! Which addresses are this server's own: those of the machine, and those the host of the
//! application's URL has, which may be a balancer in front of it.

use std::collections::HashMap;
use std::io::{self, ErrorKind};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, UdpSocket};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tokio::time::timeout;

use super::{LookupFailed, Resolver, lock};

/// How often the host is looked up again, and how soon after a lookup that failed.
pub(super) const REFRESH: Duration = Duration::from_secs(60);
pub(super) const RETRY: Duration = Duration::from_secs(5);
/// An address stays the host's for this long after the last answer that had it: a balancer's name
/// gives some of its addresses at a time.
const KEPT: Duration = Duration::from_secs(3600);

/// Whether an address is this server's.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Own {
    Yes,
    No,
    /// The host has never been looked up, so its address could be any.
    Unknown,
}

pub(super) struct HostAddresses {
    /// The host to look up; none when there is none or it is an address.
    host: Option<String>,
    /// Apart from the one the guests share, which they can keep busy.
    pub(super) resolver: Resolver,
    found: Mutex<Found>,
}

struct Found {
    /// When each address was last in an answer. `None` until there is an answer.
    addresses: Option<HashMap<IpAddr, Instant>>,
    failing: bool,
}

impl HostAddresses {
    pub(super) fn new(host: Option<String>, resolver: Resolver) -> Self {
        let literal = host
            .as_deref()
            .and_then(|host| host.trim_matches(['[', ']']).parse::<IpAddr>().ok())
            .map(|ip| ip.to_canonical());
        let host = host.filter(|_| literal.is_none());
        let addresses = host.is_none().then(|| {
            literal
                .into_iter()
                .map(|ip| (ip, Instant::now()))
                .collect::<HashMap<_, _>>()
        });
        Self {
            host,
            resolver,
            found: Mutex::new(Found {
                addresses,
                failing: false,
            }),
        }
    }

    pub(super) const fn is_looked_up(&self) -> bool {
        self.host.is_some()
    }

    pub(super) fn owns(&self, ip: IpAddr) -> Own {
        match &lock(&self.found).addresses {
            None => Own::Unknown,
            Some(addresses) if addresses.contains_key(&ip) => Own::Yes,
            Some(_) => Own::No,
        }
    }

    /// Looks the host up once; false when that gave nothing, and what was known stays.
    pub(super) async fn refresh(&self, limit: Duration) -> bool {
        let Some(host) = &self.host else { return true };
        let answer = timeout(limit, (self.resolver)(host.clone()))
            .await
            .unwrap_or(Err(LookupFailed))
            .unwrap_or_default();
        let mut found = lock(&self.found);
        if answer.is_empty() {
            let known = found.addresses.is_some();
            if !std::mem::replace(&mut found.failing, true) {
                tracing::error!(
                    event_name = "network_gateway.own_host_lookup_failed",
                    host,
                    known,
                    "the host of NURITEO_EXTERNAL_URL did not resolve; the network gateway keeps \
                     the addresses it knows, and without any opens only what a rule names by its \
                     exact address"
                );
            }
            return false;
        }
        let now = Instant::now();
        let addresses = found.addresses.get_or_insert_default();
        addresses.retain(|_, seen| now.duration_since(*seen) < KEPT);
        addresses.extend(answer.iter().map(|ip| (ip.to_canonical(), now)));
        if std::mem::replace(&mut found.failing, false) {
            tracing::info!(
                event_name = "network_gateway.own_host_lookup_recovered",
                host,
                "the host of NURITEO_EXTERNAL_URL resolves again"
            );
        }
        true
    }
}

/// The address this server would send from to reach `ip`. Connecting a datagram socket sends
/// nothing; it only asks the kernel for the route.
fn source_to(ip: IpAddr) -> io::Result<IpAddr> {
    let any: IpAddr = if ip.is_ipv4() {
        Ipv4Addr::UNSPECIFIED.into()
    } else {
        Ipv6Addr::UNSPECIFIED.into()
    };
    let socket = UdpSocket::bind((any, 0))?;
    socket.connect((ip, 9))?;
    Ok(socket.local_addr()?.ip())
}

/// Whether `ip` is an address of this machine: what it sends there, it sends from there. To
/// connect to the unspecified address is to connect to this machine too.
pub(super) fn is_local_ip(ip: IpAddr) -> bool {
    ip.is_unspecified() || is_source(ip, source_to(ip))
}

/// A probe that failed says nothing, for want of a descriptor perhaps, and then the address is
/// taken for this machine's; but what no route leads to is not.
fn is_source(ip: IpAddr, source: io::Result<IpAddr>) -> bool {
    match source {
        Ok(source) => source == ip,
        Err(error) => !matches!(
            error.kind(),
            ErrorKind::NetworkUnreachable
                | ErrorKind::HostUnreachable
                | ErrorKind::AddrNotAvailable
        ),
    }
}

pub(super) fn has_ipv6() -> bool {
    source_to(IpAddr::V6(Ipv6Addr::new(0x2600, 0, 0, 0, 0, 0, 0, 0))).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_the_addresses_of_this_machine() {
        for own in ["127.0.0.1", "0.0.0.0", "::"] {
            assert!(is_local_ip(own.parse().unwrap()), "{own}");
        }
        assert!(!is_local_ip("192.0.2.1".parse().unwrap()));
    }

    #[test]
    fn a_probe_that_fails_closes_the_address() {
        let ip: IpAddr = "192.0.2.1".parse().unwrap();
        // EMFILE: the process has no descriptor left.
        assert!(is_source(ip, Err(io::Error::from_raw_os_error(24))));
        assert!(!is_source(ip, Err(ErrorKind::NetworkUnreachable.into())));
    }
}
