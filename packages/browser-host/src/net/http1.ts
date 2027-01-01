export type HeaderList = readonly (readonly [string, string])[];

export type ResponseHead = {
  readonly status: number;
  readonly statusText: string;
  /** Names lower-cased, in the order received, repeats kept. */
  readonly headers: HeaderList;
  readonly keepAlive: boolean;
};

/** How a response body ends (RFC 9112 section 6.3). */
export type Framing =
  | { readonly kind: "none" }
  | { readonly kind: "length"; readonly bytes: number }
  | { readonly kind: "chunked" }
  | { readonly kind: "close" };

export class HttpParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HttpParseError";
  }
}

/** Ended before a single response byte arrived: a reused connection the guest had closed. */
export class NoResponse extends Error {
  constructor() {
    super("the guest closed the connection before responding");
    this.name = "NoResponse";
  }
}

const MAX_HEAD = 64 * 1024;
const MAX_CHUNK_LINE = 4096;
const encoder = new TextEncoder();
const latin1 = new TextDecoder("latin1");

/** Hop-by-hop fields (RFC 9110 section 7.6.1) and fields this client frames itself. */
export const HOP_BY_HOP: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "proxy-authenticate",
  "proxy-authorization"
]);

export function serializeHead(method: string, target: string, headers: HeaderList): Uint8Array {
  let head = `${method} ${target} HTTP/1.1\r\n`;
  for (const [name, value] of headers) {
    if (/[\r\n]/.test(name) || /[\r\n]/.test(value)) throw new TypeError(`header ${name} has a line break`);
    head += `${name}: ${value}\r\n`;
  }
  return encoder.encode(`${head}\r\n`);
}

export function chunkFrame(bytes: Uint8Array): Uint8Array {
  const prefix = encoder.encode(`${bytes.byteLength.toString(16)}\r\n`);
  const out = new Uint8Array(prefix.byteLength + bytes.byteLength + 2);
  out.set(prefix);
  out.set(bytes, prefix.byteLength);
  out.set([13, 10], prefix.byteLength + bytes.byteLength);
  return out;
}

export const LAST_CHUNK = encoder.encode("0\r\n\r\n");

function indexOfCrlfCrlf(bytes: Uint8Array, from: number): number {
  for (let i = Math.max(0, from); i + 3 < bytes.byteLength; i += 1) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) return i;
  }
  return -1;
}

function indexOfCrlf(bytes: Uint8Array): number {
  for (let i = 0; i + 1 < bytes.byteLength; i += 1) if (bytes[i] === 13 && bytes[i + 1] === 10) return i;
  return -1;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a);
  out.set(b, a.byteLength);
  return out;
}

/** Reads a connection's bytes with pushback, so a head parser can hand the rest to the body. */
export class ByteReader {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  #held: Uint8Array = new Uint8Array(0);
  #ended = false;
  /** Bytes ever delivered, to tell "closed before responding" from a truncated response. */
  received = 0;

  constructor(readable: ReadableStream<Uint8Array>) {
    this.#reader = readable.getReader();
  }

  /** The next bytes, or `undefined` at end of stream. */
  async read(): Promise<Uint8Array | undefined> {
    if (this.#held.byteLength > 0) {
      const held = this.#held;
      this.#held = new Uint8Array(0);
      return held;
    }
    if (this.#ended) return undefined;
    const { value, done } = await this.#reader.read();
    if (done) {
      this.#ended = true;
      return undefined;
    }
    this.received += value.byteLength;
    return value;
  }

  unread(bytes: Uint8Array): void {
    if (bytes.byteLength > 0) this.#held = concat(bytes, this.#held);
  }

  /**
   * Bytes up to and including the blank line ending a head. `since` is what `received` was when the
   * request was sent: a kept-alive connection has delivered earlier responses, and ending with
   * nothing after them is `NoResponse` too.
   */
  async head(since = 0): Promise<Uint8Array> {
    let buffer: Uint8Array = new Uint8Array(0);
    for (;;) {
      const chunk = await this.read();
      if (chunk === undefined) {
        if (buffer.byteLength === 0 && this.received === since) throw new NoResponse();
        throw new HttpParseError("the connection ended inside a response head");
      }
      const from = buffer.byteLength - 3;
      buffer = concat(buffer, chunk);
      const end = indexOfCrlfCrlf(buffer, from);
      if (end >= 0) {
        this.unread(buffer.subarray(end + 4));
        return buffer.subarray(0, end + 4);
      }
      if (buffer.byteLength > MAX_HEAD) throw new HttpParseError("response head over 64 KiB");
    }
  }

  async line(): Promise<string> {
    let buffer: Uint8Array = new Uint8Array(0);
    for (;;) {
      const chunk = await this.read();
      if (chunk === undefined) throw new HttpParseError("the connection ended inside chunk framing");
      buffer = concat(buffer, chunk);
      const end = indexOfCrlf(buffer);
      if (end >= 0) {
        this.unread(buffer.subarray(end + 2));
        return latin1.decode(buffer.subarray(0, end));
      }
      if (buffer.byteLength > MAX_CHUNK_LINE) throw new HttpParseError("chunk line over 4 KiB");
    }
  }

  cancel(): void {
    this.#reader.cancel().catch(() => undefined);
  }
}

export function parseHead(bytes: Uint8Array): ResponseHead {
  const lines = latin1.decode(bytes.subarray(0, bytes.byteLength - 4)).split("\r\n");
  const statusLine = /^HTTP\/1\.([01]) (\d{3})(?: (.*))?$/.exec(lines[0] ?? "");
  if (statusLine === null) throw new HttpParseError(`bad status line ${JSON.stringify(lines[0])}`);
  const headers: [string, string][] = [];
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(":");
    if (colon <= 0 || /[\s]/.test(line.slice(0, colon)))
      throw new HttpParseError(`bad header line ${JSON.stringify(line)}`);
    headers.push([line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()]);
  }
  const tokens = headers
    .filter(([name]) => name === "connection")
    .flatMap(([, value]) =>
      value
        .toLowerCase()
        .split(",")
        .map((token) => token.trim())
    );
  const http11 = statusLine[1] === "1";
  return {
    status: Number(statusLine[2]),
    statusText: statusLine[3] ?? "",
    headers,
    keepAlive: http11 ? !tokens.includes("close") : tokens.includes("keep-alive")
  };
}

