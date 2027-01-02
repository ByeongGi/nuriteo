/**
 * The vector instructions in translated code. The emulator computes any of them for a unit, which
 * stays where it is; the ones programs run most become the engine's 128-bit instructions.
 *
 * For that the shape of the registers, which `vsetvli` sets while the program runs, has to be
 * known when it is translated. Within a block it is after a `vsetvli`. Before one it is taken to be
 * what the block before in the program left, and the code looks whether it is. Either way one local
 * says whether the shape is as thought and all of its elements are worked on, as in every turn of
 * a loop but the last; where it says no, and for what is not here, the emulator has the element
 * loop. Both give the same, down to the elements past `vl`, which stay.
 */
import { VECTOR_STATE, VECTORS, VLENB } from "./machine.ts";
import type { Unit } from "./jit.ts";

/** Offsets in the `Cpu` struct of crates/rv64-emu/src/lib.rs. */
const CPU = { vectors: 560, vstart: 568, vl: 576, vtype: 584, v: 568 + VECTOR_STATE.registers } as const;

/** What `vtype` says, as the block has it: elements of `8 << sew` bits in groups of `2 ** lmul` registers. */
export type Shape = { readonly vtype: number; readonly sew: number; readonly lmul: number };

type At = { readonly pc: number; readonly insn: number };

const opcode = (insn: number): number => insn & 0x7f;
const field = (insn: number, at: number): number => (insn >>> at) & 31;
const f3 = (insn: number): number => (insn >>> 12) & 7;

/** What the low bits of a `vtype` say, when that is a shape the emulator has. */
function shapeOf(vtype: number): Shape | undefined {
  const [sew, low] = [(vtype >>> 3) & 7, vtype & 7];
  const lmul = low < 4 ? low : low - 8;
  if (vtype > 0xff || low === 4 || sew > 3 || sew > 4 + lmul) return undefined;
  return { vtype, sew, lmul };
}
const lanesOf = ({ sew, lmul }: Shape): number => 2 ** (4 - sew + lmul);
const registersOf = (lmul: number): number => (lmul <= 0 ? 1 : 2 ** lmul);
const isAligned = (reg: number, lmul: number): boolean => reg % registersOf(lmul) === 0;

/** Whether the instruction is a vector load or store, whose opcodes the ones of floating point have too. */
export function isVectorAccess(insn: number): boolean {
  const width = f3(insn);
  return (opcode(insn) === 0x07 || opcode(insn) === 0x27) && (width === 0 || width > 4);
}

/** Whether `vector` translates it: all but `vsetvl` by a register, after which no shape is known. */
export const isVector = (insn: number): boolean => opcode(insn) === 0x57 || isVectorAccess(insn);

/** The engine's instructions by the width of the elements, 0 where it has none. */
const ADD = [110, 142, 174, 206] as const;
const SUBTRACT = [113, 145, 177, 209] as const;
const MULTIPLY = [0, 149, 181, 213] as const;
const LEFT = [107, 139, 171, 203] as const;
const SPLAT = [15, 16, 17, 18] as const;
const BITMASK = [100, 132, 164, 196] as const;
const SIMD = { load: 0, store: 11, constant: 12, not: 77, and: 78, andNot: 79, or: 80, xor: 81, select: 82 } as const;

