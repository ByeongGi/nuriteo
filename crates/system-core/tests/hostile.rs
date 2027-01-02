//! What a program may do to the kernel all others share, without any privilege or with a made-up
//! image: nothing it does may end the kernel, keep it busy without end, or fill its memory.
//! Each test is one of these, in the least steps that did it once.

#![cfg(feature = "kernel")]

mod common;

use std::cell::Cell;
use std::collections::BTreeSet;
use std::rc::Rc;
use std::time::{Duration, Instant};

use common::{Dice, bounded, call, cases, cstr, errno, len, openat};
use system_core::abi::{Errno, FrameBuilder, Stat, nr, open};
use system_core::host::TestHost;
use system_core::{Kernel, Pid, ProcessImage, TaskId};

const CWD: i64 = -100;
const MS_RDONLY: i64 = 1;
const MS_BIND: i64 = 0x1000;
const MS_REC: i64 = 0x4000;
const MS_PRIVATE: i64 = 1 << 18;
const MS_SLAVE: i64 = 1 << 19;
const MS_SHARED: i64 = 1 << 20;
const MNT_DETACH: i64 = 2;
const CLONE_NEWNS: i64 = 0x2_0000;
const CLONE_NEWUSER: i64 = 0x1000_0000;
const AT_REMOVEDIR: i64 = 0x200;
const LOOP_SET_FD: i64 = 0x4c00;
/// Seconds a test may take on a busy machine; each takes a few at most on an idle one.
const LONG: u64 = 120;

struct Machine {
    kernel: Kernel,
    root: TaskId,
    user: TaskId,
}

impl Machine {
    /// A machine with a user who is root in a namespace of its own, who owns `/w`.
    fn new() -> Self {
        Self::on(Kernel::new(TestHost::default()))
    }

    fn on(mut kernel: Kernel) -> Self {
        let _ = common::first(&mut kernel);
        let mut made = |root| {
            let image = ProcessImage::default();
            let made = kernel.create_process_as(Pid::INIT, image, root);
            made.expect("init exists")
        };
        let (root, user) = (made(true), made(false));
        let mut m = Self { kernel, root, user };
        let uid = m.raw(user, nr::GETUID, &[]);
        assert_eq!(m.mkdir(root, "/w"), 0);
        assert_eq!(m.path(root, nr::FCHOWNAT, "/w", &[uid, uid, 0]), 0);
        let apart = m.raw(user, nr::UNSHARE, &[CLONE_NEWUSER | CLONE_NEWNS]);
        assert_eq!(apart, 0);
        m.put(user, "/proc/self/setgroups", "deny");
        m.put(user, "/proc/self/uid_map", &format!("0 {uid} 1"));
        m.put(user, "/proc/self/gid_map", &format!("0 {uid} 1"));
        m
    }

    fn raw(&mut self, task: TaskId, number: u32, args: &[i64]) -> i64 {
        let mut frame = FrameBuilder::new(number, 1);
        for (index, arg) in args.iter().enumerate() {
            frame.arg(index, *arg);
        }
        call(&mut self.kernel, task, &frame).0
    }

    /// A call on the path `path` from the directory `dir`, with `args` after these.
    fn at(&mut self, task: TaskId, number: u32, dir: i64, path: &str, args: &[i64]) -> i64 {
        let mut frame = FrameBuilder::new(number, 1);
        frame.arg(0, dir).input(1, &cstr(path));
        for (index, arg) in args.iter().enumerate() {
            frame.arg(index + 2, *arg);
        }
        call(&mut self.kernel, task, &frame).0
    }

    fn path(&mut self, task: TaskId, number: u32, path: &str, args: &[i64]) -> i64 {
        self.at(task, number, CWD, path, args)
    }

    fn mkdir(&mut self, task: TaskId, path: &str) -> i64 {
        self.path(task, nr::MKDIRAT, path, &[0o755])
    }

    fn dirs(&mut self, task: TaskId, paths: &[&str]) {
        for path in paths {
            assert_eq!(self.mkdir(task, path), 0, "{path}");
        }
    }

    fn has(&mut self, task: TaskId, path: &str) -> bool {
        self.path(task, nr::FACCESSAT, path, &[0]) == 0
    }

    fn rename(&mut self, task: TaskId, from: &str, to: &str) -> i64 {
        let mut frame = FrameBuilder::new(nr::RENAMEAT2, 1);
        frame
            .arg(0, CWD)
            .input(1, &cstr(from))
            .arg(2, CWD)
            .input(3, &cstr(to))
            .arg(4, 0);
        call(&mut self.kernel, task, &frame).0
    }

