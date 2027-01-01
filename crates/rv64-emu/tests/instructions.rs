//! Instructions whose results the ISA spells out and a compiler rarely produces on purpose:
//! division edge cases, conversions out of range, NaN boxing, atomics, and the ways out of `run`.

use rv64_emu::{Cpu, Exit, Memory, OWN_PAGES, PAGE, PRECISE, Tables, WINDOW_PAGES, access};

const CODE: u64 = 0x1_0000;
const DATA: u64 = 0x2_0000;
const SIZE: usize = 0x4_0000;

fn r(funct7: u32, rs2: u32, rs1: u32, funct3: u32, rd: u32, opcode: u32) -> u32 {
    (funct7 << 25) | (rs2 << 20) | (rs1 << 15) | (funct3 << 12) | (rd << 7) | opcode
}

fn i(imm: i32, rs1: u32, funct3: u32, rd: u32, opcode: u32) -> u32 {
    ((imm as u32 & 0xfff) << 20) | (rs1 << 15) | (funct3 << 12) | (rd << 7) | opcode
}

const ECALL: u32 = 0x73;
const OP: u32 = 0x33;
const OP_32: u32 = 0x3b;
const OP_FP: u32 = 0x53;
const AMO: u32 = 0x2f;

/// The tables of a program that may do anything with its first `SIZE` bytes but the null page.
fn everything() -> (Vec<u8>, Vec<u8>) {
    let mut own = vec![0; OWN_PAGES];
    let all = access::READ | access::WRITE | access::EXEC;
    access::set(&mut own, 1..SIZE / PAGE as usize, all);
    (own, vec![0; WINDOW_PAGES])
}

/// Runs `program` followed by an `ecall`, with `setup` applied to the registers first.
fn run(program: &[u32], setup: impl FnOnce(&mut Cpu)) -> (Cpu, Vec<u8>, Exit) {
    let mut backing = vec![0u8; SIZE];
    for (index, word) in program.iter().chain(&[ECALL]).enumerate() {
        let at = CODE as usize + index * 4;
        backing[at..at + 4].copy_from_slice(&word.to_le_bytes());
    }
    let (own, window) = everything();
    // SAFETY: `own` and `window` outlive `memory` too. `backing` outlives `memory`, and is read again only after the run.
    let memory = unsafe { Memory::new(backing.as_mut_ptr(), own.as_ptr(), window.as_ptr()) };
    let mut cpu = Cpu::new();
    cpu.pc = CODE;
    setup(&mut cpu);
    let exit = cpu.run(&memory, &Tables::new(), 1000);
    (cpu, backing, exit)
}

/// The value one register-register instruction leaves in `x3` for `x1` and `x2`.
fn binary(insn: u32, a: u64, b: u64) -> u64 {
    let (cpu, _, exit) = run(&[insn], |cpu| {
        cpu.x[1] = a;
        cpu.x[2] = b;
    });
    assert_eq!(exit, Exit::Ecall);
    cpu.x[3]
}

#[test]
fn division_by_zero_and_overflow_follow_the_isa() {
    let min = i64::MIN as u64;
    assert_eq!(binary(r(1, 2, 1, 4, 3, OP), 7, 0), u64::MAX, "div by zero");
    assert_eq!(binary(r(1, 2, 1, 5, 3, OP), 7, 0), u64::MAX, "divu by zero");
    assert_eq!(binary(r(1, 2, 1, 6, 3, OP), 7, 0), 7, "rem by zero");
    assert_eq!(binary(r(1, 2, 1, 7, 3, OP), 7, 0), 7, "remu by zero");
    assert_eq!(
        binary(r(1, 2, 1, 4, 3, OP), min, u64::MAX),
        min,
        "div overflow"
    );
    assert_eq!(
        binary(r(1, 2, 1, 6, 3, OP), min, u64::MAX),
        0,
        "rem overflow"
    );
    assert_eq!(
        binary(r(1, 2, 1, 4, 3, OP), (-7i64) as u64, 2),
        (-3i64) as u64
    );
    assert_eq!(
        binary(r(1, 2, 1, 6, 3, OP), (-7i64) as u64, 2),
        (-1i64) as u64
    );
    let word_min = i64::from(i32::MIN) as u64;
    assert_eq!(
        binary(r(1, 2, 1, 4, 3, OP_32), word_min, u64::MAX),
        word_min,
        "divw overflow"
    );
    assert_eq!(
        binary(r(1, 2, 1, 5, 3, OP_32), 1, 0),
        u64::MAX,
        "divuw by zero sign-extends"
    );
}

