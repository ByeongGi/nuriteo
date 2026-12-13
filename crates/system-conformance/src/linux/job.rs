//! Jobs a label's thread or process runs, their byte encoding, and the handler that records
//! signal deliveries.

use std::ffi::CString;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

use crate::script::{Action, Disposition};

/// One resolved argument; pointers are built by the process that makes the call.
#[derive(Debug, Clone)]
pub(super) enum Value {
    Int(i64),
    Null,
    In(Vec<u8>),
    Out(usize),
    InOut(Vec<u8>),
    IovIn(Vec<Vec<u8>>),
    IovOut(Vec<usize>),
    Action(Action),
    /// A `msghdr` for `sendmsg`: name, iovec buffers, and control bytes.
    MsgIn(Option<Vec<u8>>, Vec<Vec<u8>>, Vec<u8>),
    /// A `msghdr` for `recvmsg`: name, iovec, and control buffer lengths.
    MsgOut(usize, Vec<usize>, usize),
}

/// One resolved `posix_spawn` file action.
#[derive(Debug, Clone)]
pub(super) enum SpawnAction {
    Close(i32),
    Dup2(i32, i32),
    Open(i32, Vec<u8>, u32, u32),
    Chdir(Vec<u8>),
    Fchdir(i32),
}

/// A resolved spawn step: the runner binary in child mode with the step's attributes.
#[derive(Debug, Clone)]
pub(super) struct SpawnJob {
    pub(super) argv: Vec<Vec<u8>>,
    pub(super) pgroup: Option<i32>,
    pub(super) setsid: bool,
    pub(super) sigmask: Option<u64>,
    pub(super) sigdefault: Option<u64>,
    pub(super) actions: Vec<SpawnAction>,
}

/// What a label runs for one step, or a ping that only proves the label is idle.
#[derive(Debug, Clone)]
pub(super) enum Job {
    Call { nr: u32, args: Vec<Value> },
    Spawn(SpawnJob),
    Deliveries,
    Ping,
}

/// Runs `job` in the calling thread and returns the return value and output bytes.
pub(super) fn execute(job: &Job) -> (i64, Vec<u8>) {
    match job {
        Job::Call { nr, args } => call(*nr, args),
        Job::Spawn(spawn) => (spawn_child(spawn), Vec::new()),
        Job::Deliveries => {
            let runs = take_recorded();
            let count = i64::try_from(runs.len()).expect("few runs");
            (count, crate::virt::encode(&runs))
        }
        Job::Ping => (0, Vec::new()),
    }
}

