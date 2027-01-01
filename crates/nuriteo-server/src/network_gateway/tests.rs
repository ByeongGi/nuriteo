use std::net::SocketAddr;

use bytes::Bytes;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, UdpSocket as TokioUdpSocket};
use tokio::sync::mpsc;
use tokio::time::timeout;

use super::own::Own;
use super::policy::Protocol;
use super::wire::{CHUNK, Failure, WINDOW};
use super::*;

const SOON: Duration = Duration::from_secs(5);

fn gateway(allow: &[&str], limits: GatewayLimits) -> NetworkGateway {
    let policy = Policy::parse(allow.iter().copied(), []).unwrap();
    NetworkGateway::new(GatewayConfig { policy, limits }, None)
}

/// A session and the relay's end of it, which speaks in raw frames.
struct Relay {
    session: Session,
    replies: mpsc::Receiver<Bytes>,
}

impl Relay {
    async fn open(gateway: &Arc<NetworkGateway>, user: &str) -> Self {
        let (sender, mut replies) = mpsc::channel(8);
        let admission = gateway.admit(user).unwrap();
        let session = Session::open(Arc::clone(gateway), admission, sender, "test").await;
        assert_eq!(replies.recv().await.unwrap()[0], 16);
        Self { session, replies }
    }

    async fn send(&mut self, kind: u8, id: u32, body: &[u8]) {
        let mut frame = vec![kind];
        frame.extend_from_slice(&id.to_le_bytes());
        frame.extend_from_slice(body);
        self.session.receive(&frame.into()).await.unwrap();
    }

    async fn connect(&mut self, id: u32, to: SocketAddr) {
        self.send(1, id, &endpoint(to)).await;
    }

    /// Waits until every connection has been forgotten.
    async fn idle(&mut self) {
        timeout(SOON, async {
            while self.session.open_connections() > 0 {
                self.session.settle().await;
            }
        })
        .await
        .expect("a connection is still open");
    }

    /// The next reply as its kind, id and body.
    async fn next(&mut self) -> (u8, u32, Vec<u8>) {
        let reply = timeout(SOON, async {
            loop {
                tokio::select! {
                    reply = self.replies.recv() => return reply.unwrap(),
                    () = self.session.settle() => {}
                }
            }
        })
        .await
        .expect("no reply");
        let id = u32::from_le_bytes(reply[1..5].try_into().unwrap());
        (reply[0], id, reply[5..].to_vec())
    }
}

fn endpoint(to: SocketAddr) -> Vec<u8> {
    let mut body = vec![if to.is_ipv4() { 4 } else { 6 }];
    body.extend_from_slice(&to.port().to_be_bytes());
    match to.ip() {
        IpAddr::V4(ip) => body.extend_from_slice(&ip.octets()),
        IpAddr::V6(ip) => body.extend_from_slice(&ip.octets()),
    }
    body
}

/// A server that sends back what it gets, and ends after its client has.
async fn echo() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            tokio::spawn(async move {
                let (mut reader, mut writer) = socket.split();
                let _ = tokio::io::copy(&mut reader, &mut writer).await;
                let _ = writer.shutdown().await;
            });
        }
    });
    address
}

const OPENED: u8 = 17;
const FAILED: u8 = 18;
const POLICY: u8 = 4;
const LIMIT: u8 = 5;

#[tokio::test]
async fn refuses_this_machine_and_cloud_metadata_by_default() {
    let server = echo().await;
    let gateway = Arc::new(gateway(&["public:*"], GatewayLimits::default()));
    let mut relay = Relay::open(&gateway, "user").await;
    let closed = [
        server.to_string(),
        "169.254.169.254:80".into(),
        "10.0.0.1:80".into(),
        "[::1]:80".into(),
        format!("[::ffff:127.0.0.1]:{}", server.port()),
        "0.0.0.0:80".into(),
    ];
    for (id, to) in (1..).zip(&closed) {
        relay.connect(id, to.parse().unwrap()).await;
        assert_eq!(relay.next().await, (FAILED, id, vec![POLICY]), "{to}");
    }
    let report = relay.session.report().read();
    assert_eq!((report.connections, report.refusals), (0, 6));
}

