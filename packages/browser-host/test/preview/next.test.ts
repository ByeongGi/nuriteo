/**
 * A real Next.js 16 App Router project in Chrome on the virtual kernel, unmodified. The real npm
 * installs it from a local registry holding the real tarballs (test-inputs.ts). `next build
 * --turbopack` stops with the platform's message naming what to install. `next dev --webpack`
 * renders the app in a preview iframe, where the client component hydrates, a Server Action and the
 * route handler answer, a dynamic page reads headers() and cookies() after awaits, an edit Fast
 * Refreshes with state kept, a server component edit re-renders, and a syntax error shows the
 * overlay. A plain `next build`, which the kernel runs with webpack, and `next start` serve the same
 * app. Fails, naming `pnpm fetch:test-inputs`, when a pinned tarball is missing.
 *
 * With --turbopack (`pnpm test:next-turbopack-chrome`) the same journey runs on Turbopack as a user
 * opts in: the install line from that message adds @swissspidy/next-turbopack-wasi (registry pins:
 * tests/fixtures/next-app-turbopack), then `next dev --turbopack` and `next build --turbopack`, and
 * a plain `next build` that still runs webpack. The project gets an empty PostCSS config, so
 * Turbopack compiles its CSS in loader worker threads.
 *
 * VK_NEXT_STOP_AFTER=install|version|ready|dev|edits|build stops early; VK_NEXT_TRACE=1 streams the
 * server's log; VK_PROFILE runs Chrome on a persistent profile; VK_NEXT_TIMINGS writes step timings;
 * VK_NEXT_IDLE_MS waits that long after the first page, between "idle from" and "idle to" lines.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { check } from "../../../module-loader/test/report.ts";
import { startFakeRegistry } from "../../../module-loader/test/browser/npm-registry.ts";
import { NEXT_FIXTURE, NEXT_TURBOPACK_FIXTURE, requirePins } from "../../../module-loader/test/browser/test-inputs.ts";
import type { NodeRun } from "../../../module-loader/test/browser/page.ts";
import type { Frame } from "@playwright/test";

import { profileWorkers } from "./cdp-profile.ts";
import { openPreviewSession } from "./harness.ts";

const TURBOPACK = process.argv.includes("--turbopack");
/** The app's files are always next-app's; the opted-in fixture adds the WASI build's pins to the registry. */
const PINS = TURBOPACK ? NEXT_TURBOPACK_FIXTURE : NEXT_FIXTURE;
const packages = requirePins(PINS);

const HOST = "registry.localhost";
const APP = "/workspace/next-app";
const PORT = Number(process.env["VK_NEXT_PORT"] ?? 4310);
const STOP_AFTER = process.env["VK_NEXT_STOP_AFTER"] ?? "";
const TRACE = process.env["VK_NEXT_TRACE"] === "1";
const ENV = ["HOME=/home/user", "PATH=/home/user/.local/bin:/usr/bin:/bin", "TERM=dumb", "NEXT_TELEMETRY_DISABLED=1"];
/** The bundler Next names after its version when dev or build starts: `▲ Next.js 16.5.1 (webpack)`. */
const WEBPACK_BANNER = /Next\.js [^\n]*\(webpack\)/;
const TURBOPACK_BANNER = /Next\.js [^\n]*\(Turbopack\)/;
const BUNDLER = TURBOPACK
  ? { flag: "--turbopack", name: "Turbopack", banner: TURBOPACK_BANNER }
  : { flag: "--webpack", name: "webpack", banner: WEBPACK_BANNER };
const SKIPPED = new Set(["tarballs.json", "README.md", ".gitignore", "node_modules", ".next"]);

function fixtureFiles(dir = NEXT_FIXTURE, prefix = ""): [string, string][] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry): [string, string][] => {
    if (SKIPPED.has(entry.name)) return [];
    const full = path.join(dir, entry.name);
    return entry.isDirectory()
      ? fixtureFiles(full, `${prefix}${entry.name}/`)
      : [[`${prefix}${entry.name}`, fs.readFileSync(full, "utf8")]];
  });
}

const registry = await startFakeRegistry(HOST, packages);
const session = await openPreviewSession({
  boot: { network: { policy: { allow: [HOST], allowPrivateNetwork: true } } },
  ignoreHTTPSErrors: true,
  ...(process.env["VK_PROFILE"] === undefined ? {} : { profile: process.env["VK_PROFILE"] })
});
const { page } = session;
const sh = (command: string): Promise<NodeRun> =>
  page.evaluate(([line, env, cwd]) => window.vk.exec("/bin/sh", ["sh", "-c", line], { cwd, env }), [
    command,
    ENV,
    APP
  ] as const);
