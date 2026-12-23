// perf_hooks.createHistogram inside a guest process against host Node: one script, run by both,
// prints every query for seeded value streams; the guest's lines must equal the host's.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import { openSession } from "./harness.ts";

const SCRIPT = String.raw`
const { createHistogram } = require('perf_hooks');
let seed = 0x9e3779b9;
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const show = (value) => typeof value === 'bigint' ? value + 'n' : Object.is(value, -0) ? '-0' : String(value);
const PERCENTILES = [0.001, 0.01, 0.1, 1, 2.5, 10, 25, 33.3, 50, 66.6, 75, 87.5, 90, 97.5, 99, 99.9, 99.99, 99.999, 100];
const report = (name, h) => {
  const line = (query, value) => console.log(name, query, show(value));
  for (const query of ['count', 'countBigInt', 'min', 'minBigInt', 'max', 'maxBigInt', 'mean', 'stddev', 'exceeds', 'exceedsBigInt'])
    line(query, h[query]);
  for (const p of PERCENTILES) {
    line('percentile(' + p + ')', h.percentile(p));
    line('percentileBigInt(' + p + ')', h.percentileBigInt(p));
  }
  for (const [key, value] of h.percentiles) line('percentiles[' + key + ']', value);
  for (const [key, value] of h.percentilesBigInt) line('percentilesBigInt[' + key + ']', value);
  line('toJSON', JSON.stringify(h));
};
const fill = (h, count, next) => { for (let i = 0; i < count; i++) h.record(next()); return h; };
const small = () => 1 + Math.floor(random() * 100);
const wide = (bits) => () => Math.floor(2 ** (random() * bits)) + 1;

report('empty', createHistogram());
report('one', fill(createHistogram(), 1, () => 42));
report('small', fill(createHistogram(), 5000, small));
for (let figures = 1; figures <= 5; figures++) report('wide40-f' + figures, fill(createHistogram({ figures }), 3000, wide(40)));
report('wide53', fill(createHistogram(), 2000, wide(52)));
report('lowest8', fill(createHistogram({ lowest: 8, highest: 1e6 }), 3000, wide(22)));
report('lowest1000-f2', fill(createHistogram({ lowest: 1000, highest: 2 ** 40, figures: 2 }), 3000, wide(40)));
report('lowest-odd', fill(createHistogram({ lowest: 1025, highest: 2 ** 45 + 7, figures: 4 }), 3000, wide(46)));
report('bigint-range', fill(createHistogram({ lowest: 16n, highest: 2n ** 62n }), 2000, () => BigInt(wide(40)()) * 4096n + 1n));
report('bigint-int64', fill(createHistogram({ lowest: 1n, highest: 2n ** 63n - 1n, figures: 1 }), 500, () => 2n ** 62n + BigInt(small())));
const a = fill(createHistogram({ figures: 2 }), 1500, wide(30));
const b = fill(createHistogram({ lowest: 4, highest: 2 ** 20, figures: 4 }), 1500, wide(24));
report('a', a);
report('b', b);
a.add(b);
report('a+b', a);
b.add(fill(createHistogram(), 100, wide(40)));
report('b+wide', b);
a.reset();
report('a-reset', a);
report('a-refill', fill(a, 700, small));
for (const bad of [0n, -5n, 2n ** 63n, 2n ** 64n + 3n]) {
  try { createHistogram().record(bad); console.log('record', show(bad), 'ok'); }
  catch (e) { console.log('record', show(bad), e.name, e.code, e.message); }
}
for (const options of [{ lowest: 0 }, { lowest: 10, highest: 19 }, { figures: 6 }, { lowest: 2n, highest: 3n }]) {
  try { createHistogram(options); console.log('create', JSON.stringify(options, (k, v) => typeof v === 'bigint' ? show(v) : v), 'ok'); }
  catch (e) { console.log('create', e.name, e.code); }
}
const delta = createHistogram();
for (let i = 0; i < 5; i++) delta.recordDelta();
console.log('recordDelta', delta.count, delta.min > 0, delta.exceeds);
`;

const host = spawnSync(process.execPath, ["-e", SCRIPT], { encoding: "utf8" });
assert.equal(host.status, 0, host.stderr);
const hostLines = host.stdout.trimEnd().split("\n");

const session = await openSession();
try {
  const guest = await session.run({ argv: ["-e", SCRIPT] });
  assert.equal(guest.code, 0, guest.stderr);
  const guestLines = guest.stdout.trimEnd().split("\n");
  const differing = hostLines.flatMap((line, i) =>
    guestLines[i] === line ? [] : [`host:  ${line}\nguest: ${guestLines[i] ?? "(missing)"}`]
  );
  assert.equal(guestLines.length, hostLines.length, "guest printed as many query results as host Node");
  assert.deepEqual(
    differing,
    [],
    `guest histogram queries differ from host Node:\n${differing.slice(0, 20).join("\n")}`
  );
  console.log(`histogram: ${hostLines.length} query results identical to host Node`);
} finally {
  await session.close();
}
