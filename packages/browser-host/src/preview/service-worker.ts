import { ConnectionRefused, ConnectionReset, KernelNetClient } from "../net/connection.ts";
import { GuestHttp } from "../net/guest-http.ts";
import { tlsClients } from "../net/tls-client.ts";
import type { TlsConnect } from "../net/tls-client.ts";
import { HOP_BY_HOP, NoResponse } from "../net/http1.ts";
import type { HeaderList } from "../net/http1.ts";
import { CookieJar, indexedDbCookies } from "./cookie-jar.ts";
import type { CookieStorage } from "./cookie-jar.ts";
import {
  ASSET_PREFIX,
  COOKIE_HEADER,
  COOKIE_SHIM,
  COOKIE_WRITE,
  COOKIE_WRITES_HEADER,
  COOKIES_CHANGED,
  COOKIES_HEADER,
  isGrant,
  NET_REQUEST,
  previewPortOf,
  WEBSOCKET_PRELUDE
} from "./protocol.ts";
import type { PageMode } from "./protocol.ts";

type WaitUntilEvent = { waitUntil(promise: Promise<unknown>): void };
type WindowClient = { postMessage(message: unknown): void };

/** The parts of `ServiceWorkerGlobalScope` the preview worker uses. */
export type PreviewWorkerScope = {
  readonly location: { readonly href: string };
  readonly clients: {
    matchAll(options: { type: "window"; includeUncontrolled: boolean }): Promise<readonly WindowClient[]>;
    claim(): Promise<void>;
  };
  skipWaiting(): Promise<void>;
  addEventListener(type: "install", listener: (event: WaitUntilEvent) => void): void;
  addEventListener(type: "activate", listener: (event: WaitUntilEvent) => void): void;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  addEventListener(
    type: "fetch",
    listener: (
      event: WaitUntilEvent & { readonly request: Request; respondWith(response: Promise<Response>): void }
    ) => void
  ): void;
};

export type PreviewWorkerOptions = {
  /** The module every preview document loads first: the WebSocket shim and port supply (`client.ts`). */
  readonly clientScript: string;
  /**
   * Answers the document's request for `clientScript`, and is called once while the worker installs
   * so it can keep the script (kept-assets.ts). Without it the script comes from the network, which
   * must then serve it for as long as the preview is open.
   */
  readonly client?: () => Promise<Response>;
  /**
   * Source of a classic script that runs first in every guest page, before the page is parsed and so
   * before `clientScript`, which is a module.
   */
  readonly prelude?: string;
  /** Requests the worker leaves to the network besides `ASSET_PREFIX`, such as the lab's TypeScript. */
  readonly passThrough?: (url: URL) => boolean;
  /** `require-corp` (the product's choice) or `credentialless`, for documents an isolated app embeds. */
  readonly embedderPolicy?: "require-corp" | "credentialless";
  /** How long a fetch waits for a document to supply a kernel port before the worker answers with a connecting page. */
  readonly portWaitMs?: number;
  /** The worker's own pages in the product's language; English by default. */
  readonly messages?: PreviewMessages;
  /** Where the preview's cookies are kept; the origin's IndexedDB by default (cookie-jar.ts). */
  readonly cookieStorage?: CookieStorage;
  /**
   * node-native.wasm, for a guest server that speaks only HTTPS (net/tls-client.ts, which says why
   * its certificate is not verified). Loaded the first time a port turns out to need it; without
   * it such a port answers like one with no server.
   */
  readonly tlsModule?: () => Promise<WebAssembly.Module>;
};

/** What the worker's own pages say while the preview connects or waits for a server. */
export type PreviewMessages = {
  readonly connecting: string;
  readonly notListening: (port: number) => string;
  /** A navigation whose connection to the server failed some other way (a malformed or cut-off response); the page retries. */
  readonly lost: (port: number) => string;
  /** Shown by `client.ts` once a server starts on the waited-for port. */
  readonly started: (port: number) => string;
};

const ENGLISH: PreviewMessages = {
  connecting: "Connecting the preview to the project…",
  notListening: (port) => `Nothing is listening on port ${port}. The preview reloads when a server starts there.`,
  lost: (port) =>
    `The preview lost its connection to port ${port}. It tries again shortly, and at once when a server starts there.`,
  started: (port) => `A server started on port ${port}; loading it…`
};

