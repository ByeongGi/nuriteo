import { ConnectionRefused, ConnectionReset, KernelNetClient } from "../net/connection.ts";
import { GuestHttp } from "../net/guest-http.ts";
import { HOP_BY_HOP, NoResponse } from "../net/http1.ts";
import type { HeaderList } from "../net/http1.ts";
import { ASSET_PREFIX, isGrant, NET_REQUEST, previewPortOf } from "./protocol.ts";
import type { PageMode } from "./protocol.ts";

type WaitUntilEvent = { waitUntil(promise: Promise<unknown>): void };
type WindowClient = { postMessage(message: unknown): void };

/** The parts of `ServiceWorkerGlobalScope` the preview worker uses. */
export type PreviewWorkerScope = {
  readonly location: { readonly href: string };
  readonly clients: { matchAll(options: { type: "window"; includeUncontrolled: boolean }): Promise<readonly WindowClient[]>; claim(): Promise<void> };
  skipWaiting(): Promise<void>;
  addEventListener(type: "install", listener: () => void): void;
  addEventListener(type: "activate", listener: (event: WaitUntilEvent) => void): void;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  addEventListener(type: "fetch", listener: (event: WaitUntilEvent & { readonly request: Request; respondWith(response: Promise<Response>): void }) => void): void;
};

export type PreviewWorkerOptions = {
  /** The module every preview document loads first: the WebSocket shim and port supply (`client.ts`). */
  readonly clientScript: string;
  /** Requests the worker leaves to the network besides `ASSET_PREFIX`, such as the lab's TypeScript. */
  readonly passThrough?: (url: URL) => boolean;
  /** `require-corp` (the product's choice) or `credentialless`, for documents an isolated app embeds. */
  readonly embedderPolicy?: "require-corp" | "credentialless";
  /** How long a fetch waits for a document to supply a kernel port before the worker answers with a connecting page. */
  readonly portWaitMs?: number;
  /** The worker's own pages in the product's language; English by default. */
  readonly messages?: PreviewMessages;
};

/** What the worker's own pages say while the preview connects or waits for a server. */
export type PreviewMessages = {
  readonly connecting: string;
  readonly notListening: (port: number) => string;
  /** Shown by `client.ts` once a server starts on the waited-for port. */
  readonly started: (port: number) => string;
};

const ENGLISH: PreviewMessages = {
  connecting: "Connecting the preview to the project…",
  notListening: (port) => `Nothing is listening on port ${port}. The preview reloads when a server starts there.`,
  started: (port) => `A server started on port ${port}; loading it…`
};

/** `headMs` sums, per request, the time from the fetch event to the guest's response head. */
export type PreviewWorkerStats = { fetches: number; portRequests: number; grants: number; connects: number; reuses: number; retries: number; headMs: number };

