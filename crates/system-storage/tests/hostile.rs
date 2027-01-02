//! Images made to stop who reads them: each was found to, before what it does was refused. The
//! memory of this program is counted, as what an image makes of little has to have an end.

mod common;

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

use common::{bounded, ext_fixture};
use system_storage::ext::ExtImage;
use system_storage::squash::SquashImage;
use system_storage::{Error, FileStore, Ino, NewInode, NodeKind, Timespec, Xattrs};

struct Counted;

static USED: AtomicUsize = AtomicUsize::new(0);
static MOST: AtomicUsize = AtomicUsize::new(0);

#[allow(unsafe_code)]
// SAFETY: every call goes to the allocator of the system as it came.
unsafe impl GlobalAlloc for Counted {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let used = USED.fetch_add(layout.size(), Ordering::Relaxed) + layout.size();
        MOST.fetch_max(used, Ordering::Relaxed);
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, at: *mut u8, layout: Layout) {
        USED.fetch_sub(layout.size(), Ordering::Relaxed);
        unsafe { System.dealloc(at, layout) }
    }
}

#[global_allocator]
static MEMORY: Counted = Counted;

/// The tests take turns, so that what one uses is not counted for another.
static TURN: Mutex<()> = Mutex::new(());

/// Runs `test` within ten seconds and returns the most memory it used at once, in MiB.
fn memory_of(test: impl FnOnce() + Send + 'static) -> usize {
    let _turn = TURN
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let before = USED.load(Ordering::Relaxed);
    MOST.store(before, Ordering::Relaxed);
    bounded(60, test);
    (MOST.load(Ordering::Relaxed) - before) >> 20
}

const NOW: Timespec = Timespec {
    sec: 1_700_000_000,
    nsec: 0,
};

fn new(kind: NodeKind) -> NewInode {
    NewInode {
        kind,
        perm: 0o755,
        uid: 0,
        gid: 0,
    }
}

fn u32_at(data: &[u8], at: usize) -> usize {
    u32::from_le_bytes(data[at..at + 4].try_into().expect("four bytes")) as usize
}

fn put_u32(data: &mut [u8], at: usize, value: usize) {
    let value = u32::try_from(value).expect("32 bits");
    data[at..at + 4].copy_from_slice(&value.to_le_bytes());
}

/// An ext2 image of blocks of 1 KiB with what `change` makes in it, as it is on its device.
fn ext2(change: impl FnOnce(&mut ExtImage)) -> Vec<u8> {
    let mut device = ext_fixture("ext2-1k");
    let mut image = ExtImage::open(device.clone()).expect("an image");
    image.begin_writing(NOW).expect("it is written");
    change(&mut image);
    image.end_writing().expect("it is whole");
    for (at, bytes) in image.unwritten().pieces {
        let at = usize::try_from(at).expect("small");
        device[at..at + bytes.len()].copy_from_slice(&bytes);
    }
    device
}

/// Where the inode `ino` is on the device: the first group has them all here.
fn inode_at(device: &[u8], ino: Ino) -> usize {
    let size = usize::from(u16::from_le_bytes([device[1024 + 88], device[1024 + 89]]));
    let each = u32_at(device, 1024 + 40);
    let number = if ino == Ino::ROOT { 2 } else { ino.0 };
    let index = usize::try_from(number).expect("small") - 1;
    let table = u32_at(device, 2048 + index / each * 32 + 8);
    table * 1024 + index % each * size
}

fn find(image: &ExtImage, dir: Ino, name: &str) -> Ino {
    image.lookup(dir, name.as_bytes()).expect("it is there")
}

#[test]
fn inodes_of_a_size_that_is_no_power_of_two_are_refused() {
    let mut device = ext_fixture("ext2-1k");
    let table = u32_at(&device, 2048 + 8) * 1024;
    let root: Vec<u8> = device[table + 128..table + 256].to_vec();
    device[1024 + 88] = 129;
    device[table + 129..table + 257].copy_from_slice(&root);
    assert!(matches!(ExtImage::open(device), Err(Error::Corrupt(_))));
}

