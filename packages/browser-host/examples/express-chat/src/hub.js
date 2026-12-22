const HEARTBEAT_MS = 20_000;

const encode = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/** 방마다 열려 있는 스트림을 기억하고 이벤트를 보냅니다. */
export class Hub {
  #streams = new Map();
  // 조용한 방의 연결을 중간 프록시가 끊지 않게 주석 줄을 보냅니다.
  #heartbeat = setInterval(() => {
    for (const streams of this.#streams.values()) for (const res of streams.keys()) res.write(": ping\n\n");
  }, HEARTBEAT_MS).unref();

  join(roomId, user, res, backlog) {
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" });
    for (const message of backlog) res.write(encode("message", message));

    const streams = this.#streams.get(roomId) ?? new Map();
    this.#streams.set(roomId, streams.set(res, user));
    this.#sendMembers(roomId);
    res.on("close", () => {
      streams.delete(res);
      if (streams.size === 0) this.#streams.delete(roomId);
      else this.#sendMembers(roomId);
    });
  }

  send(roomId, event, data) {
    const text = encode(event, data);
    for (const res of this.#streams.get(roomId)?.keys() ?? []) res.write(text);
  }

  /** 방에 있는 사람들. 탭을 여러 개 열어도 한 번만 셉니다. */
  members(roomId) {
    return [...new Map([...(this.#streams.get(roomId)?.values() ?? [])].map((user) => [user.id, user])).values()];
  }

  close() {
    clearInterval(this.#heartbeat);
    for (const streams of this.#streams.values()) for (const res of streams.keys()) res.end();
  }

  #sendMembers(roomId) {
    this.send(roomId, "members", this.members(roomId).map(({ id, name }) => ({ id, name })));
  }
}
