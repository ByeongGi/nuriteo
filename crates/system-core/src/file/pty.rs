//! Pseudo-terminals: the master and slave ends and the slave's line discipline.
//!
//! Input written to the master passes through the `n_tty` rules: input mapping, signal
//! characters, canonical line editing with echo, and raw input under `VMIN` and `VTIME`. Output
//! the slave writes passes through `OPOST` and reaches the master. What is echoed goes the same
//! way, and waits while `VSTOP` holds the output up.

use std::collections::VecDeque;

use crate::abi::{Termios, Termios2, Winsize, epoll, termios as t};
use crate::task::Pid;
use crate::task::signal::Signal;
use crate::vfs::{DevNumber, InodeId, PTS_MAJOR};
use crate::wait::{FileId, Queues};

/// Linux `N_TTY_BUF_SIZE`: of a line longer than this the last byte is replaced by each that
/// comes, and other input waits until some was read.
const LINE_LIMIT: usize = 4096;
/// The 64 KiB flip buffer Linux keeps per port, before the line discipline's own.
const FLIP_LIMIT: usize = 65_536;
/// Bytes of output a pty holds before writers wait.
const QUEUE_LIMIT: usize = FLIP_LIMIT + LINE_LIMIT;
/// `XTABS`, which is also the mask of the delays of a tab.
const XTABS: u32 = 0x1800;
const DEL: u8 = 0x7f;
/// The bits of a speed in `c_cflag`; those of the input's are `IBSHIFT` higher.
const CBAUD: u32 = 0x100f;
const IBSHIFT: u32 = 16;
/// A speed that `c_ispeed` or `c_ospeed` gives, and not a number of the table.
const BOTHER: u32 = 0x1000;
/// The speeds by their `CBAUD` bits: those with the highest one follow the others.
const SPEEDS: [u32; 32] = [
    0, 50, 75, 110, 134, 150, 200, 300, 600, 1200, 1800, 2400, 4800, 9600, 19200, 38400, 0, 57600,
    115_200, 230_400, 460_800, 500_000, 576_000, 921_600, 1_000_000, 1_152_000, 1_500_000,
    2_000_000, 2_500_000, 3_000_000, 3_500_000, 4_000_000,
];

/// A line of canonical input with its terminator. `VEOF` ends one without, which a read does
/// not tell but for an empty line, the end of the file.
#[derive(Debug)]
struct Line {
    bytes: VecDeque<u8>,
    eof: bool,
}

/// What is to be echoed, as `n_tty` keeps it until the output takes it.
#[derive(Debug, Clone, Copy)]
enum Echo {
    /// A byte through `OPOST`.
    Byte(u8),
    /// A control character, as `^X`.
    Control(u8),
    /// The place the line being typed starts at is the one the output is at.
    Start,
    /// Back over a byte that took no column: the rest of a character in UTF-8.
    Back,
    /// Over a tab, which came so many columns after another tab, or after the start of the line.
    Tab { columns: u32, after_tab: bool },
}

/// What a slave read found.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum SlaveRead {
    Data(Vec<u8>),
    /// End of file: a `VEOF` on an empty line, or a hung-up terminal.
    Eof,
    /// Nothing to read yet.
    Empty,
}

#[derive(Debug)]
pub(crate) struct Pty {
    pub(crate) index: u32,
    /// Readable: output for the master; writable: room for master input.
    pub(crate) master_queues: Queues,
    /// Readable: input for the slave; writable: room for slave output.
    pub(crate) slave_queues: Queues,
    pub(crate) termios: Termios,
    /// `c_ispeed` and `c_ospeed`: nothing here goes by them, and `TCGETS2` tells them.
    speeds: (u32, u32),
    pub(crate) winsize: Winsize,
    /// `TIOCSPTLCK`: the slave cannot be opened while set; a new pty starts locked.
    pub(crate) locked: bool,
    /// The `/dev/pts/N` inode of the slave.
    pub(crate) slave_inode: InodeId,
    pub(crate) masters: u32,
    pub(crate) slaves: u32,
    /// Every slave closed after one was opened: master reads fail with `EIO` once drained.
    pub(crate) slave_closed: bool,
    /// The master closed: slave descriptions read end of file and fail writes with `EIO`.
    pub(crate) hung_up: bool,
    /// How often `vhangup` hung the slave up: what was opened before is as after `hung_up`,
    /// and what is opened after is a terminal again.
    pub(crate) hangups: u32,
    pub(crate) session: Option<Pid>,
    pub(crate) pgrp: Option<Pid>,
    /// `/dev/console`, which has no master: what it prints is for nobody.
    pub(crate) console: bool,
    /// `TIOCPKT`: each read of the master begins with what it is.
    pub(crate) packet: bool,
    /// The `TIOCPKT_*` bits the master has yet to read.
    status: u8,
    /// `TIOCEXCL`: only root opens the slave again.
    pub(crate) exclusive: bool,
    /// Output waits: `VSTOP` was typed, or `tcflow` said so, which only `tcflow` ends.
    stopped: bool,
    held: bool,
    /// What was typed and is not through the line discipline, which is full.
    typed: VecDeque<u8>,
    lines: VecDeque<Line>,
    edit: Vec<u8>,
    raw: VecDeque<u8>,
    literal_next: bool,
    /// Between the `\` and the `/` that `ECHOPRT` shows what was erased in.
    erasing: bool,
    echoes: VecDeque<Echo>,
    /// Where the output is on its line, and where the line being typed began.
    column: u32,
    start: u32,
    output: VecDeque<u8>,
}

