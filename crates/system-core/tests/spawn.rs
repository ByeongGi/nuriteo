//! `nuriteo_spawn` as the driver and host see it: images, inheritance, and start failures.

#![cfg(feature = "kernel")]

mod common;

use common::{Session, cstr, errno};
use system_core::abi::{Errno, FrameBuilder, SpawnBlock, at, fcntl, nr, open};
use system_core::host::{HostEvent, TestHost, TestRunners};
use system_core::{ImageKind, Pid, ProcessImage, TaskId};

fn boot() -> (Session, TestRunners) {
    let host = TestHost::default();
    let runners = host.runners();
    let mut session = Session::with_host(host);
    for (path, mode, data) in [
        ("/tmp/tool.wasm", 0o755, b"\0asm\x01\0\0\0".as_slice()),
        ("/tmp/env", 0o755, b"built-in"),
        (
            "/tmp/script",
            0o755,
            b"#!/tmp/env node --flag\nconsole.log(1)\n",
        ),
        ("/tmp/plain", 0o644, b"#!/tmp/env\n"),
        ("/tmp/empty", 0o755, b""),
    ] {
        session.write_file(path, data);
        let mut chmod = FrameBuilder::new(nr::FCHMODAT, 1);
        chmod
            .arg(0, i64::from(at::AT_FDCWD))
            .input(1, &cstr(path))
            .arg(2, mode);
        assert_eq!(session.ret(&chmod), 0, "chmod {path}");
    }
    (session, runners)
}

fn spawn(session: &mut Session, path: &str, block: &SpawnBlock) -> i64 {
    let bytes = block.encode();
    let mut frame = FrameBuilder::new(nr::NURITEO_SPAWN, 1);
    frame
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(path))
        .input(2, &bytes)
        .arg(3, i64::try_from(bytes.len()).expect("small"));
    session.ret(&frame)
}

fn wait4(session: &mut Session, pid: i64) -> (i64, i32) {
    let mut frame = FrameBuilder::new(nr::WAIT4, 1);
    frame.arg(0, pid).output(1, 4).arg(2, 0);
    let (ret, out) = session.run(&frame);
    (
        ret,
        i32::from_le_bytes(out[..4].try_into().expect("4 bytes")),
    )
}

fn task(pid: i64) -> TaskId {
    TaskId::main(Pid::from_raw(u32::try_from(pid).expect("a pid")))
}

#[test]
fn scripts_resolve_to_their_interpreter_and_the_host_starts_the_image() {
    let (mut session, runners) = boot();
    let mut block = SpawnBlock::new(&[b"script", b"arg"]);
    block.env(&[b"HOME=/home/user"]);
    let pid = spawn(&mut session, "/tmp/script", &block);
    assert!(pid > 0, "spawn returned {pid}");
    let started = runners.started();
    assert_eq!(started.len(), 1);
    assert_eq!(started[0].0.as_u32(), u32::try_from(pid).expect("positive"));
    assert_eq!(
        started[0].1,
        ProcessImage {
            path: b"/tmp/env".to_vec(),
            argv: [&b"/tmp/env"[..], b"node --flag", b"/tmp/script", b"arg"]
                .map(<[u8]>::to_vec)
                .to_vec(),
            envp: vec![b"HOME=/home/user".to_vec()],
            kind: ImageKind::Script,
        }
    );
    let wasm = spawn(&mut session, "/tmp/tool.wasm", &SpawnBlock::new(&[b"tool"]));
    assert_eq!(runners.started()[1].1.kind, ImageKind::Wasm);
    let parent = session.kernel.pid_of(session.task).expect("live");
    session.task = task(wasm);
    assert_eq!(
        session.ret(&FrameBuilder::new(nr::GETPPID, 1)),
        i64::from(parent.as_u32())
    );
}

