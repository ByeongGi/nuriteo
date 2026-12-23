import assert from "node:assert/strict";

import {
  ApiConfigurationError,
  ApiError,
  ApiInvalidResponseError,
  createAiChatEventParser,
  createApiClient,
  getAiSettings,
  getAiStatus,
  parseAiFileEdit,
  requestAiCompletion,
  streamAiChat,
  updateAiSettings
} from "../../src/index.ts";
import type { AiChatEvent, ProjectOwner } from "../../src/index.ts";

const USER_ID = "018f22c4-3cb2-7cc8-98d8-b4f7f753f7bb";
const PROJECT_ID = "018f22c4-3cb8-7f31-b579-f044c9502bb7";
const CSRF = "nrt_csrf_ai-client";
const OWNER: ProjectOwner = { ownerType: "user", ownerId: USER_ID };

await settingsContract();
await statusAndCompletionContract();
parserHandlesChunkBoundaries();
parserRejectsMalformedEvents();
editParsing();
await chatStreamContract();
await chatProblemBeforeStream();
await invalidChatRequestsFailBeforeFetch();

async function settingsContract(): Promise<void> {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const client = createApiClient({
    fetch: async (input, init) => {
      calls.push({ url: String(input), init });
      return Response.json(settingsPayload(), { headers: { etag: '"ai-settings-v3"' } });
    }
  });
  const read = await getAiSettings(client);
  assert.equal(read.data.provider, "anthropic");
  assert.equal(read.data.hasApiKey, true);
  assert.equal(read.data.usageLast24h.requests, 0);
  assert.equal(calls[0]?.url, "/api/v1/admin/ai-settings");

  await updateAiSettings(
    client,
    3,
    {
      enabled: true,
      provider: "anthropic",
      baseUrl: null,
      model: "claude-opus-5-5",
      maxOutputTokens: 16000,
      requestsPerHour: 60,
      tokensPerDay: 2_000_000,
      inlineCompletionEnabled: false,
      apiKey: "sk-test"
    },
    { csrfToken: CSRF }
  );
  const put = calls[1]!;
  assert.equal(put.init?.method, "PUT");
  const headers = new Headers(put.init?.headers);
  assert.equal(headers.get("if-match"), '"ai-settings-v3"');
  assert.equal(headers.get("x-csrf-token"), CSRF);
  assert.deepEqual(JSON.parse(String(put.init?.body)).apiKey, "sk-test");

  await assert.rejects(
    updateAiSettings(client, 3, { ...baseUpdate(), apiKey: "x", clearApiKey: true }, { csrfToken: CSRF }),
    ApiConfigurationError
  );
  await assert.rejects(updateAiSettings(client, 0, baseUpdate(), { csrfToken: CSRF }), ApiConfigurationError);

  const leaking = createApiClient({
    fetch: async () => Response.json({ ...settingsPayload(), apiKey: "sk-leak" })
  });
  await assert.rejects(getAiSettings(leaking), ApiInvalidResponseError);
}

async function statusAndCompletionContract(): Promise<void> {
  const calls: string[] = [];
  const client = createApiClient({
    fetch: async (input) => {
      calls.push(String(input));
      if (String(input).endsWith("/ai/status")) {
        return Response.json({
          enabled: true,
          inlineCompletionEnabled: false,
          model: "claude-opus-5-5",
          requestsPerHour: 60,
          tokensPerDay: 2000000,
          usage: { requestsLastHour: 2, tokensToday: 500 }
        });
      }
      return Response.json({ completion: "return 1;" });
    }
  });
  const status = await getAiStatus(client);
  assert.equal(status.data.enabled, true);
  assert.equal(status.data.usage.tokensToday, 500);
  const completion = await requestAiCompletion(
    client,
    {
      owner: OWNER,
      projectId: PROJECT_ID,
      path: "src/a.ts",
      prefix: "function f() {",
      suffix: "}"
    },
    { csrfToken: CSRF }
  );
  assert.equal(completion.data.completion, "return 1;");
  assert.equal(calls[1], `/api/v1/workspaces/users/${USER_ID}/projects/${PROJECT_ID}/ai/completions`);
}

function parserHandlesChunkBoundaries(): void {
  const stream = [
    'event: delta\ndata: {"text":"안녕"}\n\n',
    ": keep-alive\n\n",
    'event: edit\r\ndata: {"edit":{"op":"delete","path":"old.txt"}}\r\n\r\n',
    'event: usage\ndata: {"inputTokens":10,"outputTokens":3}\n\n',
    'event: done\ndata: {"stopReason":"end_turn"}'
  ].join("");
  for (const size of [1, 2, 3, 7, 64, stream.length]) {
    const parser = createAiChatEventParser();
    const events: AiChatEvent[] = [];
    for (let index = 0; index < stream.length; index += size) {
      events.push(...parser.push(stream.slice(index, index + size)));
    }
    events.push(...parser.finish());
    assert.deepEqual(
      events,
      [
        { type: "delta", text: "안녕" },
        { type: "edit", edit: { op: "delete", path: "old.txt" } },
        { type: "usage", inputTokens: 10, outputTokens: 3 },
        { type: "done", stopReason: "end_turn" }
      ],
      `chunk size ${size}`
    );
  }
}

