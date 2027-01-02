//! Packets between network namespaces: pairs of interfaces, bridges, and the way through a
//! namespace that sends on what is for others.

#![cfg(feature = "kernel")]

mod common;
#[path = "inet/fuzz.rs"]
mod fuzz;
#[path = "inet/held.rs"]
mod held;
#[path = "inet/limits.rs"]
mod limits;
#[path = "inet/links.rs"]
mod links;
#[path = "inet/nft.rs"]
mod nft;
#[path = "inet/tables.rs"]
mod tables;

use common::{Session, call, errno, len};
use system_core::abi::{Errno, FrameBuilder, nr, open, socket as so};
use system_core::{Kernel, Pid, ProcessImage, TaskId};

const CLONE_NEWNET: i64 = 0x4000_0000;
const RTM_NEWLINK: u16 = 16;
const RTM_NEWADDR: u16 = 20;
const RTM_NEWROUTE: u16 = 24;
const IFF_UP: u32 = 1;

fn attribute(out: &mut Vec<u8>, kind: u16, value: &[u8]) {
    let length = u16::try_from(4 + value.len()).expect("short");
    out.extend_from_slice(&length.to_le_bytes());
    out.extend_from_slice(&kind.to_le_bytes());
    out.extend_from_slice(value);
    out.resize(out.len().next_multiple_of(4), 0);
}

fn sockaddr(ip: &str, port: u16) -> Vec<u8> {
    match ip.parse().expect("an address") {
        std::net::IpAddr::V4(ip) => {
            let mut out = vec![2, 0];
            out.extend_from_slice(&port.to_be_bytes());
            out.extend_from_slice(&ip.octets());
            out.resize(16, 0);
            out
        }
        std::net::IpAddr::V6(ip) => {
            let mut out = vec![10, 0];
            out.extend_from_slice(&port.to_be_bytes());
            out.extend_from_slice(&[0; 4]);
            out.extend_from_slice(&ip.octets());
            out.resize(28, 0);
            out
        }
    }
}

fn family(ip: &str) -> u32 {
    if ip.contains(':') {
        so::AF_INET6
    } else {
        so::AF_INET
    }
}

fn octets(ip: &str) -> Vec<u8> {
    match ip.parse().expect("an address") {
        std::net::IpAddr::V4(ip) => ip.octets().to_vec(),
        std::net::IpAddr::V6(ip) => ip.octets().to_vec(),
    }
}

/// Processes of root, each in a network namespace of its own.
struct Net {
    session: Session,
}

impl Net {
    fn new() -> Self {
        Self {
            session: Session::new(),
        }
    }

    fn kernel(&mut self) -> &mut Kernel {
        &mut self.session.kernel
    }

    /// A process in a new network namespace with its loopback up.
    fn place(&mut self) -> TaskId {
        let task = (self.kernel())
            .create_process_as(Pid::INIT, ProcessImage::default(), true)
            .expect("init exists");
        assert_eq!(self.raw(task, nr::UNSHARE, &[CLONE_NEWNET]), 0);
        self.up(task, 1);
        task
    }

    fn raw(&mut self, task: TaskId, number: u32, args: &[i64]) -> i64 {
        let mut frame = FrameBuilder::new(number, 1);
        for (index, value) in args.iter().enumerate() {
            frame.arg(index, *value);
        }
        call(self.kernel(), task, &frame).0
    }

    /// Asks a change of the interfaces of `task`'s namespace, and gives the answer.
    fn change(&mut self, task: TaskId, kind: u16, body: &[u8]) -> i64 {
        let fd = self.socket(task, so::AF_NETLINK, so::SOCK_RAW, 0);
        assert!(fd >= 0, "{fd}");
        let mut message = Vec::new();
        let length = u32::try_from(16 + body.len()).expect("short");
        message.extend_from_slice(&length.to_le_bytes());
        message.extend_from_slice(&kind.to_le_bytes());
        // A request to be acknowledged, and but for a link with a number one to make something.
        let there = kind == RTM_NEWLINK && body[4..8] != [0; 4];
        let flags: u16 = if there { 0x5 } else { 0x605 };
        message.extend_from_slice(&flags.to_le_bytes());
        message.extend_from_slice(&[1, 0, 0, 0, 0, 0, 0, 0]);
        message.extend_from_slice(body);
        assert_eq!(self.send(task, fd, &message, None), len(message.len()));
        let (count, answer) = self.receive(task, fd, 4096);
        assert!(count >= 20, "{count}");
        self.raw(task, nr::CLOSE, &[fd]);
        i32::from_le_bytes(answer[16..20].try_into().expect("four")).into()
    }

