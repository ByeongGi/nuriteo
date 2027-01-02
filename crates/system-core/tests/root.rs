//! The superuser: a process the host starts as root, what ownership and permission bits do
//! not hold it back from, and what they still hold a regular user back from.

#![cfg(feature = "kernel")]

mod common;

use common::{call, cstr, errno, openat};
use system_core::abi::{Errno, FrameBuilder, Rlimit, Stat, at, nr, open, rlimit, signal};
use system_core::host::TestHost;
use system_core::wait::{Slot, SysOutcome};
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
        raw(&mut kernel, user, nr::NURITEO_FORK, &[0, 0, 17]),
        errno(Errno::EAGAIN)
    );
    assert!(raw(&mut kernel, root, nr::NURITEO_FORK, &[0, 0, 17]) > 0);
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
    let pid = raw(&mut kernel, root, nr::NURITEO_FORK, &[0, 0, 17]);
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

const MS_RDONLY: i64 = 1;
const MS_REMOUNT: i64 = 32;
const MS_BIND: i64 = 4096;
const MS_PRIVATE: i64 = 1 << 18;
const MS_REC: i64 = 16384;
const MNT_DETACH: i64 = 2;

fn mount(
    kernel: &mut Kernel,
    task: TaskId,
    target: &str,
    fstype: &str,
    flags: i64,
    data: Option<&str>,
) -> i64 {
    let mut frame = FrameBuilder::new(nr::MOUNT, 1);
    frame
        .input(0, &cstr("none"))
        .input(1, &cstr(target))
        .input(2, &cstr(fstype))
        .arg(3, flags);
    if let Some(data) = data {
        frame.input(4, &cstr(data));
    }
    call(kernel, task, &frame).0
}

fn umount(kernel: &mut Kernel, task: TaskId, target: &str, flags: i64) -> i64 {
    let mut frame = FrameBuilder::new(nr::UMOUNT2, 1);
    frame.input(0, &cstr(target)).arg(1, flags);
    call(kernel, task, &frame).0
}

fn read_all(kernel: &mut Kernel, task: TaskId, path: &str) -> String {
    let (fd, _) = call(kernel, task, &openat(path, open::O_RDONLY, 0));
    assert!(fd >= 0, "open {path}: {fd}");
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, fd).output(1, 4096).arg(2, 4096);
    let (count, out) = call(kernel, task, &read);
    assert!(count >= 0);
    let mut close = FrameBuilder::new(nr::CLOSE, 1);
    close.arg(0, fd);
    assert_eq!(call(kernel, task, &close).0, 0);
    let count = usize::try_from(count).expect("a count");
    String::from_utf8(out[..count].to_vec()).expect("text")
}

#[test]
fn root_mounts_a_filesystem_in_memory_on_a_directory_and_takes_it_away() {
    let (mut kernel, user, root) = boot();
    assert_eq!(
        path_call(&mut kernel, root, nr::MKDIRAT, "/mnt", &[0o755]),
        0
    );
    assert_eq!(write(&mut kernel, root, "/mnt/under", 0o644), 0);
    let before = stat(&mut kernel, user, "/mnt");
    assert_eq!(
        mount(&mut kernel, user, "/mnt", "tmpfs", 0, None),
        errno(Errno::EPERM),
        "a user mounts nothing"
    );
    assert_eq!(
        mount(&mut kernel, root, "/mnt/under", "tmpfs", 0, None),
        errno(Errno::ENOTDIR)
    );
    assert_eq!(
        mount(&mut kernel, root, "/nowhere", "tmpfs", 0, None),
        errno(Errno::ENOENT)
    );
    assert_eq!(
        mount(&mut kernel, root, "/mnt", "btrfs", 0, None),
        errno(Errno::ENODEV)
    );
    assert_eq!(
        mount(&mut kernel, root, "/mnt", "btrfs", 0, None),
        errno(Errno::ENODEV)
    );
    assert_eq!(
        mount(&mut kernel, root, "/mnt", "tmpfs", 0, Some("colour=red")),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        mount(&mut kernel, root, "/mnt", "tmpfs", MS_BIND, None),
        errno(Errno::ENOENT),
        "a bind mount is of a directory there is"
    );
    assert_eq!(
        mount(
            &mut kernel,
            root,
            "/mnt",
            "tmpfs",
            0,
            Some("size=64m,mode=750,uid=1000,gid=5")
        ),
        0
    );
    // The directory is the new filesystem's root: its own device, mode and owner, and empty.
    let mounted = stat(&mut kernel, user, "/mnt");
    assert_ne!(mounted.st_dev, before.st_dev);
    assert_eq!(
        (mounted.st_mode & 0o7777, mounted.st_uid, mounted.st_gid),
        (0o750, 1000, 5)
    );
    assert_eq!(
        path_call(&mut kernel, user, nr::FACCESSAT, "/mnt/under", &[0]),
        errno(Errno::ENOENT),
        "what the directory had is covered"
    );
    assert_eq!(write(&mut kernel, user, "/mnt/file", 0o644), 0);
    assert!(
        read_all(&mut kernel, user, "/proc/mounts").contains("none /mnt tmpfs rw"),
        "{}",
        read_all(&mut kernel, user, "/proc/mounts")
    );
    // A remount and a change of propagation ask for nothing that is not so already.
    assert_eq!(mount(&mut kernel, root, "/mnt", "", MS_REMOUNT, None), 0);
    assert_eq!(
        mount(&mut kernel, root, "/mnt/file", "", MS_REMOUNT, None),
        errno(Errno::EINVAL),
        "not a mount"
    );
    assert_eq!(
        mount(&mut kernel, root, "/", "", MS_REC | MS_PRIVATE, None),
        0
    );

    assert_eq!(umount(&mut kernel, user, "/mnt", 0), errno(Errno::EPERM));
    assert_eq!(
        umount(&mut kernel, root, "/mnt/file", 0),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        umount(&mut kernel, root, "/tmp", 0),
        errno(Errno::EBUSY),
        "what the kernel started with stays"
    );
    // Busy while a file of it is open.
    let (fd, _) = call(&mut kernel, user, &openat("/mnt/file", open::O_RDONLY, 0));
    assert!(fd >= 0);
    assert_eq!(umount(&mut kernel, root, "/mnt", 0), errno(Errno::EBUSY));
    let mut close = FrameBuilder::new(nr::CLOSE, 1);
    close.arg(0, fd);
    assert_eq!(call(&mut kernel, user, &close).0, 0);
    // And while a file with no name is.
    let unnamed = openat("/mnt", open::O_TMPFILE | open::O_RDWR, 0o600);
    let (fd, _) = call(&mut kernel, root, &unnamed);
    assert!(fd >= 0, "{fd}");
    assert_eq!(umount(&mut kernel, root, "/mnt", 0), errno(Errno::EBUSY));
    let mut close = FrameBuilder::new(nr::CLOSE, 1);
    close.arg(0, fd);
    assert_eq!(call(&mut kernel, root, &close).0, 0);
    // And while a process is in it.
    let mut chdir = FrameBuilder::new(nr::CHDIR, 1);
    chdir.input(0, &cstr("/mnt"));
    assert_eq!(call(&mut kernel, user, &chdir).0, 0);
    assert_eq!(umount(&mut kernel, root, "/mnt", 0), errno(Errno::EBUSY));
    let mut chdir = FrameBuilder::new(nr::CHDIR, 1);
    chdir.input(0, &cstr("/"));
    assert_eq!(call(&mut kernel, user, &chdir).0, 0);
    assert_eq!(umount(&mut kernel, root, "/mnt", 0), 0);
    assert_eq!(
        path_call(&mut kernel, user, nr::FACCESSAT, "/mnt/under", &[0]),
        0,
        "what was under it is back"
    );
    assert_eq!(stat(&mut kernel, user, "/mnt").st_dev, before.st_dev);
    assert!(!read_all(&mut kernel, user, "/proc/mounts").contains(" /mnt "));
    assert_eq!(umount(&mut kernel, root, "/mnt", 0), errno(Errno::EINVAL));

    // Mounted again it is empty; detached while a file is open, the file stays readable.
    assert_eq!(mount(&mut kernel, root, "/mnt", "tmpfs", 0, None), 0);
    assert_eq!(
        path_call(&mut kernel, user, nr::FACCESSAT, "/mnt/file", &[0]),
        errno(Errno::ENOENT)
    );
    assert_eq!(stat(&mut kernel, user, "/mnt").st_mode & 0o7777, 0o1777);
    assert_eq!(write(&mut kernel, user, "/mnt/kept", 0o644), 0);
    let (fd, _) = call(&mut kernel, user, &openat("/mnt/kept", open::O_RDONLY, 0));
    assert!(fd >= 0);
    assert_eq!(umount(&mut kernel, root, "/mnt", MNT_DETACH), 0);
    assert_eq!(
        path_call(&mut kernel, user, nr::FACCESSAT, "/mnt/kept", &[0]),
        errno(Errno::ENOENT)
    );
    let mut fstat = FrameBuilder::new(nr::FSTAT, 1);
    fstat.arg(0, fd).output(1, Stat::SIZE);
    assert_eq!(call(&mut kernel, user, &fstat).0, 0);
}

/// Makes `path` an executable with `data` in it, owned and with the mode given.
fn program(kernel: &mut Kernel, root: TaskId, path: &str, data: &[u8], owner: [i64; 2], mode: i64) {
    let flags = open::O_WRONLY | open::O_CREAT | open::O_TRUNC;
    let (fd, _) = call(kernel, root, &openat(path, flags, 0o755));
    assert!(fd >= 0, "create {path}: {fd}");
    let mut put = FrameBuilder::new(nr::WRITE, 1);
    put.arg(0, fd)
        .input(1, data)
        .arg(2, i64::try_from(data.len()).expect("small"));
    assert!(call(kernel, root, &put).0 > 0);
    assert_eq!(raw(kernel, root, nr::CLOSE, &[fd]), 0);
    assert_eq!(
        path_call(kernel, root, nr::FCHOWNAT, path, &[owner[0], owner[1], 0]),
        0
    );
    assert_eq!(path_call(kernel, root, nr::FCHMODAT, path, &[mode]), 0);
}

/// Spawns `path` from `task` and returns the main thread of the child.
fn run(kernel: &mut Kernel, task: TaskId, path: &str) -> TaskId {
    let block = system_core::abi::SpawnBlock::new(&[b"program"]).encode();
    let mut frame = FrameBuilder::new(nr::NURITEO_SPAWN, 1);
    frame
        .arg(0, CWD)
        .input(1, &cstr(path))
        .input(2, &block)
        .arg(3, i64::try_from(block.len()).expect("small"));
    let pid = call(kernel, task, &frame).0;
    assert!(pid > 0, "spawn {path}: {pid}");
    TaskId::main(Pid::from_raw(u32::try_from(pid).expect("a pid")))
}

#[test]
fn a_set_user_id_program_runs_as_the_owner_of_its_file() {
    const WASM: &[u8] = b"\0asm\x01\0\0\0";
    const PR_GET_DUMPABLE: i64 = 3;
    const PR_SET_NO_NEW_PRIVS: i64 = 38;
    let (mut kernel, user, root) = boot();
    let [uid, _, _] = three(&mut kernel, user, nr::GETRESUID);
    let [gid, _, _] = three(&mut kernel, user, nr::GETRESGID);
    assert_ne!(uid, 0);

    // The owner's user id becomes the effective and the saved one; the real one stays.
    program(&mut kernel, root, "/as-root", WASM, [0, 0], 0o4755);
    let child = run(&mut kernel, user, "/as-root");
    assert_eq!(three(&mut kernel, child, nr::GETRESUID), [uid, 0, 0]);
    assert_eq!(three(&mut kernel, child, nr::GETRESGID), [gid; 3]);
    assert_eq!(
        raw(&mut kernel, child, nr::PRCTL, &[PR_GET_DUMPABLE]),
        0,
        "not for the user who started it to look into"
    );
    // It is root for what root may do, and may become root for good.
    assert_eq!(write(&mut kernel, child, "/made-by-it", 0o644), 0);
    assert_eq!(raw(&mut kernel, child, nr::SETUID, &[0]), 0);
    assert_eq!(three(&mut kernel, child, nr::GETRESUID), [0; 3]);

    // The group of a file its group can execute, and not of one it cannot.
    program(&mut kernel, root, "/as-group", WASM, [0, 50], 0o2755);
    let child = run(&mut kernel, user, "/as-group");
    assert_eq!(three(&mut kernel, child, nr::GETRESUID), [uid; 3]);
    assert_eq!(three(&mut kernel, child, nr::GETRESGID), [gid, 50, 50]);
    program(&mut kernel, root, "/no-group", WASM, [0, 50], 0o2745);
    let child = run(&mut kernel, user, "/no-group");
    assert_eq!(three(&mut kernel, child, nr::GETRESGID), [gid; 3]);

    // A script gains nothing from its own bits: the file that runs is its interpreter.
    program(
        &mut kernel,
        root,
        "/interpreter",
        b"built-in",
        [0, 0],
        0o755,
    );
    program(
        &mut kernel,
        root,
        "/script",
        b"#!/interpreter\n",
        [0, 0],
        0o4755,
    );
    let child = run(&mut kernel, user, "/script");
    assert_eq!(three(&mut kernel, child, nr::GETRESUID), [uid; 3]);

    // Nothing on a mount that is `nosuid`, as /tmp is.
    program(&mut kernel, root, "/tmp/as-root", WASM, [0, 0], 0o4755);
    let child = run(&mut kernel, user, "/tmp/as-root");
    assert_eq!(three(&mut kernel, child, nr::GETRESUID), [uid; 3]);
    assert_eq!(raw(&mut kernel, child, nr::PRCTL, &[PR_GET_DUMPABLE]), 1);

    // And nothing for a process that asked for no new privileges, or its children.
    assert_eq!(
        raw(
            &mut kernel,
            child,
            nr::PRCTL,
            &[PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0]
        ),
        0
    );
    let grandchild = run(&mut kernel, child, "/as-root");
    assert_eq!(three(&mut kernel, grandchild, nr::GETRESUID), [uid; 3]);
}

