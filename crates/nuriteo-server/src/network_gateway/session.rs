//! One relay's session: its connections, datagram peers and lookups. It is driven with whole
//! frames and answers on a channel, and knows nothing of WebSockets.

use std::collections::{BTreeMap, HashMap};
use std::future::pending;
use std::io::{self, ErrorKind};
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use bytes::{Bytes, BytesMut};
use tokio::io::AsyncWriteExt;
use tokio::io::Interest;
use tokio::io::unix::AsyncFd;
use tokio::net::TcpStream;
use tokio::sync::{Notify, mpsc};
use tokio::task::JoinSet;
use tokio::time::{Duration, sleep_until, timeout};

use super::own::{Own, has_ipv6, is_local_ip};
use super::policy::{Policy, Protocol, Refusal, host_name};
use super::wire::{CHUNK, Failure, NotAFrame, Reply, Request, WINDOW};
use super::{Admission, LookupFailed, NetworkGateway, Place, Usage, lock};

/// A name's addresses are its own for this long after its last lookup; then it is looked up again.
const NAME_LIFETIME: Duration = Duration::from_secs(600);
const MAX_KNOWN_ADDRESSES: usize = 4096;
/// Names one address is known by. A guest can have a server of its own that gives one address for
/// any number of names.
const MAX_NAMES: usize = 16;
/// Names a log line has of an address; the others are counted.
const MAX_LOGGED_NAMES: usize = 3;
/// Addresses one lookup gives the guest.
const MAX_ADDRESSES: usize = 32;
const MAX_LOOKUPS: usize = 32;
const MAX_DATAGRAM: usize = 65_535;
/// A datagram peer is forgotten sooner than a connection: nothing says when it is done.
const DATAGRAM_IDLE: Duration = Duration::from_secs(60);
/// Destinations a report lists; the others are only counted.
const MAX_DESTINATIONS: usize = 64;

/// What a session did, for the audit log: where to and how much, and nothing of what was in it.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct Report {
    pub(crate) connections: u64,
    /// Connections the policy let through and the other end did not take.
    pub(crate) failures: u64,
    pub(crate) refusals: u64,
    pub(crate) sent: u64,
    pub(crate) received: u64,
    /// Connections by destination. An address and not a name, which the guest chose.
    pub(crate) destinations: BTreeMap<String, u64>,
    /// Connections to destinations past the ones listed.
    pub(crate) unlisted: u64,
}

impl Report {
    fn connected(&mut self, destination: String) {
        self.connections += 1;
        if self.destinations.len() < MAX_DESTINATIONS
            || self.destinations.contains_key(&destination)
        {
            *self.destinations.entry(destination).or_default() += 1;
        } else {
            self.unlisted += 1;
        }
    }
}

/// The report of a session that may still be open.
#[derive(Clone)]
pub(crate) struct LiveReport(Arc<Mutex<Report>>);

impl LiveReport {
    pub(crate) fn read(&self) -> Report {
        lock(&self.0).clone()
    }
}

/// Which address each recent lookup gave, and by what name.
type Names = HashMap<IpAddr, HashMap<String, Instant>>;

/// What the session and its tasks share.
#[derive(Clone)]
struct Shared {
    gateway: Arc<NetworkGateway>,
    usage: Arc<Usage>,
    /// Encoded replies. Bounded: a relay that does not read stops the connections it does not read.
    replies: mpsc::Sender<Bytes>,
    names: Arc<Mutex<Names>>,
    report: Arc<Mutex<Report>>,
    /// Ties this session's log lines to its audit events, which say whose it is.
    id: Arc<str>,
}

impl Shared {
    async fn reply(&self, reply: Reply<'_>) {
        // The channel closes only when the session ends, and then nobody needs the answer.
        let _ = self.replies.send(reply.encode()).await;
    }

