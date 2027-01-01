/**
 * The preview in Chrome against a guest `http.createServer`: an iframe on the port's preview
 * origin renders the guest's page, and fetches from inside it reach the guest through the
 * preview service worker and the kernel. Results are compared with a guest Node client asking
 * the same server directly. Then a server that answers with something other than HTTP, whose
 * page must recover once a real server replaces it, and a guest `https.createServer`, which the
 * worker reaches over TLS with node-native.wasm, fetched for that port and no other.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import type { Frame } from "@playwright/test";

import { stopServiceWorkers } from "../../../module-loader/test/browser/harness.ts";
import { check } from "../../../module-loader/test/report.ts";
import { openPreviewSession } from "./harness.ts";

const PORT = 3000;
const LATE = 3999;
const BROKEN = 3998;
const SECURE = 3443;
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
  if (url.pathname === '/cookies/set') {
    res.setHeader('set-cookie', [
      'sid=s1; Path=/; HttpOnly; SameSite=Lax',
      'theme=dark; Path=/',
      'strict=1; Path=/; SameSite=Strict',
      'deep=d; Path=/cookies/deep',
      'short=1; Path=/; Max-Age=1',
      'foreign=1; Path=/; Domain=example.com',
      'gone=1; Path=/; Max-Age=0'
    ]);
    return res.end('set');
  }
  if (url.pathname.endsWith('/cookies/echo')) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(req.headers.cookie ?? null)); }
  if (url.pathname === '/cookies/page') {
    res.setHeader('content-type', 'text/html');
    return res.end('<!doctype html><html><head><script>window.early = document.cookie;</script></head><body><pre id="c">' + (req.headers.cookie ?? '') + '</pre></body></html>');
  }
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

/** Answers every request with bytes that are not HTTP, so the worker's read of the response head fails. */
const NOT_HTTP = `
require('node:net').createServer((socket) => {
  socket.on('error', () => {});
  socket.once('data', () => socket.end('this is not http\\r\\n\\r\\n'));
}).listen(Number(process.argv[2]));
`;

/** The guest's HTTPS server, with the certificate and key of Node's own TLS tests (no API in Node makes a certificate). */
const HTTPS_SERVER = `
const https = require('node:https');
const crypto = require('node:crypto');
const fs = require('node:fs');
const port = Number(process.argv[2]);
https.createServer({ key: fs.readFileSync('/workspace/https-key.pem'), cert: fs.readFileSync('/workspace/https-cert.pem') }, (req, res) => {
  if (req.url === '/echo') {
    const hash = crypto.createHash('sha256');
    let length = 0;
    req.on('data', (d) => { length += d.length; hash.update(d); });
    req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ method: req.method, length, sha256: hash.digest('hex'), proto: req.socket.getProtocol(), host: req.headers.host })); });
    return;
  }
  res.setHeader('content-type', 'text/html');
  res.end('<!doctype html><html><head><title>secure</title></head><body><h1 id="t">secure hello from port ' + port + '</h1></body></html>');
}).listen(port);
`;
const keys = new URL("../../../node-layer/third_party/node/test/fixtures/keys/", import.meta.url);

type Digest = {
  path: string;
  status: number;
  type: string | null;
  guest: string | null;
  length: number;
  sha256: string;
};

