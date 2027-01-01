import assert from "node:assert/strict";

import {
  absolutePath,
  bytesOf,
  MAX_OUTPUT_BYTES,
  ownedBytes,
  parseEvent,
  parseRequest,
  ProtocolError,
  relativePath,
  replies
} from "../../src/runtime/kernel/kernel-frame-protocol.ts";
import {
  parseRuntimeHost,
  resolveRuntimeOriginConfiguration,
  runtimeFrameHeaders,
  runtimeHostLabel,
  runtimeOrigin,
  sameSite,
  verifyRuntimeHostLabel
} from "../../src/runtime/kernel/runtime-origin.ts";

const KEY = "dGVzdC1vbmx5LWtleS1mb3ItdGhlLWtlcm5lbC10ZXM";
const OTHER_KEY = "b3RoZXIta2V5LWZvci10aGUta2VybmVsLXRlc3RzLTEy";
const USER = "0199ee6c-c777-7000-8000-00000000c001";
const PROJECT = "0199ee6c-c777-7000-8000-00000000c002";

{
  const label = await runtimeHostLabel(KEY, USER, PROJECT);
  assert.match(label, /^k-[a-z2-7]{42}$/u);
  assert.equal(
    await runtimeHostLabel(KEY, USER, PROJECT),
    label,
    "the same user and project always get the same origin, so stored files stay reachable"
  );
  assert.notEqual(
    await runtimeHostLabel(KEY, USER, "0199ee6c-c777-7000-8000-00000000c003"),
    label,
    "another project gets another origin"
  );
  assert.notEqual(
    await runtimeHostLabel(KEY, "0199ee6c-c777-7000-8000-00000000c009", PROJECT),
    label,
    "another user gets another origin"
  );
  assert.equal(label.includes(PROJECT.slice(0, 8)), false, "the name does not reveal the project");
  assert.equal(await verifyRuntimeHostLabel(KEY, label), true);
  assert.equal(await verifyRuntimeHostLabel(OTHER_KEY, label), false, "a label made with another key is refused");
  const flipped = `${label.slice(0, -1)}${label.endsWith("a") ? "b" : "a"}`;
  assert.equal(await verifyRuntimeHostLabel(KEY, flipped), false, "a label with a changed MAC is refused");
  const forged = `k-${"a".repeat(42)}`;
  assert.equal(await verifyRuntimeHostLabel(KEY, forged), false, "an invented label is refused");
  assert.equal(
    await verifyRuntimeHostLabel(KEY, `r-${label.slice(2)}`),
    false,
    "a preview-shaped label is not a runtime label"
  );
  assert.equal(parseRuntimeHost(`${label}.runtime.localhost`, "runtime.localhost"), label);
  assert.equal(parseRuntimeHost(`${label}.runtime.localhost.`, "runtime.localhost"), label);
  assert.equal(parseRuntimeHost(`x.${label}.runtime.localhost`, "runtime.localhost"), null, "one label only");
  assert.equal(parseRuntimeHost(`${label}.preview.localhost`, "runtime.localhost"), null);
  console.log("  ok runtime labels are stable per user and project, opaque, and checked with the key alone");
}

