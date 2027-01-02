//! The exception flags of what the host computed to nearest even, found from the operands and
//! the result: what rounding left out of a sum or a product is a number of the host's own.
//!
//! Each of these answers at once for ordinary numbers. Where the result is a NaN, infinite or
//! tiny, or something below might be, the operation is done once more in `soft`, which knows
//! the flags of everything. Translated code calls the same (`wasm`).

use crate::fused::{parts, quick, rest_of_product, to_odd, two_sum};
use crate::soft::{DOUBLE, Format, NX, Round, SINGLE};

const NEAREST: Round = Round::NearestEven;

/// What was computed. The numbers are what translated code says.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum Operation {
    Add = 0,
    Subtract = 1,
    Multiply = 2,
    Divide = 3,
    SquareRoot = 4,
    /// `feq`, `fmin` and `fmax`, and the others a quiet NaN is no error for.
    Quiet = 5,
    /// `flt` and `fle`.
    Ordered = 6,
    /// To the other of the two formats.
    Convert = 7,
}

impl Operation {
    /// The operation translated code calls `number`.
    #[cfg(target_arch = "wasm32")]
    pub const fn new(number: u32) -> Self {
        match number {
            0 => Self::Add,
            1 => Self::Subtract,
            2 => Self::Multiply,
            3 => Self::Divide,
            4 => Self::SquareRoot,
            5 => Self::Quiet,
            6 => Self::Ordered,
            _ => Self::Convert,
        }
    }
}

const fn inexact(is: bool) -> u64 {
    if is { NX } else { 0 }
}

/// The flags in `soft`, whatever the operands are.
#[cold]
#[inline(never)]
fn slowly(format: Format, of: Operation, x: u64, y: u64) -> u64 {
    match of {
        Operation::Add => format.add(x, y, false, NEAREST).1,
        Operation::Subtract => format.add(x, y, true, NEAREST).1,
        Operation::Multiply => format.multiply(x, y, NEAREST).1,
        Operation::Divide => format.divide(x, y, NEAREST).1,
        Operation::SquareRoot => format.square_root(x, NEAREST).1,
        Operation::Quiet => format.signals(x, y),
        Operation::Ordered => format.compare(x, y, 0).1,
        Operation::Convert => format.signals(x, x),
    }
}

/// The flags of an operation on doubles that gave `result`.
#[inline]
pub fn flags(of: Operation, x: f64, y: f64, result: f64) -> u64 {
    match of {
        // A sum that is tiny is exact. One that is exact has no rest here however large its
        // parts are, and a rest that overflows is not zero.
        Operation::Add if result.is_finite() => return inexact(two_sum(x, y).1 != 0.0),
        Operation::Subtract if result.is_finite() => return inexact(two_sum(x, -y).1 != 0.0),
        Operation::Multiply => {
            if quick(x) && quick(y) {
                return inexact(rest_of_product(x, y, result) != 0.0);
            }
            if result == 0.0 && (x == 0.0 || y == 0.0) {
                return 0;
            }
        }
        Operation::Divide => {
            if quick(x) && quick(y) {
                let product = result * y;
                return inexact(product != x || rest_of_product(result, y, product) != 0.0);
            }
            if result == 0.0 && x == 0.0 {
                return 0;
            }
        }
        Operation::SquareRoot => {
            if quick(x) && x > 0.0 {
                let product = result * result;
                return inexact(product != x || rest_of_product(result, result, product) != 0.0);
            }
            if x == 0.0 {
                return 0;
            }
        }
        Operation::Quiet | Operation::Ordered if !x.is_nan() && !y.is_nan() => return 0,
        // The single it became, as a double again.
        Operation::Convert => return narrow(x, result as f32),
        _ => {}
    }
    slowly(DOUBLE, of, x.to_bits(), y.to_bits())
}

/// Whether a result that was rounded cannot have been tiny. The smallest normal number itself
/// may be what something tiny was rounded to.
fn normal(result: f32) -> bool {
    result.is_finite() && result.abs() > f32::MIN_POSITIVE
}

