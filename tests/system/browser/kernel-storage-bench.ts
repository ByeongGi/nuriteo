/**
 * The persistent `/` on real OPFS against the memory one, in Chrome, on the same kernel worker:
 * unpack a `node_modules` tree through guest syscalls and commit it, walk it, time `newfstatat`
 * and open+read 4 KiB+close per call, then reboot on the store the unpack left. Backends
 * alternate within each run. `TREE` names the host tree, `RUNS` the run count, `KERNEL_WASM` a
 * kernel build other than the release one. `PROFILE` is `persistent` (default: a profile on
 * disk, as a user's Chrome has) or `incognito`, where every OPFS sync-handle call crosses to the
 * browser process and costs about 80 µs whatever its size.
 */
import { chromium } from "@playwright/test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { requireTree } from "../../../packages/module-loader/test/browser/test-inputs.ts";

const chromePath = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const wasmPath = process.env.KERNEL_WASM
  ? pathToFileURL(path.resolve(process.env.KERNEL_WASM))
  : new URL("../../../target/wasm32-unknown-unknown/release/kernel_wasm.wasm", import.meta.url);
if (!fs.existsSync(wasmPath)) throw new Error(`${wasmPath.pathname} is missing; run pnpm build:kernel-wasm`);
const TREE = process.env.TREE ?? `${requireTree("vite-react-kernel")}/node_modules`;
const runs = Number(process.env.RUNS ?? 5);
const durationMs = Number(process.env.DURATION_MS ?? 400);
const PROFILE = process.env.PROFILE ?? "persistent";
if (PROFILE !== "persistent" && PROFILE !== "incognito")
  throw new Error(`PROFILE must be persistent or incognito, not ${PROFILE}`);

function packTree(root: string): Buffer {
  const dirs: string[] = [];
  const files: [string, number][] = [];
  const bodies: Buffer[] = [];
  const visit = (relative: string) => {
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        dirs.push(child);
        visit(child);
      } else if (entry.isFile()) {
        const body = fs.readFileSync(path.join(root, child));
        files.push([child, body.length]);
        bodies.push(body);
      }
    }
  };
  visit("");
  const header = Buffer.from(JSON.stringify({ dirs, files }));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(header.length);
  return Buffer.concat([length, header, ...bodies]);
}

const tree = packTree(TREE);
const server = spawn(process.execPath, [new URL("../../fixtures/runtime-lab/server.ts", import.meta.url).pathname], {
  env: { ...process.env, PORT: "0" },
  stdio: ["ignore", "pipe", "inherit"]
});
const [line] = await once(server.stdout, "data");
const baseUrl = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
if (!baseUrl) throw new Error(`could not parse runtime-lab URL from ${line}`);
const profileDir =
  PROFILE === "persistent" ? fs.mkdtempSync(path.join(os.tmpdir(), "vk-storage-bench-profile-")) : undefined;
const context =
  profileDir === undefined
    ? await (await chromium.launch({ headless: true, executablePath: chromePath })).newContext()
    : await chromium.launchPersistentContext(profileDir, { headless: true, executablePath: chromePath });

