/**
 * The system call tests of the Linux Test Project on the kernel (tooling/elf/ltp.ts): each runs
 * as root, as LTP has it, in a machine of its own that has booted for it, so that no test finds
 * what another left. The root has Alpine's busybox, and LTP's lookup of the kernel's options
 * reads `ltp-kconfig`, which says what this kernel has.
 *
 * A test's exit code says how it went: 0 passed; 32 alone (`TCONF`), it does not apply here, by
 * its own judgment; anything else, it failed. The tests that fail and those that do not apply
 * are listed in ltp-failures.json, each under a reason. A test that ends otherwise than listed
 * fails this run, whichever way: a call that is implemented or mended takes its tests off the
 * list. The few under `unsteady` measure time and are run without being compared. What every
 * test printed and how it ended is written to target/ltp-results.json.
 *
 * `LTP=<regular expression>` runs only the tests whose name it matches, and compares nothing.
 * `LTP_SHARD=<n>/<of>` runs every `of`th test from the `n`th, and compares those.
 * `LTP_MACHINES=<n>` is how many run at a time.
 * `LTP_SECONDS=<n>` gives each test so long instead, and `LTP_SINGLE_FS_TYPE=<type>` has a test
 * that runs on every filesystem there is run on that one: to tell a slow test from one that hangs.
 *
 * Needs `pnpm build:elf-fixtures` and `pnpm build:ltp`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { LTP_BIN, NOT_BUILT, ltpHelpers, ltpTests } from "../../../tooling/elf/ltp.ts";
import type { LtpTest } from "../../../tooling/elf/ltp.ts";
import { alpineRoot, E2FS_PACKAGES } from "../../../tooling/elf/toolchain.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import type { RootEntry } from "./harness.ts";
import { asRoot, bootMachine, drain, installRoot, shutdown, spawn, wait } from "./harness.ts";

const LTPROOT = "/opt/ltp";
const BIN = `${LTPROOT}/testcases/bin`;
const SECONDS = process.env["LTP_SECONDS"] === undefined ? undefined : Number(process.env["LTP_SECONDS"]);
const ONE_FILESYSTEM = process.env["LTP_SINGLE_FS_TYPE"];
const ENV = [
  `PATH=/usr/bin:/bin:/usr/sbin:/sbin:${BIN}`,
  "HOME=/root",
  "TMPDIR=/tmp",
  `LTPROOT=${LTPROOT}`,
  `KCONFIG_PATH=${LTPROOT}/kconfig`,
  "LTP_COLORIZE_OUTPUT=n",
  // What a test wants on a device that LTP makes for it (a file on a loop device) is ext4; one that
  // asks for every filesystem there is runs on ext2, ext3, ext4 and a tmpfs.
  "LTP_DEV_FS_TYPE=ext4",
  // Tests that repeat something for a set time do it for a hundredth of that.
  "LTP_RUNTIME_MUL=0.01",
  ...(SECONDS === undefined ? [] : [`LTP_TIMEOUT_MUL=${SECONDS / 30}`]),
  ...(ONE_FILESYSTEM === undefined ? [] : [`LTP_SINGLE_FS_TYPE=${ONE_FILESYSTEM}`])
];
/** LTP gives a test 30 s by itself and kills it then; this is for one that LTP cannot kill. */
const TIMEOUT_MS = ((SECONDS ?? 30) + 10) * 1000;
/**
 * Tests that set a clock ten seconds back in a time namespace, which a clock that has not come
 * that far refuses, as on Linux. A machine's monotonic clock counts from the start of this
 * process, so only a test among the first, or one run by its name, comes too early.
 */
const SET_BACK: ReadonlySet<string> = new Set(["clock_gettime/clock_gettime03", "timerfd/timerfd04"]);
const SET_BACK_MS = 11_000;
const SHUTDOWN_MS = 5_000;
const TCONF = 32;
/** What `uname -r` says. */
const RELEASE = "6.12.0-nuriteo";
const RESULTS = fileURLToPath(new URL("../../../target/ltp-results.json", import.meta.url));
const only = process.env["LTP"];
const [shard = 1, shards = 1] = (process.env["LTP_SHARD"] ?? "1/1").split("/").map(Number);
const MACHINES = Number(process.env["LTP_MACHINES"] ?? Math.max(1, Math.min(5, os.availableParallelism() - 1)));

