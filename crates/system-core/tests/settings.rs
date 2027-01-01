//! The settings under `/proc/sys`: who may change them, and what each one changes.

#![cfg(feature = "kernel")]

mod common;

use common::{call, cstr, errno, len, openat};
use system_core::abi::{Errno, FrameBuilder, SockaddrIn, at, nr, open, socket as so};
use system_core::{Kernel, Pid, ProcessImage, TaskId};

const IPC_CREAT: i64 = 0o1000;
const F_SETPIPE_SZ: i64 = 1031;
const F_GETPIPE_SZ: i64 = 1032;
const PAGE: i64 = 4096;

/// A kernel with a process of the user and one of root.
fn boot() -> (Kernel, TaskId, TaskId) {
    let (mut kernel, user) = common::boot_first();
    let root = kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true)
        .expect("init exists");
    (kernel, user, root)
}

fn raw(kernel: &mut Kernel, task: TaskId, number: u32, args: &[i64]) -> i64 {
    let mut frame = FrameBuilder::new(number, 1);
    for (index, arg) in args.iter().enumerate() {
        frame.arg(index, *arg);
    }
    call(kernel, task, &frame).0
}

fn read(kernel: &mut Kernel, task: TaskId, name: &str) -> String {
    let path = format!("/proc/sys/{name}");
    let (fd, _) = call(kernel, task, &openat(&path, open::O_RDONLY, 0));
    assert!(fd >= 0, "{path}: {fd}");
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, fd).output(1, 4096).arg(2, 4096);
    let (count, out) = call(kernel, task, &read);
    assert_eq!(raw(kernel, task, nr::CLOSE, &[fd]), 0);
    String::from_utf8(out[..usize::try_from(count).expect("read")].to_vec()).expect("utf8")
}

/// What the write returned, or the open.
fn write(kernel: &mut Kernel, task: TaskId, name: &str, value: &str) -> i64 {
    let path = format!("/proc/sys/{name}");
    let (fd, _) = call(kernel, task, &openat(&path, open::O_WRONLY, 0));
    if fd < 0 {
        return fd;
    }
    let mut write = FrameBuilder::new(nr::WRITE, 1);
    write
        .arg(0, fd)
        .input(1, value.as_bytes())
        .arg(2, len(value.len()));
    let ret = call(kernel, task, &write).0;
    assert_eq!(raw(kernel, task, nr::CLOSE, &[fd]), 0);
    ret
}

fn set(kernel: &mut Kernel, root: TaskId, name: &str, value: &str) {
    assert_eq!(write(kernel, root, name, value), len(value.len()), "{name}");
}

fn fork(kernel: &mut Kernel, of: TaskId) -> i64 {
    raw(kernel, of, nr::NURITEO_FORK, &[0, 0, 17])
}

fn pipe(kernel: &mut Kernel, task: TaskId) -> Result<i64, i64> {
    let mut frame = FrameBuilder::new(nr::PIPE2, 1);
    frame.output(0, 8).arg(1, 0);
    let (ret, out) = call(kernel, task, &frame);
    if ret < 0 {
        return Err(ret);
    }
    Ok(i64::from(i32::from_le_bytes(
        out[..4].try_into().expect("four"),
    )))
}

#[test]
fn a_setting_is_roots_to_change_and_says_what_it_was_set_to() {
    let (mut kernel, user, root) = boot();
    for (name, at_boot, new, read_back) in [
        ("kernel/pid_max", "4194304\n", "32768\n", "32768\n"),
        ("kernel/shmmni", "4096\n", "7", "7\n"),
        (
            "kernel/sem",
            "256\t8192000\t500\t32000\n",
            "100 200\n",
            "100\t200\t500\t32000\n",
        ),
        ("fs/inotify/max_queued_events", "16384\n", " 5 \n", "5\n"),
        // The size of a pipe is a power of two.
        ("fs/pipe-max-size", "1048576\n", "5000", "8192\n"),
        (
            "net/ipv4/ip_local_port_range",
            "32768\t60999\n",
            "1024 2000",
            "1024\t2000\n",
        ),
        ("kernel/hostname", "nuriteo\n", "elsewhere\n", "elsewhere\n"),
    ] {
        assert_eq!(read(&mut kernel, user, name), at_boot, "{name}");
        let denied = errno(Errno::EACCES);
        assert_eq!(write(&mut kernel, user, name, new), denied, "{name}");
        set(&mut kernel, root, name, new);
        assert_eq!(read(&mut kernel, user, name), read_back, "{name}");
    }
}

