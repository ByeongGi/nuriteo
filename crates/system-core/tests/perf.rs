//! `perf_event_open`: the counters, samples and records of threads.

#![cfg(feature = "kernel")]

mod common;

use common::{Session, call, cstr, errno, len};
use system_core::abi::{Errno, FrameBuilder, SpawnBlock, at, nr, open as flags};
use system_core::host::{TestClock, TestHost, TestRunners};
use system_core::wait::Slot;
use system_core::{ImageKind, Kernel, Pid, ProcessImage, TaskId};

const SOFTWARE: u32 = 1;
const INSTRUCTIONS: u64 = 1;
const CYCLES: u64 = 0;
const DUMMY: u64 = 9;
const HARDWARE: u32 = 0;
const TASK_CLOCK: u64 = 1;
const CONTEXT_SWITCHES: u64 = 3;
const PAGE_FAULTS: u64 = 2;
const DISABLED: u64 = 1;
const INHERIT: u64 = 2;
const EXCLUDE_USER: u64 = 1 << 4;
const EXCLUDE_KERNEL: u64 = 1 << 5;
const COMM: u64 = 1 << 9;
const ENABLE_ON_EXEC: u64 = 1 << 12;
const TASK: u64 = 1 << 13;
const MMAP2: u64 = 1 << 23 | 1 << 8;
const PAGE: i64 = 4096;
const FD_CLOEXEC: i64 = 8;
const ENABLE: i64 = 0x2400;
const DISABLE: i64 = 0x2401;
const REFRESH: i64 = 0x2402;
const RESET: i64 = 0x2403;
const ID: i64 = 0x8008_2407;

fn attr(kind: u32, config: u64, read_format: u64, bits: u64) -> Vec<u8> {
    let mut attr = vec![0; 64];
    attr[..4].copy_from_slice(&kind.to_le_bytes());
    attr[4..8].copy_from_slice(&64u32.to_le_bytes());
    attr[8..16].copy_from_slice(&config.to_le_bytes());
    attr[32..40].copy_from_slice(&read_format.to_le_bytes());
    attr[40..48].copy_from_slice(&bits.to_le_bytes());
    attr
}

fn open(session: &mut Session, attr: &[u8], pid: i64, cpu: i64, group: i64, flags: i64) -> i64 {
    let mut frame = FrameBuilder::new(nr::PERF_EVENT_OPEN, 1);
    frame
        .input(0, attr)
        .arg(1, len(attr.len()))
        .arg(2, pid)
        .arg(3, cpu)
        .arg(4, group)
        .arg(5, flags);
    session.ret(&frame)
}

fn read(session: &mut Session, fd: i64, room: usize) -> Result<Vec<u64>, i64> {
    let mut frame = FrameBuilder::new(nr::READ, 1);
    frame.arg(0, fd).output(1, room).arg(2, len(room));
    let (ret, out) = session.run(&frame);
    let got = usize::try_from(ret).map_err(|_| ret)?;
    Ok(out[..got]
        .chunks(8)
        .map(|word| u64::from_le_bytes(word.try_into().expect("a word")))
        .collect())
}

fn ioctl(session: &mut Session, fd: i64, request: i64) -> i64 {
    let mut frame = FrameBuilder::new(nr::IOCTL, 1);
    frame.arg(0, fd).arg(1, request).arg(2, 0);
    session.ret(&frame)
}

