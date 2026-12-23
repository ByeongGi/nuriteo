import { chromium } from "@playwright/test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";

const chromePath = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const wasmPath = new URL("../../../target/wasm32-unknown-unknown/release/kernel_wasm.wasm", import.meta.url);
if (!fs.existsSync(wasmPath)) throw new Error(`${wasmPath.pathname} is missing; run pnpm build:kernel-wasm`);
const runs = Number(process.env.RUNS ?? 5);
const durationMs = Number(process.env.DURATION_MS ?? 400);

const server = spawn(process.execPath, [new URL("../../fixtures/runtime-lab/server.ts", import.meta.url).pathname], {
  env: { ...process.env, PORT: "0" },
  stdio: ["ignore", "pipe", "inherit"]
});
const [line] = await once(server.stdout, "data");
const baseUrl = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
if (!baseUrl) throw new Error(`could not parse runtime-lab URL from ${line}`);
const browser = await chromium.launch({ headless: true, executablePath: chromePath });

try {
  const page = await browser.newPage();
  await page.route("**/kernel_wasm.wasm", (route) =>
    route.fulfill({
      body: fs.readFileSync(wasmPath),
      headers: { "Content-Type": "application/wasm", "Cross-Origin-Resource-Policy": "same-origin" }
    })
  );
  await page.goto(baseUrl, { waitUntil: "load" });
  const report = await page.evaluate(
    async ({ runs, durationMs }) => {
      const { KernelWorkerClient } = await import("/packages/browser-host/src/kernel/kernel-worker-client.ts");
      const { AsyncClient, attachChannel } = await import("/packages/protocol/src/kernel-channel/index.ts");
      const { asyncSys } = await import("/packages/protocol/src/sys/index.ts");
      const { SYSCALL_FLAGS } = await import("/packages/protocol/src/syscall-abi.ts");
      const { open: O, at: AT } = SYSCALL_FLAGS;
      const next = (worker, kind) =>
        new Promise((resolve) => {
          const listener = (event) => {
            if (event.data.kind !== kind) return;
            worker.removeEventListener("message", listener);
            resolve(event.data);
          };
          worker.addEventListener("message", listener);
        });
      const kernelWorker = new Worker("/packages/browser-host/src/kernel/kernel-worker.ts", { type: "module" });
      const kernel = new KernelWorkerClient({
        postMessage: (command) => kernelWorker.postMessage(command),
        onMessage: (listener) => kernelWorker.addEventListener("message", (event) => listener(event.data))
      });
      await kernel.boot(await WebAssembly.compileStreaming(fetch("/kernel_wasm.wasm")));
      const main = asyncSys(new AsyncClient(attachChannel((await kernel.spawn()).endpoint)));
      const file = "/workspace/f4k";
      const size = 4096;
      const fd = await main.openat(AT.AT_FDCWD, file, O.O_CREAT | O.O_WRONLY, 0o644);
      await main.write(fd, new Uint8Array(size).fill(7));
      await main.close(fd);

      const quantile = (values, fraction) => {
        const sorted = [...values].sort((a, b) => a - b);
        return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
      };
      const cell = async (op, clients) => {
        const workers = [];
        for (let index = 0; index < clients; index += 1) {
          const opened = await kernel.spawn();
          const worker = new Worker("/packages/browser-host/test/kernel/browser/guest.ts", { type: "module" });
          worker.postMessage({
            script: "bench",
            endpoint: opened.endpoint,
            op,
            file,
            size,
            warmupMs: 150,
            durationMs,
            batch: 64
          });
          workers.push({ worker, task: opened.task });
        }
        await Promise.all(workers.map(({ worker }) => next(worker, "warm")));
        for (const { worker } of workers) worker.postMessage({ kind: "go" });
        const results = await Promise.all(workers.map(({ worker }) => next(worker, "result")));
        for (const { worker, task } of workers) {
          worker.terminate();
          await kernel.release(task);
        }
        const means = results.flatMap((result) => result.means);
        const calls = results.reduce((sum, result) => sum + result.calls, 0);
        const elapsed = Math.max(...results.map((result) => result.elapsedMs));
        return {
          median: quantile(means, 0.5),
          p99: quantile(means, 0.99),
          rate: (calls / elapsed) * 1000,
          wrong: results.reduce((sum, result) => sum + result.wrong, 0)
        };
      };
      const ops = ["getpid", "newfstatat", "openReadClose", "readfile"];
      const clientCounts = [1, 2, 4, 8];
      const samples = {};
      for (let run = 0; run < runs; run += 1) {
        for (const clients of run % 2 === 0 ? clientCounts : [...clientCounts].reverse()) {
          for (const op of ops) (samples[`${op}/${clients}`] ??= []).push(await cell(op, clients));
        }
      }
      const mainMeans = [];
      for (let run = 0; run < runs; run += 1) {
        const started = performance.now();
        for (let call = 0; call < 2000; call += 1) await main.getpid();
        mainMeans.push(((performance.now() - started) * 1000) / 2000);
      }
      const enosys = [...(await kernel.enosysCounts())];
      kernelWorker.terminate();
      return { samples, mainMeans, isolated: globalThis.crossOriginIsolated, enosys };
    },
    { runs, durationMs }
  );
  const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const spread = (values) => `${Math.min(...values).toFixed(2)}-${Math.max(...values).toFixed(2)}`;
  console.log(
    `Chrome micro (isolated ${report.isolated}): ${runs} runs x ${durationMs} ms per cell; per-call means of 64-call batches (Chrome timers are 5 µs coarse)`
  );
  console.log(
    "op | clients | median µs (range of run medians) | p99 of batch means µs (range) | total calls/s | wrong"
  );
  for (const [key, cells] of Object.entries(report.samples)) {
    const [op, clients] = key.split("/");
    const medians = cells.map((cell) => cell.median);
    const p99s = cells.map((cell) => cell.p99);
    console.log(
      `${op} | ${clients} | ${median(medians).toFixed(2)} (${spread(medians)}) | ${median(p99s).toFixed(2)} (${spread(p99s)}) | ${(median(cells.map((cell) => cell.rate)) / 1e6).toFixed(2)}M | ${cells.reduce((sum, cell) => sum + cell.wrong, 0)}`
    );
  }
  console.log(`ENOSYS during the bench: ${JSON.stringify(report.enosys)}`);
  console.log(
    `main-thread async getpid: median ${median(report.mainMeans).toFixed(2)} µs/call (${spread(report.mainMeans)}) over ${runs} x 2000 calls`
  );
} finally {
  await browser.close();
  server.kill("SIGTERM");
}
