//! A user-mode RV64GC interpreter: the CPU under Linux programs built for riscv64.
//!
//! [`Cpu::run`] executes instructions against a [`Memory`] until one needs the host: `ecall`
//! (a system call, which the caller answers through the registers), `ebreak`, an instruction
//! outside those below, or an access to a page the program may not read, write or run. There is
//! no privileged state.
//!
//! The instructions are those of RV64IMAFDC with Zicsr (of `fcsr` and the user counters) and
//! Zifencei; of what the RVA22 and RVA23 profiles add for programs, all but the vectors: Zba,
//! Zbb, Zbs, Zicond, Zfa, Zfhmin (and Zfh), Zcb, Zicbom, Zicbop, Zicboz, Zimop, Zcmop, Zawrs,
//! Zihintntl and Zihintpause; and Zbc and Zbkb. `cbo.inval`, which Linux does not let programs
//! have, is none of them. What of these is not in this file is in `bits`, `compressed` and `extra`.
//! A host tells programs of them: `riscv_hwprobe` in packages/process-runtime/src/elf/host.ts,
//! and `/proc/cpuinfo` in crates/system-core/src/identity.rs.
//!
//! A [`Cpu`] is one hart. Several may run at once over the same [`Memory`], each on a thread of
//! its own: the A extension's instructions are atomic on the host, and an `sc` succeeds when the
//! word still holds what its `lr` read.
//!
//! Built for `wasm32-unknown-unknown`, the crate exports a machine per memory (see `wasm`).

mod bits;
mod compressed;
mod extra;
mod float;
mod fused;
mod memory;
mod quick;
mod soft;
mod vector;
mod vector_float;
#[cfg(target_arch = "wasm32")]
mod wasm;

pub use compressed::expand;
pub use memory::{
    BLOCK, Fault, Memory, OWN_PAGES, PAGE, WINDOW, WINDOW_PAGES, WINDOW_SIZE, access,
};

use core::sync::atomic::Ordering::SeqCst;
use core::sync::atomic::{AtomicI32, AtomicI64, AtomicU32, AtomicU64, fence};

use float::{bits_double, box_bits, box_single, double, single};
use quick::Operation;
use soft::{DOUBLE, HALF, Round, SINGLE};
use vector::Refused;

/// Set in [`Cpu::fcsr`] above the register's eight bits once the program has written it or
/// read the flags: from then on the hart's arithmetic is that of `soft`, which raises them.
pub const PRECISE: u64 = 1 << 32;

/// The same word as a signed one, for `amomin` and `amomax`.
fn signed64(cell: &AtomicU64) -> &AtomicI64 {
    // SAFETY: the two types have the same size, alignment and validity.
    unsafe { &*core::ptr::from_ref(cell).cast() }
}

fn signed32(cell: &AtomicU32) -> &AtomicI32 {
    // SAFETY: as for `signed64`.
    unsafe { &*core::ptr::from_ref(cell).cast() }
}

/// Why [`Cpu::run`] returned.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum Exit {
    /// The instruction budget ran out; `pc` is the next instruction.
    Budget = 0,
    /// `ecall`: the system call is in `a7` and `a0` to `a5`; `pc` is past the instruction.
    Ecall = 1,
    /// `ebreak`; `pc` is at the instruction.
    Break = 2,
    /// An instruction the interpreter does not have; `pc` is at it.
    Illegal = 3,
    /// An access the program may not make, at the address in [`Cpu::fault`], or an atomic one at
    /// an unaligned address; `pc` is at the instruction, which did nothing.
    Fault = 4,
    /// `fence.i`: the program changed its code; `pc` is past the instruction.
    Flush = 5,
    /// [`Cpu::run_watched`] only: the watcher stopped the hart after a jump or a taken branch,
    /// because the host has a translation of the code at `pc`.
    Jump = 6,
    /// [`Cpu::run_watched`] only: as [`Exit::Jump`], because the code at `pc` runs often.
    Hot = 7,
}

/// The register state of the hart. The layout is fixed: the wasm host reads and writes it in place.
#[derive(Debug, Clone)]
#[repr(C)]
pub struct Cpu {
    /// `x0` to `x31`; `x0` stays zero.
    pub x: [u64; 32],
    /// `f0` to `f31` as bit patterns.
    pub f: [u64; 32],
    /// The next instruction.
    pub pc: u64,
    /// `fcsr`: the exception flags in bits 0 to 4 and the rounding mode in bits 5 to 7, and
    /// [`PRECISE`] above them.
    pub fcsr: u64,
    /// The address of the last [`Exit::Fault`].
    pub fault: u64,
    /// The address `lr` reserved, or `u64::MAX`.
    pub reservation: u64,
    /// Instructions executed so far.
    pub executed: u64,
    /// What `lr` read at [`Cpu::reservation`], sign-extended as `rd` got it.
    pub reserved: u64,
    /// Whether the vector instructions are there: 0 in a program that was denied them, where they
    /// are illegal ones, 1 when they are, and 3 once one ran.
    pub vectors: u64,
    /// The index of the element a vector instruction starts with.
    pub vstart: u64,
    /// How many elements they work on.
    pub vl: u64,
    /// The width of the elements and the registers of a group, as `vsetvl` takes them.
    pub vtype: u64,
    /// `vxsat` in the lowest bit, `vxrm` above it.
    pub vcsr: u64,
    /// `v0` to `v31`, two words each.
    pub v: [u64; 64],
}

