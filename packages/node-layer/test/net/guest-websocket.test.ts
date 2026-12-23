// GuestWebSocket against a guest WebSocket echo server (node:http upgrade with hand-written
// RFC 6455 server framing) through the kernel worker's inbound network service.
import assert from "node:assert/strict";

import type { PortEvent } from "../../../browser-host/src/kernel/kernel-host.ts";
import { KernelNetClient } from "../../../browser-host/src/net/connection.ts";
import { GuestWebSocket, installWebSocketShim } from "../../../browser-host/src/net/guest-websocket.ts";
import { withTimeout } from "../../../protocol/test/kernel-channel/harness.ts";
import { openSession } from "../harness.ts";

const PORT = 7072;

const SERVER = `
const http = require('node:http');
const crypto = require('node:crypto');
const server = http.createServer((req, res) => res.end('plain'));
function frame(opcode, payload) {
  const length = payload.length;
  const head = length < 126 ? Buffer.from([0x80 | opcode, length]) : length < 65536 ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 255]) : Buffer.concat([Buffer.from([0x80 | opcode, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(length)); return b; })()]);
  return Buffer.concat([head, payload]);
}
server.on('upgrade', (req, socket) => {
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\nSec-WebSocket-Protocol: echo\\r\\n\\r\\n');
  socket.write(frame(1, Buffer.from('hello ' + req.headers.host + ' ' + req.headers.origin)));
  socket.write(frame(9, Buffer.from('are you there')));
  let buffer = Buffer.alloc(0);
  let parts = [];
  socket.on('data', (data) => {
    buffer = Buffer.concat([buffer, data]);
    for (;;) {
      if (buffer.length < 2) return;
      let length = buffer[1] & 127, at = 2;
      if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); at = 4; }
      else if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); at = 10; }
      if (buffer.length < at + 4 + length) return;
      const mask = buffer.subarray(at, at + 4);
      const payload = Buffer.from(buffer.subarray(at + 4, at + 4 + length)).map((byte, i) => byte ^ mask[i & 3]);
      const fin = (buffer[0] & 0x80) !== 0, opcode = buffer[0] & 15;
      buffer = buffer.subarray(at + 4 + length);
      if (opcode === 10) { socket.write(frame(1, Buffer.from('pong ' + payload.toString()))); continue; }
      if (opcode === 8) { socket.end(frame(8, payload)); if (payload.length >= 2 && payload.readUInt16BE(0) === 4000) server.close(); return; }
      parts.push({ opcode, payload });
      if (!fin) continue;
      const whole = Buffer.concat(parts.map((part) => part.payload));
      const kind = parts[0].opcode;
      parts = [];
      const half = whole.length >> 1;
      socket.write(Buffer.concat([frameFragment(kind, whole.subarray(0, half), false), frameFragment(0, whole.subarray(half), true)]));
    }
  });
});
function frameFragment(opcode, payload, fin) {
  const f = frame(opcode, payload);
  if (!fin) f[0] &= 0x7f;
  return f;
}
server.listen(${PORT});
`;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function nextMessage(socket: EventTarget): Promise<MessageEvent> {
  return withTimeout(
    new Promise<MessageEvent>((resolve) =>
      socket.addEventListener("message", (event) => resolve(event as MessageEvent), { once: true })
    ),
    10_000,
    "a message"
  );
}

const session = await openSession();
const net = new KernelNetClient(await session.kernel.client.netPort());
const events: PortEvent[] = [];
net.onPortEvent((event) => events.push(event));
try {
  await session.plumber.writeFiles({ "/workspace/ws-server.js": SERVER });
  const guest = session.run({ argv: ["/workspace/ws-server.js"], timeoutMs: 120_000 });
  await withTimeout(
    (async () => {
      while (!events.some((event) => event.listening && event.addr.family !== "unix" && event.addr.port === PORT))
        await delay(5);
    })(),
    30_000,
    "the guest's port event"
  );

  const scope = { WebSocket: globalThis.WebSocket, location: { href: "http://p5173.preview.localhost:9000/app/" } };
  const shim = installWebSocketShim(scope, {
    portOf: (url) => (url.hostname === "p5173.preview.localhost" ? PORT : undefined),
    connect: (port) => net.connect(port)
  });
  const socket = new scope.WebSocket("/hmr?token=1", "echo");
  assert.ok(socket instanceof GuestWebSocket, "a socket aimed at the preview's host goes to the guest");
  assert.equal(socket.readyState, 0);
  assert.throws(() => socket.send("too early"), /still connecting/);
  const greeting = nextMessage(socket);
  let opened = 0;
  socket.onopen = () => (opened += 1);
  await withTimeout(new Promise((resolve) => socket.addEventListener("open", resolve, { once: true })), 10_000, "open");
  assert.deepEqual(
    [socket.readyState, socket.protocol, opened, socket.url],
    [1, "echo", 1, "ws://p5173.preview.localhost:9000/hmr?token=1"]
  );
  assert.equal(
    (await greeting).data,
    `hello localhost:${PORT} http://localhost:${PORT}`,
    "the guest sees Host and Origin as localhost:<port>"
  );
  assert.equal((await nextMessage(socket)).data, "pong are you there", "a ping is answered with its payload");

  const text = nextMessage(socket);
  socket.send("héllo, fragmented");
  assert.equal((await text).data, "héllo, fragmented", "text round-trips through continuation frames");

  socket.binaryType = "arraybuffer";
  const big = new Uint8Array(200_000).map((_value, index) => index % 253);
  const binary = nextMessage(socket);
  socket.send(big);
  assert.ok(socket.bufferedAmount >= big.byteLength, "bufferedAmount counts what is not yet written");
  const echoed = (await binary).data as ArrayBuffer;
  assert.ok(
    echoed instanceof ArrayBuffer &&
      echoed.byteLength === big.byteLength &&
      new Uint8Array(echoed).every((byte, index) => byte === index % 253),
    "binary as ArrayBuffer"
  );
  assert.equal(socket.bufferedAmount, 0);

  socket.binaryType = "blob";
  const blob = nextMessage(socket);
  socket.send(new Blob(["blob body"]));
  const received = (await blob).data as Blob;
  assert.ok(received instanceof Blob);
  assert.equal(await received.text(), "blob body");
  console.log("  ok open, protocol, text, binary as ArrayBuffer and Blob, ping, fragments, bufferedAmount");

  const native = new scope.WebSocket("ws://127.0.0.1:1/elsewhere");
  assert.ok(!(native instanceof GuestWebSocket), "a socket aimed elsewhere uses the real WebSocket");
  native.onerror = () => undefined;
  console.log("  ok other sockets pass through to the real WebSocket");

  const closed = withTimeout(
    new Promise<CloseEvent>((resolve) =>
      socket.addEventListener("close", (event) => resolve(event as CloseEvent), { once: true })
    ),
    10_000,
    "close"
  );
  socket.close(4000, "done");
  assert.equal(socket.readyState, 2);
  const event = await closed;
  assert.deepEqual(
    [event.code, event.reason, event.wasClean, socket.readyState],
    [4000, "done", true, 3],
    "a clean close echoes the code and reason"
  );
  console.log("  ok a clean close with code and reason");

  shim.restore();
  assert.equal(scope.WebSocket, globalThis.WebSocket);
  assert.equal((await guest).code, 0);
} finally {
  net.close();
  await session.close();
}
