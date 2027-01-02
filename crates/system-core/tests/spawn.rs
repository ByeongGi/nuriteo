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
            called: b"/tmp/script".to_vec(),
            argv: [&b"/tmp/env"[..], b"node --flag", b"/tmp/script", b"arg"]
                .map(<[u8]>::to_vec)
                .to_vec(),
            envp: vec![b"HOME=/home/user".to_vec()],
            kind: ImageKind::Script,
            resume: None,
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
    for (index, next) in [
        "/tmp/l1", "/tmp/l2", "/tmp/l3", "/tmp/l4", "/tmp/l5", "/tmp/l6",
    ]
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

fn fork(session: &mut Session, token: u32) -> i64 {
    let mut frame = FrameBuilder::new(nr::NURITEO_FORK, 1);
    frame.arg(0, i64::from(token)).arg(2, 17);
    session.ret(&frame)
}

fn exec_frame(path: &str, block: &SpawnBlock) -> FrameBuilder {
    let bytes = block.encode();
    let mut frame = FrameBuilder::new(nr::NURITEO_EXEC, 1);
    frame
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(path))
        .input(2, &bytes)
        .arg(3, i64::try_from(bytes.len()).expect("small"));
    frame
}

fn getfd(session: &mut Session, fd: i64) -> i64 {
    let mut frame = FrameBuilder::new(nr::FCNTL, 1);
    frame.arg(0, fd).arg(1, i64::from(fcntl::F_GETFD));
    session.ret(&frame)
}

fn handler(session: &mut Session, signal: u32) -> u64 {
    let mut frame = FrameBuilder::new(nr::RT_SIGACTION, 1);
    frame.arg(0, i64::from(signal)).output(2, 32).arg(3, 8);
    let (ret, out) = session.run(&frame);
    assert_eq!(ret, 0);
    u64::from_le_bytes(out[..8].try_into().expect("8 bytes"))
}

#[test]
fn a_fork_copies_the_process_and_hands_the_token_to_the_childs_runner() {
    let (mut session, runners) = boot();
    let pid = spawn(&mut session, "/tmp/tool.wasm", &SpawnBlock::new(&[b"tool"]));
    session.task = task(pid);
    session.write_file("/tmp/data", b"abcdef");
    let private = session.open("/tmp/data", open::O_RDONLY | open::O_CLOEXEC);
    common::catch(&mut session.kernel, session.task, 10, 0);

    let child = fork(&mut session, 0x0005_0004);
    assert!(child > 0, "fork returned {child}");
    let started = runners.started();
    let (started_pid, image) = started.last().expect("the child's runner started");
    assert_eq!(i64::from(started_pid.as_u32()), child);
    assert_eq!(image.path, b"/tmp/tool.wasm");
    assert_eq!(image.argv, vec![b"tool".to_vec()]);
    assert_eq!(
        image.resume,
        Some(0x0005_0004),
        "the token reaches the runner"
    );

    let parent = session.task;
    session.task = task(child);
    assert_eq!(session.ret(&FrameBuilder::new(nr::GETPPID, 1)), pid);
    assert_eq!(
        getfd(&mut session, private),
        i64::from(fcntl::FD_CLOEXEC),
        "O_CLOEXEC descriptors stay"
    );
    assert_eq!(handler(&mut session, 10), 0x1000, "handlers stay");
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, private).output(1, 2).arg(2, 2);
    assert_eq!(session.run(&read), (2, b"ab".to_vec()));
    let mut exit = FrameBuilder::new(nr::EXIT_GROUP, 1);
    exit.arg(0, 3);
    assert!(matches!(
        session
            .kernel
            .submit(session.task, system_core::wait::Slot::Sync, exit.build()),
        system_core::wait::SysOutcome::Exited
    ));
    session.task = parent;
    assert_eq!(
        session.run(&read),
        (2, b"cd".to_vec()),
        "the offset is shared with the child"
    );
    assert_eq!(wait4(&mut session, child), (child, 3 << 8));

    runners.refuse(Some(Errno::EAGAIN));
    assert_eq!(fork(&mut session, 1), errno(Errno::EAGAIN));
    assert_eq!(
        wait4(&mut session, -1).0,
        errno(Errno::ECHILD),
        "a refused fork leaves no child"
    );
}

