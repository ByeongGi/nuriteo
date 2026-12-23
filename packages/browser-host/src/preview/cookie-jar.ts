/**
 * The cookies of one preview origin, kept by its service worker. A service worker can neither
 * read the `Cookie` header of a request nor have the browser store a `Set-Cookie` from a response
 * it builds, so the browser's own jar never takes part: this jar stores what the guest sets and
 * writes the `Cookie` header of every request forwarded to it. The guest sees the host
 * `localhost` (service-worker.ts sends `Host: localhost:<port>`), so a cookie is host-only on it.
 *
 * Rules follow RFC 6265bis as Chrome applies them on `http://localhost`, a secure context:
 * `Domain` must name that host (then it is still host-only, there being no subdomains), `Path`
 * defaults to the request's directory, `Max-Age` wins over `Expires`, `Secure` is accepted and
 * sent, `SameSite=None` needs `Secure`, `__Secure-` and `__Host-` prefixes are enforced, and a
 * request a page of another site started carries no `Strict` cookies (and `Lax` ones only on a
 * GET navigation). `HttpOnly` cookies are withheld from page script (`visible`).
 */

export type SameSite = "strict" | "lax" | "none";

export type Cookie = {
  readonly name: string;
  readonly value: string;
  readonly path: string;
  /** Milliseconds since the epoch; null for a session cookie. */
  readonly expires: number | null;
  readonly secure: boolean;
  readonly httpOnly: boolean;
  readonly sameSite: SameSite;
  /** Creation time, kept when a cookie is replaced, for the header's order. */
  readonly created: number;
};

/** Where the jar keeps its cookies between service worker restarts. */
export type CookieStorage = {
  load(): Promise<readonly Cookie[]>;
  put(cookie: Cookie): Promise<void>;
  remove(name: string, path: string): Promise<void>;
};

/** Who started a request, as far as cookies care. */
export type RequestSite = { readonly crossSite: boolean; readonly method: string; readonly navigation: boolean };

/** Chrome's limits: per cookie (name and value together), and per host. */
export const MAX_COOKIE_BYTES = 4096;
export const MAX_COOKIES = 180;
/** Chrome caps a cookie's lifetime at 400 days. */
const MAX_AGE_MS = 400 * 24 * 60 * 60 * 1000;

const HOSTS = new Set(["localhost"]);
const key = (name: string, path: string): string => `${name}\0${path}`;
const encoder = new TextEncoder();

/** RFC 6265bis 5.1.4: the directory of the request path, or `/`. */
export function defaultPath(requestPath: string): string {
  if (!requestPath.startsWith("/")) return "/";
  const slash = requestPath.lastIndexOf("/");
  return slash <= 0 ? "/" : requestPath.slice(0, slash);
}

/** RFC 6265bis 5.1.4 path-match. */
export function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/";
}

/**
 * One `Set-Cookie` value as RFC 6265bis 5.6 parses it, received at `requestPath` at time `now`,
 * from the guest (`fromScript` false) or from page script through `document.cookie` (true, which
 * cannot set `HttpOnly`). Undefined when the cookie is to be ignored.
 */
