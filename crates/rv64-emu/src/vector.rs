//! The V extension 1.0 with registers of 128 bits, and with it Zvbb and Zvbc (bit manipulation
//! and carry-less products) and Zvfh (half precision).
//!
//! Where the specification leaves a choice, this is what the hart does:
//!
//! - Elements past `vl` and those a mask leaves out keep their values, which both the
//!   undisturbed and the agnostic policy allow.
//! - A fraction of a register may have elements of any width it has room for one of.
//! - `vsetvli` gives the whole of what was asked for, or `VLMAX`.
//! - Sums of reductions that may be in any order are in that of the elements.
//! - An encoding the specification reserves is an illegal instruction.
//!
//! Elements are worked on one after the other, from `vstart` on, each read before the one of the
//! same place is written. The overlaps of registers that are allowed are those this is right for.

use crate::soft::Round;
use crate::{Cpu, Fault, Memory};

/// The bytes of a register.
pub const VLENB: u64 = 16;
/// In `vtype`: no vector instruction that depends on it may run.
pub(crate) const ILL: u64 = 1 << 63;

/// [`Cpu::vectors`] of a hart that has run a vector instruction.
const VECTORS_USED: u64 = 3;

/// Why a vector instruction did not run.
pub(crate) enum Refused {
    /// It is none, or not with the `vtype` there is.
    Illegal,
    /// An access at this address faulted; `vstart` is at its element.
    Fault(u64),
}

impl From<Fault> for Refused {
    fn from(Fault(addr): Fault) -> Self {
        Self::Fault(addr)
    }
}

pub(crate) type Ran = Result<(), Refused>;

/// An error unless `legal`.
pub(crate) const fn legal(legal: bool) -> Ran {
    if legal { Ok(()) } else { Err(Refused::Illegal) }
}

/// What `vtype` says of the elements: each of `8 << sew` bits, in groups of `2^lmul` registers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Shape {
    pub sew: u32,
    pub lmul: i32,
}

impl Shape {
    /// The shape in the low bits of a `vtype`, if there is one.
    const fn new(vtype: u64) -> Option<Self> {
        if vtype & !0xff != 0 {
            return None;
        }
        let sew = (vtype >> 3 & 7) as u32;
        let lmul = match vtype & 7 {
            4 => return None,
            whole @ 0..4 => whole as i32,
            fraction => fraction as i32 - 8,
        };
        // Every shape that holds an element at all.
        if sew > 3 || sew as i32 > 4 + lmul {
            return None;
        }
        Some(Self { sew, lmul })
    }

    pub const fn vlmax(self) -> u64 {
        let register = VLENB >> self.sew;
        if self.lmul >= 0 {
            register << self.lmul
        } else {
            register >> -self.lmul
        }
    }

    /// The shape of operands twice as wide.
    pub fn wider(self) -> Result<Self, Refused> {
        legal(self.sew < 3 && self.lmul < 3)?;
        Ok(Self {
            sew: self.sew + 1,
            lmul: self.lmul + 1,
        })
    }

    /// Whether `reg` may be the first of a group.
    pub const fn aligned(self, reg: usize) -> bool {
        self.lmul <= 0 || reg & ((1 << self.lmul) - 1) == 0
    }
}

/// The registers of a group of `2^lmul`.
pub(crate) const fn registers(lmul: i32) -> usize {
    if lmul <= 0 { 1 } else { 1 << lmul }
}

pub(crate) const fn overlap(a: usize, a_size: usize, b: usize, b_size: usize) -> bool {
    a < b + b_size && b < a + a_size
}

/// Whether a result may be at `to` with a source of elements of another width at `from`: where
/// they share no register, or where the result is the wider and the source its highest part.
pub(crate) const fn apart(to: usize, to_lmul: i32, from: usize, from_lmul: i32) -> bool {
    let (to_size, from_size) = (registers(to_lmul), registers(from_lmul));
    if to_size > from_size && from_lmul >= 0 && from + from_size == to + to_size {
        return true;
    }
    !overlap(to, to_size, from, from_size)
}

/// As [`apart`], for a result of narrower elements: they may also start at the same register.
const fn below(to: usize, to_lmul: i32, from: usize, from_lmul: i32) -> bool {
    to == from || apart(to, to_lmul, from, from_lmul)
}

/// What an instruction works on: elements of this shape, all or those of the mask, to a group and
/// from one.
#[derive(Clone, Copy)]
pub(crate) struct Work {
    pub shape: Shape,
    pub all: bool,
    pub vd: usize,
    pub vs2: usize,
}

impl Work {
    /// As with a mask, which the result may not be written over.
    const fn masked(self) -> Self {
        Self { all: false, ..self }
    }
}

/// What a load or store moves: `count` elements, each of `fields` values for as many groups, which
/// are `apart` registers from one another.
#[derive(Clone, Copy)]
struct Access {
    store: bool,
    all: bool,
    sew: u32,
    fields: u64,
    vd: usize,
    apart: usize,
    count: u64,
}

/// The second operand: of a register, or one value for all elements.
#[derive(Clone, Copy)]
pub(crate) enum Operand {
    Group(usize),
    Value(u64),
}

const fn bits(sew: u32) -> u32 {
    8 << sew
}

/// The low `8 << sew` bits set.
pub(crate) const fn ones(sew: u32) -> u64 {
    u64::MAX >> (64 - bits(sew))
}

pub(crate) const fn signed(value: u64, sew: u32) -> i64 {
    let unused = 64 - bits(sew);
    (value << unused) as i64 >> unused
}

/// A binary operation on elements, given with the bits above them zero; what is above those of
/// the result is dropped.
type Binary = fn(u64, u64, u32) -> u64;
/// Whether something holds of two elements.
type Relation = fn(u64, u64, u32) -> bool;
/// One of fixed point, by the rounding mode `vxrm`; it may saturate.
type Fixed = fn(u64, u64, u32, u64, &mut bool) -> u64;

