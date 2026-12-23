/**
 * What a hostile guest can reach through the outbound relay in Chrome. The relay fetches from the
 * page's origin, outside the process worker's CSP, so its policy is the only guard: the page's own
 * site, loopback and private hosts (`localhost`, `*.localhost`, RFC 1918, link-local, ULA) are
 * refused even when an embedder lists them, and a loopback address never leaves the kernel.
 */
import assert from "node:assert/strict";

import { check } from "../report.ts";
import { openSession } from "./harness.ts";
import { startFakeRegistry } from "./npm-registry.ts";

const lan = await startFakeRegistry("registry.localhost");
const session = await openSession(
  {
    network: {
      policy: { allow: ["registry.npmjs.org", "registry.localhost", "127.0.0.1", "localhost", "169.254.169.254"] }
    }
  },
  {},
  { ignoreHTTPSErrors: true }
);
const { page } = session;
const appHost = new URL(session.server.url).host;

const PROBE = `
const net = require('node:net');
const https = require('node:https');
/** A plain request through the relay: the connection goes to an address outside the kernel, the Host header names the target. */
const raw = (address, host) => new Promise((resolve) => {
  const socket = net.connect(80, address);
  let text = '';
  socket.on('data', (d) => (text += d));
  socket.on('error', (e) => resolve('error ' + e.code));
  socket.on('end', () => resolve(text.split('\\r\\n')[0] + ' ' + (/"error":"([^"]*)"/.exec(text) || [])[1]));
  socket.end('GET /runtime/manifest.json HTTP/1.1\\r\\nHost: ' + host + '\\r\\nConnection: close\\r\\n\\r\\n');
});
const tls = (url) => new Promise((resolve) => https.get(url, (res) => { let t = ''; res.on('data', (d) => (t += d)); res.on('end', () => resolve(res.statusCode + ' ' + JSON.parse(t).error)); }).on('error', (e) => resolve('error ' + e.code)));
(async () => {
  const out = {
    appOrigin: await raw('198.18.0.1', '${appHost}'),
    appOriginByName: await raw('198.18.0.1', 'localhost:${appHost.split(":")[1]}'),
    lanRegistry: await tls('${lan.url}'),
    rfc1918: await raw('192.168.1.1', '192.168.1.1'),
    metadata: await raw('169.254.169.254', '169.254.169.254'),
    ipv6Loopback: await raw('fd00::1', '[::1]:${appHost.split(":")[1]}'),
    loopbackStaysInKernel: await fetch('http://${appHost}/runtime/manifest.json').then((r) => 'status ' + r.status, (e) => 'error ' + (e.cause && e.cause.code)),
  };
  console.log(JSON.stringify(out));
})();
`;

try {
  await page.evaluate(([file, text]) => window.vk.write(file, text), ["/workspace/reach.js", PROBE] as const);
  const run = await page.evaluate(() => window.vk.node(["/workspace/reach.js"]));
  assert.deepEqual(run.status, { kind: "exited", code: 0 }, run.stderr);
  const reach = JSON.parse(run.stdout) as Record<string, string>;
  const site = appHost.split(":")[0];
  assert.equal(
    reach["appOrigin"],
    `HTTP/1.1 403 Forbidden ${site} is on the page's own site (${site}), which guests may not reach`
  );
  assert.equal(
    reach["appOriginByName"],
    "HTTP/1.1 403 Forbidden localhost is a loopback or private-network host, which guests may not reach"
  );
  assert.equal(
    reach["lanRegistry"],
    "403 registry.localhost is a loopback or private-network host, which guests may not reach"
  );
  assert.equal(
    reach["rfc1918"],
    "HTTP/1.1 403 Forbidden 192.168.1.1 is a loopback or private-network host, which guests may not reach"
  );
  assert.equal(
    reach["metadata"],
    "HTTP/1.1 403 Forbidden 169.254.169.254 is a loopback or private-network host, which guests may not reach"
  );
  assert.equal(
    reach["ipv6Loopback"],
    "HTTP/1.1 403 Forbidden ::1 is a loopback or private-network host, which guests may not reach"
  );
  assert.equal(
    reach["loopbackStaysInKernel"],
    "error ECONNREFUSED",
    "the page's own address is the kernel's loopback, where nothing listens"
  );
  assert.equal(lan.requests.length, 0, "nothing reached the private-network server");
  const events = await page.evaluate(() => window.vk.takeNetEvents());
  assert.ok(
    events.length === 6 && events.every((event) => event.kind === "blocked" && event.status === 403),
    JSON.stringify(events)
  );
  check(
    "through the relay a guest reaches neither the page's site, localhost, *.localhost, RFC 1918, link-local metadata, nor IPv6 loopback, even with each on the allowlist; the page's address is the kernel's own loopback"
  );
} finally {
  await session.close();
  await lan.close();
}
