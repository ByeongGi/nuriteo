// Real npm packages over the layer's sockets, compared with host Node: ws (server and client in two
// processes), sirv, the static file server Vite's dev server uses, and HTTP/2's two common users:
// gRPC (@grpc/grpc-js, client and server in two processes) and undici speaking h2c to node:http2.
// Usage: node packages/node-layer/test/net/packages.test.ts [--only <name>]
import fs from "node:fs";
import path from "node:path";

import { requireTree } from "../../../module-loader/test/browser/test-inputs.ts";
import type { Case } from "./compare.ts";
import { MEET, runCases } from "./compare.ts";

/** tests/fixtures/node-layer-net-packages, installed from its pinned tarballs by `pnpm fetch:test-inputs`. */
const PACKAGES = requireTree("node-layer-net-packages");

function tree(root: string, prefix = ""): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of fs.readdirSync(path.join(root, prefix), { withFileTypes: true })) {
    const rel = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) Object.assign(files, tree(root, rel));
    else if (entry.isFile()) files[rel] = fs.readFileSync(path.join(root, rel), "utf8");
  }
  return files;
}

const modules = tree(PACKAGES, "node_modules");
/** tests/fixtures/node-layer-http2-packages: @grpc/grpc-js with its proto loader, and undici. */
const http2Modules = tree(requireTree("node-layer-http2-packages"), "node_modules");

const greeterProto = `
syntax = "proto3";
package demo;
service Greeter {
  rpc SayHello (HelloRequest) returns (HelloReply);
  rpc Count (CountRequest) returns (stream Num);
  rpc Sum (stream Num) returns (Num);
  rpc Echo (stream Num) returns (stream Num);
}
message HelloRequest { string name = 1; bytes blob = 2; }
message HelloReply { string message = 1; int32 blob_length = 2; }
message CountRequest { int32 upto = 1; }
message Num { int64 value = 1; }
`;

/** Each line the gRPC server prints follows one call the client makes after the previous one ended. */
const grpcServer = `${MEET}
const grpc = require('@grpc/grpc-js');
const loader = require('@grpc/proto-loader');
const demo = grpc.loadPackageDefinition(loader.loadSync('greeter.proto', { longs: Number, keepCase: true, defaults: true })).demo;
const server = new grpc.Server();
server.addService(demo.Greeter.service, {
  SayHello(call, callback) {
    console.log('SayHello', call.request.name, call.metadata.get('x-trace')[0] ?? '-', call.request.blob.length);
    if (call.request.name === 'nobody') {
      const metadata = new grpc.Metadata();
      metadata.set('x-why', 'unknown');
      return callback({ code: grpc.status.NOT_FOUND, details: 'no such greeter', metadata });
    }
    call.sendMetadata(new grpc.Metadata());
    callback(null, { message: 'Hello ' + call.request.name, blob_length: call.request.blob.length });
  },
  Count(call) {
    console.log('Count', call.request.upto);
    for (let i = 1; i <= call.request.upto; i++) call.write({ value: i * i });
    call.end();
  },
  Sum(call, callback) {
    let total = 0;
    call.on('data', (num) => (total += num.value));
    call.on('end', () => { console.log('Sum', total); callback(null, { value: total }); });
  },
  Echo(call) {
    call.on('data', (num) => call.write({ value: -num.value }));
    call.on('end', () => { console.log('Echo ended'); call.end(); });
  },
});
server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (error, port) => {
  if (error) throw error;
  publish('port', String(port));
});
waitFor('done').then(() => server.tryShutdown(() => console.log('server shut down')));
`;

