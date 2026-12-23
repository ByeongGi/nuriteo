// The preview's HTTP client (GuestHttp) against a guest's HTTPS server: a port whose plaintext
// request gets no answer is tried over TLS (tls-client.ts, the guest's own OpenSSL), and from then
// on spoken to over TLS; a plaintext server beside it is never tried.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";

import type { PortEvent } from "../../../browser-host/src/kernel/kernel-host.ts";
import { KernelNetClient } from "../../../browser-host/src/net/connection.ts";
import { GuestHttp } from "../../../browser-host/src/net/guest-http.ts";
import { tlsClients } from "../../../browser-host/src/net/tls-client.ts";
import { withTimeout } from "../../../protocol/test/kernel-channel/harness.ts";
import { nativeModule, openSession } from "../harness.ts";

const HTTPS_PORT = 7443;
const HTTP_PORT = 7080;
const keys = new URL("../../third_party/node/test/fixtures/keys/", import.meta.url);
const read = (name: string): string => fs.readFileSync(new URL(name, keys), "utf8");

const SERVER = `
const https = require('node:https');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
let tlsErrors = 0;
const secure = https.createServer({ key: fs.readFileSync('/workspace/k/key.pem'), cert: fs.readFileSync('/workspace/k/cert.pem') }, (req, res) => {
  if (req.url === '/big') {
    const total = 3 * 1024 * 1024;
    const chunk = Buffer.alloc(65536);
    let sent = 0;
    const pump = () => {
      while (sent < total) {
        for (let i = 0; i < chunk.length; i++) chunk[i] = (sent + i) % 251;
        sent += chunk.length;
        if (!res.write(chunk)) return res.once('drain', pump);
      }
      res.end();
    };
    return pump();
  }
  if (req.url === '/echo') {
    const hash = crypto.createHash('sha256');
    req.on('data', (d) => hash.update(d));
    req.on('end', () => res.end(JSON.stringify({ sha256: hash.digest('hex'), proto: req.socket.getProtocol(), alpn: req.socket.alpnProtocol, sni: req.socket.servername })));
    return;
  }
  if (req.url === '/errors') return res.end(String(tlsErrors));
  res.end('secure hello ' + req.method + ' ' + req.socket.getProtocol());
});
secure.on('tlsClientError', () => { tlsErrors += 1; });
secure.listen(${HTTPS_PORT});
http.createServer((req, res) => res.end('plain hello')).listen(${HTTP_PORT});
`;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const session = await openSession();
const net = new KernelNetClient(await session.kernel.client.netPort());
const events: PortEvent[] = [];
net.onPortEvent((event) => events.push(event));
const http = new GuestHttp(net, { tls: tlsClients(nativeModule) });
const text = async (
  port: number,
  target: string,
  init: { method?: string; body?: Uint8Array } = {}
): Promise<string> => {
  const response = await http.request(port, {
    method: init.method ?? "GET",
    target,
    headers: [],
    body: init.body ?? null
  });
  return new Response(response.body).text();
};
try {
  await session.plumber.writeFiles({
    "/workspace/https-server.js": SERVER,
    "/workspace/k/key.pem": read("agent1-key.pem"),
    "/workspace/k/cert.pem": read("agent1-cert.pem")
  });
  const guest = session.run({ argv: ["/workspace/https-server.js"], timeoutMs: 120_000 });
  await withTimeout(
    (async () => {
      const listening = (port: number): boolean =>
        events.some((event) => event.listening && event.addr.family !== "unix" && event.addr.port === port);
      while (!(listening(HTTPS_PORT) && listening(HTTP_PORT))) await delay(5);
    })(),
    30_000,
    "the guest's port events"
  );

  assert.equal(await text(HTTP_PORT, "/"), "plain hello");
  assert.equal(
    await text(HTTPS_PORT, "/"),
    "secure hello GET TLSv1.3",
    "the first request finds out the port speaks TLS"
  );
  const connectsBefore = http.stats.connects;
  assert.equal(await text(HTTPS_PORT, "/again"), "secure hello GET TLSv1.3");
  assert.equal(http.stats.connects, connectsBefore, "later requests reuse the TLS connection");
  const body = crypto.randomBytes(200_000);
  const echo = JSON.parse(await text(HTTPS_PORT, "/echo", { method: "POST", body: new Uint8Array(body) })) as Record<
    string,
    unknown
  >;
  assert.deepEqual(echo, {
    sha256: crypto.createHash("sha256").update(body).digest("hex"),
    proto: "TLSv1.3",
    alpn: "http/1.1",
    sni: "localhost"
  });
  const big = new Uint8Array(
    await (
      await http
        .request(HTTPS_PORT, { method: "GET", target: "/big", headers: [] })
        .then((response) => new Response(response.body))
    ).arrayBuffer()
  );
  assert.equal(big.byteLength, 3 * 1024 * 1024);
  assert.ok(
    big.every((byte, i) => byte === i % 251),
    "3 MiB over TLS byte for byte"
  );
  assert.equal(await text(HTTPS_PORT, "/errors"), "1", "only the first, plaintext attempt failed on the TLS server");
  assert.equal(await text(HTTP_PORT, "/plain-again"), "plain hello");
  console.log(
    "ok guest-https: the preview client finds a guest's https port, speaks TLS 1.3 to it (POST 200 kB, GET 3 MiB), and leaves plaintext ports alone"
  );
  await guest.catch(() => undefined);
} finally {
  net.close();
  await session.close();
}
