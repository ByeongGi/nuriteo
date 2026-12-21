import { fileURLToPath } from "node:url";
import express from "express";

import { createRateLimit } from "./rate-limit.js";

/** 클라이언트에게 그대로 보여 줘도 되는 오류 */
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** 앞뒤 공백을 뺀 글. 비었거나 길면 400입니다. */
function readText(value, label, max) {
  const text = typeof value === "string" ? value.trim() : "";
  if (text === "" || text.length > max) throw new HttpError(400, `${label} 1자부터 ${max}자까지 쓸 수 있습니다.`);
  return text;
}

export function createApp({ store, tokens, hub, messagesPerWindow = 10 }) {
  const app = express();
  const allowMessage = createRateLimit({ limit: messagesPerWindow, windowMs: 10_000 });
  const allowRoom = createRateLimit({ limit: 5, windowMs: 60_000 });

  app.disable("x-powered-by");
  app.use(express.static(fileURLToPath(new URL("../public", import.meta.url))));
  app.use(express.json({ limit: "16kb" }));

  app.post("/api/session", (req, res) => {
    const user = { id: crypto.randomUUID(), name: readText(req.body?.name, "이름은", 20) };
    res.status(201).json({ user, token: tokens.sign(user) });
  });

  // 여기부터는 토큰이 있어야 합니다.
  app.use("/api", (req, res, next) => {
    const [scheme, token] = (req.get("authorization") ?? "").split(" ");
    const user = scheme === "Bearer" ? tokens.verify(token) : undefined;
    if (user === undefined) throw new HttpError(401, "다시 들어와 주세요.");
    res.locals.user = user;
    next();
  });

  app.param("roomId", (req, res, next, id) => {
    const room = store.room(id);
    if (room === undefined) throw new HttpError(404, "방을 찾을 수 없습니다.");
    res.locals.room = room;
    next();
  });

  app.get("/api/rooms", (req, res) => {
    res.json({ rooms: store.rooms().map(({ id, name }) => ({ id, name, online: hub.members(id).length })) });
  });

  app.post("/api/rooms", async (req, res) => {
    const name = readText(req.body?.name, "방 이름은", 30);
    if (store.rooms().some((room) => room.name === name)) throw new HttpError(409, "같은 이름의 방이 있습니다.");
    if (!allowRoom(res.locals.user.id)) throw new HttpError(429, "방을 너무 많이 만들었습니다. 잠시 뒤에 다시 해 주세요.");
    const room = await store.addRoom(name);
    res.status(201).json({ room: { id: room.id, name: room.name, online: 0 } });
  });

  app.post("/api/rooms/:roomId/messages", async (req, res) => {
    const { room, user } = res.locals;
    const text = readText(req.body?.text, "메시지는", 1000);
    if (!allowMessage(user.id)) throw new HttpError(429, "메시지를 너무 빨리 보냈습니다. 잠시 뒤에 다시 보내 주세요.");
    const message = await store.addMessage(room.id, { user, text });
    hub.send(room.id, "message", message);
    res.status(201).json({ message });
  });

  app.get("/api/rooms/:roomId/events", (req, res) => {
    const { room, user } = res.locals;
    const after = Number(req.query.after ?? 0);
    if (!Number.isSafeInteger(after) || after < 0) throw new HttpError(400, "after는 0 이상의 정수여야 합니다.");
    hub.join(room.id, user, res, store.messages(room.id, after));
  });

  app.use("/api", () => {
    throw new HttpError(404, "없는 주소입니다.");
  });

  // 매개변수가 네 개여야 Express가 오류 처리기로 봅니다.
  app.use((error, req, res, _next) => {
    // express.json이 던지는 오류(깨진 JSON, 너무 큰 본문)도 4xx status를 가집니다.
    const isClientError = error.status >= 400 && error.status < 500;
    if (!isClientError) console.error(error);
    if (res.headersSent) {
      res.end();
      return;
    }
    const message = error instanceof HttpError ? error.message : isClientError ? "요청을 읽을 수 없습니다." : "서버에 문제가 생겼습니다.";
    res.status(isClientError ? error.status : 500).json({ error: message });
  });

  return app;
}