{
  const loopback = resolveRuntimeOriginConfiguration({
    NURITEO_EXTERNAL_URL: "http://127.0.0.1:3000/",
    NURITEO_RUNTIME_BASE_DOMAIN: "runtime.localhost"
  });
  assert.deepEqual(loopback, {
    status: "enabled",
    applicationOrigin: "http://127.0.0.1:3000",
    baseDomain: "runtime.localhost",
    protocol: "http:",
    publicPort: "3000",
    development: true
  });
  assert.equal(
    runtimeOrigin(loopback.status === "enabled" ? loopback : assert.fail(), "k-x"),
    "http://k-x.runtime.localhost:3000"
  );
  assert.equal(
    resolveRuntimeOriginConfiguration({
      NURITEO_EXTERNAL_URL: "http://localhost:3000/",
      NURITEO_RUNTIME_BASE_DOMAIN: "runtime.localhost"
    }).status,
    "enabled",
    "Chrome puts *.localhost names on sites of their own"
  );
  assert.deepEqual(resolveRuntimeOriginConfiguration({ NURITEO_EXTERNAL_URL: "https://studio.example.com/" }), {
    status: "not-configured",
    development: false
  });
  assert.deepEqual(
    resolveRuntimeOriginConfiguration({
      NURITEO_EXTERNAL_URL: "https://studio.example.com/",
      NURITEO_RUNTIME_BASE_DOMAIN: "runtime.example.com",
      NURITEO_RUNTIME_WILDCARD_READY: "true"
    }),
    { status: "refused", problem: "same-site", baseDomain: "runtime.example.com" }
  );
  assert.deepEqual(
    resolveRuntimeOriginConfiguration({
      NURITEO_EXTERNAL_URL: "https://studio.example.com/",
      NURITEO_RUNTIME_BASE_DOMAIN: "example-run.net"
    }),
    { status: "refused", problem: "wildcard-not-ready", baseDomain: "example-run.net" }
  );
  assert.equal(
    resolveRuntimeOriginConfiguration({
      NURITEO_EXTERNAL_URL: "https://studio.example.com/",
      NURITEO_RUNTIME_BASE_DOMAIN: "example-run.net",
      NURITEO_RUNTIME_WILDCARD_READY: "true"
    }).status,
    "enabled"
  );
  assert.equal(sameSite("studio.example.com", "example.com"), true);
  assert.equal(sameSite("example.com", "k.example.com"), true);
  assert.equal(sameSite("studio.example.com", "sandbox.example.com"), true);
  assert.equal(sameSite("studio.example.com", "example-sandbox.com"), false);
  assert.equal(sameSite("127.0.0.1", "runtime.localhost"), false);
  assert.match(
    runtimeFrameHeaders("https://studio.example.com")["Content-Security-Policy"] ?? "",
    /frame-ancestors https:\/\/studio\.example\.com;/u
  );
  console.log("  ok the runtime domain must be on another site than the app, and only the app may embed the frame");
}

{
  assert.equal(absolutePath("/workspace/src/main.js"), "/workspace/src/main.js");
  for (const bad of ["workspace", "/workspace/../etc", "/a//b", "/a/./b", "/a\0b", `/${"a".repeat(5000)}`, 7, null])
    assert.throws(() => absolutePath(bad), ProtocolError, String(bad));
  assert.equal(relativePath("src/main.js"), "src/main.js");
  for (const bad of ["/src", "../etc/passwd", "src/../../x", "", "a//b"])
    assert.throws(() => relativePath(bad), ProtocolError, bad);
  assert.throws(
    () => bytesOf(new Uint8Array(new SharedArrayBuffer(4)), 10),
    ProtocolError,
    "bytes over shared memory are refused"
  );
  assert.throws(() => bytesOf(new Uint8Array(11), 10), ProtocolError);
  assert.throws(() => bytesOf([1, 2], 10), ProtocolError);
  const shared = new Uint8Array(new SharedArrayBuffer(8));
  shared.set([1, 2, 3, 4, 5, 6, 7, 8]);
  const owned = ownedBytes(shared.subarray(2, 5));
  assert.ok(
    owned.buffer instanceof ArrayBuffer && owned.buffer.byteLength === 3 && owned[0] === 3,
    "a view into the syscall slot is copied before it crosses"
  );
  const whole = new Uint8Array([9]);
  assert.equal(ownedBytes(whole), whole, "a whole buffer is sent as it is");
  console.log("  ok paths and bytes are parsed at the boundary: no traversal, no shared memory, bounded sizes");
}