    fn mount(&mut self, task: TaskId, names: [&str; 3], flags: i64, data: &str) -> i64 {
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

    fn bind(&mut self, task: TaskId, from: &str, to: &str) -> i64 {
        self.mount(task, [from, to, ""], MS_BIND | MS_REC, "")
    }

    fn umount(&mut self, task: TaskId, at: &str, flags: i64) -> i64 {
        let mut frame = FrameBuilder::new(nr::UMOUNT2, 1);
        frame.input(0, &cstr(at)).arg(1, flags);
        call(&mut self.kernel, task, &frame).0
    }

    fn chdir(&mut self, task: TaskId, path: &str) -> i64 {
        let mut frame = FrameBuilder::new(nr::CHDIR, 1);
        frame.input(0, &cstr(path));
        call(&mut self.kernel, task, &frame).0
    }

    fn getcwd(&mut self, task: TaskId) -> Result<String, i64> {
        let mut frame = FrameBuilder::new(nr::GETCWD, 1);
        frame.output(0, 4096).arg(1, 4096);
        let (ret, out) = call(&mut self.kernel, task, &frame);
        let length = usize::try_from(ret).map_err(|_| ret)?;
        Ok(String::from_utf8_lossy(&out[..length - 1]).into_owned())
    }

    fn open(&mut self, task: TaskId, path: &str, flags: u32) -> i64 {
        call(&mut self.kernel, task, &openat(path, flags, 0o644)).0
    }

    fn write(&mut self, task: TaskId, path: &str, data: &[u8]) -> i64 {
        let fd = self.open(task, path, open::O_WRONLY | open::O_CREAT);
        assert!(fd >= 0, "{path}: {fd}");
        let mut written = 0;
        for piece in data.chunks(64 * 1024) {
            let mut frame = FrameBuilder::new(nr::WRITE, 1);
            frame.arg(0, fd).input(1, piece).arg(2, len(piece.len()));
            let ret = call(&mut self.kernel, task, &frame).0;
            if ret < 0 {
                written = ret;
                break;
            }
            written += ret;
        }
        assert_eq!(self.raw(task, nr::CLOSE, &[fd]), 0);
        written
    }

    fn put(&mut self, task: TaskId, path: &str, text: &str) {
        assert_eq!(self.write(task, path, text.as_bytes()), len(text.len()));
    }

    fn read(&mut self, task: TaskId, path: &str) -> Vec<u8> {
        let fd = self.open(task, path, open::O_RDONLY);
        assert!(fd >= 0, "{path}: {fd}");
        let mut text = Vec::new();
        loop {
            let mut frame = FrameBuilder::new(nr::READ, 1);
            frame.arg(0, fd).output(1, 1 << 16).arg(2, 1 << 16);
            let (ret, out) = call(&mut self.kernel, task, &frame);
            let count = usize::try_from(ret).expect("it is read");
            if count == 0 {
                break;
            }
            text.extend_from_slice(&out[..count]);
        }
        assert_eq!(self.raw(task, nr::CLOSE, &[fd]), 0);
        text
    }

    fn mounts(&mut self, task: TaskId) -> usize {
        let table = self.read(task, "/proc/self/mountinfo");
        table.iter().filter(|byte| **byte == b'\n').count()
    }

    fn ino(&mut self, task: TaskId, path: &str) -> u32 {
        let mut frame = FrameBuilder::new(nr::NEWFSTATAT, 1);
        frame
            .arg(0, CWD)
            .input(1, &cstr(path))
            .output(2, Stat::SIZE)
            .arg(3, 0);
        let (ret, out) = call(&mut self.kernel, task, &frame);
        assert_eq!(ret, 0, "{path}");
        let ino = Stat::decode(&out).st_ino;
        u32::try_from(ino).expect("an inode of an image")
    }

    /// Goes into `top` and makes `depth` directories in each other; the task stays in the last.
    fn deep(&mut self, task: TaskId, top: &str, depth: usize) {
        assert_eq!(self.chdir(task, top), 0);
        for _ in 0..depth {
            assert_eq!(self.mkdir(task, "d"), 0);
            assert_eq!(self.chdir(task, "d"), 0);
        }
    }
}

/// The overlay's own record of where a directory is must not lead back to itself after the
/// layer was changed below it.
#[test]
fn directories_of_a_layer_that_changed_places_do_not_make_a_circle() {
    bounded(LONG, || {
        let mut m = Machine::new();
        let user = m.user;
        m.dirs(
            user,
            &["/w/l", "/w/l2", "/w/m", "/w/l/x", "/w/l/x/y", "/w/other"],
        );
        let options = "lowerdir=/w/l:/w/l2,userxattr";
        assert_eq!(m.mount(user, ["ov", "/w/m", "overlay"], 0, options), 0);
        let y = m.open(user, "/w/m/x/y", open::O_RDONLY | open::O_DIRECTORY);
        assert!(y >= 0);
        assert_eq!(m.rename(user, "/w/l/x/y", "/w/l/y"), 0);
        assert_eq!(m.rename(user, "/w/l/x", "/w/l/y/x"), 0);
        let flags = i64::from(open::O_RDONLY | open::O_DIRECTORY);
        let x = m.at(user, nr::OPENAT, y, "x", &[flags, 0]);
        for fd in [x, y] {
            let _ = m.raw(user, nr::FCHDIR, &[fd]);
            let _ = m.getcwd(user);
        }
        assert_eq!(x, errno(Errno::ENOENT), "x is what y was in");
        // Looked up where they are now, both are there, and the way up is that way back.
        assert_eq!(m.chdir(user, "/w/m/y/x"), 0);
        assert_eq!(m.getcwd(user).as_deref(), Ok("/w/m/y/x"));
        assert_eq!(m.chdir(user, "../../"), 0);
        assert_eq!(m.getcwd(user).as_deref(), Ok("/w/m"));
    });
}

/// An image says what `..` is, and may say that a directory is in one of its own.
#[test]
fn directories_of_an_image_in_a_circle_end_every_walk() {
    bounded(LONG, || {
        let mut m = Machine::new();
        let root = m.root;
        m.dirs(root, &["/d", "/l"]);
        m.write(root, "/image", &ext_image("ext2-1k"));
        let (file, device) = (
            m.open(root, "/image", open::O_RDWR),
            m.open(root, "/dev/loop0", open::O_RDWR),
        );
        assert_eq!(m.raw(root, nr::IOCTL, &[device, LOOP_SET_FD, file]), 0);
        assert_eq!(m.mount(root, ["/dev/loop0", "/d", "ext2"], 0, ""), 0);
        m.dirs(root, &["/d/aa", "/d/aa/bb", "/d/aa/bb/cc"]);
        let (aa, bb) = (m.ino(root, "/d/aa"), m.ino(root, "/d/aa/bb"));
        assert_eq!(m.umount(root, "/d", 0), 0);
        let mut image = m.read(root, "/image");
        let mut own = aa.to_le_bytes().to_vec();
        own.extend_from_slice(&[12, 0, 1, 2, b'.', 0, 0, 0]);
        let at = image.windows(own.len()).position(|bytes| bytes == own);
        let up = at.expect("the directory is there") + own.len();
        image[up..up + 4].copy_from_slice(&bb.to_le_bytes());
        m.write(root, "/other", &image);

        let names = ["/other", "/d", "ext2"];
        assert_eq!(m.mount(root, names, MS_RDONLY, ""), 0);
        m.dirs(root, &["/m"]);
        let options = "lowerdir=/d/aa/bb/cc:/l";
        let _ = m.mount(root, ["ov", "/m", "overlay"], 0, options);
        if m.chdir(root, "/d/aa/bb/cc") == 0 {
            let _ = m.getcwd(root);
            let _ = m.mounts(root);
            let _ = m.raw(root, nr::CHROOT, &[]);
            let _ = m.path(root, nr::NAME_TO_HANDLE_AT, ".", &[]);
        }
    });
}

/// How deep a tree is does not matter to the stack: for what is left in a work directory, and
/// for what is copied up with all it is in.
#[test]
fn a_deep_work_directory_is_refused_without_the_stack() {
    bounded(LONG, || {
        let mut m = Machine::new();
        let user = m.user;
        m.dirs(user, &["/w/l", "/w/u", "/w/o", "/w/o/work", "/w/m"]);
        m.deep(user, "/w/o/work", 5000);
        let options = "lowerdir=/w/l,upperdir=/w/u,workdir=/w/o,userxattr";
        let refused = m.mount(user, ["ov", "/w/m", "overlay"], 0, options);
        assert_eq!(refused, errno(Errno::ENOTEMPTY));
        assert!(m.has(user, "/w/o/work/d/d/d/d"), "what is not its own");
    });
}

#[test]
fn a_deep_directory_is_copied_up_without_the_stack() {
    bounded(LONG, || {
        let mut m = Machine::new();
        let user = m.user;
        m.dirs(user, &["/w/l", "/w/u", "/w/v", "/w/m"]);
        m.deep(user, "/w/l", 2500);
        let options = "lowerdir=/w/l,upperdir=/w/u,workdir=/w/v,userxattr";
        assert_eq!(m.mount(user, ["ov", "/w/m", "overlay"], 0, options), 0);
        assert_eq!(m.chdir(user, "/w/m"), 0);
        for _ in 0..2500 {
            assert_eq!(m.chdir(user, "d"), 0);
        }
        assert_eq!(m.mkdir(user, "new"), 0);
        assert_eq!(m.chdir(user, "/w/u"), 0);
        for _ in 0..2500 {
            assert_eq!(m.chdir(user, "d"), 0);
        }
        assert!(m.has(user, "new"), "all it is in was copied first");
        assert_eq!(m.getcwd(user), Err(errno(Errno::ENAMETOOLONG)));
    });
}

/// What an overlay that was there before left in the work directory goes; this is what Linux
/// leaves there, down to the depth it cleans.
#[test]
fn a_work_directory_is_used_again() {
    let mut m = Machine::new();
    let user = m.user;
    m.dirs(
        user,
        &["/w/l", "/w/u", "/w/o", "/w/m", "/w/o/work", "/w/o/work/#1"],
    );
    m.put(user, "/w/o/work/#2", "left");
    m.put(user, "/w/o/work/#1/in", "left");
    let options = "lowerdir=/w/l,upperdir=/w/u,workdir=/w/o,userxattr";
    for _ in 0..2 {
        assert_eq!(m.mount(user, ["ov", "/w/m", "overlay"], 0, options), 0);
        assert!(!m.has(user, "/w/o/work/#1") && !m.has(user, "/w/o/work/#2"));
        assert_eq!(m.umount(user, "/w/m", 0), 0);
    }
}

/// To name a directory as the work directory is no way to delete what is another's.
#[test]
fn a_work_directory_of_another_user_stays() {
    let mut m = Machine::new();
    let (root, user) = (m.root, m.user);
    m.dirs(user, &["/w/l", "/w/u", "/w/m"]);
    m.dirs(root, &["/s", "/s/work", "/t", "/t/work", "/t/work/sub"]);
    m.put(root, "/s/work/secret", "kept");
    m.put(root, "/t/work/sub/secret", "kept");
    for (path, mode) in [("/s", 0o1777), ("/s/work", 0o700), ("/t", 0o777)] {
        assert_eq!(m.path(root, nr::FCHMODAT, path, &[mode]), 0);
    }
    for (base, why) in [("/s", Errno::EACCES), ("/t", Errno::EACCES)] {
        let options = format!("lowerdir=/w/l,upperdir=/w/u,workdir={base},userxattr");
        let refused = m.mount(user, ["ov", "/w/m", "overlay"], 0, &options);
        assert_eq!(refused, errno(why), "{base}");
    }
    assert!(m.has(root, "/s/work/secret") && m.has(root, "/t/work/sub/secret"));
    // An empty one of root's in a directory with the sticky bit is not the user's either.
    assert_eq!(m.path(root, nr::UNLINKAT, "/s/work/secret", &[0]), 0);
    let options = "lowerdir=/w/l,upperdir=/w/u,workdir=/s,userxattr";
    let refused = m.mount(user, ["ov", "/w/m", "overlay"], 0, options);
    let rmdir = m.path(user, nr::UNLINKAT, "/s/work", &[AT_REMOVEDIR]);
    assert_eq!(rmdir, errno(Errno::EPERM));
    assert_eq!(refused, rmdir);
    assert!(m.has(root, "/s/work"));
}

/// Each recursive bind of a tree into itself doubles it.
#[test]
fn a_tree_bound_into_itself_ends_at_the_most_mounts() {
    bounded(LONG, || {
        let mut m = Machine::new();
        let user = m.user;
        assert_eq!(m.mount(user, ["t", "/w", "tmpfs"], 0, ""), 0);
        let before = m.mounts(user);
        let mut refused = 0;
        for at in 0..17 {
            let to = format!("/w/{at}");
            assert_eq!(m.mkdir(user, &to), 0);
            let begun = Instant::now();
            let ret = m.bind(user, "/w", &to);
            assert!(begun.elapsed() < Duration::from_secs(20), "the {at}th");
            if ret != 0 {
                assert_eq!(ret, errno(Errno::ENOSPC));
                refused += 1;
            }
        }
        assert!(refused > 0);
        let most = m.mounts(user);
        assert!((2048..=4096).contains(&most), "{most}");
        // None is made by another way either, and there is room again once they are gone.
        assert_eq!(m.umount(user, "/w", MNT_DETACH), 0);
        assert_eq!(m.mounts(user), before - 1);
        assert_eq!(m.mount(user, ["t", "/w", "tmpfs"], 0, ""), 0);
        assert_eq!(m.mkdir(user, "/w/a"), 0);
        assert_eq!(m.bind(user, "/w", "/w/a"), 0);
    });
}

/// The limit is a setting of the machine, and holds for what a namespace gets by sharing too.
#[test]
fn a_namespace_has_as_many_mounts_as_the_setting_says() {
    let mut m = Machine::new();
    let (root, user) = (m.root, m.user);
    let limit = "/proc/sys/fs/mount-max";
    assert_eq!(m.read(user, limit), b"4096\n");
    let other = m
        .kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true);
    let other = other.expect("init exists");
    m.dirs(root, &["/s", "/s/a", "/s/b", "/s/c"]);
    assert_eq!(m.mount(root, ["t", "/s", "tmpfs"], 0, ""), 0);
    m.dirs(root, &["/s/a", "/s/b", "/s/c"]);
    assert_eq!(m.mount(root, ["", "/s", ""], MS_SHARED, ""), 0);
    assert_eq!(m.raw(other, nr::UNSHARE, &[CLONE_NEWNS]), 0);
    // One more here, and one there.
    let here = m.mounts(root);
    m.put(root, limit, &(here + 1).to_string());
    assert_eq!(m.mount(other, ["t", "/s/a", "tmpfs"], 0, ""), 0);
    assert_eq!(m.mounts(root), here + 1);
    let refused = m.mount(other, ["t", "/s/b", "tmpfs"], 0, "");
    assert_eq!(refused, errno(Errno::ENOSPC));
    assert_eq!((m.mounts(root), m.mounts(other)), (here + 1, here + 1));
    // Moving one changes no number.
    assert_eq!(m.mount(root, ["", "/s", ""], MS_PRIVATE, ""), 0);
    let moved = m.mount(root, ["/s/a", "/s/b", ""], 0x2000, "");
    assert_eq!(moved, 0);
    assert_eq!(m.umount(root, "/s/b", 0), 0);
    assert_eq!(m.mount(root, ["t", "/s/c", "tmpfs"], 0, ""), 0);
}

