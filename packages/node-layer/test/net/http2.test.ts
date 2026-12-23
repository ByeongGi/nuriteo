// node:http2 over tcp_wrap and the http2 binding, server and client in separate processes, compared
// with host Node. The `wire` cases check the bytes themselves against a hand-written HTTP/2 peer: a
// raw client against an http2 server, and an http2 client against a raw server, each printing the
// frames it received. Usage: node packages/node-layer/test/net/http2.test.ts [--only <name>]
import type { Case } from "./compare.ts";
import { MEET, runCases } from "./compare.ts";

/** Each line the server prints follows one request the client makes only after the previous one finished. */
const server = `${MEET}
const http2 = require('node:http2');
const { NGHTTP2_CANCEL, NGHTTP2_REFUSED_STREAM } = http2.constants;
const BIG = 5 * 1024 * 1024;
const fill = (buffer, from) => { for (let i = 0; i < buffer.length; i++) buffer[i] = (from + i) % 251; return buffer; };
const server = http2.createServer({ settings: { maxConcurrentStreams: 50 } });
server.on('session', (session) => {
  session.on('ping', (payload) => console.log('server ping', payload.toString()));
  session.on('remoteSettings', (settings) => { if (settings.initialWindowSize !== 65535) console.log('server sees client window', settings.initialWindowSize); });
});
server.on('stream', (stream, headers, flags) => {
  const path = headers[':path'];
  console.log('stream', headers[':method'], path, headers['x-test'] ?? '-', (flags & 1) ? 'end' : 'open');
  if (path === '/hello') {
    stream.respond({ ':status': 200, 'content-type': 'text/plain', 'x-reply': ['a', 'b'] });
    return stream.end('hello ' + headers[':method']);
  }
  if (path === '/echo') {
    let length = 0, sum = 0;
    stream.on('data', (data) => { length += data.length; for (const byte of data) sum = (sum + byte) % 65521; });
    stream.on('end', () => { stream.respond({ ':status': 200 }); stream.end(JSON.stringify({ length, sum })); });
    return;
  }
  if (path === '/big') {
    stream.respond({ ':status': 200, 'content-length': String(BIG) });
    let sent = 0;
    const pump = () => {
      while (sent < BIG) {
        const chunk = fill(Buffer.alloc(65536), sent);
        sent += chunk.length;
        if (!stream.write(chunk)) return stream.once('drain', pump);
      }
      stream.end();
    };
    return pump();
  }
  if (path === '/trailers') {
    stream.on('trailers', (trailers) => console.log('request trailers', trailers['x-sent']));
    stream.resume();
    stream.on('end', () => {
      stream.respond({ ':status': 200 }, { waitForTrailers: true });
      stream.on('wantTrailers', () => stream.sendTrailers({ 'x-checksum': 'abc123' }));
      stream.end('with trailers');
    });
    return;
  }
  if (path === '/info') {
    stream.additionalHeaders({ ':status': 103, link: '</style.css>; rel=preload' });
    stream.respond({ ':status': 200 });
    return stream.end('after early hints');
  }
  if (path === '/push') {
    stream.pushStream({ ':path': '/pushed.js' }, (error, push) => {
      if (error) return console.log('push failed', error.code);
      push.respond({ ':status': 200, 'content-type': 'text/javascript' });
      push.end('pushed body');
    });
    stream.respond({ ':status': 200 });
    return stream.end('main body');
  }
  if (path === '/reset') {
    stream.on('error', (error) => console.log('reset error', error.code));
    return stream.close(NGHTTP2_REFUSED_STREAM);
  }
  if (path === '/abort') {
    stream.respond({ ':status': 200 });
    stream.write('partial');
    stream.on('close', () => console.log('abort closed', stream.rstCode === NGHTTP2_CANCEL));
    return;
  }
  if (path === '/goaway') {
    stream.respond({ ':status': 200 });
    stream.end('bye');
    stream.session.goaway(0, 0, Buffer.from('opaque'));
    return;
  }
  if (path === '/close') {
    stream.respond({ ':status': 200 });
    stream.end('closing');
    server.close(() => console.log('server closed'));
    for (const other of [compat]) other.close();
    return;
  }
  stream.respond({ ':status': 404 });
  stream.end();
});
const compat = http2.createServer((req, res) => {
  console.log('compat', req.method, req.url, req.headers['x-test'], req.httpVersion, req.authority === undefined);
  let body = '';
  req.setEncoding('utf8').on('data', (data) => (body += data)).on('end', () => {
    res.setHeader('x-compat', 'yes');
    res.writeHead(201, { 'content-type': 'text/plain' });
    res.write('got ');
    res.end(body + ' ' + res.statusCode);
  });
});
server.listen(0, '127.0.0.1', () => compat.listen(0, '127.0.0.1', () => publish('ports', server.address().port + ' ' + compat.address().port)));
`;

