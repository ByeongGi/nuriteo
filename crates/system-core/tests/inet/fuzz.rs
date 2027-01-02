//! Requests and packets that are wrong in all kinds of ways: none ends the kernel. What is
//! sent is the same each time, and how much is set in number and not in time.

use super::nft::{
    Batch, INET, IPV4, NEWCHAIN, NEWRULE, NEWSET, NEWSETELEM, NEWTABLE, expression, jump, list,
    message,
};
use super::*;

/// `xorshift64*`.
struct Dice(u64);

impl Dice {
    fn roll(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_f491_4f6c_dd1d) >> 16
    }

    /// Below `most`, which is not 0.
    fn below(&mut self, most: usize) -> usize {
        usize::try_from(self.roll() % most as u64).expect("below a usize")
    }

    fn one_of<T: Copy>(&mut self, all: &[T]) -> T {
        all[self.below(all.len())]
    }

    fn bytes(&mut self, most: usize) -> Vec<u8> {
        let length = self.below(most + 1);
        (0..length).map(|_| self.roll().to_le_bytes()[0]).collect()
    }

    /// A number a program may give for a size, a register or a flag.
    fn word(&mut self) -> u32 {
        const EDGES: [u32; 17] = [
            0,
            1,
            2,
            3,
            4,
            8,
            16,
            23,
            24,
            63,
            64,
            65,
            0xffff,
            0x7fff_ffff,
            0x8000_0000,
            0xffff_fff0,
            0xffff_ffff,
        ];
        match self.below(3) {
            0 => u32::try_from(self.below(32)).expect("small"),
            _ => self.one_of(&EDGES),
        }
    }

    /// Changes some of the bytes, or what there is of them.
    fn spoil(&mut self, bytes: &mut Vec<u8>) {
        for _ in 0..self.below(4) {
            if bytes.is_empty() {
                return;
            }
            let at = self.below(bytes.len());
            match self.below(5) {
                0 => bytes.truncate(at),
                1 => {
                    let more = self.bytes(40);
                    bytes.splice(at..at, more);
                }
                2 => {
                    let word = self.word().to_be_bytes();
                    let end = (at + 4).min(bytes.len());
                    bytes[at..end].copy_from_slice(&word[..end - at]);
                }
                _ => bytes[at] = self.one_of(&[0, 1, 0x7f, 0x80, 0xff]),
            }
        }
    }

    /// The value of an attribute, which may have others in it.
    fn value(&mut self, deep: usize) -> Vec<u8> {
        match self.below(if deep == 0 { 4 } else { 6 }) {
            0 | 1 => self.word().to_be_bytes().to_vec(),
            2 => self.one_of(&[&b"t\0"[..], b"c\0", b"s\0", b"d\0"]).to_vec(),
            3 => self.bytes(80),
            _ => self.attributes(deep - 1),
        }
    }

    fn attributes(&mut self, deep: usize) -> Vec<u8> {
        let mut out = Vec::new();
        for _ in 0..self.below(6) {
            let kind = u16::try_from(1 + self.below(14)).expect("small");
            let value = self.value(deep);
            attribute(&mut out, kind, &value);
        }
        out
    }

    /// A register as rules have it, or any number.
    fn register(&mut self) -> Vec<u8> {
        let number = match self.below(8) {
            0 => self.word(),
            1..=3 => u32::try_from(8 + self.below(16)).expect("small"),
            4 => 23,
            _ => u32::try_from(1 + self.below(4)).expect("small"),
        };
        number.to_be_bytes().to_vec()
    }

    /// An expression as it is to be, but for its numbers and now and then one of its parts.
    fn expression(&mut self) -> Vec<u8> {
        // What each part is: a register, a number, a size, a value, a code of few.
        const KINDS: [(&str, &str); 19] = [
            ("immediate", "rv"),
            ("cmp", "rcv"),
            ("payload", "rcnn"),
            ("payload", "rcnn"),
            ("meta", "rc"),
            ("ct", "rcc"),
            ("bitwise", "rrnvv"),
            ("byteorder", "rrcnn"),
            ("byteorder", "rrcnn"),
            ("nat", "cprrrr"),
            ("nat", "cprrrr"),
            ("masq", "crr"),
            ("redir", "rrc"),
            ("reject", "cc"),
            ("counter", ""),
            ("limit", "nncc"),
            ("range", "rcvv"),
            ("fib", "rcc"),
            ("exthdr", "rcnn"),
        ];
        match self.below(10) {
            8 | 9 => self.module(),
            0 | 1 => {
                let from = self.register();
                expression("lookup", &[(1, b"s\0"), (2, &from)])
            }
            2 => jump(self.one_of(&["c", "d"])),
            _ => {
                let (name, parts) = self.one_of(&KINDS);
                let mut values: Vec<Vec<u8>> = Vec::new();
                for part in parts.chars() {
                    values.push(match part {
                        _ if self.below(30) == 0 => self.value(2),
                        'r' => self.register(),
                        'v' => {
                            let value = self.bytes(20);
                            list(&[(1, &value)])
                        }
                        'p' => self.one_of(&[2_u32, 10]).to_be_bytes().to_vec(),
                        'n' if self.below(2) == 0 => self.word().to_be_bytes().to_vec(),
                        'n' => self.one_of(&[2_u32, 4, 16]).to_be_bytes().to_vec(),
                        _ => u32::try_from(self.below(3))
                            .expect("few")
                            .to_be_bytes()
                            .to_vec(),
                    });
                }
                let all: Vec<(u16, &[u8])> = (1..).zip(values.iter().map(Vec::as_slice)).collect();
                expression(name, &all)
            }
        }
    }

    /// A module of iptables with a structure of its size, or nearly, and of any content.
    fn module(&mut self) -> Vec<u8> {
        const MODULES: [(&str, &str, u32, usize); 24] = [
            ("match", "addrtype", 1, 8),
            ("match", "connmark", 1, 16),
            ("match", "conntrack", 3, 168),
            ("match", "icmp", 0, 8),
            ("match", "iprange", 1, 72),
            ("match", "length", 0, 8),
            ("match", "limit", 0, 40),
            ("match", "multiport", 1, 48),
            ("match", "owner", 1, 24),
            ("match", "physdev", 0, 72),
            ("match", "statistic", 0, 24),
            ("match", "tcp", 0, 16),
            ("match", "udp", 0, 16),
            ("target", "CONNMARK", 1, 16),
            ("target", "DNAT", 2, 48),
            ("target", "DNAT", 0, 24),
            ("target", "LOG", 0, 32),
            ("target", "MARK", 2, 8),
            ("target", "MASQUERADE", 0, 24),
            ("target", "NFLOG", 0, 80),
            ("target", "REDIRECT", 0, 24),
            ("target", "REJECT", 0, 8),
            ("target", "SNAT", 2, 48),
            ("target", "TRACE", 0, 0),
        ];
        let (does, name, revision, size) = self.one_of(&MODULES);
        let mut info = Vec::new();
        while info.len() < size {
            match self.below(3) {
                0 => info.extend(self.word().to_le_bytes()),
                1 => info.extend([0; 4]),
                _ => info.extend([self.below(4).to_le_bytes()[0], 0]),
            }
        }
        info.truncate(size);
        if self.below(20) == 0 {
            self.spoil(&mut info);
        }
        let name = format!("{name}\0");
        let all: [(u16, &[u8]); 3] = [
            (1, name.as_bytes()),
            (2, &revision.to_be_bytes()),
            (3, &info),
        ];
        expression(does, &all)
    }

    fn batch(&mut self) -> Vec<u8> {
        let family = self.one_of(&[INET, INET, IPV4, IPV4, 10]);
        let kind = self.one_of(&["filter", "nat"]);
        let mut batch = Batch::new().table(family).output(family, kind);
        batch = batch.chain(family, "d");
        let key = self.one_of(&[1, 2, 4, 8, 16, 63, 64]);
        let more = self.attributes(3);
        let data = self.one_of(&[4_u32, 64]).to_be_bytes();
        // `NFT_SET_INTERVAL` and `NFT_SET_MAP` are 4 and 8.
        let (flags, extra): (u32, Vec<(u16, &[u8])>) = match self.below(8) {
            0 => (self.word() & 0xff, vec![(9, &more)]),
            1 => (8, vec![(6, &[0; 4]), (7, &data)]),
            2 => (self.word() & 0xff, Vec::new()),
            3 => (4, Vec::new()),
            _ => (0, Vec::new()),
        };
        batch = batch.set(family, flags, key, &extra);
        let value = {
            let mut value = self.bytes(0);
            value.resize(usize::try_from(key).expect("small"), 7);
            list(&[(1, &value)])
        };
        let element = list(&[(1, &list(&[(1, &value)]))]);
        batch = batch.ask(
            NEWSETELEM,
            family,
            &[(1, b"t\0"), (2, b"s\0"), (3, &element)],
        );
        for _ in 0..1 + self.below(2) {
            if self.below(6) == 0 {
                let kinds = [NEWTABLE, NEWCHAIN, NEWRULE, NEWSET, NEWSETELEM];
                let kind = self.one_of(&kinds) + u16::try_from(self.below(3)).expect("small");
                let (two, three) = (self.value(3), self.value(3));
                batch = batch.ask(kind, family, &[(1, b"t\0"), (2, &two), (3, &three)]);
            } else {
                let all: Vec<_> = (0..1 + self.below(2)).map(|_| self.expression()).collect();
                let chain = self.one_of(&["c", "d"]);
                batch = batch.rule(family, chain, &all);
            }
        }
        // What is as long as an attribute can be, and as many as there can be in one.
        match self.below(40) {
            0 => {
                let long = vec![b'n'; 65_500 + self.below(32)];
                batch = batch.ask(NEWTABLE, family, &[(1, &long)]);
            }
            1 => {
                let many = vec![expression("counter", &[]); 100 + self.below(3000)];
                batch = batch.rule(family, "d", &many);
            }
            _ => {}
        }
        let mut bytes = batch.bytes();
        if self.below(4) == 0 {
            self.spoil(&mut bytes);
        }
        bytes
    }
}

