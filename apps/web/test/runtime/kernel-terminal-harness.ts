/**
 * The Studio as a person meets it, without the backend: the real ProjectIdeShell with the real
 * runtime adapter, a saved project served by a stand-in resume loader, and the app's runtime
 * assets served from public/ with the headers the app's middleware gives them. With the flag on
 * the terminal runs on the virtual kernel, in a frame on the project's runtime origin
 * (`k-<label>.runtime.localhost`), which this server routes as the middleware does, with a test key.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { chromium } from "@playwright/test";
import type { BrowserContext, Page } from "@playwright/test";
import { build } from "esbuild";

import { kernelRuntimeHeaders } from "../../src/runtime/kernel/kernel-runtime-assets.ts";
import { parseRuntimeHost, RUNTIME_FRAME_PATH, RUNTIME_ISOLATION_HEADERS, runtimeFrameHeaders, runtimeHostLabel, verifyRuntimeHostLabel } from "../../src/runtime/kernel/runtime-origin.ts";
import "./kernel-terminal-harness-globals.ts";

const webRoot = path.resolve(import.meta.dirname, "../..");
const publicRoot = path.join(webRoot, "public");
export const SCRATCH = process.env["VK_PRODUCT_SCRATCH"] ?? "/private/tmp/claude-501/s/683499648818/scratchpad/vk-product";

const CHROME = process.env["NURITEO_CHROME_PATH"] ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

/** Builds the app's runtime assets (both runtimes) and the fixture page, once per run. */
export async function buildFixture(): Promise<string> {
  execFileSync(process.execPath, ["--experimental-strip-types", "tooling/build-runtime-assets.ts"], { cwd: webRoot, stdio: ["ignore", "ignore", "inherit"] });
  execFileSync(process.execPath, ["--experimental-strip-types", "tooling/build-kernel-runtime-assets.ts"], { cwd: webRoot, stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, NURITEO_VIRTUAL_KERNEL: "1" } });
  const fixtureRoot = path.join(SCRATCH, "kernel-fixture");
  fs.mkdirSync(fixtureRoot, { recursive: true });
  await build({
    bundle: true,
    entryPoints: [path.join(webRoot, "test/fixtures/kernel-terminal-journey.tsx")],
    format: "esm",
    jsx: "automatic",
    loader: { ".ttf": "dataurl" },
    outfile: path.join(fixtureRoot, "fixture.js"),
    platform: "browser",
    target: "es2022",
    logLevel: "silent"
  });
  fs.writeFileSync(path.join(fixtureRoot, "index.html"), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/fixture.css"><div id="root" style="height:100vh"></div><script type="module" src="/fixture.js"></script>\n');
  return fixtureRoot;
}

type PackEntry = { readonly p: string; readonly k: "d" | "f" | "l"; readonly n?: number; readonly t?: string; readonly m?: number };

/** A directory tree as one body: a u32 manifest length, the JSON manifest, then every file's bytes in order. */
function pack(dir: string, mount: string): Buffer {
  const entries: PackEntry[] = [];
  const chunks: Buffer[] = [];
  const visit = (relative: string) => {
    for (const entry of fs.readdirSync(path.join(dir, relative), { withFileTypes: true })) {
      const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
      const guest = `${mount}/${child}`;
      if (entry.isSymbolicLink()) entries.push({ p: guest, k: "l", t: fs.readlinkSync(path.join(dir, child)) });
      else if (entry.isDirectory()) {
        entries.push({ p: guest, k: "d" });
        visit(child);
      } else if (entry.isFile()) {
        const bytes = fs.readFileSync(path.join(dir, child));
        entries.push({ p: guest, k: "f", n: bytes.byteLength, m: fs.statSync(path.join(dir, child)).mode & 0o777 });
        chunks.push(bytes);
      }
    }
  };
  visit("");
  const manifest = Buffer.from(JSON.stringify(entries));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(manifest.byteLength);
  return Buffer.concat([length, manifest, ...chunks]);
}

const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".ttf": "font/ttf"
};

/** The project whose process worker this server refuses, for the failure a person meets when it does not load. */
export const BROKEN_WORKER_PROJECT = "0199ee6c-c777-7000-8000-00000000c0f1";

