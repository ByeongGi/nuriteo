// The kernel worker's inbound network service, from a thread outside the worker: KernelNetClient
// connects to a guest net.createServer through the worker's `net` command, without a browser.
// Covers bytes both ways, backpressure both ways, half-close, resets, refusal, and port events.
import assert from "node:assert/strict";

import { ConnectionRefused, KernelNetClient } from "../../../browser-host/src/net/connection.ts";
import type { KernelConnection } from "../../../browser-host/src/net/connection.ts";
import type { PortEvent } from "../../../browser-host/src/kernel/kernel-host.ts";
import { withTimeout } from "../../../protocol/test/kernel-channel/harness.ts";
import { openSession } from "../harness.ts";

const PORT = 7070;
const BIG = 16 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const SERVER = `
const net = require('node:net');
const state = { bigWritten: 0, bigDone: false, sinkStarted: false, sinkReceived: 0, resets: 0 };
const server = net.createServer((socket) => {
  socket.on('error', (error) => { if (error.code === 'ECONNRESET') state.resets += 1; });
  let head = '';
  const onHead = (chunk) => {
    head += chunk.toString('latin1');
    const nl = head.indexOf('\\n');
    if (nl < 0) return;
    socket.off('data', onHead);
    const [command, arg] = head.slice(0, nl).split(' ');
    const rest = Buffer.from(head.slice(nl + 1), 'latin1');
    handle(socket, command, Number(arg), rest);
  };
  socket.on('data', onHead);
});
function handle(socket, command, arg, rest) {
  if (command === 'big') {
    const chunk = Buffer.alloc(65536);
    const pump = () => {
      while (state.bigWritten < arg) {
        for (let i = 0; i < chunk.length; i++) chunk[i] = (state.bigWritten + i) % 251;
        state.bigWritten += chunk.length;
        if (!socket.write(chunk)) return socket.once('drain', pump);
      }
      socket.end(() => { state.bigDone = true; });
    };
    return pump();
  }
  if (command === 'status') return socket.end(JSON.stringify(state));
  if (command === 'sink') {
    socket.pause();
    state.sinkReceived = rest.length;
    setTimeout(() => {
      state.sinkStarted = true;
      socket.on('data', (data) => { state.sinkReceived += data.length; });
      socket.on('end', () => socket.end(String(state.sinkReceived)));
      socket.resume();
    }, arg);
    return;
  }
  if (command === 'halfclose') {
    socket.on('data', () => undefined);
    socket.on('end', () => socket.end('saw end'));
    return;
  }
  if (command === 'reset') return socket.resetAndDestroy();
  if (command === 'hold') return;
  if (command === 'exit') { socket.end('bye'); server.close(); neighbour.close(); return; }
}
server.listen(${PORT}, '127.0.0.1');
const neighbour = net.createServer((socket) => socket.end('neighbour'));
neighbour.listen(${PORT + 2}, '127.0.0.1');
`;

async function readAll(connection: KernelConnection): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of connection.readable) chunks.push(chunk);
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

async function ask(net: KernelNetClient, line: string): Promise<string> {
  const connection = await net.connect(PORT);
  await connection.write(encoder.encode(`${line}\n`));
  connection.end();
  return decoder.decode(await readAll(connection));
}