/// The expansion of every 16-bit instruction, so decoding one is a load.
#[derive(Debug)]
pub struct Tables {
    expanded: Box<[u32]>,
}

impl Tables {
    /// Builds the tables.
    #[must_use]
    pub fn new() -> Self {
        Self {
            expanded: (0..=u16::MAX).map(expand).collect(),
        }
    }
}

impl Default for Tables {
    fn default() -> Self {
        Self::new()
    }
}

/// What one instruction asks of the loop.
enum Step {
    Next,
    /// A jump or a taken branch: the next instruction is not the one after.
    Jumped,
    Leave(Exit),
}

const NO_RESERVATION: u64 = u64::MAX;
/// Zihintpause's hint that this is a loop waiting for another hart.
const PAUSE: u32 = 0x0100_000f;
/// The `funct5` of `lr`, the one instruction of the A extension that stores nothing. The others
/// fault where the program may not write, also an `sc` that would not store.
const LR: u32 = 2;

impl Default for Cpu {
    fn default() -> Self {
        Self::new()
    }
}

impl Cpu {
    /// A hart with every register zero.
    #[must_use]
    pub const fn new() -> Self {
        Self {
            x: [0; 32],
            f: [0; 32],
            pc: 0,
            fcsr: 0,
            fault: 0,
            reservation: NO_RESERVATION,
            executed: 0,
            reserved: 0,
            vectors: 1,
            vstart: 0,
            vl: 0,
            vtype: vector::ILL,
            vcsr: 0,
            v: [0; 64],
        }
    }

    /// Executes up to `budget` instructions.
    pub fn run(&mut self, memory: &Memory, tables: &Tables, budget: u64) -> Exit {
        self.run_watched(memory, tables, budget, |_| None)
    }

    /// Executes up to `budget` instructions, asking `watch` after every jump and taken branch
    /// whether to stop there: it is given the target, which is where a basic block starts.
    #[inline(always)]
    pub fn run_watched(
        &mut self,
        memory: &Memory,
        tables: &Tables,
        budget: u64,
        mut watch: impl FnMut(u64) -> Option<Exit>,
    ) -> Exit {
        let mut left = budget;
        // A host may set any address; the machine's register has no lowest bit.
        self.pc &= !1;
        let exit = loop {
            if left == 0 {
                break Exit::Budget;
            }
            left -= 1;
            match self.step(memory, tables) {
                Ok(Step::Next) => {}
                Ok(Step::Jumped) => {
                    if let Some(exit) = watch(self.pc) {
                        break exit;
                    }
                }
                Ok(Step::Leave(exit)) => break exit,
                Err(Fault(addr)) => {
                    self.fault = addr;
                    break Exit::Fault;
                }
            }
        };
        self.executed += budget - left;
        exit
    }

    #[inline(always)]
    fn set(&mut self, rd: usize, value: u64) {
        if rd != 0 {
            self.x[rd] = value;
        }
    }

