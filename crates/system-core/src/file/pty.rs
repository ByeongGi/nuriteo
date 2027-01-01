//! Pseudo-terminals: the master and slave ends and the slave's line discipline.
//!
//! Input written to the master passes through the `n_tty` rules: input mapping, signal
//! characters, canonical line editing with echo, and raw input under `VMIN` and `VTIME`. Output
//! the slave writes passes through `OPOST` and reaches the master.

use std::collections::VecDeque;

use crate::abi::{Termios, Winsize, epoll, termios as t};
use crate::task::Pid;
use crate::task::signal::Signal;
use crate::vfs::InodeId;
use crate::wait::{FileId, Queues};

/// Linux `N_TTY_BUF_SIZE`: canonical input past this many bytes is dropped.
const LINE_LIMIT: usize = 4096;
/// Bytes of raw input or output a pty holds before writers wait: the line discipline's buffer
/// plus the 64 KiB flip buffer Linux keeps per port.
const QUEUE_LIMIT: usize = 65_536 + LINE_LIMIT;

/// A line of canonical input with its terminator; `VEOF` ends a line without one, and an
/// empty line is end of file.
#[derive(Debug)]
struct Line {
    bytes: VecDeque<u8>,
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
    lines: VecDeque<Line>,
    edit: Vec<u8>,
    raw: VecDeque<u8>,
    literal_next: bool,
    output: VecDeque<u8>,
}

impl Pty {
    pub(crate) fn new(index: u32, master: FileId, slave: FileId, slave_inode: InodeId) -> Self {
        Self {
            index,
            master_queues: Queues::new(master),
            slave_queues: Queues::new(slave),
            termios: std_termios(),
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
            lines: VecDeque::new(),
            edit: Vec::new(),
            raw: VecDeque::new(),
            literal_next: false,
            output: VecDeque::new(),
        }
    }

    fn lflag(&self, flag: u32) -> bool {
        self.termios.c_lflag & flag != 0
    }

    fn iflag(&self, flag: u32) -> bool {
        self.termios.c_iflag & flag != 0
    }

    fn canonical(&self) -> bool {
        self.lflag(t::ICANON)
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
        if self.output.len() < QUEUE_LIMIT {
            events |= epoll::EPOLLOUT | epoll::EPOLLWRNORM;
        }
        events
    }

    fn input_room(&self) -> usize {
        QUEUE_LIMIT.saturating_sub(self.raw.len() + self.canonical_bytes() + self.edit.len())
    }

    fn canonical_bytes(&self) -> usize {
        self.lines.iter().map(|line| line.bytes.len()).sum()
    }

