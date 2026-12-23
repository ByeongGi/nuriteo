// The Studio on phones and tablets: the layout each device gets, opening a file, the preview pane,
// touch targets, long-press menus, the on-screen keyboard and horizontal overflow. Runs the Studio
// with the shipped runtime in Chromium (Pixel 7, desktop) and WebKit (iPhone 15, iPad).
// Needs `pnpm runtime:assets` (or a build) for public/runtime.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { chromium, devices, webkit } from "@playwright/test";
import type { Browser, BrowserContextOptions, Page } from "@playwright/test";
import { build } from "esbuild";
import { monacoFilePaths } from "./editor-esbuild-plugins.ts";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const publicRoot = path.join(webRoot, "public");
assert.ok(fs.existsSync(path.join(publicRoot, "runtime")), "Run `pnpm runtime:assets` before this browser check.");
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nuriteo-studio-mobile-"));
await build({
  bundle: true,
  plugins: [monacoFilePaths],
  entryPoints: [path.join(webRoot, "test/fixtures/studio-mobile.tsx")],
  format: "esm",
  jsx: "automatic",
  loader: { ".ttf": "dataurl" },
  outfile: path.join(fixtureRoot, "fixture.js"),
  platform: "browser",
  target: "es2022",
  define: { "process.env.NODE_ENV": '"production"' }
});
fs.writeFileSync(path.join(fixtureRoot, "app.css"), await compileAppStyles());
fs.writeFileSync(
  path.join(fixtureRoot, "index.html"),
  '<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/app.css"><link rel="stylesheet" href="/fixture.css"><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>\n'
);

/** The app's Tailwind stylesheet, compiled the way the Next build does. */
async function compileAppStyles(): Promise<string> {
  const require = createRequire(import.meta.url);
  const tailwindEntry = require.resolve("@tailwindcss/postcss");
  // postcss is not a direct dependency; take the copy @tailwindcss/postcss runs on.
  type Processor = { process(css: string, options: { from: string }): Promise<{ css: string }> };
  const postcss = createRequire(tailwindEntry)("postcss") as (plugins: readonly unknown[]) => Processor;
  const tailwind = require("@tailwindcss/postcss") as (options: { base: string }) => unknown;
  const from = path.join(webRoot, "src/styles/globals.css");
  const result = await postcss([tailwind({ base: webRoot })]).process(fs.readFileSync(from, "utf8"), { from });
  return result.css;
}

const server = http.createServer((request, response) => {
  response.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
  response.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
  const root =
    pathname.startsWith("/runtime/") || pathname.startsWith("/fonts/")
      ? publicRoot
      : pathname.startsWith("/node_modules/monaco-editor/")
        ? webRoot
        : fixtureRoot;
  const relative = pathname === "/" ? "index.html" : pathname.slice(1);
  const resolved = path.resolve(root, relative);
  if (!resolved.startsWith(`${root}${path.sep}`) || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    response.writeHead(404).end("not found");
    return;
  }
  if (pathname.endsWith("preview-sw.js")) response.setHeader("Service-Worker-Allowed", "/");
  response.setHeader("Content-Type", contentType(resolved));
  response.end(fs.readFileSync(resolved));
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address() as { port: number };
const origin = `http://127.0.0.1:${port}`;

function contentType(file: string): string {
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".css")) return "text/css; charset=utf-8";
  if (file.endsWith(".js") || file.endsWith(".mjs")) return "text/javascript; charset=utf-8";
  if (file.endsWith(".wasm")) return "application/wasm";
  if (file.endsWith(".json")) return "application/json; charset=utf-8";
  if (file.endsWith(".woff2")) return "font/woff2";
  return "application/octet-stream";
}

interface OpenStudio {
  readonly errors: string[];
  readonly page: Page;
}

async function openStudio(browser: Browser, device: BrowserContextOptions, search = ""): Promise<OpenStudio> {
  const context = await browser.newContext(device);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.stack || error.message));
  await page.goto(`${origin}/${search}`, { waitUntil: "domcontentloaded" });
  try {
    // The workspace is ready once its file tree is in the page (on a phone it may be a hidden pane).
    await page.locator('[data-studio-tour="files"]').waitFor({ state: "attached", timeout: 30_000 });
  } catch (error) {
    throw new Error(
      `Studio did not reach the ready state:\n${await page.locator("body").innerText()}\n${errors.join("\n")}`,
      { cause: error }
    );
  }
  return { errors, page };
}

