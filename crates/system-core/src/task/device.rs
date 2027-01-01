//! The programs that say which devices the processes of a control group may use: eBPF of the
//! type `BPF_PROG_TYPE_CGROUP_DEVICE`, which is how version 2 of control groups has what
//! `devices.allow` was.
//!
//! Such a program reads the three words of its context (what is asked for and of which kind
//! of device, its major and its minor number) and returns zero to refuse. That much of eBPF is
//! here: arithmetic, comparisons and jumps forward. There are no maps, no helpers, no loops and
//! no stack.

use std::rc::Rc;

use crate::abi::Errno;
use crate::vfs::DevNumber;

/// `BPF_DEVCG_ACC_*`.
pub(crate) mod access {
    pub(crate) const MKNOD: u32 = 1;
    pub(crate) const READ: u32 = 2;
    pub(crate) const WRITE: u32 = 4;
}

/// `BPF_F_ALLOW_OVERRIDE`: a group below may have a program in place of this one.
pub(crate) const ALLOW_OVERRIDE: u32 = 1;
/// `BPF_F_ALLOW_MULTI`: a group has several, and they are asked along with those below.
pub(crate) const ALLOW_MULTI: u32 = 2;
/// `BPF_F_REPLACE`: in place of the one named.
pub(crate) const REPLACE: u32 = 4;

/// The most instructions taken; Linux takes a million, of which it follows as many.
const LONGEST: usize = 1 << 16;
/// The most programs of one group.
const MOST: usize = 64;
/// `R0` to `R9`. `R10` is the stack, which these programs have no use for.
const REGISTERS: usize = 10;
/// The words of `struct bpf_cgroup_dev_ctx`.
const CONTEXT: usize = 12;

/// The class of an instruction, its low three bits.
mod class {
    pub(super) const LDX: u8 = 1;
    pub(super) const ALU: u8 = 4;
    pub(super) const JMP: u8 = 5;
    pub(super) const JMP32: u8 = 6;
    pub(super) const ALU64: u8 = 7;
}

/// The operation of an arithmetic instruction or a jump, its high four bits.
mod op {
    /// The operand is a register.
    pub(super) const X: u8 = 0x08;

    pub(super) const DIV: u8 = 0x30;
    pub(super) const LSH: u8 = 0x60;
    pub(super) const RSH: u8 = 0x70;
    pub(super) const NEG: u8 = 0x80;
    pub(super) const MOD: u8 = 0x90;
    pub(super) const MOV: u8 = 0xb0;
    pub(super) const ARSH: u8 = 0xc0;

    pub(super) const JA: u8 = 0x00;
    pub(super) const CALL: u8 = 0x80;
    pub(super) const EXIT: u8 = 0x90;
    pub(super) const JSLE: u8 = 0xd0;
}

#[derive(Debug, Clone, Copy)]
struct Insn {
    code: u8,
    to: usize,
    from: usize,
    off: i16,
    imm: i32,
}

/// What is known of the registers before an instruction: which have a number, and which the
/// address of the context.
#[derive(Debug, Clone, Copy)]
struct Known {
    numbers: u16,
    contexts: u16,
}

/// What a program is asked about.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum About {
    Devices,
    /// Packets. It is loaded and goes nowhere: libraries load one to learn whether programs
    /// can be attached to a control group at all. It may not look at the packet.
    Packets,
}

#[derive(Debug)]
pub(crate) struct Program {
    pub(crate) id: u32,
    pub(crate) about: About,
    insns: Vec<Insn>,
}

impl Program {
    /// The program `bytes` are, once it is known to end and to read nothing it may not.
    ///
    /// # Errors
    /// `E2BIG` for a program of no or too many instructions, `EINVAL` for one with an
    /// instruction there is not or a way out of it, `EACCES` for one that reads what it must not.
    pub(crate) fn new(id: u32, about: About, bytes: &[u8]) -> Result<Self, Errno> {
        let count = bytes.len() / 8;
        if count == 0 || count > LONGEST {
            return Err(Errno::E2BIG);
        }
        let insns: Vec<Insn> = bytes
            .chunks_exact(8)
            .map(|b| Insn {
                code: b[0],
                to: usize::from(b[1] & 15),
                from: usize::from(b[1] >> 4),
                off: i16::from_le_bytes([b[2], b[3]]),
                imm: i32::from_le_bytes([b[4], b[5], b[6], b[7]]),
            })
            .collect();
        check(&insns, about)?;
        Ok(Self { id, about, insns })
    }

