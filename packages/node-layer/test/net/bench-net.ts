// Loopback throughput against host Node: a keep-alive http hello-world with 1 and 16 client
// connections, and a 100 MB TCP stream between two processes. Sides alternate, each run reports its
// error count, and layer runs report kernel syscalls per request or per MiB.
// Usage: node packages/node-layer/test/net/bench-net.ts [--runs 5] [--only http-1|http-16|stream]
import { openSession } from "../harness.ts";
import type { Case } from "./compare.ts";
import { MEET, onHost, onLayer } from "./compare.ts";

const flag = (name: string): string | undefined =>
  process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined;
const runs = Number(flag("--runs") ?? 5);
const only = flag("--only");

const httpServer = `${MEET}
const http = require('node:http');
const server = http.createServer((req, res) => {
  if (req.url === '/stop') { res.end(); return server.close(); }
  res.setHeader('content-type', 'text/plain');
  res.end('hello world');
});
server.keepAliveTimeout = 60000;
server.listen(0, '127.0.0.1', () => publish('port', String(server.address().port)));
`;

const httpClient = `${MEET}
const http = require('node:http');
const [connections, total] = [Number(process.argv[2]), Number(process.argv[3])];
waitFor('port').then(async (text) => {
  const port = Number(text);
  const agent = new http.Agent({ keepAlive: true, maxSockets: connections });
  const latencies = [];
  let errors = 0, done = 0, issued = 0;
  const one = () => new Promise((resolve) => {
    const started = performance.now();
    http.get({ host: '127.0.0.1', port, path: '/', agent }, (res) => {
      let body = '';
      res.setEncoding('utf8').on('data', (d) => (body += d)).on('end', () => {
        if (res.statusCode !== 200 || body !== 'hello world') errors++;
        latencies.push(performance.now() - started);
        resolve();
      });
    }).on('error', () => { errors++; resolve(); });
  });
  for (let i = 0; i < 50; i++) await one();
  latencies.length = 0;
  const begin = performance.now();
  const worker = async () => { while (issued < total) { issued++; await one(); done++; } };
  await Promise.all(Array.from({ length: connections }, worker));
  const seconds = (performance.now() - begin) / 1000;
  latencies.sort((a, b) => a - b);
  await new Promise((resolve) => http.get({ host: '127.0.0.1', port, path: '/stop', agent }, (res) => res.resume().on('end', resolve)));
  agent.destroy();
  console.log(JSON.stringify({ done, errors, rps: done / seconds, p50: latencies[Math.floor(latencies.length / 2)] }));
});
`;

const streamReceiver = `${MEET}
const net = require('node:net');
const server = net.createServer((socket) => {
  let bytes = 0, begin = 0, check = 0;
  socket.on('data', (data) => { if (begin === 0) begin = performance.now(); bytes += data.length; check = (check + data[data.length - 1]) % 65521; });
  socket.on('end', () => {
    const seconds = (performance.now() - begin) / 1000;
    console.log(JSON.stringify({ bytes, mibps: bytes / 1048576 / seconds, check }));
    socket.end();
    server.close();
  });
});
server.listen(0, '127.0.0.1', () => publish('port', String(server.address().port)));
`;

const streamSender = `${MEET}
const net = require('node:net');
const total = Number(process.argv[2]);
waitFor('port').then((port) => {
  const chunk = Buffer.alloc(65536, 7);
  let sent = 0;
  const socket = net.connect(Number(port), '127.0.0.1', function pump() {
    while (sent < total) { sent += chunk.length; if (!socket.write(chunk)) return socket.once('drain', pump); }
    socket.end();
  });
  socket.resume();
});
`;

const pingServer = `${MEET}
const net = require('node:net');
const server = net.createServer((socket) => { socket.setNoDelay(true); socket.on('data', (data) => socket.write(data)); socket.on('end', () => { socket.end(); server.close(); }); });
server.listen(0, '127.0.0.1', () => publish('port', String(server.address().port)));
`;

const pingClient = `${MEET}
const net = require('node:net');
const total = Number(process.argv[2]);
waitFor('port').then((port) => {
  const latencies = [];
  let sent = 0, started = 0, errors = 0;
  const socket = net.connect(Number(port), '127.0.0.1', () => { socket.setNoDelay(true); ping(); });
  const ping = () => { started = performance.now(); sent++; socket.write('x'); };
  socket.on('data', (data) => {
    if (data.length !== 1) errors++;
    if (sent > 50) latencies.push(performance.now() - started);
    if (sent < total + 50) return ping();
    latencies.sort((a, b) => a - b);
    console.log(JSON.stringify({ done: latencies.length, errors, rps: 1000 / (latencies.reduce((a, b) => a + b, 0) / latencies.length), p50: latencies[Math.floor(latencies.length / 2)] }));
    socket.end();
  });
});
`;

