//! `ptrace`: the stops of a traced thread, what its tracer sees and changes there, and what
//! becomes of both when one of them ends. The runner's side is played with `nuriteo_trace`.

#![cfg(feature = "kernel")]

mod common;

use common::{catch, cstr, errno, len};
use system_core::abi::{Errno, FrameBuilder, Siginfo, SpawnBlock, at, nr, open, signal};
use system_core::host::{TestClock, TestHost};
use system_core::wait::{Slot, SysOutcome};
use system_core::{ImageKind, Kernel, Pid, ProcessImage, TaskId};

const TRACEME: i64 = 0;
const PEEKDATA: i64 = 2;
const POKEDATA: i64 = 5;
const CONT: i64 = 7;
const KILL: i64 = 8;
const SINGLESTEP: i64 = 9;
const ATTACH: i64 = 16;
const DETACH: i64 = 17;
const SYSCALL: i64 = 24;
const SETOPTIONS: i64 = 0x4200;
const GETEVENTMSG: i64 = 0x4201;
const GETSIGINFO: i64 = 0x4202;
const GETREGSET: i64 = 0x4204;
const SETREGSET: i64 = 0x4205;
const SEIZE: i64 = 0x4206;
const INTERRUPT: i64 = 0x4207;
const LISTEN: i64 = 0x4208;
const GET_SYSCALL_INFO: i64 = 0x420e;

const SYSGOOD: u64 = 1;
const TRACEFORK: u64 = 2;
const TRACECLONE: u64 = 8;
const TRACEEXEC: u64 = 16;
const TRACEEXIT: u64 = 64;
const EXITKILL: u64 = 1 << 20;

const CHECK: i64 = 0;
const ENTRY: i64 = 1;
const EXIT: i64 = 2;
const EXITING: i64 = 3;
const CLONING: i64 = 4;
const SERVED: i64 = 5;

const GO: i64 = 0;
const READ: i64 = 1;
const WRITE: i64 = 2;
const MAPS: i64 = 3;
const NEW_REGS: i64 = 4;
const UNTRACED: i64 = 8;
const ALLOWED: i64 = 32;

const WNOHANG: i64 = 1;
const WUNTRACED: i64 = 2;
const WALL: i64 = 0x4000_0000;

const STOP: i32 = 19;
const TRAP: i32 = 5;
const USR1: i32 = 10;

fn stopped(code: i32) -> i32 {
    code << 8 | 0x7f
}

struct Rig {
    kernel: Kernel,
    clock: TestClock,
    first: TaskId,
}

impl Rig {
    fn new() -> Self {
        let host = TestHost::default();
        let clock = host.clock();
        let mut kernel = Kernel::new(host);
        let first = kernel
            .create_process(
                Pid::INIT,
                ProcessImage {
                    path: b"/bin/first".to_vec(),
                    kind: ImageKind::Elf,
                    ..ProcessImage::default()
                },
            )
            .expect("init exists");
        Self {
            kernel,
            clock,
            first,
        }
    }

    fn submit(&mut self, task: TaskId, frame: &FrameBuilder) -> Option<(i64, Vec<u8>)> {
        match self.kernel.submit(task, Slot::Sync, frame.build()) {
            SysOutcome::Done(reply) => Some((reply.ret, reply.output().to_vec())),
            SysOutcome::Blocked | SysOutcome::Exited => None,
        }
    }

    fn call(&mut self, task: TaskId, frame: &FrameBuilder) -> (i64, Vec<u8>) {
        self.submit(task, frame).expect("the call returns at once")
    }

    fn raw(&mut self, task: TaskId, number: u32, args: &[i64]) -> i64 {
        self.call(task, &plain(number, args)).0
    }

    /// The late reply of `task`.
    fn reply(&mut self, task: TaskId) -> Option<(i64, Vec<u8>)> {
        let replies: Vec<_> = self.kernel.completions().collect();
        let mine = replies.iter().find(|reply| reply.task == task)?;
        Some((mine.ret, mine.output().to_vec()))
    }

    fn fork(&mut self, parent: TaskId) -> TaskId {
        let pid = self.raw(parent, nr::NURITEO_FORK, &[0, 0, 17]);
        assert!(pid > 0, "fork: {pid}");
        // Its runner has the memory of the parent then.
        let mut mask = plain(nr::RT_SIGPROCMASK, &[2]);
        mask.input(1, &[0; 8]).arg(2, 0).arg(3, 8);
        assert_eq!(self.call(task(pid), &mask).0, 0);
        task(pid)
    }

    fn ptrace(&mut self, request: i64, target: TaskId, addr: i64, data: u64) -> i64 {
        let frame = ptrace(request, target, addr, &data.to_le_bytes());
        self.call(self.first, &frame).0
    }

