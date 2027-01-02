/**
 * gVisor's system call tests on the kernel (tooling/elf/gvisor.ts). Each program runs as root in
 * a machine of its own and holds many cases, written with googletest: a case passes, fails or
 * skips itself. A case that ends the program, hangs it or kills the kernel is a failure too, and
 * the cases after it run in a new machine. One that only fails is run once more by itself.
 *
 * The cases that do not pass are listed in gvisor-failures.json, each under a reason, by
 * `<program>:<suite>.<case>`, where a `*` stands for anything. A case that ends otherwise than
 * listed fails this run, whichever way: a call that is mended takes its cases off the list. The
 * few under `unsteady` are run without being compared. What every case printed when it did not
 * pass is written to target/gvisor-results.json.
 *
 * `GVISOR=<regular expression>` runs only the programs whose name it matches, `GVISOR_CASES=<filter>`
 * of those the cases that googletest's filter selects; either compares nothing.
 * `GVISOR_MACHINES=<n>` is how many run at a time.
 *
 * Needs `pnpm build:elf-fixtures` and `pnpm build:gvisor`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { GVISOR_BIN, GVISOR_SCRIPT, NOT_BUILT, gvisorHelpers, gvisorTests } from "../../../tooling/elf/gvisor.ts";
import { alpineRoot } from "../../../tooling/elf/toolchain.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import type { Machine, RootEntry } from "./harness.ts";
import { asRoot, bootMachine, drain, installRoot, shutdown, spawn, wait } from "./harness.ts";

/** How long a case may take before it counts as hung, and its program is given up. */
const CASE_MS = Number(process.env["GVISOR_CASE_MS"] ?? 60_000);
const SHUTDOWN_MS = 5_000;
/** How often the cases of one program are started again after one that ended it. */
const RESTARTS = 60;
const RLIMIT_NOFILE = 7;
const AT_FDCWD = -100;
const RUNFILES = "runfiles/_main/test/syscalls/linux";
const FLAGS = "/tmp/flags";
/** Is there while googletest runs: a case that ends its program on purpose removes it. */
const RUNNING = "/tmp/running";
const ENV = [
  "PATH=/usr/bin:/bin:/usr/sbin:/sbin",
  "HOME=/root",
  "TEST_TMPDIR=/tmp",
  "TEST_SRCDIR=/runfiles",
  "GTEST_COLOR=no",
  `TEST_PREMATURE_EXIT_FILE=${RUNNING}`,
  // What gVisor's runner says of the processor when it runs the tests on Linux itself.
  "GVISOR_PLATFORM_SUPPORT=32BIT:FALSE ALIGNMENT_CHECK:FALSE MULTIPROCESS:TRUE INT3:FALSE VSYSCALL:FALSE POINTER_AUTH:FALSE"
];
const RESULTS = fileURLToPath(new URL("../../../target/gvisor-results.json", import.meta.url));
const only = process.env["GVISOR"];
const filter = process.env["GVISOR_CASES"];
const chosen = only !== undefined || filter !== undefined;
const MACHINES = Number(process.env["GVISOR_MACHINES"] ?? Math.max(1, Math.min(5, os.availableParallelism() - 1)));

type Known = {
  /** Why the cases of a group fail or skip, by the group's name. */
  readonly reasons: Readonly<Record<string, string>>;
  /** The group of the cases that fail, of those that skip, and of those that are not compared. */
  readonly failures: Readonly<Record<string, string>>;
  readonly notApplicable: Readonly<Record<string, string>>;
  readonly unsteady: Readonly<Record<string, string>>;
};
const known = JSON.parse(fs.readFileSync(new URL("./gvisor-failures.json", import.meta.url), "utf8")) as Known;

/** The entry of a list that names a case: by its whole name, or by a pattern. */
function lookup(entries: Readonly<Record<string, string>>): (name: string) => string | undefined {
  const patterns: { readonly key: string; readonly pattern: RegExp }[] = [];
  for (const [key, reason] of Object.entries(entries)) {
    assert.ok(reason in known.reasons, `${key} is listed under ${reason}, which has no description`);
    if (!key.includes("*")) continue;
    const parts = key.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&"));
    patterns.push({ key, pattern: new RegExp(`^${parts.join(".*")}$`, "u") });
  }
  return (name) => (name in entries ? name : patterns.find(({ pattern }) => pattern.test(name))?.key);
}
const failing = lookup(known.failures);
const skipping = lookup(known.notApplicable);
const unsteady = lookup(known.unsteady);

