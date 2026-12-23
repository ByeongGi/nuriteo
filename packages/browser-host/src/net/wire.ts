import type { SockAddr } from "../../../protocol/src/sys/socket.ts";
import type { PortEvent } from "../kernel/kernel-module.ts";

/**
 * The messages between a client outside the kernel worker (a page, a service worker, a Node
 * thread) and the worker's inbound network service.
 *
 * A client holds one control port. Each connection it opens gets its own MessagePort, so bytes
 * never queue behind another connection or behind kernel commands. Bytes move as transferred
 * ArrayBuffers under credit: a side sends at most as many bytes as the other granted, which is
 * what carries backpressure from a slow reader through to the writer's `write` call.
 */

/** Client bytes the kernel worker grants before the guest took them. */
export const NET_WINDOW = 262_144;

/**
 * Guest bytes a reader grants before it consumed them. Each grant costs a round trip between the
 * reader and the kernel worker, so this window bounds a connection's download rate. It is also
 * the most a reader that stopped reading holds before the guest's writes stall.
 */
export const READ_WINDOW = 4 * 1024 * 1024;

/** Control port, client to worker. Each request gets one reply with its `id`. */
export type NetRequest =
  | {
      readonly kind: "connect";
      readonly id: number;
      readonly port: number;
      readonly host?: string;
      readonly conn: MessagePort;
    }
  | { readonly kind: "listeners"; readonly id: number };

/** Control port, worker to client: replies, and every TCP listener starting or stopping. */
export type NetNotice =
  | { readonly kind: "connected"; readonly id: number; readonly local: SockAddr; readonly peer: SockAddr }
  | { readonly kind: "refused"; readonly id: number; readonly errno: number }
  | { readonly kind: "listeners"; readonly id: number; readonly listeners: readonly PortEvent[] }
  | ({ readonly kind: "port" } & PortEvent);

/**
 * One connection's port, both directions. `data` carries bytes the receiver granted room for;
 * `credit` grants the sender `bytes` more; `end` is the sender's last byte; `reset` aborts.
 */
export type ConnMessage =
  | { readonly kind: "data"; readonly bytes: ArrayBuffer }
  | { readonly kind: "credit"; readonly bytes: number }
  | { readonly kind: "end" }
  | { readonly kind: "reset" };

type Fields = Readonly<Record<string, unknown>>;

function fields(value: unknown, what: string): Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new TypeError(`${what} must be an object`);
  return value as Fields;
}

function integer(record: Fields, key: string, what: string): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0)
    throw new TypeError(`${what} needs a non-negative integer ${key}`);
  return value;
}

export function parseConnMessage(value: unknown): ConnMessage {
  const record = fields(value, "a connection message");
  switch (record["kind"]) {
    case "data": {
      const bytes = record["bytes"];
      if (!(bytes instanceof ArrayBuffer)) throw new TypeError("connection data must be an ArrayBuffer");
      return { kind: "data", bytes };
    }
    case "credit":
      return { kind: "credit", bytes: integer(record, "bytes", "credit") };
    case "end":
    case "reset":
      return { kind: record["kind"] };
    default:
      throw new TypeError(`unknown connection message ${String(record["kind"])}`);
  }
}

function isPort(value: unknown): value is MessagePort {
  return typeof value === "object" && value !== null && typeof (value as MessagePort).postMessage === "function";
}

export function parseNetRequest(value: unknown): NetRequest {
  const record = fields(value, "a net request");
  const id = integer(record, "id", "a net request");
  if (record["kind"] === "listeners") return { kind: "listeners", id };
  if (record["kind"] !== "connect") throw new TypeError(`unknown net request ${String(record["kind"])}`);
  const port = integer(record, "port", "connect");
  if (port === 0 || port > 65_535) throw new TypeError(`connect needs a TCP port, got ${port}`);
  const conn = record["conn"];
  if (!isPort(conn)) throw new TypeError("connect needs a MessagePort for the connection");
  const host = record["host"];
  if (host !== undefined && typeof host !== "string") throw new TypeError("connect host must be a string");
  return { kind: "connect", id, port, conn, ...(host === undefined ? {} : { host }) };
}

function sockAddr(value: unknown): SockAddr {
  const record = fields(value, "a socket address");
  const { family } = record;
  if (family === "unix" && typeof record["path"] === "string") return { family, path: record["path"] };
  if ((family === "inet" || family === "inet6") && typeof record["address"] === "string") {
    return { family, address: record["address"], port: integer(record, "port", "a socket address") };
  }
  throw new TypeError("not a socket address");
}

function portEvent(record: Fields): PortEvent {
  return {
    addr: sockAddr(record["addr"]),
    pid: integer(record, "pid", "a port event"),
    listening: record["listening"] === true
  };
}

export function parseNetNotice(value: unknown): NetNotice {
  const record = fields(value, "a net notice");
  switch (record["kind"]) {
    case "port":
      return { kind: "port", ...portEvent(record) };
    case "connected":
      return {
        kind: "connected",
        id: integer(record, "id", "connected"),
        local: sockAddr(record["local"]),
        peer: sockAddr(record["peer"])
      };
    case "refused":
      return { kind: "refused", id: integer(record, "id", "refused"), errno: integer(record, "errno", "refused") };
    case "listeners": {
      const listeners = record["listeners"];
      if (!Array.isArray(listeners)) throw new TypeError("listeners needs a list");
      return {
        kind: "listeners",
        id: integer(record, "id", "listeners"),
        listeners: listeners.map((entry: unknown) => portEvent(fields(entry, "a listener")))
      };
    }
    default:
      throw new TypeError(`unknown net notice ${String(record["kind"])}`);
  }
}