    fn get(&mut self, request: i64, target: TaskId, addr: i64) -> Vec<u8> {
        let (ret, out) = self.call(self.first, &ptrace(request, target, addr, &[]));
        out[..usize::try_from(ret).expect("it is answered")].to_vec()
    }

    /// The runner of `task` is where the thread can stop. `None` when it stops there.
    fn arrive(&mut self, task: TaskId, op: i64, value: i64, regs: &[u8]) -> Option<i64> {
        self.submit(task, &trace(op, value, regs))
            .map(|(ret, _)| ret)
    }

    /// Status of the next change `wait4(pid)` has for the first process.
    fn wait(&mut self, pid: i64) -> Option<(TaskId, i32)> {
        let mut frame = plain(nr::WAIT4, &[pid]);
        frame.output(1, 4).arg(2, WNOHANG | WALL);
        let (ret, out) = self.call(self.first, &frame);
        assert!(ret >= 0, "wait4: {ret}");
        (ret > 0).then(|| (task(ret), i32::from_le_bytes(out.try_into().expect("four"))))
    }

    fn kill(&mut self, from: TaskId, to: TaskId, signal: i32) {
        let ret = self.raw(from, nr::KILL, &[number(to), i64::from(signal)]);
        assert_eq!(ret, 0, "kill {signal}");
    }

    /// `nuriteo_sigtake`: the signal, and what is given for its handler.
    fn take(&mut self, task: TaskId) -> (i64, u64) {
        let mut frame = plain(nr::NURITEO_SIGTAKE, &[]);
        frame.output(0, 160);
        let (ret, out) = self.call(task, &frame);
        (ret, u64::from_le_bytes(out[..8].try_into().expect("eight")))
    }

    /// A child that asked to be traced and is stopped by a `SIGSTOP` of its own.
    fn traced(&mut self, options: u64) -> TaskId {
        let child = self.fork(self.first);
        assert_eq!(self.call(child, &ptrace(TRACEME, child, 0, &[])).0, 0);
        self.kill(child, child, STOP);
        assert_eq!(self.take(child), (0, 1), "the runner is told to stop");
        assert_eq!(self.arrive(child, CHECK, 0, &regs(0)), None);
        assert_eq!(self.wait(number(child)), Some((child, stopped(STOP))));
        assert_eq!(self.ptrace(SETOPTIONS, child, 0, options), 0);
        child
    }

    fn let_go(&mut self, request: i64, target: TaskId, signal: i32) {
        let signal = u64::try_from(signal).expect("a signal");
        assert_eq!(self.ptrace(request, target, 0, signal), 0);
    }
}

fn task(pid: i64) -> TaskId {
    TaskId::from_raw(u32::try_from(pid).expect("a pid"))
}

fn number(task: TaskId) -> i64 {
    i64::from(task.as_u32())
}

fn plain(nr: u32, args: &[i64]) -> FrameBuilder {
    let mut frame = FrameBuilder::new(nr, 1);
    for (index, arg) in args.iter().enumerate() {
        frame.arg(index, *arg);
    }
    frame
}

fn ptrace(request: i64, target: TaskId, addr: i64, data: &[u8]) -> FrameBuilder {
    let mut frame = plain(nr::PTRACE, &[request, number(target), addr]);
    frame.input(3, data).arg(4, len(data.len())).output(5, 1024);
    frame
}

fn trace(op: i64, value: i64, state: &[u8]) -> FrameBuilder {
    let mut frame = plain(nr::NURITEO_TRACE, &[op, value]);
    frame
        .input(2, state)
        .arg(3, len(state.len()))
        .output(4, 4176);
    frame
}

/// The registers of a runner, with `a0` as given: `x<n>` is `n`, and the program counter 0x1000.
fn regs(a0: u64) -> Vec<u8> {
    let mut regs = vec![0; 1080];
    for index in 1..32u64 {
        put(&mut regs, usize::try_from(index).expect("small"), index);
    }
    put(&mut regs, 10, a0);
    put(&mut regs, 64, 0x1000);
    regs
}

fn put(regs: &mut [u8], index: usize, value: u64) {
    regs[index * 8..index * 8 + 8].copy_from_slice(&value.to_le_bytes());
}

fn word(bytes: &[u8], index: usize) -> u64 {
    u64::from_le_bytes(bytes[index * 8..index * 8 + 8].try_into().expect("eight"))
}

