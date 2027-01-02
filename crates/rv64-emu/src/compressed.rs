//! The C extension, Zcb and Zcmop: each 16-bit instruction stands for one 32-bit instruction.

const fn bits(value: u32, high: u32, low: u32) -> u32 {
    (value >> low) & ((1 << (high - low + 1)) - 1)
}

const fn sign(value: u32, width: u32) -> u32 {
    let shift = 32 - width;
    (((value << shift) as i32) >> shift) as u32
}

const fn enc_i(imm: u32, rs1: u32, f3: u32, rd: u32, op: u32) -> u32 {
    ((imm & 0xfff) << 20) | (rs1 << 15) | (f3 << 12) | (rd << 7) | op
}

const fn enc_s(imm: u32, rs2: u32, rs1: u32, f3: u32, op: u32) -> u32 {
    (bits(imm, 11, 5) << 25) | (rs2 << 20) | (rs1 << 15) | (f3 << 12) | (bits(imm, 4, 0) << 7) | op
}

const fn enc_r(f7: u32, rs2: u32, rs1: u32, f3: u32, rd: u32, op: u32) -> u32 {
    (f7 << 25) | (rs2 << 20) | (rs1 << 15) | (f3 << 12) | (rd << 7) | op
}

const fn enc_b(imm: u32, rs2: u32, rs1: u32, f3: u32) -> u32 {
    (bits(imm, 12, 12) << 31)
        | (bits(imm, 10, 5) << 25)
        | (rs2 << 20)
        | (rs1 << 15)
        | (f3 << 12)
        | (bits(imm, 4, 1) << 8)
        | (bits(imm, 11, 11) << 7)
        | 0x63
}

const fn enc_j(imm: u32, rd: u32) -> u32 {
    (bits(imm, 20, 20) << 31)
        | (bits(imm, 10, 1) << 21)
        | (bits(imm, 11, 11) << 20)
        | (bits(imm, 19, 12) << 12)
        | (rd << 7)
        | 0x6f
}

const LOAD: u32 = 0x03;
const LOAD_FP: u32 = 0x07;
const STORE: u32 = 0x23;
const STORE_FP: u32 = 0x27;
const OP_IMM: u32 = 0x13;
const OP_IMM_32: u32 = 0x1b;
const OP: u32 = 0x33;
const OP_32: u32 = 0x3b;
const SP: u32 = 2;

