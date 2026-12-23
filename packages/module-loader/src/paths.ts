/** POSIX path and `file:` URL helpers with Node's semantics, usable in any worker. */

export function normalize(path: string): string {
  const absolute = path.startsWith("/");
  const out: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else if (!absolute) out.push("..");
    } else {
      out.push(segment);
    }
  }
  const joined = out.join("/");
  if (absolute) return `/${joined}`;
  return joined === "" ? "." : joined;
}

/** `path.resolve` against `/` (the guest has no host cwd here; callers pass absolute bases). */
export function resolve(...segments: readonly string[]): string {
  let resolved = "";
  for (let index = segments.length - 1; index >= 0 && !resolved.startsWith("/"); index -= 1) {
    const segment = segments[index] ?? "";
    if (segment === "") continue;
    resolved = resolved === "" ? segment : `${segment}/${resolved}`;
  }
  const normalized = normalize(resolved.startsWith("/") ? resolved : `/${resolved}`);
  return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

export function dirname(path: string): string {
  const at = path.lastIndexOf("/");
  if (at <= 0) return path.startsWith("/") ? "/" : ".";
  return path.slice(0, at);
}

export function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

export function isAbsolute(path: string): boolean {
  return path.startsWith("/");
}

const PATH_CHARS = /[%\\\n\r\t?#]/g;

/** Node's `pathToFileURL` for POSIX: `%`, `\`, newline, CR, tab, `?` and `#` are percent-encoded before URL parsing. */
export function pathToFileUrl(path: string): URL {
  const trailing = path.length > 1 && path.endsWith("/");
  const resolved = resolve(path) + (trailing ? "/" : "");
  return new URL(`file://${resolved.replace(PATH_CHARS, encodeURIComponent)}`);
}

export class InvalidFileUrlError extends TypeError {
  readonly code: "ERR_INVALID_FILE_URL_PATH" | "ERR_INVALID_URL_SCHEME";
  constructor(code: InvalidFileUrlError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

/** Node's `fileURLToPath` for POSIX. */
export function fileUrlToPath(url: URL | string): string {
  const parsed = typeof url === "string" ? new URL(url) : url;
  if (parsed.protocol !== "file:")
    throw new InvalidFileUrlError("ERR_INVALID_URL_SCHEME", "The URL must be of scheme file");
  if (parsed.hostname !== "")
    throw new InvalidFileUrlError("ERR_INVALID_FILE_URL_PATH", 'File URL host must be "localhost" or empty on linux');
  const { pathname } = parsed;
  for (let at = 0; at < pathname.length; at += 1) {
    if (pathname[at] === "%" && pathname[at + 1] === "2" && (pathname[at + 2] ?? "").toLowerCase() === "f") {
      throw new InvalidFileUrlError("ERR_INVALID_FILE_URL_PATH", "File URL path must not include encoded / characters");
    }
  }
  return decodeURIComponent(pathname);
}
