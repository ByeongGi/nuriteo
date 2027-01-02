/**
 * The translator (src/elf/jit.ts) against the interpreter it stands in for: random programs run
 * both ways from the same registers and memory, and must leave the same registers and memory
 * and stop for the same reason.
 *
 * A program is a loop around random instructions, so that it gets hot and is translated while
 * it runs: integer and M arithmetic on edge values, the instructions of Zba, Zbb and the others,
 * loads and stores, floating point in both precisions with its exception flags and the register
 * that has them, forward branches, a call through a register, instructions only the interpreter has, and in a late round now and then an access at the edges of the address space, which
 * faults or just does not. Every program is written over the last one,
 * which the translator must be told about.
 *
 * Each runs once more when its code is translated, over two pages of which it may do only some
 * things, and must fault at the same instruction and address with the same done before it.
 *
 * Then the same with the data in memory processes share (src/elf/window.ts), over the end of a
 * page, and the end of the pages the process holds in the place of the end of its space; by
 * translators that reach it as a second memory and as an engine without those must.
 *
 * Needs `pnpm build:elf-fixtures`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";

import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { ARENA_PAGES, compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import type { ElfHost } from "../src/elf/host.ts";
import { Jit } from "../src/elf/jit.ts";
import { CPU_STATE, EXIT, Machine, VECTOR_STATE, VECTORS } from "../src/elf/machine.ts";
import { KIND, PROT } from "../src/elf/rights.ts";
import type { Rights } from "../src/elf/rights.ts";
import { PAGE, Space } from "../src/elf/space.ts";
import { WINDOW } from "../src/elf/window.ts";

const FUSED_OPERANDS = 20_000;
const PROGRAMS = 400;
const SHARED_PROGRAMS = 200;
const LENGTH = 48;
/** Times a program's loop runs: past what makes the translator take it, and under 2048. */
const ROUNDS = 1200;
const DATA_BYTES = PAGE;
/**
 * Registers the random instructions leave alone: the data's address, the end of the address
 * space, a scratch register, and the loop counter.
 */
const [DATA_REG, END_REG, SCRATCH_REG, COUNT_REG] = [5, 6, 30, 31];
const RESERVED: readonly number[] = [DATA_REG, END_REG, SCRATCH_REG, COUNT_REG];
/** The round, counted down, in which an access that may fault is made: the code is translated by then. */
const FAULT_ROUND = 3;

/** A reproducible source of random numbers (mulberry32). */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

const next = random(Number(process.env["SEED"] ?? 0x5eed));
const below = (limit: number): number => Math.floor(next() * limit);
const pick = <T>(values: readonly T[]): T => values[below(values.length)] as T;

const r = (f7: number, rs2: number, rs1: number, f3: number, rd: number, op: number): number =>
  ((f7 << 25) | (rs2 << 20) | (rs1 << 15) | (f3 << 12) | (rd << 7) | op) >>> 0;
const i = (imm: number, rs1: number, f3: number, rd: number, op: number): number =>
  r(0, 0, rs1, f3, rd, op) | (((imm & 0xfff) << 20) >>> 0);
const s = (imm: number, rs2: number, rs1: number, f3: number, op: number): number =>
  r((imm >> 5) & 0x7f, rs2, rs1, f3, imm & 31, op);
const b = (imm: number, rs2: number, rs1: number, f3: number): number =>
  r((((imm >> 12) & 1) << 6) | ((imm >> 5) & 0x3f), rs2, rs1, f3, (((imm >> 1) & 0xf) << 1) | ((imm >> 11) & 1), 0x63);

const reg = (): number => below(32);
/** A register a random instruction may write. */
const TARGETS = Array.from({ length: 32 }, (_, index) => index).filter((x) => !RESERVED.includes(x));
const target = (): number => pick(TARGETS);
const imm12 = (): number => pick([0, 1, -1, 2047, -2048, below(4096) - 2048]);
const offset = (width: number): number => below(DATA_BYTES - 64 - width);

const OP: readonly (readonly [number, number])[] = [
  [0, 0],
  [0x20, 0],
  [0, 1],
  [0, 2],
  [0, 3],
  [0, 4],
  [0, 5],
  [0x20, 5],
  [0, 6],
  [0, 7],
  [1, 0],
  [1, 1],
  [1, 2],
  [1, 3],
  [1, 4],
  [1, 5],
  [1, 6],
  [1, 7]
];
const OP_32: readonly (readonly [number, number])[] = [
  [0, 0],
  [0x20, 0],
  [0, 1],
  [0, 5],
  [0x20, 5],
  [1, 0],
  [1, 4],
  [1, 5],
  [1, 6],
  [1, 7]
];

/** Zba, Zbb, Zbc, Zbs, Zbkb and Zicond by `funct7` and `funct3`: of two registers, and of two words. */
const OP_BITS: readonly (readonly [number, number])[] = [
  ...([2, 4, 6] as const).map((f3) => [0x10, f3] as const),
  ...([4, 6, 7] as const).map((f3) => [0x20, f3] as const),
  ...([1, 2, 3, 4, 5, 6, 7] as const).map((f3) => [0x05, f3] as const),
  ...([4, 7] as const).map((f3) => [0x04, f3] as const),
  ...([1, 5] as const).flatMap((f3) => [[0x30, f3] as const, [0x24, f3] as const]),
  ...([0x14, 0x34] as const).map((f7) => [f7, 1] as const),
  ...([5, 7] as const).map((f3) => [0x07, f3] as const)
];
const OP_32_BITS: readonly (readonly [number, number])[] = [
  [0x04, 0],
  [0x04, 4],
  [0x10, 2],
  [0x10, 4],
  [0x10, 6],
  [0x30, 1],
  [0x30, 5]
];
/** And of one register: the whole immediate field, or what is above a shift's six bits or five. */
const ONE_BITS: readonly (readonly [number, number])[] = [
  ...[0x600, 0x601, 0x602, 0x604, 0x605].map((imm) => [imm, 1] as const),
  ...[0x287, 0x6b8, 0x687].map((imm) => [imm, 5] as const)
];
const SHIFT_BITS: readonly (readonly [number, number])[] = [
  [0x280, 1],
  [0x480, 1],
  [0x680, 1],
  [0x480, 5],
  [0x600, 5]
];

