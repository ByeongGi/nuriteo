import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { NODE_PATH } from "../../process-runtime/src/index.ts";
import { assertMatchesHost, runOnHost, runOnLayer } from "./compare.ts";
import { openSession } from "./harness.ts";
import type { GuestRun } from "./harness.ts";
import { SCENARIOS } from "./scenarios.ts";

const only = process.env["SCENARIO"];
const hostRoot = fs.mkdtempSync(path.join(os.tmpdir(), "node-layer-host-"));

/** Checks for scenarios whose output is specific to the layer rather than compared with host Node. */
const LAYER_EXPECTATIONS: Readonly<Record<string, (run: GuestRun) => void>> = {
  "process-identity": (run) => {
    const lines = run.stdout.split("\n");
    assert.equal(lines[0], "linux wasm32 v26.15.1 26.15.1 false string", "identity per design 5.1");
    assert.equal(
      lines[1],
      `3 ${NODE_PATH} extra-arg ${NODE_PATH} node`,
      "execPath is the image the kernel ran; argv0 is as spawned"
    );
    assert.match(lines[2] ?? "", /^\/workspace\/process-identity \/home\/user number true node node$/);
    assert.equal(
      lines[3],
      "wasm32 true bigint true true",
      "built with an inspector no debugger is attached to (inspector.url() is undefined)"
    );
    assert.equal(lines[4], "/tmp");
    assert.match(lines[5] ?? "", /^22 number \d$/);
  },
  "esm-in-node-worker": (run) => {
    assert.match(
      run.stdout,
      /^require mjs 1$/m,
      "require() of an ES module evaluates it synchronously, with no module service"
    );
    assert.match(run.stdout, /^import\(\) ERR_NODE_LAYER_ESM_NOT_SUPPORTED$/m);
    assert.match(
      run.stdout,
      /^Function import\(\) ERR_NODE_LAYER_ESM_NOT_SUPPORTED$/m,
      "code built by new Function cannot reach the worker's own loader"
    );
    assert.match(run.stdout, /^eval import\(\) ERR_NODE_LAYER_ESM_NOT_SUPPORTED$/m, "nor can code built by eval");
    assert.doesNotMatch(run.stdout, /HOST MODULE LOADED/);
  },
  "promise-hooks": (run) =>
    assert.equal(
      run.stdout,
      "enabled and disabled saw none\n",
      "promise hooks register; the engine reports no promise events"
    ),
  "microtask-drain-divergence": (run) =>
    assert.equal(run.stdout, "after tickCallback,micro,t1,p1,t2,i1,i2,ip1\n", "the documented ordering divergence"),
  "fs-watch": (run) => assert.equal(run.stdout, "rename a\nclosed\n", "Node 26.15.1 on Linux prints this"),
  "fs-linux-errors": (run) =>
    assert.equal(
      run.stdout,
      "EISDIR -21 unlink\nENOTEMPTY -39 rmdir\nENOTDIR -20 scandir\nEISDIR -21 open\n11 64 16384 17\n",
      "Linux errno and flags from the syscall table"
    )
};

const session = await openSession();
const failures: string[] = [];
const touched = new Map<string, Set<string>>();
const missing = new Map<string, Set<string>>();
const merge = (into: Map<string, Set<string>>, from: Record<string, string[]>): void => {
  for (const [name, members] of Object.entries(from)) {
    const set = into.get(name) ?? new Set<string>();
    members.forEach((member) => set.add(member));
    into.set(name, set);
  }
};
let passed = 0;
try {
  for (const scenario of SCENARIOS) {
    if (only !== undefined && scenario.name !== only) continue;
    const layer = await runOnLayer(session, scenario);
    merge(touched, layer.touched);
    merge(missing, layer.missing);
    try {
      const expectation = LAYER_EXPECTATIONS[scenario.name];
      if (expectation !== undefined) {
        expectation(layer);
        assert.equal(layer.code, scenario.expectCode ?? 0, "exit code");
      } else {
        assertMatchesHost(scenario, layer, runOnHost(hostRoot, scenario));
      }
      passed += 1;
      console.log(`  ok ${scenario.name}`);
    } catch (error) {
      failures.push(scenario.name);
      console.log(`  FAIL ${scenario.name}: ${error instanceof Error ? error.message : String(error)}`);
      if (layer.stderr !== "") console.log(`    layer stderr: ${layer.stderr.slice(0, 1500)}`);
    }
  }
} finally {
  await session.close();
  fs.rmSync(hostRoot, { recursive: true, force: true });
}
const gaps = [...missing]
  .filter(([, members]) => members.size > 0)
  .map(([name, members]) => `${name}: ${[...members].sort().join(", ")}`);
console.log(
  `bindings touched: ${touched.size}, members touched: ${[...touched.values()].reduce((sum, set) => sum + set.size, 0)}`
);
console.log(`members read but not provided (each is a typed stub):\n    ${gaps.join("\n    ")}`);
assert.deepEqual(missing.get("fs") ?? new Set(), new Set(), "no fs member the scenarios touch is missing");
console.log(
  `scenarios: ${passed} passed, ${failures.length} failed${failures.length > 0 ? ` (${failures.join(", ")})` : ""}`
);
if (failures.length > 0) process.exitCode = 1;
