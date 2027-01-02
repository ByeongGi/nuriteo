//! `x * y + z` of doubles with one rounding, to nearest even, as fast as WebAssembly lets it be:
//! it has no such instruction, and compilers make one of every `a * b + c` for riscv64.

/// What the exponent field of a factor or the addend may be for the quick way: then no product,
/// sum or error below comes near to overflowing or to losing bits under the smallest normal number.
const LOW: u64 = 1023 - 400;
const SPAN: u64 = 800;

const fn quick(x: f64) -> bool {
    ((x.to_bits() >> 52) & 0x7ff).wrapping_sub(LOW) < SPAN
}

/// The sum rounded and what rounding left out, exactly (Knuth).
fn two_sum(a: f64, b: f64) -> (f64, f64) {
    let sum = a + b;
    let part = sum - a;
    (sum, (a - (sum - part)) + (b - part))
}

/// The halves of a factor, whose products have no more bits than a double (Veltkamp).
fn split(a: f64) -> (f64, f64) {
    let scaled = a * 134_217_729.0;
    let high = scaled - (scaled - a);
    (high, a - high)
}

/// `x * y + z`, rounded once: the product and the sums with what they round off kept, and the
/// last two parts added with a rounding to odd, after which rounding to nearest is right
/// (Boldo and Melquiond, "Emulation of a FMA and correctly rounded sums", 2008).
#[inline]
pub fn fused(x: f64, y: f64, z: f64) -> f64 {
    let product = x * y;
    if !(quick(x) && quick(y) && quick(z)) {
        // With a zero among them one of the two operations is exact, but for a product so small
        // that it became zero, whose sign would be lost to the other zero's.
        if x == 0.0 || y == 0.0 || (z == 0.0 && product != 0.0) {
            return product + z;
        }
        return x.mul_add(y, z);
    }
    let ((x1, x2), (y1, y2)) = (split(x), split(y));
    let left = x2 * y2 - (((product - x1 * y1) - x2 * y1) - x1 * y2);
    let (high, low) = two_sum(z, left);
    let (sum, rest) = two_sum(product, high);
    let (tail, lost) = two_sum(rest, low);
    // To odd: when something was lost and the last bit is even, the neighbour on the side of it.
    let bits = tail.to_bits();
    let odd = if lost != 0.0 && bits & 1 == 0 {
        if (lost > 0.0) == (tail > 0.0) {
            bits + 1
        } else {
            bits - 1
        }
    } else {
        bits
    };
    sum + f64::from_bits(odd)
}

#[cfg(test)]
mod tests {
    use super::fused;
    use crate::soft::{DOUBLE, Round};

    /// Against the arithmetic on integers, which knows no quick way.
    #[test]
    fn is_rounded_once() {
        let mut state = 0x9e37_79b9_7f4a_7c15_u64;
        let mut next = || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        for turn in 0..4_000_000_u32 {
            // Exponents near each other and far apart, and mantissas with long runs of a bit.
            let mut number = |around: u64, spread: u64| {
                let mantissa = match next() % 4 {
                    0 => next(),
                    1 => next() & !0 << (next() % 52),
                    2 => next() | ((1 << (next() % 52)) - 1),
                    _ => next() % 8,
                } & ((1 << 52) - 1);
                let exponent = (around + next() % spread).min(2047);
                let zero = next() % 32 == 0;
                next() << 63 | if zero { 0 } else { exponent << 52 | mantissa }
            };
            let wide = turn % 8 == 7;
            let (from, spread) = if wide { (0, 2048) } else { (960, 128) };
            let (x, y) = (number(from, spread), number(from, spread));
            let z = match turn % 4 {
                // Near minus the product, where nearly all cancels.
                0 => {
                    let near = -(f64::from_bits(x) * f64::from_bits(y));
                    (near.to_bits()).wrapping_add(next() % 8).wrapping_sub(4)
                }
                1 => number(0, 2048),
                _ => number(880, 290),
            };
            let (wanted, _) = DOUBLE.fused(x, y, z, Round::NearestEven, true);
            let got = fused(f64::from_bits(x), f64::from_bits(y), f64::from_bits(z));
            if got.is_nan() && f64::from_bits(wanted).is_nan() {
                continue;
            }
            assert_eq!(got.to_bits(), wanted, "{x:#x} * {y:#x} + {z:#x}");
        }
    }
}
