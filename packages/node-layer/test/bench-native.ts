// gzip, gunzip, and sha512 of 50 MiB on three sides, alternating: the layer (timed inside the guest),
// host Node, and node-native.wasm called directly from host Node with no layer in between. The third
// side separates the cost of running the library as wasm from the cost of the binding around it.
// Usage: node packages/node-layer/test/bench-native.ts [runs]
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ZLIB_CONSTANTS } from "../src/generated/node-data.ts";
import { Native } from "../src/native.ts";
import { NATIVE_PATH, openSession } from "./harness.ts";

const runs = Number(process.argv[2] ?? 7);
const SIZE = 50 * 1024 * 1024;

const PROGRAM = `
const zlib = require('zlib');
const crypto = require('crypto');
const SIZE = ${SIZE};
const input = Buffer.allocUnsafe(SIZE);
let x = 2463534242;
for (let i = 0; i < SIZE; i += 4) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; input.writeUInt32LE((x >>> 0) & 0x3f3f3f3f, i); }
const time = (fn) => { const t = process.hrtime.bigint(); const out = fn(); return [Number(process.hrtime.bigint() - t) / 1e6, out]; };
const [gzipMs, gz] = time(() => zlib.gzipSync(input));
const [gunzipMs, back] = time(() => zlib.gunzipSync(gz));
const [sha512Ms, digest] = time(() => crypto.createHash('sha512').update(input).digest('hex'));
console.log(JSON.stringify({ gzipMs, gunzipMs, sha512Ms, gzBytes: gz.length, roundTrip: back.equals(input), digest: digest.slice(0, 16) }));
`;

type Sample = {
  gzipMs: number;
  gunzipMs: number;
  sha512Ms: number;
  gzBytes: number;
  roundTrip: boolean;
  digest: string;
};

function parse(stdout: string): Sample {
  const value: unknown = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}");
  return value as Sample;
}

/** gzip, gunzip, and sha512 through the raw exports, copying in and out once as the binding does. */
function direct(module: WebAssembly.Module, input: Uint8Array): Sample {
  const native = new Native(module);
  const wasm = native.exports;
  const errorSlot = native.alloc(12);
  const run = (mode: number, data: Uint8Array, init: (ctx: number) => void): Uint8Array => {
    const ctx = wasm.nz_create(mode);
    init(ctx);
    const inPtr = native.alloc(data.byteLength);
    native.view(inPtr, data.byteLength).set(data);
    const chunk = 1 << 16;
    const outPtr = native.alloc(chunk);
    const parts: Uint8Array[] = [];
    let offset = 0;
    for (;;) {
      wasm.nz_set_buffers(
        ctx,
        inPtr + offset,
        data.byteLength - offset,
        outPtr,
        chunk,
        ZLIB_CONSTANTS["Z_FINISH"] ?? 4
      );
      wasm.nz_work(ctx);
      if (wasm.nz_error(ctx, errorSlot) !== 0) throw new Error("native error");
      offset = data.byteLength - wasm.nz_avail_in(ctx);
      const produced = chunk - wasm.nz_avail_out(ctx);
      parts.push(native.view(outPtr, produced).slice());
      if (wasm.nz_avail_out(ctx) !== 0) break;
    }
    wasm.nz_destroy(ctx);
    wasm.nz_free(inPtr);
    wasm.nz_free(outPtr);
    return Buffer.concat(parts);
  };
  const t0 = performance.now();
  const gz = run(ZLIB_CONSTANTS["GZIP"] ?? 3, input, (ctx) => wasm.nz_zlib_init(ctx, -1, 15, 8, 0, 0, 0, 0));
  const t1 = performance.now();
  const back = run(ZLIB_CONSTANTS["GUNZIP"] ?? 4, gz, (ctx) => wasm.nz_zlib_init(ctx, -1, 15, 8, 0, 0, 0, 0));
  const t2 = performance.now();
  // sha512 runs in OpenSSL's EVP (native/digest.cc), as the binding runs it.
  const dg = wasm as unknown as Record<string, (...args: number[]) => number>;
  const call = (name: string, ...args: number[]): number =>
    (
      dg[name] ??
      ((): never => {
        throw new Error(`no ${name}`);
      })
    )(...args);
  const name = native.alloc(7);
  native.view(name, 7).set(new TextEncoder().encode("sha512\0"));
  const id = native.alloc(4);
  const handle = call("oc_dg_ctx_new", call("oc_dg_lookup", name, id), 0);
  const block = native.alloc(1 << 20);
  for (let at = 0; at < input.byteLength; at += 1 << 20) {
    const part = input.subarray(at, at + (1 << 20));
    native.view(block, part.byteLength).set(part);
    call("oc_dg_ctx_update", handle, block, part.byteLength);
  }
  const out = native.alloc(64);
  call("oc_dg_ctx_final", handle, out, 64);
  call("oc_dg_ctx_free", handle);
  const t3 = performance.now();
  return {
    gzipMs: t1 - t0,
    gunzipMs: t2 - t1,
    sha512Ms: t3 - t2,
    gzBytes: gz.byteLength,
    roundTrip: Buffer.from(back).equals(Buffer.from(input)),
    digest: Buffer.from(native.view(out, 8)).toString("hex")
  };
}