fn minimum(x: u64, y: u64, sew: u32) -> u64 {
    signed(x, sew).min(signed(y, sew)) as u64
}
fn maximum(x: u64, y: u64, sew: u32) -> u64 {
    signed(x, sew).max(signed(y, sew)) as u64
}
const fn shift_left(x: u64, y: u64, sew: u32) -> u64 {
    x << (y & (bits(sew) as u64 - 1))
}
const fn shift_right(x: u64, y: u64, sew: u32) -> u64 {
    x >> (y & (bits(sew) as u64 - 1))
}
const fn shift_right_signed(x: u64, y: u64, sew: u32) -> u64 {
    (signed(x, sew) >> (y & (bits(sew) as u64 - 1))) as u64
}
const fn rotate_right(x: u64, y: u64, sew: u32) -> u64 {
    let by = (y & (bits(sew) as u64 - 1)) as u32;
    if by == 0 {
        x
    } else {
        x >> by | x << (bits(sew) - by)
    }
}
const fn rotate_left(x: u64, y: u64, sew: u32) -> u64 {
    rotate_right(x, (bits(sew) as u64).wrapping_sub(y), sew)
}
fn high_unsigned(x: u64, y: u64, sew: u32) -> u64 {
    ((u128::from(x) * u128::from(y)) >> bits(sew)) as u64
}
fn high_signed(x: u64, y: u64, sew: u32) -> u64 {
    ((i128::from(signed(x, sew)) * i128::from(signed(y, sew))) >> bits(sew)) as u64
}
fn high_mixed(x: u64, y: u64, sew: u32) -> u64 {
    ((i128::from(signed(x, sew)) * i128::from(y)) >> bits(sew)) as u64
}
fn divide_unsigned(x: u64, y: u64, _: u32) -> u64 {
    x.checked_div(y).unwrap_or(u64::MAX)
}
const fn divide_signed(x: u64, y: u64, sew: u32) -> u64 {
    match signed(y, sew) {
        0 => u64::MAX,
        divisor => signed(x, sew).wrapping_div(divisor) as u64,
    }
}
fn remainder_unsigned(x: u64, y: u64, _: u32) -> u64 {
    x.checked_rem(y).unwrap_or(x)
}
const fn remainder_signed(x: u64, y: u64, sew: u32) -> u64 {
    match signed(y, sew) {
        0 => x,
        divisor => signed(x, sew).wrapping_rem(divisor) as u64,
    }
}
fn carryless(x: u64, y: u64) -> u128 {
    (0..64)
        .filter(|bit| y >> bit & 1 != 0)
        .fold(0, |sum, bit| sum ^ u128::from(x) << bit)
}

/// `value` without its `by` lowest bits, rounded as `vxrm` says.
const fn round_off(value: i128, by: u32, mode: u64) -> i128 {
    if by == 0 {
        return value;
    }
    let (kept, half) = (value >> by, value >> (by - 1) & 1 != 0);
    let rest = value & ((1 << (by - 1)) - 1) != 0;
    let odd = kept & 1 != 0;
    let up = match mode {
        0 => half,
        1 => half && (rest || odd),
        2 => false,
        _ => !odd && (half || rest),
    };
    kept + up as i128
}

/// `value` as the nearest an element can hold.
fn clamp(value: i128, sew: u32, is_signed: bool, saturated: &mut bool) -> u64 {
    let (least, most) = if is_signed {
        (-(1i128 << (bits(sew) - 1)), (1i128 << (bits(sew) - 1)) - 1)
    } else {
        (0, i128::from(ones(sew)))
    };
    let held = value.clamp(least, most);
    *saturated |= held != value;
    held as u64
}

/// The operations of OPIVV, OPIVX and OPIVI on two elements of one width that give one of it.
/// `forms` has a bit for each of the three there is: 1 for vectors, 2 for `x`, 4 for immediates.
fn integer(op: u32) -> Option<(Binary, u32)> {
    Some(match op {
        0x00 => (|x, y, _| x.wrapping_add(y), 7),
        0x01 => (|x, y, _| x & !y, 3),
        0x02 => (|x, y, _| x.wrapping_sub(y), 3),
        0x03 => (|x, y, _| y.wrapping_sub(x), 6),
        0x04 => (|x, y, _| x.min(y), 3),
        0x05 => (minimum, 3),
        0x06 => (|x, y, _| x.max(y), 3),
        0x07 => (maximum, 3),
        0x09 => (|x, y, _| x & y, 7),
        0x0a => (|x, y, _| x | y, 7),
        0x0b => (|x, y, _| x ^ y, 7),
        0x14 => (rotate_right, 7),
        0x15 => (rotate_left, 3),
        0x25 => (shift_left, 7),
        0x28 => (shift_right, 7),
        0x29 => (shift_right_signed, 7),
        _ => return None,
    })
}

/// Those of fixed point.
fn fixed(op: u32) -> Option<(Fixed, u32)> {
    Some(match op {
        0x20 => (
            |x, y, sew, _, sat| clamp(i128::from(x) + i128::from(y), sew, false, sat),
            7,
        ),
        0x21 => (
            |x, y, sew, _, sat| {
                let sum = i128::from(signed(x, sew)) + i128::from(signed(y, sew));
                clamp(sum, sew, true, sat)
            },
            7,
        ),
        0x22 => (
            |x, y, sew, _, sat| clamp(i128::from(x) - i128::from(y), sew, false, sat),
            3,
        ),
        0x23 => (
            |x, y, sew, _, sat| {
                let rest = i128::from(signed(x, sew)) - i128::from(signed(y, sew));
                clamp(rest, sew, true, sat)
            },
            3,
        ),
        0x27 => (
            |x, y, sew, mode, sat| {
                let product = i128::from(signed(x, sew)) * i128::from(signed(y, sew));
                clamp(round_off(product, bits(sew) - 1, mode), sew, true, sat)
            },
            3,
        ),
        0x2a => (
            |x, y, sew, mode, _| round_off(i128::from(x), y as u32 & (bits(sew) - 1), mode) as u64,
            7,
        ),
        0x2b => (
            |x, y, sew, mode, _| {
                let value = i128::from(signed(x, sew));
                round_off(value, y as u32 & (bits(sew) - 1), mode) as u64
            },
            7,
        ),
        _ => return None,
    })
}

