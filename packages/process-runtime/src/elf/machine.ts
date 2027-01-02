/**
 * One RV64GC hart and the memory it runs on: an instance of crates/rv64-emu. The guest's address
 * space is a span of that memory, so system calls read and write it in place. A guest thread is
 * another hart, in another instance over the same memory.
 */
import { ARENA_PAGES, type Emulator } from "../../../browser-host/src/kernel/cpu-emulator.ts";
import { farImports } from "./far.ts";
import { PAGE } from "./page.ts";
import { Rights, TABLES, tablesAt } from "./rights.ts";
import type { Tables } from "./rights.ts";
import { WINDOW_SIZE } from "./window.ts";

/** Why `run` returned; the codes of `Exit` in crates/rv64-emu/src/lib.rs. */
export const EXIT = { budget: 0, ecall: 1, break: 2, illegal: 3, fault: 4, flush: 5, jump: 6, hot: 7 } as const;

/** Register numbers by their ABI names. */
export const REG = { ra: 1, sp: 2, tp: 4, a0: 10, a1: 11, a2: 12, a3: 13, a4: 14, a5: 15, a7: 17 } as const;

/** Offsets in the `Cpu` struct of crates/rv64-emu/src/lib.rs. */
const CPU = {
  x: 0,
  f: 256,
  pc: 512,
  fcsr: 520,
  fault: 528,
  reservation: 536,
  executed: 544,
  vectors: 560,
  vstart: 568,
  size: 1112
} as const;

const WASM_PAGE = 65_536;
const TWO_32 = 2 ** 32;
/** Room for the emulator's own allocations, which it makes once, before the guest's space. */
const SPARE_PAGES = 16;
/**
 * What is between the emulator's pages and the guest's space: the rights of each page the space
 * and the window may have and the kinds of the same (elf/rights.ts), and a page for the size.
 * Only what of it is used takes memory.
 */
const OWN_PAGES = TWO_32 / PAGE;
const WINDOW_PAGES = WINDOW_SIZE / PAGE;
const TABLE_BYTES = (OWN_PAGES + WINDOW_PAGES) * TABLES.length;
const TABLE_PAGES = TABLE_BYTES / WASM_PAGE + 1;
/**
 * What a process's address space is made at first, when it may be as large: an engine on Windows
 * takes every byte a memory has from what the machine can promise, used or not (docs/design/
 * address-space.md). It holds a small program, its heap's room, its stack and its libraries.
 */
const FIRST_SIZE = 384 << 20;
/** An engine that cannot reserve this many pages for a memory is not asked for fewer. */
const LEAST_PAGES = 1024;
/**
 * What a thread's instance runs on: the emulator's stack, with the hart's registers above it.
 * The interpreter's frames are shallow; this is many times what they need.
 */
const HART_STACK = 192 * 1024;
/** Bytes of guest address space a thread's hart takes for `HART_STACK` and its registers. */
export const HART_BLOCK = HART_STACK + 4096;

type Exports = {
  readonly rv_init: (base: number, own: number, window: number) => number;
  readonly rv_cpu: () => number;
  readonly rv_far_can: WebAssembly.ExportValue;
  readonly rv_far_load: WebAssembly.ExportValue;
  readonly rv_far_store: WebAssembly.ExportValue;
  readonly helpers: Helpers;
  readonly rv_run: (cpu: number, budget: number) => number;
  readonly rv_run_watched: (
    cpu: number,
    budget: number,
    cache: number,
    heat: number,
    slots: number,
    hot: number
  ) => number;
  readonly rv_expand: (compressed: number) => number;
  readonly rv_digest: (at: number) => bigint;
  readonly stack: WebAssembly.Global;
};

/** The emulator's functions for translated code that computes with floating point (crates/rv64-emu/src/wasm.rs). */
const HELPERS = {
  fused: "rv_fused",
  fusedFlags: "rv_fused_flags",
  fusedSingle: "rv_fused_single",
  fusedSingleFlags: "rv_fused_single_flags",
  flags: "rv_flags",
  flagsSingle: "rv_flags_single",
  flagsToInteger: "rv_flags_to_integer",
  flagsOfInteger: "rv_flags_of_integer",
  compute: "rv_compute",
  vectorMemory: "rv_vector_memory"
} as const;
export type Helper = keyof typeof HELPERS;
type Helpers = Readonly<Record<Helper, WebAssembly.ExportValue>>;

