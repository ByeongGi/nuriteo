//! The superuser: a process the host starts as root, what ownership and permission bits do
//! not hold it back from, and what they still hold a regular user back from.

#![cfg(feature = "kernel")]

mod common;

use common::{call, cstr, errno, openat};
use system_core::abi::{Errno, FrameBuilder, Rlimit, Stat, at, nr, open, rlimit, signal};
use system_core::host::TestHost;
use system_core::{Kernel, Pid, ProcessImage, TaskId};

const CWD: i64 = -100;

fn boot() -> (Kernel, TaskId, TaskId) {
    let mut kernel = Kernel::new(TestHost::default());
    let user = common::first(&mut kernel);
    let root = kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true)
        .expect("init exists");
    (kernel, user, root)
}

fn path_call(kernel: &mut Kernel, task: TaskId, number: u32, path: &str, args: &[i64]) -> i64 {
    let mut frame = FrameBuilder::new(number, 1);
    frame.arg(0, CWD).input(1, &cstr(path));
    for (index, arg) in args.iter().enumerate() {
        frame.arg(index + 2, *arg);
    }
    call(kernel, task, &frame).0
}

fn stat(kernel: &mut Kernel, task: TaskId, path: &str) -> Stat {
    let mut frame = FrameBuilder::new(nr::NEWFSTATAT, 1);
    frame
        .arg(0, CWD)
        .input(1, &cstr(path))
        .output(2, Stat::SIZE)
        .arg(3, 0);
    let (ret, out) = call(kernel, task, &frame);
    assert_eq!(ret, 0, "stat {path}");
    Stat::decode(&out)
}

fn write(kernel: &mut Kernel, task: TaskId, path: &str, mode: i64) -> i64 {
    let flags = open::O_WRONLY | open::O_CREAT | open::O_TRUNC;
    let (fd, _) = call(kernel, task, &openat(path, flags, mode));
    if fd >= 0 {
        let mut close = FrameBuilder::new(nr::CLOSE, 1);
        close.arg(0, fd);
        assert_eq!(call(kernel, task, &close).0, 0);
    }
    fd.min(0)
}

fn raw(kernel: &mut Kernel, task: TaskId, number: u32, args: &[i64]) -> i64 {
    let mut frame = FrameBuilder::new(number, 1);
    for (index, arg) in args.iter().enumerate() {
        frame.arg(index, *arg);
    }
    call(kernel, task, &frame).0
}

#[test]
fn a_process_the_host_starts_as_root_is_uid_0_and_so_are_its_children() {
    let (mut kernel, user, root) = boot();
    assert_eq!(raw(&mut kernel, user, nr::GETUID, &[]), 1000);
    assert_eq!(raw(&mut kernel, root, nr::GETUID, &[]), 0);
    assert_eq!(raw(&mut kernel, root, nr::GETEGID, &[]), 0);
    let pid = kernel.pid_of(root).expect("root runs");
    let child = kernel
        .create_process(pid, ProcessImage::default())
        .expect("root runs");
    assert_eq!(raw(&mut kernel, child, nr::GETUID, &[]), 0);
}

#[test]
fn root_writes_where_the_system_keeps_its_files_and_a_user_does_not() {
    let (mut kernel, user, root) = boot();
    let denied = errno(Errno::EACCES);
    assert_eq!(
        path_call(&mut kernel, user, nr::MKDIRAT, "/usr/lib", &[0o755]),
        denied
    );
    assert_eq!(write(&mut kernel, user, "/etc/motd", 0o644), denied);
    assert_eq!(
        path_call(&mut kernel, root, nr::MKDIRAT, "/usr/lib", &[0o755]),
        0
    );
    assert_eq!(
        path_call(&mut kernel, root, nr::MKDIRAT, "/lib", &[0o755]),
        0
    );
    assert_eq!(write(&mut kernel, root, "/usr/lib/crt1.o", 0o644), 0);
    let made = stat(&mut kernel, user, "/usr/lib/crt1.o");
    assert_eq!(
        (made.st_uid, made.st_gid, made.st_mode & 0o777),
        (0, 0, 0o644)
    );
    assert_eq!(
        write(&mut kernel, user, "/usr/lib/crt1.o", 0o644),
        denied,
        "a user reads it only"
    );
}

