//! Namespaces: `/proc/<pid>/ns`, `unshare` and `setns`.

#![cfg(feature = "kernel")]

mod common;

use common::{Session, call, cstr, errno, len, openat};
use system_core::abi::{Errno, FrameBuilder, at, nr, open};
use system_core::{Kernel, Pid, ProcessImage, TaskId};

const CLONE_FILES: i64 = 0x400;
const CLONE_NEWUTS: i64 = 0x0400_0000;
const CLONE_NEWNET: i64 = 0x4000_0000;
const CLONE_NEWUSER: i64 = 0x1000_0000;
const CLONE_NEWPID: i64 = 0x2000_0000;

fn raw(kernel: &mut Kernel, task: TaskId, number: u32, args: &[i64]) -> i64 {
    let mut frame = FrameBuilder::new(number, 1);
    for (index, value) in args.iter().enumerate() {
        frame.arg(index, *value);
    }
    call(kernel, task, &frame).0
}

/// The host name `uname` reports to `task`.
fn host(kernel: &mut Kernel, task: TaskId) -> String {
    let mut frame = FrameBuilder::new(nr::UNAME, 1);
    frame.output(0, 65 * 6);
    let (ret, out) = call(kernel, task, &frame);
    assert_eq!(ret, 0);
    let name = out[65..130].split(|byte| *byte == 0).next().expect("ended");
    String::from_utf8(name.to_vec()).expect("utf8")
}

fn set_host(kernel: &mut Kernel, task: TaskId, name: &str) -> i64 {
    let mut frame = FrameBuilder::new(nr::SETHOSTNAME, 1);
    frame.input(0, name.as_bytes()).arg(1, len(name.len()));
    call(kernel, task, &frame).0
}

fn link(kernel: &mut Kernel, task: TaskId, path: &str) -> String {
    let mut frame = FrameBuilder::new(nr::READLINKAT, 1);
    frame
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(path))
        .output(2, 256)
        .arg(3, 256);
    let (count, out) = call(kernel, task, &frame);
    assert!(count > 0, "{path}: {count}");
    String::from_utf8(out[..usize::try_from(count).expect("positive")].to_vec()).expect("utf8")
}

fn root(session: &mut Session) -> TaskId {
    session
        .kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true)
        .expect("init exists")
}

fn pid(kernel: &Kernel, task: TaskId) -> u32 {
    kernel.pid_of(task).expect("it runs").as_u32()
}

#[test]
fn a_process_shows_the_namespaces_it_is_in() {
    let mut session = Session::new();
    let names: Vec<String> = session
        .list("/proc/self/ns")
        .into_iter()
        .map(|(name, _)| name)
        .filter(|name| !name.starts_with('.'))
        .collect();
    assert_eq!(
        names,
        [
            "cgroup",
            "ipc",
            "mnt",
            "net",
            "pid",
            "pid_for_children",
            "time",
            "time_for_children",
            "user",
            "uts"
        ]
    );
    let me = session.task;
    let kernel = &mut session.kernel;
    // The numbers of the namespaces Linux has from boot.
    for (entry, target) in [
        ("uts", "uts:[4026531838]"),
        ("ipc", "ipc:[4026531839]"),
        ("user", "user:[4026531837]"),
        ("pid", "pid:[4026531836]"),
        ("pid_for_children", "pid:[4026531836]"),
        ("cgroup", "cgroup:[4026531835]"),
        ("time_for_children", "time:[4026531834]"),
    ] {
        assert_eq!(link(kernel, me, &format!("/proc/self/ns/{entry}")), target);
    }
    assert_eq!(
        link(kernel, me, "/proc/1/ns/mnt"),
        link(kernel, me, "/proc/self/ns/mnt")
    );
    assert_eq!(
        session.readlink("/proc/self/ns/none"),
        Err(errno(Errno::ENOENT))
    );

    // The file a link leads to is the namespace: one inode whoever opens it.
    let fd = session.open("/proc/self/ns/uts", open::O_RDONLY);
    assert!(fd >= 0, "{fd}");
    let mut stat = FrameBuilder::new(nr::FSTAT, 1);
    stat.arg(0, fd).output(1, 128);
    let (ret, out) = session.run(&stat);
    assert_eq!(ret, 0);
    assert_eq!(
        u64::from_le_bytes(out[8..16].try_into().unwrap()),
        4_026_531_838
    );
    assert_eq!(
        u32::from_le_bytes(out[16..20].try_into().unwrap()),
        0o100_444
    );
    assert_eq!(
        session.readlink(&format!("/proc/self/fd/{fd}")).unwrap(),
        b"uts:[4026531838]"
    );
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, fd).output(1, 16).arg(2, 16);
    assert_eq!(session.ret(&read), errno(Errno::EINVAL));
}

