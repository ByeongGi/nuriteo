import fs from "node:fs";
import { MessageChannel } from "node:worker_threads";

import { AsyncClient, attachChannel } from "../../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { asyncSys } from "../../../protocol/src/sys/index.ts";
import { requireTree } from "../../../module-loader/test/browser/test-inputs.ts";
import { bootKernel, Guest, shutdown } from "./harness.ts";
import type { Kernel } from "./harness.ts";

const { open: O, at: AT } = SYSCALL_FLAGS;
const ALL_OPS = ["getpid", "newfstatat", "openReadClose", "readfile", "small4k", "small1m"] as const;
type Op = (typeof ALL_OPS)[number];
const isOp = (name: string): name is Op => (ALL_OPS as readonly string[]).includes(name);
const OPS: readonly Op[] = (process.env["OPS"] ?? "getpid,newfstatat,openReadClose,readfile").split(",").filter(isOp);
const CLIENTS: readonly number[] = (process.env["CLIENTS"] ?? "1,2,4,8").split(",").map(Number);
const RUNS = Number(process.env["RUNS"] ?? 5);
const DURATION_MS = Number(process.env["DURATION_MS"] ?? 400);
const FILE = "/workspace/bench/f4k";
const SIZE = 4096;
const SMALL_FILE = "/workspace/bench/f100";
const SMALL_SIZE = 100;
const BUCKET_NS = 10;
/** A node_modules to load; by default tests/fixtures/vite-react-kernel's, from `pnpm fetch:test-inputs`. */
const TREE = process.env["TREE"] ?? `${requireTree("vite-react-kernel")}/node_modules`;

async function prepare(kernel: Kernel): Promise<void> {
  const main = asyncSys(new AsyncClient(attachChannel((await kernel.client.spawn()).endpoint)));
  await main.mkdirat(AT.AT_FDCWD, "/workspace/bench", 0o755);
  const fd = await main.openat(AT.AT_FDCWD, FILE, O.O_CREAT | O.O_WRONLY, 0o644);
  await main.write(fd, new Uint8Array(SIZE).fill(7));
  await main.close(fd);
  const small = await main.openat(AT.AT_FDCWD, SMALL_FILE, O.O_CREAT | O.O_WRONLY, 0o644);
  await main.write(small, new Uint8Array(SMALL_SIZE).fill(9));
  await main.close(small);
}

function percentile(counts: Uint32Array, over: readonly number[], total: number, fraction: number): number {
  const rank = Math.ceil(total * fraction);
  let seen = 0;
  for (let bucket = 0; bucket < counts.length; bucket += 1) {
    seen += counts[bucket] ?? 0;
    if (seen >= rank) return ((bucket + 0.5) * BUCKET_NS) / 1000;
  }
  const sorted = [...over].sort((a, b) => a - b);
  return (sorted[rank - seen - 1] ?? Number.NaN) / 1000;
}

type Sample = {
  readonly medianUs: number;
  readonly p99Us: number;
  readonly callsPerSec: number;
  readonly wrong: number;
  readonly calls: number;
};

async function measure(kernel: Kernel, op: Op, clients: number): Promise<Sample> {
  const guests = await Promise.all(
    Array.from(
      { length: clients },
      async () =>
        new Guest("bench", await kernel.client.spawn(), {
          op,
          file: FILE,
          size: SIZE,
          smallFile: SMALL_FILE,
          smallSize: SMALL_SIZE,
          warmupMs: 150,
          durationMs: DURATION_MS
        })
    )
  );
  await Promise.all(guests.map((guest) => guest.next("warm")));
  for (const guest of guests) guest.post({ kind: "go" });
  const results = await Promise.all(guests.map((guest) => guest.result(30_000)));
  await Promise.all(guests.map((guest) => guest.terminate()));
  await Promise.all(guests.map((guest) => kernel.client.release(guest.task)));
  const counts = new Uint32Array(200_000);
  const over: number[] = [];
  let calls = 0;
  let wrong = 0;
  let elapsed = 0;
  for (const result of results) {
    const theirs = result["counts"];
    if (!(theirs instanceof Uint32Array)) throw new TypeError("bench result without a histogram");
    theirs.forEach((count, bucket) => (counts[bucket] = (counts[bucket] ?? 0) + count));
    over.push(...(Array.isArray(result["over"]) ? result["over"].map(Number) : []));
    calls += Number(result["calls"]);
    wrong += Number(result["wrong"]);
    elapsed = Math.max(elapsed, Number(result["elapsedMs"]));
  }
  return {
    medianUs: percentile(counts, over, calls, 0.5),
    p99Us: percentile(counts, over, calls, 0.99),
    callsPerSec: (calls / elapsed) * 1000,
    wrong,
    calls
  };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] ?? Number.NaN)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

