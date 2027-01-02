//! Images that are written: every change is made to an image and to a store in memory, and the
//! two have to say the same. What is written is put on a copy of the device, as the kernel
//! does, and the copy is opened again.
//!
//! `EXT_IMAGE` names an image to use in place of those here, and `EXT_RESULT` where to put what
//! came of it, for `e2fsck` to look at.

use std::collections::BTreeMap;

use system_storage::ext::ExtImage;
use system_storage::{
    Attr, Error, FileKind, FileStore, Ino, MemStore, NewInode, NodeKind, RenameMode, Seek, SetAttr,
    Timespec, Xattrs,
};

fn fixture(name: &str) -> Vec<u8> {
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

/// A time some seconds after one that is later than the number of inodes: `e2fsck` takes an
/// earlier one an inode was deleted at for the number of another to delete.
fn at(sec: i64) -> Timespec {
    Timespec {
        sec: 1_600_000_000 + sec,
        nsec: 123_456_789,
    }
}

struct Random(u64);

impl Random {
    fn below(&mut self, most: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 11) % most
    }

    fn index(&mut self, most: usize) -> usize {
        usize::try_from(self.below(most as u64)).expect("below an index")
    }

    fn bytes(&mut self, len: u64) -> Vec<u8> {
        let first = self.below(251);
        (first..first + len)
            .map(|n| (n % 251 + 1).to_le_bytes()[0])
            .collect()
    }
}

/// A device with an image on it, and the image as it is mounted from there.
struct Disk {
    device: Vec<u8>,
    image: ExtImage,
}

impl Disk {
    fn mount(device: Vec<u8>) -> Self {
        let mut image = ExtImage::open(device.clone()).expect("an ext image");
        image.begin_writing(at(1_000)).expect("one to write");
        Self { device, image }
    }

    fn write_back(&mut self) {
        self.image.commit().expect("a commit");
        for (start, bytes) in self.image.unwritten().pieces {
            let start = usize::try_from(start).expect("in memory");
            self.device[start..start + bytes.len()].copy_from_slice(&bytes);
        }
        self.image.was_written();
        assert!(!self.image.dirty());
    }

    fn unmount(mut self) -> Vec<u8> {
        self.image.end_writing().expect("an end");
        self.write_back();
        self.device
    }
}

fn node(kind: NodeKind, perm: u32) -> NewInode {
    NewInode {
        kind,
        perm,
        uid: 70_000,
        gid: 5,
    }
}

/// An image and a store in memory with the same files below one directory of each.
struct Pair {
    disk: Disk,
    model: MemStore,
    /// The attributes, which a store in memory leaves to the kernel.
    attributes: BTreeMap<Ino, Xattrs>,
    /// The directory of the image that is the root of the model.
    top: Ino,
    clock: i64,
}

impl Pair {
    /// The two inodes of a path of names.
    fn find(&self, path: &[Vec<u8>]) -> (Ino, Ino) {
        path.iter().fold((self.top, Ino::ROOT), |(a, b), name| {
            (
                self.disk.image.lookup(a, name).expect("in the image"),
                self.model.lookup(b, name).expect("in the model"),
            )
        })
    }

    fn paths(&self, wanted: fn(FileKind) -> bool) -> Vec<Vec<Vec<u8>>> {
        let mut found = Vec::new();
        let mut left = vec![(Ino::ROOT, Vec::new())];
        while let Some((dir, path)) = left.pop() {
            for entry in self.model.read_dir(dir, None, usize::MAX).expect("a list") {
                let mut path = path.clone();
                path.push(entry.name);
                if entry.kind == FileKind::Directory {
                    left.push((entry.ino, path.clone()));
                }
                if wanted(entry.kind) {
                    found.push(path);
                }
            }
        }
        found
    }

    fn compare(&mut self, image: &mut ExtImage) {
        let mut left = vec![(self.top, Ino::ROOT)];
        while let Some((a, b)) = left.pop() {
            let listed = image.read_dir(a, None, usize::MAX).expect("a list");
            let expected = self.model.read_dir(b, None, usize::MAX).expect("a list");
            assert_eq!(
                listed.iter().map(|e| (&e.name, e.kind)).collect::<Vec<_>>(),
                expected
                    .iter()
                    .map(|e| (&e.name, e.kind))
                    .collect::<Vec<_>>()
            );
            for (ours, theirs) in listed.iter().zip(&expected) {
                self.compare_file(image, ours.ino, theirs.ino);
                if ours.kind == FileKind::Directory {
                    assert_eq!(image.parent(ours.ino), Ok(a));
                    left.push((ours.ino, theirs.ino));
                }
            }
        }
    }

