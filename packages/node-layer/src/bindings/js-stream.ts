// internalBinding('js_stream'): src/js_stream.cc's JSStream, a StreamBase whose bytes come from and go
// to JavaScript. lib/internal/js_stream_socket.js wraps any Duplex in one so that code written for a
// socket handle (an HTTP/2 session, a TLS socket) can run over it: reads arrive through readBuffer()
// and emitEOF(), writes and shutdowns leave through the onwrite and onshutdown callbacks and complete
// when JS calls finishWrite() and finishShutdown().
import { runInFrame } from "../async-context.ts";
import { isCallable } from "../builtins.ts";
import type { BindingObject } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import { requireBuiltin } from "../runtime.ts";
import { AsyncWrap, asResource } from "./async-wrap.ts";
import { bytesOf, encodeString, encodingNamed } from "./buffer.ts";
import { STREAM_STATE, UV_EOF, completionOf, jsWrite, streamContext } from "./stream-handle.ts";
import type { StreamRequest } from "./stream-handle.ts";

export function jsStreamBinding(rt: Runtime): BindingObject {
  const { loop } = rt;
  const { state } = streamContext(rt);
  let fastBuffer: (new (length: number) => Uint8Array) | undefined;
  /** Buffer::Copy, as DoWrite hands each chunk to onwrite. */
  const bufferCopy = (bytes: Uint8Array): Uint8Array => {
    fastBuffer ??= Reflect.get(Object(requireBuiltin(rt, "internal/buffer")), "FastBuffer") as typeof fastBuffer;
    if (fastBuffer === undefined) throw new Error("internal/buffer has no FastBuffer");
    const buffer = new fastBuffer(bytes.byteLength);
    buffer.set(bytes);
    return buffer;
  };

  class JSStream extends AsyncWrap {
    onread: unknown = undefined;
    onreadstart: unknown = undefined;
    onreadstop: unknown = undefined;
    onshutdown: unknown = undefined;
    onwrite: unknown = undefined;
    isClosing: unknown = undefined;
    readonly isStreamBase = true;
    readonly _externalStream = undefined;
    bytesRead = 0;
    bytesWritten = 0;

    get fd(): number {
      return -1;
    }

    getAsyncId(): number {
      return -1;
    }

    /** MakeCallback on one of the functions lib/ stored on this handle; it runs inside the caller's JS call. */
    #call(name: "onreadstart" | "onreadstop" | "onshutdown" | "onwrite", args: readonly unknown[]): number {
      const handler = this[name];
      if (!isCallable(handler)) return 0;
      return Number(runInFrame(AsyncWrap.frameOf(this), () => Reflect.apply(handler, this, args))) | 0;
    }

    readStart(): number {
      return this.#call("onreadstart", []);
    }

    readStop(): number {
      return this.#call("onreadstop", []);
    }

    /** StreamBase::Shutdown over DoShutdown: lib/ finishes it with finishShutdown(). */
    shutdown(request: StreamRequest): number {
      return this.#call("onshutdown", [request]);
    }

    useUserBuffer(): void {}

    writeBuffer(request: StreamRequest | null, data: ArrayBufferView): number | StreamRequest {
      return jsWrite(state, request, (req) => this.#write(req, [bytesOf(data)]));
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
      return jsWrite(state, request, (req) => this.#write(req, parts));
    }

    writeUtf8String(request: StreamRequest | null, value: string): number | StreamRequest {
      return jsWrite(state, request, (req) => this.#write(req, [encodeString(value, "utf8")]));
    }

    writeLatin1String(request: StreamRequest | null, value: string): number | StreamRequest {
      return jsWrite(state, request, (req) => this.#write(req, [encodeString(value, "latin1")]));
    }

    writeAsciiString(request: StreamRequest | null, value: string): number | StreamRequest {
      return jsWrite(state, request, (req) => this.#write(req, [encodeString(value, "ascii")]));
    }

    writeUcs2String(request: StreamRequest | null, value: string): number | StreamRequest {
      return jsWrite(state, request, (req) => this.#write(req, [encodeString(value, "utf16le")]));
    }

    /** StreamBase::Write over DoWrite: always asynchronous, finished by finishWrite(). */
    #write(request: StreamRequest, parts: readonly Uint8Array[]): number {
      const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
      const ret = this.#call("onwrite", [request, parts.map(bufferCopy)]);
      state[STREAM_STATE.kBytesWritten] = total;
      state[STREAM_STATE.kLastWriteWasAsync] = ret === 0 ? 1 : 0;
      if (ret === 0) this.bytesWritten += total;
      return ret;
    }

    finishWrite(request: unknown, status: unknown): void {
      this.#finish(request, status);
    }

    finishShutdown(request: unknown, status: unknown): void {
      this.#finish(request, status);
    }

    /** ReqWrap::Done: oncomplete(status, handle, undefined), in the request's frame. */
    #finish(request: unknown, status: unknown): void {
      if (typeof request !== "object" || request === null) return;
      const code = Number(status) | 0;
      const oncomplete = completionOf(request as StreamRequest, code);
      if (oncomplete !== undefined)
        loop.callback(asResource(request) ?? this, () => Reflect.apply(oncomplete, request, [code, this, undefined]));
    }

    /** EmitAlloc and EmitRead: the bytes arrive as a fresh ArrayBuffer at offset 0. */
    readBuffer(data: unknown): void {
      if (!ArrayBuffer.isView(data)) throw new TypeError("js_stream: readBuffer() needs a buffer");
      const bytes = bytesOf(data).slice();
      this.bytesRead += bytes.byteLength;
      this.#emitRead(bytes.byteLength, bytes.buffer);
    }

    emitEOF(): void {
      this.#emitRead(UV_EOF, undefined);
    }

    #emitRead(nread: number, buffer: ArrayBuffer | undefined): void {
      const onread = this.onread;
      if (!isCallable(onread)) return;
      loop.callback(this, () => {
        state[STREAM_STATE.kReadBytesOrError] = nread;
        state[STREAM_STATE.kArrayBufferOffset] = 0;
        Reflect.apply(onread, this, [buffer]);
      });
    }
  }

  return { JSStream };
}