#[test]
fn a_directory_that_says_it_is_in_another_is_let_go_of_all_the_same() {
    let mut numbers = Vec::new();
    let mut device = ext2(|image| {
        let pp = image
            .create(Ino::ROOT, b"pp", new(NodeKind::Directory), NOW)
            .expect("pp");
        let qq = image
            .create(Ino::ROOT, b"qq", new(NodeKind::Directory), NOW)
            .expect("qq");
        let dd = image
            .create(pp, b"dd", new(NodeKind::Directory), NOW)
            .expect("dd");
        numbers = vec![pp, qq, dd];
    });
    let [pp, qq, dd] = numbers[..] else {
        unreachable!("three were made")
    };
    // `..` of it is the second entry of its first block.
    let block = u32_at(&device, inode_at(&device, dd) + 40) * 1024;
    assert_eq!(u32_at(&device, block + 12) as u64, pp.0);
    put_u32(
        &mut device,
        block + 12,
        usize::try_from(qq.0).expect("small"),
    );

    let mut image = ExtImage::open(device).expect("an image");
    image.begin_writing(NOW).expect("it is written");
    assert!(matches!(image.lookup(pp, b"dd"), Err(Error::Corrupt(_))));
    // Who has the number of it already holds and releases it as any other.
    image.retain(qq).expect("qq is there");
    image.retain(dd).expect("dd is there");
    assert_eq!(image.rmdir(pp, b"dd", NOW), Ok(Vec::new()));
    assert_eq!(image.release(dd), Ok(vec![dd]));
    assert_eq!(image.release(qq), Ok(Vec::new()));
    assert!(image.attr(qq).is_ok());
}

#[test]
fn an_inode_in_use_is_not_given_to_a_new_file() {
    let mut device = ext2(|_| {});
    let sub = find(
        &ExtImage::open(device.clone()).expect("an image"),
        Ino::ROOT,
        "sub",
    );
    // The bitmap of inodes says that it is free, and so the first one that is.
    let map = u32_at(&device, 2048 + 4) * 1024;
    let bit = usize::try_from(sub.0).expect("small") - 1;
    device[map + bit / 8] &= !(1 << (bit % 8));
    let mut image = ExtImage::open(device).expect("an image");
    image.begin_writing(NOW).expect("it is written");
    let _ = image.read_dir(sub, None, usize::MAX);
    for turn in 0..3_u8 {
        let made = image.create(Ino::ROOT, &[b'a', b'0' + turn], new(NodeKind::Regular), NOW);
        assert!(matches!(made, Err(Error::Corrupt(_))), "{made:?}");
    }
    assert_eq!(image.unlink(sub, b"big", NOW).map(|gone| gone.len()), Ok(1));
}

#[test]
fn an_attribute_with_a_name_of_two_kinds_is_refused() {
    let name = [&b"user."[..], &[b'n'; 255]].concat();
    let mut hello = Ino(0);
    let mut device = ext2(|image| {
        hello = find(image, Ino::ROOT, "hello");
        let all = Xattrs::from([(name.clone(), b"v".to_vec())]);
        image.set_xattrs(hello, &all).expect("there is room");
    });
    let block = u32_at(&device, inode_at(&device, hello) + 104) * 1024;
    assert_eq!(device[block + 32..block + 34], [255, 1]);
    device[block + 33] = 2;
    let mut image = ExtImage::open(device).expect("an image");
    image.begin_writing(NOW).expect("it is written");
    assert!(matches!(image.xattrs(hello), Err(Error::Corrupt(_))));
    let long = [&b"system.posix_acl_access"[..], &[b'n'; 255]].concat();
    for name in [long, [&name[..], b"n"].concat()] {
        let all = Xattrs::from([(name, b"v".to_vec())]);
        assert_eq!(image.set_xattrs(hello, &all), Err(Error::NameTooLong));
    }
}

#[test]
fn a_file_with_blocks_that_says_it_has_none_keeps_them() {
    let mut file = Ino(0);
    let mut device = ext2(|image| {
        file = image
            .create(Ino::ROOT, b"f", new(NodeKind::Regular), NOW)
            .expect("a file");
        image
            .write(file, 0, &[7; 3000], NOW)
            .expect("there is room");
    });
    // `i_blocks`.
    let at = inode_at(&device, file) + 28;
    put_u32(&mut device, at, 0);
    let mut image = ExtImage::open(device).expect("an image");
    image.begin_writing(NOW).expect("it is written");
    let before = image.usage().bytes;
    image.write(file, 1000, &[8; 10], NOW).expect("it has room");
    assert_eq!(image.usage().bytes, before, "no block is taken again");
    let mut read = vec![0; 3000];
    assert_eq!(image.read(file, 0, &mut read), Ok(3000));
    assert_eq!((read[999], read[1000], read[1010]), (7, 8, 7));
}