#[test]
fn a_traced_child_stops_at_its_exec() {
    let mut rig = Rig::new();
    let first = rig.first;
    let mut file = plain(nr::OPENAT, &[i64::from(at::AT_FDCWD)]);
    file.input(1, &cstr("/tmp/program"))
        .arg(2, i64::from(open::O_CREAT | open::O_WRONLY))
        .arg(3, 0o755);
    let fd = rig.call(first, &file).0;
    let mut write = plain(nr::WRITE, &[fd]);
    write.input(1, b"\x7fELF").arg(2, 4);
    assert_eq!(rig.call(first, &write).0, 4);
    assert_eq!(rig.call(first, &plain(nr::CLOSE, &[fd])).0, 0);

    for (options, status) in [(0, stopped(TRAP)), (TRACEEXEC, stopped(TRAP | 4 << 8))] {
        let child = rig.traced(options);
        rig.let_go(CONT, child, 0);
        assert_eq!(rig.reply(child).expect("it goes on").0, GO);

        let block = SpawnBlock::new(&[b"program"]).encode();
        let mut exec = plain(nr::NURITEO_EXEC, &[i64::from(at::AT_FDCWD)]);
        exec.input(1, &cstr("/tmp/program"))
            .input(2, &block)
            .arg(3, len(block.len()));
        assert!(rig.submit(child, &exec).is_none());
        assert_eq!(rig.take(child), (0, 1));
        assert_eq!(rig.arrive(child, CHECK, 0, &regs(0)), None);
        assert_eq!(rig.wait(-1), Some((child, status)));
        rig.let_go(CONT, child, 0);
        assert_eq!(rig.reply(child).expect("it goes on").0, GO);
        rig.kill(first, child, 9);
        assert_eq!(rig.wait(-1), Some((child, 9)));
    }
}

#[test]
fn a_thread_has_vector_registers_once_it_used_them() {
    const VECTOR: i64 = 0x901;
    let mut rig = Rig::new();
    let child = rig.traced(SYSGOOD);
    rig.let_go(SYSCALL, child, 0);
    assert_eq!(rig.reply(child).expect("it goes on").0, GO);
    assert_eq!(rig.arrive(child, ENTRY, 0, &regs(7)), None);
    assert_eq!(rig.wait(-1), Some((child, stopped(TRAP | 0x80))));
    let unused = ptrace(GETREGSET, child, VECTOR, &[]);
    assert_eq!(rig.call(rig.first, &unused).0, errno(Errno::EINVAL));
    rig.let_go(SYSCALL, child, 0);
    assert_eq!(rig.reply(child).expect("the call is made").0, GO);

    let mut used = regs(7);
    used[528] = 3;
    for index in 67..135u64 {
        put(&mut used, usize::try_from(index).expect("small"), index);
    }
    assert_eq!(rig.arrive(child, ENTRY, 0, &used), None);
    assert_eq!(rig.wait(-1), Some((child, stopped(TRAP | 0x80))));
    let set = rig.get(GETREGSET, child, VECTOR);
    assert_eq!(set.len(), 552);
    // `vstart`, `vl`, `vtype`, `vcsr`, how long a register is, and the registers.
    let words: Vec<u64> = (0..69).map(|index| word(&set, index)).collect();
    assert_eq!(words[..4], [67, 68, 69, 70]);
    assert_eq!(words[4], 16);
    assert_eq!(words[5..], (71..135).collect::<Vec<_>>());

    let mut changed = set.clone();
    put(&mut changed, 4, 32);
    let other = ptrace(SETREGSET, child, VECTOR, &changed);
    assert_eq!(rig.call(rig.first, &other).0, errno(Errno::EINVAL));
    put(&mut changed, 4, 16);
    put(&mut changed, 68, 1);
    let same = ptrace(SETREGSET, child, VECTOR, &changed);
    assert_eq!(rig.call(rig.first, &same).0, 552);
    rig.let_go(SYSCALL, child, 0);
    let (ret, out) = rig.reply(child).expect("the call is made");
    assert_eq!((ret, word(&out[16..], 134)), (NEW_REGS, 1));
    assert_eq!(word(&out[16..], 133), 133);
}

