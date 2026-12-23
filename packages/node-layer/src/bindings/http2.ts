// internalBinding('http2'): src/node_http2.cc over nghttp2 in node-native.wasm. native/http2.c holds
// the nghttp2 sessions and calls the imports below exactly where node_http2.cc's nghttp2 callbacks
// run; the classes here do what those callbacks and the binding's methods do, in the same order, so
// lib/internal/http2/*.js runs unmodified. A session consumes any stream handle with `onread` and
// `writev` (a TCP socket today, a TLS socket once tls_wrap does TLS), as Http2Session pushes a
// StreamListener on its StreamBase. Nothing here touches node-native.wasm until a session, or a
// method that needs nghttp2, is first used: lib/ loads node:http2 whenever undici loads.
import { runInFrame } from "../async-context.ts";
import { isCallable } from "../builtins.ts";
import { HTTP2_CONSTANTS, HTTP2_ERROR_NAMES, HTTP2_HIDDEN_CONSTANTS } from "../generated/node-data.ts";
import { NativeBuffer } from "../native.ts";
import type { Native } from "../native.ts";
import type { BindingObject } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import { requireBuiltin } from "../runtime.ts";
import { AsyncWrap, asResource } from "./async-wrap.ts";
import { performanceEntries } from "./core.ts";
import { bytesOf, encodeString, encodingNamed } from "./buffer.ts";
import { IS_CLOSING, STREAM_STATE, UV_EOF, completionOf, jsWrite, streamContext } from "./stream-handle.ts";
import type { StreamRequest } from "./stream-handle.ts";
import { PIPE_SINK } from "./stream-pipe.ts";
import type { PipeSink } from "./stream-pipe.ts";

const UV_EPIPE = -32;
const UV_ECANCELED = -125;

/** nghttp2.h values the binding itself uses. */
const NG = {
  ERR_PROTO: -505,
  ERR_DEFERRED: -508,
  ERR_STREAM_CLOSED: -510,
  ERR_STREAM_CLOSING: -511,
  ERR_TEMPORAL_CALLBACK_FAILURE: -521,
  ERR_FRAME_SIZE_ERROR: -522,
  ERR_HEADER_COMP: -523,
  ERR_FLOW_CONTROL: -524,
  ERR_PAUSE: -526,
  ERR_SESSION_CLOSING: -530,
  ERR_HTTP_HEADER: -531,
  ERR_HTTP_MESSAGING: -532,
  ERR_REFUSED_STREAM: -533,
  ERR_FATAL: -900,
  ERR_CALLBACK_FAILURE: -902,
  DATA: 0,
  HEADERS: 1,
  PRIORITY: 2,
  SETTINGS: 4,
  PUSH_PROMISE: 5,
  PING: 6,
  GOAWAY: 7,
  ALTSVC: 10,
  ORIGIN: 12,
  FLAG_END_STREAM: 1,
  FLAG_ACK: 1,
  NV_FLAG_NO_INDEX: 1,
  HCAT_HEADERS: 3,
  DATA_FLAG_EOF: 1,
  DATA_FLAG_NO_END_STREAM: 2,
  DATA_FLAG_NO_COPY: 4,
  NO_ERROR: 0,
  PROTOCOL_ERROR: 1,
  INTERNAL_ERROR: 2,
  FLOW_CONTROL_ERROR: 3,
  STREAM_CLOSED: 5,
  FRAME_SIZE_ERROR: 6,
  REFUSED_STREAM: 7,
  CANCEL: 8,
  COMPRESSION_ERROR: 9,
  ENHANCE_YOUR_CALM: 11,
  SETTINGS_MAX_CONCURRENT_STREAMS: 3,
  SETTINGS_MAX_HEADER_LIST_SIZE: 6
} as const;

/** src/node_http2.h. */
const STREAM_OPTION_EMPTY_PAYLOAD = 1;
const STREAM_OPTION_GET_TRAILERS = 2;
const DEFAULT_MAX_PINGS = 10;
const DEFAULT_MAX_SETTINGS = 10;
const DEFAULT_MAX_SESSION_MEMORY = 10_000_000;
const DEFAULT_MAX_HEADER_LIST_PAIRS = 128;
const MAX_MAX_HEADER_LIST_SIZE = 16777215;
const MAX_ADDITIONAL_SETTINGS = 10;
const NGHTTP2_SESSION_SERVER = 0;

/** node_http2_state.h: Http2SettingsIndex, and Http2OptionsIndex for what the JS side applies. */
const IDX_SETTINGS_COUNT = 7;
const IDX_OPTIONS = {
  MAX_HEADER_LIST_PAIRS: 5,
  MAX_OUTSTANDING_PINGS: 6,
  MAX_OUTSTANDING_SETTINGS: 7,
  MAX_SESSION_MEMORY: 8,
  CONNECTION_WINDOW_SIZE: 13,
  FLAGS: 14
} as const;
/** http2.c's Http2OptionsIndex predates Node 26's CONNECTION_WINDOW_SIZE: its FLAGS is index 13. */
const NATIVE_IDX_OPTIONS_FLAGS = 13;
/** node_http2.h kDefaultConnectionWindowSize. */
const DEFAULT_CONNECTION_WINDOW_SIZE = 65535;
/** HTTP2_SETTINGS(V): the order SETTINGS entries go on the wire, as [settings index, nghttp2 settings id]. */
const SETTINGS_ORDER: readonly (readonly [number, number])[] = [
  [0, 1], // HEADER_TABLE_SIZE
  [1, 2], // ENABLE_PUSH
  [4, 3], // MAX_CONCURRENT_STREAMS
  [2, 4], // INITIAL_WINDOW_SIZE
  [3, 5], // MAX_FRAME_SIZE
  [5, 6], // MAX_HEADER_LIST_SIZE
  [6, 8] // ENABLE_CONNECT_PROTOCOL
];
/** DEFAULT_SETTINGS_* by settings index. */
const DEFAULT_SETTINGS = [4096, 1, 65535, 16384, 0xffffffff, 65535, 0];

/** SessionJSFields: three u8 fields, then two u32 fields with their defaults. */
const FIELDS = {
  kBitfield: 0,
  kSessionPriorityListenerCount: 1,
  kSessionFrameErrorListenerCount: 2,
  kSessionMaxInvalidFrames: 4,
  kSessionMaxRejectedStreams: 8,
  kSessionUint8FieldCount: 12
} as const;
const BITS = {
  kSessionHasRemoteSettingsListeners: 0,
  kSessionRemoteSettingsIsUpToDate: 1,
  kSessionHasPingListeners: 2,
  kSessionHasAltsvcListeners: 3
} as const;

/** native/http2.c's frame table slots. */
const F = { TYPE: 0, FLAGS: 1, ID: 2, LENGTH: 3, A: 4, B: 5, C: 6, D: 7, SEND: 8 } as const;

/** What node_http2.cc counts against maxSessionMemory for its own objects, as sizeof() on a 64-bit build would. */
const STREAM_SIZE = 576;
const PING_SIZE = 96;
const SETTINGS_SIZE = 192;
const SESSION_SIZE = 1024;
/** kHttp2SessionDataChunkOverhead: what node_http2.h charges for each DATA chunk's Buffer view on top of its bytes. */
const DATA_CHUNK_OVERHEAD = 128;

type Exports = Native["exports"] & Readonly<Record<string, (...args: number[]) => number>>;

/** The functions lib/ registers with setCallbackFunctions, in its order. */
type JsCallbacks = {
  readonly error: Function;
  readonly priority: Function;
  readonly settings: Function;
  readonly ping: Function;
  readonly headers: Function;
  readonly frameError: Function;
  readonly goawayData: Function;
  readonly altsvc: Function;
  readonly origin: Function;
  readonly streamTrailers: Function;
  readonly streamClose: Function;
};

/** NgHttp2StreamWrite: bytes on their way out, and the request to complete once they are on the socket. */
type Outgoing = {
  readonly bytes: Uint8Array;
  readonly request: StreamRequest | undefined;
  readonly stream: Http2StreamLike | undefined;
};
type Http2StreamLike = AsyncWrap & { readonly id: () => number };

/** A stream handle lib/ hands to consume(): a TCP socket, a pipe, or a TLS socket. */
type ConsumedStream = AsyncWrap & {
  onread: unknown;
  readStart(): number;
  readStop(): number;
  writev(request: StreamRequest, chunks: readonly unknown[], allBuffers: boolean): number;
};

/** TranslateNghttp2ErrorCode. */
function translateError(code: number): number {
  switch (code) {
    case NG.ERR_STREAM_CLOSED:
      return NG.STREAM_CLOSED;
    case NG.ERR_HEADER_COMP:
      return NG.COMPRESSION_ERROR;
    case NG.ERR_FRAME_SIZE_ERROR:
      return NG.FRAME_SIZE_ERROR;
    case NG.ERR_FLOW_CONTROL:
      return NG.FLOW_CONTROL_ERROR;
    case NG.ERR_REFUSED_STREAM:
      return NG.REFUSED_STREAM;
    case NG.ERR_PROTO:
    case NG.ERR_HTTP_HEADER:
    case NG.ERR_HTTP_MESSAGING:
      return NG.PROTOCOL_ERROR;
    default:
      return NG.INTERNAL_ERROR;
  }
}

/** A V8 OneByteString of `length` bytes. */
function latin1(bytes: Uint8Array): string {
  let text = "";
  for (let at = 0; at < bytes.byteLength; at += 8192)
    text += String.fromCharCode.apply(
      null,
      bytes.subarray(at, Math.min(at + 8192, bytes.byteLength)) as unknown as number[]
    );
  return text;
}

/** Latin-1 bytes of a JS string, as String::WriteOneByte writes them. */
function latin1Bytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i) & 0xff;
  return bytes;
}

/** The [string, count] pair lib/ builds with buildNgHeaderString. */
function headerBlock(value: unknown): { readonly bytes: Uint8Array; readonly count: number } {
  const list = Array.isArray(value) ? value : [];
  const text = typeof list[0] === "string" ? list[0] : "";
  const count = typeof list[1] === "number" ? list[1] >>> 0 : 0;
  // A NUL after the block keeps strlen() inside it however malformed the block is.
  const bytes = new Uint8Array(text.length + 1);
  bytes.set(latin1Bytes(text));
  return { bytes, count };
}