/** OPIVV, OPIVX and OPIVI by `funct6`. */
const INTEGER: Readonly<Record<number, readonly number[]>> = {
  0x00: ADD,
  0x02: SUBTRACT,
  0x04: [119, 151, 183, 0],
  0x05: [118, 150, 182, 0],
  0x06: [121, 153, 185, 0],
  0x07: [120, 152, 184, 0],
  0x09: [78, 78, 78, 78],
  0x0a: [80, 80, 80, 80],
  0x0b: [81, 81, 81, 81],
  0x01: [79, 79, 79, 79]
};
const SHIFTS: Readonly<Record<number, readonly number[]>> = {
  0x25: LEFT,
  0x28: [109, 141, 173, 205],
  0x29: [108, 140, 172, 204]
};
const COMPARISONS: Readonly<Record<number, readonly number[]>> = {
  0x18: [35, 45, 55, 214],
  0x19: [36, 46, 56, 215],
  0x1a: [38, 48, 58, 0],
  0x1b: [37, 47, 57, 216],
  0x1c: [42, 52, 62, 0],
  0x1d: [41, 51, 61, 218],
  0x1e: [40, 50, 60, 0],
  0x1f: [39, 49, 59, 217]
};
/** Which of the three forms there are: of vectors 1, of a register 2, of an immediate 4. */
const FORMS: Readonly<Record<number, number>> = {
  0x00: 7,
  0x03: 6,
  0x09: 7,
  0x0a: 7,
  0x0b: 7,
  0x18: 7,
  0x19: 7,
  0x1c: 7,
  0x1d: 7,
  0x1e: 6,
  0x1f: 6,
  0x25: 7,
  0x28: 7,
  0x29: 7
};
/** OPFVV and OPFVF in single and double precision. */
const FLOATING: Readonly<Record<number, readonly [number, number]>> = {
  0x00: [228, 240],
  0x02: [229, 241],
  0x20: [231, 243],
  0x24: [230, 242]
};
/** And their comparisons: equal, at most, less, not equal, and of a scalar greater and at least. */
const FLOAT_COMPARISONS: Readonly<Record<number, readonly [number, number]>> = {
  0x18: [65, 71],
  0x19: [69, 75],
  0x1b: [67, 73],
  0x1c: [66, 72],
  0x1d: [68, 74],
  0x1f: [70, 76]
};
const OF_FLOAT = { negate: [225, 237], splat: [19, 20], equal: [65, 71], madd: [0x105, 0x107] } as const;
/** The canonical NaN in every lane, as 32-bit words. */
const NANS = [
  [0x7fc0_0000, 0x7fc0_0000, 0x7fc0_0000, 0x7fc0_0000],
  [0, 0x7ff8_0000, 0, 0x7ff8_0000]
] as const;

/** Writes the vector instructions of one unit. */
export class Vectors {
  readonly #unit: Unit;
  /** The shape the next instruction has when `#whole` is true, and the local that says so. */
  #shape: Shape | undefined;
  #whole: number | undefined;
  /** Whether the local is set in this block. */
  #looked = false;
  /** Whether this block saw that the program uses vectors, which nothing in a block changes. */
  #using = false;
  #value: number | undefined;

  constructor(unit: Unit) {
    this.#unit = unit;
  }

  /** A new block starts. Its shape is for now that of the one before, which is not looked at yet. */
  start(): void {
    this.#looked = false;
    this.#using = false;
  }

  get #local(): number {
    return (this.#whole ??= this.#unit.local(I32));
  }

