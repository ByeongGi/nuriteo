//! Powers of large numbers modulo a prime, for the Diffie-Hellman of `keyctl`.

use crate::abi::Errno;

/// Linux takes no prime with fewer bits. It has no limit of its own above.
const FEWEST_BITS: usize = 1536;
const MOST_BITS: usize = 4096;
/// The most work for one power, in the bits of the exponent times the square of the limbs of
/// the prime: the whole kernel waits for the result. It is a prime and an exponent of 2048 bits
/// each, or a prime of 4096 and an exponent of 512, more than twice what such a prime is as
/// strong as.
const MOST_WORK: usize = 2048 * 64 * 64;

/// A number, its lowest 32 bits first.
type Number = Vec<u32>;

/// The numbers modulo an odd number, multiplied as Montgomery does: each is kept times `R`,
/// 2 to the bits of the modulus.
#[derive(Debug)]
pub(crate) struct Field {
    modulus: Number,
    /// `-1 / modulus` modulo 2^32.
    inverse: u32,
    /// `R` and its square modulo the modulus.
    one: Number,
    square: Number,
}

/// A big-endian number without the zeros before it, `limbs` long or as long as it needs.
fn number(bytes: &[u8], limbs: usize) -> Number {
    let begin = bytes.iter().position(|byte| *byte != 0);
    let bytes = &bytes[begin.unwrap_or(bytes.len())..];
    let mut number: Number = bytes
        .rchunks(4)
        .map(|chunk| {
            chunk
                .iter()
                .fold(0, |word, byte| word << 8 | u32::from(*byte))
        })
        .collect();
    number.resize(number.len().max(limbs), 0);
    number
}

fn bits(number: &[u32]) -> usize {
    let top = number.iter().rposition(|limb| *limb != 0);
    top.map_or(0, |top| {
        top * 32 + 32 - number[top].leading_zeros() as usize
    })
}

fn halves(wide: u64) -> (u32, u64) {
    let low = u32::try_from(wide & u64::from(u32::MAX)).expect("masked");
    (low, wide >> 32)
}

impl Field {
    /// # Errors
    ///
    /// `EINVAL` for what is no prime of a length there is.
    pub(crate) fn new(prime: &[u8]) -> Result<Self, Errno> {
        let modulus = number(prime, 0);
        let length = bits(&modulus);
        if !(FEWEST_BITS..=MOST_BITS).contains(&length) || modulus[0] & 1 == 0 {
            return Err(Errno::EINVAL);
        }
        // Each step makes twice as many of the low bits right.
        let inverse = (0..5).fold(1_u32, |guess, _| {
            guess.wrapping_mul(2_u32.wrapping_sub(modulus[0].wrapping_mul(guess)))
        });
        let mut field = Self {
            inverse: inverse.wrapping_neg(),
            one: Number::new(),
            square: Number::new(),
            modulus,
        };
        let limbs = field.modulus.len();
        let mut power = vec![0; limbs];
        power[0] = 1;
        for step in 1..=limbs * 64 {
            field.double(&mut power, 0);
            if step == limbs * 32 {
                field.one.clone_from(&power);
            }
        }
        field.square = power;
        Ok(field)
    }

    /// The bytes a result has, zeros before it included: whole words of 64 bits, as on Linux.
    pub(crate) fn bytes(&self) -> usize {
        (self.modulus.len() * 4).next_multiple_of(8)
    }

    /// `number` and `carry` above it less the modulus, when that is not less than nothing.
    fn reduce(&self, number: &mut [u32], carry: u32) {
        let mut less = vec![0; number.len()];
        let mut borrow = false;
        for ((less, limb), of) in less.iter_mut().zip(number.iter()).zip(&self.modulus) {
            let (left, one) = limb.overflowing_sub(*of);
            let (left, two) = left.overflowing_sub(u32::from(borrow));
            (*less, borrow) = (left, one || two);
        }
        if carry != 0 || !borrow {
            number.copy_from_slice(&less);
        }
    }

    /// Twice `number`, and `bit`.
    fn double(&self, number: &mut [u32], bit: u32) {
        let mut carry = bit;
        for limb in number.iter_mut() {
            (*limb, carry) = (*limb << 1 | carry, *limb >> 31);
        }
        self.reduce(number, carry);
    }

    /// `a` times `b` over `R`.
    fn times(&self, a: &[u32], b: &[u32]) -> Number {
        let limbs = self.modulus.len();
        let mut sum = vec![0_u32; limbs + 2];
        for limb in a {
            let mut carry = 0;
            for (at, other) in b.iter().enumerate() {
                let wide = u64::from(*limb) * u64::from(*other) + u64::from(sum[at]) + carry;
                (sum[at], carry) = halves(wide);
            }
            (sum[limbs], carry) = halves(u64::from(sum[limbs]) + carry);
            sum[limbs + 1] = halves(carry).0;
            let factor = sum[0].wrapping_mul(self.inverse);
            let mut carry = 0;
            for (at, of) in self.modulus.iter().enumerate() {
                let wide = u64::from(factor) * u64::from(*of) + u64::from(sum[at]) + carry;
                // The lowest limb comes to nothing: the sum moves down by one.
                let low;
                (low, carry) = halves(wide);
                if at > 0 {
                    sum[at - 1] = low;
                }
            }
            (sum[limbs - 1], carry) = halves(u64::from(sum[limbs]) + carry);
            sum[limbs] = halves(u64::from(sum[limbs + 1]) + carry).0;
        }
        let carry = sum[limbs];
        sum.truncate(limbs);
        self.reduce(&mut sum, carry);
        sum
    }