const all = gvisorTests().filter((name) => !NOT_BUILT.has(name));
const missing = all.filter((name) => !fs.existsSync(path.join(GVISOR_BIN, name)));
assert.deepEqual(missing, [], "gVisor's tests are not built; run pnpm build:gvisor");
const tests = all.filter((name) => only === undefined || new RegExp(only, "u").test(name));

const rv64 = await compileEmulator(fs.readFileSync(requireElfFixtures().emulator));
const dir = (at: string, mode = 0o755): RootEntry => ({ kind: "dir", path: at, mode });
const file = (at: string, bytes: Uint8Array, mode: number): RootEntry => ({ kind: "file", path: at, mode, bytes });
const parents = RUNFILES.split("/").map((_, index, parts) => dir(parts.slice(0, index + 1).join("/")));
const base: readonly RootEntry[] = [
  ...alpineRoot(["musl", "busybox", "busybox-binsh", "ncurses-terminfo-base", "libncursesw", "readline", "bash"]),
  file("etc/passwd", Buffer.from("root:x:0:0:root:/root:/bin/sh\nnobody:x:65534:65534:nobody:/:/bin/false\n"), 0o644),
  file("etc/group", Buffer.from("root:x:0:\nnogroup:x:65534:\n"), 0o644),
  ...parents
];
/** The programs that only some tests execute, by the test. */
const HELPERS: Readonly<Record<string, readonly string[]>> = {
  exec_test: gvisorHelpers(),
  priority_test: ["priority_execve"],
  sigaltstack_test: ["sigaltstack_check"]
};

type Outcome = "pass" | "skipped" | "fail";
type Result = {
  readonly name: string;
  readonly outcome: Outcome;
  readonly result: string;
  readonly ms: number;
  readonly output: string;
};

const after = (ms: number): Promise<undefined> => new Promise((resolve) => setTimeout(resolve, ms, undefined));

/** Makes `machine` ready for `program`: its files, and busybox under its names. */
async function prepare(machine: Machine, program: string): Promise<Machine> {
  const root = await asRoot(machine);
  const helpers = HELPERS[program] ?? [];
  await installRoot(root.shell, [
    ...base,
    file(`${RUNFILES}/exit_script`, fs.readFileSync(GVISOR_SCRIPT), 0o755),
    ...[program, ...helpers].map((name) =>
      file(`${RUNFILES}/${name}`, fs.readFileSync(path.join(GVISOR_BIN, name)), 0o755)
    )
  ]);
  const links = await spawn(root, ["/bin/busybox", "--install", "-s"], { path: "/bin/busybox" });
  await drain(root, links.stdoutFd);
  assert.deepEqual(await wait(root, links.pid), { kind: "exited", code: 0 }, "busybox --install");
  // Linux takes set-user-ID bits from a /tmp that is of the root file system, as its tests expect.
  const remount = ["/bin/busybox", "mount", "-o", "remount,suid,dev,exec", "/tmp"];
  const mounted = await spawn(root, remount, { path: "/bin/busybox" });
  await drain(root, mounted.stdoutFd);
  assert.deepEqual(await wait(root, mounted.pid), { kind: "exited", code: 0 }, "remounting /tmp");
  await root.shell.chdir("/tmp");
  // As many descriptors as a container has where gVisor runs its tests: one opens 66000.
  await root.shell.prlimit64(0, RLIMIT_NOFILE, { rlim_cur: 1n << 20n, rlim_max: 1n << 20n });
  return root;
}

/** Runs `job` in a machine with `program` in it, and ends the machine whatever happens. */
async function withMachine<T>(program: string, job: (machine: Machine) => Promise<T>): Promise<T> {
  const machine = await bootMachine(undefined, [], { rv64 }, 2);
  try {
    const root = await Promise.race([prepare(machine, program), after(CASE_MS)]);
    if (root === undefined) throw new Error("the machine was not ready in time");
    return await job(root);
  } finally {
    await Promise.race([shutdown(machine).catch(() => undefined), after(SHUTDOWN_MS)]);
    await machine.worker.terminate();
  }
}

