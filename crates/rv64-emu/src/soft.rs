//! F, D and Zfh arithmetic in integers, for a hart that looks at `fcsr`: every result is rounded in
//! the mode asked for and comes with the IEEE 754 exception flags it raises.
//!
//! The arithmetic of `float` is the host's: round to nearest even, no flags. That is what a
//! program gets until it writes `fcsr` or reads the flags; from then on its hart computes here
//! (`Cpu::precise`). Half precision, which the host does not have, is always computed here. A result is first held exactly, as a sign, an integer and a power of two
//! with one bit for whatever was lost below, and then rounded once by [`Format::round`].
//!
//! NaNs are RISC-V's: every NaN result is the canonical quiet one, and a signaling operand
//! raises the invalid flag. Tininess is detected after rounding.

/// Inexact.
pub const NX: u64 = 1;
/// Underflow.
pub const UF: u64 = 2;
/// Overflow.
pub const OF: u64 = 4;
/// Division of a finite number by zero.
pub const DZ: u64 = 8;
/// Invalid operation.
pub const NV: u64 = 16;

/// A rounding mode of `frm` or of an instruction's `rm` field.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Round {
    /// To nearest, ties to even.
    NearestEven,
    /// Toward zero.
    Zero,
    /// Down, toward negative infinity.
    Down,
    /// Up, toward positive infinity.
    Up,
    /// To nearest, ties away from zero.
    NearestAway,
}

impl Round {
    /// The mode `rm` names; `None` for the reserved encodings and for 7, which stands for `frm`.
    pub fn new(rm: u32) -> Option<Self> {
        Some(match rm {
            0 => Self::NearestEven,
            1 => Self::Zero,
            2 => Self::Down,
            3 => Self::Up,
            4 => Self::NearestAway,
            _ => return None,
        })
    }

    /// Whether a magnitude that lost `half` (the first bit below) and `rest` (anything after
    /// it) goes up by one unit; `odd` is the last bit kept.
    fn up(self, negative: bool, odd: bool, half: bool, rest: bool) -> bool {
        match self {
            Self::NearestEven => half && (rest || odd),
            Self::Zero => false,
            Self::Down => negative && (half || rest),
            Self::Up => !negative && (half || rest),
            Self::NearestAway => half,
        }
    }
}

/// A binary interchange format: binary16, binary32 or binary64.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Format {
    /// Bits of the fraction field.
    fraction: u32,
    /// Bits of the exponent field.
    exponent: u32,
}

/// binary16.
pub const HALF: Format = Format {
    fraction: 10,
    exponent: 5,
};
/// binary32.
pub const SINGLE: Format = Format {
    fraction: 23,
    exponent: 8,
};
/// binary64.
pub const DOUBLE: Format = Format {
    fraction: 52,
    exponent: 11,
};

/// What a bit pattern holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Value {
    Nan {
        signaling: bool,
    },
    Infinite {
        negative: bool,
    },
    Zero {
        negative: bool,
    },
    /// `significand * 2^exponent`, the significand not zero.
    Finite {
        negative: bool,
        significand: u64,
        exponent: i32,
    },
}

/// The bits `count` places down, and whether any set bit fell off.
fn shift_right(value: u128, count: u32) -> (u128, bool) {
    if count == 0 {
        (value, false)
    } else if count >= 128 {
        (0, value != 0)
    } else {
        (value >> count, value & ((1 << count) - 1) != 0)
    }
}

/// The largest integer whose square is at most `value`.
fn square_root(value: u128) -> u128 {
    let mut root = 0u128;
    let mut bit = 1u128 << 126;
    let mut rest = value;
    while bit > value {
        bit >>= 2;
    }
    while bit != 0 {
        if rest >= root + bit {
            rest -= root + bit;
            root = (root >> 1) + bit;
        } else {
            root >>= 1;
        }
        bit >>= 2;
    }
    root
}

impl Format {
    fn bias(self) -> i32 {
        (1 << (self.exponent - 1)) - 1
    }

    fn sign_bit(self) -> u64 {
        1 << (self.fraction + self.exponent)
    }

    fn exponent_mask(self) -> u64 {
        (1 << self.exponent) - 1
    }

    /// The canonical NaN: quiet, positive, no payload.
    pub fn nan(self) -> u64 {
        (self.exponent_mask() << self.fraction) | (1 << (self.fraction - 1))
    }

    fn infinity(self, negative: bool) -> u64 {
        (self.exponent_mask() << self.fraction) | if negative { self.sign_bit() } else { 0 }
    }

    fn zero(self, negative: bool) -> u64 {
        if negative { self.sign_bit() } else { 0 }
    }

    /// The largest finite magnitude.
    fn largest(self, negative: bool) -> u64 {
        self.infinity(negative) - 1
    }