/// The comparisons, each given two elements.
fn comparison(op: u32) -> Option<(Relation, u32)> {
    Some(match op {
        0x18 => (|x, y, _| x == y, 7),
        0x19 => (|x, y, _| x != y, 7),
        0x1a => (|x, y, _| x < y, 3),
        0x1b => (|x, y, sew| signed(x, sew) < signed(y, sew), 3),
        0x1c => (|x, y, _| x <= y, 7),
        0x1d => (|x, y, sew| signed(x, sew) <= signed(y, sew), 7),
        0x1e => (|x, y, _| x > y, 6),
        0x1f => (|x, y, sew| signed(x, sew) > signed(y, sew), 6),
        _ => return None,
    })
}

/// The operations of OPMVV and OPMVX on two elements of one width.
fn multiplying(op: u32) -> Option<Binary> {
    Some(match op {
        0x20 => divide_unsigned,
        0x21 => divide_signed,
        0x22 => remainder_unsigned,
        0x23 => remainder_signed,
        0x24 => high_unsigned,
        0x25 => |x, y, _| x.wrapping_mul(y),
        0x26 => high_mixed,
        0x27 => high_signed,
        _ => return None,
    })
}

/// What a single-width reduction does with two elements.
const fn reduction(op: u32) -> Option<Binary> {
    Some(match op {
        0 => |x, y, _| x.wrapping_add(y),
        1 => |x, y, _| x & y,
        2 => |x, y, _| x | y,
        3 => |x, y, _| x ^ y,
        4 => |x, y, _| if x < y { x } else { y },
        5 => minimum,
        6 => |x, y, _| if x > y { x } else { y },
        7 => maximum,
        _ => return None,
    })
}

impl Cpu {
    pub(crate) fn shape(&self) -> Result<Shape, Refused> {
        Shape::new(self.vtype).ok_or(Refused::Illegal)
    }

    /// The element `index` of the group at `reg`, of `8 << sew` bits.
    #[inline(always)]
    pub(crate) fn element(&self, reg: usize, index: u64, sew: u32) -> u64 {
        let at = (reg << 4) + ((index as usize) << sew);
        // An element past the last register is never asked for; the mask spares the check.
        (self.v[at >> 3 & 63] >> ((at & 7) * 8)) & ones(sew)
    }

    #[inline(always)]
    pub(crate) fn set_element(&mut self, reg: usize, index: u64, sew: u32, value: u64) {
        let at = (reg << 4) + ((index as usize) << sew);
        let (word, by) = (&mut self.v[at >> 3 & 63], (at & 7) * 8);
        *word = *word & !(ones(sew) << by) | (value & ones(sew)) << by;
    }

    /// Bit `index` of the mask in `reg`.
    #[inline(always)]
    pub(crate) fn mask_bit(&self, reg: usize, index: u64) -> bool {
        self.v[reg * 2 + (index >> 6) as usize] >> (index & 63) & 1 != 0
    }

    #[inline(always)]
    pub(crate) fn set_mask_bit(&mut self, reg: usize, index: u64, value: bool) {
        let word = &mut self.v[reg * 2 + (index >> 6) as usize];
        *word = *word & !(1 << (index & 63)) | u64::from(value) << (index & 63);
    }

    #[inline(always)]
    pub(crate) fn operand(&self, from: Operand, index: u64, sew: u32) -> u64 {
        match from {
            Operand::Group(reg) => self.element(reg, index, sew),
            Operand::Value(value) => value & ones(sew),
        }
    }

    /// Runs `work` for the elements from `vstart` to `vl` that are not masked off.
    #[inline(always)]
    pub(crate) fn each(&mut self, all: bool, mut work: impl FnMut(&mut Self, u64)) {
        for index in self.vstart..self.vl {
            if all || self.mask_bit(0, index) {
                work(self, index);
            }
        }
    }

    /// That `vd` and `vs2` may be groups of `shape`, the operand too, and `vd` not the mask in use.
    pub(crate) fn groups(&self, work: Work, from: Operand) -> Ran {
        let Work {
            shape,
            all,
            vd,
            vs2,
        } = work;
        let fits = match from {
            Operand::Group(reg) => shape.aligned(reg),
            Operand::Value(_) => true,
        };
        legal((all || vd != 0) && shape.aligned(vd) && shape.aligned(vs2) && fits)
    }

    /// That `vd` may be a group of `wide`, twice as wide as the operand's `shape`, which it may
    /// overlap only where that is the higher half.
    pub(crate) fn widens(shape: Shape, wide: Shape, all: bool, vd: usize, from: &[Operand]) -> Ran {
        legal((all || vd != 0) && wide.aligned(vd))?;
        for operand in from {
            if let Operand::Group(reg) = *operand {
                legal(shape.aligned(reg) && apart(vd, wide.lmul, reg, shape.lmul))?;
            }
        }
        Ok(())
    }

    /// That `vd` may be a mask computed from groups of `shape`.
    pub(crate) fn masks(shape: Shape, vd: usize, from: &[Operand]) -> Ran {
        for operand in from {
            if let Operand::Group(reg) = *operand {
                legal(shape.aligned(reg) && below(vd, 0, reg, shape.lmul))?;
            }
        }
        Ok(())
    }

    /// Zicsr's view of the vector CSRs; `None` for one that is none of them.
    pub(crate) const fn vector_csr(&mut self, csr: u32) -> Option<u64> {
        let value = match csr {
            0x008 => self.vstart,
            0x009 => self.vcsr & 1,
            0x00a => self.vcsr >> 1,
            0x00f => self.vcsr,
            0xc20 => self.vl,
            0xc21 => self.vtype,
            0xc22 => VLENB,
            _ => return None,
        };
        if self.uses_vectors() {
            Some(value)
        } else {
            None
        }
    }

    /// Whether the program may run a vector instruction; from the first on a signal handler, a
    /// debugger and a core dump have the vector registers too.
    const fn uses_vectors(&mut self) -> bool {
        if self.vectors == 0 {
            return false;
        }
        self.vectors = VECTORS_USED;
        true
    }

    /// Writes one; `None` for those that are only read.
    pub(crate) const fn set_vector_csr(&mut self, csr: u32, value: u64) -> Option<()> {
        match csr {
            // As many bits as the largest index of an element has.
            0x008 => self.vstart = value & (VLENB * 8 - 1),
            0x009 => self.vcsr = self.vcsr & !1 | value & 1,
            0x00a => self.vcsr = self.vcsr & 1 | (value & 3) << 1,
            0x00f => self.vcsr = value & 7,
            _ => return None,
        }
        Some(())
    }

