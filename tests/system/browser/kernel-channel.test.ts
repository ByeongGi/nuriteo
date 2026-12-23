import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";

const chromePath = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
if (!fs.existsSync(chromePath)) throw new Error(`Chrome not found at ${chromePath}`);

const server = spawn(process.execPath, [new URL("../../fixtures/runtime-lab/server.ts", import.meta.url).pathname], {
  env: { ...process.env, PORT: "0" },
  stdio: ["ignore", "pipe", "inherit"]
});
const [line] = await once(server.stdout, "data");
const baseUrl = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
if (!baseUrl) throw new Error(`could not parse runtime-lab URL from ${line}`);
const browser = await chromium.launch({ headless: true, executablePath: chromePath });

try {
  const page = await browser.newPage();
  await page.goto(baseUrl, { waitUntil: "load" });
  const result = await page.evaluate(async () => {
    const base = "/packages/protocol/test/kernel-channel/browser";
    const next = (worker, kind) =>
      new Promise((resolve) => {
        const listener = (event) => {
          if (event.data.kind !== kind && event.data.kind !== "died") return;
          worker.removeEventListener("message", listener);
          resolve(event.data);
        };
        worker.addEventListener("message", listener);
      });
    const kernel = new Worker(`${base}/kernel.ts`, { type: "module" });
    await next(kernel, "ready");
    let parkedWaiters = 0;
    const allParked = new Promise((resolve) =>
      kernel.addEventListener("message", (event) => {
        if (event.data.kind === "blocked" && event.data.nr === 0x8002 && ++parkedWaiters === 3) resolve();
      })
    );
    kernel.postMessage({ kind: "open", count: 3 });
    const { channels } = await next(kernel, "opened");
    const clients = channels.slice(0, 2).map((channel) => {
      const worker = new Worker(`${base}/client.ts`, { type: "module" });
      worker.postMessage(channel.endpoint);
      return worker;
    });

    const { AsyncClient, attachChannel, output } = await import("/packages/protocol/src/kernel-channel/index.ts");
    const realWait = Atomics.wait;
    let blockingWaits = 0;
    Atomics.wait = (...args) => {
      blockingWaits += 1;
      return realWait(...args);
    };
    const main = new AsyncClient(attachChannel(channels[2].endpoint));
    const mainPark = main.park(0x8002, []);
    const started = performance.now();
    let pid = 0;
    for (let call = 0; call < 2000; call += 1) pid = (await main.call(172, [])).value;
    const mainMicrosPerCall = ((performance.now() - started) * 1000) / 2000;

    const synced = await Promise.all(clients.map((worker) => next(worker, "synced")));
    await allParked;
    const woken = clients.map((worker) => next(worker, "result"));
    kernel.postMessage({ kind: "wake", value: 9 });
    const parked = await Promise.all(woken);
    const mainParkValue = (await mainPark).value;

    const blockedRead = main.call(63, [0, output(4), 4]).then(
      () => "resolved",
      (error) => error.name
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    const deathStarted = performance.now();
    kernel.postMessage({ kind: "trap" });
    const afterDeath = await blockedRead;
    const deathMs = performance.now() - deathStarted;
    Atomics.wait = realWait;
    return {
      isolated: globalThis.crossOriginIsolated,
      synced,
      parked,
      pid,
      mainMicrosPerCall,
      mainParkValue,
      afterDeath,
      deathMs,
      blockingWaits,
      expectedPid: channels[2].task
    };
  });

  assert.equal(result.isolated, true, "page is cross-origin isolated");
  for (const synced of result.synced) {
    assert.equal(synced.mismatches, 0, "client worker checksums match");
    assert.equal(synced.calls, 20_000);
  }
  assert.deepEqual(
    result.parked.map((parked) => parked.parkValue),
    [9, 9],
    "client park slots woke while sync calls ran"
  );
  assert.equal(result.pid, result.expectedPid, "main thread async client reaches the kernel");
  assert.equal(result.mainParkValue, 9);
  assert.equal(result.afterDeath, "KernelDiedError", "kernel trap fails the main thread's blocked call with EIO");
  assert.ok(result.deathMs < 1000);
  assert.equal(result.blockingWaits, 0, "main thread never called Atomics.wait");
  console.log(
    `kernel-channel browser smoke ok: worker ${result.synced.map((synced) => synced.microsPerCall.toFixed(2)).join(", ")} µs/call (2 clients, 256 B, checksum handler), main thread ${result.mainMicrosPerCall.toFixed(2)} µs/call, death noticed in ${result.deathMs.toFixed(1)} ms`
  );
} finally {
  await browser.close();
  server.kill("SIGTERM");
}