/** Runs the program with `flags` and gives each piece of output to `seen`; resolves to how it ended. */
async function execute(
  root: Machine,
  program: string,
  flags: readonly string[],
  seen: (text: string) => void
): Promise<string> {
  await installRoot(root.shell, [file(FLAGS.slice(1), Buffer.from(`${flags.join("\n")}\n`), 0o644)]);
  const argv = [`/${RUNFILES}/${program}`, `--gtest_flagfile=${FLAGS}`];
  const child = await spawn(root, argv, { path: argv[0] ?? "", env: ENV });
  const text = new TextDecoder();
  let last = performance.now();
  const ended = (async () => {
    for (;;) {
      const chunk = await root.reader.read(child.stdoutFd, 1 << 16);
      if (chunk.byteLength === 0) break;
      last = performance.now();
      seen(text.decode(chunk, { stream: true }));
    }
    const status = await wait(root, child.pid);
    return status.kind === "exited"
      ? `exit ${status.code}`
      : `killed by ${"signal" in status ? status.signal : status.kind}`;
  })();
  ended.catch(() => undefined);
  const died = root.client.died.then((why) => `the kernel died: ${String(why)}`);
  for (;;) {
    const how = await Promise.race([ended, died, after(1_000)]);
    if (how !== undefined) return how;
    if (performance.now() - last > CASE_MS) return "hung";
  }
}

/** The names of a program's cases that `GVISOR_CASES` selects, as googletest lists them. */
async function casesOf(root: Machine, program: string): Promise<string[]> {
  let listing = "";
  const flags = ["--gtest_list_tests", `--gtest_filter=${filter ?? "*"}`];
  const how = await execute(root, program, flags, (text) => (listing += text));
  if (how !== "exit 0") throw new Error(`${program} does not list its cases: ${how}\n${listing.slice(0, 2000)}`);
  const cases: string[] = [];
  let suite = "";
  for (const line of listing.split("\n")) {
    const name = line.replace(/\s+#.*$/u, "");
    if (/^\S+\.$/u.test(name)) suite = name;
    else if (/^ {2}\S/u.test(name)) cases.push(`${suite}${name.trim()}`);
  }
  return cases.filter((name) => !/(^|[./])DISABLED_/u.test(name));
}

async function run(program: string): Promise<Result[]> {
  const results = new Map<string, Result>();
  let rest: string[] | undefined;
  const add = (name: string, outcome: Outcome, result: string, ms: number, output: string): void => {
    const kept = outcome === "pass" ? "" : output.slice(0, 6_000);
    results.set(name, { name: `${program}:${name}`, outcome, result, ms: Math.round(ms), output: kept });
  };
  for (let round = 0; round <= RESTARTS && (rest === undefined || rest.length > 0); round++) {
    let [current, started, pending, output]: [string | undefined, number, string, string] = [undefined, 0, "", ""];
    const seen = (text: string): void => {
      pending += text;
      for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        const begun = /\[ RUN {6}\] (\S+)$/u.exec(line)?.[1];
        const over = /\[ {7}(OK) \] |\[ {2}(FAILED) {2}\] |\[ {2}(SKIPPED) \] /u.exec(line);
        if (begun !== undefined) [current, started, output] = [begun, performance.now(), ""];
        else if (over !== null && current !== undefined && line.slice(over.index + 13).startsWith(current)) {
          const outcome = over[1] !== undefined ? "pass" : over[3] !== undefined ? "skipped" : "fail";
          add(current, outcome, outcome, performance.now() - started, output);
          current = undefined;
        } else if (current !== undefined && output.length < 6_000) output += `${line}\n`;
      }
    };
    let how: string;
    try {
      how = await withMachine(program, async (root) => {
        rest ??= await casesOf(root, program);
        if (rest.length === 0) return "exit 0";
        const ended = await execute(root, program, [`--gtest_filter=${rest.join(":")}`], seen);
        if (ended !== "exit 0" || current === undefined) return ended;
        const left = await root.shell.faccessat(AT_FDCWD, RUNNING, 0).then(
          () => true,
          () => false
        );
        return left ? "exit 0 in the middle" : ended;
      });
    } catch (error) {
      how = String(error);
    }
    if (rest === undefined) {
      add("*", "fail", how, 0, "");
      break;
    }
    // What was running when the program ended is what ended it.
    const meant = how === "exit 0";
    if (current !== undefined)
      add(current, meant ? "pass" : "fail", how, performance.now() - started, output + pending);
    const left: string[] = rest.filter((name) => !results.has(name));
    if (left.length === rest.length) {
      for (const name of left) add(name, "fail", `not run: ${how}`, 0, pending);
      break;
    }
    rest = left;
  }
  for (const name of rest ?? []) if (!results.has(name)) add(name, "fail", "not run", 0, "");
  const failed = [...results].filter(([, { outcome, result }]) => outcome === "fail" && result === "fail");
  if (failed.length > 0 && results.size > 1) await alone(program, failed, results);
  return [...results.values()];
}

/**
 * Runs cases that failed once more, each in a process of its own: a case that fails may leave a
 * child, an alarm or a signal behind that the next ones of its process then trip over. One that
 * passes now has passed, and is counted as one that did so `alone`.
 */