    fn refused(&self, protocol: Protocol, to: SocketAddr, reason: &str) {
        lock(&self.report).refusals += 1;
        let Some(unwritten) = self.usage.line() else {
            return;
        };
        let (names, more_names) = logged_names(known_names(&self.names, to.ip()));
        tracing::info!(
            event_name = "network_gateway.refused",
            session = &*self.id,
            protocol = protocol.as_str(),
            destination = %to,
            names,
            more_names,
            reason,
            unwritten,
            "network gateway refused a destination"
        );
    }

    /// An allowed destination that was not there, which is what scanning its ports looks like.
    fn failed(&self, to: SocketAddr, reason: Failure) {
        lock(&self.report).failures += 1;
        if let Some(unwritten) = self.usage.line() {
            tracing::info!(
                event_name = "network_gateway.connect_failed",
                session = &*self.id,
                destination = %to,
                ?reason,
                unwritten,
                "a network gateway connection was not made"
            );
        }
    }
}

enum Done {
    Tunnel(u32),
    Flow(FlowKey),
    Lookup,
}

/// A guest's port and the peer it sent to.
type FlowKey = (u16, SocketAddr);

/// One socket that both sends and receives. It is not Tokio's `UdpSocket`, which refuses to send
/// until it has seen the socket writable, and would lose the first datagram to every peer.
type FlowSocket = AsyncFd<std::net::UdpSocket>;

struct Flow {
    socket: Arc<FlowSocket>,
    moved: Arc<Mutex<Moved>>,
}

pub(crate) struct Session {
    shared: Shared,
    _admission: Admission,
    tunnels: HashMap<u32, Arc<Tunnel>>,
    flows: HashMap<FlowKey, Flow>,
    lookups: usize,
    /// Dropping it ends every connection with the session.
    tasks: JoinSet<Done>,
}

impl Session {
    /// Greets the relay. `id` names the session in the log.
    pub(crate) async fn open(
        gateway: Arc<NetworkGateway>,
        admission: Admission,
        replies: mpsc::Sender<Bytes>,
        id: &str,
    ) -> Self {
        let shared = Shared {
            usage: Arc::clone(&admission.0),
            gateway,
            replies,
            names: Arc::default(),
            report: Arc::default(),
            id: id.into(),
        };
        shared.reply(Reply::Hello { v6: has_ipv6() }).await;
        Self {
            shared,
            _admission: admission,
            tunnels: HashMap::new(),
            flows: HashMap::new(),
            lookups: 0,
            tasks: JoinSet::new(),
        }
    }

    pub(crate) fn report(&self) -> LiveReport {
        LiveReport(Arc::clone(&self.shared.report))
    }

    #[cfg(test)]
    pub(crate) fn open_connections(&self) -> usize {
        self.tunnels.len() + self.flows.len()
    }

    /// Takes one frame. An error is a relay that does not speak the protocol.
    pub(crate) async fn receive(&mut self, frame: &Bytes) -> Result<(), NotAFrame> {
        match Request::decode(frame)? {
            Request::Open { id, to } => self.connect(id, canonical(to)).await,
            Request::Data { id, bytes } => {
                if let Some(tunnel) = self.tunnels.get(&id)
                    && (!self.shared.usage.count(bytes.len()) || !tunnel.take(&bytes))
                {
                    tunnel.stop(Stop::Gateway);
                }
            }
            Request::End { id } => {
                if let Some(tunnel) = self.tunnels.get(&id) {
                    lock(&tunnel.outgoing).end = true;
                    tunnel.to_write.notify_one();
                }
            }
            Request::Reset { id } => {
                // The id is the relay's to use again, so its answers must stop now.
                if let Some(tunnel) = self.tunnels.remove(&id) {
                    tunnel.stop(Stop::Relay);
                }
            }
            Request::Credit { id, bytes } => {
                if let Some(tunnel) = self.tunnels.get(&id) {
                    let mut credit = lock(&tunnel.credit);
                    *credit = credit.saturating_add(u64::from(bytes));
                    drop(credit);
                    tunnel.to_read.notify_one();
                }
            }
            Request::Resolve { id, name } => self.resolve(id, &name).await,
            Request::Datagram { port, to, bytes } => self.datagram(port, canonical(to), &bytes),
        }
        Ok(())
    }

