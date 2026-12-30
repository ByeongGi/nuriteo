//! What the Linux Test Project found the kernel to do otherwise than Linux.

#![cfg(feature = "kernel")]

mod common;

use common::{call, cstr, errno, openat};
use system_core::abi::{
    EpollEvent, Errno, FrameBuilder, Sigevent, Siginfo, at, clock, epoll, nr, open, signal,
};
use system_core::{Kernel, Pid, ProcessImage, TaskId};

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

fn id(task: TaskId) -> i64 {
    i64::from(task.as_u32())
}

fn length(bytes: &[u8]) -> i64 {
    i64::try_from(bytes.len()).expect("short")
}

fn fork(kernel: &mut Kernel, of: TaskId) -> TaskId {
    let pid = raw(kernel, of, nr::NURITEO_FORK, &[0, 0]);
    TaskId::main(Pid::from_raw(u32::try_from(pid).expect("a pid")))
}

fn text(kernel: &mut Kernel, task: TaskId, path: &str) -> String {
    let (fd, _) = call(kernel, task, &openat(path, open::O_RDONLY, 0));
    assert!(fd >= 0, "{path}: {fd}");
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, fd).output(1, 4096).arg(2, 4096);
    let (count, out) = call(kernel, task, &read);
    assert_eq!(raw(kernel, task, nr::CLOSE, &[fd]), 0);
    String::from_utf8(out[..usize::try_from(count).expect("read")].to_vec()).expect("utf8")
}

/// The permission bits of the file at `path`.
fn mode(kernel: &mut Kernel, task: TaskId, path: &str) -> u32 {
    let mut frame = FrameBuilder::new(nr::NEWFSTATAT, 1);
    frame
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(path))
        .output(2, system_core::abi::Stat::SIZE)
        .arg(3, 0);
    let (ret, out) = call(kernel, task, &frame);
    assert_eq!(ret, 0, "{path}");
    system_core::abi::Stat::decode(&out).st_mode & 0o7777
}

fn on_path(kernel: &mut Kernel, task: TaskId, number: u32, path: &str, rest: &[i64]) -> i64 {
    let mut frame = FrameBuilder::new(number, 1);
    frame.arg(0, i64::from(at::AT_FDCWD)).input(1, &cstr(path));
    for (index, arg) in rest.iter().enumerate() {
        frame.arg(index + 2, *arg);
    }
    call(kernel, task, &frame).0
}

const SCHED_FIFO: i64 = 1;
const SCHED_RR: i64 = 2;
const SCHED_BATCH: i64 = 3;
const SCHED_RESET_ON_FORK: i64 = 0x4000_0000;

#[test]
fn a_child_is_scheduled_as_its_parent_unless_that_said_otherwise() {
    let (mut kernel, _, root) = boot();
    let set = |kernel: &mut Kernel, policy, priority| {
        raw(kernel, root, nr::SCHED_SETSCHEDULER, &[0, policy, priority])
    };
    let get = |kernel: &mut Kernel, task| raw(kernel, task, nr::SCHED_GETSCHEDULER, &[0]);
    assert_eq!(set(&mut kernel, SCHED_RR, 7), 0);
    let child = fork(&mut kernel, root);
    assert_eq!(get(&mut kernel, child), SCHED_RR);
    let thread = kernel.create_thread(root).expect("a thread");
    assert_eq!(get(&mut kernel, thread), SCHED_RR);

    assert_eq!(set(&mut kernel, SCHED_FIFO | SCHED_RESET_ON_FORK, 7), 0);
    assert_eq!(get(&mut kernel, root), SCHED_FIFO | SCHED_RESET_ON_FORK);
    let child = fork(&mut kernel, root);
    assert_eq!(
        get(&mut kernel, child),
        0,
        "neither the policy nor the flag"
    );
    // A policy that is not of real time is the child's too.
    assert_eq!(set(&mut kernel, SCHED_BATCH | SCHED_RESET_ON_FORK, 0), 0);
    let child = fork(&mut kernel, root);
    assert_eq!(get(&mut kernel, child), SCHED_BATCH);
}

