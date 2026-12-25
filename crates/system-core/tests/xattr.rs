//! Extended attributes: who may set which name space, and that they go with their inode.

#![cfg(feature = "kernel")]

mod common;

use common::{call, cstr, errno, openat};
use system_core::abi::{Errno, FrameBuilder, at, nr, open};
use system_core::{Kernel, Pid, ProcessImage, TaskId};

const PATH: &str = "/tmp/labelled";

fn boot() -> (Kernel, TaskId, TaskId) {
    let (mut kernel, user) = common::boot_first();
    let root = kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true)
        .expect("init exists");
    let made = call(
        &mut kernel,
        user,
        &openat(PATH, open::O_CREAT | open::O_RDWR, 0o644),
    )
    .0;
    assert!(made >= 0);
    (kernel, user, root)
}

fn set(kernel: &mut Kernel, task: TaskId, path: &str, name: &str, value: &[u8]) -> i64 {
    let mut frame = FrameBuilder::new(nr::SETXATTR, 1);
    frame
        .input(0, &cstr(path))
        .input(1, &cstr(name))
        .input(2, value)
        .arg(3, i64::try_from(value.len()).expect("a short value"))
        .arg(4, 0);
    call(kernel, task, &frame).0
}

/// The value of an attribute, or the error.
fn get(kernel: &mut Kernel, task: TaskId, path: &str, name: &str) -> Result<Vec<u8>, i64> {
    let mut frame = FrameBuilder::new(nr::GETXATTR, 1);
    frame
        .input(0, &cstr(path))
        .input(1, &cstr(name))
        .output(2, 64)
        .arg(3, 64);
    let (ret, out) = call(kernel, task, &frame);
    match usize::try_from(ret) {
        Ok(length) => Ok(out[..length].to_vec()),
        Err(_) => Err(ret),
    }
}

/// The names listed, joined by spaces.
fn list(kernel: &mut Kernel, task: TaskId, path: &str) -> String {
    let mut frame = FrameBuilder::new(nr::LISTXATTR, 1);
    frame.input(0, &cstr(path)).output(1, 128).arg(2, 128);
    let (ret, out) = call(kernel, task, &frame);
    let names = &out[..usize::try_from(ret).expect("a list")];
    let names: Vec<&str> = names
        .split(|byte| *byte == 0)
        .filter(|name| !name.is_empty())
        .map(|name| std::str::from_utf8(name).expect("a name"))
        .collect();
    names.join(" ")
}

fn remove(kernel: &mut Kernel, task: TaskId, path: &str, name: &str) -> i64 {
    let mut frame = FrameBuilder::new(nr::REMOVEXATTR, 1);
    frame.input(0, &cstr(path)).input(1, &cstr(name));
    call(kernel, task, &frame).0
}

fn unlink(kernel: &mut Kernel, task: TaskId, path: &str) {
    let mut frame = FrameBuilder::new(nr::UNLINKAT, 1);
    frame
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(path))
        .arg(2, 0);
    assert_eq!(call(kernel, task, &frame).0, 0);
}

#[test]
fn a_user_attribute_is_set_read_listed_and_removed() {
    let (mut kernel, user, _) = boot();
    assert_eq!(
        get(&mut kernel, user, PATH, "user.note"),
        Err(errno(Errno::ENODATA))
    );
    assert_eq!(set(&mut kernel, user, PATH, "user.note", b"kept"), 0);
    assert_eq!(set(&mut kernel, user, PATH, "user.empty", b""), 0);
    assert_eq!(
        get(&mut kernel, user, PATH, "user.note"),
        Ok(b"kept".to_vec())
    );
    assert_eq!(get(&mut kernel, user, PATH, "user.empty"), Ok(Vec::new()));
    assert_eq!(list(&mut kernel, user, PATH), "user.empty user.note");

    // No room asks for the size; too little is an error.
    let mut size = FrameBuilder::new(nr::GETXATTR, 1);
    size.input(0, &cstr(PATH))
        .input(1, &cstr("user.note"))
        .output(2, 0)
        .arg(3, 0);
    assert_eq!(call(&mut kernel, user, &size).0, 4);
    let mut short = FrameBuilder::new(nr::GETXATTR, 1);
    short
        .input(0, &cstr(PATH))
        .input(1, &cstr("user.note"))
        .output(2, 2)
        .arg(3, 2);
    assert_eq!(call(&mut kernel, user, &short).0, errno(Errno::ERANGE));

    assert_eq!(remove(&mut kernel, user, PATH, "user.note"), 0);
    assert_eq!(
        remove(&mut kernel, user, PATH, "user.note"),
        errno(Errno::ENODATA)
    );
    assert_eq!(list(&mut kernel, user, PATH), "user.empty");
    assert_eq!(
        set(&mut kernel, user, PATH, "user.big", &vec![0; 65537]),
        errno(Errno::E2BIG)
    );
    assert_eq!(
        set(
            &mut kernel,
            user,
            PATH,
            &format!("user.{}", "n".repeat(251)),
            b""
        ),
        errno(Errno::ERANGE)
    );
}

