//! Control groups: who may change them, which controllers a group has, and what becomes of
//! the processes of one that is over its limits. The answers to what is written to a file are
//! those Linux 7.2 gave to the same.

#![cfg(feature = "kernel")]

mod common;

use common::{call, cstr, errno, openat};
use system_core::abi::{Errno, FrameBuilder, NuriteoSignal, nr, open};
use system_core::host::{TestClock, TestHost, TestRunners};
use system_core::wait::{Slot, SysOutcome};
use system_core::{ImageKind, Kernel, Pid, ProcessImage, TaskId};

const CWD: i64 = -100;
const KEEP: i64 = -1;
const AT_REMOVEDIR: i64 = 0x200;
const CLONE_NEWCGROUP: i64 = 0x0200_0000;
const IN_MODIFY: i64 = 2;
const MS: i64 = 1_000_000;
const MIB: i64 = 1024 * 1024;

const POLLIN: i16 = 1;
const POLLPRI: i16 = 2;
const POLLERR: i16 = 8;

/// What `poll` says of `fd` at once, asked for `POLLIN` and `POLLPRI`.
fn poll(kernel: &mut Kernel, task: TaskId, fd: i64) -> i16 {
    let mut slot = [0; 8];
    slot[..4].copy_from_slice(&i32::try_from(fd).expect("a descriptor").to_le_bytes());
    slot[4..6].copy_from_slice(&(POLLIN | POLLPRI).to_le_bytes());
    let mut frame = FrameBuilder::new(nr::PPOLL, 1);
    frame.inout(0, &slot).arg(1, 1).input(2, &[0; 16]);
    let (_, out) = call(kernel, task, &frame);
    i16::from_le_bytes([out[6], out[7]])
}

struct Machine {
    kernel: Kernel,
    clock: TestClock,
    runners: TestRunners,
    root: TaskId,
    user: TaskId,
}

/// The path of a file of the groups.
fn at(path: &str) -> String {
    format!("/sys/fs/cgroup/{path}")
}

impl Machine {
    /// A machine whose groups have every controller to give on.
    fn new() -> Self {
        let host = TestHost::default();
        let (clock, runners) = (host.clock(), host.runners());
        let mut kernel = Kernel::new(host);
        let _ = common::first(&mut kernel);
        let root = process(&mut kernel, ProcessImage::default(), true);
        let user = process(&mut kernel, ProcessImage::default(), false);
        let mut m = Self {
            kernel,
            clock,
            runners,
            root,
            user,
        };
        m.set("cgroup.subtree_control", "+cpu +memory +pids");
        m
    }

    fn raw(&mut self, task: TaskId, number: u32, args: &[i64]) -> i64 {
        let mut frame = FrameBuilder::new(number, 1);
        for (index, arg) in args.iter().enumerate() {
            frame.arg(index, *arg);
        }
        call(&mut self.kernel, task, &frame).0
    }

    /// A call about a path of the groups, with what comes after it.
    fn named(&mut self, task: TaskId, number: u32, path: &str, rest: &[i64]) -> i64 {
        let mut frame = FrameBuilder::new(number, 1);
        frame.arg(0, CWD).input(1, &cstr(&at(path)));
        for (index, arg) in rest.iter().enumerate() {
            frame.arg(index + 2, *arg);
        }
        call(&mut self.kernel, task, &frame).0
    }

    fn mkdir_as(&mut self, task: TaskId, path: &str) -> i64 {
        self.named(task, nr::MKDIRAT, path, &[0o755])
    }

    fn mkdir(&mut self, path: &str) {
        let root = self.root;
        assert_eq!(self.mkdir_as(root, path), 0, "mkdir {path}");
    }

    fn rmdir(&mut self, path: &str) -> i64 {
        let root = self.root;
        self.named(root, nr::UNLINKAT, path, &[AT_REMOVEDIR])
    }

    /// Writes `text` as `task`: 0, or the error of the `open` or the `write`.
    fn write(&mut self, task: TaskId, path: &str, text: &str) -> i64 {
        let fd = call(
            &mut self.kernel,
            task,
            &openat(&at(path), open::O_WRONLY, 0),
        )
        .0;
        if fd < 0 {
            return fd;
        }
        let mut frame = FrameBuilder::new(nr::WRITE, 1);
        frame
            .arg(0, fd)
            .input(1, text.as_bytes())
            .arg(2, common::len(text.len()));
        let ret = call(&mut self.kernel, task, &frame).0;
        self.raw(task, nr::CLOSE, &[fd]);
        ret.min(0)
    }

    fn try_set(&mut self, path: &str, text: &str) -> i64 {
        let root = self.root;
        self.write(root, path, text)
    }

    fn set(&mut self, path: &str, text: &str) {
        assert_eq!(self.try_set(path, text), 0, "{text} > {path}");
    }

    fn refused(&mut self, path: &str, text: &str, why: Errno) {
        assert_eq!(self.try_set(path, text), errno(why), "{text} > {path}");
    }