/// Something of each protocol through the rules there are.
fn traffic(net: &mut Net, task: TaskId, dice: &mut Dice) {
    for ip in ["127.0.0.1", "::1"] {
        for (kind, protocol) in [(so::SOCK_DGRAM, 0), (so::SOCK_RAW, 6)] {
            let fd = net.socket(task, family(ip), kind, protocol);
            let data = dice.bytes(64);
            net.send(task, fd, &data, Some((ip, 9)));
            net.raw(task, nr::CLOSE, &[fd]);
        }
    }
}

#[test]
fn no_batch_of_rules_ends_the_kernel() {
    let mut net = Net::new();
    let mut dice = Dice(0x6e66_7462_6c65_7301);
    let mut taken = 0;
    for _ in 0..40 {
        // Tables are of a namespace: a new one is without those there are.
        let task = net.stranger();
        let fd = net.netfilter(task);
        for _ in 0..50 {
            let bytes = dice.batch();
            net.send(task, fd, &bytes, None);
            let answers = net.answers(task, fd);
            let failed = |body: &Vec<u8>| body.get(..4) != Some(&[0; 4]);
            taken += usize::from(!answers.iter().any(|(_, _, body)| failed(body)));
            traffic(&mut net, task, &mut dice);
            // All there is, and then none of it.
            for (kind, flags) in [(1, 0x301), (4, 0x301), (7, 0x301), (10, 0x301)] {
                let dump = message(10 << 8 | kind, flags, 1, &[0; 4]);
                net.send(task, fd, &dump, None);
            }
            let names = list(&[(1, b"t\0"), (2, b"s\0")]);
            let dump = message(
                10 << 8 | 13,
                0x301,
                1,
                &[&[INET, 0, 0, 0][..], &names].concat(),
            );
            net.send(task, fd, &dump, None);
            net.answers(task, fd);
            if dice.below(4) != 0 {
                let flush = Batch::new().ask(2, 0, &[]);
                net.send(task, fd, &flush.bytes(), None);
                net.answers(task, fd);
            }
        }
    }
    // Were all refused for the same reason, this would show nothing.
    assert!(taken > 50, "{taken}");
}

