import assert from "node:assert/strict";

import { textReplacement } from "../../src/projects/_utils/text-replacement.ts";
import {
  decodeDocFrame,
  encodeDocFrame,
  parseServerMessage,
  realtimeUrl
} from "../../src/projects/studio/_utils/studio-collaboration-protocol.ts";
import { realtimeProxyDecision } from "../../src/lib/api/realtime-proxy.ts";

// Frames carry the file path ahead of the y-protocols message.
const frame = encodeDocFrame("src/한글.ts", new Uint8Array([0, 1, 2]));
assert.deepEqual([...frame.subarray(0, 2)], [0, 13]);
const decoded = decodeDocFrame(frame);
assert.equal(decoded?.path, "src/한글.ts");
assert.deepEqual([...(decoded?.message ?? [])], [0, 1, 2]);
assert.equal(decodeDocFrame(new Uint8Array([0])), undefined);
assert.equal(decodeDocFrame(new Uint8Array([0, 9, 97])), undefined);
assert.equal(decodeDocFrame(new Uint8Array([0, 1, 0xff])), undefined);
assert.throws(() => encodeDocFrame("", new Uint8Array()));

assert.equal(parseServerMessage("{"), undefined);
assert.equal(parseServerMessage("[]"), undefined);
assert.deepEqual(parseServerMessage('{"type":"ready","path":"a.ts"}'), { type: "ready", path: "a.ts" });

assert.equal(
  realtimeUrl(
    { host: "nuriteo.example:8443", protocol: "https:" },
    { id: "p", ownerId: "o", ownerType: "organization" }
  ),
  "wss://nuriteo.example:8443/api/v1/workspaces/organizations/o/projects/p/realtime"
);
assert.equal(
  realtimeUrl({ host: "localhost:3100", protocol: "http:" }, { id: "p", ownerId: "u", ownerType: "user" }),
  "ws://localhost:3100/api/v1/workspaces/users/u/projects/p/realtime"
);

// The smallest replacement keeps the shared prefix and suffix, and never splits a surrogate pair.
assert.equal(textReplacement("same", "same"), undefined);
assert.deepEqual(textReplacement("hello world", "hello brave world"), { index: 6, remove: 0, insert: "brave " });
assert.deepEqual(textReplacement("abcabc", "abc"), { index: 3, remove: 3, insert: "" });
assert.deepEqual(textReplacement("x😀y", "x😁y"), { index: 1, remove: 2, insert: "😁" });
for (const [before, after] of [
  ["", "new"],
  ["old", ""],
  ["aaa", "aaaa"],
  ["ab😀", "ab😀😀"]
] as const) {
  const replacement = textReplacement(before, after);
  assert.ok(replacement);
  assert.equal(
    before.slice(0, replacement.index) + replacement.insert + before.slice(replacement.index + replacement.remove),
    after
  );
}

// The middleware hands only WebSocket upgrades for the room path to Core.
const roomPath =
  "/api/v1/workspaces/users/0b6f2b8e-0c39-4f53-9f39-0a6f1f2f6a10/projects/7d9e0d3c-6a2b-4b8f-8e0a-1b2c3d4e5f60/realtime";
const core = "http://core.internal:8080";
assert.equal(realtimeProxyDecision("/api/v1/projects", "websocket", core), undefined);
assert.equal(realtimeProxyDecision(`${roomPath}/x`, "websocket", core), undefined);
assert.deepEqual(realtimeProxyDecision(roomPath, null, core), { kind: "refuse", status: 426 });
const rewrite = realtimeProxyDecision(roomPath, "WebSocket", core);
assert.equal(rewrite?.kind, "rewrite");
assert.equal(rewrite.kind === "rewrite" ? rewrite.url.href : "", `${core}${roomPath}`);
assert.deepEqual(realtimeProxyDecision(roomPath, "websocket", "not a url"), { kind: "refuse", status: 503 });
assert.deepEqual(realtimeProxyDecision(roomPath, "websocket", "http://user:pw@core"), { kind: "refuse", status: 503 });
