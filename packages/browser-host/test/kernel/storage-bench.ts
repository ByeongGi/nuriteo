/**
 * The persistent `/` against the memory one on the same kernel, in Node: unpack a real
 * `node_modules` tree through guest syscalls and commit it, walk it (list, stat, read all), time
 * `newfstatat` and open+read 4 KiB+close per call, then reboot on the store the unpack left.
 * Backends alternate within each run. `TREE` names the host tree, `RUNS` the run count,
 * `BACKENDS` a subset of memfs,disk,memdev.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";

import { AsyncClient, attachChannel } from "../../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { asyncSys } from "../../../protocol/src/sys/index.ts";
import { KernelWorkerClient } from "../../src/kernel/kernel-worker-client.ts";
import type { StorageConfig } from "../../src/kernel/kernel-worker-protocol.ts";
import type { DeviceTimings } from "../../src/storage-opfs/device.ts";
import { requireTree } from "../../../module-loader/test/browser/test-inputs.ts";
import { Guest, kernelWasmBytes } from "./harness.ts";

const { open: O, at: AT } = SYSCALL_FLAGS;
const TREE = process.env["TREE"] ?? `${requireTree("vite-react-kernel")}/node_modules`;
const RUNS = Number(process.env["RUNS"] ?? 5);
const DURATION_MS = Number(process.env["DURATION_MS"] ?? 400);
const SCRATCH = process.env["SCRATCH"] ?? os.tmpdir();
type Backend = "memfs" | "disk" | "memdev";
const BACKENDS = (process.env["BACKENDS"] ?? "memfs,disk").split(",") as Backend[];
const FILE = "/workspace/bench/f4k";

type Booted = { readonly client: KernelWorkerClient; readonly worker: Worker; readonly bootMs: number };

async function boot(storage: StorageConfig | undefined): Promise<Booted> {
  const started = performance.now();
  const worker = new Worker(new URL("../../src/kernel/kernel-worker.ts", import.meta.url));
  const client = new KernelWorkerClient({
    postMessage: (command) => worker.postMessage(command),
    onMessage: (listener) => worker.on("message", listener)
  });
  await client.boot(kernelWasmBytes(), storage === undefined ? {} : { storage });
  return { client, worker, bootMs: performance.now() - started };
}

async function stop(booted: Booted): Promise<void> {
  await booted.client.stop();
  await booted.worker.terminate();
}

async function perCall(client: KernelWorkerClient, op: string): Promise<number> {
  const guest = new Guest("bench", await client.spawn(), {
    op,
    file: FILE,
    size: 4096,
    smallFile: FILE,
    smallSize: 4096,
    warmupMs: 150,
    durationMs: DURATION_MS
  });
  await guest.next("warm");
  guest.post({ kind: "go" });
  const result = await guest.result(30_000);
  await guest.terminate();
  await client.release(guest.task);
  const counts = result["counts"];
  if (!(counts instanceof Uint32Array)) throw new TypeError("bench result without a histogram");
  const total = Number(result["calls"]);
  let seen = 0;
  for (let bucket = 0; bucket < counts.length; bucket += 1) {
    seen += counts[bucket] ?? 0;
    if (seen >= total / 2) return ((bucket + 0.5) * 10) / 1000;
  }
  return Number.NaN;
}

async function walk(
  client: KernelWorkerClient
): Promise<{ listMs: number; statMs: number; readMs: number; files: number; checksum: number }> {
  const guest = new Guest("walk", await client.spawn(), { guest: "/workspace/node_modules", workers: 1, index: 0 });
  const result = await guest.result(300_000);
  await guest.terminate();
  return {
    listMs: Number(result["listMs"]),
    statMs: Number(result["statMs"]),
    readMs: Number(result["readMs"]),
    files: Number(result["files"]),
    checksum: Number(result["checksum"])
  };
}

/** Device time between two snapshots: what the unpack and its commit cost. */
function deviceDelta(before: DeviceTimings | undefined, after: DeviceTimings | undefined): Record<string, number> {
  if (before === undefined || after === undefined) return {};
  const delta = (op: keyof DeviceTimings, field: "calls" | "bytes" | "ms") => after[op][field] - before[op][field];
  const ops = Object.keys(after) as (keyof DeviceTimings)[];
  return {
    deviceMs: +ops.reduce((sum, op) => sum + delta(op, "ms"), 0).toFixed(1),
    writeMs: +delta("write", "ms").toFixed(1),
    writeCalls: delta("write", "calls"),
    writeMiB: +(delta("write", "bytes") / (1 << 20)).toFixed(1),
    flushMs: +delta("flush", "ms").toFixed(1),
    flushCalls: delta("flush", "calls")
  };
}

