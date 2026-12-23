/**
 * Runs every conformance case on the kernel and compares with the recorded reference (dash and GNU
 * tools; see generate.ts). Stdout and exit status must match exactly, stderr by class or exactly.
 *
 *   node packages/process-runtime/test/conformance/run.ts [group...] [--filter TEXT] [--verbose]
 */
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import type { AsyncSys } from "../../../protocol/src/sys/index.ts";
import { waitStatus } from "../../../protocol/src/sys/index.ts";
import { bootMachine, hostProcess, shutdown, withTimeout } from "../harness.ts";
import type { HostProcess } from "../harness.ts";
import { caseHash, caseId, caseStdin, expectedStdout, loadGroups, readExpected } from "./cases.ts";
import type { Case, Expected } from "./cases.ts";
import { CASE_ROOT, ENV, HOME, MTIME, TREE } from "./tree.ts";

const { at: AT, open: O, signal: SIG } = SYSCALL_FLAGS;
const IO = "/tmp/io";
const TIMEOUT_MS = 20_000;
const LANES = Number(process.env["CONFORMANCE_LANES"] ?? "4");
const ALL_SIGNALS = ((1n << 64n) - 1n) & ~(1n << BigInt(SIG.SIGKILL - 1)) & ~(1n << BigInt(SIG.SIGSTOP - 1));

const args = process.argv.slice(2);
const verbose = args.includes("--verbose");
const filterAt = args.indexOf("--filter");
const filter = filterAt === -1 ? undefined : args[filterAt + 1];
const only = args.filter((arg, index) => !arg.startsWith("--") && (filterAt === -1 || index !== filterAt + 1));

const encoder = new TextEncoder();

async function writeFile(sys: AsyncSys, file: string, data: string | Uint8Array, mode = 0o644): Promise<void> {
  const fd = await sys.openat(AT.AT_FDCWD, file, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, mode);
  let rest = typeof data === "string" ? encoder.encode(data) : data;
  while (rest.byteLength > 0) rest = rest.subarray(await sys.write(fd, rest));
  await sys.close(fd);
}

async function readFile(sys: AsyncSys, file: string): Promise<Buffer> {
  const fd = await sys.openat(AT.AT_FDCWD, file, O.O_RDONLY | O.O_CLOEXEC, 0);
  const parts: Buffer[] = [];
  for (let chunk = await sys.read(fd, 65_536); chunk.byteLength > 0; chunk = await sys.read(fd, 65_536))
    parts.push(Buffer.from(chunk));
  await sys.close(fd);
  return Buffer.concat(parts);
}

async function materialize(sys: AsyncSys, root: string): Promise<void> {
  const time = (seconds: number) => ({ tv_sec: seconds, tv_nsec: 0 });
  await sys.mkdirat(AT.AT_FDCWD, root, 0o755);
  for (const entry of TREE) {
    const target = `${root}/${entry.path}`;
    if (entry.kind === "dir") await sys.mkdirat(AT.AT_FDCWD, target, 0o755);
    else if (entry.kind === "file") await writeFile(sys, target, entry.data);
    else await sys.symlinkat(entry.target, AT.AT_FDCWD, target);
  }
  const dirs = TREE.filter((entry) => entry.kind === "dir").sort((a, b) => b.path.length - a.path.length);
  for (const entry of [...TREE.filter((entry) => entry.kind !== "dir"), ...dirs]) {
    const target = `${root}/${entry.path}`;
    if (entry.kind === "symlink") {
      await sys.utimensat(AT.AT_FDCWD, target, [time(MTIME), time(MTIME)], AT.AT_SYMLINK_NOFOLLOW);
      continue;
    }
    const mtime = entry.mtime ?? MTIME;
    await sys.utimensat(AT.AT_FDCWD, target, [time(mtime), time(mtime)], 0);
    await sys.fchmodat(AT.AT_FDCWD, target, entry.mode ?? (entry.kind === "dir" ? 0o755 : 0o644));
  }
  await sys.utimensat(AT.AT_FDCWD, root, [time(MTIME), time(MTIME)], 0);
}

type Outcome = { readonly stdout: Buffer; readonly stderr: string; readonly status: number };