#[test]
fn a_new_uts_namespace_has_names_of_its_own() {
    let mut session = Session::new();
    let me = session.task;
    let kernel = &mut session.kernel;
    let outside = host(kernel, me);

    // What a user may not, and what the kernel has not.
    assert_eq!(
        raw(kernel, me, nr::UNSHARE, &[CLONE_NEWUTS]),
        errno(Errno::EPERM)
    );
    assert_eq!(
        raw(kernel, me, nr::UNSHARE, &[CLONE_NEWUSER]),
        errno(Errno::EINVAL)
    );
    assert_eq!(raw(kernel, me, nr::UNSHARE, &[1]), errno(Errno::EINVAL));
    assert_eq!(raw(kernel, me, nr::UNSHARE, &[0]), 0);
    assert_eq!(raw(kernel, me, nr::UNSHARE, &[CLONE_FILES]), 0);

    let first = root(&mut session);
    let kernel = &mut session.kernel;
    assert_eq!(
        raw(kernel, first, nr::UNSHARE, &[CLONE_NEWUTS | CLONE_NEWPID]),
        errno(Errno::EINVAL)
    );
    assert_eq!(raw(kernel, first, nr::UNSHARE, &[CLONE_NEWUTS]), 0);
    assert_eq!(host(kernel, first), outside, "it starts with the names");
    assert_eq!(set_host(kernel, first, "inner"), 0);
    assert_eq!(host(kernel, first), "inner");
    assert_eq!(host(kernel, me), outside);
    let inside = format!("/proc/{}/ns/uts", pid(kernel, first));
    let made = link(kernel, me, &inside);
    assert_ne!(made, "uts:[4026531838]");
    assert_eq!(link(kernel, me, "/proc/self/ns/uts"), "uts:[4026531838]");
    // The name in /proc is the one of whoever reads it.
    assert_eq!(
        session.read_file("/proc/sys/kernel/hostname").unwrap(),
        format!("{outside}\n").into_bytes()
    );

    // Another process goes in by the file of the namespace.
    let second = root(&mut session);
    let kernel = &mut session.kernel;
    let (fd, _) = call(kernel, second, &openat(&inside, open::O_RDONLY, 0));
    assert!(fd >= 0, "{fd}");
    assert_eq!(
        raw(kernel, second, nr::SETNS, &[fd, CLONE_NEWNET]),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        raw(kernel, second, nr::SETNS, &[99, 0]),
        errno(Errno::EBADF)
    );
    assert_eq!(host(kernel, second), outside);
    assert_eq!(raw(kernel, second, nr::SETNS, &[fd, CLONE_NEWUTS]), 0);
    assert_eq!(host(kernel, second), "inner");
    assert_eq!(
        link(kernel, second, "/proc/self/ns/uts"),
        made,
        "the two are in one"
    );
    assert_eq!(set_host(kernel, second, "both"), 0);
    assert_eq!(host(kernel, first), "both");

    // A user is let into none, and a file that is no namespace leads to none.
    let mine = session.open(&inside, open::O_RDONLY);
    let kernel = &mut session.kernel;
    let (plain, _) = call(kernel, second, &openat("/etc/passwd", open::O_RDONLY, 0));
    assert_eq!(raw(kernel, me, nr::SETNS, &[mine, 0]), errno(Errno::EPERM));
    assert_eq!(
        raw(kernel, second, nr::SETNS, &[plain, 0]),
        errno(Errno::EINVAL)
    );

    // A namespace there is from boot is joined, which changes nothing; not the user one.
    let (net, _) = call(
        kernel,
        second,
        &openat("/proc/self/ns/net", open::O_RDONLY, 0),
    );
    assert_eq!(raw(kernel, second, nr::SETNS, &[net, 0]), 0);
    let (user, _) = call(
        kernel,
        second,
        &openat("/proc/self/ns/user", open::O_RDONLY, 0),
    );
    assert_eq!(
        raw(kernel, second, nr::SETNS, &[user, 0]),
        errno(Errno::EINVAL)
    );
}

#[test]
fn a_thread_is_in_a_namespace_of_its_own_and_a_pidfd_leads_into_one() {
    let mut session = Session::new();
    let first = root(&mut session);
    let kernel = &mut session.kernel;
    let outside = host(kernel, first);
    assert_eq!(raw(kernel, first, nr::UNSHARE, &[CLONE_NEWUTS]), 0);
    assert_eq!(set_host(kernel, first, "inner"), 0);

    // A thread starts where the one that made it is, and leaves alone.
    let thread = kernel.create_thread(first).expect("it runs");
    assert_eq!(host(kernel, thread), "inner");
    assert_eq!(
        raw(kernel, thread, nr::UNSHARE, &[CLONE_FILES]),
        errno(Errno::EINVAL),
        "the descriptors are the process's"
    );
    assert_eq!(raw(kernel, thread, nr::UNSHARE, &[CLONE_NEWUTS]), 0);
    assert_eq!(set_host(kernel, thread, "apart"), 0);
    assert_eq!(host(kernel, thread), "apart");
    assert_eq!(host(kernel, first), "inner");

    // By a pidfd: into the namespaces of the process that the flags name.
    let second = root(&mut session);
    let kernel = &mut session.kernel;
    let target = i64::from(pid(kernel, first));
    let pidfd = raw(kernel, second, nr::PIDFD_OPEN, &[target, 0]);
    assert!(pidfd >= 0, "{pidfd}");
    assert_eq!(
        raw(kernel, second, nr::SETNS, &[pidfd, 0]),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        raw(kernel, second, nr::SETNS, &[pidfd, CLONE_NEWUSER]),
        errno(Errno::EINVAL)
    );
    assert_eq!(raw(kernel, second, nr::SETNS, &[pidfd, CLONE_NEWNET]), 0);
    assert_eq!(host(kernel, second), outside);
    assert_eq!(
        raw(
            kernel,
            second,
            nr::SETNS,
            &[pidfd, CLONE_NEWUTS | CLONE_NEWNET]
        ),
        0
    );
    assert_eq!(host(kernel, second), "inner");
}