    fn link(&mut self, task: TaskId, index: u32, up: bool, more: &[(u16, &[u8])]) -> i64 {
        let flags = if up { IFF_UP } else { 0 };
        let mut body = vec![0; 4];
        for word in [index, flags, flags] {
            body.extend_from_slice(&word.to_le_bytes());
        }
        for (kind, value) in more {
            attribute(&mut body, *kind, value);
        }
        self.change(task, RTM_NEWLINK, &body)
    }

    fn up(&mut self, task: TaskId, index: u32) {
        assert_eq!(self.link(task, index, true, &[]), 0);
    }

    /// Makes a pair of interfaces, one in each namespace, and gives the index of each.
    fn pair(&mut self, one: TaskId, other: TaskId, name: &str) -> (u32, u32) {
        let pid = self.kernel().pid_of(other).expect("it runs").as_u32();
        let mut peer = vec![0; 16];
        attribute(&mut peer, 3, b"eth0\0");
        attribute(&mut peer, 19, &pid.to_le_bytes());
        let mut data = Vec::new();
        attribute(&mut data, 1, &peer);
        let mut info = Vec::new();
        attribute(&mut info, 1, b"veth\0");
        attribute(&mut info, 2, &data);
        let named = format!("{name}\0");
        let made = self.link(one, 0, false, &[(3, named.as_bytes()), (18, &info)]);
        assert_eq!(made, 0);
        let pair = (self.index(one, name), self.index(other, "eth0"));
        self.up(one, pair.0);
        self.up(other, pair.1);
        pair
    }

    fn bridge(&mut self, task: TaskId, name: &str) -> u32 {
        let mut info = Vec::new();
        attribute(&mut info, 1, b"bridge\0");
        let named = format!("{name}\0");
        let made = self.link(task, 0, true, &[(3, named.as_bytes()), (18, &info)]);
        assert_eq!(made, 0);
        self.index(task, name)
    }

    /// `SIOCGIFINDEX`.
    fn index(&mut self, task: TaskId, name: &str) -> u32 {
        let path = format!("/sys/class/net/{name}/ifindex");
        self.read(task, &path).trim().parse().expect("a number")
    }

    fn read(&mut self, task: TaskId, path: &str) -> String {
        let fd = call(
            self.kernel(),
            task,
            &common::openat(path, open::O_RDONLY, 0),
        )
        .0;
        assert!(fd >= 0, "{path}: {fd}");
        let mut frame = FrameBuilder::new(nr::READ, 1);
        frame.arg(0, fd).output(1, 4096).arg(2, 4096);
        let (count, out) = call(self.kernel(), task, &frame);
        self.raw(task, nr::CLOSE, &[fd]);
        String::from_utf8(out[..usize::try_from(count).expect("read")].to_vec()).expect("text")
    }

    fn write(&mut self, task: TaskId, path: &str, data: &str) -> i64 {
        let fd = call(
            self.kernel(),
            task,
            &common::openat(path, open::O_WRONLY, 0),
        )
        .0;
        if fd < 0 {
            return fd;
        }
        let mut frame = FrameBuilder::new(nr::WRITE, 1);
        frame
            .arg(0, fd)
            .input(1, data.as_bytes())
            .arg(2, len(data.len()));
        let ret = call(self.kernel(), task, &frame).0;
        self.raw(task, nr::CLOSE, &[fd]);
        ret
    }