    /// Whether it lets a process do `access` to the device. Linux takes only a program that
    /// returns 0 or 1; here any number but 0 is a yes.
    fn allows(&self, block: bool, device: DevNumber, access: u32) -> bool {
        let kind = if block { 1 } else { 2 };
        let mut context = [0; CONTEXT];
        context[..4].copy_from_slice(&(access << 16 | kind).to_le_bytes());
        context[4..8].copy_from_slice(&device.major.to_le_bytes());
        context[8..].copy_from_slice(&device.minor.to_le_bytes());
        run(&self.insns, &context) & 0xffff_ffff != 0
    }
}

/// The bytes a load reads, and whether the context has them: a part of the first word, or one
/// of the others whole.
fn loaded(insn: Insn) -> Option<std::ops::Range<usize>> {
    const MEM_W: u8 = 0x61;
    const MEM_H: u8 = 0x69;
    const MEM_B: u8 = 0x71;
    let size = match insn.code {
        MEM_W => 4,
        MEM_H => 2,
        MEM_B => 1,
        _ => return None,
    };
    let at = usize::try_from(insn.off).ok()?;
    let end = at + size;
    (at % size == 0 && end <= CONTEXT && (size == 4 || end <= 4)).then_some(at..end)
}

/// Follows every way through the program. Jumps only go forward, so one pass sees them all.
fn check(insns: &[Insn], about: About) -> Result<(), Errno> {
    let mut known: Vec<Option<Known>> = vec![None; insns.len()];
    known[0] = Some(Known {
        numbers: 0,
        contexts: if about == About::Devices { 1 << 1 } else { 0 },
    });
    for (pc, insn) in insns.iter().enumerate() {
        // An instruction nothing leads to is refused.
        let mut now = known[pc].ok_or(Errno::EINVAL)?;
        if insn.to >= REGISTERS || insn.from >= REGISTERS {
            return Err(Errno::EACCES);
        }
        let number = |register: usize| {
            let has = now.numbers & 1 << register != 0;
            has.then_some(()).ok_or(Errno::EACCES)
        };
        let mut next = true;
        let mut target = None;
        let (operation, by_register) = (insn.code & 0xf0, insn.code & op::X != 0);
        match insn.code & 7 {
            class::LDX => {
                let size_known = matches!(insn.code, 0x61 | 0x69 | 0x71 | 0x79);
                if !size_known || insn.imm != 0 {
                    return Err(Errno::EINVAL);
                }
                if now.contexts & 1 << insn.from == 0 || loaded(*insn).is_none() {
                    return Err(Errno::EACCES);
                }
                now.numbers |= 1 << insn.to;
                now.contexts &= !(1 << insn.to);
            }
            class @ (class::ALU | class::ALU64) => {
                let bits = if class == class::ALU64 { 64 } else { 32 };
                let shift = matches!(operation, op::LSH | op::RSH | op::ARSH);
                let divides = matches!(operation, op::DIV | op::MOD);
                let wrong = operation > op::ARSH
                    || insn.off != 0
                    || (by_register && insn.imm != 0)
                    || (!by_register && insn.from != 0)
                    || (operation == op::NEG && (by_register || insn.imm != 0))
                    || (!by_register && divides && insn.imm == 0)
                    || (!by_register && shift && !(0..bits).contains(&insn.imm));
                if wrong {
                    return Err(Errno::EINVAL);
                }
                let whole = class == class::ALU64 && operation == op::MOV && by_register;
                if whole && now.contexts & 1 << insn.from != 0 {
                    now.contexts |= 1 << insn.to;
                    now.numbers &= !(1 << insn.to);
                } else {
                    if by_register {
                        number(insn.from)?;
                    }
                    if operation != op::MOV {
                        number(insn.to)?;
                    }
                    now.numbers |= 1 << insn.to;
                    now.contexts &= !(1 << insn.to);
                }
            }
            class @ (class::JMP | class::JMP32) => {
                let plain = matches!(operation, op::JA | op::CALL | op::EXIT);
                if operation > op::JSLE || (plain && (class == class::JMP32 || by_register)) {
                    return Err(Errno::EINVAL);
                }
                match operation {
                    op::CALL => return Err(Errno::EINVAL),
                    op::EXIT => {
                        number(0)?;
                        next = false;
                    }
                    _ => {
                        let off = usize::try_from(insn.off).map_err(|_| Errno::EINVAL)?;
                        target = Some(pc + 1 + off);
                        next = operation != op::JA;
                        if next {
                            number(insn.to)?;
                        }
                        if next && by_register {
                            number(insn.from)?;
                        }
                    }
                }
            }
            _ => return Err(Errno::EINVAL),
        }
        for to in next.then_some(pc + 1).into_iter().chain(target) {
            let before = known.get_mut(to).ok_or(Errno::EINVAL)?;
            *before = Some(before.map_or(now, |other| Known {
                numbers: now.numbers & other.numbers,
                contexts: now.contexts & other.contexts,
            }));
        }
    }
    Ok(())
}

