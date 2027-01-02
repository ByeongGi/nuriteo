//! F and D arithmetic on the bit patterns the registers hold.
//!
//! A single-precision value sits in the low half of a 64-bit register with the high half all
//! ones (NaN boxing); any other pattern reads as the canonical NaN. Arithmetic here is the
//! host's: it rounds to nearest even and raises no exception flags. For a hart that looks at
//! `fflags` `quick` finds them, and one that asks for another rounding mode computes in `soft`.

const BOX: u64 = 0xffff_ffff_0000_0000;
const NAN32: u32 = 0x7fc0_0000;
const NAN64: u64 = 0x7ff8_0000_0000_0000;

/// The single in a register.
#[inline(always)]
pub fn single(reg: u64) -> f32 {
    f32::from_bits(if reg >= BOX { reg as u32 } else { NAN32 })
}

/// The double in a register.
#[inline(always)]
pub fn double(reg: u64) -> f64 {
    f64::from_bits(reg)
}

/// Boxes single bits as they are, for moves, loads and sign injection.
#[inline(always)]
pub fn box_bits(bits: u32) -> u64 {
    BOX | u64::from(bits)
}

/// Boxes an arithmetic result; every NaN becomes the canonical one.
///
/// Which NaN an operation gives is not specified, so the compiler may take `if value.is_nan()
/// { NAN } else { value }` for `value`, and does for some. What the bits are is another matter.
#[inline(always)]
pub fn box_single(value: f32) -> u64 {
    let bits = value.to_bits();
    box_bits(if bits << 1 > 0xff00_0000 { NAN32 } else { bits })
}

/// The bits of an arithmetic result; every NaN becomes the canonical one.
#[inline(always)]
pub fn bits_double(value: f64) -> u64 {
    let bits = value.to_bits();
    if bits << 1 > 0xffe0_0000_0000_0000 {
        NAN64
    } else {
        bits
    }
}

macro_rules! min_max {
    ($min:ident, $max:ident, $ty:ty) => {
        /// IEEE 754-2019 minimumNumber: a NaN loses to a number, and -0 is below +0.
        pub fn $min(a: $ty, b: $ty) -> $ty {
            if a.is_nan() {
                b
            } else if b.is_nan() {
                a
            } else if a == b {
                if a.is_sign_negative() { a } else { b }
            } else if a < b {
                a
            } else {
                b
            }
        }

        /// IEEE 754-2019 maximumNumber.
        pub fn $max(a: $ty, b: $ty) -> $ty {
            if a.is_nan() {
                b
            } else if b.is_nan() {
                a
            } else if a == b {
                if a.is_sign_positive() { a } else { b }
            } else if a > b {
                a
            } else {
                b
            }
        }
    };
}

min_max!(min32, max32, f32);
min_max!(min64, max64, f64);

/// The `fclass` mask of a value given its sign, whether it is zero, subnormal, infinite, and its NaN kind.
fn class(negative: bool, zero: bool, subnormal: bool, infinite: bool, nan: Option<bool>) -> u64 {
    match nan {
        Some(quiet) => 1 << (8 + u64::from(quiet)),
        None => {
            let rank = if infinite {
                0
            } else if zero {
                3
            } else if subnormal {
                2
            } else {
                1
            };
            1 << if negative { rank } else { 7 - rank }
        }
    }
}

/// `fclass.s`.
pub fn class32(value: f32) -> u64 {
    let nan = value.is_nan().then(|| value.to_bits() & 0x0040_0000 != 0);
    class(
        value.is_sign_negative(),
        value == 0.0,
        value.is_subnormal(),
        value.is_infinite(),
        nan,
    )
}

/// `fclass.d`.
pub fn class64(value: f64) -> u64 {
    let nan = value
        .is_nan()
        .then(|| value.to_bits() & 0x0008_0000_0000_0000 != 0);
    class(
        value.is_sign_negative(),
        value == 0.0,
        value.is_subnormal(),
        value.is_infinite(),
        nan,
    )
}

/// Rounds to an integral value in rounding mode `rm`; `None` for a reserved mode.
fn round(value: f64, rm: u32) -> Option<f64> {
    Some(match rm {
        0 => value.round_ties_even(),
        1 => value.trunc(),
        2 => value.floor(),
        3 => value.ceil(),
        4 => value.round(),
        _ => return None,
    })
}

/// `fcvt` to an integer: `kind` is the instruction's rs2 field (0 `w`, 1 `wu`, 2 `l`, 3 `lu`).
/// Out-of-range values saturate and a NaN gives the largest value, as the ISA has it.
pub fn to_int(value: f64, kind: u32, rm: u32) -> Option<u64> {
    let nan = value.is_nan();
    let rounded = round(value, rm)?;
    Some(match kind {
        0 => (if nan { i32::MAX } else { rounded as i32 }) as i64 as u64,
        1 => (if nan { u32::MAX } else { rounded as u32 }) as i32 as i64 as u64,
        2 => (if nan { i64::MAX } else { rounded as i64 }) as u64,
        3 => {
            if nan {
                u64::MAX
            } else {
                rounded as u64
            }
        }
        _ => return None,
    })
}

/// `fcvt.s` from the integer in `x`, by the same `kind`.
pub fn single_from_int(x: u64, kind: u32) -> Option<f32> {
    Some(match kind {
        0 => x as i32 as f32,
        1 => x as u32 as f32,
        2 => x as i64 as f32,
        3 => x as f32,
        _ => return None,
    })
}

/// `fcvt.d` from the integer in `x`, by the same `kind`.
pub fn double_from_int(x: u64, kind: u32) -> Option<f64> {
    Some(match kind {
        0 => f64::from(x as i32),
        1 => f64::from(x as u32),
        2 => x as i64 as f64,
        3 => x as f64,
        _ => return None,
    })
}
