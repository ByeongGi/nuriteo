import assert from "node:assert/strict";
import test from "node:test";

import { startEmbedHost } from "../src/host.ts";
import type { EmbedHostHandlers } from "../src/host.ts";
import { EmbedProtocolError, createRequest } from "../src/protocol.ts";
import type { OriginAllowlist } from "../src/protocol.ts";
import { connect } from "../src/vm.ts";

const STUDIO = "https://nuriteo.example.com";
const PAGE = "https://docs.example.com";

/**
 * Two windows wired like a page and its iframe: postMessage delivers only when the target origin
 * matches the receiver, and the event carries the sender's origin and window, as browsers do.
 */
function windows(pageOrigin = PAGE) {
  const pageEvents = new EventTarget();
  const studioEvents = new EventTarget();
  const deliver = (target: EventTarget, data: unknown, origin: string, source: unknown) => {
    setTimeout(() => target.dispatchEvent(messageEvent(structuredClone(data), origin, source)), 0);
  };
  const pageWindow = {
    postMessage(message: unknown, targetOrigin: string) {
      if (targetOrigin === pageOrigin) deliver(pageEvents, message, STUDIO, studioWindow);
    }
  };
  const studioWindow = {
    postMessage(message: unknown, targetOrigin: string) {
      if (targetOrigin === STUDIO) deliver(studioEvents, message, pageOrigin, pageWindow);
    }
  };
  const studioSelf = {
    addEventListener: (type: string, listener: (event: MessageEvent) => void) =>
      studioEvents.addEventListener(type, listener as EventListener),
    removeEventListener: (type: string, listener: (event: MessageEvent) => void) =>
      studioEvents.removeEventListener(type, listener as EventListener)
  };
  return {
    pageEvents,
    pageWindow,
    studioSelf,
    studioWindow,
    frame: { contentWindow: studioWindow } as unknown as HTMLIFrameElement
  };
}

/** A message event whose source is a plain object (Node's MessageEvent accepts only ports). */
function messageEvent(data: unknown, origin: string, source: unknown): Event {
  const event = new Event("message");
  Object.defineProperties(event, { data: { value: data }, origin: { value: origin }, source: { value: source } });
  return event;
}

function installPageGlobals(pageEvents: EventTarget) {
  const target = globalThis as unknown as Record<string, unknown>;
  target.addEventListener = pageEvents.addEventListener.bind(pageEvents);
  target.removeEventListener = pageEvents.removeEventListener.bind(pageEvents);
  return () => {
    delete target.addEventListener;
    delete target.removeEventListener;
  };
}

function studio(writable = true) {
  const files = new Map<string, string>([
    ["index.js", "console.log(1)"],
    ["README.md", "# hi"]
  ]);
  const calls: string[] = [];
  const handlers: EmbedHostHandlers = {
    writable: () => writable,
    getFsSnapshot: () => Object.fromEntries(files),
    applyFsDiff(diff) {
      for (const [path, content] of Object.entries(diff.create)) files.set(path, content);
      for (const path of diff.destroy) files.delete(path);
    },
    openFile(paths) {
      calls.push(`open:${paths.join(",")}`);
      if (!paths.every((path) => files.has(path))) throw new EmbedProtocolError("NOT_FOUND", "no such file");
    },
    getPreviewUrl: () => "https://p-123.preview.example.com/",
    setView(view) {
      calls.push(`view:${view}`);
    }
  };
  return { calls, files, handlers };
}

async function connected(allowlist: OriginAllowlist = [PAGE], options: { readonly writable?: boolean } = {}) {
  const wires = windows();
  const restore = installPageGlobals(wires.pageEvents);
  const state = studio(options.writable ?? true);
  const stop = startEmbedHost({
    self: wires.studioSelf,
    parent: wires.pageWindow,
    allowlist,
    handlers: state.handlers
  });
  return { ...wires, ...state, restore, stop };
}

test("the SDK drives a Studio end to end", async () => {
  const context = await connected();
  try {
    const vm = await connect(context.frame, { origin: `${STUDIO}/embed/examples/x`, connectTimeoutMs: 2_000 });
    assert.equal(vm.writable, true);
    assert.ok(vm.capabilities.includes("applyFsDiff"));
    assert.deepEqual(await vm.getFsSnapshot(), { "index.js": "console.log(1)", "README.md": "# hi" });
    await vm.applyFsDiff({ create: { "src/new.js": "export {}" }, destroy: ["README.md"] });
    assert.deepEqual([...context.files.keys()].sort(), ["index.js", "src/new.js"]);
    await vm.editor.openFile(["index.js", "src/new.js"]);
    await vm.setView("preview");
    assert.deepEqual(context.calls, ["open:index.js,src/new.js", "view:preview"]);
    assert.equal(await vm.preview.getUrl(), "https://p-123.preview.example.com/");
    await assert.rejects(
      vm.editor.openFile("missing.js"),
      (error: unknown) => error instanceof EmbedProtocolError && error.code === "NOT_FOUND"
    );
    await assert.rejects(
      vm.applyFsDiff({ create: { "../escape": "x" } }),
      (error: unknown) => error instanceof EmbedProtocolError && error.code === "BAD_REQUEST"
    );
    vm.destroy();
    await assert.rejects(
      vm.getFsSnapshot(),
      (error: unknown) => error instanceof EmbedProtocolError && error.code === "FAILED"
    );
  } finally {
    context.stop();
    context.restore();
  }
});