/// Runs a checked program; the context's address is never looked at as a number.
fn run(insns: &[Insn], context: &[u8; CONTEXT]) -> u64 {
    let mut registers = [0_u64; REGISTERS];
    let mut pc = 0;
    loop {
        let insn = insns[pc];
        pc += 1;
        let constant = i64::from(insn.imm).cast_unsigned();
        let operand = if insn.code & op::X == 0 {
            constant
        } else {
            registers[insn.from]
        };
        let (operation, value) = (insn.code & 0xf0, registers[insn.to]);
        match insn.code & 7 {
            class::LDX => {
                let mut word = [0; 8];
                let bytes = &context[loaded(insn).expect("checked when loaded")];
                word[..bytes.len()].copy_from_slice(bytes);
                registers[insn.to] = u64::from_le_bytes(word);
            }
            class::ALU64 => registers[insn.to] = compute(operation, value, operand),
            class::ALU => registers[insn.to] = compute_32(operation, value, operand),
            _ if operation == op::EXIT => return registers[0],
            class => {
                // Both as 64 bits with a sign, of which a 32-bit jump looks at the low half.
                let (a, b) = if class == class::JMP32 {
                    (sign_extended(value), sign_extended(operand))
                } else {
                    (value, operand)
                };
                if operation == op::JA || holds(operation, a, b) {
                    pc += usize::from(insn.off.cast_unsigned());
                }
            }
        }
    }
}

/// The low 32 bits of `value` as a number with a sign. Two such numbers compare as their low
/// halves do, with and without the sign.
fn sign_extended(value: u64) -> u64 {
    i64::from(low(value).cast_signed()).cast_unsigned()
}

fn low(value: u64) -> u32 {
    (value & 0xffff_ffff) as u32
}

fn compute(operation: u8, a: u64, b: u64) -> u64 {
    match operation {
        0x00 => a.wrapping_add(b),
        0x10 => a.wrapping_sub(b),
        0x20 => a.wrapping_mul(b),
        op::DIV => a.checked_div(b).unwrap_or(0),
        0x40 => a | b,
        0x50 => a & b,
        op::LSH => a.wrapping_shl(low(b)),
        op::RSH => a.wrapping_shr(low(b)),
        op::NEG => a.wrapping_neg(),
        op::MOD => a.checked_rem(b).unwrap_or(a),
        0xa0 => a ^ b,
        op::MOV => b,
        _ => a.cast_signed().wrapping_shr(low(b)).cast_unsigned(),
    }
}

/// The same on the low halves; the result has no high half.
fn compute_32(operation: u8, a: u64, b: u64) -> u64 {
    let (a, b) = (low(a), low(b));
    u64::from(match operation {
        op::LSH => a.wrapping_shl(b),
        op::RSH => a.wrapping_shr(b),
        op::ARSH => a.cast_signed().wrapping_shr(b).cast_unsigned(),
        _ => low(compute(operation, u64::from(a), u64::from(b))),
    })
}

fn holds(operation: u8, a: u64, b: u64) -> bool {
    let (signed_a, signed_b) = (a.cast_signed(), b.cast_signed());
    match operation {
        0x10 => a == b,
        0x20 => a > b,
        0x30 => a >= b,
        0x40 => a & b != 0,
        0x50 => a != b,
        0x60 => signed_a > signed_b,
        0x70 => signed_a >= signed_b,
        0xa0 => a < b,
        0xb0 => a <= b,
        0xc0 => signed_a < signed_b,
        _ => signed_a <= signed_b,
    }
}

