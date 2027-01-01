//! overlayfs: what several directories show as one, and what is stored in the upper one when
//! it changes. What is expected here is what Linux does with the same layers.

#![cfg(feature = "kernel")]

mod common;

use common::{call, cstr, errno, len, openat};
use system_core::abi::{Errno, FrameBuilder, Stat, nr, open};
use system_core::host::TestHost;
use system_core::{Kernel, Pid, ProcessImage, TaskId};

const CWD: i64 = -100;
const MS_RDONLY: i64 = 1;
const MS_REMOUNT: i64 = 32;
const MNT_DETACH: i64 = 2;
const CLONE_NEWNS: i64 = 0x2_0000;
const CLONE_NEWUSER: i64 = 0x1000_0000;
const AT_REMOVEDIR: i64 = 0x200;
const AT_EMPTY_PATH: i64 = 0x1000;
const AT_SYMLINK_NOFOLLOW: i64 = 0x100;
const AT_SYMLINK_FOLLOW: i64 = 0x400;
const RENAME_NOREPLACE: i64 = 1;
const RENAME_EXCHANGE: i64 = 2;
const RENAME_WHITEOUT: i64 = 4;
const S_IFCHR: i64 = 0o020_000;
const S_IFMT: u32 = 0o170_000;
const OPAQUE: &str = "trusted.overlay.opaque";
/// The options most tests mount with.
const USUAL: &str = "lowerdir=/o/l1:/o/l2,upperdir=/o/u,workdir=/o/w";

struct Machine {
    kernel: Kernel,
    root: TaskId,
}

impl Machine {
    /// A machine with the directories layers are made in: `l1` over `l2`, `u`, `w` and `m`.
    fn new() -> Self {
        let mut kernel = Kernel::new(TestHost::default());
        let _ = common::first(&mut kernel);
        let root = process(&mut kernel, true);
        let mut m = Self { kernel, root };
        m.dirs(&["/o", "/o/l1", "/o/l2", "/o/u", "/o/w", "/o/m"]);
        m
    }

    fn mount_as(&mut self, task: TaskId, names: [&str; 3], flags: i64, data: &str) -> i64 {
        let [source, at, fs] = names;
        let mut frame = FrameBuilder::new(nr::MOUNT, 1);
        frame
            .input(0, &cstr(source))
            .input(1, &cstr(at))
            .input(2, &cstr(fs))
            .arg(3, flags)
            .input(4, &cstr(data));
        call(&mut self.kernel, task, &frame).0
    }

    /// Mounts an overlay on `/o/m`.
    fn overlay(&mut self, data: &str) -> i64 {
        let root = self.root;
        self.mount_as(root, ["ov", "/o/m", "overlay"], 0, data)
    }

    fn umount(&mut self, at: &str, flags: i64) -> i64 {
        let mut frame = FrameBuilder::new(nr::UMOUNT2, 1);
        frame.input(0, &cstr(at)).arg(1, flags);
        call(&mut self.kernel, self.root, &frame).0
    }

    fn path_as(&mut self, task: TaskId, number: u32, path: &str, args: &[i64]) -> i64 {
        let mut frame = FrameBuilder::new(number, 1);
        frame.arg(0, CWD).input(1, &cstr(path));
        for (index, arg) in args.iter().enumerate() {
            frame.arg(index + 2, *arg);
        }
        call(&mut self.kernel, task, &frame).0
    }

    fn path(&mut self, number: u32, path: &str, args: &[i64]) -> i64 {
        let root = self.root;
        self.path_as(root, number, path, args)
    }

    fn two(&mut self, number: u32, from: &str, to: &str, flags: i64) -> i64 {
        let mut frame = FrameBuilder::new(number, 1);
        frame
            .arg(0, CWD)
            .input(1, &cstr(from))
            .arg(2, CWD)
            .input(3, &cstr(to))
            .arg(4, flags);
        call(&mut self.kernel, self.root, &frame).0
    }

    fn rename(&mut self, from: &str, to: &str) -> i64 {
        self.two(nr::RENAMEAT2, from, to, 0)
    }

    fn link(&mut self, from: &str, to: &str) -> i64 {
        self.two(nr::LINKAT, from, to, 0)
    }

    fn symlink(&mut self, target: &str, at: &str) -> i64 {
        let mut frame = FrameBuilder::new(nr::SYMLINKAT, 1);
        frame
            .input(0, &cstr(target))
            .arg(1, CWD)
            .input(2, &cstr(at));
        call(&mut self.kernel, self.root, &frame).0
    }

    fn unlink(&mut self, path: &str) -> i64 {
        self.path(nr::UNLINKAT, path, &[0])
    }

    fn rmdir(&mut self, path: &str) -> i64 {
        self.path(nr::UNLINKAT, path, &[AT_REMOVEDIR])
    }

    fn mkdir(&mut self, path: &str) -> i64 {
        self.path(nr::MKDIRAT, path, &[0o755])
    }

    fn dirs(&mut self, paths: &[&str]) {
        for path in paths {
            assert_eq!(self.mkdir(path), 0, "{path}");
        }
    }

    fn has(&mut self, path: &str) -> bool {
        self.path(nr::FACCESSAT, path, &[0]) == 0
    }

    fn open(&mut self, path: &str, flags: u32) -> i64 {
        call(&mut self.kernel, self.root, &openat(path, flags, 0o644)).0
    }

    fn write(&mut self, fd: i64, text: &str) -> i64 {
        let mut frame = FrameBuilder::new(nr::WRITE, 1);
        frame
            .arg(0, fd)
            .input(1, text.as_bytes())
            .arg(2, len(text.len()));
        call(&mut self.kernel, self.root, &frame).0
    }

    fn close(&mut self, fd: i64) {
        assert_eq!(self.raw(nr::CLOSE, &[fd]), 0);
    }

    fn put_with(&mut self, path: &str, flags: u32, text: &str) -> i64 {
        let fd = self.open(path, open::O_WRONLY | flags);
        if fd < 0 {
            return fd;
        }
        let wrote = self.write(fd, text);
        self.close(fd);
        wrote
    }

    fn put(&mut self, path: &str, text: &str) {
        let wrote = self.put_with(path, open::O_CREAT | open::O_TRUNC, text);
        assert_eq!(wrote, len(text.len()), "{path}");
    }

    fn append(&mut self, path: &str, text: &str) -> i64 {
        self.put_with(path, open::O_APPEND, text)
    }

