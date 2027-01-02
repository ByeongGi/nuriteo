//! Landlock: rulesets, the layers a thread restricts itself with, and what they deny.

#![cfg(feature = "kernel")]

mod common;

use common::{Session, cstr, errno, len};
use system_core::abi::{Errno, FrameBuilder, SpawnBlock, at, nr, open};
use system_core::host::TestHost;
use system_core::{Pid, TaskId};

const EXECUTE: u64 = 1 << 0;
const WRITE_FILE: u64 = 1 << 1;
const READ_FILE: u64 = 1 << 2;
const READ_DIR: u64 = 1 << 3;
const REMOVE_DIR: u64 = 1 << 4;
const REMOVE_FILE: u64 = 1 << 5;
const MAKE_DIR: u64 = 1 << 7;
const MAKE_REG: u64 = 1 << 8;
const MAKE_SOCK: u64 = 1 << 9;
const MAKE_FIFO: u64 = 1 << 10;
const MAKE_SYM: u64 = 1 << 12;
const REFER: u64 = 1 << 13;
const TRUNCATE: u64 = 1 << 14;

const PR_SET_NO_NEW_PRIVS: i64 = 38;
const S_IFIFO: i64 = 0o010_000;

fn create(session: &mut Session, attr: &[u8], flags: i64) -> i64 {
    let mut frame = FrameBuilder::new(nr::LANDLOCK_CREATE_RULESET, 1);
    frame.input(0, attr).arg(1, len(attr.len())).arg(2, flags);
    session.ret(&frame)
}

fn ruleset(session: &mut Session, handled: u64) -> i64 {
    let fd = create(session, &handled.to_le_bytes(), 0);
    assert!(fd >= 0, "ruleset: {fd}");
    fd
}

fn add(session: &mut Session, ruleset: i64, kind: i64, attr: &[u8], flags: i64) -> i64 {
    let mut frame = FrameBuilder::new(nr::LANDLOCK_ADD_RULE, 1);
    frame
        .arg(0, ruleset)
        .arg(1, kind)
        .input(2, attr)
        .arg(3, len(attr.len()))
        .arg(4, flags);
    session.ret(&frame)
}

fn beneath(allowed: u64, parent: i64) -> Vec<u8> {
    let mut attr = allowed.to_le_bytes().to_vec();
    attr.extend_from_slice(&i32::try_from(parent).expect("a descriptor").to_le_bytes());
    attr
}

/// Allows `allowed` beneath `path` in `ruleset`.
fn allow(session: &mut Session, ruleset: i64, path: &str, allowed: u64) {
    let parent = session.open(path, open::O_PATH);
    assert!(parent >= 0, "open {path}: {parent}");
    assert_eq!(
        add(session, ruleset, 1, &beneath(allowed, parent), 0),
        0,
        "{path}"
    );
    session.close(parent);
}

fn restrict(session: &mut Session, ruleset: i64, flags: i64) -> i64 {
    let mut frame = FrameBuilder::new(nr::LANDLOCK_RESTRICT_SELF, 1);
    frame.arg(0, ruleset).arg(1, flags);
    session.ret(&frame)
}

fn no_new_privs(session: &mut Session) {
    let mut frame = FrameBuilder::new(nr::PRCTL, 1);
    frame.arg(0, PR_SET_NO_NEW_PRIVS).arg(1, 1);
    assert_eq!(session.ret(&frame), 0);
}

/// Restricts the session's task to `rules` under a ruleset handling `handled`.
fn confine(session: &mut Session, handled: u64, rules: &[(&str, u64)]) {
    let fd = ruleset(session, handled);
    for (path, allowed) in rules {
        allow(session, fd, path, *allowed);
    }
    no_new_privs(session);
    assert_eq!(restrict(session, fd, 0), 0);
    session.close(fd);
}

fn at_path(number: u32, path: &str, last: i64) -> FrameBuilder {
    let mut frame = FrameBuilder::new(number, 1);
    frame
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(path))
        .arg(2, last);
    frame
}

fn mkdir(session: &mut Session, path: &str) -> i64 {
    session.ret(&at_path(nr::MKDIRAT, path, 0o755))
}

