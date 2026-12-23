// Runs Node's own WASI tests (the vendored test/wasi) as guest `node` processes, and the same files
// under the host's Node for comparison.
// Usage: node packages/node-layer/test/wasi-suite.ts [--only <substring>] [--jobs <n>] [--timeout <ms>] [--no-host]
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DEFAULT_ENV, openSession } from "./harness.ts";

/** Runs `node <argv>` in `cwd` somewhere (the Node harness here, Chrome elsewhere) and reports how it ended. */
export type RunNode = (
  argv: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string>>
) => Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }>;

export type WasiOutcome =
  | { readonly kind: "pass" }
  | { readonly kind: "skip"; readonly reason: string }
  | { readonly kind: "fail"; readonly reason: string };

/** Tests that start a Worker: they wait for worker_threads, not for anything in the WASI binding. */
const NEEDS_WORKER: ReadonlySet<string> = new Set(["test-wasi-pthread.js", "test-wasi-worker-terminate.js"]);
const SKIP_MARKER = /^1\.\.0 # Skipped:?\s*(.*)$/m;

const vendoredTest = path.resolve(import.meta.dirname, "../third_party/node/test");
/** Empty directories in Node's tarball, which git cannot keep in the vendored tree. */
export const EMPTY_DIRS = ["fixtures/wasi/subdir"];

export function wasiTests(): string[] {
  return fs
    .readdirSync(path.join(vendoredTest, "wasi"))
    .filter((name) => /^test-.*\.js$/.test(name))
    .sort();
}

/** One test file, run as Node's runner would: `node <testRoot>/wasi/<name>` from the tree's root. */
export async function runWasiTest(
  name: string,
  testRoot: string,
  run: RunNode,
  env: Readonly<Record<string, string>>
): Promise<WasiOutcome> {
  let result;
  try {
    result = await run([`${testRoot}/wasi/${name}`], path.posix.dirname(testRoot), env);
  } catch (error) {
    return { kind: "fail", reason: error instanceof Error ? error.message : String(error) };
  }
  const skipped = SKIP_MARKER.exec(result.stdout);
  if (result.code === 0) return skipped === null ? { kind: "pass" } : { kind: "skip", reason: skipped[1] ?? "" };
  const lines = `${result.stderr}\n${result.stdout}`
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const errorLine =
    lines.find((line) => /^(\w*Error|\w*Exception|Uncaught|AssertionError|code: |Assertion failed)/.test(line)) ??
    lines[0] ??
    "";
  const reason = `exit ${result.code}: ${errorLine.slice(0, 200)}`;
  return { kind: "fail", reason: NEEDS_WORKER.has(name) ? `needs worker_threads (${reason})` : reason };
}

function hostRunner(timeoutMs: number): RunNode {
  return (argv, cwd, env) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, argv, { cwd, env: { ...process.env, ...env } });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        resolve({
          code: code ?? 128 + (signal === null ? 0 : os.constants.signals[signal]),
          stdout: Buffer.concat(out).toString(),
          stderr: Buffer.concat(err).toString()
        });
      });
    });
}

function listTree(root: string, prefix = ""): string[] {
  return fs.readdirSync(path.join(root, prefix), { withFileTypes: true }).flatMap((entry) => {
    const rel = path.posix.join(prefix, entry.name);
    return entry.isDirectory() ? listTree(root, rel) : [rel];
  });
}

async function pool<T, R>(items: readonly T[], jobs: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, jobs) }, async () => {
      for (let at = next++; at < items.length; at = next++) results[at] = await work(items[at] as T);
    })
  );
  return results;
}

const probePath = path.join(import.meta.dirname, "wasi-probe.cjs");

/** wasi-probe.cjs under the guest, in a fresh kernel. */
async function guestProbe(timeoutMs: number): Promise<string> {
  const session = await openSession();
  try {
    await session.plumber.writeFiles({ "/workspace/wasi-probe.cjs": new Uint8Array(fs.readFileSync(probePath)) });
    const run = await session.run({
      argv: ["--no-warnings", "/workspace/wasi-probe.cjs", "/tmp/wasi-probe"],
      timeoutMs
    });
    return run.code === 0 ? run.stdout : `exit ${run.code}: ${run.stderr}`;
  } finally {
    await session.close().catch(() => undefined);
  }
}