#[test]
fn no_request_of_routing_ends_the_kernel() {
    let mut net = Net::new();
    let mut dice = Dice(0x7274_6e6c_0000_0001);
    for _ in 0..20 {
        let task = net.stranger();
        let fd = net.socket(task, so::AF_NETLINK, so::SOCK_RAW, 0);
        for at in 0..200_u32 {
            let long = dice.below(50) == 0;
            let kind = match dice.below(32) {
                // What has names: an interface and a rule.
                one if long => [16, 32][one % 2],
                one => 16 + u16::try_from(one).expect("small"),
            };
            let index = u8::try_from(dice.below(4)).expect("small");
            let family = dice.one_of(&[0, 2, 10, 7, 255]);
            let length = dice.one_of(&[0, 1, 4, 8, 12, 16]);
            let mut body = vec![family, 0, 0, 0, index];
            body.resize(length, 0);
            for _ in 0..dice.below(5) {
                let kind = u16::try_from(dice.below(40)).expect("small");
                let value = match dice.below(4) {
                    0 => octets("10.0.0.1"),
                    1 => octets("fd00::1"),
                    2 => list(&[(1, dice.one_of(&[&b"veth\0"[..], b"bridge\0", b"dummy\0"]))]),
                    _ => dice.value(3),
                };
                attribute(&mut body, kind, &value);
            }
            let flags = dice.one_of(&[0x5, 0x605, 0x305, 0x1]);
            if long {
                body = vec![dice.one_of(&[2, 10]), 0, 0, 0, 254, 0, 0, 1, 0, 0, 0, 0];
                body.resize(12 + 4 * usize::from(kind == 16), 0);
                let name = vec![b'i'; 65_500 + dice.below(32)];
                attribute(&mut body, dice.one_of(&[3, 17]), &name);
            }
            let mut bytes = message(kind, flags, at, &body);
            if dice.below(4) == 0 {
                dice.spoil(&mut bytes);
            }
            net.send(task, fd, &bytes, None);
            net.answers(task, fd);
        }
        for kind in [18, 22, 26, 30, 34] {
            net.send(task, fd, &message(kind, 0x301, 1, &[0; 16]), None);
            net.answers(task, fd);
        }
        net.wait(1);
    }
}

