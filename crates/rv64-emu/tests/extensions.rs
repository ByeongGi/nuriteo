//! The extensions past RV64GC against the pseudocode of their specifications, written here bit
//! by bit as it stands there, on edge values and random ones. What QEMU makes of the same
//! instructions, and of the floating-point ones, tests/fixtures/elf/extensions.c compares.

use rv64_emu::{BLOCK, Cpu, Exit, Memory, OWN_PAGES, PAGE, Tables, WINDOW_PAGES, access, expand};

const CODE: u64 = 0x1000;
const DATA: u64 = 0x2000;
const SIZE: usize = 0x4000;
const ECALL: u32 = 0x73;

fn run(program: &[u32], data: u8, setup: impl FnOnce(&mut Cpu)) -> (Cpu, Vec<u8>, Exit) {
    let mut backing = vec![0u64; SIZE / 8];
    let base = backing.as_mut_ptr().cast::<u8>();
    // SAFETY: the bytes are those of `backing`, which outlives the slice.
    let bytes = unsafe { core::slice::from_raw_parts_mut(base, SIZE) };
    bytes[DATA as usize..].fill(0xa5);
    for (index, word) in program.iter().chain(&[ECALL]).enumerate() {
        let at = CODE as usize + index * 4;
        bytes[at..at + 4].copy_from_slice(&word.to_le_bytes());
    }
    let (mut own, window) = (vec![0; OWN_PAGES], vec![0; WINDOW_PAGES]);
    access::set(&mut own, 1..2, access::READ | access::EXEC);
    access::set(&mut own, 2..3, data);
    // SAFETY: all three outlive `memory`, and only it uses the bytes during the run.
    let memory = unsafe { Memory::new(base, own.as_ptr(), window.as_ptr()) };
    let mut cpu = Cpu::new();
    cpu.pc = CODE;
    setup(&mut cpu);
    let exit = cpu.run(&memory, &Tables::new(), 1000);
    (cpu, bytes.to_vec(), exit)
}

/// Calls `with` with what runs an instruction whose `rd` is 3, `rs1` 1 and `rs2` 2 on two values
/// and gives its result. What the runs need is made once.
fn machine(with: impl FnOnce(&dyn Fn(u32, u64, u64) -> u64)) {
    let mut backing = vec![0u32; SIZE / 4];
    backing[CODE as usize / 4 + 1] = ECALL;
    let base = backing.as_mut_ptr();
    let (mut own, window) = (vec![0; OWN_PAGES], vec![0; WINDOW_PAGES]);
    access::set(&mut own, 1..2, access::READ | access::EXEC);
    // SAFETY: all three outlive `memory`.
    let memory = unsafe { Memory::new(base.cast(), own.as_ptr(), window.as_ptr()) };
    let tables = Tables::new();
    with(&|insn, a, b| {
        // SAFETY: inside `backing`, which nothing reads now.
        unsafe { base.add(CODE as usize / 4).write(insn.to_le()) };
        let mut cpu = Cpu::new();
        cpu.pc = CODE;
        cpu.x[1] = a;
        cpu.x[2] = b;
        let exit = cpu.run(&memory, &tables, 10);
        assert_eq!(exit, Exit::Ecall, "{insn:08x} is no instruction");
        cpu.x[3]
    });
}

const fn two(f7: u32, f3: u32, op: u32) -> u32 {
    (f7 << 25) | (2 << 20) | (1 << 15) | (f3 << 12) | (3 << 7) | op
}

const fn one(imm: u32, f3: u32, op: u32) -> u32 {
    (imm << 20) | (1 << 15) | (f3 << 12) | (3 << 7) | op
}

const OP: u32 = 0x33;
const OP_32: u32 = 0x3b;
const IMM: u32 = 0x13;
const IMM_32: u32 = 0x1b;

fn operands() -> Vec<(u64, u64)> {
    const EDGES: [u64; 14] = [
        0,
        1,
        63,
        64,
        0x80,
        0xff00,
        0x7fff_ffff,
        0x8000_0000,
        0xffff_ffff,
        1 << 32,
        i64::MAX as u64,
        1 << 63,
        u64::MAX - 1,
        u64::MAX,
    ];
    let mut pairs: Vec<_> = EDGES
        .iter()
        .flat_map(|&a| EDGES.iter().map(move |&b| (a, b)))
        .collect();
    let mut state = 0x9e37_79b9_7f4a_7c15u64;
    let mut next = || {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        state
    };
    pairs.extend((0..200).map(|_| (next(), next())));
    pairs
}

