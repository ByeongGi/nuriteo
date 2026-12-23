// The shared package cache's own side (docs/design/virtual-kernel.md 9.4). It runs in a frame on a
// code-free origin and is the only writer of its store: on a miss it fetches the tarball URL that
// is the entry's key itself, so a project can choose which public tarball gets cached but never
// what bytes stand under a key. Kernels reach it over a MessagePort and may only `get` and
// `suspect`; clearing and usage come from the app. The store is bounded and evicts the least
// recently used tarballs.
import { integrityOf, MAX_TARBALL_BYTES, parseCacheRequest, tarballKey } from "./package-cache.ts";
import type { CacheReply } from "./package-cache.ts";

/** What the store keeps beside each tarball's bytes. */
export type StoredTarball = {
  readonly key: string;
  readonly integrity: string;
  readonly size: number;
  readonly usedAt: number;
};

export interface TarballStore {
  read(key: string): Promise<{ readonly integrity: string; readonly body: Uint8Array<ArrayBuffer> } | undefined>;
  write(entry: StoredTarball, body: Uint8Array<ArrayBuffer>): Promise<void>;
  touch(key: string, usedAt: number): Promise<void>;
  remove(key: string): Promise<void>;
  list(): Promise<StoredTarball[]>;
  clear(): Promise<void>;
}

/** A store for tests and for a browser without IndexedDB. */
export class MemoryTarballStore implements TarballStore {
  readonly #entries = new Map<string, { entry: StoredTarball; body: Uint8Array<ArrayBuffer> }>();

  async read(key: string): Promise<{ readonly integrity: string; readonly body: Uint8Array<ArrayBuffer> } | undefined> {
    const found = this.#entries.get(key);
    return found === undefined ? undefined : { integrity: found.entry.integrity, body: found.body.slice() };
  }

  async write(entry: StoredTarball, body: Uint8Array<ArrayBuffer>): Promise<void> {
    this.#entries.set(entry.key, { entry, body: body.slice() });
  }

  async touch(key: string, usedAt: number): Promise<void> {
    const found = this.#entries.get(key);
    if (found !== undefined) found.entry = { ...found.entry, usedAt };
  }

  async remove(key: string): Promise<void> {
    this.#entries.delete(key);
  }

  async list(): Promise<StoredTarball[]> {
    return [...this.#entries.values()].map(({ entry }) => entry);
  }

  async clear(): Promise<void> {
    this.#entries.clear();
  }

  /** Test access: overwrite an entry's bytes as a damaged disk would. */
  corrupt(key: string): void {
    const found = this.#entries.get(key);
    if (found !== undefined && found.body.byteLength > 0) found.body[0] = (found.body[0] ?? 0) ^ 0xff;
  }
}

const DATABASE = "nuriteo-package-cache";
const ENTRIES = "entries";
const BODIES = "bodies";

function done(request: IDBRequest): Promise<unknown> {
  return new Promise((resolve, reject) => {
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => reject(request.error ?? new Error("IndexedDB request failed")));
  });
}

function committed(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.addEventListener("complete", () => resolve());
    transaction.addEventListener("abort", () =>
      reject(transaction.error ?? new Error("IndexedDB transaction aborted"))
    );
    transaction.addEventListener("error", () => reject(transaction.error ?? new Error("IndexedDB transaction failed")));
  });
}

function isStored(value: unknown): value is StoredTarball {
  if (typeof value !== "object" || value === null) return false;
  const { key, integrity, size, usedAt } = value as Record<string, unknown>;
  return (
    typeof key === "string" && typeof integrity === "string" && typeof size === "number" && typeof usedAt === "number"
  );
}

/**
 * The cache frame's store: entry records and bodies in two object stores, so eviction lists
 * records without reading bodies. Bodies are Blobs, which Chrome keeps as files beside the database.
 */
export class IndexedDbTarballStore implements TarballStore {
  readonly #db: IDBDatabase;

  private constructor(db: IDBDatabase) {
    this.#db = db;
  }