const client = `${MEET}
const http2 = require('node:http2');
const { NGHTTP2_CANCEL } = http2.constants;
const show = (headers) => Object.entries(headers).filter(([name]) => name !== 'date').map(([name, value]) => name + '=' + value).sort().join(' ');
function request(session, headers, body, options) {
  return new Promise((resolve, reject) => {
    const req = session.request(headers, options);
    const result = { informational: [], chunks: [] };
    req.on('headers', (h) => result.informational.push(h[':status']));
    req.on('response', (h) => (result.headers = h));
    req.on('trailers', (t) => (result.trailers = t));
    req.on('data', (data) => result.chunks.push(data));
    req.on('end', () => resolve({ ...result, body: Buffer.concat(result.chunks) }));
    req.on('error', reject);
    if (options?.waitForTrailers) req.on('wantTrailers', () => req.sendTrailers({ 'x-sent': 'yes' }));
    req.end(body);
  });
}
waitFor('ports').then(async (text) => {
  const [port, compatPort] = text.split(' ').map(Number);
  const session = http2.connect('http://127.0.0.1:' + port);
  await new Promise((resolve) => session.once('remoteSettings', (settings) => { console.log('remote settings', settings.maxConcurrentStreams, settings.initialWindowSize, settings.enablePush); resolve(); }));
  console.log('alpn', session.alpnProtocol, 'encrypted', session.encrypted);

  const hello = await request(session, { ':path': '/hello', 'x-test': 'one' });
  console.log('hello', show(hello.headers), hello.body.toString());

  await new Promise((resolve) => session.ping(Buffer.from('abcdefgh'), (error, duration, payload) => { console.log('ping', error, typeof duration, payload.toString()); resolve(); }));
  await new Promise((resolve) => session.settings({ initialWindowSize: 1 << 20 }, (error) => { console.log('settings acknowledged', error); resolve(); }));
  console.log('local window setting', session.localSettings.initialWindowSize);

  const upload = Buffer.alloc(5 * 1024 * 1024 + 7);
  for (let i = 0; i < upload.length; i++) upload[i] = (i * 7) % 253;
  const echoed = await request(session, { ':path': '/echo', ':method': 'POST' }, upload);
  console.log('post 5 MiB', echoed.headers[':status'], echoed.body.toString());

  const big = await new Promise((resolve) => {
    const req = session.request({ ':path': '/big' });
    const chunks = [];
    req.on('response', (h) => {
      // A paused reader: the server must stop at the flow control window until it resumes.
      req.pause();
      setTimeout(() => req.resume(), 100);
    });
    req.on('data', (data) => chunks.push(data));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.end();
  });
  let intact = true;
  for (let i = 0; i < big.length; i++) if (big[i] !== i % 251) { intact = false; break; }
  console.log('get 5 MiB with a paused reader', big.length, intact);

  const trailers = await request(session, { ':path': '/trailers', ':method': 'POST' }, 'request body', { waitForTrailers: true });
  console.log('trailers', trailers.body.toString(), trailers.trailers['x-checksum']);

  const info = await request(session, { ':path': '/info' });
  console.log('informational', info.informational.join(','), info.headers[':status'], info.body.toString());

  const pushed = new Promise((resolve) => session.once('stream', (stream, headers) => {
    const chunks = [];
    stream.on('push', (h) => (stream.pushHeaders = h));
    stream.on('data', (data) => chunks.push(data));
    stream.on('end', () => resolve(headers[':path'] + ' ' + stream.pushHeaders[':status'] + ' ' + Buffer.concat(chunks)));
  }));
  const main = await request(session, { ':path': '/push' });
  console.log('push', main.body.toString(), '|', await pushed);

  const reset = await new Promise((resolve) => {
    const req = session.request({ ':path': '/reset' });
    req.on('error', (error) => resolve(error.code));
    req.on('close', () => resolve('close ' + req.rstCode));
    req.end();
  });
  console.log('server reset', reset);

  await new Promise((resolve) => {
    const req = session.request({ ':path': '/abort' });
    req.on('data', () => req.close(NGHTTP2_CANCEL));
    req.on('close', () => { console.log('client aborted', req.rstCode); resolve(); });
    req.end();
  });

  const compat = http2.connect('http://127.0.0.1:' + compatPort);
  const viaCompat = await request(compat, { ':path': '/compat?q=1', ':method': 'PUT', 'x-test': 'two' }, 'payload');
  console.log('compat', viaCompat.headers[':status'], viaCompat.headers['x-compat'], viaCompat.headers['content-type'], viaCompat.body.toString());
  compat.close();

  const goaway = new Promise((resolve) => session.once('goaway', (code, lastStreamID, opaque) => resolve(code + ' ' + lastStreamID + ' ' + opaque)));
  const bye = await request(session, { ':path': '/goaway' });
  console.log('goaway', bye.body.toString(), await goaway);
  session.close(() => console.log('session closed'));

  const last = http2.connect('http://127.0.0.1:' + port);
  const closing = await request(last, { ':path': '/close' });
  console.log('close', closing.body.toString());
  last.close();
});
`;

