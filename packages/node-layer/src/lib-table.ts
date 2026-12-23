import type { BuiltinSources } from "./builtins.ts";

/**
 * Node's lib/ as one binary table, which scripts/build-lib.ts writes: a u32 module count, then for
 * each module four u32s (id offset, id length, source offset, source length, in bytes from the
 * table's start), then the UTF-8 ids and sources. All little-endian. A process reads the index and
 * decodes a module's source only when it compiles it.
 */
const ENTRY_WORDS = 4;

export function encodeLibTable(sources: Readonly<Record<string, string>>): Uint8Array {
  const encoder = new TextEncoder();
  const entries = Object.entries(sources).map(([id, source]) => [encoder.encode(id), encoder.encode(source)] as const);
  const headerBytes = 4 + entries.length * ENTRY_WORDS * 4;
  const size = entries.reduce((total, [id, source]) => total + id.byteLength + source.byteLength, headerBytes);
  const table = new Uint8Array(size);
  const view = new DataView(table.buffer);
  view.setUint32(0, entries.length, true);
  let at = headerBytes;
  entries.forEach(([id, source], index) => {
    const entry = 4 + index * ENTRY_WORDS * 4;
    table.set(id, at);
    view.setUint32(entry, at, true);
    view.setUint32(entry + 4, id.byteLength, true);
    at += id.byteLength;
    table.set(source, at);
    view.setUint32(entry + 8, at, true);
    view.setUint32(entry + 12, source.byteLength, true);
    at += source.byteLength;
  });
  return table;
}

/** A copy of `table` in memory every process can read, for a host to share with its runners as `{ lib }`. */
export function shareLibTable(table: Uint8Array): SharedArrayBuffer {
  const shared = new SharedArrayBuffer(table.byteLength);
  new Uint8Array(shared).set(table);
  return shared;
}

/**
 * The module sources of an encoded table, each decoded when first read. `table` may be a view of
 * a SharedArrayBuffer: every read copies its bytes out, since TextDecoder refuses shared views.
 */
export function libSources(table: Uint8Array): BuiltinSources {
  // Created now, before Node's bootstrap replaces the global TextDecoder.
  const decoder = new TextDecoder();
  const shared = !(table.buffer instanceof ArrayBuffer);
  const decode = (start: number, length: number): string =>
    decoder.decode(shared ? table.slice(start, start + length) : table.subarray(start, start + length));
  const view = new DataView(table.buffer, table.byteOffset, table.byteLength);
  const fail = (): never => {
    throw new TypeError("not a Node lib table");
  };
  if (table.byteLength < 4) fail();
  const count = view.getUint32(0, true);
  if (4 + count * ENTRY_WORDS * 4 > table.byteLength) fail();
  const sources: Record<string, string> = {};
  for (let index = 0; index < count; index += 1) {
    const entry = 4 + index * ENTRY_WORDS * 4;
    const [idStart, idLength, sourceStart, sourceLength] = [0, 4, 8, 12].map((offset) =>
      view.getUint32(entry + offset, true)
    ) as [number, number, number, number];
    if (idStart + idLength > table.byteLength || sourceStart + sourceLength > table.byteLength) fail();
    Object.defineProperty(sources, decode(idStart, idLength), {
      enumerable: true,
      get: () => decode(sourceStart, sourceLength)
    });
  }
  return sources;
}
