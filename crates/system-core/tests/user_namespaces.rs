//! User namespaces and what an unprivileged process makes with one: the ids in it, the
//! rights, mounts, a network and clocks of its own, and the children `clone3` describes.

#![cfg(feature = "kernel")]

mod common;

use common::{Session, call, cstr, errno, len, openat};
use system_core::abi::{Errno, FrameBuilder, at, nr, open};
use system_core::{Kernel, Pid, ProcessImage, TaskId};

const CLONE_PARENT: i64 = 0x8000;
const CLONE_NEWTIME: i64 = 0x80;
const CLONE_NEWNS: i64 = 0x2_0000;
const CLONE_NEWCGROUP: i64 = 0x0200_0000;
const CLONE_NEWUTS: i64 = 0x0400_0000;
const CLONE_NEWUSER: i64 = 0x1000_0000;
const CLONE_NEWPID: i64 = 0x2000_0000;
const CLONE_NEWNET: i64 = 0x4000_0000;
const CLONE_INTO_CGROUP: i64 = 1 << 33;
const MS_BIND: i64 = 4096;
const SIGCHLD: i64 = 17;
const AF_INET: i64 = 2;

fn raw(kernel: &mut Kernel, task: TaskId, number: u32, args: &[i64]) -> i64 {
    let mut frame = FrameBuilder::new(number, 1);
    for (index, value) in args.iter().enumerate() {
        frame.arg(index, *value);
    }
    call(kernel, task, &frame).0
}

fn root(session: &mut Session) -> TaskId {
    session
        .kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true)
        .expect("init exists")
}

/// Forks `of`, which is in the PID namespace from boot, with the flags and the signal.
fn fork(kernel: &mut Kernel, of: TaskId, flags: i64) -> TaskId {
    let pid = raw(kernel, of, nr::NURITEO_FORK, &[0, flags, SIGCHLD, -1]);
    assert!(pid > 0, "fork: {pid}");
    TaskId::main(Pid::from_raw(u32::try_from(pid).expect("a pid")))
}

fn write(kernel: &mut Kernel, task: TaskId, path: &str, text: &str) -> i64 {
    let (fd, _) = call(kernel, task, &openat(path, open::O_WRONLY, 0));
    if fd < 0 {
        return fd;
    }
    let mut frame = FrameBuilder::new(nr::WRITE, 1);
    frame
        .arg(0, fd)
        .input(1, text.as_bytes())
        .arg(2, len(text.len()));
    let (ret, _) = call(kernel, task, &frame);
    assert_eq!(raw(kernel, task, nr::CLOSE, &[fd]), 0);
    ret
}

fn read(kernel: &mut Kernel, task: TaskId, path: &str) -> String {
    let (fd, _) = call(kernel, task, &openat(path, open::O_RDONLY, 0));
    assert!(fd >= 0, "{path}: {fd}");
    let mut frame = FrameBuilder::new(nr::READ, 1);
    frame.arg(0, fd).output(1, 4096).arg(2, 4096);
    let (count, out) = call(kernel, task, &frame);
    assert_eq!(raw(kernel, task, nr::CLOSE, &[fd]), 0);
    String::from_utf8(out[..usize::try_from(count).expect("read")].to_vec()).expect("utf8")
}

fn create(kernel: &mut Kernel, task: TaskId, path: &str) -> i64 {
    let flags = open::O_WRONLY | open::O_CREAT;
    let (fd, _) = call(kernel, task, &openat(path, flags, 0o644));
    if fd >= 0 {
        raw(kernel, task, nr::CLOSE, &[fd]);
        return 0;
    }
    fd
}

fn on_path(kernel: &mut Kernel, task: TaskId, number: u32, path: &str, rest: &[i64]) -> i64 {
    let mut frame = FrameBuilder::new(number, 1);
    frame.arg(0, i64::from(at::AT_FDCWD)).input(1, &cstr(path));
    for (index, value) in rest.iter().enumerate() {
        frame.arg(index + 2, *value);
    }
    call(kernel, task, &frame).0
}

/// The owner and the group of `path`, as `task` is told them.
fn owner(kernel: &mut Kernel, task: TaskId, path: &str) -> (u32, u32) {
    let mut frame = FrameBuilder::new(nr::NEWFSTATAT, 1);
    frame
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(path))
        .output(2, 128)
        .arg(3, 0);
    let (ret, out) = call(kernel, task, &frame);
    assert_eq!(ret, 0, "{path}");
    let word = |at: usize| u32::from_le_bytes(out[at..at + 4].try_into().expect("four bytes"));
    (word(24), word(28))
}

fn mount(
    kernel: &mut Kernel,
    task: TaskId,
    (source, target): (&str, &str),
    fstype: &str,
    flags: i64,
) -> i64 {
    let mut frame = FrameBuilder::new(nr::MOUNT, 1);
    frame
        .input(0, &cstr(source))
        .input(1, &cstr(target))
        .input(2, &cstr(fstype))
        .arg(3, flags);
    call(kernel, task, &frame).0
}

