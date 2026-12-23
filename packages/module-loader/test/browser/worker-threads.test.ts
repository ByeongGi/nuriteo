/**
 * worker_threads in Chrome against host Node 26.15.1 on the same scripts: lifecycle and messages,
 * transfer and sharing, a SharedArrayBuffer pool with Atomics, uncaught errors and terminate,
 * message order at exit, receiveMessageOnPort in a blocked worker, then tinypool and Piscina as
 * real packages and Rolldown's wasm binding. Exit status and stdout must equal host Node's. After
 * the runs the host must hold no thread, task or channel more than before, and Chrome no worker.
 * The packages are tests/fixtures/worker-pools and tests/fixtures/vite-smallest, installed from
 * their pinned tarballs by `pnpm fetch:test-inputs`; without them the test fails.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { check } from "../report.ts";
import { loadTree, openSession, runNode } from "./harness.ts";
import { requireTree } from "./test-inputs.ts";

const scenarios = path.resolve(import.meta.dirname, "../../../node-layer/test/worker-scenarios");
const pools = requireTree("worker-pools");
const vite = requireTree("vite-smallest");

type Case = { readonly name: string; readonly dir: string; readonly mount: string; readonly file: string };

const CASES: readonly Case[] = [
  ["a module worker: online, workerData, message, exit", "basic.mjs"],
  ["eval CommonJS worker: argv, env, execArgv, resourceLimits", "eval.cjs"],
  [
    "transfer and share: ports, ArrayBuffer, SharedArrayBuffer, WebAssembly.Memory and Module; untransferable and clone errors",
    "transfer.mjs"
  ],
  ["uncaught errors, rejections, process.exit, terminate of a spinning worker, exit handlers", "errors.cjs"],
  ["four workers summing a SharedArrayBuffer with Atomics", "pool.mjs"],
  ["BroadcastChannel, environment data, nested worker, unref, stdout and stderr options, SHARE_ENV", "misc.mjs"],
  ["every message on every port before 'exit'", "ordering.mjs"],
  ["receiveMessageOnPort in a worker blocked in Atomics.wait", "blocking.mjs"],
  ["a large message, a small one, then parentPort.close(): both arrive", "close-after.mjs"],
  ["no worker sees a global its process or another worker left, alone or eight at once", "isolation.mjs"],
  ["AsyncLocalStorage: port and worker events run in the frame their port or worker was made in", "async-context.cjs"]
].map(([name, file]) => ({ name: name ?? "", dir: scenarios, mount: "/workspace/worker-scenarios", file: file ?? "" }));

const PACKAGE_CASES: readonly Case[] = [
  { name: "tinypool 1 (atomics on, its default)", dir: pools, mount: "/workspace/pools", file: "tinypool.mjs" },
  { name: "Piscina 5 (atomics on, its default)", dir: pools, mount: "/workspace/pools", file: "piscina.mjs" }
];
const POOL_FILES: Readonly<Record<string, string>> = {
  "task.mjs": "export default ({ n }) => n * n;\n",
  "tinypool.mjs": [
    'import Tinypool from "tinypool";',
    'const pool = new Tinypool({ filename: new URL("./task.mjs", import.meta.url).href, maxThreads: 2 });',
    'console.log("tinypool", (await Promise.all([7, 8, 9].map((n) => pool.run({ n })))).join(","));',
    "await pool.destroy();"
  ].join("\n"),
  "piscina.mjs": [
    'import { Piscina } from "piscina";',
    'const pool = new Piscina({ filename: new URL("./task.mjs", import.meta.url).href, maxThreads: 3, minThreads: 1 });',
    'console.log("piscina", (await Promise.all([1, 2, 3, 4, 5, 6].map((n) => pool.run({ n })))).join(","), pool.threads.length <= 3);',
    "await pool.destroy();"
  ].join("\n")
};
const ROLLDOWN_PROBE = [
  'import { createRequire } from "node:module";',
  "const require = createRequire(import.meta.url);",
  'const binding = require("@rolldown/binding-wasm32-wasi");',
  'console.log(binding.transformSync("a.ts", "const a: number = 1;").code.trim());'
].join("\n");

for (const [file, text] of Object.entries(POOL_FILES)) fs.writeFileSync(path.join(pools, file), text);
fs.writeFileSync(path.join(vite, "vk-rolldown-probe.mjs"), ROLLDOWN_PROBE);

const cases = [
  ...CASES,
  ...PACKAGE_CASES,
  {
    name: "Rolldown's wasm binding through createRequire, then transformSync",
    dir: vite,
    mount: "/workspace/vite",
    file: "vk-rolldown-probe.mjs"
  }
];

const session = await openSession();
const { page } = session;
const workerTargets = async (): Promise<number> => {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { targetInfos } = (await cdp.send("Target.getTargets")) as { targetInfos: { type: string }[] };
    return targetInfos.filter((target) => target.type === "worker").length;
  } finally {
    await cdp.detach();
  }
};
try {
  for (const [mount, dir] of new Map(cases.map((each) => [each.mount, each.dir]))) await loadTree(page, dir, mount);
  const before = await page.evaluate(() => window.vk.processes());
  const workersBefore = await workerTargets();
  for (const scenario of cases) {
    const host = spawnSync(process.execPath, [scenario.file], {
      cwd: scenario.dir,
      encoding: "utf8",
      env: { PATH: process.env["PATH"] ?? "", HOME: os.tmpdir(), NAPI_RS_FORCE_WASI: "true" }
    });
    const run = await runNode(page, [scenario.file], { cwd: scenario.mount });
    const ours = { code: run.status.kind === "exited" ? run.status.code : null, stdout: run.stdout };
    assert.deepEqual(
      ours,
      { code: host.status, stdout: host.stdout },
      `${scenario.name}\nchrome stderr: ${run.stderr}\nnode stderr: ${host.stderr}`
    );
    check(
      `${scenario.name}: status ${ours.code} and ${ours.stdout.split("\n").length - 1} stdout lines as host Node (${run.ms.toFixed(0)} ms)`
    );
  }
  // A thread's channel closes a few kernel turns after its exit; give the host a moment.
  let after = await page.evaluate(() => window.vk.processes());
  for (let waited = 0; JSON.stringify(after) !== JSON.stringify(before) && waited < 2000; waited += 50) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    after = await page.evaluate(() => window.vk.processes());
  }
  assert.deepEqual(after, before, "no thread, task, channel or runner left in the host");
  // Chrome drops a terminated worker's target a few seconds later, a process's as a thread's.
  let workersAfter = await workerTargets();
  for (let waited = 0; workersAfter !== workersBefore && waited < 10_000; waited += 250) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    workersAfter = await workerTargets();
  }
  assert.equal(workersAfter, workersBefore, "no Web Worker left in Chrome");
  check(
    `leaks: host snapshot equal before and after (${after.processes.length} processes, ${after.threads} threads, ${after.channels} channels, ${after.runners} runners); Chrome has ${workersAfter} worker targets before and after`
  );
} finally {
  await session.close();
  for (const file of Object.keys(POOL_FILES)) fs.rmSync(path.join(pools, file), { force: true });
  fs.rmSync(path.join(vite, "vk-rolldown-probe.mjs"), { force: true });
}
