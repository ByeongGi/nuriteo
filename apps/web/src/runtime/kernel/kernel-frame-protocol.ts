/**
 * What the app page and the kernel frame on the project's runtime origin say to each other
 * (docs/design/virtual-kernel.md, "샌드박스 출처"). One window message each way sets up a
 * MessagePort; everything after goes over that port. Both sides parse every message here. The app
 * parses as if the frame were hostile: a guest that escaped the Node layer may own it.
 */
import type { PortEvent, TreeEntry, WaitStatus, WorkbenchFailure } from "@nuriteo/browser-host/kernel";

export const FRAME_PROTOCOL_VERSION = 1;
/** Frame to its parent, once it listens: the app may connect now. */
export const FRAME_READY = "vk-runtime-ready";
/** App to the frame, with the port everything else goes over. */
export const FRAME_CONNECT = "vk-runtime-connect";

/** Guest paths the app accepts from the frame are at most this long. */
export const MAX_PATH_LENGTH = 4096;
/** A file the frame may hand the app; the workspace itself keeps files up to 16 MiB (project-limits.ts). */
export const MAX_FILE_BYTES = 64 * 1024 * 1024;
/** One terminal output chunk. */
export const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_TREE_ENTRIES = 1_000_000;
const MAX_MESSAGE_LENGTH = 4096;
/** A terminal's `NAME=value`: a project variable's name and value may be 128 bytes and 32 KiB. */
const MAX_ENV_ENTRY_LENGTH = 128 + 1 + 32 * 1024;

const BOOT_PORTS = ["packageCache", "gateway"] as const;
export type BootPort = (typeof BOOT_PORTS)[number];

export type FrameStorage = "persistent" | "memory";
export type FsChange = { readonly kind: "content" | "entries"; readonly path: string };

/** App to frame. Requests with an `id` get one `reply`; the others get none. */
export type FrameRequest =
  /**
   * `packageCache`: a port to the shared package cache (package-cache-main.ts). `gateway`: a port to
   * the network gateway (network-bridge.ts). Both are transferred with the message, and `transfers`
   * says which ports those are, in order.
   */
  | {
      readonly op: "boot";
      readonly id: number;
      readonly storage: FrameStorage;
      readonly project: string;
      readonly transfers?: readonly BootPort[];
      readonly packageCache?: MessagePort;
      readonly gateway?: MessagePort;
    }
  | { readonly op: "read"; readonly id: number; readonly path: string }
  | {
      readonly op: "write";
      readonly id: number;
      readonly path: string;
      readonly bytes: Uint8Array;
      readonly mode?: number;
    }
  | { readonly op: "mkdir"; readonly id: number; readonly path: string }
  | { readonly op: "remove"; readonly id: number; readonly path: string }
  | { readonly op: "symlink"; readonly id: number; readonly target: string; readonly path: string }
  | { readonly op: "list"; readonly id: number; readonly root: string }
  | { readonly op: "watch-tree"; readonly id: number; readonly root: string }
  | { readonly op: "watch-entries"; readonly id: number; readonly path: string }
  | { readonly op: "unwatch"; readonly id: number; readonly watch: number }
  | { readonly op: "invalidate"; readonly change: FsChange }
  | {
      readonly op: "terminal-open";
      readonly id: number;
      readonly cols: number;
      readonly rows: number;
      readonly cwd: string;
      readonly env: readonly string[];
    }
  | { readonly op: "terminal-input"; readonly terminal: number; readonly data: string }
  | { readonly op: "terminal-resize"; readonly terminal: number; readonly cols: number; readonly rows: number }
  | { readonly op: "terminal-close"; readonly id: number; readonly terminal: number }
  | { readonly op: "net"; readonly id: number; readonly port: number }
  | { readonly op: "signal"; readonly id: number; readonly pid: number; readonly signal: number }
  | { readonly op: "sync"; readonly id: number }
  | { readonly op: "stats"; readonly id: number }
  | { readonly op: "panic" }
  | { readonly op: "close"; readonly id: number };