    /// An instruction of OP-V.
    pub(crate) fn vector(&mut self, insn: u32) -> Ran {
        legal(self.uses_vectors())?;
        let field = |at: u32| ((insn >> at) & 31) as usize;
        let (vd, vs1, vs2) = (field(7), field(15), field(20));
        let (f3, op, all) = ((insn >> 12) & 7, insn >> 26, insn & 1 << 25 != 0);
        let immediate = (vs1 as i64) << 59 >> 59;
        match f3 {
            7 => return self.set_shape(insn, vd, vs1, vs2),
            // vmv<nr>r.v, which is for any shape.
            3 if op == 0x27 => return self.move_registers(all, vd, vs1, vs2),
            _ => {}
        }
        let shape = self.shape()?;
        let work = Work {
            shape,
            all,
            vd,
            vs2,
        };
        match f3 {
            0 => self.vector_integer(op, 1, work, Operand::Group(vs1))?,
            3 => self.vector_integer(op, 4, work, Operand::Value(immediate as u64))?,
            4 => self.vector_integer(op, 2, work, Operand::Value(self.x[vs1]))?,
            2 => self.vector_multiply(op, true, work, vs1)?,
            6 => self.vector_multiply(op, false, work, vs1)?,
            _ => {
                // Any floating-point one is illegal with a rounding mode that is none.
                let mode = Round::new((self.fcsr >> 5 & 7) as u32).ok_or(Refused::Illegal)?;
                self.vector_float(op, f3 == 1, mode, work, vs1)?;
            }
        }
        self.vstart = 0;
        Ok(())
    }

    /// `vsetvli`, `vsetivli` and `vsetvl`.
    fn set_shape(&mut self, insn: u32, rd: usize, rs1: usize, rs2: usize) -> Ran {
        let asks = |this: &Self| match (rs1, rd) {
            (0, 0) => this.vl,
            (0, _) => u64::MAX,
            _ => this.x[rs1],
        };
        let (vtype, wanted) = match insn >> 30 {
            0 | 1 => (u64::from(insn >> 20 & 0x7ff), asks(self)),
            3 => (u64::from(insn >> 20 & 0x3ff), rs1 as u64),
            _ => {
                legal(insn >> 25 == 0x40)?;
                (self.x[rs2], asks(self))
            }
        };
        if let Some(shape) = Shape::new(vtype) {
            self.vtype = vtype;
            self.vl = wanted.min(shape.vlmax());
        } else {
            self.vtype = ILL;
            self.vl = 0;
        }
        self.vstart = 0;
        self.set(rd, self.vl);
        Ok(())
    }

    fn move_registers(&mut self, all: bool, vd: usize, count: usize, vs2: usize) -> Ran {
        legal(all && matches!(count, 0 | 1 | 3 | 7) && (vd | vs2) & count == 0)?;
        // Counted in elements of the width there is, for a hart that was stopped within one.
        let sew = (self.vtype >> 3 & 3) as u32;
        for index in self.vstart..(count as u64 + 1) * (VLENB >> sew) {
            let value = self.element(vs2, index, sew);
            self.set_element(vd, index, sew, value);
        }
        self.vstart = 0;
        Ok(())
    }

    /// OPIVV, OPIVX and OPIVI, by `form` 1, 2 and 4.
    fn vector_integer(&mut self, op: u32, form: u32, work: Work, from: Operand) -> Ran {
        let Work {
            shape,
            all,
            vd,
            vs2,
        } = work;
        let Shape { sew, .. } = shape;
        // Shifts, slides and gathers take an immediate as it stands, with no sign.
        let plain = match from {
            Operand::Value(value) if form == 4 => Operand::Value(value & 31),
            _ => from,
        };
        // The sixth bit of `vror.vi`'s is in the place of the operation's lowest.
        let (op, plain) = match plain {
            Operand::Value(value) if form == 4 && op == 0x15 => (0x14, Operand::Value(value | 32)),
            _ => (op, plain),
        };
        if let Some((compute, forms)) = integer(op) {
            legal(forms & form != 0)?;
            self.groups(work, from)?;
            let from = if op >= 0x14 { plain } else { from };
            self.each(all, |this, index| {
                let (x, y) = (
                    this.element(vs2, index, sew),
                    this.operand(from, index, sew),
                );
                this.set_element(vd, index, sew, compute(x, y, sew));
            });
            return Ok(());
        }
        if let Some((compute, forms)) = fixed(op) {
            legal(forms & form != 0)?;
            self.groups(work, from)?;
            let from = if op >= 0x28 { plain } else { from };
            let (mode, mut saturated) = (self.vcsr >> 1, false);
            self.each(all, |this, index| {
                let (x, y) = (
                    this.element(vs2, index, sew),
                    this.operand(from, index, sew),
                );
                this.set_element(vd, index, sew, compute(x, y, sew, mode, &mut saturated));
            });
            self.vcsr |= u64::from(saturated);
            return Ok(());
        }
        if let Some((holds, forms)) = comparison(op) {
            legal(forms & form != 0)?;
            Self::masks(shape, vd, &[Operand::Group(vs2), from])?;
            self.each(all, |this, index| {
                let (x, y) = (
                    this.element(vs2, index, sew),
                    this.operand(from, index, sew),
                );
                this.set_mask_bit(vd, index, holds(x, y, sew));
            });
            return Ok(());
        }
        match op {
            0x0c => self.gather(work, plain, sew),
            0x0e if form == 1 => self.gather(work, from, 1),
            0x0e | 0x0f if form != 1 => {
                let Operand::Value(by) = plain else {
                    return Err(Refused::Illegal);
                };
                self.slide(op == 0x0e, work, by)
            }
            // vadc and vsbc; with them the mask is an operand.
            0x10 | 0x12 => {
                legal(!all && (op == 0x10 || form != 4))?;
                self.groups(work.masked(), from)?;
                self.each(true, |this, index| {
                    let (x, y) = (
                        this.element(vs2, index, sew),
                        this.operand(from, index, sew),
                    );
                    let carry = u64::from(this.mask_bit(0, index));
                    let value = if op == 0x10 {
                        x.wrapping_add(y).wrapping_add(carry)
                    } else {
                        x.wrapping_sub(y).wrapping_sub(carry)
                    };
                    this.set_element(vd, index, sew, value);
                });
                Ok(())
            }
            0x11 | 0x13 => {
                legal(op == 0x11 || form != 4)?;
                Self::masks(shape, vd, &[Operand::Group(vs2), from])?;
                self.each(true, |this, index| {
                    let x = u128::from(this.element(vs2, index, sew));
                    let y = u128::from(this.operand(from, index, sew))
                        + u128::from(!all && this.mask_bit(0, index));
                    let out = if op == 0x11 {
                        x + y > u128::from(ones(sew))
                    } else {
                        x < y
                    };
                    this.set_mask_bit(vd, index, out);
                });
                Ok(())
            }
            0x17 => self.merge(work, from),
            0x2c..=0x2f => self.narrow(op, work, plain),
            // vwredsumu and vwredsum
            0x30 | 0x31 if form == 1 => {
                let wide = shape.sew + 1;
                legal(sew < 3 && shape.aligned(vs2) && self.vstart == 0)?;
                let Operand::Group(vs1) = from else {
                    return Err(Refused::Illegal);
                };
                let mut sum = self.element(vs1, 0, wide);
                self.each(all, |this, index| {
                    let x = this.element(vs2, index, sew);
                    let x = if op == 0x30 { x } else { signed(x, sew) as u64 };
                    sum = sum.wrapping_add(x);
                });
                if self.vl > 0 {
                    self.set_element(vd, 0, wide, sum);
                }
                Ok(())
            }
            // vwsll
            0x35 => {
                let wide = shape.wider()?;
                Self::widens(shape, wide, all, vd, &[Operand::Group(vs2), from])?;
                self.each(all, |this, index| {
                    let (x, y) = (
                        this.element(vs2, index, sew),
                        this.operand(plain, index, sew),
                    );
                    this.set_element(vd, index, wide.sew, shift_left(x, y, wide.sew));
                });
                Ok(())
            }
            _ => Err(Refused::Illegal),
        }
    }