    /// Bytes a slave `FIONREAD` reports: complete lines in canonical mode, else all input.
    pub(crate) fn slave_unread(&self) -> usize {
        if self.canonical() {
            self.canonical_bytes()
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
        let mut taken = 0;
        for &byte in data {
            if self.input_room() == 0 {
                break;
            }
            self.receive(byte, signals);
            taken += 1;
        }
        taken
    }

    /// Output from the slave through `OPOST`; returns the bytes taken.
    pub(crate) fn slave_write(&mut self, data: &[u8]) -> usize {
        let mut taken = 0;
        for &byte in data {
            if self.output.len() >= QUEUE_LIMIT {
                break;
            }
            self.post(byte);
            taken += 1;
        }
        taken
    }

    pub(crate) fn master_read(&mut self, want: usize) -> Vec<u8> {
        let n = want.min(self.output.len());
        self.output.drain(..n).collect()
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
        let was = self.canonical();
        self.termios = termios;
        match (was, self.canonical()) {
            (true, false) => {
                for line in self.lines.drain(..) {
                    self.raw.extend(line.bytes);
                }
                self.raw.extend(self.edit.drain(..));
            }
            (false, true) if !self.raw.is_empty() => {
                let bytes: VecDeque<u8> = self.raw.drain(..).collect();
                self.lines.push_back(Line { bytes });
            }
            _ => {}
        }
        self.literal_next = false;
    }

    /// Discards input not yet read by the slave.
    pub(crate) fn flush_input(&mut self) {
        self.lines.clear();
        self.edit.clear();
        self.raw.clear();
    }

    /// Discards output not yet read by the master.
    pub(crate) fn flush_output(&mut self) {
        self.output.clear();
    }

    /// One byte of input through the line discipline.
    fn receive(&mut self, byte: u8, signals: &mut Vec<Signal>) {
        let mut byte = byte;
        if self.canonical() && self.literal_next {
            self.literal_next = false;
            if self.lflag(t::ECHO) {
                self.echo(byte);
            }
            self.edit.push(byte);
            return;
        }
        if self.iflag(t::ISTRIP) {
            byte &= 0x7f;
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
        if self.iflag(t::IXON) && (self.is(byte, t::VSTART) || self.is(byte, t::VSTOP)) {
            return;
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
                    self.flush_input();
                }
                if self.lflag(t::ECHO) {
                    self.echo(byte);
                }
                return;
            }
        }
        if !self.canonical() {
            if self.lflag(t::ECHO) {
                if byte == b'\n' {
                    self.post(b'\n');
                } else {
                    self.echo(byte);
                }
            }
            self.raw.push_back(byte);
            return;
        }
        self.receive_canonical(byte);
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
            if echo && self.lflag(t::ECHOCTL) {
                self.post(b'^');
                self.post(b'\x08');
            }
            return;
        }
        if extended && echo && self.is(byte, t::VREPRINT) {
            self.echo(byte);
            self.post(b'\n');
            for index in 0..self.edit.len() {
                self.echo(self.edit[index]);
            }
            return;
        }
        if byte == b'\n' {
            if echo || self.lflag(t::ECHONL) {
                self.post(b'\n');
            }
            self.edit.push(byte);
            self.commit();
            return;
        }
        if self.is(byte, t::VEOF) {
            self.commit();
            return;
        }
        if self.is(byte, t::VEOL) || (extended && self.is(byte, t::VEOL2)) {
            if echo {
                self.echo(byte);
            }
            self.edit.push(byte);
            self.commit();
            return;
        }
        if self.canonical_bytes() + self.edit.len() >= LINE_LIMIT - 1 {
            return;
        }
        if echo {
            self.echo(byte);
        }
        self.edit.push(byte);
    }

    fn commit(&mut self) {
        let bytes = self.edit.drain(..).collect();
        self.lines.push_back(Line { bytes });
    }

    /// `VERASE`, `VWERASE`, and `VKILL`, with the echo `n_tty` `eraser` produces.
    fn erase(&mut self, byte: u8) {
        if self.edit.is_empty() {
            return;
        }
        let echo = self.lflag(t::ECHO);
        let kill = self.is(byte, t::VKILL);
        let word = !kill && !self.is(byte, t::VERASE);
        if kill {
            if !echo {
                self.edit.clear();
                return;
            }
            if !self.lflag(t::ECHOK) || !self.lflag(t::ECHOKE) || !self.lflag(t::ECHOE) {
                self.edit.clear();
                self.echo(byte);
                if self.lflag(t::ECHOK) {
                    self.post(b'\n');
                }
                return;
            }
        }
        let mut seen_word = false;
        while let Some(&last) = self.edit.last() {
            if word {
                if last.is_ascii_alphanumeric() || last == b'_' {
                    seen_word = true;
                } else if seen_word {
                    break;
                }
            }
            self.edit.pop();
            if echo {
                if !word && !kill && !self.lflag(t::ECHOE) {
                    self.echo(byte);
                } else {
                    let control = last.is_ascii_control();
                    let ctl = self.lflag(t::ECHOCTL);
                    if control && ctl {
                        self.rub_out();
                    }
                    if !control || ctl {
                        self.rub_out();
                    }
                }
            }
            if !word && !kill {
                break;
            }
        }
    }

    fn rub_out(&mut self) {
        for byte in *b"\x08 \x08" {
            self.post(byte);
        }
    }

    /// Echoes `byte`, drawing control characters as `^X` under `ECHOCTL`.
    fn echo(&mut self, byte: u8) {
        if self.lflag(t::ECHOCTL) && byte.is_ascii_control() && byte != b'\t' {
            self.post(b'^');
            self.post(byte ^ 0x40);
        } else {
            self.post(byte);
        }
    }

    /// One byte of output through `OPOST`.
    fn post(&mut self, byte: u8) {
        let oflag = self.termios.c_oflag;
        if oflag & t::OPOST != 0 {
            if byte == b'\n' && oflag & t::ONLCR != 0 {
                self.output.extend(*b"\r\n");
                return;
            }
            if byte == b'\r' && oflag & t::OCRNL != 0 {
                self.output.push_back(b'\n');
                return;
            }
        }
        self.output.push_back(byte);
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
    fn interrupt_flushes_input_and_keeps_echoes_the_master_can_read() {
        let mut pty = pty();
        assert_eq!(type_in(&mut pty, b"partial\x03"), vec![Signal::INT]);
        assert_eq!(pty.slave_unread(), 0);
        assert_eq!(pty.master_read(64), b"partial^C");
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