fn umount(kernel: &mut Kernel, task: TaskId, path: &str, flags: i64) -> i64 {
    let mut frame = FrameBuilder::new(nr::UMOUNT2, 1);
    frame.input(0, &cstr(path)).arg(1, flags);
    call(kernel, task, &frame).0
}

fn pivot(kernel: &mut Kernel, task: TaskId, new: &str, old: &str) -> i64 {
    let mut frame = FrameBuilder::new(nr::PIVOT_ROOT, 1);
    frame.input(0, &cstr(new)).input(1, &cstr(old));
    call(kernel, task, &frame).0
}

fn ids(kernel: &mut Kernel, task: TaskId) -> (i64, i64) {
    (
        raw(kernel, task, nr::GETUID, &[]),
        raw(kernel, task, nr::GETGID, &[]),
    )
}

/// As `unshare -Ur`: a user namespace whose root is the caller.
fn rootless(kernel: &mut Kernel, task: TaskId, more: i64) {
    let (uid, gid) = ids(kernel, task);
    assert_eq!(raw(kernel, task, nr::UNSHARE, &[CLONE_NEWUSER | more]), 0);
    for (file, text) in [
        ("uid_map", format!("0 {uid} 1")),
        ("setgroups", "deny".to_owned()),
        ("gid_map", format!("0 {gid} 1")),
    ] {
        let path = format!("/proc/self/{file}");
        assert_eq!(write(kernel, task, &path, &text), len(text.len()), "{file}");
    }
}

#[test]
fn a_user_is_root_in_a_namespace_of_its_own_and_nowhere_else() {
    let mut session = Session::new();
    let me = session.task;
    let outside = fork(&mut session.kernel, me, 0);
    let kernel = &mut session.kernel;
    let own = ids(kernel, me);
    assert_eq!(create(kernel, me, "/tmp/before"), 0);

    // Before there is a map, no id has a number.
    assert_eq!(raw(kernel, me, nr::UNSHARE, &[CLONE_NEWUSER]), 0);
    assert_eq!(ids(kernel, me), (65534, 65534));
    assert_eq!(read(kernel, me, "/proc/self/uid_map"), "");
    assert_eq!(read(kernel, me, "/proc/self/setgroups"), "allow\n");

    // A user maps itself and no other, its group once `setgroups` is given up, and each once.
    let map = |id: i64| format!("0 {id} 1");
    let eperm = errno(Errno::EPERM);
    assert_eq!(write(kernel, me, "/proc/self/uid_map", "0 0 1"), eperm);
    assert_eq!(write(kernel, me, "/proc/self/gid_map", &map(own.1)), eperm);
    // What follows a zero byte is not read, and runc ends its maps with one.
    let ended = format!("{}\n\0", map(own.0));
    assert_eq!(
        write(kernel, me, "/proc/self/uid_map", &ended),
        len(ended.len())
    );
    assert_eq!(write(kernel, me, "/proc/self/uid_map", &map(own.0)), eperm);
    assert_eq!(write(kernel, me, "/proc/self/setgroups", "deny"), 4);
    assert!(write(kernel, me, "/proc/self/gid_map", &map(own.1)) > 0);
    assert_eq!(ids(kernel, me), (0, 0));
    assert_eq!(raw(kernel, me, nr::SETGROUPS, &[0, 0]), eperm);

    // Its files are root's here, and its own to the others; what is others' has no owner.
    assert_eq!(create(kernel, me, "/tmp/mine"), 0);
    assert_eq!(owner(kernel, me, "/tmp/mine"), (0, 0));
    assert_eq!(owner(kernel, me, "/tmp/before"), (0, 0));
    let real = (
        u32::try_from(own.0).expect("an id"),
        u32::try_from(own.1).expect("an id"),
    );
    assert_eq!(owner(kernel, outside, "/tmp/mine"), real);
    assert_eq!(owner(kernel, me, "/etc"), (65534, 65534));

    // An id that is not in the map cannot be had or given.
    let einval = errno(Errno::EINVAL);
    assert_eq!(raw(kernel, me, nr::SETUID, &[5]), einval);
    assert_eq!(
        on_path(kernel, me, nr::FCHOWNAT, "/tmp/mine", &[5, -1, 0]),
        einval
    );

    // The rights are over what the namespace owns: neither the files of root outside, nor the
    // host name, nor the mounts, until there is one of its own.
    assert_eq!(create(kernel, me, "/etc/new"), errno(Errno::EACCES));
    let mut name = FrameBuilder::new(nr::SETHOSTNAME, 1);
    name.input(0, b"inner").arg(1, 5);
    assert_eq!(call(kernel, me, &name).0, eperm);
    assert_eq!(mount(kernel, me, ("none", "/tmp"), "tmpfs", 0), eperm);
    assert_eq!(raw(kernel, me, nr::UNSHARE, &[CLONE_NEWUTS]), 0);
    assert_eq!(call(kernel, me, &name).0, 0);
    assert_eq!(read(kernel, me, "/proc/sys/kernel/hostname"), "inner\n");
    assert_ne!(
        read(kernel, outside, "/proc/sys/kernel/hostname"),
        "inner\n"
    );
}