impl Pty {
    pub(crate) fn new(index: u32, master: FileId, slave: FileId, slave_inode: InodeId) -> Self {
        Self {
            index,
            master_queues: Queues::new(master),
            slave_queues: Queues::new(slave),
            termios: std_termios(),
            speeds: (38400, 38400),
            winsize: Winsize::default(),
            locked: true,
            slave_inode,
            masters: 1,
            slaves: 0,
            slave_closed: false,
            hung_up: false,
            hangups: 0,
            session: None,
            pgrp: None,
            console: false,
            packet: false,
            status: 0,
            exclusive: false,
            stopped: false,
            held: false,
            typed: VecDeque::new(),
            lines: VecDeque::new(),
            edit: Vec::new(),
            raw: VecDeque::new(),
            literal_next: false,
            erasing: false,
            echoes: VecDeque::new(),
            column: 0,
            start: 0,
            output: VecDeque::new(),
        }
    }

    /// `/dev/console` of a machine without one, as Linux has with its `ttynull`: a terminal on
    /// which nothing is typed and whose output goes nowhere.
    pub(crate) fn console([master, slave]: [FileId; 2], inode: InodeId) -> Self {
        Self {
            locked: false,
            console: true,
            ..Self::new(0, master, slave, inode)
        }
    }

    /// The device the slave is.
    pub(crate) fn device(&self) -> DevNumber {
        if self.console {
            return DevNumber { major: 5, minor: 1 };
        }
        DevNumber {
            major: PTS_MAJOR,
            minor: self.index,
        }
    }

    fn lflag(&self, flag: u32) -> bool {
        self.termios.c_lflag & flag != 0
    }

    fn iflag(&self, flag: u32) -> bool {
        self.termios.c_iflag & flag != 0
    }

    fn oflag(&self, flag: u32) -> bool {
        self.termios.c_oflag & flag != 0
    }

    /// Whether input is read by lines: with `EXTPROC` the other side edits them.
    pub(crate) fn canonical(&self) -> bool {
        self.lflag(t::ICANON) && !self.lflag(t::EXTPROC)
    }

    /// Whether `byte` is the control character at `index`; 0 disables a character.
    fn is(&self, byte: u8, index: u32) -> bool {
        let cc = self.termios.c_cc[usize::try_from(index).expect("small index")];
        cc != 0 && cc == byte
    }

    pub(crate) fn cc(&self, index: u32) -> u8 {
        self.termios.c_cc[usize::try_from(index).expect("small index")]
    }

    /// Readiness of the master as epoll bits.
    pub(crate) fn master_poll(&self) -> u32 {
        let mut events = 0;
        if !self.output.is_empty() {
            events |= epoll::EPOLLIN | epoll::EPOLLRDNORM;
        }
        if self.packet && self.status != 0 {
            events |= epoll::EPOLLIN | epoll::EPOLLRDNORM | epoll::EPOLLPRI;
        }
        if self.slave_closed {
            events |= epoll::EPOLLHUP;
        }
        if self.input_room() > 0 {
            events |= epoll::EPOLLOUT | epoll::EPOLLWRNORM;
        }
        events
    }

    /// Whether a slave opened after `opened` hangups has no terminal any more.
    pub(crate) fn lost(&self, opened: u32) -> bool {
        self.hung_up || self.hangups != opened
    }