    fn address(&mut self, task: TaskId, index: u32, ip: &str, prefix: u8) {
        let kind = u8::try_from(family(ip)).expect("small");
        let mut body = vec![kind, prefix, 0, 0];
        body.extend_from_slice(&index.to_le_bytes());
        attribute(&mut body, 2, &octets(ip));
        assert_eq!(self.change(task, RTM_NEWADDR, &body), 0);
    }

    fn default_route(&mut self, task: TaskId, by: &str) {
        let kind = u8::try_from(family(by)).expect("small");
        let mut body = vec![kind, 0, 0, 0, 254, 3, 0, 1, 0, 0, 0, 0];
        attribute(&mut body, 5, &octets(by));
        assert_eq!(self.change(task, RTM_NEWROUTE, &body), 0);
    }

    fn socket(&mut self, task: TaskId, domain: u32, kind: u32, protocol: i64) -> i64 {
        // Calls do not wait here.
        let kind = kind | so::SOCK_NONBLOCK;
        self.raw(task, nr::SOCKET, &[domain.into(), kind.into(), protocol])
    }

    fn named(&mut self, task: TaskId, number: u32, fd: i64, ip: &str, port: u16) -> i64 {
        let name = sockaddr(ip, port);
        let mut frame = FrameBuilder::new(number, 1);
        frame.arg(0, fd).input(1, &name).arg(2, len(name.len()));
        call(self.kernel(), task, &frame).0
    }

    fn send(&mut self, task: TaskId, fd: i64, data: &[u8], to: Option<(&str, u16)>) -> i64 {
        let mut frame = FrameBuilder::new(nr::SENDTO, 1);
        frame.arg(0, fd).input(1, data).arg(2, len(data.len()));
        if let Some((ip, port)) = to {
            let name = sockaddr(ip, port);
            frame.input(4, &name).arg(5, len(name.len()));
        }
        call(self.kernel(), task, &frame).0
    }

    fn receive(&mut self, task: TaskId, fd: i64, most: usize) -> (i64, Vec<u8>) {
        let mut frame = FrameBuilder::new(nr::RECVFROM, 1);
        frame.arg(0, fd).output(1, most);
        frame.arg(2, len(most));
        let (count, mut out) = call(self.kernel(), task, &frame);
        out.truncate(usize::try_from(count).unwrap_or(0));
        (count, out)
    }

    /// Sends an echo to `ip` and gives what comes back, or the error.
    fn ping(&mut self, task: TaskId, ip: &str) -> Result<Vec<u8>, i64> {
        let v6 = ip.contains(':');
        let fd = self.socket(task, family(ip), so::SOCK_RAW, if v6 { 58 } else { 1 });
        assert!(fd >= 0, "{fd}");
        // Only answers, as `ping` asks: the bit of type 0, or 129, alone is not set.
        let mut filter = vec![0xff; if v6 { 32 } else { 4 }];
        filter[if v6 { 16 } else { 0 }] = if v6 { !2 } else { !1 };
        let mut frame = FrameBuilder::new(nr::SETSOCKOPT, 1);
        frame.arg(0, fd).arg(1, if v6 { 58 } else { 255 }).arg(2, 1);
        frame.input(3, &filter).arg(4, len(filter.len()));
        assert_eq!(call(self.kernel(), task, &frame).0, 0);
        let mut echo = vec![if v6 { 128 } else { 8 }, 0, 0, 0, 0x12, 0x34, 0, 1];
        echo.extend_from_slice(b"are you there");
        if !v6 {
            let sum = checksum(&echo);
            echo[2..4].copy_from_slice(&sum.to_be_bytes());
        }
        let sent = self.send(task, fd, &echo, Some((ip, 0)));
        if sent < 0 {
            return Err(sent);
        }
        let (mut count, mut got) = self.receive(task, fd, 2048);
        if count == errno(Errno::EAGAIN) {
            self.wait(4);
            (count, got) = self.receive(task, fd, 2048);
        }
        self.raw(task, nr::CLOSE, &[fd]);
        if count < 0 { Err(count) } else { Ok(got) }
    }