    /// What `fd` has from its beginning.
    fn text_of(&mut self, fd: i64) -> String {
        let mut frame = FrameBuilder::new(nr::PREAD64, 1);
        frame.arg(0, fd).output(1, 4096).arg(2, 4096).arg(3, 0);
        let (count, out) = call(&mut self.kernel, self.root, &frame);
        let count = usize::try_from(count).expect("it is read");
        String::from_utf8(out[..count].to_vec()).expect("text")
    }

    fn read(&mut self, path: &str) -> String {
        let fd = self.open(path, open::O_RDONLY);
        assert!(fd >= 0, "open {path}: {fd}");
        let text = self.text_of(fd);
        self.close(fd);
        text
    }

    fn raw_as(&mut self, task: TaskId, number: u32, args: &[i64]) -> i64 {
        let mut frame = FrameBuilder::new(number, 1);
        for (index, arg) in args.iter().enumerate() {
            frame.arg(index, *arg);
        }
        call(&mut self.kernel, task, &frame).0
    }

    fn raw(&mut self, number: u32, args: &[i64]) -> i64 {
        let root = self.root;
        self.raw_as(root, number, args)
    }

    fn stat_at(&mut self, fd: i64, path: &str, flags: i64) -> Result<Stat, i64> {
        let mut frame = FrameBuilder::new(nr::NEWFSTATAT, 1);
        frame
            .arg(0, fd)
            .input(1, &cstr(path))
            .output(2, Stat::SIZE)
            .arg(3, flags);
        let (ret, out) = call(&mut self.kernel, self.root, &frame);
        if ret == 0 {
            Ok(Stat::decode(&out))
        } else {
            Err(ret)
        }
    }

    fn stat(&mut self, path: &str) -> Stat {
        self.stat_at(CWD, path, AT_SYMLINK_NOFOLLOW)
            .unwrap_or_else(|ret| panic!("stat {path}: {ret}"))
    }

    fn fstat(&mut self, fd: i64) -> Stat {
        self.stat_at(fd, "", AT_EMPTY_PATH).expect("it is open")
    }

    /// The names in a directory in their order, each with the number it is listed with.
    fn listed(&mut self, path: &str) -> Vec<(String, u64)> {
        let fd = self.open(path, open::O_RDONLY | open::O_DIRECTORY);
        assert!(fd >= 0, "open {path}: {fd}");
        let mut names = Vec::new();
        loop {
            let mut frame = FrameBuilder::new(nr::GETDENTS64, 1);
            frame.arg(0, fd).output(1, 512).arg(2, 512);
            let (count, out) = call(&mut self.kernel, self.root, &frame);
            let mut rest = &out[..usize::try_from(count).expect("it is listed")];
            if rest.is_empty() {
                break;
            }
            while !rest.is_empty() {
                let ino = u64::from_le_bytes(rest[..8].try_into().expect("8 bytes"));
                let size = usize::from(u16::from_le_bytes([rest[16], rest[17]]));
                let name = rest[19..size].split(|byte| *byte == 0).next();
                let name = String::from_utf8(name.expect("a name").to_vec()).expect("text");
                names.push((name, ino));
                rest = &rest[size..];
            }
        }
        self.close(fd);
        names.sort();
        names
    }

    fn names(&mut self, path: &str) -> String {
        let names = self.listed(path).into_iter().map(|(name, _)| name);
        let names: Vec<String> = names.filter(|name| name != "." && name != "..").collect();
        names.join(" ")
    }

    fn attribute(&mut self, path: &str, name: &str) -> Result<String, i64> {
        let mut frame = FrameBuilder::new(nr::LGETXATTR, 1);
        frame.input(0, &cstr(path)).input(1, &cstr(name));
        frame.output(2, 256).arg(3, 256);
        let (ret, out) = call(&mut self.kernel, self.root, &frame);
        let length = usize::try_from(ret).map_err(|_| ret)?;
        Ok(String::from_utf8_lossy(&out[..length]).into_owned())
    }

    fn set_attribute(&mut self, task: TaskId, path: &str, name: &str, value: &str) -> i64 {
        let mut frame = FrameBuilder::new(nr::LSETXATTR, 1);
        frame
            .input(0, &cstr(path))
            .input(1, &cstr(name))
            .input(2, value.as_bytes())
            .arg(3, len(value.len()));
        call(&mut self.kernel, task, &frame).0
    }

    fn attributes(&mut self, path: &str) -> Vec<String> {
        let mut frame = FrameBuilder::new(nr::LLISTXATTR, 1);
        frame.input(0, &cstr(path)).output(1, 1024).arg(2, 1024);
        let (ret, out) = call(&mut self.kernel, self.root, &frame);
        let names = &out[..usize::try_from(ret).expect("they are listed")];
        let names = String::from_utf8_lossy(names).into_owned();
        let mut names: Vec<String> = names.split_terminator('\0').map(str::to_owned).collect();
        names.sort();
        names
    }

    fn whiteout(&mut self, path: &str) {
        assert_eq!(self.path(nr::MKNODAT, path, &[S_IFCHR, 0]), 0, "{path}");
    }

    fn is_whiteout(&mut self, path: &str) -> bool {
        let stat = self.stat(path);
        i64::from(stat.st_mode & S_IFMT) == S_IFCHR && stat.st_rdev == 0
    }

    /// The options of what is mounted on `/o/m`, as the mount table has them.
    fn shown(&mut self) -> String {
        let table = self.read("/proc/self/mounts");
        let line = table.lines().rfind(|line| line.contains(" /o/m "));
        let line = line.expect("it is mounted");
        line.split(' ').nth(3).expect("options").to_owned()
    }
}

fn process(kernel: &mut Kernel, root: bool) -> TaskId {
    kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), root)
        .expect("init exists")
}