    /// Readiness of the slave as epoll bits; `VMIN` counts when `VTIME` is 0, as in `n_tty_poll`.
    pub(crate) fn slave_poll(&self, opened: u32) -> u32 {
        if self.lost(opened) {
            return epoll::EPOLLIN
                | epoll::EPOLLOUT
                | epoll::EPOLLERR
                | epoll::EPOLLHUP
                | epoll::EPOLLRDNORM
                | epoll::EPOLLWRNORM;
        }
        let mut events = 0;
        let need = if self.cc(t::VTIME) == 0 && self.cc(t::VMIN) > 0 {
            usize::from(self.cc(t::VMIN))
        } else {
            1
        };
        let readable = if self.canonical() {
            !self.lines.is_empty()
        } else {
            self.raw.len() >= need
        };
        if readable {
            events |= epoll::EPOLLIN | epoll::EPOLLRDNORM;
        }
        if !self.stopped && self.output.len() < QUEUE_LIMIT {
            events |= epoll::EPOLLOUT | epoll::EPOLLWRNORM;
        }
        events
    }

    fn input_room(&self) -> usize {
        FLIP_LIMIT.saturating_sub(self.typed.len())
    }

    /// Bytes the line discipline holds, of which each end of a file is one.
    fn held_input(&self) -> usize {
        let lines = self
            .lines
            .iter()
            .map(|line| line.bytes.len() + usize::from(line.eof));
        lines.sum::<usize>() + self.edit.len() + self.raw.len()
    }

    /// Bytes a slave `FIONREAD` reports: complete lines in canonical mode, else all input.
    pub(crate) fn slave_unread(&self) -> usize {
        if self.canonical() {
            self.lines.iter().map(|line| line.bytes.len()).sum()
        } else {
            self.raw.len()
        }
    }

    /// Bytes waiting for the master.
    pub(crate) fn master_unread(&self) -> usize {
        self.output.len()
    }

    /// Raw input available to a non-canonical read.
    pub(crate) fn raw_available(&self) -> usize {
        self.raw.len()
    }

    /// Input from the master; returns the bytes taken and the signals the input raised.
    pub(crate) fn master_write(&mut self, data: &[u8], signals: &mut Vec<Signal>) -> usize {
        let taken = data.len().min(self.input_room());
        self.typed.extend(&data[..taken]);
        self.settle(signals);
        taken
    }

    /// Passes what was typed through the line discipline as far as it has room: again once a
    /// read made some.
    pub(crate) fn settle(&mut self, signals: &mut Vec<Signal>) {
        while !self.typed.is_empty() {
            let held = self.held_input();
            if held + 1 >= LINE_LIMIT {
                // A line too long to end goes on, and each byte takes the place of the last.
                if !self.canonical() || !self.lines.is_empty() {
                    break;
                }
                if held >= LINE_LIMIT {
                    self.edit.pop();
                }
            }
            let byte = self.typed.pop_front().expect("there is one");
            self.receive(byte, signals);
        }
        self.show();
    }

    /// Output from the slave through `OPOST`; returns the bytes taken.
    pub(crate) fn slave_write(&mut self, data: &[u8]) -> usize {
        self.show();
        let mut taken = 0;
        for &byte in data {
            if self.stopped || self.output.len() >= QUEUE_LIMIT {
                break;
            }
            self.post(byte);
            taken += 1;
        }
        if self.console {
            self.output.clear();
        }
        taken
    }

    /// What a read of the master returns now; the caller looked that there is something.
    pub(crate) fn master_read(&mut self, want: usize) -> Vec<u8> {
        let mut data = Vec::new();
        if self.packet {
            let status = std::mem::take(&mut self.status);
            data.push(status);
            if status != 0 {
                return data;
            }
        }
        let n = want.saturating_sub(data.len()).min(self.output.len());
        data.extend(self.output.drain(..n));
        self.show();
        data
    }

    /// Whether a read of the master has something to return.
    pub(crate) fn master_readable(&self) -> bool {
        !self.output.is_empty() || (self.packet && self.status != 0)
    }

    /// Tells the master, in packet mode, of what happened: `set` of the `TIOCPKT_*` bits, which
    /// takes `clear` back.
    fn tell(&mut self, set: u8, clear: u8) {
        if self.packet {
            self.status = (self.status & !clear) | set;
        }
    }

