/**
 * The functions crates/rv64-emu imports as `far`: loads, stores and atomic steps on the memory
 * processes share (elf/window.ts), by offset. They are a WebAssembly module of their own, whose
 * only memory is that one, so the emulator reaches a second memory without being built for two.
 */

/** Value types, and the kind of an import or export that is a function or a memory. */
const I32 = 0x7f;
const I64 = 0x7e;

/** The functions by name: the parameters after the offset, the result, and the instruction. */
const FUNCTIONS: readonly (readonly [string, readonly number[], number | undefined, readonly number[]])[] = [
  ["load8", [], I32, [0x2d, 0, 0]],
  ["load16", [], I32, [0x2f, 0, 0]],
  ["load32", [], I32, [0x28, 0, 0]],
  ["load64", [], I64, [0x29, 0, 0]],
  ["store8", [I32], undefined, [0x3a, 0, 0]],
  ["store16", [I32], undefined, [0x3b, 0, 0]],
  ["store32", [I32], undefined, [0x36, 0, 0]],
  ["store64", [I64], undefined, [0x37, 0, 0]],
  // The atomic instructions take the alignment of their width.
  ["aload32", [], I32, [0xfe, 0x10, 2, 0]],
  ["aload64", [], I64, [0xfe, 0x11, 3, 0]],
  ["cas32", [I32, I32], I32, [0xfe, 0x48, 2, 0]],
  ["cas64", [I64, I64], I64, [0xfe, 0x49, 3, 0]]
];

function leb(value: number): number[] {
  const bytes: number[] = [];
  for (let left = value; ; left >>>= 7) {
    if (left < 0x80) return [...bytes, left];
    bytes.push((left & 0x7f) | 0x80);
  }
}

const section = (id: number, body: readonly number[]): number[] => [id, ...leb(body.length), ...body];
const list = (items: readonly (readonly number[])[]): number[] => [...leb(items.length), ...items.flat()];
const name = (text: string): number[] => [...leb(text.length), ...Array.from(text, (char) => char.charCodeAt(0))];

/** The module, importing a shared memory of at most `maxPages` pages as `e.m`. */
function assemble(maxPages: number): Uint8Array<ArrayBuffer> {
  const types = FUNCTIONS.map(([, params, result]) => [
    0x60,
    ...list([[I32], ...params.map((param) => [param])]),
    ...list(result === undefined ? [] : [[result]])
  ]);
  const bodies = FUNCTIONS.map(([, params, , instruction]) => {
    const code = [0, ...[0, ...params.keys()].flatMap((_, local) => [0x20, local]), ...instruction, 0x0b];
    return [...leb(code.length), ...code];
  });
  return new Uint8Array([
    ...[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
    ...section(1, list(types)),
    // A memory with a maximum, shared.
    ...section(2, list([[...name("e"), ...name("m"), 0x02, 0x03, ...leb(1), ...leb(maxPages)]])),
    ...section(3, list(FUNCTIONS.map((_, index) => leb(index)))),
    ...section(7, list(FUNCTIONS.map(([text], index) => [...name(text), 0x00, ...leb(index)]))),
    ...section(10, list(bodies))
  ]);
}

/**
 * What the emulator imports as `far`, over `arena`. Without one the functions do nothing: the
 * emulator calls them only for pages the process was given, and it is given none.
 */
export function farImports(arena: WebAssembly.Memory | undefined, maxPages: number): WebAssembly.ModuleImports {
  if (arena === undefined) {
    return Object.fromEntries(
      FUNCTIONS.map(([text, , result]) => [text, result === I64 ? (): bigint => 0n : (): number => 0])
    );
  }
  const module = new WebAssembly.Module(assemble(maxPages));
  return { ...new WebAssembly.Instance(module, { e: { m: arena } }).exports };
}