    /// `vmerge`, and `vmv.v` where `all`.
    pub(crate) fn merge(&mut self, work: Work, from: Operand) -> Ran {
        let Work {
            shape,
            all,
            vd,
            vs2,
        } = work;
        let Shape { sew, .. } = shape;
        legal(!all || vs2 == 0)?;
        self.groups(work, from)?;
        self.each(true, |this, index| {
            let value = if all || this.mask_bit(0, index) {
                this.operand(from, index, sew)
            } else {
                this.element(vs2, index, sew)
            };
            this.set_element(vd, index, sew, value);
        });
        Ok(())
    }

    /// `vrgather`, and `vrgatherei16`, whose indices have a width of their own.
    fn gather(&mut self, work: Work, from: Operand, index_sew: u32) -> Ran {
        let Work {
            shape,
            all,
            vd,
            vs2,
        } = work;
        let Shape { sew, lmul } = shape;
        let size = registers(lmul);
        legal((all || vd != 0) && shape.aligned(vd) && shape.aligned(vs2))?;
        legal(!overlap(vd, size, vs2, size))?;
        if let Operand::Group(vs1) = from {
            let indices = Shape {
                sew: index_sew,
                lmul: lmul + index_sew as i32 - sew as i32,
            };
            legal((-3..=3).contains(&indices.lmul) && indices.aligned(vs1))?;
            legal(!overlap(vd, size, vs1, registers(indices.lmul)))?;
        }
        let most = shape.vlmax();
        self.each(all, |this, index| {
            let at = match from {
                Operand::Group(vs1) => this.element(vs1, index, index_sew),
                Operand::Value(at) => at,
            };
            let value = if at < most {
                this.element(vs2, at, sew)
            } else {
                0
            };
            this.set_element(vd, index, sew, value);
        });
        Ok(())
    }

    /// `vslideup` and `vslidedown` `by` elements.
    fn slide(&mut self, up: bool, work: Work, by: u64) -> Ran {
        let Work {
            shape,
            all,
            vd,
            vs2,
        } = work;
        let Shape { sew, lmul } = shape;
        self.groups(work, Operand::Value(0))?;
        if up {
            let size = registers(lmul);
            legal(!overlap(vd, size, vs2, size))?;
            self.each(all, |this, index| {
                if index >= by {
                    let value = this.element(vs2, index - by, sew);
                    this.set_element(vd, index, sew, value);
                }
            });
        } else {
            let most = shape.vlmax();
            self.each(all, |this, index| {
                let value = match index.checked_add(by) {
                    Some(at) if at < most => this.element(vs2, at, sew),
                    _ => 0,
                };
                this.set_element(vd, index, sew, value);
            });
        }
        Ok(())
    }

    /// `vslide1up` and `vslide1down`, of integers and of floating point.
    pub(crate) fn slide_one(&mut self, up: bool, work: Work, value: u64) -> Ran {
        let Work {
            shape,
            all,
            vd,
            vs2,
        } = work;
        let Shape { sew, lmul } = shape;
        self.groups(work, Operand::Value(0))?;
        let size = registers(lmul);
        legal(!up || !overlap(vd, size, vs2, size))?;
        let last = self.vl.wrapping_sub(1);
        self.each(all, |this, index| {
            let value = match (up, index) {
                (true, 0) => value,
                (true, _) => this.element(vs2, index - 1, sew),
                (false, index) if index == last => value,
                (false, _) => this.element(vs2, index + 1, sew),
            };
            this.set_element(vd, index, sew, value);
        });
        Ok(())
    }

    /// `vnsrl`, `vnsra`, `vnclipu` and `vnclip`.
    fn narrow(&mut self, op: u32, work: Work, from: Operand) -> Ran {
        let Work {
            shape,
            all,
            vd,
            vs2,
        } = work;
        let wide = self.narrows(work)?;
        if let Operand::Group(reg) = from {
            legal(shape.aligned(reg))?;
        }
        let (sew, mode, mut saturated) = (shape.sew, self.vcsr >> 1, false);
        self.each(all, |this, index| {
            let x = this.element(vs2, index, wide.sew);
            let by = this.operand(from, index, sew) as u32 & (bits(wide.sew) - 1);
            let value = match op {
                0x2c => x >> by,
                0x2d => (signed(x, wide.sew) >> by) as u64,
                0x2e => {
                    let value = round_off(i128::from(x), by, mode);
                    clamp(value, sew, false, &mut saturated)
                }
                _ => {
                    let value = round_off(i128::from(signed(x, wide.sew)), by, mode);
                    clamp(value, sew, true, &mut saturated)
                }
            };
            this.set_element(vd, index, sew, value);
        });
        self.vcsr |= u64::from(saturated);
        Ok(())
    }

