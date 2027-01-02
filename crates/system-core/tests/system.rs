//! System calls whose results depend on the host or on kernel identity: `uname`, `sysinfo`,
//! randomness, clocks, affinity, limits, process ids, and `fsync`.

#![cfg(feature = "kernel")]

mod common;

use std::cell::RefCell;
use std::rc::Rc;

use common::{Record, RecordingHost, Session, SharedDevice, errno};
use system_core::abi::{
    Errno, FrameBuilder, Rlimit, Sysinfo, Timespec, Tms, Utsname, clock, nr, open, random, rlimit,
};
use system_core::host::TestHost;
use system_core::storage::MemDevice;
use system_core::wait::Slot;
use system_core::{Pid, ProcessImage};

fn c_field(field: &[u8]) -> &str {
    let end = field
        .iter()
        .position(|byte| *byte == 0)
        .expect("NUL-padded");
    std::str::from_utf8(&field[..end]).expect("ascii")
}

#[test]
fn uname_reports_the_documented_identity() {
    let mut session = Session::new();
    let mut builder = FrameBuilder::new(nr::UNAME, 1);
    builder.output(0, Utsname::SIZE);
    let (ret, out) = session.run(&builder);
    assert_eq!(ret, 0);
    let uts = Utsname::decode(&out);
    assert_eq!(c_field(&uts.sysname), "Linux");
    assert_eq!(c_field(&uts.nodename), "nuriteo");
    assert_eq!(c_field(&uts.release), "6.12.0-nuriteo");
    assert_eq!(c_field(&uts.version), "#1 SMP NURITEO");
    assert_eq!(
        c_field(&uts.machine),
        "wasm32",
        "design 5.1: machine matches process.arch"
    );
    assert_eq!(c_field(&uts.domainname), "(none)");
}

fn sysinfo(session: &mut Session) -> Sysinfo {
    let mut builder = FrameBuilder::new(nr::SYSINFO, 1);
    builder.output(0, Sysinfo::SIZE);
    let (ret, out) = session.run(&builder);
    assert_eq!(ret, 0);
    Sysinfo::decode(&out)
}

#[test]
fn sysinfo_reports_host_memory_and_tmpfs_use() {
    let mut session = Session::new();
    let before = sysinfo(&mut session);
    assert_eq!(
        (before.totalram, before.mem_unit, before.procs),
        (TestHost::MEMORY, 1, 2)
    );
    assert!(before.freeram <= before.totalram);
    assert_eq!((before.totalswap, before.freeswap), (0, 0));
    session.write_file("/tmp/big", &vec![1; 1 << 20]);
    session.write_file("/home/user/stored", &vec![1; 1 << 20]);
    session
        .kernel
        .create_process(Pid::INIT, ProcessImage::default())
        .expect("init exists");
    let after = sysinfo(&mut session);
    assert_eq!(
        before.freeram - after.freeram,
        1 << 20,
        "only /tmp counts against memory"
    );
    assert_eq!(after.sharedram - before.sharedram, 1 << 20);
    assert_eq!(after.procs, 3);
    assert!(after.uptime >= before.uptime);
}

#[test]
fn random_bytes_come_from_the_host_in_chunks_it_can_serve() {
    let record = Rc::new(RefCell::new(Record::default()));
    let mut session = Session::with_host(RecordingHost::new(Rc::clone(&record)));
    // The boot took some for its id.
    record.borrow_mut().random_chunks.clear();
    let len = 200_000;
    let mut builder = FrameBuilder::new(nr::GETRANDOM, 1);
    builder
        .output(0, len)
        .arg(1, i64::try_from(len).expect("small"))
        .arg(2, 0);
    let (ret, out) = session.run(&builder);
    assert_eq!(ret, i64::try_from(len).expect("small"));
    assert!(
        out.iter().any(|byte| *byte != 0),
        "the host filled the buffer"
    );
    assert_eq!(
        record.borrow().random_chunks,
        vec![65_536, 65_536, 65_536, 3_392]
    );

    record.borrow_mut().random_chunks.clear();
    let fd = session.open("/dev/urandom", open::O_RDONLY);
    let mut read = FrameBuilder::new(nr::READ, 1);
    read.arg(0, fd).output(1, 70_000).arg(2, 70_000);
    assert_eq!(session.ret(&read), 70_000);
    assert_eq!(record.borrow().random_chunks, vec![65_536, 4_464]);

    for flags in [
        random::GRND_NONBLOCK,
        random::GRND_RANDOM,
        random::GRND_INSECURE,
    ] {
        let mut builder = FrameBuilder::new(nr::GETRANDOM, 1);
        builder.output(0, 8).arg(1, 8).arg(2, i64::from(flags));
        assert_eq!(
            session.ret(&builder),
            8,
            "flags {flags:#x} never block on a ready pool"
        );
    }
}