#[test]
fn a_fifo_task_has_no_time_slice() {
    let (mut kernel, _, root) = boot();
    let mut frame = FrameBuilder::new(nr::SCHED_RR_GET_INTERVAL, 1);
    frame.arg(0, 0).output(1, 16);
    assert_ne!(call(&mut kernel, root, &frame).1, vec![0; 16]);
    assert_eq!(
        raw(
            &mut kernel,
            root,
            nr::SCHED_SETSCHEDULER,
            &[0, SCHED_FIFO, 1]
        ),
        0
    );
    assert_eq!(call(&mut kernel, root, &frame), (0, vec![0; 16]));
}

#[test]
fn the_settings_of_the_kernel_are_read_and_not_written_even_by_root() {
    let (mut kernel, user, root) = boot();
    for (path, expected) in [
        ("/proc/sys/kernel/pid_max", "4194304\n"),
        ("/proc/sys/kernel/shmmni", "4096\n"),
        ("/proc/sys/fs/inotify/max_queued_events", "16384\n"),
    ] {
        assert_eq!(text(&mut kernel, user, path), expected, "{path}");
        assert_eq!(
            call(&mut kernel, root, &openat(path, open::O_WRONLY, 0)).0,
            errno(Errno::EACCES),
            "{path}"
        );
        let writes = on_path(&mut kernel, root, nr::FACCESSAT, path, &[2]);
        assert_eq!(writes, errno(Errno::EACCES), "{path}");
    }
}

#[test]
fn a_file_of_proc_that_root_opens_for_writing_takes_no_bytes() {
    let (mut kernel, _, root) = boot();
    let path = "/proc/self/comm";
    let (fd, _) = call(&mut kernel, root, &openat(path, open::O_RDWR, 0));
    assert!(fd >= 0, "{fd}");
    let mut write = FrameBuilder::new(nr::WRITE, 1);
    write.arg(0, fd).input(1, b"x").arg(2, 1);
    assert_eq!(call(&mut kernel, root, &write).0, errno(Errno::EIO));
}

#[test]
fn the_ipc_objects_there_are_have_their_lines_in_proc() {
    const IPC_CREAT: i64 = 0o1000;
    let (mut kernel, user, _) = boot();
    for name in ["msg", "sem", "shm"] {
        let path = format!("/proc/sysvipc/{name}");
        assert_eq!(text(&mut kernel, user, &path).lines().count(), 1, "{path}");
    }
    let made = [
        raw(&mut kernel, user, nr::MSGGET, &[5, IPC_CREAT | 0o600]),
        raw(&mut kernel, user, nr::SEMGET, &[5, 3, IPC_CREAT | 0o640]),
        raw(&mut kernel, user, nr::SHMGET, &[5, 100, IPC_CREAT | 0o600]),
    ];
    for (name, object, perm) in [
        ("msg", made[0], "600"),
        ("sem", made[1], "640"),
        ("shm", made[2], "600"),
    ] {
        let lines = text(&mut kernel, user, &format!("/proc/sysvipc/{name}"));
        let line = lines.lines().nth(1).expect("the object");
        let fields: Vec<&str> = line.split_whitespace().collect();
        assert_eq!(fields[..3], ["5", &object.to_string(), perm], "{name}");
    }
}

#[test]
fn a_thread_has_its_own_name_and_state_in_the_directory_of_the_threads() {
    let (mut kernel, user, _) = boot();
    let thread = kernel.create_thread(user).expect("a thread");
    let stat = text(
        &mut kernel,
        user,
        &format!("/proc/{}/task/{}/stat", id(user), id(thread)),
    );
    assert!(stat.starts_with(&format!("{} (", id(thread))), "{stat}");
    let mut named = FrameBuilder::new(nr::NURITEO_SET_COMM, 1);
    named.input(0, b"worker").arg(1, 6);
    assert_eq!(call(&mut kernel, thread, &named).0, 0);
    let comm = format!("/proc/self/task/{}/comm", id(thread));
    assert_eq!(text(&mut kernel, user, &comm), "worker\n");
}