    fn read_as(&mut self, task: TaskId, path: &str) -> Result<String, i64> {
        let fd = call(&mut self.kernel, task, &openat(path, open::O_RDONLY, 0)).0;
        if fd < 0 {
            return Err(fd);
        }
        let mut frame = FrameBuilder::new(nr::READ, 1);
        frame.arg(0, fd).output(1, 4096).arg(2, 4096);
        let (ret, out) = call(&mut self.kernel, task, &frame);
        self.raw(task, nr::CLOSE, &[fd]);
        let read = usize::try_from(ret).map_err(|_| ret)?;
        Ok(String::from_utf8(out[..read].to_vec()).expect("text"))
    }

    fn get(&mut self, path: &str) -> String {
        let root = self.root;
        let text = self.read_as(root, &at(path));
        text.unwrap_or_else(|ret| panic!("read {path}: {ret}"))
            .trim_end()
            .to_string()
    }

    /// The number after `key` in a file of such lines.
    fn field(&mut self, path: &str, key: &str) -> i64 {
        let text = self.get(path);
        let line = text.lines().find_map(|line| line.strip_prefix(key));
        line.and_then(|rest| rest.trim().parse().ok())
            .unwrap_or_else(|| panic!("no {key} in {text}"))
    }

    fn has(&mut self, path: &str) -> bool {
        let root = self.root;
        self.read_as(root, &at(path)).is_ok()
    }

    fn pid(&mut self, task: TaskId) -> i64 {
        self.raw(task, nr::GETPID, &[])
    }

    /// A process that runs a program, in `group`.
    fn program(&mut self, group: &str) -> TaskId {
        let image = ProcessImage {
            path: b"/bin/job".to_vec(),
            argv: vec![b"job".to_vec()],
            kind: ImageKind::Elf,
            ..ProcessImage::default()
        };
        let task = process(&mut self.kernel, image, false);
        let pid = self.pid(task).to_string();
        self.set(&format!("{group}/cgroup.procs"), &pid);
        task
    }

    fn fork(&mut self, task: TaskId) -> i64 {
        self.raw(task, nr::NURITEO_FORK, &[0, 0, 17])
    }

    /// Lets `nanos` go by and wakes the kernel whenever it asked to be.
    fn pass(&mut self, nanos: i64) {
        for _ in 0..nanos / MS {
            self.clock.advance(MS);
            self.kernel.tick();
        }
    }

    /// Whether a call of `task` is answered: one that is held gets no answer.
    fn answers(&mut self, task: TaskId) -> bool {
        let frame = FrameBuilder::new(nr::GETPPID, 1);
        matches!(
            self.kernel.submit(task, Slot::Sync, frame.build()),
            SysOutcome::Done(_)
        )
    }

    /// The runner of `task` tells what it has; that may be the end of it.
    fn memory(&mut self, task: TaskId, mapped: i64, touched: i64) {
        let mut frame = FrameBuilder::new(nr::NURITEO_MEMORY, 1);
        frame.arg(0, mapped).arg(1, mapped).arg(2, touched);
        let outcome = self.kernel.submit(task, Slot::Sync, frame.build());
        assert!(!matches!(outcome, SysOutcome::Blocked));
    }

    /// Whether the runner of `task` is asked to count what its program uses.
    fn is_to_count(&mut self, task: TaskId) -> bool {
        let mut frame = FrameBuilder::new(nr::NURITEO_SIGTAKE, 1);
        frame.output(0, 256);
        let (ret, out) = call(&mut self.kernel, task, &frame);
        assert!(NuriteoSignal::SIZE <= out.len());
        ret == 0 && out[..8] == 4_u64.to_le_bytes()
    }

    fn runs(&mut self, task: TaskId) -> bool {
        let root = self.root;
        let path = format!("/proc/{}/stat", task.as_u32());
        let stat = self.read_as(root, &path);
        stat.is_ok_and(|stat| !stat.contains(") Z "))
    }
}

fn process(kernel: &mut Kernel, image: ProcessImage, root: bool) -> TaskId {
    kernel
        .create_process_as(Pid::INIT, image, root)
        .expect("init exists")
}

