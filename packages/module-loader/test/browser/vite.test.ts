/**
 * Real Vite 8 on the real Node layer in Chrome. Each project, with `vite` and Rolldown's wasm
 * binding (`@rolldown/binding-wasm32-wasi` at Rolldown's own version, which Rolldown picks on
 * linux/wasm32) installed, is copied into the kernel filesystem; `vite --version` and `vite build`
 * run as `node` processes and must match host Node 24.17.0 running the same wasm binding
 * (`NAPI_RS_FORCE_WASI=true`; `1` loads the native binding): the same version line, and every
 * emitted file byte for byte. Projects that are missing are skipped:
 *
 *   VK_VITE_PROJECT=<smallest project> VK_VITE_REACT=<tests/fixtures/vite-react, installed> node packages/module-loader/test/browser/vite.test.ts
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { check } from "../report.ts";
import { loadTree, openSession, runNode } from "./harness.ts";

const SCRATCH = "/private/tmp/claude-501/s/683499648818/scratchpad/vk-node-wasi";
const PROJECTS = [
  { name: "smallest project", dir: process.env["VK_VITE_PROJECT"] ?? `${SCRATCH}/vite-proj` },
  { name: "React fixture", dir: process.env["VK_VITE_REACT"] ?? `${SCRATCH}/vite-react` }
] as const;
const VITE = "node_modules/vite/bin/vite.js";
const STANDINS = "/workspace/vk-standins.cjs";

/**
 * Test setup only: node:http2 loads a binding the net unit implements. Vite loads it at start and
 * does not use it in a build; a stand-in that fails on use lets it load. Delete this once it lands.
 */
const STANDIN_SOURCE = `
const Module = require("node:module");
const unavailable = () => { throw new Error("http2 is a stand-in in this test"); };
const http2 = { constants: {}, createServer: unavailable, createSecureServer: unavailable, connect: unavailable };
const load = Module._load;
Module._load = function (request, ...rest) { return request === "node:http2" || request === "http2" ? http2 : Reflect.apply(load, this, [request, ...rest]); };
`;

/** The module script a project's index.html loads, as a root-relative URL. */
const ENTRY = /<script[^>]*type="module"[^>]*src="([^"]+)"/;

/**
 * The dev server in a guest: it listens, serves the page, the transformed entry module, and its
 * client, and after the entry changes on disk its HMR socket carries the reload fs.watch set off.
 * The edit waits for the watcher's ready event, so the change cannot land before the watch exists.
 */
const DEV_PROBE = `
import fs from 'node:fs';
import http from 'node:http';
import { createServer } from 'vite';
setTimeout(() => { console.log('timed out'); process.exit(3); }, 30000).unref();
const entry = /<script[^>]*type="module"[^>]*src="([^"]+)"/.exec(fs.readFileSync('index.html', 'utf8'))[1];
const get = (path) => new Promise((resolve) => http.get({ host: '127.0.0.1', port: 5173, path }, (res) => {
  let body = '';
  res.setEncoding('utf8').on('data', (d) => (body += d)).on('end', () => resolve(res.statusCode + ' ' + res.headers['content-type'] + ' ' + (body.includes('edited') ? 'edited' : 'original')));
}));
const server = await createServer({ configFile: false, root: process.cwd(), logLevel: 'silent', server: { host: '127.0.0.1', port: 5173, strictPort: true } });
const watching = new Promise((resolve) => server.watcher.once('ready', resolve));
await server.listen();
console.log(server.resolvedUrls.local.join(','));
for (const path of ['/', entry, '/@vite/client']) console.log(path, await get(path));
await watching;
const reload = await new Promise((resolve) => {
  const ws = new WebSocket('ws://127.0.0.1:5173/', 'vite-hmr');
  const seen = [];
  ws.onmessage = (message) => {
    const { type } = JSON.parse(String(message.data));
    seen.push(type);
    if (type === 'connected') fs.appendFileSync('.' + entry, ';console.log("edited");');
    if (type === 'full-reload' || type === 'update') { ws.close(); resolve(seen.join(' ')); }
  };
});
console.log('hmr', reload);
console.log(entry, await get(entry));
await server.close();
`;

type Digests = Record<string, { readonly sha256: string; readonly size: number }>;

function hostDigests(dir: string, relative = ""): Digests {
  const out: Digests = {};
  for (const entry of fs.readdirSync(path.join(dir, relative), { withFileTypes: true })) {
    const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) Object.assign(out, hostDigests(dir, child));
    else {
      const bytes = fs.readFileSync(path.join(dir, child));
      out[child] = { sha256: crypto.createHash("sha256").update(bytes).digest("hex"), size: bytes.byteLength };
    }
  }
  return out;
}

