// Guest Node's http, https, net, dns, and fetch through the fetch relay (design 9.1), against a
// local server standing in for a registry. The kernel runs on this thread with a FetchRelay whose
// fetch maps the test's host names to the local server and behaves as a browser does for CORS: a
// response without access-control-allow-origin fails, and only CORS-safelisted or exposed headers
// are readable. Chrome's own fetch, and the guest's fetch (undici, which on a Node worker host
// finds the host's dispatcher on globalThis), are covered by tests/system/browser/fetch-relay.test.ts.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import zlib from "node:zlib";

import { FetchRelay } from "../../../browser-host/src/net/fetch-relay.ts";
import type { RelayEvent } from "../../../browser-host/src/net/fetch-relay.ts";
import { DEFAULT_POLICY, GOOGLE_FONTS, planFetch } from "../../../browser-host/src/net/relay-policy.ts";
import type { GuestRequest } from "../../../browser-host/src/net/relay-policy.ts";
import { ProcessHost } from "../../../browser-host/src/kernel/process-host.ts";
import { nodeWorkerRunners } from "../../../browser-host/src/kernel/worker-runner.ts";
import { kernelWasmBytes } from "../../../browser-host/test/kernel/harness.ts";
import { AsyncClient, attachChannel, SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { asyncSys, waitStatus } from "../../../protocol/src/sys/index.ts";
import { withTimeout } from "../../../protocol/test/kernel-channel/harness.ts";
import { NODE_PATH } from "../../../process-runtime/src/index.ts";
import { DEFAULT_ENV, nativeModule, RUNNER_ENTRY } from "../harness.ts";
import { PROGRAM_PATHS } from "../programs.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const BIG = crypto.createHash("sha512").update("seed").digest().subarray(0, 64);
const BIG_BYTES = Buffer.concat(
  Array.from({ length: (4 << 20) / 64 }, (_value, at) => Buffer.from(BIG.map((byte) => byte ^ (at & 0xff))))
);
const BIG_SHA = crypto.createHash("sha256").update(BIG_BYTES).digest("hex");
const PLAIN = "a gzip-encoded body the relay hands over decoded\n".repeat(200);

/** What the local server saw: headers per path, and connections it saw closed early. */
const seen = { headers: new Map<string, http.IncomingHttpHeaders>(), abortedAt: [] as number[] };

const server = http.createServer((req, res) => {
  const cors = { "access-control-allow-origin": "*" };
  const path = req.url ?? "/";
  seen.headers.set(path.split("?")[0] ?? path, req.headers);
  if (path === "/small")
    return res
      .writeHead(200, {
        ...cors,
        "content-type": "application/json",
        "cache-control": "public, max-age=300",
        etag: '"hidden"'
      })
      .end('{"ok":true}');
  if (path === "/big")
    return res
      .writeHead(200, { ...cors, "content-type": "application/octet-stream", "content-length": BIG_BYTES.byteLength })
      .end(BIG_BYTES);
  if (path === "/gzip")
    return res
      .writeHead(200, { ...cors, "content-type": "text/plain", "content-encoding": "gzip" })
      .end(zlib.gzipSync(PLAIN));
  if (path === "/redirect") return res.writeHead(302, { ...cors, location: "/small" }).end();
  if (path === "/redirect-away") return res.writeHead(302, { ...cors, location: "/small?to=elsewhere.test" }).end();
  if (path.startsWith("/css2?"))
    return res
      .writeHead(200, { ...cors, "content-type": "text/css" })
      .end("@font-face { src: url(https://fonts.gstatic.com/s/test/v1/a.woff2) }");
  if (path === "/s/test/v1/a.woff2") return res.writeHead(200, { ...cors, "content-type": "font/woff2" }).end("wOF2");
  if (path === "/nocors") return res.writeHead(200, { "content-type": "text/plain" }).end("no cors here");
  if (path === "/headers")
    return res.writeHead(200, { ...cors, "content-type": "application/json" }).end(JSON.stringify(req.headers));
  if (path === "/reset") return req.socket.destroy();
  if (path === "/hang") return undefined;
  if (path === "/midfail") {
    res.writeHead(200, { ...cors, "content-type": "application/octet-stream", "content-length": 1 << 20 });
    res.write(BIG_BYTES.subarray(0, 100_000));
    setTimeout(() => req.socket.destroy(), 50);
    return undefined;
  }
  if (path === "/slow") {
    res.writeHead(200, { ...cors, "content-type": "application/octet-stream" });
    let sent = 0;
    const timer = setInterval(() => {
      res.write(BIG_BYTES.subarray(0, 65_536));
      sent += 1;
      if (sent === 5) {
        clearInterval(timer);
        res.end();
      }
    }, 200);
    return undefined;
  }
  if (path === "/abortable") {
    res.writeHead(200, { ...cors, "content-type": "application/octet-stream" });
    res.write(BIG_BYTES.subarray(0, 65_536));
    res.on("close", () => seen.abortedAt.push(Date.now()));
    return undefined;
  }
  if (path.startsWith("/relay?u=")) {
    // A server-side relay for hosts without CORS: it fetches the target itself and adds CORS.
    const target = new URL(decodeURIComponent(path.slice("/relay?u=".length)));
    return void fetch(`${origin}${target.pathname}`).then(async (upstream) => {
      res
        .writeHead(upstream.status, {
          ...cors,
          "content-type": upstream.headers.get("content-type") ?? "text/plain",
          "x-relayed-for": target.host
        })
        .end(Buffer.from(await upstream.arrayBuffer()));
    });
  }
  return res.writeHead(404, cors).end("not found");
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

/** CORS-safelisted response headers, the only ones a browser script reads without access-control-expose-headers. */
const SAFELISTED_RESPONSE = new Set([
  "cache-control",
  "content-language",
  "content-length",
  "content-type",
  "expires",
  "last-modified",
  "pragma"
]);

/** fetch as a page would see it, with the test's host names served by the local server. */
const browserLikeFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const response = await fetch(`${origin}${url.pathname}${url.search}`, { ...init, redirect: "follow" });
  if (response.headers.get("access-control-allow-origin") === null) {
    await response.body?.cancel();
    throw new TypeError("Failed to fetch");
  }
  const headers = new Headers();
  for (const [name, value] of response.headers) if (SAFELISTED_RESPONSE.has(name)) headers.append(name, value);
  const seenAs = new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  if (response.redirected) {
    // A redirect's target keeps the test's host name, or takes the one its `to` names.
    const final = new URL(response.url);
    Object.defineProperties(seenAs, {
      redirected: { value: true },
      url: { value: `${url.protocol}//${final.searchParams.get("to") ?? url.host}${final.pathname}${final.search}` }
    });
  }
  return seenAs;
};

const events: RelayEvent[] = [];
/** The shared package cache's stand-in: one tarball, and every URL the relay asked it about. */
const CACHED_TARBALL = "https://registry.npmjs.org/cached/-/cached-1.0.0.tgz";
const CACHED_BYTES = crypto.createHash("sha512").update("a cached tarball").digest();
const cacheAnswers: string[] = [];
let relay: FetchRelay | undefined;
const host = await ProcessHost.boot(kernelWasmBytes(), {
  factory: await nodeWorkerRunners({
    entry: RUNNER_ENTRY.href,
    programs: new Set(PROGRAM_PATHS),
    shared: { native: nativeModule, network: "bridge" }
  }),
  relay: (net) =>
    (relay = new FetchRelay(net, {
      native: nativeModule,
      policy: {
        ...DEFAULT_POLICY,
        allow: ["registry.test", "plain.test", "relay.test", "registry.npmjs.org", ...GOOGLE_FONTS],
        headersTimeoutMs: 1_500,
        serverRelay: { endpoint: "http://relay.test/relay?u=", hosts: ["nocors.test"] }
      },
      fetch: browserLikeFetch,
      packageCache: {
        get: async (url) => (
          cacheAnswers.push(url),
          url === CACHED_TARBALL
            ? { body: new Uint8Array(CACHED_BYTES), integrity: "sha512-test", source: "cache" as const }
            : undefined
        )
      },
      onEvent: (event) => events.push(event)
    }))
});
host.kernel.installPrograms(PROGRAM_PATHS);
const serving = host.kernel.run();
// Node does not count a pending Atomics.waitAsync as work; the kernel runs on this thread.
const keepAlive = setInterval(() => undefined, 1_000);
const shell = asyncSys(new AsyncClient(attachChannel(host.spawn().endpoint)));
let runs = 0;

async function writeFile(path: string, text: string): Promise<void> {
  const fd = await shell.openat(AT.AT_FDCWD, path, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o644);
  await shell.write(fd, encoder.encode(text));
  await shell.close(fd);
}

async function readFile(path: string): Promise<string> {
  const fd = await shell.openat(AT.AT_FDCWD, path, O.O_RDONLY | O.O_CLOEXEC, 0);
  let text = "";
  for (let part = await shell.read(fd, 65_536); part.byteLength > 0; part = await shell.read(fd, 65_536))
    text += decoder.decode(part, { stream: true });
  await shell.close(fd);
  return text;
}

/** Runs `source` as a guest Node script; its stdout's last line is JSON. */
async function guest(source: string): Promise<Record<string, unknown>> {
  runs += 1;
  const script = `/workspace/relay-${runs}.js`;
  const log = `/tmp/relay-${runs}.log`;
  await writeFile(script, source);
  const out = await shell.openat(AT.AT_FDCWD, log, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o644);
  const pid = await shell.nuriteo_spawn(AT.AT_FDCWD, NODE_PATH, {
    argv: ["node", script],
    envp: Object.entries(DEFAULT_ENV).map(([key, value]) => `${key}=${value}`),
    actions: [
      { kind: "dup2", from: out, to: 1 },
      { kind: "dup2", from: out, to: 2 }
    ]
  });
  await shell.close(out);
  const reaped = await withTimeout(shell.wait4(pid, 0), 60_000, `guest ${script}`);
  const printed = await readFile(log);
  assert.deepEqual(
    reaped.wstatus === null ? null : waitStatus(reaped.wstatus),
    { kind: "exited", code: 0 },
    `${script} exits 0; it printed:\n${printed}`
  );
  const last = printed.trim().split("\n").at(-1) ?? "";
  try {
    return JSON.parse(last) as Record<string, unknown>;
  } catch {
    throw new Error(`${script} printed no JSON line:\n${printed}`);
  }
}

const ok = (label: string): void => console.log(`  ok ${label}`);

/** A guest helper: GET (or another method) through https or http, resolving to status, headers, body, and the socket's TLS view. */
const GET = `
const https = require('node:https');
const http = require('node:http');
const get = (url, options = {}) => new Promise((resolve) => {
  const mod = url.startsWith('https:') ? https : http;
  const req = mod.request(url, { method: 'GET', ...options }, (res) => {
    const chunks = [];
    const s = res.socket;
    const tls = s.encrypted ? { authorized: s.authorized, alpn: s.alpnProtocol, protocol: s.getProtocol(), cert: s.getPeerCertificate() } : null;
    const remote = s.remoteAddress;
    res.on('data', (d) => chunks.push(d));
    res.on('end', () => {
      resolve({ status: res.statusCode, message: res.statusMessage, headers: res.headers, body: Buffer.concat(chunks), reused: req.reusedSocket, tls, remote });
    });
    res.on('error', (error) => resolve({ error: error.code || error.message }));
  });
  req.on('error', (error) => resolve({ error: error.code || error.message }));
  req.end(options.body);
});
`;

try {
  for (const fd of [0, 1, 2]) assert.equal(await shell.openat(AT.AT_FDCWD, "/dev/null", O.O_RDWR, 0), fd);
  try {
    await shell.mkdirat(AT.AT_FDCWD, "/workspace", 0o755);
  } catch (error) {
    if (!(error instanceof SyscallError && error.errno === ERRNO.EEXIST)) throw error;
  }

  {
    // The default policy as data: npm's registry by name, Google Fonts by rule, and what stays refused.
    const PAGE = "https://nuriteo.example";
    const ask = (host: string, target: string, more: Partial<GuestRequest> = {}): string => {
      const plan = planFetch(
        { scheme: "https", host, port: 443, method: "GET", target, headers: [], ...more },
        DEFAULT_POLICY,
        PAGE
      );
      return "status" in plan ? `${plan.status} ${plan.reason}` : `fetch ${plan.method} ${plan.url}`;
    };
    const CSS = "/css2?family=Geist:wght@100..900&display=swap";
    const WOFF2 = "/s/geist/v5/gyByhwUxId8gMEwcGFWNOITd.woff2";
    const cases: [string, string, RegExp][] = [
      [
        "the CSS API",
        ask("fonts.googleapis.com", CSS),
        /^fetch GET https:\/\/fonts\.googleapis\.com\/css2\?family=Geist:wght@100\.\.900&display=swap$/
      ],
      ["a font file", ask("fonts.gstatic.com", WOFF2), /^fetch GET https:\/\/fonts\.gstatic\.com\/s\/geist\//],
      [
        "npm's registry",
        ask("registry.npmjs.org", "/left-pad"),
        /^fetch GET https:\/\/registry\.npmjs\.org\/left-pad$/
      ],
      [
        "POST to the CSS API",
        ask("fonts.googleapis.com", CSS, { method: "POST" }),
        /^403 POST is not an allowed method/
      ],
      [
        "POST to the font files",
        ask("fonts.gstatic.com", WOFF2, { method: "POST" }),
        /^403 POST is not an allowed method/
      ],
      [
        "HEAD to a font file",
        ask("fonts.gstatic.com", WOFF2, { method: "HEAD" }),
        /^403 HEAD is not an allowed method for fonts\.gstatic\.com/
      ],
      [
        "the old CSS API",
        ask("fonts.googleapis.com", "/css?family=Geist"),
        /^403 \/css is not an allowed path on fonts\.googleapis\.com/
      ],
      ["another path", ask("fonts.googleapis.com", "/css2/../admin"), /^403 \/admin is not an allowed path/],
      [
        "a gstatic path outside /s/",
        ask("fonts.gstatic.com", "/l/font?kit=x"),
        /^403 \/l\/font is not an allowed path/
      ],
      [
        "plain http",
        ask("fonts.googleapis.com", CSS, { scheme: "http", port: 80 }),
        /^403 fonts\.googleapis\.com is reachable over https on port 443 only$/
      ],
      [
        "a non-default port",
        ask("fonts.gstatic.com", WOFF2, { port: 8443 }),
        /^403 fonts\.gstatic\.com is reachable over https on port 443 only$/
      ],
      [
        "a lookalike suffix",
        ask("fonts.googleapis.com.evil.test", CSS),
        /^403 fonts\.googleapis\.com\.evil\.test is not on the network allowlist/
      ],
      [
        "a lookalike prefix",
        ask("evilfonts.gstatic.com", WOFF2),
        /^403 evilfonts\.gstatic\.com is not on the network allowlist/
      ],
      ["a subdomain", ask("x.fonts.gstatic.com", WOFF2), /^403 x\.fonts\.gstatic\.com is not on the network allowlist/],
      [
        "a trailing dot",
        ask("fonts.googleapis.com.", CSS),
        /^403 "fonts\.googleapis\.com\." is not fonts\.googleapis\.com as written exactly/
      ],
      [
        "mixed case",
        ask("Fonts.GoogleAPIs.com", CSS),
        /^403 "Fonts\.GoogleAPIs\.com" is not fonts\.googleapis\.com as written exactly/
      ],
      [
        "a mixed-case lookalike",
        ask("FONTS.gstatic.com.evil.test", WOFF2),
        /^403 fonts\.gstatic\.com\.evil\.test is not on the network allowlist/
      ],
      [
        "userinfo in the request-target",
        ask("fonts.googleapis.com", `https://user:secret@fonts.googleapis.com${CSS}`),
        /^400 the request names a user or password/
      ],
      [
        "userinfo in the Host header",
        ask("user@fonts.googleapis.com", CSS, { scheme: "http", port: 80 }),
        /^400 the request names a user or password/
      ],
      [
        "another host in the request-target",
        ask("fonts.gstatic.com", "https://example.com/s/x.woff2"),
        /^400 the request-target names https:\/\/example\.com/
      ],
      [
        "an unlisted host",
        ask("example.com", "/"),
        /^403 example\.com is not on the network allowlist \(allowed: registry\.npmjs\.org, fonts\.googleapis\.com, fonts\.gstatic\.com\)$/
      ],
      ["the page's own site", ask("api.nuriteo.example", "/"), /^403 api\.nuriteo\.example is on the page's own site/],
      ["localhost", ask("localhost", "/"), /^403 localhost is a loopback or private-network host/],
      ["a private address", ask("10.0.0.1", "/"), /^403 10\.0\.0\.1 is a loopback or private-network host/],
      [
        "a link-local address",
        ask("169.254.169.254", "/"),
        /^403 169\.254\.169\.254 is a loopback or private-network host/
      ]
    ];
    for (const [what, answer, expected] of cases) assert.match(answer, expected, what);
    ok(
      `policy: the default reaches registry.npmjs.org and, over https:443 with GET only, fonts.googleapis.com/css2 and fonts.gstatic.com/s/; ${cases.length - 3} lookalikes, other methods, paths, schemes, ports, userinfo, and private or own-site hosts are refused`
    );
  }

  const names = await guest(`
const dns = require('node:dns');
const { promisify } = require('node:util');
(async () => {
  const v4 = await dns.promises.lookup('registry.test');
  const v6 = await dns.promises.lookup('registry.test', { family: 6 });
  const all = await dns.promises.lookup('registry.test', { all: true });
  const again = await dns.promises.lookup('REGISTRY.test.', { family: 4 });
  const reverse = await dns.promises.reverse(v4.address);
  const service = await dns.promises.lookupService(v6.address, 443);
  const single = await dns.promises.lookup('localhostish').catch((e) => e.code);
  console.log(JSON.stringify({ v4, v6, all, again, reverse, service, single }));
})();`);
  const v4 = names["v4"] as { address: string; family: number };
  assert.match(v4.address, /^198\.1[89]\.\d+\.\d+$/, "a name outside /etc/hosts gets an address in 198.18.0.0/15");
  assert.match(
    (names["v6"] as { address: string }).address,
    /^fd6e:7572:6974:6f00:/,
    "and a unique-local IPv6 address"
  );
  assert.deepEqual(
    (names["all"] as { family: number }[]).map((entry) => entry.family),
    [4, 6]
  );
  assert.equal(
    (names["again"] as { address: string }).address,
    v4.address,
    "the same name in another case, with a trailing dot, maps to the same address"
  );
  assert.deepEqual(names["reverse"], ["registry.test"]);
  assert.deepEqual(names["service"], { hostname: "registry.test", service: "443" });
  assert.equal(names["single"], "EAI_AGAIN", "a single-label name still needs a resolver");
  ok(
    `dns: registry.test is ${v4.address} and ${(names["v6"] as { address: string }).address}; reverse lookups name it again`
  );

  const basic = await guest(`${GET}
get('https://registry.test/small', { headers: { 'npm-command': 'install', 'user-agent': 'npm/11.21.3 node/v26.15.1 linux wasm32', authorization: 'Bearer secret', accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*', 'if-none-match': '"x"', cookie: 'a=b', 'npm-session': 'abc' } })
  .then((r) => console.log(JSON.stringify({ ...r, body: r.body.toString() })));`);
  assert.equal(basic["status"], 200);
  assert.equal(basic["message"], "OK");
  assert.equal(basic["body"], '{"ok":true}');
  const basicHeaders = basic["headers"] as Record<string, string>;
  assert.equal(basicHeaders["content-type"], "application/json");
  assert.equal(basicHeaders["cache-control"], "public, max-age=300");
  assert.equal(basicHeaders["transfer-encoding"], "chunked", "the relay frames the body itself");
  assert.equal(basicHeaders["etag"], undefined, "a header CORS hides stays hidden");
  const tls = basic["tls"] as {
    authorized: boolean;
    alpn: unknown;
    protocol: string;
    cert: { subject: { CN: string }; issuer: { O: string }; subjectaltname: string };
  };
  assert.equal(tls.authorized, true);
  assert.equal(tls.cert.subject.CN, "registry.test");
  assert.match(tls.cert.issuer.O, /no certificate: the browser verified the server/);
  assert.match(tls.cert.subjectaltname, /^DNS:registry\.test, IP Address:198\.1[89]\./);
  const sent = seen.headers.get("/small") ?? {};
  for (const name of ["npm-command", "user-agent", "authorization", "if-none-match", "cookie", "npm-session"]) {
    if (name === "user-agent")
      assert.notEqual(sent[name], "npm/11.21.3 node/v26.15.1 linux wasm32", "the guest's user-agent is not forwarded");
    else assert.equal(sent[name], undefined, `${name} is not forwarded`);
  }
  assert.equal(
    sent["accept"],
    "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*",
    "accept is forwarded"
  );
  const fetched = events.find((event) => event.kind === "fetched" && event.url === "https://registry.test/small");
  const dropped = fetched?.kind === "fetched" ? fetched.dropped.map((drop) => `${drop.name}:${drop.reason}`) : [];
  for (const expected of [
    "authorization:credentials",
    "cookie:forbidden",
    "host:forbidden",
    "if-none-match:not-safelisted",
    "npm-command:not-safelisted",
    "npm-session:not-safelisted",
    "user-agent:not-safelisted"
  ]) {
    assert.ok(dropped.includes(expected), `the relay reports ${expected} among ${dropped.join(", ")}`);
  }
  ok(
    `https GET through the TLS bridge: 200, authorized ${tls.authorized}, peer certificate issued by "${tls.cert.issuer.O}"; forwarded only accept`
  );

  const kept = await guest(`${GET}
const agent = new https.Agent({ keepAlive: true, maxSockets: 1 });
(async () => {
  const reused = [];
  for (let i = 0; i < 3; i += 1) reused.push((await get('https://registry.test/small', { agent })).reused);
  agent.destroy();
  console.log(JSON.stringify({ reused }));
})();`);
  assert.deepEqual(kept["reused"], [false, true, true], "a keep-alive agent sends three requests on one connection");
  ok("keep-alive: three requests reuse one bridged connection");

  const framing = await guest(`${GET}
const crypto = require('node:crypto');
(async () => {
  const big = await get('https://registry.test/big');
  const gz = await get('https://registry.test/gzip');
  const head = await get('https://registry.test/big', { method: 'HEAD' });
  console.log(JSON.stringify({ big: { status: big.status, sha: crypto.createHash('sha256').update(big.body).digest('hex'), length: big.body.length, te: big.headers['transfer-encoding'], cl: big.headers['content-length'] ?? null },
    gz: { body: gz.body.toString(), ce: gz.headers['content-encoding'] ?? null }, head: { status: head.status, length: head.body.length, te: head.headers['transfer-encoding'] ?? null } }));
})();`);
  assert.deepEqual(
    framing["big"],
    { status: 200, sha: BIG_SHA, length: BIG_BYTES.byteLength, te: "chunked", cl: null },
    "4 MiB arrive byte for byte, re-framed as chunked"
  );
  assert.deepEqual(
    framing["gz"],
    { body: PLAIN, ce: null },
    "a gzip-encoded response arrives decoded, without content-encoding"
  );
  assert.deepEqual(framing["head"], { status: 200, length: 0, te: null }, "HEAD has no body and no framing");
  ok(
    `framing: 4 MiB byte for byte (sha256 ${BIG_SHA.slice(0, 12)}), gzip decoded, HEAD bodyless; the guest's buffer refused the relay ${relay?.stats.shortGives ?? 0} times`
  );

  const redirected = await guest(
    `${GET} get('https://registry.test/redirect').then((r) => console.log(JSON.stringify({ status: r.status, body: r.body.toString() })));`
  );
  assert.deepEqual(
    redirected,
    { status: 200, body: '{"ok":true}' },
    "fetch follows the redirect; the guest sees the final response"
  );
  const away = await guest(
    `${GET} get('https://registry.test/redirect-away').then((r) => console.log(JSON.stringify({ status: r.status, body: JSON.parse(r.body.toString()) })));`
  );
  assert.equal(away["status"], 403);
  assert.match(
    (away["body"] as { error: string }).error,
    /^https:\/\/registry\.test\/redirect-away redirected to https:\/\/elsewhere\.test\/small\?to=elsewhere\.test: elsewhere\.test is not on the network allowlist/
  );
  ok(
    "redirects: the browser follows them and the guest sees the final 200; a redirect to a host off the allowlist is not delivered (403)"
  );

  const fonts = await guest(`${GET}
(async () => {
  const pick = (r) => (r.error ? { error: r.error } : { status: r.status, body: r.body.toString() });
  console.log(JSON.stringify({
    css: pick(await get('https://fonts.googleapis.com/css2?family=Test&display=swap')),
    woff2: pick(await get('https://fonts.gstatic.com/s/test/v1/a.woff2')),
    post: (await get('https://fonts.googleapis.com/css2?family=Test', { method: 'POST', body: 'x' })).status,
    lookalike: (await get('https://fonts.googleapis.com.evil.test/css2?family=Test')).status,
    port: (await get('https://fonts.gstatic.com:8443/s/test/v1/a.woff2')).status,
    plain: (await get('http://fonts.gstatic.com/s/test/v1/a.woff2')).status,
  }));
})();`);
  assert.deepEqual(fonts, {
    css: { status: 200, body: "@font-face { src: url(https://fonts.gstatic.com/s/test/v1/a.woff2) }" },
    woff2: { status: 200, body: "wOF2" },
    post: 403,
    lookalike: 403,
    port: 403,
    plain: 403
  });
  ok(
    "Google Fonts from a guest: GET /css2 and /s/... over https reach the network; POST, a lookalike host, port 8443, and plain http get the relay's 403"
  );

  const pipelined = await guest(`
const net = require('node:net');
const socket = net.connect(80, 'plain.test');
let text = '';
socket.on('data', (d) => (text += d));
socket.on('end', () => console.log(JSON.stringify({ statuses: [...text.matchAll(/HTTP\\/1\\.1 (\\d+)/g)].map((m) => m[1]), order: [...text.matchAll(/"ok":true|not found/g)].map((m) => m[0]) })));
socket.write('GET /small HTTP/1.1\\r\\nHost: plain.test\\r\\n\\r\\nGET /missing HTTP/1.1\\r\\nHost: plain.test\\r\\n\\r\\nGET /small HTTP/1.1\\r\\nHost: plain.test\\r\\nConnection: close\\r\\n\\r\\n');`);
  assert.deepEqual(
    pipelined,
    { statuses: ["200", "404", "200"], order: ['"ok":true', "not found", '"ok":true'] },
    "pipelined requests on plain http are answered in order"
  );
  ok("pipelining: three requests written at once on plain http are answered in order, and Connection: close ends it");

  const errors = await guest(`${GET}
(async () => {
  const pick = (r) => (r.error ? { error: r.error } : { status: r.status, body: JSON.parse(r.body.toString() || 'null') });
  console.log(JSON.stringify({
    nocors: pick(await get('https://registry.test/nocors')),
    elsewhere: pick(await get('https://elsewhere.test/small')),
    post: pick(await get('https://registry.test/small', { method: 'POST', body: 'x' })),
    reset: pick(await get('https://registry.test/reset')),
    midfail: pick(await get('https://registry.test/midfail')),
    hang: pick(await get('https://registry.test/hang')),
    relayed: await get('https://nocors.test/nocors').then((r) => ({ status: r.status, body: r.body.toString() })),
  }));
})();`);
  const errorOf = (key: string): { status: number; body: { error: string } } =>
    errors[key] as { status: number; body: { error: string } };
  assert.equal(errorOf("nocors").status, 502);
  assert.match(errorOf("nocors").body.error, /CORS refused it/);
  assert.equal(errorOf("elsewhere").status, 403);
  assert.match(errorOf("elsewhere").body.error, /elsewhere\.test is not on the network allowlist/);
  assert.equal(errorOf("post").status, 403);
  assert.match(errorOf("post").body.error, /POST is not an allowed method/);
  assert.equal(errorOf("reset").status, 502);
  assert.deepEqual(
    errors["midfail"],
    { error: "ECONNRESET" },
    "a body that fails midway resets the guest's connection"
  );
  assert.equal(errorOf("hang").status, 504);
  assert.deepEqual(
    errors["relayed"],
    { status: 200, body: "no cors here" },
    "a host on the server relay list goes through the embedder's relay"
  );
  assert.ok(
    events.some((event) => event.kind === "blocked" && event.url === "https://elsewhere.test/small"),
    "a refused request reaches the embedder as a blocked event"
  );
  ok(
    "errors: CORS failure 502, unlisted host 403, POST 403, upstream reset 502, mid-body failure ECONNRESET, no headers 504; the server relay reaches a CORS-less host"
  );

  const flow = await guest(`${GET}
const https2 = require('node:https');
const crypto = require('node:crypto');
(async () => {
  const slowReader = await new Promise((resolve) => https2.get('https://registry.test/big', (res) => {
    const hash = crypto.createHash('sha256');
    let first = true;
    res.on('data', (d) => {
      hash.update(d);
      if (first) { first = false; res.pause(); setTimeout(() => res.resume(), 1000); }
    });
    res.on('end', () => resolve(hash.digest('hex')));
  }));
  const started = Date.now();
  const marks = [];
  await new Promise((resolve) => https2.get('https://registry.test/slow', (res) => { res.on('data', () => marks.push(Date.now() - started)); res.on('end', resolve); }));
  console.log(JSON.stringify({ slowReader, firstMs: marks[0], lastMs: marks.at(-1) }));
})();`);
  assert.equal(flow["slowReader"], BIG_SHA, "a reader that pauses for a second still gets every byte");
  assert.ok(
    Number(flow["lastMs"]) - Number(flow["firstMs"]) > 500,
    `a slow server's chunks stream through rather than arriving at once: first ${flow["firstMs"]} ms, last ${flow["lastMs"]} ms`
  );
  ok(
    `backpressure: a paused reader gets 4 MiB intact (relay waited on a full guest buffer ${relay?.stats.shortGives ?? 0} times in all); a slow server's body streams, first byte at ${flow["firstMs"]} ms, last at ${flow["lastMs"]} ms`
  );

  const abortsBefore = seen.abortedAt.length;
  const aborted = await guest(`
const https = require('node:https');
const req = https.get('https://registry.test/abortable', (res) => { res.once('data', () => { req.destroy(); setTimeout(() => console.log(JSON.stringify({ destroyed: true })), 1500); }); });
req.on('error', () => undefined);`);
  assert.deepEqual(aborted, { destroyed: true });
  await withTimeout(
    (async () => {
      while (seen.abortedAt.length === abortsBefore) await new Promise((resolve) => setTimeout(resolve, 20));
    })(),
    5_000,
    "the upstream response being aborted"
  );
  ok("abort: a guest that destroys its request aborts the fetch, and the server sees its response closed");

  const refused = await guest(`
const net = require('node:net');
const tls = require('node:tls');
const https = require('node:https');
const server = net.createServer((s) => s.end()).listen(4443, '127.0.0.1', () => {
  const socket = tls.connect(4443, '127.0.0.1');
  socket.on('error', (error) => {
    server.close();
    let created;
    try { https.createServer({ key: 'k', cert: 'c' }); created = 'yes'; } catch (e) { created = e.code + ' ' + e.message; }
    console.log(JSON.stringify({ loopback: error.code, message: error.message, server: created }));
  });
});`);
  // Loopback is inside the kernel, so TLS there is real (OpenSSL in node-native.wasm), never the relay: a peer that is no TLS server fails as in Node.
  assert.deepEqual(refused, {
    loopback: "ECONNRESET",
    message: "Client network socket disconnected before secure TLS connection was established",
    server: "ERR_OSSL_PEM_NO_START_LINE error:0480006C:PEM routines::no start line"
  });
  ok("TLS to a guest on loopback is real TLS and never reaches the relay; a bad server key fails as in Node");

  {
    // The shared package cache: a registry tarball it holds never reaches fetch; anything else does.
    events.length = 0;
    cacheAnswers.length = 0;
    const fetchesBefore = relay?.stats.fetches ?? 0;
    const got = await guest(`${GET}
(async () => {
  const cached = await get('${CACHED_TARBALL}');
  const other = await get('https://registry.npmjs.org/other/-/other-1.0.0.tgz');
  const head = await get('${CACHED_TARBALL}', { method: 'HEAD' });
  console.log(JSON.stringify({ cached: { status: cached.status, type: cached.headers['content-type'], sha: require('node:crypto').createHash('sha256').update(cached.body).digest('hex') }, other: other.status, head: head.status }));
})();`);
    assert.deepEqual(got, {
      cached: {
        status: 200,
        type: "application/octet-stream",
        sha: crypto.createHash("sha256").update(CACHED_BYTES).digest("hex")
      },
      other: 404,
      head: 404
    });
    assert.deepEqual(
      cacheAnswers,
      [CACHED_TARBALL, "https://registry.npmjs.org/other/-/other-1.0.0.tgz"],
      "the relay asks the cache about each GET (it alone knows what it holds), never a HEAD"
    );
    assert.equal(
      (relay?.stats.fetches ?? 0) - fetchesBefore,
      2,
      "the cached tarball did not reach fetch; the miss and the HEAD did"
    );
    const served = events.find((event) => event.kind === "fetched" && event.url === CACHED_TARBALL);
    assert.ok(served?.kind === "fetched" && served.cache === "hit" && served.bytes === CACHED_BYTES.byteLength);
    ok(
      "the shared package cache: a tarball it holds is served without fetch (cache: hit); a miss and a HEAD go to fetch"
    );
  }

  await withTimeout(
    (async () => {
      while ((relay?.open ?? 0) > 0) await new Promise((resolve) => setTimeout(resolve, 20));
    })(),
    5_000,
    `the relay forgetting every connection (${relay?.open} open)`
  );
  ok(`the relay holds no connection once the guests exit (${relay?.stats.fetches} fetches in all)`);
} finally {
  clearInterval(keepAlive);
  host.kernel.server.stop();
  await serving.catch(() => undefined);
  server.closeAllConnections();
  server.close();
}