#[test]
fn a_map_many_files_have_is_not_held_for_each() {
    const FILES: u32 = 32;
    let mut files = Vec::new();
    let mut device = ext2(|image| {
        let map = image
            .create(Ino::ROOT, b"map", new(NodeKind::Regular), NOW)
            .expect("a file");
        image
            .write(map, 0, &[0; 101 << 10], NOW)
            .expect("there is room");
        files.push(map);
        for index in 0..FILES {
            let name = format!("file-{index}").into_bytes();
            files.push(
                image
                    .create(Ino::ROOT, &name, new(NodeKind::Regular), NOW)
                    .expect("a file"),
            );
        }
    });
    // The blocks of the first file: the first of them names the others, and each of those the
    // same two blocks in turn, which are never one run.
    let own = inode_at(&device, files[0]) + 40;
    let indirect = u32_at(&device, own + 12 * 4) * 1024;
    let mut blocks: Vec<usize> = (0..12).map(|at| u32_at(&device, own + at * 4)).collect();
    blocks.extend((0..89).map(|at| u32_at(&device, indirect + at * 4)));
    let (top, maps) = blocks.split_first().expect("101 blocks");
    for (index, map) in maps.iter().enumerate() {
        put_u32(&mut device, top * 1024 + index * 4, *map);
        for name in 0..256 {
            put_u32(&mut device, map * 1024 + name * 4, blocks[name % 2 * 2]);
        }
    }
    for file in &files[1..] {
        let at = inode_at(&device, *file);
        put_u32(&mut device, at + 4, 20 << 20);
        put_u32(&mut device, at + 40 + 13 * 4, *top);
    }
    let used = memory_of(move || {
        let mut image = ExtImage::open(device).expect("an image");
        for file in &files[1..] {
            assert_eq!(image.read(*file, 1 << 20, &mut [0; 10]), Ok(10));
        }
    });
    // All of them would be 25 MiB.
    assert!(used < 16, "{used} MiB");
}

/// What `lz4` makes of `data` that repeats itself after `periods`, good enough for a bomb.
fn lz4(data: &[u8], periods: &[usize]) -> Vec<u8> {
    fn length(out: &mut Vec<u8>, mut left: usize) {
        while left >= 255 {
            out.push(255);
            left -= 255;
        }
        out.push(u8::try_from(left).expect("below 255"));
    }
    let (mut out, mut plain, mut at) = (Vec::new(), 0, 0);
    while at < data.len() {
        let same = |period: &usize| {
            let from = at.checked_sub(*period);
            let same = from.map_or(0, |from| {
                let pairs = data[at..].iter().zip(&data[from..]);
                pairs.take_while(|(a, b)| a == b).count()
            });
            (same, *period)
        };
        let (same, period) = periods.iter().map(same).max().expect("a period");
        // The last bytes are to be plain ones.
        let same = same.min((data.len() - at).saturating_sub(5));
        if same < 8 {
            at += 1;
            continue;
        }
        let (before, more) = (at - plain, same - 4);
        let token = before.min(15) << 4 | more.min(15);
        out.push(u8::try_from(token).expect("a byte"));
        if before >= 15 {
            length(&mut out, before - 15);
        }
        out.extend_from_slice(&data[plain..at]);
        out.extend_from_slice(&u16::try_from(period).expect("near").to_le_bytes());
        if more >= 15 {
            length(&mut out, more - 15);
        }
        at += same;
        plain = at;
    }
    let before = data.len() - plain;
    out.push(u8::try_from(before.min(15) << 4).expect("a byte"));
    if before >= 15 {
        length(&mut out, before - 15);
    }
    out.extend_from_slice(&data[plain..]);
    out
}