    fn reaches(&mut self, task: TaskId, ip: &str) {
        let got = self.ping(task, ip).expect(ip);
        let body = if ip.contains(':') {
            &got[..]
        } else {
            &got[20..]
        };
        assert_eq!(body[0], if ip.contains(':') { 129 } else { 0 }, "{ip}");
        assert_eq!(body[4..8], [0x12, 0x34, 0, 1]);
        assert_eq!(&body[8..], b"are you there");
    }

    /// Lets time pass, and what is due happen.
    fn wait(&mut self, seconds: i64) {
        for _ in 0..seconds * 10 {
            self.session.advance(100_000_000);
            self.kernel().tick();
        }
    }

    fn listen(&mut self, task: TaskId, ip: &str, port: u16) -> i64 {
        let fd = self.socket(task, family(ip), so::SOCK_STREAM, 0);
        assert_eq!(self.named(task, nr::BIND, fd, ip, port), 0);
        assert_eq!(self.raw(task, nr::LISTEN, &[fd, 8]), 0);
        fd
    }

    fn accept(&mut self, task: TaskId, fd: i64) -> i64 {
        let made = self.raw(task, nr::ACCEPT4, &[fd, 0, 0, so::SOCK_NONBLOCK.into()]);
        assert!(made >= 0, "{made}");
        made
    }

    /// Sends `data` over a connection and reads it at the other end.
    fn carries(&mut self, (one, out): (TaskId, i64), (other, into): (TaskId, i64), data: &[u8]) {
        let (mut sent, mut got) = (0, Vec::new());
        while got.len() < data.len() {
            let before = (sent, got.len());
            let ret = if sent < data.len() {
                self.send(one, out, &data[sent..data.len().min(sent + 60_000)], None)
            } else {
                0
            };
            if ret != errno(Errno::EAGAIN) {
                sent += usize::try_from(ret).expect("sent");
            }
            let (count, some) = self.receive(other, into, 50_000);
            if count != errno(Errno::EAGAIN) {
                assert!(count > 0, "{count} after {}", got.len());
                got.extend(some);
            }
            if before == (sent, got.len()) {
                self.wait(1);
            }
        }
        assert!(got == data, "other bytes came");
    }
}

fn checksum(data: &[u8]) -> u16 {
    let mut sum: u32 = (data.chunks(2))
        .map(|pair| u32::from(pair[0]) << 8 | u32::from(*pair.get(1).unwrap_or(&0)))
        .sum();
    while sum > 0xffff {
        sum = (sum & 0xffff) + (sum >> 16);
    }
    !u16::try_from(sum).expect("folded")
}

/// Two namespaces with the ends of one pair.
fn joined() -> (Net, TaskId, TaskId) {
    let mut net = Net::new();
    let (one, two) = (net.place(), net.place());
    let (near, far) = net.pair(one, two, "near");
    for (task, index, last) in [(one, near, 1), (two, far, 2)] {
        net.address(task, index, &format!("10.1.0.{last}"), 24);
        net.address(task, index, &format!("fd01::{last}"), 64);
    }
    (net, one, two)
}

#[test]
fn a_pair_carries_echoes_of_both_protocols() {
    let (mut net, one, two) = joined();
    for ip in ["10.1.0.2", "fd01::2", "10.1.0.1", "127.0.0.1", "::1"] {
        net.reaches(one, ip);
    }
    net.reaches(two, "fd01::1");
    // Nobody has this one: who sent is told after it was asked for three times.
    assert_eq!(net.ping(one, "8.8.8.8"), Err(errno(Errno::ENETUNREACH)));
    let fd = net.socket(one, so::AF_INET, so::SOCK_STREAM, 0);
    net.named(one, nr::CONNECT, fd, "10.1.0.9", 7);
    net.wait(4);
    assert_eq!(net.receive(one, fd, 9).0, errno(Errno::EHOSTUNREACH));
}

