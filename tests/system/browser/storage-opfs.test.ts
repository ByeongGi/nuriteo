import { chromium } from "@playwright/test";
import type { Page } from "@playwright/test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";

const chromePath = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
if (!fs.existsSync(chromePath)) throw new Error(`Chrome not found at ${chromePath}`);
const wasmPath = new URL("../../../target/wasm32-unknown-unknown/release/system_storage_wasm.wasm", import.meta.url);
if (!fs.existsSync(wasmPath)) throw new Error(`${wasmPath.pathname} is missing; run pnpm build:storage-wasm`);

const server = spawn(process.execPath, [new URL("../../fixtures/runtime-lab/server.ts", import.meta.url).pathname], {
  env: { ...process.env, PORT: "0" },
  stdio: ["ignore", "pipe", "inherit"]
});
const [line] = await once(server.stdout, "data");
const baseUrl = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
if (!baseUrl) throw new Error(`could not parse runtime-lab URL from ${line}`);
const browser = await chromium.launch({ headless: true, executablePath: chromePath });
const project = `e2e-${Date.now()}`;

async function storagePage(): Promise<Page> {
  const page = await context.newPage();
  await page.route("**/system_storage_wasm.wasm", (route) =>
    route.fulfill({
      body: fs.readFileSync(wasmPath),
      headers: { "Content-Type": "application/wasm", "Cross-Origin-Resource-Policy": "same-origin" }
    })
  );
  await page.goto(baseUrl!, { waitUntil: "load" });
  await installHelpers(page);
  return page;
}

async function installHelpers(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const { StorageClient } = await import("/packages/browser-host/src/storage-opfs/storage-client.ts");
    const wasm = await WebAssembly.compileStreaming(fetch("/system_storage_wasm.wasm"));
    const text = (value) => new TextEncoder().encode(value);
    const decode = (bytes) => new TextDecoder().decode(bytes);
    globalThis.storage = {
      text,
      decode,
      open: async (project, retryMs = 0) => {
        const started = performance.now();
        for (let attempts = 1; ; attempts += 1) {
          const { result, client } = await StorageClient.open({ project, wasm });
          if (result.kind !== "held-elsewhere" || performance.now() - started >= retryMs)
            return { result, client, attempts, waitedMs: performance.now() - started };
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      },
      missing: async (client, path) => {
        try {
          await client.call({ op: "get", path });
          return false;
        } catch (error) {
          if (String(error).includes("(-2)")) return true;
          throw error;
        }
      }
    };
  });
}

const context = await browser.newContext();