#[test]
fn a_group_has_the_files_of_the_controllers_it_was_given() {
    let mut m = Machine::new();
    m.mkdir("a");
    m.mkdir("a/b");
    for (file, text) in [
        ("cpu.max", "max 100000"),
        ("cpu.weight", "100"),
        ("cpu.weight.nice", "0"),
        ("memory.max", "max"),
        ("memory.high", "max"),
        ("memory.low", "0"),
        ("memory.min", "0"),
        ("memory.oom.group", "0"),
        ("memory.swap.max", "max"),
        ("pids.max", "max"),
        ("pids.events", "max 0"),
        ("cgroup.max.depth", "max"),
        ("cgroup.max.descendants", "max"),
        ("cgroup.type", "domain"),
        ("cgroup.stat", "nr_descendants 1\nnr_dying_descendants 0"),
        (
            "memory.events",
            "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0",
        ),
    ] {
        assert_eq!(m.get(&format!("a/{file}")), text, "{file}");
    }
    assert!(!m.has("a/b/pids.max") && !m.has("a/b/memory.current") && !m.has("a/b/cpu.max"));
    assert_eq!(m.get("a/b/cpu.stat").lines().count(), 3, "time is counted");

    let control = "a/cgroup.subtree_control";
    let below = "a/b/cgroup.subtree_control";
    m.refused(control, "+foo", Errno::EINVAL);
    m.refused(below, "+cpu", Errno::ENOENT);
    m.set(control, "+cpu +memory");
    assert!(m.has("a/b/cpu.max") && !m.has("a/b/pids.max"));
    m.set("a/b/cpu.max", "5000 50000");
    m.set(below, "+cpu");
    m.refused(control, "-cpu", Errno::EBUSY);
    m.set(below, "-cpu");
    m.set(control, "-cpu");
    assert!(!m.has("a/b/cpu.max"));
    m.set(control, "+cpu");
    assert_eq!(m.get("a/b/cpu.max"), "max 100000", "it was forgotten");
}

#[test]
fn a_group_that_shares_out_has_no_processes_of_its_own() {
    let mut m = Machine::new();
    m.mkdir("a");
    m.mkdir("a/b");
    let pid = m.pid(m.user).to_string();
    let control = "a/cgroup.subtree_control";
    m.set(control, "+cpu +memory");
    m.refused("a/cgroup.procs", &pid, Errno::EBUSY);

    // Time and tasks can be shared with processes: then the groups below take none.
    m.set(control, "-memory");
    m.set("a/cgroup.procs", &pid);
    m.refused(control, "+memory", Errno::EOPNOTSUPP);
    assert_eq!(m.get("a/cgroup.type"), "domain threaded");
    assert_eq!(m.get("a/b/cgroup.type"), "domain invalid");
    m.refused("a/b/cgroup.procs", &pid, Errno::EOPNOTSUPP);
    m.set(control, "-cpu");
    m.refused(control, "+memory", Errno::EBUSY);

    m.set("a/b/cgroup.procs", &pid);
    m.set(control, "+cpu");
    m.refused("a/cgroup.procs", &pid, Errno::EBUSY);
}

#[test]
fn what_is_written_to_a_file_is_checked_as_linux_does() {
    let mut m = Machine::new();
    m.mkdir("a");
    let cases: &[(&str, &str, Result<&str, Errno>)] = &[
        ("cpu.max", "999", Err(Errno::EINVAL)),
        ("cpu.max", "1000", Ok("1000 100000")),
        ("cpu.max", "1000 999", Err(Errno::EINVAL)),
        ("cpu.max", "5000 1000000", Ok("5000 1000000")),
        ("cpu.max", "5000 1000001", Err(Errno::EINVAL)),
        ("cpu.max", "1 2 3", Err(Errno::EINVAL)),
        ("cpu.max", "max 20000", Ok("max 20000")),
        ("cpu.max", "max", Ok("max 20000")),
        ("cpu.weight", "0", Err(Errno::ERANGE)),
        ("cpu.weight", "10001", Err(Errno::ERANGE)),
        ("cpu.weight", "x", Err(Errno::EINVAL)),
        ("cpu.weight", "50", Ok("50")),
        ("cpu.weight.nice", "-21", Err(Errno::ERANGE)),
        ("cpu.weight.nice", "5", Ok("5")),
        ("memory.high", "5000", Ok("4096")),
        ("memory.high", "1m", Ok("1048576")),
        ("memory.high", "1K", Ok("0")),
        ("memory.high", "-1", Err(Errno::EINVAL)),
        ("memory.high", "0x1000", Ok("4096")),
        ("memory.high", "1T", Ok("1099511627776")),
        ("memory.low", "1", Ok("0")),
        ("memory.min", "max", Ok("max")),
        ("memory.oom.group", "2", Err(Errno::EINVAL)),
        ("cgroup.freeze", "2", Err(Errno::ERANGE)),
        ("cgroup.freeze", "x", Err(Errno::EINVAL)),
        ("pids.max", "-1", Err(Errno::EINVAL)),
        ("pids.max", "4194305", Err(Errno::EINVAL)),
        ("pids.max", "0", Ok("0")),
        ("pids.current", "1", Err(Errno::EINVAL)),
        ("cgroup.type", "threaded", Err(Errno::EOPNOTSUPP)),
        ("cgroup.type", "domain", Err(Errno::EINVAL)),
        ("cgroup.max.depth", "-1", Err(Errno::ERANGE)),
        ("cgroup.max.depth", "x", Err(Errno::EINVAL)),
        ("cgroup.kill", "2", Err(Errno::ERANGE)),
    ];
    for (file, text, want) in cases {
        let path = format!("a/{file}");
        match want {
            Ok(shown) => {
                m.set(&path, text);
                assert_eq!(m.get(&path), *shown, "{text} > {file}");
            }
            Err(why) => m.refused(&path, text, *why),
        }
    }
    for (nice, weight) in [(-20, 8668), (19, 1), (5, 33), (0, 100)] {
        m.set("a/cpu.weight.nice", &nice.to_string());
        assert_eq!(m.get("a/cpu.weight"), weight.to_string());
    }
    m.set("a/cpu.weight", "50");
    assert_eq!(m.get("a/cpu.weight.nice"), "3");

    let root = m.root;
    m.set("a/cgroup.max.depth", "0");
    assert_eq!(m.mkdir_as(root, "a/c"), errno(Errno::EAGAIN));
    m.set("a/cgroup.max.depth", "1");
    m.set("a/cgroup.max.descendants", "1");
    m.mkdir("a/c");
    assert_eq!(m.mkdir_as(root, "a/d"), errno(Errno::EAGAIN));
    m.set("a/cgroup.max.descendants", "max");
    assert_eq!(m.mkdir_as(root, "a/c/d"), errno(Errno::EAGAIN));
}

