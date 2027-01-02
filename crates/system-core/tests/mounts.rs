//! The mounts of a mount namespace: how what is mounted spreads to other mounts, `/proc` and
//! `/sys` as filesystems of their own, and the files of `/proc` that are other files.

#![cfg(feature = "kernel")]

mod common;

use common::{call, cstr, errno, len, openat};
use system_core::abi::{Errno, FrameBuilder, nr, open};
use system_core::host::TestHost;
use system_core::{Kernel, Pid, ProcessImage, TaskId};

const CWD: i64 = -100;
const MS_RDONLY: i64 = 1;
const MS_REMOUNT: i64 = 32;
const MS_NOSYMFOLLOW: i64 = 256;
const MS_BIND: i64 = 4096;
const MS_MOVE: i64 = 8192;
const MS_REC: i64 = 16384;
const MS_UNBINDABLE: i64 = 1 << 17;
const MS_PRIVATE: i64 = 1 << 18;
const MS_SLAVE: i64 = 1 << 19;
const MS_SHARED: i64 = 1 << 20;
const MNT_DETACH: i64 = 2;
const CLONE_NEWNS: i64 = 0x2_0000;
const CLONE_NEWUSER: i64 = 0x1000_0000;

struct Machine {
    kernel: Kernel,
    root: TaskId,
}

impl Machine {
    fn new() -> Self {
        let mut kernel = Kernel::new(TestHost::default());
        let _ = common::first(&mut kernel);
        let root = process(&mut kernel, true);
        Self { kernel, root }
    }

    fn mount_as(&mut self, task: TaskId, source: &str, at: &str, fs: &str, flags: i64) -> i64 {
        self.mount_with(task, [source, at, fs], flags, "")
    }

    fn mount_with(&mut self, task: TaskId, names: [&str; 3], flags: i64, data: &str) -> i64 {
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

    fn mount(&mut self, source: &str, at: &str, fs: &str, flags: i64) {
        let root = self.root;
        assert_eq!(self.mount_as(root, source, at, fs, flags), 0, "mount {at}");
    }

    fn umount_as(&mut self, task: TaskId, at: &str, flags: i64) -> i64 {
        let mut frame = FrameBuilder::new(nr::UMOUNT2, 1);
        frame.input(0, &cstr(at)).arg(1, flags);
        call(&mut self.kernel, task, &frame).0
    }

    fn umount(&mut self, at: &str) {
        let root = self.root;
        assert_eq!(self.umount_as(root, at, 0), 0, "umount {at}");
    }

    fn path(&mut self, task: TaskId, number: u32, path: &str, args: &[i64]) -> i64 {
        let mut frame = FrameBuilder::new(number, 1);
        frame.arg(0, CWD).input(1, &cstr(path));
        for (index, arg) in args.iter().enumerate() {
            frame.arg(index + 2, *arg);
        }
        call(&mut self.kernel, task, &frame).0
    }

    fn dirs(&mut self, paths: &[&str]) {
        for path in paths {
            let root = self.root;
            assert_eq!(self.path(root, nr::MKDIRAT, path, &[0o755]), 0, "{path}");
        }
    }

    fn has(&mut self, task: TaskId, path: &str) -> bool {
        self.path(task, nr::FACCESSAT, path, &[0]) == 0
    }

    fn open(&mut self, task: TaskId, path: &str, flags: u32) -> i64 {
        call(&mut self.kernel, task, &openat(path, flags, 0o755)).0
    }

    fn put(&mut self, task: TaskId, path: &str, text: &str) -> i64 {
        let fd = self.open(task, path, open::O_WRONLY | open::O_CREAT | open::O_TRUNC);
        if fd < 0 {
            return fd;
        }
        let mut frame = FrameBuilder::new(nr::WRITE, 1);
        frame
            .arg(0, fd)
            .input(1, text.as_bytes())
            .arg(2, len(text.len()));
        let wrote = call(&mut self.kernel, task, &frame).0;
        self.raw(task, nr::CLOSE, &[fd]);
        wrote
    }

    fn text_of(&mut self, task: TaskId, fd: i64) -> String {
        let mut text = Vec::new();
        loop {
            let mut frame = FrameBuilder::new(nr::READ, 1);
            frame.arg(0, fd).output(1, 4096).arg(2, 4096);
            let (count, out) = call(&mut self.kernel, task, &frame);
            assert!(count >= 0, "read: {count}");
            if count == 0 {
                break;
            }
            text.extend_from_slice(&out[..usize::try_from(count).expect("a count")]);
        }
        self.raw(task, nr::CLOSE, &[fd]);
        String::from_utf8(text).expect("text")
    }

    fn read(&mut self, task: TaskId, path: &str) -> String {
        let fd = self.open(task, path, open::O_RDONLY);
        assert!(fd >= 0, "open {path}: {fd}");
        self.text_of(task, fd)
    }

    fn raw(&mut self, task: TaskId, number: u32, args: &[i64]) -> i64 {
        let mut frame = FrameBuilder::new(number, 1);
        for (index, arg) in args.iter().enumerate() {
            frame.arg(index, *arg);
        }
        call(&mut self.kernel, task, &frame).0
    }

    fn link(&mut self, task: TaskId, path: &str) -> Result<String, i64> {
        let mut frame = FrameBuilder::new(nr::READLINKAT, 1);
        frame
            .arg(0, CWD)
            .input(1, &cstr(path))
            .output(2, 256)
            .arg(3, 256);
        let (count, out) = call(&mut self.kernel, task, &frame);
        let count = usize::try_from(count).map_err(|_| count)?;
        Ok(String::from_utf8(out[..count].to_vec()).expect("text"))
    }

    /// The optional fields of the last mount on `at` in the `mountinfo` of `task`, which say
    /// how mounting spreads, or `None` when nothing is mounted there.
    fn spreads(&mut self, task: TaskId, at: &str) -> Option<String> {
        let info = self.read(task, "/proc/self/mountinfo");
        let line = info
            .lines()
            .rfind(|line| line.split(' ').nth(4) == Some(at))?;
        let fields: Vec<&str> = line
            .split(' ')
            .skip(6)
            .take_while(|it| *it != "-")
            .collect();
        Some(fields.join(" "))
    }

    fn exec(&mut self, task: TaskId, path: &str) -> Option<i64> {
        let mut block = Vec::new();
        block.extend_from_slice(&[0; 24]);
        block.extend_from_slice(&1_u32.to_le_bytes());
        block.extend_from_slice(&[0; 12]);
        block.extend_from_slice(b"it\0");
        let mut frame = FrameBuilder::new(nr::NURITEO_EXEC, 1);
        frame
            .arg(0, CWD)
            .input(1, &cstr(path))
            .input(2, &block)
            .arg(3, len(block.len()));
        match self
            .kernel
            .submit(task, system_core::wait::Slot::Sync, frame.build())
        {
            system_core::wait::SysOutcome::Done(reply) => Some(reply.ret),
            _ => None,
        }
    }
}

fn process(kernel: &mut Kernel, root: bool) -> TaskId {
    kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), root)
        .expect("init exists")
}