#[tokio::test]
async fn carries_an_allowed_connection_and_the_end_of_each_stream() {
    let server = echo().await;
    let gateway = Arc::new(gateway(&[&server.to_string()], GatewayLimits::default()));
    let mut relay = Relay::open(&gateway, "user").await;
    relay.connect(7, server).await;
    assert_eq!(relay.next().await, (OPENED, 7, vec![]));
    relay.send(2, 7, b"hello").await;
    let mut seen = [relay.next().await, relay.next().await];
    seen.sort();
    assert_eq!(seen, [(2, 7, b"hello".to_vec()), (5, 7, vec![5, 0, 0, 0])]);
    relay.send(3, 7, &[]).await;
    assert_eq!(relay.next().await, (3, 7, vec![]));
    relay.idle().await;
    let report = relay.session.report().read();
    assert_eq!((report.sent, report.received), (5, 5));
    assert_eq!(report.destinations.get(&server.to_string()), Some(&1));
}

#[tokio::test]
async fn reads_no_further_than_its_credit_and_takes_no_more_than_it_granted() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let server = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        // Never reads, so what the relay sends stays in flight.
        let _ = socket.write_all(&vec![1; WINDOW as usize * 3]).await;
        std::future::pending::<()>().await;
    });
    let gateway = Arc::new(gateway(&[&server.to_string()], GatewayLimits::default()));
    let mut relay = Relay::open(&gateway, "user").await;
    relay.connect(1, server).await;
    assert_eq!(relay.next().await.0, OPENED);
    let mut got = 0;
    while got < WINDOW as usize {
        let (kind, _, bytes) = relay.next().await;
        assert_eq!(kind, 2);
        got += bytes.len();
    }
    assert_eq!(got, WINDOW as usize);
    let more = timeout(Duration::from_millis(100), relay.replies.recv()).await;
    assert!(more.is_err(), "no byte past the credit");
    relay.send(5, 1, &10_u32.to_le_bytes()).await;
    assert_eq!(relay.next().await.2.len(), 10);

    // More at once than was granted, before any of it can have been written.
    for _ in 0..=WINDOW as usize / CHUNK {
        relay.send(2, 1, &vec![0; CHUNK]).await;
    }
    loop {
        match relay.next().await.0 {
            5 => {}
            kind => break assert_eq!(kind, 4, "the connection is reset"),
        }
    }
}

#[tokio::test]
async fn a_name_that_changes_its_address_opens_nothing() {
    let server = echo().await;
    let answers = Arc::new(Mutex::new(vec![
        vec!["127.0.0.1", "8.8.8.8", "10.0.0.1"],
        vec!["127.0.0.1"],
    ]));
    let asked = Arc::clone(&answers);
    let resolver: Resolver = Arc::new(move |_| {
        let answer = lock(&asked).pop().unwrap_or_default();
        let ips = answer.iter().map(|ip| ip.parse().unwrap()).collect();
        Box::pin(async move { Ok(ips) })
    });
    let allow = format!("rebind.example:{}", server.port());
    let gateway = gateway(&[&allow], GatewayLimits::default()).with_resolver(resolver);
    let mut relay = Relay::open(&Arc::new(gateway), "user").await;

    relay.send(6, 1, b"rebind.example").await;
    assert_eq!(
        relay.next().await,
        (19, 1, vec![1]),
        "a private answer is hidden"
    );
    relay.send(6, 2, b"ReBind.example.").await;
    assert_eq!(relay.next().await, (19, 2, vec![0, 4, 8, 8, 8, 8]));
    // Connecting looks nothing up: the address is checked as it is.
    relay.connect(3, server).await;
    assert_eq!(relay.next().await, (FAILED, 3, vec![POLICY]));
    let unnamed = SocketAddr::from(([8, 8, 4, 4], server.port()));
    relay.connect(4, unnamed).await;
    assert_eq!(relay.next().await, (FAILED, 4, vec![POLICY]));
    // A name no rule opens is not asked for.
    relay.send(6, 5, b"data.attacker.example").await;
    assert_eq!(relay.next().await, (19, 5, vec![1]));
    assert!(lock(&answers).is_empty());
}

/// A resolver that answers with what `answer` holds when it is asked, and never when that is `None`.
fn changing(answer: &Arc<Mutex<Option<Vec<IpAddr>>>>) -> Resolver {
    let answer = Arc::clone(answer);
    Arc::new(move |name| {
        assert_eq!(name, "app.example");
        let answer = lock(&answer).clone();
        Box::pin(async move {
            match answer {
                Some(answer) => Ok(answer),
                None => std::future::pending().await,
            }
        })
    })
}

