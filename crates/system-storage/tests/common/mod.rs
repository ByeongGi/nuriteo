#![allow(dead_code, missing_docs)]

use std::collections::BTreeMap;
use std::fmt::Write as _;

use system_storage::{Device, DeviceError, FileKind, FileStore, Ino, Seek, crc32c};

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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Survival {
    Lose,
    Keep,
    Torn(u64),
    Prefix(u64),
}

#[derive(Debug, Clone, Default)]
pub struct SimDevice {
    files: BTreeMap<String, SimFile>,
    pub trace: Vec<DevOp>,
    pub fail_from: Option<usize>,
}

impl SimDevice {
    pub fn new() -> Self {
        Self::default()
    }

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
            fail_from: None,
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
        if self.fail_from.is_some_and(|at| self.trace.len() >= at) {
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
                    let stored = store.stored(e.ino).expect("stored");
                    lines.push(format!(
                        "{child} #{} {attr:?} stored={stored} {}",
                        e.ino.0,
                        data_of(store, e.ino)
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

/// Where a file has data, and the checksum of each piece of it; its holes read as zeros.
fn data_of<S: FileStore>(store: &mut S, ino: Ino) -> String {
    let mut out = String::new();
    let mut at = 0;
    while let Some(start) = store.seek(ino, at, Seek::Data).expect("seek data") {
        let end = store.seek(ino, start, Seek::Hole).expect("seek hole");
        let end = end.expect("the end of a file is a hole");
        let mut buf = vec![0; usize::try_from(end - start).expect("small")];
        let n = store.read(ino, start, &mut buf).expect("read");
        assert_eq!(n, buf.len(), "a file is read up to its size");
        write!(out, "[{start}..{end} crc={:08x}]", crc32c(&buf)).expect("string write");
        if start > at {
            let mut hole = [1; 9];
            let n = store.read(ino, start - 1, &mut hole[..1]).expect("read");
            assert_eq!((n, hole[0]), (1, 0), "a hole is zeros");
        }
        at = end;
    }
    out
}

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

/// The image `name` of the fixtures, which hold the 4 KiB chunks that are not all zeros.
pub fn ext_fixture(name: &str) -> Vec<u8> {
    let path = format!(
        "{}/tests/fixtures/{name}.chunks",
        env!("CARGO_MANIFEST_DIR")
    );
    let stored = std::fs::read(path).expect("the fixture is there");
    let chunks = u32::from_le_bytes(stored[..4].try_into().expect("a count")) as usize;
    let mut data = vec![0; chunks * 4096];
    for record in stored[4..].chunks(4 + 4096) {
        let index = u32::from_le_bytes(record[..4].try_into().expect("an index")) as usize;
        data[index * 4096..(index + 1) * 4096].copy_from_slice(&record[4..]);
    }
    data
}

/// Runs `test` on a stack as small as that of the kernel in a browser, and fails when it takes
/// more than `seconds`, so that what would hang fails and does not take the other tests with it.
pub fn bounded(seconds: u64, test: impl FnOnce() + Send + 'static) {
    const STACK: usize = 1 << 20;
    let (done, over) = std::sync::mpsc::channel();
    let run = move || {
        test();
        let _ = done.send(());
    };
    let thread = std::thread::Builder::new().stack_size(STACK).spawn(run);
    let thread = thread.expect("a thread starts");
    match over.recv_timeout(std::time::Duration::from_secs(seconds)) {
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
            panic!("it takes more than {seconds} seconds")
        }
        _ => {
            if let Err(panic) = thread.join() {
                std::panic::resume_unwind(panic);
            }
        }
    }
}

/// How many cases a fuzz test does: `few`, or what `NURITEO_FUZZ_CASES` says.
pub fn cases(few: u64) -> u64 {
    let asked = std::env::var("NURITEO_FUZZ_CASES").ok();
    asked.map_or(few, |asked| asked.parse().expect("a number"))
}

/// Says which case of a fuzz test it was that failed.
pub struct Case(pub &'static str, pub u64);

impl Drop for Case {
    fn drop(&mut self) {
        if std::thread::panicking() {
            eprintln!("it was the case {} of {}", self.1, self.0);
        }
    }
}
