/**
 * Node's own tests for what runs only in Chrome: the vendored test/wasi suite and the worker
 * area of test/parallel (worker_threads, MessageChannel, BroadcastChannel). Each test runs as a
 * guest `node` in the kernel; the report counts pass, fail and skip by area with a reason per
 * failure. A Node worker host runs neither area (node-suite.ts says why).
 *
 *   node packages/module-loader/test/browser/node-suite.test.ts [--only <substring>] [--timeout <ms>]
 */
import fs from "node:fs";
import path from "node:path";

import { areaOf, prefilter } from "../../../node-layer/test/node-suite-areas.ts";
import { EMPTY_DIRS, runWasiTest, wasiTests } from "../../../node-layer/test/wasi-suite.ts";
import type { RunNode, WasiOutcome } from "../../../node-layer/test/wasi-suite.ts";
import { loadTree, openSession, runNode } from "./harness.ts";
import type { Session } from "./harness.ts";

const args = process.argv.slice(2);
const value = (flag: string): string | undefined => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const only = value("--only");
const timeoutMs = Number(value("--timeout") ?? "60000");

const vendoredTest = path.resolve(import.meta.dirname, "../../../node-layer/third_party/node/test");
const GUEST_ROOT = "/workspace/node/test";
/**
 * DedicatedWorkerGlobalScope's TEMPORARY and PERSISTENT are WebIDL constants, non-configurable on
 * an immutable prototype chain, so the layer cannot hide them, and test/common's leak check
 * compares values, which NODE_TEST_KNOWN_GLOBALS cannot name. This preload, in every process
 * through NODE_OPTIONS, registers them with test/common's own allowGlobals when a test loads it.
 */
const KNOWN_GLOBALS = "/workspace/node/known-globals.cjs";
const KNOWN_GLOBALS_SOURCE = `const Module = require("node:module");
const load = Module._load;
Module._load = function (...args) {
  const exports = Reflect.apply(load, this, args);
  if (typeof exports?.allowGlobals === "function" && typeof exports?.mustCall === "function") exports.allowGlobals(globalThis.TEMPORARY, globalThis.PERSISTENT);
  return exports;
};
`;
const ENV = { TMPDIR: "/tmp", NODE_OPTIONS: `--require ${KNOWN_GLOBALS}` };

type Result = { readonly area: string; readonly name: string; readonly outcome: WasiOutcome; readonly ms: number };

class TimedOut extends Error {}

async function freshSession(): Promise<Session> {
  const session = await openSession();
  await loadTree(session.page, vendoredTest, GUEST_ROOT);
  for (const dir of EMPTY_DIRS)
    await session.page.evaluate((target) => window.vk.mkdirs(target), `${GUEST_ROOT}/${dir}`);
  await session.page.evaluate(([file, text]) => window.vk.write(file, text, "entries"), [
    KNOWN_GLOBALS,
    KNOWN_GLOBALS_SOURCE
  ] as const);
  return session;
}

let session = await freshSession();
const run: RunNode = async (argv, cwd, env) => {
  const pending = runNode(session.page, argv, {
    cwd,
    env: Object.entries(env).map(([key, entry]) => `${key}=${entry}`)
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new TimedOut(`timed out after ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    const result = await Promise.race([pending, timeout]);
    const code =
      result.status.kind === "exited"
        ? result.status.code
        : result.status.kind === "signaled"
          ? 128 + result.status.signal
          : -1;
    return { code, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    // A guest that never exits holds the page's readers: the next test gets a fresh kernel.
    if (error instanceof TimedOut) {
      await session.close().catch(() => undefined);
      session = await freshSession();
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
};

const results: Result[] = [];
const record = async (area: string, name: string, work: () => Promise<WasiOutcome>): Promise<void> => {
  const started = performance.now();
  const outcome = await work();
  results.push({ area, name, outcome, ms: performance.now() - started });
  const label = outcome.kind === "pass" ? "pass" : `${outcome.kind} ${outcome.reason.slice(0, 160)}`;
  console.log(`[${area}] ${name} ${label} (${Math.round(performance.now() - started)} ms)`);
};

try {
  let thread = 0;
  for (const name of wasiTests().filter((test) => only === undefined || test.includes(only))) {
    thread += 1;
    await record("wasi", name, () => runWasiTest(name, GUEST_ROOT, run, { ...ENV, TEST_THREAD_ID: String(thread) }));
  }
  const parallel = fs
    .readdirSync(path.join(vendoredTest, "parallel"))
    .filter((name) => areaOf(name) === "worker" && (only === undefined || name.includes(only)))
    .sort();
  for (const name of parallel) {
    thread += 1;
    const skip = prefilter(fs.readFileSync(path.join(vendoredTest, "parallel", name), "utf8"), "worker");
    if (skip !== undefined) {
      results.push({ area: "worker", name, outcome: { kind: "skip", reason: `prefilter: ${skip}` }, ms: 0 });
      continue;
    }
    await record("worker", name, async () => {
      try {
        const result = await run([`${GUEST_ROOT}/parallel/${name}`], "/workspace/node", {
          ...ENV,
          TEST_THREAD_ID: String(thread)
        });
        const skipped = /^1\.\.0 # Skipped:?\s*(.*)$/m.exec(result.stdout);
        if (result.code === 0) return skipped === null ? { kind: "pass" } : { kind: "skip", reason: skipped[1] ?? "" };
        const lines = `${result.stderr}\n${result.stdout}`
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line !== "");
        const errorLine =
          lines.find((line) => /^(\w*Error|\w*Exception|Uncaught|AssertionError|code: |Assertion failed)/.test(line)) ??
          lines[0] ??
          "";
        return { kind: "fail", reason: `exit ${result.code}: ${errorLine.slice(0, 200)}` };
      } catch (error) {
        return { kind: "fail", reason: error instanceof Error ? error.message : String(error) };
      }
    });
  }
} finally {
  await session.close().catch(() => undefined);
}

for (const area of ["wasi", "worker"]) {
  const mine = results.filter((result) => result.area === area);
  const count = (kind: WasiOutcome["kind"]): number => mine.filter((result) => result.outcome.kind === kind).length;
  console.log(`${area}: ${count("pass")} pass, ${count("fail")} fail, ${count("skip")} skip of ${mine.length}`);
  for (const { name, outcome } of mine)
    if (outcome.kind !== "pass") console.log(`  ${outcome.kind} ${name}: ${outcome.reason.slice(0, 200)}`);
}
