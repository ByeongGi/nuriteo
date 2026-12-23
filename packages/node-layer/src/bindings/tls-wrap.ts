// internalBinding('tls_wrap'): TLSWrap, a StreamBase over another stream handle, in two modes
// decided once per connection by tlsModeFor (tls-bridge.ts):
// - real: src/crypto/crypto_tls.cc's TLSWrap. OpenSSL (native/tls.cc) runs the TLS between two
//   memory BIOs; this file is that C++ state machine (Cycle, ClearIn, ClearOut, EncOut, DoWrite,
//   OnStreamRead, DoShutdown) moving encrypted bytes to and from the parent handle, for servers and
//   for clients whose peer is inside the kernel (loopback or a Unix socket).
// - bridge: for a client whose peer is outside the kernel. A browser cannot open a TLS socket, but
//   its fetch speaks TLS and checks certificates (design 9.1). The guest's plaintext goes through the
//   TCP handle, announced by TLS_BRIDGE_PREAMBLE, and the host's relay makes each HTTP/1.1 request
//   with fetch under its network policy. The handshake completes at once; the peer certificate names
//   the server and says it is no certificate.
import { ERRNO } from "../../../protocol/src/syscall-abi.ts";

import { isCallable } from "../builtins.ts";
import { runInFrame } from "../async-context.ts";
import type { Native } from "../native.ts";
import type { BindingObject } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import { requireBuiltin } from "../runtime.ts";
import { TLS_BRIDGE_ISSUER, TLS_BRIDGE_PREAMBLE, tlsModeFor } from "../tls-bridge.ts";
import { AsyncWrap } from "./async-wrap.ts";
import { bytesOf, encodeString, encodingNamed } from "./buffer.ts";
import { codedError } from "./errors.ts";
import { IS_CLOSING, STREAM_STATE, UV_EOF, jsWrite, streamContext } from "./stream-handle.ts";
import { StreamHandle } from "./stream-handle.ts";
import type { StreamRequest } from "./stream-handle.ts";
import { tlsShared } from "./tls-native.ts";
import type { TlsCallbacks, TlsShared } from "./tls-native.ts";

const NOT_BRIDGED = "ERR_NODE_LAYER_TLS_NOT_BRIDGED";
const UV_EPROTO = -ERRNO.EPROTO;
const UV_ECANCELED = -ERRNO.ECANCELED;
/** SSL_get_error's values (openssl/ssl.h). */
const SSL_ERROR = { SSL: 1, WANT_READ: 2, WANT_WRITE: 3, WANT_X509_LOOKUP: 4, SYSCALL: 5, ZERO_RETURN: 6 } as const;
/** crypto_tls.h. */
const CLEAR_OUT_CHUNK = 16384;
const SSL_TLSEXT_ERR_OK = 1;
const SSL_TLSEXT_ERR_NOACK = 3;
/** X509_V_ERR_* for GetValidationErrorReason's hint. */
const X509_V_ERR = {
  UNABLE_TO_GET_ISSUER_CERT: 2,
  DEPTH_ZERO_SELF_SIGNED_CERT: 18,
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 21
} as const;

type Parent = StreamHandle & Record<string, unknown>;
type Mode = "pending" | "real" | "bridge";

export type TlsX509 = {
  /** X509ToObject's legacy object for an X509 the caller keeps. */
  readonly legacyOf: (pointer: number) => Record<string, unknown>;
  /** The DER of an X509 the caller keeps. */
  readonly derOf: (pointer: number) => Uint8Array;
  /** X509Certificate::New: a binding X509Certificate adopting `pointer`, its snapshot that and `issuers` (DER), each the previous one's issuer. */
  readonly newCertificate: (pointer: number, issuers?: readonly Uint8Array[]) => unknown;
};

/** What the crypto binding hands tls_wrap: the X509Certificate class it made over the same instance. */
const x509Modules = new WeakMap<TlsShared, TlsX509>();
export function provideTlsX509(shared: TlsShared, module: TlsX509): void {
  x509Modules.set(shared, module);
}

const latin1 = (bytes: Uint8Array): string => {
  let text = "";
  for (let at = 0; at < bytes.byteLength; at += 8192) text += String.fromCharCode(...bytes.subarray(at, at + 8192));
  return text;
};

type ClientHello = { sessionId: Uint8Array; servername: Uint8Array | undefined; hasTicket: boolean };

/** ClientHelloParser (src/crypto/crypto_clienthello.cc) over the bytes received while it runs. */
class ClientHelloParser {
  #state: "waiting" | "header" | "paused" | "ended" = "ended";
  #frameLength = 0;
  #bodyOffset = 0;
  #onHello: ((hello: ClientHello) => void) | undefined;
  #onEnd: (() => void) | undefined;

  get ended(): boolean {
    return this.#state === "ended";
  }

  start(onHello: (hello: ClientHello) => void, onEnd: () => void): void {
    if (!this.ended) return;
    this.#frameLength = 0;
    this.#bodyOffset = 0;
    this.#state = "waiting";
    this.#onHello = onHello;
    this.#onEnd = onEnd;
  }

