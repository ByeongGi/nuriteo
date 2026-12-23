/**
 * The postMessage contract between a page that embeds Nuriteo (the SDK) and the embedded Studio.
 *
 * Every message is a plain object tagged with `channel` and `version`. The SDK sends requests,
 * the Studio answers each with one response carrying the same `id`, and the Studio announces
 * itself with a `ready` event. Both sides check the sender: the Studio answers only its parent
 * window from an allowed origin and posts back to that exact origin; the SDK accepts messages only
 * from its own iframe's window and the Nuriteo origin it was configured with.
 */

export const EMBED_CHANNEL = "nuriteo-embed";
/** Bumped on any incompatible change. A Studio answers the highest version both sides support. */
export const EMBED_PROTOCOL_VERSION = 1;
export const SUPPORTED_EMBED_PROTOCOL_VERSIONS: readonly number[] = [1];

export const EMBED_VIEWS = ["editor", "preview", "both"] as const;
export type EmbedView = (typeof EMBED_VIEWS)[number];

/** Text files of the project keyed by path relative to the project root. */
export type FsSnapshot = Readonly<Record<string, string>>;

/** Files to write (created or replaced) and paths to delete, applied in that order. */
export interface FsDiff {
  readonly create: Readonly<Record<string, string>>;
  readonly destroy: readonly string[];
}

export interface EmbedHandshakeResult {
  readonly protocolVersion: number;
  /** Methods this Studio answers. */
  readonly capabilities: readonly EmbedMethod[];
  /** Whether applyFsDiff can change the files (false for a read-only Studio). */
  readonly writable: boolean;
}

/** Method name → [params, result]. */
export interface EmbedMethodMap {
  handshake: [{ readonly versions: readonly number[] }, EmbedHandshakeResult];
  getFsSnapshot: [Record<string, never>, FsSnapshot];
  applyFsDiff: [FsDiff, null];
  "editor.openFile": [{ readonly path: string | readonly string[] }, null];
  "preview.getUrl": [Record<string, never>, string | null];
  setView: [{ readonly view: EmbedView }, null];
}

export type EmbedMethod = keyof EmbedMethodMap;
export type EmbedParams<M extends EmbedMethod> = EmbedMethodMap[M][0];
export type EmbedResult<M extends EmbedMethod> = EmbedMethodMap[M][1];

export const EMBED_METHODS: readonly EmbedMethod[] = [
  "handshake",
  "getFsSnapshot",
  "applyFsDiff",
  "editor.openFile",
  "preview.getUrl",
  "setView"
];

export type EmbedErrorCode =
  | "BAD_REQUEST"
  | "NOT_FOUND"
  | "NOT_READY"
  | "READ_ONLY"
  | "TIMEOUT"
  | "UNSUPPORTED_METHOD"
  | "UNSUPPORTED_VERSION"
  | "FAILED";

export interface EmbedErrorPayload {
  readonly code: EmbedErrorCode;
  readonly message: string;
}

interface Envelope {
  readonly channel: typeof EMBED_CHANNEL;
  readonly version: number;
}

export interface EmbedRequest<M extends EmbedMethod = EmbedMethod> extends Envelope {
  readonly kind: "request";
  readonly id: number;
  readonly method: M;
  readonly params: EmbedParams<M>;
}

export type EmbedResponse =
  | (Envelope & { readonly kind: "response"; readonly id: number; readonly ok: true; readonly result: unknown })
  | (Envelope & {
      readonly kind: "response";
      readonly id: number;
      readonly ok: false;
      readonly error: EmbedErrorPayload;
    });

export interface EmbedEvent extends Envelope {
  readonly kind: "event";
  readonly event: "ready";
}

export type EmbedMessage = EmbedEvent | EmbedRequest | EmbedResponse;

/** Upper bounds that keep one message from exhausting either side. */
export const EMBED_LIMITS = {
  maxPathBytes: 1_024,
  maxFilesPerDiff: 1_000,
  maxDiffBytes: 16 * 1024 * 1024
} as const;

export function createRequest<M extends EmbedMethod>(id: number, method: M, params: EmbedParams<M>): EmbedRequest<M> {
  return { channel: EMBED_CHANNEL, version: EMBED_PROTOCOL_VERSION, kind: "request", id, method, params };
}

export function createResponse(id: number, result: unknown): EmbedResponse {
  return { channel: EMBED_CHANNEL, version: EMBED_PROTOCOL_VERSION, kind: "response", id, ok: true, result };
}

export function createErrorResponse(id: number, error: EmbedErrorPayload): EmbedResponse {
  return { channel: EMBED_CHANNEL, version: EMBED_PROTOCOL_VERSION, kind: "response", id, ok: false, error };
}

