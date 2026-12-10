/** Starts the test server and Chrome with the page booted; every caller closes both. */
import { chromium } from "@playwright/test";
import type { Browser, CDPSession, Page } from "@playwright/test";
import fs from "node:fs";

import type { BootOptions, NodeRun } from "./page.ts";
import { startServer } from "./server.ts";
import type { ServerOptions, TestServer } from "./server.ts";

const DEFAULT_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
/** Installed Chrome when present (as the repository's other browser tests use), else Playwright's Chromium. */
const chromePath = process.env["CHROME_PATH"] ?? (fs.existsSync(DEFAULT_CHROME) ? DEFAULT_CHROME : undefined);

export type Session = {
  readonly server: TestServer;
  readonly browser: Browser;
  readonly page: Page;
  readonly console: string[];
  close(): Promise<void>;
};

export async function openSession(boot: BootOptions = {}, serverOptions: ServerOptions = {}): Promise<Session> {
  const server = await startServer(serverOptions);
  const browser = await chromium.launch(chromePath === undefined ? { headless: true } : { headless: true, executablePath: chromePath });
  const console: string[] = [];
  try {
    const page = await browser.newPage();
    page.on("console", (message) => console.push(`[${message.type()}] ${message.text()}`));
    page.on("pageerror", (error) => console.push(`[pageerror] ${error.stack ?? error.message}`));
    await page.goto(server.url);
    await page.waitForFunction(() => Reflect.get(globalThis, "__vkPageReady") === true);
    const booted = await page.evaluate((options) => window.vk.boot(options), boot);
    if (!booted.isolated || !booted.controlled) throw new Error(`page not ready: ${JSON.stringify(booted)}`);
    return {
      server,
      browser,
      page,
      console,
      async close() {
        await browser.close();
        await server.close();
      }
    };
  } catch (error) {
    await browser.close();
    await server.close();
    throw error;
  }
}

export function loadTree(page: Page, dir: string, mount: string) {
  return page.evaluate(([from, to]) => window.vk.load(from, to), [dir, mount] as const);
}

/** `node ...argv` in the kernel, from `cwd`; stdout, stderr, the wait status and wall time. */
export function runNode(page: Page, argv: readonly string[], options: { readonly cwd?: string; readonly env?: readonly string[] } = {}): Promise<NodeRun> {
  return page.evaluate(([args, opts]) => window.vk.node(args, opts), [argv, options] as const);
}

export async function stopServiceWorkers(page: Page): Promise<void> {
  const cdp: CDPSession = await page.context().newCDPSession(page);
  await cdp.send("ServiceWorker.enable");
  await cdp.send("ServiceWorker.stopAllWorkers");
  await cdp.detach();
}
