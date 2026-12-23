/**
 * worker_threads and Rolldown's wasm binding in Chrome against host Node 26.15.1, alternating
 * sides each round: `new Worker` to its first message, a 1,000-message ping-pong, loading the
 * binding (cold: the first load in a fresh page; warm: later loads), and `vite build` of the
 * smallest project end to end. Prints median and range per measure.
 *
 *   [VK_VITE_PROJECT=<dir>] node packages/module-loader/test/browser/worker-bench.ts [--rounds 5]
 *
 * The project defaults to tests/fixtures/vite-smallest, from `pnpm fetch:test-inputs`.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { loadTree, openSession, runNode } from "./harness.ts";
import { requireTree } from "./test-inputs.ts";

const args = process.argv.slice(2);
const rounds = Number(args.includes("--rounds") ? args[args.indexOf("--rounds") + 1] : "5");
const project = process.env["VK_VITE_PROJECT"] ?? requireTree("vite-smallest");
const MOUNT = "/workspace/bench";
const STANDINS = "/workspace/vk-standins.cjs";

const SCRIPTS: Readonly<Record<string, string>> = {
  "first-message.mjs": [
    'import { Worker } from "node:worker_threads";',
    "const started = performance.now();",
    "const worker = new Worker(\"require('node:worker_threads').parentPort.postMessage(1)\", { eval: true });",
    'worker.once("message", () => { console.log(JSON.stringify({ firstMessageMs: performance.now() - started })); });'
  ].join("\n"),
  "ping-pong.mjs": [
    'import { Worker } from "node:worker_threads";',
    "const worker = new Worker(\"const { parentPort } = require('node:worker_threads'); parentPort.on('message', (n) => parentPort.postMessage(n));\", { eval: true });",
    "let started = 0;",
    "let count = 0;",
    'worker.on("message", (n) => {',
    "  if (n === -1) { started = performance.now(); worker.postMessage(0); return; }",
    "  if (++count === 1000) { console.log(JSON.stringify({ pingPongMs: performance.now() - started })); worker.terminate(); return; }",
    "  worker.postMessage(n + 1);",
    "});",
    "worker.postMessage(-1);"
  ].join("\n"),
  // An ES module, as Rolldown and its wasi-worker.mjs load it: a CommonJS entry's require() of
  // @emnapi/core (an ES module) is not preloaded (ERR_VK_REQUIRE_ESM_NOT_LOADED).
  "load-binding.mjs": [
    'import { createRequire } from "node:module";',
    "const require = createRequire(import.meta.url);",
    "const started = performance.now();",
    'require("@rolldown/binding-wasm32-wasi");',
    "console.log(JSON.stringify({ bindingLoadMs: performance.now() - started }));"
  ].join("\n")
};

const STANDIN_SOURCE = `
const cares = process.binding("cares_wrap");
cares.ChannelWrap = class ChannelWrap { getServers() { return []; } setServers() { return 0; } setLocalAddress() {} cancel() {} };
const Module = require("node:module");
const unavailable = () => { throw new Error("http2 is a stand-in in this bench"); };
const http2 = { constants: {}, createServer: unavailable, createSecureServer: unavailable, connect: unavailable };
const load = Module._load;
Module._load = function (request, ...rest) { return request === "node:http2" || request === "http2" ? http2 : Reflect.apply(load, this, [request, ...rest]); };
`;

const samples = new Map<string, number[]>();
const note = (key: string, ms: number): void => void samples.set(key, [...(samples.get(key) ?? []), ms]);
const parse = (stdout: string): Record<string, number> =>
  Object.assign(
    {},
    ...stdout
      .trim()
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, number>)
  );

for (const [name, text] of Object.entries(SCRIPTS)) fs.writeFileSync(path.join(project, name), text);
fs.rmSync(path.join(project, "dist"), { recursive: true, force: true });
try {
  for (let round = 0; round < rounds; round += 1) {
    const host = (argv: readonly string[]) => {
      const started = performance.now();
      const result = spawnSync(process.execPath, argv, {
        cwd: project,
        encoding: "utf8",
        env: { ...process.env, NAPI_RS_FORCE_WASI: "true" }
      });
      if (result.status !== 0) throw new Error(`host ${argv.join(" ")}: ${result.stderr}`);
      return { stdout: result.stdout, ms: performance.now() - started };
    };
    const chromeRound = async (): Promise<void> => {
      // A fresh page per round: the binding's first load in it is cold.
      const session = await openSession();
      try {
        await loadTree(session.page, project, MOUNT);
        await session.page.evaluate(([file, text]) => window.vk.write(file, text, "entries"), [
          STANDINS,
          STANDIN_SOURCE
        ] as const);
        const guest = async (argv: readonly string[]) => {
          const run = await runNode(session.page, argv, { cwd: MOUNT });
          if (run.status.kind !== "exited" || run.status.code !== 0)
            throw new Error(`chrome ${argv.join(" ")}: ${run.stderr}`);
          return run;
        };
        for (const [key, value] of Object.entries(parse((await guest(["first-message.mjs"])).stdout)))
          note(`chrome ${key}`, value);
        for (const [key, value] of Object.entries(parse((await guest(["ping-pong.mjs"])).stdout)))
          note(`chrome ${key}`, value);
        note(
          "chrome bindingLoadMs cold",
          parse((await guest(["load-binding.mjs"])).stdout)["bindingLoadMs"] ?? Number.NaN
        );
        note(
          "chrome bindingLoadMs warm",
          parse((await guest(["load-binding.mjs"])).stdout)["bindingLoadMs"] ?? Number.NaN
        );
        note("chrome vite build wall ms", (await guest(["-r", STANDINS, "node_modules/vite/bin/vite.js", "build"])).ms);
      } finally {
        await session.close();
      }
    };
    const hostRound = (): void => {
      for (const [key, value] of Object.entries(parse(host(["first-message.mjs"]).stdout))) note(`host ${key}`, value);
      for (const [key, value] of Object.entries(parse(host(["ping-pong.mjs"]).stdout))) note(`host ${key}`, value);
      note("host bindingLoadMs", parse(host(["load-binding.mjs"]).stdout)["bindingLoadMs"] ?? Number.NaN);
      note("host vite build wall ms", host(["node_modules/vite/bin/vite.js", "build"]).ms);
    };
    if (round % 2 === 0) {
      await chromeRound();
      hostRound();
    } else {
      hostRound();
      await chromeRound();
    }
    console.log(`round ${round + 1}/${rounds} done`);
  }
} finally {
  for (const name of Object.keys(SCRIPTS)) fs.rmSync(path.join(project, name), { force: true });
}

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[mid] ?? Number.NaN) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
};
for (const [key, values] of [...samples].sort((a, b) => a[0].localeCompare(b[0]))) {
  console.log(
    `${key.padEnd(32)} median ${median(values).toFixed(1).padStart(8)} ms  range ${Math.min(...values).toFixed(1)}-${Math.max(...values).toFixed(1)}  (n=${values.length})`
  );
}