#[test]
fn system_calls_stop_as_they_begin_and_end() {
    let mut rig = Rig::new();
    let child = rig.traced(SYSGOOD);
    rig.let_go(SYSCALL, child, 0);
    assert_eq!(rig.reply(child).expect("it goes on").0, GO);

    assert_eq!(rig.arrive(child, ENTRY, 0, &regs(7)), None);
    assert_eq!(rig.wait(-1), Some((child, stopped(TRAP | 0x80))));
    let general = rig.get(GETREGSET, child, 1);
    assert_eq!(general.len(), 256);
    assert_eq!(
        [word(&general, 0), word(&general, 10), word(&general, 17)],
        [0x1000, 7, 17]
    );
    assert_eq!(rig.get(GETREGSET, child, 2).len(), 264);
    let info = rig.get(GET_SYSCALL_INFO, child, 88);
    assert_eq!(info.len(), 80);
    assert_eq!((info[0], word(&info, 1), word(&info, 2)), (1, 0x1000, 2));
    assert_eq!(
        [word(&info, 3), word(&info, 4), word(&info, 9)],
        [17, 7, 15]
    );
    assert_eq!(word(&rig.get(GETEVENTMSG, child, 0), 0), 1);
    let siginfo = Siginfo::decode(&rig.get(GETSIGINFO, child, 0));
    assert_eq!((siginfo.si_signo, siginfo.si_code), (TRAP, 0x85));

    // The tracer changes the second argument, and the runner is given the registers.
    let mut changed = general.clone();
    put(&mut changed, 11, 99);
    let set = ptrace(SETREGSET, child, 1, &changed);
    assert_eq!(rig.call(rig.first, &set).0, 256);
    rig.let_go(SYSCALL, child, 0);
    let (ret, out) = rig.reply(child).expect("the call is made");
    assert_eq!((ret, word(&out[16..], 11)), (NEW_REGS, 99));
    assert_eq!(word(&out[16..], 64), 0x1000);

    let failed = errno(Errno::ENOENT).cast_unsigned();
    assert_eq!(rig.arrive(child, EXIT, 0, &regs(failed)), None);
    assert_eq!(rig.wait(-1), Some((child, stopped(TRAP | 0x80))));
    let info = rig.get(GET_SYSCALL_INFO, child, 88);
    assert_eq!((info.len(), info[0], info[32]), (33, 2, 1));
    assert_eq!(word(&info, 3), failed);

    // With `CONT` the next call does not stop.
    rig.let_go(CONT, child, 0);
    assert_eq!(rig.reply(child).expect("it goes on").0, GO);
    assert_eq!(rig.arrive(child, ENTRY, 0, &regs(0)), Some(GO));
}

#[test]
fn the_tracer_decides_what_becomes_of_a_signal() {
    let mut rig = Rig::new();
    let (first, child) = (rig.first, rig.traced(0));
    catch(&mut rig.kernel, first, signal::SIGCHLD, 0);
    rig.let_go(CONT, child, 0);
    rig.reply(child);

    // Dropped: the default action would have ended the process.
    rig.kill(first, child, USR1);
    assert_eq!(rig.take(child), (0, 1));
    assert_eq!(rig.arrive(child, CHECK, 0, &regs(0)), None);
    // The tracer gets a `SIGCHLD` of the stop.
    assert_eq!(rig.take(first).0, i64::from(signal::SIGCHLD));
    assert_eq!(rig.wait(-1), Some((child, stopped(USR1))));
    let siginfo = Siginfo::decode(&rig.get(GETSIGINFO, child, 0));
    assert_eq!(
        (siginfo.si_signo, siginfo.si_code, i64::from(siginfo.si_pid)),
        (USR1, 0, number(first))
    );
    rig.let_go(CONT, child, 0);
    assert_eq!(rig.reply(child).expect("it lives").0, GO);
    assert_eq!(rig.take(child), (0, 0));

    // Changed into one it has a handler for.
    catch(&mut rig.kernel, child, 12, 0);
    rig.kill(first, child, USR1);
    assert_eq!(rig.arrive(child, CHECK, 0, &regs(0)), None);
    assert_eq!(rig.wait(-1), Some((child, stopped(USR1))));
    rig.let_go(CONT, child, 12);
    assert_eq!(rig.reply(child).expect("it lives").0, GO);
    assert_eq!(rig.take(child), (12, 0x1000));

    // One that is ignored is seen all the same, and one let through ends the process.
    rig.kill(first, child, 28);
    assert_eq!(rig.arrive(child, CHECK, 0, &regs(0)), None);
    assert_eq!(rig.wait(-1), Some((child, stopped(28))));
    rig.let_go(CONT, child, 15);
    assert_eq!(rig.wait(-1), Some((child, 15)));
}

#[test]
fn a_call_that_waits_goes_on_after_the_stop() {
    let mut rig = Rig::new();
    let (first, child) = (rig.first, rig.fork(rig.first));
    let mut sleep = FrameBuilder::new(nr::NANOSLEEP, 1);
    let mut time = vec![0; 16];
    time[0] = 10;
    sleep.input(0, &time);
    assert!(rig.submit(child, &sleep).is_none());
    assert_eq!(rig.ptrace(SEIZE, child, 0, SYSGOOD), 0);
    assert_eq!(rig.wait(-1), None, "seizing does not stop");
    assert_eq!(rig.ptrace(CONT, child, 0, 0), errno(Errno::ESRCH));
    let peek = ptrace(PEEKDATA, child, 0, &[]);
    assert_eq!(rig.call(first, &peek).0, errno(Errno::ESRCH));

    rig.clock.advance(6_000_000_000);
    assert_eq!(rig.ptrace(INTERRUPT, child, 0, 0), 0);
    assert_eq!(rig.reply(child).expect("it is cut short").0, -516);
    assert_eq!(rig.take(child), (0, 1));
    assert_eq!(rig.arrive(child, CHECK, 0, &regs(0)), None);
    assert_eq!(rig.wait(-1), Some((child, stopped(TRAP | 128 << 8))));
    rig.let_go(CONT, child, 0);
    assert_eq!(rig.reply(child).expect("it goes on").0, GO);
    assert_eq!(rig.take(child), (0, 0));

    // It sleeps the time it has left, not all of it again.
    assert!(rig.submit(child, &sleep).is_none());
    rig.clock.advance(5_000_000_000);
    rig.kernel.tick();
    assert_eq!(rig.reply(child).expect("it slept").0, 0);
}