function helpersOf(exports: WebAssembly.Exports): Helpers {
  const entries = Object.entries(HELPERS).map(([name, symbol]) => {
    const helper = exports[symbol];
    if (typeof helper !== "function") throw new TypeError(`the rv64 emulator has no ${symbol}`);
    return [name, helper] as const;
  });
  return Object.fromEntries(entries) as Helpers;
}

function instantiate(emulator: Emulator, module: WebAssembly.Module, memory: WebAssembly.Memory): Exports {
  const far = farImports(emulator.arena, ARENA_PAGES);
  const { exports } = new WebAssembly.Instance(module, { env: { memory }, far });
  const { rv_init: init, rv_cpu: cpu, rv_run: run, __stack_pointer: stack } = exports;
  const { rv_run_watched: runWatched, rv_expand: expand, rv_digest: digest } = exports;
  if (
    typeof init !== "function" ||
    typeof cpu !== "function" ||
    typeof run !== "function" ||
    typeof runWatched !== "function" ||
    typeof expand !== "function" ||
    typeof digest !== "function" ||
    typeof exports["rv_far_can"] !== "function" ||
    typeof exports["rv_far_load"] !== "function" ||
    typeof exports["rv_far_store"] !== "function" ||
    !(stack instanceof WebAssembly.Global)
  ) {
    throw new TypeError("the module is not the rv64 emulator");
  }
  return {
    rv_init: init as Exports["rv_init"],
    rv_cpu: cpu as Exports["rv_cpu"],
    rv_far_can: exports["rv_far_can"],
    rv_far_load: exports["rv_far_load"],
    rv_far_store: exports["rv_far_store"],
    helpers: helpersOf(exports),
    rv_run: run as Exports["rv_run"],
    rv_run_watched: runWatched as Exports["rv_run_watched"],
    rv_expand: expand as Exports["rv_expand"],
    rv_digest: digest as Exports["rv_digest"],
    stack
  };
}

/**
 * A shared memory of `pages` pages that may grow to `most`, or to half of that and so on where
 * the engine cannot reserve so much; undefined when it has none to give.
 */