#[test]
fn permission_bits_do_not_hold_root_back_except_from_running_what_no_one_may_run() {
    let (mut kernel, user, root) = boot();
    assert_eq!(write(&mut kernel, user, "/home/user/secret", 0o600), 0);
    assert_eq!(
        path_call(&mut kernel, user, nr::FCHMODAT, "/home/user/secret", &[0]),
        0
    );
    let read = openat("/home/user/secret", open::O_RDWR, 0);
    assert_eq!(call(&mut kernel, user, &read).0, errno(Errno::EACCES));
    assert!(
        call(&mut kernel, root, &read).0 >= 0,
        "mode 000 does not stop root"
    );
    let may = |kernel: &mut Kernel, task, mode| {
        path_call(kernel, task, nr::FACCESSAT, "/home/user/secret", &[mode])
    };
    assert_eq!(may(&mut kernel, root, 4 | 2), 0);
    assert_eq!(
        may(&mut kernel, root, 1),
        errno(Errno::EACCES),
        "no execute bit at all"
    );
    assert_eq!(
        path_call(
            &mut kernel,
            root,
            nr::FCHMODAT,
            "/home/user/secret",
            &[0o100]
        ),
        0
    );
    assert_eq!(
        may(&mut kernel, root, 1),
        0,
        "one execute bit is enough for root"
    );
}

#[test]
fn root_gives_files_away_and_changes_what_others_own() {
    let (mut kernel, user, root) = boot();
    assert_eq!(write(&mut kernel, user, "/home/user/mine", 0o644), 0);
    let chown = |kernel: &mut Kernel, task, uid: i64, gid: i64| {
        path_call(
            kernel,
            task,
            nr::FCHOWNAT,
            "/home/user/mine",
            &[uid, gid, 0],
        )
    };
    assert_eq!(
        chown(&mut kernel, user, 0, -1),
        errno(Errno::EPERM),
        "a user cannot give it away"
    );
    assert_eq!(chown(&mut kernel, root, 0, 5), 0);
    let now = stat(&mut kernel, user, "/home/user/mine");
    assert_eq!((now.st_uid, now.st_gid), (0, 5));
    let denied = errno(Errno::EPERM);
    assert_eq!(
        path_call(&mut kernel, user, nr::FCHMODAT, "/home/user/mine", &[0o600]),
        denied
    );
    assert_eq!(
        path_call(&mut kernel, root, nr::FCHMODAT, "/home/user/mine", &[0o600]),
        0
    );
    assert_eq!(chown(&mut kernel, root, 1000, 1000), 0);
    assert_eq!(
        path_call(&mut kernel, user, nr::FCHMODAT, "/home/user/mine", &[0o644]),
        0
    );
}

#[test]
fn root_removes_another_users_file_from_a_sticky_directory() {
    let (mut kernel, user, root) = boot();
    assert_eq!(write(&mut kernel, user, "/tmp/users", 0o644), 0);
    assert_eq!(write(&mut kernel, root, "/tmp/roots", 0o644), 0);
    assert_eq!(
        path_call(&mut kernel, user, nr::UNLINKAT, "/tmp/roots", &[0]),
        errno(Errno::EPERM)
    );
    assert_eq!(
        path_call(&mut kernel, root, nr::UNLINKAT, "/tmp/users", &[0]),
        0
    );
}

#[test]
fn root_signals_any_process_and_a_user_does_not_signal_roots() {
    let (mut kernel, user, root) = boot();
    let (user_pid, root_pid) = (i64::from(user.as_u32()), i64::from(root.as_u32()));
    assert_eq!(
        raw(
            &mut kernel,
            user,
            nr::KILL,
            &[root_pid, i64::from(signal::SIGTERM)]
        ),
        errno(Errno::EPERM)
    );
    assert_eq!(raw(&mut kernel, root, nr::KILL, &[user_pid, 0]), 0);
}

/// The real, effective, and saved ids `getresuid` or `getresgid` reports.
fn three(kernel: &mut Kernel, task: TaskId, number: u32) -> [u32; 3] {
    let mut frame = FrameBuilder::new(number, 1);
    frame.output(0, 4).output(1, 4).output(2, 4);
    let (ret, out) = call(kernel, task, &frame);
    assert_eq!(ret, 0);
    [0, 4, 8].map(|at| u32::from_le_bytes(out[at..at + 4].try_into().expect("four bytes")))
}

