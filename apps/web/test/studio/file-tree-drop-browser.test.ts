import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { chromium } from "@playwright/test";
import type { JSHandle, Page } from "@playwright/test";
import { build } from "esbuild";

import { PROJECT_CONTENT_LIMITS } from "@nuriteo/workspace-runtime/project-limits";
import { monacoFilePaths } from "./editor-esbuild-plugins.ts";

interface DropRecord {
  readonly target: string;
  readonly files?: readonly { readonly path: string; readonly kind: string; readonly size: number }[];
  readonly conflicts?: readonly string[];
  readonly error?: string;
}

declare global {
  interface Window {
    __fileTreeDrop: { drops: DropRecord[]; moves: string[]; uploadTargets: string[] };
  }
}

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nuriteo-file-tree-drop-"));
await build({
  bundle: true,
  plugins: [monacoFilePaths],
  entryPoints: [path.join(webRoot, "test/fixtures/file-tree-drop.tsx")],
  format: "esm",
  jsx: "automatic",
  outfile: path.join(fixtureRoot, "fixture.js"),
  platform: "browser",
  target: "es2022",
  define: { "process.env.NODE_ENV": '"production"' }
});
fs.writeFileSync(
  path.join(fixtureRoot, "index.html"),
  '<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="/fixture.js"></script>\n'
);

const server = http.createServer((request, response) => {
  const file = new URL(request.url ?? "/", "http://localhost").pathname === "/" ? "index.html" : "fixture.js";
  response.setHeader(
    "Content-Type",
    file.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8"
  );
  response.end(fs.readFileSync(path.join(fixtureRoot, file)));
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
assert(address && typeof address !== "string");

/** A DataTransfer that carries files, as a drop from the operating system does. */
function osFiles(
  page: Page,
  files: readonly { readonly name: string; readonly content: string | readonly number[] }[]
): Promise<JSHandle<DataTransfer>> {
  return page.evaluateHandle((input) => {
    const transfer = new DataTransfer();
    for (const file of input)
      transfer.items.add(
        new File([typeof file.content === "string" ? file.content : new Uint8Array(file.content)], file.name)
      );
    return transfer;
  }, files);
}

async function drop(page: Page, rowName: string, dataTransfer: JSHandle<DataTransfer>): Promise<void> {
  const row = page.getByRole("button", { name: rowName, exact: true });
  await row.dispatchEvent("dragenter", { dataTransfer });
  await row.dispatchEvent("dragover", { dataTransfer });
  await row.dispatchEvent("drop", { dataTransfer });
}

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(`http://127.0.0.1:${address.port}/`, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "src", exact: true }).waitFor();

  // Files dropped on a folder land in that folder; text and binary are told apart, and conflicts are found.
  await drop(
    page,
    "lib",
    await osFiles(page, [
      { name: "util.ts", content: "export const updated = true;\n" },
      { name: "logo.png", content: [0x89, 0x50, 0x4e, 0x47, 0xff, 0x00] }
    ])
  );
  await page.waitForFunction(() => window.__fileTreeDrop.drops.length === 1);
  assert.deepEqual(await page.evaluate(() => window.__fileTreeDrop.drops[0]), {
    target: "src/lib",
    files: [
      { path: "src/lib/logo.png", kind: "binary", size: 6 },
      { path: "src/lib/util.ts", kind: "text", size: 29 }
    ],
    conflicts: ["src/lib/util.ts"]
  });

  // A file row takes the drop for its own folder.
  await drop(page, "main.ts", await osFiles(page, [{ name: "extra.ts", content: "1" }]));
  await page.waitForFunction(() => window.__fileTreeDrop.drops.length === 2);
  assert.equal(await page.evaluate(() => window.__fileTreeDrop.drops[1]?.files?.[0]?.path), "src/extra.ts");

  // A root-level file drops into the Project root.
  await drop(page, "package.json", await osFiles(page, [{ name: "README.md", content: "# hi" }]));
  await page.waitForFunction(() => window.__fileTreeDrop.drops.length === 3);
  assert.equal(await page.evaluate(() => window.__fileTreeDrop.drops[2]?.target), "");

  // Limits come back as Korean messages.
  await drop(
    page,
    "src",
    await osFiles(page, [{ name: "huge.bin", content: "x".repeat(PROJECT_CONTENT_LIMITS.maxFileBytes + 1) }])
  );
  await page.waitForFunction(() => window.__fileTreeDrop.drops.length === 4);
  assert.match(
    String(await page.evaluate(() => window.__fileTreeDrop.drops[3]?.error)),
    /파일이 너무 큽니다: src\/huge\.bin/u
  );

  // Dragging inside the tree still moves, and is not mistaken for an upload.
  await page
    .getByRole("button", { name: "main.ts", exact: true })
    .dragTo(page.getByRole("button", { name: "lib", exact: true }));
  assert.deepEqual(await page.evaluate(() => window.__fileTreeDrop.moves), ["src/main.ts->src/lib"]);
  assert.equal(await page.evaluate(() => window.__fileTreeDrop.drops.length), 4);

  // A file row takes a dragged file for its own folder, not for the Project root.
  await page
    .getByRole("button", { name: "package.json", exact: true })
    .dragTo(page.getByRole("button", { name: "util.ts", exact: true }));
  await page
    .getByRole("button", { name: "util.ts", exact: true })
    .dragTo(page.getByRole("button", { name: "main.ts", exact: true }));
  assert.deepEqual(await page.evaluate(() => window.__fileTreeDrop.moves.slice(1)), [
    "package.json->src/lib",
    "src/lib/util.ts->src"
  ]);

  // The folder menu offers an upload into that folder.
  await page.getByRole("button", { name: "lib", exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "이 폴더에 파일 올리기" }).click();
  assert.deepEqual(await page.evaluate(() => window.__fileTreeDrop.uploadTargets), ["src/lib"]);

  // A read-only tree takes the drop (so the browser does not open the file) but uploads nothing.
  await page.getByRole("button", { name: "읽기 전용으로" }).click();
  const readOnlyDrop = await osFiles(page, [{ name: "ignored.txt", content: "x" }]);
  const dropEffect = await page.getByRole("button", { name: "src", exact: true }).evaluate((row, transfer) => {
    const event = new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: transfer });
    row.dispatchEvent(event);
    return { prevented: event.defaultPrevented, effect: transfer.dropEffect };
  }, readOnlyDrop);
  assert.deepEqual(dropEffect, { prevented: true, effect: "none" });
  await drop(page, "src", readOnlyDrop);
  await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => window.__fileTreeDrop.drops.length), 4);
  assert.deepEqual(pageErrors, []);
} finally {
  await browser.close();
  server.close();
  fs.rmSync(fixtureRoot, { force: true, recursive: true });
}

console.log("file tree takes files dropped from the operating system");
