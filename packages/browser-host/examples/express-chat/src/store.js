import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";

const KEEP_MESSAGES = 200;

/** 파일의 내용. 파일이 없으면 undefined이고, 다른 오류는 그대로 던집니다. */
async function readIfExists(file) {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

export async function loadSecret(directory) {
  const file = new URL("secret", directory);
  const saved = await readIfExists(file);
  if (saved) return saved;
  const secret = randomBytes(32).toString("hex");
  await mkdir(directory, { recursive: true });
  await writeFile(file, secret, { mode: 0o600 });
  return secret;
}

/** 방과 메시지를 메모리에 두고 바뀔 때마다 JSON 파일에 저장합니다. */
export class Store {
  #directory;
  #rooms;
  #writing = Promise.resolve();
  #queued;

  constructor(directory, rooms) {
    this.#directory = directory;
    this.#rooms = new Map(rooms.map((room) => [room.id, room]));
  }

  static async open(directory) {
    await mkdir(directory, { recursive: true });
    const saved = await readIfExists(new URL("chat.json", directory));
    const rooms = saved === undefined
      ? [{ id: "lobby", name: "로비", lastId: 0, messages: [] }, { id: "dev", name: "개발 이야기", lastId: 0, messages: [] }]
      : JSON.parse(saved).rooms;
    return new Store(directory, rooms);
  }

  rooms() {
    return [...this.#rooms.values()];
  }

  room(id) {
    return this.#rooms.get(id);
  }

  /** `after`번 뒤의 메시지 */
  messages(roomId, after) {
    return this.#rooms.get(roomId).messages.filter((message) => message.id > after);
  }

  async addRoom(name) {
    const room = { id: crypto.randomUUID(), name, lastId: 0, messages: [] };
    this.#rooms.set(room.id, room);
    await this.flush();
    return room;
  }

  async addMessage(roomId, { user, text }) {
    const room = this.#rooms.get(roomId);
    room.lastId += 1;
    const message = { id: room.lastId, user, text, at: new Date().toISOString() };
    room.messages = [...room.messages, message].slice(-KEEP_MESSAGES);
    await this.flush();
    return message;
  }

  /** 지금까지의 변경이 파일에 있으면 끝납니다. 기다리는 저장이 있으면 함께 씁니다. */
  flush() {
    this.#queued ??= this.#writing.catch(() => {}).then(() => {
      this.#queued = undefined;
      this.#writing = this.#write();
      return this.#writing;
    });
    return this.#queued;
  }

  async #write() {
    const temporary = new URL("chat.json.tmp", this.#directory);
    await writeFile(temporary, JSON.stringify({ rooms: this.rooms() }));
    await rename(temporary, new URL("chat.json", this.#directory));
  }
}
