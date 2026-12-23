/**
 * The project realtime room's wire format (crates/nuriteo-server/src/project/realtime/frame.rs).
 * Binary frames are `[u16 big-endian path length][UTF-8 path][y-protocols message]`;
 * text frames are JSON control messages.
 */

const PATH_LENGTH_BYTES = 2;
const MAX_PATH_BYTES = 1024;

export interface CollaboratorIdentity {
  readonly id: string;
  readonly name: string;
  readonly color: string;
}

export interface CollaborationMember {
  readonly connectionId: string;
  readonly user: CollaboratorIdentity;
  readonly canEdit: boolean;
  /** The file this member is looking at. */
  readonly path: string | null;
}

export type ServerMessage =
  | {
      readonly type: "welcome";
      readonly connectionId: string;
      readonly self: CollaboratorIdentity;
      readonly canEdit: boolean;
      readonly limits: { readonly maxDocs: number };
    }
  | { readonly type: "presence"; readonly members: readonly CollaborationMember[]; readonly docs: readonly string[] }
  | {
      readonly type: "opened";
      readonly path: string;
      readonly state: "pending" | "ready" | "seed";
      readonly epoch: string;
    }
  | { readonly type: "ready"; readonly path: string }
  | { readonly type: "access"; readonly canEdit: boolean }
  | { readonly type: "saved"; readonly by: CollaboratorIdentity; readonly projectVersion: number }
  | { readonly type: "error"; readonly code: string; readonly path?: string };

export type ClientMessage =
  | { readonly type: "open"; readonly path: string }
  | { readonly type: "close"; readonly path: string }
  | { readonly type: "seeded"; readonly path: string }
  | { readonly type: "focus"; readonly path: string | null }
  | { readonly type: "saved"; readonly projectVersion: number };

/** WebSocket close codes the server uses that mean "do not reconnect". */
export const FINAL_CLOSE_CODES: ReadonlySet<number> = new Set([4401, 4403]);

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export function encodeDocFrame(path: string, message: Uint8Array): Uint8Array<ArrayBuffer> {
  const pathBytes = encoder.encode(path);
  if (pathBytes.length === 0 || pathBytes.length > MAX_PATH_BYTES) throw new Error("The file path cannot be shared.");
  const frame = new Uint8Array(PATH_LENGTH_BYTES + pathBytes.length + message.length);
  new DataView(frame.buffer).setUint16(0, pathBytes.length);
  frame.set(pathBytes, PATH_LENGTH_BYTES);
  frame.set(message, PATH_LENGTH_BYTES + pathBytes.length);
  return frame;
}

export function decodeDocFrame(frame: Uint8Array): { readonly path: string; readonly message: Uint8Array } | undefined {
  if (frame.length < PATH_LENGTH_BYTES) return undefined;
  const length = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint16(0);
  if (frame.length < PATH_LENGTH_BYTES + length) return undefined;
  try {
    const path = decoder.decode(frame.subarray(PATH_LENGTH_BYTES, PATH_LENGTH_BYTES + length));
    return { path, message: frame.subarray(PATH_LENGTH_BYTES + length) };
  } catch {
    return undefined;
  }
}

/** Parses a control message, or undefined for anything this client does not understand. */
export function parseServerMessage(text: string): ServerMessage | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || !("type" in value) || typeof value.type !== "string")
    return undefined;
  return value as ServerMessage;
}

/** The realtime room's address on the application origin; the web server forwards it to Core. */
export function realtimeUrl(
  location: Pick<Location, "host" | "protocol">,
  project: { readonly id: string; readonly ownerId: string; readonly ownerType: "organization" | "user" }
): string {
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  const ownerSegment = project.ownerType === "organization" ? "organizations" : "users";
  return `${scheme}//${location.host}/api/v1/workspaces/${ownerSegment}/${encodeURIComponent(project.ownerId)}/projects/${encodeURIComponent(project.id)}/realtime`;
}