const fn bit(value: u64, at: u32) -> u64 {
    if at < 64 { (value >> at) & 1 } else { 0 }
}

/// The value whose bit `at` is what `of` says, for each of 64.
fn bits(of: impl Fn(u32) -> u64) -> u64 {
    (0..64).fold(0, |value, at| value | (of(at) << at))
}

fn sign_extend(value: u64, width: u32) -> u64 {
    bits(|at| bit(value, at.min(width - 1)))
}

fn low(value: u64, width: u32) -> u64 {
    bits(|at| if at < width { bit(value, at) } else { 0 })
}

type Binary = fn(u64, u64) -> u64;
type Unary = fn(u64) -> u64;

#[test]
fn instructions_of_two_registers_follow_their_pseudocode() {
    fn carryless(a: u64, b: u64, from: u32) -> u64 {
        bits(|at| {
            let at = at + from;
            (0..64)
                .filter(|&by| by <= at)
                .fold(0, |sum, by| sum ^ (bit(b, by) & bit(a, at - by)))
        })
    }
    fn rotate(value: u64, width: u32, right: u32) -> u64 {
        bits(|at| {
            if at < width {
                bit(value, (at + right) % width)
            } else {
                0
            }
        })
    }
    let all: &[(&str, u32, Binary)] = &[
        ("sh1add", two(0x10, 2, OP), |a, b| b.wrapping_add(a << 1)),
        ("sh2add", two(0x10, 4, OP), |a, b| b.wrapping_add(a << 2)),
        ("sh3add", two(0x10, 6, OP), |a, b| b.wrapping_add(a << 3)),
        ("add.uw", two(0x04, 0, OP_32), |a, b| {
            b.wrapping_add(low(a, 32))
        }),
        ("sh1add.uw", two(0x10, 2, OP_32), |a, b| {
            b.wrapping_add(low(a, 32) << 1)
        }),
        ("sh2add.uw", two(0x10, 4, OP_32), |a, b| {
            b.wrapping_add(low(a, 32) << 2)
        }),
        ("sh3add.uw", two(0x10, 6, OP_32), |a, b| {
            b.wrapping_add(low(a, 32) << 3)
        }),
        ("andn", two(0x20, 7, OP), |a, b| {
            bits(|at| bit(a, at) & (1 - bit(b, at)))
        }),
        ("orn", two(0x20, 6, OP), |a, b| {
            bits(|at| bit(a, at) | (1 - bit(b, at)))
        }),
        ("xnor", two(0x20, 4, OP), |a, b| {
            bits(|at| 1 - (bit(a, at) ^ bit(b, at)))
        }),
        ("min", two(0x05, 4, OP), |a, b| {
            if (a as i64) < (b as i64) { a } else { b }
        }),
        ("minu", two(0x05, 5, OP), |a, b| if a < b { a } else { b }),
        ("max", two(0x05, 6, OP), |a, b| {
            if (a as i64) < (b as i64) { b } else { a }
        }),
        ("maxu", two(0x05, 7, OP), |a, b| if a < b { b } else { a }),
        ("clmul", two(0x05, 1, OP), |a, b| carryless(a, b, 0)),
        ("clmulh", two(0x05, 3, OP), |a, b| carryless(a, b, 64)),
        ("clmulr", two(0x05, 2, OP), |a, b| carryless(a, b, 63)),
        ("rol", two(0x30, 1, OP), |a, b| {
            rotate(a, 64, 64 - (b % 64) as u32)
        }),
        ("ror", two(0x30, 5, OP), |a, b| {
            rotate(a, 64, (b % 64) as u32)
        }),
        ("rolw", two(0x30, 1, OP_32), |a, b| {
            sign_extend(rotate(a, 32, 32 - (b % 32) as u32), 32)
        }),
        ("rorw", two(0x30, 5, OP_32), |a, b| {
            sign_extend(rotate(a, 32, (b % 32) as u32), 32)
        }),
        ("bset", two(0x14, 1, OP), |a, b| {
            bits(|at| {
                if u64::from(at) == b % 64 {
                    1
                } else {
                    bit(a, at)
                }
            })
        }),
        ("bclr", two(0x24, 1, OP), |a, b| {
            bits(|at| {
                if u64::from(at) == b % 64 {
                    0
                } else {
                    bit(a, at)
                }
            })
        }),
        ("binv", two(0x34, 1, OP), |a, b| {
            bits(|at| bit(a, at) ^ u64::from(u64::from(at) == b % 64))
        }),
        ("bext", two(0x24, 5, OP), |a, b| bit(a, (b % 64) as u32)),
        ("pack", two(0x04, 4, OP), |a, b| {
            bits(|at| if at < 32 { bit(a, at) } else { bit(b, at - 32) })
        }),
        ("packh", two(0x04, 7, OP), |a, b| {
            bits(|at| match at {
                0..8 => bit(a, at),
                8..16 => bit(b, at - 8),
                _ => 0,
            })
        }),
        ("packw", two(0x04, 4, OP_32), |a, b| {
            let pair = bits(|at| match at {
                0..16 => bit(a, at),
                16..32 => bit(b, at - 16),
                _ => 0,
            });
            sign_extend(pair, 32)
        }),
        (
            "czero.eqz",
            two(0x07, 5, OP),
            |a, b| {
                if b == 0 { 0 } else { a }
            },
        ),
        (
            "czero.nez",
            two(0x07, 7, OP),
            |a, b| {
                if b == 0 { a } else { 0 }
            },
        ),
    ];
    machine(|result| {
        for &(name, insn, expected) in all {
            for (a, b) in operands() {
                assert_eq!(result(insn, a, b), expected(a, b), "{name} {a:#x}, {b:#x}");
            }
        }
    });
}