#[test]
fn what_is_made_in_a_set_group_id_directory_is_of_its_group() {
    const NOBODY: i64 = 65534;
    let (mut kernel, _, root) = boot();
    let dir = "/tmp/shared";
    assert_eq!(on_path(&mut kernel, root, nr::MKDIRAT, dir, &[0o777]), 0);
    let owned = on_path(&mut kernel, root, nr::FCHOWNAT, dir, &[0, NOBODY, 0]);
    assert_eq!(owned, 0);
    assert_eq!(on_path(&mut kernel, root, nr::FCHMODAT, dir, &[0o2777]), 0);
    let sub = "/tmp/shared/sub";
    assert_eq!(on_path(&mut kernel, root, nr::MKDIRAT, sub, &[0o755]), 0);
    assert_eq!(
        mode(&mut kernel, root, sub),
        0o2755,
        "a directory passes it on"
    );
    let file = "/tmp/shared/file";
    let made = open::O_CREAT | open::O_WRONLY;
    assert!(call(&mut kernel, root, &openat(file, made, 0o644)).0 >= 0);
    let mut frame = FrameBuilder::new(nr::NEWFSTATAT, 1);
    frame
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(file))
        .output(2, system_core::abi::Stat::SIZE)
        .arg(3, 0);
    let stat = system_core::abi::Stat::decode(&call(&mut kernel, root, &frame).1);
    assert_eq!(
        (i64::from(stat.st_gid), stat.st_mode & 0o7777),
        (NOBODY, 0o644)
    );
}

#[test]
fn an_owner_outside_the_group_of_a_file_cannot_give_it_set_group_id() {
    let (mut kernel, user, root) = boot();
    let file = "/tmp/file";
    let made = open::O_CREAT | open::O_WRONLY;
    assert!(call(&mut kernel, user, &openat(file, made, 0o644)).0 >= 0);
    let to_root = on_path(&mut kernel, root, nr::FCHOWNAT, file, &[-1, 0, 0]);
    assert_eq!(to_root, 0);
    assert_eq!(on_path(&mut kernel, user, nr::FCHMODAT, file, &[0o2755]), 0);
    assert_eq!(mode(&mut kernel, user, file), 0o755);
    assert_eq!(on_path(&mut kernel, root, nr::FCHMODAT, file, &[0o2755]), 0);
    assert_eq!(mode(&mut kernel, user, file), 0o2755);
}

#[test]
fn epolls_watch_each_other_five_deep() {
    let (mut kernel, user, _) = boot();
    let add = |kernel: &mut Kernel, ep: i64, fd: i64| {
        let mut bytes = vec![0; EpollEvent::SIZE];
        EpollEvent { events: 1, data: 0 }.encode(&mut bytes);
        let mut frame = FrameBuilder::new(nr::EPOLL_CTL, 1);
        frame
            .arg(0, ep)
            .arg(1, i64::from(epoll::EPOLL_CTL_ADD))
            .arg(2, fd)
            .input(3, &bytes);
        call(kernel, user, &frame).0
    };
    let mut watched = raw(&mut kernel, user, nr::EPOLL_CREATE1, &[0]);
    for _ in 0..5 {
        let next = raw(&mut kernel, user, nr::EPOLL_CREATE1, &[0]);
        assert_eq!(add(&mut kernel, next, watched), 0);
        watched = next;
    }
    let last = raw(&mut kernel, user, nr::EPOLL_CREATE1, &[0]);
    assert_eq!(add(&mut kernel, last, watched), errno(Errno::ELOOP));
}

#[test]
fn an_administrator_has_timers_on_the_clocks_that_wake_the_machine() {
    let (mut kernel, user, root) = boot();
    for which in [clock::CLOCK_REALTIME_ALARM, clock::CLOCK_BOOTTIME_ALARM] {
        let mut event = vec![0; Sigevent::SIZE];
        Sigevent {
            sigev_signo: signal::SIGALRM.cast_signed(),
            ..Sigevent::default()
        }
        .encode(&mut event);
        let mut frame = FrameBuilder::new(nr::TIMER_CREATE, 1);
        frame.arg(0, i64::from(which)).input(1, &event).output(2, 4);
        assert_eq!(call(&mut kernel, root, &frame).0, 0);
        assert_eq!(call(&mut kernel, user, &frame).0, errno(Errno::EPERM));
    }
}

