//! `/proc` as `ps`, `top`, and Node read it: per-process `stat` and `status`, `environ`, and the
//! system files, with values derived from what Linux prints for the same kernel state.

#![cfg(feature = "kernel")]

mod common;

use common::{Session, begin, call, catch, cstr, errno, ignore, len, tgkill};
use system_core::abi::{Errno, FrameBuilder, SpawnBlock, at, nr, open, signal as sig};
use system_core::host::TestHost;
use system_core::wait::{Slot, SysOutcome};
use system_core::{Kernel, Pid, ProcessImage, TaskId};

const SEC: i64 = 1_000_000_000;

fn text(session: &mut Session, path: &str) -> String {
    String::from_utf8(session.read_file(path).expect(path)).expect("utf8")
}

/// The 52 fields of `/proc/<pid>/stat`, numbered from 1 as `proc(5)` numbers them.
struct StatLine(Vec<String>);

impl StatLine {
    fn read(session: &mut Session, pid: u32) -> Self {
        let line = text(session, &format!("/proc/{pid}/stat"));
        let (head, rest) = line.split_once(" (").expect("comm opens");
        let (comm, tail) = rest.rsplit_once(") ").expect("comm closes");
        let mut fields = vec![head.to_string(), format!("({comm})")];
        fields.extend(tail.trim_end_matches('\n').split(' ').map(str::to_string));
        Self(fields)
    }

    fn field(&self, number: usize) -> &str {
        &self.0[number - 1]
    }

    fn int(&self, number: usize) -> i64 {
        self.field(number).parse().expect("a number")
    }

    /// `utime + stime` in clock ticks.
    fn cpu(&self) -> i64 {
        self.int(14) + self.int(15)
    }
}

/// The `Key:\tvalue` lines of `/proc/<pid>/status`, in file order.
fn status(session: &mut Session, pid: u32) -> Vec<(String, String)> {
    text(session, &format!("/proc/{pid}/status"))
        .lines()
        .map(|line| {
            let (key, value) = line.split_once(":\t").unwrap_or_else(|| panic!("{line:?}"));
            (key.to_string(), value.to_string())
        })
        .collect()
}

fn value<'a>(lines: &'a [(String, String)], key: &str) -> &'a str {
    lines
        .iter()
        .find(|(known, _)| known == key)
        .map_or_else(|| panic!("{key} missing"), |(_, value)| value.as_str())
}

fn block_signals(session: &mut Session, signals: u64) {
    let mut mask = FrameBuilder::new(nr::RT_SIGPROCMASK, 1);
    mask.arg(0, i64::from(sig::SIG_BLOCK))
        .input(1, &signals.to_le_bytes())
        .arg(3, 8);
    assert_eq!(session.ret(&mask), 0);
}

fn kill(kernel: &mut Kernel, from: TaskId, pid: u32, signal: u32) {
    let mut frame = FrameBuilder::new(nr::KILL, 1);
    frame.arg(0, i64::from(pid)).arg(1, i64::from(signal));
    assert_eq!(common::call(kernel, from, &frame).0, 0, "kill {signal}");
}

/// A read of an empty pipe of `task`'s own, which blocks, and the pipe's write end.
fn pipe_read(kernel: &mut Kernel, task: TaskId) -> (Vec<u8>, i64) {
    let mut pipe = FrameBuilder::new(nr::PIPE2, 1);
    pipe.output(0, 8).arg(1, 0);
    let (ret, fds) = common::call(kernel, task, &pipe);
    assert_eq!(ret, 0);
    let end = |at: usize| {
        i64::from(i32::from_le_bytes(
            fds[at..at + 4].try_into().expect("4 bytes"),
        ))
    };
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, end(0)).output(1, 8).arg(2, 8);
    (read.build(), end(4))
}

fn empty_pipe_read(kernel: &mut Kernel, task: TaskId) -> Vec<u8> {
    pipe_read(kernel, task).0
}

#[test]
fn stat_names_the_controlling_terminal_and_its_foreground_group() {
    let mut session = Session::new();
    let me = session.task.as_u32();
    let own = StatLine::read(&mut session, me);
    assert_eq!(
        (own.field(7), own.field(8)),
        ("0", "-1"),
        "no terminal: tty_nr 0 and tpgid -1"
    );

    session.write_file("/tmp/tool", b"\0asm");
    let mut chmod = FrameBuilder::new(nr::FCHMODAT, 1);
    chmod
        .arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr("/tmp/tool"))
        .arg(2, 0o755);
    assert_eq!(session.ret(&chmod), 0);
    let master = session.open("/dev/ptmx", open::O_RDWR);
    let mut unlock = FrameBuilder::new(nr::IOCTL, 1);
    unlock
        .arg(0, master)
        .arg(1, i64::from(system_core::abi::ioctl::TIOCSPTLCK))
        .input(2, &0_i32.to_le_bytes());
    assert_eq!(session.ret(&unlock), 0);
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
    let pid = u32::try_from(pid).expect("a pid");
    let leader = StatLine::read(&mut session, pid);
    let pid_text = pid.to_string();
    assert_eq!(
        [leader.field(4), leader.field(5), leader.field(6)],
        [me.to_string().as_str(), &pid_text, &pid_text],
        "ppid, pgrp, and session of a new session leader"
    );
    assert_eq!(
        leader.int(7),
        136 << 8,
        "/dev/pts/0 is major 136 minor 0 in new_encode_dev form"
    );
    assert_eq!(
        leader.field(8),
        pid_text,
        "the leader's group is the terminal's foreground group"
    );
}

