// Every place a binding calls a guest function goes through Loop.callback (or, inside one, through
// runInFrame), which runs it in the async context frame of the resource it belongs to, as
// node::MakeCallback does. This fails when a binding gains a call into guest code that is not
// within a few lines of one of those, unless it is listed below with the reason it needs none.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const dir = path.resolve(import.meta.dirname, "../src/bindings");
/** A call of a guest-supplied function: an `on*` handler, a completion, or a close callback. */
const GUEST_CALL =
  /Reflect\.apply\((on[a-z]+|oncomplete|ondone|handler|emitMessage|done|callback)\b|\b(on[a-z]+|callback)\.call\(|\bonexit\?\.\(|#callback\?\.call/;
/** http2.ts's makeCallback is Loop.callback outside any callback scope and runInFrame inside one. */
const SCOPES = /loop\.callback\(|later\(this|runInFrame\(|makeCallback\(/;
const WINDOW = 6;
/** Calls that need no scope of their own, by file and a fragment of the line. */
const ALLOWED: readonly (readonly [string, string, string])[] = [
  ["crypto-job.ts", "Reflect.apply(ondone, job, [error, result])", "settle runs only inside finish's loop.callback"],
  [
    "crypto-keys.ts",
    "Reflect.apply(callback, undefined, [NativeKeyObject])",
    "runs synchronously while lib/ builds its KeyObject classes"
  ],
  [
    "crypto-keys.ts",
    "Reflect.apply(callback, undefined, [NativeCryptoKey])",
    "runs synchronously while lib/ builds its CryptoKey classes"
  ],
  [
    "crypto-x509.ts",
    "Reflect.apply(callback, undefined, [X509Certificate])",
    "runs synchronously while lib/ builds its X509Certificate class"
  ],
  [
    "stream-handle.ts",
    "Reflect.apply(onconnection, this, [status, client])",
    "#connection runs only inside loop.callback"
  ],
  [
    "zlib.ts",
    "Reflect.apply(onerror, this, [error.message, error.err, error.code])",
    "emitError runs inside #afterWork's loop.callback, or synchronously in the guest's own write"
  ]
];

const unscoped: string[] = [];
let calls = 0;
for (const file of fs
  .readdirSync(dir)
  .filter((name) => name.endsWith(".ts"))
  .sort()) {
  const lines = fs.readFileSync(path.join(dir, file), "utf8").split("\n");
  lines.forEach((line, index) => {
    if (!GUEST_CALL.test(line)) return;
    calls += 1;
    if (ALLOWED.some(([name, fragment]) => name === file && line.includes(fragment))) return;
    if (lines.slice(Math.max(0, index - WINDOW), index + 1).some((near) => SCOPES.test(near))) return;
    unscoped.push(`${file}:${index + 1}: ${line.trim()}`);
  });
}
assert.deepEqual(
  unscoped,
  [],
  "a binding calls guest code outside Loop.callback; route it through loop.callback(resource, ...)"
);
console.log(
  `binding callbacks test ok: ${calls} guest calls in the bindings, each inside Loop.callback or runInFrame or listed`
);
