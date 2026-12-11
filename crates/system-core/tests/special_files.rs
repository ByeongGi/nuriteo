//! The boot namespace: seeded files, mounts, `/dev`, and `/proc` contents that real Linux
//! cannot be compared on.

#![cfg(feature = "kernel")]

mod common;

use common::{Session, cstr, errno};
use system_core::abi::{
    Errno, FrameBuilder, Stat, Statfs, Statx, at, dirent, magic, nr, open, rename, statx,
};
use system_core::host::TestHost;
use system_core::wait::{Slot, SysOutcome};
use system_core::{Kernel, Pid, ProcessImage, TaskId};

fn stat(session: &mut Session, path: &str, flags: u32) -> Result<Stat, i64> {
    let mut builder = FrameBuilder::new(nr::NEWFSTATAT, 1);
    builder
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(path))
        .output(2, Stat::SIZE)
        .arg(3, i64::from(flags));
    let (ret, out) = session.run(&builder);
    if ret < 0 {
        Err(ret)
    } else {
        Ok(Stat::decode(&out))
    }
}

fn statx_of(session: &mut Session, path: &str) -> Statx {
    let mut builder = FrameBuilder::new(nr::STATX, 1);
    builder
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(path))
        .arg(2, 0)
        .arg(3, i64::from(statx::STATX_BASIC_STATS))
        .output(4, Statx::SIZE);
    let (ret, out) = session.run(&builder);
    assert_eq!(ret, 0, "statx {path}");
    Statx::decode(&out)
}

fn path_call(number: u32, from: &str, to: &str, flags: i64) -> FrameBuilder {
    let mut builder = FrameBuilder::new(number, 1);
    builder
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(from))
        .arg(2, i64::from(at::AT_FDCWD))
        .input(3, &cstr(to))
        .arg(4, flags);
    builder
}

#[test]
fn etc_and_home_are_seeded() {
    let mut session = Session::new();
    let passwd = session.read_file("/etc/passwd").expect("readable");
    assert!(
        passwd
            .split(|byte| *byte == b'\n')
            .any(|line| line == b"user:x:1000:1000:user:/home/user:/bin/sh"),
        "uid 1000 is `user` with home /home/user"
    );
    assert!(
        session
            .read_file("/etc/group")
            .expect("readable")
            .starts_with(b"root:x:0:")
    );
    let hosts =
        String::from_utf8(session.read_file("/etc/hosts").expect("readable")).expect("utf8");
    assert!(hosts.contains("127.0.0.1\tlocalhost") && hosts.contains("::1\tlocalhost"));
    assert!(
        session
            .read_file("/etc/resolv.conf")
            .expect("readable")
            .starts_with(b"nameserver ")
    );
    assert!(
        session
            .read_file("/etc/os-release")
            .expect("readable")
            .starts_with(b"NAME=")
    );
    assert_eq!(
        session.readlink("/etc/localtime"),
        Ok(b"/usr/share/zoneinfo/UTC".to_vec()),
        "the system time zone is UTC"
    );
    let utc = session.read_file("/etc/localtime").expect("readable");
    assert!(
        utc.starts_with(b"TZif2") && utc.ends_with(b"\nUTC0\n"),
        "UTC is a TZif v2 file whose footer is the POSIX rule UTC0"
    );
    let home = stat(&mut session, "/home/user", 0).expect("home exists");
    assert_eq!(
        (home.st_uid, home.st_gid, home.st_mode & 0o7777),
        (1000, 1000, 0o755)
    );
    let workspace = stat(&mut session, "/workspace", 0).expect("workspace exists");
    assert_eq!(
        (
            workspace.st_uid,
            workspace.st_gid,
            workspace.st_mode & 0o170_777
        ),
        (1000, 1000, 0o040_755)
    );
    session.write_file("/workspace/package.json", b"{}");
    let passwd = stat(&mut session, "/etc/passwd", 0).expect("passwd exists");
    assert_eq!((passwd.st_uid, passwd.st_mode & 0o7777), (0, 0o644));
    assert_eq!(
        session.open("/root/x", open::O_RDONLY),
        errno(Errno::EACCES),
        "/root is private"
    );
    assert_eq!(
        session.open("/etc/passwd", open::O_WRONLY),
        errno(Errno::EACCES)
    );
}