fn clock_gettime(session: &mut Session, id: u32) -> Timespec {
    let mut builder = FrameBuilder::new(nr::CLOCK_GETTIME, 1);
    builder.arg(0, i64::from(id)).output(1, Timespec::SIZE);
    let (ret, out) = session.run(&builder);
    assert_eq!(ret, 0, "clock {id}");
    Timespec::decode(&out)
}

#[test]
fn clocks_follow_the_host() {
    let mut session = Session::new();
    let wall = clock_gettime(&mut session, clock::CLOCK_REALTIME);
    assert!(
        wall.tv_sec >= TestHost::EPOCH_SECS,
        "realtime is the host wall clock"
    );
    let first = clock_gettime(&mut session, clock::CLOCK_MONOTONIC);
    let second = clock_gettime(&mut session, clock::CLOCK_BOOTTIME);
    assert!(second > first, "monotonic clocks advance");
    assert!(
        first.tv_sec < TestHost::EPOCH_SECS,
        "monotonic counts from boot"
    );
    let cpu = clock_gettime(&mut session, clock::CLOCK_PROCESS_CPUTIME_ID);
    assert!(cpu < clock_gettime(&mut session, clock::CLOCK_MONOTONIC));
    let mut tod = FrameBuilder::new(nr::GETTIMEOFDAY, 1);
    tod.output(0, 16).arg(1, 0);
    let (ret, out) = session.run(&tod);
    assert_eq!(ret, 0);
    let usec = i64::from_le_bytes(out[8..16].try_into().expect("8 bytes"));
    assert!((0..1_000_000).contains(&usec), "tv_usec is microseconds");
    for (id, nanos) in [
        (clock::CLOCK_MONOTONIC, 1),
        (clock::CLOCK_REALTIME_COARSE, 1_000_000),
    ] {
        let mut res = FrameBuilder::new(nr::CLOCK_GETRES, 1);
        res.arg(0, i64::from(id)).output(1, Timespec::SIZE);
        let (ret, out) = session.run(&res);
        assert_eq!(
            (ret, Timespec::decode(&out).tv_nsec),
            (0, nanos),
            "clock {id}"
        );
    }
}

#[test]
fn sched_getaffinity_sets_one_bit_per_host_cpu() {
    let mut session = Session::new();
    let mut builder = FrameBuilder::new(nr::SCHED_GETAFFINITY, 1);
    builder.arg(0, 0).arg(1, 128).output(2, 128);
    let (ret, out) = session.run(&builder);
    assert_eq!(ret, 8, "one unsigned long covers four CPUs");
    assert_eq!(out[0], 0b1111);
    assert!(out[1..].iter().all(|byte| *byte == 0));
}

fn getrlimit(session: &mut Session, resource: u32) -> Rlimit {
    let mut builder = FrameBuilder::new(nr::GETRLIMIT, 1);
    builder.arg(0, i64::from(resource)).output(1, Rlimit::SIZE);
    let (ret, out) = session.run(&builder);
    assert_eq!(ret, 0);
    Rlimit::decode(&out)
}

#[test]
fn rlimits_start_at_linux_defaults_and_children_inherit_them() {
    let mut session = Session::new();
    let nofile = getrlimit(&mut session, rlimit::RLIMIT_NOFILE);
    assert_eq!((nofile.rlim_cur, nofile.rlim_max), (1024, 4096));
    let stack = getrlimit(&mut session, rlimit::RLIMIT_STACK);
    assert_eq!(stack.rlim_cur, 8 << 20);
    let mut lower = FrameBuilder::new(nr::SETRLIMIT, 1);
    let mut bytes = [0; Rlimit::SIZE];
    Rlimit {
        rlim_cur: 3,
        rlim_max: 4096,
    }
    .encode(&mut bytes);
    lower
        .arg(0, i64::from(rlimit::RLIMIT_NOFILE))
        .input(1, &bytes);
    assert_eq!(session.ret(&lower), 0);
    let parent = session.kernel.pid_of(session.task).expect("live");
    let child = session
        .kernel
        .create_process(parent, ProcessImage::default())
        .expect("init exists");
    session.task = child;
    assert_eq!(
        getrlimit(&mut session, rlimit::RLIMIT_NOFILE).rlim_cur,
        3,
        "inherited"
    );
    for expected in [0, 1, 2] {
        assert_eq!(session.open("/etc/hosts", open::O_RDONLY), expected);
    }
    assert_eq!(
        session.open("/etc/hosts", open::O_RDONLY),
        errno(Errno::EMFILE)
    );
}