#[test]
fn a_signal_is_queued_by_the_id_of_any_thread_and_refused_past_the_limit() {
    const RLIMIT_SIGPENDING: i64 = 11;
    const SIGRTMIN: u32 = 34;
    let (mut kernel, user, _) = boot();
    let thread = kernel.create_thread(user).expect("a thread");
    let block = |kernel: &mut Kernel, task| {
        let mut frame = FrameBuilder::new(nr::RT_SIGPROCMASK, 1);
        frame
            .arg(0, i64::from(signal::SIG_BLOCK))
            .input(1, &u64::MAX.to_le_bytes())
            .arg(3, 8);
        assert_eq!(call(kernel, task, &frame).0, 0);
    };
    block(&mut kernel, user);
    block(&mut kernel, thread);
    let mut sent = vec![0; Siginfo::SIZE];
    Siginfo {
        si_code: -1,
        ..Siginfo::default()
    }
    .encode(&mut sent);
    let mut queue = FrameBuilder::new(nr::RT_SIGQUEUEINFO, 1);
    queue
        .arg(0, id(thread))
        .arg(1, i64::from(signal::SIGUSR1))
        .input(2, &sent);
    assert_eq!(call(&mut kernel, user, &queue).0, 0);
    let mut none = FrameBuilder::new(nr::SETRLIMIT, 1);
    none.arg(0, RLIMIT_SIGPENDING).input(1, &[0; 16]);
    assert_eq!(call(&mut kernel, user, &none).0, 0);
    let to = [id(user), id(thread), i64::from(SIGRTMIN)];
    assert_eq!(
        raw(&mut kernel, user, nr::TGKILL, &to),
        errno(Errno::EAGAIN)
    );
    // `kill` sends what it can, and a signal that does not queue has no need to.
    let kill = [id(user), i64::from(SIGRTMIN)];
    assert_eq!(raw(&mut kernel, user, nr::KILL, &kill), 0);
    let to = [id(user), id(thread), i64::from(signal::SIGUSR2)];
    assert_eq!(raw(&mut kernel, user, nr::TGKILL, &to), 0);
}

const AF_INET: i64 = 2;
const AF_NETLINK: i64 = 16;
const SOCK_STREAM: i64 = 1;
const SOCK_DGRAM: i64 = 2;
const MSG_OOB: i64 = 1;
const MSG_ERRQUEUE: i64 = 0x2000;

fn receive(kernel: &mut Kernel, task: TaskId, fd: i64, room: usize, flags: i64) -> (i64, Vec<u8>) {
    const MSG_DONTWAIT: i64 = 0x40;
    let mut frame = FrameBuilder::new(nr::RECVFROM, 1);
    frame
        .arg(0, fd)
        .output(1, room)
        .arg(2, i64::try_from(room).expect("short"))
        .arg(3, flags | MSG_DONTWAIT);
    call(kernel, task, &frame)
}

#[test]
fn a_socket_has_no_urgent_data_and_no_queue_of_errors() {
    let (mut kernel, user, _) = boot();
    let udp = raw(&mut kernel, user, nr::SOCKET, &[AF_INET, SOCK_DGRAM, 0]);
    let tcp = raw(&mut kernel, user, nr::SOCKET, &[AF_INET, SOCK_STREAM, 0]);
    assert_eq!(
        receive(&mut kernel, user, tcp, 8, MSG_OOB).0,
        errno(Errno::EINVAL)
    );
    assert_eq!(
        receive(&mut kernel, user, udp, 8, MSG_ERRQUEUE).0,
        errno(Errno::EAGAIN)
    );
    let mut send = FrameBuilder::new(nr::SENDTO, 1);
    send.arg(0, udp).input(1, b"x").arg(2, 1).arg(3, MSG_OOB);
    assert_eq!(call(&mut kernel, user, &send).0, errno(Errno::EOPNOTSUPP));
}

