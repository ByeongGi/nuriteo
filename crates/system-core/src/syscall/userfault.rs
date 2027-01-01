//! `userfaultfd` and what its `ioctl` requests do in the kernel. The runner puts the pages in
//! place and takes away what the program may do with them (elf/userfault.ts).

use std::cell::RefCell;
use std::rc::Rc;

use super::{CallResult, Cx, Stop, SysResult};
use crate::abi::{
    Cloexec, Errno, Fd, NuriteoUserfaultArgs, NuriteoUserfaultWaitArgs, OpenFlags, open,
};
use crate::file::userfault::{MESSAGE, UserFault, feature};
use crate::file::{FileKind, OpenFile};
use crate::task::caps::cap;
use crate::task::settings::Setting;
use crate::wait::{Resume, WaitKey};

const UFFD_USER_MODE_ONLY: u32 = 1;

/// What `nuriteo_userfault` does.
const API: u32 = 0;
const REGISTER: u32 = 1;
const UNREGISTER: u32 = 2;
const CHECK: u32 = 3;
const WAKE: u32 = 4;
/// Every userfaultfd of the process.
const ALL: i32 = -1;

/// What `nuriteo_userfault_wait` says of an access.
const AGAIN: i64 = 0;
const UNWATCHED: i64 = 1;
const SIGBUS: i64 = 2;

impl Cx<'_> {
    pub(super) fn userfaultfd(&mut self, flags: i32) -> SysResult {
        let only = flags.cast_unsigned() & UFFD_USER_MODE_ONLY != 0;
        if !only
            && self.setting(Setting::UnprivilegedUserfaultfd) == 0
            && !self.cred().can(cap::SYS_PTRACE)
        {
            return Err(Errno::EPERM);
        }
        self.new_userfault(flags)
    }

    /// What `/dev/userfaultfd` gives whoever could open it, too.
    pub(super) fn new_userfault(&mut self, flags: i32) -> SysResult {
        let flags = flags.cast_unsigned();
        if flags & !(open::O_CLOEXEC | open::O_NONBLOCK | UFFD_USER_MODE_ONLY) != 0 {
            return Err(Errno::EINVAL);
        }
        let file = UserFault::new(
            self.new_file_id(),
            self.pid,
            flags & UFFD_USER_MODE_ONLY != 0,
            flags & open::O_NONBLOCK != 0,
        );
        let file = Rc::new(RefCell::new(file));
        self.proc_mut().watched.add(&file);
        let cloexec = if flags & open::O_CLOEXEC != 0 {
            Cloexec::Close
        } else {
            Cloexec::Keep
        };
        self.install(
            FileKind::UserFault(file),
            OpenFlags::from_bits(open::O_RDWR | (flags & open::O_NONBLOCK)),
            cloexec,
        )
    }

    pub(super) fn userfault(&mut self, a: &NuriteoUserfaultArgs) -> SysResult {
        let start = a.start.cast_unsigned();
        let end = start
            .checked_add(a.length.cast_unsigned())
            .ok_or(Errno::EINVAL)?;
        let arg = a.arg.cast_unsigned();
        if a.fd == ALL {
            if a.op != UNREGISTER {
                return Err(Errno::EBADF);
            }
            let files: Vec<_> = self.proc().watched.files().collect();
            for file in files {
                file.borrow_mut().forget(start, end);
                self.wake_faults(&file, start, end);
            }
            return Ok(0);
        }
        let fd = Fd::new(u32::try_from(a.fd).map_err(|_| Errno::EBADF)?);
        let open = self.file(fd)?;
        let FileKind::UserFault(file) = &open.kind else {
            return Err(Errno::ENOTTY);
        };
        if a.op == API {
            let mut file = file.borrow_mut();
            if arg & !feature::ALL != 0 || file.features.is_some() {
                return Err(Errno::EINVAL);
            }
            file.features = Some(arg);
            return Ok(feature::ALL.cast_signed());
        }
        if file.borrow().features.is_none() {
            return Err(Errno::EINVAL);
        }
        if file.borrow().owner != Some(self.pid) {
            return Err(Errno::ESRCH);
        }
        match a.op {
            REGISTER => {
                let others = self.proc().watched.files();
                let taken = others
                    .filter(|other| !Rc::ptr_eq(other, file))
                    .any(|other| other.borrow().meets(start, end));
                if taken {
                    return Err(Errno::EBUSY);
                }
                file.borrow_mut().register(start, end, arg);
            }
            UNREGISTER => {
                file.borrow_mut().forget(start, end);
                self.wake_faults(file, start, end);
            }
            CHECK => {
                if !file.borrow().covers(start, end, arg) {
                    return Err(Errno::ENOENT);
                }
            }
            WAKE => {
                let watched = &mut self.proc_mut().watched;
                watched.put = watched.put.max(arg);
                self.wake_faults(file, start, end);
            }
            _ => return Err(Errno::EINVAL),
        }
        Ok(0)
    }

    fn wake_faults(&mut self, file: &RefCell<UserFault>, start: u64, end: u64) {
        let tasks = file.borrow_mut().wake(start, end);
        self.woken.extend(tasks.into_iter().map(WaitKey::Fault));
    }

    pub(super) fn userfault_wait(&mut self, a: &NuriteoUserfaultWaitArgs) -> CallResult {
        let addr = a.addr.cast_unsigned();
        let watched = &self.proc().watched;
        let Some(file) = watched.at(addr) else {
            return Ok(UNWATCHED);
        };
        let waits = self.state.resume == Resume::Faulted;
        // The runner looked at the page before it asked, and it may have been put there since.
        if !waits && watched.put > a.seen.cast_unsigned() {
            return Ok(AGAIN);
        }
        let mut of = file.borrow_mut();
        if of.has(feature::SIGBUS) || a.inside != 0 && of.user_only {
            return Ok(SIGBUS);
        }
        if waits && !of.awaits(self.task) {
            return Ok(AGAIN);
        }
        if self.state.interrupted {
            of.drop_fault(self.task);
            return Err(Errno::EINTR.into());
        }
        if !waits {
            of.add_fault(self.task, addr, a.flags);
            of.queues.wake_readers(self.woken);
            self.state.resume = Resume::Faulted;
        }
        Err(Stop::Block(vec![WaitKey::Fault(self.task)]))
    }

    pub(super) fn userfault_read(
        &mut self,
        fd: Fd,
        file: &Rc<OpenFile>,
        faults: &RefCell<UserFault>,
        bufs: &mut [&mut [u8]],
    ) -> CallResult {
        let mut faults = faults.borrow_mut();
        let room = bufs.iter().map(|buf| buf.len()).sum::<usize>() / MESSAGE;
        if faults.features.is_none() || room == 0 {
            return Err(Errno::EINVAL.into());
        }
        let named = |task: crate::task::TaskId| {
            u32::try_from(self.pid_ret(i64::from(task.as_u32()))).unwrap_or(0)
        };
        let mut told = Vec::new();
        while told.len() < room * MESSAGE
            && let Some(message) = faults.next(named)
        {
            told.extend_from_slice(&message);
        }
        if told.is_empty() {
            if file.flags.get().has(open::O_NONBLOCK) {
                return Err(Errno::EAGAIN.into());
            }
            let key = WaitKey::Readable(faults.queues.id);
            drop(faults);
            self.pin(fd, file);
            return Err(Stop::Block(vec![key]));
        }
        super::pipe::scatter(&told, bufs);
        Ok(super::count(told.len()))
    }
}