#[test]
fn directories_are_merged_and_the_uppermost_file_is_seen() {
    let mut m = Machine::new();
    m.dirs(&[
        "/o/l1/d",
        "/o/l2/d",
        "/o/u/d",
        "/o/l2/d/deep",
        "/o/l1/hides",
    ]);
    m.put("/o/l2/both", "l2");
    m.put("/o/l1/both", "l1");
    m.put("/o/l2/hides", "a file under a directory");
    for (layer, name) in [("l1", "one"), ("l2", "two"), ("u", "up")] {
        m.put(&format!("/o/{layer}/d/{name}"), name);
        m.put(&format!("/o/{layer}/d/same"), layer);
    }
    assert_eq!(m.overlay(USUAL), 0);
    assert_eq!(m.names("/o/m"), "both d hides");
    assert_eq!(m.names("/o/m/d"), "deep one same two up");
    assert_eq!(m.names("/o/m/hides"), "");
    assert_eq!(m.read("/o/m/both"), "l1");
    assert_eq!(m.read("/o/m/d/same"), "u");
    assert_eq!(m.stat("/o/m/d").st_nlink, 1, "links are not counted");

    let mut statfs = FrameBuilder::new(nr::STATFS, 1);
    statfs.input(0, &cstr("/o/m")).output(1, 120);
    let (ret, out) = call(&mut m.kernel, m.root, &statfs);
    assert_eq!(ret, 0);
    assert_eq!(&out[..8], &0x794c_7630_i64.to_le_bytes());
    assert_eq!(
        m.shown(),
        "rw,relatime,lowerdir=/o/l1:/o/l2,upperdir=/o/u,workdir=/o/w"
    );
}

#[test]
fn what_changes_is_copied_up_and_the_lower_layer_stays() {
    let mut m = Machine::new();
    m.dirs(&["/o/l2/a", "/o/l2/a/b"]);
    for name in ["data", "mode", "owner", "note", "cut", "read"] {
        m.put(&format!("/o/l2/a/b/{name}"), "lower");
    }
    let root = m.root;
    let set = m.set_attribute(root, "/o/l2/a/b/data", "user.kept", "yes");
    assert_eq!(set, 0);
    assert_eq!(m.path(nr::FCHMODAT, "/o/l2/a/b", &[0o711]), 0);
    assert_eq!(m.path(nr::FCHMODAT, "/o/l2/a/b/data", &[0o640]), 0);
    assert_eq!(m.overlay(USUAL), 0);

    assert_eq!(m.read("/o/m/a/b/read"), "lower");
    assert!(!m.has("/o/u/a"), "nothing is copied to be read");
    let fd = m.open("/o/m/a/b/read", open::O_RDWR);
    m.close(fd);
    assert!(m.has("/o/u/a/b/read"), "it is when it is opened to write");

    let before = m.stat("/o/m/a/b/data");
    let above = m.stat("/o/m/a");
    assert_eq!(m.append("/o/m/a/b/data", "+upper"), 6);
    assert_eq!(m.read("/o/m/a/b/data"), "lower+upper");
    assert_eq!(m.read("/o/u/a/b/data"), "lower+upper");
    assert_eq!(m.read("/o/l2/a/b/data"), "lower");
    let after = m.stat("/o/m/a/b/data");
    assert_eq!(
        (after.st_ino, after.st_dev, after.st_mode),
        (before.st_ino, before.st_dev, before.st_mode)
    );
    assert_eq!(after.st_mode & 0o7777, 0o640);
    assert_eq!(m.stat("/o/u/a/b").st_mode & 0o7777, 0o711);
    assert_eq!(
        m.attribute("/o/m/a/b/data", "user.kept").as_deref(),
        Ok("yes")
    );
    let now = m.stat("/o/m/a");
    assert_eq!(
        (now.st_mtime, now.st_mtime_nsec),
        (above.st_mtime, above.st_mtime_nsec),
        "nobody changed it"
    );

    assert_eq!(m.path(nr::FCHMODAT, "/o/m/a/b/mode", &[0o600]), 0);
    assert_eq!(m.path(nr::FCHOWNAT, "/o/m/a/b/owner", &[7, 8, 0]), 0);
    let set = m.set_attribute(root, "/o/m/a/b/note", "user.note", "new");
    assert_eq!(set, 0);
    assert_eq!(m.put_with("/o/m/a/b/cut", open::O_TRUNC, ""), 0);
    assert_eq!(m.stat("/o/u/a/b/mode").st_mode & 0o7777, 0o600);
    let owner = m.stat("/o/u/a/b/owner");
    assert_eq!((owner.st_uid, owner.st_gid), (7, 8));
    assert_eq!(m.stat("/o/l2/a/b/owner").st_uid, 0);
    assert_eq!(
        m.attribute("/o/u/a/b/note", "user.note").as_deref(),
        Ok("new")
    );
    assert!(m.attribute("/o/l2/a/b/note", "user.note").is_err());
    assert_eq!(m.read("/o/m/a/b/cut"), "");
    assert_eq!(m.read("/o/l2/a/b/cut"), "lower");
    assert_eq!(m.names("/o/w/work"), "", "nothing is left over");
}

#[test]
fn a_descriptor_opened_before_sees_what_is_written_after() {
    let mut m = Machine::new();
    m.put("/o/l2/f", "lower");
    assert_eq!(m.overlay(USUAL), 0);
    let reader = m.open("/o/m/f", open::O_RDONLY);
    assert_eq!(m.text_of(reader), "lower");
    m.put("/o/m/f", "upper");
    assert_eq!(m.text_of(reader), "upper");
    assert_eq!(m.unlink("/o/m/f"), 0);
    assert_eq!(m.text_of(reader), "upper");
    assert_eq!(m.umount("/o/m", 0), errno(Errno::EBUSY));
    m.close(reader);
    assert_eq!(m.umount("/o/m", 0), 0);
}