    fn unpack(self, bits: u64) -> Value {
        let negative = bits & self.sign_bit() != 0;
        let field = (bits >> self.fraction) & self.exponent_mask();
        let fraction = bits & ((1 << self.fraction) - 1);
        let lowest = 1 - self.bias() - self.fraction as i32;
        if field == self.exponent_mask() {
            if fraction == 0 {
                Value::Infinite { negative }
            } else {
                Value::Nan {
                    signaling: fraction >> (self.fraction - 1) == 0,
                }
            }
        } else if field == 0 {
            if fraction == 0 {
                Value::Zero { negative }
            } else {
                Value::Finite {
                    negative,
                    significand: fraction,
                    exponent: lowest,
                }
            }
        } else {
            Value::Finite {
                negative,
                significand: fraction | (1 << self.fraction),
                exponent: lowest + field as i32 - 1,
            }
        }
    }

    /// Rounds `significand * 2^exponent`, which is not zero, to the format; `lost` says that
    /// the true magnitude is a little above it, by less than one unit of the significand.
    fn round(
        self,
        negative: bool,
        significand: u128,
        exponent: i32,
        lost: bool,
        mode: Round,
    ) -> (u64, u64) {
        let precision = self.fraction + 1;
        let top = 127 - significand.leading_zeros() as i32;
        // The value is in [2^magnitude, 2^(magnitude + 1)).
        let magnitude = exponent + top;
        let smallest = 1 - self.bias();
        // What one unit of the result is worth: fixed below the smallest normal number.
        let unit = magnitude.max(smallest) - self.fraction as i32;
        let cut = |unit: i32| -> (u128, bool, bool) {
            let down = unit - exponent;
            if down <= 0 {
                return (significand << down.unsigned_abs(), false, lost);
            }
            let (kept, below) = shift_right(significand, down.unsigned_abs() - 1);
            (kept >> 1, kept & 1 != 0, below || lost)
        };
        let (mut kept, half, rest) = cut(unit);
        let inexact = half || rest;
        if mode.up(negative, kept & 1 != 0, half, rest) {
            kept += 1;
        }
        let mut unit = unit;
        if kept >> precision != 0 {
            kept >>= 1;
            unit += 1;
        }
        let mut flags = if inexact { NX } else { 0 };
        if kept >> self.fraction == 0 {
            // Subnormal or zero. Tiny after rounding: so is a value below the smallest normal
            // number unless, rounded as if no exponent were too small, it reaches that number.
            flags |= if inexact { UF } else { 0 };
            return (self.zero(negative) | kept as u64, flags);
        }
        if magnitude < smallest && inexact {
            let (wide, half, rest) = cut(magnitude - self.fraction as i32);
            let reaches =
                mode.up(negative, wide & 1 != 0, half, rest) && (wide + 1) >> precision != 0;
            if !reaches {
                flags |= UF;
            }
        }
        let field = unit + self.fraction as i32 + self.bias();
        if field >= self.exponent_mask() as i32 {
            let infinite = match mode {
                Round::NearestEven | Round::NearestAway => true,
                Round::Zero => false,
                Round::Down => negative,
                Round::Up => !negative,
            };
            let bits = if infinite {
                self.infinity(negative)
            } else {
                self.largest(negative)
            };
            return (bits, OF | NX);
        }
        let fraction = kept as u64 & ((1 << self.fraction) - 1);
        (
            self.zero(negative) | ((field as u64) << self.fraction) | fraction,
            flags,
        )
    }

    /// A NaN result when either operand is one: the canonical NaN, invalid if one signals.
    fn nan_of(self, values: &[Value]) -> Option<(u64, u64)> {
        let mut found = false;
        let mut flags = 0;
        for value in values {
            if let Value::Nan { signaling } = *value {
                found = true;
                if signaling {
                    flags = NV;
                }
            }
        }
        found.then_some((self.nan(), flags))
    }

    /// `x + y` of two finite numbers given exactly, either of which may be zero.
    fn sum(self, x: (bool, u128, i32), y: (bool, u128, i32), mode: Round) -> (u64, u64) {
        // The zero of an exact cancellation, and of adding zeros of unlike sign.
        let cancelled = mode == Round::Down;
        match (x.1 == 0, y.1 == 0) {
            (true, true) => {
                let negative = if x.0 == y.0 { x.0 } else { cancelled };
                return (self.zero(negative), 0);
            }
            (true, false) => return self.round(y.0, y.1, y.2, false, mode),
            (false, true) => return self.round(x.0, x.1, x.2, false, mode),
            (false, false) => {}
        }
        // Both with their top bit at 126, which loses nothing of at most 106 bits.
        let align = |(negative, significand, exponent): (bool, u128, i32)| {
            let up = significand.leading_zeros() as i32 - 1;
            (negative, significand << up, exponent - up)
        };
        let (x, y) = (align(x), align(y));
        let (big, small) = if (x.2, x.1) >= (y.2, y.1) {
            (x, y)
        } else {
            (y, x)
        };
        let (lowered, lost) = shift_right(small.1, (big.2 - small.2).unsigned_abs());
        if big.0 == small.0 {
            // The sum may reach bit 127; one more bit down keeps it in the word.
            let total = (big.1 >> 1) + (lowered >> 1) + (big.1 & lowered & 1);
            let dropped = (big.1 ^ lowered) & 1 != 0;
            return self.round(big.0, total, big.2 + 1, dropped || lost, mode);
        }
        // What was shifted out of the smaller makes the difference a little less: one unit
        // less with something lost above it.
        let difference = big.1 - lowered - u128::from(lost);
        if difference == 0 {
            return (self.zero(cancelled), 0);
        }
        self.round(big.0, difference, big.2, lost, mode)
    }

