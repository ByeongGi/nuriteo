// internalBinding('zlib'): src/node_zlib.cc's CompressionStream over node-native.wasm, whose
// compression.c holds the per-library contexts. An async write runs as its own loop task, which is
// where libuv's threadpool completion would run it.
import { ZLIB_CONSTANTS } from "../generated/node-data.ts";
import { NativeBuffer } from "../native.ts";
import type { Native } from "../native.ts";
import type { BindingObject } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import { bytesOf, encodeString } from "./buffer.ts";
import { codedError } from "./errors.ts";
import { AsyncWrap } from "./async-wrap.ts";

const constant = (name: string): number => {
  const value = ZLIB_CONSTANTS[name];
  if (value === undefined) throw new Error(`zlib constant ${name} is missing from node-data`);
  return value;
};

const FLUSHES = new Set(
  ["Z_NO_FLUSH", "Z_PARTIAL_FLUSH", "Z_SYNC_FLUSH", "Z_FULL_FLUSH", "Z_FINISH", "Z_BLOCK"].map(constant)
);
const STRATEGIES = new Set(["Z_FILTERED", "Z_HUFFMAN_ONLY", "Z_RLE", "Z_FIXED", "Z_DEFAULT_STRATEGY"].map(constant));
const MODE = {
  INFLATE: constant("INFLATE"),
  GUNZIP: constant("GUNZIP"),
  UNZIP: constant("UNZIP"),
  BROTLI_DECODE: constant("BROTLI_DECODE"),
  BROTLI_ENCODE: constant("BROTLI_ENCODE"),
  ZSTD_COMPRESS: constant("ZSTD_COMPRESS"),
  ZSTD_DECOMPRESS: constant("ZSTD_DECOMPRESS")
} as const;
/** Buffer::Length: the engine's byte length of a view, read through the intrinsic getters. */
const typedArrayByteLength = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  "byteLength"
)?.get;
const dataViewByteLength = Object.getOwnPropertyDescriptor(DataView.prototype, "byteLength")?.get;
function viewByteLength(view: ArrayBufferView): number {
  const getter = view instanceof DataView ? dataViewByteLength : typedArrayByteLength;
  return getter === undefined ? view.byteLength : (Reflect.apply(getter, view, []) as number);
}
const UNSET_PARAM = 0xffffffff;

type CompressionError = { readonly message: string; readonly code: string; readonly err: number };

/** A CHECK in node_zlib.cc: Node aborts; here the call throws. */
function check(condition: boolean, what: string): asserts condition {
  if (!condition) throw new Error(`zlib binding: ${what}`);
}

const isView = (value: unknown): value is ArrayBufferView => ArrayBuffer.isView(value);

/** The last write, so the call Node makes to finish the same input can reuse the bytes already copied in. */
type LastWrite = {
  readonly source: ArrayBufferView;
  readonly inOff: number;
  readonly inLen: number;
  readonly pointer: number;
  readonly consumed: number;
  readonly outputFull: boolean;
};

type PendingWrite = {
  readonly flush: number;
  readonly input: ArrayBufferView | null;
  readonly inOff: number;
  readonly inLen: number;
  readonly out: ArrayBufferView;
  readonly outOff: number;
  readonly outLen: number;
};

/** What a collected handle still owns in wasm memory. */
type Owned = { readonly ctx: number; readonly input: NativeBuffer; readonly output: NativeBuffer };