#[test]
fn stat_counts_cpu_time_only_while_the_main_thread_is_not_parked() {
    let mut session = Session::new();
    let parent = Pid::from_raw(session.task.as_u32());
    session.advance(5 * SEC);
    let child = session
        .kernel
        .create_process(parent, ProcessImage::default())
        .expect("a child");
    let pid = child.as_u32();
    let fresh = StatLine::read(&mut session, pid);
    assert_eq!(
        fresh.int(22),
        500,
        "starttime: ticks after boot, at 100 per second"
    );
    assert_eq!(fresh.cpu(), 0);

    session.advance(SEC);
    assert_eq!(
        StatLine::read(&mut session, pid).cpu(),
        0,
        "its runner starts"
    );
    begin(&mut session.kernel, child);
    session.advance(2 * SEC);
    let (read, write_end) = pipe_read(&mut session.kernel, child);
    assert_eq!(
        session.kernel.submit(child, Slot::Sync, read),
        SysOutcome::Blocked
    );
    session.advance(3 * SEC);
    let parked = StatLine::read(&mut session, pid);
    assert_eq!(parked.field(3), "S");
    assert_eq!(parked.cpu(), 200, "three parked seconds do not count");

    let writer = session.kernel.create_thread(child).expect("a thread");
    let mut write = FrameBuilder::new(nr::WRITE, 1);
    write.arg(0, write_end).input(1, b"x").arg(2, 1);
    assert_eq!(common::call(&mut session.kernel, writer, &write).0, 1);
    assert_eq!(
        session.kernel.completions().count(),
        1,
        "the write ends the read"
    );
    let mut exit = FrameBuilder::new(nr::EXIT, 1);
    exit.arg(0, 0);
    assert_eq!(
        session.kernel.submit(writer, Slot::Sync, exit.build()),
        SysOutcome::Exited
    );
    session.advance(SEC);
    let woken = StatLine::read(&mut session, pid);
    assert_eq!(woken.field(3), "R");
    assert_eq!(woken.cpu(), 300, "running again after the wake");

    let held = empty_pipe_read(&mut session.kernel, child);
    assert_eq!(
        session.kernel.submit(child, Slot::Park, held),
        SysOutcome::Blocked
    );
    session.advance(SEC);
    let holding = StatLine::read(&mut session, pid);
    assert_eq!(
        (holding.field(3), holding.cpu()),
        ("R", 400),
        "a call held on the park slot leaves the thread running and counting"
    );
}

#[test]
fn stat_adds_the_cpu_time_of_waited_children_and_counts_threads() {
    let mut session = Session::new();
    let me = session.task.as_u32();
    let child = session
        .kernel
        .create_process(Pid::from_raw(me), ProcessImage::default())
        .expect("a child");
    let thread = session.kernel.create_thread(child).expect("a thread");
    let pid = child.as_u32();
    let line = StatLine::read(&mut session, pid);
    assert_eq!(line.int(20), 2, "num_threads");
    assert_eq!(value(&status(&mut session, pid), "Threads"), "2");
    begin(&mut session.kernel, child);
    begin(&mut session.kernel, thread);
    session.advance(SEC);
    let mut exit = FrameBuilder::new(nr::EXIT_GROUP, 1);
    exit.arg(0, 0);
    assert_eq!(
        session.kernel.submit(thread, Slot::Sync, exit.build()),
        SysOutcome::Exited
    );
    assert_eq!(StatLine::read(&mut session, pid).field(3), "Z");
    let mut wait = FrameBuilder::new(nr::WAIT4, 1);
    wait.arg(0, i64::from(pid)).output(1, 4).arg(2, 0);
    assert_eq!(session.ret(&wait), i64::from(pid));
    let parent = StatLine::read(&mut session, me);
    assert_eq!(
        parent.int(16) + parent.int(17),
        200,
        "cutime + cstime: two threads ran one second each"
    );
}

#[test]
fn stat_reports_memory_and_signal_masks() {
    let mut session = Session::new();
    let me = session.task.as_u32();
    block_signals(&mut session, 1 << (sig::SIGUSR1 - 1));
    ignore(&mut session.kernel, session.task, sig::SIGTERM);
    catch(&mut session.kernel, session.task, sig::SIGINT, 0);
    let line = StatLine::read(&mut session, me);
    assert_eq!(line.0.len(), 52);
    let vsize = line.int(23);
    let rss_pages = line.int(24);
    assert!(
        rss_pages > 0 && vsize >= rss_pages * 4096,
        "vsize {vsize} bytes holds rss {rss_pages} pages"
    );
    assert_eq!(
        [line.int(31), line.int(32), line.int(33), line.int(34)],
        [
            0,
            1 << (sig::SIGUSR1 - 1),
            1 << (sig::SIGTERM - 1),
            1 << (sig::SIGINT - 1)
        ],
        "signal, blocked, sigignore, sigcatch"
    );
}

