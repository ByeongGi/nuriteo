// net over tcp_wrap and pipe_wrap: each case runs on host Node and on the layer, and every process's
// output must match. Usage: node packages/node-layer/test/net/tcp.test.ts [--only <name>]
import assert from "node:assert/strict";

import { openSession } from "../harness.ts";
import type { Case, ProcOutput } from "./compare.ts";
import { MEET, onHost, onLayer } from "./compare.ts";

const MiB = 1 << 20;

const echoServer = `${MEET}
const net = require('node:net');
const server = net.createServer((socket) => {
  socket.pipe(socket);
  socket.on('end', () => console.log('server: client ended'));
  socket.on('close', () => { console.log('server: socket closed', socket.bytesRead === socket.bytesWritten); server.close(); });
});
server.on('close', () => console.log('server: closed'));
server.listen(0, process.argv[2], () => {
  const { family, address, port } = server.address();
  console.log('server: listening', family, address);
  publish('port', String(port));
});
`;

const echoClient = `${MEET}
const net = require('node:net');
const [host, total] = [process.argv[2], Number(process.argv[3])];
waitFor('port').then((port) => {
  let sent = 0, received = 0, intact = true, waits = 0;
  const socket = net.connect(Number(port), host, () => {
    console.log('client: connected', socket.remoteFamily, socket.remoteAddress, socket.remotePort === Number(port));
    pump();
  });
  function pump() {
    while (sent < total) {
      const n = Math.min(65536, total - sent);
      const chunk = Buffer.allocUnsafe(n);
      for (let i = 0; i < n; i++) chunk[i] = (sent + i) % 251;
      sent += n;
      if (!socket.write(chunk)) { waits++; socket.once('drain', pump); return; }
    }
    socket.end();
  }
  socket.on('data', (data) => {
    for (let i = 0; i < data.length; i++) if (data[i] !== (received + i) % 251) intact = false;
    received += data.length;
  });
  socket.on('end', () => console.log('client: received', received, 'intact', intact, 'waited for drain', waits > 0));
  socket.on('close', (hadError) => console.log('client: closed', hadError, socket.bytesWritten));
});
`;

const errors = `
const net = require('node:net');
const show = (label, error) => console.log(label, error.code, error.syscall, error.errno === -require('node:os').constants.errno[error.code], error.message.replace(/\\d{4,5}/g, 'PORT'));
const freePort = () => new Promise((resolve) => {
  const probe = net.createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});
(async () => {
  const port = await freePort();
  await new Promise((resolve) => net.connect(port, '127.0.0.1').on('error', (error) => { show('refused', error); resolve(); }));

  const first = net.createServer();
  await new Promise((resolve) => first.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => net.createServer().listen(first.address().port, '127.0.0.1').on('error', (error) => { show('in use', error); resolve(); }));
  const wildcard = net.createServer();
  await new Promise((resolve) => wildcard.listen(0, resolve));
  await new Promise((resolve) => net.createServer().listen(wildcard.address().port).on('error', (error) => { show('in use ::', error); resolve(); }));
  first.close();
  wildcard.close();

  await new Promise((resolve) => {
    const server = net.createServer((socket) => socket.resetAndDestroy());
    server.listen(0, '127.0.0.1', () => {
      const client = net.connect(server.address().port, '127.0.0.1');
      client.on('error', (error) => { show('reset', error); server.close(resolve); });
    });
  });

  await new Promise((resolve) => {
    const server = net.createServer((socket) => socket.destroy());
    server.listen(0, '127.0.0.1', () => {
      const client = net.connect({ port: server.address().port, host: '127.0.0.1', allowHalfOpen: true });
      client.on('error', () => {});
      client.on('end', () => {
        const keepWriting = () => client.write(Buffer.alloc(1024), (error) => {
          if (!error) return setTimeout(keepWriting, 5);
          console.log('write after peer closed', error.syscall, ['EPIPE', 'ECONNRESET'].includes(error.code));
          server.close(resolve);
        });
        keepWriting();
      });
    });
  });

  const bad = net.connect({ port: 1, host: '127.0.0.1', localAddress: '127.0.0.1', localPort: port });
  await new Promise((resolve) => bad.on('error', (error) => { show('refused with local bind', error); resolve(); }));
})();
`;

const halfClose = `
const net = require('node:net');
const server = net.createServer({ allowHalfOpen: true }, (socket) => {
  let got = '';
  socket.setEncoding('utf8');
  socket.on('data', (data) => (got += data));
  socket.on('end', () => {
    console.log('server: end after', JSON.stringify(got), 'writable', socket.writable);
    socket.end('reply after your end');
  });
  socket.on('close', () => server.close());
});
server.listen(0, '127.0.0.1', () => {
  const client = net.connect({ port: server.address().port, host: '127.0.0.1', allowHalfOpen: true }, () => client.end('hello'));
  let reply = '';
  client.setEncoding('utf8');
  client.on('finish', () => console.log('client: finish, readable', client.readable));
  client.on('data', (data) => (reply += data));
  client.on('end', () => console.log('client: end with', JSON.stringify(reply)));
  client.on('close', () => console.log('client: close'));
});
`;