#[test]
fn a_part_of_the_tree_is_handed_to_a_user() {
    let mut m = Machine::new();
    let (root, user) = (m.root, m.user);
    let pid = m.pid(user).to_string();
    let uid = m.raw(user, nr::GETUID, &[]);
    assert_ne!(uid, 0);
    m.mkdir("d");
    m.mkdir("other");
    for file in ["d", "d/cgroup.procs", "d/cgroup.subtree_control"] {
        assert_eq!(m.named(root, nr::FCHOWNAT, file, &[uid, uid, 0]), 0);
    }
    assert_eq!(m.mkdir_as(user, "d/u"), 0);
    assert_eq!(m.mkdir_as(user, "d/v"), 0);
    assert_eq!(m.mkdir_as(user, "x"), errno(Errno::EACCES));
    assert_eq!(m.write(user, "d/cgroup.subtree_control", "+pids"), 0);
    assert_eq!(m.write(user, "d/u/pids.max", "5"), 0, "it made the group");
    assert_eq!(
        m.write(user, "d/pids.max", "5"),
        errno(Errno::EACCES),
        "what the part may use is not for its user to say"
    );

    // It brings nothing in from outside, and takes nothing out.
    assert_eq!(
        m.write(user, "d/u/cgroup.procs", &pid),
        errno(Errno::EACCES)
    );
    m.set("d/u/cgroup.procs", &pid);
    assert_eq!(m.write(user, "d/v/cgroup.procs", &pid), 0);
    assert_eq!(
        m.write(user, "other/cgroup.procs", &pid),
        errno(Errno::EACCES)
    );
    assert_eq!(m.write(user, "d/cgroup.procs", &pid), errno(Errno::EBUSY));

    // A descriptor the user opened does no more for root than it does for the user.
    let helper = process(&mut m.kernel, ProcessImage::default(), true);
    assert_eq!(m.raw(helper, nr::SETRESUID, &[KEEP, uid, KEEP]), 0);
    let list = openat(&at("d/u/cgroup.procs"), open::O_WRONLY, 0);
    let fd = call(&mut m.kernel, helper, &list).0;
    assert_eq!(m.raw(helper, nr::SETRESUID, &[KEEP, 0, KEEP]), 0);
    let mut frame = FrameBuilder::new(nr::WRITE, 1);
    frame.arg(0, fd).input(1, b"0").arg(2, 1);
    let lent = call(&mut m.kernel, helper, &frame).0;
    assert_eq!(lent, errno(Errno::EACCES));

    let perm = |m: &mut Machine, task, path: &str, mode| {
        let mut frame = FrameBuilder::new(nr::FCHMODAT, 1);
        frame.arg(0, CWD).input(1, &cstr(&at(path))).arg(2, mode);
        call(&mut m.kernel, task, &frame).0
    };
    assert_eq!(perm(&mut m, user, "d/pids.max", 0o666), errno(Errno::EPERM));
    assert_eq!(perm(&mut m, user, "d/u/pids.max", 0o400), 0);
    assert_eq!(
        m.write(user, "d/u/pids.max", "7"),
        errno(Errno::EACCES),
        "as the mode says"
    );
}

