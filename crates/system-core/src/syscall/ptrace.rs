//! `ptrace`, `process_vm_readv` and `process_vm_writev`, and the call a runner makes for them.

use super::{CallResult, Cx, Stop, SysResult};
use crate::abi::{Errno, Siginfo};
use crate::task::caps::cap;
use crate::task::ptrace::{Cause, MailWork, Next, READ_MAX, REGS, Run, WRITE_MAX, event, option};
use crate::task::signal::{NSIG, Signal};
use crate::task::{ExitStatus, ImageKind, Pid, TaskId};
use crate::wait::Resume;

/// `PTRACE_*` requests.
mod request {
    pub(super) const TRACEME: i64 = 0;
    pub(super) const PEEKTEXT: i64 = 1;
    pub(super) const PEEKDATA: i64 = 2;
    pub(super) const POKETEXT: i64 = 4;
    pub(super) const POKEDATA: i64 = 5;
    pub(super) const CONT: i64 = 7;
    pub(super) const KILL: i64 = 8;
    pub(super) const ATTACH: i64 = 16;
    pub(super) const DETACH: i64 = 17;
    pub(super) const SYSCALL: i64 = 24;
    pub(super) const SETOPTIONS: i64 = 0x4200;
    pub(super) const GETEVENTMSG: i64 = 0x4201;
    pub(super) const GETSIGINFO: i64 = 0x4202;
    pub(super) const SETSIGINFO: i64 = 0x4203;
    pub(super) const GETREGSET: i64 = 0x4204;
    pub(super) const SETREGSET: i64 = 0x4205;
    pub(super) const SEIZE: i64 = 0x4206;
    pub(super) const INTERRUPT: i64 = 0x4207;
    pub(super) const LISTEN: i64 = 0x4208;
    pub(super) const GET_SYSCALL_INFO: i64 = 0x420e;
}

/// The register sets there are: the general registers and the floating-point ones.
const NT_PRSTATUS: i64 = 1;
const NT_PRFPREG: i64 = 2;

/// Where a runner keeps each register, by byte: `x0` to `x31`, `f0` to `f31`, the program
/// counter and `fcsr`.
const F: usize = 256;
const PC: usize = 512;
const FCSR: usize = 520;
const SP: usize = 2 * 8;
const A0: usize = 10 * 8;
const A7: usize = 17 * 8;

const AUDIT_ARCH_RISCV64: u32 = 0xc000_00f3;

/// What `nuriteo_trace` answers: what to do, whether there are registers, and whether nobody
/// traces the thread.
const GO: i64 = 0;
const READ: i64 = 1;
const WRITE: i64 = 2;
const NEW_REGS: i64 = 4;
const UNTRACED: i64 = 8;
/// Bytes of the address and the length before what the reply carries.
const REPLY_HEAD: usize = 16;

/// The answers of a runner to its mail.
const SERVED: u32 = 5;

