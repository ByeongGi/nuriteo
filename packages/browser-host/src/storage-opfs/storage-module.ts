/** One instance of `system_storage_wasm.wasm` bound to a `StorageDevice`. */
import { DEVICE_ERRNO, DeviceError } from "./device.ts";
import type { StorageDevice } from "./device.ts";

export const ENTRY_KIND = Object.freeze({ file: 0, dir: 1, symlink: 2 });
export type EntryKind = keyof typeof ENTRY_KIND;

export type StoreStats = {
  readonly inodes: number;
  readonly packs: number;
  readonly packBytes: number;
  readonly liveBytes: number;
  readonly journalBytes: number;
  readonly pendingBytes: number;
  readonly generation: number;
};

export class StorageError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = "StorageError";
    this.code = code;
  }
}

type Exports = {
  readonly memory: WebAssembly.Memory;
  readonly st_buffer: (len: number) => number;
  readonly st_buffer_len: () => number;
  readonly st_heap_bytes: () => number;
  readonly st_open: (packCap: bigint) => number;
  readonly st_close: () => void;
  readonly st_put: (pathLen: number, kind: number, sec: bigint) => bigint;
  readonly st_get: (pathLen: number) => bigint;
  readonly st_remove: (pathLen: number, sec: bigint) => bigint;
  readonly st_rename: (fromLen: number, sec: bigint) => bigint;
  readonly st_commit: () => bigint;
  readonly st_checkpoint: () => bigint;
  readonly st_compact: () => bigint;
  readonly st_tick: (nowMs: bigint) => bigint;
  readonly st_stats: () => bigint;
  readonly st_manifest: () => bigint;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function seconds(): bigint {
  return BigInt(Math.floor(Date.now() / 1000));
}

/** Calls the device, turning any throw into the negative code the store expects. */
function guarded<T extends number | bigint>(fail: (code: number) => T, onError: (error: unknown) => void, call: () => T): T {
  try {
    return call();
  } catch (error) {
    onError(error);
    return fail(error instanceof DeviceError ? error.code : DEVICE_ERRNO.EIO);
  }
}

function deviceImports(device: StorageDevice, memory: () => WebAssembly.Memory, onError: (error: unknown) => void): WebAssembly.ModuleImports {
  const bytes = (ptr: number, len: number) => new Uint8Array(memory().buffer, ptr, len);
  const name = (ptr: number, len: number) => decoder.decode(bytes(ptr, len));
  const code = (call: () => number) => guarded((c) => c, onError, call);
  const done = (call: () => void) =>
    code(() => {
      call();
      return 0;
    });
  return {
    list: (ptr: number, cap: number) =>
      code(() => {
        const text = encoder.encode(device.list().join("\n"));
        if (text.length <= cap) bytes(ptr, text.length).set(text);
        return text.length;
      }),
    len: (ptr: number, len: number) => guarded(BigInt, onError, () => BigInt(device.len(name(ptr, len)))),
    read: (ptr: number, len: number, off: bigint, buf: number, bufLen: number) =>
      code(() => device.read(name(ptr, len), Number(off), bytes(buf, bufLen))),
    write: (ptr: number, len: number, off: bigint, data: number, dataLen: number) =>
      done(() => device.write(name(ptr, len), Number(off), bytes(data, dataLen))),
    truncate: (ptr: number, len: number, size: bigint) => done(() => device.truncate(name(ptr, len), Number(size))),
    flush: (ptr: number, len: number) => done(() => device.flush(name(ptr, len))),
    remove: (ptr: number, len: number) => done(() => device.remove(name(ptr, len)))
  };
}

export class StorageStore {
  /** The last error a device call threw, kept because the store only sees its code. */
  lastDeviceError: unknown;
  private readonly exports: Exports;

  private constructor(exports: Exports) {
    this.exports = exports;
  }

  static async instantiate(source: WebAssembly.Module | BufferSource, device: StorageDevice): Promise<StorageStore> {
    let memory: WebAssembly.Memory | undefined;
    let store: StorageStore | undefined;
    const imports = {
      storage_device: deviceImports(
        device,
        () => {
          if (memory === undefined) throw new Error("storage module called the device before instantiation finished");
          return memory;
        },
        (error) => {
          if (store !== undefined) store.lastDeviceError = error;
        }
      )
    };
    const instance =
      source instanceof WebAssembly.Module ? await WebAssembly.instantiate(source, imports) : (await WebAssembly.instantiate(source, imports)).instance;
    const exports = instance.exports as unknown as Exports;
    memory = exports.memory;
    store = new StorageStore(exports);
    return store;
  }

  /** Bytes of wasm linear memory; it only grows. */
  get memoryBytes(): number {
    return this.exports.memory.buffer.byteLength;
  }

  /** Heap bytes the module has allocated and not freed; the argument buffer keeps its capacity. */
  get heapBytes(): number {
    return this.exports.st_heap_bytes();
  }

  /** Opens or recovers the store; `packCap` 0 keeps the store's default. */
  open(packCap = 0): void {
    this.check(BigInt(this.exports.st_open(BigInt(packCap))), "open");
  }

  /** Drops the open store without committing. */
  close(): void {
    this.exports.st_close();
  }

  put(path: string, kind: EntryKind, data: Uint8Array = new Uint8Array(0), sec = seconds()): void {
    const pathLen = this.args(encoder.encode(path), data);
    this.check(this.exports.st_put(pathLen, ENTRY_KIND[kind], sec), `put ${path}`);
  }

  get(path: string): Uint8Array {
    const pathLen = this.args(encoder.encode(path));
    const len = Number(this.check(this.exports.st_get(pathLen), `get ${path}`));
    return this.buffer(len).slice();
  }

  remove(path: string, sec = seconds()): void {
    this.check(this.exports.st_remove(this.args(encoder.encode(path)), sec), `remove ${path}`);
  }

  rename(from: string, to: string, sec = seconds()): void {
    this.check(this.exports.st_rename(this.args(encoder.encode(from), encoder.encode(to)), sec), `rename ${from}`);
  }

  commit(): void {
    this.check(this.exports.st_commit(), "commit");
  }

  checkpoint(): void {
    this.check(this.exports.st_checkpoint(), "checkpoint");
  }

  /** Returns the packs retired. */
  compact(): number {
    return Number(this.check(this.exports.st_compact(), "compact"));
  }

  /** Runs the commit policy; returns whether it committed. */
  tick(nowMs: number): boolean {
    return this.check(this.exports.st_tick(BigInt(Math.floor(nowMs))), "tick") === 1n;
  }

  stats(): StoreStats {
    this.check(this.exports.st_stats(), "stats");
    return JSON.parse(this.text()) as StoreStats;
  }

  /** One line per entry, `kind size crc32c path`, in the store's walk order. */
  manifest(): string {
    this.check(this.exports.st_manifest(), "manifest");
    return this.text();
  }

  private args(first: Uint8Array, rest: Uint8Array = new Uint8Array(0)): number {
    const ptr = this.exports.st_buffer(first.length + rest.length);
    const view = new Uint8Array(this.exports.memory.buffer, ptr, first.length + rest.length);
    view.set(first);
    view.set(rest, first.length);
    return first.length;
  }

  private buffer(len = this.exports.st_buffer_len()): Uint8Array {
    return new Uint8Array(this.exports.memory.buffer, this.exports.st_buffer(0), len);
  }

  private text(): string {
    return decoder.decode(this.buffer());
  }

  private check(ret: bigint, what: string): bigint {
    const cause = this.lastDeviceError;
    this.lastDeviceError = undefined;
    if (ret >= 0n) return ret;
    const message = this.text();
    const detail = cause instanceof Error ? `; device: ${cause.message}` : "";
    throw new StorageError(Number(ret), `${what} failed (${ret}): ${message}${detail}`);
  }
}