/** The test's stand-in for the preview signing key the server reads from NURITEO_PREVIEW_SIGNING_KEY_FILE. */
export const TEST_SIGNING_KEY = "dGVzdC1vbmx5LWtleS1mb3ItdGhlLWtlcm5lbC10ZXM";
export const RUNTIME_DOMAIN = "runtime.localhost";
/** The fixture project's owner, signed in. */
export const FIXTURE_USER = "0199ee6c-c777-7000-8000-00000000c001";
export const DEFAULT_PROJECT = "0199ee6c-c777-7000-8000-00000000c002";

export type FixtureServer = {
  readonly origin: string;
  /** Paths the app's origin served. */
  readonly requests: string[];
  /** Hosts and paths runtime origins served. */
  readonly runtimeRequests: string[];
  /** The runtime origin the Studio page names for `project`. */
  runtimeOrigin(project?: string): Promise<string>;
  close(): Promise<void>;
};

function sendFile(response: http.ServerResponse, root: string, pathname: string): void {
  const resolved = path.resolve(root, pathname.slice(1));
  if (!resolved.startsWith(`${root}${path.sep}`) || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    response.writeHead(404).end("not found");
    return;
  }
  response.setHeader("Content-Type", TYPES[path.extname(resolved)] ?? "application/octet-stream");
  response.end(fs.readFileSync(resolved));
}

/** A runtime origin, as the middleware serves one: the kernel frame's document and the kernel's files. */
async function serveRuntime(response: http.ServerResponse, url: URL, label: string, appOrigin: string): Promise<void> {
  response.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
  response.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  for (const [name, value] of Object.entries(RUNTIME_ISOLATION_HEADERS)) response.setHeader(name, value);
  const headers = url.pathname === RUNTIME_FRAME_PATH ? runtimeFrameHeaders(appOrigin) : kernelRuntimeHeaders(url.pathname);
  if (!(await verifyRuntimeHostLabel(TEST_SIGNING_KEY, label)) || headers === undefined) {
    response.writeHead(404).end("not found");
    return;
  }
  if (url.pathname.endsWith("/process-worker.js") && url.searchParams.get("project") === BROKEN_WORKER_PROJECT) {
    response.writeHead(404).end("gone");
    return;
  }
  for (const [name, value] of Object.entries(headers)) response.setHeader(name, value);
  sendFile(response, publicRoot, url.pathname);
}

export async function startServer(fixtureRoot: string): Promise<FixtureServer> {
  const requests: string[] = [];
  const runtimeRequests: string[] = [];
  let appOrigin = "";
  const runtimeOrigin = async (project = DEFAULT_PROJECT): Promise<string> => `http://${await runtimeHostLabel(TEST_SIGNING_KEY, FIXTURE_USER, project)}.${RUNTIME_DOMAIN}:${new URL(appOrigin).port}`;
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const hostname = (request.headers.host ?? "").replace(/:\d+$/u, "");
    const label = parseRuntimeHost(hostname, RUNTIME_DOMAIN);
    if (label !== null || hostname.endsWith(`.${RUNTIME_DOMAIN}`)) {
      runtimeRequests.push(`${hostname}${url.pathname}`);
      if (label === null) response.writeHead(404).end("not found");
      else await serveRuntime(response, url, label, appOrigin);
      return;
    }
    requests.push(url.pathname);
    if (url.pathname === "/" && url.searchParams.get("isolation") === "off") {
      response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    } else {
      response.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
      response.setHeader("Cross-Origin-Opener-Policy", "same-origin");
      response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    }
    if (url.pathname === "/pack") {
      response.setHeader("Content-Type", "application/octet-stream");
      response.end(pack(url.searchParams.get("dir") ?? "", url.searchParams.get("mount") ?? ""));
      return;
    }
    if (url.pathname.startsWith("/kernel-runtime/")) {
      response.writeHead(404).end("the kernel is served on runtime origins only");
      return;
    }
    if (url.pathname === "/") {
      // The Studio page's server names the project's runtime origin.
      const page = fs.readFileSync(path.join(fixtureRoot, "index.html"), "utf8").replace("<div id=\"root\"", `<div id="root" data-runtime-origin="${await runtimeOrigin(url.searchParams.get("project") ?? undefined)}"`);
      response.setHeader("Content-Type", TYPES[".html"] ?? "text/html");
      response.end(page);
      return;
    }
    const root = url.pathname.startsWith("/runtime/") ? publicRoot : url.pathname.startsWith("/node_modules/monaco-editor/") ? webRoot : fixtureRoot;
    if (url.pathname.endsWith("preview-sw.js")) response.setHeader("Service-Worker-Allowed", "/");
    sendFile(response, root, url.pathname);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the fixture server did not bind a port");
  appOrigin = `http://127.0.0.1:${address.port}`;
  return {
    origin: appOrigin,
    requests,
    runtimeRequests,
    runtimeOrigin,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      })
  };
}