#[test]
fn a_file_gives_capabilities_to_who_runs_it_until_it_is_written() {
    const WASM: &[u8] = b"\0asm\x01\0\0\0";
    const PR_GET_DUMPABLE: i64 = 3;
    const CAP_SETUID: u32 = 7;
    const ATTRIBUTE: &str = "security.capability";
    let (mut kernel, user, root) = boot();
    let kernel = &mut kernel;
    // Revision 2, effective: what `setcap cap_setuid=ep` writes.
    let mut value = [0; 20];
    value[..4].copy_from_slice(&0x0200_0001_u32.to_le_bytes());
    value[4..8].copy_from_slice(&(1_u32 << CAP_SETUID).to_le_bytes());
    let set = |kernel: &mut Kernel, task, path: &str| {
        let mut frame = FrameBuilder::new(nr::SETXATTR, 1);
        frame
            .input(0, &cstr(path))
            .input(1, &cstr(ATTRIBUTE))
            .input(2, &value)
            .arg(3, common::len(value.len()))
            .arg(4, 0);
        call(kernel, task, &frame).0
    };
    let has = |kernel: &mut Kernel, path: &str| {
        let mut frame = FrameBuilder::new(nr::GETXATTR, 1);
        frame
            .input(0, &cstr(path))
            .input(1, &cstr(ATTRIBUTE))
            .output(2, 64)
            .arg(3, 64);
        call(kernel, user, &frame).0 >= 0
    };
    let [uid, _, _] = three(kernel, user, nr::GETRESUID);
    for path in ["/gives", "/tmp/gives", "/kept"] {
        program(kernel, root, path, WASM, [0, 0], 0o755);
        assert_eq!(set(kernel, user, path), errno(Errno::EPERM));
        assert_eq!(set(kernel, root, path), 0);
    }

    // The program is the user's, and may become anyone.
    let child = run(kernel, user, "/gives");
    assert_eq!(three(kernel, child, nr::GETRESUID), [uid; 3]);
    assert!(read_all(kernel, child, "/proc/self/status").contains("CapEff:\t0000000000000080\n"));
    assert_eq!(raw(kernel, child, nr::PRCTL, &[PR_GET_DUMPABLE]), 0);
    assert_eq!(raw(kernel, child, nr::SETUID, &[0]), 0);
    // Not from a mount that is `nosuid`, as /tmp is.
    let child = run(kernel, user, "/tmp/gives");
    assert_eq!(raw(kernel, child, nr::SETUID, &[0]), errno(Errno::EPERM));

    // Who changes the file or whose it is takes them from it.
    assert!(has(kernel, "/kept"));
    let owner = [i64::from(uid), 0, 0];
    assert_eq!(path_call(kernel, root, nr::FCHOWNAT, "/kept", &owner), 0);
    assert!(!has(kernel, "/kept"));
    assert_eq!(set(kernel, root, "/kept"), 0);
    assert_eq!(write(kernel, user, "/kept", 0o755), 0);
    assert!(!has(kernel, "/kept"));
}

#[test]
fn writing_a_file_takes_its_set_id_bits_unless_root_writes() {
    let (mut kernel, user, root) = boot();
    let [uid, _, _] = three(&mut kernel, user, nr::GETRESUID);
    let owner = [i64::from(uid), 0];
    program(&mut kernel, root, "/owned", b"first", owner, 0o6775);
    assert_eq!(stat(&mut kernel, root, "/owned").st_mode & 0o7777, 0o6775);
    let put = |kernel: &mut Kernel, task: TaskId| {
        let (fd, _) = call(kernel, task, &openat("/owned", open::O_WRONLY, 0));
        assert!(fd >= 0, "{fd}");
        let mut put = FrameBuilder::new(nr::WRITE, 1);
        put.arg(0, fd).input(1, b"again").arg(2, 5);
        assert_eq!(call(kernel, task, &put).0, 5);
        assert_eq!(raw(kernel, task, nr::CLOSE, &[fd]), 0);
    };
    put(&mut kernel, root);
    assert_eq!(
        stat(&mut kernel, root, "/owned").st_mode & 0o7777,
        0o6775,
        "root has CAP_FSETID"
    );
    put(&mut kernel, user);
    assert_eq!(stat(&mut kernel, root, "/owned").st_mode & 0o7777, 0o775);
    // Truncating does the same.
    assert_eq!(
        path_call(&mut kernel, root, nr::FCHMODAT, "/owned", &[0o4775]),
        0
    );
    let (fd, _) = call(&mut kernel, user, &openat("/owned", open::O_WRONLY, 0));
    assert_eq!(raw(&mut kernel, user, nr::FTRUNCATE, &[fd, 1]), 0);
    assert_eq!(stat(&mut kernel, root, "/owned").st_mode & 0o7777, 0o775);
}

#[test]
fn reboot_is_roots_and_ends_every_process() {
    const MAGIC: i64 = 0xfee1_dead;
    const MAGIC2: i64 = 672_274_793;
    const CAD_OFF: i64 = 0;
    const POWER_OFF: i64 = 0x4321_fedc;
    let (mut kernel, user, root) = boot();
    assert_eq!(
        raw(&mut kernel, user, nr::REBOOT, &[MAGIC, MAGIC2, POWER_OFF]),
        errno(Errno::EPERM)
    );
    assert_eq!(
        raw(&mut kernel, user, nr::REBOOT, &[1, 2, 3]),
        errno(Errno::EPERM),
        "who asks comes before what is asked"
    );
    assert_eq!(
        raw(&mut kernel, root, nr::REBOOT, &[MAGIC, 7, POWER_OFF]),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        raw(&mut kernel, root, nr::REBOOT, &[MAGIC, MAGIC2, 0x1111]),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        raw(&mut kernel, root, nr::REBOOT, &[MAGIC, MAGIC2, CAD_OFF]),
        0
    );
    assert!(kernel.pid_of(user).is_some() && kernel.pid_of(root).is_some());

    // The call that stops the machine never comes back to its caller, and nobody else is left.
    let mut frame = FrameBuilder::new(nr::REBOOT, 1);
    frame.arg(0, MAGIC).arg(1, MAGIC2).arg(2, POWER_OFF);
    let _ = kernel.submit(root, system_core::wait::Slot::Sync, frame.build());
    assert_eq!(kernel.pid_of(root), None);
    assert_eq!(kernel.pid_of(user), None);
    // The kernel's own init stays, for the host to start processes under again.
    let again = kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), false)
        .expect("init exists");
    assert!(kernel.pid_of(again).is_some());
}

/// The mount line of `target` in `/proc/mounts`: its options.
fn options(kernel: &mut Kernel, task: TaskId, target: &str) -> String {
    let mounts = read_all(kernel, task, "/proc/mounts");
    let line = mounts
        .lines()
        .find(|line| line.split(' ').nth(1) == Some(target))
        .unwrap_or_else(|| panic!("{target} in {mounts}"));
    line.split(' ').nth(3).expect("options").to_owned()
}

#[test]
fn a_read_only_mount_keeps_what_it_has() {
    const MS_NOSUID: i64 = 2;
    const MS_NOEXEC: i64 = 8;
    const ST_RDONLY: i64 = 1;
    let (mut kernel, user, root) = boot();
    for dir in ["/mnt", "/ro"] {
        assert_eq!(path_call(&mut kernel, root, nr::MKDIRAT, dir, &[0o755]), 0);
    }
    // A mount has the flags it was asked for, and no others.
    assert_eq!(mount(&mut kernel, root, "/mnt", "tmpfs", 0, None), 0);
    assert_eq!(options(&mut kernel, user, "/mnt"), "rw,relatime");
    for path in ["/mnt/file", "/mnt/open"] {
        assert_eq!(write(&mut kernel, user, path, 0o666), 0);
    }
    assert_eq!(
        path_call(&mut kernel, user, nr::MKDIRAT, "/mnt/dir", &[0o777]),
        0
    );

    // While a file of it is open for writing it does not become read-only.
    let (held, _) = call(&mut kernel, user, &openat("/mnt/open", open::O_WRONLY, 0));
    assert!(held >= 0);
    let remount = MS_REMOUNT | MS_RDONLY;
    assert_eq!(
        mount(&mut kernel, root, "/mnt", "", remount, None),
        errno(Errno::EBUSY)
    );
    assert_eq!(raw(&mut kernel, user, nr::CLOSE, &[held]), 0);
    assert_eq!(
        mount(&mut kernel, user, "/mnt", "", remount, None),
        errno(Errno::EPERM)
    );
    assert_eq!(
        mount(&mut kernel, root, "/mnt/dir", "", remount, None),
        errno(Errno::EINVAL),
        "not where a filesystem is mounted"
    );
    assert_eq!(mount(&mut kernel, root, "/mnt", "", remount, None), 0);
    assert_eq!(options(&mut kernel, user, "/mnt"), "ro,relatime");
    let mut statfs = FrameBuilder::new(nr::STATFS, 1);
    statfs.input(0, &cstr("/mnt/file")).output(1, 120);
    let (ret, out) = call(&mut kernel, user, &statfs);
    assert_eq!(ret, 0);
    let flags = i64::from_le_bytes(out[80..88].try_into().expect("eight bytes"));
    assert_eq!(flags & ST_RDONLY, ST_RDONLY, "f_flags");

    // Nothing of it changes, for root either.
    let erofs = errno(Errno::EROFS);
    for task in [user, root] {
        assert_eq!(write(&mut kernel, task, "/mnt/new", 0o644), erofs);
        assert_eq!(write(&mut kernel, task, "/mnt/file", 0o644), erofs);
        let (fd, _) = call(&mut kernel, task, &openat("/mnt/file", open::O_RDWR, 0));
        assert_eq!(fd, erofs);
        assert_eq!(
            path_call(&mut kernel, task, nr::MKDIRAT, "/mnt/more", &[0o755]),
            erofs
        );
        assert_eq!(
            path_call(&mut kernel, task, nr::UNLINKAT, "/mnt/file", &[0]),
            erofs
        );
        assert_eq!(
            path_call(
                &mut kernel,
                task,
                nr::UNLINKAT,
                "/mnt/dir",
                &[i64::from(at::AT_REMOVEDIR)]
            ),
            erofs
        );
        assert_eq!(
            path_call(&mut kernel, task, nr::FCHMODAT, "/mnt/file", &[0o600]),
            erofs
        );
        assert_eq!(
            path_call(
                &mut kernel,
                task,
                nr::FCHOWNAT,
                "/mnt/file",
                &[1000, 1000, 0]
            ),
            erofs
        );
        assert_eq!(
            path_call(&mut kernel, task, nr::UTIMENSAT, "/mnt/file", &[0, 0]),
            erofs
        );
        assert_eq!(
            path_call(&mut kernel, task, nr::FACCESSAT, "/mnt/file", &[2]),
            erofs,
            "W_OK"
        );
        let mut rename = FrameBuilder::new(nr::RENAMEAT2, 1);
        rename
            .arg(0, CWD)
            .input(1, &cstr("/mnt/file"))
            .arg(2, CWD)
            .input(3, &cstr("/mnt/renamed"))
            .arg(4, 0);
        assert_eq!(call(&mut kernel, task, &rename).0, erofs);
    }
    // It is read as before.
    let (fd, _) = call(&mut kernel, user, &openat("/mnt/file", open::O_RDONLY, 0));
    assert!(fd >= 0);
    assert_eq!(raw(&mut kernel, user, nr::CLOSE, &[fd]), 0);
    assert_eq!(
        path_call(&mut kernel, user, nr::FACCESSAT, "/mnt/file", &[4]),
        0
    );
    // What is beside it is written as before.
    assert_eq!(write(&mut kernel, user, "/tmp/beside", 0o644), 0);

    // And it is made writable again.
    assert_eq!(mount(&mut kernel, root, "/mnt", "", MS_REMOUNT, None), 0);
    assert_eq!(options(&mut kernel, user, "/mnt"), "rw,relatime");
    assert_eq!(write(&mut kernel, user, "/mnt/new", 0o644), 0);

    // A mount that starts read-only, with the other flags it was asked for.
    let asked = MS_RDONLY | MS_NOSUID | MS_NOEXEC;
    assert_eq!(mount(&mut kernel, root, "/ro", "tmpfs", asked, None), 0);
    assert_eq!(
        options(&mut kernel, user, "/ro"),
        "ro,nosuid,noexec,relatime"
    );
    assert_eq!(write(&mut kernel, root, "/ro/file", 0o644), erofs);
}

#[test]
fn a_noexec_mount_runs_no_program_and_a_nosuid_mount_gives_no_id() {
    const WASM: &[u8] = b"\0asm\x01\0\0\0";
    const MS_NOSUID: i64 = 2;
    const MS_NOEXEC: i64 = 8;
    let (mut kernel, user, root) = boot();
    let uid = u32::try_from(raw(&mut kernel, user, nr::GETUID, &[])).expect("a uid");
    assert_eq!(
        path_call(&mut kernel, root, nr::MKDIRAT, "/mnt", &[0o755]),
        0
    );
    // A tmpfs mounted with no flags lets a set-user-ID program be one.
    assert_eq!(mount(&mut kernel, root, "/mnt", "tmpfs", 0, None), 0);
    program(&mut kernel, root, "/mnt/as-root", WASM, [0, 0], 0o4755);
    let child = run(&mut kernel, user, "/mnt/as-root");
    assert_eq!(three(&mut kernel, child, nr::GETRESUID), [uid, 0, 0]);
    // Remounted nosuid, it does not.
    let remount = MS_REMOUNT | MS_NOSUID;
    assert_eq!(mount(&mut kernel, root, "/mnt", "", remount, None), 0);
    let child = run(&mut kernel, user, "/mnt/as-root");
    assert_eq!(three(&mut kernel, child, nr::GETRESUID), [uid; 3]);
    // Remounted noexec, nothing of it runs.
    let remount = MS_REMOUNT | MS_NOEXEC;
    assert_eq!(mount(&mut kernel, root, "/mnt", "", remount, None), 0);
    let block = system_core::abi::SpawnBlock::new(&[b"program"]).encode();
    let mut spawn = FrameBuilder::new(nr::NURITEO_SPAWN, 1);
    spawn
        .arg(0, CWD)
        .input(1, &cstr("/mnt/as-root"))
        .input(2, &block)
        .arg(3, i64::try_from(block.len()).expect("small"));
    assert_eq!(call(&mut kernel, user, &spawn).0, errno(Errno::EACCES));
}

fn mount_from(kernel: &mut Kernel, task: TaskId, source: &str, target: &str, flags: i64) -> i64 {
    let mut frame = FrameBuilder::new(nr::MOUNT, 1);
    frame
        .input(0, &cstr(source))
        .input(1, &cstr(target))
        .arg(3, flags);
    call(kernel, task, &frame).0
}

fn mkdir(kernel: &mut Kernel, task: TaskId, path: &str) {
    assert_eq!(
        path_call(kernel, task, nr::MKDIRAT, path, &[0o755]),
        0,
        "{path}"
    );
}

