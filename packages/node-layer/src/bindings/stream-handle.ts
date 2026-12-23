// The libuv stream every descriptor-backed handle shares (pipe_wrap, tcp_wrap, tty_wrap): reads,
// a write queue drained on EPOLLOUT, shutdown once the queue drains, and the listening and
// connecting phases TCP and Unix-domain sockets go through. Readiness comes from the loop's
// parked epoll_pwait.
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { readIntOption } from "../../../protocol/src/sys/index.ts";
import type { SockAddr, Sys } from "../../../protocol/src/sys/index.ts";

import { isCallable } from "../builtins.ts";
import type { Loop } from "../loop.ts";
import type { Runtime } from "../runtime.ts";
import { bytesOf, encodeString, encodingNamed } from "./buffer.ts";
import { AsyncWrap, asResource } from "./async-wrap.ts";

const { epoll: EPOLL, fcntl: F, open: O, socket: SO } = SYSCALL_FLAGS;
const READ_SIZE = 65536;
/** uv__read reads at most this many times per readiness report before yielding. */
const READS_PER_WAKE = 32;
export const UV_EOF = -4095;

/** src/stream_base.h `StreamBaseStateFields` (Node 26 adds kLastWriteErr). */
export const STREAM_STATE = {
  kReadBytesOrError: 0,
  kArrayBufferOffset: 1,
  kBytesWritten: 2,
  kLastWriteWasAsync: 3,
  kLastWriteErr: 4
} as const;

/** What every stream handle in one process shares: the kernel, the loop, and `streamBaseState`. */
export type StreamContext = { readonly sys: Sys; readonly loop: Loop; readonly state: Int32Array };

const contexts = new WeakMap<Runtime, StreamContext>();

export function streamContext(rt: Runtime): StreamContext {
  let context = contexts.get(rt);
  if (context === undefined) {
    context = { sys: rt.kernel.sys, loop: rt.loop, state: new Int32Array(5) };
    contexts.set(rt, context);
  }
  return context;
}

/** A request object Node's JS creates (`WriteWrap`, `ShutdownWrap`, `*ConnectWrap`) and the handle completes. */
export type StreamRequest = { oncomplete?: unknown; handle?: unknown; error?: unknown };

/**
 * stream_wrap.cc's WriteWrap: Node 26 pre-creates the fields lib/ attaches, null until it does;
 * `writeStatus` holds a completion that came before lib/ attached `oncomplete`.
 */
export class WriteWrap extends AsyncWrap {
  oncomplete: unknown = null;
  callback: unknown = null;
  handle: unknown = null;
  async = false;
  bytes = 0;
  buffer: unknown = null;
  writeStatus: unknown = null;
}

/**
 * Node 26 StreamBase::Write and FinishWrite for a write lib/ starts. lib/ passes its own request
 * object (child_process IPC, http2's socket writes) or, from stream_base_commons, none: then a
 * WriteWrap is made, and handed back only when the write went asynchronous; a write that finished
 * or failed at once returns its status. kLastWriteErr records the status either way.
 */
export function jsWrite(
  state: Int32Array,
  request: unknown,
  write: (request: StreamRequest) => number
): number | StreamRequest {
  const lazy = (typeof request !== "object" && typeof request !== "function") || request === null;
  const req = lazy ? new WriteWrap() : (request as StreamRequest);
  state[STREAM_STATE.kLastWriteWasAsync] = 0;
  const err = write(req);
  state[STREAM_STATE.kLastWriteErr] = err;
  if (lazy && err === 0 && state[STREAM_STATE.kLastWriteWasAsync] !== 0) return req;
  return err;
}

/**
 * ReportWritesToJSStreamListener::OnStreamAfterReqFinished: the request's oncomplete, to call with
 * (status, handle, undefined); or, when lib/ has not attached it yet (the request finished inside
 * the write call), undefined, with the status kept in `writeStatus` for lib/ to replay.
 */
export function completionOf(request: StreamRequest, status: number): Function | undefined {
  const oncomplete = request.oncomplete;
  if (isCallable(oncomplete)) return oncomplete;
  (request as { writeStatus?: unknown }).writeStatus = status;
  return undefined;
}

/** The result of a syscall as libuv reports it: 0, or a negative errno. */
export function uvResult(call: () => unknown): number {
  try {
    call();
    return 0;
  } catch (error) {
    if (error instanceof SyscallError) return -error.errno;
    throw error;
  }
}

type PendingWrite = { bytes: Uint8Array; readonly request: StreamRequest };