  static async open(name = DATABASE): Promise<IndexedDbTarballStore> {
    const request = indexedDB.open(name, 1);
    request.addEventListener("upgradeneeded", () => {
      request.result.createObjectStore(ENTRIES, { keyPath: "key" });
      request.result.createObjectStore(BODIES);
    });
    return new IndexedDbTarballStore((await done(request)) as IDBDatabase);
  }

  async read(key: string): Promise<{ readonly integrity: string; readonly body: Uint8Array<ArrayBuffer> } | undefined> {
    const transaction = this.#db.transaction([ENTRIES, BODIES], "readonly");
    const [entry, body] = await Promise.all([
      done(transaction.objectStore(ENTRIES).get(key)),
      done(transaction.objectStore(BODIES).get(key))
    ]);
    if (!isStored(entry) || !(body instanceof Blob)) return undefined;
    return { integrity: entry.integrity, body: new Uint8Array(await body.arrayBuffer()) };
  }

  async write(entry: StoredTarball, body: Uint8Array<ArrayBuffer>): Promise<void> {
    const transaction = this.#db.transaction([ENTRIES, BODIES], "readwrite");
    transaction.objectStore(BODIES).put(new Blob([body]), entry.key);
    transaction.objectStore(ENTRIES).put(entry);
    await committed(transaction);
  }

  async touch(key: string, usedAt: number): Promise<void> {
    const transaction = this.#db.transaction(ENTRIES, "readwrite");
    const store = transaction.objectStore(ENTRIES);
    const entry = await done(store.get(key));
    if (isStored(entry)) store.put({ ...entry, usedAt });
    await committed(transaction);
  }

  async remove(key: string): Promise<void> {
    const transaction = this.#db.transaction([ENTRIES, BODIES], "readwrite");
    transaction.objectStore(ENTRIES).delete(key);
    transaction.objectStore(BODIES).delete(key);
    await committed(transaction);
  }

  async list(): Promise<StoredTarball[]> {
    const all = await done(this.#db.transaction(ENTRIES, "readonly").objectStore(ENTRIES).getAll());
    return Array.isArray(all) ? all.filter(isStored) : [];
  }

  async clear(): Promise<void> {
    const transaction = this.#db.transaction([ENTRIES, BODIES], "readwrite");
    transaction.objectStore(ENTRIES).clear();
    transaction.objectStore(BODIES).clear();
    await committed(transaction);
  }
}

export type PackageCacheUsage = { readonly entries: number; readonly bytes: number };

export type PackageCacheServiceOptions = {
  readonly store: TarballStore;
  readonly fetch?: typeof fetch;
  /** The most the store holds before it evicts the least recently used tarballs. */
  readonly maxBytes?: number;
  readonly now?: () => number;
};

/** 2 GiB: a few hundred projects' worth of Vite and Next tarballs, well inside a profile's quota. */
export const DEFAULT_CACHE_BYTES = 2 * 1024 ** 3;

type Answer =
  | {
      readonly kind: "tarball";
      readonly body: Uint8Array<ArrayBuffer>;
      readonly integrity: string;
      readonly source: "cache" | "network";
    }
  | { readonly kind: "miss"; readonly reason: string };

async function readBounded(response: Response, limit: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > limit || response.body === null) {
    void response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const parts: Uint8Array[] = [];
  let total = 0;
  const reader = response.body.getReader();
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    total += part.value.byteLength;
    if (total > limit) {
      void reader.cancel().catch(() => undefined);
      return undefined;
    }
    parts.push(part.value);
  }
  const body = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    body.set(part, at);
    at += part.byteLength;
  }
  return body;
}

export class PackageCacheService {
  readonly #store: TarballStore;
  readonly #fetch: typeof fetch;
  readonly #maxBytes: number;
  readonly #now: () => number;
  readonly #inFlight = new Map<string, Promise<Answer>>();

  constructor(options: PackageCacheServiceOptions) {
    this.#store = options.store;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#maxBytes = options.maxBytes ?? DEFAULT_CACHE_BYTES;
    this.#now = options.now ?? Date.now;
  }