async function alone(
  program: string,
  failed: readonly [string, Result][],
  results: Map<string, Result>
): Promise<void> {
  const left = [...failed];
  while (left.length > 0) {
    try {
      await withMachine(program, async (root) => {
        for (let next = left.shift(); next !== undefined; next = left.shift()) {
          const [name, before] = next;
          const began = performance.now();
          let output = "";
          const how = await execute(root, program, [`--gtest_filter=${name}`], (text) => (output += text));
          const ms = Math.round(performance.now() - began);
          if (how === "exit 0" && output.includes("[       OK ]"))
            results.set(name, { name: before.name, outcome: "pass", result: "alone", ms, output: "" });
          // What hangs or kills the kernel leaves no machine for the others.
          if (how === "hung" || how.startsWith("the kernel died")) return;
        }
      });
    } catch (error) {
      console.log(`${program}: cases run alone: ${String(error)}`);
      return;
    }
  }
}

async function runAll(queue: string[], machines: number): Promise<Result[]> {
  const results: Result[] = [];
  const total = queue.length;
  let done = 0;
  const worker = async (): Promise<void> => {
    for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
      const began = performance.now();
      const ran = await run(name);
      results.push(...ran);
      const seconds = Math.round((performance.now() - began) / 1000);
      const hung = ran.filter(({ result }) => result === "hung").map(({ name }) => name);
      if (seconds > 120 || hung.length > 0) console.log(`  ${name}: ${seconds} s; hung: ${hung.join(" ") || "none"}`);
      // What is known so far is there when the run is given up.
      fs.writeFileSync(RESULTS, `${JSON.stringify(results, null, 1)}\n`);
      if (++done % 50 === 0) console.log(`  ${done} of ${total}`);
    }
  };
  await Promise.all(Array.from({ length: machines }, worker));
  return results;
}

const listed = (name: string): Outcome =>
  failing(name) !== undefined ? "fail" : skipping(name) !== undefined ? "skipped" : "pass";
const started = performance.now();
const results = new Map((await runAll([...tests], MACHINES)).map((result) => [result.name, result]));
const differ = (): Result[] =>
  [...results.values()].filter(({ name, outcome }) => unsteady(name) === undefined && outcome !== listed(name));
if (!chosen) {
  // A machine that is busy with other tests can make one late: a program with a case that differs is run again by itself.
  const again = new Set(differ().map(({ name }) => name.split(":")[0] ?? ""));
  for (const result of await runAll([...again], 1)) results.set(result.name, result);
}
fs.writeFileSync(RESULTS, `${JSON.stringify([...results.values()], null, 1)}\n`);

const lone = [...results.values()].filter(({ result }) => result === "alone").length;
const count = (outcome: Outcome): number => [...results.values()].filter((result) => result.outcome === outcome).length;
const seconds = Math.round((performance.now() - started) / 1000);
const summary = `${count("pass")} of ${results.size} cases of ${tests.length} programs pass (${lone} only alone), ${count("skipped")} skip themselves, ${count("fail")} fail (${seconds} s)`;
if (chosen) {
  for (const { name, outcome, result, ms, output } of results.values()) {
    if (outcome === "pass") continue;
    console.log(`== ${name}: ${outcome} (${result}, ${ms} ms)\n${output}`);
  }
  console.log(`gVisor: ${summary} (only ${only ?? "*"} ${filter ?? ""}; nothing compared)`);
} else {
  const wrong = differ();
  for (const { name, outcome, result, output } of wrong)
    console.log(`${name}: ${outcome} (${result}), listed as ${listed(name)}\n${output.slice(0, 1500)}`);
  const used = new Set([...results.keys()].flatMap((name) => [failing(name), skipping(name), unsteady(name)]));
  const gone = [known.failures, known.notApplicable, known.unsteady]
    .flatMap((entries) => Object.keys(entries))
    .filter((key) => !used.has(key));
  const groups = new Map<string, number>();
  for (const { name, outcome } of results.values()) {
    const reason = outcome === "fail" ? known.failures[failing(name) ?? ""] : undefined;
    if (reason !== undefined) groups.set(reason, (groups.get(reason) ?? 0) + 1);
  }
  for (const [reason, size] of [...groups].sort((a, b) => b[1] - a[1]))
    console.log(`  ${String(size).padStart(4)} fail: ${known.reasons[reason]}`);
  assert.deepEqual(gone, [], "gvisor-failures.json lists cases there are not");
  assert.equal(wrong.length, 0, `${wrong.length} cases end otherwise than gvisor-failures.json says`);
  console.log(`gVisor: ${summary}, for ${groups.size} known reasons`);
}
// A machine whose test hung may hold the process open.
process.exit(0);
