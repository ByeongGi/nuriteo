/** Loading a riscv64 Linux ELF executable, and its interpreter if it names one, into a `Space`. */
import { PROT } from "./rights.ts";
import { PAGE, pageDown, pageUp } from "./space.ts";
import type { Space } from "./space.ts";

const ELF_MAGIC = 0x464c_457f;
const ELFCLASS64 = 2;
const ELFDATA2LSB = 1;
const EM_RISCV = 243;
const ET_EXEC = 2;
const ET_DYN = 3;
const PT_LOAD = 1;
const PT_INTERP = 3;
const PT_PHDR = 6;
const PT_GNU_STACK = 0x6474_e551;
const PF_X = 1;
/** Where a position-independent executable goes; fixed-address ones link at 0x10000. */
const PIE_BASE = 0x20_0000;

export class NotRunnable extends Error {}

export type Loaded = {
  /** Where execution starts: the interpreter's entry when there is one. */
  readonly entry: number;
  /** The program's own entry, `AT_ENTRY`. */
  readonly programEntry: number;
  /** The program headers in memory, `AT_PHDR`. */
  readonly phdr: number;
  readonly phent: number;
  readonly phnum: number;
  /** The interpreter's load address, `AT_BASE`; 0 without one. */
  readonly base: number;
  /** The end of the program's last segment, where its heap starts. */
  readonly end: number;
  /** What of the program's file, and of its interpreter's, is mapped where. */
  readonly program: readonly Part[];
  readonly interpreter: readonly Part[];
};

/** Pages read from a file: the address, the end, where in the file they are from, and whether the program may write them. */
export type Part = {
  readonly start: number;
  readonly end: number;
  readonly offset: number;
  readonly writable: boolean;
};

type Header = {
  readonly type: number;
  readonly entry: number;
  readonly phoff: number;
  readonly phent: number;
  readonly phnum: number;
};

type Segment = {
  readonly type: number;
  readonly flags: number;
  readonly offset: number;
  readonly vaddr: number;
  readonly filesz: number;
  readonly memsz: number;
};

