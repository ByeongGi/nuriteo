//! Pseudo-terminals: the line discipline, raw reads under `VMIN` and `VTIME`, and job control.
//!
//! Every script opens the first pty, so its slave is `/dev/pts/0` on both sides.

use system_core::abi::{Termios, Winsize, fcntl, ioctl, open, signal as sig, termios as t, wait};

use super::process::{L0, L1, L2, L3, L4, L5, L6, L7, blocked, on, spawn};
use crate::script::{Action, Arg, Call, FileAction, Script, Spawn, TaskLabel, cwd, p, sys};

const SLAVE: &str = "/dev/pts/0";

/// The termios Linux gives a new pty slave, with `lflag` and the `VMIN` and `VTIME` given.
fn termios(lflag: u32, vmin: u8, vtime: u8) -> Arg {
    let mut c_cc = [0; 19];
    for (index, value) in [
        (t::VINTR, 0x03),
        (t::VQUIT, 0x1c),
        (t::VERASE, 0x7f),
        (t::VKILL, 0x15),
        (t::VEOF, 0x04),
        (t::VTIME, vtime),
        (t::VMIN, vmin),
        (t::VSTART, 0x11),
        (t::VSTOP, 0x13),
        (t::VSUSP, 0x1a),
        (t::VREPRINT, 0x12),
        (t::VDISCARD, 0x0f),
        (t::VWERASE, 0x17),
        (t::VLNEXT, 0x16),
    ] {
        c_cc[usize::try_from(index).expect("small index")] = value;
    }
    let mut bytes = vec![0; Termios::SIZE];
    Termios {
        c_iflag: t::ICRNL | t::IXON,
        c_oflag: t::OPOST | t::ONLCR,
        c_cflag: t::B38400 | t::CS8 | t::CREAD,
        c_lflag: lflag,
        c_line: 0,
        c_cc,
    }
    .encode(&mut bytes);
    Arg::In(bytes)
}

/// The default local modes of a pty slave.
const CANONICAL: u32 =
    t::ISIG | t::ICANON | t::ECHO | t::ECHOE | t::ECHOK | t::ECHOCTL | t::ECHOKE | t::IEXTEN;

fn set(fd: Arg, termios: Arg) -> Call {
    sys::ioctl(fd, ioctl::TCSETS, termios)
}

fn out4(fd: Arg, request: u32) -> Call {
    sys::ioctl(fd, request, Arg::Out(4))
}

/// Lets Linux finish moving pty data into `fd`'s line discipline before an observation.
///
/// Only when `fd` has nothing readable yet: `n_tty_poll` (and `n_tty_read`) flush pending work
/// only when no input is available, so a script drains an end before more arrives for it.
///
/// A pty `write` queues its bytes on the other end's flip buffer, and a kernel worker moves them
/// into that end's line discipline after `write` returns; echo and output processing then write
/// to the first end the same way. A read flushes its own end's pending work, but FIONREAD and a
/// zero-timeout poll of another end do not see it, and a read of the master cannot see an echo the
/// slave has not produced yet. `poll` on an end runs that end's pending work (n_tty_poll calls
/// tty_buffer_flush_work), so polling the receiving end first makes the observation see every
/// byte the writes produced, as the virtual kernel's synchronous delivery does.
fn settle(s: &mut Script, task: TaskLabel, fd: &Arg) {
    on(s, task, sys::ppoll(&[(fd.clone(), 1)], Some(0)));
}

fn winsize(rows: u16, cols: u16) -> Arg {
    let mut bytes = vec![0; Winsize::SIZE];
    Winsize {
        ws_row: rows,
        ws_col: cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    }
    .encode(&mut bytes);
    Arg::In(bytes)
}

/// Opens the master without a controlling terminal, non-blocking, and unlocks the slave.
fn open_master(s: &mut Script) -> Arg {
    let master = on(
        s,
        L0,
        sys::openat(
            cwd(),
            p("/dev/ptmx"),
            open::O_RDWR | open::O_NOCTTY | open::O_NONBLOCK,
            0,
        ),
    );
    on(s, L0, out4(master.clone(), ioctl::TIOCGPTN));
    on(
        s,
        L0,
        sys::openat(cwd(), p(SLAVE), open::O_RDWR | open::O_NOCTTY, 0),
    );
    on(
        s,
        L0,
        sys::ioctl(master.clone(), ioctl::TIOCSPTLCK, sys::int_ptr(Arg::Int(0))),
    );
    master
}

