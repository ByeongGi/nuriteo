import assert from "node:assert/strict";
import test from "node:test";

import {
  EMBED_CHANNEL,
  EmbedProtocolError,
  createRequest,
  createResponse,
  isAllowedOrigin,
  normalizeProjectPath,
  parseEmbedReply,
  parseEmbedRequest,
  validateParams
} from "../src/protocol.ts";

test("requests round-trip and foreign or future messages are ignored", () => {
  const request = createRequest(7, "editor.openFile", { path: "src/index.ts" });
  assert.deepEqual(parseEmbedRequest(structuredClone(request)), request);
  assert.equal(parseEmbedRequest({ ...request, channel: "other" }), undefined);
  assert.equal(
    parseEmbedRequest({ ...request, version: 2 }),
    undefined,
    "unknown protocol versions are not guessed at"
  );
  assert.equal(parseEmbedRequest({ ...request, id: 0 }), undefined);
  assert.equal(parseEmbedRequest({ ...request, id: 1.5 }), undefined);
  assert.equal(parseEmbedRequest({ ...request, params: null }), undefined);
  assert.equal(parseEmbedRequest("nuriteo-embed"), undefined);
  assert.equal(parseEmbedRequest(null), undefined);
});

test("replies parse only when complete", () => {
  assert.deepEqual(parseEmbedReply(createResponse(3, null)), createResponse(3, null));
  assert.equal(parseEmbedReply({ channel: EMBED_CHANNEL, version: 1, kind: "response", id: 3, ok: true }), undefined);
  assert.equal(
    parseEmbedReply({ channel: EMBED_CHANNEL, version: 1, kind: "response", id: 3, ok: false, error: { code: 1 } }),
    undefined
  );
  assert.equal(parseEmbedReply({ channel: EMBED_CHANNEL, version: 1, kind: "event", event: "other" }), undefined);
  assert.equal(parseEmbedReply({ channel: EMBED_CHANNEL, version: 1, kind: "event", event: "ready" })?.kind, "event");
});

test("project paths stay inside the project", () => {
  assert.equal(normalizeProjectPath("src/app.ts"), "src/app.ts");
  assert.equal(normalizeProjectPath("./src/app.ts"), "src/app.ts");
  assert.equal(normalizeProjectPath("/src/app.ts"), "src/app.ts");
  for (const bad of ["", "../etc/passwd", "src/../../x", "src//x", "a\\b", "a\u0000b", 3, null, "x".repeat(2_000)]) {
    assert.equal(normalizeProjectPath(bad), undefined, String(bad));
  }
});

test("params are validated per method", () => {
  assert.deepEqual(validateParams("editor.openFile", { path: ["a.ts", "./b.ts"] }), { path: ["a.ts", "b.ts"] });
  assert.deepEqual(validateParams("applyFsDiff", { create: { "/x.js": "1" } }), {
    create: { "x.js": "1" },
    destroy: []
  });
  assert.deepEqual(validateParams("setView", { view: "preview" }), { view: "preview" });
  const rejects = (method: Parameters<typeof validateParams>[0], params: unknown) =>
    assert.throws(
      () => validateParams(method, params),
      (error: unknown) => error instanceof EmbedProtocolError && error.code === "BAD_REQUEST"
    );
  rejects("setView", { view: "split" });
  rejects("editor.openFile", { path: [] });
  rejects("editor.openFile", { path: "../x" });
  rejects("applyFsDiff", { create: { "../x": "1" } });
  rejects("applyFsDiff", { create: { x: 1 } });
  rejects("applyFsDiff", { destroy: "x" });
  rejects("applyFsDiff", {
    create: Object.fromEntries(Array.from({ length: 1_001 }, (_, index) => [`f${index}`, ""]))
  });
  rejects("handshake", { versions: "1" });
  assert.throws(
    () => validateParams("nope" as "setView", {}),
    (error: unknown) => error instanceof EmbedProtocolError && error.code === "UNSUPPORTED_METHOD"
  );
});

test("origin allowlists match exact http(s) origins", () => {
  assert.equal(isAllowedOrigin("https://docs.example.com", "*"), true);
  assert.equal(isAllowedOrigin("https://docs.example.com", ["https://docs.example.com"]), true);
  assert.equal(isAllowedOrigin("https://evil.example.com", ["https://docs.example.com"]), false);
  assert.equal(isAllowedOrigin("https://docs.example.com.evil.test", ["https://docs.example.com"]), false);
  assert.equal(isAllowedOrigin("null", "*"), false, "opaque origins never drive a Studio");
  assert.equal(isAllowedOrigin("file://", "*"), false);
  assert.equal(isAllowedOrigin("https://docs.example.com/path", "*"), false);
});
