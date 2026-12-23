/**
 * Real npm against registry.npmjs.org, in Chrome and on the host, alternating, for one dependency
 * set: each round installs on the host (Node 26.15.1's npm with --os=linux --cpu=wasm32, the
 * guest's platform) and then in the guest, and compares the node_modules trees (paths, kinds,
 * modes, bytes, link targets) and package-lock.json. Local only: it uses the internet.
 *
 *   SET=ms|vite-react|next15 ROUNDS=3 CACHE=cold|warm node packages/module-loader/test/browser/npm-compare.ts
 *
 * The guest runs on a persistent Chrome profile with `/` in OPFS. Results go to $SCRATCH/results;
 * SCRATCH defaults to a directory under the OS temp dir, one per checkout.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { openSession } from "./harness.ts";
import type { NodeRun, TreeEntry } from "./page.ts";
import { scratchDir } from "./test-inputs.ts";

const SCRATCH = process.env["SCRATCH"] ?? scratchDir("npm-compare");
const HOST_NODE = process.execPath;
const HOST_NPM = path.resolve(path.dirname(HOST_NODE), "../lib/node_modules/npm/bin/npm-cli.js");
const REGISTRY = "https://registry.npmjs.org/";
const SETS: Record<string, Record<string, unknown>> = {
  ms: { name: "set-ms", version: "1.0.0", private: true, dependencies: { ms: "2.1.3" } },
  "vite-react": JSON.parse(
    fs.readFileSync(path.resolve(import.meta.dirname, "../../../../tests/fixtures/vite-react/package.json"), "utf8")
  ) as Record<string, unknown>,
  next15: {
    name: "set-next15",
    version: "1.0.0",
    private: true,
    dependencies: { next: "^15", react: "^19", "react-dom": "^19" }
  }
};
const set = process.env["SET"] ?? "ms";
const rounds = Number(process.env["ROUNDS"] ?? "1");
const cache = process.env["CACHE"] ?? "cold";
const manifest = SETS[set];
if (manifest === undefined) throw new Error(`unknown SET ${set}`);
const GUEST_APP = "/workspace/app";
const GUEST_ENV = ["HOME=/home/user", "PATH=/home/user/.local/bin:/usr/bin:/bin", "TERM=dumb"];
const results = path.join(SCRATCH, "results");
fs.mkdirSync(results, { recursive: true });

type Tree = Record<string, TreeEntry>;

function hostTree(dir: string, relative = "", out: Tree = {}): Tree {
  for (const name of fs.readdirSync(path.join(dir, relative)).sort()) {
    const child = relative === "" ? name : `${relative}/${name}`;
    const full = path.join(dir, child);
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) out[child] = { kind: "link", target: fs.readlinkSync(full) };
    else if (stat.isDirectory()) {
      out[child] = { kind: "dir", mode: stat.mode & 0o7777 };
      hostTree(dir, child, out);
    } else
      out[child] = {
        kind: "file",
        mode: stat.mode & 0o7777,
        sha256: crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex")
      };
  }
  return out;
}

function diffTrees(host: Tree, guest: Tree): string[] {
  const out: string[] = [];
  for (const key of new Set([...Object.keys(host), ...Object.keys(guest)])) {
    const a = JSON.stringify(host[key]);
    const b = JSON.stringify(guest[key]);
    if (a !== b) out.push(`${key}: host ${a ?? "absent"} guest ${b ?? "absent"}`);
  }
  return out.sort();
}

type Timing = Record<string, number>;

function hostInstall(round: number): {
  readonly ms: number;
  readonly status: number | null;
  readonly timing: Timing;
  readonly tree: Tree;
  readonly lock: string;
  readonly stderr: string;
} {
  const app = path.join(SCRATCH, "host", set, "app");
  const home = path.join(SCRATCH, "host", "home");
  const npmCache = path.join(SCRATCH, "host", "cache", set);
  const logs = path.join(SCRATCH, "host", "logs", `${set}-${cache}-${round}`);
  fs.rmSync(app, { recursive: true, force: true });
  if (cache === "cold") fs.rmSync(npmCache, { recursive: true, force: true });
  for (const dir of [app, home, npmCache, logs]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(SCRATCH, "host", "empty-userconfig"), "");
  fs.writeFileSync(path.join(SCRATCH, "host", "empty-globalconfig"), "");
  fs.writeFileSync(path.join(app, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  const env = {
    HOME: home,
    PATH: `${path.dirname(HOST_NODE)}:/usr/bin:/bin`,
    npm_config_userconfig: path.join(SCRATCH, "host", "empty-userconfig"),
    npm_config_globalconfig: path.join(SCRATCH, "host", "empty-globalconfig"),
    npm_config_cache: npmCache,
    npm_config_registry: REGISTRY,
    npm_config_audit: "false",
    npm_config_update_notifier: "false"
  };
  const started = performance.now();
  const run = spawnSync(
    HOST_NODE,
    [HOST_NPM, "install", "--os=linux", "--cpu=wasm32", "--timing", `--logs-dir=${logs}`],
    { cwd: app, env, encoding: "utf8" }
  );
  const ms = performance.now() - started;
  const timingFile = fs.readdirSync(logs).find((file) => file.endsWith("timing.json"));
  const timing =
    timingFile === undefined
      ? {}
      : ((JSON.parse(fs.readFileSync(path.join(logs, timingFile), "utf8")) as { timers: Timing }).timers ?? {});
  return {
    ms,
    status: run.status,
    timing,
    tree: hostTree(path.join(app, "node_modules")),
    lock: fs.readFileSync(path.join(app, "package-lock.json"), "utf8"),
    stderr: run.stderr
  };
}

/** Wall time some fetch was in flight: the union of every request's interval. */
function busyMs(intervals: readonly (readonly [number, number])[]): number {
  let total = 0;
  let end = -Infinity;
  for (const [start, stop] of [...intervals].sort((a, b) => a[0] - b[0])) {
    if (stop <= end) continue;
    total += stop - Math.max(start, end);
    end = stop;
  }
  return total;
}