    /// Forgets what has ended, one thing a call; waits while nothing has.
    pub(crate) async fn settle(&mut self) {
        match self.tasks.join_next().await {
            Some(Ok(Done::Tunnel(id))) => {
                // The relay may have reset this id and opened it again.
                if self.tunnels.get(&id).is_some_and(|tunnel| tunnel.is_over()) {
                    self.tunnels.remove(&id);
                }
            }
            Some(Ok(Done::Flow(key))) => {
                self.flows.remove(&key);
            }
            Some(Ok(Done::Lookup)) => self.lookups -= 1,
            Some(Err(error)) => {
                tracing::error!(
                    event_name = "network_gateway.task_failed",
                    panicked = error.is_panic(),
                    "a network gateway task failed"
                );
            }
            None => pending().await,
        }
    }

    /// Asks the limits and the policy about `to`, the very address that is connected to next.
    pub(super) fn admit(&self, protocol: Protocol, to: SocketAddr) -> Result<Place, Failure> {
        let shared = &self.shared;
        let usage = &shared.usage;
        let has_token = || lock(&usage.meter).connects.take(Instant::now());
        // Before the policy, so that being refused is no faster than being let through. A datagram
        // has paid with its own token, and one that is refused must not use up the connections'.
        if protocol == Protocol::Tcp && !has_token() {
            shared.refused(protocol, to, "limit");
            return Err(Failure::Limit);
        }
        let names = known_names(&shared.names, to.ip());
        let of_host = shared.gateway.own_host.owns(to.ip());
        let own = of_host != Own::No || is_local_ip(to.ip());
        if let Err(refusal) = shared.gateway.policy.check(protocol, to, &names, own) {
            let unsure = of_host == Own::Unknown && refusal == Refusal::OwnAddress;
            let reason = if unsure {
                "own-address-unknown"
            } else {
                refusal.as_str()
            };
            shared.refused(protocol, to, reason);
            return Err(Failure::Policy);
        }
        let place = || {
            if (protocol == Protocol::Udp && !has_token()) || !usage.count(0) {
                return None;
            }
            let of_user = Arc::clone(&usage.connections);
            let of_all = Arc::clone(&shared.gateway.connections);
            Some(Place([
                of_user.try_acquire_owned().ok()?,
                of_all.try_acquire_owned().ok()?,
            ]))
        };
        place().ok_or_else(|| {
            shared.refused(protocol, to, "limit");
            Failure::Limit
        })
    }

    async fn connect(&mut self, id: u32, to: SocketAddr) {
        if self.tunnels.contains_key(&id) {
            return;
        }
        match self.admit(Protocol::Tcp, to) {
            Ok(place) => {
                let tunnel = Arc::new(Tunnel::new());
                self.tunnels.insert(id, Arc::clone(&tunnel));
                let shared = self.shared.clone();
                self.tasks.spawn(async move {
                    carry(&shared, id, to, &tunnel).await;
                    drop(place);
                    Done::Tunnel(id)
                });
            }
            Err(reason) => self.shared.reply(Reply::Failed { id, reason }).await,
        }
    }

    async fn resolve(&mut self, id: u32, asked: &str) {
        if !lock(&self.shared.usage.meter).lookups.take(Instant::now()) {
            return self.shared.reply(Reply::LookupFailed { id }).await;
        }
        let name = host_name(asked).filter(|name| self.shared.gateway.policy.may_resolve(name));
        let Some(name) = name else {
            lock(&self.shared.report).refusals += 1;
            // The name is the guest's own text, which may be anything; it is not worth a log line.
            return self
                .shared
                .reply(Reply::Resolved { id, addresses: &[] })
                .await;
        };
        if self.lookups >= MAX_LOOKUPS {
            return self.shared.reply(Reply::LookupFailed { id }).await;
        }
        self.lookups += 1;
        let shared = self.shared.clone();
        self.tasks.spawn(async move {
            look_up(&shared, id, name).await;
            Done::Lookup
        });
    }