    fn compare_file(&mut self, image: &mut ExtImage, ours: Ino, theirs: Ino) {
        let (a, b) = (
            image.attr(ours).expect("an inode"),
            self.model.attr(theirs).expect("an inode"),
        );
        let size = if b.kind == FileKind::Directory {
            a.size
        } else {
            b.size
        };
        // An inode of 128 bytes has no room for nanoseconds, nor for when it was made.
        let small = a.btime.nsec == 0;
        let time = |time: Timespec| Timespec {
            nsec: if small { 0 } else { time.nsec },
            ..time
        };
        let expected = Attr {
            size,
            atime: time(b.atime),
            mtime: time(b.mtime),
            ctime: time(b.ctime),
            btime: if small { a.btime } else { b.btime },
            ..b
        };
        assert_eq!(a, expected);
        let kept = self.attributes.get(&theirs).cloned().unwrap_or_default();
        assert_eq!(image.xattrs(ours), Ok(kept));
        if b.kind == FileKind::Symlink {
            assert_eq!(image.readlink(ours), self.model.readlink(theirs));
        }
        if b.kind != FileKind::Regular {
            return;
        }
        // A file may have a hole larger than there is memory for: what is not in one is read.
        let mut next = 0;
        while let Some(start) = image.seek(ours, next, Seek::Data).expect("a file") {
            let end = image.seek(ours, start, Seek::Hole).expect("a file");
            let end = end.expect("every file ends");
            let len = usize::try_from(end - start).expect("small");
            let (mut a, mut b) = (vec![0; len], vec![0; len]);
            assert_eq!(image.read(ours, start, &mut a), Ok(len));
            assert_eq!(self.model.read(theirs, start, &mut b), Ok(len));
            assert!(a == b, "the bytes of a file from {start} to {end}");
            next = end;
        }
        let mut next = 0;
        while let Some(start) = self.model.seek(theirs, next, Seek::Data).expect("a file") {
            let end = self.model.seek(theirs, start, Seek::Hole).expect("a file");
            let end = end.expect("every file ends");
            let len = usize::try_from(end - start).expect("small");
            let (mut a, mut b) = (vec![0; len], vec![0; len]);
            assert_eq!(image.read(ours, start, &mut a), Ok(len));
            assert_eq!(self.model.read(theirs, start, &mut b), Ok(len));
            assert!(a == b, "the bytes of a file from {start} to {end}");
            next = end;
        }
    }