export function http2Binding(rt: Runtime, nativeOf: () => Native): BindingObject {
  const { loop } = rt;
  const { state: streamBaseState } = streamContext(rt);
  let lazy: { native: Native; wasm: Exports; scratch: NativeBuffer } | undefined;
  const sessions = new Map<number, Http2Session>();
  const finalizer = new FinalizationRegistry<number>((pointer) => {
    if (sessions.delete(pointer)) lazy?.wasm["h2_delete"]?.(pointer);
  });

  /** node-native.wasm, made on first use, with this binding's imports. */
  const nativeHere = (): { native: Native; wasm: Exports; scratch: NativeBuffer } => {
    if (lazy !== undefined) return lazy;
    const native = nativeOf();
    const of = (pointer: number): Http2Session => {
      const session = sessions.get(pointer);
      if (session === undefined) throw new Error("http2: nghttp2 called back for a session that is gone");
      return session;
    };
    native.provide({
      http2: {
        begin_headers: (h: number, id: number, category: number) => of(h).onBeginHeaders(id, category),
        header: (
          h: number,
          id: number,
          name: number,
          nameLength: number,
          value: number,
          valueLength: number,
          flags: number
        ) => of(h).onHeader(id, name, nameLength, value, valueLength, flags),
        frame_recv: (h: number) => of(h).onFrameReceive(),
        invalid_frame: (h: number, code: number) => of(h).onInvalidFrame(code),
        stream_close: (h: number, id: number, code: number) => of(h).onStreamClose(id, code >>> 0),
        data_chunk: (h: number, id: number, data: number, length: number) => of(h).onDataChunk(id, data, length),
        frame_not_send: (h: number, streamId: number, frameId: number, type: number, code: number) =>
          of(h).onFrameNotSent(streamId, frameId, type, code),
        goaway_sent: (h: number) => of(h).onGoawaySent(),
        error: (h: number, code: number) => of(h).onNghttpError(code),
        send_data: (h: number, id: number, framehd: number, length: number, padding: number) =>
          of(h).onSendData(id, framehd, length, padding),
        read_data: (h: number, id: number, length: number, flags: number) => of(h).onReadData(id, length, flags)
      }
    });
    lazy = { native, wasm: native.exports as Exports, scratch: new NativeBuffer(native) };
    return lazy;
  };
  const wasmCall = (name: string, ...args: number[]): number => {
    const fn = nativeHere().wasm[name];
    if (fn === undefined) throw new Error(`node-native.wasm has no ${name}`);
    return fn(...args);
  };
  const view = (pointer: number, length: number): Uint8Array => nativeHere().native.view(pointer, length);

  let fastBuffer: (new (length: number) => Uint8Array) | undefined;
  /** Buffer::Copy: a Node Buffer the guest can hold. */
  const bufferCopy = (bytes: Uint8Array): Uint8Array => {
    fastBuffer ??= Reflect.get(Object(requireBuiltin(rt, "internal/buffer")), "FastBuffer") as typeof fastBuffer;
    if (fastBuffer === undefined) throw new Error("internal/buffer has no FastBuffer");
    const buffer = new fastBuffer(bytes.byteLength);
    buffer.set(bytes);
    return buffer;
  };
  /** uv_hrtime in nanoseconds. */
  const hrtime = (): bigint => BigInt(Math.round(rt.host.clock.now() * 1e6));
  /**
   * EmitStatistics: a PerformanceEntry of type http2, reported on the next turn if anything observes
   * http2 entries. `start` is a host clock time in milliseconds.
   */
  const emitStatistics = (name: string, start: number, details: () => Record<string, unknown>): void => {
    const perf = performanceEntries(rt);
    if (perf === undefined || !perf.observed("HTTP2")) return;
    const duration = rt.host.clock.now() - start;
    const detail = details();
    setImmediate(() => {
      if (perf.observed("HTTP2")) perf.notify(name, "http2", start, duration, detail);
    });
  };

  const sessionState = new Float64Array(9);
  const streamState = new Float64Array(6);
  const settingsBuffer = new Uint32Array(IDX_SETTINGS_COUNT + 1 + 1 + 2 * MAX_ADDITIONAL_SETTINGS);
  const optionsBuffer = new Uint32Array(IDX_OPTIONS.FLAGS + 1);
  const streamStats = new Float64Array(6);
  const sessionStats = new Float64Array(9);
  let js: JsCallbacks | undefined;
  const callbacks = (): JsCallbacks => {
    if (js === undefined) throw new Error("http2: setCallbackFunctions() was not called");
    return js;
  };

  /*
   * MakeCallback from native code. Node drains the nextTick queue after a callback only when no
   * other callback scope is open: when a JS call into the binding (or the write immediate's
   * InternalCallbackScope) is on the stack, a callback runs in its resource's frame and an exception
   * waits for the outer scope, as V8 keeps it pending until the native method returns.
   */
  let depth = 0;
  let pending: { readonly error: unknown } | undefined;
  const THREW: unique symbol = Symbol("threw");
  const makeCallback = (resource: AsyncWrap, fn: () => unknown): unknown => {
    if (depth === 0) {
      let result: unknown = THREW;
      loop.callback(resource, () => {
        result = fn();
      });
      return result;
    }
    try {
      return runInFrame(AsyncWrap.frameOf(resource), fn);
    } catch (error) {
      pending ??= { error };
      return THREW;
    }
  };
  /** A binding method lib/ calls, or an InternalCallbackScope the binding opens. */
  const scope = <T>(fn: () => T): T => {
    depth += 1;
    let result: T;
    try {
      result = fn();
    } finally {
      depth -= 1;
    }
    if (depth === 0 && pending !== undefined) {
      const { error } = pending;
      pending = undefined;
      throw error;
    }
    return result;
  };
  /** A native immediate: runs as its own loop task, outside any callback scope. */
  const setImmediate = (task: () => void): void => loop.post(task);

  /** WriteWrap::Done: the request's oncomplete with (status, stream handle, undefined). */
  const writeDone = (request: StreamRequest, status: number, handle: AsyncWrap): void => {
    const oncomplete = completionOf(request, status);
    if (oncomplete !== undefined)
      makeCallback(asResource(request) ?? handle, () =>
        Reflect.apply(oncomplete, request, [status, handle, undefined])
      );
  };

  /** The request a session's own socket writes complete through. */
  class SessionWriteWrap extends AsyncWrap {
    oncomplete: unknown;
    handle: unknown = undefined;
    error: unknown = undefined;
    constructor(oncomplete: (status: number) => void) {
      super();
      this.oncomplete = oncomplete;
    }
  }

  /** Http2Ping: the callback lib/ passed, run when the PING is acknowledged or the session closes. */
  class Http2Ping extends AsyncWrap {
    readonly #callback: Function;
    readonly #start = hrtime();
    #session: Http2Session | undefined;

    constructor(session: Http2Session, callback: Function) {
      super();
      this.#session = session;
      this.#callback = callback;
    }

    payload(): Uint8Array {
      const bytes = new Uint8Array(8);
      new DataView(bytes.buffer).setBigUint64(0, this.#start, true);
      return bytes;
    }

    detach(): void {
      this.#session = undefined;
    }

    done(ack: boolean, payload?: Uint8Array): void {
      const duration = hrtime() - this.#start;
      this.#session?.setPingRtt(Number(duration));
      const buffer = payload === undefined ? undefined : bufferCopy(payload);
      const callback = this.#callback;
      makeCallback(this, () => Reflect.apply(callback, this, [ack, Number(duration) / 1e6, buffer]));
    }
  }

  /** Http2Settings: a SETTINGS frame waiting for its acknowledgement, from settingsBuffer. */
  class Http2Settings extends AsyncWrap {
    readonly #callback: Function;
    readonly entries: readonly (readonly [number, number])[];

    constructor(callback: Function) {
      super();
      this.#callback = callback;
      this.entries = settingsEntries();
    }

    done(ack: boolean): void {
      // Node starts these at 0, so the duration is uv_hrtime() itself.
      const duration = Number(hrtime()) / 1e6;
      const callback = this.#callback;
      makeCallback(this, () => Reflect.apply(callback, this, [ack, duration]));
    }
  }

  /** Http2Settings::Init: the settings lib/ flagged, then its additional ones. */
  function settingsEntries(): [number, number][] {
    const flags = settingsBuffer[IDX_SETTINGS_COUNT] ?? 0;
    const entries: [number, number][] = [];
    for (const [index, id] of SETTINGS_ORDER) if (flags & (1 << index)) entries.push([id, settingsBuffer[index] ?? 0]);
    const extra = settingsBuffer[IDX_SETTINGS_COUNT + 1] ?? 0;
    for (let i = 0; i < extra; i += 1) {
      const at = IDX_SETTINGS_COUNT + 2 + i * 2;
      entries.push([settingsBuffer[at] ?? 0, settingsBuffer[at + 1] ?? 0]);
    }
    return entries;
  }

  /** nghttp2_settings_entry[] in wasm memory, with `extra` bytes free after them. */
  function settingsInWasm(entries: readonly (readonly [number, number])[], extra = 0): number {
    const { native, scratch } = nativeHere();
    const pointer = scratch.reserve(Math.max(8, entries.length * 8 + extra));
    const data = new DataView(native.exports.memory.buffer);
    entries.forEach(([id, value], i) => {
      data.setInt32(pointer + i * 8, id, true);
      data.setUint32(pointer + i * 8 + 4, value, true);
    });
    return pointer;
  }

  const CREATE: unique symbol = Symbol("Http2Stream");

  type CustomSettings = { id: number; value: number }[];

  class Http2Session extends AsyncWrap {
    readonly fields = new Uint8Array(FIELDS.kSessionUint8FieldCount);
    ondone: unknown = undefined;
    ongracefulclosecomplete: unknown = undefined;
    chunksSentSinceLastWrite: unknown = undefined;
    #h = 0;
    readonly #type: number;
    readonly #input: NativeBuffer;
    readonly #streams = new Map<number, Http2Stream>();
    readonly #pings: Http2Ping[] = [];
    readonly #settings: Http2Settings[] = [];
    readonly #localCustom: CustomSettings = [];
    readonly #remoteCustom: CustomSettings = [];
    #socket: ConsumedStream | undefined;
    #previousOnread: unknown = undefined;
    #inScope = false;
    #writeScheduled = false;
    #closing = false;
    #destroyed = false;
    #sending = false;
    #writeInProgress = false;
    #readingStopped = false;
    #gracefulClose = false;
    #goawayInitiated = false;
    #internalGoawaySent = false;
    /** is_receiving(): inside nghttp2_session_mem_recv. */
    #receiving = false;
    /** set_close_pending(): a Close() made while receiving, finished once mem_recv returns. */
    #pendingClose: { readonly code: number; readonly socketClosed: boolean } | undefined;
    #customRecvError: string | undefined;
    #outgoing: Outgoing[] = [];
    #outgoingLength = 0;
    #pendingRst: number[] = [];
    #invalidFrames = 0;
    #rejectedStreams = 0;
    #chunksSent = 0;
    #memory = 0;
    /** inbound_queued_data_memory_: DATA handed to JS that the application has not consumed yet. */
    #inboundQueued = 0;
    readonly #maxSessionMemory: number;
    readonly #maxHeaderPairs: number;
    readonly #maxPings: number;
    readonly #maxSettings: number;
    readonly stats = {
      start: rt.host.clock.now(),
      frameCount: 0,
      dataSent: 0,
      dataReceived: 0,
      streamCount: 0,
      pingRtt: 0,
      maxConcurrentStreams: 0,
      streamAverageDuration: 0
    };

    constructor(type: unknown) {
      super();
      this.#type = Number(type) | 0;
      const flags = optionsBuffer[IDX_OPTIONS.FLAGS] ?? 0;
      const option = (index: number, fallback: number): number =>
        flags & (1 << index) ? (optionsBuffer[index] ?? fallback) : fallback;
      this.#maxSessionMemory =
        flags & (1 << IDX_OPTIONS.MAX_SESSION_MEMORY)
          ? (optionsBuffer[IDX_OPTIONS.MAX_SESSION_MEMORY] ?? 0) * 1_000_000
          : DEFAULT_MAX_SESSION_MEMORY;
      const pairs = option(IDX_OPTIONS.MAX_HEADER_LIST_PAIRS, DEFAULT_MAX_HEADER_LIST_PAIRS);
      this.#maxHeaderPairs = Math.max(pairs, this.#type === NGHTTP2_SESSION_SERVER ? 4 : 1);
      this.#maxPings = option(IDX_OPTIONS.MAX_OUTSTANDING_PINGS, DEFAULT_MAX_PINGS);
      this.#maxSettings = option(IDX_OPTIONS.MAX_OUTSTANDING_SETTINGS, DEFAULT_MAX_SETTINGS);
      const fields = new DataView(this.fields.buffer);
      fields.setUint32(FIELDS.kSessionMaxInvalidFrames, 1000, true);
      fields.setUint32(FIELDS.kSessionMaxRejectedStreams, 100, true);
      // FetchAllowedRemoteCustomSettings: bit 16 marks a setting the peer has not sent yet.
      const extra = settingsBuffer[IDX_SETTINGS_COUNT + 1] ?? 0;
      for (let i = 0; i < extra; i += 1)
        this.#remoteCustom.push({
          id: ((settingsBuffer[IDX_SETTINGS_COUNT + 2 + i * 2] ?? 0) & 0xffff) | (1 << 16),
          value: 0
        });
      const { native } = nativeHere();
      const options = native.alloc((NATIVE_IDX_OPTIONS_FLAGS + 1) * 4);
      const nativeOptions = new Uint32Array(native.exports.memory.buffer, options, NATIVE_IDX_OPTIONS_FLAGS + 1);
      nativeOptions.set(optionsBuffer.subarray(0, NATIVE_IDX_OPTIONS_FLAGS));
      nativeOptions[NATIVE_IDX_OPTIONS_FLAGS] = flags & ~(1 << IDX_OPTIONS.CONNECTION_WINDOW_SIZE);
      this.#h = wasmCall("h2_new", this.#type, options);
      native.exports.nz_free(options);
      if (this.#h === 0) throw new RangeError("node-native.wasm could not create an HTTP/2 session");
      // Node 26's Http2Session constructor: the connection's local window is set before anything is
      // advertised, from options.connectionWindowSize or 65535, as nghttp2_session_set_local_window_size.
      wasmCall(
        "h2_set_local_window_size",
        this.#h,
        option(IDX_OPTIONS.CONNECTION_WINDOW_SIZE, DEFAULT_CONNECTION_WINDOW_SIZE) | 0
      );
      this.#input = new NativeBuffer(native);
      sessions.set(this.#h, this);
      finalizer.register(this, this.#h, this);
    }

    get pointer(): number {
      return this.#h;
    }

    get type(): number {
      return this.#type;
    }

    /** is_receiving(): Node 26 defers stream cleanup and RST_STREAM sends made inside mem_recv. */
    get receiving(): boolean {
      return this.#receiving;
    }

    get inScope(): boolean {
      return this.#inScope;
    }

    get maxHeaderPairs(): number {
      return this.#maxHeaderPairs;
    }

    setPingRtt(ns: number): void {
      this.stats.pingRtt = ns;
    }

    #field32(offset: number): number {
      return new DataView(this.fields.buffer).getUint32(offset, true);
    }

    #bit(bit: number): boolean {
      return ((this.fields[FIELDS.kBitfield] ?? 0) & (1 << bit)) !== 0;
    }

    /** current_session_memory(): what the session holds, including nghttp2's own allocations. */
    #currentMemory(): number {
      return this.#memory + SESSION_SIZE + (this.#h === 0 ? 0 : wasmCall("h2_memory", this.#h)) + this.#outgoingLength;
    }

    hasMemoryFor(amount: number): boolean {
      return this.#currentMemory() + amount <= this.#maxSessionMemory;
    }

    addMemory(amount: number): void {
      this.#memory += amount;
    }

    /** OnDataChunkReceived's charge: DATA held in JS counts against maxSessionMemory until consumed. */
    chargeInbound(amount: number): void {
      this.#memory += amount;
      this.#inboundQueued += amount;
    }

    /** DecrementCurrentSessionMemory + DecrementInboundQueuedDataMemory, then MaybeStartReading. */
    releaseInbound(amount: number): void {
      if (amount === 0) return;
      this.#memory -= amount;
      this.#inboundQueued -= amount;
      this.#maybeStartReading();
    }

    /** Http2Scope: a write is scheduled when the outermost scope ends, if nghttp2 has anything to send. */
    h2scope<T>(fn: () => T): T {
      if (this.#inScope || this.#writeScheduled) return fn();
      this.#inScope = true;
      try {
        return fn();
      } finally {
        this.#inScope = false;
        if (!this.#writeScheduled) this.#maybeScheduleWrite();
      }
    }

    isDestroyed(): boolean {
      return this.#destroyed || this.#h === 0;
    }

    find(id: number): Http2Stream | undefined {
      return this.#streams.get(id);
    }

    hasPendingRst(id: number): boolean {
      return this.#pendingRst.includes(id);
    }

    removePendingRst(id: number): void {
      this.#pendingRst = this.#pendingRst.filter((pending) => pending !== id);
    }

    addPendingRst(id: number): void {
      this.#pendingRst.push(id);
    }

    addStream(stream: Http2Stream): void {
      this.stats.streamCount += 1;
      this.#streams.set(stream.id(), stream);
      this.stats.maxConcurrentStreams = Math.max(this.stats.maxConcurrentStreams, this.#streams.size);
      this.#memory += STREAM_SIZE;
    }

    removeStream(id: number): Http2Stream | undefined {
      const stream = this.#streams.get(id);
      if (stream !== undefined) {
        this.#streams.delete(id);
        this.#memory -= STREAM_SIZE;
        // Node 26 RemoveStream: the stream's unconsumed inbound DATA is released, which may let reading resume.
        const inbound = stream.dropInbound();
        this.#memory -= inbound;
        this.#inboundQueued -= inbound;
        this.#maybeStartReading();
      }
      return stream;
    }

    hasWritesOnSocketFor(stream: Http2Stream): boolean {
      return this.#outgoing.some((write) => write.request !== undefined && write.stream === stream);
    }

    /** Calls `fn` with this session's nghttp2 pointer, or returns `otherwise` once it has been freed. */
    with<T>(otherwise: T, fn: (h: number) => T): T {
      return this.#h === 0 ? otherwise : fn(this.#h);
    }

    // ---- methods lib/ calls

    consume(handle: unknown): void {
      scope(() => {
        if (typeof handle !== "object" || handle === null || !isCallable(Reflect.get(handle, "writev")))
          throw new TypeError("http2: consume() needs a stream handle");
        const socket = handle as ConsumedStream;
        this.#socket = socket;
        this.#previousOnread = socket.onread;
        const session = this;
        socket.onread = function (this: ConsumedStream, buffer: unknown): void {
          session.#onSocketRead(this, buffer);
        };
      });
    }

    receive(data: unknown): void {
      scope(() => {
        if (!ArrayBuffer.isView(data)) throw new TypeError("http2: receive() needs a buffer");
        this.#onStreamRead(bytesOf(data).slice());
      });
    }

    destroy(code: unknown, socketClosed: unknown): void {
      scope(() => this.close(Number(code) >>> 0, socketClosed === true));
    }

    goaway(code: unknown, lastStreamId: unknown, opaque: unknown): void {
      scope(() => {
        if (this.isDestroyed()) return;
        this.#goawayInitiated = true;
        this.h2scope(() => {
          const data = ArrayBuffer.isView(opaque) ? bytesOf(opaque) : new Uint8Array(0);
          const { native, scratch } = nativeHere();
          const pointer = native.copyIn(scratch, data.byteLength === 0 ? new Uint8Array(1) : data);
          wasmCall("h2_submit_goaway", this.#h, Number(code) >>> 0, Number(lastStreamId) | 0, pointer, data.byteLength);
        });
      });
    }

    hasPendingData(): boolean {
      return this.with(false, (h) => wasmCall("h2_want_write", h) !== 0 || wasmCall("h2_want_read", h) !== 0);
    }

    settings(callback: unknown): boolean {
      return scope(() => {
        if (!isCallable(callback)) throw new TypeError("http2: settings() needs a callback");
        const settings = new Http2Settings(callback);
        if (this.#settings.length === this.#maxSettings) {
          settings.done(false);
          return false;
        }
        this.#memory += SETTINGS_SIZE;
        this.h2scope(() => {
          this.#updateLocalCustomSettings(settings.entries);
          this.with(0, (h) =>
            wasmCall("h2_submit_settings", h, settingsInWasm(settings.entries), settings.entries.length)
          );
        });
        this.#settings.push(settings);
        return true;
      });
    }

    ping(payload: unknown, callback: unknown): boolean {
      return scope(() => {
        if (!isCallable(callback)) throw new TypeError("http2: ping() needs a callback");
        const ping = new Http2Ping(this, callback);
        if (this.#pings.length === this.#maxPings) {
          ping.done(false);
          return false;
        }
        this.#memory += PING_SIZE;
        const bytes = ArrayBuffer.isView(payload) ? bytesOf(payload) : ping.payload();
        this.h2scope(() => {
          const { native, scratch } = nativeHere();
          this.with(0, (h) => wasmCall("h2_submit_ping", h, native.copyIn(scratch, bytes.subarray(0, 8))));
        });
        this.#pings.push(ping);
        return true;
      });
    }

    request(headers: unknown, options: unknown, parent: unknown, weight: unknown, exclusive: unknown): unknown {
      return scope(() => {
        const flags = Number(options) | 0;
        const block = headerBlock(headers);
        let stream: Http2Stream | undefined;
        const ret = this.h2scope(() => {
          const { native, scratch } = nativeHere();
          const pointer = native.copyIn(scratch, block.bytes);
          const id = this.with(NG.ERR_SESSION_CLOSING, (h) =>
            wasmCall(
              "h2_submit_request",
              h,
              Number(parent) | 0,
              Number(weight) | 0,
              exclusive === true ? 1 : 0,
              pointer,
              block.bytes.byteLength - 1,
              block.count,
              flags & STREAM_OPTION_EMPTY_PAYLOAD ? 1 : 0
            )
          );
          if (id > 0) stream = Http2Stream.create(this, id, NG.HCAT_HEADERS, flags);
          return id;
        });
        return ret <= 0 || stream === undefined ? ret : stream;
      });
    }

    setNextStreamID(id: unknown): boolean {
      return scope(() => this.with(false, (h) => wasmCall("h2_set_next_stream_id", h, Number(id) | 0) >= 0));
    }

    setLocalWindowSize(size: unknown): number {
      return scope(() =>
        this.with(0, (h) => this.h2scope(() => wasmCall("h2_set_local_window_size", h, Number(size) | 0)))
      );
    }

    updateChunksSent(): number {
      this.chunksSentSinceLastWrite = this.#chunksSent;
      return this.#chunksSent;
    }

    refreshState(): void {
      this.with(undefined, (h) => {
        const { native, scratch } = nativeHere();
        const pointer = scratch.reserve(8 * 9);
        wasmCall("h2_session_state", h, pointer);
        sessionState.set(new Float64Array(native.exports.memory.buffer, pointer, 9));
      });
    }

    localSettings(): void {
      this.#refreshSettings(true);
    }

    remoteSettings(): void {
      this.#refreshSettings(false);
    }

    setGracefulClose(): void {
      this.#gracefulClose = true;
    }

    origin(origins: unknown, count: unknown): void {
      scope(() =>
        this.h2scope(() => {
          const text = typeof origins === "string" ? origins : "";
          const bytes = new Uint8Array(text.length + 1);
          bytes.set(latin1Bytes(text));
          const { native, scratch } = nativeHere();
          this.with(0, (h) =>
            wasmCall("h2_submit_origin", h, native.copyIn(scratch, bytes), text.length, Number(count) >>> 0)
          );
        })
      );
    }

    altsvc(id: unknown, origin: unknown, value: unknown): void {
      scope(() =>
        this.h2scope(() => {
          const o = latin1Bytes(String(origin));
          const v = latin1Bytes(String(value));
          const both = new Uint8Array(o.byteLength + v.byteLength + 1);
          both.set(o);
          both.set(v, o.byteLength);
          const { native, scratch } = nativeHere();
          const pointer = native.copyIn(scratch, both);
          this.with(0, (h) =>
            wasmCall("h2_submit_altsvc", h, Number(id) | 0, pointer, o.byteLength, pointer + o.byteLength, v.byteLength)
          );
        })
      );
    }

    // ---- the session's own state, as node_http2.cc keeps it

    /** Http2Settings::Update: the current values, then the additional settings this side tracks. */
    #refreshSettings(local: boolean): void {
      this.with(undefined, (h) => {
        for (const [index, id] of SETTINGS_ORDER)
          settingsBuffer[index] = wasmCall(local ? "h2_local_setting" : "h2_remote_setting", h, id) >>> 0;
      });
      const custom = local ? this.#localCustom : this.#remoteCustom;
      let count = 0;
      for (const entry of custom.slice(0, MAX_ADDITIONAL_SETTINGS)) {
        if (entry.id & ~0xffff) continue;
        const id = entry.id & 0xffff;
        let j = 0;
        for (; j < count; j += 1) {
          if (((settingsBuffer[IDX_SETTINGS_COUNT + 1 + j * 2 + 1] ?? 0) & 0xffff) === id) {
            settingsBuffer[IDX_SETTINGS_COUNT + 1 + j * 2 + 1] = id;
            settingsBuffer[IDX_SETTINGS_COUNT + 1 + j * 2 + 2] = entry.value;
            break;
          }
        }
        if (j === count && count < MAX_ADDITIONAL_SETTINGS) {
          settingsBuffer[IDX_SETTINGS_COUNT + 1 + count * 2 + 1] = id;
          settingsBuffer[IDX_SETTINGS_COUNT + 1 + count * 2 + 2] = entry.value;
          count += 1;
        }
      }
      settingsBuffer[IDX_SETTINGS_COUNT + 1] = count;
    }

    #updateLocalCustomSettings(entries: readonly (readonly [number, number])[]): void {
      for (const [id, value] of entries) {
        if (id < IDX_SETTINGS_COUNT) continue;
        const known = this.#localCustom.find((entry) => entry.id === id);
        if (known !== undefined) known.value = value;
        else if (this.#localCustom.length < MAX_ADDITIONAL_SETTINGS) this.#localCustom.push({ id, value });
      }
    }

    /** Http2Session::Close: Node 26 does not flush GOAWAY from inside mem_recv's callbacks. */
    close(code: number, socketClosed: boolean): void {
      if (this.#closing) return;
      this.#closing = true;
      if (this.#receiving) {
        this.#pendingClose = { code, socketClosed };
        return;
      }
      this.#finishClose(code, socketClosed);
    }

    /** Http2Session::FinishClose. */
    #finishClose(code: number, socketClosed: boolean): void {
      const socket = this.#socket;
      if (socket !== undefined) {
        this.#readingStopped = true;
        socket.readStop();
      }
      if (!socketClosed) {
        this.with(0, (h) => wasmCall("h2_terminate", h, code));
        this.sendPendingData();
      } else if (socket !== undefined) {
        // RemoveStreamListener: the socket's own JS sees whatever it reads from now on.
        socket.onread = this.#previousOnread;
        this.#socket = undefined;
      }
      this.#destroyed = true;
      if (!this.#writeInProgress || this.#socket === undefined) {
        this.#callOwn("ondone");
        if (this.#socket !== undefined) {
          this.#readingStopped = false;
          this.#socket.readStart();
        }
      }
      for (let ping = this.#pings.shift(); ping !== undefined; ping = this.#pings.shift()) {
        const outstanding = ping;
        this.#memory -= PING_SIZE;
        outstanding.detach();
        setImmediate(() => outstanding.done(false));
      }
      const framesSent = this.with(0, (h) => wasmCall("h2_frames_sent", h));
      emitStatistics("Http2Session", this.stats.start, () => ({
        bytesWritten: this.stats.dataSent,
        bytesRead: this.stats.dataReceived,
        framesReceived: this.stats.frameCount,
        framesSent,
        maxConcurrentStreams: this.stats.maxConcurrentStreams,
        pingRTT: this.stats.pingRtt,
        streamAverageDuration: this.stats.streamAverageDuration,
        streamCount: this.stats.streamCount,
        type: this.#type === NGHTTP2_SESSION_SERVER ? "server" : "client"
      }));
      // nghttp2's session is freed once nothing of this task can reach it; later calls see it gone.
      setImmediate(() => this.#free());
    }

    #free(): void {
      const h = this.#h;
      if (h === 0 || this.#sending) return;
      this.#h = 0;
      sessions.delete(h);
      finalizer.unregister(this);
      this.#input.release();
      wasmCall("h2_delete", h);
    }

    /** A JS function lib/ stored on this handle (ondone, ongracefulclosecomplete), called as MakeCallback(name). */
    #callOwn(name: "ondone" | "ongracefulclosecomplete"): void {
      const fn = this[name];
      if (isCallable(fn)) makeCallback(this, () => Reflect.apply(fn, this, []));
    }

    #callJs(fn: Function, receiver: AsyncWrap, args: readonly unknown[]): unknown {
      try {
        return makeCallback(receiver, () => Reflect.apply(fn, receiver, args));
      } finally {
        if (this.#receiving) this.#syncInputClosing();
      }
    }

    // ---- reading from the socket

    /** The socket's onread while this session consumes it: data goes to nghttp2, errors and EOF to the socket's own JS. */
    #onSocketRead(handle: ConsumedStream, buffer: unknown): void {
      const nread = streamBaseState[STREAM_STATE.kReadBytesOrError] ?? 0;
      if (nread <= 0) {
        if (nread < 0) this.#passReadError(handle, buffer);
        return;
      }
      if (!(buffer instanceof ArrayBuffer)) return;
      const offset = streamBaseState[STREAM_STATE.kArrayBufferOffset] ?? 0;
      this.#onStreamRead(new Uint8Array(buffer, offset, nread));
    }

    /** PassReadErrorToPreviousListener: the socket's JS onread hears the error or the end. */
    #passReadError(handle: ConsumedStream, buffer: unknown): void {
      const onread = this.#previousOnread;
      if (!isCallable(onread)) return;
      makeCallback(asResource(handle) ?? this, () => Reflect.apply(onread, handle, [buffer]));
    }

    /**
     * StreamBase::IsClosing of the socket: a LibuvStreamWrap's uv_is_closing ([IS_CLOSING]), or what a
     * JSStream's lib/-installed isClosing() answers (JSStream::IsClosing calls it). Other kinds say no.
     */
    #socketClosing(): boolean {
      const socket = this.#socket;
      if (socket === undefined) return true;
      const own = (socket as { [IS_CLOSING]?: unknown })[IS_CLOSING];
      if (isCallable(own)) return Reflect.apply(own, socket, []) === true;
      const js = (socket as { isClosing?: unknown }).isClosing;
      if (isCallable(js)) return Boolean(Reflect.apply(js, socket, []));
      return false;
    }

    /** Native's OnBeginFrame asks this before each frame; refreshed whenever JS may have closed the socket. */
    #syncInputClosing(): void {
      if (this.#h !== 0) wasmCall("h2_set_input_closing", this.#h, this.#socketClosing() ? 1 : 0);
    }

    /** Http2Session::OnStreamRead: Node 26 always consumes the whole chunk, so no input is left over. */
    #onStreamRead(bytes: Uint8Array): void {
      if (this.#h !== 0 && wasmCall("h2_receive_aborted", this.#h) !== 0) return;
      if (this.#socketClosing()) return;
      this.h2scope(() => {
        this.stats.dataReceived += bytes.byteLength;
        this.#memory += bytes.byteLength;
        this.#consumeData(bytes);
        this.#maybeStopReading();
      });
    }

    /** ConsumeHTTP2Data. */
    #consumeData(input: Uint8Array): void {
      this.#customRecvError = undefined;
      let ret: number;
      this.#receiving = true;
      try {
        if (this.#h === 0) {
          ret = input.byteLength;
        } else {
          const { native } = nativeHere();
          const pointer = native.copyIn(this.#input, input.byteLength === 0 ? new Uint8Array(1) : input);
          this.#syncInputClosing();
          ret = wasmCall("h2_mem_recv", this.#h, pointer, input.byteLength);
        }
      } finally {
        this.#receiving = false;
      }
      this.#memory -= input.byteLength;
      // Node 26 MaybeFinishPendingClose: a Close() made during mem_recv finishes before flushing,
      // so GOAWAY is not written after pending RST_STREAM frames.
      const pending = this.#pendingClose;
      if (pending !== undefined && !this.#destroyed) {
        this.#pendingClose = undefined;
        this.#finishClose(pending.code, pending.socketClosed);
      }
      // OnBeginFrame found the socket closing: no more input is processed, nothing is sent.
      if (this.#h !== 0 && wasmCall("h2_receive_aborted", this.#h) !== 0) return;
      if (ret >= 0 && !this.isDestroyed()) this.sendPendingData();
      if (ret < 0) this.#callJs(callbacks().error, this, [ret, this.#customRecvError ?? null]);
    }

    /**
     * Node 26 IsFlushingBeforeClose: during a graceful close, once nghttp2 no longer wants to read,
     * reading pauses until the frames still queued (its own GOAWAY) are written.
     */
    #flushingBeforeClose(): boolean {
      if (!this.#gracefulClose || this.#h === 0) return false;
      return (
        wasmCall("h2_want_read", this.#h) === 0 && (wasmCall("h2_want_write", this.#h) !== 0 || this.#writeInProgress)
      );
    }

    /**
     * Node 26 MaybeStopReading: only while flushing before a graceful close, or while unconsumed
     * inbound DATA reaches maxSessionMemory. Reading no longer stops just because nghttp2 does not
     * want to read or a write is in flight: the session must still notice the peer closing.
     */
    #maybeStopReading(): void {
      if (this.#readingStopped || this.#closing || this.#socket === undefined) return;
      if (this.#flushingBeforeClose() || this.#inboundQueued >= this.#maxSessionMemory) {
        this.#readingStopped = true;
        this.#socket.readStop();
      }
    }

    /** Node 26 MaybeStartReading: resume once not flushing, no write is in flight, and inbound DATA fits the budget. */
    #maybeStartReading(): void {
      const socket = this.#socket;
      if (socket === undefined) return;
      if (!this.#readingStopped || this.#closing || this.isDestroyed()) return;
      if (!this.#flushingBeforeClose() && !this.#writeInProgress && this.#inboundQueued < this.#maxSessionMemory) {
        this.#readingStopped = false;
        socket.readStart();
      }
    }

    // ---- writing to the socket

    #maybeScheduleWrite(): void {
      if (this.#h === 0 || wasmCall("h2_want_write", this.#h) === 0) return;
      this.#writeScheduled = true;
      setImmediate(() => {
        if (this.#h === 0 || !this.#writeScheduled) return;
        // Sending can call into JS, so it runs in the session's callback scope.
        loop.callback(this, () => scope(() => this.sendPendingData()));
      });
    }

    /** SendPendingData: everything nghttp2 has, in one write; non-zero when a send is already under way. */
    sendPendingData(): number {
      if (this.isDestroyed()) return 0;
      this.#writeScheduled = false;
      if (this.#sending) return 1;
      this.#sending = true;
      const { native } = nativeHere();
      for (;;) {
        const length = wasmCall("h2_mem_send", this.#h);
        if (length <= 0) break;
        const at = native.u32(this.#frameTable() + F.SEND * 4);
        this.#copyOutgoing(native.view(at, length));
      }
      const socket = this.#socket;
      if (socket === undefined) {
        this.#clearOutgoing(UV_ECANCELED);
        return 0;
      }
      if (this.#outgoing.length === 0) {
        this.#clearOutgoing(0);
        return 0;
      }
      for (const write of this.#outgoing) this.stats.dataSent += write.bytes.byteLength;
      this.#chunksSent += 1;
      this.#writeInProgress = true;
      const request = new SessionWriteWrap((status) => this.#afterWrite(status));
      const err = socket.writev(
        request,
        this.#outgoing.map((write) => write.bytes),
        true
      );
      const async = err === 0 && streamBaseState[STREAM_STATE.kLastWriteWasAsync] !== 0;
      if (!async) {
        this.#writeInProgress = false;
        this.#clearOutgoing(err);
        this.#maybeNotifyGracefulCloseComplete();
      }
      this.#maybeStopReading();
      if (this.#internalGoawaySent) {
        this.#internalGoawaySent = false;
        if (!this.#closing && !this.#destroyed) this.#callJs(callbacks().error, this, [NG.ERR_PROTO]);
      }
      return 0;
    }

    #frameTable(): number {
      return wasmCall("h2_frame", this.#h);
    }

    #copyOutgoing(bytes: Uint8Array): void {
      this.#pushOutgoing({ bytes: bytes.slice(), request: undefined, stream: undefined });
    }

    #pushOutgoing(write: Outgoing): void {
      this.#outgoingLength += write.bytes.byteLength;
      this.#outgoing.push(write);
    }

    get outgoingLength(): number {
      return this.#outgoingLength;
    }

    /** ClearOutgoing: the writes whose bytes reached the socket complete, then RST_STREAMs that waited for them go out. */
    #clearOutgoing(_status: number): void {
      this.#sending = false;
      if (this.#outgoing.length > 0) {
        const done = this.#outgoing;
        this.#outgoing = [];
        this.#outgoingLength = 0;
        // Node passes 0 here whatever the socket said (a TODO in node_http2.cc).
        for (const write of done)
          if (write.request !== undefined && write.stream !== undefined) writeDone(write.request, 0, write.stream);
      }
      if (this.#pendingRst.length > 0) {
        const ids = this.#pendingRst;
        this.#pendingRst = [];
        this.sendPendingData();
        for (const id of ids) this.#streams.get(id)?.flushRstStream();
      }
    }

    /** OnStreamAfterWrite. */
    #afterWrite(status: number): void {
      this.#maybeNotifyGracefulCloseComplete();
      this.#writeInProgress = false;
      this.#clearOutgoing(status);
      this.#maybeStartReading();
      if (this.isDestroyed()) {
        this.#callOwn("ondone");
        if (this.#socket !== undefined) {
          this.#readingStopped = false;
          this.#socket.readStart();
        }
        return;
      }
      if (!this.#writeScheduled && !this.isDestroyed()) this.#maybeScheduleWrite();
    }

    #maybeNotifyGracefulCloseComplete(): void {
      if (!this.#gracefulClose) return;
      const idle = this.with(true, (h) => wasmCall("h2_want_write", h) === 0 && wasmCall("h2_want_read", h) === 0);
      if (idle) this.#callOwn("ongracefulclosecomplete");
    }

    // ---- nghttp2's callbacks, from native/http2.c

    #canAddStream(): boolean {
      const max = this.with(0, (h) => wasmCall("h2_local_setting", h, NG.SETTINGS_MAX_CONCURRENT_STREAMS) >>> 0);
      return this.#streams.size < max && this.hasMemoryFor(STREAM_SIZE);
    }

    onBeginHeaders(id: number, category: number): number {
      const stream = this.#streams.get(id);
      if (stream === undefined) {
        if (!this.#canAddStream()) {
          if (this.#rejectedStreams++ > this.#field32(FIELDS.kSessionMaxRejectedStreams))
            return NG.ERR_CALLBACK_FAILURE;
          wasmCall("h2_submit_rst_stream", this.#h, id, NG.ENHANCE_YOUR_CALM);
          return NG.ERR_TEMPORAL_CALLBACK_FAILURE;
        }
        Http2Stream.create(this, id, category, 0);
        this.#rejectedStreams = 0;
      } else if (!stream.isDestroyed()) {
        stream.startHeaders(category);
      }
      return 0;
    }

    onHeader(id: number, name: number, nameLength: number, value: number, valueLength: number, flags: number): number {
      const stream = this.#streams.get(id);
      if (stream === undefined) return NG.ERR_TEMPORAL_CALLBACK_FAILURE;
      if (
        !stream.isDestroyed() &&
        !stream.addHeader(latin1(view(name, nameLength)), latin1(view(value, valueLength)), flags)
      ) {
        stream.submitRstStream(NG.ENHANCE_YOUR_CALM);
        return NG.ERR_TEMPORAL_CALLBACK_FAILURE;
      }
      return 0;
    }

    onFrameReceive(): number {
      const { native } = nativeHere();
      const table = new Uint32Array(native.exports.memory.buffer, this.#frameTable(), F.SEND);
      const frame = Array.from(table);
      this.stats.frameCount += 1;
      const type = frame[F.TYPE] ?? 0;
      const flags = frame[F.FLAGS] ?? 0;
      const id = frame[F.ID] ?? 0;
      switch (type) {
        case NG.DATA:
          return this.#handleData(id, flags, frame[F.LENGTH] ?? 0);
        case NG.PUSH_PROMISE:
        case NG.HEADERS:
          this.#handleHeaders(id, flags);
          break;
        case NG.SETTINGS:
          this.#handleSettings(flags, frame[F.A] ?? 0, frame[F.B] ?? 0);
          break;
        case NG.PRIORITY:
          if ((this.fields[FIELDS.kSessionPriorityListenerCount] ?? 0) !== 0) {
            this.#callJs(callbacks().priority, this, [id, frame[F.A] ?? 0, frame[F.B] ?? 0, (frame[F.C] ?? 0) !== 0]);
          }
          break;
        case NG.GOAWAY: {
          const length = frame[F.D] ?? 0;
          const opaque = length > 0 ? bufferCopy(view(frame[F.C] ?? 0, length)) : undefined;
          this.#callJs(callbacks().goawayData, this, [frame[F.A] ?? 0, (frame[F.B] ?? 0) | 0, opaque]);
          break;
        }
        case NG.PING:
          this.#handlePing(flags, frame[F.C] ?? 0);
          break;
        case NG.ALTSVC:
          if (this.#bit(BITS.kSessionHasAltsvcListeners)) {
            const origin = latin1(view(frame[F.A] ?? 0, frame[F.B] ?? 0));
            const value = latin1(view(frame[F.C] ?? 0, frame[F.D] ?? 0));
            this.#callJs(callbacks().altsvc, this, [id, origin, value]);
          }
          break;
        case NG.ORIGIN: {
          const count = frame[F.A] ?? 0;
          const entries = frame[F.B] ?? 0;
          const origins: string[] = [];
          for (let i = 0; i < count; i += 1)
            origins.push(latin1(view(native.u32(entries + i * 8), native.u32(entries + i * 8 + 4))));
          this.#callJs(callbacks().origin, this, [origins]);
          break;
        }
        default:
          break;
      }
      return 0;
    }

    /** HandleDataFrame: END_STREAM ends the readable side; a flood of empty frames is an error. */
    #handleData(id: number, flags: number, length: number): number {
      const stream = this.#streams.get(id);
      if (stream !== undefined && !stream.isDestroyed() && flags & NG.FLAG_END_STREAM) {
        stream.emitRead(UV_EOF);
      } else if (length === 0) {
        if (this.#invalidFrames++ > this.#field32(FIELDS.kSessionMaxInvalidFrames)) {
          this.#customRecvError = "ERR_HTTP2_TOO_MANY_INVALID_FRAMES";
          return 1;
        }
      }
      return 0;
    }

    /** HandleHeadersFrame: the block as [name, value, ...] and the names sent as never-indexed. */
    #handleHeaders(id: number, flags: number): void {
      const stream = this.#streams.get(id);
      if (stream === undefined || stream.isDestroyed()) return;
      const { headers, sensitive } = stream.takeHeaders();
      this.#callJs(callbacks().headers, this, [stream, id, stream.category, flags, headers, sensitive]);
    }

    #handleSettings(flags: number, count: number, entries: number): void {
      if (!(flags & NG.FLAG_ACK)) {
        this.fields[FIELDS.kBitfield] =
          (this.fields[FIELDS.kBitfield] ?? 0) & ~(1 << BITS.kSessionRemoteSettingsIsUpToDate);
        if (this.#remoteCustom.length > 0) {
          const data = new DataView(nativeHere().native.exports.memory.buffer);
          for (let i = 0; i < count; i += 1) {
            const id = data.getInt32(entries + i * 8, true);
            if (id < IDX_SETTINGS_COUNT) continue;
            const value = data.getUint32(entries + i * 8 + 4, true);
            const entry = this.#remoteCustom.find((custom) => (custom.id & 0xffff) === id);
            if (entry !== undefined) {
              entry.id = id;
              entry.value = value;
            }
          }
        }
        if (!this.#bit(BITS.kSessionHasRemoteSettingsListeners)) return;
        this.#callJs(callbacks().settings, this, []);
        return;
      }
      const settings = this.#settings.shift();
      if (settings !== undefined) {
        this.#memory -= SETTINGS_SIZE;
        settings.done(true);
        return;
      }
      this.#callJs(callbacks().error, this, [NG.ERR_PROTO]);
    }

    #handlePing(flags: number, opaque: number): void {
      if (flags & NG.FLAG_ACK) {
        const ping = this.#pings.shift();
        if (ping === undefined) {
          // An acknowledgement nobody asked for is a connection error.
          this.#callJs(callbacks().error, this, [NG.ERR_PROTO]);
          return;
        }
        this.#memory -= PING_SIZE;
        ping.done(true, view(opaque, 8).slice());
        return;
      }
      if (!this.#bit(BITS.kSessionHasPingListeners)) return;
      this.#callJs(callbacks().ping, this, [bufferCopy(view(opaque, 8))]);
    }

    onInvalidFrame(code: number): number {
      if (this.#invalidFrames++ > this.#field32(FIELDS.kSessionMaxInvalidFrames)) {
        this.#customRecvError = "ERR_HTTP2_TOO_MANY_INVALID_FRAMES";
        return 1;
      }
      if (
        code < NG.ERR_FATAL ||
        code === NG.ERR_STREAM_CLOSED ||
        code === NG.ERR_FLOW_CONTROL ||
        code === NG.ERR_PROTO
      ) {
        this.#callJs(callbacks().error, this, [code]);
      }
      return 0;
    }

    onStreamClose(id: number, code: number): void {
      const stream = this.#streams.get(id);
      if (stream === undefined || stream.isDestroyed()) return;
      stream.close(code);
      const answer = this.#callJs(callbacks().streamClose, stream, [code]);
      if (answer === THREW || answer === false) stream.destroy();
    }

    onDataChunk(id: number, data: number, length: number): number {
      if (length === 0) return 0;
      wasmCall("h2_consume_connection", this.#h, length);
      const stream = this.#streams.get(id);
      if (stream === undefined || stream.isDestroyed()) return 0;
      // The chunk leaves wasm memory as its own ArrayBuffer, which lib/ slices without copying.
      const chunk = new Uint8Array(length);
      chunk.set(view(data, length));
      stream.receivedBytes += length;
      // Node 26 keeps the chunk charged to the session until JS consumes it (Http2Stream::ConsumeInbound).
      this.chargeInbound(stream.queueInbound(length));
      stream.emitRead(length, chunk.buffer, 0);
      this.#syncInputClosing();
      // JS may have destroyed the stream from inside onread; stop delivering.
      if (stream.isDestroyed()) return 0;
      stream.consumeOrDefer(length);
      if (this.#outgoingLength > 4096 || stream.availableOutbound > 4096) this.sendPendingData();
      // Node 26 no longer pauses nghttp2 while a write is in flight: each read chunk is consumed whole.
      return 0;
    }

    onFrameNotSent(streamId: number, frameId: number, type: number, code: number): void {
      if (code === NG.ERR_SESSION_CLOSING || code === NG.ERR_STREAM_CLOSED || code === NG.ERR_STREAM_CLOSING) {
        // DecrefHeaders: a block nghttp2 gave up on is not kept.
        const stream = this.#streams.get(frameId);
        if (stream !== undefined && !stream.isDestroyed()) stream.clearHeaders();
        if (type !== NG.GOAWAY) return;
      }
      this.#callJs(callbacks().frameError, this, [streamId, type, translateError(code)]);
    }

    onGoawaySent(): void {
      if (!this.#closing && !this.#destroyed && !this.#gracefulClose && !this.#goawayInitiated)
        this.#internalGoawaySent = true;
    }

    onNghttpError(code: number): void {
      this.#callJs(callbacks().error, this, [code]);
    }

    /** OnSendData: the frame header and padding are copied; the payload is the stream's own chunks. */
    onSendData(id: number, framehd: number, length: number, padding: number): number {
      const stream = this.#streams.get(id);
      if (stream === undefined) return 0;
      this.#copyOutgoing(view(framehd, 9));
      if (padding > 0) this.#copyOutgoing(new Uint8Array([padding - 1]));
      for (const write of stream.takeOutbound(length)) this.#pushOutgoing({ ...write, stream });
      if (padding > 1)
        this.#pushOutgoing({ bytes: new Uint8Array(padding - 1), request: undefined, stream: undefined });
      return 0;
    }

    onReadData(id: number, length: number, flagsAt: number): number {
      const stream = this.#streams.get(id);
      if (stream === undefined) return 0;
      const { native } = nativeHere();
      const result = stream.provide(length);
      if (result.flags !== 0) {
        const data = new DataView(native.exports.memory.buffer);
        data.setUint32(flagsAt, data.getUint32(flagsAt, true) | result.flags, true);
      }
      return result.amount;
    }
  }

  type StreamWrite = { bytes: Uint8Array; readonly request: StreamRequest | undefined };

  class Http2Stream extends AsyncWrap {
    onread: unknown = undefined;
    readonly isStreamBase = true;
    readonly _externalStream = undefined;
    bytesRead = 0;
    bytesWritten = 0;
    receivedBytes = 0;
    sentBytes = 0;
    readonly #start = rt.host.clock.now();
    #firstByte = 0;
    #firstByteSent = 0;
    #firstHeader = 0;
    category: number;
    readonly #session: Http2Session;
    readonly #id: number;
    #shut = false;
    #reading = false;
    #paused = false;
    #destroyed = false;
    #trailers = false;
    #code = 0;
    #queue: StreamWrite[] = [];
    #available = 0;
    #inboundPaused = 0;
    #headers: string[] = [];
    #sensitive: string[] = [];
    #headersLength = 0;
    /** inbound_consumed_data_, inbound_data_chunks_ and inbound_consumed_data_memory_: DATA JS has not consumed. */
    #inboundUnconsumed = 0;
    #inboundChunks: number[] = [];
    #inboundMemory = 0;
    readonly #maxHeaderPairs: number;
    readonly #maxHeaderLength: number;
    /** A StreamPipe writing into this stream (respondWithFile), told when nghttp2 wants more. */
    #pipe: { readonly wantsWrite: (size: number) => void; readonly destroyed: () => void } | undefined;

    readonly [PIPE_SINK]: PipeSink = {
      write: (bytes, done) => {
        const ret = scope(() =>
          this.#session.h2scope(() => {
            if (!this.#isWritable() || this.#destroyed) return UV_EOF;
            this.#queue.push({ bytes, request: { oncomplete: (status: unknown) => done(Number(status) | 0) } });
            this.#available += bytes.byteLength;
            this.#session.addMemory(bytes.byteLength);
            this.#session.with(0, (h) => wasmCall("h2_resume_data", h, this.#id));
            return 0;
          })
        );
        if (ret === 0) this.bytesWritten += bytes.byteLength;
        return { async: ret === 0, status: ret };
      },
      shutdown: () => {
        if (!this.#destroyed) this.#doShutdown();
      },
      attach: (listener) => {
        this.#pipe = listener;
      }
    };

    constructor(key?: unknown, session?: Http2Session, id?: number, category?: number) {
      super();
      if (key !== CREATE || session === undefined || id === undefined || category === undefined)
        throw new TypeError("Illegal constructor");
      this.#session = session;
      this.#id = id;
      this.category = category;
      this.#maxHeaderPairs = session.maxHeaderPairs === 0 ? DEFAULT_MAX_HEADER_LIST_PAIRS : session.maxHeaderPairs;
      this.#maxHeaderLength = Math.min(
        session.with(
          MAX_MAX_HEADER_LIST_SIZE,
          (h) => wasmCall("h2_local_setting", h, NG.SETTINGS_MAX_HEADER_LIST_SIZE) >>> 0
        ),
        MAX_MAX_HEADER_LIST_SIZE
      );
    }

    /** Http2Stream::New. */
    static create(session: Http2Session, id: number, category: number, options: number): Http2Stream {
      const stream = new Http2Stream(CREATE, session, id, category);
      if (options & STREAM_OPTION_GET_TRAILERS) stream.#trailers = true;
      if (options & STREAM_OPTION_EMPTY_PAYLOAD) stream.#doShutdown();
      session.addStream(stream);
      return stream;
    }

    get fd(): number {
      return -1;
    }

    get availableOutbound(): number {
      return this.#available;
    }

    isDestroyed(): boolean {
      return this.#destroyed;
    }

    #isWritable(): boolean {
      return !this.#shut;
    }

    #isReading(): boolean {
      return this.#reading && !this.#paused;
    }

    // ---- methods lib/ calls

    id(): number {
      return this.#id;
    }

    getAsyncId(): number {
      return -1;
    }

    destroy(): void {
      scope(() => this.#destroy());
    }

    priority(parent: unknown, weight: unknown, exclusive: unknown, silent: unknown): void {
      scope(() => {
        if (this.#destroyed) return;
        this.#session.h2scope(() =>
          this.#session.with(0, (h) =>
            wasmCall(
              "h2_submit_priority",
              h,
              this.#id,
              Number(parent) | 0,
              Number(weight) | 0,
              exclusive === true ? 1 : 0,
              silent === true ? 1 : 0
            )
          )
        );
      });
    }

    pushPromise(headers: unknown, options: unknown): unknown {
      return scope(() => {
        if (this.#destroyed) return NG.ERR_STREAM_CLOSED;
        const block = headerBlock(headers);
        let stream: Http2Stream | undefined;
        const ret = this.#session.h2scope(() => {
          const { native, scratch } = nativeHere();
          const pointer = native.copyIn(scratch, block.bytes);
          const id = this.#session.with(NG.ERR_SESSION_CLOSING, (h) =>
            wasmCall("h2_submit_push_promise", h, this.#id, pointer, block.bytes.byteLength - 1, block.count)
          );
          if (id > 0) stream = Http2Stream.create(this.#session, id, NG.HCAT_HEADERS, Number(options) | 0);
          return id;
        });
        return ret <= 0 || stream === undefined ? ret : stream;
      });
    }

    info(headers: unknown): number {
      return scope(() => this.#submit("h2_submit_info", headers));
    }

    trailers(headers: unknown): number {
      return scope(() => this.#submit("h2_submit_trailers", headers));
    }

    /** SubmitResponse. */
    respond(headers: unknown, options: unknown): number {
      return scope(() => {
        if (this.#destroyed) return NG.ERR_STREAM_CLOSED;
        let flags = Number(options) | 0;
        if (flags & STREAM_OPTION_GET_TRAILERS) this.#trailers = true;
        if (!this.#isWritable()) flags |= STREAM_OPTION_EMPTY_PAYLOAD;
        const block = headerBlock(headers);
        return this.#session.h2scope(() => {
          const { native, scratch } = nativeHere();
          const pointer = native.copyIn(scratch, block.bytes);
          return this.#session.with(NG.ERR_SESSION_CLOSING, (h) =>
            wasmCall(
              "h2_submit_response",
              h,
              this.#id,
              pointer,
              block.bytes.byteLength - 1,
              block.count,
              flags & STREAM_OPTION_EMPTY_PAYLOAD ? 1 : 0
            )
          );
        });
      });
    }

    rstStream(code: unknown): void {
      scope(() => {
        if (!this.#destroyed) this.submitRstStream(Number(code) >>> 0);
      });
    }

    refreshState(): void {
      this.#session.with(undefined, (h) => {
        const { native, scratch } = nativeHere();
        const pointer = scratch.reserve(8 * 6);
        wasmCall("h2_stream_state", h, this.#id, pointer);
        streamState.set(new Float64Array(native.exports.memory.buffer, pointer, 6));
      });
    }

    /** ReadStart: data that arrived while paused is acknowledged to the peer now. */
    readStart(): number {
      return scope(() => {
        if (this.#destroyed) return 0;
        this.#session.h2scope(() => {
          this.#reading = true;
          this.#paused = false;
          this.#session.with(0, (h) => wasmCall("h2_consume_stream", h, this.#id, this.#inboundPaused));
          this.#inboundPaused = 0;
        });
        return 0;
      });
    }

    readStop(): number {
      if (this.#destroyed || !this.#isReading()) return 0;
      this.#paused = true;
      return 0;
    }

    /** DoShutdown finishes synchronously, which lib/ reads as 1. */
    shutdown(_request: unknown): number {
      return scope(() => {
        if (this.#destroyed) return UV_EPIPE;
        this.#doShutdown();
        return 1;
      });
    }

    useUserBuffer(): void {}

    writeBuffer(request: StreamRequest | null, data: ArrayBufferView): number | StreamRequest {
      return jsWrite(streamBaseState, request, (req) => this.#write(req, [bytesOf(data)]));
    }

    writev(request: StreamRequest | null, chunks: readonly unknown[], allBuffers: boolean): number | StreamRequest {
      const parts: Uint8Array[] = [];
      if (allBuffers) {
        for (const chunk of chunks) if (ArrayBuffer.isView(chunk)) parts.push(bytesOf(chunk));
      } else {
        for (let i = 0; i < chunks.length; i += 2) {
          const chunk = chunks[i];
          parts.push(
            ArrayBuffer.isView(chunk)
              ? bytesOf(chunk)
              : encodeString(String(chunk), encodingNamed(String(chunks[i + 1])))
          );
        }
      }
      return jsWrite(streamBaseState, request, (req) => this.#write(req, parts));
    }

    writeUtf8String(request: StreamRequest | null, value: string): number | StreamRequest {
      return jsWrite(streamBaseState, request, (req) => this.#write(req, [encodeString(value, "utf8")]));
    }

    writeLatin1String(request: StreamRequest | null, value: string): number | StreamRequest {
      return jsWrite(streamBaseState, request, (req) => this.#write(req, [encodeString(value, "latin1")]));
    }

    writeAsciiString(request: StreamRequest | null, value: string): number | StreamRequest {
      return jsWrite(streamBaseState, request, (req) => this.#write(req, [encodeString(value, "ascii")]));
    }

    writeUcs2String(request: StreamRequest | null, value: string): number | StreamRequest {
      return jsWrite(streamBaseState, request, (req) => this.#write(req, [encodeString(value, "utf16le")]));
    }

    // ---- the stream's state, as node_http2.cc keeps it

    /** StreamBase::Write over DoWrite: queued for nghttp2's next DATA frame, so always asynchronous. */
    #write(request: StreamRequest, parts: readonly Uint8Array[]): number {
      const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
      const ret = scope(() =>
        this.#session.h2scope(() => {
          if (parts.length === 0) return 0;
          if (!this.#isWritable() || this.#destroyed) return UV_EOF;
          parts.forEach((part, i) => {
            this.#queue.push({ bytes: part, request: i === parts.length - 1 ? request : undefined });
            this.#available += part.byteLength;
            this.#session.addMemory(part.byteLength);
          });
          this.#session.with(0, (h) => wasmCall("h2_resume_data", h, this.#id));
          return 0;
        })
      );
      streamBaseState[STREAM_STATE.kBytesWritten] = total;
      streamBaseState[STREAM_STATE.kLastWriteWasAsync] = ret === 0 && parts.length > 0 ? 1 : 0;
      if (ret === 0) this.bytesWritten += total;
      return ret;
    }

    #doShutdown(): void {
      this.#session.h2scope(() => {
        this.#shut = true;
        this.#session.with(0, (h) => wasmCall("h2_resume_data", h, this.#id));
      });
    }

    #submit(name: "h2_submit_info" | "h2_submit_trailers", headers: unknown): number {
      if (this.#destroyed) return NG.ERR_STREAM_CLOSED;
      const block = headerBlock(headers);
      return this.#session.h2scope(() => {
        const { native, scratch } = nativeHere();
        const pointer = native.copyIn(scratch, block.bytes);
        return this.#session.with(NG.ERR_SESSION_CLOSING, (h) =>
          wasmCall(name, h, this.#id, pointer, block.bytes.byteLength - 1, block.count)
        );
      });
    }

    /** Http2Stream::Destroy: queued writes are cancelled on the next turn, once nothing else can reach them. */
    /**
     * Http2Stream::Destroy: marked destroyed at once, so DATA stops reaching JS. Node 26 defers the
     * rest while nghttp2 is receiving: flushing RST_STREAM would close the stream before queued
     * response DATA goes out, and removing it would hide it from the send callbacks.
     */
    #destroy(): void {
      if (this.#destroyed) return;
      this.#destroyed = true;
      if (this.#session.receiving) {
        setImmediate(() => scope(() => this.#completeDestroyCleanup()));
        return;
      }
      this.#completeDestroyCleanup();
    }

    /** Http2Stream::CompleteDestroyCleanup. */
    #completeDestroyCleanup(): void {
      if (this.#session.hasPendingRst(this.#id)) this.flushRstStream();
      const pipe = this.#pipe;
      this.#pipe = undefined;
      pipe?.destroyed();
      const end = rt.host.clock.now();
      this.#session.stats.streamAverageDuration = (end - this.#start) / Math.max(1, this.#session.stats.streamCount);
      const since = (at: number): number => (at === 0 ? 0 : at - this.#start);
      emitStatistics("Http2Stream", this.#start, () => ({
        bytesRead: this.receivedBytes,
        bytesWritten: this.sentBytes,
        id: this.#id,
        timeToFirstByte: since(this.#firstByte),
        timeToFirstByteSent: since(this.#firstByteSent),
        timeToFirstHeader: since(this.#firstHeader)
      }));
      if (this.#session.removeStream(this.#id) === undefined) return;
      setImmediate(() => {
        const queue = this.#queue;
        this.#queue = [];
        for (const write of queue) if (write.request !== undefined) writeDone(write.request, UV_ECANCELED, this);
      });
    }

    close(code: number): void {
      this.#code = code;
    }

    startHeaders(category: number): void {
      this.#session.addMemory(-this.#headersLength);
      this.#headersLength = 0;
      this.#headers = [];
      this.#sensitive = [];
      this.category = category;
    }

    /** AddHeader: false when the block exceeds its pair count, its size, or the session's memory. */
    addHeader(name: string, value: string, flags: number): boolean {
      if (name.length === 0) return true;
      const length = name.length + value.length + 32;
      if (
        !this.#session.hasMemoryFor(length) ||
        this.#headers.length / 2 === this.#maxHeaderPairs ||
        this.#headersLength + length > this.#maxHeaderLength
      )
        return false;
      if (this.#firstHeader === 0) this.#firstHeader = rt.host.clock.now();
      this.#headers.push(name, value);
      if (flags & NG.NV_FLAG_NO_INDEX) this.#sensitive.push(name);
      this.#headersLength += length;
      this.#session.addMemory(length);
      return true;
    }

    takeHeaders(): { headers: string[]; sensitive: string[] } {
      const taken = { headers: this.#headers, sensitive: this.#sensitive };
      this.clearHeaders();
      return taken;
    }

    clearHeaders(): void {
      this.#headers = [];
      this.#sensitive = [];
      this.#session.addMemory(-this.#headersLength);
      this.#headersLength = 0;
    }

    /** CallJSOnreadMethod, or with no buffer the end or an error. */
    emitRead(nread: number, buffer?: ArrayBuffer, offset = 0): void {
      if (nread > 0) this.bytesRead += nread;
      if (nread > 0 && this.#firstByte === 0) this.#firstByte = rt.host.clock.now();
      const onread = this.onread;
      makeCallback(this, () => {
        streamBaseState[STREAM_STATE.kReadBytesOrError] = nread;
        streamBaseState[STREAM_STATE.kArrayBufferOffset] = offset;
        if (isCallable(onread)) Reflect.apply(onread, this, [buffer]);
      });
    }

    /** Data handed to JS is acknowledged now if JS is reading, else when it starts. */
    /** OnDataChunkReceived's bookkeeping for one chunk handed to JS; returns the memory it charges. */
    queueInbound(length: number): number {
      const memory = length + DATA_CHUNK_OVERHEAD;
      this.#inboundUnconsumed += length;
      this.#inboundChunks.push(length);
      this.#inboundMemory += memory;
      return memory;
    }

    /** RemoveStream's release: forgets the unconsumed chunks and returns the memory they held. */
    dropInbound(): number {
      const memory = this.#inboundMemory;
      this.#inboundUnconsumed = 0;
      this.#inboundChunks = [];
      this.#inboundMemory = 0;
      this.#inboundPaused = 0;
      return memory;
    }

    /**
     * Node 26 Http2Stream::ConsumeInbound(remaining): JS still queues `remaining` bytes, so what it
     * took since the last call (whole chunks also free their overhead) leaves the session's memory.
     */
    consumeInbound(value: unknown): void {
      if (this.#destroyed || this.#session.isDestroyed()) return;
      if (typeof value !== "number")
        throw new TypeError("http2: consumeInbound expects a number (CHECK(args[0]->IsNumber()))");
      if (!Number.isFinite(value) || value < 0 || Math.floor(value) !== value || value > Number.MAX_SAFE_INTEGER)
        return;
      if (value >= this.#inboundUnconsumed) return;
      const consumed = this.#inboundUnconsumed - value;
      let memory = consumed;
      let toConsume = consumed;
      while (toConsume > 0) {
        const chunk = this.#inboundChunks[0];
        if (chunk === undefined) throw new Error("http2: consumeInbound past the chunks handed to JS");
        if (toConsume < chunk) {
          this.#inboundChunks[0] = chunk - toConsume;
          break;
        }
        toConsume -= chunk;
        this.#inboundChunks.shift();
        memory += DATA_CHUNK_OVERHEAD;
      }
      this.#inboundUnconsumed = value;
      this.#inboundMemory -= memory;
      this.#session.releaseInbound(memory);
    }

    consumeOrDefer(length: number): void {
      if (this.#isReading()) this.#session.with(0, (h) => wasmCall("h2_consume_stream", h, this.#id, length));
      else this.#inboundPaused += length;
    }

    /** SubmitRstStream: data already queued goes out first, unless a send is under way. */
    submitRstStream(code: number): void {
      this.#code = code;
      // Node 26: no nghttp2_session_mem_send while nghttp2 is receiving; sending could free state mem_recv still uses.
      if (this.#session.receiving && this.#available === 0) {
        if (code === NG.CANCEL) this.#session.addPendingRst(this.#id);
        else this.flushRstStream();
        return;
      }
      if (this.#session.inScope && code === NG.CANCEL) {
        this.#session.addPendingRst(this.#id);
        return;
      }
      // Node 26: a REFUSED_STREAM inside nghttp2's callbacks does not force pending data out either.
      if (this.#session.inScope && code === NG.REFUSED_STREAM) {
        this.flushRstStream();
        return;
      }
      if (this.#session.sendPendingData() !== 0) {
        this.#session.addPendingRst(this.#id);
        return;
      }
      this.flushRstStream();
    }

    /** FlushRstStream: Node 26 sends it for a destroyed stream too (Destroy marks it first), and drops it from the pending list. */
    flushRstStream(): void {
      this.#session.removePendingRst(this.#id);
      this.#session.h2scope(() =>
        this.#session.with(0, (h) => wasmCall("h2_submit_rst_stream", h, this.#id, this.#code))
      );
    }

    /** OnSendData's side: `length` bytes from the head of the queue, splitting a chunk if needed. */
    takeOutbound(length: number): StreamWrite[] {
      const taken: StreamWrite[] = [];
      while (length > 0) {
        const head = this.#queue[0];
        if (head === undefined) throw new Error("http2: nghttp2 asked for more data than the stream queued");
        if (head.bytes.byteLength <= length) {
          length -= head.bytes.byteLength;
          this.#queue.shift();
          taken.push(head);
          continue;
        }
        taken.push({ bytes: head.bytes.subarray(0, length), request: undefined });
        head.bytes = head.bytes.subarray(length);
        break;
      }
      return taken;
    }

    /** Provider::Stream::OnRead: how much the next DATA frame carries, or DEFERRED until JS writes more. */
    provide(length: number): { readonly amount: number; readonly flags: number } {
      if (this.#firstByteSent === 0) this.#firstByteSent = rt.host.clock.now();
      for (let head = this.#queue[0]; head !== undefined && head.bytes.byteLength === 0; head = this.#queue[0]) {
        this.#queue.shift();
        if (head.request !== undefined) writeDone(head.request, 0, this);
      }
      let amount = 0;
      let flags = 0;
      if (this.#queue.length > 0) {
        amount = Math.min(this.#available, length);
        if (amount > 0) {
          flags |= NG.DATA_FLAG_NO_COPY;
          this.#available -= amount;
          this.#session.addMemory(-amount);
        }
      }
      if (amount === 0 && this.#isWritable()) {
        // EmitWantsWrite: a pipe feeding this stream may queue more at once.
        this.#pipe?.wantsWrite(length);
        if (this.#available > 0 || !this.#isWritable()) return this.provide(length);
        return { amount: NG.ERR_DEFERRED, flags: 0 };
      }
      if (this.#available === 0 && !this.#isWritable()) {
        flags |= NG.DATA_FLAG_EOF;
        if (this.#trailers) {
          flags |= NG.DATA_FLAG_NO_END_STREAM;
          this.#onTrailers();
        }
      }
      this.sentBytes += amount;
      return { amount, flags };
    }

    #onTrailers(): void {
      this.#trailers = false;
      const fn = callbacks().streamTrailers;
      makeCallback(this, () => Reflect.apply(fn, this, []));
    }
  }

  return {
    sessionState,
    streamState,
    settingsBuffer,
    optionsBuffer,
    streamStats,
    sessionStats,
    ...FIELDS,
    ...BITS,
    nghttp2ErrorString: (code: unknown): string =>
      nativeHere().native.cString(wasmCall("h2_strerror", Number(code) | 0)),
    refreshDefaultSettings: (): void => {
      let flags = 0;
      DEFAULT_SETTINGS.forEach((value, index) => {
        settingsBuffer[index] = value;
        flags |= 1 << index;
      });
      settingsBuffer[IDX_SETTINGS_COUNT] = flags;
      settingsBuffer[IDX_SETTINGS_COUNT + 1] = 0;
    },
    packSettings: (): Uint8Array | undefined => {
      const entries = settingsEntries();
      const { native } = nativeHere();
      // The entries sit at the start of the scratch region; the payload goes after them.
      const input = settingsInWasm(entries, entries.length * 6);
      const out = input + entries.length * 8;
      const written = wasmCall("h2_pack_settings", out, entries.length * 6, input, entries.length);
      if (written < 0) return undefined;
      return bufferCopy(native.view(out, written));
    },
    setCallbackFunctions: (...fns: unknown[]): void => {
      if (fns.length !== 11 || !fns.every(isCallable))
        throw new TypeError("http2: setCallbackFunctions() needs 11 functions");
      const [
        error,
        priority,
        settings,
        ping,
        headers,
        frameError,
        goawayData,
        altsvc,
        origin,
        streamTrailers,
        streamClose
      ] = fns as Function[];
      js = {
        error,
        priority,
        settings,
        ping,
        headers,
        frameError,
        goawayData,
        altsvc,
        origin,
        streamTrailers,
        streamClose
      } as JsCallbacks;
    },
    Http2Stream,
    Http2Session,
    nameForErrorCode: [...HTTP2_ERROR_NAMES],
    constants: http2Constants()
  };
}

/** The constants object as Initialize builds it: NODE_DEFINE_HIDDEN_CONSTANT ones are not enumerable. */
function http2Constants(): Record<string, number | string> {
  const constants: Record<string, number | string> = {};
  for (const [name, value] of Object.entries(HTTP2_HIDDEN_CONSTANTS))
    Object.defineProperty(constants, name, { value, enumerable: false, writable: false, configurable: false });
  for (const [name, value] of Object.entries(HTTP2_CONSTANTS))
    Object.defineProperty(constants, name, { value, enumerable: true, writable: false, configurable: false });
  return constants;
}
