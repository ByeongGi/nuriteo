import type { KernelConnection } from "./connection.ts";
import { guestHost } from "./guest-http.ts";
import { ByteReader, parseHead, serializeHead } from "./http1.ts";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const OP = { continuation: 0, text: 1, binary: 2, close: 8, ping: 9, pong: 10 } as const;
const CLOSING_TIMEOUT_MS = 5_000;
const MAX_MESSAGE = 64 * 1024 * 1024;
const encoder = new TextEncoder();

type ReadyState = 0 | 1 | 2 | 3;

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function acceptFor(key: string): Promise<string> {
  return base64(new Uint8Array(await crypto.subtle.digest("SHA-1", encoder.encode(key + GUID))));
}

/** A client frame: always masked (RFC 6455 section 5.3). */
export function encodeFrame(opcode: number, payload: Uint8Array, fin = true): Uint8Array {
  const length = payload.byteLength;
  const extended = length < 126 ? 0 : length < 65_536 ? 2 : 8;
  const frame = new Uint8Array(2 + extended + 4 + length);
  frame[0] = (fin ? 0x80 : 0) | opcode;
  frame[1] = 0x80 | (extended === 0 ? length : extended === 2 ? 126 : 127);
  const view = new DataView(frame.buffer);
  if (extended === 2) view.setUint16(2, length);
  if (extended === 8) view.setBigUint64(2, BigInt(length));
  const mask = crypto.getRandomValues(new Uint8Array(4));
  const at = 2 + extended;
  frame.set(mask, at);
  for (let i = 0; i < length; i += 1) frame[at + 4 + i] = (payload[i] ?? 0) ^ (mask[i & 3] ?? 0);
  return frame;
}

type Frame = { readonly fin: boolean; readonly opcode: number; readonly payload: Uint8Array };

class ProtocolError extends Error {}

async function readFrame(reader: ByteReader): Promise<Frame | undefined> {
  const need = async (n: number): Promise<Uint8Array | undefined> => {
    let buffer = new Uint8Array(0);
    while (buffer.byteLength < n) {
      const chunk = await reader.read();
      if (chunk === undefined) return undefined;
      const joined = new Uint8Array(buffer.byteLength + chunk.byteLength);
      joined.set(buffer);
      joined.set(chunk, buffer.byteLength);
      buffer = joined;
    }
    reader.unread(buffer.subarray(n));
    return buffer.subarray(0, n);
  };
  const start = await need(2);
  if (start === undefined) return undefined;
  const [b0 = 0, b1 = 0] = start;
  if ((b0 & 0x70) !== 0) throw new ProtocolError("reserved bits set without an extension");
  if ((b1 & 0x80) !== 0) throw new ProtocolError("a server frame was masked");
  let length = b1 & 0x7f;
  if (length >= 126) {
    const extended = await need(length === 126 ? 2 : 8);
    if (extended === undefined) return undefined;
    const view = new DataView(extended.buffer, extended.byteOffset, extended.byteLength);
    const big = length === 126 ? view.getUint16(0) : Number(view.getBigUint64(0));
    if (big > MAX_MESSAGE) throw new ProtocolError("frame over 64 MiB");
    length = big;
  }
  const payload = length === 0 ? new Uint8Array(0) : await need(length);
  if (payload === undefined) return undefined;
  return { fin: (b0 & 0x80) !== 0, opcode: b0 & 0x0f, payload: payload.slice() };
}

export type WebSocketTarget = {
  readonly url: URL;
  /** The guest port the socket's URL names. */
  readonly port: number;
  readonly protocols: readonly string[];
  readonly connect: () => Promise<KernelConnection>;
  /** The handshake's `Cookie` header, if any. */
  readonly cookie?: () => Promise<string | undefined>;
};

/**
 * A `WebSocket` (RFC 6455 client) whose bytes go to a guest server through the kernel, shaped
 * like the browser's so a dev server's client (Vite's HMR) cannot tell the difference.
 */