const grpcClient = `${MEET}
const grpc = require('@grpc/grpc-js');
const loader = require('@grpc/proto-loader');
const demo = grpc.loadPackageDefinition(loader.loadSync('greeter.proto', { longs: Number, keepCase: true, defaults: true })).demo;
const unary = (client, request, metadata) => new Promise((resolve) => client.SayHello(request, metadata, { deadline: Date.now() + 10000 }, (error, reply) => resolve({ error, reply })));
waitFor('port').then(async (port) => {
  const client = new demo.Greeter('127.0.0.1:' + port, grpc.credentials.createInsecure());
  const metadata = new grpc.Metadata();
  metadata.set('x-trace', 'abc');
  const hello = await unary(client, { name: 'layer', blob: Buffer.alloc(256 * 1024, 7) }, metadata);
  console.log('SayHello', hello.error, hello.reply.message, hello.reply.blob_length);
  const missing = await unary(client, { name: 'nobody' }, new grpc.Metadata());
  console.log('error', missing.error.code === grpc.status.NOT_FOUND, missing.error.details, missing.error.metadata.get('x-why')[0]);
  const squares = await new Promise((resolve) => {
    const values = [];
    client.Count({ upto: 5 }).on('data', (num) => values.push(num.value)).on('end', () => resolve(values));
  });
  console.log('Count', squares.join(','));
  const sum = await new Promise((resolve) => {
    const call = client.Sum((error, reply) => resolve(error ?? reply.value));
    for (let i = 1; i <= 100; i++) call.write({ value: i });
    call.end();
  });
  console.log('Sum', sum);
  const echoed = await new Promise((resolve) => {
    const values = [];
    const call = client.Echo();
    call.on('data', (num) => { values.push(num.value); if (values.length < 3) call.write({ value: values.length + 1 }); else call.end(); });
    call.on('end', () => resolve(values));
    call.write({ value: 1 });
  });
  console.log('Echo', echoed.join(','));
  client.close();
  publish('done', '1');
});
`;

/** undici with h2c (prior knowledge) against node:http2, with a body each way. */
const undiciServer = `${MEET}
const http2 = require('node:http2');
const server = http2.createServer();
server.on('stream', (stream, headers) => {
  console.log('stream', headers[':method'], headers[':path'], headers['user-agent'] === undefined ? '-' : 'ua');
  let length = 0;
  stream.on('data', (data) => (length += data.length));
  stream.on('end', () => {
    stream.respond({ ':status': 200, 'content-type': 'application/json' });
    stream.end(JSON.stringify({ path: headers[':path'], length }));
  });
});
server.listen(0, '127.0.0.1', () => publish('port', String(server.address().port)));
waitFor('done').then(() => server.close(() => console.log('server closed')));
`;

const undiciClient = `${MEET}
const { Client, fetch, request } = require('undici');
waitFor('port').then(async (port) => {
  const origin = 'http://127.0.0.1:' + port;
  const agent = new Client(origin, { h2Options: { useH2c: true } });
  const got = await request(origin + '/one', { dispatcher: agent });
  console.log('request', got.statusCode, got.headers['content-type'], await got.body.text());
  const posted = await request(origin + '/upload', { dispatcher: agent, method: 'POST', body: Buffer.alloc(3 * 1024 * 1024 + 1, 1) });
  console.log('post', posted.statusCode, await posted.body.text());
  const fetched = await fetch(origin + '/fetch', { dispatcher: agent });
  console.log('fetch', fetched.status, fetched.headers.get('content-type'), await fetched.text());
  const parallel = await Promise.all([1, 2, 3].map((i) => request(origin + '/p' + i, { dispatcher: agent }).then((res) => res.body.json())));
  console.log('parallel', parallel.map((body) => body.path).join(','));
  await agent.close();
  publish('done', '1');
});
`;

const wsServer = `${MEET}
const { WebSocketServer } = require('ws');
const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
server.on('listening', () => publish('port', String(server.address().port)));
server.on('connection', (socket, req) => {
  console.log('server: connection', req.url, req.headers['sec-websocket-protocol']);
  socket.on('message', (data, isBinary) => {
    if (!isBinary) {
      const text = data.toString();
      console.log('server: text', text);
      if (text === 'bye') return socket.close(4000, 'done');
      return socket.send(text.toUpperCase());
    }
    let sum = 0;
    for (const byte of data) sum = (sum + byte) % 65521;
    console.log('server: binary', data.length, sum);
    socket.send(data, { binary: true });
  });
  socket.on('ping', (data) => console.log('server: ping', data.toString()));
  socket.on('close', (code, reason) => {
    console.log('server: close', code, reason.toString());
    server.close(() => console.log('server: closed'));
  });
});
`;