/// The flags of an operation on singles that gave `result`. A double holds the product of two
/// singles exactly.
#[inline]
pub fn flags_single(of: Operation, x: f32, y: f32, result: f32) -> u64 {
    let (a, b, wide) = (f64::from(x), f64::from(y), f64::from(result));
    match of {
        Operation::Add | Operation::Subtract if result.is_finite() => {
            let (sum, rest) = two_sum(a, if of == Operation::Add { b } else { -b });
            return inexact(sum != wide || rest != 0.0);
        }
        Operation::Multiply if normal(result) || (result == 0.0 && a * b == 0.0) => {
            return inexact(a * b != wide);
        }
        Operation::Divide if normal(result) => return inexact(wide * b != a),
        Operation::Divide if result == 0.0 && x == 0.0 => return 0,
        Operation::SquareRoot if result.is_finite() => return inexact(wide * wide != a),
        Operation::Quiet | Operation::Ordered if !x.is_nan() && !y.is_nan() => return 0,
        _ => {}
    }
    slowly(SINGLE, of, u64::from(x.to_bits()), u64::from(y.to_bits()))
}

/// The flags of `x * y + z`.
#[inline]
pub fn fused(x: f64, y: f64, z: f64) -> u64 {
    if quick(x) && quick(y) {
        if quick(z) {
            let (sum, tail, lost) = parts(x, y, z);
            return inexact(lost != 0.0 || two_sum(sum, tail).1 != 0.0);
        }
        if z == 0.0 {
            return inexact(rest_of_product(x, y, x * y) != 0.0);
        }
    }
    let product = x * y;
    if (x == 0.0 || y == 0.0) && product == 0.0 && z.is_finite() {
        return 0;
    }
    fused_slowly(DOUBLE, x.to_bits(), y.to_bits(), z.to_bits())
}

/// The flags of `x * y + z` of singles.
#[inline]
pub fn fused_single(x: f32, y: f32, z: f32) -> u64 {
    let (sum, lost) = two_sum(f64::from(x) * f64::from(y), f64::from(z));
    if sum.is_finite() {
        let odd = to_odd(sum, lost);
        let result = odd as f32;
        if normal(result) || (sum == 0.0 && lost == 0.0) {
            return inexact(lost != 0.0 || f64::from(result) != sum);
        }
    }
    let bits = |value: f32| u64::from(value.to_bits());
    fused_slowly(SINGLE, bits(x), bits(y), bits(z))
}

#[cold]
#[inline(never)]
fn fused_slowly(format: Format, x: u64, y: u64, z: u64) -> u64 {
    format.fused(x, y, z, NEAREST, true).1
}

/// The flags of `fcvt.s.d`.
#[inline]
pub fn narrow(x: f64, result: f32) -> u64 {
    if normal(result) || x == 0.0 {
        return inexact(f64::from(result) != x);
    }
    DOUBLE.convert(x.to_bits(), SINGLE, NEAREST).1
}

/// The flag of what computes nothing, as `fcvt.d.s`: that an operand is a signaling NaN.
#[inline]
pub fn signals_single(x: f32, y: f32) -> u64 {
    flags_single(Operation::Quiet, x, y, 0.0)
}

/// The flags of `fcvt` from a double, or a single as one, to an integer of `kind`, in any mode.
#[inline]
pub fn to_integer(x: f64, kind: u32, rm: u32) -> u64 {
    // What no mode rounds out of the type. A NaN is in no range.
    let within = match kind {
        0 => x > -2_147_483_648.0 && x < 2_147_483_647.0,
        1 => (0.0..4_294_967_295.0).contains(&x),
        2 => x.abs() < 9_223_372_036_854_774_784.0,
        _ => (0.0..18_446_744_073_709_549_568.0).contains(&x),
    };
    if within {
        return inexact(x.trunc() != x);
    }
    Round::new(rm).map_or(0, |mode| DOUBLE.to_integer(x.to_bits(), kind, mode).1)
}