#[test]
fn status_lists_the_fields_procps_and_node_read_in_linux_order() {
    let mut session = Session::new();
    let me = session.task.as_u32();
    let usr1 = 1_u64 << (sig::SIGUSR1 - 1);
    let usr2 = 1_u64 << (sig::SIGUSR2 - 1);
    block_signals(&mut session, usr1 | usr2);
    ignore(&mut session.kernel, session.task, sig::SIGTERM);
    catch(&mut session.kernel, session.task, sig::SIGINT, 0);
    kill(&mut session.kernel, session.task, me, sig::SIGUSR1);
    tgkill(
        &mut session.kernel,
        session.task,
        me,
        session.task,
        sig::SIGUSR2,
    );
    let lines = status(&mut session, me);
    let keys: Vec<&str> = lines.iter().map(|(key, _)| key.as_str()).collect();
    let required = [
        "Name",
        "Umask",
        "State",
        "Tgid",
        "Ngid",
        "Pid",
        "PPid",
        "TracerPid",
        "Uid",
        "Gid",
        "FDSize",
        "Groups",
        "VmPeak",
        "VmSize",
        "VmRSS",
        "Threads",
        "SigQ",
        "SigPnd",
        "ShdPnd",
        "SigBlk",
        "SigIgn",
        "SigCgt",
        "CapInh",
        "CapPrm",
        "CapEff",
        "CapBnd",
        "CapAmb",
        "NoNewPrivs",
        "Seccomp",
        "voluntary_ctxt_switches",
        "nonvoluntary_ctxt_switches",
    ];
    let in_order: Vec<&str> = keys
        .iter()
        .copied()
        .filter(|key| required.contains(key))
        .collect();
    assert_eq!(in_order, required, "{keys:?}");
    let me_text = me.to_string();
    let hex = |bits: u64| format!("{bits:016x}");
    for (key, expected) in [
        ("Name", "init".to_string()),
        ("Umask", "0022".to_string()),
        ("State", "R (running)".to_string()),
        ("Tgid", me_text.clone()),
        ("Pid", me_text),
        ("PPid", "1".to_string()),
        ("TracerPid", "0".to_string()),
        ("Uid", "1000\t1000\t1000\t1000".to_string()),
        ("Gid", "1000\t1000\t1000\t1000".to_string()),
        ("FDSize", "64".to_string()),
        ("Groups", "1000 ".to_string()),
        ("Threads", "1".to_string()),
        ("SigQ", format!("2/{}", u64::MAX)),
        ("SigPnd", hex(usr2)),
        ("ShdPnd", hex(usr1)),
        ("SigBlk", hex(usr1 | usr2)),
        ("SigIgn", hex(1 << (sig::SIGTERM - 1))),
        ("SigCgt", hex(1 << (sig::SIGINT - 1))),
        ("CapEff", hex(0)),
        ("NoNewPrivs", "0".to_string()),
        ("Seccomp", "0".to_string()),
    ] {
        assert_eq!(value(&lines, key), expected, "{key}");
    }
    let rss = value(&lines, "VmRSS");
    assert_eq!(rss.len(), 11, "%8lu kB: {rss:?}");
    assert!(rss.ends_with(" kB") && rss.trim_start().starts_with(|c: char| c.is_ascii_digit()));
}

#[test]
fn status_reports_sleep_and_zombie_states_with_their_words() {
    let mut session = Session::new();
    let parent = Pid::from_raw(session.task.as_u32());
    let child = session
        .kernel
        .create_process(parent, ProcessImage::default())
        .expect("a child");
    let pid = child.as_u32();
    let read = empty_pipe_read(&mut session.kernel, child);
    assert_eq!(
        session.kernel.submit(child, Slot::Sync, read),
        SysOutcome::Blocked
    );
    let lines = status(&mut session, pid);
    assert_eq!(value(&lines, "State"), "S (sleeping)");
    assert_eq!(value(&lines, "voluntary_ctxt_switches"), "1");
    kill(&mut session.kernel, session.task, pid, sig::SIGKILL);
    let lines = status(&mut session, pid);
    assert_eq!(value(&lines, "State"), "Z (zombie)");
    assert!(
        lines.iter().all(|(key, _)| !key.starts_with("Vm")),
        "a zombie has no memory to report"
    );
}

#[test]
fn environ_holds_the_environment_and_only_the_owner_reads_it() {
    let mut session = Session::new();
    let image = ProcessImage {
        envp: vec![b"HOME=/home/user".to_vec(), b"TERM=xterm".to_vec()],
        ..ProcessImage::default()
    };
    let child = session
        .kernel
        .create_process(Pid::INIT, image)
        .expect("init exists");
    assert_eq!(
        session.read_file(&format!("/proc/{}/environ", child.as_u32())),
        Ok(b"HOME=/home/user\0TERM=xterm\0".to_vec())
    );
    let names: Vec<String> = session
        .list("/proc/self")
        .into_iter()
        .map(|(name, _)| name)
        .collect();
    for name in ["environ", "mounts", "status", "stat", "cmdline"] {
        assert!(names.contains(&name.to_string()), "{name} in {names:?}");
    }
    assert_eq!(
        session.read_file("/proc/1/environ"),
        Err(common::errno(system_core::abi::Errno::EACCES)),
        "environ is 0400 and pid 1 is root's"
    );
}

#[test]
fn mounts_lists_the_mount_table_and_proc_mounts_links_to_it() {
    let mut session = Session::new();
    assert_eq!(
        session.readlink("/proc/mounts"),
        Ok(b"self/mounts".to_vec())
    );
    let mounts = text(&mut session, "/proc/mounts");
    assert_eq!(mounts, text(&mut session, "/proc/self/mounts"));
    let lines: Vec<&str> = mounts.lines().collect();
    assert_eq!(
        lines,
        [
            "rootfs / rootfs rw,relatime 0 0",
            "tmpfs /tmp tmpfs rw,nosuid,nodev,relatime 0 0",
            "devtmpfs /dev devtmpfs rw,nosuid,relatime 0 0",
            "proc /proc proc rw,nosuid,nodev,noexec,relatime 0 0",
            "sysfs /sys sysfs rw,nosuid,nodev,noexec,relatime 0 0",
            "cgroup2 /sys/fs/cgroup cgroup2 rw,nosuid,nodev,noexec,relatime,nsdelegate 0 0",
        ],
        "every mount in mount order, flags as statfs reports them"
    );
}

/// The image of a process that runs a program, as against one the host drives itself.
fn program_image() -> ProcessImage {
    ProcessImage {
        path: b"/bin/prog".to_vec(),
        argv: vec![b"prog".to_vec()],
        ..ProcessImage::default()
    }
}

