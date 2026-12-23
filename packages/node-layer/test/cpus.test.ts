/**
 * Every way a guest learns how many CPUs it has gives the kernel's one answer, which the kernel
 * host takes from its `cpuCount` boot option (default: the host's `navigator.hardwareConcurrency`):
 * `os.availableParallelism()`, `os.cpus()`, `navigator.hardwareConcurrency`, `/proc/cpuinfo`,
 * `/proc/stat`, `Cpus_allowed_list` and `nproc`. Node starts with
 * TURBO_TASKS_AVAILABLE_PARALLELISM=2 unless its own environment sets the variable.
 */
import assert from "node:assert/strict";
import os from "node:os";

import { DEFAULT_ENV, openSession } from "./harness.ts";

const READERS = `
const os = require("node:os");
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const allowed = /^Cpus_allowed_list:\\s*(\\S+)$/m.exec(fs.readFileSync("/proc/self/status", "utf8"))[1];
const lines = (file, pattern) => fs.readFileSync(file, "utf8").split("\\n").filter((line) => pattern.test(line)).length;
console.log(JSON.stringify({
  availableParallelism: os.availableParallelism(),
  cpus: os.cpus().length,
  hardwareConcurrency: navigator.hardwareConcurrency,
  cpuinfo: lines("/proc/cpuinfo", /^processor\\s*:/),
  stat: lines("/proc/stat", /^cpu\\d+ /),
  allowed: allowed.includes("-") ? Number(allowed.split("-")[1]) + 1 : 1,
  nproc: Number(execFileSync("nproc", { encoding: "utf8" })),
  nprocAll: Number(execFileSync("nproc", ["--all"], { encoding: "utf8" })),
  turbo: process.env.TURBO_TASKS_AVAILABLE_PARALLELISM ?? null
}));
`;

type Readers = { readonly turbo: string | null } & Record<string, number | string | null>;

async function readers(
  cpuCount: number | undefined,
  env: Readonly<Record<string, string>> = DEFAULT_ENV
): Promise<Readers> {
  const session = await openSession(cpuCount === undefined ? {} : { cpuCount });
  try {
    const run = await session.run({ argv: ["-e", READERS], env });
    assert.equal(run.code, 0, run.stderr);
    return JSON.parse(run.stdout) as Readers;
  } finally {
    await session.close();
  }
}

function assertAgree(seen: Readers, cpus: number): void {
  const counts = Object.entries(seen).filter(([key]) => key !== "turbo");
  assert.deepEqual(
    Object.fromEntries(counts),
    Object.fromEntries(counts.map(([key]) => [key, cpus])),
    `every reader sees ${cpus} CPUs`
  );
}

// Node's own navigator.hardwareConcurrency is the host's available parallelism, as a browser's is.
const host = await readers(undefined);
assertAgree(host, os.availableParallelism());
assert.equal(host.turbo, "2", "Node starts with TURBO_TASKS_AVAILABLE_PARALLELISM=2");
console.log(
  `  ok without cpuCount every reader sees the host's ${os.availableParallelism()} CPUs, and Turbopack's thread count defaults to 2`
);

const three = await readers(3, { ...DEFAULT_ENV, TURBO_TASKS_AVAILABLE_PARALLELISM: "6" });
assertAgree(three, 3);
assert.equal(three.turbo, "6", "the process's own environment overrides the default");
console.log(
  "  ok with cpuCount 3 every reader sees 3 CPUs, and a TURBO_TASKS_AVAILABLE_PARALLELISM the process sets wins"
);
