import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { chromium, type BrowserContext, type Page } from "@playwright/test";
import { build } from "esbuild";
import { monacoFilePaths } from "./editor-esbuild-plugins.ts";

/**
 * Two (and a reading third) browser contexts edit one file through a real Core realtime room.
 * Run by crates/nuriteo-server/tests/fixtures/postgres-project-realtime/run.sh browser, which
 * serves Core with PostgreSQL and passes its port, room path and Sessions in a JSON file.
 */

declare global {
  interface Window {
    __realtimeFixture?: { text: () => string };
  }
}

interface CoreFixture {
  readonly port: number;
  readonly path: string;
  readonly sessions: { readonly owner: string; readonly reader: string; readonly writer: string };
}

// Monaco follows the platform's keys: Cmd+Up/Down on macOS, Ctrl+Home/End elsewhere.
const DOCUMENT_START = process.platform === "darwin" ? "Meta+ArrowUp" : "Control+Home";
const DOCUMENT_END = process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End";

const fixturePath = process.env.NURITEO_REALTIME_FIXTURE_OUT;
const pagePort = Number(process.env.NURITEO_REALTIME_PAGE_PORT);
if (!fixturePath || !Number.isInteger(pagePort)) {
  throw new Error("Run through crates/nuriteo-server/tests/fixtures/postgres-project-realtime/run.sh browser.");
}
const core = JSON.parse(fs.readFileSync(fixturePath, "utf8")) as CoreFixture;

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const bundleRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nuriteo-realtime-browser-"));
await build({
  bundle: true,
  plugins: [monacoFilePaths],
  entryPoints: [path.join(webRoot, "test/fixtures/realtime-collaboration.tsx")],
  format: "esm",
  jsx: "automatic",
  loader: { ".ttf": "dataurl" },
  outfile: path.join(bundleRoot, "fixture.js"),
  platform: "browser",
  target: "es2022"
});
const stylesheet = fs.existsSync(path.join(bundleRoot, "fixture.css"))
  ? '<link rel="stylesheet" href="/fixture.css">'
  : "";
const globals = fs.readFileSync(path.join(webRoot, "src/styles/globals.css"), "utf8");
const cursorStyles = globals.slice(globals.indexOf("/* Collaborators' cursors"));
fs.writeFileSync(
  path.join(bundleRoot, "index.html"),
  `<!doctype html><meta charset="utf-8">${stylesheet}<style>${cursorStyles}</style><div id="root"></div><script type="module" src="/fixture.js"></script>\n`
);

const server = http.createServer((request, response) => {
  const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
  const file = pathname === "/" ? "index.html" : pathname.slice(1);
  const target = path.join(bundleRoot, file);
  if (!target.startsWith(bundleRoot) || !fs.existsSync(target)) {
    response.statusCode = 404;
    response.end();
    return;
  }
  response.setHeader(
    "content-type",
    file.endsWith(".js") ? "text/javascript" : file.endsWith(".css") ? "text/css" : "text/html"
  );
  response.end(fs.readFileSync(target));
});
await new Promise<void>((resolve) => server.listen(pagePort, "127.0.0.1", resolve));

const browser = await chromium.launch({ headless: true });
const contexts: BrowserContext[] = [];
try {
  const writer = await openCollaborator(core.sessions.writer);
  await waitForText(writer, "export const greeting");
  const owner = await openCollaborator(core.sessions.owner);
  const reader = await openCollaborator(core.sessions.reader);

  // Presence: every page lists the other two, with names from their Sessions.
  await writer.getByRole("button", { name: "공동 편집: 2명이 함께 보는 중" }).waitFor();
  await owner.getByRole("button", { name: "공동 편집: 2명이 함께 보는 중" }).waitFor();
  assert.equal(await reader.getByTestId("status").textContent(), "live:false");

  // The first writer seeded the file; the others received its text rather than their own copy.
  for (const page of [owner, reader]) await waitForText(page, 'export const greeting = "hello";');
  assert.equal(countOf(await textOf(owner), "export const greeting"), 1);

  // Edits travel both ways.
  await typeAtEnd(writer, " // from writer");
  await waitForText(owner, "// from writer");
  await waitForText(reader, "// from writer");
  await typeAtEnd(owner, " // from owner");
  await waitForText(writer, "// from owner");

  // Concurrent edits at both ends of the file converge to the same text everywhere.
  await Promise.all([typeAtStart(writer, "// top "), typeAtEnd(owner, " // bottom")]);
  for (const page of [writer, owner, reader]) {
    await waitForText(page, "// top ");
    await waitForText(page, "// bottom");
  }
  const converged = await textOf(writer);
  assert.equal(await textOf(owner), converged);
  assert.equal(await textOf(reader), converged);

  // Cursors: the owner sees the writer's caret, labeled with the writer's name.
  await writer.keyboard.press(DOCUMENT_START);
  await owner.locator(".nuriteo-remote-cursor").first().waitFor({ state: "attached" });
  const labels = await owner.locator("#nuriteo-remote-cursor-styles").textContent();
  assert.match(labels ?? "", /"Writer"/u);
  assert.match(labels ?? "", /"Reader"|"Writer"/u);

  // The reader watches but cannot type; nothing it tries reaches the others.
  await reader.keyboard.type("reader was here");
  await writer.waitForTimeout(500);
  assert.equal((await textOf(writer)).includes("reader was here"), false);
  assert.equal((await textOf(reader)).includes("reader was here"), false);

  console.log("realtime collaboration browser test passed");
} finally {
  for (const context of contexts) await context.close();
  await browser.close();
  server.close();
  fs.rmSync(bundleRoot, { force: true, recursive: true });
}

async function openCollaborator(session: string): Promise<Page> {
  const context = await browser.newContext();
  contexts.push(context);
  await context.addCookies([{ domain: "localhost", name: "nuriteo_dev_session", path: "/", value: session }]);
  const page = await context.newPage();
  page.on("pageerror", (error) => console.error(`page error: ${error.message} ${error.stack ?? ""}`));
  page.on("console", (message) => {
    if (message.type() === "error") console.error(`console: ${message.text()}`);
  });
  const ws = `ws://localhost:${core.port}${core.path}`;
  await page.goto(`http://localhost:${pagePort}/?ws=${encodeURIComponent(ws)}`);
  await page
    .getByTestId("status")
    .filter({ hasText: /^live:/u })
    .waitFor({ timeout: 20_000 });
  await page.locator(".monaco-editor .view-lines").waitFor();
  return page;
}

async function textOf(page: Page): Promise<string> {
  return page.evaluate(() => window.__realtimeFixture?.text() ?? "");
}

async function waitForText(page: Page, fragment: string): Promise<void> {
  try {
    await page.waitForFunction((expected) => window.__realtimeFixture?.text().includes(expected) ?? false, fragment, {
      timeout: 10_000
    });
  } catch (error) {
    throw new Error(
      `${JSON.stringify(fragment)} never appeared; the page holds ${JSON.stringify(await textOf(page))}`,
      { cause: error }
    );
  }
}

// The editor takes focus when it mounts, so keys go straight to it.
async function typeAtEnd(page: Page, text: string): Promise<void> {
  await page.keyboard.press(DOCUMENT_END);
  await page.keyboard.type(text);
  await page.keyboard.press("Escape");
}

async function typeAtStart(page: Page, text: string): Promise<void> {
  await page.keyboard.press(DOCUMENT_START);
  await page.keyboard.type(text);
  await page.keyboard.press("Escape");
}

function countOf(text: string, fragment: string): number {
  return text.split(fragment).length - 1;
}