#[test]
fn the_system_counts_the_memory_and_the_time_of_programs() {
    let mut session = Session::new();
    let parent = Pid::from_raw(session.task.as_u32());
    let value = |text: &str, key: &str| -> u64 {
        let line = text.lines().find(|line| line.starts_with(key)).expect(key);
        let number = line[key.len()..].trim().trim_end_matches(" kB");
        number.parse().expect(line)
    };
    // The caller is driven by the host: nothing has run a program yet.
    let before = text(&mut session, "/proc/stat");
    assert!(before.starts_with("cpu  0 0 0 "), "{before}");
    assert_eq!(value(&before, "procs_running"), 0);
    let total = value(&text(&mut session, "/proc/meminfo"), "MemTotal:");
    assert_eq!(
        value(&text(&mut session, "/proc/meminfo"), "MemFree:"),
        total
    );

    let program = session
        .kernel
        .create_process(parent, program_image())
        .expect("a child");
    let mut tell = FrameBuilder::new(nr::NURITEO_MEMORY, 1);
    tell.arg(0, 8 << 20).arg(1, 4 << 20);
    assert_eq!(call(&mut session.kernel, program, &tell).0, 0);
    let meminfo = text(&mut session, "/proc/meminfo");
    assert_eq!(value(&meminfo, "AnonPages:"), 4096);
    assert_eq!(value(&meminfo, "MemFree:"), total - 4096);
    assert_eq!(value(&meminfo, "MemAvailable:"), total - 4096);

    // The program has no call parked: it runs while the clock goes on.
    session.advance(5 * SEC);
    let stat = text(&mut session, "/proc/stat");
    let cpu: Vec<u64> = stat
        .lines()
        .next()
        .expect("the cpu line")
        .split_whitespace()
        .skip(1)
        .map(|field| field.parse().expect("a number"))
        .collect();
    let (user, idle) = (cpu[0], cpu[3]);
    assert!((500..510).contains(&user), "{stat}");
    assert_eq!(value(&stat, "procs_running"), 1);
    let uptime = text(&mut session, "/proc/uptime");
    let (up, _) = uptime.split_once(' ').expect("two numbers");
    let up: f64 = up.parse().expect("seconds");
    let all = f64::from(TestHost::CPUS) * up * 100.0;
    // The two files are read one after the other, a little apart.
    #[expect(clippy::cast_precision_loss, reason = "small counts")]
    let counted = (user + idle) as f64;
    assert!(counted <= all && counted > all * 0.9, "{counted} of {all}");
    // Five seconds of one thread: the first average is 1 - e^(-5/60).
    let loadavg = text(&mut session, "/proc/loadavg");
    assert!(loadavg.starts_with("0.08 0.02 0.01 2/2 "), "{loadavg}");

    // What a program used stays counted when it is gone.
    let mut exit = FrameBuilder::new(nr::EXIT_GROUP, 1);
    exit.arg(0, 0);
    let _ = session.kernel.submit(program, Slot::Sync, exit.build());
    let mut wait = FrameBuilder::new(nr::WAIT4, 1);
    wait.arg(0, -1).output(1, 4).arg(2, 0);
    let _ = session.run(&wait);
    let after = text(&mut session, "/proc/stat");
    let gone: u64 = after
        .split_whitespace()
        .nth(1)
        .expect("user")
        .parse()
        .expect("a number");
    assert!(gone >= user, "{after}");
    assert_eq!(value(&after, "procs_running"), 0);
    assert_eq!(value(&text(&mut session, "/proc/meminfo"), "AnonPages:"), 0);
}

#[test]
fn a_process_is_named_as_it_was_called_and_a_thread_as_it_names_itself() {
    let mut session = Session::new();
    // The host's own process has no image: the name of old.
    assert_eq!(text(&mut session, "/proc/self/comm"), "init\n");
    let get = |session: &mut Session| {
        let mut frame = FrameBuilder::new(nr::NURITEO_GET_COMM, 1);
        frame.output(0, 16).arg(1, 16);
        let (ret, mut name) = session.run(&frame);
        name.truncate(usize::try_from(ret).expect("a count"));
        (ret, String::from_utf8(name).expect("utf8"))
    };
    assert_eq!(get(&mut session), (5, "init\0".to_owned()));
    let set = |session: &mut Session, name: &[u8]| {
        let mut frame = FrameBuilder::new(nr::NURITEO_SET_COMM, 1);
        frame.input(0, name).arg(1, len(name.len()));
        session.ret(&frame)
    };
    assert_eq!(set(&mut session, b"a-name-of-more-than-fifteen"), 0);
    assert_eq!(text(&mut session, "/proc/self/comm"), "a-name-of-more-\n");
    assert_eq!(get(&mut session), (16, "a-name-of-more-\0".to_owned()));
    // What follows a zero byte is not of the name.
    assert_eq!(set(&mut session, b"short\0rest"), 0);
    assert_eq!(get(&mut session).1, "short\0");
    let me = session.task.as_u32();
    let stat = text(&mut session, "/proc/self/stat");
    assert!(stat.starts_with(&format!("{me} (short) ")), "{stat}");
    let status = text(&mut session, "/proc/self/status");
    assert!(status.starts_with("Name:\tshort\n"), "{status}");
    // A buffer too short for the name and its zero byte.
    let mut short = FrameBuilder::new(nr::NURITEO_GET_COMM, 1);
    short.output(0, 5).arg(1, 5);
    assert_eq!(session.ret(&short), errno(Errno::ERANGE));

    // A thread begins with the name of the one that made it, and its own name is not the
    // process's.
    let thread = session
        .kernel
        .create_thread(session.task)
        .expect("a thread");
    let mut frame = FrameBuilder::new(nr::NURITEO_GET_COMM, 1);
    frame.output(0, 16).arg(1, 16);
    assert_eq!(
        call(&mut session.kernel, thread, &frame).1[..6],
        *b"short\0"
    );
    let mut rename = FrameBuilder::new(nr::NURITEO_SET_COMM, 1);
    rename.input(0, b"worker").arg(1, 6);
    assert_eq!(call(&mut session.kernel, thread, &rename).0, 0);
    assert_eq!(
        call(&mut session.kernel, thread, &frame).1[..7],
        *b"worker\0"
    );
    assert_eq!(text(&mut session, "/proc/self/comm"), "short\n");

    // A fork's child is named as the thread that forked.
    let mut fork = FrameBuilder::new(nr::NURITEO_FORK, 1);
    fork.arg(0, 0).arg(2, 17);
    let child = session.ret(&fork);
    assert_eq!(
        text(&mut session, &format!("/proc/{child}/comm")),
        "short\n"
    );
}