  #simd(op: number): Unit {
    const unit = this.#unit.op(0xfd);
    unit.code.u32(op);
    return unit;
  }

  /** Pushes register `v<reg>`. */
  #v(reg: number): void {
    this.#unit.get(CPU_LOCAL);
    this.#simd(SIMD.load)
      .op(0)
      .code.u32(CPU.v + reg * VLENB);
  }

  /** Writes `v<reg>` with what `value` pushes. */
  #setV(reg: number, value: () => void): void {
    this.#unit.get(CPU_LOCAL);
    value();
    this.#simd(SIMD.store)
      .op(0)
      .code.u32(CPU.v + reg * VLENB);
  }

  #constant(words: readonly number[]): void {
    this.#simd(SIMD.constant).op(...new Uint8Array(Uint32Array.from(words).buffer));
  }

  /** Sets the local: whether the shape is as thought, with all of its elements, from the first on. */
  #look(shape: Shape): void {
    const unit = this.#unit;
    unit.get(CPU_LOCAL).memory(0x28, CPU.vectors).const32(VECTORS.used).op(0x46);
    unit.get(CPU_LOCAL).memory(0x29, CPU.vtype).const64(shape.vtype).op(0x51, 0x71);
    unit.get(CPU_LOCAL).memory(0x29, CPU.vl).const64(lanesOf(shape)).op(0x51, 0x71);
    unit.get(CPU_LOCAL).memory(0x29, CPU.vstart).op(0x50, 0x71).set(this.#local);
    this.#looked = true;
  }

  /** Has the emulator run the instruction, which may read and write registers of the other kinds. */
  #call(at: At): void {
    const { insn } = at;
    const [kind, d, a, b] = [f3(insn), field(insn, 7), field(insn, 15), field(insn, 20)];
    if (isVectorAccess(insn)) {
      const strided = ((insn >>> 26) & 3) === 2;
      this.#unit.emulate(at, "vectorMemory", { x: strided ? [a, b] : [a] });
      return;
    }
    const toScalar = insn >>> 26 === 0x10;
    if (kind === 7)
      this.#unit.emulate(at, "compute", { x: insn >>> 30 === 3 ? [] : insn < 0 ? [a, b] : [a], setsX: d });
    else if (kind === 1) this.#unit.emulate(at, "compute", toScalar ? { flags: true, setsF: d } : { flags: true });
    else if (kind === 5) this.#unit.emulate(at, "compute", { flags: true, f: [a] });
    else if (kind === 2) this.#unit.emulate(at, "compute", toScalar ? { setsX: d } : {});
    else this.#unit.emulate(at, "compute", kind === 4 || kind === 6 ? { x: [a] } : {});
  }

  write(at: At): void {
    const { insn } = at;
    if (opcode(insn) === 0x57 && f3(insn) === 7) {
      this.#setShape(at);
      return;
    }
    const shape = this.#shape;
    const quick = shape === undefined ? undefined : this.#quick(insn, shape);
    if (shape === undefined || quick === undefined) {
      this.#call(at);
      // A load of the first fault may have cut `vl`.
      if (this.#looked && isVectorAccess(insn) && ((insn >>> 20) & 0x1f) === 16) this.#looked = false;
      return;
    }
    if (!this.#looked) this.#look(shape);
    const unit = this.#unit;
    if (quick.access === undefined) {
      unit.get(this.#local).if();
      quick.write();
      unit.else();
      this.#call(at);
      unit.end();
      return;
    }
    const { base, span, writes } = quick.access;
    // Out of the first block when the emulator is to do it, out of the second when the code here may.
    unit.block().block().block();
    unit.get(this.#local).op(0x45).br(0, true);
    unit.reachable(base, span, writes, 1);
    unit.end();
    this.#call(at);
    if (((insn >>> 20) & 0x1f) === 16 && !writes) this.#look(shape);
    unit.br(1).end();
    quick.write();
    unit.end();
  }

  /** `csrr` of `vl`, `vtype` or `vlenb`, which are 0xc20 to 0xc22. */
  read(at: At, csr: number): void {
    const unit = this.#unit;
    this.#used(at);
    if (csr === 0xc22) unit.const64(VLENB);
    else unit.get(CPU_LOCAL).memory(0x29, csr === 0xc20 ? CPU.vl : CPU.vtype);
    unit.setX(field(at.insn, 7));
  }

  /** The first vector instruction of a program is the emulator's, which takes note that there was one. */
  #used(at: At): void {
    if (this.#using) return;
    this.#using = true;
    this.#unit.get(CPU_LOCAL).memory(0x28, CPU.vectors).const32(VECTORS.used).op(0x47).if();
    this.#unit.interpretAt(at.pc).end();
  }

  /** `vsetvli` and `vsetivli`, whose shape is in them; `vsetvl` has it in a register. */
  #setShape(at: At): void {
    const { insn } = at;
    const unit = this.#unit;
    const immediate = insn >>> 30 === 3;
    const shape = insn < 0 && !immediate ? undefined : shapeOf((insn >>> 20) & (immediate ? 0x3ff : 0x7ff));
    const [d, a] = [field(insn, 7), field(insn, 15)];
    if (shape === undefined) {
      this.#call(at);
      this.#shape = undefined;
      return;
    }
    const most = lanesOf(shape);
    this.#used(at);
    unit.get(CPU_LOCAL);
    if (immediate) unit.const64(Math.min(a, most));
    else if (a === 0 && d !== 0) unit.const64(most);
    else {
      if (a === 0) unit.get(CPU_LOCAL).memory(0x29, CPU.vl);
      else unit.x(a);
      unit.tee(unit.scratch).const64(most).get(unit.scratch).const64(most).op(0x54, 0x1b);
    }
    unit.tee(unit.scratch).memory(0x37, CPU.vl);
    unit.get(CPU_LOCAL).const64(shape.vtype).memory(0x37, CPU.vtype);
    unit.get(CPU_LOCAL).const64(0).memory(0x37, CPU.vstart);
    unit.get(unit.scratch).const64(most).op(0x51).set(this.#local);
    if (d !== 0) unit.get(unit.scratch).setX(d);
    this.#shape = shape;
    this.#looked = true;
  }

  /** How the engine does the instruction on all elements of `shape`, if this is one it is written for. */
  #quick(insn: number, shape: Shape): Quick | undefined {
    // Those with a mask are rare, and few registers hold less than one.
    if ((insn & (1 << 25)) === 0) return undefined;
    if (isVectorAccess(insn)) return this.#access(insn, shape);
    switch (f3(insn)) {
      case 0:
      case 3:
      case 4:
        return this.#integer(insn, shape);
      case 2:
      case 6:
        return this.#multiply(insn, shape);
      default:
        return this.#floating(insn, shape);
    }
  }

  /** Unit-stride loads and stores, that of the first fault as any other: it is one when no page lacks the right. */
  #access(insn: number, { sew, lmul }: Shape): Quick | undefined {
    const unit = this.#unit;
    const [d, base, how] = [field(insn, 7), field(insn, 15), field(insn, 20)];
    const writes = opcode(insn) === 0x27;
    const width = f3(insn) === 0 ? 0 : f3(insn) - 4;
    const group = lmul + width - sew;
    if (insn >>> 26 !== 0 || (how !== 0 && (how !== 16 || writes))) return undefined;
    if (group < -3 || group > 3 || !isAligned(d, group)) return undefined;
    const span = 2 ** (4 + group);
    const write = (): void => {
      if (group < 0) {
        // Less than a register: 8 bytes, 4 or 2, and the others of the register stay.
        const [load, store] = [[0x29, 0x37] as const, [0x35, 0x3e] as const, [0x33, 0x3d] as const][-group - 1] ?? [
          0, 0
        ];
        if (writes)
          unit
            .at()
            .get(CPU_LOCAL)
            .memory(load, CPU.v + d * VLENB)
            .memory(store, unit.base);
        else
          unit
            .get(CPU_LOCAL)
            .at()
            .memory(load, unit.base)
            .memory(store, CPU.v + d * VLENB);
        return;
      }
      for (let index = 0; index < registersOf(group); index += 1) {
        const offset = unit.base + index * VLENB;
        if (writes) {
          unit.at();
          this.#v(d + index);
          this.#simd(SIMD.store).op(0).code.u32(offset);
        } else
          this.#setV(d + index, () => {
            unit.at();
            this.#simd(SIMD.load).op(0).code.u32(offset);
          });
      }
    };
    return { write, access: { base, span, writes } };
  }

  /**
   * Writes the group at `d`, each register with what `value` pushes for it. What a group of less
   * than a register leaves of it stays.
   */
  #each(d: number, lmul: number, value: (index: number) => void): void {
    for (let index = 0; index < registersOf(lmul); index += 1) {
      this.#setV(d + index, () => {
        value(index);
        if (lmul >= 0) return;
        this.#v(d);
        const bytes = 2 ** (4 + lmul);
        this.#constant([0, 1, 2, 3].map((word) => (word * 4 >= bytes ? 0 : bytes - word * 4 >= 4 ? -1 : 0xffff)));
        this.#simd(SIMD.select);
      });
    }
  }

  /** Pushes the second operand of an instruction that works on integers: register `index` of its group, or one value in each lane. */
  #second(insn: number, sew: number, index: number): void {
    const unit = this.#unit;
    const a = field(insn, 15);
    const kind = f3(insn);
    if (kind === 0 || kind === 2) {
      this.#v(a + index);
      return;
    }
    if (kind === 3) unit.const64((a << 27) >> 27);
    else unit.x(a);
    if (sew < 3) unit.op(0xa7);
    this.#simd(SPLAT[sew] ?? 0);
  }

  #integer(insn: number, shape: Shape): Quick | undefined {
    const unit = this.#unit;
    const { sew, lmul } = shape;
    const [op, kind, d, a, b] = [insn >>> 26, f3(insn), field(insn, 7), field(insn, 15), field(insn, 20)];
    const form = kind === 0 ? 1 : kind === 4 ? 2 : 4;
    if (op === 0x27 && kind === 3) return this.#move(insn);
    const ofVectors = kind === 0;
    if (!isAligned(b, lmul) || (ofVectors && !isAligned(a, lmul))) return undefined;
    if (op === 0x17) {
      // vmv.v.v, vmv.v.x and vmv.v.i
      if (b !== 0 || !isAligned(d, lmul)) return undefined;
      return { write: () => this.#each(d, lmul, (index) => this.#second(insn, sew, index)) };
    }
    if (((FORMS[op] ?? 3) & form) === 0) return undefined;
    const compare = COMPARISONS[op]?.[sew] ?? 0;
    if (compare !== 0)
      return this.#compare(shape, d, b, ofVectors ? a : undefined, compare, (index) => this.#second(insn, sew, index));
    if (!isAligned(d, lmul)) return undefined;
    const shift = SHIFTS[op]?.[sew] ?? 0;
    if (shift !== 0 && !ofVectors) {
      const write = (): void =>
        this.#each(d, lmul, (index) => {
          this.#v(b + index);
          // The engine takes the count by the width of the elements too.
          if (kind === 3) unit.const32(a);
          else unit.x(a).op(0xa7);
          this.#simd(shift);
        });
      return { write };
    }
    const simd = INTEGER[op]?.[sew] ?? 0;
    // vrsub is a subtraction the other way.
    if (simd === 0 && op !== 0x03) return undefined;
    const write = (): void =>
      this.#each(d, lmul, (index) => {
        if (op === 0x03) {
          this.#second(insn, sew, index);
          this.#v(b + index);
          this.#simd(SUBTRACT[sew] ?? 0);
          return;
        }
        this.#v(b + index);
        this.#second(insn, sew, index);
        this.#simd(simd);
      });
    return { write };
  }

  /** Whole registers, whatever the shape: `vmv<n>r.v`. */
  #move(insn: number): Quick | undefined {
    const [d, count, b] = [field(insn, 7), field(insn, 15) + 1, field(insn, 20)];
    if ((count !== 1 && count !== 2 && count !== 4 && count !== 8) || d % count !== 0 || b % count !== 0)
      return undefined;
    const write = (): void => {
      for (let index = 0; index < count; index += 1) this.#setV(d + index, () => this.#v(b + index));
    };
    return { write };
  }

  /** A comparison, whose result is a bit for each element, of which 64 at most are done here. */
  #compare(
    shape: Shape,
    d: number,
    b: number,
    a: number | undefined,
    simd: number,
    second: (index: number) => void
  ): Quick | undefined {
    const unit = this.#unit;
    const { sew, lmul } = shape;
    const lanes = lanesOf(shape);
    const size = registersOf(lmul);
    const apart = (from: number): boolean => d <= from || d >= from + size;
    if (lanes > 64 || !apart(b) || (a !== undefined && !apart(a))) return undefined;
    const write = (): void => {
      unit.get(CPU_LOCAL);
      for (let index = 0; index < size; index += 1) {
        this.#v(b + index);
        second(index);
        this.#simd(simd);
        this.#simd(BITMASK[sew] ?? 0).op(0xad);
        if (index > 0) unit.const64(index * (16 >> sew)).op(0x86, 0x84);
      }
      const all = lanes === 64 ? -1n : (1n << BigInt(lanes)) - 1n;
      if (lanes < 64) {
        unit.const64(all).op(0x83);
        unit
          .get(CPU_LOCAL)
          .memory(0x29, CPU.v + d * VLENB)
          .const64(~all)
          .op(0x83, 0x84);
      }
      unit.memory(0x37, CPU.v + d * VLENB);
    };
    return { write };
  }

  /** What OPMVV and OPMVX have: products, and what goes between the vectors and the other registers. */
  #multiply(insn: number, shape: Shape): Quick | undefined {
    const unit = this.#unit;
    const { sew, lmul } = shape;
    const [op, d, a, b] = [insn >>> 26, field(insn, 7), field(insn, 15), field(insn, 20)];
    const ofVectors = f3(insn) === 2;
    const lanes = lanesOf(shape);
    if (op === 0x10 && ofVectors && a === 0) {
      // vmv.x.s
      const load = [0x30, 0x32, 0x34, 0x29][sew] ?? 0;
      return {
        write: () =>
          void unit
            .get(CPU_LOCAL)
            .memory(load, CPU.v + b * VLENB)
            .setX(d)
      };
    }
    if (op === 0x10 && ofVectors && (a === 0x10 || a === 0x11) && lanes <= 64) {
      // vcpop.m and vfirst.m, which is -1 when there is none
      const write = (): void => {
        unit.get(CPU_LOCAL).memory(0x29, CPU.v + b * VLENB);
        if (lanes < 64) unit.const64((1n << BigInt(lanes)) - 1n).op(0x83);
        if (a === 0x10) unit.op(0x7b);
        else {
          unit.tee(unit.scratch).op(0x7a).const64(-1).get(unit.scratch).const64(0).op(0x52, 0x1b);
        }
        unit.setX(d);
      };
      return { write };
    }
    if (op === 0x10 && !ofVectors && b === 0) {
      // vmv.s.x
      const store = [0x3c, 0x3d, 0x3e, 0x37][sew] ?? 0;
      return {
        write: () =>
          void unit
            .get(CPU_LOCAL)
            .x(a)
            .memory(store, CPU.v + d * VLENB)
      };
    }
    if (op === 0x14 && ofVectors && a === 0x11 && b === 0 && isAligned(d, lmul)) {
      // vid.v
      const write = (): void =>
        this.#each(d, lmul, (index) => {
          const bytes = new Uint8Array(VLENB);
          const count = VLENB >> sew;
          for (let lane = 0; lane < count; lane += 1) bytes[lane << sew] = index * count + lane;
          this.#constant([...new Uint32Array(bytes.buffer)]);
        });
      return { write };
    }
    if (op === 0x25 || op === 0x29 || op === 0x2b || op === 0x2d || op === 0x2f) {
      const product = MULTIPLY[sew] ?? 0;
      if (product === 0 || !isAligned(d, lmul) || !isAligned(b, lmul) || (ofVectors && !isAligned(a, lmul)))
        return undefined;
      const write = (): void =>
        this.#each(d, lmul, (index) => {
          if (op === 0x25) this.#v(b + index);
          // vmadd and vnmsub add to the second operand, vmacc and vnmsac to what `d` holds.
          else this.#v((op < 0x2c ? b : d) + index);
          if (op !== 0x25) this.#v((op < 0x2c ? d : b) + index);
          this.#second(insn, sew, index);
          this.#simd(product);
          if (op !== 0x25) this.#simd((op & 2) === 0 ? (ADD[sew] ?? 0) : (SUBTRACT[sew] ?? 0));
        });
      return { write };
    }
    return undefined;
  }

  /** Floating point to nearest even, in a hart that does not look at its exception flags. */
  #floating(insn: number, shape: Shape): Quick | undefined {
    const unit = this.#unit;
    const { sew, lmul } = shape;
    const [op, d, a, b] = [insn >>> 26, field(insn, 7), field(insn, 15), field(insn, 20)];
    if (sew < 2 || unit.precise) return undefined;
    const format = sew - 2;
    const wide = format === 1;
    const ofVectors = f3(insn) === 1;
    const second = (index: number): void => {
      if (ofVectors) this.#v(a + index);
      else {
        unit.operand(a, wide);
        this.#simd(OF_FLOAT.splat[format] ?? 0);
      }
    };
    if (!isAligned(b, lmul) || (ofVectors && !isAligned(a, lmul))) return undefined;
    // A single in its own local has to be there on both ways.
    const whole = (write: () => void): Quick => {
      if (!ofVectors) unit.ready(a, wide);
      return { write };
    };
    if (op === 0x17 && !ofVectors) {
      if (b !== 0 || !isAligned(d, lmul)) return undefined;
      return whole(() => this.#each(d, lmul, second));
    }
    const compare = FLOAT_COMPARISONS[op]?.[format];
    if (compare !== undefined) {
      if (ofVectors && op >= 0x1d) return undefined;
      const quick = this.#compare(shape, d, b, ofVectors ? a : undefined, compare, second);
      return quick === undefined ? undefined : whole(quick.write);
    }
    if (!isAligned(d, lmul)) return undefined;
    const value = (this.#value ??= unit.local(V128));
    /** Whatever NaN the engine gave, the canonical one. */
    const canonical = (): void => {
      unit.tee(value);
      this.#constant(NANS[format] ?? []);
      unit.get(value).get(value);
      this.#simd(OF_FLOAT.equal[format] ?? 0);
      this.#simd(SIMD.select);
    };
    const simd = FLOATING[op]?.[format];
    if (simd !== undefined) {
      return whole(() =>
        this.#each(d, lmul, (index) => {
          this.#v(b + index);
          second(index);
          this.#simd(simd);
          canonical();
        })
      );
    }
    if (op < 0x28 || op > 0x2f || !unit.fusesItself) return undefined;
    // Of each four the second negates both, the third what is added, the last the product.
    const [product, added] = [(op & 1) !== 0, (op & 3) === 1 || (op & 3) === 2];
    const negate = (negative: boolean): void => {
      if (negative) this.#simd(OF_FLOAT.negate[format] ?? 0);
    };
    return whole(() =>
      this.#each(d, lmul, (index) => {
        second(index);
        negate(product);
        this.#v((op < 0x2c ? d : b) + index);
        this.#v((op < 0x2c ? b : d) + index);
        negate(added);
        this.#simd(OF_FLOAT.madd[format] ?? 0);
        canonical();
      })
    );
  }
}

/** The code for an instruction, and the memory it is on when it is one that loads or stores. */
type Quick = {
  readonly write: () => void;
  readonly access?: { readonly base: number; readonly span: number; readonly writes: boolean };
};

const I32 = 0x7f;
const V128 = 0x7b;
/** The local of a unit's function that has the address of the `Cpu`. */
const CPU_LOCAL = 0;