    /// `TIOCPKT`.
    pub(crate) fn set_packet(&mut self, on: bool) {
        if on && !self.packet {
            self.status = 0;
        }
        self.packet = on;
    }

    fn stop(&mut self) {
        if !self.stopped {
            self.stopped = true;
            self.tell(packet::STOP, packet::START);
        }
    }

    fn start(&mut self) {
        if self.stopped && !self.held {
            self.stopped = false;
            self.tell(packet::START, packet::STOP);
            self.show();
        }
    }

    /// `tcflow` with `TCOOFF` and `TCOON`.
    pub(crate) fn hold(&mut self, on: bool) {
        if on {
            self.stop();
            self.held = true;
        } else if self.held {
            self.held = false;
            self.start();
        }
    }

    /// `tcflow` with `TCIOFF` and `TCION`: the other side is sent the character that stops it,
    /// or the one that lets it go on, whether this side is stopped or not.
    pub(crate) fn send_flow(&mut self, stop: bool) {
        let byte = self.cc(if stop { t::VSTOP } else { t::VSTART });
        if byte != 0 && self.output.len() < QUEUE_LIMIT {
            self.output.push_back(byte);
        }
    }

    /// A canonical read: at most one line.
    pub(crate) fn read_line(&mut self, want: usize) -> SlaveRead {
        if self.hung_up {
            return SlaveRead::Eof;
        }
        let Some(line) = self.lines.front_mut() else {
            return SlaveRead::Empty;
        };
        if line.bytes.is_empty() {
            self.lines.pop_front();
            return SlaveRead::Eof;
        }
        let n = want.min(line.bytes.len());
        let data: Vec<u8> = line.bytes.drain(..n).collect();
        if line.bytes.is_empty() {
            self.lines.pop_front();
        }
        SlaveRead::Data(data)
    }

    /// A non-canonical read of at most `want` bytes.
    pub(crate) fn read_raw(&mut self, want: usize) -> Vec<u8> {
        let n = want.min(self.raw.len());
        self.raw.drain(..n).collect()
    }

    /// `TCSETS*`: switching between canonical and raw mode moves pending input as Linux
    /// `n_tty_set_termios` does.
    pub(crate) fn set_termios(&mut self, termios: Termios) {
        const MODES: u32 = t::ICANON | t::EXTPROC;
        let (was, old) = (self.canonical(), self.termios);
        let flow = |of: &Termios| {
            let cc = |index: u32| of.c_cc[usize::try_from(index).expect("small index")];
            of.c_iflag & t::IXON != 0 && cc(t::VSTOP) == 0x13 && cc(t::VSTART) == 0x11
        };
        let outside = (old.c_lflag | termios.c_lflag) & t::EXTPROC != 0;
        if flow(&old) != flow(&termios) || outside {
            let (set, clear) = if flow(&termios) {
                (packet::DOSTOP, packet::NOSTOP)
            } else {
                (packet::NOSTOP, packet::DOSTOP)
            };
            self.tell(set | if outside { packet::IOCTL } else { 0 }, clear);
        }
        self.termios = termios;
        match (was, self.canonical()) {
            (true, false) => {
                for line in self.lines.drain(..) {
                    self.raw.extend(line.bytes);
                    // The mark of an end is a byte like the others now.
                    self.raw.extend(line.eof.then_some(0));
                }
                self.raw.extend(self.edit.drain(..));
            }
            (false, true) if !self.raw.is_empty() => {
                let bytes: VecDeque<u8> = self.raw.drain(..).collect();
                self.lines.push_back(Line { bytes, eof: false });
            }
            _ => {}
        }
        if (old.c_lflag ^ termios.c_lflag) & MODES != 0 {
            self.erasing = false;
            self.literal_next = false;
        }
        // What `VSTOP` stopped could not be started once it is no such character any more.
        if old.c_iflag & t::IXON != 0 && !self.iflag(t::IXON) {
            self.start();
        }
    }

    /// The speeds that go with the flags: `given` by `TCSETS2`, or as they were.
    pub(crate) fn set_speeds(&mut self, given: Option<(u32, u32)>) {
        let (input, output) = given.unwrap_or(self.speeds);
        let speed = |bits: u32, given: u32| match bits & CBAUD {
            BOTHER => given,
            bits => SPEEDS[usize::try_from(bits & 15 | bits >> 8 & 16).expect("five bits")],
        };
        let output = speed(self.termios.c_cflag, output);
        let input = match self.termios.c_cflag >> IBSHIFT & CBAUD {
            0 => output,
            bits => speed(bits, input),
        };
        self.speeds = (input, output);
    }

