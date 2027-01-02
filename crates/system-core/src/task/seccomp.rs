//! seccomp: what a thread asked the kernel to do with its own system calls from now on.
//!
//! A filter is a classic BPF program that reads a `struct seccomp_data` (the call's number, the
//! architecture, where the call was made and its six arguments) and returns a verdict. Filters
//! are never taken away: a thread adds to the ones it has, and what it starts inherits them.

use std::rc::Rc;

use crate::abi::Errno;

/// `sizeof(struct seccomp_data)`.
pub(crate) const DATA_SIZE: usize = 64;
/// `AUDIT_ARCH_RISCV64`, which `seccomp_data.arch` holds.
#[cfg(test)]
const ARCH: u32 = 0xc000_00f3;
/// `BPF_MAXINSNS`.
const MAX_PROGRAM: usize = 4096;
/// `MAX_INSNS_PER_PATH`: all the filters of a thread, each counted with a penalty of 4.
const MAX_PATH: usize = (1 << 18) / 8;
const SLOTS: u32 = 16;

/// `SECCOMP_RET_*`: the action is the high half and its data the low.
pub(crate) mod ret {
    pub(crate) const KILL_PROCESS: u32 = 0x8000_0000;
    pub(crate) const KILL_THREAD: u32 = 0;
    pub(crate) const TRAP: u32 = 0x0003_0000;
    pub(crate) const ERRNO: u32 = 0x0005_0000;
    pub(crate) const USER_NOTIF: u32 = 0x7fc0_0000;
    pub(crate) const TRACE: u32 = 0x7ff0_0000;
    pub(crate) const LOG: u32 = 0x7ffc_0000;
    pub(crate) const ALLOW: u32 = 0x7fff_0000;
    pub(crate) const ACTION: u32 = 0xffff_0000;
    pub(crate) const DATA: u32 = 0x0000_ffff;
}

/// The instructions a seccomp filter may hold, as `seccomp_check_filter` allows them.
mod op {
    pub(super) const LD_IMM: u16 = 0x00;
    pub(super) const LDX_IMM: u16 = 0x01;
    pub(super) const ST: u16 = 0x02;
    pub(super) const STX: u16 = 0x03;
    pub(super) const JA: u16 = 0x05;
    pub(super) const RET_K: u16 = 0x06;
    pub(super) const TAX: u16 = 0x07;
    pub(super) const RET_A: u16 = 0x16;
    pub(super) const LD_ABS: u16 = 0x20;
    /// These read a packet, which a filter of calls may not.
    pub(super) const LD_ABS_HALF: u16 = 0x28;
    pub(super) const LD_ABS_BYTE: u16 = 0x30;
    pub(super) const LD_IND: u16 = 0x40;
    pub(super) const LD_IND_HALF: u16 = 0x48;
    pub(super) const LD_IND_BYTE: u16 = 0x50;
    pub(super) const LDX_MSH: u16 = 0xb1;
    pub(super) const MOD: u16 = 0x90;
    pub(super) const LD_MEM: u16 = 0x60;
    pub(super) const LDX_MEM: u16 = 0x61;
    pub(super) const LD_LEN: u16 = 0x80;
    pub(super) const LDX_LEN: u16 = 0x81;
    pub(super) const NEG: u16 = 0x84;
    pub(super) const TXA: u16 = 0x87;
    /// The class of arithmetic and of jumps, and the bit that takes X for K.
    pub(super) const ALU: u16 = 0x04;
    pub(super) const JMP: u16 = 0x05;
    pub(super) const X: u16 = 0x08;
    pub(super) const ADD: u16 = 0x00;
    pub(super) const SUB: u16 = 0x10;
    pub(super) const MUL: u16 = 0x20;
    pub(super) const DIV: u16 = 0x30;
    pub(super) const OR: u16 = 0x40;
    pub(super) const AND: u16 = 0x50;
    pub(super) const LSH: u16 = 0x60;
    pub(super) const RSH: u16 = 0x70;
    pub(super) const XOR: u16 = 0xa0;
    pub(super) const JEQ: u16 = 0x10;
    pub(super) const JGT: u16 = 0x20;
    pub(super) const JGE: u16 = 0x30;
    pub(super) const JSET: u16 = 0x40;
}