#[test]
fn an_administrator_sets_a_buffer_past_the_limit_and_never_below_nothing() {
    const SOL_SOCKET: i64 = 1;
    const SO_SNDBUF: i64 = 7;
    const SO_SNDBUFFORCE: i64 = 32;
    let (mut kernel, user, root) = boot();
    let force = |kernel: &mut Kernel, task, value: i32| {
        let fd = raw(kernel, task, nr::SOCKET, &[AF_INET, SOCK_DGRAM, 0]);
        let mut frame = FrameBuilder::new(nr::SETSOCKOPT, 1);
        frame
            .arg(0, fd)
            .arg(1, SOL_SOCKET)
            .arg(2, SO_SNDBUFFORCE)
            .input(3, &value.to_le_bytes())
            .arg(4, 4);
        let ret = call(kernel, task, &frame).0;
        let mut frame = FrameBuilder::new(nr::GETSOCKOPT, 1);
        frame
            .arg(0, fd)
            .arg(1, SOL_SOCKET)
            .arg(2, SO_SNDBUF)
            .output(3, 4)
            .inout(4, &4u32.to_le_bytes());
        let out = call(kernel, task, &frame).1;
        let size = i32::from_le_bytes(out[..4].try_into().expect("four bytes"));
        (ret, size)
    };
    assert_eq!(force(&mut kernel, user, 4096).0, errno(Errno::EPERM));
    assert_eq!(force(&mut kernel, root, 1 << 24), (0, 1 << 25));
    let (ret, size) = force(&mut kernel, root, -1);
    assert_eq!(ret, 0);
    assert!(size > 0, "{size}");
}

#[test]
fn prctl_keeps_the_timer_slack_and_refuses_what_linux_refuses() {
    const PR_SET_TIMING: i64 = 14;
    const PR_SET_SECUREBITS: i64 = 28;
    const PR_SET_TIMERSLACK: i64 = 29;
    const PR_GET_TIMERSLACK: i64 = 30;
    const PR_SET_THP_DISABLE: i64 = 41;
    const PR_GET_THP_DISABLE: i64 = 42;
    let (mut kernel, user, root) = boot();
    let prctl = |kernel: &mut Kernel, task, args: &[i64]| raw(kernel, task, nr::PRCTL, args);
    assert_eq!(prctl(&mut kernel, user, &[PR_GET_TIMERSLACK]), 50_000);
    assert_eq!(prctl(&mut kernel, user, &[PR_SET_TIMERSLACK, 70_000]), 0);
    assert_eq!(
        text(&mut kernel, user, "/proc/self/timerslack_ns"),
        "70000\n"
    );
    // The child goes back to what its parent had when it was made, the parent to what it began with.
    let child = fork(&mut kernel, user);
    for (task, back) in [(child, 70_000), (user, 50_000)] {
        assert_eq!(prctl(&mut kernel, task, &[PR_GET_TIMERSLACK]), 70_000);
        assert_eq!(prctl(&mut kernel, task, &[PR_SET_TIMERSLACK, 0]), 0);
        assert_eq!(prctl(&mut kernel, task, &[PR_GET_TIMERSLACK]), back);
    }

    let invalid = errno(Errno::EINVAL);
    assert_eq!(prctl(&mut kernel, user, &[PR_SET_TIMING, 1]), invalid);
    assert_eq!(
        prctl(&mut kernel, user, &[PR_SET_THP_DISABLE, 0, 1]),
        invalid
    );
    assert_eq!(prctl(&mut kernel, user, &[PR_GET_THP_DISABLE, 1]), invalid);
    assert_eq!(prctl(&mut kernel, user, &[PR_SET_THP_DISABLE, 1]), 0);
    assert_eq!(prctl(&mut kernel, user, &[PR_GET_THP_DISABLE]), 1);
    assert_eq!(
        prctl(&mut kernel, user, &[PR_SET_SECUREBITS, 0]),
        errno(Errno::EPERM)
    );
    assert_eq!(prctl(&mut kernel, root, &[PR_SET_SECUREBITS, 0]), 0);
}