function range(values: readonly number[]): string {
  return `${Math.min(...values).toFixed(2)}-${Math.max(...values).toFixed(2)}`;
}

/** Channels left open and idle during the micro bench, as processes blocked elsewhere would be. */
const IDLE = Number(process.env["IDLE"] ?? 0);

async function micro(): Promise<void> {
  const kernel = await bootKernel();
  await prepare(kernel);
  for (let idle = 0; idle < IDLE; idle += 1) await kernel.client.spawn();
  const samples = new Map<string, Sample[]>();
  for (let run = 0; run < RUNS; run += 1) {
    const order = run % 2 === 0 ? CLIENTS : [...CLIENTS].reverse();
    for (const clients of order) {
      for (const op of OPS) {
        const key = `${op}/${clients}`;
        samples.set(key, [...(samples.get(key) ?? []), await measure(kernel, op, clients)]);
      }
    }
  }
  console.log(
    `\nNode micro: ${RUNS} runs x ${DURATION_MS} ms per cell, ${IDLE} idle channels, latency per operation (openReadClose and small* are three syscalls; small4k and small1m read a ${SMALL_SIZE}-byte file with a 4 KiB or 1 MiB request)`
  );
  console.log("op | clients | median µs (range of run medians) | p99 µs (range) | total ops/s | wrong | ops timed");
  for (const op of OPS) {
    for (const clients of CLIENTS) {
      const runs = samples.get(`${op}/${clients}`) ?? [];
      const medians = runs.map((sample) => sample.medianUs);
      const p99s = runs.map((sample) => sample.p99Us);
      const rates = runs.map((sample) => sample.callsPerSec);
      const wrong = runs.reduce((sum, sample) => sum + sample.wrong, 0);
      const calls = runs.reduce((sum, sample) => sum + sample.calls, 0);
      console.log(
        `${op} | ${clients} | ${median(medians).toFixed(2)} (${range(medians)}) | ${median(p99s).toFixed(2)} (${range(p99s)}) | ${(median(rates) / 1e6).toFixed(2)}M | ${wrong} | ops ${calls}`
      );
    }
  }
  console.log(`ENOSYS during the bench: ${JSON.stringify([...(await kernel.client.enosysCounts())])}`);
  await shutdown(kernel);
}

type ProfileNode = {
  readonly id: number;
  readonly callFrame: { readonly functionName: string; readonly url: string; readonly lineNumber: number };
  readonly children?: readonly number[];
};
type Profile = { readonly nodes: readonly ProfileNode[]; readonly samples: readonly number[] };

function isProfile(value: unknown): value is Profile {
  return (
    typeof value === "object" &&
    value !== null &&
    "nodes" in value &&
    Array.isArray(value.nodes) &&
    "samples" in value &&
    Array.isArray(value.samples)
  );
}

/** Assigns each sample to one bucket: decode or handler if either is on the stack, otherwise by the leaf frame. */
function breakdown(profile: Profile): Map<string, number> {
  const byId = new Map(profile.nodes.map((node) => [node.id, node]));
  const parent = new Map<number, number>();
  for (const node of profile.nodes) for (const child of node.children ?? []) parent.set(child, node.id);
  const stack = (id: number): ProfileNode[] => {
    const frames: ProfileNode[] = [];
    for (let at: number | undefined = id; at !== undefined; at = parent.get(at)) {
      const node = byId.get(at);
      if (node !== undefined) frames.push(node);
    }
    return frames;
  };
  const buckets = new Map<string, number>();
  for (const sample of profile.samples) {
    const frames = stack(sample);
    const leaf = frames[0]?.callFrame ?? { functionName: "", url: "" };
    const names = frames.map((frame) => frame.callFrame.functionName);
    let bucket: string;
    if (names.some((name) => /decode_request|decode_args|Regions/.test(name))) bucket = "wasm: frame decode";
    else if (names.some((name) => /syscall/.test(name))) bucket = "wasm: syscall handler";
    else if (leaf.url.startsWith("wasm://"))
      bucket = /memcpy|memmove|memset|alloc|realloc|dlmalloc/.test(leaf.functionName)
        ? "wasm: memcpy and allocation"
        : "wasm: kernel submit, wait queues, other";
    else if (names.some((name) => /spinForRequest|anyRequest/.test(name)))
      bucket = "JS transport: spinning for the next request (waiting)";
    else if (leaf.url.includes("kernel-channel/") || leaf.functionName === "now")
      bucket = "JS transport: scan, dispatch, respond";
    else if (
      leaf.url.includes("kernel-module.ts") ||
      leaf.url.includes("kernel-host.ts") ||
      leaf.functionName === "get buffer"
    )
      bucket = "JS host glue: frame copy in/out, reply read";
    else if (leaf.functionName === "(idle)") bucket = "idle (parked in waitAsync)";
    else if (leaf.functionName === "(garbage collector)") bucket = "GC";
    else bucket = `other: ${leaf.functionName || "(anonymous)"} ${leaf.url.split("/").slice(-1)[0] ?? ""}`;
    buckets.set(bucket, (buckets.get(bucket) ?? 0) + 1);
  }
  return buckets;
}

