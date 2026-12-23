/**
 * The preview's costs in Chrome, each side alternated per round, against the same guest server
 * reached guest to guest and against host Node serving on localhost to a plain Chrome tab:
 * requests per second for a small response (1 and 16 in flight), a 100 MB download, the React
 * fixture's dev page cold and warm, and HMR latency from file write to DOM change.
 *
 *   ROUNDS=5 node packages/browser-host/test/preview/bench.ts
 */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Frame, Page } from "@playwright/test";

import { loadTree } from "../../../module-loader/test/browser/harness.ts";
import { requireTree, scratchDir } from "../../../module-loader/test/browser/test-inputs.ts";
import { openPreviewSession } from "./harness.ts";

const OUT = scratchDir("preview-bench");
/** tests/fixtures/vite-react-kernel, installed by `pnpm fetch:test-inputs`. */
const REACT = process.env["VK_VITE_REACT"] ?? requireTree("vite-react-kernel");
const ROUNDS = Number(process.env["ROUNDS"] ?? 5);
const GUEST_PORT = 3100;
const HOST_PORT = 18_431;
const HOST_VITE = 18_432;
const SMALL_REQUESTS = 2_000;
const HUNDRED_MB = 100 * 1024 * 1024;
const STANDINS = "/workspace/vk-standins.cjs";
const STANDIN_SOURCE = `
const Module = require("node:module");
const unavailable = () => { throw new Error("http2 is a stand-in"); };
const http2 = { constants: {}, createServer: unavailable, createSecureServer: unavailable, connect: unavailable };
const load = Module._load;
Module._load = function (request, ...rest) { return request === "node:http2" || request === "http2" ? http2 : Reflect.apply(load, this, [request, ...rest]); };
`;

const SERVER = `
const http = require('node:http');
const port = Number(process.argv[2] ?? process.argv[1]);
const chunk = Buffer.alloc(65536, 7);
http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/small') return res.end('ok');
  if (url.pathname === '/big') {
    const total = Number(url.searchParams.get('n'));
    let sent = 0;
    res.setHeader('content-length', total);
    const pump = () => {
      while (sent < total) {
        const n = Math.min(chunk.length, total - sent);
        sent += n;
        if (!res.write(n === chunk.length ? chunk : chunk.subarray(0, n))) return res.once('drain', pump);
      }
      res.end();
    };
    return pump();
  }
  res.setHeader('content-type', 'text/html');
  res.end('<!doctype html><title>bench</title><p>bench</p>');
}).listen(port);
`;

/** A guest client against the guest server: requests per second with keep-alive, or one download. */
const CLIENT = `
const http = require('node:http');
const [mode, a, b] = process.argv.slice(2);
const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
const get = (path) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: ${GUEST_PORT}, path, agent }, (res) => {
  let length = 0;
  res.on('data', (d) => (length += d.length)).on('end', () => resolve({ status: res.statusCode, length }));
}).on('error', reject));
(async () => {
  const started = performance.now();
  if (mode === 'rps') {
    const total = Number(a), concurrency = Number(b);
    let next = 0, errors = 0;
    await Promise.all(Array.from({ length: concurrency }, async () => { while (next < total) { next++; const r = await get('/small'); if (r.status !== 200 || r.length !== 2) errors++; } }));
    console.log(JSON.stringify({ value: total / ((performance.now() - started) / 1000), errors }));
  } else {
    const r = await get('/big?n=' + a);
    console.log(JSON.stringify({ value: performance.now() - started, errors: r.length === Number(a) ? 0 : 1 }));
  }
  agent.destroy();
})();
`;

type Sample = { readonly value: number; readonly errors: number };

/** Requests per second for `/small` from a page or frame: `concurrency` loops sharing `total` requests. */
function pageRps(target: Page | Frame, total: number, concurrency: number): Promise<Sample> {
  return target.evaluate(
    async ([count, loops]) => {
      let next = 0;
      let errors = 0;
      const started = performance.now();
      await Promise.all(
        Array.from({ length: loops }, async () => {
          while (next < count) {
            next += 1;
            const response = await fetch("/small", { cache: "no-store" });
            if (response.status !== 200 || (await response.text()) !== "ok") errors += 1;
          }
        })
      );
      return { value: count / ((performance.now() - started) / 1000), errors };
    },
    [total, concurrency] as const
  );
}

function pageDownload(target: Page | Frame, bytes: number): Promise<Sample> {
  return target.evaluate(async (n) => {
    const started = performance.now();
    const reader = (await fetch(`/big?n=${n}`, { cache: "no-store" })).body!.getReader();
    let length = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
    }
    return { value: performance.now() - started, errors: length === n ? 0 : 1 };
  }, bytes);
}

async function guestClient(page: Page, args: readonly string[]): Promise<Sample> {
  const run = await page.evaluate((argv) => window.vk.node(argv), ["/workspace/bench-client.js", ...args]);
  if (run.status.kind !== "exited" || run.status.code !== 0) return { value: Number.NaN, errors: 1 };
  return JSON.parse(run.stdout) as Sample;
}