fn unlink(session: &mut Session, path: &str) -> i64 {
    session.ret(&at_path(nr::UNLINKAT, path, 0))
}

fn rmdir(session: &mut Session, path: &str) -> i64 {
    session.ret(&at_path(nr::UNLINKAT, path, i64::from(at::AT_REMOVEDIR)))
}

fn two_paths(number: u32, from: &str, to: &str) -> FrameBuilder {
    let mut frame = FrameBuilder::new(number, 1);
    frame
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(from))
        .arg(2, i64::from(at::AT_FDCWD))
        .input(3, &cstr(to))
        .arg(4, 0);
    frame
}

fn rename(session: &mut Session, from: &str, to: &str) -> i64 {
    session.ret(&two_paths(nr::RENAMEAT2, from, to))
}

fn link(session: &mut Session, from: &str, to: &str) -> i64 {
    session.ret(&two_paths(nr::LINKAT, from, to))
}

fn symlink(session: &mut Session, target: &str, path: &str) -> i64 {
    let mut frame = FrameBuilder::new(nr::SYMLINKAT, 1);
    frame
        .input(0, &cstr(target))
        .arg(1, i64::from(at::AT_FDCWD))
        .input(2, &cstr(path));
    session.ret(&frame)
}

fn ftruncate(session: &mut Session, fd: i64, length: i64) -> i64 {
    let mut frame = FrameBuilder::new(nr::FTRUNCATE, 1);
    frame.arg(0, fd).arg(1, length);
    session.ret(&frame)
}

fn write(session: &mut Session, fd: i64, data: &[u8]) -> i64 {
    let mut frame = FrameBuilder::new(nr::WRITE, 1);
    frame.arg(0, fd).input(1, data).arg(2, len(data.len()));
    session.ret(&frame)
}

/// A session with `/tmp/open/a`, `/tmp/closed/b` and the empty `/tmp/other`.
fn tree() -> Session {
    let mut session = Session::new();
    for dir in ["/tmp/open", "/tmp/closed", "/tmp/other"] {
        assert_eq!(mkdir(&mut session, dir), 0);
    }
    session.write_file("/tmp/open/a", b"a");
    session.write_file("/tmp/closed/b", b"b");
    session
}

const EACCES: i64 = -13;

#[test]
fn a_ruleset_is_made_of_the_accesses_this_version_knows() {
    let mut session = Session::new();
    assert_eq!(create(&mut session, &[], 1), 3);
    assert_eq!(
        create(&mut session, &READ_FILE.to_le_bytes(), 1),
        errno(Errno::EINVAL)
    );
    assert_eq!(create(&mut session, &[], 2), errno(Errno::EINVAL));
    assert_eq!(create(&mut session, &[4, 0, 0, 0], 0), errno(Errno::EINVAL));
    assert_eq!(
        create(&mut session, &0u64.to_le_bytes(), 0),
        errno(Errno::ENOMSG)
    );
    assert_eq!(
        create(&mut session, &(1u64 << 15).to_le_bytes(), 0),
        errno(Errno::EINVAL)
    );
    // The struct of a later version, asking nothing of what came after this one.
    let mut later = READ_FILE.to_le_bytes().to_vec();
    later.extend_from_slice(&[0; 16]);
    let fd = create(&mut session, &later, 0);
    assert!(fd >= 0, "{fd}");
    later[8] = 1;
    assert_eq!(create(&mut session, &later, 0), errno(Errno::E2BIG));

    // The descriptor closes on exec, and is not read or written.
    let mut getfd = FrameBuilder::new(nr::FCNTL, 1);
    getfd.arg(0, fd).arg(1, 1);
    assert_eq!(session.ret(&getfd), 1);
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, fd).output(1, 8).arg(2, 8);
    assert_eq!(session.ret(&read), errno(Errno::EINVAL));
    assert_eq!(write(&mut session, fd, b"x"), errno(Errno::EINVAL));
}