fn put(kernel: &mut Kernel, task: TaskId, path: &str, text: &str) -> i64 {
    let flags = open::O_WRONLY | open::O_CREAT | open::O_APPEND;
    let (fd, _) = call(kernel, task, &openat(path, flags, 0o644));
    if fd < 0 {
        return fd;
    }
    let mut frame = FrameBuilder::new(nr::WRITE, 1);
    frame
        .arg(0, fd)
        .input(1, text.as_bytes())
        .arg(2, i64::try_from(text.len()).expect("short"));
    let written = call(kernel, task, &frame).0;
    assert_eq!(raw(kernel, task, nr::CLOSE, &[fd]), 0);
    written
}

#[test]
fn a_bind_mount_shows_a_directory_in_a_second_place() {
    const MS_REC: i64 = 16384;
    const MS_MOVE: i64 = 8192;
    let (mut kernel, user, root) = boot();
    let kernel = &mut kernel;
    for dir in [
        "/tmp/src",
        "/tmp/src/sub",
        "/tmp/src/sub/deep",
        "/tmp/dst",
        "/tmp/other",
    ] {
        mkdir(kernel, root, dir);
    }
    assert_eq!(put(kernel, root, "/tmp/src/sub/file", "one"), 3);

    // Who may, and of what.
    assert_eq!(
        mount_from(kernel, user, "/tmp/src", "/tmp/dst", MS_BIND),
        errno(Errno::EPERM)
    );
    assert_eq!(
        mount_from(kernel, root, "/tmp/none", "/tmp/dst", MS_BIND),
        errno(Errno::ENOENT)
    );
    assert_eq!(
        mount_from(kernel, root, "/tmp/src/sub/file", "/tmp/dst", MS_BIND),
        errno(Errno::ENOTDIR)
    );
    assert_eq!(
        mount_from(kernel, root, "/proc/self", "/tmp/dst", MS_BIND),
        0,
        "a part of /proc as of any filesystem"
    );
    assert_eq!(exists(kernel, user, "/tmp/dst/status"), 0);
    assert_eq!(umount(kernel, root, "/tmp/dst", 0), 0);

    // A directory below the root of its filesystem, in a second place: one file, two names.
    assert_eq!(
        mount_from(kernel, root, "/tmp/src/sub", "/tmp/dst", MS_BIND),
        0
    );
    assert_eq!(read_all(kernel, user, "/tmp/dst/file"), "one");
    assert_eq!(put(kernel, root, "/tmp/dst/file", "two"), 3);
    assert_eq!(read_all(kernel, user, "/tmp/src/sub/file"), "onetwo");
    let (there, here) = (
        stat(kernel, user, "/tmp/src/sub/file"),
        stat(kernel, user, "/tmp/dst/file"),
    );
    assert_eq!((there.st_dev, there.st_ino), (here.st_dev, here.st_ino));
    assert_eq!(put(kernel, root, "/tmp/src/sub/made", "x"), 1);
    assert_eq!(exists(kernel, user, "/tmp/dst/made"), 0);

    // The path is the one walked: up from the mount is the directory it is on.
    assert_eq!(chdir(kernel, user, "/tmp/dst/deep"), 0);
    assert_eq!(getcwd(kernel, user), "/tmp/dst/deep");
    assert_eq!(chdir(kernel, user, "../.."), 0);
    assert_eq!(getcwd(kernel, user), "/tmp");
    assert_eq!(chdir(kernel, user, "/"), 0);
    assert!(read_all(kernel, user, "/proc/mounts").contains(" /tmp/dst tmpfs rw"));

    // Two mounts are two filesystems to a rename and a link, though the files are one.
    let mut rename = FrameBuilder::new(nr::RENAMEAT2, 1);
    rename
        .arg(0, CWD)
        .input(1, &cstr("/tmp/src/sub/made"))
        .arg(2, CWD)
        .input(3, &cstr("/tmp/dst/moved"))
        .arg(4, 0);
    assert_eq!(call(kernel, root, &rename).0, errno(Errno::EXDEV));

    // The flags are the mount's: read-only here, and written there.
    let remount = MS_REMOUNT | MS_BIND | MS_RDONLY;
    assert_eq!(mount(kernel, root, "/tmp/dst", "none", remount, None), 0);
    assert_eq!(
        put(kernel, root, "/tmp/dst/file", "no"),
        errno(Errno::EROFS)
    );
    assert_eq!(put(kernel, root, "/tmp/src/sub/file", "!"), 1);
    assert_eq!(read_all(kernel, user, "/tmp/dst/file"), "onetwo!");

    // A lock taken by one name holds by the other.
    let (first, _) = call(
        kernel,
        root,
        &openat("/tmp/src/sub/file", open::O_RDONLY, 0),
    );
    let (second, _) = call(kernel, user, &openat("/tmp/dst/file", open::O_RDONLY, 0));
    assert_eq!(raw(kernel, root, nr::FLOCK, &[first, 2]), 0);
    assert_eq!(
        raw(kernel, user, nr::FLOCK, &[second, 2 | 4]),
        errno(Errno::EAGAIN)
    );
    assert_eq!(raw(kernel, root, nr::CLOSE, &[first]), 0);
    assert_eq!(raw(kernel, user, nr::FLOCK, &[second, 2 | 4]), 0);

    // A watch on the directory by one name sees what is made by the other.
    let watch = raw(kernel, user, nr::INOTIFY_INIT1, &[0o4000]);
    let mut add = FrameBuilder::new(nr::INOTIFY_ADD_WATCH, 1);
    add.arg(0, watch).input(1, &cstr("/tmp/dst")).arg(2, 0x100);
    assert_eq!(call(kernel, user, &add).0, 1);
    assert_eq!(put(kernel, root, "/tmp/src/sub/seen", "x"), 1);
    let mut event = FrameBuilder::new(nr::READ, 1);
    event.arg(0, watch).output(1, 64).arg(2, 64);
    let (count, out) = call(kernel, user, &event);
    assert!(count >= 20, "an event: {count}");
    assert_eq!(&out[16..20], b"seen");
    assert_eq!(raw(kernel, user, nr::CLOSE, &[watch]), 0);

    // In use it stays, and so does what it is a mount of.
    assert_eq!(umount(kernel, root, "/tmp/dst", 0), errno(Errno::EBUSY));
    assert_eq!(raw(kernel, user, nr::CLOSE, &[second]), 0);

    // The mount moves, and goes; the directory it was of is as it was.
    assert_eq!(
        mount_from(kernel, root, "/tmp/dst", "/tmp/other", MS_MOVE),
        0
    );
    assert_eq!(exists(kernel, user, "/tmp/dst/file"), errno(Errno::ENOENT));
    assert_eq!(read_all(kernel, user, "/tmp/other/file"), "onetwo!");
    assert_eq!(umount(kernel, root, "/tmp/other", 0), 0);
    assert_eq!(
        exists(kernel, user, "/tmp/other/file"),
        errno(Errno::ENOENT)
    );
    assert_eq!(read_all(kernel, user, "/tmp/src/sub/file"), "onetwo!");

    // With MS_REC, what is mounted below comes too; without, the directory under it shows.
    assert_eq!(
        mount(kernel, root, "/tmp/src/sub/deep", "tmpfs", 0, None),
        0
    );
    assert_eq!(put(kernel, root, "/tmp/src/sub/deep/inner", "in"), 2);
    assert_eq!(mount_from(kernel, root, "/tmp/src", "/tmp/dst", MS_BIND), 0);
    assert_eq!(exists(kernel, user, "/tmp/dst/sub/file"), 0);
    assert_eq!(
        exists(kernel, user, "/tmp/dst/sub/deep/inner"),
        errno(Errno::ENOENT)
    );
    assert_eq!(
        umount(kernel, root, "/tmp/src/sub/deep", 0),
        0,
        "a bind of the filesystem above does not hold the one below"
    );
    assert_eq!(
        mount(kernel, root, "/tmp/src/sub/deep", "tmpfs", 0, None),
        0
    );
    assert_eq!(put(kernel, root, "/tmp/src/sub/deep/inner", "in"), 2);
    assert_eq!(umount(kernel, root, "/tmp/dst", 0), 0);
    assert_eq!(
        mount_from(kernel, root, "/tmp/src", "/tmp/dst", MS_BIND | MS_REC),
        0
    );
    assert_eq!(read_all(kernel, user, "/tmp/dst/sub/deep/inner"), "in");
    // Taken away from one place, it is still in the other, with its files.
    assert_eq!(umount(kernel, root, "/tmp/src/sub/deep", 0), 0);
    assert_eq!(
        exists(kernel, user, "/tmp/src/sub/deep/inner"),
        errno(Errno::ENOENT)
    );
    assert_eq!(read_all(kernel, user, "/tmp/dst/sub/deep/inner"), "in");
    assert_eq!(umount(kernel, root, "/tmp/dst", 0), errno(Errno::EBUSY));
    assert_eq!(umount(kernel, root, "/tmp/dst/sub/deep", 0), 0);
    assert_eq!(umount(kernel, root, "/tmp/dst", 0), 0);
}

#[test]
fn proc_sys_and_the_devices_are_mounted_in_a_second_place_for_a_new_root() {
    let (mut kernel, user, root) = boot();
    let kernel = &mut kernel;
    for dir in [
        "/tmp/new",
        "/tmp/new/proc",
        "/tmp/new/sys",
        "/tmp/new/dev",
        "/tmp/new/pts",
    ] {
        mkdir(kernel, root, dir);
    }
    assert_eq!(
        mount(kernel, user, "/tmp/new/proc", "proc", 0, None),
        errno(Errno::EPERM)
    );
    assert_eq!(mount(kernel, root, "/tmp/new/proc", "proc", 0, None), 0);
    assert_eq!(mount(kernel, root, "/tmp/new/sys", "sysfs", 0, None), 0);
    assert_eq!(mount(kernel, root, "/tmp/new/dev", "devtmpfs", 0, None), 0);
    let options = Some("gid=5,mode=620,ptmxmode=666");
    assert_eq!(mount(kernel, root, "/tmp/new/pts", "devpts", 0, options), 0);
    assert_eq!(
        mount(kernel, root, "/proc", "proc", 0, None),
        0,
        "on itself, as `unshare --mount-proc` asks"
    );

    // The same files, by the new names.
    assert_eq!(
        read_all(kernel, user, "/tmp/new/proc/version"),
        read_all(kernel, user, "/proc/version")
    );
    assert_eq!(exists(kernel, user, "/tmp/new/sys/devices/system/cpu"), 0);
    let (there, here) = (
        stat(kernel, user, "/dev/null"),
        stat(kernel, user, "/tmp/new/dev/null"),
    );
    assert_eq!(
        (there.st_dev, there.st_ino, there.st_rdev),
        (here.st_dev, here.st_ino, here.st_rdev)
    );
    assert_eq!(put(kernel, user, "/tmp/new/dev/null", "gone"), 4);
    let mounts = read_all(kernel, user, "/proc/mounts");
    for line in [
        "proc /proc proc",
        "none /tmp/new/proc proc",
        "none /tmp/new/sys sysfs",
    ] {
        assert!(mounts.contains(line), "{line} in {mounts}");
    }

    // From outside, up from the second place is the directory it is on.
    assert_eq!(chdir(kernel, user, "/tmp/new/proc/self/.."), 0);
    assert_eq!(exists(kernel, user, "../proc/version"), 0);
    assert_eq!(chdir(kernel, user, "/"), 0);

    // A process whose root is the new one has its /proc there, and does not leave by it.
    let inside = kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true)
        .expect("init exists");
    assert_eq!(chroot(kernel, inside, "/tmp/new"), 0);
    assert_eq!(chdir(kernel, inside, "/proc/self"), 0);
    assert!(getcwd(kernel, inside).starts_with("/proc/"));
    assert_eq!(chdir(kernel, inside, "../.."), 0);
    assert_eq!(getcwd(kernel, inside), "/");
    let seen = read_all(kernel, inside, "/proc/mounts");
    assert!(seen.contains("none /proc proc") && seen.contains("none /dev devtmpfs"));
    assert_eq!(seen.matches(" /proc ").count(), 1, "{seen}");
    assert!(!seen.contains("/tmp"), "{seen}");
    assert_eq!(exists(kernel, inside, "tmp"), errno(Errno::ENOENT));
    assert_eq!(exists(kernel, inside, "/dev/null"), 0);
    assert_eq!(chdir(kernel, inside, "/"), 0);

    // Each is taken away from where it was put, and the first stays.
    for at in [
        "/tmp/new/proc",
        "/tmp/new/sys",
        "/tmp/new/dev",
        "/tmp/new/pts",
    ] {
        assert_eq!(umount(kernel, root, at, 0), 0, "{at}");
    }
    assert_eq!(
        exists(kernel, user, "/tmp/new/proc/version"),
        errno(Errno::ENOENT)
    );
    assert_eq!(exists(kernel, user, "/proc/version"), 0);
    assert_eq!(exists(kernel, user, "/dev/null"), 0);
    assert_eq!(umount(kernel, root, "/proc", 0), 0);
    assert_eq!(exists(kernel, user, "/proc/version"), 0);
    assert_eq!(umount(kernel, root, "/proc", 0), errno(Errno::EBUSY));
}

const CLONE_NEWNS: i64 = 0x2_0000;

fn link_of(kernel: &mut Kernel, task: TaskId, path: &str) -> String {
    let mut frame = FrameBuilder::new(nr::READLINKAT, 1);
    frame
        .arg(0, CWD)
        .input(1, &cstr(path))
        .output(2, 128)
        .arg(3, 128);
    let (count, out) = call(kernel, task, &frame);
    assert!(count > 0, "readlink {path}: {count}");
    String::from_utf8(out[..usize::try_from(count).expect("a count")].to_vec()).expect("text")
}

fn root_process(kernel: &mut Kernel) -> TaskId {
    kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true)
        .expect("init exists")
}