#[test]
fn loadavg_uptime_and_meminfo_parse_as_procps_reads_them() {
    let mut session = Session::new();
    let parent = Pid::from_raw(session.task.as_u32());
    let sleeper = session
        .kernel
        .create_process(parent, ProcessImage::default())
        .expect("a child");
    let read = empty_pipe_read(&mut session.kernel, sleeper);
    assert_eq!(
        session.kernel.submit(sleeper, Slot::Sync, read),
        SysOutcome::Blocked
    );
    let program = session
        .kernel
        .create_process(parent, program_image())
        .expect("a child");
    let loadavg = text(&mut session, "/proc/loadavg");
    let fields: Vec<&str> = loadavg.trim_end().split(' ').collect();
    assert_eq!(fields.len(), 5, "{loadavg:?}");
    for load in &fields[..3] {
        let (whole, hundredths) = load.split_once('.').expect("two decimals");
        assert!(
            whole.parse::<u32>().is_ok() && hundredths.len() == 2,
            "{load}"
        );
    }
    assert_eq!(
        fields[3], "2/3",
        "the caller and the program have no call parked and the sleeper has; in-kernel init \
         has no thread"
    );
    assert_eq!(fields[4], program.as_u32().to_string(), "the last pid used");

    let meminfo = text(&mut session, "/proc/meminfo");
    let keys: Vec<&str> = meminfo
        .lines()
        .map(|line| line.split_once(':').expect("key").0)
        .collect();
    for key in [
        "MemTotal",
        "MemFree",
        "MemAvailable",
        "Buffers",
        "Cached",
        "SwapTotal",
        "SwapFree",
    ] {
        assert!(keys.contains(&key), "{key} in {keys:?}");
    }
    let total = format!("MemTotal:       {:>8} kB", TestHost::MEMORY / 1024);
    assert!(meminfo.lines().any(|line| line == total), "{meminfo}");
}

#[test]
fn cpuinfo_describes_each_processor_in_a_block() {
    let mut session = Session::new();
    let cpuinfo = text(&mut session, "/proc/cpuinfo");
    let blocks: Vec<&str> = cpuinfo.split_terminator("\n\n").collect();
    assert_eq!(
        blocks.len(),
        usize::try_from(TestHost::CPUS).expect("small")
    );
    for (index, block) in blocks.iter().enumerate() {
        let keys: Vec<&str> = block
            .lines()
            .map(|line| line.split_once(": ").expect("key: value").0.trim_end())
            .collect();
        assert_eq!(keys[0], "processor");
        assert!(keys.contains(&"model name"), "{block}");
        assert!(keys.contains(&"Features"), "{block}");
        assert!(
            block.starts_with(&format!("processor\t: {index}\n")),
            "{block}"
        );
    }
}

