/** Reads a wasm binary's import module names and export names without compiling it. */

export type WasmInterface = { readonly importModules: readonly string[]; readonly exports: readonly string[] };

const IMPORT_SECTION = 2;
const EXPORT_SECTION = 7;

class Reader {
  at = 0;
  readonly #bytes: Uint8Array;
  readonly #text = new TextDecoder();

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  get done(): boolean {
    return this.at >= this.#bytes.byteLength;
  }

  byte(): number {
    const value = this.#bytes[this.at];
    if (value === undefined) throw new RangeError("truncated wasm binary");
    this.at += 1;
    return value;
  }

  u32(): number {
    let result = 0;
    let shift = 0;
    for (;;) {
      const byte = this.byte();
      result |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result >>> 0;
      shift += 7;
    }
  }

  name(): string {
    const length = this.u32();
    const text = this.#text.decode(this.#bytes.subarray(this.at, this.at + length));
    this.at += length;
    return text;
  }

  skipLimits(): void {
    const flags = this.byte();
    this.u32();
    if ((flags & 1) !== 0) this.u32();
  }
}

function skipImportDescriptor(reader: Reader): void {
  const kind = reader.byte();
  switch (kind) {
    case 0x00:
      reader.u32();
      return;
    case 0x01:
      reader.byte();
      reader.skipLimits();
      return;
    case 0x02:
      reader.skipLimits();
      return;
    case 0x03:
      reader.byte();
      reader.byte();
      return;
    case 0x04:
      reader.byte();
      reader.u32();
      return;
    default:
      throw new RangeError(`unknown wasm import kind ${kind}`);
  }
}

export function readWasmInterface(bytes: Uint8Array): WasmInterface {
  const reader = new Reader(bytes);
  reader.at = 8;
  const importModules = new Set<string>();
  const exports: string[] = [];
  while (!reader.done) {
    const id = reader.byte();
    const size = reader.u32();
    const end = reader.at + size;
    if (id === IMPORT_SECTION) {
      for (let count = reader.u32(); count > 0; count -= 1) {
        importModules.add(reader.name());
        reader.name();
        skipImportDescriptor(reader);
      }
    } else if (id === EXPORT_SECTION) {
      for (let count = reader.u32(); count > 0; count -= 1) {
        exports.push(reader.name());
        reader.byte();
        reader.u32();
      }
    }
    reader.at = end;
  }
  return { importModules: [...importModules], exports };
}
