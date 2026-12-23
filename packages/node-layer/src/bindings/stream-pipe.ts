// internalBinding('stream_pipe'): src/stream_pipe.cc's StreamPipe, which moves bytes from one
// StreamBase to another without JavaScript in between. lib/ uses it for http2's respondWithFile and
// respondWithFD, piping an fs FileHandle into an Http2Stream. A source reads only while the sink
// wants data: one write is in flight at a time, and the sink asks for more when nghttp2 is ready
// for the next DATA frame (OnStreamWantsWrite).
import { isCallable } from "../builtins.ts";
import type { BindingObject } from "../registry.ts";
import { BindingNotImplementedError } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import { AsyncWrap } from "./async-wrap.ts";

/** A StreamBase a pipe can read: its reads go to `onRead` instead of its own JS while piped. */
export const PIPE_SOURCE: unique symbol = Symbol("pipe source");
/** A StreamBase a pipe can write: writes complete through `done`, and it says when it wants more. */
export const PIPE_SINK: unique symbol = Symbol("pipe sink");

export type PipeSource = {
  /** Starts reading into `onRead`: a positive length with its bytes, or a negative error or UV_EOF. */
  start(onRead: (nread: number, bytes: Uint8Array | undefined) => void): void;
  stop(): void;
  /** The source's own JS onread, which hears errors and EOF (PassReadErrorToPreviousListener). */
  passRead(nread: number): void;
};

export type PipeSink = {
  /** StreamBase::Write: true when `done` will run later; otherwise `status` is the result now. */
  write(bytes: Uint8Array, done: (status: number) => void): { readonly async: boolean; readonly status: number };
  shutdown(): void;
  /** OnStreamWantsWrite and OnStreamDestroy, while piped; undefined detaches. */
  attach(listener: { readonly wantsWrite: (size: number) => void; readonly destroyed: () => void } | undefined): void;
};

type Piped<T, K extends symbol> = object & { readonly [key in K]: T };

function sourceOf(value: unknown): PipeSource | undefined {
  return typeof value === "object" && value !== null && PIPE_SOURCE in value
    ? (value as Piped<PipeSource, typeof PIPE_SOURCE>)[PIPE_SOURCE]
    : undefined;
}

function sinkOf(value: unknown): PipeSink | undefined {
  return typeof value === "object" && value !== null && PIPE_SINK in value
    ? (value as Piped<PipeSink, typeof PIPE_SINK>)[PIPE_SINK]
    : undefined;
}

export function streamPipeBinding(rt: Runtime): BindingObject {
  const { loop } = rt;

  class StreamPipe extends AsyncWrap {
    onunpipe: unknown = undefined;
    oncomplete: unknown = undefined;
    source: unknown;
    sink: unknown;
    readonly #source: PipeSource;
    readonly #sink: PipeSink;
    #closed = true;
    #reading = false;
    #eof = false;
    #pendingWrites = 0;

    constructor(source: unknown, sink: unknown) {
      super();
      const from = sourceOf(source);
      const to = sinkOf(sink);
      if (from === undefined || to === undefined) {
        throw new BindingNotImplementedError(
          "stream_pipe",
          "StreamPipe",
          "the layer pipes an fs FileHandle into an HTTP/2 stream; other pairs are not wired yet"
        );
      }
      this.#source = from;
      this.#sink = to;
      this.source = source;
      this.sink = sink;
      Reflect.set(Object(source), "pipeTarget", this);
      Reflect.set(Object(sink), "pipeSource", this);
      to.attach({ wantsWrite: (size) => this.#wantsWrite(size), destroyed: () => this.#sinkDestroyed() });
    }

    start(): void {
      this.#closed = false;
      this.#wantsWrite(65536);
    }

    unpipe(): void {
      this.#unpipe();
    }

    isClosed(): boolean {
      return this.#closed;
    }

    pendingWrites(): number {
      return this.#pendingWrites;
    }

    /** ReadableListener::OnStreamRead. */
    #onRead(nread: number, bytes: Uint8Array | undefined): void {
      if (nread < 0 || bytes === undefined) {
        this.#eof = true;
        this.#source.stop();
        this.#source.passRead(nread);
        if (this.#pendingWrites === 0) {
          this.#sink.shutdown();
          this.#unpipe();
        }
        return;
      }
      // ProcessData: one write at a time; reading resumes when the sink wants more.
      const result = this.#sink.write(bytes, (status) => this.#afterWrite(status));
      this.#pendingWrites += 1;
      if (!result.async) {
        this.#afterWrite(result.status);
      } else {
        this.#reading = false;
        this.#source.stop();
      }
    }

    /** WritableListener::OnStreamAfterWrite. */
    #afterWrite(status: number): void {
      this.#pendingWrites -= 1;
      if (this.#closed) {
        const oncomplete = this.oncomplete;
        if (this.#pendingWrites === 0 && isCallable(oncomplete))
          loop.callback(this, () => Reflect.apply(oncomplete, this, []));
        if (this.#pendingWrites === 0) this.#sink.attach(undefined);
        return;
      }
      if (this.#eof) {
        this.#sink.shutdown();
        this.#unpipe();
        return;
      }
      if (status !== 0) this.#unpipe();
    }

    /** WritableListener::OnStreamWantsWrite. */
    #wantsWrite(_size: number): void {
      if (this.#reading || this.#closed) return;
      this.#reading = true;
      this.#source.start((nread, bytes) => this.#onRead(nread, bytes));
    }

    #sinkDestroyed(): void {
      this.#eof = true;
      this.#pendingWrites = 0;
      this.#unpipe();
    }

    /** Unpipe: reading stops now; onunpipe runs on the next turn, then the four links are cut. */
    #unpipe(): void {
      if (this.#closed) return;
      this.#source.stop();
      this.#closed = true;
      this.#reading = false;
      if (this.#pendingWrites === 0) this.#sink.attach(undefined);
      loop.post(() => {
        const onunpipe = this.onunpipe;
        if (isCallable(onunpipe)) loop.callback(this, () => Reflect.apply(onunpipe, this, []));
        const { source, sink } = this;
        if (typeof source !== "object" || source === null || typeof sink !== "object" || sink === null) return;
        this.source = null;
        this.sink = null;
        Reflect.set(source, "pipeTarget", null);
        Reflect.set(sink, "pipeSource", null);
      });
    }
  }

  return { StreamPipe };
}