fn call(nr: u32, args: &[Value]) -> (i64, Vec<u8>) {
    let mut inputs: Vec<Vec<u8>> = Vec::new();
    let mut outputs: Vec<Vec<u8>> = Vec::new();
    let mut regs = [0_i64; 6];
    for (index, arg) in args.iter().enumerate() {
        let owned = match arg {
            Value::Int(value) => {
                regs[index] = *value;
                continue;
            }
            Value::Null => continue,
            Value::In(bytes) => bytes.clone(),
            Value::Action(action) => action.encode(record_address()),
            Value::InOut(bytes) => {
                outputs.push(bytes.clone());
                regs[index] = address(outputs.last().expect("just pushed"));
                continue;
            }
            Value::Out(len) => {
                outputs.push(vec![0; *len]);
                regs[index] = address(outputs.last().expect("just pushed"));
                continue;
            }
            Value::IovIn(chunks) => {
                inputs.extend(chunks.iter().cloned());
                let chunks = &inputs[inputs.len() - chunks.len()..];
                iovec_array(chunks.iter().map(|chunk| (address(chunk), chunk.len())))
            }
            Value::IovOut(lens) => {
                let first = outputs.len();
                outputs.extend(lens.iter().map(|len| vec![0; *len]));
                iovec_array(outputs[first..].iter().map(|out| (address(out), out.len())))
            }
            Value::MsgIn(name, chunks, control) => {
                let first = inputs.len();
                inputs.extend(chunks.iter().cloned());
                let iov = iovec_array(
                    inputs[first..]
                        .iter()
                        .map(|chunk| (address(chunk), chunk.len())),
                );
                inputs.push(iov);
                let iov_at = address(inputs.last().expect("just pushed"));
                let name_at = name.as_ref().map(|name| {
                    inputs.push(name.clone());
                    address(inputs.last().expect("just pushed"))
                });
                let control_at = (!control.is_empty()).then(|| {
                    inputs.push(control.clone());
                    address(inputs.last().expect("just pushed"))
                });
                msghdr(
                    name_at.unwrap_or(0),
                    name.as_ref().map_or(0, Vec::len),
                    iov_at,
                    chunks.len(),
                    control_at.unwrap_or(0),
                    control.len(),
                )
            }
            Value::MsgOut(name, lens, control) => {
                let header = outputs.len();
                outputs.push(vec![0; 56]);
                let name_at = (*name > 0).then(|| {
                    outputs.push(vec![0; *name]);
                    address(outputs.last().expect("just pushed"))
                });
                let first = outputs.len();
                outputs.extend(lens.iter().map(|len| vec![0; *len]));
                let iov = iovec_array(outputs[first..].iter().map(|out| (address(out), out.len())));
                inputs.push(iov);
                let iov_at = address(inputs.last().expect("just pushed"));
                let control_at = (*control > 0).then(|| {
                    outputs.push(vec![0; *control]);
                    address(outputs.last().expect("just pushed"))
                });
                outputs[header] = msghdr(
                    name_at.unwrap_or(0),
                    *name,
                    iov_at,
                    lens.len(),
                    control_at.unwrap_or(0),
                    *control,
                );
                regs[index] = address(&outputs[header]);
                continue;
            }
        };
        inputs.push(owned);
        regs[index] = address(inputs.last().expect("just pushed"));
    }
    let r = regs;
    if nr == crate::script::READ_DRAINED {
        return (read_drained(r[0], r[1], r[2]), outputs.concat());
    }
    // SAFETY: every pointer register points into `inputs` or `outputs`, whose heap buffers
    // stay alive and unmoved until the call returns.
    let ret = unsafe { libc::syscall(i64::from(nr), r[0], r[1], r[2], r[3], r[4], r[5]) };
    (errno_ret(ret), outputs.concat())
}

/// `read`s into the `len` bytes at `buf` until one returns nothing or fails; the total, or the
/// first call's `-errno` when it read nothing.
fn read_drained(fd: i64, buf: i64, len: i64) -> i64 {
    let mut total = 0;
    while total < len {
        // SAFETY: `buf` points at `len` writable bytes of an output buffer that outlives the call.
        let ret = errno_ret(unsafe { libc::syscall(libc::SYS_read, fd, buf + total, len - total) });
        if ret <= 0 {
            return if total == 0 { ret } else { total };
        }
        total += ret;
    }
    total
}

/// A raw `syscall` result as `-errno` on failure.
pub(super) fn errno_ret(ret: i64) -> i64 {
    if ret == -1 {
        -i64::from(
            std::io::Error::last_os_error()
                .raw_os_error()
                .expect("errno set"),
        )
    } else {
        ret
    }
}

