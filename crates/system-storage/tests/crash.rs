//! Crash consistency: run a random operation stream against the store on a recording device and
//! against the in-memory model, then crash at every device call, with unflushed bytes lost, kept,
//! torn in 8-byte pieces, or cut at a byte, reopen, and require the recovered tree to equal the
//! model after some operation between the last finished commit and the crash.
//!
//! `STORAGE_CRASH_SEEDS` and `STORAGE_CRASH_OPS` lengthen the run.

mod common;

use std::collections::BTreeMap;

use common::{DevOp, Rng, SimDevice, Survival, digest, first_difference};
use system_storage::{
    Error, FileKind, FileStore, Ino, MemDevice, MemStore, NewInode, NodeKind, Policy, RenameMode,
    SetAttr, Store, Timespec,
};

const NAMES: [&[u8]; 5] = [b"a", b"b", b"c", b"d", b"e"];
const SNAPSHOTS: [&[u8]; 2] = [b"s1", b"s2"];

fn policy() -> Policy {
    Policy {
        pack_cap: 700,
        compact_percent: 25,
        ..Policy::default()
    }
}

fn now(i: usize) -> Timespec {
    Timespec {
        sec: i64::try_from(i).expect("small") + 1_700_000_000,
        nsec: u32::try_from(i % 1000).expect("small") * 1000,
    }
}

#[derive(Debug, Clone)]
enum Op {
    Create {
        parent: Ino,
        name: Vec<u8>,
        node: NewInode,
    },
    Link {
        parent: Ino,
        name: Vec<u8>,
        ino: Ino,
    },
    Unlink {
        parent: Ino,
        name: Vec<u8>,
    },
    Rmdir {
        parent: Ino,
        name: Vec<u8>,
    },
    Rename {
        from: (Ino, Vec<u8>),
        to: (Ino, Vec<u8>),
        mode: RenameMode,
    },
    SetAttr {
        ino: Ino,
        set: SetAttr,
    },
    Write {
        ino: Ino,
        off: u64,
        data: Vec<u8>,
    },
    Truncate {
        ino: Ino,
        len: u64,
    },
    Retain(Ino),
    Release(Ino),
    Commit,
    Checkpoint,
    Compact,
    Snapshot(Vec<u8>),
    DropSnapshot(Vec<u8>),
}

impl Op {
    fn kind(&self) -> &'static str {
        match self {
            Self::Write { .. } | Self::Truncate { .. } => "data",
            Self::Commit => "commit",
            Self::Checkpoint => "checkpoint",
            Self::Compact => "compaction",
            Self::Snapshot(_) | Self::DropSnapshot(_) => "snapshot",
            _ => "metadata",
        }
    }

    /// Whether a successful run of the operation always ends with a commit; compaction commits
    /// only when it finds a pack to rewrite.
    fn commits(&self) -> bool {
        matches!(
            self,
            Self::Commit | Self::Checkpoint | Self::Snapshot(_) | Self::DropSnapshot(_)
        )
    }
}

/// Applies a filesystem operation to any store.
fn apply_fs<S: FileStore>(s: &mut S, op: &Op, t: Timespec) -> Result<(), Error> {
    match op {
        Op::Create { parent, name, node } => s.create(*parent, name, node.clone(), t).map(drop),
        Op::Link { parent, name, ino } => s.link(*parent, name, *ino, t),
        Op::Unlink { parent, name } => s.unlink(*parent, name, t),
        Op::Rmdir { parent, name } => s.rmdir(*parent, name, t),
        Op::Rename { from, to, mode } => s.rename(from.0, &from.1, to.0, &to.1, *mode, t),
        Op::SetAttr { ino, set } => s.set_attr(*ino, *set, t),
        Op::Write { ino, off, data } => s.write(*ino, *off, data, t),
        Op::Truncate { ino, len } => s.truncate(*ino, *len, t),
        Op::Retain(ino) => s.retain(*ino),
        Op::Release(ino) => s.release(*ino),
        Op::Commit => s.commit(),
        Op::Checkpoint | Op::Compact | Op::Snapshot(_) | Op::DropSnapshot(_) => Ok(()),
    }
}