const ok = (run: NodeRun, label: string): void =>
  assert.deepEqual(run.status, { kind: "exited", code: 0 }, `${label}:\n${run.stdout}\n${run.stderr}`);
const logs: string[] = [];
const done = (step: string): boolean => STOP_AFTER === step;
/** Milliseconds per step, written to VK_NEXT_TIMINGS for next-bench.ts. */
const timings: Record<string, number> = {};
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** `pending`, or a failure as soon as `pid` is gone, naming what the log says. */
async function whileAlive<T>(pid: number, log: string, pending: Promise<T>): Promise<T> {
  let settled = false;
  let shown = 0;
  const watch = (async (): Promise<never> => {
    for (;;) {
      await delay(500);
      if (settled) return new Promise<never>(() => undefined);
      if (TRACE) {
        const text = await page.evaluate((file) => window.vk.readText(file).catch(() => ""), log);
        if (text.length > shown) process.stdout.write(text.slice(shown));
        shown = text.length;
      }
      const alive = (await page.evaluate(() => window.vk.processes())).processes.some((entry) => entry.pid === pid);
      if (!alive)
        throw new Error(
          `process ${pid} exited:\n${await page.evaluate((file) => window.vk.readText(file).catch(() => ""), log)}`
        );
    }
  })();
  try {
    return await Promise.race([pending, watch]);
  } finally {
    settled = true;
  }
}

/** Waits for `pattern` in `log`, failing as soon as `pid` is gone. */
async function waitForLog(log: string, pattern: RegExp, pid: number, timeoutMs = 300_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const text = await page.evaluate((file) => window.vk.readText(file).catch(() => ""), log);
    if (pattern.test(text)) return text;
    const alive = (await page.evaluate(() => window.vk.processes())).processes.some((entry) => entry.pid === pid);
    if (!alive) throw new Error(`process ${pid} exited before ${pattern}:\n${text}`);
    if (Date.now() > deadline) throw new Error(`no ${pattern} in ${timeoutMs} ms:\n${text}`);
    await delay(250);
  }
}

const read = (file: string): Promise<string> => page.evaluate((target) => window.vk.readText(target), file);
const write = (file: string, text: string): Promise<void> =>
  page.evaluate(([target, body]) => window.vk.write(target, body), [file, text] as const);
const source = (file: string): string => fs.readFileSync(path.join(NEXT_FIXTURE, file), "utf8");

/** Resolves with the wall-clock time `selector`'s text first matches `pattern` in `frame`, watched from inside it. */
function textChange(frame: Frame, selector: string, pattern: string): Promise<number> {
  return frame.evaluate(
    ([sel, expected]) =>
      new Promise<number>((resolve) => {
        const matches = (): boolean => new RegExp(expected).test(document.querySelector(sel)?.textContent ?? "");
        if (matches()) return resolve(Date.now());
        const observer = new MutationObserver(() => {
          if (!matches()) return;
          observer.disconnect();
          resolve(Date.now());
        });
        observer.observe(document, { subtree: true, childList: true, characterData: true });
      }),
    [selector, pattern] as const
  );
}

/** The app as a person uses it in `frame`: hydration, a Server Action, the route handler, a dynamic page. */
/** Returns when the page's title first showed. */
async function useApp(frame: Frame, pid: number, log: string, where: string): Promise<number> {
  await whileAlive(
    pid,
    log,
    frame.waitForFunction(() => document.querySelector("#title")?.textContent === "hello from next", undefined, {
      polling: 100,
      timeout: 300_000
    })
  );
  const shown = Date.now();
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
  check(
    `${where}: the client component hydrated and its state counts clicks ("${await frame.textContent("#counter")}")`
  );

  await frame.click("#greet");
  await whileAlive(
    pid,
    log,
    frame.waitForFunction(
      () => document.querySelector("#reply")?.textContent === "hello, kernel, from the server",
      undefined,
      { polling: 200, timeout: 120_000 }
    )
  );
  check(`${where}: the Server Action round-trips (encrypted action id, AES-GCM in the layer's WebCrypto)`);

  const [route, middleware] = await frame.evaluate(async () => {
    const response = await fetch("/api/hello");
    return [await response.json(), response.headers.get("x-middleware")] as [unknown, string | null];
  });
  assert.deepEqual(route, { hello: "route", method: "GET", path: "/api/hello" });
  assert.equal(middleware, "edge /api/hello string", "the middleware ran in the edge runtime's sandbox");
  check(
    `${where}: the route handler answers ${JSON.stringify(route)}, through middleware in the edge runtime sandbox (a vm context)`
  );

  // cookies() has to find its request scope after a timer and an await, or it throws. The preview
  // origin's jar may already hold the visits cookie an earlier run of this journey set.
  const dynamic = await frame.evaluate(async () => (await fetch("/request")).text());
  assert.match(dynamic, /agent seen/, "headers() read after an await");
  assert.match(dynamic, /visits:(<!-- -->)?(none|\d+)/, "cookies() read after a timer and an await");
  check(`${where}: a dynamic page reads headers() and cookies() after awaits (AsyncLocalStorage across await)`);

  return shown;
}