/// `posix_spawn` of the runner binary; returns the pid or `-errno`.
fn spawn_child(job: &SpawnJob) -> i64 {
    let paths: Vec<CString> = job
        .actions
        .iter()
        .filter_map(|action| match action {
            SpawnAction::Open(_, path, _, _) | SpawnAction::Chdir(path) => {
                Some(CString::new(path.clone()).expect("paths have no NUL"))
            }
            _ => None,
        })
        .collect();
    let argv: Vec<CString> = job
        .argv
        .iter()
        .map(|arg| CString::new(arg.clone()).expect("arguments have no NUL"))
        .collect();
    let mut argv_ptrs: Vec<*mut libc::c_char> =
        argv.iter().map(|arg| arg.as_ptr().cast_mut()).collect();
    argv_ptrs.push(std::ptr::null_mut());
    let envp: [*mut libc::c_char; 1] = [std::ptr::null_mut()];
    // SAFETY: the file actions and attributes are initialized before use and destroyed after;
    // every string pointer stays alive in `paths` and `argv` until posix_spawn returns.
    unsafe {
        let mut actions: libc::posix_spawn_file_actions_t = std::mem::zeroed();
        let mut attr: libc::posix_spawnattr_t = std::mem::zeroed();
        libc::posix_spawn_file_actions_init(&mut actions);
        libc::posix_spawnattr_init(&mut attr);
        let mut paths = paths.iter();
        let mut failed = 0;
        for action in &job.actions {
            let rc = match action {
                SpawnAction::Close(fd) => {
                    libc::posix_spawn_file_actions_addclose(&mut actions, *fd)
                }
                SpawnAction::Dup2(from, to) => {
                    libc::posix_spawn_file_actions_adddup2(&mut actions, *from, *to)
                }
                SpawnAction::Open(fd, _, flags, mode) => libc::posix_spawn_file_actions_addopen(
                    &mut actions,
                    *fd,
                    paths.next().expect("one path per open").as_ptr(),
                    flags.cast_signed(),
                    *mode,
                ),
                SpawnAction::Chdir(_) => libc::posix_spawn_file_actions_addchdir_np(
                    &mut actions,
                    paths.next().expect("one path per chdir").as_ptr(),
                ),
                SpawnAction::Fchdir(fd) => {
                    libc::posix_spawn_file_actions_addfchdir_np(&mut actions, *fd)
                }
            };
            if rc != 0 {
                failed = rc;
                break;
            }
        }
        let mut flags: libc::c_short = 0;
        if let Some(pgroup) = job.pgroup {
            flags |= short(libc::POSIX_SPAWN_SETPGROUP);
            libc::posix_spawnattr_setpgroup(&mut attr, pgroup);
        }
        if job.setsid {
            flags |= libc::POSIX_SPAWN_SETSID;
        }
        if let Some(mask) = job.sigmask {
            flags |= short(libc::POSIX_SPAWN_SETSIGMASK);
            libc::posix_spawnattr_setsigmask(&mut attr, &sigset(mask));
        }
        if let Some(set) = job.sigdefault {
            flags |= short(libc::POSIX_SPAWN_SETSIGDEF);
            libc::posix_spawnattr_setsigdefault(&mut attr, &sigset(set));
        }
        libc::posix_spawnattr_setflags(&mut attr, flags);
        let mut pid: libc::pid_t = 0;
        let rc = if failed == 0 {
            libc::posix_spawn(
                &mut pid,
                c"/proc/self/exe".as_ptr(),
                &actions,
                &attr,
                argv_ptrs.as_ptr(),
                envp.as_ptr(),
            )
        } else {
            failed
        };
        libc::posix_spawn_file_actions_destroy(&mut actions);
        libc::posix_spawnattr_destroy(&mut attr);
        if rc == 0 {
            i64::from(pid)
        } else {
            -i64::from(rc)
        }
    }
}

fn short(flag: libc::c_int) -> libc::c_short {
    libc::c_short::try_from(flag).expect("spawn flags fit in a short")
}

/// A libc `sigset_t` holding the signals of a mask word; glibc's reserved signals are skipped.
pub(super) fn sigset(mask: u64) -> libc::sigset_t {
    // SAFETY: sigemptyset and sigaddset only write the set they are given.
    unsafe {
        let mut set: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        for signal in 1..=64 {
            if mask & (1 << (signal - 1)) != 0 {
                libc::sigaddset(&mut set, signal);
            }
        }
        set
    }
}

/// Handler runs one process can record between two deliveries steps.
const RECORD_SLOTS: usize = 64;

static RECORDED: [AtomicU64; RECORD_SLOTS] = [const { AtomicU64::new(0) }; RECORD_SLOTS];
static RECORDED_COUNT: AtomicUsize = AtomicUsize::new(0);

