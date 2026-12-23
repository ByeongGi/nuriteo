/**
 * A small project whose package.json files hit the corners of Node's resolution algorithms:
 * conditions, arrays with invalid targets, patterns with trailers, null targets, invalid
 * segments, numeric keys, mixed sugar, imports to packages, self references, symlinks (pnpm
 * layout and a loop), broken package.json, legacy main fallbacks, directories, queries.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Pair } from "./corpus.ts";

type Tree = { readonly [name: string]: string | Tree | { readonly symlink: string } };

function isLink(value: Tree[string]): value is { readonly symlink: string } {
  return typeof value === "object" && "symlink" in value && typeof value.symlink === "string";
}

function write(dir: string, tree: Tree): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, value] of Object.entries(tree)) {
    const at = path.join(dir, name);
    if (typeof value === "string") fs.writeFileSync(at, value);
    else if (isLink(value)) fs.symlinkSync(value.symlink, at);
    else write(at, value);
  }
}

const json = (value: unknown) => JSON.stringify(value);
const js = "export default 1;\n";

export const TREE: Tree = {
  "package.json": json({
    name: "app",
    type: "module",
    imports: {
      "#dep": "dep",
      "#dep/*": "dep/*",
      "#local": "./src/local.js",
      "#local/*.js": "./src/*.js",
      "#cond": { node: "./src/node.js", default: "./src/default.js" },
      "#bad": "../outside.js",
      "#null": null
    }
  }),
  "main.js": js,
  "main.cjs": "module.exports = 1;\n",
  src: {
    "local.js": js,
    "node.js": js,
    "default.js": js,
    "x.js": js,
    dir: { "index.js": js },
    "a b.js": js,
    "q.js": js
  },
  node_modules: {
    dep: {
      "package.json": json({
        name: "dep",
        exports: {
          ".": { import: "./esm.js", require: "./cjs.js" },
          "./array": ["./missing-first.js", "./esm.js"],
          "./array-invalid": ["bad-target", "./esm.js"],
          "./array-null": [null],
          "./features/*.js": "./src/features/*.js",
          "./features/private/*": null,
          "./trailer/*.mjs": "./src/*.mjs",
          "./star/*": "./src/*/index.js",
          "./deep/*": { node: { import: "./src/*.js" } },
          "./outside": "../outside.js",
          "./nm": "./node_modules/x.js",
          "./dotdot/*": "./src/*",
          "./abs": "/abs.js",
          "./url": "https://example.com/x.js",
          "./dir/": "./src/",
          "./number": 5,
          "./numeric-keys": { "0": "./esm.js" },
          "./query": "./esm.js?x=1",
          "./package.json": "./package.json"
        }
      }),
      "esm.js": js,
      "cjs.js": "module.exports = 1;\n",
      src: { features: { "a.js": js, private: { "b.js": js } }, "x.mjs": js, one: { "index.js": js }, "x.js": js }
    },
    sugar: {
      "package.json": json({ name: "sugar", exports: { node: "./node.js", default: "./default.js" } }),
      "node.js": js,
      "default.js": js
    },
    mixed: {
      "package.json": json({ name: "mixed", exports: { ".": "./a.js", node: "./b.js" } }),
      "a.js": js,
      "b.js": js
    },
    string: { "package.json": json({ name: "string", exports: "./main.js" }), "main.js": js },
    legacy: { "package.json": json({ name: "legacy", main: "lib/entry" }), lib: { "entry.js": js, "sub.js": js } },
    "legacy-dir": { "package.json": json({ name: "legacy-dir", main: "lib" }), lib: { "index.json": "{}" } },
    "legacy-broken": { "package.json": json({ name: "legacy-broken", main: "nope.js" }), "index.js": js },
    "legacy-empty": { "package.json": json({ name: "legacy-empty" }) },
    "no-pjson": { "index.js": js, "sub.js": js },
    "bad-json": { "package.json": "{ not json", "index.js": js },
    "self-ref": {
      "package.json": json({
        name: "self-ref",
        exports: { ".": "./index.js", "./feature": "./feature.js", "./gone": "./gone.js" }
      }),
      "index.js": js,
      "feature.js": js
    },
    "type-cjs": {
      "package.json": json({ name: "type-cjs", type: "commonjs", main: "./index.js" }),
      "index.js": "module.exports = 1;\n"
    },
    "@scope": {
      pkg: {
        "package.json": json({ name: "@scope/pkg", exports: { ".": "./i.js", "./*": "./*.js" } }),
        "i.js": js,
        "x.js": js
      }
    },
    ".pnpm": {
      "linked@1.0.0": {
        node_modules: {
          linked: { "package.json": json({ name: "linked", main: "index.js" }), "index.js": js, "self.js": js }
        }
      }
    },
    linked: { symlink: ".pnpm/linked@1.0.0/node_modules/linked" },
    loop: { symlink: "loop" }
  }
};