#[test]
fn what_is_mounted_in_a_shared_mount_is_in_its_peers_and_its_slaves() {
    let mut m = Machine::new();
    let root = m.root;
    m.dirs(&["/tmp/a", "/tmp/peer", "/tmp/slave", "/tmp/alone"]);
    m.mount("a", "/tmp/a", "tmpfs", 0);
    assert_eq!(m.spreads(root, "/tmp/a").as_deref(), Some(""));
    m.mount("none", "/tmp/a", "", MS_SHARED);
    assert_eq!(m.spreads(root, "/tmp/a").as_deref(), Some("shared:1"));
    m.dirs(&["/tmp/a/x", "/tmp/a/y"]);

    // A bind mount is a peer, until it is made something else.
    for at in ["/tmp/peer", "/tmp/slave", "/tmp/alone"] {
        m.mount("/tmp/a", at, "", MS_BIND);
        assert_eq!(m.spreads(root, at).as_deref(), Some("shared:1"), "{at}");
    }
    m.mount("none", "/tmp/slave", "", MS_SLAVE);
    m.mount("none", "/tmp/alone", "", MS_PRIVATE);
    assert_eq!(m.spreads(root, "/tmp/slave").as_deref(), Some("master:1"));
    assert_eq!(m.spreads(root, "/tmp/alone").as_deref(), Some(""));

    m.mount("x", "/tmp/a/x", "tmpfs", 0);
    assert_eq!(m.put(root, "/tmp/a/x/file", "one"), 3);
    assert_eq!(m.read(root, "/tmp/peer/x/file"), "one");
    assert_eq!(m.read(root, "/tmp/slave/x/file"), "one");
    assert!(!m.has(root, "/tmp/alone/x/file"));
    assert_eq!(m.spreads(root, "/tmp/a/x"), m.spreads(root, "/tmp/peer/x"));
    assert!(
        m.spreads(root, "/tmp/slave/x")
            .expect("it is there")
            .starts_with("master:")
    );

    // From a peer it comes back; from a slave it does not.
    m.mount("y", "/tmp/slave/y", "tmpfs", 0);
    assert_eq!(m.put(root, "/tmp/slave/y/file", "two"), 3);
    assert!(!m.has(root, "/tmp/a/y/file") && !m.has(root, "/tmp/peer/y/file"));
    m.umount("/tmp/peer/x");
    for at in ["/tmp/a/x/file", "/tmp/slave/x/file"] {
        assert!(!m.has(root, at), "{at}");
    }

    // Who is in one of them keeps all of them.
    m.mount("x", "/tmp/a/x", "tmpfs", 0);
    assert_eq!(m.put(root, "/tmp/a/x/file", "one"), 3);
    let held = m.open(root, "/tmp/slave/x/file", open::O_RDONLY);
    assert_eq!(m.umount_as(root, "/tmp/a/x", 0), errno(Errno::EBUSY));
    assert_eq!(m.umount_as(root, "/tmp/a/x", MNT_DETACH), 0);
    assert!(!m.has(root, "/tmp/slave/x/file"));
    assert_eq!(m.text_of(root, held), "one");
}

#[test]
fn a_slave_that_is_shared_passes_on_what_it_gets_and_the_last_of_a_group_leaves_its_slaves() {
    let mut m = Machine::new();
    let root = m.root;
    m.dirs(&["/tmp/a", "/tmp/b", "/tmp/c"]);
    m.mount("a", "/tmp/a", "tmpfs", 0);
    m.mount("none", "/tmp/a", "", MS_SHARED);
    m.dirs(&["/tmp/a/x"]);
    m.mount("/tmp/a", "/tmp/b", "", MS_BIND);
    m.mount("none", "/tmp/b", "", MS_SLAVE);
    m.mount("none", "/tmp/b", "", MS_SHARED);
    assert_eq!(
        m.spreads(root, "/tmp/b").as_deref(),
        Some("shared:2 master:1")
    );
    m.mount("/tmp/b", "/tmp/c", "", MS_BIND);
    m.mount("none", "/tmp/c", "", MS_SLAVE);
    assert_eq!(m.spreads(root, "/tmp/c").as_deref(), Some("master:2"));
    m.mount("x", "/tmp/a/x", "tmpfs", 0);
    assert_eq!(m.put(root, "/tmp/a/x/file", "one"), 3);
    assert_eq!(m.read(root, "/tmp/c/x/file"), "one");
    m.umount("/tmp/a/x");
    assert!(!m.has(root, "/tmp/c/x/file") && !m.has(root, "/tmp/b/x/file"));

    // `b` goes, and `c` is a slave of `a`; then `a` does, and it is of nobody.
    m.umount("/tmp/b");
    assert_eq!(m.spreads(root, "/tmp/c").as_deref(), Some("master:1"));
    m.umount("/tmp/a");
    assert_eq!(m.spreads(root, "/tmp/c").as_deref(), Some(""));
}