/// The `SA_SIGINFO` handler a [`Disposition::Record`] installs: it stores the signal number
/// and `si_code` with async-signal-safe atomics.
extern "C" fn record(signo: libc::c_int, info: *mut libc::siginfo_t, _: *mut libc::c_void) {
    let code = if info.is_null() {
        0
    } else {
        // SAFETY: the kernel passes a valid siginfo to handlers installed with SA_SIGINFO.
        unsafe { (*info).si_code }
    };
    let at = RECORDED_COUNT.fetch_add(1, Ordering::SeqCst);
    if let Some(slot) = RECORDED.get(at) {
        let packed = (u64::from(signo.cast_unsigned()) << 32) | u64::from(code.cast_unsigned());
        slot.store(packed, Ordering::SeqCst);
    }
}

fn record_address() -> u64 {
    record as *const () as usize as u64
}

fn take_recorded() -> Vec<(i32, i32)> {
    let count = RECORDED_COUNT.swap(0, Ordering::SeqCst).min(RECORD_SLOTS);
    RECORDED[..count]
        .iter()
        .map(|slot| {
            let packed = slot.load(Ordering::SeqCst);
            let signo = u32::try_from(packed >> 32)
                .expect("high half")
                .cast_signed();
            let code = u32::try_from(packed & 0xffff_ffff)
                .expect("low half")
                .cast_signed();
            (signo, code)
        })
        .collect()
}

/// The user-space address of a buffer, as a register value.
fn address(buffer: &[u8]) -> i64 {
    i64::try_from(buffer.as_ptr().addr()).expect("user addresses fit in i64")
}

/// Encodes a `struct msghdr`.
fn msghdr(
    name: i64,
    namelen: usize,
    iov: i64,
    iovlen: usize,
    control: i64,
    controllen: usize,
) -> Vec<u8> {
    let mut bytes = vec![0; system_core::abi::Msghdr::SIZE];
    system_core::abi::Msghdr {
        msg_name: name,
        msg_namelen: u32::try_from(namelen).expect("names are small"),
        msg_iov: iov,
        msg_iovlen: iovlen as u64,
        msg_control: control,
        msg_controllen: controllen as u64,
        msg_flags: 0,
    }
    .encode(&mut bytes);
    bytes
}

/// Encodes `struct iovec` entries for `(address, length)` pairs.
fn iovec_array(entries: impl Iterator<Item = (i64, usize)>) -> Vec<u8> {
    entries
        .flat_map(|(base, len)| {
            let mut entry = [0_u8; 16];
            entry[..8].copy_from_slice(&base.to_le_bytes());
            entry[8..].copy_from_slice(&(len as u64).to_le_bytes());
            entry
        })
        .collect()
}

/// Little-endian encoding of jobs and replies between the coordinator and child processes.
pub(super) mod wire {
    use super::{Action, Disposition, Job, SpawnAction, SpawnJob, Value};

    /// Builds one message.
    #[derive(Default)]
    pub(in crate::linux) struct Writer(pub(in crate::linux) Vec<u8>);

    impl Writer {
        fn u64(&mut self, value: u64) {
            self.0.extend_from_slice(&value.to_le_bytes());
        }
        fn i64(&mut self, value: i64) {
            self.u64(value.cast_unsigned());
        }
        fn len(&mut self, value: usize) {
            self.u64(value as u64);
        }
        fn bytes(&mut self, bytes: &[u8]) {
            self.len(bytes.len());
            self.0.extend_from_slice(bytes);
        }
        fn option(&mut self, value: Option<u64>) {
            match value {
                Some(value) => {
                    self.u64(1);
                    self.u64(value);
                }
                None => self.u64(0),
            }
        }
    }