#[test]
fn dev_lists_devices_with_linux_numbers() {
    let mut session = Session::new();
    let names = session.list("/dev");
    for name in ["null", "zero", "full", "random", "urandom"] {
        assert!(
            names.contains(&(name.to_string(), dirent::DT_CHR)),
            "{name} in {names:?}"
        );
    }
    for name in ["fd", "stdin", "stdout", "stderr"] {
        assert!(
            names.contains(&(name.to_string(), dirent::DT_LNK)),
            "{name} in {names:?}"
        );
    }
    for (path, minor) in [
        ("/dev/null", 3),
        ("/dev/zero", 5),
        ("/dev/full", 7),
        ("/dev/random", 8),
        ("/dev/urandom", 9),
    ] {
        let device = stat(&mut session, path, 0).expect("device exists");
        assert_eq!(device.st_mode, 0o20666, "{path} mode");
        assert_eq!(device.st_rdev, (1 << 8) | minor, "{path} rdev");
    }
}

#[test]
fn mounts_have_their_own_devices_and_cross_on_dotdot() {
    let mut session = Session::new();
    let root = stat(&mut session, "/", 0).expect("root");
    let devs: Vec<u64> = ["/", "/tmp", "/dev", "/proc"]
        .iter()
        .map(|path| stat(&mut session, path, 0).expect("mount root").st_dev)
        .collect();
    let mut unique = devs.clone();
    unique.sort_unstable();
    unique.dedup();
    assert_eq!(unique.len(), 4, "each mount has its own st_dev: {devs:?}");
    for path in ["/tmp/..", "/dev/..", "/proc/.."] {
        assert_eq!(
            stat(&mut session, path, 0).expect("parent").st_ino,
            root.st_ino,
            "{path}"
        );
    }
    for path in ["/", "/tmp", "/dev", "/proc"] {
        let attrs = statx_of(&mut session, path).stx_attributes;
        assert_ne!(
            attrs & u64::from(statx::STATX_ATTR_MOUNT_ROOT),
            0,
            "{path} is a mount root"
        );
    }
    session.write_file("/tmp/f", b"x");
    let file = statx_of(&mut session, "/tmp/f").stx_attributes;
    assert_eq!(file & u64::from(statx::STATX_ATTR_MOUNT_ROOT), 0);

    let mut chdir = FrameBuilder::new(nr::CHDIR, 1);
    chdir.input(0, &cstr("/proc/self/fd/.."));
    assert_eq!(session.ret(&chdir), 0);
    let mut getcwd = FrameBuilder::new(nr::GETCWD, 1);
    getcwd.output(0, 64).arg(1, 64);
    let (n, out) = session.run(&getcwd);
    let expected = format!("/proc/{}\0", session.task.as_u32());
    assert_eq!(
        &out[..usize::try_from(n).expect("positive")],
        expected.as_bytes()
    );
}

#[test]
fn rename_and_link_between_root_and_tmp_fail_with_exdev() {
    let mut session = Session::new();
    session.write_file("/home/user/f", b"x");
    session.write_file("/tmp/g", b"y");
    for (from, to) in [("/home/user/f", "/tmp/f"), ("/tmp/g", "/home/user/g")] {
        assert_eq!(
            session.ret(&path_call(nr::RENAMEAT2, from, to, 0)),
            errno(Errno::EXDEV),
            "rename {from} {to}"
        );
        assert_eq!(
            session.ret(&path_call(nr::LINKAT, from, to, 0)),
            errno(Errno::EXDEV),
            "link {from} {to}"
        );
    }
    assert_eq!(
        session.ret(&path_call(
            nr::RENAMEAT2,
            "/home/user/f",
            "/home/user/h",
            i64::from(rename::RENAME_NOREPLACE)
        )),
        0,
        "the same mount still renames"
    );
}

