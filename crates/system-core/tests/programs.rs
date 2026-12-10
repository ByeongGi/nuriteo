//! Built-in program placeholders the host installs in `/bin` and `/usr/bin`.

#![cfg(feature = "kernel")]

mod common;

use common::{Session, errno};
use system_core::Kernel;
use system_core::abi::{Errno, FrameBuilder, Stat, nr, open};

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
