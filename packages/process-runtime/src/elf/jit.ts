/**
 * A translator from riscv64 code to WebAssembly, for the code a program spends its time in.
 *
 * The interpreter (crates/rv64-emu) decodes every instruction every time. Here a region of the
 * program is decoded once into one wasm function: the registers are locals, a branch is a wasm
 * branch, and a load is a look at what the program may do with the page and a load. An instruction this file has no translation
 * for leaves the function, the interpreter runs that one, and the function is entered again
 * after it; so anything the interpreter runs, a translated program runs too, and gives the
 * same result.
 *
 * - A unit is the basic blocks reachable from one address by direct branches, within a window
 *   around it. Each block is an entry: the function takes the index of the block to start at.
 *   A branch's target is taken in only when the program was seen to jump there some times: most
 *   code runs once or never, and translating it costs more than interpreting it.
 * - A jump whose target is not in the unit (a call, a return, a jump through a register) looks
 *   the target up in a table in the memory and, when another unit has it, tail-calls that
 *   unit. Otherwise it returns to `run`, which enters the target in the table or interprets.
 * - The interpreter looks its jumps up in the same table, to hand over to translated code, and
 *   counts the visits to the addresses it does not find: one visited often is translated.
 * - Code that stays in its unit runs about as the machine would run it; a chain stores every
 *   register and loads it again. So one chain in some thousands is a sample of which unit went
 *   to which, and units that chain to each other often are made one unit (`#sample`, `#merge`),
 *   inside which a call is a branch.
 * - The engine compiles a function quickly and badly at first, and well only after it ran a
 *   while. A merged unit takes the place of its parts once it is compiled well, which the time
 *   its idle loop takes tells (`#spin`, `#ask`).
 * - Translated code is assumed not to change. The address space notes changes to the pages code
 *   was translated from (`Space.codeChanges`). A unit keeps the bytes it was made from, and one
 *   on such a page is dropped when they are others now: a program that makes code puts new
 *   functions next to those it has, and lets go of writing to a page and takes it up again
 *   without a change. Code that changes time and again is left to the interpreter (`Churn`).
 */
import { ARENA_PAGES } from "../../../browser-host/src/kernel/cpu-emulator.ts";
import { EXIT } from "./machine.ts";
import type { ElfHost } from "./host.ts";
import type { Helper, Machine } from "./machine.ts";
import { RIGHT } from "./rights.ts";
import type { Tables } from "./rights.ts";
import { PAGE } from "./space.ts";
import type { Space } from "./space.ts";
import { isVector, isVectorAccess, Vectors } from "./vector.ts";
import { WINDOW, WINDOW_SIZE } from "./window.ts";

/**
 * How a unit reaches the memory processes share (elf/window.ts): not at all, in a process that
 * holds none; as a second memory of its own; or, on an engine that has one memory to a module,
 * through functions of the emulator.
 */
type Reach = "none" | "memory" | "calls";
/** Those functions, by their index in the unit's module. */
const FAR = { can: 0, load: 1, store: 2 } as const;
const FAR_COUNT = 3;
/** The index of the shared memory in a unit's module, and the bit of an access's alignment that says an index follows. */
const ARENA = 1;
const INDEXED = 0x40;

/** Why a unit returned: to be dispatched again at `pc`, at an `ecall`, or for the interpreter to run the instruction at `pc`. */
const LEFT = { interpret: 0, ecall: 1, chain: 2, dispatch: 3, sample: 8 } as const;

/** Offsets in the `Cpu` struct of crates/rv64-emu/src/lib.rs. */
const CPU = { x: 0, f: 256, pc: 512, fcsr: 520, reservation: 536, executed: 544, reserved: 552 } as const;
const PAGE_BITS = Math.log2(PAGE);
/** All bits of an address but those that number its page in the 4 GiB a process's own space may have. */
const IN_PAGE = ~0xffff_f000n;

/** How far from its seed a unit may reach, and how much it may hold. */
const WINDOW_BEFORE = 8 * 1024;
const WINDOW_AFTER = 24 * 1024;
const MAX_BLOCKS = 400;
const MAX_INSTRUCTIONS = MAX_BLOCKS * 10;
const MAX_BLOCK_LENGTH = 200;
/**
 * Times the interpreter must reach an address before the code around it is translated.
 * Translating a block costs what interpreting it some hundreds of times does.
 */
const HOT = 256;
/**
 * A program of wide code, such as a compiler in Java, is at many places some hundreds of times
 * and at few for long. The engine optimises every unit that runs for a while, on threads of its
 * own, which then costs more than it gives. So with each so many units translated, twice, it
 * takes `COOLER` times the visits to have another, or to have two made one.
 */
const WIDE = 500;
const COOLER = 4;
/** Jumps to a branch's target, by the same counts, for a unit to take the target in: the rest is left to become hot itself. */
const WARM = 8;
/** Units before everything is dropped and translation starts over. */
const MAX_UNITS = 4000;
/** The most instructions asked of one call into translated code or the interpreter. */
const MAX_FUEL = 0x3fff_ffff;
/** And asked of the interpreter at once while the hart does not round to nearest even. */
const ROUNDING_FUEL = 1024;
/**
 * The lookup table translated code chains through: entries of a pc, a table index and a block
 * index. An address is entered when a chain misses it, over whatever shared its slot, so the
 * table holds the targets the program jumps to now.
 */
const CACHE_SLOTS = 1 << 15;
const CACHE_BYTES = CACHE_SLOTS * 16;
/** After the table, the interpreter's count of visits for each slot, and the countdown to the next sample. */
const COUNTDOWN = CACHE_BYTES + CACHE_SLOTS * 2;
/** And how many turns the idle loop of a unit takes (see `Jit.#spin`). */
const SPIN = COUNTDOWN + 4;
const SCRATCH_BYTES = COUNTDOWN + 8;
/**
 * A chain from one unit to another stores the registers and loads them again, which code that
 * stays in its unit does not. One chain in this many returns to `run` as a sample of who chains
 * to whom, and two units are made one when the samples between them say that the chains cost
 * more than the translation: one sample for every so many blocks of the two.
 */
const SAMPLE_PERIOD = 4096;
const BLOCKS_PER_SAMPLE = 8;
/** Samples between two units for one to be taken along when the other is merged. */
const NEAR_SAMPLES = 2;
/** A unit this large is slow to compile well, and runs slowly until it is. */
const MAX_MERGED_BLOCKS = 600;
/** Past that, up to this many, for `LARGE_SAMPLES` times the samples: only a program that runs long comes to it. */
const LARGE_MERGED_BLOCKS = 2000;
const LARGE_SAMPLES = 4;
/**
 * The engine first compiles a function quickly and badly, and well only once it has run for a
 * while; the well compiled one is some times faster. A merged unit would send code that runs
 * well compiled back to badly compiled, so it is made, run idle until the engine takes it for
 * hot, and put in the place of its parts when its idle loop has become fast, or after a while.
 */
const PROBE_TURNS = 32768;
/** A turn of the outer idle loop counts for the size of the function with the engine, which wants about this many bytes. */
const WARM_BYTES = 16_000_000;
const PROBE_INTERVAL_MS = 2;
/**
 * A loop compiled well takes a fifth of the time or less. Which kind of core runs it changes as
 * much, so a loop is only ever compared with another one run right before it.
 */
const FAST = 0.5;
const AS_FAST = 1.7;
const PATIENCE_MS = 50;
const PATIENCE_MS_PER_BLOCK = 1;
/** An entry no unit has as a block: its idle loop. */
const IDLE = 0x7fff_ffff;

const I32 = 0x7f;
const I64 = 0x7e;
const F32 = 0x7d;
const F64 = 0x7c;
const VOID = 0x40;

/** The types of the emulator's functions for floating point: what they take and give. */
const HELPERS: Readonly<Record<Helper, readonly [takes: readonly number[], gives: number]>> = {
  fused: [[F64, F64, F64], F64],
  fusedFlags: [[F64, F64, F64], I32],
  fusedSingle: [[F32, F32, F32], F32],
  fusedSingleFlags: [[F32, F32, F32], I32],
  flags: [[I32, F64, F64, F64], I32],
  flagsSingle: [[I32, F32, F32, F32], I32],
  flagsToInteger: [[F64, I32, I32], I32],
  flagsOfInteger: [[I64, I32, I32], I32],
  compute: [[I32, I32], I32],
  vectorMemory: [[I32, I32], I32]
};
/** `Operation` of crates/rv64-emu/src/quick.rs. */
const OPERATION = { add: 0, subtract: 1, multiply: 2, divide: 3, root: 4, quiet: 5, ordered: 6, convert: 7 } as const;

/** Locals of a unit's function, after its parameters `cpu`, `entry` and `fuel`. */
const L = {
  cpu: 0,
  entry: 1,
  fuel: 2,
  /** `x1` is local 3. */
  x: 2,
  addr: 34,
  t1: 35,
  t2: 36,
  t3: 37,
  t4: 38,
  pc: 39,
  code: 40,
  count: 41,
  wa: 42,
  wb: 43,
  slot: 44,
  fa: 45,
  /** And from here those a unit asks for: float registers, and the groups of accesses (`Unit.#more`). */
  more: 46
} as const;

/** Bytes of a module being written. */
class Bytes {
  #buffer = new Uint8Array(1024);
  length = 0;