/**
 * Playwright's own list without ThirdPartyStoragePartitioning, which it disables and Chrome ships
 * on: a frame on another site gets the storage a person's browser gives it. A later
 * --disable-features replaces the earlier one.
 */
const PLAYWRIGHT_DISABLED_FEATURES = "AvoidUnnecessaryBeforeUnloadCheckSync,DestroyProfileOnBrowserClose,DialMediaRouteProvider,GlobalMediaControls,HttpsUpgrades,LensOverlay,MediaRouter,PaintHolding,BlockOriginHeaderModificationOnRedirect,Translate,AutoDeElevate,OptimizationHints";

const LAUNCH = {
  headless: true,
  ...(fs.existsSync(CHROME) ? { executablePath: CHROME } : {}),
  args: ["--enable-blink-features=ForceEagerMeasureMemory", `--disable-features=${PLAYWRIGHT_DISABLED_FEATURES}`]
};

/** A desktop window: the Studio is laid out for desktop Chrome. */
const VIEWPORT = { width: 1600, height: 1000 };

/** An off-the-record context, as a private window is. */
export async function privateContext(): Promise<{ readonly context: BrowserContext; close(): Promise<void> }> {
  const browser = await chromium.launch(LAUNCH);
  const context = await browser.newContext({ viewport: VIEWPORT });
  return { context, close: () => browser.close() };
}

/** A profile on disk, where OPFS is as fast as for a person's own browser. */
export async function profileContext(dir: string): Promise<{ readonly context: BrowserContext; close(): Promise<void> }> {
  const context = await chromium.launchPersistentContext(dir, { ...LAUNCH, viewport: VIEWPORT });
  return { context, close: () => context.close() };
}

/** Waits until the Studio has opened the saved project. */
export async function studioReady(page: Page): Promise<void> {
  try {
    await page.getByRole("navigation", { name: "프로젝트 파일" }).getByRole("button", { name: "notes.txt", exact: true }).waitFor({ timeout: 60_000 });
  } catch (error) {
    throw new Error(`the Studio did not open the project:\n${(await page.locator("body").innerText()).slice(0, 2000)}`, { cause: error });
  }
}

/** Opens the bottom panel's terminal unless it is open already, as a reload with ?terminal=dev leaves it. */
export async function openTerminal(page: Page): Promise<void> {
  if (await page.locator('[aria-label="하단 도구 패널"]').isVisible()) return;
  await page.keyboard.press("Control+Backquote");
}

/** Waits for the kernel terminal's screen; on timeout reports the kernel's state and the panel's text. */
export async function kernelScreen(page: Page, timeout = 60_000): Promise<void> {
  try {
    await page.locator('[data-terminal-backend="kernel"]').waitFor({ timeout });
  } catch (error) {
    const state = await page.evaluate(() => JSON.stringify(window.__kernelJourney.kernel?.getState() ?? "no kernel"));
    const panel = await page.locator('[aria-label="하단 도구 패널"]').innerText().catch(() => "(no panel)");
    throw new Error(`no kernel terminal: state ${state}; panel ${JSON.stringify(panel.slice(0, 600))}`, { cause: error });
  }
}

/** Everything terminal tab `id` printed, collected from its shell on the page. */
export async function followTerminal(page: Page, id = 1): Promise<void> {
  await page.waitForFunction(() => window.__kernelJourney.kernel?.getState().status === "ready", undefined, { timeout: 60_000 });
  await page.evaluate(async (tab) => {
    const kernel = window.__kernelJourney.kernel;
    if (kernel === undefined) throw new Error("no kernel");
    const terminal = await kernel.terminal(tab, { cols: 80, rows: 24 });
    const decoder = new TextDecoder();
    const screens = ((window as unknown as { __screens?: Record<number, string> }).__screens ??= {});
    screens[tab] = "";
    terminal.attach((bytes) => {
      screens[tab] += decoder.decode(bytes, { stream: true });
    });
  }, id);
}

