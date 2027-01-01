//! Namespaces: `/proc/<pid>/ns`, `unshare` and `setns`.

#![cfg(feature = "kernel")]

mod common;

use common::{Session, call, cstr, errno, len, openat};
use system_core::abi::{Errno, FrameBuilder, at, nr, open};
use system_core::wait::Slot;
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

    // What a user may not, and what is no namespace.
    assert_eq!(
        raw(kernel, me, nr::UNSHARE, &[CLONE_NEWUTS]),
        errno(Errno::EPERM)
    );
    assert_eq!(raw(kernel, me, nr::UNSHARE, &[1]), errno(Errno::EINVAL));
    assert_eq!(raw(kernel, me, nr::UNSHARE, &[0]), 0);
    assert_eq!(raw(kernel, me, nr::UNSHARE, &[CLONE_FILES]), 0);

    let first = root(&mut session);
    let kernel = &mut session.kernel;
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

/// The numeric names `getdents64` lists in `/proc` for `task`: the processes it sees.
fn processes(kernel: &mut Kernel, task: TaskId) -> Vec<u32> {
    let flags = open::O_RDONLY | open::O_DIRECTORY;
    let (fd, _) = call(kernel, task, &openat("/proc", flags, 0));
    assert!(fd >= 0);
    let mut seen = Vec::new();
    loop {
        let mut getdents = FrameBuilder::new(nr::GETDENTS64, 1);
        getdents.arg(0, fd).output(1, 8192).arg(2, 8192);
        let (n, out) = call(kernel, task, &getdents);
        if n <= 0 {
            break;
        }
        let mut rest = &out[..usize::try_from(n).expect("positive")];
        while !rest.is_empty() {
            let reclen = usize::from(u16::from_le_bytes([rest[16], rest[17]]));
            let name = &rest[19..reclen];
            let end = name
                .iter()
                .position(|byte| *byte == 0)
                .unwrap_or(name.len());
            if let Ok(number) = String::from_utf8_lossy(&name[..end]).parse() {
                seen.push(number);
            }
            rest = &rest[reclen..];
        }
    }
    assert_eq!(raw(kernel, task, nr::CLOSE, &[fd]), 0);
    seen.sort_unstable();
    seen
}

fn contents(kernel: &mut Kernel, task: TaskId, path: &str) -> String {
    let (fd, _) = call(kernel, task, &openat(path, open::O_RDONLY, 0));
    assert!(fd >= 0, "{path}: {fd}");
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, fd).output(1, 4096).arg(2, 4096);
    let (count, out) = call(kernel, task, &read);
    assert_eq!(raw(kernel, task, nr::CLOSE, &[fd]), 0);
    String::from_utf8(out[..usize::try_from(count).expect("read")].to_vec()).expect("utf8")
}

/// Forks `of`; returns the child and the pid the parent was given. `outside` is a process
/// of the namespace from boot, which sees every process: the child is the newest it sees.
fn fork(kernel: &mut Kernel, of: TaskId, outside: TaskId) -> (TaskId, i64) {
    let returned = raw(kernel, of, nr::NURITEO_FORK, &[0, 0, 17]);
    assert!(returned > 0, "fork: {returned}");
    let made = *processes(kernel, outside)
        .last()
        .expect("a process was made");
    (TaskId::main(Pid::from_raw(made)), returned)
}

fn exit(kernel: &mut Kernel, task: TaskId, code: i64) {
    let mut frame = FrameBuilder::new(nr::EXIT_GROUP, 1);
    frame.arg(0, code);
    let _ = kernel.submit(task, system_core::wait::Slot::Sync, frame.build());
}

fn wait(kernel: &mut Kernel, task: TaskId) -> (i64, i32) {
    const WNOHANG: i64 = 1;
    let mut frame = FrameBuilder::new(nr::WAIT4, 1);
    frame.arg(0, -1).output(1, 4).arg(2, WNOHANG).arg(3, 0);
    let (pid, status) = call(kernel, task, &frame);
    (
        pid,
        i32::from_le_bytes(status[..4].try_into().expect("a status")),
    )
}

