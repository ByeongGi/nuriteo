/**
 * The Next.js journey's timings on host Node v24.17.0 and in Chrome on the virtual kernel, run by
 * run, alternating sides, from the same local registry and fixture. Host Node is forced onto the
 * wasm SWC (NEXT_TEST_WASM=1) the guest gets on its own. Chrome runs on a persistent profile.
 * Prints the median and range of each step per side and the guest tab's peak resident memory.
 *
 *   node packages/browser-host/test/preview/next-bench.ts [runs]
 */
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";
import type { Page } from "@playwright/test";

import { startFakeRegistry } from "../../../module-loader/test/browser/npm-registry.ts";
import { missingTarballs, NEXT_FIXTURE, nextRegistryPackages } from "../../../module-loader/test/browser/next-tarballs.ts";

const RUNS = Number(process.argv[2] ?? 3);
const SCRATCH = process.env["VK_NEXT_BENCH_DIR"] ?? "/private/tmp/claude-501/s/683499648818/scratchpad/vk-next/bench";
const NODE_BIN = process.execPath;
const NPM_CLI = path.join(path.dirname(NODE_BIN), "../lib/node_modules/npm/bin/npm-cli.js");
const HOST_PORT = 4420;
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
/** Waits this long on the host after the first page before editing, as the guest test's other steps take that long. */
const SETTLE_MS = Number(process.env["VK_NEXT_BENCH_SETTLE_MS"] ?? 0);
const SIDES = process.env["VK_NEXT_BENCH_SIDES"] ?? "host,guest";
const STEPS = ["install", "devReady", "devFirstPage", "fastRefresh", "serverEdit", "build", "startReady", "startFirstPage"] as const;
type Timings = Partial<Record<(typeof STEPS)[number], number>>;

if (missingTarballs().length > 0) throw new Error("the Next tarball cache is incomplete; run next-tarballs.ts first");
fs.mkdirSync(SCRATCH, { recursive: true });
/** Its own registry for host npm, whose packuments name tarballs on 127.0.0.1; the guest's names registry.localhost. */
const registry = await startFakeRegistry("127.0.0.1", nextRegistryPackages());
const registryUrl = registry.url;

function copyFixture(into: string): void {
  fs.rmSync(into, { recursive: true, force: true });
  fs.cpSync(NEXT_FIXTURE, into, { recursive: true, filter: (from) => !/\/(\.tarballs|node_modules|\.next)(\/|$)|tarballs\.json$|README\.md$/.test(from) });
}

/** Runs to exit without blocking this process's event loop, which serves the registry. */
function execute(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(NODE_BIN, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.once("exit", (code) => resolve({ code, output }));
  });
}

function waitForLine(child: ChildProcess, pattern: RegExp): Promise<void> {
  return new Promise((resolve, reject) => {
    let text = "";
    const onData = (chunk: Buffer): void => {
      text += chunk.toString();
      if (pattern.test(text)) {
        child.stdout?.off("data", onData);
        resolve();
      }
    };
    child.stdout?.on("data", onData);
    child.once("exit", (code) => reject(new Error(`exited ${code} before ${pattern}:\n${text}`)));
  });
}

function stop(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once("exit", () => resolve());
    process.kill(-(child.pid ?? 0), "SIGTERM");
  });
}

async function pageTimings(page: Page, url: string): Promise<number> {
  const started = Date.now();
  await page.goto(url);
  await page.waitForFunction(() => document.querySelector("#title")?.textContent === "hello from next", undefined, { polling: 100, timeout: 300_000 });
  return Date.now() - started;
}

function changeTime(page: Page, selector: string, pattern: string): Promise<number> {
  return page.evaluate(
    ([sel, expected]) =>
      new Promise<number>((resolve) => {
        const observer = new MutationObserver(() => {
          if (!new RegExp(expected).test(document.querySelector(sel)?.textContent ?? "")) return;
          observer.disconnect();
          resolve(Date.now());
        });
        observer.observe(document, { subtree: true, childList: true, characterData: true });
      }),
    [selector, pattern] as const
  );
}

