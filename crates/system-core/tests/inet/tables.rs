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
