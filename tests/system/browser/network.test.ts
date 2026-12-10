import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";

const chromePath = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
if (!fs.existsSync(chromePath)) throw new Error(`Chrome not found at ${chromePath}`);
const wasmPath = new URL("../../../target/wasm32-unknown-unknown/release/kernel_wasm.wasm", import.meta.url);
if (!fs.existsSync(wasmPath)) throw new Error(`${wasmPath.pathname} is missing; run pnpm build:kernel-wasm`);
const MiB = 1 << 20;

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
  page.on("pageerror", (error) => console.error("page error:", error));
  if (process.env["TRACE"] === "1") page.on("console", (message) => console.log("page:", message.text()));
  await page.route("**/kernel_wasm.wasm", (route) =>
    route.fulfill({ body: fs.readFileSync(wasmPath), headers: { "Content-Type": "application/wasm", "Cross-Origin-Resource-Policy": "same-origin" } })
  );
  await page.goto(baseUrl, { waitUntil: "load" });
  const result = await page.evaluate(
    async ({ bytes }) => {
      const { KernelWorkerClient } = await import("/packages/browser-host/src/kernel/kernel-worker-client.ts");
      const { installPrograms } = await import("/packages/browser-host/src/kernel/install-programs.ts");
      const { AsyncClient, attachChannel } = await import("/packages/protocol/src/kernel-channel/index.ts");
      const { asyncSys } = await import("/packages/protocol/src/sys/index.ts");
      const { SYSCALL_FLAGS } = await import("/packages/protocol/src/syscall-abi.ts");
      const { BIN } = await import("/packages/process-runtime/test/programs.ts");
      const { NET_PROGRAMS } = await import("/packages/process-runtime/test/net-programs.ts");
      const { open: O, at: AT, inotify: IN } = SYSCALL_FLAGS;
      const decoder = new TextDecoder();

      const kernelWorker = new Worker("/packages/browser-host/src/kernel/kernel-worker.ts", { type: "module" });
      const client = new KernelWorkerClient({
        postMessage: (command) => kernelWorker.postMessage(command),
        onMessage: (listener) => kernelWorker.addEventListener("message", (event) => listener(event.data))
      });
      await client.boot(await WebAssembly.compileStreaming(fetch("/kernel_wasm.wasm")), {
        runner: { entry: new URL("/packages/process-runtime/test/net-worker.ts", location.href).href, programs: [...NET_PROGRAMS.keys()] }
      });
      const ports = [];
      client.onPortEvent((event) => ports.push(event));
      const opened = await client.spawn();
      const shell = asyncSys(new AsyncClient(attachChannel(opened.endpoint)));
      const channel = async () => asyncSys(new AsyncClient(attachChannel((await client.thread(opened.task)).endpoint)));
      const reader = await channel();
      for (let fd = 0; fd < 3; fd += 1) await shell.openat(AT.AT_FDCWD, "/dev/null", O.O_RDWR, 0);
      await installPrograms(shell, NET_PROGRAMS.keys());

      const run = async (argv) => {
        const [outRead, outWrite] = await shell.pipe2(O.O_CLOEXEC);
        const pid = await shell.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/${argv[0]}`, { argv, actions: [{ kind: "dup2", from: outWrite, to: 1 }] });
        await shell.close(outWrite);
        const lines = await channel();
        let buffered = "";
        const next = async () => {
          while (!buffered.includes("\n")) {
            const chunk = await lines.read(outRead, 4096);
            if (chunk.byteLength === 0) throw new Error(`pid ${pid} ended its output early: ${buffered}`);
            buffered += decoder.decode(chunk);
          }
          const at = buffered.indexOf("\n");
          const found = buffered.slice(0, at);
          buffered = buffered.slice(at + 1);
          return JSON.parse(found);
        };
        return { pid, next };
      };

      const echo = await run(["tcp-echo", "127.0.0.1"]);
      const { listening } = await echo.next();
      const peer = await run(["tcp-client", "127.0.0.1", String(listening.port), String(bytes)]);
      const tcp = await peer.next();
      const echoed = await echo.next();
      await reader.wait4(echo.pid, 0);
      await reader.wait4(peer.pid, 0);

      await shell.mkdirat(AT.AT_FDCWD, "/tmp/watched", 0o755);
      const hostEvents = [];
      const stop = await client.watch("/tmp/watched", IN.IN_CREATE | IN.IN_MODIFY | IN.IN_MOVED_FROM | IN.IN_MOVED_TO | IN.IN_DELETE, (event) =>
        hostEvents.push([event.mask, event.name])
      );
      const watcher = await run(["inotify-watch", "/tmp/watched", "6"]);
      await watcher.next();
      const fd = await shell.openat(AT.AT_FDCWD, "/tmp/watched/a.txt", O.O_CREAT | O.O_WRONLY | O.O_CLOEXEC, 0o644);
      await shell.write(fd, new TextEncoder().encode("edited"));
      await shell.close(fd);
      await shell.renameat2(AT.AT_FDCWD, "/tmp/watched/a.txt", AT.AT_FDCWD, "/tmp/watched/b.txt", 0);
      await shell.unlinkat(AT.AT_FDCWD, "/tmp/watched/b.txt", 0);
      const guest = (await watcher.next()).events.map((event) => [event.mask, event.name]);
      await reader.wait4(watcher.pid, 0);
      for (let tries = 0; hostEvents.length < 5 && tries < 200; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      await stop();
      kernelWorker.terminate();
      return { isolated: globalThis.crossOriginIsolated, tcp, echoed, ports, guest, hostEvents, listening };
    },
    { bytes: MiB }
  );

  assert.equal(result.isolated, true);
  assert.equal(result.tcp.connectErrno, 115, "EINPROGRESS");
  assert.equal(result.tcp.soError, 0);
  assert.equal(result.tcp.received, MiB);
  assert.equal(result.tcp.intact, true, "1 MiB echoed intact between two process workers");
  assert.equal(result.tcp.eof, true);
  assert.equal(result.echoed.echoed, MiB);
  assert.deepEqual(
    result.ports.map((event) => [event.addr.port === result.listening.port, event.listening]),
    [
      [true, true],
      [true, false]
    ],
    "the listener's port event crossed the kernel worker on start and stop"
  );
  const { IN_CREATE, IN_MODIFY, IN_CLOSE_WRITE, IN_MOVED_FROM, IN_MOVED_TO, IN_DELETE } = { IN_CREATE: 256, IN_MODIFY: 2, IN_CLOSE_WRITE: 8, IN_MOVED_FROM: 64, IN_MOVED_TO: 128, IN_DELETE: 512 };
  assert.deepEqual(result.guest, [
    [IN_CREATE, "a.txt"],
    [IN_MODIFY, "a.txt"],
    [IN_CLOSE_WRITE, "a.txt"],
    [IN_MOVED_FROM, "a.txt"],
    [IN_MOVED_TO, "b.txt"],
    [IN_DELETE, "b.txt"]
  ]);
  assert.deepEqual(result.hostEvents, [
    [IN_CREATE, "a.txt"],
    [IN_MODIFY, "a.txt"],
    [IN_MOVED_FROM, "a.txt"],
    [IN_MOVED_TO, "b.txt"],
    [IN_DELETE, "b.txt"]
  ]);
  console.log(`network browser smoke ok: 1 MiB TCP echo over loopback, port events, inotify in a guest and through client.watch (${result.tcp.stalls} write stalls)`);
} finally {
  await browser.close();
  server.kill("SIGTERM");
}
