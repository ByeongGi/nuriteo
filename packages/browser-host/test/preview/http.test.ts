/**
 * The preview in Chrome against a guest `http.createServer`: an iframe on the port's preview
 * origin renders the guest's page, and fetches from inside it reach the guest through the
 * preview service worker and the kernel. Results are compared with a guest Node client asking
 * the same server directly.
 */
import assert from "node:assert/strict";
import type { Frame } from "@playwright/test";

import { stopServiceWorkers } from "../../../module-loader/test/browser/harness.ts";
import { check } from "../../../module-loader/test/report.ts";
import { openPreviewSession } from "./harness.ts";

const PORT = 3000;
const LATE = 3999;
const TEN_MB = 10 * 1024 * 1024;

const SERVER = `
const http = require('node:http');
const crypto = require('node:crypto');
const port = Number(process.argv[2]);
const state = { connections: 0, aborted: 0 };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/') {
    res.setHeader('content-type', 'text/html');
    return res.end('<!doctype html><html><head><title>guest</title></head><body><h1 id="t">hello from port ' + port + '</h1></body></html>');
  }
  if (url.pathname === '/echo') {
    const hash = crypto.createHash('sha256');
    let length = 0;
    req.on('data', (data) => { length += data.length; hash.update(data); });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.setHeader('x-guest', 'yes');
      res.end(JSON.stringify({ method: req.method, host: req.headers.host, origin: req.headers.origin ?? null, te: req.headers['transfer-encoding'] ?? null, x: req.headers['x-test'] ?? null, length, sha256: hash.digest('hex') }));
    });
    return;
  }
  if (url.pathname === '/big') {
    const total = Number(url.searchParams.get('n'));
    const chunk = Buffer.alloc(65536);
    let sent = 0;
    res.setHeader('content-type', 'application/octet-stream');
    if (url.searchParams.has('length')) res.setHeader('content-length', total);
    const pump = () => {
      while (sent < total) {
        const n = Math.min(chunk.length, total - sent);
        for (let i = 0; i < n; i++) chunk[i] = (sent + i) % 251;
        sent += n;
        if (!res.write(n === chunk.length ? chunk : chunk.subarray(0, n))) return res.once('drain', pump);
      }
      res.end();
    };
    return pump();
  }
  if (url.pathname === '/trickle') { res.write('first;'); setTimeout(() => res.end('second'), 1000); return; }
  if (url.pathname === '/hang') { res.write('started'); req.on('close', () => { if (!res.writableEnded) state.aborted += 1; }); return; }
  if (url.pathname === '/redirect') { res.statusCode = 302; res.setHeader('location', 'http://localhost:' + port + '/echo'); return res.end(); }
  if (url.pathname === '/empty') { res.statusCode = 204; return res.end(); }
  if (url.pathname === '/state') return res.end(JSON.stringify(state));
  res.statusCode = 404;
  res.end('no ' + url.pathname);
});
server.on('connection', () => { state.connections += 1; });
server.listen(port);
`;

/** The same requests from a guest Node client, straight to the server: status, chosen headers, body digest. */
const CLIENT = `
const http = require('node:http');
const crypto = require('node:crypto');
const get = (path) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: ${PORT}, path }, (res) => {
  const hash = crypto.createHash('sha256');
  let length = 0;
  res.on('data', (d) => { length += d.length; hash.update(d); }).on('end', () => resolve({ path, status: res.statusCode, type: res.headers['content-type'] ?? null, guest: res.headers['x-guest'] ?? null, length, sha256: hash.digest('hex') }));
}).on('error', reject));
Promise.all(${JSON.stringify(["/", "/big?n=1048577&length", "/big?n=300000", "/nope"])}.map(get)).then((all) => console.log(JSON.stringify(all)));
`;

type Digest = { path: string; status: number; type: string | null; guest: string | null; length: number; sha256: string };