#[test]
fn memory_is_read_and_written_by_the_runner() {
    let mut rig = Rig::new();
    let (first, child) = (rig.first, rig.traced(0));
    let peek = ptrace(PEEKDATA, child, 0x2000, &[]);
    assert!(rig.submit(first, &peek).is_none());
    let (ret, out) = rig.reply(child).expect("the runner is asked");
    assert_eq!((ret, word(&out, 0), word(&out, 1)), (READ, 0x2000, 8));
    assert_eq!(rig.arrive(child, SERVED, 8, b"contents"), None);
    let (ret, out) = rig.reply(first).expect("the tracer is answered");
    assert_eq!((ret, &out[..8]), (8, &b"contents"[..]));

    let poke = ptrace(POKEDATA, child, 0x2000, b"new word");
    assert!(rig.submit(first, &poke).is_none());
    let (ret, out) = rig.reply(child).expect("the runner is asked");
    assert_eq!(
        (ret, word(&out, 0), &out[16..24]),
        (WRITE, 0x2000, &b"new word"[..])
    );
    // Nothing is mapped there.
    assert_eq!(rig.arrive(child, SERVED, 0, &[]), None);
    assert_eq!(rig.reply(first).expect("answered").0, errno(Errno::EIO));

    // Of a process nobody traces, which waits in a call.
    let (other, killer) = (rig.fork(first), rig.fork(first));
    let pause = plain(nr::PPOLL, &[0, 0, 0, 0, 8]);
    assert!(rig.submit(other, &pause).is_none());
    let mut read = plain(nr::PROCESS_VM_READV, &[number(other), 0x3000]);
    read.output(2, 100).arg(3, 100);
    assert!(rig.submit(first, &read).is_none());
    assert_eq!(rig.reply(other).expect("cut short").0, -514);
    assert_eq!(rig.take(other), (0, 1));
    // Only a tracer reaches what the process itself may not use.
    assert_eq!(rig.arrive(other, CHECK, 0, &regs(0)), Some(READ | ALLOWED));
    assert_eq!(rig.arrive(other, SERVED, 3, b"abc"), Some(UNTRACED));
    let (ret, out) = rig.reply(first).expect("answered");
    assert_eq!((ret, &out[..3]), (3, &b"abc"[..]));

    // One that ends does not leave who asks waiting.
    assert!(rig.submit(first, &read).is_none());
    rig.kill(killer, other, 9);
    assert_eq!(rig.reply(first).expect("answered").0, errno(Errno::ESRCH));
}

#[test]
fn children_and_threads_are_attached_to() {
    let mut rig = Rig::new();
    let child = rig.traced(SYSGOOD | TRACEFORK | TRACECLONE);
    rig.let_go(CONT, child, 0);
    rig.reply(child);

    assert_eq!(rig.arrive(child, CLONING, 17, &regs(0)), Some(GO));
    let made = rig.fork(child);
    assert_eq!(rig.arrive(child, EXIT, 0, &regs(0)), None);
    assert_eq!(
        rig.wait(number(child)),
        Some((child, stopped(TRAP | 1 << 8)))
    );
    assert_eq!(
        word(&rig.get(GETEVENTMSG, child, 0), 0),
        u64::from(made.as_u32())
    );
    assert_eq!(rig.take(made), (0, 1));
    assert_eq!(rig.arrive(made, CHECK, 0, &regs(0)), None);
    // It is no child of the tracer, which waits for it.
    assert_eq!(rig.wait(-1), Some((made, stopped(STOP))));
    rig.let_go(CONT, made, 0);
    rig.let_go(CONT, child, 0);

    // A thread: it is a tracee of its own, and its tracer waits for its end.
    assert_eq!(rig.arrive(child, CLONING, 0x0011_0f00, &regs(0)), Some(GO));
    let thread = rig.kernel.create_thread(child).expect("the process lives");
    assert_eq!(rig.arrive(child, EXIT, 0, &regs(0)), None);
    assert_eq!(
        rig.wait(number(child)),
        Some((child, stopped(TRAP | 3 << 8)))
    );
    assert_eq!(rig.arrive(thread, CHECK, 0, &regs(0)), None);
    assert_eq!(rig.wait(number(thread)), Some((thread, stopped(STOP))));
    rig.let_go(CONT, thread, 0);
    assert!(rig.submit(thread, &plain(nr::EXIT, &[3])).is_none());
    assert_eq!(rig.wait(-1), Some((thread, 3 << 8)));
}