    #[inline(always)]
    fn step(&mut self, memory: &Memory, tables: &Tables) -> Result<Step, Fault> {
        let pc = self.pc;
        let word = memory.fetch(pc)?;
        let (insn, len) = if word & 3 == 3 {
            (word, 4)
        } else {
            (tables.expanded[usize::from(word as u16)], 2)
        };
        let rd = ((insn >> 7) & 31) as usize;
        let rs1 = ((insn >> 15) & 31) as usize;
        let rs2 = ((insn >> 20) & 31) as usize;
        let f3 = (insn >> 12) & 7;
        let f7 = insn >> 25;
        let imm_i = i64::from((insn as i32) >> 20) as u64;
        let a = self.x[rs1];
        let b = self.x[rs2];
        let next = pc.wrapping_add(len);
        match insn & 0x7f {
            0x37 => self.set(rd, i64::from((insn & 0xffff_f000) as i32) as u64),
            0x17 => self.set(
                rd,
                pc.wrapping_add(i64::from((insn & 0xffff_f000) as i32) as u64),
            ),
            0x6f => {
                let imm = (((insn as i32) >> 31) << 20) as u32
                    | (insn & 0xf_f000)
                    | ((insn >> 20) & 1) << 11
                    | ((insn >> 21) & 0x3ff) << 1;
                self.set(rd, next);
                self.pc = pc.wrapping_add(i64::from(imm as i32) as u64);
                return Ok(Step::Jumped);
            }
            0x67 => {
                let target = a.wrapping_add(imm_i) & !1;
                self.set(rd, next);
                self.pc = target;
                return Ok(Step::Jumped);
            }
            0x63 => {
                let taken = match f3 {
                    0 => a == b,
                    1 => a != b,
                    4 => (a as i64) < (b as i64),
                    5 => (a as i64) >= (b as i64),
                    6 => a < b,
                    7 => a >= b,
                    _ => return Ok(Step::Leave(Exit::Illegal)),
                };
                if taken {
                    let imm = (((insn as i32) >> 31) << 12) as u32
                        | ((insn >> 7) & 1) << 11
                        | ((insn >> 25) & 0x3f) << 5
                        | ((insn >> 8) & 0xf) << 1;
                    self.pc = pc.wrapping_add(i64::from(imm as i32) as u64);
                    return Ok(Step::Jumped);
                }
            }
            0x03 => {
                let addr = a.wrapping_add(imm_i);
                let value = match f3 {
                    0 => i64::from(memory.read8(addr)? as i8) as u64,
                    1 => i64::from(memory.read16(addr)? as i16) as u64,
                    2 => i64::from(memory.read32(addr)? as i32) as u64,
                    3 => memory.read64(addr)?,
                    4 => u64::from(memory.read8(addr)?),
                    5 => u64::from(memory.read16(addr)?),
                    6 => u64::from(memory.read32(addr)?),
                    _ => return Ok(Step::Leave(Exit::Illegal)),
                };
                self.set(rd, value);
            }
            0x23 => {
                let imm =
                    i64::from((((insn as i32) >> 25) << 5) | ((insn >> 7) & 31) as i32) as u64;
                let addr = a.wrapping_add(imm);
                match f3 {
                    0 => memory.write8(addr, b as u8)?,
                    1 => memory.write16(addr, b as u16)?,
                    2 => memory.write32(addr, b as u32)?,
                    3 => memory.write64(addr, b)?,
                    _ => return Ok(Step::Leave(Exit::Illegal)),
                }
            }
            0x13 => {
                let shamt = (insn >> 20) & 63;
                let value = match f3 {
                    0 => a.wrapping_add(imm_i),
                    1 if f7 >> 1 == 0 => a << shamt,
                    2 => u64::from((a as i64) < (imm_i as i64)),
                    3 => u64::from(a < imm_i),
                    4 => a ^ imm_i,
                    5 if f7 >> 1 == 0 => a >> shamt,
                    5 if f7 >> 1 == 0x10 => ((a as i64) >> shamt) as u64,
                    6 => a | imm_i,
                    7 => a & imm_i,
                    _ => match bits::op_imm(insn >> 20, f3, a) {
                        Some(value) => value,
                        None => return Ok(Step::Leave(Exit::Illegal)),
                    },
                };
                self.set(rd, value);
            }
            0x1b => {
                let shamt = (insn >> 20) & 31;
                let word = a as u32;
                let value = match (f3, f7) {
                    (0, _) => word.wrapping_add(imm_i as u32),
                    (1, 0) => word << shamt,
                    (5, 0) => word >> shamt,
                    (5, 0x20) => ((word as i32) >> shamt) as u32,
                    _ => {
                        let Some(value) = bits::op_imm_32(insn >> 20, f3, a) else {
                            return Ok(Step::Leave(Exit::Illegal));
                        };
                        self.set(rd, value);
                        self.pc = next;
                        return Ok(Step::Next);
                    }
                };
                self.set(rd, i64::from(value as i32) as u64);
            }
            0x33 => {
                let value = match (f7, f3) {
                    (0, 0) => a.wrapping_add(b),
                    (0x20, 0) => a.wrapping_sub(b),
                    (0, 1) => a << (b & 63),
                    (0, 2) => u64::from((a as i64) < (b as i64)),
                    (0, 3) => u64::from(a < b),
                    (0, 4) => a ^ b,
                    (0, 5) => a >> (b & 63),
                    (0x20, 5) => ((a as i64) >> (b & 63)) as u64,
                    (0, 6) => a | b,
                    (0, 7) => a & b,
                    (1, 0) => a.wrapping_mul(b),
                    (1, 1) => ((i128::from(a as i64) * i128::from(b as i64)) >> 64) as u64,
                    (1, 2) => ((i128::from(a as i64) * i128::from(b)) >> 64) as u64,
                    (1, 3) => ((u128::from(a) * u128::from(b)) >> 64) as u64,
                    (1, 4) => match b as i64 {
                        0 => u64::MAX,
                        divisor => (a as i64).wrapping_div(divisor) as u64,
                    },
                    (1, 5) => a.checked_div(b).unwrap_or(u64::MAX),
                    (1, 6) => match b as i64 {
                        0 => a,
                        divisor => (a as i64).wrapping_rem(divisor) as u64,
                    },
                    (1, 7) => a.checked_rem(b).unwrap_or(a),
                    _ => match bits::op(f7, f3, a, b) {
                        Some(value) => value,
                        None => return Ok(Step::Leave(Exit::Illegal)),
                    },
                };
                self.set(rd, value);
            }
            0x3b => {
                let (long, other) = (a, b);
                let (a, b) = (a as u32, b as u32);
                let value = match (f7, f3) {
                    (0, 0) => a.wrapping_add(b),
                    (0x20, 0) => a.wrapping_sub(b),
                    (0, 1) => a << (b & 31),
                    (0, 5) => a >> (b & 31),
                    (0x20, 5) => ((a as i32) >> (b & 31)) as u32,
                    (1, 0) => a.wrapping_mul(b),
                    (1, 4) => match b as i32 {
                        0 => u32::MAX,
                        divisor => (a as i32).wrapping_div(divisor) as u32,
                    },
                    (1, 5) => a.checked_div(b).unwrap_or(u32::MAX),
                    (1, 6) => match b as i32 {
                        0 => a,
                        divisor => (a as i32).wrapping_rem(divisor) as u32,
                    },
                    (1, 7) => a.checked_rem(b).unwrap_or(a),
                    _ => {
                        let Some(value) = bits::op_32(f7, f3, long, other) else {
                            return Ok(Step::Leave(Exit::Illegal));
                        };
                        self.set(rd, value);
                        self.pc = next;
                        return Ok(Step::Next);
                    }
                };
                self.set(rd, i64::from(value as i32) as u64);
            }
            // fence.i: the program wrote code, which a host that translated the old code must know.
            0x0f if f3 == 1 => {
                self.pc = next;
                return Ok(Step::Leave(Exit::Flush));
            }
            // fence: the accesses are the host's plain ones, which it may let others see in
            // another order. `pause` is encoded as one that orders nothing.
            0x0f if f3 == 0 => {
                if insn != PAUSE {
                    fence(SeqCst);
                }
            }
            0x0f => match (f3, insn >> 20, rd) {
                // cbo.clean and cbo.flush, cbo.zero
                (2, 1 | 2, 0) => memory.manage_block(a)?,
                (2, 4, 0) => memory.zero_block(a)?,
                _ => return Ok(Step::Leave(Exit::Illegal)),
            },
            0x73 => match (insn, f3) {
                (0x73, _) => {
                    self.pc = next;
                    return Ok(Step::Leave(Exit::Ecall));
                }
                (0x0010_0073, _) => return Ok(Step::Leave(Exit::Break)),
                // wrs.nto and wrs.sto may end their wait at any time, and here do at once.
                (0x00d0_0073 | 0x01d0_0073, _) => {}
                // Zimop's mop.r.n and mop.rr.n write zero.
                (_, 4)
                    if insn & 0xb3c0_0000 == 0x81c0_0000 || insn & 0xb200_0000 == 0x8200_0000 =>
                {
                    self.set(rd, 0);
                }
                (_, 0 | 4) => return Ok(Step::Leave(Exit::Illegal)),
                _ => {
                    let Some(value) = self.csr(insn, rd, rs1, f3) else {
                        return Ok(Step::Leave(Exit::Illegal));
                    };
                    self.set(rd, value);
                }
            },
            0x2f => {
                // The host's atomics are ordered among each other. With `aq` and `rl` one is for
                // plain accesses too, and as a whole: ARM's would let a load after it go before
                // its store.
                let (reserves, acquires, releases) =
                    (insn >> 27 == LR, insn & 1 << 26 != 0, insn & 1 << 25 != 0);
                if reserves && releases {
                    fence(SeqCst);
                }
                let Some(value) = self.atomic(memory, insn, a, b)? else {
                    return Ok(Step::Leave(Exit::Illegal));
                };
                if acquires && !reserves {
                    fence(SeqCst);
                }
                self.set(rd, value);
            }
            0x57 | 0x07 | 0x27 if insn & 0x7f == 0x57 || matches!(f3, 0 | 5..=7) => {
                let ran = if insn & 0x7f == 0x57 {
                    self.vector(insn)
                } else {
                    self.vector_memory(memory, insn, insn & 0x20 != 0)
                };
                match ran {
                    Ok(()) => {}
                    Err(Refused::Illegal) => return Ok(Step::Leave(Exit::Illegal)),
                    Err(Refused::Fault(addr)) => return Err(Fault(addr)),
                }
            }
            0x07 => {
                let addr = a.wrapping_add(imm_i);
                self.f[rd] = match f3 {
                    1 => HALF.boxed(u64::from(memory.read16(addr)?)),
                    2 => box_bits(memory.read32(addr)?),
                    3 => memory.read64(addr)?,
                    _ => return Ok(Step::Leave(Exit::Illegal)),
                };
            }
            0x27 => {
                let imm =
                    i64::from((((insn as i32) >> 25) << 5) | ((insn >> 7) & 31) as i32) as u64;
                let addr = a.wrapping_add(imm);
                match f3 {
                    1 => memory.write16(addr, self.f[rs2] as u16)?,
                    2 => memory.write32(addr, self.f[rs2] as u32)?,
                    3 => memory.write64(addr, self.f[rs2])?,
                    _ => return Ok(Step::Leave(Exit::Illegal)),
                }
            }
            0x43 | 0x47 | 0x4b | 0x4f => {
                if !self.multiply_add(insn) {
                    return Ok(Step::Leave(Exit::Illegal));
                }
            }
            0x53 => {
                if !self.float(insn, rd, rs1, rs2, f3, f7) && !self.float_extra(insn) {
                    return Ok(Step::Leave(Exit::Illegal));
                }
            }
            _ => return Ok(Step::Leave(Exit::Illegal)),
        }
        self.pc = next;
        Ok(Step::Next)
    }