{
  const hostile: unknown[] = [
    null,
    "reply",
    { kind: "reply", id: 0, ok: true },
    { kind: "reply", id: 1 },
    { kind: "reply", id: 1, ok: false, failure: { kind: "pwned" } },
    { kind: "output", terminal: 1, bytes: "text" },
    { kind: "output", terminal: 1, bytes: new Uint8Array(MAX_OUTPUT_BYTES + 1) },
    { kind: "changed", watch: 1, path: "../../.ssh/id_rsa" },
    { kind: "changed", watch: 1, path: "/etc/passwd" },
    { kind: "exit", terminal: 1, status: { kind: "exited", code: 999 } },
    { kind: "port", event: { listening: true, pid: 1, addr: { family: "inet", address: "127.0.0.1", port: 70_000 } } },
    { kind: "died", message: "x".repeat(10_000) },
    { kind: "navigate", url: "https://evil.example" }
  ];
  for (const message of hostile) assert.throws(() => parseEvent(message), ProtocolError, JSON.stringify(message));
  assert.deepEqual(parseEvent({ kind: "changed", watch: 2, path: "src/a.js" }), {
    kind: "changed",
    watch: 2,
    path: "src/a.js"
  });
  assert.deepEqual(
    parseEvent({
      kind: "port",
      event: { listening: true, pid: 9, addr: { family: "inet6", address: "::", port: 5173, extra: 1 } }
    }),
    { kind: "port", event: { listening: true, pid: 9, addr: { family: "inet6", address: "::", port: 5173 } } }
  );
  assert.deepEqual(
    parseEvent({ kind: "reply", id: 3, ok: false, failure: { kind: "storage", reason: "device", message: "full" } }),
    { kind: "reply", id: 3, ok: false, failure: { kind: "storage", reason: "device", message: "full" } }
  );
  assert.throws(() => replies.tree([{ path: "../x", kind: "file" }]), ProtocolError);
  assert.throws(() => replies.none({ secret: 1 }), ProtocolError);
  assert.throws(() => replies.handle(0), ProtocolError);
  console.log(
    "  ok the app refuses malformed frame messages: unknown kinds, traversal paths, out-of-range numbers, oversized bytes"
  );
}

{
  assert.deepEqual(parseRequest({ op: "net", id: 4, port: 5173 }), { op: "net", id: 4, port: 5173 });
  assert.deepEqual(parseRequest({ op: "boot", id: 2, storage: "persistent", project: "p" }), {
    op: "boot",
    id: 2,
    storage: "persistent",
    project: "p"
  });
  const cache = new MessageChannel();
  const boot = { op: "boot", id: 2, storage: "persistent", project: "p" };
  const booted = parseRequest({ ...boot, transfers: ["gateway", "packageCache"] }, [cache.port1, cache.port2]);
  assert.deepEqual(
    booted.op === "boot" ? [booted.packageCache === cache.port2, booted.gateway === cache.port1] : undefined,
    [true, true],
    "boot takes the ports that came with the message by the names it gives them"
  );
  assert.throws(() => parseRequest(boot, [cache.port1]), ProtocolError);
  assert.throws(() => parseRequest({ ...boot, transfers: ["gateway"] }), ProtocolError);
  cache.port1.close();
  cache.port2.close();
  assert.throws(() => parseRequest({ op: "net", id: 4, port: 0 }), ProtocolError);
  assert.throws(() => parseRequest({ op: "read", id: 1, path: "relative" }), ProtocolError);
  assert.throws(() => parseRequest({ op: "write", id: 1, path: "/a", bytes: "text" }), ProtocolError);
  assert.throws(() => parseRequest({ op: "eval", id: 1, code: "1" }), ProtocolError);
  assert.deepEqual(parseRequest({ op: "terminal-input", terminal: 1, data: "ls\r" }), {
    op: "terminal-input",
    terminal: 1,
    data: "ls\r"
  });
  console.log("  ok the frame parses the app's requests the same way");
}

console.log("kernel frame protocol and runtime origin ok");