#[test]
fn a_root_maps_a_range_for_a_child_and_another_process_goes_in() {
    let mut session = Session::new();
    let admin = root(&mut session);
    let me = session.task;
    let kernel = &mut session.kernel;
    let child = fork(kernel, me, CLONE_NEWUSER);
    let of = |file: &str| format!("/proc/{}/{file}", child.as_u32());
    let (uid, gid) = ids(kernel, me);
    let maps = [
        ("uid_map", format!("0 {uid} 1\n1 100000 1000\n")),
        ("gid_map", format!("0 {gid} 1\n1 100000 1000\n")),
    ];
    for (file, map) in &maps {
        assert!(write(kernel, admin, &of(file), map) > 0, "{file}");
    }
    assert_eq!(
        read(kernel, child, "/proc/self/uid_map"),
        format!(
            "{:>10} {uid:>10} {:>10}\n{:>10} {:>10} {:>10}\n",
            0, 1, 1, 100_000, 1000
        )
    );
    // With `setgroups` allowed and a range, the child takes another id of it.
    assert_eq!(create(kernel, child, "/tmp/shared"), 0);
    assert_eq!(
        on_path(kernel, child, nr::FCHOWNAT, "/tmp/shared", &[10, 20, 0]),
        0
    );
    assert_eq!(owner(kernel, me, "/tmp/shared"), (100_009, 100_019));
    assert_eq!(raw(kernel, child, nr::SETRESUID, &[7, 7, 7]), 0);
    assert_eq!(raw(kernel, child, nr::GETUID, &[]), 7);
    assert!(read(kernel, me, &of("status")).contains("Uid:\t100006\t100006\t100006\t100006\n"));

    // Root goes in by the file and is nobody there, with every right; its own it cannot
    // enter again, nor can a user go into another's.
    let (fd, _) = call(kernel, admin, &openat(&of("ns/user"), open::O_RDONLY, 0));
    assert!(fd >= 0, "{fd}");
    assert_eq!(raw(kernel, admin, nr::SETNS, &[fd, CLONE_NEWUSER]), 0);
    assert_eq!(raw(kernel, admin, nr::GETUID, &[]), 65534);
    assert_eq!(raw(kernel, admin, nr::SETUID, &[0]), 0);
    assert_eq!(
        raw(kernel, admin, nr::SETNS, &[fd, 0]),
        errno(Errno::EINVAL)
    );
    let (own, _) = call(
        kernel,
        child,
        &openat("/proc/self/ns/user", open::O_RDONLY, 0),
    );
    assert_eq!(
        raw(kernel, child, nr::SETNS, &[own, 0]),
        errno(Errno::EINVAL)
    );
}

#[test]
fn user_namespaces_nest_up_to_a_limit_and_answer_about_each_other() {
    const NS_GET_USERNS: i64 = 0xb701;
    const NS_GET_PARENT: i64 = 0xb702;
    const NS_GET_NSTYPE: i64 = 0xb703;
    const NS_GET_OWNER_UID: i64 = 0xb704;
    let mut session = Session::new();
    let admin = root(&mut session);
    let me = session.task;
    let kernel = &mut session.kernel;
    let uid = raw(kernel, me, nr::GETUID, &[]);
    let (boot, _) = call(kernel, me, &openat("/proc/self/ns/user", open::O_RDONLY, 0));
    rootless(kernel, me, CLONE_NEWUTS);
    let (user, _) = call(kernel, me, &openat("/proc/self/ns/user", open::O_RDONLY, 0));
    let (uts, _) = call(kernel, me, &openat("/proc/self/ns/uts", open::O_RDONLY, 0));
    assert_eq!(
        raw(kernel, me, nr::IOCTL, &[uts, NS_GET_NSTYPE]),
        CLONE_NEWUTS
    );
    let owner = raw(kernel, me, nr::IOCTL, &[uts, NS_GET_USERNS]);
    assert!(owner >= 0, "{owner}");
    let mut who = FrameBuilder::new(nr::IOCTL, 1);
    who.arg(0, owner).arg(1, NS_GET_OWNER_UID).output(2, 4);
    let (ret, out) = call(kernel, me, &who);
    // The user that made it, which is root in it.
    assert_eq!((ret, &out[..4]), (0, &[0; 4][..]), "user {uid} is 0 here");
    let eperm = errno(Errno::EPERM);
    assert_eq!(raw(kernel, me, nr::IOCTL, &[user, NS_GET_PARENT]), eperm);
    assert_eq!(raw(kernel, me, nr::IOCTL, &[boot, NS_GET_PARENT]), eperm);
    assert_eq!(
        raw(kernel, me, nr::IOCTL, &[uts, NS_GET_PARENT]),
        errno(Errno::EINVAL)
    );

    // Each is in the one before: thirty-three of them, and no more.
    for depth in 2..=33 {
        rootless(kernel, me, 0);
        assert_eq!(ids(kernel, me), (0, 0), "{depth}");
    }
    assert_eq!(
        raw(kernel, me, nr::UNSHARE, &[CLONE_NEWUSER]),
        errno(Errno::ENOSPC)
    );

    // As many as the setting says.
    let other = fork(kernel, admin, 0);
    assert_eq!(
        write(kernel, admin, "/proc/sys/user/max_user_namespaces", "0"),
        1
    );
    assert_eq!(
        raw(kernel, other, nr::UNSHARE, &[CLONE_NEWUSER]),
        errno(Errno::ENOSPC)
    );
}