/** An instruction of the extensions past RV64GC, or two. */
function extended(): number[] {
  const kind = below(20);
  if (kind < 9) {
    const [f7, f3] = pick(OP_BITS);
    return [r(f7, reg(), reg(), f3, target(), 0x33)];
  }
  if (kind < 12) {
    const [f7, f3] = pick(OP_32_BITS);
    return [r(f7, f7 === 4 && f3 === 4 ? pick([0, reg()]) : reg(), reg(), f3, target(), 0x3b)];
  }
  if (kind < 14) {
    const [imm, f3] = pick(ONE_BITS);
    return [i(imm, reg(), f3, target(), 0x13)];
  }
  if (kind < 16) {
    const [imm, f3] = pick(SHIFT_BITS);
    return [i(imm | below(64), reg(), f3, target(), 0x13)];
  }
  if (kind < 17) {
    return [
      pick([
        i(0x080 | below(64), reg(), 1, target(), 0x1b),
        i(0x600 + below(3), reg(), 1, target(), 0x1b),
        i(0x600 | below(32), reg(), 5, target(), 0x1b)
      ])
    ];
  }
  // cbo.zero of a block of the data, by any address in it.
  if (kind < 18) return [i(offset(64), DATA_REG, 0, SCRATCH_REG, 0x13), i(4, SCRATCH_REG, 2, 0, 0x0f)];
  return [
    pick([
      // fli, fround, fminm and fmaxm, fleq and fltq in double precision, which the translator has
      r(pick([0x78, 0x79]), 1, below(32), 0, reg(), 0x53),
      r(0x21, 4, reg(), pick([0, 1, 2, 3, 4, 7]), reg(), 0x53),
      r(0x15, reg(), reg(), pick([2, 3]), reg(), 0x53),
      r(0x51, reg(), reg(), pick([4, 5]), target(), 0x53),
      // and the same in another precision, half precision, and a modular conversion, which it has not
      r(pick([0x20, 0x22]), pick([4, 5]), reg(), pick([0, 1, 7]), reg(), 0x53),
      r(pick([0x02, 0x06, 0x0a, 0x0e]), reg(), reg(), 0, reg(), 0x53),
      r(0x61, 8, reg(), 1, target(), 0x53),
      i(offset(8), DATA_REG, 1, reg(), 0x07),
      // pause, wrs.sto, a may-be-operation
      0x0100_000f,
      0x01d0_0073,
      r(0x40, 28, reg(), 4, target(), 0x73)
    ])
  ];
}

/**
 * Floating point in single and double precision, mostly in registers that other instructions of
 * the kind use too, so that a result is the next one's operand.
 */
function floating(): number[] {
  const [x, y, z, to] = [0, 0, 0, 0].map(() => (below(4) === 0 ? reg() : below(6))) as [number, number, number, number];
  const wide = below(2);
  // Now and then another mode, and seldom a reserved one.
  const mode = below(6) > 0 ? pick([0, 7]) : 1 + below(below(20) === 0 ? 6 : 4);
  const kind = below(24);
  if (kind < 7) return [r((below(4) << 2) | wide, y, x, mode, to, 0x53)];
  if (kind < 9) return [r((z << 2) | wide, y, x, mode, to, pick([0x43, 0x47, 0x4b, 0x4f]))];
  if (kind < 10) return [r(0x2c | wide, 0, x, mode, to, 0x53)];
  if (kind < 12) return [r(0x10 | wide, pick([x, y]), x, below(3), to, 0x53)];
  if (kind < 13) return [r(0x14 | wide, y, x, below(4), to, 0x53)];
  if (kind < 14) return [r(0x50 | wide, y, x, pick([0, 1, 2, 4, 5]), target(), 0x53)];
  if (kind < 15) return [r(0x20 | wide, 1 - wide, x, mode, to, 0x53)];
  if (kind < 16) return [r(0x20 | wide, pick([4, 5]), x, mode, to, 0x53)];
  if (kind < 17) return [r(0x60 | wide, below(4), x, mode, target(), 0x53)];
  if (kind < 18) return [r(0x68 | wide, below(4), reg(), mode, to, 0x53)];
  if (kind < 19) return [r(0x70 | wide, 0, x, below(2), target(), 0x53)];
  if (kind < 20) return [r(0x78 | wide, 0, reg(), 0, to, 0x53)];
  if (kind < 21) return [i(offset(8), DATA_REG, 2 | wide, to, 0x07)];
  if (kind < 22) return [s(offset(8), x, DATA_REG, 2 | wide, 0x27)];
  // The flags read, cleared and set; the rounding mode set to what it is, or seldom to another.
  const csr = pick([1, 1, 3, 2]);
  const change = pick([1, 2, 3, 5, 6, 7]);
  const operand = csr === 2 ? 0 : change < 4 ? pick([0, reg()]) : pick([0, 1, 16, 31]);
  return [i(csr, operand, change, target(), 0x73)];
}

/** The A extension on the data, seldom not aligned: an `amo`, or `lr` and `sc` with or without a write between them. */
function atomics(): number[] {
  const width = pick([2, 3]);
  const at = offset(8) & ~7;
  const place = i(
    at + (below(30) === 0 ? 1 + below(7) : pick([0, 0, 4 * (3 - width)])),
    DATA_REG,
    0,
    SCRATCH_REG,
    0x13
  );
  const order = below(4);
  const amo = (funct5: number, from: number): number =>
    r((funct5 << 2) | order, from, SCRATCH_REG, width, target(), 0x2f);
  if (below(2) === 0) return [place, amo(pick([0, 1, 4, 8, 12, 16, 20, 24, 28]), reg())];
  const between = pick([
    [],
    [i(imm12(), reg(), 0, target(), 0x13)],
    [s(at, reg(), DATA_REG, pick([0, 3]), 0x23)],
    [amo(pick([0, 1]), reg())]
  ]);
  // The second finds nothing reserved, and the last is not where the reservation is.
  const again = pick([[], [amo(3, reg())]]);
  const elsewhere = below(6) === 0 ? [i(8, SCRATCH_REG, 0, SCRATCH_REG, 0x13)] : [];
  return [place, amo(2, 0), ...between, ...elsewhere, amo(3, reg()), ...again];
}