#[test]
fn the_name_space_says_who_may_set_an_attribute() {
    let (mut kernel, user, root) = boot();
    assert_eq!(
        set(&mut kernel, user, PATH, "trusted.key", b"x"),
        errno(Errno::EPERM)
    );
    assert_eq!(
        set(&mut kernel, user, PATH, "security.label", b"x"),
        errno(Errno::EPERM)
    );
    assert_eq!(
        set(&mut kernel, user, PATH, "system.posix_acl_access", b"x"),
        errno(Errno::EOPNOTSUPP)
    );
    assert_eq!(
        set(&mut kernel, user, PATH, "plain", b"x"),
        errno(Errno::EOPNOTSUPP)
    );
    assert_eq!(
        set(&mut kernel, user, PATH, "user.", b"x"),
        errno(Errno::EINVAL)
    );

    assert_eq!(set(&mut kernel, root, PATH, "trusted.key", b"secret"), 0);
    assert_eq!(set(&mut kernel, root, PATH, "security.label", b"public"), 0);
    assert_eq!(set(&mut kernel, user, PATH, "user.note", b"mine"), 0);
    // A user is not shown what is root's alone.
    assert_eq!(list(&mut kernel, user, PATH), "security.label user.note");
    assert_eq!(
        list(&mut kernel, root, PATH),
        "security.label trusted.key user.note"
    );
    assert_eq!(
        get(&mut kernel, user, PATH, "trusted.key"),
        Err(errno(Errno::ENODATA))
    );
    assert_eq!(
        get(&mut kernel, user, PATH, "security.label"),
        Ok(b"public".to_vec())
    );
    assert_eq!(
        get(&mut kernel, root, PATH, "trusted.key"),
        Ok(b"secret".to_vec())
    );

    // The mode of the file decides for user attributes: /etc/passwd is root's to write.
    assert_eq!(
        set(&mut kernel, user, "/etc/passwd", "user.note", b"x"),
        errno(Errno::EACCES)
    );
    assert_eq!(set(&mut kernel, root, "/etc/passwd", "user.note", b"x"), 0);
    assert_eq!(
        get(&mut kernel, user, "/etc/passwd", "user.note"),
        Ok(b"x".to_vec())
    );
    // /tmp is sticky: only its owner labels it.
    assert_eq!(
        set(&mut kernel, user, "/tmp", "user.note", b"x"),
        errno(Errno::EPERM)
    );
    assert_eq!(
        set(&mut kernel, user, "/proc/self/status", "user.note", b"x"),
        errno(Errno::EOPNOTSUPP)
    );
}

#[test]
fn attributes_go_with_the_inode_not_the_name() {
    let (mut kernel, user, _) = boot();
    assert_eq!(set(&mut kernel, user, PATH, "user.note", b"kept"), 0);
    let mut link = FrameBuilder::new(nr::LINKAT, 1);
    link.arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(PATH))
        .arg(2, i64::from(at::AT_FDCWD))
        .input(3, &cstr("/tmp/other-name"))
        .arg(4, 0);
    assert_eq!(call(&mut kernel, user, &link).0, 0);
    unlink(&mut kernel, user, PATH);
    assert_eq!(
        get(&mut kernel, user, "/tmp/other-name", "user.note"),
        Ok(b"kept".to_vec())
    );
    unlink(&mut kernel, user, "/tmp/other-name");
    // A new file, though it may get the freed inode, has none.
    let made = call(
        &mut kernel,
        user,
        &openat(PATH, open::O_CREAT | open::O_RDWR, 0o644),
    )
    .0;
    assert!(made >= 0);
    assert_eq!(list(&mut kernel, user, PATH), "");

    // By descriptor, and not through one opened with O_PATH.
    let mut by_fd = FrameBuilder::new(nr::FSETXATTR, 1);
    by_fd
        .arg(0, made)
        .input(1, &cstr("user.fd"))
        .input(2, b"v")
        .arg(3, 1)
        .arg(4, 0);
    assert_eq!(call(&mut kernel, user, &by_fd).0, 0);
    assert_eq!(get(&mut kernel, user, PATH, "user.fd"), Ok(b"v".to_vec()));
    let path_only = call(&mut kernel, user, &openat(PATH, open::O_PATH, 0)).0;
    let mut refused = FrameBuilder::new(nr::FLISTXATTR, 1);
    refused.arg(0, path_only).output(1, 16).arg(2, 16);
    assert_eq!(call(&mut kernel, user, &refused).0, errno(Errno::EBADF));
}
