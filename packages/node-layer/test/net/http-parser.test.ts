// internalBinding('http_parser') through Node's own lib/: every case runs the same script on host
// Node and on the layer and compares stdout. No sockets: the parser is fed buffers directly, and
// http.Server and http.request talk over an in-memory duplex pair.
import assert from "node:assert/strict";

import { openSession } from "../harness.ts";
import { onHost, onLayer } from "./compare.ts";
import type { Case as RunCase } from "./compare.ts";

/** Prepended to every parser case: a parser whose callbacks log, and a feeder that logs execute()'s results. */
const PARSER_PRELUDE = String.raw`
const { HTTPParser, methods } = require('_http_common');
const { inspect } = require('util');
const { kOnMessageBegin, kOnHeaders, kOnHeadersComplete, kOnBody, kOnMessageComplete } = HTTPParser;
const out = (...args) => console.log(args.map((a) => typeof a === 'string' ? a : inspect(a, { depth: 4, breakLength: Infinity })).join(' '));
function make(type, { max = 0, lenient = 0, onHeadersComplete, quietBody = false } = {}) {
  const parser = new HTTPParser();
  parser.initialize(type, {}, max, lenient);
  const body = { chunks: 0, bytes: 0 };
  parser[kOnMessageBegin] = () => out('begin');
  parser[kOnHeaders] = (headers, url) => out('headers', headers, url);
  parser[kOnHeadersComplete] = (...args) => { out('headersComplete', args); return onHeadersComplete ? onHeadersComplete(...args) : 0; };
  parser[kOnBody] = (b) => { body.chunks++; body.bytes += b.length; if (!quietBody) out('body', b.length, b.toString('latin1')); };
  parser[kOnMessageComplete] = () => out('complete', quietBody ? body : '');
  return parser;
}
// After a sticky error or a pause, node_http_parser.cc measures bytesParsed from a stale buffer's
// address, so those calls compare everything but it.
function result(r, stale = false) {
  return r instanceof Error ? { message: r.message, code: r.code, reason: r.reason, bytesParsed: stale ? 'stale' : r.bytesParsed, keys: Object.keys(r) } : r;
}
function feed(parser, text, sizes = [Infinity], stale = false) {
  const data = Buffer.isBuffer(text) ? text : Buffer.from(text, 'latin1');
  const results = [];
  for (let at = 0, i = 0; at < data.length; i++) {
    const size = sizes[i % sizes.length];
    const r = parser.execute(data.subarray(at, Math.min(data.length, at + size)));
    results.push(result(r, stale));
    if (r instanceof Error) break;
    at += Math.min(size, data.length - at);
  }
  out('execute', results);
}
`;

/** Prepended to every http case: an in-memory socket pair, as net.Socket's stream face. */
const HTTP_PRELUDE = String.raw`
const http = require('http');
const { Duplex } = require('stream');
const out = (...args) => console.log(args.map((a) => typeof a === 'string' ? JSON.stringify(a) : require('util').inspect(a, { depth: 4, breakLength: Infinity })).join(' '));
function pair() {
  const make = () => {
    const end = new Duplex({
      read() {},
      write(chunk, _encoding, callback) { end.peer.push(Buffer.from(chunk)); callback(); },
      final(callback) { end.peer.push(null); callback(); },
      destroy(error, callback) { if (!end.peer.destroyed) end.peer.destroy(); callback(error); },
    });
    end.setTimeout = () => end;
    end.setNoDelay = () => end;
    end.setKeepAlive = () => end;
    end.destroySoon = () => end.end();
    end.ref = () => end;
    end.unref = () => end;
    end.remoteAddress = '127.0.0.1';
    return end;
  };
  const a = make();
  const b = make();
  a.peer = b;
  b.peer = a;
  return [a, b];
}
`;

type Case = { readonly name: string; readonly kind: "parser" | "http"; readonly script: string };

