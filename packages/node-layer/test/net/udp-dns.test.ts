// dgram over udp_wrap, dns over cares_wrap, and os.networkInterfaces. A case runs on host Node, or
// on Linux Node with no network where macOS answers differently, and on the layer; every process's
// output must match. Usage: node packages/node-layer/test/net/udp-dns.test.ts [--only <name>]
import type { Case } from "./compare.ts";
import { MEET, runCases } from "./compare.ts";

const udpServer = `${MEET}
const dgram = require('node:dgram');
const host = process.argv[2];
const server = dgram.createSocket(host.includes(':') ? 'udp6' : 'udp4');
server.on('message', (msg, rinfo) => {
  if (msg.toString() === 'bye') { console.log('server: bye from', rinfo.family, rinfo.address); server.close(); return; }
  console.log('server: got', msg.length, rinfo.family, rinfo.address, rinfo.size, msg.every((byte, i) => byte === i % 251));
  server.send([Buffer.from('echo:'), Buffer.from(String(msg.length))], rinfo.port, rinfo.address);
});
server.on('close', () => console.log('server: closed'));
server.bind(0, host, () => {
  const { family, address, port } = server.address();
  console.log('server: bound', family, address);
  publish('port', String(port));
});
`;

const udpClient = `${MEET}
const dgram = require('node:dgram');
const [host, list] = process.argv.slice(2);
const sizes = list.split(',').map(Number);
waitFor('port').then((text) => {
  const port = Number(text);
  const client = dgram.createSocket(host.includes(':') ? 'udp6' : 'udp4');
  let replies = 0;
  client.on('message', (msg, rinfo) => {
    console.log('client: reply', msg.toString(), rinfo.family, rinfo.address, rinfo.port === port);
    if (++replies === sizes.length) client.send('bye', port, host, (error) => { console.log('client: bye sent', error); client.close(); });
  });
  for (const n of sizes) {
    const payload = Buffer.alloc(n);
    for (let i = 0; i < n; i++) payload[i] = i % 251;
    client.send(payload, port, host, (error, bytes) => console.log('client: sent', error, bytes));
  }
  console.log('client: queued', client.getSendQueueCount() >= 0);
});
`;

const connected = `
const dgram = require('node:dgram');
const server = dgram.createSocket('udp4');
const client = dgram.createSocket('udp4');
server.bind(0, '127.0.0.1', () => {
  const port = server.address().port;
  server.on('message', (msg, rinfo) => {
    console.log('server got', msg.toString(), rinfo.port === client.address().port);
    if (msg.toString() === 'two') afterTwo(port);
    if (msg.toString() === 'three') { client.close(); server.close(() => console.log('closed')); }
  });
  try { client.remoteAddress(); } catch (error) { console.log('before connect', error.code); }
  client.connect(port, '127.0.0.1', () => {
    const remote = client.remoteAddress();
    console.log('connected', remote.address, remote.family, remote.port === port, client.address().address);
    try { client.connect(port); } catch (error) { console.log('connect again', error.code); }
    try { client.send('x', port, '127.0.0.1'); } catch (error) { console.log('send with address', error.code); }
    client.send('one');
    client.send(['t', 'wo'], (error, bytes) => console.log('sent two', error, bytes));
  });
});
function afterTwo(port) {
  client.disconnect();
  try { client.remoteAddress(); } catch (error) { console.log('after disconnect', error.code); }
  try { client.disconnect(); } catch (error) { console.log('disconnect again', error.code); }
  try { client.send('x'); } catch (error) { console.log('send without address', error.code); }
  console.log('still bound', client.address().address, typeof client.address().port);
  client.send('three', port, '127.0.0.1');
}
`;