#[test]
fn a_task_clock_counts_the_time_its_thread_runs_while_enabled() {
    let mut session = Session::new();
    let clock = attr(SOFTWARE, TASK_CLOCK, 0, DISABLED);
    let fd = open(&mut session, &clock, 0, -1, -1, FD_CLOEXEC);
    assert!(fd >= 0, "{fd}");
    let value = |session: &mut Session| read(session, fd, 8).expect("read")[0];
    session.advance(1_000_000);
    assert_eq!(value(&mut session), 0);
    assert_eq!(ioctl(&mut session, fd, ENABLE), 0);
    session.advance(5_000_000);
    let counted = value(&mut session);
    assert!((5_000_000..6_000_000).contains(&counted), "{counted}");
    assert_eq!(ioctl(&mut session, fd, DISABLE), 0);
    let stopped = value(&mut session);
    session.advance(7_000_000);
    assert_eq!(value(&mut session), stopped);
    assert_eq!(ioctl(&mut session, fd, ENABLE), 0);
    session.advance(1_000_000);
    assert!(value(&mut session) >= stopped + 1_000_000);
    assert_eq!(ioctl(&mut session, fd, RESET), 0);
    assert!(value(&mut session) < 1_000_000);
    assert_eq!(read(&mut session, fd, 4), Err(errno(Errno::ENOSPC)));
    assert_eq!(ioctl(&mut session, fd, REFRESH), errno(Errno::EINVAL));
    // The requests are a counter's alone.
    let other = session.open("/tmp", 0);
    assert_eq!(ioctl(&mut session, other, ENABLE), errno(Errno::ENOTTY));
}

#[test]
fn a_counter_reads_its_times_and_its_id_as_the_format_asks() {
    let mut session = Session::new();
    let fd = open(
        &mut session,
        &attr(SOFTWARE, TASK_CLOCK, 7, 0),
        0,
        -1,
        -1,
        0,
    );
    session.advance(300_000_000);
    let words = read(&mut session, fd, 64).expect("read");
    assert_eq!(words.len(), 4);
    assert!(words[0] >= 300_000_000, "{words:?}");
    // A thread's counter counts whenever the thread runs: enabled and running are one time.
    assert_eq!((words[1], words[2]), (words[0], words[0]));
    let mut id = FrameBuilder::new(nr::IOCTL, 1);
    id.arg(0, fd).arg(1, ID).output(2, 8);
    let (ret, out) = session.run(&id);
    assert_eq!(ret, 0);
    assert_eq!(out[..8], words[3].to_le_bytes());

    // Nothing here faults or migrates; a thread that parks is switched out.
    let faults = open(
        &mut session,
        &attr(SOFTWARE, PAGE_FAULTS, 0, 0),
        0,
        -1,
        -1,
        0,
    );
    session.advance(300);
    assert_eq!(read(&mut session, faults, 8), Ok(vec![0]));
    let switches = attr(SOFTWARE, CONTEXT_SWITCHES, 0, 0);
    assert!(open(&mut session, &switches, 0, -1, -1, 0) >= 0);
}

/// The same with a period for samples of `sample`.
fn sampling(kind: u32, config: u64, bits: u64, period: u64, sample: u64) -> Vec<u8> {
    let mut attr = attr(kind, config, 0, bits);
    attr[16..24].copy_from_slice(&period.to_le_bytes());
    attr[24..32].copy_from_slice(&sample.to_le_bytes());
    // `wakeup_events`.
    attr[48..52].copy_from_slice(&1u32.to_le_bytes());
    attr
}

/// A clock whose samples have a place and a chain of up to `depth` calls.
fn chained(depth: u16, bits: u64) -> Vec<u8> {
    let mut attr = sampling(SOFTWARE, TASK_CLOCK, bits, 1_000_000, 1 | 1 << 5);
    attr.resize(112, 0);
    attr[108..110].copy_from_slice(&depth.to_le_bytes());
    attr
}

/// Threads of a riscv64 program whose instructions the test counts.
struct Rig {
    kernel: Kernel,
    runners: TestRunners,
    clock: TestClock,
    main: TaskId,
}

impl Rig {
    fn new() -> Self {
        let host = TestHost::default();
        let (runners, clock) = (host.runners(), host.clock());
        let mut kernel = Kernel::new(host);
        let image = ProcessImage {
            kind: ImageKind::Elf,
            ..ProcessImage::default()
        };
        let main = kernel
            .create_process_as(Pid::INIT, image, true)
            .expect("init exists");
        let mut rig = Self {
            kernel,
            runners,
            clock,
            main,
        };
        rig.ret(main, nr::GETPID, &[]);
        rig
    }

    fn ret(&mut self, task: TaskId, number: u32, args: &[i64]) -> i64 {
        let mut frame = FrameBuilder::new(number, 1);
        for (index, arg) in args.iter().enumerate() {
            frame.arg(index, *arg);
        }
        call(&mut self.kernel, task, &frame).0
    }