#[test]
fn an_unbindable_mount_is_not_bound_and_a_shared_one_does_not_move() {
    let mut m = Machine::new();
    let root = m.root;
    let invalid = errno(Errno::EINVAL);
    m.dirs(&["/tmp/a", "/tmp/b", "/tmp/c"]);
    m.mount("a", "/tmp/a", "tmpfs", 0);
    m.dirs(&["/tmp/a/x", "/tmp/a/y"]);
    m.mount("x", "/tmp/a/x", "tmpfs", 0);
    m.mount("none", "/tmp/a/x", "", MS_UNBINDABLE);
    assert_eq!(m.put(root, "/tmp/a/x/file", "one"), 3);
    assert_eq!(m.spreads(root, "/tmp/a/x").as_deref(), Some("unbindable"));
    assert_eq!(m.mount_as(root, "/tmp/a/x", "/tmp/b", "", MS_BIND), invalid);
    m.mount("/tmp/a", "/tmp/b", "", MS_BIND | MS_REC);
    assert!(!m.has(root, "/tmp/b/x/file"), "left out of the copy");
    m.umount("/tmp/b");

    // One kind at a time, and of a mount.
    let both = MS_SHARED | MS_PRIVATE;
    assert_eq!(m.mount_as(root, "none", "/tmp/a", "", both), invalid);
    assert_eq!(m.mount_as(root, "none", "/tmp/a/y", "", MS_SHARED), invalid);

    m.mount("none", "/tmp/a", "", MS_SHARED);
    m.mount("y", "/tmp/a/y", "tmpfs", 0);
    assert_eq!(m.mount_as(root, "/tmp/a/y", "/tmp/c", "", MS_MOVE), invalid);
    m.mount("none", "/tmp/a", "", MS_PRIVATE);
    m.mount("/tmp/a/y", "/tmp/c", "", MS_MOVE);
    let into = m.mount_as(root, "/tmp/a", "/tmp/a/y", "", MS_MOVE);
    assert_eq!(into, errno(Errno::ELOOP));
}

#[test]
fn a_mount_namespace_is_a_peer_of_the_one_it_is_a_copy_of_and_a_slave_for_less_privilege() {
    let mut m = Machine::new();
    let root = m.root;
    m.dirs(&["/tmp/a"]);
    m.mount("a", "/tmp/a", "tmpfs", 0);
    m.mount("none", "/tmp/a", "", MS_SHARED);
    m.dirs(&["/tmp/a/x", "/tmp/a/y"]);
    let apart = process(&mut m.kernel, true);
    assert_eq!(m.raw(apart, nr::UNSHARE, &[CLONE_NEWNS]), 0);
    assert_eq!(m.spreads(apart, "/tmp/a").as_deref(), Some("shared:1"));
    assert_eq!(m.mount_as(apart, "x", "/tmp/a/x", "tmpfs", 0), 0);
    assert!(m.spreads(root, "/tmp/a/x").is_some());

    let user = process(&mut m.kernel, false);
    assert_eq!(m.raw(user, nr::UNSHARE, &[CLONE_NEWUSER | CLONE_NEWNS]), 0);
    assert_eq!(m.spreads(user, "/tmp/a").as_deref(), Some("master:1"));
    assert_eq!(m.mount_as(user, "y", "/tmp/a/y", "tmpfs", 0), 0);
    assert!(m.spreads(root, "/tmp/a/y").is_none());
    // What came with the copy stays where it is, and hides what is under it.
    let invalid = errno(Errno::EINVAL);
    assert_eq!(m.umount_as(user, "/tmp/a/x", 0), invalid);
    m.umount("/tmp/a/x");
    assert!(
        m.spreads(user, "/tmp/a/x").is_none(),
        "but not when it goes"
    );
}

#[test]
fn proc_and_sys_are_bound_with_what_is_in_them_and_mounted_on() {
    let mut m = Machine::new();
    let root = m.root;
    m.dirs(&["/tmp/new", "/tmp/one"]);
    m.mount("/", "/tmp/new", "", MS_BIND | MS_REC);
    assert!(m.has(root, "/tmp/new/proc/self/status"));
    assert!(m.has(root, "/tmp/new/sys/devices/system/cpu"));
    assert!(m.has(root, "/tmp/new/sys/fs/cgroup/cgroup.procs"));

    // A part of it read-only, and a file of it hidden, in the one place.
    let name = "/tmp/new/proc/sys/kernel/hostname";
    m.mount("/tmp/new/proc/sys", "/tmp/new/proc/sys", "", MS_BIND);
    let remount = MS_REMOUNT | MS_BIND | MS_RDONLY;
    m.mount("none", "/tmp/new/proc/sys", "", remount);
    assert_eq!(m.put(root, name, "other"), errno(Errno::EROFS));
    assert_eq!(m.put(root, "/proc/sys/kernel/hostname", "other"), 5);
    assert_eq!(m.read(root, name), "other\n");
    m.mount("/dev/null", "/tmp/new/proc/meminfo", "", MS_BIND);
    assert_eq!(m.read(root, "/tmp/new/proc/meminfo"), "");
    assert_ne!(m.read(root, "/proc/meminfo"), "");
    let info = m.read(root, "/proc/self/mountinfo");
    assert!(
        info.contains(" /sys /tmp/new/proc/sys ro,")
            && info.contains(" /null /tmp/new/proc/meminfo "),
        "{info}"
    );
    assert_eq!(m.umount_as(root, "/tmp/new", MNT_DETACH), 0);

    // Never on a descriptor, and on an entry of a process until that ends.
    let fd = m.open(root, "/dev/null", open::O_RDONLY | open::O_PATH);
    let entry = format!("/proc/self/fd/{fd}");
    let link = m.open(root, &entry, open::O_PATH | open::O_NOFOLLOW);
    let entry = format!("/proc/self/fd/{link}");
    let refused = m.mount_as(root, "/dev/zero", &entry, "", MS_BIND);
    assert_eq!(refused, errno(Errno::ENOENT));
    let other = process(&mut m.kernel, true);
    let pid = m.raw(other, nr::GETPID, &[]);
    m.mount("t", &format!("/proc/{pid}/ns"), "tmpfs", 0);
    let mut exit = FrameBuilder::new(nr::EXIT_GROUP, 1);
    exit.arg(0, 0);
    let _ = m
        .kernel
        .submit(other, system_core::wait::Slot::Sync, exit.build());
    assert!(
        !m.read(root, "/proc/mounts")
            .contains(&format!("/proc/{pid}/"))
    );
}

#[test]
fn a_proc_has_its_own_options() {
    let mut m = Machine::new();
    let root = m.root;
    let user = process(&mut m.kernel, false);
    m.dirs(&["/tmp/p"]);
    let names = ["proc", "/tmp/p", "proc"];
    assert_eq!(m.mount_with(root, names, 0, "hidepid=2,subset=pid"), 0);
    let (mine, other) = (m.raw(user, nr::GETPID, &[]), m.raw(root, nr::GETPID, &[]));
    assert!(m.has(user, &format!("/tmp/p/{mine}/status")));
    assert!(!m.has(user, &format!("/tmp/p/{other}")));
    assert!(m.has(user, &format!("/proc/{other}/status")));
    assert!(m.has(root, &format!("/tmp/p/{mine}/status")));
    assert!(!m.has(root, "/tmp/p/version") && m.has(root, "/proc/version"));
    let mounts = m.read(root, "/proc/mounts");
    assert!(
        mounts.contains("proc /tmp/p proc rw,relatime,hidepid=invisible,subset=pid 0 0"),
        "{mounts}"
    );
    let wrong = m.mount_with(root, names, 0, "hidepid=9");
    assert_eq!(wrong, errno(Errno::EINVAL));
}