#[test]
fn a_cgroup_namespace_is_a_bound() {
    let mut m = Machine::new();
    for group in ["n", "n/in", "m"] {
        m.mkdir(group);
    }
    let inside = process(&mut m.kernel, ProcessImage::default(), true);
    let pid = m.pid(inside).to_string();
    m.set("n/cgroup.procs", &pid);
    assert_eq!(m.raw(inside, nr::UNSHARE, &[CLONE_NEWCGROUP]), 0);
    for (file, text, want) in [
        ("n/pids.max", "100", Err(Errno::EPERM)),
        ("n/in/cgroup.max.depth", "50", Ok(())),
        ("cgroup.procs", &*pid, Err(Errno::ENOENT)),
        ("m/cgroup.procs", &*pid, Err(Errno::ENOENT)),
        ("n/in/cgroup.procs", &*pid, Ok(())),
        ("n/cgroup.procs", &*pid, Ok(())),
        ("n/memory.oom.group", "1", Ok(())),
        ("n/cgroup.max.depth", "3", Err(Errno::EPERM)),
        ("n/cgroup.subtree_control", "+pids", Ok(())),
        ("n/in/cgroup.procs", &*pid, Err(Errno::EOPNOTSUPP)),
    ] {
        let want = want.map_or_else(errno, |()| 0);
        assert_eq!(m.write(inside, file, text), want, "{text} > {file}");
    }
}

#[test]
fn a_group_over_its_time_waits_for_the_next_period() {
    let mut m = Machine::new();
    m.mkdir("a");
    m.mkdir("a/b");
    let job = m.program("a/b");
    m.set("a/cpu.max", "20000 100000");
    m.pass(15 * MS);
    assert!(m.runners.flagged().is_empty());
    m.pass(10 * MS);
    assert_eq!(m.runners.flagged(), [job], "it stops where it is");
    assert!(!m.answers(job), "and in its next call");
    assert_eq!(m.field("a/cpu.stat", "nr_throttled"), 1);
    assert_eq!(
        m.get("a/b/cgroup.events"),
        "populated 1\nfrozen 0",
        "that is not frozen"
    );
    m.pass(50 * MS);
    assert_eq!(m.kernel.completions().count(), 0);
    m.pass(30 * MS);
    assert_eq!(m.kernel.completions().count(), 1, "the next period");

    // Over many periods it gets a fifth.
    let before = m.field("a/cpu.stat", "usage_usec");
    let mut held = false;
    for _ in 0..2000 {
        m.pass(MS);
        held &= m.kernel.completions().count() == 0;
        if !held && m.runners.flagged() == [job] {
            held = !m.answers(job);
        }
    }
    let used = m.field("a/cpu.stat", "usage_usec") - before;
    assert!((380_000..=420_000).contains(&used), "used {used}");
    assert!(m.field("a/cpu.stat", "throttled_usec") > 1_000_000);
    assert!(m.field("a/cpu.stat", "nr_periods") >= 20);

    // Without the limit it goes on at once.
    m.set("a/cpu.max", "max");
    if held {
        assert_eq!(m.kernel.completions().count(), 1);
    }
    assert!(m.answers(job));
}

#[test]
fn the_time_of_a_process_stays_with_the_group_it_was_used_in() {
    let mut m = Machine::new();
    m.mkdir("a");
    m.mkdir("a/b");
    m.mkdir("c");
    let job = m.program("a/b");
    m.pass(10 * MS);
    let pid = m.pid(job).to_string();
    m.set("c/cgroup.procs", &pid);
    m.pass(5 * MS);
    assert_eq!(m.field("a/b/cpu.stat", "usage_usec") / 1000, 10);
    assert_eq!(m.field("c/cpu.stat", "usage_usec") / 1000, 5);
    assert_eq!(m.rmdir("a/b"), 0);
    assert_eq!(m.field("a/cpu.stat", "usage_usec") / 1000, 10);
    m.set("c/cgroup.kill", "1");
    m.pass(5 * MS);
    assert_eq!(m.field("c/cpu.stat", "usage_usec") / 1000, 5);
}

#[test]
fn a_group_out_of_memory_loses_its_largest_process() {
    let mut m = Machine::new();
    m.mkdir("a");
    m.set("a/memory.max", "8M");
    let small = m.program("a");
    let large = m.program("a");
    m.memory(small, 2 * MIB, -1);
    m.memory(large, 4 * MIB, -1);
    assert_eq!(m.get("a/memory.current"), (6 * MIB).to_string());
    m.pass(300 * MS);
    assert!(!m.is_to_count(large), "there is no need");

    // Mapped is not used: only what was counted is held against the group.
    m.memory(large, 64 * MIB, -1);
    m.pass(300 * MS);
    assert!(m.runs(large));
    assert!(m.is_to_count(large));
    m.memory(large, 64 * MIB, 3 * MIB);
    assert_eq!(m.field("a/memory.events", "max"), 0);
    assert_eq!(m.get("a/memory.current"), (5 * MIB).to_string());
    m.pass(300 * MS);
    assert!(m.is_to_count(large), "as it may have touched more");
    m.memory(large, 64 * MIB, 20 * MIB);
    assert!(!m.runs(large) && m.runs(small));
    for (key, count) in [("max", 1), ("oom", 1), ("oom_kill", 1), ("high", 0)] {
        assert_eq!(m.field("a/memory.events", key), count, "{key}");
    }
    assert_eq!(m.get("a/memory.current"), (2 * MIB).to_string());
    assert!(m.field("a/memory.peak", "") >= 20 * MIB);

    // A limit below what is there already is kept too.
    m.set("a/memory.max", "1M");
    m.pass(MS);
    assert!(m.is_to_count(small));
    m.memory(small, 2 * MIB, 2 * MIB);
    assert!(!m.runs(small));
}