/** Set NURITEO_SCREENSHOT_DIR to keep a screenshot of each pane for review. */
async function snapshot(page: Page, name: string): Promise<void> {
  const directory = process.env.NURITEO_SCREENSHOT_DIR;
  if (directory === undefined) return;
  fs.mkdirSync(directory, { recursive: true });
  await page.screenshot({ path: path.join(directory, `${name.replaceAll(/[^a-z0-9]+/giu, "-")}.png`) });
}

async function layoutOf(page: Page): Promise<string | null> {
  return page.locator("[data-studio-layout]").getAttribute("data-studio-layout");
}

async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth
  );
  assert.ok(overflow <= 0, `${label}: the page scrolls sideways by ${overflow}px`);
}

async function minimumHeight(page: Page, selector: string): Promise<number> {
  return page
    .locator(selector)
    .evaluateAll((elements) =>
      Math.min(
        ...elements
          .filter((element) => element instanceof HTMLElement && element.offsetParent !== null)
          .map((element) => element.getBoundingClientRect().height)
      )
    );
}

/** Holds a finger on an element, as a long press on a phone does. */
async function longPress(page: Page, selector: string): Promise<void> {
  const box = await page.locator(selector).first().boundingBox();
  assert.ok(box, `${selector} is on screen`);
  const touch = { clientX: box.x + box.width / 2, clientY: box.y + box.height / 2, identifier: 1 };
  await page
    .locator(selector)
    .first()
    .dispatchEvent("touchstart", { changedTouches: [touch], targetTouches: [touch], touches: [touch] });
  await page.waitForTimeout(700);
  await page
    .locator(selector)
    .first()
    .dispatchEvent("touchend", { changedTouches: [touch], targetTouches: [], touches: [] });
}