/** Wall time from navigation to `#app` showing `label:<n>`, and how many resources the page fetched. */
async function loadPage(
  navigate: () => Promise<Frame | Page>,
  label: string
): Promise<{ ms: number; resources: number }> {
  const started = Date.now();
  const target = await navigate();
  await target.waitForFunction(
    (expected) => new RegExp(`^${expected}:\\d+$`).test(document.querySelector("#app")?.textContent ?? ""),
    label,
    { polling: 10, timeout: 120_000 }
  );
  const ms = Date.now() - started;
  return { ms, resources: await target.evaluate(() => performance.getEntriesByType("resource").length) };
}

/** Wall time from a write to the DOM showing it, watched from inside the page. */
async function hmr(target: Page | Frame, write: () => Promise<void> | void, expected: string): Promise<number> {
  const landed = target.evaluate(
    (text) =>
      new Promise<number>((resolve) => {
        const observer = new MutationObserver(() => {
          if (document.querySelector("#app")?.textContent?.startsWith(`${text}:`) !== true) return;
          observer.disconnect();
          resolve(Date.now());
        });
        observer.observe(document.body, { subtree: true, childList: true, characterData: true });
      }),
    expected
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  const sent = Date.now();
  await write();
  return (await landed) - sent;
}

function startHost(args: readonly string[], cwd: string): ChildProcess {
  return spawn(process.execPath, args, { cwd, stdio: ["ignore", "ignore", "inherit"] });
}

async function until(check: () => Promise<boolean>, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check().catch(() => false))) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const results = new Map<string, number[]>();
const errors = new Map<string, number>();
function record(name: string, sample: Sample | number): void {
  const value = typeof sample === "number" ? sample : sample.value;
  results.set(name, [...(results.get(name) ?? []), value]);
  if (typeof sample !== "number" && sample.errors > 0) errors.set(name, (errors.get(name) ?? 0) + sample.errors);
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const hostReact = path.join(OUT, "react-host");
fs.cpSync(REACT, hostReact, { recursive: true });
fs.writeFileSync(path.join(OUT, "server.cjs"), SERVER);
const hostServer = startHost([path.join(OUT, "server.cjs"), String(HOST_PORT)], OUT);
let hostVite: ChildProcess | undefined;
const session = await openPreviewSession({ profile: path.join(OUT, "profile") });
const { page } = session;
const hostPage = await session.context.newPage();
const message = path.join(
  path.dirname(
    /<script[^>]*type="module"[^>]*src="([^"]+)"/.exec(fs.readFileSync(path.join(REACT, "index.html"), "utf8"))?.[1] ??
      "/src/main.jsx"
  ),
  "message.js"
);
const original = fs.readFileSync(path.join(REACT, message), "utf8");
const label = /label = "([^"]+)"/.exec(original)?.[1] ?? "";
const mount = `/workspace/${path.basename(REACT)}`;
let guestVite = 0;
let generation = 0;
try {
  await page.evaluate(([file, text]) => window.vk.write(file, text), ["/workspace/bench-server.js", SERVER] as const);
  await page.evaluate(([file, text]) => window.vk.write(file, text), ["/workspace/bench-client.js", CLIENT] as const);
  await page.evaluate(([file, text]) => window.vk.write(file, text), [STANDINS, STANDIN_SOURCE] as const);
  await page.evaluate(
    (port) => window.vk.spawnNode(["/workspace/bench-server.js", String(port)], { log: "/tmp/bench-server.log" }),
    GUEST_PORT
  );
  await page.evaluate((port) => window.preview.open(port), GUEST_PORT);
  const frame = await session.frame(GUEST_PORT);
  await frame.waitForSelector("text=bench", { timeout: 60_000 });
  await hostPage.goto(`http://127.0.0.1:${HOST_PORT}/`);
  await loadTree(page, REACT, mount);

  const sharedProbe = await frame.evaluate(() => {
    try {
      navigator.serviceWorker.controller!.postMessage(new SharedArrayBuffer(8));
      return `posted (crossOriginIsolated ${crossOriginIsolated})`;
    } catch (error) {
      return `${(error as Error).name}: ${(error as Error).message} (crossOriginIsolated ${crossOriginIsolated})`;
    }
  });

  const startGuestVite = async (): Promise<void> => {
    if (guestVite !== 0) await page.evaluate((pid) => window.vk.kill(pid), guestVite);
    guestVite = await page.evaluate(
      ([cwd]) =>
        window.vk.spawnNode(
          [
            "-r",
            "/workspace/vk-standins.cjs",
            "node_modules/vite/bin/vite.js",
            "--port",
            "5173",
            "--strictPort",
            "--host",
            "127.0.0.1"
          ],
          { cwd, log: "/tmp/bench-vite.log" }
        ),
      [mount] as const
    );
    await until(
      async () =>
        (await page.evaluate(() => window.vk.netPort().then(() => true))) &&
        (await frame.evaluate(async () => (await fetch("/small")).ok))
    );
  };
  const startHostVite = async (): Promise<void> => {
    hostVite?.kill("SIGKILL");
    hostVite = startHost(
      ["node_modules/vite/bin/vite.js", "--port", String(HOST_VITE), "--strictPort", "--host", "127.0.0.1"],
      hostReact
    );
    await until(async () => (await fetch(`http://127.0.0.1:${HOST_VITE}/`)).ok);
  };

  for (let round = 0; round < ROUNDS; round += 1) {
    const sides = round % 2 === 0 ? (["preview", "guest", "host"] as const) : (["host", "guest", "preview"] as const);
    for (const concurrency of [1, 16]) {
      for (const side of sides) {
        const sample =
          side === "preview"
            ? await pageRps(frame, SMALL_REQUESTS, concurrency)
            : side === "host"
              ? await pageRps(hostPage, SMALL_REQUESTS, concurrency)
              : await guestClient(page, ["rps", String(SMALL_REQUESTS), String(concurrency)]);
        record(`rps c=${concurrency} ${side}`, sample);
      }
    }
    for (const side of sides) {
      const sample =
        side === "preview"
          ? await pageDownload(frame, HUNDRED_MB)
          : side === "host"
            ? await pageDownload(hostPage, HUNDRED_MB)
            : await guestClient(page, ["download", String(HUNDRED_MB)]);
      record(`100 MB ms ${side}`, sample);
    }

    for (const side of round % 2 === 0 ? (["preview", "host"] as const) : (["host", "preview"] as const)) {
      generation += 1;
      const text = `v${generation}`;
      if (side === "preview") {
        await page.evaluate(([file, body]) => window.vk.write(file, body), [`${mount}${message}`, original] as const);
        await new Promise((resolve) => setTimeout(resolve, 1_100));
        await startGuestVite();
        const cold = await loadPage(async () => {
          await page.evaluate(() => window.preview.open(5173));
          return session.frame(5173);
        }, label);
        const vite = await session.frame(5173);
        const warm = await loadPage(async () => {
          await vite.evaluate(() => location.reload());
          return vite;
        }, label);
        await new Promise((resolve) => setTimeout(resolve, 1_100));
        const latency = await hmr(
          vite,
          () =>
            page.evaluate(([file, body]) => window.vk.write(file, body), [
              `${mount}${message}`,
              original.replace(`"${label}"`, `"${text}"`)
            ] as const),
          text
        );
        record("dev page cold ms preview", cold.ms);
        record("dev page warm ms preview", warm.ms);
        record("dev page resources preview", warm.resources);
        record("hmr ms preview", latency);
      } else {
        fs.writeFileSync(path.join(hostReact, message), original);
        await new Promise((resolve) => setTimeout(resolve, 1_100));
        await startHostVite();
        const tab = await session.context.newPage();
        const cold = await loadPage(async () => {
          await tab.goto(`http://127.0.0.1:${HOST_VITE}/`);
          return tab;
        }, label);
        const warm = await loadPage(async () => {
          await tab.reload();
          return tab;
        }, label);
        await new Promise((resolve) => setTimeout(resolve, 1_100));
        const latency = await hmr(
          tab,
          () => fs.writeFileSync(path.join(hostReact, message), original.replace(`"${label}"`, `"${text}"`)),
          text
        );
        await tab.close();
        record("dev page cold ms host", cold.ms);
        record("dev page warm ms host", warm.ms);
        record("dev page resources host", warm.resources);
        record("hmr ms host", latency);
      }
    }
    console.log(`  round ${round + 1}/${ROUNDS} done`);
  }

  const swStats = await frame.evaluate(
    () =>
      new Promise<Record<string, number>>((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = (event) => resolve(event.data);
        navigator.serviceWorker.controller!.postMessage({ kind: "vk-preview-stats" }, [channel.port2]);
      })
  );
  const median = (values: readonly number[]): number => {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 === 1 ? (sorted[mid] ?? Number.NaN) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
  };
  const summary = [...results].map(([name, values]) => ({
    name,
    runs: values.length,
    median: median(values),
    min: Math.min(...values),
    max: Math.max(...values),
    errors: errors.get(name) ?? 0
  }));
  fs.writeFileSync(
    path.join(OUT, "results.json"),
    JSON.stringify({ rounds: ROUNDS, summary, samples: Object.fromEntries(results), swStats, sharedProbe }, null, 2)
  );
  for (const row of summary)
    console.log(
      `  ${row.name.padEnd(28)} median ${row.median.toFixed(1).padStart(9)}  range ${row.min.toFixed(1)}..${row.max.toFixed(1)}  runs ${row.runs}  errors ${row.errors}`
    );
  console.log(`  service worker: ${JSON.stringify(swStats)}`);
  console.log(`  SharedArrayBuffer to the service worker: ${sharedProbe}`);
} catch (error) {
  console.log(session.console.slice(-40).join("\n"));
  throw error;
} finally {
  hostVite?.kill("SIGKILL");
  hostServer.kill("SIGKILL");
  await session.close();
}
