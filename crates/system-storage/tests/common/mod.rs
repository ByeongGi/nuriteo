#![allow(dead_code, missing_docs)]

use std::collections::BTreeMap;
use std::fmt::Write as _;

use system_storage::{Device, DeviceError, FileKind, FileStore, Ino, crc32c};

/// A small deterministic generator (SplitMix64).
#[derive(Debug, Clone)]
pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Self {
        Self(seed ^ 0x9E37_79B9_7F4A_7C15)
    }
    pub fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    pub fn below(&mut self, n: usize) -> usize {
        usize::try_from(self.next() % n as u64).expect("fits")
    }
    pub fn chance(&mut self, percent: u64) -> bool {
        self.next() % 100 < percent
    }
    pub fn bytes(&mut self, n: usize) -> Vec<u8> {
        (0..n).map(|_| self.next().to_le_bytes()[0]).collect()
    }
}

/// One state-changing device call, as the simulated device recorded it.
#[derive(Debug, Clone)]
pub enum DevOp {
    Write {
        file: String,
        off: u64,
        data: Vec<u8>,
    },
    Truncate {
        file: String,
        len: u64,
    },
    Flush {
        file: String,
    },
    Remove {
        file: String,
    },
}

impl DevOp {
    pub fn file(&self) -> &str {
        match self {
            Self::Write { file, .. }
            | Self::Truncate { file, .. }
            | Self::Flush { file }
            | Self::Remove { file } => file,
        }
    }
}

/// A file as a crash sees it: bytes durable since the last flush, plus writes and truncates
/// issued after it, any prefix of which may survive.
#[derive(Debug, Clone, Default)]
struct SimFile {
    durable: Option<Vec<u8>>,
    pending: Vec<DevOp>,
}

fn apply(content: &mut Option<Vec<u8>>, op: &DevOp) {
    match op {
        DevOp::Write { off, data, .. } => {
            let file = content.get_or_insert_with(Vec::new);
            let start = usize::try_from(*off).expect("small");
            if file.len() < start + data.len() {
                file.resize(start + data.len(), 0);
            }
            file[start..start + data.len()].copy_from_slice(data);
        }
        DevOp::Truncate { len, .. } => {
            content
                .get_or_insert_with(Vec::new)
                .resize(usize::try_from(*len).expect("small"), 0);
        }
        DevOp::Flush { .. } | DevOp::Remove { .. } => unreachable!("not pending"),
    }
}

/// How unflushed bytes fare in a crash.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Survival {
    /// Every unflushed write and truncate is lost.
    Lose,
    /// Every unflushed write and truncate survives (the P2 experiment's pack files).
    Keep,
    /// Per file, a random prefix survives and the next write lands partly, in 8-byte pieces.
    Torn(u64),
    /// Per file, a random prefix survives and the next write is cut at a random byte.
    Prefix(u64),
}

/// A device that records every state-changing call and can show itself as a crash would leave it.
#[derive(Debug, Clone, Default)]
pub struct SimDevice {
    files: BTreeMap<String, SimFile>,
    pub trace: Vec<DevOp>,
    /// When set, the call at this trace index fails and so does every later one.
    pub fail_at: Option<usize>,
}

impl SimDevice {
    pub fn new() -> Self {
        Self::default()
    }

    /// The device holding exactly `files`, all durable.
    pub fn from_files(files: BTreeMap<String, Vec<u8>>) -> Self {
        Self {
            files: files
                .into_iter()
                .map(|(name, bytes)| {
                    (
                        name,
                        SimFile {
                            durable: Some(bytes),
                            pending: Vec::new(),
                        },
                    )
                })
                .collect(),
            trace: Vec::new(),
            fail_at: None,
        }
    }

    fn current(&self, name: &str) -> Option<Vec<u8>> {
        let f = self.files.get(name)?;
        let mut content = f.durable.clone();
        for op in &f.pending {
            apply(&mut content, op);
        }
        content
    }

    fn record(&mut self, op: DevOp) -> Result<(), DeviceError> {
        if self.fail_at.is_some_and(|at| self.trace.len() >= at) {
            return Err(DeviceError::new(-5, "simulated crash"));
        }
        self.apply_op(op.clone());
        self.trace.push(op);
        Ok(())
    }

    fn apply_op(&mut self, op: DevOp) {
        let name = op.file().to_owned();
        match op {
            DevOp::Flush { .. } => {
                let content = self.current(&name);
                if let Some(f) = self.files.get_mut(&name) {
                    f.durable = content;
                    f.pending.clear();
                }
            }
            DevOp::Remove { .. } => {
                self.files.remove(&name);
            }
            op => self.files.entry(name).or_default().pending.push(op),
        }
    }

    /// Replays the first `upto` calls of `trace` onto an empty device, then, if `torn` is set and
    /// call `upto` is a write, issues it as a pending write too, so a crash may keep part of it.
    pub fn replayed(trace: &[DevOp], upto: usize, base: &SimDevice, torn: bool) -> SimDevice {
        let mut dev = base.clone();
        dev.trace.clear();
        for op in &trace[..upto] {
            dev.apply_op(op.clone());
        }
        if torn && let Some(op @ DevOp::Write { .. }) = trace.get(upto) {
            dev.apply_op(op.clone());
        }
        dev
    }