/// The model: the in-memory store plus the snapshots the persistent one should hold.
#[derive(Debug, Clone, Default)]
struct Model {
    fs: MemStore,
    snapshots: BTreeMap<Vec<u8>, String>,
}

impl Model {
    fn state(&mut self) -> String {
        let names: Vec<_> = self
            .snapshots
            .keys()
            .map(|n| String::from_utf8_lossy(n).into_owned())
            .collect();
        format!("{}snapshots {names:?}\n", digest(&mut self.fs))
    }

    fn apply(&mut self, op: &Op, t: Timespec) -> Result<(), Error> {
        match op {
            Op::Snapshot(name) => {
                if self.snapshots.contains_key(name) {
                    return Err(Error::Exists);
                }
                let state = digest(&mut self.fs);
                self.snapshots.insert(name.clone(), state);
                Ok(())
            }
            Op::DropSnapshot(name) => self.snapshots.remove(name).map(drop).ok_or(Error::NotFound),
            op => apply_fs(&mut self.fs, op, t),
        }
    }
}

fn store_apply<D: system_storage::Device>(
    s: &mut Store<D>,
    op: &Op,
    t: Timespec,
) -> Result<(), Error> {
    match op {
        Op::Checkpoint => s.checkpoint(),
        Op::Compact => s.compact().map(drop),
        Op::Snapshot(name) => s.snapshot(name),
        Op::DropSnapshot(name) => s.drop_snapshot(name),
        op => apply_fs(s, op, t),
    }
}

fn store_state<D: system_storage::Device>(s: &mut Store<D>) -> String {
    let names: Vec<_> = s
        .snapshots()
        .iter()
        .map(|n| String::from_utf8_lossy(n).into_owned())
        .collect();
    format!("{}snapshots {names:?}\n", digest(s))
}

/// Reachable inodes of the model: directories, regular files, and every (parent, name) entry.
struct View {
    dirs: Vec<Ino>,
    files: Vec<Ino>,
    entries: Vec<(Ino, Vec<u8>, FileKind)>,
}

fn view(fs: &MemStore) -> View {
    let mut v = View {
        dirs: vec![Ino::ROOT],
        files: Vec::new(),
        entries: Vec::new(),
    };
    let mut i = 0;
    while i < v.dirs.len() {
        let dir = v.dirs[i];
        for e in fs.read_dir(dir, None, usize::MAX).expect("model read_dir") {
            match e.kind {
                FileKind::Directory => v.dirs.push(e.ino),
                FileKind::Regular => v.files.push(e.ino),
                _ => {}
            }
            v.entries.push((dir, e.name, e.kind));
        }
        i += 1;
    }
    v
}

fn pick<T: Clone>(rng: &mut Rng, items: &[T]) -> Option<T> {
    (!items.is_empty()).then(|| items[rng.below(items.len())].clone())
}

fn name(rng: &mut Rng) -> Vec<u8> {
    NAMES[rng.below(NAMES.len())].to_vec()
}

