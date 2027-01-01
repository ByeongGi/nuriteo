use std::net::SocketAddr;

use bytes::Bytes;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, UdpSocket as TokioUdpSocket};
use tokio::sync::mpsc;
use tokio::time::timeout;

use super::wire::{CHUNK, WINDOW};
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
    let report = relay.session.report();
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
    let report = relay.session.report();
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

#[tokio::test]
async fn the_applications_own_address_is_closed_even_when_public() {
    let policy = Policy::parse(["public:443"], []).unwrap();
    let config = GatewayConfig {
        policy,
        limits: GatewayLimits::default(),
    };
    let gateway =
        NetworkGateway::new(config, Some("app.example".into())).with_resolver(Arc::new(|name| {
            assert_eq!(name, "app.example");
            Box::pin(async { Ok(vec!["8.8.8.8".parse().unwrap()]) })
        }));
    let mut relay = Relay::open(&Arc::new(gateway), "user").await;
    relay.connect(1, "8.8.8.8:443".parse().unwrap()).await;
    assert_eq!(relay.next().await, (FAILED, 1, vec![POLICY]));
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
    assert_eq!(relay.session.report().refusals, 1);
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

#[test]
fn knows_the_addresses_of_this_machine() {
    assert!(is_local_ip("127.0.0.1".parse().unwrap()));
    assert!(!is_local_ip("192.0.2.1".parse().unwrap()));
}
