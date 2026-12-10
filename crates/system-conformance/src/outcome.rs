//! Raw results of running a script, and their byte encoding between processes.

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
}

impl Timing {
    fn code(self) -> u8 {
        match self {
            Self::AsExpected => 0,
            Self::Early => 1,
            Self::Stuck => 2,
        }
    }

    fn from_code(code: u8) -> Option<Self> {
        Some(match code {
            0 => Self::AsExpected,
            1 => Self::Early,
            2 => Self::Stuck,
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
    /// One outcome per step.
    pub outcomes: Vec<Outcome>,
}

impl Run {
    /// Encodes the run as length-prefixed little-endian fields.
    #[must_use]
    pub fn encode(&self) -> Vec<u8> {
        let mut bytes = Vec::new();
        put_bytes(&mut bytes, &self.root);
        bytes.extend_from_slice(&self.uid.to_le_bytes());
        bytes.extend_from_slice(&self.gid.to_le_bytes());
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
            outcomes,
        })
    }
}

fn put_bytes(out: &mut Vec<u8>, bytes: &[u8]) {
    out.extend_from_slice(
        &u32::try_from(bytes.len())
            .expect("buffers fit in u32")
            .to_le_bytes(),
    );
    out.extend_from_slice(bytes);
}

fn take<'a>(rest: &mut &'a [u8], len: usize) -> Option<&'a [u8]> {
    let (head, tail) = rest.split_at_checked(len)?;
    *rest = tail;
    Some(head)
}

fn take_bytes(rest: &mut &[u8]) -> Option<Vec<u8>> {
    let len = usize::try_from(u32::from_le_bytes(take(rest, 4)?.try_into().ok()?)).ok()?;
    Some(take(rest, len)?.to_vec())
}