#[test]
fn a_mount_namespace_has_mounts_of_its_own() {
    let (mut kernel, user, root) = boot();
    let kernel = &mut kernel;
    for dir in ["/tmp/shared", "/tmp/mine", "/tmp/theirs"] {
        mkdir(kernel, root, dir);
    }
    assert_eq!(mount(kernel, root, "/tmp/shared", "tmpfs", 0, None), 0);
    assert_eq!(put(kernel, root, "/tmp/shared/file", "one"), 3);
    assert_eq!(
        raw(kernel, user, nr::UNSHARE, &[CLONE_NEWNS]),
        errno(Errno::EPERM)
    );

    let apart = root_process(kernel);
    assert_eq!(chdir(kernel, apart, "/tmp/shared"), 0);
    let before = link_of(kernel, apart, "/proc/self/ns/mnt");
    assert_eq!(before, "mnt:[4026531841]");
    assert_eq!(raw(kernel, apart, nr::UNSHARE, &[CLONE_NEWNS]), 0);
    let after = link_of(kernel, apart, "/proc/self/ns/mnt");
    assert_ne!(after, before);
    assert_eq!(link_of(kernel, root, "/proc/self/ns/mnt"), before);

    // It starts with what was mounted, and is where it was; the files are the same files.
    assert_eq!(getcwd(kernel, apart), "/tmp/shared");
    assert_eq!(read_all(kernel, apart, "file"), "one");
    assert_eq!(put(kernel, apart, "/tmp/shared/file", "two"), 3);
    assert_eq!(read_all(kernel, root, "/tmp/shared/file"), "onetwo");
    assert_eq!(
        read_all(kernel, apart, "/proc/version"),
        read_all(kernel, root, "/proc/version")
    );
    assert_eq!(exists(kernel, apart, "/dev/null"), 0);
    assert_eq!(chdir(kernel, apart, "/"), 0);

    // What is mounted in one is not in the other.
    assert_eq!(mount(kernel, apart, "/tmp/mine", "tmpfs", 0, None), 0);
    assert_eq!(put(kernel, apart, "/tmp/mine/inside", "x"), 1);
    assert_eq!(
        exists(kernel, root, "/tmp/mine/inside"),
        errno(Errno::ENOENT)
    );
    assert_eq!(mount(kernel, root, "/tmp/theirs", "tmpfs", 0, None), 0);
    assert_eq!(put(kernel, root, "/tmp/theirs/outside", "x"), 1);
    assert_eq!(
        exists(kernel, apart, "/tmp/theirs/outside"),
        errno(Errno::ENOENT)
    );
    let (seen, outside) = (
        read_all(kernel, apart, "/proc/mounts"),
        read_all(kernel, root, "/proc/mounts"),
    );
    assert!(
        seen.contains(" /tmp/mine ") && !seen.contains(" /tmp/theirs "),
        "{seen}"
    );
    assert!(
        outside.contains(" /tmp/theirs ") && !outside.contains(" /tmp/mine "),
        "{outside}"
    );
    assert!(
        seen.contains(" / ") && seen.contains("proc /proc proc"),
        "{seen}"
    );

    // And what is taken away in one stays in the other: even what the kernel started with.
    assert_eq!(umount(kernel, apart, "/tmp/shared", 0), 0);
    assert_eq!(
        exists(kernel, apart, "/tmp/shared/file"),
        errno(Errno::ENOENT)
    );
    assert_eq!(read_all(kernel, root, "/tmp/shared/file"), "onetwo");
    assert_eq!(umount(kernel, apart, "/proc", 0), 0);
    assert_eq!(exists(kernel, root, "/proc/version"), 0);

    // A child is in its parent's; another process goes in by the file of it.
    let child = kernel
        .create_process_as(
            kernel.pid_of(apart).expect("a process"),
            ProcessImage::default(),
            true,
        )
        .expect("the parent exists");
    assert_eq!(exists(kernel, child, "/tmp/mine/inside"), 0);
    let joiner = root_process(kernel);
    let path = format!("/proc/{}/ns/mnt", pid_number(kernel, child));
    let (fd, _) = call(kernel, joiner, &openat(&path, open::O_RDONLY, 0));
    assert!(fd >= 0, "open {path}: {fd}");
    assert_eq!(chdir(kernel, joiner, "/tmp"), 0);
    assert_eq!(raw(kernel, joiner, nr::SETNS, &[fd, CLONE_NEWNS]), 0);
    assert_eq!(getcwd(kernel, joiner), "/");
    assert_eq!(exists(kernel, joiner, "/tmp/mine/inside"), 0);
    // This namespace has no /proc any more; from outside, the two are seen in the same one.
    assert_eq!(exists(kernel, joiner, "/proc/self"), errno(Errno::ENOENT));
    let path = format!("/proc/{}/ns/mnt", pid_number(kernel, joiner));
    assert_eq!(link_of(kernel, root, &path), after);

    // The processes of the namespace end, and its mounts with them; outside is as it was.
    for task in [joiner, child, apart] {
        let mut exit = FrameBuilder::new(nr::EXIT_GROUP, 1);
        exit.arg(0, 0);
        let _ = kernel.submit(task, system_core::wait::Slot::Sync, exit.build());
    }
    assert_eq!(read_all(kernel, root, "/tmp/shared/file"), "onetwo");
    assert_eq!(umount(kernel, root, "/tmp/shared", 0), 0);
    assert_eq!(umount(kernel, root, "/tmp/theirs", 0), 0);
    assert_eq!(mount(kernel, root, "/tmp/mine", "tmpfs", 0, None), 0);
    assert_eq!(
        exists(kernel, root, "/tmp/mine/inside"),
        errno(Errno::ENOENT)
    );
}

fn pid_number(kernel: &mut Kernel, task: TaskId) -> i64 {
    raw(kernel, task, nr::GETPID, &[])
}

fn pivot(kernel: &mut Kernel, task: TaskId, new_root: &str, put_old: &str) -> i64 {
    let mut frame = FrameBuilder::new(nr::PIVOT_ROOT, 1);
    frame.input(0, &cstr(new_root)).input(1, &cstr(put_old));
    call(kernel, task, &frame).0
}

#[test]
fn pivot_root_makes_a_mount_the_root_of_a_mount_namespace() {
    const MS_BIND: i64 = 4096;
    const MNT_DETACH: i64 = 2;
    let (mut kernel, user, root) = boot();
    let kernel = &mut kernel;
    for dir in ["/tmp/new", "/tmp/new/old", "/tmp/new/proc", "/tmp/plain"] {
        mkdir(kernel, root, dir);
    }
    assert_eq!(put(kernel, root, "/tmp/new/here", "new"), 3);
    assert_eq!(
        pivot(kernel, user, "/tmp/new", "/tmp/new/old"),
        errno(Errno::EPERM)
    );
    assert_eq!(
        pivot(kernel, root, "/tmp", "/tmp/new"),
        errno(Errno::EINVAL),
        "the namespace there is from boot keeps its root"
    );

    let apart = root_process(kernel);
    assert_eq!(raw(kernel, apart, nr::UNSHARE, &[CLONE_NEWNS]), 0);
    let child = kernel
        .create_process_as(
            kernel.pid_of(apart).expect("a process"),
            ProcessImage::default(),
            true,
        )
        .expect("the parent exists");
    assert_eq!(
        pivot(kernel, apart, "/tmp/new", "/tmp/new/old"),
        errno(Errno::EINVAL),
        "a directory that is no mount"
    );
    assert_eq!(
        mount_from(kernel, apart, "/tmp/new", "/tmp/new", MS_BIND),
        0
    );
    assert_eq!(
        pivot(kernel, apart, "/tmp/new", "/tmp/plain"),
        errno(Errno::EINVAL),
        "the old root goes under the new one"
    );
    assert_eq!(
        pivot(kernel, apart, "/tmp/new/none", "/tmp/new/old"),
        errno(Errno::ENOENT)
    );
    assert_eq!(pivot(kernel, apart, "/tmp/new", "/tmp/new/old"), 0);

    // The mount is the root, for every process of the namespace that had the old one; the
    // old root is where it was put, with what was mounted in it.
    for task in [apart, child] {
        assert_eq!(getcwd(kernel, task), "/");
        assert_eq!(read_all(kernel, task, "/here"), "new");
        assert_eq!(exists(kernel, task, "/tmp"), errno(Errno::ENOENT));
        assert_eq!(read_all(kernel, task, "/old/tmp/new/here"), "new");
        assert_eq!(exists(kernel, task, "/old/dev/null"), 0);
    }
    assert_eq!(chdir(kernel, apart, "/old/.."), 0);
    assert_eq!(getcwd(kernel, apart), "/");
    assert_eq!(chdir(kernel, apart, ".."), 0);
    assert_eq!(exists(kernel, apart, "here"), 0);
    assert_eq!(mount(kernel, apart, "/proc", "proc", 0, None), 0);
    let seen = read_all(kernel, apart, "/proc/mounts");
    assert!(
        seen.contains(" / ") && seen.contains(" /old ") && seen.contains(" /old/tmp "),
        "{seen}"
    );

    // The old root is let go with all that is in it, and nothing leads out any more.
    assert_eq!(umount(kernel, apart, "/old", MNT_DETACH), 0);
    assert_eq!(exists(kernel, apart, "/old/tmp"), errno(Errno::ENOENT));
    let seen = read_all(kernel, apart, "/proc/mounts");
    assert!(!seen.contains("/old"), "{seen}");
    assert_eq!(exists(kernel, child, "/here"), 0);

    // Outside, nothing changed.
    assert_eq!(read_all(kernel, user, "/tmp/new/here"), "new");
    assert_eq!(exists(kernel, user, "/tmp/plain"), 0);
}

/// What systemd and crun do, who want no directory for the old root: it is put on top of the new
/// one, and taken away through the working directory, which is below it.
#[test]
fn the_old_root_is_put_on_the_new_one_and_taken_away() {
    const MS_BIND: i64 = 4096;
    const MNT_DETACH: i64 = 2;
    let (mut kernel, _, _) = boot();
    let kernel = &mut kernel;
    let apart = root_process(kernel);
    mkdir(kernel, apart, "/tmp/new");
    assert_eq!(put(kernel, apart, "/tmp/new/here", "new"), 3);
    assert_eq!(raw(kernel, apart, nr::UNSHARE, &[CLONE_NEWNS]), 0);
    assert_eq!(
        mount_from(kernel, apart, "/tmp/new", "/tmp/new", MS_BIND),
        0
    );
    assert_eq!(chdir(kernel, apart, "/tmp/new"), 0);
    assert_eq!(pivot(kernel, apart, ".", "."), 0);
    assert_eq!(umount(kernel, apart, ".", MNT_DETACH), 0);
    assert_eq!(read_all(kernel, apart, "/here"), "new");
    assert_eq!(exists(kernel, apart, "/tmp"), errno(Errno::ENOENT));
    let seen = read_all(kernel, apart, "here");
    assert_eq!(seen, "new");
}

fn rmdir(kernel: &mut Kernel, task: TaskId, path: &str) -> i64 {
    path_call(
        kernel,
        task,
        nr::UNLINKAT,
        path,
        &[i64::from(at::AT_REMOVEDIR)],
    )
}

/// Writes a setting to a file that is there, as `echo value > file` does.
fn set(kernel: &mut Kernel, task: TaskId, path: &str, text: &str) -> i64 {
    let (fd, _) = call(
        kernel,
        task,
        &openat(path, open::O_WRONLY | open::O_TRUNC, 0),
    );
    if fd < 0 {
        return fd;
    }
    let mut frame = FrameBuilder::new(nr::WRITE, 1);
    frame
        .arg(0, fd)
        .input(1, text.as_bytes())
        .arg(2, i64::try_from(text.len()).expect("short"));
    let written = call(kernel, task, &frame).0;
    assert_eq!(raw(kernel, task, nr::CLOSE, &[fd]), 0);
    written
}