  /** Answers one kernel's port: `get` and `suspect`, nothing else. Malformed messages are dropped. */
  serve(port: MessagePort): void {
    port.addEventListener("message", (message: MessageEvent<unknown>) => {
      const request = parseCacheRequest(message.data);
      if (request === undefined) return;
      if (request.kind === "suspect") {
        void this.recheck(request.url).catch(() => undefined);
        return;
      }
      void this.get(request.url).then(
        (answer) => {
          if (answer.kind === "miss")
            port.postMessage({ kind: "miss", id: request.id, reason: answer.reason } satisfies CacheReply);
          else
            port.postMessage(
              {
                kind: "tarball",
                id: request.id,
                body: answer.body.buffer,
                integrity: answer.integrity,
                source: answer.source
              } satisfies CacheReply,
              [answer.body.buffer]
            );
        },
        (error: unknown) =>
          port.postMessage({ kind: "miss", id: request.id, reason: String(error).slice(0, 500) } satisfies CacheReply)
      );
    });
    port.start();
  }

  /** The tarball at `url`: stored, or fetched by the cache and stored. Concurrent requests for one key share a fetch. */
  async get(url: string): Promise<Answer> {
    const key = tarballKey(url);
    if (key === undefined) return { kind: "miss", reason: "not a registry tarball the shared cache holds" };
    const stored = await this.#store.read(key).catch(() => undefined);
    if (stored !== undefined) {
      void this.#store.touch(key, this.#now()).catch(() => undefined);
      return { kind: "tarball", body: stored.body, integrity: stored.integrity, source: "cache" };
    }
    const running = this.#inFlight.get(key);
    if (running !== undefined) return copy(await running);
    const fetching = this.#fill(key).finally(() => this.#inFlight.delete(key));
    this.#inFlight.set(key, fetching);
    return copy(await fetching);
  }

  /** Drops `url`'s entry only if its bytes no longer have the digest stored with them. */
  async recheck(url: string): Promise<boolean> {
    const key = tarballKey(url);
    if (key === undefined) return false;
    const stored = await this.#store.read(key);
    if (stored === undefined || (await integrityOf(stored.body)) === stored.integrity) return false;
    await this.#store.remove(key);
    return true;
  }

  async usage(): Promise<PackageCacheUsage> {
    const entries = await this.#store.list();
    return { entries: entries.length, bytes: entries.reduce((total, entry) => total + entry.size, 0) };
  }

  async clear(): Promise<PackageCacheUsage> {
    const before = await this.usage();
    await this.#store.clear();
    return before;
  }

  async #fill(key: string): Promise<Answer> {
    let response: Response;
    try {
      response = await this.#fetch(key, {
        mode: "cors",
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer"
      });
    } catch (error) {
      return { kind: "miss", reason: `the cache could not fetch ${key}: ${String(error)}` };
    }
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => undefined);
      return { kind: "miss", reason: `${key} answered ${response.status}` };
    }
    const body = await readBounded(response, MAX_TARBALL_BYTES).catch(() => undefined);
    if (body === undefined)
      return { kind: "miss", reason: `${key} is larger than ${MAX_TARBALL_BYTES} bytes or failed midway` };
    const integrity = await integrityOf(body);
    await this.#store.write({ key, integrity, size: body.byteLength, usedAt: this.#now() }, body).then(
      () => this.#evict(),
      () => undefined
    );
    return { kind: "tarball", body, integrity, source: "network" };
  }

  /** Removes the least recently used entries until the store is within its bound. */
  async #evict(): Promise<void> {
    const entries = (await this.#store.list()).sort((left, right) => left.usedAt - right.usedAt);
    let total = entries.reduce((sum, entry) => sum + entry.size, 0);
    for (const entry of entries) {
      if (total <= this.#maxBytes) return;
      await this.#store.remove(entry.key);
      total -= entry.size;
    }
  }
}

/** Each waiter gets bytes of its own, since a reply transfers its buffer away. */
function copy(answer: Answer): Answer {
  return answer.kind === "tarball" ? { ...answer, body: answer.body.slice() } : answer;
}
