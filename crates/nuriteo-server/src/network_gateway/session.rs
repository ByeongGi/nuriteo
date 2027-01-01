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
use tokio::net::{TcpStream, UdpSocket};
use tokio::sync::{Notify, mpsc};
use tokio::task::JoinSet;
use tokio::time::{Duration, sleep_until, timeout};

use super::policy::host_name;
use super::wire::{CHUNK, Failure, NotAFrame, Reply, Request, WINDOW};
use super::{Admission, LookupFailed, NetworkGateway, Place, Usage, has_ipv6, is_local_ip, lock};

/// A name's addresses are its own for this long after its last lookup; then it is looked up again.
const NAME_LIFETIME: Duration = Duration::from_secs(600);
const MAX_KNOWN_ADDRESSES: usize = 4096;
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
    pub(crate) refusals: u64,
    pub(crate) sent: u64,
    pub(crate) received: u64,
    /// Connections by destination. An address and not a name, which the guest chose.
    pub(crate) destinations: BTreeMap<String, u64>,
}

impl Report {
    fn connected(&mut self, destination: String) {
        self.connections += 1;
        if self.destinations.len() < MAX_DESTINATIONS
            || self.destinations.contains_key(&destination)
        {
            *self.destinations.entry(destination).or_default() += 1;
        }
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
}

enum Done {
    Tunnel(u32),
    Flow(FlowKey),
    Lookup,
}

/// A guest's port and the peer it sent to.
type FlowKey = (u16, SocketAddr);

pub(crate) struct Session {
    shared: Shared,
    _admission: Admission,
    /// Addresses the application's own URL has.
    own: Vec<IpAddr>,
    tunnels: HashMap<u32, Arc<Tunnel>>,
    /// The sending half of each flow. Not Tokio's, which refuses to send until it has seen the
    /// socket writable, and would lose the first datagram to every peer.
    flows: HashMap<FlowKey, Arc<std::net::UdpSocket>>,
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
        let own = match &gateway.own_host {
            Some(host) => match host.trim_matches(['[', ']']).parse::<IpAddr>() {
                Ok(ip) => vec![ip],
                Err(_) => timeout(
                    gateway.limits.lookup_timeout,
                    (gateway.resolver)(host.clone()),
                )
                .await
                .ok()
                .and_then(Result::ok)
                .unwrap_or_default(),
            },
            None => Vec::new(),
        };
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
            own: own.iter().map(IpAddr::to_canonical).collect(),
            tunnels: HashMap::new(),
            flows: HashMap::new(),
            lookups: 0,
            tasks: JoinSet::new(),
        }
    }

    pub(crate) fn report(&self) -> Report {
        lock(&self.shared.report).clone()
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
                if let Some(tunnel) = self.tunnels.get(&id) {
                    if !self.shared.usage.count(bytes.len()) || !tunnel.take(&bytes) {
                        tunnel.stop(Stop::Gateway);
                    }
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

    /// Asks the policy and the limits about `to`, the very address that is connected to next.
    fn admit(&self, to: SocketAddr) -> Result<Place, Failure> {
        let names = known_names(&self.shared.names, to.ip());
        let own = self.own.contains(&to.ip()) || is_local_ip(to.ip());
        let shared = &self.shared;
        let refused = |reason: &str| {
            lock(&shared.report).refusals += 1;
            tracing::info!(
                event_name = "network_gateway.refused",
                session = &*shared.id,
                destination = %to,
                names = names.join(" "),
                reason,
                "network gateway refused a destination"
            );
        };
        if let Err(refusal) = shared.gateway.policy.check(to.ip(), to.port(), &names, own) {
            refused(refusal.as_str());
            return Err(Failure::Policy);
        }
        let place = || {
            if !lock(&shared.usage.meter).connects.take(Instant::now()) || !shared.usage.count(0) {
                return None;
            }
            let of_user = Arc::clone(&shared.usage.connections);
            let of_all = Arc::clone(&shared.gateway.connections);
            Some(Place([
                of_user.try_acquire_owned().ok()?,
                of_all.try_acquire_owned().ok()?,
            ]))
        };
        place().ok_or_else(|| {
            refused("limit");
            Failure::Limit
        })
    }

    async fn connect(&mut self, id: u32, to: SocketAddr) {
        if self.tunnels.contains_key(&id) {
            return;
        }
        match self.admit(to) {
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
        let name = host_name(asked).filter(|name| self.shared.gateway.policy.may_resolve(name));
        let Some(name) = name else {
            lock(&self.shared.report).refusals += 1;
            // The name is the guest's own text, which may be anything; it is not worth a log line.
            return self
                .shared
                .reply(Reply::Resolved { id, addresses: &[] })
                .await;
        };
        let allowed = lock(&self.shared.usage.meter).lookups.take(Instant::now());
        if !allowed || self.lookups >= MAX_LOOKUPS {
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
        let socket = match self.flows.get(&key) {
            Some(socket) => Arc::clone(socket),
            None => {
                let Ok(place) = self.admit(to) else { return };
                let Ok((socket, receiving)) = datagram_socket(to) else {
                    return;
                };
                let socket = Arc::new(socket);
                self.flows.insert(key, Arc::clone(&socket));
                lock(&shared.report).connected(format!("udp {to}"));
                let shared = shared.clone();
                self.tasks.spawn(async move {
                    hear(&shared, key, &receiving).await;
                    drop(place);
                    Done::Flow(key)
                });
                socket
            }
        };
        if shared.usage.count(bytes.len()) && socket.send(bytes).is_ok() {
            lock(&shared.report).sent += bytes.len() as u64;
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

async fn look_up(shared: &Shared, id: u32, name: String) {
    let gateway = &shared.gateway;
    let found = timeout(
        gateway.limits.lookup_timeout,
        (gateway.resolver)(name.clone()),
    )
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
        tracing::info!(
            event_name = "network_gateway.name_hidden",
            session = &*shared.id,
            name,
            "a name has only addresses the network gateway does not reach"
        );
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
                names
                    .entry(*ip)
                    .or_default()
                    .insert(name.clone(), Instant::now());
            }
        }
    }
    let addresses = &addresses;
    shared.reply(Reply::Resolved { id, addresses }).await;
}

/// A socket that talks to `to` alone, to send with and to receive with.
fn datagram_socket(to: SocketAddr) -> io::Result<(std::net::UdpSocket, UdpSocket)> {
    let any: SocketAddr = if to.is_ipv4() {
        (std::net::Ipv4Addr::UNSPECIFIED, 0).into()
    } else {
        (std::net::Ipv6Addr::UNSPECIFIED, 0).into()
    };
    let socket = std::net::UdpSocket::bind(any)?;
    socket.connect(to)?;
    socket.set_nonblocking(true)?;
    let receiving = UdpSocket::from_std(socket.try_clone()?)?;
    Ok((socket, receiving))
}

/// Passes on what a datagram peer answers until it has been quiet for long enough.
async fn hear(shared: &Shared, (port, from): FlowKey, socket: &UdpSocket) {
    let idle = DATAGRAM_IDLE.min(shared.gateway.limits.idle_timeout);
    let mut buffer = vec![0; MAX_DATAGRAM];
    loop {
        match timeout(idle, socket.recv(&mut buffer)).await {
            Ok(Ok(length)) => {
                if !shared.usage.count(length) {
                    return;
                }
                lock(&shared.report).received += length as u64;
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
            return shared.reply(Reply::Failed { id, reason }).await;
        }
        Err(_) => {
            *lock(&tunnel.over) = true;
            let reason = Failure::TimedOut;
            return shared.reply(Reply::Failed { id, reason }).await;
        }
    };
    let started = Instant::now();
    let _ = stream.set_nodelay(true);
    lock(&shared.report).connected(to.to_string());
    shared.reply(Reply::Opened { id }).await;
    let moved = Mutex::new(Moved {
        last: Instant::now(),
        sent: 0,
        received: 0,
    });
    let closed = transfer(shared, id, tunnel, stream, &moved).await;
    if closed {
        *lock(&tunnel.over) = true;
    } else {
        finish(shared, id, tunnel).await;
    }
    let (sent, received) = {
        let moved = lock(&moved);
        (moved.sent, moved.received)
    };
    tracing::info!(
        event_name = "network_gateway.connection",
        session = &*shared.id,
        destination = %to,
        names = known_names(&shared.names, to.ip()).join(" "),
        sent,
        received,
        duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
        "network gateway connection ended"
    );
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