const CASES: readonly Case[] = [
  {
    name: "request-byte-at-a-time",
    kind: "parser",
    script: String.raw`
const parser = make(HTTPParser.REQUEST);
feed(parser, 'GET /a/b?c=d HTTP/1.1\r\nHost: example.com\r\nX-Spaced:   v  \t\r\nX-Multi: one\r\nX-Multi: two\r\n\r\n', [1]);
out('methods', methods.length, methods.includes('QUERY'), methods.indexOf('M-SEARCH'));
out('current', parser.getCurrentBuffer().length);
`
  },
  {
    name: "response-odd-splits",
    kind: "parser",
    script: String.raw`
const parser = make(HTTPParser.RESPONSE);
feed(parser, 'HTTP/1.1 200 Very OK\r\nContent-Type: text/plain\r\nContent-Length: 11\r\n\r\nhello world', [3, 7, 2, 11]);
const head = make(HTTPParser.RESPONSE, { onHeadersComplete: () => 1 });
feed(head, 'HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nHTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n');
const close = make(HTTPParser.RESPONSE);
feed(close, 'HTTP/1.0 200 OK\r\n\r\nread until close');
out('finish', result(close.finish()));
`
  },
  {
    name: "chunked-bodies",
    kind: "parser",
    script: String.raw`
const request = make(HTTPParser.REQUEST);
feed(request, 'POST /upload HTTP/1.1\r\nHost: h\r\nTransfer-Encoding: chunked\r\n\r\n5;ext=1\r\nhello\r\n6\r\n world\r\n0\r\nX-Trailer: yes\r\nX-Other: no\r\n\r\n', [4, 1, 9]);
const response = make(HTTPParser.RESPONSE);
feed(response, 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\na\r\n0123456789\r\n0\r\n\r\n', [1]);
`
  },
  {
    name: "pipelined-keep-alive",
    kind: "parser",
    script: String.raw`
const parser = make(HTTPParser.REQUEST);
feed(parser, 'GET /1 HTTP/1.1\r\nHost: h\r\n\r\nPOST /2 HTTP/1.1\r\nHost: h\r\nContent-Length: 3\r\n\r\nabcGET /3 HTTP/1.1\r\nConnection: close\r\n\r\n');
const old = make(HTTPParser.REQUEST);
feed(old, 'GET / HTTP/1.0\r\n\r\nGET / HTTP/1.0\r\nConnection: keep-alive\r\n\r\n');
const query = make(HTTPParser.REQUEST);
feed(query, 'QUERY /q HTTP/1.1\r\nHost: h\r\nContent-Length: 2\r\n\r\n{}');
`
  },
  {
    name: "expect-continue-and-upgrade",
    kind: "parser",
    script: String.raw`
const expect = make(HTTPParser.REQUEST);
feed(expect, 'PUT /f HTTP/1.1\r\nHost: h\r\nExpect: 100-continue\r\nContent-Length: 4\r\n\r\n', [10]);
feed(expect, 'data');
const upgrade = make(HTTPParser.REQUEST, { onHeadersComplete: () => 2 });
feed(upgrade, 'GET /chat HTTP/1.1\r\nHost: h\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n\x81\x05hello');
const connect = make(HTTPParser.REQUEST);
feed(connect, 'CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\ntunnel bytes');
const switched = make(HTTPParser.RESPONSE);
feed(switched, 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nframe');
`
  },
  {
    name: "five-megabyte-body",
    kind: "parser",
    script: String.raw`
const crypto = require('crypto');
const size = 5 * 1024 * 1024;
const body = Buffer.alloc(size);
for (let i = 0; i < size; i++) body[i] = (i * 31 + 7) & 0xff;
const parser = make(HTTPParser.REQUEST, { quietBody: true });
const hash = crypto.createHash('sha256');
parser[kOnBody] = (b) => hash.update(b);
const head = Buffer.from('POST /big HTTP/1.1\r\nContent-Length: ' + size + '\r\n\r\n');
const data = Buffer.concat([head, body]);
let parsed = 0;
for (let at = 0; at < data.length; at += 65536) parsed += parser.execute(data.subarray(at, at + 65536));
out('parsed', parsed, data.length, hash.digest('hex'));
`
  },
  {
    name: "header-limits-and-batching",
    kind: "parser",
    script: String.raw`
const big = make(HTTPParser.REQUEST);
feed(big, 'GET / HTTP/1.1\r\nX-Big: ' + 'a'.repeat(20000) + '\r\n\r\n', [4096]);
const small = make(HTTPParser.REQUEST, { max: 64 });
feed(small, 'GET / HTTP/1.1\r\nHost: h\r\nX-Long: ' + 'b'.repeat(60) + '\r\n\r\n');
const many = make(HTTPParser.REQUEST);
let request = 'GET /many HTTP/1.1\r\n';
for (let i = 0; i < 70; i++) request += 'X-H' + i + ': v' + i + '\r\n';
feed(many, request + '\r\n', [97]);
feed(many, 'GET /again HTTP/1.1\r\nHost: h\r\n\r\n');
const trailers = make(HTTPParser.REQUEST);
let chunked = 'POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n1\r\nx\r\n0\r\n';
for (let i = 0; i < 40; i++) chunked += 'T' + i + ': ' + i + '\r\n';
feed(trailers, chunked + '\r\n');
const extensions = make(HTTPParser.REQUEST);
feed(extensions, 'POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n1;' + 'e'.repeat(17000) + '\r\nx\r\n0\r\n\r\n');
`
  },
  {
    name: "malformed-input",
    kind: "parser",
    script: String.raw`
const inputs = [
  [HTTPParser.REQUEST, 'BLAH / HTTP/1.1\r\n\r\n'],
  [HTTPParser.REQUEST, 'GET / HTTP/9.9\r\n\r\n'],
  [HTTPParser.REQUEST, 'GET / HTTP/1.1\r\nBad Header: x\r\n\r\n'],
  [HTTPParser.REQUEST, 'GET / HTTP/1.1\r\nHost: a\x01b\r\n\r\n'],
  [HTTPParser.REQUEST, 'POST / HTTP/1.1\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\n'],
  [HTTPParser.REQUEST, 'POST / HTTP/1.1\r\nContent-Length: x\r\n\r\n'],
  [HTTPParser.REQUEST, 'POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n'],
  [HTTPParser.REQUEST, 'POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\nContent-Length: 3\r\n\r\n'],
  [HTTPParser.REQUEST, 'GET / HTTP/1.1\nHost: h\n\n'],
  [HTTPParser.RESPONSE, 'HTTP/1.1 2000 OK\r\n\r\n'],
  [HTTPParser.RESPONSE, 'HTTX/1.1 200 OK\r\n\r\n'],
];
for (const [type, text] of inputs) feed(make(type), text, [5]);
const lenient = make(HTTPParser.REQUEST, { lenient: HTTPParser.kLenientAll });
feed(lenient, 'GET / HTTP/1.1\r\nHost: a\x01b\r\n\r\n');
const truncated = make(HTTPParser.REQUEST);
feed(truncated, 'POST / HTTP/1.1\r\nContent-Length: 10\r\n\r\nabc');
const eof = result(truncated.finish());
out('finish', eof.code, eof.reason, eof.message);
const after = make(HTTPParser.REQUEST);
feed(after, 'BLAH');
feed(after, 'GET / HTTP/1.1\r\n\r\n', [Infinity], true);
const thrower = make(HTTPParser.REQUEST);
thrower[kOnBody] = () => { throw new Error('body callback threw'); };
try { thrower.execute(Buffer.from('POST / HTTP/1.1\r\nContent-Length: 2\r\n\r\nab')); } catch (e) { out('threw', e.message); }
const paused = make(HTTPParser.REQUEST);
paused.pause();
feed(paused, 'GET / HTTP/1.1\r\n\r\n', [Infinity], true);
paused.resume();
feed(paused, 'GET / HTTP/1.1\r\n\r\n');
const closed = make(HTTPParser.REQUEST);
closed.close();
out('after close', closed.execute(Buffer.from('GET / HTTP/1.1\r\n\r\n')), closed.finish());
out('constants', HTTPParser.REQUEST, HTTPParser.RESPONSE, HTTPParser.kOnExecute, HTTPParser.kOnTimeout, HTTPParser.kLenientNone, HTTPParser.kLenientAll, HTTPParser.kLenientSpacesAfterChunkSize);
out('prototype', Object.getOwnPropertyNames(HTTPParser.prototype).sort());
`
  },
  {
    name: "server-over-duplex",
    kind: "http",
    script: String.raw`
const server = http.createServer((req, res) => {
  const parts = [];
  req.on('data', (d) => parts.push(d));
  req.on('end', () => {
    out('request', req.method, req.url, req.httpVersion, req.headers, Buffer.concat(parts).toString(), req.trailers);
    res.sendDate = false;
    if (req.url === '/chunked') { res.write('first,'); res.write('second'); res.end(); return; }
    res.setHeader('Content-Type', 'text/plain');
    res.end('echo ' + req.method + ' ' + req.url);
  });
});
server.on('checkContinue', (req, res) => { out('checkContinue', req.url); res.writeContinue(); server.emit('request', req, res); });
server.on('upgrade', (req, socket, head) => {
  out('upgrade', req.url, req.headers.upgrade, head.toString());
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: echo\r\nConnection: Upgrade\r\n\r\n');
  socket.on('data', (d) => socket.write('echo:' + d));
  socket.on('end', () => socket.end());
});
server.on('clientError', (error, socket) => { out('clientError', error.code, error.message, error.bytesParsed, error.rawPacket?.toString()); socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); });
function connect(name, chunks) {
  return new Promise((resolve) => {
    const [client, serverEnd] = pair();
    server.emit('connection', serverEnd);
    let received = '';
    client.on('data', (d) => { received += d; });
    client.on('end', () => { out(name, received); resolve(); });
    let i = 0;
    const next = () => { if (i < chunks.length) { client.write(chunks[i++]); setImmediate(next); } else client.end(); };
    next();
  });
}
(async () => {
  await connect('pipelined', ['GET /a HTTP/1.1\r\nHost: h\r\n\r\nPOST /b HTTP/1.1\r\nHost: h\r\nContent-Length: 5\r\n\r\nhelloGET /chunked HTTP/1.1\r\nHost: h\r\n\r\n']);
  await connect('byte-split', [...'GET /split HTTP/1.1\r\nHost: h\r\n\r\n'.match(/.{1,3}/gs)]);
  await connect('chunked-upload', ['POST /up HTTP/1.1\r\nHost: h\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n', '2\r\nde\r\n0\r\nX-T: 1\r\n\r\n']);
  await connect('continue', ['PUT /c HTTP/1.1\r\nHost: h\r\nExpect: 100-continue\r\nContent-Length: 3\r\n\r\n', 'xyz']);
  await connect('query', ['QUERY /q HTTP/1.1\r\nHost: h\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}']);
  await connect('upgrade', ['GET /ws HTTP/1.1\r\nHost: h\r\nUpgrade: echo\r\nConnection: Upgrade\r\n\r\nearly', 'later']);
  await connect('malformed', ['GET / HTTP/1.1\r\nBad Header: x\r\n\r\n']);
  server.close();
})();
`
  },
  {
    name: "client-over-duplex",
    kind: "http",
    script: String.raw`
function fakeServer(responses, splits = 4) {
  const [client, server] = pair();
  let n = 0;
  let pending = '';
  server.on('data', (d) => {
    pending += d;
    while (pending.includes('\r\n\r\n')) {
      const head = pending.slice(0, pending.indexOf('\r\n\r\n'));
      pending = pending.slice(pending.indexOf('\r\n\r\n') + 4);
      out('server saw', head.split('\r\n')[0]);
      const text = responses[n++] ?? '';
      const pieces = text.match(new RegExp('[\\s\\S]{1,' + splits + '}', 'g')) ?? [];
      let i = 0;
      const next = () => { if (i < pieces.length) { server.write(pieces[i++]); setImmediate(next); } };
      next();
    }
  });
  return client;
}
function request(options, body) {
  return new Promise((resolve) => {
    const req = http.request(options, (res) => {
      let text = '';
      res.setEncoding('latin1');
      res.on('data', (d) => { text += d; });
      res.on('end', () => { out('response', res.statusCode, res.statusMessage, res.headers, text, res.trailers); resolve(); });
    });
    req.on('information', (info) => out('information', info.statusCode, info.statusMessage));
    req.on('upgrade', (res, socket, head) => { out('upgrade', res.statusCode, res.headers, head.toString()); socket.destroy(); resolve(); });
    req.on('error', (error) => { out('error', error.code, error.message); resolve(); });
    req.end(body);
  });
}
(async () => {
  await request({ path: '/len', createConnection: () => fakeServer(['HTTP/1.1 200 OK\r\nContent-Length: 12\r\nX-A:  b \r\n\r\nhello client']) });
  await request({ path: '/chunked', createConnection: () => fakeServer(['HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nTrailer: X-T\r\n\r\n4\r\nwiki\r\n5\r\npedia\r\n0\r\nX-T: done\r\n\r\n'], 1) });
  await request({ path: '/info', createConnection: () => fakeServer(['HTTP/1.1 103 Early Hints\r\nLink: </a>\r\n\r\nHTTP/1.1 204 No Content\r\n\r\n']) });
  await request({ path: '/ws', headers: { Connection: 'Upgrade', Upgrade: 'echo' }, createConnection: () => fakeServer(['HTTP/1.1 101 Switching Protocols\r\nUpgrade: echo\r\nConnection: Upgrade\r\n\r\nframe-bytes']) });
  await request({ path: '/bad', createConnection: () => fakeServer(['HTTX/1.1 200 OK\r\n\r\n']) });
  const socket = fakeServer(['HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\none', 'HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\ntwo']);
  let created = 0;
  const agent = new http.Agent({ keepAlive: true });
  agent.createConnection = () => { created++; return socket; };
  await request({ path: '/k1', agent });
  await request({ path: '/k2', agent, method: 'POST' }, 'body');
  out('connections created', created);
  agent.destroy();
})();
`
  },
  {
    name: "server-and-client-together",
    kind: "http",
    script: String.raw`
const server = http.createServer((req, res) => {
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    res.sendDate = false;
    res.setHeader('X-Seen', req.method + ' ' + req.url + ' ' + body.length);
    if (req.url === '/stream') { for (let i = 0; i < 5; i++) res.write('part' + i + ';'); res.end(); return; }
    res.end(JSON.stringify({ method: req.method, url: req.url, body, te: req.headers['transfer-encoding'] ?? null }));
  });
});
server.on('upgrade', (req, socket, head) => {
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: echo\r\nConnection: Upgrade\r\n\r\nhello-from-server');
  socket.on('data', (d) => { out('server got after upgrade', d.toString()); socket.end(); });
});
const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
let sockets = 0;
agent.createConnection = () => { const [client, serverEnd] = pair(); server.emit('connection', serverEnd); sockets++; return client; };
function request(options, writes = []) {
  return new Promise((resolve) => {
    const req = http.request({ agent, ...options }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { text += d; });
      res.on('end', () => { out(options.path, res.statusCode, res.headers, text); resolve(); });
    });
    req.on('upgrade', (res, socket, head) => { out('client upgrade', res.statusCode, head.toString()); socket.write('client-bytes'); socket.on('end', resolve); socket.resume(); });
    for (const w of writes) req.write(w);
    req.end();
  });
}
(async () => {
  await request({ path: '/one' });
  await request({ path: '/two', method: 'POST', headers: { 'Content-Length': 5 } }, ['hello']);
  await request({ path: '/chunked', method: 'POST' }, ['a', 'bb', 'ccc']);
  await request({ path: '/stream' });
  await Promise.all([request({ path: '/p1' }), request({ path: '/p2' }), request({ path: '/p3' })]);
  out('sockets', sockets);
  await request({ path: '/up', headers: { Connection: 'Upgrade', Upgrade: 'echo' }, agent: undefined, createConnection: agent.createConnection });
  agent.destroy();
  server.close();
  server.closeAllConnections();
})();
`
  }
];

