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
 * once a server listens on the page's port.
 */
export type PageMode = "bootstrap" | "connect" | "wait-port";

/** Where the preview's own scripts live on a preview origin; the service worker never answers these. */
export const ASSET_PREFIX = "/__vk_preview/";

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
export function previewOrigin(port: number, domain: string, scheme: "http" | "https" = "http", listen?: number): string {
  return `${scheme}://p${port}.${domain}${listen === undefined ? "" : `:${listen}`}`;
}

export function isGrant(data: unknown): boolean {
  return typeof data === "object" && data !== null && (data as { kind?: unknown }).kind === NET_GRANT;
}

export function isRequest(data: unknown): boolean {
  return typeof data === "object" && data !== null && (data as { kind?: unknown }).kind === NET_REQUEST;
}
