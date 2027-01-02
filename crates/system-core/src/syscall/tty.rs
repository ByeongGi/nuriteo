//! Terminals: opening ptys, reads and writes through the line discipline, terminal ioctls, and
//! job control.

use std::cell::RefCell;
use std::rc::Rc;

use super::{CallResult, Cx, Stop, SysResult, count};
use crate::abi::{
    Cloexec, Errno, Fd, IoctlRequest, OpenFlags, Termios, Termios2, Winsize, open, termios as t,
};
use crate::file::pty::{Pty, SlaveRead};
use crate::file::{FileKind, OpenFile};
use crate::task::caps::cap;
use crate::task::settings::Setting;
use crate::task::signal::{Handler, Signal};
use crate::time;
use crate::vfs::{DevNumber, InodeId, PTS_MAJOR};
use crate::wait::{Resume, WaitKey};

/// Major number of `/dev/tty` and `/dev/ptmx` (`TTYAUX_MAJOR`).
const TTYAUX_MAJOR: u32 = 5;
/// `CSIZE | PARENB`, which a pty slave forces to 8 bits without parity.
const PTY_CFLAG_CLEAR: u32 = 0x30 | 0x100;

impl Cx<'_> {
    /// Opens `/dev/ptmx`, `/dev/tty`, or `/dev/pts/N`; `None` for other devices.
    pub(super) fn open_tty(
        &mut self,
        node: InodeId,
        number: DevNumber,
        flags: OpenFlags,
    ) -> Option<Result<FileKind, Errno>> {
        let root = self.cred().can(cap::SYS_ADMIN);
        Some(match (number.major, number.minor) {
            (TTYAUX_MAJOR, 1) => {
                let ids = [self.new_file_id(), self.new_file_id()];
                let pty = self.vfs.console(|| Pty::console(ids, node));
                open_slave(&pty, root).map(|()| slave(pty, node))
            }
            (TTYAUX_MAJOR, 2) => {
                let master = self.new_file_id();
                let slave = self.new_file_id();
                let now = self.now();
                self.vfs
                    .new_pty(&self.fs_cred(), now, |index, inode| {
                        Pty::new(index, master, slave, inode)
                    })
                    .map(|pty| FileKind::PtyMaster(pty, node))
            }
            (TTYAUX_MAJOR, 0) => match self.proc().ctty.clone() {
                Some(pty) => open_slave(&pty, root).map(|()| slave(pty, node)),
                None => Err(Errno::ENXIO),
            },
            (PTS_MAJOR, index) => match self.vfs.pty(index) {
                Some(pty) => open_slave(&pty, root).map(|()| {
                    if !flags.has(open::O_NOCTTY) {
                        self.acquire_ctty(&pty);
                    }
                    slave(pty, node)
                }),
                None => Err(Errno::EIO),
            },
            _ => return None,
        })
    }

    /// `vhangup`: the caller's controlling terminal is hung up. Who has it open finds its end
    /// there; its session has no terminal any more, and one can be made of it again.
    pub(super) fn vhangup(&mut self) -> SysResult {
        if !self.cred().can(cap::SYS_TTY_CONFIG) {
            return Err(Errno::EPERM);
        }
        if let Some(pty) = self.proc().ctty.clone() {
            self.hang_up(&pty);
        }
        Ok(0)
    }

    fn hang_up(&mut self, pty: &Rc<RefCell<Pty>>) {
        let mut inner = pty.borrow_mut();
        inner.hangups += 1;
        inner.flush_input();
        inner.slave_closed = true;
        inner.master_queues.wake_all(self.woken);
        inner.slave_queues.wake_all(self.woken);
        drop(inner);
        self.sys().hangup(pty);
    }

    /// Makes `pty` the controlling terminal of a session leader that has none, as Linux
    /// `tty_open_proc_set_tty`.
    fn acquire_ctty(&mut self, pty: &Rc<RefCell<Pty>>) {
        let me = self.proc();
        if me.sid != self.pid || me.ctty.is_some() || pty.borrow().session.is_some() {
            return;
        }
        self.set_ctty(pty);
    }

    fn set_ctty(&mut self, pty: &Rc<RefCell<Pty>>) {
        let (sid, pgid) = (self.proc().sid, self.proc().pgid);
        let mut inner = pty.borrow_mut();
        inner.session = Some(sid);
        inner.pgrp = Some(pgid);
        drop(inner);
        self.proc_mut().ctty = Some(Rc::clone(pty));
    }

    fn is_ctty(&self, pty: &Rc<RefCell<Pty>>) -> bool {
        self.proc()
            .ctty
            .as_ref()
            .is_some_and(|ctty| Rc::ptr_eq(ctty, pty))
    }

    /// Linux `__tty_check_change`: a background process touching its controlling terminal
    /// gets `signal` sent to its group and waits, unless the signal is blocked or ignored.
    fn check_change(&mut self, pty: &Rc<RefCell<Pty>>, signal: Signal) -> Result<(), Stop> {
        if !self.is_ctty(pty) {
            return Ok(());
        }
        let pgid = self.proc().pgid;
        match pty.borrow().pgrp {
            Some(pgrp) if pgrp != pgid => {}
            _ => return Ok(()),
        }
        let ignored = self.me().mask.has(signal)
            || self.proc().actions.get(signal).handler == Handler::Ignore;
        if ignored {
            return if signal == Signal::TTIN {
                Err(Errno::EIO.into())
            } else {
                Ok(())
            };
        }
        let pid = self.pid;
        if self.sys().orphaned(pid, None) {
            return Err(Errno::EIO.into());
        }
        if !self.state.interrupted {
            self.sys().send_group(pgid, signal);
        }
        Err(Stop::Block(Vec::new()))
    }

    /// `read` and `readv` of a pty end.
    pub(super) fn tty_read(
        &mut self,
        fd: Fd,
        file: &Rc<OpenFile>,
        bufs: &mut [&mut [u8]],
    ) -> CallResult {
        let want: usize = bufs.iter().map(|buf| buf.len()).sum();
        let nonblock = file.flags.get().has(open::O_NONBLOCK);
        let key = match &file.kind {
            FileKind::PtyMaster(pty, _) => {
                let mut inner = pty.borrow_mut();
                if want > 0 && inner.master_readable() {
                    let data = inner.master_read(want);
                    inner.slave_queues.wake_writers(self.woken);
                    super::pipe::scatter(&data, bufs);
                    return Ok(count(data.len()));
                }
                if inner.slave_closed {
                    return Err(Errno::EIO.into());
                }
                WaitKey::Readable(inner.master_queues.id)
            }
            FileKind::PtySlave(pty, _, opened) => {
                if pty.borrow().lost(*opened) {
                    return Ok(0);
                }
                self.check_change(pty, Signal::TTIN)?;
                let key = WaitKey::Readable(pty.borrow().slave_queues.id);
                if let Some(data) = self.slave_read(pty, want)? {
                    // There is room for what was typed and waits.
                    self.type_in(pty, None);
                    super::pipe::scatter(&data, bufs);
                    return Ok(count(data.len()));
                }
                key
            }
            _ => unreachable!("only pty ends reach tty_read"),
        };
        if nonblock {
            return Err(Errno::EAGAIN.into());
        }
        self.pin(fd, file);
        Err(Stop::Block(vec![key]))
    }

    /// What a slave read returns now: data, end of file as empty data, or `None` to wait.
    fn slave_read(&mut self, pty: &Rc<RefCell<Pty>>, want: usize) -> Result<Option<Vec<u8>>, Stop> {
        let mut inner = pty.borrow_mut();
        if inner.canonical() {
            return Ok(match inner.read_line(want) {
                SlaveRead::Data(data) => Some(data),
                SlaveRead::Eof => Some(Vec::new()),
                SlaveRead::Empty => None,
            });
        }
        let (vmin, vtime) = (usize::from(inner.cc(t::VMIN)), inner.cc(t::VTIME));
        let available = inner.raw_available();
        let need = if vmin > 0 { vmin.min(want) } else { 1 };
        if available >= need || (vmin == 0 && vtime == 0) {
            return Ok(Some(inner.read_raw(want)));
        }
        if available > 0 && self.state.interrupted {
            return Ok(Some(inner.read_raw(want)));
        }
        drop(inner);
        if vtime > 0 && (vmin == 0 || available > 0) {
            if available != self.state.seen {
                self.state.seen = available;
                self.state.deadline = None;
            }
            self.deadline(Some(time::from_millis(i32::from(vtime) * 100)));
            if self.expired() {
                return Ok(Some(pty.borrow_mut().read_raw(want)));
            }
        }
        Ok(None)
    }

    /// Passes what was typed, and `byte` after it, through the line discipline, and sends the
    /// signals it raised.
    fn type_in(&mut self, pty: &Rc<RefCell<Pty>>, byte: Option<u8>) {
        let mut signals = Vec::new();
        let mut inner = pty.borrow_mut();
        match byte {
            Some(byte) => {
                inner.master_write(&[byte], &mut signals);
            }
            None => inner.settle(&mut signals),
        }
        inner.slave_queues.wake_readers(self.woken);
        inner.master_queues.wake_all(self.woken);
        let pgrp = inner.pgrp;
        drop(inner);
        if let Some(pgrp) = pgrp {
            for signal in signals {
                self.sys().send_group(pgrp, signal);
            }
        }
    }

    /// Where `/dev/console` prints: on the terminal `TIOCCONS` asked for it, if there is one.
    fn printed_on(&self, pty: Rc<RefCell<Pty>>) -> Rc<RefCell<Pty>> {
        if !pty.borrow().console {
            return pty;
        }
        let other = self.vfs.console_output();
        other.filter(|other| !other.borrow().hung_up).unwrap_or(pty)
    }

    /// `write` and `writev` of a pty end; a blocking write waits until everything is taken.
    pub(super) fn tty_write(&mut self, fd: Fd, file: &Rc<OpenFile>, bufs: &[&[u8]]) -> CallResult {
        let data = bufs.concat();
        let (pty, master) = match &file.kind {
            FileKind::PtyMaster(pty, _) => (Rc::clone(pty), true),
            FileKind::PtySlave(pty, _, opened) if pty.borrow().lost(*opened) => {
                return Err(Errno::EIO.into());
            }
            FileKind::PtySlave(pty, ..) => (self.printed_on(Rc::clone(pty)), false),
            _ => unreachable!("only pty ends reach tty_write"),
        };
        if !master && pty.borrow().termios.c_lflag & t::TOSTOP != 0 {
            self.check_change(&pty, Signal::TTOU)?;
        }
        let mut done = match self.state.resume {
            Resume::Fresh => 0,
            Resume::Written { done } => done,
            Resume::Connecting
            | Resume::Asked
            | Resume::Fenced { .. }
            | Resume::Faulted
            | Resume::Submitted { .. } => {
                unreachable!("ptys never connect")
            }
        };
        let mut signals = Vec::new();
        let mut inner = pty.borrow_mut();
        let taken = if master {
            inner.master_write(&data[done..], &mut signals)
        } else {
            inner.slave_write(&data[done..])
        };
        done += taken;
        if taken > 0 {
            inner.slave_queues.wake_readers(self.woken);
            inner.master_queues.wake_readers(self.woken);
        }
        let key = if master {
            WaitKey::Writable(inner.master_queues.id)
        } else {
            WaitKey::Writable(inner.slave_queues.id)
        };
        let pgrp = inner.pgrp;
        drop(inner);
        if let Some(pgrp) = pgrp {
            for signal in signals {
                self.sys().send_group(pgrp, signal);
            }
        }
        if done < data.len() {
            if file.flags.get().has(open::O_NONBLOCK) {
                return if done == 0 {
                    Err(Errno::EAGAIN.into())
                } else {
                    Ok(count(done))
                };
            }
            self.state.resume = Resume::Written { done };
            self.pin(fd, file);
            return Err(Stop::Block(vec![key]));
        }
        Ok(count(done))
    }

    /// Terminal ioctls on a pty end; master requests act on the slave as Linux `tty_pair_get_tty`.
    pub(super) fn tty_ioctl(
        &mut self,
        file: &Rc<OpenFile>,
        request: IoctlRequest<'_>,
    ) -> CallResult {
        let (pty, master) = match &file.kind {
            FileKind::PtyMaster(pty, _) => (Rc::clone(pty), true),
            FileKind::PtySlave(pty, ..) => (Rc::clone(pty), false),
            _ => unreachable!("only pty ends reach tty_ioctl"),
        };
        if let FileKind::PtySlave(_, _, opened) = &file.kind
            && pty.borrow().lost(*opened)
        {
            return Err(if matches!(request, IoctlRequest::Tiocspgrp(_)) {
                Errno::ENOTTY
            } else {
                Errno::EIO
            }
            .into());
        }
        match request {
            IoctlRequest::Fionread(out) => {
                let inner = pty.borrow();
                let unread = if master {
                    inner.master_unread()
                } else {
                    inner.slave_unread()
                };
                let unread = i32::try_from(unread).expect("pty queues are small");
                out.copy_from_slice(&unread.to_le_bytes());
            }
            IoctlRequest::Tiocoutq(out) => out.copy_from_slice(&0_i32.to_le_bytes()),
            IoctlRequest::Tcgets(out) => pty.borrow().termios.encode(out),
            IoctlRequest::Tcgets2(out) => pty.borrow().termios2().encode(out),
            IoctlRequest::Tcsets(bytes)
            | IoctlRequest::Tcsetsw(bytes)
            | IoctlRequest::Tcsetsf(bytes)
            | IoctlRequest::Tcsets2(bytes)
            | IoctlRequest::Tcsetsw2(bytes)
            | IoctlRequest::Tcsetsf2(bytes) => {
                let flush = matches!(
                    request,
                    IoctlRequest::Tcsetsf(_) | IoctlRequest::Tcsetsf2(_)
                );
                let speeds = matches!(
                    request,
                    IoctlRequest::Tcsets2(_)
                        | IoctlRequest::Tcsetsw2(_)
                        | IoctlRequest::Tcsetsf2(_)
                )
                .then(|| Termios2::decode(bytes))
                .map(|given| (given.c_ispeed, given.c_ospeed));
                self.check_change(&pty, Signal::TTOU)?;
                let mut termios = Termios::decode(bytes);
                termios.c_cflag = (termios.c_cflag & !PTY_CFLAG_CLEAR) | t::CS8 | t::CREAD;
                let mut inner = pty.borrow_mut();
                if flush {
                    inner.flush_input();
                }
                inner.set_termios(termios);
                inner.set_speeds(speeds);
                inner.slave_queues.wake_all(self.woken);
                drop(inner);
                self.type_in(&pty, None);
            }
            IoctlRequest::Tiocgwinsz(out) => pty.borrow().winsize.encode(out),
            IoctlRequest::Tiocswinsz(bytes) => {
                let size = Winsize::decode(bytes);
                let mut inner = pty.borrow_mut();
                if inner.winsize != size {
                    inner.winsize = size;
                    let pgrp = inner.pgrp;
                    drop(inner);
                    if let Some(pgrp) = pgrp {
                        self.sys().send_group(pgrp, Signal::WINCH);
                    }
                }
            }
            IoctlRequest::Tiocgpgrp(out) => {
                if !master && !self.is_ctty(&pty) {
                    return Err(Errno::ENOTTY.into());
                }
                let pgrp = pty.borrow().pgrp.map_or(0, |pgrp| pgrp.as_u32());
                out.copy_from_slice(&self.pid_out(pgrp).to_le_bytes());
            }
            IoctlRequest::Tiocgsid(out) => {
                if !master && !self.is_ctty(&pty) {
                    return Err(Errno::ENOTTY.into());
                }
                let sid = pty.borrow().session.ok_or(Errno::ENOTTY)?;
                out.copy_from_slice(&self.pid_out(sid.as_u32()).to_le_bytes());
            }
            IoctlRequest::Tiocspgrp(bytes) => self.tiocspgrp(&pty, int(bytes))?,
            IoctlRequest::Tiocgptn(out) if master => {
                out.copy_from_slice(&pty.borrow().index.to_le_bytes());
            }
            IoctlRequest::Tiocsptlck(bytes) if master => pty.borrow_mut().locked = int(bytes) != 0,
            IoctlRequest::Tiocgptpeer(flags) if master => return Ok(self.open_peer(&pty, flags)?),
            IoctlRequest::Tiocgptlck(out) if master => {
                let locked = i32::from(pty.borrow().locked);
                out.copy_from_slice(&locked.to_le_bytes());
            }
            IoctlRequest::Tiocpkt(bytes) if master => pty.borrow_mut().set_packet(int(bytes) != 0),
            IoctlRequest::Tiocgpkt(out) if master => {
                let packet = i32::from(pty.borrow().packet);
                out.copy_from_slice(&packet.to_le_bytes());
            }
            IoctlRequest::Tiocsig(number) if master => {
                let asked = [Signal::INT, Signal::QUIT, Signal::TSTP]
                    .into_iter()
                    .find(|signal| i64::from(signal.number()) == number)
                    .ok_or(Errno::EINVAL)?;
                let pgrp = pty.borrow().pgrp;
                if let Some(pgrp) = pgrp {
                    self.sys().send_group(pgrp, asked);
                }
            }
            IoctlRequest::Tiocgptpeer(_) => return Err(Errno::EIO.into()),
            IoctlRequest::Tiocgptn(_)
            | IoctlRequest::Tiocsptlck(_)
            | IoctlRequest::Tiocgptlck(_)
            | IoctlRequest::Tiocpkt(_)
            | IoctlRequest::Tiocgpkt(_)
            | IoctlRequest::Tiocsig(_) => return Err(Errno::ENOTTY.into()),
            // The line discipline is `N_TTY`, and there is no other.
            IoctlRequest::Tiocgetd(out) => out.copy_from_slice(&0_i32.to_le_bytes()),
            IoctlRequest::Tiocsetd(bytes) => {
                self.check_change(&pty, Signal::TTOU)?;
                if int(bytes) != 0 {
                    return Err(Errno::EINVAL.into());
                }
            }
            // Of a master only what it is itself counts, which nothing opens again.
            IoctlRequest::Tiocexcl => pty.borrow_mut().exclusive |= !master,
            IoctlRequest::Tiocnxcl => pty.borrow_mut().exclusive &= master,
            IoctlRequest::Tiocgexcl(out) => {
                let exclusive = i32::from(!master && pty.borrow().exclusive);
                out.copy_from_slice(&exclusive.to_le_bytes());
            }
            IoctlRequest::Tiocgdev(out) => {
                let device = pty.borrow().device().encode();
                out.copy_from_slice(&u32::try_from(device).expect("small").to_le_bytes());
            }
            IoctlRequest::Tiocsti(byte) => self.tiocsti(&pty, byte[0])?,
            IoctlRequest::Tiocvhangup => {
                if !self.cred().can(cap::SYS_ADMIN) {
                    return Err(Errno::EPERM.into());
                }
                self.hang_up(&pty);
            }
            IoctlRequest::Tioccons => self.tioccons(&pty, master)?,
            IoctlRequest::Tiocsctty(_) => self.tiocsctty(&pty, file)?,
            IoctlRequest::Tiocnotty => {
                if !self.is_ctty(&pty) {
                    return Err(Errno::ENOTTY.into());
                }
                let pid = self.pid;
                if self.proc().sid == pid {
                    self.sys().disassociate(pid, false);
                } else {
                    self.proc_mut().ctty = None;
                }
            }
            IoctlRequest::Tcflsh(queue) => {
                self.check_change(&pty, Signal::TTOU)?;
                let mut inner = pty.borrow_mut();
                let (input, output) = match queue {
                    0 => (true, false),
                    1 => (false, true),
                    2 => (true, true),
                    _ => return Err(Errno::EINVAL.into()),
                };
                let (input, output) = if master {
                    (output, input)
                } else {
                    (input, output)
                };
                if input && master {
                    inner.flush_typed();
                } else if input {
                    inner.flush_input();
                }
                if output {
                    inner.flush_output();
                }
                inner.master_queues.wake_all(self.woken);
                inner.slave_queues.wake_all(self.woken);
            }
            // A pty has no line to break, and what is written is with the master at once.
            IoctlRequest::Tcsbrk(_)
            | IoctlRequest::Tcsbrkp(_)
            | IoctlRequest::Tiocsbrk
            | IoctlRequest::Tioccbrk => self.check_change(&pty, Signal::TTOU)?,
            IoctlRequest::Tcxonc(action) => {
                self.check_change(&pty, Signal::TTOU)?;
                let mut inner = pty.borrow_mut();
                match action {
                    // Of the master's own output, which is what is typed, nothing is held.
                    0..=3 if master => {}
                    0 | 1 => inner.hold(action == 0),
                    2 | 3 => inner.send_flow(action == 2),
                    _ => return Err(Errno::EINVAL.into()),
                }
                inner.master_queues.wake_all(self.woken);
                inner.slave_queues.wake_all(self.woken);
            }
            IoctlRequest::Fioqsize(_)
            | IoctlRequest::Fiosetown(_)
            | IoctlRequest::Siocspgrp(_)
            | IoctlRequest::Fiogetown(_)
            | IoctlRequest::Siocgpgrp(_)
            | IoctlRequest::Siocgstamp(_)
            | IoctlRequest::Siocgstampns(_)
            | IoctlRequest::PerfEventIocEnable(_)
            | IoctlRequest::PerfEventIocDisable(_)
            | IoctlRequest::PerfEventIocRefresh(_)
            | IoctlRequest::PerfEventIocReset(_)
            | IoctlRequest::PerfEventIocPeriod(_)
            | IoctlRequest::PerfEventIocSetOutput(_)
            | IoctlRequest::PerfEventIocPauseOutput(_)
            | IoctlRequest::PerfEventIocId(_)
            | IoctlRequest::LoopSetFd(_)
            | IoctlRequest::LoopClrFd
            | IoctlRequest::LoopSetStatus64(_)
            | IoctlRequest::LoopGetStatus64(_)
            | IoctlRequest::LoopConfigure(_)
            | IoctlRequest::LoopCtlGetFree
            | IoctlRequest::LoopChangeFd(_)
            | IoctlRequest::Blkraset(_)
            | IoctlRequest::Blkraget(_)
            | IoctlRequest::LoopSetCapacity
            | IoctlRequest::LoopSetDirectIo(_)
            | IoctlRequest::LoopSetBlockSize(_)
            | IoctlRequest::Blkroset(_)
            | IoctlRequest::Blkflsbuf
            | IoctlRequest::Blkdiscard(_)
            | IoctlRequest::Blkiomin(_)
            | IoctlRequest::Blkioopt(_)
            | IoctlRequest::Blkalignoff(_)
            | IoctlRequest::Blkpbszget(_)
            | IoctlRequest::Blkdiscardzeroes(_)
            | IoctlRequest::Blkrotational(_)
            | IoctlRequest::Blkzeroout(_)
            | IoctlRequest::Blkbszget(_)
            | IoctlRequest::Blkbszset(_)
            | IoctlRequest::Tunsetiff(_)
            | IoctlRequest::Tungetiff(_)
            | IoctlRequest::Tungetfeatures(_)
            | IoctlRequest::Tunsetpersist(_)
            | IoctlRequest::Tunsetowner(_)
            | IoctlRequest::Tunsetgroup(_)
            | IoctlRequest::Tunsetoffload(_)
            | IoctlRequest::Siocsifhwaddr(_)
            | IoctlRequest::Siocaddrt(_)
            | IoctlRequest::Siocdelrt(_)
            | IoctlRequest::Siocsifaddr(_)
            | IoctlRequest::Siocdifaddr(_)
            | IoctlRequest::Blkroget(_)
            | IoctlRequest::NsGetUserns
            | IoctlRequest::NsGetParent
            | IoctlRequest::NsGetNstype
            | IoctlRequest::NsGetOwnerUid(_)
            | IoctlRequest::NsGetMntnsId(_)
            | IoctlRequest::Blkgetsize(_)
            | IoctlRequest::Blksszget(_)
            | IoctlRequest::Blkgetsize64(_)
            | IoctlRequest::Rndgetentcnt(_)
            | IoctlRequest::UserfaultfdIocNew(_)
            | IoctlRequest::FuseDevIocClone(_)
            | IoctlRequest::FsIocGetflags(_)
            | IoctlRequest::FsIocSetflags(_)
            | IoctlRequest::FsIocFsgetxattr(_)
            | IoctlRequest::FsIocFssetxattr(_)
            | IoctlRequest::Other { .. } => {
                return Err(Errno::ENOTTY.into());
            }
            IoctlRequest::Fioclex
            | IoctlRequest::Fionclex
            | IoctlRequest::Fionbio(_)
            | IoctlRequest::Fioasync(_) => {
                unreachable!("ioctl_blocking handles them for every file")
            }
        }
        Ok(0)
    }

    /// `TIOCSTI`: `byte` as if it was typed. Unless `dev.tty.legacy_tiocsti` says otherwise it is
    /// for who may do everything, and then for a process on its own terminal.
    fn tiocsti(&mut self, pty: &Rc<RefCell<Pty>>, byte: u8) -> Result<(), Errno> {
        let root = self.cred().can(cap::SYS_ADMIN);
        if !root && self.setting(Setting::LegacyTiocsti) == 0 {
            return Err(Errno::EIO);
        }
        if !root && !self.is_ctty(pty) {
            return Err(Errno::EPERM);
        }
        self.type_in(pty, Some(byte));
        Ok(())
    }

    /// `TIOCCONS`: what is printed on `/dev/console` comes here, or on the console itself again.
    fn tioccons(&mut self, pty: &Rc<RefCell<Pty>>, master: bool) -> Result<(), Errno> {
        if !self.cred().can(cap::SYS_ADMIN) {
            return Err(Errno::EPERM);
        }
        if master {
            return Err(Errno::ENOTTY);
        }
        if pty.borrow().console {
            self.vfs.print_console_on(None);
        } else if self.vfs.console_output().is_some() {
            return Err(Errno::EBUSY);
        } else {
            self.vfs.print_console_on(Some(pty));
        }
        Ok(())
    }

    /// `TIOCSPGRP` with Linux `tiocspgrp`'s checks.
    fn tiocspgrp(&mut self, pty: &Rc<RefCell<Pty>>, pgrp: i32) -> Result<(), Stop> {
        match self.check_change(pty, Signal::TTOU) {
            Err(Stop::Fail(Errno::EIO)) => return Err(Errno::ENOTTY.into()),
            other => other?,
        }
        if pgrp < 0 {
            return Err(Errno::EINVAL.into());
        }
        let sid = self.proc().sid;
        if !self.is_ctty(pty) || pty.borrow().session != Some(sid) {
            return Err(Errno::ENOTTY.into());
        }
        let pgrp = crate::task::Pid::new(self.pid_in(pgrp.cast_unsigned()));
        let session = self
            .tasks
            .processes()
            .find(|process| process.pgid == pgrp)
            .or_else(|| self.tasks.get(pgrp))
            .map(|process| process.sid)
            .ok_or(Errno::ESRCH)?;
        if session != sid {
            return Err(Errno::EPERM.into());
        }
        pty.borrow_mut().pgrp = Some(pgrp);
        Ok(())
    }

    /// `TIOCSCTTY`: a session leader without a terminal takes this one if it is free.
    fn tiocsctty(&mut self, pty: &Rc<RefCell<Pty>>, file: &OpenFile) -> Result<(), Errno> {
        let me = self.proc();
        if me.sid == self.pid && pty.borrow().session == Some(me.sid) {
            return Ok(());
        }
        if me.sid != self.pid || me.ctty.is_some() {
            return Err(Errno::EPERM);
        }
        if pty.borrow().session.is_some() || !file.access().readable() {
            return Err(Errno::EPERM);
        }
        self.set_ctty(pty);
        Ok(())
    }

    /// `TIOCGPTPEER`: opens the slave from the master without a path lookup.
    fn open_peer(&mut self, pty: &Rc<RefCell<Pty>>, flags: i64) -> SysResult {
        open_slave(pty, self.cred().can(cap::SYS_ADMIN))?;
        let flags = OpenFlags::decode(flags | i64::from(open::O_NOCTTY))?;
        let cloexec = if flags.has(open::O_CLOEXEC) {
            Cloexec::Close
        } else {
            Cloexec::Keep
        };
        let kept = OpenFlags::from_bits(flags.bits() & !OpenFlags::OPEN_ONLY);
        let inode = pty.borrow().slave_inode;
        self.install(slave(Rc::clone(pty), inode), kept, cloexec)
    }
}

fn slave(pty: Rc<RefCell<Pty>>, inode: InodeId) -> FileKind {
    let hangups = pty.borrow().hangups;
    FileKind::PtySlave(pty, inode, hangups)
}

/// Counts a new slave description, refusing a locked or hung-up pty as Linux `pty_open`.
fn open_slave(pty: &Rc<RefCell<Pty>>, root: bool) -> Result<(), Errno> {
    let mut inner = pty.borrow_mut();
    if inner.locked || inner.hung_up {
        return Err(Errno::EIO);
    }
    if inner.exclusive && inner.slaves > 0 && !root {
        return Err(Errno::EBUSY);
    }
    inner.slaves += 1;
    inner.slave_closed = false;
    Ok(())
}

fn int(bytes: &[u8]) -> i32 {
    i32::from_le_bytes(
        bytes
            .try_into()
            .expect("the table sizes this argument as an int"),
    )
}
