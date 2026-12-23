// The outbound relay of a browser host: the guest's TCP connections to addresses outside the kernel
// end here, carrying HTTP/1.1 in plaintext. A connection the guest's tls_wrap opened starts with a
// line naming the TLS server (TLS_BRIDGE_PREAMBLE); the relay then fetches over https, and the
// browser does the real TLS and certificate check. Each request becomes one `fetch` under the
// relay policy, and the response streams back as HTTP/1.1 with the guest's buffer as backpressure.
import type { KernelNet, NetRelay } from "../kernel/kernel-host.ts";
import type { SockAddr } from "../../../protocol/src/sys/socket.ts";
import { hasBody, planFetch, refusal, responseHead, syntheticResponse } from "./relay-policy.ts";
import type { Dropped, RelayPolicy } from "./relay-policy.ts";
import { requestParsers } from "./request-parser.ts";
import { TLS_BRIDGE_PREAMBLE } from "../../../node-layer/src/tls-bridge.ts";
import type { RequestHead, RequestParser } from "./request-parser.ts";
import type { CachedTarball } from "./package-cache.ts";

const PREAMBLE_LIMIT = 512;
const TAKE = 1 << 16;
const GIVE = 1 << 16;

/** What the relay did with one request, for the embedder's UI and for measurements. */
export type RelayEvent =
  | {
      readonly kind: "fetched";
      readonly method: string;
      readonly url: string;
      readonly status: number;
      /** When the guest's request was complete, on the relay's clock (`performance.now()`). */
      readonly startedAt: number;
      /** From the guest's complete request to response headers, then to the body's last byte reaching the guest. */
      readonly headersMs: number;
      readonly totalMs: number;
      readonly bytes: number;
      readonly dropped: readonly Dropped[];
      /** Served by the shared package cache: from its store (`hit`), or fetched and stored by it (`stored`). */
      readonly cache?: "hit" | "stored";
    }
  | {
      readonly kind: "blocked";
      readonly method: string;
      readonly url: string;
      readonly status: number;
      readonly reason: string;
    };

export type FetchRelayOptions = {
  /** node-native.wasm, for llhttp. */
  readonly native: WebAssembly.Module;
  readonly policy: RelayPolicy;
  /** The origin fetches leave from, refused as a destination. */
  readonly pageOrigin?: string;
  readonly fetch?: typeof fetch;
  /**
   * The shared package cache (net/package-cache.ts): registry tarballs a GET asks for come from it,
   * digest checked; undefined, or anything it does not answer, goes to `fetch`.
   */
  readonly packageCache?: { get(url: string): Promise<CachedTarball | undefined> };
  readonly onEvent?: (event: RelayEvent) => void;
};

type Request = {
  readonly kind: "request";
  readonly head: RequestHead;
  readonly body: Uint8Array[];
  bodyBytes: number;
  complete: boolean;
  /** When the last byte of the request arrived. */
  completedAt: number;
};

/** `opening` until the relay knows whether the guest bridged TLS. */
type Stage =
  | { readonly kind: "opening"; pending: Uint8Array }
  | { readonly kind: "http"; readonly scheme: "https" | "http"; readonly servername: string | undefined };

type Connection = {
  readonly conn: number;
  readonly port: number;
  stage: Stage;
  parser: RequestParser | undefined;
  /** In arrival order; `invalid` stands where llhttp rejected the bytes, after the requests before them. */
  readonly requests: (Request | { readonly kind: "invalid"; readonly complete: true })[];
  serving: boolean;
  /** Bytes the guest's buffer refused so far, in order. */
  readonly outgoing: Uint8Array[];
  readonly drained: (() => void)[];
  guestEnded: boolean;
  /** This side's stream ended; nothing more is written. */
  ended: boolean;
  /** The guest reset the connection; the fetch in flight is aborted. */
  gone: boolean;
  abort: AbortController;
};

