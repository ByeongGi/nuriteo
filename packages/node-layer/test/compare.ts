// Runs a scenario's files under host Node and under the layer, for tests that compare the two.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { GuestRun, Session } from "./harness.ts";
import type { Scenario } from "./scenarios.ts";

export type HostRun = { readonly code: number; readonly stdout: string; readonly stderr: string };

export function runOnHost(root: string, scenario: Scenario): HostRun {
  const dir = path.join(root, scenario.name);
  for (const [file, text] of Object.entries(scenario.files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text, {
      mode: scenario.executables?.includes(file) === true ? 0o755 : 0o644
    });
  }
  const result = spawnSync(process.execPath, [scenario.main, ...(scenario.args ?? [])], {
    cwd: dir,
    input: scenario.stdin ?? "",
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { PATH: `${path.dirname(process.execPath)}:${process.env["PATH"] ?? ""}`, HOME: "/home/user" }
  });
  const signaled = result.signal === null ? -1 : 128 + os.constants.signals[result.signal];
  return { code: result.status ?? signaled, stdout: result.stdout, stderr: result.stderr };
}

export async function runOnLayer(session: Session, scenario: Scenario): Promise<GuestRun> {
  const dir = `/workspace/${scenario.name}`;
  const inDir = (entries: readonly (readonly [string, string])[]): Record<string, string> =>
    Object.fromEntries(entries.map(([file, text]) => [`${dir}/${file}`, text]));
  const executable = (file: string): boolean => scenario.executables?.includes(file) === true;
  await session.plumber.writeFiles(inDir(Object.entries(scenario.files).filter(([file]) => !executable(file))));
  await session.plumber.writeFiles(inDir(Object.entries(scenario.files).filter(([file]) => executable(file))), 0o755);
  return session.run({
    argv: [`${dir}/${scenario.main}`, ...(scenario.args ?? [])],
    cwd: dir,
    ...(scenario.stdin === undefined ? {} : { stdin: scenario.stdin })
  });
}

/** Exit code and stdout as host Node gives them; for `code-only`, the error's first line on stderr. */
export function assertMatchesHost(scenario: Scenario, layer: GuestRun, host: HostRun): void {
  assert.equal(host.code, scenario.expectCode ?? 0, `host exit code (host stderr: ${host.stderr})`);
  assert.equal(layer.code, host.code, `exit code matches host Node (layer stderr: ${layer.stderr})`);
  if (scenario.compare === "code-only") {
    const firstErrorLine = host.stderr.split("\n").find((line) => /^\w*Error/.test(line));
    assert.ok(
      firstErrorLine !== undefined && layer.stderr.includes(firstErrorLine),
      `stderr names the error: ${layer.stderr}`
    );
    assert.match(layer.stderr, /Node\.js v26\.15\.1/);
  }
  const settle = (stdout: string): string => settleUnordered(stdout, scenario.unorderedLines ?? []);
  assert.equal(settle(layer.stdout), settle(host.stdout), "stdout matches host Node");
}

/** Sorts the lines in `unordered` among the positions they occupy, leaving every other line in place. */
function settleUnordered(stdout: string, unordered: readonly string[]): string {
  if (unordered.length === 0) return stdout;
  const lines = stdout.split("\n");
  const at = lines.flatMap((line, index) => (unordered.includes(line) ? [index] : []));
  const sorted = at.map((index) => lines[index] ?? "").sort();
  at.forEach((index, k) => (lines[index] = sorted[k] ?? ""));
  return lines.join("\n");
}