#[test]
fn a_user_mounts_in_a_namespace_of_its_own_and_cannot_uncover_what_was_there() {
    let mut session = Session::new();
    let admin = root(&mut session);
    let me = session.task;
    let kernel = &mut session.kernel;
    for dir in ["/mnt", "/mnt/secret"] {
        assert_eq!(on_path(kernel, admin, nr::MKDIRAT, dir, &[0o755]), 0);
    }
    assert_eq!(mount(kernel, admin, ("none", "/mnt"), "tmpfs", 1), 0);
    rootless(kernel, me, CLONE_NEWNS);

    // What came with the namespace stays, and stays read-only.
    let einval = errno(Errno::EINVAL);
    const MS_REMOUNT: i64 = 32;
    assert_eq!(umount(kernel, me, "/mnt", 2), einval);
    assert_eq!(
        mount(kernel, me, ("none", "/mnt"), "tmpfs", MS_REMOUNT | MS_BIND),
        errno(Errno::EPERM)
    );
    // What is mounted here is the caller's, its files too, and goes again.
    assert_eq!(mount(kernel, me, ("none", "/mnt"), "tmpfs", 0), 0);
    assert_eq!(create(kernel, me, "/mnt/f"), 0);
    assert_eq!(owner(kernel, me, "/mnt"), (0, 0));
    assert_eq!(
        create(kernel, admin, "/mnt/g"),
        errno(Errno::EROFS),
        "outside there is the one from before"
    );
    // A file is mounted on a file, the devices too, as a sandbox has them.
    assert_eq!(write(kernel, me, "/mnt/f", "under"), 5);
    assert_eq!(mount(kernel, me, ("/etc/passwd", "/mnt/f"), "", MS_BIND), 0);
    assert!(read(kernel, me, "/mnt/f").starts_with("root:"));
    assert_eq!(
        on_path(kernel, me, nr::UNLINKAT, "/mnt/f", &[0]),
        errno(Errno::EBUSY)
    );
    assert!(read(kernel, me, "/proc/self/mountinfo").contains(" /etc/passwd /mnt/f rw,"));
    assert_eq!(umount(kernel, me, "/mnt/f", 0), 0);
    assert_eq!(read(kernel, me, "/mnt/f"), "under");
    assert_eq!(mount(kernel, me, ("/dev/null", "/mnt/f"), "", MS_BIND), 0);
    assert_eq!(read(kernel, me, "/mnt/f"), "");
    assert_eq!(write(kernel, me, "/mnt/f", "gone"), 4);
    assert_eq!(read(kernel, me, "/mnt/f"), "");
    assert_eq!(
        mount(kernel, me, ("/etc", "/mnt/f"), "", MS_BIND),
        errno(Errno::ENOTDIR)
    );
    assert_eq!(umount(kernel, me, "/mnt/f", 0), 0);
    assert_eq!(umount(kernel, me, "/mnt", 0), 0);
    assert_eq!(umount(kernel, me, "/mnt", 0), einval);
    // A filesystem in an image, or the devices, are for the root of the machine.
    for fstype in ["ext4", "devtmpfs"] {
        assert_eq!(
            mount(kernel, me, ("none", "/mnt"), fstype, 1),
            errno(Errno::EPERM),
            "{fstype}"
        );
    }
    // `/proc` is of the PID namespace, which is not the caller's.
    assert_eq!(
        mount(kernel, me, ("proc", "/proc"), "proc", 0),
        errno(Errno::EPERM)
    );
}

#[test]
fn a_sandbox_is_made_as_bubblewrap_makes_one() {
    const MNT_DETACH: i64 = 2;
    const MS_REC: i64 = 16384;
    let mut session = Session::new();
    let me = session.task;
    let kernel = &mut session.kernel;
    let (uid, _) = ids(kernel, me);
    let inside = fork(
        kernel,
        me,
        CLONE_NEWUSER | CLONE_NEWNS | CLONE_NEWPID | CLONE_NEWNET,
    );
    let map = format!("0 {uid} 1");
    assert!(write(kernel, inside, "/proc/self/uid_map", &map) > 0);
    assert_eq!(raw(kernel, inside, nr::GETPID, &[]), 1);
    let mut chdir = FrameBuilder::new(nr::CHDIR, 1);
    chdir.input(0, &cstr("/tmp"));
    assert_eq!(mount(kernel, inside, ("tmpfs", "/tmp"), "tmpfs", 6), 0);
    assert_eq!(call(kernel, inside, &chdir).0, 0);
    for dir in ["newroot", "oldroot"] {
        assert_eq!(on_path(kernel, inside, nr::MKDIRAT, dir, &[0o755]), 0);
    }
    let bind = MS_BIND | MS_REC;
    assert_eq!(mount(kernel, inside, ("newroot", "newroot"), "", bind), 0);
    assert_eq!(pivot(kernel, inside, "/tmp", "oldroot"), 0);
    let mut chdir = FrameBuilder::new(nr::CHDIR, 1);
    chdir.input(0, &cstr("/"));
    assert_eq!(call(kernel, inside, &chdir).0, 0);
    assert_eq!(mount(kernel, inside, ("/oldroot", "/newroot"), "", bind), 0);
    assert_eq!(umount(kernel, inside, "/oldroot", MNT_DETACH), 0);

    // The root is stacked on the new one and taken from there, with no directory to put it.
    let (old, _) = call(kernel, inside, &openat("/", open::O_RDONLY, 0));
    let mut chdir = FrameBuilder::new(nr::CHDIR, 1);
    chdir.input(0, &cstr("/newroot"));
    assert_eq!(call(kernel, inside, &chdir).0, 0);
    assert_eq!(pivot(kernel, inside, ".", "."), 0);
    assert_eq!(raw(kernel, inside, nr::FCHDIR, &[old]), 0);
    assert_eq!(umount(kernel, inside, ".", MNT_DETACH), 0);
    assert_eq!(call(kernel, inside, &chdir_to("/")).0, 0);
    assert_eq!(
        on_path(kernel, inside, nr::FACCESSAT, "/newroot", &[0]),
        errno(Errno::ENOENT)
    );
    assert_eq!(on_path(kernel, inside, nr::FACCESSAT, "/etc", &[0]), 0);
}