#[test]
fn bad_executables_fail_without_leaving_a_child() {
    let (mut session, runners) = boot();
    let none = SpawnBlock::new(&[b"x"]);
    assert_eq!(
        spawn(&mut session, "/tmp/missing", &none),
        errno(Errno::ENOENT)
    );
    assert_eq!(
        spawn(&mut session, "/tmp/plain", &none),
        errno(Errno::EACCES)
    );
    assert_eq!(spawn(&mut session, "/tmp", &none), errno(Errno::EACCES));
    assert_eq!(
        spawn(&mut session, "/tmp/empty", &none),
        errno(Errno::ENOEXEC)
    );
    for (index, next) in ["/tmp/l1", "/tmp/l2", "/tmp/l3", "/tmp/l4", "/tmp/l5"]
        .iter()
        .enumerate()
    {
        let target = format!("#!/tmp/l{}\n", index + 2);
        session.write_file(next, target.as_bytes());
        let mut chmod = FrameBuilder::new(nr::FCHMODAT, 1);
        chmod
            .arg(0, i64::from(at::AT_FDCWD))
            .input(1, &cstr(next))
            .arg(2, 0o755);
        session.ret(&chmod);
    }
    assert_eq!(spawn(&mut session, "/tmp/l1", &none), errno(Errno::ELOOP));
    let mut bad_action = SpawnBlock::new(&[b"x"]);
    bad_action.dup2(42, 3);
    assert_eq!(
        spawn(&mut session, "/tmp/tool.wasm", &bad_action),
        errno(Errno::EBADF)
    );
    runners.refuse(Some(Errno::ENOEXEC));
    assert_eq!(
        spawn(&mut session, "/tmp/tool.wasm", &none),
        errno(Errno::ENOEXEC),
        "the host's refusal is the spawn result"
    );
    assert_eq!(
        wait4(&mut session, -1).0,
        errno(Errno::ECHILD),
        "no child is left"
    );
    assert!(runners.started().is_empty());
}

#[test]
fn cloexec_descriptors_close_and_the_others_share_the_open_file() {
    let (mut session, _) = boot();
    session.write_file("/tmp/data", b"abcdef");
    let shared = session.open("/tmp/data", open::O_RDONLY);
    let private = session.open("/tmp/data", open::O_RDONLY | open::O_CLOEXEC);
    let mut block = SpawnBlock::new(&[b"tool"]);
    block.dup2(i32::try_from(shared).expect("small"), 5);
    let pid = spawn(&mut session, "/tmp/tool.wasm", &block);
    let parent = session.task;
    session.task = task(pid);
    let mut getfd = FrameBuilder::new(nr::FCNTL, 1);
    getfd.arg(0, private).arg(1, i64::from(fcntl::F_GETFD));
    assert_eq!(session.ret(&getfd), errno(Errno::EBADF), "O_CLOEXEC closed");
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, 5).output(1, 2).arg(2, 2);
    assert_eq!(session.run(&read), (2, b"ab".to_vec()));
    session.task = parent;
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, shared).output(1, 2).arg(2, 2);
    assert_eq!(
        session.run(&read),
        (2, b"cd".to_vec()),
        "the offset is shared with the child"
    );
}

#[test]
fn a_runner_that_fails_to_start_exits_with_127() {
    let (mut session, _) = boot();
    let mut block = SpawnBlock::new(&[b"tool"]);
    block.pgroup(0);
    let pid = spawn(&mut session, "/tmp/tool.wasm", &block);
    let mut getpgid = FrameBuilder::new(nr::GETPGID, 1);
    getpgid.arg(0, pid);
    assert_eq!(session.ret(&getpgid), pid, "the child leads its own group");
    session.kernel.host_event(HostEvent::StartFailed(
        session.kernel.pid_of(task(pid)).expect("live child"),
    ));
    assert_eq!(wait4(&mut session, pid), (pid, 127 << 8));
}

#[test]
fn a_runner_that_vanishes_leaves_a_zombie_killed_by_sigkill() {
    let (mut session, runners) = boot();
    let pid = spawn(&mut session, "/tmp/tool.wasm", &SpawnBlock::new(&[b"tool"]));
    let child = Pid::from_raw(u32::try_from(pid).expect("a pid"));
    session.kernel.host_event(HostEvent::RunnerLost(task(pid)));
    assert_eq!(
        runners.stopped(),
        vec![child],
        "the host is told once to stop what is left of the process"
    );
    assert_eq!(session.kernel.pid_of(task(pid)), None, "the task is gone");
    assert_eq!(
        wait4(&mut session, pid),
        (pid, 9),
        "the parent reaps it as killed by SIGKILL"
    );
    session.kernel.host_event(HostEvent::RunnerLost(task(pid)));
    assert_eq!(
        runners.stopped(),
        vec![child],
        "a second report changes nothing"
    );
}
