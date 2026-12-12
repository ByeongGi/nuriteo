/**
 * The grant the Studio hands a preview origin, in Chrome through the kernel frame, while two
 * servers listen in the same project: Vite on 5173 (the pane's port) and a neighbour on 4100.
 * The net port bound to 5173 lists 5173 alone and is refused 4100. Skips without the React
 * fixture's node_modules (VK_VITE_REACT).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { buildFixture, followTerminal, kernelScreen, openTerminal, profileContext, SCRATCH, seed, STANDINS, STANDINS_PATH, startServer, studioReady, waitForPrompt } from "./kernel-terminal-harness.ts";

const REACT_FIXTURE = process.env["VK_VITE_REACT"] ?? "/private/tmp/claude-501/s/683499648818/scratchpad/vk-node-wasi/vite-react";
if (!fs.existsSync(path.join(REACT_FIXTURE, "node_modules/@rolldown/binding-wasm32-wasi/package.json"))) {
  // A test that cannot find its inputs fails; a skip that exits 0 reads as a pass.
  console.error(`kernel preview grant browser test cannot run: no React fixture with node_modules under ${REACT_FIXTURE} (set VK_VITE_REACT)`);
  process.exit(1);
}
const { PORT, PROJECT, REACT, startDevServer, writeSources } = await import("./kernel-preview-harness.ts");
const NEIGHBOUR = 4100;

const fixtureRoot = await buildFixture();
const server = await startServer(fixtureRoot);
const profile = path.join(SCRATCH, "profiles", "preview-grant");
fs.rmSync(profile, { recursive: true, force: true });
const browser = await profileContext(profile);
try {
  const page = await browser.context.newPage();
  await page.goto(`${server.origin}/?preview=on&project=${PROJECT}`);
  await studioReady(page);
  await openTerminal(page);
  await kernelScreen(page);
  await followTerminal(page);
  await waitForPrompt(page);
  await writeSources(page);
  await seed(page, path.join(REACT, "node_modules"), "/workspace/node_modules");
  await page.evaluate(([file, text]) => window.__kernelJourney.kernel?.workbench?.writeFile(file, new TextEncoder().encode(text)), [STANDINS_PATH, STANDINS] as const);
  await startDevServer(page);
  await page.evaluate(async () => window.__kernelJourney.kernel?.terminal(2, { cols: 80, rows: 24 }));
  await page.evaluate(async (port) => (await window.__kernelJourney.kernel?.terminal(2, { cols: 80, rows: 24 }))?.input(`node -e "require('node:http').createServer((request, response) => response.end('neighbour')).listen(${port}, '127.0.0.1')"\r`), NEIGHBOUR);
  await page.waitForFunction(([own, other]) => window.__kernelJourney.kernel?.getPorts().join() === `${other},${own}`, [PORT, NEIGHBOUR] as const, { timeout: 60_000 });
  const probe = await page.evaluate(async ([own, other]) => {
    const port = await window.__kernelJourney.kernel?.netPort(own);
    if (port === undefined) throw new Error("no kernel");
    port.start();
    const ask = (message: Record<string, unknown>, transfer: Transferable[] = []) =>
      new Promise<{ kind: string; listeners?: { addr: { port: number } }[] }>((resolve) => {
        const listen = (event: MessageEvent) => {
          if (event.data?.id !== message["id"]) return;
          port.removeEventListener("message", listen);
          resolve(event.data);
        };
        port.addEventListener("message", listen);
        port.postMessage(message, transfer);
      });
    const listeners = await ask({ kind: "listeners", id: 1 });
    const conn = new MessageChannel();
    const refused = await ask({ kind: "connect", id: 2, port: other, conn: conn.port2 }, [conn.port2]);
    port.close();
    return { listening: (listeners.listeners ?? []).map((event) => event.addr.port), other: refused.kind };
  }, [PORT, NEIGHBOUR] as const);
  assert.deepEqual(probe.listening, [PORT], "the grant lists the pane's port alone though two servers listen");
  assert.equal(probe.other, "refused", "the neighbour server is refused");
  console.log("  ok with two servers listening in the project, the preview's grant sees and reaches its own guest port only");
} finally {
  await browser.close();
  await server.close();
}
console.log("kernel preview grant browser test ok (1 check)");