    /// One change, made to both. What the image has no room for is not made to the model.
    fn step(&mut self, random: &mut Random) {
        self.clock += 1;
        let now = at(self.clock);
        let dirs = {
            let mut dirs = self.paths(|kind| kind == FileKind::Directory);
            dirs.push(Vec::new());
            dirs
        };
        let files = self.paths(|kind| kind == FileKind::Regular);
        let all = self.paths(|_| true);
        let (da, db) = self.find(&dirs[random.index(dirs.len())]);
        let name = {
            let len = [1, 3, 12, 60, 200][random.index(5)];
            let number = random.below(40).to_string().into_bytes();
            number
                .repeat(len)
                .into_iter()
                .take(len.max(2))
                .collect::<Vec<_>>()
        };
        let image = &mut self.disk.image;
        match random.below(20) {
            0..=5 => {
                let kind = match random.below(9) {
                    0 | 1 => NodeKind::Directory,
                    2 => NodeKind::Symlink(random.bytes(20)),
                    3 => NodeKind::Symlink(random.bytes(700)),
                    4 => NodeKind::CharDev((5 << 8) | 1),
                    5 => NodeKind::BlockDev((259 << 8) | 7 | (3 << 20)),
                    _ => NodeKind::Regular,
                };
                let made = image.create(da, &name, node(kind.clone(), 0o640), now);
                if made != Err(Error::NoSpace) {
                    let expected = self.model.create(db, &name, node(kind, 0o640), now);
                    assert_eq!(made.map(drop), expected.map(drop));
                }
            }
            6..=9 if !files.is_empty() => {
                let (a, b) = self.find(&files[random.index(files.len())]);
                let off = match random.below(4) {
                    0 => 0,
                    1 => random.below(30_000),
                    2 => self.model.attr(b).expect("a file").size,
                    _ => random.below(3_000_000),
                };
                let len = [1, 700, 5_000, 90_000][random.index(4)];
                let data = random.bytes(len);
                let image = &mut self.disk.image;
                let room = image.room(a, off, data.len()).expect("a file");
                let wrote = image.write(a, off, &data, now);
                assert!(wrote.is_ok() || room < data.len() || wrote == Err(Error::NoSpace));
                if wrote.is_ok() {
                    assert_eq!(self.model.write(b, off, &data, now), Ok(()));
                } else {
                    assert_eq!(wrote, Err(Error::NoSpace));
                }
            }
            10 | 11 if !files.is_empty() => {
                let (a, b) = self.find(&files[random.index(files.len())]);
                let image = &mut self.disk.image;
                match random.below(3) {
                    0 => {
                        let len = random.below(200_000);
                        assert_eq!(image.truncate(a, len, now), Ok(()));
                        assert_eq!(self.model.truncate(b, len, now), Ok(()));
                    }
                    1 => {
                        let (off, len) = (random.below(100_000), random.below(60_000) + 1);
                        let done = image.punch(a, off, len, now);
                        if done != Err(Error::NoSpace) {
                            assert_eq!(done, Ok(()));
                            assert_eq!(self.model.punch(b, off, len, now), Ok(()));
                        }
                    }
                    _ => {
                        let (off, len) = (random.below(100_000), random.below(60_000) + 1);
                        let done = image.reserve(a, off, len);
                        assert!(matches!(
                            done,
                            Ok(()) | Err(Error::Unsupported | Error::NoSpace)
                        ));
                    }
                }
            }
            12 if !all.is_empty() => {
                let (a, b) = self.find(&all[random.index(all.len())]);
                let image = &mut self.disk.image;
                if random.below(2) == 0 {
                    let set = SetAttr {
                        perm: Some(0o4711),
                        uid: Some(1),
                        gid: Some(100_000),
                        atime: Some(at(500_000_000)),
                        mtime: None,
                    };
                    assert_eq!(image.set_attr(a, set, now), Ok(()));
                    assert_eq!(self.model.set_attr(b, set, now), Ok(()));
                } else {
                    let mut set = Xattrs::new();
                    for index in 0..random.below(5) {
                        let len = [0, 5, 30, 400][random.index(4)];
                        let value = random.bytes(len);
                        let prefix = ["user.", "trusted.", "security."][random.index(3)];
                        set.insert(format!("{prefix}name{index}").into_bytes(), value);
                    }
                    let done = image.set_xattrs(a, &set);
                    if done != Err(Error::NoSpace) {
                        assert_eq!(done, Ok(()));
                        self.attributes.insert(b, set);
                    }
                }
            }
            13 if !files.is_empty() => {
                let (a, b) = self.find(&files[random.index(files.len())]);
                let done = self.disk.image.link(da, &name, a, now);
                if done != Err(Error::NoSpace) {
                    assert_eq!(done, self.model.link(db, &name, b, now));
                }
            }
            14 | 15 if !all.is_empty() => {
                let path = &all[random.index(all.len())];
                let (last, dir) = path.split_last().expect("a name");
                let (a, b) = self.find(dir);
                let dir =
                    self.model.attr(self.find(path).1).expect("there").kind == FileKind::Directory;
                let image = &mut self.disk.image;
                let (ours, theirs) = if dir {
                    (image.rmdir(a, last, now), self.model.rmdir(b, last, now))
                } else {
                    (image.unlink(a, last, now), self.model.unlink(b, last, now))
                };
                let freed = theirs.clone().unwrap_or_default();
                for gone in &freed {
                    self.attributes.remove(gone);
                }
                assert_eq!(ours.map(|gone| gone.len()), theirs.map(|gone| gone.len()));
            }
            16..=18 if !all.is_empty() => {
                let path = &all[random.index(all.len())];
                let (last, dir) = path.split_last().expect("a name");
                let (a, b) = self.find(dir);
                let (to, to_name) = if random.below(2) == 0 {
                    let to = &all[random.index(all.len())];
                    let (name, dir) = to.split_last().expect("a name");
                    (self.find(dir), name.clone())
                } else {
                    ((da, db), name)
                };
                let mode = [
                    RenameMode::Replace,
                    RenameMode::Replace,
                    RenameMode::NoReplace,
                    RenameMode::Exchange,
                ][random.index(4)];
                let image = &mut self.disk.image;
                let ours = image.rename(a, last, to.0, &to_name, mode, now);
                if ours != Err(Error::NoSpace) {
                    let theirs = self.model.rename(b, last, to.1, &to_name, mode, now);
                    for gone in theirs.iter().flatten() {
                        self.attributes.remove(gone);
                    }
                    assert_eq!(ours.map(|gone| gone.len()), theirs.map(|gone| gone.len()));
                }
            }
            _ => {
                // A file with no name, one that gets a name, and one that goes while it is held.
                let image = &mut self.disk.image;
                let Ok(made) = image.tmpfile(da, node(NodeKind::Regular, 0o600), true, now) else {
                    return;
                };
                let data = random.bytes(9000);
                let wrote = image.write(made, 10, &data, now);
                if random.below(2) == 0 || wrote.is_err() {
                    assert_eq!(image.attr(made).expect("held").nlink, 0);
                    assert_eq!(image.release(made), Ok(vec![made]));
                    assert_eq!(image.attr(made), Err(Error::NotFound));
                    return;
                }
                let kept = self
                    .model
                    .tmpfile(db, node(NodeKind::Regular, 0o600), true, now)
                    .expect("a file");
                assert_eq!(self.model.write(kept, 10, &data, now), Ok(()));
                let named = image.link(da, &name, made, now);
                if named != Err(Error::NoSpace) {
                    assert_eq!(named, self.model.link(db, &name, kept, now));
                }
                image
                    .commit()
                    .expect("a commit with a file that has no name");
                let gone = image.release(made).expect("held");
                let theirs = self.model.release(kept).expect("held");
                assert!(gone.len() == theirs.len() || named == Err(Error::NoSpace));
            }
        }
    }
}