#[test]
fn what_is_removed_is_covered_and_what_covers_is_read() {
    let mut m = Machine::new();
    m.dirs(&["/o/l2/d", "/o/l2/gone", "/o/l1/opaque", "/o/l2/opaque"]);
    m.put("/o/l2/f", "f");
    m.put("/o/l2/d/in", "in");
    m.put("/o/l2/covered", "x");
    m.put("/o/l2/gone/x", "x");
    m.put("/o/l2/opaque/below", "x");
    m.put("/o/l1/opaque/above", "x");
    // As a program that unpacks an image leaves them.
    m.whiteout("/o/l1/covered");
    m.whiteout("/o/l1/gone");
    let root = m.root;
    assert_eq!(m.set_attribute(root, "/o/l1/opaque", OPAQUE, "y"), 0);
    assert_eq!(m.overlay(USUAL), 0);
    assert_eq!(m.names("/o/m"), "d f opaque");
    assert_eq!(m.names("/o/m/opaque"), "above");
    assert!(!m.has("/o/m/covered") && !m.has("/o/m/gone/x"));
    assert!(m.attributes("/o/m/opaque").is_empty(), "its own are hidden");

    assert_eq!(m.unlink("/o/m/f"), 0);
    assert!(!m.has("/o/m/f"));
    assert!(m.is_whiteout("/o/u/f"));
    assert_eq!(m.rmdir("/o/m/d"), errno(Errno::ENOTEMPTY));
    assert_eq!(m.unlink("/o/m/d/in"), 0);
    assert!(m.is_whiteout("/o/u/d/in"));
    assert_eq!(m.names("/o/m/d"), "");
    assert_eq!(m.rmdir("/o/m/d"), 0);
    assert!(m.is_whiteout("/o/u/d"));

    // What is made in the place of it has nothing of what was there.
    assert_eq!(m.mkdir("/o/m/d"), 0);
    assert_eq!(m.names("/o/m/d"), "");
    assert_eq!(m.attribute("/o/u/d", OPAQUE).as_deref(), Ok("y"));
    m.put("/o/m/f", "new");
    assert_eq!(m.read("/o/u/f"), "new");
    // One that was only ever above goes without a trace, and one in a plain place is plain.
    m.put("/o/m/only", "x");
    assert_eq!(m.unlink("/o/m/only"), 0);
    assert!(m.stat_at(CWD, "/o/u/only", 0).is_err());
    assert_eq!(m.mkdir("/o/m/plain"), 0);
    assert!(m.attribute("/o/u/plain", OPAQUE).is_err());

    // The same is seen by who mounts the layers again.
    assert_eq!(m.umount("/o/m", 0), 0);
    assert_eq!(m.overlay(USUAL), 0);
    assert_eq!(m.names("/o/m"), "d f opaque plain");
    assert_eq!(m.names("/o/m/d"), "");
    // A whiteout is not to be made in an overlay.
    let made = m.path(nr::MKNODAT, "/o/m/wh", &[S_IFCHR, 0]);
    assert_eq!(made, errno(Errno::EPERM));
}

#[test]
fn links_are_made_in_the_upper_layer() {
    let mut m = Machine::new();
    m.put("/o/l2/f", "f");
    m.put("/o/l2/one", "x");
    assert_eq!(m.link("/o/l2/one", "/o/l2/two"), 0);
    assert_eq!(m.symlink("f", "/o/l2/sym"), 0);
    assert_eq!(m.overlay(USUAL), 0);
    assert_eq!(m.link("/o/m/f", "/o/m/g"), 0);
    let (f, g) = (m.stat("/o/m/f"), m.stat("/o/m/g"));
    assert_eq!((f.st_ino, f.st_nlink, g.st_nlink), (g.st_ino, 2, 2));
    assert_eq!(m.append("/o/m/g", "+"), 1);
    assert_eq!(m.read("/o/m/f"), "f+");
    assert_eq!(m.stat("/o/u/f").st_nlink, 2);

    // Without an index names that are one file below are copied up on their own.
    assert_eq!(m.stat("/o/m/one").st_nlink, 2);
    assert_eq!(m.append("/o/m/one", "+"), 1);
    assert_eq!(m.read("/o/m/one"), "x+");
    assert_eq!(m.read("/o/m/two"), "x");

    assert_eq!(m.read("/o/m/sym"), "f+");
    assert_eq!(m.rename("/o/m/sym", "/o/m/moved"), 0);
    assert_eq!(m.read("/o/m/moved"), "f+");
    assert!(m.is_whiteout("/o/u/sym"));
}

#[test]
fn files_are_moved_and_directories_of_a_lower_layer_are_not() {
    let mut m = Machine::new();
    m.dirs(&[
        "/o/l2/low",
        "/o/l2/both",
        "/o/l1/both",
        "/o/u/both",
        "/o/l2/empty",
    ]);
    m.put("/o/l2/f", "f");
    m.put("/o/l2/g", "g");
    m.put("/o/l2/low/in", "in");
    assert_eq!(m.overlay(USUAL), 0);
    let ino = m.stat("/o/m/f").st_ino;
    assert_eq!(m.rename("/o/m/f", "/o/m/low/f"), 0);
    assert!(m.is_whiteout("/o/u/f") && !m.has("/o/m/f"));
    assert_eq!(m.read("/o/m/low/f"), "f");
    assert_eq!(m.stat("/o/m/low/f").st_ino, ino);
    assert_eq!(m.names("/o/m/low"), "f in");

    let apart = errno(Errno::EXDEV);
    assert_eq!(m.rename("/o/m/low", "/o/m/new"), apart);
    assert_eq!(m.rename("/o/m/both", "/o/m/new"), apart);
    assert_eq!(
        m.two(nr::RENAMEAT2, "/o/m/g", "/o/m/both", RENAME_EXCHANGE),
        apart
    );
    assert_eq!(
        m.two(nr::RENAMEAT2, "/o/m/g", "/o/m/new", RENAME_WHITEOUT),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        m.two(nr::RENAMEAT2, "/o/m/g", "/o/m/low", RENAME_NOREPLACE),
        errno(Errno::EEXIST)
    );

    // One that is only in the upper layer moves, and is opaque where it covers something.
    m.dirs(&["/o/m/mine", "/o/m/mine/sub"]);
    m.put("/o/m/mine/x", "x");
    assert_eq!(m.rename("/o/m/mine", "/o/m/empty"), 0);
    assert_eq!(m.names("/o/m/empty"), "sub x");
    assert_eq!(m.attribute("/o/u/empty", OPAQUE).as_deref(), Ok("y"));
    assert_eq!(m.rename("/o/m/empty", "/o/m/low"), errno(Errno::ENOTEMPTY));
    assert_eq!(m.rename("/o/m/empty", "/o/m/elsewhere"), 0);
    assert!(m.is_whiteout("/o/u/empty"));

    m.put("/o/m/h", "h");
    assert_eq!(m.two(nr::RENAMEAT2, "/o/m/g", "/o/m/h", RENAME_EXCHANGE), 0);
    assert_eq!(
        (m.read("/o/m/g"), m.read("/o/m/h")),
        ("h".into(), "g".into())
    );
    assert_eq!(m.names("/o/w/work"), "", "nothing is left over");
}

