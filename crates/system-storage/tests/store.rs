//! The persistent store's contract outside crashes: what reopening shows, how damage and other
//! format versions are reported, and what the policy hooks do.

mod common;

use common::digest;
use system_storage::{
    Device, Error, FORMAT_VERSION, FileStore, Ino, MemDevice, MemStore, NewInode, NodeKind, Policy,
    Pool, RenameMode, Store, Timespec, crc32c,
};

fn t(sec: i64) -> Timespec {
    Timespec { sec, nsec: 0 }
}

fn file() -> NewInode {
    NewInode {
        kind: NodeKind::Regular,
        perm: 0o644,
        uid: 1,
        gid: 1,
    }
}

fn dir() -> NewInode {
    NewInode {
        kind: NodeKind::Directory,
        ..file()
    }
}

fn populate<S: FileStore>(s: &mut S) {
    let src = s.create(Ino::ROOT, b"src", dir(), t(1)).unwrap();
    let nm = s.create(Ino::ROOT, b"node_modules", dir(), t(2)).unwrap();
    let pkg = s.create(nm, b"vite", dir(), t(3)).unwrap();
    let main = s.create(src, b"main.ts", file(), t(4)).unwrap();
    s.write(main, 0, b"console.log('hello')\n", t(5)).unwrap();
    s.write(main, 8, b"LOG", t(6)).unwrap();
    let index = s.create(pkg, b"index.js", file(), t(7)).unwrap();
    s.write(index, 0, &vec![b'x'; 300_000], t(8)).unwrap();
    s.create(
        pkg,
        b"bin",
        NewInode {
            kind: NodeKind::Symlink(b"index.js".to_vec()),
            ..file()
        },
        t(9),
    )
    .unwrap();
    s.link(src, b"alias.ts", main, t(10)).unwrap();
    let sparse = s.create(src, b"sparse", file(), t(11)).unwrap();
    s.write(sparse, 1 << 20, b"end", t(12)).unwrap();
    let tmp = s.create(src, b"main.ts.tmp", file(), t(13)).unwrap();
    s.write(tmp, 0, b"saved atomically", t(14)).unwrap();
    s.rename(
        src,
        b"main.ts.tmp",
        src,
        b"main.ts",
        RenameMode::Replace,
        t(15),
    )
    .unwrap();
    s.unlink(src, b"sparse", t(16)).unwrap();
}

fn small() -> Policy {
    Policy {
        pack_cap: 64 << 10,
        ..Policy::default()
    }
}

fn reopen(dev: MemDevice) -> Result<Store<MemDevice>, Error> {
    Store::open(dev, small())
}

#[test]
fn a_committed_tree_reopens_identical_to_the_in_memory_store() {
    let mut model = MemStore::new();
    populate(&mut model);
    let mut store = Store::open(MemDevice::new(), small()).unwrap();
    populate(&mut store);
    assert_eq!(digest(&mut store), digest(&mut model));
    store.commit().unwrap();
    let mut store = reopen(store.into_device()).unwrap();
    assert_eq!(digest(&mut store), digest(&mut model));
    store.checkpoint().unwrap();
    let mut store = reopen(store.into_device()).unwrap();
    assert_eq!(digest(&mut store), digest(&mut model));
    assert_eq!(store.stats().generation, 2);
}

#[test]
fn changes_after_the_last_commit_are_gone_after_reopen() {
    let mut store = Store::open(MemDevice::new(), small()).unwrap();
    populate(&mut store);
    store.commit().unwrap();
    let committed = digest(&mut store);
    let src = store.lookup(Ino::ROOT, b"src").unwrap();
    store.unlink(src, b"main.ts", t(20)).unwrap();
    let late = store.create(Ino::ROOT, b"late", file(), t(21)).unwrap();
    store.write(late, 0, b"never committed", t(22)).unwrap();
    let mut store = reopen(store.into_device()).unwrap();
    assert_eq!(digest(&mut store), committed);
}