    /// The exact parts of a finite value, zero included.
    fn exact(value: Value) -> (bool, u128, i32) {
        match value {
            Value::Finite {
                negative,
                significand,
                exponent,
            } => (negative, u128::from(significand), exponent),
            Value::Zero { negative } => (negative, 0, 0),
            Value::Nan { .. } | Value::Infinite { .. } => unreachable!("finite values only"),
        }
    }

    /// `x + y`, or `x - y` with `subtract`.
    pub fn add(self, x: u64, y: u64, subtract: bool, mode: Round) -> (u64, u64) {
        let (x, y) = (self.unpack(x), self.unpack(y));
        if let Some(nan) = self.nan_of(&[x, y]) {
            return nan;
        }
        let flip = |negative: bool| negative != subtract;
        match (x, y) {
            (Value::Infinite { negative: a }, Value::Infinite { negative: b }) => {
                if a == flip(b) {
                    (self.infinity(a), 0)
                } else {
                    (self.nan(), NV)
                }
            }
            (Value::Infinite { negative }, _) => (self.infinity(negative), 0),
            (_, Value::Infinite { negative }) => (self.infinity(flip(negative)), 0),
            _ => {
                let y = Self::exact(y);
                self.sum(Self::exact(x), (flip(y.0), y.1, y.2), mode)
            }
        }
    }

    /// `x * y`.
    pub fn multiply(self, x: u64, y: u64, mode: Round) -> (u64, u64) {
        self.fused(x, y, self.zero(true), mode, false)
    }

    /// `x * y + z` with one rounding. `fused` is false for a plain product, whose zero has
    /// the product's sign.
    pub fn fused(self, x: u64, y: u64, z: u64, mode: Round, fused: bool) -> (u64, u64) {
        let (x, y, z) = (self.unpack(x), self.unpack(y), self.unpack(z));
        let sign = |value: Value| match value {
            Value::Infinite { negative }
            | Value::Zero { negative }
            | Value::Finite { negative, .. } => negative,
            Value::Nan { .. } => false,
        };
        let negative = sign(x) != sign(y);
        let infinite = |value: Value| matches!(value, Value::Infinite { .. });
        let zero = |value: Value| matches!(value, Value::Zero { .. });
        // Infinity times zero is invalid whatever the addend is, a quiet NaN included.
        let undefined = (infinite(x) && zero(y)) || (zero(x) && infinite(y));
        if let Some((nan, flags)) = self.nan_of(&[x, y, z]) {
            return (nan, if undefined { NV } else { flags });
        }
        if undefined {
            return (self.nan(), NV);
        }
        if infinite(x) || infinite(y) {
            return match z {
                Value::Infinite { negative: other } if other != negative => (self.nan(), NV),
                _ => (self.infinity(negative), 0),
            };
        }
        if let Value::Infinite { negative } = z {
            return (self.infinity(negative), 0);
        }
        let (x, y) = (Self::exact(x), Self::exact(y));
        let product = (negative, x.1 * y.1, x.2 + y.2);
        if !fused {
            return if product.1 == 0 {
                (self.zero(negative), 0)
            } else {
                self.round(negative, product.1, product.2, false, mode)
            };
        }
        self.sum(product, Self::exact(z), mode)
    }

    /// `x / y`.
    pub fn divide(self, x: u64, y: u64, mode: Round) -> (u64, u64) {
        let (x, y) = (self.unpack(x), self.unpack(y));
        if let Some(nan) = self.nan_of(&[x, y]) {
            return nan;
        }
        match (x, y) {
            (Value::Infinite { .. }, Value::Infinite { .. })
            | (Value::Zero { .. }, Value::Zero { .. }) => (self.nan(), NV),
            (
                Value::Infinite { negative: a },
                Value::Zero { negative: b } | Value::Finite { negative: b, .. },
            ) => (self.infinity(a != b), 0),
            (
                Value::Zero { negative: a },
                Value::Infinite { negative: b } | Value::Finite { negative: b, .. },
            )
            | (Value::Finite { negative: a, .. }, Value::Infinite { negative: b }) => {
                (self.zero(a != b), 0)
            }
            (Value::Finite { negative: a, .. }, Value::Zero { negative: b }) => {
                (self.infinity(a != b), DZ)
            }
            (
                Value::Finite {
                    negative: a,
                    significand: top,
                    exponent: top_exponent,
                },
                Value::Finite {
                    negative: b,
                    significand: bottom,
                    exponent: bottom_exponent,
                },
            ) => {
                // Both with their top bit at 63, so that the quotient has 63 or 64 bits.
                let (up, down) = (top.leading_zeros(), bottom.leading_zeros());
                let top = u128::from(top << up) << 63;
                let bottom = u128::from(bottom << down);
                let exponent = top_exponent - up as i32 - (bottom_exponent - down as i32) - 63;
                self.round(a != b, top / bottom, exponent, top % bottom != 0, mode)
            }
            (Value::Nan { .. }, _) | (_, Value::Nan { .. }) => unreachable!("NaNs returned above"),
        }
    }