export class GuestWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readonly url: string;
  readonly extensions = "";
  protocol = "";
  binaryType: BinaryType = "blob";
  bufferedAmount = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;

  #state: ReadyState = 0;
  #connection: KernelConnection | undefined;
  #sending: Promise<void> = Promise.resolve();
  #closeSent = false;
  #closed = false;

  constructor(target: WebSocketTarget) {
    super();
    this.url = target.url.href;
    void this.#open(target);
  }

  get readyState(): ReadyState {
    return this.#state;
  }

  send(data: string | ArrayBufferLike | ArrayBufferView | Blob): void {
    if (this.#state === 0) throw new DOMException("WebSocket is still connecting", "InvalidStateError");
    if (this.#state !== 1) return;
    const size =
      typeof data === "string" ? encoder.encode(data).byteLength : data instanceof Blob ? data.size : data.byteLength;
    this.bufferedAmount += size;
    this.#queue(async () => {
      const [opcode, payload] =
        typeof data === "string"
          ? [OP.text, encoder.encode(data)]
          : data instanceof Blob
            ? [OP.binary, new Uint8Array(await data.arrayBuffer())]
            : ArrayBuffer.isView(data)
              ? [OP.binary, new Uint8Array(data.buffer, data.byteOffset, data.byteLength)]
              : [OP.binary, new Uint8Array(data)];
      await this.#connection?.write(encodeFrame(opcode, payload), true);
      this.bufferedAmount -= size;
    });
  }

  close(code?: number, reason = ""): void {
    if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999))
      throw new DOMException(`close code ${code} is not allowed`, "InvalidAccessError");
    const reasonBytes = encoder.encode(reason);
    if (reasonBytes.byteLength > 123) throw new DOMException("close reason over 123 bytes", "SyntaxError");
    if (this.#state >= 2) return;
    if (this.#state === 0) {
      this.#state = 2;
      this.#fail(1006, "", false);
      return;
    }
    this.#state = 2;
    this.#sendClose(code, reasonBytes);
    setTimeout(() => this.#connection?.reset(), CLOSING_TIMEOUT_MS);
  }

  /**
   * The page is going away: what a browser does to its sockets on unload. The close frame (1001)
   * and the end of stream go out now, without waiting for the server's answer.
   */
  goingAway(): void {
    if (this.#state === 1 && this.#connection !== undefined) {
      this.#closeSent = true;
      void this.#connection.write(encodeFrame(OP.close, new Uint8Array([0x03, 0xe9])), true);
      this.#connection.end();
    }
    this.#closed = true;
    this.#state = 3;
  }

  #queue(job: () => Promise<void>): void {
    this.#sending = this.#sending.then(job).catch(() => undefined);
  }

  #sendClose(code: number | undefined, reason: Uint8Array): void {
    if (this.#closeSent) return;
    this.#closeSent = true;
    const payload = code === undefined ? new Uint8Array(0) : new Uint8Array(2 + reason.byteLength);
    if (code !== undefined) {
      new DataView(payload.buffer).setUint16(0, code);
      payload.set(reason, 2);
    }
    this.#queue(async () => {
      await this.#connection?.write(encodeFrame(OP.close, payload), true);
      this.#connection?.end();
    });
  }

  #dispatch(event: Event): void {
    const handler =
      event.type === "open"
        ? this.onopen
        : event.type === "message"
          ? this.onmessage
          : event.type === "error"
            ? this.onerror
            : event.type === "close"
              ? this.onclose
              : null;
    (handler as ((event: Event) => void) | null)?.call(this, event);
    this.dispatchEvent(event);
  }

  #fail(code: number, reason: string, wasClean: boolean): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#state = 3;
    this.#connection?.reset();
    if (!wasClean) this.#dispatch(new Event("error"));
    this.#dispatch(new CloseEvent("close", { code, reason, wasClean }));
  }

  async #open(target: WebSocketTarget): Promise<void> {
    let reader: ByteReader;
    try {
      const [connection, cookie] = await Promise.all([target.connect(), target.cookie?.()]);
      this.#connection = connection;
      const key = base64(crypto.getRandomValues(new Uint8Array(16)));
      const host = guestHost(target.port);
      await connection.write(
        serializeHead("GET", `${target.url.pathname}${target.url.search}`, [
          ["host", host],
          ["upgrade", "websocket"],
          ["connection", "Upgrade"],
          ["sec-websocket-key", key],
          ["sec-websocket-version", "13"],
          ["origin", `http://${host}`],
          ...(cookie === undefined ? [] : [["cookie", cookie] as const]),
          ...(target.protocols.length === 0 ? [] : [["sec-websocket-protocol", target.protocols.join(", ")] as const])
        ]),
        true
      );
      reader = new ByteReader(connection.readable);
      const head = parseHead(await reader.head());
      const header = (name: string): string | undefined => head.headers.find(([field]) => field === name)?.[1];
      if (
        head.status !== 101 ||
        header("upgrade")?.toLowerCase() !== "websocket" ||
        header("sec-websocket-accept") !== (await acceptFor(key))
      ) {
        throw new ProtocolError(`the server answered the upgrade with ${head.status}`);
      }
      const protocol = header("sec-websocket-protocol") ?? "";
      if (protocol !== "" && !target.protocols.includes(protocol))
        throw new ProtocolError(`the server chose protocol ${protocol}`);
      this.protocol = protocol;
    } catch {
      this.#fail(1006, "", false);
      return;
    }
    if (this.#state === 2) {
      this.#fail(1006, "", false);
      return;
    }
    this.#state = 1;
    this.#dispatch(new Event("open"));
    await this.#receive(reader);
  }

  async #receive(reader: ByteReader): Promise<void> {
    let message: { opcode: number; parts: Uint8Array[]; size: number } | undefined;
    try {
      for (;;) {
        const frame = await readFrame(reader);
        if (frame === undefined) {
          this.#fail(1006, "", false);
          return;
        }
        if (frame.opcode >= 8) {
          if (!frame.fin || frame.payload.byteLength > 125) throw new ProtocolError("bad control frame");
          if (frame.opcode === OP.ping)
            this.#queue(async () => this.#connection?.write(encodeFrame(OP.pong, frame.payload), true));
          if (frame.opcode === OP.close) {
            const view = new DataView(frame.payload.buffer, frame.payload.byteOffset, frame.payload.byteLength);
            const code = frame.payload.byteLength >= 2 ? view.getUint16(0) : 1005;
            const reason = new TextDecoder("utf-8", { fatal: true }).decode(frame.payload.subarray(2));
            this.#state = 2;
            this.#sendClose(code === 1005 ? undefined : code, frame.payload.subarray(2));
            await this.#sending;
            this.#closed = true;
            this.#state = 3;
            this.#dispatch(new CloseEvent("close", { code, reason, wasClean: true }));
            return;
          }
          continue;
        }
        if (frame.opcode === OP.continuation) {
          if (message === undefined) throw new ProtocolError("continuation without a message");
        } else {
          if (message !== undefined || (frame.opcode !== OP.text && frame.opcode !== OP.binary))
            throw new ProtocolError(`unexpected opcode ${frame.opcode}`);
          message = { opcode: frame.opcode, parts: [], size: 0 };
        }
        message.parts.push(frame.payload);
        message.size += frame.payload.byteLength;
        if (message.size > MAX_MESSAGE) throw new ProtocolError("message over 64 MiB");
        if (!frame.fin) continue;
        const whole = new Uint8Array(message.size);
        let at = 0;
        for (const part of message.parts) {
          whole.set(part, at);
          at += part.byteLength;
        }
        const data =
          message.opcode === OP.text
            ? new TextDecoder("utf-8", { fatal: true }).decode(whole)
            : this.binaryType === "blob"
              ? new Blob([whole])
              : whole.buffer;
        message = undefined;
        if (this.#state === 1) this.#dispatch(new MessageEvent("message", { data, origin: new URL(this.url).origin }));
      }
    } catch {
      this.#fail(1006, "", false);
    }
  }
}