#[test]
fn high_multiplies_and_word_operations_extend_as_specified() {
    assert_eq!(
        binary(r(1, 2, 1, 1, 3, OP), u64::MAX, u64::MAX),
        0,
        "mulh of -1 and -1"
    );
    assert_eq!(
        binary(r(1, 2, 1, 3, 3, OP), u64::MAX, u64::MAX),
        u64::MAX - 1,
        "mulhu"
    );
    assert_eq!(
        binary(r(1, 2, 1, 2, 3, OP), u64::MAX, u64::MAX),
        u64::MAX,
        "mulhsu"
    );
    assert_eq!(
        binary(r(0, 2, 1, 0, 3, OP_32), 0x7fff_ffff, 1),
        0xffff_ffff_8000_0000,
        "addw"
    );
    assert_eq!(
        binary(r(0x20, 2, 1, 5, 3, OP_32), 0x8000_0000, 4),
        0xffff_ffff_f800_0000,
        "sraw"
    );
    assert_eq!(
        binary(r(0, 2, 1, 5, 3, OP), u64::MAX, 68),
        u64::MAX >> 4,
        "srl takes six bits"
    );
    assert_eq!(binary(r(0, 2, 1, 3, 3, OP), 1, u64::MAX), 1, "sltu");
    assert_eq!(binary(r(0, 2, 1, 2, 3, OP), 1, u64::MAX), 0, "slt");
}

#[test]
fn x0_stays_zero() {
    let (cpu, _, _) = run(&[i(5, 0, 0, 0, 0x13), i(0, 0, 0, 3, 0x13)], |_| {});
    assert_eq!((cpu.x[0], cpu.x[3]), (0, 0));
}

/// `fcvt` of the double in `f1` to an integer in `x3`, with `kind` in rs2 and `rm` in funct3.
fn convert(value: f64, kind: u32, rm: u32) -> u64 {
    let (cpu, _, _) = run(&[r(0x61, kind, 1, rm, 3, OP_FP)], |cpu| {
        cpu.f[1] = value.to_bits()
    });
    cpu.x[3]
}

#[test]
fn conversions_saturate_round_as_asked_and_turn_nan_into_the_largest() {
    assert_eq!(convert(f64::NAN, 0, 1), i32::MAX as u64);
    assert_eq!(convert(f64::NAN, 3, 1), u64::MAX);
    assert_eq!(convert(-1.0, 1, 1), 0, "fcvt.wu of a negative");
    assert_eq!(convert(1e30, 2, 1), i64::MAX as u64);
    assert_eq!(convert(-1e30, 0, 1), i64::from(i32::MIN) as u64);
    assert_eq!(
        convert(4_000_000_000.0, 1, 1),
        0xffff_ffff_ee6b_2800,
        "fcvt.wu sign-extends its 32 bits"
    );
    for (rm, expected) in [(0, 2), (1, 2), (2, 2), (3, 3), (4, 3)] {
        assert_eq!(convert(2.5, 2, rm), expected, "2.5 in mode {rm}");
    }
    for (rm, expected) in [(0, -2i64), (1, -2), (2, -3), (3, -2), (4, -3)] {
        assert_eq!(convert(-2.5, 2, rm), expected as u64, "-2.5 in mode {rm}");
    }
    assert_eq!(convert(3.5, 2, 0), 4, "ties go to even");
}

