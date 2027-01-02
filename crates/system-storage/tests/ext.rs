//! Images that `mke2fs` of e2fsprogs 1.47 made from one tree of files, read back.
//!
//! The fixtures hold the 4 KiB chunks of each image that are not all zeros: the number of
//! chunks, then each as its index and its bytes.

use system_storage::ext::ExtImage;
use system_storage::{Error, FileKind, FileStore, Ino, NewInode, NodeKind, Timespec};

fn image(name: &str) -> ExtImage {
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
    ExtImage::open(data).expect("an ext image")
}

fn find(image: &ExtImage, path: &str) -> Ino {
    path.split('/')
        .filter(|part| !part.is_empty())
        .fold(Ino::ROOT, |dir, name| {
            image
                .lookup(dir, name.as_bytes())
                .unwrap_or_else(|err| panic!("{name} of {path}: {err}"))
        })
}

fn contents(image: &mut ExtImage, path: &str) -> Vec<u8> {
    let ino = find(image, path);
    let size = usize::try_from(image.attr(ino).expect("an inode").size).expect("small");
    let mut data = vec![0; size + 10];
    let read = image.read(ino, 0, &mut data).expect("a read");
    assert_eq!(read, size, "{path}");
    data.truncate(read);
    data
}

fn numbers(up_to: u32) -> Vec<u8> {
    (1..=up_to)
        .flat_map(|n| format!("{n}\n").into_bytes())
        .collect()
}

fn names(image: &ExtImage, path: &str) -> Vec<String> {
    let dir = find(image, path);
    image
        .read_dir(dir, None, usize::MAX)
        .expect("a directory")
        .into_iter()
        .map(|entry| String::from_utf8(entry.name).expect("text"))
        .collect()
}

/// What every image holds, whichever way its blocks are found.
fn the_tree_is_read(name: &str, block: u64, big: u32) {
    let mut image = image(name);
    assert_eq!(image.block_size(), block);

    assert_eq!(
        names(&image, "/"),
        [
            "empty",
            "hello",
            "link",
            "long-link",
            "lost+found",
            "many",
            "null",
            "pipe",
            "sparse",
            "sub"
        ]
    );
    assert_eq!(names(&image, "/sub"), ["big", "deep", "hard"]);
    assert_eq!(names(&image, "/sub/deep"), [] as [&str; 0]);
    let many = names(&image, "/many");
    assert_eq!(many.len(), 60);
    assert!(many.is_sorted());

    // Files: what they hold, their bits, owner, links and times.
    assert_eq!(contents(&mut image, "/hello"), b"hello\n");
    assert_eq!(contents(&mut image, "/empty"), b"");
    assert_eq!(
        contents(&mut image, "/many/file-with-a-longish-name-37"),
        b"37\n"
    );
    assert_eq!(contents(&mut image, "/sub/big"), numbers(big));
    let hello = image.attr(find(&image, "/hello")).expect("an inode");
    assert_eq!(
        (hello.kind, hello.perm, hello.nlink),
        (FileKind::Regular, 0o4755, 2)
    );
    assert_eq!(hello.mtime.sec, 981_173_106, "2001-02-03 04:05:06");
    assert_eq!(
        find(&image, "/hello"),
        find(&image, "/sub/hard"),
        "one file by two names"
    );
    let sub = image.attr(find(&image, "/sub")).expect("an inode");
    assert_eq!(
        (sub.kind, sub.perm, sub.uid, sub.gid),
        (FileKind::Directory, 0o750, 1000, 5)
    );

    // A hole reads as zeros, and what is after it is there.
    let sparse = contents(&mut image, "/sparse");
    assert_eq!(sparse.len(), 200_006);
    assert!(sparse[..200_001].iter().all(|byte| *byte == 0));
    assert_eq!(&sparse[200_001..], b"tail\n");
    let ino = find(&image, "/sub/big");
    let mut middle = [0; 7];
    assert_eq!(image.read(ino, 5000, &mut middle), Ok(7));
    assert_eq!(middle, numbers(big)[5000..5007]);
    assert_eq!(image.read(ino, u64::MAX / 2, &mut middle), Ok(0));

    // Links, short and long; a device and a pipe.
    assert_eq!(image.readlink(find(&image, "/link")), Ok(b"hello".to_vec()));
    let long = image.readlink(find(&image, "/long-link")).expect("a link");
    assert_eq!(long.len(), 87);
    assert!(long.starts_with(b"sub/deep/a-name-that-is-long-enough"));
    let null = image.attr(find(&image, "/null")).expect("an inode");
    assert_eq!((null.kind, null.rdev), (FileKind::CharDev, (1 << 8) | 3));
    assert_eq!(
        image.attr(find(&image, "/pipe")).expect("an inode").kind,
        FileKind::Fifo
    );
    assert_eq!(image.readlink(find(&image, "/hello")), Err(Error::Invalid));

    // Up from a directory, and the name a node is found by.
    let deep = find(&image, "/sub/deep");
    assert_eq!(image.parent(deep), Ok(find(&image, "/sub")));
    assert_eq!(image.parent(find(&image, "/sub")), Ok(Ino::ROOT));
    assert_eq!(image.parent(Ino::ROOT), Ok(Ino::ROOT));
    assert_eq!(
        image.links(deep),
        Ok(vec![(find(&image, "/sub"), b"deep".to_vec())])
    );
    assert_eq!(image.links(Ino::ROOT), Ok(Vec::new()));
    let big = find(&image, "/sub/big");
    assert_eq!(
        image.links(big),
        Ok(vec![(find(&image, "/sub"), b"big".to_vec())])
    );

    // A directory is listed in pieces, by the name the last piece ended with.
    let dir = find(&image, "/many");
    let first = image.read_dir(dir, None, 25).expect("a directory");
    let rest = image
        .read_dir(dir, Some(&first[24].name), usize::MAX)
        .expect("a directory");
    assert_eq!((first.len(), rest.len()), (25, 35));
    assert!(
        first
            .iter()
            .chain(&rest)
            .all(|entry| entry.kind == FileKind::Regular)
    );

    // What is not there, and what is not done.
    assert_eq!(image.lookup(Ino::ROOT, b"none"), Err(Error::NotFound));
    assert_eq!(
        image.lookup(find(&image, "/hello"), b"x"),
        Err(Error::NotDir)
    );
    assert_eq!(image.attr(Ino(1_000_000)), Err(Error::NotFound));
    let now = Timespec::default();
    assert_eq!(image.write(big, 0, b"x", now), Err(Error::ReadOnly));
    assert_eq!(image.unlink(Ino::ROOT, b"hello", now), Err(Error::ReadOnly));
    let node = NewInode {
        kind: NodeKind::Regular,
        perm: 0o644,
        uid: 0,
        gid: 0,
    };
    assert_eq!(
        image.create(Ino::ROOT, b"new", node, now),
        Err(Error::ReadOnly)
    );
    assert!(image.usage().bytes > 0 && image.usage().inodes > 70);
}

