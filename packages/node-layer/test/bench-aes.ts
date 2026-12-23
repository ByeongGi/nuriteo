// AES-CTR, AES-CBC, and AES-GCM encryption both ways an async WebCrypto job can run, inside a Node
// worker as the harness runs the layer: OpenSSL in node-native.wasm (oc_aes_cipher, with the copies
// in and out the binding makes) and the worker's own crypto.subtle (importKey, then encrypt). The
// crossover sets ENGINE_AES_MIN_BYTES in src/bindings/webcrypto.ts.
// Usage: [SIZES=256,1024,...] [MODES=AES-GCM,...] node packages/node-layer/test/bench-aes.ts [runs]
import crypto from "node:crypto";
import fs from "node:fs";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

import { Native } from "../src/native.ts";
import { NATIVE_PATH } from "./harness.ts";

const SIZES = (process.env.SIZES ?? "256,512,1024,2048,4096,8192,16384,65536,262144,1048576,4194304,16777216,67108864")
  .split(",")
  .map(Number);
/** Variant numbers of AESKeyVariant for 256-bit keys, and the WebCrypto parameters for each. */
const MODES = [
  { name: "AES-CTR", variant: 2, bits: 128 },
  { name: "AES-CBC", variant: 5, bits: 0 },
  { name: "AES-GCM", variant: 8, bits: 16 }
] as const;

/** Per-call ms over the runs: median, fastest, slowest. */
type Spread = { med: number; min: number; max: number };
type Row = { mode: string; size: number; openssl: Spread; engine: Spread };

async function measure(runs: number): Promise<Row[]> {
  const native = new Native(new WebAssembly.Module(fs.readFileSync(NATIVE_PATH)), {}, (into) =>
    crypto.randomFillSync(into)
  );
  const call = (name: string, ...args: number[]): number => {
    const fn = (native.exports as unknown as Record<string, ((...values: number[]) => number) | undefined>)[name];
    if (fn === undefined) throw new Error(`node-native.wasm has no ${name}`);
    return fn(...args);
  };
  const copyIn = (bytes: Uint8Array): number => {
    const pointer = call("oc_malloc", Math.max(bytes.byteLength, 1));
    native.view(pointer, bytes.byteLength).set(bytes);
    return pointer;
  };
  const key = crypto.randomBytes(32);
  const iv = new Uint8Array(16);
  const rows: Row[] = [];
  for (const mode of MODES.filter((one) => process.env.MODES?.split(",").includes(one.name) ?? true)) {
    const ivLength = mode.name === "AES-GCM" ? 12 : 16;
    const viaOpenSSL = (input: Uint8Array): ArrayBuffer => {
      const pointers = [copyIn(key), copyIn(iv.subarray(0, ivLength)), copyIn(new Uint8Array(0)), copyIn(input)];
      const [k, v, a, d] = pointers as [number, number, number, number];
      if (
        call("oc_aes_cipher", mode.variant, 1, k, key.byteLength, v, ivLength, mode.bits, a, 0, d, input.byteLength) !==
        1
      )
        throw new Error("oc_aes_cipher failed");
      const out = native.view(call("oc_out_ptr"), call("oc_out_len")).slice().buffer;
      call("oc_out_release");
      for (const pointer of pointers) call("oc_free", pointer);
      return out;
    };
    const params =
      mode.name === "AES-CTR"
        ? { name: mode.name, counter: iv, length: 128 }
        : { name: mode.name, iv: iv.subarray(0, ivLength) };
    const viaEngine = async (input: Uint8Array): Promise<ArrayBuffer> =>
      crypto.subtle.encrypt(params, await crypto.subtle.importKey("raw", key, mode.name, false, ["encrypt"]), input);
    for (const size of SIZES) {
      const input = new Uint8Array(crypto.randomBytes(size));
      if (!Buffer.from(viaOpenSSL(input)).equals(Buffer.from(await viaEngine(input))))
        throw new Error(`${mode.name} ${size}: the two sides differ`);
      const iterations = Math.max(1, Math.min(200, Math.round((4 << 20) / size)));
      const times: Record<"openssl" | "engine", number[]> = { openssl: [], engine: [] };
      for (let run = 0; run < runs; run += 1) {
        for (const side of run % 2 === 0 ? (["openssl", "engine"] as const) : (["engine", "openssl"] as const)) {
          const start = performance.now();
          for (let i = 0; i < iterations; i += 1) {
            if (side === "openssl") viaOpenSSL(input);
            else await viaEngine(input);
          }
          times[side].push((performance.now() - start) / iterations);
        }
      }
      const spread = (values: number[]): Spread => {
        const sorted = [...values].sort((a, b) => a - b);
        return {
          med: sorted[sorted.length >> 1] ?? Number.NaN,
          min: sorted[0] ?? Number.NaN,
          max: sorted.at(-1) ?? Number.NaN
        };
      };
      rows.push({ mode: mode.name, size, openssl: spread(times.openssl), engine: spread(times.engine) });
    }
  }
  return rows;
}

if (isMainThread) {
  const runs = Number(process.argv[2] ?? 5);
  const worker = new Worker(new URL(import.meta.url), { workerData: { runs } });
  const rows = await new Promise<Row[]>((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
  });
  console.log(
    `${runs} runs per side, alternating, in a Node ${process.version} worker; 256-bit keys; per-call ms as median (fastest..slowest run)`
  );
  for (const row of rows) {
    const rate = (time: Spread): string =>
      `${(row.size / time.med / 1000).toFixed(1).padStart(8)} MB/s ${time.med.toFixed(4).padStart(10)} ms (${time.min.toFixed(4)}..${time.max.toFixed(4)})`;
    console.log(
      `${row.mode} ${String(row.size).padStart(9)} B  openssl ${rate(row.openssl)} | engine ${rate(row.engine)} | engine/openssl ${(row.engine.med / row.openssl.med).toFixed(3)}`
    );
  }
  await worker.terminate();
} else {
  parentPort?.postMessage(await measure((workerData as { runs: number }).runs));
}
