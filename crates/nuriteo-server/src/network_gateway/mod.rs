//! The network gateway: TCP connections, UDP datagrams and name lookups of a Linux kernel in the
//! browser, made by this server under the operator's policy (`docs/design/network.md`).
//!
//! It is off unless the operator turns it on, and then reaches only what the operator allowed. The
//! address that was checked is the address that is connected to: names are looked up here, and a
//! connection is asked for by address. TLS stays in the guest, so the gateway moves ciphertext.

mod policy;
mod session;
mod wire;

use std::collections::HashMap;
use std::fmt;
use std::net::{IpAddr, ToSocketAddrs, UdpSocket};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use futures_util::future::BoxFuture;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

pub use policy::{InvalidRule, Policy};
pub(crate) use session::{Report, Session};
pub(crate) use wire::MAX_FRAME;

/// Bounds on what one user, and everyone together, may do through the gateway.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GatewayLimits {
    /// Connections and datagram peers one user may have open at once, over all their tabs.
    pub connections_per_user: usize,
    /// The same for everyone.
    pub connections: usize,
    /// Open WebSockets of one user.
    pub sessions_per_user: usize,
    /// Bytes one user may move in an hour, both directions together.
    pub bytes_per_hour: u64,
    pub connect_timeout: Duration,
    /// A connection or datagram peer that moves no byte for this long is closed.
    pub idle_timeout: Duration,
    pub lookup_timeout: Duration,
    /// New connections, lookups and datagrams per second after a burst of `RATE_BURST` seconds.
    pub connects_per_second: u32,
    pub lookups_per_second: u32,
    pub datagrams_per_second: u32,
    /// How often an open session's login and role are checked again.
    pub recheck_interval: Duration,
}

impl Default for GatewayLimits {
    fn default() -> Self {
        Self {
            connections_per_user: 64,
            connections: 1024,
            sessions_per_user: 4,
            bytes_per_hour: 1024 * 1024 * 1024,
            connect_timeout: Duration::from_secs(10),
            idle_timeout: Duration::from_secs(300),
            lookup_timeout: Duration::from_secs(5),
            connects_per_second: 10,
            lookups_per_second: 20,
            datagrams_per_second: 500,
            recheck_interval: Duration::from_secs(30),
        }
    }
}

/// What the operator turned on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayConfig {
    pub policy: Policy,
    pub limits: GatewayLimits,
}

/// Seconds' worth of a rate one user may use at once.
const RATE_BURST: u32 = 10;
const HOUR: Duration = Duration::from_secs(3600);
/// Lookups of the system's resolver at once; each holds a thread until it answers.
const SYSTEM_LOOKUPS: usize = 64;

/// A lookup that did not get an answer, as opposed to the answer that there is no such name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LookupFailed;

pub type Resolver =
    Arc<dyn Fn(String) -> BoxFuture<'static, Result<Vec<IpAddr>, LookupFailed>> + Send + Sync>;

/// The gateway of this server process: its policy, and what each user has open.
pub struct NetworkGateway {
    policy: Policy,
    limits: GatewayLimits,
    resolver: Resolver,
    /// The host of the application's own URL, which may be this server behind a balancer.
    own_host: Option<String>,
    users: Mutex<HashMap<String, Arc<Usage>>>,
    connections: Arc<Semaphore>,
}

impl fmt::Debug for NetworkGateway {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("NetworkGateway")
            .field("policy", &self.policy)
            .field("limits", &self.limits)
            .finish_non_exhaustive()
    }
}

impl NetworkGateway {
    #[must_use]
    pub fn new(config: GatewayConfig, own_host: Option<String>) -> Self {
        Self {
            connections: Arc::new(Semaphore::new(config.limits.connections)),
            policy: config.policy,
            limits: config.limits,
            resolver: system_resolver(),
            own_host,
            users: Mutex::new(HashMap::new()),
        }
    }

    /// Looks names up with `resolver` and not the system's; tests name their servers with it.
    #[must_use]
    pub fn with_resolver(mut self, resolver: Resolver) -> Self {
        self.resolver = resolver;
        self
    }

    pub(crate) const fn limits(&self) -> &GatewayLimits {
        &self.limits
    }

    /// A place for one more session of `user`, or `None` when they have as many as they may.
    pub(crate) fn admit(&self, user: &str) -> Option<Admission> {
        let mut users = lock(&self.users);
        let now = Instant::now();
        // What a user moved counts for the hour, so leaving and coming back does not renew it.
        users.retain(|_, usage| {
            usage.sessions.load(Ordering::Relaxed) > 0 || !lock(&usage.meter).stale(now)
        });
        let usage = Arc::clone(
            users
                .entry(user.to_owned())
                .or_insert_with(|| Arc::new(Usage::new(&self.limits, now))),
        );
        // Counted under the lock on `users`, so two requests cannot take the last place.
        if usage.sessions.load(Ordering::Relaxed) >= self.limits.sessions_per_user {
            return None;
        }
        usage.sessions.fetch_add(1, Ordering::Relaxed);
        Some(Admission(usage))
    }
}

