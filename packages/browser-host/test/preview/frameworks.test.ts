/**
 * A meta-framework's default starter in Chrome on the virtual kernel: Astro, SvelteKit, Nuxt, React
 * Router (framework mode) or Angular, by the name given as the first argument. The project is what
 * the framework's own create tool writes with its default answers (tests/fixtures/<name>-app, whose
 * README.md names the command and what differs). The guest's real npm installs it from a local
 * registry holding the tarballs pinned in its tarballs.json, then the test runs the project's own
 * scripts as a user would: `npm run dev` renders the page in a preview iframe and an edit to a
 * component lands (without a reload where the framework hot-replaces it), `npm run build` writes
 * its output, and the built app is served (`preview` or `start`) and renders. Fails, naming
 * `pnpm fetch:test-inputs`, when a pinned tarball is missing.
 *
 *   node packages/browser-host/test/preview/frameworks.test.ts astro|sveltekit|nuxt|react-router|angular
 *
 * VK_FW_STOP_AFTER=install|dev|build stops early; VK_FW_SKIP_DEV=1 goes from install to build;
 * VK_FW_TRACE=1 streams the server's log.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { check } from "../../../module-loader/test/report.ts";
import { startFakeRegistry } from "../../../module-loader/test/browser/npm-registry.ts";
import { FRAMEWORK_FIXTURES, requirePins } from "../../../module-loader/test/browser/test-inputs.ts";
import type { NodeRun } from "../../../module-loader/test/browser/page.ts";
import type { Frame } from "@playwright/test";

import { openPreviewSession } from "./harness.ts";

/** A text edit to one project file, and the text the page shows once it applied. */
type Edit = { readonly file: string; readonly from: string; readonly to: string; readonly shows: string };

type Framework = {
  /** Text the rendered home page holds, in dev and once built. */
  readonly renders: string;
  /** The npm script that starts the dev server: `dev`, or Angular's `start` (`ng serve`). */
  readonly devScript?: string;
  /** Arguments after `npm run <devScript> --`: the port, and the host where the default is not loopback. */
  readonly devArgs: (port: number) => readonly string[];
  /** A line the dev server prints once it listens. */
  readonly devReady: RegExp;
  readonly edit: Edit;
  /** Whether the framework applies `edit` without reloading the page (HMR); Astro reloads for an .astro edit. */
  readonly hotReplaces: boolean;
  /** Files `npm run build` must write, relative to the project. */
  readonly buildOutputs: readonly string[];
  /** Environment every command of this framework gets, beyond ENV. */
  readonly env?: readonly string[];
  /** How the built app is served: an npm script, its arguments, its environment, and a line it prints once it listens. */
  readonly serve?: {
    readonly script: string;
    readonly args: (port: number) => readonly string[];
    readonly env: (port: number) => readonly string[];
    readonly ready: RegExp;
  };
};