#[test]
fn the_tracer_learns_of_an_end_before_the_parent() {
    let mut rig = Rig::new();
    let (first, parent) = (rig.first, rig.fork(rig.first));
    let child = rig.fork(parent);
    assert_eq!(rig.ptrace(SEIZE, child, 0, TRACEEXIT), 0);
    let none = rig.raw(parent, nr::WAIT4, &[-1, 0, WNOHANG]);
    assert_eq!(none, 0);
    assert_eq!(rig.arrive(child, EXITING, 5 << 8, &regs(0)), None);
    assert_eq!(rig.wait(-1), Some((child, stopped(TRAP | 6 << 8))));
    assert_eq!(word(&rig.get(GETEVENTMSG, child, 0), 0), 5 << 8);
    rig.let_go(CONT, child, 0);
    rig.reply(child);
    assert!(rig.submit(child, &plain(nr::EXIT_GROUP, &[5])).is_none());
    assert_eq!(rig.raw(parent, nr::WAIT4, &[-1, 0, WNOHANG]), 0);
    assert_eq!(rig.wait(number(child)), Some((child, 5 << 8)));
    assert_eq!(rig.raw(parent, nr::WAIT4, &[-1, 0, WNOHANG]), number(child));
    assert_eq!(rig.wait(number(parent)), None);
    rig.kill(first, parent, 9);
}

#[test]
fn a_detached_thread_goes_on_with_the_signal_it_is_given() {
    let mut rig = Rig::new();
    let (first, child) = (rig.first, rig.fork(rig.first));
    assert_eq!(rig.ptrace(ATTACH, child, 0, 0), 0);
    assert_eq!(rig.ptrace(ATTACH, child, 0, 0), errno(Errno::EPERM));
    assert_eq!(rig.ptrace(ATTACH, first, 0, 0), errno(Errno::EPERM));
    assert_eq!(rig.ptrace(ATTACH, task(999), 0, 0), errno(Errno::ESRCH));
    assert_eq!(rig.arrive(child, CHECK, 0, &regs(0)), None);
    assert_eq!(rig.wait(-1), Some((child, stopped(STOP))));
    assert_eq!(rig.ptrace(SINGLESTEP, child, 0, 0), errno(Errno::EIO));
    assert_eq!(rig.ptrace(CONT, child, 0, 65), errno(Errno::EIO));
    assert_eq!(rig.ptrace(SETOPTIONS, child, 0, 0x80), errno(Errno::EINVAL));
    rig.let_go(DETACH, child, 0);
    assert_eq!(rig.reply(child).expect("it goes on").0, UNTRACED);
    assert_eq!(rig.ptrace(CONT, child, 0, 0), errno(Errno::ESRCH));
    assert_eq!(rig.take(child), (0, 0));

    assert_eq!(rig.ptrace(ATTACH, child, 0, 0), 0);
    assert_eq!(rig.arrive(child, CHECK, 0, &regs(0)), None);
    rig.let_go(DETACH, child, 15);
    assert_eq!(rig.wait(-1), Some((child, 15)));
}

#[test]
fn what_a_tracer_traced_outlives_it_or_does_not() {
    for (options, lives) in [(0, true), (EXITKILL, false)] {
        let mut rig = Rig::new();
        let first = rig.first;
        let (tracer, target) = (rig.fork(first), rig.fork(first));
        let seize = ptrace(SEIZE, target, 0, &u64::to_le_bytes(options));
        assert_eq!(rig.call(tracer, &seize).0, 0);
        let interrupt = ptrace(INTERRUPT, target, 0, &[]);
        assert_eq!(rig.call(tracer, &interrupt).0, 0);
        assert_eq!(rig.arrive(target, CHECK, 0, &regs(0)), None);
        rig.kill(first, tracer, 9);
        let end = rig.wait(number(target));
        if lives {
            assert_eq!(rig.reply(target).expect("it goes on").0, UNTRACED);
            assert_eq!(end, None);
        } else {
            assert_eq!(end, Some((target, 9)));
        }
    }
}