/// One session's place among its user's; given back when dropped.
#[derive(Debug)]
pub(crate) struct Admission(Arc<Usage>);

impl Drop for Admission {
    fn drop(&mut self) {
        self.0.sessions.fetch_sub(1, Ordering::Relaxed);
    }
}

/// What one user has open and has moved, over all their sessions.
#[derive(Debug)]
struct Usage {
    sessions: AtomicUsize,
    connections: Arc<Semaphore>,
    bytes_per_hour: u64,
    meter: Mutex<Meter>,
}

#[derive(Debug)]
struct Meter {
    hour: Instant,
    bytes: u64,
    connects: Bucket,
    lookups: Bucket,
    datagrams: Bucket,
}

impl Meter {
    fn stale(&self, now: Instant) -> bool {
        now.duration_since(self.hour) >= HOUR
    }
}

impl Usage {
    fn new(limits: &GatewayLimits, now: Instant) -> Self {
        Self {
            sessions: AtomicUsize::new(0),
            connections: Arc::new(Semaphore::new(limits.connections_per_user)),
            bytes_per_hour: limits.bytes_per_hour,
            meter: Mutex::new(Meter {
                hour: now,
                bytes: 0,
                connects: Bucket::new(limits.connects_per_second, now),
                lookups: Bucket::new(limits.lookups_per_second, now),
                datagrams: Bucket::new(limits.datagrams_per_second, now),
            }),
        }
    }

    /// Counts bytes that move; false once the user has had all of this hour's.
    fn count(&self, bytes: usize) -> bool {
        let mut meter = lock(&self.meter);
        let now = Instant::now();
        if meter.stale(now) {
            meter.hour = now;
            meter.bytes = 0;
        }
        meter.bytes = meter.bytes.saturating_add(bytes as u64);
        meter.bytes <= self.bytes_per_hour
    }
}

/// A token bucket that holds [`RATE_BURST`] seconds of its rate.
#[derive(Debug)]
struct Bucket {
    tokens: f64,
    rate: f64,
    last: Instant,
}

impl Bucket {
    fn new(per_second: u32, now: Instant) -> Self {
        Self {
            tokens: f64::from(per_second * RATE_BURST),
            rate: f64::from(per_second),
            last: now,
        }
    }

    fn take(&mut self, now: Instant) -> bool {
        let earned = now.duration_since(self.last).as_secs_f64() * self.rate;
        self.last = now;
        self.tokens = (self.tokens + earned).min(self.rate * f64::from(RATE_BURST));
        if self.tokens < 1.0 {
            return false;
        }
        self.tokens -= 1.0;
        true
    }
}

/// A connection's places in the user's count and in everyone's.
#[derive(Debug)]
struct Place(#[expect(dead_code, reason = "held until dropped")] [OwnedSemaphorePermit; 2]);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// `getaddrinfo` on a thread of its own. A thread whose caller gave up still holds its place, so a
/// resolver that does not answer cannot take every thread of the process.
fn system_resolver() -> Resolver {
    let places = Arc::new(Semaphore::new(SYSTEM_LOOKUPS));
    Arc::new(move |name: String| {
        let places = Arc::clone(&places);
        Box::pin(async move {
            let place = places.acquire_owned().await.map_err(|_| LookupFailed)?;
            tokio::task::spawn_blocking(move || {
                let _place = place;
                // With its last dot a name is not tried below the server's own search domains.
                let absolute = if name.contains('.') {
                    format!("{name}.")
                } else {
                    name
                };
                match (absolute.as_str(), 0).to_socket_addrs() {
                    Ok(found) => Ok(found.map(|address| address.ip()).collect()),
                    // The standard library keeps the resolver's code only in the text. What is not
                    // known to be passing is taken for "no such name".
                    Err(error) => {
                        let text = error.to_string();
                        if text.contains("Temporary failure") || text.contains("Try again") {
                            Err(LookupFailed)
                        } else {
                            Ok(Vec::new())
                        }
                    }
                }
            })
            .await
            .map_err(|_| LookupFailed)?
        })
    })
}

/// The address this server would send from to reach `ip`. Connecting a datagram socket sends
/// nothing; it only asks the kernel for the route.
fn source_to(ip: IpAddr) -> Option<IpAddr> {
    let any: IpAddr = if ip.is_ipv4() {
        std::net::Ipv4Addr::UNSPECIFIED.into()
    } else {
        std::net::Ipv6Addr::UNSPECIFIED.into()
    };
    let socket = UdpSocket::bind((any, 0)).ok()?;
    socket.connect((ip, 9)).ok()?;
    socket.local_addr().ok().map(|address| address.ip())
}

/// Whether `ip` is an address of this machine: what it sends there, it sends from there.
fn is_local_ip(ip: IpAddr) -> bool {
    source_to(ip) == Some(ip)
}

fn has_ipv6() -> bool {
    source_to(IpAddr::V6(std::net::Ipv6Addr::new(
        0x2600, 0, 0, 0, 0, 0, 0, 0,
    )))
    .is_some()
}

#[cfg(test)]
mod tests;