async function hostRun(run: number): Promise<Timings> {
  const dir = path.join(SCRATCH, `host-${run}`);
  const home = path.join(SCRATCH, `host-home-${run}`);
  fs.rmSync(home, { recursive: true, force: true });
  fs.mkdirSync(home, { recursive: true });
  copyFixture(dir);
  fs.writeFileSync(path.join(dir, ".npmrc"), `registry=${registryUrl}\nstrict-ssl=false\n`);
  fs.writeFileSync(path.join(home, "npmrc"), "");
  const env = {
    PATH: `${path.dirname(NODE_BIN)}:/usr/bin:/bin`,
    HOME: home,
    npm_config_userconfig: path.join(home, "npmrc"),
    npm_config_cache: path.join(home, "npm-cache"),
    npm_config_registry: registryUrl,
    NEXT_TELEMETRY_DISABLED: "1",
    NEXT_TEST_WASM: "1",
    NODE_TLS_REJECT_UNAUTHORIZED: "0",
    // next dev posts its version to registry.npmjs.org's advisory endpoint; the guest's policy refuses
    // that request, so the host's fetch goes to a closed port and fails the same way.
    NODE_USE_ENV_PROXY: "1",
    HTTPS_PROXY: "http://127.0.0.1:9",
    NO_PROXY: "127.0.0.1,localhost"
  };
  const timings: Timings = {};
  const installStart = Date.now();
  const install = await execute([NPM_CLI, "install", "--no-audit", "--no-fund"], dir, env);
  if (install.code !== 0) throw new Error(`host npm install: ${install.output}`);
  timings.install = Date.now() - installStart;

  const next = path.join(dir, "node_modules/next/dist/bin/next");
  const dev = spawn(NODE_BIN, [next, "dev", "--webpack", "--port", String(HOST_PORT)], { cwd: dir, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const devStart = Date.now();
  await waitForLine(dev, /Ready in/);
  timings.devReady = Date.now() - devStart;
  const browser = await chromium.launch({ headless: true, executablePath: CHROME });
  try {
    const page = await browser.newPage();
    timings.devFirstPage = await pageTimings(page, `http://localhost:${HOST_PORT}/`);
    await page.waitForFunction(() => {
      document.querySelector<HTMLButtonElement>("#counter")?.click();
      return /^count:[1-9]/.test(document.querySelector("#counter")?.textContent ?? "");
    }, undefined, { polling: 250, timeout: 120_000 });
    await page.waitForTimeout(SETTLE_MS);
    const counter = path.join(dir, "app/counter.tsx");
    const original = fs.readFileSync(counter, "utf8");
    const refreshed = changeTime(page, "#counter", "^clicks:");
    const sent = Date.now();
    fs.writeFileSync(counter, original.replace('const label = "count";', 'const label = "clicks";'));
    timings.fastRefresh = (await refreshed) - sent;
    const pageFile = path.join(dir, "app/page.tsx");
    const pageSource = fs.readFileSync(pageFile, "utf8");
    const edited = changeTime(page, "#title", "^edited on the server$");
    const serverSent = Date.now();
    fs.writeFileSync(pageFile, pageSource.replace("hello from next", "edited on the server"));
    timings.serverEdit = (await edited) - serverSent;
    fs.writeFileSync(pageFile, pageSource);
    fs.writeFileSync(counter, original);
  } finally {
    await stop(dev);
    await browser.close();
  }

  const buildStart = Date.now();
  const build = await execute([next, "build", "--webpack"], dir, env);
  if (build.code !== 0) throw new Error(`host next build: ${build.output}`);
  timings.build = Date.now() - buildStart;

  const start = spawn(NODE_BIN, [next, "start", "--port", String(HOST_PORT + 1)], { cwd: dir, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const startAt = Date.now();
  await waitForLine(start, /Ready in/);
  timings.startReady = Date.now() - startAt;
  const startBrowser = await chromium.launch({ headless: true, executablePath: CHROME });
  try {
    timings.startFirstPage = await pageTimings(await startBrowser.newPage(), `http://localhost:${HOST_PORT + 1}/`);
  } finally {
    await stop(start);
    await startBrowser.close();
  }
  return timings;
}

/** Resident memory of the Chrome renderer and GPU processes using `profile`, summed, in bytes. */
function chromeResident(profile: string): number {
  const ps = spawnSync("ps", ["-axo", "rss=,command="], { encoding: "utf8" }).stdout;
  return ps
    .split("\n")
    .filter((line) => line.includes(`--user-data-dir=${profile}`) && /--type=(renderer|gpu-process|utility)/.test(line))
    .reduce((total, line) => total + Number(line.trim().split(/\s+/)[0] ?? 0) * 1024, 0);
}

async function guestRun(run: number): Promise<Timings & { peakBytes: number }> {
  const profile = path.join(SCRATCH, "chrome-profile");
  const out = path.join(SCRATCH, `guest-${run}.json`);
  fs.rmSync(out, { force: true });
  const child = spawn(NODE_BIN, [path.join(import.meta.dirname, "next.test.ts")], {
    env: { ...process.env, VK_PROFILE: profile, VK_NEXT_TIMINGS: out },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let log = "";
  child.stdout.on("data", (chunk: Buffer) => (log += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (log += chunk.toString()));
  let peakBytes = 0;
  const sampler = setInterval(() => (peakBytes = Math.max(peakBytes, chromeResident(profile))), 500);
  const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
  clearInterval(sampler);
  if (code !== 0 || !fs.existsSync(out)) throw new Error(`guest run ${run} failed:\n${log}`);
  return { ...(JSON.parse(fs.readFileSync(out, "utf8")) as Timings), peakBytes };
}

const summary = (values: readonly number[]): string => {
  const sorted = [...values].sort((a, b) => a - b);
  const median = sorted.length % 2 === 1 ? (sorted[(sorted.length - 1) / 2] ?? 0) : ((sorted[sorted.length / 2 - 1] ?? 0) + (sorted[sorted.length / 2] ?? 0)) / 2;
  return `${median.toFixed(0)} (${(sorted[0] ?? 0).toFixed(0)}..${(sorted.at(-1) ?? 0).toFixed(0)})`;
};

const host: Timings[] = [];
const guest: (Timings & { peakBytes: number })[] = [];
try {
  for (let run = 1; run <= RUNS; run += 1) {
    const order = run % 2 === 1 ? ["host", "guest"] : ["guest", "host"];
    for (const side of order.filter((name) => SIDES.includes(name))) {
      if (side === "host") host.push(await hostRun(run));
      else guest.push(await guestRun(run));
    }
    console.log(`run ${run}: host ${JSON.stringify(host.at(-1))}\n       guest ${JSON.stringify(guest.at(-1))}`);
  }
  console.log(`\n${RUNS} runs each, median (min..max) in ms`);
  for (const step of STEPS) console.log(`  ${step.padEnd(15)} host ${summary(host.map((t) => t[step] ?? NaN)).padEnd(22)} guest ${summary(guest.map((t) => t[step] ?? NaN))}`);
  console.log(`  guest tab peak resident memory: ${summary(guest.map((t) => t.peakBytes / 2 ** 20))} MiB`);
} finally {
  await registry.close();
}