const FRAMEWORKS: Record<string, Framework> = {
  astro: {
    renders: "To get started, open the",
    devArgs: (port) => ["--port", String(port), "--host", "127.0.0.1"],
    devReady: /Local\s+http:\/\/127\.0\.0\.1:\d+/,
    edit: {
      file: "src/components/Welcome.astro",
      from: "To get started, open the",
      to: "Edited in the kernel, open the",
      shows: "Edited in the kernel"
    },
    hotReplaces: false,
    buildOutputs: ["dist/index.html"],
    serve: {
      script: "preview",
      args: (port) => ["--port", String(port), "--host", "127.0.0.1"],
      env: () => [],
      ready: /Local\s+http:\/\/127\.0\.0\.1:\d+/
    }
  },
  sveltekit: {
    renders: "Welcome to SvelteKit",
    devArgs: (port) => ["--port", String(port), "--strictPort", "--host", "127.0.0.1"],
    devReady: /Local:\s+http:\/\/127\.0\.0\.1:\d+/,
    edit: {
      file: "src/routes/+page.svelte",
      from: "<h1>Welcome to SvelteKit</h1>",
      to: "<h1>Welcome to the kernel</h1>",
      shows: "Welcome to the kernel"
    },
    hotReplaces: true,
    buildOutputs: [".svelte-kit/output/client/_app/version.json", ".svelte-kit/output/server/index.js"],
    serve: {
      script: "preview",
      args: (port) => ["--port", String(port), "--strictPort", "--host", "127.0.0.1"],
      env: () => [],
      ready: /Local:\s+http:\/\/127\.0\.0\.1:\d+/
    }
  },
  nuxt: {
    renders: "Welcome to Nuxt",
    devArgs: (port) => ["--port", String(port), "--host", "127.0.0.1"],
    devReady: /Local:\s+http:\/\/127\.0\.0\.1:\d+/,
    edit: {
      file: "app/app.vue",
      from: "<NuxtWelcome />",
      to: '<h1 id="vk-edit">Edited in the kernel</h1>\n    <NuxtWelcome />',
      shows: "Edited in the kernel"
    },
    hotReplaces: true,
    buildOutputs: [".output/server/index.mjs", ".output/public/favicon.ico"],
    serve: {
      script: "preview",
      args: () => [],
      env: (port) => [`PORT=${port}`, "HOST=127.0.0.1"],
      ready: /Listening on|Local:|localhost:\d+|127\.0\.0\.1:\d+/
    }
  },
  "react-router": {
    renders: "What's next?",
    devArgs: (port) => ["--port", String(port), "--strictPort", "--host", "127.0.0.1"],
    devReady: /Local:\s+http:\/\/127\.0\.0\.1:\d+/,
    edit: {
      file: "app/welcome/welcome.tsx",
      from: "What&apos;s next?",
      to: "What is edited?",
      shows: "What is edited?"
    },
    hotReplaces: true,
    buildOutputs: ["build/client/favicon.ico", "build/server/index.js"],
    serve: {
      script: "start",
      args: () => [],
      env: (port) => [`PORT=${port}`, "HOST=127.0.0.1"],
      ready: /\[react-router-serve\]/
    }
  },
  angular: {
    renders: "Hello, angular-app",
    devScript: "start",
    devArgs: (port) => ["--port", String(port), "--host", "127.0.0.1"],
    devReady: /Local:\s+http:\/\/127\.0\.0\.1:\d+/,
    edit: {
      file: "src/app/app.html",
      from: "<h1>Hello, {{ title() }}</h1>",
      to: "<h1>Hi there, {{ title() }}</h1>",
      shows: "Hi there, angular-app"
    },
    hotReplaces: true,
    buildOutputs: ["dist/angular-app/browser/index.html"],
    // Parallel TypeScript moves two MessagePorts to a Piscina worker that waits for its task in
    // Atomics.wait; a moved port needs the engine, which cannot reach a blocked worker, so the
    // build hangs at "Building..." (known-limitations). One thread compiles instead.
    env: ["NG_BUILD_PARALLEL_TS=0"]
  }
};

const NAME = process.argv[2] ?? "";
const framework = FRAMEWORKS[NAME];
if (framework === undefined) throw new Error(`name a framework: ${Object.keys(FRAMEWORKS).join(", ")}`);
const FIXTURE = FRAMEWORK_FIXTURES[NAME as keyof typeof FRAMEWORK_FIXTURES];
const packages = requirePins(FIXTURE);

const HOST = "registry.localhost";
const APP = `/workspace/${path.basename(FIXTURE)}`;
const PORT = Number(process.env["VK_FW_PORT"] ?? 4380);
const STOP_AFTER = process.env["VK_FW_STOP_AFTER"] ?? "";
const TRACE = process.env["VK_FW_TRACE"] === "1";
const SKIP_DEV = process.env["VK_FW_SKIP_DEV"] === "1";
const NPM_CLI = "/home/user/.local/lib/node_modules/npm/bin/npm-cli.js";
const ENV = [
  "HOME=/home/user",
  "PATH=/home/user/.local/bin:/usr/bin:/bin",
  "TERM=dumb",
  "CI=1",
  "ASTRO_TELEMETRY_DISABLED=1",
  "NUXT_TELEMETRY_DISABLED=1",
  "NG_CLI_ANALYTICS=false",
  "NO_COLOR=1",
  ...(framework.env ?? [])
];
const SKIPPED = new Set(["tarballs.json", "README.md", "node_modules"]);

