//! What is known of a number in a register: the least and the most it can be, without and with
//! a sign.

use super::insn::{compute, compute_32, low, op, ordered};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Scalar {
    pub(super) min: u64,
    pub(super) max: u64,
    pub(super) least: i64,
    pub(super) most: i64,
    /// Registers with the same number have the same value; 0 is of none.
    pub(super) id: u32,
}

const LOW: u64 = u32::MAX as u64;
const SIGNED: u64 = i64::MAX as u64;

impl Scalar {
    pub(super) const ANY: Self = Self {
        min: 0,
        max: u64::MAX,
        least: i64::MIN,
        most: i64::MAX,
        id: 0,
    };

    pub(super) fn exact(value: u64) -> Self {
        Self::within(value, value)
    }

    /// Any number from `min` to `max`.
    pub(super) fn within(min: u64, max: u64) -> Self {
        let mut made = Self {
            min,
            max,
            ..Self::ANY
        };
        made.settle();
        made
    }

    fn signed(least: i64, most: i64) -> Self {
        let mut made = Self {
            least,
            most,
            ..Self::ANY
        };
        made.settle();
        made
    }

    /// Any number of `bytes` bytes.
    pub(super) fn of_size(bytes: usize) -> Self {
        match bytes {
            8 => Self::ANY,
            _ => Self::within(0, (1 << (bytes * 8)) - 1),
        }
    }

    pub(super) fn value(self) -> Option<u64> {
        (self.min == self.max).then_some(self.min)
    }

    /// Takes what one pair says over to the other; whether any number is left.
    fn settle(&mut self) -> bool {
        if self.max <= SIGNED || self.min > SIGNED {
            self.least = self.least.max(self.min.cast_signed());
            self.most = self.most.min(self.max.cast_signed());
        }
        if self.least >= 0 || self.most < 0 {
            self.min = self.min.max(self.least.cast_unsigned());
            self.max = self.max.min(self.most.cast_unsigned());
        }
        self.min <= self.max && self.least <= self.most
    }

    /// Whether every number `other` may be is one of these.
    pub(super) fn covers(self, other: Self) -> bool {
        self.min <= other.min
            && self.max >= other.max
            && self.least <= other.least
            && self.most >= other.most
    }

    /// Its low 32 bits.
    fn narrow(self) -> Self {
        match self.value() {
            Some(value) => Self::exact(value & LOW),
            None if self.max <= LOW => Self { id: 0, ..self },
            None => Self::within(0, LOW),
        }
    }

    /// What an arithmetic instruction makes of `a` and `b`.
    pub(super) fn computed(operation: u8, wide: bool, a: Self, b: Self) -> Self {
        // Nothing of the old number is in a new one.
        let a = if operation == op::MOV || operation == op::NEG && a.value().is_none() {
            Self::ANY
        } else {
            a
        };
        let b = if operation == op::NEG {
            Self::exact(0)
        } else {
            b
        };
        let known = (operation == op::MOV).then_some(0).or(a.value());
        if let (Some(a), Some(b)) = (known, b.value()) {
            let compute = if wide { compute } else { compute_32 };
            return Self::exact(compute(operation, a, b));
        }
        if wide {
            return Self::range(operation, a, b, 64);
        }
        if operation == op::ARSH {
            return Self::within(0, LOW);
        }
        Self::range(operation, a.narrow(), b.narrow(), 32).narrow()
    }

    /// The same of numbers that are not both known, which are of `bits` bits.
    fn range(operation: u8, a: Self, b: Self, bits: u64) -> Self {
        // All the bits up to the highest that one of them may have.
        let filled = |most: u64| u64::MAX.checked_shr(most.leading_zeros()).unwrap_or(0);
        let shift = b.value().map(|by| low(by & (bits - 1)));
        match operation {
            op::MOV => Self { id: 0, ..b },
            op::ADD => {
                let unsigned = (a.min.checked_add(b.min)).zip(a.max.checked_add(b.max));
                let signed = (a.least.checked_add(b.least)).zip(a.most.checked_add(b.most));
                Self::both(unsigned, signed)
            }
            op::SUB => {
                let unsigned = (a.min.checked_sub(b.max)).zip(a.max.checked_sub(b.min));
                let signed = (a.least.checked_sub(b.most)).zip(a.most.checked_sub(b.least));
                Self::both(unsigned, signed)
            }
            op::MUL => match a.max.checked_mul(b.max) {
                Some(max) => Self::within(a.min * b.min, max),
                None => Self::ANY,
            },
            op::AND => Self::within(0, a.max.min(b.max)),
            op::OR => Self::within(a.min.max(b.min), filled(a.max | b.max)),
            op::XOR => Self::within(0, filled(a.max | b.max)),
            op::DIV => Self::within(0, a.max),
            // What is divided by nothing stays.
            op::MOD if b.min > 0 => Self::within(0, a.max.min(b.max - 1)),
            op::MOD => Self::within(0, a.max),
            op::LSH => match shift {
                Some(by) if a.max.leading_zeros() >= by => Self::within(a.min << by, a.max << by),
                _ => Self::ANY,
            },
            op::RSH => match shift {
                Some(by) => Self::within(a.min >> by, a.max >> by),
                None => Self::within(0, a.max),
            },
            op::ARSH => match shift {
                Some(by) => Self::signed(a.least >> by, a.most >> by),
                None => Self::ANY,
            },
            _ => Self::ANY,
        }
    }