    /// One connected socket for each guest port and peer, so only the peer that was checked
    /// answers. What is refused is lost, as datagrams are.
    fn datagram(&mut self, port: u16, to: SocketAddr, bytes: &[u8]) {
        let shared = &self.shared;
        if !lock(&shared.usage.meter).datagrams.take(Instant::now()) {
            return;
        }
        let key = (port, to);
        if !self.flows.contains_key(&key) {
            let Ok(place) = self.admit(Protocol::Udp, to) else {
                return;
            };
            let Ok(socket) = datagram_socket(to).map(Arc::new) else {
                return;
            };
            let moved = Arc::new(Mutex::new(Moved::nothing()));
            lock(&shared.report).connected(format!("udp {to}"));
            let record = Record::new(shared, Protocol::Udp, to, &moved);
            let flow = Flow {
                socket: Arc::clone(&socket),
                moved,
            };
            self.flows.insert(key, flow);
            let shared = shared.clone();
            self.tasks.spawn(async move {
                hear(&shared, key, &socket, &record.moved).await;
                drop((record, place));
                Done::Flow(key)
            });
        }
        let Some(flow) = self.flows.get(&key) else {
            return;
        };
        if shared.usage.count(bytes.len()) && flow.socket.get_ref().send(bytes).is_ok() {
            lock(&shared.report).sent += bytes.len() as u64;
            lock(&flow.moved).sent += bytes.len() as u64;
        }
    }
}

/// An IPv4 address has one form here, however the guest wrote it.
fn canonical(address: SocketAddr) -> SocketAddr {
    SocketAddr::new(address.ip().to_canonical(), address.port())
}

fn known_names(names: &Mutex<Names>, ip: IpAddr) -> Vec<String> {
    lock(names)
        .get(&ip)
        .into_iter()
        .flatten()
        .filter(|(_, at)| at.elapsed() < NAME_LIFETIME)
        .map(|(name, _)| name.clone())
        .collect()
}

/// A few of an address's names for a log line, and how many more there are.
fn logged_names(mut names: Vec<String>) -> (String, usize) {
    names.sort_unstable();
    let more = names.len().saturating_sub(MAX_LOGGED_NAMES);
    names.truncate(MAX_LOGGED_NAMES);
    (names.join(" "), more)
}

/// Adds `name` to what one address is known by. When that is full the oldest name goes, but one
/// that a rule denies goes last: forgetting it would open the address.
fn remember(known: &mut HashMap<String, Instant>, name: &str, policy: &Policy) {
    known.retain(|_, at| at.elapsed() < NAME_LIFETIME);
    if known.len() >= MAX_NAMES && !known.contains_key(name) {
        let oldest = known
            .iter()
            .min_by_key(|(name, at)| (policy.denies_name(name), **at))
            .map(|(name, _)| name.clone());
        if let Some(oldest) = oldest {
            known.remove(&oldest);
        }
    }
    known.insert(name.to_owned(), Instant::now());
}

/// Looks `name` up in one of the user's places. A lookup nobody waits for any more goes on and
/// keeps its place, because the resolver's thread does: so a user whose lookups hang has used up
/// their own places and nobody else's.
async fn ask(shared: &Shared, name: String) -> Result<Vec<IpAddr>, LookupFailed> {
    let place = Arc::clone(&shared.usage.lookups)
        .acquire_owned()
        .await
        .map_err(|_| LookupFailed)?;
    let lookup = (shared.gateway.resolver)(name);
    tokio::spawn(async move {
        let _place = place;
        lookup.await
    })
    .await
    .map_err(|_| LookupFailed)?
}

