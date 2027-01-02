//! What is next to a link: sockets that see its frames, and interfaces on top of another.

use super::nft::list;
use super::*;

const PACKET: u32 = 17;
const SOL_PACKET: i64 = 263;
const EVERY: u16 = 3;
const RX_RING: i64 = 5;
const VLAN: u16 = 0x8100;

impl Net {
    /// A socket that sees what goes by the interface `index`.
    fn watches(&mut self, task: TaskId, index: u32, protocol: u16) -> i64 {
        let fd = self.socket(task, PACKET, so::SOCK_RAW, 0);
        assert!(fd >= 0, "{fd}");
        let mut name = PACKET.to_le_bytes()[..2].to_vec();
        name.extend_from_slice(&protocol.to_be_bytes());
        name.extend_from_slice(&index.to_le_bytes());
        name.resize(20, 0);
        let mut frame = FrameBuilder::new(nr::BIND, 1);
        frame.arg(0, fd).input(1, &name).arg(2, 20);
        assert_eq!(call(self.kernel(), task, &frame).0, 0);
        fd
    }

    fn sets(&mut self, task: TaskId, fd: i64, level: i64, name: i64, value: &[u8]) -> i64 {
        let mut frame = FrameBuilder::new(nr::SETSOCKOPT, 1);
        frame.arg(0, fd).arg(1, level).arg(2, name);
        frame.input(3, value).arg(4, len(value.len()));
        call(self.kernel(), task, &frame).0
    }

    /// An interface of `kind` on top of `lower`.
    fn on(&mut self, task: TaskId, lower: u32, name: &str, kind: &str, data: &[u8]) -> i64 {
        let (name, kind) = (format!("{name}\0"), format!("{kind}\0"));
        let info = list(&[(1, kind.as_bytes()), (2, data)]);
        let lower = lower.to_le_bytes();
        let all: [(u16, &[u8]); 3] = [(3, name.as_bytes()), (5, &lower), (18, &info)];
        self.link(task, 0, true, &all)
    }

    fn vlan(&mut self, task: TaskId, lower: u32, name: &str, id: u16) -> i64 {
        let data = list(&[(1, &id.to_le_bytes())]);
        self.on(task, lower, name, "vlan", &data)
    }

    fn all_frames(&mut self, task: TaskId, fd: i64) -> Vec<Vec<u8>> {
        let mut all = Vec::new();
        loop {
            let (count, frame) = self.receive(task, fd, 4096);
            if count < 0 {
                assert_eq!(count, errno(Errno::EAGAIN));
                return all;
            }
            all.push(frame);
        }
    }
}

fn kind(frame: &[u8]) -> u16 {
    u16::from_be_bytes([frame[12], frame[13]])
}

#[test]
fn a_socket_of_the_link_sees_what_comes_and_what_leaves() {
    let (mut net, one, two) = joined();
    let index = net.index(two, "eth0");
    let all = net.watches(two, index, EVERY);
    let asks = net.watches(two, index, 0x0806);
    net.reaches(one, "10.1.0.2");
    let seen: Vec<u16> = net
        .all_frames(two, all)
        .iter()
        .map(|one| kind(one))
        .collect();
    assert_eq!(seen, [0x0806, 0x0806, 0x0800, 0x0800]);
    // Of one protocol there is only what comes in.
    assert_eq!(net.all_frames(two, asks).len(), 1);
    // And what it sends is on the link as it is.
    let near = net.index(one, "near");
    let there = net.watches(one, near, 0x88b5);
    let mut frame = vec![0xff; 6];
    frame.extend_from_slice(&[2, 0, 0, 0, 0, 7, 0x88, 0xb5]);
    frame.extend_from_slice(b"hello");
    assert_eq!(net.send(two, all, &frame, None), len(frame.len()));
    assert_eq!(net.all_frames(one, there), [frame]);
}

#[test]
fn only_who_administers_a_network_has_a_socket_of_its_links() {
    let mut net = Net::new();
    let user = net.user();
    let refused = net.socket(user, PACKET, so::SOCK_RAW, 0);
    assert_eq!(refused, errno(Errno::EPERM));
    let root_of_its_own = net.stranger();
    assert!(net.socket(root_of_its_own, PACKET, so::SOCK_RAW, 0) >= 0);
    let other = net.socket(root_of_its_own, PACKET, 10, 0);
    assert_eq!(other, errno(Errno::ESOCKTNOSUPPORT));
}