const stats = (values: readonly number[]): string => {
  const sorted = [...values].sort((a, b) => a - b);
  return `median ${(sorted[Math.floor(sorted.length / 2)] ?? Number.NaN).toFixed(0)} ms (${(sorted[0] ?? Number.NaN).toFixed(0)}-${(sorted.at(-1) ?? Number.NaN).toFixed(0)})`;
};

const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "node-layer-bench-native-"));
fs.writeFileSync(path.join(hostDir, "main.js"), PROGRAM);
const input = (() => {
  const out = Buffer.allocUnsafe(SIZE);
  let x = 2463534242;
  for (let i = 0; i < SIZE; i += 4) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out.writeUInt32LE((x >>> 0) & 0x3f3f3f3f, i);
  }
  return out;
})();
const module = new WebAssembly.Module(fs.readFileSync(NATIVE_PATH));
const session = await openSession();
const samples: Record<"layer" | "host" | "direct", Sample[]> = { layer: [], host: [], direct: [] };
try {
  await session.plumber.writeFiles({ "/workspace/bench/main.js": PROGRAM });
  for (let run = 0; run < runs; run += 1) {
    const sides = run % 2 === 0 ? (["layer", "host", "direct"] as const) : (["direct", "host", "layer"] as const);
    for (const side of sides) {
      if (side === "layer") {
        const result = await session.run({
          argv: ["/workspace/bench/main.js"],
          cwd: "/workspace/bench",
          timeoutMs: 300_000
        });
        if (result.code !== 0) throw new Error(`layer run failed: ${result.stderr}`);
        samples.layer.push(parse(result.stdout));
      } else if (side === "host") {
        const result = spawnSync(process.execPath, ["main.js"], { cwd: hostDir, encoding: "utf8" });
        if (result.status !== 0) throw new Error(`host run failed: ${result.stderr}`);
        samples.host.push(parse(result.stdout));
      } else {
        samples.direct.push(direct(module, input));
      }
    }
  }
} finally {
  await session.close();
  fs.rmSync(hostDir, { recursive: true, force: true });
}

const reference = samples.host[0];
for (const [side, list] of Object.entries(samples)) {
  for (const sample of list) {
    if (!sample.roundTrip || sample.gzBytes !== reference?.gzBytes || sample.digest !== reference.digest)
      throw new Error(`${side} produced a different result: ${JSON.stringify(sample)}`);
  }
}
console.log(
  `${runs} runs per side, alternating; 50 MiB input, gzip level 6 (${reference?.gzBytes} bytes out); times measured inside each side`
);
for (const key of ["gzipMs", "gunzipMs", "sha512Ms"] as const) {
  console.log(
    `  ${key.replace("Ms", "")}: layer ${stats(samples.layer.map((s) => s[key]))}, wasm direct ${stats(samples.direct.map((s) => s[key]))}, host ${stats(samples.host.map((s) => s[key]))}`
  );
}
