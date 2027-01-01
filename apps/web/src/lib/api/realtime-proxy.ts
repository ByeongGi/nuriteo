/**
 * The project realtime room and the network gateway (docs/design/network.md) are WebSockets that
 * Core serves; route handlers cannot upgrade, so the middleware rewrites the upgrade request to
 * Core and Next's router proxies the socket. Core
 * checks the Session cookie, the exact Origin and the project role itself.
 */
const REALTIME_PATH =
  /^\/api\/v1\/workspaces\/(?:users|organizations)\/[0-9a-f-]{36}\/projects\/[0-9a-f-]{36}\/(?:realtime|network)$/u;

export type RealtimeProxyDecision =
  | { readonly kind: "rewrite"; readonly url: URL }
  | { readonly kind: "refuse"; readonly status: 426 | 503 };

/** What the middleware does with a request: undefined for anything but Core's WebSockets. */
export function realtimeProxyDecision(
  pathname: string,
  upgrade: string | null,
  internalApiUrl: string | undefined
): RealtimeProxyDecision | undefined {
  if (!REALTIME_PATH.test(pathname)) return undefined;
  if (upgrade?.toLowerCase() !== "websocket") return { kind: "refuse", status: 426 };
  const internal = parseInternalApiUrl(internalApiUrl);
  return internal ? { kind: "rewrite", url: new URL(pathname, internal) } : { kind: "refuse", status: 503 };
}

function parseInternalApiUrl(value: string | undefined): URL | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value.trim());
    const usable =
      (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash;
    return usable ? url : undefined;
  } catch {
    return undefined;
  }
}