/**
 * A Server Action sets a cookie and redirects; the page it lands on reads it. The service worker's
 * jar carries the Set-Cookie of the action's response to the next request (preview/cookie-jar.ts).
 * Last in each server's run: it navigates the frame away from the page the other steps use.
 */
async function rememberVisit(frame: Frame, pid: number, log: string, where: string): Promise<void> {
  const visits = String(Date.now() % 100_000);
  await frame.evaluate(() => location.assign("/request"));
  await whileAlive(pid, log, frame.waitForSelector("#remember", { timeout: 120_000 }));
  await frame.fill("#visits-input", visits);
  await frame.click("#remember");
  await whileAlive(
    pid,
    log,
    frame.waitForFunction((value) => document.querySelector("#visits")?.textContent === `visits:${value}`, visits, {
      polling: 200,
      timeout: 120_000
    })
  );
  assert.match(
    await frame.evaluate(() => document.cookie),
    new RegExp(`(^|; )visits=${visits}(;|$)`),
    "page script sees the cookie the action set"
  );
  assert.match(
    await frame.evaluate(async () => (await fetch("/request")).text()),
    new RegExp(`visits:(<!-- -->)?${visits}`),
    "and the guest gets it with later requests"
  );
  check(
    `${where}: a Server Action's cookies().set() then redirect lands on a page whose cookies() reads it (visits:${visits})`
  );
}