async fn look_up(shared: &Shared, id: u32, name: String) {
    let gateway = &shared.gateway;
    let found = timeout(gateway.limits.lookup_timeout, ask(shared, name.clone()))
        .await
        .unwrap_or(Err(LookupFailed));
    let Ok(found) = found else {
        return shared.reply(Reply::LookupFailed { id }).await;
    };
    let mut addresses: Vec<IpAddr> = Vec::new();
    for ip in found.iter().map(IpAddr::to_canonical) {
        if gateway.policy.may_reveal(ip)
            && !addresses.contains(&ip)
            && addresses.len() < MAX_ADDRESSES
        {
            addresses.push(ip);
        }
    }
    if addresses.is_empty() && !found.is_empty() {
        lock(&shared.report).refusals += 1;
        if let Some(unwritten) = shared.usage.line() {
            tracing::info!(
                event_name = "network_gateway.name_hidden",
                session = &*shared.id,
                name,
                unwritten,
                "a name has only addresses the network gateway does not reach"
            );
        }
    }
    {
        let mut names = lock(&shared.names);
        if names.len() >= MAX_KNOWN_ADDRESSES {
            names.retain(|_, known| {
                known.retain(|_, at| at.elapsed() < NAME_LIFETIME);
                !known.is_empty()
            });
        }
        for ip in &addresses {
            if names.len() < MAX_KNOWN_ADDRESSES || names.contains_key(ip) {
                remember(names.entry(*ip).or_default(), &name, &gateway.policy);
            }
        }
    }
    let addresses = &addresses;
    shared.reply(Reply::Resolved { id, addresses }).await;
}

/// A socket that talks to `to` alone.
fn datagram_socket(to: SocketAddr) -> io::Result<FlowSocket> {
    let any: SocketAddr = if to.is_ipv4() {
        (std::net::Ipv4Addr::UNSPECIFIED, 0).into()
    } else {
        (std::net::Ipv6Addr::UNSPECIFIED, 0).into()
    };
    let socket = std::net::UdpSocket::bind(any)?;
    socket.connect(to)?;
    socket.set_nonblocking(true)?;
    AsyncFd::with_interest(socket, Interest::READABLE)
}

/// Passes on what a datagram peer answers until it has been quiet for long enough.
async fn hear(shared: &Shared, (port, from): FlowKey, socket: &FlowSocket, moved: &Mutex<Moved>) {
    let idle = DATAGRAM_IDLE.min(shared.gateway.limits.idle_timeout);
    let mut buffer = vec![0; MAX_DATAGRAM];
    loop {
        let heard = socket.async_io(Interest::READABLE, |socket| socket.recv(&mut buffer));
        match timeout(idle, heard).await {
            Ok(Ok(length)) => {
                if !shared.usage.count(length) {
                    return;
                }
                lock(&shared.report).received += length as u64;
                lock(moved).received += length as u64;
                let bytes = &buffer[..length];
                shared.reply(Reply::Datagram { port, from, bytes }).await;
            }
            // The peer's "port unreachable" ends the flow; the next datagram starts another.
            Ok(Err(_)) | Err(_) => return,
        }
    }
}

enum Stop {
    /// The relay reset the connection and wants no answer.
    Relay,
    /// The relay, or the user's hour, went past what it may.
    Gateway,
}

/// One connection as the session sees it; `carry` moves its bytes.
struct Tunnel {
    outgoing: Mutex<Outgoing>,
    to_write: Notify,
    /// Bytes the relay still takes.
    credit: Mutex<u64>,
    to_read: Notify,
    stopped: Mutex<Option<Stop>>,
    to_stop: Notify,
    over: Mutex<bool>,
}

struct Outgoing {
    bytes: BytesMut,
    /// What the relay was granted and has not used.
    granted: usize,
    end: bool,
}