fn setgroups(kernel: &mut Kernel, task: TaskId, groups: &[u32]) -> i64 {
    let list: Vec<u8> = groups.iter().flat_map(|gid| gid.to_le_bytes()).collect();
    let mut frame = FrameBuilder::new(nr::SETGROUPS, 1);
    frame
        .arg(0, i64::try_from(groups.len()).expect("a short list"))
        .input(1, &list);
    call(kernel, task, &frame).0
}

fn groups(kernel: &mut Kernel, task: TaskId) -> Vec<u32> {
    let mut frame = FrameBuilder::new(nr::GETGROUPS, 1);
    frame.arg(0, 64).output(1, 64 * 4);
    let (count, out) = call(kernel, task, &frame);
    let count = usize::try_from(count).expect("a count");
    out.chunks_exact(4)
        .take(count)
        .map(|gid| u32::from_le_bytes(gid.try_into().expect("four bytes")))
        .collect()
}

const KEEP: i64 = -1;

#[test]
fn a_user_keeps_its_ids_and_root_drops_to_a_user_for_good() {
    let (mut kernel, user, root) = boot();
    let denied = errno(Errno::EPERM);
    assert_eq!(three(&mut kernel, user, nr::GETRESUID), [1000; 3]);
    assert_eq!(raw(&mut kernel, user, nr::SETUID, &[0]), denied);
    assert_eq!(
        raw(&mut kernel, user, nr::SETRESGID, &[KEEP, 0, KEEP]),
        denied
    );
    assert_eq!(
        raw(&mut kernel, user, nr::SETUID, &[1000]),
        0,
        "its own id is no change"
    );
    assert_eq!(
        raw(&mut kernel, user, nr::SETUID, &[KEEP]),
        errno(Errno::EINVAL)
    );
    assert_eq!(setgroups(&mut kernel, user, &[0]), denied);

    assert_eq!(setgroups(&mut kernel, root, &[1000, 27]), 0);
    assert_eq!(raw(&mut kernel, root, nr::SETGID, &[1000]), 0);
    assert_eq!(raw(&mut kernel, root, nr::SETUID, &[1000]), 0);
    assert_eq!(three(&mut kernel, root, nr::GETRESUID), [1000; 3]);
    assert_eq!(three(&mut kernel, root, nr::GETRESGID), [1000; 3]);
    assert_eq!(groups(&mut kernel, root), [1000, 27]);
    assert_eq!(
        raw(&mut kernel, root, nr::SETUID, &[0]),
        denied,
        "no way back"
    );
    assert_eq!(
        write(&mut kernel, root, "/etc/motd", 0o644),
        errno(Errno::EACCES)
    );
}

#[test]
fn root_acts_as_a_user_for_a_while_and_access_answers_for_the_real_user() {
    let (mut kernel, _, root) = boot();
    assert_eq!(
        raw(&mut kernel, root, nr::SETRESUID, &[KEEP, 1000, KEEP]),
        0
    );
    assert_eq!(three(&mut kernel, root, nr::GETRESUID), [0, 1000, 0]);
    assert_eq!(raw(&mut kernel, root, nr::GETUID, &[]), 0);
    assert_eq!(raw(&mut kernel, root, nr::GETEUID, &[]), 1000);
    assert_eq!(
        write(&mut kernel, root, "/etc/motd", 0o644),
        errno(Errno::EACCES)
    );
    assert_eq!(write(&mut kernel, root, "/tmp/as-user", 0o644), 0);
    assert_eq!(stat(&mut kernel, root, "/tmp/as-user").st_uid, 1000);
    assert_eq!(path_call(&mut kernel, root, nr::FACCESSAT, "/etc", &[2]), 0);
    let effective = i64::from(at::AT_EACCESS);
    assert_eq!(
        path_call(&mut kernel, root, nr::FACCESSAT2, "/etc", &[2, effective]),
        errno(Errno::EACCES)
    );
    assert_eq!(
        raw(&mut kernel, root, nr::SETRESUID, &[KEEP, 0, KEEP]),
        0,
        "the saved id"
    );
    assert_eq!(write(&mut kernel, root, "/etc/motd", 0o644), 0);
}

