// http over tcp_wrap and http_parser, server and client in separate processes, compared with host
// Node. Usage: node packages/node-layer/test/net/http.test.ts [--only <name>]
import type { Case } from "./compare.ts";
import { MEET, runCases } from "./compare.ts";

const server = `${MEET}
const http = require('node:http');
const BIG = 5 * 1024 * 1024;
const server = http.createServer((req, res) => {
  if (req.url === '/hello') return res.end('hello ' + req.method);
  if (req.url === '/chunked') {
    res.write('one,');
    setTimeout(() => { res.write('two,'); res.end('three'); }, 5);
    return;
  }
  if (req.url === '/big') {
    const chunk = Buffer.alloc(65536);
    let sent = 0;
    res.setHeader('content-length', BIG);
    const pump = () => {
      while (sent < BIG) {
        for (let i = 0; i < chunk.length; i++) chunk[i] = (sent + i) % 251;
        sent += chunk.length;
        if (!res.write(chunk)) return res.once('drain', pump);
      }
      res.end();
    };
    return pump();
  }
  if (req.url === '/echo') {
    let length = 0, sum = 0;
    req.on('data', (data) => { length += data.length; for (const byte of data) sum = (sum + byte) % 65521; });
    req.on('end', () => res.end(JSON.stringify({ length, sum, expect: req.headers.expect ?? null })));
    return;
  }
  if (req.url === '/native') {
    // Runs inside the parser's execute(): zlib and the digests share its node-native.wasm instance,
    // and 8 MiB through gzip grows that memory while the parser is on the wasm stack.
    const zlib = require('node:zlib');
    const crypto = require('node:crypto');
    const data = Buffer.alloc(8 * 1024 * 1024);
    for (let i = 0; i < data.length; i++) data[i] = (i * 7919) % 253;
    const packed = zlib.gzipSync(data);
    const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
    return res.end(JSON.stringify({ data: digest(data), roundTrip: digest(zlib.gunzipSync(packed)) === digest(data), headers: Object.keys(req.headers).length }));
  }
  if (req.url === '/close') { res.end('bye'); server.close(() => console.log('server closed')); return; }
  res.statusCode = 404;
  res.end();
});
server.on('checkContinue', (req, res) => { console.log('checkContinue', req.url); res.writeContinue(); server.emit('request', req, res); });
server.on('upgrade', (req, socket, head) => {
  console.log('upgrade', req.headers.upgrade, head.length);
  socket.write('HTTP/1.1 101 Switching Protocols\\r\\nConnection: Upgrade\\r\\nUpgrade: raw\\r\\n\\r\\n');
  socket.on('data', (data) => socket.write(data.toString().toUpperCase()));
  socket.on('end', () => socket.end());
});
server.listen(0, '127.0.0.1', () => publish('port', String(server.address().port)));
`;

const client = `${MEET}
const http = require('node:http');
const net = require('node:net');
const scrub = (text) => text.replace(/Date: .*\\r\\n/g, '');
function request(port, options, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, ...options }, (res) => {
      const chunks = [];
      res.on('data', (data) => chunks.push(data));
      res.on('end', () => resolve({ res, body: Buffer.concat(chunks), socket: req.socket }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
waitFor('port').then(async (text) => {
  const port = Number(text);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const first = await request(port, { path: '/hello', agent });
  const second = await request(port, { path: '/hello', agent, method: 'POST' });
  console.log('keep-alive', first.body.toString(), second.body.toString(), first.res.headers.connection, 'reused', first.socket === second.socket);
  agent.destroy();

  const chunked = await request(port, { path: '/chunked' });
  console.log('chunked', chunked.res.headers['transfer-encoding'], chunked.body.toString());

  const upload = Buffer.alloc(1024 * 1024 + 7, 'x');
  const echoed = await request(port, { path: '/echo', method: 'POST' }, upload);
  console.log('post 1 MiB', echoed.body.toString());

  const native = await request(port, { path: '/native', headers: { 'x-one': '1', 'x-two': '2' } });
  console.log('native in a request handler', native.body.toString());

  const big = await request(port, { path: '/big' });
  let intact = true;
  for (let i = 0; i < big.body.length; i++) if (big.body[i] !== i % 251) { intact = false; break; }
  console.log('get 5 MiB', big.res.headers['content-length'], big.body.length, intact);

  await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/echo', method: 'PUT', headers: { expect: '100-continue', 'content-length': 4 } }, (res) => {
      let body = '';
      res.on('data', (data) => (body += data)).on('end', () => { console.log('100-continue response', res.statusCode, body); resolve(); });
    });
    req.on('continue', () => { console.log('continue'); req.end('data'); });
  });

  const pipelined = await new Promise((resolve) => {
    let received = '';
    const socket = net.connect(port, '127.0.0.1', () =>
      socket.write('GET /hello HTTP/1.1\\r\\nHost: a\\r\\n\\r\\nPOST /echo HTTP/1.1\\r\\nHost: a\\r\\nContent-Length: 3\\r\\n\\r\\nabcGET /chunked HTTP/1.1\\r\\nHost: a\\r\\nConnection: close\\r\\n\\r\\n'));
    socket.setEncoding('latin1').on('data', (data) => (received += data)).on('end', () => resolve(received));
  });
  console.log('pipelined', JSON.stringify(scrub(pipelined)));

  await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, headers: { connection: 'Upgrade', upgrade: 'raw' } });
    req.on('upgrade', (res, socket, head) => {
      console.log('upgraded', res.statusCode, res.headers.upgrade, head.length);
      let reply = '';
      socket.setEncoding('utf8').on('data', (data) => (reply += data)).on('end', () => { console.log('raw reply', reply); resolve(); });
      socket.end('ping over the raw socket');
    });
    req.end();
  });

  const malformed = await new Promise((resolve) => {
    let received = '';
    const socket = net.connect(port, '127.0.0.1', () => socket.write('NOT HTTP AT ALL\\r\\n\\r\\n'));
    socket.setEncoding('latin1').on('data', (data) => (received += data)).on('end', () => resolve(received)).on('error', () => resolve('error:' + received));
  });
  console.log('malformed', JSON.stringify(scrub(malformed)));

  http.get({ host: '127.0.0.1', port, path: '/close' }, (res) => res.resume().on('end', () => console.log('closed', res.statusCode)));
});
`;

const CASES: readonly Case[] = [
  {
    name: "http",
    files: { "server.js": server, "client.js": client },
    procs: [{ main: "server.js" }, { main: "client.js" }],
    timeoutMs: 60_000
  }
];

await runCases("http", CASES);
