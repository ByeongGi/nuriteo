/** native/node-native.wasm's exports: compression contexts (`nz_*`) and message digests (`hash_*`). */
export type NativeExports = {
  readonly memory: WebAssembly.Memory;
  readonly _initialize: () => void;
  readonly nz_malloc: (size: number) => number;
  readonly nz_free: (pointer: number) => void;
  readonly nz_create: (mode: number) => number;
  readonly nz_zlib_init: (ctx: number, level: number, windowBits: number, memLevel: number, strategy: number, dictionary: number, dictionaryLength: number) => void;
  readonly nz_zlib_params: (ctx: number, level: number, strategy: number, error: number) => number;
  readonly nz_brotli_init: (ctx: number, dictionary: number, dictionaryLength: number, error: number) => number;
  readonly nz_brotli_set_param: (ctx: number, key: number, value: number, error: number) => number;
  readonly nz_zstd_init: (ctx: number, pledgedSrcSize: number, dictionary: number, dictionaryLength: number, error: number) => number;
  readonly nz_zstd_set_param: (ctx: number, key: number, value: number, error: number) => number;
  readonly nz_set_buffers: (ctx: number, input: number, inputLength: number, output: number, outputLength: number, flush: number) => void;
  readonly nz_work: (ctx: number) => void;
  readonly nz_avail_in: (ctx: number) => number;
  readonly nz_avail_out: (ctx: number) => number;
  readonly nz_error: (ctx: number, error: number) => number;
  readonly nz_reset: (ctx: number, error: number) => number;
  readonly nz_close: (ctx: number) => void;
  readonly nz_destroy: (ctx: number) => void;
  readonly nz_crc32: (value: number, data: number, length: number) => number;
  readonly nz_zlib_version: () => number;
  readonly hash_names: () => number;
  readonly hash_names_len: () => number;
  readonly hash_new: (algorithm: number) => number;
  readonly hash_copy: (handle: number) => number;
  readonly hash_update: (handle: number, data: number, length: number) => void;
  readonly hash_digest: (handle: number, out: number, length: number) => void;
  readonly hash_free: (handle: number) => void;
  readonly hash_digest_size: (algorithm: number) => number;
  readonly hash_block_size: (algorithm: number) => number;
  readonly hash_is_xof: (algorithm: number) => number;
};

/** A heap region in the instance's memory, grown on demand and reused across calls. */
export class NativeBuffer {
  readonly #native: Native;
  #pointer = 0;
  #capacity = 0;

  constructor(native: Native) {
    this.#native = native;
  }

  /** At least `size` bytes; earlier contents are not kept. */
  reserve(size: number): number {
    if (size <= this.#capacity) return this.#pointer;
    if (this.#pointer !== 0) this.#native.exports.nz_free(this.#pointer);
    const capacity = Math.max(size, this.#capacity * 2, 4096);
    this.#pointer = this.#native.alloc(capacity);
    this.#capacity = capacity;
    return this.#pointer;
  }

  release(): void {
    if (this.#pointer !== 0) this.#native.exports.nz_free(this.#pointer);
    this.#pointer = 0;
    this.#capacity = 0;
  }
}

/** One instance of node-native.wasm with its own memory, as one binding uses it. */
export class Native {
  readonly exports: NativeExports;

  constructor(module: WebAssembly.Module) {
    const instance = new WebAssembly.Instance(module, {
      wasi_snapshot_preview1: {
        proc_exit: (code: number) => {
          throw new Error(`node-native.wasm aborted (${code})`);
        }
      }
    });
    this.exports = instance.exports as unknown as NativeExports;
    this.exports._initialize();
  }

  alloc(size: number): number {
    const pointer = this.exports.nz_malloc(size);
    if (pointer === 0) throw new RangeError(`node-native.wasm could not allocate ${size} bytes`);
    return pointer;
  }

  /** A view of `length` bytes at `pointer`; invalid after the next call that can grow memory. */
  view(pointer: number, length: number): Uint8Array {
    return new Uint8Array(this.exports.memory.buffer, pointer, length);
  }

  u32(pointer: number): number {
    return new DataView(this.exports.memory.buffer).getUint32(pointer, true);
  }

  i32(pointer: number): number {
    return new DataView(this.exports.memory.buffer).getInt32(pointer, true);
  }

  /** A NUL-terminated string in memory, one byte per character as V8's OneByteString reads it. */
  cString(pointer: number): string {
    const bytes = new Uint8Array(this.exports.memory.buffer);
    let end = pointer;
    while (bytes[end] !== 0) end += 1;
    return String.fromCharCode(...bytes.subarray(pointer, end));
  }

  /** Copies `data` into `buffer`'s region and returns its address. */
  copyIn(buffer: NativeBuffer, data: Uint8Array): number {
    const pointer = buffer.reserve(data.byteLength);
    this.view(pointer, data.byteLength).set(data);
    return pointer;
  }
}
