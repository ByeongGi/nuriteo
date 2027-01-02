//! The floating-point instructions of the vector extension, in half, single and double precision.
//! To nearest even the host computes single and double as it does for the scalar ones; the rest
//! is `soft`'s.

use crate::float::{bits_double, class32, class64};
use crate::quick::{self, Operation};
use crate::soft::{DOUBLE, Format, HALF, NV, NX, Round, SINGLE};
use crate::vector::{Operand, Ran, Refused, Shape, Work, legal, ones, signed};
use crate::{Cpu, fused};

const DZ: u64 = 8;
const OF: u64 = 4;

/// The top seven bits of the reciprocal's fraction, by those of the operand's: that of the
/// middle of the numbers they stand for.
const fn reciprocals() -> [u8; 128] {
    let mut table = [0; 128];
    let mut index = 0;
    while index < 128 {
        // 2^8 / (1 + (index + 1/2) / 2^7), to the nearest.
        let below = 2 * index as u32 + 257;
        table[index] = ((2 * 65536 + below) / (2 * below) - 128) as u8;
        index += 1;
    }
    table
}
const RECIPROCAL: [u8; 128] = reciprocals();

/// Likewise of one over the square root, by the lowest bit of the exponent and six of the fraction.
const ROOT: [u8; 128] = [
    52, 51, 50, 48, 47, 46, 44, 43, 42, 41, 40, 39, 38, 36, 35, 34, 33, 32, 31, 30, 30, 29, 28, 27,
    26, 25, 24, 23, 23, 22, 21, 20, 19, 19, 18, 17, 16, 16, 15, 14, 14, 13, 12, 12, 11, 10, 10, 9,
    9, 8, 7, 7, 6, 6, 5, 4, 4, 3, 3, 2, 2, 1, 1, 0, 127, 125, 123, 121, 119, 118, 116, 114, 113,
    111, 109, 108, 106, 105, 103, 102, 100, 99, 97, 96, 95, 93, 92, 91, 90, 88, 87, 86, 85, 84, 83,
    82, 80, 79, 78, 77, 76, 75, 74, 73, 72, 71, 70, 70, 69, 68, 67, 66, 65, 64, 63, 63, 62, 61, 60,
    59, 59, 58, 57, 56, 56, 55, 54, 53,
];

const fn format(sew: u32) -> Result<Format, Refused> {
    match sew {
        1 => Ok(HALF),
        2 => Ok(SINGLE),
        3 => Ok(DOUBLE),
        _ => Err(Refused::Illegal),
    }
}

/// What two operands give; the numbers are those of `quick`.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Sum {
    Add,
    Subtract,
    Multiply,
    Divide,
}

/// An integer of `8 << sew` bits out of a number, saturated as `fcvt` does.
fn to_integer(format: Format, x: u64, sew: u32, is_signed: bool, mode: Round) -> (u64, u64) {
    let kind = u32::from(!is_signed);
    if sew >= 2 {
        return format.to_integer(x, kind + if sew == 3 { 2 } else { 0 }, mode);
    }
    let (value, flags) = format.to_integer(x, 2, mode);
    let (value, highest) = (value as i64, (ones(sew) >> u32::from(is_signed)) as i64);
    let lowest = if is_signed { -highest - 1 } else { 0 };
    if value < lowest {
        (lowest as u64, NV)
    } else if value > highest {
        (highest as u64, NV)
    } else {
        (value as u64, flags)
    }
}

/// A number out of an integer of `8 << sew` bits.
fn of_integer(format: Format, x: u64, sew: u32, is_signed: bool, mode: Round) -> (u64, u64) {
    if is_signed {
        format.of_integer(signed(x, sew) as u64, 2, mode)
    } else {
        format.of_integer(x, 3, mode)
    }
}

/// The bits of `x`: the sign, the exponent and the fraction, with the widths of the last two.
const fn fields(x: u64, sew: u32) -> (u64, u64, u64, u32, u32) {
    let (exponent, fraction) = match sew {
        1 => (5, 10),
        2 => (8, 23),
        _ => (11, 52),
    };
    (
        x >> (exponent + fraction) & 1,
        x >> fraction & ((1 << exponent) - 1),
        x & ((1 << fraction) - 1),
        exponent,
        fraction,
    )
}