    fn event(&mut self, attr: &[u8], pid: i64, cpu: i64, group: i64, flags: i64) -> i64 {
        let mut frame = FrameBuilder::new(nr::PERF_EVENT_OPEN, 1);
        frame
            .input(0, attr)
            .arg(1, len(attr.len()))
            .arg(2, pid)
            .arg(3, cpu)
            .arg(4, group)
            .arg(5, flags);
        call(&mut self.kernel, self.main, &frame).0
    }

    fn words(&mut self, fd: i64) -> Vec<u64> {
        let mut frame = FrameBuilder::new(nr::READ, 1);
        frame.arg(0, fd).output(1, 256).arg(2, 256);
        let (ret, out) = call(&mut self.kernel, self.main, &frame);
        words(&out[..usize::try_from(ret).expect("it reads")])
    }

    fn work(&mut self, task: TaskId) -> Vec<u64> {
        let mut frame = FrameBuilder::new(nr::NURITEO_PERF_WORK, 1);
        frame.arg(0, 0).arg(1, 0).output(2, 56);
        let (ret, out) = call(&mut self.kernel, task, &frame);
        assert_eq!(ret, 0);
        words(&out[..56])
    }

    /// The records for the memory at `addr`, each with its type and the words after its header.
    fn take(&mut self, addr: i64, tail: i64) -> Vec<(u64, Vec<u64>)> {
        let mut frame = FrameBuilder::new(nr::NURITEO_PERF_TAKE, 1);
        frame.arg(0, addr).arg(1, tail).output(2, 8192).arg(3, 8192);
        let (ret, out) = call(&mut self.kernel, self.main, &frame);
        let all = words(&out[..usize::try_from(ret).expect("bytes")]);
        let mut rest = &all[..];
        let mut records = Vec::new();
        while let [head, after @ ..] = rest {
            let length = usize::try_from(head >> 48).expect("short") / 8 - 1;
            records.push((head & 0xffff_ffff, after[..length].to_vec()));
            rest = &after[length..];
        }
        records
    }

    fn poll(&mut self, fd: i64) -> i16 {
        let mut entry = i32::try_from(fd).expect("small").to_le_bytes().to_vec();
        entry.extend([1, 0, 0, 0]);
        let mut frame = FrameBuilder::new(nr::PPOLL, 1);
        frame
            .inout(0, &entry)
            .arg(1, 1)
            .input(2, &[0; 16])
            .arg(3, 0)
            .arg(4, 8);
        let (ret, out) = call(&mut self.kernel, self.main, &frame);
        assert!(ret >= 0, "{ret}");
        i16::from_le_bytes([out[6], out[7]])
    }

    fn comm(&mut self, task: TaskId, name: &str) {
        let mut frame = FrameBuilder::new(nr::NURITEO_SET_COMM, 1);
        let name = cstr(name);
        frame.input(0, &name).arg(1, len(name.len()));
        assert_eq!(call(&mut self.kernel, task, &frame).0, 0);
    }
}

fn words(bytes: &[u8]) -> Vec<u64> {
    let word = |word: &[u8]| u64::from_le_bytes(word.try_into().expect("a word"));
    bytes.chunks(8).map(word).collect()
}