const ECONNREFUSED = 111;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class FetchRelay implements NetRelay {
  /** `shortGives`: times the guest's receive buffer was full and the relay waited for it to read. */
  readonly stats = { fetches: 0, shortGives: 0 };
  readonly #net: KernelNet;
  readonly #options: FetchRelayOptions;
  readonly #parser: ReturnType<typeof requestParsers>;
  readonly #connections = new Map<number, Connection>();

  constructor(net: KernelNet, options: FetchRelayOptions) {
    this.#net = net;
    this.#options = options;
    this.#parser = requestParsers(options.native);
  }

  connect(conn: number, addr: SockAddr): number {
    if (addr.family === "unix") return ECONNREFUSED;
    this.#connections.set(conn, {
      conn,
      port: addr.port,
      stage: { kind: "opening", pending: new Uint8Array(0) },
      parser: undefined,
      requests: [],
      serving: false,
      outgoing: [],
      drained: [],
      guestEnded: false,
      ended: false,
      gone: false,
      abort: new AbortController()
    });
    // The kernel is mid-call here; the connection completes once it returns.
    queueMicrotask(() => {
      if (this.#connections.has(conn)) this.#net.connected(conn);
    });
    return 0;
  }

  sendReady(conn: number): void {
    const c = this.#connections.get(conn);
    if (c === undefined) return;
    for (;;) {
      const out = this.#net.take(conn, TAKE);
      if (out === undefined) {
        this.#forget(c);
        return;
      }
      if (out.data.byteLength > 0 && !c.ended) this.#received(c, out.data);
      if (out.fin) {
        c.guestEnded = true;
        if (c.ended) return this.#forget(c);
        this.#serve(c);
      }
      if (out.data.byteLength === 0) return;
    }
  }

  recvReady(conn: number): void {
    const c = this.#connections.get(conn);
    if (c !== undefined) this.#flush(c);
  }

  reset(conn: number): void {
    const c = this.#connections.get(conn);
    if (c !== undefined) this.#forget(c);
  }

  /** Connections the relay still holds, for leak checks. */
  get open(): number {
    return this.#connections.size;
  }

  #forget(c: Connection): void {
    c.gone = true;
    c.abort.abort(new Error("the guest reset the connection"));
    c.parser?.close();
    c.parser = undefined;
    for (const wake of c.drained.splice(0)) wake();
    this.#connections.delete(c.conn);
  }

  #received(c: Connection, data: Uint8Array): void {
    let bytes = data;
    if (c.stage.kind === "opening") {
      const joined = concat([c.stage.pending, bytes]);
      if (joined[0] === 0) {
        const end = joined.indexOf(0x0a);
        if (end < 0) {
          if (joined.byteLength > PREAMBLE_LIMIT) return this.#fail(c, 400, "the TLS bridge preamble is too long");
          c.stage.pending = joined;
          return;
        }
        const line = decoder.decode(joined.subarray(0, end));
        if (!line.startsWith(TLS_BRIDGE_PREAMBLE))
          return this.#fail(c, 400, "the connection starts with a NUL byte but no TLS bridge preamble");
        const servername = line.slice(TLS_BRIDGE_PREAMBLE.length).trim();
        c.stage = { kind: "http", scheme: "https", servername: servername === "" ? undefined : servername };
        bytes = joined.subarray(end + 1);
      } else {
        c.stage = { kind: "http", scheme: "http", servername: undefined };
        bytes = joined;
      }
      c.parser = this.#parser({
        head: (head) =>
          c.requests.push({ kind: "request", head, body: [], bodyBytes: 0, complete: false, completedAt: 0 }),
        body: (chunk) => {
          const request = c.requests.at(-1);
          if (request?.kind !== "request") return;
          request.bodyBytes += chunk.byteLength;
          if (request.bodyBytes <= this.#options.policy.maxRequestBody) request.body.push(chunk.slice());
        },
        complete: () => {
          const request = c.requests.at(-1);
          if (request?.kind !== "request") return;
          request.complete = true;
          request.completedAt = performance.now();
          this.#serve(c);
        }
      });
    }
    if (bytes.byteLength === 0 || c.parser === undefined) return;
    const error = c.parser.execute(bytes);
    if (error !== undefined) {
      c.requests.push({ kind: "invalid", complete: true });
      c.parser.close();
      c.parser = undefined;
      this.#serve(c);
    }
  }

  /** Answers complete requests in order, one at a time, as HTTP/1.1 pipelining requires. */
  #serve(c: Connection): void {
    if (c.serving || c.gone) return;
    c.serving = true;
    void (async () => {
      try {
        for (let request = c.requests[0]; request?.complete === true && !c.gone && !c.ended; request = c.requests[0]) {
          c.requests.shift();
          const keepAlive =
            request.kind === "invalid"
              ? await this.#write(c, syntheticResponse(400, "the request is not valid HTTP/1.1", "GET", false)).then(
                  () => false
                )
              : await this.#answer(c, request);
          if (!keepAlive) await this.#end(c);
        }
        if (c.guestEnded && c.requests.length === 0 && !c.gone) await this.#end(c);
      } finally {
        c.serving = false;
      }
    })();
  }

  /** Answers one request; resolves to whether the connection stays open for the next. */
  async #answer(c: Connection, request: Request): Promise<boolean> {
    const { head } = request;
    if (c.stage.kind !== "http") return false;
    const keepAlive = head.keepAlive && !head.upgrade;
    const host = c.stage.servername ?? hostHeader(head.headers);
    const planned =
      host === undefined
        ? { status: 400 as const, reason: "the request has no Host header and the connection named no TLS server" }
        : head.upgrade
          ? { status: 403 as const, reason: "connection upgrades (WebSocket, CONNECT) are not relayed" }
          : request.bodyBytes > this.#options.policy.maxRequestBody
            ? {
                status: 413 as const,
                reason: `the request body is larger than ${this.#options.policy.maxRequestBody} bytes`
              }
            : planFetch(
                {
                  scheme: c.stage.scheme,
                  host,
                  port: c.port,
                  method: head.method,
                  target: head.target,
                  headers: head.headers
                },
                this.#options.policy,
                this.#options.pageOrigin
              );
    const shownUrl = `${c.stage.scheme}://${host ?? "?"}${head.target.startsWith("/") ? head.target : ""}`;
    if ("status" in planned) {
      this.#options.onEvent?.({
        kind: "blocked",
        method: head.method,
        url: shownUrl,
        status: planned.status,
        reason: planned.reason
      });
      await this.#write(c, syntheticResponse(planned.status, planned.reason, head.method, keepAlive));
      return keepAlive;
    }
    const doFetch = this.#options.fetch ?? fetch;
    const cached =
      planned.method === "GET" && planned.via === planned.url
        ? await this.#options.packageCache?.get(planned.url)
        : undefined;
    if (c.gone) return false;
    if (cached === undefined) this.stats.fetches += 1;
    const timeout = setTimeout(
      () => c.abort.abort(new DOMException("no response headers in time", "TimeoutError")),
      this.#options.policy.headersTimeoutMs
    );
    let response: Response;
    try {
      response =
        cached !== undefined
          ? new Response(cached.body, { status: 200, headers: { "content-type": "application/octet-stream" } })
          : await doFetch(planned.via, {
              method: planned.method,
              headers: planned.headers.map(([name, value]): [string, string] => [name, value]),
              ...(request.body.length > 0 && planned.method !== "GET" && planned.method !== "HEAD"
                ? { body: concat(request.body) }
                : {}),
              mode: "cors",
              credentials: "omit",
              redirect: "follow",
              cache: "no-store",
              referrerPolicy: "no-referrer",
              signal: c.abort.signal
            });
    } catch (error) {
      clearTimeout(timeout);
      if (c.gone) return false;
      const timedOut = c.abort.signal.aborted;
      const status = timedOut ? 504 : 502;
      const reason = timedOut
        ? `no response headers from ${planned.url} within ${this.#options.policy.headersTimeoutMs} ms`
        : `the browser could not fetch ${planned.url}: CORS refused it, the name did not resolve, or the network failed (the browser does not say which): ${String(error)}`;
      this.#options.onEvent?.({ kind: "blocked", method: planned.method, url: planned.url, status, reason });
      await this.#write(c, syntheticResponse(status, reason, head.method, false));
      return false;
    }
    clearTimeout(timeout);
    // The browser follows redirects itself and cannot be asked first; a response from a place
    // the policy does not allow is not delivered. The redirected request has already left.
    if (response.redirected && planned.via === planned.url) {
      const final = new URL(response.url);
      const refused = refusal(final, final.hostname, planned.method, this.#options.policy, this.#options.pageOrigin);
      if (refused !== undefined) {
        void response.body?.cancel().catch(() => undefined);
        const reason = `${planned.url} redirected to ${final.href}: ${refused.reason}`;
        this.#options.onEvent?.({ kind: "blocked", method: planned.method, url: planned.url, status: 403, reason });
        await this.#write(c, syntheticResponse(403, reason, head.method, keepAlive));
        return keepAlive;
      }
    }
    const headersAt = performance.now();
    await this.#write(c, responseHead(response, head.method, keepAlive));
    let bytes = 0;
    if (hasBody(head.method, response.status) && response.body !== null) {
      const reader = response.body.getReader();
      try {
        for (let part = await reader.read(); !part.done; part = await reader.read()) {
          if (c.gone) break;
          const chunk = part.value;
          if (chunk.byteLength === 0) continue;
          bytes += chunk.byteLength;
          if (keepAlive) await this.#write(c, `${chunk.byteLength.toString(16)}\r\n`);
          await this.#write(c, chunk);
          if (keepAlive) await this.#write(c, "\r\n");
        }
      } catch (error) {
        // The body failed midway: the guest sees the connection reset, as a dropped server would look.
        if (!c.gone) {
          this.#options.onEvent?.({
            kind: "blocked",
            method: planned.method,
            url: planned.url,
            status: response.status,
            reason: `the response body failed after ${bytes} bytes: ${String(error)}`
          });
          this.#net.reset(c.conn);
          this.#forget(c);
        }
        return false;
      }
      if (c.gone) {
        void reader.cancel().catch(() => undefined);
        return false;
      }
      if (keepAlive) await this.#write(c, "0\r\n\r\n");
    } else {
      void response.body?.cancel().catch(() => undefined);
    }
    this.#options.onEvent?.({
      kind: "fetched",
      method: planned.method,
      url: planned.url,
      status: response.status,
      startedAt: request.completedAt,
      headersMs: headersAt - request.completedAt,
      totalMs: performance.now() - request.completedAt,
      bytes,
      dropped: planned.dropped,
      ...(cached === undefined ? {} : { cache: cached.source === "cache" ? ("hit" as const) : ("stored" as const) })
    });
    return keepAlive;
  }

  /** A request the relay cannot read: answer, then end the connection. */
  #fail(c: Connection, status: 400, reason: string): void {
    c.stage = { kind: "http", scheme: "http", servername: undefined };
    void this.#write(c, syntheticResponse(status, reason, "GET", false)).then(() => this.#end(c));
  }

  /** Writes `data` to the guest, resolving once its buffer took all of it. */
  async #write(c: Connection, data: string | Uint8Array): Promise<void> {
    if (c.gone || c.ended) return;
    const bytes = typeof data === "string" ? encoder.encode(data) : data;
    for (let at = 0; at < bytes.byteLength; at += GIVE)
      c.outgoing.push(bytes.subarray(at, Math.min(at + GIVE, bytes.byteLength)));
    this.#flush(c);
    if (c.outgoing.length > 0) await new Promise<void>((resolve) => c.drained.push(resolve));
  }

  #flush(c: Connection): void {
    while (c.outgoing.length > 0 && !c.gone) {
      const head = c.outgoing[0];
      if (head === undefined) break;
      const taken = this.#net.give(c.conn, head);
      if (taken < head.byteLength) {
        c.outgoing[0] = head.subarray(taken);
        this.stats.shortGives += 1;
        return;
      }
      c.outgoing.shift();
    }
    for (const wake of c.drained.splice(0)) wake();
  }

  /** Ends this side's stream once everything written reached the guest. */
  async #end(c: Connection): Promise<void> {
    if (c.ended || c.gone) return;
    c.ended = true;
    if (c.outgoing.length > 0) await new Promise<void>((resolve) => c.drained.push(resolve));
    if (c.gone) return;
    this.#net.closed(c.conn);
    if (c.guestEnded) this.#forget(c);
  }
}

function hostHeader(headers: readonly (readonly [string, string])[]): string | undefined {
  const value = headers.find(([name]) => name.toLowerCase() === "host")?.[1].trim();
  if (value === undefined || value === "") return undefined;
  // `[v6]:port`, `name:port`, or a bare name.
  return value.startsWith("[") ? value.slice(1, value.indexOf("]")) : value.split(":")[0];
}

function concat(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}