#[test]
fn a_value_that_is_none_or_out_of_range_is_refused_whole() {
    let (mut kernel, _, root) = boot();
    for (name, value) in [
        ("kernel/pid_max", "300"),
        ("kernel/pid_max", "4194305"),
        ("kernel/pid_max", "many"),
        ("kernel/pid_max", "-1"),
        ("kernel/pid_max", "\n"),
        ("kernel/sem", "100 many"),
        ("kernel/msgmni", "32769"),
        ("net/ipv4/ip_local_port_range", "3000 2000"),
    ] {
        let before = read(&mut kernel, root, name);
        let refused = errno(Errno::EINVAL);
        assert_eq!(write(&mut kernel, root, name, value), refused, "{name}");
        assert_eq!(read(&mut kernel, root, name), before, "{name}");
    }
}

#[test]
fn what_the_kernel_does_not_go_by_cannot_be_written() {
    let (mut kernel, _, root) = boot();
    for name in [
        "kernel/osrelease",
        "kernel/tainted",
        "kernel/ngroups_max",
        "fs/file-nr",
    ] {
        assert_eq!(
            write(&mut kernel, root, name, "1"),
            errno(Errno::EACCES),
            "{name}"
        );
        let mut access = FrameBuilder::new(nr::FACCESSAT, 1);
        access
            .arg(0, i64::from(at::AT_FDCWD))
            .input(1, &cstr(&format!("/proc/sys/{name}")))
            .arg(2, 2);
        assert_eq!(
            call(&mut kernel, root, &access).0,
            errno(Errno::EACCES),
            "{name}"
        );
    }
}

#[test]
fn ids_stay_below_pid_max_and_follow_the_last_one() {
    let (mut kernel, _, root) = boot();
    set(&mut kernel, root, "kernel/ns_last_pid", "1000");
    assert_eq!(fork(&mut kernel, root), 1001);
    set(&mut kernel, root, "kernel/pid_max", "1003");
    assert_eq!(fork(&mut kernel, root), 1002);
    assert_eq!(
        fork(&mut kernel, root),
        300,
        "the first after those of the system"
    );
    // An id in use is not given again.
    set(&mut kernel, root, "kernel/ns_last_pid", "299");
    assert_eq!(fork(&mut kernel, root), 301);
    assert_eq!(read(&mut kernel, root, "kernel/ns_last_pid"), "301\n");
    let past = errno(Errno::EINVAL);
    assert_eq!(write(&mut kernel, root, "kernel/ns_last_pid", "1003"), past);
}

#[test]
fn a_process_starts_while_there_is_room_and_an_id() {
    let (mut kernel, _, root) = boot();
    set(&mut kernel, root, "kernel/threads-max", "20");
    let mut made = 0;
    while fork(&mut kernel, root) > 0 {
        made += 1;
    }
    assert_eq!(fork(&mut kernel, root), errno(Errno::EAGAIN));
    // The two from boot are of the twenty.
    assert_eq!(made, 18);
    assert_eq!(kernel.create_thread(root), None);

    set(&mut kernel, root, "kernel/threads-max", "1000");
    set(&mut kernel, root, "kernel/pid_max", "310");
    let mut ids = Vec::new();
    loop {
        match fork(&mut kernel, root) {
            pid if pid > 0 => ids.push(pid),
            failed => break assert_eq!(failed, errno(Errno::EAGAIN)),
        }
    }
    ids.sort_unstable();
    assert_eq!(ids.last(), Some(&309));
    assert!(ids.windows(2).all(|pair| pair[0] < pair[1]), "{ids:?}");
}