async function checkPhone(browser: Browser, device: BrowserContextOptions, label: string): Promise<void> {
  const { errors, page } = await openStudio(browser, device);
  try {
    assert.equal(await layoutOf(page), "phone", `${label}: phone layout`);
    const tabs = page.getByRole("navigation", { name: "Studio 화면" });
    for (const name of ["파일", "편집", "미리보기", "터미널"])
      await tabs.getByRole("button", { name, exact: true }).waitFor();
    assert.ok(
      (await minimumHeight(page, 'nav[aria-label="Studio 화면"] button')) >= 44,
      `${label}: tab bar buttons are at least 44px tall`
    );
    // The desktop chrome is not on a phone.
    assert.equal(await page.getByRole("complementary", { name: "Studio 도구" }).isVisible(), false);
    assert.equal(await page.getByRole("button", { name: "미리보기 패널" }).count(), 0);
    await assertNoHorizontalOverflow(page, `${label} editor`);

    // Files: one pane, and opening a file switches to the editor.
    await tabs.getByRole("button", { name: "파일", exact: true }).click();
    const files = page.getByRole("navigation", { name: "프로젝트 파일" });
    await files.waitFor();
    assert.equal(
      await page.getByRole("region", { name: "텍스트 편집기" }).isVisible(),
      false,
      `${label}: the editor hides behind the file pane`
    );
    assert.ok(
      (await minimumHeight(page, 'nav[aria-label="프로젝트 파일"] li button')) >= 44,
      `${label}: file rows are at least 44px tall`
    );
    await assertNoHorizontalOverflow(page, `${label} files`);
    await snapshot(page, `${label} files`);
    const srcFolder = files.getByRole("button", { name: "src", exact: true });
    if ((await srcFolder.getAttribute("aria-expanded")) === "false") await srcFolder.click();
    await files.getByRole("button", { name: "App.tsx", exact: true }).click();
    await page.getByRole("region", { name: "텍스트 편집기" }).waitFor();
    assert.equal(await tabs.getByRole("button", { name: "편집", exact: true }).getAttribute("aria-current"), "page");
    await page.locator(".monaco-editor .view-lines").waitFor({ timeout: 20_000 });
    assert.equal(await files.isVisible(), false, `${label}: the file pane hides once a file opens`);
    await snapshot(page, `${label} editor`);

    // View-only until the user turns editing on; the read-only textarea keeps the keyboard down.
    const textarea = page.locator(".monaco-editor textarea").first();
    assert.equal(await textarea.getAttribute("readonly"), "true", `${label}: the editor opens view-only`);
    const editToggle = page.getByRole("button", { name: "편집 모드" });
    assert.equal(await editToggle.getAttribute("aria-pressed"), "false");
    await editToggle.click();
    assert.equal(await editToggle.getAttribute("aria-pressed"), "true");
    await page.waitForFunction(
      () => document.querySelector(".monaco-editor textarea")?.getAttribute("readonly") === null
    );

    // Preview fills the screen's width.
    await tabs.getByRole("button", { name: "미리보기", exact: true }).click();
    const preview = page.getByRole("region", { name: "미리보기 패널" });
    await preview.waitFor();
    const previewBox = await preview.boundingBox();
    const viewport = page.viewportSize();
    assert.ok(
      previewBox && viewport && Math.abs(previewBox.width - viewport.width) <= 1,
      `${label}: the preview spans the screen`
    );
    assert.equal(await page.getByRole("region", { name: "텍스트 편집기" }).isVisible(), false);
    // The phone is already a phone-sized preview, so the device size controls are not offered.
    assert.equal(
      await page.getByRole("button", { name: "기기 크기로 보기" }).count(),
      0,
      `${label}: no preview size toggle`
    );
    assert.equal(await page.getByRole("toolbar", { name: "미리보기 크기" }).count(), 0);
    await assertNoHorizontalOverflow(page, `${label} preview`);
    await snapshot(page, `${label} preview`);

    // Terminal: the bottom panel fills the pane and cannot be closed out from under the tab.
    await tabs.getByRole("button", { name: "터미널", exact: true }).click();
    const dock = page.getByRole("region", { name: "하단 도구 패널" });
    await dock.waitFor();
    assert.equal(await page.getByRole("button", { name: "하단 패널 닫기" }).count(), 0);
    assert.ok(((await dock.boundingBox())?.height ?? 0) > 300, `${label}: the terminal fills the pane`);
    await assertNoHorizontalOverflow(page, `${label} terminal`);
    await snapshot(page, `${label} terminal`);

    // The palette fits the screen, opens a file in the editor pane and leaves out desktop pane commands.
    await page.getByRole("button", { name: "Studio 메뉴" }).click();
    await page.getByRole("menuitem", { name: "명령 팔레트" }).click();
    const palette = page.getByRole("region", { name: "명령 팔레트" });
    await palette.waitFor();
    assert.equal(await palette.getByText("집중 모드", { exact: true }).count(), 0, `${label}: no focus mode command`);
    await assertNoHorizontalOverflow(page, `${label} palette`);
    await palette.getByRole("textbox").fill("");
    await page.getByRole("region", { name: "빠른 파일 열기" }).getByRole("textbox").fill("main.tsx");
    await page
      .getByRole("region", { name: "빠른 파일 열기" })
      .getByRole("button")
      .filter({ hasText: "main.tsx" })
      .first()
      .click();
    assert.equal(
      await tabs.getByRole("button", { name: "편집", exact: true }).getAttribute("aria-current"),
      "page",
      `${label}: a palette file opens in the editor pane`
    );

    // A long press on a file row opens its menu.
    await tabs.getByRole("button", { name: "파일", exact: true }).click();
    await longPress(page, 'nav[aria-label="프로젝트 파일"] button[title="package.json"]');
    await page.getByRole("menuitem", { name: "이름 변경" }).waitFor({ timeout: 5_000 });
    await snapshot(page, `${label} long press`);
    await page.keyboard.press("Escape");

    assert.deepEqual(errors, [], `${label}: no page errors`);
  } finally {
    await page.context().close();
  }
}

