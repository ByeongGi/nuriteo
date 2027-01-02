//! An eBPF instruction, and what its numbers mean.

/// The class of an instruction, its low three bits.
pub(super) mod class {
    pub(crate) const LD: u8 = 0;
    pub(crate) const LDX: u8 = 1;
    pub(crate) const ST: u8 = 2;
    pub(crate) const STX: u8 = 3;
    pub(crate) const ALU: u8 = 4;
    pub(crate) const JMP: u8 = 5;
    pub(crate) const JMP32: u8 = 6;
    pub(crate) const ALU64: u8 = 7;
}

/// The operation of an arithmetic instruction or a jump, its high four bits.
pub(super) mod op {
    /// The operand is a register.
    pub(crate) const X: u8 = 0x08;

    pub(crate) const ADD: u8 = 0x00;
    pub(crate) const SUB: u8 = 0x10;
    pub(crate) const MUL: u8 = 0x20;
    pub(crate) const DIV: u8 = 0x30;
    pub(crate) const OR: u8 = 0x40;
    pub(crate) const AND: u8 = 0x50;
    pub(crate) const LSH: u8 = 0x60;
    pub(crate) const RSH: u8 = 0x70;
    pub(crate) const NEG: u8 = 0x80;
    pub(crate) const MOD: u8 = 0x90;
    pub(crate) const XOR: u8 = 0xa0;
    pub(crate) const MOV: u8 = 0xb0;
    pub(crate) const ARSH: u8 = 0xc0;
    /// The bytes of a number in the other order.
    pub(crate) const END: u8 = 0xd0;

    pub(crate) const JA: u8 = 0x00;
    pub(crate) const JEQ: u8 = 0x10;
    pub(crate) const JGT: u8 = 0x20;
    pub(crate) const JGE: u8 = 0x30;
    pub(crate) const JSET: u8 = 0x40;
    pub(crate) const JNE: u8 = 0x50;
    pub(crate) const JSGT: u8 = 0x60;
    pub(crate) const JSGE: u8 = 0x70;
    pub(crate) const CALL: u8 = 0x80;
    pub(crate) const EXIT: u8 = 0x90;
    pub(crate) const JLT: u8 = 0xa0;
    pub(crate) const JLE: u8 = 0xb0;
    pub(crate) const JSLT: u8 = 0xc0;
    pub(crate) const JSLE: u8 = 0xd0;
}

/// How a load or a store finds its bytes, its high three bits.
pub(super) mod mode {
    pub(crate) const ABS: u8 = 0x20;
    pub(crate) const IND: u8 = 0x40;
    pub(crate) const MEM: u8 = 0x60;
    pub(crate) const ATOMIC: u8 = 0xc0;
}

/// What an atomic instruction does, its constant: one of the arithmetic operations with or
/// without [`FETCH`], or one of the two exchanges.
pub(super) mod atomic {
    pub(crate) const FETCH: i32 = 1;
    pub(crate) const XCHG: i32 = 0xe0 | FETCH;
    pub(crate) const CMPXCHG: i32 = 0xf0 | FETCH;
}

/// `ld_imm64`, which is two instructions long, and what its source register says of it.
pub(super) const LOAD_64: u8 = 0x18;
pub(super) const PSEUDO_MAP_FD: usize = 1;
pub(super) const PSEUDO_MAP_VALUE: usize = 2;

/// The registers: `R0` to `R9`, and `R10`, the end of the stack.
pub(super) const REGISTERS: usize = 11;
pub(super) const FRAME: usize = 10;
/// The bytes of the stack.
pub(super) const STACK: usize = 512;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Insn {
    pub(super) code: u8,
    pub(super) to: usize,
    pub(super) from: usize,
    pub(super) off: i16,
    pub(super) imm: i32,
}

impl Insn {
    pub(super) const SIZE: usize = 8;

    /// The instruction `b` is; `b` has 8 bytes.
    pub(super) fn decode(b: &[u8]) -> Self {
        Self {
            code: b[0],
            to: usize::from(b[1] & 15),
            from: usize::from(b[1] >> 4),
            off: i16::from_le_bytes([b[2], b[3]]),
            imm: i32::from_le_bytes([b[4], b[5], b[6], b[7]]),
        }
    }

    pub(super) fn class(self) -> u8 {
        self.code & 7
    }

    /// The operation of arithmetic or of a jump.
    pub(super) fn operation(self) -> u8 {
        self.code & 0xf0
    }

    /// Whether arithmetic or a jump has a register for its operand.
    pub(super) fn by_register(self) -> bool {
        self.code & op::X != 0
    }

    /// How a load or a store finds its bytes, and how many they are.
    pub(super) fn mode(self) -> u8 {
        self.code & 0xe0
    }