  end(): void {
    if (this.#state === "ended") return;
    this.#state = "ended";
    const onEnd = this.#onEnd;
    this.#onEnd = undefined;
    onEnd?.();
  }

  parse(data: Uint8Array): void {
    if (this.#state === "waiting") {
      if (!this.#parseRecordHeader(data)) return;
      this.#parseHeader(data);
    } else if (this.#state === "header") {
      this.#parseHeader(data);
    }
  }

  #parseRecordHeader(data: Uint8Array): boolean {
    if (data.byteLength < 5) return false;
    const type = data[0];
    // kChangeCipherSpec, kAlert, kHandshake, kApplicationData.
    if (type === 20 || type === 21 || type === 22 || type === 23) {
      this.#frameLength = ((data[3] ?? 0) << 8) + (data[4] ?? 0);
      this.#state = "header";
      this.#bodyOffset = 5;
    } else {
      this.end();
      return false;
    }
    // kMaxTLSFrameLen.
    if (this.#frameLength >= 16 * 1024 + 5) {
      this.end();
      return false;
    }
    return true;
  }

  #parseHeader(data: Uint8Array): void {
    if (this.#frameLength < 6) return this.end();
    const body = this.#bodyOffset;
    if (body + this.#frameLength > data.byteLength) return;
    if (data[body + 4] !== 0x03 || (data[body + 5] ?? 0) < 0x01 || (data[body + 5] ?? 0) > 0x03) return this.end();
    let session: { offset: number; size: number } | undefined;
    let servername: Uint8Array | undefined;
    let ticket: number | undefined;
    // kClientHello.
    if (data[body] === 1) {
      const parsed = this.#parseClientHello(data);
      if (parsed === undefined) return this.end();
      ({ session, servername, ticket } = parsed);
      if (session === undefined || session.size > 32 || session.offset + session.size > data.byteLength)
        return this.end();
    }
    this.#state = "paused";
    const sessionId =
      session === undefined ? new Uint8Array(0) : data.slice(session.offset, session.offset + session.size);
    this.#onHello?.({ sessionId, servername, hasTicket: ticket !== undefined && ticket !== 0 });
  }

  #parseClientHello(
    data: Uint8Array
  ):
    | { session: { offset: number; size: number }; servername: Uint8Array | undefined; ticket: number | undefined }
    | undefined {
    const avail = data.byteLength;
    const u16 = (at: number): number => ((data[at] ?? 0) << 8) + (data[at + 1] ?? 0);
    const sessionOffset = this.#bodyOffset + 4 + 2 + 32;
    if (sessionOffset + 1 >= avail) return undefined;
    const session = { offset: sessionOffset + 1, size: data[sessionOffset] ?? 0 };
    let servername: Uint8Array | undefined;
    let ticket: number | undefined;
    const cipherOffset = sessionOffset + 1 + session.size;
    if (cipherOffset + 1 >= avail) return undefined;
    const compOffset = cipherOffset + 2 + u16(cipherOffset);
    if (compOffset >= avail) return undefined;
    const extensionOffset = compOffset + 1 + (data[compOffset] ?? 0);
    if (extensionOffset > avail) return undefined;
    if (extensionOffset === avail) return { session, servername, ticket };
    let at = extensionOffset + 2;
    while (at < avail) {
      if (at + 4 > avail) return undefined;
      const type = u16(at);
      const length = u16(at + 2);
      at += 4;
      if (at + length > avail) return undefined;
      const ext = data.subarray(at, at + length);
      if (type === 0) {
        // kServerName: the last host_name entry, as ParseExtension keeps overwriting it.
        if (length >= 2) {
          const namesLength = ((ext[0] ?? 0) << 8) + (ext[1] ?? 0);
          if (namesLength + 2 <= length) {
            for (let offset = 2; offset < 2 + namesLength;) {
              if (offset + 3 > length || ext[offset] !== 0) break;
              const nameLength = ((ext[offset + 1] ?? 0) << 8) + (ext[offset + 2] ?? 0);
              offset += 3;
              if (offset + nameLength > length) break;
              servername = ext.slice(offset, offset + nameLength);
              offset += nameLength;
            }
          }
        }
      } else if (type === 35) {
        // kTLSSessionTicket.
        ticket = length;
      }
      at += length;
    }
    if (at > avail) return undefined;
    return { session, servername, ticket };
  }
}

export function tlsWrapBinding(rt: Runtime, native: () => Native): BindingObject {
  const { loop } = rt;
  const { state } = streamContext(rt);
  let shared: TlsShared | undefined;
  const tls = (): TlsShared => (shared ??= tlsShared(rt, native()));
  let fastBuffer: (new (...args: unknown[]) => Uint8Array) | undefined;
  const FastBuffer = (): NonNullable<typeof fastBuffer> => {
    fastBuffer ??= Reflect.get(Object(requireBuiltin(rt, "internal/buffer")), "FastBuffer") as typeof fastBuffer;
    if (fastBuffer === undefined) throw new Error("internal/buffer has no FastBuffer");
    return fastBuffer;
  };
  const toBuffer = (bytes: Uint8Array): Uint8Array =>
    new (FastBuffer())(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const later = (wrap: AsyncWrap, run: () => void): void => loop.post(() => loop.callback(wrap, run));
  /**
   * Callback scopes open while a socket's read is fed through TLS. In Node the parent's read reaches
   * TLSWrap in C++, so each callback TLSWrap then makes is the outermost InternalCallbackScope and the
   * nextTick queue drains after it (between the onread calls of one ClearOut, say); one made while
   * guest code is on the stack does not drain it.
   */
  let feeding = 0;
  let scopes = 0;
  const ownerSymbol = rt.perIsolateSymbols["owner_symbol"];
  const pskSymbol = rt.perIsolateSymbols["onpskexchange_symbol"];
  const useSystemCa = (): boolean => rt.config.options.get("--use-system-ca") === true;

  class TLSWrap extends AsyncWrap {
    onread: unknown = undefined;
    onerror: unknown = undefined;
    onhandshakestart: unknown = undefined;
    onhandshakedone: unknown = undefined;
    onocspresponse: unknown = undefined;
    onnewsession: unknown = undefined;
    onkeylog: unknown = undefined;
    reading = false;
    readonly isStreamBase = true;
    readonly #parent: Parent;
    readonly #previousOnread: unknown;
    readonly #isServer: boolean;
    readonly #context: object;
    #mode: Mode;
    bytesRead = 0;
    bytesWritten = 0;

    // Real TLS: crypto_tls.h's members.
    #ssl = 0;
    #id = 0;
    /** Native calls in progress: destroySSL inside OpenSSL's callbacks frees the SSL after they return. */
    #inNative = 0;
    #freeAfterNative = 0;
    #started = false;
    #established = false;
    #eof = false;
    #shutdown = false;
    #writeSize = 0;
    #currentWrite: StreamRequest | undefined;
    #currentEmptyWrite: StreamRequest | undefined;
    #writeCallbackScheduled = false;
    #inDoWrite = false;
    #pendingCleartext: Uint8Array | undefined;
    #cycleDepth = 0;
    #hasActiveWriteIssuedByPrevListener: boolean;
    #error = "";
    readonly #hello = new ClientHelloParser();
    #helloBytes: Uint8Array[] = [];
    #waitingCertCb = false;
    #certCbRunning = false;
    #sessionCallbacks = false;
    #awaitingNewSession = false;
    #ocspResponse: Uint8Array | undefined;
    #userBuffer: Uint8Array | undefined;

    // The bridge.
    #servername: string | undefined;
    #alpn: readonly string[] = [];
    #bridgeStarted = false;
    /** Writes the guest issued before `start`, sent after the preamble as TLS sends them after the handshake. */
    #held: (() => number)[] = [];

    constructor(parent: Parent, context: object, isServer: boolean, hasActiveWrite: boolean) {
      super();
      this.#parent = parent;
      this.#context = context;
      this.#isServer = isServer;
      this.#hasActiveWriteIssuedByPrevListener = hasActiveWrite;
      // Servers are always inside the kernel: a guest can listen only on loopback or a Unix socket.
      this.#mode = isServer ? "real" : "pending";
      const entry = tls().contexts.get(context);
      if (entry === undefined) throw new TypeError("tls_wrap.wrap() needs a SecureContext");
      this.#id = tls().register(this.#callbacks());
      this.#ssl = this.#native(() => tls().openssl.call("oc_tls_new", entry.pointer, isServer ? 1 : 0, this.#id));
      if (this.#ssl === 0) {
        tls().unregister(this.#id);
        tls().openssl.fail();
      }
      if (isServer) this.#prepareContext();
      // StreamBase::AttachToObject and PushStreamListener: the parent's reads are this stream's input.
      this.#previousOnread = parent.onread;
      parent.onread = (buffer: unknown) => this.#onParentRead(buffer);
    }

    // --- Mode ------------------------------------------------------------------------------------

    /** The mode, decided on first need for a client (when its parent is connected). */
    #decide(): Mode {
      if (this.#mode !== "pending") return this.#mode;
      const peer: Record<string, unknown> = {};
      const named = this.#parent["getpeername"];
      let address: string | undefined;
      if (isCallable(named)) {
        if (Reflect.apply(named, this.#parent, [peer]) !== 0) return "pending";
        address = typeof peer["address"] === "string" ? peer["address"] : undefined;
      }
      this.#mode = tlsModeFor(address);
      if (this.#mode === "bridge") this.#release();
      else this.#prepareContext();
      return this.#mode;
    }

    /** A real connection needs its context's root store, which addRootCerts defers. */
    #prepareContext(): void {
      tls().contexts.get(this.#context)?.prepare();
    }

    #native<T>(fn: () => T): T {
      this.#inNative += 1;
      try {
        return fn();
      } finally {
        this.#inNative -= 1;
        if (this.#inNative === 0 && this.#freeAfterNative !== 0) {
          const pointer = this.#freeAfterNative;
          this.#freeAfterNative = 0;
          tls().openssl.call("oc_tls_free", pointer);
        }
      }
    }

    #call(name: `oc_${string}`, ...args: number[]): number {
      return this.#native(() => tls().openssl.call(name, ...args));
    }

    /** Frees the SSL; inside OpenSSL's callbacks, once the native call returns. */
    #release(): void {
      if (this.#ssl === 0) return;
      const pointer = this.#ssl;
      this.#ssl = 0;
      tls().unregister(this.#id);
      if (this.#inNative > 0) this.#freeAfterNative = pointer;
      else tls().openssl.call("oc_tls_free", pointer);
    }

    /** MakeCallback on this TLSWrap: guest code runs in the frame the TLSWrap was made in. */
    #make(name: string | symbol, args: readonly unknown[]): unknown {
      const fn: unknown = Reflect.get(this, name);
      if (!isCallable(fn)) return undefined;
      if (feeding === 0 || scopes > 0) return runInFrame(AsyncWrap.frameOf(this), () => Reflect.apply(fn, this, args));
      let result: unknown;
      scopes += 1;
      try {
        loop.callback(this, () => {
          result = Reflect.apply(fn, this, args);
        });
      } finally {
        scopes -= 1;
      }
      return result;
    }

    #setImmediate(run: () => void): void {
      later(this, run);
    }

    // --- StreamBase ------------------------------------------------------------------------------

    get fd(): number {
      return this.#parent.fd;
    }

    get writeQueueSize(): number {
      if (this.#mode === "bridge") return this.#parent.writeQueueSize;
      if (this.#ssl === 0) return 0;
      return tls().openssl.call("oc_tls_enc_out_pending", this.#ssl) + this.#writeSize;
    }

    getAsyncId(): number {
      return -1;
    }

    hasRef(): boolean {
      return this.#parent.hasRef();
    }

    readStart(): number {
      const mode = this.#decide();
      if (mode === "bridge") return this.#parent.readStart();
      if (!this.#eof) return this.#parent.readStart();
      return 0;
    }

    readStop(): number {
      return this.#parent.readStop();
    }

    /** TLSWrap::IsClosing: the underlying stream's StreamBase::IsClosing (uv_is_closing, or a JSStream's isClosing()). */
    [IS_CLOSING](): boolean {
      const parent = this.#parent as unknown as Record<PropertyKey, unknown>;
      const own = parent[IS_CLOSING];
      if (isCallable(own)) return Reflect.apply(own, parent, []) === true;
      const js = parent["isClosing"];
      return isCallable(js) ? Boolean(Reflect.apply(js, parent, [])) : false;
    }

    useUserBuffer(buffer: ArrayBufferView): void {
      if (this.#mode === "bridge") this.#parent.useUserBuffer(buffer);
      this.#userBuffer = bytesOf(buffer);
    }

    // Node 26's StreamBase writes: lib/ passes null for a WriteWrap made here (see jsWrite).
    writeBuffer(request: StreamRequest | null, data: ArrayBufferView): number | StreamRequest {
      return jsWrite(state, request, (req) =>
        this.#write(req, [bytesOf(data)], () => this.#parent.writeBuffer(req, data) as number)
      );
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
      return jsWrite(state, request, (req) =>
        this.#write(req, parts, () => this.#parent.writev(req, chunks, allBuffers) as number)
      );
    }

    writeUtf8String(request: StreamRequest | null, value: string): number | StreamRequest {
      return jsWrite(state, request, (req) =>
        this.#write(req, [encodeString(value, "utf8")], () => this.#parent.writeUtf8String(req, value) as number)
      );
    }

    writeLatin1String(request: StreamRequest | null, value: string): number | StreamRequest {
      return jsWrite(state, request, (req) =>
        this.#write(req, [encodeString(value, "latin1")], () => this.#parent.writeLatin1String(req, value) as number)
      );
    }

    writeAsciiString(request: StreamRequest | null, value: string): number | StreamRequest {
      return jsWrite(state, request, (req) =>
        this.#write(req, [encodeString(value, "ascii")], () => this.#parent.writeAsciiString(req, value) as number)
      );
    }

    writeUcs2String(request: StreamRequest | null, value: string): number | StreamRequest {
      return jsWrite(state, request, (req) =>
        this.#write(req, [encodeString(value, "utf16le")], () => this.#parent.writeUcs2String(req, value) as number)
      );
    }

    /** StreamBase::Write over DoWrite, which TLSWrap always completes asynchronously. */
    #write(request: StreamRequest, parts: Uint8Array[], bridged: () => number): number {
      const mode = this.#decide();
      if (mode === "bridge") return this.#bridgeSend(request, bridged);
      const length = parts.reduce((sum, part) => sum + part.byteLength, 0);
      const err = this.#doWrite(request, parts, length);
      state[STREAM_STATE.kBytesWritten] = length;
      state[STREAM_STATE.kLastWriteWasAsync] = err === 0 ? 1 : 0;
      if (err !== 0 && this.#error !== "") {
        request.error = this.#error;
        this.#error = "";
      }
      if (err === 0) this.bytesWritten += length;
      return err;
    }

    shutdown(request: StreamRequest): number {
      const mode = this.#decide();
      if (mode === "bridge") return this.#bridgeSend(request, () => this.#parent.shutdown(request), true);
      // DoShutdown: close_notify, then the parent's shutdown after the bytes queued before it.
      if (this.#ssl !== 0) this.#call("oc_tls_shutdown", this.#ssl);
      this.#shutdown = true;
      this.#encOut();
      return this.#parent.shutdown(request);
    }

    // --- The state machine (crypto_tls.cc) ---------------------------------------------------------

    #onParentRead(buffer: unknown): void {
      // Only a read the loop delivers (a socket's) has no guest code below it.
      const fromLoop = this.#parent instanceof StreamHandle;
      if (fromLoop) feeding += 1;
      try {
        this.#feed(buffer);
      } finally {
        if (fromLoop) feeding -= 1;
      }
    }

    #feed(buffer: unknown): void {
      const nread = state[STREAM_STATE.kReadBytesOrError] ?? 0;
      const offset = state[STREAM_STATE.kArrayBufferOffset] ?? 0;
      const mode = this.#decide();
      if (mode === "bridge") {
        // The relay already removed the TLS: the parent's reads are this stream's reads.
        if (nread > 0) this.bytesRead += nread;
        this.#make("onread", [buffer]);
        return;
      }
      const bytes = nread > 0 && buffer instanceof ArrayBuffer ? new Uint8Array(buffer, offset, nread) : undefined;
      this.#onStreamRead(nread, bytes);
    }

    #onStreamRead(nread: number, bytes: Uint8Array | undefined): void {
      if (this.#eof) return;
      if (nread < 0) {
        this.#clearOut();
        if (nread === UV_EOF) this.#eof = true;
        this.#emitRead(nread);
        return;
      }
      if (this.#ssl === 0 || bytes === undefined) return;
      const openssl = tls().openssl;
      openssl.scoped((a) => openssl.call("oc_tls_enc_in", this.#ssl, a.bytes(bytes), bytes.byteLength));
      if (!this.#hello.ended) {
        this.#helloBytes.push(bytes.slice());
        const all = new Uint8Array(this.#helloBytes.reduce((sum, part) => sum + part.byteLength, 0));
        let at = 0;
        for (const part of this.#helloBytes) {
          all.set(part, at);
          at += part.byteLength;
        }
        this.#hello.parse(all);
        return;
      }
      this.#cycle();
    }

    #cycle(): void {
      if (++this.#cycleDepth > 1) return;
      for (; this.#cycleDepth > 0; this.#cycleDepth--) {
        this.#clearIn();
        this.#clearOut();
        this.#encOut();
      }
    }

    #emitRead(nread: number, bytes?: Uint8Array): void {
      if (nread > 0) this.bytesRead += nread;
      let buffer: ArrayBuffer | undefined;
      if (bytes !== undefined && this.#userBuffer === undefined) buffer = bytes.slice().buffer;
      else if (bytes !== undefined && this.#userBuffer !== undefined) this.#userBuffer.set(bytes);
      state[STREAM_STATE.kReadBytesOrError] = nread;
      state[STREAM_STATE.kArrayBufferOffset] = 0;
      const next = this.#make("onread", [buffer]);
      // CustomBufferJSListener: the callback may return the buffer the next read goes into.
      if (this.#userBuffer !== undefined && next instanceof Uint8Array) this.#userBuffer = next;
    }

    #encOut(): void {
      if (!this.#hello.ended) return;
      if (this.#writeSize !== 0) return;
      if (this.#awaitingNewSession) return;
      if (this.#hasActiveWriteIssuedByPrevListener) return;
      if (this.#established && this.#currentWrite !== undefined) this.#writeCallbackScheduled = true;
      if (this.#ssl === 0) return;
      const openssl = tls().openssl;
      const pending = openssl.call("oc_tls_enc_out_pending", this.#ssl);
      if (pending === 0) {
        if (this.#pendingCleartext === undefined || this.#pendingCleartext.byteLength === 0) {
          if (!this.#inDoWrite) this.#invokeQueued(0);
          // Inside DoWrite the write is not flushed yet: Node completes it on the next turn.
          else this.#setImmediate(() => this.#invokeQueued(0));
        }
        return;
      }
      const data = openssl.scoped((a) => {
        const into = a.alloc(pending);
        const taken = openssl.call("oc_tls_enc_out_take", this.#ssl, into, pending);
        return openssl.native.view(into, Math.max(taken, 0)).slice();
      });
      this.#writeSize = data.byteLength;
      const request = { oncomplete: (status: number) => this.#onStreamAfterWrite(status) };
      const err = this.#parent.writeBuffer(request, toBuffer(data)) as number;
      if (err !== 0) {
        this.#invokeQueued(err);
        return;
      }
      // A write the parent finished at once: TLS cannot take that synchronously, so it finishes on the next turn.
      if (state[STREAM_STATE.kLastWriteWasAsync] === 0) this.#setImmediate(() => this.#onStreamAfterWrite(0));
    }

    #onStreamAfterWrite(status: number): void {
      if (this.#currentEmptyWrite !== undefined) {
        const finishing = this.#currentEmptyWrite;
        this.#currentEmptyWrite = undefined;
        this.#done(finishing, status);
        return;
      }
      if (this.#ssl === 0) status = UV_ECANCELED;
      if (status !== 0) {
        if (this.#shutdown) return;
        this.#invokeQueued(status);
        return;
      }
      this.#clearIn();
      this.#writeSize = 0;
      this.#encOut();
    }

    #invokeQueued(status: number, error?: string): void {
      if (!this.#writeCallbackScheduled) return;
      const current = this.#currentWrite;
      if (current === undefined) return;
      this.#currentWrite = undefined;
      this.#done(current, status, error);
    }

    /** WriteWrap::Done, reported as ReportWritesToJSStreamListener does. */
    #done(request: StreamRequest, status: number, error?: string): void {
      const oncomplete = request.oncomplete;
      // A WriteWrap lib/ has not been handed yet keeps the status for lib/ to replay.
      if (!isCallable(oncomplete)) (request as { writeStatus?: unknown }).writeStatus = status;
      if (isCallable(oncomplete))
        runInFrame(AsyncWrap.frameOf(this), () => Reflect.apply(oncomplete, request, [status, this, error]));
    }

    #sslError(): { error: Error | undefined; message: string } {
      const openssl = tls().openssl;
      openssl.call("oc_tls_error", this.#ssl);
      const [message = "", library = "", func = "", reason = "", details = "0"] = latin1(openssl.takeOut()).split("\0");
      if (details !== "1") return { error: undefined, message };
      const error = new Error(message);
      const fields: Record<string, string> = {};
      if (library !== "") fields["library"] = library;
      if (func !== "") fields["function"] = func;
      fields["reason"] = reason;
      fields["code"] = `ERR_SSL_${reason.replace(/ /g, "_").toUpperCase()}`;
      Object.assign(error, fields);
      return { error, message };
    }

    #clearOut(): void {
      if (!this.#hello.ended) return;
      if (this.#eof) return;
      if (this.#ssl === 0) return;
      const openssl = tls().openssl;
      let read = 0;
      for (;;) {
        const chunk = openssl.scoped((a) => {
          const into = a.alloc(CLEAR_OUT_CHUNK);
          read = this.#call("oc_tls_read", this.#ssl, into, CLEAR_OUT_CHUNK);
          return read > 0 ? openssl.native.view(into, read).slice() : undefined;
        });
        if (chunk === undefined) break;
        let current = 0;
        while (current < chunk.byteLength) {
          const avail =
            this.#userBuffer === undefined
              ? chunk.byteLength - current
              : Math.min(this.#userBuffer.byteLength, chunk.byteLength - current);
          this.#emitRead(avail, chunk.subarray(current, current + avail));
          // The guest can destroy the connection in its read callback.
          if (this.#ssl === 0) return;
          current += avail;
        }
      }
      const err = -read;
      if (err === SSL_ERROR.ZERO_RETURN) {
        if (!this.#eof) {
          this.#eof = true;
          this.#emitRead(UV_EOF);
        }
        return;
      }
      if (err !== SSL_ERROR.SSL && err !== SSL_ERROR.SYSCALL) return;
      const { error } = this.#sslError();
      if (error === undefined) return;
      // A TLS alert in enc_out goes out before the connection is torn down.
      if (openssl.call("oc_tls_enc_out_pending", this.#ssl) !== 0) this.#encOut();
      this.#make("onerror", [error]);
    }

    #clearIn(): void {
      if (!this.#hello.ended) return;
      if (this.#ssl === 0) return;
      const data = this.#pendingCleartext;
      if (data === undefined || data.byteLength === 0) return;
      this.#pendingCleartext = undefined;
      const openssl = tls().openssl;
      const written = openssl.scoped((a) => this.#call("oc_tls_write", this.#ssl, a.bytes(data), data.byteLength));
      if (written > 0) return;
      const err = -written;
      if (err === SSL_ERROR.SSL || err === SSL_ERROR.SYSCALL) {
        this.#writeCallbackScheduled = true;
        this.#invokeQueued(UV_EPROTO, this.#sslError().message);
        return;
      }
      this.#pendingCleartext = data;
    }

    #doWrite(request: StreamRequest, parts: readonly Uint8Array[], length: number): number {
      if (this.#ssl === 0) {
        this.#error = "Write after DestroySSL";
        return UV_EPROTO;
      }
      if (length === 0) {
        this.#clearOut();
        if (this.#ssl !== 0 && tls().openssl.call("oc_tls_enc_out_pending", this.#ssl) === 0) {
          this.#currentEmptyWrite = request;
          const inner = { oncomplete: (status: number) => this.#onStreamAfterWrite(status) };
          const err = this.#parent.writeBuffer(inner, new Uint8Array(0));
          if (err === 0 && state[STREAM_STATE.kLastWriteWasAsync] === 0)
            this.#setImmediate(() => this.#onStreamAfterWrite(0));
          return 0;
        }
      }
      this.#currentWrite = request;
      if (length === 0) {
        this.#encOut();
        return 0;
      }
      let data: Uint8Array;
      if (parts.length === 1 && parts[0] !== undefined) {
        data = parts[0];
      } else {
        data = new Uint8Array(length);
        let at = 0;
        for (const part of parts) {
          data.set(part, at);
          at += part.byteLength;
        }
      }
      const openssl = tls().openssl;
      const written = openssl.scoped((a) => this.#call("oc_tls_write", this.#ssl, a.bytes(data), data.byteLength));
      if (written <= 0) {
        const err = -written;
        if (err === SSL_ERROR.SSL || err === SSL_ERROR.SYSCALL) {
          this.#currentWrite = undefined;
          return UV_EPROTO;
        }
        // Not encrypted yet (the handshake is under way): ClearIn writes it later.
        this.#pendingCleartext = data.slice();
      }
      this.#inDoWrite = true;
      this.#encOut();
      this.#inDoWrite = false;
      return 0;
    }

    // --- OpenSSL's callbacks -----------------------------------------------------------------------

    #callbacks(): TlsCallbacks {
      return {
        info: (start, done) => {
          if (start) this.#make("onhandshakestart", [loop.now()]);
          if (done) {
            this.#established = true;
            this.#make("onhandshakedone", []);
          }
        },
        newSession: (sessionId, session) => {
          if (!this.#sessionCallbacks) return;
          if (this.#isServer) this.#awaitingNewSession = true;
          this.#make("onnewsession", [toBuffer(sessionId), toBuffer(session)]);
        },
        certCb: () => {
          if (!this.#isServer || !this.#waitingCertCb) return 1;
          if (this.#certCbRunning) return -1;
          this.#certCbRunning = true;
          const openssl = tls().openssl;
          const ocsp = openssl.call("oc_tls_cert_cb_info", this.#ssl) === 1;
          const info = { servername: latin1(openssl.takeOut()), OCSPRequest: ocsp };
          this.#make("oncertcb", [info]);
          return this.#certCbRunning ? -1 : 1;
        },
        alpnSelect: (protocols) => {
          const result = this.#make("ALPNCallback", [toBuffer(protocols)]);
          return typeof result === "number" ? result : -1;
        },
        keylog: (line) => {
          const withNewline = new Uint8Array(line.byteLength + 1);
          withNewline.set(line);
          withNewline[line.byteLength] = 0x0a;
          this.#make("onkeylog", [toBuffer(withNewline)]);
        },
        sni: (servername) => {
          const owner = ownerSymbol === undefined ? undefined : (Reflect.get(this, ownerSymbol) as unknown);
          if (typeof owner !== "object" || owner === null) return SSL_TLSEXT_ERR_NOACK;
          Reflect.set(owner, "servername", servername);
          const context: unknown = Reflect.get(this, "sni_context");
          if (typeof context !== "object" || context === null) return SSL_TLSEXT_ERR_NOACK;
          const entry = tls().contexts.get(context);
          if (entry === undefined) {
            this.#make("onerror", [new TypeError("Invalid SNI context")]);
            return SSL_TLSEXT_ERR_NOACK;
          }
          entry.prepare();
          tls().openssl.call("oc_tls_switch_context", this.#ssl, entry.pointer);
          return SSL_TLSEXT_ERR_OK;
        },
        ocsp: (response) => {
          if (!this.#isServer) {
            this.#make("onocspresponse", [response === null ? null : toBuffer(response)]);
            return 1;
          }
          const staple = this.#ocspResponse;
          if (staple === undefined) return 0;
          this.#ocspResponse = undefined;
          const openssl = tls().openssl;
          openssl.scoped((a) => openssl.call("oc_tls_staple_ocsp", this.#ssl, a.bytes(staple), staple.byteLength));
          return 1;
        },
        psk: (server, text, maxPsk, maxIdentity, pskOut, identityOut) => {
          if (pskSymbol === undefined) return -1;
          const openssl = tls().openssl;
          if (server) {
            const result = this.#make(pskSymbol, [text ?? "", maxPsk]);
            if (!ArrayBuffer.isView(result)) return -1;
            const psk = bytesOf(result);
            if (psk.byteLength > maxPsk) return -1;
            openssl.native.view(pskOut, psk.byteLength).set(psk);
            return psk.byteLength;
          }
          const result = this.#make(pskSymbol, [text, maxPsk, maxIdentity]);
          if (typeof result !== "object" || result === null) return -1;
          const psk: unknown = Reflect.get(result, "psk");
          const identity: unknown = Reflect.get(result, "identity");
          if (!ArrayBuffer.isView(psk) || typeof identity !== "string") return -1;
          const pskBytes = bytesOf(psk);
          const identityBytes = new TextEncoder().encode(identity);
          if (pskBytes.byteLength > maxPsk || identityBytes.byteLength > maxIdentity) return -1;
          openssl.native.view(identityOut, identityBytes.byteLength).set(identityBytes);
          openssl.native.view(pskOut, pskBytes.byteLength).set(pskBytes);
          return pskBytes.byteLength;
        }
      };
    }

    // --- TLSWrap's methods -------------------------------------------------------------------------

    receive(buffer: unknown): void {
      const bytes = bytesOf(buffer as ArrayBufferView);
      if (this.#decide() === "bridge") return;
      if (bytes.byteLength > 0 && this.#ssl !== 0) this.#onStreamRead(bytes.byteLength, bytes);
    }

    start(): void {
      const mode = this.#decide();
      if (mode === "bridge") return this.#bridgeStart();
      if (this.#started) throw new Error("tls_wrap: start() twice");
      this.#started = true;
      if (this.#isServer) throw new Error("tls_wrap: start() on a server");
      this.#clearOut();
      this.#encOut();
    }

    setVerifyMode(requestCert: unknown, rejectUnauthorized: unknown): void {
      if (this.#ssl === 0) return;
      this.#call(
        "oc_tls_set_verify_mode",
        this.#ssl,
        requestCert === true ? 1 : 0,
        rejectUnauthorized === true ? 1 : 0
      );
    }

    enableSessionCallbacks(): void {
      this.#sessionCallbacks = true;
      if (!this.#isServer) return;
      this.#hello.start(
        (hello: ClientHello) =>
          this.#make("onclienthello", [
            {
              sessionId: toBuffer(hello.sessionId),
              servername: hello.servername === undefined ? "" : latin1(hello.servername),
              tlsTicket: hello.hasTicket
            }
          ]),
        () => this.#cycle()
      );
    }

    enableKeylogCallback(): void {
      const entry = tls().contexts.get(this.#context);
      if (entry !== undefined) tls().openssl.call("oc_tls_enable_keylog", entry.pointer);
    }

    /** SSL_trace needs a stderr BIO, which this build cannot write to (HAVE_SSL_TRACE is 0). */
    enableTrace(): void {}

    destroySSL(): void {
      if (this.#ssl === 0 && this.#mode !== "bridge") return;
      this.#writeCallbackScheduled = true;
      this.#invokeQueued(UV_ECANCELED, "Canceled because of SSL destruction");
      this.#release();
      if (this.#parent.onread !== this.#previousOnread) this.#parent.onread = this.#previousOnread;
    }

    enableCertCb(): void {
      this.#waitingCertCb = true;
    }

    enableALPNCb(): void {
      if (this.#ssl !== 0) this.#call("oc_tls_enable_alpn_cb", this.#ssl);
    }

    endParser(): void {
      this.#hello.end();
    }

    loadSession(session: unknown): void {
      if (!ArrayBuffer.isView(session) || this.#ssl === 0) return;
      const bytes = bytesOf(session);
      const openssl = tls().openssl;
      openssl.scoped((a) => openssl.call("oc_tls_load_session", this.#ssl, a.bytes(bytes), bytes.byteLength));
    }

    newSessionDone(): void {
      this.#awaitingNewSession = false;
      this.#cycle();
    }

    certCbDone(): void {
      if (!this.#waitingCertCb || !this.#certCbRunning)
        throw new Error("tls_wrap: certCbDone() without a certificate callback");
      const context: unknown = Reflect.get(this, "sni_context");
      const entry = typeof context === "object" && context !== null ? tls().contexts.get(context) : undefined;
      if (entry !== undefined) {
        entry.prepare();
        if (this.#call("oc_tls_use_context", this.#ssl, entry.pointer, 1) === 0) tls().openssl.fail();
      } else if (typeof context === "object" && context !== null) {
        this.#make("onerror", [new TypeError("Invalid SNI context")]);
        return;
      }
      this.#certCbRunning = false;
      this.#waitingCertCb = false;
      this.#cycle();
    }

    setALPNProtocols(protocols: unknown): void {
      if (!(protocols instanceof Uint8Array)) throw new TypeError("Must give a Buffer as first argument");
      const names: string[] = [];
      for (let at = 0; at < protocols.byteLength; at += 1 + (protocols[at] ?? 0))
        names.push(latin1(protocols.subarray(at + 1, at + 1 + (protocols[at] ?? 0))));
      this.#alpn = names;
      if (this.#ssl === 0) return;
      const openssl = tls().openssl;
      openssl.scoped((a) => openssl.call("oc_tls_set_alpn", this.#ssl, a.bytes(protocols), protocols.byteLength));
    }

    getALPNNegotiatedProtocol(): string | false {
      if (this.#mode === "bridge") return this.#alpn.includes("http/1.1") ? "http/1.1" : false;
      if (this.#ssl === 0 || tls().openssl.call("oc_tls_alpn", this.#ssl) === 0) return false;
      return latin1(tls().openssl.takeOut());
    }

    setKeyCert(context: unknown): void {
      if (!this.#isServer) return;
      const entry = typeof context === "object" && context !== null ? tls().contexts.get(context) : undefined;
      if (entry === undefined) throw new TypeError("Must give a SecureContext as first argument");
      entry.prepare();
      if (this.#call("oc_tls_use_context", this.#ssl, entry.pointer, 0) === 0) tls().openssl.fail();
    }

    getServername(): string | false {
      if (this.#mode === "bridge") return this.#servername ?? false;
      if (this.#ssl === 0 || tls().openssl.call("oc_tls_get_servername", this.#ssl) === 0) return false;
      return latin1(tls().openssl.takeOut());
    }

    setServername(name: unknown): void {
      if (typeof name !== "string" || this.#started || this.#isServer)
        throw new Error("tls_wrap: setServername takes a string, on a client before start()");
      this.#servername = name;
      if (this.#ssl === 0) return;
      const openssl = tls().openssl;
      openssl.scoped((a) => openssl.call("oc_tls_set_servername", this.#ssl, a.string(name)));
    }

    setSession(session?: unknown): void {
      if (arguments.length < 1) throw codedError(TypeError, "ERR_MISSING_ARGS", "Session argument is mandatory");
      if (!ArrayBuffer.isView(session)) throw codedError(TypeError, "ERR_INVALID_ARG_TYPE", "Session must be a buffer");
      if (this.#ssl === 0) return;
      const bytes = bytesOf(session);
      const openssl = tls().openssl;
      const result = openssl.scoped((a) =>
        openssl.call("oc_tls_set_session", this.#ssl, a.bytes(bytes), bytes.byteLength)
      );
      if (result === -1) throw new Error("SSL_set_session error");
    }

    getSession(): Uint8Array | undefined {
      if (this.#ssl === 0 || tls().openssl.call("oc_tls_get_session", this.#ssl) === 0) return undefined;
      return toBuffer(tls().openssl.takeOut());
    }

    isSessionReused(): boolean {
      return this.#ssl !== 0 && tls().openssl.call("oc_tls_session_reused", this.#ssl) === 1;
    }

    getTLSTicket(): Uint8Array | undefined {
      if (this.#ssl === 0 || tls().openssl.call("oc_tls_ticket", this.#ssl) === 0) return undefined;
      return toBuffer(tls().openssl.takeOut());
    }

    verifyError(): Error | null {
      if (this.#mode === "bridge") return null;
      if (this.#ssl === 0) return null;
      const openssl = tls().openssl;
      const err = openssl.call("oc_tls_verify_error", this.#ssl);
      if (err === 0) return null;
      const [code = "", base = ""] = latin1(openssl.takeOut()).split("\0");
      let reason = base;
      if (reason === "") return null;
      const suggest =
        err === X509_V_ERR.UNABLE_TO_VERIFY_LEAF_SIGNATURE ||
        err === X509_V_ERR.DEPTH_ZERO_SELF_SIGNED_CERT ||
        (err === X509_V_ERR.UNABLE_TO_GET_ISSUER_CERT && !useSystemCa());
      if (suggest) reason += "; if the root CA is installed locally, try running Node.js with --use-system-ca";
      const error = new Error(reason);
      if (code !== "") Object.assign(error, { code });
      return error;
    }

    getCipher(): Record<string, string | undefined> | undefined {
      if (this.#mode === "bridge")
        return { name: "BROWSER_FETCH_BRIDGE", standardName: "BROWSER_FETCH_BRIDGE", version: "TLSv1.3" };
      if (this.#ssl === 0 || tls().openssl.call("oc_tls_cipher", this.#ssl) === 0) return undefined;
      const [name, standardName, version] = latin1(tls().openssl.takeOut())
        .split("\0")
        .map((value) => (value === "\x01" ? undefined : value));
      return { name, standardName, version };
    }

    getProtocol(): string {
      if (this.#mode === "bridge") return "TLSv1.3";
      if (this.#ssl === 0) throw new TypeError("tls_wrap: getProtocol() after destroySSL()");
      return tls().openssl.native.cString(tls().openssl.call("oc_tls_protocol", this.#ssl));
    }

    getEphemeralKeyInfo(): Record<string, unknown> | null {
      if (this.#mode === "bridge") return {};
      if (this.#isServer) return null;
      const info: Record<string, unknown> = { type: undefined, name: undefined, size: undefined };
      if (this.#ssl === 0) return info;
      const openssl = tls().openssl;
      openssl.scoped((a) => {
        const size = a.ints(1);
        const kind = openssl.call("oc_tls_ephemeral_key", this.#ssl, size);
        if (kind === 1) Object.assign(info, { type: "DH", size: openssl.native.i32(size) });
        if (kind === 2)
          Object.assign(info, { type: "ECDH", name: latin1(openssl.takeOut()), size: openssl.native.i32(size) });
        // Node 26: the negotiated group when the peer's key is none of those (X25519MLKEM768).
        if (kind === 3) Object.assign(info, { type: "TLSGroup", name: latin1(openssl.takeOut()) });
      });
      return info;
    }

    getFinished(): Uint8Array | undefined {
      if (this.#ssl === 0 || tls().openssl.call("oc_tls_finished", this.#ssl, 0) === 0) return undefined;
      return toBuffer(tls().openssl.takeOut());
    }

    getPeerFinished(): Uint8Array | undefined {
      if (this.#ssl === 0 || tls().openssl.call("oc_tls_finished", this.#ssl, 1) === 0) return undefined;
      return toBuffer(tls().openssl.takeOut());
    }

    getSharedSigalgs(): string[] {
      if (this.#ssl === 0) return [];
      tls().openssl.call("oc_tls_shared_sigalgs", this.#ssl);
      return latin1(tls().openssl.takeOut()).split("\0").slice(0, -1);
    }

    exportKeyingMaterial(length: unknown, label: unknown, context: unknown): Uint8Array {
      if (this.#mode === "bridge") throw codedError(Error, NOT_BRIDGED, "the fetch bridge has no TLS keys to export");
      if (typeof length !== "number" || typeof label !== "string")
        throw new Error("tls_wrap: exportKeyingMaterial(length, label[, context])");
      const openssl = tls().openssl;
      const labelBytes = new TextEncoder().encode(label);
      const contextBytes = context === undefined ? undefined : bytesOf(context as ArrayBufferView);
      const ok = openssl.scoped((a) =>
        openssl.call(
          "oc_tls_export_keying_material",
          this.#ssl,
          length,
          a.bytes(labelBytes),
          labelBytes.byteLength,
          contextBytes === undefined ? 0 : a.bytes(contextBytes),
          contextBytes === undefined ? -1 : contextBytes.byteLength
        )
      );
      if (ok === 0) openssl.fail();
      return toBuffer(openssl.takeOut());
    }

    renegotiate(): void {
      if (this.#mode === "bridge") throw codedError(Error, NOT_BRIDGED, "the fetch bridge cannot renegotiate");
      if (this.#call("oc_tls_renegotiate", this.#ssl) === 0) tls().openssl.fail();
    }

    setMaxSendFragment(size: unknown): number {
      if (this.#mode === "bridge") return 1;
      return this.#call("oc_tls_set_max_send_fragment", this.#ssl, Number(size) | 0);
    }

    requestOCSP(): void {
      if (this.#ssl !== 0) this.#call("oc_tls_request_ocsp", this.#ssl);
    }

    setOCSPResponse(response?: unknown): void {
      if (arguments.length < 1) throw codedError(TypeError, "ERR_MISSING_ARGS", "OCSP response argument is mandatory");
      if (!ArrayBuffer.isView(response))
        throw codedError(TypeError, "ERR_INVALID_ARG_TYPE", "OCSP response must be a buffer");
      this.#ocspResponse = bytesOf(response).slice();
    }

    enablePskCallback(): void {
      if (this.#ssl !== 0) this.#call("oc_tls_enable_psk", this.#ssl);
    }

    setPskIdentityHint(hint: unknown): void {
      if (typeof hint !== "string") throw new Error("tls_wrap: setPskIdentityHint takes a string");
      const openssl = tls().openssl;
      if (openssl.scoped((a) => openssl.call("oc_tls_set_psk_hint", this.#ssl, a.string(hint))) === 1) return;
      this.#make("onerror", [
        codedError(Error, "ERR_TLS_PSK_SET_IDENTITY_HINT_FAILED", "Failed to set PSK identity hint")
      ]);
    }

    writesIssuedByPrevListenerDone(): void {
      this.#hasActiveWriteIssuedByPrevListener = false;
      this.#encOut();
    }

    /** GetPeerCertificate: the legacy object, with its chain when `detailed`. */
    getPeerCertificate(detailed?: unknown): Record<string, unknown> | undefined {
      if (this.#mode === "bridge") return this.#bridgePeerCertificate(detailed === true);
      if (this.#ssl === 0) return undefined;
      const openssl = tls().openssl;
      if (openssl.call("oc_tls_peer_chain", this.#ssl, detailed === true ? 0 : 1) === 0) return undefined;
      const out = openssl.takeOut();
      const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
      const pointers = Array.from({ length: (out.byteLength - 1) / 4 }, (_, i) => view.getUint32(i * 4, true));
      const selfLoop = out[out.byteLength - 1] === 1;
      const x509 = this.#x509();
      try {
        const objects = pointers.map((pointer) => x509.legacyOf(pointer));
        for (let i = 0; i + 1 < objects.length; i += 1)
          (objects[i] as Record<string, unknown>)["issuerCertificate"] = objects[i + 1];
        const last = objects[objects.length - 1];
        if (selfLoop && last !== undefined) last["issuerCertificate"] = last;
        return objects[0];
      } finally {
        for (const pointer of pointers) openssl.call("oc_x509_free", pointer);
      }
    }

    /**
     * X509Certificate::GetPeerCert: the peer's certificate (on a server, SSL_get_peer_certificate;
     * on a client, the first of the peer chain) and, as its issuers, the rest of the chain as sent,
     * all one snapshot, so each issuer is that snapshot's next entry.
     */
    getPeerX509Certificate(): unknown {
      if (this.#mode === "bridge" || this.#ssl === 0) return undefined;
      const openssl = tls().openssl;
      if (openssl.call("oc_tls_peer_x509", this.#ssl) === 0) return undefined;
      const out = openssl.takeOut();
      const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
      const pointers = Array.from({ length: out.byteLength / 4 }, (_, i) => view.getUint32(i * 4, true));
      const x509 = this.#x509();
      const [leaf, ...issuers] = pointers;
      if (leaf === undefined) return undefined;
      const ders = issuers.map((pointer) => {
        try {
          return x509.derOf(pointer);
        } finally {
          openssl.call("oc_x509_free", pointer);
        }
      });
      return x509.newCertificate(leaf, ders);
    }

    /** HasPeerCertificate: whether SSL_get_peer_certificate has one (the peer chain's leaf, on a client). */
    hasPeerCertificate(): boolean {
      if (this.#mode === "bridge" || this.#ssl === 0) return false;
      const openssl = tls().openssl;
      if (openssl.call("oc_tls_peer_chain", this.#ssl, 1) === 0) return false;
      const out = openssl.takeOut();
      const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
      for (let i = 0; i + 4 <= out.byteLength - 1; i += 4) openssl.call("oc_x509_free", view.getUint32(i, true));
      return true;
    }

    getCertificate(): Record<string, unknown> | null | undefined {
      if (this.#mode === "bridge") return null;
      if (this.#ssl === 0) return undefined;
      const pointer = tls().openssl.call("oc_tls_own_x509", this.#ssl);
      if (pointer === 0) return undefined;
      try {
        return this.#x509().legacyOf(pointer);
      } finally {
        tls().openssl.call("oc_x509_free", pointer);
      }
    }

    getX509Certificate(): unknown {
      if (this.#mode === "bridge" || this.#ssl === 0) return undefined;
      const pointer = tls().openssl.call("oc_tls_own_x509", this.#ssl);
      return pointer === 0 ? undefined : this.#x509().newCertificate(pointer);
    }

    #x509(): TlsX509 {
      const module = x509Modules.get(tls());
      if (module === undefined) throw new Error("tls_wrap: internalBinding('crypto') was not loaded");
      return module;
    }

    // --- The fetch bridge --------------------------------------------------------------------------

    /** The handshake: announce the server to the relay, then report it done on a later turn. */
    #bridgeStart(): void {
      if (this.#bridgeStarted) return;
      this.#bridgeStarted = true;
      const entry = tls().contexts.get(this.#context);
      if (entry !== undefined && tls().openssl.call("oc_sc_has_identity", entry.pointer) === 1) {
        later(this, () =>
          this.#make("onerror", [
            codedError(
              Error,
              NOT_BRIDGED,
              "client certificates need TLS to the server itself; the browser's fetch, which reaches hosts outside the kernel, cannot present one"
            )
          ])
        );
        return;
      }
      this.#parent.writeLatin1String({}, `${TLS_BRIDGE_PREAMBLE}${this.#servername ?? ""}\n`);
      for (const write of this.#held.splice(0)) write();
      // A real handshake reads from the socket, which keeps the loop alive while the handle is ref'd.
      const holds = this.#parent.hasRef();
      if (holds) loop.ref(this);
      later(this, () => {
        if (holds) loop.unref(this);
        const done = this.onhandshakedone;
        if (isCallable(done)) Reflect.apply(done, this, []);
      });
    }

    /**
     * A write before `start` waits for the preamble. It reports itself asynchronous, so it must
     * complete through `oncomplete` even if the parent then takes it at once.
     */
    #bridgeSend(request: StreamRequest, write: () => number, completesAsync = false): number {
      if (this.#bridgeStarted) return write();
      state[STREAM_STATE.kBytesWritten] = 0;
      state[STREAM_STATE.kLastWriteWasAsync] = 1;
      this.#held.push(() => {
        const status = write();
        if (status === 0 && (completesAsync || state[STREAM_STATE.kLastWriteWasAsync] === 1)) return 0;
        later(this, () => {
          const oncomplete = request.oncomplete;
          if (isCallable(oncomplete)) Reflect.apply(oncomplete, request, [status, this, undefined]);
          else (request as { writeStatus?: unknown }).writeStatus = status;
        });
        return status;
      });
      return 0;
    }

    /** A certificate that names the server and says plainly that it is none: the browser checked the real one. */
    #bridgePeerCertificate(detailed: boolean): Record<string, unknown> {
      const peer: Record<string, unknown> = {};
      const named = this.#parent["getpeername"];
      if (isCallable(named)) Reflect.apply(named, this.#parent, [peer]);
      const names = [
        this.#servername === undefined ? undefined : `DNS:${this.#servername}`,
        typeof peer["address"] === "string" ? `IP Address:${peer["address"]}` : undefined
      ].filter((name) => name !== undefined);
      const cert: Record<string, unknown> = {
        subject: { CN: this.#servername ?? String(peer["address"] ?? "") },
        issuer: { O: TLS_BRIDGE_ISSUER },
        subjectaltname: names.join(", "),
        ca: false,
        valid_from: "Jan  1 00:00:00 1970 GMT",
        valid_to: "Dec 31 23:59:59 9999 GMT",
        serialNumber: "00",
        fingerprint: "",
        fingerprint256: "",
        fingerprint512: "",
        raw: toBuffer(new Uint8Array(0))
      };
      // Detailed certificates carry their chain; this one is its own issuer, as a self-signed one is.
      if (detailed) cert["issuerCertificate"] = cert;
      return cert;
    }
  }

  return {
    TLSWrap,
    HAVE_SSL_TRACE: 0,
    wrap(handle: unknown, context: unknown, isServer: unknown, hasActiveWrite: unknown): TLSWrap {
      if (typeof handle !== "object" || handle === null || !("isStreamBase" in handle))
        throw new TypeError("tls_wrap.wrap() needs a stream handle");
      if (typeof context !== "object" || context === null) throw new TypeError("tls_wrap.wrap() needs a SecureContext");
      return new TLSWrap(handle as Parent, context, isServer === true, hasActiveWrite === true);
    }
  };
}
