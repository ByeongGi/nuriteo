/** Chrome with the kernel booted on the test page and the preview's app side loaded; previews open as iframes. */
import { chromium } from "@playwright/test";
import type { BrowserContext, Frame, Page } from "@playwright/test";
import fs from "node:fs";

import type { BootOptions } from "../../../module-loader/test/browser/page.ts";
import { startServer } from "../../../module-loader/test/browser/server.ts";
import type { TestServer } from "../../../module-loader/test/browser/server.ts";

const DEFAULT_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const chromePath = process.env["CHROME_PATH"] ?? (fs.existsSync(DEFAULT_CHROME) ? DEFAULT_CHROME : undefined);
/** Chrome resolves `*.localhost` itself, possibly to ::1 first; the test server listens on 127.0.0.1 only. */
const ARGS = ["--host-resolver-rules=MAP *.preview.localhost 127.0.0.1"];

export type PreviewSession = {
  readonly server: TestServer;
  readonly context: BrowserContext;
  readonly page: Page;
  readonly console: string[];
  /** The preview iframe for `port`, once it is attached. */
  frame(port: number): Promise<Frame>;
  close(): Promise<void>;
};

/**
 * `profile` runs Chrome with a persistent profile directory, as measurements need (the default
 * context is off the record, where OPFS is slow). `boot` reaches the kernel's boot (the relay's
 * network policy); `ignoreHTTPSErrors` lets the relay reach a local registry's self-signed certificate.
 */
export async function openPreviewSession(
  options: { readonly profile?: string; readonly boot?: BootOptions; readonly ignoreHTTPSErrors?: boolean } = {}
): Promise<PreviewSession> {
  const server = await startServer();
  const cdpPort = process.env["VK_CDP_PORT"];
  const args = cdpPort === undefined ? ARGS : [...ARGS, `--remote-debugging-port=${cdpPort}`];
  const launch = { headless: true, args, ...(chromePath === undefined ? {} : { executablePath: chromePath }) };
  const contextOptions = options.ignoreHTTPSErrors === true ? { ignoreHTTPSErrors: true } : {};
  const context =
    options.profile === undefined
      ? await (await chromium.launch(launch)).newContext(contextOptions)
      : await chromium.launchPersistentContext(options.profile, { ...launch, ...contextOptions });
  const console: string[] = [];
  const close = async (): Promise<void> => {
    await context.close();
    await context.browser()?.close();
    await server.close();
  };
  try {
    const page = await context.newPage();
    page.on("console", (message) => console.push(`[${message.type()}] ${message.text()}`));
    page.on("pageerror", (error) => console.push(`[pageerror] ${error.stack ?? error.message}`));
    page.on("response", (response) => {
      if (response.status() >= 500) console.push(`[response] ${response.status()} ${response.url()}`);
    });
    await page.goto(server.url);
    await page.waitForFunction(() => Reflect.get(globalThis, "__vkPageReady") === true);
    const booted = await page.evaluate((boot) => window.vk.boot(boot), options.boot ?? {});
    if (!booted.isolated || !booted.controlled) throw new Error(`page not ready: ${JSON.stringify(booted)}`);
    await page.evaluate(() => import("/packages/browser-host/test/preview/app.ts"));
    return {
      server,
      context,
      page,
      console,
      async frame(port) {
        const handle = await page.waitForSelector(`#preview-${port}`, { state: "attached" });
        const frame = await handle.contentFrame();
        if (frame === null) throw new Error(`preview ${port} has no frame`);
        return frame;
      },
      close
    };
  } catch (error) {
    await close();
    throw error;
  }
}