const only = process.env["CASE"];
const source = (testCase: Case): string =>
  (testCase.kind === "parser" ? PARSER_PRELUDE : HTTP_PRELUDE) + testCase.script;
const asRun = (testCase: Case): RunCase => ({
  name: `http-parser-${testCase.name}`,
  files: { "main.js": source(testCase) },
  procs: [{ main: "main.js" }],
  timeoutMs: 60_000
});

const session = await openSession();
const failures: string[] = [];
let passed = 0;
try {
  for (const testCase of CASES) {
    if (only !== undefined && testCase.name !== only) continue;
    const [layer] = await onLayer(session, asRun(testCase));
    const [host] = await onHost(asRun(testCase));
    try {
      assert.ok(layer !== undefined && host !== undefined, "both sides ran");
      assert.equal(host.code, 0, `host exit code (host stderr: ${host.stderr})`);
      assert.equal(layer.code, host.code, `exit code matches host Node (layer stderr: ${layer.stderr})`);
      assert.equal(layer.stdout, host.stdout, "stdout matches host Node");
      assert.deepEqual(layer.missing["http_parser"] ?? [], [], "no http_parser member read is missing");
      passed += 1;
      console.log(`  ok ${testCase.name} (${host.stdout.split("\n").length - 1} lines)`);
    } catch (error) {
      failures.push(testCase.name);
      console.log(`  FAIL ${testCase.name}: ${error instanceof Error ? error.message.slice(0, 4000) : String(error)}`);
      if (layer !== undefined && layer.stderr !== "") console.log(`    layer stderr: ${layer.stderr.slice(0, 2000)}`);
    }
  }
} finally {
  await session.close();
}
console.log(
  `http_parser cases: ${passed} passed, ${failures.length} failed${failures.length > 0 ? ` (${failures.join(", ")})` : ""}`
);
if (failures.length > 0) process.exitCode = 1;