export function createReadyEvent(): EmbedEvent {
  return { channel: EMBED_CHANNEL, version: EMBED_PROTOCOL_VERSION, kind: "event", event: "ready" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEnvelope(value: unknown): value is Record<string, unknown> & Envelope {
  return (
    isRecord(value) &&
    value.channel === EMBED_CHANNEL &&
    typeof value.version === "number" &&
    SUPPORTED_EMBED_PROTOCOL_VERSIONS.includes(value.version)
  );
}

function isMessageId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Parses a message the Studio received. Anything that is not a well-formed request is undefined. */
export function parseEmbedRequest(value: unknown): EmbedRequest | undefined {
  if (!isEnvelope(value) || value.kind !== "request" || !isMessageId(value.id)) return undefined;
  if (typeof value.method !== "string" || !isRecord(value.params)) return undefined;
  return value as unknown as EmbedRequest;
}

/** Parses a message the SDK received: a response or the ready event. */
export function parseEmbedReply(value: unknown): EmbedResponse | EmbedEvent | undefined {
  if (!isEnvelope(value)) return undefined;
  if (value.kind === "event") return value.event === "ready" ? (value as unknown as EmbedEvent) : undefined;
  if (value.kind !== "response" || !isMessageId(value.id) || typeof value.ok !== "boolean") return undefined;
  if (value.ok) return "result" in value ? (value as unknown as EmbedResponse) : undefined;
  const error = value.error;
  if (!isRecord(error) || typeof error.code !== "string" || typeof error.message !== "string") return undefined;
  return value as unknown as EmbedResponse;
}

export class EmbedProtocolError extends Error {
  readonly code: EmbedErrorCode;

  constructor(code: EmbedErrorCode, message: string) {
    super(message);
    this.name = "EmbedProtocolError";
    this.code = code;
  }
}

/**
 * A project path as the Studio stores it: relative, `/`-separated, no empty, `.` or `..` segments,
 * no control characters. Returns the normalized path or undefined.
 */
export function normalizeProjectPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().replace(/^\.?\/+/u, "");
  if (trimmed.length === 0 || new TextEncoder().encode(trimmed).byteLength > EMBED_LIMITS.maxPathBytes)
    return undefined;
  if (/[\u0000-\u001f\u007f\\]/u.test(trimmed)) return undefined;
  const segments = trimmed.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) return undefined;
  return segments.join("/");
}

/** Validates and normalizes the params of one method; throws EmbedProtocolError("BAD_REQUEST"). */
export function validateParams<M extends EmbedMethod>(method: M, params: unknown): EmbedParams<M> {
  const bad = (message: string) => new EmbedProtocolError("BAD_REQUEST", message);
  if (!isRecord(params)) throw bad("params must be an object");
  switch (method) {
    case "handshake": {
      const versions = params.versions;
      if (!Array.isArray(versions) || !versions.every((version) => Number.isSafeInteger(version)))
        throw bad("versions must be integers");
      return { versions } as EmbedParams<M>;
    }
    case "getFsSnapshot":
    case "preview.getUrl":
      return {} as EmbedParams<M>;
    case "applyFsDiff":
      return validateDiff(params) as EmbedParams<M>;
    case "editor.openFile": {
      const raw = Array.isArray(params.path) ? params.path : [params.path];
      if (raw.length === 0 || raw.length > 50) throw bad("path must name 1 to 50 files");
      const paths = raw.map((path) => normalizeProjectPath(path));
      if (paths.some((path) => path === undefined)) throw bad("path must be a project-relative file path");
      return { path: paths as string[] } as EmbedParams<M>;
    }
    case "setView": {
      if (!EMBED_VIEWS.includes(params.view as EmbedView)) throw bad("view must be editor, preview or both");
      return { view: params.view as EmbedView } as EmbedParams<M>;
    }
    default:
      throw new EmbedProtocolError("UNSUPPORTED_METHOD", `unknown method ${String(method)}`);
  }
}

function validateDiff(params: Record<string, unknown>): FsDiff {
  const bad = (message: string) => new EmbedProtocolError("BAD_REQUEST", message);
  const create = params.create ?? {};
  const destroy = params.destroy ?? [];
  if (!isRecord(create)) throw bad("create must map paths to text");
  if (!Array.isArray(destroy)) throw bad("destroy must list paths");
  const entries = Object.entries(create);
  if (entries.length + destroy.length > EMBED_LIMITS.maxFilesPerDiff) throw bad("too many files in one diff");
  const normalizedCreate: Record<string, string> = {};
  let bytes = 0;
  for (const [rawPath, content] of entries) {
    const path = normalizeProjectPath(rawPath);
    if (path === undefined) throw bad(`invalid path ${JSON.stringify(rawPath.slice(0, 80))}`);
    if (typeof content !== "string") throw bad(`content of ${path} must be text`);
    bytes += content.length * 3;
    if (bytes > EMBED_LIMITS.maxDiffBytes) throw bad("diff is too large");
    normalizedCreate[path] = content;
  }
  const normalizedDestroy = destroy.map((rawPath) => {
    const path = normalizeProjectPath(rawPath);
    if (path === undefined) throw bad("destroy must list project-relative paths");
    return path;
  });
  return { create: normalizedCreate, destroy: normalizedDestroy };
}

/**
 * Origin checks shared by both sides. An allowlist is either "*" (any http(s) origin) or a list of
 * exact origins such as "https://docs.example.com".
 */
export type OriginAllowlist = "*" | readonly string[];

export function isAllowedOrigin(origin: string, allowlist: OriginAllowlist): boolean {
  if (origin === "null" || origin.length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  if (parsed.origin !== origin) return false;
  return allowlist === "*" || allowlist.includes(origin);
}