fn chdir_to(path: &str) -> FrameBuilder {
    let mut frame = FrameBuilder::new(nr::CHDIR, 1);
    frame.input(0, &cstr(path));
    frame
}

/// `nuriteo_fork` with the numbers the child is to have.
fn fork_as(kernel: &mut Kernel, of: TaskId, flags: i64, tids: &[u32]) -> i64 {
    let bytes: Vec<u8> = tids.iter().flat_map(|tid| tid.to_le_bytes()).collect();
    let mut frame = FrameBuilder::new(nr::NURITEO_FORK, 1);
    frame
        .arg(0, 0)
        .arg(1, flags)
        .arg(2, SIGCHLD)
        .arg(3, -1)
        .input(4, &bytes)
        .arg(5, len(bytes.len()));
    call(kernel, of, &frame).0
}

fn task(pid: i64) -> TaskId {
    TaskId::main(Pid::from_raw(u32::try_from(pid).expect("a pid")))
}

fn exit(kernel: &mut Kernel, task: TaskId) {
    let mut frame = FrameBuilder::new(nr::EXIT_GROUP, 1);
    frame.arg(0, 0);
    let _ = kernel.submit(task, system_core::wait::Slot::Sync, frame.build());
}

fn wait(kernel: &mut Kernel, task: TaskId, options: i64) -> i64 {
    const WNOHANG: i64 = 1;
    let mut frame = FrameBuilder::new(nr::WAIT4, 1);
    frame.arg(0, -1).output(1, 4).arg(2, WNOHANG | options);
    call(kernel, task, &frame).0
}

#[test]
fn a_child_has_the_numbers_that_were_asked_for() {
    let mut session = Session::new();
    let admin = root(&mut session);
    let me = session.task;
    let kernel = &mut session.kernel;
    assert_eq!(fork_as(kernel, me, 0, &[500]), errno(Errno::EPERM));
    assert_eq!(fork_as(kernel, admin, 0, &[500]), 500);
    assert_eq!(fork_as(kernel, admin, 0, &[500]), errno(Errno::EEXIST));
    assert_eq!(fork_as(kernel, admin, 0, &[0]), errno(Errno::EINVAL));
    assert_eq!(
        fork_as(kernel, admin, 0, &[501, 502]),
        errno(Errno::EINVAL),
        "there is no namespace above"
    );
    // In a namespace that is made the first is 1, and above it the number asked for.
    let einval = errno(Errno::EINVAL);
    assert_eq!(fork_as(kernel, admin, CLONE_NEWPID, &[2, 600]), einval);
    assert_eq!(fork_as(kernel, admin, CLONE_NEWPID, &[1, 600]), 600);
    let init = task(600);
    assert_eq!(raw(kernel, init, nr::GETPID, &[]), 1);
    assert_eq!(fork_as(kernel, init, 0, &[40, 700]), 40);
    assert_eq!(raw(kernel, task(700), nr::GETPID, &[]), 40);
    assert_eq!(fork_as(kernel, init, 0, &[40, 701]), errno(Errno::EEXIST));
}

