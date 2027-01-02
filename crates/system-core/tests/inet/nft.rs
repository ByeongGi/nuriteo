//! Requests to nftables, as `nft` makes them.

use super::{Net, TaskId, attribute, errno, len, so};
use system_core::abi::Errno;

pub const NEWTABLE: u16 = 0;
pub const NEWCHAIN: u16 = 3;
pub const NEWRULE: u16 = 6;
pub const NEWSET: u16 = 9;
pub const NEWSETELEM: u16 = 12;

pub const INET: u8 = 1;
pub const IPV4: u8 = 2;

/// `NF_INET_LOCAL_OUT`.
pub const OUTPUT: u32 = 3;

const NETLINK_NETFILTER: i64 = 12;

/// Attributes one after the other.
pub fn list(all: &[(u16, &[u8])]) -> Vec<u8> {
    let mut out = Vec::new();
    for (kind, value) in all {
        attribute(&mut out, *kind, value);
    }
    out
}

/// A message with a header of netlink; `seq` tells its answer.
pub fn message(kind: u16, flags: u16, seq: u32, body: &[u8]) -> Vec<u8> {
    let length = u32::try_from(16 + body.len()).expect("short");
    let mut out = length.to_le_bytes().to_vec();
    out.extend_from_slice(&kind.to_le_bytes());
    out.extend_from_slice(&flags.to_le_bytes());
    out.extend_from_slice(&seq.to_le_bytes());
    out.extend_from_slice(&[0; 4]);
    out.extend_from_slice(body);
    out.resize(out.len().next_multiple_of(4), 0);
    out
}

/// A batch, in one datagram.
pub struct Batch {
    bytes: Vec<u8>,
    seq: u32,
}

impl Batch {
    pub fn new() -> Self {
        Self {
            bytes: message(0x10, 1, 0, &[0, 0, 0, 10]),
            seq: 0,
        }
    }

    /// Adds a request that is to be acknowledged. The first has the number 1.
    pub fn ask(mut self, kind: u16, family: u8, all: &[(u16, &[u8])]) -> Self {
        self.seq += 1;
        let mut body = vec![family, 0, 0, 0];
        body.extend(list(all));
        // `NLM_F_REQUEST`, `NLM_F_ACK`, `NLM_F_CREATE` and `NLM_F_APPEND`.
        let one = message(10 << 8 | kind, 0xc05, self.seq, &body);
        self.bytes.extend(one);
        self
    }

    pub fn table(self, family: u8) -> Self {
        self.ask(NEWTABLE, family, &[(1, b"t\0")])
    }

    pub fn chain(self, family: u8, name: &str) -> Self {
        let name = format!("{name}\0");
        self.ask(NEWCHAIN, family, &[(1, b"t\0"), (3, name.as_bytes())])
    }

    /// The chain `c` at the hook of what the namespace sends.
    pub fn output(self, family: u8, kind: &str) -> Self {
        let hook = list(&[(1, &OUTPUT.to_be_bytes()), (2, &[0; 4])]);
        let kind = format!("{kind}\0");
        let all: [(u16, &[u8]); 4] = [(1, b"t\0"), (3, b"c\0"), (4, &hook), (7, kind.as_bytes())];
        self.ask(NEWCHAIN, family, &all)
    }

    pub fn rule(self, family: u8, chain: &str, expressions: &[Vec<u8>]) -> Self {
        let chain = format!("{chain}\0");
        let all = expressions.iter().flat_map(|one| list(&[(1, one)]));
        let all: Vec<u8> = all.collect();
        let all: [(u16, &[u8]); 3] = [(1, b"t\0"), (2, chain.as_bytes()), (4, &all)];
        self.ask(NEWRULE, family, &all)
    }

    /// The set `s`, with more attributes.
    pub fn set(self, family: u8, flags: u32, key: u32, more: &[(u16, &[u8])]) -> Self {
        let (flags, key) = (flags.to_be_bytes(), key.to_be_bytes());
        let mut all: Vec<(u16, &[u8])> = vec![(1, b"t\0"), (2, b"s\0"), (3, &flags), (5, &key)];
        all.extend_from_slice(more);
        self.ask(NEWSET, family, &all)
    }

    pub fn bytes(&self) -> Vec<u8> {
        let mut all = self.bytes.clone();
        all.extend(message(0x11, 1, self.seq + 1, &[0, 0, 0, 10]));
        all
    }
}

pub fn expression(name: &str, data: &[(u16, &[u8])]) -> Vec<u8> {
    let name = format!("{name}\0");
    list(&[(1, name.as_bytes()), (2, &list(data))])
}

/// Goes to a chain and comes back.
pub fn jump(chain: &str) -> Vec<u8> {
    let chain = format!("{chain}\0");
    let verdict = list(&[(1, &(-3_i32).to_be_bytes()), (2, chain.as_bytes())]);
    let data = list(&[(2, &verdict)]);
    expression("immediate", &[(1, &[0; 4]), (2, &data)])
}

/// Looks up what is from the register `from` on in the set `s`.
pub fn lookup(from: u32) -> Vec<u8> {
    expression("lookup", &[(1, b"s\0"), (2, &from.to_be_bytes())])
}

impl Net {
    pub fn netfilter(&mut self, task: TaskId) -> i64 {
        let fd = self.socket(task, so::AF_NETLINK, so::SOCK_RAW, NETLINK_NETFILTER);
        assert!(fd >= 0, "{fd}");
        fd
    }

    /// Everything a socket of netlink has to read: type, number and body of each message.
    pub fn answers(&mut self, task: TaskId, fd: i64) -> Vec<(u16, u32, Vec<u8>)> {
        let mut all = Vec::new();
        loop {
            let (count, got) = self.receive(task, fd, 1 << 17);
            if count == errno(Errno::EAGAIN) {
                return all;
            }
            assert!(count > 0, "{count}");
            let mut rest = &got[..];
            while rest.len() >= 16 {
                let word = |at: usize| u32::from_le_bytes(rest[at..at + 4].try_into().expect("4"));
                let length = usize::try_from(word(0)).expect("small");
                let kind = u16::from_le_bytes([rest[4], rest[5]]);
                all.push((kind, word(8), rest[16..length].to_vec()));
                rest = &rest[length.next_multiple_of(4).min(rest.len())..];
            }
        }
    }

    /// Sends a batch and gives the errors that came, with the number of what they are of.
    pub fn batch(&mut self, task: TaskId, batch: &Batch) -> Vec<(u32, i64)> {
        let fd = self.netfilter(task);
        let bytes = batch.bytes();
        assert_eq!(self.send(task, fd, &bytes, None), len(bytes.len()));
        let answers = self.answers(task, fd);
        self.raw(task, super::nr::CLOSE, &[fd]);
        let errors = answers.iter().filter(|(kind, ..)| *kind == 2);
        errors
            .map(|(_, seq, body)| {
                let code = i32::from_le_bytes(body[..4].try_into().expect("four"));
                (*seq, i64::from(code))
            })
            .filter(|(_, code)| *code != 0)
            .collect()
    }
}