/// The programs of one group, and the flags they were attached with.
#[derive(Debug, Default)]
pub(crate) struct Attached {
    pub(crate) programs: Vec<Rc<Program>>,
    pub(crate) flags: u32,
}

impl Attached {
    /// Attaches `program`, in the place of `replaced` if that is given.
    ///
    /// # Errors
    /// `EPERM` when the group has programs with other flags, `EINVAL` for one it has already,
    /// `ENOENT` when `replaced` is not there, `E2BIG` for too many.
    pub(crate) fn attach(
        &mut self,
        program: Rc<Program>,
        flags: u32,
        replaced: Option<&Rc<Program>>,
    ) -> Result<(), Errno> {
        let kept = flags & (ALLOW_OVERRIDE | ALLOW_MULTI);
        if !self.programs.is_empty() && self.flags != kept {
            return Err(Errno::EPERM);
        }
        let position = |of: &Rc<Program>| self.programs.iter().position(|at| Rc::ptr_eq(at, of));
        let place = if kept & ALLOW_MULTI == 0 {
            (!self.programs.is_empty()).then_some(0)
        } else if position(&program).is_some() {
            return Err(Errno::EINVAL);
        } else {
            let found = replaced.map(|replaced| position(replaced).ok_or(Errno::ENOENT));
            found.transpose()?
        };
        match place {
            Some(place) => self.programs[place] = program,
            None if self.programs.len() >= MOST => return Err(Errno::E2BIG),
            None => self.programs.push(program),
        }
        self.flags = kept;
        Ok(())
    }

    /// Takes `program` away, or without [`ALLOW_MULTI`] the one there is.
    ///
    /// # Errors
    /// `ENOENT` when it is not there, `EINVAL` when it has to be said which.
    pub(crate) fn detach(&mut self, program: Option<&Rc<Program>>) -> Result<(), Errno> {
        let place = if self.flags & ALLOW_MULTI == 0 {
            (!self.programs.is_empty()).then_some(0)
        } else {
            let program = program.ok_or(Errno::EINVAL)?;
            self.programs.iter().position(|at| Rc::ptr_eq(at, program))
        };
        self.programs.remove(place.ok_or(Errno::ENOENT)?);
        if self.programs.is_empty() {
            self.flags = 0;
        }
        Ok(())
    }

    /// Whether all of them let a process do `access`.
    pub(crate) fn allow(&self, block: bool, device: DevNumber, access: u32) -> bool {
        let mut programs = self.programs.iter();
        programs.all(|program| program.allows(block, device, access))
    }
}

#[cfg(test)]
mod tests {
    use super::{About, Program, access};
    use crate::abi::Errno;
    use crate::vfs::DevNumber;

    fn insn(code: u8, to: u8, from: u8, off: i16, imm: i32) -> [u8; 8] {
        let [o0, o1] = off.to_le_bytes();
        let [i0, i1, i2, i3] = imm.to_le_bytes();
        [code, from << 4 | to, o0, o1, i0, i1, i2, i3]
    }

    fn program(insns: &[[u8; 8]]) -> Result<Program, Errno> {
        Program::new(1, About::Devices, &insns.concat())
    }

    const EXIT: u8 = 0x95;
    const MOV: u8 = 0xb7;
    const MOV_32_X: u8 = 0xbc;

