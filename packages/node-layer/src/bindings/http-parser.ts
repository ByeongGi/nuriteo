// internalBinding('http_parser'): src/node_http_parser.cc's Parser and ConnectionsList over llhttp in
// node-native.wasm. native/http_parser.c keeps the parser state and calls the imports below exactly
// where the C++ binding calls into JS. consume() is a no-op: the server keeps its 'data' listener,
// so every read reaches execute() from JS rather than through a StreamBase listener.
import { NativeBuffer } from "../native.ts";
import type { Native } from "../native.ts";
import type { BindingObject } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import { requireBuiltin } from "../runtime.ts";
import { bytesOf } from "./buffer.ts";
import { runInFrame } from "../async-context.ts";
import { AsyncWrap } from "./async-wrap.ts";

const REQUEST = 1;
const RESPONSE = 2;

const kOnMessageBegin = 0;
const kOnHeaders = 1;
const kOnHeadersComplete = 2;
const kOnBody = 3;
const kOnMessageComplete = 4;
const kOnExecute = 5;
const kOnTimeout = 6;

const LENIENT = {
  kLenientNone: 0,
  kLenientHeaders: 1 << 0,
  kLenientChunkedLength: 1 << 1,
  kLenientKeepAlive: 1 << 2,
  kLenientTransferEncoding: 1 << 3,
  kLenientVersion: 1 << 4,
  kLenientDataAfterClose: 1 << 5,
  kLenientOptionalLFAfterCR: 1 << 6,
  kLenientOptionalCRLFAfterChunk: 1 << 7,
  kLenientOptionalCRBeforeLF: 1 << 8,
  kLenientSpacesAfterChunkSize: 1 << 9,
  kLenientAll: (1 << 10) - 1
} as const;

/** Slots of the u32 table native/http_parser.c fills for each import call; header pairs follow T.PAIRS. */
const T = {
  JS_STATUS: 0,
  COUNT: 1,
  URL: 2,
  STATUS: 4,
  MAJOR: 6,
  MINOR: 7,
  METHOD: 8,
  STATUS_CODE: 9,
  UPGRADE: 10,
  KEEP_ALIVE: 11,
  FLUSHED: 12,
  NREAD: 13,
  PAIRS: 14
} as const;
const TABLE_SLOTS = T.PAIRS + 4 * 32;
const JS_CALLED = 0;
const JS_NO_CALLBACK = 1;
const JS_THREW = 2;
const HPE_OK = 0;
const HPE_USER = 24;
/** hp_execute's result when a callback threw. */
const GOT_EXCEPTION = -1;

type Callback = (this: HTTPParserLike, ...args: unknown[]) => unknown;
type HTTPParserLike = Record<number, unknown>;
type FastBufferClass = new (length: number) => Uint8Array;

/** CLOCK_MONOTONIC nanoseconds as uv_hrtime gives them; only differences matter here. */
type Nanoseconds = number;

/** What the parser classes need from their host: Node's realm in a process, plain values in a relay. */
export type ParserEnvironment = {
  /** A Buffer the guest can hold: FastBuffer in Node's realm. */
  readonly newBuffer: (length: number) => Uint8Array;
  /** `--max-http-header-size`, for parsers initialized without a limit. */
  readonly maxHeaderSize: () => number;
  /** CLOCK_MONOTONIC in nanoseconds; only differences matter. */
  readonly nowNs: () => number;
};

export function httpParserBinding(rt: Runtime, native: Native): BindingObject {
  let fastBuffer: FastBufferClass | undefined;
  let defaultMaxHeaderSize: number | undefined;
  return httpParserClasses(native, {
    newBuffer: (length) => {
      fastBuffer ??= Reflect.get(Object(requireBuiltin(rt, "internal/buffer")), "FastBuffer") as
        | FastBufferClass
        | undefined;
      if (fastBuffer === undefined) throw new Error("internal/buffer has no FastBuffer");
      return new fastBuffer(length);
    },
    maxHeaderSize: () => {
      if (defaultMaxHeaderSize === undefined) {
        const getOptionValue: unknown = Reflect.get(Object(requireBuiltin(rt, "internal/options")), "getOptionValue");
        defaultMaxHeaderSize =
          typeof getOptionValue === "function" ? Number(getOptionValue("--max-http-header-size")) : 16384;
      }
      return defaultMaxHeaderSize;
    },
    nowNs: () => rt.host.clock.now() * 1e6
  });
}