  #room(count: number): void {
    if (this.length + count <= this.#buffer.length) return;
    const grown = new Uint8Array(Math.max(this.#buffer.length * 2, this.length + count));
    grown.set(this.#buffer.subarray(0, this.length));
    this.#buffer = grown;
  }

  byte(...values: number[]): this {
    this.#room(values.length);
    for (const value of values) this.#buffer[this.length++] = value;
    return this;
  }

  u32(value: number): this {
    this.#room(5);
    let left = value >>> 0;
    do {
      const low = left & 0x7f;
      left >>>= 7;
      this.#buffer[this.length++] = left === 0 ? low : low | 0x80;
    } while (left !== 0);
    return this;
  }

  /** A signed LEB128 number: any 64-bit one as a bigint, or an integer a number holds exactly. */
  signed(value: bigint | number): this {
    this.#room(10);
    if (typeof value === "number") {
      for (let left = value; ;) {
        const rest = Math.floor(left / 128);
        const low = left - rest * 128;
        const done = (rest === 0 && (low & 0x40) === 0) || (rest === -1 && (low & 0x40) !== 0);
        this.#buffer[this.length++] = done ? low : low | 0x80;
        if (done) return this;
        left = rest;
      }
    }
    for (let left = BigInt.asIntN(64, value); ;) {
      const low = Number(left & 0x7fn);
      left >>= 7n;
      const done = (left === 0n && (low & 0x40) === 0) || (left === -1n && (low & 0x40) !== 0);
      this.#buffer[this.length++] = done ? low : low | 0x80;
      if (done) return this;
    }
  }

  name(text: string): this {
    this.u32(text.length);
    for (let index = 0; index < text.length; index += 1) this.byte(text.charCodeAt(index));
    return this;
  }

  append(other: Bytes): this {
    this.#room(other.length);
    this.#buffer.set(other.#buffer.subarray(0, other.length), this.length);
    this.length += other.length;
    return this;
  }

  section(id: number, body: Bytes): this {
    return this.byte(id).u32(body.length).append(body);
  }

  /** What was written, as a buffer of its own. */
  take(): Uint8Array<ArrayBuffer> {
    return this.#buffer.slice(0, this.length);
  }
}

type Instruction = {
  readonly pc: number;
  /** As the decoder has it, and the bytes it was. */
  readonly insn: number;
  readonly raw: number;
  readonly length: number;
  readonly kind: Kind;
};
type Block = { readonly start: number; readonly instructions: Instruction[]; end: number };

const opcode = (insn: number): number => insn & 0x7f;
const rd = (insn: number): number => (insn >>> 7) & 31;
const rs1 = (insn: number): number => (insn >>> 15) & 31;
const rs2 = (insn: number): number => (insn >>> 20) & 31;
const f3 = (insn: number): number => (insn >>> 12) & 7;
const f7 = (insn: number): number => insn >>> 25;
const immI = (insn: number): number => insn >> 20;
const immS = (insn: number): number => ((insn >> 25) << 5) | ((insn >>> 7) & 31);
const immB = (insn: number): number =>
  ((insn >> 31) << 12) | (((insn >>> 7) & 1) << 11) | (((insn >>> 25) & 0x3f) << 5) | (((insn >>> 8) & 0xf) << 1);
const immJ = (insn: number): number =>
  ((insn >> 31) << 20) | (insn & 0xf_f000) | (((insn >>> 20) & 1) << 11) | (((insn >>> 21) & 0x3ff) << 1);

type Kind = "plain" | "branch" | "jal" | "jalr" | "ecall" | "interpret";

/** The registers of the other kinds an instruction the emulator runs reads and writes, and whether it raises exception flags. */
type Touches = {
  readonly x?: readonly number[];
  readonly f?: readonly number[];
  readonly setsX?: number;
  readonly setsF?: number;
  readonly flags?: boolean;
};

/** The code of one unit: the function's body, written block by block. */
export class Unit {
  readonly code = new Bytes();
  /** Open `if`s around the instruction being written, inside its block. */
  depth = 0;
  /** The block being written, and how many there are. */
  index = 0;
  count = 0;
  readonly starts: ReadonlyMap<number, number>;
  readonly base: number;
  touched = 0;
  written = 0;
  /** The same of the float registers, whose local each gets when the unit first has one. */
  floats = 0;
  floatsWritten = 0;
  readonly #float: number[] = [];
  /**
   * The same of singles, of those registers that hold one in this block: as an f32, and not in
   * the register's own local. `#narrow` has a bit for each such register whose f32 local is good,
   * and `#stale` for each whose own local is not until `settle`.
   */
  readonly #short: number[] = [];
  #narrow = 0;
  #stale = 0;
  readonly #near: number[] = [];
  /** The emulator's functions the unit calls, in the order of their indices. */
  readonly helpers: Helper[] = [];
  /** Whether the hart looks at its exception flags, and the local they are in when the unit has to do with them. */
  readonly precise: boolean;
  flags: number | undefined;
  #result: number | undefined;
  /** The types of the locals from `L.more` on. */
  readonly more: number[] = [];
  readonly reach: Reach;
  /** Where the rights of the process's own pages and of the window's are in the memory. */
  readonly tables: Machine["tables"];
  /** The access of the instruction being written, when it is one. */
  here: Access | undefined;

  /** Whether the engine's `relaxed_madd` rounds once. */
  readonly #ownFused: boolean;
  readonly vectors = new Vectors(this);

  constructor(
    starts: ReadonlyMap<number, number>,
    machine: Machine,
    reach: Reach,
    ownFused: boolean,
    precise: boolean
  ) {
    this.precise = precise;
    this.#ownFused = ownFused;
    this.starts = starts;
    this.base = machine.base;
    this.reach = reach;
    this.tables = machine.tables;
    // And the idle loop's.
    this.count = starts.size + 1;
  }

  op(...values: number[]): this {
    this.code.byte(...values);
    return this;
  }

  get(local: number): this {
    this.code.byte(0x20).u32(local);
    return this;
  }

  set(local: number): this {
    this.code.byte(0x21).u32(local);
    return this;
  }

  tee(local: number): this {
    this.code.byte(0x22).u32(local);
    return this;
  }

  const64(value: bigint | number): this {
    this.code.byte(0x42).signed(value);
    return this;
  }

  const32(value: number): this {
    this.code.byte(0x41).signed(value | 0);
    return this;
  }

  /** Pushes a double. */
  constant(value: number): this {
    return this.op(0x44, ...new Uint8Array(Float64Array.of(value).buffer));
  }

  #more(type: number): number {
    return L.more + this.more.push(type) - 1;
  }

  /** The local that says whether group `index` of a block is in the process's own memory. */
  #isNear(index: number): number {
    return (this.#near[index] ??= this.#more(I32));
  }

  /** The local of `f<reg>`. */
  float(reg: number): number {
    return (this.#float[reg] ??= this.#more(F64));
  }

  /** Calls the emulator's function `name`, whose arguments are pushed. */
  call(name: Helper): this {
    let index = this.helpers.indexOf(name);
    if (index < 0) index = this.helpers.push(name) - 1;
    this.code.byte(0x10).u32((this.reach === "calls" ? FAR_COUNT : 0) + index);
    return this;
  }

  /** The local of the exception flags. */
  get flag(): number {
    return (this.flags ??= this.#more(I32));
  }

  /** A local for a single. */
  get result(): number {
    return (this.#result ??= this.#more(F32));
  }

  /** Starts the code of block `index`. */
  start(index: number): void {
    this.index = index;
    this.depth = 0;
    this.#narrow = 0;
    this.vectors.start();
  }

  /** Pushes register `x<reg>`. */
  x(reg: number): this {
    if (reg === 0) return this.const64(0);
    this.touched |= 1 << reg;
    return this.get(L.x + reg);
  }

  /** Pops into register `x<reg>`. */
  setX(reg: number): this {
    if (reg === 0) return this.op(0x1a);
    this.touched |= 1 << reg;
    this.written |= 1 << reg;
    return this.set(L.x + reg);
  }

  if(type = VOID): this {
    this.depth += 1;
    return this.op(0x04, type);
  }

  block(): this {
    this.depth += 1;
    return this.op(0x02, VOID);
  }

  /** Goes to the end of the block `out` blocks out, or with `conditional` when what is popped is not zero. */
  br(out: number, conditional = false): this {
    this.code.byte(conditional ? 0x0d : 0x0c).u32(out);
    return this;
  }

  else(): this {
    return this.op(0x05);
  }

  end(): this {
    this.depth -= 1;
    return this.op(0x0b);
  }

  /** A load or store instruction with its alignment and offset. */
  memory(op: number, offset: number): this {
    this.code.byte(op, 0).u32(offset);
    return this;
  }

  /** The same of the shared memory, whose index is the low half of an address in the window. */
  arena(op: number): this {
    this.code.byte(op, INDEXED).u32(ARENA).u32(0);
    return this;
  }

  /** Leaves the function with `pc` in the local and `code` for the caller. */
  leave(code: number): this {
    // On this way only: the code after goes on with the singles where they are.
    for (let reg = 0; reg < 32; reg += 1) if (this.isSingle(reg)) this.#box(reg);
    // What the local is from the start needs no saying, and is the most frequent way out to be written.
    if (code !== LEFT.interpret) this.const32(code).set(L.code);
    // Past the blocks still open, the dispatch loop, and out of the exit block.
    this.code.byte(0x0c).u32(this.count - 1 - this.index + this.depth + 1);
    return this;
  }

  leaveAt(pc: number, code: number): this {
    return this.const64(pc).set(L.pc).leave(code);
  }

  /** Goes on at `pc`: in this unit when it has the block, through the lookup table when not. */
  goto(pc: number): this {
    const target = this.starts.get(pc);
    if (target === undefined) return this.leaveAt(pc, LEFT.chain);
    if (target > this.index) {
      // Forward: the end of the target's wrapper is where its code starts.
      this.code.byte(0x0c).u32(target - this.index - 1 + this.depth);
      return this;
    }
    // Backward, which is what a loop is: leave when the fuel is spent, so signals get looked at.
    this.get(L.count).get(L.fuel).op(0x4e).if().leaveAt(pc, LEFT.dispatch).end();
    this.const32(target).set(L.entry);
    this.code.byte(0x0c).u32(this.count - 1 - this.index + this.depth);
    return this;
  }

  /**
   * Goes on at the address in the `pc` local, which only the lookup table at memory index
   * `cache` can say anything about: in this unit, when the entry says so, and out through the
   * chain when not.
   */
  indirect(cache: number): this {
    this.get(L.pc)
      .op(0xa7)
      .const32(1)
      .op(0x76)
      .const32(CACHE_SLOTS - 1)
      .op(0x71)
      .const32(4)
      .op(0x74);
    this.const32(cache).op(0x6a).tee(L.slot).memory(0x29, 0).get(L.pc).op(0x51);
    this.get(L.slot).memory(0x28, 8).slot().op(0x46).op(0x71).if();
    this.get(L.count).get(L.fuel).op(0x4e).if().leave(LEFT.dispatch).end();
    this.get(L.slot).memory(0x28, 12).set(L.entry);
    this.code.byte(0x0c).u32(this.count - 1 - this.index + this.depth);
    return this.end().leave(LEFT.chain);
  }

  /** Pushes the unit's slot in the table of units, which is no part of its code (see `Jit.#make`). */
  slot(): this {
    return this.op(0x23, 0);
  }

  get #access(): Access {
    if (this.here === undefined) throw new Error("this instruction is no access");
    return this.here;
  }

  /**
   * Writes a load or store: `near` in the process's own memory, `far` in shared memory. Before
   * the first access of a group it writes the look at the rights of the pages the group is on,
   * and when the program lacks one the code leaves for the interpreter with nothing of the group
   * done, which then does what may be done and reports the fault.
   */
  access(insn: { readonly pc: number }, near: () => void, far: () => void): this {
    const access = this.#access;
    const { group } = access;
    if (group.first === insn.pc) this.#look(insn, access);
    if (this.reach === "none") {
      near();
      return this;
    }
    this.get(this.#isNear(group.index)).if();
    near();
    this.else();
    far();
    return this.end();
  }

  /**
   * The look at the pages of the group whose first access is `access`. Nearly always the group
   * is in the process's own memory and one byte settles it, that of its first page in the table
   * for what the group does (`Tables`).
   */
  #look(insn: { readonly pc: number }, { base, delta, group }: Access): void {
    const span = group.high - group.low;
    const { own, window } = this.tables;
    const from = group.low - delta;
    this.block();
    this.x(base);
    if (from !== 0) this.const64(from).op(0x7c);
    this.set(L.addr);
    if (this.reach === "none") this.#may(own, group.writes, span);
    else {
      this.const32(1).set(this.#isNear(group.index));
      this.#may(own, group.writes, span);
      this.const32(0).set(this.#isNear(group.index));
      if (this.reach === "memory") {
        this.get(L.addr).const64(WINDOW).op(0x7d).set(L.addr);
        // The tables of the window are as long as it is, and an index is of 32 bits whatever the address.
        this.get(L.addr).const64(WINDOW_SIZE).op(0x54).if();
        this.#may(window, group.writes, span, 1);
        this.end();
      } else
        this.get(L.addr)
          .const32(span)
          .const32(group.writes ? 1 : 0)
          .op(0x10, FAR.can)
          .br(0, true);
    }
    this.leaveAt(insn.pc, LEFT.interpret).end();
  }

  /**
   * Goes `out` blocks out when the program may do with the `span` bytes at the address local what
   * `tables` says. The byte of the first page is how many pages from it on have the right, and
   * has to be more than the number of the page the last byte is on, counted from there. That
   * number is taken of the address with the page's own bits out but those above 32 left in, so
   * an address past the process's space makes it larger than any.
   */
  #may(tables: Tables, writes: boolean, span: number, out = 0): void {
    const table = writes ? (span === 1 ? tables.write : tables.writeRun) : span === 1 ? tables.read : tables.readRun;
    this.at().const32(PAGE_BITS).op(0x76).memory(0x31, table);
    this.get(L.addr);
    if (span === 1) this.const64(32);
    else
      this.const64(IN_PAGE)
        .op(0x83)
        .const64(span - 1)
        .op(0x7c)
        .const64(PAGE_BITS);
    this.op(0x88).op(0x56).br(out, true);
  }

  /**
   * `cbo.zero` of the block the address in register `base` is in, which is on one page. One of
   * shared memory is the interpreter's, as is one the program may not write.
   */
  zeroBlock(insn: { readonly pc: number }, base: number): this {
    this.block().x(base).const64(-BLOCK).op(0x83).set(L.addr);
    this.#may(this.tables.own, true, 1);
    this.leaveAt(insn.pc, LEFT.interpret).end();
    for (let offset = 0; offset < BLOCK; offset += 8)
      this.at()
        .const64(0)
        .memory(0x37, this.base + offset);
    return this;
  }

  /**
   * The address in register `base` for an atomic instruction on `size` bytes, which are on one
   * page. What is not aligned, what the program may not do and shared memory are the interpreter's.
   */
  atomicAt(insn: { readonly pc: number }, base: number, size: number, writes: boolean): this {
    this.block().x(base).tee(L.addr);
    this.const64(size - 1)
      .op(0x83, 0x50)
      .if();
    this.#may(this.tables.own, writes, 1, 1);
    this.end();
    return this.leaveAt(insn.pc, LEFT.interpret).end();
  }

  /** An atomic instruction of the engine at the address local, whose operands after it are pushed. */
  atomic(op: number, wide: boolean): this {
    this.code.byte(0xfe, op + (wide ? 1 : 0), wide ? 3 : 2).u32(this.base);
    return this;
  }

  /** Pushes the address of the access for the process's own memory: `memory` adds `offset`. */
  near(): { readonly offset: number } {
    const access = this.#access;
    // The address is in the process's memory, far from where 32 bits wrap, so the register's low half will do.
    this.x(access.base).op(0xa7);
    return { offset: this.base + access.offset };
  }

  /** Leaves the address of the access in the address local, for one to shared memory. */
  place(): this {
    const access = this.#access;
    return this.x(access.base).const64(access.offset).op(0x7c).set(L.addr);
  }

  /** Pushes what the shared memory has at the address local, as load `kind` (its `funct3`) extends it. */
  farLoad(kind: number): this {
    if (this.reach === "memory") return this.at().arena(LOAD[kind] ?? LOAD[3]);
    return this.get(L.addr).const32(kind).op(0x10, FAR.load);
  }

  /** Stores the `1 << kind` low bytes of what `value` pushes at the address local, in the shared memory. */
  farStore(kind: number, value: () => void): this {
    if (this.reach === "memory") {
      this.at();
      value();
      return this.arena(STORE[kind] ?? STORE[3]);
    }
    this.get(L.addr).const32(kind);
    value();
    return this.op(0x10, FAR.store);
  }

  /** Pushes the guest address in the address local as an index of 32 bits. */
  at(): this {
    return this.get(L.addr).op(0xa7);
  }

  /** Pushes float register `f<reg>` as its 64 bits. */
  f(reg: number): this {
    return this.double(reg).op(0xbd);
  }

  double(reg: number): this {
    this.settle(reg);
    this.floats |= 1 << reg;
    return this.get(this.float(reg));
  }

  /** The f32 local of `f<reg>`. */
  #shortOf(reg: number): number {
    return (this.#short[reg] ??= this.#more(F32));
  }

  /** Whether all that `f<reg>` is now is the single in its f32 local. */
  isSingle(reg: number): boolean {
    return (this.#stale & (1 << reg)) !== 0;
  }

  #box(reg: number): void {
    this.get(this.#shortOf(reg)).op(0xbc, 0xad).const64(BOX).op(0x84, 0xbf).set(this.float(reg));
  }

  /** Writes the single of `f<reg>` back to the register's own local. Like `single`, for code that always runs. */
  settle(reg: number): this {
    if (!this.isSingle(reg)) return this;
    this.#box(reg);
    this.#stale &= ~(1 << reg);
    return this;
  }

  settleAll(): this {
    for (let reg = 0; reg < 32; reg += 1) this.settle(reg);
    return this;
  }

  /** Pushes the single in `f<reg>`: the canonical NaN when what is there is not one. */
  single(reg: number): this {
    if ((this.#narrow & (1 << reg)) === 0) {
      this.floats |= 1 << reg;
      this.get(this.float(reg)).op(0xbd).tee(L.t1).op(0xa7).const32(0x7fc0_0000);
      this.get(L.t1).const64(BOX).op(0x5a, 0x1b, 0xbe).set(this.#shortOf(reg));
      this.#narrow |= 1 << reg;
    }
    return this.get(this.#shortOf(reg));
  }

  /** Pops an f32 into `f<reg>` as it is. */
  setShort(reg: number): this {
    this.floats |= 1 << reg;
    this.floatsWritten |= 1 << reg;
    this.#narrow |= 1 << reg;
    this.#stale |= 1 << reg;
    return this.set(this.#shortOf(reg));
  }

  /** Pops an f32 into `f<reg>`, any NaN as the canonical one. */
  setSingle(reg: number): this {
    const { result } = this;
    this.tee(result).op(0x43, 0, 0, 0xc0, 0x7f);
    return this.get(result).get(result).op(0x5b, 0x1b).setShort(reg);
  }

  /** Pushes `f<reg>` in the format. */
  operand(reg: number, wide: boolean): this {
    return wide ? this.double(reg) : this.single(reg);
  }

  /** Pops a result in the format into `f<reg>`. */
  setOperand(reg: number, wide: boolean): this {
    return wide ? this.setDouble(reg) : this.setSingle(reg);
  }

  /**
   * Adds the exception flags of what was computed, whose result is in `result`. Nearly always
   * it is inexact, was not the first to be, and is an ordinary number, which three comparisons
   * tell; `flags`, which pushes what flags it raises, is for the rest. With `tiny` the
   * operation can underflow.
   */
  raise(result: number, wide: boolean, tiny: boolean, flags: () => void): this {
    const { flag } = this;
    const [abs, less, greater] = wide ? [0x99, 0x63, 0x64] : [0x8b, 0x5d, 0x5e];
    this.get(flag).const32(1).op(0x71);
    this.get(result).op(abs, ...(wide ? [0x44, 0, 0, 0, 0, 0, 0, 0xf0, 0x7f] : [0x43, 0, 0, 0x80, 0x7f]), less, 0x71);
    if (tiny) {
      const smallest = wide ? [0x44, 0, 0, 0, 0, 0, 0, 0x10, 0] : [0x43, 0, 0, 0x80, 0];
      this.get(result).op(abs, ...smallest, greater, 0x71);
    }
    this.op(0x45).if();
    flags();
    return this.addFlags().end();
  }

  /** Pops exception flags to add. */
  addFlags(): this {
    return this.get(this.flag).op(0x72).set(this.flag);
  }

  /** The flags of something exact but for its operands: when one is a NaN, `of` says which NaNs are an error. */
  invalid(of: number, a: number, b: number, wide: boolean): this {
    if (!this.precise) return this;
    const differs = wide ? 0x62 : 0x5c;
    this.operand(a, wide).operand(a, wide).op(differs);
    if (b !== a) this.operand(b, wide).operand(b, wide).op(differs, 0x72);
    this.if().const32(of).operand(a, wide).operand(b, wide).operand(a, wide);
    return this.call(wide ? "flags" : "flagsSingle")
      .addFlags()
      .end();
  }

  /**
   * `f<d> = f<a> * f<b> + f<c>` rounded once, with the signs of the product and of the addend
   * turned as the two say: by the engine's own instruction where it does that (see `hasFused`).
   */
  fused(d: number, a: number, b: number, c: number, product: boolean, addend: boolean, wide: boolean): this {
    const own = this.#ownFused;
    const operands = (splat: readonly number[]): void => {
      for (const [reg, negative] of [[a, product] as const, [b, false] as const, [c, addend] as const]) {
        this.operand(reg, wide);
        if (negative) this.op(wide ? 0x9a : 0x8c);
        this.op(...splat);
      }
    };
    if (own) {
      // f64x2.relaxed_madd or that of f32x4, and the first lane.
      operands([0xfd, wide ? 0x14 : 0x13]);
      this.op(0xfd, wide ? 0x87 : 0x85, 0x02, 0xfd, wide ? 0x21 : 0x1f, 0);
    } else {
      operands([]);
      this.call(wide ? "fused" : "fusedSingle");
    }
    if (!this.precise) return this.setOperand(d, wide);
    const result = wide ? L.fa : this.result;
    this.set(result).raise(result, wide, true, () => {
      operands([]);
      this.call(wide ? "fusedFlags" : "fusedSingleFlags");
    });
    return this.get(result).setOperand(d, wide);
  }

  /**
   * Has the emulator compute the instruction, which reads and writes registers alone: `reads`
   * are the float registers it reads, and `integer` says whether it reads `x<rs1>` or writes `x<rd>`.
   */
  compute(
    at: { readonly pc: number; readonly insn: number },
    reads: readonly number[],
    integer: { readonly reads: boolean; readonly writes: boolean }
  ): this {
    const d = rd(at.insn);
    return this.emulate(at, "compute", {
      x: integer.reads ? [rs1(at.insn)] : [],
      f: reads,
      flags: true,
      ...(integer.writes ? { setsX: d } : { setsF: d })
    });
  }

  /**
   * Has the emulator's function `name` run an instruction of this unit: with the registers it
   * reads in the `Cpu`, and out of there what it writes. Left to the interpreter when it cannot.
   */
  emulate(at: { readonly pc: number; readonly insn: number }, name: "compute" | "vectorMemory", does: Touches): this {
    for (const reg of does.f ?? [])
      this.double(reg)
        .set(L.fa)
        .get(L.cpu)
        .get(L.fa)
        .memory(0x39, CPU.f + reg * 8);
    for (const reg of does.x ?? [])
      this.get(L.cpu)
        .x(reg)
        .memory(0x37, CPU.x + reg * 8);
    const flags = this.precise && does.flags === true;
    if (flags) this.get(L.cpu).get(this.flag).memory(0x36, CPU.fcsr);
    this.get(L.cpu).const32(at.insn).call(name);
    this.op(0x45).if().leaveAt(at.pc, LEFT.interpret).end();
    if (flags) this.get(L.cpu).memory(0x28, CPU.fcsr).set(this.flag);
    const { setsX, setsF } = does;
    if (setsX !== undefined)
      this.get(L.cpu)
        .memory(0x29, CPU.x + setsX * 8)
        .setX(setsX);
    if (setsF !== undefined)
      this.get(L.cpu)
        .memory(0x2b, CPU.f + setsF * 8)
        .setExact(setsF);
    return this;
  }

  /** Leaves for the interpreter to run the instruction at `pc`. */
  interpretAt(pc: number): this {
    return this.leaveAt(pc, LEFT.interpret);
  }

  /** A local of its own for the writer of some kind of instruction. */
  local(type: number): number {
    return this.#more(type);
  }

  /** A local of 64 bits that means nothing from one instruction to the next. */
  get scratch(): number {
    return L.t1;
  }

  /** Whether the engine has a fused product of its own. */
  get fusesItself(): boolean {
    return this.#ownFused;
  }

  /** Has `f<reg>` in the locals a read of it takes it from, for code of which not all runs. */
  ready(reg: number, wide: boolean): void {
    this.settle(reg);
    if (!wide) this.single(reg).op(0x1a);
  }

  /**
   * Puts the address in register `base` in its local, and goes `out` blocks out when the program
   * may read or write the `span` bytes there, in memory of its own.
   */
  reachable(base: number, span: number, writes: boolean, out: number): void {
    this.x(base).set(L.addr);
    this.#may(this.tables.own, writes, span, out);
  }

  /** Pops 64 bits into `f<reg>`: a boxed single or a double, which a local keeps as they are whatever NaN they are. */
  setF(reg: number): this {
    return this.op(0xbf).setExact(reg);
  }

  /** Pops an f64 into `f<reg>` as it is. */
  setExact(reg: number): this {
    this.floats |= 1 << reg;
    this.floatsWritten |= 1 << reg;
    this.#narrow &= ~(1 << reg);
    this.#stale &= ~(1 << reg);
    return this.set(this.float(reg));
  }

  /** Pops an f64 into `f<reg>`, any NaN as the canonical one. */
  setDouble(reg: number): this {
    this.tee(L.fa).op(0x44, 0, 0, 0, 0, 0, 0, 0xf8, 0x7f);
    return this.get(L.fa).get(L.fa).op(0x61, 0x1b).setExact(reg);
  }
}

const BOX = 0xffff_ffff_0000_0000n;
/** The wasm instructions of the loads and stores by `funct3`. */
const LOAD = [0x30, 0x32, 0x34, 0x29, 0x31, 0x33, 0x35] as const;
const STORE = [0x3c, 0x3d, 0x3e, 0x37] as const;
/** The OP instructions that are one wasm instruction or two, by `funct7 << 4 | funct3`. */
const OP_SIMPLE: Readonly<Record<number, readonly number[]>> = {
  0x000: [0x7c],
  0x200: [0x7d],
  0x001: [0x86],
  0x002: [0x53, 0xad],
  0x003: [0x54, 0xad],
  0x004: [0x85],
  0x005: [0x88],
  0x205: [0x87],
  0x006: [0x84],
  0x007: [0x83],
  0x010: [0x7e]
};
/** And those of Zba, Zbb and Zbs, written after both operands. A shift or rotation takes its count modulo 64 by itself. */
const OP_BITS: Readonly<Record<number, readonly number[]>> = {
  // xnor: not (a ^ b)
  0x204: [0x85, 0x42, 0x7f, 0x85],
  // orn and andn: with the other way around of b
  0x206: [0x42, 0x7f, 0x85, 0x84],
  0x207: [0x42, 0x7f, 0x85, 0x83],
  // rol, ror
  0x301: [0x89],
  0x305: [0x8a],
  // bext
  0x245: [0x88, 0x42, 0x01, 0x83]
};
/** `min`, `minu`, `max` and `maxu` by `funct3`: the comparison after which the first operand is the result. */
const EXTREME: Readonly<Record<number, number>> = { 4: 0x53, 5: 0x54, 6: 0x55, 7: 0x56 };
const WORD = 0xffff_ffff;
/** Every fourth bit of a doubleword, from bit 0, 1, 2 and 3 on. */
const QUARTERS = [1n, 2n, 4n, 8n].map((bit) => bit * 0x1111_1111_1111_1111n);
/** The steps that turn the order of the bits of a byte around: a mask and how far what it has moves. */
const TURNS = [
  [0x5555_5555_5555_5555n, 1],
  [0x3333_3333_3333_3333n, 2],
  [0x0f0f_0f0f_0f0f_0f0fn, 4]
] as const;
/** And that of the bytes of a doubleword. */
const BYTE_TURNS = [
  [0x00ff_00ff_00ff_00ffn, 8],
  [0x0000_ffff_0000_ffffn, 16]
] as const;
/** The bytes `cbo.zero` zeroes, `BLOCK` of crates/rv64-emu. */
const BLOCK = 64;
/** The instructions that compute in a format, double precision first: of two operands by `funct7 >> 2`, ... */
const ARITHMETIC: Readonly<Record<number, readonly [wide: number, short: number, of: number]>> = {
  0x00: [0xa0, 0x92, OPERATION.add],
  0x01: [0xa1, 0x93, OPERATION.subtract],
  0x02: [0xa2, 0x94, OPERATION.multiply],
  0x03: [0xa3, 0x95, OPERATION.divide]
};
/** ... the comparisons by `funct3`, ... */
const COMPARE = [
  [0x65, 0x5f],
  [0x63, 0x5d],
  [0x61, 0x5b]
] as const;
/** ... and roundings to an integral value by the rounding mode: nearest even, toward zero, down, up. */
const INTEGRAL = [
  [0x9e, 0x90],
  [0x9d, 0x8f],
  [0x9c, 0x8e],
  [0x9b, 0x8d]
] as const;
/** What a number is above and below for `fcvt` to be sure to find room for it, by the kind of integer. */
const ROOM = [
  [-(2 ** 31), 2 ** 31 - 1],
  [-(2 ** -1074), 2 ** 32 - 1],
  [-(2 ** 63), 2 ** 63 - 1024],
  [-(2 ** -1074), 2 ** 64 - 2048]
] as const;
/** The constants of `fli` from the third on, but the last two, an infinity and the canonical NaN. */
const CONSTANTS = [
  ...[2 ** -16, 2 ** -15, 2 ** -8, 2 ** -7, 0.0625, 0.125, 0.25, 0.3125, 0.375, 0.4375, 0.5, 0.625, 0.75, 0.875],
  ...[1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 8, 16, 128, 256, 32768, 65536]
] as const;
/** What `fcvt` of a NaN gives, by the kind of integer. */
const LARGEST = [0x7fff_ffffn, -1n, 0x7fff_ffff_ffff_ffffn, -1n] as const;

/** Turns around the order of the bits within each byte of what is pushed, or with `bytes` also that of the bytes. */
function turn(unit: Unit, bits: boolean, bytes: boolean): Unit {
  for (const [mask, by] of [...(bits ? TURNS : []), ...(bytes ? BYTE_TURNS : [])]) {
    unit.tee(L.pc).const64(by).op(0x88).const64(mask).op(0x83);
    unit.get(L.pc).const64(mask).op(0x83).const64(by).op(0x86).op(0x84);
  }
  return bytes ? unit.const64(32).op(0x89) : unit;
}

/**
 * Pushes the low half of the product without carries of the locals `t1` and `addr`, of which it
 * keeps none. A factor is taken apart into four with three zeros after every bit: a product of
 * two such has at most 16 ones to add in one place, whose carries stay within the three above it
 * or leave the doubleword, and are masked out.
 */
function carryless(unit: Unit): void {
  const parts = [L.t2, L.t3, L.t4, L.pc];
  parts.forEach((part, index) =>
    unit
      .get(L.t1)
      .const64(QUARTERS[index] ?? 0n)
      .op(0x83)
      .set(part)
  );
  QUARTERS.forEach((mask, place) => {
    parts.forEach((part, index) => {
      unit
        .get(part)
        .get(L.addr)
        .const64(QUARTERS[(place - index + 4) % 4] ?? 0n)
        .op(0x83, 0x7e);
      if (index > 0) unit.op(0x85);
    });
    unit.const64(mask).op(0x83);
    if (place > 0) unit.op(0x84);
  });
}

/** OP of Zba, Zbb, Zbc, Zbs, Zbkb and Zicond, as `plain` is of them all; `key` is `funct7 << 4 | funct3`. */
function bitsOp(unit: Unit | undefined, key: number, d: number, a: number, b: number): boolean {
  const ops = OP_BITS[key];
  if (ops !== undefined) {
    unit
      ?.x(a)
      .x(b)
      .op(...ops)
      .setX(d);
    return true;
  }
  switch (key) {
    // sh1add, sh2add, sh3add
    case 0x102:
    case 0x104:
    case 0x106:
      unit
        ?.x(a)
        .const64((key & 7) >> 1)
        .op(0x86)
        .x(b)
        .op(0x7c)
        .setX(d);
      return true;
    case 0x054:
    case 0x055:
    case 0x056:
    case 0x057:
      unit
        ?.x(a)
        .x(b)
        .x(a)
        .x(b)
        .op(EXTREME[key & 7] ?? 0x53, 0x1b)
        .setX(d);
      return true;
    // bset, binv, bclr
    case 0x141:
    case 0x341:
      unit
        ?.x(a)
        .const64(1)
        .x(b)
        .op(0x86, key === 0x141 ? 0x84 : 0x85)
        .setX(d);
      return true;
    case 0x241:
      unit?.x(a).const64(-2).x(b).op(0x89, 0x83).setX(d);
      return true;
    // czero.eqz, czero.nez
    case 0x075:
      unit?.const64(0).x(a).x(b).op(0x50, 0x1b).setX(d);
      return true;
    case 0x077:
      unit?.x(a).const64(0).x(b).op(0x50, 0x1b).setX(d);
      return true;
    // pack, packh
    case 0x044:
      unit?.x(a).const64(WORD).op(0x83).x(b).const64(32).op(0x86, 0x84).setX(d);
      return true;
    case 0x047:
      unit?.x(a).const64(0xff).op(0x83).x(b).const64(0xff).op(0x83).const64(8).op(0x86, 0x84).setX(d);
      return true;
    // clmul, and clmulr and clmulh, which are that of the factors turned around, turned around.
    case 0x051:
      if (unit === undefined) return true;
      unit.x(a).set(L.t1).x(b).set(L.addr);
      carryless(unit);
      unit.setX(d);
      return true;
    case 0x052:
    case 0x053:
      if (unit === undefined) return true;
      turn(unit.x(a), true, true).set(L.t1);
      turn(unit.x(b), true, true).set(L.addr);
      carryless(unit);
      turn(unit, true, true);
      if (key === 0x053) unit.const64(1).op(0x88);
      unit.setX(d);
      return true;
    default:
      return false;
  }
}

/** OP-32 of the same. */
function bitsOp32(unit: Unit | undefined, key: number, d: number, a: number, b: number): boolean {
  switch (key) {
    // add.uw, sh1add.uw, sh2add.uw, sh3add.uw
    case 0x040:
    case 0x102:
    case 0x104:
    case 0x106: {
      if (unit === undefined) return true;
      unit.x(a).const64(WORD).op(0x83);
      if (key !== 0x040) unit.const64((key & 7) >> 1).op(0x86);
      unit.x(b).op(0x7c).setX(d);
      return true;
    }
    // packw, and zext.h, which is that with no second half
    case 0x044:
      if (unit === undefined) return true;
      unit.x(a).const64(0xffff).op(0x83);
      if (b !== 0) unit.x(b).const64(16).op(0x86, 0x84, 0xc4);
      unit.setX(d);
      return true;
    case 0x301:
    case 0x305:
      unit
        ?.x(a)
        .op(0xa7)
        .x(b)
        .op(0xa7, key === 0x301 ? 0x77 : 0x78, 0xac)
        .setX(d);
      return true;
    default:
      return false;
  }
}

/** OP-IMM of the same, by the twelve bits of the immediate. */
function bitsImm(unit: Unit | undefined, imm: number, kind: number, d: number, a: number): boolean {
  const shift = imm & 63;
  switch ((kind << 12) | (imm & 0xfc0)) {
    // bseti, binvi, bclri
    case 0x1280:
    case 0x1680:
      unit
        ?.x(a)
        .const64(1n << BigInt(shift))
        .op(imm >> 6 === 0x0a ? 0x84 : 0x85)
        .setX(d);
      return true;
    case 0x1480:
      unit
        ?.x(a)
        .const64(~(1n << BigInt(shift)))
        .op(0x83)
        .setX(d);
      return true;
    // bexti, rori
    case 0x5480:
      unit?.x(a).const64(shift).op(0x88).const64(1).op(0x83).setX(d);
      return true;
    case 0x5600:
      unit?.x(a).const64(shift).op(0x8a).setX(d);
      return true;
    default:
      break;
  }
  switch ((kind << 12) | imm) {
    // clz, ctz, cpop
    case 0x1600:
    case 0x1601:
    case 0x1602:
      unit
        ?.x(a)
        .op(0x79 + (imm & 3))
        .setX(d);
      return true;
    // sext.b, sext.h
    case 0x1604:
    case 0x1605:
      unit
        ?.x(a)
        .op(imm === 0x604 ? 0xc2 : 0xc3)
        .setX(d);
      return true;
    // orc.b: the top bit of each byte that is not zero, and then down to the whole byte.
    case 0x5287: {
      if (unit === undefined) return true;
      const low = 0x7f7f_7f7f_7f7f_7f7fn;
      unit.x(a).const64(low).op(0x83).const64(low).op(0x7c).x(a).op(0x84).const64(~low).op(0x83).tee(L.t1);
      unit.const64(1).op(0x86).get(L.t1).const64(7).op(0x88, 0x7d).setX(d);
      return true;
    }
    // rev8, brev8
    case 0x56b8:
    case 0x5687:
      if (unit === undefined) return true;
      turn(unit.x(a), imm === 0x687, imm === 0x6b8).setX(d);
      return true;
    default:
      return false;
  }
}

/** OP-IMM-32 of the same. */
function bitsImm32(unit: Unit | undefined, imm: number, kind: number, d: number, a: number): boolean {
  // slli.uw
  if (kind === 1 && imm >> 6 === 2) {
    unit
      ?.x(a)
      .const64(WORD)
      .op(0x83)
      .const64(imm & 63)
      .op(0x86)
      .setX(d);
    return true;
  }
  // clzw, ctzw, cpopw
  if (kind === 1 && imm >= 0x600 && imm <= 0x602) {
    unit
      ?.x(a)
      .op(0xa7, 0x67 + (imm & 3), 0xad)
      .setX(d);
    return true;
  }
  // roriw
  if (kind === 5 && imm >> 5 === 0x30) {
    unit
      ?.x(a)
      .op(0xa7)
      .const32(imm & 31)
      .op(0x78, 0xac)
      .setX(d);
    return true;
  }
  return false;
}

/**
 * Writes the instruction's translation to `unit` and returns true; returns false, having
 * written nothing, when it has none. With no unit it only answers. `precise` is the unit's.
 */
function plain(unit: Unit | undefined, at: { readonly pc: number; readonly insn: number }, precise: boolean): boolean {
  const { insn } = at;
  const d = rd(insn);
  const a = rs1(insn);
  const b = rs2(insn);
  const kind = f3(insn);
  const high = f7(insn);
  if (isVector(insn)) {
    unit?.vectors.write(at);
    return true;
  }
  switch (opcode(insn)) {
    case 0x37:
      unit?.const64((insn & ~0xfff) | 0).setX(d);
      return true;
    case 0x17:
      unit?.const64(at.pc + ((insn & ~0xfff) | 0)).setX(d);
      return true;
    case 0x03: {
      const load = LOAD[kind];
      if (load === undefined) return false;
      if (unit === undefined) return true;
      unit.access(
        at,
        () => unit.memory(load, unit.near().offset).setX(d),
        () => unit.place().farLoad(kind).setX(d)
      );
      return true;
    }
    case 0x23: {
      const store = STORE[kind];
      if (store === undefined) return false;
      if (unit === undefined) return true;
      unit.access(
        at,
        () => {
          const { offset } = unit.near();
          unit.x(b).memory(store, offset);
        },
        () => unit.place().farStore(kind, () => unit.x(b))
      );
      return true;
    }
    case 0x13: {
      const imm = immI(insn);
      const shift = (insn >>> 20) & 63;
      if ((kind === 1 && high >> 1 !== 0) || (kind === 5 && high >> 1 !== 0 && high >> 1 !== 0x10))
        return bitsImm(unit, insn >>> 20, kind, d, a);
      if (unit === undefined) return true;
      unit.x(a);
      if (kind === 0) unit.const64(imm).op(0x7c);
      else if (kind === 1) unit.const64(shift).op(0x86);
      else if (kind === 2) unit.const64(imm).op(0x53, 0xad);
      else if (kind === 3) unit.const64(imm).op(0x54, 0xad);
      else if (kind === 4) unit.const64(imm).op(0x85);
      else if (kind === 5) unit.const64(shift).op(high >> 1 === 0 ? 0x88 : 0x87);
      else if (kind === 6) unit.const64(imm).op(0x84);
      else unit.const64(imm).op(0x83);
      unit.setX(d);
      return true;
    }
    case 0x1b: {
      const shift = (insn >>> 20) & 31;
      if (kind !== 0 && !(kind === 1 && high === 0) && !(kind === 5 && (high === 0 || high === 0x20)))
        return bitsImm32(unit, insn >>> 20, kind, d, a);
      if (unit === undefined) return true;
      unit.x(a);
      if (kind === 0) unit.const64(immI(insn)).op(0x7c);
      else if (kind === 1) unit.const64(shift).op(0x86);
      else if (high === 0) unit.const64(0xffff_ffff).op(0x83).const64(shift).op(0x88);
      else unit.op(0xc4).const64(shift).op(0x87);
      unit.op(0xc4).setX(d);
      return true;
    }
    case 0x33: {
      const ops = OP_SIMPLE[(high << 4) | kind];
      if (ops !== undefined) {
        unit
          ?.x(a)
          .x(b)
          .op(...ops)
          .setX(d);
        return true;
      }
      if (high !== 1) return bitsOp(unit, (high << 4) | kind, d, a, b);
      if (unit === undefined) return true;
      if (kind <= 3) {
        // The high half of the unsigned product from four 32-bit ones, then the signs' share.
        const low = 0xffff_ffff;
        unit.x(a).const64(low).op(0x83).x(b).const64(low).op(0x83).op(0x7e).const64(32).op(0x88).set(L.t1);
        unit.x(a).const64(32).op(0x88).x(b).const64(low).op(0x83).op(0x7e).set(L.t2);
        unit.x(a).const64(low).op(0x83).x(b).const64(32).op(0x88).op(0x7e).set(L.t3);
        unit.get(L.t1).get(L.t2).const64(low).op(0x83).op(0x7c).get(L.t3).op(0x7c).const64(32).op(0x88);
        unit.get(L.t2).const64(32).op(0x88).op(0x7c);
        unit.x(a).const64(32).op(0x88).x(b).const64(32).op(0x88).op(0x7e).op(0x7c);
        if (kind === 1 || kind === 2) unit.x(a).const64(63).op(0x87).x(b).op(0x83).op(0x7d);
        if (kind === 1) unit.x(b).const64(63).op(0x87).x(a).op(0x83).op(0x7d);
        unit.setX(d);
        return true;
      }
      unit.x(b).op(0x50).if(I64);
      if (kind === 4 || kind === 5) unit.const64(-1);
      else unit.x(a);
      unit.else();
      if (kind === 4) {
        unit
          .x(a)
          .const64(-(2n ** 63n))
          .op(0x51)
          .x(b)
          .const64(-1)
          .op(0x51)
          .op(0x71)
          .if(I64);
        unit.x(a).else().x(a).x(b).op(0x7f).end();
      } else
        unit
          .x(a)
          .x(b)
          .op(kind === 5 ? 0x80 : kind === 6 ? 0x81 : 0x82);
      unit.end().setX(d);
      return true;
    }
    case 0x3b: {
      const key = (high << 4) | kind;
      if (key === 0x000 || key === 0x200 || key === 0x010) {
        unit
          ?.x(a)
          .x(b)
          .op(key === 0x000 ? 0x7c : key === 0x200 ? 0x7d : 0x7e, 0xc4)
          .setX(d);
        return true;
      }
      if (key === 0x001 || key === 0x005 || key === 0x205) {
        if (unit === undefined) return true;
        unit.x(a);
        if (key === 0x005) unit.const64(0xffff_ffff).op(0x83);
        if (key === 0x205) unit.op(0xc4);
        unit
          .x(b)
          .const64(31)
          .op(0x83)
          .op(key === 0x001 ? 0x86 : key === 0x005 ? 0x88 : 0x87, 0xc4)
          .setX(d);
        return true;
      }
      if (high !== 1 || kind < 4) return bitsOp32(unit, key, d, a, b);
      if (unit === undefined) return true;
      unit.x(a).op(0xa7).set(L.wa).x(b).op(0xa7).set(L.wb);
      unit.get(L.wb).op(0x45).if(I32);
      if (kind === 4 || kind === 5) unit.const32(-1);
      else unit.get(L.wa);
      unit.else();
      if (kind === 4) {
        unit.get(L.wa).const32(-0x8000_0000).op(0x46).get(L.wb).const32(-1).op(0x46).op(0x71).if(I32);
        unit.get(L.wa).else().get(L.wa).get(L.wb).op(0x6d).end();
      } else
        unit
          .get(L.wa)
          .get(L.wb)
          .op(kind === 5 ? 0x6e : kind === 6 ? 0x6f : 0x70);
      unit.end().op(0xac).setX(d);
      return true;
    }
    case 0x2f:
      return atomic(unit, at);
    // fence.i is the interpreter's, which reports it.
    case 0x0f:
      if (kind === 2 && insn >>> 20 === 4 && d === 0) {
        unit?.zeroBlock(at, a);
        return true;
      }
      if (kind !== 0) return false;
      // Zihintpause's hint is encoded as a fence that orders nothing.
      if (insn === 0x0100_000f) return true;
      // The engine leaves plain accesses to the machine, and one like ARM's lets others see them in another order.
      unit?.op(0xfe, 0x03, 0x00);
      return true;
    case 0x07: {
      if (kind !== 2 && kind !== 3) return false;
      if (unit === undefined) return true;
      unit.access(
        at,
        () => {
          const { offset } = unit.near();
          if (kind === 2) unit.memory(0x2a, offset).setShort(d);
          else unit.memory(0x2b, offset).setExact(d);
        },
        () => {
          // As their bits, a single's with no sign.
          unit.place().farLoad(kind === 2 ? 6 : 3);
          if (kind === 2) unit.op(0xa7, 0xbe).setShort(d);
          else unit.setF(d);
        }
      );
      return true;
    }
    case 0x27: {
      if (kind !== 2 && kind !== 3) return false;
      if (unit === undefined) return true;
      // What is no single is stored as the low half of the register all the same.
      const single = kind === 2 && unit.isSingle(b);
      if (kind === 3) unit.settle(b);
      unit.access(
        at,
        () => {
          const { offset } = unit.near();
          if (single) unit.single(b).memory(0x38, offset);
          else if (kind === 2) unit.f(b).memory(0x3e, offset);
          else unit.double(b).memory(0x39, offset);
        },
        () => unit.place().farStore(kind, () => (single ? unit.single(b).op(0xbc, 0xad) : unit.f(b)))
      );
      return true;
    }
    // fmadd, fmsub, fnmsub and fnmadd: the product's and the addend's signs.
    case 0x43:
    case 0x47:
    case 0x4b:
    case 0x4f: {
      if (unit === undefined) return true;
      const c = insn >>> 27;
      if ((high & 3) > 1 || (kind !== 0 && kind !== 7)) {
        unit.compute(at, [a, b, c], { reads: false, writes: false });
        return true;
      }
      const code = opcode(insn);
      const [product, addend] = [code === 0x4b || code === 0x4f, code === 0x47 || code === 0x4f];
      unit.fused(d, a, b, c, product, addend, (high & 3) === 1);
      return true;
    }
    case 0x53:
      if (unit !== undefined && !float(unit, at)) {
        const group = high >> 2;
        // Of an integer, or `fli` of nothing; of one number, its second field being a part of the code; or of two.
        const reads = group === 0x1a || group === 0x1e ? [] : ONE_OPERAND.has(group) ? [a] : [a, b];
        unit.compute(at, reads, {
          reads: group === 0x1a || group === 0x1e,
          writes: group === 0x14 || group === 0x18 || group === 0x1c
        });
      }
      return true;
    case 0x73: {
      // wrs.nto and wrs.sto, which may end their wait at once, and Zimop's, which write zero.
      if (insn === 0x00d0_0073 || insn === 0x01d0_0073) return true;
      if (kind === 4 && ((insn & 0xb3c0_0000) >>> 0 === 0x81c0_0000 || (insn & 0xb200_0000) >>> 0 === 0x8200_0000)) {
        unit?.const64(0).setX(d);
        return true;
      }
      return status(unit, at, precise);
    }
    default:
      return false;
  }
}

/** The A extension's `amo` instructions the engine has, for 32 bits, by `funct5`; for 64 the next number. */
const ATOMIC = new Map([
  [0x01, 0x41],
  [0x00, 0x1e],
  [0x04, 0x3a],
  [0x0c, 0x2c],
  [0x08, 0x33]
]);
const LOAD_RESERVED = 0x02;
const STORE_CONDITIONAL = 0x03;

/**
 * The A extension without its minima and maxima, which are rare. A reservation is as the
 * interpreter has it: where, and what was there, which has to be there still.
 */
function atomic(unit: Unit | undefined, at: { readonly pc: number; readonly insn: number }): boolean {
  const { insn } = at;
  const [d, a, b, wide, which] = [rd(insn), rs1(insn), rs2(insn), f3(insn) === 3, insn >>> 27];
  if (!wide && f3(insn) !== 2) return false;
  const exchange = ATOMIC.get(which);
  if (exchange === undefined && which !== STORE_CONDITIONAL && (which !== LOAD_RESERVED || b !== 0)) return false;
  if (unit === undefined) return true;
  unit.atomicAt(at, a, wide ? 8 : 4, which !== LOAD_RESERVED);
  const source = (): Unit => (wide ? unit.x(b) : unit.x(b).op(0xa7));
  // The engine's are ordered among each other. With `aq` and `rl` one is for plain accesses too,
  // and as a whole: ARM's would let a load after it go before its store.
  const [acquires, releases] = [(insn & 0x0400_0000) !== 0, (insn & 0x0200_0000) !== 0];
  const fence = (): Unit => unit.op(0xfe, 0x03, 0x00);
  if (which === LOAD_RESERVED && releases) fence();
  if (exchange !== undefined) {
    unit.at();
    source().atomic(exchange, wide);
    if (!wide) unit.op(0xac);
    unit.setX(d);
  } else if (which === LOAD_RESERVED) {
    unit.get(L.cpu).get(L.addr).memory(0x37, CPU.reservation);
    unit.at().atomic(0x10, wide);
    if (!wide) unit.op(0xad);
    unit.set(L.t1).get(L.cpu).get(L.t1).memory(0x37, CPU.reserved);
    unit.get(L.t1);
    if (!wide) unit.op(0xc4);
    unit.setX(d);
  } else {
    unit.get(L.cpu).memory(0x29, CPU.reservation).get(L.addr).op(0x51);
    unit.get(L.cpu).const64(-1).memory(0x37, CPU.reservation);
    unit.if(I64).at();
    const held = (): Unit => unit.get(L.cpu).memory(wide ? 0x29 : 0x28, CPU.reserved);
    held();
    source().atomic(0x48, wide);
    held()
      .op(wide ? 0x52 : 0x47, 0xad)
      .else()
      .const64(1)
      .end()
      .setX(d);
  }
  if (acquires && which !== LOAD_RESERVED) fence();
  return true;
}

/** What `fli` leaves in the register for a number of its table, in double precision or boxed single. */
function constant(index: number, wide: boolean): bigint {
  const view = new DataView(new ArrayBuffer(8));
  const smallest = wide ? 2 ** -1022 : 2 ** -126;
  const last = index === 30 ? Number.POSITIVE_INFINITY : Number.NaN;
  const value = index === 0 ? -1 : index === 1 ? smallest : (CONSTANTS[index - 2] ?? last);
  if (wide) view.setFloat64(0, value);
  else view.setFloat32(4, value);
  // Whatever NaN the engine wrote, the canonical one.
  if (index === 31) return wide ? 0x7ff8_0000_0000_0000n : BOX | 0x7fc0_0000n;
  return wide ? view.getBigUint64(0) : BOX | view.getBigUint64(0);
}

/**
 * Zicsr on `fcsr` and its two parts. Translated code runs while the rounding mode is to nearest
 * even, which is 0; a write of another is the interpreter's. So is, for a hart that did not look
 * at its flags so far, whatever has to do with them: they are computed from then on.
 */
function status(unit: Unit | undefined, at: { readonly pc: number; readonly insn: number }, precise: boolean): boolean {
  const { pc, insn } = at;
  const [d, a, kind, csr] = [rd(insn), rs1(insn), f3(insn), insn >>> 20];
  if (kind === 2 && a === 0 && csr >= 0xc20 && csr <= 0xc22) {
    unit?.vectors.read(at, csr);
    return true;
  }
  if ((kind & 3) === 0 || csr < 1 || csr > 3 || (csr !== 2 && !precise)) return false;
  if (unit === undefined) return true;
  const old = (): Unit => (csr === 2 ? unit.const64(0) : unit.get(unit.flag).op(0xad));
  // csrrs and csrrc with a zero operand only read.
  if ((kind & 3) !== 1 && a === 0) {
    old().setX(d);
    return true;
  }
  old().set(L.t1);
  if (kind < 4) unit.x(a);
  else unit.const64(a);
  if ((kind & 3) === 2) unit.get(L.t1).op(0x84);
  if ((kind & 3) === 3) unit.const64(-1).op(0x85).get(L.t1).op(0x83);
  unit.op(0xa7).set(L.wa);
  if (csr !== 1) {
    unit
      .get(L.wa)
      .const32(csr === 2 ? 7 : 0xe0)
      .op(0x71)
      .if()
      .leaveAt(pc, LEFT.interpret)
      .end();
  }
  if (csr !== 2) unit.get(L.wa).const32(0x1f).op(0x71).set(unit.flag);
  unit.get(L.t1).setX(d);
  return true;
}

/** The families of OP-FP of one operand, by `funct7 >> 2`: conversions, roots, moves to an integer and classes. */
const ONE_OPERAND: ReadonlySet<number> = new Set([0x08, 0x0b, 0x18, 0x1c]);

/**
 * OP-FP in double and single precision as wasm computes it: to nearest even, and for a hart
 * that looks at its flags with them. An instruction that names a rounding mode itself which
 * WebAssembly lacks is left out, as is half precision and what is rare: false for those, with
 * nothing written.
 */
function float(unit: Unit, at: { readonly insn: number }): boolean {
  const { insn } = at;
  const [d, a, b, kind, high] = [rd(insn), rs1(insn), rs2(insn), f3(insn), f7(insn)];
  if ((high & 3) > 1) return false;
  const wide = (high & 1) === 1;
  const nearest = kind === 0 || kind === 7;
  const group = high >> 2;
  const arithmetic = ARITHMETIC[group];
  /** Pops what was computed into `d`, and adds the flags that go with it. */
  const finish = (of: number, tiny: boolean): boolean => {
    if (!unit.precise) unit.setOperand(d, wide);
    else {
      const result = wide ? L.fa : unit.result;
      unit.set(result).raise(result, wide, tiny, () => {
        unit.const32(of).operand(a, wide);
        unit.operand(of === OPERATION.root ? a : b, wide).get(result);
        unit.call(wide ? "flags" : "flagsSingle");
      });
      unit.get(result).setOperand(d, wide);
    }
    return true;
  };
  if (arithmetic !== undefined) {
    if (!nearest) return false;
    unit
      .operand(a, wide)
      .operand(b, wide)
      .op(arithmetic[wide ? 0 : 1]);
    return finish(arithmetic[2], arithmetic[2] >= OPERATION.multiply);
  }
  switch (group) {
    case 0x0b:
      if (!nearest || b !== 0) return false;
      unit.operand(a, wide).op(wide ? 0x9f : 0x91);
      return finish(OPERATION.root, false);
    // fsgnj, fsgnjn and fsgnjx, which are mostly a move, a negation and an absolute value.
    case 0x04: {
      if (kind > 2) return false;
      const [abs, negate, copy] = wide ? [0x99, 0x9a, 0xa6] : [0x8b, 0x8c, 0x98];
      unit.operand(a, wide);
      if (kind === 2) {
        if (a === b) unit.op(abs);
        else if (wide)
          unit
            .op(0xbd)
            .f(b)
            .const64(-(2n ** 63n))
            .op(0x83, 0x85, 0xbf);
        else
          unit
            .op(0xbc)
            .single(b)
            .op(0xbc)
            .const32(-(2 ** 31))
            .op(0x71, 0x73, 0xbe);
      } else if (a !== b) {
        unit.operand(b, wide);
        if (kind === 1) unit.op(negate);
        unit.op(copy);
      } else if (kind === 1) unit.op(negate);
      if (wide) unit.setExact(d);
      else unit.setShort(d);
      return true;
    }
    // fmin and fmax, to which a NaN is no number, and fminm and fmaxm, which are WebAssembly's own.
    case 0x05: {
      if (kind > 3) return false;
      unit.invalid(OPERATION.quiet, a, b, wide);
      const op = (wide ? 0xa4 : 0x96) + (kind & 1);
      if (kind > 1) unit.operand(a, wide).operand(b, wide).op(op);
      else {
        const differs = wide ? 0x62 : 0x5c;
        unit.operand(b, wide).operand(a, wide).operand(a, wide).operand(b, wide).op(op);
        unit.operand(b, wide).operand(b, wide).op(differs, 0x1b);
        unit.operand(a, wide).operand(a, wide).op(differs, 0x1b);
      }
      unit.setOperand(d, wide);
      return true;
    }
    case 0x08: {
      if (b === 4) {
        const round = INTEGRAL[kind === 7 ? 0 : kind];
        if (round === undefined) return false;
        unit.invalid(OPERATION.quiet, a, a, wide);
        unit
          .operand(a, wide)
          .op(round[wide ? 0 : 1])
          .setOperand(d, wide);
        return true;
      }
      // fcvt.s.d and fcvt.d.s
      if (!nearest || b !== (wide ? 0 : 1)) return false;
      if (wide) {
        unit.invalid(OPERATION.quiet, a, a, false);
        unit.single(a).op(0xbb).setDouble(d);
        return true;
      }
      unit.double(a).op(0xb6);
      if (unit.precise) {
        const { result } = unit;
        unit.set(result).raise(result, false, true, () => {
          unit.const32(OPERATION.convert).double(a).double(a).get(result).op(0xbb).call("flags");
        });
        unit.get(result);
      }
      unit.setSingle(d);
      return true;
    }
    // And fleq and fltq, which differ in a flag alone.
    case 0x14: {
      const compare = COMPARE[kind & 3];
      if (compare === undefined || kind > 5) return false;
      unit.invalid(kind < 2 ? OPERATION.ordered : OPERATION.quiet, a, b, wide);
      unit
        .operand(a, wide)
        .operand(b, wide)
        .op(compare[wide ? 0 : 1], 0xad)
        .setX(d);
      return true;
    }
    case 0x1a:
      if (b > 3 || !nearest) return false;
      // A 32-bit integer always fits a double.
      if (unit.precise && (!wide || b > 1)) {
        unit.get(unit.flag).const32(1).op(0x71, 0x45).if();
        unit
          .x(a)
          .const32(b)
          .const32(wide ? 1 : 0);
        unit.call("flagsOfInteger").addFlags().end();
      }
      unit.x(a);
      if (b < 2) unit.op(0xa7);
      unit.op((wide ? 0xb7 : 0xb2) + b);
      if (wide) unit.setExact(d);
      else unit.setShort(d);
      return true;
    case 0x18: {
      const mode = kind === 7 ? 0 : kind;
      const round = INTEGRAL[mode];
      if (b > 3 || round === undefined) return false;
      if (unit.precise) {
        const [low, high] = ROOM[b] ?? ROOM[0];
        const number = (): Unit => (wide ? unit.double(a) : unit.single(a).op(0xbb));
        number().set(L.fa);
        unit.get(unit.flag).const32(1).op(0x71);
        unit.get(L.fa).constant(low).op(0x64, 0x71).get(L.fa).constant(high).op(0x63, 0x71, 0x45).if();
        unit.get(L.fa).const32(b).const32(mode).call("flagsToInteger").addFlags().end();
      }
      // A NaN converts to the largest value; the saturating conversion would give 0.
      unit.const64(LARGEST[b] ?? 0n).operand(a, wide);
      // The conversion itself is toward zero, which is what a C cast asks for.
      if (mode !== 1) unit.op(round[wide ? 0 : 1]);
      unit.op(0xfc, (b < 2 ? 0 : 4) + (wide ? 2 : 0) + (b & 1));
      if (b < 2) unit.op(0xac);
      unit
        .operand(a, wide)
        .operand(a, wide)
        .op(wide ? 0x62 : 0x5c, 0x1b)
        .setX(d);
      return true;
    }
    case 0x1c:
      if (kind !== 0 || b !== 0) return false;
      if (wide) unit.f(a).setX(d);
      else if (unit.isSingle(a)) unit.single(a).op(0xbc, 0xac).setX(d);
      else unit.f(a).op(0xc4).setX(d);
      return true;
    case 0x1e:
      if (kind !== 0 || b > 1) return false;
      if (b === 1) unit.const64(constant(a, wide)).setF(d);
      else if (wide) unit.x(a).setF(d);
      else unit.x(a).op(0xa7, 0xbe).setShort(d);
      return true;
    default:
      return false;
  }
}

function kindOf(at: { readonly pc: number; readonly insn: number }, precise: boolean): Kind {
  const { insn } = at;
  switch (opcode(insn)) {
    case 0x63:
      return f3(insn) === 2 || f3(insn) === 3 ? "interpret" : "branch";
    case 0x6f:
      return "jal";
    case 0x67:
      return "jalr";
    case 0x73:
      return insn === 0x73 ? "ecall" : plain(undefined, at, precise) ? "plain" : "interpret";
    default:
      return plain(undefined, at, precise) ? "plain" : "interpret";
  }
}

/** Accesses to the same few bytes: the rights of their pages are looked at once, before the first. */
type Group = {
  /** Where the first is, and the group's number in its block. */
  readonly first: number;
  readonly index: number;
  /** The bytes the group is on, from and to, as distances from what its base register was worth at first. */
  low: number;
  high: number;
  writes: boolean;
};
/** A load or store: its base register, which has moved by `delta` since the group's count starts, and the offset from it. */
type Access = { readonly base: number; readonly offset: number; readonly delta: number; readonly group: Group };

/** What each register is worth where `groupsOf` is: some value, named by a number, and a distance from it. */
const VALUES = new Int32Array(32);
const DELTAS = new Int32Array(32);

/**
 * The loads and stores of a block by their addresses, in groups. Code mostly reads and writes
 * fields of one object and slots of one frame, one after another, and a register that only had
 * constants added to it is at a known distance from where it was. All of a block runs when its
 * first instruction does, so what a group comes to needs one look: at its first and last byte,
 * which are on all of its pages when it is no longer than one. A page whose rights another
 * thread changes meanwhile is as if that thread had come a few instructions later; where the
 * program makes sure of an order between the two, with a `fence`, no group goes on past it.
 */
function groupsOf(instructions: readonly Instruction[]): {
  accesses: readonly (Access | undefined)[];
  count: number;
} {
  const accesses: (Access | undefined)[] = [];
  const [values, deltas] = [VALUES, DELTAS];
  for (let register = 0; register < 32; register += 1) {
    values[register] = register;
    deltas[register] = 0;
  }
  let fresh = 32;
  /** The groups that go on, each by what its base was worth; `from` is where those after the last `fence` start. */
  const [named, open]: [number[], Group[]] = [[], []];
  let from = 0;
  let count = 0;
  for (let place = 0; place < instructions.length; place += 1) {
    const { pc, insn } = instructions[place] as Instruction;
    const code = opcode(insn);
    const stores = code === 0x23 || code === 0x27;
    if ((stores || code === 0x03 || code === 0x07) && !isVectorAccess(insn)) {
      const base = rs1(insn);
      const offset = stores ? immS(insn) : immI(insn);
      const value = values[base] ?? base;
      const delta = deltas[base] ?? 0;
      const low = delta + offset;
      const high = low + (1 << (f3(insn) & 3));
      let going = open.length - 1;
      while (going >= from && named[going] !== value) going -= 1;
      let group = going < from ? undefined : open[going];
      if (group === undefined || Math.max(group.high, high) - Math.min(group.low, low) > PAGE) {
        group = { first: pc, index: count, low, high, writes: stores };
        count += 1;
        named.push(value);
        open.push(group);
      } else {
        if (low < group.low) group.low = low;
        if (high > group.high) group.high = high;
        if (stores) group.writes = true;
      }
      accesses[place] = { base, offset, delta, group };
      if (code !== 0x03) continue;
    }
    if (code === 0x0f || code === 0x2f) from = open.length;
    const written = rd(insn);
    if (written === 0) continue;
    // A register that is another with a constant added, or the same (`add` to the zero register).
    const added = code === 0x13 && f3(insn) === 0;
    if (added || (code === 0x33 && f3(insn) === 0 && f7(insn) === 0 && rs1(insn) === 0)) {
      const source = added ? rs1(insn) : rs2(insn);
      deltas[written] = (deltas[source] ?? 0) + (added ? immI(insn) : 0);
      values[written] = values[source] ?? source;
    } else {
      deltas[written] = 0;
      values[written] = fresh;
      fresh += 1;
    }
  }
  return { accesses, count };
}

const BRANCH = [0x51, 0x52, 0, 0, 0x53, 0x59, 0x54, 0x5a] as const;

type Hit = { readonly run: UnitFunction; readonly block: number; readonly slot: number };
/** A unit: where its blocks start, in order, and the pages with what it was made from. */
type Made = {
  readonly slot: number;
  readonly run: UnitFunction;
  readonly starts: readonly number[];
  readonly pages: readonly number[];
};
/** Code units were made from, by its place in its page. */
type Piece = { readonly at: number; readonly bytes: Uint8Array };
type CodePage = {
  /** What the unit at a slot has of the page. */
  readonly units: Map<number, Piece[]>;
  /** The page's number (`Machine.digest`) when all of them were seen to be right, or undefined with one that came since. */
  seen: bigint | undefined;
};
/** A unit made of the units at `slots`, not in their place yet. */
type Merged = {
  readonly slots: readonly number[];
  readonly made: Made;
  /** When it was made. */
  readonly since: number;
};
type UnitFunction = (cpu: number, entry: number, fuel: number) => number;

/** Whether the engine has tail calls, which chaining from unit to unit needs. */
function hasTailCalls(): boolean {
  // (func (result i32) (return_call 0))
  const body = [
    0x00,
    0x61,
    0x73,
    0x6d,
    0x01,
    0,
    0,
    0,
    1,
    5,
    1,
    0x60,
    0,
    1,
    I32,
    3,
    2,
    1,
    0,
    10,
    6,
    1,
    4,
    0,
    0x12,
    0,
    0x0b
  ];
  return WebAssembly.validate(new Uint8Array(body));
}

/**
 * Whether the engine's `relaxed_madd` of doubles and of singles is a fused multiply-add.
 * WebAssembly lets it be that or a multiplication and an addition, as the processor has it, and
 * fixes which for as long as the program runs: one product whose lowest bit only the first keeps tells.
 */
function hasFused(): boolean {
  return ([true, false] as const).every((wide) => {
    const type = wide ? F64 : F32;
    const body = new Bytes().u32(0);
    for (const local of [0, 1, 2])
      body
        .byte(0x20)
        .u32(local)
        .byte(0xfd, wide ? 0x14 : 0x13);
    body.byte(0xfd, wide ? 0x87 : 0x85, 0x02, 0xfd, wide ? 0x21 : 0x1f, 0, 0x0b);
    const module = new Bytes().byte(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00);
    module.section(1, new Bytes().u32(1).byte(0x60).u32(3).byte(type, type, type).u32(1).byte(type));
    module.section(3, new Bytes().u32(1).u32(0));
    module.section(7, new Bytes().u32(1).name("f").byte(0x00).u32(0));
    module.section(10, new Bytes().u32(1).u32(body.length).append(body));
    const bytes = module.take();
    if (!WebAssembly.validate(bytes)) return false;
    const { f } = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports;
    const least = wide ? 2 ** -52 : 2 ** -23;
    // (1 + e)^2 - (1 + 2e) is e^2, which a product of its own would have rounded away.
    const near = 1 + least;
    return (f as (x: number, y: number, z: number) => number)(near, near, -(1 + 2 * least)) === least * least;
  });
}

/** Whether the engine lets a function use two memories. */
function hasTwoMemories(): boolean {
  const memory = [0x03, 1, 1];
  const body = [0, 0x41, 0, 0x28, INDEXED, ARENA, 0, 0x0b];
  const module = new Bytes().byte(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00);
  module.section(1, new Bytes().byte(1, 0x60, 0, 1, I32));
  module.section(3, new Bytes().byte(1, 0));
  module.section(5, new Bytes().byte(2, ...memory, ...memory));
  module.section(10, new Bytes().byte(1, body.length, ...body));
  return WebAssembly.validate(module.take());
}

type IdleLoop = (turns: number) => number;
/** Nothing in a loop, to make it count for much with the engine: it compiles a function well after so many bytes of loops. */
const IDLE_PADDING = 1024;

/** A function that is only the idle loop of a unit, to compare a unit's with. */
function idleLoop(): IdleLoop {
  const body = new Bytes().u32(0).byte(0x03, VOID);
  for (let count = 0; count < IDLE_PADDING; count += 1) body.byte(0x01);
  body.byte(0x20, 0, 0x41, 1, 0x6b, 0x22, 0, 0x0d, 0, 0x0b, 0x41, 0, 0x0b);
  const module = new Bytes().byte(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00);
  module.section(1, new Bytes().u32(1).byte(0x60).u32(1).byte(I32).u32(1).byte(I32));
  module.section(3, new Bytes().u32(1).u32(0));
  module.section(7, new Bytes().u32(1).name("f").byte(0x00).u32(0));
  module.section(10, new Bytes().u32(1).u32(body.length).append(body));
  return new WebAssembly.Instance(new WebAssembly.Module(module.take())).exports["f"] as IdleLoop;
}

function milliseconds(run: () => void): number {
  const started = performance.now();
  run();
  return performance.now() - started;
}

/** Told of every unit compiled: a name its bytes have, the module, and how many bytes. */
export type Keep = (name: string, module: WebAssembly.Module, bytes: number) => void;

/** A name for `bytes` that others seldom have. Nothing is found by it: see `CodeKeeper`. */
function nameOf(bytes: Uint8Array): string {
  const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2);
  let [a, b] = [0x811c_9dc5, 0x9e37_79b9];
  for (const word of words) {
    a = Math.imul(a ^ word, 0x0100_0193);
    b = Math.imul((b << 13) | (b >>> 19), 5) ^ word;
  }
  return `${bytes.byteLength} ${a >>> 0} ${b >>> 0}`;
}

/** The bytes whose changes are counted together. */
const CHURN_BYTES = 64;
/** So many changes of translated code in them are taken for a start that is over. */
const CHURN_FREE = 3;
/** And the most times the code is then visited often before it is translated again. */
const CHURN_MOST = 64;

/**
 * Code a program changes over and over, such as a call it points elsewhere. To translate it
 * costs more than it gives back before the next change. So after some changes the code is not
 * translated the next time it is visited often, after one more not the next two, and so on: a
 * program that is done changing it has it translated in the end.
 */
class Churn {
  readonly #changes = new Map<number, { count: number; skip: number }>();

  /** Translated code at `pc` was found changed. */
  note(pc: number): void {
    const place = Math.floor(pc / CHURN_BYTES);
    const seen = this.#changes.get(place) ?? { count: 0, skip: 0 };
    seen.count += 1;
    if (seen.count > CHURN_FREE) seen.skip = Math.min(CHURN_MOST, 2 ** (seen.count - CHURN_FREE - 1));
    this.#changes.set(place, seen);
  }

  /** Whether the code at `pc` is the interpreter's for now. */
  has(pc: number): boolean {
    return (this.#changes.get(Math.floor(pc / CHURN_BYTES))?.skip ?? 0) > 0;
  }

  /** The code at `pc` was visited often once more. */
  visit(pc: number): void {
    const seen = this.#changes.get(Math.floor(pc / CHURN_BYTES));
    if (seen !== undefined && seen.skip > 0) seen.skip -= 1;
  }

  clear(): void {
    this.#changes.clear();
  }
}

/** The pages `[start, end)` is on. */
function* pagesOf(start: number, end: number): Generator<number> {
  for (let page = Math.floor(start / PAGE); page * PAGE < end; page += 1) yield page;
}

export class Jit {
  readonly #machine: Machine;
  readonly #space: Space;
  readonly #maxPages: number;
  readonly #chain: boolean;
  /** How units reach shared memory, once the process holds some. */
  readonly #reach: Reach;
  readonly #keep: Keep | undefined;
  /** Whether units multiply and add with the engine's own instruction. */
  readonly #fused: boolean;
  readonly #table: WebAssembly.Table;
  /** Where the lookup table is in the guest's address space. */
  readonly #cache: number;
  /** Chains between two samples. */
  readonly #period: number;
  /** How much of the usual wait a merged unit gets to be compiled well. */
  readonly #patience: number;
  #hits = new Map<number, Hit>();
  /** The units by their slots, and the pages they were made from. */
  #made = new Map<number, Made>();
  #pages = new Map<number, CodePage>();
  /** Those of them nothing finds, as the program may not run a page of theirs for now. */
  #parked = new Set<number>();
  /** The slots of dropped units, and the samples between two units. */
  #free: number[] = [];
  #edges = new Map<number, number>();
  /** Merged units waiting to be compiled well, the slots of their parts, and when they were last asked. */
  #waiting: Merged[] = [];
  #frozen = new Set<number>();
  #asked = 0;
  /** The idle loop alone: compiled well, and before the engine was seen to have done that. */
  #yardstick: IdleLoop | undefined;
  #candidate: IdleLoop | undefined;
  /** Addresses by page a translation was tried from, which is not tried twice while the page stays as it is. */
  #tried = new Map<number, Set<number>>();
  readonly #churn = new Churn();
  /** Where this thread is among those that translate, for one that changes code. */
  readonly #place: number;
  #units = 0;
  #generation: number;
  /** Whether units are made for a hart that looks at its exception flags (`Machine.precise`). */
  #precise = false;
  /** While a unit is being made: the memory, and the instructions read from it. */
  #view: DataView;
  #decoded = new Map<number, Instruction>();
  /** The pages the space was told code is translated from. */
  readonly #noted = new Set<number>();
  /** Counters for a host that asks how the program ran. */
  readonly stats = { units: 0, blocks: 0, bytes: 0, flushes: 0, changes: 0, dropped: 0, merges: 0, compileMs: 0 };

  /**
   * A translator for the hart of `host`, whose memory may have `maxPages` pages; undefined when
   * there is no room for its lookup table. The options are for tests. `samplePeriod` and
   * `patience` have units merged soon: every so many chains a sample, and no wait with 0. With
   * `twoMemories` false units reach shared memory as on an engine whose functions have one.
   */
  static create(
    host: ElfHost,
    maxPages: number,
    options: {
      readonly samplePeriod?: number;
      readonly patience?: number;
      readonly twoMemories?: boolean;
      readonly fused?: boolean;
      readonly keep?: Keep;
    } = {}
  ): Jit | undefined {
    const place = host.space.joinTranslators();
    if (place === undefined) return undefined;
    host.translator = place;
    const cache = host.space.map(SCRATCH_BYTES);
    if (cache === undefined) return undefined;
    host.scratch = [cache, SCRATCH_BYTES];
    return new Jit(
      host.machine,
      host.space,
      maxPages,
      cache,
      place,
      options.samplePeriod ?? SAMPLE_PERIOD,
      options.patience ?? 1,
      options.twoMemories ?? hasTwoMemories(),
      options.fused ?? hasFused(),
      options.keep
    );
  }

  private constructor(
    machine: Machine,
    space: Space,
    maxPages: number,
    cache: number,
    place: number,
    period: number,
    patience: number,
    twoMemories: boolean,
    fused: boolean,
    keep: Keep | undefined
  ) {
    this.#keep = keep;
    this.#fused = fused;
    this.#machine = machine;
    this.#space = space;
    this.#maxPages = maxPages;
    this.#cache = cache;
    this.#place = place;
    this.#chain = hasTailCalls();
    this.#reach = twoMemories && machine.arena !== undefined ? "memory" : "calls";
    this.#table = new WebAssembly.Table({ element: "anyfunc", initial: 256 });
    this.#generation = space.codeGeneration;
    this.#view = machine.view;
    this.#period = period;
    this.#patience = patience;
    machine.view.setInt32(cache + COUNTDOWN, period, true);
  }

  /** Drops every translation, whatever the code is. */
  #flush(): void {
    this.#hits = new Map();
    this.#tried = new Map();
    this.#units = 0;
    this.#made = new Map();
    this.#pages = new Map();
    this.#parked = new Set();
    this.#free = [];
    this.#edges = new Map();
    this.#waiting = [];
    this.#frozen = new Set();
    for (let slot = 0; slot < this.#table.length; slot += 1) this.#table.set(slot, null);
    this.#machine.bytes.fill(0, this.#cache, this.#cache + SCRATCH_BYTES);
    this.#machine.view.setInt32(this.#cache + COUNTDOWN, this.#period, true);
    this.stats.flushes += 1;
  }

  /** Looks at what changed since the last time, up to the generation `now`. */
  #catchUp(now: number): void {
    const changes = this.#space.codeChanges(this.#generation, now);
    this.#generation = now;
    this.stats.changes += changes.length;
    if (changes.some(({ gone }) => gone)) return this.#flush();
    const pages = new Set<number>();
    for (const { first, last } of changes) {
      // Of all the code: what the program may not write is as it was. Where it took that away, or
      // put other pages, is a change of its own.
      if (last - first < this.#pages.size + this.#tried.size)
        for (let page = first; page <= last; page += 1) pages.add(page);
      else for (const page of this.#writable()) if (page >= first && page <= last) pages.add(page);
    }
    this.#check(pages);
  }

  /** The pages code was made from, or tried to be, that the program may write. */
  #writable(): number[] {
    const { rights } = this.#machine;
    return [...this.#pages.keys(), ...this.#tried.keys()].filter(
      (page) => rights.lacking(page * PAGE, 1, RIGHT.write) === undefined
    );
  }

  /** Drops the units on `pages` that are not of the code there is now, and parks those the program may not run. */
  #check(pages: ReadonlySet<number>): void {
    const machine = this.#machine;
    const { rights } = machine;
    const changed = new Set<number>();
    const barred = new Set<number>();
    for (const page of pages) {
      this.#tried.delete(page);
      const code = this.#pages.get(page);
      if (code === undefined) continue;
      if (rights.lacking(page * PAGE, 1, RIGHT.exec) !== undefined) {
        for (const slot of code.units.keys()) barred.add(slot);
        continue;
      }
      // The number first: what is written after it makes it another the next time.
      const seen = machine.digest(page);
      if (code.seen === seen) continue;
      code.seen = seen;
      const bytes = machine.bytes.subarray(page * PAGE, (page + 1) * PAGE);
      for (const [slot, pieces] of code.units)
        for (const { at, bytes: was } of pieces)
          for (let index = 0; index < was.length; index += 1) {
            if (bytes[at + index] === was[index]) continue;
            changed.add(slot);
            this.#churn.note(page * PAGE + at + index);
            // On with the next of the places changes are counted for.
            index += CHURN_BYTES - 1 - ((at + index) % CHURN_BYTES);
          }
    }
    for (const slot of changed) this.#drop(slot);
    for (const slot of barred) if (!changed.has(slot)) this.#park(slot);
    for (const slot of this.#parked) {
      const made = this.#made.get(slot);
      if (made === undefined || barred.has(slot)) continue;
      if (made.pages.some((page) => rights.lacking(page * PAGE, 1, RIGHT.exec) !== undefined)) continue;
      this.#parked.delete(slot);
      // Another unit may have been made of the same code in the meantime.
      if (made.starts.some((start) => this.#hits.has(start))) this.#drop(slot);
      else this.#find(made);
    }
  }

  /** Has nothing find the unit at `slot` any more. */
  #lose(slot: number): void {
    // One that waits to take the place of its parts stays away, and they stay.
    this.#waiting = this.#waiting.filter((merged) => {
      if (merged.made.slot !== slot) return true;
      for (const part of merged.slots) this.#frozen.delete(part);
      return false;
    });
    const { words } = this.#machine;
    for (const start of this.#made.get(slot)?.starts ?? []) {
      if (this.#hits.get(start)?.slot !== slot) continue;
      this.#hits.delete(start);
      // To be translated again, also where the page that changed is another of the unit's.
      this.#tried.get(Math.floor(start / PAGE))?.delete(start);
      const entry = (this.#cache + ((start >>> 1) & (CACHE_SLOTS - 1)) * 16) / 4;
      if (words[entry] === start) words.fill(0, entry, entry + 4);
    }
    for (const edge of this.#edges.keys())
      if (Math.floor(edge / 0x1_0000) === slot || edge % 0x1_0000 === slot) this.#edges.delete(edge);
  }

  /** Lets go of the unit at `slot`: its code is another now. */
  #drop(slot: number): void {
    const made = this.#made.get(slot);
    if (made === undefined) return;
    this.#lose(slot);
    // What is there now is as new code: counted from nothing.
    for (const start of made.starts) this.#cool(start);
    this.#release(made);
    this.stats.dropped += 1;
  }

  /** Counts the visits of `pc` from nothing. */
  #cool(pc: number): void {
    this.#machine.view.setUint16(this.#cache + CACHE_BYTES + ((pc >>> 1) & (CACHE_SLOTS - 1)) * 2, 0, true);
  }

  #park(slot: number): void {
    if (this.#parked.has(slot)) return;
    const waits = this.#waiting.some(({ made }) => made.slot === slot);
    this.#lose(slot);
    const made = this.#made.get(slot);
    if (waits && made !== undefined) this.#release(made);
    else this.#parked.add(slot);
  }

  /** Gives back the slot of a unit nothing finds. */
  #release(made: Made): void {
    const { slot } = made;
    for (const page of made.pages) {
      const code = this.#pages.get(page);
      code?.units.delete(slot);
      if (code?.units.size === 0) this.#pages.delete(page);
    }
    this.#made.delete(slot);
    this.#parked.delete(slot);
    this.#frozen.delete(slot);
    this.#table.set(slot, null);
    this.#free.push(slot);
  }

  /** `fence.i`: this hart is to see what the program wrote, which it can have where it may write. */
  #fence(): void {
    this.#check(new Set(this.#writable()));
  }

  /**
   * Runs the hart for about `budget` instructions, translated where it can be. Returns as the
   * interpreter does: an `EXIT` code, with `EXIT.budget` when nothing else stopped it.
   */
  run(budget: number): number {
    const machine = this.#machine;
    let left = budget;
    while (left > 0) {
      const generation = this.#space.codeGeneration;
      if (generation !== this.#generation) this.#catchUp(generation);
      if (this.#waiting.length > 0) this.#ask();
      const { pc } = machine;
      const before = machine.executed;
      // Translated code rounds to nearest even. A program that asks for another way seldom does for long.
      if (machine.rounds) {
        const exit = machine.run(Math.min(left, ROUNDING_FUEL));
        left -= Math.max(1, (machine.executed - before) >>> 0);
        if (exit === EXIT.flush) this.#fence();
        else if (exit !== EXIT.budget) return exit;
        continue;
      }
      // From the first look at the flags on units have to raise them, which the others did not.
      if (machine.precise !== this.#precise) {
        this.#precise = machine.precise;
        this.#flush();
      }
      const hit = this.#hits.get(pc);
      if (hit !== undefined) {
        // Here because nothing found `pc` in the table: now it is there.
        const entry = (this.#cache + ((pc >>> 1) & (CACHE_SLOTS - 1)) * 16) / 4;
        const { words } = machine;
        words[entry] = pc;
        words[entry + 1] = 0;
        words[entry + 2] = hit.slot;
        words[entry + 3] = hit.block;
        // A thread that changed code goes on once this one is out of what it had translated, or
        // sees here that it did.
        this.#space.passTranslated(this.#place);
        if (this.#space.codeGeneration !== this.#generation) {
          this.#space.passTranslated(this.#place);
          continue;
        }
        const why = hit.run(machine.cpu, hit.block, Math.min(left, MAX_FUEL));
        this.#space.passTranslated(this.#place);
        left -= Math.max(1, (machine.executed - before) >>> 0);
        if (why === LEFT.ecall) return EXIT.ecall;
        if (why >= LEFT.sample) this.#sample(why - LEFT.sample, machine.pc);
        if (why === LEFT.interpret) {
          const exit = machine.run(1);
          left -= 1;
          if (exit === EXIT.flush) this.#fence();
          else if (exit !== EXIT.budget) return exit;
        }
        continue;
      }
      // The interpreter counts the jumps it makes; this visit came from somewhere else.
      const heat = this.#cache + CACHE_BYTES + ((pc >>> 1) & (CACHE_SLOTS - 1)) * 2;
      const visits = (machine.view.getUint16(heat, true) + 1) & 0xffff;
      machine.view.setUint16(heat, visits, true);
      const hot = HOT * this.#caution;
      if (visits === hot && this.#warm(pc)) continue;
      const exit = machine.runWatched(
        Math.min(left, MAX_FUEL),
        this.#cache,
        this.#cache + CACHE_BYTES,
        CACHE_SLOTS,
        hot
      );
      left -= Math.max(1, (machine.executed - before) >>> 0);
      if (exit === EXIT.hot) this.#warm(machine.pc);
      else if (exit === EXIT.flush) this.#fence();
      else if (exit !== EXIT.budget && exit !== EXIT.jump) return exit;
    }
    return EXIT.budget;
  }

  /** How many times more often than at first code is to run before it is translated. */
  get #caution(): number {
    const { units } = this.stats;
    return units < WIDE ? 1 : units < 2 * WIDE ? COOLER : COOLER * COOLER;
  }

  /** Translates the code at `pc`, which is visited often, unless that was tried; true when `pc` is translated now. */
  #warm(pc: number): boolean {
    if (this.#hits.has(pc)) return false;
    if (this.#churn.has(pc)) {
      this.#churn.visit(pc);
      // To be counted as often as this once more.
      this.#cool(pc);
      return false;
    }
    const page = Math.floor(pc / PAGE);
    const tried = this.#tried.get(page);
    if (tried?.has(pc) === true) return false;
    if (tried === undefined) this.#tried.set(page, new Set([pc]));
    else tried.add(pc);
    if (this.#units >= MAX_UNITS) this.#flush();
    const started = performance.now();
    this.#translate(pc);
    this.stats.compileMs += performance.now() - started;
    return this.#hits.has(pc);
  }

  /** The instruction at `pc`, or undefined when nothing there can be one. */
  #read(pc: number): Instruction | undefined {
    const known = this.#decoded.get(pc);
    if (known !== undefined) return known;
    const view = this.#view;
    if (pc % 2 !== 0 || pc + 4 > view.byteLength) return undefined;
    // Before it is read: a thread that changes it from here on lets this one know.
    for (const page of pagesOf(pc, pc + 4)) {
      if (this.#noted.has(page)) continue;
      this.#noted.add(page);
      this.#space.noteCode(page * PAGE, (page + 1) * PAGE);
    }
    const low = view.getUint16(pc, true);
    const length = (low & 3) === 3 ? 4 : 2;
    // Left to the interpreter, which faults there. When a page is run no longer, all is translated anew.
    if (this.#machine.rights.lacking(pc, length, RIGHT.exec) !== undefined) return undefined;
    const raw = length === 4 ? view.getUint32(pc, true) | 0 : low;
    const insn = length === 4 ? raw : this.#machine.expand(low) | 0;
    if (insn === 0) return undefined;
    const at: Instruction = { pc, insn, raw, length, kind: kindOf({ pc, insn }, this.#precise) };
    this.#decoded.set(pc, at);
    return at;
  }

  /**
   * Whether the program ever jumped to `pc` outside translated code, by the interpreter's counts.
   * Counts are shared by the addresses of a slot, so this may say yes for one that was not.
   */
  #visited(pc: number): boolean {
    return this.#view.getUint16(this.#cache + CACHE_BYTES + ((pc >>> 1) & (CACHE_SLOTS - 1)) * 2, true) >= WARM;
  }

  /** The blocks reachable from `seed` by direct branches inside the window, in address order. */
  #discover(seed: number): Block[] {
    const [low, high] = [seed - WINDOW_BEFORE, seed + WINDOW_AFTER];
    const starts = new Set<number>();
    const work = [seed];
    let instructions = 0;
    while (work.length > 0 && starts.size < MAX_BLOCKS && instructions < MAX_INSTRUCTIONS) {
      const start = work.pop() as number;
      // Code another unit has stays that unit's: this one chains to it.
      if (starts.has(start) || this.#hits.has(start) || start < low || start >= high) continue;
      if (this.#churn.has(start)) continue;
      starts.add(start);
      for (let pc = start, length = 0; length < MAX_BLOCK_LENGTH; length += 1) {
        const at = this.#read(pc);
        if (at === undefined || this.#churn.has(pc)) break;
        instructions += 1;
        const { kind } = at;
        const next = pc + at.length;
        if (kind === "plain") {
          pc = next;
          if (length === MAX_BLOCK_LENGTH - 1) work.push(next);
          continue;
        }
        if (kind === "branch") {
          work.push(next);
          if (this.#visited(pc + immB(at.insn))) work.push(pc + immB(at.insn));
        } else if (kind === "jal") {
          if (this.#visited(pc + immJ(at.insn))) work.push(pc + immJ(at.insn));
          // Where the call returns to.
          if (rd(at.insn) !== 0) work.push(next);
        } else if (kind === "jalr") {
          if (rd(at.insn) !== 0) work.push(next);
        } else work.push(next);
        break;
      }
    }
    return this.#blocks(starts);
  }

  /** The blocks that start at `starts`, in address order: each ends at a jump, at the next start or at another unit's code. */
  #blocks(starts: ReadonlySet<number>): Block[] {
    const sorted = [...starts].sort((left, right) => left - right);
    return sorted.map((start, index) => {
      const block: Block = { start, instructions: [], end: start };
      const limit = sorted[index + 1] ?? Number.POSITIVE_INFINITY;
      for (let pc = start; pc < limit && block.instructions.length < MAX_BLOCK_LENGTH;) {
        const at = this.#read(pc);
        if (at === undefined || this.#churn.has(pc) || (pc !== start && this.#hits.has(pc))) break;
        block.instructions.push(at);
        pc += at.length;
        block.end = pc;
        if (at.kind !== "plain") break;
      }
      return block;
    });
  }

  #translate(seed: number): void {
    this.#view = this.#machine.view;
    this.#decoded.clear();
    const blocks = this.#discover(seed).filter((block) => block.instructions.length > 0);
    if (blocks.length === 0) return;
    this.#enter(this.#make(blocks).made);
  }

  /** A chain from the unit at slot `from` to `pc` was sampled: the two units are made one when that pays. */
  #sample(from: number, pc: number): void {
    this.#machine.view.setInt32(this.#cache + COUNTDOWN, this.#period, true);
    const to = this.#hits.get(pc)?.slot;
    if (to === undefined || to === from || this.#frozen.has(from) || this.#frozen.has(to)) return;
    const [low, high] = from < to ? [from, to] : [to, from];
    const key = low * 0x1_0000 + high;
    const count = (this.#edges.get(key) ?? 0) + 1;
    this.#edges.set(key, count);
    const sizeOf = (slot: number): number => this.#made.get(slot)?.starts.length ?? 0;
    let size = sizeOf(low) + sizeOf(high);
    const large = size > MAX_MERGED_BLOCKS;
    const limit = large ? LARGE_MERGED_BLOCKS : MAX_MERGED_BLOCKS;
    // Too large together never comes true, so the pair is not looked at again.
    if (size > limit || count * BLOCKS_PER_SAMPLE < size * (large ? LARGE_SAMPLES : 1) * this.#caution) return;
    // With them, the units either was seen to chain with, the most often first: a merge
    // translates all of it again, so it takes what it can at once.
    const group = new Set([low, high]);
    for (let grown = true; grown;) {
      grown = false;
      const near = [...this.#edges]
        .map(([edge, seen]) => [Math.floor(edge / 0x1_0000), edge % 0x1_0000, seen] as const)
        .filter(([a, b, seen]) => seen >= NEAR_SAMPLES && group.has(a) !== group.has(b))
        .sort((left, right) => right[2] - left[2]);
      for (const [a, b] of near) {
        const other = group.has(a) ? b : a;
        if (group.has(other) || this.#frozen.has(other) || size + sizeOf(other) > limit) continue;
        group.add(other);
        size += sizeOf(other);
        grown = true;
      }
    }
    const started = performance.now();
    this.#merge([...group]);
    this.stats.compileMs += performance.now() - started;
  }

  /** Makes one unit of all the blocks of the units at `slots`, to take their place when it is compiled well. */
  #merge(slots: readonly number[]): void {
    const starts = new Set(slots.flatMap((slot) => this.#made.get(slot)?.starts ?? []));
    this.#view = this.#machine.view;
    this.#decoded.clear();
    const blocks = this.#blocks(starts).filter((block) => block.instructions.length > 0);
    const { made, bytes } = this.#make(blocks);
    const merged: Merged = { slots, made, since: performance.now() };
    if (this.#patience === 0) return this.#replace(merged);
    this.#spin(made.run, 1, Math.min(0x1_0000, Math.ceil(WARM_BYTES / bytes)));
    this.#fast();
    for (const part of slots) this.#frozen.add(part);
    this.#waiting.push(merged);
  }

  /**
   * Runs the idle loop of a unit: `wide` turns around the whole function, each with `turns`
   * turns of a loop of its own, and no instruction of the program. Returns the milliseconds.
   */
  #spin(run: UnitFunction, turns: number, wide: number): number {
    const { view, cpu } = this.#machine;
    view.setInt32(this.#cache + SPIN, turns, true);
    const started = performance.now();
    run(cpu, IDLE, wide);
    return performance.now() - started;
  }

  /** What `PROBE_TURNS` turns of an idle loop take now when it is compiled well; undefined until the engine has compiled one of ours well. */
  #fast(): number | undefined {
    if (this.#yardstick === undefined) {
      if (this.#candidate === undefined) {
        this.#candidate = idleLoop();
        this.#candidate(Math.ceil(WARM_BYTES / IDLE_PADDING));
        return undefined;
      }
      const candidate = this.#candidate;
      // A function made just now is compiled badly, once it has been called.
      const fresh = idleLoop();
      fresh(1);
      const [slow, now] = [milliseconds(() => fresh(PROBE_TURNS)), milliseconds(() => candidate(PROBE_TURNS))];
      if (now > slow * FAST) return undefined;
      this.#yardstick = candidate;
    }
    const yardstick = this.#yardstick;
    return milliseconds(() => yardstick(PROBE_TURNS));
  }

  /** Puts the merged units that are compiled well by now, or have waited long, in the place of their parts. */
  #ask(): void {
    const now = performance.now();
    if (now - this.#asked < PROBE_INTERVAL_MS) return;
    this.#asked = now;
    const waiting = this.#waiting;
    this.#waiting = [];
    const fast = this.#fast();
    for (const merged of waiting) {
      const patience = (PATIENCE_MS + merged.made.starts.length * PATIENCE_MS_PER_BLOCK) * this.#patience;
      const well = fast !== undefined && this.#spin(merged.made.run, PROBE_TURNS, 1) < fast * AS_FAST;
      if (well || now - merged.since >= patience) this.#replace(merged);
      else this.#waiting.push(merged);
    }
  }

  /** Drops the parts of `merged` and enters it: they chain to each other no more. */
  #replace(merged: Merged): void {
    const { slots, made } = merged;
    // What was seen between the parts and the others is between the new unit and them.
    const outside = new Map<number, number>();
    for (const [edge, seen] of [...this.#edges]) {
      const [a, b] = [Math.floor(edge / 0x1_0000), edge % 0x1_0000];
      if (!slots.includes(a) && !slots.includes(b)) continue;
      this.#edges.delete(edge);
      if (slots.includes(a) && slots.includes(b)) continue;
      const other = slots.includes(a) ? b : a;
      outside.set(other, (outside.get(other) ?? 0) + seen);
    }
    for (const [other, seen] of outside)
      this.#edges.set(Math.min(made.slot, other) * 0x1_0000 + Math.max(made.slot, other), seen);
    for (const slot of slots) {
      const part = this.#made.get(slot);
      if (part === undefined) continue;
      // Nothing may find the old unit again.
      this.#lose(slot);
      this.#release(part);
    }
    this.#enter(made);
    this.stats.merges += 1;
    this.#space.noteMerge();
  }

  /** Enters a new unit for its blocks. */
  #enter(made: Made): void {
    this.#find(made);
    this.stats.units += 1;
    this.stats.blocks += made.starts.length;
  }

  /** From now on the unit is found. */
  #find({ starts, run, slot }: Made): void {
    for (const [block, start] of starts.entries()) this.#hits.set(start, { run, block, slot });
  }

  /** What a unit at `slot` of `blocks` is made from, for a change of it to be seen. */
  #keepCode(slot: number, run: UnitFunction, blocks: readonly Block[]): Made {
    const pieces = new Map<number, Piece[]>();
    for (let index = 0; index < blocks.length;) {
      const { start } = blocks[index] as Block;
      const instructions: Instruction[] = [];
      let end = start;
      do {
        const block = blocks[index] as Block;
        instructions.push(...block.instructions);
        ({ end } = block);
        index += 1;
      } while (blocks[index]?.start === end);
      // What the decoder read, which memory may hold no more.
      const bytes = new Uint8Array(end - start);
      for (const { pc, raw, length } of instructions)
        for (let at = 0; at < length; at += 1) bytes[pc - start + at] = raw >>> (at * 8);
      for (const page of pagesOf(start, end)) {
        const low = Math.max(start, page * PAGE);
        const piece = { at: low - page * PAGE, bytes: bytes.slice(low - start, (page + 1) * PAGE - start) };
        const others = pieces.get(page);
        if (others === undefined) pieces.set(page, [piece]);
        else others.push(piece);
      }
    }
    for (const [page, ofPage] of pieces) {
      const code = this.#pages.get(page);
      if (code === undefined) this.#pages.set(page, { units: new Map([[slot, ofPage]]), seen: undefined });
      else {
        code.units.set(slot, ofPage);
        code.seen = undefined;
      }
    }
    const made = { slot, run, starts: blocks.map(({ start }) => start), pages: [...pieces.keys()] };
    this.#made.set(slot, made);
    return made;
  }

  /** Makes a unit of `blocks`, which are in address order, at a slot of the table; nothing finds it yet. */
  #make(blocks: readonly Block[]): { made: Made; bytes: number } {
    const seed = blocks[0]?.start ?? 0;
    const { base, arena } = this.#machine;
    const starts = new Map(blocks.map((block, index) => [block.start, index]));
    const unit = new Unit(starts, this.#machine, this.#space.shares ? this.#reach : "none", this.#fused, this.#precise);
    const slot = this.#free.pop() ?? this.#units++;
    blocks.forEach((block, index) => {
      unit.start(index);
      const { accesses } = groupsOf(block.instructions);
      // The end of this block's wrapper: its code starts here.
      unit.op(0x0b);
      unit.get(L.count).const32(block.instructions.length).op(0x6a).set(L.count);
      let open = true;
      for (const [place, at] of block.instructions.entries()) {
        const { insn, pc } = at;
        unit.here = accesses[place];
        const next = pc + at.length;
        const { kind } = at;
        if (kind === "plain") {
          if (!plain(unit, at, this.#precise)) throw new Error(`no translation for ${(insn >>> 0).toString(16)}`);
          continue;
        }
        open = false;
        unit.settleAll();
        if (kind === "branch") {
          unit
            .x(rs1(insn))
            .x(rs2(insn))
            .op(BRANCH[f3(insn)] ?? 0x51);
          unit
            .if()
            .goto(pc + immB(insn))
            .end();
          if (starts.get(next) !== index + 1) unit.goto(next);
          else open = true;
        } else if (kind === "jal") {
          unit
            .const64(next)
            .setX(rd(insn))
            .goto(pc + immJ(insn));
        } else if (kind === "jalr") {
          unit.x(rs1(insn)).const64(immI(insn)).op(0x7c).const64(-2).op(0x83).set(L.pc);
          unit
            .const64(next)
            .setX(rd(insn))
            .indirect(base + this.#cache);
        } else if (kind === "ecall") unit.leaveAt(next, LEFT.ecall);
        else unit.leaveAt(pc, LEFT.interpret);
      }
      unit.settleAll();
      // A block that ran into the next one's start, or stopped at the length limit or at bytes that are no instruction.
      if (open && starts.get(block.end) !== index + 1) unit.goto(block.end);
    });
    const bytes = this.#assemble(unit, blocks.length);
    let run: UnitFunction;
    try {
      const module = new WebAssembly.Module(bytes);
      const instance = new WebAssembly.Instance(module, {
        e: {
          s: slot,
          m: this.#machine.memory,
          t: this.#table,
          ...(unit.reach === "calls" ? this.#machine.far : {}),
          ...Object.fromEntries(unit.helpers.map((name) => [name, this.#machine.helpers[name]])),
          ...(unit.reach === "memory" && arena !== undefined ? { a: arena } : {})
        }
      });
      run = instance.exports["f"] as UnitFunction;
      this.#keep?.(nameOf(bytes), module, bytes.byteLength);
    } catch (error) {
      if (error instanceof WebAssembly.CompileError || error instanceof WebAssembly.LinkError) {
        throw new Error(`the translation of ${seed.toString(16)} is not valid: ${error.message}`, { cause: error });
      }
      throw error;
    }
    if (slot >= this.#table.length) this.#table.grow(Math.max(256, this.#table.length));
    this.#table.set(slot, run as unknown as (...args: unknown[]) => unknown);
    this.stats.bytes += bytes.byteLength;
    return { made: this.#keepCode(slot, run, blocks), bytes: bytes.byteLength };
  }

  /** The module around a unit's code: the registers in, the dispatch, and the registers out. */
  #assemble(unit: Unit, count: number): Uint8Array<ArrayBuffer> {
    const body = new Bytes();
    // Locals: 31 registers and 6 temporaries of 64 bits, 5 of 32 bits, one double, and those the unit asked for.
    const { more } = unit;
    body
      .u32(3 + more.length)
      .u32(37)
      .byte(I64)
      .u32(5)
      .byte(I32)
      .u32(1)
      .byte(F64);
    for (const type of more) body.u32(1).byte(type);
    const registers = [...Array.from({ length: 31 }, (_, index) => index + 1)].filter(
      (reg) => (unit.touched & (1 << reg)) !== 0
    );
    for (const reg of registers)
      body
        .byte(0x20)
        .u32(L.cpu)
        .byte(0x29, 0)
        .u32(CPU.x + reg * 8)
        .byte(0x21)
        .u32(L.x + reg);
    const floats = [...Array.from({ length: 32 }, (_, index) => index)].filter(
      (reg) => (unit.floats & (1 << reg)) !== 0
    );
    for (const reg of floats)
      body
        .byte(0x20)
        .u32(L.cpu)
        .byte(0x2b, 0)
        .u32(CPU.f + reg * 8)
        .byte(0x21)
        .u32(unit.float(reg));
    const { flags } = unit;
    if (flags !== undefined) body.byte(0x20).u32(L.cpu).byte(0x28, 0).u32(CPU.fcsr).byte(0x21).u32(flags);
    // block $exit, loop $dispatch, one block per entry, and the table of entries.
    body.byte(0x02, VOID, 0x03, VOID);
    for (let index = 0; index <= count; index += 1) body.byte(0x02, VOID);
    body.byte(0x20).u32(L.entry).byte(0x0e).u32(count);
    for (let index = 0; index < count; index += 1) body.u32(index);
    // The default, for an entry no block has: the idle loop, after the blocks.
    body.u32(count);
    body.append(unit.code);
    // The last block's code falls to the end of its wrapper only if it was not closed, which `#make` does not leave.
    body.byte(0x00, 0x0b);
    // The idle loop (see `#spin`): turns of its own, then one around the function while the fuel lasts.
    const turns = this.#machine.base + this.#cache + SPIN;
    body
      .byte(0x41)
      .signed(turns | 0)
      .byte(0x28, 0, 0, 0x21)
      .u32(L.wa);
    body.byte(0x03, VOID, 0x20).u32(L.wa).byte(0x41, 1, 0x6b, 0x22).u32(L.wa).byte(0x0d, 0, 0x0b);
    body.byte(0x20).u32(L.fuel).byte(0x41, 1, 0x6b, 0x22).u32(L.fuel).byte(0x41, 0, 0x4a, 0x0d, 0);
    body.byte(0x41, 0, 0x0f);
    body.byte(0x0b, 0x0b);
    for (const reg of registers.filter((reg) => (unit.written & (1 << reg)) !== 0))
      body
        .byte(0x20)
        .u32(L.cpu)
        .byte(0x20)
        .u32(L.x + reg)
        .byte(0x37, 0)
        .u32(CPU.x + reg * 8);
    for (const reg of floats.filter((reg) => (unit.floatsWritten & (1 << reg)) !== 0))
      body
        .byte(0x20)
        .u32(L.cpu)
        .byte(0x20)
        .u32(unit.float(reg))
        .byte(0x39, 0)
        .u32(CPU.f + reg * 8);
    if (flags !== undefined) body.byte(0x20).u32(L.cpu).byte(0x20).u32(flags).byte(0x36, 0).u32(CPU.fcsr);
    body.byte(0x20).u32(L.cpu).byte(0x20).u32(L.pc).byte(0x37, 0).u32(CPU.pc);
    body.byte(0x20).u32(L.cpu).byte(0x20).u32(L.cpu).byte(0x29, 0).u32(CPU.executed);
    body.byte(0x20).u32(L.count).byte(0xad, 0x7c, 0x37, 0).u32(CPU.executed);
    body.byte(0x20).u32(L.code).byte(0x41).signed(LEFT.chain).byte(0x46, 0x04, VOID);
    if (this.#chain) {
      // With fuel left, the unit that has the target runs next, without a return to the host.
      body.byte(0x20).u32(L.fuel).byte(0x20).u32(L.count).byte(0x6b, 0x22).u32(L.fuel).byte(0x41, 0, 0x4a, 0x04, VOID);
      // One chain in `SAMPLE_PERIOD` tells `run` which unit it left.
      const countdown = this.#machine.base + this.#cache + COUNTDOWN;
      body
        .byte(0x41)
        .signed(countdown | 0)
        .byte(0x41)
        .signed(countdown | 0)
        .byte(0x28, 0, 0, 0x41, 1, 0x6b, 0x22)
        .u32(L.wa);
      body
        .byte(0x36, 0, 0, 0x20)
        .u32(L.wa)
        .byte(0x45, 0x04, VOID, 0x23, 0, 0x41)
        .signed(LEFT.sample)
        .byte(0x6a, 0x0f, 0x0b);
      body
        .byte(0x20)
        .u32(L.pc)
        .byte(0xa7, 0x41, 1, 0x76, 0x41)
        .signed(CACHE_SLOTS - 1)
        .byte(0x71, 0x41, 4, 0x74);
      body
        .byte(0x41)
        .signed((this.#machine.base + this.#cache) | 0)
        .byte(0x6a, 0x22)
        .u32(L.slot);
      body.byte(0x29, 0, 0).byte(0x20).u32(L.pc).byte(0x51, 0x04, VOID);
      body.byte(0x20).u32(L.cpu).byte(0x20).u32(L.slot).byte(0x28, 0, 12).byte(0x20).u32(L.fuel);
      body.byte(0x20).u32(L.slot).byte(0x28, 0, 8).byte(0x13, 0, 0);
      body.byte(0x0b, 0x0b);
    }
    body.byte(0x41).signed(LEFT.dispatch).byte(0x0f, 0x0b);
    body.byte(0x20).u32(L.code).byte(0x0b);

    const module = new Bytes().byte(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00);
    const calls = unit.reach === "calls";
    const types = new Bytes()
      .u32((calls ? 1 + FAR_COUNT : 1) + unit.helpers.length)
      .byte(0x60)
      .u32(3)
      .byte(I32, I32, I32)
      .u32(1)
      .byte(I32);
    const imports = new Bytes().u32((calls ? 3 + FAR_COUNT : unit.reach === "memory" ? 4 : 3) + unit.helpers.length);
    if (calls) {
      // The emulator's `rv_far_can`, `rv_far_load` and `rv_far_store`, as functions 0 to 2 (`FAR`).
      types.byte(0x60).u32(3).byte(I64, I32, I32).u32(1).byte(I32);
      types.byte(0x60).u32(2).byte(I64, I32).u32(1).byte(I64);
      types.byte(0x60).u32(3).byte(I64, I32, I64).u32(0);
      ["can", "load", "store"].forEach((name, index) =>
        imports
          .name("e")
          .name(name)
          .byte(0x00)
          .u32(index + 1)
      );
    }
    unit.helpers.forEach((name, index) => {
      const [takes, gives] = HELPERS[name];
      types
        .byte(0x60)
        .u32(takes.length)
        .byte(...takes)
        .u32(1)
        .byte(gives);
      imports
        .name("e")
        .name(name)
        .byte(0x00)
        .u32((calls ? 1 + FAR_COUNT : 1) + index);
    });
    module.section(1, types);
    imports.name("e").name("m").byte(0x02, 0x03).u32(1).u32(this.#maxPages);
    // Imported after the process's own, so it is memory `ARENA`.
    if (unit.reach === "memory") imports.name("e").name("a").byte(0x02, 0x03).u32(1).u32(ARENA_PAGES);
    imports.name("e").name("t").byte(0x01, 0x70, 0x00).u32(0);
    // The slot, as a constant.
    imports.name("e").name("s").byte(0x03, I32, 0x00);
    module.section(2, imports);
    module.section(3, new Bytes().u32(1).u32(0));
    module.section(
      7,
      new Bytes()
        .u32(1)
        .name("f")
        .byte(0x00)
        .u32((calls ? FAR_COUNT : 0) + unit.helpers.length)
    );
    module.section(10, new Bytes().u32(1).u32(body.length).append(body));
    return module.take();
  }
}