    pub(crate) fn termios2(&self) -> Termios2 {
        let Termios {
            c_iflag,
            c_oflag,
            c_cflag,
            c_lflag,
            c_line,
            c_cc,
        } = self.termios;
        let (c_ispeed, c_ospeed) = self.speeds;
        Termios2 {
            c_iflag,
            c_oflag,
            c_cflag,
            c_lflag,
            c_line,
            c_cc,
            c_ispeed,
            c_ospeed,
        }
    }

    /// Discards input not yet read by the slave.
    pub(crate) fn flush_input(&mut self) {
        self.typed.clear();
        self.discard();
    }

    /// Discards what is through the line discipline.
    fn discard(&mut self) {
        self.lines.clear();
        self.edit.clear();
        self.raw.clear();
        self.erasing = false;
        self.literal_next = false;
        self.tell(packet::FLUSHREAD, 0);
    }

    /// Discards output on its way to the master: not what is there already, which is as much as
    /// its line discipline holds.
    pub(crate) fn flush_output(&mut self) {
        self.output.truncate(LINE_LIMIT - 1);
        self.tell(packet::FLUSHWRITE, 0);
    }

    /// Discards what the slave was sent, for a flush by the master.
    pub(crate) fn flush_typed(&mut self) {
        self.typed.clear();
    }

    /// One byte of input through the line discipline.
    fn receive(&mut self, byte: u8, signals: &mut Vec<Signal>) {
        let mut byte = byte;
        if self.iflag(t::ISTRIP) {
            byte &= 0x7f;
        }
        if self.iflag(t::IUCLC) && self.lflag(t::IEXTEN) {
            byte = lower(byte);
        }
        if std::mem::take(&mut self.literal_next) {
            self.put(byte);
            return;
        }
        if self.lflag(t::EXTPROC) {
            self.raw.push_back(byte);
            return;
        }
        if self.iflag(t::IXON) {
            if self.is(byte, t::VSTART) {
                self.start();
                return;
            }
            if self.is(byte, t::VSTOP) {
                self.stop();
                return;
            }
        }
        if self.lflag(t::ISIG) {
            let signal = if self.is(byte, t::VINTR) {
                Some(Signal::INT)
            } else if self.is(byte, t::VQUIT) {
                Some(Signal::QUIT)
            } else if self.is(byte, t::VSUSP) {
                Some(Signal::TSTP)
            } else {
                None
            };
            if let Some(signal) = signal {
                signals.push(signal);
                if !self.lflag(t::NOFLSH) {
                    self.echoes.clear();
                    self.flush_output();
                    self.discard();
                }
                if self.iflag(t::IXON) {
                    self.start();
                }
                if self.lflag(t::ECHO) {
                    self.echo(byte);
                }
                return;
            }
        }
        if self.iflag(t::IXON) && self.iflag(t::IXANY) {
            self.start();
        }
        if byte == b'\r' {
            if self.iflag(t::IGNCR) {
                return;
            }
            if self.iflag(t::ICRNL) {
                byte = b'\n';
            }
        } else if byte == b'\n' && self.iflag(t::INLCR) {
            byte = b'\r';
        }
        if self.canonical() {
            self.receive_canonical(byte);
        } else {
            self.put(byte);
        }
    }

    /// A byte that is nothing but itself.
    fn put(&mut self, byte: u8) {
        if self.lflag(t::ECHO) {
            self.finish_erasing();
            if byte == b'\n' && !self.canonical() {
                self.echo_raw(b'\n');
            } else {
                if self.edit.is_empty() {
                    self.echoes.push_back(Echo::Start);
                }
                self.echo(byte);
            }
        }
        let twice = byte == 0xff && self.iflag(t::PARMRK);
        for _ in 0..=usize::from(twice) {
            if self.canonical() {
                self.edit.push(byte);
            } else {
                self.raw.push_back(byte);
            }
        }
    }