    /// Executes one instruction of OP-FP or of the fused multiply-adds, whose operands and
    /// result are registers alone, and leaves `pc` where it is; false when `insn` is none.
    pub fn compute(&mut self, insn: u32) -> bool {
        let field = |at: u32| ((insn >> at) & 31) as usize;
        match insn & 0x7f {
            0x57 => self.vector(insn).is_ok(),
            0x43 | 0x47 | 0x4b | 0x4f => self.multiply_add(insn),
            0x53 => {
                let (f3, f7) = ((insn >> 12) & 7, insn >> 25);
                self.float(insn, field(7), field(15), field(20), f3, f7) || self.float_extra(insn)
            }
            _ => false,
        }
    }

    /// Zicsr on the floating-point CSRs and the user counters; the old value, or `None` for any other CSR.
    fn csr(&mut self, insn: u32, rd: usize, rs1: usize, f3: u32) -> Option<u64> {
        let csr = insn >> 20;
        let old = match csr {
            1 => self.fcsr & 0x1f,
            2 => (self.fcsr >> 5) & 7,
            3 => self.fcsr & 0xff,
            // cycle, time and instret all count instructions.
            0xc00..=0xc02 => self.executed,
            _ => self.vector_csr(csr)?,
        };
        // A program that looks at the flags, or sets them or the rounding mode, gets them
        // right from here on. Reading the rounding mode alone asks for nothing.
        if csr == 1 || csr == 3 {
            self.fcsr |= PRECISE;
        }
        let operand = if f3 & 4 == 0 { self.x[rs1] } else { rs1 as u64 };
        // csrrs and csrrc with a zero operand only read.
        let new = match f3 & 3 {
            1 => operand,
            2 if rs1 != 0 => old | operand,
            3 if rs1 != 0 => old & !operand,
            _ => return Some(old),
        };
        let _ = rd;
        match csr {
            1 => self.fcsr = (self.fcsr & !0x1f) | (new & 0x1f),
            // A C library puts the mode back that it found, which tells it nothing of the flags.
            2 if (old | new) & 7 == 0 => return Some(old),
            2 => self.fcsr = (self.fcsr & !0xe0) | ((new & 7) << 5),
            3 => self.fcsr = new & 0xff,
            _ => {
                self.set_vector_csr(csr, new)?;
                return Some(old);
            }
        }
        self.fcsr |= PRECISE;
        Some(old)
    }

