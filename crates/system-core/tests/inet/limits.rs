//! What a user may do in a network namespace of their own does no harm to the machine: it
//! neither ends the kernel, nor takes all of its memory or time, nor changes what is not
//! theirs. Each of these did, once.

use std::time::{Duration, Instant};

use super::nft::{Batch, INET, IPV4, NEWTABLE, expression, jump, list, lookup, message};
use super::*;

const CLONE_NEWUSER: i64 = 0x1000_0000;
const TUNSETIFF: i64 = 0x4004_54ca;
/// `IFF_TAP` and `IFF_NO_PI`.
const TAP: u16 = 0x1002;
const MIB: isize = 1 << 20;

impl Net {
    /// A process of the user 1000, in the namespaces of the machine.
    pub fn user(&mut self) -> TaskId {
        let task = (self.kernel())
            .create_process_as(Pid::INIT, ProcessImage::default(), true)
            .expect("init exists");
        assert_eq!(self.raw(task, nr::SETRESGID, &[1000; 3]), 0);
        assert_eq!(self.raw(task, nr::SETRESUID, &[1000; 3]), 0);
        task
    }

    /// A process of the user 1000 that made itself a user and a network namespace.
    pub fn stranger(&mut self) -> TaskId {
        let task = self.user();
        let both = CLONE_NEWUSER | CLONE_NEWNET;
        assert_eq!(self.raw(task, nr::UNSHARE, &[both]), 0);
        self.is_root_there(task);
        self.up(task, 1);
        task
    }

    /// Has the user 1000 be root in the user namespace `task` made.
    fn is_root_there(&mut self, task: TaskId) {
        for (name, value) in [
            ("setgroups", "deny"),
            ("uid_map", "0 1000 1"),
            ("gid_map", "0 1000 1"),
        ] {
            let path = format!("/proc/self/{name}");
            assert_eq!(self.write(task, &path, value), len(value.len()), "{name}");
        }
    }

    /// An interface that leads nowhere, with an address of each protocol.
    fn dummy(&mut self, task: TaskId) -> u32 {
        let info = list(&[(1, b"dummy\0")]);
        assert_eq!(self.link(task, 0, true, &[(3, b"d0\0"), (18, &info)]), 0);
        let index = self.index(task, "d0");
        self.address(task, index, "10.9.0.1", 24);
        self.address(task, index, "fd09::1", 64);
        index
    }

    /// Sends one datagram of each protocol through the rules of `task`'s namespace.
    fn sends_some(&mut self, task: TaskId) {
        for ip in ["127.0.0.1", "::1"] {
            let fd = self.socket(task, family(ip), so::SOCK_DGRAM, 0);
            let sent = self.send(task, fd, b"some", Some((ip, 9)));
            assert!(sent == 4 || sent < 0, "{sent}");
            self.raw(task, nr::CLOSE, &[fd]);
        }
    }

    pub fn tap(&mut self, task: TaskId, name: &str) -> i64 {
        let open = common::openat("/dev/net/tun", open::O_RDWR | open::O_NONBLOCK, 0);
        let fd = call(self.kernel(), task, &open).0;
        assert!(fd >= 0, "{fd}");
        let mut wanted = name.as_bytes().to_vec();
        wanted.resize(16, 0);
        wanted.extend_from_slice(&TAP.to_le_bytes());
        wanted.resize(40, 0);
        let mut frame = FrameBuilder::new(nr::IOCTL, 1);
        frame.arg(0, fd).arg(1, TUNSETIFF).input(2, &wanted);
        assert_eq!(call(self.kernel(), task, &frame).0, 0);
        fd
    }

    pub fn put(&mut self, task: TaskId, fd: i64, data: &[u8]) -> i64 {
        let mut frame = FrameBuilder::new(nr::WRITE, 1);
        frame.arg(0, fd).input(1, data).arg(2, len(data.len()));
        call(self.kernel(), task, &frame).0
    }

    fn sent_by(&mut self, task: TaskId, name: &str) -> u64 {
        let all = self.read(task, "/proc/net/dev");
        let line = all.lines().find_map(|line| line.trim().strip_prefix(name));
        let counts = line.expect("it is there").trim_start_matches(':');
        let sent = counts.split_ascii_whitespace().nth(9);
        sent.expect("sixteen of them").parse().expect("a number")
    }
}

// ---- What ended the kernel ---------------------------------------------------------------------

#[test]
fn a_lookup_has_its_whole_key_in_registers() {
    let mut net = Net::new();
    let task = net.stranger();
    let batch = Batch::new()
        .table(INET)
        .output(INET, "filter")
        .set(INET, 0, 64, &[])
        // The last register, which has four bytes.
        .rule(INET, "c", &[lookup(23)]);
    let errors = net.batch(task, &batch);
    net.sends_some(task);
    assert_eq!(errors, [(4, errno(Errno::ERANGE))]);
}