    pub(super) fn size(self) -> usize {
        match self.code & 0x18 {
            0x00 => 4,
            0x08 => 2,
            0x10 => 1,
            _ => 8,
        }
    }

    /// The constant, as the 64 bits it stands for.
    pub(super) fn constant(self) -> u64 {
        i64::from(self.imm).cast_unsigned()
    }

    /// The instruction a jump at `pc` goes to, which may be outside of the program.
    pub(super) fn target(self, pc: usize) -> Option<usize> {
        (pc + 1).checked_add_signed(isize::from(self.off))
    }

    /// The registers it reads and those it changes, as bits. Of an instruction there is not,
    /// it reads them all.
    pub(super) fn touches(self) -> (u16, u16) {
        const ARGUMENTS: u16 = 0b11_1110;
        let (to, from) = (1_u16 << self.to.min(15), 1_u16 << self.from.min(15));
        let operand = if self.by_register() { from } else { 0 };
        match (self.class(), self.operation()) {
            (class::LD, _) if self.code == LOAD_64 => (0, to),
            (class::LD, _) => (1 << 6 | from, 1 | ARGUMENTS),
            (class::LDX, _) => (from, to),
            (class::ST, _) => (to, 0),
            // An atomic one may compare with R0 and change it or its source.
            (class::STX, _) if self.mode() == mode::ATOMIC => (to | from | 1, 0),
            (class::STX, _) => (to | from, 0),
            (class::ALU | class::ALU64, op::MOV) => (operand, to),
            (class::ALU | class::ALU64, op::END) => (to, to),
            (class::ALU | class::ALU64, _) => (to | operand, to),
            (_, op::JA) => (0, 0),
            (_, op::CALL) => (ARGUMENTS, 1 | ARGUMENTS),
            (_, op::EXIT) => (1, 0),
            _ => (to | operand, 0),
        }
    }
}

pub(super) fn low(value: u64) -> u32 {
    (value & 0xffff_ffff) as u32
}

/// The low 32 bits of `value` as a number with a sign. Two such numbers compare as their low
/// halves do, with and without the sign.
pub(super) fn sign_extended(value: u64) -> u64 {
    i64::from(low(value).cast_signed()).cast_unsigned()
}

pub(super) fn compute(operation: u8, a: u64, b: u64) -> u64 {
    match operation {
        op::ADD => a.wrapping_add(b),
        op::SUB => a.wrapping_sub(b),
        op::MUL => a.wrapping_mul(b),
        op::DIV => a.checked_div(b).unwrap_or(0),
        op::OR => a | b,
        op::AND => a & b,
        op::LSH => a.wrapping_shl(low(b)),
        op::RSH => a.wrapping_shr(low(b)),
        op::NEG => a.wrapping_neg(),
        op::MOD => a.checked_rem(b).unwrap_or(a),
        op::XOR => a ^ b,
        op::MOV => b,
        _ => a.cast_signed().wrapping_shr(low(b)).cast_unsigned(),
    }
}

/// The same on the low halves; the result has no high half.
pub(super) fn compute_32(operation: u8, a: u64, b: u64) -> u64 {
    let (a, b) = (low(a), low(b));
    u64::from(match operation {
        op::LSH => a.wrapping_shl(b),
        op::RSH => a.wrapping_shr(b),
        op::ARSH => a.cast_signed().wrapping_shr(b).cast_unsigned(),
        op::NEG => a.wrapping_neg(),
        _ => low(compute(operation, u64::from(a), u64::from(b))),
    })
}

/// `END`: the low `bits` of `value`, in the order of the network when `network`. This machine
/// has the other one.
pub(super) fn ordered(value: u64, bits: i32, network: bool) -> u64 {
    match (bits, network) {
        (16, true) => u64::from(low(value).swap_bytes() >> 16),
        (16, false) => value & 0xffff,
        (32, true) => u64::from(low(value).swap_bytes()),
        (32, false) => value & 0xffff_ffff,
        (_, true) => value.swap_bytes(),
        (_, false) => value,
    }
}

/// Whether a jump is made that compares `a` with `b`.
pub(super) fn holds(operation: u8, a: u64, b: u64) -> bool {
    let (signed_a, signed_b) = (a.cast_signed(), b.cast_signed());
    match operation {
        op::JEQ => a == b,
        op::JGT => a > b,
        op::JGE => a >= b,
        op::JSET => a & b != 0,
        op::JNE => a != b,
        op::JSGT => signed_a > signed_b,
        op::JSGE => signed_a >= signed_b,
        op::JLT => a < b,
        op::JLE => a <= b,
        op::JSLT => signed_a < signed_b,
        _ => signed_a <= signed_b,
    }
}