    fn both(unsigned: Option<(u64, u64)>, signed: Option<(i64, i64)>) -> Self {
        let (min, max) = unsigned.unwrap_or((0, u64::MAX));
        let (least, most) = signed.unwrap_or((i64::MIN, i64::MAX));
        let mut made = Self {
            min,
            max,
            least,
            most,
            id: 0,
        };
        made.settle();
        made
    }

    /// The same in the other order of bytes.
    pub(super) fn ordered(self, bits: i32, network: bool) -> Self {
        match self.value() {
            Some(value) => Self::exact(ordered(value, bits, network)),
            None => Self::of_size(match bits {
                16 => 2,
                32 => 4,
                _ => 8,
            }),
        }
    }

    /// `a` and `b` once a jump that compares them was made, or was not when `made` is false.
    /// `None` when it cannot be so.
    pub(super) fn compared(
        operation: u8,
        wide: bool,
        made: bool,
        a: Self,
        b: Self,
    ) -> Option<(Self, Self)> {
        let signed = matches!(operation, op::JSGT | op::JSGE | op::JSLT | op::JSLE);
        if let (Some(x), Some(y)) = (a.value(), b.value()) {
            let (x, y) = match (wide, signed) {
                (true, _) => (x, y),
                (false, true) => (super::insn::sign_extended(x), super::insn::sign_extended(y)),
                (false, false) => (x & LOW, y & LOW),
            };
            return (super::insn::holds(operation, x, y) == made).then_some((a, b));
        }
        // The low half of a constant is what is compared with.
        let other = if wide || b.value().is_none() {
            b
        } else {
            b.narrow()
        };
        let most = if signed { i32::MAX as u64 } else { LOW };
        if operation == op::JSET || !wide && (a.max > most || other.max > most) {
            return Some((a, b));
        }
        let (mut x, mut y) = (a, other);
        let possible = match (operation, made) {
            (op::JEQ, true) | (op::JNE, false) => {
                (x.min, x.max) = (x.min.max(y.min), x.max.min(y.max));
                (x.least, x.most) = (x.least.max(y.least), x.most.min(y.most));
                (y.min, y.max, y.least, y.most) = (x.min, x.max, x.least, x.most);
                true
            }
            (op::JEQ, false) | (op::JNE, true) => x.leave_out(y) && y.leave_out(x),
            (op::JGT, true) | (op::JLE, false) => above(&mut x, &mut y),
            (op::JLT, true) | (op::JGE, false) => above(&mut y, &mut x),
            (op::JGE, true) | (op::JLT, false) => {
                x.min = x.min.max(y.min);
                y.max = y.max.min(x.max);
                true
            }
            (op::JLE, true) | (op::JGT, false) => {
                y.min = y.min.max(x.min);
                x.max = x.max.min(y.max);
                true
            }
            (op::JSGT, true) | (op::JSLE, false) => above_signed(&mut x, &mut y),
            (op::JSLT, true) | (op::JSGE, false) => above_signed(&mut y, &mut x),
            (op::JSGE, true) | (op::JSLT, false) => {
                x.least = x.least.max(y.least);
                y.most = y.most.min(x.most);
                true
            }
            _ => {
                y.least = y.least.max(x.least);
                x.most = x.most.min(y.most);
                true
            }
        };
        let possible = possible && x.settle() && y.settle();
        possible.then(|| (x, if b.value().is_some() { b } else { y }))
    }

    /// It is not the one number `other` is.
    fn leave_out(&mut self, other: Self) -> bool {
        let Some(value) = other.value() else {
            return true;
        };
        if self.value() == Some(value) {
            return false;
        }
        if self.min == value {
            self.min = self.min.saturating_add(1);
        }
        if self.max == value {
            self.max = self.max.saturating_sub(1);
        }
        if self.least == value.cast_signed() {
            self.least = self.least.saturating_add(1);
        }
        if self.most == value.cast_signed() {
            self.most = self.most.saturating_sub(1);
        }
        true
    }
}

/// `x` is more than `y`.
fn above(x: &mut Scalar, y: &mut Scalar) -> bool {
    let (Some(min), Some(max)) = (y.min.checked_add(1), x.max.checked_sub(1)) else {
        return false;
    };
    x.min = x.min.max(min);
    y.max = y.max.min(max);
    true
}

fn above_signed(x: &mut Scalar, y: &mut Scalar) -> bool {
    let (Some(least), Some(most)) = (y.least.checked_add(1), x.most.checked_sub(1)) else {
        return false;
    };
    x.least = x.least.max(least);
    y.most = y.most.min(most);
    true
}