fn generate(rng: &mut Rng, model: &Model, held: &[Ino]) -> Op {
    let v = view(&model.fs);
    let dir = pick(rng, &v.dirs).expect("root");
    let mut files = v.files.clone();
    files.extend_from_slice(held);
    loop {
        let op = match rng.below(100) {
            0..=17 => {
                let kind = match rng.below(10) {
                    0..=5 => NodeKind::Regular,
                    6..=7 => NodeKind::Directory,
                    8 => {
                        let n = rng.below(20) + 1;
                        NodeKind::Symlink(rng.bytes(n))
                    }
                    _ => NodeKind::Fifo,
                };
                Op::Create {
                    parent: dir,
                    name: name(rng),
                    node: NewInode {
                        kind,
                        perm: 0o644,
                        uid: 1,
                        gid: 2,
                    },
                }
            }
            18..=37 => {
                let Some(ino) = pick(rng, &files) else {
                    continue;
                };
                let len = if rng.chance(20) {
                    rng.below(1500) + 1
                } else {
                    rng.below(200) + 1
                };
                let off = if rng.chance(50) {
                    0
                } else {
                    rng.below(400) as u64
                };
                let data = rng.bytes(len);
                Op::Write { ino, off, data }
            }
            38..=42 => {
                let Some(ino) = pick(rng, &files) else {
                    continue;
                };
                Op::Truncate {
                    ino,
                    len: rng.below(500) as u64,
                }
            }
            43..=47 => {
                let Some(ino) = pick(rng, &v.files) else {
                    continue;
                };
                Op::Link {
                    parent: dir,
                    name: name(rng),
                    ino,
                }
            }
            48..=55 => {
                let Some((parent, n, kind)) = pick(rng, &v.entries) else {
                    continue;
                };
                if kind == FileKind::Directory {
                    Op::Rmdir { parent, name: n }
                } else {
                    Op::Unlink { parent, name: n }
                }
            }
            56..=67 => {
                let Some((parent, n, _)) = pick(rng, &v.entries) else {
                    continue;
                };
                let mode = match rng.below(10) {
                    0 => RenameMode::NoReplace,
                    1 => RenameMode::Exchange,
                    _ => RenameMode::Replace,
                };
                Op::Rename {
                    from: (parent, n),
                    to: (dir, name(rng)),
                    mode,
                }
            }
            68..=71 => {
                let Some((parent, n, _)) = pick(rng, &v.entries) else {
                    continue;
                };
                let ino = model.fs.lookup(parent, &n).expect("entry");
                let set = SetAttr {
                    perm: rng
                        .chance(50)
                        .then(|| u32::try_from(rng.below(0o7777)).expect("small")),
                    mtime: rng.chance(50).then(|| now(rng.below(50))),
                    ..SetAttr::default()
                };
                Op::SetAttr { ino, set }
            }
            72..=74 => {
                let Some(ino) = pick(rng, &v.files) else {
                    continue;
                };
                Op::Retain(ino)
            }
            75..=77 => {
                let Some(ino) = pick(rng, held) else { continue };
                Op::Release(ino)
            }
            78..=87 => Op::Commit,
            88..=90 => Op::Checkpoint,
            91..=94 => Op::Compact,
            95..=97 => Op::Snapshot(SNAPSHOTS[rng.below(2)].to_vec()),
            _ => Op::DropSnapshot(SNAPSHOTS[rng.below(2)].to_vec()),
        };
        return op;
    }
}

/// One recorded run: the device trace, the model after every operation, and the commit marks.
struct Run {
    trace: Vec<DevOp>,
    /// `models[k]` is the model after `k` operations.
    models: Vec<Model>,
    states: Vec<String>,
    /// Trace length when each operation started.
    starts: Vec<usize>,
    kinds: Vec<&'static str>,
    /// Trace length after a finished commit, and the operations it covers.
    commits: Vec<(usize, usize)>,
}

fn record(seed: u64, ops: usize) -> Run {
    let mut rng = Rng::new(seed);
    let mut model = Model::default();
    let mut store = Store::open(SimDevice::new(), policy()).expect("format");
    let mut run = Run {
        trace: Vec::new(),
        models: vec![model.clone()],
        states: vec![model.state()],
        starts: Vec::new(),
        kinds: Vec::new(),
        commits: vec![(store.device().trace.len(), 0)],
    };
    let mut held: Vec<Ino> = Vec::new();
    for i in 0..ops {
        let op = generate(&mut rng, &model, &held);
        run.starts.push(store.device().trace.len());
        run.kinds.push(op.kind());
        let want = model.apply(&op, now(i));
        let got = store_apply(&mut store, &op, now(i));
        assert_eq!(
            got, want,
            "seed {seed} op {i} {op:?}: the store and the model disagree"
        );
        match (&op, &want) {
            (Op::Retain(ino), Ok(())) => held.push(*ino),
            (Op::Release(ino), Ok(())) => {
                let at = held.iter().position(|h| h == ino).expect("held");
                held.remove(at);
            }
            _ => {}
        }
        if op.commits() && want.is_ok() {
            run.commits.push((store.device().trace.len(), i + 1));
        }
        run.models.push(model.clone());
        run.states.push(model.state());
    }
    assert_eq!(
        store_state(&mut store),
        model.state(),
        "seed {seed}: live store matches the model"
    );
    run.trace = store.into_device().trace;
    run
}

