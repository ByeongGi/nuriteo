import assert from "node:assert/strict";

import { MODULE_PREFIXES } from "../../../../packages/module-loader/src/service-worker/endpoint.ts";
import { kernelRuntimeHeaders, parseKernelRuntimeManifest, processWorkerCsp } from "../../src/runtime/kernel/kernel-runtime-assets.ts";
import { asText, decodeBaseline, encodeBaseline, isSyncedPath, reconcile } from "../../src/runtime/kernel/workspace-sync.ts";

const map = (entries: Record<string, string>) => new Map(Object.entries(entries));

{
  const actions = reconcile(
    map({ "same.txt": "a", "saved-elsewhere.txt": "a", "edited-here.txt": "a", "both.txt": "a", "deleted-here.txt": "a", "deleted-elsewhere.txt": "a", "both-gone-here.txt": "a" }),
    map({ "same.txt": "a", "saved-elsewhere.txt": "b", "edited-here.txt": "a", "both.txt": "b", "deleted-here.txt": "a", "both-gone-here.txt": "b", "new-on-server.txt": "n" }),
    map({ "same.txt": "a", "saved-elsewhere.txt": "a", "edited-here.txt": "c", "both.txt": "c", "deleted-elsewhere.txt": "a", "built.js": "x" })
  );
  assert.deepEqual(actions, [
    { kind: "to-kernel", path: "both-gone-here.txt", conflict: true },
    { kind: "to-workspace", path: "both.txt", conflict: true },
    { kind: "to-workspace", path: "built.js", conflict: false },
    { kind: "delete-in-kernel", path: "deleted-elsewhere.txt", conflict: false },
    { kind: "delete-in-workspace", path: "deleted-here.txt", conflict: false },
    { kind: "to-workspace", path: "edited-here.txt", conflict: false },
    { kind: "to-kernel", path: "new-on-server.txt", conflict: false },
    { kind: "to-kernel", path: "saved-elsewhere.txt", conflict: false }
  ]);
}

{
  const fresh = reconcile(new Map(), map({ "src/main.js": "m", "package.json": "p" }), new Map());
  assert.deepEqual(fresh.map((action) => action.kind), ["to-kernel", "to-kernel"], "an empty kernel takes every workspace file");
  assert.deepEqual(reconcile(map({ "a": "1" }), map({ "a": "1" }), map({ "a": "1" })), [], "agreement needs no action");
}

assert.equal(isSyncedPath("src/main.js"), true);
assert.equal(isSyncedPath("node_modules/vite/package.json"), false);
assert.equal(isSyncedPath("packages/a/node_modules/x.js"), false);
assert.equal(isSyncedPath(".git/HEAD"), false);
assert.equal(asText(new TextEncoder().encode("한글 text")), "한글 text");
assert.equal(asText(new Uint8Array([0xff, 0xfe, 0x00])), null);
assert.deepEqual(decodeBaseline(encodeBaseline(map({ "b": "2", "a": "1" }))), map({ "a": "1", "b": "2" }));
assert.deepEqual(decodeBaseline(new TextEncoder().encode("not json")), new Map());
assert.deepEqual(decodeBaseline(null), new Map());

const revision = "a".repeat(64);
const origin = "https://studio.example";
assert.deepEqual(kernelRuntimeHeaders("/kernel-runtime/manifest.json", origin), { "Cache-Control": "no-store" });
assert.equal(kernelRuntimeHeaders(`/kernel-runtime/${revision}/process-worker.js`, origin)?.["Content-Security-Policy"], processWorkerCsp(origin));
assert.equal(kernelRuntimeHeaders(`/kernel-runtime/${revision}/kernel-worker.js`, origin)?.["Content-Security-Policy"], undefined, "only guest code is restricted");
assert.equal(kernelRuntimeHeaders(`/kernel-runtime/${revision}/module-sw.js`, origin)?.["Cache-Control"], "no-cache");
assert.equal(kernelRuntimeHeaders("/runtime/manifest.json", origin), undefined, "the shipped runtime's paths are untouched");
assert.equal(kernelRuntimeHeaders(`/kernel-runtime/${revision}/../secret`, origin), undefined);
const cspWords = processWorkerCsp(origin).split(/[\s;]+/u);
for (const prefix of MODULE_PREFIXES) assert.ok(cspWords.includes(`${origin}${prefix}`), `the process worker may load ${prefix}`);
assert.match(processWorkerCsp(origin), /connect-src 'none'/u);
assert.equal(processWorkerCsp(origin).split(" ").filter((word) => word.startsWith(origin)).length, MODULE_PREFIXES.length, "every module path and no other path on the origin");

assert.equal(parseKernelRuntimeManifest({ schemaVersion: 1, revision, files: [], programs: ["/bin/sh"] })?.revision, revision);
assert.equal(parseKernelRuntimeManifest({ schemaVersion: 1, revision: "nope", files: [], programs: [] }), null);
assert.equal(parseKernelRuntimeManifest({ schemaVersion: 1, revision, files: [], programs: ["sh"] }), null);

console.log("kernel workspace sync and runtime headers ok");