#[test]
fn process_ids_reflect_parent_and_task() {
    let mut session = Session::new();
    let ppid = session.ret(&FrameBuilder::new(nr::GETPPID, 1));
    assert_eq!(ppid, 1, "the first process is a child of init");
    let child = session
        .kernel
        .create_process(Pid::INIT, ProcessImage::default())
        .expect("init exists");
    session.task = child;
    assert_eq!(session.ret(&FrameBuilder::new(nr::GETPPID, 1)), 1);
    assert_eq!(
        session.ret(&FrameBuilder::new(nr::GETTID, 1)),
        i64::from(child.as_u32())
    );
    for number in [nr::GETUID, nr::GETEUID, nr::GETGID, nr::GETEGID] {
        assert_eq!(session.ret(&FrameBuilder::new(number, 1)), 1000);
    }
}

#[test]
fn fsync_and_sync_make_root_files_survive_a_reboot() {
    let device = SharedDevice::new(MemDevice::new());
    let mut session = Session::on_device(&device);
    let reboot = || Session::on_device(&device.copy());
    let fsync = |number, fd| {
        let mut builder = FrameBuilder::new(number, 1);
        builder.arg(0, fd);
        builder
    };
    session.write_file("/tmp/f", b"x");
    let memory = session.open("/tmp/f", open::O_RDONLY);
    assert_eq!(session.ret(&fsync(nr::FSYNC, memory)), 0);
    session.write_file("/home/user/f", b"first");
    assert_eq!(
        reboot().read_file("/home/user/f"),
        Err(errno(Errno::ENOENT)),
        "nothing committed yet"
    );
    let stored = session.open("/home/user/f", open::O_RDWR);
    assert_eq!(session.ret(&fsync(nr::FSYNC, stored)), 0);
    assert_eq!(reboot().read_file("/home/user/f"), Ok(b"first".to_vec()));
    for (number, text) in [(nr::FDATASYNC, &b"second"[..]), (nr::SYNCFS, b"third!")] {
        session.write_file("/home/user/f", text);
        assert_eq!(session.ret(&fsync(number, stored)), 0);
        assert_eq!(reboot().read_file("/home/user/f"), Ok(text.to_vec()));
    }
    session.write_file("/home/user/g", b"synced");
    assert_eq!(session.ret(&FrameBuilder::new(nr::SYNC, 1)), 0);
    assert_eq!(reboot().read_file("/home/user/g"), Ok(b"synced".to_vec()));
    assert_eq!(reboot().read_file("/tmp/f"), Err(errno(Errno::ENOENT)));
    session.write_file("/home/user/f", b"lost");
    device.failing.set(true);
    assert_eq!(session.ret(&fsync(nr::FSYNC, stored)), errno(Errno::EIO));
    assert_eq!(
        session.ret(&FrameBuilder::new(nr::SYNC, 1)),
        0,
        "sync reports no failure"
    );
}

#[test]
fn a_process_exit_commits_what_it_wrote() {
    let device = SharedDevice::new(MemDevice::new());
    let mut session = Session::on_device(&device);
    session.write_file("/home/user/exit", b"written before exit");
    assert_eq!(
        Session::on_device(&device.copy()).read_file("/home/user/exit"),
        Err(errno(Errno::ENOENT))
    );
    let mut exit = FrameBuilder::new(nr::EXIT_GROUP, 1);
    exit.arg(0, 0);
    assert!(matches!(
        session
            .kernel
            .submit(session.task, system_core::wait::Slot::Sync, exit.build()),
        system_core::wait::SysOutcome::Exited
    ));
    assert_eq!(
        Session::on_device(&device.copy()).read_file("/home/user/exit"),
        Ok(b"written before exit".to_vec())
    );
}

fn times(session: &mut Session) -> (i64, Tms) {
    let mut builder = FrameBuilder::new(nr::TIMES, 1);
    builder.output(0, Tms::SIZE);
    let (ret, out) = session.run(&builder);
    assert!(ret >= 0, "times returned {ret}");
    (ret, Tms::decode(&out))
}

