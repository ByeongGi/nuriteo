//! Images that `mksquashfs` of squashfs-tools 4.6 made from one tree of files, with each
//! compression that is read, and read back.

use system_storage::squash::SquashImage;
use system_storage::{Error, FileKind, FileStore, Ino, NewInode, NodeKind, Timespec};

const KINDS: [&str; 3] = ["gzip", "zstd", "lz4"];

fn bytes(kind: &str) -> Vec<u8> {
    let path = format!(
        "{}/tests/fixtures/squash-{kind}.img",
        env!("CARGO_MANIFEST_DIR")
    );
    std::fs::read(path).expect("the fixture is there")
}

fn find(image: &SquashImage, path: &str) -> Ino {
    path.split('/').fold(Ino::ROOT, |dir, name| {
        image
            .lookup(dir, name.as_bytes())
            .unwrap_or_else(|err| panic!("{name} of {path}: {err}"))
    })
}

fn contents(image: &mut SquashImage, path: &str) -> Vec<u8> {
    let ino = find(image, path);
    let size = usize::try_from(image.attr(ino).expect("an inode").size).expect("small");
    let mut data = vec![0; size + 10];
    let read = image.read(ino, 0, &mut data).expect("a read");
    assert_eq!(read, size, "{path}");
    data.truncate(read);
    data
}

fn names(image: &SquashImage, dir: Ino) -> Vec<String> {
    let entries = image.read_dir(dir, None, usize::MAX).expect("a directory");
    let name = |entry: system_storage::DirEntry| String::from_utf8(entry.name).expect("text");
    entries.into_iter().map(name).collect()
}

#[test]
fn the_tree_is_read_whatever_it_is_compressed_with() {
    for kind in KINDS {
        let mut image =
            SquashImage::open(bytes(kind)).unwrap_or_else(|err| panic!("{kind}: {err}"));
        assert_eq!(
            names(&image, Ino::ROOT),
            ["disk", "hello", "link", "many", "sub", "zeros"]
        );
        // Blocks with a tail in a fragment, a file that is a fragment, and blocks not stored.
        let numbers: String = (1..=3000).map(|n| format!("{n}\n")).collect();
        assert_eq!(contents(&mut image, "sub/nums"), numbers.as_bytes());
        assert_eq!(contents(&mut image, "hello"), b"hello\n");
        let mut zeros = vec![0; 20_000];
        zeros.extend_from_slice(b"end\n");
        assert_eq!(contents(&mut image, "zeros"), zeros);
        let nums = find(&image, "sub/nums");
        let mut part = [0; 8];
        let at = numbers.find("\n2000\n").expect("there") as u64;
        assert_eq!(image.read(nums, at, &mut part).expect("a read"), 8);
        assert_eq!(&part, b"\n2000\n20");

        // A directory of more than one block of names, read in parts as well.
        let many = find(&image, "many");
        let mut expected: Vec<String> = (1..=300).map(|n| format!("file-{n}")).collect();
        expected.sort();
        assert_eq!(names(&image, many), expected);
        assert_eq!(contents(&mut image, "many/file-299"), b"299\n");
        let after = image.read_dir(many, Some(b"file-10"), 2).expect("a part");
        let after: Vec<_> = after.into_iter().map(|entry| entry.name).collect();
        assert_eq!(after, [b"file-100".to_vec(), b"file-101".to_vec()]);
        assert_eq!(image.lookup(many, b"file-301"), Err(Error::NotFound));

        // What the inodes say.
        let hello = find(&image, "hello");
        assert_eq!(find(&image, "sub/again"), hello, "one file with two names");
        let attr = image.attr(hello).expect("an inode");
        assert_eq!(attr.kind, FileKind::Regular);
        assert_eq!((attr.perm, attr.nlink, attr.size), (0o4755, 2, 6));
        assert_eq!(attr.mtime.sec, 1_700_000_000);
        let link = find(&image, "link");
        assert_eq!(image.readlink(link).expect("a link"), b"hello");
        let attr = image.attr(link).expect("an inode");
        assert_eq!((attr.uid, attr.gid), (1000, 100));
        let disk = image.attr(find(&image, "disk")).expect("an inode");
        assert_eq!(disk.kind, FileKind::BlockDev);
        let sub = find(&image, "sub");
        assert_eq!(image.parent(sub).expect("a directory"), Ino::ROOT);

        // Attributes, whose names come with what they begin with.
        let on_hello = image.xattrs(hello).expect("attributes");
        assert_eq!(
            on_hello.into_iter().collect::<Vec<_>>(),
            [(b"user.note".to_vec(), b"kept".to_vec())]
        );
        let on_sub = image.xattrs(sub).expect("attributes");
        assert_eq!(
            on_sub.into_iter().collect::<Vec<_>>(),
            [(b"trusted.what".to_vec(), vec![0, 1, 0xff])]
        );
        assert!(image.xattrs(link).expect("none").is_empty());
    }
}

#[test]
fn an_image_is_not_written() {
    let mut image = SquashImage::open(bytes("gzip")).expect("an image");
    let now = Timespec::default();
    let new = NewInode {
        kind: NodeKind::Regular,
        perm: 0o644,
        uid: 0,
        gid: 0,
    };
    let made = image.create(Ino::ROOT, b"new", new, now);
    assert_eq!(made, Err(Error::NotPermitted));
    let hello = find(&image, "hello");
    assert_eq!(image.write(hello, 0, b"x", now), Err(Error::NotPermitted));
}

/// An image comes from anyone: whatever byte of it is wrong, it is an error and no panic.
#[test]
fn a_damaged_image_is_an_error_at_worst() {
    assert!(SquashImage::open(Vec::new()).is_err());
    assert!(SquashImage::open(vec![0; 4096]).is_err());
    for kind in KINDS {
        let whole = bytes(kind);
        for cut in (0..whole.len()).step_by(397) {
            walk(whole[..cut].to_vec());
        }
        let interesting = (0..96).chain((96..whole.len()).step_by(41));
        for at in interesting {
            for flip in [0xff, 0x80, 0x01] {
                let mut damaged = whole.clone();
                damaged[at] ^= flip;
                walk(damaged);
            }
        }
    }
}

/// Reads what there is, as far as it goes.
fn walk(data: Vec<u8>) {
    let Ok(mut image) = SquashImage::open(data) else {
        return;
    };
    let mut buffer = vec![0; 4096];
    for dir in ["", "sub", "many"] {
        let dir = if dir.is_empty() {
            Ino::ROOT
        } else {
            let Ok(found) = image.lookup(Ino::ROOT, dir.as_bytes()) else {
                continue;
            };
            found
        };
        for entry in image.read_dir(dir, None, 8).unwrap_or_default() {
            let Ok(ino) = image.lookup(dir, &entry.name) else {
                continue;
            };
            let _ = image.attr(ino);
            let _ = image.xattrs(ino);
            let _ = image.readlink(ino);
            let _ = image.read(ino, 4090, &mut buffer);
        }
    }
}