/// The 32-bit instruction a compressed RV64 instruction stands for, or 0 for an illegal one.
#[must_use]
pub const fn expand(c: u16) -> u32 {
    let c = c as u32;
    let f3 = bits(c, 15, 13);
    let rd = bits(c, 11, 7);
    let rs2 = bits(c, 6, 2);
    // The three-bit register fields name x8 to x15.
    let rd_s = bits(c, 4, 2) + 8;
    let rs1_s = bits(c, 9, 7) + 8;
    let imm6 = sign((bits(c, 12, 12) << 5) | bits(c, 6, 2), 6);
    let shamt = (bits(c, 12, 12) << 5) | bits(c, 6, 2);
    // Offsets of the register-relative loads and stores of words and doublewords.
    let word = (bits(c, 12, 10) << 3) | (bits(c, 6, 6) << 2) | (bits(c, 5, 5) << 6);
    let double = (bits(c, 12, 10) << 3) | (bits(c, 6, 5) << 6);
    match (bits(c, 1, 0), f3) {
        (0, 0) => {
            let imm = (bits(c, 12, 11) << 4)
                | (bits(c, 10, 7) << 6)
                | (bits(c, 6, 6) << 2)
                | (bits(c, 5, 5) << 3);
            if imm == 0 {
                0
            } else {
                enc_i(imm, SP, 0, rd_s, OP_IMM)
            }
        }
        (0, 1) => enc_i(double, rs1_s, 3, rd_s, LOAD_FP),
        (0, 2) => enc_i(word, rs1_s, 2, rd_s, LOAD),
        (0, 3) => enc_i(double, rs1_s, 3, rd_s, LOAD),
        // Zcb: c.lbu, c.lhu, c.lh, c.sb and c.sh. Of a halfword bit 6 is no part of the offset.
        (0, 4) => {
            let (byte, half) = (bits(c, 6, 6) | (bits(c, 5, 5) << 1), bits(c, 5, 5) << 1);
            match (bits(c, 12, 10), bits(c, 6, 6)) {
                (0, _) => enc_i(byte, rs1_s, 4, rd_s, LOAD),
                (1, 0) => enc_i(half, rs1_s, 5, rd_s, LOAD),
                (1, _) => enc_i(half, rs1_s, 1, rd_s, LOAD),
                (2, _) => enc_s(byte, rd_s, rs1_s, 0, STORE),
                (3, 0) => enc_s(half, rd_s, rs1_s, 1, STORE),
                _ => 0,
            }
        }
        (0, 5) => enc_s(double, rd_s, rs1_s, 3, STORE_FP),
        (0, 6) => enc_s(word, rd_s, rs1_s, 2, STORE),
        (0, 7) => enc_s(double, rd_s, rs1_s, 3, STORE),
        (1, 0) => enc_i(imm6, rd, 0, rd, OP_IMM),
        (1, 1) => {
            if rd == 0 {
                0
            } else {
                enc_i(imm6, rd, 0, rd, OP_IMM_32)
            }
        }
        (1, 2) => enc_i(imm6, 0, 0, rd, OP_IMM),
        (1, 3) => {
            if rd == SP {
                let imm = sign(
                    (bits(c, 12, 12) << 9)
                        | (bits(c, 6, 6) << 4)
                        | (bits(c, 5, 5) << 6)
                        | (bits(c, 4, 3) << 7)
                        | (bits(c, 2, 2) << 5),
                    10,
                );
                if imm == 0 {
                    0
                } else {
                    enc_i(imm, SP, 0, SP, OP_IMM)
                }
            } else if imm6 == 0 {
                // Zcmop: c.mop.1 to c.mop.15 do nothing.
                if rd & 1 == 1 && rd < 16 {
                    enc_i(0, 0, 0, 0, OP_IMM)
                } else {
                    0
                }
            } else {
                // lui: the six bits are imm[17:12], sign-extended.
                ((imm6 << 12) & 0xffff_f000) | (rd << 7) | 0x37
            }
        }
        (1, 4) => match bits(c, 11, 10) {
            0 => enc_i(shamt, rs1_s, 5, rs1_s, OP_IMM),
            1 => enc_i(shamt | 0x400, rs1_s, 5, rs1_s, OP_IMM),
            2 => enc_i(imm6, rs1_s, 7, rs1_s, OP_IMM),
            _ => match (bits(c, 12, 12), bits(c, 6, 5)) {
                (0, 0) => enc_r(0x20, rd_s, rs1_s, 0, rs1_s, OP),
                (0, 1) => enc_r(0, rd_s, rs1_s, 4, rs1_s, OP),
                (0, 2) => enc_r(0, rd_s, rs1_s, 6, rs1_s, OP),
                (0, _) => enc_r(0, rd_s, rs1_s, 7, rs1_s, OP),
                (_, 0) => enc_r(0x20, rd_s, rs1_s, 0, rs1_s, OP_32),
                (_, 1) => enc_r(0, rd_s, rs1_s, 0, rs1_s, OP_32),
                // Zcb: c.mul, and those of one register.
                (_, 2) => enc_r(1, rd_s, rs1_s, 0, rs1_s, OP),
                _ => match bits(c, 4, 2) {
                    // c.zext.b, c.sext.b, c.zext.h, c.sext.h, c.zext.w, c.not
                    0 => enc_i(0xff, rs1_s, 7, rs1_s, OP_IMM),
                    1 => enc_i(0x604, rs1_s, 1, rs1_s, OP_IMM),
                    2 => enc_r(4, 0, rs1_s, 4, rs1_s, OP_32),
                    3 => enc_i(0x605, rs1_s, 1, rs1_s, OP_IMM),
                    4 => enc_r(4, 0, rs1_s, 0, rs1_s, OP_32),
                    5 => enc_i(0xfff, rs1_s, 4, rs1_s, OP_IMM),
                    _ => 0,
                },
            },
        },
        (1, 5) => {
            let imm = sign(
                (bits(c, 12, 12) << 11)
                    | (bits(c, 11, 11) << 4)
                    | (bits(c, 10, 9) << 8)
                    | (bits(c, 8, 8) << 10)
                    | (bits(c, 7, 7) << 6)
                    | (bits(c, 6, 6) << 7)
                    | (bits(c, 5, 3) << 1)
                    | (bits(c, 2, 2) << 5),
                12,
            );
            enc_j(imm, 0)
        }
        (1, 6 | 7) => {
            let imm = sign(
                (bits(c, 12, 12) << 8)
                    | (bits(c, 11, 10) << 3)
                    | (bits(c, 6, 5) << 6)
                    | (bits(c, 4, 3) << 1)
                    | (bits(c, 2, 2) << 5),
                9,
            );
            enc_b(imm, 0, rs1_s, f3 - 6)
        }
        (2, 0) => enc_i(shamt, rd, 1, rd, OP_IMM),
        (2, 1) => {
            let imm = (bits(c, 12, 12) << 5) | (bits(c, 6, 5) << 3) | (bits(c, 4, 2) << 6);
            enc_i(imm, SP, 3, rd, LOAD_FP)
        }
        (2, 2) => {
            let imm = (bits(c, 12, 12) << 5) | (bits(c, 6, 4) << 2) | (bits(c, 3, 2) << 6);
            if rd == 0 {
                0
            } else {
                enc_i(imm, SP, 2, rd, LOAD)
            }
        }
        (2, 3) => {
            let imm = (bits(c, 12, 12) << 5) | (bits(c, 6, 5) << 3) | (bits(c, 4, 2) << 6);
            if rd == 0 {
                0
            } else {
                enc_i(imm, SP, 3, rd, LOAD)
            }
        }
        (2, 4) => match (bits(c, 12, 12), rd, rs2) {
            (0, 0, 0) => 0,
            // jr
            (0, _, 0) => enc_i(0, rd, 0, 0, 0x67),
            // mv
            (0, _, _) => enc_r(0, rs2, 0, 0, rd, OP),
            // ebreak
            (_, 0, 0) => 0x0010_0073,
            // jalr
            (_, _, 0) => enc_i(0, rd, 0, 1, 0x67),
            // add
            _ => enc_r(0, rs2, rd, 0, rd, OP),
        },
        (2, 5) => enc_s(
            (bits(c, 12, 10) << 3) | (bits(c, 9, 7) << 6),
            rs2,
            SP,
            3,
            STORE_FP,
        ),
        (2, 6) => enc_s(
            (bits(c, 12, 9) << 2) | (bits(c, 8, 7) << 6),
            rs2,
            SP,
            2,
            STORE,
        ),
        (2, 7) => enc_s(
            (bits(c, 12, 10) << 3) | (bits(c, 9, 7) << 6),
            rs2,
            SP,
            3,
            STORE,
        ),
        _ => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::expand;

    #[test]
    fn compressed_instructions_expand_to_what_an_assembler_prints() {
        // Pairs from `objdump -d -M no-aliases` of a riscv64 musl program.
        let pairs: &[(u16, u32)] = &[
            (0x1141, 0xff01_0113), // c.addi sp,-16        addi sp,sp,-16
            (0xe406, 0x0011_3423), // c.sdsp ra,8(sp)      sd ra,8(sp)
            (0x60a2, 0x0081_3083), // c.ldsp ra,8(sp)      ld ra,8(sp)
            (0x8082, 0x0000_8067), // c.jr ra              jalr zero,0(ra)
            (0x4501, 0x0000_0513), // c.li a0,0            addi a0,zero,0
            (0x85aa, 0x00a0_05b3), // c.mv a1,a0           add a1,zero,a0
            (0x9782, 0x0007_80e7), // c.jalr a5            jalr ra,0(a5)
            (0x0001, 0x0000_0013), // c.nop                addi zero,zero,0
            (0x6398, 0x0007_b703), // c.ld a4,0(a5)        ld a4,0(a5)
            (0xc398, 0x00e7_a023), // c.sw a4,0(a5)        sw a4,0(a5)
            (0x0800, 0x0101_0413), // c.addi4spn s0,sp,16  addi s0,sp,16
            (0x6105, 0x0201_0113), // c.addi16sp sp,32     addi sp,sp,32
            (0x67c1, 0x0001_07b7), // c.lui a5,0x10        lui a5,0x10
            (0x8f99, 0x40e7_87b3), // c.sub a5,a5,a4       sub a5,a5,a4
            (0x9fb9, 0x00e7_87bb), // c.addw a5,a5,a4      addw a5,a5,a4
            (0x0786, 0x0017_9793), // c.slli a5,0x1        slli a5,a5,0x1
            (0x8385, 0x0017_d793), // c.srli a5,0x1        srli a5,a5,0x1
            (0x8b85, 0x0017_f793), // c.andi a5,1          andi a5,a5,1
            (0x2785, 0x0017_879b), // c.addiw a5,1         addiw a5,a5,1
            (0xa001, 0x0000_006f), // c.j .                jal zero,0
            (0xc381, 0x0007_8063), // c.beqz a5,.          beq a5,zero,0
            (0xe391, 0x0007_9263), // c.bnez a5,.+4        bne a5,zero,4
            (0x9002, 0x0010_0073), // c.ebreak             ebreak
        ];
        for &(compressed, full) in pairs {
            assert_eq!(expand(compressed), full, "{compressed:#06x}");
        }
        assert_eq!(expand(0), 0);
    }
}