#[test]
fn a_pair_carries_datagrams_and_says_when_nobody_takes_them() {
    let (mut net, one, two) = joined();
    for (own, ip) in [("0.0.0.0", "10.1.0.2"), ("::", "fd01::2")] {
        let server = net.socket(two, family(ip), so::SOCK_DGRAM, 0);
        assert_eq!(net.named(two, nr::BIND, server, own, 53), 0);
        let client = net.socket(one, family(ip), so::SOCK_DGRAM, 0);
        assert_eq!(net.named(one, nr::CONNECT, client, ip, 53), 0);
        // One that goes in several parts too.
        for data in [&b"question"[..], &[7; 9000]] {
            assert_eq!(net.send(one, client, data, None), len(data.len()));
            assert_eq!(net.receive(two, server, 10_000).1, data);
        }
        let other = net.socket(one, family(ip), so::SOCK_DGRAM, 0);
        assert_eq!(net.named(one, nr::CONNECT, other, ip, 54), 0);
        assert_eq!(net.send(one, other, b"question", None), 8);
        assert_eq!(
            net.receive(one, other, 10).0,
            errno(Errno::ECONNREFUSED),
            "{ip}"
        );
        net.raw(two, nr::CLOSE, &[server]);
    }
}

#[test]
fn a_connection_between_namespaces_carries_all_bytes_and_ends() {
    let (mut net, one, two) = joined();
    let data: Vec<u8> = (0..1_000_000_u32).map(|at| (at % 251) as u8).collect();
    for (own, ip) in [("0.0.0.0", "10.1.0.2"), ("::", "fd01::2")] {
        let listener = net.listen(two, own, 80);
        let client = net.socket(one, family(ip), so::SOCK_STREAM, 0);
        assert_eq!(
            net.named(one, nr::CONNECT, client, ip, 80),
            errno(Errno::EINPROGRESS)
        );
        let server = net.accept(two, listener);
        net.carries((one, client), (two, server), &data);
        net.carries((two, server), (one, client), &data);
        assert_eq!(net.raw(one, nr::SHUTDOWN, &[client, 1]), 0);
        assert_eq!(net.receive(two, server, 10).0, 0);
        assert_eq!(net.send(two, server, b"still", None), 5);
        assert_eq!(net.receive(one, client, 10).1, b"still");
        net.raw(two, nr::CLOSE, &[server]);
        assert_eq!(net.receive(one, client, 10).0, 0);
        net.raw(one, nr::CLOSE, &[client]);
        net.raw(two, nr::CLOSE, &[listener]);
    }
    // Nobody listens there.
    let client = net.socket(one, so::AF_INET, so::SOCK_STREAM, 0);
    net.named(one, nr::CONNECT, client, "10.1.0.2", 81);
    assert_eq!(net.receive(one, client, 10).0, errno(Errno::ECONNREFUSED));
}

/// A namespace with a bridge, and two with an end at it.
fn bridged() -> (Net, TaskId, [TaskId; 2]) {
    let mut net = Net::new();
    let host = net.place();
    let bridge = net.bridge(host, "br0");
    net.address(host, bridge, "10.2.0.1", 24);
    net.address(host, bridge, "fd02::1", 64);
    let places = [2, 3].map(|last| {
        let place = net.place();
        let (port, end) = net.pair(host, place, &format!("veth{last}"));
        assert_eq!(
            net.link(host, port, true, &[(10, &bridge.to_le_bytes())]),
            0
        );
        net.address(place, end, &format!("10.2.0.{last}"), 24);
        net.address(place, end, &format!("fd02::{last}"), 64);
        net.default_route(place, "10.2.0.1");
        net.default_route(place, "fd02::1");
        place
    });
    (net, host, places)
}

#[test]
fn a_bridge_joins_what_is_at_its_ports() {
    let (mut net, host, [one, two]) = bridged();
    for ip in ["10.2.0.1", "10.2.0.3", "fd02::1", "fd02::3"] {
        net.reaches(one, ip);
    }
    for ip in ["10.2.0.2", "fd02::3"] {
        net.reaches(host, ip);
    }
    let listener = net.listen(two, "0.0.0.0", 80);
    for from in [one, host] {
        let client = net.socket(from, so::AF_INET, so::SOCK_STREAM, 0);
        net.named(from, nr::CONNECT, client, "10.2.0.3", 80);
        let server = net.accept(two, listener);
        net.carries((from, client), (two, server), b"hello");
    }
}

