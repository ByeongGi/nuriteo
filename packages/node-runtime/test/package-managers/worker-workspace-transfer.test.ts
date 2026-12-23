import assert from "node:assert/strict";

import { createWorkerBackedAsyncCliModuleEvaluator, MemoryPackageManagerWorkspace } from "../../src/index.ts";
import { NodeThreadCliEvaluationWorker } from "../../../workers/node-thread-cli-worker.ts";

const payloadFiles = 4;
const payloadFileBytes = 50 * 1024 * 1024;
const workspace = new MemoryPackageManagerWorkspace([
  {
    path: "/workspace/large/bin/cli.cjs",
    data: `
      const fs = require('node:fs');
      const { Worker } = require('node:worker_threads');
      const signal = new Int32Array(new SharedArrayBuffer(4));
      const worker = new Worker('/workspace/large/lib/child.cjs', { workerData: { signal } });
      Atomics.wait(signal, 0, 0, 10000);
      void worker.terminate();
      fs.writeFileSync('/workspace/large/out.txt', 'written');
      process.stdout.write(fs.statSync('/workspace/large/payload/0.bin').size + ':' + Atomics.load(signal, 0) + '\\n');
    `
  },
  {
    path: "/workspace/large/lib/child.cjs",
    data: `
      const { workerData } = require('node:worker_threads');
      const size = require('node:fs').statSync('/workspace/large/payload/3.bin').size;
      Atomics.store(workerData.signal, 0, size > 0 ? 1 : 2);
      Atomics.notify(workerData.signal, 0);
    `
  },
  {
    path: "/workspace/large/package.json",
    data: JSON.stringify({ name: "large-workspace-fixture", version: "1.0.0" })
  }
]);
for (let index = 0; index < payloadFiles; index += 1) {
  workspace.writeBytes(`/workspace/large/payload/${index}.bin`, new Uint8Array(payloadFileBytes).fill(index + 1));
}
assert.ok(
  workspace.usedBytes > 200 * 1024 * 1024 && workspace.usedBytes < workspace.memoryLimitBytes,
  "workspace sits near the guest limit"
);

const result = await createWorkerBackedAsyncCliModuleEvaluator({
  root: "/workspace",
  workerFactory: () => new NodeThreadCliEvaluationWorker(),
  workerTimeoutMs: 30000,
  workspace
})({
  entry: { name: "large-workspace-fixture", version: "1.0.0", entry: "/workspace/large/bin/cli.cjs" },
  args: [],
  cwd: "/workspace/large"
});

assert.equal(result.exitCode, 0, result.stderr);
assert.equal(result.stdout, `${payloadFileBytes}:1\n`);
const returned = MemoryPackageManagerWorkspace.fromSnapshot(result.workspaceSnapshot);
assert.equal(returned.readText("/workspace/large/out.txt"), "written");
assert.deepEqual(returned.readBytes("/workspace/large/payload/2.bin").subarray(0, 4), new Uint8Array(4).fill(3));
assert.equal(
  workspace.readBytes("/workspace/large/payload/0.bin").byteLength,
  payloadFileBytes,
  "caller workspace keeps its bytes after transfer"
);
console.log("worker workspace transfer test ok");