#[test]
fn a_rule_allows_handled_accesses_beneath_a_file_of_a_hierarchy() {
    let mut session = tree();
    let fd = ruleset(&mut session, READ_FILE | READ_DIR);
    let dir = session.open("/tmp/open", open::O_PATH);
    let file = session.open("/tmp/open/a", open::O_PATH);
    let rule = beneath(READ_FILE, dir);
    assert_eq!(add(&mut session, fd, 1, &rule, 1), errno(Errno::EINVAL));
    assert_eq!(add(&mut session, dir, 1, &rule, 0), errno(Errno::EBADFD));
    assert_eq!(add(&mut session, 99, 1, &rule, 0), errno(Errno::EBADF));
    assert_eq!(add(&mut session, fd, 2, &rule, 0), errno(Errno::EINVAL));
    assert_eq!(
        add(&mut session, fd, 1, &beneath(0, dir), 0),
        errno(Errno::ENOMSG)
    );
    assert_eq!(
        add(&mut session, fd, 1, &beneath(WRITE_FILE, dir), 0),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        add(&mut session, fd, 1, &beneath(READ_FILE, -1), 0),
        errno(Errno::EBADF)
    );
    let mut pipe = FrameBuilder::new(nr::PIPE2, 1);
    pipe.output(0, 8).arg(1, 0);
    let (ret, ends) = session.run(&pipe);
    assert_eq!(ret, 0);
    let end = i64::from(i32::from_le_bytes(ends[..4].try_into().expect("an end")));
    assert_eq!(
        add(&mut session, fd, 1, &beneath(READ_FILE, end), 0),
        errno(Errno::EBADFD)
    );
    // A file that is not a directory takes the accesses of a file only.
    assert_eq!(
        add(&mut session, fd, 1, &beneath(READ_DIR, file), 0),
        errno(Errno::EINVAL)
    );
    assert_eq!(add(&mut session, fd, 1, &beneath(READ_FILE, file), 0), 0);
    assert_eq!(add(&mut session, fd, 1, &rule, 0), 0);
}

#[test]
fn restricting_needs_no_new_privs_and_takes_sixteen_layers() {
    let mut session = Session::new();
    let fd = ruleset(&mut session, READ_DIR | EXECUTE);
    assert_eq!(restrict(&mut session, fd, 0), errno(Errno::EPERM));
    no_new_privs(&mut session);
    assert_eq!(restrict(&mut session, fd, 1), errno(Errno::EINVAL));
    let other = session.open("/tmp", open::O_PATH);
    assert_eq!(restrict(&mut session, other, 0), errno(Errno::EBADFD));
    assert_eq!(restrict(&mut session, 99, 0), errno(Errno::EBADF));
    // The ruleset handles nothing the calls below need.
    let fd = ruleset(&mut session, MAKE_FIFO);
    for layer in 0..16 {
        assert_eq!(restrict(&mut session, fd, 0), 0, "layer {layer}");
    }
    assert_eq!(restrict(&mut session, fd, 0), errno(Errno::E2BIG));
}

