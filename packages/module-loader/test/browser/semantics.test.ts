/**
 * Module semantics in real Chrome against the real wasm kernel's filesystem, compared case by
 * case with host Node on the same files. Then what only the browser path has: edits seen by a
 * new worker, `?t=` versions within one worker, and a service worker stopped mid-graph.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { check } from "../report.ts";
import { CASES, writeFixtures } from "./fixtures.ts";
import { loadTree, newGuest, openSession, runIn, stopServiceWorkers } from "./harness.ts";
import type { Outcome } from "./outcome.ts";

/** Where this path knowingly differs from Node 24, with the reason; anything else must match. */
const KNOWN_DIFFERENCES: Readonly<Record<string, string>> = {
  "require-esm":
    "require() of an ES module not yet evaluated in the worker throws ERR_VK_REQUIRE_ESM_NOT_LOADED; Node 24 loads it synchronously. The browser links modules asynchronously.",
  "named-missing": "The link SyntaxError names the module by its virtual URL (/__vfs/...), not by the specifier as written."
};

function comparable(outcome: Outcome, root: string): unknown {
  if (outcome.ok) return { ok: true, value: JSON.parse(outcome.value.replaceAll(root, "<root>")) };
  const { name, code, message } = outcome.error;
  return { ok: false, name, code, message: message.replaceAll(root, "<root>") };
}

function nodeOutcomes(root: string): Outcome[] {
  const run = spawnSync(process.execPath, ["--no-warnings", new URL("./node-oracle.ts", import.meta.url).pathname, root, ...CASES], { encoding: "utf8" });
  if (run.status !== 0) throw new Error(`node oracle failed: ${run.stderr}`);
  return run.stdout.trim().split("\n").map((line) => JSON.parse(line));
}

/** The kernel's guests run as uid 1000, which owns /workspace; the host tree lives in a temp dir. */
const MOUNT = "/workspace/fixtures";
const root = writeFixtures();
const expected = nodeOutcomes(root);
const session = await openSession();
const { page } = session;
try {
  const loaded = await loadTree(page, root, MOUNT);
  assert.ok(loaded.files > 30, "fixtures copied into the kernel");
  const guest = await newGuest(page, { cwd: MOUNT });
  const differences: string[] = [];
  let matched = 0;
  for (const [at, name] of CASES.entries()) {
    const result = await runIn(page, guest, path.join(MOUNT, name, "main.js"));
    const node = comparable(expected[at] ?? assert.fail(`no Node outcome for ${name}`), root);
    const ours = comparable(result.outcome, MOUNT);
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
  check(`semantics: ${matched}/${CASES.length} cases identical to host Node (${CASES.filter((_name, at) => !differences.some((line) => line.startsWith(CASES[at] ?? ""))).join(", ")})`);
  for (const line of differences) console.log(`    known difference ${line}`);

  const nodeMain = spawnSync(process.execPath, [path.join(root, "main-entry", "main.js")], { encoding: "utf8" });
  const chromeMain = await runIn(page, await newGuest(page, { cwd: MOUNT }), path.join(MOUNT, "main-entry", "main.js"), true);
  assert.deepEqual(chromeMain.outcome.ok ? JSON.parse(chromeMain.outcome.value) : chromeMain.outcome, JSON.parse(nodeMain.stdout));
  check(`import.meta.main: ${nodeMain.stdout} for an entry point, as \`node main.js\` reports`);

  const version = path.join(MOUNT, "versions");
  await page.evaluate((dir) => window.vk.mkdirs(dir), version);
  await page.evaluate((file) => window.vk.write(`${file}/dep.js`, 'export const dep = "v1";\n', "entries"), version);
  await page.evaluate((file) => window.vk.write(`${file}/main.js`, 'import { dep } from "./dep.js";\nexport default () => dep;\n', "entries"), version);
  const editor = await newGuest(page, { cwd: MOUNT });
  const first = await runIn(page, editor, `${version}/main.js`);
  await page.evaluate((file) => window.vk.write(`${file}/dep.js`, 'export const dep = "v2";\n'), version);
  const sameWorker = await runIn(page, editor, `${version}/main.js`);
  const fresh = await newGuest(page, { cwd: MOUNT });
  const newWorker = await runIn(page, fresh, `${version}/main.js`);
  assert.deepEqual([first.outcome, sameWorker.outcome, newWorker.outcome].map((outcome) => (outcome.ok ? outcome.value : outcome.error.message)), ['"v1"', '"v1"', '"v2"']);
  check("edits: a worker keeps the instance it linked; a new worker links the edited file, with no invalidation call for a content write");

  await page.evaluate((file) => window.vk.write(`${file}/counter.js`, "globalThis.__evaluations = (globalThis.__evaluations ?? 0) + 1;\nexport default () => globalThis.__evaluations;\n", "entries"), version);
  await page.evaluate((file) => window.vk.write(`${file}/query.js`, 'import a from "./counter.js";\nconst b = await import("./counter.js?t=2");\nconst c = await import("./counter.js?t=2");\nexport default () => ({ evaluations: a(), sameQuerySameInstance: b === c, differentQueryNewInstance: b.default !== a });\n', "entries"), version);
  const versions = await runIn(page, fresh, `${version}/query.js`);
  assert.deepEqual(versions.outcome.ok ? JSON.parse(versions.outcome.value) : versions.outcome, { evaluations: 2, sameQuerySameInstance: true, differentQueryNewInstance: true });
  check("?t= versions: a query is a new instance in the same worker and one instance per query, as in Node");

  const wide = path.join(MOUNT, "wide");
  const modules = 1000;
  fs.mkdirSync(path.join(root, "wide-src"), { recursive: true });
  for (let index = 0; index < modules; index += 1) fs.writeFileSync(path.join(root, "wide-src", `m${index}.js`), `export const v = ${index};\n`);
  fs.writeFileSync(
    path.join(root, "wide-src", "main.js"),
    `${Array.from({ length: modules }, (_value, index) => `import { v as v${index} } from "./m${index}.js";`).join("\n")}\nexport default () => ${Array.from({ length: modules }, (_value, index) => `v${index}`).join("+")};\n`
  );
  await loadTree(page, path.join(root, "wide-src"), wide);
  for (const delayMs of [5, 15, 30]) {
    const restarted = await newGuest(page, { cwd: MOUNT });
    const before = await page.evaluate(() => window.vk.swStats());
    const pending = runIn(page, restarted, `${wide}/main.js`);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    await stopServiceWorkers(page);
    const result = await pending;
    const after = await page.evaluate(() => window.vk.swStats());
    assert.equal(result.outcome.ok ? result.outcome.value : result.outcome.error.message, String((modules * (modules - 1)) / 2), `graph completes across a restart ${delayMs} ms in`);
    assert.notEqual(after.id, before.id, "a new service worker instance answered");
    assert.equal(session.server.moduleRequests(), 0, "no module request fell through to the network");
    console.log(`    restart at ${delayMs} ms: ${modules + 1} modules in ${result.ms.toFixed(0)} ms; new worker served ${after.requests}, asked for ${after.portRequests} port, retried ${after.retries}`);
  }
  check("service worker stopped mid-graph three times: the graph completes, a new worker re-acquires the port, zero requests reach the network");
} finally {
  await session.close();
  fs.rmSync(root, { recursive: true, force: true });
}