#[test]
fn a_new_pid_namespace_numbers_its_processes_from_one_and_ends_with_its_init() {
    const SIGTERM: i64 = 15;
    const SIGKILL: i64 = 9;
    const SIGSTOP: i64 = 19;
    let mut session = Session::new();
    let user = session.task;
    let first = root(&mut session);
    let other = root(&mut session);
    let kernel = &mut session.kernel;
    let boot = link(kernel, first, "/proc/self/ns/pid");
    assert_eq!(boot, "pid:[4026531836]");

    // Root asks for one, once; it stays where it is, and its children start in the new one.
    assert_eq!(
        raw(kernel, user, nr::UNSHARE, &[CLONE_NEWPID]),
        errno(Errno::EPERM)
    );
    assert_eq!(raw(kernel, first, nr::UNSHARE, &[CLONE_NEWPID]), 0);
    assert_eq!(
        raw(kernel, first, nr::UNSHARE, &[CLONE_NEWPID]),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        raw(kernel, first, nr::GETPID, &[]),
        i64::from(pid(kernel, first))
    );
    assert_eq!(link(kernel, first, "/proc/self/ns/pid"), boot);
    let made = link(kernel, first, "/proc/self/ns/pid_for_children");
    assert_ne!(made, boot);

    // The first child is its init: pid 1, with a parent it does not see.
    let (init, init_outside) = fork(kernel, first, first);
    assert_eq!(
        init_outside,
        i64::from(pid(kernel, init)),
        "its parent knows it by the number outside"
    );
    assert_eq!(raw(kernel, init, nr::GETPID, &[]), 1);
    assert_eq!(raw(kernel, init, nr::GETTID, &[]), 1);
    assert_eq!(raw(kernel, init, nr::GETPPID, &[]), 0);
    assert_eq!(link(kernel, init, "/proc/self/ns/pid"), made);
    // The `/proc` there is shows the namespace it was mounted in; one mounted inside this one.
    assert_eq!(
        link(kernel, init, "/proc/self"),
        pid(kernel, init).to_string()
    );
    assert_eq!(raw(kernel, init, nr::UNSHARE, &[0x2_0000]), 0);
    let mut mount = FrameBuilder::new(nr::MOUNT, 1);
    mount
        .input(0, &cstr("proc"))
        .input(1, &cstr("/proc"))
        .input(2, &cstr("proc"))
        .arg(3, 0);
    assert_eq!(call(kernel, init, &mount).0, 0);
    assert_eq!(link(kernel, init, "/proc/self"), "1");
    let (second, returned) = fork(kernel, init, first);
    assert_eq!(returned, 2);
    assert_eq!(raw(kernel, second, nr::GETPID, &[]), 2);
    assert_eq!(raw(kernel, second, nr::GETPPID, &[]), 1);
    // Its group and session are those of a process outside, which have no number here.
    assert_eq!(raw(kernel, second, nr::GETPGID, &[0]), 0);
    assert_eq!(raw(kernel, second, nr::GETSID, &[0]), 0);
    assert_eq!(raw(kernel, second, nr::SETPGID, &[0, 0]), 0);
    assert_eq!(raw(kernel, second, nr::GETPGID, &[0]), 2);
    assert_eq!(raw(kernel, init, nr::GETPGID, &[2]), 2);
    assert_eq!(raw(kernel, init, nr::SETSID, &[]), 1);
    // A thread is numbered there too.
    let thread = kernel.create_thread(second).expect("a thread");
    assert_eq!(raw(kernel, thread, nr::GETTID, &[]), 3);
    assert_eq!(raw(kernel, thread, nr::GETPID, &[]), 2);
    assert_eq!(raw(kernel, second, nr::TGKILL, &[2, 3, 0]), 0);
    assert_eq!(
        raw(kernel, second, nr::TGKILL, &[2, 99, 0]),
        errno(Errno::ESRCH)
    );

    // What is seen: from inside the processes of the namespace, from outside all of them.
    assert_eq!(processes(kernel, second), [1, 2]);
    let outside = processes(kernel, first);
    assert!(outside.contains(&pid(kernel, init)) && outside.contains(&pid(kernel, second)));
    assert!(outside.contains(&1) && outside.len() > 4);
    let status = contents(kernel, second, "/proc/2/status");
    assert!(
        status.contains("\nPid:\t2\n") && status.contains("\nPPid:\t1\n"),
        "{status}"
    );
    assert!(status.contains("\nNSpid:\t2\n"), "{status}");
    let (init_pid, second_pid) = (pid(kernel, init), pid(kernel, second));
    let status = contents(kernel, first, &format!("/proc/{second_pid}/status"));
    assert!(
        status.contains(&format!("\nPid:\t{second_pid}\n")),
        "{status}"
    );
    assert!(
        status.contains(&format!("\nPPid:\t{init_pid}\n")),
        "{status}"
    );
    assert!(
        status.contains(&format!("\nNSpid:\t{second_pid}\t2\n")),
        "{status}"
    );
    assert!(contents(kernel, init, "/proc/1/stat").starts_with("1 ("));
    assert_eq!(
        contents(kernel, init, "/proc/1/status")
            .matches("\nPPid:\t0\n")
            .count(),
        1
    );
    let far = i64::from(pid(kernel, first));
    assert_eq!(
        call(
            kernel,
            second,
            &openat(&format!("/proc/{}/status", far + 50), open::O_RDONLY, 0)
        )
        .0,
        errno(Errno::ENOENT)
    );

    // A process outside is not there to signal; the init is, and nothing of its namespace
    // ends or stops it. From outside only SIGKILL and SIGSTOP do, which is tried last.
    assert_eq!(
        raw(kernel, second, nr::KILL, &[999, 0]),
        errno(Errno::ESRCH)
    );
    assert_eq!(raw(kernel, second, nr::KILL, &[1, 0]), 0);
    for signal in [SIGTERM, SIGKILL, SIGSTOP] {
        assert_eq!(raw(kernel, second, nr::KILL, &[1, signal]), 0);
        assert_eq!(raw(kernel, init, nr::GETPID, &[]), 1, "signal {signal}");
    }
    assert_eq!(raw(kernel, first, nr::KILL, &[init_outside, SIGTERM]), 0);
    assert_eq!(raw(kernel, init, nr::GETPID, &[]), 1);
    assert_eq!(
        raw(kernel, second, nr::KILL, &[-1, 0]),
        errno(Errno::ESRCH),
        "no one but itself and init"
    );

    // Another process sends its children in: a pid of their own, and no parent they see.
    let path = format!("/proc/{init_pid}/ns/pid");
    let (fd, _) = call(kernel, other, &openat(&path, open::O_RDONLY, 0));
    assert!(fd >= 0);
    assert_eq!(
        raw(kernel, other, nr::SETNS, &[fd, CLONE_NEWUTS]),
        errno(Errno::EINVAL)
    );
    assert_eq!(raw(kernel, other, nr::SETNS, &[fd, CLONE_NEWPID]), 0);
    let (joined, _) = fork(kernel, other, first);
    assert_eq!(raw(kernel, joined, nr::GETPID, &[]), 4);
    assert_eq!(raw(kernel, joined, nr::GETPPID, &[]), 0);
    // And from inside there is no way out: the namespace above is not one to go into.
    let (up, _) = call(
        kernel,
        other,
        &openat("/proc/self/ns/pid", open::O_RDONLY, 0),
    );
    assert_eq!(
        raw(kernel, other, nr::SETNS, &[up, CLONE_NEWPID]),
        0,
        "its own"
    );
    assert_eq!(raw(kernel, other, nr::SETNS, &[fd, CLONE_NEWPID]), 0);

    // An orphan of the namespace is its init's, which waits for what ended.
    let (third, returned) = fork(kernel, second, first);
    assert_eq!(returned, 5);
    exit(kernel, second, 7);
    assert_eq!(raw(kernel, third, nr::GETPPID, &[]), 1);
    assert_eq!(wait(kernel, init), (2, 7 << 8));
    assert_eq!(processes(kernel, third), [1, 4, 5]);

    // The init ends, and with it everything in the namespace; nothing more starts there.
    exit(kernel, init, 3);
    assert!(kernel.pid_of(third).is_none() && kernel.pid_of(joined).is_none());
    assert_eq!(wait(kernel, first), (init_outside, 3 << 8));
    assert_eq!(
        raw(kernel, first, nr::NURITEO_FORK, &[0, 0, 17]),
        errno(Errno::ENOMEM)
    );
    assert_eq!(
        raw(kernel, other, nr::NURITEO_FORK, &[0, 0, 17]),
        errno(Errno::ENOMEM)
    );
    let (waited, status) = wait(kernel, other);
    assert_eq!(
        (waited, status & 0x7f),
        (i64::from(joined.as_u32()), 9),
        "killed"
    );
}

