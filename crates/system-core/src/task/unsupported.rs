//! What programs asked for that the kernel does not have: a count by process of the system
//! calls, `ioctl` requests and `prctl` options that were refused as unknown, with the arguments
//! of the last time. `/proc/unsupported` reads it, so that what a program misses is seen there
//! and not guessed from how it fails.

use std::collections::BTreeMap;
use std::fmt::Write as _;

use crate::abi::syscall_info;

/// The entries kept; what comes after is only counted.
const MOST: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Kind {
    Syscall,
    Ioctl,
    Fcntl,
    Prctl,
}

impl Kind {
    pub(crate) fn from_raw(raw: u32) -> Option<Self> {
        [Self::Syscall, Self::Ioctl, Self::Fcntl, Self::Prctl]
            .into_iter()
            .find(|kind| *kind as u32 == raw)
    }

    fn name(self) -> &'static str {
        match self {
            Self::Syscall => "syscall",
            Self::Ioctl => "ioctl",
            Self::Fcntl => "fcntl",
            Self::Prctl => "prctl",
        }
    }
}

#[derive(Debug)]
struct Entry {
    comm: Vec<u8>,
    count: u64,
    args: [u64; 6],
}

#[derive(Debug, Default)]
pub(crate) struct Log {
    entries: BTreeMap<(u32, Kind, u64), Entry>,
    /// Refusals that found the log full.
    dropped: u64,
}

impl Log {
    /// Counts one refusal of `number` to process `pid`, whose program is `comm`.
    pub(crate) fn note(&mut self, pid: u32, comm: &[u8], kind: Kind, number: u64, args: [u64; 6]) {
        let full = self.entries.len() >= MOST;
        match self.entries.get_mut(&(pid, kind, number)) {
            Some(entry) => {
                entry.count += 1;
                entry.args = args;
                // A pid that execs is another program from then on.
                comm.clone_into(&mut entry.comm);
            }
            None if full => self.dropped += 1,
            None => {
                let entry = Entry {
                    comm: comm.to_vec(),
                    count: 1,
                    args,
                };
                self.entries.insert((pid, kind, number), entry);
            }
        }
    }

    /// One line a refusal: the pid, the program, the kind, the number, the name of a system
    /// call or `-`, the count, and the six arguments of the last time.
    pub(crate) fn render(&self) -> Vec<u8> {
        let mut text = String::new();
        for ((pid, kind, number), entry) in &self.entries {
            let comm: String = String::from_utf8_lossy(&entry.comm)
                .chars()
                .map(|c| if c.is_whitespace() { '_' } else { c })
                .collect();
            let name = match kind {
                Kind::Syscall => u32::try_from(*number)
                    .ok()
                    .and_then(syscall_info)
                    .map_or("-", |info| info.name),
                Kind::Ioctl | Kind::Fcntl | Kind::Prctl => "-",
            };
            let number = match kind {
                Kind::Ioctl => format!("{number:#x}"),
                Kind::Syscall | Kind::Fcntl | Kind::Prctl => number.to_string(),
            };
            let _ = write!(
                text,
                "{pid} {comm} {} {number} {name} {}",
                kind.name(),
                entry.count
            );
            for arg in entry.args {
                let _ = write!(text, " {arg:#x}");
            }
            text.push('\n');
        }
        if self.dropped > 0 {
            let _ = writeln!(text, "# {} more were not kept", self.dropped);
        }
        text.into_bytes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::abi::nr;

    #[test]
    fn refusals_are_counted_by_process_and_number_with_the_last_arguments() {
        let mut log = Log::default();
        let bpf = u64::from(nr::BPF);
        log.note(7, b"tool", Kind::Syscall, bpf, [1, 2, 3, 0, 0, 0]);
        log.note(7, b"tool", Kind::Syscall, bpf, [5, 0, 0, 0, 0, 0]);
        log.note(7, b"my tool", Kind::Ioctl, 0x5401, [3, 0x5401, 0, 0, 0, 0]);
        log.note(9, b"other", Kind::Prctl, 99, [99, 0, 0, 0, 0, 0]);
        assert_eq!(
            String::from_utf8(log.render()).expect("text"),
            format!(
                "7 tool syscall {bpf} bpf 2 0x5 0x0 0x0 0x0 0x0 0x0\n\
                 7 my_tool ioctl 0x5401 - 1 0x3 0x5401 0x0 0x0 0x0 0x0\n\
                 9 other prctl 99 - 1 0x63 0x0 0x0 0x0 0x0 0x0\n"
            )
        );
    }

    #[test]
    fn a_full_log_counts_what_it_does_not_keep() {
        let mut log = Log::default();
        for number in 0..(MOST as u64 + 3) {
            log.note(1, b"x", Kind::Fcntl, number, [0; 6]);
        }
        log.note(1, b"x", Kind::Fcntl, 0, [0; 6]);
        let text = String::from_utf8(log.render()).expect("text");
        assert!(text.starts_with("1 x fcntl 0 - 2 "), "{}", &text[..40]);
        assert!(text.ends_with("# 3 more were not kept\n"));
    }
}
