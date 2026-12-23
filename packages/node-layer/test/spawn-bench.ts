// Spawn cost of `node -e 0` from a Node parent: child_process.spawn to 'exit', and spawnSync, in the
// layer (Node workers) and under host Node, alternating runs. Usage:
//   node packages/node-layer/test/spawn-bench.ts [runs=5] [spawns=30]
// RUNNER_ENTRY=<file URL> runs the processes from another worker module, such as a bundle.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openSession } from "./harness.ts";

/**
 * Runs inside the measured Node: `count` sequential spawns of `node -e 0`, each timed from the call
 * to its 'exit' (or spawnSync's return), every exit status checked. With `report`, each child also
 * writes the layer's report, and the driver prints the per-child program time beside the total.
 */
export const DRIVER = `
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const [count, mode, report] = [Number(process.argv[2]), process.argv[3], process.argv[4] === 'report'];
const env = (i) => (report ? { ...process.env, NURITEO_NODE_LAYER_REPORT: '/tmp/spawn-report-' + i + '.json' } : process.env);
const one = (i) => new Promise((resolve, reject) => {
  const started = performance.now();
  spawn('node', ['-e', '0'], { stdio: 'ignore', env: env(i) }).on('exit', (code, signal) =>
    code === 0 ? resolve(performance.now() - started) : reject(new Error('child exit ' + code + ' ' + signal)));
});
const oneSync = (i) => {
  const started = performance.now();
  const result = spawnSync('node', ['-e', '0'], { stdio: 'ignore', env: env(i) });
  if (result.status !== 0) throw new Error('child exit ' + result.status + ' ' + result.signal + ' ' + (result.error && result.error.code));
  return performance.now() - started;
};
(async () => {
  const times = [];
  for (let i = 0; i < count; i++) times.push(mode === 'sync' ? oneSync(i) : await one(i));
  const programs = report ? times.map((_t, i) => JSON.parse(fs.readFileSync('/tmp/spawn-report-' + i + '.json', 'utf8')).timings) : [];
  console.log(JSON.stringify({ times, programs }));
})();
`;

export type BatchResult = {
  readonly times: readonly number[];
  readonly programs: readonly { libLoadMs: number; bootMs: number; totalMs: number }[];
};

export function quantile(values: readonly number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? Number.NaN;
}

export function describeRuns(label: string, medians: readonly number[], pooled: readonly number[]): string {
  return `${label}: median of run medians ${quantile(medians, 0.5).toFixed(1)} ms (runs ${Math.min(...medians).toFixed(1)}-${Math.max(...medians).toFixed(1)}), pooled p50 ${quantile(pooled, 0.5).toFixed(1)} p90 ${quantile(pooled, 0.9).toFixed(1)} ms over ${pooled.length} spawns`;
}

function parseBatch(stdout: string, what: string): BatchResult {
  const line = stdout.trim().split("\n").at(-1) ?? "";
  try {
    return JSON.parse(line) as BatchResult;
  } catch {
    throw new Error(`${what} printed no result: ${JSON.stringify(stdout.slice(-500))}`);
  }
}

if (import.meta.filename === process.argv[1]) {
  const runs = Number(process.argv[2] ?? "5");
  const spawns = Number(process.argv[3] ?? "30");
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "spawn-bench-"));
  fs.writeFileSync(path.join(hostDir, "driver.js"), DRIVER);
  const hostEnv = { PATH: `${path.dirname(process.execPath)}:${process.env["PATH"] ?? ""}`, HOME: hostDir };
  const host = (mode: string): BatchResult => {
    const result = spawnSync(process.execPath, ["driver.js", String(spawns), mode], {
      cwd: hostDir,
      encoding: "utf8",
      env: hostEnv
    });
    if (result.status !== 0) throw new Error(`host driver failed: ${result.stderr}`);
    return parseBatch(result.stdout, "host driver");
  };
  const session = await openSession();
  await session.plumber.writeFiles({ "/workspace/bench/driver.js": DRIVER });
  const layer = async (mode: string, report = false): Promise<BatchResult> => {
    const run = await session.run({
      argv: ["/workspace/bench/driver.js", String(spawns), mode, ...(report ? ["report"] : [])],
      cwd: "/workspace/bench",
      timeoutMs: 300_000
    });
    if (run.code !== 0) throw new Error(`layer driver exited ${run.code}: ${run.stderr}`);
    return parseBatch(run.stdout, "layer driver");
  };
  const sides = {
    "layer spawn": [] as BatchResult[],
    "host spawn": [] as BatchResult[],
    "layer spawnSync": [] as BatchResult[],
    "host spawnSync": [] as BatchResult[]
  };
  try {
    await layer("async");
    host("async");
    for (let run = 0; run < runs; run += 1) {
      sides["layer spawn"].push(await layer("async"));
      sides["host spawn"].push(host("async"));
      sides["layer spawnSync"].push(await layer("sync"));
      sides["host spawnSync"].push(host("sync"));
      console.log(
        `run ${run + 1}/${runs}: ${Object.entries(sides)
          .map(([label, batches]) => `${label} ${quantile(batches.at(-1)?.times ?? [], 0.5).toFixed(1)}`)
          .join(", ")} ms (median of ${spawns})`
      );
    }
    const attribution = await layer("async", true);
    for (const [label, batches] of Object.entries(sides)) {
      console.log(
        describeRuns(
          label,
          batches.map((batch) => quantile(batch.times, 0.5)),
          batches.flatMap((batch) => batch.times)
        )
      );
    }
    const program = attribution.programs;
    const outside = attribution.times.map((total, i) => total - (program[i]?.totalMs ?? Number.NaN));
    console.log(
      `attribution (one more layer run of ${spawns}, children writing reports): spawn to exit p50 ${quantile(attribution.times, 0.5).toFixed(1)} ms = ` +
        `lib load ${quantile(
          program.map((p) => p.libLoadMs),
          0.5
        ).toFixed(1)} + bootstrap ${quantile(
          program.map((p) => p.bootMs),
          0.5
        ).toFixed(1)} + ` +
        `main and exit ${quantile(
          program.map((p) => p.totalMs - p.libLoadMs - p.bootMs),
          0.5
        ).toFixed(1)} + ` +
        `before the program and after exit_group (worker start, module graph, launch, SIGCHLD, reap) ${quantile(outside, 0.5).toFixed(1)} ms (p50 of each part)`
    );
  } finally {
    await session.close();
    fs.rmSync(hostDir, { recursive: true, force: true });
  }
}
