// Checks a module's wasi_snapshot_preview1 imports against the guest's `require('wasi')` imports:
// every import must exist with the module's parameter count.
// Usage: node packages/node-layer/test/wasi-imports.ts <module.wasm>
import fs from "node:fs";

import { openSession } from "./harness.ts";

type Signature = { readonly params: number; readonly results: number };

function leb(bytes: Uint8Array, at: { i: number }): number {
  let result = 0;
  for (let shift = 0; ; shift += 7) {
    const byte = bytes[at.i++] ?? 0;
    result += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return result;
  }
}

/** The function imports of one module namespace, from the type and import sections. */
function functionImports(bytes: Uint8Array, namespace: string): Map<string, Signature> {
  const text = new TextDecoder();
  const name = (at: { i: number }): string => {
    const length = leb(bytes, at);
    at.i += length;
    return text.decode(bytes.subarray(at.i - length, at.i));
  };
  const types: Signature[] = [];
  const found = new Map<string, Signature>();
  const at = { i: 8 };
  while (at.i < bytes.length) {
    const id = bytes[at.i++];
    const size = leb(bytes, at);
    const end = at.i + size;
    if (id === 1) {
      for (let count = leb(bytes, at); count > 0; count -= 1) {
        at.i += 1;
        const params = leb(bytes, at);
        at.i += params;
        const results = leb(bytes, at);
        at.i += results;
        types.push({ params, results });
      }
    } else if (id === 2) {
      for (let count = leb(bytes, at); count > 0; count -= 1) {
        const module = name(at);
        const field = name(at);
        const kind = bytes[at.i++];
        if (kind === 0) {
          const type = types[leb(bytes, at)];
          if (module === namespace && type !== undefined) found.set(field, type);
        } else if (kind === 1) {
          at.i += 1;
          const flags = leb(bytes, at);
          leb(bytes, at);
          if ((flags & 1) !== 0) leb(bytes, at);
        } else if (kind === 2) {
          const flags = leb(bytes, at);
          leb(bytes, at);
          if ((flags & 1) !== 0) leb(bytes, at);
        } else if (kind === 3) {
          at.i += 2;
        } else {
          leb(bytes, at);
        }
      }
      return found;
    }
    at.i = end;
  }
  return found;
}

const wasmPath = process.argv[2];
if (wasmPath === undefined) throw new Error("usage: wasi-imports.ts <module.wasm>");
const wanted = functionImports(new Uint8Array(fs.readFileSync(wasmPath)), "wasi_snapshot_preview1");

const session = await openSession();
let provided: Record<string, number>;
try {
  const code =
    "const { WASI } = require('wasi'); const w = new WASI({ version: 'preview1' }).wasiImport; console.log(JSON.stringify(Object.fromEntries(Object.keys(w).map((k) => [k, w[k].length]))));";
  const run = await session.run({ argv: ["--no-warnings", "-e", code] });
  if (run.code !== 0) throw new Error(`guest node exited ${run.code}: ${run.stderr}`);
  provided = JSON.parse(run.stdout) as Record<string, number>;
} finally {
  await session.close();
}

let missing = 0;
for (const [field, { params }] of [...wanted].sort(([a], [b]) => a.localeCompare(b))) {
  const length = provided[field];
  const ok = length === params;
  if (!ok) missing += 1;
  console.log(
    `${ok ? "ok  " : "MISS"} ${field}(${params} params)${ok ? "" : length === undefined ? ": not provided" : `: provided with ${length}`}`
  );
}
console.log(
  `${wanted.size - missing} of ${wanted.size} wasi_snapshot_preview1 imports provided with the module's arity; the binding has ${Object.keys(provided).length}`
);
process.exitCode = missing === 0 ? 0 : 1;