#[test]
fn instructions_of_one_register_follow_their_pseudocode() {
    fn leading(value: u64, width: u32) -> u64 {
        let highest = (0..width).rev().find(|&at| bit(value, at) == 1);
        u64::from(highest.map_or(width, |at| width - 1 - at))
    }
    fn trailing(value: u64, width: u32) -> u64 {
        u64::from((0..width).find(|&at| bit(value, at) == 1).unwrap_or(width))
    }
    fn ones(value: u64, width: u32) -> u64 {
        (0..width).map(|at| bit(value, at)).sum()
    }
    let all: &[(&str, u32, Unary)] = &[
        ("clz", one(0x600, 1, IMM), |a| leading(a, 64)),
        ("ctz", one(0x601, 1, IMM), |a| trailing(a, 64)),
        ("cpop", one(0x602, 1, IMM), |a| ones(a, 64)),
        ("clzw", one(0x600, 1, IMM_32), |a| leading(a, 32)),
        ("ctzw", one(0x601, 1, IMM_32), |a| trailing(a, 32)),
        ("cpopw", one(0x602, 1, IMM_32), |a| ones(a, 32)),
        ("sext.b", one(0x604, 1, IMM), |a| sign_extend(a, 8)),
        ("sext.h", one(0x605, 1, IMM), |a| sign_extend(a, 16)),
        ("zext.h", one(0x080, 4, OP_32), |a| low(a, 16)),
        ("orc.b", one(0x287, 5, IMM), |a| {
            bits(|at| u64::from((0..8).any(|of| bit(a, at / 8 * 8 + of) == 1)))
        }),
        ("rev8", one(0x6b8, 5, IMM), |a| {
            bits(|at| bit(a, (7 - at / 8) * 8 + at % 8))
        }),
        ("brev8", one(0x687, 5, IMM), |a| {
            bits(|at| bit(a, at / 8 * 8 + 7 - at % 8))
        }),
    ];
    machine(|result| {
        for &(name, insn, expected) in all {
            for (a, b) in operands() {
                let a = a ^ b;
                assert_eq!(result(insn, a, 0), expected(a), "{name} {a:#x}");
            }
        }
    });
}

