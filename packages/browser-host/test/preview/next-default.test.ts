/**
 * The project `create-next-app` writes with its default answers (TypeScript, ESLint, Tailwind CSS 4,
 * App Router, next/font/google, Cache Components) in Chrome on the virtual kernel, with the
 * additions tests/fixtures/next-default-app/README.md lists. The real npm installs it from a local
 * registry holding the pinned tarballs; Tailwind runs on @tailwindcss/oxide-wasm32-wasi and
 * lightningcss-wasm. `npm run lint`, then `next dev` on webpack: Tailwind's styles are asserted as
 * computed styles, a CSS edit, a class edit and a component edit land without a reload, a client
 * component, NEXT_PUBLIC_ and server-only variables from .env.local, next/image and a route handler
 * work, and Google Fonts are refused by the network policy so Next falls back. `next build` with
 * next/font/google fails on the refused fetch; with the same Geist fonts from the `geist` package it
 * builds, `next start` serves it, and `output: "export"` writes every route. Skipped with a message
 * when the tarball cache is incomplete.
 *
 * VK_NEXT_STOP_AFTER=install|lint|dev|build|start stops early; VK_NEXT_TRACE=1 streams the server's
 * log; VK_NEXT_TIMINGS writes step timings.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { check } from "../../../module-loader/test/report.ts";
import { startFakeRegistry } from "../../../module-loader/test/browser/npm-registry.ts";
import { missingTarballs, NEXT_DEFAULT_FIXTURE, NEXT_TARBALLS, nextRegistryPackages } from "../../../module-loader/test/browser/next-tarballs.ts";
import type { NodeRun } from "../../../module-loader/test/browser/page.ts";
import type { Frame } from "@playwright/test";

import { openPreviewSession } from "./harness.ts";

const missing = missingTarballs(NEXT_DEFAULT_FIXTURE);
if (missing.length > 0) {
  console.log(`  skip next-default: ${missing.length} pinned tarballs are missing from ${NEXT_TARBALLS}; run node packages/module-loader/test/browser/next-tarballs.ts`);
  process.exit(0);
}

const HOST = "registry.localhost";
const APP = "/workspace/next-default-app";
const PORT = Number(process.env["VK_NEXT_PORT"] ?? 4340);
const STOP_AFTER = process.env["VK_NEXT_STOP_AFTER"] ?? "";
const TRACE = process.env["VK_NEXT_TRACE"] === "1";
const ENV = ["HOME=/home/user", "PATH=/home/user/.local/bin:/usr/bin:/bin", "TERM=dumb", "NEXT_TELEMETRY_DISABLED=1"];
const WEBPACK_BANNER = /Next\.js [^\n]*\(webpack\)/;
const SKIPPED = new Set(["tarballs.json", "README.md", "node_modules", ".next", "out"]);
/** What the template's next/font/google asks for, and the relay's policy refuses. */
const GOOGLE_FONTS = "https://fonts.googleapis.com/css2?family=";

function fixtureFiles(dir = NEXT_DEFAULT_FIXTURE, prefix = ""): [string, Buffer][] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry): [string, Buffer][] => {
    if (SKIPPED.has(entry.name)) return [];
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? fixtureFiles(full, `${prefix}${entry.name}/`) : [[`${prefix}${entry.name}`, fs.readFileSync(full)]];
  });
}

const registry = await startFakeRegistry(HOST, nextRegistryPackages(NEXT_DEFAULT_FIXTURE));
const session = await openPreviewSession({ boot: { network: { policy: { allow: [HOST], allowPrivateNetwork: true } } }, ignoreHTTPSErrors: true });
const { page } = session;
const sh = (command: string): Promise<NodeRun> => page.evaluate(([line, env, cwd]) => window.vk.exec("/bin/sh", ["sh", "-c", line], { cwd, env }), [command, ENV, APP] as const);
const ok = (run: NodeRun, label: string): void => assert.deepEqual(run.status, { kind: "exited", code: 0 }, `${label}:\n${run.stdout}\n${run.stderr}`);
const read = (file: string): Promise<string> => page.evaluate((target) => window.vk.readText(target), file);
const write = (file: string, text: string): Promise<void> => page.evaluate(([target, body]) => window.vk.write(target, body), [file, text] as const);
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

/** Milliseconds until `expression` (a function body over the document) holds in `frame`. */
async function until(frame: Frame, pid: number, log: string, expression: string, timeout = 120_000): Promise<number> {
  const started = Date.now();
  await whileAlive(pid, log, frame.waitForFunction(expression, undefined, { polling: 100, timeout }));
  return Date.now() - started;
}