/** The same requests through the preview, from inside the frame. */
function previewDigests(frame: Frame, paths: readonly string[]): Promise<Digest[]> {
  return frame.evaluate(async (list) => {
    const hex = (buffer: ArrayBuffer) =>
      [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    return Promise.all(
      list.map(async (path) => {
        const response = await fetch(path);
        const body = await response.arrayBuffer();
        return {
          path,
          status: response.status,
          type: response.headers.get("content-type"),
          guest: response.headers.get("x-guest"),
          length: body.byteLength,
          sha256: hex(await crypto.subtle.digest("SHA-256", body))
        };
      })
    );
  }, paths);
}

const session = await openPreviewSession();
const { page } = session;
const start = (port: number) =>
  page.evaluate(
    (p) => window.vk.spawnNode(["/workspace/http-server.js", String(p)], { log: `/tmp/http-${p}.log` }),
    port
  );
const state = (frame: Frame) =>
  frame.evaluate(async () => (await (await fetch("/state")).json()) as { connections: number; aborted: number });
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
    Promise.all(
      ["GET", "POST", "PUT", "DELETE", "PATCH"].map(
        async (method) =>
          (
            (await (await fetch("/echo", { method, headers: { "x-test": method } })).json()) as {
              method: string;
              x: string;
            }
          ).method
      )
    )
  );
  assert.deepEqual(methods, ["GET", "POST", "PUT", "DELETE", "PATCH"]);
  const seen = await frame.evaluate(
    async () =>
      (await (await fetch("/echo", { method: "POST", headers: { "x-test": "kept" }, body: "x" })).json()) as Record<
        string,
        unknown
      >
  );
  assert.deepEqual(
    [seen["host"], seen["origin"], seen["x"]],
    [`localhost:${PORT}`, `http://localhost:${PORT}`, "kept"],
    "the guest sees Host and Origin as localhost:<port> and the page's own headers"
  );
  check("methods and headers reach the guest; Host and Origin read localhost:<port>");

  const upload = await frame.evaluate(async (size) => {
    const bytes = new Uint8Array(size).map((_value, index) => (index * 7) % 256);
    const expected = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    const sized = (await (await fetch("/echo", { method: "POST", body: bytes })).json()) as {
      length: number;
      sha256: string;
    };
    let streamed: { length: number; sha256: string; te: string | null } | string;
    try {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let at = 0; at < size; at += 1 << 20) controller.enqueue(bytes.slice(at, at + (1 << 20)));
          controller.close();
        }
      });
      streamed = (await (await fetch("/echo", { method: "POST", body, duplex: "half" } as RequestInit)).json()) as {
        length: number;
        sha256: string;
        te: string | null;
      };
    } catch (error) {
      streamed = String(error);
    }
    return { expected, sized, streamed };
  }, TEN_MB);
  assert.deepEqual(
    [upload.sized.length, upload.sized.sha256],
    [TEN_MB, upload.expected],
    "a 10 MB upload arrives whole"
  );
  check(
    `a 10 MB upload arrives whole; a ReadableStream body with duplex 'half' ${typeof upload.streamed === "string" ? `is refused by Chrome on http: (${upload.streamed})` : `arrives ${upload.streamed.te === "chunked" ? "chunked" : "sized"} and whole: ${upload.streamed.sha256 === upload.expected}`}`
  );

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
  assert.ok(
    trickle.firstMs < 700 && trickle.endMs >= 900,
    `the body streams: first chunk at ${trickle.firstMs.toFixed(0)} ms, end at ${trickle.endMs.toFixed(0)} ms`
  );
  check(
    `a 10 MB download streams in ${download.ms.toFixed(0)} ms; a body's first chunk arrives at ${trickle.firstMs.toFixed(0)} ms, before the guest ends it at ${trickle.endMs.toFixed(0)} ms`
  );

  const statuses = await frame.evaluate(async () => {
    const followed = await fetch("/redirect");
    const manual = await fetch("/redirect", { redirect: "manual" });
    const head = await fetch("/big?n=5&length", { method: "HEAD" });
    const empty = await fetch("/empty");
    return {
      followed: [followed.status, new URL(followed.url).pathname, followed.redirected],
      manual: manual.type,
      head: [head.status, head.headers.get("content-length"), (await head.text()).length],
      empty: empty.status
    };
  });
  assert.deepEqual(
    statuses,
    { followed: [200, "/echo", true], manual: "opaqueredirect", head: [200, "5", 0], empty: 204 },
    "a redirect to localhost:<port> lands back on the preview origin"
  );
  check("redirects (followed and manual), HEAD, and 204");

  const abortedBefore = (await state(frame)).aborted;
  await frame.evaluate(async () => {
    const controller = new AbortController();
    const response = await fetch("/hang", { signal: controller.signal });
    await response.body!.getReader().read();
    controller.abort();
  });
  await frame.waitForFunction(
    async (before) => ((await (await fetch("/state")).json()) as { aborted: number }).aborted > before,
    abortedBefore,
    { polling: 100, timeout: 10_000 }
  );
  check("aborting a fetch closes the guest's request");

  const before = (await state(frame)).connections;
  await frame.evaluate(async () => {
    for (let i = 0; i < 30; i += 1) await (await fetch("/echo")).text();
  });
  const after = (await state(frame)).connections;
  assert.ok(after - before <= 1, `30 sequential requests open at most one connection (${before} -> ${after})`);
  const concurrent = await frame.evaluate(
    async () =>
      (await Promise.all(Array.from({ length: 50 }, async () => (await fetch("/echo")).status))).filter(
        (status) => status === 200
      ).length
  );
  assert.equal(concurrent, 50);
  check(`keep-alive: 30 sequential requests opened ${after - before} connections; 50 concurrent requests all succeed`);

  const paths = ["/", "/big?n=1048577&length", "/big?n=300000", "/nope"];
  const run = await page.evaluate(() => window.vk.node(["/workspace/client.js"]));
  assert.deepEqual(run.status, { kind: "exited", code: 0 }, run.stderr);
  const direct = JSON.parse(run.stdout) as Digest[];
  assert.deepEqual(
    await previewDigests(frame, paths),
    direct,
    "the preview's status, content-type, x-guest and bytes equal a guest Node client's"
  );
  check(`responses through the preview match a guest Node client byte for byte (${paths.join(", ")})`);

  await page.evaluate((port) => window.preview.open(port), LATE);
  const late = await session.frame(LATE);
  await late.waitForSelector(`text=Nothing is listening on port ${LATE}`, { timeout: 30_000 });
  await start(LATE);
  await late.waitForSelector("#t", { timeout: 60_000 });
  assert.equal(await late.textContent("#t"), `hello from port ${LATE}`);
  assert.equal(await frame.textContent("#t"), `hello from port ${PORT}`);
  check(
    `a preview of an empty port says nothing listens on ${LATE}, then loads once a server starts there; two previews show at once`
  );

  // Cookies: the worker's jar stands in for the browser's, which never sees a response the worker builds.
  await page.evaluate(() => (document.cookie = "app-secret=1; path=/"));
  const echo = (target: Frame, path = "/cookies/echo") =>
    target.evaluate(async (p) => (await (await fetch(p)).json()) as string | null, path);
  const setResponse = await frame.evaluate(async () => {
    const response = await fetch("/cookies/set");
    return { text: await response.text(), header: response.headers.get("set-cookie") };
  });
  assert.deepEqual(setResponse, { text: "set", header: null }, "page script never sees Set-Cookie, as in a browser");
  assert.equal(
    await echo(frame),
    "sid=s1; theme=dark; strict=1; short=1",
    "the guest gets the cookies it set; a Domain it does not own and Max-Age=0 are dropped"
  );
  assert.equal(
    await echo(frame, "/cookies/deep/cookies/echo"),
    "deep=d; sid=s1; theme=dark; strict=1; short=1",
    "Path scopes a cookie, longer paths first"
  );
  assert.equal(
    await frame.evaluate(() => document.cookie),
    "theme=dark; strict=1; short=1",
    "document.cookie shows every cookie but the HttpOnly one"
  );
  await frame.evaluate(() => (document.cookie = "fromPage=1; path=/"));
  await frame.evaluate(() => (document.cookie = "sid=forged; path=/"));
  assert.equal(
    await echo(frame),
    "sid=s1; theme=dark; strict=1; short=1; fromPage=1",
    "a cookie page script sets reaches the guest; it cannot replace an HttpOnly one"
  );
  await frame.evaluate(() => location.assign("/cookies/page"));
  await frame.waitForSelector("#c", { timeout: 30_000 });
  assert.equal(
    await frame.textContent("#c"),
    "sid=s1; theme=dark; strict=1; short=1; fromPage=1",
    "a navigation carries the cookies too"
  );
  assert.equal(
    await frame.evaluate(() => Reflect.get(window, "early")),
    "theme=dark; strict=1; short=1; fromPage=1",
    "an inline script in the head already reads them"
  );
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(await echo(frame), "sid=s1; theme=dark; strict=1; fromPage=1", "Max-Age=1 expires");
  check(
    "cookies: Set-Cookie from the guest is kept by the worker and sent back with Path, Domain, Max-Age, HttpOnly and SameSite honoured; document.cookie reads and writes the same jar"
  );

  assert.equal(await echo(late), null, `another port's preview (${LATE}) has its own jar`);
  assert.equal(await late.evaluate(() => document.cookie), "");
  const appCookies = await page.evaluate(() => document.cookie);
  assert.ok(!/theme|sid|fromPage/.test(appCookies), `the app never sees the guest's cookies: ${appCookies}`);
  assert.ok(!/app-secret/.test((await echo(frame)) ?? ""), "the guest never sees the app's cookies");
  check(
    "cookie isolation: one jar per preview origin; the app's cookies never reach the guest and the guest's never reach the app"
  );

  await stopServiceWorkers(page);
  await frame.evaluate(() => location.assign("/cookies/page"));
  await frame.waitForSelector("#c", { timeout: 30_000 });
  assert.equal(
    await frame.textContent("#c"),
    "sid=s1; theme=dark; strict=1; fromPage=1",
    "the jar outlives its service worker (IndexedDB on the preview origin)"
  );
  check("cookies survive a stopped service worker");
  await frame.evaluate(() => location.assign("/"));
  await frame.waitForSelector("#t", { timeout: 30_000 });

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
  await frame.waitForFunction(async () => (await fetch("/echo")).status === 200, undefined, {
    polling: 200,
    timeout: 30_000
  });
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
  assert.ok(
    restarted.portRequests >= 1 && restarted.grants >= 1,
    `the restarted worker asked its documents for a port: ${JSON.stringify(restarted)}`
  );
  check(
    `after the service worker is stopped, a reload of the preview loads again (the new worker asked for a port ${restarted.portRequests} time(s))`
  );

  // A listener that answers with something other than HTTP: the navigation's error page retries.
  await page.evaluate(([file, text]) => window.vk.write(file, text), ["/workspace/not-http.js", NOT_HTTP] as const);
  const notHttp = await page.evaluate(
    (p) => window.vk.spawnNode(["/workspace/not-http.js", String(p)], { log: `/tmp/http-${p}.log` }),
    BROKEN
  );
  await page.evaluate((port) => window.preview.open(port), BROKEN);
  const broken = await session.frame(BROKEN);
  await broken.waitForSelector(`text=The preview lost its connection to port ${BROKEN}`, { timeout: 30_000 });
  // The page reloads itself while the listener keeps failing, each time a little later.
  for (let attempt = -1, deadline = Date.now() + 60_000; attempt < 3;) {
    assert.ok(Date.now() < deadline, `the error page stopped retrying at attempt ${attempt}`);
    // Each retry is a new document, so read the count from whichever one is there.
    attempt = await broken
      .evaluate(
        () =>
          (JSON.parse(sessionStorage.getItem("vk-preview-retries") ?? "null") as { attempt: number } | null)?.attempt ??
          -1
      )
      .catch(() => attempt);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await page.evaluate((pid) => window.vk.kill(pid), notHttp);
  await start(BROKEN);
  await broken.waitForSelector("#t", { timeout: 60_000 });
  assert.equal(await broken.textContent("#t"), `hello from port ${BROKEN}`);
  // The preview client clears the count, and as a module script it runs only after the page is parsed.
  const cleared = await broken
    .waitForFunction(() => sessionStorage.getItem("vk-preview-retries") === null, undefined, {
      polling: 50,
      timeout: 30_000
    })
    .then(
      () => true,
      () => false
    );
  assert.ok(cleared, "a guest page clears the retry count");
  check(
    "a navigation whose response breaks gets a page that retries with a growing delay, and the frame shows the server that replaces the broken one without a manual reload"
  );

  assert.deepEqual(session.server.previewNativeRequests(), [], "plaintext previews never fetch the TLS module");
  check("previews of plaintext servers (and of a broken one) never fetched node-native.wasm");

  // A guest HTTPS server: the worker finds the port closes a plaintext request, and speaks TLS to it.
  await page.evaluate((files) => Promise.all(files.map(([file, text]) => window.vk.write(file, text))), [
    ["/workspace/https-server.js", HTTPS_SERVER],
    ["/workspace/https-key.pem", fs.readFileSync(new URL("agent1-key.pem", keys), "utf8")],
    ["/workspace/https-cert.pem", fs.readFileSync(new URL("agent1-cert.pem", keys), "utf8")]
  ] as [string, string][]);
  await page.evaluate(
    (p) => window.vk.spawnNode(["/workspace/https-server.js", String(p)], { log: `/tmp/http-${p}.log` }),
    SECURE
  );
  await page.evaluate((port) => window.preview.open(port), SECURE);
  const secure = await session.frame(SECURE);
  await secure.waitForSelector("#t", { timeout: 60_000 });
  assert.equal(await secure.textContent("#t"), `secure hello from port ${SECURE}`);
  const posted = await secure.evaluate(async () => {
    const bytes = new Uint8Array(300_000).map((_value, index) => (index * 13) % 256);
    const expected = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    const seen = (await (await fetch("/echo", { method: "POST", body: bytes })).json()) as Record<string, unknown>;
    return { expected, seen };
  });
  assert.deepEqual(
    posted.seen,
    { method: "POST", length: 300_000, sha256: posted.expected, proto: "TLSv1.3", host: `localhost:${SECURE}` },
    "a POST reaches the HTTPS server whole, over TLS 1.3"
  );
  const fetchedBy = session.server.previewNativeRequests();
  assert.ok(
    fetchedBy.length >= 1 && fetchedBy.every((host) => host.startsWith(`p${SECURE}.`)),
    `only the HTTPS port's worker fetched node-native.wasm: ${JSON.stringify(fetchedBy)}`
  );
  assert.equal(await frame.evaluate(async () => (await fetch("/echo")).status), 200);
  assert.equal(await frame.textContent("#t"), `hello from port ${PORT}`);
  check(
    `a guest https.createServer renders in the preview and a 300 kB POST round-trips over TLS 1.3; node-native.wasm was fetched ${fetchedBy.length} time(s), by that port's worker only, and the plaintext preview beside it still answers`
  );
} catch (error) {
  console.log(session.console.join("\n"));
  for (const port of [PORT, LATE, BROKEN, SECURE])
    console.log(await page.evaluate((p) => window.vk.readText(`/tmp/http-${p}.log`), port).catch(() => ""));
  throw error;
} finally {
  await session.close();
}
