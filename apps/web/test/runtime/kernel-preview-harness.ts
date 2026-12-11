/**
 * The React fixture's Vite dev server in the Studio's preview pane on the virtual kernel: its
 * files, the pane's iframe, the editor and the terminal, for kernel-preview-browser.test.ts and
 * kernel-preview-bench.ts. The fixture's node_modules come from VK_VITE_REACT, installed on the
 * host and copied into the kernel until the vk/npm unit installs them in the kernel.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import type { Frame, Page } from "@playwright/test";

import { screen, STANDINS_PATH, type } from "./kernel-terminal-harness.ts";

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export const REACT = process.env["VK_VITE_REACT"] ?? "/private/tmp/claude-501/s/683499648818/scratchpad/vk-node-wasi/vite-react";
export const PROJECT = "0199ee6c-c777-7000-8000-00000000c0d1";
export const PORT = 5173;
export const DEV = `NODE_OPTIONS="-r ${STANDINS_PATH}" node node_modules/vite/bin/vite.js --host 127.0.0.1 --port ${PORT} --strictPort`;

const entryName = /<script[^>]*type="module"[^>]*src="\/([^"]+)"/u.exec(fs.readFileSync(path.join(REACT, "index.html"), "utf8"))?.[1];
assert.ok(entryName !== undefined, "the fixture's index.html names its module entry");
export const entry: string = entryName;
export const messagePath = path.posix.join(path.posix.dirname(entry), "message.js");
const messageSource = fs.readFileSync(path.join(REACT, messagePath), "utf8");
const labelMatch = /label = "([^"]+)"/u.exec(messageSource)?.[1];
assert.ok(labelMatch !== undefined, `${messagePath} exports a label`);
export const label: string = labelMatch;
export const entrySource = fs.readFileSync(path.join(REACT, entry), "utf8");

/** The project's sources, without node_modules, written into the kernel's /workspace (they sync to the editor). */
export async function writeSources(page: Page): Promise<void> {
  const files: [string, string][] = [];
  const visit = (relative: string): void => {
    for (const item of fs.readdirSync(path.join(REACT, relative), { withFileTypes: true })) {
      const child = relative === "" ? item.name : `${relative}/${item.name}`;
      if (item.name === "node_modules" || item.name.startsWith("probe") || item.name === "package-lock.json") continue;
      if (item.isDirectory()) visit(child);
      else if (item.isFile()) files.push([child, fs.readFileSync(path.join(REACT, child), "utf8")]);
    }
  };
  visit("");
  await page.evaluate(async (entries) => {
    for (const [file, text] of entries) await window.__kernelJourney.kernel?.workbench?.writeFile(`/workspace/${file}`, new TextEncoder().encode(text));
  }, files);
}

/** The pane's iframe, once the pane shows a preview origin. */
export async function paneFrame(page: Page): Promise<Frame> {
  const element = await page.locator('section[aria-label="미리보기"] iframe').elementHandle({ timeout: 120_000 });
  const frame = await element?.contentFrame();
  assert.ok(frame !== null && frame !== undefined, "the pane has an iframe");
  return frame;
}

export async function appText(frame: Frame, expected: string, timeout = 120_000): Promise<void> {
  await frame.waitForFunction((text) => document.querySelector("#app")?.textContent === text, expected, { polling: 50, timeout }).catch(async (error: unknown) => {
    throw new Error(`the pane never showed ${JSON.stringify(expected)}: ${await frame.evaluate(() => document.body?.innerText.slice(0, 400)).catch(String)}`, { cause: error });
  });
}

/** Opens `file` in the Studio editor and puts the keyboard in it. */
export async function openInStudio(page: Page, file: string): Promise<void> {
  const tree = page.getByRole("navigation", { name: "프로젝트 파일" });
  const parts = file.split("/");
  for (let attempt = 0; new URL(page.url()).searchParams.get("file") !== file; attempt += 1) {
    assert.ok(attempt < 20, `the Studio never opened ${file}: ${page.url()}`);
    const leaf = tree.getByRole("button", { name: parts.at(-1) ?? file, exact: true });
    if (await leaf.isVisible()) await leaf.click();
    else await tree.getByRole("button", { name: parts.at(-2) ?? "", exact: true }).click();
    await page.waitForTimeout(150);
  }
  await page.locator(".monaco-editor .view-lines").first().waitFor();
  // The fixture page has no app layout, so the editor is a sliver a click can miss: focus its input directly.
  // Monaco reads keys through an EditContext on .native-edit-context where Chrome has one; its textarea is for IME only.
  const input = page.locator(".monaco-editor .native-edit-context").first();
  await ((await input.count()) > 0 ? input : page.locator(".monaco-editor textarea").first()).focus();
}

export async function workspaceText(page: Page, file: string, accept: (text: string) => boolean, timeout = 10_000): Promise<string> {
  for (const started = Date.now(); ; await delay(50)) {
    const text = (await page.evaluate((path) => window.__kernelJourney.adapter?.workspace.readText(path), file)) ?? "";
    if (accept(text)) return text;
    if (Date.now() - started > timeout) throw new Error(`${file} in the workspace is ${JSON.stringify(text)}`);
  }
}

/** Types the dev server's command into the terminal and waits for Vite to print its address. */
export async function startDevServer(page: Page): Promise<void> {
  const from = await type(page, DEV);
  // eslint-disable-next-line no-control-regex
  const plain = async () => (await screen(page)).slice(from).replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, "");
  for (const started = Date.now(); !/Local:\s+http:\/\/127\.0\.0\.1:5173/u.test(await plain()); ) {
    if (Date.now() - started > 180_000) throw new Error(`Vite never started: ${(await screen(page)).slice(from).slice(-800)}`);
    await delay(100);
  }
}