#[test]
fn a_seized_thread_shows_the_stop_of_its_process() {
    let mut rig = Rig::new();
    let (first, child) = (rig.first, rig.fork(rig.first));
    assert_eq!(rig.ptrace(SEIZE, child, 0, 0), 0);
    rig.kill(first, child, 20);
    assert_eq!(rig.arrive(child, CHECK, 0, &regs(0)), None);
    assert_eq!(rig.wait(-1), Some((child, stopped(20))));
    // The stop of an orphaned group is dropped, so this one is of a signal that is not.
    rig.let_go(CONT, child, STOP);
    assert_eq!(rig.wait(-1), Some((child, stopped(STOP | 128 << 8))));
    assert_eq!(rig.ptrace(LISTEN, child, 0, 0), 0);
    assert_eq!(rig.ptrace(CONT, child, 0, 0), errno(Errno::ESRCH));
    assert_eq!(rig.wait(-1), None);
    rig.kill(first, child, 18);
    assert_eq!(rig.wait(-1), Some((child, stopped(TRAP | 128 << 8))));
    rig.let_go(CONT, child, 0);
    assert_eq!(rig.wait(-1), Some((child, stopped(18))));
    rig.let_go(CONT, child, 18);
    assert_eq!(rig.reply(child).expect("it goes on").0, GO);

    // `SIGKILL` ends a stopped thread.
    assert_eq!(rig.ptrace(INTERRUPT, child, 0, 0), 0);
    assert_eq!(rig.arrive(child, CHECK, 0, &regs(0)), None);
    rig.kill(first, child, 9);
    assert_eq!(rig.wait(-1), Some((child, 9)));
    let other = rig.traced(0);
    assert_eq!(rig.ptrace(KILL, other, 0, 0), 0);
    assert_eq!(rig.wait(-1), Some((other, 9)));
}

/// How strace starts a program: the child stops itself, and is seized and let go on in one go.
#[test]
fn what_happens_before_a_tracer_listens_is_not_lost() {
    let mut rig = Rig::new();
    let (first, child) = (rig.first, rig.fork(rig.first));
    rig.kill(child, child, STOP);
    // The runner looks for signals at once and waits there, not in the call it makes next.
    let mut take = plain(nr::NURITEO_SIGTAKE, &[]);
    take.output(0, 160);
    assert!(rig.submit(child, &take).is_none());
    let wait = plain(nr::WAIT4, &[number(child), 0, WUNTRACED]);
    assert_eq!(rig.call(first, &wait).0, number(child));
    assert_eq!(rig.ptrace(SEIZE, child, 0, 0), 0);
    let (ret, out) = rig.reply(child).expect("it is told to stop");
    assert_eq!((ret, word(&out, 0)), (0, 1));
    assert_eq!(rig.arrive(child, CHECK, 0, &regs(0)), None);
    assert_eq!(rig.wait(-1), Some((child, stopped(STOP | 128 << 8))));
    rig.kill(first, child, 18);
    assert_eq!(rig.wait(-1), None);
    assert_eq!(rig.ptrace(LISTEN, child, 0, 0), 0);
    assert_eq!(rig.wait(-1), Some((child, stopped(TRAP | 128 << 8))));
    rig.let_go(CONT, child, 0);
    assert_eq!(rig.wait(-1), Some((child, stopped(18))));
}

#[test]
fn another_users_process_is_not_traced() {
    let mut rig = Rig::new();
    let mut image = ProcessImage {
        path: b"/bin/rooted".to_vec(),
        ..ProcessImage::default()
    };
    image.kind = ImageKind::Elf;
    let root = rig
        .kernel
        .create_process_as(Pid::INIT, image, true)
        .expect("init exists");
    assert_eq!(rig.ptrace(ATTACH, root, 0, 0), errno(Errno::EPERM));
    let mut read = plain(nr::PROCESS_VM_READV, &[number(root), 0x3000]);
    read.output(2, 8).arg(3, 8);
    assert_eq!(rig.call(rig.first, &read).0, errno(Errno::EPERM));
    // Root traces anyone, and `/proc` says by whom.
    let first = rig.first;
    let seize = ptrace(SEIZE, first, 0, &[0; 8]);
    assert_eq!(rig.call(root, &seize).0, 0);
    let mut file = plain(nr::OPENAT, &[i64::from(at::AT_FDCWD)]);
    file.input(1, &cstr(&format!("/proc/{}/status", first.as_u32())));
    let fd = rig.call(root, &file).0;
    let mut read = plain(nr::READ, &[fd]);
    read.output(1, 4096).arg(2, 4096);
    let text = String::from_utf8_lossy(&rig.call(root, &read).1).into_owned();
    assert!(text.contains(&format!("TracerPid:\t{}\n", root.as_u32())));
}

#[test]
fn a_parent_that_does_not_trace_is_told_of_the_job() {
    let mut rig = Rig::new();
    let (first, parent) = (rig.first, rig.fork(rig.first));
    let child = rig.fork(parent);
    assert_eq!(rig.ptrace(SEIZE, child, 0, 0), 0);
    rig.kill(first, child, STOP);
    assert_eq!(rig.arrive(child, CHECK, 0, &regs(0)), None);
    let wait = plain(nr::WAIT4, &[-1, 0, WNOHANG | WUNTRACED]);
    assert_eq!(rig.call(parent, &wait).0, 0, "its tracer has not let it in");
    rig.let_go(CONT, child, STOP);
    assert_eq!(rig.call(parent, &wait).0, number(child));
}

