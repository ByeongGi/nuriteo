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