#[test]
fn frames_go_to_the_memory_of_a_program_one_place_after_the_other() {
    let (mut net, one, two) = joined();
    let index = net.index(two, "eth0");
    let fd = net.watches(two, index, 0x0800);
    let ring: Vec<u8> = [4096_u32, 1, 2048, 2]
        .iter()
        .flat_map(|word| word.to_le_bytes())
        .collect();
    let map = [fd, 0x10_0000, 4096];
    assert_eq!(
        net.raw(two, nr::NURITEO_PACKET_MAP, &map),
        errno(Errno::EINVAL)
    );
    assert_eq!(net.sets(two, fd, SOL_PACKET, RX_RING, &ring), 0);
    let other = [fd, 0x10_0000, 8192];
    assert_eq!(
        net.raw(two, nr::NURITEO_PACKET_MAP, &other),
        errno(Errno::EINVAL)
    );
    assert_eq!(net.raw(two, nr::NURITEO_PACKET_MAP, &map), 0);
    assert_eq!(
        net.raw(two, nr::NURITEO_PACKET_MAP, &map),
        errno(Errno::EBUSY)
    );
    assert_eq!(
        net.sets(two, fd, SOL_PACKET, RX_RING, &[0; 16]),
        errno(Errno::EBUSY)
    );
    for _ in 0..3 {
        net.reaches(one, "10.1.0.2");
    }
    let mut take = |slot: i64| {
        let mut frame = FrameBuilder::new(nr::NURITEO_PACKET_TAKE, 1);
        frame.arg(0, 0x10_0000).arg(1, slot).arg(2, 0);
        frame.output(3, 2048).arg(4, 2048);
        call(net.kernel(), two, &frame)
    };
    // Another thread that was first took the place; then the next is the other.
    assert_eq!(take(1).0, 0);
    let (count, out) = take(0);
    assert_eq!(count, 32 + 14 + 20 + 8 + 13);
    assert_eq!(out[20..24], 55_u32.to_le_bytes());
    assert_eq!(take(0).0, 0);
    assert_eq!(take(1).0, count);
    assert_eq!(take(0).0, count);
    assert_eq!(take(1).0, 0);
}

#[test]
fn a_vlan_has_its_tag_on_the_link_and_keeps_to_itself() {
    let (mut net, one, two) = joined();
    for (task, lower, last) in [(one, "near", 1), (two, "eth0", 2)] {
        let lower = net.index(task, lower);
        assert_eq!(net.vlan(task, lower, "v5", 5), 0);
        assert_eq!(net.vlan(task, lower, "again", 5), errno(Errno::EEXIST));
        assert_eq!(net.vlan(task, lower, "high", 4095), errno(Errno::ERANGE));
        let own = net.index(task, "v5");
        net.address(task, own, &format!("10.5.0.{last}"), 24);
    }
    let index = net.index(two, "eth0");
    let seen = net.watches(two, index, EVERY);
    net.reaches(one, "10.5.0.2");
    let frames = net.all_frames(two, seen);
    assert!(!frames.is_empty());
    for frame in frames {
        assert_eq!((kind(&frame), &frame[14..16]), (VLAN, &[0, 5][..]));
    }
    // Without the one below there is none.
    let below = index.to_le_bytes();
    let mut body = vec![0; 4];
    body.extend_from_slice(&below);
    body.extend_from_slice(&[0; 8]);
    assert_eq!(net.change(two, 17, &body), 0);
    assert!(!net.read(two, "/proc/net/dev").contains("v5"));
}

#[test]
fn macvlans_of_one_interface_reach_each_other_and_what_is_on_the_link() {
    let (mut net, one, two) = joined();
    let lower = net.index(one, "near");
    let bridge = list(&[(1, &4_u32.to_le_bytes())]);
    for (name, ip) in [("m1", "10.7.0.1"), ("m2", "10.7.1.1")] {
        assert_eq!(net.on(one, lower, name, "macvlan", &bridge), 0);
        let index = net.index(one, name);
        net.address(one, index, ip, 24);
    }
    let far = net.index(two, "eth0");
    net.address(two, far, "10.7.0.2", 24);
    net.reaches(one, "10.7.0.2");
    let passing = list(&[(1, &8_u32.to_le_bytes())]);
    let refused = net.on(one, lower, "m3", "macvlan", &passing);
    assert_eq!(refused, errno(Errno::EOPNOTSUPP));
    for kind in ["vxlan", "ipvlan", "bond", "gre", "sit", "wireguard"] {
        let refused = net.on(one, lower, "other", kind, &[]);
        assert_eq!(refused, errno(Errno::EOPNOTSUPP), "{kind}");
    }
}

#[test]
fn interfaces_on_one_another_have_a_limit() {
    let (mut net, one, _) = joined();
    let first = net.index(one, "near");
    let mut lower = first;
    let mut made = 0;
    loop {
        let name = format!("v{made}");
        match net.vlan(one, lower, &name, 7) {
            0 => lower = net.index(one, &name),
            refused => break assert_eq!(refused, errno(Errno::EMFILE)),
        }
        made += 1;
        assert!(made < 20);
    }
    for id in 100..400 {
        let refused = net.vlan(one, first, &format!("w{id}"), id);
        if refused != 0 {
            assert_eq!((refused, id), (errno(Errno::EMFILE), 355));
            return;
        }
    }
    panic!("there is no limit");
}