function reserve(pages: number, most: number): { memory: WebAssembly.Memory; maxPages: number } | undefined {
  for (let maxPages = most; maxPages >= Math.max(pages, LEAST_PAGES); maxPages = Math.floor(maxPages / 2)) {
    try {
      return { memory: new WebAssembly.Memory({ initial: pages, maximum: maxPages, shared: true }), maxPages };
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  return undefined;
}

/** Grows `memory` by `pages`; false when the engine refuses. */
function grown(memory: WebAssembly.Memory, pages: number): boolean {
  try {
    memory.grow(pages);
    return true;
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}

/** The tables of a process whose guest's space is at `base`: right before it, with the page of the size between. */
function tablesUnder(base: number): Machine["tables"] {
  const at = base - TABLE_PAGES * WASM_PAGE;
  return { own: tablesAt(at, OWN_PAGES), window: tablesAt(at + OWN_PAGES * TABLES.length, WINDOW_PAGES) };
}

export class Machine {
  /** The memory every hart of the process runs on. */
  readonly memory: WebAssembly.Memory;
  /** Where guest address 0 is in `memory`. */
  readonly base: number;
  /** The memory processes share (elf/window.ts), on a host that gave one. */
  readonly arena: WebAssembly.Memory | undefined;
  readonly #exports: Exports;
  /** Where this hart's registers are in `memory`. */
  readonly cpu: number;
  /** What the program may do with each page of its own, and of the memory processes share. */
  readonly rights: Rights;
  readonly windowRights: Rights;
  /** Where the bytes of the two are in `memory`, for translated code. */
  readonly tables: { readonly own: Tables; readonly window: Tables };
  #limit: number;
  /** The word with the size, which every thread of the process reads. */
  readonly #extent: Int32Array;
  readonly #regs: DataView;
  #bytes: Uint8Array | undefined;
  #view: DataView | undefined;
  #words: Int32Array | undefined;

  /**
   * A machine for a process's first thread, whose zeroed address space may grow to `limit`
   * bytes, or to less where the engine cannot reserve them; undefined when it can have no memory.
   */
  static create(emulator: Emulator, limit: number): Machine | undefined {
    const used = emulator.pages + SPARE_PAGES;
    const own = used + TABLE_PAGES;
    // All that is the emulator's and the runner's goes first, so that the guest's space is last and can grow.
    const reserved = reserve(emulator.pages, emulator.maxPages);
    if (reserved === undefined) return undefined;
    const { memory, maxPages } = reserved;
    const exports = instantiate(emulator, emulator.process, memory);
    const base = own * WASM_PAGE;
    const { own: table, window } = tablesUnder(base);
    if (exports.rv_init(base, table.all, window.all) !== 1) return undefined;
    const taken = memory.buffer.byteLength / WASM_PAGE;
    if (taken > used) throw new TypeError("the emulator's tables are larger than the room kept for them");
    if (!grown(memory, own - taken)) return undefined;
    const most = Math.min(Math.ceil(limit / WASM_PAGE), maxPages - own) * WASM_PAGE;
    const machine = new Machine(emulator, exports, memory, base, most, exports.rv_cpu() >>> 0);
    // Refused, it grows by what the program needs and no more.
    machine.grow(Math.min(most, FIRST_SIZE));
    return machine;
  }

  /**
   * A machine for a later thread of the process whose first thread made `memory`: the hart whose
   * block of `HART_BLOCK` bytes is at guest address `block`, which `spawn` filled.
   */
  static thread(emulator: Emulator, memory: WebAssembly.Memory, base: number, limit: number, block: number): Machine {
    const exports = instantiate(emulator, emulator.thread, memory);
    // The stack grows down from under the registers.
    exports.stack.value = base + block + HART_STACK;
    return new Machine(emulator, exports, memory, base, limit, base + block + HART_STACK);
  }

  private constructor(
    emulator: Emulator,
    exports: Exports,
    memory: WebAssembly.Memory,
    base: number,
    limit: number,
    cpu: number
  ) {
    this.arena = emulator.arena;
    this.#exports = exports;
    this.memory = memory;
    this.base = base;
    this.#limit = limit;
    this.cpu = cpu;
    this.tables = tablesUnder(base);
    this.rights = new Rights(memory.buffer, this.tables.own, OWN_PAGES);
    this.windowRights = new Rights(memory.buffer, this.tables.window, WINDOW_PAGES);
    this.#extent = new Int32Array(memory.buffer, base - WASM_PAGE, 1);
    // The buffer of a shared memory stays good when the memory grows: it is only shorter than the next.
    this.#regs = new DataView(this.#buffer(cpu + CPU.size), cpu, CPU.size);
  }

  /** Bytes of guest address space there is memory for now; nothing past them may be given any right until `grow`. */
  get size(): number {
    return Atomics.load(this.#extent, 0) >>> 0;
  }

  /** Bytes of guest address space there may be. */
  get limit(): number {
    return this.#limit;
  }

  /** Makes the limit no more than `limit`: a forked child has its parent's. */
  restrict(limit: number): void {
    this.#limit = Math.min(this.#limit, limit);
  }

  /**
   * Sees to it that the address space has the bytes up to `end`; false when it may not or the
   * engine refuses. It doubles, so that a program that maps much grows it a few times and not
   * at every mapping. One thread of the process at a time calls this (`Space`'s lock).
   */
  grow(end: number): boolean {
    const { size } = this;
    if (end <= size) return true;
    if (end > this.#limit) return false;
    const needed = Math.ceil(end / WASM_PAGE) * WASM_PAGE;
    const generous = Math.max(needed, Math.min(size * 2, this.#limit));
    for (const target of new Set([generous, needed])) {
      if (!grown(this.memory, (target - size) / WASM_PAGE)) continue;
      Atomics.store(this.#extent, 0, target);
      return true;
    }
    return false;
  }

  /**
   * Sets up the hart of a new thread in the block at guest address `block`: this hart's
   * registers as `clone` leaves them in the child, which returns 0 on the stack and with the
   * thread pointer it was given.
   */
  spawn(block: number, stack: number, tls: number | undefined): void {
    const at = this.base + block + HART_STACK;
    const buffer = this.#buffer(at + CPU.size);
    new Uint8Array(buffer, at, CPU.size).set(new Uint8Array(buffer, this.cpu, CPU.size));
    const regs = new DataView(buffer, at, CPU.size);
    regs.setBigUint64(CPU.x + REG.a0 * 8, 0n, true);
    regs.setBigUint64(CPU.x + REG.sp * 8, BigInt(stack), true);
    if (tls !== undefined) regs.setBigUint64(CPU.x + REG.tp * 8, BigInt(tls), true);
    regs.setBigUint64(CPU.reservation, 0xffff_ffff_ffff_ffffn, true);
    regs.setBigUint64(CPU.executed, 0n, true);
    // As after any system call nothing is promised of the vector registers, and Linux has a
    // thread start as if it had never used them.
    regs.setUint32(CPU.vectors, Math.min(regs.getUint32(CPU.vectors, true), VECTORS.allowed), true);
  }

  /**
   * What translated code calls for an address outside the process's own space, on an engine
   * whose functions have one memory: whether it is shared memory the program may use, a load
   * from it and a store to it (crates/rv64-emu).
   */
  get far(): {
    readonly can: WebAssembly.ExportValue;
    readonly load: WebAssembly.ExportValue;
    readonly store: WebAssembly.ExportValue;
  } {
    const { rv_far_can: can, rv_far_load: load, rv_far_store: store } = this.#exports;
    return { can, load, store };
  }

  /** What translated code calls for floating point, by the names of `HELPERS`. */
  get helpers(): Helpers {
    return this.#exports.helpers;
  }

  /**
   * The memory's buffer, with at least `end` bytes. When another thread grew the memory the
   * engine tells this one a moment later, and until then its buffer is the one before; growing
   * by nothing makes it look.
   */
  #buffer(end: number): ArrayBufferLike {
    if (this.memory.buffer.byteLength < end) this.memory.grow(0);
    return this.memory.buffer;
  }

  /** The views of an address space that grew, in this thread or another, are made again. */
  #refresh(): void {
    const { size } = this;
    if (this.#bytes?.byteLength === size) return;
    const buffer = this.#buffer(this.base + size);
    this.#bytes = new Uint8Array(buffer, this.base, size);
    this.#view = new DataView(buffer, this.base, size);
    this.#words = new Int32Array(buffer, this.base, size / 4);
  }

  /** The address space as 32-bit words, for futexes: a word's index is its address over 4. */
  get words(): Int32Array {
    this.#refresh();
    return this.#words as Int32Array;
  }

  /** The address space there is now, indexed by guest address. */
  get bytes(): Uint8Array {
    this.#refresh();
    return this.#bytes as Uint8Array;
  }

  get view(): DataView {
    this.#refresh();
    return this.#view as DataView;
  }

  get #registers(): DataView {
    return this.#regs;
  }

  /** Runs up to `budget` instructions; returns an `EXIT` code, which is never `EXIT.jump` or `EXIT.hot`. */
  run(budget: number): number {
    return this.#exports.rv_run(this.cpu, budget);
  }

  /**
   * As `run`, for a translator. After every jump and taken branch it stops with `EXIT.jump`
   * when the table of `slots` translations at guest address `cache` has the target, and with
   * `EXIT.hot` when this is the target's `hot`th visit by the counts at `heat`.
   */
  runWatched(budget: number, cache: number, heat: number, slots: number, hot: number): number {
    return this.#exports.rv_run_watched(this.cpu, budget, this.base + cache, this.base + heat, slots, hot);
  }

  /** A number the page `page` has for what is in it, which another content does not have. */
  digest(page: number): bigint {
    return this.#exports.rv_digest(this.base + page * PAGE);
  }

  /** The 32-bit instruction the 16-bit `compressed` stands for, or 0 when it is not one. */
  expand(compressed: number): number {
    return this.#exports.rv_expand(compressed);
  }

  /** Whether `fcsr` has a rounding mode other than to nearest even, which only the interpreter computes in. */
  get rounds(): boolean {
    return this.#registers.getUint32(CPU.fcsr, true) >>> 5 !== 0;
  }

  /** Whether the hart looks at its exception flags (`PRECISE` in crates/rv64-emu/src/lib.rs). */
  get precise(): boolean {
    return this.#registers.getUint32(CPU.fcsr + 4, true) !== 0;
  }

  /** Instructions this hart has run, modulo 2^32: for the difference between two readings. */
  get executed(): number {
    return this.#registers.getUint32(CPU.executed, true);
  }

  /** And the high half of them all. */
  get executedHigh(): number {
    return this.#registers.getUint32(CPU.executed + 4, true);
  }

  /** Instructions this hart has run. */
  get instructions(): number {
    const regs = this.#registers;
    return regs.getUint32(CPU.executed + 4, true) * TWO_32 + regs.getUint32(CPU.executed, true);
  }

  x(reg: number): bigint {
    return this.#registers.getBigUint64(CPU.x + reg * 8, true);
  }

  setX(reg: number, value: bigint): void {
    if (reg !== 0) this.#registers.setBigUint64(CPU.x + reg * 8, BigInt.asUintN(64, value), true);
  }

  /** The low half of a register, signed: a C `int`. */
  int(reg: number): number {
    return this.#registers.getInt32(CPU.x + reg * 8, true);
  }

  uint(reg: number): number {
    return this.#registers.getUint32(CPU.x + reg * 8, true);
  }

  /** The high half of a register, unsigned. */
  high(reg: number): number {
    return this.#registers.getUint32(CPU.x + reg * 8 + 4, true);
  }

  /** A register as a signed number, exact only inside the safe integer range. */
  long(reg: number): number {
    const regs = this.#registers;
    return regs.getInt32(CPU.x + reg * 8 + 4, true) * TWO_32 + regs.getUint32(CPU.x + reg * 8, true);
  }

  setNumber(reg: number, value: number): void {
    this.setX(reg, BigInt(value));
  }

  get pc(): number {
    const regs = this.#registers;
    return regs.getUint32(CPU.pc + 4, true) * TWO_32 + regs.getUint32(CPU.pc, true);
  }

  set pc(value: number) {
    this.#registers.setBigUint64(CPU.pc, BigInt(value), true);
  }

  /** The address of the last `EXIT.fault`. */
  get fault(): bigint {
    return this.#registers.getBigUint64(CPU.fault, true);
  }

  /** `x1` to `x31`, `f0` to `f31`, `pc` and `fcsr`, as the bytes a signal frame or a fork carries. */
  get state(): Uint8Array {
    return new Uint8Array(this.#regs.buffer, this.cpu, CPU.fcsr + 8);
  }

  /** Whether the program may run vector instructions, and whether it has (`VECTORS`). */
  get vectors(): number {
    return this.#registers.getUint32(CPU.vectors, true);
  }

  set vectors(value: number) {
    this.#registers.setUint32(CPU.vectors, value, true);
  }

  /** `vstart`, `vl`, `vtype`, `vcsr` and then `v0` to `v31`, as the same bytes. */
  get vectorState(): Uint8Array {
    return new Uint8Array(this.#regs.buffer, this.cpu + CPU.vstart, VECTOR_STATE.size);
  }
}

/** What `vectors` is in crates/rv64-emu. */
export const VECTORS = { denied: 0, allowed: 1, used: 3 } as const;
/** Where in `vectorState` the registers are, after four numbers; each has `VLENB` bytes. */
export const VECTOR_STATE = { registers: 32, size: 544 } as const;
export const VLENB = 16;

export const CPU_STATE = { x: CPU.x, f: CPU.f, pc: CPU.pc, fcsr: CPU.fcsr, size: CPU.fcsr + 8 } as const;
