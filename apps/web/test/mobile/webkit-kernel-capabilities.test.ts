// Probes the browser features the virtual kernel needs (docs/design/virtual-kernel.md, 10.2)
// in Playwright's WebKit with the iPhone and iPad descriptors, and in Chromium as a baseline.
// The page layout copies production: a cross-origin-isolated app page that frames a runtime
// origin of another site with allow="cross-origin-isolated" and the same sandbox.
//
// Playwright's WebKit is the macOS WebKit engine with a mobile user agent and viewport. It is not
// iOS Safari: iOS limits process memory and wasm address space more tightly, so these results are
// the upper bound of what iOS can do (docs/release/known-limitations.md, "Mobile and tablet").
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { chromium, devices, webkit } from "@playwright/test";
import type { BrowserType } from "@playwright/test";

interface Capabilities {
  readonly crossOriginIsolated: boolean;
  readonly sharedArrayBuffer: boolean;
  readonly atomicsWaitInWorker: boolean | string;
  readonly opfsDirectory: boolean | string;
  readonly opfsSyncAccessHandle: boolean | string;
  readonly webLocks: boolean;
  readonly serviceWorkerInFrame: boolean | string;
  readonly sharedWasmMemory: boolean | string;
  /** How many 4 GiB-maximum shared wasm memories one page can make, up to 32. */
  readonly sharedWasmMemories: number;
  /** The same with a 256 MiB maximum, up to 64. */
  readonly smallSharedWasmMemories: number;
}

const ISOLATION_HEADERS = {
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "cross-origin"
} as const;

const WORKER_SOURCE = String.raw`
self.onmessage = async () => {
  const result = { atomicsWaitInWorker: false, opfsSyncAccessHandle: false };
  try {
    const cell = new Int32Array(new SharedArrayBuffer(4));
    result.atomicsWaitInWorker = Atomics.wait(cell, 0, 0, 1) === "timed-out";
  } catch (error) { result.atomicsWaitInWorker = String(error); }
  try {
    const root = await navigator.storage.getDirectory();
    const file = await root.getFileHandle("probe.bin", { create: true });
    const handle = await file.createSyncAccessHandle();
    handle.write(new Uint8Array([1, 2, 3]), { at: 0 });
    const read = new Uint8Array(3);
    handle.read(read, { at: 0 });
    handle.close();
    result.opfsSyncAccessHandle = read[2] === 3;
  } catch (error) { result.opfsSyncAccessHandle = String(error); }
  self.postMessage(result);
};
`;

const FRAME_SOURCE = String.raw`<!doctype html><meta charset="utf-8"><script>
(async () => {
  const result = { crossOriginIsolated: globalThis.crossOriginIsolated === true, sharedArrayBuffer: typeof SharedArrayBuffer === "function", webLocks: typeof navigator.locks?.request === "function" };
  try {
    await navigator.storage.getDirectory();
    result.opfsDirectory = true;
  } catch (error) { result.opfsDirectory = String(error); }
  try {
    const worker = new Worker("/worker.js");
    const answer = await new Promise((resolve, reject) => {
      worker.onmessage = (event) => resolve(event.data);
      worker.onerror = (event) => reject(new Error(event.message || "worker failed"));
      worker.postMessage("go");
    });
    Object.assign(result, answer);
    worker.terminate();
  } catch (error) { result.atomicsWaitInWorker = String(error); result.opfsSyncAccessHandle = String(error); }
  try {
    const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    result.serviceWorkerInFrame = registration instanceof ServiceWorkerRegistration;
    await registration.unregister();
  } catch (error) { result.serviceWorkerInFrame = String(error); }
  const memories = [];
  try {
    new WebAssembly.Memory({ initial: 1, maximum: 16, shared: true });
    result.sharedWasmMemory = true;
    while (memories.length < 32) memories.push(new WebAssembly.Memory({ initial: 16, maximum: 65536, shared: true }));
  } catch (error) { if (result.sharedWasmMemory !== true) result.sharedWasmMemory = String(error); }
  result.sharedWasmMemories = memories.length;
  memories.length = 0;
  const small = [];
  try {
    while (small.length < 64) small.push(new WebAssembly.Memory({ initial: 16, maximum: 4096, shared: true }));
  } catch {}
  result.smallSharedWasmMemories = small.length;
  parent.postMessage({ probe: result }, "*");
})();
</script>`;