#[test]
fn a_directory_moves_with_redirects_and_is_found_again() {
    let mut m = Machine::new();
    m.dirs(&["/o/l2/a", "/o/l2/a/sub", "/o/l2/b"]);
    m.put("/o/l2/a/sub/f", "f");
    let on = format!("{USUAL},redirect_dir=on");
    assert_eq!(m.overlay(&on), 0);
    assert_eq!(m.rename("/o/m/a/sub", "/o/m/b/moved"), 0);
    assert_eq!(m.rename("/o/m/a", "/o/m/c"), 0);
    assert_eq!(m.read("/o/m/b/moved/f"), "f");
    let redirect = "trusted.overlay.redirect";
    assert_eq!(
        m.attribute("/o/u/b/moved", redirect).as_deref(),
        Ok("/a/sub")
    );
    assert_eq!(m.attribute("/o/u/c", redirect).as_deref(), Ok("a"));
    assert_eq!(m.umount("/o/m", 0), 0);

    assert_eq!(m.overlay(USUAL), 0, "they are followed when none is made");
    assert_eq!(m.names("/o/m"), "b c");
    assert_eq!(m.read("/o/m/b/moved/f"), "f");
    assert_eq!(m.umount("/o/m", 0), 0);
    assert_eq!(m.overlay(&format!("{USUAL},redirect_dir=nofollow")), 0);
    assert_eq!(m.open("/o/m/b/moved", open::O_RDONLY), errno(Errno::EPERM));
}

#[test]
fn files_keep_their_number_and_tell_their_filesystem() {
    let mut m = Machine::new();
    let root = m.root;
    m.dirs(&["/o/l1/d", "/o/other"]);
    m.put("/o/l1/f", "f");
    m.put("/o/l1/d/in", "in");
    // In one filesystem they have its numbers, on the device of the overlay.
    assert_eq!(m.overlay(USUAL), 0);
    let top = m.stat("/o/m");
    for path in ["f", "d", "d/in"] {
        let (seen, real) = (
            m.stat(&format!("/o/m/{path}")),
            m.stat(&format!("/o/l1/{path}")),
        );
        assert_eq!(
            (seen.st_dev, seen.st_ino),
            (top.st_dev, real.st_ino),
            "{path}"
        );
    }
    let listed = m.listed("/o/m");
    let of_f = m.stat("/o/m/f").st_ino;
    assert!(listed.contains(&("f".to_owned(), of_f)), "{listed:?}");
    assert_eq!(m.umount("/o/m", 0), 0);

    let other = ["other", "/o/other", "tmpfs"];
    assert_eq!(m.mount_as(root, other, 0, ""), 0);
    m.dirs(&["/o/other/e"]);
    m.put("/o/other/g", "g");
    let two = "lowerdir=/o/l1:/o/other,upperdir=/o/u,workdir=/o/w";
    assert_eq!(m.overlay(two), 0);
    let top = m.stat("/o/m");
    let (f, g) = (m.stat("/o/m/f"), m.stat("/o/m/g"));
    let (d, e) = (m.stat("/o/m/d"), m.stat("/o/m/e"));
    assert_eq!((d.st_dev, e.st_dev), (top.st_dev, top.st_dev));
    assert_ne!(d.st_ino, e.st_ino);
    assert!(f.st_dev != top.st_dev && g.st_dev != top.st_dev && f.st_dev != g.st_dev);
    assert_eq!(g.st_ino, m.stat("/o/other/g").st_ino);
    assert_ne!(g.st_dev, m.stat("/o/other/g").st_dev, "it is not that file");
    assert_eq!(m.append("/o/m/g", "+"), 1);
    let after = m.stat("/o/m/g");
    assert_eq!((after.st_dev, after.st_ino), (g.st_dev, g.st_ino));
    assert_eq!(m.umount("/o/m", 0), 0);

    assert_eq!(m.unlink("/o/u/g"), 0);
    assert_eq!(m.overlay(&format!("{two},xino=on")), 0);
    let top = m.stat("/o/m");
    let (f, g) = (m.stat("/o/m/f"), m.stat("/o/m/g"));
    assert_eq!((f.st_dev, g.st_dev), (top.st_dev, top.st_dev));
    assert_eq!(f.st_ino >> 60, 0);
    assert_ne!(g.st_ino >> 60, 0, "the filesystem is in the number");
    assert!(m.shown().ends_with(",xino=on"));
}

#[test]
fn without_an_upper_layer_nothing_is_written() {
    let mut m = Machine::new();
    m.put("/o/l2/f", "f");
    assert_eq!(m.overlay("lowerdir=/o/l1:/o/l2"), 0);
    let read_only = errno(Errno::EROFS);
    assert_eq!(m.read("/o/m/f"), "f");
    assert_eq!(m.append("/o/m/f", "x"), read_only);
    assert_eq!(m.mkdir("/o/m/d"), read_only);
    assert_eq!(m.unlink("/o/m/f"), read_only);
    assert_eq!(m.shown(), "ro,relatime,lowerdir=/o/l1:/o/l2");
    let root = m.root;
    let names = ["none", "/o/m", ""];
    assert_eq!(m.mount_as(root, names, MS_REMOUNT, ""), read_only);
    assert_eq!(m.umount("/o/m", 0), 0);

    assert_eq!(m.overlay(USUAL), 0);
    assert_eq!(m.mount_as(root, names, MS_REMOUNT | MS_RDONLY, ""), 0);
    assert_eq!(m.append("/o/m/f", "x"), read_only);
    assert_eq!(m.mount_as(root, names, MS_REMOUNT, ""), 0);
    assert_eq!(m.append("/o/m/f", "x"), 1);
}

#[test]
fn a_squashfs_image_is_a_lower_layer() {
    let mut m = Machine::new();
    let root = m.root;
    let path = format!(
        "{}/../system-storage/tests/fixtures/squash-gzip.img",
        env!("CARGO_MANIFEST_DIR")
    );
    let image = std::fs::read(path).expect("the fixture is there");
    let fd = m.open("/o/image", open::O_WRONLY | open::O_CREAT);
    for piece in image.chunks(64 * 1024) {
        let mut frame = FrameBuilder::new(nr::WRITE, 1);
        frame.arg(0, fd).input(1, piece).arg(2, len(piece.len()));
        assert_eq!(call(&mut m.kernel, root, &frame).0, len(piece.len()));
    }
    m.close(fd);
    let names = ["/o/image", "/o/l2", "squashfs"];
    assert_eq!(m.mount_as(root, names, MS_RDONLY, ""), 0);
    assert_eq!(m.overlay(USUAL), 0);
    assert_eq!(m.read("/o/m/link"), "hello\n");
    assert_eq!(m.append("/o/m/hello", "more\n"), 5);
    assert_eq!(m.read("/o/m/hello"), "hello\nmore\n");
    assert_eq!(m.read("/o/l2/hello"), "hello\n");
    assert_eq!(
        m.attribute("/o/u/hello", "user.note").as_deref(),
        Ok("kept")
    );
    assert_eq!(m.unlink("/o/m/sub/nums"), 0);
    assert!(!m.has("/o/m/sub/nums"));
    // The layer stays as long as the overlay does, though nobody finds it any more.
    assert_eq!(m.umount("/o/l2", 0), 0);
    assert_eq!(m.names("/o/m/sub"), "again");
}

