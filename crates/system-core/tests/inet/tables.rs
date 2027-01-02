//! Rules as `iptables` of today puts them into nftables: the modules it has for what a packet
//! is and for what is done with it, whole.

use super::nft::{Batch, IPV4, expression};
use super::*;

/// A module with its revision and its structure, as the expression `name`.
fn module(name: &str, of: &str, revision: u32, info: &[u8]) -> Vec<u8> {
    let of = format!("{of}\0");
    let revision = revision.to_be_bytes();
    expression(name, &[(1, of.as_bytes()), (2, &revision), (3, info)])
}

/// What `-p udp --dport` is made of.
fn to_port(port: u16) -> Vec<u8> {
    let mut info = Vec::new();
    for word in [0, 0xffff, port, port, 0] {
        info.extend_from_slice(&word.to_le_bytes());
    }
    info.resize(16, 0);
    info
}

/// `-j REDIRECT --to-ports`, with the range of IPv4.
fn redirect(port: u16) -> Vec<u8> {
    let mut info = vec![1, 0, 0, 0, 2, 0, 0, 0];
    info.resize(16, 0);
    info.extend_from_slice(&[port.to_be_bytes(), port.to_be_bytes()].concat());
    info.resize(24, 0);
    info
}

#[test]
fn a_rule_of_iptables_refuses_the_port_it_names_and_no_other() {
    let mut net = Net::new();
    let task = net.stranger();
    let rule = [
        module("match", "udp", 0, &to_port(53)),
        module("target", "REJECT", 0, &[3, 0, 0, 0, 0, 0, 0, 0]),
    ];
    let batch = (Batch::new().table(IPV4).output(IPV4, "filter")).rule(IPV4, "c", &rule);
    assert_eq!(net.batch(task, &batch), []);
    for (port, taken) in [(53, false), (54, true)] {
        let server = net.socket(task, so::AF_INET, so::SOCK_DGRAM, 0);
        assert_eq!(net.named(task, nr::BIND, server, "127.0.0.1", port), 0);
        let client = net.socket(task, so::AF_INET, so::SOCK_DGRAM, 0);
        net.send(task, client, b"who", Some(("127.0.0.1", port)));
        let came = net.receive(task, server, 9).0;
        assert_eq!(came, if taken { 3 } else { errno(Errno::EAGAIN) }, "{port}");
    }
}

#[test]
fn a_rule_of_iptables_sends_a_datagram_to_another_port() {
    let mut net = Net::new();
    let task = net.stranger();
    let rule = [
        module("match", "udp", 0, &to_port(53)),
        module("target", "REDIRECT", 0, &redirect(5353)),
    ];
    let batch = (Batch::new().table(IPV4).output(IPV4, "nat")).rule(IPV4, "c", &rule);
    assert_eq!(net.batch(task, &batch), []);
    let server = net.socket(task, so::AF_INET, so::SOCK_DGRAM, 0);
    assert_eq!(net.named(task, nr::BIND, server, "127.0.0.1", 5353), 0);
    let client = net.socket(task, so::AF_INET, so::SOCK_DGRAM, 0);
    assert_eq!(net.send(task, client, b"who", Some(("127.0.0.1", 53))), 3);
    assert_eq!(net.receive(task, server, 9).1, b"who");
}

#[test]
fn a_module_there_is_not_and_a_structure_of_another_size_are_refused() {
    let mut net = Net::new();
    let task = net.stranger();
    let cases = [
        (module("match", "set", 4, &[0; 40]), Errno::ENOENT),
        (module("match", "udp", 7, &[0; 16]), Errno::ENOENT),
        (module("match", "udp", 0, &[0; 8]), Errno::EINVAL),
        (module("target", "udp", 0, &[0; 16]), Errno::ENOENT),
    ];
    for (one, wrong) in cases {
        let batch = (Batch::new().table(IPV4).output(IPV4, "filter")).rule(IPV4, "c", &[one]);
        assert_eq!(net.batch(task, &batch), [(3, errno(wrong))]);
    }
    // Translating has its place in a chain of its kind.
    let rule = [module("target", "REDIRECT", 0, &redirect(1))];
    let batch = (Batch::new().table(IPV4).output(IPV4, "filter")).rule(IPV4, "c", &rule);
    assert_ne!(net.batch(task, &batch), []);
}

/// Asks for connections, and gives the kinds and attributes of what is answered.
fn conntrack(
    net: &mut Net,
    task: TaskId,
    kind: u16,
    flags: u16,
    all: &[u8],
) -> Vec<(u16, Vec<u8>)> {
    let fd = net.netfilter(task);
    let body = [&[2, 0, 0, 0], all].concat();
    let sent = nft::message(1 << 8 | kind, 1 | flags, 7, &body);
    assert_eq!(net.send(task, fd, &sent, None), len(sent.len()));
    let answers = net.answers(task, fd);
    net.raw(task, nr::CLOSE, &[fd]);
    answers
        .into_iter()
        .map(|(kind, _, body)| (kind, body))
        .collect()
}