/** `internalBinding('http_parser')`'s members over a node-native.wasm instance, which provides its callbacks. */
export function httpParserClasses(native: Native, environment: ParserEnvironment) {
  /** The parser whose execute() is on the stack; the imports only run inside one. */
  let running: Parser | undefined;
  const parserFor = (pointer: number): Parser => {
    if (running === undefined || running.pointer !== pointer)
      throw new Error("http_parser: a callback arrived outside its parser's execute()");
    return running;
  };

  native.provide({
    http_parser: {
      message_begin: (pointer: number) => parserFor(pointer).onMessageBegin(),
      headers: (pointer: number) => parserFor(pointer).onHeaders(),
      headers_complete: (pointer: number) => parserFor(pointer).onHeadersComplete(),
      body: (pointer: number, at: number, length: number) => parserFor(pointer).onBody(at, length),
      message_complete: (pointer: number) => parserFor(pointer).onMessageComplete()
    }
  });
  const { exports: wasm } = native;
  const input = new NativeBuffer(native);
  let inputInUse = false;
  const { nowNs, newBuffer, maxHeaderSize: maxHeaderSizeOption } = environment;
  const bufferOf = (bytes: Uint8Array): Uint8Array => {
    const buffer = newBuffer(bytes.byteLength);
    buffer.set(bytes);
    return buffer;
  };

  /** OneByteString: each byte is one UTF-16 code unit. */
  const latin1 = (pointer: number, length: number): string => {
    if (length === 0) return "";
    const bytes = native.view(pointer, length);
    let text = "";
    for (let at = 0; at < length; at += 8192)
      text += String.fromCharCode.apply(null, bytes.subarray(at, Math.min(at + 8192, length)) as unknown as number[]);
    return text;
  };
  const methodNames = (pointer: number, length: number): string[] => latin1(pointer, length).split("\0").slice(0, -1);
  const methods = methodNames(wasm.hp_methods(), wasm.hp_methods_len());
  const allMethods = methodNames(wasm.hp_all_methods(), wasm.hp_all_methods_len());

  const finalizer = new FinalizationRegistry<number>((pointer) => wasm.hp_destroy(pointer));
  let created = 0;

  class Parser {
    pointer: number;
    /** Creation order, the tiebreak ConnectionsList uses for idle parsers where C++ compares pointers. */
    readonly order = created++;
    lastMessageStart: Nanoseconds = 0;
    headersCompleted = false;
    connections: ConnectionsList | undefined;
    type = 0;
    #table: number;
    #current: Uint8Array | undefined;
    #thrown: { readonly error: unknown } | undefined;
    readonly self: HTTPParserLike;

    constructor(self: HTTPParserLike) {
      this.self = self;
      this.pointer = wasm.hp_create();
      if (this.pointer === 0) throw new RangeError("node-native.wasm could not allocate an HTTP parser");
      this.#table = wasm.hp_table(this.pointer);
      finalizer.register(self, this.pointer, this);
    }

    #view: Uint32Array | undefined;

    /** The table over current memory; a grow replaces memory.buffer, so the view follows it. */
    table(): Uint32Array {
      if (this.#view?.buffer !== wasm.memory.buffer)
        this.#view = new Uint32Array(wasm.memory.buffer, this.#table, TABLE_SLOTS);
      return this.#view;
    }

    #callback(index: number): Callback | undefined {
      const value = this.self[index];
      return typeof value === "function" ? (value as Callback) : undefined;
    }

    /** Runs a JS callback; a throw is kept for execute() to rethrow, as V8 keeps a pending exception. */
    #call(
      callback: Callback,
      args: readonly unknown[]
    ): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
      try {
        // node_http_parser.cc calls back through MakeCallback, in the frame the parser was initialized in.
        const self = this.self as unknown as AsyncWrap;
        return {
          ok: true,
          value: runInFrame(AsyncWrap.frameOf(self), () => callback.apply(this.self, args as unknown[]))
        };
      } catch (error) {
        this.#thrown ??= { error };
        return { ok: false };
      }
    }

    #headers(table: Uint32Array): string[] {
      const count = table[T.COUNT] ?? 0;
      const headers = new Array<string>(count * 2);
      for (let i = 0; i < count; i += 1) {
        const at = T.PAIRS + 4 * i;
        headers[2 * i] = latin1(table[at] ?? 0, table[at + 1] ?? 0);
        headers[2 * i + 1] = latin1(table[at + 2] ?? 0, table[at + 3] ?? 0);
      }
      return headers;
    }

    #url(table: Uint32Array): string {
      return latin1(table[T.URL] ?? 0, table[T.URL + 1] ?? 0);
    }

    #setStatus(status: number): void {
      this.table()[T.JS_STATUS] = status;
    }

    onMessageBegin(): void {
      this.connections?.pop(this);
      this.headersCompleted = false;
      this.lastMessageStart = nowNs();
      this.connections?.push(this, true);
      const callback = this.#callback(kOnMessageBegin);
      if (callback !== undefined) this.#call(callback, []);
    }

    /** Flush(): hands the headers so far to kOnHeaders. */
    onHeaders(): void {
      const callback = this.#callback(kOnHeaders);
      if (callback === undefined) return this.#setStatus(JS_NO_CALLBACK);
      const table = this.table();
      this.#setStatus(this.#call(callback, [this.#headers(table), this.#url(table)]).ok ? JS_CALLED : JS_THREW);
    }

    /** Its result tells llhttp what follows the headers: 0 a body, 1 no body, 2 an upgrade. */
    onHeadersComplete(): number {
      this.headersCompleted = true;
      const callback = this.#callback(kOnHeadersComplete);
      if (callback === undefined) {
        this.#setStatus(JS_NO_CALLBACK);
        return 0;
      }
      let table = this.table();
      let headers: string[] | undefined;
      let url: string | undefined;
      if (table[T.FLUSHED] === 1) {
        const onHeaders = this.#callback(kOnHeaders);
        if (onHeaders !== undefined) this.#call(onHeaders, [this.#headers(table), this.#url(table)]);
      } else {
        headers = this.#headers(table);
        if (this.type === REQUEST) url = this.#url(table);
      }
      table = this.table();
      const request = this.type === REQUEST;
      const result = this.#call(callback, [
        table[T.MAJOR],
        table[T.MINOR],
        headers,
        request ? table[T.METHOD] : undefined,
        url,
        request ? undefined : table[T.STATUS_CODE],
        request ? undefined : latin1(table[T.STATUS] ?? 0, table[T.STATUS + 1] ?? 0),
        table[T.UPGRADE] === 1,
        table[T.KEEP_ALIVE] === 1
      ]);
      if (!result.ok) {
        this.#setStatus(JS_THREW);
        return 0;
      }
      let value: number;
      try {
        value = Number(result.value);
      } catch (error) {
        this.#thrown ??= { error };
        this.#setStatus(JS_THREW);
        return 0;
      }
      this.#setStatus(JS_CALLED);
      return Number.isFinite(value) ? Math.trunc(value) | 0 : 0;
    }

    onBody(at: number, length: number): void {
      const callback = this.#callback(kOnBody);
      if (callback === undefined) return this.#setStatus(JS_CALLED);
      const body = bufferOf(native.view(at, length));
      this.#setStatus(this.#call(callback, [body]).ok ? JS_CALLED : JS_THREW);
    }

    onMessageComplete(): void {
      this.connections?.pop(this);
      this.lastMessageStart = 0;
      this.connections?.push(this, false);
      const callback = this.#callback(kOnMessageComplete);
      if (callback === undefined) return this.#setStatus(JS_CALLED);
      this.#setStatus(this.#call(callback, []).ok ? JS_CALLED : JS_THREW);
    }

    /** Parser::Execute: bytes parsed, a parse error, or undefined after finish(). */
    execute(data: Uint8Array | undefined): number | Error | undefined {
      const length = data?.byteLength ?? 0;
      let pointer = 0;
      let owned = 0;
      if (data !== undefined) {
        // A callback can run another parser's execute(); only the outermost one uses the shared buffer.
        if (inputInUse) {
          owned = native.alloc(Math.max(length, 1));
          pointer = owned;
        } else {
          inputInUse = true;
          pointer = input.reserve(Math.max(length, 1));
        }
        native.view(pointer, length).set(data);
      }
      const outer = running;
      running = this;
      this.#current = data;
      this.#takeThrown();
      // Node 26 TrackHeaderPair reads the parser object's maxHeaderPairs once a request message (a
      // number, else 0); hand native the property as it stands, which it reads at the first pair.
      const maxHeaderPairs: unknown = (this.self as { maxHeaderPairs?: unknown }).maxHeaderPairs;
      wasm.hp_set_max_header_pairs(this.pointer, typeof maxHeaderPairs === "number" ? maxHeaderPairs : 0);
      let errno: number;
      try {
        errno = wasm.hp_execute(this.pointer, pointer, length);
      } finally {
        running = outer;
        this.#current = undefined;
        if (owned !== 0) wasm.nz_free(owned);
        else if (data !== undefined) inputInUse = false;
      }
      const thrown = this.#takeThrown();
      if (thrown !== undefined) throw thrown.error;
      if (errno === GOT_EXCEPTION) throw new Error("http_parser: a callback failed without an exception");
      const table = this.table();
      const nread = table[T.NREAD] ?? 0;
      if (table[T.UPGRADE] !== 1 && errno !== HPE_OK) return this.#parseError(errno, nread);
      return data === undefined ? undefined : nread;
    }

    #takeThrown(): { readonly error: unknown } | undefined {
      const thrown = this.#thrown;
      this.#thrown = undefined;
      return thrown;
    }

    #parseError(errno: number, nread: number): Error {
      const error = new Error("Parse Error") as Error & { bytesParsed?: number; code?: string; reason?: string };
      error.bytesParsed = nread;
      const reason = native.cString(wasm.hp_error_reason(this.pointer));
      if (errno === HPE_USER) {
        const colon = reason.indexOf(":");
        error.code = reason.slice(0, colon);
        error.reason = reason.slice(colon + 1);
      } else {
        error.code = native.cString(wasm.hp_errno_name(errno));
        error.reason = reason;
      }
      return error;
    }

    currentBuffer(): Uint8Array {
      return bufferOf(this.#current ?? new Uint8Array(0));
    }

    destroy(): void {
      finalizer.unregister(this);
      wasm.hp_destroy(this.pointer);
      this.pointer = 0;
    }
  }

  /** Each HTTPParser's state, reachable only from the binding: Node keeps it in the C++ object. */
  const parsers = new WeakMap<object, Parser>();
  const live = (self: object): Parser | undefined => {
    const parser = parsers.get(self);
    return parser !== undefined && parser.pointer !== 0 ? parser : undefined;
  };

  class HTTPParser extends AsyncWrap {
    static readonly REQUEST = REQUEST;
    static readonly RESPONSE = RESPONSE;
    static readonly kOnMessageBegin = kOnMessageBegin;
    static readonly kOnHeaders = kOnHeaders;
    static readonly kOnHeadersComplete = kOnHeadersComplete;
    static readonly kOnBody = kOnBody;
    static readonly kOnMessageComplete = kOnMessageComplete;
    static readonly kOnExecute = kOnExecute;
    static readonly kOnTimeout = kOnTimeout;

    constructor() {
      super();
      parsers.set(this, new Parser(this as unknown as HTTPParserLike));
    }

    initialize(type: unknown, resource: unknown, ...rest: unknown[]): void {
      if (typeof type !== "number" || (type !== REQUEST && type !== RESPONSE))
        throw new TypeError("http_parser: initialize() needs REQUEST or RESPONSE");
      if (typeof resource !== "object" || resource === null)
        throw new TypeError("http_parser: initialize() needs a resource object");
      const parser = live(this);
      if (parser === undefined) return;
      // Parsers are pooled; initialize is AsyncWrap::AsyncReset for the connection that takes one.
      this.asyncReset();
      const [maxHeaderSize, lenient, list] = rest;
      if (rest.length > 0 && typeof maxHeaderSize !== "number")
        throw new TypeError("http_parser: maxHeaderSize must be a number");
      if (rest.length > 1 && (typeof lenient !== "number" || !Number.isInteger(lenient)))
        throw new TypeError("http_parser: lenient flags must be an int32");
      if (list !== undefined && list !== null && !(list instanceof ConnectionsList))
        throw new TypeError("http_parser: the connections list must be a ConnectionsList");
      const headerLimit =
        typeof maxHeaderSize === "number" && maxHeaderSize !== 0 ? maxHeaderSize : maxHeaderSizeOption();
      parser.type = type;
      parser.headersCompleted = false;
      wasm.hp_init(parser.pointer, type, headerLimit, typeof lenient === "number" ? lenient >>> 0 : 0);
      parser.connections = list instanceof ConnectionsList ? list : undefined;
      if (parser.connections !== undefined) {
        // A connection that never sends a byte still counts toward the headers timeout.
        parser.lastMessageStart = nowNs();
        parser.connections.push(parser, true);
      }
    }

    execute(data: unknown): number | Error | undefined {
      if (!ArrayBuffer.isView(data)) throw new TypeError("http_parser: execute() needs an ArrayBufferView");
      return live(this)?.execute(bytesOf(data));
    }

    finish(): Error | undefined {
      const result = live(this)?.execute(undefined);
      return result instanceof Error ? result : undefined;
    }

    pause(): void {
      const parser = live(this);
      if (parser !== undefined) wasm.hp_pause(parser.pointer);
    }

    resume(): void {
      const parser = live(this);
      if (parser !== undefined) wasm.hp_resume(parser.pointer);
    }

    consume(handle: unknown): void {
      if (typeof handle !== "object" || handle === null)
        throw new TypeError("http_parser: consume() needs a stream handle");
    }

    unconsume(): void {}

    getCurrentBuffer(): Uint8Array | undefined {
      return live(this)?.currentBuffer();
    }

    remove(): void {
      const parser = live(this);
      if (parser === undefined) return;
      wasm.hp_remove(parser.pointer);
      parser.connections?.pop(parser);
    }

    /** Node emits the async destroy hook here; this layer runs no async hooks for parsers. */
    free(): void {}

    close(): void {
      const parser = live(this);
      if (parser === undefined) return;
      parser.connections?.pop(parser);
      parser.destroy();
    }
  }
  Object.assign(HTTPParser, LENIENT);

  /** The std::set order of node_http_parser.cc: idle parsers first, then by when their message began. */
  const byStart = (a: Parser, b: Parser): number => {
    if (a.lastMessageStart === 0 && b.lastMessageStart === 0) return a.order - b.order;
    if (a.lastMessageStart === 0) return -1;
    if (b.lastMessageStart === 0) return 1;
    return a.lastMessageStart - b.lastMessageStart;
  };
  const ordered = (set: ReadonlySet<Parser>): Parser[] => [...set].sort(byStart);
  const selfOf = (parser: Parser): object => parser.self;

  class ConnectionsList {
    readonly #all = new Set<Parser>();
    readonly #active = new Set<Parser>();

    push(parser: Parser, active: boolean): void {
      this.#all.add(parser);
      if (active) this.#active.add(parser);
    }

    pop(parser: Parser): void {
      this.#all.delete(parser);
      this.#active.delete(parser);
    }

    all(): object[] {
      return ordered(this.#all).map(selfOf);
    }

    idle(): object[] {
      return ordered(this.#all)
        .filter((parser) => parser.lastMessageStart === 0)
        .map(selfOf);
    }

    active(): object[] {
      return ordered(this.#active).map(selfOf);
    }

    expired(headersTimeout: unknown, requestTimeout: unknown): object[] {
      if (typeof headersTimeout !== "number" || typeof requestTimeout !== "number")
        throw new TypeError("http_parser: expired() needs two numbers");
      let headersNs = (headersTimeout >>> 0) * 1e6;
      let requestNs = (requestTimeout >>> 0) * 1e6;
      if (headersNs === 0 && requestNs === 0) return [];
      if (requestNs > 0 && headersNs > requestNs) [headersNs, requestNs] = [requestNs, headersNs];
      const now = nowNs();
      const headersDeadline = headersNs > 0 && now > headersNs ? now - headersNs : 0;
      const requestDeadline = requestNs > 0 && now > requestNs ? now - requestNs : 0;
      if (headersDeadline === 0 && requestDeadline === 0) return [];
      const expired: object[] = [];
      for (const parser of ordered(this.#active)) {
        const headersLate =
          !parser.headersCompleted && headersDeadline > 0 && parser.lastMessageStart < headersDeadline;
        const requestLate = requestDeadline > 0 && parser.lastMessageStart < requestDeadline;
        if (headersLate || requestLate) {
          expired.push(selfOf(parser));
          this.#active.delete(parser);
        }
      }
      return expired;
    }
  }

  return { HTTPParser, ConnectionsList, methods, allMethods };
}
