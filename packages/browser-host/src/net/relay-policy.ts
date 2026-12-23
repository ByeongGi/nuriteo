// What the fetch relay may send for a guest's HTTP/1.1 request, as data and pure functions. The
// header rules follow the Fetch standard: a browser script cannot set a forbidden request-header,
// and any header outside the CORS safelist makes the request need a preflight, which
// registry.npmjs.org answers with 404 (so the request would fail).

/** A guest request as the relay parsed it. `host` is the TLS server name, else the Host header's name. */
export type GuestRequest = {
  readonly scheme: "https" | "http";
  readonly host: string;
  readonly port: number;
  readonly method: string;
  /** The request-target: origin-form (`/path?query`) or absolute-form. */
  readonly target: string;
  readonly headers: readonly (readonly [string, string])[];
};

/** Hosts without CORS reached through an embedder's server: the target URL, encoded, is appended to `endpoint`. */
export type ServerRelay = { readonly endpoint: string; readonly hosts: readonly string[] };

/**
 * A host the guest may reach on narrower terms than a plain name: over https on port 443 only,
 * with `methods` (each also in the policy's `methods`), at the paths `paths` names. A path that
 * ends in `/` is a prefix; any other must match the whole path. The host must be named exactly
 * as written, in lower case and without a trailing dot, both in the TLS server name or Host
 * header and in the request-target.
 */
export type HostRule = {
  readonly host: string;
  readonly methods: readonly string[];
  readonly paths: readonly string[];
};

/** A host name the guest may reach with any of the policy's methods, at any path, or a narrower rule. */
export type AllowEntry = string | HostRule;

/**
 * What `next/font/google` fetches, at dev and at build: the CSS API on fonts.googleapis.com
 * (`/css2?family=...`), then each font file that CSS names, under fonts.gstatic.com/s/.
 */
export const GOOGLE_FONTS: readonly HostRule[] = [
  { host: "fonts.googleapis.com", methods: ["GET"], paths: ["/css2"] },
  { host: "fonts.gstatic.com", methods: ["GET"], paths: ["/s/"] }
];

export type RelayPolicy = {
  /** Hosts the guest may reach: lower-case names, or rules that narrow a host to a scheme, methods, and paths. */
  readonly allow: readonly AllowEntry[];
  /** Methods the guest may use; anything else gets a 403 before the browser sees it. */
  readonly methods: readonly string[];
  readonly serverRelay?: ServerRelay;
  /** How long the relay waits for response headers before answering 504. */
  readonly headersTimeoutMs: number;
  /** The largest request body the relay buffers before answering 413. */
  readonly maxRequestBody: number;
  /**
   * Whether loopback, private, link-local, and `*.localhost` hosts may be reached. Off by default:
   * the relay fetches from the page's origin, so these would reach the user's own machine and network.
   */
  readonly allowPrivateNetwork: boolean;
};

/**
 * npm's default registry, which serves its packuments and tarballs from one host, and Google
 * Fonts for `next/font/google` in create-next-app's template. An embedder that wants npm only
 * passes `allow: ["registry.npmjs.org"]`.
 */
export const DEFAULT_POLICY: RelayPolicy = {
  allow: ["registry.npmjs.org", ...GOOGLE_FONTS],
  methods: ["GET", "HEAD"],
  headersTimeoutMs: 120_000,
  maxRequestBody: 32 << 20,
  allowPrivateNetwork: false
};

/** Why a header the guest sent did not reach the browser. Only names are recorded, never values. */
export type DropReason = "forbidden" | "credentials" | "not-safelisted" | "unsafe-value" | "too-long";
export type Dropped = { readonly name: string; readonly reason: DropReason };

export type Refusal = { readonly status: 400 | 403 | 413; readonly reason: string };

export type FetchPlan = {
  readonly url: string;
  /** The URL the browser fetches: `url`, or the server relay's URL for it. */
  readonly via: string;
  readonly method: string;
  readonly headers: readonly (readonly [string, string])[];
  readonly dropped: readonly Dropped[];
};

/** Names a script may never set; the browser would drop them or fail the request. */
const FORBIDDEN = new Set([
  "accept-charset",
  "accept-encoding",
  "access-control-request-headers",
  "access-control-request-method",
  "connection",
  "content-length",
  "cookie",
  "cookie2",
  "date",
  "dnt",
  "expect",
  "host",
  "keep-alive",
  "origin",
  "referer",
  "set-cookie",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "via"
]);
const FORBIDDEN_PREFIXES = ["proxy-", "sec-"];
/** Never forwarded even where CORS would allow it: the relay sends no credentials. */
const CREDENTIALS = new Set(["authorization", "proxy-authorization", "npm-otp"]);

const UNSAFE_BYTES = new Set([...'"():<>?@[\\]{}'].map((c) => c.charCodeAt(0)));
const noUnsafeBytes = (value: string): boolean =>
  [...value].every((c) => {
    const code = c.charCodeAt(0);
    return !((code < 0x20 && code !== 0x09) || code === 0x7f || UNSAFE_BYTES.has(code));
  });
