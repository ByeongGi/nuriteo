import assert from "node:assert/strict";
import fs from "node:fs";

import { kernelStarterFiles } from "../../src/runtime/kernel/kernel-starter.ts";
import type { RuntimeStarterTemplate } from "../../src/runtime/runtime-adapter.ts";

const fixtures: ReadonlyArray<readonly [RuntimeStarterTemplate, string]> = [
  ["vite-react", "vite-react-kernel"],
  ["next-app", "next-app"]
];

for (const [template, fixture] of fixtures) {
  const files = new Map(kernelStarterFiles(template).map((file) => [file.path, new TextDecoder().decode(file.bytes)]));
  const manifest = JSON.parse(files.get("package.json") ?? "{}");
  const pinned = JSON.parse(fs.readFileSync(new URL(`../../../../tests/fixtures/${fixture}/package.json`, import.meta.url), "utf8"));
  assert.deepEqual(manifest.dependencies, pinned.dependencies, `${template} installs the kernel-verified dependencies`);
  assert.deepEqual(manifest.devDependencies ?? {}, pinned.devDependencies, `${template} installs the kernel-verified devDependencies`);
  assert.equal(files.has("pnpm-lock.yaml"), false, `${template} carries no pnpm lockfile`);

  const declared = new Set(Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }));
  for (const [path, text] of files) {
    for (const [, specifier] of text.matchAll(/(?:from\s*|import\s*|reference types=)"([^"./][^"]*)"/gu)) {
      const name = specifier?.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
      assert.ok(name !== undefined && declared.has(name), `${template} ${path} imports ${specifier}, which package.json declares`);
    }
    if (path.startsWith("tsconfig")) {
      for (const reference of JSON.parse(text).references ?? []) {
        assert.ok(files.has(reference.path.replace(/^\.\//u, "")), `${template} ${path} references a file the starter holds`);
      }
    }
  }
}
