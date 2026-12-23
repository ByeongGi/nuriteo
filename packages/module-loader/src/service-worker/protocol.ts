/**
 * Messages between the service worker, the page that hands it a port, and the kernel-side
 * helper behind that port. Each side parses what it receives; nothing else is trusted.
 */

/** Service worker to window clients: "give me a port to the helper". */
export const PORT_REQUEST = "vk-module-port-request";
/** Window client to service worker, with the port in `ports[0]`. */
export const PORT_GRANT = "vk-module-port";

export type LoadRequest = {
  readonly kind: "load";
  readonly id: number;
  readonly pathname: string;
  readonly search: string;
};
export type LoadReply = {
  readonly kind: "loaded";
  readonly id: number;
  readonly status: number;
  readonly contentType: string;
  readonly body: Uint8Array<ArrayBuffer>;
};

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : null;
}

export function parseLoadRequest(value: unknown): LoadRequest | null {
  const data = record(value);
  if (data === null || data["kind"] !== "load") return null;
  const { id, pathname, search } = data;
  if (typeof id !== "number" || typeof pathname !== "string" || typeof search !== "string") return null;
  return { kind: "load", id, pathname, search };
}

export function parseLoadReply(value: unknown): LoadReply | null {
  const data = record(value);
  if (data === null || data["kind"] !== "loaded") return null;
  const { id, status, contentType, body } = data;
  if (
    typeof id !== "number" ||
    typeof status !== "number" ||
    typeof contentType !== "string" ||
    !(body instanceof Uint8Array)
  )
    return null;
  if (!(body.buffer instanceof ArrayBuffer)) return null;
  return {
    kind: "loaded",
    id,
    status,
    contentType,
    body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
  };
}

export function isMessageOfType(value: unknown, type: string): boolean {
  return record(value)?.["type"] === type;
}