#[test]
fn no_packet_ends_the_kernel() {
    let mut net = Net::new();
    let mut dice = Dice(0x7061_636b_6574_0001);
    let task = net.stranger();
    let tap = net.tap(task, "tap0");
    let index = net.index(task, "tap0");
    net.up(task, index);
    net.address(task, index, "10.8.0.1", 24);
    net.address(task, index, "fd08::1", 64);
    assert_eq!(net.write(task, "/proc/sys/net/ipv4/ip_forward", "1"), 1);
    // Connections are followed once there is a chain.
    let rules = Batch::new().table(INET).output(INET, "nat");
    assert_eq!(net.batch(task, &rules), []);
    let listening = net.listen(task, "0.0.0.0", 80);
    let taking = net.socket(task, so::AF_INET6, so::SOCK_DGRAM, 0);
    assert_eq!(net.named(task, nr::BIND, taking, "::", 53), 0);
    let apart = net.socket(task, so::AF_INET6, so::SOCK_RAW, 44);
    for at in 0..20_000_u32 {
        let v6 = dice.below(2) == 0;
        let proto = dice.one_of(&[1, 6, 17, 44, 58, 0, 132]);
        let mut body = dice.bytes(60);
        if body.len() >= 4 {
            let ports = dice.one_of(&[[0, 80], [0, 53], [0x80, 0], [0x86, 0]]);
            body[2..4].copy_from_slice(&ports);
            if proto == 44 {
                body[0] = dice.one_of(&[17, 6, 58, 44]);
            } else if proto == 58 || proto == 1 {
                body[0] = dice.one_of(&[0, 3, 8, 11, 128, 129, 135, 136, 2]);
            }
        }
        let mut frame = vec![0xff; 6];
        frame.extend_from_slice(&[2, 0, 0, 0, 0, 9]);
        let (near, far) = if v6 {
            ("fd08::1", "fd08::9")
        } else {
            ("10.8.0.1", "10.8.0.9")
        };
        let to = if dice.below(4) == 0 { far } else { near };
        if v6 {
            frame.extend_from_slice(&[0x86, 0xdd, 0x60, 0, 0, 0]);
            let length = u16::try_from(body.len()).expect("short");
            frame.extend_from_slice(&length.to_be_bytes());
            frame.extend_from_slice(&[proto, 64]);
        } else {
            let total = u16::try_from(20 + body.len()).expect("short");
            frame.extend_from_slice(&[0x08, 0x00, 0x45, 0]);
            frame.extend_from_slice(&total.to_be_bytes());
            frame.extend_from_slice(&[0, dice.one_of(&[1, 2])]);
            let place = dice.one_of(&[0, 0, 0, 0x2000, 0x2001, 1, 0x1fff, 0x3fff_u16]);
            frame.extend_from_slice(&place.to_be_bytes());
            frame.extend_from_slice(&[64, proto, 0, 0]);
        }
        frame.extend(octets(far));
        frame.extend(octets(to));
        if !v6 {
            let sum = checksum(&frame[14..34]).to_be_bytes();
            frame[24..26].copy_from_slice(&sum);
        }
        frame.extend(body);
        if dice.below(3) == 0 {
            dice.spoil(&mut frame);
        }
        if at % 16 == 0 {
            // Who has an address, and wrong answers to that.
            frame.truncate(12);
            frame.extend_from_slice(&[8, 6]);
            frame.extend(dice.bytes(40));
        }
        net.put(task, tap, &frame);
        if at % 50 == 0 {
            // A part of a packet that is sent in parts itself.
            let mut part = vec![17, 0];
            part.extend_from_slice(
                &dice
                    .one_of(&[0, 9, 0x7ff8, 0xfff8, 0xfff9_u16])
                    .to_be_bytes(),
            );
            part.extend_from_slice(&at.to_be_bytes());
            part.resize(8 + dice.below(5000), 0);
            net.send(task, apart, &part, Some(("fd08::9", 0)));
        }
        if at % 500 == 0 {
            net.wait(1);
            while net.receive(task, taking, 2048).0 >= 0 {}
            net.raw(
                task,
                nr::ACCEPT4,
                &[listening, 0, 0, so::SOCK_NONBLOCK.into()],
            );
            let mut read = FrameBuilder::new(nr::READ, 1);
            read.arg(0, tap).output(1, 4096).arg(2, 4096);
            while call(net.kernel(), task, &read).0 > 0 {}
        }
    }
    net.reaches(task, "10.8.0.1");
    net.reaches(task, "fd08::1");
}