#[test]
fn an_exec_keeps_the_pid_and_swaps_the_runner() {
    let (mut session, runners) = boot();
    session
        .kernel
        .install_program(b"/bin/builtin")
        .expect("installed");
    let pid = spawn(&mut session, "/tmp/tool.wasm", &SpawnBlock::new(&[b"tool"]));
    let shell = session.task;
    session.task = task(pid);
    session.write_file("/tmp/data", b"abcdef");
    let kept = session.open("/tmp/data", open::O_RDONLY);
    let private = session.open("/tmp/data", open::O_RDONLY | open::O_CLOEXEC);
    common::catch(&mut session.kernel, session.task, 10, 0);
    common::ignore(&mut session.kernel, session.task, 12);

    // Failures leave the process as it was.
    let none = SpawnBlock::new(&[b"x"]);
    assert_eq!(
        session.ret(&exec_frame("/tmp/missing", &none)),
        errno(Errno::ENOENT)
    );
    assert_eq!(
        session.ret(&exec_frame("/tmp/env", &none)),
        errno(Errno::ENOEXEC),
        "a file in no known format is for the caller's shell to run"
    );
    let mut moved = SpawnBlock::new(&[b"x"]);
    moved.pgroup(0);
    assert_eq!(
        session.ret(&exec_frame("/tmp/tool.wasm", &moved)),
        errno(Errno::EINVAL)
    );
    assert_eq!(getfd(&mut session, private), i64::from(fcntl::FD_CLOEXEC));

    let mut block = SpawnBlock::new(&[b"builtin", b"arg"]);
    block.env(&[b"A=1"]);
    let outcome = session.kernel.submit(
        session.task,
        system_core::wait::Slot::Sync,
        exec_frame("/bin/builtin", &block).build(),
    );
    assert!(
        matches!(outcome, system_core::wait::SysOutcome::Exited),
        "no reply: {outcome:?}"
    );
    let child = Pid::from_raw(u32::try_from(pid).expect("a pid"));
    assert_eq!(runners.stopped(), vec![child], "the old runner is stopped");
    let started = runners.started();
    let (started_pid, image) = started.last().expect("the new runner started");
    assert_eq!(*started_pid, child, "under the same pid");
    assert_eq!(
        *image,
        ProcessImage {
            path: b"/bin/builtin".to_vec(),
            called: b"/bin/builtin".to_vec(),
            argv: vec![b"builtin".to_vec(), b"arg".to_vec()],
            envp: vec![b"A=1".to_vec()],
            kind: ImageKind::Script,
            resume: None,
        }
    );
    assert_eq!(getfd(&mut session, kept), 0, "other descriptors stay");
    assert_eq!(
        getfd(&mut session, private),
        errno(Errno::EBADF),
        "O_CLOEXEC descriptors close"
    );
    assert_eq!(
        handler(&mut session, 10),
        0,
        "caught signals go back to the default"
    );
    assert_eq!(handler(&mut session, 12), 1, "ignored signals stay ignored");

    // A host that cannot run the new image ends the process: there is no old program to return to.
    runners.refuse(Some(Errno::ENOEXEC));
    let outcome = session.kernel.submit(
        session.task,
        system_core::wait::Slot::Sync,
        exec_frame("/tmp/tool.wasm", &none).build(),
    );
    assert!(matches!(outcome, system_core::wait::SysOutcome::Exited));
    session.task = shell;
    assert_eq!(wait4(&mut session, pid), (pid, 126 << 8));
}