#[tokio::test]
async fn the_applications_own_address_is_closed_until_it_is_known_and_after() {
    const EXACT: &str = "203.0.114.9:443";
    let ip = |text: &str| text.parse::<IpAddr>().unwrap();
    let policy = Policy::parse(["public:443", "10.0.0.0/8:443", EXACT], []).unwrap();
    let config = GatewayConfig {
        policy,
        limits: GatewayLimits {
            lookup_timeout: Duration::from_millis(20),
            ..GatewayLimits::default()
        },
    };
    let answer = Arc::new(Mutex::new(None));
    let gateway = Arc::new(
        NetworkGateway::new(config, Some("app.example".into()))
            .with_own_resolver(changing(&answer)),
    );
    let relay = Relay::open(&gateway, "user").await;
    let reach = |to: &str| {
        relay
            .session
            .admit(Protocol::Tcp, to.parse().unwrap())
            .map(drop)
    };
    // The lookup hangs, then fails; either way only what a rule names exactly is open.
    for failing in [None, Some(vec![])] {
        *lock(&answer) = failing;
        assert!(!gateway.refresh_own_host().await);
        assert_eq!(reach("8.8.8.8:443"), Err(Failure::Policy));
        assert_eq!(reach("10.0.0.5:443"), Err(Failure::Policy));
        assert_eq!(reach(EXACT), Ok(()));
    }
    *lock(&answer) = Some(vec![ip("8.8.8.8"), ip("10.0.0.5")]);
    assert!(gateway.refresh_own_host().await);
    // What was known stays through a failure, and through an answer with another of its addresses.
    *lock(&answer) = None;
    assert!(!gateway.refresh_own_host().await);
    *lock(&answer) = Some(vec![ip("8.8.4.4")]);
    assert!(gateway.refresh_own_host().await);
    for own in ["8.8.8.8:443", "10.0.0.5:443", "8.8.4.4:443"] {
        assert_eq!(reach(own), Err(Failure::Policy), "{own}");
    }
    for other in ["1.1.1.1:443", "10.0.0.6:443"] {
        assert_eq!(reach(other), Ok(()), "{other}");
    }
}