#[test]
fn a_mount_may_keep_links_from_being_followed() {
    let mut m = Machine::new();
    let root = m.root;
    m.dirs(&["/tmp/a"]);
    m.mount("a", "/tmp/a", "tmpfs", MS_NOSYMFOLLOW);
    assert_eq!(m.put(root, "/tmp/a/file", "one"), 3);
    let mut frame = FrameBuilder::new(nr::SYMLINKAT, 1);
    frame
        .input(0, &cstr("file"))
        .arg(1, CWD)
        .input(2, &cstr("/tmp/a/link"));
    assert_eq!(call(&mut m.kernel, root, &frame).0, 0);
    assert_eq!(m.link(root, "/tmp/a/link").as_deref(), Ok("file"));
    let followed = m.open(root, "/tmp/a/link", open::O_RDONLY);
    assert_eq!(followed, errno(Errno::ELOOP));
    assert!(
        m.read(root, "/proc/mounts")
            .contains("/tmp/a tmpfs rw,relatime,nosymfollow")
    );
}

#[test]
fn the_program_of_a_process_is_the_file_whatever_its_name_is() {
    let mut m = Machine::new();
    let root = m.root;
    let elf = "\x7fELF\x02\x01\x01 the first";
    assert!(m.put(root, "/tmp/it", elf) > 0);
    assert_eq!(m.exec(root, "/tmp/it"), None);
    assert_eq!(m.link(root, "/proc/self/exe").as_deref(), Ok("/tmp/it"));

    // Another file has the name now; the program is the one that was started.
    assert_eq!(m.path(root, nr::UNLINKAT, "/tmp/it", &[0]), 0);
    assert!(m.put(root, "/tmp/it", "another") > 0);
    assert_eq!(
        m.link(root, "/proc/self/exe").as_deref(),
        Ok("/tmp/it (deleted)")
    );
    assert_eq!(m.read(root, "/proc/self/exe"), elf);
    let program = m.raw(root, nr::NURITEO_PROGRAM, &[]);
    assert_eq!(m.text_of(root, program), elf);
    assert_eq!(m.exec(root, "/proc/self/exe"), None);
    assert_eq!(m.read(root, "/proc/self/exe"), elf);

    // One of a file that never had a name, by its descriptor, which closes with the exec.
    let mut frame = FrameBuilder::new(nr::MEMFD_CREATE, 1);
    frame.input(0, &cstr("copy")).arg(1, 1);
    let fd = call(&mut m.kernel, root, &frame).0;
    let mut frame = FrameBuilder::new(nr::WRITE, 1);
    frame
        .arg(0, fd)
        .input(1, elf.as_bytes())
        .arg(2, len(elf.len()));
    assert!(call(&mut m.kernel, root, &frame).0 > 0);
    assert_eq!(m.exec(root, &format!("/proc/self/fd/{fd}")), None);
    assert_eq!(
        m.link(root, "/proc/self/exe").as_deref(),
        Ok("/memfd:copy (deleted)")
    );
    assert_eq!(m.read(root, "/proc/self/exe"), elf);

    // Where others are is for who may look into them.
    let user = process(&mut m.kernel, false);
    let pid = m.raw(root, nr::GETPID, &[]);
    for entry in ["exe", "cwd", "root"] {
        let path = format!("/proc/{pid}/{entry}");
        assert_eq!(m.link(user, &path), Err(errno(Errno::EACCES)));
        assert!(m.link(root, &path).is_ok());
    }
    assert_eq!(m.link(root, "/proc/self/root").as_deref(), Ok("/"));
}

const AT_RECURSIVE: i64 = 0x8000;
const OPEN_TREE_CLONE: i64 = 1;
const MOVE_MOUNT_F_EMPTY_PATH: i64 = 4;
const MOVE_MOUNT_SET_GROUP: i64 = 0x100;
const MOVE_MOUNT_BENEATH: i64 = 0x200;
const SET_FLAG: i64 = 0;
const SET_STRING: i64 = 1;
const CMD_CREATE: i64 = 6;
const CMD_RECONFIGURE: i64 = 7;
const ATTR_RDONLY: u64 = 1;
const ATTR_NOEXEC: u64 = 8;

impl Machine {
    fn fsopen(&mut self, task: TaskId, fs: &str) -> i64 {
        let mut frame = FrameBuilder::new(nr::FSOPEN, 1);
        frame.input(0, &cstr(fs));
        call(&mut self.kernel, task, &frame).0
    }

    fn fsconfig(&mut self, task: TaskId, fd: i64, cmd: i64, key: &str, value: &str) -> i64 {
        let mut frame = FrameBuilder::new(nr::FSCONFIG, 1);
        frame.arg(0, fd).arg(1, cmd);
        if !key.is_empty() {
            frame.input(2, &cstr(key));
        }
        if !value.is_empty() {
            frame.input(3, &cstr(value));
        }
        call(&mut self.kernel, task, &frame).0
    }

    /// A mount of a new filesystem, in no place.
    fn made(&mut self, fs: &str, options: &[(&str, &str)], attrs: u64) -> i64 {
        let root = self.root;
        let fd = self.fsopen(root, fs);
        assert!(fd >= 0, "fsopen {fs}: {fd}");
        for (key, value) in options {
            assert_eq!(self.fsconfig(root, fd, SET_STRING, key, value), 0, "{key}");
        }
        assert_eq!(self.fsconfig(root, fd, CMD_CREATE, "", ""), 0);
        let mount = self.raw(root, nr::FSMOUNT, &[fd, 0, attrs.cast_signed()]);
        assert!(mount >= 0, "fsmount: {mount}");
        self.raw(root, nr::CLOSE, &[fd]);
        mount
    }

    fn move_mount(&mut self, from: (i64, &str), to: &str, flags: i64) -> i64 {
        let root = self.root;
        let mut frame = FrameBuilder::new(nr::MOVE_MOUNT, 1);
        frame
            .arg(0, from.0)
            .input(1, &cstr(from.1))
            .arg(2, CWD)
            .input(3, &cstr(to))
            .arg(4, flags);
        call(&mut self.kernel, root, &frame).0
    }