#[test]
fn a_translation_for_one_protocol_leaves_the_other_alone() {
    let mut net = Net::new();
    let task = net.stranger();
    let (kind, ipv4, last) = (1_u32.to_be_bytes(), 2_u32.to_be_bytes(), 23_u32);
    let nat: [(u16, &[u8]); 3] = [(1, &kind), (2, &ipv4), (3, &last.to_be_bytes())];
    let batch =
        (Batch::new().table(INET).output(INET, "nat")).rule(INET, "c", &[expression("nat", &nat)]);
    assert_eq!(net.batch(task, &batch), []);
    net.sends_some(task);
    net.reaches(task, "::1");
}

#[test]
fn a_name_is_no_longer_than_a_name_can_be() {
    let mut net = Net::new();
    let task = net.stranger();
    for length in [256, 65_531] {
        let batch = Batch::new().ask(NEWTABLE, IPV4, &[(1, &vec![b'n'; length])]);
        assert_eq!(net.batch(task, &batch), [(1, errno(Errno::ERANGE))]);
    }
    let batch = Batch::new().ask(NEWTABLE, IPV4, &[(1, &[b'n'; 255])]);
    assert_eq!(net.batch(task, &batch), []);
}

#[test]
fn a_rule_has_as_many_expressions_as_linux_lets_it() {
    let mut net = Net::new();
    let task = net.stranger();
    let counters = |count| vec![expression("counter", &[]); count];
    let with = |count| {
        let batch = Batch::new().table(IPV4).chain(IPV4, "c");
        batch.rule(IPV4, "c", &counters(count))
    };
    for count in [129, 3000] {
        let errors = net.batch(task, &with(count));
        assert_eq!(errors, [(3, errno(Errno::EINVAL))], "{count}");
    }
    assert_eq!(net.batch(task, &with(128)), []);
}

#[test]
fn a_rule_of_routing_names_interfaces_that_can_be() {
    const RTM_NEWRULE: u16 = 32;
    const RTM_GETRULE: u16 = 34;
    let mut net = Net::new();
    let task = net.stranger();
    // To the table `main`.
    let mut body = vec![2, 0, 0, 0, 254, 0, 0, 1, 0, 0, 0, 0];
    attribute(&mut body, 3, &vec![b'i'; 65_531 - 12]);
    let made = net.change(task, RTM_NEWRULE, &body);
    let fd = net.socket(task, so::AF_NETLINK, so::SOCK_RAW, 0);
    let dump = message(RTM_GETRULE, 0x301, 7, &[0; 12]);
    assert_eq!(net.send(task, fd, &dump, None), len(dump.len()));
    assert!(!net.answers(task, fd).is_empty());
    assert_eq!(made, errno(Errno::ERANGE));
}

#[test]
fn a_fragment_ends_where_a_packet_can() {
    let mut net = Net::new();
    let task = net.stranger();
    net.dummy(task);
    let fd = net.socket(task, so::AF_INET6, so::SOCK_RAW, 44);
    assert!(fd >= 0, "{fd}");
    // Of a datagram, at the last place there is, and as long as more than one frame.
    let mut body = vec![17, 0, 0xff, 0xf8, 0, 0, 0, 1];
    body.resize(4000, 0);
    let sent = net.send(task, fd, &body, Some(("fd09::2", 0)));
    assert!(sent == 4000 || sent == errno(Errno::EMSGSIZE), "{sent}");
    net.reaches(task, "::1");
}

/// On a machine of 32 bits the sums of these were small again: `kernel-host.test.ts` sends the
/// same to the kernel as it is built for the browser.
#[test]
fn sizes_are_compared_before_they_are_added() {
    let mut net = Net::new();
    let task = net.stranger();
    let field = |length: u32| list(&[(1, &list(&[(1, &length.to_be_bytes())]))]);
    let fields = [4, 0x8000_0000, 0x8000_0000].map(field).concat();
    let parts = list(&[(2, &fields)]);
    // `NFT_SET_INTERVAL` and `NFT_SET_CONCAT`.
    let batch = Batch::new().table(IPV4).set(IPV4, 0x84, 4, &[(9, &parts)]);
    assert_eq!(net.batch(task, &batch), [(2, errno(Errno::EINVAL))]);

    let words = [1, 1, 0, 0xffff_fff0, 2].map(u32::to_be_bytes);
    let swap: Vec<(u16, &[u8])> = (1..).zip(words.iter().map(|word| &word[..])).collect();
    let batch = (Batch::new().table(IPV4).output(IPV4, "filter")).rule(
        IPV4,
        "c",
        &[expression("byteorder", &swap)],
    );
    let errors = net.batch(task, &batch);
    net.sends_some(task);
    assert_eq!(errors, [(3, errno(Errno::ERANGE))]);
}

