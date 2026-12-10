// Chrome smoke for packages/node-layer: Node's lib/ boots in a module worker against the wasm
// kernel and runs CommonJS programs whose stdio are kernel pipes the page reads.
import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";

const chromePath = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
if (!fs.existsSync(chromePath)) throw new Error(`Chrome not found at ${chromePath}`);
const wasmPath = new URL("../../../target/wasm32-unknown-unknown/release/kernel_wasm.wasm", import.meta.url);
const nativePath = new URL("../../../packages/node-layer/native/node-native.wasm", import.meta.url);
if (!fs.existsSync(wasmPath)) throw new Error(`${wasmPath.pathname} is missing; run pnpm build:kernel-wasm`);
execFileSync(process.execPath, [new URL("../../../packages/node-layer/scripts/build-lib.ts", import.meta.url).pathname], { stdio: "inherit" });
const runs = Number(process.env["NODE_LAYER_CHROME_RUNS"] ?? 5);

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
    route.fulfill({ body: fs.readFileSync(wasmPath), headers: { "Content-Type": "application/wasm", "Cross-Origin-Resource-Policy": "same-origin" } })
  );
  await page.route("**/node-native.wasm", (route) =>
    route.fulfill({ body: fs.readFileSync(nativePath), headers: { "Content-Type": "application/wasm", "Cross-Origin-Resource-Policy": "same-origin" } })
  );
  // A process worker evaluates guest JavaScript, so its CSP must allow eval; the page's does not.
  await page.route("**/packages/node-layer/src/browser-worker.ts", async (route) => {
    const response = await route.fetch();
    route.fulfill({
      response,
      headers: { ...response.headers(), "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'self'" }
    });
  });
  await page.goto(baseUrl, { waitUntil: "load" });
  const result = await page.evaluate(async (runCount) => {
    const { KernelWorkerClient } = await import("/packages/browser-host/src/kernel/kernel-worker-client.ts");
    const { AsyncClient, attachChannel } = await import("/packages/protocol/src/kernel-channel/index.ts");
    const { asyncSys } = await import("/packages/protocol/src/sys/index.ts");
    const { SYSCALL_FLAGS } = await import("/packages/protocol/src/syscall-abi.ts");
    const { open: O, at: AT } = SYSCALL_FLAGS;
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    const kernelWorker = new Worker("/packages/browser-host/src/kernel/kernel-worker.ts", { type: "module" });
    const kernel = new KernelWorkerClient({
      postMessage: (command) => kernelWorker.postMessage(command),
      onMessage: (listener) => kernelWorker.addEventListener("message", (event) => listener(event.data))
    });
    await kernel.boot(await WebAssembly.compileStreaming(fetch("/kernel_wasm.wasm")));
    const native = await WebAssembly.compileStreaming(fetch("/packages/node-layer/native/node-native.wasm"));
    const main = asyncSys(new AsyncClient(attachChannel((await kernel.spawn()).endpoint)));
    const mainPid = await main.getpid();

    const write = async (path, text) => {
      const parts = path.split("/").filter(Boolean);
      for (let i = 1; i < parts.length; i += 1) {
        try {
          await main.mkdirat(AT.AT_FDCWD, `/${parts.slice(0, i).join("/")}`, 0o755);
        } catch {}
      }
      const fd = await main.openat(AT.AT_FDCWD, path, O.O_CREAT | O.O_WRONLY | O.O_TRUNC, 0o644);
      await main.write(fd, encoder.encode(text));
      await main.close(fd);
    };
    const drain = async (fd) => {
      let text = "";
      for (let part = await main.read(fd, 65536); part.byteLength > 0; part = await main.read(fd, 65536)) text += decoder.decode(part, { stream: true });
      await main.close(fd);
      return text;
    };

    const runGuest = async (script) => {
      const [inRead, inWrite] = await main.pipe2(0);
      const [outRead, outWrite] = await main.pipe2(0);
      const [errRead, errWrite] = await main.pipe2(0);
      const opened = await kernel.spawn();
      const created = performance.timeOrigin + performance.now();
      const worker = new Worker("/packages/node-layer/src/browser-worker.ts", { type: "module" });
      const events = [];
      const exited = new Promise((resolve) =>
        worker.addEventListener("message", (event) => {
          events.push(event.data);
          if (event.data.kind === "exit") resolve(event.data.code);
        })
      );
      const started = new Promise((resolve) => worker.addEventListener("message", (event) => (event.data.kind === "started" || event.data.kind === "exit") && resolve()));
      worker.postMessage({
        kind: "start",
        endpoint: opened.endpoint,
        argv: ["/usr/local/bin/node", script],
        env: { HOME: "/home/user", PATH: "/usr/bin:/bin" },
        cwd: "/workspace/chrome",
        stdio: [`/proc/${mainPid}/fd/${inRead}`, `/proc/${mainPid}/fd/${outWrite}`, `/proc/${mainPid}/fd/${errWrite}`],
        libUrl: "/packages/node-layer/dist/node-lib.json",
        native
      });
      await started;
      for (const fd of [inRead, outWrite, errWrite, inWrite]) await main.close(fd);
      const [stdout, stderr, code] = await Promise.all([drain(outRead), drain(errRead), exited]);
      worker.terminate();
      await kernel.release(opened.task);
      return { code, stdout, stderr, created, events };
    };

    await write("/workspace/chrome/hello.js", "console.log(Date.now(), process.platform, process.arch, process.version, typeof require('os').cpus);");
    await write(
      "/workspace/chrome/work.js",
      `const fs = require('fs'); const path = require('path'); const { pipeline, Transform } = require('stream');
       fs.mkdirSync('out/deep', { recursive: true });
       fs.writeFileSync('out/in.txt', 'abc\\n'.repeat(100000));
       const order = [];
       setTimeout(() => order.push('timeout'), 1); setImmediate(() => order.push('immediate')); process.nextTick(() => order.push('tick')); Promise.resolve().then(() => order.push('promise'));
       pipeline(fs.createReadStream('out/in.txt'), new Transform({ transform(c, e, cb) { cb(null, c.toString().toUpperCase()); } }), fs.createWriteStream('out/deep/up.txt'), (err) => {
         setTimeout(() => console.log(err, fs.statSync('out/deep/up.txt').size, fs.readFileSync('out/deep/up.txt', 'utf8').slice(0, 3), fs.readdirSync('out').join(','), order.slice(0, 2).join(','), order.slice(2).sort().join(',')), 5);
       });
       process.on('exit', (c) => console.log('exit', c));`
    );
    await write(
      "/workspace/chrome/zlib.js",
      `const zlib = require('zlib');
       const input = Buffer.from('chrome zlib '.repeat(5000));
       const gz = zlib.gzipSync(input, { level: 9 }); gz[9] = 3;
       zlib.gunzip(gz, (error, back) => console.log(error, back.equals(input), gz.length, zlib.crc32(gz).toString(16), zlib.brotliCompressSync(input).length, zlib.zstdCompressSync(input).length));`
    );
    await write(
      "/workspace/chrome/hash.js",
      `const crypto = require('crypto');
       const input = Buffer.from('chrome hash '.repeat(5000));
       console.log(crypto.createHash('sha256').update(input).digest('hex'), crypto.createHmac('sha512', 'key').update(input).digest('base64').slice(0, 24), crypto.randomUUID().length, crypto.randomBytes(4).length, typeof globalThis.crypto.getRandomValues);`
    );
    await write("/workspace/chrome/fail.js", "process.on('exit', (c) => console.log('exit', c)); setTimeout(() => { throw new Error('boom in chrome'); }, 1);");

    const hello = [];
    for (let i = 0; i < runCount; i += 1) {
      const run = await runGuest("/workspace/chrome/hello.js");
      const firstLine = Number(run.stdout.split(" ")[0]);
      const boot = run.events.find((event) => event.kind === "bootstrapped");
      const loaded = run.events.find((event) => event.kind === "loaded");
      hello.push({ ...run, firstLineMs: firstLine - run.created, workerLoadMs: loaded.at - run.created, libLoadMs: boot?.libLoadMs, bootMs: boot?.bootMs, mainMs: firstLine - boot.at });
    }
    const work = await runGuest("/workspace/chrome/work.js");
    const fail = await runGuest("/workspace/chrome/fail.js");
    const zlibRun = await runGuest("/workspace/chrome/zlib.js");
    const hashRun = await runGuest("/workspace/chrome/hash.js");
    kernelWorker.terminate();
    return {
      isolated: globalThis.crossOriginIsolated,
      hello: hello.map(({ code, stdout, stderr, firstLineMs, workerLoadMs, libLoadMs, bootMs, mainMs }) => ({ code, stdout: stdout.split(" ").slice(1).join(" "), stderr, firstLineMs, workerLoadMs, libLoadMs, bootMs, mainMs })),
      work: { code: work.code, stdout: work.stdout, stderr: work.stderr },
      fail: { code: fail.code, stdout: fail.stdout, stderr: fail.stderr },
      zlib: { code: zlibRun.code, stdout: zlibRun.stdout, stderr: zlibRun.stderr },
      hash: { code: hashRun.code, stdout: hashRun.stdout, stderr: hashRun.stderr }
    };
  }, runs);

  assert.equal(result.isolated, true, "page is cross-origin isolated");
  for (const run of result.hello) {
    assert.equal(run.code, 0, `hello exits 0: ${run.stderr}`);
    assert.equal(run.stdout, "linux wasm32 v24.17.0 function\n", "identity per design 5.1");
  }
  assert.equal(result.work.code, 0, `work exits 0: ${result.work.stderr}`);
  // A main-module setTimeout(1) against setImmediate is a race in Node too, so the two are sorted.
  assert.equal(result.work.stdout, "undefined 400000 ABC deep,in.txt tick,promise immediate,timeout\nexit 0\n", "fs, streams, timers in Chrome");
  assert.equal(result.fail.code, 1, "uncaught exception exits 1");
  assert.equal(result.fail.stdout, "exit 1\n");
  assert.match(result.fail.stderr, /Error: boom in chrome[\s\S]*Node\.js v24\.17\.0/);
  // Host Node v24.17.0 prints these lines for the same programs.
  assert.equal(result.zlib.code, 0, `zlib exits 0: ${result.zlib.stderr}`);
  assert.equal(result.zlib.stdout, "null true 167 4033d52d 26 30\n", "gzip, gunzip, brotli, and zstd through node-native.wasm in Chrome");
  assert.equal(result.hash.code, 0, `hash exits 0: ${result.hash.stderr}`);
  assert.equal(
    result.hash.stdout,
    "de35bc93ae33b14acf75afa413c00237b8541417425ceff74786d89260b13f6d qpD1BEnZsHBfp5wbsvnZcU18 36 4 function\n",
    "sha256, HMAC-SHA512, and the kernel's getrandom in Chrome"
  );
  const sorted = (values: number[]): number[] => [...values].sort((a, b) => a - b);
  const firstLine = sorted(result.hello.map((run) => run.firstLineMs));
  const boot = sorted(result.hello.map((run) => Number(run.bootMs)));
  const lib = sorted(result.hello.map((run) => Number(run.libLoadMs)));
  const median = (values: number[]): number => values[Math.floor(values.length / 2)] ?? Number.NaN;
  const workerLoad = sorted(result.hello.map((run) => Number(run.workerLoadMs)));
  const mainPhase = sorted(result.hello.map((run) => Number(run.mainMs)));
  console.log(
    `node-layer chrome smoke ok: ${result.hello.length} cold boots, worker creation to first user line median ${median(firstLine).toFixed(1)} ms (${firstLine[0]?.toFixed(1)}-${firstLine.at(-1)?.toFixed(1)}), ` +
      `worker start and module graph median ${median(workerLoad).toFixed(1)} ms (${workerLoad[0]?.toFixed(1)}-${workerLoad.at(-1)?.toFixed(1)}), ` +
      `lib fetch+parse median ${median(lib).toFixed(1)} ms, bootstrap median ${median(boot).toFixed(1)} ms (${boot[0]?.toFixed(1)}-${boot.at(-1)?.toFixed(1)}), ` +
      `pre-execution and main module to first line median ${median(mainPhase).toFixed(1)} ms (${mainPhase[0]?.toFixed(1)}-${mainPhase.at(-1)?.toFixed(1)})`
  );
} finally {
  await browser.close();
  server.kill("SIGTERM");
}
