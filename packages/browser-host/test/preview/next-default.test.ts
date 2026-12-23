/**
 * The project `create-next-app` writes with its default answers (TypeScript, ESLint, Tailwind CSS 4,
 * App Router, next/font/google, Cache Components) in Chrome on the virtual kernel, with the
 * additions tests/fixtures/next-default-app/README.md lists. The real npm installs it from a local
 * registry holding the pinned tarballs; Tailwind runs on @tailwindcss/oxide-wasm32-wasi and
 * lightningcss-wasm. `npm run lint`, then `next dev` on webpack: Tailwind's styles are asserted as
 * computed styles, a CSS edit, a class edit and a component edit land without a reload, a client
 * component, NEXT_PUBLIC_ and server-only variables from .env.local, next/image and a route handler
 * work, and next/font/google downloads Geist and Geist Mono through the relay's default Google Fonts
 * rules, so the page renders in them. `next build` with the template's layout unchanged builds,
 * `next start` serves it, and `output: "export"` writes every route. A Playwright route stands in
 * for fonts.googleapis.com and fonts.gstatic.com, so nothing reaches the internet: small CSS naming
 * one latin file per family, and the files Geist's own (from Next's pinned tarball, which ships them
 * for its dev overlay). Fails, naming `pnpm fetch:test-inputs`, when a pinned tarball is missing.
 *
 * VK_NEXT_STOP_AFTER=install|lint|dev|build|start stops early; VK_NEXT_TRACE=1 streams the server's
 * log; VK_NEXT_TIMINGS writes step timings.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { check } from "../../../module-loader/test/report.ts";
import { startFakeRegistry, untar } from "../../../module-loader/test/browser/npm-registry.ts";
import { NEXT_DEFAULT_FIXTURE, requirePins } from "../../../module-loader/test/browser/test-inputs.ts";
import type { NodeRun } from "../../../module-loader/test/browser/page.ts";
import type { Frame } from "@playwright/test";

import { GOOGLE_FONTS } from "../../src/net/relay-policy.ts";
import { openPreviewSession } from "./harness.ts";

const packages = requirePins(NEXT_DEFAULT_FIXTURE);

const HOST = "registry.localhost";
const APP = "/workspace/next-default-app";
const PORT = Number(process.env["VK_NEXT_PORT"] ?? 4340);
const STOP_AFTER = process.env["VK_NEXT_STOP_AFTER"] ?? "";
const TRACE = process.env["VK_NEXT_TRACE"] === "1";
const ENV = ["HOME=/home/user", "PATH=/home/user/.local/bin:/usr/bin:/bin", "TERM=dumb", "NEXT_TELEMETRY_DISABLED=1"];
const WEBPACK_BANNER = /Next\.js [^\n]*\(webpack\)/;
const SKIPPED = new Set(["tarballs.json", "README.md", "node_modules", ".next", "out"]);

/** The CSS next/font/google asks for per family, and the one latin file the stand-in's CSS names, with its bytes. */
const FONTS = [
  {
    family: "Geist",
    css: "https://fonts.googleapis.com/css2?family=Geist:wght@100..900&display=swap",
    file: "https://fonts.gstatic.com/s/geist/v5/test-latin.woff2",
    source: "geist-latin.woff2"
  },
  {
    family: "Geist Mono",
    css: "https://fonts.googleapis.com/css2?family=Geist+Mono:wght@100..900&display=swap",
    file: "https://fonts.gstatic.com/s/geistmono/v5/test-latin.woff2",
    source: "geist-mono-latin.woff2"
  }
] as const;
const FONT_URLS = FONTS.flatMap(({ css, file }) => [css, file]).sort();

function fixtureFiles(dir = NEXT_DEFAULT_FIXTURE, prefix = ""): [string, Buffer][] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry): [string, Buffer][] => {
    if (SKIPPED.has(entry.name)) return [];
    const full = path.join(dir, entry.name);
    return entry.isDirectory()
      ? fixtureFiles(full, `${prefix}${entry.name}/`)
      : [[`${prefix}${entry.name}`, fs.readFileSync(full)]];
  });
}

