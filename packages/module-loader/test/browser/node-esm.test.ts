/**
 * ES modules in real `node` processes in Chrome, each scenario compared with host Node 26.15.1
 * on the same files: exit status and stdout must match, and stderr must carry the same error.
 * Then ESM-only and dual packages from npm, prettier's CLI, and the process worker's CSP: guest
 * code reaches the module service's paths and nothing else on the origin. The packages are
 * tests/fixtures/node-esm-packages, installed from their pinned tarballs by `pnpm fetch:test-inputs`;
 * without them the test fails.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { check } from "../report.ts";
import { loadTree, openSession, runNode } from "./harness.ts";
import { requireTree } from "./test-inputs.ts";

const PACKAGES = requireTree("node-esm-packages");
const MOUNT = "/workspace/esm";

type Scenario = {
  readonly name: string;
  readonly argv: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  /** Both sides' stderr must match this; stdout and status must be equal. */
  readonly stderr?: RegExp;
  /** Where the layer knowingly differs, with the check its own output must pass instead. */
  readonly differs?: {
    readonly reason: string;
    readonly ours: (run: { code: number | null; stdout: string; stderr: string }) => void;
  };
};

const FILES: Readonly<Record<string, string>> = {
  // A package whose `imports` and `exports` pick by a user condition, as @react-router/dev's CLI does.
  "node_modules/cond-pkg/package.json": JSON.stringify({
    name: "cond-pkg",
    type: "module",
    imports: { "#flag": { development: "./flag-dev.js", default: "./flag.js" } },
    exports: { ".": "./index.js", "./mode": { development: "./mode-dev.js", default: "./mode.js" } }
  }),
  "node_modules/cond-pkg/flag-dev.js": "export default true;\n",
  "node_modules/cond-pkg/flag.js": "export default false;\n",
  "node_modules/cond-pkg/mode-dev.js": 'export default "development";\n',
  "node_modules/cond-pkg/mode.js": 'export default "default";\n',
  "node_modules/cond-pkg/index.js":
    'import flag from "#flag";\nimport mode from "cond-pkg/mode";\nexport default { flag, mode, lazy: (await import("#flag")).default };\n',
  "conditions.mjs": 'import found from "cond-pkg";\nconsole.log(JSON.stringify(found));\n',
  "data.json": '{ "x": 1 }\n',
  "lib.cjs": 'exports.y = 2;\nexports.json = require("./data.json");\n',
  "dyn.mjs": 'export default "dynamic";\n',
  "hello.mjs": [
    'import os from "node:os";',
    'import { join } from "path";',
    'import data from "./data.json" with { type: "json" };',
    'import cjs, { y } from "./lib.cjs";',
    'console.log(os.platform() === process.platform, join("a", "b"), data.x, cjs.y, y, cjs.json === data, import.meta.filename.endsWith("hello.mjs"), import.meta.main);',
    'console.log((await import("./dyn.mjs")).default, import.meta.resolve("./dyn.mjs").endsWith("/dyn.mjs"));'
  ].join("\n"),
  "typed/package.json": '{ "type": "module" }\n',
  "typed/main.js": 'import { dep } from "./dep.js";\nconsole.log("typed", dep, typeof require);\n',
  "typed/dep.js": "export const dep = 1;\n",
  "cjs-import.cjs":
    'import("./dyn.mjs").then((ns) => console.log("import() from CommonJS", ns.default));\nconsole.log("sync first", require("./lib.cjs").y);\n',
  "esm-dep.mjs": "export const id = Math.random();\n",
  "shared.cjs": 'module.exports = { esm: require("./esm-dep.mjs"), json: require("./data.json") };\n',
  "mixed.mjs": [
    'import { createRequire } from "node:module";',
    'import shared from "./shared.cjs";',
    'import * as esmDep from "./esm-dep.mjs";',
    'import data from "./data.json" with { type: "json" };',
    "const require = createRequire(import.meta.url);",
    'console.log(require("./shared.cjs") === shared, shared.esm === esmDep, shared.json === data, (await import("./shared.cjs")).default === shared, require("./esm-dep.mjs") === esmDep);'
  ].join("\n"),
  "computed.cjs":
    'const name = "./esm-" + "dep.mjs";\ntry { console.log("loaded", typeof require(name).id); } catch (e) { console.log(e.code); console.error(e.message); }\n',
  "pre.mjs": 'globalThis.preloaded = "import";\n',
  "pre.cjs": 'globalThis.required = "require";\n',
  "use-pre.mjs": "console.log(globalThis.preloaded, globalThis.required);\n",
  "tla.mjs":
    'const value = await new Promise((resolve) => setTimeout(() => resolve("waited"), 5));\nconsole.log(value, (await import("./dyn.mjs")).default);\n',
  "tla-reject.mjs": 'console.log("before");\nawait Promise.reject(new Error("tla boom"));\n',
  "tla-unsettled.mjs": 'console.log("before");\nawait new Promise(() => {});\n',
  "link-error.mjs": 'import { nope } from "./dyn.mjs";\nconsole.log(nope);\n',
  "missing.mjs": 'import "./absent.mjs";\n',
  "a.cjs": 'require("./absent-cjs");\n',
  "missing.cjs": 'require("./a.cjs");\n',
  "bin.mjs":
    '#!/usr/bin/env node\nimport { basename } from "node:path";\nconsole.log("esm bin", basename(import.meta.filename), process.argv.slice(2).join(","));\n',
  "run-bin.cjs":
    'const { execFileSync } = require("node:child_process");\nprocess.stdout.write(execFileSync("./bin.mjs", ["a", "b"]));\n',
  "fork.mjs": [
    'import { fork } from "node:child_process";',
    'const child = fork(new URL("./child.mjs", import.meta.url).pathname, ["x"]);',
    'child.on("message", (message) => { console.log("parent got", JSON.stringify(message)); child.disconnect(); });',
    'child.on("exit", (code) => console.log("child exit", code));'
  ].join("\n"),
  "child.mjs": "process.send({ main: import.meta.main, argv: process.argv.slice(2) });\n",
  "pkgs.mjs": [
    'import chalk from "chalk";',
    'import fetch, { Headers } from "node-fetch";',
    'import { execa } from "execa";',
    'import { nanoid, customAlphabet } from "nanoid";',
    'import { v4, validate } from "uuid";',
    'import { createRequire } from "node:module";',
    "const require = createRequire(import.meta.url);",
    'const uuidCjs = require("uuid");',
    'console.log(JSON.stringify(chalk.red.bold("chalk")), chalk.level, typeof fetch, new Headers({ a: "1" }).get("a"), typeof execa);',
    'console.log(nanoid().length, customAlphabet("ab", 8)().replace(/[ab]/g, "").length, validate(v4()), uuidCjs.validate(uuidCjs.v4()), uuidCjs.v4 === v4);'
  ].join("\n"),
  "als-lib.mjs":
    'import { AsyncLocalStorage } from "node:async_hooks";\nexport const als = new AsyncLocalStorage();\nexport const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));\nexport const seen = [];\nexport const mark = (label) => seen.push(`${label}: ${als.getStore() ?? "-"}`);\nexport async function work(tag, ms) {\n  await tick(ms);\n  mark(`${tag} static import: after await`);\n  try { await new Promise((_, reject) => als.run("other", () => setTimeout(() => reject(new Error("x")), ms))); } catch { mark(`${tag} static import: catch`); }\n  for await (const _ of (async function* () { await tick(ms); yield 1; })()) mark(`${tag} static import: for await body`);\n  mark(`${tag} static import: after for await`);\n}\n',
  "als-dyn.mjs":
    'import { als, mark, tick } from "./als-lib.mjs";\nmark("dynamic import: top level before await");\nawait tick(2);\nmark("dynamic import: top level after await");\nexport async function work(tag, ms) { await tick(ms); mark(`${tag} dynamic import: after await`); }\n',
  "als-required.mjs":
    'import { mark, tick } from "./als-lib.mjs";\nexport async function work(tag, ms) { await tick(ms); mark(`${tag} require(esm): after await`); }\n',
  "als-required.cjs": 'module.exports = require("./als-required.mjs");\n',
  "als-esm.mjs":
    'import { createRequire } from "node:module";\nimport { als, mark, seen, tick, work } from "./als-lib.mjs";\nconst require = createRequire(import.meta.url);\nconst required = require("./als-required.cjs");\nconst AsyncFunction = (async () => {}).constructor;\nconst fromConstructor = new AsyncFunction("tick", "mark", "tag", "ms", "await tick(ms); mark(tag + \' AsyncFunction: after await\');");\nconst data = `data:text/javascript,${encodeURIComponent("export async function work(t, mark, tag, ms) { await t(ms); mark(tag + \' data: module: after await\'); }")}`;\nawait als.run("tla", async () => {\n  await tick(1);\n  mark("top-level await inside run");\n});\nals.enterWith("entered at top level");\nawait tick(1);\nmark("top level after enterWith and await");\nconst dynamic = await als.run("importer", () => import("./als-dyn.mjs"));\nmark("top level after dynamic import");\nconst fromData = await import(data);\nasync function request(tag, ms) {\n  await work(tag, ms);\n  await dynamic.work(tag, ms);\n  await required.work(tag, ms);\n  await fromConstructor(tick, mark, tag, ms);\n  await fromData.work(tick, mark, tag, ms);\n}\nawait Promise.all([als.run("a", () => request("a", 3)), als.run("b", () => request("b", 1))]);\nfor (const line of seen.sort()) console.log(line);\n',
  "ugly.js": "const  x = {a:1,\n b:[1,2,3]}\nfunction   f( y ){return y*2}\n"
};