/** `headMs` sums, per request, the time from the fetch event to the guest's response head. */
export type PreviewWorkerStats = {
  fetches: number;
  portRequests: number;
  grants: number;
  connects: number;
  reuses: number;
  retries: number;
  headMs: number;
};

/**
 * `document.cookie` for a page the worker controls, over a copy of the jar's script-visible cookies:
 * this script arrives with the copy of the moment (`__COOKIES__`), each response of a `fetch` or
 * XMLHttpRequest from the page brings a fresh one in COOKIES_HEADER before page code sees it, and
 * the worker posts one when another response changes the jar. A write updates the copy at once,
 * goes to the worker as a message, and rides along with the page's next same-origin request in
 * COOKIE_WRITES_HEADER, so that request carries it whatever order the two arrive in.
 */
/**
 * The preview client (client.ts) routes the page's WebSockets to guest ports, but it is a module
 * script, and a page's classic scripts run before it: SvelteKit's inline boot script `import()`s
 * Vite's client, which can open its HMR socket before the module ran, so the socket went to the
 * preview origin's real server and failed. This classic prelude, which runs first, makes a socket
 * opened before then wait for the client, which hands it the real WebSocket and its own
 * (WEBSOCKET_PRELUDE in protocol.ts); the socket then behaves as the one it stands for.
 */
const WEBSOCKET_PRELUDE_SOURCE = `
(() => {
  const Native = window.WebSocket;
  if (typeof Native !== "function" || window[${JSON.stringify(WEBSOCKET_PRELUDE)}]) return;
  const waiting = [];
  let Shim;
  const KINDS = ["open", "message", "error", "close"];
  class WebSocket extends EventTarget {
    constructor(url, protocols) {
      if (Shim) return new Shim(url, protocols);
      super();
      this._url = new URL(url, location.href).href.replace(/^http/, "ws");
      this._protocols = protocols;
      this._closed = undefined;
      this._binaryType = "blob";
      this._handlers = {};
      waiting.push(this);
    }
    _attach(Real) {
      if (this._closed) return this._finish();
      const real = new Real(this._url, this._protocols);
      this._real = real;
      real.binaryType = this._binaryType;
      for (const kind of KINDS) {
        real.addEventListener(kind, (event) => {
          const copy = kind === "message" ? new MessageEvent("message", { data: event.data, origin: event.origin }) : kind === "close" ? new CloseEvent("close", { code: event.code, reason: event.reason, wasClean: event.wasClean }) : new Event(kind);
          this.dispatchEvent(copy);
        });
      }
    }
    _finish() {
      const [code, reason] = this._closed;
      queueMicrotask(() => this.dispatchEvent(new CloseEvent("close", { code: code ?? 1005, reason: reason ?? "", wasClean: false })));
    }
    get url() { return this._real ? this._real.url : this._url; }
    get readyState() { return this._real ? this._real.readyState : this._closed ? 3 : 0; }
    get protocol() { return this._real ? this._real.protocol : ""; }
    get extensions() { return this._real ? this._real.extensions : ""; }
    get bufferedAmount() { return this._real ? this._real.bufferedAmount : 0; }
    get binaryType() { return this._real ? this._real.binaryType : this._binaryType; }
    set binaryType(value) { this._binaryType = value; if (this._real) this._real.binaryType = value; }
    send(data) {
      if (!this._real) throw new DOMException("Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.", "InvalidStateError");
      this._real.send(data);
    }
    close(code, reason) {
      if (this._real) return this._real.close(code, reason);
      if (!this._closed) this._closed = [code, reason];
    }
  }
  for (const kind of KINDS) {
    Object.defineProperty(WebSocket.prototype, "on" + kind, {
      get() { return this._handlers[kind] ?? null; },
      set(handler) {
        if (this._handlers[kind]) this.removeEventListener(kind, this._handlers[kind]);
        this._handlers[kind] = typeof handler === "function" ? handler : null;
        if (this._handlers[kind]) this.addEventListener(kind, this._handlers[kind]);
      }
    });
  }
  Object.assign(WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  window.WebSocket = WebSocket;
  Object.defineProperty(window, ${JSON.stringify(WEBSOCKET_PRELUDE)}, {
    value: {
      native: Native,
      ready(Real) {
        Shim = Real;
        for (const socket of waiting.splice(0)) socket._attach(Real);
      }
    }
  });
})();
`;