#[test]
fn statfs_reports_each_filesystem_type() {
    let mut session = Session::new();
    for (path, kind) in [
        ("/", magic::TMPFS_MAGIC),
        ("/tmp", magic::TMPFS_MAGIC),
        ("/dev/null", magic::TMPFS_MAGIC),
        ("/proc/self", magic::PROC_SUPER_MAGIC),
    ] {
        let mut builder = FrameBuilder::new(nr::STATFS, 1);
        builder.input(0, &cstr(path)).output(1, Statfs::SIZE);
        let (ret, out) = session.run(&builder);
        assert_eq!(ret, 0, "statfs {path}");
        let fs = Statfs::decode(&out);
        assert_eq!(
            (fs.f_type, fs.f_namelen, fs.f_bsize),
            (kind, 255, 4096),
            "{path}"
        );
    }
}

#[test]
fn proc_lists_live_processes_and_self_names_the_caller() {
    let mut session = Session::new();
    let child = session
        .kernel
        .create_process(Pid::INIT, ProcessImage::default())
        .expect("init exists");
    let names: Vec<String> = session
        .list("/proc")
        .into_iter()
        .map(|(name, _)| name)
        .collect();
    for name in [
        "self", "meminfo", "cpuinfo", "stat", "uptime", "version", "1", "2",
    ] {
        assert!(names.contains(&name.to_string()), "{name} in {names:?}");
    }
    assert_eq!(session.readlink("/proc/self"), Ok(b"2".to_vec()));
    session.task = child;
    assert_eq!(
        session.readlink("/proc/self"),
        Ok(b"3".to_vec()),
        "self follows the caller"
    );
    assert_eq!(
        stat(&mut session, "/proc/4", 0).map(|_| ()),
        Err(errno(Errno::ENOENT))
    );
}

#[test]
fn proc_pid_files_describe_the_process() {
    let mut session = Session::new();
    let image = ProcessImage {
        path: b"/usr/bin/node".to_vec(),
        argv: vec![b"node".to_vec(), b"server.js".to_vec()],
        ..ProcessImage::default()
    };
    let child = session
        .kernel
        .create_process(Pid::INIT, image)
        .expect("init exists");
    let pid = child.as_u32();
    assert_eq!(
        session.read_file(&format!("/proc/{pid}/cmdline")),
        Ok(b"node\0server.js\0".to_vec())
    );
    assert_eq!(
        session.readlink(&format!("/proc/{pid}/exe")),
        Ok(b"/usr/bin/node".to_vec())
    );
    assert_eq!(
        session.readlink("/proc/1/exe"),
        Err(errno(Errno::ENOENT)),
        "init has no executable"
    );
    let stat = String::from_utf8(
        session
            .read_file(&format!("/proc/{pid}/stat"))
            .expect("stat"),
    )
    .expect("utf8");
    let fields: Vec<&str> = stat.trim_end().split(' ').collect();
    assert_eq!(fields.len(), 52, "Linux /proc/<pid>/stat has 52 fields");
    let pid_text = pid.to_string();
    assert_eq!(
        (fields[0], fields[1], fields[3]),
        (pid_text.as_str(), "(node)", "1")
    );
    assert_eq!(
        session.readlink(&format!("/proc/{pid}/cwd")),
        Ok(b"/".to_vec())
    );
}

#[test]
fn proc_fd_lists_open_descriptors_as_links_to_their_files() {
    let mut session = Session::new();
    session.write_file("/tmp/f", b"x");
    let read = session.open("/tmp/f", open::O_RDONLY);
    let write = session.open("/dev/null", open::O_WRONLY);
    let names = session.list("/proc/self/fd");
    let fds: Vec<&str> = names
        .iter()
        .skip(2)
        .map(|(name, _)| name.as_str())
        .collect();
    assert_eq!(fds, ["0", "1", "2"], "the listing's own descriptor is 2");
    assert_eq!(
        session.readlink(&format!("/proc/self/fd/{read}")),
        Ok(b"/tmp/f".to_vec())
    );
    assert_eq!(
        session.readlink(&format!("/proc/self/fd/{write}")),
        Ok(b"/dev/null".to_vec())
    );
    let link = stat(
        &mut session,
        &format!("/proc/self/fd/{read}"),
        at::AT_SYMLINK_NOFOLLOW,
    )
    .expect("link");
    assert_eq!(
        link.st_mode, 0o120500,
        "a read-only descriptor is lr-x------"
    );
    let link = stat(
        &mut session,
        &format!("/proc/self/fd/{write}"),
        at::AT_SYMLINK_NOFOLLOW,
    )
    .expect("link");
    assert_eq!(
        link.st_mode, 0o120300,
        "a write-only descriptor is l-wx------"
    );
}