pub(super) fn pty_line_discipline(s: &mut Script) {
    let reader = TaskLabel(1);
    let m = open_master(s);
    let sl = on(
        s,
        L0,
        sys::openat(cwd(), p(SLAVE), open::O_RDWR | open::O_NOCTTY, 0),
    );
    on(s, L0, sys::fstat(sl.clone()));
    on(s, L0, sys::fcntl(m.clone(), fcntl::F_GETFL, 0));
    on(s, L0, out4(sl.clone(), ioctl::TIOCGPTN));
    on(
        s,
        L0,
        sys::ioctl(sl.clone(), ioctl::TCGETS, Arg::Out(Termios::SIZE)),
    );
    on(
        s,
        L0,
        sys::ioctl(m.clone(), ioctl::TCGETS, Arg::Out(Termios::SIZE)),
    );
    on(s, L0, out4(sl.clone(), ioctl::TIOCGPGRP));
    on(s, L0, out4(m.clone(), ioctl::TIOCGPGRP));
    on(s, L0, out4(m.clone(), ioctl::TIOCGSID));
    on(s, L0, sys::read_drained(m.clone(), 64));
    on(s, L0, sys::write(m.clone(), b"hello\r"));
    settle(s, L0, &sl);
    on(s, L0, sys::read_drained(m.clone(), 64));
    on(s, L0, out4(sl.clone(), ioctl::FIONREAD));
    on(s, L0, sys::read(sl.clone(), 3));
    on(s, L0, sys::read(sl.clone(), 64));
    on(s, L0, sys::write(m.clone(), b"ab\x7fc\x15xyz\x17w\x12q\n"));
    settle(s, L0, &sl);
    on(s, L0, sys::read_drained(m.clone(), 256));
    on(s, L0, sys::read(sl.clone(), 64));
    on(
        s,
        L0,
        sys::write(m.clone(), b"one two\x17\x7f\x7f\x7f\x7f\x7f\n"),
    );
    settle(s, L0, &sl);
    on(s, L0, sys::read_drained(m.clone(), 256));
    on(s, L0, sys::read(sl.clone(), 64));
    on(s, L0, sys::write(m.clone(), b"\x16\x03z\x16\x7f\n"));
    settle(s, L0, &sl);
    on(s, L0, sys::read_drained(m.clone(), 256));
    on(s, L0, sys::read(sl.clone(), 64));
    on(s, L0, sys::write(m.clone(), b"\x04"));
    on(s, L0, sys::read(sl.clone(), 64));
    on(s, L0, sys::write(m.clone(), b"par\x04"));
    on(s, L0, sys::read(sl.clone(), 64));
    on(s, L0, sys::read_drained(m.clone(), 64));
    on(s, L0, sys::write(sl.clone(), b"out\n\ttab\r"));
    on(s, L0, sys::read_drained(m.clone(), 64));
    on(s, L0, sys::write(m.clone(), b"partial"));
    settle(s, L0, &sl);
    on(s, L0, out4(sl.clone(), ioctl::FIONREAD));
    on(
        s,
        L0,
        sys::fcntl(sl.clone(), fcntl::F_SETFL, i64::from(open::O_NONBLOCK)),
    );
    on(s, L0, sys::read(sl.clone(), 64));
    on(s, L0, sys::fcntl(sl.clone(), fcntl::F_SETFL, 0));
    on(s, L0, set(sl.clone(), termios(t::ISIG, 1, 0)));
    on(s, L0, out4(sl.clone(), ioctl::FIONREAD));
    on(s, L0, sys::read(sl.clone(), 64));
    on(s, L0, sys::read_drained(m.clone(), 64));
    on(s, L0, set(sl.clone(), termios(t::ISIG, 3, 0)));
    blocked(s, reader, sys::read(sl.clone(), 64), 1);
    on(s, L0, sys::write(m.clone(), b"ab"));
    on(s, L0, sys::write(m.clone(), b"c"));
    on(s, L0, sys::write(m.clone(), b"xy"));
    on(s, L0, sys::read(sl.clone(), 2));
    on(s, L0, set(sl.clone(), termios(t::ISIG, 0, 1)));
    on(s, L0, sys::read(sl.clone(), 64));
    on(s, L0, set(sl.clone(), termios(t::ISIG, 0, 0)));
    on(s, L0, sys::read(sl.clone(), 64));
    on(s, L0, sys::write(m.clone(), b"q\r"));
    on(s, L0, sys::read(sl.clone(), 64));
    on(s, L0, set(sl.clone(), termios(t::ISIG, 2, 1)));
    on(s, L0, sys::write(m.clone(), b"z"));
    on(s, L0, sys::read(sl.clone(), 64));
    on(s, L0, set(sl.clone(), termios(t::ISIG | t::ECHO, 1, 0)));
    on(s, L0, sys::write(m.clone(), b"e\rf"));
    settle(s, L0, &sl);
    on(s, L0, sys::read_drained(m.clone(), 64));
    on(s, L0, sys::read(sl.clone(), 64));
    on(s, L0, sys::write(m.clone(), b"junk"));
    settle(s, L0, &sl);
    // The echo of "junk" is still on its way to the master: take it now, while the master holds
    // nothing, so that the observations of "left" below see the master's whole input. A poll
    // flushes an end's pending input only when nothing is readable there yet.
    settle(s, L0, &m);
    on(s, L0, sys::read_drained(m.clone(), 64));
    on(
        s,
        L0,
        sys::ioctl(sl.clone(), ioctl::TCSETSF, termios(CANONICAL, 1, 0)),
    );
    on(s, L0, out4(sl.clone(), ioctl::FIONREAD));
    on(
        s,
        L0,
        sys::ioctl(sl.clone(), ioctl::TCGETS, Arg::Out(Termios::SIZE)),
    );
    on(
        s,
        L0,
        sys::ioctl(m.clone(), ioctl::TIOCSWINSZ, winsize(24, 80)),
    );
    on(
        s,
        L0,
        sys::ioctl(sl.clone(), ioctl::TIOCGWINSZ, Arg::Out(Winsize::SIZE)),
    );
    on(s, L0, sys::write(sl.clone(), b"left"));
    settle(s, L0, &m);
    on(s, L0, out4(m.clone(), ioctl::FIONREAD));
    on(s, L0, sys::ppoll(&[(m.clone(), 1 | 4)], Some(0)));
    on(s, L0, sys::ppoll(&[(sl.clone(), 1 | 4)], Some(0)));
    on(s, L0, sys::close(sl));
    on(s, L0, sys::read_drained(m.clone(), 64));
    on(s, L0, sys::read_drained(m.clone(), 64));
    on(s, L0, sys::ppoll(&[(m.clone(), 1)], Some(0)));
    on(
        s,
        L0,
        sys::openat(cwd(), p(SLAVE), open::O_RDWR | open::O_NOCTTY, 0),
    );
    on(s, L0, sys::read_drained(m.clone(), 64));
    on(s, L0, sys::close(m));
    on(
        s,
        L0,
        sys::openat(cwd(), p(SLAVE), open::O_RDWR | open::O_NOCTTY, 0),
    );
}

