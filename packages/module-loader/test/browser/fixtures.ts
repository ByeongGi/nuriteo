/**
 * Module graphs whose `main.js` default export reports what the engine did. The same tree
 * runs in host Node (the oracle) and, copied to the same path in the kernel, in Chrome.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

type Tree = { readonly [name: string]: string | Uint8Array | Tree | { readonly symlink: string } };

const json = (value: unknown) => JSON.stringify(value);
const lines = (...text: string[]) => `${text.join("\n")}\n`;
/** Exports `ans()` returning 42 and an immutable i32 global `g` holding 7. */
const ANSWER_WASM = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 127, 3, 2, 1, 0, 6, 6, 1, 127, 0, 65, 7, 11, 7, 11, 2, 3, 97, 110,
  115, 0, 0, 1, 103, 3, 0, 10, 6, 1, 4, 0, 65, 42, 11
]);
const errorOf =
  "const errorOf = (e) => ({ name: e?.name, code: e?.code, message: String(e?.message).replaceAll(ROOT, '<root>') });";
const root = "const ROOT = new URL('../', import.meta.url).pathname.replace(/\\/$/, '');";

export const CASES = [
  "cycle",
  "tla",
  "dynamic",
  "json",
  "cjs",
  "require-esm",
  "meta",
  "static-missing",
  "static-missing-side",
  "static-not-exported",
  "named-missing",
  "stack",
  "builtins",
  "resolution",
  "wasm"
] as const;

