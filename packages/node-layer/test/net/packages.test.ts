// Real npm packages over the layer's sockets, compared with host Node: ws (server and client in two
// processes) and sirv, the static file server Vite's dev server uses.
// Usage: node packages/node-layer/test/net/packages.test.ts [--only <name>]
import fs from "node:fs";
import path from "node:path";

import type { Case } from "./compare.ts";
import { MEET, runCases } from "./compare.ts";

const SCRATCH = process.env["VK_NODE_NET_PKGS"] ?? "/private/tmp/claude-501/s/683499648818/scratchpad/vk-node-net/pkgs";
const INSTALL = [
  "S=/private/tmp/claude-501/s/683499648818/scratchpad/vk-node-net; mkdir -p $S/home $S/cache $S/pkgs; touch $S/npmrc; cd $S/pkgs;",
  "echo '{\"name\":\"vk-node-net-pkgs\",\"private\":true}' > package.json;",
  "HOME=$S/home npm_config_userconfig=$S/npmrc npm_config_cache=$S/cache npm install --registry=https://registry.npmjs.org/ --no-audit --no-fund ws@8.23.2 sirv@3.0.2"
].join(" ");

function tree(root: string, prefix = ""): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of fs.readdirSync(path.join(root, prefix), { withFileTypes: true })) {
    const rel = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) Object.assign(files, tree(root, rel));
    else if (entry.isFile()) files[rel] = fs.readFileSync(path.join(root, rel), "utf8");
  }
  return files;
}

if (!fs.existsSync(path.join(SCRATCH, "node_modules/ws/package.json"))) throw new Error(`packages are missing; install them with:\n${INSTALL}`);
const modules = tree(SCRATCH, "node_modules");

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
  { name: "ws", files: { ...modules, "server.js": wsServer, "client.js": wsClient }, procs: [{ main: "server.js" }, { main: "client.js" }], timeoutMs: 60_000 },
  { name: "sirv", files: { ...modules, "server.js": sirvServer, "client.js": sirvClient }, procs: [{ main: "server.js" }, { main: "client.js" }], timeoutMs: 60_000 }
];

await runCases("net packages", CASES);