export type FrameStats = { readonly heapBytes: number; readonly processes: number; readonly runners: number };

/** Frame to app. */
export type FrameEvent =
  | {
      readonly kind: "reply";
      readonly id: number;
      readonly ok: true;
      readonly value: unknown;
      readonly port?: MessagePort;
    }
  | { readonly kind: "reply"; readonly id: number; readonly ok: false; readonly failure: WorkbenchFailure }
  | { readonly kind: "output"; readonly terminal: number; readonly bytes: Uint8Array }
  | { readonly kind: "exit"; readonly terminal: number; readonly status: WaitStatus }
  | { readonly kind: "changed"; readonly watch: number; readonly path?: string }
  | { readonly kind: "port"; readonly event: PortEvent }
  | { readonly kind: "died"; readonly message: string };

export class ProtocolError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolError";
  }
}

type Fields = Readonly<Record<string, unknown>>;

function record(value: unknown): Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ProtocolError("not a record");
  return value as Fields;
}

function integer(fields: Fields, key: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const value = fields[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)
    throw new ProtocolError(`${key} is not an integer in range`);
  return value;
}

function text(fields: Fields, key: string, max = MAX_MESSAGE_LENGTH): string {
  const value = fields[key];
  if (typeof value !== "string" || value.length > max) throw new ProtocolError(`${key} is not a string`);
  return value;
}

/** An absolute guest path the app names: `/`, no empty, `.` or `..` segment, no NUL. */
export function absolutePath(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_PATH_LENGTH ||
    !value.startsWith("/") ||
    value.includes("\0")
  )
    throw new ProtocolError("not an absolute path");
  if (
    value !== "/" &&
    value
      .slice(1)
      .split("/")
      .some((segment) => segment === "" || segment === "." || segment === "..")
  )
    throw new ProtocolError("not a normal path");
  return value;
}

/** A path relative to a watched or listed root, as the frame reports it. */
export function relativePath(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_PATH_LENGTH ||
    value.startsWith("/") ||
    value.includes("\0")
  )
    throw new ProtocolError("not a relative path");
  if (value.split("/").some((segment) => segment === "" || segment === "." || segment === ".."))
    throw new ProtocolError("not a normal path");
  return value;
}

/** Bytes as a structured clone delivers them: a Uint8Array over its own (not shared) buffer. */
export function bytesOf(value: unknown, max: number): Uint8Array {
  if (!(value instanceof Uint8Array) || !(value.buffer instanceof ArrayBuffer) || value.byteLength > max)
    throw new ProtocolError("not bytes within bounds");
  return value;
}

/**
 * Bytes to post across the frame boundary: a view the receiver owns. A view into shared memory
 * (the syscall slot) cannot cross to another agent cluster, and a part of a larger buffer would
 * send the rest of it.
 */
export function ownedBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength)
    return bytes as Uint8Array<ArrayBuffer>;
  return new Uint8Array(bytes);
}

const OPS_WITH_ID = new Set([
  "boot",
  "read",
  "write",
  "mkdir",
  "remove",
  "symlink",
  "list",
  "watch-tree",
  "watch-entries",
  "unwatch",
  "terminal-open",
  "terminal-close",
  "net",
  "signal",
  "sync",
  "stats",
  "close"
]);

