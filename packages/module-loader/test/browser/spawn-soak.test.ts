/**
 * Thousands of short processes on one page, as a long terminal session or an install runs them:
 * `true`, `sh -c true`, a three-process pipeline, `node -e 0`, and `node` with a worker thread,
 * cycled until SOAK_PROCESSES processes ran (default 3,000). After every few cycles the host must
 * hold what it held after the first, the kernel heap must stay within a bound, and Chrome must not
 * keep the workers of processes that ended: a worker that lingers after its process exits holds
 * its whole heap, and enough of them crash the tab.
 *
 *   SOAK_PROCESSES=3000 node packages/module-loader/test/browser/spawn-soak.test.ts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import { check } from "../report.ts";
import { openSession } from "./harness.ts";

const TARGET = Number(process.env["SOAK_PROCESSES"] ?? "3000");
/** Workers Chrome may still hold beyond those of an idle page: a few processes still being torn down. */
const LINGERING_WORKERS = 16;
const KERNEL_HEAP_GROWTH = 256 * 1024;
/**
 * Resident memory the renderer may gain per process after the first checkpoint. A channel left
 * for a collection that never comes costs about 95 kB resident; what remains is about 10 kB.
 */
const RENDERER_KB_PER_PROCESS = 40;

type Workload = {
  readonly path: string;
  readonly argv: readonly string[];
  readonly stdout: string;
  readonly count: number;
  readonly processes: number;
};
const WORKER =
  'const { Worker } = require("node:worker_threads"); new Worker("require(\'node:worker_threads\').parentPort.postMessage(1)", { eval: true }).once("message", (m) => console.log(m));';
const CYCLE: readonly Workload[] = [
  { path: "/bin/true", argv: ["true"], stdout: "", count: 20, processes: 1 },
  { path: "/bin/sh", argv: ["sh", "-c", "true"], stdout: "", count: 10, processes: 1 },
  { path: "/bin/sh", argv: ["sh", "-c", "echo a | cat | wc -l"], stdout: "1\n", count: 5, processes: 3 },
  { path: "/bin/node", argv: ["node", "-e", "0"], stdout: "", count: 2, processes: 1 },
  { path: "/bin/node", argv: ["node", "-e", WORKER], stdout: "1\n", count: 1, processes: 1 }
];
const PER_CYCLE = CYCLE.reduce((sum, workload) => sum + workload.count * workload.processes, 0);

const session = await openSession();
const cdp = await session.browser.newBrowserCDPSession();
const workerTargets = async (): Promise<number> =>
  (await cdp.send("Target.getTargets")).targetInfos.filter((target) => target.type === "worker").length;
/** Resident memory of the page's renderer. */
const rendererMb = async (): Promise<number> => {
  const { processInfo } = (await cdp.send("SystemInfo.getProcessInfo")) as {
    processInfo: { id: number; type: string }[];
  };
  const pids = processInfo.filter((info) => info.type === "renderer").map((info) => info.id);
  const kb = execFileSync("ps", ["-o", "rss=", "-p", pids.join(",")], { encoding: "utf8" })
    .trim()
    .split(/\s+/)
    .map(Number);
  return Math.round(kb.reduce((sum, value) => sum + value, 0) / 1024);
};
const counters = () => session.page.evaluate(() => window.vk.counters());

try {
  await session.page.evaluate(() => window.vk.mkdirs("/workspace/soak"));
  const idle = { host: await counters(), workers: await workerTargets(), rendererMb: await rendererMb() };
  let ran = 0;
  let errors = 0;
  let firstError: string | undefined;
  let warm: { readonly kernelHeap: number; readonly ran: number; readonly rendererMb: number } | undefined;
  let peakWorkers = idle.workers;
  const started = performance.now();
  for (let cycle = 1; ran < TARGET; cycle += 1) {
    for (const workload of CYCLE) {
      const batch = await session.page.evaluate(
        ({ path, argv, count, stdout }) => window.vk.spawnBatch(path, argv, count, { cwd: "/workspace/soak", stdout }),
        { path: workload.path, argv: workload.argv, count: workload.count, stdout: workload.stdout }
      );
      errors += batch.errors;
      firstError ??= batch.firstError;
      ran += workload.count * workload.processes;
    }
    if (cycle % 5 !== 0 && ran < TARGET) continue;
    const host = await counters();
    const workers = await workerTargets();
    peakWorkers = Math.max(peakWorkers, workers);
    warm ??= { kernelHeap: host.kernelHeap, ran, rendererMb: await rendererMb() };
    const at = `after ${ran} processes`;
    assert.deepEqual(
      { processes: host.processes, channels: host.channels, runners: host.runners, threads: host.threads },
      { processes: idle.host.processes, channels: idle.host.channels, runners: 0, threads: 0 },
      `${at}: the host holds no process, channel, runner or thread more than an idle page`
    );
    assert.ok(
      host.kernelHeap - warm.kernelHeap <= KERNEL_HEAP_GROWTH,
      `${at}: the kernel heap grew ${host.kernelHeap - warm.kernelHeap} bytes since the first checkpoint`
    );
    assert.ok(
      workers <= idle.workers + LINGERING_WORKERS,
      `${at}: Chrome holds ${workers} workers, ${workers - idle.workers} beyond an idle page's ${idle.workers}`
    );
  }
  assert.equal(errors, 0, `every process exits 0 with its output: ${firstError ?? ""}`);
  const end = { host: await counters(), workers: await workerTargets(), rendererMb: await rendererMb() };
  const kbPerProcess = warm === undefined ? 0 : ((end.rendererMb - warm.rendererMb) * 1024) / (ran - warm.ran);
  assert.ok(
    kbPerProcess <= RENDERER_KB_PER_PROCESS,
    `the renderer gained ${kbPerProcess.toFixed(1)} kB resident per process after the first checkpoint`
  );
  check(
    `${ran} processes (${PER_CYCLE} a cycle: true, sh -c true, a 3-process pipeline, node -e 0, node with a worker thread) in ${((performance.now() - started) / 1000).toFixed(1)} s: ` +
      `host back to ${end.host.processes} processes and ${end.host.channels} channels, kernel heap ${idle.host.kernelHeap} to ${end.host.kernelHeap} bytes, ` +
      `Chrome workers ${idle.workers} idle, at most ${peakWorkers} at a checkpoint, ${end.workers} at the end; renderer ${idle.rendererMb} to ${end.rendererMb} MB resident, ${kbPerProcess.toFixed(1)} kB a process after the first checkpoint`
  );
} finally {
  await session.close();
}