export function parseSetCookie(
  header: string,
  requestPath: string,
  now: number,
  fromScript = false
): Cookie | undefined {
  const [pair = "", ...attributes] = header.split(";");
  const equals = pair.indexOf("=");
  const name = (equals < 0 ? "" : pair.slice(0, equals)).trim();
  const value = (equals < 0 ? pair : pair.slice(equals + 1)).trim();
  if (name === "" && value === "") return undefined;
  if (/[\x00-\x08\x0a-\x1f\x7f]/.test(name + value)) return undefined;
  if (encoder.encode(name + value).byteLength > MAX_COOKIE_BYTES) return undefined;
  let expires: number | null = null;
  let maxAge: number | undefined;
  let domain: string | undefined;
  let path: string | undefined;
  let secure = false;
  let httpOnly = false;
  let sameSite: SameSite = "lax";
  for (const attribute of attributes) {
    const at = attribute.indexOf("=");
    const attributeName = (at < 0 ? attribute : attribute.slice(0, at)).trim().toLowerCase();
    const attributeValue = at < 0 ? "" : attribute.slice(at + 1).trim();
    switch (attributeName) {
      case "expires": {
        const time = Date.parse(attributeValue);
        if (!Number.isNaN(time)) expires = time;
        break;
      }
      case "max-age":
        if (/^-?\d+$/.test(attributeValue)) maxAge = Number(attributeValue);
        break;
      case "domain":
        domain = attributeValue.replace(/^\./, "").toLowerCase();
        break;
      case "path":
        path = attributeValue.startsWith("/") ? attributeValue : undefined;
        break;
      case "secure":
        secure = true;
        break;
      case "httponly":
        httpOnly = true;
        break;
      case "samesite": {
        const mode = attributeValue.toLowerCase();
        // An unknown value is Chrome's default, Lax.
        sameSite = mode === "strict" || mode === "none" ? mode : "lax";
        break;
      }
    }
  }
  if (maxAge !== undefined) expires = maxAge <= 0 ? Number.NEGATIVE_INFINITY : now + maxAge * 1000;
  if (expires !== null && expires > now + MAX_AGE_MS) expires = now + MAX_AGE_MS;
  // The guest's host is localhost: a Domain naming anything else is rejected, as a browser rejects a Domain its host does not match.
  if (domain !== undefined && domain !== "" && !HOSTS.has(domain)) return undefined;
  if (fromScript && httpOnly) return undefined;
  if (sameSite === "none" && !secure) return undefined;
  if (/^__secure-/i.test(name) && !secure) return undefined;
  if (/^__host-/i.test(name) && (!secure || (domain !== undefined && domain !== "") || path !== "/")) return undefined;
  return { name, value, path: path ?? defaultPath(requestPath), expires, secure, httpOnly, sameSite, created: now };
}

export class CookieJar {
  readonly #storage: CookieStorage | undefined;
  readonly #cookies = new Map<string, Cookie>();
  #loaded: Promise<void> | undefined;
  /** Creation times are kept distinct (as Chrome's microsecond ones are), so the header's order survives a reload. */
  #lastCreated = Number.NEGATIVE_INFINITY;

  constructor(storage?: CookieStorage) {
    this.#storage = storage;
  }

