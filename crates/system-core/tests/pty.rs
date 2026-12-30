//! Ptys through the syscall surface: open, line discipline, job control signals, hangup.

#![cfg(feature = "kernel")]

mod common;

use common::{Session, cstr, errno};
use system_core::abi::{
    Errno, FrameBuilder, SpawnBlock, Termios, at, ioctl, nr, open, signal, termios,
};
use system_core::host::TestHost;
use system_core::{Pid, ProcessImage, TaskId};

fn write(session: &mut Session, fd: i64, data: &[u8]) -> i64 {
    let mut frame = FrameBuilder::new(nr::WRITE, 1);
    frame
        .arg(0, fd)
        .input(1, data)
        .arg(2, i64::try_from(data.len()).expect("small"));
    session.ret(&frame)
}

fn read(session: &mut Session, fd: i64, len: usize) -> (i64, Vec<u8>) {
    let mut frame = FrameBuilder::new(nr::READ, 1);
    frame
        .arg(0, fd)
        .output(1, len)
        .arg(2, i64::try_from(len).expect("small"));
    let (n, out) = session.run(&frame);
    (n, out[..usize::try_from(n.max(0)).expect("small")].to_vec())
}

fn ioctl_int(session: &mut Session, fd: i64, request: u32, value: i32) -> i64 {
    let mut frame = FrameBuilder::new(nr::IOCTL, 1);
    frame
        .arg(0, fd)
        .arg(1, i64::from(request))
        .input(2, &value.to_le_bytes());
    session.ret(&frame)
}

/// Opens a master and its unlocked slave; returns both descriptors.
fn openpty(session: &mut Session) -> (i64, i64) {
    let master = session.open("/dev/ptmx", open::O_RDWR | open::O_NOCTTY);
    assert!(master >= 0, "open ptmx: {master}");
    assert_eq!(
        session.open("/dev/pts/0", open::O_RDWR),
        errno(Errno::EIO),
        "a new pty is locked"
    );
    assert_eq!(ioctl_int(session, master, ioctl::TIOCSPTLCK, 0), 0);
    let slave = session.open("/dev/pts/0", open::O_RDWR | open::O_NOCTTY);
    assert!(slave >= 0, "open slave: {slave}");
    (master, slave)
}

#[test]
fn canonical_lines_echo_through_the_master_and_raw_mode_reads_bytes() {
    let mut session = Session::new();
    let (master, slave) = openpty(&mut session);
    assert_eq!(write(&mut session, master, b"hi\r"), 3);
    assert_eq!(read(&mut session, slave, 64), (3, b"hi\n".to_vec()));
    assert_eq!(read(&mut session, master, 64), (4, b"hi\r\n".to_vec()));
    let mut get = FrameBuilder::new(nr::IOCTL, 1);
    get.arg(0, slave)
        .arg(1, i64::from(ioctl::TCGETS))
        .output(2, Termios::SIZE);
    let (_, out) = session.run(&get);
    let mut raw = Termios::decode(&out);
    raw.c_lflag &= !(termios::ICANON | termios::ECHO);
    let mut bytes = vec![0; Termios::SIZE];
    raw.encode(&mut bytes);
    let mut set = FrameBuilder::new(nr::IOCTL, 1);
    set.arg(0, slave)
        .arg(1, i64::from(ioctl::TCSETS))
        .input(2, &bytes);
    assert_eq!(session.ret(&set), 0);
    assert_eq!(write(&mut session, master, b"xy"), 2);
    assert_eq!(read(&mut session, slave, 1), (1, b"x".to_vec()));
    let mut unread = FrameBuilder::new(nr::IOCTL, 1);
    unread
        .arg(0, slave)
        .arg(1, i64::from(ioctl::FIONREAD))
        .output(2, 4);
    assert_eq!(session.run(&unread), (0, 1_i32.to_le_bytes().to_vec()));
}

#[test]
fn master_reads_fail_with_eio_once_the_slave_closes() {
    let mut session = Session::new();
    let (master, slave) = openpty(&mut session);
    assert_eq!(write(&mut session, slave, b"out\n"), 4);
    session.close(slave);
    assert_eq!(read(&mut session, master, 64), (5, b"out\r\n".to_vec()));
    assert_eq!(read(&mut session, master, 64).0, errno(Errno::EIO));
}

