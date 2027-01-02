//! A child made with `CLONE_VFORK`, for which its parent waits until the child has run another
//! program or ended.
//!
//! Linux has the two share the memory until then (`CLONE_VM`). Here each has its own, and the
//! runner of the child gives that of the parent what the child changed before the parent goes
//! on, which nobody can tell apart: of the two only the child runs in between.

use super::{CallResult, Cx, Stop};
use crate::abi::Errno;
use crate::task::Pid;
use crate::wait::WaitKey;

/// The bytes a child may give at a time, which is what the kernel keeps for it.
const GIVEN_MAX: usize = 256 << 10;

/// What a child made with `CLONE_VFORK` has for its parent.
#[derive(Debug)]
pub(crate) struct Lent {
    /// Who waits.
    pub(crate) by: Pid,
    /// What it has not taken yet.
    given: Vec<u8>,
}

impl Lent {
    pub(crate) fn new(by: Pid) -> Self {
        Self {
            by,
            given: Vec::new(),
        }
    }
}

impl Cx<'_> {
    /// `nuriteo_vfork_give`.
    pub(super) fn vfork_give(&mut self, data: &[u8]) -> CallResult {
        if data.len() > GIVEN_MAX {
            return Err(Errno::EINVAL.into());
        }
        let pid = self.pid;
        let Some(lent) = self.proc_mut().lent.as_mut() else {
            return Ok(0);
        };
        if !lent.given.is_empty() {
            return Err(Stop::Block(vec![WaitKey::Lent(pid)]));
        }
        if !data.is_empty() {
            lent.given = data.to_vec();
            self.woken.push(WaitKey::Lent(pid));
        }
        Ok(0)
    }

    /// `nuriteo_vfork_wait`.
    pub(super) fn vfork_wait(&mut self, child: Pid, out: &mut [u8]) -> CallResult {
        let me = self.pid;
        let lent = self.tasks.get_mut(child).and_then(|it| it.lent.as_mut());
        let Some(lent) = lent.filter(|lent| lent.by == me) else {
            let task = self.task;
            self.sys().vfork_done(task, child);
            return Ok(0);
        };
        if lent.given.is_empty() {
            if self.tasks.trace.has_mail(self.task) {
                return Err(Errno::EINTR.into());
            }
            let keys = vec![WaitKey::Lent(child), WaitKey::Signal(self.task)];
            return Err(Stop::Block(keys));
        }
        let length = lent.given.len().min(out.len());
        out[..length].copy_from_slice(&lent.given[..length]);
        lent.given.drain(..length);
        self.woken.push(WaitKey::Lent(child));
        Ok(i64::try_from(length).unwrap_or(i64::MAX))
    }
}