    #[test]
    fn a_program_reads_what_is_asked_and_of_which_device() {
        // Reading and writing of the character device 1:3, and nothing else.
        let made = program(&[
            insn(0x61, 2, 1, 0, 0),
            insn(0x54, 2, 0, 0, 0xffff),
            insn(0x61, 3, 1, 0, 0),
            insn(0x74, 3, 0, 0, 16),
            insn(0x61, 4, 1, 4, 0),
            insn(0x61, 5, 1, 8, 0),
            insn(0x55, 2, 0, 6, 2),
            insn(MOV_32_X, 1, 3, 0, 0),
            insn(0x54, 1, 0, 0, 6),
            insn(0x5d, 1, 3, 3, 0),
            insn(0x55, 4, 0, 2, 1),
            insn(0x55, 5, 0, 1, 3),
            insn(0x05, 0, 0, 2, 0),
            insn(MOV, 0, 0, 0, 0),
            insn(EXIT, 0, 0, 0, 0),
            insn(MOV, 0, 0, 0, 1),
            insn(EXIT, 0, 0, 0, 0),
        ])
        .expect("a program");
        let null = DevNumber { major: 1, minor: 3 };
        let zero = DevNumber { major: 1, minor: 5 };
        assert!(made.allows(false, null, access::READ | access::WRITE));
        assert!(!made.allows(false, null, access::MKNOD));
        assert!(!made.allows(true, null, access::READ));
        assert!(!made.allows(false, zero, access::READ));
    }

    #[test]
    fn arithmetic_is_of_64_or_32_bits() {
        let result = |insns: &[[u8; 8]]| {
            let all = [insns, &[insn(EXIT, 0, 0, 0, 0)]].concat();
            let made = program(&all).expect("a program");
            super::run(&made.insns, &[0; 12])
        };
        let minus_one = insn(MOV, 0, 0, 0, -1);
        assert_eq!(result(&[minus_one]), u64::MAX);
        assert_eq!(result(&[minus_one, insn(0x04, 0, 0, 0, 0)]), 0xffff_ffff);
        assert_eq!(result(&[minus_one, insn(0x77, 0, 0, 0, 60)]), 15);
        assert_eq!(result(&[minus_one, insn(0xc4, 0, 0, 0, 4)]), 0xffff_ffff);
        assert_eq!(result(&[minus_one, insn(0x74, 0, 0, 0, 28)]), 15);
        // Division by a register that is zero gives zero, and the remainder is the number.
        let zero = insn(MOV, 2, 0, 0, 0);
        assert_eq!(result(&[minus_one, zero, insn(0x3f, 0, 2, 0, 0)]), 0);
        assert_eq!(result(&[minus_one, zero, insn(0x9f, 0, 2, 0, 0)]), u64::MAX);
        // Below zero with a sign, far above it without; the same of the low halves.
        for jump in [0xc5, 0x25, 0xc6, 0x26] {
            let skips = [minus_one, insn(jump, 0, 0, 1, 0), insn(MOV, 0, 0, 0, 7)];
            assert_eq!(result(&skips), u64::MAX, "{jump:#x}");
        }
    }

    #[test]
    fn a_program_linux_would_not_take_is_refused() {
        let exit = insn(EXIT, 0, 0, 0, 0);
        let one = insn(MOV, 0, 0, 0, 1);
        let error = |insns: &[[u8; 8]]| program(insns).expect_err("refused");
        assert_eq!(error(&[]), Errno::E2BIG);
        // No way out, a loop, an instruction nothing leads to, a helper, one there is not.
        assert_eq!(error(&[one]), Errno::EINVAL);
        assert_eq!(error(&[one, insn(0x05, 0, 0, -1, 0), exit]), Errno::EINVAL);
        assert_eq!(error(&[one, exit, exit]), Errno::EINVAL);
        assert_eq!(error(&[insn(0x85, 0, 0, 0, 1), exit]), Errno::EINVAL);
        assert_eq!(error(&[insn(0xff, 0, 0, 0, 0), exit]), Errno::EINVAL);
        assert_eq!(error(&[one, insn(0x37, 0, 0, 0, 0), exit]), Errno::EINVAL);
        // A register without a value, on one way or on all; what is behind the context; the
        // address of the context as a number.
        assert_eq!(error(&[exit]), Errno::EACCES);
        let maybe = [insn(MOV, 2, 0, 0, 1), insn(0x55, 2, 0, 1, 0), one, exit];
        assert_eq!(error(&maybe), Errno::EACCES);
        assert_eq!(error(&[insn(0x61, 0, 1, 12, 0), exit]), Errno::EACCES);
        assert_eq!(error(&[insn(0x71, 0, 1, 5, 0), exit]), Errno::EACCES);
        assert_eq!(error(&[insn(0xbf, 0, 1, 0, 0), exit]), Errno::EACCES);
        assert_eq!(error(&[insn(0x61, 0, 10, 0, 0), exit]), Errno::EACCES);
    }
}
