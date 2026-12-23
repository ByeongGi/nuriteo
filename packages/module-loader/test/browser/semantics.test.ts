/**
 * Module semantics of the real Node layer in Chrome, on the real wasm kernel's filesystem,
 * compared case by case with host Node running the same runner on the same files. Then what only
 * the browser path has: edits seen by a new process, `?t=` versions within one process, and a
 * service worker stopped mid-graph.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { check } from "../report.ts";
import { CASES, writeFixtures } from "./fixtures.ts";
import { loadTree, openSession, runNode, stopServiceWorkers } from "./harness.ts";
import { RUNNER, RUNNER_SOURCE } from "./outcome.ts";
import type { Outcome } from "./outcome.ts";

/** Where this path knowingly differs from Node 24, with the reason; anything else must match. */
const KNOWN_DIFFERENCES: Readonly<Record<string, string>> = {
  "named-missing":
    "The link SyntaxError names the module by its virtual URL (/__vfs/...), not by the specifier as written."
};

function comparable(outcome: Outcome, root: string): unknown {
  if (outcome.ok) return { ok: true, value: JSON.parse(outcome.value.replaceAll(root, "<root>")) };
  const { name, code, message } = outcome.error;
  return { ok: false, name, code, message: message.replaceAll(root, "<root>") };
}