type Known = {
  /** Why the tests of a group fail or do not apply, by the group's name. */
  readonly reasons: Readonly<Record<string, string>>;
  /** The group of each test that fails, of each that does not apply, and of each that is not compared. */
  readonly failures: Readonly<Record<string, string>>;
  readonly notApplicable: Readonly<Record<string, string>>;
  readonly unsteady: Readonly<Record<string, string>>;
};
const known = JSON.parse(fs.readFileSync(new URL("./ltp-failures.json", import.meta.url), "utf8")) as Known;
for (const list of [known.failures, known.notApplicable, known.unsteady]) {
  for (const [name, reason] of Object.entries(list)) {
    assert.ok(reason in known.reasons, `${name} is listed under ${reason}, which has no description`);
  }
}

const all = ltpTests().filter(({ program }) => !NOT_BUILT.has(program));
const missing = all.filter(({ program }) => !fs.existsSync(path.join(LTP_BIN, program)));
assert.equal(missing.length, 0, `${missing.length} LTP programs are not built; run pnpm build:ltp`);
const tests = all.filter(({ name }, index) =>
  only === undefined ? index % shards === shard - 1 : new RegExp(only, "u").test(name)
);

const fixtures = requireElfFixtures();
const rv64 = await compileEmulator(fs.readFileSync(fixtures.emulator));
const helpers = ltpHelpers();
const dir = (at: string): RootEntry => ({ kind: "dir", path: at, mode: 0o755 });
const file = (at: string, bytes: Uint8Array, mode: number): RootEntry => ({ kind: "file", path: at, mode, bytes });
/** The users and groups LTP asks a system to have: `daemon` and `bin` besides those there are. */
const USERS = `root:x:0:0:root:/root:/bin/sh
daemon:x:1:1:daemon:/:/usr/sbin/nologin
bin:x:2:2:bin:/:/usr/sbin/nologin
user:x:1000:1000:user:/home/user:/bin/sh
nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin
`;
const GROUPS = `root:x:0:
daemon:x:1:
bin:x:2:
user:x:1000:
nogroup:x:65534:
`;
const base: readonly RootEntry[] = [
  ...alpineRoot(["musl", "busybox", "busybox-binsh", ...E2FS_PACKAGES, "e2fsprogs-extra"]),
  dir("opt"),
  dir("opt/ltp"),
  dir("opt/ltp/testcases"),
  dir("opt/ltp/testcases/bin"),
  file("etc/passwd", Buffer.from(USERS), 0o644),
  file("etc/group", Buffer.from(GROUPS), 0o644),
  file("opt/ltp/kconfig", fs.readFileSync(new URL("./ltp-kconfig", import.meta.url)), 0o644)
];

/** The `ip` that the tests of network namespaces run: that of busybox makes no tunnels. */
const IP = [
  ...alpineRoot(["libcap2", "libmnl", "zlib", "zstd-libs", "libelf", "musl-fts", "iproute2-minimal", "net-tools"]),
  // Where `ip netns` keeps its namespaces.
  dir("var"),
  dir("var/run"),
  // The drivers a test that is a script looks for, which are in the kernel.
  dir("lib/modules"),
  dir(`lib/modules/${RELEASE}`),
  file(`lib/modules/${RELEASE}/modules.dep`, new Uint8Array(), 0o644),
  file(
    `lib/modules/${RELEASE}/modules.builtin`,
    new TextEncoder().encode("kernel/drivers/net/dummy.ko\nkernel/drivers/net/veth.ko\n"),
    0o644
  )
];

type Outcome = "pass" | "not applicable" | "fail";
type Result = {
  readonly name: string;
  readonly outcome: Outcome;
  readonly result: string;
  readonly ms: number;
  readonly output: string;
};

const after = (ms: number): Promise<undefined> => new Promise((resolve) => setTimeout(resolve, ms, undefined));

