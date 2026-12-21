import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";

import { createApp } from "../src/app.js";
import { Hub } from "../src/hub.js";
import { createRateLimit } from "../src/rate-limit.js";
import { Store } from "../src/store.js";
import { createTokens } from "../src/tokens.js";

let folder;
let directory;
let store;
let hub;
let server;
let base;

before(async () => {
  folder = await mkdtemp(path.join(tmpdir(), "chat-"));
  directory = pathToFileURL(`${folder}/`);
  store = await Store.open(directory);
  hub = new Hub();
  server = createApp({ store, hub, tokens: createTokens("test"), messagesPerWindow: 3 }).listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  hub.close();
  server.close();
  server.closeAllConnections();
  await rm(folder, { recursive: true });
});

async function call(method, url, { token, body } = {}) {
  const response = await fetch(base + url, {
    method,
    headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

const enter = async (name) => (await call("POST", "/api/session", { body: { name } })).body.token;

test("토큰이 없거나 고친 토큰이면 막는다", async () => {
  const token = await enter("가람");
  assert.equal((await call("GET", "/api/rooms")).status, 401);
  assert.equal((await call("GET", "/api/rooms", { token: `x${token}` })).status, 401);
  assert.equal((await call("GET", "/api/rooms", { token })).status, 200);
});

test("기한이 지난 토큰은 쓸 수 없다", () => {
  let now = 0;
  const tokens = createTokens("key", () => now);
  const token = tokens.sign({ id: "1", name: "가람" });
  assert.deepEqual(tokens.verify(token), { id: "1", name: "가람" });
  now = 8 * 24 * 60 * 60 * 1000;
  assert.equal(tokens.verify(token), undefined);
});

test("잘못된 입력에는 이유를 알려 준다", async () => {
  const token = await enter("나래");
  assert.equal((await call("POST", "/api/session", { body: { name: "  " } })).status, 400);
  assert.equal((await call("POST", "/api/rooms/none/messages", { token, body: { text: "안녕" } })).status, 404);
  assert.equal((await call("POST", "/api/rooms", { token, body: { name: "로비" } })).status, 409);
  const long = await call("POST", "/api/rooms/lobby/messages", { token, body: { text: "가".repeat(1001) } });
  assert.equal(long.status, 400);
  assert.match(long.body.error, /1000자/u);
});

test("보낸 메시지가 스트림으로 오고 파일에 남는다", async () => {
  const token = await enter("다온");
  const stream = await fetch(`${base}/api/rooms/dev/events`, { headers: { authorization: `Bearer ${token}` } });
  const sent = await call("POST", "/api/rooms/dev/messages", { token, body: { text: "안녕하세요" } });
  assert.equal(sent.status, 201);

  let received = "";
  for await (const chunk of stream.body.pipeThrough(new TextDecoderStream())) {
    received += chunk;
    if (received.includes("event: message") && received.endsWith("\n\n")) break;
  }
  assert.match(received, /event: members\ndata: .*다온/u);
  assert.match(received, /event: message\ndata: .*안녕하세요/u);

  const reopened = await Store.open(directory);
  assert.equal(reopened.messages("dev", 0).at(-1).text, "안녕하세요");
  assert.deepEqual(reopened.messages("dev", sent.body.message.id), []);
});

test("너무 빨리 보내면 막는다", async () => {
  const token = await enter("라온");
  const statuses = [];
  for (let count = 0; count < 4; count += 1) statuses.push((await call("POST", "/api/rooms/lobby/messages", { token, body: { text: "안녕" } })).status);
  assert.deepEqual(statuses, [201, 201, 201, 429]);
});

test("시간이 지나면 제한이 풀린다", () => {
  let now = 0;
  const allow = createRateLimit({ limit: 1, windowMs: 1000, now: () => now });
  assert.equal(allow("a"), true);
  assert.equal(allow("a"), false);
  assert.equal(allow("b"), true);
  now = 1001;
  assert.equal(allow("a"), true);
});