    /// That `vd` may be a group of `shape` computed from one at `vs2` twice as wide, whose shape
    /// this returns.
    pub(crate) fn narrows(&self, work: Work) -> Result<Shape, Refused> {
        let Work {
            shape,
            all,
            vd,
            vs2,
        } = work;
        let wide = shape.wider()?;
        legal((all || vd != 0) && shape.aligned(vd) && wide.aligned(vs2))?;
        legal(below(vd, shape.lmul, vs2, wide.lmul))?;
        Ok(wide)
    }

    /// OPMVV, and OPMVX where the operand is not of `vectors`.
    fn vector_multiply(&mut self, op: u32, vectors: bool, work: Work, vs1: usize) -> Ran {
        let Work {
            shape,
            all,
            vd,
            vs2,
        } = work;
        let Shape { sew, .. } = shape;
        let from = if vectors {
            Operand::Group(vs1)
        } else {
            Operand::Value(self.x[vs1])
        };
        if let Some(compute) = multiplying(op) {
            self.groups(work, from)?;
            self.each(all, |this, index| {
                let (x, y) = (
                    this.element(vs2, index, sew),
                    this.operand(from, index, sew),
                );
                this.set_element(vd, index, sew, compute(x, y, sew));
            });
            return Ok(());
        }
        match op {
            0..8 if vectors => {
                let compute = reduction(op).ok_or(Refused::Illegal)?;
                legal(shape.aligned(vs2) && self.vstart == 0)?;
                let mut sum = self.element(vs1, 0, sew);
                self.each(all, |this, index| {
                    sum = compute(sum, this.element(vs2, index, sew), sew) & ones(sew);
                });
                if self.vl > 0 {
                    self.set_element(vd, 0, sew, sum);
                }
                Ok(())
            }
            // vaaddu, vaadd, vasubu, vasub
            0x08..=0x0b => {
                self.groups(work, from)?;
                let mode = self.vcsr >> 1;
                self.each(all, |this, index| {
                    let (x, y) = (
                        this.element(vs2, index, sew),
                        this.operand(from, index, sew),
                    );
                    let (x, y) = if op & 1 == 0 {
                        (i128::from(x), i128::from(y))
                    } else {
                        (i128::from(signed(x, sew)), i128::from(signed(y, sew)))
                    };
                    let value = if op < 0x0a { x + y } else { x - y };
                    this.set_element(vd, index, sew, round_off(value, 1, mode) as u64);
                });
                Ok(())
            }
            // vclmul and vclmulh
            0x0c | 0x0d => {
                legal(sew == 3)?;
                self.groups(work, from)?;
                self.each(all, |this, index| {
                    let (x, y) = (
                        this.element(vs2, index, sew),
                        this.operand(from, index, sew),
                    );
                    let product = carryless(x, y);
                    let half = if op == 0x0c { product } else { product >> 64 };
                    this.set_element(vd, index, sew, half as u64);
                });
                Ok(())
            }
            0x0e | 0x0f if !vectors => self.slide_one(op == 0x0e, work, self.x[vs1]),
            0x10 if vectors => self.scalar_of_mask(work, vs1),
            0x10 => {
                legal(all && vs2 == 0)?;
                if self.vstart < self.vl {
                    self.set_element(vd, 0, sew, self.x[vs1]);
                }
                Ok(())
            }
            0x12 if vectors => self.unary(vs1, work),
            0x14 if vectors => self.mask_unary(vs1, work),
            0x17 if vectors => {
                legal(all && self.vstart == 0 && shape.aligned(vd) && shape.aligned(vs2))?;
                let size = registers(shape.lmul);
                legal(!overlap(vd, size, vs2, size) && !overlap(vd, size, vs1, 1))?;
                let mut to = 0;
                for index in 0..self.vl {
                    if self.mask_bit(vs1, index) {
                        let value = self.element(vs2, index, sew);
                        self.set_element(vd, to, sew, value);
                        to += 1;
                    }
                }
                Ok(())
            }
            0x18..=0x1f if vectors => {
                legal(all)?;
                self.each(true, |this, index| {
                    let (x, y) = (this.mask_bit(vs2, index), this.mask_bit(vs1, index));
                    let value = match op {
                        0x18 => x && !y,
                        0x19 => x && y,
                        0x1a => x || y,
                        0x1b => x != y,
                        0x1c => x || !y,
                        0x1d => !(x && y),
                        0x1e => !(x || y),
                        _ => x == y,
                    };
                    this.set_mask_bit(vd, index, value);
                });
                Ok(())
            }
            0x29 | 0x2b | 0x2d | 0x2f => {
                self.groups(work, from)?;
                self.each(all, |this, index| {
                    let (x, y) = (
                        this.element(vs2, index, sew),
                        this.operand(from, index, sew),
                    );
                    let held = this.element(vd, index, sew);
                    // vmadd and vnmsub multiply what `vd` holds, vmacc and vnmsac add to it.
                    let (product, sum) = if op < 0x2c {
                        (y.wrapping_mul(held), x)
                    } else {
                        (y.wrapping_mul(x), held)
                    };
                    let value = if op & 2 == 0 {
                        sum.wrapping_add(product)
                    } else {
                        sum.wrapping_sub(product)
                    };
                    this.set_element(vd, index, sew, value);
                });
                Ok(())
            }
            0x30..=0x3f => self.widen(op, vectors, work, from),
            _ => Err(Refused::Illegal),
        }
    }

