/**
 * The virtual URL space a guest's module graph lives in. The service worker answers every
 * path below; nothing else on the origin is part of it.
 *
 *   /__vfs/<realpath>[?query]          a module, transformed by format (ESM, CommonJS facade, JSON, wasm)
 *   /__vfs-raw/<realpath>              the file's bytes, for wasm compilation and `import source`
 *   /__node/<name>.js                  a built-in module's facade
 *   /__vk_unresolved/<code>.js?f=...   a module that fails to link with a resolution error
 *   /__vk_prelink/m.js?u=<urls>        imports each listed module before its importer runs, ignoring failures
 */
import { isResolutionCode } from "./resolver/errors.ts";
import type { ResolutionFailure } from "./resolver/errors.ts";

export const VFS_PREFIX = "/__vfs/";
export const RAW_PREFIX = "/__vfs-raw/";
export const NODE_PREFIX = "/__node/";
export const UNRESOLVED_PREFIX = "/__vk_unresolved/";
export const PRELINK_PREFIX = "/__vk_prelink/";
/**
 * Imported last by every served ES module. It evaluates once per worker, before the first
 * module body of the first graph that reaches it: the graph is fetched and linked by then.
 */
export const LINKED_MARKER = `${PRELINK_PREFIX}linked.js`;

export type ModuleUrl =
  | { readonly kind: "module"; readonly path: string; readonly search: string }
  | { readonly kind: "raw"; readonly path: string }
  | { readonly kind: "builtin"; readonly name: string }
  | { readonly kind: "unresolved"; readonly failure: ResolutionFailure }
  /** ES modules a CommonJS `require` will ask for synchronously; see helper/module-host.ts. */
  | { readonly kind: "prelink"; readonly urls: readonly string[] }
  | { readonly kind: "linked" };

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

/** A path-absolute URL (no origin) for the given target; safe inside a JS string literal. */
export function moduleUrl(target: ModuleUrl): string {
  switch (target.kind) {
    case "module":
      return `${VFS_PREFIX.slice(0, -1)}${encodePath(target.path)}${target.search}`;
    case "raw":
      return `${RAW_PREFIX.slice(0, -1)}${encodePath(target.path)}`;
    case "builtin":
      return `${NODE_PREFIX}${encodeURIComponent(target.name)}.js`;
    case "unresolved":
      // Quotes are encoded too: the browser quotes this URL with ' in its link error, which the runtime parses.
      return `${UNRESOLVED_PREFIX}${encodeURIComponent(target.failure.code)}.js?f=${encodeURIComponent(JSON.stringify(target.failure)).replaceAll("'", "%27")}`;
    case "linked":
      return LINKED_MARKER;
    case "prelink":
      return `${PRELINK_PREFIX}m.js?u=${encodeURIComponent(JSON.stringify(target.urls)).replaceAll("'", "%27")}`;
  }
}

function parseFailure(text: string | null): ResolutionFailure | null {
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const code: unknown = Reflect.get(value, "code");
  const message: unknown = Reflect.get(value, "message");
  const errorClass: unknown = Reflect.get(value, "errorClass");
  if (!isResolutionCode(code) || typeof message !== "string" || (errorClass !== "Error" && errorClass !== "TypeError")) return null;
  return { code, message, errorClass };
}

function parseUrlList(text: string | null): readonly string[] | null {
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  return Array.isArray(value) && value.every((url) => typeof url === "string" && url.startsWith(VFS_PREFIX)) ? value : null;
}

/** Parses a request URL's pathname and search; null for anything outside the virtual space. */
export function parseModuleUrl(pathname: string, search: string): ModuleUrl | null {
  if (pathname.startsWith(VFS_PREFIX)) return { kind: "module", path: decodeURIComponent(pathname.slice(VFS_PREFIX.length - 1)), search };
  if (pathname.startsWith(RAW_PREFIX)) return { kind: "raw", path: decodeURIComponent(pathname.slice(RAW_PREFIX.length - 1)) };
  if (pathname.startsWith(NODE_PREFIX) && pathname.endsWith(".js")) return { kind: "builtin", name: decodeURIComponent(pathname.slice(NODE_PREFIX.length, -3)) };
  if (pathname === LINKED_MARKER) return { kind: "linked" };
  if (pathname.startsWith(PRELINK_PREFIX)) {
    const urls = parseUrlList(new URLSearchParams(search).get("u"));
    return urls === null ? null : { kind: "prelink", urls };
  }
  if (pathname.startsWith(UNRESOLVED_PREFIX)) {
    const failure = parseFailure(new URLSearchParams(search).get("f"));
    return failure === null ? null : { kind: "unresolved", failure };
  }
  return null;
}

