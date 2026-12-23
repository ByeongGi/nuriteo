// Each digest both ways node-native.wasm can run it, called directly from host Node: native/crypto.zig
// (hash_*) and OpenSSL's EVP (native/digest.cc), at 16 B, 1 KiB, 64 KiB, and 16 MiB, alternating.
// crypto.zig keeps the digests it runs faster; this is how that was decided.
// Usage: node packages/node-layer/test/bench-digest.ts [runs] [md5,sha1,...]
import crypto from "node:crypto";
import fs from "node:fs";

import { Native, NativeBuffer } from "../src/native.ts";
import { NATIVE_PATH } from "./harness.ts";

const runs = Number(process.argv[2] ?? 5);
const algorithms = (
  process.argv[3] ?? "md5,sha1,sha256,sha512,sha3-256,shake256,blake2b512,blake2s256,ripemd160,sm3"
).split(",");
const native = new Native(new WebAssembly.Module(fs.readFileSync(NATIVE_PATH)), {}, (into) =>
  crypto.randomFillSync(into)
);
const wasm = native.exports;
const call = (name: string, ...args: number[]): number => {
  const fn = (wasm as unknown as Record<string, ((...values: number[]) => number) | undefined>)[name];
  if (fn === undefined) throw new Error(`node-native.wasm has no ${name}`);
  return fn(...args);
};
const io = new NativeBuffer(native);
const CHUNK = 1 << 20;
const scratch = native.alloc(64);
const zigIds = new Map(
  new TextDecoder()
    .decode(native.view(wasm.hash_names(), wasm.hash_names_len()))
    .split("\0")
    .map((name, id) => [name, id] as const)
);

/** The EVP_MD for `name` and its OpenSSL name, which is also crypto.zig's name for it. */
function resolve(name: string): { md: number; opensslName: string } {
  const text = native.alloc(name.length + 1);
  native.view(text, name.length + 1).set([...new TextEncoder().encode(name), 0]);
  const md = call("oc_dg_lookup", text, scratch);
  if (md === 0) throw new Error(`OpenSSL has no ${name}`);
  return { md, opensslName: native.cString(call("oc_dg_info", md, scratch)) };
}

function zig(id: number, data: Uint8Array, length: number): Uint8Array {
  const handle = wasm.hash_new(id);
  for (let at = 0; at < data.byteLength; at += CHUNK) {
    const part = data.subarray(at, at + CHUNK);
    wasm.hash_update(handle, native.copyIn(io, part), part.byteLength);
  }
  const out = io.reserve(length);
  wasm.hash_digest(handle, out, length);
  wasm.hash_free(handle);
  return native.view(out, length).slice();
}

function evp(md: number, data: Uint8Array, length: number): Uint8Array {
  const ctx = call("oc_dg_ctx_new", md, 0);
  for (let at = 0; at < data.byteLength; at += CHUNK) {
    const part = data.subarray(at, at + CHUNK);
    call("oc_dg_ctx_update", ctx, native.copyIn(io, part), part.byteLength);
  }
  const out = io.reserve(length);
  call("oc_dg_ctx_final", ctx, out, length);
  call("oc_dg_ctx_free", ctx);
  return native.view(out, length).slice();
}

const median = (values: number[]): number => [...values].sort((a, b) => a - b)[values.length >> 1] ?? Number.NaN;
console.log(`${runs} runs per side, alternating; each run hashes >= 32 MiB (20000 calls at 16 B); medians`);
for (const algorithm of algorithms) {
  const { md, opensslName } = resolve(algorithm);
  const id = zigIds.get(opensslName);
  for (const size of [16, 1024, 64 * 1024, 16 * 1024 * 1024]) {
    const data = crypto.randomBytes(size);
    const expected = crypto.createHash(algorithm).update(data).digest();
    const sides: [string, (data: Uint8Array) => Uint8Array][] = [
      ["openssl", (input) => evp(md, input, expected.byteLength)]
    ];
    if (id !== undefined) sides.push(["zig", (input) => zig(id, input, expected.byteLength)]);
    for (const [side, run] of sides)
      if (!expected.equals(run(data))) throw new Error(`${side} ${algorithm} differs from host Node`);
    const iterations = size === 16 ? 20000 : Math.max(2, Math.ceil((32 << 20) / size));
    const times = new Map<string, number[]>(sides.map(([side]) => [side, []]));
    for (let r = 0; r < runs; r += 1) {
      for (const [side, run] of r % 2 === 0 ? sides : [...sides].reverse()) {
        const start = performance.now();
        for (let i = 0; i < iterations; i += 1) run(data);
        times.get(side)?.push((performance.now() - start) / iterations);
      }
    }
    const cells = sides.map(([side]) => {
      const ms = median(times.get(side) ?? []);
      return `${side} ${(size / ms / 1000).toFixed(1).padStart(7)} MB/s ${(ms * 1000).toFixed(2).padStart(10)} us`;
    });
    console.log(`${algorithm.padEnd(10)} ${String(size).padStart(8)} B  ${cells.join(" | ")}`);
  }
}