const registry = await startFakeRegistry(HOST, packages);
const nextTarball = untar(fs.readFileSync(packages.find((entry) => entry.name === "next")?.path ?? ""));
const fontBytes = (name: string): Buffer => {
  const bytes = nextTarball.get(`dist/next-devtools/server/font/${name}`)?.bytes;
  if (bytes === undefined) throw new Error(`next's tarball has no ${name}`);
  return bytes;
};
const session = await openPreviewSession({
  boot: { network: { policy: { allow: [HOST, ...GOOGLE_FONTS], allowPrivateNetwork: true } } },
  ignoreHTTPSErrors: true
});
const { page } = session;

/** Requests that reached the browser's network for the font hosts, by the step that made them, with the user-agent the browser sent. */
const fontRequests: { readonly step: string; readonly line: string; readonly userAgent: string }[] = [];
let step = "install";
await session.context.route(/^https?:\/\/fonts\.(googleapis|gstatic)\.com[:/]/u, async (route) => {
  const request = route.request();
  fontRequests.push({
    step,
    line: `${request.method()} ${request.url()}`,
    userAgent: request.headers()["user-agent"] ?? ""
  });
  const font = FONTS.find(({ css, file }) => request.url() === css || request.url() === file);
  if (font === undefined || request.method() !== "GET")
    return route.fulfill({ status: 404, headers: { "access-control-allow-origin": "*" }, body: "not found" });
  if (request.url() === font.file)
    return route.fulfill({
      status: 200,
      headers: { "access-control-allow-origin": "*", "content-type": "font/woff2" },
      body: fontBytes(font.source)
    });
  // As Google answers: one @font-face per subset; only latin here.
  const css = `/* latin */\n@font-face {\n  font-family: '${font.family}';\n  font-style: normal;\n  font-weight: 100 900;\n  font-display: swap;\n  src: url(${font.file}) format('woff2');\n  unicode-range: U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD;\n}\n`;
  return route.fulfill({
    status: 200,
    headers: { "access-control-allow-origin": "*", "content-type": "text/css; charset=utf-8" },
    body: css
  });
});
const sh = (command: string): Promise<NodeRun> =>
  page.evaluate(([line, env, cwd]) => window.vk.exec("/bin/sh", ["sh", "-c", line], { cwd, env }), [
    command,
    ENV,
    APP
  ] as const);
const ok = (run: NodeRun, label: string): void =>
  assert.deepEqual(run.status, { kind: "exited", code: 0 }, `${label}:\n${run.stdout}\n${run.stderr}`);
const read = (file: string): Promise<string> => page.evaluate((target) => window.vk.readText(target), file);
const write = (file: string, text: string): Promise<void> =>
  page.evaluate(([target, body]) => window.vk.write(target, body), [file, text] as const);
const source = (file: string): string => fs.readFileSync(path.join(NEXT_DEFAULT_FIXTURE, file), "utf8");
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const logs: string[] = [];
const done = (step: string): boolean => STOP_AFTER === step;
const timings: Record<string, number> = {};

async function alive(pid: number): Promise<boolean> {
  return (await page.evaluate(() => window.vk.processes())).processes.some((entry) => entry.pid === pid);
}

/** `pending`, or a failure as soon as `pid` is gone, naming what the log says. */
async function whileAlive<T>(pid: number, log: string, pending: Promise<T>): Promise<T> {
  let settled = false;
  let shown = 0;
  const watch = (async (): Promise<never> => {
    for (;;) {
      await delay(500);
      if (settled) return new Promise<never>(() => undefined);
      if (TRACE) {
        const text = await read(log).catch(() => "");
        if (text.length > shown) process.stdout.write(text.slice(shown));
        shown = text.length;
      }
      if (!(await alive(pid))) throw new Error(`process ${pid} exited:\n${await read(log).catch(() => "")}`);
    }
  })();
  try {
    return await Promise.race([pending, watch]);
  } finally {
    settled = true;
  }
}

async function waitForLog(log: string, pattern: RegExp, pid: number, timeoutMs = 300_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const text = await read(log).catch(() => "");
    if (pattern.test(text)) return text;
    if (!(await alive(pid))) throw new Error(`process ${pid} exited before ${pattern}:\n${text}`);
    if (Date.now() > deadline) throw new Error(`no ${pattern} in ${timeoutMs} ms:\n${text}`);
    await delay(250);
  }
}