#[test]
fn singles_are_boxed_and_an_unboxed_register_reads_as_nan() {
    // fadd.s f3, f1, f2 with a boxed 1.5 and 2.25.
    let boxed = |value: f32| 0xffff_ffff_0000_0000 | u64::from(value.to_bits());
    let (cpu, _, _) = run(&[r(0, 2, 1, 0, 3, OP_FP)], |cpu| {
        cpu.f[1] = boxed(1.5);
        cpu.f[2] = boxed(2.25);
    });
    assert_eq!(cpu.f[3], boxed(3.75));
    // The same with f1 holding a double: it is not a boxed single, so the sum is the canonical NaN.
    let (cpu, _, _) = run(&[r(0, 2, 1, 0, 3, OP_FP)], |cpu| {
        cpu.f[1] = 1.5f64.to_bits();
        cpu.f[2] = boxed(2.25);
    });
    assert_eq!(cpu.f[3], 0xffff_ffff_7fc0_0000);
}

#[test]
fn minimum_classification_and_comparison_treat_zeros_and_nans_as_ieee_does() {
    let double = |insn: u32, a: f64, b: f64| {
        run(&[insn], |cpu| {
            cpu.f[1] = a.to_bits();
            cpu.f[2] = b.to_bits();
        })
        .0
    };
    assert_eq!(
        double(r(0x15, 2, 1, 0, 3, OP_FP), 0.0, -0.0).f[3],
        (-0.0f64).to_bits(),
        "fmin"
    );
    assert_eq!(
        double(r(0x15, 2, 1, 1, 3, OP_FP), 0.0, -0.0).f[3],
        0.0f64.to_bits(),
        "fmax"
    );
    assert_eq!(
        double(r(0x15, 2, 1, 0, 3, OP_FP), f64::NAN, 2.0).f[3],
        2.0f64.to_bits(),
        "fmin with a NaN"
    );
    assert_eq!(
        double(r(0x51, 2, 1, 2, 3, OP_FP), f64::NAN, f64::NAN).x[3],
        0,
        "feq of NaNs"
    );
    assert_eq!(double(r(0x51, 2, 1, 0, 3, OP_FP), 1.0, 1.0).x[3], 1, "fle");
    let class = |value: f64| double(r(0x71, 0, 1, 1, 3, OP_FP), value, 0.0).x[3];
    assert_eq!(class(f64::NEG_INFINITY), 1 << 0);
    assert_eq!(class(-1.0), 1 << 1);
    assert_eq!(class(-0.0), 1 << 3);
    assert_eq!(class(0.0), 1 << 4);
    assert_eq!(class(f64::MIN_POSITIVE / 2.0), 1 << 5);
    assert_eq!(class(f64::INFINITY), 1 << 7);
    assert_eq!(class(f64::NAN), 1 << 9);
    assert_eq!(
        class(f64::from_bits(0x7ff0_0000_0000_0001)),
        1 << 8,
        "a signaling NaN"
    );
}

#[test]
fn a_store_conditional_needs_its_reservation() {
    // lr.d x3,(x1); sc.d x4,x2,(x1); sc.d x5,x2,(x1)
    let program = [
        r(0x08 | 1, 0, 1, 3, 3, AMO),
        r(0x0c | 1, 2, 1, 3, 4, AMO),
        r(0x0c | 1, 2, 1, 3, 5, AMO),
    ];
    let (cpu, memory, _) = run(&program, |cpu| {
        cpu.x[1] = DATA;
        cpu.x[2] = 99;
    });
    assert_eq!(
        (cpu.x[3], cpu.x[4], cpu.x[5]),
        (0, 0, 1),
        "the second sc has no reservation"
    );
    assert_eq!(memory[DATA as usize], 99);
}

#[test]
fn atomic_memory_operations_return_the_old_value() {
    // amoadd.w x3,x2,(x1) then amomaxu.d x4,x2,(x1)
    let program = [r(1, 2, 1, 2, 3, AMO), r(0x1c << 2 | 1, 2, 1, 3, 4, AMO)];
    let (cpu, memory, _) = run(&program, |cpu| {
        cpu.x[1] = DATA;
        cpu.x[2] = u64::MAX;
    });
    assert_eq!(cpu.x[3], 0, "the word was zero");
    assert_eq!(cpu.x[4], 0xffff_ffff, "the add wrote -1 to the low word");
    assert_eq!(
        memory[DATA as usize..DATA as usize + 8],
        [0xff; 8],
        "the unsigned maximum is all ones"
    );
}