// ---- What took all of its time -----------------------------------------------------------------

/// Chains of which each goes on to the next `times` times, from the one at a hook on.
fn layers(depth: usize, times: usize) -> Batch {
    let mut batch = Batch::new().table(IPV4).output(IPV4, "filter");
    let name = |at: usize| {
        if at == 0 {
            "c".into()
        } else {
            format!("c{at}")
        }
    };
    for at in 1..=depth {
        batch = batch.chain(IPV4, &name(at));
    }
    for at in 0..depth {
        for _ in 0..times {
            batch = batch.rule(IPV4, &name(at), &[jump(&name(at + 1))]);
        }
    }
    batch
}

#[test]
fn a_packet_is_not_sent_through_more_rules_than_a_machine_can_ask() {
    let mut net = Net::new();
    let task = net.stranger();
    let batch = layers(12, 4);
    let errors = net.batch(task, &batch);
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert_eq!(errors[0].1, errno(Errno::EMLINK));
    // As deep with one way through is what rules are like.
    assert_eq!(net.batch(task, &layers(12, 1)), []);
    net.sends_some(task);
}

#[test]
fn every_chain_is_looked_at_once_to_see_where_they_lead() {
    let mut net = Net::new();
    let task = net.stranger();
    let before = Instant::now();
    // Of four chains in a row each goes on to the four of the next: there are 4^14 ways
    // through, and the kernel went all of them to see that they end.
    let mut batch = Batch::new().table(IPV4).output(IPV4, "filter");
    let row = |at: u32| (0..4).map(move |one| format!("c{at}_{one}"));
    for at in 0..15 {
        for name in row(at) {
            batch = batch.chain(IPV4, &name);
        }
    }
    batch = batch.rule(IPV4, "c", &[jump("c0_0")]);
    for at in 0..14 {
        for name in row(at) {
            let all: Vec<_> = row(at + 1).map(|next| jump(&next)).collect();
            batch = batch.rule(IPV4, &name, &all);
        }
    }
    let errors = net.batch(task, &batch);
    let took = before.elapsed();
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert!(took < Duration::from_secs(5), "{took:?}");
}

#[test]
fn bridges_in_a_ring_come_to_rest() {
    let mut net = Net::new();
    let task = net.stranger();
    let bridge = net.bridge(task, "br0");
    let tap = net.tap(task, "tap0");
    let mut ports = vec!["tap0".to_owned()];
    for at in 0..4 {
        let (one, other) = (format!("a{at}"), format!("b{at}"));
        let peer = [&[0; 16][..], &list(&[(3, format!("{other}\0").as_bytes())])].concat();
        let info = list(&[(1, b"veth\0"), (2, &list(&[(1, &peer)]))]);
        let named = format!("{one}\0");
        let made = net.link(task, 0, false, &[(3, named.as_bytes()), (18, &info)]);
        assert_eq!(made, 0);
        ports.extend([one, other]);
    }
    for name in &ports {
        let index = net.index(task, name);
        let made = net.link(task, index, true, &[(10, &bridge.to_le_bytes())]);
        assert_eq!(made, 0, "{name}");
    }
    let before = held::bytes();
    let mut frame = vec![0xff; 6];
    frame.extend_from_slice(&[2, 0, 0, 0, 0, 9, 0x88, 0xb5]);
    // What is longer than any packet is none, and what is longer than the links does not go.
    frame.resize(1_000_000, 0);
    assert_eq!(net.put(task, tap, &frame), errno(Errno::EMSGSIZE));
    assert_eq!(net.put(task, tap, &frame[..8192]), 8192);
    assert_eq!(net.sent_by(task, "a0"), 0);
    // A frame of the right length goes around, and more of it each time.
    assert_eq!(net.put(task, tap, &frame[..1500]), 1500);
    let most = held::bytes() - before;
    assert!(most < 48 * MIB, "{most} bytes");
    let mut last = None;
    for _ in 0..100 {
        net.wait(1);
        let now = net.sent_by(task, "a0");
        if last == Some(now) {
            return;
        }
        last = Some(now);
    }
    panic!("it still goes around after {last:?} frames");
}

// ---- What took all of its memory ---------------------------------------------------------------