/** One or more instructions; `room` is how many may follow them in the program. */
function instructions(room: number): number[] {
  if (below(4) === 0) return floating();
  if (room >= 2 && below(5) === 0) return extended();
  if (room >= 6 && below(12) === 0) return atomics();
  const kind = below(100);
  if (kind < 22) {
    const [f7, f3] = pick(OP);
    return [r(f7, reg(), reg(), f3, target(), 0x33)];
  }
  if (kind < 32) {
    const [f7, f3] = pick(OP_32);
    return [r(f7, reg(), reg(), f3, target(), 0x3b)];
  }
  if (kind < 44) {
    const f3 = below(8);
    if (f3 === 1) return [i(below(64), reg(), 1, target(), 0x13)];
    if (f3 === 5) return [i(below(64) | pick([0, 0x400]), reg(), 5, target(), 0x13)];
    return [i(imm12(), reg(), f3, target(), 0x13)];
  }
  if (kind < 50) {
    const f3 = pick([0, 1, 5]);
    if (f3 === 0) return [i(imm12(), reg(), 0, target(), 0x1b)];
    return [i(below(32) | (f3 === 5 ? pick([0, 0x400]) : 0), reg(), f3, target(), 0x1b)];
  }
  if (kind < 54) return [((below(1 << 20) << 12) | (target() << 7) | pick([0x37, 0x17])) >>> 0];
  if (kind < 64) {
    const f3 = below(7);
    return [i(offset(8), DATA_REG, f3, target(), 0x03)];
  }
  if (kind < 72) {
    const f3 = below(4);
    return [s(offset(8), reg(), DATA_REG, f3, 0x23)];
  }
  if (kind < 74 && room >= 3) {
    // In one late round only: an access to the null page, past the end, or across the end or just under it.
    const edge = below(24) - 20;
    const access = pick([
      i(below(2048), 0, 3, target(), 0x03),
      s(8, reg(), 0, 3, 0x23),
      i(-8, 0, 0, target(), 0x03),
      i(edge, END_REG, below(7), target(), 0x03),
      s(edge, reg(), END_REG, below(4), 0x23),
      i(edge, END_REG, pick([2, 3]), reg(), 0x07),
      s(edge, reg(), END_REG, pick([2, 3]), 0x27)
    ]);
    return [i(FAULT_ROUND, 0, 0, SCRATCH_REG, 0x13), b(8, SCRATCH_REG, COUNT_REG, 1), access];
  }
  if (kind < 77) return [pick([i(offset(8), DATA_REG, 3, reg(), 0x07), i(offset(8), DATA_REG, 2, reg(), 0x07)])];
  if (kind < 80) return [s(offset(8), reg(), DATA_REG, pick([2, 3]), 0x27)];
  if (kind < 86) {
    const f7 = pick([0x01, 0x05, 0x09, 0x0d]);
    // Or one of the fused ones, sometimes with a mode that is the interpreter's.
    if (below(3) === 0)
      return [r((reg() << 2) | 1, reg(), reg(), pick([0, 7, 7, 7, 1]), reg(), pick([0x43, 0x47, 0x4b, 0x4f]))];
    return [r(f7, reg(), reg(), pick([0, 7]), reg(), 0x53)];
  }
  if (kind < 92) {
    return [
      pick([
        r(0x2d, 0, reg(), 0, reg(), 0x53),
        r(0x11, reg(), reg(), below(3), reg(), 0x53),
        r(0x51, reg(), reg(), below(3), target(), 0x53),
        r(0x69, below(4), reg(), 0, reg(), 0x53),
        r(0x61, below(4), reg(), 1, target(), 0x53),
        r(0x71, 0, reg(), 0, target(), 0x53),
        r(0x79, 0, reg(), 0, reg(), 0x53),
        r(0x70, 0, reg(), 0, target(), 0x53),
        r(0x78, 0, reg(), 0, reg(), 0x53),
        // A read of the flags, the rounding mode or both.
        i(pick([1, 2, 3]), 0, pick([2, 3, 6, 7]), target(), 0x73),
        // The emulator computes some of these for the translator: another rounding mode, a class.
        r(0x00, reg(), reg(), 0, reg(), 0x53),
        r(0x61, below(4), reg(), pick([0, 2, 7]), target(), 0x53),
        r(0x71, 0, reg(), 1, target(), 0x53),
        r(reg() << 2, reg(), reg(), 0, reg(), 0x43)
      ])
    ];
  }
  if (kind < 97 && room >= 3) {
    // A forward branch over up to three instructions.
    return [b(4 * (1 + below(3)) + 4, reg(), reg(), pick([0, 1, 4, 5, 6, 7]))];
  }
  if (kind < 99 && room >= 2) {
    // A call through a register, over the next instruction.
    const link = target();
    return [((link === 0 ? 7 : link) << 7) | 0x17, i(12, link === 0 ? 7 : link, 0, target(), 0x67)].map((x) => x >>> 0);
  }
  // A direct call over the next instruction.
  if (room >= 2) return [((8 << 20) | (target() << 7) | 0x6f) >>> 0];
  return [i(1, reg(), 0, target(), 0x13)];
}

/** OP-V: `funct6`, no mask or the one in `v0`, the two sources, `funct3` and the destination. */
const v = (funct6: number, all: number, vs2: number, vs1: number, f3: number, vd: number): number =>
  r((funct6 << 1) | all, vs2, vs1, f3, vd, 0x57);
/** The operations of OPIVV, OPIVX and OPIVI on one width by `funct6`, with the forms there are, as in crates/rv64-emu. */
const V_INTEGER: readonly (readonly [number, readonly number[]])[] = [
  ...[0x00, 0x09, 0x0a, 0x0b, 0x25, 0x28, 0x29, 0x20, 0x21, 0x2a, 0x2b].map((op) => [op, [0, 3, 4]] as const),
  ...[0x02, 0x04, 0x05, 0x06, 0x07, 0x01, 0x22, 0x23, 0x27, 0x15].map((op) => [op, [0, 4]] as const),
  [0x03, [3, 4]]
];
const V_COMPARE: readonly (readonly [number, readonly number[]])[] = [
  ...[0x18, 0x19, 0x1c, 0x1d].map((op) => [op, [0, 3, 4]] as const),
  ...[0x1a, 0x1b].map((op) => [op, [0, 4]] as const),
  ...[0x1e, 0x1f].map((op) => [op, [3, 4]] as const)
];

