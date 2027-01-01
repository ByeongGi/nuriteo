import { ConnectionReset } from "./connection.ts";
import type { KernelConnection, KernelNetClient } from "./connection.ts";
import {
  bodyStream,
  ByteReader,
  chunkFrame,
  framingOf,
  LAST_CHUNK,
  NoResponse,
  parseHead,
  serializeHead
} from "./http1.ts";
import type { HeaderList, ResponseHead } from "./http1.ts";
import type { TlsConnect } from "./tls-client.ts";

export type GuestRequest = {
  readonly method: string;
  /** The request target: path and query. */
  readonly target: string;
  /** Sent as given, after `Host`; the caller removes hop-by-hop fields. */
  readonly headers: HeaderList;
  /** Bytes go with `content-length`; a stream goes chunked unless `headers` names a length. */
  readonly body?: Uint8Array | ReadableStream<Uint8Array> | null;
  readonly signal?: AbortSignal;
};

export type GuestResponse = {
  readonly head: ResponseHead;
  readonly body: ReadableStream<Uint8Array>;
  /** The request went on a kept-alive connection. */
  readonly reused: boolean;
};

type Wire = { readonly connection: KernelConnection; readonly reader: ByteReader };

export type GuestHttpStats = { connects: number; reuses: number; retries: number };

const MAX_IDLE_PER_PORT = 16;

/** The `Host` a guest dev server sees: what a browser on the same machine sends. */
export function guestHost(port: number): string {
  return `localhost:${port}`;
}

export type GuestHttpOptions = {
  /**
   * TLS to a guest's HTTPS server (tls-client.ts). A port whose first plaintext request gets no
   * response is tried once over TLS; a port that answered plaintext is never tried.
   */
  readonly tls?: TlsConnect;
};

/**
 * HTTP/1.1 to guest listeners, with a keep-alive pool per port. A request that finds its
 * reused connection already closed by the guest is sent again once on a new one, when its body
 * can be replayed.
 */
export class GuestHttp {
  readonly stats: GuestHttpStats = { connects: 0, reuses: 0, retries: 0 };
  #net: KernelNetClient;
  readonly #idle = new Map<number, Wire[]>();
  readonly #tls: TlsConnect | undefined;
  /** What each port's listener was found to speak. */
  readonly #speaks = new Map<number, "http" | "https">();

  constructor(net: KernelNetClient, options: GuestHttpOptions = {}) {
    this.#net = net;
    this.#tls = options.tls;
  }

  async request(port: number, request: GuestRequest): Promise<GuestResponse> {
    const replayable = !(request.body instanceof ReadableStream);
    const idle = this.#takeIdle(port);
    if (idle !== undefined) {
      try {
        return await this.#exchange(port, idle, request, true);
      } catch (error) {
        if (!(error instanceof NoResponse) || !replayable) throw error;
        this.stats.retries += 1;
      }
    }
    const tls = this.#tls;
    if (this.#speaks.get(port) === "https" && tls !== undefined)
      return this.#exchange(port, await this.#connectTls(port, tls), request, false);
    const connection = await this.#net.connect(port);
    this.stats.connects += 1;
    try {
      const response = await this.#exchange(
        port,
        { connection, reader: new ByteReader(connection.readable) },
        request,
        false
      );
      this.#speaks.set(port, "http");
      return response;
    } catch (error) {
      // A TLS server closes on a plaintext request without a byte of response.
      const silent = error instanceof NoResponse || error instanceof ConnectionReset;
      if (!silent || tls === undefined || !replayable || this.#speaks.has(port)) throw error;
      let wire: Wire;
      try {
        wire = await this.#connectTls(port, tls);
      } catch {
        throw error;
      }
      this.#speaks.set(port, "https");
      return this.#exchange(port, wire, request, false);
    }
  }

  /**
   * Opens later connections through `net`, for a caller that replaces its kernel net client:
   * a request already under way connects through the newest one rather than the one it began with.
   */
  use(net: KernelNetClient): void {
    this.#net = net;
  }

  async #connectTls(port: number, tls: TlsConnect): Promise<Wire> {
    const raw = await this.#net.connect(port);
    this.stats.connects += 1;
    try {
      const connection = await tls(raw, "localhost");
      return { connection, reader: new ByteReader(connection.readable) };
    } catch (error) {
      raw.reset();
      throw error;
    }
  }

  /** Drops every kept-alive connection, for a listener that went away; a new one may speak otherwise. */
  forget(port?: number): void {
    for (const [key, wires] of this.#idle) {
      if (port !== undefined && key !== port) continue;
      for (const wire of wires) wire.connection.reset();
      this.#idle.delete(key);
    }
    if (port === undefined) this.#speaks.clear();
    else this.#speaks.delete(port);
  }

  #takeIdle(port: number): Wire | undefined {
    const wires = this.#idle.get(port) ?? [];
    for (let wire = wires.pop(); wire !== undefined; wire = wires.pop()) {
      if (!wire.connection.ended) return wire;
      wire.connection.reset();
    }
    return undefined;
  }

  #release(port: number, wire: Wire): void {
    const wires = this.#idle.get(port) ?? [];
    if (wire.connection.ended || wires.length >= MAX_IDLE_PER_PORT) {
      wire.connection.reset();
      return;
    }
    wires.push(wire);
    this.#idle.set(port, wires);
  }

  async #exchange(port: number, wire: Wire, request: GuestRequest, reused: boolean): Promise<GuestResponse> {
    const { connection, reader } = wire;
    const since = reader.received;
    if (reused) this.stats.reuses += 1;
    const abort = (): void => connection.reset();
    request.signal?.addEventListener("abort", abort, { once: true });
    const forget = (): void => request.signal?.removeEventListener("abort", abort);
    try {
      request.signal?.throwIfAborted();
      const { body } = request;
      const sized = request.headers.some(([name]) => name.toLowerCase() === "content-length");
      const framing: HeaderList =
        body instanceof ReadableStream
          ? sized
            ? []
            : [["transfer-encoding", "chunked"]]
          : body === undefined || body === null
            ? []
            : [["content-length", String(body.byteLength)]];
      await connection.write(
        serializeHead(request.method, request.target, [["host", guestHost(port)], ...request.headers, ...framing]),
        true
      );
      const sent =
        body instanceof ReadableStream
          ? sendStream(connection, body, !sized)
          : body === undefined || body === null
            ? Promise.resolve()
            : connection.write(body);
      sent.catch(() => connection.reset());
      let head = parseHead(await reader.head(since));
      while (head.status >= 100 && head.status < 200 && head.status !== 101) head = parseHead(await reader.head(since));
      const response = bodyStream(reader, framingOf(request.method, head), (reusable) => {
        forget();
        if (!reusable || !head.keepAlive) {
          connection.reset();
          return;
        }
        sent.then(
          () => this.#release(port, wire),
          () => undefined
        );
      });
      return { head, body: response, reused };
    } catch (error) {
      forget();
      connection.reset();
      // A guest that closes a kept-alive connection with the request still unread resets it: that is no
      // response either. Our own abort resets the connection too, and must not send the request again.
      if (reused && error instanceof ConnectionReset && reader.received === since && request.signal?.aborted !== true)
        throw new NoResponse();
      throw error;
    }
  }
}

/** Writes a request body stream at the guest's pace. */
async function sendStream(
  connection: KernelConnection,
  body: ReadableStream<Uint8Array>,
  chunked: boolean
): Promise<void> {
  const reader = body.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value.byteLength > 0) await connection.write(chunked ? chunkFrame(value) : value, true);
  }
  if (chunked) await connection.write(LAST_CHUNK);
}