/// A mount that is gone leaves nothing: more than there may be at a time come and go.
#[test]
fn mounts_that_are_gone_do_not_count() {
    bounded(LONG, || {
        let mut m = Machine::new();
        let user = m.user;
        m.dirs(user, &["/w/a", "/w/b"]);
        assert_eq!(m.mount(user, ["t", "/w/a", "tmpfs"], 0, ""), 0);
        for at in 0..10 {
            let to = format!("/w/a/{at}");
            assert_eq!(m.mkdir(user, &to), 0);
            assert_eq!(m.bind(user, "/w/a", &to), 0);
        }
        let mut ids = BTreeSet::new();
        for at in 0..70 {
            assert_eq!(m.bind(user, "/w/a", "/w/b"), 0, "the {at}th");
            if at % 10 == 0 {
                let table = m.read(user, "/proc/self/mountinfo");
                let table = String::from_utf8_lossy(&table).into_owned();
                let line = table.lines().last().expect("it is mounted").to_owned();
                assert!(ids.insert(line.split(' ').next().map(str::to_owned)));
            }
            assert_eq!(m.umount(user, "/w/b", MNT_DETACH), 0);
        }
    });
}

/// Peers, and slaves of slaves, each of which a mount is copied to and taken from.
#[test]
fn what_spreads_far_takes_little_time_and_no_stack() {
    bounded(LONG, || {
        let mut m = Machine::new();
        let user = m.user;
        assert_eq!(m.mount(user, ["t", "/w", "tmpfs"], 0, ""), 0);
        assert_eq!(m.mount(user, ["", "/w", ""], MS_PRIVATE, ""), 0);
        m.dirs(user, &["/w/0"]);
        assert_eq!(m.mount(user, ["t", "/w/0", "tmpfs"], 0, ""), 0);
        assert_eq!(m.mount(user, ["", "/w/0", ""], MS_SHARED, ""), 0);
        m.dirs(user, &["/w/0/in"]);
        // Each is a slave of the one before and shared itself.
        let count = 700;
        for at in 1..=count {
            let (from, to) = (format!("/w/{}", at - 1), format!("/w/{at}"));
            assert_eq!(m.mkdir(user, &to), 0);
            assert_eq!(m.mount(user, [&from, &to, ""], MS_BIND, ""), 0);
            assert_eq!(m.mount(user, ["", &to, ""], MS_SLAVE, ""), 0);
            assert_eq!(m.mount(user, ["", &to, ""], MS_SHARED, ""), 0);
        }
        let before = m.mounts(user);
        assert_eq!(m.mount(user, ["t", "/w/0/in", "tmpfs"], 0, ""), 0);
        m.put(user, "/w/0/in/file", "");
        assert_eq!(m.mounts(user), before + 1 + count);
        assert!(m.has(user, &format!("/w/{count}/in/file")));
        // The next would be too many, in all of them or in none.
        let root = m.root;
        m.put(root, "/proc/sys/fs/mount-max", "2000");
        let refused = m.mount(user, ["t", "/w/0/in", "tmpfs"], 0, "");
        assert_eq!(refused, errno(Errno::ENOSPC));
        assert_eq!(m.umount(user, "/w/0/in", 0), 0);
        assert_eq!(m.mounts(user), before);
        assert!(!m.has(user, &format!("/w/{count}/in/file")));
    });
}