#[test]
fn the_ways_out_of_run() {
    let (cpu, _, exit) = run(&[], |_| {});
    assert_eq!(
        (exit, cpu.pc),
        (Exit::Ecall, CODE + 4),
        "pc is past an ecall"
    );
    let (cpu, _, exit) = run(&[0x0010_0073], |_| {});
    assert_eq!((exit, cpu.pc), (Exit::Break, CODE));
    let (cpu, _, exit) = run(&[0xffff_ffff], |_| {});
    assert_eq!((exit, cpu.pc), (Exit::Illegal, CODE));
    // ld x3, 8(x0): the null page.
    let (cpu, _, exit) = run(&[i(8, 0, 3, 3, 0x03)], |_| {});
    assert_eq!((exit, cpu.fault, cpu.pc), (Exit::Fault, 8, CODE));
    // sd past the end.
    let (cpu, _, exit) = run(&[0x0020_b023], |cpu| cpu.x[1] = SIZE as u64 - 4);
    // The fault is at the first byte that is not there.
    assert_eq!((exit, cpu.fault), (Exit::Fault, SIZE as u64));
    // A jump to nowhere faults at the fetch.
    let (cpu, _, exit) = run(&[i(0, 1, 0, 0, 0x67)], |cpu| cpu.x[1] = 1 << 40);
    assert_eq!((exit, cpu.fault), (Exit::Fault, 1 << 40));
    // An endless loop runs out of budget: jal x0, 0.
    let (cpu, _, exit) = run(&[0x0000_006f], |_| {});
    assert_eq!((exit, cpu.executed), (Exit::Budget, 1000));
}

#[test]
fn a_store_conditional_fails_when_the_word_changed_under_it() {
    // lr.w x3,(x1); sw x5,0(x1); sc.w x4,x2,(x1): another hart's store is played by this one's.
    let program = [
        r(0x08, 0, 1, 2, 3, AMO),
        0x0050_a023,
        r(0x0c, 2, 1, 2, 4, AMO),
    ];
    let (cpu, memory, _) = run(&program, |cpu| {
        cpu.x[1] = DATA;
        cpu.x[2] = 99;
        cpu.x[5] = 7;
    });
    assert_eq!(cpu.x[4], 1, "the word no longer holds what lr read");
    assert_eq!(memory[DATA as usize], 7);
}

#[test]
fn harts_on_threads_share_the_memory() {
    // loop: amoadd.d x0,x2,(x1); addi x3,x3,-1; bnez x3,loop; ecall
    let program = [r(1, 2, 1, 3, 0, AMO), i(-1, 3, 0, 3, 0x13), 0xfe01_9ce3];
    let mut backing = vec![0u64; SIZE / 8];
    let bytes = backing.as_mut_ptr().cast::<u8>();
    for (index, word) in program.iter().chain(&[ECALL]).enumerate() {
        // SAFETY: inside the allocation.
        unsafe {
            bytes
                .add(CODE as usize + index * 4)
                .cast::<u32>()
                .write(word.to_le())
        };
    }
    let (own, window) = everything();
    // SAFETY: `own` and `window` outlive `memory` too. `backing` outlives the threads, which touch it only through the harts.
    let memory = unsafe { Memory::new(bytes, own.as_ptr(), window.as_ptr()) };
    let tables = Tables::new();
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                let mut cpu = Cpu::new();
                cpu.pc = CODE;
                cpu.x[1] = DATA;
                cpu.x[2] = 1;
                cpu.x[3] = 50_000;
                assert_eq!(cpu.run(&memory, &tables, u64::MAX), Exit::Ecall);
            });
        }
    });
    assert_eq!(backing[DATA as usize / 8], 200_000);
}