/** A shape, and then instructions that mostly may run with it; now and then those without one before them. */
function vectors(room: number): number[] {
  const sew = below(4);
  const lmul = pick([0, 0, 0, 1, 2, 3, -1, -2, -3].filter((lmul) => sew <= 3 + lmul));
  const vtype = (lmul & 7) | (sew << 3) | (below(4) << 6);
  const group = (by = lmul): number => below(32) & -(by > 0 ? 1 << by : 1);
  const set = pick([
    [i(vtype, 0, 7, 7, 0x57)],
    [i(vtype, 0, 7, 7, 0x57)],
    [i(vtype, reg(), 7, target(), 0x57)],
    [i(0xc00 | vtype, below(32), 7, target(), 0x57)],
    [i(vtype, 0, 0, SCRATCH_REG, 0x13), r(0x40, SCRATCH_REG, 0, 7, target(), 0x57)]
  ]);
  const made = below(6) === 0 ? [] : [...set];
  for (let count = 1 + below(6); count > 0 && made.length + 4 < room; count -= 1) {
    const all = below(8) === 0 ? 0 : 1;
    const to = all === 1 ? group() : group() || (lmul > 0 ? 8 : 1);
    const second = (kind: number): number => (kind === 3 ? below(32) : kind === 4 ? reg() : group());
    const kind = below(20);
    if (kind < 6) {
      const [op, forms] = pick(V_INTEGER);
      const form = pick(forms);
      made.push(v(op, all, group(), second(form), form, to));
    } else if (kind < 8) {
      const [op, forms] = pick(V_COMPARE);
      const form = pick(forms);
      // To a register before or after its sources' groups, or the first of one.
      made.push(
        v(op, all, 8 + (group() & 7), form === 0 ? 16 + (group() & 7) : second(form), form, pick([0, 1, 2, 31]))
      );
      if (below(2) === 0) made.push(v(0x10, all, pick([0, 1, 2, 31]), pick([0x10, 0x11]), 2, target()));
    } else if (kind < 9)
      made.push(pick([v(0x17, 1, 0, group(), 0, to), v(0x17, 1, 0, reg(), 4, to), v(0x17, 1, 0, below(32), 3, to)]));
    else if (kind < 10)
      made.push(
        pick([v(0x10, 1, below(32), 0, 2, target()), v(0x10, 1, 0, reg(), 6, below(32)), v(0x14, all, 0, 0x11, 2, to)])
      );
    else if (kind < 12) {
      const form = pick([2, 6]);
      made.push(
        v(pick([0x25, 0x29, 0x2b, 0x2d, 0x2f, 0x24, 0x20]), all, group(), form === 2 ? group() : reg(), form, to)
      );
    } else if (kind < 15 && sew > 1) {
      const form = pick([1, 5]);
      const op = pick([0x00, 0x02, 0x24, 0x20, 0x04, 0x08, ...[0x28, 0x29, 0x2a, 0x2b, 0x2c, 0x2d, 0x2e, 0x2f]]);
      if (below(5) === 0)
        made.push(
          v(
            pick([0x18, 0x19, 0x1b, 0x1c]),
            all,
            8 + (group() & 7),
            form === 1 ? 16 + (group() & 7) : reg(),
            form,
            pick([0, 31])
          )
        );
      else if (below(6) === 0) made.push(pick([v(0x17, 1, 0, reg(), 5, to), v(0x10, 1, group(), 0, 1, reg())]));
      else made.push(v(op, all, group(), form === 1 ? group() : reg(), form, to));
    } else if (kind < 18) {
      const width = below(3) === 0 ? below(4) : sew;
      const by = lmul + width - sew;
      if (by < -3 || by > 3) continue;
      const how = below(8) === 0 ? 8 : pick([0, 0, 0, 16]);
      const store = how !== 16 && below(2) === 0;
      const data = all === 1 ? group(by) : group(by) || (by > 0 ? 8 : 1);
      // Seldom over the end of the space, where the first fault is none but of the first element.
      const edge = below(16) === 0 && how === 16;
      const place = edge
        ? i(-below(64), END_REG, 0, SCRATCH_REG, 0x13)
        : i(below(DATA_BYTES - 200), DATA_REG, 0, SCRATCH_REG, 0x13);
      const field = width === 0 && how !== 8 ? 0 : store && how === 8 ? 0 : width === 0 ? 0 : width + 4;
      made.push(place, r(how === 8 ? 1 : all, how, SCRATCH_REG, field, data, store ? 0x27 : 0x07));
    } else if (kind < 19) made.push(i(pick([0xc20, 0xc21, 0xc22]), 0, 2, target(), 0x73));
    else {
      // Whole registers, a sum of all elements, and seldom anything of these.
      const any = below(40) === 0 ? [v(below(64), all, group(), group(), below(7), to)] : [];
      made.push(
        ...pick([
          [v(0x27, 1, below(4) * 8, pick([0, 1, 3, 7]), 3, below(4) * 8)],
          [v(0x00, 1, group(), below(32), 2, below(32))],
          any
        ])
      );
    }
  }
  return made.map((word) => word >>> 0);
}

/** Whether programs have vector instructions, and are compared by those registers too. */
let vectorized = false;

function program(): number[] {
  // A shape of its own first, for what comes before the first `vsetvli`.
  const body: number[] = vectorized ? [i(pick([0, 8, 16, 24]), 0, 7, 7, 0x57)] : [];
  while (body.length < LENGTH) {
    const room = LENGTH - body.length - 2;
    body.push(...(vectorized && room > 6 && below(3) > 0 ? vectors(room) : instructions(room)));
  }
  return [
    i(ROUNDS, 0, 0, COUNT_REG, 0x13),
    ...body,
    i(-1, COUNT_REG, 0, COUNT_REG, 0x13),
    b(-4 * (body.length + 1), 0, COUNT_REG, 1),
    0x73
  ];
}

const EDGES = [
  0n,
  1n,
  -1n,
  2n,
  -(2n ** 63n),
  2n ** 63n - 1n,
  2n ** 31n,
  -(2n ** 31n),
  2n ** 32n - 1n,
  0xffff_ffff_0000_0000n
];
const DOUBLES = [
  0,
  -0,
  1.5,
  -2.25,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  1e300,
  -1e300,
  3,
  0.1,
  2 ** -540,
  2 ** -1022,
  1 - 2 ** -53,
  5e-324,
  2 ** 63,
  -(2 ** 63),
  4294967296.5,
  -1.5
];