/// `struct sock_filter`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Insn {
    code: u16,
    jt: u8,
    jf: u8,
    k: u32,
}

/// What an instruction is, apart from its operands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Plain,
    /// Arithmetic with a constant or X: the operation.
    Alu(u16),
    Jump,
    /// A conditional jump: the comparison.
    Branch(u16),
    Return,
}

/// What a program is run over, which says what may be in it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Reads {
    /// A `struct seccomp_data`, in whole words of this machine.
    Call,
    /// A packet, in the order of the network.
    Packet,
}

/// Where Linux has what it knows of a packet besides its bytes: nothing of it is here.
const ANCILLARY: u32 = 0xffff_f000;

/// A load from a packet: how many bytes, and whether X is added to where.
fn load(code: u16) -> Option<(usize, bool)> {
    Some(match code {
        op::LD_ABS => (4, false),
        op::LD_ABS_HALF => (2, false),
        op::LD_ABS_BYTE => (1, false),
        op::LD_IND => (4, true),
        op::LD_IND_HALF => (2, true),
        op::LD_IND_BYTE => (1, true),
        _ => return None,
    })
}

fn kind(code: u16, reads: Reads) -> Option<Kind> {
    use op::{
        ADD, ALU, AND, DIV, JA, JEQ, JGE, JGT, JMP, JSET, LD_ABS, LD_IMM, LD_LEN, LD_MEM, LDX_IMM,
        LDX_LEN, LDX_MEM, LSH, MUL, NEG, OR, RET_A, RET_K, RSH, ST, STX, SUB, TAX, TXA, X, XOR,
    };
    let of_packets = load(code).is_some() || code == op::LDX_MSH;
    if of_packets && reads == Reads::Packet {
        return Some(Kind::Plain);
    }
    if code & !X == ALU | op::MOD && reads == Reads::Packet {
        return Some(Kind::Alu(op::MOD));
    }
    let plain = [
        LD_IMM, LDX_IMM, ST, STX, TAX, TXA, LD_ABS, LD_MEM, LDX_MEM, LD_LEN, LDX_LEN, NEG,
    ];
    if plain.contains(&code) {
        return Some(Kind::Plain);
    }
    if code == JA {
        return Some(Kind::Jump);
    }
    if code == RET_K || code == RET_A {
        return Some(Kind::Return);
    }
    let operation = code & 0xf0;
    match code & !(0xf0 | X) {
        ALU if [ADD, SUB, MUL, DIV, OR, AND, LSH, RSH, XOR].contains(&operation) => {
            Some(Kind::Alu(operation))
        }
        JMP if [JEQ, JGT, JGE, JSET].contains(&operation) => Some(Kind::Branch(operation)),
        _ => None,
    }
}

/// One installed filter, and the ones the thread had before it.
#[derive(Debug)]
pub(crate) struct Filter {
    program: Vec<Insn>,
    before: Option<Rc<Filter>>,
}

impl Filter {
    /// Reads and checks a program of `struct sock_filter`, as Linux does before it takes one:
    /// only the instructions seccomp allows, every jump inside the program, no read of a slot
    /// nothing wrote, and a return at the end.
    pub(crate) fn new(bytes: &[u8], before: Option<Rc<Filter>>) -> Result<Self, Errno> {
        let program = read(bytes)?;
        check(&program, Reads::Call)?;
        let length = before.as_ref().map_or(0, |before| before.path());
        if length + program.len() + 4 > MAX_PATH {
            return Err(Errno::ENOMEM);
        }
        Ok(Self { program, before })
    }

    /// The instructions of this filter and the ones before it, with Linux's penalty for each.
    fn path(&self) -> usize {
        self.chain().map(|filter| filter.program.len() + 4).sum()
    }