#[test]
fn the_init_of_a_pid_namespace_keeps_what_it_blocks_and_reboot_ends_the_namespace() {
    const SIGTERM: i64 = 15;
    const SIG_BLOCK: i64 = 0;
    const POWER_OFF: i64 = 0x4321_fedc;
    const RESTART: i64 = 0x0123_4567;
    let mut session = Session::new();
    let first = root(&mut session);
    let kernel = &mut session.kernel;
    for (cmd, signal) in [(POWER_OFF, 2), (RESTART, 1)] {
        let parent = fork(kernel, first, first).0;
        assert_eq!(raw(kernel, parent, nr::UNSHARE, &[CLONE_NEWPID]), 0);
        let (init, outside) = fork(kernel, parent, first);
        let (other, _) = fork(kernel, init, first);

        // A signal it has no handler for is dropped, but one it blocks waits for it.
        assert_eq!(raw(kernel, other, nr::KILL, &[1, SIGTERM]), 0);
        let mut pending = FrameBuilder::new(nr::RT_SIGPENDING, 1);
        pending.output(0, 8).arg(1, 8);
        assert_eq!(call(kernel, init, &pending).1[..8], [0; 8]);
        let mut block = FrameBuilder::new(nr::RT_SIGPROCMASK, 1);
        let term = 1u64 << (SIGTERM - 1);
        block
            .arg(0, SIG_BLOCK)
            .input(1, &term.to_le_bytes())
            .arg(3, 8);
        assert_eq!(call(kernel, init, &block).0, 0);
        assert_eq!(raw(kernel, other, nr::KILL, &[1, SIGTERM]), 0);
        assert_eq!(call(kernel, init, &pending).1[..8], term.to_le_bytes());
        assert_eq!(raw(kernel, init, nr::GETPID, &[]), 1);

        // `reboot` in the namespace is the end of the namespace, told by how its init died.
        // The caller ends in its own call, which has no result to give.
        let mut reboot = FrameBuilder::new(nr::REBOOT, 1);
        reboot.arg(0, 0xfee1_dead).arg(1, 672_274_793).arg(2, cmd);
        let _ = kernel.submit(other, system_core::wait::Slot::Sync, reboot.build());
        assert!(kernel.pid_of(other).is_none() && kernel.pid_of(init).is_none());
        let (waited, status) = wait(kernel, parent);
        assert_eq!((waited, status), (outside, signal));
        assert_eq!(
            raw(kernel, first, nr::GETPID, &[]),
            i64::from(pid(kernel, first))
        );
        exit(kernel, parent, 0);
        let _ = wait(kernel, first);
    }
}