#[test]
fn a_namespace_sends_on_what_is_for_others_when_it_is_to() {
    let (mut net, host, [one, _]) = bridged();
    let far = net.place();
    let (near, end) = net.pair(host, far, "far");
    for (ip, prefix, v6) in [("10.3.0", ".", false), ("fd03:", ":", true)] {
        let size = if v6 { 64 } else { 24 };
        net.address(host, near, &format!("{ip}{prefix}1"), size);
        net.address(far, end, &format!("{ip}{prefix}2"), size);
        net.default_route(far, &format!("{ip}{prefix}1"));
    }
    assert_eq!(net.read(host, "/proc/sys/net/ipv4/ip_forward"), "0\n");
    assert_eq!(net.ping(one, "10.3.0.2"), Err(errno(Errno::EAGAIN)));
    assert_eq!(net.write(host, "/proc/sys/net/ipv4/ip_forward", "1\n"), 2);
    let all = "/proc/sys/net/ipv6/conf/all/forwarding";
    assert_eq!(net.write(host, all, "1"), 1);
    assert_eq!(
        net.read(host, "/proc/sys/net/ipv4/conf/br0/forwarding"),
        "1\n"
    );
    net.reaches(one, "10.3.0.2");
    net.reaches(one, "fd03::2");
    net.reaches(far, "10.2.0.3");
    // Another namespace has settings of its own.
    assert_eq!(net.read(far, "/proc/sys/net/ipv4/ip_forward"), "0\n");

    let listener = net.listen(far, "::", 80);
    for ip in ["10.3.0.2", "fd03::2"] {
        let client = net.socket(one, family(ip), so::SOCK_STREAM, 0);
        net.named(one, nr::CONNECT, client, ip, 80);
        let server = net.accept(far, listener);
        net.carries((one, client), (far, server), &[5; 100_000]);
    }
    // No way leads there, which the one in between says.
    let client = net.socket(one, so::AF_INET, so::SOCK_STREAM, 0);
    net.named(one, nr::CONNECT, client, "10.4.0.1", 80);
    assert_eq!(net.receive(one, client, 9).0, errno(Errno::ENETUNREACH));
}

#[test]
fn what_leaves_a_namespace_that_has_no_way_out_stays_in() {
    let (mut net, _, [one, _]) = bridged();
    let client = net.socket(one, so::AF_INET, so::SOCK_STREAM, 0);
    net.named(one, nr::CONNECT, client, "93.184.216.34", 80);
    net.wait(2);
    assert_eq!(net.receive(one, client, 9).0, errno(Errno::EAGAIN));
}

#[test]
fn who_listens_for_the_events_of_devices_hears_of_interfaces() {
    let (mut net, one, other) = joined();
    let listen = |net: &mut Net, task| {
        let fd = net.socket(task, 16, 3, 15);
        let mut address = vec![16, 0, 0, 0, 0, 0, 0, 0];
        address.extend_from_slice(&1_u32.to_le_bytes());
        let mut frame = FrameBuilder::new(nr::BIND, 1);
        frame.arg(0, fd).input(1, &address).arg(2, 12);
        assert_eq!(call(net.kernel(), task, &frame).0, 0);
        fd
    };
    let (hears, elsewhere) = (listen(&mut net, one), listen(&mut net, other));
    let second = listen(&mut net, one);
    let index = net.bridge(one, "br7");
    let (ret, told) = net.receive(one, hears, 512);
    let told = String::from_utf8(told[..usize::try_from(ret).expect("an event")].to_vec());
    let told = told.expect("text");
    let wanted = format!(
        "add@/devices/virtual/net/br7\0ACTION=add\0DEVPATH=/devices/virtual/net/br7\0\
         SUBSYSTEM=net\0INTERFACE=br7\0IFINDEX={index}\0SEQNUM=1\0"
    );
    assert_eq!(told, wanted);
    assert_eq!(
        net.receive(other, elsewhere, 512).0,
        errno(Errno::EAGAIN),
        "another namespace's interfaces are not its business"
    );

    // What one program tells the group the others in it hear.
    let _ = net.receive(one, second, 512);
    let mut group = vec![16, 0, 0, 0, 0, 0, 0, 0];
    group.extend_from_slice(&1_u32.to_le_bytes());
    let mut frame = FrameBuilder::new(nr::SENDTO, 1);
    frame.arg(0, second).input(1, b"dealt with").arg(2, 10);
    frame.arg(3, 0).input(4, &group).arg(5, 12);
    assert_eq!(call(net.kernel(), one, &frame).0, 10);
    let (ret, heard) = net.receive(one, hears, 64);
    assert_eq!((ret, &heard[..10]), (10, &b"dealt with"[..]));
    assert_eq!(net.receive(one, second, 64).0, errno(Errno::EAGAIN));
}

