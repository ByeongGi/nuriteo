/**
 * The Studio's preview pane on the virtual kernel with a guest HTTPS server, in Chrome through the
 * product's preview origin (kernel-preview-origin.ts, preview-worker-main.ts): a plain HTTP server
 * shows without the preview worker fetching node-native.wasm; a guest `https.createServer` with a
 * fixed certificate (Node's own test key pair: no Node API makes a certificate) shows once the
 * worker finds its port closes plaintext requests and speaks TLS to it, and a POST round-trips;
 * then the plain server is shown again, still without the TLS module on its origin.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import type { Page } from "@playwright/test";

import {
  buildFixture,
  followTerminal,
  kernelScreen,
  openTerminal,
  paneFrame,
  profileContext,
  SCRATCH,
  screen,
  startServer,
  studioReady,
  type,
  waitForPrompt
} from "./kernel-terminal-harness.ts";
import { PROJECT } from "./kernel-preview-harness.ts";

const SECURE = 4200;
const PLAIN = 4300;
const NATIVE = "/__vk_preview/node-native.wasm";
const keys = new URL("../../../../packages/node-layer/third_party/node/test/fixtures/keys/", import.meta.url);

const PLAIN_SERVER = `require('node:http').createServer((req, res) => {
  res.setHeader('content-type', 'text/html');
  res.end('<!doctype html><html><head><title>plain</title></head><body><h1 id="t">plain hello</h1></body></html>');
}).listen(${PLAIN}, '127.0.0.1');
`;
const SECURE_SERVER = `const crypto = require('node:crypto');
const fs = require('node:fs');
require('node:https').createServer({ key: fs.readFileSync('/workspace/https-key.pem'), cert: fs.readFileSync('/workspace/https-cert.pem') }, (req, res) => {
  if (req.url === '/echo') {
    const hash = crypto.createHash('sha256');
    let length = 0;
    req.on('data', (d) => { length += d.length; hash.update(d); });
    req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ method: req.method, length, sha256: hash.digest('hex'), proto: req.socket.getProtocol() })); });
    return;
  }
  res.setHeader('content-type', 'text/html');
  res.end('<!doctype html><html><head><title>secure</title></head><body><h1 id="t">secure hello</h1></body></html>');
}).listen(${SECURE}, '127.0.0.1');
`;

let checks = 0;
const check = (name: string): void => {
  checks += 1;
  console.log(`  ok ${name}`);
};

/** The pane's frame once it shows `port`'s preview origin and its page has `text` in `#t`. */
async function shown(page: Page, port: number, text: string) {
  await page
    .waitForFunction(
      (p) =>
        new RegExp(`-p${p}\\.`, "u").test(
          document.querySelector('section[aria-label="미리보기"] iframe')?.getAttribute("src") ?? ""
        ),
      port,
      { timeout: 60_000 }
    )
    .catch(async (error: unknown) => {
      const pane = await page.locator('section[aria-label="미리보기"]').innerText().catch(String);
      throw new Error(
        `the pane never showed port ${port}: pane ${JSON.stringify(pane.slice(0, 300))}, ports ${await page.evaluate(() => window.__kernelJourney.kernel?.getPorts().join())}, terminal ${JSON.stringify((await screen(page)).slice(-400))}`,
        { cause: error }
      );
    });
  const frame = await paneFrame(page);
  await frame
    .waitForFunction((expected) => document.querySelector("#t")?.textContent === expected, text, {
      polling: 100,
      timeout: 60_000
    })
    .catch(async (error: unknown) => {
      throw new Error(
        `the pane never showed ${JSON.stringify(text)} for port ${port}: ${await frame.evaluate(() => document.body?.innerText.slice(0, 400)).catch(String)}`,
        { cause: error }
      );
    });
  return frame;
}

/** Sends `input` to terminal tab `id`'s shell, as the grant test drives its second tab. */
async function input(page: Page, id: number, text: string): Promise<void> {
  await page.evaluate(
    async ([tab, bytes]) => (await window.__kernelJourney.kernel?.terminal(tab, { cols: 80, rows: 24 }))?.input(bytes),
    [id, text] as const
  );
}