/** What Next's webpack HMR client logs in the preview: its socket connecting, a build starting, a build's update applied. */
const HMR_LINE = /^\[log\] \[(HMR\] connected|Fast Refresh\] (rebuilding|done in))/;
const HMR_QUIET_MS = 1_000;

/**
 * Resolves once the preview's HMR client has no update in flight: its last line is not a build
 * starting, and no line came for HMR_QUIET_MS. Next's webpack client keeps one pending update, and a
 * Server Component refresh waits for it before rendering. When an edit's build starts while an
 * earlier build's update is still being applied (here the one next dev starts when it compiles the
 * route handler on its first request), the earlier update's completion releases that wait: the
 * edit's refresh renders the edited client component's old module, commits after Fast Refresh has
 * swapped it, and React remounts the component, dropping its state.
 */
async function hmrIdle(pid: number, log: string, timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let seen = -1;
  let since = Date.now();
  for (;;) {
    const lines = session.console.filter((line) => HMR_LINE.test(line));
    if (lines.length !== seen) {
      seen = lines.length;
      since = Date.now();
    }
    if (!(lines.at(-1) ?? "").includes("rebuilding") && Date.now() - since >= HMR_QUIET_MS) return;
    if (!(await alive(pid)))
      throw new Error(`process ${pid} exited while HMR was busy:\n${await read(log).catch(() => "")}`);
    if (Date.now() > deadline) throw new Error(`HMR still busy after ${timeoutMs} ms:\n${lines.slice(-10).join("\n")}`);
    await delay(100);
  }
}

/** Milliseconds until `expression` (a function body over the document) holds in `frame`. */
async function until(frame: Frame, pid: number, log: string, expression: string, timeout = 120_000): Promise<number> {
  const started = Date.now();
  await whileAlive(pid, log, frame.waitForFunction(expression, undefined, { polling: 100, timeout }));
  return Date.now() - started;
}