export function zlibBinding(rt: Runtime, native: Native): BindingObject {
  const { exports: wasm } = native;
  const errorSlot = native.alloc(12);
  const scratch = new NativeBuffer(native);
  const finalizer = new FinalizationRegistry<Owned>((owned) => {
    wasm.nz_destroy(owned.ctx);
    owned.input.release();
    owned.output.release();
  });

  const readError = (): CompressionError => ({
    message: native.cString(native.u32(errorSlot)),
    code: native.cString(native.u32(errorSlot + 4)),
    err: native.i32(errorSlot + 8)
  });

  /** Copies an optional dictionary into scratch memory for a call that keeps its own copy. */
  const withDictionary = <T>(
    dictionary: ArrayBufferView | undefined,
    call: (pointer: number, length: number) => T
  ): T => {
    if (dictionary === undefined || dictionary.byteLength === 0) return call(0, 0);
    return call(native.copyIn(scratch, bytesOf(dictionary)), dictionary.byteLength);
  };

  class CompressionStream extends AsyncWrap {
    onerror: unknown = undefined;
    readonly #owned: Owned;
    #initDone = false;
    #writeInProgress = false;
    #pendingClose = false;
    #closed = false;
    #writeResult: Uint32Array | undefined;
    #callback: ((this: unknown) => unknown) | undefined;
    #last: LastWrite | undefined;

    constructor(mode: number) {
      super();
      this.#owned = { ctx: wasm.nz_create(mode), input: new NativeBuffer(native), output: new NativeBuffer(native) };
      finalizer.register(this, this.#owned);
    }

    protected get ctx(): number {
      return this.#owned.ctx;
    }

    protected initStream(writeResult: unknown, callback: unknown): void {
      check(
        writeResult instanceof Uint32Array && writeResult.length >= 2,
        "writeResult must be a Uint32Array of length 2"
      );
      check(typeof callback === "function", "writeCallback must be a function");
      this.#writeResult = writeResult;
      this.#callback = callback as (this: unknown) => unknown;
      this.#initDone = true;
    }

    /** EmitError: onerror(message, errno, code) if the stream has one, then no more writes are in progress. */
    protected emitError(error: CompressionError): void {
      const onerror = this.onerror;
      if (typeof onerror === "function") Reflect.apply(onerror, this, [error.message, error.err, error.code]);
      this.#writeInProgress = false;
      if (this.#pendingClose) this.close();
    }

    protected nativeError(failed: number): CompressionError | undefined {
      return failed === 0 ? undefined : readError();
    }

    close(): void {
      if (this.#writeInProgress) {
        this.#pendingClose = true;
        return;
      }
      this.#pendingClose = false;
      this.#closed = true;
      check(this.#initDone, "close before init");
      wasm.nz_close(this.#owned.ctx);
      this.#owned.input.release();
      this.#owned.output.release();
      this.#last = undefined;
    }

    write(...args: unknown[]): void {
      this.#write(true, args);
    }

    writeSync(...args: unknown[]): void {
      this.#write(false, args);
    }

    reset(): void {
      if (this.#writeInProgress) throw new Error("Cannot reset zlib stream while a write is in progress");
      const error = this.nativeError(wasm.nz_reset(this.#owned.ctx, errorSlot));
      if (error !== undefined) this.emitError(error);
    }

    params(..._args: unknown[]): void {}

    getAsyncId(): number {
      return -1;
    }

    #write(async: boolean, args: unknown[]): void {
      check(args.length === 7, "write takes 7 arguments");
      const [flushArg, input, inOffArg, inLenArg, out, outOffArg, outLenArg] = args;
      check(flushArg !== undefined, "must provide flush value");
      const flush = Number(flushArg) >>> 0;
      check(FLUSHES.has(flush), "Invalid flush value");
      let inOff = 0;
      let inLen = 0;
      if (input !== null) {
        check(isView(input), "input must be a buffer");
        inOff = Number(inOffArg) >>> 0;
        inLen = Number(inLenArg) >>> 0;
        // Node 26: Buffer::IsWithinBounds over the view's real length (not an own `byteLength` a caller spoofed).
        if (inOff + inLen > viewByteLength(input))
          throw codedError(RangeError, "ERR_OUT_OF_RANGE", "input buffer is out of bounds");
      }
      check(isView(out), "output must be a buffer");
      const outOff = Number(outOffArg) >>> 0;
      const outLen = Number(outLenArg) >>> 0;
      if (outOff + outLen > viewByteLength(out))
        throw codedError(RangeError, "ERR_OUT_OF_RANGE", "output buffer is out of bounds");
      check(this.#initDone, "write before init");
      check(!this.#closed, "already finalized");
      check(!this.#writeInProgress, "write already in progress");
      check(!this.#pendingClose, "close pending");
      this.#writeInProgress = true;
      const pending: PendingWrite = {
        flush,
        input: input === null ? null : (input as ArrayBufferView),
        inOff,
        inLen,
        out,
        outOff,
        outLen
      };

      if (!async) {
        this.#work(pending);
        if (this.#checkError()) {
          this.#updateWriteResult();
          this.#writeInProgress = false;
        }
        return;
      }
      rt.loop.post(() => {
        this.#work(pending);
        this.#afterWork();
      });
    }

    /** DoThreadPoolWork, with the input and output copied through wasm memory. */
    #work(write: PendingWrite): void {
      const { input, inOff, inLen } = write;
      const last = this.#last;
      const continued =
        input !== null &&
        last !== undefined &&
        last.source === input &&
        last.outputFull &&
        inOff === last.inOff + last.consumed &&
        inLen === last.inLen - last.consumed;
      let pointer = 0;
      if (continued) pointer = last.pointer + last.consumed;
      else if (input !== null && inLen > 0)
        pointer = native.copyIn(this.#owned.input, new Uint8Array(input.buffer, input.byteOffset + inOff, inLen));
      const outPointer = this.#owned.output.reserve(write.outLen);
      wasm.nz_set_buffers(this.#owned.ctx, pointer, inLen, outPointer, write.outLen, write.flush);
      wasm.nz_work(this.#owned.ctx);
      const availIn = wasm.nz_avail_in(this.#owned.ctx);
      const availOut = wasm.nz_avail_out(this.#owned.ctx);
      const produced = write.outLen - availOut;
      if (produced > 0)
        new Uint8Array(write.out.buffer, write.out.byteOffset + write.outOff, produced).set(
          native.view(outPointer, produced)
        );
      this.#last =
        input === null
          ? undefined
          : { source: input, inOff, inLen, pointer, consumed: inLen - availIn, outputFull: availOut === 0 };
    }

    /** AfterThreadPoolWork: report an error or hand back the offsets, then a close that waited on the write. */
    #afterWork(): void {
      rt.loop.callback(this, () => {
        this.#writeInProgress = false;
        try {
          if (!this.#checkError()) return;
          this.#updateWriteResult();
          this.#callback?.call(this);
        } finally {
          if (this.#pendingClose) this.close();
        }
      });
    }

    #checkError(): boolean {
      const error = this.nativeError(wasm.nz_error(this.#owned.ctx, errorSlot));
      if (error === undefined) return true;
      this.emitError(error);
      return false;
    }

    #updateWriteResult(): void {
      const result = this.#writeResult;
      if (result === undefined) return;
      result[0] = wasm.nz_avail_out(this.#owned.ctx);
      result[1] = wasm.nz_avail_in(this.#owned.ctx);
    }
  }

  class Zlib extends CompressionStream {
    readonly #mode: number;

    constructor(mode: unknown) {
      check(Number.isInteger(mode), "mode must be an integer");
      super(Number(mode));
      this.#mode = Number(mode);
    }

    /**
     * Node 26 adds an optional eighth argument, rejectGarbageAfterEnd, a CHECKed boolean. Node's
     * ZlibContext then stops Gunzip's multi-member loop at the first member's end; lib/zlib.js
     * raises ERR_TRAILING_JUNK_AFTER_STREAM_END from the input left over.
     */
    init(...args: unknown[]): void {
      check(
        args.length === 7 || args.length === 8,
        "init(windowBits, level, memLevel, strategy, writeResult, writeCallback, dictionary[, rejectGarbageAfterEnd])"
      );
      const windowBits = Number(args[0]) >>> 0;
      const level = Number(args[1]) | 0;
      const memLevel = Number(args[2]) >>> 0;
      const strategy = Number(args[3]) >>> 0;
      if (args.length === 8) check(typeof args[7] === "boolean", "rejectGarbageAfterEnd must be a boolean");
      this.initStream(args[4], args[5]);
      const decompressing = this.#mode === MODE.INFLATE || this.#mode === MODE.GUNZIP || this.#mode === MODE.UNZIP;
      if (!(windowBits === 0 && decompressing))
        check(
          windowBits >= constant("Z_MIN_WINDOWBITS") && windowBits <= constant("Z_MAX_WINDOWBITS"),
          "invalid windowBits"
        );
      check(level >= constant("Z_MIN_LEVEL") && level <= constant("Z_MAX_LEVEL"), "invalid compression level");
      check(memLevel >= constant("Z_MIN_MEMLEVEL") && memLevel <= constant("Z_MAX_MEMLEVEL"), "invalid memlevel");
      check(STRATEGIES.has(strategy), "invalid strategy");
      const dictionary = isView(args[6]) ? args[6] : undefined;
      // Node 26 ZlibContext: with rejectGarbageAfterEnd a Gunzip stops after its first member and leaves the rest for lib/ to reject.
      const rejectGarbage = args[7] === true ? 1 : 0;
      withDictionary(dictionary, (pointer, length) =>
        wasm.nz_zlib_init(this.ctx, level, windowBits, memLevel, strategy, pointer, length, rejectGarbage)
      );
    }

    override params(...args: unknown[]): void {
      check(args.length === 2, "params(level, strategy)");
      const error = this.nativeError(
        wasm.nz_zlib_params(this.ctx, Number(args[0]) | 0, Number(args[1]) | 0, errorSlot)
      );
      if (error !== undefined) this.emitError(error);
    }
  }

  /** Brotli and zstd: a context init, then each parameter not left at -1. */
  const initFailed = (message: string): Error => codedError(Error, "ERR_ZLIB_INITIALIZATION_FAILED", message);
  const dictionaryArg = (value: unknown): ArrayBufferView | undefined => {
    if (value === undefined) return undefined;
    if (!isView(value))
      throw codedError(TypeError, "ERR_INVALID_ARG_TYPE", "dictionary must be an ArrayBufferView if provided");
    return value;
  };
  const paramsArg = (value: unknown): Uint32Array => {
    check(value instanceof Uint32Array, "params must be a Uint32Array");
    return value;
  };

  class BrotliStream extends CompressionStream {
    init(...args: unknown[]): void {
      check(args.length === 3 || args.length === 4, "init(params, writeResult, writeCallback[, dictionary])");
      this.initStream(args[1], args[2]);
      const dictionary = args.length === 4 ? dictionaryArg(args[3]) : undefined;
      const initError = this.nativeError(
        withDictionary(dictionary, (pointer, length) => wasm.nz_brotli_init(this.ctx, pointer, length, errorSlot))
      );
      if (initError !== undefined) {
        this.emitError(initError);
        throw initFailed("Initialization failed");
      }
      const params = paramsArg(args[0]);
      for (let key = 0; key < params.length; key += 1) {
        const value = params[key] ?? UNSET_PARAM;
        if (value === UNSET_PARAM) continue;
        const error = this.nativeError(wasm.nz_brotli_set_param(this.ctx, key, value, errorSlot));
        if (error !== undefined) {
          this.emitError(error);
          throw initFailed("Initialization failed");
        }
      }
    }
  }

  class ZstdStream extends CompressionStream {
    /**
     * Node 26: init(params, pledgedSrcSize, writeResult, writeCallback[, dictionary[,
     * rejectGarbageAfterEnd]]). pledgedSrcSize is undefined or a non-negative safe integer
     * (ERR_INVALID_ARG_TYPE / ERR_OUT_OF_RANGE otherwise, after the stream is set up).
     */
    init(...args: unknown[]): void {
      check(
        args.length >= 4 && args.length <= 6,
        "init(params, pledgedSrcSize, writeResult, writeCallback[, dictionary[, rejectGarbageAfterEnd]])"
      );
      this.initStream(args[2], args[3]);
      let pledged = -1;
      if (args[1] !== undefined) {
        if (typeof args[1] !== "number")
          throw codedError(TypeError, "ERR_INVALID_ARG_TYPE", "pledgedSrcSize must be a number");
        if (!Number.isSafeInteger(args[1]))
          throw codedError(RangeError, "ERR_OUT_OF_RANGE", "pledgedSrcSize must be a safe integer");
        if (args[1] < 0) throw codedError(RangeError, "ERR_OUT_OF_RANGE", "pledgedSrcSize must be non-negative");
        pledged = args[1];
      }
      const dictionary = args.length >= 5 ? dictionaryArg(args[4]) : undefined;
      if (args.length === 6) check(typeof args[5] === "boolean", "rejectGarbageAfterEnd must be a boolean");
      // Node 26 ZstdDecompressContext: with rejectGarbageAfterEnd, bytes after a frame that start no other frame are rejected.
      const rejectGarbage = args[5] === true ? 1 : 0;
      const initError = this.nativeError(
        withDictionary(dictionary, (pointer, length) =>
          wasm.nz_zstd_init(this.ctx, pledged, pointer, length, errorSlot, rejectGarbage)
        )
      );
      if (initError !== undefined) {
        this.emitError(initError);
        throw initFailed(initError.message);
      }
      const params = paramsArg(args[0]);
      for (let key = 0; key < params.length; key += 1) {
        const value = params[key] ?? UNSET_PARAM;
        if (value === UNSET_PARAM) continue;
        const error = this.nativeError(wasm.nz_zstd_set_param(this.ctx, key, value | 0, errorSlot));
        if (error !== undefined) {
          this.emitError(error);
          throw initFailed(error.message);
        }
      }
    }
  }

  class BrotliEncoder extends BrotliStream {
    constructor() {
      super(MODE.BROTLI_ENCODE);
    }
  }
  class BrotliDecoder extends BrotliStream {
    constructor() {
      super(MODE.BROTLI_DECODE);
    }
  }
  class ZstdCompress extends ZstdStream {
    constructor() {
      super(MODE.ZSTD_COMPRESS);
    }
  }
  class ZstdDecompress extends ZstdStream {
    constructor() {
      super(MODE.ZSTD_DECOMPRESS);
    }
  }

  return {
    Zlib,
    BrotliEncoder,
    BrotliDecoder,
    ZstdCompress,
    ZstdDecompress,
    crc32(data: unknown, value: unknown): number {
      check(isView(data) || typeof data === "string", "data must be a string or an ArrayBufferView");
      check(
        typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffffff,
        "value must be a uint32"
      );
      const bytes = typeof data === "string" ? encodeString(data, "utf8") : bytesOf(data);
      // zlib's crc32 returns 0 for a null buffer; V8 hands Node a non-null pointer even for empty input.
      const pointer = bytes.byteLength === 0 ? scratch.reserve(1) : native.copyIn(scratch, bytes);
      return wasm.nz_crc32(value, pointer, bytes.byteLength) >>> 0;
    },
    /** Node 26: CRC-32C (Castagnoli), absl::ExtendCrc32c over the same input crc32 takes. */
    crc32c(data: unknown, value: unknown): number {
      check(isView(data) || typeof data === "string", "data must be a string or an ArrayBufferView");
      check(
        typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffffff,
        "value must be a uint32"
      );
      const bytes = typeof data === "string" ? encodeString(data, "utf8") : bytesOf(data);
      const pointer = bytes.byteLength === 0 ? scratch.reserve(1) : native.copyIn(scratch, bytes);
      return wasm.nz_crc32c(value, pointer, bytes.byteLength) >>> 0;
    },
    ZLIB_VERSION: native.cString(wasm.nz_zlib_version())
  };
}