/**
 * `idle`: no descriptor, or one that is only bound. `stream`: connected, accepted, or opened over
 * an existing descriptor; reads and writes are allowed.
 */
type Phase =
  | { readonly kind: "idle" }
  | { readonly kind: "listening" }
  | { readonly kind: "connecting"; readonly request: StreamRequest }
  | { readonly kind: "stream" }
  | { readonly kind: "closed" };

/** A libuv stream over one non-blocking descriptor. Subclasses add the address family's calls. */
/**
 * StreamBase::IsClosing, which native consumers of a stream (an Http2Session) ask and JS cannot see:
 * LibuvStreamWrap answers uv_is_closing, so true once close() ran. Other StreamBase kinds may define it.
 */
export const IS_CLOSING = Symbol("StreamBase::IsClosing");

export class StreamHandle extends AsyncWrap {
  readonly isStreamBase = true;
  /** Owned by lib/: set before `readStart` and cleared before `readStop` for backpressure. */
  reading = false;
  onread: unknown = undefined;
  onconnection: unknown = undefined;
  bytesRead = 0;
  bytesWritten = 0;
  writeQueueSize = 0;
  protected readonly ctx: StreamContext;
  #fd = -1;
  #socket = false;
  #phase: Phase = { kind: "idle" };
  #wantRead = false;
  #refed = true;
  #writes: PendingWrite[] = [];
  #shutdown: StreamRequest | undefined;
  /** An error libuv defers from bind to listen or connect, as it does EADDRINUSE. */
  #delayedError = 0;
  #watched = 0;
  #userBuffer: Uint8Array | undefined;
  readonly #ready = (events: number): void => this.#onReady(events);

  constructor(context: StreamContext) {
    super();
    this.ctx = context;
  }

  get fd(): number {
    return this.#fd;
  }

  /** Adopts an existing descriptor as a connected stream, as uv_pipe_open and uv_tcp_open do. */
  open(fd: number): number {
    this.#fd = fd;
    this.#phase = { kind: "stream" };
    return this.setBlocking(false);
  }