pub(super) fn pty_job_control(s: &mut Script) {
    let m = open_master(s);
    let tty = Arg::Int(1);
    spawn(
        s,
        L0,
        Spawn::new(L1)
            .setsid()
            .action(FileAction::Close(m.clone()))
            .action(FileAction::Open {
                fd: tty.clone(),
                path: SLAVE.as_bytes().to_vec(),
                flags: open::O_RDWR,
                mode: 0,
            }),
    );
    on(s, L1, out4(tty.clone(), ioctl::TIOCGSID));
    on(s, L1, out4(tty.clone(), ioctl::TIOCGPGRP));
    on(
        s,
        L1,
        sys::ioctl(tty.clone(), ioctl::TIOCSCTTY, Arg::Int(0)),
    );
    on(s, L0, out4(m.clone(), ioctl::TIOCGPGRP));
    on(s, L0, out4(m.clone(), ioctl::TIOCGSID));
    on(s, L0, sys::ioctl(m.clone(), ioctl::TIOCSCTTY, Arg::Int(0)));
    on(s, L0, sys::openat(cwd(), p("/dev/tty"), open::O_RDWR, 0));
    let own = on(s, L1, sys::openat(cwd(), p("/dev/tty"), open::O_RDWR, 0));
    on(s, L1, sys::fstat(own.clone()));
    on(s, L1, sys::close(own));
    spawn(s, L1, Spawn::new(L2).pgroup(Arg::Int(0)));
    on(s, L2, out4(tty.clone(), ioctl::TIOCGPGRP));
    on(
        s,
        L2,
        sys::ioctl(tty.clone(), ioctl::TIOCSCTTY, Arg::Int(0)),
    );
    blocked(s, L2, sys::read(tty.clone(), 16), 3);
    // A stop by SIGTTIN or SIGTTOU takes effect when Linux next runs the stopped task, so the
    // waits for these stops block until it happened rather than look with WNOHANG.
    on(s, L1, sys::wait4(Arg::Pid(L2), wait::WUNTRACED));
    on(
        s,
        L1,
        sys::ioctl(tty.clone(), ioctl::TIOCSPGRP, sys::int_ptr(Arg::Pid(L2))),
    );
    on(s, L1, sys::kill(Arg::Pid(L2), sig::SIGCONT));
    on(s, L0, sys::write(m.clone(), b"in\n"));
    settle(s, L1, &tty);
    on(
        s,
        L1,
        sys::wait4(Arg::Pid(L2), wait::WCONTINUED | wait::WNOHANG),
    );
    on(s, L0, sys::read_drained(m.clone(), 256));
    on(s, L1, sys::write(tty.clone(), b"bg\n"));
    on(s, L0, sys::read_drained(m.clone(), 256));
    on(
        s,
        L2,
        set(tty.clone(), termios(CANONICAL | t::TOSTOP, 1, 0)),
    );
    on(
        s,
        L1,
        sys::sigaction(sig::SIGTTOU, Some(Action::record(0)), false),
    );
    on(s, L1, sys::write(tty.clone(), b"x"));
    on(s, L1, sys::deliveries());
    on(s, L1, set(tty.clone(), termios(CANONICAL, 1, 0)));
    on(s, L1, sys::deliveries());
    on(
        s,
        L1,
        sys::sigaction(sig::SIGTTOU, Some(Action::IGNORE), false),
    );
    on(s, L1, sys::write(tty.clone(), b"y\n"));
    on(s, L0, sys::read_drained(m.clone(), 256));
    on(
        s,
        L1,
        sys::sigaction(sig::SIGTTIN, Some(Action::IGNORE), false),
    );
    on(s, L1, sys::read(tty.clone(), 8));
    on(
        s,
        L1,
        sys::sigaction(sig::SIGTTIN, Some(Action::record(0)), false),
    );
    on(s, L1, sys::read(tty.clone(), 8));
    on(s, L1, sys::deliveries());
    spawn(s, L1, Spawn::new(L6).pgroup(Arg::Int(0)));
    on(
        s,
        L6,
        sys::sigaction(sig::SIGTTOU, Some(Action::record(0)), false),
    );
    on(s, L6, sys::write(tty.clone(), b"x"));
    on(s, L6, sys::deliveries());
    on(
        s,
        L6,
        sys::sigaction(sig::SIGTTOU, Some(Action::DEFAULT), false),
    );
    blocked(s, L6, sys::write(tty.clone(), b"r\n"), 1);
    on(s, L1, sys::wait4(Arg::Pid(L6), wait::WUNTRACED));
    on(s, L1, sys::kill(Arg::Pid(L6), sig::SIGKILL));
    on(s, L6, sys::getpid());
    on(s, L1, sys::wait4(Arg::Pid(L6), 0));
    spawn(s, L1, Spawn::new(L7).pgroup(Arg::Int(0)));
    on(s, L7, sys::sigaction(sig::SIGTTOU, None, true));
    on(s, L7, set(tty.clone(), termios(CANONICAL, 1, 0)));
    on(
        s,
        L7,
        sys::sigaction(sig::SIGTTOU, Some(Action::DEFAULT), false),
    );
    blocked(s, L7, set(tty.clone(), termios(CANONICAL, 1, 0)), 1);
    on(s, L1, sys::wait4(Arg::Pid(L7), wait::WUNTRACED));
    on(s, L1, sys::kill(Arg::Pid(L7), sig::SIGKILL));
    on(s, L1, sys::wait4(Arg::Pid(L7), 0));
    for (signal, byte) in [
        (sig::SIGINT, b"\x03"),
        (sig::SIGQUIT, b"\x1c"),
        (sig::SIGTSTP, b"\x1a"),
    ] {
        on(
            s,
            L2,
            sys::sigaction(signal, Some(Action::record(0)), false),
        );
        on(s, L0, sys::write(m.clone(), byte));
        settle(s, L1, &tty);
        on(s, L2, sys::deliveries());
        on(s, L0, sys::read_drained(m.clone(), 256));
    }
    on(s, L0, sys::write(m.clone(), b"keep"));
    // Take the echo of "keep" before ^C: SIGINT flushes the master's pending input (pty
    // flush_buffer), so an echo still on its way would be dropped or not by timing alone.
    settle(s, L1, &tty);
    on(s, L0, sys::read_drained(m.clone(), 256));
    on(
        s,
        L2,
        sys::sigaction(sig::SIGINT, Some(Action::DEFAULT), false),
    );
    on(s, L0, sys::write(m.clone(), b"\x03"));
    on(s, L1, sys::wait4(Arg::Pid(L2), 0));
    settle(s, L1, &tty);
    on(s, L0, sys::read_drained(m.clone(), 256));
    on(
        s,
        L1,
        sys::ioctl(tty.clone(), ioctl::TIOCSPGRP, sys::int_ptr(Arg::Pid(L2))),
    );
    on(
        s,
        L1,
        sys::ioctl(tty.clone(), ioctl::TIOCSPGRP, sys::int_ptr(Arg::Pid(L0))),
    );
    on(
        s,
        L1,
        sys::ioctl(tty.clone(), ioctl::TIOCSPGRP, sys::int_ptr(Arg::Int(-1))),
    );
    on(
        s,
        L1,
        sys::ioctl(tty.clone(), ioctl::TIOCSPGRP, sys::int_ptr(Arg::Pid(L1))),
    );
    on(s, L1, out4(tty.clone(), ioctl::TIOCGPGRP));
    on(
        s,
        L1,
        sys::sigaction(sig::SIGWINCH, Some(Action::record(0)), false),
    );
    on(
        s,
        L0,
        sys::ioctl(m.clone(), ioctl::TIOCSWINSZ, winsize(24, 80)),
    );
    on(s, L1, sys::deliveries());
    on(
        s,
        L0,
        sys::ioctl(m.clone(), ioctl::TIOCSWINSZ, winsize(24, 80)),
    );
    on(s, L1, sys::deliveries());
    spawn(s, L1, Spawn::new(L3).pgroup(Arg::Int(0)));
    spawn(s, L3, Spawn::new(L4));
    on(s, L3, sys::exit_group(0));
    on(s, L1, sys::wait4(Arg::Pid(L3), 0));
    on(s, L4, sys::read(tty.clone(), 8));
    on(s, L4, sys::write(tty.clone(), b"o\n"));
    on(s, L4, sys::exit_group(0));
    on(s, L0, sys::read_drained(m.clone(), 256));
    on(
        s,
        L1,
        sys::sigaction(sig::SIGHUP, Some(Action::record(0)), false),
    );
    on(s, L1, sys::ioctl(tty.clone(), ioctl::TIOCNOTTY, Arg::Null));
    on(s, L1, sys::deliveries());
    on(s, L1, out4(tty.clone(), ioctl::TIOCGPGRP));
    on(s, L1, sys::openat(cwd(), p("/dev/tty"), open::O_RDWR, 0));
    on(s, L1, sys::ioctl(tty.clone(), ioctl::TIOCNOTTY, Arg::Null));
    on(s, L0, out4(m.clone(), ioctl::TIOCGSID));
    on(s, L0, out4(m.clone(), ioctl::TIOCGPGRP));
    spawn(
        s,
        L0,
        Spawn::new(L5)
            .setsid()
            .action(FileAction::Close(m.clone()))
            .action(FileAction::Open {
                fd: Arg::Int(0),
                path: SLAVE.as_bytes().to_vec(),
                flags: open::O_RDWR,
                mode: 0,
            }),
    );
    on(s, L5, out4(Arg::Int(0), ioctl::TIOCGSID));
    on(
        s,
        L5,
        sys::sigaction(sig::SIGHUP, Some(Action::record(0)), false),
    );
    on(s, L0, sys::close(m));
    on(s, L5, sys::deliveries());
    on(s, L5, sys::read(Arg::Int(0), 8));
    on(s, L5, sys::write(Arg::Int(0), b"x"));
    on(s, L5, out4(Arg::Int(0), ioctl::TIOCGPGRP));
    on(
        s,
        L5,
        sys::ioctl(Arg::Int(0), ioctl::TCGETS, Arg::Out(Termios::SIZE)),
    );
    on(s, L5, sys::openat(cwd(), p("/dev/tty"), open::O_RDWR, 0));
    on(s, L1, sys::read(tty.clone(), 8));
    on(s, L1, sys::write(tty.clone(), b"x"));
    on(
        s,
        L0,
        sys::openat(cwd(), p(SLAVE), open::O_RDWR | open::O_NOCTTY, 0),
    );
    on(s, L5, sys::exit_group(0));
    on(s, L1, sys::exit_group(0));
    on(s, L0, sys::wait4(Arg::Pid(L5), 0));
    on(s, L0, sys::wait4(Arg::Pid(L1), 0));
}