const server = http.createServer((request, response) => {
  const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
  for (const [name, value] of Object.entries(ISOLATION_HEADERS)) response.setHeader(name, value);
  if (pathname === "/worker.js" || pathname === "/sw.js") {
    response.setHeader("Content-Type", "text/javascript; charset=utf-8");
    response.end(pathname === "/sw.js" ? "self.addEventListener('fetch', () => undefined);" : WORKER_SOURCE);
    return;
  }
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  if (pathname === "/frame") {
    response.end(FRAME_SOURCE);
    return;
  }
  const port = (server.address() as { port: number }).port;
  // The runtime origin is another site, as k-<label>.<runtime domain> is in production.
  response.end(
    `<!doctype html><meta charset="utf-8"><iframe allow="cross-origin-isolated" sandbox="allow-scripts allow-same-origin" src="http://localhost:${port}/frame"></iframe>`
  );
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address() as { port: number };

async function probe(browserType: BrowserType, device: (typeof devices)[string]): Promise<Capabilities> {
  // An ephemeral WebKit context has no OPFS (getDirectory fails with UnknownError, as in a
  // private window), so the probe uses a profile on disk like a normal Safari tab.
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "nuriteo-webkit-probe-"));
  const context = await browserType.launchPersistentContext(profile, { ...device, headless: true });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      globalThis.addEventListener("message", (event: MessageEvent<{ probe?: unknown }>) => {
        if (event.data.probe) Object.assign(globalThis, { __probe: event.data.probe });
      });
    });
    await page.goto(`http://127.0.0.1:${port}/`);
    const topIsolated = await page.evaluate(() => globalThis.crossOriginIsolated);
    assert.equal(topIsolated, true, `${device.userAgent}: the app page is cross-origin isolated`);
    const probeResult = await page.waitForFunction(() => (globalThis as { __probe?: unknown }).__probe, undefined, {
      timeout: 60_000
    });
    return (await probeResult.jsonValue()) as Capabilities;
  } finally {
    await context.close();
    fs.rmSync(profile, { force: true, recursive: true });
  }
}

try {
  const cases = [
    { name: "WebKit · iPhone 15", type: webkit, device: devices["iPhone 15"] },
    { name: "WebKit · iPad (gen 7)", type: webkit, device: devices["iPad (gen 7)"] },
    { name: "Chromium · Pixel 7", type: chromium, device: devices["Pixel 7"] }
  ] as const;
  const results: Record<string, Capabilities> = {};
  for (const entry of cases) {
    assert.ok(entry.device, `${entry.name} descriptor exists`);
    results[entry.name] = await probe(entry.type, entry.device);
  }
  console.table(results);

  // Chromium is the supported engine: everything the kernel needs is there.
  const chrome = results["Chromium · Pixel 7"]!;
  assert.equal(chrome.crossOriginIsolated, true);
  assert.equal(chrome.atomicsWaitInWorker, true);
  assert.equal(chrome.opfsSyncAccessHandle, true);
  assert.equal(chrome.sharedWasmMemory, true);

  // WebKit gives the frame isolation, shared memory, blocking waits and OPFS sync handles,
  // so the kernel's channel and storage designs are not what stops it on iOS.
  for (const name of ["WebKit · iPhone 15", "WebKit · iPad (gen 7)"] as const) {
    const result = results[name]!;
    assert.equal(result.crossOriginIsolated, true, `${name}: runtime frame is cross-origin isolated`);
    assert.equal(result.sharedArrayBuffer, true, `${name}: SharedArrayBuffer`);
    assert.equal(result.atomicsWaitInWorker, true, `${name}: Atomics.wait in a worker`);
    assert.equal(result.webLocks, true, `${name}: Web Locks`);
  }
  console.log("webkit kernel capability probe: ok");
} finally {
  server.close();
}