#[test]
fn what_a_process_says_of_itself_decides_who_ends_first() {
    let mut m = Machine::new();
    m.mkdir("a");
    m.set("a/memory.max", "8M");
    let (one, two) = (m.program("a"), m.program("a"));
    let adj = |task: TaskId| format!("../../../proc/{}/oom_score_adj", task.as_u32());
    assert_eq!(m.get(&adj(one)), "0");
    assert_eq!(m.write(one, &adj(one), "500"), 0);
    assert_eq!(m.write(one, &adj(one), "1001"), errno(Errno::EINVAL));
    assert_eq!(m.write(one, &adj(one), "0"), 0, "back to where it was");
    assert_eq!(m.write(one, &adj(one), "-1"), errno(Errno::EACCES));
    m.set(&adj(one), "-1000");
    m.memory(two, MIB, MIB);
    m.memory(one, 32 * MIB, 32 * MIB);
    assert!(m.runs(one) && !m.runs(two), "one is not to be ended");

    // All of a group ends where it is to end as one.
    m.mkdir("b");
    m.set("b/memory.max", "8M");
    m.set("b/memory.oom.group", "1");
    let (one, two) = (m.program("b"), m.program("b"));
    m.memory(two, 32 * MIB, 32 * MIB);
    assert!(!m.runs(one) && !m.runs(two));
    assert_eq!(m.field("b/memory.events", "oom_group_kill"), 1);
    assert_eq!(m.field("b/memory.events", "oom_kill"), 2);
}

#[test]
fn a_waiting_program_is_counted_and_goes_on_waiting() {
    let mut m = Machine::new();
    m.mkdir("a");
    m.set("a/memory.max", "8M");
    let job = m.program("a");
    m.memory(job, 32 * MIB, -1);
    assert!(m.is_to_count(job), "it may be over by now");
    assert!(m.runners.flagged().is_empty(), "it was told");
    m.memory(job, 32 * MIB, MIB);
    m.pass(10 * MS);
    let mut sleep = FrameBuilder::new(nr::CLOCK_NANOSLEEP, 1);
    sleep
        .arg(0, 1)
        .arg(1, 0)
        .input(2, &[3_i64.to_le_bytes(), 0_i64.to_le_bytes()].concat());
    sleep.output(3, 16);
    let outcome = m.kernel.submit(job, Slot::Sync, sleep.build());
    assert!(matches!(outcome, SysOutcome::Blocked));
    m.pass(300 * MS);
    let cut = m.kernel.completions().count();
    assert_eq!(cut, 1, "its call is cut short");
    assert!(m.is_to_count(job));
    m.memory(job, 32 * MIB, MIB);
    let outcome = m.kernel.submit(job, Slot::Sync, sleep.build());
    assert!(matches!(outcome, SysOutcome::Blocked));
    m.pass(2600 * MS);
    assert_eq!(m.kernel.completions().count(), 0, "it did not run since");
    m.pass(200 * MS);
    let ends: Vec<i64> = m.kernel.completions().map(|reply| reply.ret).collect();
    assert_eq!(ends, [0], "three seconds from when it began");
}

#[test]
fn refused_tasks_are_counted() {
    let mut m = Machine::new();
    m.mkdir("a");
    let job = m.program("a");
    m.set("a/pids.max", "2");
    assert!(m.fork(job) > 0);
    assert_eq!(m.fork(job), errno(Errno::EAGAIN));
    assert_eq!(m.get("a/pids.events"), "max 1");
    assert_eq!(m.kernel.create_thread(job), None, "a thread is one too");
    assert_eq!(m.get("a/pids.events"), "max 2");
    assert_eq!(m.get("a/pids.peak"), "2");
    // No limit keeps out what is moved in.
    let _ = m.program("a");
    assert_eq!(m.get("a/pids.current"), "3");
}

#[test]
fn who_watches_the_events_of_a_group_learns_of_them() {
    let mut m = Machine::new();
    m.mkdir("a");
    let root = m.root;
    let fd = m.raw(root, nr::INOTIFY_INIT1, &[i64::from(open::O_NONBLOCK)]);
    let mut frame = FrameBuilder::new(nr::INOTIFY_ADD_WATCH, 1);
    frame
        .arg(0, fd)
        .input(1, &cstr(&at("a/cgroup.events")))
        .arg(2, IN_MODIFY);
    assert_eq!(call(&mut m.kernel, root, &frame).0, 1);
    let news = |m: &mut Machine| {
        let mut frame = FrameBuilder::new(nr::READ, 1);
        frame.arg(0, fd).output(1, 256).arg(2, 256);
        call(&mut m.kernel, root, &frame).0 == 16
    };
    assert!(!news(&mut m));
    let job = m.program("a");
    assert!(news(&mut m), "it has a process");
    assert!(m.fork(job) > 0);
    assert!(!news(&mut m), "as before");
    m.set("a/cgroup.freeze", "1");
    assert!(news(&mut m));
    m.set("a/cgroup.kill", "1");
    assert!(news(&mut m), "nobody is left");
    assert_eq!(m.get("a/cgroup.events"), "populated 0\nfrozen 1");
}

