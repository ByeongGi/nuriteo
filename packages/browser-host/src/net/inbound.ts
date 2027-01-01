import type { SockAddr } from "../../../protocol/src/sys/socket.ts";
import { NO_RELAY } from "../kernel/kernel-host.ts";
import type { KernelNet, NetRelay, PortEvent } from "../kernel/kernel-host.ts";
import { NET_WINDOW, parseConnMessage, parseNetRequest } from "./wire.ts";
import type { ConnMessage, NetNotice } from "./wire.ts";

const ECONNREFUSED = 111;
const TAKE_MAX = 1 << 20;
const EPHEMERAL_FIRST = 49_152;
const EPHEMERAL_COUNT = 16_384;

/** One host connection into a guest listener, from the kernel worker's side. */
type Inbound = {
  readonly port: MessagePort;
  downCredit: number;
  readonly up: Uint8Array[];
  upEnding: boolean;
  upEnded: boolean;
  downEnded: boolean;
};

function reaches(only: number | undefined, event: PortEvent): boolean {
  return only === undefined || (event.addr.family !== "unix" && event.addr.port === only);
}

function dialAddress(addr: SockAddr): SockAddr {
  if (addr.family === "inet" && addr.address === "0.0.0.0") return { ...addr, address: "127.0.0.1" };
  if (addr.family === "inet6" && addr.address === "::") return { ...addr, address: "::1" };
  return addr;
}

function isLoopbackOrWildcard(addr: SockAddr): boolean {
  if (addr.family === "unix") return false;
  return (
    addr.address === "0.0.0.0" || addr.address === "::" || addr.address === "::1" || addr.address.startsWith("127.")
  );
}

/**
 * Picks the listener a preview means by `port`: one bound to `host` when given, else one a
 * browser on the same machine could reach (loopback or wildcard). `localhost` resolves to `::1`
 * first, so the kernel's own resolution order is irrelevant: we dial the address it listens on.
 */
export function pickListener(listeners: readonly PortEvent[], port: number, host?: string): SockAddr | undefined {
  const tcp = listeners.filter((event) => event.addr.family !== "unix" && event.addr.port === port);
  const named =
    host === undefined ? undefined : tcp.find((event) => event.addr.family !== "unix" && event.addr.address === host);
  const chosen = named ?? tcp.find((event) => isLoopbackOrWildcard(event.addr)) ?? tcp[0];
  return chosen === undefined ? undefined : dialAddress(chosen.addr);
}

/**
 * The kernel worker's side of host-initiated connections. `serve` answers one client's control
 * port; `relay` routes the kernel's relay callbacks for those connections here and every other
 * connection to the outbound relay.
 */
export class InboundNet {
  readonly #conns = new Map<number, Inbound>();
  /** Each client's control port, and the one guest port it may reach when it was granted only that. */
  readonly #clients = new Map<MessagePort, number | undefined>();
  #net: KernelNet | undefined;
  #nextPeer = 0;

