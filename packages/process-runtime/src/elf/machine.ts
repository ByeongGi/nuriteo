/**
 * One RV64GC hart and the memory it runs on: an instance of crates/rv64-emu. The guest's address
 * space is a span of that memory, so system calls read and write it in place. A guest thread is
 * another hart, in another instance over the same memory.
 */
import { ARENA_PAGES, type Emulator } from "../../../browser-host/src/kernel/cpu-emulator.ts";
import { farImports } from "./far.ts";

/** Why `run` returned; the codes of `Exit` in crates/rv64-emu/src/lib.rs. */
export const EXIT = { budget: 0, ecall: 1, break: 2, illegal: 3, fault: 4, flush: 5, jump: 6, hot: 7 } as const;

/** Register numbers by their ABI names. */
export const REG = { ra: 1, sp: 2, tp: 4, a0: 10, a1: 11, a2: 12, a3: 13, a4: 14, a5: 15, a7: 17 } as const;

/** Offsets in the `Cpu` struct of crates/rv64-emu/src/lib.rs. */
const CPU = { x: 0, f: 256, pc: 512, fcsr: 520, fault: 528, reservation: 536, executed: 544, size: 560 } as const;

const WASM_PAGE = 65_536;
const TWO_32 = 2 ** 32;
/** Room for the emulator's own allocations, which it makes once, past the guest's space. */
const SPARE_PAGES = 16;
/**
 * What a thread's instance runs on: the emulator's stack, with the hart's registers above it.
 * The interpreter's frames are shallow; this is many times what they need.
 */
const HART_STACK = 192 * 1024;
/** Bytes of guest address space a thread's hart takes for `HART_STACK` and its registers. */
export const HART_BLOCK = HART_STACK + 4096;

type Exports = {
  readonly rv_init: (base: number, size: number) => number;
  readonly rv_cpu: () => number;
  readonly rv_window: (held: number) => number;
  readonly rv_guard: (guard: number) => number;
  readonly rv_far_can: WebAssembly.ExportValue;
  readonly rv_far_load: WebAssembly.ExportValue;
  readonly rv_far_store: WebAssembly.ExportValue;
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
  readonly stack: WebAssembly.Global;
};

function instantiate(emulator: Emulator, module: WebAssembly.Module, memory: WebAssembly.Memory): Exports {
  const far = farImports(emulator.arena, ARENA_PAGES);
  const { exports } = new WebAssembly.Instance(module, { env: { memory }, far });
  const { rv_init: init, rv_cpu: cpu, rv_run: run, __stack_pointer: stack, rv_window: window } = exports;
  const { rv_run_watched: runWatched, rv_expand: expand } = exports;
  if (
    typeof init !== "function" ||
    typeof cpu !== "function" ||
    typeof run !== "function" ||
    typeof runWatched !== "function" ||
    typeof expand !== "function" ||
    typeof window !== "function" ||
    typeof exports["rv_guard"] !== "function" ||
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
    rv_window: window as Exports["rv_window"],
    rv_guard: exports["rv_guard"] as Exports["rv_guard"],
    rv_far_can: exports["rv_far_can"],
    rv_far_load: exports["rv_far_load"],
    rv_far_store: exports["rv_far_store"],
    rv_run: run as Exports["rv_run"],
    rv_run_watched: runWatched as Exports["rv_run_watched"],
    rv_expand: expand as Exports["rv_expand"],
    stack
  };
}

export class Machine {
  /** Bytes of guest address space. */
  readonly size: number;
  /** The memory every hart of the process runs on. */
  readonly memory: WebAssembly.Memory;
  /** Where guest address 0 is in `memory`. */
  readonly base: number;
  /** The memory processes share (elf/window.ts), on a host that gave one. */
  readonly arena: WebAssembly.Memory | undefined;
  readonly #exports: Exports;
  /** Where this hart's registers are in `memory`. */
  readonly cpu: number;
  #bytes: Uint8Array | undefined;
  #view: DataView | undefined;
  #regs: DataView | undefined;
  #words: Int32Array | undefined;

  /**
   * A machine with `size` bytes of zeroed address space, for a process's first thread; undefined
   * when the memory cannot be had.
   */
  static create(emulator: Emulator, size: number): Machine | undefined {
    const pages = emulator.pages + Math.ceil(size / WASM_PAGE);
    if (pages + SPARE_PAGES > emulator.maxPages) return undefined;
    let memory: WebAssembly.Memory;
    try {
      memory = new WebAssembly.Memory({ initial: pages, maximum: emulator.maxPages, shared: true });
    } catch (error) {
      if (error instanceof RangeError) return undefined;
      throw error;
    }
    const exports = instantiate(emulator, emulator.process, memory);
    const base = emulator.pages * WASM_PAGE;
    if (exports.rv_init(base, size) !== 1) return undefined;
    return new Machine(emulator, exports, memory, base, size, exports.rv_cpu() >>> 0);
  }