/// Mounts on mounts, as deep as there may be.
#[test]
fn mounts_on_each_other_are_gone_through_without_the_stack() {
    bounded(LONG, || {
        let mut m = Machine::new();
        let user = m.user;
        // As many as there may be take a while to be made, each on top of the last.
        let root = m.root;
        m.put(root, "/proc/sys/fs/mount-max", "1500");
        let mut made = 0;
        while m.mount(user, ["t", "/w", "tmpfs"], 0, "") == 0 {
            made += 1;
        }
        assert!(made > 1400, "{made}");
        assert_eq!(m.chdir(user, "/w"), 0);
        assert_eq!(m.chdir(user, ".."), 0);
        assert_eq!(m.getcwd(user).as_deref(), Ok("/"));
        assert!(m.mounts(user) > 1400);
        for _ in 0..made {
            assert_eq!(m.umount(user, "/w", MNT_DETACH), 0);
        }
    });
}

/// io_uring: the entry and the calls, as a host makes them.
mod ring {
    use super::*;

    pub const CALL: u32 = 0;
    pub const TIMEOUT: u32 = 1;
    pub const DONE: u32 = 3;
    pub const CANCEL: u32 = 4;
    const RINGS: i64 = 0x10_0000;
    const ENTRIES: i64 = 0x20_0000;

    pub fn entry(user_data: u64, work: u32, argument: u64, how: u32, frame: &[u8]) -> Vec<u8> {
        let length = u32::try_from(64 + frame.len()).expect("small");
        let mut bytes = length.to_le_bytes().to_vec();
        bytes.extend_from_slice(&user_data.to_le_bytes());
        bytes.extend_from_slice(&work.to_le_bytes());
        bytes.extend_from_slice(&argument.to_le_bytes());
        bytes.extend_from_slice(&how.to_le_bytes());
        bytes.resize(64, 0);
        bytes.extend_from_slice(frame);
        bytes
    }

    impl Machine {
        pub fn ring(&mut self, task: TaskId) -> (i64, i64) {
            let fd = self.raw(task, nr::IO_URING_SETUP, &[4096, 8192, RINGS, ENTRIES]);
            assert!(fd >= 0, "{fd}");
            (fd, RINGS | 12 | 13 << 5)
        }

        pub fn enter(&mut self, task: TaskId, ring: (i64, i64), given: &[u8]) -> i64 {
            let mut frame = FrameBuilder::new(nr::IO_URING_ENTER, 1);
            frame
                .arg(0, ring.0)
                .arg(1, ring.1)
                .input(2, given)
                .arg(3, len(given.len()));
            let ret = call(&mut self.kernel, task, &frame).0;
            if ret < 0 { ret } else { ret & 0xffff_ffff }
        }

        /// Takes the completions there are; the results.
        pub fn collect(&mut self, task: TaskId, ring: (i64, i64)) -> Vec<(u64, i32)> {
            let mut found = Vec::new();
            loop {
                let mut frame = FrameBuilder::new(nr::NURITEO_URING_TAKE, 1);
                frame
                    .arg(0, ring.0)
                    .arg(1, ring.1)
                    .arg(2, 4096 << 32)
                    .output(3, 1 << 20)
                    .arg(4, 1 << 20);
                let (ret, out) = call(&mut self.kernel, task, &frame);
                let end = usize::try_from(ret).expect("they are taken");
                let half =
                    |at: usize| u32::from_le_bytes(out[at..at + 4].try_into().expect("four"));
                let mut at = 16;
                while at < end {
                    let low = u64::from(half(at + 4));
                    found.push((
                        low | u64::from(half(at + 8)) << 32,
                        half(at + 12).cast_signed(),
                    ));
                    at += half(at) as usize;
                }
                if half(4) == 0 {
                    return found;
                }
            }
        }

        pub fn pipe(&mut self, task: TaskId) -> (i64, i64) {
            let mut frame = FrameBuilder::new(nr::PIPE2, 1);
            frame.output(0, 8);
            let (ret, out) = call(&mut self.kernel, task, &frame);
            assert_eq!(ret, 0);
            let end =
                |at: usize| i32::from_le_bytes(out[at..at + 4].try_into().expect("four")).into();
            (end(0), end(4))
        }
    }

    pub fn read(fd: i64) -> Vec<u8> {
        let mut frame = FrameBuilder::new(nr::READ, 1);
        frame.arg(0, fd).output(1, 1).arg(2, 1);
        frame.build()
    }

    pub fn write(fd: i64, data: &[u8]) -> Vec<u8> {
        let mut frame = FrameBuilder::new(nr::WRITE, 1);
        frame.arg(0, fd).input(1, data).arg(2, len(data.len()));
        frame.build()
    }

    pub fn sleep() -> Vec<u8> {
        let mut span = 1000_i64.to_le_bytes().to_vec();
        span.extend_from_slice(&[0; 8]);
        let mut frame = FrameBuilder::new(nr::CLOCK_NANOSLEEP, 1);
        frame.arg(0, 1).arg(1, 0).input(2, &span);
        frame.build()
    }
}
use ring::{CALL, CANCEL, DONE, TIMEOUT, entry};

const LINKED: u32 = 1;
const DRAINS: u32 = 8;

