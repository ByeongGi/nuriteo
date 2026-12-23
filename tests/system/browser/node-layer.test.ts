// Chrome smoke for packages/node-layer: the page spawns `node` as a kernel process; Node's lib/
// boots in its process worker and runs CommonJS programs whose stdio are kernel pipes the page reads.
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
execFileSync(
  process.execPath,
  [new URL("../../../packages/node-layer/scripts/build-lib.ts", import.meta.url).pathname],
  { stdio: "inherit" }
);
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
    route.fulfill({
      body: fs.readFileSync(wasmPath),
      headers: { "Content-Type": "application/wasm", "Cross-Origin-Resource-Policy": "same-origin" }
    })
  );
  await page.route("**/node-native.wasm", (route) =>
    route.fulfill({
      body: fs.readFileSync(nativePath),
      headers: { "Content-Type": "application/wasm", "Cross-Origin-Resource-Policy": "same-origin" }
    })
  );
  await page.goto(baseUrl, { waitUntil: "load" });
  const result = await page.evaluate(async (runCount) => {
    const { KernelWorkerClient } = await import("/packages/browser-host/src/kernel/kernel-worker-client.ts");
    const { AsyncClient, attachChannel } = await import("/packages/protocol/src/kernel-channel/index.ts");
    const { asyncSys, waitStatus } = await import("/packages/protocol/src/sys/index.ts");
    const { SYSCALL_FLAGS } = await import("/packages/protocol/src/syscall-abi.ts");
    const { NODE_PATH } = await import("/packages/process-runtime/src/exec.ts");
    const { PROGRAM_PATHS } = await import("/packages/node-layer/test/programs.ts");
    const { open: O, at: AT } = SYSCALL_FLAGS;
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    const kernelWorker = new Worker("/packages/browser-host/src/kernel/kernel-worker.ts", { type: "module" });
    const kernel = new KernelWorkerClient({
      postMessage: (command) => kernelWorker.postMessage(command),
      onMessage: (listener) => kernelWorker.addEventListener("message", (event) => listener(event.data))
    });
    // Compiled once by the page and shared with every process worker.
    const native = await WebAssembly.compileStreaming(fetch("/packages/node-layer/native/node-native.wasm"));
    await kernel.boot(await WebAssembly.compileStreaming(fetch("/kernel_wasm.wasm")), {
      runner: {
        entry: new URL("/packages/node-layer/test/process-worker.ts", location.href).href,
        programs: [...PROGRAM_PATHS],
        shared: { native }
      }
    });
    const opened = await kernel.spawn();
    const main = asyncSys(new AsyncClient(attachChannel(opened.endpoint)));
    const reader = asyncSys(new AsyncClient(attachChannel((await kernel.thread(opened.task)).endpoint)));
    for (let fd = 0; fd < 3; fd += 1) await main.openat(AT.AT_FDCWD, "/dev/null", O.O_RDWR, 0);

    const write = async (path, text, mode = 0o644) => {
      const parts = path.split("/").filter(Boolean);
      for (let i = 1; i < parts.length; i += 1) {
        try {
          await main.mkdirat(AT.AT_FDCWD, `/${parts.slice(0, i).join("/")}`, 0o755);
        } catch {}
      }
      const fd = await main.openat(AT.AT_FDCWD, path, O.O_CREAT | O.O_WRONLY | O.O_TRUNC, mode);
      await main.write(fd, encoder.encode(text));
      await main.close(fd);
    };
    const readText = async (path) => {
      try {
        const fd = await main.openat(AT.AT_FDCWD, path, O.O_RDONLY, 0);
        let text = "";
        for (let part = await main.read(fd, 65536); part.byteLength > 0; part = await main.read(fd, 65536))
          text += decoder.decode(part.slice(), { stream: true });
        await main.close(fd);
        return text;
      } catch {
        return "";
      }
    };
    const drain = async (fd) => {
      let text = "";
      for (let part = await reader.read(fd, 65536); part.byteLength > 0; part = await reader.read(fd, 65536))
        text += decoder.decode(part.slice(), { stream: true });
      await main.close(fd);
      return text;
    };

    let runs = 0;
    const runGuest = async (argv) => {
      const [outRead, outWrite] = await main.pipe2(O.O_CLOEXEC);
      const [errRead, errWrite] = await main.pipe2(O.O_CLOEXEC);
      runs += 1;
      const report = `/tmp/report-${runs}.json`;
      const spawned = performance.timeOrigin + performance.now();
      const pid = await main.nuriteo_spawn(AT.AT_FDCWD, NODE_PATH, {
        argv: ["node", ...argv],
        envp: ["HOME=/home/user", "PATH=/usr/local/bin:/usr/bin:/bin", `NURITEO_NODE_LAYER_REPORT=${report}`],
        actions: [
          { kind: "dup2", from: outWrite, to: 1 },
          { kind: "dup2", from: errWrite, to: 2 },
          { kind: "chdir", path: "/workspace/chrome" }
        ]
      });
      await main.close(outWrite);
      await main.close(errWrite);
      const stdout = await drain(outRead);
      const stderr = await drain(errRead);
      const status = waitStatus((await reader.wait4(pid, 0)).wstatus);
      const reported = await readText(report);
      return { status, stdout, stderr, spawned, report: reported === "" ? undefined : JSON.parse(reported) };
    };

    await write(
      "/workspace/chrome/hello.js",
      "console.log(Date.now(), process.platform, process.arch, process.version, typeof require('os').cpus);"
    );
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
    await write(
      "/workspace/chrome/fail.js",
      "process.on('exit', (c) => console.log('exit', c)); setTimeout(() => { throw new Error('boom in chrome'); }, 1);"
    );

    const hello = [];
    for (let i = 0; i < runCount; i += 1) {
      const run = await runGuest(["/workspace/chrome/hello.js"]);
      const firstLine = Number(run.stdout.split(" ")[0]);
      hello.push({
        ...run,
        firstLineMs: firstLine - run.spawned,
        libLoadMs: run.report?.timings.libLoadMs,
        bootMs: run.report?.timings.bootMs
      });
    }
    const work = await runGuest(["/workspace/chrome/work.js"]);
    const fail = await runGuest(["/workspace/chrome/fail.js"]);
    await write(
      "/workspace/chrome/parent.js",
      `const { spawn, execSync } = require('child_process');
       const child = spawn(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)']);
       let out = '';
       child.stdout.on('data', (d) => (out += d));
       child.on('close', (code, signal) => console.log(JSON.stringify(out), code, signal, String(execSync('echo via sh | cat && ./tool.js')).trim()));
       child.stdin.end('through a pipe');`
    );
    await write(
      "/workspace/chrome/zlib.js",
      `const zlib = require('zlib');
       const input = Buffer.from('chrome zlib '.repeat(5000));
       const gz = zlib.gzipSync(input, { level: 9 }); gz[9] = 3;
       zlib.gunzip(gz, (error, back) => console.log(error, back.equals(input), gz.length, zlib.crc32(gz).toString(16), zlib.brotliCompressSync(input).length, zlib.zstdCompressSync(input).length));`
    );
    const zlibRun = await runGuest(["/workspace/chrome/zlib.js"]);
    await write("/workspace/chrome/tool.js", "#!/usr/bin/env node\nconsole.log('and a #! script');\n", 0o755);
    const parent = await runGuest(["/workspace/chrome/parent.js"]);
    await write(
      "/workspace/chrome/http-server.js",
      `const fs = require('fs'); const http = require('http');
       const server = http.createServer((req, res) => {
         if (req.url === '/big') return res.end(Buffer.alloc(256 * 1024, 'b'));
         if (req.url === '/close') { res.end('bye'); return server.close(() => console.log('server closed')); }
         let body = ''; req.on('data', (d) => (body += d)).on('end', () => res.end(req.method + ' ' + req.url + ' ' + body.length));
       });
       server.on('upgrade', (req, socket) => { socket.write('HTTP/1.1 101 Switching Protocols\\r\\nConnection: Upgrade\\r\\nUpgrade: raw\\r\\n\\r\\n'); socket.on('data', (d) => socket.end(String(d).toUpperCase())); });
       server.listen(0, '127.0.0.1', () => { fs.writeFileSync('port.tmp', String(server.address().port)); fs.renameSync('port.tmp', 'port'); });`
    );
    await write(
      "/workspace/chrome/http-client.js",
      `const fs = require('fs'); const http = require('http');
       const wait = () => (fs.existsSync('port') ? start(Number(fs.readFileSync('port', 'utf8'))) : setTimeout(wait, 5));
       const get = (port, options, body) => new Promise((resolve) => { const req = http.request({ host: '127.0.0.1', port, ...options }, (res) => { let n = 0; let text = ''; res.on('data', (d) => { n += d.length; if (n < 100) text += d; }).on('end', () => resolve(res.statusCode + ':' + (n > 100 ? n : text) + ':' + (req.reusedSocket ? 'reused' : 'new'))); }); req.end(body); });
       async function start(port) {
         const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
         const out = [await get(port, { path: '/a', agent }), await get(port, { path: '/big', agent }), await get(port, { path: '/p', method: 'POST', agent }, 'x'.repeat(100000))];
         agent.destroy();
         const raw = await new Promise((resolve) => http.request({ host: '127.0.0.1', port, headers: { connection: 'Upgrade', upgrade: 'raw' } }).on('upgrade', (res, socket) => { let t = ''; socket.on('data', (d) => (t += d)).on('end', () => resolve(res.statusCode + ' ' + t)); socket.write('ping'); }).end());
         out.push(raw, await get(port, { path: '/close' }));
         console.log(out.join(' | '));
       }
       wait();`
    );
    try {
      await main.unlinkat(AT.AT_FDCWD, "/workspace/chrome/port", 0);
    } catch {}
    const [httpServer, httpClient] = await Promise.all([
      runGuest(["/workspace/chrome/http-server.js"]),
      runGuest(["/workspace/chrome/http-client.js"])
    ]);
    await write(
      "/workspace/chrome/h2.js",
      `const http2 = require('http2');
       const server = http2.createServer((req, res) => { let n = 0; req.on('data', (d) => (n += d.length)).on('end', () => res.end(req.method + ' ' + req.url + ' ' + n)); });
       server.listen(0, '127.0.0.1', () => {
         const client = http2.connect('http://127.0.0.1:' + server.address().port);
         const req = client.request({ ':path': '/h2', ':method': 'POST' });
         let body = ''; req.setEncoding('utf8').on('data', (d) => (body += d)).on('end', () => { console.log(client.alpnProtocol, body); client.close(); server.close(); });
         req.end(Buffer.alloc(300000, 'x'));
       });`
    );
    const h2 = await runGuest(["/workspace/chrome/h2.js"]);
    const processes = await kernel.processes();
    kernelWorker.terminate();
    return {
      isolated: globalThis.crossOriginIsolated,
      hello: hello.map(({ status, stdout, stderr, firstLineMs, libLoadMs, bootMs }) => ({
        status,
        stdout: stdout.split(" ").slice(1).join(" "),
        stderr,
        firstLineMs,
        libLoadMs,
        bootMs
      })),
      work: { status: work.status, stdout: work.stdout, stderr: work.stderr },
      fail: { status: fail.status, stdout: fail.stdout, stderr: fail.stderr },
      parent: { status: parent.status, stdout: parent.stdout, stderr: parent.stderr },
      zlib: { status: zlibRun.status, stdout: zlibRun.stdout, stderr: zlibRun.stderr },
      httpServer: { status: httpServer.status, stdout: httpServer.stdout, stderr: httpServer.stderr },
      httpClient: { status: httpClient.status, stdout: httpClient.stdout, stderr: httpClient.stderr },
      h2: { status: h2.status, stdout: h2.stdout, stderr: h2.stderr },
      processes
    };
  }, runs);

  assert.equal(result.isolated, true, "page is cross-origin isolated");
  for (const run of result.hello) {
    assert.deepEqual(run.status, { kind: "exited", code: 0 }, `hello exits 0: ${run.stderr}`);
    assert.equal(run.stdout, "linux wasm32 v26.15.1 function\n", "identity per design 5.1");
  }
  assert.deepEqual(result.work.status, { kind: "exited", code: 0 }, `work exits 0: ${result.work.stderr}`);
  // A main-module setTimeout(1) against setImmediate is a race in Node too, so the two are sorted.
  assert.equal(
    result.work.stdout,
    "undefined 400000 ABC deep,in.txt tick,promise immediate,timeout\nexit 0\n",
    "fs, streams, timers in Chrome"
  );
  assert.deepEqual(result.fail.status, { kind: "exited", code: 1 }, "uncaught exception exits 1");
  assert.equal(result.fail.stdout, "exit 1\n");
  assert.match(result.fail.stderr, /Error: boom in chrome[\s\S]*Node\.js v26\.15\.1/);
  assert.deepEqual(result.zlib.status, { kind: "exited", code: 0 }, `zlib exits 0: ${result.zlib.stderr}`);
  assert.equal(
    result.zlib.stdout,
    "null true 167 4033d52d 26 30\n",
    "gzip, gunzip, brotli, and zstd through node-native.wasm in Chrome"
  );
  assert.deepEqual(result.parent.status, { kind: "exited", code: 0 }, `parent exits 0: ${result.parent.stderr}`);
  assert.equal(
    result.parent.stdout,
    '"through a pipe" 0 null via sh\nand a #! script\n',
    "parent Node spawned child Node through a pipe, then sh | cat and a #!/usr/bin/env node script"
  );
  assert.deepEqual(
    result.httpServer.status,
    { kind: "exited", code: 0 },
    `http server exits 0: ${result.httpServer.stderr}`
  );
  assert.equal(result.httpServer.stdout, "server closed\n");
  assert.deepEqual(
    result.httpClient.status,
    { kind: "exited", code: 0 },
    `http client exits 0: ${result.httpClient.stderr}`
  );
  assert.equal(
    result.httpClient.stdout,
    "200:GET /a 0:new | 200:262144:reused | 200:POST /p 100000:reused | 101 PING | 200:bye:new\n",
    "an http server in one guest and a client in another: keep-alive, a 256 KiB body, a POST, and an upgrade to a raw socket"
  );
  assert.deepEqual(result.h2.status, { kind: "exited", code: 0 }, `http2 exits 0: ${result.h2.stderr}`);
  assert.equal(
    result.h2.stdout,
    "h2c POST /h2 300000\n",
    "an HTTP/2 server and client through nghttp2 in node-native.wasm in Chrome, a 300 KB body past the flow control window"
  );
  assert.deepEqual(
    result.processes.processes.map((process) => process.runner),
    [false],
    "only the page's own process is left"
  );
  assert.equal(result.processes.runners, 0, "every process worker was terminated");
  const sorted = (values: number[]): number[] => [...values].sort((a, b) => a - b);
  const median = (values: number[]): number => values[Math.floor(values.length / 2)] ?? Number.NaN;
  const range = (values: number[]): string =>
    `median ${median(values).toFixed(1)} ms (${values[0]?.toFixed(1)}-${values.at(-1)?.toFixed(1)})`;
  const firstLine = sorted(result.hello.map((run) => run.firstLineMs));
  const boot = sorted(result.hello.map((run) => Number(run.bootMs)));
  const lib = sorted(result.hello.map((run) => Number(run.libLoadMs)));
  console.log(
    `node-layer chrome smoke ok: ${result.hello.length} cold spawns of node, nuriteo_spawn to first user line ${range(firstLine)}, ` +
      `lib fetch+parse ${range(lib)}, bootstrap ${range(boot)}`
  );
} finally {
  await browser.close();
  server.kill("SIGTERM");
}