#[test]
fn proc_system_files_report_host_facts() {
    let mut session = Session::new();
    let meminfo =
        String::from_utf8(session.read_file("/proc/meminfo").expect("meminfo")).expect("utf8");
    let total = format!("MemTotal:       {:>8} kB", TestHost::MEMORY / 1024);
    assert!(meminfo.lines().any(|line| line == total), "{meminfo}");
    assert!(
        meminfo
            .lines()
            .any(|line| line.starts_with("MemAvailable:"))
    );
    let cpuinfo =
        String::from_utf8(session.read_file("/proc/cpuinfo").expect("cpuinfo")).expect("utf8");
    let processors = cpuinfo
        .lines()
        .filter(|line| line.starts_with("processor\t: "))
        .count();
    assert_eq!(processors, usize::try_from(TestHost::CPUS).expect("small"));
    let stat = String::from_utf8(session.read_file("/proc/stat").expect("stat")).expect("utf8");
    let cpus = stat.lines().filter(|line| line.starts_with("cpu")).count();
    assert_eq!(
        cpus,
        usize::try_from(TestHost::CPUS).expect("small") + 1,
        "cpu plus one line per CPU"
    );
    assert!(
        stat.lines()
            .any(|line| line == format!("btime {}", TestHost::EPOCH_SECS))
    );
    let uptime =
        String::from_utf8(session.read_file("/proc/uptime").expect("uptime")).expect("utf8");
    let fields: Vec<f64> = uptime
        .split_whitespace()
        .map(|field| field.parse().expect("number"))
        .collect();
    assert_eq!(fields.len(), 2);
    assert!(fields.iter().all(|value| *value >= 0.0));
    let version = session.read_file("/proc/version").expect("version");
    assert!(version.starts_with(b"Linux version 6.12.0-nuriteo "));
}

#[test]
fn proc_refuses_changes_and_writes() {
    let mut session = Session::new();
    assert_eq!(
        session.open("/proc/meminfo", open::O_WRONLY),
        errno(Errno::EACCES)
    );
    let mut mkdir = FrameBuilder::new(nr::MKDIRAT, 1);
    mkdir
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr("/proc/new"))
        .arg(2, 0o755);
    assert_eq!(session.ret(&mkdir), errno(Errno::ENOENT));
    let mut unlink = FrameBuilder::new(nr::UNLINKAT, 1);
    unlink
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr("/proc/self/stat"))
        .arg(2, 0);
    assert_eq!(session.ret(&unlink), errno(Errno::EPERM));
}

fn used_inodes(session: &mut Session, path: &str) -> u64 {
    let mut builder = FrameBuilder::new(nr::STATFS, 1);
    builder.input(0, &cstr(path)).output(1, Statfs::SIZE);
    let (ret, out) = session.run(&builder);
    assert_eq!(ret, 0, "statfs {path}");
    let fs = Statfs::decode(&out);
    fs.f_files - fs.f_ffree
}

#[test]
fn o_tmpfile_holds_an_unnamed_inode_until_the_last_close() {
    let mut session = Session::new();
    let before = used_inodes(&mut session, "/tmp");
    let fd = session.open("/tmp", open::O_TMPFILE | open::O_RDWR);
    assert!(fd >= 0, "O_TMPFILE on /tmp: {fd}");
    assert_eq!(used_inodes(&mut session, "/tmp"), before + 1);
    assert!(
        session
            .list("/tmp")
            .iter()
            .all(|(name, _)| name == "." || name == "..")
    );
    session.close(fd);
    assert_eq!(
        used_inodes(&mut session, "/tmp"),
        before,
        "the last close frees it"
    );
}