const profileDir = path.join(SCRATCH, "chrome-profile");
// A fixed page origin: the registry's CDN keys its cache on the Origin header, so a new origin misses it.
const session = await openSession(
  { network: {}, storage: { kind: "opfs", project: `npm-${set}` } },
  { runtimeCache: "immutable", port: Number(process.env["PORT"] ?? "4317") },
  { profileDir }
);
const { page } = session;
const sh = (command: string, cwd = GUEST_APP): Promise<NodeRun> =>
  page.evaluate(([line, env, dir]) => window.vk.exec("/bin/sh", ["sh", "-c", line], { cwd: dir, env }), [
    command,
    GUEST_ENV,
    cwd
  ] as const);
const cdp = await session.browser.newBrowserCDPSession();

/** Resident memory of every Chrome process, sampled every 250 ms while `work` runs: the peak sum. */
async function peakRss<T>(work: () => Promise<T>): Promise<{ readonly value: T; readonly peakMb: number }> {
  const { processInfo } = (await cdp.send("SystemInfo.getProcessInfo")) as { processInfo: { id: number }[] };
  const pids = processInfo.map((info) => info.id).join(",");
  let peak = 0;
  const timer = setInterval(() => {
    const ps = spawnSync("ps", ["-o", "rss=", "-p", pids], { encoding: "utf8" });
    peak = Math.max(
      peak,
      ps.stdout.split("\n").reduce((sum, line) => sum + (Number(line.trim()) || 0), 0)
    );
  }, 250);
  try {
    return { value: await work(), peakMb: peak / 1024 };
  } finally {
    clearInterval(timer);
  }
}

type ProfileNode = {
  readonly id: number;
  readonly callFrame: { readonly functionName: string; readonly url: string; readonly lineNumber: number };
};
type TraceEvent = {
  readonly name: string;
  readonly pid: number;
  readonly tid: number;
  readonly id?: string;
  readonly args?: {
    readonly data?: {
      readonly cpuProfile?: { readonly nodes?: ProfileNode[]; readonly samples?: number[] };
      readonly timeDeltas?: number[];
    };
  };
};

