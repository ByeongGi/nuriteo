import type { OriginAllowlist } from "@nuriteo/embed-sdk/protocol";

/**
 * Who may put Nuriteo in an iframe.
 *
 * Only `/embed/...` pages can be framed by another site; every other page answers
 * `frame-ancestors 'self'` so the app cannot be clickjacked. The operator sets
 * NURITEO_EMBED_ALLOWED_ORIGINS:
 *
 * - unset (default): public sources (published examples, share links, GitHub) may be embedded by
 *   any site; a signed-in user's project only by this instance itself.
 * - "*": the same as unset.
 * - "none": nothing is embeddable by another site.
 * - "https://docs.example.com,https://blog.example.com": exactly those sites, for public sources
 *   and for signed-in projects.
 *
 * A signed-in project never allows every site: it shows private files to whoever frames it.
 * (Its session cookie is SameSite=Lax, so a cross-site frame is not signed in anyway; listed sites
 * on the same site as the instance are.)
 */
export type EmbedSourceKind = "public" | "private";

export interface EmbedPolicy {
  /** The CSP frame-ancestors source list. */
  readonly frameAncestors: string;
  /** Parent origins the embedded Studio answers over postMessage, besides its own origin. */
  readonly allowlist: OriginAllowlist;
}

export const EMBED_ALLOWED_ORIGINS_ENV = "NURITEO_EMBED_ALLOWED_ORIGINS";
export const EMBED_PATH_PREFIX = "/embed/";
const MAX_ALLOWED_ORIGINS = 32;

type OriginSetting =
  | { readonly kind: "any" }
  | { readonly kind: "none" }
  | { readonly kind: "list"; readonly origins: readonly string[] };

/** Parses the setting; anything malformed fails closed to "none". */
export function parseEmbedOriginSetting(value: string | undefined): OriginSetting {
  const trimmed = value?.trim() ?? "";
  if (trimmed.length === 0 || trimmed === "*") return { kind: "any" };
  if (trimmed === "none") return { kind: "none" };
  const origins: string[] = [];
  for (const entry of trimmed.split(",")) {
    const origin = exactOrigin(entry.trim());
    if (origin === undefined) return { kind: "none" };
    if (!origins.includes(origin)) origins.push(origin);
  }
  return origins.length === 0 || origins.length > MAX_ALLOWED_ORIGINS ? { kind: "none" } : { kind: "list", origins };
}

function exactOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.origin !== value.replace(/\/$/u, ""))
      return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

export function embedPolicy(
  kind: EmbedSourceKind,
  env: Readonly<Record<string, string | undefined>> = process.env
): EmbedPolicy {
  const setting = parseEmbedOriginSetting(env[EMBED_ALLOWED_ORIGINS_ENV]);
  if (setting.kind === "list")
    return { frameAncestors: ["'self'", ...setting.origins].join(" "), allowlist: setting.origins };
  if (setting.kind === "any" && kind === "public") return { frameAncestors: "*", allowlist: "*" };
  return { frameAncestors: "'self'", allowlist: [] };
}

/** Signed-in projects live under /embed/workspaces/; everything else under /embed/ is public. */
export function embedSourceKind(pathname: string): EmbedSourceKind | undefined {
  if (!pathname.startsWith(EMBED_PATH_PREFIX)) return undefined;
  return pathname.startsWith(`${EMBED_PATH_PREFIX}workspaces/`) ? "private" : "public";
}

/** Framing headers for an application page. */
export function frameHeaders(
  pathname: string,
  env: Readonly<Record<string, string | undefined>> = process.env
): Readonly<Record<string, string>> {
  const kind = embedSourceKind(pathname);
  if (kind === undefined) {
    return { "Content-Security-Policy": "frame-ancestors 'self'", "X-Frame-Options": "SAMEORIGIN" };
  }
  // A cross-origin-isolated page (COEP require-corp) may embed the Studio only with CORP cross-origin.
  return {
    "Content-Security-Policy": `frame-ancestors ${embedPolicy(kind, env).frameAncestors}`,
    "Cross-Origin-Resource-Policy": "cross-origin"
  };
}

/**
 * frame-ancestors for a preview document. Previews sit inside the Studio, so in an embedded
 * Studio the embedding site is an ancestor too; public embeds may host a running preview. The
 * preview runs guest code on its own signed origin and holds no session, so this widens nothing
 * the guest could not already do.
 */
export function previewFrameAncestors(
  applicationOrigin: string,
  env: Readonly<Record<string, string | undefined>> = process.env
): string {
  const { allowlist } = embedPolicy("public", env);
  if (allowlist === "*") return "*";
  return [applicationOrigin, ...allowlist.filter((origin) => origin !== applicationOrigin)].join(" ");
}
