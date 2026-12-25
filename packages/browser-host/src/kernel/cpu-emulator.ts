/**
 * The CPU emulator (crates/rv64-emu) as the modules a process runner instantiates to run a
 * riscv64 Linux binary (packages/process-runtime/src/elf-runner.ts). A host compiles it once
 * and shares it with every runner.
 *
 * The emulator is built by the stable toolchain, which links no module for a shared memory: its
 * memory import is a plain one and its data segments are written at every instantiation. Guest
 * threads need one memory under several instances, so two things are changed in the bytes
 * before they are compiled:
 *
 * - the memory import is marked shared, for every instance;
 * - the data segments are dropped from the module a thread instantiates, because the process's
 *   first instance already wrote them and has changed some of what they wrote since.
 *
 * Nothing else in the module depends on either: it was compiled with atomic instructions, which
 * are valid on any memory, and it has no passive segment for its code to name.
 */

const SECTION = { import: 2, data: 11, dataCount: 12 } as const;
const KIND = { function: 0, table: 1, memory: 2, global: 3, tag: 4 } as const;
const LIMITS = { hasMax: 1, shared: 2 } as const;

/** What a host shares with its runners as `rv64` (see `RunnerOptions.shared`). */
export type Emulator = {
  /** For a process's first thread. */
  readonly process: WebAssembly.Module;
  /** For every later thread of a process: the same code over the memory the first one set up. */
  readonly thread: WebAssembly.Module;
  /** The 64 KiB pages the module needs for itself, and the most its memory may have. */
  readonly pages: number;
  readonly maxPages: number;
  /** False to interpret every instruction and translate none; a host sets it to compare the two. */
  readonly translate?: boolean;
  /** The memory the processes of one machine share, which a runner's host adds (`withArena`). */
  readonly arena?: WebAssembly.Memory;
};

/** The 64 KiB pages the arena may have: 1 GiB, what crates/rv64-emu has a window for. */
export const ARENA_PAGES = 16_384;

/**
 * `shared` with an arena for the ELF programs of one machine, when it has an emulator and the
 * engine has shared memories. A host calls it once for each kernel: the kernel keeps count of
 * the arena's pages, so two kernels must not have the same one.
 */
export function withArena(shared: unknown): unknown {
  if (typeof shared !== "object" || shared === null || !("rv64" in shared) || "arena" in shared) return shared;
  try {
    return { ...shared, arena: new WebAssembly.Memory({ initial: 1, maximum: ARENA_PAGES, shared: true }) };
  } catch {
    return shared;
  }
}

class Reader {
  readonly bytes: Uint8Array;
  at = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  byte(): number {
    const value = this.bytes[this.at];
    if (value === undefined) throw new TypeError("the emulator module is cut short");
    this.at += 1;
    return value;
  }

  /** An unsigned LEB128 number of at most 32 bits. */
  leb(): number {
    let [value, shift] = [0, 0];
    for (;;) {
      const byte = this.byte();
      value += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return value;
      shift += 7;
    }
  }

  skipName(): void {
    const length = this.leb();
    this.at += length;
  }
}

/** Marks the memory import in the import section at `reader` shared and returns its limits. */
function shareMemory(reader: Reader): { pages: number; maxPages: number } | undefined {
  let found: { pages: number; maxPages: number } | undefined;
  for (let left = reader.leb(); left > 0; left -= 1) {
    reader.skipName();
    reader.skipName();
    const kind = reader.byte();
    if (kind === KIND.function) reader.leb();
    else if (kind === KIND.global) reader.at += 2;
    else if (kind === KIND.tag) {
      reader.at += 1;
      reader.leb();
    } else {
      if (kind === KIND.table) reader.at += 1;
      const flagsAt = reader.at;
      const flags = reader.byte();
      const pages = reader.leb();
      const maxPages = (flags & LIMITS.hasMax) === 0 ? undefined : reader.leb();
      if (kind === KIND.memory) {
        // A shared memory must say how large it may get.
        if (maxPages === undefined) throw new TypeError("the emulator's memory import has no maximum");
        reader.bytes[flagsAt] = flags | LIMITS.shared;
        found = { pages, maxPages };
      }
    }
  }
  return found;
}

/** The bytes of the two modules, and the memory they import. */
export function prepareEmulator(module: Uint8Array): {
  readonly process: Uint8Array<ArrayBuffer>;
  readonly thread: Uint8Array<ArrayBuffer>;
  readonly pages: number;
  readonly maxPages: number;
} {
  const process = new Uint8Array(module);
  const reader = new Reader(process);
  const HEADER = 8;
  reader.at = HEADER;
  let memory: { pages: number; maxPages: number } | undefined;
  const kept: Uint8Array[] = [process.subarray(0, HEADER)];
  while (reader.at < process.byteLength) {
    const start = reader.at;
    const id = reader.byte();
    const size = reader.leb();
    const end = reader.at + size;
    if (id === SECTION.import) memory = shareMemory(reader);
    if (id !== SECTION.data && id !== SECTION.dataCount) kept.push(process.subarray(start, end));
    reader.at = end;
  }
  if (memory === undefined) throw new TypeError("the module is not the rv64 emulator: it imports no memory");
  const thread = new Uint8Array(kept.reduce((length, part) => length + part.byteLength, 0));
  let at = 0;
  for (const part of kept) {
    thread.set(part, at);
    at += part.byteLength;
  }
  return { process, thread, ...memory };
}

/** Compiles the emulator from the bytes of crates/rv64-emu's wasm build. */
export async function compileEmulator(
  module: Uint8Array,
  options: { readonly translate?: boolean } = {}
): Promise<Emulator> {
  const { process, thread, pages, maxPages } = prepareEmulator(module);
  const [first, later] = await Promise.all([WebAssembly.compile(process), WebAssembly.compile(thread)]);
  return { process: first, thread: later, pages, maxPages, translate: options.translate ?? true };
}

/** The emulator a host shared with this runner as `rv64`, if it gave one. */
export function emulatorOf(shared: unknown): Emulator | undefined {
  if (typeof shared !== "object" || shared === null || !("rv64" in shared)) return undefined;
  const { rv64 } = shared;
  if (typeof rv64 !== "object" || rv64 === null) return undefined;
  const { process, thread, pages, maxPages, translate } = rv64 as Record<string, unknown>;
  if (!(process instanceof WebAssembly.Module) || !(thread instanceof WebAssembly.Module)) return undefined;
  if (typeof pages !== "number" || typeof maxPages !== "number") return undefined;
  const arena = "arena" in shared && shared.arena instanceof WebAssembly.Memory ? shared.arena : undefined;
  return {
    process,
    thread,
    pages,
    maxPages,
    translate: translate !== false,
    ...(arena === undefined ? {} : { arena })
  };
}