/// What a crash at trace index `at` may recover to: model states `lo..=hi`.
fn window(run: &Run, at: usize) -> (usize, usize) {
    let lo = run
        .commits
        .iter()
        .filter(|(end, _)| *end <= at)
        .map(|(_, k)| *k)
        .max()
        .unwrap_or(0);
    let hi = run.starts.iter().filter(|s| **s <= at).count();
    (lo, hi)
}

/// Checks a recovered store against the window, its snapshots against what they captured, and
/// that it keeps working: more operations, a commit, and a reopen match the model.
fn check_recovered(
    run: &Run,
    seed: u64,
    at: usize,
    label: &str,
    mut store: Store<SimDevice>,
) -> usize {
    let (lo, hi) = window(run, at);
    let got = store_state(&mut store);
    let Some(k) = (lo..=hi).rev().find(|k| run.states[*k] == got) else {
        panic!(
            "seed {seed} crash at device call {at} ({label}): recovered a state outside operations {lo}..={hi}{}",
            first_difference(&got, &run.states[lo])
        );
    };
    let model = &run.models[k];
    for (name, want) in &model.snapshots {
        let clone = store
            .clone_snapshot(name, MemDevice::new(), policy())
            .unwrap_or_else(|err| {
                panic!("seed {seed} at {at} ({label}): snapshot {name:?} unreadable: {err}")
            });
        let mut clone = clone;
        assert_eq!(
            &digest(&mut clone),
            want,
            "seed {seed} at {at} ({label}): snapshot {name:?} changed"
        );
    }
    let mut model = model.clone();
    let tail = [
        Op::Create {
            parent: Ino::ROOT,
            name: b"zz".to_vec(),
            node: NewInode {
                kind: NodeKind::Regular,
                perm: 0o600,
                uid: 0,
                gid: 0,
            },
        },
        Op::Commit,
    ];
    for (i, op) in tail.iter().enumerate() {
        let t = now(10_000 + i);
        let want = model.apply(op, t);
        assert_eq!(
            store_apply(&mut store, op, t),
            want,
            "seed {seed} at {at} ({label}): {op:?} after recovery"
        );
    }
    let ino = store.lookup(Ino::ROOT, b"zz").expect("created");
    let data = vec![7u8; 900];
    for s in [
        &mut model.fs as &mut dyn FileStore,
        &mut store as &mut dyn FileStore,
    ] {
        s.write(ino, 3, &data, now(10_010))
            .expect("write after recovery");
        s.rename(
            Ino::ROOT,
            b"zz",
            Ino::ROOT,
            b"zy",
            RenameMode::Replace,
            now(10_011),
        )
        .expect("rename");
        s.commit().expect("commit after recovery");
    }
    let files = store.into_device().crash(Survival::Lose);
    let mut reopened =
        Store::open(SimDevice::from_files(files), policy()).expect("reopen after recovery");
    assert_eq!(
        store_state(&mut reopened),
        model.state(),
        "seed {seed} at {at} ({label}): work after recovery survives a reopen"
    );
    k
}

