import assert from "node:assert/strict";

import { GET as getSettings, PUT as putSettings } from "../../src/app/api/v1/admin/ai-settings/route.ts";
import { GET as getStatus } from "../../src/app/api/v1/ai/status/route.ts";
import { POST as chat } from "../../src/app/api/v1/workspaces/[ownerType]/[ownerId]/projects/[projectId]/ai/chat/route.ts";
import { POST as complete } from "../../src/app/api/v1/workspaces/[ownerType]/[ownerId]/projects/[projectId]/ai/completions/route.ts";

const ORIGIN = "https://nuriteo.example.test";
const OWNER_ID = "0199ee6c-c777-7000-8000-00000000a001";
const PROJECT_ID = "0199ee6c-c777-7000-8000-00000000a002";
const CSRF = `nrt_csrf_${"a".repeat(43)}`;
const COOKIE = "nuriteo_dev_session=browser-session; nuriteo_dev_csrf=browser-csrf";
const PROJECT = `/api/v1/workspaces/users/${OWNER_ID}/projects/${PROJECT_ID}`;
const params = { params: Promise.resolve({ ownerType: "users", ownerId: OWNER_ID, projectId: PROJECT_ID }) };
const previousApiUrl = process.env.NURITEO_INTERNAL_API_URL;
const previousFetch = globalThis.fetch;

try {
  process.env.NURITEO_INTERNAL_API_URL = "http://core-api:8080";
  await chatStreamsWithoutBuffering();
  await chatRejectsUnsafeRequestsBeforeCore();
  await chatPassesProblemsThrough();
  await settingsRequireCurrentEtag();
  await statusAndCompletionsForward();
} finally {
  globalThis.fetch = previousFetch;
  if (previousApiUrl === undefined) delete process.env.NURITEO_INTERNAL_API_URL;
  else process.env.NURITEO_INTERNAL_API_URL = previousApiUrl;
}

async function chatStreamsWithoutBuffering(): Promise<void> {
  let release: (() => void) | undefined;
  const calls: Array<{ url: string; headers: Headers; body: string }> = [];
  globalThis.fetch = async (input, init) => {
    calls.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: new TextDecoder().decode(init?.body as ArrayBuffer)
    });
    const encoder = new TextEncoder();
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('event: delta\ndata: {"text":"a"}\n\n'));
          release = () => {
            controller.enqueue(encoder.encode('event: done\ndata: {"stopReason":"end_turn"}\n\n'));
            controller.close();
          };
        }
      }),
      { headers: { "content-type": "text/event-stream", "x-request-id": "req-chat" } }
    );
  };
  const response = await chat(request(`${PROJECT}/ai/chat`, { messages: [{ role: "user", content: "hi" }] }), params);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/event-stream; charset=utf-8");
  assert.equal(response.headers.get("x-request-id"), "req-chat");
  const reader = response.body!.getReader();
  // The first event is readable before the upstream finishes.
  const first = await reader.read();
  assert.match(new TextDecoder().decode(first.value), /event: delta/u);
  release?.();
  let rest = "";
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read())
    rest += new TextDecoder().decode(chunk.value);
  assert.match(rest, /event: done/u);
  assert.equal(calls[0]?.url, `http://core-api:8080${PROJECT}/ai/chat`);
  assert.equal(calls[0]?.headers.get("x-csrf-token"), CSRF);
  assert.equal(calls[0]?.headers.get("cookie"), COOKIE);
  assert.equal(calls[0]?.headers.get("origin"), ORIGIN);
  assert.deepEqual(JSON.parse(calls[0]!.body), { messages: [{ role: "user", content: "hi" }] });
}

async function chatRejectsUnsafeRequestsBeforeCore(): Promise<void> {
  globalThis.fetch = async () => {
    throw new Error("must not reach Core");
  };
  const noCsrf = request(`${PROJECT}/ai/chat`, {}, { "x-csrf-token": null });
  assert.equal((await chat(noCsrf, params)).status, 403);
  const foreign = request(`${PROJECT}/ai/chat`, {}, { origin: "https://evil.example" });
  assert.equal((await chat(foreign, params)).status, 403);
  const text = request(`${PROJECT}/ai/chat`, {}, { "content-type": "text/plain" });
  assert.equal((await chat(text, params)).status, 415);
  const huge = request(`${PROJECT}/ai/chat`, { messages: [{ role: "user", content: "x".repeat(600 * 1024) }] });
  assert.equal((await chat(huge, params)).status, 413);
  const badParams = { params: Promise.resolve({ ownerType: "users", ownerId: "nope", projectId: PROJECT_ID }) };
  assert.equal((await chat(request(`${PROJECT}/ai/chat`, {}), badParams)).status, 400);
}

async function chatPassesProblemsThrough(): Promise<void> {
  globalThis.fetch = async () =>
    Response.json(
      { code: "RATE_LIMITED", status: 429 },
      {
        status: 429,
        headers: { "content-type": "application/problem+json", "x-request-id": "req-429" }
      }
    );
  const response = await chat(request(`${PROJECT}/ai/chat`, { messages: [{ role: "user", content: "hi" }] }), params);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("content-type"), "application/problem+json");
  assert.equal(((await response.json()) as { code: string }).code, "RATE_LIMITED");
}

async function settingsRequireCurrentEtag(): Promise<void> {
  const calls: Array<{ url: string; headers: Headers; method: string | undefined }> = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers), method: init?.method });
    return Response.json({}, { headers: { etag: '"ai-settings-v2"' } });
  };
  assert.equal((await getSettings(request("/api/v1/admin/ai-settings", undefined, {}, "GET"))).status, 200);
  const missing = await putSettings(request("/api/v1/admin/ai-settings", { enabled: false }, {}, "PUT"));
  assert.equal(missing.status, 428);
  const wrongKind = await putSettings(
    request("/api/v1/admin/ai-settings", { enabled: false }, { "if-match": '"registry-v1"' }, "PUT")
  );
  assert.equal(wrongKind.status, 428);
  const ok = await putSettings(
    request("/api/v1/admin/ai-settings", { enabled: false }, { "if-match": '"ai-settings-v1"' }, "PUT")
  );
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("etag"), '"ai-settings-v2"');
  assert.equal(calls.at(-1)?.headers.get("if-match"), '"ai-settings-v1"');
  assert.equal(calls.at(-1)?.method, "PUT");
}

async function statusAndCompletionsForward(): Promise<void> {
  const urls: string[] = [];
  globalThis.fetch = async (input) => {
    urls.push(String(input));
    return Response.json({});
  };
  assert.equal((await getStatus(request("/api/v1/ai/status", undefined, {}, "GET"))).status, 200);
  assert.equal(
    (await complete(request(`${PROJECT}/ai/completions`, { path: "a.ts", prefix: "", suffix: "" }), params)).status,
    200
  );
  assert.deepEqual(urls, ["http://core-api:8080/api/v1/ai/status", `http://core-api:8080${PROJECT}/ai/completions`]);
}

function request(path: string, body: unknown, overrides: Record<string, string | null> = {}, method = "POST"): Request {
  const headers = new Headers({
    cookie: COOKIE,
    host: "nuriteo.example.test",
    origin: ORIGIN,
    "x-csrf-token": CSRF
  });
  if (body !== undefined) headers.set("content-type", "application/json");
  for (const [name, value] of Object.entries(overrides)) {
    if (value === null) headers.delete(name);
    else headers.set(name, value);
  }
  return new Request(`${ORIGIN}${path}`, {
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers,
    method
  });
}