#[test]
fn what_is_not_counted_here_is_refused_as_linux_refuses_it() {
    let mut session = Session::new();
    let clock = attr(SOFTWARE, TASK_CLOCK, 0, 0);
    let mut refused = |attr: &[u8], pid, cpu, group, flags, with: Errno| {
        let opened = open(&mut session, attr, pid, cpu, group, flags);
        assert_eq!(opened, errno(with), "{attr:?} {pid} {cpu} {group} {flags}");
    };
    // The caches are a processor's own to count, and only a riscv64 program's runner counts
    // instructions.
    refused(&attr(HARDWARE, 3, 0, 0), 0, -1, -1, 0, Errno::ENOENT);
    refused(&attr(HARDWARE, 1, 0, 0), 0, -1, -1, 0, Errno::ENOENT);
    refused(&attr(SOFTWARE, 1000, 0, 0), 0, -1, -1, 0, Errno::ENOENT);
    refused(&clock, 0, -1, -1, 1 << 20, Errno::EINVAL);
    refused(&clock[..32], 0, -1, -1, 0, Errno::E2BIG);
    refused(&clock, 9999, -1, -1, 0, Errno::ESRCH);
    refused(&clock, -1, -1, -1, 0, Errno::EINVAL);
    refused(&clock, -1, 0, -1, 0, Errno::EACCES);
    refused(&clock, 0, 99, -1, 0, Errno::EINVAL);
    refused(&clock, 0, -1, 77, 0, Errno::EBADF);
    refused(&clock, 0, 0, 0, 4, Errno::EOPNOTSUPP);
    refused(&attr(SOFTWARE, 1, 32, 0), 0, -1, -1, 0, Errno::EINVAL);
    refused(&attr(SOFTWARE, 1, 0, 1 << 50), 0, -1, -1, 0, Errno::EINVAL);
    // Registers; a switch, which the kernel does not see the place of.
    let registers = sampling(SOFTWARE, TASK_CLOCK, 0, 1000, 1 << 12);
    refused(&registers, 0, -1, -1, 0, Errno::EOPNOTSUPP);
    refused(&chained(128, 0), 0, -1, -1, 0, Errno::EOVERFLOW);
    let switch = sampling(SOFTWARE, CONTEXT_SWITCHES, 0, 1, 1);
    refused(&switch, 0, -1, -1, 0, Errno::EOPNOTSUPP);
    // More samples a second than `perf_event_max_sample_rate`.
    let often = sampling(SOFTWARE, TASK_CLOCK, 1 << 10, 1_000_000, 1);
    refused(&often, 0, -1, -1, 0, Errno::EINVAL);
}

#[test]
fn who_may_count_what_goes_by_the_setting() {
    let mut session = Session::new();
    let clock = attr(SOFTWARE, TASK_CLOCK, 0, 0);
    let setting = "/proc/sys/kernel/perf_event_paranoid";
    assert_eq!(session.read_file(setting), Ok(b"1\n".to_vec()));
    let root = session
        .kernel
        .create_process_as(Pid::INIT, ProcessImage::default(), true)
        .expect("init exists");
    let mut set = |value: &str| {
        let me = std::mem::replace(&mut session.task, root);
        let fd = session.open(setting, flags::O_WRONLY);
        let mut write = FrameBuilder::new(nr::WRITE, 1);
        write
            .arg(0, fd)
            .input(1, value.as_bytes())
            .arg(2, len(value.len()));
        assert_eq!(session.ret(&write), len(value.len()));
        // Root may whatever it says.
        assert!(open(&mut session, &clock, -1, 0, -1, 0) >= 0);
        session.task = me;
        assert_eq!(
            session.read_file(setting),
            Ok(format!("{value}\n").into_bytes())
        );
        let user = attr(SOFTWARE, TASK_CLOCK, 0, EXCLUDE_KERNEL);
        [
            open(&mut session, &clock, 0, -1, -1, 0),
            open(&mut session, &user, 0, -1, -1, 0),
            open(&mut session, &clock, -1, 0, -1, 0),
        ]
        .map(|fd| fd >= 0)
    };
    assert_eq!(set("2"), [false, true, false]);
    assert_eq!(set("0"), [true, true, true]);
    assert_eq!(set("-1"), [true, true, true]);
}