export function buildFixture(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vk-resolve-")));
  write(root, TREE);
  return root;
}

const SPECIFIERS = [
  "dep",
  "dep/array",
  "dep/array-invalid",
  "dep/array-null",
  "dep/features/a.js",
  "dep/features/private/b.js",
  "dep/features/missing.js",
  "dep/trailer/x.mjs",
  "dep/trailer/x.js",
  "dep/star/one",
  "dep/deep/x",
  "dep/outside",
  "dep/nm",
  "dep/dotdot/x.js",
  "dep/dotdot/../x.js",
  "dep/abs",
  "dep/url",
  "dep/dir/x.js",
  "dep/number",
  "dep/numeric-keys",
  "dep/query",
  "dep/package.json",
  "dep/esm.js",
  "dep/features/a.js%2F",
  "dep/features/%2e%2e/x.js",
  "sugar",
  "sugar/x",
  "mixed",
  "string",
  "string/main.js",
  "legacy",
  "legacy/lib/sub",
  "legacy/lib/sub.js",
  "legacy-dir",
  "legacy-broken",
  "legacy-empty",
  "no-pjson",
  "no-pjson/sub",
  "no-pjson/sub.js",
  "bad-json",
  "bad-json/index.js",
  "self-ref",
  "type-cjs",
  "@scope/pkg",
  "@scope/pkg/x",
  "@scope/pkg/y",
  "@scope",
  "linked",
  "linked/self.js",
  "loop",
  "loop/x.js",
  "app",
  "#dep",
  "#dep/esm.js",
  "#local",
  "#local/x.js",
  "#local/missing.js",
  "#cond",
  "#bad",
  "#null",
  "#missing",
  "#",
  "#local/",
  "./src/x.js",
  "./src/x",
  "./src/dir",
  "./src/dir/",
  "./src/a b.js",
  "./src/a%20b.js",
  "./src/q.js?t=1",
  "./src/q.js#frag",
  "./src/%2e%2e/main.js",
  "./src/x.js/",
  "../escape.js",
  "file:///nope.js",
  "fs",
  "node:fs",
  "node:nope",
  "test",
  "node:test",
  "data:text/javascript,1",
  "https://example.com/x.js",
  ".",
  "..",
  "./",
  "/"
];

export function fixturePairs(root: string): Pair[] {
  const parents = [
    path.join(root, "main.js"),
    path.join(root, "main.cjs"),
    path.join(root, "node_modules/self-ref/index.js"),
    path.join(root, "node_modules/.pnpm/linked@1.0.0/node_modules/linked/index.js")
  ];
  const extra = ["self-ref/feature", "self-ref/missing", "self-ref/gone", "./self.js"];
  return parents.flatMap((parent) =>
    [...SPECIFIERS, ...extra].flatMap((specifier) => [
      { mode: "import" as const, parent, specifier },
      { mode: "require" as const, parent, specifier }
    ])
  );
}
