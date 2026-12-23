/**
 * A project's runtime origin: `k-<label>.<NURITEO_RUNTIME_BASE_DOMAIN>`, on another site than the
 * app, where its kernel frame, workers and OPFS store live (docs/design/virtual-kernel.md,
 * "샌드박스 출처"). The label is stable per user and project, since the project's stored files
 * are keyed by it, and carries a MAC the middleware checks with the signing key alone. The key is
 * NURITEO_RUNTIME_SIGNING_KEY_FILE, used for nothing else (chooseRuntimeSigningKey).
 */
export const RUNTIME_FRAME_PATH = "/kernel-runtime/frame.html";

const LABEL = /^k-([a-z2-7]{42})$/u;
const ID_BYTES = 16;
const MAC_BYTES = 10;
const DNS_NAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const SIGNING_KEY = /^[A-Za-z0-9_-]{43}$/u;
const encoder = new TextEncoder();

export type RuntimeOriginProblem =
  | "same-site"
  | "preview-same-site"
  | "overlaps-preview"
  | "single-label"
  | "wildcard-not-ready"
  | "invalid";

export type RuntimeOriginConfiguration =
  | {
      readonly status: "enabled";
      readonly applicationOrigin: string;
      readonly baseDomain: string;
      readonly protocol: "http:" | "https:";
      readonly publicPort: string;
      readonly development: boolean;
    }
  /** No runtime domain: a loopback app (`development`) runs without a kernel; anywhere else this is a misconfiguration. */
  | { readonly status: "not-configured"; readonly development: boolean }
  | { readonly status: "refused"; readonly problem: RuntimeOriginProblem; readonly baseDomain: string | null };

/** What the operator reads when a configuration is refused. */
export const RUNTIME_ORIGIN_PROBLEMS: Readonly<Record<RuntimeOriginProblem, string>> = Object.freeze({
  "same-site":
    "NURITEO_RUNTIME_BASE_DOMAIN must be a registrable domain of its own: it may not equal the application host, contain it, sit under it, or share its last two DNS labels",
  "preview-same-site":
    "NURITEO_PREVIEW_BASE_DOMAIN must not share a site with the application host when the virtual kernel runs guest previews: it may not equal the application host, contain it, sit under it, or share its last two DNS labels",
  "overlaps-preview":
    "NURITEO_RUNTIME_BASE_DOMAIN and NURITEO_PREVIEW_BASE_DOMAIN must not be equal or nested in each other",
  "single-label": "NURITEO_RUNTIME_BASE_DOMAIN must have at least two DNS labels outside loopback development",
  "wildcard-not-ready":
    "the runtime origin needs an https NURITEO_EXTERNAL_URL and NURITEO_RUNTIME_WILDCARD_READY=true once wildcard DNS, TLS and proxy routing for *.<NURITEO_RUNTIME_BASE_DOMAIN> work",
  invalid:
    "NURITEO_EXTERNAL_URL must be an http(s) origin and NURITEO_RUNTIME_BASE_DOMAIN a lowercase DNS name of at most 190 characters"
});

/**
 * Reads NURITEO_EXTERNAL_URL (the app), NURITEO_RUNTIME_BASE_DOMAIN and NURITEO_PREVIEW_BASE_DOMAIN.
 * The runtime domain must be on another site than the app (sameSite), and so must the preview
 * domain, which serves guest pages with the kernel on. The two may not nest, or one would swallow
 * the other's hosts. Loopback development is a loopback app with a `.localhost` runtime domain over
 * http; anything else needs https and NURITEO_RUNTIME_WILDCARD_READY=true, as the preview domain does.
 */