/// Requests about the connections a namespace has, while it goes on making them.
#[test]
fn no_request_for_connections_ends_the_kernel() {
    let mut dice = Dice(0x1234_5678_9abc_def1);
    let (mut net, one, _) = joined();
    let batch = Batch::new().table(IPV4).output(IPV4, "filter");
    assert_eq!(net.batch(one, &batch), vec![]);
    let asks = net.netfilter(one);
    let out = net.socket(one, so::AF_INET, so::SOCK_DGRAM, 0);
    for round in 0..4000_u16 {
        net.send(one, out, b"data", Some(("10.1.0.2", 1 + round % 50)));
        // A tuple as it is to be, or nearly, and whatever there is besides.
        let port = (1 + round % 50).to_be_bytes();
        let ip = list(&[(1, &[10, 1, 0, 1]), (2, &[10, 1, 0, 2])]);
        let proto = dice.one_of(&[17_u8, 6, 1, 58, 132]);
        let proto = list(&[
            (1, &[proto]),
            (2, &port),
            (3, &port),
            (4, &port),
            (7, &port),
        ]);
        let tuple = list(&[(1, &ip), (2, &proto)]);
        let mut body = vec![dice.one_of(&[0, 2, 10, 7]), dice.one_of(&[0, 1]), 0, 0];
        if dice.below(4) != 0 {
            body.extend(list(&[(dice.one_of(&[1, 2]), &tuple[..])]));
        }
        body.extend(dice.attributes(2));
        dice.spoil(&mut body);
        let kind = u16::try_from(dice.below(8)).expect("small");
        let flags = dice.one_of(&[1, 5, 0x301, 0x305]);
        net.send(one, asks, &message(1 << 8 | kind, flags, 1, &body), None);
        net.answers(one, asks);
    }
}
