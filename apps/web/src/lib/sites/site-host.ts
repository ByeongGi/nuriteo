import "server-only";

import { validateInternalApiUrl } from "#src/lib/api/server-policy.ts";

/**
 * Serving of deployed static sites on `<label>.<sites host>` (#24). Core owns
 * the files and the lookup; this proxy only maps the host to a label, drops
 * cookies in both directions and pins the isolation headers.
 */

const SITE_LABEL = /^(?:[a-z0-9](?:[a-z0-9-]{0,40}[a-z0-9])?-[a-z2-7]{8}|[a-z2-7]{20})$/u;
const FORWARDED_RESPONSE_HEADERS = ["cache-control", "content-type", "etag"] as const;
const UPSTREAM_TIMEOUT_MS = 15_000;
const MAX_PATH_LENGTH = 2_048;

/** Headers on every response from a sites host, including errors. */
export const SITE_ISOLATION_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": "frame-ancestors 'self'",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "cross-origin",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "SAMEORIGIN"
};

export interface SitesHost {
  /** Lowercase host without port, such as `sites.example.net`. */
  readonly host: string;
}

/** Parses `NURITEO_SITES_BASE_URL`; `null` when hosting is off or the value is unusable. */
export function sitesHostFromEnvironment(value: string | undefined): SitesHost | null {
  const candidate = value?.trim();
  if (!candidate) return null;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/\.$/u, "");
  const local = host === "localhost" || host.endsWith(".localhost");
  if (
    !(url.protocol === "https:" || (url.protocol === "http:" && local)) ||
    url.username !== "" ||
    url.password !== "" ||
    (url.pathname !== "" && url.pathname !== "/") ||
    url.search !== "" ||
    url.hash !== "" ||
    !host.includes(".") ||
    /^[\d.]+$/u.test(host) ||
    host.startsWith("[")
  ) {
    return null;
  }
  return { host };
}

/**
 * The site label for `hostname` under the sites host: `undefined` when the
 * host is not a sites host at all, `null` when it is one but names no valid
 * label (including the bare sites host).
 */
export function siteLabelForHost(hostname: string, sites: SitesHost): string | null | undefined {
  if (hostname === sites.host) return null;
  const suffix = `.${sites.host}`;
  if (!hostname.endsWith(suffix)) return undefined;
  const label = hostname.slice(0, -suffix.length);
  return SITE_LABEL.test(label) ? label : null;
}

/** Answers one request for a deployed site by reading the file from Core. */
export async function siteResponse(
  request: Request,
  label: string,
  fetchImplementation: typeof globalThis.fetch = globalThis.fetch
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return siteError(405, "Method Not Allowed", { Allow: "GET, HEAD" });
  }
  const url = new URL(request.url);
  if (url.pathname.length > MAX_PATH_LENGTH) return siteError(414, "URI Too Long");
  let baseUrl: string;
  try {
    baseUrl = validateInternalApiUrl(process.env.NURITEO_INTERNAL_API_URL);
  } catch {
    return siteError(503, "Service Unavailable");
  }
  const headers = new Headers({ accept: "*/*" });
  const ifNoneMatch = request.headers.get("if-none-match");
  if (ifNoneMatch !== null && ifNoneMatch.length <= 512) headers.set("if-none-match", ifNoneMatch);
  let upstream: Response;
  try {
    upstream = await fetchImplementation(
      `${baseUrl}/api/v1/site-files/${label}?path=${encodeURIComponent(url.pathname)}`,
      {
        cache: "no-store",
        credentials: "omit",
        headers,
        method: "GET",
        redirect: "error",
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)])
      }
    );
  } catch {
    return siteError(502, "Bad Gateway");
  }
  if (![200, 304, 404].includes(upstream.status)) {
    void upstream.body?.cancel().catch(() => undefined);
    return siteError(
      upstream.status === 503 ? 503 : 502,
      upstream.status === 503 ? "Service Unavailable" : "Bad Gateway"
    );
  }
  const responseHeaders = new Headers(SITE_ISOLATION_HEADERS);
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value !== null) responseHeaders.set(name, value);
  }
  if (!responseHeaders.has("cache-control")) responseHeaders.set("cache-control", "no-store");
  const body = request.method === "HEAD" || upstream.status === 304 ? null : upstream.body;
  if (body === null) void upstream.body?.cancel().catch(() => undefined);
  return new Response(body, { headers: responseHeaders, status: upstream.status });
}

/** A plain-text error carrying the isolation headers. */
export function siteError(status: number, message: string, extra: Record<string, string> = {}): Response {
  return new Response(message, {
    headers: {
      ...SITE_ISOLATION_HEADERS,
      "Cache-Control": "no-store",
      "Content-Type": "text/plain; charset=utf-8",
      ...extra
    },
    status
  });
}