    /// This filter, then the ones before it, newest first.
    fn chain(&self) -> impl Iterator<Item = &Filter> {
        std::iter::successors(Some(self), |filter| filter.before.as_deref())
    }

    /// How many filters there are.
    pub(crate) fn count(&self) -> usize {
        self.chain().count()
    }

    /// Whether `other` is this filter or one it was added to.
    fn follows(self: &Rc<Self>, other: &Rc<Filter>) -> bool {
        let mut at = Some(self);
        while let Some(filter) = at {
            if Rc::ptr_eq(filter, other) {
                return true;
            }
            at = filter.before.as_ref();
        }
        false
    }

    /// What all the filters say of a call: the verdict whose action is the most severe, and
    /// among equals the newest filter's.
    pub(crate) fn verdict(&self, data: &[u8; DATA_SIZE]) -> u32 {
        let severity = |verdict: u32| (verdict & ret::ACTION).cast_signed();
        self.chain().fold(ret::ALLOW, |worst, filter| {
            let said = run(&filter.program, data, Reads::Call);
            if severity(said) < severity(worst) {
                said
            } else {
                worst
            }
        })
    }
}

/// The instructions of a program of `struct sock_filter`.
///
/// # Errors
/// `EINVAL` for none, or too many.
pub(crate) fn read(bytes: &[u8]) -> Result<Vec<Insn>, Errno> {
    let count = bytes.len() / 8;
    if bytes.is_empty() || !bytes.len().is_multiple_of(8) || count > MAX_PROGRAM {
        return Err(Errno::EINVAL);
    }
    let insns = bytes.chunks_exact(8).map(|raw| Insn {
        code: u16::from_le_bytes([raw[0], raw[1]]),
        jt: raw[2],
        jf: raw[3],
        k: u32::from_le_bytes([raw[4], raw[5], raw[6], raw[7]]),
    });
    Ok(insns.collect())
}

/// `bpf_check_classic` and `seccomp_check_filter`.
pub(crate) fn check(program: &[Insn], reads: Reads) -> Result<(), Errno> {
    let length = program.len();
    // The slots written on every way to an instruction.
    let mut written_at = vec![u16::MAX; length];
    let mut written = 0u16;
    for (pc, insn) in program.iter().enumerate() {
        let kind = kind(insn.code, reads).ok_or(Errno::EINVAL)?;
        written &= written_at[pc];
        let slot = |k: u32| (k < SLOTS).then(|| 1u16 << k).ok_or(Errno::EINVAL);
        match (kind, insn.code) {
            (Kind::Plain, code) if reads == Reads::Packet && load(code).is_some() => {
                if insn.k >= ANCILLARY {
                    return Err(Errno::EINVAL);
                }
            }
            (Kind::Plain, op::LD_ABS) => {
                let inside = usize::try_from(insn.k).is_ok_and(|at| at + 4 <= DATA_SIZE);
                if !inside || insn.k % 4 != 0 {
                    return Err(Errno::EINVAL);
                }
            }
            (Kind::Plain, op::ST | op::STX) => written |= slot(insn.k)?,
            (Kind::Plain, op::LD_MEM | op::LDX_MEM) => {
                if written & slot(insn.k)? == 0 {
                    return Err(Errno::EINVAL);
                }
            }
            (Kind::Alu(op::DIV | op::MOD), code) if code & op::X == 0 && insn.k == 0 => {
                return Err(Errno::EINVAL);
            }
            (Kind::Alu(op::LSH | op::RSH), code) if code & op::X == 0 && insn.k >= 32 => {
                return Err(Errno::EINVAL);
            }
            (Kind::Jump, _) => {
                let target = usize::try_from(insn.k)
                    .ok()
                    .and_then(|k| k.checked_add(pc + 1))
                    .filter(|target| *target < length)
                    .ok_or(Errno::EINVAL)?;
                written_at[target] &= written;
                written = u16::MAX;
            }
            (Kind::Branch(_), _) => {
                for offset in [insn.jt, insn.jf] {
                    let target = pc + 1 + usize::from(offset);
                    if target >= length {
                        return Err(Errno::EINVAL);
                    }
                    written_at[target] &= written;
                }
                written = u16::MAX;
            }
            (Kind::Return, _) => written = u16::MAX,
            _ => {}
        }
    }
    match program.last().and_then(|last| kind(last.code, reads)) {
        Some(Kind::Return) => Ok(()),
        _ => Err(Errno::EINVAL),
    }
}