fn names_below(image: &ExtImage, dir: Ino) -> Vec<(Ino, Vec<u8>, FileKind)> {
    image
        .read_dir(dir, None, usize::MAX)
        .expect("a list")
        .into_iter()
        .map(|entry| (entry.ino, entry.name, entry.kind))
        .collect()
}

fn remove_all(image: &mut ExtImage, dir: Ino) {
    for (ino, name, kind) in names_below(image, dir) {
        if kind == FileKind::Directory {
            remove_all(image, ino);
            assert_eq!(image.rmdir(dir, &name, at(8_000)), Ok(vec![ino]));
        } else {
            image.unlink(dir, &name, at(8_000)).expect("a file");
        }
    }
}

fn a_written_image_says_what_a_store_in_memory_does(device: Vec<u8>, seed: u64, steps: u32) {
    let before = ExtImage::open(device.clone()).expect("an ext image");
    let empty = before.space().expect("a device with an end");
    let mut disk = Disk::mount(device);
    let top = disk
        .image
        .create(Ino::ROOT, b"work", node(NodeKind::Directory, 0o755), at(1))
        .expect("a directory");
    // The directory of the image is as the root of the model is.
    let mut pair = Pair {
        disk,
        model: MemStore::new(),
        attributes: BTreeMap::new(),
        top,
        clock: 1_000,
    };
    let mut random = Random(seed);
    for step in 0..steps {
        pair.step(&mut random);
        if step % 100 == 99 {
            pair.disk.write_back();
            let mut again = ExtImage::open(pair.disk.device.clone()).expect("an ext image");
            assert_eq!(again.space(), pair.disk.image.space());
            pair.compare(&mut again);
            let mut now = std::mem::replace(&mut pair.disk.image, again);
            pair.compare(&mut now);
            pair.disk.image = now;
        }
    }
    let device = pair.disk.unmount();
    if let Ok(path) = std::env::var("EXT_RESULT") {
        std::fs::write(path, &device).expect("a place for the image");
    }
    // All that was taken is given back with the files.
    let mut disk = Disk::mount(device);
    remove_all(&mut disk.image, top);
    disk.image
        .rmdir(Ino::ROOT, b"work", at(8_000))
        .expect("an empty directory");
    assert_eq!(disk.image.space(), Some(empty));
    disk.unmount();
}

#[test]
fn files_of_extents_with_checksums_are_written() {
    a_written_image_says_what_a_store_in_memory_does(fixture("ext4-4k"), 1, 1500);
    a_written_image_says_what_a_store_in_memory_does(fixture("ext4-1k-journal"), 2, 1500);
}