#[test]
fn o_tmpfile_checks_the_directory_first() {
    let mut session = Session::new();
    for (path, err) in [
        ("/missing", Errno::ENOENT),
        ("/etc/hostname", Errno::ENOTDIR),
        ("/etc", Errno::EACCES),
        ("/proc", Errno::EACCES),
    ] {
        assert_eq!(
            session.open(path, open::O_TMPFILE | open::O_RDWR),
            errno(err),
            "{path}"
        );
    }
}

/// The state field of `/proc/<pid>/stat`, read by `session`.
fn proc_state(session: &mut Session, pid: u32) -> String {
    let stat = session
        .read_file(&format!("/proc/{pid}/stat"))
        .expect("stat");
    let text = String::from_utf8(stat).expect("utf8");
    let after = text.rsplit_once(") ").expect("comm ends").1;
    after.split(' ').next().expect("state").to_string()
}

/// A read of an empty pipe of `task`'s own, which blocks.
fn empty_pipe_read(kernel: &mut Kernel, task: TaskId) -> Vec<u8> {
    let mut pipe = FrameBuilder::new(nr::PIPE2, 1);
    pipe.output(0, 8).arg(1, 0);
    let (ret, fds) = common::call(kernel, task, &pipe);
    assert_eq!(ret, 0);
    let read_end = i32::from_le_bytes(fds[..4].try_into().expect("4 bytes"));
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, i64::from(read_end)).output(1, 8).arg(2, 8);
    read.build()
}

#[test]
fn proc_stat_reports_a_process_blocked_in_a_syscall_as_sleeping() {
    let mut session = Session::new();
    let parent = Pid::from_raw(session.task.as_u32());
    let reader = session
        .kernel
        .create_process(parent, ProcessImage::default())
        .expect("a child");
    let pid = reader.as_u32();
    assert_eq!(
        proc_state(&mut session, pid),
        "R",
        "a process between syscalls runs"
    );
    let read = empty_pipe_read(&mut session.kernel, reader);
    assert_eq!(
        session.kernel.submit(reader, Slot::Sync, read),
        SysOutcome::Blocked
    );
    assert_eq!(
        proc_state(&mut session, pid),
        "S",
        "a read on an empty pipe sleeps"
    );

    let holder = session
        .kernel
        .create_process(parent, ProcessImage::default())
        .expect("another child");
    let held = empty_pipe_read(&mut session.kernel, holder);
    assert_eq!(
        session.kernel.submit(holder, Slot::Park, held),
        SysOutcome::Blocked
    );
    assert_eq!(
        proc_state(&mut session, holder.as_u32()),
        "R",
        "a call held on the park slot leaves the thread running"
    );
}

#[test]
fn o_tmpfile_works_in_a_removed_directory_that_linkat_cannot_name_into() {
    let mut session = Session::new();
    let mut mkdir = FrameBuilder::new(nr::MKDIRAT, 1);
    mkdir
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr("/tmp/removed"))
        .arg(2, 0o755);
    assert_eq!(session.ret(&mkdir), 0);
    let dir = session.open("/tmp/removed", open::O_RDONLY | open::O_DIRECTORY);
    let mut rmdir = FrameBuilder::new(nr::UNLINKAT, 1);
    rmdir
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr("/tmp/removed"))
        .arg(2, i64::from(at::AT_REMOVEDIR));
    assert_eq!(session.ret(&rmdir), 0);
    let mut tmpfile = FrameBuilder::new(nr::OPENAT, 1);
    tmpfile
        .arg(0, dir)
        .input(1, &cstr("."))
        .arg(2, i64::from(open::O_TMPFILE | open::O_RDWR))
        .arg(3, 0o600);
    let fd = session.ret(&tmpfile);
    assert!(fd >= 0, "O_TMPFILE in a removed directory: {fd}");
    let mut link = FrameBuilder::new(nr::LINKAT, 1);
    link.arg(0, fd)
        .input(1, &cstr(""))
        .arg(2, dir)
        .input(3, &cstr("x"))
        .arg(4, i64::from(at::AT_EMPTY_PATH));
    assert_eq!(session.ret(&link), errno(Errno::ENOENT));
}