    /// Whether the hart looked at its exception flags, so that they have to be right.
    const fn raises(&self) -> bool {
        self.fcsr & PRECISE != 0
    }

    /// Accrues exception flags. Until the hart looks at its flags none are, as those of ordinary
    /// operations are not found out.
    pub(crate) const fn raise(&mut self, flags: u64) {
        if self.fcsr & PRECISE != 0 {
            self.fcsr |= flags;
        }
    }

    /// The A extension; the value for `rd`, or `None` for an encoding it does not have.
    fn atomic(
        &mut self,
        memory: &Memory,
        insn: u32,
        addr: u64,
        src: u64,
    ) -> Result<Option<u64>, Fault> {
        let wide = match (insn >> 12) & 7 {
            2 => false,
            3 => true,
            _ => return Ok(None),
        };
        let funct5 = insn >> 27;
        if addr >= WINDOW {
            return self.far_atomic(memory, funct5, wide, addr, src);
        }
        Ok(Some(if wide {
            let cell = memory.atomic64(addr, funct5 != LR)?;
            match funct5 {
                // lr
                2 => {
                    self.reservation = addr;
                    self.reserved = cell.load(SeqCst);
                    self.reserved
                }
                // sc
                3 => {
                    let held = self.reservation == addr;
                    self.reservation = NO_RESERVATION;
                    u64::from(
                        !(held
                            && cell
                                .compare_exchange(self.reserved, src, SeqCst, SeqCst)
                                .is_ok()),
                    )
                }
                1 => cell.swap(src, SeqCst),
                0 => cell.fetch_add(src, SeqCst),
                4 => cell.fetch_xor(src, SeqCst),
                12 => cell.fetch_and(src, SeqCst),
                8 => cell.fetch_or(src, SeqCst),
                16 => signed64(cell).fetch_min(src as i64, SeqCst) as u64,
                20 => signed64(cell).fetch_max(src as i64, SeqCst) as u64,
                24 => cell.fetch_min(src, SeqCst),
                28 => cell.fetch_max(src, SeqCst),
                _ => return Ok(None),
            }
        } else {
            let cell = memory.atomic32(addr, funct5 != LR)?;
            let src = src as u32;
            let old = match funct5 {
                2 => {
                    self.reservation = addr;
                    let value = cell.load(SeqCst);
                    self.reserved = u64::from(value);
                    value
                }
                3 => {
                    let held = self.reservation == addr;
                    self.reservation = NO_RESERVATION;
                    let stored = held
                        && cell
                            .compare_exchange(self.reserved as u32, src, SeqCst, SeqCst)
                            .is_ok();
                    return Ok(Some(u64::from(!stored)));
                }
                1 => cell.swap(src, SeqCst),
                0 => cell.fetch_add(src, SeqCst),
                4 => cell.fetch_xor(src, SeqCst),
                12 => cell.fetch_and(src, SeqCst),
                8 => cell.fetch_or(src, SeqCst),
                16 => signed32(cell).fetch_min(src as i32, SeqCst) as u32,
                20 => signed32(cell).fetch_max(src as i32, SeqCst) as u32,
                24 => cell.fetch_min(src, SeqCst),
                28 => cell.fetch_max(src, SeqCst),
                _ => return Ok(None),
            };
            i64::from(old as i32) as u64
        }))
    }