impl Tunnel {
    fn new() -> Self {
        Self {
            outgoing: Mutex::new(Outgoing {
                bytes: BytesMut::new(),
                granted: WINDOW as usize,
                end: false,
            }),
            to_write: Notify::new(),
            credit: Mutex::new(u64::from(WINDOW)),
            to_read: Notify::new(),
            stopped: Mutex::new(None),
            to_stop: Notify::new(),
            over: Mutex::new(false),
        }
    }

    /// Queues bytes of the guest; false when they are more than it was granted.
    fn take(&self, bytes: &[u8]) -> bool {
        let mut outgoing = lock(&self.outgoing);
        let Some(granted) = outgoing.granted.checked_sub(bytes.len()) else {
            return false;
        };
        outgoing.granted = granted;
        if !outgoing.end {
            outgoing.bytes.extend_from_slice(bytes);
        }
        drop(outgoing);
        self.to_write.notify_one();
        true
    }

    fn stop(&self, stop: Stop) {
        lock(&self.stopped).get_or_insert(stop);
        self.to_stop.notify_one();
    }

    fn is_over(&self) -> bool {
        *lock(&self.over)
    }
}

const fn failure(kind: ErrorKind) -> Failure {
    match kind {
        ErrorKind::ConnectionRefused | ErrorKind::ConnectionReset => Failure::Refused,
        ErrorKind::NetworkUnreachable | ErrorKind::AddrNotAvailable => Failure::NoRoute,
        ErrorKind::TimedOut => Failure::TimedOut,
        _ => Failure::NoHost,
    }
}

/// One connection from its start to its end.
async fn carry(shared: &Shared, id: u32, to: SocketAddr, tunnel: &Tunnel) {
    let limits = &shared.gateway.limits;
    let connected = tokio::select! {
        connected = timeout(limits.connect_timeout, TcpStream::connect(to)) => connected,
        () = tunnel.to_stop.notified() => return finish(shared, id, tunnel).await,
    };
    let stream = match connected {
        Ok(Ok(stream)) => stream,
        Ok(Err(error)) => {
            *lock(&tunnel.over) = true;
            let reason = failure(error.kind());
            shared.failed(to, reason);
            return shared.reply(Reply::Failed { id, reason }).await;
        }
        Err(_) => {
            *lock(&tunnel.over) = true;
            let reason = Failure::TimedOut;
            shared.failed(to, reason);
            return shared.reply(Reply::Failed { id, reason }).await;
        }
    };
    let _ = stream.set_nodelay(true);
    lock(&shared.report).connected(to.to_string());
    let moved = Arc::new(Mutex::new(Moved::nothing()));
    let _record = Record::new(shared, Protocol::Tcp, to, &moved);
    shared.reply(Reply::Opened { id }).await;
    let closed = transfer(shared, id, tunnel, stream, &moved).await;
    if closed {
        *lock(&tunnel.over) = true;
    } else {
        finish(shared, id, tunnel).await;
    }
}

/// Tells the relay its connection was cut, unless it did that itself.
async fn finish(shared: &Shared, id: u32, tunnel: &Tunnel) {
    *lock(&tunnel.over) = true;
    if !matches!(*lock(&tunnel.stopped), Some(Stop::Relay)) {
        shared.reply(Reply::Reset { id }).await;
    }
}

struct Moved {
    last: Instant,
    sent: u64,
    received: u64,
}

impl Moved {
    fn nothing() -> Self {
        Self {
            last: Instant::now(),
            sent: 0,
            received: 0,
        }
    }
}

/// One connection or datagram flow for the log. Its line is written when this is dropped, so that
/// one the end of the session cuts has its line too.
struct Record {
    shared: Shared,
    protocol: Protocol,
    to: SocketAddr,
    /// What the address was known by when it was let through.
    names: (String, usize),
    started: Instant,
    moved: Arc<Mutex<Moved>>,
}

