import { parentPort, workerData } from "node:worker_threads";

import {
  attachChannel,
  done,
  FRAME,
  FRAME_FIELD,
  input,
  KernelServer,
  SyncClient
} from "../../src/kernel-channel/index.ts";
import type { KernelHandler } from "../../src/kernel-channel/index.ts";
import { endpoint, message, num, str } from "./harness.ts";

export const BENCH_NR = 0x8100;
export const BENCH_CONTROL = Object.freeze({ go: 0, measure: 1, stop: 2 });
export const BATCH = 1000;

/** P1's check: one word per 64-byte cache line plus the last word, so a copy that skipped a line shows. */
export function payloadSum(words: Int32Array, count: number): number {
  let sum = 0;
  for (let index = 0; index < count; index += 16) sum = (sum + (words[index] ?? 0)) | 0;
  return (sum + (words[count - 1] ?? 0)) | 0;
}

function runKernel(port: NonNullable<typeof parentPort>): void {
  const server = new KernelServer<never>();
  const scratch = new Uint8Array(FRAME.maxDataLength);
  const scratchWords = new Int32Array(scratch.buffer);
  const handler: KernelHandler<never> = {
    handle(_task, _slot, { bytes: frame }) {
      const inLen =
        (frame[FRAME_FIELD.inLen] ?? 0) |
        ((frame[FRAME_FIELD.inLen + 1] ?? 0) << 8) |
        ((frame[FRAME_FIELD.inLen + 2] ?? 0) << 16);
      scratch.set(frame.subarray(FRAME.headerLength, FRAME.headerLength + inLen));
      return done(payloadSum(scratchWords, inLen >> 2) >>> 0);
    },
    timer() {},
    hostEvent() {}
  };
  port.on("message", (value: unknown) => {
    const kind = str(value, "kind");
    if (kind === "open")
      port.postMessage({
        kind: "opened",
        channels: Array.from({ length: num(value, "count") }, () => server.openChannel())
      });
    else if (kind === "stop") server.stop();
  });
  server.run(handler).then(() => port.postMessage({ kind: "stopped", stats: { ...server.stats } }));
}

function runClient(port: NonNullable<typeof parentPort>, data: Readonly<Record<string, unknown>>): void {
  const params = message(data["params"]);
  const control = params["control"];
  if (!(control instanceof SharedArrayBuffer)) throw new TypeError("bench client needs a control buffer");
  const flags = new Int32Array(control);
  const length = num(params, "payload");
  const payload = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) payload[index] = (index * 131 + 7) & 255;
  const words = new Int32Array(payload.buffer);
  const client = new SyncClient(attachChannel(endpoint(data["endpoint"])));
  const batches: number[] = [];
  let calls = 0;
  let mismatches = 0;
  port.postMessage({ kind: "ready" });
  while (Atomics.load(flags, BENCH_CONTROL.go) === 0) Atomics.wait(flags, BENCH_CONTROL.go, 0);
  let batchStart = performance.now();
  for (let seq = 0; Atomics.load(flags, BENCH_CONTROL.stop) === 0; seq += 1) {
    words[0] = seq;
    const expected = payloadSum(words, length >> 2) >>> 0;
    if (client.call(BENCH_NR, [input(payload), length]).value !== expected) mismatches += 1;
    if (Atomics.load(flags, BENCH_CONTROL.measure) === 0) {
      batchStart = performance.now();
      continue;
    }
    calls += 1;
    if (calls % BATCH === 0) {
      const now = performance.now();
      batches.push(((now - batchStart) * 1000) / BATCH);
      batchStart = now;
    }
  }
  port.postMessage({ kind: "result", calls, mismatches, batches });
}

const port = parentPort;
if (port !== null) {
  const data = message(workerData);
  if (str(data, "script") === "benchKernel") runKernel(port);
  else runClient(port, data);
}