export function resolveRuntimeOriginConfiguration(
  environment: Readonly<Record<string, string | undefined>>
): RuntimeOriginConfiguration {
  const rawDomain = normalizeDomain(environment["NURITEO_RUNTIME_BASE_DOMAIN"]);
  const external = environment["NURITEO_EXTERNAL_URL"];
  const app = external !== undefined && URL.canParse(external) ? new URL(external) : null;
  if (
    app === null ||
    (app.protocol !== "http:" && app.protocol !== "https:") ||
    app.pathname !== "/" ||
    app.search !== "" ||
    app.username !== "" ||
    app.password !== "" ||
    app.hash !== ""
  ) {
    return rawDomain === "" ? { status: "not-configured", development: false } : refused("invalid", null);
  }
  if (rawDomain === "") return { status: "not-configured", development: isLoopback(app.hostname) };
  if (!DNS_NAME.test(rawDomain) || rawDomain.length > 190) return refused("invalid", null);
  if (sameSite(app.hostname, rawDomain)) return refused("same-site", rawDomain);
  const previewDomain = normalizeDomain(environment["NURITEO_PREVIEW_BASE_DOMAIN"]);
  if (
    previewDomain !== "" &&
    (previewDomain === rawDomain || previewDomain.endsWith(`.${rawDomain}`) || rawDomain.endsWith(`.${previewDomain}`))
  )
    return refused("overlaps-preview", rawDomain);
  if (previewDomain !== "" && sameSite(app.hostname, previewDomain)) return refused("preview-same-site", rawDomain);
  const development = isLoopback(app.hostname) && rawDomain.endsWith(".localhost");
  if (!development && !rawDomain.includes(".")) return refused("single-label", rawDomain);
  if (!development && (app.protocol !== "https:" || environment["NURITEO_RUNTIME_WILDCARD_READY"] !== "true"))
    return refused("wildcard-not-ready", rawDomain);
  return {
    status: "enabled",
    applicationOrigin: app.origin,
    baseDomain: rawDomain,
    protocol: app.protocol,
    publicPort: app.port,
    development
  };
}

function normalizeDomain(value: string | undefined): string {
  return value?.trim().toLowerCase().replace(/\.$/u, "") ?? "";
}

function refused(problem: RuntimeOriginProblem, baseDomain: string | null): RuntimeOriginConfiguration {
  return { status: "refused", problem, baseDomain };
}

function isLoopback(hostname: string): boolean {
  return (
    hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname.endsWith(".localhost")
  );
}

/**
 * Whether a runtime domain would share a site with the app: the same host, under it, or the same
 * last two labels. A stand-in for the registrable domain (eTLD+1) that errs toward refusing: a
 * registrable domain has at least two labels, so two names in one share their last two. It refuses
 * some separate sites under multi-label suffixes (`a.example.co.uk` and `b.other.co.uk`), and it sees
 * only NURITEO_EXTERNAL_URL's host, not other names the operator serves the app or other sites on.
 */
export function sameSite(appHostname: string, runtimeDomain: string): boolean {
  const app = appHostname.toLowerCase().replace(/\.$/u, "");
  // `localhost` has no registrable domain: Chrome puts each `*.localhost` name on a site of its own.
  if (app === "localhost") return runtimeDomain === "localhost";
  if (app === runtimeDomain || runtimeDomain.endsWith(`.${app}`) || app.endsWith(`.${runtimeDomain}`)) return true;
  if (/^[\d.]+$/u.test(app) || app.startsWith("[")) return false;
  const tail = (name: string) => name.split(".").slice(-2).join(".");
  return app.includes(".") && tail(app) === tail(runtimeDomain);
}

export function validRuntimeSigningKey(value: string | null | undefined): value is string {
  return typeof value === "string" && SIGNING_KEY.test(value);
}

export type RuntimeSigningKey =
  | { readonly status: "ok"; readonly key: string; readonly source: "runtime" | "preview-in-development" }
  | { readonly status: "missing" }
  | { readonly status: "invalid"; readonly problem: string };

/**
 * The key that signs runtime host labels. `runtime` is the content of NURITEO_RUNTIME_SIGNING_KEY_FILE:
 * null when the variable is unset, undefined when the file cannot be read. A deployment that sets
 * it gets that key or a refusal, never another key. Only in `development` (a loopback app with a
 * `.localhost` runtime domain) may an unset key fall back to the preview key, so local stacks and
 * tests run unchanged; the purpose prefixes in the MAC input keep the two uses apart even then.
 * Anywhere else the key is required and must differ from the preview key, which Core also holds.
 */
export function chooseRuntimeSigningKey(
  runtime: string | null | undefined,
  preview: string | undefined,
  development: boolean
): RuntimeSigningKey {
  if (runtime === null) {
    if (!development)
      return {
        status: "invalid",
        problem:
          "NURITEO_RUNTIME_SIGNING_KEY_FILE is required: a file holding 32 random bytes as unpadded base64url, used only for runtime origins"
      };
    return validRuntimeSigningKey(preview)
      ? { status: "ok", key: preview, source: "preview-in-development" }
      : { status: "missing" };
  }
  if (!validRuntimeSigningKey(runtime))
    return {
      status: "invalid",
      problem:
        "NURITEO_RUNTIME_SIGNING_KEY_FILE must be an absolute path to a readable file holding 32 random bytes as unpadded base64url (43 characters)"
    };
  if (runtime === preview)
    return {
      status: "invalid",
      problem: "NURITEO_RUNTIME_SIGNING_KEY_FILE must hold a different key from NURITEO_PREVIEW_SIGNING_KEY_FILE"
    };
  return { status: "ok", key: runtime, source: "runtime" };
}

