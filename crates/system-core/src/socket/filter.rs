//! The filter of a socket: a program that reads what came for the socket and says how much of it
//! the socket gets. That of `SO_ATTACH_FILTER` is classic BPF, whose instructions are those of
//! [`crate::task::seccomp`], and those that read a packet; that of `SO_ATTACH_BPF` is eBPF.

use std::rc::Rc;

use crate::abi::Errno;
use crate::task::seccomp::{Insn, Reads, check, read, run};

#[derive(Debug, Clone)]
pub(crate) enum Reader {
    Classic(Rc<Filter>),
    Extended(Rc<crate::bpf::Program>),
}

#[derive(Debug)]
pub(crate) struct Filter(Vec<Insn>);

impl Filter {
    /// Reads and checks a program of `struct sock_filter`.
    pub(crate) fn new(bytes: &[u8]) -> Result<Self, Errno> {
        let program = read(bytes)?;
        check(&program, Reads::Packet)?;
        Ok(Self(program))
    }

    /// How many bytes of `packet` the socket gets, or `None` for nothing of it.
    pub(crate) fn kept(&self, packet: &[u8]) -> Option<usize> {
        let most = run(&self.0, packet, Reads::Packet);
        (most != 0).then(|| {
            packet
                .len()
                .min(usize::try_from(most).unwrap_or(usize::MAX))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn filter(insns: &[(u16, u8, u8, u32)]) -> Result<Filter, Errno> {
        let bytes: Vec<u8> = insns
            .iter()
            .flat_map(|(code, jt, jf, k)| {
                let [a, b] = code.to_le_bytes();
                let [c, d, e, f] = k.to_le_bytes();
                [a, b, *jt, *jf, c, d, e, f]
            })
            .collect();
        Filter::new(&bytes)
    }

    #[test]
    fn a_filter_reads_a_packet_and_cuts_it() {
        // Of an IPv4 packet the header's length goes to X, and two bytes after it to A.
        let filter = filter(&[
            (0xb1, 0, 0, 0),
            (0x48, 0, 0, 2),
            (0x15, 0, 1, 0x0102),
            (0x06, 0, 0, 22),
            (0x06, 0, 0, 0),
        ])
        .expect("a filter");
        let mut packet = vec![0; 30];
        packet[0] = 0x45;
        assert_eq!(filter.kept(&packet), None);
        packet[22..24].copy_from_slice(&[1, 2]);
        assert_eq!(filter.kept(&packet), Some(22));
        // One that reads past the end takes nothing.
        assert_eq!(filter.kept(&[0x45; 21]), None);
    }

    #[test]
    fn what_linux_keeps_beside_a_packet_is_not_there() {
        let refused = filter(&[(0x28, 0, 0, 0xffff_f000), (0x16, 0, 0, 0)]);
        assert_eq!(refused.err(), Some(Errno::EINVAL));
    }
}