type Workload = {
  readonly name: string;
  readonly c: Case /** Requests or MiB one run moves, for kernel calls per unit; warmup and the stop request included. */;
  readonly units: number;
  readonly unitName: string;
};

const MB100 = 100 * 1024 * 1024;
const WORKLOADS: readonly Workload[] = [
  {
    name: "pingpong",
    c: {
      name: "bench-ping",
      files: { "server.js": pingServer, "client.js": pingClient },
      procs: [{ main: "server.js" }, { main: "client.js", args: ["5000"] }],
      timeoutMs: 300_000
    },
    units: 5050,
    unitName: "request"
  },
  {
    name: "http-1",
    c: {
      name: "bench-http-1",
      files: { "server.js": httpServer, "client.js": httpClient },
      procs: [{ main: "server.js" }, { main: "client.js", args: ["1", "3000"] }],
      timeoutMs: 300_000
    },
    units: 3050 + 1,
    unitName: "request"
  },
  {
    name: "http-16",
    c: {
      name: "bench-http-16",
      files: { "server.js": httpServer, "client.js": httpClient },
      procs: [{ main: "server.js" }, { main: "client.js", args: ["16", "6000"] }],
      timeoutMs: 300_000
    },
    units: 6050 + 1,
    unitName: "request"
  },
  {
    name: "stream",
    c: {
      name: "bench-stream",
      files: { "receiver.js": streamReceiver, "sender.js": streamSender },
      procs: [{ main: "receiver.js" }, { main: "sender.js", args: [String(MB100)] }],
      timeoutMs: 600_000
    },
    units: 100,
    unitName: "MiB"
  }
];

type Sample = Record<string, number>;
const parse = (stdout: string): Sample => JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as Sample;
const median = (values: readonly number[]): number =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? Number.NaN;
const range = (values: readonly number[], digits = 1): string => {
  const sorted = [...values].sort((a, b) => a - b);
  return `median ${median(values).toFixed(digits)} (${sorted[0]?.toFixed(digits)}-${sorted.at(-1)?.toFixed(digits)})`;
};

const session = await openSession();
try {
  for (const workload of WORKLOADS) {
    if (only !== undefined && workload.name !== only) continue;
    const host: Sample[] = [];
    const layer: Sample[] = [];
    const calls: number[] = [];
    for (let run = 0; run < runs; run += 1) {
      const hostOut = await onHost(workload.c);
      host.push(parse(hostOut.find((out) => out.stdout.trim() !== "")?.stdout ?? ""));
      const before = (await session.kernel.client.stats()).calls;
      const layerOut = await onLayer(session, workload.c);
      const after = (await session.kernel.client.stats()).calls;
      layer.push(parse(layerOut.find((out) => out.stdout.trim() !== "")?.stdout ?? ""));
      calls.push((after - before) / workload.units);
      const failed = [...hostOut, ...layerOut].filter((out) => out.code !== 0);
      if (failed.length > 0)
        throw new Error(`${workload.name} run ${run}: ${failed.map((out) => out.stderr).join("\n")}`);
    }
    const errors = [...host, ...layer].reduce((sum, sample) => sum + (sample["errors"] ?? 0), 0);
    if (workload.unitName === "request") {
      console.log(
        `${workload.name}: ${runs} alternating runs per side, ${errors} errors\n` +
          `  host  req/s ${range(
            host.map((s) => s["rps"] ?? 0),
            0
          )}, p50 ms ${range(
            host.map((s) => s["p50"] ?? 0),
            3
          )}\n` +
          `  layer req/s ${range(
            layer.map((s) => s["rps"] ?? 0),
            0
          )}, p50 ms ${range(
            layer.map((s) => s["p50"] ?? 0),
            3
          )}, kernel calls per request ${range(calls)}`
      );
    } else {
      const intact = [...host, ...layer].every((sample) => sample["bytes"] === MB100);
      console.log(
        `${workload.name}: ${runs} alternating runs per side, all ${MB100} bytes arrived: ${intact}\n` +
          `  host  MiB/s ${range(host.map((s) => s["mibps"] ?? 0))}\n` +
          `  layer MiB/s ${range(layer.map((s) => s["mibps"] ?? 0))}, kernel calls per MiB ${range(calls)}`
      );
    }
  }
} finally {
  await session.close();
}