    /// The widening sums, products and multiply-adds.
    fn widen(&mut self, op: u32, vectors: bool, work: Work, from: Operand) -> Ran {
        let Work {
            shape,
            all,
            vd,
            vs2,
        } = work;
        let Shape { sew, .. } = shape;
        let wide = shape.wider()?;
        // vwadd.w and its like have a first operand that is wide already.
        let widened = (0x34..0x38).contains(&op);
        legal(op != 0x39 && !(op == 0x3e && vectors))?;
        if widened {
            legal(wide.aligned(vs2))?;
            Self::widens(shape, wide, all, vd, &[from])?;
        } else {
            Self::widens(shape, wide, all, vd, &[Operand::Group(vs2), from])?;
        }
        let extend = |value: u64, with_sign: bool| {
            if with_sign {
                signed(value, sew) as u64
            } else {
                value
            }
        };
        // Whether each operand has a sign: of the sums both or none.
        let (x_sign, y_sign) = match op {
            0x3a => (true, false),
            0x3e => (true, false),
            0x3f => (false, true),
            _ => (op & 1 != 0, op & 1 != 0),
        };
        let (x_sign, y_sign) = if op == 0x3b {
            (true, true)
        } else {
            (x_sign, y_sign)
        };
        self.each(all, |this, index| {
            let x = if widened {
                this.element(vs2, index, wide.sew)
            } else {
                extend(this.element(vs2, index, sew), x_sign)
            };
            let y = extend(this.operand(from, index, sew), y_sign);
            let value = match op {
                0x30 | 0x31 | 0x34 | 0x35 => x.wrapping_add(y),
                0x32 | 0x33 | 0x36 | 0x37 => x.wrapping_sub(y),
                0x38..=0x3b => x.wrapping_mul(y),
                _ => this
                    .element(vd, index, wide.sew)
                    .wrapping_add(x.wrapping_mul(y)),
            };
            this.set_element(vd, index, wide.sew, value);
        });
        Ok(())
    }

    /// `vmv.x.s`, `vcpop.m` and `vfirst.m`.
    fn scalar_of_mask(&mut self, work: Work, which: usize) -> Ran {
        let Work {
            shape,
            all,
            vd,
            vs2,
        } = work;
        let value = match which {
            0 => {
                legal(all)?;
                signed(self.element(vs2, 0, shape.sew), shape.sew) as u64
            }
            0x10 | 0x11 => {
                legal(self.vstart == 0)?;
                let (mut count, mut first) = (0, u64::MAX);
                self.each(all, |this, index| {
                    if this.mask_bit(vs2, index) {
                        count += 1;
                        first = first.min(index);
                    }
                });
                if which == 0x10 { count } else { first }
            }
            _ => return Err(Refused::Illegal),
        };
        self.set(vd, value);
        Ok(())
    }

    /// `vzext`, `vsext`, and the operations of Zvbb on one operand.
    fn unary(&mut self, which: usize, work: Work) -> Ran {
        let Work {
            shape,
            all,
            vd,
            vs2,
        } = work;
        let Shape { sew, lmul } = shape;
        if let 2..8 = which {
            let halvings = 4 - (which as u32 >> 1);
            legal(sew >= halvings)?;
            let narrow = Shape {
                sew: sew - halvings,
                lmul: lmul - halvings as i32,
            };
            legal(narrow.lmul >= -3)?;
            Self::widens(narrow, shape, all, vd, &[Operand::Group(vs2)])?;
            self.each(all, |this, index| {
                let x = this.element(vs2, index, narrow.sew);
                let value = if which & 1 == 0 {
                    x
                } else {
                    signed(x, narrow.sew) as u64
                };
                this.set_element(vd, index, sew, value);
            });
            return Ok(());
        }
        legal(matches!(which, 8..=10 | 12..=14))?;
        self.groups(work, Operand::Value(0))?;
        self.each(all, |this, index| {
            let x = this.element(vs2, index, sew);
            let unused = 64 - bits(sew);
            let value = match which {
                8 => x.swap_bytes().reverse_bits(),
                9 => x.swap_bytes() >> unused,
                10 => x.reverse_bits() >> unused,
                12 => u64::from(x.leading_zeros() - unused),
                13 => u64::from(x.trailing_zeros().min(bits(sew))),
                _ => u64::from(x.count_ones()),
            };
            this.set_element(vd, index, sew, value);
        });
        Ok(())
    }

    /// `vmsbf`, `vmsof`, `vmsif`, `viota` and `vid`.
    fn mask_unary(&mut self, which: usize, work: Work) -> Ran {
        let Work {
            shape,
            all,
            vd,
            vs2,
        } = work;
        legal(all || vd != 0)?;
        match which {
            1..=3 => {
                legal(self.vstart == 0 && vd != vs2)?;
                let mut found = false;
                self.each(all, |this, index| {
                    let here = this.mask_bit(vs2, index);
                    let value = match which {
                        1 => !found && !here,
                        2 => !found && here,
                        _ => !found,
                    };
                    found |= here;
                    this.set_mask_bit(vd, index, value);
                });
            }
            0x10 => {
                legal(self.vstart == 0 && shape.aligned(vd))?;
                legal(!overlap(vd, registers(shape.lmul), vs2, 1))?;
                let mut count = 0;
                self.each(all, |this, index| {
                    this.set_element(vd, index, shape.sew, count);
                    count += u64::from(this.mask_bit(vs2, index));
                });
            }
            0x11 => {
                legal(vs2 == 0 && shape.aligned(vd))?;
                self.each(all, |this, index| {
                    this.set_element(vd, index, shape.sew, index)
                });
            }
            _ => return Err(Refused::Illegal),
        }
        Ok(())
    }