function parserRejectsMalformedEvents(): void {
  const parser = createAiChatEventParser();
  assert.deepEqual(parser.push("event: unknown\ndata: {}\n\n"), []);
  assert.deepEqual(parser.push("event: delta\ndata: nope\n\n"), [
    { type: "error", code: "AI_RESPONSE_INVALID", message: "The response stream was malformed." }
  ]);
  assert.deepEqual(parser.push('event: error\ndata: {"code":"AI_PROVIDER_AUTH","message":"bad key"}\n\n'), [
    { type: "error", code: "AI_PROVIDER_AUTH", message: "bad key" }
  ]);
  assert.equal(parser.push('event: error\ndata: {"code":"WHO","message":"x"}\n\n')[0]?.type, "error");
}

function editParsing(): void {
  assert.deepEqual(
    parseAiFileEdit({ op: "patch", path: "a.ts", blocks: [{ search: "a", replace: "b" }], description: "fix" }),
    {
      op: "patch",
      path: "a.ts",
      blocks: [{ search: "a", replace: "b" }],
      description: "fix"
    }
  );
  assert.throws(() => parseAiFileEdit({ op: "patch", path: "a.ts", blocks: [] }));
  assert.throws(() => parseAiFileEdit({ op: "patch", path: "a.ts", blocks: [{ search: "", replace: "b" }] }));
  assert.throws(() => parseAiFileEdit({ op: "create", path: "a.ts" }));
  assert.throws(() => parseAiFileEdit({ op: "move", path: "a.ts" }));
  assert.throws(() => parseAiFileEdit({ op: "delete", path: "" }));
}

async function chatStreamContract(): Promise<void> {
  let captured: { url: string; init: RequestInit | undefined } | undefined;
  const encoder = new TextEncoder();
  const chunks = ['event: delta\ndata: {"te', 'xt":"hi"}\n\nevent: done\ndata: {"stopReason":"end_turn"}\n\n'];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    captured = { url: String(input), init };
    return new Response(
      new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
          controller.close();
        }
      }),
      { headers: { "content-type": "text/event-stream" } }
    );
  };
  const events: AiChatEvent[] = [];
  for await (const event of streamAiChat(
    OWNER,
    PROJECT_ID,
    { messages: [{ role: "user", content: "hello" }] },
    { csrfToken: CSRF, fetch }
  )) {
    events.push(event);
  }
  assert.deepEqual(events, [
    { type: "delta", text: "hi" },
    { type: "done", stopReason: "end_turn" }
  ]);
  assert.equal(captured?.url, `/api/v1/workspaces/users/${USER_ID}/projects/${PROJECT_ID}/ai/chat`);
  assert.equal(new Headers(captured?.init?.headers).get("x-csrf-token"), CSRF);

  const truncated: typeof globalThis.fetch = async () =>
    new Response('event: delta\ndata: {"text":"a"}\n\n', {
      headers: { "content-type": "text/event-stream; charset=utf-8" }
    });
  const interrupted: AiChatEvent[] = [];
  for await (const event of streamAiChat(
    OWNER,
    PROJECT_ID,
    { messages: [{ role: "user", content: "x" }] },
    { csrfToken: CSRF, fetch: truncated }
  )) {
    interrupted.push(event);
  }
  assert.equal(interrupted.at(-1)?.type, "error");
}

async function chatProblemBeforeStream(): Promise<void> {
  const fetch: typeof globalThis.fetch = async () =>
    Response.json(
      {
        type: "/docs/problems/rate-limited",
        title: "Rate limit exceeded",
        status: 429,
        detail: "x",
        instance: "/api/v1/x",
        code: "RATE_LIMITED",
        request_id: "req-1",
        errors: []
      },
      { status: 429, headers: { "content-type": "application/problem+json" } }
    );
  await assert.rejects(
    async () => {
      for await (const _ of streamAiChat(
        OWNER,
        PROJECT_ID,
        { messages: [{ role: "user", content: "x" }] },
        { csrfToken: CSRF, fetch }
      )) {
        // drain
      }
    },
    (error: unknown) => error instanceof ApiError && error.status === 429 && error.code === "RATE_LIMITED"
  );
}

async function invalidChatRequestsFailBeforeFetch(): Promise<void> {
  const fetch: typeof globalThis.fetch = async () => {
    throw new Error("must not fetch");
  };
  const run = async (messages: { role: "user" | "assistant"; content: string }[]) => {
    for await (const _ of streamAiChat(OWNER, PROJECT_ID, { messages }, { csrfToken: CSRF, fetch })) {
      // drain
    }
  };
  await assert.rejects(run([]), ApiConfigurationError);
  await assert.rejects(run([{ role: "assistant", content: "x" }]), ApiConfigurationError);
  await assert.rejects(run([{ role: "user", content: "x".repeat(70_000) }]), ApiConfigurationError);
  await assert.rejects(async () => {
    for await (const _ of streamAiChat(
      { ownerType: "user", ownerId: "bad" },
      PROJECT_ID,
      { messages: [{ role: "user", content: "x" }] },
      { csrfToken: CSRF, fetch }
    )) {
      // drain
    }
  }, ApiConfigurationError);
}

function baseUpdate() {
  return {
    enabled: false,
    provider: "anthropic" as const,
    baseUrl: null,
    model: "claude-opus-5-5",
    maxOutputTokens: 16000,
    requestsPerHour: 60,
    tokensPerDay: 2_000_000,
    inlineCompletionEnabled: false
  };
}

function settingsPayload() {
  return {
    ...baseUpdate(),
    hasApiKey: true,
    apiKeyUpdatedAt: "2026-12-20T00:00:00Z",
    configVersion: 3,
    usageLast24h: { requests: 0, inputTokens: 0, outputTokens: 0 }
  };
}