    fn setattr(&mut self, path: &str, flags: i64, words: [u64; 4]) -> i64 {
        let root = self.root;
        let attr: Vec<u8> = words.iter().flat_map(|word| word.to_le_bytes()).collect();
        let mut frame = FrameBuilder::new(nr::MOUNT_SETATTR, 1);
        frame
            .arg(0, CWD)
            .input(1, &cstr(path))
            .arg(2, flags)
            .input(3, &attr)
            .arg(4, 32);
        call(&mut self.kernel, root, &frame).0
    }

    /// The unique ids of the mounts below the one `id`.
    fn listed(&mut self, task: TaskId, id: i64) -> Result<Vec<u64>, i64> {
        let mut frame = FrameBuilder::new(nr::LISTMOUNT, 1);
        frame.arg(0, id).output(3, 1024).arg(4, 1024);
        let (ret, out) = call(&mut self.kernel, task, &frame);
        if ret < 0 {
            return Err(ret);
        }
        let ids = out[..usize::try_from(ret).expect("a length")]
            .as_chunks::<8>()
            .0;
        Ok(ids.iter().map(|id| u64::from_le_bytes(*id)).collect())
    }
}

#[test]
fn a_filesystem_is_made_step_by_step_and_mounted_where_it_is_put() {
    let mut m = Machine::new();
    let root = m.root;
    m.dirs(&["/mnt"]);
    assert_eq!(m.fsopen(root, "nofs"), errno(Errno::ENODEV));
    let fd = m.fsopen(root, "tmpfs");
    assert_eq!(
        m.raw(root, nr::FSMOUNT, &[fd, 0, 0]),
        errno(Errno::EINVAL),
        "it is not made yet"
    );
    assert_eq!(
        m.fsconfig(root, fd, SET_FLAG, "nonsense", ""),
        errno(Errno::EINVAL)
    );
    let mut message = FrameBuilder::new(nr::READ, 1);
    message.arg(0, fd).output(1, 100).arg(2, 100);
    let (ret, why) = call(&mut m.kernel, root, &message);
    assert!(ret > 0, "it says why: {ret}");
    assert!(why.starts_with(b"e tmpfs: Unknown parameter 'nonsense'"));
    let (ret, _) = call(&mut m.kernel, root, &message);
    assert_eq!(ret, errno(Errno::ENODATA), "once");
    assert_eq!(m.fsconfig(root, fd, SET_STRING, "mode", "0700"), 0);
    assert_eq!(m.fsconfig(root, fd, SET_STRING, "source", "scratch"), 0);
    assert_eq!(
        m.fsconfig(root, fd, SET_STRING, "source", "again"),
        errno(Errno::EINVAL)
    );
    assert_eq!(m.fsconfig(root, fd, CMD_CREATE, "", ""), 0);
    assert_eq!(
        m.fsconfig(root, fd, CMD_CREATE, "", ""),
        errno(Errno::EBUSY)
    );
    let mount = m.raw(root, nr::FSMOUNT, &[fd, 0, ATTR_NOEXEC.cast_signed()]);
    assert!(mount >= 0);
    assert_eq!(m.raw(root, nr::FSMOUNT, &[fd, 0, 0]), errno(Errno::EBUSY));
    assert!(
        !m.read(root, "/proc/self/mounts").contains("scratch"),
        "it is nowhere"
    );
    assert_eq!(
        m.move_mount((mount, ""), "/mnt", MOVE_MOUNT_F_EMPTY_PATH),
        0
    );
    let mounts = m.read(root, "/proc/self/mounts");
    let line = mounts.lines().find(|line| line.starts_with("scratch "));
    assert!(line.is_some_and(|line| line.contains("noexec")), "{mounts}");
    let (creates, runs) = (i64::from(open::O_CREAT), 1);
    let mut frame = FrameBuilder::new(nr::OPENAT, 1);
    frame.arg(0, CWD).input(1, &cstr("/mnt/tool"));
    frame.arg(2, creates).arg(3, 0o755);
    assert!(call(&mut m.kernel, root, &frame).0 >= 0);
    for (path, want) in [("/mnt/tool", errno(Errno::EACCES)), ("/mnt", 0)] {
        let mut frame = FrameBuilder::new(nr::FACCESSAT, 1);
        frame.arg(0, CWD).input(1, &cstr(path)).arg(2, runs);
        assert_eq!(call(&mut m.kernel, root, &frame).0, want, "{path}");
    }
    // It stays when the descriptor goes.
    m.raw(root, nr::CLOSE, &[mount]);
    assert!(m.put(root, "/mnt/file", "there") >= 0);

    let mut pick = FrameBuilder::new(nr::FSPICK, 1);
    pick.arg(0, CWD).input(1, &cstr("/mnt")).arg(2, 0);
    let picked = call(&mut m.kernel, root, &pick).0;
    assert!(picked >= 0);
    assert_eq!(m.fsconfig(root, picked, SET_FLAG, "ro", ""), 0);
    assert_eq!(m.fsconfig(root, picked, CMD_RECONFIGURE, "", ""), 0);
    assert_eq!(m.put(root, "/mnt/file", "no"), errno(Errno::EROFS));
}

#[test]
fn a_tree_that_is_put_nowhere_goes_with_its_descriptor() {
    let mut m = Machine::new();
    let root = m.root;
    m.dirs(&["/a", "/b"]);
    m.mount("a", "/a", "tmpfs", 0);
    m.dirs(&["/a/in"]);
    m.mount("in", "/a/in", "tmpfs", 0);
    assert!(m.put(root, "/a/in/file", "deep") >= 0);

    assert_eq!(
        m.path(root, nr::OPEN_TREE, "/a", &[AT_RECURSIVE]),
        errno(Errno::EINVAL)
    );
    let whole = m.path(root, nr::OPEN_TREE, "/a", &[OPEN_TREE_CLONE | AT_RECURSIVE]);
    assert!(whole >= 0);
    // What is in it is reached through the descriptor, in no namespace.
    assert_eq!(
        m.read(root, &format!("/proc/self/fd/{whole}/in/file")),
        "deep"
    );
    assert_eq!(m.move_mount((whole, ""), "/b", MOVE_MOUNT_F_EMPTY_PATH), 0);
    assert_eq!(m.read(root, "/b/in/file"), "deep");
    assert_eq!(m.raw(root, nr::CLOSE, &[whole]), 0);
    assert!(m.has(root, "/b/in/file"), "it was put somewhere");

    let one = m.path(root, nr::OPEN_TREE, "/a", &[OPEN_TREE_CLONE]);
    assert!(one >= 0);
    assert!(!m.has(root, &format!("/proc/self/fd/{one}/in/file")));
    assert_eq!(m.raw(root, nr::CLOSE, &[one]), 0);
    m.umount("/a/in");
    m.umount("/a");
    // A tmpfs that was made and never put anywhere ends too.
    let lost = m.made("tmpfs", &[], 0);
    assert_eq!(m.raw(root, nr::CLOSE, &[lost]), 0);
}

