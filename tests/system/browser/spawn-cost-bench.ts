/**
 * What a process costs to start in Chrome: wall time from `nuriteo_spawn` to `wait4` for `true`,
 * `sh -c true`, `node -e 0` and `node hello.mjs`, run by the bundled runner with the phase marks
 * of node-layer/test/marked-process-worker.ts, runtime assets served as the product serves them.
 * Warm: RUNS batches of SPAWNS sequential spawns per program. Cold: the first spawn after a page
 * load and kernel boot, RUNS times. With SIDES, each side is a checkout with its own server and
 * browser, and batches alternate between them so load on the machine falls on both.
 *
 *   SIDES=before=<checkout>,after=<checkout> RUNS=5 SPAWNS=30 node tests/system/browser/spawn-cost-bench.ts
 *
 * Other knobs: CACHE=no-store (default immutable), ENTRY (a site path; default the marked
 * bundle), PROGRAMS (comma-separated workload names), COLD=0 to skip cold runs, WARM (the
 * runner's count of workers loaded ahead of demand), BURST (processes started at once; 0 skips).
 * WASM=1 adds the WASI probe (tests/fixtures/wasi-probe), and with NURITEO_RG_WASM naming a
 * ripgrep built for wasm32-wasip1, that too; a wasm program is read and compiled on every start.
 */
import { chromium } from "@playwright/test";
import type { Browser, Page } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { SpawnBatch, SpawnSample } from "../../../packages/module-loader/test/browser/page.ts";
import type { TestServer } from "../../../packages/module-loader/test/browser/server.ts";
import { buildProbe } from "../../fixtures/wasi-probe/build.ts";

const RUNS = Number(process.env["RUNS"] ?? "5");
const SPAWNS = Number(process.env["SPAWNS"] ?? "30");
const CACHE = process.env["CACHE"] === "no-store" ? "no-store" : "immutable";
const ENTRY = process.env["ENTRY"] ?? "/packages/node-layer/dist/marked-process-worker.js";
const COLD = process.env["COLD"] !== "0";
/** The runner's warm worker count; unset leaves its default. */
/** Processes started at once per burst run (`true` and `sh -c true`); 0 skips bursts. */
const BURST = Number(process.env["BURST"] ?? "50");
const WARM = process.env["WARM"] === undefined ? {} : { warm: Number(process.env["WARM"]) };
const here = path.resolve(import.meta.dirname, "../../..");
const SIDES: readonly (readonly [string, string])[] = (process.env["SIDES"] ?? `this=${here}`)
  .split(",")
  .map((side) => {
    const [name = "", root = ""] = side.split("=");
    return [name, path.resolve(root)] as const;
  });

const DIR = "/workspace/bench";
const HELLO = 'import os from "node:os";\nconsole.log("hello", os.platform());\n';
type Workload = {
  readonly name: string;
  readonly path: string;
  readonly argv: readonly string[];
  readonly stdout: string;
};
/** Where the wasm programs go: outside the bench directory, so listing it finds `hello.mjs` alone. */
const WASM_BIN = "/home/user/wasm-bin";
const WASM_FILES: readonly (readonly [string, string])[] =
  process.env["WASM"] === "1"
    ? [
        ["probe.wasm", buildProbe().wasm] as const,
        ...(process.env["NURITEO_RG_WASM"] === undefined ? [] : [["rg.wasm", process.env["NURITEO_RG_WASM"]] as const])
      ]
    : [];
const WASM_WORKLOADS: Readonly<Record<string, Workload>> = {
  "probe.wasm": {
    name: "probe.wasm args",
    path: `${WASM_BIN}/probe.wasm`,
    argv: ["probe", "args", "x"],
    stdout: "x\n"
  },
  "rg.wasm": { name: "rg.wasm --files", path: `${WASM_BIN}/rg.wasm`, argv: ["rg", "--files"], stdout: "hello.mjs\n" }
};
const WORKLOADS: readonly Workload[] = [
  ...WASM_FILES.flatMap(([name]) => WASM_WORKLOADS[name] ?? []),
  { name: "true", path: "/bin/true", argv: ["true"], stdout: "" },
  { name: "sh -c true", path: "/bin/sh", argv: ["sh", "-c", "true"], stdout: "" },
  { name: "node -e 0", path: "/bin/node", argv: ["node", "-e", "0"], stdout: "" },
  { name: "node hello.mjs", path: "/bin/node", argv: ["node", "hello.mjs"], stdout: "hello linux\n" }
].filter(
  (workload) => process.env["PROGRAMS"] === undefined || process.env["PROGRAMS"].split(",").includes(workload.name)
);

