/**
 * The preview in Chrome against a guest `http.createServer`: an iframe on the port's preview
 * origin renders the guest's page, and fetches from inside it reach the guest through the
 * preview service worker and the kernel.
 */
import assert from "node:assert/strict";

import { check } from "../../../module-loader/test/report.ts";
import { openPreviewSession } from "./harness.ts";

const PORT = 3000;

const SERVER = `
const http = require('node:http');
let connections = 0;
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/') {
    res.setHeader('content-type', 'text/html');
    return res.end('<!doctype html><html><head><title>guest</title></head><body><h1 id="t">hello from the guest</h1></body></html>');
  }
  if (url.pathname === '/connections') return res.end(String(connections));
  res.statusCode = 404;
  res.end('no ' + url.pathname);
});
server.on('connection', () => { connections += 1; });
server.listen(${PORT});
`;

const session = await openPreviewSession();
const { page } = session;
try {
  await page.evaluate(([file, text]) => window.vk.write(file, text), ["/workspace/http-server.js", SERVER] as const);
  await page.evaluate(() => window.vk.spawnNode(["/workspace/http-server.js"], { log: "/tmp/http-server.log" }));
  await page.evaluate((port) => window.preview.open(port), PORT);
  const frame = await session.frame(PORT);
  await frame.waitForSelector("#t", { timeout: 60_000 });
  assert.equal(await frame.textContent("#t"), "hello from the guest");
  check("an iframe on the preview origin renders the guest's page");
} catch (error) {
  console.log(session.console.join("\n"));
  console.log(await page.evaluate(() => window.vk.readText("/tmp/http-server.log")).catch(() => ""));
  throw error;
} finally {
  await session.close();
}