#[test]
fn closing_the_master_hangs_up_the_session_and_removes_the_node() {
    let host = TestHost::default();
    let mut session = Session::with_host(host);
    session.write_file("/tmp/tool", b"\0asm");
    let mut chmod = FrameBuilder::new(nr::FCHMODAT, 1);
    chmod
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr("/tmp/tool"))
        .arg(2, 0o755);
    session.ret(&chmod);
    let master = session.open("/dev/ptmx", open::O_RDWR);
    assert_eq!(ioctl_int(&mut session, master, ioctl::TIOCSPTLCK, 0), 0);
    let mut block = SpawnBlock::new(&[b"tool"]);
    block
        .setsid()
        .close(i32::try_from(master).expect("small"))
        .open(0, b"/dev/pts/0", open::O_RDWR, 0);
    let bytes = block.encode();
    let mut spawn = FrameBuilder::new(nr::NURITEO_SPAWN, 1);
    spawn
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr("/tmp/tool"))
        .input(2, &bytes)
        .arg(3, i64::try_from(bytes.len()).expect("small"));
    let pid = session.ret(&spawn);
    assert!(pid > 0, "spawn: {pid}");
    let parent = session.task;
    let leader = TaskId::main(Pid::from_raw(u32::try_from(pid).expect("a pid")));
    session.task = leader;
    let mut getsid = FrameBuilder::new(nr::IOCTL, 1);
    getsid
        .arg(0, 0)
        .arg(1, i64::from(ioctl::TIOCGSID))
        .output(2, 4);
    let (ret, out) = session.run(&getsid);
    assert_eq!(
        (ret, out),
        (0, u32::try_from(pid).expect("a pid").to_le_bytes().to_vec())
    );
    session.task = parent;
    session.close(master);
    assert_eq!(
        session.open("/dev/pts/0", open::O_RDWR),
        errno(Errno::ENOENT),
        "devpts removes the node with the master"
    );
    let mut wait = FrameBuilder::new(nr::WAIT4, 1);
    wait.arg(0, pid).output(1, 4).arg(2, 0);
    let (ret, out) = session.run(&wait);
    assert_eq!(ret, pid);
    assert_eq!(
        i32::from_le_bytes(out[..4].try_into().expect("4 bytes")),
        1,
        "SIGHUP killed the session leader"
    );
}

#[test]
fn vhangup_ends_what_is_open_on_the_terminal_and_leaves_it_to_open_again() {
    let mut session = Session::new();
    let vhangup = FrameBuilder::new(nr::VHANGUP, 1);
    assert_eq!(
        session.ret(&vhangup),
        errno(Errno::EPERM),
        "only root hangs up"
    );
    session.task = session
        .kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true)
        .expect("init exists");
    let setsid = FrameBuilder::new(nr::SETSID, 1);
    assert!(session.ret(&setsid) > 0);
    // The leader of the session does not end by the signal it is sent.
    common::ignore(&mut session.kernel, session.task, signal::SIGHUP);
    assert_eq!(session.ret(&vhangup), 0, "there is no terminal");

    let (master, slave) = openpty(&mut session);
    assert_eq!(ioctl_int(&mut session, slave, ioctl::TIOCSCTTY, 0), 0);
    assert_eq!(write(&mut session, master, b"typed\r"), 6);
    assert_eq!(session.ret(&vhangup), 0);
    assert_eq!(read(&mut session, slave, 8), (0, vec![]));
    assert_eq!(write(&mut session, slave, b"x"), errno(Errno::EIO));
    let no_tty = session.open("/dev/tty", open::O_RDWR);
    assert_eq!(no_tty, errno(Errno::ENXIO));

    let again = session.open("/dev/pts/0", open::O_RDWR | open::O_NOCTTY);
    assert!(again >= 0, "{again}");
    assert_eq!(write(&mut session, master, b"new\r"), 4);
    assert_eq!(read(&mut session, again, 8), (4, b"new\n".to_vec()));
}