/** A frame reader shared by the raw peers: prints type, flags, stream, and payload of each frame. */
const FRAMES = `
const NAMES = ['DATA', 'HEADERS', 'PRIORITY', 'RST_STREAM', 'SETTINGS', 'PUSH_PROMISE', 'PING', 'GOAWAY', 'WINDOW_UPDATE', 'CONTINUATION'];
function frames(onFrame) {
  let pending = Buffer.alloc(0);
  return (data) => {
    pending = Buffer.concat([pending, data]);
    while (pending.length >= 9) {
      const length = pending.readUIntBE(0, 3);
      if (pending.length < 9 + length) break;
      const frame = { type: NAMES[pending[3]] ?? pending[3], flags: pending[4], stream: pending.readUInt32BE(5) & 0x7fffffff, payload: pending.subarray(9, 9 + length) };
      pending = pending.subarray(9 + length);
      onFrame(frame);
    }
  };
}
const describe = (f) => f.type + ' flags=' + f.flags + ' stream=' + f.stream + ' ' + f.payload.toString('hex');
`;

/** HPACK, as RFC 7541 encodes these without Huffman: indexed :method GET, :scheme http, :path /, and a literal :authority. */
const RAW_REQUEST_HEADERS = "82 86 84 41 07 65 78 61 6d 70 6c 65".replace(/ /g, "");