/** The body framing of a response to `method` (RFC 9112 section 6.3, in its order). */
export function framingOf(method: string, head: ResponseHead): Framing {
  if (method === "HEAD" || head.status === 204 || head.status === 304 || (head.status >= 100 && head.status < 200))
    return { kind: "none" };
  const encodings = head.headers
    .filter(([name]) => name === "transfer-encoding")
    .flatMap(([, value]) =>
      value
        .toLowerCase()
        .split(",")
        .map((token) => token.trim())
    );
  if (encodings.length > 0) {
    if (encodings.at(-1) === "chunked") return { kind: "chunked" };
    return { kind: "close" };
  }
  const lengths = [
    ...new Set(
      head.headers
        .filter(([name]) => name === "content-length")
        .flatMap(([, value]) => value.split(",").map((token) => token.trim()))
    )
  ];
  if (lengths.length > 1) throw new HttpParseError(`conflicting content-length ${lengths.join(", ")}`);
  if (lengths.length === 1) {
    const bytes = Number(lengths[0]);
    if (!/^\d+$/.test(lengths[0] ?? "") || !Number.isSafeInteger(bytes))
      throw new HttpParseError(`bad content-length ${lengths[0]}`);
    return { kind: "length", bytes };
  }
  return { kind: "close" };
}

/**
 * A response body as a stream. `settled` gets `true` once the body ended on its framing with the
 * connection still usable, `false` when it ended any other way (cancel, error, close-delimited).
 */
export function bodyStream(
  reader: ByteReader,
  framing: Framing,
  settled: (reusable: boolean) => void
): ReadableStream<Uint8Array> {
  let remaining = framing.kind === "length" ? framing.bytes : 0;
  let chunkLeft = 0;
  let finished = false;
  const finish = (reusable: boolean): void => {
    if (finished) return;
    finished = true;
    settled(reusable);
  };
  if (framing.kind === "none" || (framing.kind === "length" && remaining === 0)) {
    finish(true);
    return new ReadableStream({ start: (controller) => controller.close() });
  }
  const take = async (limit: number): Promise<Uint8Array> => {
    const chunk = await reader.read();
    if (chunk === undefined) throw new HttpParseError("the connection ended inside a response body");
    if (chunk.byteLength <= limit) return chunk;
    reader.unread(chunk.subarray(limit));
    return chunk.subarray(0, limit);
  };
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          switch (framing.kind) {
            case "length": {
              const chunk = await take(remaining);
              remaining -= chunk.byteLength;
              controller.enqueue(chunk);
              if (remaining === 0) {
                controller.close();
                finish(true);
              }
              return;
            }
            case "close": {
              const chunk = await reader.read();
              if (chunk === undefined) {
                controller.close();
                finish(false);
              } else controller.enqueue(chunk);
              return;
            }
            case "chunked": {
              if (chunkLeft === 0) {
                const size = /^([0-9a-fA-F]+)(?:;.*)?$/.exec(await reader.line());
                if (size === null) throw new HttpParseError("bad chunk size line");
                chunkLeft = Number.parseInt(size[1] ?? "", 16);
                if (chunkLeft === 0) {
                  while ((await reader.line()) !== "");
                  controller.close();
                  finish(true);
                  return;
                }
              }
              const chunk = await take(chunkLeft);
              chunkLeft -= chunk.byteLength;
              if (chunkLeft === 0 && (await reader.line()) !== "")
                throw new HttpParseError("chunk data longer than its size");
              controller.enqueue(chunk);
              return;
            }
            default:
              return;
          }
        } catch (error) {
          finish(false);
          throw error;
        }
      },
      cancel() {
        finish(false);
      }
    },
    { highWaterMark: 0 }
  );
}