/// Entries that wait for one that never completes, each with the bytes it is to write.
#[test]
fn a_ring_keeps_only_so_much_of_what_waits() {
    bounded(LONG, || {
        let mut m = Machine::new();
        let user = m.user;
        let ring = m.ring(user);
        let (reader, writer) = m.pipe(user);
        let null = m.open(user, "/dev/null", open::O_WRONLY);
        assert_eq!(
            m.enter(user, ring, &entry(1, CALL, 0, 0, &ring::read(reader))),
            1
        );
        let big = entry(2, CALL, 0, DRAINS, &ring::write(null, &vec![7; 512 << 10]));
        let mut taken = 0;
        let refused = loop {
            match m.enter(user, ring, &big) {
                1 => taken += 1,
                refused => break refused,
            }
            assert!(taken < 1000, "500 MiB are kept");
        };
        assert_eq!(refused, errno(Errno::EAGAIN));
        assert!(taken >= 100, "{taken}");
        // A submission is taken as far as there is room, and what is in no ring still goes.
        let small = entry(3, DONE, 0, 0, &[]).repeat(4096);
        let mut small_taken = 0;
        loop {
            let ret = m.enter(user, ring, &small);
            if ret < 0 {
                assert_eq!(ret, errno(Errno::EAGAIN));
                break;
            }
            small_taken += ret;
            assert!(small_taken < 1 << 17);
        }
        // Once what they wait for is there all are done, and there is room again.
        let mut frame = FrameBuilder::new(nr::WRITE, 1);
        frame.arg(0, writer).input(1, b"x").arg(2, 1);
        assert_eq!(call(&mut m.kernel, user, &frame).0, 1);
        let done = len(m.collect(user, ring).len());
        assert_eq!(done, 1 + taken + small_taken);
        assert_eq!(m.enter(user, ring, &big), 1);
    });
}

/// Completions nobody takes are as much.
#[test]
fn a_ring_keeps_only_so_many_completions() {
    bounded(LONG, || {
        let mut m = Machine::new();
        let user = m.user;
        let ring = m.ring(user);
        let some = entry(3, DONE, 0, 0, &[]).repeat(4096);
        let mut taken = 0;
        let refused = loop {
            match m.enter(user, ring, &some) {
                ret if ret > 0 => taken += ret,
                refused => break refused,
            }
            assert!(taken < 1 << 20);
        };
        assert_eq!(refused, errno(Errno::EBUSY), "to take them makes room");
        assert!(taken >= 1 << 15, "{taken}");
        assert_eq!(len(m.collect(user, ring).len()), taken);
        assert_eq!(m.enter(user, ring, &some), 4096);
    });
}

/// A call that cancels as many operations as there may be, in each way there is, among as many
/// that wait, and timeouts that count as many completions.
#[test]
fn looking_for_operations_takes_little_time() {
    bounded(LONG, || {
        let mut m = Machine::new();
        let user = m.user;
        let ring = m.ring(user);
        let (reader, _writer) = m.pipe(user);
        let waits: Vec<u8> = (0..4096)
            .flat_map(|at| match at % 2 {
                0 => entry(at, CALL, 0, 0, &ring::read(reader)),
                _ => entry(at, TIMEOUT, 1 << 30, 0, &ring::sleep()),
            })
            .collect();
        let mut waiting = 0;
        for _ in 0..4 {
            waiting += m.enter(user, ring, &waits);
        }
        assert_eq!(waiting, 1 << 14);
        // By a name nothing has, and by a file nothing is for (`IORING_ASYNC_CANCEL_OP`).
        let none = entry(1 << 40, CANCEL, 1 << 40, LINKED | 2, &[]).repeat(8192);
        let by_kind = [32_u32.to_le_bytes(), [0; 4], [77, 0, 0, 0]].concat();
        let scans = entry(1 << 40, CANCEL, 0, 0, &by_kind).repeat(4096);
        for given in [none, scans] {
            let begun = Instant::now();
            assert!(m.enter(user, ring, &given) > 0);
            assert!(begun.elapsed() < Duration::from_secs(30));
            let _ = m.collect(user, ring);
        }
        // All of them at once.
        let any = [4_u32.to_le_bytes(), [0; 4], [0; 4]].concat();
        assert_eq!(m.enter(user, ring, &entry(9, CANCEL, 0, 0, &any)), 1);
        let done = m.collect(user, ring);
        assert!(done.contains(&(9, 1 << 14)));
        assert_eq!(done.len(), (1 << 14) + 1);
    });
}

/// While memory is short nothing is submitted, and what is complete is still collected.
#[test]
fn nothing_is_submitted_while_memory_is_short() {
    let low = Rc::new(Cell::new(false));
    let host = common::SmallHost {
        inner: TestHost::default(),
        memory: 1 << 30,
        low: Rc::clone(&low),
    };
    let mut m = Machine::on(Kernel::new(host));
    let user = m.user;
    let ring = m.ring(user);
    let one = entry(1, DONE, 5, 0, &[]);
    assert_eq!(m.enter(user, ring, &one), 1);
    low.set(true);
    assert_eq!(m.enter(user, ring, &one), errno(Errno::ENOMEM));
    assert_eq!(m.collect(user, ring), [(1, 5)]);
}

/// Runs `case` with the numbers of each of some seeds, or of as many as `NURITEO_FUZZ_CASES`
/// says, and says which one fails.
fn fuzz(few: u64, case: fn(&mut Dice)) {
    let cases = cases(few);
    bounded(LONG + cases / 10, move || {
        for seed in 0..cases {
            let run = std::panic::AssertUnwindSafe(|| case(&mut Dice::new(seed)));
            let begun = Instant::now();
            if let Err(panic) = std::panic::catch_unwind(run) {
                eprintln!("seed {seed}");
                std::panic::resume_unwind(panic);
            }
            assert!(begun.elapsed() < Duration::from_secs(LONG), "seed {seed}");
        }
    });
}

/// A name of one of few files, at most four directories down.
fn some_path(dice: &mut Dice, tops: &[&str]) -> String {
    let mut path = (*dice.of(tops)).to_owned();
    for _ in 0..=dice.below(4) {
        path.push('/');
        path.push_str(dice.of(&["a", "b", "c"]));
    }
    path
}