/** Self time per function on each thread, from the V8 sampling profiler's chunks in a Chrome trace. */
function profileBreakdown(trace: Buffer): string[] {
  const events = (JSON.parse(trace.toString("utf8")) as { traceEvents: TraceEvent[] }).traceEvents;
  const nodes = new Map<string, Map<number, ProfileNode>>();
  const self = new Map<string, Map<string, number>>();
  for (const event of events) {
    if (event.name !== "ProfileChunk") continue;
    const profile = `${event.pid}:${event.id ?? ""}`;
    const known = nodes.get(profile) ?? new Map<number, ProfileNode>();
    nodes.set(profile, known);
    for (const node of event.args?.data?.cpuProfile?.nodes ?? []) known.set(node.id, node);
    const samples = event.args?.data?.cpuProfile?.samples ?? [];
    const deltas = event.args?.data?.timeDeltas ?? [];
    const totals = self.get(profile) ?? new Map<string, number>();
    self.set(profile, totals);
    samples.forEach((id, index) => {
      const frame = known.get(id)?.callFrame;
      const key =
        frame === undefined
          ? "?"
          : `${frame.functionName || "(anonymous)"} ${(frame.url ?? "").replace(/^.*\/(node_modules|packages)\//, "$1/")}:${frame.lineNumber}`;
      totals.set(key, (totals.get(key) ?? 0) + (deltas[index] ?? 0) / 1000);
    });
  }
  return [...self.entries()].flatMap(([profile, totals]) => {
    const sum = [...totals.values()].reduce((a, b) => a + b, 0);
    if (sum < 500) return [];
    const top = [...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25);
    return [
      `profile ${profile}: ${sum.toFixed(0)} ms sampled`,
      ...top.map(
        ([key, ms]) => `  ${ms.toFixed(0).padStart(6)} ms ${((ms / sum) * 100).toFixed(1).padStart(5)}% ${key}`
      )
    ];
  });
}

