/**
 * The network gateway from a Studio page in Chrome (docs/design/network.md): a program in the
 * kernel's terminal talks to a server outside over TCP, its frames crossing from the kernel worker
 * on the runtime origin to the app page and into the page's WebSocket. Playwright answers that
 * WebSocket with the Node gateway, so the server is this process's and nothing leaves the machine;
 * Core's side of it is tested in crates/nuriteo-server (tests/project_realtime_ws.rs).
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";

import { NodeGateway } from "../../../../packages/browser-host/src/net/node-gateway.ts";
import {
  buildFixture,
  followTerminal,
  kernelScreen,
  openTerminal,
  privateContext,
  startServer,
  studioReady,
  type,
  until,
  waitForPrompt
} from "./kernel-terminal-harness.ts";

/** Ends after its client has, with what it got in capitals. */
const shout = net.createServer({ allowHalfOpen: true }, (socket) => {
  const parts: Buffer[] = [];
  socket.on("data", (part: Buffer) => parts.push(part));
  socket.on("end", () => socket.end(Buffer.concat(parts).toString().toUpperCase()));
});
await once(shout.listen(0, "127.0.0.1"), "listening");
const { port } = shout.address() as net.AddressInfo;

const server = await startServer(await buildFixture());
const browser = await privateContext();
const opened: string[] = [];
const closers: (() => void)[] = [];
try {
  await browser.context.routeWebSocket(/\/network$/u, (socket) => {
    opened.push(new URL(socket.url()).pathname);
    const gateway = new NodeGateway(
      {
        postMessage: (frame) => socket.send(Buffer.from(frame as ArrayBuffer)),
        on: (_event, listener) =>
          socket.onMessage((message) => listener(new Uint8Array(Buffer.from(message as Buffer)).buffer)),
        close: () => void socket.close()
      },
      { rules: { allow: ["198.51.100.7:7"] }, route: () => ({ host: "127.0.0.1", port }) }
    );
    closers.push(() => gateway.close());
  });
  const page = await browser.context.newPage();
  const program = (host: string): string =>
    `node -e "const s=require('net').connect(7,'${host}',()=>s.end('from the kernel'));s.on('data',d=>console.log('<'+d+'>'));s.on('error',e=>console.log('<'+e.code+'>'))"`;
  const open = async (query: string): Promise<void> => {
    await page.goto(`${server.origin}/?${query}`);
    await studioReady(page);
    await openTerminal(page);
    await kernelScreen(page);
    await followTerminal(page);
    await waitForPrompt(page);
  };

  await open("network=on");
  assert.deepEqual(opened, [], "no WebSocket before a program uses the network");
  await until(page, await type(page, program("198.51.100.7")), /<FROM THE KERNEL>/u);
  assert.equal(opened.length, 1);
  assert.match(opened[0] ?? "", /^\/api\/v1\/workspaces\/(users|organizations)\/[^/]+\/projects\/[^/]+\/network$/u);
  await until(page, await type(page, program("169.254.169.254")), /<EACCES>/u);
  await until(page, await type(page, "cat /etc/resolv.conf"), /nameserver 10\.0\.2\.3/u);
  assert.equal(opened.length, 1, "one WebSocket carries every connection");
  console.log("  ok a program in the Studio's kernel reaches a server the gateway opens, and no other");

  await open("network=off");
  await until(page, await type(page, program("198.51.100.7")), /nuriteo fetch relay/u);
  await until(page, await type(page, "cat /etc/resolv.conf"), /nameserver 127\.0\.0\.1/u);
  assert.equal(opened.length, 1, "without the gateway the page opens no WebSocket");
  console.log("  ok without the gateway the fetch relay answers, and the page opens no WebSocket");
} finally {
  for (const close of closers) close();
  await browser.close();
  await server.close();
  shout.close();
}