/// Writes an executable `path` of `bytes`.
fn program(session: &mut Session, path: &str, bytes: &[u8]) {
    session.write_file(path, bytes);
    let mut chmod = FrameBuilder::new(nr::FCHMODAT, 1);
    chmod
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr(path))
        .arg(2, 0o755);
    assert_eq!(session.ret(&chmod), 0);
}

/// An ELF file for `machine` whose one program header names `interpreter`.
fn elf(machine: u16, interpreter: &[u8]) -> Vec<u8> {
    let mut file = vec![0; 120];
    file[..7].copy_from_slice(b"\x7fELF\x02\x01\x01");
    file[16..18].copy_from_slice(&2_u16.to_le_bytes());
    file[18..20].copy_from_slice(&machine.to_le_bytes());
    file[32..40].copy_from_slice(&64_u64.to_le_bytes());
    file[54..56].copy_from_slice(&56_u16.to_le_bytes());
    file[56..58].copy_from_slice(&1_u16.to_le_bytes());
    file[64..68].copy_from_slice(&3_u32.to_le_bytes());
    file[72..80].copy_from_slice(&120_u64.to_le_bytes());
    file[96..104].copy_from_slice(&(interpreter.len() as u64).to_le_bytes());
    file.extend_from_slice(interpreter);
    file
}

#[test]
fn a_program_whose_headers_or_interpreter_are_missing_is_refused_before_it_replaces_another() {
    const RISCV: u16 = 243;
    let (mut session, _) = boot();
    let block = SpawnBlock::new(&[b"it"]);
    program(&mut session, "/tmp/other-linker", &elf(62, b"/none\0"));
    let mut tried = 0;
    let mut run = |bytes: &[u8]| {
        tried += 1;
        let path = format!("/tmp/it{tried}");
        program(&mut session, &path, bytes);
        spawn(&mut session, &path, &block)
    };
    assert_eq!(run(&elf(RISCV, b"/tmp/gone\0")), errno(Errno::ENOENT));
    assert_eq!(run(&elf(RISCV, b"/tmp/plain\0")), errno(Errno::EACCES));
    assert_eq!(run(&elf(RISCV, b"/tmp/env\0")), errno(Errno::EIO), "short");
    assert_eq!(
        run(&elf(RISCV, b"/tmp/other-linker\0")),
        errno(Errno::ELIBBAD)
    );
    assert_eq!(run(&elf(RISCV, b"/tmp/env")), errno(Errno::ENOEXEC));
    assert_eq!(
        run(&elf(RISCV, b"/tmp/gone\0")[..100]),
        errno(Errno::ENOEXEC)
    );
    let mut none = elf(RISCV, b"");
    none[64] = 1;
    assert!(run(&none) > 0, "static");
    none[56] = 0;
    assert_eq!(run(&none), errno(Errno::ENOEXEC), "no program headers");
}

#[test]
fn a_program_run_by_its_descriptor_is_called_by_where_that_is() {
    let (mut session, runners) = boot();
    let block = SpawnBlock::new(&[b"script"]);
    let bytes = block.encode();
    let mut run = |flags: u32| {
        let fd = session.open("/tmp/script", open::O_RDONLY | flags);
        let mut frame = FrameBuilder::new(nr::NURITEO_SPAWN, 1);
        frame
            .arg(0, fd)
            .input(1, &cstr(""))
            .input(2, &bytes)
            .arg(3, i64::try_from(bytes.len()).expect("small"));
        (fd, session.ret(&frame))
    };
    let (fd, pid) = run(0);
    assert!(pid > 0, "{pid}");
    let called = format!("/dev/fd/{fd}").into_bytes();
    let image = runners.started()[0].1.clone();
    assert_eq!((&image.argv[2], &image.called), (&called, &called));
    assert_eq!(
        run(open::O_CLOEXEC).1,
        errno(Errno::ENOENT),
        "the interpreter would not find it"
    );
}
