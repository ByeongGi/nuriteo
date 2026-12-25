//! Built-in program placeholders the host installs in `/bin` and `/usr/bin`.

#![cfg(feature = "kernel")]

mod common;

use common::{Session, call, cstr, errno, openat};
use system_core::abi::{Errno, FrameBuilder, Stat, nr, open};
use system_core::{Kernel, PROGRAM_PLACEHOLDER, Pid, ProcessImage};

fn stat(session: &mut Session, path: &str) -> Result<Stat, i64> {
    let mut frame = FrameBuilder::new(nr::NEWFSTATAT, 1);
    frame
        .arg(0, -100)
        .input(1, &common::cstr(path))
        .output(2, Stat::SIZE)
        .arg(3, 0);
    let (ret, out) = session.run(&frame);
    if ret < 0 {
        return Err(ret);
    }
    Ok(Stat::decode(&out))
}

#[test]
fn bin_and_usr_bin_are_root_owned_directories() {
    let mut session = Session::new();
    for path in ["/bin", "/usr", "/usr/bin"] {
        let st = stat(&mut session, path).expect(path);
        assert_eq!(
            (st.st_mode & 0o170_777, st.st_uid, st.st_gid),
            (0o040_755, 0, 0),
            "{path}"
        );
    }
    let fd = session.open("/bin/mine", open::O_CREAT | open::O_WRONLY);
    assert_eq!(fd, errno(Errno::EACCES), "the user cannot write there");
}

#[test]
fn the_host_installs_executable_placeholders_that_spawn_as_scripts() {
    let mut session = Session::new();
    let kernel: &mut Kernel = &mut session.kernel;
    assert_eq!(kernel.install_program(b"/bin/echo"), Ok(()));
    assert_eq!(kernel.install_program(b"/usr/bin/env"), Ok(()));
    assert_eq!(
        kernel.install_program(b"/bin/echo"),
        Ok(()),
        "installing twice is fine"
    );
    for refused in [
        &b"/home/user/x"[..],
        b"/bin",
        b"/bin/",
        b"/bin/a/b",
        b"bin/echo",
        b"/usr/local/bin/node",
        b"/bin/..",
    ] {
        assert_eq!(
            kernel.install_program(refused),
            Err(Errno::EINVAL),
            "{}",
            String::from_utf8_lossy(refused)
        );
    }
    let st = stat(&mut session, "/bin/echo").expect("installed");
    assert_eq!(
        (st.st_mode & 0o170_777, st.st_uid),
        (0o100_755, 0),
        "a root-owned executable"
    );
}

/// What `path` holds, read by `task`.
fn read(kernel: &mut Kernel, task: system_core::TaskId, path: &str) -> Vec<u8> {
    let (fd, _) = call(kernel, task, &openat(path, open::O_RDONLY, 0));
    assert!(fd >= 0, "open {path}");
    let mut frame = FrameBuilder::new(nr::READ, 1);
    frame.arg(0, fd).output(1, 64).arg(2, 64);
    let (count, out) = call(kernel, task, &frame);
    out[..usize::try_from(count).expect("a count")].to_vec()
}

const SHELL: &[u8] = b"\x7fELF of a distribution";

#[test]
fn a_program_root_put_at_the_name_stays_and_a_placeholder_fills_only_what_is_free() {
    let mut session = Session::new();
    let kernel: &mut Kernel = &mut session.kernel;
    let root = kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true)
        .expect("init exists");
    // A distribution's shell, and its `awk` as a link to it.
    let create = open::O_CREAT | open::O_WRONLY;
    let (fd, _) = call(kernel, root, &openat("/bin/sh", create, 0o755));
    let mut write = FrameBuilder::new(nr::WRITE, 1);
    let written = i64::try_from(SHELL.len()).expect("a short file");
    write.arg(0, fd).input(1, SHELL).arg(2, written);
    assert_eq!(call(kernel, root, &write).0, written);
    let mut link = FrameBuilder::new(nr::SYMLINKAT, 1);
    link.input(0, &cstr("sh"))
        .arg(1, -100)
        .input(2, &cstr("/usr/bin/awk"));
    assert_eq!(call(kernel, root, &link).0, 0);

    for path in [&b"/bin/sh"[..], b"/usr/bin/awk", b"/bin/echo"] {
        assert_eq!(kernel.install_program(path), Ok(()));
    }
    assert_eq!(read(kernel, root, "/bin/sh"), SHELL);
    let mut readlink = FrameBuilder::new(nr::READLINKAT, 1);
    readlink
        .arg(0, -100)
        .input(1, &cstr("/usr/bin/awk"))
        .output(2, 16)
        .arg(3, 16);
    let (length, target) = call(kernel, root, &readlink);
    assert_eq!((length, &target[..2]), (2, &b"sh"[..]), "still the link");
    assert_eq!(read(kernel, root, "/bin/echo"), PROGRAM_PLACEHOLDER);
}
