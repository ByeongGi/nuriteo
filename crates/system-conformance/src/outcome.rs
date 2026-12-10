//! Raw results of running a script, and their byte encoding between processes.

use std::collections::BTreeMap;

use crate::script::TaskLabel;

/// The raw result of one step.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outcome {
    /// Return value; negative values are `-errno`.
    pub ret: i64,
    /// The output buffer after the call, empty when the call had none.
    pub out: Vec<u8>,
    /// When the call returned compared with what the step expected.
    pub timing: Timing,
}

/// When a call returned, judged against its step's expectation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Timing {
    /// The call returned when the step expected it to.
    AsExpected,
    /// A step expected to block returned before the step that should release it.
    Early,
    /// The call did not return within the runner's limit and was interrupted.
    Stuck,
    /// The process making the call exited before the call returned, or had exited already.
    Exited,
}

impl Timing {
    fn code(self) -> u8 {
        match self {
            Self::AsExpected => 0,
            Self::Early => 1,
            Self::Stuck => 2,
            Self::Exited => 3,
        }
    }

    fn from_code(code: u8) -> Option<Self> {
        Some(match code {
            0 => Self::AsExpected,
            1 => Self::Early,
            2 => Self::Stuck,
            3 => Self::Exited,
            _ => return None,
        })
    }
}

/// The results of one script run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Run {
    /// Absolute path of the scratch directory the script ran in.
    pub root: Vec<u8>,
    /// User id the runner created files as.
    pub uid: u32,
    /// Group id the runner created files as.
    pub gid: u32,
    /// The process and thread id each label ran as.
    pub ids: Ids,
    /// One outcome per step.
    pub outcomes: Vec<Outcome>,
}

/// The process and thread id of one label.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LabelId {
    /// The pid of the label's process.
    pub pid: i64,
    /// The label's thread id.
    pub tid: i64,
}

/// The ids every label of a run had, so pid-valued results compare by label.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Ids(BTreeMap<TaskLabel, LabelId>);

impl Ids {
    /// Records the ids of `label`.
    pub fn insert(&mut self, label: TaskLabel, pid: i64, tid: i64) {
        self.0.insert(label, LabelId { pid, tid });
    }

    /// The ids of `label`, if it has run.
    #[must_use]
    pub fn get(&self, label: TaskLabel) -> Option<LabelId> {
        self.0.get(&label).copied()
    }

    /// Names a pid or thread id: `0`, the label with that thread id, the lowest label of the
    /// process with that pid, or `other` for processes outside the script.
    #[must_use]
    pub fn name(&self, raw: i64) -> String {
        if raw == 0 {
            return "0".to_string();
        }
        self.0
            .iter()
            .find(|(_, id)| id.tid == raw)
            .or_else(|| self.0.iter().find(|(_, id)| id.pid == raw))
            .map_or_else(|| "other".to_string(), |(label, _)| format!("L{}", label.0))
    }
}

impl Run {
    /// Encodes the run as length-prefixed little-endian fields.
    #[must_use]
    pub fn encode(&self) -> Vec<u8> {
        let mut bytes = Vec::new();
        put_bytes(&mut bytes, &self.root);
        bytes.extend_from_slice(&self.uid.to_le_bytes());
        bytes.extend_from_slice(&self.gid.to_le_bytes());
        put_len(&mut bytes, self.ids.0.len());
        for (label, id) in &self.ids.0 {
            bytes.push(label.0);
            bytes.extend_from_slice(&id.pid.to_le_bytes());
            bytes.extend_from_slice(&id.tid.to_le_bytes());
        }
        for outcome in &self.outcomes {
            bytes.extend_from_slice(&outcome.ret.to_le_bytes());
            bytes.push(outcome.timing.code());
            put_bytes(&mut bytes, &outcome.out);
        }
        bytes
    }

    /// Decodes a run produced by [`Run::encode`].
    #[must_use]
    pub fn decode(bytes: &[u8]) -> Option<Self> {
        let mut rest = bytes;
        let root = take_bytes(&mut rest)?;
        let uid = u32::from_le_bytes(take(&mut rest, 4)?.try_into().ok()?);
        let gid = u32::from_le_bytes(take(&mut rest, 4)?.try_into().ok()?);
        let mut ids = Ids::default();
        for _ in 0..take_len(&mut rest)? {
            let label = TaskLabel(take(&mut rest, 1)?[0]);
            let pid = i64::from_le_bytes(take(&mut rest, 8)?.try_into().ok()?);
            let tid = i64::from_le_bytes(take(&mut rest, 8)?.try_into().ok()?);
            ids.insert(label, pid, tid);
        }
        let mut outcomes = Vec::new();
        while !rest.is_empty() {
            let ret = i64::from_le_bytes(take(&mut rest, 8)?.try_into().ok()?);
            let timing = Timing::from_code(take(&mut rest, 1)?[0])?;
            let out = take_bytes(&mut rest)?;
            outcomes.push(Outcome { ret, out, timing });
        }
        Some(Self {
            root,
            uid,
            gid,
            ids,
            outcomes,
        })
    }
}

fn put_len(out: &mut Vec<u8>, len: usize) {
    out.extend_from_slice(
        &u32::try_from(len)
            .expect("lengths fit in u32")
            .to_le_bytes(),
    );
}

fn put_bytes(out: &mut Vec<u8>, bytes: &[u8]) {
    put_len(out, bytes.len());
    out.extend_from_slice(bytes);
}

fn take_len(rest: &mut &[u8]) -> Option<usize> {
    usize::try_from(u32::from_le_bytes(take(rest, 4)?.try_into().ok()?)).ok()
}

fn take<'a>(rest: &mut &'a [u8], len: usize) -> Option<&'a [u8]> {
    let (head, tail) = rest.split_at_checked(len)?;
    *rest = tail;
    Some(head)
}

fn take_bytes(rest: &mut &[u8]) -> Option<Vec<u8>> {
    let len = take_len(rest)?;
    Some(take(rest, len)?.to_vec())
}