pub(super) fn pty_session_hangup(s: &mut Script) {
    let m = open_master(s);
    spawn(
        s,
        L0,
        Spawn::new(L1)
            .setsid()
            .action(FileAction::Close(m.clone()))
            .action(FileAction::Open {
                fd: Arg::Int(0),
                path: SLAVE.as_bytes().to_vec(),
                flags: open::O_RDWR,
                mode: 0,
            }),
    );
    spawn(s, L1, Spawn::new(L2));
    on(s, L2, out4(Arg::Int(0), ioctl::TIOCGSID));
    on(s, L1, sys::exit_group(0));
    on(s, L0, sys::wait4(Arg::Pid(L1), 0));
    on(s, L2, out4(Arg::Int(0), ioctl::TIOCGSID));
    on(s, L2, sys::read(Arg::Int(0), 8));
    on(s, L2, sys::openat(cwd(), p("/dev/tty"), open::O_RDWR, 0));
    on(s, L0, out4(m.clone(), ioctl::TIOCGSID));
    on(s, L2, sys::exit_group(0));
    spawn(
        s,
        L0,
        Spawn::new(L3)
            .setsid()
            .action(FileAction::Close(m.clone()))
            .action(FileAction::Open {
                fd: Arg::Int(0),
                path: SLAVE.as_bytes().to_vec(),
                flags: open::O_RDWR | open::O_NOCTTY,
                mode: 0,
            }),
    );
    on(s, L3, out4(Arg::Int(0), ioctl::TIOCGSID));
    on(
        s,
        L3,
        sys::ioctl(Arg::Int(0), ioctl::TIOCSCTTY, Arg::Int(0)),
    );
    on(s, L3, out4(Arg::Int(0), ioctl::TIOCGSID));
    on(s, L0, sys::close(m));
    on(s, L3, sys::getpid());
    on(s, L0, sys::wait4(Arg::Pid(L3), 0));
}