#[test]
fn connections_are_read_and_ended_one_by_one_or_all_at_once() {
    const GET: u16 = 1;
    const DELETE: u16 = 2;
    const DUMP: u16 = 0x300;
    const ACK: u16 = 4;
    let (mut net, one, _) = joined();
    let batch = Batch::new().table(nft::IPV4).output(nft::IPV4, "filter");
    assert_eq!(net.batch(one, &batch), vec![]);
    let fd = net.socket(one, so::AF_INET, so::SOCK_DGRAM, 0);
    assert_eq!(net.named(one, nr::BIND, fd, "10.1.0.1", 4000), 0);
    for port in [5000, 5001, 5002] {
        assert_eq!(net.send(one, fd, b"data", Some(("10.1.0.2", port))), 4);
    }
    let mut all = conntrack(&mut net, one, GET, DUMP | ACK, &[]);
    assert_eq!(
        all.pop().map(|(kind, _)| kind),
        Some(3),
        "its end, and no more"
    );
    assert_eq!(all.len(), 3);
    assert!(
        all.iter()
            .all(|(kind, body)| *kind == 1 << 8 && body[0] == 2)
    );
    // What `conntrack` and Docker send to end one is what they were told of it.
    let ip = [(1, &[10, 1, 0, 1][..]), (2, &[10, 1, 0, 2])];
    let ports = [
        (1, &[17][..]),
        (2, &4000_u16.to_be_bytes()),
        (3, &5001_u16.to_be_bytes()),
    ];
    let tuple = nft::list(&[(1, &nft::list(&ip)), (2, &nft::list(&ports))]);
    let begins = nft::list(&[(0x8001, &tuple[..])]);
    let named = (all.iter())
        .position(|(_, body)| (body.windows(2)).any(|two| two == 5001_u16.to_be_bytes()));
    let named = all[named.expect("it is one of them")].1[4..].to_vec();
    assert_eq!(conntrack(&mut net, one, GET, 0, &begins)[0].1[4..], named);
    let code = |answers: &[(u16, Vec<u8>)]| {
        let [(2, body)] = answers else {
            panic!("{answers:?}")
        };
        i64::from(i32::from_le_bytes(body[..4].try_into().expect("four")))
    };
    assert_eq!(code(&conntrack(&mut net, one, DELETE, ACK, &named)), 0);
    assert_eq!(
        code(&conntrack(&mut net, one, DELETE, ACK, &named)),
        errno(Errno::ENOENT)
    );
    assert_eq!(
        code(&conntrack(&mut net, one, GET, 0, &begins)),
        errno(Errno::ENOENT)
    );
    assert_eq!(
        code(&conntrack(&mut net, one, GET, 0, &[])),
        errno(Errno::EINVAL)
    );
    assert_eq!(conntrack(&mut net, one, GET, DUMP, &[]).len(), 3);
    assert_eq!(code(&conntrack(&mut net, one, DELETE, ACK, &[])), 0);
    assert_eq!(conntrack(&mut net, one, GET, DUMP, &[]).len(), 1);
    // What goes on begins anew.
    assert_eq!(net.send(one, fd, b"data", Some(("10.1.0.2", 5001))), 4);
    assert_eq!(conntrack(&mut net, one, GET, DUMP, &[]).len(), 2);
}

#[test]
fn one_datagram_does_not_go_through_all_connections_without_end() {
    let (mut net, one, _) = joined();
    let batch = Batch::new().table(nft::IPV4).output(nft::IPV4, "filter");
    assert_eq!(net.batch(one, &batch), vec![]);
    let fd = net.socket(one, so::AF_INET, so::SOCK_DGRAM, 0);
    for port in 1..=2000 {
        assert_eq!(net.send(one, fd, b"data", Some(("10.1.0.2", port))), 4);
    }
    // Each is to end those with a mark that none has.
    let asks = net.netfilter(one);
    let mark = nft::list(&[(8, &7_u32.to_be_bytes())]);
    let body = [&[2, 1, 0, 0][..], &mark].concat();
    let sent: Vec<u8> = (0..3000)
        .flat_map(|seq| nft::message(1 << 8 | 2, 1, seq, &body))
        .collect();
    assert_eq!(net.send(one, asks, &sent, None), len(sent.len()));
    let refused = net.answers(one, asks);
    assert_eq!(refused.len(), 1000, "after the first 2000");
    assert!(
        refused
            .iter()
            .all(|(_, _, body)| body[..4] == (-12_i32).to_le_bytes())
    );
}