const rawClient = `${MEET}${FRAMES}
const net = require('node:net');
waitFor('port').then((port) => {
  const socket = net.connect(Number(port), '127.0.0.1', () => {
    const preface = Buffer.from('PRI * HTTP/2.0\\r\\n\\r\\nSM\\r\\n\\r\\n');
    const settings = Buffer.from('000000040000000000', 'hex');
    const block = Buffer.from('${RAW_REQUEST_HEADERS}', 'hex');
    const headers = Buffer.concat([Buffer.from([0, 0, block.length, 1, 5, 0, 0, 0, 1]), block]);
    socket.write(Buffer.concat([preface, settings, headers]));
  });
  let acked = false;
  socket.on('data', frames((f) => {
    console.log(describe(f));
    if (f.type === 'SETTINGS' && !(f.flags & 1) && !acked) { acked = true; socket.write(Buffer.from('000000040100000000', 'hex')); }
    if (f.type === 'DATA' && (f.flags & 1)) socket.end(Buffer.from('000008070000000000' + '00000000' + '00000000', 'hex'));
  }));
  socket.on('close', () => console.log('raw client closed'));
});
`;

const h2Server = `${MEET}
const http2 = require('node:http2');
const server = http2.createServer();
server.on('stream', (stream, headers) => {
  console.log('server', headers[':method'], headers[':path'], headers[':authority']);
  stream.respond({ ':status': 200, 'content-type': 'text/plain', date: 'Thu, 01 Jan 2026 00:00:00 GMT' });
  stream.end('raw ok');
});
server.on('session', (session) => session.on('close', () => { console.log('session closed'); server.close(); }));
server.listen(0, '127.0.0.1', () => publish('port', String(server.address().port)));
`;

/** HPACK: indexed :status 200 (0x88), then a literal content-type without indexing. */
const RAW_RESPONSE_HEADERS = "88 0f 10 0a 74 65 78 74 2f 70 6c 61 69 6e".replace(/ /g, "");

const rawServer = `${MEET}${FRAMES}
const net = require('node:net');
const server = net.createServer((socket) => {
  let preface = Buffer.alloc(0);
  const read = frames((f) => {
    console.log(describe(f));
    if (f.type === 'HEADERS' && (f.flags & 4)) {
      const block = Buffer.from('${RAW_RESPONSE_HEADERS}', 'hex');
      socket.write(Buffer.concat([
        Buffer.from('000000040000000000', 'hex'),
        Buffer.from('000000040100000000', 'hex'),
        Buffer.from([0, 0, block.length, 1, 4, 0, 0, 0, 1]), block,
        Buffer.from([0, 0, 5, 0, 1, 0, 0, 0, 1]), Buffer.from('hello'),
      ]));
    }
    if (f.type === 'GOAWAY') { socket.end(); server.close(); }
  });
  socket.on('data', (data) => {
    if (preface !== null) {
      preface = Buffer.concat([preface, data]);
      if (preface.length < 24) return;
      console.log('preface', JSON.stringify(preface.subarray(0, 24).toString()));
      data = preface.subarray(24);
      preface = null;
    }
    read(data);
  });
});
server.listen(0, '127.0.0.1', () => publish('port', String(server.address().port)));
`;

const h2Client = `${MEET}
const http2 = require('node:http2');
waitFor('port').then((port) => {
  const session = http2.connect('http://127.0.0.1:' + port);
  const req = session.request({ ':path': '/raw', ':authority': 'example', 'x-one': '1' });
  req.on('response', (h) => console.log('response', h[':status'], h['content-type']));
  req.setEncoding('utf8').on('data', (data) => console.log('body', data));
  req.on('end', () => session.close(() => console.log('client closed')));
  req.end();
});
`;

const CASES: readonly Case[] = [
  {
    name: "http2",
    files: { "server.js": server, "client.js": client },
    procs: [{ main: "server.js" }, { main: "client.js" }],
    timeoutMs: 60_000
  },
  {
    name: "http2-wire-server",
    files: { "server.js": h2Server, "client.js": rawClient },
    procs: [{ main: "server.js" }, { main: "client.js" }]
  },
  {
    name: "http2-wire-client",
    files: { "server.js": rawServer, "client.js": h2Client },
    procs: [{ main: "server.js" }, { main: "client.js" }]
  }
];

await runCases("http2", CASES);