export type WebSocketShimOptions = {
  /** The guest port a socket URL means, or `undefined` for a socket the real `WebSocket` opens. */
  readonly portOf: (url: URL) => number | undefined;
  readonly connect: (port: number) => Promise<KernelConnection>;
  /** The `Cookie` header for a handshake to `path`, if any. */
  readonly cookie?: (path: string) => Promise<string | undefined>;
};

export type WebSocketShim = {
  /** Closes every guest socket as a browser does on unload; call it from `pagehide`. */
  goingAway(): void;
  restore(): void;
};

/**
 * Replaces `scope.WebSocket` so sockets aimed at guest ports go through the kernel and every
 * other socket opens as before.
 */
export function installWebSocketShim(
  scope: { WebSocket: typeof WebSocket; location: { href: string } },
  options: WebSocketShimOptions
): WebSocketShim {
  const Native = scope.WebSocket;
  const open = new Set<GuestWebSocket>();
  const Shim = function WebSocket(this: unknown, url: string | URL, protocols?: string | string[]) {
    const resolved = new URL(url, scope.location.href);
    if (resolved.protocol === "http:") resolved.protocol = "ws:";
    if (resolved.protocol === "https:") resolved.protocol = "wss:";
    const port = options.portOf(resolved);
    const list = protocols === undefined ? [] : typeof protocols === "string" ? [protocols] : protocols;
    if (port === undefined) return new Native(resolved, list);
    const socket = new GuestWebSocket({
      url: resolved,
      port,
      protocols: list,
      connect: () => options.connect(port),
      cookie: async () => options.cookie?.(resolved.pathname)
    });
    open.add(socket);
    socket.addEventListener("close", () => open.delete(socket));
    return socket;
  } as unknown as typeof WebSocket;
  Object.assign(Shim, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  Object.defineProperty(Shim, "prototype", { value: Native.prototype });
  scope.WebSocket = Shim;
  return {
    goingAway() {
      for (const socket of open) socket.goingAway();
      open.clear();
    },
    restore() {
      scope.WebSocket = Native;
    }
  };
}
