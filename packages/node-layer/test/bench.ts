// Cold boot, a large require graph, and a file-heavy walk, on the layer (Node worker_threads +
// wasm kernel) and on host Node, alternating sides. Usage:
//   node packages/node-layer/test/bench.ts [runs] [packages-dir]
// packages-dir must hold node_modules/lodash and node_modules/typescript; by default it is
// tests/fixtures/node-layer-bench, installed by `pnpm fetch:test-inputs`.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { requireTree } from "../../module-loader/test/browser/test-inputs.ts";
import { openSession } from "./harness.ts";

const runs = Number(process.argv[2] ?? 7);
const packagesDir = process.argv[3] ?? requireTree("node-layer-bench");
if (!fs.existsSync(path.join(packagesDir, "node_modules/lodash")))
  throw new Error(`${packagesDir}/node_modules/lodash is missing`);

const PROGRAMS = {
  hello: "console.log(JSON.stringify({ firstLineAt: Date.now(), heapUsed: process.memoryUsage().heapUsed }));",
  requireGraph: `
const fs = require('fs');
const t0 = process.hrtime.bigint();
const files = fs.readdirSync('node_modules/lodash').filter((f) => f.endsWith('.js'));
for (const f of files) require('./node_modules/lodash/' + f);
const t1 = process.hrtime.bigint();
const ts = require('typescript');
const t2 = process.hrtime.bigint();
console.log(JSON.stringify({ lodashFiles: files.length, modules: Object.keys(require.cache).length, lodashMs: Number(t1 - t0) / 1e6, typescriptMs: Number(t2 - t1) / 1e6, tsVersion: ts.version }));
`,
  walk: `
const fs = require('fs');
const path = require('path');
const t0 = process.hrtime.bigint();
let files = 0, dirs = 0, bytes = 0, hash = 0;
const walk = (dir) => {
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) { dirs++; walk(p); }
    else if (d.isFile()) { files++; const b = fs.readFileSync(p); bytes += b.length; hash = (hash * 31 + b[0] + b.length) >>> 0; fs.statSync(p); }
  }
};
walk('node_modules');
console.log(JSON.stringify({ files, dirs, bytes, hash, walkMs: Number(process.hrtime.bigint() - t0) / 1e6 }));
`
};

type Sample = Record<string, number | string>;
const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "node-layer-bench-"));
fs.cpSync(path.join(packagesDir, "node_modules"), path.join(hostDir, "node_modules"), { recursive: true });
for (const [name, source] of Object.entries(PROGRAMS)) fs.writeFileSync(path.join(hostDir, `${name}.js`), source);

function seedFiles(root: string): Record<string, Uint8Array> {
  const files: Record<string, Uint8Array> = {};
  const walk = (dir: string, rel: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, `${rel}/${entry.name}`);
      else if (entry.isFile()) files[`${rel}/${entry.name}`] = new Uint8Array(fs.readFileSync(full));
    }
  };
  walk(root, "/workspace/bench/node_modules");
  return files;
}

const session = await openSession();
const samples: Record<string, Sample[]> = {};
const record = (key: string, sample: Sample): void => {
  (samples[key] ??= []).push(sample);
};

try {
  const seeded = seedFiles(path.join(packagesDir, "node_modules"));
  const entries = Object.entries(seeded);
  for (let i = 0; i < entries.length; i += 200)
    await session.plumber.writeFiles(Object.fromEntries(entries.slice(i, i + 200)));
  await session.plumber.writeFiles(
    Object.fromEntries(Object.entries(PROGRAMS).map(([name, source]) => [`/workspace/bench/${name}.js`, source]))
  );

  for (let run = 0; run < runs; run += 1) {
    for (const name of Object.keys(PROGRAMS)) {
      const before = Date.now();
      const statsBefore = await session.kernel.client.stats();
      const layer = await session.run({
        argv: [`/workspace/bench/${name}.js`],
        cwd: "/workspace/bench",
        timeoutMs: 120_000
      });
      const statsAfter = await session.kernel.client.stats();
      if (layer.code !== 0) throw new Error(`${name} failed on the layer: ${layer.stderr}`);
      const out: Sample = JSON.parse(layer.stdout);
      record(`layer ${name}`, {
        ...out,
        ...(name === "hello" ? { createToFirstLineMs: Number(out["firstLineAt"]) - before } : {}),
        libLoadMs: layer.timings.libLoadMs,
        bootstrapMs: layer.timings.bootMs,
        heapAtBoot: layer.heapUsedAtBoot,
        compiledBuiltins: layer.compiled,
        syscalls: statsAfter.calls - statsBefore.calls
      });

      const hostBefore = Date.now();
      const host = spawnSync(process.execPath, [`${name}.js`], { cwd: hostDir, encoding: "utf8", maxBuffer: 1 << 26 });
      if (host.status !== 0) throw new Error(`${name} failed on host Node: ${host.stderr}`);
      const hostOut: Sample = JSON.parse(host.stdout);
      record(`host ${name}`, {
        ...hostOut,
        ...(name === "hello" ? { spawnToFirstLineMs: Number(hostOut["firstLineAt"]) - hostBefore } : {})
      });
    }
  }
} finally {
  await session.close();
  fs.rmSync(hostDir, { recursive: true, force: true });
}

const summary: Record<string, Record<string, string>> = {};
for (const [key, list] of Object.entries(samples)) {
  const fields = Object.keys(list[0] ?? {}).filter(
    (field) => typeof list[0]?.[field] === "number" && field !== "firstLineAt" && field !== "hash"
  );
  summary[key] = Object.fromEntries(
    fields.map((field) => {
      const values = list.map((sample) => Number(sample[field])).sort((a, b) => a - b);
      const median = values[Math.floor(values.length / 2)] ?? Number.NaN;
      return [field, `${median.toFixed(1)} [${(values[0] ?? 0).toFixed(1)}-${(values.at(-1) ?? 0).toFixed(1)}]`];
    })
  );
}
console.log(
  `runs per cell: ${runs}, load average ${os
    .loadavg()
    .map((x) => x.toFixed(2))
    .join(" ")}, ${os.cpus().length} cores`
);
console.log(JSON.stringify(summary, null, 1));
const check = (key: string, field: string): string => String(samples[key]?.[0]?.[field]);
console.log(
  `same results: walk files ${check("layer walk", "files")} vs ${check("host walk", "files")}, hash ${check("layer walk", "hash")} vs ${check("host walk", "hash")}; modules ${check("layer requireGraph", "modules")} vs ${check("host requireGraph", "modules")}`
);
