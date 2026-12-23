/**
 * Turbopack's loader workers reach the bindings Turbopack runs in
 * (packages/node-layer/src/turbopack-loader-bridge.ts), in Chrome on the kernel. A stand-in for @swissspidy/next-turbopack-wasi keeps its state in the
 * module, as the WASI build keeps Turbopack's in its own WebAssembly memory: a worker that loads it
 * itself gets a second, empty copy. The test starts a worker as Next's loaderWorkerPool.js does
 * (workerData.bindingPath and cwd) and runs what Turbopack's worker_thread/evaluate.ts does
 * (`workerCreated`, `recvTaskMessageInWorker`, `sendTaskMessage`): with the WASI bindings chosen,
 * the main thread's copy sees the worker and its messages; with another binding nothing changes.
 */
import assert from "node:assert/strict";

import { check } from "../report.ts";
import { openSession, runNode } from "./harness.ts";

const APP = "/workspace/loader-app";
const PACKAGE = `${APP}/node_modules/@swissspidy/next-turbopack-wasi`;
const BINDING = `
const created = [];
const sent = [];
module.exports = {
  workerCreated(threadId) { created.push(threadId); },
  async recvTaskMessageInWorker(threadId) { return { taskId: 7, data: "for " + threadId }; },
  async sendTaskMessage(message) { sent.push(message); },
  async fails() { throw new Error("from the bindings"); },
  seen: () => ({ created, sent })
};`;
const WORKER = `
const { workerData, threadId } = require("node:worker_threads");
const binding = require(workerData.bindingPath);
binding.workerCreated(threadId);
(async () => {
  const { taskId, data } = await binding.recvTaskMessageInWorker(threadId);
  await binding.sendTaskMessage({ taskId, data: data + " done" });
  const failed = await binding.fails().then(() => "resolved", (error) => error.message);
  await binding.sendTaskMessage({ taskId, data: failed });
})();`;
const POOL = `
const { Worker } = require("node:worker_threads");
const bindingPath = require.resolve("@swissspidy/next-turbopack-wasi");
const binding = require(bindingPath);
const worker = new Worker(${JSON.stringify(`${APP}/worker.cjs`)}, { workerData: { bindingPath, cwd: process.cwd() } });
const deadline = Date.now() + 10000;
const poll = setInterval(() => {
  const seen = binding.seen();
  if (seen.sent.length < 2 && Date.now() < deadline) return;
  clearInterval(poll);
  console.log(JSON.stringify({ worker: worker.threadId, ...seen }));
  worker.terminate();
}, 20);`;

const session = await openSession();
try {
  const { page } = session;
  await page.evaluate((dir) => window.vk.mkdirs(dir), PACKAGE);
  const files = {
    [`${PACKAGE}/package.json`]: JSON.stringify({
      name: "@swissspidy/next-turbopack-wasi",
      version: "16.5.0-sandburg.7",
      main: "index.cjs"
    }),
    [`${PACKAGE}/index.cjs`]: BINDING,
    [`${APP}/worker.cjs`]: WORKER,
    [`${APP}/pool.cjs`]: POOL
  };
  for (const [file, text] of Object.entries(files))
    await page.evaluate(([target, body]) => window.vk.write(target, body), [file, text] as const);
  const run = async (bindings: string | undefined) => {
    const result = await runNode(page, ["pool.cjs"], {
      cwd: APP,
      env: bindings === undefined ? [] : [`__INTERNAL_CUSTOM_TURBOPACK_BINDINGS=${bindings}`]
    });
    assert.deepEqual(result.status, { kind: "exited", code: 0 }, result.stderr);
    return JSON.parse(result.stdout) as { worker: number; created: number[]; sent: { taskId: number; data: string }[] };
  };

  const bridged = await run("@swissspidy/next-turbopack-wasi");
  assert.deepEqual(bridged.created, [bridged.worker]);
  assert.deepEqual(bridged.sent, [
    { taskId: 7, data: `for ${bridged.worker} done` },
    { taskId: 7, data: "from the bindings" }
  ]);
  check(
    "with the WASI bindings, a loader worker's workerCreated, recvTaskMessageInWorker and sendTaskMessage reach the main thread's instance, and a rejection comes back as one"
  );

  const separate = await run(undefined);
  assert.deepEqual({ created: separate.created, sent: separate.sent }, { created: [], sent: [] });
  check("without them the worker loads its own copy, as it does for a native addon's process-wide state");
} finally {
  await session.close();
}