  setBlocking(blocking: boolean): number {
    const { sys } = this.ctx;
    return uvResult(() => {
      const flags = sys.fcntl(this.#fd, F.F_GETFL, 0);
      sys.fcntl(this.#fd, F.F_SETFL, blocking ? flags & ~O.O_NONBLOCK : flags | O.O_NONBLOCK);
    });
  }

  readStart(): number {
    if (this.#phase.kind === "closed") return -ERRNO.EINVAL;
    this.#wantRead = true;
    this.#update();
    return 0;
  }

  readStop(): number {
    this.#wantRead = false;
    this.#update();
    return 0;
  }

  /** Reads land in `buffer` and `onread` gets no ArrayBuffer, as CustomBufferJSListener does. */
  useUserBuffer(buffer: ArrayBufferView): void {
    this.#userBuffer = bytesOf(buffer);
  }

  writeBuffer(request: StreamRequest | null, data: ArrayBufferView): number | StreamRequest {
    return jsWrite(this.ctx.state, request, (req) => this.#write(req, bytesOf(data)));
  }

  writev(request: StreamRequest | null, chunks: readonly unknown[], allBuffers: boolean): number | StreamRequest {
    return jsWrite(this.ctx.state, request, (req) => this.#writev(req, chunks, allBuffers));
  }

  #writev(request: StreamRequest, chunks: readonly unknown[], allBuffers: boolean): number {
    const parts: Uint8Array[] = [];
    if (allBuffers) {
      for (const chunk of chunks) if (ArrayBuffer.isView(chunk)) parts.push(bytesOf(chunk));
    } else {
      for (let i = 0; i < chunks.length; i += 2) {
        const chunk = chunks[i];
        if (ArrayBuffer.isView(chunk)) parts.push(bytesOf(chunk));
        else parts.push(encodeString(String(chunk), encodingNamed(String(chunks[i + 1]))));
      }
    }
    if (parts.length === 1 && parts[0] !== undefined) return this.#write(request, parts[0]);
    const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
    let at = 0;
    for (const part of parts) {
      joined.set(part, at);
      at += part.byteLength;
    }
    return this.#write(request, joined);
  }

  writeUtf8String(request: StreamRequest | null, value: string): number | StreamRequest {
    return jsWrite(this.ctx.state, request, (req) => this.#write(req, encodeString(value, "utf8")));
  }

  writeLatin1String(request: StreamRequest | null, value: string): number | StreamRequest {
    return jsWrite(this.ctx.state, request, (req) => this.#write(req, encodeString(value, "latin1")));
  }

  writeAsciiString(request: StreamRequest | null, value: string): number | StreamRequest {
    return jsWrite(this.ctx.state, request, (req) => this.#write(req, encodeString(value, "ascii")));
  }

  writeUcs2String(request: StreamRequest | null, value: string): number | StreamRequest {
    return jsWrite(this.ctx.state, request, (req) => this.#write(req, encodeString(value, "utf16le")));
  }

  /** As uv_shutdown: completes once the write queue drains, after `shutdown(SHUT_WR)` on a socket. */
  shutdown(request: StreamRequest): number {
    if (this.#phase.kind !== "stream" || this.#shutdown !== undefined) return -ERRNO.ENOTCONN;
    this.#shutdown = request;
    if (this.#writes.length === 0) this.#finishShutdown();
    this.#update();
    return 0;
  }

  [IS_CLOSING](): boolean {
    return this.#phase.kind === "closed";
  }

  /** As uv_close: pending requests complete with ECANCELED, then `callback` runs on a later turn. */
  close(callback?: unknown): void {
    if (this.#phase.kind === "closed") return;
    const { loop, sys } = this.ctx;
    const connecting = this.#phase.kind === "connecting" ? this.#phase.request : undefined;
    this.#phase = { kind: "closed" };
    this.#wantRead = false;
    if (connecting !== undefined) this.#completeConnect(connecting, -ERRNO.ECANCELED);
    for (const write of this.#writes) this.#complete(write.request, -ERRNO.ECANCELED);
    this.#writes = [];
    this.writeQueueSize = 0;
    if (this.#shutdown !== undefined) this.#complete(this.#shutdown, -ERRNO.ECANCELED);
    this.#shutdown = undefined;
    this.#update();
    // libuv never closes descriptors 0 to 2 (uv__stream_close).
    if (this.#fd > 2) uvResult(() => sys.close(this.#fd));
    this.closed();
    if (isCallable(callback)) loop.post(() => loop.callback(this, () => callback.call(this)));
  }

  ref(): void {
    this.#refed = true;
    this.#update();
  }

  unref(): void {
    this.#refed = false;
    this.#update();
  }

  hasRef(): boolean {
    return this.#refed;
  }

  getAsyncId(): number {
    return -1;
  }

  fchmod(): number {
    return 0;
  }

  /** As uv_listen: a bind error libuv deferred surfaces here. */
  listen(backlog: number): number {
    if (this.#delayedError !== 0) return this.#delayedError;
    if (this.#fd < 0) return -ERRNO.EINVAL;
    const fd = this.#fd;
    const failed = uvResult(() => this.ctx.sys.listen(fd, backlog));
    if (failed !== 0) return failed;
    this.#phase = { kind: "listening" };
    this.#update();
    return 0;
  }

  /** The handle's descriptor, made on first use as a non-blocking stream socket of `domain`. */
  protected socketOf(domain: number): number {
    if (this.#fd >= 0) return this.#fd;
    try {
      this.#fd = this.ctx.sys.socket(domain, SO.SOCK_STREAM | SO.SOCK_NONBLOCK | SO.SOCK_CLOEXEC, 0);
    } catch (error) {
      if (error instanceof SyscallError) return -error.errno;
      throw error;
    }
    this.#socket = true;
    return this.#fd;
  }

  /** Binds `addr`; with `deferInUse`, EADDRINUSE waits for listen or connect, as uv__tcp_bind defers it. */
  protected bindTo(fd: number, addr: SockAddr, deferInUse: boolean): number {
    const failed = uvResult(() => this.ctx.sys.bind(fd, addr));
    if (failed === -ERRNO.EADDRINUSE && deferInUse) {
      this.#delayedError = failed;
      return 0;
    }
    return failed;
  }

  /**
   * Starts a non-blocking connect. A refusal, and with `deferErrors` any error, completes the
   * request on a later turn as uv__tcp_connect and uv_pipe_connect2 do; other errors return now.
   */
  protected connectTo(request: StreamRequest, fd: number, addr: SockAddr, deferErrors: boolean): number {
    let failed = this.#delayedError;
    if (failed === 0) {
      failed = uvResult(() => this.ctx.sys.connect(fd, addr));
      if (failed === -ERRNO.EINPROGRESS) failed = 0;
      else if (failed !== 0 && failed !== -ERRNO.ECONNREFUSED && !deferErrors) return failed;
    }
    this.#phase = { kind: "connecting", request };
    if (failed !== 0) this.#finishConnect(failed);
    else this.#update();
    return 0;
  }

  /** A handle of the same kind for a descriptor accept4 returned. */
  protected peer(): StreamHandle {
    throw new Error(`${this.constructor.name} cannot accept connections`);
  }

  /** Runs once after the descriptor closed. */
  protected closed(): void {}

  #adopt(fd: number): this {
    // ConnectionWrap::OnConnection makes the client outside any callback scope.
    this.detachFrame();
    this.#fd = fd;
    this.#socket = true;
    this.#phase = { kind: "stream" };
    return this;
  }

  #write(request: StreamRequest, bytes: Uint8Array): number {
    const { state } = this.ctx;
    if (this.#phase.kind !== "stream") return -ERRNO.EBADF;
    state[STREAM_STATE.kBytesWritten] = bytes.byteLength;
    if (this.#writes.length === 0) {
      const written = this.#send(bytes);
      if (written < 0) return written;
      if (written === bytes.byteLength) {
        state[STREAM_STATE.kLastWriteWasAsync] = 0;
        return 0;
      }
      this.#writes.push({ bytes: bytes.subarray(written), request });
      this.writeQueueSize += bytes.byteLength - written;
    } else {
      this.#writes.push({ bytes, request });
      this.writeQueueSize += bytes.byteLength;
    }
    state[STREAM_STATE.kLastWriteWasAsync] = 1;
    this.#update();
    return 0;
  }

  /** Bytes the kernel took now, or a negative uv error. EPIPE needs SIGPIPE ignored, as Node's startup does. */
  #send(bytes: Uint8Array): number {
    let written: number;
    try {
      written = this.ctx.sys.write(this.#fd, bytes);
    } catch (error) {
      if (!(error instanceof SyscallError)) throw error;
      return error.errno === ERRNO.EAGAIN ? 0 : -error.errno;
    }
    this.bytesWritten += written;
    return written;
  }

  #flush(): void {
    while (this.#writes.length > 0) {
      const head = this.#writes[0];
      if (head === undefined) break;
      const written = this.#send(head.bytes);
      if (written < 0) {
        this.#writes.shift();
        this.writeQueueSize -= head.bytes.byteLength;
        this.#complete(head.request, written);
        continue;
      }
      this.writeQueueSize -= written;
      if (written < head.bytes.byteLength) {
        head.bytes = head.bytes.subarray(written);
        break;
      }
      this.#writes.shift();
      this.#complete(head.request, 0);
    }
    if (this.#writes.length === 0 && this.#shutdown !== undefined) this.#finishShutdown();
  }

  #finishShutdown(): void {
    const request = this.#shutdown;
    if (request === undefined) return;
    this.#shutdown = undefined;
    const fd = this.#fd;
    this.#complete(request, this.#socket ? uvResult(() => this.ctx.sys.shutdown(fd, SO.SHUT_WR)) : 0);
  }

  #complete(request: StreamRequest, status: number): void {
    const { loop } = this.ctx;
    loop.post(() => {
      const oncomplete = completionOf(request, status);
      if (oncomplete !== undefined)
        loop.callback(asResource(request), () => Reflect.apply(oncomplete, request, [status, this, undefined]));
    });
  }

  #finishConnect(status: number): void {
    const phase = this.#phase;
    if (phase.kind !== "connecting") return;
    this.#phase = status === 0 ? { kind: "stream" } : { kind: "idle" };
    this.#update();
    this.#completeConnect(phase.request, status);
  }

  /** ConnectionWrap::AfterConnect's arguments, which a connect cancelled by close gets too. */
  #completeConnect(request: StreamRequest, status: number): void {
    const { loop } = this.ctx;
    const ok = status === 0;
    loop.post(() =>
      loop.callback(asResource(request), () => {
        const oncomplete = request.oncomplete;
        if (isCallable(oncomplete)) Reflect.apply(oncomplete, request, [status, this, request, ok, ok]);
      })
    );
  }

  #onReady(events: number): void {
    switch (this.#phase.kind) {
      case "listening":
        this.#acceptAll();
        return;
      case "connecting": {
        const fd = this.#fd;
        let status = 0;
        const failed = uvResult(
          () => (status = readIntOption(this.ctx.sys.getsockopt(fd, SO.SOL_SOCKET, SO.SO_ERROR, 4)))
        );
        if (failed === 0 && status === ERRNO.EINPROGRESS) return;
        this.#finishConnect(failed !== 0 ? failed : -status);
        return;
      }
      case "stream":
        if (events & (EPOLL.EPOLLOUT | EPOLL.EPOLLERR | EPOLL.EPOLLHUP) && this.#writes.length > 0) this.#flush();
        if (events & (EPOLL.EPOLLIN | EPOLL.EPOLLERR | EPOLL.EPOLLHUP)) this.#readSome();
        this.#update();
        return;
      case "idle":
      case "closed":
        return;
    }
  }

  /** As uv__server_io: accepts until EAGAIN, handing each connection to `onconnection`. */
  #acceptAll(): void {
    const { loop, sys } = this.ctx;
    const flags = SO.SOCK_NONBLOCK | SO.SOCK_CLOEXEC;
    while (this.#phase.kind === "listening") {
      let fd: number;
      try {
        fd = sys.accept4(this.#fd, flags).fd;
      } catch (error) {
        if (!(error instanceof SyscallError)) throw error;
        if (error.errno === ERRNO.EAGAIN || error.errno === ERRNO.ECONNABORTED) return;
        const errno = error.errno;
        loop.callback(this, () => this.#connection(-errno, undefined));
        return;
      }
      const client = this.peer().#adopt(fd);
      loop.callback(this, () => this.#connection(0, client));
    }
  }

  #connection(status: number, client: StreamHandle | undefined): void {
    const onconnection = this.onconnection;
    if (isCallable(onconnection)) Reflect.apply(onconnection, this, [status, client]);
  }

  #readSome(): void {
    for (let reads = 0; reads < READS_PER_WAKE && this.#wantRead && this.#phase.kind === "stream"; reads += 1) {
      if (!this.#readOnce()) return;
    }
  }

  /** One read; true when it filled the buffer, so more may be waiting. */
  #readOnce(): boolean {
    const { sys } = this.ctx;
    const into = this.#userBuffer;
    let chunk: Uint8Array;
    try {
      chunk = sys.read(this.#fd, into === undefined ? READ_SIZE : Math.min(into.byteLength, READ_SIZE));
    } catch (error) {
      if (!(error instanceof SyscallError)) throw error;
      if (error.errno !== ERRNO.EAGAIN) this.#deliver(-error.errno, undefined, 0);
      return false;
    }
    if (chunk.byteLength === 0) {
      // uv__stream_eof: reading stops before the callback hears of the end.
      this.#wantRead = false;
      this.#update();
      this.#deliver(UV_EOF, undefined, 0);
      return false;
    }
    this.bytesRead += chunk.byteLength;
    if (into === undefined) {
      // The sys wrapper already copied the bytes out of the shared slot, so the chunk's own buffer is handed over.
      this.#deliver(chunk.byteLength, chunk.buffer as ArrayBuffer, chunk.byteOffset);
    } else {
      into.set(chunk);
      this.#deliver(chunk.byteLength, undefined, 0);
    }
    return chunk.byteLength === (into === undefined ? READ_SIZE : into.byteLength);
  }

  #deliver(nread: number, buffer: ArrayBuffer | undefined, offset: number): void {
    const { loop, state } = this.ctx;
    loop.callback(this, () => {
      state[STREAM_STATE.kReadBytesOrError] = nread;
      state[STREAM_STATE.kArrayBufferOffset] = offset;
      const onread = this.onread;
      if (isCallable(onread)) Reflect.apply(onread, this, [buffer]);
    });
  }

  /** Readiness interest and whether the handle keeps the loop alive, both derived from the phase. */
  #update(): void {
    const { loop } = this.ctx;
    const phase = this.#phase.kind;
    const pendingWrites = this.#writes.length > 0;
    let events = 0;
    if (phase === "listening") events = EPOLL.EPOLLIN;
    else if (phase === "connecting") events = EPOLL.EPOLLOUT;
    else if (phase === "stream") events = (this.#wantRead ? EPOLL.EPOLLIN : 0) | (pendingWrites ? EPOLL.EPOLLOUT : 0);
    if (events !== this.#watched && this.#fd >= 0) {
      if (events === 0) loop.unwatch(this.#fd);
      else loop.watch(this.#fd, events, this.#ready);
      this.#watched = events;
    }
    // Requests in flight keep the loop alive even through an unref'd handle, as uv__has_active_reqs does.
    const alive =
      (this.#refed && (phase === "listening" || (phase === "stream" && this.#wantRead))) ||
      phase === "connecting" ||
      pendingWrites;
    if (alive !== loop.hasRef(this)) {
      if (alive) loop.ref(this);
      else loop.unref(this);
    }
  }
}