#[test]
fn layers_that_cannot_be_an_overlay_are_refused() {
    let mut m = Machine::new();
    m.dirs(&["/o/l1/sub", "/o/u/in"]);
    m.put("/o/file", "x");
    let refused = [
        ("", Errno::EINVAL),
        ("lowerdir=/o/l1", Errno::EINVAL),
        ("lowerdir=/o/none", Errno::ENOENT),
        ("lowerdir=/o/file:/o/l1", Errno::EINVAL),
        ("lowerdir=/o/l1,upperdir=/o/u", Errno::EINVAL),
        ("upperdir=/o/u,workdir=/o/w", Errno::EINVAL),
        (
            "lowerdir=/o/l1,upperdir=/o/u,workdir=/o/u/in",
            Errno::EINVAL,
        ),
        ("lowerdir=/o/l1,upperdir=/o/u,workdir=/o/u", Errno::EINVAL),
        ("lowerdir=/o/l1:/o/l1", Errno::ELOOP),
        ("lowerdir=/o/l1:/o/l1/sub", Errno::ELOOP),
        ("lowerdir=/o/u,upperdir=/o/u,workdir=/o/w", Errno::ELOOP),
        ("lowerdir=/o/l1:", Errno::EINVAL),
        ("lowerdir=:/o/l1", Errno::EINVAL),
        ("lowerdir=/proc:/o/l1", Errno::EINVAL),
        ("lowerdir=/o/l1:/o/l2,bogus=1", Errno::EINVAL),
        ("lowerdir=/o/l1:/o/l2,redirect_dir=maybe", Errno::EINVAL),
    ];
    for (options, why) in refused {
        assert_eq!(m.overlay(options), errno(why), "{options}");
    }
    // What this kernel does not do is not taken as if it did.
    for option in ["metacopy=on", "index=on", "nfs_export=on", "verity=on"] {
        let asked = format!("{USUAL},{option}");
        assert_eq!(m.overlay(&asked), errno(Errno::EINVAL), "{option}");
    }
    for option in ["metacopy=off", "index=off", "nfs_export=off", "uuid=null"] {
        assert_eq!(m.overlay(&format!("{USUAL},{option}")), 0, "{option}");
        assert_eq!(m.umount("/o/m", 0), 0);
    }
}

#[test]
fn a_file_without_its_data_is_not_read_as_if_it_had_it() {
    let mut m = Machine::new();
    let root = m.root;
    m.put("/o/l2/f", "data");
    m.put("/o/l1/f", "");
    let set = m.set_attribute(root, "/o/l1/f", "trusted.overlay.metacopy", "");
    assert_eq!(set, 0);
    assert_eq!(m.overlay(USUAL), 0);
    assert_eq!(m.open("/o/m/f", open::O_RDONLY), errno(Errno::EPERM));
}

#[test]
fn names_of_layers_are_written_with_escapes() {
    let mut m = Machine::new();
    m.dirs(&["/o/a:b", "/o/c,d", "/o/e f"]);
    for (dir, file) in [("a:b", "x"), ("c,d", "y"), ("e f", "z")] {
        m.put(&format!("/o/{dir}/{file}"), file);
    }
    assert_eq!(m.overlay(r"lowerdir=/o/a\:b:/o/c\,d:/o/e f"), 0);
    assert_eq!(m.names("/o/m"), "x y z");
    assert_eq!(
        m.shown(),
        r"ro,relatime,lowerdir=/o/a\134:b:/o/c\134\054d:/o/e\040f"
    );
}

#[test]
fn an_overlay_is_a_lower_layer_of_another_up_to_a_depth() {
    let mut m = Machine::new();
    m.dirs(&["/o/u2", "/o/w2", "/o/m2", "/o/m3"]);
    let root = m.root;
    m.put("/o/l1/f", "f");
    assert_eq!(m.overlay(USUAL), 0);
    m.put("/o/m/g", "g");
    let second = "lowerdir=/o/m,upperdir=/o/u2,workdir=/o/w2";
    let at = ["ov", "/o/m2", "overlay"];
    assert_eq!(m.mount_as(root, at, 0, second), 0);
    assert_eq!(m.names("/o/m2"), "f g");
    assert_eq!(m.append("/o/m2/f", "+"), 1);
    assert_eq!(
        (m.read("/o/m2/f"), m.read("/o/m/f")),
        ("f+".into(), "f".into())
    );
    let at = ["ov", "/o/m3", "overlay"];
    let third = m.mount_as(root, at, 0, "lowerdir=/o/m2:/o/l2");
    assert_eq!(third, errno(Errno::EINVAL));
    let above = "lowerdir=/o/l1,upperdir=/o/m/up,workdir=/o/m/work";
    m.dirs(&["/o/m/up", "/o/m/work"]);
    assert_eq!(m.mount_as(root, at, 0, above), errno(Errno::EINVAL));
}

#[test]
fn attributes_of_an_overlay_in_an_overlay_are_kept_apart() {
    let mut m = Machine::new();
    let root = m.root;
    assert_eq!(m.mkdir("/o/l1/d"), 0);
    assert_eq!(m.overlay(USUAL), 0);
    assert_eq!(m.set_attribute(root, "/o/m/d", OPAQUE, "y"), 0);
    assert_eq!(m.attribute("/o/m/d", OPAQUE).as_deref(), Ok("y"));
    assert_eq!(m.attributes("/o/m/d"), [OPAQUE]);
    let stored = m.attributes("/o/u/d");
    assert!(stored.contains(&"trusted.overlay.overlay.opaque".to_owned()));
    assert!(!stored.contains(&OPAQUE.to_owned()), "{stored:?}");
}

