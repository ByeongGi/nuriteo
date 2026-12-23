import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Resolver } from "../../src/resolver/resolver.ts";
import type { ResolveOutcome } from "../../src/resolver/resolver.ts";
import { parseRange, satisfies } from "../../src/substitution/semver.ts";
import { parseSubstitutionTable, substitutionEnvironment } from "../../src/substitution/table.ts";
import { hostFs } from "../host-fs.ts";
import { check } from "../report.ts";
import { askNode, compare, format, NODE_DEFAULT_CONDITIONS } from "./differential.ts";
import { buildFixture, fixturePairs } from "./fixture-tree.ts";

{
  const root = buildFixture();
  const pairs = fixturePairs(root);
  const node = askNode(pairs);
  const resolver = new Resolver({ conditions: NODE_DEFAULT_CONDITIONS, substitutions: null, cwd: process.cwd() });
  const ours = pairs.map((pair) => format(pair, resolver.resolveSync(pair, hostFs)));
  const mismatches = compare(pairs, node, ours);
  assert.deepEqual(
    mismatches.map((mismatch) => JSON.stringify(mismatch).replaceAll(root, "<root>")),
    [],
    "every fixture pair resolves as host Node resolves it"
  );
  check(
    `fixture tree: ${pairs.length} (mode, parent, specifier) pairs match host Node, including ${node.filter((answer) => !answer.ok).length} errors by code and message`
  );
  fs.rmSync(root, { recursive: true });
}

function project(tree: Record<string, string>): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vk-subst-")));
  for (const [file, text] of Object.entries(tree)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}

function pkg(name: string, version: string): string {
  return JSON.stringify({ name, version, main: "index.js" });
}

function failure(outcome: ResolveOutcome): { readonly code: string; readonly message: string } {
  assert.equal(outcome.ok, false, "expected a failure");
  return outcome.ok ? { code: "", message: "" } : outcome.failure;
}

function filePath(outcome: ResolveOutcome): string {
  assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.failure.message);
  return outcome.ok && outcome.resolution.kind === "file" ? outcome.resolution.path : "";
}

{
  const root = project({
    "main.js": "",
    "node_modules/lightningcss/package.json": pkg("lightningcss", "1.30.1"),
    "node_modules/lightningcss/index.js": "",
    "node_modules/esbuild/package.json": pkg("esbuild", "0.27.0"),
    "node_modules/esbuild/index.js": "",
    "node_modules/esbuild-wasm/package.json": pkg("esbuild-wasm", "0.25.0"),
    "node_modules/esbuild-wasm/index.js": "",
    "node_modules/rollup/package.json": pkg("rollup", "3.29.4"),
    "node_modules/rollup/index.js": "",
    "node_modules/@swc/core/package.json": pkg("@swc/core", "1.9.0"),
    "node_modules/@swc/core/index.js": "",
    "node_modules/@swc/wasm/package.json": JSON.stringify({
      name: "@swc/wasm",
      version: "1.9.0",
      exports: { ".": "./wasm.js", "./package.json": "./package.json" }
    }),
    "node_modules/@swc/wasm/wasm.js": "",
    "node_modules/@swc/wasm/inner.js": ""
  });
  const resolver = new Resolver();
  const parent = path.join(root, "main.js");
  for (const mode of ["import", "require"] as const) {
    const missing = failure(resolver.resolveSync({ specifier: "lightningcss", parent, mode }, hostFs));
    assert.equal(missing.code, "ERR_VK_SUBSTITUTE_NOT_INSTALLED");
    assert.match(missing.message, /"lightningcss" is replaced by "lightningcss-wasm"/);
    assert.match(missing.message, /Install it with: npm install lightningcss-wasm$/);
    const wrongVersion = failure(resolver.resolveSync({ specifier: "esbuild", parent, mode }, hostFs));
    assert.match(
      wrongVersion.message,
      /esbuild-wasm@0\.25\.0 is installed but 0\.27\.0 is required\. Install it with: npm install esbuild-wasm@0\.27\.0$/
    );
    assert.equal(
      filePath(resolver.resolveSync({ specifier: "rollup", parent, mode }, hostFs)),
      path.join(root, "node_modules/rollup/index.js"),
      "rollup 3 is outside the entry's range"
    );
    assert.equal(
      filePath(resolver.resolveSync({ specifier: "@swc/core", parent, mode }, hostFs)),
      path.join(root, "node_modules/@swc/wasm/wasm.js")
    );
    assert.equal(
      failure(resolver.resolveSync({ specifier: "@swc/core/inner.js", parent, mode }, hostFs)).code,
      "ERR_PACKAGE_PATH_NOT_EXPORTED",
      "a subpath goes through the replacement's exports"
    );
  }
  const fromInside = path.join(root, "node_modules/@swc/core/index.js");
  assert.equal(
    filePath(resolver.resolveSync({ specifier: "@swc/core", parent: fromInside, mode: "require" }, hostFs)),
    fromInside,
    "a package's own files are not redirected"
  );
  fs.writeFileSync(path.join(root, "node_modules/esbuild-wasm/package.json"), pkg("esbuild-wasm", "0.27.0"));
  resolver.invalidate({ kind: "content", path: path.join(root, "node_modules/esbuild-wasm/package.json") });
  assert.equal(
    filePath(resolver.resolveSync({ specifier: "esbuild", parent, mode: "import" }, hostFs)),
    path.join(root, "node_modules/esbuild-wasm/index.js")
  );
  const envModules = path.join(root, "env/node_modules");
  const provided = new Resolver({
    substitutions: parseSubstitutionTable(
      [
        {
          package: "lightningcss",
          versions: "*",
          replacement: { package: "lightningcss-wasm", versions: "^1", from: envModules },
          env: { LIGHTNINGCSS_WASM: "1" },
          reason: "test"
        }
      ],
      (text) => parseRange(text) !== null
    )
  });
  assert.match(
    failure(provided.resolveSync({ specifier: "lightningcss", parent, mode: "import" }, hostFs)).message,
    /lightningcss-wasm is not in .*env\/node_modules, where the environment is configured to provide it\.$/
  );
  fs.mkdirSync(path.join(envModules, "lightningcss-wasm"), { recursive: true });
  fs.writeFileSync(path.join(envModules, "lightningcss-wasm/package.json"), pkg("lightningcss-wasm", "1.30.1"));
  fs.writeFileSync(path.join(envModules, "lightningcss-wasm/index.js"), "");
  provided.invalidate({ kind: "entries", path: path.join(envModules, "lightningcss-wasm") });
  for (const mode of ["import", "require"] as const) {
    assert.equal(
      filePath(provided.resolveSync({ specifier: "lightningcss", parent, mode }, hostFs)),
      path.join(envModules, "lightningcss-wasm/index.js"),
      `${mode} finds the environment's copy`
    );
  }
  assert.deepEqual(substitutionEnvironment(provided.substitutions ?? new Map()), { LIGHTNINGCSS_WASM: "1" });
  check(
    "substitution: missing and wrong-version replacements fail with the install command; ranges, subpaths, self files and an environment-provided node_modules respected"
  );
  fs.rmSync(root, { recursive: true });
}