/// Runs a checked program over `data`. Jumps only go forward, so it ends.
pub(crate) fn run(program: &[Insn], data: &[u8], reads: Reads) -> u32 {
    let length = u32::try_from(data.len()).unwrap_or(u32::MAX);
    let (mut a, mut x) = (0u32, 0u32);
    let mut slots = [0u32; SLOTS as usize];
    let mut pc = 0;
    loop {
        let insn = program[pc];
        pc += 1;
        let operand = if insn.code & op::X == 0 { insn.k } else { x };
        match kind(insn.code, reads).expect("checked when installed") {
            Kind::Return => return if insn.code == op::RET_K { insn.k } else { a },
            Kind::Jump => pc += insn.k as usize,
            Kind::Branch(comparison) => {
                let taken = match comparison {
                    op::JEQ => a == operand,
                    op::JGT => a > operand,
                    op::JGE => a >= operand,
                    _ => a & operand != 0,
                };
                pc += usize::from(if taken { insn.jt } else { insn.jf });
            }
            Kind::Alu(operation) => {
                a = match operation {
                    op::ADD => a.wrapping_add(operand),
                    op::SUB => a.wrapping_sub(operand),
                    op::MUL => a.wrapping_mul(operand),
                    // A division by an X of zero ends the program with 0, as Linux's does.
                    op::DIV | op::MOD if operand == 0 => return 0,
                    op::MOD => a % operand,
                    op::DIV => a / operand,
                    op::OR => a | operand,
                    op::AND => a & operand,
                    op::LSH => a.wrapping_shl(operand),
                    op::RSH => a.wrapping_shr(operand),
                    _ => a ^ operand,
                };
            }
            Kind::Plain if reads == Reads::Packet && load(insn.code).is_some() => {
                let (size, indirect) = load(insn.code).expect("checked by the guard");
                let at = insn.k.wrapping_add(if indirect { x } else { 0 }) as usize;
                // Reading past the end ends the program with 0.
                let Some(bytes) = data.get(at..).and_then(|rest| rest.get(..size)) else {
                    return 0;
                };
                a = bytes
                    .iter()
                    .fold(0, |word, byte| word << 8 | u32::from(*byte));
            }
            Kind::Plain => match insn.code {
                // The length of the header of an IPv4 packet.
                op::LDX_MSH => match data.get(insn.k as usize) {
                    Some(byte) => x = u32::from(byte & 0xf) * 4,
                    None => return 0,
                },
                op::LD_IMM => a = insn.k,
                op::LDX_IMM => x = insn.k,
                op::ST => slots[insn.k as usize] = a,
                op::STX => slots[insn.k as usize] = x,
                op::TAX => x = a,
                op::TXA => a = x,
                op::LD_ABS => {
                    let at = insn.k as usize;
                    a = u32::from_le_bytes(data[at..at + 4].try_into().expect("four bytes"));
                }
                op::LD_MEM => a = slots[insn.k as usize],
                op::LDX_MEM => x = slots[insn.k as usize],
                op::LD_LEN => a = length,
                op::LDX_LEN => x = length,
                _ => a = a.wrapping_neg(),
            },
        }
    }
}

/// What a thread's calls go through.
#[derive(Debug, Clone, Default)]
pub(crate) enum Seccomp {
    #[default]
    Off,
    /// `SECCOMP_MODE_STRICT`: `read`, `write`, `exit` and `rt_sigreturn`, and nothing else.
    Strict,
    /// `SECCOMP_MODE_FILTER`: the newest filter, which holds the older ones.
    Filter(Rc<Filter>),
}

