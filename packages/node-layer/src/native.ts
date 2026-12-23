/** native/node-native.wasm's exports: compression contexts (`nz_*`), message digests (`hash_*`), and HTTP parsers (`hp_*`). */
export type NativeExports = {
  readonly memory: WebAssembly.Memory;
  readonly _initialize: () => void;
  readonly nz_malloc: (size: number) => number;
  readonly nz_free: (pointer: number) => void;
  readonly nz_create: (mode: number) => number;
  readonly nz_zlib_init: (
    ctx: number,
    level: number,
    windowBits: number,
    memLevel: number,
    strategy: number,
    dictionary: number,
    dictionaryLength: number,
    rejectGarbageAfterEnd: number
  ) => void;
  readonly nz_zlib_params: (ctx: number, level: number, strategy: number, error: number) => number;
  readonly nz_brotli_init: (ctx: number, dictionary: number, dictionaryLength: number, error: number) => number;
  readonly nz_brotli_set_param: (ctx: number, key: number, value: number, error: number) => number;
  readonly nz_zstd_init: (
    ctx: number,
    pledgedSrcSize: number,
    dictionary: number,
    dictionaryLength: number,
    error: number,
    rejectGarbageAfterEnd: number
  ) => number;
  readonly nz_zstd_set_param: (ctx: number, key: number, value: number, error: number) => number;
  readonly nz_set_buffers: (
    ctx: number,
    input: number,
    inputLength: number,
    output: number,
    outputLength: number,
    flush: number
  ) => void;
  readonly nz_work: (ctx: number) => void;
  readonly nz_avail_in: (ctx: number) => number;
  readonly nz_avail_out: (ctx: number) => number;
  readonly nz_error: (ctx: number, error: number) => number;
  readonly nz_reset: (ctx: number, error: number) => number;
  readonly nz_close: (ctx: number) => void;
  readonly nz_destroy: (ctx: number) => void;
  readonly nz_crc32: (value: number, data: number, length: number) => number;
  readonly nz_crc32c: (value: number, data: number, length: number) => number;
  readonly nz_zlib_version: () => number;
  readonly hash_names: () => number;
  readonly hash_names_len: () => number;
  readonly hash_new: (algorithm: number) => number;
  readonly hash_copy: (handle: number) => number;
  readonly hash_update: (handle: number, data: number, length: number) => void;
  readonly hash_digest: (handle: number, out: number, length: number) => void;
  readonly hash_free: (handle: number) => void;
  readonly hp_create: () => number;
  readonly hp_table: (parser: number) => number;
  readonly hp_destroy: (parser: number) => void;
  readonly hp_init: (parser: number, type: number, maxHeaderSize: number, lenient: number) => void;
  readonly hp_execute: (parser: number, data: number, length: number) => number;
  readonly hp_set_max_header_pairs: (parser: number, value: number) => void;
  readonly hp_errno_name: (errno: number) => number;
  readonly hp_error_reason: (parser: number) => number;
  readonly hp_pause: (parser: number) => void;
  readonly hp_resume: (parser: number) => void;
  readonly hp_remove: (parser: number) => void;
  readonly hp_methods: () => number;
  readonly hp_methods_len: () => number;
  readonly hp_all_methods: () => number;
  readonly hp_all_methods_len: () => number;
};

/** Functions the module calls back into, by import module and name; native/http_parser.c imports `http_parser.*`. */
export type NativeImports = Readonly<Record<string, Readonly<Record<string, (...args: never[]) => unknown>>>>;

const WASI_EBADF = 8;
const WASI_ENOTCAPABLE = 76;

/**
 * The WASI calls wasi-libc makes for OpenSSL: no files, no environment, a wall clock, and
 * `random_get` from `random` (the kernel's CSPRNG), which seeds OpenSSL's DRBG. wasi-libc asks for
 * preopened directories when it starts and gets none. Without `random`, random_get throws.
 */
function wasiImports(native: () => Native, random: ((into: Uint8Array) => void) | undefined): NativeImports {
  const memory = (): ArrayBuffer => native().exports.memory.buffer as ArrayBuffer;
  return {
    wasi_snapshot_preview1: {
      random_get: (pointer: number, length: number): number => {
        if (random === undefined)
          throw new Error("node-native.wasm asked for random bytes, which this instance has no source for");
        // The kernel's bytes land in a private copy: a view of wasm memory may be shared, and memory can grow meanwhile.
        const bytes = new Uint8Array(length);
        random(bytes);
        new Uint8Array(memory(), pointer, length).set(bytes);
        return 0;
      },
      clock_time_get: (_id: number, _precision: bigint, out: number): number => {
        new DataView(memory()).setBigUint64(out, BigInt(Date.now()) * 1_000_000n, true);
        return 0;
      },
      environ_sizes_get: (count: number, size: number): number => {
        const view = new DataView(memory());
        view.setUint32(count, 0, true);
        view.setUint32(size, 0, true);
        return 0;
      },
      environ_get: (): number => 0,
      fd_prestat_get: (): number => WASI_EBADF,
      fd_prestat_dir_name: (): number => WASI_EBADF,
      fd_fdstat_get: (): number => WASI_EBADF,
      fd_fdstat_set_flags: (): number => WASI_EBADF,
      fd_filestat_get: (): number => WASI_EBADF,
      fd_read: (): number => WASI_EBADF,
      fd_readdir: (): number => WASI_EBADF,
      fd_seek: (): number => WASI_EBADF,
      fd_write: (): number => WASI_EBADF,
      fd_close: (): number => WASI_EBADF,
      path_filestat_get: (): number => WASI_ENOTCAPABLE,
      path_open: (): number => WASI_ENOTCAPABLE,
      proc_exit: (code: number): never => {
        throw new Error(`node-native.wasm aborted (${code})`);
      }
    }
  };
}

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

/**
 * One instance of node-native.wasm with its own memory. A runtime makes one and every binding that
 * needs it shares it (each wasm32 memory reserves about 8 GiB of the renderer's address space,
 * whatever its size): each keeps its own allocations in the one heap. Imports are looked up when
 * called, so a binding can provide its own after the instance exists (http_parser's callbacks). An
 * import nobody provided throws when called: the http_parser callbacks before that binding loads,
 * and the WASI calls are answered by wasiImports.
 */
export class Native {
  readonly exports: NativeExports;
  readonly #imports: Record<string, Readonly<Record<string, (...args: never[]) => unknown>>> = {};

  /** `random` fills a buffer from the kernel's CSPRNG, for OpenSSL's seed. */
  constructor(module: WebAssembly.Module, imports: NativeImports = {}, random?: (into: Uint8Array) => void) {
    this.provide(imports);
    this.provide(wasiImports(() => this, random));
    const linked: Record<string, Record<string, unknown>> = {};
    for (const { module: from, name, kind } of WebAssembly.Module.imports(module)) {
      if (kind !== "function") continue;
      const missing = (): never => {
        throw new Error(`node-native.wasm called ${from}.${name}, which no binding provides`);
      };
      (linked[from] ??= {})[name] = (...args: never[]): unknown => (this.#imports[from]?.[name] ?? missing)(...args);
    }
    const instance = new WebAssembly.Instance(module, linked as WebAssembly.Imports);
    this.exports = instance.exports as unknown as NativeExports;
    this.exports._initialize();
  }

  /** Adds the functions of import modules no one provided yet; a module is provided once. */
  provide(imports: NativeImports): void {
    for (const [from, functions] of Object.entries(imports)) {
      if (this.#imports[from] !== undefined) throw new Error(`node-native.wasm's ${from} imports are already provided`);
      this.#imports[from] = functions;
    }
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