#[test]
fn the_files_that_are_always_there_say_what_the_kernel_goes_by() {
    let mut session = Session::new();
    let names = |listed: Vec<(String, u8)>| -> Vec<String> {
        let mut names: Vec<String> = listed.into_iter().map(|(name, _)| name).collect();
        names.retain(|name| name != "." && name != "..");
        names.sort();
        names
    };
    let root = names(session.list("/proc"));
    for expected in ["filesystems", "net", "sys"] {
        assert!(
            root.contains(&expected.to_owned()),
            "{expected} in {root:?}"
        );
    }
    assert_eq!(
        names(session.list("/proc/sys")),
        ["dev", "fs", "kernel", "net", "user", "vm"]
    );
    assert_eq!(
        names(session.list("/proc/sys/net")),
        ["core", "ipv4", "ipv6"]
    );
    assert_eq!(
        names(session.list("/proc/sys/kernel")),
        [
            "cap_last_cap",
            "core_pattern",
            "core_uses_pid",
            "domainname",
            "hostname",
            "keys",
            "msgmax",
            "msgmnb",
            "msgmni",
            "ngroups_max",
            "ns_last_pid",
            "osrelease",
            "ostype",
            "overflowgid",
            "overflowuid",
            "perf_event_max_sample_rate",
            "perf_event_max_stack",
            "perf_event_mlock_kb",
            "perf_event_paranoid",
            "pid_max",
            "random",
            "randomize_va_space",
            "sem",
            "shmall",
            "shmmax",
            "shmmni",
            "tainted",
            "threads-max",
            "unprivileged_bpf_disabled",
            "version"
        ]
    );
    assert_eq!(text(&mut session, "/proc/sys/kernel/ostype"), "Linux\n");
    assert_eq!(text(&mut session, "/proc/sys/kernel/hostname"), "nuriteo\n");
    assert_eq!(text(&mut session, "/proc/sys/kernel/cap_last_cap"), "40\n");
    assert_eq!(text(&mut session, "/proc/sys/kernel/ngroups_max"), "32\n");
    assert_eq!(text(&mut session, "/proc/sys/fs/nr_open"), "1048576\n");
    assert_eq!(
        text(&mut session, "/proc/sys/fs/pipe-max-size"),
        "1048576\n"
    );
    assert_eq!(text(&mut session, "/proc/sys/net/core/somaxconn"), "4096\n");
    assert_eq!(
        text(&mut session, "/proc/sys/net/ipv4/ip_local_port_range"),
        "32768\t60999\n"
    );
    assert_eq!(
        text(&mut session, "/proc/filesystems"),
        "nodev\tsysfs\nnodev\ttmpfs\nnodev\tproc\nnodev\tcgroup2\nnodev\tdevtmpfs\nnodev\tsockfs\nnodev\tbpf\nnodev\tpipefs\nnodev\tmqueue\nnodev\toverlay\nnodev\tfuse\n\text3\n\text2\n\text4\n\tsquashfs\n\tfuseblk\n"
    );
    // The interfaces a routing socket tells of, with counters nobody keeps.
    let devices = text(&mut session, "/proc/net/dev");
    let lines: Vec<&str> = devices.lines().collect();
    assert_eq!(lines.len(), 4, "{devices}");
    assert!(lines[0].starts_with("Inter-|") && lines[1].starts_with(" face |"));
    for (line, name) in lines[2..].iter().zip(["lo", "eth0"]) {
        let (interface, counters) = line.split_once(':').expect("a name and its counters");
        assert_eq!(interface.trim(), name);
        assert_eq!(counters.split_whitespace().collect::<Vec<_>>(), ["0"; 16]);
    }
    // A new UUID at every open, of version 4.
    let (one, two) = (
        text(&mut session, "/proc/sys/kernel/random/uuid"),
        text(&mut session, "/proc/sys/kernel/random/uuid"),
    );
    assert_eq!(one.len(), 37);
    assert_eq!(one.as_bytes()[14], b'4');
    assert_eq!(
        one.char_indices()
            .filter(|(_, letter)| *letter == '-')
            .map(|(at, _)| at)
            .collect::<Vec<_>>(),
        [8, 13, 18, 23]
    );
    assert_ne!(one, two);

    // Nothing there is written, by root either, and a name that is not there is not found.
    assert_eq!(
        session.open("/proc/sys/kernel/hostname", open::O_WRONLY),
        errno(Errno::EACCES)
    );
    assert_eq!(
        session.read_file("/proc/sys/kernel/nothing"),
        Err(errno(Errno::ENOENT))
    );
    assert_eq!(
        session.read_file("/proc/sys/kernel/hostname/more"),
        Err(errno(Errno::ENOTDIR))
    );
}

#[test]
fn sys_counts_the_cpus_and_is_a_filesystem_of_its_own() {
    let mut session = Session::new();
    let cpus = text(&mut session, "/proc/cpuinfo")
        .lines()
        .filter(|line| line.starts_with("processor"))
        .count();
    let range = if cpus == 1 {
        "0\n".to_owned()
    } else {
        format!("0-{}\n", cpus - 1)
    };
    for file in ["online", "possible", "present"] {
        let path = format!("/sys/devices/system/cpu/{file}");
        assert_eq!(text(&mut session, &path), range, "{path}");
    }
    let mut listed: Vec<String> = session
        .list("/sys/devices/system/cpu")
        .into_iter()
        .map(|(name, _)| name)
        .filter(|name| name != "." && name != "..")
        .collect();
    listed.sort();
    assert_eq!(listed, ["online", "possible", "present"]);
    assert_eq!(
        session.list("/sys").len(),
        8,
        "., .., block, bus, class, dev, devices and fs"
    );
    // Its own device and type, apart from /proc's.
    let mut statfs = FrameBuilder::new(nr::STATFS, 1);
    statfs.input(0, &cstr("/sys/devices")).output(1, 120);
    let (ret, out) = session.run(&statfs);
    assert_eq!(ret, 0);
    assert_eq!(out[..8], 0x6265_6572_i64.to_le_bytes(), "SYSFS_MAGIC");
    // The way back up leaves the mount.
    assert_eq!(
        session.readlink("/proc/self/cwd").map(|_| ()),
        Ok(()),
        "the caller has a directory"
    );
    let mut chdir = FrameBuilder::new(nr::CHDIR, 1);
    chdir.input(0, &cstr("/sys/devices/system"));
    assert_eq!(session.ret(&chdir), 0);
    assert_eq!(
        session.readlink("/proc/self/cwd"),
        Ok(b"/sys/devices/system".to_vec())
    );
    assert_eq!(
        text(&mut session, "../../../proc/sys/kernel/ostype"),
        "Linux\n"
    );
}

#[test]
fn getrusage_counts_the_times_a_thread_waited_as_status_does() {
    let mut session = Session::new();
    let pid = session.kernel.pid_of(session.task).expect("alive").as_u32();
    let waits = |session: &mut Session, who: i64| {
        let mut frame = FrameBuilder::new(nr::GETRUSAGE, 1);
        frame.arg(0, who).output(1, 144);
        let (ret, out) = session.run(&frame);
        assert_eq!(ret, 0);
        u64::from_le_bytes(out[128..136].try_into().expect("eight bytes"))
    };
    let lines = status(&mut session, pid);
    let counted: u64 = value(&lines, "voluntary_ctxt_switches")
        .parse()
        .expect("a count");
    assert_eq!(waits(&mut session, 0), counted, "RUSAGE_SELF");
    assert_eq!(waits(&mut session, 1), counted, "RUSAGE_THREAD");
    assert_eq!(waits(&mut session, -1), 0, "no child was waited for");
}