    /// The square root of `x`.
    pub fn square_root(self, x: u64, mode: Round) -> (u64, u64) {
        match self.unpack(x) {
            Value::Nan { signaling } => (self.nan(), if signaling { NV } else { 0 }),
            Value::Zero { negative } => (self.zero(negative), 0),
            Value::Infinite { negative: false } => (self.infinity(false), 0),
            Value::Infinite { negative: true } | Value::Finite { negative: true, .. } => {
                (self.nan(), NV)
            }
            Value::Finite {
                significand,
                exponent,
                ..
            } => {
                // The top bit at 125 or 124, whichever leaves an even exponent.
                let up = significand.leading_zeros() as i32 + 62;
                let up = up - ((exponent - up) & 1);
                let square = u128::from(significand) << up;
                let root = square_root(square);
                self.round(
                    false,
                    root,
                    (exponent - up) / 2,
                    root * root != square,
                    mode,
                )
            }
        }
    }

    /// `x` in the format `to`.
    pub fn convert(self, x: u64, to: Format, mode: Round) -> (u64, u64) {
        match self.unpack(x) {
            Value::Nan { signaling } => (to.nan(), if signaling { NV } else { 0 }),
            Value::Infinite { negative } => (to.infinity(negative), 0),
            Value::Zero { negative } => (to.zero(negative), 0),
            Value::Finite {
                negative,
                significand,
                exponent,
            } => to.round(negative, u128::from(significand), exponent, false, mode),
        }
    }

    /// The integer `x` holds, signed when `signed`, as `fcvt` gives it: `kind` is the
    /// instruction's rs2 field (0 `w`, 1 `wu`, 2 `l`, 3 `lu`).
    pub fn of_integer(self, x: u64, kind: u32, mode: Round) -> (u64, u64) {
        let (negative, magnitude) = match kind {
            0 => ((x as i32) < 0, u64::from((x as i32).unsigned_abs())),
            1 => (false, u64::from(x as u32)),
            2 => ((x as i64) < 0, (x as i64).unsigned_abs()),
            _ => (false, x),
        };
        if magnitude == 0 {
            return (0, 0);
        }
        self.round(negative, u128::from(magnitude), 0, false, mode)
    }

    /// `x` as an integer of `kind`, sign-extended into the register. A value out of range,
    /// an infinity or a NaN is invalid and gives the nearest end of the range, a NaN the top.
    pub fn to_integer(self, x: u64, kind: u32, mode: Round) -> (u64, u64) {
        let (lowest, highest): (i128, i128) = match kind {
            0 => (i128::from(i32::MIN), i128::from(i32::MAX)),
            1 => (0, i128::from(u32::MAX)),
            2 => (i128::from(i64::MIN), i128::from(i64::MAX)),
            _ => (0, i128::from(u64::MAX)),
        };
        let extend = |value: i128| match kind {
            0 | 1 => value as i32 as i64 as u64,
            _ => value as u64,
        };
        let (negative, significand, exponent) = match self.unpack(x) {
            Value::Nan { .. } | Value::Infinite { negative: false } => {
                return (extend(highest), NV);
            }
            Value::Infinite { negative: true } => return (extend(lowest), NV),
            Value::Zero { .. } => return (0, 0),
            Value::Finite {
                negative,
                significand,
                exponent,
            } => (negative, u128::from(significand), exponent),
        };
        // Past 2^64 whatever the low bits are.
        if exponent > 64 {
            return (extend(if negative { lowest } else { highest }), NV);
        }
        let (whole, half, rest) = if exponent >= 0 {
            (significand << exponent, false, false)
        } else {
            let (kept, below) = shift_right(significand, exponent.unsigned_abs() - 1);
            (kept >> 1, kept & 1 != 0, below)
        };
        let whole = whole + u128::from(mode.up(negative, whole & 1 != 0, half, rest));
        let value = if negative {
            -(whole as i128)
        } else {
            whole as i128
        };
        if value < lowest || value > highest {
            return (extend(if negative { lowest } else { highest }), NV);
        }
        (extend(value), if half || rest { NX } else { 0 })
    }

    /// `feq`, `flt` or `fle` by the instruction's funct3 (2, 1, 0). An ordered comparison of a
    /// NaN is invalid; an equality only of a signaling one.
    pub fn compare(self, x: u64, y: u64, funct3: u32) -> (bool, u64) {
        let (a, b) = (self.unpack(x), self.unpack(y));
        let signaling = |value: Value| matches!(value, Value::Nan { signaling: true });
        let nan = |value: Value| matches!(value, Value::Nan { .. });
        if nan(a) || nan(b) {
            let invalid = funct3 != 2 || signaling(a) || signaling(b);
            return (false, if invalid { NV } else { 0 });
        }
        // Sign and magnitude order as two's complement once the sign is folded in.
        let key = |bits: u64| {
            let magnitude = (bits & (self.sign_bit() - 1)) as i64;
            if bits & self.sign_bit() != 0 {
                -magnitude
            } else {
                magnitude
            }
        };
        let (x, y) = (key(x), key(y));
        (
            match funct3 {
                0 => x <= y,
                1 => x < y,
                _ => x == y,
            },
            0,
        )
    }

