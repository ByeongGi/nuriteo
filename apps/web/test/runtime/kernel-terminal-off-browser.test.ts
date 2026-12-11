/**
 * With the flag off the Studio is the shipped one: no request reaches /kernel-runtime/, no kernel
 * or module service worker starts, the terminal is the shipped line terminal on the shipped
 * runtime, and the runtime assets fetched are exactly the shipped runtime's.
 */
import assert from "node:assert/strict";

import { buildFixture, openTerminal, privateContext, startServer, studioReady } from "./kernel-terminal-harness.ts";

const fixtureRoot = await buildFixture();
const server = await startServer(fixtureRoot);
const browser = await privateContext();
try {
  const page = await browser.context.newPage();
  await page.goto(`${server.origin}/?kernel=off`);
  await studioReady(page);
  await openTerminal(page);
  const view = page.getByRole("application", { name: "Terminal 1 콘솔" });
  await view.waitFor();
  assert.equal(await view.getAttribute("data-terminal-backend"), null, "the shipped terminal view");
  await view.locator(".xterm-helper-textarea").focus();
  await page.keyboard.type("echo shipped-terminal");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => /shipped-terminal[\s\S]*shipped-terminal/u.test(document.querySelector('[aria-label="Terminal 1 콘솔"]')?.textContent ?? ""), undefined, { timeout: 60_000 }).catch(async (error: unknown) => {
    throw new Error(`the shipped terminal showed ${JSON.stringify(await view.innerText())}`, { cause: error });
  });

  const probe = await page.evaluate(() => ({ workers: window.__kernelJourney.workers, serviceWorkers: window.__kernelJourney.serviceWorkers, kernel: window.__kernelJourney.kernel !== undefined }));
  const runtimeRequests = [...new Set(server.requests.filter((pathname) => pathname.startsWith("/runtime/") || pathname.startsWith("/kernel-runtime/")))]
    .map((pathname) => pathname.replace(/^\/runtime\/[0-9a-f]{64}\//u, "/runtime/<revision>/"))
    .sort();
  assert.deepEqual(runtimeRequests, ["/runtime/<revision>/process-worker.js", "/runtime/<revision>/system-worker.js", "/runtime/<revision>/system.wasm", "/runtime/manifest.json"]);
  assert.deepEqual(probe.workers.filter((worker) => !worker.startsWith("/node_modules/monaco-editor/")).map((worker) => worker.replace(/\/runtime\/[0-9a-f]{64}\//u, "/runtime/<revision>/")).sort(), ["/runtime/<revision>/process-worker.js", "/runtime/<revision>/system-worker.js"]);
  assert.deepEqual(probe.serviceWorkers, []);
  assert.equal(probe.kernel, false);
  console.log("  ok flag off: the shipped terminal runs a command on the shipped runtime; only the shipped runtime's assets are requested; no kernel, kernel worker or module service worker");
} finally {
  await browser.close();
  await server.close();
}
console.log("kernel terminal flag-off browser test ok");