#[test]
fn a_file_without_a_name_gets_one() {
    let mut m = Machine::new();
    assert_eq!(m.mkdir("/o/l1/d"), 0);
    assert_eq!(m.overlay(USUAL), 0);
    let fd = m.open("/o/m/d", open::O_TMPFILE | open::O_RDWR);
    assert!(fd >= 0, "{fd}");
    assert_eq!(m.write(fd, "text"), 4);
    assert_eq!(m.fstat(fd).st_nlink, 0);
    let from = format!("/proc/self/fd/{fd}");
    assert_eq!(m.two(nr::LINKAT, &from, "/o/m/d/f", AT_SYMLINK_FOLLOW), 0);
    m.close(fd);
    assert_eq!(m.read("/o/u/d/f"), "text");
}

#[test]
fn a_user_mounts_one_in_a_namespace_of_its_own() {
    let mut m = Machine::new();
    let user = process(&mut m.kernel, false);
    let uid = m.raw_as(user, nr::GETUID, &[]);
    m.dirs(&["/o/l1/d"]);
    m.put("/o/l1/d/in", "in");
    m.put("/o/l1/root", "root's");
    assert_eq!(m.path(nr::FCHMODAT, "/o/l1/root", &[0o666]), 0);
    for path in ["/o/l1", "/o/l1/d", "/o/l1/d/in", "/o/u", "/o/w", "/o/m"] {
        assert_eq!(m.path(nr::FCHOWNAT, path, &[uid, uid, 0]), 0);
    }
    let names = ["ov", "/o/m", "overlay"];
    let options = "lowerdir=/o/l1,upperdir=/o/u,workdir=/o/w,userxattr";
    let denied = m.mount_as(user, names, 0, options);
    assert_eq!(denied, errno(Errno::EPERM), "not in the one of all");
    assert_eq!(
        m.raw_as(user, nr::UNSHARE, &[CLONE_NEWUSER | CLONE_NEWNS]),
        0
    );
    for (file, text) in [
        ("/proc/self/setgroups", "deny".to_owned()),
        ("/proc/self/uid_map", format!("0 {uid} 1")),
        ("/proc/self/gid_map", format!("0 {uid} 1")),
    ] {
        let (fd, _) = call(&mut m.kernel, user, &openat(file, open::O_WRONLY, 0));
        let mut frame = FrameBuilder::new(nr::WRITE, 1);
        frame
            .arg(0, fd)
            .input(1, text.as_bytes())
            .arg(2, len(text.len()));
        assert_eq!(
            call(&mut m.kernel, user, &frame).0,
            len(text.len()),
            "{file}"
        );
    }
    let follows = format!("{options},redirect_dir=on");
    let refused = m.mount_as(user, names, 0, &follows);
    assert_eq!(refused, errno(Errno::EINVAL));
    assert_eq!(m.mount_as(user, names, 0, options), 0);

    assert_eq!(m.path_as(user, nr::UNLINKAT, "/o/m/d/in", &[0]), 0);
    assert_eq!(m.path_as(user, nr::UNLINKAT, "/o/m/d", &[AT_REMOVEDIR]), 0);
    assert!(m.is_whiteout("/o/u/d"), "a user may make these");
    assert_eq!(m.path_as(user, nr::MKDIRAT, "/o/m/d", &[0o755]), 0);
    let opaque = m.attribute("/o/u/d", "user.overlay.opaque");
    assert_eq!(opaque.as_deref(), Ok("y"));
    // Nobody here is who owns it, so that there is no copy of it to be made.
    let write = openat("/o/m/root", open::O_WRONLY, 0);
    let (fd, _) = call(&mut m.kernel, user, &write);
    assert_eq!(fd, errno(Errno::EOVERFLOW));
}

#[test]
fn a_volatile_one_is_not_mounted_again() {
    let mut m = Machine::new();
    let volatile = format!("{USUAL},volatile");
    assert_eq!(m.overlay(&volatile), 0);
    m.put("/o/m/f", "f");
    assert!(m.has("/o/w/work/incompat/volatile"));
    assert_eq!(m.umount("/o/m", 0), 0);
    assert_eq!(m.overlay(&volatile), errno(Errno::EINVAL));
    assert_eq!(m.overlay(USUAL), errno(Errno::EINVAL));
}

const SET_STRING: i64 = 1;
const CMD_CREATE: i64 = 6;
const MOVE_MOUNT_F_EMPTY_PATH: i64 = 4;

#[test]
fn it_is_made_step_by_step_with_a_layer_at_a_time() {
    let mut m = Machine::new();
    m.put("/o/l1/one", "1");
    m.put("/o/l2/two", "2");
    let mut frame = FrameBuilder::new(nr::FSOPEN, 1);
    frame.input(0, &cstr("overlay"));
    let (fs, _) = call(&mut m.kernel, m.root, &frame);
    assert!(fs >= 0, "{fs}");
    let mut config = |cmd: i64, key: &str, value: &str| {
        let mut frame = FrameBuilder::new(nr::FSCONFIG, 1);
        frame.arg(0, fs).arg(1, cmd);
        if !key.is_empty() {
            frame.input(2, &cstr(key)).input(3, &cstr(value));
        }
        call(&mut m.kernel, m.root, &frame).0
    };
    for (key, value) in [
        ("source", "ov"),
        ("lowerdir+", "/o/l1"),
        ("lowerdir+", "/o/l2"),
        ("upperdir", "/o/u"),
        ("workdir", "/o/w"),
    ] {
        assert_eq!(config(SET_STRING, key, value), 0, "{key}");
    }
    assert_eq!(config(SET_STRING, "bogus", "x"), errno(Errno::EINVAL));
    assert_eq!(config(CMD_CREATE, "", ""), 0);
    let mount = m.raw(nr::FSMOUNT, &[fs, 0, 0]);
    assert!(mount >= 0, "{mount}");
    let mut frame = FrameBuilder::new(nr::MOVE_MOUNT, 1);
    frame
        .arg(0, mount)
        .input(1, &cstr(""))
        .arg(2, CWD)
        .input(3, &cstr("/o/m"))
        .arg(4, MOVE_MOUNT_F_EMPTY_PATH);
    assert_eq!(call(&mut m.kernel, m.root, &frame).0, 0);
    assert_eq!(m.names("/o/m"), "one two");
    m.put("/o/m/three", "3");
    assert!(m.has("/o/u/three"));
    assert_eq!(
        m.shown(),
        "rw,relatime,lowerdir+=/o/l1,lowerdir+=/o/l2,upperdir=/o/u,workdir=/o/w"
    );
}