async function run(test: LtpTest): Promise<Result> {
  if (SET_BACK.has(test.name)) await after(Math.max(0, SET_BACK_MS - performance.now()));
  // Two terminals: the tests that open one want a second.
  const machine = await bootMachine(undefined, [], { rv64 }, 2);
  let output = "";
  let result = "timeout";
  let started = performance.now();
  try {
    const root = await asRoot(machine);
    const directories = [test.name.split("/")[0] ?? "", ...(test.program.endsWith(".sh") ? ["lib"] : [])];
    const programs = [test.program, ...directories.flatMap((directory) => helpers.get(directory) ?? [])];
    await installRoot(root.shell, [
      ...base,
      ...(test.name.startsWith("netns/") ? IP : []),
      ...programs.map((name) => file(`${BIN.slice(1)}/${name}`, fs.readFileSync(path.join(LTP_BIN, name)), 0o755))
    ]);
    const links = await spawn(root, ["/bin/busybox", "--install", "-s"], { path: "/bin/busybox" });
    await drain(root, links.stdoutFd);
    assert.deepEqual(await wait(root, links.pid), { kind: "exited", code: 0 }, "busybox --install");
    await root.shell.chdir("/tmp");
    started = performance.now();
    const child = await spawn(root, [test.program, ...test.args], { path: `${BIN}/${test.program}`, env: ENV });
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
  } finally {
    await Promise.race([shutdown(machine).catch(() => undefined), after(SHUTDOWN_MS)]);
    await machine.worker.terminate();
  }
  const outcome = result === "exit 0" ? "pass" : result === `exit ${TCONF}` ? "not applicable" : "fail";
  return { name: test.name, outcome, result, ms: Math.round(performance.now() - started), output };
}

async function runAll(queue: LtpTest[], machines: number): Promise<Result[]> {
  const results: Result[] = [];
  const total = queue.length;
  const worker = async (): Promise<void> => {
    for (let test = queue.shift(); test !== undefined; test = queue.shift()) {
      results.push(await run(test));
      if (results.length % 100 === 0) console.log(`  ${results.length} of ${total}`);
    }
  };
  await Promise.all(Array.from({ length: machines }, worker));
  return results;
}

const listed = (name: string): Outcome =>
  name in known.failures ? "fail" : name in known.notApplicable ? "not applicable" : "pass";
const started = performance.now();
const results = new Map((await runAll([...tests], MACHINES)).map((result) => [result.name, result]));
const differ = (): Result[] =>
  [...results.values()].filter(({ name, outcome }) => !(name in known.unsteady) && outcome !== listed(name));
if (only === undefined) {
  // A machine that is busy with other tests can make one late: what differs is run again by itself.
  const again = new Set(differ().map(({ name }) => name));
  for (const result of await runAll(
    tests.filter(({ name }) => again.has(name)),
    1
  )) {
    results.set(result.name, result);
  }
}
fs.writeFileSync(RESULTS, `${JSON.stringify([...results.values()], null, 1)}\n`);

const count = (outcome: Outcome): number => [...results.values()].filter((result) => result.outcome === outcome).length;
const seconds = Math.round((performance.now() - started) / 1000);
const summary = `${count("pass")} of ${results.size} pass, ${count("not applicable")} do not apply, ${count("fail")} fail (${seconds} s)`;
if (only !== undefined) {
  for (const { name, outcome, result, ms, output } of results.values()) {
    console.log(`== ${name}: ${outcome} (${result}, ${ms} ms)\n${output}`);
  }
  console.log(`LTP: ${summary} (only ${only}; nothing compared)`);
} else {
  const wrong = differ();
  for (const { name, outcome, result, output } of wrong) {
    console.log(`${name}: ${outcome} (${result}), listed as ${listed(name)}\n${output.slice(0, 3000)}`);
  }
  const names = new Set(all.map(({ name }) => name));
  const gone = [known.failures, known.notApplicable, known.unsteady]
    .flatMap((list) => Object.keys(list))
    .filter((name) => !names.has(name));
  const groups = new Map<string, number>();
  for (const { name, outcome } of results.values()) {
    const reason = outcome === "fail" ? known.failures[name] : undefined;
    if (reason !== undefined) groups.set(reason, (groups.get(reason) ?? 0) + 1);
  }
  for (const [reason, size] of [...groups].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(size).padStart(3)} fail: ${known.reasons[reason]}`);
  }
  assert.deepEqual(gone, [], "ltp-failures.json lists tests there are not");
  assert.equal(wrong.length, 0, `${wrong.length} tests end otherwise than ltp-failures.json says`);
  console.log(`LTP: ${summary}, for ${groups.size} known reasons`);
}
// A machine whose test hung may hold the process open.
process.exit(0);
