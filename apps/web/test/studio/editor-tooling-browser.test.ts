/**
 * The Studio editor's Prettier formatter and ESLint diagnostics in Chromium: the editor mounted
 * alone (test/fixtures/editor-tooling.tsx) with its two workers, bundled here the way the app's
 * build serves them. Shift+Alt+F formats with the project's .prettierrc, a Prettier syntax error
 * becomes a marker, ESLint findings reach the problems list with their rule, a quick fix applies,
 * and format-on-save formats before a save.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { chromium } from "@playwright/test";
import type { Page } from "@playwright/test";
import { build } from "esbuild";

import type { EditorDiagnostic } from "../../src/projects/_components/project-monaco-editor.tsx";
// The fixture declares window.__editorToolingProbe; tsconfig only includes test/**/*.ts.
import type {} from "../fixtures/editor-tooling.tsx";
import { monacoFilePaths } from "./editor-esbuild-plugins.ts";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nuriteo-editor-tooling-"));
await build({
  bundle: true,
  entryPoints: [path.join(webRoot, "test/fixtures/editor-tooling.tsx")],
  format: "esm",
  jsx: "automatic",
  loader: { ".ttf": "dataurl" },
  outfile: path.join(fixtureRoot, "fixture.js"),
  platform: "browser",
  plugins: [monacoFilePaths],
  target: "es2022"
});
// The editor asks for its workers next to its own module, which the fixture bundle stands in for.
for (const worker of ["project-prettier.worker.ts", "project-eslint.worker.ts"]) {
  await build({
    bundle: true,
    entryPoints: [path.join(webRoot, "src/projects/_utils", worker)],
    // The fixture lints JavaScript only; the TypeScript parser's browser bundling is the app build's.
    external: ["@typescript-eslint/parser"],
    format: "esm",
    outfile: path.join(fixtureRoot, worker),
    platform: "browser",
    target: "es2022"
  });
}
fs.writeFileSync(
  path.join(fixtureRoot, "index.html"),
  '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script type="module" src="/fixture.js"></script>\n'
);

const server = http.createServer((request, response) => {
  response.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
  response.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
  const root = pathname.startsWith("/node_modules/monaco-editor/") ? webRoot : fixtureRoot;
  const resolved = path.resolve(root, pathname === "/" ? "index.html" : pathname.slice(1));
  if (!resolved.startsWith(`${root}${path.sep}`) || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    response.writeHead(404).end("not found");
    return;
  }
  response.setHeader("Content-Type", contentType(resolved));
  response.end(fs.readFileSync(resolved));
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
assert(address && typeof address !== "string");

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${address.port}/`);
  const editor = page.getByLabel("src/App.jsx 편집기");
  await editor.waitFor();

  // ESLint: the recommended rules as warnings, plus the flat config's literal entry.
  await waitForDiagnostics(page, (diagnostics) =>
    diagnostics.some((diagnostic) => diagnostic.source === "eslint" && diagnostic.code === "no-debugger")
  );
  const lintFindings = (await diagnostics(page)).filter((diagnostic) => diagnostic.source === "eslint");
  assert.deepEqual(
    lintFindings.map((diagnostic) => [diagnostic.code, diagnostic.line, diagnostic.severity]).toSorted(),
    [
      ["no-debugger", 3, 4],
      ["no-var", 1, 8]
    ]
  );

  // A quick fix from ESLint: `var` becomes `let`.
  await page.evaluate(() => {
    const [instance] = window.__editorToolingProbe.monaco.editor.getEditors();
    instance?.setPosition({ column: 2, lineNumber: 1 });
    instance?.focus();
  });
  await page.keyboard.press("ControlOrMeta+.");
  await page.getByText("no-var: 문제 고치기").click();
  await page.waitForFunction(() => window.__editorToolingProbe.value.startsWith("let greeting"));
  await waitForDiagnostics(page, (diagnostics) => !diagnostics.some((diagnostic) => diagnostic.code === "no-var"));

  // Shift+Alt+F formats with the project's .prettierrc: no semicolons, single quotes.
  await editor.press("Shift+Alt+F");
  await page.waitForFunction(
    () =>
      window.__editorToolingProbe.value ===
      "let greeting = 'hello'\nexport function App() {\n  debugger\n  return <p>{greeting}</p>\n}\n"
  );

  // A file Prettier cannot parse keeps its text and gets a marker where parsing stopped.
  await page.evaluate(() =>
    window.__editorToolingProbe.monaco.editor
      .getModels()
      .find((model) => model.uri.path.endsWith("src/App.jsx"))
      ?.setValue("const = ;\n")
  );
  await editor.press("Shift+Alt+F");
  await waitForDiagnostics(page, (diagnostics) => diagnostics.some((diagnostic) => diagnostic.source === "prettier"));
  const prettierProblem = (await diagnostics(page)).find((diagnostic) => diagnostic.source === "prettier");
  assert.match(prettierProblem?.message ?? "", /^Prettier: Unexpected token/u);
  assert.equal(prettierProblem?.line, 1);
  assert.equal(await page.evaluate(() => window.__editorToolingProbe.value), "const = ;\n");

  // Format-on-save formats before the save reads the text.
  await page.evaluate(() =>
    window.__editorToolingProbe.monaco.editor
      .getModels()
      .find((model) => model.uri.path.endsWith("src/App.jsx"))
      ?.setValue('const   saved = "yes";\n')
  );
  await waitForDiagnostics(page, (diagnostics) => !diagnostics.some((diagnostic) => diagnostic.source === "prettier"));
  await page.evaluate(() => window.__editorToolingProbe.formatForSave());
  assert.equal(await page.evaluate(() => window.__editorToolingProbe.value), "const saved = 'yes'\n");

  assert.deepEqual(errors, []);
  console.log(
    "editor tooling browser ok (Prettier format, syntax error marker, ESLint markers, quick fix, format on save)"
  );
} finally {
  await browser.close();
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  fs.rmSync(fixtureRoot, { force: true, recursive: true });
}

function diagnostics(page: Page): Promise<readonly EditorDiagnostic[]> {
  return page.evaluate(() => window.__editorToolingProbe.diagnostics);
}

async function waitForDiagnostics(
  page: Page,
  predicate: (diagnostics: readonly EditorDiagnostic[]) => boolean
): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (predicate(await diagnostics(page))) return;
    await page.waitForTimeout(100);
  }
  throw new Error(`diagnostics did not settle: ${JSON.stringify(await diagnostics(page))}`);
}

function contentType(file: string): string {
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".css")) return "text/css; charset=utf-8";
  if (file.endsWith(".js") || file.endsWith(".mjs") || file.endsWith(".ts")) return "text/javascript; charset=utf-8";
  return "application/octet-stream";
}