/// Three `O_TMPFILE` inodes in `/src`, still held: `kept` named `/src/kept` after the store's
/// `between` step, `lost` never named, and `excl` made with `O_EXCL`.
fn tmpfiles<S: FileStore>(s: &mut S, between: impl FnOnce(&mut S)) -> [Ino; 3] {
    let src = s.create(Ino::ROOT, b"src", dir(), t(1)).unwrap();
    let kept = s.tmpfile(src, file(), true, t(2)).unwrap();
    let lost = s.tmpfile(src, file(), true, t(3)).unwrap();
    let excl = s.tmpfile(src, file(), false, t(4)).unwrap();
    for (ino, data) in [(kept, b"kept"), (lost, b"lost"), (excl, b"excl")] {
        s.write(ino, 0, data, t(5)).unwrap();
        assert_eq!(s.attr(ino).unwrap().nlink, 0);
    }
    assert!(s.read_dir(src, None, 10).unwrap().is_empty());
    assert_eq!(
        s.attr(src).unwrap().mtime,
        t(1),
        "a tmpfile leaves its directory alone"
    );
    between(s);
    assert_eq!(s.link(src, b"excl", excl, t(6)), Err(Error::NotFound));
    s.link(src, b"kept", kept, t(7)).unwrap();
    s.write(kept, 4, b"!", t(8)).unwrap();
    assert_eq!(s.attr(kept).unwrap().nlink, 1);
    assert_eq!(s.unlink(src, b"kept", t(9)), Ok(Vec::new()));
    assert_eq!(s.link(src, b"again", kept, t(10)), Err(Error::NotFound));
    s.retain(kept).unwrap();
    assert_eq!(s.release(kept), Ok(Vec::new()));
    [kept, lost, excl]
}

#[test]
fn an_unnamed_tmpfile_is_freed_on_last_release_and_gone_after_reopen() {
    let mut model = MemStore::new();
    let [kept, lost, _] = tmpfiles(&mut model, |_| {});
    assert_eq!(model.release(lost), Ok(vec![lost]));
    assert_eq!(model.release(kept), Ok(vec![kept]));
    let mut store = Store::open(MemDevice::new(), small()).unwrap();
    let [_, lost, excl] = tmpfiles(&mut store, |s| s.checkpoint().unwrap());
    store.commit().unwrap();
    let inodes = store.usage().inodes;
    let store = reopen(store.into_device()).unwrap();
    assert_eq!(store.usage().inodes, inodes - 3);
    for ino in [lost, excl] {
        assert_eq!(store.attr(ino), Err(Error::NotFound));
    }
    let src = store.lookup(Ino::ROOT, b"src").unwrap();
    assert_eq!(store.lookup(src, b"kept"), Err(Error::NotFound));
}

/// `/src/named`, made by `O_TMPFILE` at second 2 and linked at second 4 after `between`.
fn named_tmpfile<S: FileStore>(s: &mut S, between: impl FnOnce(&mut S)) -> Ino {
    let src = s.create(Ino::ROOT, b"src", dir(), t(1)).unwrap();
    let ino = s.tmpfile(src, file(), true, t(2)).unwrap();
    s.write(ino, 0, b"named later", t(3)).unwrap();
    between(s);
    s.link(src, b"named", ino, t(4)).unwrap();
    s.release(ino).unwrap();
    ino
}

#[test]
fn a_named_tmpfile_reopens_with_its_data_and_times() {
    let mut model = MemStore::new();
    named_tmpfile(&mut model, |_| {});
    let expected = digest(&mut model);
    let between: [fn(&mut Store<MemDevice>); 3] =
        [|_| {}, |s| s.commit().unwrap(), |s| s.checkpoint().unwrap()];
    for step in between {
        let mut store = Store::open(MemDevice::new(), small()).unwrap();
        let ino = named_tmpfile(&mut store, step);
        store.commit().unwrap();
        let mut store = reopen(store.into_device()).unwrap();
        assert_eq!(digest(&mut store), expected);
        let attr = store.attr(ino).unwrap();
        assert_eq!((attr.nlink, attr.btime, attr.ctime), (1, t(2), t(4)));
    }
}