const inUse = `
const dgram = require('node:dgram');
const show = (label, error, port) => console.log(label, error.code, error.syscall, error.errno === -require('node:os').constants.errno[error.code], error.message.replace(String(port), 'PORT'));
const bound = (socket, ...args) => new Promise((resolve) => {
  socket.once('error', (error) => resolve(error));
  socket.bind(...args, () => resolve(null));
});
(async () => {
  const a = dgram.createSocket('udp4');
  await bound(a, 0, '127.0.0.1');
  const port = a.address().port;
  const b = dgram.createSocket('udp4');
  show('second bind', await bound(b, port, '127.0.0.1'), port);
  const c = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  await bound(c, 0, '127.0.0.1');
  const d = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  console.log('reuseAddr twice', await bound(d, c.address().port, '127.0.0.1'), d.address().port === c.address().port);
  const v6 = dgram.createSocket('udp6');
  await bound(v6, 0, '::');
  const v4 = dgram.createSocket('udp4');
  show('v4 on a dual-stack port', await bound(v4, v6.address().port), v6.address().port);
  const only = dgram.createSocket({ type: 'udp6', ipv6Only: true });
  await bound(only, 0, '::');
  const v4b = dgram.createSocket('udp4');
  console.log('v4 beside ipv6Only', await bound(v4b, only.address().port));
  const e = dgram.createSocket('udp4');
  e.on('error', (error) => console.log('bind twice', error.code));
  e.bind(0, '127.0.0.1', () => { try { e.bind(0); } catch (error) { console.log('bind twice', error.code); } });
  setTimeout(() => { for (const s of [a, c, d, v6, only, v4b, e]) s.close(); for (const s of [b, v4]) try { s.close(); } catch {} }, 50);
})();
`;

const offLoopback = `
const dgram = require('node:dgram');
const result = (label) => (error, bytes) => console.log(label, error?.code ?? null, error?.syscall ?? null, bytes);
const v4 = dgram.createSocket('udp4');
const v6 = dgram.createSocket('udp6');
v4.send('x', 9, '192.0.2.1', result('udp4 to 192.0.2.1'));
v4.send('x', 53, '8.8.8.8', result('udp4 to 8.8.8.8'));
v6.send('x', 9, '2001:db8::1', result('udp6 to 2001:db8::1'));
const far = dgram.createSocket('udp4');
far.on('error', (error) => { console.log('bind 192.0.2.1', error.code, error.syscall); far.close(); });
far.bind(0, '192.0.2.1');
setTimeout(() => { v4.close(); v6.close(); }, 100);
`;

const big = `
const dgram = require('node:dgram');
const server = dgram.createSocket('udp4');
const client = dgram.createSocket('udp4');
server.on('message', (msg, rinfo) => {
  console.log('got', msg.length, rinfo.size, msg.every((byte, i) => byte === i % 251));
  if (msg.length === 65507) { server.close(); client.close(); }
});
server.bind(0, '127.0.0.1', () => {
  const port = server.address().port;
  for (const n of [60000, 65507, 65508]) {
    const payload = Buffer.alloc(n);
    for (let i = 0; i < n; i++) payload[i] = i % 251;
    client.send(payload, port, '127.0.0.1', (error, bytes) => console.log('sent', n, error?.code ?? null, bytes));
  }
});
`;

const options = `
const dgram = require('node:dgram');
const attempt = (label, run) => { try { console.log(label, run()); } catch (error) { console.log(label, error.code, error.syscall ?? '', error.message); } };
const v4 = dgram.createSocket('udp4');
attempt('ttl before bind', () => v4.setTTL(1));
v4.bind(0, '127.0.0.1', () => {
  attempt('broadcast', () => v4.setBroadcast(true));
  attempt('ttl 64', () => v4.setTTL(64));
  attempt('ttl 0', () => v4.setTTL(0));
  attempt('multicast ttl', () => v4.setMulticastTTL(1));
  attempt('multicast loopback', () => v4.setMulticastLoopback(true));
  attempt('multicast interface lo', () => v4.setMulticastInterface('127.0.0.1'));
  attempt('multicast interface far', () => v4.setMulticastInterface('192.0.2.1'));
  attempt('join on any', () => v4.addMembership('224.0.0.114'));
  attempt('join on lo', () => v4.addMembership('224.0.0.114', '127.0.0.1'));
  attempt('join on lo again', () => v4.addMembership('224.0.0.114', '127.0.0.1'));
  attempt('join unicast', () => v4.addMembership('10.0.0.1', '127.0.0.1'));
  attempt('leave', () => v4.dropMembership('224.0.0.114', '127.0.0.1'));
  attempt('leave again', () => v4.dropMembership('224.0.0.114', '127.0.0.1'));
  attempt('recv buffer', () => v4.getRecvBufferSize());
  attempt('send buffer', () => v4.getSendBufferSize());
  attempt('set recv buffer', () => { v4.setRecvBufferSize(10000); return v4.getRecvBufferSize(); });
  attempt('queue', () => [v4.getSendQueueSize(), v4.getSendQueueCount()]);
  attempt('ref', () => v4.unref().ref() === v4);
  v4.close();
  const v6 = dgram.createSocket('udp6');
  v6.bind(0, '::1', () => {
    attempt('udp6 ttl', () => v6.setTTL(5));
    attempt('udp6 multicast interface', () => v6.setMulticastInterface('::%lo'));
    attempt('udp6 join', () => v6.addMembership('ff02::1', '::%lo'));
    v6.close();
  });
});
`;