#[test]
fn files_of_block_maps_are_written() {
    a_written_image_says_what_a_store_in_memory_does(fixture("ext2-1k"), 3, 1500);
}

#[test]
#[ignore = "takes an image by name"]
fn a_given_image_is_written() {
    let path = std::env::var("EXT_IMAGE").expect("EXT_IMAGE");
    let mut device = std::fs::read(path).expect("an image");
    // A directory Linux made an index of: names go from it, and then the index for new ones.
    let mut disk = Disk::mount(device);
    if let Ok(big) = disk.image.lookup(Ino::ROOT, b"big") {
        let (image, now) = (&mut disk.image, at(2_000));
        let all = names_below(image, big);
        for (_, name, _) in all.iter().step_by(3) {
            image.unlink(big, name, now).expect("a name");
        }
        for index in 0..500 {
            let name = format!("one-more-{index}").into_bytes();
            let made = image.create(big, &name, node(NodeKind::Directory, 0o755), now);
            let up = image.lookup(made.expect("a directory"), b"..");
            assert_eq!(up, Ok(big));
        }
        let moved = image.rename(Ino::ROOT, b"d", big, b"d", RenameMode::Replace, now);
        assert_eq!(moved, Ok(Vec::new()));
        assert_eq!(
            names_below(image, big).len(),
            all.len() - all.len().div_ceil(3) + 501
        );
    }
    device = disk.unmount();
    let seed = std::env::var("EXT_SEED").map_or(4, |seed| seed.parse().expect("a number"));
    a_written_image_says_what_a_store_in_memory_does(device, seed, 6000);
}

/// Does all there is to do to an image, whatever comes of it: it must not stop the kernel,
/// nor take for ever.
fn use_damaged(device: &[u8], random: &mut Random) -> bool {
    let Ok(mut image) = ExtImage::open(device.to_vec()) else {
        return false;
    };
    let now = at(50);
    let _ = image.space();
    let mut known = vec![Ino::ROOT];
    let mut names = vec![b"new".to_vec()];
    let look = |image: &mut ExtImage, known: &mut Vec<Ino>, names: &mut Vec<Vec<u8>>| {
        let mut left = vec![Ino::ROOT];
        while let Some(dir) = left.pop() {
            for entry in image.read_dir(dir, None, 50).into_iter().flatten() {
                if known.len() < 200 && !known.contains(&entry.ino) {
                    known.push(entry.ino);
                    names.push(entry.name);
                    left.push(entry.ino);
                }
            }
        }
        for ino in known.iter() {
            let _ = image.attr(*ino);
            let _ = image.links(*ino);
            let _ = image.parent(*ino);
            let _ = image.readlink(*ino);
            let _ = image.xattrs(*ino);
            let _ = image.seek(*ino, 0, Seek::Hole);
            let _ = image.read(*ino, 3000, &mut [0; 9000]);
        }
    };
    look(&mut image, &mut known, &mut names);
    if image.begin_writing(now).is_err() {
        return false;
    }
    // What is held has attributes whatever happens to it: the kernel takes that for granted.
    let held: Vec<Ino> = (known.iter().copied())
        .filter(|ino| ino.0.is_multiple_of(3) && image.retain(*ino).is_ok())
        .collect();
    for _ in 0..60 {
        for ino in &held {
            assert!(image.attr(*ino).is_ok(), "{ino:?}");
        }
        let (a, b) = (
            known[random.index(known.len())],
            known[random.index(known.len())],
        );
        let name = names[random.index(names.len())].clone();
        let other = names[random.index(names.len())].clone();
        match random.below(12) {
            0 | 1 => {
                let kind = [
                    NodeKind::Regular,
                    NodeKind::Directory,
                    NodeKind::Symlink(vec![b'x'; 300]),
                ][random.index(3)]
                .clone();
                let made = image.create(
                    a,
                    &random.below(1000).to_le_bytes()[..2],
                    node(kind, 0),
                    now,
                );
                known.extend(made);
            }
            2 => drop(image.unlink(a, &name, now)),
            3 => drop(image.rmdir(a, &name, now)),
            4 | 5 => {
                let mode = [RenameMode::Replace, RenameMode::Exchange][random.index(2)];
                let _ = image.rename(a, &name, b, &other, mode, now);
            }
            6 => drop(image.link(a, &other, b, now)),
            7 | 8 => {
                let off = random.below(1 << 20);
                let _ = image.room(a, off, 9000);
                let _ = image.write(a, off, &[7; 9000], now);
            }
            9 => drop(image.truncate(a, random.below(1 << 18), now)),
            10 => {
                let _ = image.punch(a, random.below(1 << 16), random.below(1 << 16), now);
                let _ = image.reserve(a, random.below(1 << 16), random.below(1 << 16));
            }
            _ => {
                let value = vec![1; random.index(900)];
                let _ = image.set_xattrs(a, &Xattrs::from([(b"user.a".to_vec(), value)]));
                if image.retain(b).is_ok() {
                    let _ = image.unlink(a, &name, now);
                    assert!(image.release(b).is_ok());
                }
            }
        }
    }
    look(&mut image, &mut known, &mut names);
    for ino in held {
        assert!(image.release(ino).is_ok());
    }
    let _ = image.commit();
    let _ = image.end_writing();
    let _ = image.unwritten();
    true
}