    /// [`Self::atomic`] on a word of the memory processes share.
    #[cold]
    #[allow(clippy::cast_possible_truncation, clippy::cast_possible_wrap)]
    fn far_atomic(
        &mut self,
        memory: &Memory,
        funct5: u32,
        wide: bool,
        addr: u64,
        src: u64,
    ) -> Result<Option<u64>, Fault> {
        let cell = memory.far_cell(addr, wide, funct5 != LR)?;
        // A 32-bit word is its 32 bits here, and sign-extended in `rd`.
        let narrow = |value: u64| u64::from(value as u32);
        let extended = |value: u64| {
            if wide {
                value
            } else {
                i64::from(value as u32 as i32) as u64
            }
        };
        let src = if wide { src } else { narrow(src) };
        let signed = |value: u64| extended(value) as i64;
        let change: fn(u64, u64) -> u64 = match funct5 {
            // lr
            2 => {
                self.reservation = addr;
                self.reserved = cell.load();
                return Ok(Some(extended(self.reserved)));
            }
            // sc
            3 => {
                let held = self.reservation == addr;
                self.reservation = NO_RESERVATION;
                return Ok(Some(u64::from(!(held && cell.replace(self.reserved, src)))));
            }
            1 => |_, src| src,
            0 => u64::wrapping_add,
            4 => |old, src| old ^ src,
            12 => |old, src| old & src,
            8 => |old, src| old | src,
            24 => u64::min,
            28 => u64::max,
            16 | 20 => {
                let least = funct5 == 16;
                let old = cell.update(|old| {
                    if (signed(old) < signed(src)) == least {
                        old
                    } else {
                        src
                    }
                });
                return Ok(Some(extended(old)));
            }
            _ => return Ok(None),
        };
        Ok(Some(extended(cell.update(|old| change(old, src)))))
    }

    /// `fmadd`, `fmsub`, `fnmsub` and `fnmadd`; false for an encoding that is none.
    #[inline(always)]
    fn multiply_add(&mut self, insn: u32) -> bool {
        let field = |at: u32| ((insn >> at) & 31) as usize;
        let f3 = (insn >> 12) & 7;
        let (x, y, z) = (
            self.f[field(15)],
            self.f[field(20)],
            self.f[(insn >> 27) as usize],
        );
        // The product's and the addend's signs.
        let (negate_product, negate_addend) = match insn & 0x7f {
            0x43 => (false, false),
            0x47 => (false, true),
            0x4b => (true, false),
            _ => (true, true),
        };
        let wide = match (insn >> 25) & 3 {
            0 => false,
            1 => true,
            2 => return self.fused_half(insn, negate_product, negate_addend),
            _ => return false,
        };
        if (self.fcsr >> 5) & 7 != 0 || (f3 != 0 && f3 != 7) {
            let Some(mode) = self.rounding(f3) else {
                return false;
            };
            let (format, sign) = if wide {
                (DOUBLE, 1 << 63)
            } else {
                (SINGLE, 1 << 31)
            };
            let x = format.read(x) ^ if negate_product { sign } else { 0 };
            let z = format.read(z) ^ if negate_addend { sign } else { 0 };
            let (value, flags) = format.fused(x, format.read(y), z, mode, true);
            self.raise(flags);
            self.f[field(7)] = format.boxed(value);
            return true;
        }
        let precise = self.fcsr & PRECISE != 0;
        self.f[field(7)] = if wide {
            let x = if negate_product {
                -double(x)
            } else {
                double(x)
            };
            let (y, z) = (
                double(y),
                if negate_addend { -double(z) } else { double(z) },
            );
            if precise {
                self.raise(quick::fused(x, y, z));
            }
            bits_double(fused::fused(x, y, z))
        } else {
            let x = if negate_product {
                -single(x)
            } else {
                single(x)
            };
            let (y, z) = (
                single(y),
                if negate_addend { -single(z) } else { single(z) },
            );
            if precise {
                self.raise(quick::fused_single(x, y, z));
            }
            box_single(fused::fused_single(x, y, z))
        };
        true
    }