try {
  const page = await storagePage();
  const written = await page.evaluate(async (project) => {
    const { text } = globalThis.storage;
    const { result, client } = await globalThis.storage.open(project);
    if (client === undefined) throw new Error(`open failed: ${JSON.stringify(result)}`);
    await client.call({ op: "put", path: "/app/package.json", kind: "file", data: text('{"name":"app"}') });
    await client.call({ op: "put", path: "/app/src/main.ts", kind: "file", data: text("console.log(1)") });
    await client.call({
      op: "put",
      path: "/app/node_modules/.bin/vite",
      kind: "symlink",
      data: text("../vite/bin/vite.js")
    });
    await client.call({
      op: "put",
      path: "/app/big.bin",
      kind: "file",
      data: new Uint8Array(3_000_000).map((_, i) => i % 253)
    });
    await client.call({ op: "commit" });
    return { manifest: await client.call({ op: "manifest" }), isolated: globalThis.crossOriginIsolated };
  }, project);
  assert.match(written.manifest, /\/app\/big\.bin/);

  await page.reload({ waitUntil: "load" });
  await installHelpers(page);
  const reloaded = await page.evaluate(async (project) => {
    const { result, client, attempts, waitedMs } = await globalThis.storage.open(project, 5000);
    if (client === undefined) throw new Error(`reopen failed: ${JSON.stringify(result)}`);
    const manifest = await client.call({ op: "manifest" });
    const main = globalThis.storage.decode(await client.call({ op: "get", path: "/app/src/main.ts" }));
    await client.close();
    return { manifest, main, attempts, waitedMs };
  }, project);
  await page.close();
  assert.equal(reloaded.manifest, written.manifest, "manifest after a page reload matches");
  assert.equal(reloaded.main, "console.log(1)");
  console.log(
    `storage-opfs: reload ok (reopened after ${reloaded.attempts} attempt(s), ${reloaded.waitedMs.toFixed(0)} ms)`
  );

  const killPage = await storagePage();
  const killed = await killPage.evaluate(async (project) => {
    const { text, missing } = globalThis.storage;
    const first = await globalThis.storage.open(project);
    const a = first.client;
    await a.call({ op: "put", path: "/killed/committed.txt", kind: "file", data: text("committed") });
    await a.call({ op: "commit" });
    await a.call({ op: "put", path: "/killed/uncommitted.txt", kind: "file", data: text("uncommitted") });
    await a.call({ op: "put", path: "/app/src/main.ts", kind: "file", data: text("uncommitted overwrite") });
    await a.call({
      op: "put",
      path: "/killed/big-uncommitted.bin",
      kind: "file",
      data: new Uint8Array(2_000_000).fill(7)
    });
    a.worker.terminate();
    const second = await globalThis.storage.open(project, 5000);
    if (second.client === undefined) throw new Error(`open after kill failed: ${JSON.stringify(second.result)}`);
    const b = second.client;
    const out = {
      attempts: second.attempts,
      committed: globalThis.storage.decode(await b.call({ op: "get", path: "/killed/committed.txt" })),
      main: globalThis.storage.decode(await b.call({ op: "get", path: "/app/src/main.ts" })),
      uncommittedMissing: await missing(b, "/killed/uncommitted.txt"),
      bigMissing: await missing(b, "/killed/big-uncommitted.bin")
    };
    await b.close();
    return out;
  }, project);
  await killPage.close();
  assert.equal(killed.committed, "committed", "committed file survives a worker kill");
  assert.equal(killed.main, "console.log(1)", "uncommitted overwrite rolled back");
  assert.equal(killed.uncommittedMissing, true, "uncommitted create is absent");
  assert.equal(killed.bigMissing, true, "uncommitted large file is absent");
  console.log(`storage-opfs: worker kill ok (reopened after ${killed.attempts} attempt(s))`);

  const holder = await storagePage();
  const second = await storagePage();
  await holder.evaluate(async (project) => {
    const { client } = await globalThis.storage.open(project);
    globalThis.held = client;
  }, project);
  const contended = await second.evaluate(async (project) => {
    const { result } = await globalThis.storage.open(project);
    return result.kind;
  }, project);
  const holderStillWorks = await holder.evaluate(async () => {
    const client = globalThis.held;
    await client.call({ op: "put", path: "/holder.txt", kind: "file", data: globalThis.storage.text("still mine") });
    await client.call({ op: "commit" });
    const value = globalThis.storage.decode(await client.call({ op: "get", path: "/holder.txt" }));
    await client.close();
    return value;
  });
  assert.equal(contended, "held-elsewhere", "a second tab is refused while the first holds the project");
  assert.equal(holderStillWorks, "still mine", "the holder keeps working");
  const cleaned = await second.evaluate(async (project) => {
    const { removeOpfsProject } = await import("/packages/browser-host/src/storage-opfs/opfs-directory.ts");
    await removeOpfsProject(project);
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle("vk-storage");
    const left = [];
    for await (const name of root.keys()) left.push(name);
    return left.includes(project);
  }, project);
  assert.equal(cleaned, false, "project directory removed");
  assert.equal(written.isolated, true);
  console.log("storage-opfs: second tab got held-elsewhere and the holder kept working");
} finally {
  await browser.close();
  server.kill("SIGTERM");
}