export const TREE: Tree = {
  "package.json": json({
    name: "fixtures",
    type: "module",
    exports: { "./self": "./resolution/internal-default.js" },
    imports: { "#internal": { node: "./resolution/internal-node.js", default: "./resolution/internal-default.js" } }
  }),
  cycle: {
    "a.js": lines(
      'import { b, readA } from "./b.js";',
      "export let a = 1;",
      "export function incA() { a++; }",
      "export const seenBAtEval = b;"
    ),
    "b.js": lines(
      'import { a, incA } from "./a.js";',
      'export let b = "b";',
      "export function readA() { return a; }",
      "export function bumpViaA() { incA(); return a; }"
    ),
    "main.js": lines(
      'import { a, incA, seenBAtEval } from "./a.js";',
      'import { readA, bumpViaA } from "./b.js";',
      "export default () => { const before = readA(); incA(); const after = readA(); const viaB = bumpViaA(); return { before, after, viaB, liveInMain: a, seenBAtEval }; };"
    )
  },
  tla: {
    "slow.js": lines(
      "globalThis.__order ??= [];",
      'globalThis.__order.push("slow:start");',
      "await new Promise((r) => setTimeout(r, 30));",
      'globalThis.__order.push("slow:end");',
      'export const v = "slow";'
    ),
    "other.js": lines('globalThis.__order ??= []; globalThis.__order.push("other");', "export const o = 1;"),
    "dep.js": lines(
      'import { v } from "./slow.js";',
      'globalThis.__order.push("dep:" + v);',
      'export const d = v + "+dep";'
    ),
    "main.js": lines(
      'import { d } from "./dep.js";',
      'import { o } from "./other.js";',
      'globalThis.__order.push("main");',
      "export default () => ({ d, o, order: globalThis.__order });"
    )
  },
  dynamic: {
    parts: { "x.js": 'export default "part-x";\n', "y.cjs": "module.exports = { y: 'part-y' };\n" },
    "main.js": lines(
      root,
      errorOf,
      'import * as staticX from "./parts/x.js";',
      "export default async () => {",
      '  const name = "x";',
      '  const a = await import("./parts/" + name + ".js");',
      "  const c = await import(`./parts/${name}.js`);",
      '  const y = await import("./parts/y" + ".cjs");',
      '  const missing = await import("./parts/" + "nope.js").then(() => \'loaded\', errorOf);',
      "  const bare = await import(\"not-installed-\" + name).then(() => 'loaded', errorOf);",
      "  const notString = await import({ toString: () => './parts/x.js' }).then((m) => m.default, errorOf);",
      "  return { a: a.default, sameInstance: a === c && a === staticX, y: y.default, yNamed: y.y, missing, bare, notString };",
      "};"
    )
  },
  json: {
    "d.json": '{"hello":"world","n":[1,2]}',
    "main.js": lines(
      root,
      errorOf,
      'import d from "./d.json" with { type: "json" };',
      'import { createRequire } from "node:module";',
      "const require = createRequire(import.meta.url);",
      "export default async () => {",
      "  const noAttribute = await import(\"./d.json\").then(() => 'loaded', errorOf);",
      '  const dynamic = await import("./d.json", { with: { type: "json" } });',
      '  const wrongType = await import("./main.js", { with: { type: "json" } }).then(() => \'loaded\', errorOf);',
      '  return { d, sameAsDynamic: dynamic.default === d, sameAsRequire: require("./d.json") === d, keys: Object.keys(dynamic), noAttribute, wrongType };',
      "};"
    )
  },
  cjs: {
    "base.cjs": lines('exports.base = "base"; exports.shared = { n: 0 };'),
    "lib.cjs": lines(
      'exports.direct = "direct";',
      'Object.defineProperty(exports, "getter", { enumerable: true, get() { return "g"; } });',
      "exports.counter = 0;",
      "exports.inc = function () { exports.counter++; };"
    ),
    "re.cjs": lines('const named = "named";', 'module.exports = { ...require("./base.cjs"), named };'),
    "esmodule.cjs": lines(
      'Object.defineProperty(exports, "__esModule", { value: true });',
      'exports.default = "inner-default";',
      'exports.other = "other";'
    ),
    "fn.cjs": lines("module.exports = function callable() { return 'called'; };", "module.exports.extra = 1;"),
    "main.js": lines(
      'import lib, { direct, counter, inc } from "./lib.cjs";',
      'import re, { base, named, shared } from "./re.cjs";',
      'import * as libNs from "./lib.cjs";',
      'import esm, * as esmNs from "./esmodule.cjs";',
      'import fn, { extra } from "./fn.cjs";',
      'import { createRequire } from "node:module";',
      "const require = createRequire(import.meta.url);",
      "export default () => {",
      "  inc();",
      "  return { direct, getter: lib.getter, counterLiveFromImport: counter, counterOnObject: lib.counter, base, named, reKeys: Object.keys(re),",
      "    nsKeys: Object.keys(libNs).sort(), moduleExportsIsDefault: libNs['module.exports'] === lib, sameInstanceViaRequire: require('./lib.cjs') === lib,",
      "    sharedIdentity: require('./base.cjs').shared === shared, esmDefault: typeof esm, esmNsKeys: Object.keys(esmNs).sort(), esmNsDefault: esmNs.default === esm,",
      "    fn: fn(), extra };",
      "};"
    )
  },
  "require-esm": {
    "esm.mjs": lines("export const id = Math.random();", 'export default "esm-default";'),
    "override.mjs": lines(
      "const value = { custom: true };",
      'export { value as "module.exports" };',
      "export const other = 1;"
    ),
    "lazy.mjs": "export const lazy = 1;\n",
    "user.cjs": lines(
      'const e = require("./esm.mjs");',
      'const o = require("./override.mjs");',
      'let lazy; try { lazy = require("./lazy.mjs").lazy; } catch (err) { lazy = err.code; }',
      "module.exports = { e, o, lazy };"
    ),
    "main.js": lines(
      'import * as esm from "./esm.mjs";',
      'import "./override.mjs";',
      'import user from "./user.cjs";',
      "export default () => ({ sameNamespace: user.e === esm, sameInstance: user.e.id === esm.id, tag: Object.prototype.toString.call(user.e), keys: Object.keys(user.e), esModule: user.e.__esModule,",
      "  defaultViaRequire: user.e.default, override: user.o, lazy: user.lazy });"
    )
  },
  meta: {
    "dep.js": "export const depMain = import.meta.main;\n",
    "main.js": lines(
      root,
      'import { fileURLToPath } from "node:url";',
      'import { depMain } from "./dep.js";',
      "const strip = (s) => s.replaceAll(ROOT, '<root>');",
      "export default () => ({",
      "  url: strip(import.meta.url), filename: strip(import.meta.filename), dirname: strip(import.meta.dirname),",
      "  viaFileURLToPath: strip(fileURLToPath(import.meta.url)), main: import.meta.main, depMain,",
      "  resolvedPackage: strip(import.meta.resolve('cond-pkg')), resolvedBuiltin: import.meta.resolve('fs'), resolvedMissing: strip(import.meta.resolve('./missing.js')),",
      "  ignoresParentArgument: strip(import.meta.resolve('./x.js', new URL('../cycle/', import.meta.url).href)),",
      "  newURL: strip(new URL('./asset.txt', import.meta.url).href), sameObject: import.meta === import.meta",
      "});"
    )
  },
  "main-entry": {
    "dep.js": "export const depMain = import.meta.main;\n",
    "main.js": lines(
      'import { depMain } from "./dep.js";',
      "const result = { main: import.meta.main, depMain };",
      "if (import.meta.main) process.stdout.write(JSON.stringify(result));",
      "export default () => result;"
    )
  },
  "static-missing": {
    "side.js": "globalThis.__sideRan = true;\nexport {};\n",
    "main.js": lines('import "./side.js";', 'import missing from "./missing.js";', "export default () => missing;")
  },
  "static-missing-side": { "main.js": "export default () => ({ sideRan: globalThis.__sideRan === true });\n" },
  "static-not-exported": { "main.js": lines('import x from "cond-pkg/private.js";', "export default () => x;") },
  "named-missing": {
    "a.js": "export const a = 1;\n",
    "main.js": lines('import { nope } from "./a.js";', "export default () => nope;")
  },
  stack: {
    "thrower.js": lines("export function boom() {", '  throw new Error("boom");', "}"),
    "thrower.cjs": lines(
      '"use strict";',
      "module.exports = function cjsBoom() {",
      '  throw new Error("cjs boom");',
      "};"
    ),
    "main.js": lines(
      'import { boom } from "./thrower.js";',
      'import cjsBoom from "./thrower.cjs";',
      "const frame = (fn) => { try { fn(); } catch (e) { return /\\(([^)]+)\\)/.exec(e.stack.split('\\n')[1])[1].replace(/\\/[^]*\\/stack\\//, '/<root>/stack/'); } };",
      "export default () => ({ esm: frame(boom), cjs: frame(cjsBoom) });"
    )
  },
  builtins: {
    "main.js": lines(
      errorOf.replace("ROOT", "'<none>'"),
      'import fs, { readFileSync } from "node:fs";',
      'import * as fsNs from "fs";',
      'import * as promises from "fs/promises";',
      'import * as test from "node:test";',
      "export default async () => ({",
      "  sameFunction: readFileSync === fs.readFileSync, fsKeys: Object.keys(fsNs).length, hasModuleExports: 'module.exports' in fsNs, promisesHasDefault: 'default' in promises,",
      "  schemeOnlyHasDefault: 'default' in test,",
      "  unknown: await import('node:nope').then(() => 'loaded', errorOf), schemeOnly: await import('test').then(() => 'loaded', (e) => e.code)",
      "});"
    )
  },
  resolution: {
    "internal-node.js": 'export default "internal-node";\n',
    "internal-default.js": 'export default "internal-default";\n',
    dir: { "index.js": "export default 1;\n" },
    "main.js": lines(
      root,
      errorOf,
      'import cond from "cond-pkg";',
      'import sub from "cond-pkg/sub/x";',
      'import self from "fixtures/self";',
      'import internal from "#internal";',
      'import linked, { id as id1 } from "linked";',
      'import { id as id2 } from "../node_modules/.pnpm/linked@1.0.0/node_modules/linked/index.js";',
      'import data from "data:text/javascript,export default 42";',
      'import { createRequire } from "node:module";',
      "const require = createRequire(import.meta.url);",
      "export default async () => ({",
      "  cond, condRequire: require('cond-pkg'), sub, self, internal, linked, symlinkIdentity: id1 === id2, data,",
      "  dirImport: await import('./dir').then(() => 'loaded', errorOf), query: (await import('./internal-node.js?v=1')) !== (await import('./internal-node.js')),",
      "  requireResolve: require.resolve('cond-pkg').replaceAll(ROOT, '<root>'), requireMissing: (() => { try { require('./nope'); } catch (e) { return errorOf(e); } })()",
      "});"
    )
  },
  wasm: {
    "a.wasm": ANSWER_WASM,
    "main.js": lines(
      'import * as instance from "./a.wasm";',
      "export default () => ({ keys: Object.keys(instance), ans: instance.ans(), global: instance.g });"
    )
  },
  node_modules: {
    "cond-pkg": {
      "package.json": json({
        name: "cond-pkg",
        exports: { ".": { import: "./import.js", require: "./require.cjs" }, "./sub/*": "./sub/*.js" }
      }),
      "import.js": 'export default "cond:import";\n',
      "require.cjs": 'module.exports = "cond:require";\n',
      "private.js": "export default 1;\n",
      sub: { "x.js": 'export default "sub-x";\n' }
    },
    ".pnpm": {
      "linked@1.0.0": {
        node_modules: {
          linked: {
            "package.json": json({ name: "linked", type: "module", main: "index.js" }),
            "index.js": 'export const id = {};\nexport default "linked";\n'
          }
        }
      }
    },
    linked: { symlink: ".pnpm/linked@1.0.0/node_modules/linked" }
  }
};

function isLink(value: Tree[string]): value is { readonly symlink: string } {
  return (
    typeof value === "object" &&
    !(value instanceof Uint8Array) &&
    "symlink" in value &&
    typeof value.symlink === "string"
  );
}

function write(dir: string, tree: Tree): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, value] of Object.entries(tree)) {
    const at = path.join(dir, name);
    if (typeof value === "string" || value instanceof Uint8Array) fs.writeFileSync(at, value);
    else if (isLink(value)) fs.symlinkSync(value.symlink, at);
    else write(at, value);
  }
}

/** Writes the fixtures under a fresh temporary directory and returns its realpath. */
export function writeFixtures(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vk-semantics-")));
  write(dir, TREE);
  return dir;
}