/** Spans between consecutive marks; a missing mark leaves its span out. */
const PHASES = [
  ["worker start", (s: SpawnSample) => (s.marks === undefined ? undefined : s.marks.begun - s.start)],
  ["runtime load", (s: SpawnSample) => (s.marks === undefined ? undefined : s.marks.loaded - s.marks.begun)],
  [
    "launch",
    (s: SpawnSample) => (s.marks === undefined ? undefined : s.marks.entered - Math.max(s.marks.loaded, s.start))
  ],
  ["program", (s: SpawnSample) => (s.marks === undefined ? undefined : s.marks.exited - s.marks.entered)],
  ["exit and reap", (s: SpawnSample) => (s.marks === undefined ? undefined : s.reaped - s.marks.exited)]
] as const;

function quantile(values: readonly number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? Number.NaN;
}
const total = (sample: SpawnSample): number => sample.reaped - sample.start;
const ms = (value: number): string => value.toFixed(1);

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const chromePath = process.env["CHROME_PATH"] ?? (fs.existsSync(CHROME) ? CHROME : undefined);

/** One side: its checkout's test server (which builds that checkout's bundles) and its own browser. */
type Session = { readonly server: TestServer; readonly browser: Browser; readonly page: Page };
type Side = { readonly name: string; readonly session: Session };

async function bootPage(page: Page): Promise<void> {
  await page.waitForFunction(() => Reflect.get(globalThis, "__vkPageReady") === true);
  const booted = await page.evaluate(({ entry, warm }) => window.vk.boot({ processWorker: entry, ...warm }), {
    entry: ENTRY,
    warm: WARM
  });
  if (!booted.isolated || !booted.controlled) throw new Error(`page not ready: ${JSON.stringify(booted)}`);
}

async function open(root: string): Promise<Session> {
  const { startServer } = (await import(
    path.join(root, "packages/module-loader/test/browser/server.ts")
  )) as typeof import("../../../packages/module-loader/test/browser/server.ts");
  const server = await startServer({ runtimeCache: CACHE });
  const browser = await chromium.launch(
    chromePath === undefined ? { headless: true } : { headless: true, executablePath: chromePath }
  );
  const page = await browser.newPage();
  page.on("pageerror", (error) => console.error(`page error: ${error.message}`));
  await page.goto(server.url);
  await bootPage(page);
  return { server, browser, page };
}

async function boot(session: Session): Promise<void> {
  await session.page.evaluate(
    async ({ dir, hello }) => {
      await window.vk.mkdirs(dir);
      await window.vk.write(`${dir}/hello.mjs`, hello);
    },
    { dir: DIR, hello: HELLO }
  );
  for (const [name, file] of WASM_FILES) {
    await session.page.evaluate(
      async ({ dir, path: target, base64 }) => {
        await window.vk.mkdirs(dir);
        await window.vk.writeBytes(target, base64, 0o755);
      },
      { dir: WASM_BIN, path: `${WASM_BIN}/${name}`, base64: fs.readFileSync(file).toString("base64") }
    );
  }
}

async function batch(side: Side, workload: Workload, count: number): Promise<SpawnBatch> {
  const result = await side.session.page.evaluate(
    ({ path: file, argv, count: spawns, cwd, stdout }) => window.vk.spawnBatch(file, argv, spawns, { cwd, stdout }),
    { path: workload.path, argv: workload.argv, count, cwd: DIR, stdout: workload.stdout }
  );
  if (result.firstError !== undefined)
    console.error(`${side.name} ${workload.name}: ${result.errors} errors, first ${result.firstError}`);
  return result;
}