    /// The OP-FP instructions; false for an encoding outside F and D.
    fn float(&mut self, insn: u32, rd: usize, rs1: usize, rs2: usize, f3: u32, f7: u32) -> bool {
        // Conversions to an integer round here in any mode; the rest only to nearest even.
        let rounds = matches!(f7 & !1, 0x00 | 0x04 | 0x08 | 0x0c | 0x2c | 0x20 | 0x68);
        if (self.fcsr >> 5) & 7 != 0 || (rounds && f3 != 0 && f3 != 7) {
            return self.float_soft(insn, rd, rs1, rs2, f3, f7);
        }
        if self.fcsr & PRECISE != 0 {
            return self.float_precise(insn, rd, rs1, rs2, f3, f7);
        }
        self.float_host(insn, rd, rs1, rs2, f3, f7)
    }

    /// OP-FP to nearest even for a hart that is [`PRECISE`]: the host's result, and the flags
    /// that go with it.
    fn float_precise(
        &mut self,
        insn: u32,
        rd: usize,
        rs1: usize,
        rs2: usize,
        f3: u32,
        f7: u32,
    ) -> bool {
        let (x, y, integer) = (self.f[rs1], self.f[rs2], self.x[rs1]);
        if !self.float_host(insn, rd, rs1, rs2, f3, f7) {
            return false;
        }
        let of = match f7 & !1 {
            0x00 => Operation::Add,
            0x04 => Operation::Subtract,
            0x08 => Operation::Multiply,
            0x0c => Operation::Divide,
            0x2c => Operation::SquareRoot,
            0x20 => Operation::Convert,
            0x14 => Operation::Quiet,
            0x50 if f3 == 2 => Operation::Quiet,
            0x50 => Operation::Ordered,
            0x60 => {
                let rm = if f3 == 7 { 0 } else { f3 };
                let value = if f7 & 1 != 0 {
                    double(x)
                } else {
                    f64::from(single(x))
                };
                self.raise(quick::to_integer(value, rs2 as u32, rm));
                return true;
            }
            0x68 => {
                self.raise(quick::of_integer(integer, rs2 as u32, f7 & 1 != 0));
                return true;
            }
            _ => return true,
        };
        let result = self.f[rd];
        // A conversion is of the other format than its result.
        self.raise(match (of, f7 & 1 != 0) {
            (Operation::Convert, false) => quick::narrow(double(x), single(result)),
            (Operation::Convert, true) => quick::signals_single(single(x), single(x)),
            (_, true) => quick::flags(of, double(x), double(y), double(result)),
            (_, false) => quick::flags_single(of, single(x), single(y), single(result)),
        });
        true
    }

    /// The rounding mode of an instruction whose `rm` field is `f3`; `None` when reserved.
    fn rounding(&self, f3: u32) -> Option<Round> {
        Round::new(if f3 == 7 {
            ((self.fcsr >> 5) & 7) as u32
        } else {
            f3
        })
    }

    /// OP-FP for a hart or an instruction that rounds another way than to nearest even: the
    /// result in the mode asked for, and its flags into `fcsr`.
    fn float_soft(
        &mut self,
        insn: u32,
        rd: usize,
        rs1: usize,
        rs2: usize,
        f3: u32,
        f7: u32,
    ) -> bool {
        let wide = f7 & 1 != 0;
        let format = if wide { DOUBLE } else { SINGLE };
        let read = |reg: u64| {
            if wide {
                reg
            } else {
                u64::from(single(reg).to_bits())
            }
        };
        let (x, y) = (read(self.f[rs1]), read(self.f[rs2]));
        let kind = rs2 as u32;
        let (value, flags) = match f7 & !1 {
            0x00 | 0x04 | 0x08 | 0x0c | 0x2c | 0x20 | 0x68 => {
                let Some(mode) = self.rounding(f3) else {
                    return false;
                };
                match f7 & !1 {
                    0x00 => format.add(x, y, false, mode),
                    0x04 => format.add(x, y, true, mode),
                    0x08 => format.multiply(x, y, mode),
                    0x0c => format.divide(x, y, mode),
                    0x2c if kind == 0 => format.square_root(x, mode),
                    // fcvt.s.d and fcvt.d.s
                    0x20 if !wide && kind == 1 => DOUBLE.convert(self.f[rs1], SINGLE, mode),
                    0x20 if wide && kind == 0 => {
                        SINGLE.convert(x_single(self.f[rs1]), DOUBLE, mode)
                    }
                    0x68 if kind < 4 => format.of_integer(self.x[rs1], kind, mode),
                    _ => return false,
                }
            }
            0x14 => {
                if !self.float_host(insn, rd, rs1, rs2, f3, f7) {
                    return false;
                }
                self.raise(format.signals(x, y));
                return true;
            }
            0x50 => {
                if f3 > 2 {
                    return false;
                }
                let (value, flags) = format.compare(x, y, f3);
                self.raise(flags);
                self.set(rd, u64::from(value));
                return true;
            }
            0x60 => {
                let (Some(mode), true) = (self.rounding(f3), kind < 4) else {
                    return false;
                };
                let (value, flags) = format.to_integer(x, kind, mode);
                self.raise(flags);
                self.set(rd, value);
                return true;
            }
            _ => return self.float_host(insn, rd, rs1, rs2, f3, f7),
        };
        self.raise(flags);
        self.f[rd] = if wide { value } else { box_bits(value as u32) };
        true
    }

