// GuestHttp (the preview's HTTP/1.1 client) against a guest http.createServer through the kernel
// worker's inbound network service, without a browser.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import type { PortEvent } from "../../../browser-host/src/kernel/kernel-host.ts";
import { KernelNetClient } from "../../../browser-host/src/net/connection.ts";
import { GuestHttp } from "../../../browser-host/src/net/guest-http.ts";
import type { GuestRequest } from "../../../browser-host/src/net/guest-http.ts";
import { withTimeout } from "../../../protocol/test/kernel-channel/harness.ts";
import { openSession } from "../harness.ts";

const PORT = 7071;
const TEN_MB = 10 * 1024 * 1024;
const decoder = new TextDecoder();

const SERVER = `
const http = require('node:http');
const crypto = require('node:crypto');
let connections = 0;
const server = http.createServer((req, res) => {
  res.on('finish', () => { req.socket.served = true; });
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/echo') {
    const hash = crypto.createHash('sha256');
    let length = 0;
    req.on('data', (data) => { length += data.length; hash.update(data); });
    req.on('end', () => res.end(JSON.stringify({ method: req.method, host: req.headers.host, te: req.headers['transfer-encoding'] ?? null, x: req.headers['x-test'] ?? null, length, sha256: hash.digest('hex') })));
    return;
  }
  if (url.pathname === '/big') {
    const total = Number(url.searchParams.get('n'));
    const chunk = Buffer.alloc(65536);
    let sent = 0;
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
  if (url.pathname === '/hints') { res.writeEarlyHints({ link: '</a.css>; rel=preload' }); return res.end('after hints'); }
  if (url.pathname === '/empty') { res.statusCode = 204; return res.end(); }
  if (url.pathname === '/cached') { res.statusCode = 304; res.setHeader('etag', '"v1"'); return res.end(); }
  if (url.pathname === '/redirect') { res.statusCode = 302; res.setHeader('location', '/echo'); return res.end(); }
  if (url.pathname === '/slow') { res.write('first'); return; }
  if (url.pathname === '/connections') return res.end(String(connections));
  // As a server does whose keep-alive timeout ran out while the request was on its way: no answer.
  if (url.pathname === '/stale') {
    if (!req.socket.served && !url.searchParams.has('always')) return res.end('fresh');
    return url.searchParams.get('how') === 'reset' ? req.socket.resetAndDestroy() : req.socket.destroy();
  }
  if (url.pathname === '/silent') return;
  if (url.pathname === '/close') { res.end('bye'); server.close(); return; }
  res.setHeader('set-cookie', ['a=1', 'b=2']);
  res.end('hello ' + req.method);
});
server.on('connection', () => { connections += 1; });
server.listen(${PORT});
`;