    /// Reads one message.
    pub(in crate::linux) struct Reader<'b>(pub(in crate::linux) &'b [u8]);

    impl Reader<'_> {
        fn u64(&mut self) -> u64 {
            let (head, rest) = self.0.split_at(8);
            self.0 = rest;
            u64::from_le_bytes(head.try_into().expect("8 bytes"))
        }
        fn i64(&mut self) -> i64 {
            self.u64().cast_signed()
        }
        fn i32(&mut self) -> i32 {
            i32::try_from(self.i64()).expect("encoded from an i32")
        }
        fn u32(&mut self) -> u32 {
            u32::try_from(self.u64()).expect("encoded from a u32")
        }
        fn len(&mut self) -> usize {
            usize::try_from(self.u64()).expect("lengths fit in usize")
        }
        fn bytes(&mut self) -> Vec<u8> {
            let len = self.len();
            let (head, rest) = self.0.split_at(len);
            self.0 = rest;
            head.to_vec()
        }
        fn option(&mut self) -> Option<u64> {
            (self.u64() == 1).then(|| self.u64())
        }
    }

    const PING: u64 = u64::MAX;

    fn step(writer: &mut Writer, step: Option<usize>) {
        writer.u64(step.map_or(PING, |step| step as u64));
    }

    fn read_step(reader: &mut Reader<'_>) -> Option<usize> {
        let raw = reader.u64();
        (raw != PING).then(|| usize::try_from(raw).expect("step indexes fit in usize"))
    }

    /// Encodes a job for step `step`, or a ping for `None`.
    pub(in crate::linux) fn job(step_index: Option<usize>, job: &Job) -> Vec<u8> {
        let mut w = Writer::default();
        step(&mut w, step_index);
        match job {
            Job::Call { nr, args } => {
                w.u64(0);
                w.u64(u64::from(*nr));
                w.len(args.len());
                for arg in args {
                    value(&mut w, arg);
                }
            }
            Job::Spawn(spawn) => {
                w.u64(1);
                w.len(spawn.argv.len());
                for arg in &spawn.argv {
                    w.bytes(arg);
                }
                w.option(spawn.pgroup.map(|pgroup| i64::from(pgroup).cast_unsigned()));
                w.u64(u64::from(spawn.setsid));
                w.option(spawn.sigmask);
                w.option(spawn.sigdefault);
                w.len(spawn.actions.len());
                for action in &spawn.actions {
                    match action {
                        SpawnAction::Close(fd) => {
                            w.u64(0);
                            w.i64(i64::from(*fd));
                        }
                        SpawnAction::Dup2(from, to) => {
                            w.u64(1);
                            w.i64(i64::from(*from));
                            w.i64(i64::from(*to));
                        }
                        SpawnAction::Open(fd, path, flags, mode) => {
                            w.u64(2);
                            w.i64(i64::from(*fd));
                            w.bytes(path);
                            w.u64(u64::from(*flags));
                            w.u64(u64::from(*mode));
                        }
                        SpawnAction::Chdir(path) => {
                            w.u64(3);
                            w.bytes(path);
                        }
                        SpawnAction::Fchdir(fd) => {
                            w.u64(4);
                            w.i64(i64::from(*fd));
                        }
                    }
                }
            }
            Job::Deliveries => w.u64(2),
            Job::Ping => w.u64(3),
        }
        w.0
    }

    fn value(w: &mut Writer, value: &Value) {
        match value {
            Value::Int(int) => {
                w.u64(0);
                w.i64(*int);
            }
            Value::Null => w.u64(1),
            Value::In(bytes) => {
                w.u64(2);
                w.bytes(bytes);
            }
            Value::Out(len) => {
                w.u64(3);
                w.len(*len);
            }
            Value::InOut(bytes) => {
                w.u64(4);
                w.bytes(bytes);
            }
            Value::IovIn(chunks) => {
                w.u64(5);
                w.len(chunks.len());
                for chunk in chunks {
                    w.bytes(chunk);
                }
            }
            Value::IovOut(lens) => {
                w.u64(6);
                w.len(lens.len());
                for len in lens {
                    w.len(*len);
                }
            }
            Value::Action(action) => {
                w.u64(7);
                w.u64(match action.handler {
                    Disposition::Default => 0,
                    Disposition::Ignore => 1,
                    Disposition::Record => 2,
                });
                w.u64(action.flags);
                w.u64(action.mask);
            }
            Value::MsgIn(name, chunks, control) => {
                w.u64(8);
                w.option(name.as_ref().map(|_| 1));
                if let Some(name) = name {
                    w.bytes(name);
                }
                w.len(chunks.len());
                for chunk in chunks {
                    w.bytes(chunk);
                }
                w.bytes(control);
            }
            Value::MsgOut(name, lens, control) => {
                w.u64(9);
                w.len(*name);
                w.len(lens.len());
                for len in lens {
                    w.len(*len);
                }
                w.len(*control);
            }
        }
    }

    /// Decodes a message produced by [`job`].
    pub(in crate::linux) fn read_job(bytes: &[u8]) -> (Option<usize>, Job) {
        let mut r = Reader(bytes);
        let step = read_step(&mut r);
        let job = match r.u64() {
            0 => {
                let nr = r.u32();
                let count = r.len();
                Job::Call {
                    nr,
                    args: (0..count).map(|_| read_value(&mut r)).collect(),
                }
            }
            1 => {
                let argc = r.len();
                let argv = (0..argc).map(|_| r.bytes()).collect();
                let pgroup = r
                    .option()
                    .map(|raw| i32::try_from(raw.cast_signed()).expect("encoded from an i32"));
                let setsid = r.u64() == 1;
                let sigmask = r.option();
                let sigdefault = r.option();
                let count = r.len();
                let actions = (0..count)
                    .map(|_| match r.u64() {
                        0 => SpawnAction::Close(r.i32()),
                        1 => SpawnAction::Dup2(r.i32(), r.i32()),
                        2 => SpawnAction::Open(r.i32(), r.bytes(), r.u32(), r.u32()),
                        3 => SpawnAction::Chdir(r.bytes()),
                        _ => SpawnAction::Fchdir(r.i32()),
                    })
                    .collect();
                Job::Spawn(SpawnJob {
                    argv,
                    pgroup,
                    setsid,
                    sigmask,
                    sigdefault,
                    actions,
                })
            }
            2 => Job::Deliveries,
            _ => Job::Ping,
        };
        (step, job)
    }

    fn read_value(r: &mut Reader<'_>) -> Value {
        match r.u64() {
            0 => Value::Int(r.i64()),
            1 => Value::Null,
            2 => Value::In(r.bytes()),
            3 => Value::Out(r.len()),
            4 => Value::InOut(r.bytes()),
            5 => {
                let count = r.len();
                Value::IovIn((0..count).map(|_| r.bytes()).collect())
            }
            6 => {
                let count = r.len();
                Value::IovOut((0..count).map(|_| r.len()).collect())
            }
            8 => {
                let name = r.option().map(|_| r.bytes());
                let count = r.len();
                let chunks = (0..count).map(|_| r.bytes()).collect();
                Value::MsgIn(name, chunks, r.bytes())
            }
            9 => {
                let name = r.len();
                let count = r.len();
                let lens = (0..count).map(|_| r.len()).collect();
                Value::MsgOut(name, lens, r.len())
            }
            _ => {
                let handler = match r.u64() {
                    0 => Disposition::Default,
                    1 => Disposition::Ignore,
                    _ => Disposition::Record,
                };
                Value::Action(Action {
                    handler,
                    flags: r.u64(),
                    mask: r.u64(),
                })
            }
        }
    }

    /// Encodes a reply.
    pub(in crate::linux) fn reply(step_index: Option<usize>, ret: i64, out: &[u8]) -> Vec<u8> {
        let mut w = Writer::default();
        step(&mut w, step_index);
        w.i64(ret);
        w.bytes(out);
        w.0
    }

    /// Decodes a reply produced by [`reply`].
    pub(in crate::linux) fn read_reply(bytes: &[u8]) -> (Option<usize>, i64, Vec<u8>) {
        let mut r = Reader(bytes);
        let step = read_step(&mut r);
        let ret = r.i64();
        (step, ret, r.bytes())
    }
}