const COOKIE_SHIM_SOURCE = `(() => {
  const container = navigator.serviceWorker;
  if (!container || !container.controller) return;
  let cookies = __COOKIES__;
  let pending = [];
  const here = () => location.pathname;
  const matches = (path) => here() === path || (here().startsWith(path) && (path.endsWith("/") || here()[path.length] === "/"));
  const apply = (encoded) => { if (typeof encoded === "string") cookies = JSON.parse(decodeURIComponent(encoded)); };
  const sameOrigin = (url) => { try { return new URL(url, location.href).origin === location.origin; } catch { return false; } };
  const take = () => { const writes = pending; pending = []; return writes.length === 0 ? undefined : encodeURIComponent(JSON.stringify(writes)); };
  Object.defineProperty(document, "cookie", {
    configurable: true,
    enumerable: true,
    get: () => cookies.filter((cookie) => matches(cookie[2])).map((cookie) => (cookie[0] === "" ? cookie[1] : cookie[0] + "=" + cookie[1])).join("; "),
    set: (value) => {
      const text = String(value);
      const write = { text, path: here() };
      pending.push(write);
      container.controller?.postMessage({ kind: ${JSON.stringify(COOKIE_WRITE)}, ...write });
      const [pair, ...attributes] = text.split(";");
      const at = pair.indexOf("=");
      const name = (at < 0 ? "" : pair.slice(0, at)).trim();
      const lower = attributes.map((attribute) => attribute.trim().toLowerCase());
      if (lower.includes("httponly")) return;
      const pathAttribute = lower.find((attribute) => attribute.startsWith("path=/"));
      const path = pathAttribute ? attributes[lower.indexOf(pathAttribute)].trim().slice(5) : (here().lastIndexOf("/") <= 0 ? "/" : here().slice(0, here().lastIndexOf("/")));
      const maxAge = lower.find((attribute) => attribute.startsWith("max-age="));
      const expires = lower.find((attribute) => attribute.startsWith("expires="));
      const removed = (maxAge && Number(maxAge.slice(8)) <= 0) || (!maxAge && expires && Date.parse(expires.slice(8)) <= Date.now());
      const kept = cookies.filter((cookie) => !(cookie[0] === name && cookie[2] === path));
      cookies = removed ? kept : (kept.length === cookies.length ? [...kept, [name, (at < 0 ? pair : pair.slice(at + 1)).trim(), path]] : cookies.map((cookie) => (cookie[0] === name && cookie[2] === path ? [name, (at < 0 ? pair : pair.slice(at + 1)).trim(), path] : cookie)));
    }
  });
  container.addEventListener("message", (event) => { if (event.data && event.data.kind === ${JSON.stringify(COOKIES_CHANGED)}) cookies = event.data.cookies; });
  const nativeFetch = window.fetch;
  window.fetch = function fetch(input, init) {
    const url = input instanceof Request ? input.url : String(input);
    const writes = sameOrigin(url) ? take() : undefined;
    if (writes !== undefined) {
      const headers = new Headers(init && init.headers !== undefined ? init.headers : input instanceof Request ? input.headers : undefined);
      headers.set(${JSON.stringify(COOKIE_WRITES_HEADER)}, writes);
      init = { ...init, headers };
    }
    return nativeFetch.call(this, input, init).then((response) => { apply(response.headers.get(${JSON.stringify(COOKIES_HEADER)})); return response; });
  };
  const open = XMLHttpRequest.prototype.open;
  const send = XMLHttpRequest.prototype.send;
  const targets = new WeakMap();
  XMLHttpRequest.prototype.open = function (method, url, ...rest) { targets.set(this, String(url)); return open.call(this, method, url, ...rest); };
  XMLHttpRequest.prototype.send = function (body) {
    const writes = sameOrigin(targets.get(this) ?? "") ? take() : undefined;
    if (writes !== undefined) this.setRequestHeader(${JSON.stringify(COOKIE_WRITES_HEADER)}, writes);
    this.addEventListener("readystatechange", () => { if (this.readyState === 2) apply(this.getResponseHeader(${JSON.stringify(COOKIES_HEADER)})); });
    return send.call(this, body);
  };
})();
`;