/// A subnormal's exponent, zero or below, and its fraction as a normal number would have it.
const fn normalized(fraction: u64, width: u32) -> (i64, u64) {
    let zeros = fraction.leading_zeros() - (64 - width);
    (
        -(zeros as i64),
        fraction << (zeros + 1) & ((1 << width) - 1),
    )
}

/// `vfrec7`.
fn reciprocal(x: u64, sew: u32, format: Format, mode: Round) -> (u64, u64) {
    let (sign, exponent, fraction, exponent_bits, width) = fields(x, sew);
    let top = (1u64 << exponent_bits) - 1;
    let put = |exponent: u64, fraction: u64| {
        sign << (exponent_bits + width) | exponent << width | fraction
    };
    if exponent == top {
        return if fraction == 0 {
            (put(0, 0), 0)
        } else {
            (format.nan(), format.signals(x, x))
        };
    }
    if exponent == 0 && fraction == 0 {
        return (put(top, 0), DZ);
    }
    let (exponent, fraction) = if exponent == 0 {
        normalized(fraction, width)
    } else {
        (exponent as i64, fraction)
    };
    if exponent < -1 {
        let stays = match mode {
            Round::Zero => true,
            Round::Down => sign == 0,
            Round::Up => sign != 0,
            _ => false,
        };
        let value = if stays { put(top, 0) - 1 } else { put(top, 0) };
        return (value, NX | OF);
    }
    let found = u64::from(RECIPROCAL[(fraction >> (width - 7)) as usize]) << (width - 7);
    let result = (top as i64 >> 1) * 2 - 1 - exponent;
    (
        match result {
            0 => put(0, found >> 1 | 1 << (width - 1)),
            -1 => put(0, (found >> 1 | 1 << (width - 1)) >> 1),
            _ => put(result as u64, found),
        },
        0,
    )
}

/// `vfrsqrt7`.
fn reciprocal_root(x: u64, sew: u32, format: Format) -> (u64, u64) {
    let (sign, exponent, fraction, exponent_bits, width) = fields(x, sew);
    let top = (1u64 << exponent_bits) - 1;
    if exponent == top && fraction != 0 {
        return (format.nan(), format.signals(x, x));
    }
    if exponent == 0 && fraction == 0 {
        return (sign << (exponent_bits + width) | top << width, DZ);
    }
    if sign != 0 {
        return (format.nan(), NV);
    }
    if exponent == top {
        return (0, 0);
    }
    let (exponent, fraction) = if exponent == 0 {
        normalized(fraction, width)
    } else {
        (exponent as i64, fraction)
    };
    let index = (exponent as u64 & 1) << 6 | fraction >> (width - 6);
    let result = ((top as i64 >> 1) * 3 - 1 - exponent) >> 1;
    (
        (result as u64) << width | u64::from(ROOT[index as usize]) << (width - 7),
        0,
    )
}

impl Cpu {
    /// Two operands of `8 << sew` bits added, subtracted, multiplied or divided.
    fn sum(&mut self, of: Sum, sew: u32, x: u64, y: u64, mode: Round) -> u64 {
        let precise = self.raises();
        if mode == Round::NearestEven && sew == 3 {
            let (a, b) = (f64::from_bits(x), f64::from_bits(y));
            let (value, operation) = match of {
                Sum::Add => (a + b, Operation::Add),
                Sum::Subtract => (a - b, Operation::Subtract),
                Sum::Multiply => (a * b, Operation::Multiply),
                Sum::Divide => (a / b, Operation::Divide),
            };
            if precise {
                self.raise(quick::flags(operation, a, b, value));
            }
            return bits_double(value);
        }
        if mode == Round::NearestEven && sew == 2 {
            let (a, b) = (f32::from_bits(x as u32), f32::from_bits(y as u32));
            let (value, operation) = match of {
                Sum::Add => (a + b, Operation::Add),
                Sum::Subtract => (a - b, Operation::Subtract),
                Sum::Multiply => (a * b, Operation::Multiply),
                Sum::Divide => (a / b, Operation::Divide),
            };
            if precise {
                self.raise(quick::flags_single(operation, a, b, value));
            }
            return crate::float::box_single(value) & ones(2);
        }
        let format = match sew {
            1 => HALF,
            2 => SINGLE,
            _ => DOUBLE,
        };
        let (value, flags) = match of {
            Sum::Add => format.add(x, y, false, mode),
            Sum::Subtract => format.add(x, y, true, mode),
            Sum::Multiply => format.multiply(x, y, mode),
            Sum::Divide => format.divide(x, y, mode),
        };
        self.raise(flags);
        value
    }