async function profiled(op: Op, clients: number): Promise<void> {
  const { port1, port2 } = new MessageChannel();
  const kernel = await bootKernel({
    entry: new URL("./bench-kernel-worker.ts", import.meta.url),
    workerData: { control: port2 },
    transferList: [port2]
  });
  await prepare(kernel);
  const reply = () => new Promise<unknown>((resolve) => port1.once("message", resolve));
  port1.postMessage("start");
  await reply();
  await measure(kernel, op, clients);
  port1.postMessage("stop");
  const profile: unknown = JSON.parse(String(await reply()));
  if (!isProfile(profile)) throw new TypeError("profiler returned no samples");
  const buckets = [...breakdown(profile)].sort((a, b) => b[1] - a[1]);
  const total = profile.samples.length;
  console.log(`\nkernel-thread profile, ${op} x ${clients} clients (${total} samples at 100 µs, one unreported run):`);
  for (const [bucket, count] of buckets.slice(0, 12))
    console.log(`  ${((count / total) * 100).toFixed(1).padStart(5)}%  ${bucket}`);
  const byId = new Map(profile.nodes.map((node) => [node.id, node]));
  const self = new Map<string, number>();
  for (const sample of profile.samples) {
    const frame = byId.get(sample)?.callFrame;
    const name =
      frame === undefined
        ? "?"
        : `${frame.functionName || "(anonymous)"} ${frame.url.split("/").slice(-1)[0] ?? ""}:${frame.lineNumber + 1}`;
    self.set(name, (self.get(name) ?? 0) + 1);
  }
  console.log("  top self time:");
  for (const [name, count] of [...self].sort((a, b) => b[1] - a[1]).slice(0, 20))
    console.log(`  ${((count / total) * 100).toFixed(1).padStart(5)}%  ${name}`);
  port1.close();
  await shutdown(kernel);
}

async function macro(): Promise<void> {
  if (!fs.existsSync(TREE)) throw new Error(`TREE=${TREE} does not exist`);
  const rows: string[] = [];
  for (let run = 0; run < RUNS; run += 1) {
    const kernel = await bootKernel();
    const loader = new Guest("load", await kernel.client.spawn(), { host: TREE, guest: "/workspace/node_modules" });
    const loaded = await loader.result(120_000);
    await loader.terminate();
    for (const workers of [1, 4]) {
      for (const side of ["kernel", "host"] as const) {
        const started = performance.now();
        const guests = await Promise.all(
          Array.from({ length: workers }, async (_worker, index) =>
            side === "kernel"
              ? new Guest("walk", await kernel.client.spawn(), { guest: "/workspace/node_modules", workers, index })
              : new Guest("hostWalk", await kernel.client.spawn(), { host: TREE, workers, index })
          )
        );
        const results = await Promise.all(guests.map((guest) => guest.result(120_000)));
        const wallMs = performance.now() - started;
        await Promise.all(guests.map((guest) => guest.terminate()));
        const sum = (key: string) => results.reduce((total, result) => total + Number(result[key]), 0);
        const max = (key: string) => Math.max(...results.map((result) => Number(result[key])));
        rows.push(
          JSON.stringify({
            run,
            side,
            workers,
            loadMs: Math.round(Number(loaded["ms"])),
            files: sum("files"),
            readBytes: sum("readBytes"),
            checksum: results.reduce((total, result) => (total + Number(result["checksum"])) >>> 0, 0),
            listMs: +max("listMs").toFixed(1),
            statMs: +max("statMs").toFixed(1),
            readMs: +max("readMs").toFixed(1),
            wallMs: Math.round(wallMs)
          })
        );
      }
    }
    if (run === 0)
      console.log(
        `\nmacro tree: ${JSON.stringify({ dirs: loaded["dirs"], files: loaded["files"], bytes: loaded["bytes"] })}`
      );
    await shutdown(kernel);
  }
  console.log("macro rows (per run; stat/read/list are the slowest worker's phase time; wall includes worker start):");
  for (const row of rows) console.log(`  ${row}`);
}

const parts = new Set((process.env["PARTS"] ?? "micro,profile,macro").split(","));
if (parts.has("micro")) await micro();
if (parts.has("profile")) {
  const cases = (process.env["PROFILE"] ?? "getpid/1,getpid/8,readfile/1,openReadClose/1")
    .split(",")
    .map((item) => item.split("/"));
  for (const [op = "", clients = "1"] of cases) if (isOp(op)) await profiled(op, Number(clients));
}
if (parts.has("macro")) await macro();