    /// The durable bytes of every file after a crash, with unflushed changes fared by `survival`.
    pub fn crash(&self, survival: Survival) -> BTreeMap<String, Vec<u8>> {
        let mut out = BTreeMap::new();
        let mut rng = Rng::new(match survival {
            Survival::Torn(seed) | Survival::Prefix(seed) => seed,
            Survival::Lose | Survival::Keep => 0,
        });
        for (name, f) in &self.files {
            let mut content = f.durable.clone();
            let keep = match survival {
                Survival::Lose => 0,
                Survival::Keep => f.pending.len(),
                Survival::Torn(_) | Survival::Prefix(_) => rng.below(f.pending.len() + 1),
            };
            for op in &f.pending[..keep] {
                apply(&mut content, op);
            }
            if let (Survival::Torn(_), Some(DevOp::Write { off, data, .. })) =
                (survival, f.pending.get(keep))
            {
                for (i, piece) in data.chunks(8).enumerate() {
                    if rng.chance(50) {
                        let op = DevOp::Write {
                            file: name.clone(),
                            off: off + (i * 8) as u64,
                            data: piece.to_vec(),
                        };
                        apply(&mut content, &op);
                    }
                }
            }
            if let (Survival::Prefix(_), Some(DevOp::Write { off, data, .. })) =
                (survival, f.pending.get(keep))
            {
                let cut = rng.below(data.len() + 1);
                let op = DevOp::Write {
                    file: name.clone(),
                    off: *off,
                    data: data[..cut].to_vec(),
                };
                apply(&mut content, &op);
            }
            if let Some(bytes) = content {
                out.insert(name.clone(), bytes);
            }
        }
        out
    }
}

impl Device for SimDevice {
    fn list(&mut self) -> Result<Vec<String>, DeviceError> {
        Ok(self
            .files
            .keys()
            .filter(|n| self.current(n).is_some())
            .cloned()
            .collect())
    }

    fn len(&mut self, name: &str) -> Result<Option<u64>, DeviceError> {
        Ok(self.current(name).map(|c| c.len() as u64))
    }

    fn read_at(&mut self, name: &str, off: u64, buf: &mut [u8]) -> Result<usize, DeviceError> {
        let content = self
            .current(name)
            .ok_or_else(|| DeviceError::new(-2, format!("{name} missing")))?;
        let start = usize::try_from(off).expect("small").min(content.len());
        let n = buf.len().min(content.len() - start);
        buf[..n].copy_from_slice(&content[start..start + n]);
        Ok(n)
    }

    fn write_at(&mut self, name: &str, off: u64, data: &[u8]) -> Result<(), DeviceError> {
        self.record(DevOp::Write {
            file: name.to_owned(),
            off,
            data: data.to_vec(),
        })
    }

    fn truncate(&mut self, name: &str, len: u64) -> Result<(), DeviceError> {
        self.record(DevOp::Truncate {
            file: name.to_owned(),
            len,
        })
    }

    fn flush(&mut self, name: &str) -> Result<(), DeviceError> {
        self.record(DevOp::Flush {
            file: name.to_owned(),
        })
    }

    fn remove(&mut self, name: &str) -> Result<(), DeviceError> {
        self.record(DevOp::Remove {
            file: name.to_owned(),
        })
    }
}

/// Every reachable entry with all attributes, contents by checksum, in path order: two stores
/// with equal digests hold the same tree.
pub fn digest<S: FileStore>(store: &mut S) -> String {
    let mut out = String::new();
    let mut stack = vec![(Ino::ROOT, String::from("/"))];
    let mut lines = Vec::new();
    while let Some((dir, path)) = stack.pop() {
        let attr = store.attr(dir).expect("directory attr");
        lines.push(format!("{path} {attr:?}"));
        let entries = store.read_dir(dir, None, usize::MAX).expect("read_dir");
        for e in entries {
            let child = format!("{path}{}", String::from_utf8_lossy(&e.name));
            let attr = store.attr(e.ino).expect("entry attr");
            match e.kind {
                FileKind::Directory => stack.push((e.ino, format!("{child}/"))),
                FileKind::Regular => {
                    let mut buf = vec![0; usize::try_from(attr.size).expect("small")];
                    let n = store.read(e.ino, 0, &mut buf).expect("read");
                    assert_eq!(n, buf.len(), "{child} reads its whole size");
                    lines.push(format!(
                        "{child} #{} {attr:?} crc={:08x}",
                        e.ino.0,
                        crc32c(&buf)
                    ));
                }
                FileKind::Symlink => {
                    let target = store.readlink(e.ino).expect("readlink");
                    lines.push(format!("{child} #{} {attr:?} -> {target:?}", e.ino.0));
                }
                _ => lines.push(format!("{child} #{} {attr:?}", e.ino.0)),
            }
        }
    }
    lines.sort();
    for line in lines {
        writeln!(out, "{line}").expect("string write");
    }
    out
}

/// The first differing line of two digests, for failure messages.
pub fn first_difference(a: &str, b: &str) -> String {
    for (x, y) in a.lines().zip(b.lines()) {
        if x != y {
            return format!("\n  got:  {x}\n  want: {y}");
        }
    }
    format!(
        "\n  got {} lines, want {}",
        a.lines().count(),
        b.lines().count()
    )
}