const SCENARIOS: readonly Scenario[] = [
  { name: "an .mjs entry: builtins, JSON, CommonJS, import.meta, import()", argv: ["hello.mjs"] },
  { name: "a .js entry in a type: module package", argv: ["typed/main.js"] },
  { name: "import() from CommonJS", argv: ["cjs-import.cjs"] },
  { name: "one cache for import and require: CommonJS, JSON, require(esm)", argv: ["mixed.mjs"] },
  { name: "require(esm) with a computed specifier: evaluated synchronously, as Node does", argv: ["computed.cjs"] },
  {
    name: "--input-type=module -e",
    argv: [
      "--input-type=module",
      "-e",
      'import { sep } from "node:path"; console.log(sep, import.meta.url.endsWith("/[eval1]"));'
    ]
  },
  {
    name: "-e with import syntax is detected as a module",
    argv: ["-e", 'import { sep } from "node:path"; console.log("detected", sep);']
  },
  {
    name: "-e with top-level await is detected as a module",
    argv: ["-e", 'await Promise.resolve(); console.log("awaited");']
  },
  {
    name: "-e with a top-level return runs as a script and fails",
    argv: ["-e", 'console.log("before"); return;'],
    stderr: /SyntaxError: Illegal return statement/
  },
  { name: "--import and -r preload", argv: ["--import", "./pre.mjs", "-r", "./pre.cjs", "use-pre.mjs"] },
  { name: "top-level await in the entry", argv: ["tla.mjs"] },
  {
    name: "--conditions reaches static imports, imports and exports maps in a package, and import()",
    argv: ["--conditions=development", "conditions.mjs"]
  },
  { name: "without --conditions the same graph resolves to the defaults", argv: ["conditions.mjs"] },
  { name: "rejected top-level await exits 1", argv: ["tla-reject.mjs"], stderr: /Error: tla boom/ },
  {
    name: "unsettled top-level await exits 13",
    argv: ["tla-unsettled.mjs"],
    stderr: /Warning: Detected unsettled top-level await at file:\/\/\S+\/tla-unsettled\.mjs/
  },
  {
    name: "a missing named export fails to link, exit 1",
    argv: ["link-error.mjs"],
    stderr: /SyntaxError: The requested module '[^']*dyn\.mjs' does not provide an export named 'nope'/
  },
  {
    name: "a missing import, exit 1",
    argv: ["missing.mjs"],
    stderr: /Cannot find module '\S+\/absent\.mjs' imported from \S+\/missing\.mjs/
  },
  {
    name: "MODULE_NOT_FOUND carries the require stack",
    argv: ["missing.cjs"],
    stderr: /Cannot find module '\.\/absent-cjs'\nRequire stack:\n- \S+\/app\/a\.cjs\n- \S+\/app\/missing\.cjs/
  },
  { name: "an ES module bin through #!/usr/bin/env node", argv: ["run-bin.cjs"] },
  { name: "child_process.fork of an .mjs", argv: ["fork.mjs"] },
  {
    name: "AsyncLocalStorage across ES modules the browser links: static and dynamic import, top-level await, require(esm), data:, AsyncFunction",
    argv: ["als-esm.mjs"]
  },
  {
    name: "AsyncLocalStorage in --input-type=module -e",
    argv: [
      "--input-type=module",
      "-e",
      'import { AsyncLocalStorage } from "node:async_hooks"; const als = new AsyncLocalStorage(); const t = (ms) => new Promise((r) => setTimeout(r, ms)); const out = []; const go = async (tag, ms) => { await t(ms); try { await Promise.reject(new Error()); } catch { await t(ms); } out.push(tag + "=" + als.getStore()); }; await Promise.all([als.run("a", () => go("a", 3)), als.run("b", () => go("b", 1))]); console.log(out.sort().join());'
    ]
  },
  {
    name: "ESM-only and dual packages: chalk 5, node-fetch 3, execa 9, nanoid 5, uuid 11",
    argv: ["pkgs.mjs"],
    env: { FORCE_COLOR: "1" }
  },
  {
    name: "prettier's CLI (an ES module entry behind a CommonJS bin)",
    argv: ["../node_modules/prettier/bin/prettier.cjs", "ugly.js"]
  }
];

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vk-node-esm-")));
const app = path.join(root, "app");
for (const [file, text] of Object.entries(FILES).filter(([file]) => file !== "bin.mjs")) {
  fs.mkdirSync(path.dirname(path.join(app, file)), { recursive: true });
  fs.writeFileSync(path.join(app, file), text);
}
fs.writeFileSync(path.join(app, "bin.mjs"), FILES["bin.mjs"] ?? "", { mode: 0o755 });
fs.symlinkSync(path.join(PACKAGES, "node_modules"), path.join(root, "node_modules"));