const LANGUAGE = /^[0-9A-Za-z *,\-.;=]*$/;
const SIMPLE_CONTENT_TYPES = new Set(["application/x-www-form-urlencoded", "multipart/form-data", "text/plain"]);
const SIMPLE_RANGE = /^bytes=(\d+)-(\d*)$/;

/** The CORS-safelisted request-headers and the values each accepts. */
const SAFELISTED: Readonly<Record<string, (value: string) => boolean>> = {
  accept: noUnsafeBytes,
  "accept-language": (value) => LANGUAGE.test(value),
  "content-language": (value) => LANGUAGE.test(value),
  "content-type": (value) =>
    noUnsafeBytes(value) && SIMPLE_CONTENT_TYPES.has((value.split(";")[0] ?? "").trim().toLowerCase()),
  range: (value) => {
    const match = SIMPLE_RANGE.exec(value);
    return match !== null && (match[2] === "" || Number(match[1]) <= Number(match[2]));
  }
};

/** A header forwarded as is, or why it was dropped. */
export function classifyHeader(name: string, value: string): DropReason | undefined {
  const lower = name.toLowerCase();
  if (CREDENTIALS.has(lower)) return "credentials";
  if (FORBIDDEN.has(lower) || FORBIDDEN_PREFIXES.some((prefix) => lower.startsWith(prefix))) return "forbidden";
  const accepts = SAFELISTED[lower];
  if (accepts === undefined) return "not-safelisted";
  if (value.length > 128) return "too-long";
  return accepts(value) ? undefined : "unsafe-value";
}

const hostOf = (raw: string): string =>
  raw
    .toLowerCase()
    .replace(/\.$/, "")
    .replace(/^\[(.*)\]$/, "$1");

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** Loopback, private, shared, link-local, and unspecified IPv4 (RFC 1122, 1918, 6598, 3927). */
function privateIPv4(host: string): boolean {
  const match = IPV4.exec(host);
  if (match === null) return false;
  const [a = 0, b = 0] = match.slice(1, 3).map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b < 128) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b < 32) ||
    (a === 192 && b === 168)
  );
}

/** Names and addresses on the user's machine or network: `localhost`, `*.localhost`, and private IPv4 and IPv6 (loopback, ULA, link-local, v4-mapped). */
export function isPrivateHost(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (privateIPv4(host)) return true;
  if (!host.includes(":")) return false;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host)?.[1];
  if (mapped !== undefined) return privateIPv4(mapped);
  return host === "::1" || host === "::" || /^f[cd]/.test(host) || /^fe[89ab]/.test(host);
}

/**
 * The page's site, roughly: its host's last two labels, or the host itself when it is an
 * address. Without the public suffix list this is stricter than the browser's notion of a site
 * for hosts under a two-label suffix (it refuses all of `co.uk` for a page on one), never looser.
 */
function siteOf(host: string): string {
  if (IPV4.test(host) || host.includes(":")) return host;
  return host.split(".").slice(-2).join(".");
}

const entryHost = (entry: AllowEntry): string => (typeof entry === "string" ? entry : entry.host);

const pathAllowed = (pathname: string, paths: readonly string[]): boolean =>
  paths.some((path) => (path.endsWith("/") ? pathname.startsWith(path) : pathname === path));

/**
 * Whether the policy lets a guest reach `url` with `method`: undefined if so, else the refusal.
 * `named` is the host as the guest named it (TLS server name or Host header), which a HostRule
 * compares exactly.
 */
export function refusal(
  url: URL,
  named: string,
  method: string,
  policy: RelayPolicy,
  pageOrigin: string | undefined
): Refusal | undefined {
  const host = hostOf(url.hostname);
  if (pageOrigin !== undefined) {
    const site = siteOf(hostOf(new URL(pageOrigin).hostname));
    if (host === site || host.endsWith(`.${site}`))
      return { status: 403, reason: `${host} is on the page's own site (${site}), which guests may not reach` };
  }
  if (!policy.allowPrivateNetwork && isPrivateHost(host))
    return { status: 403, reason: `${host} is a loopback or private-network host, which guests may not reach` };
  const relayed = policy.serverRelay?.hosts.map(hostOf).includes(host) === true;
  const listed = policy.allow.some((entry) => typeof entry === "string" && hostOf(entry) === host);
  const rule = policy.allow.find(
    (entry): entry is HostRule => typeof entry !== "string" && entry.host === named && entry.host === url.hostname
  );
  if (!relayed && !listed && rule === undefined) {
    const near = policy.allow.find((entry) => typeof entry !== "string" && entry.host === host);
    if (near !== undefined)
      return {
        status: 403,
        reason: `${JSON.stringify(named)} is not ${entryHost(near)} as written exactly (lower case, no trailing dot)`
      };
    return {
      status: 403,
      reason: `${host} is not on the network allowlist (allowed: ${policy.allow.map(entryHost).join(", ") || "none"})`
    };
  }
  if (!policy.methods.includes(method))
    return { status: 403, reason: `${method} is not an allowed method (allowed: ${policy.methods.join(", ")})` };
  if (relayed || listed || rule === undefined) return undefined;
  if (url.protocol !== "https:" || url.port !== "")
    return { status: 403, reason: `${rule.host} is reachable over https on port 443 only` };
  if (!rule.methods.includes(method))
    return {
      status: 403,
      reason: `${method} is not an allowed method for ${rule.host} (allowed: ${rule.methods.join(", ")})`
    };
  if (!pathAllowed(url.pathname, rule.paths))
    return {
      status: 403,
      reason: `${url.pathname} is not an allowed path on ${rule.host} (allowed: ${rule.paths.join(", ")})`
    };
  return undefined;
}