#[test]
fn an_ext4_image_is_read_by_its_extents() {
    the_tree_is_read("ext4-1k-journal", 1024, 3000);
}

#[test]
fn an_ext4_image_of_larger_blocks_is_read() {
    the_tree_is_read("ext4-4k", 4096, 3000);
}

#[test]
fn an_ext2_image_is_read_by_its_block_map_through_two_levels() {
    // 288894 bytes in blocks of 1 KiB: past the twelve direct blocks and the 256 of the
    // first level.
    the_tree_is_read("ext2-1k", 1024, 50000);
}

#[test]
fn what_is_no_ext_image_or_one_with_more_than_is_read_is_refused() {
    assert_eq!(ExtImage::open(Vec::new()).err(), Some(Error::Invalid));
    assert_eq!(ExtImage::open(vec![0; 8192]).err(), Some(Error::Invalid));
    let path = format!(
        "{}/tests/fixtures/ext4-4k.chunks",
        env!("CARGO_MANIFEST_DIR")
    );
    let stored = std::fs::read(path).expect("the fixture is there");
    // The first chunk has the superblock at 1024; the incompatible features are at 96 in it.
    let mut first = stored[8..8 + 4096].to_vec();
    // Its checksum is not looked at once a feature is not known.
    for feature in [0x10_u32, 0x8000, 0x1_0000, 0x2_0000] {
        let mut changed = first.clone();
        let at = 1024 + 96;
        let features = u32::from_le_bytes(changed[at..at + 4].try_into().expect("four bytes"));
        changed[at..at + 4].copy_from_slice(&(features | feature).to_le_bytes());
        assert_eq!(
            ExtImage::open(changed).err(),
            Some(Error::Invalid),
            "{feature:#x}"
        );
    }
    first.truncate(2048);
    assert!(matches!(ExtImage::open(first), Err(Error::Corrupt(_))));
}