#[tokio::test]
async fn a_started_gateway_looks_its_own_host_up_by_itself() {
    let answer = Arc::new(Mutex::new(Some(vec!["8.8.8.8".parse().unwrap()])));
    let config = GatewayConfig {
        policy: Policy::parse(["public:443"], []).unwrap(),
        limits: GatewayLimits::default(),
    };
    let gateway = NetworkGateway::new(config, Some("app.example".into()))
        .with_own_resolver(changing(&answer))
        .start();
    timeout(SOON, async {
        while gateway.own_host.owns("8.8.8.8".parse().unwrap()) != Own::Yes {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
}

#[derive(Clone, Default)]
struct Log(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Log {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        lock(&self.0).extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Log {
    /// Keeps what this thread logs while the guard lives.
    fn keep() -> (Self, tracing::subscriber::DefaultGuard) {
        let log = Self::default();
        let writer = log.clone();
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .with_writer(move || writer.clone())
            .finish();
        (log, tracing::subscriber::set_default(subscriber))
    }

    fn lines(&self, event: &str) -> Vec<String> {
        String::from_utf8(lock(&self.0).clone())
            .unwrap()
            .lines()
            .filter(|line| line.contains(&format!("event_name=\"{event}\"")))
            .map(str::to_owned)
            .collect()
    }
}

#[tokio::test]
async fn being_refused_costs_as_much_as_being_let_through() {
    let (log, _guard) = Log::keep();
    let limits = GatewayLimits {
        connects_per_second: 1,
        datagrams_per_second: 1000,
        ..GatewayLimits::default()
    };
    let gateway = Arc::new(gateway(&["public:443"], limits));
    let mut relay = Relay::open(&gateway, "user").await;
    let closed: SocketAddr = "10.0.0.1:443".parse().unwrap();
    for id in 1..=RATE_BURST {
        relay.connect(id, closed).await;
        assert_eq!(relay.next().await, (FAILED, id, vec![POLICY]));
    }
    relay.connect(99, closed).await;
    assert_eq!(relay.next().await, (FAILED, 99, vec![LIMIT]));
    // Datagrams have a rate of their own, and their lines are as few.
    for _ in 0..1000 {
        relay.send(7, 5000, &endpoint(closed)).await;
    }
    assert_eq!(
        relay.session.report().read().refusals,
        u64::from(RATE_BURST) + 1 + 1000
    );
    let lines = log.lines("network_gateway.refused").len();
    assert!(
        (20..100).contains(&lines),
        "{lines} lines for 1011 refusals"
    );
}

/// Answers every name with `ip`.
fn always(ip: &str) -> Resolver {
    let ip: IpAddr = ip.parse().unwrap();
    Arc::new(move |_| Box::pin(async move { Ok(vec![ip]) }))
}

#[tokio::test]
async fn an_address_is_known_by_few_names_and_logged_by_fewer() {
    let (log, _guard) = Log::keep();
    let policy = Policy::parse(["public:443"], ["bad.example:443"]).unwrap();
    let limits = GatewayLimits::default();
    let gateway = NetworkGateway::new(GatewayConfig { policy, limits }, None)
        .with_resolver(always("8.8.8.8"));
    let mut relay = Relay::open(&Arc::new(gateway), "user").await;
    relay.send(6, 1, b"bad.example").await;
    relay.next().await;
    for id in 2..60 {
        let name = format!("{}{id}.example", "n".repeat(60));
        relay.send(6, id, name.as_bytes()).await;
        assert_eq!(relay.next().await.2[0], 0);
    }
    relay.connect(100, "8.8.8.8:80".parse().unwrap()).await;
    assert_eq!(relay.next().await, (FAILED, 100, vec![POLICY]));
    let lines = log.lines("network_gateway.refused");
    assert_eq!(lines.len(), 1);
    assert!(lines[0].contains("more_names=13"), "{}", lines[0]);
    assert!(lines[0].len() < 600, "{}", lines[0]);
    // The names that came after it did not push out the one that is denied.
    relay.connect(101, "8.8.8.8:443".parse().unwrap()).await;
    assert_eq!(relay.next().await, (FAILED, 101, vec![POLICY]));
}

#[tokio::test]
async fn one_users_stuck_lookups_leave_the_resolver_to_others() {
    let asked = Arc::new(AtomicUsize::new(0));
    let resolver: Resolver = {
        // As the system's: a few places for everyone, and a lookup that hangs keeps its own.
        let (asked, places) = (Arc::clone(&asked), Arc::new(Semaphore::new(3)));
        Arc::new(move |name| {
            let (asked, places) = (Arc::clone(&asked), Arc::clone(&places));
            Box::pin(async move {
                let _place = places.acquire_owned().await.unwrap();
                asked.fetch_add(1, Ordering::Relaxed);
                if name.starts_with("stuck") {
                    std::future::pending::<()>().await;
                }
                Ok(vec!["8.8.8.8".parse().unwrap()])
            })
        })
    };
    let limits = GatewayLimits {
        lookup_timeout: Duration::from_millis(50),
        running_lookups_per_user: 2,
        ..GatewayLimits::default()
    };
    let gateway = Arc::new(gateway(&["public:443"], limits).with_resolver(resolver));
    let mut greedy = Relay::open(&gateway, "greedy").await;
    for id in 1..=10 {
        greedy.send(6, id, b"stuck.example").await;
    }
    for _ in 1..=10 {
        assert_eq!(greedy.next().await.2, [2], "a lookup that failed");
    }
    // Nobody waits for them any more, and still they count: in a new session too.
    drop(greedy);
    let mut greedy = Relay::open(&gateway, "greedy").await;
    greedy.send(6, 1, b"fine.example").await;
    assert_eq!(greedy.next().await.2, [2]);
    assert_eq!(asked.load(Ordering::Relaxed), 2);
    let mut other = Relay::open(&gateway, "other").await;
    other.send(6, 1, b"fine.example").await;
    assert_eq!(other.next().await.2, [0, 4, 8, 8, 8, 8]);
}

#[tokio::test]
async fn numbers_are_no_names_and_port_0_is_no_port() {
    let resolver: Resolver = Arc::new(|name| panic!("{name} was looked up"));
    let gateway = gateway(&["public:*", "127.0.0.1:*"], GatewayLimits::default());
    let mut relay = Relay::open(&Arc::new(gateway.with_resolver(resolver)), "user").await;
    for (id, name) in (1..).zip(["2130706433", "0x7f.1", "127.1", "127.0.0.1", "gateway"]) {
        relay.send(6, id, name.as_bytes()).await;
        assert_eq!(relay.next().await, (19, id, vec![1]), "{name}");
    }
    relay.connect(9, "127.0.0.1:0".parse().unwrap()).await;
    assert_eq!(relay.next().await, (FAILED, 9, vec![POLICY]));
}

#[tokio::test]
async fn limits_everyones_connections_and_each_users_lookups_and_datagrams() {
    let server = echo().await;
    let peer = TokioUdpSocket::bind("127.0.0.1:0").await.unwrap();
    let to = peer.local_addr().unwrap();
    let limits = GatewayLimits {
        connections: 1,
        lookups_per_second: 1,
        datagrams_per_second: 1,
        ..GatewayLimits::default()
    };
    let gateway = Arc::new(
        gateway(&["127.0.0.1:*", "a.example:80"], limits).with_resolver(always("8.8.8.8")),
    );
    let mut first = Relay::open(&gateway, "first").await;
    let mut second = Relay::open(&gateway, "second").await;
    first.connect(1, server).await;
    assert_eq!(first.next().await.0, OPENED);
    second.connect(1, server).await;
    assert_eq!(second.next().await, (FAILED, 1, vec![LIMIT]));
    drop(first);
    while gateway.connections.available_permits() == 0 {
        tokio::task::yield_now().await;
    }

    // A name that is refused counts as one that is looked up.
    for id in 1..=RATE_BURST {
        let (name, answer): (&[u8], u8) = if id % 2 == 0 {
            (b"a.example", 0)
        } else {
            (b"closed.example", 1)
        };
        second.send(6, id, name).await;
        assert_eq!(second.next().await.2[0], answer);
    }
    for name in [&b"a.example"[..], b"closed.example"] {
        second.send(6, 99, name).await;
        assert_eq!(second.next().await, (19, 99, vec![2]));
    }

    for _ in 0..RATE_BURST + 5 {
        second.send(7, 5000, &endpoint(to)).await;
    }
    let mut heard = 0;
    while timeout(Duration::from_millis(100), peer.recv(&mut [0; 1]))
        .await
        .is_ok()
    {
        heard += 1;
    }
    assert_eq!(heard, RATE_BURST);
}

#[tokio::test]
async fn reports_what_was_not_there_and_what_it_does_not_list() {
    let (log, _guard) = Log::keep();
    let limits = GatewayLimits {
        connections_per_user: 100,
        ..GatewayLimits::default()
    };
    let gateway = Arc::new(gateway(&["127.0.0.1:*"], limits));
    let mut relay = Relay::open(&gateway, "user").await;
    let vacant = TcpListener::bind("127.0.0.1:0")
        .await
        .unwrap()
        .local_addr()
        .unwrap();
    relay.connect(1, vacant).await;
    assert_eq!(relay.next().await, (FAILED, 1, vec![0]));
    assert!(log.lines("network_gateway.connect_failed")[0].contains(&vacant.to_string()));

    let peer = TokioUdpSocket::bind("127.0.0.1:0").await.unwrap();
    let to = peer.local_addr().unwrap();
    for port in 1..=70 {
        // 70 flows to as many destinations; that most of them do not listen does not matter.
        let to = SocketAddr::new(to.ip(), if port == 1 { to.port() } else { port });
        let mut body = endpoint(to);
        body.extend_from_slice(b"hi");
        relay.send(7, 5000, &body).await;
    }
    let report = relay.session.report();
    assert_eq!(report.read().failures, 1);
    assert_eq!(report.read().connections, 70);
    assert_eq!(report.read().destinations.len(), 64);
    assert_eq!(report.read().unlisted, 6);
    // Cut by the end of the session, each flow still has its line.
    drop(relay);
    while gateway.connections.available_permits() < limits.connections {
        tokio::task::yield_now().await;
    }
    let lines = log.lines("network_gateway.connection");
    assert_eq!(lines.len(), 70);
    let line = lines
        .iter()
        .find(|line| line.contains(&format!("destination={to} ")))
        .unwrap();
    assert!(
        line.contains("protocol=\"udp\"") && line.contains("sent=2"),
        "{line}"
    );
}

#[tokio::test]
async fn opening_sessions_has_a_rate() {
    let limits = GatewayLimits {
        sessions_per_minute: 3,
        ..GatewayLimits::default()
    };
    let gateway = gateway(&["public:443"], limits);
    assert!((0..3).all(|_| gateway.admit("user").is_some()));
    assert!(gateway.admit("user").is_none());
    assert!(gateway.admit("other").is_some());
}

#[test]
fn says_at_startup_what_is_in_force() {
    let (log, _guard) = Log::keep();
    let policy = Policy::parse(["public:443/tcp"], ["evil.example:*"]).unwrap();
    let limits = GatewayLimits {
        connections_per_user: 7,
        ..GatewayLimits::default()
    };
    NetworkGateway::new(GatewayConfig { policy, limits }, None).log_rules();
    let line = &log.lines("network_gateway.enabled")[0];
    for part in [
        "public:443/tcp",
        "evil.example:*",
        "connections_per_user=7",
        "bytes_per_hour=1073741824",
    ] {
        assert!(line.contains(part), "{part} in {line}");
    }
    assert_eq!(log.lines("network_gateway.rule_warning").len(), 1);
}

#[tokio::test]
async fn limits_connections_bytes_idle_time_and_sessions() {
    let server = echo().await;
    let limits = GatewayLimits {
        connections_per_user: 1,
        sessions_per_user: 2,
        bytes_per_hour: 20,
        idle_timeout: Duration::from_millis(100),
        ..GatewayLimits::default()
    };
    let gateway = Arc::new(gateway(&[&server.to_string()], limits));
    let mut relay = Relay::open(&gateway, "user").await;
    let mut second = Relay::open(&gateway, "user").await;
    assert!(
        gateway.admit("user").is_none(),
        "a third session of one user"
    );
    assert!(gateway.admit("other").is_some());

    relay.connect(1, server).await;
    assert_eq!(relay.next().await.0, OPENED);
    second.connect(1, server).await;
    assert_eq!(
        second.next().await,
        (FAILED, 1, vec![LIMIT]),
        "one user's sessions share their count"
    );
    assert_eq!(
        relay.next().await,
        (4, 1, vec![]),
        "an idle connection is reset"
    );
    relay.idle().await;

    second.connect(2, server).await;
    assert_eq!(second.next().await.0, OPENED);
    second.send(2, 2, &[0; 21]).await;
    assert_eq!(
        second.next().await,
        (4, 2, vec![]),
        "past the bytes of the hour"
    );
    drop(relay);
    drop(second);
    let mut again = Relay::open(&gateway, "user").await;
    again.connect(1, server).await;
    assert_eq!(
        again.next().await,
        (FAILED, 1, vec![LIMIT]),
        "coming back does not renew the hour"
    );
}

#[tokio::test]
async fn ending_the_session_closes_its_connections() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let server = listener.local_addr().unwrap();
    let gateway = Arc::new(gateway(&[&server.to_string()], GatewayLimits::default()));
    let mut relay = Relay::open(&gateway, "user").await;
    relay.connect(1, server).await;
    let (mut socket, _) = listener.accept().await.unwrap();
    assert_eq!(relay.next().await.0, OPENED);
    drop(relay);
    let ended = timeout(SOON, socket.read(&mut [0; 1])).await.unwrap();
    assert!(matches!(ended, Ok(0) | Err(_)));
    assert_eq!(
        gateway.connections.available_permits(),
        GatewayLimits::default().connections
    );
}

#[tokio::test]
async fn datagrams_go_to_an_allowed_peer_and_only_it_answers() {
    let server = TokioUdpSocket::bind("127.0.0.1:0").await.unwrap();
    let stranger = TokioUdpSocket::bind("127.0.0.1:0").await.unwrap();
    let to = server.local_addr().unwrap();
    let gateway = Arc::new(gateway(&[&to.to_string()], GatewayLimits::default()));
    let mut relay = Relay::open(&gateway, "user").await;
    let datagram = |to: SocketAddr, data: &[u8]| {
        let mut body = endpoint(to);
        body.extend_from_slice(data);
        body
    };
    let closed = stranger.local_addr().unwrap();
    relay.send(7, 5000, &datagram(closed, b"no")).await;
    relay.send(7, 5000, &datagram(to, b"hi")).await;
    let mut buffer = [0; 16];
    let (length, from) = timeout(SOON, server.recv_from(&mut buffer))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(&buffer[..length], b"hi");
    stranger.send_to(b"stranger", from).await.unwrap();
    server.send_to(b"answer", from).await.unwrap();
    assert_eq!(relay.next().await, (7, 5000, datagram(to, b"answer")));
    assert_eq!(relay.session.report().read().refusals, 1);
    assert!(
        stranger.try_recv_from(&mut buffer).is_err(),
        "nothing went to the closed peer"
    );
}

#[test]
fn a_bucket_gives_its_burst_and_then_its_rate() {
    let start = Instant::now();
    let mut bucket = Bucket::new(2, start);
    assert!((0..20).all(|_| bucket.take(start)));
    assert!(!bucket.take(start));
    let later = start + Duration::from_secs(1);
    assert!(bucket.take(later) && bucket.take(later) && !bucket.take(later));
}