#[test]
fn a_mount_goes_beneath_another_and_joins_its_group() {
    let mut m = Machine::new();
    let root = m.root;
    m.dirs(&["/a", "/b"]);
    m.mount("top", "/a", "tmpfs", 0);
    assert!(m.put(root, "/a/top", "") >= 0);
    let below = m.made("tmpfs", &[("source", "below")], 0);
    let flags = MOVE_MOUNT_F_EMPTY_PATH | MOVE_MOUNT_BENEATH;
    assert_eq!(m.move_mount((below, ""), "/b", flags), errno(Errno::EINVAL));
    assert_eq!(m.move_mount((below, ""), "/a", flags), 0);
    assert!(m.has(root, "/a/top"));
    m.umount("/a");
    assert!(!m.has(root, "/a/top"), "the other one shows");
    assert!(m.read(root, "/proc/self/mounts").contains("below /a "));

    m.mount("none", "/a", "", MS_SHARED);
    m.mount("/a", "/b", "", MS_BIND);
    m.mount("none", "/b", "", MS_PRIVATE);
    assert_eq!(m.move_mount((CWD, "/a"), "/b", MOVE_MOUNT_SET_GROUP), 0);
    assert_eq!(m.spreads(root, "/a"), m.spreads(root, "/b"));
}

#[test]
fn the_attributes_of_a_tree_change_together_or_not_at_all() {
    let mut m = Machine::new();
    let root = m.root;
    m.dirs(&["/a"]);
    m.mount("a", "/a", "tmpfs", 0);
    m.dirs(&["/a/in"]);
    m.mount("in", "/a/in", "tmpfs", 0);
    assert!(m.put(root, "/a/in/file", "x") >= 0);

    assert_eq!(
        m.setattr("/a", 0, [0x10_0000, 0, 0, 0]),
        errno(Errno::EINVAL)
    );
    assert_eq!(m.setattr("/a", 0, [0x10, 0, 0, 0]), errno(Errno::EINVAL));
    assert_eq!(m.setattr("/a", 0, [0; 4]), 0);
    assert_eq!(
        m.setattr("/a/in/file", 0, [ATTR_RDONLY, 0, 0, 0]),
        errno(Errno::EINVAL)
    );
    let written = m.open(root, "/a/in/file", open::O_WRONLY);
    assert!(written >= 0);
    let read_only = [ATTR_RDONLY, 0, 0, 0];
    assert_eq!(
        m.setattr("/a", AT_RECURSIVE, read_only),
        errno(Errno::EBUSY)
    );
    assert!(m.put(root, "/a/file", "x") >= 0, "neither changed");
    m.raw(root, nr::CLOSE, &[written]);
    assert_eq!(m.setattr("/a", AT_RECURSIVE, read_only), 0);
    assert_eq!(m.put(root, "/a/file", "x"), errno(Errno::EROFS));
    assert_eq!(m.put(root, "/a/in/file", "x"), errno(Errno::EROFS));
    let shared = [0, ATTR_RDONLY, MS_SHARED.cast_unsigned(), 0];
    assert_eq!(m.setattr("/a", 0, shared), 0);
    assert!(m.put(root, "/a/file", "x") >= 0);
    assert!(
        m.spreads(root, "/a")
            .is_some_and(|how| how.contains("shared"))
    );
    assert_eq!(m.put(root, "/a/in/file", "x"), errno(Errno::EROFS));
}

#[test]
fn mounts_are_told_of_by_ids_that_are_not_used_again() {
    let mut m = Machine::new();
    let root = m.root;
    m.dirs(&["/a"]);
    let before = m.listed(root, -1).expect("the mounts");
    m.mount("here", "/a", "tmpfs", MS_RDONLY);
    let after = m.listed(root, -1).expect("the mounts");
    assert_eq!(after.len(), before.len() + 1);
    let id = *after.last().expect("the new one");
    assert!(!before.contains(&id));
    assert_eq!(m.listed(root, id.cast_signed()), Ok(Vec::new()));
    assert_eq!(m.listed(root, 7), Err(errno(Errno::EINVAL)));

    let stat = |m: &mut Machine, mask: i64, room: usize| {
        let mut frame = FrameBuilder::new(nr::STATMOUNT, 1);
        frame
            .arg(0, id.cast_signed())
            .arg(1, mask)
            .output(3, room)
            .arg(4, len(room));
        call(&mut m.kernel, root, &frame)
    };
    let (ret, out) = stat(&mut m, 0x32, 1024);
    let told = &out[..usize::try_from(ret).expect("a length")];
    let word = |at: usize| u64::from_le_bytes(told[at..at + 8].try_into().expect("eight"));
    assert_eq!(word(8), 0x32, "the type, the place and the basics");
    assert_eq!(word(40), id);
    assert_eq!(word(64) & ATTR_RDONLY, ATTR_RDONLY);
    assert_eq!(&told[512..], b"tmpfs\0/a\0");
    assert_eq!(stat(&mut m, 0x32, 516).0, errno(Errno::EOVERFLOW));
    assert_eq!(stat(&mut m, 2, 64).0, 64, "as much as there is room for");
    m.umount("/a");
    assert_eq!(stat(&mut m, 2, 512).0, errno(Errno::ENOENT));
}

#[test]
fn a_program_that_a_thread_starts_is_where_the_thread_was() {
    const CLONE_NEWNS: i64 = 0x2_0000;
    let mut m = Machine::new();
    let root = m.root;
    assert!(m.put(root, "/tmp/it", "\x7fELF\x02\x01\x01 it") > 0);
    for turn in 0..2 {
        let thread = m.kernel.create_thread(root).expect("it runs");
        assert_eq!(m.raw(thread, nr::UNSHARE, &[CLONE_NEWNS]), 0);
        if turn == 1 {
            // The first thread is somewhere of its own as well.
            assert_eq!(m.raw(root, nr::UNSHARE, &[CLONE_NEWNS]), 0);
        }
        let mut chdir = FrameBuilder::new(nr::CHDIR, 1);
        chdir.input(0, &cstr("/tmp"));
        assert_eq!(call(&mut m.kernel, thread, &chdir).0, 0);
        assert_eq!(m.exec(thread, "/tmp/it"), None);
        assert_eq!(m.link(root, "/proc/self/cwd").as_deref(), Ok("/tmp"));
        chdir = FrameBuilder::new(nr::CHDIR, 1);
        chdir.input(0, &cstr("/"));
        assert_eq!(call(&mut m.kernel, root, &chdir).0, 0);
    }
}