#[test]
fn control_groups_are_directories_under_sys_fs_cgroup() {
    const CG: &str = "/sys/fs/cgroup";
    let (mut kernel, user, root) = boot();
    let kernel = &mut kernel;
    let me = pid_number(kernel, root);

    // The tree is there from boot, and every process starts at its root.
    assert_eq!(read_all(kernel, user, "/proc/self/cgroup"), "0::/\n");
    assert_eq!(
        read_all(kernel, user, "/sys/fs/cgroup/cgroup.controllers"),
        "cpu memory pids\n"
    );
    assert!(read_all(kernel, user, "/sys/fs/cgroup/cgroup.procs").contains(&format!("{me}\n")));
    assert_eq!(
        exists(kernel, user, "/sys/fs/cgroup/pids.max"),
        errno(Errno::ENOENT)
    );
    assert!(read_all(kernel, user, "/proc/mounts").contains("cgroup2 /sys/fs/cgroup cgroup2 "));
    assert_eq!(
        mount(kernel, root, CG, "cgroup2", 0, None),
        errno(Errno::EBUSY),
        "it is there"
    );
    let mut statfs = FrameBuilder::new(nr::STATFS, 1);
    statfs.input(0, &cstr(CG)).output(1, 120);
    let (ret, out) = call(kernel, user, &statfs);
    assert_eq!(ret, 0);
    assert_eq!(&out[..8], &0x6367_7270_i64.to_le_bytes());

    // A group is made with mkdir, by who may; it has the files of a group.
    assert_eq!(
        path_call(kernel, user, nr::MKDIRAT, "/sys/fs/cgroup/job", &[0o755]),
        errno(Errno::EACCES)
    );
    mkdir(kernel, root, "/sys/fs/cgroup/job");
    assert_eq!(
        path_call(kernel, root, nr::MKDIRAT, "/sys/fs/cgroup/job", &[0o755]),
        errno(Errno::EEXIST)
    );
    mkdir(kernel, root, "/sys/fs/cgroup/job/inner");
    assert_eq!(
        read_all(kernel, user, "/sys/fs/cgroup/job/cgroup.controllers"),
        "\n"
    );
    assert_eq!(
        set(
            kernel,
            root,
            "/sys/fs/cgroup/cgroup.subtree_control",
            "+pids +memory +cpu"
        ),
        18
    );
    assert_eq!(
        read_all(kernel, user, "/sys/fs/cgroup/job/pids.max"),
        "max\n"
    );
    assert_eq!(
        read_all(kernel, user, "/sys/fs/cgroup/job/cpu.max"),
        "max 100000\n"
    );
    assert_eq!(
        read_all(kernel, user, "/sys/fs/cgroup/job/cgroup.events"),
        "populated 0\nfrozen 0\n"
    );
    assert_eq!(
        read_all(kernel, user, "/sys/fs/cgroup/job/cgroup.controllers"),
        "cpu memory pids\n"
    );
    assert_eq!(chdir(kernel, user, "/sys/fs/cgroup/job/inner"), 0);
    assert_eq!(getcwd(kernel, user), "/sys/fs/cgroup/job/inner");
    assert_eq!(chdir(kernel, user, "../.."), 0);
    assert_eq!(getcwd(kernel, user), CG);
    assert_eq!(chdir(kernel, user, "/"), 0);

    // A process moves by its pid written to cgroup.procs, and its children start there.
    assert_eq!(
        set(kernel, user, "/sys/fs/cgroup/job/cgroup.procs", "0"),
        errno(Errno::EACCES)
    );
    assert_eq!(
        set(kernel, root, "/sys/fs/cgroup/job/cgroup.procs", "999999"),
        errno(Errno::ESRCH)
    );
    assert_eq!(
        set(kernel, root, "/sys/fs/cgroup/job/cgroup.procs", "0\n"),
        2
    );
    assert_eq!(read_all(kernel, root, "/proc/self/cgroup"), "0::/job\n");
    assert_eq!(
        read_all(kernel, user, "/sys/fs/cgroup/job/cgroup.procs"),
        format!("{me}\n")
    );
    assert_eq!(
        read_all(kernel, user, "/sys/fs/cgroup/job/cgroup.events"),
        "populated 1\nfrozen 0\n"
    );
    assert_eq!(
        read_all(kernel, user, "/sys/fs/cgroup/job/pids.current"),
        "1\n"
    );
    assert!(!read_all(kernel, user, "/sys/fs/cgroup/cgroup.procs").contains(&format!("{me}\n")));
    let pid = raw(kernel, root, nr::NURITEO_FORK, &[0, 0, 17]);
    let child = TaskId::main(Pid::from_raw(u32::try_from(pid).expect("a pid")));
    assert_eq!(read_all(kernel, child, "/proc/self/cgroup"), "0::/job\n");
    assert_eq!(
        read_all(kernel, user, "/sys/fs/cgroup/job/pids.current"),
        "2\n"
    );

    // The limit on tasks holds root back, in the group and from above it.
    assert_eq!(
        set(kernel, root, "/sys/fs/cgroup/job/pids.max", "two"),
        errno(Errno::EINVAL)
    );
    assert_eq!(set(kernel, root, "/sys/fs/cgroup/job/pids.max", "2\n"), 2);
    assert_eq!(read_all(kernel, user, "/sys/fs/cgroup/job/pids.max"), "2\n");
    assert_eq!(
        raw(kernel, root, nr::NURITEO_FORK, &[0, 0, 17]),
        errno(Errno::EAGAIN)
    );
    assert_eq!(
        set(kernel, child, "/sys/fs/cgroup/job/inner/cgroup.procs", "0"),
        1
    );
    assert_eq!(
        read_all(kernel, child, "/proc/self/cgroup"),
        "0::/job/inner\n"
    );
    assert_eq!(
        read_all(kernel, user, "/sys/fs/cgroup/job/pids.current"),
        "2\n"
    );
    assert_eq!(
        raw(kernel, child, nr::NURITEO_FORK, &[0, 0, 17]),
        errno(Errno::EAGAIN)
    );
    let outside = root_process(kernel);
    assert_eq!(
        set(kernel, outside, "/sys/fs/cgroup/job/cgroup.procs", "0"),
        1,
        "a full group takes what is moved in, as on Linux"
    );
    assert_eq!(set(kernel, root, "/sys/fs/cgroup/job/pids.max", "max"), 3);
    assert!(raw(kernel, child, nr::NURITEO_FORK, &[0, 0, 17]) > 0);

    // The other limits are kept as they are written.
    assert_eq!(
        set(kernel, root, "/sys/fs/cgroup/job/memory.max", "1048576"),
        7
    );
    assert_eq!(
        read_all(kernel, user, "/sys/fs/cgroup/job/memory.max"),
        "1048576\n"
    );
    assert_eq!(
        set(kernel, root, "/sys/fs/cgroup/job/cpu.max", "50000 100000"),
        12
    );
    assert_eq!(
        read_all(kernel, user, "/sys/fs/cgroup/job/cpu.max"),
        "50000 100000\n"
    );
    assert_eq!(set(kernel, root, "/sys/fs/cgroup/job/cpu.max", "max"), 3);
    assert_eq!(
        read_all(kernel, user, "/sys/fs/cgroup/job/cpu.max"),
        "max 100000\n"
    );
    assert!(read_all(kernel, user, "/sys/fs/cgroup/job/cpu.stat").starts_with("usage_usec "));
    assert_eq!(
        set(kernel, root, "/sys/fs/cgroup/job/pids.current", "1"),
        errno(Errno::EINVAL)
    );

    // A group with a process or a group in it stays.
    assert_eq!(
        rmdir(kernel, root, "/sys/fs/cgroup/job"),
        errno(Errno::EBUSY)
    );
    assert_eq!(
        rmdir(kernel, root, "/sys/fs/cgroup/job/inner"),
        errno(Errno::EBUSY)
    );
    mkdir(kernel, root, "/sys/fs/cgroup/spare");
    assert_eq!(
        rmdir(kernel, user, "/sys/fs/cgroup/spare"),
        errno(Errno::EACCES)
    );
    assert_eq!(rmdir(kernel, root, "/sys/fs/cgroup/spare"), 0);
    assert_eq!(
        exists(kernel, user, "/sys/fs/cgroup/spare"),
        errno(Errno::ENOENT)
    );
}

/// An image `mke2fs` made, from the fixture that holds its chunks that are not all zeros.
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

fn store(kernel: &mut Kernel, task: TaskId, path: &str, data: &[u8]) {
    let flags = open::O_WRONLY | open::O_CREAT | open::O_TRUNC;
    let (fd, _) = call(kernel, task, &openat(path, flags, 0o644));
    assert!(fd >= 0, "open {path}: {fd}");
    for piece in data.chunks(64 * 1024) {
        let mut frame = FrameBuilder::new(nr::WRITE, 1);
        frame
            .arg(0, fd)
            .input(1, piece)
            .arg(2, i64::try_from(piece.len()).expect("a piece"));
        assert_eq!(
            call(kernel, task, &frame).0,
            i64::try_from(piece.len()).expect("a piece")
        );
    }
    assert_eq!(raw(kernel, task, nr::CLOSE, &[fd]), 0);
}

fn mount_image(
    kernel: &mut Kernel,
    task: TaskId,
    source: &str,
    target: &str,
    kind: &str,
    flags: i64,
) -> i64 {
    let mut frame = FrameBuilder::new(nr::MOUNT, 1);
    frame
        .input(0, &cstr(source))
        .input(1, &cstr(target))
        .input(2, &cstr(kind))
        .arg(3, flags);
    call(kernel, task, &frame).0
}

#[test]
fn a_squashfs_image_in_a_file_is_mounted_read_only() {
    let (mut kernel, user, root) = boot();
    let kernel = &mut kernel;
    mkdir(kernel, root, "/tmp/disk");
    for kind in ["gzip", "zstd", "lz4"] {
        let path = format!(
            "{}/../system-storage/tests/fixtures/squash-{kind}.img",
            env!("CARGO_MANIFEST_DIR")
        );
        let image = std::fs::read(path).expect("the fixture is there");
        store(kernel, root, "/tmp/image", &image);
        let mut attach =
            |as_type, flags| mount_image(kernel, root, "/tmp/image", "/tmp/disk", as_type, flags);
        assert_eq!(attach("squashfs", 0), errno(Errno::EACCES));
        assert_eq!(attach("ext4", MS_RDONLY), errno(Errno::EINVAL));
        assert_eq!(attach("squashfs", MS_RDONLY), 0, "{kind}");

        assert_eq!(read_all(kernel, user, "/tmp/disk/link"), "hello\n");
        assert!(read_all(kernel, user, "/tmp/disk/sub/nums").starts_with("1\n2\n3\n"));
        let hello = stat(kernel, user, "/tmp/disk/hello");
        assert_eq!((hello.st_mode, hello.st_nlink), (0o104_755, 2));
        assert!(
            read_all(kernel, user, "/proc/mounts")
                .contains("/tmp/image /tmp/disk squashfs ro,relatime 0 0")
        );
        let mut statfs = FrameBuilder::new(nr::STATFS, 1);
        statfs.input(0, &cstr("/tmp/disk")).output(1, 120);
        let (ret, out) = call(kernel, user, &statfs);
        assert_eq!(ret, 0);
        assert_eq!(&out[..8], &0x7371_7368_i64.to_le_bytes());

        // The attributes of the image, of which `trusted` ones are root's.
        let attribute = |kernel: &mut Kernel, task, path: &str, name: &str| {
            let mut frame = FrameBuilder::new(nr::GETXATTR, 1);
            frame.input(0, &cstr(path)).input(1, &cstr(name));
            frame.output(2, 16).arg(3, 16);
            let (ret, out) = call(kernel, task, &frame);
            usize::try_from(ret).map(|length| out[..length].to_vec())
        };
        let note = attribute(kernel, user, "/tmp/disk/hello", "user.note");
        assert_eq!(note, Ok(b"kept".to_vec()));
        let what = attribute(kernel, root, "/tmp/disk/sub", "trusted.what");
        assert_eq!(what, Ok(vec![0, 1, 0xff]));
        assert!(attribute(kernel, user, "/tmp/disk/sub", "trusted.what").is_err());

        let read_only = errno(Errno::EROFS);
        assert_eq!(put(kernel, root, "/tmp/disk/new", "x"), read_only);
        assert_eq!(put(kernel, root, "/tmp/disk/hello", "x"), read_only);
        assert_eq!(umount(kernel, root, "/tmp/disk", 0), 0);
    }
}

/// `bpf` as the runner asks it: the command, the attributes, what they point to, and the index.
fn bpf_with(
    kernel: &mut Kernel,
    task: TaskId,
    cmd: i64,
    attr: &[u8],
    more: &[u8],
    index: i64,
) -> i64 {
    let mut data = attr.to_vec();
    data.resize(160, 0);
    data.extend(more);
    let mut frame = FrameBuilder::new(nr::BPF, 1);
    frame.arg(0, cmd).input(1, &data);
    frame.arg(2, common::len(data.len())).arg(3, index);
    call(kernel, task, &frame).0
}

fn bpf(kernel: &mut Kernel, task: TaskId, cmd: i64, attr: &[u8], index: i64) -> i64 {
    bpf_with(kernel, task, cmd, attr, &[], index)
}

/// Loads a program of a type for a hook.
fn bpf_load(kernel: &mut Kernel, task: TaskId, kind: u8, hook: u8, insns: &[u8]) -> i64 {
    let mut attr = [0; 72];
    attr[0] = kind;
    attr[4] = u8::try_from(insns.len() / 8).expect("a short program");
    attr[24] = 1;
    attr[28..32].copy_from_slice(&256_u32.to_le_bytes());
    attr[32] = 1;
    attr[68] = hook;
    let mut more = b"GPL".to_vec();
    more.resize(128, 0);
    more.extend(insns);
    bpf_with(kernel, task, 5, &attr, &more, 0)
}

/// What the last `bpf` had to say.
fn bpf_reply(kernel: &mut Kernel, task: TaskId) -> Vec<u8> {
    let mut frame = FrameBuilder::new(nr::NURITEO_BPF_REPLY, 1);
    frame.output(0, 1024).arg(1, 1024);
    let (length, mut reply) = call(kernel, task, &frame);
    reply.truncate(usize::try_from(length).expect("a reply"));
    reply
}

#[test]
fn a_program_says_which_devices_a_control_group_may_use() {
    const ATTACH: i64 = 8;
    const DETACH: i64 = 9;
    const BY_ID: i64 = 13;
    const QUERY: i64 = 16;
    const CGROUP_SKB: u8 = 8;
    const CGROUP_DEVICE: u8 = 15;
    const MULTI: i64 = 2;
    const REPLACE: i64 = 4;
    let words = |words: [i64; 5]| -> Vec<u8> {
        let word = |word: i64| u32::try_from(word).expect("small").to_le_bytes();
        words.into_iter().flat_map(word).collect()
    };
    // `r0 = *(u32 *)(r1 + 8); if r0 == refused goto 2; r0 = 1; exit; r0 = 0; exit`: every
    // device but those of that minor.
    let but = |refused: u8| -> Vec<u8> {
        [
            [0x61, 0x10, 8, 0, 0, 0, 0, 0],
            [0x15, 0, 2, 0, refused, 0, 0, 0],
            [0xb7, 0, 0, 0, 1, 0, 0, 0],
            [0x95, 0, 0, 0, 0, 0, 0, 0],
            [0xb7, 0, 0, 0, 0, 0, 0, 0],
            [0x95, 0, 0, 0, 0, 0, 0, 0],
        ]
        .concat()
    };
    let (mut kernel, user, root) = boot();
    let kernel = &mut kernel;
    mkdir(kernel, root, "/sys/fs/cgroup/box");
    mkdir(kernel, root, "/sys/fs/cgroup/box/inner");
    let group = call(kernel, root, &openat("/sys/fs/cgroup/box", 0, 0)).0;
    let inner = call(kernel, root, &openat("/sys/fs/cgroup/box/inner", 0, 0)).0;

    // Root loads one, of this type; what else `bpf` does is not there.
    let refused = bpf_load(kernel, user, CGROUP_DEVICE, 0, &but(5));
    assert_eq!(refused, errno(Errno::EPERM));
    let hidden = [[0x61, 0x10, 76, 0, 0, 0, 0, 0], [0x95, 0, 0, 0, 0, 0, 0, 0]];
    let wrong = bpf_load(kernel, root, 1, 0, &hidden.concat());
    assert_eq!(wrong, errno(Errno::EACCES), "that is not in a packet");
    let log = bpf_reply(kernel, root);
    assert_eq!(log, b"invalid bpf_context access off=76 size=4\n\0");
    assert_eq!(bpf_load(kernel, root, 2, 0, &but(5)), errno(Errno::EINVAL));
    assert_eq!(bpf(kernel, root, 18, &[], 0), errno(Errno::EINVAL));
    let no_zero = bpf_load(kernel, root, CGROUP_DEVICE, 0, &but(5));
    let no_full = bpf_load(kernel, root, CGROUP_DEVICE, 0, &but(7));
    assert!(no_zero > inner && no_full > no_zero);
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, no_zero).output(1, 8).arg(2, 8);
    assert_eq!(call(kernel, root, &read).0, errno(Errno::EINVAL));

    // A program that sees packets is loaded, and attached nowhere.
    let all = [[0xb7, 0, 0, 0, 1, 0, 0, 0], [0x95, 0, 0, 0, 0, 0, 0, 0]].concat();
    let packets = bpf_load(kernel, root, CGROUP_SKB, 0, &all);
    assert!(packets > no_full);
    for (to, refused) in [(0, Errno::EOPNOTSUPP), (6, Errno::EINVAL)] {
        let attach = words([group, packets, to, 0, 0]);
        let answer = bpf(kernel, root, ATTACH, &attach, 0);
        assert_eq!(answer, errno(refused), "{to}");
    }

    let attach = words([group, no_zero, 6, MULTI, 0]);
    assert_eq!(bpf(kernel, root, ATTACH, &attach, 0), 0);
    assert_eq!(
        bpf(kernel, root, ATTACH, &attach, 0),
        errno(Errno::EINVAL),
        "it is there already"
    );
    let other = words([group, no_full, 6, 0, 0]);
    assert_eq!(
        bpf(kernel, root, ATTACH, &other, 0),
        errno(Errno::EPERM),
        "others are there with other flags"
    );
    let below = words([inner, no_full, 6, 0, 0]);
    assert_eq!(bpf(kernel, root, ATTACH, &below, 0), 0);
    let query = words([group, 6, 0, 0, 0]);
    assert_eq!(bpf(kernel, root, QUERY, &query, 0), MULTI << 32 | 1);
    let id = bpf(kernel, root, QUERY, &query, 1);
    assert_eq!(bpf(kernel, root, QUERY, &words([inner, 6, 1, 0, 0]), 0), 2);

    // Outside of the group nothing changes; in it and below it the programs are asked.
    let opened = |kernel: &mut Kernel, path| {
        let fd = call(kernel, root, &openat(path, open::O_RDWR, 0)).0;
        if fd >= 0 {
            assert_eq!(raw(kernel, root, nr::CLOSE, &[fd]), 0);
        }
        fd.min(0)
    };
    let no = errno(Errno::EPERM);
    let both = |kernel: &mut Kernel| (opened(kernel, "/dev/zero"), opened(kernel, "/dev/full"));
    assert_eq!(both(kernel), (0, 0));
    set(kernel, root, "/sys/fs/cgroup/box/cgroup.procs", "0");
    assert_eq!(both(kernel), (no, 0));
    set(kernel, root, "/sys/fs/cgroup/box/inner/cgroup.procs", "0");
    assert_eq!(both(kernel), (no, no));
    assert_eq!(opened(kernel, "/dev/null"), 0);
    let node = |kernel: &mut Kernel, minor: i64| {
        let mode = i64::from(0o020_666);
        path_call(
            kernel,
            root,
            nr::MKNODAT,
            "/tmp/node",
            &[mode, 1 << 8 | minor],
        )
    };
    assert_eq!(node(kernel, 5), no);
    assert_eq!(node(kernel, 3), 0);

    // One takes the place of another, by the id the query gave; then none is left.
    let old = bpf(kernel, root, BY_ID, &words([id, 0, 0, 0, 0]), 0);
    assert!(old > 0);
    let replace = words([group, no_full, 6, MULTI | REPLACE, old]);
    assert_eq!(bpf(kernel, root, ATTACH, &replace, 0), 0);
    assert_eq!(both(kernel), (0, no));
    let gone = errno(Errno::ENOENT);
    assert_eq!(bpf(kernel, root, DETACH, &attach, 0), gone);
    let detach = words([group, no_full, 6, 0, 0]);
    assert_eq!(bpf(kernel, root, DETACH, &detach, 0), 0);
    assert_eq!(bpf(kernel, root, DETACH, &below, 0), 0);
    assert_eq!(both(kernel), (0, 0));
    for fd in [old, no_zero] {
        assert_eq!(raw(kernel, root, nr::CLOSE, &[fd]), 0);
    }
    assert_eq!(
        bpf(kernel, root, BY_ID, &words([id, 0, 0, 0, 0]), 0),
        gone,
        "nothing has it any more"
    );
}