#[test]
fn files_and_descriptors_end_at_their_limits() {
    let (mut kernel, user, root) = boot();
    let null = openat("/dev/null", open::O_RDONLY, 0);
    let fd = call(&mut kernel, user, &null).0;
    assert!(fd >= 0);
    set(&mut kernel, root, "fs/file-max", "1");
    assert_eq!(read(&mut kernel, root, "fs/file-nr"), "2\t0\t1\n");
    assert_eq!(call(&mut kernel, user, &null).0, errno(Errno::ENFILE));
    assert!(call(&mut kernel, root, &null).0 >= 0, "root goes past it");
    set(&mut kernel, root, "fs/file-max", "1000");

    set(&mut kernel, root, "fs/nr_open", "64");
    let dup = |kernel: &mut Kernel, to| raw(kernel, user, nr::DUP3, &[fd, to, 0]);
    assert_eq!(dup(&mut kernel, 63), 63);
    assert_eq!(dup(&mut kernel, 64), errno(Errno::EBADF));
    set(&mut kernel, root, "fs/nr_open", "65");
    assert_eq!(dup(&mut kernel, 64), 64);
    set(&mut kernel, root, "fs/nr_open", "64");
    let apart = raw(&mut kernel, user, nr::UNSHARE, &[0x400]);
    assert_eq!(apart, errno(Errno::EMFILE));
}

#[test]
fn the_pipes_of_a_user_are_as_large_as_the_settings_let_them_be() {
    let (mut kernel, user, root) = boot();
    let size = |kernel: &mut Kernel, task, fd| raw(kernel, task, nr::FCNTL, &[fd, F_GETPIPE_SZ, 0]);
    let resize =
        |kernel: &mut Kernel, task, fd, to| raw(kernel, task, nr::FCNTL, &[fd, F_SETPIPE_SZ, to]);
    let refused = errno(Errno::EPERM);
    let (theirs, roots) = (
        pipe(&mut kernel, user).expect("a pipe"),
        pipe(&mut kernel, root).expect("a pipe"),
    );
    assert_eq!(resize(&mut kernel, user, theirs, 2 << 20), refused);
    assert_eq!(resize(&mut kernel, root, roots, 2 << 20), 2 << 20);
    set(&mut kernel, root, "fs/pipe-max-size", "4096");
    let small = pipe(&mut kernel, user).expect("a pipe");
    assert_eq!(size(&mut kernel, user, small), PAGE);
    let large = pipe(&mut kernel, root).expect("a pipe");
    assert_eq!(size(&mut kernel, root, large), 16 * PAGE);
    // What a pipe has already it can keep.
    assert_eq!(resize(&mut kernel, user, theirs, 16 * PAGE), 16 * PAGE);
    set(&mut kernel, root, "fs/pipe-max-size", "1048576");

    // The user has 17 pages now: 20 let the next pipe have two, and none grow past them.
    set(&mut kernel, root, "fs/pipe-user-pages-soft", "20");
    let next = pipe(&mut kernel, user).expect("a pipe");
    assert_eq!(size(&mut kernel, user, next), 2 * PAGE);
    assert_eq!(resize(&mut kernel, user, next, 8 * PAGE), refused);
    set(&mut kernel, root, "fs/pipe-user-pages-hard", "20");
    assert_eq!(pipe(&mut kernel, user), Err(errno(Errno::ENFILE)));
    assert!(pipe(&mut kernel, root).is_ok());
}

#[test]
fn a_user_has_as_many_watches_as_the_settings_say() {
    let (mut kernel, user, root) = boot();
    let init = |kernel: &mut Kernel, task| raw(kernel, task, nr::INOTIFY_INIT1, &[0]);
    let watch = |kernel: &mut Kernel, fd, path: &str, mask: i64| {
        let mut frame = FrameBuilder::new(nr::INOTIFY_ADD_WATCH, 1);
        frame.arg(0, fd).input(1, &cstr(path)).arg(2, mask);
        call(kernel, user, &frame).0
    };
    set(&mut kernel, root, "fs/inotify/max_user_instances", "2");
    let first = init(&mut kernel, user);
    let second = init(&mut kernel, user);
    assert_eq!(init(&mut kernel, user), errno(Errno::EMFILE));
    assert!(init(&mut kernel, root) >= 0, "each user has their own");
    assert_eq!(raw(&mut kernel, user, nr::CLOSE, &[second]), 0);
    let second = init(&mut kernel, user);
    assert!(second >= 0);

    set(&mut kernel, root, "fs/inotify/max_user_watches", "2");
    assert!(watch(&mut kernel, first, "/tmp", 0x100) > 0);
    let there = watch(&mut kernel, second, "/tmp", 0x100);
    assert!(there > 0);
    assert_eq!(
        watch(&mut kernel, second, "/dev", 0x100),
        errno(Errno::ENOSPC)
    );
    assert_eq!(
        watch(&mut kernel, second, "/tmp", 0x200),
        there,
        "no new watch"
    );
    assert_eq!(
        raw(&mut kernel, user, nr::INOTIFY_RM_WATCH, &[second, there]),
        0
    );
    assert!(watch(&mut kernel, second, "/dev", 0x100) > 0);
}