console.log(
  `load average ${os
    .loadavg()
    .map((value) => value.toFixed(2))
    .join(" ")}, ${os.cpus().length} cores; runs ${RUNS}, spawns ${SPAWNS}, cache ${CACHE}, entry ${ENTRY}`
);
const sides: Side[] = [];
try {
  for (const [name, root] of SIDES) {
    const session = await open(root);
    await boot(session);
    sides.push({ name, session });
  }
  const warm = new Map<string, SpawnSample[][]>();
  const cold = new Map<string, SpawnSample[]>();
  let errors = 0;
  let spawned = 0;
  const key = (side: Side, workload: Workload): string => `${workload.name} | ${side.name}`;
  for (const side of sides) for (const workload of WORKLOADS) await batch(side, workload, 3);
  for (let run = 0; run < RUNS; run += 1) {
    for (const workload of WORKLOADS) {
      for (const side of run % 2 === 0 ? sides : [...sides].reverse()) {
        const result = await batch(side, workload, SPAWNS);
        errors += result.errors;
        spawned += result.samples.length;
        warm.set(key(side, workload), [...(warm.get(key(side, workload)) ?? []), [...result.samples]]);
      }
    }
    if (COLD) {
      for (const workload of WORKLOADS) {
        for (const side of run % 2 === 0 ? sides : [...sides].reverse()) {
          await side.session.page.reload();
          await bootPage(side.session.page);
          await boot(side.session);
          const result = await batch(side, workload, 1);
          errors += result.errors;
          spawned += result.samples.length;
          cold.set(key(side, workload), [...(cold.get(key(side, workload)) ?? []), ...result.samples]);
        }
      }
    }
    console.log(
      `run ${run + 1}/${RUNS}: ${[...warm].map(([name, runs]) => `${name} ${ms(quantile((runs.at(-1) ?? []).map(total), 0.5))}`).join(", ")}`
    );
  }
  const bursts = new Map<string, number[]>();
  for (let run = 0; BURST > 0 && run < RUNS; run += 1) {
    for (const workload of WORKLOADS.filter(
      (candidate) => candidate.path.startsWith("/bin/") && candidate.path !== "/bin/node"
    )) {
      for (const side of run % 2 === 0 ? sides : [...sides].reverse()) {
        const result = await side.session.page.evaluate(
          ({ path: file, argv, count }) => window.vk.burst(file, argv, count),
          { path: workload.path, argv: workload.argv, count: BURST }
        );
        errors += result.errors;
        spawned += result.reaped.length;
        bursts.set(key(side, workload), [...(bursts.get(key(side, workload)) ?? []), Math.max(...result.reaped)]);
      }
    }
  }
  console.log(`\nspawns ${spawned}, errors ${errors}`);
  for (const [name, lasts] of bursts)
    console.log(
      `burst of ${BURST} | ${name}: last reaped at median ${ms(quantile(lasts, 0.5))} ms (${ms(Math.min(...lasts))}-${ms(Math.max(...lasts))}), ${ms(quantile(lasts, 0.5) / BURST)} ms per process`
    );
  for (const workload of WORKLOADS) {
    console.log(`\n${workload.name}`);
    for (const side of sides) {
      const runs = warm.get(key(side, workload)) ?? [];
      const medians = runs.map((samples) => quantile(samples.map(total), 0.5));
      const pooled = runs.flat();
      const marked = pooled.filter((sample) => sample.marks !== undefined).length;
      const phases = PHASES.map(
        ([name, span]) =>
          `${name} ${ms(
            quantile(
              pooled.map(span).filter((value) => value !== undefined),
              0.5
            )
          )}`
      ).join(", ");
      console.log(
        `  ${side.name} warm: median ${ms(quantile(medians, 0.5))} ms (run medians ${ms(Math.min(...medians))}-${ms(Math.max(...medians))}), pooled p10 ${ms(quantile(pooled.map(total), 0.1))} p90 ${ms(quantile(pooled.map(total), 0.9))} over ${pooled.length}; ${marked} marked: ${phases}`
      );
      const colds = cold.get(key(side, workload)) ?? [];
      if (colds.length > 0) {
        const coldPhases = PHASES.map(
          ([name, span]) =>
            `${name} ${ms(
              quantile(
                colds.map(span).filter((value) => value !== undefined),
                0.5
              )
            )}`
        ).join(", ");
        console.log(
          `  ${side.name} cold: median ${ms(quantile(colds.map(total), 0.5))} ms (${ms(Math.min(...colds.map(total)))}-${ms(Math.max(...colds.map(total)))}) over ${colds.length}: ${coldPhases}`
        );
      }
    }
  }
} finally {
  for (const { session } of sides) {
    await session.browser.close();
    await session.server.close();
  }
}