export function parseRequest(value: unknown, ports: readonly MessagePort[] = []): FrameRequest {
  const fields = record(value);
  const op = fields["op"];
  const id = typeof op === "string" && OPS_WITH_ID.has(op) ? integer(fields, "id", 1) : 0;
  switch (op) {
    case "boot": {
      const storage = fields["storage"];
      if (storage !== "persistent" && storage !== "memory") throw new ProtocolError("boot needs a storage kind");
      const transfers = fields["transfers"] ?? [];
      if (!Array.isArray(transfers) || transfers.length !== ports.length)
        throw new ProtocolError("boot does not name the ports it came with");
      const named = (port: BootPort): MessagePort | undefined => ports[transfers.indexOf(port)];
      const [packageCache, gateway] = [named("packageCache"), named("gateway")];
      return {
        op,
        id,
        storage,
        project: text(fields, "project", 128),
        ...(packageCache === undefined ? {} : { packageCache }),
        ...(gateway === undefined ? {} : { gateway })
      };
    }
    case "read":
    case "mkdir":
    case "remove":
      return { op, id, path: absolutePath(fields["path"]) };
    case "write": {
      const mode = fields["mode"] === undefined ? undefined : integer(fields, "mode", 0, 0o7777);
      return {
        op,
        id,
        path: absolutePath(fields["path"]),
        bytes: bytesOf(fields["bytes"], MAX_FILE_BYTES),
        ...(mode === undefined ? {} : { mode })
      };
    }
    case "symlink":
      return { op, id, target: text(fields, "target", MAX_PATH_LENGTH), path: absolutePath(fields["path"]) };
    case "list":
    case "watch-tree":
      return { op, id, root: absolutePath(fields["root"]) };
    case "watch-entries":
      return { op, id, path: absolutePath(fields["path"]) };
    case "unwatch":
      return { op, id, watch: integer(fields, "watch", 1) };
    case "invalidate": {
      const change = record(fields["change"]);
      const kind = change["kind"];
      if (kind !== "content" && kind !== "entries") throw new ProtocolError("invalidate needs a change kind");
      return { op, change: { kind, path: absolutePath(change["path"]) } };
    }
    case "terminal-open": {
      const env = fields["env"];
      if (
        !Array.isArray(env) ||
        env.length > 256 ||
        !env.every((entry) => typeof entry === "string" && entry.length <= MAX_ENV_ENTRY_LENGTH)
      )
        throw new ProtocolError("terminal env is not a list of strings");
      return {
        op,
        id,
        cols: integer(fields, "cols", 1, 4096),
        rows: integer(fields, "rows", 1, 4096),
        cwd: absolutePath(fields["cwd"]),
        env: env as string[]
      };
    }
    case "terminal-input":
      return { op, terminal: integer(fields, "terminal", 1), data: text(fields, "data", MAX_OUTPUT_BYTES) };
    case "terminal-resize":
      return {
        op,
        terminal: integer(fields, "terminal", 1),
        cols: integer(fields, "cols", 1, 4096),
        rows: integer(fields, "rows", 1, 4096)
      };
    case "terminal-close":
      return { op, id, terminal: integer(fields, "terminal", 1) };
    case "net":
      return { op, id, port: integer(fields, "port", 1, 65_535) };
    case "signal":
      return { op, id, pid: integer(fields, "pid", 2), signal: integer(fields, "signal", 1, 64) };
    case "sync":
    case "stats":
    case "close":
      return { op, id };
    case "panic":
      return { op };
    default:
      throw new ProtocolError(`unknown request ${JSON.stringify(op)}`);
  }
}

function parseFailure(value: unknown): WorkbenchFailure {
  const fields = record(value);
  switch (fields["kind"]) {
    case "not-isolated":
    case "held-elsewhere":
      return { kind: fields["kind"] };
    case "assets":
    case "crashed":
      return { kind: fields["kind"], message: text(fields, "message") };
    case "storage": {
      const reason = fields["reason"];
      if (reason !== "corrupt" && reason !== "version" && reason !== "device" && reason !== "seed")
        throw new ProtocolError("unknown storage failure");
      return { kind: "storage", reason, message: text(fields, "message") };
    }
    default:
      throw new ProtocolError("unknown failure");
  }
}

function parseWaitStatus(value: unknown): WaitStatus {
  const fields = record(value);
  switch (fields["kind"]) {
    case "exited":
      return { kind: "exited", code: integer(fields, "code", 0, 255) };
    case "signaled":
      if (typeof fields["core"] !== "boolean") throw new ProtocolError("signaled needs core");
      return { kind: "signaled", signal: integer(fields, "signal", 1, 64), core: fields["core"] };
    case "stopped":
      return { kind: "stopped", signal: integer(fields, "signal", 1, 64) };
    case "continued":
      return { kind: "continued" };
    default:
      throw new ProtocolError("unknown wait status");
  }
}