async function checkTablet(browser: Browser, device: BrowserContextOptions, label: string): Promise<void> {
  const { errors, page } = await openStudio(browser, device);
  try {
    assert.equal(await layoutOf(page), "tablet", `${label}: tablet layout`);
    assert.equal(await page.getByRole("navigation", { name: "Studio 화면" }).count(), 0, `${label}: no phone tab bar`);
    const files = page.getByRole("navigation", { name: "프로젝트 파일" });
    await files.waitFor();
    assert.ok(
      (await minimumHeight(page, 'nav[aria-label="프로젝트 파일"] li button')) >= 44,
      `${label}: file rows are at least 44px tall`
    );
    assert.ok(
      (await minimumHeight(page, 'aside[aria-label="Studio 도구"] button')) >= 44,
      `${label}: activity buttons are at least 44px tall`
    );
    const srcFolder = files.getByRole("button", { name: "src", exact: true });
    if ((await srcFolder.getAttribute("aria-expanded")) === "false") await srcFolder.click();
    await files.getByRole("button", { name: "App.tsx", exact: true }).click();
    await page.locator(".monaco-editor .view-lines").waitFor({ timeout: 20_000 });
    // A tablet edits right away.
    await page.waitForFunction(
      () => document.querySelector(".monaco-editor textarea")?.getAttribute("readonly") === null
    );
    assert.equal(
      await files.getByRole("button", { name: "App.tsx", exact: true }).getAttribute("draggable"),
      "false",
      `${label}: rows are not draggable on touch`
    );
    await longPress(page, 'nav[aria-label="프로젝트 파일"] button[title="package.json"]');
    await page.getByRole("menuitem", { name: "이름 변경" }).waitFor({ timeout: 5_000 });
    await page.keyboard.press("Escape");
    await page.getByRole("region", { name: "미리보기 패널" }).waitFor();
    await assertNoHorizontalOverflow(page, label);
    await snapshot(page, label);
    assert.deepEqual(errors, [], `${label}: no page errors`);
  } finally {
    await page.context().close();
  }
}

async function checkKeyboard(browser: Browser, device: BrowserContextOptions, label: string): Promise<void> {
  const { page } = await openStudio(browser, device, "?keyboard=1");
  try {
    const shell = page.locator("[data-studio-layout]");
    const before = await shell.boundingBox();
    await page.evaluate(() =>
      (globalThis as unknown as { __openKeyboard(height: number, top: number): void }).__openKeyboard(400, 120)
    );
    await page.waitForFunction(
      () => document.querySelector<HTMLElement>("[data-studio-layout]")?.style.height === "400px"
    );
    const after = await shell.boundingBox();
    assert.ok(
      before && after && after.height === 400 && after.y === 120,
      `${label}: the Studio follows the visual viewport (${JSON.stringify(after)})`
    );
    await page.getByRole("navigation", { name: "Studio 화면" }).waitFor();
    const tabBar = await page.getByRole("navigation", { name: "Studio 화면" }).boundingBox();
    assert.ok(tabBar && tabBar.y + tabBar.height <= 520 + 1, `${label}: the tab bar stays above the keyboard`);
    await snapshot(page, `${label} keyboard`);
    await page.evaluate(() =>
      (globalThis as unknown as { __openKeyboard(height: number, top: number): void }).__openKeyboard(
        globalThis.innerHeight,
        0
      )
    );
    await page.waitForFunction(() => document.querySelector<HTMLElement>("[data-studio-layout]")?.style.height === "");
  } finally {
    await page.context().close();
  }
}

async function checkDesktop(browser: Browser): Promise<void> {
  const { errors, page } = await openStudio(browser, { viewport: { height: 900, width: 1440 } });
  try {
    assert.equal(await layoutOf(page), "desktop");
    assert.equal(await page.getByRole("navigation", { name: "Studio 화면" }).count(), 0);
    const splitter = await page.getByRole("separator", { name: "파일 패널 너비 조절" }).boundingBox();
    assert.equal(splitter?.width, 8, "desktop keeps the thin splitter");
    assert.deepEqual(errors, []);
  } finally {
    await page.context().close();
  }
}

const chrome = await chromium.launch({ headless: true });
const safari = await webkit.launch({ headless: true });
try {
  await checkDesktop(chrome);
  await checkPhone(chrome, devices["Pixel 7"]!, "Chromium · Pixel 7");
  await checkKeyboard(chrome, devices["Pixel 7"]!, "Chromium · Pixel 7");
  await checkTablet(
    chrome,
    { ...devices["Pixel 7"]!, viewport: { height: 1180, width: 820 }, screen: { height: 1180, width: 820 } },
    "Chromium · 820px touch"
  );
  await checkPhone(safari, devices["iPhone 15"]!, "WebKit · iPhone 15");
  await checkTablet(safari, devices["iPad (gen 7) landscape"]!, "WebKit · iPad landscape");
  await checkTablet(safari, devices["iPad (gen 7)"]!, "WebKit · iPad portrait");
  console.log("studio mobile browser: ok");
} finally {
  await chrome.close();
  await safari.close();
  server.close();
}