/// An overlay whose layers are changed while it is used: renames, removals and replaced
/// directories below it, with descriptors and working directories held in it.
#[test]
fn fuzz_an_overlay_with_its_layers() {
    fuzz(40, |dice| {
        let mut m = Machine::new();
        let user = m.user;
        m.dirs(user, &["/w/l", "/w/k", "/w/u", "/w/o", "/w/m"]);
        let tops = ["/w/l", "/w/k", "/w/u", "/w/m", "/w/m", "/w/m"];
        for _ in 0..30 {
            let below = some_path(dice, &tops[..3]);
            let _ = m.mkdir(user, &below);
        }
        let plain = "lowerdir=/w/l:/w/k,userxattr";
        let full = "lowerdir=/w/l:/w/k,upperdir=/w/u,workdir=/w/o,userxattr";
        let mut held = Vec::new();
        for _ in 0..300 {
            let path = some_path(dice, &tops);
            let other = some_path(dice, &tops);
            match dice.below(14) {
                0 | 1 => {
                    let _ = m.mkdir(user, &path);
                }
                2..=5 => {
                    let _ = m.rename(user, &path, &other);
                }
                6 => {
                    let _ = m.path(user, nr::UNLINKAT, &path, &[AT_REMOVEDIR]);
                }
                7 => {
                    let fd = m.open(user, &path, open::O_WRONLY | open::O_CREAT);
                    if fd >= 0 {
                        let _ = m.raw(user, nr::CLOSE, &[fd]);
                    }
                }
                8 => {
                    let fd = m.open(user, &path, open::O_RDONLY | open::O_DIRECTORY);
                    held.extend((fd >= 0).then_some(fd));
                }
                9 if !held.is_empty() => {
                    let dir = *dice.of(&held);
                    let _ = m.raw(user, nr::FCHDIR, &[dir]);
                    let name = *dice.of(&["a", "b", "c", "..", "../.."]);
                    let flags = i64::from(open::O_RDONLY | open::O_DIRECTORY);
                    let fd = m.at(user, nr::OPENAT, dir, name, &[flags, 0]);
                    held.extend((fd >= 0).then_some(fd));
                }
                10 if held.len() > 8 => {
                    let fd = held.swap_remove(dice.below(held.len()));
                    let _ = m.raw(user, nr::CLOSE, &[fd]);
                }
                11 => {
                    let _ = m.path(user, nr::UNLINKAT, &path, &[0]);
                }
                12 => {
                    let options = *dice.of(&[plain, full]);
                    let _ = m.umount(user, "/w/m", MNT_DETACH);
                    let _ = m.mount(user, ["ov", "/w/m", "overlay"], 0, options);
                }
                _ => {
                    let _ = m.chdir(user, &path);
                }
            }
            let _ = m.getcwd(user);
        }
        let _ = m.mounts(user);
    });
}

/// Mounts of every kind of propagation bound, moved and taken away among each other.
#[test]
fn fuzz_binds() {
    fuzz(25, |dice| {
        let mut m = Machine::new();
        let (root, user) = (m.root, m.user);
        m.put(root, "/proc/sys/fs/mount-max", "300");
        assert_eq!(m.mount(user, ["t", "/w", "tmpfs"], 0, ""), 0);
        for _ in 0..200 {
            let (path, other) = (some_path(dice, &["/w"]), some_path(dice, &["/w"]));
            let top = "/w".to_owned();
            let from = if dice.below(4) == 0 { &top } else { &path };
            let recursive = *dice.of(&[0, MS_REC]);
            let _ = match dice.below(10) {
                0 | 1 => m.mkdir(user, &path),
                2 => m.mount(user, ["t", &path, "tmpfs"], 0, ""),
                3..=5 => m.mount(user, [from, &other, ""], MS_BIND | recursive, ""),
                6 => m.mount(user, [&path, &other, ""], 0x2000, ""),
                7 | 8 => {
                    let kind = *dice.of(&[MS_SHARED, MS_SHARED, MS_SLAVE, MS_PRIVATE, 1 << 17]);
                    m.mount(user, ["", from, ""], kind | recursive, "")
                }
                _ => m.umount(user, &path, *dice.of(&[0, MNT_DETACH])),
            };
        }
        assert!(m.mounts(user) <= 300);
        // What is mounted on the top of a peer of it is on top of it too.
        while m.umount(user, "/w", MNT_DETACH) == 0 {}
        assert!(m.mounts(user) < 30);
    });
}

/// Entries of every kind with fields that mean something and fields that do not.
#[test]
fn fuzz_entries_of_a_ring() {
    fuzz(150, |dice| {
        let mut m = Machine::new();
        let user = m.user;
        let ring = m.ring(user);
        let (reader, writer) = m.pipe(user);
        // An entry may close a descriptor, of the pipe too.
        common::ignore(&mut m.kernel, user, 13);
        // `F_SETFL`: one that is full is not what this waits for.
        let nonblocking = i64::from(open::O_WRONLY | open::O_NONBLOCK);
        assert_eq!(m.raw(user, nr::FCNTL, &[writer, 4, nonblocking]), 0);
        for _ in 0..40 {
            let mut given = Vec::new();
            for _ in 0..dice.below(30) {
                let fd = *dice.of(&[reader, writer, ring.0, 99, -1]);
                let frame = match dice.below(6) {
                    0 | 1 => ring::read(fd),
                    2 => ring::write(fd, &[1; 9]),
                    3 => ring::sleep(),
                    4 => (0..dice.below(40))
                        .map(|_| dice.next().to_le_bytes()[0])
                        .collect(),
                    _ => Vec::new(),
                };
                let work = u32::try_from(dice.below(9)).expect("small");
                // A call is what the host makes, which makes none that is not one.
                let bare = work < 3 && frame.len() < 48;
                let work = if bare { DONE } else { work };
                let argument = *dice.of(&[0, 1, 2, 3, 5, 1 << 32, u64::MAX]);
                let bits = u32::try_from(dice.next() & dice.next() & 0x1fff).expect("small");
                let name = dice.below(4) as u64;
                let mut one = entry(name, work, argument, bits, &frame);
                if dice.below(3) == 0 {
                    // Patches, the places of files and buffers, and the kind.
                    let at = 24 + dice.below(40);
                    one[at] = *dice.of(&[0, 1, 2, 7, 255]);
                }
                given.extend(one);
            }
            if dice.below(10) == 0 {
                given.truncate(dice.below(given.len() + 1));
            }
            let _ = m.enter(user, ring, &given);
            if dice.below(3) == 0 {
                let _ = m.collect(user, ring);
            }
            if dice.below(4) == 0 {
                let mut frame = FrameBuilder::new(nr::WRITE, 1);
                frame.arg(0, writer).input(1, b"abc").arg(2, 3);
                let _ = call(&mut m.kernel, user, &frame);
            }
        }
        let _ = m.raw(user, nr::CLOSE, &[ring.0]);
    });
}

fn ext_image(name: &str) -> Vec<u8> {
    let path = format!(
        "{}/../system-storage/tests/fixtures/{name}.chunks",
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

/// Counts what each thread holds, by which a test sees what the kernel keeps: the tests run at
/// the same time, each in a thread.
struct Counting;

fn signed(size: usize) -> i64 {
    i64::try_from(size).unwrap_or(i64::MAX)
}

thread_local! {
    static HELD: Cell<i64> = const { Cell::new(0) };
}

// SAFETY: the system's allocator does all of it.
unsafe impl std::alloc::GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: std::alloc::Layout) -> *mut u8 {
        let _ = HELD.try_with(|held| held.set(held.get() + signed(layout.size())));
        // SAFETY: the caller keeps the contract of `GlobalAlloc`.
        unsafe { std::alloc::System.alloc(layout) }
    }

    unsafe fn dealloc(&self, at: *mut u8, layout: std::alloc::Layout) {
        let _ = HELD.try_with(|held| held.set(held.get() - signed(layout.size())));
        // SAFETY: the caller keeps the contract of `GlobalAlloc`.
        unsafe { std::alloc::System.dealloc(at, layout) }
    }
}

#[global_allocator]
static COUNTING: Counting = Counting;

impl Machine {
    fn pair(&mut self, task: TaskId) -> (i64, i64) {
        let mut frame = FrameBuilder::new(nr::SOCKETPAIR, 1);
        frame.arg(0, 1).arg(1, 1).arg(2, 0).output(3, 8);
        let (ret, out) = call(&mut self.kernel, task, &frame);
        assert_eq!(ret, 0);
        let end = |at: usize| i32::from_le_bytes(out[at..at + 4].try_into().expect("four")).into();
        (end(0), end(4))
    }