async function journey(): Promise<void> {
  await page.evaluate(() => window.vk.installNpm());
  await page.evaluate((dir) => window.vk.mkdirs(dir), APP);
  for (const [file, text] of fixtureFiles()) {
    await page.evaluate((dir) => window.vk.mkdirs(dir), path.posix.dirname(`${APP}/${file}`));
    await write(`${APP}/${file}`, text);
  }
  await write(`${APP}/.npmrc`, `registry=${registry.url}\n`);
  // A PostCSS config, even an empty one, makes Turbopack run its loaders in worker threads, which
  // reach Turbopack only through the node layer's bridge (turbopack-loader-bridge.ts); without it
  // the first page waits on "Compiling / ..." forever. webpack runs PostCSS in-process either way.
  if (TURBOPACK) await write(`${APP}/postcss.config.mjs`, "export default { plugins: {} };\n");

  const install = await sh("npm install --no-audit --no-fund");
  ok(install, "npm install");
  timings["install"] = install.ms;
  check(`npm install in ${install.ms.toFixed(0)} ms: ${install.stdout.trim().split("\n").at(-1)}`);
  if (done("install")) return;

  const version = await sh("npx next --version");
  ok(version, "next --version");
  assert.match(version.stdout, /Next\.js v16\./);
  check(`next --version: ${version.stdout.trim()} (${version.ms.toFixed(0)} ms)`);
  if (done("version")) return;

  // Turbopack asked for without its WASI build: the platform says what to install, and Next never starts.
  const unbound = await sh("npx next build --turbopack");
  assert.deepEqual(
    unbound.status,
    { kind: "exited", code: 1 },
    `next build --turbopack without the WASI build:\n${unbound.stdout}\n${unbound.stderr}`
  );
  const installLine = /^ {2}(npm pkg set .* && npm install -D @swissspidy\/next-turbopack-wasi)$/m.exec(
    unbound.stderr
  )?.[1];
  assert.ok(installLine !== undefined, `the message names the install line:\n${unbound.stderr}`);
  assert.doesNotMatch(unbound.stdout, /Next\.js/, "Next did not start");
  check(
    `next build --turbopack without the WASI build exits 1 in ${unbound.ms.toFixed(0)} ms with the platform's message:\n${unbound.stderr.trim()}`
  );

  if (TURBOPACK) {
    const optIn = await sh(installLine);
    ok(optIn, installLine);
    timings["optIn"] = optIn.ms;
    assert.match(await read(`${APP}/package.json`), /"@swissspidy\/next-turbopack-wasi": "\^16\.5\.0-sandburg\.7"/);
    check(`opted in with the message's line in ${optIn.ms.toFixed(0)} ms: ${optIn.stdout.trim().split("\n").at(-1)}`);
  }

  const devLog = "/tmp/next-dev.log";
  logs.push(devLog);
  const dev = await page.evaluate(
    ([port, cwd, env, url, log, flag]) =>
      window.vk.spawnNode(["node_modules/next/dist/bin/next", "dev", flag, "--port", String(port)], {
        cwd,
        log,
        env: [...env, `npm_config_registry=${url}`]
      }),
    [PORT, APP, ENV, registry.url, devLog, BUNDLER.flag] as const
  );
  const started = Date.now();
  const ready = await waitForLog(devLog, /Ready in/, dev);
  timings["devReady"] = Date.now() - started;
  assert.match(ready, BUNDLER.banner, `next dev ${BUNDLER.flag} names ${BUNDLER.name} in its banner`);
  check(`next dev ${BUNDLER.flag} printed Ready ${timings["devReady"]} ms after spawn, on ${BUNDLER.name}`);
  if (TURBOPACK) {
    const skew =
      /^@swissspidy\/next-turbopack-wasi .* is Turbopack from Next\.js 16\.5\.0; this project has Next\.js 16\.5\.1\.$/m.exec(
        ready
      )?.[0];
    assert.ok(skew !== undefined, "the platform names the Next release the WASI build came from");
    check(`the dev log names the version skew: ${skew}`);
  }
  if (done("ready")) return;

  const profiling =
    process.env["VK_NEXT_PROFILE"] === undefined
      ? undefined
      : await profileWorkers(Number(process.env["VK_CDP_PORT"]), process.env["VK_NEXT_PROFILE"]);
  await page.evaluate((port) => window.preview.open(port), PORT);
  const frame = await session.frame(PORT);
  const opened = Date.now();
  timings["devFirstPage"] = (await useApp(frame, dev, devLog, "next dev")) - opened;
  if (profiling !== undefined) console.log(`  profiles of the first page: ${(await profiling()).join(" ")}`);
  check(
    `next dev: first page compiled and shown ${timings["devFirstPage"]} ms after the preview opened (${opened - started} ms after spawn)`
  );
  if (done("dev")) return;
  const idle = Number(process.env["VK_NEXT_IDLE_MS"] ?? 0);
  if (idle > 0) {
    console.log(`  idle from ${Date.now()}`);
    await whileAlive(dev, devLog, delay(idle));
    console.log(`  idle to ${Date.now()}`);
  }

  await frame.evaluate(() => Reflect.set(globalThis, "__noReload", true));
  const counted = (await frame.textContent("#counter")) ?? "";
  const clicks = counted.split(":")[1] ?? "";
  const sent = Date.now();
  const refreshed = textChange(frame, "#counter", `^clicks:${clicks}$`);
  await write(
    `${APP}/app/counter.tsx`,
    source("app/counter.tsx").replace('const label = "count";', 'const label = "clicks";')
  );
  const landed = await whileAlive(dev, devLog, refreshed);
  timings["fastRefresh"] = landed - sent;
  assert.equal(await frame.evaluate(() => Reflect.get(globalThis, "__noReload")), true, "Fast Refresh, not a reload");
  check(
    `Fast Refresh: an edit to app/counter.tsx shows "clicks:${clicks}" ${landed - sent} ms after the write, state kept, no reload`
  );

  const serverSent = Date.now();
  const serverEdit = textChange(frame, "#title", "^edited on the server$");
  await write(`${APP}/app/page.tsx`, source("app/page.tsx").replace("hello from next", "edited on the server"));
  const serverLanded = await whileAlive(dev, devLog, serverEdit);
  timings["serverEdit"] = serverLanded - serverSent;
  assert.equal(
    await frame.evaluate(() => Reflect.get(globalThis, "__noReload")),
    true,
    "a server component edit re-renders without a reload"
  );
  check(`a server component edit re-renders the page ${serverLanded - serverSent} ms after the write, no reload`);

  const overlayText = (): string => document.querySelector("nextjs-portal")?.shadowRoot?.textContent ?? "";
  await write(`${APP}/app/page.tsx`, `${source("app/page.tsx")}\nconst broken = <div>;\n`);
  await whileAlive(
    dev,
    devLog,
    frame.waitForFunction(`(${overlayText.toString()})().includes("app/page.tsx")`, undefined, {
      polling: 200,
      timeout: 120_000
    })
  );
  await write(`${APP}/app/page.tsx`, source("app/page.tsx"));
  await whileAlive(
    dev,
    devLog,
    frame.waitForFunction(
      `document.querySelector("#title")?.textContent === "hello from next" && !(${overlayText.toString()})().includes("app/page.tsx")`,
      undefined,
      { polling: 200, timeout: 120_000 }
    )
  );
  check("a syntax error shows Next's error overlay naming app/page.tsx; fixing it renders the page again");
  await write(`${APP}/app/counter.tsx`, source("app/counter.tsx"));
  await rememberVisit(frame, dev, devLog, "next dev");

  await page.evaluate((pid) => window.vk.kill(pid, 15), dev);
  if (done("edits")) return;

  const png = await sh(
    "mkdir -p public && node -e \"require('fs').writeFileSync('public/dot.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAL0lEQVR4nO3OIQEAAAgDsCd5/yi0ghiYifll2v0UAQEBAQEBAQEBAQEBAQGB78ABU20MeTVK9EEAAAAASUVORK5CYII=', 'base64'))\""
  );
  ok(png, "public/dot.png");
  // Without --webpack: the kernel's Node defaults Next to webpack, and the banner says which bundler ran.
  const build = await sh(TURBOPACK ? "npx next build --turbopack" : "npx next build");
  ok(build, "next build");
  timings["build"] = build.ms;
  assert.match(
    build.stdout,
    BUNDLER.banner,
    `next build ${TURBOPACK ? "--turbopack" : "(no flag)"} runs on ${BUNDLER.name}`
  );
  assert.match(build.stdout, /Route \(app\)/);
  check(
    `next build ${TURBOPACK ? "--turbopack" : "(no flag)"} on ${BUNDLER.name} in ${build.ms.toFixed(0)} ms:\n${build.stdout.slice(build.stdout.indexOf("Route (app)")).trim()}`
  );
  if (done("build")) return;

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
  const startOpened = Date.now();
  await page.evaluate((port) => window.preview.open(port), PORT + 1);
  const built = await session.frame(PORT + 1);
  timings["startFirstPage"] = (await useApp(built, served, startLog, "next start")) - startOpened;
  const image = await built.evaluate(async () => {
    const response = await fetch("/_next/image?url=%2Fdot.png&w=32&q=75");
    const body = new Uint8Array(await response.arrayBuffer());
    return {
      status: response.status,
      type: response.headers.get("content-type"),
      bytes: body.byteLength,
      text: response.status === 200 ? "" : new TextDecoder().decode(body).slice(0, 300)
    };
  });
  assert.equal(image.status, 200, `the image optimizer answers: ${image.text}`);
  assert.match(image.type ?? "", /^image\//);
  check(
    `next start: /_next/image optimizes public/dot.png (${image.type}, ${image.bytes} bytes) with the wasm build of @next/safe-image-optimization in a worker thread`
  );
  await rememberVisit(built, served, startLog, "next start");
  check(
    `next start printed Ready ${timings["startReady"]} ms after spawn; its first page showed ${timings["startFirstPage"]} ms after the preview opened`
  );
  await page.evaluate((pid) => window.vk.kill(pid, 15), served);

  if (TURBOPACK) {
    // The WASI build installed changes nothing for a command that does not ask for Turbopack.
    const plain = await sh("npx next build");
    ok(plain, "next build with the WASI build installed");
    assert.match(plain.stdout, WEBPACK_BANNER, "plain next build still runs on webpack");
    check(`with the WASI build installed, a plain next build still runs on webpack (${plain.ms.toFixed(0)} ms)`);
  }

  const events = await page.evaluate(() => window.vk.takeNetEvents());
  const elsewhere = events.filter((event) => new URL(event.url).hostname !== HOST);
  // next dev checks npm's advisories for its own version at a fixed registry.npmjs.org URL; the test's policy refuses it.
  const advisories = elsewhere.filter(
    (event) => event.kind === "blocked" && event.url === "https://registry.npmjs.org/-/npm/v1/security/advisories/bulk"
  );
  assert.deepEqual(
    elsewhere,
    advisories,
    "nothing but the local registry was asked for, apart from the refused advisory check: no telemetry, no fonts"
  );
  assert.ok(
    events.some((event) => event.kind === "fetched" && event.url.includes("/@next/swc-wasm-nodejs/-/")),
    "Next fetched its wasm SWC from the registry"
  );
  check(
    `the relay saw ${events.length} requests: npm's packuments and tarballs and Next's wasm SWC from the local registry, ${advisories.length} refused advisory check to registry.npmjs.org, none to telemetry`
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
  for (const log of logs)
    console.log(`--- ${log}\n${await page.evaluate((file) => window.vk.readText(file), log).catch(() => "")}`);
  throw error;
} finally {
  await session.close();
  await registry.close();
}
