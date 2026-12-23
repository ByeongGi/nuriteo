import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";

const chromePath = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
if (!fs.existsSync(chromePath)) throw new Error(`Chrome not found at ${chromePath}`);
const wasmPath = new URL("../../../target/wasm32-unknown-unknown/release/kernel_wasm.wasm", import.meta.url);
if (!fs.existsSync(wasmPath)) throw new Error(`${wasmPath.pathname} is missing; run pnpm build:kernel-wasm`);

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
  await page.route("**/kernel_wasm.wasm", (route) =>
    route.fulfill({
      body: fs.readFileSync(wasmPath),
      headers: { "Content-Type": "application/wasm", "Cross-Origin-Resource-Policy": "same-origin" }
    })
  );
  await page.goto(baseUrl, { waitUntil: "load" });
  const result = await page.evaluate(async () => {
    const { KernelWorkerClient } = await import("/packages/browser-host/src/kernel/kernel-worker-client.ts");
    const { AsyncClient, attachChannel } = await import("/packages/protocol/src/kernel-channel/index.ts");
    const { asyncSys } = await import("/packages/protocol/src/sys/index.ts");
    const { SYSCALL_FLAGS } = await import("/packages/protocol/src/syscall-abi.ts");
    const { open: O, at: AT } = SYSCALL_FLAGS;
    const next = (worker, kind) =>
      new Promise((resolve) => {
        const listener = (event) => {
          if (event.data.kind !== kind) return;
          worker.removeEventListener("message", listener);
          resolve(event.data);
        };
        worker.addEventListener("message", listener);
      });
    const guest = () => new Worker("/packages/browser-host/test/kernel/browser/guest.ts", { type: "module" });

    const kernelWorker = new Worker("/packages/browser-host/src/kernel/kernel-worker.ts", { type: "module" });
    const kernel = new KernelWorkerClient({
      postMessage: (command) => kernelWorker.postMessage(command),
      onMessage: (listener) => kernelWorker.addEventListener("message", (event) => listener(event.data))
    });
    await kernel.boot(await WebAssembly.compileStreaming(fetch("/kernel_wasm.wasm")));

    const realWait = Atomics.wait;
    let blockingWaits = 0;
    Atomics.wait = (...args) => {
      blockingWaits += 1;
      return realWait(...args);
    };
    const main = asyncSys(new AsyncClient(attachChannel((await kernel.spawn()).endpoint)));
    const fd = await main.openat(AT.AT_FDCWD, "/workspace/from-main.txt", O.O_CREAT | O.O_WRONLY, 0o644);
    await main.write(fd, new TextEncoder().encode("written by the main thread"));
    await main.close(fd);

    const fileWorker = guest();
    const fileChannel = await kernel.spawn();
    fileWorker.postMessage({
      script: "file",
      endpoint: fileChannel.endpoint,
      path: "/workspace/from-worker.txt",
      text: "written by a worker"
    });
    const file = await next(fileWorker, "result");
    const fromWorker = await main.nuriteo_readfile(AT.AT_FDCWD, "/workspace/from-worker.txt", 0, 1024);
    const fromMain = await main.nuriteo_readfile(AT.AT_FDCWD, "/workspace/from-main.txt", 0, 1024);

    const readerChannel = await kernel.spawn();
    const reader = guest();
    reader.postMessage({ script: "pipeRead", endpoint: readerChannel.endpoint });
    const { writeEnd } = await next(reader, "pipe");
    const writer = guest();
    writer.postMessage({
      script: "pipeWrite",
      endpoint: (await kernel.thread(readerChannel.task)).endpoint,
      fd: writeEnd,
      text: "through a kernel pipe"
    });
    const [read, wrote] = await Promise.all([next(reader, "result"), next(writer, "result")]);

    const started = performance.now();
    let calls = 0;
    while (performance.now() - started < 200) {
      await main.getpid();
      calls += 1;
    }
    const mainMicrosPerCall = ((performance.now() - started) * 1000) / calls;
    Atomics.wait = realWait;
    const enosys = [...(await kernel.enosysCounts())];
    for (const worker of [fileWorker, reader, writer, kernelWorker]) worker.terminate();
    return {
      isolated: globalThis.crossOriginIsolated,
      file,
      fileTask: fileChannel.task,
      fromWorker: new TextDecoder().decode(fromWorker.buf),
      fromMain: new TextDecoder().decode(fromMain.buf),
      read: read.text,
      written: wrote.written,
      mainMicrosPerCall,
      blockingWaits,
      enosys
    };
  });

  assert.equal(result.isolated, true, "page is cross-origin isolated");
  assert.equal(result.file.text, "written by a worker", "worker wrote and read back a file in the wasm kernel");
  assert.equal(result.file.pid, result.fileTask, "worker's getpid is its kernel task");
  assert.equal(result.fromWorker, "written by a worker", "main thread reads the worker's file");
  assert.equal(result.fromMain, "written by the main thread", "main thread round trip");
  assert.equal(result.written, "through a kernel pipe".length);
  assert.equal(result.read, "through a kernel pipe", "two workers exchanged bytes through a kernel pipe and saw EOF");
  assert.equal(result.blockingWaits, 0, "main thread never called Atomics.wait");
  assert.deepEqual(result.enosys, []);
  console.log(
    `kernel-host browser smoke ok: wasm kernel in a worker, 2 client workers + main thread, main-thread getpid ${result.mainMicrosPerCall.toFixed(2)} µs/call`
  );
} finally {
  await browser.close();
  server.kill("SIGTERM");
}