export async function screen(page: Page, id = 1): Promise<string> {
  return page.evaluate((tab) => (window as unknown as { __screens?: Record<number, string> }).__screens?.[tab] ?? "", id);
}

const PROMPT = /\$ $/u;
// eslint-disable-next-line no-control-regex
const ESCAPES = /\x1b\[[0-9;?]*[A-Za-z]|\x1b[()][A-Za-z0-9]/gu;

/** Waits for `pattern` in the output after `from`, then for a prompt after it; returns that output. */
export async function until(page: Page, from: number, pattern: RegExp, timeout = 60_000): Promise<string> {
  const started = Date.now();
  for (;;) {
    const seen = (await screen(page)).slice(from).replace(ESCAPES, "");
    const match = pattern.exec(seen);
    if (match !== null && PROMPT.test(seen.slice(match.index + match[0].length))) return seen;
    if (Date.now() - started > timeout) {
      const saved = path.join(SCRATCH, "last-terminal.txt");
      fs.writeFileSync(saved, seen);
      throw new Error(`${pattern} and a prompt never appeared; the terminal output is in ${saved}; it ends ${JSON.stringify(seen.slice(-600))}`);
    }
    await page.waitForTimeout(25);
  }
}

export async function waitForPrompt(page: Page, from = 0, timeout = 60_000): Promise<void> {
  await until(page, from, /(?:)/u, timeout);
}

/** Types a command into the xterm on screen as a person does, and presses Enter. */
export async function type(page: Page, command: string): Promise<number> {
  const mark = (await screen(page)).length;
  await page.locator('[data-terminal-backend="kernel"] .xterm-helper-textarea').focus();
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
  return mark;
}

/** Copies a host directory into the kernel at `mount`, as if a package manager had installed it there. */
export async function seed(page: Page, dir: string, mount: string): Promise<{ readonly files: number; readonly ms: number }> {
  return page.evaluate(async ({ dir: source, mount: target }) => {
    const workbench = window.__kernelJourney.kernel?.workbench;
    if (workbench === undefined) throw new Error("no workbench");
    const body = new Uint8Array(await (await fetch(`/pack?dir=${encodeURIComponent(source)}&mount=${encodeURIComponent(target)}`)).arrayBuffer());
    const started = performance.now();
    const length = new DataView(body.buffer).getUint32(0, true);
    const entries: { p: string; k: "d" | "f" | "l"; n?: number; t?: string; m?: number }[] = JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + length)));
    await workbench.makeDirectory(target);
    let at = 4 + length;
    let files = 0;
    for (const entry of entries) {
      if (entry.k === "d") await workbench.makeDirectory(entry.p);
      else if (entry.k === "l") await workbench.symlink(entry.t ?? "", entry.p);
      else {
        await workbench.writeFile(entry.p, body.subarray(at, at + (entry.n ?? 0)), entry.m);
        at += entry.n ?? 0;
        files += 1;
      }
    }
    return { files, ms: performance.now() - started };
  }, { dir, mount });
}

export function summarize(samples: readonly number[], unit = "ms"): string {
  const sorted = [...samples].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] ?? Number.NaN;
  return `median ${median.toFixed(0)} ${unit} (${sorted[0]?.toFixed(0)}-${sorted.at(-1)?.toFixed(0)}, ${samples.length} runs)`;
}

/**
 * Test setup only, as in packages/module-loader/test/browser/vite.test.ts: node:dns and node:http2
 * load bindings (cares_wrap, http2) that are not implemented yet. Vite loads both at start and
 * uses neither in a build. Delete once those bindings land.
 */
export const STANDINS_PATH = "/home/user/.vk-standins.cjs";
export const STANDINS = `
const cares = process.binding("cares_wrap");
cares.ChannelWrap = class ChannelWrap { getServers() { return []; } setServers() { return 0; } setLocalAddress() {} cancel() {} };
const Module = require("node:module");
const unavailable = () => { throw new Error("http2 is a stand-in in this test"); };
const http2 = { constants: {}, createServer: unavailable, createSecureServer: unavailable, connect: unavailable };
const load = Module._load;
Module._load = function (request, ...rest) { return request === "node:http2" || request === "http2" ? http2 : Reflect.apply(load, this, [request, ...rest]); };
`;