    /// OP-FP on the host's arithmetic: to nearest even, no flags.
    fn float_host(
        &mut self,
        insn: u32,
        rd: usize,
        rs1: usize,
        rs2: usize,
        f3: u32,
        f7: u32,
    ) -> bool {
        let (x, y) = (self.f[rs1], self.f[rs2]);
        let rm = if f3 == 7 {
            ((self.fcsr >> 5) & 7) as u32
        } else {
            f3
        };
        let kind = rs2 as u32;
        let _ = insn;
        match f7 {
            0x00 => self.f[rd] = box_single(single(x) + single(y)),
            0x04 => self.f[rd] = box_single(single(x) - single(y)),
            0x08 => self.f[rd] = box_single(single(x) * single(y)),
            0x0c => self.f[rd] = box_single(single(x) / single(y)),
            0x2c if kind == 0 => self.f[rd] = box_single(single(x).sqrt()),
            0x01 => self.f[rd] = bits_double(double(x) + double(y)),
            0x05 => self.f[rd] = bits_double(double(x) - double(y)),
            0x09 => self.f[rd] = bits_double(double(x) * double(y)),
            0x0d => self.f[rd] = bits_double(double(x) / double(y)),
            0x2d if kind == 0 => self.f[rd] = bits_double(double(x).sqrt()),
            0x10 => {
                let (x, y) = (single(x).to_bits(), single(y).to_bits());
                const SIGN: u32 = 1 << 31;
                self.f[rd] = box_bits(match f3 {
                    0 => (x & !SIGN) | (y & SIGN),
                    1 => (x & !SIGN) | (!y & SIGN),
                    2 => x ^ (y & SIGN),
                    _ => return false,
                });
            }
            0x11 => {
                const SIGN: u64 = 1 << 63;
                self.f[rd] = match f3 {
                    0 => (x & !SIGN) | (y & SIGN),
                    1 => (x & !SIGN) | (!y & SIGN),
                    2 => x ^ (y & SIGN),
                    _ => return false,
                };
            }
            0x14 => {
                self.f[rd] = box_single(match f3 {
                    0 => float::min32(single(x), single(y)),
                    1 => float::max32(single(x), single(y)),
                    _ => return false,
                });
            }
            0x15 => {
                self.f[rd] = bits_double(match f3 {
                    0 => float::min64(double(x), double(y)),
                    1 => float::max64(double(x), double(y)),
                    _ => return false,
                });
            }
            // fcvt.s.d and fcvt.d.s
            0x20 if kind == 1 => self.f[rd] = box_single(double(x) as f32),
            0x21 if kind == 0 => self.f[rd] = bits_double(f64::from(single(x))),
            0x50 | 0x51 => {
                let (x, y) = if f7 == 0x50 {
                    (f64::from(single(x)), f64::from(single(y)))
                } else {
                    (double(x), double(y))
                };
                let value = match f3 {
                    0 => x <= y,
                    1 => x < y,
                    2 => x == y,
                    _ => return false,
                };
                self.set(rd, u64::from(value));
            }
            0x60 | 0x61 => {
                let value = if f7 == 0x60 {
                    f64::from(single(x))
                } else {
                    double(x)
                };
                let Some(value) = float::to_int(value, kind, rm) else {
                    return false;
                };
                self.set(rd, value);
            }
            0x68 => {
                let Some(value) = float::single_from_int(self.x[rs1], kind) else {
                    return false;
                };
                self.f[rd] = box_single(value);
            }
            0x69 => {
                let Some(value) = float::double_from_int(self.x[rs1], kind) else {
                    return false;
                };
                self.f[rd] = bits_double(value);
            }
            0x70 if kind == 0 => match f3 {
                0 => self.set(rd, i64::from(x as u32 as i32) as u64),
                1 => self.set(rd, float::class32(single(x))),
                _ => return false,
            },
            0x71 if kind == 0 => match f3 {
                0 => self.set(rd, x),
                1 => self.set(rd, float::class64(double(x))),
                _ => return false,
            },
            0x78 if f3 == 0 && kind == 0 => self.f[rd] = box_bits(self.x[rs1] as u32),
            0x79 if f3 == 0 && kind == 0 => self.f[rd] = self.x[rs1],
            _ => return false,
        }
        true
    }
}

/// The bits of the single in a register.
fn x_single(reg: u64) -> u64 {
    u64::from(single(reg).to_bits())
}