  /**
   * A machine for a later thread of the process whose first thread made `memory`: the hart whose
   * block of `HART_BLOCK` bytes is at guest address `block`, which `spawn` filled.
   */
  static thread(emulator: Emulator, memory: WebAssembly.Memory, base: number, size: number, block: number): Machine {
    const exports = instantiate(emulator, emulator.thread, memory);
    // The stack grows down from under the registers.
    exports.stack.value = base + block + HART_STACK;
    return new Machine(emulator, exports, memory, base, size, base + block + HART_STACK);
  }

  private constructor(
    emulator: Emulator,
    exports: Exports,
    memory: WebAssembly.Memory,
    base: number,
    size: number,
    cpu: number
  ) {
    this.arena = emulator.arena;
    this.#exports = exports;
    this.memory = memory;
    this.base = base;
    this.size = size;
    this.cpu = cpu;
  }

  /**
   * Sets up the hart of a new thread in the block at guest address `block`: this hart's
   * registers as `clone` leaves them in the child, which returns 0 on the stack and with the
   * thread pointer it was given.
   */
  spawn(block: number, stack: number, tls: number | undefined): void {
    const { buffer } = this.memory;
    const at = this.base + block + HART_STACK;
    new Uint8Array(buffer, at, CPU.size).set(new Uint8Array(buffer, this.cpu, CPU.size));
    const regs = new DataView(buffer, at, CPU.size);
    regs.setBigUint64(CPU.x + REG.a0 * 8, 0n, true);
    regs.setBigUint64(CPU.x + REG.sp * 8, BigInt(stack), true);
    if (tls !== undefined) regs.setBigUint64(CPU.x + REG.tp * 8, BigInt(tls), true);
    regs.setBigUint64(CPU.reservation, 0xffff_ffff_ffff_ffffn, true);
    regs.setBigUint64(CPU.executed, 0n, true);
  }

  /**
   * From now on the bytes at guest address `held` say which pages of the memory processes share
   * (elf/window.ts) this one holds; every thread of the process reads them.
   */
  share(held: number): void {
    this.#exports.rv_window(this.base + held);
  }

  /**
   * From now on the bytes at guest address `set` say which pages the program may not read
   * (elf/guard.ts); every thread of the process reads them.
   */
  guard(set: number): void {
    this.#exports.rv_guard(this.base + set);
  }

  /**
   * What translated code calls for an address outside the process's own space, on an engine
   * whose functions have one memory: whether it is shared memory the process holds, a load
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

  /** A memory that grew has a new buffer; the emulator grows it once, for its own tables. */
  #refresh(): void {
    const { buffer } = this.memory;
    if (this.#bytes?.buffer === buffer) return;
    this.#bytes = new Uint8Array(buffer, this.base, this.size);
    this.#view = new DataView(buffer, this.base, this.size);
    this.#regs = new DataView(buffer, this.cpu, CPU.size);
    this.#words = new Int32Array(buffer, this.base, this.size / 4);
  }

  /** The address space as 32-bit words, for futexes: a word's index is its address over 4. */
  get words(): Int32Array {
    this.#refresh();
    return this.#words as Int32Array;
  }

  /** The whole address space, indexed by guest address. */
  get bytes(): Uint8Array {
    this.#refresh();
    return this.#bytes as Uint8Array;
  }

  get view(): DataView {
    this.#refresh();
    return this.#view as DataView;
  }

  get #registers(): DataView {
    this.#refresh();
    return this.#regs as DataView;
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

  /** The 32-bit instruction the 16-bit `compressed` stands for, or 0 when it is not one. */
  expand(compressed: number): number {
    return this.#exports.rv_expand(compressed);
  }

  /**
   * Whether the hart's arithmetic must be the interpreter's: `fcsr` has a rounding mode other
   * than to nearest even, or the mark of a hart that looks at its exception flags (`PRECISE`
   * in crates/rv64-emu/src/lib.rs).
   */
  get precise(): boolean {
    const registers = this.#registers;
    return registers.getUint32(CPU.fcsr, true) >>> 5 !== 0 || registers.getUint32(CPU.fcsr + 4, true) !== 0;
  }

  /** Instructions this hart has run, modulo 2^32: for the difference between two readings. */
  get executed(): number {
    return this.#registers.getUint32(CPU.executed, true);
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
    this.#refresh();
    return new Uint8Array(this.memory.buffer, this.cpu, CPU.fcsr + 8);
  }
}

export const CPU_STATE = { x: CPU.x, f: CPU.f, pc: CPU.pc, fcsr: CPU.fcsr, size: CPU.fcsr + 8 } as const;
