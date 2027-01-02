//! The integer extensions past RV64IM: Zba, Zbb, Zbc, Zbs and Zbkb (with Zbkc, which is a part
//! of Zbc), and Zicond.
//!
//! Each function is given the fields of an instruction that the base set does not have and the
//! operands, and returns the value for `rd`, or `None` when these extensions do not have it either.

/// `brev8`: the bits of each byte in the opposite order.
const fn reverse_in_bytes(value: u64) -> u64 {
    value.reverse_bits().swap_bytes()
}

/// `orc.b`: a byte with any bit set becomes all ones.
const fn spread_in_bytes(value: u64) -> u64 {
    const LOW: u64 = 0x7f7f_7f7f_7f7f_7f7f;
    // The top bit of each byte that is not zero, and then down to the whole byte.
    let top = (((value & LOW) + LOW) | value) & !LOW;
    (top << 1).wrapping_sub(top >> 7)
}

/// The 127-bit product without carries.
fn carryless(a: u64, b: u64) -> u128 {
    let (mut product, mut rest, mut shifted) = (0, b, u128::from(a));
    while rest != 0 {
        if rest & 1 != 0 {
            product ^= shifted;
        }
        shifted <<= 1;
        rest >>= 1;
    }
    product
}

const fn extend(word: u32) -> u64 {
    word as i32 as i64 as u64
}

/// OP, of two registers.
#[inline(never)]
pub fn op(f7: u32, f3: u32, a: u64, b: u64) -> Option<u64> {
    let bit = 1u64 << (b & 63);
    Some(match (f7, f3) {
        // sh1add, sh2add, sh3add
        (0x10, 2) => (a << 1).wrapping_add(b),
        (0x10, 4) => (a << 2).wrapping_add(b),
        (0x10, 6) => (a << 3).wrapping_add(b),
        // xnor, orn, andn
        (0x20, 4) => !(a ^ b),
        (0x20, 6) => a | !b,
        (0x20, 7) => a & !b,
        // clmul, clmulr, clmulh
        (0x05, 1) => carryless(a, b) as u64,
        (0x05, 2) => (carryless(a, b) >> 63) as u64,
        (0x05, 3) => (carryless(a, b) >> 64) as u64,
        // min, minu, max, maxu
        (0x05, 4) => (a as i64).min(b as i64) as u64,
        (0x05, 5) => a.min(b),
        (0x05, 6) => (a as i64).max(b as i64) as u64,
        (0x05, 7) => a.max(b),
        // pack, packh
        (0x04, 4) => (a & 0xffff_ffff) | (b << 32),
        (0x04, 7) => (a & 0xff) | ((b & 0xff) << 8),
        // rol, ror
        (0x30, 1) => a.rotate_left((b & 63) as u32),
        (0x30, 5) => a.rotate_right((b & 63) as u32),
        // bset, bclr, bext, binv
        (0x14, 1) => a | bit,
        (0x24, 1) => a & !bit,
        (0x24, 5) => u64::from(a & bit != 0),
        (0x34, 1) => a ^ bit,
        // czero.eqz, czero.nez
        (0x07, 5) => {
            if b == 0 {
                0
            } else {
                a
            }
        }
        (0x07, 7) => {
            if b == 0 {
                a
            } else {
                0
            }
        }
        _ => return None,
    })
}

/// OP-32, of two registers.
#[inline(never)]
pub fn op_32(f7: u32, f3: u32, a: u64, b: u64) -> Option<u64> {
    let word = a & 0xffff_ffff;
    Some(match (f7, f3) {
        // add.uw, sh1add.uw, sh2add.uw, sh3add.uw
        (0x04, 0) => word.wrapping_add(b),
        (0x10, 2) => (word << 1).wrapping_add(b),
        (0x10, 4) => (word << 2).wrapping_add(b),
        (0x10, 6) => (word << 3).wrapping_add(b),
        // packw; with the zero register it is zext.h
        (0x04, 4) => extend(((a & 0xffff) | ((b & 0xffff) << 16)) as u32),
        // rolw, rorw
        (0x30, 1) => extend((a as u32).rotate_left((b & 31) as u32)),
        (0x30, 5) => extend((a as u32).rotate_right((b & 31) as u32)),
        _ => return None,
    })
}

/// OP-IMM: `imm` is the twelve bits of the immediate field.
#[inline(never)]
pub fn op_imm(imm: u32, f3: u32, a: u64) -> Option<u64> {
    let shamt = imm & 63;
    let bit = 1u64 << shamt;
    Some(match (f3, imm >> 6) {
        // bseti, bclri, binvi
        (1, 0x0a) => a | bit,
        (1, 0x12) => a & !bit,
        (1, 0x1a) => a ^ bit,
        // bexti, rori
        (5, 0x12) => u64::from(a & bit != 0),
        (5, 0x18) => a.rotate_right(shamt),
        _ => match (f3, imm) {
            (1, 0x600) => u64::from(a.leading_zeros()),
            (1, 0x601) => u64::from(a.trailing_zeros()),
            (1, 0x602) => u64::from(a.count_ones()),
            // sext.b, sext.h
            (1, 0x604) => i64::from(a as i8) as u64,
            (1, 0x605) => i64::from(a as i16) as u64,
            // orc.b, rev8, brev8
            (5, 0x287) => spread_in_bytes(a),
            (5, 0x6b8) => a.swap_bytes(),
            (5, 0x687) => reverse_in_bytes(a),
            _ => return None,
        },
    })
}

/// OP-IMM-32, as [`op_imm`].
#[inline(never)]
pub fn op_imm_32(imm: u32, f3: u32, a: u64) -> Option<u64> {
    let word = a as u32;
    Some(match (f3, imm) {
        // slli.uw
        (1, 0x080..=0x0bf) => u64::from(word) << (imm & 63),
        (1, 0x600) => u64::from(word.leading_zeros()),
        (1, 0x601) => u64::from(word.trailing_zeros()),
        (1, 0x602) => u64::from(word.count_ones()),
        // roriw
        (5, 0x600..=0x61f) => extend(word.rotate_right(imm & 31)),
        _ => return None,
    })
}
