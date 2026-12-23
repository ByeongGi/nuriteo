/**
 * The shared package cache's origin (docs/design/virtual-kernel.md 9.4): `pkg-cache.<runtime
 * domain>`, one for every project, beside the projects' `k-<label>` runtime origins. Its document
 * runs only the cache's own script (package-cache-main.ts), which keeps registry tarballs in the
 * origin's IndexedDB. The app embeds it, so the browser partitions its storage by the app's site:
 * every project a person opens in this profile shares it, and nothing outside the app reaches it.
 */
import { KERNEL_RUNTIME_FILES, KERNEL_RUNTIME_ROOT } from "#src/runtime/kernel/kernel-runtime-assets.ts";

/** Not a `k-` label, so no project's runtime origin can be the cache's. */
export const PACKAGE_CACHE_LABEL = "pkg-cache";
export const PACKAGE_CACHE_PATH = `${KERNEL_RUNTIME_ROOT}/package-cache.html`;
/** The one registry the cache's document may fetch from; PACKAGE_CACHE_HOSTS in browser-host's package-cache.ts. */
const REGISTRY_ORIGIN = "https://registry.npmjs.org";

const SCRIPT_PATH = new RegExp(
  `^${KERNEL_RUNTIME_ROOT}/[0-9a-f]{64}/${KERNEL_RUNTIME_FILES.packageCache.replace(".", "\\.")}$`,
  "u"
);

/** The cache's origin under the runtime domain a project's runtime origin is on. */
export function packageCacheOrigin(runtimeOrigin: string): string {
  const url = new URL(runtimeOrigin);
  const dot = url.hostname.indexOf(".");
  if (dot < 0) throw new Error(`${runtimeOrigin} has no runtime domain`);
  url.hostname = `${PACKAGE_CACHE_LABEL}${url.hostname.slice(dot)}`;
  return url.origin;
}

/** Whether `hostname` is the cache's host under `baseDomain`. */
export function isPackageCacheHost(hostname: string, baseDomain: string): boolean {
  return hostname.toLowerCase().replace(/\.$/u, "") === `${PACKAGE_CACHE_LABEL}.${baseDomain}`;
}

/**
 * Headers for a request to the cache's host: its document and its script, nothing else (undefined).
 * The document may be framed by the app alone, runs scripts from its own origin only, and may
 * connect to the registry only.
 */
export function packageCacheHeaders(pathname: string, applicationOrigin: string): Record<string, string> | undefined {
  if (pathname === PACKAGE_CACHE_PATH) {
    return {
      "Cache-Control": "no-store",
      "Content-Security-Policy": `default-src 'none'; script-src 'self'; connect-src ${REGISTRY_ORIGIN}; frame-ancestors ${applicationOrigin}; base-uri 'none'; form-action 'none'`,
      "Referrer-Policy": "no-referrer"
    };
  }
  if (SCRIPT_PATH.test(pathname)) return { "Cache-Control": "public, max-age=31536000, immutable" };
  return undefined;
}