#[test]
fn swapping_real_and_effective_ids_moves_the_saved_one() {
    let (mut kernel, _, root) = boot();
    assert_eq!(raw(&mut kernel, root, nr::SETREUID, &[1000, 0]), 0);
    assert_eq!(three(&mut kernel, root, nr::GETRESUID), [1000, 0, 0]);
    assert_eq!(raw(&mut kernel, root, nr::SETREUID, &[0, 1000]), 0);
    assert_eq!(three(&mut kernel, root, nr::GETRESUID), [0, 1000, 1000]);
    assert_eq!(
        raw(&mut kernel, root, nr::SETREGID, &[KEEP, 7]),
        errno(Errno::EPERM)
    );
}

#[test]
fn a_supplementary_group_grants_what_the_group_may_do() {
    let (mut kernel, user, root) = boot();
    assert_eq!(write(&mut kernel, root, "/tmp/shared", 0o600), 0);
    assert_eq!(
        path_call(&mut kernel, root, nr::FCHMODAT, "/tmp/shared", &[0o660]),
        0
    );
    assert_eq!(
        path_call(&mut kernel, root, nr::FCHOWNAT, "/tmp/shared", &[0, 5, 0]),
        0
    );
    let open = openat("/tmp/shared", open::O_RDWR, 0);
    assert_eq!(call(&mut kernel, user, &open).0, errno(Errno::EACCES));
    assert_eq!(setgroups(&mut kernel, root, &[5]), 0);
    assert_eq!(raw(&mut kernel, root, nr::SETUID, &[1000]), 0);
    assert!(
        call(&mut kernel, root, &open).0 >= 0,
        "group 5 is one of its groups"
    );
    let too_many: Vec<u32> = (0..33).collect();
    assert_eq!(setgroups(&mut kernel, root, &too_many), errno(Errno::EPERM));
}

#[test]
fn a_process_that_became_a_user_signals_and_is_signalled_as_that_user() {
    let (mut kernel, user, root) = boot();
    let (user_pid, root_pid) = (i64::from(user.as_u32()), i64::from(root.as_u32()));
    assert_eq!(raw(&mut kernel, root, nr::SETUID, &[1000]), 0);
    assert_eq!(raw(&mut kernel, user, nr::KILL, &[root_pid, 0]), 0);
    assert_eq!(raw(&mut kernel, root, nr::KILL, &[user_pid, 0]), 0);
}

#[test]
fn more_groups_than_the_kernel_keeps_are_refused() {
    let (mut kernel, _, root) = boot();
    let too_many: Vec<u32> = (0..33).collect();
    assert_eq!(
        setgroups(&mut kernel, root, &too_many),
        errno(Errno::EINVAL)
    );
    let full: Vec<u32> = (0..32).collect();
    assert_eq!(setgroups(&mut kernel, root, &full), 0);
    assert_eq!(groups(&mut kernel, root), full);
    assert_eq!(setgroups(&mut kernel, root, &[]), 0);
    assert_eq!(groups(&mut kernel, root), Vec::<u32>::new());
}

#[test]
fn the_process_limit_stops_a_users_fork_and_not_roots() {
    let (mut kernel, user, root) = boot();
    let none = Rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    let mut bytes = [0; Rlimit::SIZE];
    none.encode(&mut bytes);
    for task in [user, root] {
        let mut limit = FrameBuilder::new(nr::SETRLIMIT, 1);
        limit
            .arg(0, i64::from(rlimit::RLIMIT_NPROC))
            .input(1, &bytes);
        assert_eq!(call(&mut kernel, task, &limit).0, 0);
    }
    assert_eq!(
        raw(&mut kernel, user, nr::NURITEO_FORK, &[0]),
        errno(Errno::EAGAIN)
    );
    assert!(raw(&mut kernel, root, nr::NURITEO_FORK, &[0]) > 0);
}

fn chroot(kernel: &mut Kernel, task: TaskId, path: &str) -> i64 {
    let mut frame = FrameBuilder::new(nr::CHROOT, 1);
    frame.input(0, &cstr(path));
    call(kernel, task, &frame).0
}

