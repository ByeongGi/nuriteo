//! CPU time as the kernel sees it: a thread runs except while a call of its is parked in the
//! sync slot, where its runner waits for the reply.

use crate::abi::Timespec;
use crate::time::{add, remaining};

/// The CPU time of one thread.
#[derive(Debug, Clone, Copy)]
pub(crate) struct CpuClock {
    /// Time run before the current stretch.
    banked: Timespec,
    /// Start of the current running stretch; `None` while parked.
    running_since: Option<Timespec>,
    /// Times the thread parked, which Linux counts as voluntary context switches.
    pub(crate) parks: u64,
}

impl CpuClock {
    pub(crate) fn started(now: Timespec) -> Self {
        Self {
            banked: Timespec::default(),
            running_since: Some(now),
            parks: 0,
        }
    }

    pub(crate) fn park(&mut self, now: Timespec) {
        if let Some(since) = self.running_since.take() {
            self.banked = add(self.banked, remaining(now, since));
            self.parks += 1;
        }
    }

    pub(crate) fn resume(&mut self, now: Timespec) {
        self.running_since.get_or_insert(now);
    }

    pub(crate) fn is_parked(&self) -> bool {
        self.running_since.is_none()
    }

    /// Time run up to `now`.
    pub(crate) fn used(&self, now: Timespec) -> Timespec {
        self.running_since
            .map_or(self.banked, |since| add(self.banked, remaining(now, since)))
    }
}