const unrefd = `
const dgram = require('node:dgram');
const socket = dgram.createSocket('udp4');
socket.bind(() => {
  console.log('bound with only a callback', socket.address().address, socket.address().port > 0);
  socket.unref();
  console.log('unref\\'d: the process may exit');
  process.on('exit', () => console.log('exited'));
});
`;

const dnsLookup = `
const dns = require('node:dns');
const out = (label, value) => console.log(label, JSON.stringify(value));
const settle = (start) => new Promise((resolve) => start((error, ...rest) => resolve(error ? { code: error.code, errno: error.errno, syscall: error.syscall, hostname: error.hostname, message: error.message } : rest)));
const cases = [
  ['localhost', {}], ['localhost', { all: true }], ['localhost', { all: true, order: 'ipv4first' }], ['localhost', { all: true, order: 'ipv6first' }],
  ['localhost', { all: true, verbatim: false }], ['localhost', { family: 4 }], ['localhost', { family: 6 }], ['localhost', { family: 4, hints: dns.ADDRCONFIG }],
  ['localhost', { hints: dns.ADDRCONFIG, all: true }], ['localhost', { family: 6, hints: dns.V4MAPPED, all: true }], ['nuriteo', { all: true }], ['nuriteo', { family: 6, all: true }],
  ['nuriteo', { family: 6, hints: dns.V4MAPPED | dns.ALL, all: true }], ['ip6-localhost', { all: true }], ['ip6-localhost', { family: 4, all: true }], ['LOCALHOST', { all: true }],
  ['127.1', { all: true }], ['0x7f000001', {}], ['127.1', { family: 6 }], ['127.1', { family: 6, hints: dns.V4MAPPED }], ['127.0.0.1', { all: true }], ['::1', { family: 6 }],
  ['example.com', {}], ['example.invalid', { family: 4 }], ['bad_name!', {}], ['a..b', {}], ['a_b', {}], ['-a', {}], ['localhost.', { all: true }], ['ουτοπία.δπθ.gr', {}],
];
(async () => {
  for (const [host, options] of cases) out('lookup ' + host + ' ' + JSON.stringify(options), await settle((cb) => dns.lookup(host, options, cb)));
  out('promises.lookup', await dns.promises.lookup('localhost', { all: true }));
  out('promises.lookup error', await dns.promises.lookup('example.com').catch((error) => [error.code, error.message]));
  for (const [address, port] of [['127.0.0.1', 22], ['::1', 80], ['127.0.1.1', 8080], ['10.0.0.1', 22]]) out('lookupService ' + address + ' ' + port, await settle((cb) => dns.lookupService(address, port, cb)));
  out('promises.lookupService', await dns.promises.lookupService('127.0.0.1', 22));
})();
`;