async function text(
  http: GuestHttp,
  request: Partial<GuestRequest> & { readonly target: string }
): Promise<{ status: number; headers: readonly (readonly [string, string])[]; body: string }> {
  const response = await http.request(PORT, { method: "GET", headers: [], ...request });
  return {
    status: response.head.status,
    headers: response.head.headers,
    body: await new Response(response.body).text()
  };
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const session = await openSession();
const net = new KernelNetClient(await session.kernel.client.netPort());
const events: PortEvent[] = [];
net.onPortEvent((event) => events.push(event));
const http = new GuestHttp(net);
try {
  await session.plumber.writeFiles({ "/workspace/http-server.js": SERVER });
  const guest = session.run({ argv: ["/workspace/http-server.js"], timeoutMs: 180_000 });
  await withTimeout(
    (async () => {
      while (!events.some((event) => event.listening && event.addr.family !== "unix" && event.addr.port === PORT))
        await delay(5);
    })(),
    30_000,
    "the guest's port event"
  );

  const hello = await text(http, { target: "/" });
  assert.equal(hello.body, "hello GET");
  assert.deepEqual(
    hello.headers.filter(([name]) => name === "set-cookie").map(([, value]) => value),
    ["a=1", "b=2"],
    "repeated headers survive in order"
  );
  for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"])
    assert.equal((await text(http, { method, target: "/" })).body, `hello ${method}`);
  const head = await http.request(PORT, { method: "HEAD", target: "/", headers: [] });
  assert.equal(head.head.status, 200);
  assert.equal((await new Response(head.body).arrayBuffer()).byteLength, 0, "HEAD has no body");
  console.log("  ok methods, HEAD, repeated headers");

  const echo = JSON.parse(
    (
      await text(http, {
        method: "POST",
        target: "/echo",
        headers: [["x-test", "yes"]],
        body: new TextEncoder().encode("abc")
      })
    ).body
  ) as Record<string, unknown>;
  assert.deepEqual(
    [echo["host"], echo["x"], echo["length"]],
    [`localhost:${PORT}`, "yes", 3],
    "Host is localhost:<port> and headers go through"
  );

  const upload = new Uint8Array(TEN_MB).map((_value, index) => (index * 7) % 256);
  const streamed = JSON.parse(
    (
      await text(http, {
        method: "POST",
        target: "/echo",
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            for (let at = 0; at < upload.byteLength; at += 100_000) controller.enqueue(upload.slice(at, at + 100_000));
            controller.close();
          }
        })
      })
    ).body
  ) as Record<string, unknown>;
  assert.deepEqual(
    [streamed["te"], streamed["length"], streamed["sha256"]],
    ["chunked", TEN_MB, createHash("sha256").update(upload).digest("hex")],
    "a 10 MB streamed upload arrives whole, chunked"
  );
  console.log("  ok a 10 MB streamed upload");

  for (const variant of ["?length", ""]) {
    const response = await http.request(PORT, { method: "GET", target: `/big?n=${TEN_MB}&${variant}`, headers: [] });
    const bytes = new Uint8Array(await new Response(response.body).arrayBuffer());
    assert.equal(bytes.byteLength, TEN_MB);
    for (let i = 0; i < bytes.byteLength; i += 4093) assert.equal(bytes[i], i % 251);
  }
  console.log("  ok a 10 MB download, content-length and chunked");

  assert.equal(
    (await text(http, { target: "/hints" })).body,
    "after hints",
    "a 103 before the final response is skipped"
  );
  const empty = await text(http, { target: "/empty" });
  const cached = await text(http, { target: "/cached" });
  const redirect = await text(http, { target: "/redirect" });
  assert.deepEqual([empty.status, empty.body, cached.status, cached.body, redirect.status], [204, "", 304, "", 302]);
  assert.ok(
    redirect.headers.some(([name, value]) => name === "location" && value === "/echo"),
    "redirects pass through"
  );
  console.log("  ok 1xx, 204, 304, redirects");

  const controller = new AbortController();
  const slow = await http.request(PORT, { method: "GET", target: "/slow", headers: [], signal: controller.signal });
  const slowReader = slow.body.getReader();
  assert.equal(decoder.decode((await slowReader.read()).value), "first");
  controller.abort();
  await assert.rejects(slowReader.read());
  console.log("  ok abort ends a response mid-body");

  const before = Number((await text(http, { target: "/connections" })).body);
  for (let i = 0; i < 20; i += 1) await text(http, { target: "/" });
  const after = Number((await text(http, { target: "/connections" })).body);
  assert.equal(after, before, `20 sequential requests reuse one kept-alive connection (${before} -> ${after})`);
  console.log(`  ok keep-alive: 20 requests, 0 new connections (stats ${JSON.stringify(http.stats)})`);

  for (const how of ["end", "reset"]) {
    await text(http, { target: "/" });
    const { retries, connects } = http.stats;
    const again = await text(http, {
      method: "POST",
      target: `/stale?how=${how}`,
      body: new TextEncoder().encode("abc")
    });
    assert.equal(again.body, "fresh", `a kept-alive connection the guest closed (${how}) is replaced`);
    assert.deepEqual([http.stats.retries - retries, http.stats.connects - connects], [1, 1]);
    await text(http, { target: "/" });
    await assert.rejects(text(http, { target: `/stale?how=${how}&always` }), "a new connection is not tried again");
    assert.equal(http.stats.retries - retries, 2, "one retry for a request");
  }
  await text(http, { target: "/" });
  const unanswered = { ...http.stats };
  const abandoned = new AbortController();
  const silent = text(http, { target: "/silent", signal: abandoned.signal });
  setTimeout(() => abandoned.abort(), 100);
  await assert.rejects(silent);
  assert.deepEqual(
    [http.stats.reuses - unanswered.reuses, http.stats.retries - unanswered.retries],
    [1, 0],
    "an aborted request on a kept-alive connection is not sent again"
  );
  console.log("  ok a request whose kept-alive connection the guest closed, by FIN or RST, goes again on a new one");

  const many = await Promise.all(Array.from({ length: 50 }, () => text(http, { target: "/" })));
  assert.ok(
    many.every((response) => response.body === "hello GET"),
    "50 concurrent requests"
  );
  console.log("  ok 50 concurrent requests");

  assert.equal((await text(http, { target: "/close" })).body, "bye");
  assert.equal((await guest).code, 0);
} finally {
  http.forget();
  net.close();
  await session.close();
}