/** The families the h1 (font-sans) and the code element (font-mono) are set in, and the faces the page loaded. */
async function fontsInUse(frame: Frame, pid: number, log: string, where: string): Promise<void> {
  await whileAlive(
    pid,
    log,
    frame.waitForFunction(
      async () => {
        await document.fonts.ready;
        const loaded = new Set(
          [...document.fonts]
            .filter((face) => face.status === "loaded")
            .map((face) => face.family.replace(/^["']|["']$/g, ""))
        );
        return loaded.has("Geist") && loaded.has("Geist Mono");
      },
      undefined,
      { polling: 250, timeout: 120_000 }
    )
  );
  const used = await frame.evaluate(() => ({
    sans: getComputedStyle(document.querySelector("h1") ?? document.body).fontFamily,
    mono: getComputedStyle(document.querySelector("code") ?? document.body).fontFamily,
    sources: performance
      .getEntriesByType("resource")
      .map((entry) => new URL(entry.name).pathname)
      .filter((name) => name.endsWith(".woff2"))
  }));
  assert.match(used.sans, /^Geist, "Geist Fallback"/);
  assert.match(used.mono, /^"Geist Mono", "Geist Mono Fallback"/);
  assert.ok(
    used.sources.length > 0 && used.sources.every((source) => source.startsWith("/_next/static/media/")),
    `the faces come from the app's own media files: ${used.sources.join(", ")}`
  );
  check(
    `${where}: the h1 is set in ${used.sans} and the code element in ${used.mono}; both faces loaded, from ${used.sources.join(", ")}`
  );
}

const styleOf = (selector: string, property: string): string =>
  `getComputedStyle(document.querySelector(${JSON.stringify(selector)})).getPropertyValue(${JSON.stringify(property)})`;

/** The template's home page with Tailwind's utilities applied: computed styles, not class names. */
async function tailwindApplied(frame: Frame, pid: number, log: string, where: string): Promise<void> {
  await until(frame, pid, log, `document.querySelector("h1") !== null && ${styleOf("h1", "font-size")} === "30px"`);
  const styles = await frame.evaluate(() => {
    const main = document.querySelector("main");
    const h1 = document.querySelector("h1");
    if (main === null || h1 === null) throw new Error("no main or h1");
    return {
      display: getComputedStyle(main).display,
      maxWidth: getComputedStyle(main).maxWidth,
      weight: getComputedStyle(h1).fontWeight
    };
  });
  assert.deepEqual(styles, { display: "flex", maxWidth: "768px", weight: "600" });
  check(
    `${where}: Tailwind's utilities are applied (h1 text-3xl is 30px and font-semibold 600, main is flex and max-w-3xl 768px)`
  );
}

/** /extras: a client component's state, NEXT_PUBLIC_ from .env.local, next/image, a route handler reading a server-only variable. */
async function useExtras(frame: Frame, pid: number, log: string, where: string): Promise<void> {
  await frame.goto(frame.url().replace(/\/[^/]*$/, "/extras"));
  await whileAlive(
    pid,
    log,
    frame.waitForFunction(
      () => {
        document.querySelector<HTMLButtonElement>("#counter")?.click();
        return /^count:[1-9]/.test(document.querySelector("#counter")?.textContent ?? "");
      },
      undefined,
      { polling: 250, timeout: 120_000 }
    )
  );
  assert.equal(await frame.textContent("#public-env"), "hello from env");
  check(
    `${where}: the client component hydrated and counts clicks ("${await frame.textContent("#counter")}"); NEXT_PUBLIC_GREETING from .env.local reached the client`
  );

  // next/image loads lazily: bring each image into view, then wait for it to load.
  await whileAlive(
    pid,
    log,
    frame.waitForFunction(
      () =>
        [...document.querySelectorAll("img")].every((img) => {
          img.scrollIntoView();
          return img.complete && img.naturalWidth > 0;
        }),
      undefined,
      { polling: 200, timeout: 120_000 }
    )
  );
  const images = await frame.evaluate(() =>
    [...document.querySelectorAll("img")].map((img) => ({
      id: img.id,
      width: img.naturalWidth,
      src: img.getAttribute("src") ?? ""
    }))
  );
  assert.deepEqual(
    images.map(({ id, width }) => [id, width]),
    [
      ["photo-static", 96],
      ["photo-public", 96]
    ]
  );
  // In dev the static import's blur placeholder is an 8 px request to the optimizer; a build inlines it.
  const urls = [
    "/_next/image?url=%2Fphoto.png&w=128&q=75",
    ...(where === "next dev" ? [images[0]?.src.replace(/&w=\d+/, "&w=8") ?? ""] : [])
  ];
  const fetched = await frame.evaluate(
    async (list) =>
      Promise.all(
        list.map(async (url) => {
          const response = await fetch(url);
          return `${response.status} ${response.headers.get("content-type") ?? ""}`;
        })
      ),
    urls
  );
  assert.equal(fetched.length, urls.length);
  for (const answer of fetched) assert.match(answer, /^200 image\//);
  check(`${where}: next/image shows a static import and a public file through /_next/image (${fetched.join(", ")})`);

  assert.deepEqual(await frame.evaluate(async () => (await fetch("/api/env")).json()), { secret: "server only" });
  check(`${where}: the route handler reads SERVER_SECRET from .env.local`);
}

async function journey(): Promise<void> {
  await page.evaluate(() => window.vk.installNpm());
  for (const [file, bytes] of fixtureFiles()) {
    await page.evaluate((dir) => window.vk.mkdirs(dir), path.posix.dirname(`${APP}/${file}`));
    const text = bytes.toString("utf8");
    if (Buffer.from(text, "utf8").equals(bytes)) await write(`${APP}/${file}`, text);
    else
      await page.evaluate(([target, base64]) => window.vk.writeBytes(target, base64), [
        `${APP}/${file}`,
        bytes.toString("base64")
      ] as const);
  }
  await write(`${APP}/.npmrc`, `registry=${registry.url}\n`);
  await write(`${APP}/.env.local`, "NEXT_PUBLIC_GREETING=hello from env\nSERVER_SECRET=server only\n");

  const install = await sh("npm install --no-audit --no-fund");
  ok(install, "npm install");
  timings["install"] = install.ms;
  check(`npm install in ${install.ms.toFixed(0)} ms: ${install.stdout.trim().split("\n").at(-1)}`);

  // npm picks the wasm32 builds itself; lightningcss has none, so the project lists lightningcss-wasm and the kernel substitutes it.
  const natives = await sh(`node -e "
const { Scanner } = require('@tailwindcss/oxide');
const found = new Scanner({ sources: [{ base: process.cwd() + '/app', pattern: '**/*', negated: false }] }).scan();
console.log(require.resolve('@tailwindcss/oxide-wasm32-wasi').replace(process.cwd(), '.'), found.includes('text-3xl'));
console.log(require.resolve('lightningcss').replace(process.cwd(), '.'));
const sharp = require('sharp');
sharp('public/photo.png').resize(32).webp().toBuffer().then((out) => { console.log('sharp', sharp.versions.vips, out.subarray(0, 4).toString()); process.exit(0); });
"`);
  ok(natives, "native packages");
  assert.match(
    natives.stdout,
    /^\.\/node_modules\/@tailwindcss\/oxide-wasm32-wasi\/tailwindcss-oxide\.wasi\.cjs true\n\.\/node_modules\/lightningcss-wasm\/wasm-node\.cjs\nsharp [\d.]+ RIFF\n$/
  );
  check(
    `npm chose @tailwindcss/oxide-wasm32-wasi and @img/sharp-wasm32 for linux/wasm32; oxide scans the app, lightningcss resolves to lightningcss-wasm, sharp resizes to webp:\n${natives.stdout.trim()}`
  );
  if (done("install")) return;

  const lint = await sh("npm run lint");
  ok(lint, "npm run lint");
  await write(
    `${APP}/app/lint-probe.tsx`,
    'export default function Probe() {\n  return <img src="/photo.png" alt="" />;\n}\n'
  );
  const probe = await sh("npx eslint app/lint-probe.tsx");
  ok(probe, "eslint on a probe");
  assert.match(probe.stdout, /@next\/next\/no-img-element/);
  await sh("rm app/lint-probe.tsx");
  timings["lint"] = lint.ms;
  check(
    `npm run lint passes in ${lint.ms.toFixed(0)} ms, and eslint-config-next's rules run (no-img-element on a probe file)`
  );
  if (done("lint")) return;

  step = "dev";
  const devLog = "/tmp/next-dev.log";
  logs.push(devLog);
  const dev = await page.evaluate(
    ([port, cwd, env, log]) =>
      window.vk.spawnNode(["node_modules/next/dist/bin/next", "dev", "--port", String(port)], { cwd, log, env }),
    [PORT, APP, ENV, devLog] as const
  );
  const started = Date.now();
  const ready = await waitForLog(devLog, /Ready in/, dev);
  timings["devReady"] = Date.now() - started;
  assert.match(ready, WEBPACK_BANNER, "plain next dev runs on webpack");
  await page.evaluate((port) => window.preview.open(port), PORT);
  const frame = await session.frame(PORT);
  const opened = Date.now();
  await tailwindApplied(frame, dev, devLog, "next dev");
  timings["devFirstPage"] = Date.now() - opened;
  check(
    `next dev on webpack: Ready ${timings["devReady"]} ms after spawn, first page styled ${timings["devFirstPage"]} ms after the preview opened`
  );
  assert.doesNotMatch(await read(devLog), /Failed to download/);
  assert.match(
    await frame.evaluate(() => document.documentElement.className),
    /__variable_\w+ __variable_\w+ h-full antialiased/
  );
  await fontsInUse(frame, dev, devLog, "next dev");

  await frame.evaluate(() => Reflect.set(globalThis, "__noReload", true));
  await write(
    `${APP}/app/globals.css`,
    source("app/globals.css").replace("--background: #ffffff;", "--background: #f0f0ff;")
  );
  timings["cssEdit"] = await until(
    frame,
    dev,
    devLog,
    `${styleOf("body", "background-color")} === "rgb(240, 240, 255)"`
  );
  await write(`${APP}/app/page.tsx`, source("app/page.tsx").replace("max-w-xs text-3xl", "max-w-xs text-5xl"));
  timings["classEdit"] = await until(frame, dev, devLog, `${styleOf("h1", "font-size")} === "48px"`);
  assert.equal(
    await frame.evaluate(() => Reflect.get(globalThis, "__noReload")),
    true,
    "CSS and class edits apply without a reload"
  );
  check(
    `a globals.css edit restyles the page in ${timings["cssEdit"]} ms; a new class (text-5xl) in page.tsx is generated and applied in ${timings["classEdit"]} ms; no reload`
  );

  await useExtras(frame, dev, devLog, "next dev");
  await hmrIdle(dev, devLog);
  await frame.evaluate(() => Reflect.set(globalThis, "__noReload", true));
  await frame.evaluate(() => Reflect.set(globalThis, "__counter", document.querySelector("#counter")));
  const clicks = ((await frame.textContent("#counter")) ?? "").split(":")[1] ?? "";
  await write(
    `${APP}/app/extras/counter.tsx`,
    source("app/extras/counter.tsx").replace('const label = "count";', 'const label = "clicks";')
  );
  timings["fastRefresh"] = await until(
    frame,
    dev,
    devLog,
    `document.querySelector("#counter")?.textContent === "clicks:${clicks}"`
  );
  // The edit's Server Component refresh may commit after Fast Refresh: the component must still be the one that counted.
  await hmrIdle(dev, devLog);
  const after = await frame.evaluate(() => ({
    text: document.querySelector("#counter")?.textContent,
    same: document.querySelector("#counter") === Reflect.get(globalThis, "__counter"),
    noReload: Reflect.get(globalThis, "__noReload")
  }));
  assert.deepEqual(
    after,
    { text: `clicks:${clicks}`, same: true, noReload: true },
    "Fast Refresh keeps the component and its state, without a reload"
  );
  check(
    `Fast Refresh: an edit to app/extras/counter.tsx shows "clicks:${clicks}" in ${timings["fastRefresh"]} ms, state kept (same element once HMR is idle), no reload`
  );
  await page.evaluate((pid) => window.vk.kill(pid, 15), dev);
  for (const file of ["app/globals.css", "app/page.tsx", "app/extras/counter.tsx"])
    await write(`${APP}/${file}`, source(file));
  if (done("dev")) return;

  step = "build";
  const build = await sh("npm run build");
  ok(build, "npm run build");
  timings["build"] = build.ms;
  assert.match(build.stdout, WEBPACK_BANNER);
  assert.match(build.stdout, /Route \(app\)\n┌ ○ \/\n├ ○ \/_not-found\n├ ○ \/api\/env\n└ ○ \/extras/);
  check(
    `npm run build with the template's next/font/google, on webpack with Cache Components, in ${build.ms.toFixed(0)} ms:\n${build.stdout.slice(build.stdout.indexOf("Route (app)")).trim()}`
  );
  if (done("build")) return;

  step = "start";
  const startLog = "/tmp/next-start.log";
  logs.push(startLog);
  const served = await page.evaluate(
    ([port, cwd, env, log]) =>
      window.vk.spawnNode(["node_modules/next/dist/bin/next", "start", "--port", String(port)], { cwd, log, env }),
    [PORT + 1, APP, ENV, startLog] as const
  );
  const startedAt = Date.now();
  await waitForLog(startLog, /Ready in/, served);
  timings["startReady"] = Date.now() - startedAt;
  await page.evaluate((port) => window.preview.open(port), PORT + 1);
  const built = await session.frame(PORT + 1);
  const startOpened = Date.now();
  await tailwindApplied(built, served, startLog, "next start");
  timings["startFirstPage"] = Date.now() - startOpened;
  await fontsInUse(built, served, startLog, "next start");
  await useExtras(built, served, startLog, "next start");
  check(
    `next start: Ready ${timings["startReady"]} ms after spawn, first page styled ${timings["startFirstPage"]} ms after the preview opened`
  );
  await page.evaluate((pid) => window.vk.kill(pid, 15), served);
  if (done("start")) return;

  // A static export: Next refuses it with Cache Components, and a route handler needs force-static.
  step = "export";
  await write(
    `${APP}/next.config.ts`,
    source("next.config.ts")
      .replace("  cacheComponents: true,\n  partialPrefetching: true,\n", "")
      .replace("/* config options here */", 'output: "export",\n  images: { unoptimized: true },')
  );
  await write(
    `${APP}/app/api/env/route.ts`,
    `export const dynamic = "force-static";\n\n${source("app/api/env/route.ts")}`
  );
  const exported = await sh("npm run build && find out -type f | sort && cat out/api/env");
  ok(exported, "next build with output: export");
  timings["export"] = exported.ms;
  const files = exported.stdout.split("\n").filter((line) => line.startsWith("out/"));
  for (const file of [
    "out/index.html",
    "out/extras.html",
    "out/404.html",
    "out/_not-found.html",
    "out/api/env",
    "out/favicon.ico",
    "out/photo.png",
    "out/next.svg",
    "out/index.txt",
    "out/extras.txt"
  ])
    assert.ok(files.includes(file), `${file} is exported`);
  for (const pattern of [
    /^out\/_next\/static\/css\/\w+\.css$/,
    /^out\/_next\/static\/media\/photo\.\w+\.png$/,
    /^out\/_next\/static\/media\/\w+-s\.p\.woff2$/,
    /^out\/_next\/static\/chunks\/app\/extras\/page-\w+\.js$/
  ])
    assert.ok(
      files.some((file) => pattern.test(file)),
      `an exported file matches ${pattern}`
    );
  assert.match(exported.stdout, /\{"secret":"server only"\}$/);
  const css = await sh("cat out/_next/static/css/*.css");
  assert.match(css.stdout, /\.text-3xl\{/);
  check(
    `output: "export" writes ${files.length} files in ${exported.ms.toFixed(0)} ms: HTML and RSC payloads for every route, the route handler's JSON, public files, Tailwind's CSS, fonts and chunks`
  );

  const events = await page.evaluate(() => window.vk.takeNetEvents());
  const elsewhere = events.filter((event) => new URL(event.url).hostname !== HOST);
  const fonts = elsewhere.filter(
    (event) =>
      event.kind === "fetched" &&
      event.method === "GET" &&
      event.status === 200 &&
      (FONT_URLS as readonly string[]).includes(event.url)
  );
  const advisories = elsewhere.filter(
    (event) => event.kind === "blocked" && event.url === "https://registry.npmjs.org/-/npm/v1/security/advisories/bulk"
  );
  assert.deepEqual(
    elsewhere.filter((event) => !fonts.includes(event) && !advisories.includes(event)),
    [],
    "outside the local registry only Google Fonts and npm's advisory check were asked for"
  );
  for (const event of fonts) {
    assert.ok(
      event.kind === "fetched" &&
        event.dropped.some(({ name, reason }) => name === "user-agent" && reason === "not-safelisted"),
      "Next's user-agent is not forwarded"
    );
  }
  const left = (where: string): string[] =>
    [...new Set(fontRequests.filter((request) => request.step === where).map((request) => request.line))].sort();
  const expected = FONT_URLS.map((url) => `GET ${url}`);
  for (const where of ["dev", "build"])
    assert.deepEqual(left(where), expected, `next ${where} downloaded each family's CSS and its file`);
  // The export build finds the layout's fonts in webpack's cache under .next/cache, so it may ask for none.
  assert.ok(
    left("export").every((line) => expected.includes(line)),
    "the export build asked only for the same fonts"
  );
  assert.deepEqual(left("start"), [], "next start serves what the build downloaded");
  assert.deepEqual(
    [...new Set(fontRequests.map((request) => request.line))].sort(),
    expected,
    "nothing else left the kernel for the font hosts"
  );
  const agents = [...new Set(fontRequests.map((request) => request.userAgent))];
  check(
    `the relay saw ${events.length} requests; outside the local registry only ${fonts.length} GETs to Google Fonts (${fontRequests.length} reached the browser's network: dev ${fontRequests.filter((r) => r.step === "dev").length}, build ${fontRequests.filter((r) => r.step === "build").length}, export ${fontRequests.filter((r) => r.step === "export").length} (webpack's cache had them), start 0) and ${advisories.length} refused advisory checks; the font hosts saw the browser's user-agent, not Next's: ${agents.join(" | ")}\n${expected.join("\n")}`
  );
}

try {
  await journey();
  if (process.env["VK_NEXT_TIMINGS"] !== undefined)
    fs.writeFileSync(process.env["VK_NEXT_TIMINGS"], JSON.stringify(timings));
} catch (error) {
  console.log(session.console.join("\n"));
  for (const frame of page.frames())
    console.log(
      `--- frame ${frame.url()}: ${await frame.evaluate(() => document.body?.innerText.slice(0, 600)).catch(String)}`
    );
  for (const log of logs) console.log(`--- ${log}\n${await read(log).catch(() => "")}`);
  throw error;
} finally {
  await session.close();
  await registry.close();
}