#[test]
fn a_child_sends_the_signal_it_was_made_with_and_can_be_a_sibling() {
    const WCLONE: i64 = 0x8000_0000;
    const WALL: i64 = 0x4000_0000;
    const SIGUSR1: i64 = 10;
    let mut session = Session::new();
    let me = session.task;
    let kernel = &mut session.kernel;
    let echild = errno(Errno::ECHILD);
    let pending = |kernel: &mut Kernel| {
        let status = read(kernel, me, "/proc/self/status");
        let line = status.lines().find(|line| line.starts_with("ShdPnd"));
        u64::from_str_radix(line.expect("it is told")[8..].trim(), 16).expect("hex")
    };
    let mut block = FrameBuilder::new(nr::RT_SIGPROCMASK, 1);
    block.arg(0, 0).input(1, &u64::MAX.to_le_bytes()).arg(3, 8);
    assert_eq!(call(kernel, me, &block).0, 0);

    // One that sends SIGUSR1 is waited for with `__WCLONE` or `__WALL`.
    let pid = raw(kernel, me, nr::NURITEO_FORK, &[0, 0, SIGUSR1, -1]);
    exit(kernel, task(pid));
    assert_eq!(pending(kernel), 1 << (SIGUSR1 - 1));
    assert_eq!(wait(kernel, me, 0), echild);
    assert_eq!(wait(kernel, me, WCLONE), pid);
    // One that sends nothing is told of by none.
    let pid = raw(kernel, me, nr::NURITEO_FORK, &[0, 0, 0, -1]);
    exit(kernel, task(pid));
    assert_eq!(pending(kernel), 1 << (SIGUSR1 - 1));
    assert_eq!(wait(kernel, me, WALL), pid);

    // The child of a child with the parent of that one is waited for by it.
    let child = fork(kernel, me, 0);
    let pid = raw(kernel, child, nr::NURITEO_FORK, &[0, CLONE_PARENT, 0, -1]);
    assert_eq!(
        raw(kernel, task(pid), nr::GETPPID, &[]),
        i64::from(me.as_u32())
    );
    assert_eq!(wait(kernel, child, WALL), echild);
    exit(kernel, task(pid));
    assert_eq!(wait(kernel, me, 0), pid, "it sends what its maker would");
}

#[test]
fn a_child_starts_in_the_control_group_it_is_given() {
    let mut session = Session::new();
    let admin = root(&mut session);
    let kernel = &mut session.kernel;
    let group = "/sys/fs/cgroup/box";
    assert_eq!(on_path(kernel, admin, nr::MKDIRAT, group, &[0o755]), 0);
    let (fd, _) = call(kernel, admin, &openat(group, open::O_RDONLY, 0));
    assert!(fd >= 0, "{fd}");
    let into = |fd: i64, flags: i64| [0, flags | CLONE_INTO_CGROUP, SIGCHLD, fd];
    assert_eq!(
        raw(kernel, admin, nr::NURITEO_FORK, &into(99, 0)),
        errno(Errno::EBADF)
    );
    let pid = raw(kernel, admin, nr::NURITEO_FORK, &into(fd, CLONE_NEWCGROUP));
    assert!(pid > 0, "{pid}");
    // Its namespace starts at its group: outside, that has a name.
    assert_eq!(read(kernel, task(pid), "/proc/self/cgroup"), "0::/\n");
    let outside = format!("/proc/{pid}/cgroup");
    assert_eq!(read(kernel, admin, &outside), "0::/box\n");
    assert_eq!(read(kernel, admin, "/proc/self/cgroup"), "0::/\n");
    assert_eq!(
        read(
            kernel,
            task(pid),
            &format!("/proc/{}/cgroup", admin.as_u32())
        ),
        "0::/..\n"
    );
}

#[test]
fn a_time_namespace_moves_the_clocks_that_count_from_boot() {
    const BOOTTIME: i64 = 7;
    const MONOTONIC: i64 = 1;
    let mut session = Session::new();
    let admin = root(&mut session);
    let kernel = &mut session.kernel;
    let clock = |kernel: &mut Kernel, of: TaskId, id: i64| {
        let mut frame = FrameBuilder::new(nr::CLOCK_GETTIME, 1);
        frame.arg(0, id).output(1, 16);
        let (ret, out) = call(kernel, of, &frame);
        assert_eq!(ret, 0);
        i64::from_le_bytes(out[..8].try_into().expect("eight bytes"))
    };
    let (was, boot) = (
        clock(kernel, admin, MONOTONIC),
        clock(kernel, admin, BOOTTIME),
    );
    assert_eq!(raw(kernel, admin, nr::UNSHARE, &[CLONE_NEWTIME]), 0);
    let offsets = "/proc/self/timens_offsets";
    let text = "monotonic 1000 0\nboottime 5000 0\n";
    assert_eq!(write(kernel, admin, offsets, text), len(text.len()));
    // The one that made it stays where it is; its children are in the new one.
    assert_eq!(clock(kernel, admin, MONOTONIC), was);
    let child = fork(kernel, admin, 0);
    assert_eq!(clock(kernel, child, MONOTONIC), was + 1000);
    assert_eq!(clock(kernel, child, BOOTTIME), boot + 5000);
    let uptime = read(kernel, child, "/proc/uptime");
    let seconds: f64 = uptime
        .split(' ')
        .next()
        .and_then(|text| text.parse().ok())
        .expect("a number");
    assert!(seconds >= 5000.0, "{uptime}");
    assert_eq!(
        write(kernel, admin, offsets, "monotonic 1 0\n"),
        errno(Errno::EACCES),
        "once there is a process in it"
    );
}

fn inet(ip: [u8; 4], port: u16) -> Vec<u8> {
    let mut bytes = vec![0; 16];
    bytes[0] = u8::try_from(AF_INET).expect("small");
    bytes[2..4].copy_from_slice(&port.to_be_bytes());
    bytes[4..8].copy_from_slice(&ip);
    bytes
}