#[test]
fn a_checkpoint_starts_an_empty_journal() {
    let mut store = Store::open(MemDevice::new(), small()).unwrap();
    populate(&mut store);
    store.commit().unwrap();
    let before = store.stats().journal_bytes;
    store.checkpoint().unwrap();
    assert!(store.stats().journal_bytes < before);
    let names: Vec<_> = store.into_device().files().keys().cloned().collect();
    assert!(names.contains(&"ckpt-2".to_owned()) && names.contains(&"journal-2".to_owned()));
    assert!(
        !names.contains(&"ckpt-1".to_owned()),
        "the old generation is deleted: {names:?}"
    );
}

fn committed_store(commits: usize) -> MemDevice {
    let mut store = Store::open(MemDevice::new(), small()).unwrap();
    for i in 0..commits {
        let name = format!("f{i}");
        let ino = store
            .create(Ino::ROOT, name.as_bytes(), file(), t(1))
            .unwrap();
        store.write(ino, 0, name.as_bytes(), t(2)).unwrap();
        store.commit().unwrap();
    }
    store.into_device()
}

#[test]
fn damage_inside_the_committed_journal_is_reported() {
    let mut dev = committed_store(4);
    let journal = dev.files_mut().get_mut("journal-1").unwrap();
    journal[40] ^= 1;
    match reopen(dev) {
        Err(Error::Corrupt(why)) => assert!(why.contains("committed region"), "{why}"),
        other => panic!("expected corruption, got {other:?}"),
    }
}

#[test]
fn damage_in_the_last_commit_reads_as_a_torn_tail() {
    let mut dev = committed_store(4);
    let journal = dev.files_mut().get_mut("journal-1").unwrap();
    let last = journal.len() - 20;
    journal[last] ^= 1;
    let store = reopen(dev).unwrap();
    let f2 = store.lookup(Ino::ROOT, b"f2").unwrap();
    assert_eq!(store.attr(f2).unwrap().size, 2);
    let f3 = store.lookup(Ino::ROOT, b"f3").unwrap();
    assert_eq!(
        store.attr(f3).unwrap().size,
        0,
        "replay keeps the last commit's records before the damaged data record"
    );
}

#[test]
fn records_after_a_torn_record_never_come_back() {
    let mut store = Store::open(MemDevice::new(), small()).unwrap();
    store.create(Ino::ROOT, b"f", file(), t(1)).unwrap();
    store.commit().unwrap();
    let torn_at = store.stats().journal_bytes;
    store.create(Ino::ROOT, b"x", file(), t(2)).unwrap();
    store.create(Ino::ROOT, b"y", file(), t(3)).unwrap();
    store.commit().unwrap();
    let mut dev = store.into_device();
    let at = usize::try_from(torn_at).unwrap() + 12;
    dev.files_mut().get_mut("journal-1").unwrap()[at] ^= 1;
    let mut store = reopen(dev).unwrap();
    assert_eq!(store.lookup(Ino::ROOT, b"x"), Err(Error::NotFound));
    let set = system_storage::SetAttr {
        perm: Some(0o700),
        uid: Some(5),
        ..Default::default()
    };
    store.set_attr(Ino::ROOT, set, t(4)).unwrap();
    store.commit().unwrap();
    const SET_ATTR_RECORD: u64 = 38;
    const COMMIT_RECORD: u64 = 17;
    assert_eq!(
        store.stats().journal_bytes,
        torn_at + SET_ATTR_RECORD + COMMIT_RECORD,
        "the new commit ends where `y` began"
    );
    let store = reopen(store.into_device()).unwrap();
    assert_eq!(store.attr(Ino::ROOT).unwrap().perm, 0o700);
    assert_eq!(store.lookup(Ino::ROOT, b"y"), Err(Error::NotFound));
}

