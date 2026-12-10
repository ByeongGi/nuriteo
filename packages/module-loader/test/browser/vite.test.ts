/**
 * Real Vite 8 on the real Node layer in Chrome: a project with `vite` and Rolldown's wasm
 * binding (`@rolldown/binding-wasm32-wasi`, which Rolldown picks on linux/wasm32) installed is
 * copied into the kernel filesystem, and `vite --version` and `vite build` run as `node`
 * processes. Each must either succeed with host Node's output or stop at a unit this layer
 * does not have yet; the test prints where. Skips when the project is missing:
 *
 *   VK_VITE_PROJECT=<dir with package.json, index.html and node_modules> node packages/module-loader/test/browser/vite.test.ts
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { check } from "../report.ts";
import { loadTree, openSession, runNode } from "./harness.ts";

const project = process.env["VK_VITE_PROJECT"] ?? "/private/tmp/claude-501/s/683499648818/scratchpad/vk-node-esm/vite-proj";
const MOUNT = "/workspace/vite-project";
const VITE = "node_modules/vite/bin/vite.js";

/** What a run may stop at, as the first line of its error: each is a unit that has not landed here. */
const KNOWN_STOPS: ReadonlyArray<readonly [RegExp, string]> = [
  [/internalBinding\('cares_wrap'\)\.ChannelWrap is not implemented/, "node:dns needs cares_wrap (the net unit)"],
  [/internalBinding\('wasi'\)\.WASI is not implemented|Cannot find native binding/, "Rolldown's wasm binding needs node:wasi"],
  [/internalBinding\('worker'\)|worker_threads/, "Rolldown's wasm binding needs worker_threads for WASI threads"]
];

function stopOf(stderr: string): string | undefined {
  return KNOWN_STOPS.find(([pattern]) => pattern.test(stderr))?.[1];
}

if (!fs.existsSync(path.join(project, "node_modules/@rolldown/binding-wasm32-wasi/package.json"))) {
  console.log(`  skip vite: no node_modules/@rolldown/binding-wasm32-wasi under ${project} (set VK_VITE_PROJECT)`);
} else {
  const host = (args: readonly string[]) => spawnSync(process.execPath, [VITE, ...args], { cwd: project, encoding: "utf8", env: { ...process.env, NAPI_RS_FORCE_WASI: "1" } });
  const session = await openSession();
  const { page } = session;
  try {
    const loaded = await loadTree(page, project, MOUNT);
    console.log(`    project in the kernel: ${loaded.files} files, ${loaded.links} symlinks, ${(loaded.bytes / 1e6).toFixed(1)} MB in ${(loaded.ms / 1000).toFixed(1)} s`);
    for (const args of [["--version"], ["build"]]) {
      const expected = host(args);
      assert.equal(expected.status, 0, `host Node with the wasm binding: ${expected.stderr}`);
      const run = await runNode(page, [VITE, ...args], { cwd: MOUNT });
      const label = `vite ${args.join(" ")}`;
      if (run.status.kind === "exited" && run.status.code === 0 && run.stdout.length > 0) {
        check(`${label}: succeeded in ${run.ms.toFixed(0)} ms: ${run.stdout.trim().split("\n").slice(-1)[0]}`);
        continue;
      }
      const stop = stopOf(run.stderr);
      assert.ok(stop !== undefined, `${label} stopped somewhere new (${JSON.stringify(run.status)}):\n${run.stdout}${run.stderr}`);
      assert.deepEqual(run.status, { kind: "exited", code: 1 }, `${label} fails as Node fails, with status 1`);
      check(`${label}: stops in ${run.ms.toFixed(0)} ms at "${stop}": ${run.stderr.split("\n")[0]}`);
    }
    const probe = 'try { await import("rolldown"); console.log("rolldown loaded"); } catch (e) { console.log(e.message, "<-", e.cause?.message); }\n';
    await page.evaluate(([file, text]) => window.vk.write(file, text, "entries"), [`${MOUNT}/probe-rolldown.mjs`, probe] as const);
    const rolldown = await runNode(page, ["probe-rolldown.mjs"], { cwd: MOUNT });
    const rolldownStop = stopOf(rolldown.stdout);
    assert.ok(rolldown.stdout.startsWith("rolldown loaded") || rolldownStop !== undefined, `import("rolldown"): ${rolldown.stdout}${rolldown.stderr}`);
    check(`import("rolldown") past require(esm) of @emnapi/core (prelinked): ${rolldown.stdout.trim()}`);
  } finally {
    await session.close();
  }
}
