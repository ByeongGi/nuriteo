/**
 * The translator (src/elf/jit.ts) against the interpreter it stands in for: random programs run
 * both ways from the same registers and memory, and must leave the same registers and memory
 * and stop for the same reason.
 *
 * A program is a loop around random instructions, so that it gets hot and is translated while
 * it runs: integer and M arithmetic on edge values, loads and stores, double-precision
 * arithmetic, forward branches, a call through a register, instructions only the interpreter
 * has, and in a late round now and then an access at the edges of the address space, which
 * faults or just does not. Every program is written over the last one,
 * which the translator must be told about.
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
import { CPU_STATE, EXIT, Machine } from "../src/elf/machine.ts";
import { PAGE, Space } from "../src/elf/space.ts";
import { WINDOW, WINDOW_SIZE } from "../src/elf/window.ts";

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

const next = random(0x5eed);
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

/** One or more instructions; `room` is how many may follow them in the program. */
function instructions(room: number): number[] {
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
        // Only the interpreter has these: single precision, a dynamic rounding mode, a class, a fused multiply.
        r(0x00, reg(), reg(), 0, reg(), 0x53),
        r(0x61, below(4), reg(), pick([0, 2, 7]), target(), 0x53),
        r(0x71, 0, reg(), 1, target(), 0x53),
        r((reg() << 2) | 1, reg(), reg(), 0, reg(), 0x43)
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

function program(): number[] {
  const body: number[] = [];
  while (body.length < LENGTH) body.push(...instructions(LENGTH - body.length - 2));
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
  5e-324,
  2 ** 63,
  -(2 ** 63),
  4294967296.5,
  -1.5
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
const space = new Space(machine.size - PAGE, (start, end) => machine.bytes.fill(0, start, end));
space.layout(16 * PAGE, 32 * PAGE, 64 * PAGE, 0);
const [code, data] = [space.map(16 * PAGE) ?? 0, space.map(DATA_BYTES) ?? 0];
assert.ok(code !== 0 && data !== 0);
const host = { machine, space, scratch: undefined } as unknown as ElfHost;
/** Where the programs' data is: the bytes at `data`, and those under `end`, that an access at its edge can reach. */
type Place = { readonly bytes: () => Uint8Array; readonly origin: number; readonly data: number; readonly end: number };
const EDGE_BYTES = 64;
const OWN: Place = { bytes: () => machine.bytes, origin: 0, data, end: machine.size };
/** Pages 1 and 2 of the window, which the process holds; the data goes from the one into the other. */
const SHARED: Place = {
  bytes: () => new Uint8Array(arena.buffer),
  origin: WINDOW,
  data: WINDOW + PAGE + PAGE / 2,
  end: WINDOW + 3 * PAGE
};

type Translators = { readonly plain: Jit; readonly merging: Jit };
/** One translator as a program has it, and one that takes every other chain as a sample, so that its units are merged. */
function translators(twoMemories?: boolean): Translators {
  const reach = twoMemories === undefined ? {} : { twoMemories };
  const [plain, merging] = [
    Jit.create(host, emulator.maxPages, reach),
    Jit.create(host, emulator.maxPages, { samplePeriod: 2, patience: 0, ...reach })
  ];
  assert.ok(plain !== undefined && merging !== undefined);
  return { plain, merging };
}

type Outcome = {
  readonly exit: number;
  readonly state: Uint8Array;
  readonly data: Uint8Array;
  readonly edge: Uint8Array;
};

function outcome(place: Place, start: Uint8Array, memory: Uint8Array, run: () => number): Outcome {
  const [at, edge] = [place.data - place.origin, place.end - place.origin - EDGE_BYTES];
  machine.state.set(start);
  place.bytes().set(memory, at);
  place.bytes().set(memory.subarray(0, EDGE_BYTES), edge);
  let exit: number = EXIT.budget;
  for (let slices = 0; exit === EXIT.budget && slices < 100; slices += 1) exit = run();
  return {
    exit,
    state: machine.state.slice(),
    data: place.bytes().slice(at, at + DATA_BYTES),
    edge: place.bytes().slice(edge, edge + EDGE_BYTES)
  };
}

/** Runs `programs` random programs over the data at `place` both ways, and says how that went. */
function compare(what: string, programs: number, place: Place, { plain, merging }: Translators): void {
  const exits = new Map<number, number>();
  for (let count = 0; count < programs; count += 1) {
    const words = program();
    words.forEach((word, index) => machine.view.setUint32(code + index * 4, word, true));
    // What `riscv_flush_icache` does for a program that wrote code.
    space.invalidateCode();
    const start = new Uint8Array(CPU_STATE.size);
    const fields = new DataView(start.buffer);
    for (let index = 1; index < 32; index += 1)
      fields.setBigUint64(CPU_STATE.x + index * 8, BigInt.asUintN(64, bits()), true);
    for (let index = 0; index < 32; index += 1) {
      if (below(4) === 0) fields.setBigUint64(CPU_STATE.f + index * 8, BigInt.asUintN(64, bits()), true);
      else fields.setFloat64(CPU_STATE.f + index * 8, pick(DOUBLES) * (below(2) === 0 ? 1 : next()), true);
    }
    fields.setBigUint64(CPU_STATE.x + DATA_REG * 8, BigInt(place.data), true);
    fields.setBigUint64(CPU_STATE.x + END_REG * 8, BigInt(place.end), true);
    fields.setBigUint64(CPU_STATE.pc, BigInt(code), true);
    // Most harts start as a program does, rounding to nearest even with no interest in the
    // flags, and run translated code. One in eight starts in another rounding mode and one in
    // eight marked as a hart that looks at its flags: the translator gives those to the interpreter.
    const mode = below(8) === 0 ? 1 + below(4) : 0;
    const precise = below(8) === 0 ? 1n << 32n : 0n;
    fields.setBigUint64(CPU_STATE.fcsr, BigInt(below(32) | (mode << 5)) | precise, true);
    const memory = Uint8Array.from({ length: DATA_BYTES }, () => below(256));

    const expected = outcome(place, start, memory, () => machine.run(1 << 16));
    const jit = count % 2 === 0 ? plain : merging;
    const actual = outcome(place, start, memory, () => jit.run(1 << 16));
    const listing = (): string =>
      words
        .map((word, index) => `${(code + index * 4).toString(16)}: ${(word >>> 0).toString(16).padStart(8, "0")}`)
        .join("\n");
    assert.equal(actual.exit, expected.exit, `program ${count} stopped for another reason\n${listing()}`);
    exits.set(expected.exit, (exits.get(expected.exit) ?? 0) + 1);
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
    assert.deepEqual(actual.data, expected.data, `program ${count}: the memory differs\n${listing()}`);
    assert.deepEqual(actual.edge, expected.edge, `program ${count}: the end of the memory differs\n${listing()}`);
  }

  const units = plain.stats.units + merging.stats.units;
  const flushes = plain.stats.flushes + merging.stats.flushes;
  assert.ok(units >= programs / 2, `only ${units} units were translated`);
  assert.ok(merging.stats.merges > programs / 20, `only ${merging.stats.merges} merges`);
  assert.ok((exits.get(EXIT.ecall) ?? 0) > programs / 4, "too few programs ran to their end");
  assert.ok((exits.get(EXIT.fault) ?? 0) > 0, "no program faulted");
  console.log(
    `the translator agrees with the interpreter on ${programs} random programs over ${what} ` +
      `(${exits.get(EXIT.ecall) ?? 0} ran to the end, ${exits.get(EXIT.fault) ?? 0} faulted, ` +
      `${exits.get(EXIT.budget) ?? 0} never ended; ${units} units, ${merging.stats.merges} merges, ${flushes} flushes)`
  );
}

compare("memory of their own", PROGRAMS, OWN, translators());

const held = space.map(WINDOW_SIZE / PAGE / 8) ?? 0;
assert.ok(held !== 0);
machine.bytes[held] = 0b0110;
assert.equal(space.adoptHeld(held), held);
machine.share(held);
compare("shared memory", SHARED_PROGRAMS, SHARED, translators(true));
compare("shared memory, through calls", SHARED_PROGRAMS, SHARED, translators(false));
// Own memory again, by code that could reach the other.
compare("memory of their own, holding shared pages", SHARED_PROGRAMS, OWN, translators(true));