#[test]
fn a_group_counts_with_its_leader_and_is_read_at_once() {
    let mut rig = Rig::new();
    let leader = attr(HARDWARE, INSTRUCTIONS, 8 | 4 | 1 | 2, DISABLED);
    let leader = rig.event(&leader, 0, -1, -1, 0);
    let member = rig.event(&attr(HARDWARE, CYCLES, 0, 0), 0, -1, leader, 0);
    assert!(leader >= 0 && member >= 0, "{leader} {member}");
    let kernel = attr(HARDWARE, INSTRUCTIONS, 0, EXCLUDE_USER);
    let kernel = rig.event(&kernel, 0, -1, leader, 0);
    // A member leads no group, and a group is of one thread.
    let clock = attr(SOFTWARE, TASK_CLOCK, 0, 0);
    assert_eq!(rig.event(&clock, 0, -1, member, 0), errno(Errno::EINVAL));
    assert_eq!(rig.event(&clock, 0, 1, leader, 0), errno(Errno::EINVAL));

    rig.runners.ran(rig.main, 1000);
    assert_eq!(rig.words(member), [0], "the leader is not enabled");
    assert_eq!(rig.ret(rig.main, nr::IOCTL, &[leader, ENABLE, 0]), 0);
    rig.runners.ran(rig.main, 1700);
    let read = rig.words(leader);
    assert_eq!(read.len(), 3 + 3 * 2);
    assert_eq!((read[0], read[3], read[5], read[7]), (3, 700, 700, 0));
    assert!(read[1] > 0 && read[1] == read[2], "{read:?}");
    assert_ne!(read[4], read[6], "each has its id");
    assert_eq!(rig.ret(rig.main, nr::IOCTL, &[member, RESET, 1]), 0);
    assert_eq!(rig.words(leader)[3], 0);
    assert_eq!(rig.ret(rig.main, nr::IOCTL, &[leader, DISABLE, 0]), 0);
    rig.runners.ran(rig.main, 5000);
    assert_eq!(rig.words(member), [0]);
    // Without the leader the others are each for themselves.
    assert_eq!(rig.ret(rig.main, nr::CLOSE, &[leader]), 0);
    rig.runners.ran(rig.main, 5010);
    assert_eq!(rig.words(member), [10]);
    assert_eq!(rig.words(kernel), [0]);
    // `prctl` has what the thread opened stop.
    assert_eq!(rig.ret(rig.main, nr::PRCTL, &[31, 0, 0, 0, 0]), 0);
    rig.runners.ran(rig.main, 9000);
    assert_eq!(rig.words(member), [10]);
}

#[test]
fn what_a_thread_makes_is_counted_when_the_event_is_inherited() {
    let mut rig = Rig::new();
    let all = rig.event(&attr(HARDWARE, INSTRUCTIONS, 0, INHERIT), 0, -1, -1, 0);
    let one = rig.event(&attr(HARDWARE, INSTRUCTIONS, 0, 0), 0, -1, -1, 0);
    rig.runners.ran(rig.main, 100);
    let thread = rig.kernel.create_thread(rig.main).expect("room");
    rig.runners.ran(thread, 30);
    assert_eq!((rig.words(all), rig.words(one)), (vec![130], vec![100]));
    let mut exit = FrameBuilder::new(nr::EXIT, 1);
    exit.arg(0, 0);
    rig.runners.ran(thread, 50);
    rig.kernel.submit(thread, Slot::Sync, exit.build());
    assert_eq!((rig.words(all), rig.words(one)), (vec![150], vec![100]));
    // One for another processor counts what runs there: nothing does.
    let there = rig.event(&attr(HARDWARE, INSTRUCTIONS, 3, 0), 0, 1, -1, 0);
    rig.runners.ran(rig.main, 200);
    let read = rig.words(there);
    assert!(read[0] == 0 && read[1] > 0 && read[2] == 0, "{read:?}");
}