#[test]
fn maps_is_empty_until_the_runner_of_the_process_says_what_it_holds() {
    let mut session = Session::new();
    let pid = session.kernel.pid_of(session.task).expect("alive").as_u32();
    let listed = session.list("/proc/self");
    assert!(listed.iter().any(|(name, _)| name == "maps"), "{listed:?}");
    // The kernel does not have the address space: read as any other file, it holds nothing.
    assert_eq!(text(&mut session, &format!("/proc/{pid}/maps")), "");
    assert_eq!(
        session.open("/proc/self/maps", open::O_WRONLY),
        errno(Errno::EACCES)
    );

    let lines = b"00010000-00020000 rwxp 00000000 00:00 0\n";
    let mut maps = FrameBuilder::new(nr::NURITEO_MAPS, 1);
    maps.input(0, lines)
        .arg(1, common::len(lines.len()))
        .arg(2, 1);
    let fd = session.ret(&maps);
    assert!(fd >= 0, "nuriteo_maps: {fd}");
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, fd).output(1, 256).arg(2, 256);
    let (count, out) = session.run(&read);
    assert_eq!(&out[..usize::try_from(count).expect("read")], lines);
    // It is the file of that name, open for reading only, and closed on exec as asked.
    assert_eq!(
        session.readlink(&format!("/proc/self/fd/{fd}")),
        Ok(format!("/proc/{pid}/maps").into_bytes())
    );
    let mut write = FrameBuilder::new(nr::WRITE, 1);
    write.arg(0, fd).input(1, b"x").arg(2, 1);
    assert_eq!(session.ret(&write), errno(Errno::EBADF));
    let mut flags = FrameBuilder::new(nr::FCNTL, 1);
    flags.arg(0, fd).arg(1, 1);
    assert_eq!(session.ret(&flags), 1, "F_GETFD: FD_CLOEXEC");
}

#[test]
fn auxv_is_what_the_runner_told_of_and_a_fork_keeps() {
    let mut session = Session::new();
    let listed = session.list("/proc/self");
    assert!(listed.iter().any(|(name, _)| name == "auxv"), "{listed:?}");
    assert_eq!(session.read_file("/proc/self/auxv"), Ok(Vec::new()));
    let tell = |session: &mut Session, auxv: &[u8]| {
        let mut frame = FrameBuilder::new(nr::NURITEO_AUXV, 1);
        frame.input(0, auxv).arg(1, common::len(auxv.len()));
        session.ret(&frame)
    };
    assert_eq!(tell(&mut session, &[]), errno(Errno::EINVAL));
    assert_eq!(tell(&mut session, &[0; 24]), errno(Errno::EINVAL));
    assert_eq!(tell(&mut session, &[0; 1040]), errno(Errno::EINVAL));
    // AT_PAGESZ 4096, then AT_NULL.
    let mut auxv = Vec::new();
    for word in [6u64, 4096, 0, 0] {
        auxv.extend_from_slice(&word.to_le_bytes());
    }
    assert_eq!(tell(&mut session, &auxv), 0);
    assert_eq!(session.read_file("/proc/self/auxv"), Ok(auxv.clone()));
    assert_eq!(
        session.open("/proc/self/auxv", open::O_WRONLY),
        errno(Errno::EACCES)
    );

    let mut fork = FrameBuilder::new(nr::NURITEO_FORK, 1);
    fork.arg(0, 0).arg(2, 17);
    let child = session.ret(&fork);
    assert!(child > 0, "fork: {child}");
    assert_eq!(session.read_file(&format!("/proc/{child}/auxv")), Ok(auxv));
    // Another user's is not for this one to read.
    assert_eq!(
        session.open("/proc/1/auxv", open::O_RDONLY),
        errno(Errno::EACCES)
    );
}

#[test]
fn unsupported_counts_what_programs_asked_for_in_vain() {
    let mut session = Session::new();
    let pid = session.kernel.pid_of(session.task).expect("alive").as_u32();
    assert_eq!(text(&mut session, "/proc/unsupported"), "");
    // A call the table lists and the kernel lacks, twice; an option and a request nobody knows.
    for first in [1, 5] {
        let mut dcookie = FrameBuilder::new(nr::LOOKUP_DCOOKIE, 1);
        dcookie.arg(0, first).arg(1, 2);
        assert_eq!(session.ret(&dcookie), errno(Errno::ENOSYS));
    }
    let mut prctl = FrameBuilder::new(nr::PRCTL, 1);
    prctl.arg(0, 9999).arg(1, 3);
    assert_eq!(session.ret(&prctl), errno(Errno::EINVAL));
    let fd = session.open("/tmp", open::O_RDONLY);
    let mut ioctl = FrameBuilder::new(nr::IOCTL, 1);
    ioctl.arg(0, fd).arg(1, 0xdead).arg(2, 7);
    assert_eq!(session.ret(&ioctl), errno(Errno::ENOTTY));
    let mut fcntl = FrameBuilder::new(nr::FCNTL, 1);
    fcntl.arg(0, fd).arg(1, 777).arg(2, 4);
    assert_eq!(session.ret(&fcntl), errno(Errno::EINVAL));
    // What a runner refused on its own.
    let mut told = FrameBuilder::new(nr::NURITEO_UNSUPPORTED, 1);
    let args: Vec<u8> = (1u64..=6).flat_map(u64::to_le_bytes).collect();
    told.arg(0, 0).arg(1, 1023).input(2, &args).arg(3, 48);
    assert_eq!(session.ret(&told), 0);
    told.arg(0, 9);
    assert_eq!(session.ret(&told), errno(Errno::EINVAL));

    let dcookie = nr::LOOKUP_DCOOKIE;
    assert_eq!(
        text(&mut session, "/proc/unsupported"),
        format!(
            "{pid} init syscall {dcookie} lookup_dcookie 2 0x5 0x2 0x0 0x0 0x0 0x0\n\
             {pid} init syscall 1023 - 1 0x1 0x2 0x3 0x4 0x5 0x6\n\
             {pid} init ioctl 0xdead - 1 {fd:#x} 0xdead 0x7 0x0 0x0 0x0\n\
             {pid} init fcntl 777 - 1 {fd:#x} 0x309 0x4 0x0 0x0 0x0\n\
             {pid} init prctl 9999 - 1 0x270f 0x3 0x0 0x0 0x0 0x0\n"
        )
    );
}