const fixtureRoot = await buildFixture();
const server = await startServer(fixtureRoot);
const profile = path.join(SCRATCH, "profiles", "preview-https");
fs.rmSync(profile, { recursive: true, force: true });
const browser = await profileContext(profile);
const nativeHosts = (): string[] =>
  server.previewRequests
    .filter((request) => request.endsWith(NATIVE))
    .map((request) => request.slice(0, -NATIVE.length));
try {
  const page = await browser.context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(`${server.origin}/?preview=on&project=${PROJECT}`);
  await studioReady(page);
  await openTerminal(page);
  await kernelScreen(page);
  await followTerminal(page);
  await waitForPrompt(page);
  await page.evaluate(
    async (files) => {
      for (const [file, text] of files)
        await window.__kernelJourney.kernel?.workbench?.writeFile(file, new TextEncoder().encode(text));
    },
    [
      ["/workspace/plain.cjs", PLAIN_SERVER],
      ["/workspace/secure.cjs", SECURE_SERVER],
      ["/workspace/https-key.pem", fs.readFileSync(new URL("agent1-key.pem", keys), "utf8")],
      ["/workspace/https-cert.pem", fs.readFileSync(new URL("agent1-cert.pem", keys), "utf8")]
    ] as [string, string][]
  );

  await type(page, "node /workspace/plain.cjs");
  let frame = await shown(page, PLAIN, "plain hello");
  assert.deepEqual(nativeHosts(), [], "a plain server's preview does not fetch the TLS module");
  check("a plain HTTP server shows in the pane, and its preview worker does not fetch node-native.wasm");

  await input(page, 2, "node /workspace/secure.cjs\r");
  await page.waitForFunction(
    (ports) => window.__kernelJourney.kernel?.getPorts().join() === ports,
    `${SECURE},${PLAIN}`,
    { timeout: 60_000 }
  );
  // Stopping the shown server hands the pane to the one still listening, after the restart grace.
  await page.locator('[data-terminal-backend="kernel"] .xterm-helper-textarea').focus();
  await page.keyboard.press("Control+C");
  frame = await shown(page, SECURE, "secure hello");
  const posted = await frame.evaluate(async () => {
    const bytes = new Uint8Array(200_000).map((_value, index) => (index * 11) % 256);
    const expected = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    return {
      expected,
      seen: (await (await fetch("/echo", { method: "POST", body: bytes })).json()) as Record<string, unknown>
    };
  });
  assert.deepEqual(
    posted.seen,
    { method: "POST", length: 200_000, sha256: posted.expected, proto: "TLSv1.3" },
    "a POST reaches the HTTPS server whole, over TLS 1.3"
  );
  const fetched = nativeHosts();
  assert.ok(
    fetched.length >= 1 && fetched.every((host) => host.includes(`-p${SECURE}.`)),
    `only the HTTPS port's origin fetched node-native.wasm: ${JSON.stringify(fetched)}`
  );
  check(
    `a guest https.createServer shows in the pane and a 200 kB POST round-trips over TLS 1.3; the worker fetched node-native.wasm ${fetched.length} time(s), on that port's origin`
  );

  await type(page, "node /workspace/plain.cjs");
  await page.waitForFunction(
    (ports) => window.__kernelJourney.kernel?.getPorts().join() === ports,
    `${SECURE},${PLAIN}`,
    { timeout: 60_000 }
  );
  await input(page, 2, "\x03");
  frame = await shown(page, PLAIN, "plain hello");
  assert.ok(
    nativeHosts().every((host) => !host.includes(`-p${PLAIN}.`)),
    "the plain server's origin still never fetched the TLS module"
  );
  check("with the HTTPS server stopped, the plain server shows again, its origin still without the TLS module");

  assert.deepEqual(pageErrors, []);
} finally {
  await browser.close();
  await server.close();
}
console.log(`kernel preview https browser test ok (${checks} checks)`);
