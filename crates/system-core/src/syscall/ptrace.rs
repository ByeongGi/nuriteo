//! `ptrace`, `process_vm_readv` and `process_vm_writev`, and the call a runner makes for them.

use super::{CallResult, Cx, Stop, SysResult};
use crate::abi::{Errno, Fd, Siginfo};
use crate::file::FileKind;
use crate::task::caps::cap;
use crate::task::ptrace::{
    ANSWER_MAX, Cause, MailWork, Next, READ_MAX, REGS, Reach, Run, WRITE_MAX, event, option,
};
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

/// The register sets there are: the general registers, the floating-point ones and the vectors.
const NT_PRSTATUS: i64 = 1;
const NT_PRFPREG: i64 = 2;
const NT_RISCV_VECTOR: i64 = 0x901;

/// Where a runner keeps each register, by byte: `x0` to `x31`, `f0` to `f31`, the program
/// counter and `fcsr`, then whether the thread has used the vector registers, and those.
const F: usize = 256;
const PC: usize = 512;
const FCSR: usize = 520;
const VECTORS: usize = 528;
const VSTART: usize = 536;
const V: usize = VSTART + 4 * 8;
/// Of [`VECTORS`], once the thread ran a vector instruction.
const VECTORS_USED: u8 = 3;
/// The bytes of a vector register, which `struct __riscv_v_regset_state` says before them all.
const VLENB: u64 = 16;
/// The bytes of that struct.
pub(super) const VECTOR_SET: usize = 5 * 8 + 32 * 16;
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
/// The core is written, when the value is 1, or could not be.
const DUMPED: u32 = 6;
/// The thread waits in the middle of a call, where it does not stop: what is asked for the
/// memory is served there, and answered as by `SERVED`.
const INSIDE: u32 = 7;
const SERVED_INSIDE: u32 = 8;
const MAPS: i64 = 3;
/// Beside the first two bits, which say nothing then.
const DUMP: i64 = 16;
/// A request of a userfaultfd, by its number, with what it is given.
const USERFAULT: i64 = 64;
/// Beside a read or a write: only what the process itself may read, or write.
const ALLOWED: i64 = 32;

const fn allowed(reach: Reach) -> i64 {
    match reach {
        Reach::Mapped => 0,
        Reach::Allowed => ALLOWED,
    }
}