fn env(name: &str, default: usize) -> usize {
    std::env::var(name)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

#[test]
fn every_crash_point_recovers_a_committed_or_later_state() {
    let seeds = env("STORAGE_CRASH_SEEDS", 12);
    let ops = env("STORAGE_CRASH_OPS", 60);
    let mut by_kind: BTreeMap<&'static str, usize> = BTreeMap::new();
    let mut recoveries = 0;
    let mut beyond_commit = 0;
    for seed in 0..seeds as u64 {
        let run = record(seed, ops);
        for at in 0..=run.trace.len() {
            let kind = run
                .starts
                .iter()
                .rposition(|s| *s <= at)
                .map_or("format", |i| run.kinds[i]);
            *by_kind.entry(kind).or_default() += 1;
            let modes = [
                Survival::Lose,
                Survival::Keep,
                Survival::Torn(seed * 7919 + at as u64),
                Survival::Prefix(seed * 104_729 + at as u64),
            ];
            for survival in modes {
                let torn = matches!(survival, Survival::Torn(_) | Survival::Prefix(_));
                let crashed =
                    SimDevice::replayed(&run.trace, at, &SimDevice::new(), torn).crash(survival);
                let label = format!("{kind}, {survival:?}");
                let store =
                    Store::open(SimDevice::from_files(crashed), policy()).unwrap_or_else(|err| {
                        panic!(
                            "seed {seed} crash at device call {at} ({label}): reopen failed: {err}"
                        )
                    });
                let k = check_recovered(&run, seed, at, &label, store);
                recoveries += 1;
                if k > window(&run, at).0 {
                    beyond_commit += 1;
                }
            }
        }
    }
    eprintln!(
        "crash test: {seeds} seeds x {ops} ops, {recoveries} recoveries ({beyond_commit} kept work past the last commit); crash points by operation: {by_kind:?}"
    );
}

#[test]
fn a_crash_during_recovery_recovers_again() {
    let seeds = env("STORAGE_CRASH_SEEDS", 12) / 3;
    let mut checked = 0;
    for seed in 0..seeds.max(1) as u64 {
        let run = record(seed + 1000, env("STORAGE_CRASH_OPS", 60));
        for at in (0..=run.trace.len()).step_by(3) {
            let crashed = SimDevice::replayed(&run.trace, at, &SimDevice::new(), true)
                .crash(Survival::Prefix(at as u64));
            let base = SimDevice::from_files(crashed);
            let recovery = Store::open(base.clone(), policy())
                .expect("first recovery")
                .into_device()
                .trace;
            for r in 0..recovery.len() {
                for survival in [Survival::Lose, Survival::Keep] {
                    let twice = SimDevice::replayed(&recovery, r, &base, false).crash(survival);
                    let store = Store::open(SimDevice::from_files(twice), policy()).unwrap_or_else(|err| {
                        panic!("seed {seed} crash at {at}, then at recovery call {r}: reopen failed: {err}")
                    });
                    check_recovered(&run, seed, at, "crash during recovery", store);
                    checked += 1;
                }
            }
        }
    }
    eprintln!("recovery crash test: {checked} double recoveries");
}

#[test]
fn snapshots_survive_compaction_of_their_packs() {
    let mut store = Store::open(SimDevice::new(), policy()).expect("format");
    let mut model = Model::default();
    let mut ops = vec![Op::Create {
        parent: Ino::ROOT,
        name: b"a".to_vec(),
        node: NewInode {
            kind: NodeKind::Regular,
            perm: 0o644,
            uid: 0,
            gid: 0,
        },
    }];
    ops.push(Op::Write {
        ino: Ino(2),
        off: 0,
        data: vec![1; 600],
    });
    ops.push(Op::Snapshot(b"s1".to_vec()));
    for round in 0..6u8 {
        ops.push(Op::Write {
            ino: Ino(2),
            off: 0,
            data: vec![round; 600],
        });
        ops.push(Op::Commit);
    }
    ops.push(Op::Compact);
    for (i, op) in ops.iter().enumerate() {
        assert_eq!(
            store_apply(&mut store, op, now(i)),
            model.apply(op, now(i)),
            "{op:?}"
        );
    }
    let mut clone = store
        .clone_snapshot(b"s1", MemDevice::new(), policy())
        .expect("snapshot readable after compaction");
    assert_eq!(&digest(&mut clone), &model.snapshots[&b"s1".to_vec()]);
    let packs_with_snapshot = store.stats().packs;
    let drop_op = Op::DropSnapshot(b"s1".to_vec());
    assert_eq!(
        store_apply(&mut store, &drop_op, now(99)),
        model.apply(&drop_op, now(99))
    );
    store.compact().expect("compact");
    assert!(
        store.stats().packs < packs_with_snapshot,
        "dropping the snapshot lets compaction retire its pack"
    );
    let mut reopened = Store::open(
        SimDevice::from_files(store.into_device().crash(Survival::Lose)),
        policy(),
    )
    .expect("reopen");
    assert_eq!(store_state(&mut reopened), model.state());
}
