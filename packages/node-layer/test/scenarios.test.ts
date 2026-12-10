import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { NODE_PATH } from "../../process-runtime/src/index.ts";
import { openSession } from "./harness.ts";
import type { GuestRun, Session } from "./harness.ts";
import { SCENARIOS } from "./scenarios.ts";
import type { Scenario } from "./scenarios.ts";

const only = process.env["SCENARIO"];
const hostRoot = fs.mkdtempSync(path.join(os.tmpdir(), "node-layer-host-"));

function runOnHost(scenario: Scenario): { code: number; stdout: string; stderr: string } {
  const dir = path.join(hostRoot, scenario.name);
  for (const [file, text] of Object.entries(scenario.files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  const result = spawnSync(process.execPath, [scenario.main, ...(scenario.args ?? [])], {
    cwd: dir,
    input: scenario.stdin ?? "",
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { PATH: process.env["PATH"] ?? "", HOME: "/home/user" }
  });
  return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

async function runOnLayer(session: Session, scenario: Scenario): Promise<GuestRun> {
  const dir = `/workspace/${scenario.name}`;
  await session.plumber.writeFiles(Object.fromEntries(Object.entries(scenario.files).map(([file, text]) => [`${dir}/${file}`, text])));
  return session.run({ argv: [`${dir}/${scenario.main}`, ...(scenario.args ?? [])], cwd: dir, ...(scenario.stdin === undefined ? {} : { stdin: scenario.stdin }) });
}

/** Checks for scenarios whose output is specific to the layer rather than compared with host Node. */
const LAYER_EXPECTATIONS: Readonly<Record<string, (run: GuestRun) => void>> = {
  "process-identity": (run) => {
    const lines = run.stdout.split("\n");
    assert.equal(lines[0], "linux wasm32 v24.17.0 24.17.0 false string", "identity per design 5.1");
    assert.equal(lines[1], `3 ${NODE_PATH} extra-arg ${NODE_PATH} node`, "execPath is the image the kernel ran; argv0 is as spawned");
    assert.match(lines[2] ?? "", /^\/workspace\/process-identity \/home\/user number true node node$/);
    assert.equal(lines[3], "wasm32 false bigint true true");
    assert.equal(lines[4], "/tmp");
    assert.match(lines[5] ?? "", /^22 number \d$/);
  },
  "esm-not-supported": (run) => {
    assert.match(run.stdout, /require mjs ERR_NODE_LAYER_ESM_NOT_SUPPORTED/);
    assert.match(run.stdout, /^import\(\) ERR_NODE_LAYER_ESM_NOT_SUPPORTED$/m);
    assert.match(run.stdout, /^Function import\(\) ERR_NODE_LAYER_ESM_NOT_SUPPORTED$/m, "code built by new Function cannot reach the worker's own loader");
    assert.match(run.stdout, /^eval import\(\) ERR_NODE_LAYER_ESM_NOT_SUPPORTED$/m, "nor can code built by eval");
    assert.doesNotMatch(run.stdout, /HOST MODULE LOADED/);
  },
  "microtask-drain-divergence": (run) => assert.equal(run.stdout, "after tickCallback,micro,t1,t2,p1,i1,i2,ip1\n", "the documented ordering divergence"),
  "fs-watch-enosys": (run) => assert.equal(run.stdout.trim(), "ENOSYS watch"),
  "fs-linux-errors": (run) =>
    assert.equal(run.stdout, "EISDIR -21 unlink\nENOTEMPTY -39 rmdir\nENOTDIR -20 scandir\nEISDIR -21 open\n11 64 16384 17\n", "Linux errno and flags from the syscall table")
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
        const host = runOnHost(scenario);
        assert.equal(host.code, scenario.expectCode ?? 0, `host exit code (host stderr: ${host.stderr})`);
        assert.equal(layer.code, host.code, `exit code matches host Node (layer stderr: ${layer.stderr})`);
        if (scenario.compare === "code-only") {
          const firstErrorLine = host.stderr.split("\n").find((line) => /^\w*Error/.test(line));
          assert.ok(firstErrorLine !== undefined && layer.stderr.includes(firstErrorLine), `stderr names the error: ${layer.stderr}`);
          assert.match(layer.stderr, /Node\.js v24\.17\.0/);
          assert.equal(layer.stdout, host.stdout, "stdout before the crash matches host Node");
        } else {
          assert.equal(layer.stdout, host.stdout, "stdout matches host Node");
        }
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
const gaps = [...missing].filter(([, members]) => members.size > 0).map(([name, members]) => `${name}: ${[...members].sort().join(", ")}`);
console.log(`bindings touched: ${touched.size}, members touched: ${[...touched.values()].reduce((sum, set) => sum + set.size, 0)}`);
console.log(`members read but not provided (each is a typed stub):\n    ${gaps.join("\n    ")}`);
assert.deepEqual(missing.get("fs") ?? new Set(), new Set(), "no fs member the scenarios touch is missing");
console.log(`scenarios: ${passed} passed, ${failures.length} failed${failures.length > 0 ? ` (${failures.join(", ")})` : ""}`);
if (failures.length > 0) process.exitCode = 1;