impl Record {
    fn new(shared: &Shared, protocol: Protocol, to: SocketAddr, moved: &Arc<Mutex<Moved>>) -> Self {
        Self {
            shared: shared.clone(),
            protocol,
            to,
            names: logged_names(known_names(&shared.names, to.ip())),
            started: Instant::now(),
            moved: Arc::clone(moved),
        }
    }
}

impl Drop for Record {
    fn drop(&mut self) {
        let (sent, received) = {
            let moved = lock(&self.moved);
            (moved.sent, moved.received)
        };
        let (names, more_names) = &self.names;
        tracing::info!(
            event_name = "network_gateway.connection",
            session = &*self.shared.id,
            protocol = self.protocol.as_str(),
            destination = %self.to,
            names,
            more_names,
            sent,
            received,
            duration_ms = u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX),
            "network gateway connection ended"
        );
    }
}

/// Moves bytes both ways under credit; true when both ends closed in order.
async fn transfer(
    shared: &Shared,
    id: u32,
    tunnel: &Tunnel,
    mut stream: TcpStream,
    moved: &Mutex<Moved>,
) -> bool {
    let idle_timeout = shared.gateway.limits.idle_timeout;
    let orderly = {
        let (reader, mut writer) = stream.split();
        let write = async {
            loop {
                let (bytes, end) = {
                    let mut outgoing = lock(&tunnel.outgoing);
                    (outgoing.bytes.split(), outgoing.end)
                };
                if bytes.is_empty() {
                    if end {
                        return writer.shutdown().await;
                    }
                    tunnel.to_write.notified().await;
                    continue;
                }
                for chunk in bytes.chunks(CHUNK) {
                    writer.write_all(chunk).await?;
                    {
                        let mut moved = lock(moved);
                        moved.last = Instant::now();
                        moved.sent += chunk.len() as u64;
                    }
                    lock(&shared.report).sent += chunk.len() as u64;
                    // Before the relay hears of it, so that it may use it at once.
                    lock(&tunnel.outgoing).granted += chunk.len();
                    let bytes = u32::try_from(chunk.len()).unwrap_or(u32::MAX);
                    shared.reply(Reply::Credit { id, bytes }).await;
                }
            }
        };
        let read = async {
            loop {
                let credit = *lock(&tunnel.credit);
                if credit == 0 {
                    tunnel.to_read.notified().await;
                    continue;
                }
                reader.readable().await?;
                let size = usize::try_from(credit).unwrap_or(CHUNK).min(CHUNK);
                let mut buffer = vec![0; size];
                let length = match reader.try_read(&mut buffer) {
                    Ok(0) => {
                        shared.reply(Reply::End { id }).await;
                        return Ok(());
                    }
                    Ok(length) => length,
                    Err(error) if error.kind() == ErrorKind::WouldBlock => continue,
                    Err(error) => return Err(error),
                };
                if !shared.usage.count(length) {
                    return Err(ErrorKind::QuotaExceeded.into());
                }
                *lock(&tunnel.credit) -= length as u64;
                {
                    let mut moved = lock(moved);
                    moved.last = Instant::now();
                    moved.received += length as u64;
                }
                lock(&shared.report).received += length as u64;
                let bytes = &buffer[..length];
                shared.reply(Reply::Data { id, bytes }).await;
            }
        };
        let idle = async {
            loop {
                let until = lock(moved).last + idle_timeout;
                if until <= Instant::now() {
                    return;
                }
                sleep_until(until.into()).await;
            }
        };
        tokio::select! {
            ended = async { tokio::try_join!(write, read) } => ended.is_ok(),
            () = idle => false,
            () = tunnel.to_stop.notified() => false,
        }
    };
    if !orderly {
        // The remote end hears a reset, as it would from the guest itself.
        let _ = stream.set_zero_linger();
    }
    orderly
}