#[test]
fn immediate_forms_do_what_those_of_registers_do() {
    machine(|result| {
        for (a, b) in operands() {
            let by = (b % 64) as u32;
            for (immediate, register) in [
                (one(0x280 | by, 1, IMM), two(0x14, 1, OP)),
                (one(0x480 | by, 1, IMM), two(0x24, 1, OP)),
                (one(0x680 | by, 1, IMM), two(0x34, 1, OP)),
                (one(0x480 | by, 5, IMM), two(0x24, 5, OP)),
                (one(0x600 | by, 5, IMM), two(0x30, 5, OP)),
                (one(0x600 | (by % 32), 5, IMM_32), two(0x30, 5, OP_32)),
            ] {
                assert_eq!(
                    result(immediate, a, 0),
                    result(register, a, b),
                    "{immediate:08x} {a:#x}"
                );
            }
            assert_eq!(result(one(0x080 | by, 1, IMM_32), a, 0), low(a, 32) << by);
        }
    });
}

#[test]
fn zcb_and_zcmop_expand_to_what_an_assembler_prints() {
    for (compressed, full) in [
        (0x81a8, 0x0025_c503_u32), // c.lbu a0,2(a1)
        (0x8588, 0x0005_d503),     // c.lhu a0,0(a1)
        (0x85e8, 0x0025_9503),     // c.lh a0,2(a1)
        (0x89c8, 0x00a5_80a3),     // c.sb a0,1(a1)
        (0x8da8, 0x00a5_9123),     // c.sh a0,2(a1)
        (0x9d61, 0x0ff5_7513),     // c.zext.b a0
        (0x9d65, 0x6045_1513),     // c.sext.b a0
        (0x9d69, 0x0805_453b),     // c.zext.h a0
        (0x9d6d, 0x6055_1513),     // c.sext.h a0
        (0x9d71, 0x0805_053b),     // c.zext.w a0
        (0x9d75, 0xfff5_4513),     // c.not a0
        (0x9d4d, 0x02b5_0533),     // c.mul a0,a1
        (0x6081, 0x0000_0013),     // c.mop.1
        (0x6781, 0x0000_0013),     // c.mop.15
        (0x6101, 0),               // c.addi16sp of nothing, which is reserved
        (0x6881, 0),               // and lui of nothing past the sixteenth register
    ] {
        assert_eq!(expand(compressed), full, "{compressed:#06x}");
    }
}

/// `cbo.<operation>` of the block the address in x1 is in.
const fn block(operation: u32) -> u32 {
    (operation << 20) | (1 << 15) | (2 << 12) | 0x0f
}

#[test]
fn a_cache_block_is_zeroed_whole_or_not_at_all() {
    let at = DATA + 3 * BLOCK + 17;
    let (_, bytes, exit) = run(&[block(4)], access::READ | access::WRITE, |cpu| {
        cpu.x[1] = at;
    });
    assert_eq!(exit, Exit::Ecall);
    for (index, &byte) in bytes[DATA as usize..].iter().enumerate() {
        let inside = index as u64 / BLOCK == 3;
        assert_eq!(byte, if inside { 0 } else { 0xa5 }, "byte {index}");
    }
    let (cpu, bytes, exit) = run(&[block(4)], access::READ, |cpu| cpu.x[1] = at);
    assert_eq!((exit, cpu.fault), (Exit::Fault, DATA + 3 * BLOCK));
    assert!(bytes[DATA as usize..].iter().all(|&byte| byte == 0xa5));
}

#[test]
fn cleaning_a_block_needs_a_page_and_invalidating_one_is_not_for_programs() {
    for clean in [1, 2] {
        let of = |rights| run(&[block(clean)], rights, |cpu| cpu.x[1] = DATA + 5);
        assert_eq!(of(access::READ).2, Exit::Ecall);
        assert_eq!(of(access::WRITE).2, Exit::Ecall);
        let (cpu, _, exit) = of(0);
        assert_eq!((exit, cpu.fault), (Exit::Fault, DATA + 5));
        // A prefetch of the same is a hint, which never faults: `ori` to the zero register.
        let prefetch = (1 << 20) | (1 << 15) | (6 << 12) | IMM;
        assert_eq!(run(&[prefetch], 0, |cpu| cpu.x[1] = 1 << 50).2, Exit::Ecall);
    }
    let (_, _, exit) = run(&[block(0)], access::READ | access::WRITE, |cpu| {
        cpu.x[1] = DATA;
    });
    assert_eq!(exit, Exit::Illegal);
    assert_eq!(PAGE % BLOCK, 0);
}