type State = { bigWritten: number; bigDone: boolean; sinkStarted: boolean; sinkReceived: number; resets: number };
const status = async (net: KernelNetClient): Promise<State> => JSON.parse(await ask(net, "status")) as State;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const session = await openSession();
const net = new KernelNetClient(await session.kernel.client.netPort());
const events: PortEvent[] = [];
net.onPortEvent((event) => events.push(event));
try {
  await session.plumber.writeFiles({ "/workspace/inbound-server.js": SERVER });
  const guest = session.run({ argv: ["/workspace/inbound-server.js"], timeoutMs: 120_000 });
  await withTimeout(
    (async () => {
      while (
        ![PORT, PORT + 2].every((port) =>
          events.some((event) => event.listening && event.addr.family === "inet" && event.addr.port === port)
        )
      )
        await delay(5);
    })(),
    30_000,
    "the guest's port event"
  );
  const listed = await net.listeners();
  assert.ok(
    listed.some(
      (event) => event.addr.family === "inet" && event.addr.address === "127.0.0.1" && event.addr.port === PORT
    ),
    "listeners() names the guest's socket"
  );
  console.log("  ok a port event and listeners() name the guest's listener");

  await assert.rejects(
    net.connect(PORT + 1),
    (error: unknown) => error instanceof ConnectionRefused && error.errno === 111
  );
  console.log("  ok connecting where nothing listens is refused with ECONNREFUSED");

  const neighbour = await net.connect(PORT + 2);
  neighbour.end();
  assert.equal(decoder.decode(await readAll(neighbour)), "neighbour");
  const bound = new KernelNetClient(await session.kernel.client.netPort(PORT));
  const boundEvents: PortEvent[] = [];
  bound.onPortEvent((event) => boundEvents.push(event));
  assert.deepEqual(
    (await bound.listeners()).map((event) => (event.addr.family === "unix" ? 0 : event.addr.port)),
    [PORT]
  );
  await assert.rejects(
    bound.connect(PORT + 2),
    (error: unknown) => error instanceof ConnectionRefused && error.errno === 111
  );
  assert.ok((await ask(bound, "status")).startsWith("{"), "the bound port still reaches its own listener");
  console.log("  ok a port granted for one guest port lists and reaches that port alone; its neighbour is refused");

  const big = await net.connect(PORT);
  await big.write(encoder.encode(`big ${BIG}\n`));
  await delay(1_500);
  const stalled = await status(net);
  assert.ok(
    !stalled.bigDone && stalled.bigWritten < BIG / 2,
    `a reader that does not read stalls the guest's write: ${JSON.stringify(stalled)}`
  );
  const started = performance.now();
  const bytes = await readAll(big);
  const ms = performance.now() - started;
  assert.equal(bytes.byteLength, BIG);
  for (let i = 0; i < bytes.byteLength; i += 4093) assert.equal(bytes[i], i % 251, `byte ${i}`);
  big.end();
  assert.equal(await big.done, "closed");
  console.log(
    `  ok 16 MiB down with the guest stalled at ${stalled.bigWritten} bytes while unread, then ${(BIG / 1048576 / (ms / 1000)).toFixed(1)} MiB/s`
  );

  const sink = await net.connect(PORT);
  await sink.write(encoder.encode("sink 1500\n"));
  let wrote = 0;
  const upload = (async () => {
    const chunk = new Uint8Array(65_536).fill(7);
    while (wrote < BIG) {
      await sink.write(chunk.slice());
      wrote += chunk.byteLength;
    }
    sink.end();
  })();
  await delay(1_000);
  const before = await status(net);
  assert.ok(
    !before.sinkStarted && wrote < BIG / 2,
    `a guest that does not read stalls the uploader: wrote ${wrote}, ${JSON.stringify(before)}`
  );
  await upload;
  assert.equal(decoder.decode(await readAll(sink)), String(BIG + 0), "the guest received every uploaded byte");
  console.log(
    `  ok 16 MiB up with the uploader stalled at ${wrote < BIG ? "<" : ""}${(before.sinkReceived / 1024) | 0} KiB taken while the guest paused`
  );

  const half = await net.connect(PORT);
  await half.write(encoder.encode("halfclose\nsome bytes"));
  half.end();
  assert.equal(decoder.decode(await readAll(half)), "saw end");
  assert.equal(await half.done, "closed");
  console.log("  ok half-close: the guest reads end of stream, answers, and both ends close");

  const reset = await net.connect(PORT);
  await reset.write(encoder.encode("reset\n"));
  await assert.rejects(readAll(reset), /reset/);
  assert.equal(await reset.done, "reset");
  console.log("  ok a guest reset errors the reader");

  const held = await net.connect(PORT);
  await held.write(encoder.encode("hold\n"));
  const resetsBefore = (await status(net)).resets;
  held.reset();
  await withTimeout(
    (async () => {
      while ((await status(net)).resets === resetsBefore) await delay(20);
    })(),
    5_000,
    "the guest seeing ECONNRESET"
  );
  console.log("  ok a client reset reaches the guest as ECONNRESET");

  const many = await Promise.all(Array.from({ length: 50 }, () => ask(net, "status")));
  assert.ok(
    many.every((text) => text.startsWith("{")),
    "50 concurrent connections each got an answer"
  );
  console.log("  ok 50 concurrent connections");

  assert.equal(await ask(net, "exit"), "bye");
  const exited = await guest;
  assert.equal(exited.code, 0, exited.stderr);
  await withTimeout(
    (async () => {
      while (!events.some((event) => !event.listening && event.addr.family === "inet" && event.addr.port === PORT))
        await delay(5);
    })(),
    5_000,
    "the port going away"
  );
  assert.equal((await net.listeners()).length, 0);
  assert.ok(
    boundEvents.length > 0 && boundEvents.every((event) => event.addr.family !== "unix" && event.addr.port === PORT),
    "the bound port hears only its own port's events"
  );
  bound.close();
  console.log("  ok the listener closing reaches the client as a port event");
} finally {
  net.close();
  await session.close();
}