    /// A vector load or store; `store` by the opcode.
    pub(crate) fn vector_memory(&mut self, memory: &Memory, insn: u32, store: bool) -> Ran {
        legal(self.uses_vectors())?;
        let field = |at: u32| ((insn >> at) & 31) as usize;
        let (vd, rs1, vs2) = (field(7), field(15), field(20));
        let all = insn & 1 << 25 != 0;
        let fields = u64::from(insn >> 29) + 1;
        // Elements of 128 bits and more have encodings too.
        legal(insn & 1 << 28 == 0)?;
        let width = match insn >> 12 & 7 {
            0 => 0,
            wide => wide - 4,
        };
        let base = self.x[rs1];
        let how = insn >> 26 & 3;
        if how == 0 && vs2 == 8 {
            // Whole registers, whatever the shape.
            legal(all && fields.is_power_of_two() && vd as u64 & (fields - 1) == 0)?;
            legal(!store || width == 0)?;
            let count = fields * (VLENB >> width);
            self.transfer_next(memory, store, vd, width, base, count);
            self.transfer(
                memory,
                Access {
                    store,
                    all: true,
                    sew: width,
                    fields: 1,
                    vd,
                    apart: 0,
                    count,
                },
                |_, index| base.wrapping_add(index << width),
            )?;
            self.vstart = 0;
            return Ok(());
        }
        let shape = self.shape()?;
        if how == 0 && vs2 == 11 {
            // A mask, as many bytes as its bits fill.
            legal(all && width == 0 && fields == 1)?;
            let count = self.vl.div_ceil(8);
            self.transfer(
                memory,
                Access {
                    store,
                    all: true,
                    sew: 0,
                    fields: 1,
                    vd,
                    apart: 0,
                    count,
                },
                |_, index| base.wrapping_add(index),
            )?;
            self.vstart = 0;
            return Ok(());
        }
        let lmul = shape.lmul + width as i32 - shape.sew as i32;
        // Of an indexed access the width is that of the indices.
        let (data, indexed) = (
            Shape {
                sew: if how & 1 == 0 { width } else { shape.sew },
                lmul: if how & 1 == 0 { lmul } else { shape.lmul },
            },
            how & 1 != 0,
        );
        let (size, step) = (registers(data.lmul), fields << data.sew);
        legal((-3..=3).contains(&lmul) && data.aligned(vd))?;
        legal(size as u64 * fields <= 8 && vd + size * fields as usize <= 32)?;
        legal(store || all || vd != 0)?;
        let count = self.vl;
        match how {
            0 => {
                let first = vs2 == 16 && !store;
                legal(vs2 == 0 || first)?;
                if all && fields == 1 {
                    self.transfer_next(memory, store, vd, data.sew, base, count);
                }
                let ran = self.transfer(
                    memory,
                    Access {
                        store,
                        all,
                        sew: data.sew,
                        fields,
                        vd,
                        apart: size,
                        count,
                    },
                    |_, index| base.wrapping_add(index.wrapping_mul(step)),
                );
                match ran {
                    // Only the first element's fault is one; before any other the vector ends.
                    Err(Refused::Fault(_)) if first && self.vstart > 0 => self.vl = self.vstart,
                    ran => ran?,
                }
            }
            2 => {
                let stride = self.x[vs2];
                self.transfer(
                    memory,
                    Access {
                        store,
                        all,
                        sew: data.sew,
                        fields,
                        vd,
                        apart: size,
                        count,
                    },
                    |_, index| base.wrapping_add(index.wrapping_mul(stride)),
                )?;
            }
            _ => {
                let indices = Shape { sew: width, lmul };
                legal(indexed && indices.aligned(vs2))?;
                if !store {
                    let whole = size * fields as usize;
                    let held = registers(lmul);
                    legal(if fields > 1 {
                        !overlap(vd, whole, vs2, held)
                    } else if width > data.sew {
                        below(vd, data.lmul, vs2, lmul)
                    } else {
                        width == data.sew || apart(vd, data.lmul, vs2, lmul)
                    })?;
                }
                self.transfer(
                    memory,
                    Access {
                        store,
                        all,
                        sew: data.sew,
                        fields,
                        vd,
                        apart: size,
                        count,
                    },
                    |this, index| base.wrapping_add(this.element(vs2, index, width)),
                )?;
            }
        }
        self.vstart = 0;
        Ok(())
    }

    /// Moves elements that are next to each other from `vstart` on, several at a time, and leaves
    /// `vstart` at the first that [`Self::transfer`] is to look at: `count`, or where the program
    /// may not do with all of the next 8 bytes, 4, 2 or 1 what it asks.
    fn transfer_next(
        &mut self,
        memory: &Memory,
        store: bool,
        vd: usize,
        sew: u32,
        base: u64,
        count: u64,
    ) {
        for wide in (sew..=3).rev() {
            let step = 1 << (wide - sew);
            while self.vstart + step <= count && self.vstart & (step - 1) == 0 {
                let index = self.vstart >> (wide - sew);
                let at = base.wrapping_add(self.vstart << sew);
                let moved = if store {
                    let value = self.element(vd, index, wide);
                    match wide {
                        0 => memory.write8(at, value as u8),
                        1 => memory.write16(at, value as u16),
                        2 => memory.write32(at, value as u32),
                        _ => memory.write64(at, value),
                    }
                } else {
                    match wide {
                        0 => memory.read8(at).map(u64::from),
                        1 => memory.read16(at).map(u64::from),
                        2 => memory.read32(at).map(u64::from),
                        _ => memory.read64(at),
                    }
                    .map(|value| self.set_element(vd, index, wide, value))
                };
                if moved.is_err() {
                    break;
                }
                self.vstart += step;
            }
        }
    }

    /// Moves the elements from `vstart` to `count`, each of `fields` values next to each other at
    /// the address `place` gives, in groups `apart` registers from one another. After a fault
    /// `vstart` is at the element it was for, and those before are done.
    #[inline(always)]
    fn transfer(
        &mut self,
        memory: &Memory,
        access: Access,
        place: impl Fn(&Self, u64) -> u64,
    ) -> Ran {
        let Access {
            store,
            all,
            sew,
            fields,
            vd,
            apart,
            count,
        } = access;
        for index in self.vstart..count {
            if !all && !self.mask_bit(0, index) {
                continue;
            }
            let at = place(self, index);
            for field in 0..fields {
                let (reg, at) = (vd + apart * field as usize, at.wrapping_add(field << sew));
                let moved = if store {
                    let value = self.element(reg, index, sew);
                    match sew {
                        0 => memory.write8(at, value as u8),
                        1 => memory.write16(at, value as u16),
                        2 => memory.write32(at, value as u32),
                        _ => memory.write64(at, value),
                    }
                } else {
                    match sew {
                        0 => memory.read8(at).map(u64::from),
                        1 => memory.read16(at).map(u64::from),
                        2 => memory.read32(at).map(u64::from),
                        _ => memory.read64(at),
                    }
                    .map(|value| self.set_element(reg, index, sew, value))
                };
                if let Err(fault) = moved {
                    self.vstart = index;
                    return Err(fault.into());
                }
            }
        }
        Ok(())
    }
}