/**
 * The fetch for a guest request, or the refusal the guest gets instead. `pageOrigin` is the origin
 * fetches leave from: its whole site is refused, since that would reach the product's own API.
 */
export function planFetch(
  request: GuestRequest,
  policy: RelayPolicy,
  pageOrigin: string | undefined
): FetchPlan | Refusal {
  const defaultPort = request.scheme === "https" ? 443 : 80;
  const base = `${request.scheme}://${request.host.includes(":") ? `[${request.host}]` : request.host}${request.port === defaultPort ? "" : `:${request.port}`}`;
  let url: URL;
  try {
    url = new URL(request.target.startsWith("/") ? base + request.target : request.target);
  } catch {
    return { status: 400, reason: `the request-target ${JSON.stringify(request.target)} is not a URL path` };
  }
  if (url.username !== "" || url.password !== "")
    return { status: 400, reason: "the request names a user or password, which the relay does not send" };
  if (url.origin !== new URL(base).origin)
    return { status: 400, reason: `the request-target names ${url.origin}, but the connection is to ${base}` };
  const method = request.method.toUpperCase();
  const refused = refusal(url, request.host, method, policy, pageOrigin);
  if (refused !== undefined) return refused;
  const relayed = policy.serverRelay?.hosts.map(hostOf).includes(hostOf(url.hostname)) === true;
  const headers: [string, string][] = [];
  const dropped: Dropped[] = [];
  for (const [name, value] of request.headers) {
    const reason = classifyHeader(name, value);
    if (reason === undefined) headers.push([name.toLowerCase(), value]);
    else dropped.push({ name: name.toLowerCase(), reason });
  }
  // Safelisted values above 1024 bytes in total make the request unsafe again.
  if (headers.reduce((sum, [, value]) => sum + value.length, 0) > 1024) {
    for (const [name] of headers.splice(0)) dropped.push({ name, reason: "too-long" });
  }
  const href = url.href;
  const via =
    relayed && policy.serverRelay !== undefined ? policy.serverRelay.endpoint + encodeURIComponent(href) : href;
  return { url: href, via, method, headers, dropped };
}

/** Reason phrases for the status line; HTTP/2 responses reach fetch without one. */
const REASONS: Readonly<Record<number, string>> = {
  200: "OK",
  201: "Created",
  202: "Accepted",
  204: "No Content",
  206: "Partial Content",
  301: "Moved Permanently",
  302: "Found",
  303: "See Other",
  304: "Not Modified",
  307: "Temporary Redirect",
  308: "Permanent Redirect",
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  409: "Conflict",
  410: "Gone",
  413: "Content Too Large",
  416: "Range Not Satisfiable",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout"
};

/**
 * Response headers the relay never passes on: framing it redoes, and `content-encoding`, since
 * fetch hands over the decoded body. Browsers never expose `set-cookie`.
 */
const RESPONSE_DROPPED = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "set-cookie",
  "set-cookie2"
]);

/** Bodyless by the request or the status: HEAD, 1xx, 204, 304. */
export function hasBody(method: string, status: number): boolean {
  return method !== "HEAD" && status >= 200 && status !== 204 && status !== 304;
}

/**
 * The status line and headers the guest reads. A body is chunked on a kept-alive HTTP/1.1
 * connection and ends with the connection otherwise.
 */
export function responseHead(
  response: { readonly status: number; readonly statusText: string; readonly headers: Iterable<[string, string]> },
  method: string,
  keepAlive: boolean
): string {
  const lines = [`HTTP/1.1 ${response.status} ${response.statusText || REASONS[response.status] || ""}`];
  for (const [name, value] of response.headers)
    if (!RESPONSE_DROPPED.has(name.toLowerCase())) lines.push(`${name}: ${value}`);
  if (hasBody(method, response.status) && keepAlive) lines.push("transfer-encoding: chunked");
  lines.push(`connection: ${keepAlive ? "keep-alive" : "close"}`);
  return `${lines.join("\r\n")}\r\n\r\n`;
}

/** A response the relay writes itself, with a JSON body saying why (none for HEAD). */
export function syntheticResponse(status: number, error: string, method: string, keepAlive: boolean): string {
  const body = `${JSON.stringify({ error, from: "nuriteo fetch relay" })}\n`;
  const length = new TextEncoder().encode(body).byteLength;
  const head = [
    `HTTP/1.1 ${status} ${REASONS[status] ?? ""}`,
    "content-type: application/json",
    `content-length: ${length}`,
    `connection: ${keepAlive ? "keep-alive" : "close"}`
  ];
  return `${head.join("\r\n")}\r\n\r\n${method === "HEAD" ? "" : body}`;
}
