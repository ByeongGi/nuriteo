// Per-message time through HTTPParser.execute for a hello-world request and response, on host Node
// and on the layer, alternating rounds. Usage: node packages/node-layer/test/net/bench-http-parser.ts [rounds]
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openSession } from "../harness.ts";

const ROUNDS = Number(process.argv[2] ?? 7);
const SCRIPT = String.raw`
const { HTTPParser } = require('_http_common');
const shapes = {
  request: [HTTPParser.REQUEST, 'GET / HTTP/1.1\r\nHost: localhost:5173\r\nUser-Agent: Mozilla/5.0\r\nAccept: */*\r\nConnection: keep-alive\r\n\r\n'],
  response: [HTTPParser.RESPONSE, 'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nDate: Thu, 11 Dec 2026 00:00:00 GMT\r\nConnection: keep-alive\r\nKeep-Alive: timeout=5\r\nContent-Length: 12\r\n\r\nHello World\n'],
};
const results = {};
for (const [name, [type, text]] of Object.entries(shapes)) {
  const parser = new HTTPParser();
  parser.initialize(type, {}, 0, 0);
  let messages = 0;
  let sink = 0;
  parser[HTTPParser.kOnHeadersComplete] = (major, minor, headers, method, url) => { sink += headers.length + (url ? url.length : 0); return 0; };
  parser[HTTPParser.kOnBody] = (b) => { sink += b.length; };
  parser[HTTPParser.kOnMessageComplete] = () => { messages++; };
  const data = Buffer.from(text, 'latin1');
  for (let i = 0; i < 20000; i++) parser.execute(data);
  const n = 100000;
  messages = 0;
  const start = process.hrtime.bigint();
  for (let i = 0; i < n; i++) parser.execute(data);
  const ns = Number(process.hrtime.bigint() - start);
  if (messages !== n || sink === 0) throw new Error('parsed ' + messages + ' of ' + n + ' messages');
  results[name] = ns / n / 1000;
}
console.log(JSON.stringify(results));
`;

const hostNode = "/Users/byeonggi/.local/share/mise/installs/node/24.17.0/bin/node";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-http-parser-"));
const file = path.join(dir, "bench.js");
fs.writeFileSync(file, SCRIPT);
const session = await openSession();
const samples: Record<string, Record<string, number[]>> = { host: {}, layer: {} };
const record = (side: string, line: string): void => {
  for (const [shape, us] of Object.entries(JSON.parse(line) as Record<string, number>)) (samples[side]![shape] ??= []).push(us);
};
try {
  await session.plumber.writeFiles({ "/workspace/bench-http-parser.js": SCRIPT });
  for (let round = 0; round < ROUNDS; round += 1) {
    const host = spawnSync(fs.existsSync(hostNode) ? hostNode : process.execPath, [file], { encoding: "utf8" });
    if (host.status !== 0) throw new Error(`host: ${host.stderr}`);
    record("host", host.stdout.trim());
    const layer = await session.run({ argv: ["/workspace/bench-http-parser.js"], cwd: "/workspace", timeoutMs: 120_000 });
    if (layer.code !== 0) throw new Error(`layer: ${layer.stderr}`);
    record("layer", layer.stdout.trim());
  }
} finally {
  await session.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
const summary = (values: number[]): string => {
  const sorted = [...values].sort((a, b) => a - b);
  return `median ${sorted[sorted.length >> 1]!.toFixed(3)} µs, range ${sorted[0]!.toFixed(3)}..${sorted[sorted.length - 1]!.toFixed(3)}`;
};
for (const shape of Object.keys(samples["host"]!)) {
  const host = samples["host"]![shape]!;
  const layer = samples["layer"]![shape]!;
  const ratio = [...layer].sort((a, b) => a - b)[layer.length >> 1]! / [...host].sort((a, b) => a - b)[host.length >> 1]!;
  console.log(`${shape}: host ${summary(host)}; layer ${summary(layer)}; layer/host ${ratio.toFixed(2)}x over ${ROUNDS} rounds`);
}