fn opens(path: &str, flags: u32) -> FrameBuilder {
    let mut frame = plain(nr::OPENAT, &[i64::from(at::AT_FDCWD)]);
    frame.input(1, &cstr(path)).arg(2, i64::from(flags));
    frame
}

fn reads(fd: i64, len: i64) -> FrameBuilder {
    let mut frame = plain(nr::READ, &[fd]);
    frame
        .output(1, usize::try_from(len).expect("small"))
        .arg(2, len);
    frame
}

#[test]
fn the_file_of_a_memory_is_the_memory() {
    let mut rig = Rig::new();
    let (first, child) = (rig.first, rig.traced(0));
    let path = format!("/proc/{}/mem", child.as_u32());
    let fd = rig.call(first, &opens(&path, open::O_RDWR)).0;
    assert!(fd >= 0, "{fd}");

    let mut at = plain(nr::PREAD64, &[fd, 0, 8, 0x2000]);
    at.output(1, 8);
    assert!(rig.submit(first, &at).is_none());
    let (ret, out) = rig.reply(child).expect("the runner is asked");
    assert_eq!((ret, word(&out, 0), word(&out, 1)), (READ, 0x2000, 8));
    assert_eq!(rig.arrive(child, SERVED, 8, b"contents"), None);
    let (ret, out) = rig.reply(first).expect("answered");
    assert_eq!((ret, &out[..8]), (8, &b"contents"[..]));

    // More than one request carries is written piece by piece.
    let data: Vec<u8> = (0..10_000u32).map(|n| (n % 251) as u8).collect();
    let mut write = plain(nr::PWRITE64, &[fd, 0, len(data.len()), 0x3000]);
    write.input(1, &data);
    assert!(rig.submit(first, &write).is_none());
    let mut done = 0;
    let mut asked = rig.reply(child);
    while done < data.len() {
        let (ret, out) = asked.expect("the runner is asked");
        let n = usize::try_from(word(&out, 1)).expect("small");
        assert_eq!((ret, word(&out, 0)), (WRITE, 0x3000 + done as u64));
        assert_eq!(out[16..16 + n], data[done..done + n]);
        done += n;
        asked = rig.submit(child, &trace(SERVED, len(n), &[]));
    }
    assert_eq!(rig.reply(first).expect("answered").0, 10_000);

    // Nothing is mapped there.
    assert!(rig.submit(first, &at).is_none());
    rig.reply(child).expect("the runner is asked");
    rig.arrive(child, SERVED, 0, &[]);
    assert_eq!(rig.reply(first).expect("answered").0, errno(Errno::EIO));

    // The memory of the caller is with the caller's own runner.
    let own = rig.call(first, &opens("/proc/self/mem", open::O_RDWR)).0;
    assert_eq!(rig.call(first, &reads(own, 8)).0, -524);

    // And that of a process that ended is gone.
    rig.kill(first, child, 9);
    assert_eq!(rig.call(first, &at).0, 0);
}

#[test]
fn the_runner_of_a_process_says_what_it_maps() {
    let mut rig = Rig::new();
    let (first, child) = (rig.first, rig.traced(0));
    let maps = opens(&format!("/proc/{}/maps", child.as_u32()), 0);
    assert!(rig.submit(first, &maps).is_none());
    assert_eq!(rig.reply(child).expect("the runner is asked").0, MAPS);
    let lines = "00010000-00011000 r-xp 00000000 00:00 0\n".repeat(400);
    rig.arrive(child, SERVED, len(lines.len()), lines.as_bytes());
    let fd = rig.reply(first).expect("it is open").0;
    let (ret, out) = rig.call(first, &reads(fd, 40));
    assert_eq!((ret, &out[..40]), (40, &lines.as_bytes()[..40]));

    let own = opens("/proc/self/maps", 0);
    assert_eq!(rig.call(first, &own).0, -524);
    let thread = opens(&format!("/proc/self/task/{}/maps", first.as_u32()), 0);
    assert_eq!(rig.call(first, &thread).0, -524);

    // Another user's is not opened.
    let mut image = ProcessImage {
        path: b"/bin/rooted".to_vec(),
        ..ProcessImage::default()
    };
    image.kind = ImageKind::Elf;
    let root = rig
        .kernel
        .create_process_as(Pid::INIT, image, true)
        .expect("init exists");
    for file in ["mem", "maps"] {
        let theirs = opens(&format!("/proc/{}/{file}", root.as_u32()), 0);
        assert_eq!(rig.call(first, &theirs).0, errno(Errno::EACCES), "{file}");
    }
}