/** Larger HTML is passed through without the client script rather than buffered. */
const MAX_INJECTED_HTML = 8 * 1024 * 1024;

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
  const stats: PreviewWorkerStats = { fetches: 0, portRequests: 0, grants: 0, connects: 0, reuses: 0, retries: 0, headMs: 0 };
  let http: GuestHttp | undefined;
  let net: KernelNetClient | undefined;
  let waiting: PromiseWithResolvers<GuestHttp> | undefined;
  const isolation = { "cross-origin-resource-policy": "cross-origin", "cross-origin-embedder-policy": options.embedderPolicy ?? "require-corp" };
  const localOrigin = `http://localhost:${port}`;

  const take = (granted: MessagePort): void => {
    stats.grants += 1;
    http?.forget();
    net?.close();
    net = new KernelNetClient(granted);
    http = new GuestHttp(net);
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
      for (const client of await scope.clients.matchAll({ type: "window", includeUncontrolled: true })) client.postMessage({ kind: NET_REQUEST });
    }
    const timer = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), options.portWaitMs ?? 3_000));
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
      else if (name === "referer" && value.startsWith(`${self.origin}/`)) out.push([name, localOrigin + value.slice(self.origin.length)]);
      else out.push([name, value]);
    });
    if (request.referrer.startsWith(`${self.origin}/`) && !out.some(([name]) => name === "referer")) out.push(["referer", localOrigin + request.referrer.slice(self.origin.length)]);
    // A service worker never sees Origin; a browser on localhost sends it with unsafe methods.
    if (request.method !== "GET" && request.method !== "HEAD" && !out.some(([name]) => name === "origin")) out.push(["origin", localOrigin]);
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

  const inject = async (body: ReadableStream<Uint8Array>): Promise<BodyInit> => {
    const html = await new Response(body).text();
    if (html.length > MAX_INJECTED_HTML) return html;
    const tag = `<script type="module" src="${options.clientScript}"></script>`;
    const head = /<head(\s[^>]*)?>/i.exec(html);
    if (head !== null) return html.slice(0, head.index + head[0].length) + tag + html.slice(head.index + head[0].length);
    const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
    const at = doctype === null ? 0 : doctype[0].length;
    return html.slice(0, at) + tag + html.slice(at);
  };

  const respond = async (request: Request): Promise<Response> => {
    stats.fetches += 1;
    const started = performance.now();
    const navigation = request.mode === "navigate";
    const client = await acquire();
    if (client === undefined) return navigation ? page(503, "Connecting", messages.connecting, "connect") : new Response("the preview is not connected to the project", { status: 503, headers: isolation });
    const url = new URL(request.url);
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    let response;
    try {
      response = await client.request(port, {
        method: request.method,
        target: url.pathname + url.search,
        headers: requestHeaders(request),
        body: hasBody ? (request.body ?? new Uint8Array(await request.arrayBuffer())) : null,
        signal: request.signal
      });
    } catch (error) {
      // A listener that closed before answering (a dev server probing its port) is not serving yet either.
      const notServing = error instanceof ConnectionRefused || ((error instanceof ConnectionReset || error instanceof NoResponse) && navigation);
      if (notServing) {
        return navigation ? page(502, `Port ${port}`, messages.notListening(port), "wait-port") : new Response(String(error), { status: 502, headers: isolation });
      }
      return new Response(`the preview lost its connection to port ${port}: ${String(error)}`, { status: 502, headers: isolation });
    } finally {
      Object.assign(stats, http?.stats);
    }
    stats.headMs += performance.now() - started;
    const { head } = response;
    const headers = new Headers(isolation);
    for (const [name, value] of head.headers) {
      if (HOP_BY_HOP.has(name) || name === "set-cookie" || name.startsWith("cross-origin-")) continue;
      headers.append(name, name === "location" ? toPreviewOrigin(value) : value);
    }
    let body: BodyInit | null = response.body;
    const encoding = headers.get("content-encoding")?.toLowerCase();
    if (encoding === "gzip" || encoding === "deflate") {
      body = response.body.pipeThrough(new DecompressionStream(encoding) as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
      headers.delete("content-encoding");
      headers.delete("content-length");
    }
    const document = request.destination === "document" || request.destination === "iframe";
    if (document && body instanceof ReadableStream && (headers.get("content-type") ?? "").startsWith("text/html")) {
      body = await inject(body);
      headers.delete("content-length");
    }
    const status = head.status < 200 || head.status > 599 ? 502 : head.status;
    const nullBody = request.method === "HEAD" || status === 204 || status === 205 || status === 304;
    if (nullBody && body instanceof ReadableStream) await body.cancel();
    return new Response(nullBody ? null : body, { status, statusText: head.statusText, headers });
  };

  scope.addEventListener("install", () => void scope.skipWaiting());
  scope.addEventListener("activate", (event) => event.waitUntil(scope.clients.claim()));
  scope.addEventListener("message", (event) => {
    const granted = event.ports[0];
    if (isGrant(event.data) && granted !== undefined) take(granted);
    if ((event.data as { kind?: unknown } | null)?.kind === "vk-preview-stats") event.ports[0]?.postMessage({ ...stats, port });
  });
  scope.addEventListener("fetch", (event) => {
    const url = new URL(event.request.url);
    if (url.origin !== self.origin || url.pathname.startsWith(ASSET_PREFIX) || options.passThrough?.(url) === true) return;
    event.respondWith(respond(event.request));
  });
  return stats;
}