#[test]
fn a_layer_denies_what_it_handles_outside_its_rules() {
    let mut session = tree();
    assert_eq!(symlink(&mut session, "/tmp/open/a", "/tmp/closed/in"), 0);
    assert_eq!(symlink(&mut session, "/tmp/closed/b", "/tmp/open/out"), 0);
    let held = session.open("/tmp/closed/b", open::O_RDWR);
    confine(
        &mut session,
        READ_FILE | WRITE_FILE | READ_DIR | MAKE_REG | MAKE_DIR | REMOVE_FILE | REMOVE_DIR,
        &[("/tmp/open", READ_FILE | READ_DIR | MAKE_REG)],
    );
    assert_eq!(session.read_file("/tmp/open/a").expect("allowed"), b"a");
    assert_eq!(session.open("/tmp/open/a", open::O_WRONLY), EACCES);
    assert_eq!(session.open("/tmp/open/a", open::O_RDWR), EACCES);
    assert_eq!(session.open("/tmp/closed/b", open::O_RDONLY), EACCES);
    let dir = open::O_RDONLY | open::O_DIRECTORY;
    assert!(session.open("/tmp/open", dir) >= 0);
    assert_eq!(session.open("/tmp/closed", dir), EACCES);
    assert_eq!(session.open("/tmp", dir), EACCES);

    // A file is where its name is, whatever link led there.
    assert_eq!(session.read_file("/tmp/closed/in").expect("allowed"), b"a");
    assert_eq!(session.open("/tmp/open/out", open::O_RDONLY), EACCES);

    // Making and removing are asked of the directory.
    let made = session.open("/tmp/open/new", open::O_CREAT | open::O_RDONLY);
    assert!(made >= 0, "{made}");
    assert_eq!(
        session.open("/tmp/closed/new", open::O_CREAT | open::O_RDONLY),
        EACCES
    );
    assert_eq!(mkdir(&mut session, "/tmp/open/dir"), EACCES);
    assert_eq!(unlink(&mut session, "/tmp/open/a"), EACCES);
    assert_eq!(rmdir(&mut session, "/tmp/other"), EACCES);

    // What the layer does not handle, and what asks no access, is as before.
    assert_eq!(symlink(&mut session, "x", "/tmp/closed/sym"), 0);
    assert!(session.open("/tmp/closed/b", open::O_PATH) >= 0);
    let mut stat = FrameBuilder::new(nr::NEWFSTATAT, 1);
    stat.arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr("/tmp/closed/b"))
        .output(2, 128)
        .arg(3, 0);
    assert_eq!(session.ret(&stat), 0);
    // A descriptor from before keeps what it could do.
    assert_eq!(write(&mut session, held, b"more"), 4);
    assert_eq!(ftruncate(&mut session, held, 1), 0);
}

#[test]
fn every_layer_must_allow_and_none_is_lifted() {
    let mut session = tree();
    confine(
        &mut session,
        READ_FILE,
        &[("/tmp/open", READ_FILE), ("/tmp/closed", READ_FILE)],
    );
    assert!(session.read_file("/tmp/closed/b").is_ok());
    confine(&mut session, READ_FILE, &[("/tmp/open", READ_FILE)]);
    assert!(session.read_file("/tmp/open/a").is_ok());
    assert_eq!(session.read_file("/tmp/closed/b"), Err(EACCES));
    // A later layer that allows it again does not bring it back.
    confine(&mut session, WRITE_FILE, &[("/tmp", WRITE_FILE)]);
    assert_eq!(session.read_file("/tmp/closed/b"), Err(EACCES));
}

#[test]
fn truncating_is_its_own_access_and_stays_with_the_descriptor() {
    let mut session = tree();
    confine(
        &mut session,
        WRITE_FILE | TRUNCATE,
        &[
            ("/tmp/open", WRITE_FILE),
            ("/tmp/closed", WRITE_FILE | TRUNCATE),
        ],
    );
    let fd = session.open("/tmp/open/a", open::O_WRONLY);
    assert!(fd >= 0, "{fd}");
    assert_eq!(write(&mut session, fd, b"xy"), 2);
    assert_eq!(ftruncate(&mut session, fd, 0), EACCES);
    assert_eq!(
        session.open("/tmp/open/a", open::O_WRONLY | open::O_TRUNC),
        EACCES
    );
    let fd = session.open("/tmp/closed/b", open::O_WRONLY | open::O_TRUNC);
    assert!(fd >= 0, "{fd}");
    assert_eq!(ftruncate(&mut session, fd, 4), 0);
    // A file that is made now has nothing to cut, and may not be cut later.
    let flags = open::O_WRONLY | open::O_TRUNC | open::O_CREAT;
    let fd = session.open("/tmp/open/new", flags);
    assert!(fd >= 0, "{fd}");
    assert_eq!(ftruncate(&mut session, fd, 0), EACCES);
    let fd = session.open("/tmp/open", open::O_RDWR | open::O_TMPFILE);
    assert!(fd >= 0, "{fd}");
    assert_eq!(ftruncate(&mut session, fd, 0), EACCES);
}

