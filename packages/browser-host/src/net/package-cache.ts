// The shared package cache (docs/design/virtual-kernel.md 9.4): registry tarballs that every
// project's kernel in one browser profile reuses, held by a frame on a code-free origin of its own.
// This module is what both sides agree on: which URLs the cache may hold and under which key, the
// integrity every entry carries, the messages on the port between a kernel and the cache, and
// the kernel's client, which checks each tarball's digest before the relay hands it to npm.

/** Registries whose tarballs the shared cache holds. Each answers CORS GETs without credentials. */
export const PACKAGE_CACHE_HOSTS: readonly string[] = ["registry.npmjs.org"];

/** The largest tarball the cache stores or hands over; a larger one goes through the relay's own fetch. */
export const MAX_TARBALL_BYTES = 64 << 20;

/** A tarball's place on a registry: `/<name>/-/<file>.tgz` or `/@<scope>/<name>/-/<file>.tgz`. */
const TARBALL_PATH =
  /^\/(?:@[A-Za-z0-9~][\w.~-]*(?:\/|%2[Ff]))?[A-Za-z0-9~][\w.~-]*\/-\/[A-Za-z0-9~@][\w.~@%-]*\.tgz$/u;

/**
 * The cache key of a URL the shared cache may hold, or undefined for any other URL. Only plain
 * tarball paths on PACKAGE_CACHE_HOSTS over https on the default port qualify: no credentials, no
 * query, no fragment, no dot segments. The key is the URL's serialization, so two spellings of one
 * request share an entry and a key always names the URL the cache fetched for it.
 */
export function tarballKey(url: string | URL): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  )
    return undefined;
  if (!PACKAGE_CACHE_HOSTS.includes(parsed.hostname)) return undefined;
  // `new URL` resolves dot segments; an encoded one (`%2e`) would survive it, so refuse any.
  if (/%2e/iu.test(parsed.pathname) || !TARBALL_PATH.test(parsed.pathname)) return undefined;
  return parsed.href;
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let at = 0; at < bytes.byteLength; at += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

/** The Subresource Integrity string npm's lockfiles use: `sha512-` and the digest in base64. */
export async function integrityOf(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return `sha512-${base64(new Uint8Array(await crypto.subtle.digest("SHA-512", bytes)))}`;
}

/** Whether `bytes` have the digest `integrity` names; anything but a well-formed sha512 integrity is a mismatch. */
export async function matchesIntegrity(bytes: Uint8Array<ArrayBuffer>, integrity: string): Promise<boolean> {
  if (!/^sha512-[A-Za-z0-9+/]{86}==$/u.test(integrity)) return false;
  return (await integrityOf(bytes)) === integrity;
}

/**
 * What a kernel asks the cache. `get` answers with the tarball, from the cache or fetched and
 * stored by the cache itself; `suspect` reports a tarball whose digest did not match, which the
 * cache checks again on its own and drops only if it is corrupt.
 */
export type CacheRequest =
  | { readonly kind: "get"; readonly id: number; readonly url: string }
  | { readonly kind: "suspect"; readonly url: string };

export type CacheReply =
  | {
      readonly kind: "tarball";
      readonly id: number;
      readonly body: ArrayBuffer;
      readonly integrity: string;
      readonly source: "cache" | "network";
    }
  | { readonly kind: "miss"; readonly id: number; readonly reason: string };

type Fields = Readonly<Record<string, unknown>>;

function fields(value: unknown): Fields | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : undefined;
}

const isId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** A request from a kernel, or undefined for anything malformed: the cache does not trust the kernel. */
export function parseCacheRequest(value: unknown): CacheRequest | undefined {
  const record = fields(value);
  if (record === undefined || typeof record["url"] !== "string" || record["url"].length > 2048) return undefined;
  if (record["kind"] === "get" && isId(record["id"])) return { kind: "get", id: record["id"], url: record["url"] };
  if (record["kind"] === "suspect") return { kind: "suspect", url: record["url"] };
  return undefined;
}

/** A reply from the cache, or undefined for anything malformed. */
export function parseCacheReply(value: unknown): CacheReply | undefined {
  const record = fields(value);
  if (record === undefined || !isId(record["id"])) return undefined;
  const id = record["id"];
  if (record["kind"] === "miss")
    return { kind: "miss", id, reason: typeof record["reason"] === "string" ? record["reason"].slice(0, 500) : "" };
  const { body, integrity, source } = record;
  if (
    record["kind"] !== "tarball" ||
    !(body instanceof ArrayBuffer) ||
    body.byteLength > MAX_TARBALL_BYTES ||
    typeof integrity !== "string" ||
    (source !== "cache" && source !== "network")
  )
    return undefined;
  return { kind: "tarball", id, body, integrity, source };
}

/** A tarball the cache handed over, its digest checked. */
export type CachedTarball = {
  readonly body: Uint8Array<ArrayBuffer>;
  readonly integrity: string;
  readonly source: "cache" | "network";
};

/**
 * A kernel's end of the port to the shared cache. `get` never throws: a cache that is gone, slow,
 * or wrong leaves the request to the relay's own fetch. A tarball whose bytes do not have the
 * digest the cache stored with them is not handed over, and the cache is told.
 */
export class PackageCacheClient {
  readonly stats = { hits: 0, stored: 0, misses: 0, rejected: 0 };
  readonly #port: MessagePort;
  readonly #timeoutMs: number;
  readonly #pending = new Map<number, (reply: CacheReply | undefined) => void>();
  #next = 1;
  #closed = false;

  constructor(port: MessagePort, options: { readonly timeoutMs?: number } = {}) {
    this.#port = port;
    this.#timeoutMs = options.timeoutMs ?? 120_000;
    port.addEventListener("message", (message: MessageEvent<unknown>) => {
      const reply = parseCacheReply(message.data);
      if (reply === undefined) return;
      const resolve = this.#pending.get(reply.id);
      this.#pending.delete(reply.id);
      resolve?.(reply);
    });
    // Chrome tells a port its other end went away; the requests waiting on it go to the network.
    port.addEventListener("close", () => this.close());
    port.start();
  }

  /** The tarball at `url` from the shared cache, or undefined when the relay should fetch it itself. */
  async get(url: string): Promise<CachedTarball | undefined> {
    const key = tarballKey(url);
    if (key === undefined || this.#closed) return undefined;
    const id = this.#next++;
    const reply = await new Promise<CacheReply | undefined>((resolve) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        resolve(undefined);
      }, this.#timeoutMs);
      this.#pending.set(id, (answer) => {
        clearTimeout(timer);
        resolve(answer);
      });
      this.#port.postMessage({ kind: "get", id, url: key } satisfies CacheRequest);
    });
    if (reply?.kind !== "tarball") {
      this.stats.misses += 1;
      return undefined;
    }
    const body = new Uint8Array(reply.body);
    if (!(await matchesIntegrity(body, reply.integrity))) {
      this.stats.rejected += 1;
      this.#port.postMessage({ kind: "suspect", url: key } satisfies CacheRequest);
      return undefined;
    }
    if (reply.source === "cache") this.stats.hits += 1;
    else this.stats.stored += 1;
    return { body, integrity: reply.integrity, source: reply.source };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const resolve of this.#pending.values()) resolve(undefined);
    this.#pending.clear();
    this.#port.close();
  }
}