#[test]
fn a_map_and_a_program_have_names_and_ids() {
    let (mut kernel, user, root) = boot();
    let kernel = &mut kernel;
    let word = |word: i64| u32::try_from(word).expect("small").to_le_bytes();
    let words = |words: &[i64]| -> Vec<u8> { words.iter().copied().flat_map(word).collect() };
    let hash = words(&[1, 4, 8, 2]);
    assert_eq!(bpf(kernel, user, 0, &hash, 0), errno(Errno::EPERM));
    let map = bpf(kernel, root, 0, &hash, 0);
    assert!(map >= 0, "{map}");
    // The sizes, an update, a lookup, and the key after none.
    let element = words(&[map]);
    assert_eq!(bpf(kernel, root, 1, &element, 1), 8 << 16 | 4);
    let given = [1, 0, 0, 0, 8, 7, 6, 5, 4, 3, 2, 1];
    assert_eq!(bpf_with(kernel, root, 2, &element, &given, 0), 0);
    assert_eq!(bpf_with(kernel, root, 1, &element, &given[..4], 0), 0);
    assert_eq!(bpf_reply(kernel, root), &given[4..]);
    assert_eq!(bpf(kernel, root, 4, &element, 0), 0);
    assert_eq!(bpf_reply(kernel, root), &given[..4]);
    let none = bpf_with(kernel, root, 4, &element, &given[..4], 0);
    assert_eq!(none, errno(Errno::ENOENT));

    // A name in a `bpf` filesystem, which is no file to open and holds the map.
    mkdir(kernel, root, "/tmp/pins");
    assert_eq!(mount(kernel, root, "/tmp/pins", "bpf", 0, None), 0);
    let pin = words(&[0, 0, map]);
    let path = cstr("/tmp/pins/table");
    let path = &path[..path.len() - 1];
    assert_eq!(
        bpf_with(kernel, root, 6, &pin, b"/tmp/table", 0),
        errno(Errno::EPERM)
    );
    assert_eq!(bpf_with(kernel, root, 6, &pin, path, 0), 0);
    assert_eq!(
        bpf_with(kernel, root, 6, &pin, path, 0),
        errno(Errno::EEXIST)
    );
    assert_eq!(
        put(kernel, root, "/tmp/pins/other", "x"),
        errno(Errno::EPERM)
    );
    let opened = call(kernel, root, &openat("/tmp/pins/table", 0, 0)).0;
    assert_eq!(opened, errno(Errno::EIO));
    assert_eq!(raw(kernel, root, nr::CLOSE, &[map]), 0);
    let id = bpf(kernel, root, 12, &[], 0);
    assert_eq!(id, 1);
    let denied = bpf_with(kernel, user, 7, &[], path, 0);
    assert_eq!(denied, errno(Errno::EACCES));
    // Got to be read only.
    let mut read_only = words(&[0, 0, 0, 1 << 3]);
    let map = bpf_with(kernel, root, 7, &read_only, path, 0);
    assert!(map >= 0, "{map}");
    read_only.clear();
    let element = words(&[map]);
    assert_eq!(bpf_with(kernel, root, 1, &element, &given[..4], 0), 0);
    assert_eq!(
        bpf_with(kernel, root, 2, &element, &given, 0),
        errno(Errno::EPERM)
    );
    assert_eq!(bpf(kernel, root, 15, &element, 0), 0);
    let info = bpf_reply(kernel, root);
    assert_eq!(
        (info.len(), &info[..24]),
        (88, &words(&[1, 1, 4, 8, 2, 0])[..])
    );
    // Without a name and a descriptor it is gone.
    let gone = path_call(kernel, root, nr::UNLINKAT, "/tmp/pins/table", &[0]);
    assert_eq!(gone, 0);
    assert_eq!(raw(kernel, root, nr::CLOSE, &[map]), 0);
    assert_eq!(bpf(kernel, root, 12, &[], 0), errno(Errno::ENOENT));
}

#[test]
fn a_program_says_which_addresses_a_control_group_may_use() {
    const BIND4: u8 = 8;
    const CONNECT4: u8 = 10;
    let (mut kernel, _, root) = boot();
    let kernel = &mut kernel;
    mkdir(kernel, root, "/sys/fs/cgroup/box");
    let group = call(kernel, root, &openat("/sys/fs/cgroup/box", 0, 0)).0;
    let attach = |kernel: &mut Kernel, kind, hook: u8, insns: &[[u8; 8]]| {
        let program = bpf_load(kernel, root, kind, hook, &insns.concat());
        assert!(program > 0, "{program}");
        let attr = [group, program, i64::from(hook), 2];
        let attr = attr.map(|word| u32::try_from(word).expect("small").to_le_bytes());
        assert_eq!(bpf(kernel, root, 8, &attr.concat(), 0), 0);
    };
    let exit = [0x95, 0, 0, 0, 0, 0, 0, 0];
    let yes = [0xb7, 0, 0, 0, 1, 0, 0, 0];
    // What is bound to port 1000 has port 2000, and who connects to 3000 comes to 2000.
    let moved = |from: u16, to: u16| {
        let [a, b] = from.to_be_bytes();
        let [c, d] = to.to_be_bytes();
        [
            [0x61, 0x12, 24, 0, 0, 0, 0, 0],
            [0x55, 2, 2, 0, a, b, 0, 0],
            [0xb7, 2, 0, 0, c, d, 0, 0],
            [0x63, 0x21, 24, 0, 0, 0, 0, 0],
            yes,
            exit,
        ]
    };
    attach(kernel, 18, BIND4, &moved(1000, 2000));
    attach(kernel, 18, CONNECT4, &moved(3000, 2000));
    set(kernel, root, "/sys/fs/cgroup/box/cgroup.procs", "0");
    let address = |port: u16| {
        let [a, b] = port.to_be_bytes();
        [2, 0, a, b, 127, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0]
    };
    let socket = |kernel: &mut Kernel, kind| raw(kernel, root, nr::SOCKET, &[2, kind, 0]);
    let named = |kernel: &mut Kernel, number, fd, port| {
        let mut frame = FrameBuilder::new(number, 1);
        frame.arg(0, fd).input(1, &address(port)).arg(2, 16);
        call(kernel, root, &frame).0
    };
    let server = socket(kernel, 1);
    assert_eq!(named(kernel, nr::BIND, server, 1000), 0);
    assert_eq!(raw(kernel, root, nr::LISTEN, &[server, 1]), 0);
    let client = socket(kernel, 1);
    assert_eq!(named(kernel, nr::CONNECT, client, 3000), 0);
    let other = socket(kernel, 1);
    assert_eq!(
        named(kernel, nr::CONNECT, other, 3001),
        errno(Errno::ECONNREFUSED)
    );

    // No sockets for datagrams any more, and the others as before.
    let streams = [
        [0x61, 0x12, 8, 0, 0, 0, 0, 0],
        [0xb7, 0, 0, 0, 0, 0, 0, 0],
        [0x55, 2, 1, 0, 1, 0, 0, 0],
        yes,
        exit,
    ];
    attach(kernel, 9, 2, &streams);
    assert_eq!(socket(kernel, 2), errno(Errno::EPERM));
    assert!(socket(kernel, 1) > 0);
}

#[test]
fn a_filter_says_what_a_socket_gets() {
    const SOL_SOCKET: i64 = 1;
    const ATTACH: i64 = 50;
    const DETACH: i64 = 27;
    const LOCK: i64 = 44;
    let (mut kernel, user, root) = boot();
    let kernel = &mut kernel;
    // `r6 = r1; r0 = ((u8 *) packet)[at]; exit`: as much of it as its first byte says.
    let filter = |at: u8| {
        [
            [0xbf, 0x16, 0, 0, 0, 0, 0, 0],
            [0x30, 0, 0, 0, at, 0, 0, 0],
            [0x95, 0, 0, 0, 0, 0, 0, 0],
        ]
        .concat()
    };
    let option = |kernel: &mut Kernel, task, fd, name, value: i64| {
        let value = i32::try_from(value).expect("small").to_le_bytes();
        let mut frame = FrameBuilder::new(nr::SETSOCKOPT, 1);
        frame.arg(0, fd).arg(1, SOL_SOCKET).arg(2, name);
        frame.input(3, &value).arg(4, 4);
        call(kernel, task, &frame).0
    };
    let program = bpf_load(kernel, root, 1, 0, &filter(0));
    let mut pair = FrameBuilder::new(nr::SOCKETPAIR, 1);
    pair.arg(0, 1).arg(1, 2 | 0o4000).arg(2, 0).output(3, 8);
    let (made, fds) = call(kernel, root, &pair);
    assert_eq!(made, 0);
    let [a, b] = [0, 4].map(|at| i64::from(fds[at]));
    assert_eq!(option(kernel, root, b, DETACH, 0), errno(Errno::ENOENT));
    assert_eq!(option(kernel, root, b, ATTACH, a), errno(Errno::EINVAL));
    assert_eq!(option(kernel, root, b, ATTACH, program), 0);
    let send = |kernel: &mut Kernel, data: &[u8]| {
        let mut frame = FrameBuilder::new(nr::WRITE, 1);
        frame
            .arg(0, a)
            .input(1, data)
            .arg(2, common::len(data.len()));
        call(kernel, root, &frame).0
    };
    let receive = |kernel: &mut Kernel| {
        let mut frame = FrameBuilder::new(nr::READ, 1);
        frame.arg(0, b).output(1, 16).arg(2, 16);
        let (length, data) = call(kernel, root, &frame);
        usize::try_from(length).map(|length| data[..length].to_vec())
    };
    assert_eq!(send(kernel, &[0, 1, 2]), 3, "it is not told");
    assert!(receive(kernel).is_err());
    assert_eq!(send(kernel, &[2, 1, 2]), 3);
    assert_eq!(receive(kernel), Ok(vec![2, 1]));
    assert_eq!(option(kernel, root, b, LOCK, 1), 0);
    assert_eq!(option(kernel, root, b, LOCK, 0), errno(Errno::EPERM));
    assert_eq!(option(kernel, root, b, DETACH, 0), errno(Errno::EPERM));

    // Of a connection there are no packets here.
    let stream = raw(kernel, root, nr::SOCKET, &[2, 1, 0]);
    let refused = option(kernel, root, stream, ATTACH, program);
    assert_eq!(refused, errno(Errno::EOPNOTSUPP));
    assert!(raw(kernel, user, nr::SOCKET, &[2, 1, 0]) >= 0);

    // A test run: what it returned, and the packet with its Ethernet header emptied.
    let attr = [u32::try_from(program).expect("small").to_le_bytes(); 1].concat();
    let packet = [&[0; 14][..], &[7, 8, 9]].concat();
    assert_eq!(bpf_with(kernel, root, 10, &attr, &packet, 0), 0);
    let reply = bpf_reply(kernel, root);
    assert_eq!((&reply[..4], &reply[8..]), (&[7, 0, 0, 0][..], &packet[..]));
}