const unix = `
const fs = require('node:fs');
const net = require('node:net');
(async () => {
  const server = net.createServer((socket) => socket.end('pong:' + socket.remoteAddress));
  await new Promise((resolve) => server.listen('echo.sock', resolve));
  console.log('listening on', server.address(), fs.statSync('echo.sock').isSocket());
  const reply = await new Promise((resolve) => {
    let text = '';
    const client = net.connect('echo.sock', () => console.log('connected', client.remoteAddress));
    client.setEncoding('utf8').on('data', (data) => (text += data)).on('end', () => resolve(text));
  });
  console.log('reply', reply);
  await new Promise((resolve) => net.createServer().listen('echo.sock').on('error', (error) => { console.log('in use', error.code, error.syscall, error.message); resolve(); }));
  await new Promise((resolve) => server.close(resolve));
  console.log('path after close', fs.existsSync('echo.sock'));
  await new Promise((resolve) => net.connect('missing.sock').on('error', (error) => { console.log('missing', error.code, error.syscall, error.message); resolve(); }));
  await new Promise((resolve) => net.createServer().listen('no/such/dir.sock').on('error', (error) => { console.log('bad dir', error.code, error.syscall); resolve(); }));
})();
`;

const options = `
const net = require('node:net');
const server = net.createServer({ noDelay: true, keepAlive: true }, (socket) => {
  console.log('server sees', socket.remoteFamily, socket.remoteAddress, socket.localAddress, socket.localPort === server.address().port);
  socket.end('x'.repeat(100));
});
server.listen(0, () => {
  const { family, address } = server.address();
  console.log('default listen', family, address);
  const client = net.connect(server.address().port, '127.0.0.1');
  client.setNoDelay(true);
  client.setKeepAlive(true, 1000);
  client.on('connect', () => console.log('client', client.localAddress, client.remoteAddress, typeof client.localPort));
  client.on('data', () => {});
  client.on('end', () => {
    console.log('bytesRead', client.bytesRead, 'bytesWritten', client.bytesWritten);
    server.unref();
    setTimeout(() => console.log('still running: the unref\\'d server does not hold the process'), 10).unref();
  });
});
const v6 = net.createServer().listen(0, '::1', () => {
  const v4client = net.connect(v6.address().port, '127.0.0.1').on('error', (error) => { console.log('v4 to ::1-only', error.code); v6.close(); });
});
`;

const CASES: readonly Case[] = [
  {
    name: "echo-127.0.0.1",
    files: { "server.js": echoServer, "client.js": echoClient },
    procs: [{ main: "server.js", args: ["127.0.0.1"] }, { main: "client.js", args: ["127.0.0.1", String(5 * MiB)] }],
    timeoutMs: 60_000
  },
  {
    name: "echo-::1",
    files: { "server.js": echoServer, "client.js": echoClient },
    procs: [{ main: "server.js", args: ["::1"] }, { main: "client.js", args: ["::1", String(5 * MiB)] }],
    timeoutMs: 60_000
  },
  { name: "errors", files: { "main.js": errors }, procs: [{ main: "main.js" }] },
  { name: "half-close", files: { "main.js": halfClose }, procs: [{ main: "main.js" }] },
  { name: "unix", files: { "main.js": unix }, procs: [{ main: "main.js" }] },
  { name: "options", files: { "main.js": options }, procs: [{ main: "main.js" }] }
];

/** Where host Node on macOS and Linux Node differ for reasons outside the layer. */
const HOST_DIFFERENCES: Readonly<Record<string, (output: string) => string>> = {};

const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : undefined;
const session = await openSession();
let passed = 0;
const failures: string[] = [];
try {
  for (const c of CASES) {
    if (only !== undefined && c.name !== only) continue;
    const [host, layer] = await Promise.all([onHost(c), onLayer(session, c)]);
    const normalize = HOST_DIFFERENCES[c.name] ?? ((output: string) => output);
    const view = (outputs: readonly ProcOutput[]) => outputs.map((output) => ({ code: output.code, stdout: normalize(output.stdout), stderr: output.stderr }));
    try {
      assert.deepEqual(view(layer), view(host));
      passed += 1;
      console.log(`  ok ${c.name}`);
    } catch (error) {
      failures.push(c.name);
      console.log(`  FAIL ${c.name}\n${error instanceof Error ? error.message : String(error)}`);
    }
  }
} finally {
  await session.close();
}
console.log(`tcp: ${passed} passed, ${failures.length} failed${failures.length > 0 ? ` (${failures.join(", ")})` : ""}`);
if (failures.length > 0) process.exitCode = 1;