#[test]
fn a_fence_i_tells_the_host_that_code_changed() {
    // fence.i, then an addi the run must not reach; a plain fence goes on.
    let (cpu, _, exit) = run(&[0x0000_100f, i(1, 0, 0, 3, 0x13)], |_| {});
    assert_eq!(exit, Exit::Flush);
    assert_eq!((cpu.pc, cpu.x[3]), (CODE + 4, 0));
    let (cpu, _, exit) = run(&[0x0ff0_000f, i(1, 0, 0, 3, 0x13)], |_| {});
    assert_eq!((exit, cpu.x[3]), (Exit::Ecall, 1));
}

#[test]
fn a_watcher_sees_every_jump_and_taken_branch_and_may_stop_the_run() {
    // x3 counts down from 5 around a loop: `addi x3, x3, -1; bne x3, x0, -4`, then a jump over
    // one instruction.
    let program = [
        i(5, 0, 0, 3, 0x13),
        i(-1, 3, 0, 3, 0x13),
        0xfe01_9ee3,
        0x0080_006f,
        i(9, 0, 0, 4, 0x13),
    ];
    let mut backing = vec![0u8; SIZE];
    for (index, word) in program.iter().chain(&[ECALL]).enumerate() {
        let at = CODE as usize + index * 4;
        backing[at..at + 4].copy_from_slice(&word.to_le_bytes());
    }
    let (own, window) = everything();
    // SAFETY: `own` and `window` outlive `memory` too. `backing` outlives `memory` and nothing else touches it during the runs.
    let memory = unsafe { Memory::new(backing.as_mut_ptr(), own.as_ptr(), window.as_ptr()) };
    let tables = Tables::new();

    let mut cpu = Cpu::new();
    cpu.pc = CODE;
    let mut seen = Vec::new();
    let exit = cpu.run_watched(&memory, &tables, 1000, |pc| {
        seen.push(pc);
        None
    });
    assert_eq!((exit, cpu.x[3], cpu.x[4]), (Exit::Ecall, 0, 0));
    // Four taken branches to the loop's head; the fifth falls through to the jump.
    assert_eq!(seen, [CODE + 4, CODE + 4, CODE + 4, CODE + 4, CODE + 20]);

    let mut cpu = Cpu::new();
    cpu.pc = CODE;
    let mut visits = 0;
    let exit = cpu.run_watched(&memory, &tables, 1000, |_| {
        visits += 1;
        (visits == 3).then_some(Exit::Hot)
    });
    assert_eq!((exit, cpu.pc, cpu.x[3]), (Exit::Hot, CODE + 4, 2));
    // The run goes on from where the watcher stopped it.
    assert_eq!(cpu.run(&memory, &tables, 1000), Exit::Ecall);
    assert_eq!(cpu.x[3], 0);
}

const SYSTEM: u32 = 0x73;
/// `fdiv.d f3, f1, f2` in the dynamic rounding mode.
const DIVIDE: u32 = (0x0d << 25) | (2 << 20) | (1 << 15) | (7 << 12) | (3 << 7) | OP_FP;

/// What `program` leaves in `f3` and `fcsr` for the doubles `a` in `f1` and `b` in `f2`.
fn doubles(program: &[u32], a: f64, b: f64) -> (f64, u64) {
    let (cpu, _, exit) = run(program, |cpu| {
        cpu.f[1] = a.to_bits();
        cpu.f[2] = b.to_bits();
    });
    assert_eq!(exit, Exit::Ecall);
    (f64::from_bits(cpu.f[3]), cpu.fcsr)
}

#[test]
fn a_hart_that_never_looks_at_fcsr_computes_no_flags() {
    assert_eq!(doubles(&[DIVIDE], 1.0, 0.0), (f64::INFINITY, 0));
    // Reading the rounding mode asks for nothing: csrrs x5, frm, x0.
    let read_mode = i(2, 0, 2, 5, SYSTEM);
    assert_eq!(doubles(&[read_mode, DIVIDE], 1.0, 3.0).1, 0);
}