impl Cx<'_> {
    pub(super) fn ptrace(
        &mut self,
        request: i64,
        pid: i32,
        addr: i64,
        data: &[u8],
        out: &mut [u8],
    ) -> CallResult {
        if request == request::TRACEME {
            return Ok(self.trace_me()?);
        }
        let task = u32::try_from(pid)
            .ok()
            .map(TaskId::from_raw)
            .filter(|task| self.tasks.task(*task).is_some())
            .ok_or(Errno::ESRCH)?;
        let word = || {
            data.get(..8)
                .and_then(|bytes| bytes.try_into().ok())
                .map_or(0, u64::from_le_bytes)
        };
        match request {
            request::ATTACH => return Ok(self.attach(task, false, 0)?),
            request::SEIZE => {
                if addr != 0 {
                    return Err(Errno::EIO.into());
                }
                let options = options(word()).map_err(|_| Errno::EIO)?;
                return Ok(self.attach(task, true, options)?);
            }
            _ => {}
        }
        let me = self.pid;
        let tracee = self
            .tasks
            .trace
            .tracee_mut(task)
            .filter(|tracee| tracee.tracer == me)
            .ok_or(Errno::ESRCH)?;
        if request == request::INTERRUPT {
            if !tracee.seized {
                return Err(Errno::EIO.into());
            }
            self.sys().trap(task);
            return Ok(0);
        }
        if request == request::KILL && tracee.halt.is_none() {
            return Ok(0);
        }
        // Every other request is about a thread that is stopped.
        let halt = tracee
            .halt
            .filter(|halt| !halt.listening)
            .ok_or(Errno::ESRCH)?;
        let signal = || {
            u32::try_from(word())
                .ok()
                .filter(|signal| *signal <= NSIG)
                .ok_or(Errno::EIO)
        };
        match request {
            request::CONT | request::SYSCALL => {
                let run = if request == request::SYSCALL {
                    Run::Syscall
                } else {
                    Run::Cont
                };
                let given = signal()?;
                self.sys().release_halt(task, run, given);
                Ok(0)
            }
            request::DETACH => {
                let given = signal()?;
                self.sys().detach(task, given);
                Ok(0)
            }
            request::KILL => {
                let pid = self.tasks.pid_of(task).ok_or(Errno::ESRCH)?;
                self.sys().exit(pid, ExitStatus::Signaled(Signal::KILL));
                Ok(0)
            }
            request::LISTEN => {
                if !tracee.seized || halt.code >> 8 != event::STOP {
                    return Err(Errno::EIO.into());
                }
                let halt = tracee.halt.as_mut().expect("checked above");
                halt.listening = true;
                self.sys().trap_again(task);
                Ok(0)
            }
            request::SETOPTIONS => {
                tracee.options = options(word())?;
                Ok(0)
            }
            request::GETEVENTMSG => {
                let (message, is_pid) = tracee.message;
                let message = match u32::try_from(message) {
                    Ok(pid) if is_pid => u64::from(self.pid_out(pid)),
                    _ => message,
                };
                out[..8].copy_from_slice(&message.to_le_bytes());
                Ok(8)
            }
            request::GETSIGINFO => {
                let info = halt.info.ok_or(Errno::EINVAL)?;
                info.encode(&mut out[..Siginfo::SIZE]);
                Ok(super::count(Siginfo::SIZE))
            }
            request::SETSIGINFO => {
                let info = Siginfo::decode(data.get(..Siginfo::SIZE).ok_or(Errno::EFAULT)?);
                let halt = tracee.halt.as_mut().expect("checked above");
                *halt.info.as_mut().ok_or(Errno::EINVAL)? = info;
                Ok(0)
            }
            request::GETREGSET => Ok(self.get_regs(task, addr, out)?),
            request::SETREGSET => Ok(self.set_regs(task, addr, data)?),
            request::GET_SYSCALL_INFO => Ok(self.syscall_info(task, halt.cause, out)),
            request::PEEKTEXT | request::PEEKDATA => {
                let read = self.asked(task, addr, MailWork::Read(8))?;
                if read.len() != 8 {
                    return Err(Errno::EIO.into());
                }
                out[..8].copy_from_slice(&read);
                Ok(8)
            }
            request::POKETEXT | request::POKEDATA => {
                let word = word().to_le_bytes().to_vec();
                let written = self.asked(task, addr, MailWork::Write(word))?;
                if written.len() != 8 {
                    return Err(Errno::EIO.into());
                }
                Ok(0)
            }
            // The steps of one instruction or block, which riscv64 has not, and the requests of
            // other machines.
            _ => Err(Errno::EIO.into()),
        }
    }

    fn trace_me(&mut self) -> SysResult {
        let parent = self.proc().parent;
        if self.proc().image.kind != ImageKind::Elf
            || parent == Pid::INIT
            || self.tasks.trace.is_traced(self.task)
        {
            return Err(Errno::EPERM);
        }
        self.tasks.trace.attach(self.task, parent, false, 0);
        Ok(0)
    }

    fn attach(&mut self, task: TaskId, seized: bool, options: u32) -> SysResult {
        let pid = self.tasks.pid_of(task).ok_or(Errno::ESRCH)?;
        if pid == self.pid || self.tasks.trace.is_traced(task) {
            return Err(Errno::EPERM);
        }
        self.may_look_into(pid)?;
        let me = self.pid;
        self.sys().attach(task, me, seized, options);
        Ok(0)
    }

    /// Linux `ptrace_may_access`: a process looks into those of its own user, by its real ids,
    /// that did not gain rights as they started; `CAP_SYS_PTRACE` looks into any. Only the
    /// programs whose registers a runner of riscv64 code has can be looked into here.
    fn may_look_into(&self, pid: Pid) -> Result<(), Errno> {
        let target = self.tasks.live(pid).ok_or(Errno::ESRCH)?;
        let (me, them) = (self.cred(), &target.cred);
        // As Linux `cap_ptrace_access_check` has it, one's own user is not enough for a process
        // in another user namespace or with capabilities the caller lacks.
        let no_more = me.user_ns == them.user_ns && them.caps.permitted & !me.caps.permitted == 0;
        let same = [them.uid, them.suid, them.ruid] == [me.ruid; 3]
            && [them.gid, them.sgid, them.rgid] == [me.rgid; 3]
            && target.dumpable;
        if !(same && no_more) && !me.can_in(&them.user_ns, cap::SYS_PTRACE) {
            return Err(Errno::EPERM);
        }
        if target.image.kind != ImageKind::Elf || target.tasks.is_empty() {
            return Err(Errno::EPERM);
        }
        Ok(())
    }

    /// Asks the runner of `task` for `work` at `addr`, and waits for what came of it.
    fn asked(&mut self, task: TaskId, addr: i64, work: MailWork) -> Result<Vec<u8>, Stop> {
        let from = self.task;
        if self.state.resume != Resume::Asked {
            // One to a question that ended another way.
            self.tasks.trace.answer(from);
            self.state.resume = Resume::Asked;
            self.sys().ask(task, from, addr.cast_unsigned(), work);
        }
        match self.tasks.trace.answer(from) {
            Some(answer) => Ok(answer),
            None => Err(Stop::Block(Vec::new())),
        }
    }

    pub(super) fn process_vm_read(&mut self, pid: i32, addr: i64, buf: &mut [u8]) -> CallResult {
        let task = self.process_vm(pid)?;
        if buf.is_empty() {
            return Ok(0);
        }
        let len = buf.len().min(READ_MAX);
        let read = self.asked(task, addr, MailWork::Read(len))?;
        if read.is_empty() {
            return Err(Errno::EFAULT.into());
        }
        buf[..read.len()].copy_from_slice(&read);
        Ok(super::count(read.len()))
    }

    pub(super) fn process_vm_write(&mut self, pid: i32, addr: i64, data: &[u8]) -> CallResult {
        let task = self.process_vm(pid)?;
        if data.is_empty() {
            return Ok(0);
        }
        let data = &data[..data.len().min(WRITE_MAX)];
        let written = self.asked(task, addr, MailWork::Write(data.to_vec()))?;
        if written.is_empty() {
            return Err(Errno::EFAULT.into());
        }
        Ok(super::count(written.len()))
    }

    /// The thread whose runner reaches the memory of `pid` first: the one named when it is
    /// stopped, else one that is not busy with what must not be cut short.
    fn process_vm(&mut self, pid: i32) -> Result<TaskId, Errno> {
        let named = u32::try_from(pid)
            .map(TaskId::from_raw)
            .map_err(|_| Errno::ESRCH)?;
        let pid = self.tasks.pid_of(named).ok_or(Errno::ESRCH)?;
        // One that asked and waits was let in.
        if self.state.resume != Resume::Asked && pid != self.pid {
            self.may_look_into(pid)?;
        }
        if pid == self.pid {
            return Err(Errno::EPERM);
        }
        let halted = |task: &TaskId| {
            self.tasks
                .trace
                .tracee(*task)
                .is_some_and(|tracee| tracee.halt.is_some())
        };
        if halted(&named) {
            return Ok(named);
        }
        let threads = self.tasks.get(pid).ok_or(Errno::ESRCH)?.tasks.clone();
        if let Some(task) = threads.iter().find(|task| halted(task)) {
            return Ok(*task);
        }
        let sys = self.sys();
        Ok(threads
            .iter()
            .copied()
            .find(|task| sys.may_suspend(*task))
            .unwrap_or(named))
    }

    fn get_regs(&self, task: TaskId, set: i64, out: &mut [u8]) -> SysResult {
        let regs = self.regs(task)?;
        let len = match set {
            // The program counter has the place of `x0`, which is always 0.
            NT_PRSTATUS => {
                out[..F].copy_from_slice(&regs[..F]);
                out[..8].copy_from_slice(&regs[PC..PC + 8]);
                F
            }
            NT_PRFPREG => {
                out[..F].copy_from_slice(&regs[F..PC]);
                out[F..F + 4].copy_from_slice(&regs[FCSR..FCSR + 4]);
                F + 8
            }
            _ => return Err(Errno::EINVAL),
        };
        Ok(super::count(len))
    }

    fn set_regs(&mut self, task: TaskId, set: i64, data: &[u8]) -> SysResult {
        self.regs(task)?;
        if !data.len().is_multiple_of(8) {
            return Err(Errno::EINVAL);
        }
        let desk = self.tasks.trace.desk_mut(task).ok_or(Errno::ESRCH)?;
        let regs = &mut desk.regs;
        match set {
            NT_PRSTATUS => {
                let len = data.len().min(F);
                if len >= 8 {
                    regs[PC..PC + 8].copy_from_slice(&data[..8]);
                    regs[8..len].copy_from_slice(&data[8..len]);
                }
            }
            NT_PRFPREG => {
                let len = data.len().min(F);
                regs[F..F + len].copy_from_slice(&data[..len]);
                if let Some(fcsr) = data.get(F..F + 4) {
                    regs[FCSR..FCSR + 4].copy_from_slice(fcsr);
                }
            }
            _ => return Err(Errno::EINVAL),
        }
        desk.dirty = true;
        Ok(super::count(data.len()))
    }

    fn regs(&self, task: TaskId) -> Result<&[u8], Errno> {
        let desk = self.tasks.trace.desk(task).ok_or(Errno::ESRCH)?;
        Some(desk.regs.as_slice())
            .filter(|regs| regs.len() == REGS)
            .ok_or(Errno::EIO)
    }

    /// `struct ptrace_syscall_info`; returns how much of it there is.
    fn syscall_info(&self, task: TaskId, cause: Cause, out: &mut [u8]) -> i64 {
        let word = |at: usize| {
            self.regs(task).map_or(0, |regs| {
                u64::from_le_bytes(regs[at..at + 8].try_into().expect("eight bytes"))
            })
        };
        let mut put = |at: usize, value: u64| {
            out[at..at + 8].copy_from_slice(&value.to_le_bytes());
        };
        put(0, u64::from(AUDIT_ARCH_RISCV64) << 32);
        put(8, word(PC));
        put(16, word(SP));
        let (op, size) = match cause {
            Cause::SyscallEntry => {
                put(24, word(A7));
                for index in 0..6 {
                    put(32 + index * 8, word(A0 + index * 8));
                }
                (1, 80)
            }
            Cause::SyscallExit => {
                let value = word(A0);
                put(24, value);
                put(32, u64::from((-4095..0).contains(&value.cast_signed())));
                (2, 33)
            }
            Cause::Signal | Cause::Group | Cause::Event => (0, 24),
        };
        out[0] = op;
        size
    }

    /// `nuriteo_trace`: the runner of the calling thread is where the thread can stop.
    pub(super) fn trace(
        &mut self,
        op: u32,
        value: i64,
        state: &[u8],
        reply: &mut [u8],
    ) -> CallResult {
        let task = self.task;
        if self.state.resume != Resume::Asked {
            if op == SERVED {
                // What it wrote is only counted.
                let done = usize::try_from(value).unwrap_or(0).min(READ_MAX);
                let data = if state.is_empty() {
                    vec![0; done]
                } else {
                    state[..state.len().min(done)].to_vec()
                };
                self.sys().served(task, data);
            } else if state.len() == REGS {
                self.sys().arrive(task, op, value, state);
            } else {
                return Err(Errno::EINVAL.into());
            }
            self.state.resume = Resume::Asked;
        }
        let mut say = |addr: u64, len: usize, data: &[u8]| {
            reply[..8].copy_from_slice(&addr.to_le_bytes());
            reply[8..REPLY_HEAD].copy_from_slice(&(len as u64).to_le_bytes());
            reply[REPLY_HEAD..REPLY_HEAD + data.len()].copy_from_slice(data);
        };
        match self.sys().advance(task) {
            Next::Wait => Err(Stop::Block(Vec::new())),
            // Nobody reads the answer.
            Next::Gone => Ok(GO),
            Next::Read { addr, len } => {
                say(addr, len, &[]);
                Ok(READ)
            }
            Next::Write { addr, data } => {
                say(addr, data.len(), &data);
                Ok(WRITE)
            }
            Next::Go { regs, traced } => {
                if let Some(regs) = &regs {
                    say(0, regs.len(), regs);
                }
                let regs = if regs.is_some() { NEW_REGS } else { 0 };
                Ok(GO | regs | if traced { 0 } else { UNTRACED })
            }
        }
    }
}

/// `PTRACE_O_*` the kernel has.
fn options(raw: u64) -> Result<u32, Errno> {
    u32::try_from(raw)
        .ok()
        .filter(|options| options & !option::KNOWN == 0)
        .ok_or(Errno::EINVAL)
}