#[test]
fn any_thread_starts_a_program_and_goes_on_as_the_first() {
    const CLONE_NEWUTS: i64 = 0x0400_0000;
    let mut m = Machine::new();
    let root = m.root;
    assert!(m.put(root, "/tmp/it", "\x7fELF\x02\x01\x01 it") > 0);
    let thread = m.kernel.create_thread(root).expect("it runs");
    assert_eq!(m.raw(thread, nr::UNSHARE, &[CLONE_NEWUTS]), 0);
    let task = thread.as_u32();
    let own = format!("{}/task/{task}", root.as_u32());
    assert_eq!(m.link(thread, "/proc/thread-self"), Ok(own));
    let theirs = m.link(thread, "/proc/thread-self/ns/uts");
    assert_ne!(theirs, m.link(thread, "/proc/self/ns/uts"));
    let own = m.link(root, "/proc/self/ns/uts").expect("it is there");
    assert_eq!(m.exec(thread, "/tmp/it"), None);
    assert_eq!(m.link(root, "/proc/self/exe").as_deref(), Ok("/tmp/it"));
    assert_ne!(m.link(root, "/proc/self/ns/uts"), Ok(own));
    assert_eq!(m.raw(root, nr::GETTID, &[]), i64::from(root.as_u32()));
    assert!(m.link(root, &format!("/proc/self/task/{task}")).is_err());
}

#[test]
fn a_path_leads_only_where_openat2_lets_it() {
    const NO_XDEV: i64 = 1;
    const NO_MAGICLINKS: i64 = 2;
    const NO_SYMLINKS: i64 = 4;
    const BENEATH: i64 = 8;
    const IN_ROOT: i64 = 0x10;
    let mut m = Machine::new();
    let root = m.root;
    m.dirs(&["/box", "/box/in", "/box/mnt"]);
    m.mount("none", "/box/mnt", "tmpfs", 0);
    for path in ["/outside", "/box/name", "/box/in/deep", "/box/mnt/file"] {
        assert!(m.put(root, path, path) > 0);
    }
    for (target, name) in [
        ("../outside", "/box/up"),
        ("/name", "/box/top"),
        ("in/deep", "/box/link"),
    ] {
        let mut frame = FrameBuilder::new(nr::SYMLINKAT, 1);
        frame
            .input(0, &cstr(target))
            .arg(1, CWD)
            .input(2, &cstr(name));
        assert_eq!(call(&mut m.kernel, root, &frame).0, 0);
    }
    let dir = m.open(root, "/box", open::O_RDONLY | open::O_DIRECTORY);
    let mut go = |dir: i64, path: &str, resolve: i64| -> Result<String, i64> {
        let mut frame = FrameBuilder::new(nr::OPENAT2, 1);
        frame
            .arg(0, dir)
            .input(1, &cstr(path))
            .arg(2, i64::from(open::O_RDONLY))
            .arg(3, 0)
            .arg(4, resolve);
        let fd = call(&mut m.kernel, root, &frame).0;
        if fd < 0 {
            return Err(fd);
        }
        Ok(m.text_of(root, fd))
    };
    let (xdev, loops) = (Err(errno(Errno::EXDEV)), Err(errno(Errno::ELOOP)));
    let is = |path: &str| Ok(path.to_owned());

    // Without a limit it is `openat`; beneath a directory no step leaves it, even to return.
    assert_eq!(go(dir, "up", 0), is("/outside"));
    assert_eq!(go(dir, "in/../link", BENEATH), is("/box/in/deep"));
    for path in ["up", "top", "../box/name", "/box/name"] {
        assert_eq!(go(dir, path, BENEATH), xdev, "{path}");
    }
    // With the directory as the root, paths and links start from it and stop at it.
    for path in ["top", "/name", "../../name", "in/../../name"] {
        assert_eq!(go(dir, path, IN_ROOT), is("/box/name"), "{path}");
    }
    assert_eq!(go(dir, "up", IN_ROOT), Err(errno(Errno::ENOENT)));
    // Other mounts and links, when they are refused.
    assert_eq!(go(dir, "mnt/file", BENEATH), is("/box/mnt/file"));
    assert_eq!(go(dir, "mnt/file", NO_XDEV), xdev);
    assert_eq!(go(dir, "link", NO_MAGICLINKS), is("/box/in/deep"));
    assert_eq!(go(dir, "link", NO_SYMLINKS), loops);
    let magic = "/proc/self/root/outside";
    assert_eq!(go(CWD, magic, 0), is("/outside"));
    assert_eq!(go(CWD, magic, NO_MAGICLINKS), loops);
    for refused in [BENEATH | IN_ROOT, 0x40] {
        assert_eq!(go(dir, "name", refused), Err(errno(Errno::EINVAL)));
    }
}

