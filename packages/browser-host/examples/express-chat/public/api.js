import { session } from "./session.js";

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function request(method, url, { body, signal } = {}) {
  const headers = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (session.current !== undefined) headers.authorization = `Bearer ${session.current.token}`;
  const response = await fetch(url, { method, headers, signal, body: body === undefined ? undefined : JSON.stringify(body) });
  if (response.ok) return response;
  const { error } = await response.json().catch(() => ({}));
  throw new ApiError(response.status, error ?? "서버가 응답하지 않습니다.");
}

export const get = async (url) => (await request("GET", url)).json();
export const post = async (url, body) => (await request("POST", url, { body })).json();

/** EventSource는 Authorization 헤더를 보낼 수 없어 fetch로 스트림을 읽습니다. */
export async function* events(url, signal) {
  const response = await request("GET", url, { signal });
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += value;
    const blocks = buffer.split("\n\n");
    // 마지막 조각은 아직 덜 왔을 수 있습니다.
    buffer = blocks.pop();
    for (const block of blocks) {
      const fields = Object.fromEntries(block.split("\n").map((line) => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 2)]));
      if (fields.event !== undefined) yield { type: fields.event, data: JSON.parse(fields.data) };
    }
  }
}