#[test]
fn a_thread_of_the_c_library_is_told_of_a_message_on_its_netlink_socket() {
    const SIGEV_THREAD: i32 = 2;
    const WOKEN_UP: u8 = 1;
    const REMOVED: u8 = 2;
    let (mut kernel, user, _) = boot();
    let mut made = FrameBuilder::new(nr::MQ_OPEN, 1);
    made.input(0, &cstr("queue"))
        .arg(1, i64::from(open::O_CREAT | open::O_RDWR))
        .arg(2, 0o600)
        .input(3, &[])
        .arg(4, 0);
    let queue = call(&mut kernel, user, &made).0;
    let socket = raw(&mut kernel, user, nr::SOCKET, &[AF_NETLINK, 3, 0]);
    assert!(queue >= 0 && socket >= 0, "{queue} {socket}");
    let mut event = vec![7; 96];
    event[8..12].copy_from_slice(&i32::try_from(socket).expect("small").to_le_bytes());
    event[12..16].copy_from_slice(&SIGEV_THREAD.to_le_bytes());
    let notify = |kernel: &mut Kernel, event: &[u8]| {
        let mut frame = FrameBuilder::new(nr::MQ_NOTIFY, 1);
        frame.arg(0, queue).input(1, event).arg(2, length(event));
        call(kernel, user, &frame).0
    };
    let mut told = vec![7; 32];

    assert_eq!(notify(&mut kernel, &event), 0);
    let mut send = FrameBuilder::new(nr::MQ_TIMEDSEND, 1);
    send.arg(0, queue).input(1, b"word").arg(2, 4).arg(3, 0);
    assert_eq!(call(&mut kernel, user, &send).0, 0);
    told[31] = WOKEN_UP;
    assert_eq!(
        receive(&mut kernel, user, socket, 32, 0),
        (32, told.clone())
    );

    assert_eq!(notify(&mut kernel, &event), 0, "it was told once");
    assert_eq!(notify(&mut kernel, &[]), 0);
    told[31] = REMOVED;
    assert_eq!(receive(&mut kernel, user, socket, 32, 0), (32, told));

    event[8..12].copy_from_slice(&i32::try_from(queue).expect("small").to_le_bytes());
    assert_eq!(notify(&mut kernel, &event), errno(Errno::ENOTSOCK));
}

#[test]
fn a_child_is_made_in_namespaces_of_its_own() {
    const CLONE_NEWUTS: i64 = 0x0400_0000;
    const CLONE_NEWPID: i64 = 0x2000_0000;
    const CLONE_NEWNET: i64 = 0x4000_0000;
    let (mut kernel, user, root) = boot();
    let fork = |kernel: &mut Kernel, of, flags| raw(kernel, of, nr::NURITEO_FORK, &[0, flags]);
    assert_eq!(fork(&mut kernel, user, CLONE_NEWUTS), errno(Errno::EPERM));
    assert_eq!(
        fork(&mut kernel, root, CLONE_NEWNET),
        errno(Errno::EINVAL),
        "there is one network"
    );
    let pid = fork(&mut kernel, root, CLONE_NEWPID | CLONE_NEWUTS);
    let child = TaskId::main(Pid::from_raw(u32::try_from(pid).expect("a pid")));
    assert_eq!(raw(&mut kernel, child, nr::GETPID, &[]), 1);
    let next = fork(&mut kernel, root, 0);
    let next = TaskId::main(Pid::from_raw(u32::try_from(next).expect("a pid")));
    assert_eq!(
        raw(&mut kernel, next, nr::GETPID, &[]),
        id(next),
        "the parent's other children are where it is"
    );
    let mut name = FrameBuilder::new(nr::SETHOSTNAME, 1);
    name.input(0, b"inside").arg(1, 6);
    assert_eq!(call(&mut kernel, child, &name).0, 0);
    let host = "/proc/sys/kernel/hostname";
    assert_eq!(text(&mut kernel, child, host), "inside\n");
    assert_ne!(text(&mut kernel, root, host), "inside\n");
}

#[test]
fn a_forked_child_is_not_asleep_before_it_has_the_state_of_its_parent() {
    use system_core::wait::Slot;
    let (mut kernel, user, _) = boot();
    let mut pipe = FrameBuilder::new(nr::PIPE2, 1);
    pipe.output(0, 8);
    let (ret, fds) = call(&mut kernel, user, &pipe);
    assert_eq!(ret, 0);
    let end = i64::from(i32::from_le_bytes(
        fds[..4].try_into().expect("a descriptor"),
    ));
    let child = fork(&mut kernel, user);
    let state = |kernel: &mut Kernel| {
        let stat = text(kernel, user, &format!("/proc/{}/stat", id(child)));
        stat.rsplit(')')
            .next()
            .expect("a state")
            .trim_start()
            .chars()
            .next()
    };
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, end).output(1, 1).arg(2, 1);
    let _ = kernel.submit(child, Slot::Sync, read.build());
    assert_eq!(state(&mut kernel), Some('R'), "its runner reads, not it");
    let mut write = FrameBuilder::new(nr::WRITE, 1);
    let other = i64::from(i32::from_le_bytes(
        fds[4..].try_into().expect("a descriptor"),
    ));
    write.arg(0, other).input(1, b"x").arg(2, 1);
    assert_eq!(call(&mut kernel, user, &write).0, 1);
    assert_eq!(kernel.completions().count(), 1);
    let mut mask = FrameBuilder::new(nr::RT_SIGPROCMASK, 1);
    mask.arg(0, i64::from(signal::SIG_SETMASK))
        .input(1, &0u64.to_le_bytes())
        .arg(3, 8);
    assert_eq!(call(&mut kernel, child, &mask).0, 0);
    let _ = kernel.submit(child, Slot::Sync, read.build());
    assert_eq!(state(&mut kernel), Some('S'));
}

