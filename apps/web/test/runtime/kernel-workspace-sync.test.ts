import assert from "node:assert/strict";

import {
  kernelRuntimeHeaders,
  parseKernelRuntimeManifest,
  PROCESS_WORKER_CSP
} from "../../src/runtime/kernel/kernel-runtime-assets.ts";
import {
  asText,
  decodeBaseline,
  encodeBaseline,
  isKernelOnlyName,
  isSyncedPath,
  reconcile,
  SeenRevision
} from "../../src/runtime/kernel/workspace-sync.ts";

const map = (entries: Record<string, string>) => new Map(Object.entries(entries));

{
  const actions = reconcile(
    map({
      "same.txt": "a",
      "saved-elsewhere.txt": "a",
      "edited-here.txt": "a",
      "both.txt": "a",
      "deleted-here.txt": "a",
      "deleted-elsewhere.txt": "a",
      "both-gone-here.txt": "a"
    }),
    map({
      "same.txt": "a",
      "saved-elsewhere.txt": "b",
      "edited-here.txt": "a",
      "both.txt": "b",
      "deleted-here.txt": "a",
      "both-gone-here.txt": "b",
      "new-on-server.txt": "n"
    }),
    map({
      "same.txt": "a",
      "saved-elsewhere.txt": "a",
      "edited-here.txt": "c",
      "both.txt": "c",
      "deleted-elsewhere.txt": "a",
      "built.js": "x"
    })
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
  assert.deepEqual(
    fresh.map((action) => action.kind),
    ["to-kernel", "to-kernel"],
    "an empty kernel takes every workspace file"
  );
  assert.deepEqual(reconcile(map({ a: "1" }), map({ a: "1" }), map({ a: "1" })), [], "agreement needs no action");
}

{
  const actions = reconcile(
    map({ ".next/dev/server/app.js": "s", "src/page.tsx": "p" }),
    map({
      ".next/dev/server/app.js": "s",
      ".next/static/chunks/main.js": "c",
      "apps/site/.next/trace": "t",
      "src/page.tsx": "p",
      "src/new.tsx": "n"
    }),
    map({ ".next/build-manifest.json": "k", "node_modules/next/package.json": "k", "src/page.tsx": "p" })
  );
  assert.deepEqual(
    actions,
    [
      { kind: "delete-in-workspace", path: ".next", conflict: false },
      { kind: "delete-in-workspace", path: "apps/site/.next", conflict: false },
      { kind: "to-kernel", path: "src/new.tsx", conflict: false }
    ],
    "build output an earlier sync copied into the workspace is removed there, once per directory, and never copied either way"
  );
  assert.deepEqual(
    reconcile(new Map(), new Map(), map({ ".next/server/app.js": "k", ".git/HEAD": "k", "src/page.tsx": "p" })),
    [{ kind: "to-workspace", path: "src/page.tsx", conflict: false }],
    "kernel-only paths never reach the workspace"
  );
}

{
  let revision = 0;
  const seen = new SeenRevision();
  assert.equal(seen.take(revision), true, "the first look at the workspace is a change");
  assert.equal(seen.take(revision), false, "nothing changed since");
  seen.own(
    () => revision,
    () => (revision += 1)
  );
  assert.equal(seen.take(revision), false, "a write that copies kernel content needs no push");
  revision += 1;
  seen.own(
    () => revision,
    () => (revision += 1)
  );
  assert.equal(seen.take(revision), true, "an edit made while kernel content was being copied is still pushed");
  assert.equal(seen.take(revision), false);
  seen.reset();
  assert.equal(seen.take(revision), true, "a restarted kernel takes the workspace again");
}

assert.equal(isSyncedPath("src/main.js"), true);
assert.equal(isSyncedPath("node_modules/vite/package.json"), false);
assert.equal(isSyncedPath("packages/a/node_modules/x.js"), false);
assert.equal(isSyncedPath(".git/HEAD"), false);
assert.equal(isSyncedPath(".next/dev/cache/webpack/client-development/1.pack.gz"), false);
assert.equal(isSyncedPath("apps/site/.next/trace"), false);
assert.equal(isSyncedPath("src/next.config.ts"), true);
assert.equal(isKernelOnlyName(".next"), true, "the kernel's tree walk skips .next");
assert.equal(asText(new TextEncoder().encode("한글 text")), "한글 text");
assert.equal(asText(new Uint8Array([0xff, 0xfe, 0x00])), null);
assert.deepEqual(decodeBaseline(encodeBaseline(map({ b: "2", a: "1" }))), map({ a: "1", b: "2" }));
assert.deepEqual(decodeBaseline(new TextEncoder().encode("not json")), new Map());
assert.deepEqual(decodeBaseline(null), new Map());

const revision = "a".repeat(64);
assert.deepEqual(kernelRuntimeHeaders("/kernel-runtime/manifest.json"), { "Cache-Control": "no-store" });
assert.equal(
  kernelRuntimeHeaders(`/kernel-runtime/${revision}/process-worker.js`)?.["Content-Security-Policy"],
  PROCESS_WORKER_CSP
);
assert.equal(
  kernelRuntimeHeaders(`/kernel-runtime/${revision}/kernel-worker.js`)?.["Content-Security-Policy"],
  undefined,
  "only guest code is restricted"
);
assert.equal(kernelRuntimeHeaders(`/kernel-runtime/${revision}/module-sw.js`)?.["Cache-Control"], "no-cache");
assert.equal(kernelRuntimeHeaders("/runtime/manifest.json"), undefined, "the shipped runtime's paths are untouched");
assert.equal(kernelRuntimeHeaders(`/kernel-runtime/${revision}/../secret`), undefined);
assert.match(PROCESS_WORKER_CSP, /connect-src 'none'/u);
assert.match(PROCESS_WORKER_CSP, /script-src 'self' data: /u);
assert.doesNotMatch(
  PROCESS_WORKER_CSP,
  /https?:/u,
  "the policy names no host, so it is the same for every runtime origin"
);

assert.equal(
  parseKernelRuntimeManifest({ schemaVersion: 1, revision, files: [], programs: ["/bin/sh"] })?.revision,
  revision
);
assert.equal(parseKernelRuntimeManifest({ schemaVersion: 1, revision: "nope", files: [], programs: [] }), null);
assert.equal(parseKernelRuntimeManifest({ schemaVersion: 1, revision, files: [], programs: ["sh"] }), null);

console.log("kernel workspace sync and runtime headers ok");