/// A datagram of UDP with its header, without a checksum.
fn datagram(to: u16, body: &[u8]) -> Vec<u8> {
    let length = u16::try_from(8 + body.len()).expect("short");
    let mut out = Vec::new();
    for field in [4000, to, length, 0] {
        out.extend_from_slice(&field.to_be_bytes());
    }
    out.extend_from_slice(body);
    out
}

#[test]
fn a_raw_socket_hears_what_udp_sockets_say_to_each_other() {
    let mut net = Net::new();
    let task = net.place();
    let taker = net.socket(task, so::AF_INET, so::SOCK_DGRAM, 0);
    assert_eq!(net.named(task, nr::BIND, taker, "127.0.0.1", 9000), 0);
    let giver = net.socket(task, so::AF_INET, so::SOCK_DGRAM, 0);
    let raw = net.socket(task, so::AF_INET, so::SOCK_RAW, 17);
    let to = Some(("127.0.0.1", 9000));
    assert_eq!(net.send(task, giver, b"hello", to), 5);
    assert_eq!(net.receive(task, taker, 64), (5, b"hello".to_vec()));
    let (count, got) = net.receive(task, raw, 64);
    assert_eq!(count, 20 + 8 + 5);
    assert_eq!(&got[28..], b"hello");
}

#[test]
fn a_header_a_program_wrote_arrives_where_the_packet_was_sent() {
    let mut net = Net::new();
    let task = net.place();
    let taker = net.socket(task, so::AF_INET, so::SOCK_RAW, 17);
    let giver = net.socket(task, so::AF_INET, so::SOCK_RAW, 255);
    let body = datagram(9000, b"toto");
    let mut packet = vec![0x45, 0, 0, 0, 0, 0, 0, 0, 64, 17, 0, 0];
    // From an address the kernel fills in, to one nobody has.
    packet.extend_from_slice(&[0, 0, 0, 0, 192, 0, 2, 1]);
    packet.extend_from_slice(&body);
    let whole = len(packet.len());
    assert_eq!(
        net.send(task, giver, &packet, Some(("127.0.0.1", 0))),
        whole
    );
    let (count, got) = net.receive(task, taker, 64);
    assert_eq!(count, whole);
    assert_eq!(got[12..20], [127, 0, 0, 1, 192, 0, 2, 1]);
    assert_eq!(&got[28..], b"toto");
}

#[test]
fn a_raw_socket_sends_what_it_is_given() {
    let mut net = Net::new();
    let task = net.place();
    let raw = net.socket(task, so::AF_INET, so::SOCK_RAW, 17);
    // No datagram of UDP, and where its checksum would be there are letters.
    let body = b"malformed UDP";
    let sent = net.send(task, raw, body, Some(("127.0.0.1", 0)));
    assert_eq!(sent, len(body.len()));
    let (count, data) = net.receive(task, raw, 64);
    assert_eq!(count, 20 + sent);
    assert_eq!(&data[20..], body);
}