#[test]
fn a_file_of_a_group_is_urgent_until_it_is_read_after_it_changed() {
    const NEWS: i16 = POLLIN | POLLPRI | POLLERR;
    let mut m = Machine::new();
    m.mkdir("a");
    let root = m.root;
    let open = |m: &mut Machine, path: &str| {
        let fd = call(&mut m.kernel, root, &openat(&at(path), open::O_RDONLY, 0)).0;
        assert!(fd >= 0, "{path}");
        fd
    };
    let read = |m: &mut Machine, fd: i64| {
        let mut frame = FrameBuilder::new(nr::PREAD64, 1);
        frame.arg(0, fd).output(1, 256).arg(2, 256).arg(3, 0);
        let (count, out) = call(&mut m.kernel, root, &frame);
        String::from_utf8(out[..usize::try_from(count).expect("read")].to_vec()).expect("text")
    };
    let events = open(&mut m, "a/cgroup.events");
    let pids = open(&mut m, "a/pids.events");
    assert_eq!(poll(&mut m.kernel, root, events), NEWS, "before it is read");
    assert_eq!(read(&mut m, events), "populated 0\nfrozen 0\n");
    assert_eq!(poll(&mut m.kernel, root, events), POLLIN);
    read(&mut m, pids);
    let job = m.program("a");
    for _ in 0..2 {
        assert_eq!(poll(&mut m.kernel, root, events), NEWS, "until it is read");
    }
    assert_eq!(read(&mut m, events), "populated 1\nfrozen 0\n");
    assert_eq!(poll(&mut m.kernel, root, events), POLLIN);
    assert_eq!(poll(&mut m.kernel, root, pids), POLLIN);
    m.set("a/pids.max", "1");
    assert_eq!(m.fork(job), errno(Errno::EAGAIN));
    assert_eq!(poll(&mut m.kernel, root, pids), NEWS);
    assert_eq!(read(&mut m, pids), "max 1\n");
}

#[test]
fn who_takes_more_over_memory_high_is_held_for_a_while() {
    let mut m = Machine::new();
    m.mkdir("a");
    m.set("a/memory.high", "8M");
    let (job, other) = (m.program("a"), m.program("a"));
    m.memory(job, 4 * MIB, 4 * MIB);
    assert!(m.answers(job));
    m.memory(job, 16 * MIB, 16 * MIB);
    assert_eq!(m.field("a/memory.events", "high"), 1);
    assert!(!m.answers(job), "it is held");
    assert!(m.answers(other), "the others are not");
    assert!(m.runs(job), "and nothing ends");
    assert_eq!(m.get("a/cgroup.events"), "populated 1\nfrozen 0");
    m.pass(1900 * MS);
    assert_eq!(m.kernel.completions().count(), 0);
    m.pass(200 * MS);
    assert_eq!(m.kernel.completions().count(), 1, "two seconds is the most");
    // One that takes no more is not held again.
    m.memory(job, 16 * MIB, 16 * MIB);
    assert_eq!(m.field("a/memory.events", "high"), 2);
    assert!(m.answers(job));
}

#[test]
fn who_watches_a_directory_of_groups_learns_of_what_is_made_and_removed() {
    let mut m = Machine::new();
    m.mkdir("a");
    let root = m.root;
    let fd = m.raw(root, nr::INOTIFY_INIT1, &[i64::from(open::O_NONBLOCK)]);
    for (path, wd) in [("a", 1), ("a/b/cgroup.events", 2)] {
        if wd == 2 {
            m.mkdir("a/b");
        }
        let mut frame = FrameBuilder::new(nr::INOTIFY_ADD_WATCH, 1);
        frame.arg(0, fd).input(1, &cstr(&at(path))).arg(2, 0xfff);
        assert_eq!(call(&mut m.kernel, root, &frame).0, wd);
    }
    assert_eq!(m.rmdir("a/b"), 0);
    let mut frame = FrameBuilder::new(nr::READ, 1);
    frame.arg(0, fd).output(1, 512).arg(2, 512);
    let (count, out) = call(&mut m.kernel, root, &frame);
    let mut told = Vec::new();
    let mut rest = &out[..usize::try_from(count).expect("events")];
    while !rest.is_empty() {
        let word = |from: usize| u32::from_le_bytes(rest[from..from + 4].try_into().expect("4"));
        told.push((word(0), word(4)));
        rest = &rest[16 + word(12) as usize..];
    }
    const ISDIR: u32 = 0x4000_0000;
    let (create, delete, delete_self, ignored) = (0x100, 0x200, 0x400, 0x8000);
    assert_eq!(
        told,
        [
            (1, create | ISDIR),
            (2, delete_self),
            (2, ignored),
            (1, delete | ISDIR)
        ]
    );
}

