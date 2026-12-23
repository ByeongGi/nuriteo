/**
 * The React fixture's Vite dev server in the Studio's preview pane on the virtual kernel: its
 * files, the pane's iframe, the editor and the terminal, for kernel-preview-browser.test.ts and
 * kernel-preview-bench.ts. The fixture is tests/fixtures/vite-react-kernel (vite-react's sources),
 * installed from its pinned tarballs by `pnpm fetch:test-inputs`; its node_modules are copied into
 * the kernel. Importing this file fails, naming that command, when the tree is missing.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import type { Frame, Page } from "@playwright/test";

import { requireTree } from "../../../../packages/module-loader/test/browser/test-inputs.ts";
import { screen, STANDINS_PATH, type } from "./kernel-terminal-harness.ts";

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export const REACT = requireTree("vite-react-kernel");
export const PROJECT = "0199ee6c-c777-7000-8000-00000000c0d1";
export const PORT = 5173;
export const DEV = `NODE_OPTIONS="-r ${STANDINS_PATH}" node node_modules/vite/bin/vite.js --host 127.0.0.1 --port ${PORT} --strictPort`;

const entryName = /<script[^>]*type="module"[^>]*src="\/([^"]+)"/u.exec(
  fs.readFileSync(path.join(REACT, "index.html"), "utf8")
)?.[1];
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
    for (const [file, text] of entries)
      await window.__kernelJourney.kernel?.workbench?.writeFile(`/workspace/${file}`, new TextEncoder().encode(text));
  }, files);
}

export async function appText(frame: Frame, expected: string, timeout = 120_000): Promise<void> {
  await frame
    .waitForFunction((text) => document.querySelector("#app")?.textContent === text, expected, { polling: 50, timeout })
    .catch(async (error: unknown) => {
      throw new Error(
        `the pane never showed ${JSON.stringify(expected)}: ${await frame.evaluate(() => document.body?.innerText.slice(0, 400)).catch(String)}`,
        { cause: error }
      );
    });
}

/** Types the dev server's command into the terminal and waits for Vite to print its address. */
export async function startDevServer(page: Page): Promise<void> {
  const from = await type(page, DEV);
  // eslint-disable-next-line no-control-regex
  const plain = async () => (await screen(page)).slice(from).replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, "");
  for (const started = Date.now(); !/Local:\s+http:\/\/127\.0\.0\.1:5173/u.test(await plain());) {
    if (Date.now() - started > 180_000)
      throw new Error(`Vite never started: ${(await screen(page)).slice(from).slice(-800)}`);
    await delay(100);
  }
}