#[test]
fn who_is_in_a_domain_neither_mounts_nor_looks_into_who_is_not() {
    let mut session = tree();
    let free = session.task;
    // A user and a mount namespace of its own, where it may mount.
    let mut frame = FrameBuilder::new(nr::UNSHARE, 1);
    frame.arg(0, 0x1002_0000);
    assert_eq!(session.ret(&frame), 0);
    let fork = |session: &mut Session| {
        let mut frame = FrameBuilder::new(nr::NURITEO_FORK, 1);
        frame.arg(0, 0).arg(1, 0).arg(2, 17);
        let pid = session.ret(&frame);
        TaskId::main(Pid::from_raw(u32::try_from(pid).expect("a child")))
    };
    let caged = fork(&mut session);
    session.task = caged;
    let fd = ruleset(&mut session, READ_FILE);
    assert_eq!(restrict(&mut session, fd, 0), 0);
    let within = fork(&mut session);
    let kcmp = |session: &mut Session, task: TaskId, other: TaskId| {
        session.task = task;
        let mut frame = FrameBuilder::new(nr::KCMP, 1);
        let of = |task: TaskId| i64::from(task.as_u32());
        frame.arg(0, of(other)).arg(1, of(other)).arg(2, 1);
        session.ret(&frame)
    };
    for (task, other, lets) in [
        (free, caged, true),
        (free, within, true),
        (caged, within, true),
        (within, caged, true),
        (caged, free, false),
    ] {
        let want = if lets { 0 } else { errno(Errno::EPERM) };
        assert_eq!(kcmp(&mut session, task, other), want, "{task:?} {other:?}");
    }
    let mount = |session: &mut Session, task: TaskId| {
        session.task = task;
        let mut frame = FrameBuilder::new(nr::MOUNT, 1);
        frame
            .input(0, &cstr("t"))
            .input(1, &cstr("/tmp/open"))
            .input(2, &cstr("tmpfs"))
            .arg(3, 0)
            .input(4, &cstr(""));
        session.ret(&frame)
    };
    assert_eq!(mount(&mut session, caged), errno(Errno::EPERM));
    assert_eq!(mount(&mut session, free), 0);
    session.task = caged;
    let mut frame = FrameBuilder::new(nr::UMOUNT2, 1);
    frame.input(0, &cstr("/tmp/closed")).arg(1, 0);
    assert_eq!(session.ret(&frame), errno(Errno::EINVAL), "no mount");
    let mut frame = FrameBuilder::new(nr::UMOUNT2, 1);
    frame.input(0, &cstr("/tmp/open")).arg(1, 0);
    assert_eq!(session.ret(&frame), errno(Errno::EPERM));
}

#[test]
fn moving_between_directories_needs_refer_and_gains_nothing() {
    let mut session = Session::new();
    for dir in ["full", "less", "plain", "keep", "bare"] {
        assert_eq!(mkdir(&mut session, &format!("/tmp/{dir}")), 0);
    }
    for file in ["full/f", "full/x", "full/y", "less/l", "keep/k"] {
        session.write_file(&format!("/tmp/{file}"), b"x");
    }
    let moves = MAKE_REG | REMOVE_FILE | REFER;
    confine(
        &mut session,
        moves | READ_FILE,
        &[
            ("/tmp/full", moves | READ_FILE),
            ("/tmp/less", moves),
            ("/tmp/plain", MAKE_REG | REMOVE_FILE),
            ("/tmp/keep", MAKE_REG),
            ("/tmp/bare", REFER),
        ],
    );
    // In one directory a file is removed and made.
    assert_eq!(rename(&mut session, "/tmp/full/f", "/tmp/full/g"), 0);
    assert_eq!(rename(&mut session, "/tmp/keep/k", "/tmp/keep/j"), EACCES);
    // To a directory that allows no more on it.
    assert_eq!(rename(&mut session, "/tmp/full/g", "/tmp/less/g"), 0);
    assert_eq!(link(&mut session, "/tmp/full/x", "/tmp/less/x"), 0);
    // Not to one that would let it be read.
    assert_eq!(
        rename(&mut session, "/tmp/less/l", "/tmp/full/l"),
        errno(Errno::EXDEV)
    );
    assert_eq!(
        link(&mut session, "/tmp/less/l", "/tmp/full/l"),
        errno(Errno::EXDEV)
    );
    // Not to or from a directory without the right to reparent.
    assert_eq!(
        rename(&mut session, "/tmp/full/y", "/tmp/plain/y"),
        errno(Errno::EXDEV)
    );
    // A file that may not be made there is refused as such.
    assert_eq!(rename(&mut session, "/tmp/full/y", "/tmp/bare/y"), EACCES);
    assert_eq!(link(&mut session, "/tmp/full/y", "/tmp/bare/y"), EACCES);
}

