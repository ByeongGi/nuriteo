/**
 * Real Vite 8: a project's node_modules copied into the kernel filesystem, and Vite's Node entry
 * imported in a guest worker with builtins as recording stubs. As in experiment P4, it links
 * and evaluates up to the native binding: Rolldown's napi-rs loader tries the native addon
 * (which fails with this package's ERR_DLOPEN_FAILED), then its wasm binding (which needs
 * node:wasi), and throws "Cannot find native binding". With addons stubbed, Vite evaluates
 * fully. Skips when the project is missing:
 *
 *   VK_VITE_PROJECT=<dir with node_modules/vite@8> node packages/module-loader/test/browser/vite.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { check } from "../report.ts";
import { loadTree, newGuest, openSession, runIn } from "./harness.ts";

const project = process.env["VK_VITE_PROJECT"] ?? "/private/tmp/claude-501/s/683499648818/scratchpad/vk-experiments/p4/project";
const MOUNT = "/workspace/project";

if (!fs.existsSync(path.join(project, "node_modules/vite/package.json"))) {
  console.log(`  skip vite graph: no node_modules/vite under ${project} (set VK_VITE_PROJECT)`);
} else {
  const version: unknown = JSON.parse(fs.readFileSync(path.join(project, "node_modules/vite/package.json"), "utf8")).version;
  const session = await openSession();
  const { page } = session;
  try {
    const loaded = await loadTree(page, path.join(project, "node_modules"), `${MOUNT}/node_modules`);
    await page.evaluate((dir) => window.vk.write(`${dir}/package.json`, '{"type":"module"}\n', "entries"), MOUNT);
    await page.evaluate((dir) => window.vk.write(`${dir}/entry.js`, 'import * as vite from "vite";\nexport default () => Object.keys(vite);\n', "entries"), MOUNT);
    console.log(`    node_modules in the kernel: ${loaded.files} files, ${loaded.links} symlinks, ${(loaded.bytes / 1e6).toFixed(1)} MB in ${(loaded.ms / 1000).toFixed(1)} s`);

    await page.evaluate(() => window.vk.resetHostStats());
    const real = await runIn(page, await newGuest(page, { cwd: MOUNT, platform: "darwin", arch: "arm64" }), `${MOUNT}/entry.js`);
    const realStats = await page.evaluate(() => window.vk.hostStats());
    assert.equal(real.outcome.ok, false, "Vite stops at the native binding");
    assert.match(real.outcome.ok ? "" : real.outcome.error.message, /^Cannot find native binding/);
    assert.match(real.outcome.ok ? "" : real.outcome.error.stack, /rolldown\/dist\/shared\/binding-[^/]+\.mjs/);
    assert.ok(real.touched.some(([key]) => key.startsWith("node:wasi")), "the wasm binding was tried after the native one");
    const addonCause = real.outcome.ok ? undefined : real.outcome.error.causes.find((cause) => cause.startsWith("Cannot load native addon"));
    assert.match(addonCause ?? "", /binding-darwin-arm64.*\(package @rolldown\/binding-darwin-arm64@[^)]+\): native addons cannot run in the browser kernel/);
    console.log(`    napi-rs load errors, last first: ${real.outcome.ok ? "" : real.outcome.error.causes.join(" <- ")}`);
    check(
      `vite ${String(version)} (darwin/arm64): linked ${realStats.loads} modules ${JSON.stringify(realStats.served)} and evaluated to Rolldown's "Cannot find native binding" in ${real.ms.toFixed(0)} ms`
    );

    await page.evaluate(() => window.vk.resetHostStats());
    const stubbed = await runIn(page, await newGuest(page, { cwd: MOUNT, platform: "linux", arch: "wasm32", stubAddons: true }), `${MOUNT}/entry.js`);
    const stubStats = await page.evaluate(() => window.vk.hostStats());
    assert.equal(stubbed.outcome.ok, true, stubbed.outcome.ok ? "" : `${stubbed.outcome.error.stack}\ncauses: ${stubbed.outcome.error.causes.join(" <- ")}`);
    const keys: unknown = stubbed.outcome.ok ? JSON.parse(stubbed.outcome.value) : [];
    assert.ok(Array.isArray(keys) && keys.includes("createServer") && keys.includes("build") && keys.length >= 50, `vite exports ${JSON.stringify(keys)}`);
    check(`vite with addons stubbed (linux/wasm32): evaluated fully, ${Array.isArray(keys) ? keys.length : 0} exports; ${stubStats.loads} requests, ${stubStats.cacheHits} from the helper cache; ${stubbed.stats["requires"]} CommonJS loads`);
    console.log(`    touched builtins: ${stubbed.touched.slice(0, 8).map(([key, count]) => `${key}x${count}`).join(", ")}`);
  } finally {
    await session.close();
  }
}