const wsClient = `${MEET}
const WebSocket = require('ws');
waitFor('port').then((port) => {
  const socket = new WebSocket('ws://127.0.0.1:' + port + '/hmr', 'vite-hmr');
  const big = Buffer.alloc(1024 * 1024 + 3);
  for (let i = 0; i < big.length; i++) big[i] = i % 251;
  socket.on('open', () => {
    console.log('client: open', socket.protocol);
    socket.ping('are you there');
    socket.send('hello');
  });
  socket.on('pong', (data) => console.log('client: pong', data.toString()));
  socket.on('message', (data, isBinary) => {
    if (!isBinary) {
      console.log('client: text', data.toString());
      return socket.send(big);
    }
    let intact = data.length === big.length;
    for (let i = 0; intact && i < data.length; i++) intact = data[i] === big[i];
    console.log('client: binary back', data.length, intact);
    socket.send('bye');
  });
  socket.on('close', (code, reason) => console.log('client: close', code, reason.toString()));
});
`;

const sirvServer = `${MEET}
const http = require('node:http');
const sirv = require('sirv');
fs.mkdirSync('public/assets', { recursive: true });
fs.writeFileSync('public/index.html', '<!doctype html><title>hi</title><script src="/assets/app.js"></script>');
fs.writeFileSync('public/assets/app.js', 'console.log("app")\\n'.repeat(20000));
fs.writeFileSync('public/assets/style.css', 'body { color: red }');
const serve = sirv('public', { etag: true, dev: false });
const server = http.createServer((req, res) => serve(req, res, () => { res.statusCode = 404; res.end('not found'); }));
server.listen(0, '127.0.0.1', () => publish('port', String(server.address().port)));
waitFor('done').then(() => server.close(() => console.log('server closed')));
`;

const sirvClient = `${MEET}
const http = require('node:http');
const get = (port, path, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
  http.request({ host: '127.0.0.1', port, path, headers, method }, (res) => {
    const chunks = [];
    res.on('data', (data) => chunks.push(data)).on('end', () => resolve({ res, body: Buffer.concat(chunks) }));
  }).on('error', reject).end();
});
const show = (label, { res, body }) => console.log(label, res.statusCode, res.headers['content-type'], res.headers['content-length'], res.headers['content-range'] ?? '-', typeof res.headers.etag, body.length);
waitFor('port').then(async (text) => {
  const port = Number(text);
  show('index', await get(port, '/'));
  const app = await get(port, '/assets/app.js');
  show('app.js', app);
  show('conditional', await get(port, '/assets/app.js', { 'if-none-match': app.res.headers.etag }));
  show('range', await get(port, '/assets/app.js', { range: 'bytes=100-199' }));
  show('head', await get(port, '/assets/style.css', {}, 'HEAD'));
  show('missing', await get(port, '/nope.js'));
  publish('done', '1');
});
`;

const CASES: readonly Case[] = [
  {
    name: "ws",
    files: { ...modules, "server.js": wsServer, "client.js": wsClient },
    procs: [{ main: "server.js" }, { main: "client.js" }],
    timeoutMs: 60_000
  },
  {
    name: "sirv",
    files: { ...modules, "server.js": sirvServer, "client.js": sirvClient },
    procs: [{ main: "server.js" }, { main: "client.js" }],
    timeoutMs: 60_000
  },
  {
    name: "grpc",
    files: { ...http2Modules, "greeter.proto": greeterProto, "server.js": grpcServer, "client.js": grpcClient },
    procs: [{ main: "server.js" }, { main: "client.js" }],
    timeoutMs: 60_000
  },
  {
    name: "undici-h2c",
    files: { ...http2Modules, "server.js": undiciServer, "client.js": undiciClient },
    procs: [{ main: "server.js" }, { main: "client.js" }],
    timeoutMs: 60_000
  }
];

await runCases("net packages", CASES);