function outcomes(stdout: string): Outcome[] {
  return stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

/** `node ...argv` on the host from `cwd`, as the kernel runs it. */
function hostNode(
  argv: readonly string[],
  cwd: string
): { readonly code: number | null; readonly stdout: string; readonly stderr: string } {
  const run = spawnSync(process.execPath, argv, { cwd, encoding: "utf8" });
  return { code: run.status, stdout: run.stdout, stderr: run.stderr };
}

/** The kernel's guests run as uid 1000, which owns /workspace; the host tree lives in a temp dir. */
const MOUNT = "/workspace/fixtures";
const root = writeFixtures();
fs.writeFileSync(path.join(root, RUNNER), RUNNER_SOURCE);
const host = hostNode([RUNNER, root, ...CASES], root);
if (host.code !== 0) throw new Error(`host runner failed: ${host.stderr}`);
const expected = outcomes(host.stdout);
const session = await openSession();
const { page } = session;
try {
  const loaded = await loadTree(page, root, MOUNT);
  assert.ok(loaded.files > 30, "fixtures copied into the kernel");
  const run = await runNode(page, [RUNNER, MOUNT, ...CASES], { cwd: MOUNT });
  assert.deepEqual(run.status, { kind: "exited", code: 0 }, run.stderr);
  const actual = outcomes(run.stdout);
  const differences: string[] = [];
  let matched = 0;
  for (const [at, name] of CASES.entries()) {
    const node = comparable(expected[at] ?? assert.fail(`no Node outcome for ${name}`), root);
    const ours = comparable(actual[at] ?? assert.fail(`no Chrome outcome for ${name}`), MOUNT);
    if (JSON.stringify(node) === JSON.stringify(ours)) {
      matched += 1;
      continue;
    }
    const known = KNOWN_DIFFERENCES[name];
    if (known === undefined) {
      console.log(session.console.slice(-20).join("\n"));
      assert.deepEqual(ours, node, `${name} behaves as in Node`);
    }
    differences.push(`${name}: ${known}\n      node   ${JSON.stringify(node)}\n      chrome ${JSON.stringify(ours)}`);
  }
  check(
    `semantics: ${matched}/${CASES.length} cases identical to host Node in one Node process (${CASES.filter((_name, at) => !differences.some((line) => line.startsWith(CASES[at] ?? ""))).join(", ")})`
  );
  for (const line of differences) console.log(`    known difference ${line}`);

  const nodeMain = hostNode([path.join(root, "main-entry", "main.js")], root);
  const chromeMain = await runNode(page, [path.join(MOUNT, "main-entry", "main.js")], { cwd: MOUNT });
  assert.equal(chromeMain.stdout, nodeMain.stdout);
  check(`import.meta.main: ${nodeMain.stdout} for an entry point, as \`node main.js\` reports`);

  const versions = path.join(root, "versions");
  fs.mkdirSync(versions);
  fs.writeFileSync(path.join(versions, "dep.js"), 'export const dep = "v1";\n');
  fs.writeFileSync(path.join(versions, "main.js"), 'import { dep } from "./dep.js";\nexport default () => dep;\n');
  fs.writeFileSync(
    path.join(versions, "edit.mjs"),
    [
      'import fs from "node:fs";',
      'const first = (await import("./main.js")).default();',
      'fs.writeFileSync(new URL("./dep.js", import.meta.url), \'export const dep = "v2";\\n\');',
      'const again = (await import("./main.js")).default();',
      "console.log(JSON.stringify([first, again]));"
    ].join("\n")
  );
  fs.writeFileSync(
    path.join(versions, "fresh.mjs"),
    'console.log(JSON.stringify((await import("./main.js")).default()));\n'
  );
  fs.writeFileSync(
    path.join(versions, "counter.js"),
    "globalThis.__evaluations = (globalThis.__evaluations ?? 0) + 1;\nexport default () => globalThis.__evaluations;\n"
  );
  fs.writeFileSync(
    path.join(versions, "query.mjs"),
    'import a from "./counter.js";\nconst b = await import("./counter.js?t=2");\nconst c = await import("./counter.js?t=2");\nconsole.log(JSON.stringify({ evaluations: a(), sameQuerySameInstance: b === c, differentQueryNewInstance: b.default !== a }));\n'
  );
  await loadTree(page, versions, `${MOUNT}/versions`);
  const sequence = ["edit.mjs", "fresh.mjs", "query.mjs"];
  const hostRuns = sequence.map((file) => hostNode([file], versions).stdout);
  const chromeRuns: string[] = [];
  for (const file of sequence) chromeRuns.push((await runNode(page, [file], { cwd: `${MOUNT}/versions` })).stdout);
  assert.deepEqual(chromeRuns, hostRuns);
  assert.deepEqual(hostRuns.slice(0, 2), ['["v1","v1"]\n', '"v2"\n']);
  check(
    "edits: a process keeps the instance it linked; a new process links the edited file, with no invalidation call for a content write"
  );
  check("?t= versions: a query is a new instance in the same process and one instance per query, as in Node");

  const wide = path.join(root, "wide-src");
  const modules = 1000;
  fs.mkdirSync(wide, { recursive: true });
  for (let index = 0; index < modules; index += 1)
    fs.writeFileSync(path.join(wide, `m${index}.js`), `export const v = ${index};\n`);
  fs.writeFileSync(path.join(wide, "package.json"), '{"type":"module"}\n');
  fs.writeFileSync(
    path.join(wide, "main.js"),
    `${Array.from({ length: modules }, (_value, index) => `import { v as v${index} } from "./m${index}.js";`).join("\n")}\nconsole.log(${Array.from({ length: modules }, (_value, index) => `v${index}`).join("+")});\n`
  );
  await loadTree(page, wide, `${MOUNT}/wide`);
  for (const delayMs of [5, 15, 30]) {
    const before = await page.evaluate(() => window.vk.swStats());
    const pending = runNode(page, ["main.js"], { cwd: `${MOUNT}/wide` });
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    await stopServiceWorkers(page);
    const result = await pending;
    const after = await page.evaluate(() => window.vk.swStats());
    assert.equal(
      result.stdout.trim(),
      String((modules * (modules - 1)) / 2),
      `graph completes across a restart ${delayMs} ms in: ${result.stderr}`
    );
    assert.notEqual(after.id, before.id, "a new service worker instance answered");
    assert.equal(session.server.moduleRequests(), 0, "no module request fell through to the network");
    console.log(
      `    restart at ${delayMs} ms: ${modules + 1} modules in ${result.ms.toFixed(0)} ms; new worker served ${after.requests}, asked for ${after.portRequests} port, retried ${after.retries}`
    );
  }
  check(
    "service worker stopped mid-graph three times: the graph completes, a new worker re-acquires the port, zero requests reach the network"
  );
} finally {
  await session.close();
  fs.rmSync(root, { recursive: true, force: true });
}