const present = PROJECTS.filter((project) => fs.existsSync(path.join(project.dir, "node_modules/@rolldown/binding-wasm32-wasi/package.json")));
for (const project of PROJECTS.filter((candidate) => !present.includes(candidate))) console.log(`  skip ${project.name}: no node_modules/@rolldown/binding-wasm32-wasi under ${project.dir}`);

if (present.length > 0) {
  const session = await openSession();
  const { page } = session;
  try {
    await page.evaluate(([file, text]) => window.vk.write(file, text, "entries"), [STANDINS, STANDIN_SOURCE] as const);
    for (const project of present) {
      const mount = `/workspace/${path.basename(project.dir)}`;
      fs.rmSync(path.join(project.dir, "dist"), { recursive: true, force: true });
      const loaded = await loadTree(page, project.dir, mount);
      console.log(`    ${project.name} in the kernel: ${loaded.files} files, ${loaded.links} symlinks, ${(loaded.bytes / 1e6).toFixed(1)} MB in ${(loaded.ms / 1000).toFixed(1)} s`);
      const host = (args: readonly string[]) => spawnSync(process.execPath, [VITE, ...args], { cwd: project.dir, encoding: "utf8", env: { ...process.env, NAPI_RS_FORCE_WASI: "true" } });
      const guest = (args: readonly string[]) => runNode(page, ["-r", STANDINS, VITE, ...args], { cwd: mount });

      const version = host(["--version"]);
      const ourVersion = await guest(["--version"]);
      // The guest is linux/wasm32 by design (design 5.1); the rest of the line must match.
      const expectedVersion = version.stdout.replace(`${process.platform}-${process.arch}`, "linux-wasm32");
      assert.deepEqual([ourVersion.status, ourVersion.stdout], [{ kind: "exited", code: 0 }, expectedVersion], `vite --version\n${ourVersion.stderr}`);
      check(`${project.name}: vite --version prints ${ourVersion.stdout.trim()}, host Node's line with the guest's platform (${ourVersion.ms.toFixed(0)} ms)`);

      const built = host(["build"]);
      assert.equal(built.status, 0, `host vite build: ${built.stderr}`);
      assert.match(built.stderr, /WASI is an experimental feature/, "host Node ran the wasm binding, not the native one");
      const expected = hostDigests(path.join(project.dir, "dist"));
      const run = await guest(["build"]);
      assert.deepEqual(run.status, { kind: "exited", code: 0 }, `vite build in Chrome:\n${run.stdout}${run.stderr}`);
      const ours: Digests = await page.evaluate((dir) => window.vk.digests(dir), `${mount}/dist`);
      assert.deepEqual(ours, expected, "every emitted file equals host Node's");
      const files = Object.keys(expected).length;
      check(`${project.name}: vite build in ${run.ms.toFixed(0)} ms emits ${files} files byte for byte as host Node with the wasm binding: ${Object.keys(expected).sort().join(", ")}`);

      if (project === PROJECTS[0]) {
        await page.evaluate(([file, text]) => window.vk.write(file, text, "entries"), [`${mount}/dev-probe.mjs`, DEV_PROBE] as const);
        const dev = await runNode(page, ["-r", STANDINS, "dev-probe.mjs"], { cwd: mount });
        assert.deepEqual(dev.status, { kind: "exited", code: 0 }, `vite dev server in Chrome:\n${dev.stdout}${dev.stderr}`);
        const entry = ENTRY.exec(fs.readFileSync(path.join(project.dir, "index.html"), "utf8"))?.[1];
        assert.ok(entry !== undefined, `${project.name}: index.html loads no module script`);
        assert.equal(
          dev.stdout,
          [
            "http://127.0.0.1:5173/",
            "/ 200 text/html original",
            `${entry} 200 text/javascript original`,
            "/@vite/client 200 text/javascript original",
            "hmr connected full-reload",
            `${entry} 200 text/javascript edited`,
            ""
          ].join("\n"),
          "the dev server serves, transforms, and reloads over its HMR WebSocket after an edit"
        );
        check(`${project.name}: vite's dev server listens, serves /, ${entry}, and /@vite/client, and an edit to ${entry} reaches its HMR socket as full-reload (${dev.ms.toFixed(0)} ms)`);
      }
    }
  } finally {
    await session.close();
  }
}