/** The header Chrome writes for these languages: in order of preference, each a tenth below the one before. */
function acceptLanguage(languages: readonly string[]): string {
  return languages
    .map((language, index) => (index === 0 ? language : `${language};q=${Math.max(0.1, 1 - index / 10).toFixed(1)}`))
    .join(",");
}

/** How much of a page is held back while looking for its `<head>`; past it the scripts go in front of what arrived. */
const MAX_HELD_HTML = 64 * 1024;

/**
 * Each policy of a Content-Security-Policy value without `frame-ancestors`. An app that forbids
 * framing (helmet does by default, with X-Frame-Options too) means other sites, not the pane that
 * stands in for the browser's own tab, and Chrome would show an error page there.
 */
function withoutFrameAncestors(value: string): string {
  return value
    .split(",")
    .map((policy) =>
      policy
        .split(";")
        .filter((directive) => !/^\s*frame-ancestors(\s|$)/i.test(directive))
        .join(";")
        .trim()
    )
    .filter((policy) => policy !== "")
    .join(", ");
}

/** Where the preview's scripts go in `html`, a page or its start as latin1: after `<head>`, else after the doctype. */
function scriptOffset(html: string, whole: boolean): number | undefined {
  const head = /<head(\s[^>]*)?>/i.exec(html);
  if (head !== null) return head.index + head[0].length;
  if (!whole) return undefined;
  return /^(\xef\xbb\xbf)?\s*<!doctype[^>]*>/i.exec(html)?.[0].length ?? 0;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);
}

/**
 * Runs a preview origin's service worker: every same-origin request except the preview's own
 * assets becomes an HTTP/1.1 request to the guest port the origin names, through the kernel.
 */