    fn receive_canonical(&mut self, byte: u8) {
        let extended = self.lflag(t::IEXTEN);
        let echo = self.lflag(t::ECHO);
        if self.is(byte, t::VERASE)
            || self.is(byte, t::VKILL)
            || (extended && self.is(byte, t::VWERASE))
        {
            self.erase(byte);
            return;
        }
        if extended && self.is(byte, t::VLNEXT) {
            self.literal_next = true;
            if echo {
                self.finish_erasing();
                if self.lflag(t::ECHOCTL) {
                    self.echo_raw(b'^');
                    self.echo_raw(b'\x08');
                }
            }
            return;
        }
        if extended && echo && self.is(byte, t::VREPRINT) {
            self.finish_erasing();
            self.echo(byte);
            self.echo_raw(b'\n');
            for index in 0..self.edit.len() {
                self.echo(self.edit[index]);
            }
            return;
        }
        if byte == b'\n' {
            if echo || self.lflag(t::ECHONL) {
                self.echo_raw(b'\n');
            }
            self.edit.push(byte);
            self.commit(false);
            return;
        }
        if self.is(byte, t::VEOF) {
            self.commit(true);
            return;
        }
        if self.is(byte, t::VEOL) || (extended && self.is(byte, t::VEOL2)) {
            if echo {
                if self.edit.is_empty() {
                    self.echoes.push_back(Echo::Start);
                }
                self.echo(byte);
            }
            if byte == 0xff && self.iflag(t::PARMRK) {
                self.edit.push(byte);
            }
            self.edit.push(byte);
            self.commit(false);
            return;
        }
        self.put(byte);
    }

    fn commit(&mut self, eof: bool) {
        let bytes = self.edit.drain(..).collect();
        self.lines.push_back(Line { bytes, eof });
    }

    /// Whether `byte` goes on with a character in UTF-8 that began before it.
    fn continues(&self, byte: u8) -> bool {
        self.iflag(t::IUTF8) && byte & 0xc0 == 0x80
    }

    /// `VERASE`, `VWERASE`, and `VKILL`: `n_tty` `eraser`.
    fn erase(&mut self, byte: u8) {
        if self.edit.is_empty() {
            return;
        }
        let echo = self.lflag(t::ECHO);
        let single = self.is(byte, t::VERASE);
        let word = !single && self.lflag(t::IEXTEN) && self.is(byte, t::VWERASE);
        if !single && !word {
            if !echo {
                self.edit.clear();
                return;
            }
            if !self.lflag(t::ECHOK) || !self.lflag(t::ECHOKE) || !self.lflag(t::ECHOE) {
                self.edit.clear();
                self.finish_erasing();
                self.echo(byte);
                if self.lflag(t::ECHOK) {
                    self.echo_raw(b'\n');
                }
                return;
            }
        }
        let mut seen_word = false;
        while !self.edit.is_empty() {
            let starts = |at: &usize| !self.continues(self.edit[*at]);
            // Bytes without the one they go on with are no character to erase.
            let Some(at) = (0..self.edit.len()).rev().find(starts) else {
                break;
            };
            let first = self.edit[at];
            if word {
                if alphanumeric(first) || first == b'_' {
                    seen_word = true;
                } else if seen_word {
                    break;
                }
            }
            let gone = self.edit.split_off(at);
            if echo {
                self.echo_erased(byte, single, &gone);
            }
            if single {
                break;
            }
        }
        if self.edit.is_empty() && echo {
            self.finish_erasing();
        }
    }

    /// Shows that the character `gone` is, by the erase character `byte`.
    fn echo_erased(&mut self, byte: u8, single: bool, gone: &[u8]) {
        let first = gone[0];
        if self.lflag(t::ECHOPRT) {
            if !self.erasing {
                self.echo_raw(b'\\');
                self.erasing = true;
            }
            self.echo(first);
            for &rest in &gone[1..] {
                self.echo_raw(rest);
                self.echoes.push_back(Echo::Back);
            }
        } else if single && !self.lflag(t::ECHOE) {
            self.echo(byte);
        } else if first == b'\t' {
            let before = self.edit.iter().rev().take_while(|byte| **byte != b'\t');
            let columns = before.map(|byte| {
                if byte.is_ascii_control() {
                    2 * u32::from(self.lflag(t::ECHOCTL))
                } else {
                    u32::from(!self.continues(*byte))
                }
            });
            let columns = columns.sum();
            let after_tab = self.edit.contains(&b'\t');
            self.echoes.push_back(Echo::Tab { columns, after_tab });
        } else {
            let control = first.is_ascii_control();
            let ctl = self.lflag(t::ECHOCTL);
            if control && ctl {
                self.rub_out();
            }
            if !control || ctl {
                self.rub_out();
            }
        }
    }