#[test]
fn a_group_keeps_attributes_and_has_a_handle() {
    let mut m = Machine::new();
    let (root, user) = (m.root, m.user);
    m.mkdir("g");
    let set = |m: &mut Machine, task, name: &str, size: usize| {
        let mut frame = FrameBuilder::new(nr::SETXATTR, 1);
        frame.input(0, &cstr(&at("g"))).input(1, &cstr(name));
        frame.input(2, &vec![b'1'; size]).arg(3, common::len(size));
        call(&mut m.kernel, task, &frame).0
    };
    assert_eq!(set(&mut m, root, "trusted.delegate", 1), 0);
    assert_eq!(set(&mut m, root, "user.delegate", 2), 0);
    assert_eq!(
        set(&mut m, user, "user.delegate", 1),
        errno(Errno::EACCES),
        "the group is root's"
    );
    for _ in 0..2 {
        assert_eq!(set(&mut m, root, "user.much", 50_000), 0);
    }
    assert_eq!(set(&mut m, root, "user.more", 65_536), 0);
    assert_eq!(
        set(&mut m, root, "user.most", 65_536),
        errno(Errno::ENOSPC),
        "a group keeps so much and no more"
    );
    let mut get = FrameBuilder::new(nr::GETXATTR, 1);
    get.input(0, &cstr(&at("g")))
        .input(1, &cstr("user.delegate"));
    get.output(2, 8).arg(3, 8);
    let (ret, value) = call(&mut m.kernel, root, &get);
    assert_eq!((ret, &value[..2]), (2, &b"11"[..]));

    let mut name = FrameBuilder::new(nr::NAME_TO_HANDLE_AT, 1);
    name.arg(0, CWD).input(1, &cstr(&at("g")));
    name.output(2, 20).arg(3, 20).arg(4, 0);
    let (ret, record) = call(&mut m.kernel, root, &name);
    assert_eq!(ret, 16, "the handle is the eight bytes of its id");
    let mount = openat("/sys/fs/cgroup", open::O_RDONLY, 0);
    let mount = call(&mut m.kernel, root, &mount).0;
    let mut by = FrameBuilder::new(nr::OPEN_BY_HANDLE_AT, 1);
    by.arg(0, mount).input(1, &record[4..16]).arg(2, 12);
    by.arg(3, i64::from(open::O_RDONLY));
    assert!(call(&mut m.kernel, root, &by).0 > mount);
    assert_eq!(call(&mut m.kernel, user, &by).0, errno(Errno::EPERM));
    assert_eq!(m.rmdir("g"), 0);
    assert_eq!(call(&mut m.kernel, root, &by).0, errno(Errno::ESTALE));
}

#[test]
fn a_frozen_program_ends_by_a_signal_and_a_new_one_gets_its_memory_first() {
    const CLONE_INTO_CGROUP: i64 = 0x2_0000_0000;
    let mut m = Machine::new();
    let root = m.root;
    m.mkdir("a");
    let job = m.program("a");
    m.set("a/cgroup.freeze", "1");
    assert!(!m.answers(job));
    let pid = i64::from(job.as_u32());
    // What leaves a core is put off until it goes on, and what ends it at once is not.
    assert_eq!(m.raw(root, nr::KILL, &[pid, 3]), 0);
    assert!(m.runs(job));
    assert_eq!(m.raw(root, nr::KILL, &[pid, 15]), 0);
    assert!(!m.runs(job), "SIGTERM ends it");

    // The runner of a child that is made in a frozen group reads what its parent sends it,
    // which ends with the mask of the thread, and is held then.
    let group = call(&mut m.kernel, root, &openat(&at("a"), open::O_RDONLY, 0)).0;
    let args = [0, CLONE_INTO_CGROUP, 17, group];
    let child = m.raw(root, nr::NURITEO_FORK, &args);
    assert!(child > 0, "{child}");
    let child = TaskId::main(Pid::from_raw(u32::try_from(child).expect("a pid")));
    assert!(m.answers(child), "its parent waits for it");
    let mut mask = FrameBuilder::new(nr::RT_SIGPROCMASK, 1);
    mask.arg(0, 2).input(1, &[0; 8]).arg(2, 0).arg(3, 8);
    assert_eq!(call(&mut m.kernel, child, &mask).0, 0);
    assert!(!m.answers(child), "it is frozen");
    m.set("a/cgroup.freeze", "0");
    assert!(m.answers(child));
}
