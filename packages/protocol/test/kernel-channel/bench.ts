import { Worker } from "node:worker_threads";

import { BENCH_CONTROL } from "./bench-workers.ts";
import { endpoint, Inbox, message, num } from "./harness.ts";

const RUNS = Number(process.argv[2] ?? 5);
const MEASURE_MS = Number(process.argv[3] ?? 1000);
const WARMUP_MS = 300;
const PAYLOAD = 256;
const CLIENT_COUNTS = [1, 2, 4, 8, 16];
const workerUrl = new URL("./bench-workers.ts", import.meta.url);

type Run = {
  readonly median: number;
  readonly p99: number;
  readonly throughput: number;
  readonly mismatches: number;
  readonly parks: number;
};

function quantile(sorted: readonly number[], q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? Number.NaN;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function runOnce(clients: number): Promise<Run> {
  const kernel = new Inbox(new Worker(workerUrl, { workerData: { script: "benchKernel" } }));
  kernel.worker.postMessage({ kind: "open", count: clients });
  const opened = (await kernel.next("opened"))["channels"];
  if (!Array.isArray(opened)) throw new TypeError("kernel did not open channels");
  const control = new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT));
  const workers = opened.map(
    (channel: unknown) =>
      new Inbox(
        new Worker(workerUrl, {
          workerData: {
            script: "benchClient",
            endpoint: endpoint(message(channel)["endpoint"]),
            params: { control: control.buffer, payload: PAYLOAD }
          }
        })
      )
  );
  await Promise.all(workers.map((worker) => worker.next("ready")));
  const results = workers.map((worker) => worker.next("result"));
  Atomics.store(control, BENCH_CONTROL.go, 1);
  Atomics.notify(control, BENCH_CONTROL.go);
  await sleep(WARMUP_MS);
  Atomics.store(control, BENCH_CONTROL.measure, 1);
  const started = performance.now();
  await sleep(MEASURE_MS);
  Atomics.store(control, BENCH_CONTROL.stop, 1);
  const elapsed = performance.now() - started;
  const finished = await Promise.all(results);
  kernel.worker.postMessage({ kind: "stop" });
  const stats = message((await kernel.next("stopped"))["stats"]);
  await Promise.all([kernel.worker.terminate(), ...workers.map((worker) => worker.worker.terminate())]);

  const batches = finished
    .flatMap((result) => {
      const values = result["batches"];
      return Array.isArray(values) ? values.filter((value: unknown): value is number => typeof value === "number") : [];
    })
    .sort((a, b) => a - b);
  const calls = finished.reduce((sum, result) => sum + num(result, "calls"), 0);
  return {
    median: quantile(batches, 0.5),
    p99: quantile(batches, 0.99),
    throughput: calls / (elapsed / 1000),
    mismatches: finished.reduce((sum, result) => sum + num(result, "mismatches"), 0),
    parks: num(stats, "parks")
  };
}

const runs = new Map<number, Run[]>(CLIENT_COUNTS.map((clients) => [clients, []]));
for (let run = 0; run < RUNS; run += 1) {
  for (const clients of CLIENT_COUNTS) runs.get(clients)?.push(await runOnce(clients));
}

const range = (values: number[], digits: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return `${quantile(sorted, 0.5).toFixed(digits)} (${sorted[0]?.toFixed(digits)}..${sorted.at(-1)?.toFixed(digits)})`;
};

console.log(
  `kernel-channel transport, ${PAYLOAD}-byte input, ${RUNS} interleaved runs of ${MEASURE_MS} ms per row; per-call µs are means of ${1000}-call batches`
);
console.log(
  "clients | median µs/call (range) | p99 µs/call (range) | calls/s, millions (range) | mismatches | kernel parks"
);
for (const [clients, results] of runs) {
  console.log(
    [
      String(clients).padStart(7),
      range(
        results.map((result) => result.median),
        2
      ),
      range(
        results.map((result) => result.p99),
        2
      ),
      range(
        results.map((result) => result.throughput / 1e6),
        2
      ),
      String(results.reduce((sum, result) => sum + result.mismatches, 0)),
      String(results.reduce((sum, result) => sum + result.parks, 0))
    ].join(" | ")
  );
}