function parsePortEvent(value: unknown): PortEvent {
  const fields = record(value);
  if (typeof fields["listening"] !== "boolean") throw new ProtocolError("port event needs listening");
  const addr = record(fields["addr"]);
  const family = addr["family"];
  const pid = integer(fields, "pid");
  if (family === "unix")
    return { listening: fields["listening"], pid, addr: { family, path: text(addr, "path", 108) } };
  if (family !== "inet" && family !== "inet6") throw new ProtocolError("port event needs a socket address");
  const address = text(addr, "address", 64);
  const port = integer(addr, "port", 0, 65_535);
  return family === "inet"
    ? { listening: fields["listening"], pid, addr: { family, address, port } }
    : { listening: fields["listening"], pid, addr: { family, address, port } };
}

/** Parses a frame message; `ports` are the ones transferred with it. */
export function parseEvent(value: unknown, ports: readonly MessagePort[] = []): FrameEvent {
  const fields = record(value);
  switch (fields["kind"]) {
    case "reply": {
      const id = integer(fields, "id", 1);
      if (fields["ok"] === false) return { kind: "reply", id, ok: false, failure: parseFailure(fields["failure"]) };
      if (fields["ok"] !== true) throw new ProtocolError("reply needs ok");
      const port = ports[0];
      return port === undefined
        ? { kind: "reply", id, ok: true, value: fields["value"] }
        : { kind: "reply", id, ok: true, value: fields["value"], port };
    }
    case "output":
      return {
        kind: "output",
        terminal: integer(fields, "terminal", 1),
        bytes: bytesOf(fields["bytes"], MAX_OUTPUT_BYTES)
      };
    case "exit":
      return { kind: "exit", terminal: integer(fields, "terminal", 1), status: parseWaitStatus(fields["status"]) };
    case "changed": {
      const watch = integer(fields, "watch", 1);
      return fields["path"] === undefined
        ? { kind: "changed", watch }
        : { kind: "changed", watch, path: relativePath(fields["path"]) };
    }
    case "port":
      return { kind: "port", event: parsePortEvent(fields["event"]) };
    case "died":
      return { kind: "died", message: text(fields, "message") };
    default:
      throw new ProtocolError("unknown event");
  }
}

/** Reply values, parsed where the request was made. */
export const replies = {
  none: (value: unknown): void => {
    if (value !== null && value !== undefined) throw new ProtocolError("reply carries a value");
  },
  bytesOrNull: (value: unknown): Uint8Array | null => (value === null ? null : bytesOf(value, MAX_FILE_BYTES)),
  handle: (value: unknown): number => integer({ value }, "value", 1),
  tree: (value: unknown): TreeEntry[] => {
    if (!Array.isArray(value) || value.length > MAX_TREE_ENTRIES) throw new ProtocolError("tree is not a list");
    return value.map((entry) => {
      const fields = record(entry);
      const kind = fields["kind"];
      if (kind !== "file" && kind !== "directory") throw new ProtocolError("tree entry kind");
      return { path: relativePath(fields["path"]), kind };
    });
  },
  stats: (value: unknown): FrameStats => {
    const fields = record(value);
    return {
      heapBytes: integer(fields, "heapBytes"),
      processes: integer(fields, "processes"),
      runners: integer(fields, "runners")
    };
  }
} as const;

/** The first window message from the frame, before any port exists. */
export function isReady(data: unknown): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as Fields)["kind"] === FRAME_READY &&
    (data as Fields)["version"] === FRAME_PROTOCOL_VERSION
  );
}

export function isConnect(data: unknown): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as Fields)["kind"] === FRAME_CONNECT &&
    (data as Fields)["version"] === FRAME_PROTOCOL_VERSION
  );
}