#[test]
fn a_control_group_is_frozen_and_ended_as_a_whole() {
    let (mut kernel, user, root) = boot();
    let kernel = &mut kernel;
    mkdir(kernel, root, "/sys/fs/cgroup/box");
    mkdir(kernel, root, "/sys/fs/cgroup/box/inner");
    let pid = raw(kernel, root, nr::NURITEO_FORK, &[0, 0, 17]);
    let child = TaskId::main(Pid::from_raw(u32::try_from(pid).expect("a pid")));
    // Its runner has the memory of the parent then.
    let mut mask = FrameBuilder::new(nr::RT_SIGPROCMASK, 1);
    mask.arg(0, 2).input(1, &[0; 8]).arg(2, 0).arg(3, 8);
    assert_eq!(call(kernel, child, &mask).0, 0);
    let ask = |kernel: &mut Kernel| {
        let frame = FrameBuilder::new(nr::GETPPID, 1);
        kernel.submit(child, Slot::Sync, frame.build())
    };
    let freeze = "/sys/fs/cgroup/box/cgroup.freeze";
    let inner = "/sys/fs/cgroup/box/inner/cgroup.procs";
    let events = "/sys/fs/cgroup/box/inner/cgroup.events";

    // It is held when its group is frozen, or one above it, and when it comes to such a one.
    assert_eq!(read_all(kernel, user, freeze), "0\n");
    assert_eq!(set(kernel, root, freeze, "2"), errno(Errno::ERANGE));
    set(kernel, root, inner, &pid.to_string());
    assert_eq!(set(kernel, root, freeze, "1"), 1);
    assert_eq!(read_all(kernel, user, freeze), "1\n");
    assert_eq!(read_all(kernel, user, events), "populated 1\nfrozen 1\n");
    assert!(matches!(ask(kernel), SysOutcome::Blocked));
    assert_eq!(set(kernel, root, freeze, "0"), 1);
    assert_eq!(kernel.completions().count(), 1, "the call goes on");
    set(
        kernel,
        root,
        "/sys/fs/cgroup/cgroup.procs",
        &pid.to_string(),
    );
    set(kernel, root, freeze, "1");
    assert!(matches!(ask(kernel), SysOutcome::Done(_)));
    set(kernel, root, inner, &pid.to_string());
    assert!(matches!(ask(kernel), SysOutcome::Blocked));

    // `cgroup.kill` ends what is in it and below it, frozen as it is.
    let kill = "/sys/fs/cgroup/box/cgroup.kill";
    assert_eq!(set(kernel, root, kill, "0"), errno(Errno::ERANGE));
    assert_eq!(set(kernel, root, kill, "1"), 1);
    assert_eq!(read_all(kernel, user, events), "populated 0\nfrozen 1\n");
}

#[test]
fn an_ext_image_in_a_file_is_mounted_read_only() {
    const MNT_DETACH: i64 = 2;
    let (mut kernel, user, root) = boot();
    let kernel = &mut kernel;
    mkdir(kernel, root, "/tmp/disk");
    store(kernel, root, "/tmp/ext4.img", &ext_image("ext4-4k"));
    store(kernel, root, "/tmp/ext2.img", &ext_image("ext2-1k"));
    assert_eq!(put(kernel, root, "/tmp/not.img", "not a filesystem"), 16);

    // Who may, of what, and how.
    assert_eq!(
        mount_image(
            kernel,
            user,
            "/tmp/ext4.img",
            "/tmp/disk",
            "ext4",
            MS_RDONLY
        ),
        errno(Errno::EPERM)
    );
    assert_eq!(
        mount_image(kernel, root, "/tmp/ext4.img", "/tmp/disk", "ext4", 0),
        errno(Errno::EACCES),
        "it is not written, and mount asks again read-only"
    );
    assert_eq!(
        mount_image(kernel, root, "/tmp/not.img", "/tmp/disk", "ext4", MS_RDONLY),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        mount_image(kernel, root, "/tmp", "/tmp/disk", "ext4", MS_RDONLY),
        errno(Errno::ENOTBLK)
    );
    assert_eq!(
        mount_image(
            kernel,
            root,
            "/tmp/none.img",
            "/tmp/disk",
            "ext4",
            MS_RDONLY
        ),
        errno(Errno::ENOENT)
    );
    assert_eq!(
        mount_image(
            kernel,
            root,
            "/tmp/ext4.img",
            "/tmp/disk",
            "ext4",
            MS_RDONLY
        ),
        0
    );

    // The files of the image, as they were made.
    assert_eq!(read_all(kernel, user, "/tmp/disk/hello"), "hello\n");
    assert_eq!(
        read_all(kernel, user, "/tmp/disk/many/file-with-a-longish-name-9"),
        "9\n"
    );
    assert_eq!(link_of(kernel, user, "/tmp/disk/link"), "hello");
    assert_eq!(read_all(kernel, user, "/tmp/disk/link"), "hello\n");
    let hello = stat(kernel, user, "/tmp/disk/hello");
    assert_eq!(
        (hello.st_mode, hello.st_nlink, hello.st_size),
        (0o104_755, 2, 6)
    );
    assert_eq!(hello.st_mtime, 981_173_106);
    let hard = stat(kernel, user, "/tmp/disk/sparse");
    assert_eq!(hard.st_size, 200_006);
    let sub = stat(kernel, user, "/tmp/disk/sub");
    assert_eq!((sub.st_mode, sub.st_uid, sub.st_gid), (0o040_750, 1000, 5));
    assert!(read_all(kernel, root, "/tmp/disk/sub/big").starts_with("1\n2\n3\n"));
    assert_eq!(
        put(kernel, user, "/tmp/disk/null", "gone"),
        errno(Errno::EACCES)
    );
    assert_eq!(
        put(kernel, root, "/tmp/disk/null", "gone"),
        4,
        "a device node of the image is the device"
    );
    assert_eq!(chdir(kernel, root, "/tmp/disk/sub/deep"), 0);
    assert_eq!(getcwd(kernel, root), "/tmp/disk/sub/deep");
    assert_eq!(chdir(kernel, root, "../.."), 0);
    assert_eq!(getcwd(kernel, root), "/tmp/disk");
    assert_eq!(chdir(kernel, root, "/"), 0);
    assert!(
        read_all(kernel, user, "/proc/mounts")
            .contains("/tmp/ext4.img /tmp/disk ext4 ro,relatime 0 0")
    );
    assert!(read_all(kernel, user, "/proc/filesystems").contains("\text4\n"));
    let mut statfs = FrameBuilder::new(nr::STATFS, 1);
    statfs.input(0, &cstr("/tmp/disk")).output(1, 120);
    let (ret, out) = call(kernel, user, &statfs);
    assert_eq!(ret, 0);
    assert_eq!(&out[..8], &0xef53_i64.to_le_bytes());

    // Nothing of it is written, by root or after a remount.
    assert_eq!(put(kernel, root, "/tmp/disk/new", "x"), errno(Errno::EROFS));
    assert_eq!(
        put(kernel, root, "/tmp/disk/hello", "x"),
        errno(Errno::EROFS)
    );
    assert_eq!(
        rmdir(kernel, root, "/tmp/disk/sub/deep"),
        errno(Errno::EROFS)
    );
    assert_eq!(
        mount(kernel, root, "/tmp/disk", "none", MS_REMOUNT, None),
        errno(Errno::EACCES)
    );
    assert_eq!(
        mount(
            kernel,
            root,
            "/tmp/disk",
            "none",
            MS_REMOUNT | MS_RDONLY,
            None
        ),
        0
    );

    // What is written to the file after does not show; the mount goes, and another comes.
    assert_eq!(put(kernel, root, "/tmp/ext4.img", "more"), 4);
    assert_eq!(read_all(kernel, user, "/tmp/disk/hello"), "hello\n");
    assert_eq!(chdir(kernel, user, "/tmp/disk"), 0);
    assert_eq!(umount(kernel, root, "/tmp/disk", 0), errno(Errno::EBUSY));
    assert_eq!(chdir(kernel, user, "/"), 0);
    assert_eq!(umount(kernel, root, "/tmp/disk", 0), 0);
    assert_eq!(
        exists(kernel, user, "/tmp/disk/hello"),
        errno(Errno::ENOENT)
    );
    assert_eq!(
        mount_image(
            kernel,
            root,
            "/tmp/ext2.img",
            "/tmp/disk",
            "ext2",
            MS_RDONLY
        ),
        0
    );
    let big = read_all(kernel, root, "/tmp/disk/sub/big");
    assert!(big.starts_with("1\n2\n3\n"));
    assert!(
        read_all(kernel, user, "/proc/mounts")
            .contains("/tmp/ext2.img /tmp/disk ext2 ro,relatime 0 0")
    );
    assert_eq!(umount(kernel, root, "/tmp/disk", MNT_DETACH), 0);
}

fn ioctl_in(kernel: &mut Kernel, task: TaskId, fd: i64, request: i64, input: &[u8]) -> i64 {
    let mut frame = FrameBuilder::new(nr::IOCTL, 1);
    frame.arg(0, fd).arg(1, request).input(2, input);
    call(kernel, task, &frame).0
}

fn ioctl_out(
    kernel: &mut Kernel,
    task: TaskId,
    fd: i64,
    request: i64,
    room: usize,
) -> (i64, Vec<u8>) {
    let mut frame = FrameBuilder::new(nr::IOCTL, 1);
    frame.arg(0, fd).arg(1, request).output(2, room);
    call(kernel, task, &frame)
}

#[test]
fn a_loop_device_shows_a_file_as_a_block_device_to_mount() {
    const LOOP_SET_FD: i64 = 0x4c00;
    const LOOP_CLR_FD: i64 = 0x4c01;
    const LOOP_SET_STATUS64: i64 = 0x4c04;
    const LOOP_GET_STATUS64: i64 = 0x4c05;
    const LOOP_CONFIGURE: i64 = 0x4c0a;
    const LOOP_CTL_GET_FREE: i64 = 0x4c82;
    const BLKGETSIZE64: i64 = 0x8008_1272;
    const BLKSSZGET: i64 = 0x1268;
    const LO_FLAGS_READ_ONLY: u32 = 1;
    const LO_FLAGS_AUTOCLEAR: u32 = 4;
    let (mut kernel, user, root) = boot();
    let kernel = &mut kernel;
    let image = ext_image("ext4-4k");
    mkdir(kernel, root, "/tmp/disk");
    store(kernel, root, "/tmp/ext4.img", &image);
    store(kernel, root, "/tmp/ext2.img", &ext_image("ext2-1k"));

    // The devices are root's, and block devices; root makes another node of one.
    let node = stat(kernel, user, "/dev/loop0");
    assert_eq!((node.st_mode, node.st_rdev), (0o060_660, 7 << 8));
    assert_eq!(
        call(kernel, user, &openat("/dev/loop0", open::O_RDONLY, 0)).0,
        errno(Errno::EACCES)
    );
    let mut mknod = FrameBuilder::new(nr::MKNODAT, 1);
    mknod
        .arg(0, -100)
        .input(1, &cstr("/root/loop1"))
        .arg(2, 0o060_600)
        .arg(3, (7 << 8) | 1);
    assert_eq!(call(kernel, user, &mknod).0, errno(Errno::EACCES));
    mknod.input(1, &cstr("/tmp/loop1"));
    assert_eq!(call(kernel, user, &mknod).0, errno(Errno::EPERM));
    mknod.input(1, &cstr("/root/loop1"));
    assert_eq!(call(kernel, root, &mknod).0, 0);
    let made = stat(kernel, root, "/root/loop1");
    assert_eq!((made.st_mode, made.st_rdev), (0o060_600, (7 << 8) | 1));
    mknod.input(1, &cstr("/root/loop99")).arg(3, (7 << 8) | 99);
    assert_eq!(call(kernel, root, &mknod).0, 0);
    assert_eq!(
        call(kernel, root, &openat("/root/loop99", open::O_RDONLY, 0)).0,
        errno(Errno::ENXIO)
    );

    // Which is free, and one given a file.
    let (control, _) = call(kernel, root, &openat("/dev/loop-control", open::O_RDWR, 0));
    assert!(control >= 0);
    assert_eq!(
        raw(kernel, root, nr::IOCTL, &[control, LOOP_CTL_GET_FREE, 0]),
        0
    );
    let (device, _) = call(kernel, root, &openat("/dev/loop0", open::O_RDONLY, 0));
    let (file, _) = call(kernel, root, &openat("/tmp/ext4.img", open::O_RDONLY, 0));
    assert!(device >= 0 && file >= 0);
    assert_eq!(
        ioctl_out(kernel, root, device, LOOP_GET_STATUS64, 232).0,
        errno(Errno::ENXIO)
    );
    assert_eq!(
        ioctl_out(kernel, root, device, BLKGETSIZE64, 8),
        (0, vec![0; 8])
    );
    assert_eq!(
        mount_image(kernel, root, "/dev/loop0", "/tmp/disk", "ext4", MS_RDONLY),
        errno(Errno::EINVAL),
        "a device with no file has no filesystem"
    );
    assert_eq!(
        raw(kernel, root, nr::IOCTL, &[device, LOOP_SET_FD, control]),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        raw(kernel, root, nr::IOCTL, &[device, LOOP_SET_FD, 99]),
        errno(Errno::EBADF)
    );
    assert_eq!(
        raw(kernel, root, nr::IOCTL, &[file, LOOP_SET_FD, file]),
        errno(Errno::ENOTTY)
    );
    assert_eq!(
        raw(kernel, root, nr::IOCTL, &[device, LOOP_SET_FD, file]),
        0
    );
    assert_eq!(
        raw(kernel, root, nr::IOCTL, &[device, LOOP_SET_FD, file]),
        errno(Errno::EBUSY)
    );
    assert_eq!(
        raw(kernel, root, nr::IOCTL, &[control, LOOP_CTL_GET_FREE, 0]),
        1
    );
    let size = image.len() as u64;
    assert_eq!(
        ioctl_out(kernel, root, device, BLKGETSIZE64, 8),
        (0, size.to_le_bytes().to_vec())
    );
    assert_eq!(
        ioctl_out(kernel, root, device, BLKSSZGET, 4),
        (0, 512_i32.to_le_bytes().to_vec())
    );

    // The device reads as the file, and is not written.
    let mut read = FrameBuilder::new(nr::PREAD64, 1);
    read.arg(0, device).output(1, 2).arg(2, 2).arg(3, 1024 + 56);
    assert_eq!(
        call(kernel, root, &read),
        (2, vec![0x53, 0xef]),
        "the magic of the superblock"
    );
    read.arg(3, i64::try_from(size).expect("small") - 1);
    assert_eq!(call(kernel, root, &read).0, 1, "up to the end of the file");
    // A read goes on from where the last ended, as of a file.
    assert_eq!(
        raw(kernel, root, nr::LSEEK, &[device, 1024 + 56, 0]),
        1024 + 56
    );
    let mut next = FrameBuilder::new(nr::READ, 1);
    next.arg(0, device).output(1, 1).arg(2, 1);
    assert_eq!(call(kernel, root, &next), (1, vec![0x53]));
    assert_eq!(call(kernel, root, &next), (1, vec![0xef]));
    assert_eq!(
        raw(kernel, root, nr::LSEEK, &[device, 0, 2]),
        i64::try_from(size).expect("small")
    );
    let (writer, _) = call(kernel, root, &openat("/dev/loop0", open::O_WRONLY, 0));
    let mut write = FrameBuilder::new(nr::WRITE, 1);
    write.arg(0, writer).input(1, b"x").arg(2, 1);
    assert_eq!(call(kernel, root, &write).0, errno(Errno::EPERM));

    // Its status: what was set, and what it is of.
    let mut status = vec![0_u8; 232];
    status[52..56].copy_from_slice(&LO_FLAGS_AUTOCLEAR.to_le_bytes());
    status[56..69].copy_from_slice(b"/tmp/ext4.img");
    assert_eq!(
        ioctl_in(kernel, root, device, LOOP_SET_STATUS64, &status),
        0
    );
    let (ret, got) = ioctl_out(kernel, root, device, LOOP_GET_STATUS64, 232);
    assert_eq!(ret, 0);
    let backing = stat(kernel, root, "/tmp/ext4.img");
    assert_eq!(got[8..16], backing.st_ino.to_le_bytes());
    assert_eq!(got[40..44], 0_u32.to_le_bytes(), "lo_number");
    assert_eq!(
        got[52..56],
        (LO_FLAGS_READ_ONLY | LO_FLAGS_AUTOCLEAR).to_le_bytes()
    );
    assert_eq!(&got[56..70], b"/tmp/ext4.img\0");

    // Mounted from the device; the file stays with it while it is mounted, and goes with the
    // mount, as it was set to.
    assert_eq!(
        mount_image(kernel, root, "/dev/loop0", "/tmp/disk", "ext2", MS_RDONLY),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        mount_image(kernel, root, "/dev/loop0", "/tmp/disk", "ext3", MS_RDONLY),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        mount_image(kernel, root, "/dev/loop0", "/tmp/disk", "ext4", MS_RDONLY),
        0
    );
    assert_eq!(read_all(kernel, user, "/tmp/disk/hello"), "hello\n");
    assert!(
        read_all(kernel, user, "/proc/mounts")
            .contains("/dev/loop0 /tmp/disk ext4 ro,relatime 0 0")
    );
    assert_eq!(raw(kernel, root, nr::IOCTL, &[device, LOOP_CLR_FD, 0]), 0);
    assert_eq!(
        ioctl_out(kernel, root, device, LOOP_GET_STATUS64, 232).0,
        0,
        "still mounted"
    );
    assert_eq!(umount(kernel, root, "/tmp/disk", 0), 0);
    assert_eq!(
        ioctl_out(kernel, root, device, LOOP_GET_STATUS64, 232).0,
        0,
        "still open"
    );
    for open in [device, writer] {
        assert_eq!(raw(kernel, root, nr::CLOSE, &[open]), 0);
    }
    let (device, _) = call(kernel, root, &openat("/dev/loop0", open::O_RDONLY, 0));
    assert_eq!(
        ioctl_out(kernel, root, device, LOOP_GET_STATUS64, 232).0,
        errno(Errno::ENXIO)
    );
    assert_eq!(
        raw(kernel, root, nr::IOCTL, &[control, LOOP_CTL_GET_FREE, 0]),
        0
    );

    // In one request, from where in the file it starts; and taken away by hand.
    let (file, _) = call(kernel, root, &openat("/tmp/ext2.img", open::O_RDONLY, 0));
    let (second, _) = call(kernel, root, &openat("/root/loop1", open::O_RDONLY, 0));
    let mut config = vec![0_u8; 304];
    config[..4].copy_from_slice(&u32::try_from(file).expect("a descriptor").to_le_bytes());
    config[8 + 24..8 + 32].copy_from_slice(&1024_u64.to_le_bytes());
    config[8 + 32..8 + 40].copy_from_slice(&4096_u64.to_le_bytes());
    assert_eq!(ioctl_in(kernel, root, second, LOOP_CONFIGURE, &config), 0);
    assert_eq!(
        ioctl_in(kernel, root, second, LOOP_CONFIGURE, &config),
        errno(Errno::EBUSY)
    );
    assert_eq!(
        ioctl_out(kernel, root, second, BLKGETSIZE64, 8),
        (0, 4096_u64.to_le_bytes().to_vec())
    );
    read.arg(0, second).arg(3, 56);
    assert_eq!(
        call(kernel, root, &read),
        (2, vec![0x53, 0xef]),
        "the device starts 1024 bytes in"
    );
    assert_eq!(
        mount_image(kernel, root, "/root/loop1", "/tmp/disk", "ext2", MS_RDONLY),
        errno(Errno::EINVAL),
        "from there it is no filesystem"
    );
    assert_eq!(raw(kernel, root, nr::IOCTL, &[second, LOOP_CLR_FD, 0]), 0);
    assert_eq!(
        raw(kernel, root, nr::IOCTL, &[second, LOOP_CLR_FD, 0]),
        errno(Errno::ENXIO)
    );
    assert_eq!(
        raw(kernel, root, nr::IOCTL, &[control, LOOP_CTL_GET_FREE, 0]),
        0
    );
}