#[test]
fn a_layer_that_does_not_handle_reparenting_denies_it() {
    let mut session = Session::new();
    for dir in ["/tmp/one", "/tmp/two"] {
        assert_eq!(mkdir(&mut session, dir), 0);
    }
    session.write_file("/tmp/one/f", b"x");
    confine(&mut session, READ_FILE, &[("/tmp", READ_FILE)]);
    assert_eq!(rename(&mut session, "/tmp/one/f", "/tmp/one/g"), 0);
    assert_eq!(
        rename(&mut session, "/tmp/one/g", "/tmp/two/g"),
        errno(Errno::EXDEV)
    );
    assert_eq!(
        link(&mut session, "/tmp/one/g", "/tmp/two/h"),
        errno(Errno::EXDEV)
    );
    assert_eq!(link(&mut session, "/tmp/one/g", "/tmp/one/h"), 0);
}

#[test]
fn nodes_and_sockets_are_made_by_their_own_rights() {
    let mut session = tree();
    confine(
        &mut session,
        MAKE_FIFO | MAKE_SOCK | MAKE_SYM,
        &[("/tmp/open", MAKE_FIFO)],
    );
    let fifo = |path: &str| {
        let mut frame = at_path(nr::MKNODAT, path, S_IFIFO | 0o600);
        frame.arg(3, 0);
        frame
    };
    assert_eq!(session.ret(&fifo("/tmp/open/fifo")), 0);
    assert_eq!(session.ret(&fifo("/tmp/closed/fifo")), EACCES);
    assert_eq!(symlink(&mut session, "x", "/tmp/open/sym"), EACCES);
    // A regular file is not handled.
    let mut plain = at_path(nr::MKNODAT, "/tmp/closed/plain", 0o600);
    plain.arg(3, 0);
    assert_eq!(session.ret(&plain), 0);
}

#[test]
fn what_a_thread_starts_is_in_its_domain_and_runs_what_it_may() {
    let host = TestHost::default();
    let runners = host.runners();
    let mut session = Session::with_host(host);
    for dir in ["/tmp/bin", "/tmp/data"] {
        assert_eq!(mkdir(&mut session, dir), 0);
    }
    for path in ["/tmp/bin/tool.wasm", "/tmp/data/tool.wasm"] {
        session.write_file(path, b"\0asm\x01\0\0\0");
        assert_eq!(session.ret(&at_path(nr::FCHMODAT, path, 0o755)), 0);
    }
    let before = session
        .kernel
        .create_thread(session.task)
        .expect("a thread");
    confine(
        &mut session,
        EXECUTE | READ_FILE,
        &[("/tmp/bin", EXECUTE | READ_FILE)],
    );
    let spawn = |session: &mut Session, path: &str| {
        let bytes = SpawnBlock::new(&[b"tool"]).encode();
        let mut frame = FrameBuilder::new(nr::NURITEO_SPAWN, 1);
        frame
            .arg(0, i64::from(at::AT_FDCWD))
            .input(1, &cstr(path))
            .input(2, &bytes)
            .arg(3, len(bytes.len()));
        session.ret(&frame)
    };
    assert_eq!(spawn(&mut session, "/tmp/data/tool.wasm"), EACCES);
    let child = spawn(&mut session, "/tmp/bin/tool.wasm");
    assert!(child > 0, "{child}");
    assert_eq!(runners.started().len(), 1);

    let main = session.task;
    let after = session.kernel.create_thread(main).expect("a thread");
    let child = TaskId::main(Pid::from_raw(u32::try_from(child).expect("a pid")));
    for (task, denied) in [(after, true), (child, true), (before, false)] {
        session.task = task;
        let read = session.read_file("/tmp/data/tool.wasm");
        assert_eq!(read.is_err(), denied, "{task:?}");
        assert!(session.read_file("/tmp/bin/tool.wasm").is_ok());
    }
}
