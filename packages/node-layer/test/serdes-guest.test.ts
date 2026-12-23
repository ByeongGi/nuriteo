// v8.serialize inside a guest process, compared with host Node: `node -e` printing the bytes, and
// child_process.fork with `serialization: 'advanced'`. Needs the kernel wasm and the lib table.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { assertMatchesHost, runOnHost, runOnLayer } from "./compare.ts";
import { openSession } from "./harness.ts";
import type { Scenario } from "./scenarios.ts";

const PRINT_BYTES = `
const v8 = require('v8');
const error = new TypeError('bad', { cause: 1n });
error.stack = 'TypeError: bad';
const values = [1, -0, 2 ** 31, 'a\\u1234', 10n ** 20n, [1, , 'x'], { b: 1, 2: [1.5, 2] }, new Map([[1n, new Date(0)]]),
  new Set([/x/gi]), Buffer.from('hi'), new Uint16Array([1, 2]), error];
for (const value of values) {
  const bytes = v8.serialize(value);
  console.log(bytes.toString('hex'), require('util').inspect(v8.deserialize(bytes), { depth: 4 }));
}
try { v8.serialize(() => 1); } catch (e) { console.log(e.name, e.message); }
`;

const FORK_ADVANCED: Scenario = {
  name: "serdes-fork-advanced",
  main: "main.js",
  files: {
    "child.js": `
process.on('message', (m) => {
  const [[key, date]] = m;
  process.send(new Map([[key * 2n, new Date(date.getTime() + 1)]]));
  process.disconnect();
});
`,
    "main.js": `
const { fork } = require('child_process');
const child = fork('child.js', { serialization: 'advanced' });
child.on('message', (m) => console.log('parent got', m instanceof Map, [...m].map(([k, d]) => [typeof k, String(k), d instanceof Date, d.toISOString()])));
child.on('exit', (code) => console.log('child exit', code));
child.send(new Map([[2n ** 70n, new Date(0)]]));
`
  }
};

const session = await openSession();
try {
  const host = spawnSync(process.execPath, ["-e", PRINT_BYTES], { encoding: "utf8" });
  assert.equal(host.status, 0, host.stderr);
  const guest = await session.run({ argv: ["-e", PRINT_BYTES] });
  assert.equal(guest.code, 0, guest.stderr);
  assert.equal(guest.stdout, host.stdout, "v8.serialize bytes and v8.deserialize results in the guest match host Node");
  console.log(`serdes guest: node -e printed ${guest.stdout.trim().split("\n").length} lines identical to host Node`);

  const hostRoot = fs.mkdtempSync(path.join(os.tmpdir(), "node-layer-serdes-"));
  try {
    const layer = await runOnLayer(session, FORK_ADVANCED);
    assertMatchesHost(FORK_ADVANCED, layer, runOnHost(hostRoot, FORK_ADVANCED));
    console.log(
      `serdes guest: fork with serialization 'advanced' round-tripped a Map of a BigInt and a Date: ${layer.stdout.trim().split("\n").join(" | ")}`
    );
  } finally {
    fs.rmSync(hostRoot, { recursive: true, force: true });
  }
} finally {
  await session.close();
}