impl Seccomp {
    /// `SECCOMP_MODE_*`, as `prctl(PR_GET_SECCOMP)` and `/proc/<pid>/status` tell it.
    pub(crate) fn mode(&self) -> u8 {
        match self {
            Self::Off => 0,
            Self::Strict => 1,
            Self::Filter(_) => 2,
        }
    }

    /// The filters there are.
    pub(crate) fn filters(&self) -> usize {
        match self {
            Self::Filter(newest) => newest.count(),
            _ => 0,
        }
    }

    /// The newest filter, if the thread has any.
    pub(crate) fn newest(&self) -> Option<&Rc<Filter>> {
        match self {
            Self::Filter(newest) => Some(newest),
            _ => None,
        }
    }

    /// Whether a thread with these filters may be given `caller`'s by `SECCOMP_FILTER_FLAG_TSYNC`:
    /// it must not be in strict mode, and all it has must be among the caller's.
    pub(crate) fn may_follow(&self, caller: &Seccomp) -> bool {
        match (self, caller.newest()) {
            (Self::Off, _) => true,
            (Self::Strict, _) | (Self::Filter(_), None) => false,
            (Self::Filter(mine), Some(theirs)) => theirs.follows(mine),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn program(insns: &[(u16, u8, u8, u32)]) -> Vec<u8> {
        let mut bytes = Vec::new();
        for (code, jt, jf, k) in insns {
            bytes.extend_from_slice(&code.to_le_bytes());
            bytes.extend_from_slice(&[*jt, *jf]);
            bytes.extend_from_slice(&k.to_le_bytes());
        }
        bytes
    }

    fn data(nr: i32, args: [u64; 6]) -> [u8; DATA_SIZE] {
        let mut data = [0; DATA_SIZE];
        data[..4].copy_from_slice(&nr.to_le_bytes());
        data[4..8].copy_from_slice(&ARCH.to_le_bytes());
        for (index, arg) in args.iter().enumerate() {
            data[16 + index * 8..24 + index * 8].copy_from_slice(&arg.to_le_bytes());
        }
        data
    }

    fn filter(insns: &[(u16, u8, u8, u32)]) -> Result<Filter, Errno> {
        Filter::new(&program(insns), None)
    }

    #[test]
    fn a_filter_reads_the_number_and_the_arguments_of_a_call() {
        // Calls other than 64 are let through; 64 with a first argument over 2 is EPERM.
        let filter = filter(&[
            (op::LD_ABS, 0, 0, 0),
            (op::JMP | op::JEQ, 1, 0, 64),
            (op::RET_K, 0, 0, ret::ALLOW),
            (op::LD_ABS, 0, 0, 16),
            (op::JMP | op::JGT, 0, 1, 2),
            (op::RET_K, 0, 0, ret::ERRNO | 1),
            (op::RET_K, 0, 0, ret::ALLOW),
        ])
        .expect("a filter");
        assert_eq!(filter.verdict(&data(63, [9; 6])), ret::ALLOW);
        assert_eq!(filter.verdict(&data(64, [2, 0, 0, 0, 0, 0])), ret::ALLOW);
        assert_eq!(
            filter.verdict(&data(64, [3, 0, 0, 0, 0, 0])),
            ret::ERRNO | 1
        );
    }

    #[test]
    fn arithmetic_slots_and_the_length_work_as_in_classic_bpf() {
        let sums = filter(&[
            (op::LD_LEN, 0, 0, 0),
            (op::ST, 0, 0, 3),
            (op::LDX_MEM, 0, 0, 3),
            (op::LD_IMM, 0, 0, 5),
            (op::ALU | op::ADD | op::X, 0, 0, 0),
            (op::ALU | op::MUL, 0, 0, 2),
            (op::ALU | op::SUB, 0, 0, 8),
            (op::ALU | op::LSH, 0, 0, 4),
            (op::ALU | op::XOR, 0, 0, 1),
            (op::RET_A, 0, 0, 0),
        ])
        .expect("a filter");
        assert_eq!(
            sums.verdict(&data(0, [0; 6])),
            (((64 + 5) * 2 - 8) << 4) ^ 1
        );
        let by_zero = filter(&[
            (op::LDX_IMM, 0, 0, 0),
            (op::ALU | op::DIV | op::X, 0, 0, 0),
            (op::RET_K, 0, 0, ret::ALLOW),
        ])
        .expect("a filter");
        assert_eq!(
            by_zero.verdict(&data(0, [0; 6])),
            0,
            "which kills the thread"
        );
    }

    #[test]
    fn the_most_severe_of_the_filters_decides() {
        let lenient = Rc::new(filter(&[(op::RET_K, 0, 0, ret::ERRNO | 13)]).expect("a filter"));
        let strict = Filter::new(
            &program(&[(op::RET_K, 0, 0, ret::KILL_PROCESS)]),
            Some(Rc::clone(&lenient)),
        )
        .expect("a filter");
        assert_eq!(strict.verdict(&data(1, [0; 6])), ret::KILL_PROCESS);
        let allows = Filter::new(
            &program(&[(op::RET_K, 0, 0, ret::ALLOW)]),
            Some(Rc::clone(&lenient)),
        )
        .expect("a filter");
        assert_eq!(allows.verdict(&data(1, [0; 6])), ret::ERRNO | 13);
        assert_eq!(allows.count(), 2);
        let newest = Rc::new(allows);
        assert!(newest.follows(&lenient) && !lenient.follows(&newest));
    }

    #[test]
    fn a_program_linux_would_not_take_is_refused() {
        let refused = |insns: &[(u16, u8, u8, u32)]| {
            assert_eq!(filter(insns).err(), Some(Errno::EINVAL), "{insns:?}");
        };
        assert_eq!(Filter::new(&[], None).err(), Some(Errno::EINVAL));
        assert_eq!(Filter::new(&[0; 7], None).err(), Some(Errno::EINVAL));
        refused(&[(op::LD_IMM, 0, 0, 0)]);
        // What a packet filter may do and a seccomp filter may not.
        refused(&[(0x28, 0, 0, 0), (op::RET_K, 0, 0, 0)]);
        refused(&[(op::ALU | 0x90, 0, 0, 2), (op::RET_K, 0, 0, 0)]);
        refused(&[(op::LD_ABS, 0, 0, 62), (op::RET_K, 0, 0, 0)]);
        refused(&[(op::LD_ABS, 0, 0, 64), (op::RET_K, 0, 0, 0)]);
        refused(&[(op::JA, 0, 0, 1), (op::RET_K, 0, 0, 0)]);
        refused(&[(op::JMP | op::JEQ, 0, 1, 0), (op::RET_K, 0, 0, 0)]);
        refused(&[(op::ALU | op::DIV, 0, 0, 0), (op::RET_K, 0, 0, 0)]);
        refused(&[(op::ALU | op::RSH, 0, 0, 32), (op::RET_K, 0, 0, 0)]);
        refused(&[(op::ST, 0, 0, 16), (op::RET_K, 0, 0, 0)]);
        refused(&[(op::LD_MEM, 0, 0, 0), (op::RET_K, 0, 0, 0)]);
        // A slot one way wrote and the other did not.
        refused(&[
            (op::JMP | op::JEQ, 0, 1, 0),
            (op::ST, 0, 0, 2),
            (op::LD_MEM, 0, 0, 2),
            (op::RET_K, 0, 0, 0),
        ]);
        let most = vec![(op::RET_K, 0, 0, ret::ALLOW); MAX_PROGRAM];
        assert!(filter(&most).is_ok());
        let too_many = vec![(op::RET_K, 0, 0, ret::ALLOW); MAX_PROGRAM + 1];
        assert_eq!(filter(&too_many).err(), Some(Errno::EINVAL));
    }
}