export function servePreview(scope: PreviewWorkerScope, options: PreviewWorkerOptions): PreviewWorkerStats {
  const self = new URL(scope.location.href);
  const port = previewPortOf(self);
  if (port === undefined) throw new Error(`${self.origin} names no guest port`);
  const stats: PreviewWorkerStats = {
    fetches: 0,
    portRequests: 0,
    grants: 0,
    connects: 0,
    reuses: 0,
    retries: 0,
    headMs: 0
  };
  let http: GuestHttp | undefined;
  let net: KernelNetClient | undefined;
  let waiting: PromiseWithResolvers<GuestHttp> | undefined;
  const isolation = {
    "cross-origin-resource-policy": "cross-origin",
    "cross-origin-embedder-policy": options.embedderPolicy ?? "require-corp"
  };
  const localOrigin = `http://localhost:${port}`;
  const jar = new CookieJar(
    options.cookieStorage ?? (typeof indexedDB === "undefined" ? undefined : indexedDbCookies(indexedDB))
  );

  let connector: Promise<TlsConnect> | undefined;
  const loadTls = options.tlsModule;
  const tls: TlsConnect | undefined =
    loadTls === undefined
      ? undefined
      : async (connection, servername) =>
          (await (connector ??= loadTls().then((module) => tlsClients(module))))(connection, servername);

  // One GuestHttp for the worker's life: a fetch holds it across awaits (the cookie jar, a body),
  // so a grant that lands meanwhile must change where it connects, not strand it on a closed client.
  const take = (granted: MessagePort): void => {
    stats.grants += 1;
    net?.close();
    net = new KernelNetClient(granted);
    if (http === undefined) http = new GuestHttp(net, tls === undefined ? {} : { tls });
    else {
      http.forget();
      http.use(net);
    }
    net.onPortEvent((event) => {
      if (!event.listening && event.addr.family !== "unix" && event.addr.port === port) http?.forget(port);
    });
    waiting?.resolve(http);
    waiting = undefined;
  };

  const acquire = async (): Promise<GuestHttp | undefined> => {
    if (http !== undefined) return http;
    // A grant can land while this awaits the clients (a document grants, then reloads at once);
    // `take` then resolves this request and clears `waiting`, so keep the request itself.
    let request = waiting;
    if (request === undefined) {
      request = waiting = Promise.withResolvers<GuestHttp>();
      stats.portRequests += 1;
      for (const client of await scope.clients.matchAll({ type: "window", includeUncontrolled: true }))
        client.postMessage({ kind: NET_REQUEST });
    }
    const timer = new Promise<undefined>((resolve) =>
      setTimeout(() => resolve(undefined), options.portWaitMs ?? 3_000)
    );
    return Promise.race([request.promise, timer]);
  };

  const messages = options.messages ?? ENGLISH;
  const page = (status: number, title: string, body: string, mode: Exclude<PageMode, "bootstrap">): Response =>
    new Response(
      `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><script type="module" src="${options.clientScript}" data-vk-preview="${mode}" data-port="${port}" data-started="${escapeHtml(messages.started(port))}"></script></head>` +
        `<body style="font:14px system-ui;margin:2em;color:#444"><p id="vk-preview-status">${escapeHtml(body)}</p></body></html>`,
      { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...isolation } }
    );

  const requestHeaders = (request: Request): HeaderList => {
    const out: [string, string][] = [];
    request.headers.forEach((value, name) => {
      if (HOP_BY_HOP.has(name) || name === "host" || name === "accept-encoding" || name === "content-length") return;
      if (name === "origin" && value === self.origin) out.push([name, localOrigin]);
      else if (name === "referer" && value.startsWith(`${self.origin}/`))
        out.push([name, localOrigin + value.slice(self.origin.length)]);
      else out.push([name, value]);
    });
    if (request.referrer.startsWith(`${self.origin}/`) && !out.some(([name]) => name === "referer"))
      out.push(["referer", localOrigin + request.referrer.slice(self.origin.length)]);
    // A service worker never sees Accept-Language, which the browser adds below it.
    if (!out.some(([name]) => name === "accept-language") && navigator.languages.length > 0)
      out.push(["accept-language", acceptLanguage(navigator.languages)]);
    // A service worker never sees Origin; a browser on localhost sends it with unsafe methods.
    if (request.method !== "GET" && request.method !== "HEAD" && !out.some(([name]) => name === "origin"))
      out.push(["origin", localOrigin]);
    return out;
  };

  /** A `Location` naming the guest as `localhost`, `127.0.0.1` or `[::1]` on its port points back at this origin. */
  const toPreviewOrigin = (value: string): string => {
    try {
      const url = new URL(value, `${localOrigin}/`);
      const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && Number(url.port || 80) === port;
      return local && /^[a-z]+:/i.test(value) ? self.origin + url.pathname + url.search + url.hash : value;
    } catch {
      return value;
    }
  };

  /**
   * The page with the preview's scripts in its head. Only the start is held back, and the bytes are
   * otherwise the guest's own: a page the guest streams shows as it arrives, in the guest's charset.
   */
  const inject = (body: ReadableStream<Uint8Array>, policy: string | null): ReadableStream<Uint8Array> => {
    // A policy that names a nonce runs only the scripts that carry it.
    const nonce = /'nonce-([A-Za-z0-9+/_=-]+)'/.exec(policy ?? "")?.[1];
    const attribute = nonce === undefined ? "" : ` nonce="${nonce}"`;
    // The cookie shim (with the WebSocket prelude) is a classic script so it runs before the page's own scripts.
    const tag = new TextEncoder().encode(
      `<script src="${COOKIE_SHIM}"${attribute}></script><script type="module" src="${options.clientScript}"${attribute}></script>`
    );
    let held: Uint8Array | undefined = new Uint8Array(0);
    const release = (controller: TransformStreamDefaultController<Uint8Array>, bytes: Uint8Array, at: number): void => {
      held = undefined;
      for (const part of [bytes.subarray(0, at), tag, bytes.subarray(at)])
        if (part.byteLength > 0) controller.enqueue(part);
    };
    const latin1 = (bytes: Uint8Array): string => {
      let text = "";
      for (let at = 0; at < bytes.byteLength; at += 8192) text += String.fromCharCode(...bytes.subarray(at, at + 8192));
      return text;
    };
    return body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          if (held === undefined) return controller.enqueue(chunk);
          const joined = new Uint8Array(held.byteLength + chunk.byteLength);
          joined.set(held);
          joined.set(chunk, held.byteLength);
          held = joined;
          const at = scriptOffset(latin1(joined.subarray(0, MAX_HELD_HTML)), joined.byteLength >= MAX_HELD_HTML);
          if (at !== undefined) release(controller, joined, at);
        },
        flush(controller) {
          if (held !== undefined) release(controller, held, scriptOffset(latin1(held), true) ?? 0);
        }
      })
    );
  };

  /** Started by a page of another site: a navigation from the app's panel, or a form another origin posts. */
  const crossSite = (request: Request): boolean => {
    if (request.referrer === "" || request.referrer === "about:client") return false;
    try {
      return new URL(request.referrer).origin !== self.origin;
    } catch {
      return false;
    }
  };

  /** The cookie shim with the cookies of the moment, and the WebSocket prelude, for a page that is loading. */
  const cookieShim = async (): Promise<Response> =>
    new Response(
      COOKIE_SHIM_SOURCE.replace("__COOKIES__", JSON.stringify(await jar.forScript()).replaceAll("<", "\\u003c")) +
        WEBSOCKET_PRELUDE_SOURCE +
        (options.prelude ?? ""),
      {
        headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store", ...isolation }
      }
    );

  /** Page script's `document.cookie` writes, from a message or a request header. */
  const writeFromPage = async (writes: unknown): Promise<void> => {
    for (const write of Array.isArray(writes) ? writes : []) {
      const { text, path } = (write ?? {}) as { text?: unknown; path?: unknown };
      if (typeof text === "string" && typeof path === "string") await jar.write(text, path);
    }
  };

  /** Tells the other pages of this origin that the cookies their script may read changed. */
  const announce = async (except: string): Promise<void> => {
    const cookies = await jar.forScript();
    for (const client of await scope.clients.matchAll({ type: "window", includeUncontrolled: false })) {
      if ((client as { id?: string }).id !== except) client.postMessage({ kind: COOKIES_CHANGED, cookies });
    }
  };

  const respond = async (request: Request, clientId: string): Promise<Response> => {
    stats.fetches += 1;
    const started = performance.now();
    const navigation = request.mode === "navigate";
    const client = await acquire();
    if (client === undefined)
      return navigation
        ? page(503, "Connecting", messages.connecting, "connect")
        : new Response("the preview is not connected to the project", { status: 503, headers: isolation });
    const url = new URL(request.url);
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    const writes = request.headers.get(COOKIE_WRITES_HEADER);
    if (writes !== null) {
      try {
        await writeFromPage(JSON.parse(decodeURIComponent(writes)));
      } catch {
        // A malformed header carries no writes.
      }
    }
    const cookie = await jar.header(url.pathname, {
      crossSite: crossSite(request),
      method: request.method,
      navigation
    });
    const forwarded = requestHeaders(request).filter(([name]) => name !== COOKIE_WRITES_HEADER);
    const headers: HeaderList = cookie === undefined ? forwarded : [...forwarded, ["cookie", cookie]];
    let response;
    try {
      response = await client.request(port, {
        method: request.method,
        target: url.pathname + url.search,
        headers,
        body: hasBody ? (request.body ?? new Uint8Array(await request.arrayBuffer())) : null,
        signal: request.signal
      });
    } catch (error) {
      // A listener that closed before answering (a dev server probing its port) is not serving yet either.
      const notServing =
        error instanceof ConnectionRefused ||
        ((error instanceof ConnectionReset || error instanceof NoResponse) && navigation);
      if (notServing) {
        return navigation
          ? page(502, `Port ${port}`, messages.notListening(port), "wait-port")
          : new Response(String(error), { status: 502, headers: isolation });
      }
      // A navigation gets a page that retries (client.ts, `wait-port`): text would leave the frame on it for good.
      if (navigation) return page(502, `Port ${port}`, messages.lost(port), "wait-port");
      return new Response(`the preview lost its connection to port ${port}: ${String(error)}`, {
        status: 502,
        headers: isolation
      });
    } finally {
      Object.assign(stats, http?.stats);
    }
    stats.headMs += performance.now() - started;
    const { head } = response;
    // The browser stores no Set-Cookie of a response a service worker builds: the jar keeps them.
    const setCookies = head.headers.filter(([name]) => name === "set-cookie").map(([, value]) => value);
    await jar.receive(setCookies, url.pathname);
    if (setCookies.length > 0) void announce(clientId);
    const responseHeaders = new Headers(isolation);
    responseHeaders.set(COOKIES_HEADER, encodeURIComponent(JSON.stringify(await jar.forScript())));
    for (const [name, value] of head.headers) {
      if (
        HOP_BY_HOP.has(name) ||
        name === "set-cookie" ||
        name.startsWith("cross-origin-") ||
        name === "x-frame-options"
      )
        continue;
      const sent =
        name === "location"
          ? toPreviewOrigin(value)
          : name === "content-security-policy"
            ? withoutFrameAncestors(value)
            : value;
      if (sent !== "") responseHeaders.append(name, sent);
    }
    let body: BodyInit | null = response.body;
    const encoding = responseHeaders.get("content-encoding")?.toLowerCase();
    if (encoding === "gzip" || encoding === "deflate") {
      body = response.body.pipeThrough(
        new DecompressionStream(encoding) as unknown as ReadableWritablePair<Uint8Array, Uint8Array>
      );
      responseHeaders.delete("content-encoding");
      responseHeaders.delete("content-length");
    }
    const document = request.destination === "document" || request.destination === "iframe";
    if (
      document &&
      body instanceof ReadableStream &&
      (responseHeaders.get("content-type") ?? "").startsWith("text/html")
    ) {
      body = inject(body, responseHeaders.get("content-security-policy"));
      responseHeaders.delete("content-length");
    }
    const status = head.status < 200 || head.status > 599 ? 502 : head.status;
    const nullBody = request.method === "HEAD" || status === 204 || status === 205 || status === 304;
    if (nullBody && body instanceof ReadableStream) await body.cancel();
    return new Response(nullBody ? null : body, { status, statusText: head.statusText, headers: responseHeaders });
  };

  const clientPath = new URL(options.clientScript, self).pathname;
  scope.addEventListener("install", (event) => {
    void scope.skipWaiting();
    // A failure here costs nothing: the first page that asks for the client tries again.
    if (options.client !== undefined) event.waitUntil(options.client().catch(() => undefined));
  });
  scope.addEventListener("activate", (event) => event.waitUntil(scope.clients.claim()));
  scope.addEventListener("message", (event) => {
    const data = event.data as { kind?: unknown; text?: unknown; path?: unknown } | null;
    if (data?.kind === COOKIE_WRITE) {
      const written = writeFromPage([data]).then(() => announce((event.source as { id?: string } | null)?.id ?? ""));
      (event as unknown as { waitUntil?: (promise: Promise<unknown>) => void }).waitUntil?.(written);
    }
    if (data?.kind === COOKIE_HEADER && typeof data.path === "string") {
      // A handshake from this origin's own page, as same-site as its fetches.
      const answered = jar.header(data.path, { crossSite: false, method: "GET", navigation: false }).then(
        (cookie) => event.ports[0]?.postMessage(cookie),
        () => event.ports[0]?.postMessage(undefined)
      );
      (event as unknown as { waitUntil?: (promise: Promise<unknown>) => void }).waitUntil?.(answered);
      return;
    }
    const granted = event.ports[0];
    if (isGrant(event.data) && granted !== undefined) take(granted);
    if ((event.data as { kind?: unknown } | null)?.kind === "vk-preview-stats")
      event.ports[0]?.postMessage({ ...stats, port });
  });
  scope.addEventListener("fetch", (event) => {
    const url = new URL(event.request.url);
    if (url.origin === self.origin && url.pathname === COOKIE_SHIM) return event.respondWith(cookieShim());
    if (url.origin === self.origin && url.pathname === clientPath && options.client !== undefined)
      return event.respondWith(options.client());
    if (url.origin !== self.origin || url.pathname.startsWith(ASSET_PREFIX) || options.passThrough?.(url) === true)
      return;
    event.respondWith(respond(event.request, (event as { clientId?: string }).clientId ?? ""));
  });
  return stats;
}
