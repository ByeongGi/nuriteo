//! `perf_event_open`: the software counters of a thread.

#![cfg(feature = "kernel")]

mod common;

use common::{Session, errno, len};
use system_core::abi::{Errno, FrameBuilder, nr};

const SOFTWARE: u32 = 1;
const HARDWARE: u32 = 0;
const TASK_CLOCK: u64 = 1;
const CONTEXT_SWITCHES: u64 = 3;
const PAGE_FAULTS: u64 = 2;
const DISABLED: u64 = 1;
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

#[test]
fn what_is_not_counted_here_is_refused_as_linux_refuses_it() {
    let mut session = Session::new();
    let clock = attr(SOFTWARE, TASK_CLOCK, 0, 0);
    let refused = |session: &mut Session, attr: &[u8], pid, cpu, group, flags| {
        open(session, attr, pid, cpu, group, flags)
    };
    // A processor's own counters: there are none.
    let cycles = attr(HARDWARE, 0, 0, 0);
    assert_eq!(
        refused(&mut session, &cycles, 0, -1, -1, 0),
        errno(Errno::ENOENT)
    );
    let unknown = attr(SOFTWARE, 1000, 0, 0);
    assert_eq!(
        refused(&mut session, &unknown, 0, -1, -1, 0),
        errno(Errno::ENOENT)
    );
    assert_eq!(
        refused(&mut session, &clock, 0, -1, -1, 1 << 20),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        refused(&mut session, &clock[..32], 0, -1, -1, 0),
        errno(Errno::E2BIG)
    );
    assert_eq!(
        refused(&mut session, &clock, 9999, -1, -1, 0),
        errno(Errno::ESRCH)
    );
    assert_eq!(
        refused(&mut session, &clock, -1, -1, -1, 0),
        errno(Errno::EINVAL)
    );
    assert_eq!(
        refused(&mut session, &clock, -1, 0, -1, 0),
        errno(Errno::EACCES)
    );
    assert_eq!(
        refused(&mut session, &clock, 0, -1, 3, 0),
        errno(Errno::EINVAL)
    );
    let grouped = attr(SOFTWARE, TASK_CLOCK, 8, 0);
    assert_eq!(
        refused(&mut session, &grouped, 0, -1, -1, 0),
        errno(Errno::EINVAL)
    );
    let mut sampled = clock.clone();
    sampled[16..24].copy_from_slice(&1000u64.to_le_bytes());
    assert_eq!(
        refused(&mut session, &sampled, 0, -1, -1, 0),
        errno(Errno::EOPNOTSUPP)
    );
}