/// `bind` or `connect` of a new stream socket.
fn socket(kernel: &mut Kernel, task: TaskId, number: u32, address: &[u8]) -> (i64, i64) {
    const STREAM_NONBLOCK: i64 = 1 | 0o4000;
    let fd = raw(
        kernel,
        task,
        nr::SOCKET,
        &[i64::from(address[0]), STREAM_NONBLOCK, 0],
    );
    assert!(fd >= 0, "{fd}");
    let mut frame = FrameBuilder::new(number, 1);
    frame
        .arg(0, fd)
        .input(1, address)
        .arg(2, len(address.len()));
    (fd, call(kernel, task, &frame).0)
}

/// `SO_ERROR`: how a `connect` that did not wait ended.
fn error_of(kernel: &mut Kernel, task: TaskId, fd: i64) -> i32 {
    let mut frame = FrameBuilder::new(nr::GETSOCKOPT, 1);
    frame
        .arg(0, fd)
        .arg(1, 1)
        .arg(2, 4)
        .output(3, 4)
        .inout(4, &4_u32.to_le_bytes());
    let (ret, out) = call(kernel, task, &frame);
    assert!(ret >= 0, "{ret}");
    i32::from_le_bytes(out[..4].try_into().expect("four bytes"))
}

/// Sets what the `SIOCSIF` request `request` sets of `name`.
fn set_interface(kernel: &mut Kernel, task: TaskId, request: i64, name: &str, value: u32) -> i64 {
    let fd = raw(kernel, task, nr::SOCKET, &[AF_INET, 2, 0]);
    let mut frame = FrameBuilder::new(nr::NURITEO_NETDEVICE, 1);
    frame
        .arg(0, fd)
        .arg(1, request)
        .input(2, &cstr(name))
        .arg(3, i64::from(value))
        .output(4, 40)
        .arg(5, 40);
    let (ret, _) = call(kernel, task, &frame);
    raw(kernel, task, nr::CLOSE, &[fd]);
    ret
}

#[test]
fn a_network_namespace_has_a_loopback_ports_and_names_of_its_own() {
    const SIOCSIFFLAGS: i64 = 0x8914;
    const IFF_UP: u32 = 1;
    let mut session = Session::new();
    let me = session.task;
    let kernel = &mut session.kernel;
    let outside = fork(kernel, me, 0);
    rootless(kernel, me, CLONE_NEWNET);
    let here = inet([127, 0, 0, 1], 7000);

    // The loopback is down, and is the only one.
    assert_eq!(
        socket(kernel, me, nr::CONNECT, &here).1,
        errno(Errno::ENETUNREACH)
    );
    assert!(!read(kernel, me, "/proc/net/dev").contains("eth0"));
    assert_eq!(
        set_interface(kernel, outside, SIOCSIFFLAGS, "lo", 0),
        errno(Errno::EPERM)
    );
    assert_eq!(set_interface(kernel, me, SIOCSIFFLAGS, "lo", IFF_UP), 0);

    // A port in one is free in the other, and who listens in one is not found from the other.
    let (server, bound) = socket(kernel, me, nr::BIND, &here);
    assert_eq!(bound, 0);
    assert_eq!(raw(kernel, me, nr::LISTEN, &[server, 4]), 0);
    let (refused, _) = socket(kernel, outside, nr::CONNECT, &here);
    assert_eq!(error_of(kernel, outside, refused), 111, "ECONNREFUSED");
    assert_eq!(socket(kernel, outside, nr::BIND, &here).1, 0);
    assert_eq!(
        socket(kernel, me, nr::BIND, &here).1,
        errno(Errno::EADDRINUSE)
    );
    let (connected, _) = socket(kernel, me, nr::CONNECT, &here);
    assert_eq!(error_of(kernel, me, connected), 0);

    // Nor is an abstract name.
    let name = [&[1, 0, 0][..], b"bus"].concat();
    let (bus, bound) = socket(kernel, me, nr::BIND, &name);
    assert_eq!(bound, 0);
    assert_eq!(raw(kernel, me, nr::LISTEN, &[bus, 4]), 0);
    assert_eq!(
        socket(kernel, outside, nr::CONNECT, &name).1,
        errno(Errno::ECONNREFUSED)
    );
    assert_eq!(socket(kernel, me, nr::CONNECT, &name).1, 0);

    // A socket stays in the namespace it was made in, wherever its process goes.
    assert_eq!(raw(kernel, me, nr::UNSHARE, &[CLONE_NEWNET]), 0);
    let late = raw(kernel, me, nr::SOCKET, &[AF_INET, 1, 0]);
    let mut connect = FrameBuilder::new(nr::CONNECT, 1);
    connect.arg(0, late).input(1, &here).arg(2, 16);
    assert_eq!(call(kernel, me, &connect).0, errno(Errno::ENETUNREACH));
    let mut ask = FrameBuilder::new(nr::GETSOCKNAME, 1);
    ask.arg(0, server)
        .output(1, 16)
        .inout(2, &16_u32.to_le_bytes());
    assert_eq!(call(kernel, me, &ask).0, 0);
}