#[test]
fn a_hart_that_wrote_or_read_the_flags_raises_them() {
    // csrrw x0, fflags, x0 clears them, as feclearexcept does.
    let clear = i(1, 0, 1, 0, SYSTEM);
    assert_eq!(
        doubles(&[clear, DIVIDE], 1.0, 0.0),
        (f64::INFINITY, PRECISE | 8)
    );
    assert_eq!(doubles(&[clear, DIVIDE], 1.0, 3.0).1, PRECISE | 1);
    assert_eq!(doubles(&[clear, DIVIDE], 1.0, 4.0), (0.25, PRECISE));
    let (nan, fcsr) = doubles(&[clear, DIVIDE], 0.0, 0.0);
    assert!(nan.is_nan());
    assert_eq!(fcsr, PRECISE | 16);
    // csrrs x5, fflags, x0 reads them, as fetestexcept does: what follows is counted.
    let read = i(1, 0, 2, 5, SYSTEM);
    assert_eq!(doubles(&[DIVIDE, read, DIVIDE], 1.0, 3.0).1, PRECISE | 1);
    // The flags stay until cleared.
    let exact = r(0x01, 1, 1, 7, 4, OP_FP);
    assert_eq!(doubles(&[clear, DIVIDE, exact], 1.0, 3.0).1, PRECISE | 1);
    // A comparison of a NaN is invalid unless it asks only for equality: flt, then feq.
    let nan = f64::NAN;
    assert_eq!(
        doubles(&[clear, r(0x51, 2, 1, 1, 5, OP_FP)], nan, 1.0).1,
        PRECISE | 16
    );
    assert_eq!(
        doubles(&[clear, r(0x51, 2, 1, 2, 5, OP_FP)], nan, 1.0).1,
        PRECISE
    );
    // fcvt.w.d of a value out of range is invalid, and of a fraction inexact.
    assert_eq!(
        doubles(&[clear, r(0x61, 0, 1, 1, 5, OP_FP)], 1e30, 0.0).1,
        PRECISE | 16
    );
    assert_eq!(
        doubles(&[clear, r(0x61, 0, 1, 1, 5, OP_FP)], 2.5, 0.0).1,
        PRECISE | 1
    );
}

#[test]
fn arithmetic_rounds_in_the_mode_of_frm_or_of_the_instruction() {
    let third = 1.0 / 3.0;
    // csrrwi x0, frm, mode.
    let mode = |mode: u32| i(2, mode, 5, 0, SYSTEM);
    assert_eq!(doubles(&[mode(0), DIVIDE], 1.0, 3.0).0, third);
    assert_eq!(doubles(&[mode(1), DIVIDE], 1.0, 3.0).0, third);
    assert_eq!(doubles(&[mode(2), DIVIDE], 1.0, 3.0).0, third);
    assert_eq!(doubles(&[mode(3), DIVIDE], 1.0, 3.0).0, third.next_up());
    assert_eq!(
        doubles(&[mode(2), DIVIDE], -1.0, 3.0).0,
        (-third).next_down()
    );
    assert_eq!(
        doubles(&[mode(3), DIVIDE], 1.0, 3.0).1,
        PRECISE | (3 << 5) | 1
    );
    // fdiv.d with rm = 3 in the instruction, on a hart that never wrote fcsr.
    let up = (DIVIDE & !(7 << 12)) | (3 << 12);
    assert_eq!(doubles(&[up], 1.0, 3.0).0, third.next_up());
    // fmadd.d f3, f1, f2, f1 upward: 1 * 2^-60 + 1.
    let fused = (1 << 27) | (1 << 25) | (2 << 20) | (1 << 15) | (3 << 12) | (3 << 7) | 0x43;
    assert_eq!(doubles(&[fused], 1.0, 2f64.powi(-60)).0, 1f64.next_up());
    // A reserved mode in frm makes an instruction that uses it illegal.
    let (_, _, exit) = run(&[mode(5), DIVIDE], |_| {});
    assert_eq!(exit, Exit::Illegal);
}
