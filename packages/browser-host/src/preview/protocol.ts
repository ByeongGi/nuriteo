/**
 * The preview's messages between the app page, preview documents, and the preview service
 * worker. A preview document asks the app (its `top`) for a kernel net port with a reply port;
 * the service worker asks its documents for one when it has none.
 */

/** Document to app (`top.postMessage`, `ports[0]` is the reply port), and service worker to document. */
export const NET_REQUEST = "vk-preview-net-request";
/** Reply to a request, or document to service worker: `ports[0]` is a kernel net control port. */
export const NET_GRANT = "vk-preview-net";

/**
 * What the preview client does in a page the worker or the lab server made rather than the guest:
 * `bootstrap` registers the worker, `connect` hands it a port and reloads, `wait-port` reloads
 * once a server listens on the page's port, or with a backoff when one listens but failed.
 */
export type PageMode = "bootstrap" | "connect" | "wait-port";

/** Where the preview's own scripts live on a preview origin; the service worker answers none but the two below. */
export const ASSET_PREFIX = "/__vk_preview/";
/** The classic script the worker serves for `document.cookie` (service-worker.ts), with the cookies of the moment. */
export const COOKIE_SHIM = `${ASSET_PREFIX}cookie.js`;
/** The window property where the classic prelude leaves the native WebSocket and the hand-off of sockets opened before the client ran (service-worker.ts). */
export const WEBSOCKET_PRELUDE = "__vkWebSocketPrelude";
/** Response header with the cookies page script may read; request header with the cookies it wrote since its last request. */
export const COOKIES_HEADER = "x-vk-preview-cookies";
export const COOKIE_WRITES_HEADER = "x-vk-preview-cookie-writes";
/** Document to worker: page script set a cookie. Worker to documents: the cookies page script may read changed. */
export const COOKIE_WRITE = "vk-preview-cookie-write";
export const COOKIES_CHANGED = "vk-preview-cookies";
/**
 * Document to worker, with a reply port: the `Cookie` header for a WebSocket handshake to `path`,
 * which the document writes itself. It names HttpOnly cookies, which page script can already read
 * in the jar's IndexedDB on this origin.
 */
export const COOKIE_HEADER = "vk-preview-cookie-header";

/**
 * Which guest port a preview origin shows. The first DNS label ends in `p<port>`, after a dash
 * or alone: `p5173.preview.localhost` (the lab) and `r-<signed id>-p5173.<domain>` (the
 * product's signed binding, `apps/web/src/runtime/preview-origin-contract.ts`) both parse.
 */
export function previewPortOf(url: URL): number | undefined {
  const label = url.hostname.split(".")[0] ?? "";
  const match = /(?:^|-)p(\d{1,5})$/.exec(label);
  const port = match === null ? Number.NaN : Number(match[1]);
  return port >= 1 && port <= 65_535 ? port : undefined;
}

/** The lab's preview origin for `port`: one origin per guest port under `domain`. */
export function previewOrigin(
  port: number,
  domain: string,
  scheme: "http" | "https" = "http",
  listen?: number
): string {
  return `${scheme}://p${port}.${domain}${listen === undefined ? "" : `:${listen}`}`;
}

export function isGrant(data: unknown): boolean {
  return typeof data === "object" && data !== null && (data as { kind?: unknown }).kind === NET_GRANT;
}

export function isRequest(data: unknown): boolean {
  return typeof data === "object" && data !== null && (data as { kind?: unknown }).kind === NET_REQUEST;
}
