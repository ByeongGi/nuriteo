/** Where `process.env` keeps its variables. */
export type EnvStore = {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key: string): void;
  has(key: string): boolean;
  keys(): string[];
};

const LOCK = 0;
const VERSION = 1;
const LENGTH = 2;
const HEADER = 12;
const MAX_BYTES = 16 << 20;

/**
 * The environment of every thread that shares it (`SHARE_ENV`), as node::KVStore is shared: a
 * JSON image in a growable SharedArrayBuffer, a lock word and a version each reader compares
 * against its cached copy.
 */
export class SharedEnv implements EnvStore {
  readonly buffer: SharedArrayBuffer;
  readonly #words: Int32Array;
  #version = -1;
  #cache = new Map<string, string>();

  constructor(buffer: SharedArrayBuffer) {
    this.buffer = buffer;
    this.#words = new Int32Array(buffer, 0, 3);
  }

  static create(entries: Iterable<[string, string]>): SharedEnv {
    const env = new SharedEnv(new SharedArrayBuffer(HEADER, { maxByteLength: MAX_BYTES }));
    env.#write(new Map(entries));
    return env;
  }

  get(key: string): string | undefined {
    return this.#read().get(key);
  }

  has(key: string): boolean {
    return this.#read().has(key);
  }

  keys(): string[] {
    return [...this.#read().keys()];
  }

  set(key: string, value: string): void {
    this.#update((entries) => entries.set(key, value));
  }

  delete(key: string): void {
    this.#update((entries) => entries.delete(key));
  }

  #read(): Map<string, string> {
    const version = Atomics.load(this.#words, VERSION);
    if (version === this.#version) return this.#cache;
    this.#lock();
    try {
      this.#load();
    } finally {
      this.#unlock();
    }
    return this.#cache;
  }

  #load(): void {
    const length = Atomics.load(this.#words, LENGTH);
    // TextDecoder refuses views of shared memory.
    const bytes = new Uint8Array(this.buffer, HEADER, length).slice();
    this.#cache = new Map(Object.entries(JSON.parse(new TextDecoder().decode(bytes)) as Record<string, string>));
    this.#version = Atomics.load(this.#words, VERSION);
  }

  #update(change: (entries: Map<string, string>) => void): void {
    this.#lock();
    try {
      this.#load();
      change(this.#cache);
      this.#write(this.#cache);
    } finally {
      this.#unlock();
    }
  }

  #write(entries: Map<string, string>): void {
    const bytes = new TextEncoder().encode(JSON.stringify(Object.fromEntries(entries)));
    if (HEADER + bytes.byteLength > this.buffer.byteLength) this.buffer.grow(HEADER + bytes.byteLength);
    new Uint8Array(this.buffer, HEADER, bytes.byteLength).set(bytes);
    Atomics.store(this.#words, LENGTH, bytes.byteLength);
    this.#version = Atomics.add(this.#words, VERSION, 1) + 1;
    this.#cache = entries;
  }

  #lock(): void {
    while (Atomics.compareExchange(this.#words, LOCK, 0, 1) !== 0) Atomics.wait(this.#words, LOCK, 1, 1);
  }

  #unlock(): void {
    Atomics.store(this.#words, LOCK, 0);
    Atomics.notify(this.#words, LOCK, 1);
  }
}

export class LocalEnv implements EnvStore {
  readonly #values: Map<string, string>;

  constructor(initial: Readonly<Record<string, string>>) {
    this.#values = new Map(Object.entries(initial));
  }

  get = (key: string): string | undefined => this.#values.get(key);
  has = (key: string): boolean => this.#values.has(key);
  keys = (): string[] => [...this.#values.keys()];
  set = (key: string, value: string): void => void this.#values.set(key, value);
  delete = (key: string): void => void this.#values.delete(key);
}

/** Every `process.env` proxy made, as env_proxy_ctor_template's HasInstance recognizes them. */
const envProxies = new WeakSet<object>();

/** Node 26 process_wrap.getEnvPairs: `KEY=value` for each variable of a real `process.env`, else undefined. */
export function envPairs(value: unknown): string[] | undefined {
  if (typeof value !== "object" || value === null || !envProxies.has(value)) return undefined;
  const env = value as Record<string, string>;
  return Object.keys(env).map((key) => `${key}=${env[key] ?? ""}`);
}

/** `process.env`: string values only, as node_env_var.cc's interceptors enforce, over a store that can become shared. */
export class ProcessEnv {
  readonly proxy: Record<string, string>;
  #store: EnvStore;

  constructor(store: EnvStore) {
    this.#store = store;
    const env = this;
    this.proxy = new Proxy(Object.create(null) as Record<string, string>, {
      get: (_target, key) => (typeof key === "string" ? env.#store.get(key) : undefined),
      set(_target, key, value: unknown) {
        if (typeof key === "symbol") throw new TypeError("Cannot convert a Symbol value to a string");
        env.#store.set(key, String(value));
        return true;
      },
      has: (_target, key) => typeof key === "string" && env.#store.has(key),
      deleteProperty: (_target, key) => typeof key === "string" && (env.#store.delete(key), true),
      ownKeys: () => env.#store.keys(),
      getOwnPropertyDescriptor: (_target, key) =>
        typeof key === "string" && env.#store.has(key)
          ? { value: env.#store.get(key), writable: true, enumerable: true, configurable: true }
          : undefined,
      defineProperty(_target, key, descriptor) {
        if (typeof key === "symbol" || !("value" in descriptor)) return false;
        env.#store.set(key, String(descriptor.value));
        return true;
      }
    });
    envProxies.add(this.proxy);
  }

  /** Moves the variables into shared memory, once, and returns it for a `SHARE_ENV` worker. */
  share(): SharedArrayBuffer {
    if (!(this.#store instanceof SharedEnv)) {
      const store = this.#store;
      this.#store = SharedEnv.create(store.keys().map((key) => [key, store.get(key) ?? ""]));
    }
    return (this.#store as SharedEnv).buffer;
  }
}