/// A loop device with the file `path`, both open to be written.
fn loop_with(kernel: &mut Kernel, root: TaskId, device: &str, path: &str) -> i64 {
    const LOOP_SET_FD: i64 = 0x4c00;
    let (fd, _) = call(kernel, root, &openat(device, open::O_RDWR, 0));
    let (file, _) = call(kernel, root, &openat(path, open::O_RDWR, 0));
    assert!(fd >= 0 && file >= 0);
    assert_eq!(raw(kernel, root, nr::IOCTL, &[fd, LOOP_SET_FD, file]), 0);
    assert_eq!(raw(kernel, root, nr::CLOSE, &[file]), 0);
    fd
}

#[test]
fn an_ext_image_on_a_loop_device_is_written() {
    const MNT_DETACH: i64 = 2;
    const LOOP_CLR_FD: i64 = 0x4c01;
    let (mut kernel, _, root) = boot();
    let kernel = &mut kernel;
    mkdir(kernel, root, "/tmp/disk");
    mkdir(kernel, root, "/tmp/again");
    for (name, kind) in [
        ("ext4-4k", "ext4"),
        ("ext4-1k-journal", "ext4"),
        ("ext2-1k", "ext2"),
    ] {
        store(kernel, root, "/tmp/image", &ext_image(name));
        let device = loop_with(kernel, root, "/dev/loop0", "/tmp/image");
        let mount_it = |kernel: &mut Kernel, target: &str, flags| {
            mount_image(kernel, root, "/dev/loop0", target, kind, flags)
        };
        assert_eq!(mount_it(kernel, "/tmp/disk", 0), 0, "{name}");
        assert_eq!(put(kernel, root, "/tmp/disk/new", "text"), 4);
        mkdir(kernel, root, "/tmp/disk/dir");
        assert_eq!(rmdir(kernel, root, "/tmp/disk/sub/deep"), 0);
        let held = stat(kernel, root, "/tmp/disk/new");
        assert_eq!(held.st_size, 4);
        assert!(held.st_blocks > 0);
        assert_eq!(held.st_dev, 7 << 8, "the number of the device");

        // One filesystem, however often the device is mounted, and read-only for all or none.
        let busy = errno(Errno::EBUSY);
        assert_eq!(mount_it(kernel, "/tmp/again", MS_RDONLY), busy);
        assert_eq!(mount_it(kernel, "/tmp/again", 0), 0);
        assert_eq!(read_all(kernel, root, "/tmp/again/new"), "text");
        assert_eq!(put(kernel, root, "/tmp/again/other", "more"), 4);
        assert_eq!(read_all(kernel, root, "/tmp/disk/other"), "more");
        let there = stat(kernel, root, "/tmp/again/new");
        assert_eq!((there.st_dev, there.st_ino), (held.st_dev, held.st_ino));
        assert_eq!(umount(kernel, root, "/tmp/again", 0), 0);

        // The device is not written beside the filesystem, nor had alone.
        let mut beside = FrameBuilder::new(nr::WRITE, 1);
        beside.arg(0, device).input(1, b"x").arg(2, 1);
        assert_eq!(call(kernel, root, &beside).0, busy);
        let alone = openat("/dev/loop0", open::O_RDWR | open::O_EXCL, 0);
        assert_eq!(call(kernel, root, &alone).0, busy);

        // What was written is in the file after `sync`: a copy of it is mounted beside it.
        assert_eq!(raw(kernel, root, nr::SYNC, &[]), 0);
        let (copy, _) = call(kernel, root, &openat("/tmp/image", open::O_RDONLY, 0));
        let mut bytes = Vec::new();
        loop {
            let mut read = FrameBuilder::new(nr::READ, 1);
            read.arg(0, copy).output(1, 4096).arg(2, 4096);
            let (got, piece) = call(kernel, root, &read);
            assert!(got >= 0);
            if got == 0 {
                break;
            }
            bytes.extend(piece);
        }
        assert_eq!(raw(kernel, root, nr::CLOSE, &[copy]), 0);
        store(kernel, root, "/tmp/copy", &bytes);
        let other = mount_image(kernel, root, "/tmp/copy", "/tmp/again", kind, MS_RDONLY);
        assert_eq!(other, 0);
        assert_eq!(read_all(kernel, root, "/tmp/again/new"), "text");
        assert_eq!(umount(kernel, root, "/tmp/again", 0), 0);

        // Read-only and written again in place.
        let again = |kernel: &mut Kernel, flags| {
            mount(kernel, root, "/tmp/disk", "none", MS_REMOUNT | flags, None)
        };
        assert_eq!(again(kernel, MS_RDONLY), 0);
        assert_eq!(
            put(kernel, root, "/tmp/disk/none", "x"),
            errno(Errno::EROFS)
        );
        assert_eq!(again(kernel, 0), 0);
        assert_eq!(put(kernel, root, "/tmp/disk/late", "last"), 4);

        // Unmounted while a file is open, and whole once that is closed.
        let (kept, _) = call(kernel, root, &openat("/tmp/disk/late", open::O_RDWR, 0));
        assert_eq!(umount(kernel, root, "/tmp/disk", MNT_DETACH), 0);
        beside.arg(0, kept).input(1, b"L");
        assert_eq!(call(kernel, root, &beside).0, 1);
        assert_eq!(raw(kernel, root, nr::CLOSE, &[kept]), 0);
        assert_eq!(mount_it(kernel, "/tmp/disk", MS_RDONLY), 0);
        assert_eq!(read_all(kernel, root, "/tmp/disk/new"), "text");
        assert_eq!(read_all(kernel, root, "/tmp/disk/other"), "more");
        assert_eq!(read_all(kernel, root, "/tmp/disk/late"), "Last");
        assert_eq!(
            exists(kernel, root, "/tmp/disk/sub/deep"),
            errno(Errno::ENOENT)
        );
        assert_eq!(umount(kernel, root, "/tmp/disk", 0), 0);
        assert_eq!(raw(kernel, root, nr::IOCTL, &[device, LOOP_CLR_FD, 0]), 0);
        assert_eq!(raw(kernel, root, nr::CLOSE, &[device]), 0);
    }
}

#[test]
fn a_loop_device_writes_to_its_file() {
    const BLKROSET: i64 = 0x125d;
    const BLKROGET: i64 = 0x125e;
    const BLKDISCARD: i64 = 0x1277;
    const BLKZEROOUT: i64 = 0x127f;
    const BLKSSZGET: i64 = 0x1268;
    const LOOP_SET_BLOCK_SIZE: i64 = 0x4c09;
    let (mut kernel, _, root) = boot();
    let kernel = &mut kernel;
    store(kernel, root, "/tmp/bytes", &[b'a'; 4096]);
    let device = loop_with(kernel, root, "/dev/loop3", "/tmp/bytes");
    let mut write = FrameBuilder::new(nr::PWRITE64, 1);
    write
        .arg(0, device)
        .input(1, b"hello")
        .arg(2, 5)
        .arg(3, 4094);
    assert_eq!(call(kernel, root, &write).0, 2, "up to the end");
    write.arg(3, 4096);
    assert_eq!(call(kernel, root, &write).0, errno(Errno::ENOSPC));
    let said = read_all(kernel, root, "/tmp/bytes");
    assert_eq!((said.len(), &said[4092..]), (4096, "aahe"));

    // A range that is zeros from now on: whole sectors within the device.
    let range = |from: u64, len: u64| [from.to_le_bytes(), len.to_le_bytes()].concat();
    for request in [BLKDISCARD, BLKZEROOUT] {
        for (from, len) in [
            (1, 512),
            (0, 100),
            (4096, 512),
            (u64::MAX - 511, 512),
            (0, 0),
        ] {
            let refused = ioctl_in(kernel, root, device, request, &range(from, len));
            assert_eq!(refused, errno(Errno::EINVAL), "{from} {len}");
        }
    }
    assert_eq!(
        ioctl_in(kernel, root, device, BLKDISCARD, &range(0, 2048)),
        0
    );
    assert_eq!(
        ioctl_in(kernel, root, device, BLKZEROOUT, &range(2048, 512)),
        0
    );
    let said = read_all(kernel, root, "/tmp/bytes");
    assert_eq!(said.len(), 4096);
    assert!(said[..2560].bytes().all(|byte| byte == 0));
    assert!(said[2560..4094].bytes().all(|byte| byte == b'a'));

    let sector = |size| [device, LOOP_SET_BLOCK_SIZE, size];
    assert_eq!(
        raw(kernel, root, nr::IOCTL, &sector(1000)),
        errno(Errno::EINVAL)
    );
    assert_eq!(raw(kernel, root, nr::IOCTL, &sector(4096)), 0);
    let (_, size) = ioctl_out(kernel, root, device, BLKSSZGET, 4);
    assert_eq!(size, 4096_i32.to_le_bytes());

    // What `/sys` says of it.
    let at = "/sys/dev/block/7:3";
    assert_eq!(link_of(kernel, root, at), "../../block/loop3");
    for (file, text) in [
        ("size", "8\n"),
        ("ro", "0\n"),
        ("dev", "7:3\n"),
        ("loop/backing_file", "/tmp/bytes\n"),
        ("queue/logical_block_size", "4096\n"),
    ] {
        assert_eq!(
            read_all(kernel, root, &format!("{at}/{file}")),
            text,
            "{file}"
        );
    }
    assert_eq!(
        exists(kernel, root, "/sys/block/loop4/loop"),
        errno(Errno::ENOENT)
    );
    assert_eq!(read_all(kernel, root, "/sys/block/loop4/size"), "0\n");

    // Set to be read only.
    let one = 1_i32.to_le_bytes();
    assert_eq!(ioctl_in(kernel, root, device, BLKROSET, &one), 0);
    assert_eq!(
        ioctl_out(kernel, root, device, BLKROGET, 4),
        (0, one.to_vec())
    );
    write.arg(3, 0);
    assert_eq!(call(kernel, root, &write).0, errno(Errno::EPERM));
    assert_eq!(
        ioctl_in(kernel, root, device, BLKDISCARD, &range(0, 2048)),
        errno(Errno::EPERM)
    );
}
