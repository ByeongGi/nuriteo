/**
 * Start-up of `node <entry>` in Chrome with the module helper in its own worker and on the page,
 * two browsers side by side, runs alternating between them. Cold: a new helper (empty caches)
 * and a new process. Warm: the same helper, a new process (a new worker, so the browser's module
 * map is empty either way). Each run also reports how late the page's own thread ran.
 *
 *   RUNS=5 [VK_VITE_PROJECT=<dir>] node packages/module-loader/test/browser/startup-bench.ts
 *
 * The Vite project defaults to tests/fixtures/vite-smallest, from `pnpm fetch:test-inputs`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadTree, openSession, runNode } from "./harness.ts";
import type { Session } from "./harness.ts";
import type { BootOptions } from "./page.ts";
import { requireTree } from "./test-inputs.ts";

const RUNS = Number(process.env["RUNS"] ?? "5");
const project = process.env["VK_VITE_PROJECT"] ?? requireTree("vite-smallest");
const MOUNT = "/workspace/startup";
/** Each variant is its own browser: where the helper runs, and whether module responses come from CacheStorage (CODE_CACHE=1). */
const VARIANTS: ReadonlyArray<readonly [string, BootOptions]> =
  process.env["CODE_CACHE"] === "1"
    ? [
        ["no-store", { helper: "worker" }],
        ["cache-storage", { helper: "worker", serviceWorker: "/sw.js?cache=storage" }]
      ]
    : [
        ["worker", { helper: "worker" }],
        ["page", { helper: "page" }]
      ];

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vk-startup-")));
fs.writeFileSync(path.join(scratch, "hello.cjs"), 'console.log("hello", require("os").platform());\n');
fs.writeFileSync(path.join(scratch, "hello.mjs"), 'import os from "node:os";\nconsole.log("hello", os.platform());\n');
fs.mkdirSync(path.join(scratch, "wide"));
fs.writeFileSync(path.join(scratch, "wide/package.json"), '{"type":"module"}\n');
for (let index = 0; index < 1000; index += 1)
  fs.writeFileSync(path.join(scratch, `wide/m${index}.js`), `export const v = ${index};\n`);
fs.writeFileSync(
  path.join(scratch, "wide/main.js"),
  `${Array.from({ length: 1000 }, (_value, index) => `import { v as v${index} } from "./m${index}.js";`).join("\n")}\nconsole.log(${Array.from({ length: 1000 }, (_value, index) => `v${index}`).join("+")});\n`
);
fs.writeFileSync(
  path.join(scratch, "vite-entry.mjs"),
  'try { const vite = await import("vite"); console.log(Object.keys(vite).length); } catch (e) { console.log("stopped:", e.message.slice(0, 80)); }\n'
);
if (!fs.existsSync(path.join(project, "node_modules/vite/package.json")))
  throw new Error(`no node_modules/vite under ${project}`);

const WORKLOADS: ReadonlyArray<readonly [string, readonly string[], string]> = [
  ["hello.cjs (boot only)", ["hello.cjs"], MOUNT],
  ["hello.mjs", ["hello.mjs"], MOUNT],
  ["1,001 modules", ["main.js"], `${MOUNT}/wide`],
  ["vite Node entry", ["vite-entry.mjs"], `${MOUNT}/vite`]
];

type Sample = { readonly ms: number; readonly lateMs: number; readonly ok: boolean; readonly out: string };

function stat(values: readonly number[]): string {
  const sorted = [...values].sort((a, b) => a - b);
  return `${(sorted[Math.floor(sorted.length / 2)] ?? Number.NaN).toFixed(0)} (${(sorted[0] ?? Number.NaN).toFixed(0)}-${(sorted[sorted.length - 1] ?? Number.NaN).toFixed(0)})`;
}

console.log(
  `load average ${os
    .loadavg()
    .map((value) => value.toFixed(2))
    .join(" ")}, ${os.cpus().length} cores, ${RUNS} runs per cell`
);
const sessions = new Map<string, Session>();
try {
  for (const [placement, boot] of VARIANTS) {
    const session = await openSession(boot);
    sessions.set(placement, session);
    await loadTree(session.page, scratch, MOUNT);
    await loadTree(session.page, project, `${MOUNT}/vite`);
    await session.page.evaluate(
      (file) =>
        window.vk.write(
          file,
          'try { const vite = await import("vite"); console.log(Object.keys(vite).length); } catch (e) { console.log("stopped:", e.message.slice(0, 80)); }\n',
          "entries"
        ),
      `${MOUNT}/vite/vite-entry.mjs`
    );
  }
  const samples = new Map<string, Sample[]>();
  for (let run = -1; run < RUNS; run += 1) {
    for (const [name, argv, cwd] of WORKLOADS) {
      for (const [placement] of VARIANTS) {
        const session = sessions.get(placement);
        if (session === undefined) continue;
        for (const side of process.env["CODE_CACHE"] === "1" ? ["warm", "warm again"] : ["cold", "warm"]) {
          if (side === "cold") await session.page.evaluate(() => window.vk.resetHost());
          const result = await runNode(session.page, argv, { cwd });
          const sample = {
            ms: result.ms,
            lateMs: result.page.lateMs,
            ok: result.status.kind === "exited" && result.status.code === 0,
            out: result.stdout.trim().slice(0, 60)
          };
          if (run < 0) continue;
          const key = `${name} | ${placement} | ${side}`;
          samples.set(key, [...(samples.get(key) ?? []), sample]);
        }
      }
    }
  }
  for (const [key, list] of samples) {
    console.log(
      `${key}: ${stat(list.map((sample) => sample.ms))} ms; page late ${stat(list.map((sample) => sample.lateMs))} ms; ok ${list.filter((sample) => sample.ok).length}/${list.length}; ${list[0]?.out}`
    );
  }
} finally {
  for (const session of sessions.values()) await session.close();
  fs.rmSync(scratch, { recursive: true, force: true });
}