#[test]
fn samples_and_records_wait_for_the_memory_of_the_program() {
    const ADDR: i64 = 0x10_0000;
    let mut rig = Rig::new();
    // IP, TID and PERIOD.
    let bits = TASK | COMM | MMAP2;
    let clock = sampling(SOFTWARE, TASK_CLOCK, bits, 1_000_000, 1 | 2 | 1 << 8);
    let fd = rig.event(&clock, 0, -1, -1, 0);
    let map = |rig: &mut Rig, pages: i64| {
        rig.ret(rig.main, nr::NURITEO_PERF_MAP, &[fd, ADDR, pages * PAGE])
    };
    assert_eq!(map(&mut rig, 4), errno(Errno::EINVAL));
    assert_eq!(map(&mut rig, 3), 0);
    assert_eq!(map(&mut rig, 3), errno(Errno::EINVAL));
    assert_eq!(rig.runners.flagged(), [rig.main], "the runner has to know");
    let work = rig.work(rig.main);
    assert_eq!(work[..4], [1_000_000, 0, 0x10_0000, 8192]);
    assert!(rig.take(ADDR, 0).is_empty());
    assert!(rig.runners.flagged().is_empty());

    rig.clock.advance(2_500_000);
    assert_eq!(rig.ret(rig.main, nr::NURITEO_PERF_SAMPLE, &[0x1234]), 0);
    assert_eq!(rig.ret(rig.main, nr::NURITEO_PERF_SAMPLE, &[0x5678]), 0);
    assert_eq!(rig.runners.flagged(), [rig.main]);
    assert_eq!(rig.poll(fd), 1);
    let pid = u64::from(rig.main.as_u32());
    let id = pid << 32 | pid;
    // One period, though the thread was not seen for two and a half.
    assert_eq!(rig.take(ADDR, 0), [(9, vec![0x1234, id, 1_000_000])]);
    assert!(rig.take(ADDR, 32).is_empty());
    assert_eq!(rig.poll(fd), 0, "all of it was read");

    rig.comm(rig.main, "other");
    let thread = rig.kernel.create_thread(rig.main).expect("room");
    let records = rig.take(ADDR, 32);
    let name = u64::from_le_bytes(*b"other\0\0\0");
    assert_eq!(records[0], (3, vec![id, name]));
    let tids = pid << 32 | u64::from(thread.as_u32());
    assert_eq!((records[1].0, records[1].1[1]), (7, tids));
    assert_eq!(records.len(), 2);

    // A file the program is to run, which it maps.
    let lib = call(
        &mut rig.kernel,
        rig.main,
        &common::openat("/tmp/lib", flags::O_CREAT | flags::O_RDWR, 0o755),
    )
    .0;
    let at = 0x20_0000;
    rig.ret(rig.main, nr::NURITEO_MAPPED, &[lib, at, PAGE, 0, 1, 0]);
    rig.ret(rig.main, nr::NURITEO_MAPPED, &[lib, at, PAGE, 0, 257, 0]);
    let records = rig.take(ADDR, 200);
    assert_eq!(records.len(), 1, "what is not code was not asked for");
    assert_eq!(records[0].0, 10);
    assert_eq!(records[0].1[..3], [id, 0x20_0000, 4096]);
    assert!(records[0].1.contains(&u64::from_le_bytes(*b"/tmp/lib")));

    // The event goes on while it is mapped, and ends with the memory.
    assert_eq!(rig.ret(rig.main, nr::CLOSE, &[fd]), 0);
    assert_eq!(rig.work(rig.main)[0], 1_000_000);
    let gone = [-1, ADDR, 3 * PAGE, 0, 0, 0];
    assert_eq!(rig.ret(rig.main, nr::NURITEO_MAPPED, &gone), 0);
    assert_eq!(rig.work(rig.main)[..4], [0; 4]);
}

#[test]
fn a_sample_has_the_calls_the_program_is_in() {
    const ADDR: i64 = 0x10_0000;
    const USER: u64 = (-512_i64).cast_unsigned();
    const NOT_OF_THE_PROGRAM: u64 = 1 << 22;
    let sampled = |depth: u16, bits: u64, calls: &[u64]| {
        let mut rig = Rig::new();
        let fd = rig.event(&chained(depth, bits), 0, -1, -1, 0);
        assert!(fd >= 0, "{fd}");
        rig.ret(rig.main, nr::NURITEO_PERF_MAP, &[fd, ADDR, 9 * PAGE]);
        let depth = rig.work(rig.main)[6];
        rig.clock.advance(1_500_000);
        let calls: Vec<u8> = calls.iter().flat_map(|call| call.to_le_bytes()).collect();
        let mut frame = FrameBuilder::new(nr::NURITEO_PERF_SAMPLE, 1);
        frame.arg(0, 7).input(1, &calls).arg(2, len(calls.len()));
        assert_eq!(call(&mut rig.kernel, rig.main, &frame).0, 0);
        let mut records = rig.take(ADDR, 0);
        (depth, records.remove(0).1)
    };
    assert_eq!(sampled(0, 0, &[8, 9]), (127, vec![7, 4, USER, 7, 8, 9]));
    // No more than were asked for, whatever the runner says.
    assert_eq!(sampled(2, 0, &[8, 9]), (2, vec![7, 3, USER, 7, 8]));
    assert_eq!(sampled(1, 0, &[8]), (1, vec![7, 2, USER, 7]));
    assert_eq!(sampled(0, NOT_OF_THE_PROGRAM, &[8]), (0, vec![7, 0]));
}