#[test]
fn message_queues_are_files_where_they_are_mounted() {
    const CLONE_NEWIPC: i64 = 0x0800_0000;
    let mut session = Session::new();
    let admin = root(&mut session);
    let kernel = &mut session.kernel;
    let open_queue = |kernel: &mut Kernel, task: TaskId, name: &str| {
        let mut frame = FrameBuilder::new(nr::MQ_OPEN, 1);
        frame
            .input(0, &cstr(name))
            .arg(1, i64::from(open::O_RDWR | open::O_CREAT))
            .arg(2, 0o640);
        call(kernel, task, &frame).0
    };
    let queue = open_queue(kernel, admin, "jobs");
    assert!(queue >= 0, "{queue}");
    let mut send = FrameBuilder::new(nr::MQ_TIMEDSEND, 1);
    send.arg(0, queue).input(1, b"hello").arg(2, 5).arg(3, 1);
    assert_eq!(call(kernel, admin, &send).0, 0);
    assert_eq!(
        on_path(kernel, admin, nr::MKDIRAT, "/dev/mqueue", &[0o755]),
        0
    );
    let at = ("mqueue", "/dev/mqueue");
    assert_eq!(mount(kernel, admin, at, "mqueue", 0), 0);
    let told = read(kernel, admin, "/dev/mqueue/jobs");
    assert!(told.starts_with("QSIZE:5 "), "{told}");
    let mut same = FrameBuilder::new(nr::READ, 1);
    same.arg(0, queue).output(1, 64).arg(2, 64);
    let (length, out) = call(kernel, admin, &same);
    let length = usize::try_from(length).expect("the queue itself is read");
    assert_eq!(&out[..length], told.as_bytes());
    // A mount is of the IPC namespace it was made in, and outlives it, empty of new ones.
    let inside = fork(kernel, admin, CLONE_NEWIPC);
    assert_eq!(
        on_path(kernel, inside, nr::FACCESSAT, "/dev/mqueue/jobs", &[0]),
        0
    );
    assert!(open_queue(kernel, inside, "own") >= 0);
    assert_eq!(
        on_path(kernel, admin, nr::MKDIRAT, "/dev/queues", &[0o755]),
        0
    );
    let other = ("mqueue", "/dev/queues");
    assert_eq!(mount(kernel, inside, other, "mqueue", 0), 0);
    assert_eq!(
        on_path(kernel, admin, nr::FACCESSAT, "/dev/queues/jobs", &[0]),
        errno(Errno::ENOENT)
    );
    assert!(create(kernel, admin, "/dev/queues/more") >= 0);
    assert_eq!(
        on_path(kernel, inside, nr::UNLINKAT, "/dev/queues/own", &[0]),
        0
    );
    exit(kernel, inside);
    wait(kernel, admin, 0);
    assert!(read(kernel, admin, "/dev/queues/more").starts_with("QSIZE:0 "));
    assert_eq!(
        create(kernel, admin, "/dev/queues/late"),
        errno(Errno::EACCES)
    );
    assert_eq!(umount(kernel, admin, "/dev/queues", 0), 0);
    assert_eq!(
        on_path(kernel, admin, nr::UNLINKAT, "/dev/mqueue/jobs", &[0]),
        0
    );
    assert_eq!(
        on_path(kernel, admin, nr::FACCESSAT, "/dev/mqueue/jobs", &[0]),
        errno(Errno::ENOENT)
    );
    assert_eq!(umount(kernel, admin, "/dev/mqueue", 0), 0);
}

#[test]
fn the_groups_that_may_ping_are_those_of_the_network_namespace() {
    const FILE: &str = "/proc/sys/net/ipv4/ping_group_range";
    const SOCK_DGRAM: i64 = 2;
    const IPPROTO_ICMP: i64 = 1;
    let mut session = Session::new();
    let me = session.task;
    let root = root(&mut session);
    let kernel = &mut session.kernel;
    let gid = ids(kernel, me).1;
    let ping = |kernel: &mut Kernel, task| {
        raw(
            kernel,
            task,
            nr::SOCKET,
            &[AF_INET, SOCK_DGRAM, IPPROTO_ICMP],
        )
    };
    assert_eq!(read(kernel, me, FILE), "1\t0\n");
    assert_eq!(ping(kernel, me), errno(Errno::EACCES));
    assert_eq!(write(kernel, me, FILE, "0 0"), errno(Errno::EACCES));
    assert!(write(kernel, root, FILE, &format!("{gid} {gid}")) > 0);
    assert!(ping(kernel, me) >= 0);
    assert_eq!(ping(kernel, root), errno(Errno::EACCES));
    // Another network has its own, which the root of its user namespace sets by its own ids.
    rootless(kernel, me, CLONE_NEWNET);
    assert_eq!(read(kernel, me, FILE), "65534\t65534\n");
    assert!(write(kernel, me, FILE, "0 0") > 0);
    assert_eq!(read(kernel, me, FILE), "0\t0\n");
    assert!(ping(kernel, me) >= 0);
    assert_eq!(read(kernel, root, FILE), format!("{gid}\t{gid}\n"));
}