fn chdir(kernel: &mut Kernel, task: TaskId, path: &str) -> i64 {
    let mut frame = FrameBuilder::new(nr::CHDIR, 1);
    frame.input(0, &cstr(path));
    call(kernel, task, &frame).0
}

fn getcwd(kernel: &mut Kernel, task: TaskId) -> String {
    let mut frame = FrameBuilder::new(nr::GETCWD, 1);
    frame.output(0, 256).arg(1, 256);
    let (ret, out) = call(kernel, task, &frame);
    assert!(ret > 0, "getcwd");
    let len = usize::try_from(ret).expect("a length") - 1;
    String::from_utf8(out[..len].to_vec()).expect("a path")
}

fn exists(kernel: &mut Kernel, task: TaskId, path: &str) -> i64 {
    path_call(kernel, task, nr::FACCESSAT, path, &[0])
}

#[test]
fn chroot_makes_a_directory_the_root_of_a_process_and_its_children() {
    let (mut kernel, user, root) = boot();
    assert_eq!(
        path_call(&mut kernel, root, nr::MKDIRAT, "/tmp/jail", &[0o755]),
        0
    );
    assert_eq!(
        path_call(&mut kernel, root, nr::MKDIRAT, "/tmp/jail/inner", &[0o755]),
        0
    );
    assert_eq!(write(&mut kernel, root, "/tmp/jail/inside", 0o644), 0);
    assert_eq!(write(&mut kernel, root, "/tmp/outside", 0o644), 0);
    let mut link = FrameBuilder::new(nr::SYMLINKAT, 1);
    link.input(0, &cstr("/inside"))
        .arg(1, CWD)
        .input(2, &cstr("/tmp/jail/link"));
    assert_eq!(call(&mut kernel, root, &link).0, 0);

    // Only a process with CAP_SYS_CHROOT may, and only to a directory there is.
    assert_eq!(chroot(&mut kernel, user, "/tmp/jail"), errno(Errno::EPERM));
    assert_eq!(
        chroot(&mut kernel, root, "/tmp/jail/inside"),
        errno(Errno::ENOTDIR)
    );
    assert_eq!(
        chroot(&mut kernel, root, "/tmp/missing"),
        errno(Errno::ENOENT)
    );

    assert_eq!(chroot(&mut kernel, root, "/tmp/jail"), 0);
    // The working directory stayed outside, as on Linux, and names what it was.
    assert_eq!(exists(&mut kernel, root, "tmp/outside"), 0);
    assert_eq!(chdir(&mut kernel, root, "/"), 0);
    assert_eq!(getcwd(&mut kernel, root), "/");
    assert_eq!(exists(&mut kernel, root, "/inside"), 0);
    assert_eq!(
        exists(&mut kernel, root, "/tmp/outside"),
        errno(Errno::ENOENT)
    );
    // `..` does not climb out, from the root or from below it, and neither does a link.
    assert_eq!(
        exists(&mut kernel, root, "/../outside"),
        errno(Errno::ENOENT)
    );
    assert_eq!(exists(&mut kernel, root, "/inner/../../../inside"), 0);
    assert_eq!(exists(&mut kernel, root, "/link"), 0);
    assert_eq!(chdir(&mut kernel, root, "/inner"), 0);
    assert_eq!(getcwd(&mut kernel, root), "/inner");
    assert_eq!(chdir(&mut kernel, root, "../.."), 0);
    assert_eq!(getcwd(&mut kernel, root), "/");

    // A child starts where its parent is.
    let pid = raw(&mut kernel, root, nr::NURITEO_FORK, &[0]);
    let child = TaskId::main(Pid::from_raw(u32::try_from(pid).expect("a pid")));
    assert_eq!(exists(&mut kernel, child, "/inside"), 0);
    assert_eq!(
        exists(&mut kernel, child, "/tmp/outside"),
        errno(Errno::ENOENT)
    );
    // The others see what they saw.
    assert_eq!(exists(&mut kernel, user, "/tmp/outside"), 0);
    assert_eq!(exists(&mut kernel, user, "/tmp/jail/inside"), 0);
}