    /// Ends what `ECHOPRT` shows as erased.
    fn finish_erasing(&mut self) {
        if std::mem::take(&mut self.erasing) {
            self.echo_raw(b'/');
        }
    }

    fn rub_out(&mut self) {
        for byte in *b"\x08 \x08" {
            self.echo_raw(byte);
        }
    }

    fn echo_raw(&mut self, byte: u8) {
        self.echoes.push_back(Echo::Byte(byte));
    }

    /// Echoes `byte`, drawing control characters as `^X` under `ECHOCTL`.
    fn echo(&mut self, byte: u8) {
        let control = self.lflag(t::ECHOCTL) && byte.is_ascii_control() && byte != b'\t';
        self.echoes.push_back(if control {
            Echo::Control(byte)
        } else {
            Echo::Byte(byte)
        });
    }

    /// Puts what is to be echoed into the output, unless that is stopped or full.
    fn show(&mut self) {
        while !self.stopped
            && self.output.len() < QUEUE_LIMIT
            && let Some(echo) = self.echoes.pop_front()
        {
            match echo {
                Echo::Byte(byte) => self.post(byte),
                Echo::Control(byte) => {
                    self.output.extend([b'^', byte ^ 0x40]);
                    self.column += 2;
                }
                Echo::Start => self.start = self.column,
                Echo::Back => self.column = self.column.saturating_sub(1),
                Echo::Tab { columns, after_tab } => {
                    let columns = columns + if after_tab { 0 } else { self.start };
                    for _ in columns % 8..8 {
                        self.output.push_back(b'\x08');
                        self.column = self.column.saturating_sub(1);
                    }
                }
            }
        }
        // While nobody reads the output only the last of them are kept, as on Linux.
        let over = self.echoes.len().saturating_sub(LINE_LIMIT);
        self.echoes.drain(..over);
    }

    /// One byte of output through `OPOST`: `do_output_char`.
    fn post(&mut self, byte: u8) {
        if !self.oflag(t::OPOST) {
            self.output.push_back(byte);
            return;
        }
        let mut byte = byte;
        match byte {
            b'\n' => {
                if self.oflag(t::ONLRET) {
                    self.column = 0;
                }
                if self.oflag(t::ONLCR) {
                    self.column = 0;
                    self.output.push_back(b'\r');
                }
                self.start = self.column;
            }
            b'\r' => {
                if self.oflag(t::ONOCR) && self.column == 0 {
                    return;
                }
                if self.oflag(t::OCRNL) {
                    byte = b'\n';
                }
                if !self.oflag(t::OCRNL) || self.oflag(t::ONLRET) {
                    (self.column, self.start) = (0, 0);
                }
            }
            b'\t' => {
                let spaces = 8 - self.column % 8;
                self.column += spaces;
                if self.termios.c_oflag & XTABS == XTABS {
                    self.output.extend((0..spaces).map(|_| b' '));
                    return;
                }
            }
            b'\x08' => self.column = self.column.saturating_sub(1),
            _ if byte < b' ' || byte == DEL => {}
            _ => {
                if self.oflag(t::OLCUC) {
                    byte = upper(byte);
                }
                self.column += u32::from(!self.continues(byte));
            }
        }
        self.output.push_back(byte);
    }
}

/// The `TIOCPKT_*` bits.
mod packet {
    pub(super) const FLUSHREAD: u8 = 1;
    pub(super) const FLUSHWRITE: u8 = 2;
    pub(super) const STOP: u8 = 4;
    pub(super) const START: u8 = 8;
    pub(super) const NOSTOP: u8 = 16;
    pub(super) const DOSTOP: u8 = 32;
    pub(super) const IOCTL: u8 = 64;
}

/// The kernel's `isalnum`, `tolower` and `toupper`, which know Latin-1.
fn alphanumeric(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || (byte >= 0xc0 && byte != 0xd7 && byte != 0xf7)
}

fn lower(byte: u8) -> u8 {
    match byte {
        b'A'..=b'Z' | 0xc0..=0xd6 | 0xd8..=0xde => byte + 0x20,
        _ => byte,
    }
}

fn upper(byte: u8) -> u8 {
    match byte {
        b'a'..=b'z' | 0xe0..=0xf6 | 0xf8..=0xfe => byte - 0x20,
        // The two of them that have no capital of their own in Latin-1.
        _ => byte,
    }
}