#[test]
fn times_counts_ticks_since_boot_and_the_cpu_time_of_waited_children() {
    let mut session = Session::new();
    let (boot, before) = times(&mut session);
    assert_eq!(
        (before.tms_stime, before.tms_cutime, before.tms_cstime),
        (0, 0, 0)
    );
    session.advance(2_000_000_000);
    let (later, after) = times(&mut session);
    assert_eq!(later - boot, 200, "ticks advance at USER_HZ 100");
    assert_eq!(
        after.tms_utime - before.tms_utime,
        200,
        "user time is the process's age"
    );

    let parent = session.kernel.pid_of(session.task).expect("live");
    let child = session
        .kernel
        .create_process(parent, ProcessImage::default())
        .expect("live parent");
    common::begin(&mut session.kernel, child);
    session.advance(1_500_000_000);
    let mut exit = FrameBuilder::new(nr::EXIT_GROUP, 1);
    exit.arg(0, 0);
    session.kernel.submit(child, Slot::Sync, exit.build());
    session.advance(3_000_000_000);
    let (_, unwaited) = times(&mut session);
    assert_eq!(
        unwaited.tms_cutime, 0,
        "a zombie's time counts once it is waited for"
    );
    let mut wait = FrameBuilder::new(nr::WAIT4, 1);
    wait.arg(0, -1).arg(2, 0).output(3, 144);
    let (pid, usage) = session.run(&wait);
    assert_eq!(pid, i64::from(child.as_u32()));
    let field = |at: usize| i64::from_le_bytes(usage[at..at + 8].try_into().expect("8 bytes"));
    // The clock of the test moves a little with each call.
    assert!(
        field(0) == 1 && (500_000..500_100).contains(&field(8)),
        "wait4 says what the child used: {}.{:06}",
        field(0),
        field(8)
    );
    assert!(
        field(16) == 0 && (1..100).contains(&field(24)),
        "all it did in the kernel was to exit: {}.{:06}",
        field(16),
        field(24)
    );
    assert!(usage[32..].iter().all(|byte| *byte == 0));
    let (_, waited) = times(&mut session);
    assert_eq!(waited.tms_cutime, 150, "the child's time ends at its exit");
    assert_eq!(waited.tms_cstime, 0);

    let mut null = FrameBuilder::new(nr::TIMES, 1);
    null.arg(0, 0);
    assert!(
        session.ret(&null) >= later,
        "a null buffer still returns the ticks"
    );
}

#[test]
fn time_in_the_kernel_is_system_time_everywhere_it_is_told() {
    let mut session = Session::new();
    let mut ask = FrameBuilder::new(nr::GETPPID, 1);
    ask.arg(0, 0);
    session.ret(&ask);
    session.advance(1_000_000_000);
    // The clock of the test moves by a microsecond each time it is read, which a call does as
    // it begins and as it ends.
    for _ in 0..50_000 {
        session.ret(&ask);
    }
    let (_, now) = times(&mut session);
    assert!(
        (100..=105).contains(&now.tms_utime) && now.tms_stime >= 5,
        "{now:?}"
    );

    let usage = |session: &mut Session, who: i64| {
        let mut frame = FrameBuilder::new(nr::GETRUSAGE, 1);
        frame.arg(0, who).output(1, 144);
        let (ret, out) = session.run(&frame);
        assert_eq!(ret, 0);
        let field = |at: usize| i64::from_le_bytes(out[at..at + 8].try_into().expect("8 bytes"));
        (
            field(0) * 1_000_000 + field(8),
            field(16) * 1_000_000 + field(24),
        )
    };
    let (user, system) = usage(&mut session, 0);
    let (thread_user, thread_system) = usage(&mut session, 1);
    assert!((system / 10_000 - now.tms_stime).abs() <= 1, "{system} µs");
    assert!(thread_user - user < 100 && thread_system - system < 100);
    let mut clock = FrameBuilder::new(nr::CLOCK_GETTIME, 1);
    clock.arg(0, 2).output(1, Timespec::SIZE);
    let (_, out) = session.run(&clock);
    let total = Timespec::decode(&out);
    let total = total.tv_sec * 1_000_000 + total.tv_nsec / 1000;
    assert!(
        (0..100).contains(&(total - user - system)),
        "the CPU clock has both: {total}, {user} and {system}"
    );

    let pid = session.task.as_u32();
    let stat = session
        .read_file(&format!("/proc/{pid}/stat"))
        .expect("the process");
    let stat = String::from_utf8(stat).expect("text");
    let fields: Vec<&str> = stat
        .rsplit(')')
        .next()
        .expect("fields")
        .split(' ')
        .collect();
    let ticks = |at: usize| fields[at - 2].parse::<i64>().expect("a number");
    assert!((ticks(14) - now.tms_utime).abs() <= 1, "{stat}");
    assert!((ticks(15) - now.tms_stime).abs() <= 1, "{stat}");
}

#[test]
fn getgroups_reports_the_primary_group() {
    let mut session = Session::new();
    let mut count = FrameBuilder::new(nr::GETGROUPS, 1);
    count.arg(0, 0).arg(1, 0);
    assert_eq!(session.ret(&count), 1);
    let mut list = FrameBuilder::new(nr::GETGROUPS, 1);
    list.arg(0, 4).output(1, 16);
    let (ret, out) = session.run(&list);
    assert_eq!((ret, &out[..4]), (1, &1000_u32.to_le_bytes()[..]));
    let mut negative = FrameBuilder::new(nr::GETGROUPS, 1);
    negative.arg(0, -1).arg(1, 0);
    assert_eq!(session.ret(&negative), errno(Errno::EINVAL));
}