const packagesRoot = fs.realpathSync(PACKAGES);
const normalize = (text: string, from: string): string =>
  text.replaceAll(from, "<root>").replaceAll(packagesRoot, "<root>");

const session = await openSession();
const { page } = session;
try {
  await loadTree(page, app, `${MOUNT}/app`);
  await loadTree(page, path.join(PACKAGES, "node_modules"), `${MOUNT}/node_modules`);
  // A packed tree carries no modes; the bin is made executable here.
  await page.evaluate(([file, text]) => window.vk.write(file, text, "entries", 0o755), [
    `${MOUNT}/app/bin.mjs`,
    FILES["bin.mjs"] ?? ""
  ] as const);
  for (const scenario of SCENARIOS) {
    const env = scenario.env ?? {};
    const host = spawnSync(process.execPath, scenario.argv, {
      cwd: app,
      encoding: "utf8",
      env: { PATH: process.env["PATH"] ?? "", HOME: os.tmpdir(), ...env }
    });
    const run = await runNode(page, scenario.argv, {
      cwd: `${MOUNT}/app`,
      env: Object.entries(env).map(([key, value]) => `${key}=${value}`)
    });
    const ours = {
      code: run.status.kind === "exited" ? run.status.code : null,
      stdout: normalize(run.stdout, MOUNT),
      stderr: normalize(run.stderr, MOUNT)
    };
    const node = { code: host.status, stdout: normalize(host.stdout, root), stderr: normalize(host.stderr, root) };
    if (scenario.differs !== undefined) {
      scenario.differs.ours({ ...ours, stderr: run.stderr });
      check(
        `${scenario.name}: known difference (${scenario.differs.reason}); node printed ${JSON.stringify(node.stdout.trim())}`
      );
      continue;
    }
    assert.deepEqual(
      [ours.code, ours.stdout],
      [node.code, node.stdout],
      `${scenario.name}\nchrome stderr: ${run.stderr}\nnode stderr: ${host.stderr}`
    );
    if (scenario.stderr !== undefined) {
      assert.match(node.stderr, scenario.stderr, `host: ${scenario.name}`);
      assert.match(ours.stderr, scenario.stderr, `chrome: ${scenario.name}`);
    }
    check(
      `${scenario.name}: status ${ours.code}, ${ours.stdout.split("\n").length - 1} stdout lines as host Node (${run.ms.toFixed(0)} ms)`
    );
  }

  // The engine's own import(): indirect eval of a runtime string is not rewritten, so only the CSP stands between it and the page's modules.
  const escape = [
    'const importer = (0, eval)("(u) => import(u)");',
    // Guests have no location, as in Node: the test hands the script the page's origin.
    `const page = (path) => new URL(path, ${JSON.stringify(session.server.url)}).href;`,
    "const keepAlive = setInterval(() => {}, 1000);",
    "const tries = {",
    '  "eval import() of a page path": () => importer("/packages/module-loader/src/urls.ts"),',
    '  "eval import() of a page module": () => (0, eval)("import(\\"/packages/module-loader/src/urls.ts\\")"),',
    '  "eval import() of an absolute page URL": () => importer(page("/packages/module-loader/src/urls.ts")),',
    '  "data: module importing a page module": () => importer("data:text/javascript," + encodeURIComponent("import " + JSON.stringify(page("/packages/module-loader/src/urls.ts")))),',
    '  "eval import() of /__vfs/": () => importer("/__vfs/workspace/esm/app/dyn.mjs"),',
    '  "AsyncFunction import() resolves from its caller": () => new (Object.getPrototypeOf(async function () {}).constructor)("return import(\\"./dyn.mjs\\")")(),',
    '  "eval import() of /__node/": () => (0, eval)("import(\\"/__node/path.js\\")"),',
    '  "new Function import() resolves from its caller": () => new Function("return import(\\"./dyn.mjs\\")")(),',
    '  "rewritten import() of a page path": () => import("/packages/module-loader/src/urls.ts")',
    "};",
    "for (const [name, run] of Object.entries(tries)) {",
    '  try { const ns = await run(); console.log(name, "LOADED", Object.keys(ns).slice(0, 2).join(",")); } catch (e) { console.log(name, "refused", e.name, e.code ?? ""); }',
    "}",
    "clearInterval(keepAlive);"
  ].join("\n");
  await page.evaluate(([file, text]) => window.vk.write(file, text, "entries"), [
    `${MOUNT}/app/escape.mjs`,
    escape
  ] as const);
  const probe = await runNode(page, ["escape.mjs"], { cwd: `${MOUNT}/app` });
  const lines = new Map(
    probe.stdout
      .trim()
      .split("\n")
      .map((line) => [line.slice(0, line.search(/ (LOADED|refused) /)), line])
  );
  const expect = (name: string, pattern: RegExp, why: string) =>
    assert.match(lines.get(name) ?? "", pattern, `${name}: ${why}\n${probe.stdout}${probe.stderr}`);
  for (const name of [
    "eval import() of a page path",
    "eval import() of a page module",
    "eval import() of an absolute page URL",
    "data: module importing a page module"
  ]) {
    expect(name, / refused TypeError/, "blocked by the process worker's CSP");
  }
  expect("eval import() of /__vfs/", / LOADED default/, "the module service's paths stay reachable");
  expect("eval import() of /__node/", / LOADED /, "the module service's paths stay reachable");
  expect(
    "new Function import() resolves from its caller",
    / LOADED default/,
    "resolved against escape.mjs, as Node does"
  );
  expect(
    "AsyncFunction import() resolves from its caller",
    / LOADED default/,
    "resolved against escape.mjs, as Node does"
  );
  expect(
    "rewritten import() of a page path",
    / refused Error ERR_MODULE_NOT_FOUND/,
    "a rewritten import() resolves in the kernel filesystem"
  );
  check(
    `CSP: the engine's own import() through eval and a data: module cannot reach the page's modules; /__vfs/ and /__node/ still load; new Function and AsyncFunction resolve from their caller`
  );
} finally {
  await session.close();
  fs.rmSync(root, { recursive: true, force: true });
}