    /// Sends the descriptor `given` over `fd`.
    fn pass(&mut self, task: TaskId, fd: i64, given: i64) -> i64 {
        // `SCM_RIGHTS` of `SOL_SOCKET`.
        let mut control = 20_u64.to_le_bytes().to_vec();
        control.extend([1_i32.to_le_bytes(), 1_i32.to_le_bytes()].concat());
        control.extend(i32::try_from(given).expect("small").to_le_bytes());
        control.resize(24, 0);
        let mut frame = FrameBuilder::new(nr::SENDMSG, 1);
        frame.arg(0, fd).msghdr_in(1, None, &[b"x"], &control);
        call(&mut self.kernel, task, &frame).0
    }

    fn loop_of(&mut self, task: TaskId, path: &str) {
        let (file, device) = (
            self.open(task, path, open::O_RDWR),
            self.open(task, "/dev/loop0", open::O_RDWR),
        );
        assert_eq!(self.raw(task, nr::IOCTL, &[device, LOOP_SET_FD, file]), 0);
        for fd in [file, device] {
            assert_eq!(self.raw(task, nr::CLOSE, &[fd]), 0);
        }
    }
}

/// A socket may have another in its queue, which has one in its own, and so on: closing the
/// first lets go of all of them.
#[test]
fn sockets_in_each_other_are_let_go_of_without_the_stack() {
    bounded(LONG, || {
        let mut m = Machine::new();
        let user = m.user;
        let (mut left, mut right) = m.pair(user);
        for _ in 0..20_000 {
            // What the last pair holds goes into the queue of a new one.
            let (near, far) = m.pair(user);
            assert_eq!(m.pass(user, near, right), 1);
            for fd in [left, right] {
                assert_eq!(m.raw(user, nr::CLOSE, &[fd]), 0);
            }
            (left, right) = (near, far);
        }
        for fd in [left, right] {
            assert_eq!(m.raw(user, nr::CLOSE, &[fd]), 0);
        }
        let (again, _) = m.pair(user);
        assert_eq!(again, left.min(right), "the kernel goes on");
    });
}

/// Each file of a layer that is looked up is remembered by the overlay, which nobody tells when
/// it goes.
#[test]
fn an_overlay_forgets_files_nothing_uses() {
    bounded(LONG, || {
        let mut m = Machine::new();
        let user = m.user;
        m.dirs(
            user,
            &["/w/l", "/w/k", "/w/m", "/w/l/stays", "/w/l/stays/in"],
        );
        let options = "lowerdir=/w/l:/w/k,userxattr";
        assert_eq!(m.mount(user, ["ov", "/w/m", "overlay"], 0, options), 0);
        // What is in use is kept: a directory with a working directory and a mount in it.
        assert_eq!(m.chdir(user, "/w/m/stays/in"), 0);
        assert_eq!(m.mount(user, ["t", "/w/m/stays", "tmpfs"], 0, ""), 0);
        m.put(user, "/w/l/one", "one");
        let held = m.open(user, "/w/m/one", open::O_RDONLY);
        let long = "n".repeat(200);
        let begun = HELD.get();
        for index in 0..40_000 {
            let name = format!("{long}{index}");
            assert_eq!(m.mkdir(user, &format!("/w/l/{name}")), 0);
            assert!(m.has(user, &format!("/w/m/{name}")));
            let gone = m.path(user, nr::UNLINKAT, &format!("/w/l/{name}"), &[AT_REMOVEDIR]);
            assert_eq!(gone, 0);
        }
        let grown = HELD.get() - begun;
        assert!(grown < 20 << 20, "{grown} bytes are kept");
        assert_eq!(m.getcwd(user).as_deref(), Ok("/w/m/stays/in"));
        let mut read = FrameBuilder::new(nr::READ, 1);
        read.arg(0, held).output(1, 8).arg(2, 8);
        assert_eq!(call(&mut m.kernel, user, &read).0, 3);
        assert_eq!(m.umount(user, "/w/m/stays", 0), 0);
        assert!(m.has(user, "/w/m/stays/in"));
    });
}

/// A file that is renamed in its layer is found by a new name each time.
#[test]
fn an_overlay_forgets_names_a_file_had() {
    bounded(LONG, || {
        let mut m = Machine::new();
        let user = m.user;
        m.dirs(user, &["/w/l", "/w/k", "/w/m"]);
        let options = "lowerdir=/w/l:/w/k,userxattr";
        assert_eq!(m.mount(user, ["ov", "/w/m", "overlay"], 0, options), 0);
        let long = "n".repeat(200);
        let name = |index: u32| format!("{long}{index}");
        m.put(user, &format!("/w/l/{}", name(0)), "one");
        let held = m.open(user, &format!("/w/m/{}", name(0)), open::O_RDONLY);
        assert!(held >= 0);
        let begun = HELD.get();
        for index in 1..20_000 {
            let (from, to) = (name(index - 1), name(index));
            assert_eq!(
                m.rename(user, &format!("/w/l/{from}"), &format!("/w/l/{to}")),
                0
            );
            assert!(m.has(user, &format!("/w/m/{to}")));
        }
        let grown = HELD.get() - begun;
        assert!(grown < 2 << 20, "{grown} bytes are kept");
    });
}

/// A directory of an image that says it is in another than the one that has it: the kernel
/// takes what the image fails with for an answer.
#[test]
fn a_directory_of_an_image_in_the_wrong_place_ends_nothing() {
    let mut m = Machine::new();
    let root = m.root;
    m.dirs(root, &["/d"]);
    m.write(root, "/image", &ext_image("ext2-1k"));
    m.loop_of(root, "/image");
    assert_eq!(m.mount(root, ["/dev/loop0", "/d", "ext2"], 0, ""), 0);
    m.dirs(root, &["/d/pp", "/d/qq", "/d/pp/dd"]);
    let (qq, dd) = (m.ino(root, "/d/qq"), m.ino(root, "/d/pp/dd"));
    assert_eq!(m.umount(root, "/d", 0), 0);
    let mut image = m.read(root, "/image");
    let mut own = dd.to_le_bytes().to_vec();
    own.extend_from_slice(&[12, 0, 1, 2, b'.', 0, 0, 0]);
    let at = image.windows(own.len()).position(|bytes| bytes == own);
    let up = at.expect("the directory is there") + own.len();
    image[up..up + 4].copy_from_slice(&qq.to_le_bytes());
    m.write(root, "/image", &image);

    assert_eq!(m.mount(root, ["/dev/loop0", "/d", "ext2"], 0, ""), 0);
    let flags = open::O_RDONLY | open::O_DIRECTORY;
    let held = ["/d/qq", "/d/pp/dd"].map(|path| m.open(root, path, flags));
    let _ = m.path(root, nr::UNLINKAT, "/d/pp/dd", &[AT_REMOVEDIR]);
    for fd in held.into_iter().rev().filter(|fd| *fd >= 0) {
        assert_eq!(m.raw(root, nr::CLOSE, &[fd]), 0);
    }
    assert_eq!(m.umount(root, "/d", 0), 0, "nothing is in use");
    assert!(m.has(root, "/image"));
}