/// The flags of `fcvt` from an integer of `kind`: whether it has more digits than the format.
#[inline]
pub fn of_integer(x: u64, kind: u32, wide: bool) -> u64 {
    let magnitude = match kind {
        0 => u64::from((x as i32).unsigned_abs()),
        1 => u64::from(x as u32),
        2 => (x as i64).unsigned_abs(),
        _ => x,
    };
    if magnitude == 0 {
        return 0;
    }
    let digits = 64 - magnitude.leading_zeros() - magnitude.trailing_zeros();
    inexact(digits > if wide { 53 } else { 24 })
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Random(u64);

    impl Random {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }

        /// A number of `exponent` and `fraction` bits: edges, few digits so that much is exact,
        /// exponents near each other, and anything.
        fn number(&mut self, exponent: u32, fraction: u32) -> u64 {
            let (ones, half) = ((1 << exponent) - 1, (1 << (exponent - 1)) - 1);
            let digits = match self.next() % 5 {
                0 => 0,
                1 => self.next() & 7,
                2 => self.next() << (self.next() % u64::from(fraction)),
                3 => u64::MAX << (self.next() % u64::from(fraction)),
                _ => self.next(),
            } & ((1 << fraction) - 1);
            let field = match self.next() % 8 {
                0 => self.next() & ones,
                1 => [0, 1, ones, ones - 1][(self.next() % 4) as usize],
                _ => half - 8 + self.next() % 16,
            };
            (self.next() & 1) << (exponent + fraction) | field << fraction | digits
        }
    }

    const ALL: [Operation; 7] = [
        Operation::Add,
        Operation::Subtract,
        Operation::Multiply,
        Operation::Divide,
        Operation::SquareRoot,
        Operation::Quiet,
        Operation::Ordered,
    ];

    macro_rules! result {
        ($of:expr, $x:expr, $y:expr) => {
            match $of {
                Operation::Add => $x + $y,
                Operation::Subtract => $x - $y,
                Operation::Multiply => $x * $y,
                Operation::Divide => $x / $y,
                Operation::SquareRoot => $x.sqrt(),
                _ => 0.0,
            }
        };
    }

    /// Against `soft`, whose flags are compared with a processor's in tests/fixtures/elf.
    #[test]
    fn the_flags_are_those_of_soft() {
        let mut random = Random(0x9e37_79b9_7f4a_7c15);
        for turn in 0..3_000_000_u32 {
            let of = ALL[turn as usize % ALL.len()];
            let (x, mut y, z) = (
                random.number(11, 52),
                random.number(11, 52),
                random.number(11, 52),
            );
            if random.next().is_multiple_of(8) {
                y = x.wrapping_add(random.next() % 3);
            }
            let (a, b, c) = (f64::from_bits(x), f64::from_bits(y), f64::from_bits(z));
            assert_eq!(
                flags(of, a, b, result!(of, a, b)),
                slowly(DOUBLE, of, x, y),
                "{of:?} {a:e} {b:e}"
            );
            for c in [c, -(a * b), b] {
                assert_eq!(
                    fused(a, b, c),
                    fused_slowly(DOUBLE, x, y, c.to_bits()),
                    "{a:e} * {b:e} + {c:e}"
                );
            }
            assert_eq!(
                narrow(a, a as f32),
                DOUBLE.convert(x, SINGLE, NEAREST).1,
                "{a:e}"
            );
            let (x, y, z) = (
                random.number(8, 23) as u32,
                random.number(8, 23) as u32,
                random.number(8, 23) as u32,
            );
            let (a, b, c) = (f32::from_bits(x), f32::from_bits(y), f32::from_bits(z));
            let (x, y) = (u64::from(x), u64::from(y));
            assert_eq!(
                flags_single(of, a, b, result!(of, a, b)),
                slowly(SINGLE, of, x, y),
                "{of:?} {a:e} {b:e}"
            );
            for c in [c, -(a * b), b] {
                assert_eq!(
                    fused_single(a, b, c),
                    fused_slowly(SINGLE, x, y, u64::from(c.to_bits())),
                    "{a:e} * {b:e} + {c:e}"
                );
            }
            assert_eq!(
                signals_single(a, a),
                SINGLE.convert(x, DOUBLE, NEAREST).1,
                "{a:e}"
            );
        }
    }

    #[test]
    fn conversions_of_integers_are_exact_or_not() {
        let mut random = Random(0x2545_f491_4f6c_dd1d);
        for _ in 0..1_000_000 {
            let scale = random.next() % 70;
            let (x, rm) = (random.number(11, 52), (random.next() % 5) as u32);
            let value = f64::from_bits(x & 0x800f_ffff_ffff_ffff | (1020 + scale) << 52);
            let integer = (random.next() as i64 >> (random.next() % 64)) as u64
                & u64::MAX << (random.next() % 64);
            for kind in 0..4 {
                for value in [value, value.trunc(), value.round() + 0.5, f64::from_bits(x)] {
                    let mode = Round::new(rm).expect("a mode");
                    assert_eq!(
                        to_integer(value, kind, rm),
                        DOUBLE.to_integer(value.to_bits(), kind, mode).1,
                        "{value:e} as {kind} by {mode:?}"
                    );
                }
                for (wide, format) in [(true, DOUBLE), (false, SINGLE)] {
                    assert_eq!(
                        of_integer(integer, kind, wide),
                        format.of_integer(integer, kind, NEAREST).1,
                        "{integer:#x} of {kind}"
                    );
                }
            }
        }
    }
}
