/**
 * One RV64GC hart and its memory: an instance of crates/rv64-emu. The guest's address space is
 * a span of the instance's own memory, so system calls read and write it in place.
 */

/** Why `run` returned; the codes of `Exit` in crates/rv64-emu/src/lib.rs. */
export const EXIT = { budget: 0, ecall: 1, break: 2, illegal: 3, fault: 4 } as const;

/** Register numbers by their ABI names. */
export const REG = { ra: 1, sp: 2, a0: 10, a1: 11, a2: 12, a3: 13, a4: 14, a5: 15, a7: 17 } as const;

/** Offsets in the `Cpu` struct of crates/rv64-emu/src/lib.rs. */
const CPU = { x: 0, f: 256, pc: 512, fcsr: 520, fault: 528, size: 552 } as const;

const WASM_PAGE = 65_536;
const TWO_32 = 2 ** 32;

type Exports = {
  readonly memory: WebAssembly.Memory;
  readonly rv_init: (pages: number) => number;
  readonly rv_cpu: () => number;
  readonly rv_run: (budget: number) => number;
};

function exportsOf(instance: WebAssembly.Instance): Exports {
  const { memory, rv_init: init, rv_cpu: cpu, rv_run: run } = instance.exports;
  if (
    !(memory instanceof WebAssembly.Memory) ||
    typeof init !== "function" ||
    typeof cpu !== "function" ||
    typeof run !== "function"
  ) {
    throw new TypeError("the module is not the rv64 emulator");
  }
  return {
    memory,
    rv_init: init as Exports["rv_init"],
    rv_cpu: cpu as Exports["rv_cpu"],
    rv_run: run as Exports["rv_run"]
  };
}

export class Machine {
  /** Bytes of guest address space. */
  readonly size: number;
  readonly #exports: Exports;
  readonly #base: number;
  readonly #cpu: number;
  #bytes: Uint8Array | undefined;
  #view: DataView | undefined;
  #regs: DataView | undefined;

  /** A machine with `size` bytes of zeroed address space; undefined when the memory cannot be had. */
  static create(module: WebAssembly.Module, size: number): Machine | undefined {
    const exports = exportsOf(new WebAssembly.Instance(module, {}));
    const base = exports.rv_init(Math.ceil(size / WASM_PAGE));
    return base === 0 ? undefined : new Machine(exports, base >>> 0, size);
  }

  private constructor(exports: Exports, base: number, size: number) {
    this.#exports = exports;
    this.#base = base;
    this.size = size;
    this.#cpu = exports.rv_cpu() >>> 0;
  }

  /** The views die when the instance's memory grows, which its allocator may do at any call. */
  #refresh(): void {
    const { buffer } = this.#exports.memory;
    if (this.#bytes?.buffer === buffer) return;
    this.#bytes = new Uint8Array(buffer, this.#base, this.size);
    this.#view = new DataView(buffer, this.#base, this.size);
    this.#regs = new DataView(buffer, this.#cpu, CPU.size);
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

  /** Runs up to `budget` instructions; returns an `EXIT` code. */
  run(budget: number): number {
    return this.#exports.rv_run(budget);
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
    return Number(this.#registers.getBigUint64(CPU.pc, true));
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
    const { buffer } = this.#exports.memory;
    return new Uint8Array(buffer, this.#cpu, CPU.fcsr + 8);
  }
}

export const CPU_STATE = { x: CPU.x, f: CPU.f, pc: CPU.pc, fcsr: CPU.fcsr, size: CPU.fcsr + 8 } as const;