function small(view: DataView, at: number, what: string): number {
  const value = view.getBigUint64(at, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new NotRunnable(`${what} is out of range`);
  return Number(value);
}

function header(file: Uint8Array): Header {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  if (file.byteLength < 64 || view.getUint32(0, true) !== ELF_MAGIC) throw new NotRunnable("not an ELF file");
  if (file[4] !== ELFCLASS64 || file[5] !== ELFDATA2LSB || view.getUint16(18, true) !== EM_RISCV) {
    throw new NotRunnable("not a 64-bit RISC-V program; only riscv64 Linux programs run here");
  }
  const type = view.getUint16(16, true);
  if (type !== ET_EXEC && type !== ET_DYN) throw new NotRunnable("not an executable");
  return {
    type,
    entry: small(view, 24, "the entry"),
    phoff: small(view, 32, "the program header offset"),
    phent: view.getUint16(54, true),
    phnum: view.getUint16(56, true)
  };
}

function segments(file: Uint8Array, { phoff, phent, phnum }: Header): Segment[] {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  if (phent < 56 || phoff + phent * phnum > file.byteLength) throw new NotRunnable("truncated program headers");
  return Array.from({ length: phnum }, (_, index) => {
    const at = phoff + index * phent;
    return {
      type: view.getUint32(at, true),
      flags: view.getUint32(at + 4, true),
      offset: small(view, at + 8, "a segment offset"),
      vaddr: small(view, at + 16, "a segment address"),
      filesz: small(view, at + 32, "a segment size"),
      memsz: small(view, at + 40, "a segment size")
    };
  });
}

/** The lowest and one past the highest address the loadable segments cover. */
function extent(loads: readonly Segment[]): [number, number] {
  let [low, high] = [Number.MAX_SAFE_INTEGER, 0];
  for (const { vaddr, memsz } of loads) {
    low = Math.min(low, pageDown(vaddr));
    high = Math.max(high, pageUp(vaddr + memsz));
  }
  return [low, high];
}

type Placed = {
  readonly bias: number;
  readonly header: Header;
  readonly parts: readonly Segment[];
  readonly end: number;
  readonly files: readonly Part[];
};

/** `PF_*` of a segment as `PROT_*`: the bits are the same three in the other order. */
const protection = (flags: number): number => ((flags & 4) >> 2) | (flags & 2) | ((flags & 1) << 2);

/** Copies the segments of `file` into the memory `memory` returns, which `space` may make grow; `place` picks the load address of a relocatable one. */
function place(
  file: Uint8Array,
  memory: () => Uint8Array,
  space: Space,
  relocate: (length: number) => number | undefined
): Placed {
  const head = header(file);
  const parts = segments(file, head);
  const loads = parts.filter(({ type }) => type === PT_LOAD);
  if (loads.length === 0) throw new NotRunnable("no loadable segment");
  const [low, high] = extent(loads);
  let bias = 0;
  if (head.type === ET_DYN) {
    const at = relocate(high - low);
    if (at === undefined) throw new NotRunnable("no room for the program");
    bias = at - low;
  }
  if (low + bias < PAGE || !space.free(low + bias, high + bias) || !space.claim(low + bias, high + bias)) {
    throw new NotRunnable("the program does not fit the address space");
  }
  const bytes = memory();
  for (const { offset, vaddr, filesz, memsz } of loads) {
    if (filesz > memsz || offset + filesz > file.byteLength) throw new NotRunnable("truncated segment");
    bytes.set(file.subarray(offset, offset + filesz), vaddr + bias);
  }
  // Between the segments nothing is mapped; of two on one page the later one's access counts.
  const ordered = [...loads].sort((one, other) => one.vaddr - other.vaddr);
  let mapped = low;
  for (const { flags, vaddr, filesz, memsz } of ordered) {
    const [start, end] = [pageDown(vaddr), pageUp(vaddr + memsz)];
    if (start > mapped) space.unmap(mapped + bias, start - mapped);
    mapped = Math.max(mapped, end);
    const [prot, full] = [protection(flags), pageUp(vaddr + filesz)];
    space.protect(start + bias, full - start, prot);
    // The pages that are zeros alone are as the heap's are.
    if (end > full) space.protect(full + bias, end - full, prot | PROT.read | PROT.write);
  }
  const files = loads
    .filter(({ filesz }) => filesz > 0)
    .map(({ offset, vaddr, filesz, flags }) => ({
      start: pageDown(vaddr + bias),
      end: pageUp(vaddr + bias + filesz),
      offset: pageDown(offset),
      writable: (protection(flags) & PROT.write) !== 0
    }));
  return { bias, header: head, parts, end: high + bias, files };
}

/** The path a `PT_INTERP` segment names, without its NUL. */
function interpreterOf(file: Uint8Array, parts: readonly Segment[]): Uint8Array | undefined {
  const named = parts.find(({ type }) => type === PT_INTERP);
  if (named === undefined) return undefined;
  const path = file.subarray(named.offset, named.offset + named.filesz);
  const end = path.indexOf(0);
  return end < 0 ? path : path.subarray(0, end);
}

/**
 * Loads `file` and the interpreter it asks for, which `read` fetches by path. The program goes
 * first so a fixed-address one gets its addresses; the interpreter goes wherever `mmap` would
 * put it once `settle` has set the layout from the program's end, and whether its stack is to
 * be run, which only a program that says so gets.
 */
export function load(
  file: Uint8Array,
  memory: () => Uint8Array,
  space: Space,
  read: (path: Uint8Array) => Uint8Array,
  settle: (end: number, runsStack: boolean) => void
): Loaded {
  const program = place(file, memory, space, () => PIE_BASE);
  const { bias, header: head, parts } = program;
  settle(
    program.end,
    parts.some(({ type, flags }) => type === PT_GNU_STACK && (flags & PF_X) !== 0)
  );
  const table = parts.find(({ type }) => type === PT_PHDR);
  const holder = parts.find(
    ({ type, offset, filesz }) => type === PT_LOAD && offset <= head.phoff && head.phoff < offset + filesz
  );
  const phdr =
    table !== undefined
      ? table.vaddr + bias
      : holder === undefined
        ? 0
        : holder.vaddr + head.phoff - holder.offset + bias;
  const programEntry = head.entry + bias;
  const fixed = {
    programEntry,
    phdr,
    phent: head.phent,
    phnum: head.phnum,
    end: program.end,
    program: program.files
  };
  const interpreter = interpreterOf(file, parts);
  if (interpreter === undefined) return { ...fixed, entry: programEntry, base: 0, interpreter: [] };
  const linker = place(read(interpreter), memory, space, (length) => {
    // Only the address is wanted: `place` claims the range again.
    const at = space.map(length);
    if (at !== undefined) space.unmap(at, length);
    return at;
  });
  return { ...fixed, entry: linker.header.entry + linker.bias, base: linker.bias, interpreter: linker.files };
}
