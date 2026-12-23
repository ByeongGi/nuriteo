// The lib table build-lib.ts writes: every module of third_party/node/lib reads back as its file,
// from a plain buffer and from a SharedArrayBuffer, and a cut-off table is refused.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { encodeLibTable, libSources } from "../src/lib-table.ts";

const packageRoot = path.resolve(import.meta.dirname, "..");
const table = new Uint8Array(fs.readFileSync(path.join(packageRoot, "dist/node-lib.bin")));
const sources = libSources(table);
const shared = new Uint8Array(new SharedArrayBuffer(table.byteLength));
shared.set(table);
const fromShared = libSources(shared);

const lib = path.join(packageRoot, "third_party/node/lib");
const files = fs.readdirSync(lib, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".js"));
let nonAscii = 0;
for (const file of files) {
  const id = file.slice(0, -3).split(path.sep).join("/");
  const text = fs.readFileSync(path.join(lib, file), "utf8");
  assert.equal(sources[id], text, `${id} reads back as its file`);
  assert.equal(fromShared[id], text, `${id} reads back from a shared buffer`);
  if (/[^\x00-\x7f]/.test(text)) nonAscii += 1;
}
assert.ok(nonAscii > 0, "some modules carry non-ASCII text");
assert.ok(Object.keys(sources).length > files.length, "the table also holds the embedded deps");
assert.deepEqual(libSources(encodeLibTable({ "a/ü": "ünïcode ✓", b: "" })), { "a/ü": "ünïcode ✓", b: "" });
assert.throws(() => libSources(table.subarray(0, 64)), /not a Node lib table/);
console.log(
  `lib table test ok: ${files.length} lib modules read back from plain and shared buffers, ${nonAscii} with non-ASCII text`
);
