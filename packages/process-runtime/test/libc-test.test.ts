/**
 * libc-test, the suite musl is held to, on the kernel: every program of its `functional`,
 * `regression` and `math` directories, built for riscv64 Linux (tooling/elf/libc-test.ts), run
 * by a user in a root that has a shell and `echo` (Alpine's busybox). A test passes when it
 * exits 0.
 *
 * The tests that fail are listed, each under a reason, in libc-test-failures.json. A test that
 * fails without being listed fails this run, and so does a listed one that passes: the list is
 * what is known, no more and no less. What every test printed and how it ended is written to
 * target/libc-test-results.json.
 *
 * `LIBC_TEST=<part of a name>` runs only the tests whose name has it, and compares nothing.
 *
 * Needs `pnpm build:elf-fixtures` and `pnpm build:libc-test`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { libcTests } from "../../../tooling/elf/libc-test.ts";
import { alpineRoot } from "../../../tooling/elf/toolchain.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import { asRoot, bootMachine, drain, installRoot, procPids, shutdown, spawn, wait } from "./harness.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;
const DIR = "/home/user/libc-test";
const ENV = ["PATH=/usr/bin:/bin", "HOME=/home/user", "TMPDIR=/tmp"];
/** libc-test's own runner gives a test 5 s on the machine it was built for. */
const TIMEOUT_MS = 30_000;
const SIGKILL = 9;
const RESULTS = fileURLToPath(new URL("../../../target/libc-test-results.json", import.meta.url));
const only = process.env["LIBC_TEST"];

type Known = {
  /** Why the tests of a group fail, by the group's name. */
  readonly reasons: Readonly<Record<string, string>>;
  /** The group of each test that fails. */
  readonly failures: Readonly<Record<string, string>>;
};
const known = JSON.parse(fs.readFileSync(new URL("./libc-test-failures.json", import.meta.url), "utf8")) as Known;
for (const [name, reason] of Object.entries(known.failures)) {
  assert.ok(reason in known.reasons, `${name} is listed under ${reason}, which has no description`);
}

const tests = libcTests().filter(({ name }) => only === undefined || name.includes(only));
const missing = tests.filter(({ file }) => !fs.existsSync(file));
assert.equal(missing.length, 0, `${missing.length} libc-test programs are not built; run pnpm build:libc-test`);

const fixtures = requireElfFixtures();
const rv64 = await compileEmulator(fs.readFileSync(fixtures.emulator));
const machine = await bootMachine(undefined, [], { rv64 });
const { shell } = machine;
type Result = { readonly name: string; readonly result: string; readonly ms: number; readonly output: string };
const results: Result[] = [];

try {
  const root = await asRoot(machine);
  await installRoot(root.shell, alpineRoot(["musl", "busybox", "busybox-binsh"]));
  const links = await spawn(root, ["/bin/busybox", "--install", "-s"], { path: "/bin/busybox" });
  await drain(root, links.stdoutFd);
  assert.deepEqual(await wait(root, links.pid), { kind: "exited", code: 0 }, "busybox --install");

  await shell.mkdirat(AT.AT_FDCWD, DIR, 0o755);
  await shell.chdir(DIR);
  const program = `${DIR}/test`;
  for (const test of tests) {
    const fd = await shell.openat(AT.AT_FDCWD, program, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o755);
    for (let rest = new Uint8Array(fs.readFileSync(test.file)); rest.byteLength > 0;) {
      rest = rest.subarray(await shell.write(fd, rest.subarray(0, 1 << 19)));
    }
    await shell.close(fd);
    const started = performance.now();
    const child = await spawn(machine, [program], { path: program, env: ENV });
    let late = false;
    // A test that hangs is killed with whatever it started, so that its output ends.
    const timer = setTimeout(() => {
      late = true;
      void procPids(machine).then(async (pids) => {
        for (const pid of pids) if (pid > root.shellPid) await shell.kill(pid, SIGKILL).catch(() => undefined);
      });
    }, TIMEOUT_MS);
    const output = await drain(machine, child.stdoutFd);
    const status = await wait(machine, child.pid);
    clearTimeout(timer);
    await shell.close(child.stdoutFd);
    const result = late
      ? "timeout"
      : status.kind === "exited"
        ? status.code === 0
          ? "pass"
          : `exit ${status.code}`
        : `${status.kind} ${"signal" in status ? status.signal : ""}`.trim();
    results.push({ name: test.name, result, ms: Math.round(performance.now() - started), output });
  }
} finally {
  await shutdown(machine);
}

fs.writeFileSync(RESULTS, `${JSON.stringify(results, null, 1)}\n`);
const failed = results.filter(({ result }) => result !== "pass");
const passed = results.length - failed.length;
if (only !== undefined) {
  for (const { name, result, output } of results)
    console.log(`${result === "pass" ? "ok  " : "FAIL"} ${name} (${result})\n${output}`);
  console.log(`libc-test: ${passed} of ${results.length} pass (only ${JSON.stringify(only)}; nothing compared)`);
} else {
  const unlisted = failed.filter(({ name }) => !(name in known.failures));
  const stale = Object.keys(known.failures).filter((name) => !failed.some((result) => result.name === name));
  for (const { name, result, output } of unlisted) console.log(`FAIL ${name} (${result})\n${output.slice(0, 2000)}`);
  for (const name of stale) console.log(`passes now, or is gone: ${name} (listed under ${known.failures[name]})`);
  const groups = new Map<string, number>();
  for (const reason of Object.values(known.failures)) groups.set(reason, (groups.get(reason) ?? 0) + 1);
  for (const [reason, count] of groups) console.log(`  ${String(count).padStart(3)} fail: ${known.reasons[reason]}`);
  assert.equal(unlisted.length, 0, `${unlisted.length} tests fail that libc-test-failures.json does not list`);
  assert.equal(stale.length, 0, `${stale.length} tests listed in libc-test-failures.json do not fail`);
  console.log(`libc-test: ${passed} of ${results.length} pass; ${failed.length} fail for ${groups.size} known reasons`);
}