#[test]
fn ipc_objects_are_as_many_and_as_large_as_their_namespace_says() {
    let (mut kernel, user, root) = boot();
    let full = errno(Errno::ENOSPC);
    let wrong = errno(Errno::EINVAL);
    let flags = IPC_CREAT | 0o600;
    for (name, number) in [("kernel/msgmni", nr::MSGGET), ("kernel/shmmni", nr::SHMGET)] {
        set(&mut kernel, root, name, "1");
        let args = |key| {
            if number == nr::MSGGET {
                vec![key, flags]
            } else {
                vec![key, 100, flags]
            }
        };
        let made = raw(&mut kernel, user, number, &args(1));
        assert!(made >= 0, "{name}");
        assert_eq!(raw(&mut kernel, user, number, &args(1)), made, "{name}");
        assert_eq!(raw(&mut kernel, user, number, &args(2)), full, "{name}");
    }
    set(&mut kernel, root, "kernel/shmmni", "10");
    set(&mut kernel, root, "kernel/shmmax", "8192");
    let segment = |kernel: &mut Kernel, size| raw(kernel, user, nr::SHMGET, &[0, size, flags]);
    assert_eq!(segment(&mut kernel, 8193), wrong);
    // One page is in use already.
    set(&mut kernel, root, "kernel/shmall", "2");
    assert_eq!(segment(&mut kernel, 8192), full);
    assert!(segment(&mut kernel, 4096) >= 0);

    let semget = |kernel: &mut Kernel, count| raw(kernel, user, nr::SEMGET, &[0, count, flags]);
    set(&mut kernel, root, "kernel/sem", "5 8 1 2");
    assert_eq!(semget(&mut kernel, 6), wrong);
    let semid = semget(&mut kernel, 5);
    assert!(semid >= 0);
    assert_eq!(semget(&mut kernel, 4), full, "nine semaphores");
    assert!(semget(&mut kernel, 1) >= 0);
    assert_eq!(semget(&mut kernel, 1), full, "a third set");
    let mut two = FrameBuilder::new(nr::SEMTIMEDOP, 1);
    let up = [0, 0, 1, 0, 0, 0];
    two.arg(0, semid).input(1, &[up, up].concat()).arg(2, 12);
    assert_eq!(call(&mut kernel, user, &two).0, errno(Errno::E2BIG));

    // Another namespace has settings of its own, which begin as those of boot.
    const CLONE_NEWIPC: i64 = 0x0800_0000;
    assert_eq!(raw(&mut kernel, root, nr::UNSHARE, &[CLONE_NEWIPC]), 0);
    assert_eq!(read(&mut kernel, root, "kernel/msgmni"), "32000\n");
    assert_eq!(read(&mut kernel, user, "kernel/msgmni"), "1\n");
}

#[test]
fn a_message_and_its_queue_are_as_long_as_the_settings_say() {
    let (mut kernel, user, root) = boot();
    set(&mut kernel, root, "kernel/msgmax", "10");
    set(&mut kernel, root, "kernel/msgmnb", "15");
    let queue = raw(&mut kernel, user, nr::MSGGET, &[0, 0o600]);
    let send = |kernel: &mut Kernel, size: usize| {
        let mut frame = FrameBuilder::new(nr::MSGSND, 1);
        frame.arg(0, queue).arg(1, 1).input(2, &vec![7; size]);
        frame.arg(3, len(size)).arg(4, 0o4000);
        call(kernel, user, &frame).0
    };
    assert_eq!(send(&mut kernel, 11), errno(Errno::EINVAL));
    assert_eq!(send(&mut kernel, 10), 0);
    assert_eq!(send(&mut kernel, 6), errno(Errno::EAGAIN));
    assert_eq!(send(&mut kernel, 5), 0);
}

