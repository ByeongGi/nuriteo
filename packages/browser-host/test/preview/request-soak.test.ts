/**
 * Thousands of requests to one guest `http.createServer` through the preview, as a dev server left
 * open for hours takes them. The server enables an async_hooks hook the way React's development
 * server build does: a record per resource from init, deleted on destroy. After every checkpoint,
 * with garbage collected in every worker, the server's worker heap and the kernel heap must stay
 * within a bound of the first checkpoint, and the hook's records must not pile up.
 *
 *   SOAK_REQUESTS=3000 node packages/browser-host/test/preview/request-soak.test.ts
 */
import assert from "node:assert/strict";
import net from "node:net";

import { check } from "../../../module-loader/test/report.ts";
import { openPreviewSession } from "./harness.ts";

const TARGET = Number(process.env["SOAK_REQUESTS"] ?? "3000");
const PER_ROUND = 250;
const PORT = 3000;
/** Server worker heap the soak may gain after the first checkpoint; the requests themselves keep nothing. */
const SERVER_HEAP_GROWTH = 1024 * 1024;
const KERNEL_HEAP_GROWTH = 256 * 1024;
/** Hook records still live at a checkpoint: those of the requests in flight and of what the server keeps open. */
const LIVE_RECORDS = 64;

const SERVER = `
const http = require('node:http');
const async_hooks = require('node:async_hooks');
const records = new Map();
async_hooks.createHook({
  init(asyncId, type) { records.set(asyncId, { type, stack: new Error().stack }); },
  destroy(asyncId) { records.delete(asyncId); }
}).enable();
let served = 0;
http.createServer((req, res) => {
  served += 1;
  if (req.url === '/records') return res.end(JSON.stringify({ served, live: records.size }));
  setTimeout(() => {
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><html><body><h1 id="t">served ' + served + '</h1></body></html>');
  }, 0);
}).listen(${PORT});
`;

type Message = { id?: number; result?: unknown; error?: { message: string } };
type HeapUsage = { usedSize: number };

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address !== null ? resolve(address.port) : reject(new Error("no port"))
      );
    });
  });

/** The browser's own CDP endpoint: every worker, nested ones included, can be collected and weighed. */
async function browserCdp(port: number) {
  const { webSocketDebuggerUrl } = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as {
    webSocketDebuggerUrl: string;
  };
  const socket = new WebSocket(webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  let next = 1;
  const waiting = new Map<number, (message: Message) => void>();
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data)) as Message;
    if (message.id !== undefined) waiting.get(message.id)?.(message);
  };
  const send = (method: string, params: object = {}, sessionId?: string): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = next++;
      waiting.set(id, (message) =>
        message.error === undefined ? resolve(message.result) : reject(new Error(`${method}: ${message.error.message}`))
      );
      socket.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }));
    });
  const sessions = new Map<string, string>();
  return {
    /** Collects garbage in every worker, then returns each one's used heap by target id. */
    async collectedWorkerHeaps(): Promise<Map<string, number>> {
      const { targetInfos } = (await send("Target.getTargets")) as {
        targetInfos: { targetId: string; type: string }[];
      };
      const heaps = new Map<string, number>();
      for (const target of targetInfos.filter((info) => info.type === "worker")) {
        let sessionId = sessions.get(target.targetId);
        if (sessionId === undefined) {
          sessionId = (
            (await send("Target.attachToTarget", { targetId: target.targetId, flatten: true })) as { sessionId: string }
          ).sessionId;
          sessions.set(target.targetId, sessionId);
        }
        await send("HeapProfiler.collectGarbage", {}, sessionId);
        heaps.set(target.targetId, ((await send("Runtime.getHeapUsage", {}, sessionId)) as HeapUsage).usedSize);
      }
      return heaps;
    },
    close: () => socket.close()
  };
}

const cdpPort = await freePort();
process.env["VK_CDP_PORT"] = String(cdpPort);
const session = await openPreviewSession();
const cdp = await browserCdp(cdpPort);
const { page } = session;
const MiB = (bytes: number): string => (bytes / 2 ** 20).toFixed(2);

try {
  await page.evaluate(([file, text]) => window.vk.write(file, text), ["/workspace/soak-server.js", SERVER] as const);
  const before = await cdp.collectedWorkerHeaps();
  await page.evaluate(() => window.vk.spawnNode(["/workspace/soak-server.js"], { log: "/tmp/soak-server.log" }));
  await page.evaluate((port) => window.preview.open(port), PORT);
  const frame = await session.frame(PORT);
  await frame.waitForSelector("#t", { timeout: 60_000 });
  const started = performance.now();
  let sent = 0;
  let first: { readonly server: number; readonly kernelHeap: number; readonly sent: number } | undefined;
  let serverTarget: string | undefined;
  let last = { server: 0, kernelHeap: 0, live: 0, served: 0 };
  while (sent < TARGET) {
    const count = Math.min(PER_ROUND, TARGET - sent);
    await frame.evaluate(async (n) => {
      for (let i = 0; i < n; i += 1) await (await fetch(`/page?${i}`)).text();
    }, count);
    sent += count;
    const { live, served } = await frame.evaluate(
      async () => (await (await fetch("/records")).json()) as { live: number; served: number }
    );
    const heaps = await cdp.collectedWorkerHeaps();
    // The server's worker: the one that came with it and holds the most.
    serverTarget ??= [...heaps].filter(([id]) => !before.has(id)).sort((a, b) => b[1] - a[1])[0]?.[0];
    assert.ok(serverTarget !== undefined && heaps.has(serverTarget), "the server's worker is still there");
    const server = heaps.get(serverTarget) ?? 0;
    const { kernelHeap } = await page.evaluate(() => window.vk.counters());
    first ??= { server, kernelHeap, sent };
    last = { server, kernelHeap, live, served };
    const at = `after ${sent} requests`;
    assert.ok(
      live <= LIVE_RECORDS,
      `${at}: the server's async_hooks records ${live} live resources; destroy must retire the rest`
    );
    assert.ok(
      server - first.server <= SERVER_HEAP_GROWTH,
      `${at}: the server's worker heap grew ${MiB(server - first.server)} MiB since the first checkpoint`
    );
    assert.ok(
      kernelHeap - first.kernelHeap <= KERNEL_HEAP_GROWTH,
      `${at}: the kernel heap grew ${kernelHeap - first.kernelHeap} bytes since the first checkpoint`
    );
  }
  assert.ok(first !== undefined);
  check(
    `${sent} requests through the preview to a guest http.createServer with an async_hooks hook in ${((performance.now() - started) / 1000).toFixed(1)} s: ` +
      `after collecting garbage the server's worker heap went ${MiB(first.server)} to ${MiB(last.server)} MiB and the kernel heap ${first.kernelHeap} to ${last.kernelHeap} bytes from request ${first.sent} on; ` +
      `${last.live} hook records live after ${last.served} served`
  );
} finally {
  cdp.close();
  await session.close();
}