#[test]
fn pieces_of_a_packet_that_overlap_are_not_kept() {
    let mut net = Net::new();
    let task = net.stranger();
    let fd = net.socket(task, so::AF_INET6, so::SOCK_RAW, 44);
    let before = held::bytes();
    for at in 0..200_u16 {
        // All of one datagram, each eight bytes after the one before.
        let mut body = vec![17, 0];
        body.extend_from_slice(&((at * 8 + 8) | 1).to_be_bytes());
        body.extend_from_slice(&[0, 0, 0, 1]);
        body.resize(8 + 40_000, 0);
        net.send(task, fd, &body, Some(("::1", 0)));
    }
    let kept = held::bytes() - before;
    assert!(kept < MIB, "{kept} bytes");
}

#[test]
fn pieces_have_a_limit_over_all_namespaces() {
    let mut net = Net::new();
    let before = held::bytes();
    for _ in 0..30 {
        let task = net.stranger();
        let fd = net.socket(task, so::AF_INET6, so::SOCK_RAW, 44);
        for id in 0..70_u32 {
            let mut body = vec![17, 0, 0, 9];
            body.extend_from_slice(&id.to_be_bytes());
            body.resize(8 + 60_000, 0);
            net.send(task, fd, &body, Some(("::1", 0)));
        }
    }
    let kept = held::bytes() - before;
    assert!(kept < 72 * MIB, "{kept} bytes");
}

#[test]
fn answers_nobody_reads_have_a_limit() {
    const RTM_GETLINK: u16 = 18;
    let mut net = Net::new();
    let task = net.user();
    let fd = net.socket(task, so::AF_NETLINK, so::SOCK_RAW, 0);
    let dump = message(RTM_GETLINK, 0x301, 1, &[0; 16]);
    let many = dump.repeat(200_000 / dump.len());
    let before = held::bytes();
    for _ in 0..20 {
        net.send(task, fd, &many, None);
    }
    let kept = held::bytes() - before;
    assert!(kept < 16 * MIB, "{kept} bytes");
    // Who reads is told that something is missing, and can ask again.
    let (mut count, mut lost) = (0, false);
    while count != errno(Errno::EAGAIN) {
        count = net.receive(task, fd, 1 << 16).0;
        lost |= count == errno(Errno::ENOBUFS);
    }
    assert!(lost);
    net.send(task, fd, &dump, None);
    assert!(!net.answers(task, fd).is_empty());
}

// ---- What is not theirs ------------------------------------------------------------------------

#[test]
fn a_setting_is_of_the_namespace_of_who_opened_its_file() {
    let mut net = Net::new();
    let (inside, outside) = (net.user(), net.user());
    let both = CLONE_NEWUSER | CLONE_NEWNET | 0x0800_0000;
    assert_eq!(net.raw(inside, nr::UNSHARE, &[both]), 0);
    net.is_root_there(inside);
    let pid = net.kernel().pid_of(inside).expect("it runs").as_u32();
    let process = net.raw(outside, nr::PIDFD_OPEN, &[pid.into(), 0]);
    assert!(process >= 0, "{process}");
    for (name, value) in [
        ("net/ipv4/ip_forward", "1"),
        ("net/ipv4/conf/all/route_localnet", "1"),
        ("user/max_net_namespaces", "7"),
        ("kernel/msgmni", "7"),
    ] {
        let path = format!("/proc/sys/{name}");
        let was = net.read(outside, &path);
        assert_ne!(was.trim(), value, "{name}");
        let open = common::openat(&path, open::O_WRONLY, 0);
        let theirs = call(net.kernel(), inside, &open).0;
        assert!(theirs >= 0, "{name}: {theirs}");
        let fd = net.raw(outside, nr::PIDFD_GETFD, &[process, theirs, 0]);
        assert!(fd >= 0, "{name}: {fd}");
        assert_eq!(net.put(outside, fd, value.as_bytes()), len(value.len()));
        assert_eq!(net.read(outside, &path), was, "{name}");
        assert_eq!(net.read(inside, &path).trim(), value, "{name}");
    }
}

#[test]
fn only_the_administrator_of_the_machine_has_a_socket_hold_more() {
    let mut net = Net::new();
    let (root, task) = (net.place(), net.stranger());
    for (who, expected) in [(root, 0), (task, errno(Errno::EPERM))] {
        let fd = net.socket(who, so::AF_INET, so::SOCK_DGRAM, 0);
        for name in [so::SO_RCVBUFFORCE, so::SO_SNDBUFFORCE] {
            let mut frame = FrameBuilder::new(nr::SETSOCKOPT, 1);
            frame.arg(0, fd).arg(1, 1).arg(2, name.into());
            frame.input(3, &(64_i32 << 20).to_le_bytes()).arg(4, 4);
            assert_eq!(call(net.kernel(), who, &frame).0, expected);
        }
    }
}