/// Linux `tty_std_termios` for a pty slave: `ICRNL | IXON`, `OPOST | ONLCR`, canonical mode
/// with echo and signals, and the pty drivers' `B38400 | CS8 | CREAD` without `HUPCL`.
fn std_termios() -> Termios {
    let mut c_cc = [0; 19];
    for (index, value) in [
        (t::VINTR, 0x03),
        (t::VQUIT, 0x1c),
        (t::VERASE, 0x7f),
        (t::VKILL, 0x15),
        (t::VEOF, 0x04),
        (t::VMIN, 1),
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
    Termios {
        c_iflag: t::ICRNL | t::IXON,
        c_oflag: t::OPOST | t::ONLCR,
        c_cflag: t::B38400 | t::CS8 | t::CREAD,
        c_lflag: t::ISIG
            | t::ICANON
            | t::ECHO
            | t::ECHOE
            | t::ECHOK
            | t::ECHOCTL
            | t::ECHOKE
            | t::IEXTEN,
        c_line: 0,
        c_cc,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pty() -> Pty {
        let mut pty = Pty::new(0, FileId(1), FileId(2), InodeId::UNSET);
        pty.locked = false;
        pty
    }

    fn type_in(pty: &mut Pty, data: &[u8]) -> Vec<Signal> {
        let mut signals = Vec::new();
        assert_eq!(pty.master_write(data, &mut signals), data.len());
        signals
    }

    #[test]
    fn a_new_slave_has_the_pty_driver_control_modes() {
        assert_eq!(pty().termios.c_cflag, t::B38400 | t::CS8 | t::CREAD);
    }

    #[test]
    fn canonical_input_waits_for_a_line_and_echoes_with_crlf() {
        let mut pty = pty();
        type_in(&mut pty, b"hello");
        assert_eq!(pty.read_line(64), SlaveRead::Empty, "no newline yet");
        type_in(&mut pty, b"\r");
        assert_eq!(pty.read_line(3), SlaveRead::Data(b"hel".to_vec()));
        assert_eq!(pty.read_line(64), SlaveRead::Data(b"lo\n".to_vec()));
        assert_eq!(pty.master_read(64), b"hello\r\n");
    }

    #[test]
    fn erase_kill_and_eof_edit_the_line() {
        let mut pty = pty();
        type_in(&mut pty, b"abc\x7f\x7fx\x04");
        assert_eq!(pty.read_line(64), SlaveRead::Data(b"ax".to_vec()));
        assert_eq!(pty.master_read(64), b"abc\x08 \x08\x08 \x08x");
        type_in(&mut pty, b"gone\x15\x04");
        assert_eq!(pty.read_line(64), SlaveRead::Eof);
    }

    #[test]
    fn what_nobody_reads_does_not_grow_without_end() {
        let mut pty = pty();
        type_in(&mut pty, b"\x13");
        for _ in 0..100 {
            type_in(&mut pty, &b"word\x15".repeat(1000));
            pty.send_flow(true);
        }
        assert!(pty.echoes.len() <= LINE_LIMIT, "{}", pty.echoes.len());
        // Nor does the output, once it goes on.
        type_in(&mut pty, b"\x11");
        for _ in 0..100 {
            type_in(&mut pty, &b"word\x15".repeat(1000));
            pty.send_flow(true);
        }
        assert!(pty.output.len() <= QUEUE_LIMIT + 8, "{}", pty.output.len());
        assert!(pty.echoes.len() <= LINE_LIMIT, "{}", pty.echoes.len());
    }

    #[test]
    fn interrupt_flushes_input_and_keeps_echoes_the_master_can_read() {
        let mut pty = pty();
        type_in(&mut pty, b"partial");
        assert_eq!(type_in(&mut pty, b"\x03"), vec![Signal::INT]);
        assert_eq!(pty.slave_unread(), 0);
        assert_eq!(pty.master_read(64), b"partial^C");
        // What was typed at once with it is not shown, as it was not yet.
        assert_eq!(type_in(&mut pty, b"more\x03"), vec![Signal::INT]);
        assert_eq!(pty.master_read(64), b"^C");
    }

    #[test]
    fn leaving_canonical_mode_makes_the_partial_line_readable() {
        let mut pty = pty();
        type_in(&mut pty, b"ab");
        let mut raw = pty.termios;
        raw.c_lflag &= !(t::ICANON | t::ECHO);
        pty.set_termios(raw);
        assert_eq!(pty.read_raw(64), b"ab");
    }
}