function storageFor(backend: Backend, dir: string): StorageConfig | undefined {
  if (backend === "memfs") return undefined;
  if (backend === "memdev") return { kind: "memory" };
  return { kind: "directory", path: dir };
}

type Row = Record<string, number | string>;
const rows: Row[] = [];

for (let run = 0; run < RUNS; run += 1) {
  const order = run % 2 === 0 ? BACKENDS : [...BACKENDS].reverse();
  for (const backend of order) {
    const dir = fs.mkdtempSync(path.join(SCRATCH, "vk-bench-"));
    try {
      const storage = storageFor(backend, dir);
      const kernel = await boot(storage);
      const main = asyncSys(new AsyncClient(attachChannel((await kernel.client.spawn()).endpoint)));
      await main.mkdirat(AT.AT_FDCWD, "/workspace/bench", 0o755);
      const fd = await main.openat(AT.AT_FDCWD, FILE, O.O_CREAT | O.O_WRONLY, 0o644);
      await main.write(fd, new Uint8Array(4096).fill(7));
      await main.close(fd);
      const before = await kernel.client.storageStats();
      const snapshot = before.device === undefined ? undefined : (structuredClone(before.device) as DeviceTimings);
      const loader = new Guest("load", await kernel.client.spawn(), { host: TREE, guest: "/workspace/node_modules" });
      const loaded = await loader.result(600_000);
      await loader.terminate();
      const syncStarted = performance.now();
      await kernel.client.sync();
      const syncMs = performance.now() - syncStarted;
      const afterLoad = await kernel.client.storageStats();
      const walked = await walk(kernel.client);
      const stat = await perCall(kernel.client, "newfstatat");
      const openRead = await perCall(kernel.client, "openReadClose");
      await stop(kernel);
      const row: Row = {
        run,
        backend,
        files: Number(loaded["files"]),
        mib: +(Number(loaded["bytes"]) / (1 << 20)).toFixed(1),
        bootMs: Math.round(kernel.bootMs),
        unpackMs: Math.round(Number(loaded["ms"])),
        syncMs: +syncMs.toFixed(1),
        heapAtBootKiB: Math.round(before.heapBytes / 1024),
        heapGrowthPerFile: Math.round((afterLoad.heapBytes - before.heapBytes) / Number(loaded["files"])),
        ...deviceDelta(snapshot, afterLoad.device),
        listMs: +walked.listMs.toFixed(1),
        statMs: +walked.statMs.toFixed(1),
        readAllMs: +walked.readMs.toFixed(1),
        checksum: walked.checksum,
        statUs: +stat.toFixed(2),
        openReadCloseUs: +openRead.toFixed(2)
      };
      if (backend === "disk") {
        const again = await boot(storage);
        const rebootStats = await again.client.storageStats();
        const rewalk = await walk(again.client);
        await stop(again);
        Object.assign(row, {
          rebootMs: Math.round(again.bootMs),
          rebootHeapMiB: +(rebootStats.heapBytes / (1 << 20)).toFixed(2),
          indexPerFile: Math.round((rebootStats.heapBytes - before.heapBytes) / Number(loaded["files"])),
          rebootDeviceReadMs: +(rebootStats.device?.read.ms ?? 0).toFixed(1),
          rebootChecksum: rewalk.checksum
        });
      }
      rows.push(row);
      console.log(JSON.stringify(row));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] ?? Number.NaN)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

console.log(`\nsummary over ${RUNS} alternating runs of ${TREE}: median (min-max)`);
const keys = [...new Set(rows.flatMap((row) => Object.keys(row)))].filter(
  (key) => !["run", "backend", "files", "mib", "checksum", "rebootChecksum"].includes(key)
);
for (const backend of BACKENDS) {
  const mine = rows.filter((row) => row["backend"] === backend);
  const cells = keys
    .map((key) => {
      const values = mine.map((row) => row[key]).filter((value): value is number => typeof value === "number");
      return values.length === 0
        ? undefined
        : `${key} ${median(values)} (${Math.min(...values)}-${Math.max(...values)})`;
    })
    .filter((cell) => cell !== undefined);
  const checksums = new Set(
    mine.flatMap((row) => [row["checksum"], row["rebootChecksum"]]).filter((value) => value !== undefined)
  );
  console.log(`${backend}: ${cells.join(", ")}; checksums ${[...checksums].join(",")}`);
}