/// How `call` of `task` ends when a signal comes while it waits, whose handler has `SA_RESTART`.
fn interrupted(kernel: &mut Kernel, task: TaskId, frame: &FrameBuilder) -> i64 {
    use system_core::wait::Slot;
    common::catch(kernel, task, signal::SIGUSR1, u64::from(signal::SA_RESTART));
    let _ = kernel.submit(task, Slot::Sync, frame.build());
    let sender = kernel.create_thread(task).expect("a live process");
    common::tgkill(kernel, sender, task.as_u32(), task, signal::SIGUSR1);
    let replies: Vec<i64> = kernel.completions().map(|reply| reply.ret).collect();
    assert_eq!(replies.len(), 1);
    replies[0]
}

#[test]
fn a_wait_for_a_message_of_a_queue_is_never_restarted() {
    let (mut kernel, user, _) = boot();
    let queue = raw(&mut kernel, user, nr::MSGGET, &[0, 0o600]);
    assert!(queue >= 0);
    let mut receive = FrameBuilder::new(nr::MSGRCV, 1);
    receive
        .arg(0, queue)
        .output(1, 8)
        .arg(2, 8)
        .arg(3, 0)
        .arg(4, 0)
        .output(5, 8);
    assert_eq!(
        interrupted(&mut kernel, user, &receive),
        errno(Errno::EINTR)
    );
    // Nor one for room in a queue that is full.
    let mut send = FrameBuilder::new(nr::MSGSND, 1);
    send.arg(0, queue)
        .arg(1, 1)
        .input(2, &[0; 1024])
        .arg(3, 1024)
        .arg(4, 0);
    for _ in 0..16 {
        assert_eq!(call(&mut kernel, user, &send).0, 0);
    }
    let child = fork(&mut kernel, user);
    assert_eq!(interrupted(&mut kernel, child, &send), errno(Errno::EINTR));
}

#[test]
fn a_wait_for_a_socket_is_restarted() {
    let (mut kernel, user, _) = boot();
    let mut pair = FrameBuilder::new(nr::SOCKETPAIR, 1);
    pair.arg(0, 1).arg(1, 1).arg(2, 0).output(3, 8);
    let (ret, fds) = call(&mut kernel, user, &pair);
    assert_eq!(ret, 0);
    let end = i64::from(i32::from_le_bytes(
        fds[..4].try_into().expect("a descriptor"),
    ));
    let mut receive = FrameBuilder::new(nr::RECVFROM, 1);
    receive.arg(0, end).output(1, 8).arg(2, 8);
    assert_eq!(
        interrupted(&mut kernel, user, &receive),
        -i64::from(signal::ERESTARTSYS)
    );
}

#[test]
fn a_parent_gives_a_forked_child_its_process_group() {
    let (mut kernel, user, _) = boot();
    let child = fork(&mut kernel, user);
    let pid = id(child);
    assert_eq!(raw(&mut kernel, user, nr::SETPGID, &[pid, pid]), 0);
    assert_eq!(raw(&mut kernel, user, nr::GETPGID, &[pid]), pid);
    assert_ne!(raw(&mut kernel, user, nr::GETPGID, &[0]), pid);
    // A child that was started with a program is not its parent's to move.
    let spawned = kernel
        .create_process(
            kernel.pid_of(user).expect("a live process"),
            ProcessImage::default(),
        )
        .expect("a live parent");
    assert_eq!(
        raw(&mut kernel, user, nr::SETPGID, &[id(spawned), id(spawned)]),
        errno(Errno::EACCES)
    );
}