#[test]
fn memory_figures_are_what_the_runner_told_of() {
    let mut session = Session::new();
    // A program whose runner does not tell has nominal figures: 64 MiB mapped, 16 resident.
    assert_eq!(
        text(&mut session, "/proc/self/statm"),
        "16384 4096 0 0 0 4096 0\n"
    );
    let tell = |session: &mut Session, size: i64, resident: i64| {
        let mut frame = FrameBuilder::new(nr::NURITEO_MEMORY, 1);
        frame.arg(0, size).arg(1, resident);
        session.ret(&frame)
    };
    assert_eq!(tell(&mut session, 4096, 8192), errno(Errno::EINVAL));
    assert_eq!(tell(&mut session, -1, 0), errno(Errno::EINVAL));
    assert_eq!(tell(&mut session, 8 << 20, 4 << 20), 0);
    assert_eq!(
        text(&mut session, "/proc/self/statm"),
        "2048 1024 0 0 0 1024 0\n"
    );
    let status = text(&mut session, "/proc/self/status");
    assert!(status.contains("VmSize:\t    8192 kB\n"), "{status}");
    assert!(status.contains("VmRSS:\t    4096 kB\n"), "{status}");
    let stat = text(&mut session, "/proc/self/stat");
    let fields: Vec<&str> = stat
        .rsplit(") ")
        .next()
        .expect("fields")
        .split(' ')
        .collect();
    // vsize in bytes and rss in pages: fields 23 and 24, after the name.
    assert_eq!((fields[20], fields[21]), ("8388608", "1024"));

    let mut fork = FrameBuilder::new(nr::NURITEO_FORK, 1);
    fork.arg(0, 0).arg(2, 17);
    let child = session.ret(&fork);
    assert_eq!(
        text(&mut session, &format!("/proc/{child}/statm")),
        "2048 1024 0 0 0 1024 0\n"
    );
}

#[test]
fn a_riscv64_program_reads_the_cpuinfo_of_its_machine() {
    let mut session = Session::new();
    let pid = session.kernel.pid_of(session.task).expect("alive");
    let image = ProcessImage {
        kind: system_core::ImageKind::Elf,
        ..ProcessImage::default()
    };
    let program = session.kernel.create_process(pid, image).expect("a child");
    let (fd, _) = common::call(
        &mut session.kernel,
        program,
        &common::openat("/proc/cpuinfo", 0, 0),
    );
    assert!(fd >= 0);
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, fd).output(1, 1 << 16).arg(2, 1 << 16);
    let (count, out) = common::call(&mut session.kernel, program, &read);
    let cpuinfo =
        String::from_utf8(out[..usize::try_from(count).expect("read")].to_vec()).expect("utf8");
    let harts: Vec<&str> = cpuinfo.split_terminator("\n\n").collect();
    let counted = text(&mut session, "/proc/cpuinfo")
        .lines()
        .filter(|line| line.starts_with("processor"))
        .count();
    assert_eq!(harts.len(), counted, "as many harts as the kernel has CPUs");
    let isa = "rv64imafdcv_zicbom_zicbop_zicboz_zicond_zicsr_zifencei_zihintntl_zihintpause_zimop_\
               zaamo_zalrsc_zawrs_zfa_zfh_zfhmin_zca_zcb_zcd_zcmop_zba_zbb_zbc_zbkb_zbkc_zbs_zvbb_zvbc_\
               zve32f_zve32x_zve64d_zve64f_zve64x_zvfh_zvfhmin_zvkb";
    assert_eq!(
        harts[0],
        format!(
            "processor\t: 0\nhart\t\t: 0\nisa\t\t: {isa}\nmmu\t\t: sv39\n\
             mvendorid\t: 0x0\nmarchid\t\t: 0x0\nmimpid\t\t: 0x0\nhart isa\t: {isa}"
        )
    );
    // Another kind of program reads of the kernel's own machine.
    assert!(text(&mut session, "/proc/cpuinfo").contains("model name"));
}

#[test]
fn a_thread_is_a_directory_of_its_own_that_is_not_listed() {
    let mut session = Session::new();
    let me = session.task.as_u32();
    let other = session
        .kernel
        .create_thread(session.task)
        .expect("a thread");
    let other = other.as_u32();
    let tasks: Vec<String> = session
        .list(&format!("/proc/{me}/task"))
        .into_iter()
        .map(|(name, _)| name)
        .collect();
    assert!(tasks.contains(&other.to_string()), "{tasks:?}");
    let root = session.list("/proc");
    assert!(!root.iter().any(|(name, _)| *name == other.to_string()));
    let status = text(&mut session, &format!("/proc/{other}/status"));
    for line in [format!("Tgid:\t{me}"), format!("Pid:\t{other}")] {
        assert!(status.lines().any(|found| found == line), "{status}");
    }
    // A number is a name only as Linux writes it.
    assert_eq!(
        session.read_file(&format!("/proc/0{me}/status")),
        Err(errno(Errno::ENOENT))
    );
    // The name of one is changed by writing it.
    session.write_file("/proc/self/comm", b"renamed");
    assert_eq!(text(&mut session, "/proc/self/comm"), "renamed\n");
}