test("a read-only Studio refuses writes", async () => {
  const context = await connected("*", { writable: false });
  try {
    const vm = await connect(context.frame, { origin: STUDIO, connectTimeoutMs: 2_000 });
    assert.equal(vm.writable, false);
    await assert.rejects(
      vm.applyFsDiff({ create: { "a.js": "" } }),
      (error: unknown) => error instanceof EmbedProtocolError && error.code === "READ_ONLY"
    );
    assert.equal(context.files.has("a.js"), false);
    vm.destroy();
  } finally {
    context.stop();
    context.restore();
  }
});

test("a Studio ignores pages outside its allowlist, so the SDK times out", async () => {
  const context = await connected(["https://other.example.com"]);
  try {
    await assert.rejects(
      connect(context.frame, { origin: STUDIO, connectTimeoutMs: 600 }),
      (error: unknown) => error instanceof EmbedProtocolError && error.code === "TIMEOUT"
    );
  } finally {
    context.stop();
    context.restore();
  }
});

test("the SDK posts nothing to a Studio at another origin", async () => {
  const context = await connected();
  try {
    await assert.rejects(
      connect(context.frame, { origin: "https://impostor.example.com", connectTimeoutMs: 600 }),
      (error: unknown) => error instanceof EmbedProtocolError && error.code === "TIMEOUT"
    );
  } finally {
    context.stop();
    context.restore();
  }
});

test("the host answers only its parent window and only to the sender's origin", async () => {
  const studioEvents = new EventTarget();
  const posted: { message: unknown; origin: string }[] = [];
  const parent = { postMessage: (message: unknown, origin: string) => posted.push({ message, origin }) };
  const stranger = { postMessage: () => assert.fail("strangers get no reply") };
  const state = studio();
  const stop = startEmbedHost({
    self: {
      addEventListener: (type, listener) => studioEvents.addEventListener(type, listener as EventListener),
      removeEventListener: (type, listener) => studioEvents.removeEventListener(type, listener as EventListener)
    },
    parent,
    allowlist: "*",
    parentOrigin: PAGE,
    handlers: state.handlers
  });
  const send = (data: unknown, origin: string, source: unknown) =>
    studioEvents.dispatchEvent(messageEvent(data, origin, source));
  send(createRequest(1, "getFsSnapshot", {}), PAGE, stranger);
  send(createRequest(2, "getFsSnapshot", {}), "null", parent);
  send({ channel: "nuriteo-embed", version: 1, kind: "request", id: 3, method: "getFsSnapshot" }, PAGE, parent);
  send(createRequest(4, "getFsSnapshot", {}), PAGE, parent);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(posted.length, 2, "a ready event and one answer");
  assert.deepEqual(posted[0], {
    message: { channel: "nuriteo-embed", version: 1, kind: "event", event: "ready" },
    origin: PAGE
  });
  assert.equal(posted[1]?.origin, PAGE);
  assert.equal((posted[1]?.message as { id: number }).id, 4);
  stop();
  send(createRequest(5, "getFsSnapshot", {}), PAGE, parent);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(posted.length, 2, "a stopped host is silent");
});

test("a page with fewer capabilities says so and refuses the rest", async () => {
  const wires = windows();
  const restore = installPageGlobals(wires.pageEvents);
  const state = studio(false);
  const stop = startEmbedHost({
    self: wires.studioSelf,
    parent: wires.pageWindow,
    allowlist: "*",
    handlers: state.handlers,
    capabilities: []
  });
  try {
    const vm = await connect(wires.frame, { origin: STUDIO, connectTimeoutMs: 2_000 });
    assert.deepEqual(vm.capabilities, ["handshake"]);
    await assert.rejects(
      vm.getFsSnapshot(),
      (error: unknown) => error instanceof EmbedProtocolError && error.code === "UNSUPPORTED_METHOD"
    );
    vm.destroy();
  } finally {
    stop();
    restore();
  }
});