#[test]
fn a_posix_queue_is_made_within_the_settings() {
    let (mut kernel, user, root) = boot();
    let make = |kernel: &mut Kernel, task, name: &str, attr: Option<[i64; 2]>| {
        let mut frame = FrameBuilder::new(nr::MQ_OPEN, 1);
        let flags = open::O_CREAT | open::O_RDWR;
        frame.input(0, &cstr(name)).arg(1, i64::from(flags));
        frame.arg(2, 0o600);
        let bytes = attr.map(|[messages, size]| {
            let mut bytes = vec![0; 64];
            bytes[8..16].copy_from_slice(&messages.to_le_bytes());
            bytes[16..24].copy_from_slice(&size.to_le_bytes());
            bytes
        });
        let bytes = bytes.unwrap_or_default();
        frame.input(3, &bytes).arg(4, len(bytes.len()));
        call(kernel, task, &frame).0
    };
    let wrong = errno(Errno::EINVAL);
    assert_eq!(make(&mut kernel, user, "a", Some([20, 100])), wrong);
    set(&mut kernel, root, "fs/mqueue/msg_max", "20");
    assert!(make(&mut kernel, user, "a", Some([20, 100])) >= 0);
    assert_eq!(make(&mut kernel, user, "b", Some([20, 9000])), wrong);
    set(&mut kernel, root, "fs/mqueue/queues_max", "1");
    assert_eq!(make(&mut kernel, user, "b", None), errno(Errno::ENOSPC));
    assert!(make(&mut kernel, root, "b", None) >= 0);
}

#[test]
fn a_socket_goes_by_the_backlog_and_the_ports_of_the_settings() {
    let (mut kernel, user, root) = boot();
    set(&mut kernel, root, "net/core/somaxconn", "0");
    set(
        &mut kernel,
        root,
        "net/ipv4/ip_local_port_range",
        "5000 5001",
    );
    let address = |port: u16| {
        let mut bytes = vec![0; SockaddrIn::SIZE];
        SockaddrIn {
            sin_family: 2,
            sin_port: port.to_be_bytes(),
            sin_addr: [127, 0, 0, 1],
            sin_zero: [0; 8],
        }
        .encode(&mut bytes);
        bytes
    };
    let on = |kernel: &mut Kernel, number, fd, port| {
        let mut frame = FrameBuilder::new(number, 1);
        frame.arg(0, fd).input(1, &address(port)).arg(2, 16);
        call(kernel, user, &frame).0
    };
    let kind = i64::from(so::SOCK_STREAM | so::SOCK_NONBLOCK);
    let tcp =
        |kernel: &mut Kernel| raw(kernel, user, nr::SOCKET, &[i64::from(so::AF_INET), kind, 0]);
    let listener = tcp(&mut kernel);
    assert_eq!(on(&mut kernel, nr::BIND, listener, 80), 0);
    assert_eq!(raw(&mut kernel, user, nr::LISTEN, &[listener, 100]), 0);
    let first = tcp(&mut kernel);
    let begun = errno(Errno::EINPROGRESS);
    assert_eq!(on(&mut kernel, nr::CONNECT, first, 80), begun);
    assert_eq!(on(&mut kernel, nr::CONNECT, first, 80), 0);
    let second = tcp(&mut kernel);
    assert_eq!(on(&mut kernel, nr::CONNECT, second, 80), begun);
    let waits = errno(Errno::EALREADY);
    assert_eq!(
        on(&mut kernel, nr::CONNECT, second, 80),
        waits,
        "the backlog is full"
    );

    let mut bound = Vec::new();
    for _ in 0..3 {
        let fd = tcp(&mut kernel);
        bound.push(on(&mut kernel, nr::BIND, fd, 0));
    }
    assert!(bound.contains(&errno(Errno::EADDRINUSE)), "{bound:?}");
}