/** Line pairs where the guest's probe output differs from the host's. */
function probeDiff(guest: string, host: string): string[] {
  const mine = guest.trimEnd().split("\n");
  const theirs = host.trimEnd().split("\n");
  return Array.from(
    { length: Math.max(mine.length, theirs.length) },
    (_, i) => [mine[i] ?? "<none>", theirs[i] ?? "<none>"] as const
  )
    .filter(([a, b]) => a !== b)
    .map(([a, b]) => `  guest: ${a}\n  host:  ${b}`);
}

const label = (outcome: WasiOutcome): string =>
  outcome.kind === "pass" ? "pass" : `${outcome.kind}: ${outcome.reason}`;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const value = (flag: string): string | undefined => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  const only = value("--only");
  const jobs = Number(value("--jobs") ?? "3");
  const timeoutMs = Number(value("--timeout") ?? "120000");
  const names = wasiTests().filter((name) => only === undefined || name.includes(only));

  const guestRoot = "/workspace/node/test";
  const files = Object.fromEntries(
    listTree(vendoredTest).map((rel) => [
      `${guestRoot}/${rel}`,
      new Uint8Array(fs.readFileSync(path.join(vendoredTest, rel)))
    ])
  );
  const guest = await pool(names, jobs, async (name) => {
    const session = await openSession();
    try {
      await session.plumber.writeFiles(files);
      await session.plumber.mkdir(EMPTY_DIRS.map((dir) => `${guestRoot}/${dir}`));
      const run: RunNode = async (argv, cwd, env) => session.run({ argv, cwd, env, timeoutMs });
      return await runWasiTest(name, guestRoot, run, { ...DEFAULT_ENV, TEST_THREAD_ID: String(names.indexOf(name)) });
    } finally {
      await session.close().catch(() => undefined);
    }
  });

  const guestProbeOutput = await guestProbe(timeoutMs);
  let hostProbeOutput: string | undefined;
  let host: WasiOutcome[] | undefined;
  if (!args.includes("--no-host")) {
    // A copy outside the repository: its package.json says "type": "module", which would make the tests ES modules,
    // and test/common/tmpdir writes beside the tests.
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "wasi-suite-"));
    const hostRoot = path.join(scratch, "node/test");
    fs.cpSync(vendoredTest, hostRoot, { recursive: true });
    for (const dir of EMPTY_DIRS) fs.mkdirSync(path.join(hostRoot, dir), { recursive: true });
    try {
      host = await pool(names, jobs, (name) =>
        runWasiTest(name, hostRoot, hostRunner(timeoutMs), { TEST_THREAD_ID: String(names.indexOf(name)) })
      );
      const probed = await hostRunner(timeoutMs)(
        ["--no-warnings", probePath, path.join(scratch, "probe")],
        scratch,
        {}
      );
      hostProbeOutput = probed.code === 0 ? probed.stdout : `exit ${probed.code}: ${probed.stderr}`;
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }

  names.forEach((name, i) => {
    const mine = guest[i] as WasiOutcome;
    const theirs = host?.[i];
    console.log(
      `${name}\n  guest: ${label(mine)}${theirs === undefined ? "" : `\n  host ${process.version}: ${label(theirs)}`}`
    );
  });
  const count = (outcomes: readonly WasiOutcome[], kind: WasiOutcome["kind"]): number =>
    outcomes.filter((outcome) => outcome.kind === kind).length;
  const totals = (outcomes: readonly WasiOutcome[]): string =>
    `${count(outcomes, "pass")} pass, ${count(outcomes, "fail")} fail, ${count(outcomes, "skip")} skip of ${outcomes.length}`;
  console.log(`guest: ${totals(guest)}`);
  if (host !== undefined) console.log(`host ${process.version}: ${totals(host)}`);
  if (hostProbeOutput !== undefined) {
    const differing = probeDiff(guestProbeOutput, hostProbeOutput);
    console.log(
      `probe (wasi-probe.cjs, direct import calls): ${guestProbeOutput.trimEnd().split("\n").length} lines, ${differing.length} differ from host ${process.version}`
    );
    differing.forEach((pair) => console.log(pair));
  }
}

if (import.meta.main) await main();