#[test]
fn who_polls_the_mount_table_is_told_once_of_a_change() {
    const READABLE: i16 = 1;
    const NEWS: i16 = READABLE | 2 | 8;
    fn poll(m: &mut Machine, fd: i64) -> i16 {
        let mut slot = [0; 8];
        slot[..4].copy_from_slice(&i32::try_from(fd).expect("a descriptor").to_le_bytes());
        slot[4..6].copy_from_slice(&3_i16.to_le_bytes());
        let mut frame = FrameBuilder::new(nr::PPOLL, 1);
        frame.inout(0, &slot).arg(1, 1).input(2, &[0; 16]);
        let root = m.root;
        let (_, out) = call(&mut m.kernel, root, &frame);
        i16::from_le_bytes([out[6], out[7]])
    }
    let mut m = Machine::new();
    let root = m.root;
    m.dirs(&["/a"]);
    let table = m.open(root, "/proc/self/mountinfo", open::O_RDONLY);
    assert_eq!(poll(&mut m, table), READABLE, "nothing since it was opened");
    m.mount("none", "/a", "tmpfs", 0);
    assert_eq!(poll(&mut m, table), NEWS);
    assert_eq!(poll(&mut m, table), READABLE, "it was told");
    let text = |m: &mut Machine| {
        let mut frame = FrameBuilder::new(nr::PREAD64, 1);
        frame.arg(0, table).output(1, 4096).arg(2, 4096).arg(3, 0);
        let (count, out) = call(&mut m.kernel, root, &frame);
        String::from_utf8(out[..usize::try_from(count).expect("read")].to_vec()).expect("text")
    };
    assert!(text(&mut m).contains(" /a "));
    // In another namespace something else is mounted.
    let other = process(&mut m.kernel, true);
    assert_eq!(m.raw(other, nr::UNSHARE, &[CLONE_NEWNS]), 0);
    assert_eq!(m.mount_as(other, "none", "/a", "tmpfs", 0), 0);
    assert_eq!(poll(&mut m, table), READABLE);
    m.umount("/a");
    assert_eq!(poll(&mut m, table), NEWS);
    assert!(!text(&mut m).contains(" /a "), "it is read anew");

    let name = m.open(root, "/proc/sys/kernel/hostname", open::O_RDONLY);
    assert_eq!(poll(&mut m, name), READABLE);
    let mut frame = FrameBuilder::new(nr::SETHOSTNAME, 1);
    frame.input(0, b"new").arg(1, 3);
    assert_eq!(call(&mut m.kernel, root, &frame).0, 0);
    assert_eq!(poll(&mut m, name), NEWS);
    assert_eq!(poll(&mut m, name), READABLE);
}

#[test]
fn a_namespace_whose_file_is_mounted_stays_without_anyone_in_it() {
    const CLONE_NEWNET: i64 = 0x4000_0000;
    let mut m = Machine::new();
    let root = m.root;
    m.dirs(&["/run", "/run/netns"]);
    for name in ["/run/netns/a", "/run/netns/b"] {
        assert!(m.open(root, name, open::O_RDONLY | open::O_CREAT) >= 0);
    }
    let maker = process(&mut m.kernel, true);
    assert_eq!(m.raw(maker, nr::UNSHARE, &[CLONE_NEWNET]), 0);
    let name = m.link(maker, "/proc/self/ns/net").expect("a link");
    assert_eq!(
        m.mount_as(maker, "/proc/self/ns/net", "/run/netns/a", "", MS_BIND),
        0
    );
    let table = m.read(root, "/proc/self/mountinfo");
    let line = table.lines().last().expect("a mount").to_owned();
    assert!(
        line.contains(&format!(" {name} /run/netns/a ")) && line.ends_with(" - nsfs nsfs rw"),
        "{line}"
    );
    let end = FrameBuilder::new(nr::EXIT_GROUP, 1);
    m.kernel
        .submit(maker, system_core::wait::Slot::Sync, end.build());

    // Bound once more from there, and entered by either.
    m.mount("/run/netns/a", "/run/netns/b", "", MS_BIND);
    m.umount("/run/netns/a");
    let file = m.open(root, "/run/netns/b", open::O_RDONLY);
    assert!(file >= 0);
    let visitor = process(&mut m.kernel, true);
    let own = m.open(visitor, "/run/netns/b", open::O_RDONLY);
    assert_ne!(m.link(visitor, "/proc/self/ns/net"), Ok(name.clone()));
    assert_eq!(m.raw(visitor, nr::SETNS, &[own, CLONE_NEWNET]), 0);
    assert_eq!(m.link(visitor, "/proc/self/ns/net"), Ok(name));
    // One that would hold the mount namespace it is mounted in is not mounted.
    assert_eq!(
        m.mount_as(root, "/proc/self/ns/mnt", "/run/netns/a", "", MS_BIND),
        errno(Errno::EINVAL)
    );
}

#[test]
fn a_namespace_has_so_many_mounts_and_no_more() {
    let mut m = Machine::new();
    let root = m.root;
    m.dirs(&["/tmp/a", "/tmp/b"]);
    m.mount("a", "/tmp/a", "tmpfs", 0);
    m.mount("none", "/tmp/a", "", MS_SHARED);
    m.dirs(&["/tmp/a/x"]);
    let table = m.read(root, "/proc/self/mounts");
    let most = table.lines().count() + 1024;
    m.put(root, "/proc/sys/fs/mount-max", &most.to_string());
    // Each makes as many as there are of the directory.
    m.mount("/tmp/a/x", "/tmp/a/x", "", MS_BIND);
    for _ in 0..9 {
        m.mount("/tmp/a/x", "/tmp/a/x", "", MS_BIND);
    }
    let bind = |m: &mut Machine, at| m.mount_as(root, "/tmp/a/x", at, "", MS_BIND);
    assert_eq!(bind(&mut m, "/tmp/a/x"), errno(Errno::ENOSPC));
    let table = m.read(root, "/proc/self/mounts");
    assert_eq!(table.lines().count(), most - 1, "what failed left nothing");
    assert_eq!(bind(&mut m, "/tmp/b"), 0);
    assert_eq!(
        m.mount_as(root, "t", "/tmp/b", "tmpfs", 0),
        errno(Errno::ENOSPC)
    );
    // What is there moves, and what goes makes room.
    m.umount("/tmp/b");
    assert_eq!(m.umount_as(root, "/tmp/a", MNT_DETACH), 0);
    m.mount("t", "/tmp/b", "tmpfs", 0);
    let table = m.read(root, "/proc/self/mounts");
    assert_eq!(table.lines().count(), most - 1024);
}

#[test]
fn no_program_code_is_mapped_from_where_there_is_none() {
    const RUNS: i64 = 1 << 8;
    let mut m = Machine::new();
    let root = m.root;
    m.dirs(&["/tmp/a", "/tmp/b"]);
    m.mount("a", "/tmp/a", "tmpfs", 8);
    m.mount("b", "/tmp/b", "tmpfs", 0);
    for (at, want) in [("/tmp/a/f", errno(Errno::EPERM)), ("/tmp/b/f", 4)] {
        m.put(root, at, "code");
        let fd = m.open(root, at, open::O_RDONLY);
        for (kind, want) in [(1, 4), (1 | RUNS, want)] {
            let mut frame = FrameBuilder::new(nr::NURITEO_MAPPED, 1);
            frame.arg(0, fd).arg(1, 0x10_0000).arg(2, 4096).arg(3, 0);
            frame.arg(4, kind).arg(5, 0);
            assert_eq!(call(&mut m.kernel, root, &frame).0, want, "{at} {kind}");
        }
    }
}