{
  // `"overrides": { "esbuild": "npm:esbuild-wasm@0.28.2" }` installs the replacement as node_modules/esbuild, with no esbuild-wasm beside it.
  const root = project({
    "main.js": "",
    "node_modules/esbuild/package.json": pkg("esbuild-wasm", "0.28.2"),
    "node_modules/esbuild/index.js": ""
  });
  const resolver = new Resolver();
  const parent = path.join(root, "main.js");
  for (const mode of ["import", "require"] as const) {
    assert.equal(
      filePath(resolver.resolveSync({ specifier: "esbuild", parent, mode }, hostFs)),
      path.join(root, "node_modules/esbuild/index.js"),
      `${mode} takes the aliased replacement as installed`
    );
  }
  check("substitution: a replacement installed under the original's name by an npm alias is used as it is");
  fs.rmSync(root, { recursive: true });
}

{
  const root = project({
    "main.js": "",
    "node_modules/p/package.json": JSON.stringify({ name: "p", exports: "./a.js" }),
    "node_modules/p/a.js": "",
    "node_modules/p/b.js": ""
  });
  const resolver = new Resolver();
  const parent = path.join(root, "main.js");
  assert.equal(
    failure(resolver.resolveSync({ specifier: "./later.js", parent, mode: "import" }, hostFs)).code,
    "ERR_MODULE_NOT_FOUND"
  );
  fs.writeFileSync(path.join(root, "later.js"), "");
  assert.equal(
    failure(resolver.resolveSync({ specifier: "./later.js", parent, mode: "import" }, hostFs)).code,
    "ERR_MODULE_NOT_FOUND",
    "the cached failure stands until a change is reported"
  );
  const before = resolver.generation;
  resolver.invalidate({ kind: "content", path: path.join(root, "main.js") });
  assert.equal(resolver.generation, before, "a content write to a module does not touch resolution");
  resolver.invalidate({ kind: "entries", path: path.join(root, "later.js") });
  assert.equal(
    filePath(resolver.resolveSync({ specifier: "./later.js", parent, mode: "import" }, hostFs)),
    path.join(root, "later.js")
  );
  assert.equal(
    filePath(resolver.resolveSync({ specifier: "p", parent, mode: "import" }, hostFs)),
    path.join(root, "node_modules/p/a.js")
  );
  fs.writeFileSync(path.join(root, "node_modules/p/package.json"), JSON.stringify({ name: "p", exports: "./b.js" }));
  resolver.invalidate({ kind: "content", path: path.join(root, "node_modules/p/package.json") });
  assert.equal(
    filePath(resolver.resolveSync({ specifier: "p", parent, mode: "import" }, hostFs)),
    path.join(root, "node_modules/p/b.js")
  );
  assert.ok(resolver.generation > before);
  check(
    "cache: failures and results hold until invalidate; content writes leave resolution alone; package.json edits and new files are seen after the report"
  );
  fs.rmSync(root, { recursive: true });
}

{
  const range = (text: string) => parseRange(text) ?? assert.fail(`range ${text}`);
  const cases: readonly [string, string, boolean][] = [
    ["1.2.3", "^1.0.0", true],
    ["2.0.0", "^1.0.0", false],
    ["0.2.5", "^0.2.3", true],
    ["0.3.0", "^0.2.3", false],
    ["4.1.0", ">=4", true],
    ["3.9.9", ">=4", false],
    ["1.2.9", "~1.2.3", true],
    ["1.3.0", "~1.2.3", false],
    ["5.0.0", "1.x || >=5", true],
    ["2.0.0", "1.x || >=5", false],
    ["1.0.0-beta.1", "^1.0.0", false],
    ["0.27.0", "0.27.0", true],
    ["7.0.0", "*", true]
  ];
  for (const [version, text, expected] of cases)
    assert.equal(satisfies(version, range(text)), expected, `${version} in ${text}`);
  assert.equal(parseRange("1.2.3 - 2.0.0"), null, "hyphen ranges are outside the subset");
  check(`semver subset: ${cases.length} range checks`);
}