const CLONE_FS: i64 = 0x200;
const CLONE_NEWNS: i64 = 0x2_0000;

fn named(kernel: &mut Kernel, task: TaskId, number: u32, path: &str) -> i64 {
    let mut frame = FrameBuilder::new(number, 1);
    frame.input(0, &cstr(path));
    call(kernel, task, &frame).0
}

fn mount_tmpfs(kernel: &mut Kernel, task: TaskId, target: &str) -> i64 {
    let mut frame = FrameBuilder::new(nr::MOUNT, 1);
    frame
        .input(0, &cstr("none"))
        .input(1, &cstr(target))
        .input(2, &cstr("tmpfs"))
        .arg(3, 0);
    call(kernel, task, &frame).0
}

fn is_there(kernel: &mut Kernel, task: TaskId, path: &str) -> bool {
    let fd = call(kernel, task, &openat(path, 0, 0)).0;
    if fd >= 0 {
        raw(kernel, task, nr::CLOSE, &[fd]);
    }
    fd >= 0
}

#[test]
fn a_thread_leaves_the_directories_and_the_mounts_of_its_siblings() {
    let mut session = Session::new();
    let main = root(&mut session);
    let kernel = &mut session.kernel;
    let thread = kernel.create_thread(main).expect("it runs");
    let of = |task: TaskId, entry: &str| format!("/proc/self/task/{}/{entry}", task.as_u32());

    // Entering a mount namespace takes a place of one's own.
    let ns = call(kernel, thread, &openat("/proc/self/ns/mnt", 0, 0)).0;
    let enter = [ns, CLONE_NEWNS];
    let refused = raw(kernel, thread, nr::SETNS, &enter);
    assert_eq!(refused, errno(Errno::EINVAL));
    assert_eq!(raw(kernel, thread, nr::UNSHARE, &[CLONE_FS]), 0);
    assert_eq!(named(kernel, thread, nr::CHDIR, "/tmp"), 0);
    assert_eq!(link(kernel, thread, &of(thread, "cwd")), "/tmp");
    assert_eq!(link(kernel, main, "/proc/self/cwd"), "/");
    assert_eq!(raw(kernel, thread, nr::SETNS, &enter), 0);

    assert_eq!(raw(kernel, thread, nr::UNSHARE, &[CLONE_NEWNS]), 0);
    let mut mkdir = FrameBuilder::new(nr::MKDIRAT, 1);
    mkdir
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr("/tmp/m"))
        .arg(2, 0o755);
    assert_eq!(call(kernel, thread, &mkdir).0, 0);
    assert_eq!(mount_tmpfs(kernel, thread, "/tmp/m"), 0);
    let file = openat("/tmp/m/in", open::O_CREAT, 0o600);
    assert!(call(kernel, thread, &file).0 >= 0);
    assert!(!is_there(kernel, main, "/tmp/m/in"));
    let own = link(kernel, thread, &of(thread, "ns/mnt"));
    assert_ne!(own, link(kernel, thread, "/proc/self/ns/mnt"));

    // A thread it makes is where it is, and may leave it there.
    let other = kernel.create_thread(thread).expect("it runs");
    assert!(is_there(kernel, other, "/tmp/m/in"));
    assert_eq!(link(kernel, main, &of(other, "ns/mnt")), own);
    let mut exit = FrameBuilder::new(nr::EXIT, 1);
    exit.arg(0, 0);
    let _ = kernel.submit(thread, Slot::Sync, exit.build());
    assert!(is_there(kernel, other, "/tmp/m/in"));
    // What others share with their siblings they keep.
    let user = raw(kernel, other, nr::UNSHARE, &[CLONE_NEWUSER]);
    assert_eq!(user, errno(Errno::EINVAL));
}
