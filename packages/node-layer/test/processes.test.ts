// Node processes as kernel processes: child_process and signals compared with host Node, fork's
// typed gap, and a leak check. The terminal half is in terminal.test.ts.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { CHILD_SCENARIOS } from "./child-scenarios.ts";
import { assertMatchesHost, runOnHost, runOnLayer } from "./compare.ts";
import { openSession } from "./harness.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;
const only = process.env["SCENARIO"];
const hostRoot = fs.mkdtempSync(path.join(os.tmpdir(), "node-layer-processes-"));
const session = await openSession();
const failures: string[] = [];
let passed = 0;

async function check(name: string, body: () => Promise<void>): Promise<void> {
  try {
    await body();
    passed += 1;
    console.log(`  ok ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`  FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function procPids(): Promise<number[]> {
  const { control } = session;
  const dir = await control.openat(AT.AT_FDCWD, "/proc", O.O_RDONLY | O.O_DIRECTORY | O.O_CLOEXEC, 0);
  try {
    return (await control.getdents64(dir, 65_536)).map((entry) => Number(entry.d_name)).filter((pid) => Number.isInteger(pid) && pid > 0).sort((a, b) => a - b);
  } finally {
    await control.close(dir);
  }
}

try {
  const pidsBefore = await procPids();
  const snapshotBefore = await session.kernel.client.processes();
  for (const scenario of CHILD_SCENARIOS) {
    if (only !== undefined && scenario.name !== only) continue;
    await check(scenario.name, async () => {
      const started = performance.now();
      const layer = await runOnLayer(session, scenario);
      const layerMs = performance.now() - started;
      if (layer.stderr !== "" && layer.code !== 0) console.log(`    layer stderr: ${layer.stderr.slice(0, 1500)}`);
      assertMatchesHost(scenario, layer, runOnHost(hostRoot, scenario));
      console.log(`    (${layerMs.toFixed(0)} ms in the layer)`);
    });
  }

  if (only === undefined) {
    await check("fork throws a typed not-implemented error naming socketpair", async () => {
      await session.plumber.writeFiles({
        "/workspace/fork/main.js":
          "try { require('child_process').fork('child.js'); } catch (e) { console.log(e.code, /socketpair/.test(e.message)); }"
      });
      const run = await session.run({ argv: ["/workspace/fork/main.js"], cwd: "/workspace/fork" });
      assert.equal(run.stdout, "ERR_NODE_LAYER_BINDING_NOT_IMPLEMENTED true\n", run.stderr);
      assert.equal(run.code, 0);
    });

    await check("no process, zombie, worker, or channel is left behind", async () => {
      assert.deepEqual(await procPids(), pidsBefore, "/proc lists only the harness's own processes");
      for (let waited = 0; (await session.kernel.client.processes()).runners > snapshotBefore.runners; waited += 20) {
        assert.ok(waited < 5_000, "every process worker's exit arrives");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.deepEqual(await session.kernel.client.processes(), snapshotBefore, "the host has no process, channel, or worker left over");
    });
  }
} finally {
  await session.close();
  fs.rmSync(hostRoot, { recursive: true, force: true });
}

console.log(`node processes: ${passed} passed, ${failures.length} failed${failures.length > 0 ? ` (${failures.join(", ")})` : ""}`);
if (failures.length > 0) process.exitCode = 1;