#[test]
fn a_new_ipc_namespace_is_empty_and_its_objects_end_with_it() {
    const CLONE_NEWIPC: i64 = 0x0800_0000;
    const IPC_CREAT: i64 = 0o1000;
    const IPC_STAT: i64 = 2;
    let mut session = Session::new();
    let me = session.task;
    let first = root(&mut session);
    let second = root(&mut session);
    let kernel = &mut session.kernel;
    assert_eq!(
        raw(kernel, me, nr::UNSHARE, &[CLONE_NEWIPC]),
        errno(Errno::EPERM)
    );

    // A queue and a set made outside, by a key.
    let outside = raw(kernel, second, nr::MSGGET, &[77, IPC_CREAT | 0o666]);
    assert!(outside >= 0, "{outside}");
    assert_eq!(raw(kernel, first, nr::MSGGET, &[77, 0]), outside);

    // In a new namespace the key names nothing, and neither does the id.
    assert_eq!(raw(kernel, first, nr::UNSHARE, &[CLONE_NEWIPC]), 0);
    assert_eq!(
        raw(kernel, first, nr::MSGGET, &[77, 0]),
        errno(Errno::ENOENT)
    );
    let mut stat = FrameBuilder::new(nr::MSGCTL, 1);
    stat.arg(0, outside)
        .arg(1, IPC_STAT)
        .input(2, &[])
        .arg(3, 0)
        .output(4, 120);
    assert_eq!(call(kernel, first, &stat).0, errno(Errno::EINVAL));
    let inside = raw(kernel, first, nr::MSGGET, &[77, IPC_CREAT | 0o666]);
    assert!(inside >= 0 && inside != outside, "{inside}");
    let set = raw(kernel, first, nr::SEMGET, &[5, 1, IPC_CREAT | 0o666]);
    assert!(set >= 0, "{set}");
    assert_eq!(
        raw(kernel, second, nr::SEMGET, &[5, 1, 0]),
        errno(Errno::ENOENT)
    );
    let first_pid = pid(kernel, first);
    let link_of = format!("/proc/{first_pid}/ns/ipc");
    let made = link(kernel, me, &link_of);
    assert_ne!(made, "ipc:[4026531839]");
    assert_eq!(link(kernel, me, "/proc/self/ns/ipc"), "ipc:[4026531839]");

    // Another goes in by the file, and sees what is there.
    let (fd, _) = call(kernel, second, &openat(&link_of, open::O_RDONLY, 0));
    assert!(fd >= 0, "{fd}");
    assert_eq!(
        raw(kernel, second, nr::SETNS, &[fd, CLONE_NEWUTS]),
        errno(Errno::EINVAL)
    );
    assert_eq!(raw(kernel, second, nr::SETNS, &[fd, CLONE_NEWIPC]), 0);
    assert_eq!(raw(kernel, second, nr::MSGGET, &[77, 0]), inside);
    assert_eq!(raw(kernel, second, nr::SEMGET, &[5, 1, 0]), set);

    // The two leave: the first for a newer one, the second back to the one from boot. The
    // file still holds the namespace, and what is in it.
    assert_eq!(raw(kernel, first, nr::UNSHARE, &[CLONE_NEWIPC]), 0);
    let (boot, _) = call(kernel, second, &openat("/proc/1/ns/ipc", open::O_RDONLY, 0));
    assert_eq!(raw(kernel, second, nr::SETNS, &[boot, 0]), 0);
    assert_eq!(raw(kernel, second, nr::MSGGET, &[77, 0]), outside);
    assert_eq!(raw(kernel, second, nr::SETNS, &[fd, 0]), 0);
    assert_eq!(raw(kernel, second, nr::MSGGET, &[77, 0]), inside);
    assert_eq!(raw(kernel, second, nr::SETNS, &[boot, 0]), 0);

    // The file closed, nothing holds it: its objects are gone, and going in is not possible.
    assert_eq!(raw(kernel, second, nr::CLOSE, &[fd]), 0);
    assert_eq!(raw(kernel, second, nr::UNSHARE, &[CLONE_NEWIPC]), 0);
    assert_eq!(
        raw(kernel, second, nr::MSGGET, &[77, 0]),
        errno(Errno::ENOENT),
        "a new one is empty"
    );
    let id = raw(kernel, second, nr::MSGGET, &[77, IPC_CREAT | 0o666]);
    assert!(id > inside, "ids are not used twice: {id}");
}