/// What a call about the caller's own memory through `/proc/<pid>/mem` or `maps` returns: its
/// runner has the memory, and does what the program asked. Linux's `ENOTSUPP`, which no program
/// sees there either.
const OWN_MEMORY: i64 = -524;
/// The same of an open of `smaps`.
const OWN_DETAILS: i64 = -525;
/// And of a read of `pagemap`.
const OWN_PAGES: i64 = -526;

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
                let read = self.asked(task, addr, MailWork::Read(8, Reach::Mapped))?;
                if read.len() != 8 {
                    return Err(Errno::EIO.into());
                }
                out[..8].copy_from_slice(&read);
                Ok(8)
            }
            request::POKETEXT | request::POKEDATA => {
                let word = word().to_le_bytes().to_vec();
                let written = self.asked(task, addr, MailWork::Write(word, Reach::Mapped))?;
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
        // Its parent is not to see more by it than its domain lets it.
        let domain = self.tasks.domain(parent);
        if domain.is_some_and(|domain| !domain.reaches(&self.me().landlock)) {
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
        self.may_access_process(pid)?;
        let target = self.tasks.live(pid).ok_or(Errno::ESRCH)?;
        if target.image.kind != ImageKind::Elf || target.tasks.is_empty() {
            return Err(Errno::EPERM);
        }
        Ok(())
    }

    fn may_access_process(&self, pid: Pid) -> Result<(), Errno> {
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
        self.landlock_reach(pid)
    }

    /// What `/proc/<pid>/maps`, or `smaps`, holds as the caller opens it, or `Block` until its runner said;
    /// [`OWN_MEMORY`] when that is the caller's. A process that no runner of riscv64 code runs
    /// has nothing to say.
    pub(super) fn maps_of(
        &mut self,
        pid: Pid,
        detailed: bool,
    ) -> Result<Result<Vec<u8>, i64>, Stop> {
        let elf = |cx: &Self| {
            let target = cx.tasks.live(pid);
            target.is_some_and(|it| it.image.kind == ImageKind::Elf && !it.tasks.is_empty())
        };
        // The runner is not in a call an io_uring makes.
        if !elf(self) || self.state.op.is_some() {
            return Ok(Ok(Vec::new()));
        }
        if pid == self.pid {
            return Ok(Err(if detailed { OWN_DETAILS } else { OWN_MEMORY }));
        }
        if self.state.resume != Resume::Asked && self.may_access_process(pid).is_err() {
            return Err(Errno::EACCES.into());
        }
        let task = self.memory_host(pid, TaskId::main(pid));
        Ok(Ok(self.asked(task, i64::from(detailed), MailWork::Maps)?))
    }

    /// Whether the caller may open `/proc/<pid>/mem`.
    pub(super) fn may_open_memory(&self, pid: Pid) -> Result<(), Errno> {
        if pid == self.pid {
            return Ok(());
        }
        self.may_access_process(pid).map_err(|_| Errno::EACCES)
    }

    /// The process whose memory `fd` is, when it is a `/proc/<pid>/mem`.
    pub(super) fn memory_behind(&self, fd: Fd) -> Option<Pid> {
        match self.proc().fds.get(fd).ok()?.file.kind {
            FileKind::Proc(_, node, _) => node.memory(),
            _ => None,
        }
    }

    /// A read of `/proc/<pid>/mem` at `offset`, or at the position of the file: what is mapped
    /// there, from where the access of a tracer goes too.
    pub(super) fn read_memory(
        &mut self,
        fd: Fd,
        pid: Pid,
        bufs: &mut [&mut [u8]],
        offset: Option<i64>,
    ) -> CallResult {
        let file = self.file(fd)?;
        if !file.access().readable() {
            return Err(Errno::EBADF.into());
        }
        let len = bufs.iter().map(|buf| buf.len()).sum::<usize>();
        let work = MailWork::Read(len.min(READ_MAX), Reach::Mapped);
        let pagemap = matches!(file.kind, FileKind::Proc(_, node, _) if node.is_pagemap());
        let at = match self.memory_at(&file, pid, len, offset)? {
            // A child reads the descriptor its parent opened.
            Ok(_) if pagemap => return Err(Errno::EIO.into()),
            Ok(at) => at,
            Err(OWN_MEMORY) if pagemap => return Ok(OWN_PAGES),
            Err(ret) => return Ok(ret),
        };
        let task = self.memory_host(pid, TaskId::main(pid));
        let mut data = &self.asked(task, at, work)?[..];
        let done = data.len();
        for buf in bufs {
            let n = buf.len().min(data.len());
            buf[..n].copy_from_slice(&data[..n]);
            data = &data[n..];
        }
        self.moved_memory(&file, pid, done, offset)
    }

    /// The same for a write, which the protection of the pages does not keep off.
    pub(super) fn write_memory(
        &mut self,
        fd: Fd,
        pid: Pid,
        bufs: &[&[u8]],
        offset: Option<i64>,
    ) -> CallResult {
        let file = self.file(fd)?;
        if !file.access().writable() {
            return Err(Errno::EBADF.into());
        }
        if matches!(file.kind, FileKind::Proc(_, node, _) if node.is_pagemap()) {
            return Err(Errno::EINVAL.into());
        }
        let len = bufs.iter().map(|buf| buf.len()).sum::<usize>();
        let at = match self.memory_at(&file, pid, len, offset)? {
            Ok(at) => at,
            Err(ret) => return Ok(ret),
        };
        let task = self.memory_host(pid, TaskId::main(pid));
        let done = self
            .asked(task, at, MailWork::Write(bufs.concat(), Reach::Mapped))?
            .len();
        self.moved_memory(&file, pid, done, offset)
    }

    /// Where in the memory of `pid` a transfer of `len` bytes begins, or what the call returns
    /// without one.
    pub(super) fn memory_at(
        &self,
        file: &crate::file::OpenFile,
        pid: Pid,
        len: usize,
        offset: Option<i64>,
    ) -> Result<Result<i64, i64>, Errno> {
        if offset.is_some_and(|offset| offset < 0) {
            return Err(Errno::EINVAL);
        }
        if pid == self.pid {
            return Ok(Err(match self.proc().image.kind {
                ImageKind::Elf if self.state.op.is_none() => OWN_MEMORY,
                _ => return Err(Errno::EIO),
            }));
        }
        // Its memory went with it.
        let Some(target) = self.tasks.live(pid) else {
            return Ok(Err(0));
        };
        if target.image.kind != ImageKind::Elf || target.tasks.is_empty() {
            return Err(Errno::EIO);
        }
        if len == 0 {
            return Ok(Err(0));
        }
        Ok(Ok(offset.unwrap_or_else(|| file.offset.get().cast_signed())))
    }

    fn moved_memory(
        &self,
        file: &crate::file::OpenFile,
        pid: Pid,
        done: usize,
        offset: Option<i64>,
    ) -> CallResult {
        if done == 0 {
            return match self.tasks.live(pid) {
                Some(_) => Err(Errno::EIO.into()),
                None => Ok(0),
            };
        }
        if offset.is_none() {
            file.offset.set(file.offset.get() + done as u64);
        }
        Ok(super::count(done))
    }

    /// Asks the runner of `task` for `work` at `addr`, and waits for what came of it.
    pub(super) fn asked(
        &mut self,
        task: TaskId,
        addr: i64,
        work: MailWork,
    ) -> Result<Vec<u8>, Stop> {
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
        let read = self.asked(task, addr, MailWork::Read(len, Reach::Allowed))?;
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
        let written = self.asked(task, addr, MailWork::Write(data.to_vec(), Reach::Allowed))?;
        if written.is_empty() {
            return Err(Errno::EFAULT.into());
        }
        Ok(super::count(written.len()))
    }

    /// The thread to ask for the memory of the process `pid` is a thread of.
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
        Ok(self.memory_host(pid, named))
    }

    /// The thread of `pid` whose runner reaches its memory first: `named` when it is stopped,
    /// else one that is not busy with what must not be cut short.
    pub(super) fn memory_host(&mut self, pid: Pid, named: TaskId) -> TaskId {
        let halted = |task: &TaskId| {
            self.tasks
                .trace
                .tracee(*task)
                .is_some_and(|tracee| tracee.halt.is_some())
        };
        if halted(&named) {
            return named;
        }
        let threads = self
            .tasks
            .get(pid)
            .map_or_else(Vec::new, |process| process.tasks.clone());
        if let Some(task) = threads.iter().find(|task| halted(task)) {
            return *task;
        }
        let sys = self.sys();
        threads
            .iter()
            .copied()
            .find(|task| sys.may_suspend(*task))
            .unwrap_or(named)
    }

    fn get_regs(&self, task: TaskId, set: i64, out: &mut [u8]) -> SysResult {
        let len = match set {
            NT_PRSTATUS => self.general_regs(task, out)?,
            NT_PRFPREG => self.float_regs(task, out)?,
            NT_RISCV_VECTOR => self.vector_regs(task, out)?,
            _ => return Err(Errno::EINVAL),
        };
        Ok(super::count(len))
    }

    /// `struct user_regs_struct`: the program counter has the place of `x0`, which is always 0.
    pub(super) fn general_regs(&self, task: TaskId, out: &mut [u8]) -> Result<usize, Errno> {
        let regs = self.regs(task)?;
        out[..F].copy_from_slice(&regs[..F]);
        out[..8].copy_from_slice(&regs[PC..PC + 8]);
        Ok(F)
    }

    /// `struct __riscv_d_ext_state`.
    pub(super) fn float_regs(&self, task: TaskId, out: &mut [u8]) -> Result<usize, Errno> {
        let regs = self.regs(task)?;
        out[..F].copy_from_slice(&regs[F..PC]);
        out[F..F + 4].copy_from_slice(&regs[FCSR..FCSR + 4]);
        Ok(F + 8)
    }

    /// `struct __riscv_v_regset_state`, of a thread that has used them.
    pub(super) fn vector_regs(&self, task: TaskId, out: &mut [u8]) -> Result<usize, Errno> {
        let regs = self.regs(task)?;
        if regs[VECTORS] != VECTORS_USED {
            return Err(Errno::EINVAL);
        }
        out[..32].copy_from_slice(&regs[VSTART..V]);
        out[32..40].copy_from_slice(&VLENB.to_le_bytes());
        out[40..VECTOR_SET].copy_from_slice(&regs[V..]);
        Ok(VECTOR_SET)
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
            NT_RISCV_VECTOR => {
                let known = data.get(32..40) == Some(&VLENB.to_le_bytes());
                if regs[VECTORS] != VECTORS_USED || !known {
                    return Err(Errno::EINVAL);
                }
                let len = data.len().min(VECTOR_SET) - 40;
                regs[VSTART..V].copy_from_slice(&data[..32]);
                regs[V..V + len].copy_from_slice(&data[40..40 + len]);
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
            if op == SERVED || op == SERVED_INSIDE {
                // What it wrote is only counted.
                let done = usize::try_from(value).unwrap_or(0).min(ANSWER_MAX);
                let data = if state.is_empty() {
                    vec![0; done]
                } else {
                    state[..state.len().min(done)].to_vec()
                };
                self.sys().served(task, data);
            } else if op == DUMPED {
                self.sys().dumped(task, value == 1);
            } else if op == INSIDE {
                // Nothing came of it yet.
            } else if state.len() == REGS {
                self.sys().arrive(task, op, value, state);
            } else {
                return Err(Errno::EINVAL.into());
            }
            self.state.resume = Resume::Asked;
        }
        self.tasks.trace.set_here(task, true);
        let mut say = |addr: u64, len: usize, data: &[u8]| {
            reply[..8].copy_from_slice(&addr.to_le_bytes());
            reply[8..REPLY_HEAD].copy_from_slice(&(len as u64).to_le_bytes());
            reply[REPLY_HEAD..REPLY_HEAD + data.len()].copy_from_slice(data);
        };
        let next = if matches!(op, INSIDE | SERVED_INSIDE) {
            self.sys().advance_mail(task)
        } else {
            self.sys().advance(task)
        };
        if matches!(next, Next::Wait) {
            // The one that writes a core does not wait for ever for the others.
            let dump = self.tasks.dump_of(task).filter(|dump| dump.task == task);
            self.state.deadline = dump.map(|dump| dump.until);
            return Err(Stop::Block(Vec::new()));
        }
        self.tasks.trace.set_here(task, false);
        match next {
            Next::Wait => unreachable!("handled above"),
            Next::Dump => Ok(DUMP),
            // Nobody reads the answer.
            Next::Gone => Ok(GO),
            Next::Read { addr, len, reach } => {
                say(addr, len, &[]);
                Ok(READ | allowed(reach))
            }
            Next::Write { addr, data, reach } => {
                say(addr, data.len(), &data);
                Ok(WRITE | allowed(reach))
            }
            Next::Userfault { request, data } => {
                say(u64::from(request), data.len(), &data);
                Ok(USERFAULT)
            }
            Next::Maps { kind } => {
                say(kind, 0, &[]);
                Ok(MAPS)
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