const dnsResolve = `
const dns = require('node:dns');
const tls = require('node:tls');
const out = (label, value) => console.log(label, JSON.stringify(value));
const settle = (start) => new Promise((resolve) => start((error, ...rest) => resolve(error ? { code: error.code, errno: error.errno, syscall: error.syscall, message: error.message } : rest)));
(async () => {
  out('getServers', dns.getServers());
  for (const method of ['resolve4', 'resolve6', 'resolveMx', 'resolveTxt', 'resolveAny', 'resolveSoa', 'resolveNs', 'resolveSrv', 'resolveCname', 'resolvePtr', 'resolveNaptr', 'resolveCaa', 'resolveTlsa']) {
    out(method, await settle((cb) => dns[method]('example.com', cb)));
  }
  out('resolve4 ttl', await settle((cb) => dns.resolve4('example.com', { ttl: true }, cb)));
  out('resolve localhost', await settle((cb) => dns.resolve('localhost', cb)));
  for (const ip of ['127.0.0.1', '::1', '127.0.1.1', '10.0.0.1']) out('reverse ' + ip, await settle((cb) => dns.reverse(ip, cb)));
  out('promises.resolve4', await dns.promises.resolve4('example.com').catch((error) => [error.code, error.syscall]));
  const resolver = new dns.Resolver({ timeout: 100, tries: 1 });
  out('resolver.getServers', resolver.getServers());
  out('resolver.resolve4', await settle((cb) => resolver.resolve4('example.com', cb)));
  resolver.setServers(['8.8.8.8', '[2001:4860:4860::8888]:5353']);
  out('setServers', resolver.getServers());
  out('remote server resolve4', await settle((cb) => resolver.resolve4('example.com', cb)));
  resolver.setServers([]);
  out('no servers', resolver.getServers());
  out('no servers resolve4', await settle((cb) => resolver.resolve4('example.com', cb)));
  out('no servers reverse', await settle((cb) => resolver.reverse('127.0.0.1', cb)));
  const cancelled = new dns.Resolver();
  const pending = settle((cb) => cancelled.resolve4('example.com', cb));
  try { cancelled.setServers(['1.1.1.1']); } catch (error) { out('setServers while pending', [error.code, error.message]); }
  cancelled.cancel();
  out('cancel', await pending);
  const promises = new dns.promises.Resolver();
  out('promises.Resolver', await promises.resolveMx('example.com').catch((error) => [error.code, error.syscall]));
  out('onion', await settle((cb) => dns.resolveMx('foo.onion', cb)));
  for (const pair of [['127.0.0.1'], ['127.0.0.1', '::1'], ['::1', '::1'], ['bad']]) {
    try { resolver.setLocalAddress(...pair); out('setLocalAddress ' + pair, 'ok'); } catch (error) { out('setLocalAddress ' + pair, [error.code, error.message]); }
  }
  const cert = (san) => ({ subject: {}, subjectaltname: san });
  for (const [host, san] of [['::1', 'IP Address:0:0:0:0:0:0:0:1'], ['127.0.0.1', 'IP Address:127.0.0.1'], ['::ffff:127.0.0.1', 'IP Address:0:0:0:0:0:FFFF:7F00:1'], ['::1', 'IP Address:::2']]) {
    out('checkServerIdentity ' + host, tls.checkServerIdentity(host, cert(san))?.code ?? 'ok');
  }
})();
`;

const interfaces = `
const os = require('node:os');
console.log(JSON.stringify(os.networkInterfaces()));
`;

const CASES: readonly Case[] = [
  {
    name: "udp-127.0.0.1",
    files: { "server.js": udpServer, "client.js": udpClient },
    procs: [
      { main: "server.js", args: ["127.0.0.1"] },
      { main: "client.js", args: ["127.0.0.1", "1,0,1000,9000"] }
    ]
  },
  {
    name: "udp-::1",
    files: { "server.js": udpServer, "client.js": udpClient },
    procs: [
      { main: "server.js", args: ["::1"] },
      { main: "client.js", args: ["::1", "1,0,1000,9000"] }
    ]
  },
  { name: "udp-connected", files: { "main.js": connected }, procs: [{ main: "main.js" }] },
  { name: "udp-in-use", files: { "main.js": inUse }, procs: [{ main: "main.js" }] },
  { name: "udp-unref", files: { "main.js": unrefd }, procs: [{ main: "main.js" }] },
  { name: "udp-big", files: { "main.js": big }, procs: [{ main: "main.js" }], reference: "linux" },
  {
    name: "udp-60000-between-processes",
    files: { "server.js": udpServer, "client.js": udpClient },
    procs: [
      { main: "server.js", args: ["::1"] },
      { main: "client.js", args: ["::1", "60000"] }
    ],
    reference: "linux"
  },
  { name: "udp-off-loopback", files: { "main.js": offLoopback }, procs: [{ main: "main.js" }], reference: "linux" },
  { name: "udp-options", files: { "main.js": options }, procs: [{ main: "main.js" }], reference: "linux" },
  { name: "dns-lookup", files: { "main.js": dnsLookup }, procs: [{ main: "main.js" }], reference: "linux" },
  { name: "dns-resolve", files: { "main.js": dnsResolve }, procs: [{ main: "main.js" }], reference: "linux" },
  { name: "network-interfaces", files: { "main.js": interfaces }, procs: [{ main: "main.js" }], reference: "linux" }
];

await runCases("udp-dns", CASES);