try {
  await page.evaluate(() => window.vk.installNpm());
  for (let round = 1; round <= rounds; round += 1) {
    const host = hostInstall(round);
    await sh(
      `rm -rf ${GUEST_APP} /tmp/npm-logs${cache === "cold" ? " /home/user/.npm/_cacache" : ""} && mkdir -p ${GUEST_APP}`,
      "/workspace"
    );
    await page.evaluate(([file, text]) => window.vk.write(file, text), [
      `${GUEST_APP}/package.json`,
      `${JSON.stringify(manifest, null, 2)}\n`
    ] as const);
    await page.evaluate(() => window.vk.sync());
    await page.evaluate(() => window.vk.takeNetEvents());
    const before = await page.evaluate(() => Promise.all([window.vk.kernelStats(), window.vk.storageStats()]));
    const startedAt = Date.now();
    const tracing = process.env["TRACE"] === "1" && round === 1;
    if (tracing)
      await session.browser.startTracing(page, { categories: ["disabled-by-default-v8.cpu_profiler", "toplevel"] });
    const { value: guest, peakMb } = await peakRss(() => sh("npm install --timing --logs-dir=/tmp/npm-logs"));
    if (tracing) {
      const breakdown = profileBreakdown(await session.browser.stopTracing());
      fs.writeFileSync(path.join(results, `${set}-${cache}-profile.txt`), `${breakdown.join("\n")}\n`);
      console.log(breakdown.join("\n"));
    }
    const after = await page.evaluate(() => Promise.all([window.vk.kernelStats(), window.vk.storageStats()]));
    const events = await page.evaluate(() => window.vk.takeNetEvents());
    const fetched = events.flatMap((event) => (event.kind === "fetched" ? [event] : []));
    const timingText = (await sh("cat /tmp/npm-logs/*timing.json", "/workspace")).stdout;
    const guestTiming = timingText === "" ? {} : ((JSON.parse(timingText) as { timers: Timing }).timers ?? {});
    const guestTree = await page.evaluate((dir) => window.vk.tree(dir), `${GUEST_APP}/node_modules`);
    const guestLock = await page
      .evaluate((file) => window.vk.readText(file), `${GUEST_APP}/package-lock.json`)
      .catch(() => "");
    const differences = diffTrees(host.tree, guestTree);
    const device = (stats: (typeof before)[1]) => Object.values(stats.device ?? {}).reduce((sum, op) => sum + op.ms, 0);
    const summary = {
      set,
      cache,
      round,
      at: new Date(startedAt).toISOString(),
      host: {
        ms: Math.round(host.ms),
        status: host.status,
        timing: host.timing,
        entries: Object.keys(host.tree).length
      },
      guest: {
        ms: Math.round(guest.ms),
        status: guest.status,
        timing: guestTiming,
        entries: Object.keys(guestTree).length,
        requests: fetched.length,
        refused: events.length - fetched.length,
        bytes: fetched.reduce((sum, event) => sum + event.bytes, 0),
        networkBusyMs: Math.round(
          busyMs(fetched.map((event) => [event.startedAt, event.startedAt + event.totalMs] as const))
        ),
        kernelCalls: after[0].calls - before[0].calls,
        deviceMs: Math.round(device(after[1]) - device(before[1])),
        peakChromeRssMb: Math.round(peakMb),
        pageLateMs: Math.round(guest.page.lateMs)
      },
      sameLock: host.lock === guestLock,
      treeDifferences: differences.length,
      firstDifferences: differences.slice(0, 20),
      guestStderr: guest.stderr.slice(-2000),
      hostStderr: host.stderr.slice(-1000)
    };
    const requests = fetched.map((event) => ({
      url: event.url.replace(REGISTRY, "/"),
      status: event.status,
      startedAt: Math.round(event.startedAt),
      headersMs: Math.round(event.headersMs),
      totalMs: Math.round(event.totalMs),
      bytes: event.bytes
    }));
    fs.appendFileSync(path.join(results, `${set}-${cache}.jsonl`), `${JSON.stringify({ ...summary, requests })}\n`);
    console.log(
      JSON.stringify({
        ...summary,
        host: { ...summary.host, timing: undefined },
        guest: { ...summary.guest, timing: undefined }
      })
    );
    if (differences.length > 0 || !summary.sameLock)
      fs.writeFileSync(
        path.join(results, `${set}-${cache}-${round}-diff.txt`),
        `${differences.join("\n")}\n--- host lock\n${host.lock}\n--- guest lock\n${guestLock}\n`
      );
  }
  if (process.env["AFTER"] !== undefined) {
    const fixture = path.resolve(import.meta.dirname, "../../../../tests/fixtures", set);
    if (fs.existsSync(fixture)) {
      await page.evaluate(([from, to]) => window.vk.load(from, to), [fixture, GUEST_APP] as const);
      fs.cpSync(fixture, path.join(SCRATCH, "host", set, "app"), { recursive: true });
    }
    for (const command of process.env["AFTER"].split(";")) {
      const run = await sh(command);
      console.log(
        `$ ${command}: ${JSON.stringify(run.status)} in ${run.ms.toFixed(0)} ms\n${run.stdout.slice(-1500)}\n${run.stderr.slice(-1500)}`
      );
    }
    if (process.env["BUILD"] === "1") {
      // The host builds natively (its own platform's rolldown and lightningcss); the design records wasm and native output as identical.
      const hostApp = path.join(SCRATCH, "host", `${set}-native`);
      fs.rmSync(hostApp, { recursive: true, force: true });
      fs.cpSync(path.resolve(import.meta.dirname, "../../../../tests/fixtures", set), hostApp, { recursive: true });
      const hostEnv = {
        HOME: path.join(SCRATCH, "host", "home"),
        PATH: `${path.dirname(HOST_NODE)}:/usr/bin:/bin`,
        npm_config_userconfig: path.join(SCRATCH, "host", "empty-userconfig"),
        npm_config_globalconfig: path.join(SCRATCH, "host", "empty-globalconfig"),
        npm_config_cache: path.join(SCRATCH, "host", "cache", set),
        npm_config_registry: REGISTRY,
        npm_config_audit: "false",
        npm_config_update_notifier: "false"
      };
      spawnSync(HOST_NODE, [HOST_NPM, "install"], { cwd: hostApp, encoding: "utf8", env: hostEnv });
      const built = spawnSync(HOST_NODE, ["node_modules/vite/bin/vite.js", "build"], {
        cwd: hostApp,
        encoding: "utf8",
        env: { PATH: hostEnv.PATH }
      });
      const differences = diffTrees(
        hostTree(path.join(hostApp, "dist")),
        await page.evaluate((dir) => window.vk.tree(dir), `${GUEST_APP}/dist`)
      );
      console.log(
        `host vite build: ${built.status}; dist differences: ${differences.length}\n${differences.slice(0, 10).join("\n")}`
      );
    }
  }
} finally {
  await session.close();
}