async function runCase(lane: HostProcess, id: string, entry: Case): Promise<Outcome> {
  const { sys, reader } = lane;
  const dir = `${CASE_ROOT}/${id}`;
  await materialize(sys, dir);
  const input = `${IO}/${id}.in`;
  await writeFile(sys, input, caseStdin(entry));
  const shell = entry.shell ?? "sh";
  // A tty case's stdin is a fresh pty's slave and its session's controlling terminal, as under script(1).
  const master =
    entry.tty === true ? await sys.openat(AT.AT_FDCWD, "/dev/ptmx", O.O_RDWR | O.O_NOCTTY | O.O_CLOEXEC, 0) : undefined;
  let stdin = input;
  if (master !== undefined) {
    await sys.ioctl(master, "TIOCSPTLCK", new Uint8Array(4));
    stdin = `/dev/pts/${new DataView((await sys.ioctl(master, "TIOCGPTN")).buffer).getInt32(0, true)}`;
  }
  const pid = await sys.nuriteo_spawn(AT.AT_FDCWD, `/bin/${shell}`, {
    argv: [shell, "-c", entry.script],
    envp: Object.entries(ENV).map(([name, value]) => `${name}=${value}`),
    ...(master === undefined ? { pgroup: 0 } : { setsid: true }),
    sigdefault: ALL_SIGNALS,
    actions: [
      master === undefined
        ? { kind: "open", fd: 0, path: stdin, flags: O.O_RDONLY, mode: 0 }
        : { kind: "open", fd: 0, path: stdin, flags: O.O_RDWR, mode: 0 },
      { kind: "open", fd: 1, path: `${IO}/${id}.out`, flags: O.O_WRONLY | O.O_CREAT | O.O_TRUNC, mode: 0o644 },
      { kind: "open", fd: 2, path: `${IO}/${id}.err`, flags: O.O_WRONLY | O.O_CREAT | O.O_TRUNC, mode: 0o644 },
      { kind: "chdir", path: dir }
    ]
  });
  let wstatus: number | null;
  const waiting = reader.wait4(pid, 0);
  try {
    ({ wstatus } = await withTimeout(waiting, TIMEOUT_MS, `case ${id}`));
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes(id)) throw error;
    // The wait that timed out still reaps the case once it is killed.
    await sys.kill(-pid, SIG.SIGKILL);
    await waiting;
    return { stdout: Buffer.from("<timeout>"), stderr: "<timeout>", status: -1 };
  } finally {
    try {
      await sys.kill(-pid, SIG.SIGKILL);
    } catch (error) {
      if (!(error instanceof SyscallError)) throw error;
    }
    if (master !== undefined) await sys.close(master);
  }
  if (wstatus === null) throw new Error(`wait4 ${pid} returned no status`);
  const status = waitStatus(wstatus);
  return {
    stdout: await readFile(sys, `${IO}/${id}.out`),
    stderr: (await readFile(sys, `${IO}/${id}.err`)).toString("utf8"),
    status: status.kind === "exited" ? status.code : status.kind === "signaled" ? 128 + status.signal : -2
  };
}

/** Why `got` differs from `expected`, or undefined when it does not. */
function difference(entry: Case, expected: Expected, got: Outcome): string | undefined {
  const reasons: string[] = [];
  const stdout = expectedStdout(expected);
  if (!stdout.equals(got.stdout))
    reasons.push(
      `stdout\n    want ${JSON.stringify(stdout.toString("latin1"))}\n    got  ${JSON.stringify(got.stdout.toString("latin1"))}`
    );
  if (expected.status !== got.status) reasons.push(`status want ${expected.status} got ${got.status}`);
  if (entry.stderr === "exact" ? expected.stderr !== got.stderr : (expected.stderr === "") !== (got.stderr === "")) {
    reasons.push(`stderr\n    want ${JSON.stringify(expected.stderr)}\n    got  ${JSON.stringify(got.stderr)}`);
  }
  return reasons.length === 0 ? undefined : reasons.join("\n  ");
}

const groups = await loadGroups(only);
const machine = await bootMachine();
await machine.shell.mkdirat(AT.AT_FDCWD, CASE_ROOT, 0o755);
await machine.shell.mkdirat(AT.AT_FDCWD, HOME, 0o755);
await machine.shell.mkdirat(AT.AT_FDCWD, IO, 0o755);
const lanes = await Promise.all(Array.from({ length: LANES }, () => hostProcess(machine.client)));

let failures = 0;
const summary: string[] = [];
const started = performance.now();
for (const group of groups) {
  const expected = readExpected(group.name);
  if (expected === undefined) throw new Error(`no expected/${group.name}.json; run generate.ts ${group.name}`);
  const cases = group.cases.filter(
    (entry) => filter === undefined || entry.name.includes(filter) || entry.script.includes(filter)
  );
  let passed = 0;
  let known = 0;
  const unexpected: string[] = [];
  const healed: string[] = [];
  const queue = [...cases];
  await Promise.all(
    lanes.map(async (lane) => {
      for (let entry = queue.shift(); entry !== undefined; entry = queue.shift()) {
        const answer = expected.cases[entry.name];
        if (answer === undefined || answer.hash !== caseHash(entry)) {
          unexpected.push(`${entry.name}: the recorded answer is missing or stale; run generate.ts ${group.name}`);
          continue;
        }
        const got = await runCase(lane, caseId(group.name, entry), entry);
        const diff = difference(entry, answer, got);
        const deviation = group.deviations[entry.name];
        if (diff === undefined) {
          passed += 1;
          if (deviation !== undefined) healed.push(entry.name);
        } else if (deviation !== undefined) {
          known += 1;
          if (verbose) console.log(`  known ${group.name}/${entry.name} (${deviation})\n  ${diff}`);
        } else unexpected.push(`${entry.name}: ${JSON.stringify(entry.script)}\n  ${diff}`);
      }
    })
  );
  for (const failure of unexpected) console.log(`FAIL ${group.name}/${failure}`);
  for (const name of healed)
    console.log(`note ${group.name}/${name} is listed as a deviation but now matches; remove it from DEVIATIONS`);
  failures += unexpected.length;
  summary.push(
    `${group.name}: ${passed}/${cases.length} match${known > 0 ? `, ${known} known deviations` : ""}${unexpected.length > 0 ? `, ${unexpected.length} FAILED` : ""}`
  );
}
for (const lane of lanes) await machine.client.release(lane.pid);
await shutdown(machine);
console.log(summary.join("\n"));
console.log(`conformance ${failures === 0 ? "ok" : "FAILED"} in ${((performance.now() - started) / 1000).toFixed(1)}s`);
process.exit(failures === 0 ? 0 : 1);