#[test]
fn a_damaged_checkpoint_is_reported() {
    let mut dev = committed_store(2);
    let mut store = reopen(dev).unwrap();
    store.checkpoint().unwrap();
    dev = store.into_device();
    dev.files_mut().get_mut("ckpt-2").unwrap()[40] ^= 1;
    assert!(matches!(reopen(dev), Err(Error::Corrupt(_))));
}

#[test]
fn a_pack_shorter_than_its_committed_extents_is_reported() {
    let mut dev = committed_store(3);
    let pack = dev.files_mut().get_mut("pack-1").unwrap();
    pack.truncate(pack.len() - 1);
    assert!(matches!(reopen(dev), Err(Error::Corrupt(_))));
}

#[test]
fn pack_bytes_past_the_journal_are_discarded_on_reopen() {
    let mut dev = committed_store(2);
    let before = dev.files()["pack-1"].len();
    dev.write_at("pack-1", before as u64, b"unreferenced tail")
        .unwrap();
    let store = reopen(dev).unwrap();
    assert_eq!(store.into_device().files()["pack-1"].len(), before);
}

fn set_version(bytes: &mut [u8], at: usize, crc_over: Option<std::ops::Range<usize>>) {
    bytes[at..at + 4].copy_from_slice(&(FORMAT_VERSION + 1).to_le_bytes());
    if let Some(range) = crc_over {
        let crc = crc32c(&bytes[range.clone()]);
        bytes[range.end..range.end + 4].copy_from_slice(&crc.to_le_bytes());
    }
}

#[test]
fn another_format_version_is_a_clear_error() {
    let cases: [(&str, &str, usize, Option<std::ops::Range<usize>>); 3] = [
        ("superblock", "super", 512 + 8, Some(512..512 + 28)),
        ("journal", "journal-1", 8, Some(0..20)),
        ("pack", "pack-1", 8, None),
    ];
    for (kind, name, at, crc) in cases {
        let mut dev = committed_store(1);
        set_version(dev.files_mut().get_mut(name).unwrap(), at, crc);
        match reopen(dev) {
            Err(Error::Version {
                file,
                found,
                supported,
            }) => {
                assert_eq!(
                    (file, found, supported),
                    (kind, FORMAT_VERSION + 1, FORMAT_VERSION)
                );
            }
            other => panic!("{kind}: expected a version error, got {other:?}"),
        }
    }
}

#[test]
fn a_missing_superblock_with_store_files_is_not_reformatted() {
    let mut dev = committed_store(2);
    dev.files_mut().remove("super");
    assert!(matches!(reopen(dev), Err(Error::Corrupt(_))));
}

#[test]
fn tick_commits_after_the_interval_or_the_size_threshold() {
    let policy = Policy {
        commit_interval_ms: 1000,
        commit_bytes: 4096,
        ..small()
    };
    let mut store = Store::open(MemDevice::new(), policy).unwrap();
    let ino = store.create(Ino::ROOT, b"f", file(), t(1)).unwrap();
    assert!(!store.tick(10).unwrap().committed);
    assert!(!store.tick(900).unwrap().committed);
    assert!(store.tick(1010).unwrap().committed);
    assert!(
        !store.tick(5000).unwrap().committed,
        "nothing new to commit"
    );
    store.write(ino, 0, &[1; 5000], t(2)).unwrap();
    assert!(
        store.tick(5001).unwrap().committed,
        "pending bytes passed the threshold"
    );
    let mut store = Store::open(store.into_device(), policy).unwrap();
    assert_eq!(store.attr(ino).unwrap().size, 5000);
    assert!(!store.tick(6000).unwrap().committed);
}