const SINGLES = [
  ...[0, -0, 1, -1.5, 3, 0.1, 1e10, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
  ...[2 ** 31, 2 ** 64, 3e38, -3e38, 2 ** -126, 2 ** -149, 2 ** -70, 1 - 2 ** -24]
];

function bits(): bigint {
  if (below(3) === 0) return pick(EDGES);
  return (BigInt(below(2 ** 32)) << 32n) | BigInt(below(2 ** 32));
}

const fixtures = requireElfFixtures();
const arena = new WebAssembly.Memory({ initial: 1, maximum: ARENA_PAGES, shared: true });
const emulator = { ...(await compileEmulator(fs.readFileSync(fixtures.emulator))), arena };
const created = Machine.create(emulator, 1 << 24);
assert.ok(created);
const machine: Machine = created;
const space = new Space(machine.size - PAGE, {
  rights: machine.rights,
  zero: (start, end) => machine.bytes.fill(0, start, end),
  grow: (end) => machine.grow(end)
});
space.layout(16 * PAGE, 32 * PAGE, 64 * PAGE, 0);
const BOTH = PROT.read | PROT.write;
const [code, pages] = [space.map(16 * PAGE) ?? 0, space.map(2 * PAGE) ?? 0];
assert.ok(code !== 0 && pages !== 0);
space.protect(code, 16 * PAGE, PROT.all);
machine.rights.set(machine.size / PAGE - 1, machine.size / PAGE, BOTH);
const host = { machine, space, scratch: undefined } as unknown as ElfHost;
/**
 * Where the programs' data is: the bytes at `data`, from the middle of one page to that of the
 * next, and those under `end`, that an access at its edge can reach. `rights` are of its pages.
 */
type Place = {
  readonly bytes: () => Uint8Array;
  readonly origin: number;
  readonly data: number;
  readonly end: number;
  readonly rights: Rights;
};
const EDGE_BYTES = 64;
/** All that an offset of 12 bits with a sign reaches from `data`: both pages, from half a page under it. */
const REACHED_BYTES = 2 * PAGE;
const OWN: Place = {
  bytes: () => machine.bytes,
  origin: 0,
  data: pages + PAGE / 2,
  end: machine.size,
  rights: machine.rights
};
/** Pages 1 and 2 of the window, which the process holds; the data goes from the one into the other. */
const SHARED: Place = {
  bytes: () => new Uint8Array(arena.buffer),
  origin: WINDOW,
  data: WINDOW + PAGE + PAGE / 2,
  end: WINDOW + 3 * PAGE,
  rights: machine.windowRights
};
/** What the two pages of the data may be: mostly what a program stores to, and every other kind. */
const KINDS = [BOTH, BOTH, BOTH, PROT.read, PROT.read, PROT.write, PROT.exec, PROT.read | PROT.exec, 0];

type Translators = { readonly plain: Jit; readonly merging: Jit };
/** One translator as a program has it, and one that takes every other chain as a sample, so that its units are merged. */
function translators(twoMemories?: boolean): Translators {
  const reach = twoMemories === undefined ? {} : { twoMemories };
  const [plain, merging] = [
    Jit.create(host, emulator.maxPages, reach),
    // Which also calls the emulator to multiply and add, as where the engine has no instruction for it.
    Jit.create(host, emulator.maxPages, { samplePeriod: 2, patience: 0, fused: false, ...reach })
  ];
  assert.ok(plain !== undefined && merging !== undefined);
  return { plain, merging };
}

type Outcome = {
  readonly exit: number;
  /** Of a fault, its address. */
  readonly fault: bigint;
  readonly state: Uint8Array;
  readonly vectors: Uint8Array;
  readonly data: Uint8Array;
  readonly edge: Uint8Array;
};

function outcome(place: Place, start: Uint8Array, memory: Uint8Array, run: () => number): Outcome {
  const [at, edge] = [place.data - place.origin - PAGE / 2, place.end - place.origin - EDGE_BYTES];
  machine.state.set(start.subarray(0, CPU_STATE.size));
  machine.vectors = VECTORS.allowed;
  machine.vectorState.set(start.subarray(CPU_STATE.size));
  place.bytes().set(memory, at);
  place.bytes().set(memory.subarray(0, EDGE_BYTES), edge);
  let exit: number = EXIT.budget;
  for (let slices = 0; exit === EXIT.budget && slices < 100; slices += 1) exit = run();
  return {
    exit,
    fault: exit === EXIT.fault ? machine.fault : 0n,
    state: machine.state.slice(),
    vectors: machine.vectorState.slice(),
    data: place.bytes().slice(at, at + REACHED_BYTES),
    edge: place.bytes().slice(edge, edge + EDGE_BYTES)
  };
}

/**
 * Runs `programs` random programs over the data at `place` both ways, and says how that went:
 * first with data they may read and write, and then once more, the code translated by now, with
 * pages that each may be of any kind.
 */
function compare(what: string, programs: number, place: Place, { plain, merging }: Translators): void {
  const exits = new Map<number, number>();
  const first = (place.data - place.origin - PAGE / 2) / PAGE;
  let words: number[] = [];
  let kinds: readonly [number, number] = [BOTH, BOTH];
  let refused = 0;
  for (let count = 0; count < programs * 2; count += 1) {
    const again = count % 2 === 1;
    if (!again) {
      words = program();
      words.forEach((word, index) => machine.view.setUint32(code + index * 4, word, true));
      // What `riscv_flush_icache` does for a program that wrote code.
      space.dropCode();
    }
    kinds = again ? [pick(KINDS), pick(KINDS)] : [BOTH, BOTH];
    kinds.forEach((kind, index) => place.rights.protect(first + index, first + index + 1, kind));
    const start = new Uint8Array(CPU_STATE.size + VECTOR_STATE.size);
    const fields = new DataView(start.buffer);
    for (let index = 1; index < 32; index += 1)
      fields.setBigUint64(CPU_STATE.x + index * 8, BigInt.asUintN(64, bits()), true);
    for (let index = 0; index < 32; index += 1) {
      const at = CPU_STATE.f + index * 8;
      if (below(4) === 0) fields.setBigUint64(at, BigInt.asUintN(64, bits()), true);
      else if (below(2) === 0) {
        // A single, sometimes any bits for one, and sometimes not boxed.
        if (below(4) === 0) fields.setUint32(at, below(2 ** 32), true);
        else fields.setFloat32(at, pick(SINGLES) * (below(2) === 0 ? 1 : next()), true);
        fields.setUint32(at + 4, below(8) === 0 ? 0 : 0xffff_ffff, true);
      } else fields.setFloat64(CPU_STATE.f + index * 8, pick(DOUBLES) * (below(2) === 0 ? 1 : next()), true);
    }
    fields.setBigUint64(CPU_STATE.x + DATA_REG * 8, BigInt(place.data), true);
    fields.setBigUint64(CPU_STATE.x + END_REG * 8, BigInt(place.end), true);
    fields.setBigUint64(CPU_STATE.pc, BigInt(code), true);
    // Most harts start as a program does, rounding to nearest even with no interest in the
    // flags. One in eight starts in another rounding mode, which the translator gives to the
    // interpreter, and one in three marked as a hart that looks at its flags.
    const mode = below(8) === 0 ? 1 + below(4) : 0;
    const precise = below(3) === 0 ? 1n << 32n : 0n;
    fields.setBigUint64(CPU_STATE.fcsr, BigInt(below(32) | (mode << 5)) | precise, true);
    if (vectorized) {
      const at = CPU_STATE.size + VECTOR_STATE.registers;
      for (let index = at; index < start.length; index += 8) {
        const kind = below(4);
        if (kind === 0) fields.setFloat64(index, pick(DOUBLES), true);
        else if (kind === 1) for (const half of [0, 4]) fields.setFloat32(index + half, pick(SINGLES), true);
        else fields.setBigUint64(index, BigInt.asUintN(64, bits()), true);
      }
      // No shape yet.
      fields.setBigUint64(CPU_STATE.size + 16, 1n << 63n, true);
    }
    const memory = Uint8Array.from({ length: REACHED_BYTES }, () => below(256));

    const expected = outcome(place, start, memory, () => machine.run(1 << 16));
    const jit = count % 4 < 2 ? plain : merging;
    const actual = outcome(place, start, memory, () => jit.run(1 << 16));
    const listing = (): string =>
      words
        .map((word, index) => `${(code + index * 4).toString(16)}: ${(word >>> 0).toString(16).padStart(8, "0")}`)
        .join("\n")
        .concat(`\nthe pages are ${kinds.join(" and ")}`);
    assert.equal(actual.exit, expected.exit, `program ${count} stopped for another reason\n${listing()}`);
    assert.equal(actual.fault, expected.fault, `program ${count} faulted elsewhere\n${listing()}`);
    if (!again) exits.set(expected.exit, (exits.get(expected.exit) ?? 0) + 1);
    else if (expected.exit === EXIT.fault) refused += 1;
    // A program that never ends is cut off after about as many instructions, not exactly as many.
    if (expected.exit === EXIT.budget) continue;
    for (let index = 0; index < CPU_STATE.size; index += 8) {
      const view = (state: Uint8Array): string => new DataView(state.buffer).getBigUint64(index, true).toString(16);
      const name =
        index < CPU_STATE.f
          ? `x${index / 8}`
          : index < CPU_STATE.pc
            ? `f${(index - CPU_STATE.f) / 8}`
            : index === CPU_STATE.pc
              ? "pc"
              : "fcsr";
      assert.equal(view(actual.state), view(expected.state), `program ${count}: ${name} differs\n${listing()}`);
    }
    for (let index = 0; index < VECTOR_STATE.size; index += 8) {
      const view = (state: Uint8Array): string => new DataView(state.buffer).getBigUint64(index, true).toString(16);
      const name = index < 32 ? ["vstart", "vl", "vtype", "vcsr"][index / 8] : `v${(index - 32) >> 4}`;
      assert.equal(view(actual.vectors), view(expected.vectors), `program ${count}: ${name} differs\n${listing()}`);
    }
    assert.deepEqual(actual.data, expected.data, `program ${count}: the memory differs\n${listing()}`);
    assert.deepEqual(actual.edge, expected.edge, `program ${count}: the end of the memory differs\n${listing()}`);
  }

  const units = plain.stats.units + merging.stats.units;
  const flushes = plain.stats.flushes + merging.stats.flushes;
  assert.ok(units >= programs / 2, `only ${units} units were translated`);
  // Programs with vectors branch less, so that one unit mostly has the whole loop.
  assert.ok(vectorized || merging.stats.merges > programs / 20, `only ${merging.stats.merges} merges`);
  assert.ok((exits.get(EXIT.ecall) ?? 0) > programs / 4, "too few programs ran to their end");
  assert.ok((exits.get(EXIT.fault) ?? 0) > 0, "no program faulted");
  assert.ok(refused > programs / 4, `only ${refused} programs met a page they may not use`);
  console.log(
    `the translator agrees with the interpreter on ${programs} random programs over ${what} ` +
      `(${exits.get(EXIT.ecall) ?? 0} ran to the end, ${exits.get(EXIT.fault) ?? 0} faulted, ` +
      `${exits.get(EXIT.budget) ?? 0} never ended; ${refused} faulted at protected pages; ${units} units, ${merging.stats.merges} merges, ${flushes} flushes)`
  );
}

compare("memory of their own", PROGRAMS, OWN, translators());

machine.windowRights.set(1, 3, BOTH | KIND.held);
space.noteShares();
compare("shared memory", SHARED_PROGRAMS, SHARED, translators(true));
compare("shared memory, through calls", SHARED_PROGRAMS, SHARED, translators(false));
// Own memory again, by code that could reach the other.
compare("memory of their own, holding shared pages", SHARED_PROGRAMS, OWN, translators(true));

vectorized = true;
compare("memory of their own, with vectors", PROGRAMS, OWN, translators());
compare("shared memory, with vectors", SHARED_PROGRAMS / 2, SHARED, translators(true));
vectorized = false;

// The fused operations on a product and an addend that nearly cancel, where all that is left is
// what a product rounded by itself would have lost, by the engine's instruction and by the call.
{
  const { plain, merging } = translators();
  const fused = [0x43, 0x47, 0x4b, 0x4f].map((op, index) => r((3 << 2) | 1, 2, 1, 7, 4 + index, op));
  [...fused, 0x73].forEach((word, index) => machine.view.setUint32(code + index * 4, word, true));
  space.invalidateCode();
  const start = new DataView(new ArrayBuffer(CPU_STATE.size));
  const run = (step: () => number): readonly bigint[] => {
    machine.state.set(new Uint8Array(start.buffer));
    machine.pc = code;
    let exit: number = EXIT.budget;
    while (exit === EXIT.budget) exit = step();
    assert.equal(exit, EXIT.ecall);
    const state = new DataView(machine.state.slice().buffer);
    return fused.map((_, index) => state.getBigUint64(CPU_STATE.f + (4 + index) * 8, true));
  };
  const number = (): number => (1 + next()) * 2 ** (below(60) - 30) * (below(2) === 0 ? 1 : -1);
  let differs = 0;
  for (let count = 0; count < FUSED_OPERANDS; count += 1) {
    const [x, y] = [number(), number()];
    const sign = below(2) === 0 ? 1 : -1;
    const z = below(8) === 0 ? pick(DOUBLES) : sign * x * y * (1 + (below(5) - 2) * 2 ** -52);
    [x, y, z].forEach((value, index) => start.setFloat64(CPU_STATE.f + (1 + index) * 8, value, true));
    const expected = run(() => machine.run(1 << 16));
    for (const jit of [plain, merging])
      assert.deepEqual(
        run(() => jit.run(1 << 16)),
        expected,
        `${x} * ${y} + ${z}`
      );
    start.setFloat64(0, x * y + z, true);
    if (start.getBigUint64(0, true) !== expected[0]) differs += 1;
    start.setBigUint64(0, 0n, true);
  }
  assert.ok(plain.stats.units > 0 && merging.stats.units > 0, "the fused operations were not translated");
  assert.ok(differs > FUSED_OPERANDS / 4, `only ${differs} results show that there is one rounding`);
  console.log(`the fused operations round once (${FUSED_OPERANDS} operands, ${differs} of which two roundings change)`);
}

// Every floating-point operation of two operands on all pairs of edge values, each with its own
// flags, for a hart that looks at them and for one that does not.
{
  const { plain, merging } = translators();
  const wides = [0, 1] as const;
  /** Operations that leave a float, and those that leave an integer. */
  const floats = wides.flatMap((wide) => [
    ...[0x00, 0x04, 0x08, 0x0c].map((f7) => [f7 | wide, 2, 7] as const),
    [0x2c | wide, 0, 7] as const,
    ...[0, 1, 2, 3].map((f3) => [0x14 | wide, 2, f3] as const),
    ...[0, 1, 2].map((f3) => [0x10 | wide, 2, f3] as const),
    [0x20 | wide, 1 - wide, 7] as const,
    ...[0, 1, 2, 3].map((mode) => [0x20 | wide, 4, mode] as const)
  ]);
  const integers = wides.flatMap((wide) => [
    ...[0, 1, 2, 4, 5].map((f3) => [0x50 | wide, 2, f3] as const),
    ...[0, 1, 2, 3].flatMap((to) => [0, 1, 2, 3, 4].map((mode) => [0x60 | wide, to, mode] as const))
  ]);
  const clear = i(1, 0, 5, 0, 0x73);
  const flagsTo = (x: number): number => i(1, 0, 2, x, 0x73);
  const fused = [0x43, 0x47, 0x4b, 0x4f].flatMap((op) => wides.map((wide) => r((2 << 2) | wide, 1, 1, 7, 3, op)));
  const words = (looks: boolean): number[] => {
    const all: number[] = [];
    let at = 0;
    const keep = (word: number, integer: boolean): void => {
      all.push(...(looks ? [clear] : []), word, ...(looks ? [flagsTo(11)] : []));
      all.push(s(at, integer ? 10 : 3, DATA_REG, 3, integer ? 0x23 : 0x27));
      if (looks) all.push(s(at + 8, 11, DATA_REG, 3, 0x23));
      at += 16;
    };
    for (const [f7, second, f3] of floats) keep(r(f7, second, 1, f3, 3, 0x53), false);
    for (const word of fused) keep(word, false);
    // Of the operand's own bits as an integer, too.
    for (const wide of wides) for (const from of [0, 1, 2, 3]) keep(r(0x68 | wide, from, 12, 7, 3, 0x53), false);
    for (const [f7, second, f3] of integers) keep(r(f7, second, 1, f3, 10, 0x53), true);
    assert.ok(at <= 2048);
    return [...all, 0x73];
  };
  const view = new DataView(new ArrayBuffer(8));
  const double = (value: number): bigint => (view.setFloat64(0, value), view.getBigUint64(0));
  const single = (value: number): bigint => (
    view.setFloat32(0, value),
    0xffff_ffff_0000_0000n | BigInt(view.getUint32(0))
  );
  const around = [
    0,
    1,
    0.5,
    1.5,
    2.5,
    3,
    0.1,
    2 ** 24 + 1,
    2 ** 31,
    2 ** 32,
    2 ** 53 + 2,
    2 ** 63,
    2 ** 64,
    2 ** 52 - 0.5
  ]
    .concat([
      2 ** 31 - 1,
      2 ** 31 - 0.5,
      2 ** 32 - 1,
      2 ** 32 - 0.5,
      2 ** 63 - 1024,
      2 ** 64 - 2048,
      2 ** -1022,
      2 ** -1074
    ])
    .concat([
      2 ** -540,
      2 ** -126,
      2 ** -149,
      2 ** -75,
      2 ** 1023,
      1.7976931348623157e308,
      2 ** 127,
      3.4028234663852886e38
    ])
    .concat([Number.POSITIVE_INFINITY, 1 - 2 ** -53, 1 + 2 ** -52, 1 - 2 ** -24, 1 + 2 ** -23]);
  const values = [...around, ...around.map((value) => -value)].flatMap((value) => [double(value), single(value)]);
  // Quiet and signaling NaNs, and what is no single.
  values.push(0x7ff8_0000_0000_0000n, 0x7ff0_0000_0000_0001n, 0xfff8_0000_0000_1234n);
  values.push(0xffff_ffff_7fc0_0000n, 0xffff_ffff_7f80_0001n, 0xffff_ffff_ffc0_1234n, 0x0000_0000_3f80_0000n);
  let compared = 0;
  for (const looks of [true, false]) {
    const program = words(looks);
    program.forEach((word, index) => machine.view.setUint32(code + index * 4, word, true));
    space.invalidateCode();
    const start = new DataView(new ArrayBuffer(CPU_STATE.size));
    start.setBigUint64(CPU_STATE.x + DATA_REG * 8, BigInt(pages), true);
    start.setBigUint64(CPU_STATE.fcsr, looks ? 1n << 32n : 0n, true);
    const run = (step: () => number): Uint8Array => {
      machine.state.set(new Uint8Array(start.buffer));
      machine.pc = code;
      let exit: number = EXIT.budget;
      while (exit === EXIT.budget) exit = step();
      assert.equal(exit, EXIT.ecall);
      return machine.bytes.slice(pages, pages + 2048);
    };
    space.protect(pages, PAGE, BOTH);
    for (const x of values)
      for (const y of values) {
        start.setBigUint64(CPU_STATE.f + 8, x, true);
        start.setBigUint64(CPU_STATE.f + 16, y, true);
        start.setBigUint64(CPU_STATE.x + 12 * 8, x ^ (y >> 7n), true);
        const expected = run(() => machine.run(1 << 16));
        for (const jit of [plain, merging]) {
          const actual = run(() => jit.run(1 << 16));
          if (Buffer.compare(actual, expected) === 0) continue;
          const at = actual.findIndex((byte, index) => byte !== expected[index]) >> 3;
          const [is, wanted] = [actual, expected].map((bytes) => new DataView(bytes.buffer).getBigUint64(at * 8, true));
          assert.fail(
            `word ${at} of ${x.toString(16)} and ${y.toString(16)}: ${is?.toString(16)}, not ${wanted?.toString(16)}`
          );
        }
        compared += 1;
      }
  }
  assert.ok(plain.stats.units > 1 && merging.stats.units > 1, "the operations were not translated");
  console.log(`floating point and its flags agree on ${compared} pairs of edge values`);
}

// A page that may no longer be run: the code translated from it is not run either, and it and
// an instruction that goes on into such a page fault where the fetch does.
{
  const { plain } = translators();
  const add = 0x0015_0513; // addi a0, a0, 1
  const last = code + PAGE - 2;
  for (let at = code; at < last - 2; at += 4) machine.view.setUint32(at, add, true);
  machine.view.setUint16(last - 2, 0x0001, true); // c.nop
  machine.view.setUint32(last, add, true);
  space.invalidateCode();
  const run = (jit: boolean): readonly [exit: number, pc: number, fault: bigint] => {
    machine.pc = code;
    let exit: number = EXIT.budget;
    while (exit === EXIT.budget) exit = jit ? plain.run(1 << 16) : machine.run(1 << 16);
    return [exit, machine.pc, machine.fault];
  };
  for (const [prot, at, fault] of [
    [PROT.read, last, code + PAGE],
    [PROT.exec, code + 2 * PAGE, code + 2 * PAGE]
  ] as const) {
    machine.view.setUint32(code + PAGE + 2, add, true);
    for (let next = code + PAGE + 2; next < code + 2 * PAGE - 2; next += 4) machine.view.setUint32(next, add, true);
    machine.view.setUint16(code + 2 * PAGE - 2, 0x0001, true);
    space.protect(code + PAGE, PAGE, prot);
    space.protect(code + 2 * PAGE, PAGE, PROT.read);
    for (let times = 0; times < 100; times += 1) {
      assert.deepEqual(run(true), [EXIT.fault, at, BigInt(fault)]);
      assert.deepEqual(run(false), [EXIT.fault, at, BigInt(fault)]);
    }
  }
  space.protect(code, PAGE, PROT.read | PROT.write);
  assert.deepEqual(run(true), [EXIT.fault, code, BigInt(code)]);
  console.log("code is run only where the program may run it");
}

// Of what was translated only what changed is lost, and code that changes all the time is not
// translated again each time.
{
  const { plain: jit } = translators();
  const { stats } = jit;
  space.protect(code, 4 * PAGE, PROT.read | PROT.write | PROT.exec);
  // Nothing that is an instruction after any of them.
  machine.bytes.fill(0, code, code + 4 * PAGE);
  space.dropCode();
  // Three functions, two of them on one page: each gives its number.
  const functions = [code, code + 256, code + PAGE] as const;
  const write = (at: number, number: number): void => {
    machine.view.setUint32(at, (number << 20) | 0x513, true); // li a0, number
    machine.view.setUint32(at + 4, 0x73, true); // ecall
    space.changing(at, at + 8);
  };
  const run = (at: number): number => {
    machine.pc = at;
    const exit = jit.run(1 << 16);
    assert.equal(exit, EXIT.ecall);
    return machine.uint(10);
  };
  const warm = (numbers: readonly number[], turns = 300): void => {
    for (let turn = 0; turn < turns; turn += 1)
      functions.forEach((at, index) => assert.equal(run(at), numbers[index], `turn ${turn} of function ${index}`));
  };
  const since = (work: () => void): { units: number; dropped: number; flushes: number } => {
    const { units, dropped, flushes } = stats;
    work();
    return { units: stats.units - units, dropped: stats.dropped - dropped, flushes: stats.flushes - flushes };
  };
  functions.forEach((at, index) => write(at, index + 1));
  assert.equal(since(() => warm([1, 2, 3])).units, 3);

  const change = since(() => {
    write(functions[1], 20);
    warm([1, 20, 3]);
  });
  assert.deepEqual(change, { units: 1, dropped: 1, flushes: 0 }, "only what changed is translated again");

  const same = since(() => {
    write(functions[0], 1);
    write(code + 512, 9);
    space.invalidateCode();
    warm([1, 20, 3]);
    machine.view.setUint32(code + 1024, 1, true);
    for (let count = 0; count < 1000; count += 1) space.invalidateCode();
    warm([1, 20, 3]);
  });
  assert.deepEqual(same, { units: 0, dropped: 0, flushes: 0 }, "code that is as it was stays translated");

  // Written and run by turns, as programs do that never have both at once.
  const turned = since(() => {
    for (let turn = 0; turn < 5; turn += 1) {
      space.protect(code, PAGE, PROT.read | PROT.write);
      machine.pc = code;
      assert.equal(jit.run(1 << 16), EXIT.fault, "a page that is being written is not run");
      assert.equal(run(functions[2]), 3);
      write(code + 1024 + turn * 8, turn);
      space.protect(code, PAGE, PROT.read | PROT.exec);
      warm([1, 20, 3]);
    }
  });
  assert.deepEqual(turned, { units: 0, dropped: 0, flushes: 0 }, "what was translated is there again");
  space.protect(code, PAGE, PROT.read | PROT.write);
  assert.equal(run(functions[2]), 3);
  write(functions[0], 10);
  space.protect(code, PAGE, PROT.read | PROT.exec);
  warm([10, 20, 3]);

  // More changes than are remembered one by one, the one that matters first.
  space.protect(code, PAGE, PROT.read | PROT.write | PROT.exec);
  write(functions[1], 21);
  for (let count = 0; count < 1000; count += 1) space.changing(functions[2], functions[2] + 4);
  warm([10, 21, 3]);

  // fence.i is for this hart alone: nobody is told of the write.
  machine.view.setUint32(functions[2], (30 << 20) | 0x513, true);
  machine.view.setUint32(code + 2048, 0x0000_100f, true);
  machine.view.setUint32(code + 2052, 0x73, true);
  run(code + 2048);
  warm([10, 21, 30]);

  // A unit that begins on a page that stays as it is, and goes on to one that changes.
  const across = code + 6 * PAGE - 4;
  machine.view.setUint32(across, (1 << 20) | 0x593, true);
  write(across + 4, 40);
  const warmAcross = (number: number): void => {
    for (let turn = 0; turn < 300; turn += 1) assert.equal(run(across), number);
  };
  assert.equal(since(() => warmAcross(40)).units, 1);
  const rest = since(() => {
    write(across + 4, 41);
    warmAcross(41);
  });
  assert.deepEqual(rest, { units: 1, dropped: 1, flushes: 0 }, "a unit whose second page changed is translated again");

  const patched = since(() => {
    for (let count = 0; count < 400; count += 1) {
      write(functions[2], count);
      for (let turn = 0; turn < 300; turn += 1) assert.equal(run(functions[2]), count);
    }
  });
  assert.ok(patched.units < 40, `code changed 400 times was translated ${patched.units} times`);
  const settled = since(() => warm([10, 21, 399], 256 * 66));
  // There was one before the changes, and is one again.
  assert.equal(settled.units, patched.dropped - patched.units, "code that changes no more is translated in the end");
  console.log(`of translations only what changed is lost (400 changes of one place: ${patched.units} translations)`);
}