    /// `x * y + z`, rounded once.
    fn fuse(&mut self, sew: u32, x: u64, y: u64, z: u64, mode: Round) -> u64 {
        if mode == Round::NearestEven && sew == 3 {
            let (x, y, z) = (f64::from_bits(x), f64::from_bits(y), f64::from_bits(z));
            if self.raises() {
                self.raise(quick::fused(x, y, z));
            }
            return bits_double(fused::fused(x, y, z));
        }
        if mode == Round::NearestEven && sew == 2 {
            let single = |bits: u64| f32::from_bits(bits as u32);
            let (x, y, z) = (single(x), single(y), single(z));
            if self.raises() {
                self.raise(quick::fused_single(x, y, z));
            }
            return crate::float::box_single(fused::fused_single(x, y, z)) & ones(2);
        }
        let format = match sew {
            1 => HALF,
            2 => SINGLE,
            _ => DOUBLE,
        };
        let (value, flags) = format.fused(x, y, z, mode, true);
        self.raise(flags);
        value
    }

    /// An element of `8 << sew` bits as one twice as wide, which is exact.
    fn widened(&mut self, x: u64, sew: u32) -> u64 {
        let (from, to) = if sew == 1 {
            (HALF, SINGLE)
        } else {
            (SINGLE, DOUBLE)
        };
        let (value, flags) = from.convert(x, to, Round::NearestEven);
        self.raise(flags);
        value
    }