#[test]
fn compaction_reclaims_overwritten_bytes_and_keeps_contents() {
    let mut store = Store::open(MemDevice::new(), small()).unwrap();
    populate(&mut store);
    let nm = store.lookup(Ino::ROOT, b"node_modules").unwrap();
    let pkg = store.lookup(nm, b"vite").unwrap();
    let index = store.lookup(pkg, b"index.js").unwrap();
    for round in 0..4u8 {
        store.write(index, 0, &vec![round; 300_000], t(30)).unwrap();
        store.commit().unwrap();
    }
    let want = digest(&mut store);
    let before = store.stats();
    let retired = store.compact().unwrap();
    let after = store.stats();
    assert!(retired > 0);
    assert!(
        after.pack_bytes < before.pack_bytes,
        "{before:?} -> {after:?}"
    );
    assert_eq!(digest(&mut store), want);
    let mut store = reopen(store.into_device()).unwrap();
    assert_eq!(digest(&mut store), want);
}

#[test]
fn maintenance_commits_then_compacts_one_pack_per_call() {
    let policy = Policy {
        compact_min_bytes: 1,
        ..small()
    };
    let mut store = Store::open(MemDevice::new(), policy).unwrap();
    populate(&mut store);
    let nm = store.lookup(Ino::ROOT, b"node_modules").unwrap();
    let pkg = store.lookup(nm, b"vite").unwrap();
    let index = store.lookup(pkg, b"index.js").unwrap();
    for round in 0..4u8 {
        store.write(index, 0, &vec![round; 300_000], t(30)).unwrap();
    }
    assert!(store.dirty());
    let want = digest(&mut store);
    let mut steps = Vec::new();
    loop {
        let did = store.maintain().unwrap();
        assert!(did.compacted <= 1, "one pack per call: {did:?}");
        steps.push(did);
        if !did.more {
            break;
        }
    }
    assert!(steps[0].committed && !store.dirty());
    assert!(steps.len() > 1, "{steps:?}");
    assert_eq!(digest(&mut store), want);
    let mut store = reopen(store.into_device()).unwrap();
    assert_eq!(digest(&mut store), want);
}

#[test]
fn clone_copies_a_snapshot_into_an_independent_store() {
    let mut store = Store::open(MemDevice::new(), small()).unwrap();
    populate(&mut store);
    store.snapshot(b"base").unwrap();
    let want = digest(&mut store);
    let src = store.lookup(Ino::ROOT, b"src").unwrap();
    store.unlink(src, b"alias.ts", t(40)).unwrap();
    store.commit().unwrap();
    assert_eq!(store.snapshot(b"base"), Err(Error::Exists));
    let clone = store
        .clone_snapshot(b"base", MemDevice::new(), small())
        .unwrap();
    let mut clone = reopen(clone.into_device()).unwrap();
    assert_eq!(digest(&mut clone), want);
    assert!(clone.snapshots().is_empty());
    assert!(
        store.lookup(src, b"alias.ts").is_err(),
        "the source kept its own changes"
    );
}

#[test]
fn the_index_of_a_store_takes_memory_from_the_pool() {
    let mut store = Store::open(MemDevice::new(), small()).unwrap();
    let pool = Pool::new(4096);
    store.share(&pool);
    assert_eq!(pool.left(), 3072);
    let a = store.create(Ino::ROOT, b"a", file(), t(1)).unwrap();
    store.create(Ino::ROOT, b"b", file(), t(1)).unwrap();
    // Every second byte: nothing of it is next to another.
    let mut written = 0;
    let full = loop {
        match store.write(a, written * 2, b"x", t(2)) {
            Ok(()) => written += 1,
            Err(error) => break error,
        }
    };
    assert_eq!(full, Error::NoSpace);
    assert!((8..=16).contains(&written), "{written}");
    let none = store.create(Ino::ROOT, b"c", file(), t(3));
    assert_eq!(none, Err(Error::NoSpace));
    store.checkpoint().unwrap();
    store.compact().unwrap();
    store.truncate(a, 0, t(4)).unwrap();
    assert_eq!(pool.left(), 1024);
    store.create(Ino::ROOT, b"c", file(), t(5)).unwrap();
    assert_eq!(pool.left(), 0);
    for name in [b"a", b"b", b"c"] {
        store.unlink(Ino::ROOT, name, t(6)).unwrap();
    }
    assert_eq!(pool.left(), 3072);
    drop(store);
    assert_eq!(pool.left(), 4096);
}
