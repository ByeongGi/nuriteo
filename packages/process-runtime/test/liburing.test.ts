/**
 * liburing's own tests on the kernel (tooling/elf/liburing.ts): each runs as root in a machine of
 * its own, in a directory of its own.
 *
 * A test's exit code says how it went: 0 passed; 77, it skipped itself; anything else, it
 * failed. The tests that fail and those that skip are listed in liburing-failures.json, each
 * under a reason, and a test that ends otherwise than listed fails this run, whichever way.
 * The few under `unsteady` are run without being compared. What every test printed and how it
 * ended is written to target/liburing-results.json.
 *
 * `LIBURING=<regular expression>` runs only the tests whose name it matches, and compares nothing.
 * `LIBURING_MACHINES=<n>` is how many run at a time.
 *
 * Needs `pnpm build:elf-fixtures` and `pnpm build:liburing`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { LIBURING_BIN, liburingTests } from "../../../tooling/elf/liburing.ts";
import { alpineRoot } from "../../../tooling/elf/toolchain.ts";
import { KernelDiedError } from "../../protocol/src/kernel-channel/index.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import { asRoot, bootMachine, drain, installRoot, shutdown, spawn, wait } from "./harness.ts";

/** liburing's runner gives a test 60 s; those that take longer here are listed. */
const TIMEOUT_MS = Number(process.env["LIBURING_TIMEOUT_MS"] ?? 60_000);
const SHUTDOWN_MS = 5_000;
const SKIPPED = 77;
const RESULTS = fileURLToPath(new URL("../../../target/liburing-results.json", import.meta.url));
const only = process.env["LIBURING"];
const MACHINES = Number(process.env["LIBURING_MACHINES"] ?? Math.max(1, Math.min(5, os.availableParallelism() - 1)));

type Known = {
  /** Why the tests of a group fail or skip, by the group's name. */
  readonly reasons: Readonly<Record<string, string>>;
  /** The group of each test that fails, of each that skips, and of each that is not compared. */
  readonly failures: Readonly<Record<string, string>>;
  readonly skipped: Readonly<Record<string, string>>;
  readonly unsteady: Readonly<Record<string, string>>;
};
const known = JSON.parse(fs.readFileSync(new URL("./liburing-failures.json", import.meta.url), "utf8")) as Known;
const lists = [known.failures, known.skipped, known.unsteady];
for (const [name, reason] of lists.flatMap((list) => Object.entries(list)))
  assert.ok(reason in known.reasons, `${name} is listed under ${reason}, which has no description`);

const all = liburingTests();
const missing = all.filter((name) => !fs.existsSync(path.join(LIBURING_BIN, name)));
assert.deepEqual(missing, [], "liburing tests are not built; run pnpm build:liburing");
const tests = all.filter((name) => only === undefined || new RegExp(only, "u").test(name));

const rv64 = await compileEmulator(fs.readFileSync(requireElfFixtures().emulator));
const base = alpineRoot(["musl", "busybox", "busybox-binsh"]);

type Outcome = "pass" | "skipped" | "fail";
type Result = {
  readonly name: string;
  readonly outcome: Outcome;
  readonly result: string;
  readonly ms: number;
  readonly output: string;
};

const after = (ms: number): Promise<undefined> => new Promise((resolve) => setTimeout(resolve, ms, undefined));

async function run(name: string): Promise<Result> {
  const machine = await bootMachine(undefined, [], { rv64 }, 2);
  let output = "";
  let result = "timeout";
  let started = performance.now();
  try {
    const root = await asRoot(machine);
    const bytes = fs.readFileSync(path.join(LIBURING_BIN, name));
    await installRoot(root.shell, [
      ...base,
      { kind: "dir", path: "work", mode: 0o755 },
      { kind: "file", path: `work/${name}`, mode: 0o755, bytes }
    ]);
    const links = await spawn(root, ["/bin/busybox", "--install", "-s"], { path: "/bin/busybox" });
    await drain(root, links.stdoutFd);
    assert.deepEqual(await wait(root, links.pid), { kind: "exited", code: 0 }, "busybox --install");
    await root.shell.chdir("/work");
    started = performance.now();
    const env = ["PATH=/usr/bin:/bin:/usr/sbin:/sbin", "HOME=/root"];
    const child = await spawn(root, [`./${name}`], { path: `/work/${name}`, env });
    const ended = (async () => {
      const text = new TextDecoder();
      for (;;) {
        const chunk = await root.reader.read(child.stdoutFd, 1 << 16);
        if (chunk.byteLength === 0) return wait(root, child.pid);
        output += text.decode(chunk, { stream: true });
      }
    })();
    const status = await Promise.race([ended, after(TIMEOUT_MS)]);
    ended.catch(() => undefined);
    if (status !== undefined) {
      result =
        status.kind === "exited" ? `exit ${status.code}` : `killed by ${"signal" in status ? status.signal : "?"}`;
    }
  } catch (error) {
    // A kernel that died is a result too.
    result = String(error);
    if (error instanceof KernelDiedError) result = `the kernel died: ${await machine.client.died}`;
  } finally {
    await Promise.race([shutdown(machine).catch(() => undefined), after(SHUTDOWN_MS)]);
    await machine.worker.terminate();
  }
  const outcome = result === "exit 0" ? "pass" : result === `exit ${SKIPPED}` ? "skipped" : "fail";
  return { name, outcome, result, ms: Math.round(performance.now() - started), output: output.slice(0, 20_000) };
}

async function runAll(queue: string[], machines: number): Promise<Result[]> {
  const results: Result[] = [];
  const worker = async (): Promise<void> => {
    for (let name = queue.shift(); name !== undefined; name = queue.shift()) results.push(await run(name));
  };
  await Promise.all(Array.from({ length: machines }, worker));
  return results;
}

const listed = (name: string): Outcome =>
  name in known.failures ? "fail" : name in known.skipped ? "skipped" : "pass";
const started = performance.now();
const results = new Map((await runAll([...tests], MACHINES)).map((result) => [result.name, result]));
const differ = (): Result[] =>
  [...results.values()].filter(({ name, outcome }) => !(name in known.unsteady) && outcome !== listed(name));
if (only === undefined) {
  // A machine that is busy with other tests can make one late: what differs is run again by itself.
  for (const result of await runAll(
    differ().map(({ name }) => name),
    1
  ))
    results.set(result.name, result);
}
fs.writeFileSync(RESULTS, `${JSON.stringify([...results.values()], null, 1)}\n`);

const count = (outcome: Outcome): number => [...results.values()].filter((result) => result.outcome === outcome).length;
const seconds = Math.round((performance.now() - started) / 1000);
const summary = `${count("pass")} of ${results.size} pass, ${count("skipped")} skip themselves, ${count("fail")} fail (${seconds} s)`;
if (only !== undefined) {
  for (const { name, outcome, result, ms, output } of results.values())
    console.log(`== ${name}: ${outcome} (${result}, ${ms} ms)\n${output}`);
  console.log(`liburing: ${summary} (only ${only}; nothing compared)`);
} else {
  const wrong = differ();
  for (const { name, outcome, result, output } of wrong)
    console.log(`${name}: ${outcome} (${result}), listed as ${listed(name)}\n${output.slice(0, 2000)}`);
  const gone = lists.flatMap((list) => Object.keys(list)).filter((name) => !all.includes(name));
  assert.deepEqual(gone, [], "liburing-failures.json lists tests there are not");
  assert.equal(wrong.length, 0, `${wrong.length} tests end otherwise than liburing-failures.json says`);
  console.log(`liburing: ${summary}`);
}
// A machine whose test hung may hold the process open.
process.exit(0);
