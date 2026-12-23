/**
 * The Studio editor's language services in Chromium: the editor mounted alone
 * (test/fixtures/editor-languages.tsx) with Monaco's workers and the YAML language server's
 * worker, bundled here the way the app's build serves them. CSS validates, completes and shows
 * colour swatches; package.json is checked against the vendored schema; a GitHub Actions workflow
 * is checked by yaml-language-server over the LSP bridge; a Vue file gets its grammar; Vim mode
 * edits with Vim keys.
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
// The fixture declares window.__editorLanguagesProbe; tsconfig only includes test/**/*.ts.
import type {} from "../fixtures/editor-languages.tsx";
import { monacoFilePaths } from "./editor-esbuild-plugins.ts";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nuriteo-editor-languages-"));

await build({
  bundle: true,
  entryPoints: [path.join(webRoot, "test/fixtures/editor-languages.tsx")],
  format: "esm",
  jsx: "automatic",
  loader: { ".ttf": "dataurl" },
  outfile: path.join(fixtureRoot, "fixture.js"),
  platform: "browser",
  plugins: [monacoFilePaths],
  target: "es2022"
});
// The editor asks for the YAML server's worker next to its own module, which the fixture bundle stands in for.
await build({
  bundle: true,
  // As in next.config.ts: Node's `path` gets the browser version Next's build gives it, and Prettier a stub.
  alias: {
    path: "next/dist/compiled/path-browserify",
    "prettier/plugins/estree": path.join(webRoot, "src/projects/_utils/project-yaml-prettier-stub.ts"),
    "prettier/plugins/yaml": path.join(webRoot, "src/projects/_utils/project-yaml-prettier-stub.ts"),
    "prettier/standalone": path.join(webRoot, "src/projects/_utils/project-yaml-prettier-stub.ts")
  },
  define: { __dirname: '"/"' },
  entryPoints: [path.join(webRoot, "src/projects/_utils/project-yaml.worker.ts")],
  format: "esm",
  outfile: path.join(fixtureRoot, "project-yaml.worker.ts"),
  platform: "browser",
  target: "es2022"
});
// Tailwind is not part of the fixture; the editor's host only needs its height.
fs.writeFileSync(
  path.join(fixtureRoot, "index.html"),
  '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/fixture.css"><style>.h-full{height:100%}</style><div id="root"></div><script type="module" src="/fixture.js"></script>\n'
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

  // CSS: an unknown property is flagged, a colour gets its swatch, and completion offers properties.
  const cssEditor = page.getByLabel("src/styles.css 편집기");
  await cssEditor.waitFor({ state: "attached" });
  await waitForDiagnostics(page, (diagnostics) =>
    diagnostics.some((diagnostic) => /Unknown property: 'colr'/u.test(diagnostic.message))
  );
  await page.locator(".colorpicker-color-decoration").first().waitFor({ state: "attached" });
  await page.evaluate(() => {
    const [instance] = window.__editorLanguagesProbe.monaco.editor.getEditors();
    instance?.setPosition({ column: 7, lineNumber: 2 });
    instance?.focus();
  });
  await page.keyboard.press("Control+Space");
  await page.locator(".suggest-widget .monaco-list-row", { hasText: "color" }).first().waitFor();
  await page.keyboard.press("Escape");

  // package.json against the vendored SchemaStore schema: `name` has to be a string.
  await page.evaluate(() => window.__editorLanguagesProbe.open("package.json"));
  await page.getByLabel("package.json 편집기").waitFor({ state: "attached" });
  await waitForDiagnostics(page, (diagnostics) =>
    diagnostics.some(
      (diagnostic) => diagnostic.line === 2 && /Incorrect type\. Expected "string"/u.test(diagnostic.message)
    )
  );

  // A GitHub Actions workflow, checked by yaml-language-server in its worker through the LSP client.
  await page.evaluate(() => window.__editorLanguagesProbe.open(".github/workflows/ci.yml"));
  await page.getByLabel(".github/workflows/ci.yml 편집기").waitFor({ state: "attached" });
  await waitForDiagnostics(page, (diagnostics) =>
    diagnostics.some((diagnostic) => diagnostic.line === 6 && /stepz/u.test(diagnostic.message))
  );
  const yamlMarkerSources = await page.evaluate(async () => {
    const probe = window.__editorLanguagesProbe;
    const model = probe.monaco.editor.getModels().find((candidate) => candidate.uri.path.endsWith("ci.yml"));
    return model === undefined
      ? []
      : probe.monaco.editor
          .getModelMarkers({ owner: "yaml", resource: model.uri })
          .map((marker) => marker.source ?? "");
  });
  assert.ok(yamlMarkerSources.length > 0, "the YAML server's diagnostics carry its marker owner");

  // Vue: its own language, with TypeScript tokens inside `<script lang="ts">`.
  await page.evaluate(() => window.__editorLanguagesProbe.open("src/App.vue"));
  await page.getByLabel("src/App.vue 편집기").waitFor({ state: "attached" });
  await page.waitForFunction(() => {
    const probe = window.__editorLanguagesProbe;
    const model = probe.monaco.editor.getModels().find((candidate) => candidate.uri.path.endsWith("App.vue"));
    if (model?.getLanguageId() !== "vue") return false;
    const tokens = probe.monaco.editor.tokenize(model.getValue(), "vue");
    return (
      tokens[4]?.some((token) => token.type === "keyword.ts") === true &&
      tokens[1]?.some((token) => token.type === "tag.vue") === true
    );
  });

  // Vim: the mode line appears; `dd` deletes the line under the cursor and `i` inserts.
  await page.evaluate(() => window.__editorLanguagesProbe.open("src/notes.txt"));
  const notesEditor = page.getByLabel("src/notes.txt 편집기");
  await notesEditor.waitFor({ state: "attached" });
  await page.evaluate(() => window.__editorLanguagesProbe.setKeybindings("vim"));
  const vimStatus = page.getByLabel("Vim 상태");
  await vimStatus.getByText("--NORMAL--").waitFor();
  await page.evaluate(() => {
    const [instance] = window.__editorLanguagesProbe.monaco.editor.getEditors();
    instance?.setPosition({ column: 1, lineNumber: 1 });
    instance?.focus();
  });
  await page.keyboard.type("dd");
  await page.waitForFunction(() => window.__editorLanguagesProbe.value === "second line\n");
  await page.keyboard.type("iok ");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => window.__editorLanguagesProbe.value === "ok second line\n");
  await vimStatus.getByText("--NORMAL--").waitFor();
  await page.evaluate(() => window.__editorLanguagesProbe.setKeybindings("default"));
  await page.getByLabel("Vim 상태").waitFor({ state: "hidden" });

  assert.deepEqual(errors, []);
  console.log(
    "editor languages browser ok (CSS validation, colours and completion, package.json schema, YAML LSP workflow schema, Vue grammar, Vim mode)"
  );
} finally {
  await browser.close();
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  fs.rmSync(fixtureRoot, { force: true, recursive: true });
}

function diagnostics(page: Page): Promise<readonly EditorDiagnostic[]> {
  return page.evaluate(() => window.__editorLanguagesProbe.diagnostics);
}

async function waitForDiagnostics(
  page: Page,
  predicate: (diagnostics: readonly EditorDiagnostic[]) => boolean
): Promise<void> {
  const deadline = Date.now() + 30_000;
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