    /// OPFVV, and OPFVF where the operand is not of `vectors`.
    pub(crate) fn vector_float(
        &mut self,
        op: u32,
        vectors: bool,
        mode: Round,
        work: Work,
        vs1: usize,
    ) -> Ran {
        let Work {
            shape,
            all,
            vd,
            vs2,
        } = work;
        let Shape { sew, .. } = shape;
        if op == 0x12 && vectors {
            return self.float_conversion(vs1, mode, work);
        }
        let of = format(sew)?;
        let from = if vectors {
            Operand::Group(vs1)
        } else {
            Operand::Value(of.read(self.f[vs1]))
        };
        match op {
            // Sums, products and quotients; vfrdiv and vfrsub have their operands the other way.
            0x00 | 0x02 | 0x20 | 0x21 | 0x24 | 0x27 => {
                legal(!vectors || !matches!(op, 0x21 | 0x27))?;
                self.groups(work, from)?;
                let (what, turned) = match op {
                    0x00 => (Sum::Add, false),
                    0x02 => (Sum::Subtract, false),
                    0x24 => (Sum::Multiply, false),
                    0x27 => (Sum::Subtract, true),
                    _ => (Sum::Divide, op == 0x21),
                };
                self.each(all, |this, index| {
                    let (x, y) = (
                        this.element(vs2, index, sew),
                        this.operand(from, index, sew),
                    );
                    let (x, y) = if turned { (y, x) } else { (x, y) };
                    let value = this.sum(what, sew, x, y, mode);
                    this.set_element(vd, index, sew, value);
                });
                Ok(())
            }
            // The reductions: the sums, in order, and the extremes.
            0x01 | 0x03 | 0x05 | 0x07 if vectors => {
                legal(shape.aligned(vs2) && self.vstart == 0)?;
                let mut held = self.element(vs1, 0, sew);
                self.each(all, |this, index| {
                    let x = this.element(vs2, index, sew);
                    held = if op < 4 {
                        this.sum(Sum::Add, sew, held, x, mode)
                    } else {
                        let (value, flags) = of.extreme(held, x, op == 7, false);
                        this.raise(flags);
                        value
                    };
                });
                if self.vl > 0 {
                    self.set_element(vd, 0, sew, held);
                }
                Ok(())
            }
            // vfmin and vfmax, and the three that take a sign.
            0x04 | 0x06 | 0x08..=0x0a => {
                self.groups(work, from)?;
                self.each(all, |this, index| {
                    let (x, y) = (
                        this.element(vs2, index, sew),
                        this.operand(from, index, sew),
                    );
                    let value = if op < 8 {
                        let (value, flags) = of.extreme(x, y, op == 6, false);
                        this.raise(flags);
                        value
                    } else {
                        of.with_sign(x, y, op - 8).unwrap_or(x)
                    };
                    this.set_element(vd, index, sew, value);
                });
                Ok(())
            }
            0x0e | 0x0f if !vectors => {
                let Operand::Value(value) = from else {
                    return Err(Refused::Illegal);
                };
                self.slide_one(op == 0x0e, work, value)
            }
            // vfmv.f.s and vfmv.s.f
            0x10 if vectors => {
                legal(all && vs1 == 0)?;
                self.f[vd] = of.boxed(self.element(vs2, 0, sew));
                Ok(())
            }
            0x10 => {
                legal(all && vs2 == 0)?;
                if self.vstart < self.vl {
                    let value = self.operand(from, 0, sew);
                    self.set_element(vd, 0, sew, value);
                }
                Ok(())
            }
            0x13 if vectors => {
                legal(matches!(vs1, 0 | 4 | 5 | 0x10))?;
                self.groups(work, Operand::Value(0))?;
                self.each(all, |this, index| {
                    let x = this.element(vs2, index, sew);
                    let (value, flags) = match vs1 {
                        0 => of.square_root(x, mode),
                        4 => reciprocal_root(x, sew, of),
                        5 => reciprocal(x, sew, of, mode),
                        _ => match sew {
                            2 => (class32(f32::from_bits(x as u32)), 0),
                            3 => (class64(f64::from_bits(x)), 0),
                            _ => (of.class(x), 0),
                        },
                    };
                    this.raise(flags);
                    this.set_element(vd, index, sew, value);
                });
                Ok(())
            }
            0x17 if !vectors => self.merge(work, from),
            // vmfeq, vmfle, vmflt, vmfne, and vmfgt and vmfge with a scalar.
            0x18 | 0x19 | 0x1b | 0x1c | 0x1d | 0x1f => {
                legal(!vectors || op < 0x1d)?;
                Self::masks(shape, vd, &[Operand::Group(vs2), from])?;
                let (funct3, turned) = match op {
                    0x18 | 0x1c => (2, false),
                    0x19 => (0, false),
                    0x1b => (1, false),
                    0x1d => (1, true),
                    _ => (0, true),
                };
                self.each(all, |this, index| {
                    let (x, y) = (
                        this.element(vs2, index, sew),
                        this.operand(from, index, sew),
                    );
                    let (x, y) = if turned { (y, x) } else { (x, y) };
                    let (holds, flags) = of.compare(x, y, funct3);
                    this.raise(flags);
                    this.set_mask_bit(vd, index, holds != (op == 0x1c));
                });
                Ok(())
            }
            0x28..=0x2f => {
                self.groups(work, from)?;
                let sign = 1 << (ones(sew).count_ones() - 1);
                // vfmadd and its like multiply what `vd` holds, vfmacc and its like add to it.
                // Of each four the second negates both, the third what is added, the last the product.
                let (product, added) = match op & 3 {
                    0 => (0, 0),
                    1 => (sign, sign),
                    2 => (0, sign),
                    _ => (sign, 0),
                };
                self.each(all, |this, index| {
                    let (x, y) = (
                        this.element(vs2, index, sew),
                        this.operand(from, index, sew),
                    );
                    let held = this.element(vd, index, sew);
                    let (other, sum) = if op < 0x2c { (held, x) } else { (x, held) };
                    let value = this.fuse(sew, y ^ product, other, sum ^ added, mode);
                    this.set_element(vd, index, sew, value);
                });
                Ok(())
            }
            0x30..=0x3f => self.float_widen(op, vectors, mode, work, from),
            _ => Err(Refused::Illegal),
        }
    }