/// The image with `blocks` of metadata for the directory of its root, which says it is `size`
/// bytes long.
fn with_root(blocks: &[Vec<u8>], size: u32) -> Vec<u8> {
    let path = format!(
        "{}/tests/fixtures/squash-lz4.img",
        env!("CARGO_MANIFEST_DIR")
    );
    let mut image = std::fs::read(path).expect("the fixture is there");
    let (inodes, dirs) = (u32_at(&image, 64), u32_at(&image, 72));
    let start = image.len();
    for block in blocks {
        image.extend_from_slice(&u16::try_from(block.len()).expect("small").to_le_bytes());
        image.extend_from_slice(block);
    }
    // A directory in the longer form, in a block of its own that is not compressed.
    let at = image.len();
    let mut inode = Vec::new();
    for short in [8_u16, 0o755, 0, 0] {
        inode.extend_from_slice(&short.to_le_bytes());
    }
    let start = u32::try_from(start - dirs).expect("behind it");
    for long in [0, 4000, 2, size, start, 4000, 0, u32::MAX] {
        inode.extend_from_slice(&long.to_le_bytes());
    }
    image.extend_from_slice(&(0x8000 | 40_u16).to_le_bytes());
    image.extend_from_slice(&inode);
    let length = image.len() as u64;
    image[40..48].copy_from_slice(&length.to_le_bytes());
    let root = ((at - inodes) as u64) << 16;
    image[32..40].copy_from_slice(&root.to_le_bytes());
    image
}

/// Entries of a directory as `names` are, in rows of 256.
fn entries(names: impl Iterator<Item = Vec<u8>>) -> Vec<u8> {
    let mut all = Vec::new();
    for (index, name) in names.enumerate() {
        if index % 256 == 0 {
            for word in [255_u32, 0, 1] {
                all.extend_from_slice(&word.to_le_bytes());
            }
        }
        let length = u16::try_from(name.len() - 1).expect("short");
        for short in [0, 0, 2, length] {
            all.extend_from_slice(&short.to_le_bytes());
        }
        all.extend_from_slice(&name);
    }
    all
}

#[test]
fn a_directory_of_one_block_many_times_is_not_expanded() {
    const TIMES: u32 = 8000;
    // Rows of whole entries that fill the block, so that one goes on after another.
    let mut block = entries(std::iter::repeat_n(b"a".to_vec(), 903));
    block.extend_from_slice(&entries(std::iter::once(vec![b'a'; 9]))[12..]);
    block[3 * 2316] = 135;
    assert_eq!(block.len(), 8192);
    let small = lz4(&block, &[9, 2316]);
    assert!(small.len() < 120, "{} bytes", small.len());
    let blocks = vec![small; TIMES as usize];
    let image = with_root(&blocks, TIMES * 8192 + 3);
    let used = memory_of(move || {
        let image = SquashImage::open(image).expect("an image");
        for _ in 0..50 {
            assert!(matches!(
                image.lookup(Ino::ROOT, b"z"),
                Err(Error::Corrupt(_))
            ));
            assert!(image.read_dir(Ino::ROOT, None, usize::MAX).is_err());
        }
    });
    assert!(used < 8, "{used} MiB");
}

#[test]
fn a_directory_is_looked_through_and_not_held() {
    // Whole rows of names, which are in order: 3 MiB before they were compressed.
    let all = entries((0..199_936).map(|index| format!("{index:06}").into_bytes()));
    let blocks: Vec<Vec<u8>> = all
        .chunks(8192)
        .map(|chunk| lz4(chunk, &[14, 140, 1400]))
        .collect();
    let size = u32::try_from(all.len()).expect("small");
    let image = with_root(&blocks, size + 3);
    let length = image.len() >> 20;
    let used = memory_of(move || {
        let image = SquashImage::open(image).expect("an image");
        for _ in 0..5 {
            assert_eq!(image.lookup(Ino::ROOT, b"2"), Err(Error::NotFound));
        }
        let listed = image.read_dir(Ino::ROOT, Some(b"199933"), 10);
        let names: Vec<_> = listed
            .expect("a directory")
            .into_iter()
            .map(|entry| entry.name)
            .collect();
        assert_eq!(names, [b"199934", b"199935"]);
    });
    assert!(used < 4 + length, "{used} MiB");
}

#[test]
fn a_directory_larger_than_any_is_refused() {
    let block = lz4(&entries(std::iter::once(b"a".to_vec())), &[9]);
    let image = with_root(&[block], u32::MAX);
    let image = SquashImage::open(image).expect("an image");
    assert!(matches!(
        image.lookup(Ino::ROOT, b"a"),
        Err(Error::Corrupt(_))
    ));
}