    /// The flag `fmin` and `fmax` raise: invalid for a signaling NaN.
    pub fn signals(self, x: u64, y: u64) -> u64 {
        let signaling = |bits| matches!(self.unpack(bits), Value::Nan { signaling: true });
        if signaling(x) || signaling(y) { NV } else { 0 }
    }

    /// The value a register holds: a narrower one is boxed in ones, and reads as the canonical
    /// NaN when it is not.
    pub fn read(self, reg: u64) -> u64 {
        let width = self.fraction + self.exponent + 1;
        if width == 64 {
            reg
        } else if reg >> width == u64::MAX >> width {
            reg & ((1 << width) - 1)
        } else {
            self.nan()
        }
    }

    /// The register that holds `bits`, boxed when narrower.
    pub fn boxed(self, bits: u64) -> u64 {
        let width = self.fraction + self.exponent + 1;
        if width == 64 {
            bits
        } else {
            bits | (u64::MAX << width)
        }
    }

    /// `fsgnj`, `fsgnjn` and `fsgnjx` by the instruction's funct3.
    pub fn with_sign(self, x: u64, y: u64, funct3: u32) -> Option<u64> {
        let sign = match funct3 {
            0 => y,
            1 => !y,
            2 => x ^ y,
            _ => return None,
        };
        Some((x & !self.sign_bit()) | (sign & self.sign_bit()))
    }

    /// The smaller of two numbers, or the `greater`; -0 is below +0. With a NaN among them it
    /// is the other one (`fmin`, `fmax`), or when `strict` the NaN (`fminm`, `fmaxm`).
    pub fn extreme(self, x: u64, y: u64, greater: bool, strict: bool) -> (u64, u64) {
        let flags = self.signals(x, y);
        let nan = |bits| matches!(self.unpack(bits), Value::Nan { .. });
        let value = match (nan(x), nan(y)) {
            (false, false) => {
                let key = |bits: u64| {
                    let magnitude = (bits & (self.sign_bit() - 1)) as i64;
                    if bits & self.sign_bit() == 0 {
                        magnitude
                    } else {
                        -magnitude - 1
                    }
                };
                if (key(x) < key(y)) == greater { y } else { x }
            }
            (true, false) if !strict => y,
            (false, true) if !strict => x,
            _ => self.nan(),
        };
        (value, flags)
    }

    /// `x` rounded to an integral value of the same format (`froundnx`; `fround` has all of the
    /// flags but the inexact one).
    pub fn integral(self, x: u64, mode: Round) -> (u64, u64) {
        match self.unpack(x) {
            Value::Nan { signaling } => (self.nan(), if signaling { NV } else { 0 }),
            Value::Finite {
                negative,
                significand,
                exponent,
            } if exponent < 0 => {
                let (kept, rest) =
                    shift_right(u128::from(significand), exponent.unsigned_abs() - 1);
                let (whole, half) = (kept >> 1, kept & 1 != 0);
                let whole = whole + u128::from(mode.up(negative, whole & 1 != 0, half, rest));
                let value = if whole == 0 {
                    self.zero(negative)
                } else {
                    // Exact: it has no more bits than the significand had.
                    self.round(negative, whole, 0, false, mode).0
                };
                (value, if half || rest { NX } else { 0 })
            }
            _ => (x, 0),
        }
    }

    /// `fcvtmod.w.d`: toward zero and modulo 2^32, with the flags of `fcvt.w.d`.
    pub fn to_word_modulo(self, x: u64) -> (u64, u64) {
        let (_, flags) = self.to_integer(x, 0, Round::Zero);
        let low = match self.unpack(x) {
            Value::Finite {
                negative,
                significand,
                exponent,
            } => {
                let magnitude = if exponent >= 32 {
                    0
                } else if exponent >= 0 {
                    significand << exponent
                } else {
                    shift_right(u128::from(significand), exponent.unsigned_abs()).0 as u64
                };
                if negative {
                    magnitude.wrapping_neg()
                } else {
                    magnitude
                }
            }
            _ => 0,
        };
        (low as i32 as i64 as u64, flags)
    }

    /// The `fclass` mask.
    pub fn class(self, x: u64) -> u64 {
        let normal = (x >> self.fraction) & self.exponent_mask() != 0;
        let (negative, rank) = match self.unpack(x) {
            Value::Nan { signaling } => return if signaling { 1 << 8 } else { 1 << 9 },
            Value::Infinite { negative } => (negative, 0),
            Value::Finite { negative, .. } => (negative, if normal { 1 } else { 2 }),
            Value::Zero { negative } => (negative, 3),
        };
        1 << if negative { rank } else { 7 - rank }
    }