#[test]
fn who_watches_a_lower_file_hears_of_it_after_it_was_copied_up() {
    let mut m = Machine::new();
    m.put("/o/l1/f", "f");
    assert_eq!(m.overlay(USUAL), 0);
    let watcher = m.raw(nr::INOTIFY_INIT1, &[0o4000]);
    let mut add = FrameBuilder::new(nr::INOTIFY_ADD_WATCH, 1);
    // IN_MODIFY
    add.arg(0, watcher).input(1, &cstr("/o/m/f")).arg(2, 2);
    assert_eq!(call(&mut m.kernel, m.root, &add).0, 1);
    assert_eq!(m.append("/o/m/f", "+"), 1);
    let mut frame = FrameBuilder::new(nr::READ, 1);
    frame.arg(0, watcher).output(1, 256).arg(2, 256);
    let (ret, out) = call(&mut m.kernel, m.root, &frame);
    assert_eq!((ret, out[4]), (16, 2));
}

#[test]
fn who_watches_a_layer_hears_of_what_is_done_through_the_overlay() {
    const OPEN: u32 = 0x20;
    const MODIFY: u32 = 0x2;
    const CLOSE_WRITE: u32 = 0x8;
    let mut m = Machine::new();
    m.put("/o/u/f", "f");
    assert_eq!(m.overlay(USUAL), 0);
    let watcher = m.raw(nr::INOTIFY_INIT1, &[0o4000]);
    let mut add = FrameBuilder::new(nr::INOTIFY_ADD_WATCH, 1);
    let asked = i64::from(OPEN | MODIFY | CLOSE_WRITE);
    add.arg(0, watcher).input(1, &cstr("/o/u/f")).arg(2, asked);
    assert_eq!(call(&mut m.kernel, m.root, &add).0, 1);
    assert_eq!(m.append("/o/m/f", "+"), 1);
    let mut frame = FrameBuilder::new(nr::READ, 1);
    frame.arg(0, watcher).output(1, 256).arg(2, 256);
    let (ret, out) = call(&mut m.kernel, m.root, &frame);
    assert_eq!(ret, 3 * 16);
    let masks = [4, 20, 36].map(|at| u32::from(out[at]));
    assert_eq!(masks, [OPEN, MODIFY, CLOSE_WRITE]);
}

#[test]
fn it_goes_with_all_it_held() {
    let mut m = Machine::new();
    let root = m.root;
    let other = ["other", "/o/l2", "tmpfs"];
    assert_eq!(m.mount_as(root, other, 0, ""), 0);
    m.put("/o/l2/f", "f");
    assert_eq!(m.overlay(USUAL), 0);
    let fd = m.open("/o/m/f", open::O_RDONLY);
    assert_eq!(m.umount("/o/l2", 0), 0);
    assert_eq!(m.umount("/o/m", MNT_DETACH), 0);
    assert_eq!(m.text_of(fd), "f", "it is used still");
    m.close(fd);
    // The upper layer is free again.
    assert_eq!(m.mount_as(root, ["x", "/o/l2", "tmpfs"], 0, ""), 0);
    assert_eq!(m.names("/o/l2"), "");
    assert_eq!(m.overlay(USUAL), 0);
    assert_eq!(m.names("/o/m"), "");
}

#[test]
fn holes_are_the_layers_and_stay_in_a_copy() {
    const FAR: i64 = 1 << 40;
    const SEEK_DATA: i64 = 3;
    const KEEP_SIZE: i64 = 1;
    const PUNCH_HOLE: i64 = 2;
    let mut m = Machine::new();
    m.put("/o/l1/far", "head");
    let lower = m.open("/o/l1/far", open::O_WRONLY);
    let mut frame = FrameBuilder::new(nr::PWRITE64, 1);
    frame.arg(0, lower).input(1, b"tail").arg(2, 4).arg(3, FAR);
    assert_eq!(call(&mut m.kernel, m.root, &frame).0, 4);
    assert_eq!(m.raw(nr::CLOSE, &[lower]), 0);
    assert_eq!(m.overlay(USUAL), 0);
    assert_eq!(m.stat("/o/m/far").st_blocks, 16);

    // Opened to write it is copied, which would not end if the hole were read.
    let fd = m.open("/o/m/far", open::O_RDWR);
    assert!(fd >= 0, "open: {fd}");
    let size = |m: &mut Machine, path: &str| {
        let stat = m.stat(path);
        (stat.st_size, stat.st_blocks)
    };
    for path in ["/o/u/far", "/o/m/far"] {
        assert_eq!(size(&mut m, path), (FAR + 4, 16), "{path}");
    }
    assert_eq!(m.raw(nr::LSEEK, &[fd, 4096, SEEK_DATA]), FAR);
    let punch = [fd, PUNCH_HOLE | KEEP_SIZE, 0, 4096];
    assert_eq!(m.raw(nr::FALLOCATE, &punch), 0);
    assert_eq!(size(&mut m, "/o/m/far"), (FAR + 4, 8));
    assert_eq!(size(&mut m, "/o/l1/far"), (FAR + 4, 16));
    assert_eq!(m.raw(nr::FALLOCATE, &[fd, KEEP_SIZE, 0, 8192]), 0);
    assert_eq!(size(&mut m, "/o/u/far"), (FAR + 4, 24));
}

#[test]
fn a_file_is_not_copied_into_a_full_layer() {
    let mut m = Machine::new();
    let root = m.root;
    m.put("/o/l1/big", &"x".repeat(100_000));
    m.put("/o/l1/small", "small");
    assert_eq!(
        m.mount_as(root, ["none", "/o/u", "tmpfs"], 0, "size=64k"),
        0
    );
    m.dirs(&["/o/u/u", "/o/u/w"]);
    assert_eq!(
        m.overlay("lowerdir=/o/l1,upperdir=/o/u/u,workdir=/o/u/w"),
        0
    );
    assert_eq!(m.open("/o/m/big", open::O_WRONLY), errno(Errno::ENOSPC));
    assert!(!m.has("/o/u/u/big"));
    // What was copied of it is given back, and there is room for a small one.
    let fd = m.open("/o/m/small", open::O_WRONLY);
    assert!(fd >= 0);
    assert!(m.has("/o/u/u/small"));
}