#[test]
fn a_strict_dump_has_the_routes_of_one_interface_only() {
    let (mut net, one, _) = joined();
    let lo = 1_u32.to_le_bytes();
    let near = net.index(one, "near").to_le_bytes();
    let fd = net.socket(one, so::AF_NETLINK, so::SOCK_RAW, 0);
    let asks = |net: &mut Net, of: &[u8]| {
        let mut body = vec![2, 0, 0, 0, 254, 0, 0, 0, 0, 0, 0, 0];
        attribute(&mut body, 4, of);
        let dump = super::nft::message(26, 0x301, 1, &body);
        net.send(one, fd, &dump, None);
        let answers = net.answers(one, fd);
        answers
            .iter()
            .filter(|(kind, ..)| *kind == RTM_NEWROUTE)
            .count()
    };
    // Who does not ask for it is told all, whatever else it said.
    let all = asks(&mut net, &lo);
    assert!(all > 0);
    // `SOL_NETLINK` and `NETLINK_GET_STRICT_CHK`.
    assert_eq!(net.sets(one, fd, 270, 12, &1_u32.to_le_bytes()), 0);
    assert_eq!(asks(&mut net, &lo), 0);
    assert_eq!(asks(&mut net, &near), 1);
}

#[test]
fn a_connection_tells_of_itself_and_takes_the_size_of_a_segment() {
    let mut net = Net::new();
    let task = net.place();
    let listener = net.listen(task, "127.0.0.1", 80);
    let client = net.socket(task, so::AF_INET, so::SOCK_STREAM, 0);
    for (size, answer) in [(87, Errno::EINVAL), (32_768, Errno::EINVAL)] {
        let size = 0_i32.max(size).to_le_bytes();
        assert_eq!(net.sets(task, client, 6, 2, &size), errno(answer));
    }
    assert_eq!(net.sets(task, client, 6, 2, &1000_i32.to_le_bytes()), 0);
    net.named(task, nr::CONNECT, client, "127.0.0.1", 80);
    for (fd, state) in [(listener, 10), (client, 1)] {
        let mut frame = FrameBuilder::new(nr::GETSOCKOPT, 1);
        frame.arg(0, fd).arg(1, 6).arg(2, 11);
        frame.output(3, 256).inout(4, &256_u32.to_le_bytes());
        let (ret, out) = call(net.kernel(), task, &frame);
        assert_eq!((ret, out[0]), (0, state));
    }
}

#[test]
fn the_files_of_a_network_tell_its_addresses_and_routes() {
    let (mut net, one, _) = joined();
    net.default_route(one, "10.1.0.2");
    let near = net.index(one, "near");
    let addresses = net.read(one, "/proc/net/if_inet6");
    let global = format!("fd010000000000000000000000000001 {near:02x} 40 00 80     near");
    assert!(addresses.lines().any(|line| line == global), "{addresses}");
    let lo = "00000000000000000000000000000001 01 80 10 80       lo";
    assert!(addresses.lines().any(|line| line == lo), "{addresses}");
    let routes = net.read(one, "/proc/net/route");
    assert!(routes.lines().all(|line| line.len() == 127), "{routes}");
    let all: Vec<Vec<&str>> = routes
        .lines()
        .map(|line| line.split_whitespace().collect())
        .collect();
    let has = |to: &str, by: &str, flags: &str, mask: &str| {
        let wanted = [("near", 0), (to, 1), (by, 2), (flags, 3), (mask, 7)];
        let fits = |line: &Vec<&str>| wanted.iter().all(|(field, at)| line[*at] == *field);
        all.iter().any(fits)
    };
    assert!(has("00000000", "0200010A", "0003", "00000000"), "{routes}");
    assert!(has("0000010A", "00000000", "0001", "00FFFFFF"), "{routes}");
}

#[test]
fn an_address_of_ipv6_is_set_by_the_request_of_its_own_sockets() {
    let (mut net, one, _) = joined();
    let index = net.index(one, "near");
    let mut asks = |domain: u32, request: i64, prefix: u32| {
        let fd = net.socket(one, domain, so::SOCK_DGRAM, 0);
        let mut entry = octets("fd02::7");
        entry.extend_from_slice(&prefix.to_le_bytes());
        entry.extend_from_slice(&index.to_le_bytes());
        let mut frame = FrameBuilder::new(nr::IOCTL, 1);
        frame.arg(0, fd).arg(1, request).input(2, &entry);
        call(net.kernel(), one, &frame).0
    };
    let (sets, drops) = (0x8916, 0x8936);
    assert_eq!(asks(so::AF_INET, sets, 64), errno(Errno::ENOTTY));
    assert_eq!(asks(so::AF_INET6, sets, 129), errno(Errno::EINVAL));
    assert_eq!(asks(so::AF_INET6, drops, 64), errno(Errno::EADDRNOTAVAIL));
    assert_eq!(asks(so::AF_INET6, sets, 64), 0);
    assert_eq!(asks(so::AF_INET6, sets, 64), errno(Errno::EEXIST));
    net.reaches(one, "fd02::7");
}