const styleOf = (selector: string, property: string): string => `getComputedStyle(document.querySelector(${JSON.stringify(selector)})).getPropertyValue(${JSON.stringify(property)})`;

/** The template's home page with Tailwind's utilities applied: computed styles, not class names. */
async function tailwindApplied(frame: Frame, pid: number, log: string, where: string): Promise<void> {
  await until(frame, pid, log, `document.querySelector("h1") !== null && ${styleOf("h1", "font-size")} === "30px"`);
  const styles = await frame.evaluate(() => {
    const main = document.querySelector("main");
    const h1 = document.querySelector("h1");
    if (main === null || h1 === null) throw new Error("no main or h1");
    return { display: getComputedStyle(main).display, maxWidth: getComputedStyle(main).maxWidth, weight: getComputedStyle(h1).fontWeight };
  });
  assert.deepEqual(styles, { display: "flex", maxWidth: "768px", weight: "600" });
  check(`${where}: Tailwind's utilities are applied (h1 text-3xl is 30px and font-semibold 600, main is flex and max-w-3xl 768px)`);
}

/** /extras: a client component's state, NEXT_PUBLIC_ from .env.local, next/image, a route handler reading a server-only variable. */
async function useExtras(frame: Frame, pid: number, log: string, where: string): Promise<void> {
  await frame.goto(frame.url().replace(/\/[^/]*$/, "/extras"));
  await whileAlive(pid, log, frame.waitForFunction(() => {
    document.querySelector<HTMLButtonElement>("#counter")?.click();
    return /^count:[1-9]/.test(document.querySelector("#counter")?.textContent ?? "");
  }, undefined, { polling: 250, timeout: 120_000 }));
  assert.equal(await frame.textContent("#public-env"), "hello from env");
  check(`${where}: the client component hydrated and counts clicks ("${await frame.textContent("#counter")}"); NEXT_PUBLIC_GREETING from .env.local reached the client`);

  // next/image loads lazily: bring each image into view, then wait for it to load.
  await whileAlive(pid, log, frame.waitForFunction(() => [...document.querySelectorAll("img")].every((img) => {
    img.scrollIntoView();
    return img.complete && img.naturalWidth > 0;
  }), undefined, { polling: 200, timeout: 120_000 }));
  const images = await frame.evaluate(() => [...document.querySelectorAll("img")].map((img) => ({ id: img.id, width: img.naturalWidth, src: img.getAttribute("src") ?? "" })));
  assert.deepEqual(images.map(({ id, width }) => [id, width]), [["photo-static", 96], ["photo-public", 96]]);
  // In dev the static import's blur placeholder is an 8 px request to the optimizer; a build inlines it.
  const urls = ["/_next/image?url=%2Fphoto.png&w=128&q=75", ...(where === "next dev" ? [images[0]?.src.replace(/&w=\d+/, "&w=8") ?? ""] : [])];
  const fetched = await frame.evaluate(async (list) => Promise.all(list.map(async (url) => {
    const response = await fetch(url);
    return `${response.status} ${response.headers.get("content-type") ?? ""}`;
  })), urls);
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
    else await page.evaluate(([target, base64]) => window.vk.writeBytes(target, base64), [`${APP}/${file}`, bytes.toString("base64")] as const);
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
  assert.match(natives.stdout, /^\.\/node_modules\/@tailwindcss\/oxide-wasm32-wasi\/tailwindcss-oxide\.wasi\.cjs true\n\.\/node_modules\/lightningcss-wasm\/wasm-node\.cjs\nsharp [\d.]+ RIFF\n$/);
  check(`npm chose @tailwindcss/oxide-wasm32-wasi and @img/sharp-wasm32 for linux/wasm32; oxide scans the app, lightningcss resolves to lightningcss-wasm, sharp resizes to webp:\n${natives.stdout.trim()}`);
  if (done("install")) return;

  const lint = await sh("npm run lint");
  ok(lint, "npm run lint");
  await write(`${APP}/app/lint-probe.tsx`, 'export default function Probe() {\n  return <img src="/photo.png" alt="" />;\n}\n');
  const probe = await sh("npx eslint app/lint-probe.tsx");
  ok(probe, "eslint on a probe");
  assert.match(probe.stdout, /@next\/next\/no-img-element/);
  await sh("rm app/lint-probe.tsx");
  timings["lint"] = lint.ms;
  check(`npm run lint passes in ${lint.ms.toFixed(0)} ms, and eslint-config-next's rules run (no-img-element on a probe file)`);
  if (done("lint")) return;

  const devLog = "/tmp/next-dev.log";
  logs.push(devLog);
  const dev = await page.evaluate(([port, cwd, env, log]) => window.vk.spawnNode(["node_modules/next/dist/bin/next", "dev", "--port", String(port)], { cwd, log, env }), [PORT, APP, ENV, devLog] as const);
  const started = Date.now();
  const ready = await waitForLog(devLog, /Ready in/, dev);
  timings["devReady"] = Date.now() - started;
  assert.match(ready, WEBPACK_BANNER, "plain next dev runs on webpack");
  await page.evaluate((port) => window.preview.open(port), PORT);
  const frame = await session.frame(PORT);
  const opened = Date.now();
  await tailwindApplied(frame, dev, devLog, "next dev");
  timings["devFirstPage"] = Date.now() - opened;
  check(`next dev on webpack: Ready ${timings["devReady"]} ms after spawn, first page styled ${timings["devFirstPage"]} ms after the preview opened`);
  assert.match(await read(devLog), /Failed to download `Geist` from Google Fonts\. Using fallback font instead\./);
  assert.match(await frame.evaluate(() => document.documentElement.className), /__variable_\w+ __variable_\w+ h-full antialiased/);
  check("next dev: next/font/google's fetch is refused by the network policy; Next logs it and renders with the fallback font");

  await frame.evaluate(() => Reflect.set(globalThis, "__noReload", true));
  await write(`${APP}/app/globals.css`, source("app/globals.css").replace("--background: #ffffff;", "--background: #f0f0ff;"));
  timings["cssEdit"] = await until(frame, dev, devLog, `${styleOf("body", "background-color")} === "rgb(240, 240, 255)"`);
  await write(`${APP}/app/page.tsx`, source("app/page.tsx").replace("max-w-xs text-3xl", "max-w-xs text-5xl"));
  timings["classEdit"] = await until(frame, dev, devLog, `${styleOf("h1", "font-size")} === "48px"`);
  assert.equal(await frame.evaluate(() => Reflect.get(globalThis, "__noReload")), true, "CSS and class edits apply without a reload");
  check(`a globals.css edit restyles the page in ${timings["cssEdit"]} ms; a new class (text-5xl) in page.tsx is generated and applied in ${timings["classEdit"]} ms; no reload`);

  await useExtras(frame, dev, devLog, "next dev");
  await frame.evaluate(() => Reflect.set(globalThis, "__noReload", true));
  const clicks = ((await frame.textContent("#counter")) ?? "").split(":")[1] ?? "";
  await write(`${APP}/app/extras/counter.tsx`, source("app/extras/counter.tsx").replace('const label = "count";', 'const label = "clicks";'));
  timings["fastRefresh"] = await until(frame, dev, devLog, `document.querySelector("#counter")?.textContent === "clicks:${clicks}"`);
  assert.equal(await frame.evaluate(() => Reflect.get(globalThis, "__noReload")), true, "Fast Refresh, not a reload");
  check(`Fast Refresh: an edit to app/extras/counter.tsx shows "clicks:${clicks}" in ${timings["fastRefresh"]} ms, state kept, no reload`);
  await page.evaluate((pid) => window.vk.kill(pid, 15), dev);
  for (const file of ["app/globals.css", "app/page.tsx", "app/extras/counter.tsx"]) await write(`${APP}/${file}`, source(file));
  if (done("dev")) return;

  const google = await sh("npm run build");
  assert.notDeepEqual(google.status, { kind: "exited", code: 0 }, "next build with refused Google Fonts fails");
  assert.match(google.stdout + google.stderr, /`next\/font` error:\nFailed to fetch `Geist` from Google Fonts\./);
  check(`npm run build with next/font/google fails in ${google.ms.toFixed(0)} ms: the policy refuses fonts.googleapis.com, and Next has no fallback at build time`);

  // The same Geist fonts as local files from the `geist` package: next/font/local, no network.
  await write(
    `${APP}/app/layout.tsx`,
    source("app/layout.tsx")
      .replace('import { Geist, Geist_Mono } from "next/font/google";', 'import { GeistSans } from "geist/font/sans";\nimport { GeistMono } from "geist/font/mono";')
      .replace(/const geistSans = Geist\(\{[^}]*\}\);/, "const geistSans = GeistSans;")
      .replace(/const geistMono = Geist_Mono\(\{[^}]*\}\);/, "const geistMono = GeistMono;")
  );
  const build = await sh("npm run build");
  ok(build, "npm run build");
  timings["build"] = build.ms;
  assert.match(build.stdout, WEBPACK_BANNER);
  assert.match(build.stdout, /Route \(app\)\n┌ ○ \/\n├ ○ \/_not-found\n├ ○ \/api\/env\n└ ○ \/extras/);
  check(`npm run build with the geist package's local fonts, on webpack with Cache Components, in ${build.ms.toFixed(0)} ms:\n${build.stdout.slice(build.stdout.indexOf("Route (app)")).trim()}`);
  if (done("build")) return;

  const startLog = "/tmp/next-start.log";
  logs.push(startLog);
  const served = await page.evaluate(([port, cwd, env, log]) => window.vk.spawnNode(["node_modules/next/dist/bin/next", "start", "--port", String(port)], { cwd, log, env }), [PORT + 1, APP, ENV, startLog] as const);
  const startedAt = Date.now();
  await waitForLog(startLog, /Ready in/, served);
  timings["startReady"] = Date.now() - startedAt;
  await page.evaluate((port) => window.preview.open(port), PORT + 1);
  const built = await session.frame(PORT + 1);
  const startOpened = Date.now();
  await tailwindApplied(built, served, startLog, "next start");
  timings["startFirstPage"] = Date.now() - startOpened;
  assert.match(await built.evaluate(() => getComputedStyle(document.querySelector("code") ?? document.body).fontFamily), /^GeistMono, /);
  check("next start: the code element is in GeistMono, self-hosted from the geist package");
  await useExtras(built, served, startLog, "next start");
  check(`next start: Ready ${timings["startReady"]} ms after spawn, first page styled ${timings["startFirstPage"]} ms after the preview opened`);
  await page.evaluate((pid) => window.vk.kill(pid, 15), served);
  if (done("start")) return;

  // A static export: Next refuses it with Cache Components, and a route handler needs force-static.
  await write(`${APP}/next.config.ts`, source("next.config.ts").replace("  cacheComponents: true,\n  partialPrefetching: true,\n", "").replace("/* config options here */", 'output: "export",\n  images: { unoptimized: true },'));
  await write(`${APP}/app/api/env/route.ts`, `export const dynamic = "force-static";\n\n${source("app/api/env/route.ts")}`);
  const exported = await sh("npm run build && find out -type f | sort && cat out/api/env");
  ok(exported, "next build with output: export");
  timings["export"] = exported.ms;
  const files = exported.stdout.split("\n").filter((line) => line.startsWith("out/"));
  for (const file of ["out/index.html", "out/extras.html", "out/404.html", "out/_not-found.html", "out/api/env", "out/favicon.ico", "out/photo.png", "out/next.svg", "out/index.txt", "out/extras.txt"]) assert.ok(files.includes(file), `${file} is exported`);
  for (const pattern of [/^out\/_next\/static\/css\/\w+\.css$/, /^out\/_next\/static\/media\/photo\.\w+\.png$/, /^out\/_next\/static\/media\/\w+-s\.p\.woff2$/, /^out\/_next\/static\/chunks\/app\/extras\/page-\w+\.js$/]) assert.ok(files.some((file) => pattern.test(file)), `an exported file matches ${pattern}`);
  assert.match(exported.stdout, /\{"secret":"server only"\}$/);
  const css = await sh("cat out/_next/static/css/*.css");
  assert.match(css.stdout, /\.text-3xl\{/);
  check(`output: "export" writes ${files.length} files in ${exported.ms.toFixed(0)} ms: HTML and RSC payloads for every route, the route handler's JSON, public files, Tailwind's CSS, fonts and chunks`);

  const events = await page.evaluate(() => window.vk.takeNetEvents());
  const elsewhere = events.filter((event) => new URL(event.url).hostname !== HOST);
  const refusedFonts = elsewhere.filter((event) => event.kind === "blocked" && event.url.startsWith(GOOGLE_FONTS));
  const advisories = elsewhere.filter((event) => event.kind === "blocked" && event.url === "https://registry.npmjs.org/-/npm/v1/security/advisories/bulk");
  assert.deepEqual(elsewhere.filter((event) => !refusedFonts.includes(event) && !advisories.includes(event)), [], "outside the local registry only Google Fonts and npm's advisory check were asked for, and refused");
  assert.ok(refusedFonts.length > 0, "next/font/google asked for its CSS");
  check(`the relay saw ${events.length} requests; outside the local registry only ${refusedFonts.length} refused GETs to fonts.googleapis.com (/css2 for Geist and Geist Mono) and ${advisories.length} refused advisory checks`);
}

try {
  await journey();
  if (process.env["VK_NEXT_TIMINGS"] !== undefined) fs.writeFileSync(process.env["VK_NEXT_TIMINGS"], JSON.stringify(timings));
} catch (error) {
  console.log(session.console.join("\n"));
  for (const frame of page.frames()) console.log(`--- frame ${frame.url()}: ${await frame.evaluate(() => document.body?.innerText.slice(0, 600)).catch(String)}`);
  for (const log of logs) console.log(`--- ${log}\n${await read(log).catch(() => "")}`);
  throw error;
} finally {
  await session.close();
  await registry.close();
}
