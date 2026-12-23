/**
 * `node <entry>` through the real kernel for Vite 8's entry graph and a 1,001-module synthetic
 * graph, cold (empty helper caches) and warm (helper caches filled by an earlier run), each a
 * new Node process (a fresh worker, so the browser's module map is always empty), with the
 * helper on the page so its probes can read it. Cold and warm alternate. Times include Node's
 * boot.
 * One extra traced run per graph, not reported in the timings, attributes guest-thread time to
 * V8 compile and evaluation.
 *
 *   RUNS=7 [VK_VITE_PROJECT=<dir>] node packages/module-loader/test/browser/bench.ts
 *
 * The Vite project defaults to tests/fixtures/vite-smallest, from `pnpm fetch:test-inputs`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadTree, openSession, runNode } from "./harness.ts";
import type { Session } from "./harness.ts";
import { requireTree } from "./test-inputs.ts";

const RUNS = Number(process.env["RUNS"] ?? "7");
const project = process.env["VK_VITE_PROJECT"] ?? requireTree("vite-smallest");
const MOUNT = "/workspace/bench";

type Row = Record<string, number | string | boolean>;

function median(values: readonly number[]): { readonly median: number; readonly min: number; readonly max: number } {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    median: sorted[Math.floor(sorted.length / 2)] ?? Number.NaN,
    min: sorted[0] ?? Number.NaN,
    max: sorted[sorted.length - 1] ?? Number.NaN
  };
}

function wideGraph(dir: string, modules: number): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}\n');
  for (let index = 0; index < modules; index += 1)
    fs.writeFileSync(path.join(dir, `m${index}.js`), `export const v = ${index};\n`);
  fs.writeFileSync(
    path.join(dir, "main.js"),
    `${Array.from({ length: modules }, (_value, index) => `import { v as v${index} } from "./m${index}.js";`).join("\n")}\nexport default () => ${Array.from({ length: modules }, (_value, index) => `v${index}`).join("+")};\n`
  );
}

async function measure(
  session: Session,
  graph: string,
  entry: string,
  cwd: string,
  cold: boolean,
  run: number
): Promise<Row> {
  const { page } = session;
  if (cold) await page.evaluate(() => window.vk.resetHost());
  await page.evaluate(() => window.vk.resetHostStats());
  const swBefore = await page.evaluate(() => window.vk.swStats());
  const result = await runNode(page, [entry], { cwd });
  const sw = await page.evaluate(() => window.vk.swStats());
  const host = await page.evaluate(() => window.vk.hostStats());
  const requests = sw.requests - swBefore.requests;
  const respondMs = sw.respondMs - swBefore.respondMs;
  return {
    graph,
    run,
    side: cold ? "cold" : "warm",
    ok: result.status.kind === "exited" && result.status.code === 0,
    linkMs: +result.ms.toFixed(1),
    requests,
    helperLoads: host.loads,
    cacheHits: host.cacheHits,
    helperLoadMsSum: +host.loadMs.toFixed(1),
    readMsSum: +host.readMs.toFixed(1),
    resolveMsSum: +host.resolveMs.toFixed(1),
    transformOnlyMsSum: +(host.transformMs - host.resolveMs).toFixed(1),
    swRespondMsSum: +respondMs.toFixed(1),
    swHopMsPerRequest: +((respondMs - host.loadMs) / Math.max(requests, 1)).toFixed(3),
    readKB: Math.round(host.readBytes / 1024),
    servedKB: Math.round(host.servedBytes / 1024),
    cacheEntries: host.cacheEntries,
    cacheKB: Math.round(host.cacheBytes / 1024)
  };
}

type TraceEvent = {
  readonly name?: string;
  readonly ph?: string;
  readonly ts?: number;
  readonly dur?: number;
  readonly tid?: number;
  readonly pid?: number;
  readonly args?: { readonly name?: string };
};

/** Per traced thread: busy time (union of its complete events) and time in selected V8 events, in ms. */
function traceBreakdown(trace: Buffer): string[] {
  const parsed: unknown = JSON.parse(trace.toString("utf8"));
  const events: TraceEvent[] = Array.isArray(parsed)
    ? parsed
    : typeof parsed === "object" && parsed !== null && "traceEvents" in parsed && Array.isArray(parsed.traceEvents)
      ? parsed.traceEvents
      : [];
  const names = new Map(
    events
      .filter((event) => event.name === "thread_name")
      .map((event) => [`${event.pid}:${event.tid}`, event.args?.name ?? "?"])
  );
  const byThread = new Map<string, TraceEvent[]>();
  for (const event of events) {
    if (event.ph !== "X" || event.dur === undefined || event.ts === undefined) continue;
    const key = `${event.pid}:${event.tid}`;
    byThread.set(key, [...(byThread.get(key) ?? []), event]);
  }
  const lines: string[] = [];
  for (const [key, list] of byThread) {
    const name = names.get(key) ?? key;
    if (!/DedicatedWorker|ServiceWorker|CrRendererMain/.test(name)) continue;
    list.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
    let busy = 0;
    let end = -Infinity;
    for (const event of list) {
      const start = event.ts ?? 0;
      const stop = start + (event.dur ?? 0);
      if (stop <= end) continue;
      busy += stop - Math.max(start, end);
      end = stop;
    }
    const sum = (wanted: string) =>
      list.filter((event) => event.name === wanted).reduce((total, event) => total + (event.dur ?? 0), 0) / 1000;
    lines.push(
      `${name} busy ${(busy / 1000).toFixed(1)} ms (v8.compileModule ${sum("v8.compileModule").toFixed(1)}, v8.evaluateModule ${sum("v8.evaluateModule").toFixed(1)}, V8.CompileCode ${sum("V8.CompileCode").toFixed(1)})`
    );
  }
  return lines;
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "vk-bench-"));
wideGraph(path.join(scratch, "wide"), 1000);
if (!fs.existsSync(path.join(project, "node_modules/vite/package.json")))
  throw new Error(`no node_modules/vite under ${project}`);