function fixtureFiles(dir = FIXTURE, prefix = ""): [string, Buffer][] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry): [string, Buffer][] => {
    if (SKIPPED.has(entry.name)) return [];
    const full = path.join(dir, entry.name);
    return entry.isDirectory()
      ? fixtureFiles(full, `${prefix}${entry.name}/`)
      : [[`${prefix}${entry.name}`, fs.readFileSync(full)]];
  });
}

const registry = await startFakeRegistry(HOST, packages);
const session = await openPreviewSession({
  boot: { network: { policy: { allow: [HOST], allowPrivateNetwork: true } } },
  ignoreHTTPSErrors: true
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
const read = (file: string): Promise<string> => page.evaluate((target) => window.vk.readText(target), file);
const write = (file: string, text: string): Promise<void> =>
  page.evaluate(([target, body]) => window.vk.write(target, body), [file, text] as const);
const source = (file: string): string => fs.readFileSync(path.join(FIXTURE, file), "utf8");
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const logs: string[] = [];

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

async function waitForLog(log: string, pattern: RegExp, pid: number, timeoutMs = 600_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let shown = 0;
  for (;;) {
    // Colours stay on where a tool ignores NO_COLOR; the pattern matches the plain text.
    const text = (await read(log).catch(() => "")).replace(/\x1b\[[\d;]*m/gu, "");
    if (TRACE && text.length > shown) {
      process.stdout.write(text.slice(shown));
      shown = text.length;
    }
    if (pattern.test(text)) return text;
    if (!(await alive(pid))) throw new Error(`process ${pid} exited before ${pattern}:\n${text}`);
    if (Date.now() > deadline) throw new Error(`no ${pattern} in ${timeoutMs} ms:\n${text}`);
    await delay(250);
  }
}

/** Milliseconds until the page's text holds `text`, in `frame`. */
async function shows(frame: Frame, pid: number, log: string, text: string, timeout = 300_000): Promise<number> {
  const started = Date.now();
  await whileAlive(
    pid,
    log,
    frame.waitForFunction((wanted) => document.body?.innerText.includes(wanted) === true, text, {
      polling: 200,
      timeout
    })
  );
  return Date.now() - started;
}

/**
 * Resolves once `frame` loaded nothing new for a second: the server-rendered text shows before the
 * client's modules load and hydrate, and an edit made before then is not in the client's module
 * graph, so the dev server has nothing to hot-replace there (SvelteKit reloads only its SSR copy).
 */
async function settled(frame: Frame, pid: number, log: string): Promise<void> {
  await whileAlive(
    pid,
    log,
    frame.waitForFunction(
      () => {
        const state = (globalThis as { __vkSettle?: { count: number; since: number } }).__vkSettle ?? {
          count: -1,
          since: 0
        };
        const count = performance.getEntriesByType("resource").length;
        if (count !== state.count) Object.assign(globalThis, { __vkSettle: { count, since: Date.now() } });
        return count === state.count && Date.now() - state.since >= 1000 && document.readyState === "complete";
      },
      undefined,
      { polling: 100, timeout: 120_000 }
    )
  );
}

/** `npm run <script> -- <args>` in the background, its output in `log`; resolves with npm's pid once `ready` is printed. */
async function serve(
  script: string,
  args: readonly string[],
  env: readonly string[],
  ready: RegExp,
  log: string
): Promise<{ readonly pid: number; readonly ms: number }> {
  logs.push(log);
  const argv = [NPM_CLI, "run", script, ...(args.length === 0 ? [] : ["--", ...args])];
  const started = Date.now();
  const pid = await page.evaluate(([argv, cwd, env, log]) => window.vk.spawnNode(argv, { cwd, log, env }), [
    argv,
    APP,
    [...ENV, ...env],
    log
  ] as const);
  await waitForLog(log, ready, pid);
  return { pid, ms: Date.now() - started };
}

/** Stops `npm run` and everything it started: npm forwards SIGTERM to its script. */
async function stop(pid: number): Promise<void> {
  await page.evaluate((target) => window.vk.kill(target, 15), pid);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && (await page.evaluate(() => window.vk.processes())).processes.length > 1)
    await delay(250);
}

/** `npm run dev`: the page renders, and an edit applies. */
async function develop(): Promise<void> {
  assert.ok(framework !== undefined);
  const devScript = framework.devScript ?? "dev";
  const dev = await serve(devScript, framework.devArgs(PORT), [], framework.devReady, "/tmp/dev.log");
  await page.evaluate((port) => window.preview.open(port), PORT);
  const frame = await session.frame(PORT);
  const firstPage = await shows(frame, dev.pid, "/tmp/dev.log", framework.renders);
  check(
    `${NAME}: npm run ${devScript} listens ${dev.ms} ms after spawn; the starter's page renders ("${framework.renders}") ${firstPage} ms after the preview opened`
  );

  await settled(frame, dev.pid, "/tmp/dev.log");
  await frame.evaluate(() => Reflect.set(globalThis, "__noReload", true));
  const { edit } = framework;
  await write(`${APP}/${edit.file}`, source(edit.file).replace(edit.from, edit.to));
  // A reload replaces the frame's document; the frame handle stays.
  const applied = await shows(frame, dev.pid, "/tmp/dev.log", edit.shows, 120_000);
  const kept = await frame.evaluate(() => Reflect.get(globalThis, "__noReload") === true).catch(() => false);
  if (framework.hotReplaces) assert.equal(kept, true, `${edit.file}: the edit applies without a reload`);
  check(
    `${NAME}: an edit to ${edit.file} shows "${edit.shows}" in ${applied} ms, ${kept ? "hot-replaced, no reload" : "after a reload"}`
  );
  await stop(dev.pid);
  await write(`${APP}/${edit.file}`, source(edit.file));
}

async function journey(): Promise<void> {
  assert.ok(framework !== undefined);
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
  // A starter's own .npmrc (SvelteKit's engine-strict) stays; the registry line is added.
  const npmrc = fs.existsSync(path.join(FIXTURE, ".npmrc")) ? source(".npmrc") : "";
  await write(`${APP}/.npmrc`, `${npmrc}registry=${registry.url}\n`);

  const install = await sh("npm install --no-audit --no-fund");
  ok(install, "npm install");
  check(`${NAME}: npm install in ${install.ms.toFixed(0)} ms: ${install.stdout.trim().split("\n").at(-1)}`);
  if (STOP_AFTER === "install") return;
  if (!SKIP_DEV) await develop();
  if (STOP_AFTER === "dev") return;

  const build = await sh("npm run build");
  ok(build, "npm run build");
  const listed = await sh(framework.buildOutputs.map((file) => `test -f ${file}`).join(" && "));
  ok(listed, `npm run build writes ${framework.buildOutputs.join(", ")}`);
  check(`${NAME}: npm run build in ${build.ms.toFixed(0)} ms writes ${framework.buildOutputs.join(", ")}`);
  if (STOP_AFTER === "build" || framework.serve === undefined) return;

  const { serve: serving } = framework;
  const port = PORT + 1;
  const served = await serve(serving.script, serving.args(port), serving.env(port), serving.ready, "/tmp/serve.log");
  await page.evaluate((target) => window.preview.open(target), port);
  const built = await session.frame(port);
  const builtPage = await shows(built, served.pid, "/tmp/serve.log", framework.renders);
  check(
    `${NAME}: npm run ${serving.script} serves the build ${served.ms} ms after spawn; the page renders in ${builtPage} ms`
  );
  await stop(served.pid);
}

try {
  await journey();
} catch (error) {
  console.log(session.console.slice(-80).join("\n"));
  for (const frame of page.frames()) {
    console.log(
      `--- frame ${frame.url()}: ${await frame.evaluate(() => document.body?.innerText.slice(0, 600)).catch(String)}`
    );
    if (TRACE)
      console.log(
        `--- its resources:\n${await frame
          .evaluate(() =>
            performance
              .getEntriesByType("resource")
              .map((entry) => `${(entry as PerformanceResourceTiming).responseStatus} ${entry.name}`)
              .join("\n")
          )
          .catch(String)}`
      );
  }
  for (const log of logs) console.log(`--- ${log}\n${(await read(log).catch(() => "")).slice(-8000)}`);
  throw error;
} finally {
  await session.close();
  await registry.close();
}
