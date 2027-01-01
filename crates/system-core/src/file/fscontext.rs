//! What `fsopen` and `fspick` open: a filesystem that is being made, or changed.

use std::collections::VecDeque;

use crate::vfs::{MountId, Vnode};

/// What a filesystem is asked to be: by the arguments of `mount`, or by what `fsconfig` set.
#[derive(Debug, Clone, Default)]
pub(crate) struct Asked {
    pub(crate) fstype: Vec<u8>,
    pub(crate) source: Option<Vec<u8>>,
    /// The options, each a name and what follows `=`.
    pub(crate) options: Vec<(Vec<u8>, Vec<u8>)>,
    pub(crate) read_only: bool,
}

/// How far a filesystem is.
#[derive(Debug, Clone, Copy)]
pub(crate) enum Phase {
    /// Its parameters are told.
    Asking,
    /// It was made, and has a mount in no place.
    Made(MountId),
    /// It was there: the root of a mount of it, which is held.
    Picked(Vnode),
    /// It was mounted, or could not be made.
    Done,
}

#[derive(Debug)]
pub(crate) struct FsContext {
    pub(crate) asked: Asked,
    pub(crate) phase: Phase,
    /// What went wrong, in words, for who reads the descriptor.
    pub(crate) messages: VecDeque<String>,
}

impl FsContext {
    pub(crate) fn new(asked: Asked, phase: Phase) -> Self {
        Self {
            asked,
            phase,
            messages: VecDeque::new(),
        }
    }

    /// Notes why a parameter is not taken, and says so with `EINVAL`.
    pub(crate) fn refuse(&mut self, why: &str) -> crate::abi::Errno {
        /// How many messages Linux keeps.
        const KEPT: usize = 8;
        if self.messages.len() == KEPT {
            self.messages.pop_front();
        }
        let name = String::from_utf8_lossy(&self.asked.fstype).into_owned();
        self.messages.push_back(format!("e {name}: {why}"));
        crate::abi::Errno::EINVAL
    }
}