#[test]
fn an_event_ends_after_the_samples_it_was_given() {
    let mut rig = Rig::new();
    let counted = sampling(HARDWARE, INSTRUCTIONS, DISABLED, 50_000, 1);
    let fd = rig.event(&counted, 0, -1, -1, 0);
    assert_eq!(rig.work(rig.main)[1], 0);
    assert_eq!(rig.ret(rig.main, nr::IOCTL, &[fd, REFRESH, 2]), 0);
    assert_eq!(rig.work(rig.main)[1], 50_000);
    for count in [50_000, 100_000] {
        rig.runners.ran(rig.main, count);
        rig.ret(rig.main, nr::NURITEO_PERF_SAMPLE, &[0]);
    }
    assert_eq!(rig.work(rig.main)[1], 0);
    rig.runners.ran(rig.main, 150_000);
    assert_eq!(rig.words(fd), [100_000]);
    // One that never samples takes none.
    let dummy = rig.event(&sampling(SOFTWARE, DUMMY, 0, 1, 1), 0, -1, -1, 0);
    assert!(dummy >= 0);
    assert_eq!(rig.work(rig.main)[..2], [0, 0]);
}

#[test]
fn an_event_may_begin_with_the_program_a_thread_becomes() {
    let mut rig = Rig::new();
    let create = flags::O_CREAT | flags::O_WRONLY;
    let program = common::openat("/tmp/program", create, 0o755);
    let fd = call(&mut rig.kernel, rig.main, &program).0;
    let mut write = FrameBuilder::new(nr::WRITE, 1);
    write.arg(0, fd).input(1, b"\x7fELF").arg(2, 4);
    assert_eq!(call(&mut rig.kernel, rig.main, &write).0, 4);
    assert_eq!(rig.ret(rig.main, nr::CLOSE, &[fd]), 0);

    let bits = DISABLED | ENABLE_ON_EXEC;
    let later = rig.event(&attr(HARDWARE, INSTRUCTIONS, 0, bits), 0, -1, -1, 0);
    let before = rig.event(&attr(HARDWARE, INSTRUCTIONS, 0, 0), 0, -1, -1, 0);
    rig.runners.ran(rig.main, 700);
    let block = SpawnBlock::new(&[b"program"]).encode();
    let mut exec = FrameBuilder::new(nr::NURITEO_EXEC, 1);
    exec.arg(0, i64::from(at::AT_FDCWD))
        .input(1, &cstr("/tmp/program"))
        .input(2, &block)
        .arg(3, len(block.len()));
    rig.kernel.submit(rig.main, Slot::Sync, exec.build());
    rig.runners.ran(rig.main, 20);
    assert_eq!((rig.words(later), rig.words(before)), (vec![20], vec![720]));
}

/// Who may not look into a process may not count it either, though it is of the same user.
#[test]
fn a_process_that_is_not_to_be_dumped_is_not_counted() {
    const PR_SET_DUMPABLE: i64 = 4;
    let mut session = Session::new();
    let other = session
        .kernel
        .create_process(Pid::INIT, ProcessImage::default())
        .expect("init exists");
    let mut pid = FrameBuilder::new(nr::GETPID, 1);
    pid.arg(0, 0);
    let pid = call(&mut session.kernel, other, &pid).0;
    let clock = attr(SOFTWARE, TASK_CLOCK, 0, EXCLUDE_KERNEL);
    assert!(open(&mut session, &clock, pid, -1, -1, 0) >= 0);
    let mut hide = FrameBuilder::new(nr::PRCTL, 1);
    hide.arg(0, PR_SET_DUMPABLE).arg(1, 0);
    assert_eq!(call(&mut session.kernel, other, &hide).0, 0);
    let refused = open(&mut session, &clock, pid, -1, -1, 0);
    assert_eq!(refused, errno(Errno::EACCES));
}