  /** Reads the stored cookies once; every other method waits for it. */
  ready(): Promise<void> {
    this.#loaded ??= (async () => {
      for (const cookie of (await this.#storage?.load()) ?? []) {
        this.#cookies.set(key(cookie.name, cookie.path), cookie);
        this.#lastCreated = Math.max(this.#lastCreated, cookie.created);
      }
    })();
    return this.#loaded;
  }

  /** Stores each `Set-Cookie` of a guest response to a request for `requestPath`. */
  async receive(headers: readonly string[], requestPath: string, now = Date.now()): Promise<void> {
    await this.ready();
    for (const header of headers) await this.#store(parseSetCookie(header, requestPath, now), now);
  }

  /** `document.cookie = text` from a page at `documentPath`: never HttpOnly, and never over an HttpOnly cookie. */
  async write(text: string, documentPath: string, now = Date.now()): Promise<void> {
    await this.ready();
    const cookie = parseSetCookie(text, documentPath, now, true);
    if (cookie !== undefined && this.#cookies.get(key(cookie.name, cookie.path))?.httpOnly === true) return;
    await this.#store(cookie, now);
  }

  /** The `Cookie` header for a request to `requestPath`, or undefined when no cookie applies. */
  async header(requestPath: string, site: RequestSite, now = Date.now()): Promise<string | undefined> {
    const cookies = await this.#matching(requestPath, now, (cookie) => sendable(cookie, site));
    return cookies.length === 0
      ? undefined
      : cookies.map((cookie) => `${cookie.name === "" ? "" : `${cookie.name}=`}${cookie.value}`).join("; ");
  }

  /** What `document.cookie` reads in a page at `documentPath`: the cookies that are not HttpOnly. */
  async visible(documentPath: string, now = Date.now()): Promise<string> {
    const cookies = await this.#matching(documentPath, now, (cookie) => !cookie.httpOnly);
    return cookies.map((cookie) => `${cookie.name === "" ? "" : `${cookie.name}=`}${cookie.value}`).join("; ");
  }

  /** Every cookie page script may read, as `[name, value, path]` in `Cookie` header order; a page filters by its own path. */
  async forScript(now = Date.now()): Promise<[string, string, string][]> {
    const cookies = await this.#matching("/", now, (cookie) => !cookie.httpOnly, true);
    return cookies.map((cookie) => [cookie.name, cookie.value, cookie.path]);
  }

  async #matching(path: string, now: number, keep: (cookie: Cookie) => boolean, anyPath = false): Promise<Cookie[]> {
    await this.ready();
    const found: Cookie[] = [];
    for (const cookie of [...this.#cookies.values()]) {
      if (cookie.expires !== null && cookie.expires <= now) {
        await this.#remove(cookie);
        continue;
      }
      if ((anyPath || pathMatches(path, cookie.path)) && keep(cookie)) found.push(cookie);
    }
    // RFC 6265bis 5.7.3: longer paths first, then earlier creation.
    return found.sort((a, b) => b.path.length - a.path.length || a.created - b.created);
  }

  async #store(cookie: Cookie | undefined, now: number): Promise<void> {
    if (cookie === undefined) return;
    const id = key(cookie.name, cookie.path);
    const prior = this.#cookies.get(id);
    if (cookie.expires !== null && cookie.expires <= now) {
      if (prior !== undefined) await this.#remove(prior);
      return;
    }
    let kept = cookie;
    if (prior !== undefined) kept = { ...cookie, created: prior.created };
    else {
      this.#lastCreated = Math.max(cookie.created, this.#lastCreated + 0.001);
      kept = { ...cookie, created: this.#lastCreated };
    }
    this.#cookies.set(id, kept);
    await this.#storage?.put(kept);
    if (this.#cookies.size > MAX_COOKIES) {
      const oldest = [...this.#cookies.values()].sort((a, b) => a.created - b.created)[0];
      if (oldest !== undefined) await this.#remove(oldest);
    }
  }

  async #remove(cookie: Cookie): Promise<void> {
    this.#cookies.delete(key(cookie.name, cookie.path));
    await this.#storage?.remove(cookie.name, cookie.path);
  }
}

function sendable(cookie: Cookie, site: RequestSite): boolean {
  if (!site.crossSite || cookie.sameSite === "none") return true;
  return cookie.sameSite === "lax" && site.navigation && (site.method === "GET" || site.method === "HEAD");
}

/** The jar's storage in the preview origin's IndexedDB: as long-lived as the origin's other storage. */
export function indexedDbCookies(factory: IDBFactory, name = "vk-preview-cookies"): CookieStorage {
  const STORE = "cookies";
  let opened: Promise<IDBDatabase> | undefined;
  const database = (): Promise<IDBDatabase> =>
    (opened ??= new Promise((resolve, reject) => {
      const request = factory.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: ["name", "path"] });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }));
  const run = async <T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const transaction = (await database()).transaction(STORE, mode);
    const request = action(transaction.objectStore(STORE));
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  };
  return {
    load: async () =>
      ((await run("readonly", (store) => store.getAll())) as Cookie[]).filter(
        (cookie) => typeof cookie?.name === "string" && typeof cookie.path === "string"
      ),
    put: async (cookie) => void (await run("readwrite", (store) => store.put(cookie))),
    remove: async (cookieName, path) => void (await run("readwrite", (store) => store.delete([cookieName, path])))
  };
}