/// Who a hangup signals: the session leader at once; when it exits, the group that was in the
/// foreground at the hangup, and each group it orphans that has a stopped member, each with
/// SIGHUP and SIGCONT. A running background group is left alone.
pub(super) fn pty_hangup_jobs(s: &mut Script) {
    let m = open_master(s);
    spawn(
        s,
        L0,
        Spawn::new(L1)
            .setsid()
            .action(FileAction::Close(m.clone()))
            .action(FileAction::Open {
                fd: Arg::Int(0),
                path: SLAVE.as_bytes().to_vec(),
                flags: open::O_RDWR,
                mode: 0,
            }),
    );
    for (job, label) in [L2, L3, L4].into_iter().enumerate() {
        spawn(s, L1, Spawn::new(label).pgroup(Arg::Int(0)));
        for signal in [sig::SIGHUP, sig::SIGCONT] {
            on(
                s,
                label,
                sys::sigaction(signal, Some(Action::record(0)), false),
            );
        }
        if job == 0 {
            on(
                s,
                L1,
                sys::ioctl(Arg::Int(0), ioctl::TIOCSPGRP, sys::int_ptr(Arg::Pid(label))),
            );
        }
    }
    on(s, L1, sys::kill(Arg::Pid(L4), sig::SIGSTOP));
    on(s, L1, sys::wait4(Arg::Pid(L4), wait::WUNTRACED));
    for signal in [sig::SIGHUP, sig::SIGCONT] {
        on(
            s,
            L1,
            sys::sigaction(signal, Some(Action::record(0)), false),
        );
    }
    on(s, L0, sys::close(m));
    on(s, L1, sys::deliveries());
    on(s, L2, sys::deliveries());
    on(s, L2, out4(Arg::Int(0), ioctl::TIOCGPGRP));
    on(s, L1, sys::exit_group(0));
    on(s, L0, sys::wait4(Arg::Pid(L1), 0));
    on(s, L2, sys::deliveries());
    on(s, L3, sys::deliveries());
    on(s, L4, sys::deliveries());
    on(s, L4, sys::read(Arg::Int(0), 8));
    on(s, L3, sys::write(Arg::Int(0), b"x"));
    for label in [L2, L3, L4] {
        on(s, label, sys::exit_group(0));
    }
}