#[test]
fn a_damaged_image_stops_nothing() {
    let mut random = Random(99);
    let mut used = 0;
    for (name, block) in [
        ("ext2-1k", 1024),
        ("ext4-1k-journal", 1024),
        ("ext4-4k", 4096),
    ] {
        let mut whole = fixture(name);
        // Without the checksums the damage is not found before it is met.
        whole[1024 + 101] &= !0x4;
        let metadata: Vec<usize> = (0..whole.len() / block)
            .filter(|index| {
                let bytes = &whole[index * block..(index + 1) * block];
                // Text is what files hold, which no one looks at.
                bytes.iter().any(|byte| *byte != 0)
                    && bytes.iter().filter(|byte| byte.is_ascii_digit()).count() < block / 2
            })
            .collect();
        for _ in 0..400 {
            let mut device = whole.clone();
            for _ in 0..random.below(12) + 1 {
                let start = metadata[random.index(metadata.len())] * block;
                // Most of it near the start of a block, where the fields that say how much
                // there is are.
                let span = [64, 512, block][random.index(3)];
                let place = start + random.index(span);
                let width = [1, 2, 4][random.index(3)];
                let value = [
                    0,
                    1,
                    0xffff_ffff,
                    0x7fff,
                    12,
                    random.below(1 << 32),
                    random.below(5000),
                ][random.index(7)];
                let end = (place + width).min(device.len());
                device[place..end].copy_from_slice(&value.to_le_bytes()[..end - place]);
            }
            used += u32::from(use_damaged(&device, &mut random));
        }
    }
    assert!(used > 300, "only {used} of the images could be mounted");
}

#[test]
fn the_flags_of_chattr_are_in_the_image_and_go_to_new_files() {
    const NODUMP: u32 = 0x40;
    const TOPDIR: u32 = 0x2_0000;
    let mut disk = Disk::mount(fixture("ext4-4k"));
    let node = |kind| NewInode {
        kind,
        perm: 0o755,
        uid: 0,
        gid: 0,
    };
    let now = at(2_000);
    let made = disk
        .image
        .create(Ino::ROOT, b"flagged", node(NodeKind::Directory), now);
    let dir = made.expect("a directory");
    let own = disk.image.flags(dir).expect("an ext image keeps them");
    let set = disk.image.set_flags(dir, own | NODUMP | TOPDIR, now);
    assert_eq!(set, Ok(()));
    let file = disk.image.create(dir, b"f", node(NodeKind::Regular), now);
    let file = file.expect("a file");
    let flags = disk.image.flags(file).expect("flags");
    assert_eq!(
        flags & (NODUMP | TOPDIR),
        NODUMP,
        "what is a directory's stays there"
    );
    for refused in [
        flags | TOPDIR,
        flags ^ 0x8_0000,
        flags | 0x4000,
        flags | 0x8000_0000,
    ] {
        let set = disk.image.set_flags(file, refused, now);
        assert_eq!(set, Err(Error::Unsupported), "{refused:#x}");
    }
    assert_eq!(disk.image.set_flags(file, flags | 0x4, now), Ok(()));
    disk.write_back();
    let image = ExtImage::open(disk.device).expect("an ext image");
    assert_eq!(image.flags(file), Some(flags | 0x4));
    assert_eq!(image.flags(dir), Some(own | NODUMP | TOPDIR));
}