  /** Wraps the outbound relay a kernel boots with, for `KernelHostOptions.relay`. */
  relay(outbound?: (net: KernelNet) => NetRelay): (net: KernelNet) => NetRelay {
    return (net) => {
      this.#net = net;
      const other = outbound?.(net) ?? NO_RELAY;
      return {
        connect: (conn, addr) => other.connect(conn, addr),
        sendReady: (conn) => (this.#conns.has(conn) ? this.#pumpDown(conn) : other.sendReady(conn)),
        recvReady: (conn) => (this.#conns.has(conn) ? this.#pumpUp(conn) : other.recvReady(conn)),
        reset: (conn) => (this.#conns.has(conn) ? this.#forget(conn, true) : other.reset(conn)),
        routes: (family) => other.routes?.(family) ?? false,
        datagram: (port, dest, data) => other.datagram?.(port, dest, data)
      };
    };
  }

  /** Port events to every client that may see the port, for `KernelHostOptions.onPortEvent`. */
  portEvent(event: PortEvent): void {
    for (const [client, only] of this.#clients)
      if (reaches(only, event)) client.postMessage({ kind: "port", ...event } satisfies NetNotice);
  }

  /**
   * Answers `connect` and `listeners` requests on `client` until it closes. With `only`, the client
   * sees and reaches the listeners on that one port and is refused every other.
   */
  serve(client: MessagePort, only?: number): void {
    this.#clients.set(client, only);
    client.addEventListener("message", (message) => this.#request(client, only, message.data));
    client.addEventListener("close", () => this.#clients.delete(client));
    client.start();
  }

  /** Open connections, to check nothing leaked. */
  get open(): number {
    return this.#conns.size;
  }

  #request(client: MessagePort, only: number | undefined, data: unknown): void {
    const request = parseNetRequest(data);
    const net = this.#net;
    const listeners = (net?.listeners() ?? []).filter((event) => reaches(only, event));
    if (request.kind === "listeners") {
      client.postMessage({ kind: "listeners", id: request.id, listeners } satisfies NetNotice);
      return;
    }
    const dest =
      only === undefined || request.port === only ? pickListener(listeners, request.port, request.host) : undefined;
    const peer = dest === undefined ? undefined : this.#peer(dest);
    const accepted =
      net === undefined || dest === undefined || peer === undefined ? { errno: ECONNREFUSED } : net.accept(dest, peer);
    if ("errno" in accepted || dest === undefined || peer === undefined) {
      request.conn.close();
      client.postMessage({
        kind: "refused",
        id: request.id,
        errno: "errno" in accepted ? accepted.errno : ECONNREFUSED
      } satisfies NetNotice);
      return;
    }
    const { conn } = accepted;
    const inbound: Inbound = {
      port: request.conn,
      downCredit: 0,
      up: [],
      upEnding: false,
      upEnded: false,
      downEnded: false
    };
    this.#conns.set(conn, inbound);
    inbound.port.addEventListener("message", (message) => this.#message(conn, parseConnMessage(message.data)));
    inbound.port.addEventListener("close", () => this.#abort(conn));
    inbound.port.start();
    inbound.port.postMessage({ kind: "credit", bytes: NET_WINDOW } satisfies ConnMessage);
    client.postMessage({ kind: "connected", id: request.id, local: peer, peer: dest } satisfies NetNotice);
  }

  #peer(dest: SockAddr): SockAddr | undefined {
    if (dest.family === "unix") return undefined;
    const port = EPHEMERAL_FIRST + (this.#nextPeer % EPHEMERAL_COUNT);
    this.#nextPeer += 1;
    return dest.family === "inet"
      ? { family: "inet", address: "127.0.0.1", port }
      : { family: "inet6", address: "::1", port };
  }

  #message(conn: number, message: ConnMessage): void {
    const inbound = this.#conns.get(conn);
    if (inbound === undefined) return;
    switch (message.kind) {
      case "data":
        if (inbound.upEnding) return;
        inbound.up.push(new Uint8Array(message.bytes));
        this.#pumpUp(conn);
        return;
      case "credit":
        inbound.downCredit += message.bytes;
        this.#pumpDown(conn);
        return;
      case "end":
        inbound.upEnding = true;
        this.#pumpUp(conn);
        return;
      case "reset":
        this.#abort(conn);
        return;
      default: {
        const exhaustive: never = message;
        throw new Error(`unhandled connection message ${JSON.stringify(exhaustive)}`);
      }
    }
  }

  #pumpDown(conn: number): void {
    const inbound = this.#conns.get(conn);
    const net = this.#net;
    if (inbound === undefined || net === undefined || inbound.downEnded) return;
    while (inbound.downCredit > 0) {
      const out = net.take(conn, Math.min(inbound.downCredit, TAKE_MAX));
      if (out === undefined) {
        this.#forget(conn, true);
        return;
      }
      if (out.data.byteLength > 0) {
        inbound.downCredit -= out.data.byteLength;
        const bytes = out.data.buffer as ArrayBuffer;
        inbound.port.postMessage({ kind: "data", bytes } satisfies ConnMessage, [bytes]);
      }
      if (out.fin) {
        inbound.downEnded = true;
        inbound.port.postMessage({ kind: "end" } satisfies ConnMessage);
        this.#settleIfDone(conn, inbound);
        return;
      }
      if (out.data.byteLength === 0) return;
    }
  }

  #pumpUp(conn: number): void {
    const inbound = this.#conns.get(conn);
    const net = this.#net;
    if (inbound === undefined || net === undefined) return;
    let taken = 0;
    while (inbound.up.length > 0) {
      const head = inbound.up[0]!;
      const n = net.give(conn, head);
      taken += n;
      if (n < head.byteLength) {
        inbound.up[0] = head.subarray(n);
        break;
      }
      inbound.up.shift();
    }
    if (taken > 0 && !inbound.upEnding)
      inbound.port.postMessage({ kind: "credit", bytes: taken } satisfies ConnMessage);
    if (inbound.up.length === 0 && inbound.upEnding && !inbound.upEnded) {
      inbound.upEnded = true;
      net.closed(conn);
      this.#settleIfDone(conn, inbound);
    }
  }

  #settleIfDone(conn: number, inbound: Inbound): void {
    if (inbound.upEnded && inbound.downEnded) this.#forget(conn, false);
  }

  #abort(conn: number): void {
    if (!this.#conns.has(conn)) return;
    this.#net?.reset(conn);
    this.#forget(conn, false);
  }

  #forget(conn: number, tellClient: boolean): void {
    const inbound = this.#conns.get(conn);
    if (inbound === undefined) return;
    this.#conns.delete(conn);
    if (tellClient) inbound.port.postMessage({ kind: "reset" } satisfies ConnMessage);
    inbound.port.close();
  }
}