/** The same requests through the preview, from inside the frame. */
function previewDigests(frame: Frame, paths: readonly string[]): Promise<Digest[]> {
  return frame.evaluate(async (list) => {
    const hex = (buffer: ArrayBuffer) => [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    return Promise.all(
      list.map(async (path) => {
        const response = await fetch(path);
        const body = await response.arrayBuffer();
        return { path, status: response.status, type: response.headers.get("content-type"), guest: response.headers.get("x-guest"), length: body.byteLength, sha256: hex(await crypto.subtle.digest("SHA-256", body)) };
      })
    );
  }, paths);
}

const session = await openPreviewSession();
const { page } = session;
const start = (port: number) => page.evaluate((p) => window.vk.spawnNode(["/workspace/http-server.js", String(p)], { log: `/tmp/http-${p}.log` }), port);
const state = (frame: Frame) => frame.evaluate(async () => (await (await fetch("/state")).json()) as { connections: number; aborted: number });
try {
  await page.evaluate(([file, text]) => window.vk.write(file, text), ["/workspace/http-server.js", SERVER] as const);
  await page.evaluate(([file, text]) => window.vk.write(file, text), ["/workspace/client.js", CLIENT] as const);
  let server = await start(PORT);
  await page.evaluate((port) => window.preview.open(port), PORT);
  const frame = await session.frame(PORT);
  await frame.waitForSelector("#t", { timeout: 60_000 });
  assert.equal(await frame.textContent("#t"), `hello from port ${PORT}`);
  assert.equal(await frame.evaluate(() => typeof Reflect.get(globalThis, "WebSocket")), "function");
  check("an iframe on the preview origin renders the guest's page");

  const methods = await frame.evaluate(async () =>
    Promise.all(["GET", "POST", "PUT", "DELETE", "PATCH"].map(async (method) => ((await (await fetch("/echo", { method, headers: { "x-test": method } })).json()) as { method: string; x: string }).method))
  );
  assert.deepEqual(methods, ["GET", "POST", "PUT", "DELETE", "PATCH"]);
  const seen = await frame.evaluate(async () => (await (await fetch("/echo", { method: "POST", headers: { "x-test": "kept" }, body: "x" })).json()) as Record<string, unknown>);
  assert.deepEqual([seen["host"], seen["origin"], seen["x"]], [`localhost:${PORT}`, `http://localhost:${PORT}`, "kept"], "the guest sees Host and Origin as localhost:<port> and the page's own headers");
  check("methods and headers reach the guest; Host and Origin read localhost:<port>");

  const upload = await frame.evaluate(async (size) => {
    const bytes = new Uint8Array(size).map((_value, index) => (index * 7) % 256);
    const expected = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const sized = (await (await fetch("/echo", { method: "POST", body: bytes })).json()) as { length: number; sha256: string };
    let streamed: { length: number; sha256: string; te: string | null } | string;
    try {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let at = 0; at < size; at += 1 << 20) controller.enqueue(bytes.slice(at, at + (1 << 20)));
          controller.close();
        }
      });
      streamed = (await (await fetch("/echo", { method: "POST", body, duplex: "half" } as RequestInit)).json()) as { length: number; sha256: string; te: string | null };
    } catch (error) {
      streamed = String(error);
    }
    return { expected, sized, streamed };
  }, TEN_MB);
  assert.deepEqual([upload.sized.length, upload.sized.sha256], [TEN_MB, upload.expected], "a 10 MB upload arrives whole");
  check(`a 10 MB upload arrives whole; a ReadableStream body with duplex 'half' ${typeof upload.streamed === "string" ? `is refused by Chrome on http: (${upload.streamed})` : `arrives ${upload.streamed.te === "chunked" ? "chunked" : "sized"} and whole: ${upload.streamed.sha256 === upload.expected}`}`);

  const download = await frame.evaluate(async (size) => {
    const started = performance.now();
    const response = await fetch(`/big?n=${size}&length`);
    const reader = response.body!.getReader();
    let length = 0;
    let bad = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      for (let i = 0; i < value.byteLength; i += 997) if (value[i] !== (length + i) % 251) bad += 1;
      length += value.byteLength;
    }
    return { length, bad, ms: performance.now() - started, declared: response.headers.get("content-length") };
  }, TEN_MB);
  assert.deepEqual([download.length, download.bad, download.declared], [TEN_MB, 0, String(TEN_MB)]);
  const trickle = await frame.evaluate(async () => {
    const started = performance.now();
    const reader = (await fetch("/trickle")).body!.pipeThrough(new TextDecoderStream()).getReader();
    const first = await reader.read();
    const firstMs = performance.now() - started;
    const second = await reader.read();
    return { first: first.value, firstMs, second: second.value, endMs: performance.now() - started };
  });
  assert.equal(trickle.first, "first;");
  assert.ok(trickle.firstMs < 700 && trickle.endMs >= 900, `the body streams: first chunk at ${trickle.firstMs.toFixed(0)} ms, end at ${trickle.endMs.toFixed(0)} ms`);
  check(`a 10 MB download streams in ${download.ms.toFixed(0)} ms; a body's first chunk arrives at ${trickle.firstMs.toFixed(0)} ms, before the guest ends it at ${trickle.endMs.toFixed(0)} ms`);

  const statuses = await frame.evaluate(async () => {
    const followed = await fetch("/redirect");
    const manual = await fetch("/redirect", { redirect: "manual" });
    const head = await fetch("/big?n=5&length", { method: "HEAD" });
    const empty = await fetch("/empty");
    return { followed: [followed.status, new URL(followed.url).pathname, followed.redirected], manual: manual.type, head: [head.status, head.headers.get("content-length"), (await head.text()).length], empty: empty.status };
  });
  assert.deepEqual(statuses, { followed: [200, "/echo", true], manual: "opaqueredirect", head: [200, "5", 0], empty: 204 }, "a redirect to localhost:<port> lands back on the preview origin");
  check("redirects (followed and manual), HEAD, and 204");

  const abortedBefore = (await state(frame)).aborted;
  await frame.evaluate(async () => {
    const controller = new AbortController();
    const response = await fetch("/hang", { signal: controller.signal });
    await response.body!.getReader().read();
    controller.abort();
  });
  await frame.waitForFunction(async (before) => ((await (await fetch("/state")).json()) as { aborted: number }).aborted > before, abortedBefore, { polling: 100, timeout: 10_000 });
  check("aborting a fetch closes the guest's request");

  const before = (await state(frame)).connections;
  await frame.evaluate(async () => {
    for (let i = 0; i < 30; i += 1) await (await fetch("/echo")).text();
  });
  const after = (await state(frame)).connections;
  assert.ok(after - before <= 1, `30 sequential requests open at most one connection (${before} -> ${after})`);
  const concurrent = await frame.evaluate(async () => (await Promise.all(Array.from({ length: 50 }, async () => (await fetch("/echo")).status))).filter((status) => status === 200).length);
  assert.equal(concurrent, 50);
  check(`keep-alive: 30 sequential requests opened ${after - before} connections; 50 concurrent requests all succeed`);

  const paths = ["/", "/big?n=1048577&length", "/big?n=300000", "/nope"];
  const run = await page.evaluate(() => window.vk.node(["/workspace/client.js"]));
  assert.deepEqual(run.status, { kind: "exited", code: 0 }, run.stderr);
  const direct = JSON.parse(run.stdout) as Digest[];
  assert.deepEqual(await previewDigests(frame, paths), direct, "the preview's status, content-type, x-guest and bytes equal a guest Node client's");
  check(`responses through the preview match a guest Node client byte for byte (${paths.join(", ")})`);

  await page.evaluate((port) => window.preview.open(port), LATE);
  const late = await session.frame(LATE);
  await late.waitForSelector(`text=Nothing is listening on port ${LATE}`, { timeout: 30_000 });
  await start(LATE);
  await late.waitForSelector("#t", { timeout: 60_000 });
  assert.equal(await late.textContent("#t"), `hello from port ${LATE}`);
  assert.equal(await frame.textContent("#t"), `hello from port ${PORT}`);
  check(`a preview of an empty port says nothing listens on ${LATE}, then loads once a server starts there; two previews show at once`);

  const inFlight = frame.evaluate(async () => {
    const response = await fetch("/hang");
    const reader = response.body!.getReader();
    await reader.read();
    try {
      await reader.read();
      return "ended";
    } catch (error) {
      return `failed: ${String(error)}`;
    }
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  await page.evaluate((pid) => window.vk.kill(pid), server);
  assert.match(await inFlight, /^failed/, "a request in flight when the server dies fails");
  server = await start(PORT);
  await frame.waitForFunction(async () => (await fetch("/echo")).status === 200, undefined, { polling: 200, timeout: 30_000 });
  check("a server restarted on the same port: the in-flight request fails and new ones succeed");

  await stopServiceWorkers(page);
  await frame.evaluate(() => location.reload());
  await frame.waitForSelector("#t", { timeout: 30_000 });
  assert.equal(await frame.textContent("#t"), `hello from port ${PORT}`);
  assert.equal(await frame.evaluate(async () => (await fetch("/echo")).status), 200);
  const restarted = await frame.evaluate(
    () =>
      new Promise<{ portRequests: number; grants: number }>((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = (event) => resolve(event.data);
        navigator.serviceWorker.controller!.postMessage({ kind: "vk-preview-stats" }, [channel.port2]);
      })
  );
  assert.ok(restarted.portRequests >= 1 && restarted.grants >= 1, `the restarted worker asked its documents for a port: ${JSON.stringify(restarted)}`);
  check(`after the service worker is stopped, a reload of the preview loads again (the new worker asked for a port ${restarted.portRequests} time(s))`);
} catch (error) {
  console.log(session.console.join("\n"));
  for (const port of [PORT, LATE]) console.log(await page.evaluate((p) => window.vk.readText(`/tmp/http-${p}.log`), port).catch(() => ""));
  throw error;
} finally {
  await session.close();
}