async function hmac(signingKey: string, parts: readonly (string | Uint8Array)[]): Promise<Uint8Array> {
  if (!SIGNING_KEY.test(signingKey)) throw new Error("invalid runtime signing key");
  const key = await crypto.subtle.importKey("raw", base64Url(signingKey), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign"
  ]);
  const chunks = parts.map((part) => (typeof part === "string" ? encoder.encode(part) : part));
  const input = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
  let at = 0;
  for (const chunk of chunks) {
    input.set(chunk, at);
    at += chunk.byteLength;
  }
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, input));
}

async function hostMac(signingKey: string, id: Uint8Array): Promise<Uint8Array> {
  return (await hmac(signingKey, ["nuriteo/kernel-runtime-host/v1\0", id])).slice(0, MAC_BYTES);
}

/** The runtime origin's first DNS label for `userId`'s view of `projectId`. */
export async function runtimeHostLabel(signingKey: string, userId: string, projectId: string): Promise<string> {
  if (userId.includes("\0") || projectId.includes("\0") || userId === "" || projectId === "")
    throw new Error("invalid runtime binding");
  const id = (await hmac(signingKey, ["nuriteo/kernel-runtime/v1\0", userId, "\0", projectId])).slice(0, ID_BYTES);
  const mac = await hostMac(signingKey, id);
  const both = new Uint8Array(ID_BYTES + MAC_BYTES);
  both.set(id);
  both.set(mac, ID_BYTES);
  return `k-${base32(both)}`;
}

/** Whether `label` was made by `runtimeHostLabel` with this key. */
export async function verifyRuntimeHostLabel(signingKey: string, label: string): Promise<boolean> {
  const match = LABEL.exec(label);
  const decoded = match?.[1] === undefined ? null : unbase32(match[1]);
  if (decoded === null || decoded.byteLength !== ID_BYTES + MAC_BYTES || !SIGNING_KEY.test(signingKey)) return false;
  const expected = await hostMac(signingKey, decoded.subarray(0, ID_BYTES));
  let difference = 0;
  for (let index = 0; index < MAC_BYTES; index += 1)
    difference |= (expected[index] ?? 0) ^ (decoded[ID_BYTES + index] ?? 0);
  return difference === 0;
}

/** The label of a runtime host under `baseDomain`, or null for any other host. */
export function parseRuntimeHost(hostname: string, baseDomain: string): string | null {
  const host = hostname.toLowerCase().replace(/\.$/u, "");
  const suffix = `.${baseDomain}`;
  if (!host.endsWith(suffix)) return null;
  const label = host.slice(0, -suffix.length);
  return LABEL.test(label) ? label : null;
}

export function runtimeOrigin(
  configuration: Extract<RuntimeOriginConfiguration, { status: "enabled" }>,
  label: string
): string {
  return `${configuration.protocol}//${label}.${configuration.baseDomain}${configuration.publicPort === "" ? "" : `:${configuration.publicPort}`}`;
}

/** Headers of the kernel frame's document: only the app may embed it, and it may load only its own origin's files. */
export function runtimeFrameHeaders(applicationOrigin: string): Record<string, string> {
  return {
    "Cache-Control": "no-store",
    "Content-Security-Policy": `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'self'; frame-ancestors ${applicationOrigin}; base-uri 'none'; form-action 'none'`,
    "Referrer-Policy": "no-referrer"
  };
}

/** Headers every response on a runtime host carries, beside the app's COOP and COEP. */
export const RUNTIME_ISOLATION_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "Cross-Origin-Resource-Policy": "cross-origin"
});

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

function base32(bytes: Uint8Array): string {
  let bits = 0;
  let buffer = 0;
  let out = "";
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

function unbase32(text: string): Uint8Array | null {
  const out: number[] = [];
  let bits = 0;
  let buffer = 0;
  for (const char of text) {
    const value = ALPHABET.indexOf(char);
    if (value < 0) return null;
    buffer = ((buffer << 5) | value) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >>> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

function base64Url(value: string): ArrayBuffer {
  const binary = atob(`${value.replaceAll("-", "+").replaceAll("_", "/")}=`);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return bytes.buffer;
}