    /// `base` to the `exponent`, all of them big-endian.
    ///
    /// # Errors
    ///
    /// `EINVAL` for a number that is longer than any prime, and for an exponent that is too long
    /// for this one.
    pub(crate) fn power(&self, base: &[u8], exponent: &[u8]) -> Result<Vec<u8>, Errno> {
        let limbs = self.modulus.len();
        let (base, exponent) = (number(base, 0), number(exponent, 0));
        if bits(&base) > MOST_BITS || bits(&exponent) > MOST_BITS {
            return Err(Errno::EINVAL);
        }
        if bits(&exponent) * limbs * limbs > MOST_WORK {
            return Err(Errno::EINVAL);
        }
        let set = |number: &[u32], bit: usize| number[bit / 32] >> (bit % 32) & 1;
        let mut reduced = vec![0; limbs];
        for bit in (0..bits(&base)).rev() {
            self.double(&mut reduced, set(&base, bit));
        }
        let base = self.times(&reduced, &self.square);
        let mut result = self.one.clone();
        for bit in (0..bits(&exponent)).rev() {
            result = self.times(&result, &result);
            // Done for every bit, so that how long it takes does not tell which are set.
            let more = self.times(&result, &base);
            if set(&exponent, bit) == 1 {
                result = more;
            }
        }
        let mut one = vec![0; limbs];
        one[0] = 1;
        let result = self.times(&result, &one);
        let mut bytes = vec![0; self.bytes() - limbs * 4];
        bytes.extend(result.iter().rev().flat_map(|limb| limb.to_be_bytes()));
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A number of ones but for its last byte. It is no prime, and need not be: it is odd.
    fn all_ones(bytes: usize, last: u8) -> Vec<u8> {
        let mut number = vec![0xff; bytes];
        number[bytes - 1] = last;
        number
    }

    #[test]
    fn powers_come_to_what_can_be_told_without_them() {
        // Modulo m = 2^n - c, 2^n is c: 2^(n + 8) is c times 256, and (m - 1)^2 is 1.
        for (bytes, c) in [(192, 1_u8), (196, 17), (256, 0x69), (512, 0x11)] {
            let prime = all_ones(bytes, 0xff - (c - 1));
            let field = Field::new(&prime).expect("long enough and odd");
            let exponent = u32::try_from(bytes * 8 + 8).expect("small").to_be_bytes();
            let mut expected = vec![0; field.bytes()];
            let length = expected.len();
            expected[length - 2] = c;
            assert_eq!(field.power(&[2], &exponent), Ok(expected), "{bytes}");
            let mut less = prime.clone();
            less[bytes - 1] -= 1;
            let mut one = vec![0; length];
            one[length - 1] = 1;
            assert_eq!(field.power(&less, &[2]), Ok(one.clone()));
            assert_eq!(field.power(&less, &[0]), Ok(one));
            // A base past the modulus is as what is left of it.
            let more = [&[1][..], &vec![0; bytes]].concat();
            let mut left = vec![0; length];
            left[length - 1] = c;
            if bytes < 512 {
                assert_eq!(field.power(&more, &[1]), Ok(left));
            }
        }
    }

    #[test]
    fn what_cannot_be_a_prime_is_refused() {
        for bad in [
            &[][..],
            &[7],
            &all_ones(191, 0xff),
            &all_ones(513, 0xff),
            &all_ones(256, 0xfe),
        ] {
            assert_eq!(Field::new(bad).map(|_| ()), Err(Errno::EINVAL));
        }
        let field = Field::new(&all_ones(192, 0xff)).expect("odd");
        assert_eq!(field.power(&all_ones(513, 1), &[1]), Err(Errno::EINVAL));
    }

    /// The whole kernel waits for a power, so it is not to take seconds.
    #[test]
    fn a_power_that_takes_long_is_refused() {
        let most = Field::new(&all_ones(256, 0xff)).expect("odd");
        assert!(most.power(&[2], &all_ones(256, 0xff)).is_ok());
        let long = Field::new(&all_ones(512, 0xff)).expect("odd");
        assert!(long.power(&[2], &all_ones(64, 0xff)).is_ok());
        for bytes in [65, 512] {
            let power = long.power(&[2], &all_ones(bytes, 0xff));
            assert_eq!(power, Err(Errno::EINVAL), "{bytes}");
        }
    }
}