/// An image that turns out not to be writable leaves no mount, no use of its device and no
/// memory behind.
#[test]
fn an_image_that_cannot_be_begun_leaves_nothing() {
    let host = common::SmallHost {
        inner: TestHost::default(),
        memory: 64 << 20,
        low: Rc::new(Cell::new(false)),
    };
    let mut m = Machine::on(Kernel::new(host));
    let root = m.root;
    m.dirs(root, &["/d"]);
    let mut image = ext_image("ext2-1k");
    // The first inode that is not reserved: one there cannot be.
    image[1024 + 84..1024 + 88].copy_from_slice(&1_u32.to_le_bytes());
    m.write(root, "/image", &image);
    m.loop_of(root, "/image");
    // `EUCLEAN`, each time: the filesystem is not there for the next to find.
    for _ in 0..50 {
        let made = m.mount(root, ["/dev/loop0", "/d", "ext2"], 0, "");
        assert_eq!(made, errno(Errno::EUCLEAN));
    }
}

/// Images damaged at random, mounted and used through the kernel: whatever they say the kernel
/// goes on, and no call takes long.
#[test]
fn fuzz_mounted_images() {
    fuzz(120, |dice| {
        let (name, kind, block) = *dice.of(&[
            ("ext2-1k", "ext2", 1024),
            ("ext4-1k-journal", "ext4", 1024),
            ("ext4-4k", "ext4", 4096),
            ("squash-gzip", "squashfs", 1024),
            ("squash-lz4", "squashfs", 1024),
            ("squash-zstd", "squashfs", 1024),
        ]);
        let is_ext = kind != "squashfs";
        let mut image = if is_ext {
            ext_image(name)
        } else {
            let fixtures = concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../system-storage/tests/fixtures"
            );
            std::fs::read(format!("{fixtures}/{name}.img")).expect("the fixture is there")
        };
        if is_ext {
            // Without the checksums the damage is not found before it is met.
            image[1024 + 101] &= !0x4;
        }
        let used: Vec<usize> = (0..image.len() / block)
            .filter(|at| image[at * block..][..block].iter().any(|byte| *byte != 0))
            .collect();
        for _ in 0..=dice.below(12) {
            let at = dice.of(&used) * block + {
                let span = *dice.of(&[64, 512, block]);
                dice.below(span)
            };
            let value = *dice.of(&[0, 1, u32::MAX, 0x7fff, 12, 0x1_0000]);
            let value = if dice.below(3) == 0 {
                u32::try_from(dice.next() >> 32).expect("half")
            } else {
                value
            };
            let end = (at + dice.of(&[1, 2, 4])).min(image.len());
            image[at..end].copy_from_slice(&value.to_le_bytes()[..end - at]);
        }
        let mut m = Machine::new();
        let root = m.root;
        m.dirs(root, &["/d", "/u", "/u/u", "/u/w", "/m"]);
        m.write(root, "/image", &image);
        m.loop_of(root, "/image");
        let flags = if is_ext { 0 } else { MS_RDONLY };
        if m.mount(root, ["/dev/loop0", "/d", kind], flags, "") != 0
            && m.mount(root, ["/dev/loop0", "/d", kind], MS_RDONLY, "") != 0
        {
            return;
        }
        let over = "lowerdir=/d,upperdir=/u/u,workdir=/u/w";
        let _ = m.mount(root, ["ov", "/m", "overlay"], 0, over);
        let mut paths: Vec<String> = ["/d", "/m"].map(str::to_owned).to_vec();
        let mut at = 0;
        while at < paths.len() && paths.len() < 40 {
            let top = paths[at].clone();
            at += 1;
            let fd = m.open(root, &top, open::O_RDONLY | open::O_DIRECTORY);
            if fd < 0 {
                continue;
            }
            for _ in 0..3 {
                let mut frame = FrameBuilder::new(nr::GETDENTS64, 1);
                frame.arg(0, fd).output(1, 2048).arg(2, 2048);
                let (ret, out) = call(&mut m.kernel, root, &frame);
                let Ok(count) = usize::try_from(ret) else {
                    break;
                };
                let names = common::dirents(&out[..count]);
                let names = names.into_iter().filter(|(name, _)| !name.starts_with('.'));
                paths.extend(names.take(8).map(|(name, _)| format!("{top}/{name}")));
            }
            let _ = m.raw(root, nr::CLOSE, &[fd]);
        }
        for _ in 0..40 {
            let (path, other) = (dice.of(&paths).clone(), dice.of(&paths).clone());
            let new = format!("{other}/n{}", dice.below(3));
            match dice.below(12) {
                0 => {
                    let _ = m.mkdir(root, &new);
                }
                1 => {
                    let _ = m.path(root, nr::UNLINKAT, &path, &[0]);
                }
                2 => {
                    let _ = m.path(root, nr::UNLINKAT, &path, &[AT_REMOVEDIR]);
                }
                3 => {
                    let _ = m.rename(root, &path, &new);
                }
                4 => {
                    let _ = m.path(root, nr::FCHMODAT, &path, &[0o4711]);
                }
                5 => {
                    let _ = m.path(root, nr::FCHOWNAT, &path, &[5, 5, 0]);
                }
                6 => {
                    let _ = m.chdir(root, &path);
                    let _ = m.getcwd(root);
                }
                7 | 8 => {
                    let flags = open::O_RDWR | open::O_CREAT | open::O_NONBLOCK;
                    let fd = m.open(root, dice.of(&[path, new]), flags);
                    let mut write = FrameBuilder::new(nr::WRITE, 1);
                    write.arg(0, fd).input(1, &[5; 3000]).arg(2, 3000);
                    let _ = call(&mut m.kernel, root, &write);
                    let size = *dice.of(&[0, 100, 70_000, 1 << 40]);
                    let _ = m.raw(root, nr::FTRUNCATE, &[fd, size]);
                    let _ = m.raw(root, nr::FSYNC, &[fd]);
                    let _ = m.raw(root, nr::CLOSE, &[fd]);
                }
                9 => {
                    let mut frame = FrameBuilder::new(nr::READLINKAT, 1);
                    frame.arg(0, CWD).input(1, &cstr(&path)).output(2, 99);
                    let _ = call(&mut m.kernel, root, frame.arg(3, 99));
                }
                _ => {
                    let flags = open::O_RDONLY | open::O_NONBLOCK;
                    let fd = m.open(root, &path, flags);
                    let off = *dice.of(&[0, 1, 5000, 1 << 31, 1 << 42]);
                    let mut read = FrameBuilder::new(nr::PREAD64, 1);
                    read.arg(0, fd).output(1, 5000).arg(2, 5000).arg(3, off);
                    let _ = call(&mut m.kernel, root, &read);
                    let mut stat = FrameBuilder::new(nr::FSTAT, 1);
                    stat.arg(0, fd).output(1, Stat::SIZE);
                    let _ = call(&mut m.kernel, root, &stat);
                    let _ = m.raw(root, nr::CLOSE, &[fd]);
                }
            }
        }
        let _ = m.chdir(root, "/");
        let _ = m.umount(root, "/m", MNT_DETACH);
        let _ = m.umount(root, "/d", MNT_DETACH);
        assert!(m.has(root, "/image"), "the kernel goes on");
    });
}
