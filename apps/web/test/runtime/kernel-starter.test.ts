import assert from "node:assert/strict";
import fs from "node:fs";

import { getProjectTemplate, templateRunsOnShippedRuntime } from "@nuriteo/browser-host/templates";

import { kernelStarterFiles } from "../../src/runtime/kernel/kernel-starter.ts";
import type { RuntimeStarterTemplate } from "../../src/runtime/runtime-adapter.ts";

const fixtures: ReadonlyArray<readonly [RuntimeStarterTemplate, string]> = [
  ["vite-react", "vite-react-kernel"],
  ["next-app", "next-app"],
  ["vite-vue", "vite-vue-kernel"],
  ["vite-svelte", "vite-svelte-kernel"],
  ["vite-vanilla", "vite-vanilla-kernel"],
  ["node-express", "node-express-kernel"]
];

for (const [template, fixture] of fixtures) {
  const files = new Map(kernelStarterFiles(template).map((file) => [file.path, new TextDecoder().decode(file.bytes)]));
  const manifest = JSON.parse(files.get("package.json") ?? "{}");
  const pinned = JSON.parse(fs.readFileSync(new URL(`../../../../tests/fixtures/${fixture}/package.json`, import.meta.url), "utf8"));
  assert.deepEqual(manifest.dependencies, pinned.dependencies, `${template} installs the kernel-verified dependencies`);
  assert.deepEqual(manifest.devDependencies ?? {}, pinned.devDependencies, `${template} installs the kernel-verified devDependencies`);
  assert.equal(files.has("pnpm-lock.yaml"), false, `${template} carries no pnpm lockfile`);

  assert.equal(files.has("package-lock.json"), false, `${template} leaves the lockfile to the kernel's npm`);

  if (templateRunsOnShippedRuntime(template)) {
    assertMatchesShippedTemplate(template, files, manifest);
  } else {
    assert.throws(() => getProjectTemplate(template), /runs only on the virtual kernel/u, `${template} has no shipped runtime variant`);
    assert.ok(typeof manifest.scripts?.dev === "string", `${template} has a dev script for the preview's run button`);
  }
  assertImportsAreDeclared(template, files, manifest);
}

function assertMatchesShippedTemplate(template: RuntimeStarterTemplate, files: ReadonlyMap<string, string>, manifest: { scripts?: unknown }): void {
  // The kernel starter is the product template: the same sources, only package.json differs.
  const product = getProjectTemplate(template);
  assert.deepEqual([...files.keys()].sort(), product.files.map((file) => file.path).filter((path) => path !== "pnpm-lock.yaml").sort(), `${template} holds the product template's files`);
  for (const file of product.files) {
    if (file.path !== "package.json" && file.path !== "pnpm-lock.yaml") assert.equal(files.get(file.path), file.data, `${template} ${file.path} is the product template's`);
  }
  const shipped = JSON.parse(product.files.find((file) => file.path === "package.json")?.data ?? "{}");
  assert.deepEqual(manifest.scripts, shipped.scripts, `${template} runs the product template's scripts`);
}

function assertImportsAreDeclared(template: RuntimeStarterTemplate, files: ReadonlyMap<string, string>, manifest: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }): void {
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