try {
  const page = await context.newPage();
  const headers = { "Cross-Origin-Resource-Policy": "same-origin" };
  await page.route("**/kernel_wasm.wasm", (route) =>
    route.fulfill({ body: fs.readFileSync(wasmPath), headers: { ...headers, "Content-Type": "application/wasm" } })
  );
  const PART = 32 << 20;
  await page.route("**/bench-tree/*", (route) => {
    const index = Number(new URL(route.request().url()).pathname.split("/").pop());
    route.fulfill({
      body: tree.subarray(index * PART, (index + 1) * PART),
      headers: { ...headers, "Content-Type": "application/octet-stream" }
    });
  });
  page.on("console", (message) => console.error(`page: ${message.text()}`));
  page.on("crash", () => console.error("page: the renderer crashed"));
  await page.goto(baseUrl, { waitUntil: "load" });
  const rows = await page.evaluate(
    async ({ runs, durationMs, parts, size }) => {
      const { KernelWorkerClient } = await import("/packages/browser-host/src/kernel/kernel-worker-client.ts");
      const { AsyncClient, attachChannel } = await import("/packages/protocol/src/kernel-channel/index.ts");
      const { asyncSys } = await import("/packages/protocol/src/sys/index.ts");
      const { SYSCALL_FLAGS } = await import("/packages/protocol/src/syscall-abi.ts");
      const { removeOpfsProject } = await import("/packages/browser-host/src/storage-opfs/opfs-directory.ts");
      const { open: O, at: AT } = SYSCALL_FLAGS;
      const wasm = await WebAssembly.compileStreaming(fetch("/kernel_wasm.wasm"));
      const packedBytes = new Uint8Array(size);
      for (let index = 0, at = 0; index < parts; index += 1) {
        const part = new Uint8Array(await (await fetch(`/bench-tree/${index}`)).arrayBuffer());
        packedBytes.set(part, at);
        at += part.length;
      }
      const packed = packedBytes.buffer;
      const file = "/workspace/bench/f4k";
      const boot = async (storage) => {
        const started = performance.now();
        for (;;) {
          const worker = new Worker("/packages/browser-host/src/kernel/kernel-worker.ts", { type: "module" });
          const client = new KernelWorkerClient({
            postMessage: (command) => worker.postMessage(command),
            onMessage: (listener) => worker.addEventListener("message", (event) => listener(event.data))
          });
          try {
            await client.boot(wasm, storage === undefined ? {} : { storage });
            return { client, worker, bootMs: performance.now() - started };
          } catch (error) {
            worker.terminate();
            if (error.failure !== "held-elsewhere" || performance.now() - started > 5000) throw error;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        }
      };
      const guest = async (client, job, transfer = []) => {
        const opened = await client.spawn();
        const worker = new Worker("/packages/browser-host/test/kernel/browser/guest.ts", { type: "module" });
        const result = new Promise((resolve, reject) => {
          worker.addEventListener("message", (event) => {
            if (event.data.kind === "result") resolve(event.data);
          });
          worker.addEventListener("error", reject);
        });
        worker.postMessage({ ...job, endpoint: opened.endpoint }, transfer);
        const value = await result;
        worker.terminate();
        await client.release(opened.task);
        return value;
      };
      const perCall = async (client, op) => {
        const opened = await client.spawn();
        const worker = new Worker("/packages/browser-host/test/kernel/browser/guest.ts", { type: "module" });
        const next = (kind) =>
          new Promise((resolve) => {
            const listener = (event) => {
              if (event.data.kind !== kind) return;
              worker.removeEventListener("message", listener);
              resolve(event.data);
            };
            worker.addEventListener("message", listener);
          });
        const warm = next("warm");
        worker.postMessage({
          script: "bench",
          endpoint: opened.endpoint,
          op,
          file,
          size: 4096,
          warmupMs: 150,
          durationMs,
          batch: 64
        });
        await warm;
        const result = next("result");
        worker.postMessage({ kind: "go" });
        const { means } = await result;
        worker.terminate();
        await client.release(opened.task);
        const sorted = [...means].sort((a, b) => a - b);
        return sorted[Math.floor(sorted.length / 2)];
      };
      const delta = (before, after) => {
        if (before === undefined || after === undefined) return {};
        const ops = Object.keys(after);
        const d = (op, field) => after[op][field] - before[op][field];
        return {
          deviceMs: +ops.reduce((sum, op) => sum + d(op, "ms"), 0).toFixed(1),
          writeMs: +d("write", "ms").toFixed(1),
          writeCalls: d("write", "calls"),
          writeMiB: +(d("write", "bytes") / (1 << 20)).toFixed(1),
          flushMs: +d("flush", "ms").toFixed(1),
          flushCalls: d("flush", "calls")
        };
      };
      const out = [];
      for (let run = 0; run < runs; run += 1) {
        const order = run % 2 === 0 ? ["memfs", "opfs"] : ["opfs", "memfs"];
        for (const backend of order) {
          const project = `bench-${Date.now()}-${run}`;
          const storage = backend === "opfs" ? { kind: "opfs", project } : undefined;
          const kernel = await boot(storage);
          const main = asyncSys(new AsyncClient(attachChannel((await kernel.client.spawn()).endpoint)));
          await main.mkdirat(AT.AT_FDCWD, "/workspace/bench", 0o755);
          const fd = await main.openat(AT.AT_FDCWD, file, O.O_CREAT | O.O_WRONLY, 0o644);
          await main.write(fd, new Uint8Array(4096).fill(7));
          await main.close(fd);
          const before = await kernel.client.storageStats();
          const snapshot = before.device === undefined ? undefined : structuredClone(before.device);
          const copy = packed.slice(0);
          const loaded = await guest(kernel.client, { script: "unpack", root: "/workspace/node_modules", tree: copy }, [
            copy
          ]);
          const syncStarted = performance.now();
          await kernel.client.sync();
          const syncMs = performance.now() - syncStarted;
          const after = await kernel.client.storageStats();
          const walked = await guest(kernel.client, { script: "walk", root: "/workspace/node_modules" });
          const walkedStats = await kernel.client.storageStats();
          const statUs = await perCall(kernel.client, "newfstatat");
          const openReadCloseUs = await perCall(kernel.client, "openReadClose");
          await kernel.client.stop();
          kernel.worker.terminate();
          const row = {
            run,
            backend,
            files: loaded.files,
            mib: +(loaded.bytes / (1 << 20)).toFixed(1),
            bootMs: Math.round(kernel.bootMs),
            unpackMs: Math.round(loaded.ms),
            syncMs: +syncMs.toFixed(1),
            heapAtBootKiB: Math.round(before.heapBytes / 1024),
            ...delta(snapshot, after.device),
            listMs: +walked.listMs.toFixed(1),
            statMs: +walked.statMs.toFixed(1),
            readAllMs: +walked.readMs.toFixed(1),
            ...(walkedStats.device === undefined
              ? {}
              : {
                  walkReadCalls: walkedStats.device.read.calls - after.device.read.calls,
                  walkReadMs: +(walkedStats.device.read.ms - after.device.read.ms).toFixed(1)
                }),
            checksum: walked.checksum,
            statUs: +statUs.toFixed(2),
            openReadCloseUs: +openReadCloseUs.toFixed(2)
          };
          if (backend === "opfs") {
            const again = await boot(storage);
            const stats = await again.client.storageStats();
            const rewalk = await guest(again.client, { script: "walk", root: "/workspace/node_modules" });
            await again.client.stop();
            again.worker.terminate();
            Object.assign(row, {
              rebootMs: Math.round(again.bootMs),
              rebootHeapMiB: +(stats.heapBytes / (1 << 20)).toFixed(2),
              indexPerFile: Math.round((stats.heapBytes - before.heapBytes) / loaded.files),
              rebootDeviceReadMs: +stats.device.read.ms.toFixed(1),
              rebootChecksum: rewalk.checksum
            });
            await new Promise((resolve) => setTimeout(resolve, 50));
            await removeOpfsProject(project);
          }
          out.push(row);
        }
      }
      return out;
    },
    { runs, durationMs, parts: Math.ceil(tree.length / (32 << 20)), size: tree.length }
  );
  for (const row of rows) console.log(JSON.stringify(row));
  const median = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[middle] : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
  };
  console.log(`\nsummary over ${runs} alternating runs of ${TREE} in a ${PROFILE} profile: median (min-max)`);
  for (const backend of ["memfs", "opfs"]) {
    const mine = rows.filter((row) => row.backend === backend);
    const keys = [...new Set(mine.flatMap((row) => Object.keys(row)))].filter(
      (key) => !["run", "backend", "files", "mib", "checksum", "rebootChecksum"].includes(key)
    );
    const cells = keys.map((key) => {
      const values = mine.map((row) => row[key]).filter((value): value is number => typeof value === "number");
      return `${key} ${median(values)} (${Math.min(...values)}-${Math.max(...values)})`;
    });
    const checksums = new Set(
      mine.flatMap((row) => [row.checksum, row.rebootChecksum]).filter((value) => value !== undefined)
    );
    console.log(`${backend}: ${cells.join(", ")}; checksums ${[...checksums].join(",")}`);
  }
} finally {
  await context.close();
  await context.browser()?.close();
  if (profileDir !== undefined) fs.rmSync(profileDir, { recursive: true, force: true });
  server.kill("SIGTERM");
}