    /// The widening sums, products, multiply-adds and reductions.
    fn float_widen(
        &mut self,
        op: u32,
        vectors: bool,
        mode: Round,
        work: Work,
        from: Operand,
    ) -> Ran {
        let Work {
            shape,
            all,
            vd,
            vs2,
        } = work;
        let Shape { sew, .. } = shape;
        // vfwredusum and vfwredosum
        if matches!(op, 0x31 | 0x33) {
            let Operand::Group(vs1) = from else {
                return Err(Refused::Illegal);
            };
            legal(sew < 3 && shape.aligned(vs2) && self.vstart == 0)?;
            let mut held = self.element(vs1, 0, sew + 1);
            self.each(all, |this, index| {
                let x = this.element(vs2, index, sew);
                let x = this.widened(x, sew);
                held = this.sum(Sum::Add, sew + 1, held, x, mode);
            });
            if self.vl > 0 {
                self.set_element(vd, 0, sew + 1, held);
            }
            return Ok(());
        }
        legal(matches!(op, 0x30 | 0x32 | 0x34 | 0x36 | 0x38 | 0x3c..=0x3f))?;
        let _ = vectors;
        let wide = shape.wider()?;
        let is_wide = matches!(op, 0x34 | 0x36);
        if is_wide {
            legal(wide.aligned(vs2))?;
            Self::widens(shape, wide, all, vd, &[from])?;
        } else {
            Self::widens(shape, wide, all, vd, &[Operand::Group(vs2), from])?;
        }
        let sign = 1 << (ones(wide.sew).count_ones() - 1);
        self.each(all, |this, index| {
            let x = if is_wide {
                this.element(vs2, index, wide.sew)
            } else {
                let x = this.element(vs2, index, sew);
                this.widened(x, sew)
            };
            let y = this.operand(from, index, sew);
            let y = this.widened(y, sew);
            let value = match op {
                0x30 | 0x34 => this.sum(Sum::Add, wide.sew, x, y, mode),
                0x32 | 0x36 => this.sum(Sum::Subtract, wide.sew, x, y, mode),
                0x38 => this.sum(Sum::Multiply, wide.sew, x, y, mode),
                _ => {
                    let held = this.element(vd, index, wide.sew);
                    let (product, added) = match op & 3 {
                        0 => (0, 0),
                        1 => (sign, sign),
                        2 => (0, sign),
                        _ => (sign, 0),
                    };
                    this.fuse(wide.sew, y ^ product, x, held ^ added, mode)
                }
            };
            this.set_element(vd, index, wide.sew, value);
        });
        Ok(())
    }

    /// The conversions, by the `which` in the place of the second operand.
    fn float_conversion(&mut self, which: usize, mode: Round, work: Work) -> Ran {
        let Work {
            shape,
            all,
            vd,
            vs2,
        } = work;
        let Shape { sew, .. } = shape;
        let is_signed = which & 1 != 0;
        let mode = if which & 6 == 6 { Round::Zero } else { mode };
        // By the low three bits: to an integer, from one, or between the formats.
        let (to_number, between) = (which & 6 == 2, which & 7 == 4);
        match which >> 3 {
            0 => {
                legal(which < 8 && which & 6 != 4)?;
                let of = format(sew)?;
                self.groups(work, Operand::Value(0))?;
                self.each(all, |this, index| {
                    let x = this.element(vs2, index, sew);
                    let (value, flags) = if to_number {
                        of_integer(of, x, sew, is_signed, mode)
                    } else {
                        to_integer(of, x, sew, is_signed, mode)
                    };
                    this.raise(flags);
                    this.set_element(vd, index, sew, value);
                });
            }
            1 => {
                legal(between || which & 6 != 4)?;
                let wide = shape.wider()?;
                let to = format(wide.sew)?;
                let of = if to_number { to } else { format(sew)? };
                Self::widens(shape, wide, all, vd, &[Operand::Group(vs2)])?;
                self.each(all, |this, index| {
                    let x = this.element(vs2, index, sew);
                    let (value, flags) = if between {
                        of.convert(x, to, mode)
                    } else if to_number {
                        of_integer(to, x, sew, is_signed, mode)
                    } else {
                        to_integer(of, x, wide.sew, is_signed, mode)
                    };
                    this.raise(flags);
                    this.set_element(vd, index, wide.sew, value);
                });
            }
            2 => {
                let odd = which & 7 == 5;
                let wide = self.narrows(work)?;
                let of = format(wide.sew)?;
                let to = if to_number || between || odd {
                    format(sew)?
                } else {
                    of
                };
                self.each(all, |this, index| {
                    let x = this.element(vs2, index, wide.sew);
                    let (value, flags) = if odd {
                        // What is left out is said by the lowest bit.
                        let (value, flags) = of.convert(x, to, Round::Zero);
                        (value | u64::from(flags & NX != 0), flags)
                    } else if between {
                        of.convert(x, to, mode)
                    } else if to_number {
                        of_integer(to, x, wide.sew, is_signed, mode)
                    } else {
                        to_integer(of, x, sew, is_signed, mode)
                    };
                    this.raise(flags);
                    this.set_element(vd, index, sew, value);
                });
            }
            _ => return Err(Refused::Illegal),
        }
        Ok(())
    }
}