console.log(
  `load average ${os
    .loadavg()
    .map((value) => value.toFixed(2))
    .join(" ")}, ${os.cpus().length} cores, ${RUNS} runs per side`
);
const session = await openSession({ helper: "page" });
const { page } = session;
try {
  await loadTree(page, path.join(scratch, "wide"), `${MOUNT}/wide`);
  const graphs: Array<[string, string, string]> = [["wide-1001", `${MOUNT}/wide/main.js`, `${MOUNT}/wide`]];
  {
    await loadTree(page, path.join(project, "node_modules"), `${MOUNT}/vite/node_modules`);
    await page.evaluate(
      (dir) => window.vk.write(`${dir}/package.json`, '{"type":"module"}\n', "entries"),
      `${MOUNT}/vite`
    );
    await page.evaluate(
      (dir) =>
        window.vk.write(
          `${dir}/entry.js`,
          'import * as vite from "vite";\nconsole.log(Object.keys(vite).length);\n',
          "entries"
        ),
      `${MOUNT}/vite`
    );
    graphs.push(["vite-8", `${MOUNT}/vite/entry.js`, `${MOUNT}/vite`]);
  }
  const rows: Row[] = [];
  for (const [graph, entry, options] of graphs) {
    await measure(session, graph, entry, options, true, -1);
    for (let run = 0; run < RUNS; run += 1) {
      for (const cold of [true, false]) {
        const row = await measure(session, graph, entry, options, cold, run);
        rows.push(row);
        console.log(JSON.stringify(row));
      }
    }
    for (const side of ["cold", "warm"]) {
      const picked = rows.filter((row) => row["graph"] === graph && row["side"] === side);
      const failures = picked.filter((row) => row["ok"] !== true).length;
      const stat = (key: string) => median(picked.map((row) => Number(row[key])));
      const link = stat("linkMs");
      console.log(
        `SUMMARY ${graph} ${side}: link ${link.median} ms (min ${link.min}, max ${link.max}, n=${picked.length}, failures ${failures}); ` +
          `requests ${stat("requests").median}, helper cache hits ${stat("cacheHits").median}, cache ${stat("cacheEntries").median} entries ${stat("cacheKB").median} KB for ${stat("readKB").median} KB read`
      );
    }
    const replays: Array<{
      readonly requests: number;
      readonly cold: Record<string, number>;
      readonly warm: Record<string, number>;
    }> = [];
    for (let run = 0; run < RUNS; run += 1) {
      await measure(session, graph, entry, options, true, -3);
      replays.push(await page.evaluate(() => window.vk.replay()));
    }
    const replayStat = (pass: "cold" | "warm", key: string) => {
      const value = median(replays.map((replay) => replay[pass][key] ?? Number.NaN));
      return `${value.median.toFixed(1)} (${value.min.toFixed(1)}-${value.max.toFixed(1)})`;
    };
    const show = (pass: "cold" | "warm") =>
      `wall ${replayStat(pass, "wallMs")} ms; read ${replayStat(pass, "readMs")}, resolve ${replayStat(pass, "resolveMs")}, transform ${replayStat(pass, "transformOnlyMs")}`;
    console.log(
      `REPLAY ${graph}: ${replays[0]?.requests} requests one at a time on a fresh helper, n=${replays.length}, median (min-max). cold: ${show("cold")}. warm: ${show("warm")}`
    );
    const probeUrl =
      graph === "vite-8" ? `/__vfs${MOUNT}/vite/node_modules/vite/dist/node/index.js` : `/__vfs${MOUNT}/wide/m1.js`;
    const hop = await page.evaluate(([url, count]) => window.vk.hopProbe(url, count), [probeUrl, 200] as const);
    console.log(
      `HOP ${graph}: serial fetch through the service worker ${hop.fetchMs.toFixed(3)} ms per request, of which the helper ${hop.helperMs.toFixed(3)} ms (warm cache hit)`
    );
    if (graph === "vite-8") {
      for (const file of [
        "@rolldown/binding-wasm32-wasi/rolldown-binding.wasm32-wasi.wasm",
        "vite/dist/node/chunks/node.js"
      ]) {
        const probe = await page.evaluate(
          (target) => window.vk.largeFileProbe(target),
          `${MOUNT}/vite/node_modules/${file}`
        );
        console.log(
          `LARGE ${file}: ${(probe.bytes / 1e6).toFixed(2)} MB; helper raw ${probe.helperRawMs.toFixed(1)} ms (read through syscalls ${probe.helperReadMs.toFixed(1)} ms, ${(probe.bytes / 1e6 / (probe.helperReadMs / 1000)).toFixed(0)} MB/s), ` +
            `fetch through the service worker ${probe.fetchRawMs.toFixed(1)} ms, served as a transformed module ${probe.helperModuleMs.toFixed(1)} ms`
        );
      }
    }
    await page.evaluate(() => window.vk.resetHost());
    await session.browser.startTracing(page, {
      categories: ["toplevel", "v8", "disabled-by-default-v8.compile", "devtools.timeline", "loading", "blink"]
    });
    const traced = await measure(session, graph, entry, options, true, -2);
    const trace = await session.browser.stopTracing();
    const breakdown = traceBreakdown(trace);
    console.log(`TRACE ${graph} cold (one traced run, link ${traced["linkMs"]} ms):\n  ${breakdown.join("\n  ")}`);
  }
} finally {
  await session.close();
  fs.rmSync(scratch, { recursive: true, force: true });
}