    /// The constant `fli` loads by the number in its rs1 field.
    pub fn constant(self, index: usize) -> u64 {
        // From 2 on; 30 and 31 are infinity and the canonical NaN.
        const VALUES: [f64; 28] = [
            1.0 / 65536.0,
            1.0 / 32768.0,
            1.0 / 256.0,
            1.0 / 128.0,
            0.0625,
            0.125,
            0.25,
            0.3125,
            0.375,
            0.4375,
            0.5,
            0.625,
            0.75,
            0.875,
            1.0,
            1.25,
            1.5,
            1.75,
            2.0,
            2.5,
            3.0,
            4.0,
            8.0,
            16.0,
            128.0,
            256.0,
            32768.0,
            65536.0,
        ];
        let of = |value: f64| DOUBLE.convert(value.to_bits(), self, Round::NearestEven).0;
        match index {
            0 => of(-1.0),
            // The smallest normal number.
            1 => 1 << self.fraction,
            30 => self.infinity(false),
            31 => self.nan(),
            _ => of(VALUES[index - 2]),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MODES: [Round; 5] = [
        Round::NearestEven,
        Round::Zero,
        Round::Down,
        Round::Up,
        Round::NearestAway,
    ];

    /// A generator that visits the edges often: zeros, subnormals, powers of two, the ends.
    struct Random(u64);

    impl Random {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }

        fn double(&mut self) -> u64 {
            let bits = self.next();
            match self.next() % 8 {
                0 => bits & 0x800f_ffff_ffff_ffff,
                1 => bits & 0xfff0_0000_0000_0003,
                2 => {
                    (bits & 0x8000_0000_0000_0000)
                        | 0x7fe0_0000_0000_0000
                        | (bits & 0x001f_ffff_ffff_ffff)
                }
                3 => (bits & 0x8000_0000_0000_000f) | 0x3ff0_0000_0000_0000,
                _ => bits,
            }
        }

        fn single(&mut self) -> u64 {
            let bits = self.next() as u32;
            u64::from(match self.next() % 8 {
                0 => bits & 0x807f_ffff,
                1 => bits & 0xff80_0003,
                2 => (bits & 0x8000_0000) | 0x7f00_0000 | (bits & 0x00ff_ffff),
                3 => (bits & 0x8000_000f) | 0x3f80_0000,
                _ => bits,
            })
        }
    }

    fn canonical64(value: f64) -> u64 {
        if value.is_nan() {
            DOUBLE.nan()
        } else {
            value.to_bits()
        }
    }

    fn canonical32(value: f32) -> u64 {
        if value.is_nan() {
            SINGLE.nan()
        } else {
            u64::from(value.to_bits())
        }
    }

    #[test]
    fn to_nearest_even_is_what_the_host_computes() {
        let mut random = Random(0x9e37_79b9_7f4a_7c15);
        let mode = Round::NearestEven;
        for _ in 0..200_000 {
            let (x, y, z) = (random.double(), random.double(), random.double());
            let (a, b, c) = (f64::from_bits(x), f64::from_bits(y), f64::from_bits(z));
            assert_eq!(
                DOUBLE.add(x, y, false, mode).0,
                canonical64(a + b),
                "{a:e} + {b:e}"
            );
            assert_eq!(
                DOUBLE.add(x, y, true, mode).0,
                canonical64(a - b),
                "{a:e} - {b:e}"
            );
            assert_eq!(
                DOUBLE.multiply(x, y, mode).0,
                canonical64(a * b),
                "{a:e} * {b:e}"
            );
            assert_eq!(
                DOUBLE.divide(x, y, mode).0,
                canonical64(a / b),
                "{a:e} / {b:e}"
            );
            assert_eq!(
                DOUBLE.square_root(x, mode).0,
                canonical64(a.sqrt()),
                "sqrt {a:e}"
            );
            assert_eq!(
                DOUBLE.fused(x, y, z, mode, true).0,
                canonical64(a.mul_add(b, c)),
                "{a:e} * {b:e} + {c:e}"
            );
            assert_eq!(
                DOUBLE.convert(x, SINGLE, mode).0,
                canonical32(a as f32),
                "{a:e} as f32"
            );
            let (x, y, z) = (random.single(), random.single(), random.single());
            let single = |bits: u64| f32::from_bits(bits as u32);
            let (a, b, c) = (single(x), single(y), single(z));
            assert_eq!(
                SINGLE.add(x, y, false, mode).0,
                canonical32(a + b),
                "{a:e} + {b:e}"
            );
            assert_eq!(
                SINGLE.add(x, y, true, mode).0,
                canonical32(a - b),
                "{a:e} - {b:e}"
            );
            assert_eq!(
                SINGLE.multiply(x, y, mode).0,
                canonical32(a * b),
                "{a:e} * {b:e}"
            );
            assert_eq!(
                SINGLE.divide(x, y, mode).0,
                canonical32(a / b),
                "{a:e} / {b:e}"
            );
            assert_eq!(
                SINGLE.square_root(x, mode).0,
                canonical32(a.sqrt()),
                "sqrt {a:e}"
            );
            assert_eq!(
                SINGLE.fused(x, y, z, mode, true).0,
                canonical32(a.mul_add(b, c)),
                "{a:e} * {b:e} + {c:e}"
            );
            assert_eq!(
                SINGLE.convert(x, DOUBLE, mode).0,
                canonical64(f64::from(a)),
                "{a:e} as f64"
            );
        }
    }

    #[test]
    fn directed_modes_bracket_the_exact_result() {
        let mut random = Random(0x2545_f491_4f6c_dd1d);
        for _ in 0..100_000 {
            let (x, y) = (random.double(), random.double());
            for (down, up, what) in [
                (
                    DOUBLE.add(x, y, false, Round::Down),
                    DOUBLE.add(x, y, false, Round::Up),
                    "+",
                ),
                (
                    DOUBLE.multiply(x, y, Round::Down),
                    DOUBLE.multiply(x, y, Round::Up),
                    "*",
                ),
                (
                    DOUBLE.divide(x, y, Round::Down),
                    DOUBLE.divide(x, y, Round::Up),
                    "/",
                ),
            ] {
                let (low, high) = (f64::from_bits(down.0), f64::from_bits(up.0));
                if low.is_nan() {
                    assert!(high.is_nan());
                    continue;
                }
                assert!(low <= high, "{x:x} {what} {y:x}: {low:e} above {high:e}");
                // Exact: the two agree and nothing is inexact. Inexact: they are neighbours.
                assert_eq!(down.1 & NX, up.1 & NX, "{x:x} {what} {y:x}");
                if down.1 & NX == 0 {
                    assert_eq!(low, high, "{x:x} {what} {y:x}");
                } else {
                    assert!(low < high, "{x:x} {what} {y:x}");
                    assert_eq!(low.next_up(), high, "{x:x} {what} {y:x}");
                }
            }
        }
    }

    #[test]
    fn the_flags_are_those_of_ieee_754() {
        let d = |value: f64| value.to_bits();
        let near = Round::NearestEven;
        assert_eq!(DOUBLE.divide(d(1.0), d(0.0), near), (d(f64::INFINITY), DZ));
        assert_eq!(DOUBLE.divide(d(0.0), d(0.0), near), (DOUBLE.nan(), NV));
        assert_eq!(DOUBLE.divide(d(1.0), d(3.0), near).1, NX);
        assert_eq!(DOUBLE.divide(d(1.0), d(4.0), near), (d(0.25), 0));
        assert_eq!(
            DOUBLE.multiply(d(f64::MAX), d(2.0), near),
            (d(f64::INFINITY), OF | NX)
        );
        assert_eq!(
            DOUBLE.multiply(d(f64::MAX), d(2.0), Round::Zero),
            (d(f64::MAX), OF | NX)
        );
        assert_eq!(
            DOUBLE.multiply(d(f64::MAX), d(-2.0), Round::Up),
            (d(f64::MIN), OF | NX)
        );
        assert_eq!(
            DOUBLE.multiply(d(f64::MIN_POSITIVE), d(0.5), near),
            (1 << 51, 0),
            "exact and subnormal"
        );
        assert_eq!(DOUBLE.multiply(d(5e-324), d(0.5), near), (0, UF | NX));
        assert_eq!(DOUBLE.multiply(d(5e-324), d(0.5), Round::Up), (1, UF | NX));
        assert_eq!(
            DOUBLE.add(d(f64::INFINITY), d(f64::NEG_INFINITY), false, near),
            (DOUBLE.nan(), NV)
        );
        assert_eq!(DOUBLE.add(d(1.0), d(-1.0), false, near), (0, 0));
        assert_eq!(
            DOUBLE.add(d(1.0), d(-1.0), false, Round::Down),
            (d(-0.0), 0)
        );
        assert_eq!(DOUBLE.add(d(-0.0), d(-0.0), false, near), (d(-0.0), 0));
        assert_eq!(DOUBLE.add(d(1.0), d(1e-30), false, near), (d(1.0), NX));
        assert_eq!(
            DOUBLE.add(d(1.0), d(1e-30), false, Round::Up),
            (d(1.0).wrapping_add(1), NX)
        );
        assert_eq!(
            DOUBLE.add(d(1.0), d(-1e-30), false, Round::Zero),
            (d(1.0) - 1, NX)
        );
        assert_eq!(DOUBLE.square_root(d(-1.0), near), (DOUBLE.nan(), NV));
        assert_eq!(DOUBLE.square_root(d(-0.0), near), (d(-0.0), 0));
        assert_eq!(DOUBLE.square_root(d(4.0), near), (d(2.0), 0));
        assert_eq!(DOUBLE.square_root(d(2.0), near).1, NX);
        assert_eq!(
            DOUBLE.square_root(d(f64::MAX), Round::Up),
            (d(2f64.powi(512)), NX)
        );
        let signaling = 0x7ff0_0000_0000_0001;
        assert_eq!(
            DOUBLE.add(signaling, d(1.0), false, near),
            (DOUBLE.nan(), NV)
        );
        assert_eq!(
            DOUBLE.add(DOUBLE.nan(), d(1.0), false, near),
            (DOUBLE.nan(), 0)
        );
        assert_eq!(
            DOUBLE.fused(d(f64::INFINITY), d(0.0), DOUBLE.nan(), near, true),
            (DOUBLE.nan(), NV),
            "infinity times zero is invalid even with a quiet NaN to add"
        );
        assert_eq!(
            DOUBLE.fused(d(1.0), d(1.0), d(-5e-324), Round::Zero, true),
            (d(1.0) - 1, NX)
        );
        assert_eq!(
            DOUBLE.fused(d(1.0), d(1.0), d(-1.0), Round::Down, true),
            (d(-0.0), 0)
        );
        // A little below the smallest normal number and rounded up to it: not tiny.
        let below = 0x000f_ffff_ffff_ffff;
        assert_eq!(
            DOUBLE.multiply(d(f64::MIN_POSITIVE) + 1, d(1.0 - f64::EPSILON), near),
            (d(f64::MIN_POSITIVE), NX)
        );
        assert_eq!(
            DOUBLE.multiply(below, d(1.0 - f64::EPSILON), near).1,
            UF | NX
        );
    }

    #[test]
    fn conversions_to_integers_round_and_saturate() {
        let d = |value: f64| value.to_bits();
        let int = |value: f64, kind, mode| DOUBLE.to_integer(d(value), kind, mode);
        assert_eq!(int(2.5, 0, Round::NearestEven), (2, NX));
        assert_eq!(int(2.5, 0, Round::NearestAway), (3, NX));
        assert_eq!(int(-2.5, 0, Round::Down), (-3i64 as u64, NX));
        assert_eq!(int(-2.5, 0, Round::Zero), (-2i64 as u64, NX));
        assert_eq!(int(7.0, 2, Round::Up), (7, 0));
        assert_eq!(
            int(-0.5, 1, Round::Zero),
            (0, NX),
            "rounds to zero, which an unsigned has"
        );
        assert_eq!(int(-1.0, 1, Round::Zero), (0, NV));
        assert_eq!(int(3e9, 0, Round::Zero), (i64::from(i32::MAX) as u64, NV));
        assert_eq!(
            int(3e9, 1, Round::Zero),
            (3_000_000_000u32 as i32 as i64 as u64, 0)
        );
        assert_eq!(int(-3e9, 0, Round::Zero), (i64::from(i32::MIN) as u64, NV));
        assert_eq!(int(f64::NAN, 2, Round::Zero), (i64::MAX as u64, NV));
        assert_eq!(
            int(f64::NEG_INFINITY, 2, Round::Zero),
            (i64::MIN as u64, NV)
        );
        assert_eq!(int(1e30, 3, Round::Zero), (u64::MAX, NV));
        assert_eq!(
            int(9_223_372_036_854_775_808.0, 2, Round::Zero),
            (i64::MAX as u64, NV)
        );
        assert_eq!(
            int(-9_223_372_036_854_775_808.0, 2, Round::Zero),
            (i64::MIN as u64, 0)
        );
        assert_eq!(
            int(2_147_483_647.5, 0, Round::NearestEven),
            (i64::from(i32::MAX) as u64, NV)
        );
        assert_eq!(
            int(2_147_483_647.5, 0, Round::Zero),
            (i64::from(i32::MAX) as u64, NX)
        );
        assert_eq!(
            DOUBLE.of_integer(u64::MAX, 3, Round::NearestEven),
            (d(18_446_744_073_709_551_616.0), NX)
        );
        assert_eq!(DOUBLE.of_integer(u64::MAX, 3, Round::Zero).1, NX);
        assert_eq!(DOUBLE.of_integer(u64::MAX, 2, Round::Zero), (d(-1.0), 0));
        assert_eq!(
            SINGLE.of_integer(16_777_217, 0, Round::NearestEven),
            (u64::from(16_777_216f32.to_bits()), NX)
        );
        assert_eq!(
            SINGLE.of_integer(16_777_217, 0, Round::Up),
            (u64::from(16_777_218f32.to_bits()), NX)
        );
    }

    #[test]
    fn every_mode_agrees_on_what_is_exact() {
        let mut random = Random(0xdead_beef_cafe_f00d);
        for _ in 0..50_000 {
            let (x, y) = (random.double(), random.double());
            let nearest = DOUBLE.add(x, y, false, Round::NearestEven);
            if nearest.1 & NX == 0 && f64::from_bits(nearest.0) != 0.0 {
                for mode in MODES {
                    assert_eq!(
                        DOUBLE.add(x, y, false, mode),
                        nearest,
                        "{x:x} + {y:x} in {mode:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn comparisons_order_signed_zeros_and_refuse_nans() {
        let d = |value: f64| value.to_bits();
        assert_eq!(DOUBLE.compare(d(-0.0), d(0.0), 2), (true, 0));
        assert_eq!(DOUBLE.compare(d(-0.0), d(0.0), 1), (false, 0));
        assert_eq!(DOUBLE.compare(d(-1.0), d(0.5), 1), (true, 0));
        assert_eq!(DOUBLE.compare(d(-1.0), d(-2.0), 0), (false, 0));
        assert_eq!(DOUBLE.compare(DOUBLE.nan(), d(0.0), 2), (false, 0));
        assert_eq!(DOUBLE.compare(DOUBLE.nan(), d(0.0), 1), (false, NV));
        assert_eq!(
            DOUBLE.compare(0x7ff0_0000_0000_0001, d(0.0), 2),
            (false, NV)
        );
        assert_eq!(DOUBLE.signals(0x7ff0_0000_0000_0001, d(0.0)), NV);
        assert_eq!(DOUBLE.signals(DOUBLE.nan(), d(0.0)), 0);
    }
}
